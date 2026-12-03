// Bounded receipts for explicitly requested CLI work. Importing starts no child or timer.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

const RECEIPT_NAME = "maintenance-receipt.json";
const LOCK_NAME = "maintenance-runner.lock";
const MAX_RECEIPT_BYTES = 512 * 1024;
const TERMINAL = new Set(["completed_unverified", "failed", "cancelled", "unknown"]);

function assertDirectory(dir, create = false) {
  let stat;
  try { stat = fs.lstatSync(dir); }
  catch (error) {
    if (!create || error?.code !== "ENOENT") throw error;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    stat = fs.lstatSync(dir);
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("unsafe_state_directory");
}
function readRegular(file, maxBytes) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("unsafe_receipt_file");
  if (stat.size > maxBytes) throw new Error("receipt_too_large");
  return fs.readFileSync(file, "utf8");
}
function readOwner(stateDir) {
  const lock = path.join(stateDir, LOCK_NAME);
  assertDirectory(lock);
  const owner = JSON.parse(readRegular(path.join(lock, "owner.json"), 2048));
  if (typeof owner?.operationId !== "string" || !Number.isSafeInteger(owner.controllerPid) || owner.controllerPid <= 0) throw new Error("invalid_runner_owner");
  return owner;
}
function atomicReceipt(file, value) {
  assertDirectory(path.dirname(file));
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("unsafe_receipt_file");
  } catch (error) { if (error?.code !== "ENOENT") throw error; }
  const text = JSON.stringify(value) + "\n";
  if (Buffer.byteLength(text) > MAX_RECEIPT_BYTES) throw new Error("receipt_too_large");
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch { /* already renamed */ }
  }
}
function processAlive(pid, kill = process.kill.bind(process)) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { kill(pid, 0); return true; }
  catch (error) { return error?.code === "EPERM"; }
}

/** Read-only. Running receipts require the matching exclusive owner, including before spawn. */
export function readMaintenanceReceipt({ stateDir, isAlive = processAlive } = {}) {
  if (!stateDir) return null;
  try {
    assertDirectory(stateDir);
    const rec = JSON.parse(readRegular(path.join(stateDir, RECEIPT_NAME), MAX_RECEIPT_BYTES));
    if (rec?.schema !== 1 || typeof rec.operationId !== "string" || !rec.operationId || rec.operationId.length > 100 || !["apply", "revert"].includes(rec.mode) || !["running", ...TERMINAL].includes(rec.state)) {
      return { schema: 1, state: "unknown", error: "invalid_receipt" };
    }
    if (rec.state === "running") {
      let owner;
      try { owner = readOwner(stateDir); }
      catch { return { ...rec, state: "unknown", error: "running_receipt_owner_missing", endedAt: null, exitCode: null }; }
      if (owner.operationId !== rec.operationId || owner.controllerPid !== rec.controllerPid) {
        return { ...rec, state: "unknown", error: "running_receipt_owner_mismatch", endedAt: null, exitCode: null };
      }
      const alive = rec.pid === null ? isAlive(rec.controllerPid) : isAlive(rec.pid);
      if (!alive) return { ...rec, state: "unknown", error: "process_disappeared_without_receipt", endedAt: null, exitCode: null };
    }
    return rec;
  } catch (error) {
    if (error?.code === "ENOENT") {
      try { fs.lstatSync(path.join(stateDir, LOCK_NAME)); return { schema: 1, state: "unknown", error: "runner_lock_without_receipt" }; }
      catch { return null; }
    }
    return { schema: 1, state: "unknown", error: ["unsafe_state_directory", "unsafe_receipt_file", "receipt_too_large"].includes(error?.message) ? error.message : "receipt_unreadable" };
  }
}
function outputBuffer(limit) {
  let stored = Buffer.alloc(0), total = 0;
  return {
    append(chunk) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += data.length;
      stored = data.length >= limit ? data.subarray(data.length - limit) : Buffer.concat([stored, data]).subarray(-limit);
    },
    snapshot() {
      let text = stored.toString("utf8");
      while (Buffer.byteLength(text) > limit) text = text.slice(1);
      return { text, bytes: total, truncated: total > stored.length };
    },
  };
}

/** Own children only. Existing/unknown locks stay busy; age never authorizes takeover. */
export function createMaintenanceRunner({
  stateDir, cwd, command = process.execPath, argsForMode, env = process.env,
  maxOutputBytes = 16 * 1024, spawnProcess = spawn, isAlive = processAlive, now = Date.now,
} = {}) {
  if (!stateDir || typeof argsForMode !== "function") throw new TypeError("stateDir and argsForMode are required");
  const limit = Math.max(256, Math.min(32 * 1024, Number(maxOutputBytes) || 16 * 1024));
  const file = path.join(stateDir, RECEIPT_NAME), lock = path.join(stateDir, LOCK_NAME);
  let owned = null;
  const status = () => owned?.receipt || readMaintenanceReceipt({ stateDir, isAlive });
  function release(operationId) {
    try {
      if (readOwner(stateDir).operationId !== operationId) return;
      fs.unlinkSync(path.join(lock, "owner.json"));
      fs.rmdirSync(lock);
    } catch { /* unknown ownership remains locked */ }
  }
  function publish(receipt) {
    const owner = readOwner(stateDir);
    if (owner.operationId !== receipt.operationId || owner.controllerPid !== process.pid) throw new Error("runner_lock_owner_changed");
    atomicReceipt(file, receipt);
  }
  function start(mode, { before = null } = {}) {
    if (!["apply", "revert"].includes(mode)) return { ok: false, why: "invalid_mode" };
    if (owned || status()?.state === "running") return { ok: false, why: "running" };
    let args;
    try { args = argsForMode(mode); } catch { return { ok: false, why: "invalid_arguments" }; }
    if (!Array.isArray(args) || args.some((x) => typeof x !== "string")) return { ok: false, why: "invalid_arguments" };
    const started = now(), operationId = randomUUID();
    try {
      assertDirectory(stateDir, true);
      // mkdir is the cross-process boundary; a partially written owner stays busy.
      fs.mkdirSync(lock, { mode: 0o700 });
    } catch (error) {
      return { ok: false, why: error?.code === "EEXIST" ? "running" : "receipt_write_failed", error: String(error.message).slice(0, 512) };
    }
    try {
      fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({ operationId, controllerPid: process.pid, createdAt: new Date(started).toISOString() }), { flag: "wx", mode: 0o600 });
    } catch (error) {
      try { fs.rmdirSync(lock); } catch { /* retain any unknown contents */ }
      return { ok: false, why: "receipt_write_failed", error: String(error.message).slice(0, 512) };
    }
    const receipt = {
      schema: 1, operationId, mode, state: "running", pid: null, controllerPid: process.pid,
      startedAt: new Date(started).toISOString(), endedAt: null, durationMs: null,
      exitCode: null, signal: null, error: null, cancelRequested: false,
      stdout: "", stderr: "", stdoutBytes: 0, stderrBytes: 0,
      stdoutTruncated: false, stderrTruncated: false,
      before: before && Object.fromEntries(["applied", "pending", "total"].map((key) => [key, Number.isFinite(before[key]) ? before[key] : null])),
    };
    try { publish(receipt); }
    catch (error) { release(operationId); return { ok: false, why: "receipt_write_failed", error: String(error.message).slice(0, 512) }; }
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    const stdout = outputBuffer(limit), stderr = outputBuffer(limit);
    const state = { receipt, child: null, done, finalized: false };
    owned = state;
    function finish(code, signal, error = null) {
      if (state.finalized) return;
      state.finalized = true;
      const out = stdout.snapshot(), err = stderr.snapshot(), ended = now();
      Object.assign(receipt, {
        state: error ? "failed" : signal ? (receipt.cancelRequested ? "cancelled" : "failed") : code === 0 ? "completed_unverified" : "failed",
        verification: "process-exit", exitCode: Number.isInteger(code) ? code : null, signal: signal || null,
        error: error ? String(error?.message || error).slice(0, 1024) : receipt.error,
        endedAt: new Date(ended).toISOString(), durationMs: Math.max(0, ended - started),
        stdout: out.text, stdoutBytes: out.bytes, stdoutTruncated: out.truncated,
        stderr: err.text, stderrBytes: err.bytes, stderrTruncated: err.truncated,
      });
      try { publish(receipt); release(operationId); }
      catch (writeError) {
        // Preserve the lock if the terminal receipt was not durably published.
        receipt.receiptError = String(writeError?.message || writeError).slice(0, 512);
      }
      if (owned === state) owned = null;
      resolveDone({ ...receipt });
    }
    try {
      state.child = spawnProcess(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      receipt.pid = Number.isSafeInteger(state.child.pid) ? state.child.pid : null;
      state.child.stdout?.on("data", (chunk) => stdout.append(chunk));
      state.child.stderr?.on("data", (chunk) => stderr.append(chunk));
      state.child.once("error", (error) => {
        if (!receipt.pid) finish(null, null, error);
        else receipt.error = String(error?.message || error).slice(0, 1024);
      });
      state.child.once("close", (code, signal) => finish(code, signal));
      try { publish(receipt); }
      catch (error) { receipt.receiptError = String(error.message).slice(0, 512); }
    } catch (error) { finish(null, null, error); }
    return { ok: true, operationId, done };
  }
  function cancel(operationId) {
    if (!owned || owned.receipt.operationId !== operationId || !owned.child) return false;
    owned.receipt.cancelRequested = true;
    try { publish(owned.receipt); } catch { /* final receipt will retry */ }
    try { return owned.child.kill("SIGTERM"); } catch { return false; }
  }
  return { start, status, cancel };
}
