// `<interruptible>` 标签与打断判定（批 1：纯逻辑，不接宿主行为）。
//
// 这层错了的后果分两类：
//   · 解析/判定错了 → 长任务被误打断，或本该打断的轮打不断（批 2 接线后才会显形）；
//   · 剥离错了 → `<interruptible value="false"/>` 原样发到群里，或者把代码示例改坏。
// 所以 T1–T4 钉语义，T3/T5/T6 钉「经 applyMemoryMarkers 出站必摘、代码块保留」，
// T7 钉真实传入形状的边界。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseInterruptibleTag, stripInterruptibleTags, decideInterrupt } from '../src/interrupt-policy.js';
import { createMarkerApplier } from '../src/apply-markers.js';

const HERE = dirname(fileURLToPath(import.meta.url));

/** 造一个最小 applier：纯文本/标签路径不会碰任何持久化依赖 */
function applier() {
  const calls = [];
  const memory = {
    add: (...a) => (calls.push(['memory.add', ...a]), true),
    supersede: (...a) => (calls.push(['memory.supersede', ...a]), { ok: true }),
    remove: () => (calls.push(['memory.remove']), 0),
    setPersonaOverride: (...a) => calls.push(['memory.setPersonaOverride', ...a]),
    clearChat: (...a) => calls.push(['memory.clearChat', ...a]),
  };
  const journal = { forget: () => 0, clearChat: (...a) => calls.push(['journal.clearChat', ...a]) };
  const self = { forget: () => 0 };
  const closing = { set: (...a) => (calls.push(['closing.set', ...a]), { ok: true }) };
  const mood = { set: (...a) => calls.push(['mood.set', ...a]) };
  const log = { debug: () => {}, info: () => {}, warn: () => {} };
  return { apply: createMarkerApplier({ memory, journal, self, closing, mood, log }), calls };
}

/* ------------------------------------------------------------------ *
 * T1 解析：写法、别名、大小写、默认 null
 * ------------------------------------------------------------------ */

test('T1 解析：自闭合与成对写法、布尔值全表', () => {
  assert.equal(parseInterruptibleTag('<interruptible value="false"/>'), false);
  assert.equal(parseInterruptibleTag("<interruptible value='false'/>"), false);
  assert.equal(parseInterruptibleTag('<interruptible value=false/>'), false);
  assert.equal(parseInterruptibleTag('<interruptible value="false"></interruptible>'), false);
  assert.equal(parseInterruptibleTag('<interruptible>false</interruptible>'), false);
  assert.equal(parseInterruptibleTag('<interruptible value="true"/>'), true);
  assert.equal(parseInterruptibleTag('<interruptible value="1"/>'), true);
  assert.equal(parseInterruptibleTag('<interruptible value="yes"/>'), true);
  assert.equal(parseInterruptibleTag('<interruptible value="0"/>'), false);
  assert.equal(parseInterruptibleTag('<interruptible value="no"/>'), false);
  assert.equal(parseInterruptibleTag('好的 <interruptible value="false"/> 继续'), false);
});

test('T1 解析：大小写混写、属性别名、裸布尔、空白', () => {
  assert.equal(parseInterruptibleTag('<INTERRUPTIBLE VALUE="FALSE"/>'), false);
  assert.equal(parseInterruptibleTag('<Interruptible Value="True"/>'), true);
  assert.equal(parseInterruptibleTag('<interruptible interruptible="false"/>'), false);
  assert.equal(parseInterruptibleTag('<interruptible allow="no"/>'), false);
  assert.equal(parseInterruptibleTag('<interruptible enabled="1"/>'), true);
  assert.equal(parseInterruptibleTag('<interruptible false/>'), false);
  assert.equal(parseInterruptibleTag('<interruptible true/>'), true);
  assert.equal(parseInterruptibleTag('<interruptible> YES </interruptible>'), true);
  assert.equal(parseInterruptibleTag('<interruptible   value = "false"  />'), false);
});

test('T1 解析：无标签与非法值返回 null', () => {
  assert.equal(parseInterruptibleTag('普通文本'), null);
  assert.equal(parseInterruptibleTag(''), null);
  assert.equal(parseInterruptibleTag(null), null);
  assert.equal(parseInterruptibleTag('<interruptible value="maybe"/>'), null);
  assert.equal(parseInterruptibleTag('<interruptible value=""/>'), null);
  assert.equal(parseInterruptibleTag('<interruptible></interruptible>'), null);
  assert.equal(parseInterruptibleTag('<interruptible/>'), null);
  assert.equal(parseInterruptibleTag('<interruptible>maybe</interruptible>'), null);
});

/* ------------------------------------------------------------------ *
 * T2 代码块、最后一个生效、未闭合
 * ------------------------------------------------------------------ */

test('T2 解析：围栏与行内代码里的标签不解析', () => {
  const fenced = '示例：\n```html\n<interruptible value="false"/>\n```\n照做就行';
  assert.equal(parseInterruptibleTag(fenced), null);
  assert.equal(parseInterruptibleTag('写法是 `<interruptible value="false"/>` 哦'), null);
  const outsideTrue = '<interruptible value="true"/>\n```\n<interruptible value="false"/>\n```';
  assert.equal(parseInterruptibleTag(outsideTrue), true, '代码块里的 false 不参与「最后一个生效」');
  const outsideFalse = '```\n<interruptible value="true"/>\n```\n<interruptible value="false"/>';
  assert.equal(parseInterruptibleTag(outsideFalse), false);
});

test('T2 解析：多个有效标签最后一个生效；非法标签不覆盖', () => {
  assert.equal(parseInterruptibleTag('<interruptible value="false"/><interruptible value="true"/>'), true);
  assert.equal(parseInterruptibleTag('<interruptible value="true"/><interruptible value="false"/>'), false);
  assert.equal(parseInterruptibleTag('<interruptible>false</interruptible>中间<interruptible>true</interruptible>'), true);
  assert.equal(parseInterruptibleTag('<interruptible value="false"/><interruptible value="maybe"/>'), false);
  assert.equal(parseInterruptibleTag('没有有效标签 <interruptible value="maybe"/>'), null);
});

test('T2 解析：未闭合标签忽略', () => {
  assert.equal(parseInterruptibleTag('<interruptible value="false"'), null);
  assert.equal(parseInterruptibleTag('<interruptible value="false"> 正文'), null);
  assert.equal(parseInterruptibleTag('<interruptible value="false">正文</interruptible'), null);
  assert.equal(parseInterruptibleTag('<interruptible value="true"/> 后面 <interruptible value="false"'), true);
});

/* ------------------------------------------------------------------ *
 * T3 剥离：删标签、不误伤、代码块保留、残片、空安全
 * ------------------------------------------------------------------ */

test('T3 剥离：删除标签后正文逐字保留（含经 applyMemoryMarkers 出站路径）', () => {
  assert.equal(stripInterruptibleTags('你好 <interruptible value="false"/>世界'), '你好 世界');
  assert.equal(stripInterruptibleTags('<interruptible value="false"></interruptible>正文'), '正文');
  assert.equal(stripInterruptibleTags('<interruptible>false</interruptible>正文'), '正文');
  assert.equal(stripInterruptibleTags('<INTERRUPTIBLE VALUE="FALSE"/>正文'), '正文');
  assert.equal(stripInterruptibleTags('  a\n<interruptible value="false"/>\nb  '), '  a\n\nb  ', '不 trim、不改换行结构');
  const { apply } = applier();
  assert.equal(apply('前面 <interruptible value="false"/> 后面', 'g1').text, '前面  后面');
  assert.equal(apply('<interruptible value="false"/>正文', 'g1').text, '正文');
});

test('T3 剥离：不误伤现有标签', () => {
  const keep = '<voice>嗯</voice><say>好</say><<skip>><<affinity: +2 好>><<image: a.png>>';
  assert.equal(stripInterruptibleTags(keep), keep);
  assert.equal(
    stripInterruptibleTags('<interruptible value="false"/>' + keep),
    keep,
    '只摘 interruptible，其它标签原样',
  );
});

test('T3 剥离：代码块里的标签原样保留', () => {
  const fenced = '```html\n<interruptible value="false"/>\n```';
  assert.equal(stripInterruptibleTags(fenced), fenced);
  const inline = '`<interruptible value="false"/>`';
  assert.equal(stripInterruptibleTags(inline), inline);
  assert.equal(
    stripInterruptibleTags('<interruptible value="true"/> 看 `' + '<interruptible value="false"/>' + '`'),
    ' 看 `<interruptible value="false"/>`',
    '代码块外的摘掉，行内代码里的保留',
  );
});

test('T3 剥离：未闭合残片清除且不吃后面正文；非法值完整标签也清', () => {
  assert.equal(stripInterruptibleTags('前面 <interruptible value="false" 后面正文'), '前面 后面正文');
  assert.equal(stripInterruptibleTags('前面 <interruptible'), '前面 ');
  assert.equal(stripInterruptibleTags('第一行 <interruptible value="false"\n第二行'), '第一行 \n第二行');
  assert.equal(stripInterruptibleTags('<interruptible value="maybe"/>后面'), '后面');
  assert.equal(stripInterruptibleTags('<interruptible value="false">正文</interruptible>'), '正文');
});

test('T3 剥离：空与非字符串输入安全', () => {
  assert.equal(stripInterruptibleTags(''), '');
  assert.equal(stripInterruptibleTags(null), '');
  assert.equal(stripInterruptibleTags(undefined), '');
  assert.equal(stripInterruptibleTags(123), '123');
});

/* ------------------------------------------------------------------ *
 * T4 判定矩阵
 * ------------------------------------------------------------------ */

const baseActive = () => ({
  stage: 'model',
  interruptible: true,
  superseded: false,
  kind: 'private',
  senderId: 'u1',
});

test('T4 判定：开关关、active 空、阶段门', () => {
  const allOk = { enabled: true, active: baseActive(), senderId: 'u1', bucket: 'owner', mode: 'must' };
  assert.deepEqual(decideInterrupt({ ...allOk, enabled: false }), { allow: false, reason: 'disabled' });
  assert.deepEqual(decideInterrupt({ ...allOk, active: null }), { allow: false, reason: 'no_active' });
  assert.deepEqual(decideInterrupt({ ...allOk, active: undefined }), { allow: false, reason: 'no_active' });
  assert.deepEqual(decideInterrupt({ ...allOk, active: 'model' }), { allow: false, reason: 'no_active' });
  for (const stage of ['preparing', 'review', 'sending', 'done', undefined, '']) {
    const active = { ...baseActive(), stage };
    assert.deepEqual(decideInterrupt({ ...allOk, active }), { allow: false, reason: 'stage' }, `stage=${stage}`);
  }
  assert.deepEqual(decideInterrupt({ ...allOk, active: baseActive() }), { allow: true, reason: 'allow' });
  assert.deepEqual(decideInterrupt({ active: baseActive(), senderId: 'x', bucket: 'member' }), { allow: true, reason: 'allow' }, 'enabled 缺省视为开');
});

test('T4 判定：interruptible=false 锁死、superseded 过期', () => {
  const base = { active: baseActive(), senderId: 'u1', bucket: 'owner', mode: 'must' };
  assert.deepEqual(
    decideInterrupt({ ...base, active: { ...baseActive(), interruptible: false } }),
    { allow: false, reason: 'locked' },
  );
  assert.deepEqual(
    decideInterrupt({ ...base, active: { ...baseActive(), stage: 'review', interruptible: false } }),
    { allow: false, reason: 'stage' },
    '阶段门先于锁门',
  );
  assert.deepEqual(
    decideInterrupt({ ...base, active: { ...baseActive(), superseded: true } }),
    { allow: false, reason: 'superseded' },
  );
  assert.deepEqual(
    decideInterrupt({ ...base, active: { ...baseActive(), interruptible: undefined } }),
    { allow: true, reason: 'allow' },
    '缺省视为可打断',
  );
  /** 标签 true 不能解锁宿主锁定轮：decideInterrupt 只认 final interruptible，不读标签 */
  assert.deepEqual(
    decideInterrupt({
      ...base,
      active: { ...baseActive(), interruptible: false, tag: '<interruptible value="true"/>' },
    }),
    { allow: false, reason: 'locked' },
  );
});

test('T4 判定：私聊三种 kind 与 isPrivate 一律放行', () => {
  for (const kind of ['private', 'c2c', 'dm', ' PRIVATE ']) {
    const active = { ...baseActive(), kind, senderId: 'someone-else' };
    assert.deepEqual(
      decideInterrupt({ active, senderId: 'stranger', bucket: 'member' }),
      { allow: true, reason: 'allow' },
      `kind=${kind}`,
    );
  }
  const flagged = { ...baseActive(), kind: 'group', isPrivate: true, senderId: 'someone-else' };
  assert.deepEqual(
    decideInterrupt({ active: flagged, senderId: 'stranger', bucket: 'member' }),
    { allow: true, reason: 'allow' },
  );
});

test('T4 判定：群聊权限门（主人 / 本轮触发者 / must）', () => {
  const group = (extra = {}) => ({ ...baseActive(), kind: 'group', senderId: 'u1', ...extra });
  assert.deepEqual(
    decideInterrupt({ active: group({ senderId: 'u2' }), senderId: 'u9', bucket: 'owner', mode: 'smart' }),
    { allow: true, reason: 'allow' },
    '主人放行',
  );
  assert.deepEqual(
    decideInterrupt({ active: group({ senderId: 'u2' }), senderId: 'u2', bucket: 'member', mode: 'smart' }),
    { allow: true, reason: 'allow' },
    '本轮触发者本人放行',
  );
  assert.deepEqual(
    decideInterrupt({ active: group({ senderId: 'u2' }), senderId: 'u2', bucket: 'member', mode: 'must' }),
    { allow: true, reason: 'allow' },
    'must 放行',
  );
  assert.deepEqual(
    decideInterrupt({ active: group({ senderId: 'u2' }), senderId: 'u9', bucket: 'admin', mode: 'must' }),
    { allow: true, reason: 'allow' },
  );
  assert.deepEqual(
    decideInterrupt({ active: group({ senderId: 'u2' }), senderId: 'u9', bucket: 'admin', mode: 'smart' }),
    { allow: false, reason: 'permission' },
    'admin 不等于 owner，不放行',
  );
  assert.deepEqual(
    decideInterrupt({ active: group({ senderId: 'u2' }), senderId: 'u9', bucket: 'member', mode: '' }),
    { allow: false, reason: 'permission' },
  );
  assert.deepEqual(
    decideInterrupt({ active: group({ senderId: ' u2 ' }), senderId: 'u2', bucket: 'member' }),
    { allow: true, reason: 'allow' },
    '比较前 trim',
  );
});

/* ------------------------------------------------------------------ *
 * T7 真实传入形状的边界
 * ------------------------------------------------------------------ */

test('T7 判定：kind 缺省按群聊、空 senderId 不得误匹配', () => {
  const noKind = { stage: 'model', interruptible: true, superseded: false };
  assert.deepEqual(
    decideInterrupt({ active: noKind, senderId: '', bucket: 'member' }),
    { allow: false, reason: 'permission' },
    '没 kind 按群聊，不放行',
  );
  assert.deepEqual(
    decideInterrupt({ active: { ...noKind, senderId: '' }, senderId: '', bucket: '' }),
    { allow: false, reason: 'permission' },
    '双方都空不算相等',
  );
  assert.deepEqual(
    decideInterrupt({ active: { ...noKind, senderId: '' }, senderId: 'u1', bucket: '' }),
    { allow: false, reason: 'permission' },
  );
  assert.deepEqual(
    decideInterrupt({ active: { ...noKind, senderId: 'u1' }, senderId: '', bucket: '' }),
    { allow: false, reason: 'permission' },
  );
  assert.deepEqual(
    decideInterrupt({ active: { ...noKind, senderId: '  ' }, senderId: '  ', bucket: 'member' }),
    { allow: false, reason: 'permission' },
    'trim 后都空也不相等',
  );
  assert.deepEqual(
    decideInterrupt({ active: { ...noKind, senderId: 'u1' }, senderId: 'u1', bucket: 'member' }),
    { allow: true, reason: 'allow' },
  );
  assert.deepEqual(decideInterrupt({ active: noKind, bucket: 'owner' }), { allow: true, reason: 'allow' });
});

/* ------------------------------------------------------------------ *
 * T5 源码守卫：apply-markers.ts 的接线不能被绕开
 * ------------------------------------------------------------------ */

/** 只删整行注释与块注释：apply-markers.ts 的注释都是独立行写法 */
function stripComments(src) {
  return String(src ?? '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

/** 检查 apply-markers 源码是否真的接了剥离（同口径用于真实源码与改坏的假片段） */
function markerWiring(src) {
  const code = stripComments(src);
  const importOk = /import\s*\{[^}]*\bstripInterruptibleTags\b[^}]*\}\s*from\s*['"]\.\/interrupt-policy\.js['"]/.test(code);
  const begin = code.indexOf('return function applyMemoryMarkers');
  const end = begin < 0 ? -1 : code.indexOf('\n  };', begin);
  const seg = begin >= 0 && end > begin ? code.slice(begin, end) : '';
  return { importOk, seg, segOk: seg.includes('stripInterruptibleTags(') };
}

test('T5 源码切片：applyMemoryMarkers 含 stripInterruptibleTags 调用且 import 自 interrupt-policy', () => {
  const raw = readFileSync(join(HERE, '..', 'ts-src', 'apply-markers.ts'), 'utf8');
  const w = markerWiring(raw);
  assert.equal(w.importOk, true, 'import 必须来自 ./interrupt-policy.js');
  assert.ok(w.seg.length > 1000, '应切到 applyMemoryMarkers 函数段');
  assert.equal(w.segOk, true, 'applyMemoryMarkers 段必须含 stripInterruptibleTags(');
  assert.equal(w.seg.includes('stripUnknown'), true, '切片应覆盖到原有标记逻辑');
  assert.ok(w.seg.indexOf('stripInterruptibleTags(') < w.seg.indexOf('markerRe('), '剥离应在标记处理之前');

  /** 反向对照：删掉那一行的假片段必须判 false */
  const fake = raw.replace(
    'let out = stripInterruptibleTags(String(text ?? \'\'));',
    "let out = String(text ?? '');",
  );
  assert.notEqual(fake, raw, '反向对照的替换必须命中');
  assert.equal(markerWiring(fake).segOk, false, '删掉调用后不应再判 true');
});

/* ------------------------------------------------------------------ *
 * T6 行为回归：经 applyMemoryMarkers 的主回复 / qq_send 路径
 * ------------------------------------------------------------------ */

test('T6 行为回归：applyMemoryMarkers 摘标签、与其它标记共存互不影响', () => {
  const { apply } = applier();
  const a = apply('前面 <interruptible value="false"/> 后面', 'g1');
  assert.equal(a.text, '前面  后面');
  assert.equal(a.text.includes('interruptible'), false, '出站文本绝不能残留标签');
  assert.equal(a.touched, '');
  assert.deepEqual(a.rejected, []);

  const b = apply('好的<interruptible value="false"/><<say: 好>>', 'g1');
  assert.equal(b.text, '好的<<say: 好>>', '下游标记照常放行给 outbound-actions');

  const c = apply('<voice>嗯</voice><interruptible value="true"/>', 'g1');
  assert.equal(c.text, '<voice>嗯</voice>');

  const d = apply('看 `<interruptible value="false"/>` 示例', 'g1');
  assert.equal(d.text, '看 `<interruptible value="false"/>` 示例', '代码块里的示例原样保留');
});
