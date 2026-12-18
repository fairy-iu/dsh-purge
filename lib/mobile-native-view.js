// Mobile panel based on fairy-iu/dsh-purge @ 0652a6f. Read-only status layout r1.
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

const reasons = {
  no_needle: ['当前版本未匹配到原文或已应用标记。', 'No original text or applied marker matched.'],
  no_file: ['组件存在，预期文件缺失。', 'Component found but file missing.'],
  no_pkg: ['未安装对应组件。', 'Component not installed.'],
  partial: ['只核实了部分目标。', 'Only some targets verified.'],
  drifted: ['检测到冲突标记。', 'Conflicting markers detected.'],
  unknown: ['证据不足，无法确认完成。', 'Insufficient evidence.'],
  mixed_absence: ['文件缺失且其余目标未匹配，未发现成功标记。', 'Missing file and no match elsewhere. No success marker.'],
  pending: ['仍有原文。', 'Original text still present.'],
  optional_target_absent: ['可选组件未安装。', 'Optional component absent.'],
  migration_not_needed: ['无需迁移旧配置。', 'No legacy migration needed.'],
  na: ['当前平台或配置不适用。', 'Not applicable here.'],
};

// Tones keep a failed anchor and a missing package visually distinct on the phone.
const TONES = {
  pending: 'warn', partial: 'warn', drifted: 'bad', unknown: 'warn',
  no_needle: 'warn', no_file: 'bad', missing_file: 'bad', no_pkg: 'muted', na: 'muted', skipped: 'muted',
};

// One list row per entry, so every reason stays readable instead of collapsing into
// a single wrapped text block. A phone list draws at most 49 rows, and list items do
// not count against the panel node budget, so entries are split across a few lists
// instead of being cut off.
const LIST_ROWS = 49;
// 49 rows per list × 2 lists covers the 80+ patch groups this engine ships with,
// without ever cutting an entry off behind "还有 N 条".
const GROUP_COUNT = 2;
function detailItem(row, en) {
  const state = label(row.status, en);
  const files = Array.isArray(row.files) ? row.files : [];
  const reason = (reasons[row.advice_code] || reasons[row.status] || reasons.unknown)?.[en ? 1 : 0] || '';
  const targets = files.map(f => `${String(f.key || 'target').replaceAll('_', ' ')}: ${label(f.state, en)}`).join(' · ');
  const name = String(row.name || '').replaceAll('_', ' ').slice(0, 80);
  const subtitle = [name, targets, reason].filter(Boolean).join(' · ').slice(0, 200);
  return { title: `#${row.id} · ${state}`.slice(0, 80), subtitle, tone: TONES[row.status] || 'info' };
}

function details(waiting, en) {
  const counts = new Map();
  for (const row of waiting) {
    const state = label(row.status, en);
    counts.set(state, (counts.get(state) || 0) + 1);
  }
  // The view binds a fixed number of lists, and an empty one draws a placeholder, so
  // an unused slot carries one honest closing row instead.
  const closing = (slot) => {
    if (!waiting.length) {
      return slot === 0
        ? [{ title: en ? 'Nothing left to apply' : '没有未完全应用的条目', subtitle: en ? 'Every target was verified as applied.' : '全部目标均已核实为已应用。', tone: 'good' }]
        : [{ title: en ? 'Evidence is complete' : '证据已完整', subtitle: en ? 'Use Copy report to keep a record.' : '需要留档可用「复制报告」。', tone: 'muted' }];
    }
    return [{
      title: en ? `${waiting.length} entries total` : `共 ${waiting.length} 条`,
      subtitle: en ? 'Every entry is listed above; Copy report exports the full list.' : '明细已在上方列完；完整清单可用「复制报告」。',
      tone: 'muted',
    }];
  };
  const groups = Array.from({ length: GROUP_COUNT }, (_, slot) => {
    const rows = waiting.slice(slot * LIST_ROWS, (slot + 1) * LIST_ROWS).map(row => detailItem(row, en));
    return rows.length ? rows : closing(slot);
  });
  const summary = [...counts].map(([name, count]) => `${name} ${count}`).join(' · ');
  const heading = en ? `Details · ${waiting.length} not fully applied` : `未完全应用 ${waiting.length} 条`;
  return { detailGroups: groups, detailSummary: [heading, summary].filter(Boolean).join('\n') };
}

export function buildMobilePayload(s, en = false) {
  const t = (zh, english) => en ? english : zh;
  const receipt = s.receipt;
  const overrides = s.anchorOverrides;
  const running = receipt?.state === "running";
  const uncertain = receipt?.state === "unknown";
  const failed = ["failed", "cancelled"].includes(receipt?.state);
  const needsReload = s.runtime?.needsReload;
  const update = s.maintenanceUpdate;
  const sourceText = !update ? t("暂无来源数据", "No source data") : update.source?.configured ? `${String(update.source.repo).slice(0, 120)} · ${String(update.source.ref).slice(0, 100)}` : t("尚未配置更新来源", "Update source unconfigured");
  const updatePolicyText = !update ? t("等待来源策略数据", "Source policy unavailable") : [String(update.code || "").slice(0, 80), String(update.error || "").slice(0, 240)].filter(Boolean).join(" · ") || t("清单声明允许；远端与写入结果另需核验。", "Allowed by manifest; remote and write results need verification.");
  // One line, same place as the other evidence rows: whether a pinned local anchor is in play.
  const overrideText = !overrides || !overrides.exists
    ? t("未钉本地锚点", "No local anchor pinned")
    : !overrides.ok
      ? t(`覆盖文件读取失败：${(overrides.errors?.[0] || "").slice(0, 80)}`, `Override file unreadable: ${(overrides.errors?.[0] || "").slice(0, 80)}`)
      : t(`已钉 ${overrides.count} 条：#${(overrides.ids || []).join('/')}`, `${overrides.count} pinned: #${(overrides.ids || []).join('/')}`);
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
  const waiting = Array.isArray(s.waiting) ? s.waiting : [];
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
    overrideText,
    rows: s.groups.map((g) => [layerName(g.key, en), String(g.applied), String(g.pending + g.other)]),
    ...details(waiting, en),
    ...(s.missingBase ? { detailSummary: t('状态 r1 · 暂无可核实的数据', 'Status r1 · No verifiable data') } : {}),
    backupText: s.hasBackup ? t("有", "yes") : t("无", "no"), injectText: String(s.inject || "—").slice(0, 240),
    summaryText: `${s.applied}/${s.total} · ${pct}%${needsReload ? t(" · 待重载", " · reload") : uncertain ? t(" · 结果未知", " · unknown") : ""}`,
    revertHint: t("还原会先显示确认；进程完成与实际状态分别核验。", "Revert asks for confirmation; process completion and state are checked separately."),
  };
}

function panelView(caps = {}) {
  const en = String(caps.locale || "").startsWith("en");
  const t = (zh, english) => en ? english : zh;
  // Always visible: the number that matters plus the one action a user opens this for.
  const summary = [
    { type: "metric", label: t("已清洗", "Applied"), value: { $: "data.appliedText" }, tone: { $: "data.tone" }, caption: { $: "data.pctText" } },
    { type: "progress", value: { $: "data.applied" }, max: { $: "data.total" } },
    { type: "callout", text: { $: "data.stateText" }, tone: { $: "data.stateTone" } },
    { type: "actions", items: [
      { label: t("清洗", "Apply"), action: "apply", icon: "bolt", style: "primary" },
      { label: t("刷新", "Refresh"), action: "refresh", icon: "refresh" },
      { label: t("停止本次", "Stop current"), action: "cancel-operation", icon: "stop" },
    ] },
  ];
  // Evidence detail stays folded: it is many rows and rarely the first thing needed.
  const evidence = [
    { type: "keyValue", items: [
      [t("待清洗", "Pending"), { $: "data.pendingText" }], [t("跳过 / 不适用", "Skipped"), { $: "data.skipText" }],
      [t("上次操作", "Last run"), { $: "data.lastText" }], [t("回执", "Receipt"), { $: "data.receiptText" }],
      [t("操作编号", "Operation"), { $: "data.operationText" }], [t("完成时间", "Finished"), { $: "data.endedText" }],
      [t("进程耗时", "Duration"), { $: "data.durationText" }], [t("运行版本", "Running"), { $: "data.runningVersion" }],
      [t("磁盘版本", "Disk"), { $: "data.diskVersion" }], [t("版本状态", "Reload"), { $: "data.versionText" }],
      [t("更新来源", "Update source"), { $: "data.sourceText" }],
      [t("提示词", "Prompt"), { $: "data.promptText" }], [t("备份", "Backup"), { $: "data.backupText" }], [t("注入", "Inject"), { $: "data.injectText" }],
      [t("本地锚点", "Local anchors"), { $: "data.overrideText" }],
    ] },
    { type: "callout", text: { $: "data.updatePolicyText" }, tone: "info" },
    { type: "text", text: { $: "data.receiptError" }, tone: "muted" },
    { type: "table", columns: [t("层级", "Layer"), t("已应用", "On"), t("未上", "Off")], rows: { $: "data.rows" } },
    { type: "text", text: { $: "data.detailSummary" } },
    ...[0, 1].map(i => ({ type: "list", items: { $: `data.detailGroups[${i}]` } })),
  ];
  const tail = [
    { type: "actions", items: [
      { label: t("复制报告", "Copy report"), action: "copy-report", icon: "summary" },
      { label: t("复制提示词", "Copy prompt"), action: "copy-prompt", icon: "copy" },
      { label: t("还原", "Revert"), action: "request-revert", icon: "archive", style: "plain" },
    ] },
    { type: "callout", text: { $: "data.revertHint" }, tone: "info" },
  ];
  const canCollapse = Array.isArray(caps.components) && caps.components.includes("collapsible");
  return canCollapse
    ? {
        v: 2,
        type: "stack",
        title: t("破甲", "Purge"),
        children: [
          ...summary,
          { type: "collapsible", label: t("未完全应用与证据", "Details and evidence"), expanded: false, children: evidence },
          ...tail,
        ],
      }
    : { type: "stack", title: t("破甲", "Purge"), children: [...summary, ...evidence, ...tail] };
}

export function originalPanel(confirmation) {
  return {
      view: (_scope, caps) => {
        const view = panelView(caps);
        if (confirmation) {
          // The confirmation must sit outside the folded evidence block, otherwise the
          // control that asks for it stays collapsed and 还原 appears to do nothing.
          view.children.push({ type: "confirm", id: "revert", confirmLabel: "确认还原", cancelLabel: "取消" });
        }
        return view;
      },
  }.view;
}
