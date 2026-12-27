/**
 * U40 批 A · 人格现场教学单测（纯函数 + 编排 + 工具/宿主/配置/客户端切片）。
 */
import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createPersonaSupplementStore } from '../src/persona-supplement.js';
import {
  createPersonaTeach,
  TEACH_PROMPT,
  TEACH_REMINDER,
  parseExtraction,
  checkEvidence,
  buildExtractionUserContent,
  resolveTurnSource,
  resolveVerifiedBotQuote,
  isConfirmText,
  isEligibleBucket,
  isSupportedTeachKind,
} from '../src/persona-teach.js';
import { buildToolDefs } from '../src/tools.js';
import { DEFAULTS, normalizePersonaTeach } from '../src/config.js';

const reply = (obj) => JSON.stringify(obj);

function mkRig(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-teach-'));
  let nowMs = opts.start ?? 1_700_000_000_000;
  const store = createPersonaSupplementStore({ dataDir: dir, now: () => nowMs });
  const senderId = opts.senderId ?? 'u1';
  const source = opts.source ?? '以后别用好的呢，改成嗯';
  const state = {
    bucket: opts.bucket ?? 'owner',
    kind: opts.kind ?? 'group',
    chatId: opts.chatId ?? 'g1',
    senderId,
    messages: opts.messages ?? [{ id: 'm1', senderId, text: source }],
    personaId: opts.personaId ?? 'default',
    override: opts.override ?? '',
    replyTo: opts.replyTo ?? '',
  };
  const calls = [];
  const auditLog = [];
  let llmText = opts.llmText ?? reply({
    action: 'append',
    scope: 'persona',
    evidence: source,
    content: '不要用「好的呢」，改成「嗯」',
  });
  let streamImpl = null;
  const llm = {
    stream(args) {
      calls.push(args);
      const text = typeof llmText === 'function' ? llmText(args) : llmText;
      if (streamImpl) return streamImpl(args, text);
      return (async function* gen() {
        for (const piece of String(text).match(/[\s\S]{1,24}/g) || []) {
          yield { type: 'text-delta', text: piece };
        }
        yield { type: 'finish', reason: { kind: 'ok' } };
      })();
    },
  };
  const teach = createPersonaTeach({
    store,
    now: () => nowMs,
    getLlm: () => (opts.noLlm ? null : llm),
    getModelSel: () => (opts.sel === undefined ? { provider: 'p', model: 'm' } : opts.sel),
    getConfig: () => ({ persona: { teach: opts.teach ?? { enabled: true, confirmDestructive: true } } }),
    isMasterOff: () => opts.masterOff === true,
    audit: (e) => auditLog.push(e),
    /** 模拟 host：每轮现读快照（新对象），不是可变引用 */
    contextOf: () => ({ ...state, messages: state.messages.map((m) => ({ ...m })) }),
    ledgerOf: () => opts.ledger ?? null,
  });
  return {
    dir, store, teach, state, calls, auditLog,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
    advance: (ms) => { nowMs += ms; },
    setLlmText: (v) => { llmText = v; },
    setStream: (fn) => { streamImpl = fn; },
  };
}

const parseInputOf = (call) => JSON.parse(call.messages[0].content[0].text);

/* ---------------- 纯函数 ---------------- */

test('提示词：包含 evidence 逐字取自 source、verifiedBotQuote 不授权、scope 默认 persona', () => {
  assert.match(TEACH_PROMPT, /evidence 只能逐字取自 source/);
  assert.match(TEACH_PROMPT, /verifiedBotQuote 自身不授权写入/);
  assert.match(TEACH_PROMPT, /scope 默认 persona/);
  assert.match(TEACH_PROMPT, /group/);
  assert.match(TEACH_PROMPT, /append \/ edit \/ remove \/ replace \/ clear \/ skip/);
});

test('parseExtraction：去掉 ``` 围栏并解析合法 JSON；缺省 scope 归 persona', () => {
  const raw = '```json\n' + reply({ action: 'append', evidence: '原话', content: '规则' }) + '\n```';
  const r = parseExtraction(raw);
  assert.equal(r.ok, true);
  assert.equal(r.action, 'append');
  assert.equal(r.scope, 'persona');
  assert.equal(r.content, '规则');
  const r2 = parseExtraction(reply({ action: 'clear', scope: 'group', evidence: 'x' }));
  assert.equal(r2.ok, true);
  assert.equal(r2.scope, 'group');
});

test('parseExtraction：非 JSON / 缺 action / 非法 action / 非法 scope 均拒', () => {
  for (const bad of [
    '不是 JSON',
    reply({ evidence: 'x' }),
    reply({ action: 'write', evidence: 'x' }),
    reply({ action: 'append', scope: 'global', evidence: 'x' }),
    reply({ action: 'append', scope: 123, evidence: 'x' }),
    reply([]),
    '',
  ]) {
    const r = parseExtraction(bad);
    assert.equal(r.ok, false, bad);
    assert.match(r.message, /未能识别这条教学/);
  }
});

test('checkEvidence：逐字子串通过（含标点）；改写/改空白/空/纯标点/超长/来自 quote 均拒', () => {
  const src = '以后别用「好的呢」，改成「嗯」';
  assert.equal(checkEvidence('以后别用「好的呢」，改成「嗯」', src).ok, true);
  assert.equal(checkEvidence('别用「好的呢」', src).ok, true);
  assert.equal(checkEvidence('以后别用「好的呢」， 改成「嗯」', src).ok, false, '改空白拒');
  assert.equal(checkEvidence('以后不要用好的呢改成嗯', src).ok, false, '改写拒');
  assert.equal(checkEvidence('', src).ok, false);
  assert.equal(checkEvidence('   ', src).ok, false);
  assert.equal(checkEvidence('「」，。', src).ok, false);
  assert.equal(checkEvidence('字'.repeat(201), src).ok, false);
  assert.equal(checkEvidence('别用好的呢', '以后别用「好的呢」').ok, false, '引用文本不在 source 中');
  assert.equal(checkEvidence(null, src).ok, false);
});

test('buildExtractionUserContent：可选 verifiedBotQuote 与已有补全', () => {
  const a = JSON.parse(buildExtractionUserContent({ source: 's', supplement: 'p', groupSupplement: 'g' }));
  assert.deepEqual(a, { source: 's', persona: 'p', group: 'g' });
  const b = JSON.parse(buildExtractionUserContent({ source: 's', verifiedBotQuote: 'q', supplement: '', groupSupplement: '' }));
  assert.equal(b.verifiedBotQuote, 'q');
});

test('resolveTurnSource：只取当前授权发言者本人消息，混入他人消息不进入 source', () => {
  const r = resolveTurnSource({
    senderId: 'u1',
    messages: [
      { id: '1', senderId: 'u1', text: '第一句' },
      { id: '2', senderId: 'u2', text: '别人的秘密' },
      { id: '3', senderId: 'u1', text: '以后简短点' },
    ],
  });
  assert.equal(r.ok, true);
  assert.equal(r.source, '第一句\n以后简短点');
  assert.doesNotMatch(r.source, /别人的秘密/);
  assert.equal(resolveTurnSource({ senderId: 'u1', messages: [{ id: '1', senderId: 'u2', text: 'x' }] }).ok, false);
  assert.equal(resolveTurnSource({ senderId: '', messages: [] }).ok, false);
});

test('resolveVerifiedBotQuote：仅账本同会话 plugin=host 且 10 分钟内才返回', () => {
  const now = 1_700_000_000_000;
  const mk = (row, found = true) => ({
    historyAround: () => ({ found, rows: row ? [row] : [] }),
  });
  const hostRow = { msg_id: 'r1', plugin: 'host', at: now - 60_000, content: '好的呢~' };
  assert.equal(resolveVerifiedBotQuote({ ledger: mk(hostRow), chatId: 'g1', replyTo: 'r1', now }), '好的呢~');
  assert.equal(resolveVerifiedBotQuote({
    ledger: mk({ ...hostRow, plugin: 'ai-chat' }), chatId: 'g1', replyTo: 'r1', now,
  }), null);
  assert.equal(resolveVerifiedBotQuote({
    ledger: mk({ ...hostRow, plugin: '' }), chatId: 'g1', replyTo: 'r1', now,
  }), null);
  assert.equal(resolveVerifiedBotQuote({
    ledger: mk({ ...hostRow, at: now - 11 * 60 * 1000 }), chatId: 'g1', replyTo: 'r1', now,
  }), null, '过期不传');
  assert.equal(resolveVerifiedBotQuote({ ledger: mk(hostRow), chatId: 'g1', replyTo: '', now }), null);
  assert.equal(resolveVerifiedBotQuote({ ledger: mk(hostRow, false), chatId: 'g1', replyTo: 'r1', now }), null);
  assert.equal(resolveVerifiedBotQuote({ ledger: null, chatId: 'g1', replyTo: 'r1', now }), null);
  assert.equal(resolveVerifiedBotQuote({
    ledger: { historyAround: () => { throw new Error('db down'); } }, chatId: 'g1', replyTo: 'r1', now,
  }), null);
});

test('isConfirmText / 权限与 kind 纯函数', () => {
  for (const yes of ['确认', '确认。', '确定！', '好的', 'OK', ' yes ']) assert.equal(isConfirmText(yes), true, yes);
  for (const no of ['确认一下，把别的也删了', '好，改成别的', '', '不确认']) assert.equal(isConfirmText(no), false, no);
  assert.equal(isEligibleBucket('owner'), true);
  assert.equal(isEligibleBucket('admin'), true);
  assert.equal(isEligibleBucket('manager'), false);
  assert.equal(isEligibleBucket('member'), false);
  assert.equal(isSupportedTeachKind('group'), true);
  assert.equal(isSupportedTeachKind('c2c'), true);
  assert.equal(isSupportedTeachKind('dm'), true);
  assert.equal(isSupportedTeachKind('guild'), false);
});

/* ---------------- 编排：权限 / 开关 / 来源 ---------------- */

test('权限矩阵：owner / admin / ownerAlias 提升通过，manager/helper/member/unknown 拒绝且不调抽取', async (t) => {
  for (const bucket of ['owner', 'admin']) {
    const r = mkRig({ bucket });
    t.after(r.cleanup);
    const res = await r.teach.execute({ action: 'teach' });
    assert.equal(res.ok, true, bucket);
    assert.equal(r.calls.length, 1);
  }
  /** ownerAliases 提升后 host 传进来的 bucket 就是 owner（senderId 可任意） */
  {
    const r = mkRig({ bucket: 'owner', senderId: 'alias-openid-xyz' });
    t.after(r.cleanup);
    const res = await r.teach.execute({ action: 'teach' });
    assert.equal(res.ok, true);
    assert.equal(r.calls.length, 1);
  }
  for (const bucket of ['manager', 'helper', 'member', 'unknown']) {
    const r = mkRig({ bucket });
    t.after(r.cleanup);
    const res = await r.teach.execute({ action: 'teach' });
    assert.equal(res.ok, false, bucket);
    assert.match(res.message, /教学只接受主人或管理员/);
    assert.equal(r.calls.length, 0, `${bucket} 不得调抽取`);
  }
});

test('开关：persona.teach.enabled=false / masterOff 均拒绝且不调模型（get/undo 同门）', async (t) => {
  for (const opts of [
    { teach: { enabled: false, confirmDestructive: true } },
    { masterOff: true },
  ]) {
    for (const action of ['teach', 'get', 'undo']) {
      const r = mkRig(opts);
      t.after(r.cleanup);
      const res = await r.teach.execute({ action });
      assert.equal(res.ok, false, `${action} ${JSON.stringify(opts)}`);
      assert.match(res.message, /当前已关闭/);
      assert.equal(r.calls.length, 0);
    }
  }
});

test('来源：同轮多人合批只取授权者本人消息；模型多余参数不生效', async (t) => {
  const r = mkRig({
    senderId: 'u1',
    source: '以后都简短点',
    messages: [
      { id: '1', senderId: 'u1', text: '第一句' },
      { id: '2', senderId: 'u2', text: '别人的秘密' },
      { id: '3', senderId: 'u1', text: '以后都简短点' },
    ],
  });
  t.after(r.cleanup);
  r.setLlmText(reply({ action: 'append', scope: 'persona', evidence: '以后都简短点', content: '说话简短' }));
  const res = await r.teach.execute({
    action: 'teach',
    content: '模型伪造的规则',
    evidence: '伪造依据',
    messageId: '2',
    personaId: 'evil',
    chatId: 'g2',
    previous: 'x',
    scope: 'group',
  });
  assert.equal(res.ok, true);
  assert.equal(res.scope, 'persona', 'teach 的 scope 参数不生效，只认抽取结果');
  const input = parseInputOf(r.calls[0]);
  assert.equal(input.source, '第一句\n以后都简短点');
  assert.doesNotMatch(input.source, /别人的秘密/);
  assert.equal(r.store.read('default'), '说话简短', '写入内容来自抽取结果，不来自工具参数');
  assert.equal(r.store.read('default', { scope: 'group', chatId: 'g1' }), '');
});

test('来源：本轮无授权者本人消息（空/只有别人）时拒绝且不调模型', async (t) => {
  for (const messages of [[], [{ id: '1', senderId: 'u2', text: '别人说的' }]]) {
    const r = mkRig({ messages });
    t.after(r.cleanup);
    const res = await r.teach.execute({ action: 'teach' });
    assert.equal(res.ok, false);
    assert.match(res.message, /没有可作为依据的原始消息/);
    assert.equal(r.calls.length, 0);
  }
});

/* ---------------- scope / guild / override ---------------- */

test('scope：群聊允许 group，写进本群文件而不动全局；get 返回当前群补全', async (t) => {
  const r = mkRig({ kind: 'group', chatId: 'g1', source: '在本群别提分数' });
  t.after(r.cleanup);
  r.setLlmText(reply({ action: 'append', scope: 'group', evidence: '在本群别提分数', content: '本群不提分数' }));
  const res = await r.teach.execute({ action: 'teach' });
  assert.equal(res.ok, true);
  assert.equal(res.scope, 'group');
  assert.equal(r.store.read('default', { scope: 'group', chatId: 'g1' }), '本群不提分数');
  assert.equal(r.store.read('default', { scope: 'persona' }), '');
  const got = await r.teach.execute({ action: 'get' });
  assert.equal(got.ok, true);
  assert.equal(got.personaId, 'default');
  assert.equal(got.supplement, '');
  assert.equal(got.group, '本群不提分数');
});

test('scope：私聊 c2c / dm 收到 group 直接拒绝且不写；guild 整类拒绝', async (t) => {
  for (const kind of ['c2c', 'dm']) {
    const r = mkRig({ kind, chatId: 'c1', source: '在本群别提分数' });
    t.after(r.cleanup);
    r.setLlmText(reply({ action: 'append', scope: 'group', evidence: '在本群别提分数', content: '本群不提分数' }));
    const res = await r.teach.execute({ action: 'teach' });
    assert.equal(res.ok, false, kind);
    assert.match(res.message, /不能写入本群补全/);
    assert.equal(r.store.read('default', { scope: 'group', chatId: 'c1' }), '');
    assert.equal(r.store.read('default'), '');
  }
  const g = mkRig({ kind: 'guild', chatId: 'ch1' });
  t.after(g.cleanup);
  const res = await g.teach.execute({ action: 'teach' });
  assert.equal(res.ok, false);
  assert.match(res.message, /教学只接受主人或管理员/);
  assert.equal(g.calls.length, 0, 'guild 不调抽取');
});

test('override：本群临时人设生效时拒绝教学且不调模型', async (t) => {
  const r = mkRig({ override: '临时人设正文' });
  t.after(r.cleanup);
  const res = await r.teach.execute({ action: 'teach' });
  assert.equal(res.ok, false);
  assert.match(res.message, /临时人设生效中/);
  assert.equal(r.calls.length, 0);
});

/* ---------------- 抽取参数 / quote ---------------- */

test('抽取调用：temperature 0 / maxTokens 700 / 固定 system；输入含 source、已有补全与核实 quote', async (t) => {
  const now = 1_700_000_000_000;
  const r = mkRig({
    start: now,
    source: '以后都这么回',
    replyTo: 'bot-msg-1',
    ledger: {
      historyAround: () => ({
        found: true,
        rows: [{ msg_id: 'bot-msg-1', plugin: 'host', at: now - 30_000, content: '好的呢~' }],
      }),
    },
  });
  t.after(r.cleanup);
  r.store.apply({ personaId: 'default', action: 'append', content: '已有全局规则' });
  r.store.apply({ personaId: 'default', scope: 'group', chatId: 'g1', action: 'append', content: '已有本群规则' });
  r.setLlmText(reply({ action: 'append', scope: 'persona', evidence: '以后都这么回', content: '以后都用简短语气' }));
  const res = await r.teach.execute({ action: 'teach' });
  assert.equal(res.ok, true);
  assert.equal(r.calls.length, 1);
  const call = r.calls[0];
  assert.equal(call.provider, 'p');
  assert.equal(call.model, 'm');
  assert.equal(call.temperature, 0);
  assert.equal(call.maxTokens, 700);
  assert.equal(call.system, TEACH_PROMPT);
  const input = parseInputOf(call);
  assert.equal(input.source, '以后都这么回');
  assert.equal(input.verifiedBotQuote, '好的呢~');
  assert.match(input.persona, /已有全局规则/);
  assert.match(input.group, /已有本群规则/);
});

test('verifiedBotQuote：非 host 行 / 过期 / 无 replyTo 时不传入输入', async (t) => {
  const now = 1_700_000_000_000;
  const cases = [
    { row: { msg_id: 'r', plugin: 'echo', at: now - 1000, content: '别传我' }, replyTo: 'r' },
    { row: { msg_id: 'r', plugin: 'host', at: now - 11 * 60 * 1000, content: '过期' }, replyTo: 'r' },
    { row: { msg_id: 'r', plugin: 'host', at: now - 1000, content: '无引用' }, replyTo: '' },
  ];
  for (const c of cases) {
    const r = mkRig({
      start: now,
      replyTo: c.replyTo,
      ledger: { historyAround: () => ({ found: true, rows: [c.row] }) },
    });
    t.after(r.cleanup);
    await r.teach.execute({ action: 'teach' });
    const input = parseInputOf(r.calls[0]);
    assert.equal(Object.hasOwn(input, 'verifiedBotQuote'), false, JSON.stringify(c));
  }
});

test('quote 不能充当 evidence：evidence 取 quote 文本即使它在引用里也拒绝', async (t) => {
  const now = 1_700_000_000_000;
  const r = mkRig({
    start: now,
    source: '以后都这么回',
    replyTo: 'bot-1',
    ledger: {
      historyAround: () => ({
        found: true,
        rows: [{ msg_id: 'bot-1', plugin: 'host', at: now - 5000, content: '别用好的呢' }],
      }),
    },
  });
  t.after(r.cleanup);
  r.setLlmText(reply({ action: 'append', scope: 'persona', evidence: '别用好的呢', content: '不要用好的呢' }));
  const res = await r.teach.execute({ action: 'teach' });
  assert.equal(res.ok, false);
  assert.match(res.message, /找不到教学原话中的对应依据/);
  assert.equal(r.store.read('default'), '');
});

/* ---------------- 限速 / 缓存 / 并发 ---------------- */

test('限速：同 chat 10 秒内二次抽取被拒，过后放行', async (t) => {
  const r = mkRig({ source: '第一句教学' });
  t.after(r.cleanup);
  r.setLlmText((args) => reply({ action: 'append', scope: 'persona', evidence: parseInputOf(args).source, content: '规则' }));
  const a = await r.teach.execute({ action: 'teach' });
  assert.equal(a.ok, true);
  r.state.messages = [{ id: 'm2', senderId: 'u1', text: '第二句教学' }];
  const b = await r.teach.execute({ action: 'teach' });
  assert.equal(b.ok, false);
  assert.match(b.message, /教得太频繁/);
  assert.equal(r.calls.length, 1);
  r.advance(10001);
  r.state.messages = [{ id: 'm3', senderId: 'u1', text: '第三句教学' }];
  const c = await r.teach.execute({ action: 'teach' });
  assert.equal(c.ok, true);
  assert.equal(r.calls.length, 2);
});

test('限速：同一 sender 每小时最多 20 次抽取（跨群共享）', async (t) => {
  const r = mkRig({ source: '教学0', chatId: 'g0' });
  t.after(r.cleanup);
  r.setLlmText((args) => reply({ action: 'append', scope: 'persona', evidence: parseInputOf(args).source, content: '规则' }));
  for (let i = 0; i < 20; i += 1) {
    r.state.chatId = `g${i}`;
    r.state.messages = [{ id: `m${i}`, senderId: 'u1', text: `教学${i}` }];
    r.advance(1000);
    const res = await r.teach.execute({ action: 'teach' });
    assert.equal(res.ok, true, `第 ${i + 1} 次应通过`);
  }
  assert.equal(r.calls.length, 20);
  r.state.chatId = 'g99';
  r.state.messages = [{ id: 'm99', senderId: 'u1', text: '教学99' }];
  r.advance(1000);
  const over = await r.teach.execute({ action: 'teach' });
  assert.equal(over.ok, false);
  assert.match(over.message, /教得太频繁/);
  assert.equal(r.calls.length, 20);
});

test('缓存：同一轮同来源重复调用只调一次模型；并发 inFlight 去重', async (t) => {
  const r = mkRig();
  t.after(r.cleanup);
  const a = await r.teach.execute({ action: 'teach' });
  const b = await r.teach.execute({ action: 'teach' });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(r.calls.length, 1, 'completed 缓存命中');
  assert.deepEqual(b, a);

  let release;
  const gate = new Promise((res) => { release = res; });
  const r2 = mkRig();
  t.after(r2.cleanup);
  r2.setStream((args, text) => (async function* gen() {
    await gate;
    yield { type: 'text-delta', text };
    yield { type: 'finish', reason: { kind: 'ok' } };
  })());
  const p1 = r2.teach.execute({ action: 'teach' });
  await new Promise((res) => setImmediate(res));
  const p2 = r2.teach.execute({ action: 'teach' });
  release();
  const [x, y] = await Promise.all([p1, p2]);
  assert.equal(x.ok, true);
  assert.equal(y.ok, true);
  assert.equal(r2.calls.length, 1, 'inFlight 并发只调一次模型');
});

test('并发复核：抽取期间换权限 / 换人格 / 加 override / 改来源均拒写', async (t) => {
  const cases = [
    (r) => { r.state.bucket = 'member'; },
    (r) => { r.state.personaId = 'other'; },
    (r) => { r.state.override = '临时人设'; },
    (r) => { r.state.messages = [{ id: 'm1', senderId: 'u1', text: '换了原话' }]; },
  ];
  for (const mutate of cases) {
    const r = mkRig();
    t.after(r.cleanup);
    r.setStream((args, text) => (async function* gen() {
      mutate(r);
      yield { type: 'text-delta', text };
      yield { type: 'finish', reason: { kind: 'ok' } };
    })());
    const res = await r.teach.execute({ action: 'teach' });
    assert.equal(res.ok, false, mutate.toString());
    assert.match(res.message, /情况有变/);
    assert.equal(r.store.read('default'), '');
  }
});

test('并发复核：非 append 抽取期间补全被另一路改写 → stale 拒写', async (t) => {
  const r = mkRig({ source: '把旧规则改成新规则' });
  t.after(r.cleanup);
  r.store.apply({ personaId: 'default', action: 'append', content: '旧规则' });
  r.setLlmText(reply({ action: 'edit', scope: 'persona', evidence: '把旧规则改成新规则', previous: '旧规则', content: '新规则' }));
  r.setStream((args, text) => (async function* gen() {
    r.store.apply({ personaId: 'default', action: 'append', content: '另一路新增' });
    yield { type: 'text-delta', text };
    yield { type: 'finish', reason: { kind: 'ok' } };
  })());
  const res = await r.teach.execute({ action: 'teach' });
  assert.equal(res.ok, false);
  assert.match(res.message, /刚刚更新过/);
  assert.equal(r.store.read('default'), '旧规则\n另一路新增', '只保留另一路的改动，不覆盖');
});

/* ---------------- 确认 pending ---------------- */

test('确认：replace 首次只返回待确认不写，同人 120s 内回「确认」才写入（不二次调模型）', async (t) => {
  const r = mkRig({ source: '以后只留这两条' });
  t.after(r.cleanup);
  r.store.apply({ personaId: 'default', action: 'replace', content: '旧一\n旧二' });
  r.setLlmText(reply({ action: 'replace', scope: 'persona', evidence: '以后只留这两条', content: '新一\n新二' }));
  const first = await r.teach.execute({ action: 'teach' });
  assert.equal(first.ok, true);
  assert.equal(first.changed, false);
  assert.equal(first.pending, true);
  assert.match(first.message, /将重写.*确认/);
  assert.equal(r.store.read('default'), '旧一\n旧二');
  assert.equal(r.calls.length, 1);

  r.state.messages = [{ id: 'm2', senderId: 'u1', text: '确认' }];
  const second = await r.teach.execute({ action: 'teach' });
  assert.equal(second.ok, true);
  assert.equal(second.changed, true);
  assert.equal(second.action, 'replace');
  assert.equal(r.store.read('default'), '新一\n新二');
  assert.equal(r.calls.length, 1, '确认走 pending，不再调抽取模型');
});

test('确认：clear 首次待确认，同人确认后清空并删文件', async (t) => {
  const r = mkRig({ source: '把规则全清掉' });
  t.after(r.cleanup);
  r.store.apply({ personaId: 'default', action: 'append', content: '规则一' });
  r.setLlmText(reply({ action: 'clear', scope: 'persona', evidence: '把规则全清掉' }));
  const first = await r.teach.execute({ action: 'teach' });
  assert.equal(first.pending, true);
  assert.match(first.message, /将清空.*确认/);
  assert.equal(r.store.read('default'), '规则一');
  r.state.messages = [{ id: 'm2', senderId: 'u1', text: '确认' }];
  const second = await r.teach.execute({ action: 'teach' });
  assert.equal(second.ok, true);
  assert.equal(second.changed, true);
  assert.equal(r.store.read('default'), '');
  assert.equal(existsSync(r.store.filePathOf('default', 'persona')), false);
});

test('确认：他人说「确认」丢弃 pending 不执行原动作；过期 / 同人非确认句同样丢弃', async (t) => {
  for (const mode of ['other', 'expired', 'nonconfirm']) {
    const r = mkRig({ source: '把规则全清掉' });
    t.after(r.cleanup);
    r.store.apply({ personaId: 'default', action: 'append', content: '规则一' });
    r.setLlmText(reply({ action: 'clear', scope: 'persona', evidence: '把规则全清掉' }));
    const first = await r.teach.execute({ action: 'teach' });
    assert.equal(first.pending, true);
    assert.equal(r.calls.length, 1);

    /** 之后的调用都让模型返回 skip，验证没有执行 pending 的 clear */
    r.setLlmText((args) => reply({
      action: 'skip', scope: 'persona', evidence: parseInputOf(args).source,
    }));
    if (mode === 'other') {
      r.state.senderId = 'u2';
      r.state.bucket = 'admin';
      r.state.messages = [{ id: 'm2', senderId: 'u2', text: '确认' }];
      r.advance(10001);
    } else if (mode === 'expired') {
      r.advance(120001);
      r.state.messages = [{ id: 'm2', senderId: 'u1', text: '确认' }];
    } else {
      r.state.messages = [{ id: 'm2', senderId: 'u1', text: '算了先不删了' }];
      r.advance(10001);
    }
    const second = await r.teach.execute({ action: 'teach' });
    assert.equal(second.ok, true, mode);
    assert.equal(second.action, 'skip', mode);
    assert.equal(r.store.read('default'), '规则一', `${mode}：pending 必须丢弃，不能清空`);
    assert.equal(r.calls.length, 2, `${mode}：丢弃后按普通教学走抽取`);
  }
});

test('确认：append/edit/remove 直写不需要确认；confirmDestructive=false 时 replace/clear 也直写', async (t) => {
  const r = mkRig();
  t.after(r.cleanup);
  const a = await r.teach.execute({ action: 'teach' });
  assert.equal(a.ok, true);
  assert.equal(a.changed, true);
  assert.equal(a.pending, undefined);

  const r2 = mkRig({
    source: '清空全部',
    teach: { enabled: true, confirmDestructive: false },
  });
  t.after(r2.cleanup);
  r2.store.apply({ personaId: 'default', action: 'append', content: '旧' });
  r2.setLlmText(reply({ action: 'clear', scope: 'persona', evidence: '清空全部' }));
  const res = await r2.teach.execute({ action: 'teach' });
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);
  assert.equal(r2.store.read('default'), '');
});

/* ---------------- 审计 / get / undo ---------------- */

test('审计：apply 后记录 op/chatId/peer/peerId/note，且绝不含规则正文或原话', async (t) => {
  const source = '请记住秘密规则XYZ以后别用好的呢';
  const r = mkRig({ source, senderId: 'abcdefgh-1234' });
  t.after(r.cleanup);
  r.setLlmText(reply({ action: 'append', scope: 'persona', evidence: source, content: '秘密规则XYZ' }));
  const res = await r.teach.execute({ action: 'teach' });
  assert.equal(res.ok, true);
  const entry = r.auditLog.filter((e) => e.op === 'persona.teach').at(-1);
  assert.ok(entry);
  assert.deepEqual(Object.keys(entry).sort(), ['chatId', 'note', 'op', 'peer', 'peerId']);
  assert.equal(entry.chatId, 'g1');
  assert.equal(entry.peer, 'qq');
  assert.equal(entry.peerId, 'abcdefgh');
  assert.match(entry.note, /append persona default changed=1/);
  const dumped = JSON.stringify(r.auditLog);
  assert.doesNotMatch(dumped, /秘密规则XYZ/);
  assert.doesNotMatch(dumped, /请记住/);
});

test('undo：撤销后恢复 before 并写 persona.teach.undo 审计；私聊不能 undo group；member 拒绝', async (t) => {
  const r = mkRig();
  t.after(r.cleanup);
  await r.teach.execute({ action: 'teach' });
  assert.equal(r.store.read('default'), '不要用「好的呢」，改成「嗯」');
  const u = await r.teach.execute({ action: 'undo' });
  assert.equal(u.ok, true);
  assert.equal(u.restored, true);
  assert.equal(r.store.read('default'), '');
  const entry = r.auditLog.filter((e) => e.op === 'persona.teach.undo').at(-1);
  assert.ok(entry);
  assert.match(entry.note, /undo persona default restored=1/);

  r.state.kind = 'c2c';
  const bad = await r.teach.execute({ action: 'undo', scope: 'group' });
  assert.equal(bad.ok, false);
  assert.equal(bad.restored, false);
  assert.match(bad.message, /不是群聊/);

  r.state.bucket = 'member';
  const denied = await r.teach.execute({ action: 'undo' });
  assert.equal(denied.ok, false);
  assert.match(denied.message, /教学只接受主人或管理员/);
});

test('get：群聊返回全局+当前群补全；私聊只返回全局；member 被拒', async (t) => {
  const r = mkRig({ kind: 'group', chatId: 'g1' });
  t.after(r.cleanup);
  r.store.apply({ personaId: 'default', action: 'append', content: '全局规则' });
  r.store.apply({ personaId: 'default', scope: 'group', chatId: 'g1', action: 'append', content: '本群规则' });
  r.store.apply({ personaId: 'default', scope: 'group', chatId: 'g2', action: 'append', content: '别群规则' });
  const g = await r.teach.execute({ action: 'get' });
  assert.equal(g.ok, true);
  assert.equal(g.supplement, '全局规则');
  assert.equal(g.group, '本群规则');
  assert.doesNotMatch(JSON.stringify(g), /别群规则/);

  r.state.kind = 'c2c';
  const p = await r.teach.execute({ action: 'get' });
  assert.equal(p.ok, true);
  assert.equal(p.supplement, '全局规则');
  assert.equal(Object.hasOwn(p, 'group'), false);

  r.state.bucket = 'manager';
  const d = await r.teach.execute({ action: 'get' });
  assert.equal(d.ok, false);
  assert.match(d.message, /教学只接受主人或管理员/);
});

/* ---------------- 工具定义 / 宿主 / 配置 / 客户端切片 ---------------- */

test('工具定义：persona_supplement 参数只有 action/scope；多余参数不透传；开关关闭/未注入时不挂', async () => {
  const seen = [];
  const journal = { search: async () => [], add: () => ({ added: true }) };
  const base = {
    journal,
    graphOf: () => ({}),
    callerOf: () => ({ bucket: 'owner', chatId: 'g1', turnRef: { payload: {}, bucket: 'owner' } }),
    cfgOf: () => ({ memory: { tools: true }, chat: { tools: true }, persona: { teach: { enabled: true } } }),
  };
  const defs = buildToolDefs({ ...base, personaSupplement: async (args, ctx) => { seen.push({ args, ctx }); return { ok: true }; } });
  const tool = defs.find((d) => d.name === 'persona_supplement');
  assert.ok(tool, '应挂上 persona_supplement');
  assert.deepEqual(Object.keys(tool.parameters).sort(), ['action', 'scope']);
  assert.equal(tool.parameters.action.required, true);
  assert.deepEqual(tool.parameters.action.enum, ['teach', 'get', 'undo']);
  assert.deepEqual(tool.parameters.scope.enum, ['persona', 'group']);
  for (const forbidden of ['content', 'evidence', 'messageId', 'personaId', 'chatId', 'previous', 'text']) {
    assert.equal(Object.hasOwn(tool.parameters, forbidden), false, `不得接收 ${forbidden}`);
  }
  await tool.execute({
    action: 'teach',
    scope: 'group',
    content: '伪造正文',
    messageId: 'm9',
    personaId: 'evil',
  });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].args, { action: 'teach', scope: 'group' });
  assert.ok(seen[0].ctx.turnRef, '必须把当前轮 turnRef 传给宿主来源回调');

  const off = buildToolDefs({
    ...base,
    cfgOf: () => ({ memory: { tools: true }, chat: { tools: true }, persona: { teach: { enabled: false } } }),
    personaSupplement: async () => ({ ok: true }),
  });
  assert.equal(off.some((d) => d.name === 'persona_supplement'), false, '开关关闭时不挂');

  const plain = buildToolDefs(base);
  assert.equal(plain.some((d) => d.name === 'persona_supplement'), false, '未注入依赖时不挂（老夹具不受影响）');
});

test('宿主切片：补全注入在 bodyText 后 demos 前；安全边界 910 仍最后；提醒仅 owner/admin', () => {
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.match(host, /import \{ createPersonaSupplementStore, formatSupplementBlocks \} from '\.\/persona-supplement\.js';/);
  assert.match(host, /import \{ createPersonaTeach, TEACH_REMINDER, isEligibleBucket as isTeachEligibleBucket, isSupportedTeachKind \} from '\.\/persona-teach\.js';/);
  assert.match(host, /createPersonaSupplementStore\(\{[\s\S]*?dataDir: \(\) => dataDir\(\)/);
  assert.match(host, /getLlm: \(\) => ctx\.get\?\.\('llm'\)/);
  assert.match(host, /pickModelFor\(\{/);

  const pStart = host.indexOf("name: 'roost-persona'");
  const pEnd = host.indexOf("name: 'roost-qq-tools'");
  assert.ok(pStart > 0 && pEnd > pStart);
  const personaBlock = host.slice(pStart, pEnd);
  const iBody = personaBlock.indexOf('const bodyText =');
  const iSup = personaBlock.indexOf('const supplementBlocks = formatSupplementBlocks');
  const iSpread = personaBlock.indexOf('...supplementBlocks,');
  const iDemos = personaBlock.indexOf('persona.demos ?');
  assert.ok(iBody > 0 && iSup > iBody && iSpread > iSup && iDemos > iSpread,
    '补全块必须在 bodyText 之后、demos 之前');
  /** 任务 268 · A1：教学短提醒移出 context 人格段，改在当轮动态构建函数里现算 */
  const vStart = host.indexOf('function volatileTurnText');
  const vEnd = host.indexOf('function mount(', vStart);
  assert.ok(vStart > 0 && vEnd > vStart, '找不到 volatileTurnText 动态上下文构建函数');
  const volatileBlock = host.slice(vStart, vEnd);
  assert.match(volatileBlock, /isTeachEligibleBucket\(cur\?\.bucket\)/);
  assert.match(volatileBlock, /isSupportedTeachKind\(cur\?\.payload\?\.chat\?\.kind \|\| chat\.kind\)/);
  assert.match(volatileBlock, /p\.teach\?\.enabled !== false/);
  assert.match(volatileBlock, /TEACH_REMINDER/);
  assert.match(volatileBlock, /!override/);

  const order = ['roost-persona', 'roost-qq-tools', 'roost-near', 'roost-guard']
    .map((n) => host.indexOf(`name: '${n}'`));
  assert.ok(order.every((x) => x > 0), '4 个稳定 context 都应在');
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'order 顺序：905 人格 → 907 发言方式 → 908 近处 → 910 安全边界');
  assert.match(host.slice(order[3], order[3] + 400), /order: 910/);
});

test('宿主切片：本轮 batch 来源保存进 speaker；registerMemoryTools 传入 persona_supplement 回调', () => {
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.match(host, /import \{ batchOf, createMerger, textOf \} from '\.\/roost-merge\.js';/);
  assert.match(host, /\(payload as any\)\.turnMessages = \(Array\.isArray\(batch\.items\) \? batch\.items : \[merged\]\)\.map/);
  assert.match(host, /senderId: String\(it\?\.sender\?\.openid \?\? it\?\.sender\?\.id \?\? ''\),/);
  assert.match(host, /text: textOf\(it\),/);
  assert.match(host, /speaker\.set\(sid, \{[\s\S]{0,400}turnMessages: Array\.isArray\(\(payload as any\)\.turnMessages\)/);
  assert.match(host, /personaSupplement: \(args, toolCtx\) => personaTeach\.execute\(args, toolCtx\),/);
  assert.match(host, /route\('\/personas\/supplement',/);
  assert.match(host, /route\('\/personas\/supplement\/remove',/);
  assert.match(host, /route\('\/personas\/supplement\/undo',/);
  assert.equal(host.includes("'/v1/personas/supplement"), false, '批 B 只在面板 /personas/* 增路由，不碰 /v1');
});

test('配置：DEFAULTS.persona.teach 存在且 prune 保键；normalizePersonaTeach 归一字符串；读写两处调用', () => {
  assert.deepEqual(DEFAULTS.persona.teach, { enabled: true, confirmDestructive: true });
  const a = normalizePersonaTeach({ teach: { enabled: 'false', confirmDestructive: 'FALSE' } });
  assert.deepEqual(a.teach, { enabled: false, confirmDestructive: false });
  const b = normalizePersonaTeach({});
  assert.deepEqual(b.teach, { enabled: true, confirmDestructive: true });
  const c = normalizePersonaTeach({ teach: { enabled: 'yes', confirmDestructive: 0 } });
  assert.deepEqual(c.teach, { enabled: true, confirmDestructive: true });
  const cfgSrc = readFileSync(new URL('../ts-src/config.ts', import.meta.url), 'utf8');
  assert.ok((cfgSrc.match(/normalizePersonaTeach\(cfg\.persona\)/g) || []).length >= 2, 'loadConfig 与 saveConfig 都要归一化');
});

test('切片：产物/工具已接线；客户端批 B 只读小节出现且无自由编辑入口（不再调 persona_supplement 工具）', () => {
  const toolsJs = readFileSync(new URL('../src/tools.js', import.meta.url), 'utf8');
  assert.match(toolsJs, /name: 'persona_supplement'/);
  const hostJs = readFileSync(new URL('../src/host.js', import.meta.url), 'utf8');
  assert.match(hostJs, /personaSupplement: \(args, toolCtx\) => personaTeach\.execute\(args, toolCtx\)/);
  assert.match(hostJs, /formatSupplementBlocks/);
  const clientSrc = readClientSource('client-src/client.ts');
  assert.equal(clientSrc.includes('persona_supplement'), false, '面板不暴露模型工具名');
  assert.match(clientSrc, /已教规则（补全）/);
  assert.ok(clientSrc.includes("get('/personas/supplement?id='"), '批 B：进入编辑拉补全');
  assert.ok(clientSrc.includes("post('/personas/supplement/remove'"));
  assert.ok(clientSrc.includes("post('/personas/supplement/undo'"));
  const clientJs = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  assert.equal(clientJs.includes('persona_supplement'), false);
  assert.match(clientJs, /已教规则（补全）/);
});
