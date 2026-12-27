/**
 * 062 · U02 思考强度补齐 7 档（off/minimal/low/medium/high/xhigh/max）
 *
 * 守四件事：
 *   1. 7 档常量与归一函数（英文大小写不敏感、中文别名、未知原样）；
 *   2. `pickReasoningEffort` 在套模型那一刻做归一（命令层仍原样透传）；
 *   3. 人格 frontmatter 白名单认 7 档（未知仍拒）；
 *   4. 面板与 `/effort` 提示写全 7 档，且命令层不做映射。
 *
 * 跑法：node --test test/effort-tiers.test.js
 */
import { readClientSource } from './client-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { pickReasoningEffort } from '../src/model-pick.js';
import { normalizeModelSpec } from '../src/ext-persona.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

/** 剥掉块注释与行注释（保留换行与字符串），跳过字符串与转义 */
function stripComments(src) {
  let out = '';
  let i = 0;
  let state = 'code';
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line'; out += '  '; i += 2; continue; }
      if (ch === '/' && next === '*') { state = 'block'; out += '  '; i += 2; continue; }
      if (ch === "'") { state = 'single'; out += ch; i++; continue; }
      if (ch === '"') { state = 'double'; out += ch; i++; continue; }
      if (ch === '`') { state = 'template'; out += ch; i++; continue; }
      out += ch; i++; continue;
    }
    if (state === 'line') {
      out += ch === '\n' ? '\n' : ' ';
      if (ch === '\n') state = 'code';
      i++; continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; out += '  '; i += 2; continue; }
      out += ch === '\n' ? '\n' : ' ';
      i++; continue;
    }
    if (ch === '\\') { out += ch + (next ?? ''); i += 2; continue; }
    if (state === 'single' && ch === "'") state = 'code';
    else if (state === 'double' && ch === '"') state = 'code';
    else if (state === 'template' && ch === '`') state = 'code';
    out += ch; i++;
  }
  return out;
}

test('T1：EFFORT_TIERS 恰为 7 档（顺序固定、全小写）', async () => {
  const { EFFORT_TIERS } = await import('../src/model-pick.js');
  assert.equal(Array.isArray(EFFORT_TIERS), true);
  assert.deepEqual([...EFFORT_TIERS], ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(EFFORT_TIERS.length, 7);
  for (const t of EFFORT_TIERS) assert.equal(t, t.toLowerCase());
});

test('T2：normalizeEffort 英文大小写不敏感、中文别名、空与未知原样', async () => {
  const { normalizeEffort } = await import('../src/model-pick.js');
  assert.equal(normalizeEffort('high'), 'high');
  assert.equal(normalizeEffort(' HIGH '), 'high');
  assert.equal(normalizeEffort('关'), 'off');
  assert.equal(normalizeEffort('最低'), 'minimal');
  assert.equal(normalizeEffort('低'), 'low');
  assert.equal(normalizeEffort('中'), 'medium');
  assert.equal(normalizeEffort('高'), 'high');
  assert.equal(normalizeEffort('很高'), 'xhigh');
  assert.equal(normalizeEffort('最高'), 'max');
  assert.equal(normalizeEffort(''), '');
  assert.equal(normalizeEffort(null), '');
  assert.equal(normalizeEffort(undefined), '');
  assert.equal(normalizeEffort('turbo'), 'turbo');
});

test('T3：pickReasoningEffort 中文别名生效（adapter 支持就传、不支持不传）', async () => {
  const resolveModelInfo = async () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } });
  assert.equal(
    await pickReasoningEffort({ provider: 'p', model: 'm', reasoningEffort: '高' }, resolveModelInfo),
    'high',
  );
  assert.equal(
    await pickReasoningEffort({ provider: 'p', model: 'm', reasoningEffort: '中' }, resolveModelInfo),
    '',
  );
});

test('T4：未知行为不回退（adapter 未公布保持原值；无 resolveModelInfo 归一后返回）', async () => {
  const emptyEfforts = async () => ({ reasoning: { efforts: [] } });
  assert.equal(
    await pickReasoningEffort({ provider: 'p', model: 'm', reasoningEffort: 'turbo' }, emptyEfforts),
    'turbo',
  );
  assert.equal(
    await pickReasoningEffort({ provider: 'p', model: 'm', reasoningEffort: '低' }, undefined),
    'low',
  );
});

test('T5：normalizeModelSpec 认 7 档、未知仍拒、大写归一', () => {
  for (const t of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    assert.deepEqual(normalizeModelSpec({ reasoningEffort: t }), { reasoningEffort: t });
  }
  assert.deepEqual(normalizeModelSpec({ reasoningEffort: 'off' }), { reasoningEffort: 'off' });
  assert.deepEqual(normalizeModelSpec({ reasoningEffort: 'xhigh' }), { reasoningEffort: 'xhigh' });
  assert.deepEqual(normalizeModelSpec({ reasoningEffort: 'medium' }), { reasoningEffort: 'medium' });
  assert.deepEqual(normalizeModelSpec({ reasoningEffort: 'HIGH' }), { reasoningEffort: 'high' });
  assert.equal(normalizeModelSpec({ reasoningEffort: 'turbo' }), null);
});

test('T6：面板源码 7 档 + 说明文本写全（剥注释后切片）', () => {
  const src = stripComments(readClientSource('client-src/client.ts'));
  const start = src.indexOf('const efforts = [');
  assert.ok(start >= 0, '找不到 const efforts = [');
  const end = src.indexOf(']', start);
  assert.ok(end > start, '找不到 efforts 数组的右括号');
  const block = src.slice(start, end + 1);
  const values = [...block.matchAll(/\{\s*value:\s*'([^']*)'/g)].map((m) => m[1]);
  assert.deepEqual(values, ['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.ok(block.includes("label: '不指定'"), '缺「不指定」项');
  for (const label of ['关', '最低', '低', '中', '高', '很高', '最高']) {
    assert.ok(block.includes(`label: '${label}'`), `缺中文标签：${label}`);
  }
  const descIdx = src.indexOf('effort 是全局思考强度');
  assert.ok(descIdx >= 0, '找不到模型页说明文本');
  const desc = src.slice(descIdx, src.indexOf('\n', descIdx));
  assert.ok(desc.includes('xhigh'), '说明文本缺 xhigh');
  assert.ok(desc.includes('off / minimal / low / medium / high / xhigh / max'), '说明文本档位列表不完整');
});

test('T7：/effort 提示写全 7 档；命令层仍原样透传、不做映射', () => {
  const src = stripComments(read('ts-src/chat-commands.ts'));
  const start = src.indexOf('async function cmdEffort');
  assert.ok(start >= 0, '找不到 cmdEffort');
  const next = src.indexOf('async function', start + 10);
  const block = src.slice(start, next > start ? next : undefined);
  assert.ok(block.includes('xhigh'), 'cmdEffort 提示缺 xhigh');
  assert.ok(block.includes('最高'), 'cmdEffort 提示缺「最高」');
  assert.ok(block.includes('off|minimal|low|medium|high|xhigh|max'), 'cmdEffort 提示缺英文档位列表');
  assert.ok(block.includes('api.setEffort(chatId, arg)'), '命令层必须原样透传 api.setEffort(chatId, arg)');
  assert.equal(/normalizeEffort|effortMap/.test(block), false, '命令层不许做中文别名映射');
});
