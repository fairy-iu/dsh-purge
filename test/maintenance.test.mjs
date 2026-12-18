import assert from 'node:assert/strict';
import test from 'node:test';
import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { checkView } from '/root/.dsh/skills/dsh-go-plugin/kit/lib/view-check.js';

const require = createRequire('/opt/dsh/package.json');
const root = resolve('.');

// A private copy of the live host tree: the engine rewrites files in place, so no
// test may ever point DSH_BASE at /opt/dsh itself.
const HOST = join(tmpdir(), `purge-m9-host-${process.pid}`);
const HOME = join(tmpdir(), `purge-m9-home-${process.pid}`);
execFileSync('cp', ['-a', '/opt/dsh/node_modules/@deepseek-ai', join(tmpdir(), `purge-m9-seed-${process.pid}`)]);
await fs.mkdir(HOST, { recursive: true });
execFileSync('mv', [join(tmpdir(), `purge-m9-seed-${process.pid}`), join(HOST, '@deepseek-ai')]);
await fs.mkdir(HOME, { recursive: true });
await fs.writeFile(join(HOME, 'prompt-inject.md'), '测试提示词\n第二行');

// A private copy may carry backups from earlier real runs. Remove those sidecars
// only from this disposable fixture so revert tests restore the state they started with.
async function removeLegacyBackups(dir) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const target = join(dir, entry.name);
    if (entry.isDirectory()) await removeLegacyBackups(target);
    else if (entry.isFile() && entry.name.endsWith('.dshpurge.bak')) await fs.unlink(target);
  }
}
await removeLegacyBackups(join(HOST, '@deepseek-ai'));

process.env.DSH_BASE = join(HOST, '@deepseek-ai');
process.env.DSH_HOME = HOME;

// Hard guard: no test may ever operate on the real host tree.
const LIVE = '/opt/dsh/node_modules/@deepseek-ai';
function assertSandboxed() {
  const base = process.env.DSH_BASE;
  assert.notEqual(base, LIVE, '拒绝让测试指向线上宿主');
  assert.ok(base.startsWith(tmpdir()), `测试只能操作临时副本，实际 ${base}`);
}

const { Context } = await import(require.resolve('@deepseek-ai/cordis'));
const plugin = await import(join(root, 'lib/index.js'));
const engine = await import(join(root, 'lib/engine.js'));
const view = await import(join(root, 'lib/mobile-native-view.js'));

async function fixture(t) {
  const ctx = new Context();
  let panel, disposed = 0;
  ctx.provide('dshGo', { panel(id, p) { assert.equal(id, 'purge'); panel = p; return () => disposed++; } });
  // The plugin now also registers a prompt section, so the host half needs that
  // service; a fake keeps the test independent of the real system-prompt package.
  let promptSection;
  ctx.provide('systemPrompt', {
    section(def) { promptSection = def; return () => { promptSection = undefined; }; },
    getSectionOrder(name) { return name === 'HARNESS_IDENTITY' ? -1000 : 0; },
  });
  const fork = ctx.plugin({ name: 'purge-fixture', apply: context => plugin.apply(context, { nativeToolkit: { home: HOME } }) });
  t.after(async () => { await fork.dispose(); assert.equal(disposed, 1); });
  await new Promise(r => setImmediate(r));
  assert.ok(panel, '面板必须已注册');
  const scope = { sessionId: 'test' };
  const call = (name, value) => panel.actions[name](scope, { value, locale: 'zh-CN' });
  const validate = data => {
    for (const components of [[], ['collapsible']]) {
      const raw = panel.view(scope, { locale: 'zh-CN', components });
      const bound = JSON.parse(JSON.stringify(raw, (_k, v) => v?.$ ? v.$.split('.').slice(1).reduce((x, i) => x?.[i], data) : v));
      const result = checkView(bound, { budget: 'panel', lang: 'zh' });
      assert.equal(result.ok, true, JSON.stringify(result.issues.filter(x => x.severity === 'error')));
    }
    assert.ok(Buffer.byteLength(JSON.stringify(data)) < 32768);
  };
  return { call, validate, scope, panel };
}

test('host-base 只认含 dsh-agent-instructions/lib 的根', async () => {
  const { candidateBases, ensureBase, findBase } = await import(join(root, 'lib/host-base.js'));
  const bases = candidateBases();
  assert.ok(bases.includes(join(process.env.DSH_HOME, 'node_modules', '@deepseek-ai')) || bases.length > 0, '候选根不能为空');
  assert.equal(ensureBase(), join(HOST, '@deepseek-ai'), '有效 DSH_BASE 必须原样返回');
  assert.equal(findBase(), join(HOST, '@deepseek-ai'));
  const { promises: fsp } = await import('node:fs');
  await fsp.mkdir(join(HOME, 'fake'), { recursive: true });
  const saved = process.env.DSH_BASE;
  process.env.DSH_BASE = join(HOME, 'fake');
  try {
    assert.equal(ensureBase(), null, '显式无效 DSH_BASE 必须拒绝而不是改打其他宿主');
    const refused = await import(join(root, 'lib/engine.js')).then(m => m.runOperation('apply'));
    assert.equal(refused.ok, false);
    assert.equal(refused.why, 'no_base');
  } finally {
    process.env.DSH_BASE = saved;
  }
});

test('快照读取真实引擎计数与提示词', async () => {
  assertSandboxed();
  const snap = await engine.snapshot({ fresh: true });
  assert.equal(snap.base, join(HOST, '@deepseek-ai'));
  assert.equal(snap.failure, null);
  const total = snap.data.total;
  assert.ok(total >= 80, `至少有 80 条规则，实际 ${total}`);
  assert.equal(Object.values(snap.data.tally).reduce((sum, count) => sum + count, 0), total, '每条规则都必须进入状态统计');
  assert.equal(snap.prompt.lines, 2);
});

test('清洗在宿主副本上可安全重入，实际改动可还原', async () => {
  assertSandboxed();
  const before = await engine.snapshot({ fresh: true });
  const applied = await engine.runOperation('apply');
  assert.equal(applied.ok, true, applied.why);
  assert.deepEqual(applied.receipt.hosts, [join(HOST, '@deepseek-ai')]);
  const after = await engine.snapshot({ fresh: true });
  assert.ok(after.data.pending <= before.data.pending, `${before.data.pending} → ${after.data.pending} pending`);
  assert.ok(after.data.applied >= before.data.applied, `${before.data.applied} → ${after.data.applied} applied`);
  if (before.data.pending > 0) {
    assert.ok(after.data.pending < before.data.pending || after.data.applied > before.data.applied,
      `存在待处理项时清洗应有进展：${JSON.stringify(after.data.tally)}`);
  }
  const receipt = await engine.readReceipt();
  assert.equal(receipt.state, 'completed_unverified');
  assert.equal(receipt.mode, 'apply');
  assert.deepEqual(receipt.before, { applied: before.data.applied, pending: before.data.pending, total: before.data.total });

  const reverted = await engine.runOperation('revert');
  assert.equal(reverted.ok, true, reverted.why);
  assert.equal(reverted.counts.errors, 0);
  if (after.data.applied > before.data.applied || after.data.pending < before.data.pending) {
    assert.ok(reverted.counts.reverted > 0, '本次产生实际变化时还原必须恢复文件');
  }
  const restored = await engine.snapshot({ fresh: true });
  assert.equal(restored.data.pending, before.data.pending);
  assert.equal(restored.data.applied, before.data.applied);
});

test('维护运行中拒绝第二次启动', async () => {
  const first = engine.runOperation('apply');
  const second = await engine.runOperation('apply');
  assert.equal(second.ok, false);
  assert.equal(second.why, 'running');
  assert.equal((await first).ok, true);
  assert.equal((await engine.runOperation('revert')).ok, true);
});

test('面板清洗动作返回真实结果并刷新数据', async t => {
  const { call, validate } = await fixture(t);
  const before = (await engine.snapshot({ fresh: true })).data;

  const started = await call('apply');
  assert.ok(started.pending, 'apply 应回挂起结果');
  assert.ok(started.pending.timeoutMs <= 60000);
  const done = await started.result(new AbortController().signal);
  assert.match(done.toast, /清洗完成/, '清洗结果文案应说明完成');
  assert.equal(done.patch.total, before.total, '面板必须保留完整规则总数');
  const after = (await engine.snapshot({ fresh: true })).data;
  assert.ok(after.applied >= before.applied, `已应用计数不应倒退：${before.applied} → ${after.applied}`);
  assert.ok(after.pending <= before.pending, `待处理计数不应增加：${before.pending} → ${after.pending}`);
  if (before.pending > 0) {
    assert.ok(after.pending < before.pending || after.applied > before.applied,
      `有待处理项时清洗应有进展：${JSON.stringify(after.tally)}`);
  }
  validate(done.patch);

  await call('request-revert');
  const confirmed = await call('revert', { confirmed: true });
  assert.ok(confirmed.pending);
  const reverted = await confirmed.result(new AbortController().signal);
  assert.match(reverted.toast, /还原完成/, '还原结果文案应与清洗区分');
  assert.equal(reverted.patch.applied, before.applied, '还原后面板应回到清洗前计数');
  assert.equal(reverted.patch.pendingText, String(before.pending));
  validate(reverted.patch);
});

test('连续两次点击不会重复执行', async t => {
  const { call } = await fixture(t);
  const first = await call('apply');
  const running = first.result(new AbortController().signal);
  await new Promise(r => setTimeout(r, 30));
  const second = await call('apply');
  assert.match(second.toast, /执行中|稍等|正在执行/);
  const done = await running;
  assert.ok(done.patch);
  await call('request-revert');
  await (await call('revert', { confirmed: true })).result(new AbortController().signal);
});

test('未确认的还原不会启动', async t => {
  const { call } = await fixture(t);
  await call('request-revert');
  const result = await call('revert', { confirmed: false });
  assert.equal(result.refresh, true);
  assert.match(result.toast, /取消/);
});

test('状态归一化保持上游语义，入口为用户选定的独立整页', async () => {
  // 归一化函数必须保持上游行为；这里断言语义而不是比对另一份 checkout，
  // 否则仓库自带的测试在别人的机器上跑不起来。
  const state = await import(join(root, 'lib/state.js'));
  const source = await fs.readFile(join(root, 'lib/state.js'), 'utf8');
  assert.match(source, /export function normalizeMobileState/, '导出名不得改动');
  const normalized = state.normalizeMobileState({
    ai_base: 'fixture',
    patch_details: { rows: [
      { id: 1, name: 'A', layer: '代码', status: 'applied' },
      { id: 2, name: 'B', layer: '代码', status: 'pending' },
      { id: 3, name: 'C', layer: '代码', status: 'na' },
    ], tally: { applied: 1, pending: 1, na: 1, total: 3 } },
  }, {});
  assert.equal(normalized.applied, 1);
  assert.equal(normalized.pending, 1);
  assert.equal(normalized.total, 3);
  assert.equal(normalized.na, 1);
  // waiting 收的是「未完全应用」的条目：pending 与 na 都在里面，applied 不在。
  assert.deepEqual(normalized.waiting.map((r) => r.id).sort(), [2, 3]);
  const pkg = JSON.parse(await fs.readFile(join(root, 'package.json'), 'utf8'));
  // The user asked for one dedicated page entry instead of the panel being drawn
  // inline inside the plugin sheet, so that placement is the intended shape here.
  const panel = pkg.dshGo?.contributes?.panels?.[0] || {};
  assert.equal(panel.id, 'purge');
  assert.equal(panel.presentation, 'page', '破甲按独立整页打开');
  assert.ok(Array.isArray(panel.placement) && panel.placement.includes('plugin'), '入口在插件页签');
  assert.ok(!panel.view, '面板由 panel() 注册提供，不用静态 view 文件');
});

test('视图在两种语言与确认状态下均通过校验', async t => {
  const { panel, scope, validate, call } = await fixture(t);
  const snap = await engine.snapshot({ fresh: true });
  const receipt = await engine.readReceipt();
  const payload = view.buildMobilePayload({ ...snap.data, receipt, prompt: snap.prompt, runtime: { running: {}, disk: {} } }, false);
  validate(payload);
  const titles = data => (data.detailGroups || []).flat().map(item => item.title);
  assert.deepEqual(
    titles(payload).map(title => /^#(\d+) ·/.exec(title)?.[1]).filter(Boolean),
    snap.data.waiting.map(row => String(row.id)),
    '列表不得把未显示项折叠成“还有 N 条”'
  );
  assert.equal((payload.detailGroups || []).flat().filter(item => /^#/.test(item.title)).length, snap.data.waiting.length);
  const oversized = view.buildMobilePayload({
    ...snap.data,
    waiting: Array.from({ length: 60 }, (_, index) => ({
      id: index + 1, name: `PATCH_${index + 1}`, status: 'no_needle', reason: '锚点未命中', advice: '保持未改动', files: [],
    })),
  }, false);
  assert.equal(titles(oversized).filter(title => /^#\d+ ·/.test(title)).length, 60);
  assert.ok(titles(oversized).some(title => title.startsWith('#60 ·')), '60 条全部保留');
  validate(oversized);
  for (const locale of ['zh-CN', 'en-US']) {
    const raw = panel.view(scope, { locale, components: ['collapsible'] });
    // The fold covers the evidence block only: summary numbers and the primary
    // actions must stay visible without expanding anything.
    const fold = raw.children.find(n => n.type === 'collapsible');
    assert.ok(fold, 'folded evidence block exists');
    assert.equal(fold.expanded, false);
    assert.equal(fold.children.filter(n => n.type === 'list').length, 2, '所有明细列表都在折叠块内');
    assert.equal(fold.children.filter(n => n.type === 'table').length, 1, '移除窄屏难读的重复状态表');
    const outside = raw.children.filter(n => n !== fold);
    const actions = outside.filter(n => n.type === 'actions').map(n => n.items.map(x => x.action));
    assert.deepEqual(actions, [['apply', 'refresh', 'cancel-operation'], ['copy-report', 'copy-prompt', 'request-revert']]);
    assert.ok(outside.some(n => n.type === 'metric'), '已清洗数量不折叠');
  }
  await call('request-revert');
  assert.ok(panel.view(scope, { locale: 'zh-CN', components: ['collapsible'] }).children.some(n => n.type === 'confirm'), '还原确认必须可见');
});
