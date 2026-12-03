import test from 'node:test';
import assert from 'node:assert/strict';
import { patchDetails } from '../lib/core.js';
import { classifyEvidence, createPatchDetails, DETAIL_STATUSES } from '../lib/maintenance-status.js';

const patch = { id: 999, name: 'FIXTURE', layer: 'Files', file: 'fixture', markers: ['fixture-new'], replacements: [{ pattern: 'fixture-old', replace: 'fixture-new' }] };
const observe = async (text, extra = {}, options = {}) => patchDetails('/fixture/@scope', [{ ...patch, ...extra }], {
  files: { fixture: ['/fixture/a'] }, surface: 'web', settings: {}, readText: async () => text, ...options,
});

for (const [text, status] of [
  ['fixture-new', 'applied'], ['fixture-old', 'pending'], ['fixture-new fixture-old', 'partial'], ['unrelated fixture', 'no_needle'],
]) test(`observes ${status} without changing a target`, async () => {
  const detail = await observe(text);
  assert.equal(detail.rows[0].status, status);
  assert.equal(detail.verification, 'filesystem-observation');
  assert.equal(detail.complete, status === 'applied');
  assert.ok(detail.rows[0].reason && detail.rows[0].advice);
});

test('conflicting marker is drifted, not settled', async () => {
  const detail = await observe('fixture-new conflict', { forbid: ['conflict'] });
  assert.equal(detail.rows[0].status, 'drifted');
});

test('subset of required markers remains partial', async () => {
  const detail = await observe('fixture-new', { markers: ['fixture-new', 'fixture-second'] });
  assert.equal(detail.rows[0].status, 'partial');
});

test('legacy layout soft-settle does not invent positive evidence', async () => {
  const detail = await observe('unrelated fixture', { softSettle: true });
  assert.equal(detail.rows[0].status, 'no_needle');
});

test('one marked copy cannot hide a pending copy', async () => {
  const detail = await observe('', {}, {
    files: { fixture: ['/fixture/a', '/fixture/b'] },
    readText: async (file) => file.endsWith('a') ? 'fixture-new' : 'fixture-old',
  });
  assert.equal(detail.rows[0].status, 'partial');
  assert.deepEqual(detail.rows[0].files.map(f => f.state), ['applied', 'pending']);
});

test('missing file and unreadable file retain distinct evidence', async () => {
  for (const [code, status] of [['ENOENT', 'no_file'], ['EACCES', 'unknown']]) {
    const detail = await observe('', {}, { readText: async () => { throw Object.assign(new Error('fixture'), { code }); } });
    assert.equal(detail.rows[0].status, status);
    assert.equal(detail.rows[0].files[0].error, code);
  }
});

test('missing package, missing layout, and unavailable package probe are distinct', async () => {
  for (const [exists, status] of [[false, 'no_pkg'], [true, 'no_file'], [null, 'unknown']]) {
    const detail = await observe('', { file: 'tool-fs' }, {
      files: {}, probePackage: async (file) => ({ path: file, exists }),
    });
    assert.equal(detail.rows[0].status, status);
  }
  assert.equal((await observe('', {}, { files: {} })).rows[0].status, 'unknown');
});

test('missing root does not assert components are absent', async () => {
  const detail = await patchDetails(null, [{ ...patch, file: 'tool-fs' }], { files: {}, settings: {} });
  assert.equal(detail.rows[0].status, 'unknown');
});

test('surface and explicit disabled setting need no file reads', async () => {
  const opts = { readText: async () => { throw new Error('must not read'); } };
  assert.equal((await observe('', { surfaces: ['desktop'] }, opts)).rows[0].status, 'na');
  assert.equal((await observe('', { id: 30 }, { ...opts, settings: { hooksDenyBypass: false } })).rows[0].status, 'na');
});

test('each observed path is read once per scan', async () => {
  let reads = 0;
  await patchDetails('/fixture', [patch, { ...patch, id: 1000 }], {
    files: { fixture: ['/fixture/a'] }, settings: {}, readText: async () => { reads++; return 'fixture-new'; },
  });
  assert.equal(reads, 1);
});

test('layout aliases inspect only their own package roots', async () => {
  for (const nestedOnly of [true, false]) {
    const existingKey = nestedOnly ? 'system-prompt-nested' : 'system-prompt';
    const detail = await observe('fixture-new', { file: ['system-prompt', 'system-prompt-nested'] }, {
      files: { [existingKey]: ['/virtual/existing.js'] },
      probePackage: async (file) => ({ path: file, exists: nestedOnly === file.includes('/node_modules/') }),
    });
    assert.equal(detail.rows[0].status, 'applied');
    assert.deepEqual(detail.rows[0].files.map(f => f.state).sort(), ['applied', 'no_pkg']);
  }
});

test('an explicitly deleted copy cannot disappear behind a good copy', async () => {
  const detail = await observe('', {}, {
    files: { fixture: ['/fixture/good', '/fixture/deleted'] },
    readText: async (file) => {
      if (file.endsWith('deleted')) throw Object.assign(new Error('fixture missing'), { code: 'ENOENT' });
      return 'fixture-new';
    },
  });
  assert.equal(detail.rows[0].status, 'partial');
  assert.equal(detail.rows[0].files.length, 2);
  assert.equal(detail.complete, false);
});

test('absent components do not erase unknown or missing-file evidence', () => {
  for (const [state, expected] of [['unknown', 'unknown'], ['no_file', 'no_file'], ['pending', 'pending'], ['applied', 'applied']]) {
    assert.equal(classifyEvidence([{ state: 'no_pkg' }, { state }]), expected);
  }
  assert.equal(createPatchDetails([{ status: 'unexpected-status' }]).complete, false);
  assert.equal(createPatchDetails([]).complete, false);
});

test('all single evidence states and incomplete pending tally are preserved', () => {
  for (const state of DETAIL_STATUSES) assert.equal(classifyEvidence([{ state }]), state);
  assert.equal(classifyEvidence([]), 'unknown');
  assert.equal(createPatchDetails([{ status: 'pending' }]).complete, false);
});
