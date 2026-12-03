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
  if (states.some((s) => ['partial', 'drifted', 'applied', 'pending'].includes(s))) return 'partial';
  if (states.includes('unknown')) return 'unknown';
  return 'partial';
}

export function createDetailRow(patch, files = [], options = {}) {
  const evidence = files.map((item) => ({ ...item }));
  const status = classifyEvidence(evidence, options);
  const [reason, advice, advice_code] = MESSAGES[status];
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
