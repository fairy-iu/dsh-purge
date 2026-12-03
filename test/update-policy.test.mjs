import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import http from "node:http";
import https from "node:https";
import {
  SUGGESTED_UPDATE_SOURCE, resolveUpdateSource, createUpdatePreview,
  assertUpdateAllowed, pinnedArchiveUrl, resolvePinnedTarget, assertPayloadSource,
  isSourceRef, isCommitSha, githubRepoFromOrigin,
} from "../lib/update-policy.js";

const SHA = "a".repeat(40);
const SOURCE = { provider: "github", repo: "fairy-iu/dsh-purge", ref: "master", mode: "preview-only", protectLocalCustomizations: true };
function manifest(overrides = {}, extra = {}) {
  return { name: "dsh-purge", dshPurge: { updateSource: { ...SOURCE, ...overrides } }, ...extra };
}
function writable() {
  return resolveUpdateSource(manifest({ mode: "replace", protectLocalCustomizations: false }));
}
function hasCode(code) { return error => error?.code === code; }

// Only the pure policy is imported above. Updater behavior is exercised from a temporary
// fixture whose core/zip dependencies are inert stubs; real startup entrypoints never load.
async function withUpdater(pkg, run) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "purge-update-policy-test-"));
  const home = path.join(root, "home");
  const lib = path.join(root, "lib");
  const probes = { network: 0 };
  const originalHttp = http.request;
  const originalHttps = https.request;
  http.request = https.request = () => { probes.network += 1; throw new Error("unexpected network request"); };
  try {
    await fs.mkdir(lib, { recursive: true });
    await fs.mkdir(path.join(home, "dsh-purge"), { recursive: true });
    await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ type: "module", version: "1.1.73", ...pkg }));
    await fs.writeFile(path.join(home, "dsh-purge", "channel.json"), JSON.stringify({ channel: "stable", pin: "v1.2.0-beta.1" }));
    await fs.writeFile(path.join(lib, "update.js"), await fs.readFile(new URL("../lib/update.js", import.meta.url), "utf8"));
    await fs.writeFile(path.join(lib, "update-policy.js"), await fs.readFile(new URL("../lib/update-policy.js", import.meta.url), "utf8"));
    await fs.writeFile(path.join(lib, "core.js"), `export function findDshHome() { return ${JSON.stringify(home)}; }\nexport function atomicWriteSync() { throw new Error("unexpected persistent write"); }\n`);
    await fs.writeFile(path.join(lib, "zip-extract.js"), 'export function extractZipArchive() { throw new Error("unexpected archive extraction"); }\n');
    const updater = await import(pathToFileURL(path.join(lib, "update.js")).href);
    await run(updater, { root, home, probes });
    assert.equal(probes.network, 0, "protected and offline operations must not access the network");
  } finally {
    http.request = originalHttp;
    https.request = originalHttps;
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("unknown and legacy repository metadata keep full updates locked", () => {
  const source = resolveUpdateSource({ repository: { url: "https://github.com/YuJunZhiXue/dsh-purge" } });
  assert.equal(source.code, "SOURCE_UNCONFIGURED");
  assert.equal(source.suggestion.repo, "fairy-iu/dsh-purge");
  assert.equal(SUGGESTED_UPDATE_SOURCE.mode, "preview-only");
  assert.throws(() => assertUpdateAllowed(source, { force: true }), hasCode("SOURCE_UNCONFIGURED"));
});

test("incomplete or ambiguous source declarations fail closed", () => {
  for (const patch of [{ repo: "https://github.com/fairy-iu/dsh-purge" }, { ref: "../main" }, { provider: "gitlab" }, { mode: undefined }, { protectLocalCustomizations: undefined }, { betaRef: "--upload-pack=x" }]) {
    assert.equal(resolveUpdateSource(manifest(patch)).code, "SOURCE_INVALID");
  }
});

test("Git origin must agree with the explicit source", () => {
  assert.equal(githubRepoFromOrigin("git@github.com:fairy-iu/dsh-purge.git"), "fairy-iu/dsh-purge");
  assert.equal(githubRepoFromOrigin("https://github.com/fairy-iu/dsh-purge.git"), "fairy-iu/dsh-purge");
  assert.equal(githubRepoFromOrigin("https://github.com.evil.test/fairy-iu/dsh-purge.git"), "");
  assert.equal(resolveUpdateSource(manifest(), { origin: "https://github.com/fairy-iu/dsh-purge.git" }).configured, true);
  for (const origin of ["https://github.com/Community/dsh-purge.git", "unknown-origin", "https://example.test/fairy-iu/dsh-purge"]) {
    assert.equal(resolveUpdateSource(manifest(), { origin }).code, "SOURCE_ORIGIN_MISMATCH");
  }
});

test("metadata chooses branch explicitly and does not infer beta", () => {
  const source = resolveUpdateSource(manifest({ ref: "mobile/stable" }));
  assert.equal(source.ref, "mobile/stable");
  assert.equal(source.betaRef, "");
  assert.equal(resolveUpdateSource(manifest({ betaRef: "mobile/beta" })).betaRef, "mobile/beta");
});

test("mobile/native and declared customizations block even replace+force", () => {
  const mobile = resolveUpdateSource(manifest({ mode: "replace", protectLocalCustomizations: false }, { dshGo: { v: 1 } }));
  const declared = manifest({ mode: "replace", protectLocalCustomizations: false });
  declared.dshPurge.customizations = ["local-patches", "local-patches"];
  for (const source of [mobile, resolveUpdateSource(declared)]) {
    const preview = createUpdatePreview(source, { force: true, sha: SHA });
    assert.equal(preview.allowed, false);
    assert.equal(preview.code, "LOCAL_CUSTOMIZATIONS_PROTECTED");
    assert.equal(preview.pinned, true);
    assert.throws(() => assertUpdateAllowed(source, { force: true }), hasCode("LOCAL_CUSTOMIZATIONS_PROTECTED"));
  }
  assert.deepEqual(createUpdatePreview(resolveUpdateSource(declared)).customizations, ["local-patches"]);
});

test("preview-only mode blocks replacement even without customization marker", () => {
  const source = resolveUpdateSource(manifest({ protectLocalCustomizations: false }));
  assert.equal(createUpdatePreview(source).code, "UPDATE_PREVIEW_ONLY");
  assert.throws(() => assertUpdateAllowed(source, { force: true }), hasCode("UPDATE_PREVIEW_ONLY"));
  assert.equal(assertUpdateAllowed(writable()).allowed, true);
});

test("preview lists only caller-supplied targets and files and copies arrays", () => {
  const targets = [{ kind: "zip", dir: "/fixture/plugin" }];
  const files = ["lib", "package.json"];
  const preview = createUpdatePreview(resolveUpdateSource(manifest()), { targets, files, sha: "abcdef0" });
  assert.equal(preview.pinned, false);
  assert.equal(preview.sha, "");
  preview.targets[0].dir = "/changed";
  preview.files.push("other");
  assert.equal(targets[0].dir, "/fixture/plugin");
  assert.deepEqual(files, ["lib", "package.json"]);
});

test("archive URLs require an exact 40-character SHA and declared source", () => {
  const source = writable();
  for (const value of ["master", "v1.2.3", "abcdef0", "a".repeat(39), "g".repeat(40)]) {
    assert.equal(isCommitSha(value), false);
    assert.throws(() => pinnedArchiveUrl(source, value), hasCode("UPDATE_SHA_REQUIRED"));
  }
  assert.equal(pinnedArchiveUrl(source, SHA.toUpperCase()), `https://codeload.github.com/fairy-iu/dsh-purge/zip/${SHA}`);
  assert.equal(pinnedArchiveUrl(source, SHA, "tar.gz"), `https://codeload.github.com/fairy-iu/dsh-purge/tar.gz/${SHA}`);
  assert.throws(() => pinnedArchiveUrl(source, SHA, "exe"), hasCode("UPDATE_FORMAT_INVALID"));
});

test("Git source refs reject option injection and traversal-like components", () => {
  for (const ref of ["master", "mobile/stable", "v1.2.3", SHA]) assert.equal(isSourceRef(ref), true, ref);
  for (const ref of ["", "--main", "../main", "a..b", "a//b", "a/", "a/.hidden", "a.lock/b", "a.", "a?b", "x@{1}", "a b"]) assert.equal(isSourceRef(ref), false, ref);
});

test("remote precheck verifies repository identity before resolving a commit", async () => {
  const calls = [];
  const pinned = await resolvePinnedTarget(writable(), "mobile/stable", async url => {
    calls.push(url);
    return calls.length === 1 ? { full_name: SOURCE.repo } : { sha: SHA, html_url: `https://github.com/${SOURCE.repo}/commit/${SHA}` };
  });
  assert.deepEqual(calls, [`https://api.github.com/repos/${SOURCE.repo}`, `https://api.github.com/repos/${SOURCE.repo}/commits/mobile%2Fstable`]);
  assert.equal(pinned.sha, SHA);
  assert.equal(pinned.archiveUrl, pinnedArchiveUrl(writable(), SHA));
});

test("remote repository rename, disabled repo, wrong SHA and cross-repo commit fail", async () => {
  for (const metadata of [{ full_name: "Community/dsh-purge" }, { full_name: SOURCE.repo, disabled: true }, {}]) {
    let calls = 0;
    await assert.rejects(resolvePinnedTarget(writable(), "master", async () => { calls += 1; return metadata; }), hasCode("UPDATE_SOURCE_MISMATCH"));
    assert.equal(calls, 1);
  }
  for (const commit of [{ sha: "abcdef0" }, { sha: "b".repeat(40) }, { sha: SHA, html_url: `https://github.com/Community/dsh-purge/commit/${SHA}` }]) {
    let calls = 0;
    await assert.rejects(resolvePinnedTarget(writable(), SHA, async () => ++calls === 1 ? { full_name: SOURCE.repo } : commit));
  }
});

test("source/ref validation fails before invoking injected transport", async () => {
  let calls = 0;
  const transport = async () => { calls += 1; throw new Error("unexpected transport"); };
  await assert.rejects(resolvePinnedTarget(resolveUpdateSource({}), "master", transport), hasCode("SOURCE_UNCONFIGURED"));
  await assert.rejects(resolvePinnedTarget(writable(), "--main", transport), hasCode("UPDATE_REF_INVALID"));
  assert.equal(calls, 0);
});

test("archive manifest must match local package and repository/ref", () => {
  const local = manifest({ mode: "replace", protectLocalCustomizations: false });
  const source = resolveUpdateSource(local);
  assertPayloadSource(local, local, source);
  for (const remote of [{ ...local, name: "other" }, { name: "dsh-purge" }, manifest({ repo: "Community/dsh-purge" }), manifest({ ref: "other" }), null]) {
    assert.throws(() => assertPayloadSource(local, remote, source), hasCode("UPDATE_PAYLOAD_SOURCE_MISMATCH"));
  }
  assert.throws(() => assertPayloadSource({}, {}, source), hasCode("UPDATE_PAYLOAD_SOURCE_MISMATCH"));
});

test("protected updater preview/check/force use no network or persistent writes", async () => {
  await withUpdater(manifest({ mode: "replace", protectLocalCustomizations: false }, { dshGo: { v: 1 } }), async (updater, { root }) => {
    const preview = await updater.handleUpdateOp({ op: "preview", force: true });
    assert.equal(preview.preview, true);
    assert.equal(preview.allowed, false);
    assert.equal(preview.code, "LOCAL_CUSTOMIZATIONS_PROTECTED");
    assert.equal(preview.source.repo, SOURCE.repo);
    assert.deepEqual(preview.targets, [{ kind: "zip", dir: root }]);
    assert.equal(preview.files.length, 10);
    assert.equal(preview.files.includes("package.json"), true);
    for (const op of ["check", "status", "versions"]) {
      const checked = await updater.handleUpdateOp({ op });
      assert.equal(checked.updateLocked, true);
      assert.equal(checked.applied, false);
      assert.equal(checked.hasUpdate, false);
    }
    for (const op of ["apply", "switch", "rollback", "channel"]) {
      await assert.rejects(updater.handleUpdateOp({ op, force: true, ref: "v1.2.3", channel: "beta" }), hasCode("LOCAL_CUSTOMIZATIONS_PROTECTED"));
    }
    await assert.rejects(updater.applyUpdate({ force: true, resolveRemote: true }), hasCode("LOCAL_CUSTOMIZATIONS_PROTECTED"));
    const skipped = await updater.autoUpdateIfNeeded();
    assert.equal(skipped.skipped, "manual-only");
  });
});

test("every destination is checked before network, including protected linked copies", async () => {
  await withUpdater(manifest({ mode: "replace", protectLocalCustomizations: false }), async (updater, { root }) => {
    const dest = path.join(root, "linked-copy");
    await fs.mkdir(dest);
    const jobs = [{ kind: "zip", dir: root }, { kind: "zip", dir: dest }];
    await fs.writeFile(path.join(dest, "package.json"), JSON.stringify(manifest({ mode: "replace", protectLocalCustomizations: false }, { dshGo: { v: 1 } })));
    await assert.rejects(updater.applyUpdate(jobs, { force: true, resolveRemote: true }), hasCode("LOCAL_CUSTOMIZATIONS_PROTECTED"));
    await fs.writeFile(path.join(dest, "package.json"), JSON.stringify(manifest({ mode: "replace", protectLocalCustomizations: false, repo: "Community/dsh-purge" })));
    await assert.rejects(updater.applyUpdate(jobs, { force: true }), /来源不一致/);
    await fs.writeFile(path.join(dest, "package.json"), JSON.stringify({ name: "dsh-purge" }));
    await assert.rejects(updater.applyUpdate(jobs, { force: true }), hasCode("SOURCE_UNCONFIGURED"));
  });
});

test("unconfigured updater exposes metadata suggestion without contacting old source", async () => {
  await withUpdater({ name: "dsh-purge", dshGo: { v: 1 } }, async updater => {
    const preview = await updater.handleUpdateOp({ op: "preview", resolveRemote: true });
    assert.equal(preview.code, "SOURCE_UNCONFIGURED");
    assert.equal(preview.suggestion.repo, SOURCE.repo);
    const checked = await updater.checkUpdate();
    assert.equal(checked.updateLocked, true);
    await assert.rejects(updater.applyUpdate({ force: true }), hasCode("SOURCE_UNCONFIGURED"));
  });
});
