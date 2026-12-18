// Real patch engine behind the phone panel. The upstream maintenance engine is bundled
// in this package, so 「清洗」 rewrites the host @deepseek-ai tree instead of reporting
// a placeholder. Nothing here runs at import time.
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { ensureBase } from "./host-base.js";

const HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const STATE_DIR = path.join(HOME, "dsh-purge");
const LOCK_DIR = path.join(STATE_DIR, "locks");
const RECEIPT = path.join(STATE_DIR, "maintenance-receipt.json");
const CACHE_MS = 15_000;

let services;
function load() {
  if (!services) {
    services = Promise.all([import("./core.js"), import("./rules.js"), import("./state.js")])
      .then(([core, rules, state]) => ({ core, rules, state }));
  }
  return services;
}

export function hostBase() {
  try { return ensureBase(); } catch { return null; }
}

function ownerAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

/** Owner-pid lock: a live owner keeps the operation busy; a dead one is reclaimed once. */
async function takeLock() {
  await fsp.mkdir(LOCK_DIR, { recursive: true, mode: 0o700 });
  const dir = path.join(LOCK_DIR, "engine.lock");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await fsp.mkdir(dir, { mode: 0o700 });
      await fsp.writeFile(path.join(dir, "owner.json"), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { mode: 0o600 });
      return { release: async () => { try { await fsp.rm(dir, { recursive: true, force: true }); } catch { /* unknown owner stays */ } } };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let owner = null;
      try { owner = JSON.parse(await fsp.readFile(path.join(dir, "owner.json"), "utf8")); } catch { /* unreadable owner stays busy */ }
      if (owner && ownerAlive(owner.pid)) return null;
      if (!owner) {
        try {
          const stat = await fsp.stat(dir);
          if (Date.now() - stat.mtimeMs < 60_000) return null;
        } catch { /* raced away */ }
      }
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
  return null;
}

async function writeReceipt(value) {
  await fsp.mkdir(STATE_DIR, { recursive: true, mode: 0o700 });
  const temp = `${RECEIPT}.${process.pid}.${randomUUID()}.tmp`;
  await fsp.writeFile(temp, JSON.stringify(value) + "\n", { mode: 0o600 });
  await fsp.rename(temp, RECEIPT);
}

export async function readReceipt() {
  let raw;
  try { raw = JSON.parse(await fsp.readFile(RECEIPT, "utf8")); }
  catch (error) { return error?.code === "ENOENT" ? null : { state: "unknown", error: "receipt_unreadable", before: null }; }
  const count = (value) => Number.isSafeInteger(value) && value >= 0;
  const before = raw?.before && count(raw.before.applied) && count(raw.before.pending) && count(raw.before.total)
    && raw.before.total > 0 && raw.before.applied + raw.before.pending <= raw.before.total ? raw.before : null;
  const stamp = (value) => Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
  return {
    state: ["completed_unverified", "cancelled", "failed"].includes(raw?.state) ? raw.state : "unknown",
    mode: raw?.mode === "revert" ? "revert" : "apply",
    operationId: typeof raw?.operationId === "string" && /^[a-f0-9-]{36}$/i.test(raw.operationId) ? raw.operationId : null,
    startedAt: stamp(raw?.startedAt), endedAt: stamp(raw?.endedAt), exitCode: raw?.exitCode,
    durationMs: count(raw?.durationMs) ? raw.durationMs : null,
    error: typeof raw?.error === "string" ? raw.error.slice(0, 400) : null,
    hosts: Array.isArray(raw?.hosts) ? raw.hosts.filter((host) => typeof host === "string").slice(0, 8) : [],
    before,
  };
}

let cache;
let active = null;

/** Counts come from the real engine; discovery adds a deeper host scan only on demand. */
export async function snapshot({ fresh = false, discover = false } = {}) {
  if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  const base = hostBase();
  let data = null;
  let prompt = null;
  let failure = null;
  if (base) {
    try {
      const { core, rules, state } = await load();
      const raw = await core.gatherState();
      data = state.normalizeMobileState(raw, core);
      // A pinned local anchor override changes what apply and status look at, so the
      // panel has to be able to say whether it loaded and which entries it covers.
      // Attached after normalization: normalizeMobileState must stay byte-identical
      // to the upstream reference the tests compare against.
      try {
        const { summarizeAnchorOverrides, readAnchorOverrides } = await import("./anchor-overrides.js");
        data.anchorOverrides = summarizeAnchorOverrides(readAnchorOverrides());
      } catch { /* override evidence is optional */ }
      try {
        const { text } = rules.resolveInjectText(core.findDshHome());
        const body = String(text || "");
        prompt = { lines: body.split("\n").filter((line) => line.trim()).length, chars: body.length };
      } catch { /* prompt evidence is independent */ }
      if (discover) data.hosts = core.enumeratePatchAiBases({ discover: true });
    } catch (error) {
      failure = String(error?.message || error).slice(0, 300);
    }
  }
  const value = { base, data, prompt, failure };
  cache = { at: Date.now(), value };
  return value;
}

export function invalidate() { cache = undefined; }
export function busy() { return Boolean(active); }

/**
 * One maintenance pass against the live host. Returns a plain result object and never
 * throws for expected failures: no host root, no prompt, a held lock or an engine error
 * all come back as a reason the panel can show.
 */
export async function runOperation(mode, { signal } = {}) {
  if (active) return { ok: false, why: "running" };
  if (mode !== "apply" && mode !== "revert") return { ok: false, why: "invalid_mode" };
  if (signal?.aborted) return { ok: false, why: "cancelled" };

  const work = (async () => {
    const base = hostBase();
    if (!base) return { ok: false, why: "no_base" };
    const { core, rules } = await load();
    let before = null;
    try {
      const current = await core.gatherState();
      const tally = current.patch_details?.tally || {};
      before = { applied: Number(tally.applied) || 0, pending: Number(tally.pending) || 0, total: Number(tally.total) || 0 };
    } catch { /* evidence only */ }
    if (mode === "apply") {
      let prompt = "";
      try { prompt = String(rules.resolveInjectText(core.findDshHome()).text || ""); } catch { /* treated below */ }
      if (!prompt.trim()) return { ok: false, why: "no_prompt", before };
    }
    const lock = await takeLock();
    if (!lock) return { ok: false, why: "locked", before };
    const operationId = randomUUID();
    const started = Date.now();
    const receipt = {
      schema: 1, operationId, mode, state: "completed_unverified", pid: null, controllerPid: process.pid,
      startedAt: new Date(started).toISOString(), endedAt: null, durationMs: null, exitCode: 0,
      signal: null, error: null, before, hosts: [],
    };
    let outcome = null;
    try {
      if (signal?.aborted) throw Object.assign(new Error("cancelled"), { cancelled: true });
      // Single-host path only: the panel must never write a host tree other than the
      // one it resolved. applyPatchesAllHosts()/revertAllHosts() enumerate extra hosts.
      if (mode === "apply") {
        const patches = core.ALL_PATCHES;
        await core.backupAll(base);
        const report = await core.applyPatches(base, patches, { preserveClientBundles: false, forApply: true });
        outcome = { report, counts: report.length };
        receipt.hosts = [base];
      } else {
        outcome = await core.revertAll(base);
        receipt.hosts = [base];
      }
    } catch (error) {
      receipt.state = error?.cancelled ? "cancelled" : "failed";
      receipt.exitCode = 1;
      receipt.error = String(error?.message || error).slice(0, 400);
    } finally {
      receipt.endedAt = new Date().toISOString();
      receipt.durationMs = Date.now() - started;
      try { await writeReceipt(receipt); } catch { /* the panel still reports the outcome */ }
      await lock.release();
      invalidate();
    }
    const counts = { reverted: outcome?.reverted?.length || 0, errors: outcome?.errors?.length || 0 };
    return { ok: receipt.state === "completed_unverified", why: receipt.error ? "error" : null, receipt, counts, before };
  })();

  active = work.finally(() => { active = null; });
  return active;
}
