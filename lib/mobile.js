// Native DSH Go panel. Registration is inert until a user subscribes or clicks.
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { createMaintenanceRunner } from "./maintenance-runner.js";
import { runtimeVersionTracker } from "./runtime-version.js";

const PKG_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const STATE_DIR = path.join(process.env.DSH_HOME || path.join(os.homedir(), ".dsh"), "dsh-purge");
const LABELS = {
  applied: ["已应用", "applied"], already: ["已应用", "applied"], pending: ["待清洗", "pending"],
  partial: ["部分完成", "partial"], drifted: ["版本漂移", "drifted"], no_needle: ["锚点未命中", "no anchor"],
  no_file: ["文件缺失", "no file"], no_pkg: ["未装包", "no package"], na: ["不适用", "n/a"],
  unknown: ["未核实", "unknown"], missing_file: ["文件缺失", "no file"], unmatched: ["锚点未命中", "unmatched"], skipped: ["跳过", "skipped"],
};
const LAYERS = { 提示词: ["提示词", "Prompt"], 代码: ["代码", "Code"], 工具: ["工具", "Tools"] };
const label = (value, en) => LABELS[value]?.[en ? 1 : 0] || String(value || "unknown");
function layerName(raw, en = false) {
  const head = String(raw || "").split("/")[0].trim();
  return LAYERS[head]?.[en ? 1 : 0] || head || "—";
}

function ensureBase() {
  if (process.env.DSH_BASE) return;
  const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  for (const root of [path.join(home, "profiles/web/node_modules"), path.join(home, "profiles/default/node_modules"), "/opt/dsh/node_modules"]) {
    if (fs.existsSync(path.join(root, "@deepseek-ai/dsh-agent-instructions/package.json"))) {
      process.env.DSH_BASE = path.join(root, "@deepseek-ai");
      return;
    }
  }
}
let services;
async function defaultServices() {
  if (!services) {
    ensureBase();
    services = Promise.all([import("./core.js"), import("./rules.js")]).then(([core, rules]) => ({ core, rules }));
  }
  return services;
}

/** Both current patch_details and legacy patch_status remain accepted. */
export function normalizeMobileState(state, core) {
  const detailed = Array.isArray(state.patch_details?.rows);
  const rows = detailed ? state.patch_details.rows : core.groupPatchesForDisplay(core.ALL_PATCHES, state.patch_status || {}, state.surface);
  const byLayer = new Map();
  const tally = {};
  const waiting = [];
  for (const raw of rows) {
    const definition = core.ALL_PATCHES?.find((p) => p.id === raw.id);
    const row = { ...raw, name: raw.name || definition?.name || `#${raw.id}`, status: raw.status || "unknown" };
    const key = layerName(row.layer);
    if (!byLayer.has(key)) byLayer.set(key, { key, applied: 0, pending: 0, other: 0 });
    const group = byLayer.get(key);
    tally[row.status] = (tally[row.status] || 0) + 1;
    if (["applied", "already"].includes(row.status)) group.applied++;
    else {
      if (row.status === "pending") group.pending++; else group.other++;
      waiting.push(row);
    }
  }
  const rank = { unknown: 0, drifted: 1, partial: 2, pending: 3, no_file: 4, missing_file: 4, no_needle: 5, unmatched: 5, skipped: 6, no_pkg: 7, na: 8 };
  waiting.sort((a, b) => (rank[a.status] ?? 0) - (rank[b.status] ?? 0) || String(a.id).localeCompare(String(b.id), undefined, { numeric: true }));
  return {
    applied: detailed ? (tally.applied || 0) + (tally.already || 0) : state.patches_applied ?? 0,
    total: detailed ? rows.length : state.patches_total ?? rows.length,
    pending: detailed ? tally.pending || 0 : state.patches_pending ?? tally.pending ?? 0,
    skipped: detailed ? rows.length - (tally.applied || 0) - (tally.already || 0) - (tally.pending || 0) - (tally.na || 0) : state.patches_skipped ?? 0,
    na: detailed ? tally.na || 0 : state.patches_na ?? 0,
    attention: (tally.partial || 0) + (tally.drifted || 0) + (tally.unknown || 0),
    surface: state.surface || "web", inject: state.override_status || "—", hasBackup: Boolean(state.has_backup),
    maintenanceUpdate: state.maintenance_update || null,
    missingBase: !state.ai_base, groups: [...byLayer.values()], waiting, tally,
  };
}

function receiptText(receipt, en) {
  if (!receipt) return en ? "No operation receipt" : "还没有操作回执";
  const state = receipt.state;
  const names = {
    running: ["正在执行", "Running"], completed_unverified: ["进程完成，状态待核验", "Process finished; verify state"],
    failed: ["执行失败", "Failed"], cancelled: ["已终止，已发生的改动仍需核对", "Terminated; review changes"],
    unknown: ["结果未知，缺少完成回执", "Unknown; completion receipt missing"],
  };
  const name = names[state]?.[en ? 1 : 0] || names.unknown[en ? 1 : 0];
  const exit = Number.isInteger(receipt.exitCode) ? ` · exit ${receipt.exitCode}` : "";
  const signal = receipt.signal ? ` · ${receipt.signal}` : "";
  return `${name}${exit}${signal}`;
}
function identityText(identity) {
  if (!identity) return "—";
  return `${identity.version || "?"} · ${identity.revision ? `rev ${String(identity.revision).slice(0, 12)} · ` : ""}sha ${String(identity.hash || "?").slice(0, 12)}`;
}

export function buildMobilePayload(s, en = false) {
  const t = (zh, english) => en ? english : zh;
  const receipt = s.receipt;
  const running = receipt?.state === "running";
  const uncertain = receipt?.state === "unknown";
  const failed = ["failed", "cancelled"].includes(receipt?.state);
  const needsReload = s.runtime?.needsReload;
  const update = s.maintenanceUpdate;
  const sourceText = !update ? t("暂无来源数据", "No source data") : update.source?.configured ? `${String(update.source.repo).slice(0, 120)} · ${String(update.source.ref).slice(0, 100)}` : t("尚未配置更新来源", "Update source unconfigured");
  const updatePolicyText = !update ? t("等待来源策略数据", "Source policy unavailable") : [String(update.code || "").slice(0, 80), String(update.error || "").slice(0, 240)].filter(Boolean).join(" · ") || t("清单声明允许；远端与写入结果另需核验。", "Allowed by manifest; remote and write results need verification.");
  const pct = s.total > 0 ? Math.round(s.applied / s.total * 100) : 0;
  let stateText = t("状态已读取，请查看未应用明细。", "State read; review unapplied details.");
  let tone = "info";
  if (s.missingBase) { stateText = t("没找到宿主目录，需要核对 DSH_BASE。", "Host directory missing; check DSH_BASE."); tone = "bad"; }
  else if (needsReload) { stateText = t("磁盘代码已变化，当前进程尚未重载。", "Files changed; running code has not reloaded."); tone = "warn"; }
  else if (uncertain || failed) { stateText = receiptText(receipt, en); tone = uncertain ? "warn" : "bad"; }
  else if (running) { stateText = t("正在执行；完成后自动读取状态。", "Running; state refreshes after completion."); tone = "warn"; }
  else if (s.attention) { stateText = t(`${s.attention} 条部分完成、漂移或未核实，需查看原因。`, `${s.attention} partial, drifted or unknown entries; review reasons.`); tone = "warn"; }
  else if (s.pending) { stateText = t(`还有 ${s.pending} 条待清洗。`, `${s.pending} entries pending.`); tone = "warn"; }
  else if (s.total > 0 && s.applied === s.total) { stateText = t("当前磁盘条目均为已应用；运行生效另需核验。", "Disk entries applied; runtime effects need separate verification."); tone = "good"; }
  const shown = s.waiting.slice(0, 24);
  const waitRows = shown.map((w) => [String(w.id), String(w.name).slice(0, 28), label(w.status, en)]);
  if (s.waiting.length > shown.length) waitRows.push(["…", t(`还有 ${s.waiting.length - shown.length} 条`, `+${s.waiting.length - shown.length} more`), ""]);
  return {
    applied: s.applied, total: s.total, appliedText: `${s.applied}/${s.total}`, pctText: `${pct}%`, tone,
    stateText, stateTone: tone, pendingText: String(s.pending), skipText: `${s.skipped} / ${s.na}`,
    lastText: receipt?.startedAt ? String(receipt.startedAt).replace("T", " ").slice(0, 19) : t("还没有", "never"),
    durationText: Number.isFinite(receipt?.durationMs) ? `${receipt.durationMs} ms` : "—",
    endedText: receipt?.endedAt ? String(receipt.endedAt).replace("T", " ").slice(0, 19) : "—",
    receiptText: receiptText(receipt, en), operationText: receipt?.operationId || "—",
    receiptError: String(receipt?.error || receipt?.receiptError || "").slice(0, 240),
    sourceText, updatePolicyText,
    runningVersion: identityText(s.runtime?.running), diskVersion: identityText(s.runtime?.disk),
    versionText: needsReload ? t("代码已变化，待重载", "Changed; reload pending") : s.runtime?.unknown ? t("版本证据不全", "Identity incomplete") : t("运行与磁盘一致", "Running and disk match"),
    promptText: s.prompt ? t(`${s.prompt.lines} 行`, `${s.prompt.lines} lines`) : t("缺失", "missing"),
    rows: s.groups.map((g) => [layerName(g.key, en), String(g.applied), String(g.pending + g.other)]),
    waitCols: ["#", t("补丁", "Patch"), t("状态", "State")], waitRows,
    detailItems: shown.filter((row) => row.reason || row.advice).slice(0, 12).map((row) => ({
      title: `#${row.id} ${label(row.status, en)}`,
      subtitle: [String(row.reason || "").slice(0, 160), String(row.advice || "").slice(0, 180)].filter(Boolean).join("\n"),
    })),
    backupText: s.hasBackup ? t("有", "yes") : t("无", "no"), injectText: String(s.inject || "—").slice(0, 240),
    summaryText: `${s.applied}/${s.total} · ${pct}%${needsReload ? t(" · 待重载", " · reload") : uncertain ? t(" · 结果未知", " · unknown") : ""}`,
    revertHint: t("还原会先显示确认；进程完成与实际状态分别核验。", "Revert asks for confirmation; process completion and state are checked separately."),
  };
}

/** Single scan, single poll shared by every native feed; no subscribers means no work. */
export function createMobileController({
  loadServices = defaultServices,
  runner = createMaintenanceRunner({ stateDir: STATE_DIR, cwd: PKG_ROOT, argsForMode: (mode) => [path.join(PKG_ROOT, "bin/dsh-purge.js"), mode === "apply" ? "--apply" : "--revert"] }),
  versionTracker = runtimeVersionTracker, idleMs = 45_000, runningMs = 1_000,
  setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  const feeds = new Set();
  let timer = null, inflight = null, generation = 0, disposed = false, queued = false;
  let snapshot = null, lastError = null;
  function stopTimer() { if (timer !== null) clearTimer(timer); timer = null; }
  function emitTo(feed) {
    if (disposed || !feeds.has(feed)) return;
    const payload = lastError ? { ...buildMobilePayload({ applied: 0, total: 0, pending: 0, skipped: 0, na: 0, attention: 0, groups: [], waiting: [], missingBase: true }, feed.en), stateText: String(lastError.message || lastError).slice(0, 180), stateTone: "bad" } : buildMobilePayload(snapshot, feed.en);
    const signature = JSON.stringify(payload);
    if (signature === feed.signature) return;
    feed.signature = signature;
    try { feed.emit(payload); } catch { /* feed closed while publishing */ }
  }
  function schedule() {
    stopTimer();
    if (disposed || !feeds.size) return;
    const delay = runner.status()?.state === "running" ? runningMs : idleMs;
    timer = setTimer(() => { timer = null; void refresh(); }, delay);
    timer?.unref?.();
  }
  function refresh() {
    if (disposed || !feeds.size) return Promise.resolve();
    if (inflight) return inflight;
    stopTimer();
    const epoch = generation;
    const work = (async () => {
      const { core, rules } = await loadServices();
      if (disposed || !feeds.size || epoch !== generation) return;
      const state = await core.gatherState();
      if (disposed || !feeds.size || epoch !== generation) return;
      let prompt = null;
      try {
        const { text } = rules.resolveInjectText(core.findDshHome());
        const body = String(text || "");
        prompt = { text: body, lines: body.split("\n").filter((line) => line.trim()).length };
      } catch { /* independent missing prompt evidence */ }
      snapshot = { ...normalizeMobileState(state, core), prompt, receipt: runner.status(), runtime: versionTracker.status() };
      lastError = null;
      for (const feed of feeds) emitTo(feed);
    })().catch((error) => {
      if (disposed || !feeds.size || epoch !== generation) return;
      lastError = error;
      for (const feed of feeds) emitTo(feed);
    }).finally(() => {
      if (inflight === work) inflight = null;
      if (disposed || !feeds.size) return;
      if (epoch !== generation || queued) { queued = false; void refresh(); }
      else schedule();
    });
    inflight = work;
    return work;
  }
  function subscribe(emit, caps = {}) {
    if (disposed) return () => {};
    const feed = { emit, en: String(caps.locale || "").startsWith("en"), signature: null };
    feeds.add(feed);
    if (snapshot || lastError) emitTo(feed);
    if (!snapshot || lastError || (timer === null && !inflight)) void refresh();
    return () => {
      feeds.delete(feed);
      if (!feeds.size) { generation++; stopTimer(); }
    };
  }
  function start(mode) {
    if (disposed) return { ok: false, why: "disposed" };
    const result = runner.start(mode, { before: snapshot });
    if (result.ok) {
      queued = Boolean(inflight);
      void refresh();
      result.done?.then(() => { queued = Boolean(inflight); void refresh(); });
    }
    return result;
  }
  function cancel() {
    if (disposed) return false;
    const operationId = snapshot?.receipt?.operationId || runner.status()?.operationId;
    const requested = runner.cancel?.(operationId) || false;
    if (requested) { queued = Boolean(inflight); void refresh(); }
    return requested;
  }
  function dispose() { disposed = true; generation++; stopTimer(); feeds.clear(); }
  return { subscribe, refresh, start, cancel, status: () => runner.status(), snapshot: () => snapshot, dispose };
}

function panelView(caps = {}) {
  const en = String(caps.locale || "").startsWith("en");
  const t = (zh, english) => en ? english : zh;
  const all = [
    { type: "metric", label: t("已清洗", "Applied"), value: { $: "data.appliedText" }, tone: { $: "data.tone" }, caption: { $: "data.pctText" } },
    { type: "progress", value: { $: "data.applied" }, max: { $: "data.total" } },
    { type: "callout", text: { $: "data.stateText" }, tone: { $: "data.stateTone" } },
    { type: "keyValue", items: [
      [t("待清洗", "Pending"), { $: "data.pendingText" }], [t("跳过 / 不适用", "Skipped"), { $: "data.skipText" }],
      [t("上次操作", "Last run"), { $: "data.lastText" }], [t("回执", "Receipt"), { $: "data.receiptText" }],
      [t("操作编号", "Operation"), { $: "data.operationText" }], [t("完成时间", "Finished"), { $: "data.endedText" }],
      [t("进程耗时", "Duration"), { $: "data.durationText" }], [t("运行版本", "Running"), { $: "data.runningVersion" }],
      [t("磁盘版本", "Disk"), { $: "data.diskVersion" }], [t("版本状态", "Reload"), { $: "data.versionText" }],
      [t("更新来源", "Update source"), { $: "data.sourceText" }],
      [t("提示词", "Prompt"), { $: "data.promptText" }], [t("备份", "Backup"), { $: "data.backupText" }], [t("注入", "Inject"), { $: "data.injectText" }],
    ] },
    { type: "callout", text: { $: "data.updatePolicyText" }, tone: "info" },
    { type: "text", text: { $: "data.receiptError" }, tone: "muted" },
    { type: "table", columns: [t("层级", "Layer"), t("已应用", "On"), t("未上", "Off")], rows: { $: "data.rows" } },
    { type: "table", columns: { $: "data.waitCols" }, rows: { $: "data.waitRows" } },
    { type: "list", items: { $: "data.detailItems" } },
    { type: "actions", items: [
      { label: t("清洗", "Apply"), action: "apply", icon: "bolt", style: "primary" },
      { label: t("刷新", "Refresh"), action: "refresh", icon: "refresh" },
      { label: t("停止本次", "Stop current"), action: "cancel-operation", icon: "stop" },
    ] },
    { type: "actions", items: [
      { label: t("复制报告", "Copy report"), action: "copy-report", icon: "summary" },
      { label: t("复制提示词", "Copy prompt"), action: "copy-prompt", icon: "copy" },
      { label: t("还原", "Revert"), action: "request-revert", icon: "archive", style: "plain" },
    ] },
    { type: "callout", text: { $: "data.revertHint" }, tone: "info" },
  ];
  const canCollapse = Array.isArray(caps.components) && caps.components.includes("collapsible");
  return canCollapse ? { v: 2, type: "stack", title: t("破甲", "Purge"), children: [{ type: "collapsible", label: { $: "data.summaryText" }, expanded: false, children: all }] } : { type: "stack", title: t("破甲", "Purge"), children: all };
}

export function installDshGo(ctx, options = {}) {
  let activeDispose = () => {};
  const injection = ctx.inject(["dshGo"], (host) => {
    const controller = createMobileController(options);
    let confirmation = false;
    const unregister = host.dshGo.panel("purge", {
      view: (_scope, caps) => {
        const view = panelView(caps);
        if (confirmation) {
          const content = view.children[0]?.type === "collapsible" ? view.children[0].children : view.children;
          content.push({ type: "confirm", id: "revert", confirmLabel: "确认还原", cancelLabel: "取消" });
        }
        return view;
      },
      data: (_scope, emit, caps) => controller.subscribe(emit, caps),
      actions: {
        refresh: () => { void controller.refresh(); return { refresh: true }; },
        "cancel-operation": () => ({ toast: controller.cancel() ? "已请求停止，等待真实退出回执" : "当前没有本进程持有的维护操作", refresh: true }),
        apply: (_scope, event) => {
          const result = controller.start("apply");
          return { toast: result.ok ? "开始清洗，完成后自动刷新" : result.why === "running" ? "正在执行，稍等" : "启动失败，请查看回执", refresh: true };
        },
        "request-revert": () => { confirmation = true; return { refresh: true }; },
        revert: (_scope, event) => {
          confirmation = false;
          if (event?.value?.confirmed !== true) return { toast: "已取消", refresh: true };
          const result = controller.start("revert");
          return { toast: result.ok ? "开始还原，完成后自动刷新" : result.why === "running" ? "正在执行，稍等" : "启动失败，请查看回执", refresh: true };
        },
        "copy-report": () => {
          const s = controller.snapshot();
          if (!s) return { toast: "还没读到数据" };
          const policy = buildMobilePayload(s);
          const lines = [
            `dsh-purge ${s.applied}/${s.total} 已应用 · ${s.pending} 待清洗`,
            `更新来源 ${policy.sourceText}\n更新策略 ${policy.updatePolicyText}`,
            `运行 ${identityText(s.runtime?.running)} / 磁盘 ${identityText(s.runtime?.disk)}`,
            `回执 ${receiptText(s.receipt, false)} · ${s.receipt?.operationId || "—"}`,
            ...s.waiting.map((row) => `#${row.id} ${row.name} — ${label(row.status, false)}\n${row.reason || ""} ${row.advice || ""}`),
          ];
          return { copy: lines.join("\n").slice(0, 8000), toast: "报告已复制" };
        },
        "copy-prompt": () => {
          const text = controller.snapshot()?.prompt?.text;
          if (!text) return { toast: "提示词是空的或尚未读取" };
          return { copy: text.slice(0, 8000), toast: text.length > 8000 ? `已复制前8000字（共${text.length}）` : "已复制" };
        },
      },
    });
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      controller.dispose();
      if (typeof unregister === "function") unregister();
    };
    activeDispose = dispose;
    if (typeof host.effect === "function") host.effect(() => dispose);
    return dispose;
  });
  return () => { activeDispose(); if (typeof injection === "function") injection(); };
}
