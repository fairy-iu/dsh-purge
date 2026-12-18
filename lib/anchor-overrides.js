// 本地锚点覆盖（借鉴 qiuqianyi66/dsh-purge 的 anchor-overrides 思路）：
// 宿主小版本改一句文案，补丁锚点就整条失配；过去只能改插件源码再发版。
// 这里允许用户在 `$DSH_HOME/dsh-purge/anchor-overrides.json` 里钉一条新锚点，
// 清洗与状态判定共用同一份覆盖；删掉文件即恢复原状，不动插件源码。
//
// 与上游实现的差别（手机版约束）：
// - 覆盖只做「追加候选」，不替换原锚点：老宿主继续命中老锚点，新宿主命中新候选。
// - 每次调用都要过 patchReplacements，所以按 mtime+size 缓存，避免逐文件反复读盘。
// - 坏 JSON / 坏条目只记录错误、不抛异常：面板要能说出「覆盖没生效」而不是崩掉。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

let cache = { key: null, report: null };

export function anchorOverridesPath(dshHome) {
  const home = dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'dsh-purge', 'anchor-overrides.json');
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pattern = typeof raw.pattern === 'string' ? raw.pattern : '';
  const replace = typeof raw.replace === 'string' ? raw.replace : typeof raw.replacement === 'string' ? raw.replacement : '';
  if (!pattern || !replace) return null;
  const entry = { pattern, replace, source: 'override' };
  if (typeof raw.note === 'string' && raw.note) entry.note = raw.note.slice(0, 200);
  return entry;
}

/**
 * 读取覆盖文件。永远返回结构，不抛异常：
 * { path, exists, ok, ids: number[], entries: Map<id, entry[]>, errors: string[] }
 */
export function readAnchorOverrides(dshHome) {
  const fp = anchorOverridesPath(dshHome);
  let stat = null;
  try { stat = fs.statSync(fp); } catch { /* 不存在走下面的空结果 */ }
  const key = stat ? `${fp}:${stat.mtimeMs}:${stat.size}` : `${fp}:none`;
  if (cache.key === key) return cache.report;

  const out = { path: fp, exists: Boolean(stat), ok: true, ids: [], entries: new Map(), errors: [] };
  if (!stat) { cache = { key, report: out }; return out; }
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(fp, 'utf8'));
  } catch (e) {
    out.ok = false;
    out.errors.push(`读取或解析失败：${e.message}`.slice(0, 200));
    cache = { key, report: out };
    return out;
  }
  const bucket = doc && typeof doc === 'object' && doc.patches && typeof doc.patches === 'object' ? doc.patches : doc;
  if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) {
    out.ok = false;
    out.errors.push('顶层结构应为 { "patches": { "<补丁 id>": { "pattern": "...", "replace": "..." } } }');
    cache = { key, report: out };
    return out;
  }
  for (const [k, value] of Object.entries(bucket)) {
    const id = Number(k);
    if (!Number.isInteger(id) || id <= 0) { out.errors.push(`忽略非法补丁 id：${String(k).slice(0, 40)}`); continue; }
    const list = Array.isArray(value) ? value : [value];
    const entries = list.map(normalizeEntry).filter(Boolean);
    if (!entries.length) { out.errors.push(`#${id} 缺少 pattern/replace，已忽略`); continue; }
    out.ids.push(id);
    out.entries.set(id, entries);
  }
  cache = { key, report: out };
  return out;
}

/** 把覆盖追加到补丁的内存副本；没覆盖的补丁原样返回，不新建对象。 */
export function withAnchorOverrides(patch, report) {
  if (!patch || !report?.entries?.size) return patch;
  const extra = report.entries.get(patch.id);
  if (!extra?.length) return patch;
  const base = Array.isArray(patch.replacements)
    ? patch.replacements
    : (patch.patterns ?? []).map((pattern) => ({ pattern, replace: patch.replace }));
  return { ...patch, replacements: [...base, ...extra], anchorOverrides: true };
}

/** 给面板/报告用的摘要：不带完整锚点正文。 */
export function summarizeAnchorOverrides(report) {
  if (!report) return null;
  return { path: report.path, exists: report.exists, ok: report.ok, ids: [...report.ids], count: report.ids.length, errors: [...report.errors] };
}

/** 只给测试用：丢掉缓存，模拟文件被改。 */
export function resetAnchorOverrideCache() { cache = { key: null, report: null }; }
