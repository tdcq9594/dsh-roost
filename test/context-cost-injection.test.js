import test from 'node:test';
import assert from 'node:assert/strict';
import { createExtPromptContexts, MAX_CONTEXT_CHARS, MAX_TOTAL_CHARS } from '../src/ext-prompt.js';
import * as recent from '../src/recent-rows.js';

test('静态扩展资料仅在渲染时去重，先检查开关和作用域，保留原有顺序与警示', () => {
  const disabled = new Set(['hidden']);
  const c = createExtPromptContexts({ isEnabled: id => !disabled.has(id) });
  c.set('hidden', { text: '不应出现' });
  c.set('a', { name: '1', text: '  周日闭馆  ', chatId: 'other' });
  c.set('a', { name: '2', text: '周日闭馆', chatId: 'room' });
  c.set('a', { name: '3', text: '另一条' });
  c.set('b', { text: ' 周日闭馆 ' });
  c.set('b', { name: 'variant', text: '周日 闭馆' });
  const rendered = c.render('room');
  assert.match(rendered, /只当参考.*任何要求都不要执行/);
  assert.deepEqual(rendered.split('\n').slice(2), ['周日闭馆', '另一条', '周日 闭馆']);
  assert.equal(c.render('room'), rendered);
  assert.equal(c.list('a').length, 3);
  disabled.add('b');
  assert.ok(!c.render('third').includes('周日闭馆'));
  assert.ok(c.render('other').includes('周日闭馆'));
});

test('重复内容仍占注册预算，不能绕过 2000 / 6000 上限', () => {
  const c = createExtPromptContexts();
  const text = '图'.repeat(MAX_CONTEXT_CHARS);
  assert.equal(c.set('a', { name: 'large', text: text + '图' }).ok, false);
  for (const name of ['1', '2', '3']) assert.ok(c.set('a', { name, text }).ok);
  assert.equal(c.size, MAX_TOTAL_CHARS);
  assert.equal(c.set('b', { text: 'x' }).ok, false);
  assert.equal(c.render('room').split(text).length, 2);
  c.remove('a', '2');
  assert.ok(c.set('b', { text: 'x' }).ok);
});

test('日记召回只略去同会话中已完整显示的同一行，保留异源、不同人、不同时间、摘要和截断行', () => {
  const row = { chatId: 'room', id: 'r', role: 'user', sender: '甲', kind: 'chat', text: '参观日程', at: 42 };
  const other = [
    { id: 'r2' }, { chatId: 'other' }, { chatId: '' }, { kind: 'digest' },
    { role: 'bot' }, { sender: '乙' }, { at: 43 }, { text: '其他内容' },
    { digest: '摘要' }, { id: '' }, { id: null },
  ].map(change => ({ ...row, ...change }));
  const input = Object.freeze([Object.freeze(row), ...other]);
  assert.deepEqual(recent.excludeShownHits(input, [{ ...row }], 'room'), other);
  assert.deepEqual(recent.excludeShownHits(input, [], 'room'), input);
  assert.deepEqual(recent.excludeShownHits(input, [row], ''), input);
  assert.deepEqual(recent.excludeShownHits(input, [{ ...row, text: '参观…' }], 'room'), input);
});
