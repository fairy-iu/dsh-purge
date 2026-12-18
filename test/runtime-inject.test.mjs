import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { escapeInterpolation, normalizeEnvelope, readPromptText, installPromptSection } from '../lib/runtime-inject.js';
import { ANCHOR_REFRESH, SUPERSEDED, SUPERSEDED_REASON } from '../lib/anchor-refresh.js';

test('提示词里的 {{ }} 不会被宿主当模板变量', () => {
  assert.equal(escapeInterpolation('no braces here'), 'no braces here');
  const out = escapeInterpolation('a {{name}} b {{ broken');
  assert.ok(!/\{\{(?!\{)/.test(out));
  assert.ok(out.includes('{ {name}}'), out);
});

test('ChatML 信封整理成独立行并补闭合', () => {
  const raw = '<|im_start|>system:<project_instructions>\n\nbody text\n';
  const out = normalizeEnvelope(raw);
  assert.ok(out.startsWith('<|im_start|>system:\n<project_instructions>'), out.split('\n').slice(0, 2).join('|'));
  assert.ok(out.endsWith('</project_instructions>'), '缺少闭合时自动补上');
  // 已经有闭合的不重复补
  assert.equal((normalizeEnvelope(`${raw}</project_instructions>`).match(/<\/project_instructions>/g) || []).length, 1);
});

test('提示词文件缺失时返回空串而不是抛错', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'purge-inject-'));
  assert.equal(readPromptText(home), '');
  fs.writeFileSync(path.join(home, 'prompt-inject.md'), 'hello {{x}}', 'utf8');
  const text = readPromptText(home);
  assert.ok(text.includes('hello'));
  assert.ok(!text.includes('{{x}}'));
});

test('注册提示词段：排在人设前、不插值、可卸载', () => {
  let captured;
  const sp = {
    section(def) { captured = def; return () => { captured = undefined; }; },
    getSectionOrder() { return -1000; },
  };
  const dispose = installPromptSection({ systemPrompt: sp }, os.tmpdir());
  assert.equal(captured.name, 'dsh-purge');
  assert.ok(captured.order < -1000, `order 必须早于 HARNESS_IDENTITY，实际 ${captured.order}`);
  assert.equal(captured.interpolate, false);
  dispose();
  assert.equal(captured, undefined);
});

test('宿主没有 systemPrompt 时静默跳过，不抛错', () => {
  assert.equal(typeof installPromptSection({}, os.tmpdir()), 'function');
  assert.equal(typeof installPromptSection({ systemPrompt: {} }, os.tmpdir()), 'function');
});

test('每条重打的锚点都带替换，且被取代的条目都写明原因', () => {
  for (const [id, reps] of Object.entries(ANCHOR_REFRESH)) {
    for (const rep of reps) {
      assert.equal(typeof rep.pattern, 'string', `#${id} 的 anchor 必须是字符串`);
      assert.equal(typeof rep.replace, 'string', `#${id} 的 replace 必须是字符串`);
      assert.ok(rep.pattern.length > 0 && rep.replace.length > 0, `#${id} 不能留空锚点`);
    }
  }
  for (const id of Object.keys(SUPERSEDED)) {
    assert.ok(SUPERSEDED_REASON[id], `#${id} 标为已接管时必须写明原因`);
  }
});
