import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { acquireMaintenanceLock, assertNoSymlinks } from './maintenance-lock.js';

export const SNAPSHOT_SCHEMA = 1;
const MAX_FILES = 1000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA = /^[0-9a-f]{64}$/;
const fault = (code, message) => Object.assign(new Error(message), { code });
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const inside = (root, file) => { const rel = path.relative(root, file); return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); };
const classify = (error) => {
  if (error?.code === 'ENOENT') return 'missing';
  if (['EACCES', 'EPERM'].includes(error?.code)) return 'permission';
  return error?.code || 'read_error';
};
const detail = (error, file = '') => ({ path: file, code: classify(error), message: String(error?.message || error) });
const fingerprint = (stat) => ({ dev: stat.dev, ino: stat.ino, nlink: stat.nlink, size: stat.size, mode: stat.mode & 0o777, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs });
const sameFingerprint = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sameTime = (a, b) => Math.abs(a - b) <= 1;

function optionsOf(options) {
  if (!options || typeof options !== 'object') throw fault('INVALID_INPUT', 'Explicit snapshot options are required');
  const { host, storageRoot, io = fs } = options;
  if (typeof storageRoot !== 'string' || !path.isAbsolute(storageRoot) || storageRoot.includes('\0')) throw fault('INVALID_PATH', 'storageRoot must be an explicit absolute path');
  if (!host || typeof host.root !== 'string' || !path.isAbsolute(host.root) || host.root.includes('\0')) throw fault('INVALID_HOST', 'host.root must be an explicit absolute path');
  for (const key of ['id', 'version', 'revision']) {
    if (typeof host[key] !== 'string' || !host[key].trim()) throw fault('INVALID_HOST', `host.${key} is required`);
  }
  const root = path.resolve(host.root);
  if (root === path.parse(root).root) throw fault('INVALID_HOST', 'Filesystem root is not an installation identity');
  const storage = path.resolve(storageRoot);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw fault('INVALID_INPUT', 'maxBytes must be a positive safe integer');
  if (options.allowHardlinks !== undefined && typeof options.allowHardlinks !== 'boolean') throw fault('INVALID_INPUT', 'allowHardlinks must be an explicit boolean');
  return { ...options, allowHardlinks: options.allowHardlinks === true, io, storageRoot: storage, maxBytes, host: { root, id: host.id, version: host.version, revision: host.revision } };
}

function targetPath(host, input) {
  if (typeof input !== 'string' || !input || input.includes('\0') || input.includes('\\')) throw fault('INVALID_PATH', 'File paths must be explicit strings without backslashes');
  const parts = input.split('/');
  if (parts.includes('..')) throw fault('PATH_ESCAPE', 'Parent path components are not allowed');
  const absolute = path.isAbsolute(input) ? path.resolve(input) : path.resolve(host.root, input);
  if (!inside(host.root, absolute)) throw fault('PATH_ESCAPE', 'File must be strictly inside host.root');
  return absolute;
}

async function validateRoots(options, createStorage = false) {
  const { io, host, storageRoot } = options;
  await assertNoSymlinks(host.root, { io });
  if (!(await io.lstat(host.root)).isDirectory()) throw fault('INVALID_HOST', 'host.root is not a directory');
  await assertNoSymlinks(storageRoot, { io, allowMissing: createStorage });
  if (createStorage) await io.mkdir(storageRoot, { recursive: true, mode: 0o700 });
  await assertNoSymlinks(storageRoot, { io });
  if (!(await io.lstat(storageRoot)).isDirectory()) throw fault('INVALID_STORAGE', 'storageRoot is not a directory');
}

async function readRegular(file, io, maxBytes, { allowMissing = false, allowHardlinks = false } = {}) {
  await assertNoSymlinks(file, { io, allowMissing });
  let handle;
  try { handle = await io.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0)); }
  catch (error) { if (allowMissing && error.code === 'ENOENT') return { exists: false, sha256: null, fingerprint: null }; throw error; }
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink < 1 || (!allowHardlinks && before.nlink !== 1)) throw fault('INVALID_FILE', 'Only ordinary files are supported; multiple links require explicit allowHardlinks:true');
    if (before.size > maxBytes) throw fault('SIZE_LIMIT', 'File exceeds snapshot byte budget');
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (!sameFingerprint(fingerprint(before), fingerprint(after)) || bytes.length !== after.size) throw fault('FILE_CHANGED', 'File changed while being read');
    return { exists: true, bytes, sha256: sha256(bytes), mode: after.mode & 0o777, mtimeMs: after.mtimeMs, fingerprint: fingerprint(after) };
  } finally { await handle.close(); }
}

async function writeExclusive(file, bytes, io, mode = 0o600) {
  await assertNoSymlinks(path.dirname(file), { io });
  const handle = await io.open(file, 'wx', mode);
  try { await handle.writeFile(bytes); await handle.chmod(mode); await handle.sync(); }
  finally { await handle.close(); }
}

async function lockFor(options) {
  return acquireMaintenanceLock({ directory: path.join(options.storageRoot, 'locks'), resource: `snapshot:${options.host.root}:${options.host.id}`, io: options.io });
}

function validateFileList(options) {
  if (!Array.isArray(options.files) || options.files.length < 1 || options.files.length > MAX_FILES) throw fault('INVALID_INPUT', `files must explicitly list between 1 and ${MAX_FILES} files`);
  const seen = new Set();
  return options.files.map((input) => {
    const spec = typeof input === 'string' ? { path: input } : input;
    const file = targetPath(options.host, spec?.path);
    if (inside(options.storageRoot, file) || file === options.storageRoot) throw fault('INVALID_PATH', 'Snapshot storage cannot be one of its own targets');
    if (seen.has(file)) throw fault('DUPLICATE_PATH', 'File is listed more than once');
    for (const old of seen) if (inside(old, file) || inside(file, old)) throw fault('OVERLAPPING_PATH', 'Targets cannot be ancestors of one another');
    seen.add(file);
    return { path: file, allowMissing: spec.allowMissing === true };
  });
}

/**
 * Capture only files explicitly provided. host binds installation root, id,
 * version and revision. A missing file is an error unless allowMissing:true.
 * allowHardlinks:true permits read-only source capture; the manifest records this
 * policy. Snapshot objects and manifest themselves always require one link.
 * No defaults point at a real installation. Returns {ok,id,manifest,...}; input
 * validation errors throw, filesystem failures are represented in errors[].
 */
export async function createSnapshot(input) {
  const options = optionsOf(input);
  const specs = validateFileList(options);
  const id = options.snapshotId ?? randomUUID();
  if (!UUID.test(id)) throw fault('INVALID_ID', 'snapshotId must be a UUID');
  const result = { ok: false, id, manifest: null, errors: [], warnings: [], phase: 'preflight' };
  let lock, pending;
  try {
    await validateRoots(options, true);
    lock = await lockFor(options);
    const sources = [];
    let total = 0;
    // All sources are checked before publishing any snapshot bytes.
    for (const spec of specs) {
      try {
        const source = await readRegular(spec.path, options.io, options.maxBytes - total, { ...spec, allowHardlinks: options.allowHardlinks });
        if (source.exists) total += source.bytes.length;
        if (total > options.maxBytes) throw fault('SIZE_LIMIT', 'Snapshot exceeds total byte budget');
        sources.push({ ...spec, ...source });
      } catch (error) { result.errors.push(detail(error, spec.path)); }
    }
    if (result.errors.length) return result;
    await lock.check();
    const snapshots = path.join(options.storageRoot, 'snapshots');
    await options.io.mkdir(snapshots, { recursive: true, mode: 0o700 });
    await assertNoSymlinks(snapshots, { io: options.io });
    const destination = path.join(snapshots, id);
    try { await options.io.lstat(destination); throw fault('SNAPSHOT_EXISTS', 'Snapshot id already exists'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    pending = path.join(snapshots, `.pending-${id}-${randomUUID()}`);
    await options.io.mkdir(pending, { mode: 0o700 });
    await options.io.mkdir(path.join(pending, 'objects'), { mode: 0o700 });
    const manifest = { schema: SNAPSHOT_SCHEMA, id, createdAt: new Date().toISOString(), host: options.host, sourceHardlinksAllowed: options.allowHardlinks, fileCount: sources.length, totalBytes: total, files: [] };
    result.phase = 'capture';
    for (const [index, source] of sources.entries()) {
      await lock.check();
      const rel = path.relative(options.host.root, source.path).split(path.sep).join('/');
      const entry = { path: rel, exists: source.exists, sha256: source.sha256, bytes: source.exists ? source.bytes.length : 0, mode: source.exists ? source.mode : null, mtimeMs: source.exists ? source.mtimeMs : null, object: source.exists ? `objects/${index}.bin` : null };
      if (source.exists) await writeExclusive(path.join(pending, entry.object), source.bytes, options.io);
      manifest.files.push(entry);
    }
    // Ensure captured sources still refer to the same bytes and metadata before
    // publishing the batch. This is not a filesystem-wide atomic snapshot.
    for (const source of sources) {
      const current = await readRegular(source.path, options.io, options.maxBytes, { allowMissing: true, allowHardlinks: options.allowHardlinks });
      if (source.exists !== current.exists || (source.exists && (source.sha256 !== current.sha256 || !sameFingerprint(source.fingerprint, current.fingerprint)))) throw fault('FILE_CHANGED', `Source changed during snapshot: ${source.path}`);
    }
    await writeExclusive(path.join(pending, 'manifest.json'), Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`), options.io);
    await lock.check();
    await options.io.rename(pending, destination);
    pending = null;
    result.ok = true;
    result.phase = 'captured';
    result.manifest = manifest;
    return result;
  } catch (error) { result.errors.push(detail(error)); return result; }
  finally {
    if (pending) {
      // The unpublished directory contains only names constructed above. A
      // no-follow check precedes cleanup; uncertain paths are retained.
      try { await assertNoSymlinks(pending, { io: options.io }); await options.io.rm(pending, { recursive: true, force: true }); }
      catch (error) { result.warnings.push({ ...detail(error, pending), stage: 'pending-cleanup' }); }
    }
    if (lock) { const release = await lock.release(); if (!release.ok) result.warnings.push({ ...release, stage: 'lock-release' }); }
  }
}

async function loadVerified(options) {
  if (!UUID.test(options.snapshotId || '')) throw fault('INVALID_ID', 'snapshotId must be an explicit UUID');
  const dir = path.join(options.storageRoot, 'snapshots', options.snapshotId);
  const raw = await readRegular(path.join(dir, 'manifest.json'), options.io, 2 * 1024 * 1024);
  let manifest;
  try { manifest = JSON.parse(raw.bytes.toString('utf8')); }
  catch { throw fault('INVALID_MANIFEST', 'Snapshot manifest is not valid JSON'); }
  if (manifest.schema !== SNAPSHOT_SCHEMA || manifest.id !== options.snapshotId || !Array.isArray(manifest.files) || !manifest.files.length || manifest.files.length > MAX_FILES || manifest.fileCount !== manifest.files.length) throw fault('INVALID_MANIFEST', 'Snapshot schema or file count is invalid');
  if (manifest.sourceHardlinksAllowed !== undefined && typeof manifest.sourceHardlinksAllowed !== 'boolean') throw fault('INVALID_MANIFEST', 'Snapshot hardlink policy is invalid');
  if (JSON.stringify(manifest.host) !== JSON.stringify(options.host)) {
    // Object key ordering is not identity; compare the required values.
    if (!manifest.host || ['root', 'id', 'version', 'revision'].some((key) => manifest.host[key] !== options.host[key])) throw fault('HOST_MISMATCH', 'Snapshot belongs to another installation, version or revision');
  }
  const seen = new Set(), records = [];
  let total = 0;
  for (const [index, entry] of manifest.files.entries()) {
    if (!entry || typeof entry.path !== 'string' || path.isAbsolute(entry.path) || entry.path.split('/').some((part) => !part || part === '.' || part === '..') || entry.path.includes('\\')) throw fault('INVALID_MANIFEST', 'Manifest contains an invalid relative path');
    const target = targetPath(options.host, entry.path);
    if (inside(options.storageRoot, target) || target === options.storageRoot) throw fault('INVALID_MANIFEST', 'Manifest targets snapshot storage');
    if (seen.has(target)) throw fault('INVALID_MANIFEST', 'Manifest contains duplicate paths');
    for (const prior of seen) if (inside(prior, target) || inside(target, prior)) throw fault('INVALID_MANIFEST', 'Manifest targets overlap');
    seen.add(target);
    if (typeof entry.exists !== 'boolean') throw fault('INVALID_MANIFEST', 'Manifest file existence is invalid');
    if (!entry.exists) {
      if (entry.object !== null || entry.sha256 !== null || entry.bytes !== 0 || entry.mode !== null || entry.mtimeMs !== null) throw fault('INVALID_MANIFEST', 'Absent file metadata is invalid');
      records.push({ entry, target, bytes: null });
      continue;
    }
    if (entry.object !== `objects/${index}.bin` || !SHA.test(entry.sha256 || '') || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || !Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777 || !Number.isFinite(entry.mtimeMs) || entry.mtimeMs < 0) throw fault('INVALID_MANIFEST', 'Manifest file metadata is invalid');
    total += entry.bytes;
    if (total > options.maxBytes) throw fault('SIZE_LIMIT', 'Snapshot exceeds byte budget');
    const source = await readRegular(path.join(dir, entry.object), options.io, options.maxBytes);
    if (source.bytes.length !== entry.bytes || source.sha256 !== entry.sha256) throw fault('BACKUP_CORRUPT', `Snapshot object checksum mismatch: ${entry.path}`);
    records.push({ entry, target, bytes: source.bytes });
  }
  if (manifest.totalBytes !== total) throw fault('INVALID_MANIFEST', 'Manifest total byte count is invalid');
  return { manifest, records };
}

/** Read and verify the whole manifest/object set without writing anything. */
export async function verifySnapshot(input) {
  const options = optionsOf(input);
  const result = { ok: false, snapshotId: options.snapshotId, manifest: null, checked: 0, errors: [] };
  try {
    await validateRoots(options);
    const loaded = await loadVerified(options);
    result.manifest = loaded.manifest;
    result.checked = loaded.records.length;
    result.ok = true;
  } catch (error) { result.errors.push(detail(error)); }
  return result;
}

function expectedMap(options) {
  if (options.expected == null) return new Map();
  if (!Array.isArray(options.expected)) throw fault('INVALID_EXPECTED', 'expected must be an explicit file/digest list');
  const map = new Map();
  for (const entry of options.expected) {
    const file = targetPath(options.host, entry?.path);
    if (map.has(file) || (entry.sha256 !== null && !SHA.test(entry.sha256 || ''))) throw fault('INVALID_EXPECTED', 'Expected state requires a unique path and SHA-256 or null for absence');
    if (entry.mode != null && (!Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777)) throw fault('INVALID_EXPECTED', 'Expected mode is invalid');
    if (entry.mtimeMs != null && !Number.isFinite(entry.mtimeMs)) throw fault('INVALID_EXPECTED', 'Expected mtime is invalid');
    map.set(file, entry);
  }
  return map;
}
const originalMatches = (entry, current) => entry.exists === current.exists && (!entry.exists || (entry.sha256 === current.sha256 && entry.mode === current.mode && sameTime(entry.mtimeMs, current.mtimeMs)));
const expectedMatches = (entry, current) => entry.sha256 === current.sha256 && (entry.mode == null || entry.mode === current.mode) && (entry.mtimeMs == null || (current.exists && sameTime(entry.mtimeMs, current.mtimeMs)));

/**
 * Restore after verifying every backup and every current target. Non-identical
 * targets require expected:[{path,sha256,mode?,mtimeMs?}], sha256:null means absent.
 * No force overwrite. Rechecks before each rename/unlink detect ordinary external
 * changes. Each file switches atomically; a batch is NOT a multi-file atomic
 * filesystem transaction. On an IO failure it stops and truthfully reports the
 * restored, failed and notAttempted paths. dryRun still performs all preflight.
 * Snapshots captured with sourceHardlinksAllowed require allowHardlinks:true
 * again for restore (verification alone does not). Only current-target reads
 * allow multiple links; staged and restored files require one link. Changed
 * targets are replaced by rename/unlink; the old shared inode is never written.
 * An already identical target is skipped and retains its existing link layout.
 * io is an optional fs/promises-compatible adapter for fault injection.
 */
export async function restoreSnapshot(input) {
  const options = optionsOf(input);
  const expected = expectedMap(options);
  const result = { ok: false, snapshotId: options.snapshotId, dryRun: options.dryRun === true, phase: 'preflight', partial: false, restored: [], touched: [], skipped: [], planned: [], failed: [], conflicts: [], notAttempted: [], warnings: [] };
  let lock;
  const staged = new Map();
  try {
    await validateRoots(options);
    lock = await lockFor(options);
    const { manifest, records } = await loadVerified(options);
    if (manifest.sourceHardlinksAllowed === true && !options.allowHardlinks) throw fault('HARDLINK_OPT_IN_REQUIRED', 'Restoring this snapshot requires explicit allowHardlinks:true');
    const paths = new Set(records.map((record) => record.target));
    for (const file of expected.keys()) if (!paths.has(file)) throw fault('INVALID_EXPECTED', 'Expected state contains a file outside the manifest');
    const plans = [];
    for (const record of records) {
      try {
        await assertNoSymlinks(path.dirname(record.target), { io: options.io });
        const current = await readRegular(record.target, options.io, options.maxBytes, { allowMissing: true, allowHardlinks: options.allowHardlinks });
        if (originalMatches(record.entry, current)) { result.skipped.push(record.target); continue; }
        const prior = expected.get(record.target);
        if (!prior || !expectedMatches(prior, current)) {
          result.conflicts.push({ path: record.target, code: prior ? 'CURRENT_STATE_MISMATCH' : 'EXPECTED_STATE_REQUIRED', actual: { sha256: current.sha256, mode: current.mode ?? null, mtimeMs: current.mtimeMs ?? null } });
          continue;
        }
        plans.push({ ...record, current });
      } catch (error) { result.failed.push({ ...detail(error, record.target), stage: 'preflight' }); }
    }
    if (result.failed.length || result.conflicts.length) { result.notAttempted = plans.map((plan) => plan.target); return result; }
    result.planned = plans.map((plan) => plan.target);
    if (result.dryRun) { result.ok = true; result.phase = 'planned'; return result; }
    // Stage all file bytes and metadata before modifying the first target.
    result.phase = 'staging';
    for (const plan of plans) {
      await lock.check();
      if (!plan.entry.exists) continue;
      const temp = path.join(path.dirname(plan.target), `.maintenance-restore-${randomUUID()}.tmp`);
      staged.set(plan.target, temp);
      await writeExclusive(temp, plan.bytes, options.io, plan.entry.mode);
      await options.io.utimes(temp, new Date(plan.entry.mtimeMs), new Date(plan.entry.mtimeMs));
      const prepared = await readRegular(temp, options.io, options.maxBytes);
      if (!originalMatches(plan.entry, prepared)) throw fault('STAGING_VERIFY_FAILED', `Staged content or metadata mismatch: ${plan.target}`);
    }
    result.phase = 'restoring';
    for (const [index, plan] of plans.entries()) {
      try {
        await lock.check();
        const current = await readRegular(plan.target, options.io, options.maxBytes, { allowMissing: true, allowHardlinks: options.allowHardlinks });
        if (current.exists !== plan.current.exists || current.sha256 !== plan.current.sha256 || (current.exists && !sameFingerprint(current.fingerprint, plan.current.fingerprint))) throw fault('RESTORE_CONFLICT', 'Target changed since batch preflight');
        if (plan.entry.exists) {
          const temp = staged.get(plan.target);
          // Revalidate the path after staging as well as immediately before swap.
          await assertNoSymlinks(plan.target, { io: options.io, allowMissing: true });
          const prepared = await readRegular(temp, options.io, options.maxBytes);
          if (!originalMatches(plan.entry, prepared)) throw fault('STAGING_VERIFY_FAILED', 'Staged file changed before restore');
          await options.io.rename(temp, plan.target);
          result.touched.push(plan.target);
          staged.delete(plan.target);
          // chmod is explicit: write mode alone is affected by the process umask.
          await options.io.chmod(plan.target, plan.entry.mode);
          await options.io.utimes(plan.target, new Date(plan.entry.mtimeMs), new Date(plan.entry.mtimeMs));
        } else {
          await options.io.unlink(plan.target);
          result.touched.push(plan.target);
        }
        const restored = await readRegular(plan.target, options.io, options.maxBytes, { allowMissing: true });
        if (!originalMatches(plan.entry, restored)) throw fault('RESTORE_VERIFY_FAILED', 'Restored target does not match snapshot bytes and metadata');
        result.restored.push(plan.target);
      } catch (error) {
        result.failed.push({ ...detail(error, plan.target), stage: 'restore' });
        result.notAttempted = plans.slice(index + 1).map((pending) => pending.target);
        result.partial = result.touched.length > 0;
        result.phase = 'incomplete';
        return result;
      }
    }
    result.ok = true;
    result.phase = 'verified';
    return result;
  } catch (error) {
    result.failed.push({ ...detail(error), stage: result.phase });
    result.partial = result.touched.length > 0;
    result.notAttempted = result.planned.filter((file) => !result.touched.includes(file));
    return result;
  } finally {
    for (const temp of staged.values()) {
      try { await assertNoSymlinks(temp, { io: options.io }); await options.io.unlink(temp); }
      catch (error) { if (error.code !== 'ENOENT') result.warnings.push({ ...detail(error, temp), stage: 'staging-cleanup' }); }
    }
    if (lock) { const release = await lock.release(); if (!release.ok) result.warnings.push({ ...release, stage: 'lock-release' }); }
  }
}
