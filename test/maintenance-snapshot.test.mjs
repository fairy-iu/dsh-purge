import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createSnapshot, verifySnapshot, restoreSnapshot } from '../lib/maintenance-snapshot.js';

const digest = (text) => createHash('sha256').update(text).digest('hex');
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maintenance-snapshot-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'fictional-install');
  await fs.mkdir(root);
  const host = { root, id: 'fictional-installation', version: '1.0.0-test', revision: 'fixture-revision' };
  const options = { storageRoot: path.join(dir, 'storage'), host };
  const file = path.join(root, 'sample.js');
  await fs.writeFile(file, 'original fixture\n');
  await fs.chmod(file, 0o755);
  await fs.utimes(file, new Date(1_700_000_000_123), new Date(1_700_000_000_123));
  return { dir, root, host, options, file };
}
async function capture(f, files = ['sample.js']) {
  const result = await createSnapshot({ ...f.options, files });
  assert.equal(result.ok, true, JSON.stringify(result));
  return { ...f.options, snapshotId: result.id };
}
const changed = [{ path: 'sample.js', sha256: digest('updated fixture\n') }];

// Every test uses new temporary paths and fictitious data. No real plugin/core,
// CLI, profile, host patch function or remote service is imported or invoked.
test('explicit inputs are required and filesystem root is not an installation', async () => {
  await assert.rejects(createSnapshot({}), { code: 'INVALID_PATH' });
  await assert.rejects(createSnapshot({ storageRoot: '/unused', host: { root: '/', id: 'x', version: '1', revision: 'r' }, files: ['tmp'] }), { code: 'INVALID_HOST' });
});

test('snapshot records manifest SHA-256, explicit identity, mode and mtime', async (t) => {
  const f = await fixture(t);
  const snapshot = await capture(f);
  const result = await verifySnapshot(snapshot);
  assert.equal(result.ok, true);
  assert.equal(result.checked, 1);
  assert.deepEqual(result.manifest.host, f.host);
  const entry = result.manifest.files[0];
  assert.equal(entry.sha256, digest('original fixture\n'));
  assert.equal(entry.mode, 0o755);
  assert.ok(Math.abs(entry.mtimeMs - 1_700_000_000_123) < 1);
  assert.equal(await fs.readFile(f.file, 'utf8'), 'original fixture\n');
});

test('restore preserves 0755 despite restrictive umask and restores mtime', async (t) => {
  const f = await fixture(t), snapshot = await capture(f);
  await fs.writeFile(f.file, 'updated fixture\n');
  await fs.chmod(f.file, 0o600);
  const oldUmask = process.umask(0o077);
  let result;
  try { result = await restoreSnapshot({ ...snapshot, expected: changed }); }
  finally { process.umask(oldUmask); }
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.phase, 'verified');
  assert.deepEqual(result.restored, [f.file]);
  assert.equal(await fs.readFile(f.file, 'utf8'), 'original fixture\n');
  const stat = await fs.stat(f.file);
  assert.equal(stat.mode & 0o777, 0o755);
  assert.ok(Math.abs(stat.mtimeMs - 1_700_000_000_123) <= 1);
});

test('unchanged targets are skipped without rewriting inode or mtime', async (t) => {
  const f = await fixture(t), snapshot = await capture(f);
  const before = await fs.stat(f.file);
  const result = await restoreSnapshot(snapshot);
  assert.equal(result.ok, true);
  assert.deepEqual(result.skipped, [f.file]);
  assert.deepEqual(result.touched, []);
  const after = await fs.stat(f.file);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeMs, before.mtimeMs);
});

test('dryRun validates whole batch but leaves target and metadata untouched', async (t) => {
  const f = await fixture(t), snapshot = await capture(f);
  await fs.writeFile(f.file, 'updated fixture\n');
  const before = await fs.stat(f.file);
  const result = await restoreSnapshot({ ...snapshot, expected: changed, dryRun: true });
  assert.equal(result.ok, true);
  assert.equal(result.phase, 'planned');
  assert.deepEqual(result.planned, [f.file]);
  assert.deepEqual(result.touched, []);
  assert.equal(await fs.readFile(f.file, 'utf8'), 'updated fixture\n');
  assert.equal((await fs.stat(f.file)).ino, before.ino);
});

test('nonidentical target needs an explicit current-state digest', async (t) => {
  const f = await fixture(t), snapshot = await capture(f);
  await fs.writeFile(f.file, 'updated fixture\n');
  const result = await restoreSnapshot(snapshot);
  assert.equal(result.ok, false);
  assert.equal(result.conflicts[0].code, 'EXPECTED_STATE_REQUIRED');
  assert.deepEqual(result.touched, []);
  assert.equal(await fs.readFile(f.file, 'utf8'), 'updated fixture\n');
});

test('expected state mismatch blocks every target before any writes', async (t) => {
  const f = await fixture(t);
  const second = path.join(f.root, 'second.js');
  await fs.writeFile(second, 'second original');
  const snapshot = await capture(f, ['sample.js', 'second.js']);
  await fs.writeFile(f.file, 'updated fixture\n');
  await fs.writeFile(second, 'outsider');
  const result = await restoreSnapshot({ ...snapshot, expected: [...changed, { path: 'second.js', sha256: digest('expected different') }] });
  assert.equal(result.ok, false);
  assert.equal(result.conflicts.length, 1);
  assert.deepEqual(result.touched, []);
  assert.equal(await fs.readFile(f.file, 'utf8'), 'updated fixture\n');
});

test('corrupt backup in later file blocks whole restore before first target', async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.root, 'second.js'), 'second original');
  const snapshot = await capture(f, ['sample.js', 'second.js']);
  await fs.writeFile(f.file, 'updated fixture\n');
  await fs.writeFile(path.join(snapshot.storageRoot, 'snapshots', snapshot.snapshotId, 'objects', '1.bin'), 'corrupt');
  const result = await restoreSnapshot({ ...snapshot, expected: changed });
  assert.equal(result.ok, false);
  assert.equal(result.failed[0].code, 'BACKUP_CORRUPT');
  assert.deepEqual(result.touched, []);
  assert.equal(await fs.readFile(f.file, 'utf8'), 'updated fixture\n');
});

test('host id, version, revision and root mismatches are blocked independently', async (t) => {
  const f = await fixture(t), snapshot = await capture(f);
  for (const key of ['id', 'version', 'revision']) {
    const result = await verifySnapshot({ ...snapshot, host: { ...f.host, [key]: 'another' } });
    assert.equal(result.ok, false);
    assert.equal(result.errors[0].code, 'HOST_MISMATCH');
  }
  const other = path.join(f.dir, 'another-root');
  await fs.mkdir(other);
  const result = await verifySnapshot({ ...snapshot, host: { ...f.host, root: other } });
  assert.equal(result.errors[0].code, 'HOST_MISMATCH');
});

test('explicit duplicate, outside, parent and storage targets are rejected', async (t) => {
  const f = await fixture(t);
  for (const [files, code] of [[['sample.js', 'sample.js'], 'DUPLICATE_PATH'], [['../outside'], 'PATH_ESCAPE'], [[path.join(f.dir, 'outside')], 'PATH_ESCAPE'], [['sample.js', 'sample.js/child'], 'OVERLAPPING_PATH']]) {
    await assert.rejects(createSnapshot({ ...f.options, files }), { code });
  }
});

test('missing target defaults to missing error; permission and IO errors remain distinct', async (t) => {
  const f = await fixture(t);
  const missing = await createSnapshot({ ...f.options, files: ['absent.js'] });
  assert.equal(missing.ok, false);
  assert.equal(missing.errors[0].code, 'missing');
  const io = { ...fs, open: async (file, ...args) => {
    if (file === f.file) throw Object.assign(new Error('fixture denied'), { code: 'EACCES' });
    return fs.open(file, ...args);
  } };
  const permission = await createSnapshot({ ...f.options, files: ['sample.js'], io });
  assert.equal(permission.ok, false);
  assert.equal(permission.errors[0].code, 'permission');
});

test('explicit absent file can remove a newly created fixture during restore', async (t) => {
  const f = await fixture(t);
  const snapshot = await capture(f, [{ path: 'new.js', allowMissing: true }]);
  await fs.writeFile(path.join(f.root, 'new.js'), 'new payload');
  const result = await restoreSnapshot({ ...snapshot, expected: [{ path: 'new.js', sha256: digest('new payload') }] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.touched, [path.join(f.root, 'new.js')]);
  await assert.rejects(fs.stat(path.join(f.root, 'new.js')), { code: 'ENOENT' });
});

test('missing current target restores only when explicit expected absence is provided', async (t) => {
  const f = await fixture(t), snapshot = await capture(f);
  await fs.unlink(f.file);
  const result = await restoreSnapshot({ ...snapshot, expected: [{ path: 'sample.js', sha256: null }] });
  assert.equal(result.ok, true);
  assert.equal(await fs.readFile(f.file, 'utf8'), 'original fixture\n');
});

test('hardlink capture is opt-in, records policy and leaves shared aliases unchanged', async (t) => {
  const f = await fixture(t), alias = path.join(f.dir, 'shared-alias.js');
  await fs.link(f.file, alias);
  const before = await fs.stat(alias);
  const denied = await createSnapshot({ ...f.options, files: ['sample.js'] });
  assert.equal(denied.errors[0].code, 'INVALID_FILE');
  await assert.rejects(createSnapshot({ ...f.options, files: ['sample.js'], allowHardlinks: 'true' }), { code: 'INVALID_INPUT' });
  const captured = await createSnapshot({ ...f.options, files: ['sample.js'], allowHardlinks: true });
  assert.equal(captured.ok, true, JSON.stringify(captured));
  assert.equal(captured.manifest.sourceHardlinksAllowed, true);
  const after = await fs.stat(alias);
  for (const key of ['ino', 'nlink', 'mode', 'mtimeMs', 'ctimeMs']) assert.equal(after[key], before[key]);
  assert.equal(await fs.readFile(alias, 'utf8'), 'original fixture\n');
  const snapshot = { ...f.options, snapshotId: captured.id };
  assert.equal((await verifySnapshot(snapshot)).ok, true);
  const blocked = await restoreSnapshot(snapshot);
  assert.equal(blocked.failed[0].code, 'HARDLINK_OPT_IN_REQUIRED');
  assert.deepEqual(blocked.touched, []);
});

test('opt-in restore replaces shared target inode without changing alias bytes or mode', async (t) => {
  const f = await fixture(t);
  const captured = await createSnapshot({ ...f.options, files: ['sample.js'], allowHardlinks: true });
  assert.equal(captured.ok, true);
  const snapshot = { ...f.options, snapshotId: captured.id, allowHardlinks: true };
  // Simulate a new pnpm payload: replace the target before linking its store alias.
  await fs.unlink(f.file);
  await fs.writeFile(f.file, 'updated fixture\n', { mode: 0o640 });
  const alias = path.join(f.dir, 'store-alias.js');
  await fs.link(f.file, alias);
  const before = await fs.stat(alias);
  const result = await restoreSnapshot({ ...snapshot, expected: changed });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(await fs.readFile(f.file, 'utf8'), 'original fixture\n');
  assert.equal(await fs.readFile(alias, 'utf8'), 'updated fixture\n');
  const target = await fs.stat(f.file), after = await fs.stat(alias);
  assert.equal(target.nlink, 1);
  assert.notEqual(target.ino, after.ino);
  assert.equal(target.mode & 0o777, 0o755);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mode, before.mode);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.nlink, 1);
});

test('opt-in never permits hardlinked backup manifest or object', async (t) => {
  const f = await fixture(t);
  const captured = await createSnapshot({ ...f.options, files: ['sample.js'], allowHardlinks: true });
  assert.equal(captured.ok, true);
  const snapshot = { ...f.options, snapshotId: captured.id, allowHardlinks: true };
  const base = path.join(f.options.storageRoot, 'snapshots', captured.id);
  for (const [index, name] of ['manifest.json', 'objects/0.bin'].entries()) {
    const alias = path.join(f.dir, `backup-alias-${index}`);
    await fs.link(path.join(base, name), alias);
    const verification = await verifySnapshot(snapshot);
    assert.equal(verification.ok, false);
    assert.equal(verification.errors[0].code, 'INVALID_FILE');
    await fs.unlink(alias);
  }
});

test('default restore still blocks a hardlinked current target', async (t) => {
  const f = await fixture(t), snapshot = await capture(f);
  await fs.writeFile(f.file, 'updated fixture\n');
  const alias = path.join(f.dir, 'shared.js');
  await fs.link(f.file, alias);
  const result = await restoreSnapshot({ ...snapshot, expected: changed });
  assert.equal(result.ok, false);
  assert.equal(result.failed[0].code, 'INVALID_FILE');
  assert.deepEqual(result.touched, []);
  assert.equal(await fs.readFile(alias, 'utf8'), 'updated fixture\n');
});

test('opt-in absent-file restore unlinks target without mutating shared alias', async (t) => {
  const f = await fixture(t);
  const captured = await createSnapshot({ ...f.options, files: [{ path: 'new.js', allowMissing: true }], allowHardlinks: true });
  assert.equal(captured.ok, true);
  const target = path.join(f.root, 'new.js'), alias = path.join(f.dir, 'new-shared.js');
  await fs.writeFile(target, 'new shared payload', { mode: 0o640 });
  await fs.link(target, alias);
  const before = await fs.stat(alias);
  const result = await restoreSnapshot({ ...f.options, snapshotId: captured.id, allowHardlinks: true, expected: [{ path: 'new.js', sha256: digest('new shared payload') }] });
  assert.equal(result.ok, true, JSON.stringify(result));
  await assert.rejects(fs.stat(target), { code: 'ENOENT' });
  assert.equal(await fs.readFile(alias, 'utf8'), 'new shared payload');
  const after = await fs.stat(alias);
  assert.equal(after.mode, before.mode);
  assert.equal(after.mtimeMs, before.mtimeMs);
});

test('source symlink, parent symlink and hardlink are never captured', async (t) => {
  const f = await fixture(t);
  await fs.symlink(f.file, path.join(f.root, 'alias.js'));
  const linked = await createSnapshot({ ...f.options, files: ['alias.js'] });
  assert.equal(linked.errors[0].code, 'SYMLINK_PATH');
  await fs.mkdir(path.join(f.dir, 'outside-dir'));
  await fs.writeFile(path.join(f.dir, 'outside-dir', 'sample.js'), 'outside');
  await fs.symlink(path.join(f.dir, 'outside-dir'), path.join(f.root, 'linked-dir'));
  const parent = await createSnapshot({ ...f.options, files: ['linked-dir/sample.js'] });
  assert.equal(parent.errors[0].code, 'SYMLINK_PATH');
  await fs.link(f.file, path.join(f.root, 'hard.js'));
  const hard = await createSnapshot({ ...f.options, files: ['hard.js'] });
  assert.equal(hard.errors[0].code, 'INVALID_FILE');
});

test('target becoming symlink blocks restore and does not touch linked file', async (t) => {
  const f = await fixture(t), snapshot = await capture(f);
  const outside = path.join(f.dir, 'outside.js');
  await fs.writeFile(outside, 'outside untouched');
  await fs.unlink(f.file);
  await fs.symlink(outside, f.file);
  const result = await restoreSnapshot({ ...snapshot, expected: [{ path: 'sample.js', sha256: digest('outside untouched') }] });
  assert.equal(result.ok, false);
  assert.equal(result.failed[0].code, 'SYMLINK_PATH');
  assert.equal(await fs.readFile(outside, 'utf8'), 'outside untouched');
});

test('manifest path escape and object symlink are rejected before restore', async (t) => {
  const f = await fixture(t), snapshot = await capture(f);
  const base = path.join(snapshot.storageRoot, 'snapshots', snapshot.snapshotId);
  const manifestPath = path.join(base, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  manifest.files[0].path = '../escape.js';
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  const invalid = await restoreSnapshot(snapshot);
  assert.equal(invalid.failed[0].code, 'INVALID_MANIFEST');
  manifest.files[0].path = 'sample.js';
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  await fs.unlink(path.join(base, 'objects', '0.bin'));
  await fs.symlink(f.file, path.join(base, 'objects', '0.bin'));
  const linked = await verifySnapshot(snapshot);
  assert.equal(linked.errors[0].code, 'SYMLINK_PATH');
});

test('snapshot byte budget and reused snapshot id never overwrite published backups', async (t) => {
  const f = await fixture(t);
  const limited = await createSnapshot({ ...f.options, files: ['sample.js'], maxBytes: 1 });
  assert.equal(limited.errors[0].code, 'SIZE_LIMIT');
  const snapshot = await capture(f);
  const duplicate = await createSnapshot({ ...f.options, files: ['sample.js'], snapshotId: snapshot.snapshotId });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.errors[0].code, 'SNAPSHOT_EXISTS');
  assert.equal((await verifySnapshot(snapshot)).ok, true);
});

test('staging failure prevents all target changes and removes temporary files', async (t) => {
  const f = await fixture(t), snapshot = await capture(f);
  await fs.writeFile(f.file, 'updated fixture\n');
  const io = { ...fs, utimes: async (file, ...args) => {
    if (path.basename(file).startsWith('.maintenance-restore-')) throw Object.assign(new Error('fixture disk failure'), { code: 'EIO' });
    return fs.utimes(file, ...args);
  } };
  const result = await restoreSnapshot({ ...snapshot, expected: changed, io });
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'staging');
  assert.deepEqual(result.touched, []);
  assert.deepEqual(result.notAttempted, [f.file]);
  assert.equal(await fs.readFile(f.file, 'utf8'), 'updated fixture\n');
  assert.deepEqual((await fs.readdir(f.root)).filter((name) => name.startsWith('.maintenance-restore-')), []);
});

test('later rename failure reports verified restored paths and partial failure truthfully', async (t) => {
  const f = await fixture(t), second = path.join(f.root, 'second.js');
  await fs.writeFile(second, 'second original');
  const snapshot = await capture(f, ['sample.js', 'second.js']);
  await fs.writeFile(f.file, 'updated fixture\n');
  await fs.writeFile(second, 'second updated');
  const io = { ...fs, rename: async (from, to) => {
    if (to === second) throw Object.assign(new Error('fixture rename denied'), { code: 'EACCES' });
    return fs.rename(from, to);
  } };
  const result = await restoreSnapshot({ ...snapshot, expected: [...changed, { path: 'second.js', sha256: digest('second updated') }], io });
  assert.equal(result.ok, false);
  assert.equal(result.partial, true);
  assert.equal(result.phase, 'incomplete');
  assert.deepEqual(result.restored, [f.file]);
  assert.equal(result.failed[0].path, second);
  assert.equal(await fs.readFile(second, 'utf8'), 'second updated');
});

test('post-rename metadata failure reports touched even though not verified restored', async (t) => {
  const f = await fixture(t), snapshot = await capture(f);
  await fs.writeFile(f.file, 'updated fixture\n');
  const io = { ...fs, chmod: async (file, ...args) => {
    if (file === f.file) throw Object.assign(new Error('fixture metadata error'), { code: 'EPERM' });
    return fs.chmod(file, ...args);
  } };
  const result = await restoreSnapshot({ ...snapshot, expected: changed, io });
  assert.equal(result.ok, false);
  assert.equal(result.partial, true);
  assert.deepEqual(result.touched, [f.file]);
  assert.deepEqual(result.restored, []);
  assert.equal(result.failed[0].code, 'permission');
});

test('external change between preflight and next file restore is preserved as conflict', async (t) => {
  const f = await fixture(t), second = path.join(f.root, 'second.js');
  await fs.writeFile(second, 'second original');
  const snapshot = await capture(f, ['sample.js', 'second.js']);
  await fs.writeFile(f.file, 'updated fixture\n');
  await fs.writeFile(second, 'second updated');
  const io = { ...fs, rename: async (from, to) => {
    await fs.rename(from, to);
    if (to === f.file) await fs.writeFile(second, 'external edit');
  } };
  const result = await restoreSnapshot({ ...snapshot, expected: [...changed, { path: 'second.js', sha256: digest('second updated') }], io });
  assert.equal(result.ok, false);
  assert.equal(result.partial, true);
  assert.equal(result.failed[0].code, 'RESTORE_CONFLICT');
  assert.equal(await fs.readFile(second, 'utf8'), 'external edit');
});
