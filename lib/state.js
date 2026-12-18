// verbatim from fairy-iu/dsh-purge @ 0652a6f lib/mobile.js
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

export { label, layerName, LABELS, LAYERS };
