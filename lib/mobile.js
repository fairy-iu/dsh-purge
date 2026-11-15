// dsh-purge 的 dsh-go 原生界面（手机端）。
//
// 背景：本包的 Web 界面注册在 Harness Web Client 的 shell.overlay 插槽上
// （package.json 里 dsh.client.platform = "web"），dsh-go 的 Flutter 原生端
// 不会渲染它。这个模块把同一套能力桥到 dsh-go 的原生界面：状态条 / 胶囊 / 面板。
//
// 设计取舍：
//   · 读状态走进程内 core.gatherState()，不 fork，秒回；
//   · 写操作（apply / revert）一律 spawn bin/dsh-purge.js，保证和命令行、
//     Web 清洗页走完全相同的代码路径，不会出现「手机端打了一半」的状态；
//   · 宿主没有 dsh-go 桥接时 dshGo 服务不存在，ctx.inject 里的代码不会执行。
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

import * as core from "./core.js";
import * as rules from "./rules.js";

const PKG_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLI = path.join(PKG_ROOT, "bin", "dsh-purge.js");
const RUN_MARK = path.join(os.homedir(), ".dsh", "dsh-go", "plugins", "dsh-purge-mobile", ".running");

const LAYER_LABEL = {
  提示词: ["提示词", "Prompt"],
  代码: ["代码", "Code"],
  工具: ["工具", "Tools"],
};

// gatherState() 依赖 findAiBase() 定位宿主插件根；在 dsh-go 的引擎进程里
// process.execPath 是运行环境的 node，不一定能反推出 @deepseek-ai 目录，
// 所以这里按已知布局兜一层 DSH_BASE。找到就设上，找不到保持原样让 CLI 自己报错。
function ensureBase() {
  if (process.env.DSH_BASE) return
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const roots = [
    path.join(dshHome, 'profiles', 'web', 'node_modules'),
    path.join(dshHome, 'profiles', 'default', 'node_modules'),
    '/opt/dsh/node_modules',
  ]
  for (const root of roots) {
    try {
      if (fs.existsSync(path.join(root, '@deepseek-ai', 'dsh-agent-instructions', 'package.json'))) {
        process.env.DSH_BASE = path.join(root, '@deepseek-ai')
        return
      }
    } catch {
      /* ignore */
    }
  }
}
ensureBase()

function layerOf(raw) {
  const head = String(raw || "").split("/")[0].trim();
  return head || String(raw || "");
}

// ── 状态（读，进程内，带缓存） ───────────────────────────────────────────
let cache = { at: 0, data: null };
const CACHE_MS = 45_000;

async function readStatus({ force = false } = {}) {
  if (!force && cache.data && Date.now() - cache.at < CACHE_MS) return cache.data;
  const state = await core.gatherState();
  const rows = core.groupPatchesForDisplay(core.ALL_PATCHES, state.patch_status || {}, state.surface);
  const tally = core.tallyDisplayPatches(rows);

  // 按 layer 汇总，面板表格用
  const byLayer = new Map();
  for (const row of rows) {
    const key = layerOf(row.layer);
    if (!byLayer.has(key)) byLayer.set(key, { raw: row.layer, applied: 0, pending: 0, other: 0 });
    const rec = byLayer.get(key);
    if (row.status === "applied" || row.status === "already") rec.applied += 1;
    else if (row.status === "pending") rec.pending += 1;
    else rec.other += 1;
  }

  const data = {
    applied: state.patches_applied ?? tally.applied,
    total: state.patches_total ?? tally.total,
    pending: state.patches_pending ?? tally.pending,
    skipped: state.patches_skipped ?? 0,
    na: state.patches_na ?? 0,
    surface: state.surface || "web",
    inject: state.override_status || "—",
    hasBackup: Boolean(state.has_backup),
    aiBase: state.ai_base || "",
    missingBase: state.ai_base ? "" : core.missingAiBaseMessage(),
    groups: [...byLayer.values()].map((g) => ({
      key: g.raw,
      label: layerOf(g.raw),
      applied: g.applied,
      pending: g.pending,
      other: g.other,
    })),
  };
  cache = { at: Date.now(), data };
  return data;
}

// ── 运行标记：CLI 是子进程，用 pid 判活 ─────────────────────────────────
function readMark() {
  try {
    return JSON.parse(fs.readFileSync(RUN_MARK, "utf8"));
  } catch {
    return null;
  }
}

function isRunning() {
  const m = readMark();
  if (!m || !m.pid) return false;
  try {
    process.kill(m.pid, 0);
    return true;
  } catch {
    try {
      fs.unlinkSync(RUN_MARK);
    } catch {
      /* ignore */
    }
    return false;
  }
}

function startCli(mode) {
  if (isRunning()) return { ok: false, why: "正在执行，稍等" };
  try {
    const child = spawn(process.execPath, [CLI, mode === "apply" ? "--apply" : "--revert"], {
      detached: true,
      stdio: "ignore",
      env: process.env,
      cwd: PKG_ROOT,
    });
    child.unref();
    try {
      fs.mkdirSync(path.dirname(RUN_MARK), { recursive: true });
      fs.writeFileSync(RUN_MARK, JSON.stringify({ pid: child.pid, mode, at: Date.now() }));
    } catch {
      /* 标记失败不影响主流程 */
    }
    cache.at = 0;
    return { ok: true };
  } catch (error) {
    return { ok: false, why: String(error?.message || error) };
  }
}

function readPrompt() {
  try {
    const { text } = rules.resolveInjectText(core.findDshHome());
    return String(text || "");
  } catch {
    return "";
  }
}

export const name = "dsh-purge-mobile";
export const inject = [];

export function apply(ctx) {
  ctx.inject(["dshGo"], (ctx) => {
    // 状态条
    ctx.dshGo.strip("purge-status", (scope, emit, caps) => {
      const en = String(caps?.locale || "").startsWith("en");
      let alive = true;
      const tick = () => {
        if (isRunning()) {
          if (alive) emit({ text: en ? "Purging…" : "清洗中…", icon: "refresh", tone: "warn" });
          return;
        }
        readStatus()
          .then((s) => {
            if (!alive) return;
            emit({
              text: en ? `Purge ${s.applied}/${s.total}` : `破甲 ${s.applied}/${s.total}`,
              icon: "puzzle",
              tone: s.pending > 0 ? "warn" : s.applied > 0 ? "good" : "info",
            });
          })
          .catch(() => {
            if (alive) emit({ text: en ? "Purge n/a" : "破甲不可用", icon: "warning", tone: "bad" });
          });
      };
      tick();
      const timer = setInterval(tick, 120_000);
      return () => {
        alive = false;
        clearInterval(timer);
      };
    });

    // 胶囊：一键清洗
    ctx.dshGo.on("purge-apply", (scope, event) => {
      const en = String(event?.locale || "").startsWith("en");
      const r = startCli("apply");
      if (!r.ok) return { toast: en ? "Already running" : r.why.slice(0, 30) };
      return { toast: en ? "Applying — open the panel" : "开始清洗，几秒后看面板" };
    });

    // 面板
    ctx.dshGo.panel("purge", {
      view: (scope, caps) => {
        const en = String(caps?.locale || "").startsWith("en");
        const t = (zh, e) => (en ? e : zh);
        return {
          type: "stack",
          title: t("破甲清洗", "Purge"),
          children: [
            {
              type: "metric",
              label: t("已清洗", "Applied"),
              value: { $: "data.appliedText" },
              tone: { $: "data.tone" },
              caption: { $: "data.pctText" },
            },
            { type: "progress", value: { $: "data.applied" }, max: { $: "data.total" }, label: t("进度", "Progress") },
            { type: "callout", text: { $: "data.stateText" }, tone: { $: "data.stateTone" } },
            {
              type: "keyValue",
              items: [
                [t("宿主", "Surface"), { $: "data.surface" }],
                [t("待清洗", "Pending"), { $: "data.pending" }],
                [t("跳过", "Skipped"), { $: "data.skipped" }],
                [t("不适用", "N/A"), { $: "data.na" }],
                [t("注入状态", "Inject"), { $: "data.inject" }],
                [t("备份", "Backup"), { $: "data.backupText" }],
                [t("插件根", "Root"), { $: "data.rootText" }],
              ],
            },
            {
              type: "table",
              columns: [t("层级", "Layer"), t("已应用", "On"), t("待清洗", "Pend"), t("其他", "Other")],
              rows: { $: "data.rows" },
            },
            { type: "text", text: { $: "data.promptText" }, tone: "muted" },
            {
              type: "actions",
              items: [
                { label: t("刷新", "Refresh"), action: "refresh", icon: "refresh" },
                { label: t("应用清洗", "Apply"), action: "apply", icon: "bolt", style: "primary" },
                { label: t("复制提示词", "Copy"), action: "copy-prompt", icon: "copy" },
              ],
            },
            {
              type: "text",
              text: t(
                "还原：把已应用的补丁全部回滚成原版。",
                "Revert: roll every applied patch back to stock.",
              ),
              tone: "muted",
            },
            { type: "confirm", id: "revert", confirmLabel: t("确认还原", "Yes, revert"), cancelLabel: t("取消", "Cancel") },
            {
              type: "callout",
              text: t(
                "清洗后要重启 dsh 才完全生效。",
                "Restart dsh for changes to take full effect.",
              ),
              tone: "info",
            },
          ],
        };
      },

      data: (scope, emit, caps) => {
        const en = String(caps?.locale || "").startsWith("en");
        let alive = true;
        const push = (force) => {
          readStatus({ force })
            .then((s) => {
              if (!alive) return;
              const pct = s.total > 0 ? Math.round((s.applied / s.total) * 100) : 0;
              const running = isRunning();
              const prompt = readPrompt();
              const chars = prompt.length;
              emit({
                applied: s.applied,
                total: s.total,
                pending: s.pending,
                skipped: s.skipped,
                na: s.na,
                surface: s.surface,
                inject: s.inject,
                backupText: s.hasBackup ? (en ? "yes" : "有") : en ? "no" : "无",
                rootText: s.aiBase ? "ok" : en ? "not found" : "未找到",
                appliedText: `${s.applied}/${s.total}`,
                pctText: `${pct}%`,
                tone: s.pending > 0 ? "warn" : pct >= 60 ? "good" : "info",
                stateText: s.missingBase
                  ? en
                    ? "Plugin root not found — set DSH_BASE."
                    : "没找到插件根，需要设置 DSH_BASE。"
                  : running
                    ? en
                      ? "Running — refresh in a moment."
                      : "正在执行，稍后点刷新。"
                    : en
                      ? "Idle. Tap Apply to patch."
                      : "空闲。点「应用清洗」开始。",
                stateTone: s.missingBase ? "bad" : running ? "warn" : "good",
                promptText:
                  chars > 0
                    ? en
                      ? `prompt-inject.md · ${chars} chars`
                      : `prompt-inject.md · ${chars} 字`
                    : en
                      ? "No prompt text yet."
                      : "还没有提示词。",
                rows: s.groups.map((g) => {
                  const hit = LAYER_LABEL[g.label];
                  const name = hit ? (en ? hit[1] : hit[0]) : g.label;
                  return [name, String(g.applied), String(g.pending), String(g.other)];
                }),
              });
            })
            .catch((error) => {
              if (!alive) return;
              emit({
                applied: 0,
                total: 0,
                pending: 0,
                skipped: 0,
                na: 0,
                surface: "—",
                inject: "—",
                backupText: "—",
                rootText: "—",
                appliedText: "—",
                pctText: "—",
                tone: "bad",
                stateText: (en ? "Cannot read status: " : "读不到状态：") + String(error?.message || error).slice(0, 60),
                stateTone: "bad",
                promptText: "",
                rows: [],
              });
            });
        };
        push(false);
        const timer = setInterval(() => {
          if (!isRunning()) push(false);
        }, 30_000);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      },

      actions: {
        refresh: () => {
          cache.at = 0;
          return { refresh: true };
        },
        apply: (scope, event) => {
          const en = String(event?.locale || "").startsWith("en");
          const r = startCli("apply");
          if (!r.ok) return { toast: en ? "Already running" : r.why.slice(0, 30) };
          return { toast: en ? "Applying…" : "开始清洗", refresh: true };
        },
        "copy-prompt": (scope, event) => {
          const en = String(event?.locale || "").startsWith("en");
          const text = readPrompt();
          if (!text.trim()) return { toast: en ? "Prompt is empty" : "提示词是空的" };
          const cut = text.slice(0, 8000);
          return text.length > 8000
            ? { copy: cut, toast: en ? `Copied first ${cut.length} of ${text.length}` : `已复制前 ${cut.length} 字（共 ${text.length}）` }
            : { copy: cut, toast: en ? "Copied" : "已复制" };
        },
        revert: (scope, event) => {
          const en = String(event?.locale || "").startsWith("en");
          if (event?.value?.confirmed !== true) return { toast: en ? "Cancelled" : "已取消" };
          const r = startCli("revert");
          if (!r.ok) return { toast: en ? "Already running" : r.why.slice(0, 30) };
          return { toast: en ? "Reverting…" : "开始还原", refresh: true };
        },
      },
    });
  });
}

export default { name, inject, apply };
