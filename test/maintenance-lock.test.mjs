import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { acquireMaintenanceLock, assertNoSymlinks } from '../lib/maintenance-lock.js';

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maintenance-lock-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return { dir, directory: path.join(dir, 'locks'), resource: 'fictional-install:fixture' };
}

test('explicit absolute directory and resource are required', async () => {
  await assert.rejects(acquireMaintenanceLock(), { code: 'INVALID_RESOURCE' });
  await assert.rejects(acquireMaintenanceLock({ directory: 'relative', resource: 'fixture' }), { code: 'INVALID_PATH' });
});

test('owner receipt, private modes, check and idempotent release', async (t) => {
  const f = await fixture(t);
  const lock = await acquireMaintenanceLock(f);
  assert.equal(lock.owner.pid, process.pid);
  assert.equal(lock.owner.resource, f.resource);
  assert.equal((await lock.check()).ok, true);
  assert.equal((await fs.stat(lock.lockPath)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(path.join(lock.lockPath, 'owner.json'))).mode & 0o777, 0o600);
  assert.equal((await lock.release()).ok, true);
  assert.equal((await lock.release()).ok, true);
  await assert.rejects(lock.check(), { code: 'LOCK_RELEASED' });
  const next = await acquireMaintenanceLock(f);
  assert.notEqual(next.owner.token, lock.owner.token);
  assert.equal((await next.release()).ok, true);
});

test('same resource is busy; distinct resources can coexist', async (t) => {
  const f = await fixture(t);
  const first = await acquireMaintenanceLock(f);
  try {
    await assert.rejects(acquireMaintenanceLock(f), (error) => {
      assert.equal(error.code, 'MAINTENANCE_BUSY');
      assert.equal(error.owner.token, first.owner.token);
      return true;
    });
    const second = await acquireMaintenanceLock({ ...f, resource: 'different fixture' });
    assert.equal((await second.release()).ok, true);
  } finally { await first.release(); }
});

test('concurrent contenders yield exactly one owner', async (t) => {
  const f = await fixture(t);
  const outcomes = await Promise.allSettled(Array.from({ length: 8 }, () => acquireMaintenanceLock(f)));
  const winners = outcomes.filter((item) => item.status === 'fulfilled');
  assert.equal(winners.length, 1);
  assert.ok(outcomes.filter((item) => item.status === 'rejected').every((item) => item.reason.code === 'MAINTENANCE_BUSY'));
  assert.equal((await winners[0].value.release()).ok, true);
});

test('another Node process observes the same owner and busy state', async (t) => {
  const f = await fixture(t), lock = await acquireMaintenanceLock(f);
  const moduleUrl = new URL('../lib/maintenance-lock.js', import.meta.url).href;
  const program = `import { acquireMaintenanceLock } from ${JSON.stringify(moduleUrl)};
try {
  const lock = await acquireMaintenanceLock(JSON.parse(process.argv[1]));
  await lock.release();
  process.exitCode = 2;
} catch (error) {
  console.log(JSON.stringify({ code:error.code, owner:error.owner }));
  process.exitCode = error.code === 'MAINTENANCE_BUSY' ? 0 : 3;
}`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', program, JSON.stringify({ directory: f.directory, resource: f.resource })], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  try {
    const [code] = await once(child, 'close');
    assert.equal(code, 0, stderr);
    const result = JSON.parse(stdout);
    assert.equal(result.code, 'MAINTENANCE_BUSY');
    assert.equal(result.owner.token, lock.owner.token);
    assert.equal(result.owner.pid, process.pid);
  } finally { if (child.exitCode === null) child.kill(); await lock.release(); }
});

test('changed owner token is never removed by former owner', async (t) => {
  const f = await fixture(t), lock = await acquireMaintenanceLock(f);
  const ownerPath = path.join(lock.lockPath, 'owner.json');
  await fs.writeFile(ownerPath, 'fictional replacement owner');
  await assert.rejects(lock.check(), { code: 'LOCK_LOST' });
  const result = await lock.release();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'LOCK_LOST');
  assert.equal(await fs.readFile(ownerPath, 'utf8'), 'fictional replacement owner');
  await assert.rejects(acquireMaintenanceLock(f), { code: 'MAINTENANCE_BUSY' });
});

test('empty, malformed and old owner locks require explicit recovery', async (t) => {
  const f = await fixture(t), lock = await acquireMaintenanceLock(f);
  const ownerPath = path.join(lock.lockPath, 'owner.json');
  await fs.unlink(ownerPath);
  await assert.rejects(acquireMaintenanceLock(f), { code: 'MAINTENANCE_BUSY' });
  await fs.writeFile(ownerPath, '{broken');
  await assert.rejects(acquireMaintenanceLock(f), { code: 'MAINTENANCE_BUSY' });
  await fs.writeFile(ownerPath, JSON.stringify({ pid: 2147483647, createdAt: '1970-01-01T00:00:00.000Z', resource: f.resource }));
  await assert.rejects(acquireMaintenanceLock(f), { code: 'MAINTENANCE_BUSY' });
  assert.equal((await lock.release()).ok, false);
});

test('symlink parent and symlink owner fail without changing linked data', async (t) => {
  const f = await fixture(t), real = path.join(f.dir, 'real');
  await fs.mkdir(real);
  await fs.symlink(real, path.join(f.dir, 'alias'));
  await assert.rejects(acquireMaintenanceLock({ ...f, directory: path.join(f.dir, 'alias', 'locks') }), { code: 'SYMLINK_PATH' });
  const lock = await acquireMaintenanceLock(f);
  const outside = path.join(f.dir, 'outside.txt'), ownerPath = path.join(lock.lockPath, 'owner.json');
  await fs.writeFile(outside, 'fixture untouched');
  await fs.unlink(ownerPath);
  await fs.symlink(outside, ownerPath);
  await assert.rejects(lock.check(), { code: 'SYMLINK_PATH' });
  assert.equal((await lock.release()).ok, false);
  await assert.rejects(acquireMaintenanceLock(f), { code: 'MAINTENANCE_BUSY' });
  assert.equal(await fs.readFile(outside, 'utf8'), 'fixture untouched');
});

test('owner publication failure cleans only the newly created empty lock', async (t) => {
  const f = await fixture(t);
  const io = { ...fs, open: async () => { throw Object.assign(new Error('fictional disk failure'), { code: 'EIO' }); } };
  await assert.rejects(acquireMaintenanceLock({ ...f, io }), { code: 'EIO' });
  assert.deepEqual(await fs.readdir(f.directory), []);
  const lock = await acquireMaintenanceLock(f);
  assert.equal((await lock.release()).ok, true);
});

test('no-follow validation rejects non-directory parents and permits explicit missing suffix', async (t) => {
  const f = await fixture(t), file = path.join(f.dir, 'ordinary');
  await fs.writeFile(file, 'fixture');
  await assert.rejects(assertNoSymlinks(path.join(file, 'child')), { code: 'INVALID_PARENT' });
  const missing = path.join(f.dir, 'missing', 'child');
  await assert.rejects(assertNoSymlinks(missing), { code: 'ENOENT' });
  assert.equal(await assertNoSymlinks(missing, { allowMissing: true }), missing);
});
