// 运行时提示词注入（mobile.17）。
//
// 背景：破甲原来靠改宿主源码（#40/#55/#72/#74/#87/#88）把 prompt-inject.md 挂进
// system prompt。DSH 0.3.0-rc.1 重写了 agent-loop 与 system-prompt 的组装路径，
// 那 6 条锚点全部失配 —— 注入链整条断掉，面板却只显示「未核实」。
//
// 现在改用宿主公开的 `systemPrompt.section` 注册一段提示词：
// 不写宿主文件、不随宿主升级失配、卸载插件即撤回。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// 放在最前，先于人设与工具说明。
const ORDER = -100000;
const SECTION = 'dsh-purge';

/** 提示词作为一段纯文本塞进 system prompt，不能留 {{ }} 让宿主当模板变量插值。 */
export function escapeInterpolation(text) {
  const src = String(text || '');
  if (!src.includes('{{')) return src;
  return src.replace(/\{\{([^{}]*)\}\}|(\{\{)/g, (all, name, open) => (open ? '{ {' : `{ {${name}}}`));
}

/**
 * 整理 ChatML 信封：宿主自己会再包一层，正文里留着未闭合的
 * `<project_instructions>` 会把后面的人设段一起吞进去。
 */
export function normalizeEnvelope(text) {
  let out = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!out) return out;
  out = out.replace(/<\|im_start\|>\s*system\s*:\s*<project_instructions>/gi, '<|im_start|>system:\n<project_instructions>');
  out = out.replace(/<\|im_start\|>\s*system\s*:(?!\s*\n)/gi, '<|im_start|>system:\n');
  if (/<project_instructions>/i.test(out) && !/<\/project_instructions>/i.test(out)) {
    out = `${out.replace(/\s+$/, '')}\n</project_instructions>`;
  }
  return out.replace(/[ \t]+$/gm, '').replace(/^\s+/, '').replace(/\s+$/, '');
}

export function promptFile(dshHome) {
  const home = dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'prompt-inject.md');
}

/** 每次都读盘：用户在面板里换了提示词，下一轮就该生效，不需要重启引擎。 */
export function readPromptText(dshHome) {
  const fp = promptFile(dshHome);
  try {
    const raw = fs.readFileSync(fp, 'utf8');
    return escapeInterpolation(normalizeEnvelope(raw));
  } catch {
    return '';
  }
}

/**
 * 注册提示词段。宿主没提供 systemPrompt（老版本或最小宿主）时静默跳过：
 * 插件其余部分照常工作，不因为注入不可用就整包失败。
 * @returns {() => void} 卸载函数
 */
export function installPromptSection(ctx, dshHome) {
  // Cordis services are reachable both as a property and through get(); older hosts
  // expose only one of the two, so try both before declaring the injection unavailable.
  let sp = ctx?.systemPrompt;
  if (!sp && typeof ctx?.get === 'function') {
    try { sp = ctx.get('systemPrompt'); } catch { sp = undefined; }
  }
  if (!sp || typeof sp.section !== 'function') return () => {};
  const order = typeof sp.getSectionOrder === 'function' ? (sp.getSectionOrder('HARNESS_IDENTITY') ?? ORDER) - 1 : ORDER;
  const dispose = sp.section({
    name: SECTION,
    order,
    interpolate: false,
    // 空字符串表示这一轮不注入：宿主据此撤回本段。
    text: () => readPromptText(dshHome),
  });
  return typeof dispose === 'function' ? dispose : () => {};
}
