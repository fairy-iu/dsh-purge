import test from "node:test";
import assert from "node:assert/strict";
import { createMobileController, normalizeMobileState, buildMobilePayload, installDshGo } from "../lib/mobile.js";

const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const drain = async () => { for (let n = 0; n < 16; n++) await Promise.resolve(); };
function clock() {
  let seq = 0;
  const tasks = new Map();
  return {
    tasks,
    setTimer(fn, ms) { const id = ++seq; tasks.set(id, { fn, ms }); return id; },
    clearTimer(id) { tasks.delete(id); },
    fire() { const [id, job] = tasks.entries().next().value; tasks.delete(id); job.fn(); },
  };
}
const fixtureState = (status = "pending") => ({
  ai_base: "/fixture/host", surface: "web", has_backup: true,
  patch_details: { rows: [{ id: 1, name: "fixture patch", layer: "代码/Code", status, reason: "fixture reason", advice: "fixture advice", advice_code: "inspect", files: [] }] },
});
function fixture(overrides = {}) {
  const counts = { load: 0, gather: 0, prompt: 0, version: 0, status: 0, starts: [] };
  const timers = clock();
  let receipt = null, operation;
  const runner = {
    status: () => { counts.status++; return receipt; },
    start: (mode) => {
      counts.starts.push(mode);
      operation = deferred(); receipt = { state: "running", operationId: "fixture-op", startedAt: "2026-12-03T00:00:00Z" };
      return { ok: true, operationId: "fixture-op", done: operation.promise };
    },
    cancel: (id) => id === receipt?.operationId,
  };
  const core = { ALL_PATCHES: [{ id: 1, name: "legacy fixture", layer: "代码/Code" }], findDshHome: () => "/fixture/home", groupPatchesForDisplay: (_defs, values) => [{ id: 1, layer: "代码/Code", status: values[1] || "pending" }], gatherState: async () => { counts.gather++; return fixtureState(); } };
  const rules = { resolveInjectText: () => { counts.prompt++; return { text: "fixture text\nline two" }; } };
  const options = {
    loadServices: async () => { counts.load++; return { core, rules }; }, runner,
    versionTracker: { status: () => { counts.version++; return { running: { version: "1", revision: "r1", hash: "a" }, disk: { version: "1", revision: "r1", hash: "a" }, needsReload: false }; } },
    setTimer: timers.setTimer, clearTimer: timers.clearTimer, idleMs: 45_000, runningMs: 1_000,
    ...overrides,
  };
  return {
    counts, timers, options, core, runner,
    complete() { receipt = { ...receipt, state: "completed_unverified", exitCode: 0 }; operation.resolve(receipt); },
  };
}

test("zero subscribers do no scan or poll; multiple feeds share one inflight and one idle timer", async () => {
  const f = fixture(), ctrl = createMobileController(f.options);
  await ctrl.refresh();
  assert.deepEqual(f.counts, { load: 0, gather: 0, prompt: 0, version: 0, status: 0, starts: [] });
  assert.equal(f.timers.tasks.size, 0);
  const zh = [], en = [];
  const off1 = ctrl.subscribe((p) => zh.push(p), { locale: "zh-CN" });
  const work = ctrl.refresh();
  const off2 = ctrl.subscribe((p) => en.push(p), { locale: "en-US" });
  assert.equal(ctrl.refresh(), work);
  await work;
  assert.equal(f.counts.gather, 1);
  assert.equal(f.counts.prompt, 1);
  assert.equal(f.counts.version, 1);
  assert.equal(zh.length, 1); assert.equal(en.length, 1);
  assert.match(zh[0].stateText, /待清洗/);
  assert.match(en[0].stateText, /pending/);
  assert.equal(f.timers.tasks.size, 1);
  assert.equal([...f.timers.tasks.values()][0].ms, 45_000);
  await ctrl.refresh();
  assert.equal(zh.length, 1, "unchanged payload is not re-emitted");
  off1(); assert.equal(f.timers.tasks.size, 1);
  off2(); assert.equal(f.timers.tasks.size, 0);
  const prior = { ...f.counts };
  await ctrl.refresh();
  assert.deepEqual(f.counts, prior);
  ctrl.dispose();
});

test("polling becomes fast only during explicitly started work, then idle again", async () => {
  const f = fixture(), ctrl = createMobileController(f.options), data = [];
  const off = ctrl.subscribe((p) => data.push(p));
  await ctrl.refresh();
  assert.deepEqual(f.counts.starts, []);
  ctrl.start("apply");
  await ctrl.refresh();
  assert.deepEqual(f.counts.starts, ["apply"]);
  assert.equal([...f.timers.tasks.values()][0].ms, 1_000);
  f.timers.fire(); await ctrl.refresh();
  assert.equal(f.timers.tasks.size, 1);
  f.complete(); await drain();
  assert.equal([...f.timers.tasks.values()][0].ms, 45_000);
  assert.match(data.at(-1).receiptText, /待核验/);
  off(); ctrl.dispose();
});

test("unsubscribe and reconnect during a scan suppresses the old generation", async () => {
  const f = fixture(), first = deferred();
  f.core.gatherState = async () => { f.counts.gather++; return f.counts.gather === 1 ? first.promise : fixtureState("applied"); };
  const ctrl = createMobileController(f.options), stale = [], current = [];
  const off = ctrl.subscribe((p) => stale.push(p));
  await drain(); assert.equal(f.counts.gather, 1);
  off(); ctrl.subscribe((p) => current.push(p));
  first.resolve(fixtureState()); await drain();
  assert.equal(f.counts.gather, 2);
  assert.deepEqual(stale, []);
  assert.equal(current.length, 1);
  assert.equal(current[0].appliedText, "1/1");
  assert.equal(f.timers.tasks.size, 1);
  ctrl.dispose(); assert.equal(f.timers.tasks.size, 0);
});

test("dispose blocks late scan emissions and operation completion refresh", async () => {
  const f = fixture(), wait = deferred();
  f.core.gatherState = () => { f.counts.gather++; return wait.promise; };
  const ctrl = createMobileController(f.options), data = [];
  ctrl.subscribe((p) => data.push(p)); await drain();
  const result = ctrl.start("apply");
  ctrl.dispose(); wait.resolve(fixtureState()); f.complete(); await result.done; await drain();
  assert.equal(data.length, 0);
  assert.equal(f.timers.tasks.size, 0);
  assert.equal(f.counts.gather, 1);
  assert.equal(f.counts.prompt, 0);
  assert.equal(ctrl.start("apply").why, "disposed");
});

test("a cancelled loading subscription never calls gatherState", async () => {
  const f = fixture(), services = deferred();
  const ctrl = createMobileController({ ...f.options, loadServices: () => services.promise });
  const off = ctrl.subscribe(() => assert.fail("stale emission")); off();
  services.resolve({ core: f.core }); await drain();
  assert.equal(f.counts.gather, 0);
  assert.equal(f.timers.tasks.size, 0);
  ctrl.dispose();
});

test("detailed states preserve reason/advice and legacy fields still render", () => {
  const f = fixture();
  const statuses = ["applied", "pending", "partial", "drifted", "no_needle", "no_file", "no_pkg", "na", "unknown"];
  const state = fixtureState();
  state.patch_details.rows = statuses.map((status, id) => ({ id, status, name: `fixture ${id}`, layer: "代码", reason: `reason ${id}`, advice: `advice ${id}` }));
  state.patches_applied = 999;
  const normalized = normalizeMobileState(state, f.core);
  assert.equal(normalized.applied, 1);
  assert.equal(normalized.total, 9);
  assert.equal(normalized.pending, 1);
  assert.equal(normalized.attention, 3);
  const payload = buildMobilePayload(normalized);
  assert.ok(payload.detailItems.some((item) => item.subtitle.includes("reason") && item.subtitle.includes("advice")));
  assert.ok(payload.waitRows.some((row) => row[2] === "版本漂移"));
  const legacy = normalizeMobileState({ ai_base: "/fixture", patches_total: 1, patches_applied: 0, patch_status: { 1: "pending" } }, f.core);
  assert.equal(legacy.pending, 1);
  assert.equal(legacy.waiting[0].name, "legacy fixture");
});

test("manifest-only update source and protection reason render without update work", () => {
  const f = fixture(), state = fixtureState();
  state.maintenance_update = { source: { configured: true, repo: "fairy-iu/dsh-purge", ref: "master" }, code: "LOCAL_CUSTOMIZATIONS_PROTECTED", error: "手机原生适配受到保护", verification: "manifest-declaration" };
  const normalized = normalizeMobileState(state, f.core);
  assert.equal(normalized.maintenanceUpdate, state.maintenance_update);
  const payload = buildMobilePayload(normalized);
  assert.equal(payload.sourceText, "fairy-iu/dsh-purge · master");
  assert.match(payload.updatePolicyText, /LOCAL_CUSTOMIZATIONS_PROTECTED/);
  assert.match(payload.updatePolicyText, /手机原生适配/);
  assert.deepEqual(f.counts.starts, []);
  delete state.maintenance_update;
  assert.match(buildMobilePayload(normalizeMobileState(state, f.core)).sourceText, /暂无/);
});

test("unknown receipts and same-version hash drift never render a verified success", () => {
  const f = fixture(), state = normalizeMobileState(fixtureState("applied"), f.core);
  const unknown = buildMobilePayload({ ...state, receipt: { state: "unknown" } });
  assert.equal(unknown.stateTone, "warn"); assert.match(unknown.stateText, /未知/);
  const drift = buildMobilePayload({ ...state, runtime: { needsReload: true, running: { version: "1", revision: "r1", hash: "aaa" }, disk: { version: "1", revision: "r1", hash: "bbb" } } });
  assert.match(drift.versionText, /重载/);
  assert.notEqual(drift.runningVersion, drift.diskVersion);
  assert.equal(drift.stateTone, "warn");
});

test("native registration is inert, keeps collapsible/fallback and requires explicit revert confirmation", async () => {
  const f = fixture(); let panel, cleanup, unregisters = 0;
  const host = { dshGo: { panel: (id, handlers) => { assert.equal(id, "purge"); panel = handlers; return () => unregisters++; } }, effect: (factory) => { cleanup = factory(); } };
  const dispose = installDshGo({ inject: (keys, cb) => { assert.deepEqual(keys, ["dshGo"]); cb(host); return () => {}; } }, f.options);
  assert.equal(f.counts.load, 0); assert.equal(f.timers.tasks.size, 0);
  const folded = panel.view({}, { components: ["collapsible"] });
  assert.equal(folded.v, 2); assert.equal(folded.children[0].type, "collapsible"); assert.equal(folded.children[0].expanded, false);
  assert.equal(panel.view({}, {}).children.some((c) => c.type === "collapsible"), false);
  panel.actions["request-revert"]();
  assert.equal(panel.view({}, {}).children.at(-1).type, "confirm");
  panel.actions.revert({}, { value: { confirmed: false } });
  assert.deepEqual(f.counts.starts, []);
  const off = panel.data({}, () => {}, {}); await drain();
  panel.actions.revert({}, { value: { confirmed: true } });
  assert.deepEqual(f.counts.starts, ["revert"]);
  f.complete(); await drain();
  off(); cleanup(); dispose();
  assert.equal(f.timers.tasks.size, 0);
  assert.ok(unregisters > 0);
});
