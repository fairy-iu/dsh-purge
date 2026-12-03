import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createMaintenanceRunner, readMaintenanceReceipt } from "../lib/maintenance-runner.js";

function fixture(t, code, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "purge-runner-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, runner: createMaintenanceRunner({ stateDir: dir, cwd: dir, argsForMode: () => ["-e", code], ...extra }) };
}

test("explicit fixture child records bounded output and exit without claiming patch verification", async (t) => {
  const { dir, runner } = fixture(t, "process.stdout.write('界'.repeat(20000));process.stderr.write('e'.repeat(20000));", { maxOutputBytes: 512 });
  assert.equal(runner.status(), null);
  assert.equal(fs.existsSync(path.join(dir, "maintenance-receipt.json")), false);
  assert.equal(runner.start("update").ok, false);
  const result = runner.start("apply", { before: { applied: 2, pending: 3, total: 5, ignored: "not persisted" } });
  assert.equal(result.ok, true);
  assert.equal(runner.start("revert").why, "running");
  const rec = await result.done;
  assert.equal(rec.state, "completed_unverified");
  assert.equal(rec.verification, "process-exit");
  assert.equal(rec.exitCode, 0);
  assert.equal(rec.signal, null);
  assert.ok(rec.operationId);
  assert.ok(rec.startedAt && rec.endedAt);
  assert.ok(rec.durationMs >= 0);
  assert.ok(Buffer.byteLength(rec.stdout) <= 512);
  assert.ok(Buffer.byteLength(rec.stderr) <= 512);
  assert.equal(rec.stdoutTruncated, true);
  assert.equal(rec.stderrTruncated, true);
  assert.equal(rec.stdoutBytes, 60000);
  assert.deepEqual(rec.before, { applied: 2, pending: 3, total: 5 });
  const disk = readMaintenanceReceipt({ stateDir: dir });
  assert.equal(disk.operationId, result.operationId);
  assert.equal(disk.state, rec.state);
  assert.equal("env" in disk, false);
  assert.equal(fs.readdirSync(dir).some((n) => n.endsWith(".tmp")), false);
});

test("nonzero exit and spawn error remain failures", async (t) => {
  const one = fixture(t, "process.stderr.write('fixture failure');process.exitCode=7;");
  const rec = await one.runner.start("revert").done;
  assert.equal(rec.state, "failed");
  assert.equal(rec.exitCode, 7);
  assert.match(rec.stderr, /fixture failure/);
  const two = fixture(t, "", { command: path.join(one.dir, "does-not-exist") });
  const bad = await two.runner.start("apply").done;
  assert.equal(bad.state, "failed");
  assert.equal(bad.exitCode, null);
  assert.match(bad.error, /ENOENT/);
});

test("cancellation targets only the owned operation and records the actual signal", async (t) => {
  const { runner } = fixture(t, "setInterval(()=>{},1000)");
  const result = runner.start("apply");
  assert.equal(runner.cancel("someone-else"), false);
  assert.equal(runner.cancel(result.operationId), true);
  const rec = await result.done;
  assert.equal(rec.state, "cancelled");
  assert.equal(rec.signal, "SIGTERM");
  assert.equal(rec.exitCode, null);
  assert.equal(rec.cancelRequested, true);
});

test("two runners serialize the same state directory, including the pre-spawn pid gap", async (t) => {
  const { dir, runner } = fixture(t, "setTimeout(()=>process.exit(0),100)");
  const observer = createMaintenanceRunner({ stateDir: dir, cwd: dir, argsForMode: () => ["-e", "process.exit(0)"] });
  const one = runner.start("apply");
  assert.equal(observer.status().state, "running");
  assert.equal(observer.start("revert").why, "running");
  assert.equal(observer.cancel(one.operationId), false, "observer never signals another runner's child");
  await one.done;
  assert.equal(fs.existsSync(path.join(dir, "maintenance-runner.lock")), false);
  const two = observer.start("revert");
  assert.equal(two.ok, true);
  assert.equal((await two.done).state, "completed_unverified");
  const owner = { operationId: "pre-spawn-fixture", controllerPid: process.pid };
  fs.mkdirSync(path.join(dir, "maintenance-runner.lock"));
  fs.writeFileSync(path.join(dir, "maintenance-runner.lock/owner.json"), JSON.stringify(owner));
  fs.writeFileSync(path.join(dir, "maintenance-receipt.json"), JSON.stringify({ schema: 1, ...owner, mode: "apply", state: "running", pid: null }));
  assert.equal(observer.status().state, "running", "controller ownership covers the pid=null window");
});

test("unknown locks remain busy without timeout takeover and old receipts alone are unknown", (t) => {
  const { dir, runner } = fixture(t, "process.exit(0)");
  fs.writeFileSync(path.join(dir, "maintenance-receipt.json"), JSON.stringify({ schema: 1, mode: "apply", operationId: "old", state: "running", pid: process.pid, controllerPid: process.pid }));
  assert.equal(runner.status().state, "unknown");
  fs.mkdirSync(path.join(dir, "maintenance-runner.lock"));
  assert.equal(runner.start("apply").why, "running");
  assert.equal(fs.existsSync(path.join(dir, "maintenance-runner.lock")), true);
});

test("receipt and state-directory symlinks are not followed or replaced", (t) => {
  const { dir, runner } = fixture(t, "process.exit(0)");
  const outside = path.join(dir, "outside.json");
  fs.writeFileSync(outside, "keep fixture");
  fs.symlinkSync(outside, path.join(dir, "maintenance-receipt.json"));
  assert.equal(runner.status().error, "unsafe_receipt_file");
  assert.equal(runner.start("apply").why, "receipt_write_failed");
  assert.equal(fs.readFileSync(outside, "utf8"), "keep fixture");
  assert.equal(fs.lstatSync(path.join(dir, "maintenance-receipt.json")).isSymbolicLink(), true);
  const alias = path.join(dir, "alias");
  fs.symlinkSync(dir, alias);
  const other = createMaintenanceRunner({ stateDir: alias, argsForMode: () => ["-e", "process.exit(0)"] });
  assert.equal(other.status().error, "unsafe_state_directory");
  assert.equal(other.start("apply").ok, false);
});
test("changed lock ownership prevents final publication or release", async (t) => {
  const child = new EventEmitter(); child.pid = 1234;
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
  const { dir, runner } = fixture(t, "", { spawnProcess: () => child });
  const started = runner.start("apply");
  const file = path.join(dir, "maintenance-receipt.json");
  const previous = fs.readFileSync(file, "utf8");
  fs.writeFileSync(path.join(dir, "maintenance-runner.lock/owner.json"), JSON.stringify({ operationId: "replacement-owner", controllerPid: process.pid }));
  child.emit("close", 0, null);
  const rec = await started.done;
  assert.equal(rec.receiptError, "runner_lock_owner_changed");
  assert.equal(fs.readFileSync(file, "utf8"), previous);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "maintenance-runner.lock/owner.json"))).operationId, "replacement-owner");
});

test("kill error does not fabricate process completion or unlock early", async (t) => {
  const child = new EventEmitter(); child.pid = 1234;
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
  child.kill = () => { child.emit("error", new Error("fixture kill failed")); return false; };
  const { dir, runner } = fixture(t, "", { spawnProcess: () => child });
  const started = runner.start("apply");
  assert.equal(runner.cancel(started.operationId), false);
  assert.equal(runner.status().state, "running");
  assert.equal(fs.existsSync(path.join(dir, "maintenance-runner.lock")), true);
  child.emit("close", 0, null);
  const rec = await started.done;
  assert.equal(rec.state, "completed_unverified");
  assert.match(rec.error, /kill failed/);
});

test("JSON escaping of bounded control-character output stays readable", async (t) => {
  const { dir, runner } = fixture(t, "process.stdout.write('\\u0001'.repeat(100000));process.stderr.write('\\u0002'.repeat(100000));", { maxOutputBytes: 32768 });
  const rec = await runner.start("apply").done;
  assert.equal(rec.state, "completed_unverified");
  assert.equal(rec.stdoutBytes, 100000);
  assert.ok(fs.statSync(path.join(dir, "maintenance-receipt.json")).size < 512 * 1024);
  assert.equal(readMaintenanceReceipt({ stateDir: dir }).state, "completed_unverified");
});

test("a disappeared process has no inferred success or fabricated completion timestamp", (t) => {
  const { dir } = fixture(t, "");
  const rec = { schema: 1, operationId: "fixture-orphan", mode: "apply", state: "running", pid: 41, controllerPid: 42, startedAt: "2020-01-01T00:00:00Z", endedAt: null };
  const file = path.join(dir, "maintenance-receipt.json");
  fs.mkdirSync(path.join(dir, "maintenance-runner.lock"));
  fs.writeFileSync(path.join(dir, "maintenance-runner.lock/owner.json"), JSON.stringify({ operationId: rec.operationId, controllerPid: rec.controllerPid }));
  fs.writeFileSync(file, JSON.stringify(rec));
  assert.equal(readMaintenanceReceipt({ stateDir: dir, isAlive: () => true }).state, "running", "age alone must not kill a receipt");
  const lost = readMaintenanceReceipt({ stateDir: dir, isAlive: () => false });
  assert.equal(lost.state, "unknown");
  assert.equal(lost.error, "process_disappeared_without_receipt");
  assert.equal(lost.endedAt, null);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), rec, "status is read-only");
  fs.writeFileSync(file, "{");
  assert.equal(readMaintenanceReceipt({ stateDir: dir }).state, "unknown");
});
