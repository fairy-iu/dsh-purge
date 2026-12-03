import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRuntimeVersionTracker, readRuntimeIdentity, RUNTIME_IDENTITY_FILES } from "../lib/runtime-version.js";

function packageFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "purge-identity-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const rel of RUNTIME_IDENTITY_FILES) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), rel === "package.json" ? JSON.stringify({ version: "1.2.3", dshPurge: { maintenance: { revision: "fixture-r1" } } }) : `// fixture ${rel}\n`);
  }
  return dir;
}

test("fixed own-package fingerprint detects same-version core and update changes", (t) => {
  const packageRoot = packageFixture(t);
  const tracker = createRuntimeVersionTracker({ packageRoot });
  const initial = tracker.status();
  assert.equal(initial.needsReload, false);
  assert.equal(initial.unknown, false);
  assert.equal(initial.running.revision, "fixture-r1");
  fs.appendFileSync(path.join(packageRoot, "lib/core.js"), "// changed core\n");
  let state = tracker.status();
  assert.equal(state.running.version, state.disk.version);
  assert.equal(state.running.revision, state.disk.revision);
  assert.equal(state.needsReload, true);
  assert.deepEqual(state.reasons, ["hash"]);
  assert.equal(state.running.hash, initial.running.hash);
  assert.notEqual(state.disk.hash, initial.disk.hash);
  const coreHash = state.disk.hash;
  fs.appendFileSync(path.join(packageRoot, "lib/update.js"), "// changed update\n");
  state = tracker.status();
  assert.notEqual(state.disk.hash, coreHash);
  assert.equal(state.running.hash, initial.running.hash);
});

test("revision and version are independent reload evidence, incomplete files remain unknown", (t) => {
  const packageRoot = packageFixture(t);
  const tracker = createRuntimeVersionTracker({ packageRoot });
  fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ version: "1.2.4", dshPurge: { maintenance: { revision: "fixture-r2" } } }));
  assert.deepEqual(tracker.status().reasons, ["version", "revision", "hash"]);
  fs.unlinkSync(path.join(packageRoot, "lib/core.js"));
  const state = tracker.status();
  assert.equal(state.unknown, true);
  assert.equal(state.needsReload, true);
  assert.equal(state.disk.hash, "");
  assert.ok(state.disk.missing.includes("lib/core.js"));
});

test("tracker keeps the original identity even when returned objects are modified", () => {
  let disk = { version: "1", revision: "r1", hash: "a" };
  let reads = 0;
  const tracker = createRuntimeVersionTracker({ readIdentity: () => { reads++; return { ...disk }; } });
  assert.equal(reads, 1);
  const one = tracker.status();
  one.running.hash = "tampered";
  assert.equal(tracker.status().running.hash, "a");
  tracker.running.hash = "tampered";
  assert.equal(tracker.running.hash, "a");
  disk = { version: "1", revision: "r1", hash: "b" };
  assert.equal(tracker.status().needsReload, true);
});

test("missing package evidence does not manufacture a matching identity", (t) => {
  const packageRoot = packageFixture(t);
  fs.unlinkSync(path.join(packageRoot, "package.json"));
  const identity = readRuntimeIdentity(packageRoot);
  assert.equal(identity.version, "");
  assert.equal(identity.hash, "");
  assert.equal(createRuntimeVersionTracker({ packageRoot }).status().unknown, true);
});
