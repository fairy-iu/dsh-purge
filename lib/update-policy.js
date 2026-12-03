// Pure update-source and local-customization policy. No filesystem, network or host imports.
const SHA40 = /^[0-9a-f]{40}$/i;
const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9_.-]+$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
export const SUGGESTED_UPDATE_SOURCE = Object.freeze({
  provider: "github", repo: "fairy-iu/dsh-purge", ref: "master",
  mode: "preview-only", protectLocalCustomizations: true,
});

export function updatePolicyError(code, message, preview) {
  return Object.assign(new Error(message), { code, ...(preview ? { preview } : {}) });
}
export function isCommitSha(value) { return typeof value === "string" && SHA40.test(value); }
export function isSourceRef(value) {
  return typeof value === "string" && REF.test(value) && !value.includes("..") &&
    !value.includes("//") && value.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock"));
}
export function githubRepoFromOrigin(value) {
  const raw = String(value || "").trim();
  const match = raw.match(/^(?:https:\/\/github\.com\/|git@github\.com:)([^?#\s]+?)(?:\.git)?\/?$/i);
  return match && validRepo(match[1]) ? match[1] : "";
}
function validRepo(repo) {
  return typeof repo === "string" && REPO.test(repo) && ![".", ".."].includes(repo.split("/")[1]) && !repo.endsWith(".git");
}

export function resolveUpdateSource(manifest = {}, { origin = "" } = {}) {
  const raw = manifest?.dshPurge?.updateSource;
  const customizations = [
    ...(manifest?.dshGo ? ["mobile-native"] : []),
    ...(Array.isArray(manifest?.dshPurge?.customizations) ? manifest.dshPurge.customizations.filter(x => typeof x === "string" && x.trim()) : []),
  ];
  const result = { configured: false, provider: "github", repo: "", ref: "", betaRef: "", mode: "preview-only",
    protectLocalCustomizations: true, customizations: [...new Set(customizations)], suggestion: { ...SUGGESTED_UPDATE_SOURCE } };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...result, code: "SOURCE_UNCONFIGURED", error: "尚未配置本分支更新来源；请先登记 dshPurge.updateSource，整包更新保持锁定。" };
  }
  if (raw.provider !== "github" || !validRepo(raw.repo) || !isSourceRef(raw.ref) ||
      (raw.betaRef != null && !isSourceRef(raw.betaRef)) ||
      !["preview-only", "replace"].includes(raw.mode) || typeof raw.protectLocalCustomizations !== "boolean") {
    return { ...result, code: "SOURCE_INVALID", error: "更新来源元数据不完整或格式异常；整包更新保持锁定。" };
  }
  const originRepo = githubRepoFromOrigin(origin);
  if (origin && (!originRepo || originRepo.toLowerCase() !== raw.repo.toLowerCase())) {
    return { ...result, code: "SOURCE_ORIGIN_MISMATCH", error: "声明的更新仓库与本地 Git origin 不一致；请核对分支来源。" };
  }
  return { ...result, configured: true, repo: raw.repo, ref: raw.ref, betaRef: raw.betaRef || "", mode: raw.mode,
    protectLocalCustomizations: raw.protectLocalCustomizations, code: "", error: "" };
}

export function requireUpdateSource(source) {
  if (!source?.configured) throw updatePolicyError(source?.code || "SOURCE_UNCONFIGURED", source?.error || "更新来源尚未确认。");
  return source;
}
export function createUpdatePreview(source, { ref, sha = "", targets = [], files = [] } = {}) {
  const customizations = source?.customizations || [];
  const reason = !source?.configured ? source?.code || "SOURCE_UNCONFIGURED"
    : customizations.length || source.protectLocalCustomizations ? "LOCAL_CUSTOMIZATIONS_PROTECTED"
    : source.mode !== "replace" ? "UPDATE_PREVIEW_ONLY" : "";
  return { ok: !reason, preview: true, allowed: !reason, code: reason, source: {
    configured: Boolean(source?.configured), provider: "github", repo: source?.repo || "", ref: ref || source?.ref || "",
    mode: source?.mode || "preview-only", protectLocalCustomizations: source?.protectLocalCustomizations !== false,
  }, sha: isCommitSha(sha) ? sha.toLowerCase() : "", pinned: isCommitSha(sha),
  customizations: [...customizations], targets: targets.map(x => ({ ...x })), files: [...files],
  suggestion: source?.configured ? undefined : { ...SUGGESTED_UPDATE_SOURCE },
  error: !source?.configured ? source?.error || "更新来源尚未确认。"
    : reason === "LOCAL_CUSTOMIZATIONS_PROTECTED" ? "手机原生适配或本地定制受到保护；整包覆盖已锁定，force 不会跳过此检查。请先预览并人工合并。"
    : reason ? "本分支仅开放更新预览；整包覆盖已锁定。" : "" };
}
export function assertUpdateAllowed(source, input = {}) {
  const preview = createUpdatePreview(source, input);
  if (!preview.allowed) throw updatePolicyError(preview.code, preview.error, preview);
  return preview;
}
export function pinnedArchiveUrl(source, sha, format = "zip") {
  requireUpdateSource(source);
  if (!isCommitSha(sha)) throw updatePolicyError("UPDATE_SHA_REQUIRED", "下载必须固定完整的 40 位提交 SHA。");
  if (!["zip", "tar.gz"].includes(format)) throw updatePolicyError("UPDATE_FORMAT_INVALID", "更新归档格式异常。");
  return `https://codeload.github.com/${source.repo}/${format}/${sha.toLowerCase()}`;
}

// readJson is injected: callers/tests control transport; this module never opens a socket.
export async function resolvePinnedTarget(source, ref, readJson) {
  requireUpdateSource(source);
  if (!isSourceRef(ref)) throw updatePolicyError("UPDATE_REF_INVALID", "更新版本引用格式异常。");
  const base = `https://api.github.com/repos/${source.repo}`;
  const metadata = await readJson(base);
  if (metadata?.full_name?.toLowerCase() !== source.repo.toLowerCase() || metadata?.disabled === true) {
    throw updatePolicyError("UPDATE_SOURCE_MISMATCH", "远端仓库身份与声明来源不一致；更新已停止。");
  }
  const commit = await readJson(`${base}/commits/${encodeURIComponent(ref)}`);
  if (!isCommitSha(commit?.sha) || (isCommitSha(ref) && commit.sha.toLowerCase() !== ref.toLowerCase())) {
    throw updatePolicyError("UPDATE_SHA_MISMATCH", "远端提交未返回匹配的完整 SHA；更新已停止。");
  }
  const expectedUrl = `https://github.com/${source.repo}/commit/${commit.sha}`.toLowerCase();
  if (typeof commit.html_url !== "string" || commit.html_url.toLowerCase() !== expectedUrl) {
    throw updatePolicyError("UPDATE_SOURCE_MISMATCH", "远端提交来源与声明仓库不一致；更新已停止。");
  }
  return { repo: source.repo, ref, sha: commit.sha.toLowerCase(), archiveUrl: pinnedArchiveUrl(source, commit.sha) };
}

export function assertPayloadSource(localManifest, remoteManifest, source) {
  requireUpdateSource(source);
  const remoteSource = resolveUpdateSource(remoteManifest);
  if (typeof localManifest?.name !== "string" || !localManifest.name ||
      remoteManifest?.name !== localManifest.name || !remoteSource.configured ||
      remoteSource.repo.toLowerCase() !== source.repo.toLowerCase() || remoteSource.ref !== source.ref) {
    throw updatePolicyError("UPDATE_PAYLOAD_SOURCE_MISMATCH", "归档包名或更新来源元数据不匹配；未覆盖本机文件。");
  }
}
