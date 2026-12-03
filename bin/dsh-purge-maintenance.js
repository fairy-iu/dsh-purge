#!/usr/bin/env node
// Explicit maintenance commands. No host discovery, patch application or restart.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSnapshot, verifySnapshot, restoreSnapshot } from '../lib/maintenance-snapshot.js';

export async function runMaintenance(args) {
  const [command, ...flags] = args;
  if (!command || command === '--help') return { ok: true, help: [
    'dsh-purge-maintenance snapshot-create --plan /absolute/plan.json',
    'dsh-purge-maintenance snapshot-verify --plan /absolute/plan.json',
    'dsh-purge-maintenance snapshot-restore --plan /absolute/plan.json --dry-run',
    'dsh-purge-maintenance snapshot-restore --plan /absolute/plan.json',
    'dsh-purge-maintenance update-preview',
    'Plan requires explicit storageRoot, host:{root,id,version,revision}; create also files; verify/restore also snapshotId; restore also expected current digests.',
  ] };
  if (command === 'update-preview') {
    if (flags.length) throw new Error('update-preview takes no flags; default preview is offline');
    const { previewUpdate } = await import('../lib/update.js');
    return previewUpdate();
  }
  const handlers = { 'snapshot-create': createSnapshot, 'snapshot-verify': verifySnapshot, 'snapshot-restore': restoreSnapshot };
  if (!handlers[command]) throw new Error('Unknown maintenance command');
  let planFile = '', dryRun = false;
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === '--plan' && !planFile && flags[i + 1] && !flags[i + 1].startsWith('--')) planFile = flags[++i];
    else if (flags[i] === '--dry-run' && !dryRun && command === 'snapshot-restore') dryRun = true;
    else throw new Error('Invalid or duplicate maintenance flag');
  }
  if (!path.isAbsolute(planFile)) throw new Error('--plan requires an explicit absolute path');
  const stat = await fs.lstat(planFile);
  if (!stat.isFile() || stat.size > 262144) throw new Error('Plan must be an ordinary JSON file no larger than 256 KiB');
  const plan = JSON.parse(await fs.readFile(planFile, 'utf8'));
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new Error('Plan must be a JSON object');
  // Do not accept serialized adapters or defaults from a plan.
  const options = { storageRoot: plan.storageRoot, host: plan.host, snapshotId: plan.snapshotId };
  if (plan.allowHardlinks !== undefined) {
    if (typeof plan.allowHardlinks !== 'boolean') throw new Error('allowHardlinks must be an explicit boolean');
    options.allowHardlinks = plan.allowHardlinks;
  }
  if (command === 'snapshot-create') {
    options.files = plan.files;
    if (plan.maxBytes !== undefined) options.maxBytes = plan.maxBytes;
  }
  if (command === 'snapshot-restore') { options.expected = plan.expected; options.dryRun = dryRun; }
  return handlers[command](options);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runMaintenance(process.argv.slice(2)).then((result) => {
    console.log(JSON.stringify(result, null, 2));
    if (result.ok === false && result.preview !== true) process.exitCode = 1;
  }).catch((error) => {
    console.error(JSON.stringify({ ok: false, code: error.code || 'MAINTENANCE_ERROR', error: String(error.message || error) }));
    process.exitCode = 1;
  });
}
