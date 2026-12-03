import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runMaintenance } from '../bin/dsh-purge-maintenance.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'purge-cli-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const hostRoot = path.join(root, 'host');
  await fs.mkdir(hostRoot);
  const plan = { storageRoot: path.join(root, 'store'), host: { root: hostRoot, id: 'fixture', version: '1.0', revision: 'r0' }, files: ['entry.js'] };
  const planPath = path.join(root, 'plan.json');
  const save = async () => fs.writeFile(planPath, JSON.stringify(plan));
  await fs.writeFile(path.join(hostRoot, 'entry.js'), 'original\n', { mode: 0o755 });
  await fs.chmod(path.join(hostRoot, 'entry.js'), 0o755);
  await save();
  return { plan, planPath, save, file: path.join(hostRoot, 'entry.js') };
}

test('maintenance help and argument errors are explicit', async () => {
  assert.equal((await runMaintenance(['--help'])).ok, true);
  await assert.rejects(runMaintenance(['snapshot-create', '--plan', 'relative.json']), /absolute/);
  await assert.rejects(runMaintenance(['snapshot-verify', '--dry-run']), /Invalid/);
  await assert.rejects(runMaintenance(['unknown']), /Unknown/);
});

test('CLI create, verify, dry-run and restore preserve executable mode', async (t) => {
  const f = await fixture(t);
  const created = await runMaintenance(['snapshot-create', '--plan', f.planPath]);
  assert.equal(created.ok, true);
  f.plan.snapshotId = created.id;
  await f.save();
  assert.equal((await runMaintenance(['snapshot-verify', '--plan', f.planPath])).ok, true);
  await fs.writeFile(f.file, 'updated\n');
  const digest = createHash('sha256').update('updated\n').digest('hex');
  f.plan.expected = [{ path: 'entry.js', sha256: digest }];
  await f.save();
  const preview = await runMaintenance(['snapshot-restore', '--plan', f.planPath, '--dry-run']);
  assert.equal(preview.ok, true);
  assert.equal(preview.phase, 'planned');
  assert.equal(await fs.readFile(f.file, 'utf8'), 'updated\n');
  const restored = await runMaintenance(['snapshot-restore', '--plan', f.planPath]);
  assert.equal(restored.ok, true);
  assert.equal(restored.phase, 'verified');
  assert.equal(await fs.readFile(f.file, 'utf8'), 'original\n');
  assert.equal((await fs.stat(f.file)).mode & 0o777, 0o755);
});

test('CLI hardlink compatibility is explicit and preserves the other alias', async (t) => {
  const f = await fixture(t);
  const alias = path.join(f.plan.host.root, 'alias.js');
  await fs.link(f.file, alias);
  const blocked = await runMaintenance(['snapshot-create', '--plan', f.planPath]);
  assert.equal(blocked.ok, false);
  assert.ok(blocked.errors.some(error => error.code === 'INVALID_FILE'));
  f.plan.allowHardlinks = true;
  await f.save();
  const captured = await runMaintenance(['snapshot-create', '--plan', f.planPath]);
  assert.equal(captured.ok, true);
  f.plan.snapshotId = captured.id;
  const temp = path.join(f.plan.host.root, 'replacement.tmp');
  await fs.writeFile(temp, 'updated\n');
  await fs.rename(temp, f.file);
  f.plan.expected = [{ path: 'entry.js', sha256: createHash('sha256').update('updated\n').digest('hex') }];
  await f.save();
  assert.equal((await runMaintenance(['snapshot-restore', '--plan', f.planPath])).ok, true);
  assert.equal(await fs.readFile(alias, 'utf8'), 'original\n');
  assert.equal(await fs.readFile(f.file, 'utf8'), 'original\n');
  assert.notEqual((await fs.stat(alias)).ino, (await fs.stat(f.file)).ino);
});

test('CLI restore without an expected digest reports conflict and preserves current bytes', async (t) => {
  const f = await fixture(t);
  const created = await runMaintenance(['snapshot-create', '--plan', f.planPath]);
  f.plan.snapshotId = created.id;
  await f.save();
  await fs.writeFile(f.file, 'new content');
  const result = await runMaintenance(['snapshot-restore', '--plan', f.planPath]);
  assert.equal(result.ok, false);
  assert.equal(result.conflicts[0].code, 'EXPECTED_STATE_REQUIRED');
  assert.equal(await fs.readFile(f.file, 'utf8'), 'new content');
});
