import test from 'node:test';
import assert from 'node:assert/strict';
import { checkView } from '/root/.dsh/skills/dsh-go-plugin/kit/lib/view-check.js';
import { classifyEvidence, createDetailRow, createPatchDetails } from '../lib/maintenance-status.js';
import { normalizeMobileState } from '../lib/state.js';
import { buildMobilePayload, originalPanel } from '../lib/mobile-native-view.js';

function sample(id, ...states) {
  return createDetailRow({id, name:`SAMPLE_${id}_LONG_NAME_FOR_MOBILE_DISPLAY`, layer:'代码'}, states.map(state => ({state})));
}
function stateFor(rows) {
  return normalizeMobileState({ai_base:'fixture',patch_details:createPatchDetails(rows)}, {});
}
function render(state, en, fold, confirm) {
  const data = buildMobilePayload(state, en);
  const raw = originalPanel(confirm)({}, {locale: en ? 'en-US' : 'zh-CN', components:fold ? ['collapsible'] : []});
  const view = JSON.parse(JSON.stringify(raw, (_, value) => {
    if (!value?.$) return value;
    // Bindings address nested data with dots, the way the app resolves them.
    const path = value.$.slice('data.'.length).replace(/\[(\d+)\]/g, '.$1').split('.');
    let found = data;
    for (const key of path) {
      assert.ok(found !== undefined && found !== null && Object.hasOwn(found, key), value.$);
      found = found[key];
    }
    return found;
  }));
  const check = checkView(view, {budget:'panel',lang:en?'en':'zh'});
  assert.equal(check.ok, true, JSON.stringify(check.issues));
  assert.equal(check.truncated,0);
  assert.equal(check.placeholders,0);
  assert.ok(Buffer.byteLength(JSON.stringify(data)) < 32768);
  // The evidence rows live in a list; the fold applies to the evidence block only,
  // so the same rows must be reachable with and without collapsible support.
  const rows = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'list') rows.push(...(node.items || []).map(item => item.title));
    (node.children || []).forEach(walk);
  };
  walk(view);
  const listed = rows.map(title => /^#(\d+) ·/.exec(title)?.[1]).filter(Boolean);
  assert.deepEqual(listed, state.waiting.map(r=>String(r.id)));
  assert.ok(view.children.some(n => n.type === 'actions'), 'primary actions stay outside the fold');
  if (confirm) assert.ok(view.children.some(n => n.type === 'confirm'), 'revert confirmation stays visible');
  return rows.join('\n');
}

test('不同缺失原因都不算成功，未知和冲突单列', () => {
  assert.equal(classifyEvidence([]),'unknown');
  for (const [a,b,want] of [
    ['no_needle','no_file','unknown'], ['pending','no_file','unknown'],
    ['unknown','applied','unknown'], ['drifted','pending','drifted'],
    ['applied','no_needle','partial'], ['applied','pending','partial'],
    ['no_pkg','na','no_pkg'], ['na','na','na'], ['applied','applied','applied']
  ]) {
    assert.equal(sample(1,a,b).status,want);
    assert.equal(sample(1,b,a).status,want);
  }
});

test('按截图复现 80 条记录，保留 49 个成功和全部 31 条明细', () => {
  const rows = [sample(62,'no_needle','no_file')];
  for(const [n, ...states] of [[3,'applied','no_needle'], [12,'no_needle'], [5,'no_pkg'], [10,'na'], [49,'applied']]) {
    for(let i=0;i<n;i++) rows.push(sample(100+rows.length,...states));
  }
  const data = stateFor(rows);
  assert.deepEqual(data.tally, {unknown:1,partial:3,no_needle:12,no_pkg:5,na:10,applied:49});
  assert.equal(data.total,80);
  assert.equal(data.waiting.length,31);
  assert.equal(data.attention,4);
  assert.equal(data.pending,0);
  const zh = JSON.parse(JSON.stringify(buildMobilePayload(data,false)));
  const item = zh.detailGroups.flat().find(row => row.title.startsWith('#62 ·'));
  assert.ok(item, 'entry #62 appears in the detail list');
  assert.match(item.title, /#62 · 未核实/);
  assert.match(item.subtitle, /target: 锚点未命中/);
  assert.match(item.subtitle, /文件缺失且其余目标未匹配/);
});

for (const count of [0, 1, 24, 31, 49, 50, 51, 80]) {
  test(`${count} 条明细在双语、折叠和确认视图均无截断`, () => {
    const state = stateFor(Array.from({length:80},(_,i)=>i<count ? sample(i+1,'applied','no_needle') : sample(i+1,'applied')));
    for(const en of [false,true]) for(const fold of [false,true]) for(const confirm of [false,true]) render(state,en,fold,confirm);
  });
}
