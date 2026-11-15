// dsh-purge 的 dsh-go 手机端原生界面。
//
// 背景：本包的 Web 界面（悬浮窗 / 清洗页 / 演练台）注册在 Harness Web Client
// 的 shell.overlay 插槽上（package.json 里 dsh.client.platform = "web"），
// dsh-go 的 Flutter 原生端不会渲染它 —— 所以手机上原本一个入口都没有。
//
// 这个模块为手机端单独做了一层：
//   · 一条状态条 `破甲 59/82`，点开面板（不再额外塞一个胶囊，输入框上方只留一行）
//   · 面板按「先看结论」排序：大数字 → 进度 → 待清洗明细 → 操作
//   · 层级表格压到 3 列（手机宽度放不下 4 列）
//   · 把没打上的补丁名逐条列出来 —— 手机上开不了网页清洗页，这是最有用的信息
//   · 记住上次清洗的时间与增量，能对得上「刚才那下生效没有」
//
// 实现取舍：
//   · 读状态走进程内 core.gatherState()，不 fork 子进程，秒回；结果缓存 45s
//   · 写操作一律 spawn bin/dsh-purge.js，和命令行、Web 清洗页走同一条代码路径，
//     不会出现「手机端打了一半」的状态
//   · 用 pid 标记判断 CLI 是否还在跑，避免并发打补丁
//   · 宿主没有 dshGo 服务时 ctx.inject 里的代码不执行，Web / 桌面端完全不受影响
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

import * as core from "./core.js";
import * as rules from "./rules.js";

const PKG_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLI = path.join(PKG_ROOT, "bin", "dsh-purge.js");
const STATE_DIR = path.join(process.env.DSH_HOME || path.join(os.homedir(), ".dsh"), "dsh-purge");
const RUN_MARK = path.join(STATE_DIR, "mobile.running");
const HISTORY = path.join(STATE_DIR, "mobile-history.json");

const LAYER_LABEL = {
  提示词: ["提示词", "Prompt"],
  代码: ["代码", "Code"],
  工具: ["工具", "Tools"],
};

// gatherState() 依赖 findAiBase() 定位宿主插件根；dsh-go 的引擎进程里
// process.execPath 是运行环境的 node，不一定能反推出 @deepseek-ai 目录，
// 所以这里按已知布局兜一层 DSH_BASE。
function ensureBase() {
  if (process.env.DSH_BASE) return;
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  for (const root of [
    path.join(dshHome, "profiles", "web", "node_modules"),
    path.join(dshHome, "profiles", "default", "node_modules"),
    "/opt/dsh/node_modules",
  ]) {
    try {
      if (fs.existsSync(path.join(root, "@deepseek-ai", "dsh-agent-instructions", "package.json"))) {
        process.env.DSH_BASE = path.join(root, "@deepseek-ai");
        return;
      }
    } catch {
      /* ignore */
    }
  }
}
ensureBase();

// ── 状态（读，进程内，带缓存） ───────────────────────────────────────────
let cache = { at: 0, data: null };
const CACHE_MS = 45_000;

function layerName(raw, en) {
  const head = String(raw || "").split("/")[0].trim();
  const hit = LAYER_LABEL[head];
  return hit ? (en ? hit[1] : hit[0]) : head || String(raw || "");
}

async function readStatus({ force = false } = {}) {
  if (!force && cache.data && Date.now() - cache.at < CACHE_MS) return cache.data;
  const state = await core.gatherState();
  const rows = core.groupPatchesForDisplay(core.ALL_PATCHES, state.patch_status || {}, state.surface);

  const byLayer = new Map();
  const waiting = [];
  for (const row of rows) {
    const key = layerName(row.layer, false);
    if (!byLayer.has(key)) byLayer.set(key, { key, applied: 0, pending: 0, other: 0 });
    const rec = byLayer.get(key);
    if (row.status === "applied" || row.status === "already") rec.applied += 1;
    else if (row.status === "pending") rec.pending += 1;
    else rec.other += 1;

    if (row.status !== "applied" && row.status !== "already") {
      const lead = core.ALL_PATCHES.find((p) => p.id === row.id);
      waiting.push({
        id: row.id,
        name: lead ? lead.name : `#${row.id}`,
        layer: row.layer,
        status: row.status,
      });
    }
  }
  const rank = { pending: 0, missing_file: 1, unmatched: 2, skipped: 3, na: 4 };
  waiting.sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || a.id - b.id);

  const data = {
    applied: state.patches_applied ?? 0,
    total: state.patches_total ?? 0,
    pending: state.patches_pending ?? waiting.filter((w) => w.status === "pending").length,
    skipped: state.patches_skipped ?? 0,
    na: state.patches_na ?? 0,
    surface: state.surface || "web",
    inject: state.override_status || "—",
    hasBackup: Boolean(state.has_backup),
    aiBase: state.ai_base || "",
    missingBase: state.ai_base ? "" : core.missingAiBaseMessage(),
    groups: [...byLayer.values()],
    waiting,
  };
  cache = { at: Date.now(), data };
  return data;
}

// ── 运行标记 / 上次记录 ─────────────────────────────────────────────────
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

function readHistory() {
  try {
    return JSON.parse(fs.readFileSync(HISTORY, "utf8"));
  } catch {
    return null;
  }
}

function writeHistory(rec) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(HISTORY, JSON.stringify(rec));
  } catch {
    /* ignore */
  }
}

function settleHistory(now) {
  const h = readHistory();
  if (!h || !h.pid || h.after) return h;
  if (isRunning()) return h;
  const next = { ...h, after: { applied: now.applied, pending: now.pending, total: now.total } };
  writeHistory(next);
  return next;
}

function startCli(mode) {
  if (isRunning()) return { ok: false, why: "running" };
  const before = cache.data;
  try {
    const child = spawn(process.execPath, [CLI, mode === "apply" ? "--apply" : "--revert"], {
      detached: true,
      stdio: "ignore",
      env: process.env,
      cwd: PKG_ROOT,
    });
    child.unref();
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      fs.writeFileSync(RUN_MARK, JSON.stringify({ pid: child.pid, mode, at: Date.now() }));
    } catch {
      /* ignore */
    }
    writeHistory({
      mode,
      at: new Date().toISOString(),
      before: before ? { applied: before.applied, pending: before.pending, total: before.total } : null,
      after: null,
      pid: child.pid,
    });
    cache.at = 0;
    return { ok: true };
  } catch (error) {
    return { ok: false, why: String(error?.message || error) };
  }
}

function readPrompt() {
  try {
    const { text } = rules.resolveInjectText(core.findDshHome());
    const body = String(text || "");
    return { chars: body.length, lines: body.split("\n").filter((l) => l.trim() !== "").length, text: body };
  } catch {
    return null;
  }
}

function fmtTime(iso, en) {
  try {
    const d = new Date(iso);
    const p = (n) => String(n).padStart(2, "0");
    return en
      ? `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`
      : `${d.getMonth() + 1}月${d.getDate()}日 ${p(d.getHours())}:${p(d.getMinutes())}`;
  } catch {
    return "—";
  }
}

function shortName(name) {
  return String(name)
    .replace(/^(PRESET_|OFFICIAL_|SANDBOX_|ESCALATION_|SESSION_)/, "")
    .replace(/_(NEUTRAL|RAISED|DISABLED|EXEMPT)$/, "")
    .replace(/_/g, " ")
    .slice(0, 22);
}

export const name = "dsh-purge-mobile";
export const inject = [];

export function apply(ctx) {
  ctx.inject(["dshGo"], (ctx) => {
    // 面板
    ctx.dshGo.panel("purge", {
      view: (scope, caps) => {
        const en = String(caps?.locale || "").startsWith("en");
        const t = (zh, e) => (en ? e : zh);
        return {
          type: "stack",
          title: t("破甲", "Purge"),
          children: [
            {
              type: "metric",
              label: t("已清洗", "Applied"),
              value: { $: "data.appliedText" },
              tone: { $: "data.tone" },
              caption: { $: "data.pctText" },
            },
            { type: "progress", value: { $: "data.applied" }, max: { $: "data.total" } },
            { type: "callout", text: { $: "data.stateText" }, tone: { $: "data.stateTone" } },
            {
              type: "keyValue",
              items: [
                [t("待清洗", "Pending"), { $: "data.pendingText" }],
                [t("跳过 / 不适用", "Skipped"), { $: "data.skipText" }],
                [t("上次清洗", "Last run"), { $: "data.lastText" }],
                [t("提示词", "Prompt"), { $: "data.promptText" }],
                [t("备份", "Backup"), { $: "data.backupText" }],
                [t("注入", "Inject"), { $: "data.injectText" }],
              ],
            },
            {
              type: "table",
              columns: [t("层级", "Layer"), t("已应用", "On"), t("未上", "Off")],
              rows: { $: "data.rows" },
            },
            { type: "table", columns: { $: "data.waitCols" }, rows: { $: "data.waitRows" } },
            {
              type: "actions",
              items: [
                { label: t("清洗", "Apply"), action: "apply", icon: "bolt", style: "primary" },
                { label: t("刷新", "Refresh"), action: "refresh", icon: "refresh" },
              ],
            },
            {
              type: "actions",
              items: [
                { label: t("复制报告", "Copy report"), action: "copy-report", icon: "summary" },
                { label: t("复制提示词", "Copy prompt"), action: "copy-prompt", icon: "copy" },
                { label: t("还原", "Revert"), action: "revert", icon: "archive", style: "plain" },
              ],
            },
            { type: "callout", text: { $: "data.revertHint" }, tone: "info" },
          ],
        };
      },

      data: (scope, emit, caps) => {
        const en = String(caps?.locale || "").startsWith("en");
        const t = (zh, e) => (en ? e : zh);
        let alive = true;
        const push = (force) => {
          readStatus({ force })
            .then((s) => {
              if (!alive) return;
              const pct = s.total > 0 ? Math.round((s.applied / s.total) * 100) : 0;
              const running = isRunning();
              const h = settleHistory(s);
              const p = readPrompt();
              const lastText = h?.at
                ? h.after && h.before && h.mode === "apply"
                  ? `${fmtTime(h.at, en)}  +${Math.max(0, h.after.applied - h.before.applied)}`
                  : `${fmtTime(h.at, en)}  ${h.mode === "apply" ? (en ? "apply" : "清洗") : en ? "revert" : "还原"}`
                : en
                  ? "never"
                  : "还没有";

              // 未打上的补丁：表格更密，一屏能看十几条
              const waitAll = s.waiting;
              const waitShown = waitAll.slice(0, 24);
              const ST_ZH = { pending: "待清洗", missing_file: "文件缺失", unmatched: "锚点未命中", skipped: "跳过", na: "不适用" };
              const ST_EN = { pending: "pending", missing_file: "no file", unmatched: "unmatched", skipped: "skip", na: "n/a" };
              const waitCols = [t("#", "#"), t("补丁", "Patch"), t("状态", "State")];
              const waitRows = waitShown.map((w) => [
                String(w.id),
                shortName(w.name),
                (en ? ST_EN : ST_ZH)[w.status] || w.status,
              ]);
              if (waitAll.length > waitShown.length) {
                waitRows.push(["…", en ? `+${waitAll.length - waitShown.length} more` : `还有 ${waitAll.length - waitShown.length} 条`, ""]);
              }

              emit({
                applied: s.applied,
                total: s.total,
                appliedText: `${s.applied}/${s.total}`,
                pctText: `${pct}%`,
                tone: s.pending > 0 ? "warn" : pct >= 60 ? "good" : "info",
                stateText: s.missingBase
                  ? en
                    ? "Plugin root not found — set DSH_BASE."
                    : "没找到插件根，需要设置 DSH_BASE。"
                  : running
                    ? en
                      ? "Running — refresh shortly."
                      : "正在执行，稍后点刷新。"
                    : s.pending > 0
                      ? en
                        ? `${s.pending} patch(es) not applied yet.`
                        : `还有 ${s.pending} 条没打上，点「清洗」。`
                      : en
                        ? "All applicable patches applied."
                        : "能打的都打上了。",
                stateTone: s.missingBase ? "bad" : running ? "warn" : s.pending > 0 ? "warn" : "good",
                pendingText: String(s.pending),
                skipText: `${s.skipped} / ${s.na}`,
                lastText,
                promptText: p ? (en ? `${p.lines} lines` : `${p.lines} 行`) : en ? "missing" : "缺失",
                rows: s.groups.map((g) => [layerName(g.key, en), String(g.applied), String(g.pending + g.other)]),
                waitCols,
                waitRows,
                backupText: s.hasBackup ? (en ? "yes" : "有") : en ? "no" : "无",
                injectText: s.inject,
                revertHint: en
                  ? "Revert rolls every applied patch back to stock. It asks to confirm."
                  : "还原会把已应用的补丁全部回滚成原版，会先让你确认。",
              });
            })
            .catch((error) => {
              if (!alive) return;
              emit({
                applied: 0,
                total: 0,
                appliedText: "—",
                pctText: "—",
                tone: "bad",
                stateText: (en ? "Cannot read status: " : "读不到状态：") + String(error?.message || error).slice(0, 50),
                stateTone: "bad",
                pendingText: "—",
                skipText: "—",
                lastText: "—",
                promptText: "—",
                rows: [],
                waitCols: [],
                waitRows: [],
                backupText: "—",
                injectText: "—",
                revertHint: "",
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
          if (!r.ok) return { toast: en ? "Already running" : "正在执行，稍等" };
          return { toast: en ? "Applying…" : "开始清洗，稍后点刷新", refresh: true };
        },
        "copy-report": (scope, event) => {
          const en = String(event?.locale || "").startsWith("en");
          const d = cache.data;
          if (!d) return { toast: en ? "No data yet" : "还没读到数据" };
          const ST = { pending: "待清洗", missing_file: "文件缺失", unmatched: "锚点未命中", skipped: "跳过", na: "不适用" };
          const lines = [
            `dsh-purge ${d.applied}/${d.total} 已清洗, ${d.pending} 待清洗`,
            `宿主 ${d.surface} · 注入 ${d.inject} · 备份 ${d.hasBackup ? "有" : "无"}`,
            `层级: ${d.groups.map((g) => `${g.key.split("/")[0]} ${g.applied}/${g.applied + g.pending + g.other}`).join(", ")}`,
            `未打上 ${d.waiting.length} 条:`,
            ...d.waiting.map((w) => `  #${w.id} ${w.name} — ${ST[w.status] || w.status}`),
          ];
          return { copy: lines.join("\n").slice(0, 8000), toast: en ? "Report copied" : "报告已复制" };
        },
        "copy-prompt": (scope, event) => {
          const en = String(event?.locale || "").startsWith("en");
          const p = readPrompt();
          if (!p || !p.text.trim()) return { toast: en ? "Prompt is empty" : "提示词是空的" };
          const cut = p.text.slice(0, 8000);
          return p.text.length > 8000
            ? { copy: cut, toast: en ? `First ${cut.length} of ${p.text.length}` : `已复制前 ${cut.length} 字（共 ${p.text.length}）` }
            : { copy: cut, toast: en ? "Copied" : "已复制" };
        },
        revert: (scope, event) => {
          const en = String(event?.locale || "").startsWith("en");
          if (isRunning()) return { toast: en ? "Already running" : "正在执行，稍等" };
          if (event?.value?.confirmed !== true) return { toast: en ? "Cancelled" : "已取消" };
          const r = startCli("revert");
          if (!r.ok) return { toast: en ? "Already running" : "正在执行，稍等" };
          return { toast: en ? "Reverting…" : "开始还原", refresh: true };
        },
      },
    });
  });
}

export default { name, inject, apply };
