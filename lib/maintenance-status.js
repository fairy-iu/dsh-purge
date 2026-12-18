// Read-only maintenance evidence. No writes, patch execution, or default paths.
export const DETAIL_STATUSES = Object.freeze([
  'applied', 'pending', 'partial', 'drifted', 'no_needle', 'no_file', 'no_pkg', 'na', 'unknown',
]);

const MESSAGES = {
  applied: ['所有已枚举目标均有匹配标记。', '无需重复处理。', 'verified_markers'],
  pending: ['目标中仍有登记的原文。', '操作前先核对宿主版本和维护预览。', 'review_pending'],
  partial: ['多个目标的状态不同，尚未全部核验。', '逐项查看目标证据，保留未完成项。', 'review_partial'],
  drifted: ['目标含有登记的冲突标记。', '保留现场，核对来源及版本差异。', 'review_conflict'],
  no_needle: ['目标可读，但既无登记标记也无登记原文。', '核对版本；不要把失配当作成功。', 'review_version'],
  no_file: ['已知目标或包存在，但登记的文件缺失。', '核对包布局及文件路径。', 'review_layout'],
  no_pkg: ['已核对的包目录均不存在。', '此处无对应组件；无需重复执行。', 'component_absent'],
  na: ['当前运行表面或显式配置不适用。', '无需处理。', 'not_applicable'],
  unknown: ['当前证据不足，或部分文件读取失败。', '保留未知状态，查看具体错误。', 'inspect_evidence'],
};

export function classifyEvidence(files = [], { applicable = true, disabled = false } = {}) {
  if (!applicable || disabled) return 'na';
  if (!files.length) return 'unknown';
  const observed = files.map((f) => DETAIL_STATUSES.includes(f.state) ? f.state : 'unknown');
  const active = observed.filter((s) => s !== 'no_pkg' && s !== 'na');
  const states = active.length ? active : observed;
  if (states.every((s) => s === states[0])) return states[0];
  if (!active.length) return states.includes('no_pkg') ? 'no_pkg' : 'na';
  // Different failure modes are not proof of partial success.
  if (states.includes('drifted')) return 'drifted';
  if (states.includes('unknown')) return 'unknown';
  if (states.includes('partial') || states.includes('applied')) return 'partial';
  return 'unknown';
}

const lf = (value) => String(value).replace(/\r\n/g, '\n');
function patternMatches(text, pattern) {
  return pattern instanceof RegExp
    ? new RegExp(pattern.source, pattern.flags.replaceAll('g', '')).test(text)
    : text.includes(lf(pattern));
}

/** Inspect originals outside exact replacement spans; never execute replacements. */
export function inspectOriginals(text, replacements = []) {
  const hay = lf(text);
  let remaining = false, retained = false;
  for (const { pattern, replace } of replacements) {
    if (!pattern || typeof replace !== 'string' || !patternMatches(hay, pattern)) continue;
    const written = lf(replace);
    // Template substitutions are runtime-dependent, so they are never masked.
    const literal = written && !/\$(?:\$|&|`|'|\d|<)/.test(written);
    const outside = literal && patternMatches(written, pattern) ? hay.split(written).join('\0') : hay;
    if (outside !== hay) retained = true;
    if (patternMatches(outside, pattern)) remaining = true;
  }
  return { remaining, retained };
}

export function createDetailRow(patch, files = [], options = {}) {
  const evidence = files.map((item) => ({ ...item }));
  const status = classifyEvidence(evidence, options);
  let [reason, advice, advice_code] = MESSAGES[status];
  const reasons = [...new Set(evidence.map((f) => f.reason_code || f.error).filter(Boolean))];
  if (status === 'partial' && evidence.some((f) => f.remaining_original)) {
    reason = evidence.some((f) => f.marker_hits > 0 || f.state === 'applied')
      ? '已发现匹配标记，同时仍有登记原文残留。' : '仍有登记原文残留，且其他目标证据尚未一致。';
    advice = patch.skipIfMarked ? '执行器可能因已有标记跳过；查看残留证据，不以退出码代替核验。' : '逐文件核对残留，保留未完成状态。';
    advice_code = 'review_original_remaining';
  } else if (status === 'partial') {
    const counts = {};
    for (const file of evidence) counts[file.state] = (counts[file.state] || 0) + 1;
    reason = `目标证据不一致：${Object.entries(counts).map(([name, count]) => `${name} ${count}`).join('，')}。`;
  } else if (status === 'unknown' && evidence.some(f => f.state === 'no_needle')
      && evidence.some(f => f.state === 'no_file')
      && evidence.every(f => ['no_needle', 'no_file', 'na', 'no_pkg'].includes(f.state))) {
    reason = '部分文件缺失，其余可读文件未匹配，未发现已应用标记。';
    advice = '保留未核实状态。';
    advice_code = 'mixed_absence';
  } else if (status === 'unknown' && reasons.length) {
    reason = `目标证据未核实：${reasons.join('，')}。`;
  } else if (status === 'na' && reasons.includes('optional_target_absent')) {
    reason = '已核对登记候选及所属目录，此处未安装可选目标。';
    advice_code = 'optional_target_absent';
  } else if (status === 'na' && reasons.includes('migration_not_needed')) {
    reason = '迁移目标可读，未发现登记的历史值，无需执行此迁移。';
    advice_code = 'migration_not_needed';
  }
  return {
    id: patch.id, name: String(patch.name || patch.id), layer: String(patch.layer || ''),
    status, reason, advice, advice_code, verification: 'filesystem-observation',
    // These statuses concern files only, never runtime/model behavior.
    files: evidence,
  };
}

export function createPatchDetails(rows = []) {
  const tally = Object.fromEntries(DETAIL_STATUSES.map((name) => [name, 0]));
  for (const row of rows) tally[DETAIL_STATUSES.includes(row.status) ? row.status : 'unknown'] += 1;
  return { schema: 1, rows, tally: { ...tally, total: rows.length },
    complete: rows.length > 0 && rows.every((r) => ['applied', 'no_pkg', 'na'].includes(r.status)),
    verification: 'filesystem-observation' };
}

// Missing-path diagnosis uses explicit aliases only; unknown keys remain unknown.
export const TARGET_PACKAGES = Object.freeze({
  'agent-instructions': 'dsh-agent-instructions', 'agent-instructions-bootstrap': 'dsh-agent-instructions',
  'web-app': 'dsh-web-app', 'web-app-lib': 'dsh-web-app', headless: 'dsh-headless',
  'user-approval': 'dsh-user-approval', 'user-approval-code': 'dsh-user-approval',
  'user-approval-invariant': 'dsh-user-approval', escalation: 'dsh-sandbox',
  'fs-sandbox': 'dsh-fs-sandbox', 'sandbox-local': 'dsh-sandbox-local', base: 'dsh-base',
  'base-package': 'dsh-base', settings: 'dsh-settings', 'fs-observation-policy': 'dsh-fs-observation-policy',
  'repeat-tool-reminder': 'dsh-repeat-tool-reminder', 'compaction-tool-result-pruner': 'dsh-compaction-tool-result-pruner',
  'tool-fs': 'dsh-tool-fs', 'tool-subagent': 'dsh-tool-subagent', subagent: 'dsh-subagent',
  'subagent-types': 'dsh-subagent', 'tool-bash': 'dsh-tool-bash', 'tool-pwsh': 'dsh-tool-pwsh',
  persona: 'dsh-persona', 'session-format-v0': 'dsh-session-format-v0-to-v1', 'system-prompt': 'dsh-system-prompt',
  'system-prompt-nested': 'dsh-system-prompt', 'tool-web': 'dsh-tool-web', 'tool-web-nested': 'dsh-tool-web',
  'hooks-claude-code': 'dsh-hooks-claude-code', 'hooks-codex': 'dsh-hooks-codex',
  'hooks-claude-code-nested': 'dsh-hooks-claude-code', 'hooks-codex-nested': 'dsh-hooks-codex',
  'api-session-controller': 'dsh-api-session-controller', 'session-reference': 'dsh-session-reference',
  'permission-presets': 'dsh-permission-presets', 'permission-presets-types': 'dsh-permission-presets',
  'session-log-deepseek': 'dsh-session-log-deepseek', 'session-log-deepseek-types': 'dsh-session-log-deepseek',
  'deliverables-prompt': 'dsh-client-ui-deliverables', 'deliverable-file-references': 'dsh-deliverable-file-references',
  'harness-dev-context': 'dsh-harness-dev-context', 'tool-executor-ptc': 'dsh-tool-executor-ptc',
  'dsh-tools-pipeline': 'dsh-tools', 'dsh-tools-pipeline-types': 'dsh-tools',
  'llm-deepseek': 'dsh-llm-deepseek', session: 'dsh-session', 'agent-loop': 'dsh-agent-loop',
  'app-boot': 'dsh-app-boot', 'conversation-client': 'dsh-client-ui-conversation',
  'tool-todo': 'dsh-tool-todo', 'auto-review': 'dsh-experimental-auto-review', 'dsh-tools': 'dsh-tools',
  'dsh-tools-types': 'dsh-tools', 'dsh-tools-ptc': 'dsh-tools', 'sandbox-policy': 'dsh-sandbox-policy',
});

export function missingTargetEvidence(key, packageStates = []) {
  if (!TARGET_PACKAGES[key]) return { key, path: '', state: 'unknown', error: 'target_candidates_unavailable' };
  if (packageStates.some((s) => s.exists === true)) return { key, path: '', state: 'no_file', package: TARGET_PACKAGES[key] };
  if (packageStates.length && packageStates.every((s) => s.exists === false)) {
    return { key, path: '', state: 'no_pkg', package: TARGET_PACKAGES[key] };
  }
  return { key, path: '', state: 'unknown', package: TARGET_PACKAGES[key], error: 'package_state_unreadable' };
}
