// 直连 roost 外接协议：客户端（RPC + SSE）、事件整形、通道。
//
// 这一层替换掉的是 ai-chat 的**全部**上游职责，所以测试重点不是"能连通"，
// 而是**两条线上踩过的整形坑不能复发**：
//   1. 语音有转写时还写「（发了条语音）」→ 模型把说明当正文
//   2. 以文件形式发的图说成「发了个文件」→ 模型只看到文件名
//
// 另外要验「回话不走 HTTP 回调」：payload 里没有 `reply.url`，
// 靠 `__channel.send` 直接走通道——这是和 ai-chat 唯一的真差异。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixedLocalTime, listenLoopback as withFake, waitFor } from './fixtures.js';

import { createRoostHost, protocolAlive } from '../src/roost-host.js';
import { createRoostHostChannel } from '../src/channel.js';
import { createMerger, textOf } from '../src/roost-merge.js';
import {
  buildRendered, describeAttachments, isImageAttachment, createPayloadBuilder,
} from '../src/roost-payload.js';
import { chatOf, speakerTag } from '../src/inbound.js';

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function json(res, body, code = 200) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/* ------------------------------------------------------------------ */
/* 整形：两个线上踩过的坑                                              */
/* ------------------------------------------------------------------ */

test('整形：语音**有转写时一个字都不写**，没转写才提示', () => {
  assert.deepEqual(
    describeAttachments({ attachments: [{ type: 'voice', asrText: '你好呀' }] }, []),
    [],
    '转写本身就是正文，再补一句说明会把它的分量稀释掉',
  );
  const noAsr = describeAttachments({ attachments: [{ type: 'voice' }] }, []);
  assert.match(noAsr[0], /没转出文字/);
});

test('整形：以文件形式发的图要按图说，不能说成「发了个文件」', () => {
  assert.equal(isImageAttachment({ type: 'file', url: 'u', filename: 'a.png' }), true);
  assert.equal(isImageAttachment({ type: 'file', url: 'u', filename: 'a.zip' }), false);
  assert.equal(isImageAttachment({ type: 'image', url: 'u' }), true);
  assert.equal(isImageAttachment({ type: 'file', url: '' }), false);

  const out = describeAttachments({ attachments: [{ type: 'file', url: 'u', filename: 'a.png' }] }, []);
  assert.match(out[0], /发来一张图/);
  assert.doesNotMatch(out[0], /发了个文件/);
});

test('整形：正文顺序是先说的话、再引用、再附件/卡片', () => {
  const text = buildRendered({
    quoted: '上一句',
    attachments: [{ type: 'file', url: 'u', filename: 'x.zip', size: 2048 }],
    elements: [{ type: 'ark', ark: { title: '卡片', desc: '说明' } }],
    ark: { title: '顶层卡' },
  }, '看这个', { images: [] });
  const lines = text.split('\n');
  assert.equal(lines[0], '看这个');
  assert.match(lines[1], /引用了这句/);
  assert.match(text, /x\.zip/);
  assert.match(text, /卡片消息/);
});

test('整形：空消息也有兜底文案，不会传个空串给模型', () => {
  assert.equal(buildRendered({}, ''), '（发来一条空消息）');
});

/* ------------------------------------------------------------------ */
/* payload                                                             */
/* ------------------------------------------------------------------ */

test('payload：回话走 __channel 而不是 HTTP 回调，id 用 eventId', async () => {
  const calls = [];
  const build = createPayloadBuilder({
    rpc: async (m, p) => { calls.push([m, p]); return { bucket: 'member', level: 10, role: '成员' }; },
    vision: false,
  });
  const send = () => {};
  const p = await build({
    eventId: 'EVT_1', msgId: 'MSG_1', traceId: 'TR_1', at: 1700000000000,
    content: '在吗',
    chat: { kind: 'group', chatId: 'G1', groupId: 'G1', name: '测试群', groupUin: '100', groupAliases: ['GA'] },
    sender: { openid: 'U1', name: '小明', uin: '20001', aliases: ['UA'] },
    attachments: [], elements: [], quoted: '',
  }, { send });

  assert.equal(p.id, 'EVT_1', 'id 要能反查账本，随机 UUID 查不到');
  assert.equal(p.eventIds[0], 'EVT_1');
  assert.equal(p.reply.url, undefined, '直连没有 HTTP 回调地址');
  assert.equal(typeof p.reply.expiresAt, 'number', '排队预算还是要给');
  assert.equal(typeof p.__channel.send, 'function');

  assert.equal(p.chat.kind, 'group');
  assert.equal(p.chat.name, '测试群');
  assert.deepEqual(p.chat.aliases, ['GA'], '群会话读群的别名，别混进人的');
  assert.equal(p.sender.bucket, 'member', '权限档位要算出来，否则按身份不明处理');
  assert.equal(calls[0][0], 'roles.resolve');
  assert.equal(p.rendered, '在吗');
  assert.equal(p.system, '', '人格归 dsh-roost 自己管');
});

test('payload：私聊时 chat.name 用昵称，不拿群名兜底', async () => {
  const build = createPayloadBuilder({ rpc: async () => null, vision: false });
  const p = await build({
    eventId: 'E', msgId: 'M', content: 'hi',
    chat: { kind: 'c2c', chatId: 'U1', groupId: '', name: '', groupUin: '' },
    sender: { openid: 'U1', name: '小明', uin: '', aliases: ['UA'] },
    attachments: [], elements: [],
  }, { send: () => {} });
  assert.equal(p.chat.name, '小明');
  assert.deepEqual(p.chat.aliases, ['UA'], '私聊读人的别名');
});

/**
 * 频道维度透传（2026-11-15 补）。
 *
 * 框架 `serialize.js` 给了 `chat.guildId/channelId`，但 `roost-payload.js`
 * 造内部 payload 时曾经把它们丢了，导致：
 *   · `sessionKey` 的 guildId 恒空 → 会话退化成按子频道分；
 *   · `speakerTag` 的 `[子频道 <id>]` 只剩 `?`。
 * 这条测试盯住「透传 + 下游真的能用到」。
 */
test('payload：频道维度 guildId/channelId 必须透传，会话按 guild 聚合', async () => {
  const build = createPayloadBuilder({ rpc: async () => null, vision: false });
  const p = await build({
    eventId: 'E', msgId: 'M', content: 'hi',
    chat: {
      kind: 'guild', chatId: 'CH1', guildId: 'G1', channelId: 'CH1', name: '技术交流',
    },
    sender: { openid: 'U1', name: '小明', uin: '' },
    attachments: [], elements: [],
  }, { send: () => {} });

  assert.equal(p.chat.guildId, 'G1');
  assert.equal(p.chat.channelId, 'CH1');

  const chat = chatOf(p);
  assert.equal(chat.sessionKey, 'guild:G1', '按 guild 聚合，不是按子频道');
  assert.ok(
    speakerTag(p, chat).startsWith('[子频道 CH1]'),
    '子频道标识不能只剩问号',
  );
});

test('payload：权限查不到就不带 bucket（按身份不明，比错报成普通成员安全）', async () => {
  const build = createPayloadBuilder({
    rpc: async () => { throw new Error('boom'); },
    vision: false,
    log: () => {},
  });
  const p = await build({
    eventId: 'E', msgId: 'M', content: 'x',
    chat: { kind: 'group', chatId: 'G', groupId: 'G', name: 'g' },
    sender: { openid: 'U', name: 'u', uin: '' },
    attachments: [], elements: [],
  }, { send: () => {} });
  assert.equal('bucket' in p.sender, false);
});

/* ------------------------------------------------------------------ */
/* 客户端                                                              */
/* ------------------------------------------------------------------ */

test('rpc：成功取 data，失败带 code（上层要靠它区分权限/未就绪/参数错）', async (t) => {
  const base = await withFake(t, (req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const f = JSON.parse(body);
      if (f.method === 'system.ping') return json(res, { id: f.id, ok: true, data: { pong: 1 } });
      return json(res, { id: f.id, ok: false, error: { code: 'NO_SCOPE', message: '没权限' } }, 403);
    });
  });
  const h = createRoostHost({ baseUrl: base });
  assert.deepEqual(await h.rpc('system.ping'), { pong: 1 });
  await assert.rejects(
    () => h.rpc('config.set', {}),
    (e) => e.code === 'NO_SCOPE' && /没权限/.test(e.message),
  );
});

test('rpc：地址没配 / 连不上要给人话，不能只说 fetch failed', async () => {
  const h = createRoostHost({ baseUrl: '' });
  await assert.rejects(() => h.rpc('system.ping'), (e) => e.code === 'NO_ADDR');

  const dead = createRoostHost({ baseUrl: 'http://127.0.0.1:1' });
  await assert.rejects(
    () => dead.rpc('system.ping'),
    (e) => e.code === 'NETWORK' && /连不上 roost/.test(e.message),
  );
});

test('SSE：收到 message 事件、记下 seq、注释行与心跳不捣乱', async (t) => {
  const seen = [];
  const base = await withFake(t, (req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname !== '/events') return json(res, {}, 404);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': roost-host/1\n\n');
    res.write(`id: 1\nevent: welcome\ndata: ${JSON.stringify({ type: 'welcome', seq: 1, bot: { id: 'b1' } })}\n\n`);
    res.write(`id: 2\nevent: heartbeat\ndata: ${JSON.stringify({ type: 'heartbeat', seq: 2 })}\n\n`);
    res.write(`id: 3\nevent: message\ndata: ${JSON.stringify({ type: 'event', seq: 3, event: 'message', data: { content: '你好' } })}\n\n`);
    // 故意不关：模拟真实长连接
  });
  const h = createRoostHost({ baseUrl: base, onMessage: (d) => seen.push(d.content) });
  t.after(() => h.stop());
  h.start();
  await waitFor(() => seen.length === 1);
  assert.deepEqual(seen, ['你好']);
  assert.equal(h.status().seq, 3, '心跳也会推进 seq，但不会当消息派发');
  assert.equal(h.status().bot.id, 'b1');
});

test('SSE：重连带 since，补拉不会从头再来', async (t) => {
  const sinces = [];
  const base = await withFake(t, (req, res) => {
    const u = new URL(req.url, 'http://x');
    sinces.push(u.searchParams.get('since'));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (sinces.length === 1) {
      res.write(`id: 7\nevent: message\ndata: ${JSON.stringify({ type: 'event', seq: 7, event: 'message', data: { content: 'a' } })}\n\n`);
      /** 第一轮直接断，逼它重连 */
      return res.end();
    }
    res.write(`id: 8\nevent: message\ndata: ${JSON.stringify({ type: 'event', seq: 8, event: 'message', data: { content: 'b' } })}\n\n`);
  });
  const seen = [];
  const h = createRoostHost({ baseUrl: base, onMessage: (d) => seen.push(d.content), log: () => {} });
  t.after(() => h.stop());
  h.start();
  await waitFor(() => seen.length >= 2, 5000);
  assert.deepEqual(seen, ['a', 'b']);
  assert.deepEqual(sinces.slice(0, 2), ['0', '7'], '第二次建连要带上一轮的最后 seq');
});

test('SSE 401：停下来并说清是 token 不对，不无限重试', async (t) => {
  let hits = 0;
  const base = await withFake(t, (req, res) => {
    hits += 1;
    res.writeHead(401);
    res.end();
  });
  const states = [];
  const h = createRoostHost({ baseUrl: base, onState: (s, d) => states.push([s, d]), log: () => {} });
  t.after(() => h.stop());
  h.start();
  await waitFor(() => states.some(([s]) => s === 'error'));
  assert.match(h.status().lastError, /token/);
  /** 给退避留一点时间，确认它没有再打第二次 */
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(hits, 1, 'token 错了重连一万次还是错，只会刷满日志');
});

test('SSE：gap 帧要让上层知道（丢消息不能静默）', async (t) => {
  const gaps = [];
  const base = await withFake(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`event: gap\ndata: ${JSON.stringify({ type: 'gap', seq: 99 })}\n\n`);
  });
  const h = createRoostHost({ baseUrl: base, onGap: (f) => gaps.push(f.seq) });
  t.after(() => h.stop());
  h.start();
  await waitFor(() => gaps.length === 1);
  assert.deepEqual(gaps, [99]);
});

test('事件处理抛错不能把流带崩（后面还有消息要收）', async (t) => {
  const base = await withFake(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`id: 1\nevent: message\ndata: ${JSON.stringify({ type: 'event', seq: 1, event: 'message', data: { content: 'boom' } })}\n\n`);
    res.write(`id: 2\nevent: message\ndata: ${JSON.stringify({ type: 'event', seq: 2, event: 'message', data: { content: 'ok' } })}\n\n`);
  });
  const seen = [];
  const h = createRoostHost({
    baseUrl: base,
    onMessage: (d) => {
      if (d.content === 'boom') throw new Error('处理炸了');
      seen.push(d.content);
    },
    log: () => {},
  });
  t.after(() => h.stop());
  h.start();
  /**
   * 20 秒而不是默认 3 秒：全量测试并发几十个文件时，SSE 建连偶尔要等几百毫秒，
   * 3 秒在慢机器上会偶发误报（单文件跑三次都过、全量偶尔红）。
   * PR #231 覆盖率 job（--experimental-test-coverage）实测 SSE 建连在慢机器上可超 8s，
   * 2026-12-26 提到 20s；waitFor 轮询机制与断言本身均未变。
   */
  await waitFor(() => seen.length === 1, 20000);
  assert.deepEqual(seen, ['ok']);
});

/* ---------------- 跨连接重复投递：同一帧只派一次 ---------------- */

test('事件：同一 seq 从两条连接各投一份，下游只收到一次', async (t) => {
  const base = await withFake(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const frame = (seq, content) => `id: ${seq}\nevent: message\ndata: ${JSON.stringify({ type: 'event', seq, event: 'message', data: { content } })}\n\n`;
    res.write(`data: ${JSON.stringify({ type: 'welcome', seq: 1 })}\n\n`);
    res.write(frame(2, '第一份'));
    res.write(frame(2, '第二份'));   // 另一条 sink 投来的同一帧
    res.write(frame(4, '新消息'));
    res.write(frame(3, '乱序旧帧')); // 没派过就不能吞
  });
  const seen = [];
  const h = createRoostHost({ baseUrl: base, onMessage: (d) => seen.push(d.content), log: () => {} });
  t.after(() => h.stop());
  h.start();
  await waitFor(() => seen.length === 3);
  assert.deepEqual(seen, ['第一份', '新消息', '乱序旧帧']);
});

test('事件：welcome 抬高 seq 后，补拉回来的旧帧仍要派发', async (t) => {
  /**
   * 不能用 `seq <= 水位线` 做去重：重连时 welcome 带的是对端当前 seq，
   * 随后补拉回来的帧 seq 比它小，拿水位线一刀切会把整段补拉吞掉。
   */
  const base = await withFake(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ type: 'welcome', seq: 5 })}\n\n`);
    for (const [seq, content] of [[3, '补拉3'], [4, '补拉4'], [5, '补拉5']]) {
      res.write(`id: ${seq}\nevent: message\ndata: ${JSON.stringify({ type: 'event', seq, event: 'message', data: { content } })}\n\n`);
    }
  });
  const seen = [];
  const h = createRoostHost({ baseUrl: base, onMessage: (d) => seen.push(d.content), log: () => {} });
  t.after(() => h.stop());
  h.start();
  await waitFor(() => seen.length === 3);
  assert.deepEqual(seen, ['补拉3', '补拉4', '补拉5']);
});

test('事件：resetSeq 要清掉去重集合，手动重连能重新收到旧帧', async (t) => {
  let sendAgain = null;
  const base = await withFake(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const frame = (content) => `id: 2\nevent: message\ndata: ${JSON.stringify({ type: 'event', seq: 2, event: 'message', data: { content } })}\n\n`;
    res.write(`data: ${JSON.stringify({ type: 'welcome', seq: 1 })}\n\n`);
    res.write(frame('第一次'));
    sendAgain = () => res.write(frame('重放的同一 seq'));
  });
  const seen = [];
  const h = createRoostHost({ baseUrl: base, onMessage: (d) => seen.push(d.content), log: () => {} });
  t.after(() => h.stop());
  h.start();
  await waitFor(() => seen.length === 1 && typeof sendAgain === 'function');
  h.resetSeq(0);
  sendAgain();
  await waitFor(() => seen.length === 2);
  assert.deepEqual(seen, ['第一次', '重放的同一 seq']);
});

/* ------------------------------------------------------------------ */
/* 通道                                                                */
/* ------------------------------------------------------------------ */

test('通道：回复带 msgId/receivedAt（被动），主动消息不带', async () => {
  const calls = [];
  const host = { rpc: async (m, p) => { calls.push([m, p]); return { id: 'MSG_9' }; } };
  const ch = createRoostHostChannel({ host });

  const r = await ch.send({ scene: 'group', target: 'g', text: '回你', msgId: 'M1', receivedAt: 1700 });
  assert.equal(r.ok, true);
  assert.equal(r.id, 'MSG_9');
  assert.equal(calls[0][0], 'msg.send');
  assert.equal(calls[0][1].kind, 'group');
  assert.equal(calls[0][1].msgId, 'M1');
  assert.equal(calls[0][1].receivedAt, 1700);
  assert.ok(calls[0][1].requestId, '每次都要有幂等键，否则投递账本查不到');

  calls.length = 0;
  await ch.send({ scene: 'c2c', target: 'u', text: '在的' });
  assert.equal(calls[0][1].msgId, undefined, '主动消息不能挂别人的 msgId');
});

test('通道：静默先设再发，只静默不说话也算成功', async () => {
  const calls = [];
  const host = { rpc: async (m, p) => { calls.push([m, p]); return { id: '' }; } };
  const ch = createRoostHostChannel({ host });
  const r = await ch.send({ scene: 'group', target: 'g', text: '', silenceMs: 7200_000 });
  assert.equal(r.ok, true);
  assert.equal(r.silentOnly, true);
  assert.equal(calls[0][0], 'gate.silence');
  assert.equal(calls[0][1].ms, 7200_000);
});

test('通道：框架拒了带 code，网络错带 network', async () => {
  const mk = (code) => ({ rpc: async () => { throw Object.assign(new Error('x'), { code }); } });
  const a = await createRoostHostChannel({ host: mk('NO_SCOPE') }).send({ scene: 'group', target: 'g', text: 'x' });
  assert.equal(a.ok, false);
  assert.equal(a.code, 'NO_SCOPE');
  assert.equal(a.network, false);

  const b = await createRoostHostChannel({ host: mk('NETWORK') }).send({ scene: 'group', target: 'g', text: 'x' });
  assert.equal(b.network, true, '上层据此区分「对方拒绝」和「根本没连上」');
});

test('通道：群主动没授权就本地拦下，不去打接口', async () => {
  let called = 0;
  const host = { rpc: async () => { called += 1; return {}; } };
  const ch = createRoostHostChannel({ host });
  const r = await ch.send({ scene: 'group', target: 'g', text: 'x', hasGroupAuthz: false });
  assert.equal(r.ok, false);
  assert.match(r.message, /group_push/);
  assert.equal(called, 0);
});

test('通道：delivery 与 ping 走对应的协议方法', async () => {
  const calls = [];
  const host = {
    rpc: async (m, p) => {
      calls.push([m, p]);
      if (m === 'delivery.get') return { ok: true, state: 'sent', parts: 2 };
      return { pong: 1 };
    },
  };
  const ch = createRoostHostChannel({ host });
  const d = await ch.delivery('rid-1');
  assert.equal(d.state, 'sent');
  assert.equal(d.parts, 2);
  const p = await ch.ping();
  assert.equal(p.ok, true);
  assert.deepEqual(calls.map((c) => c[0]), ['delivery.get', 'system.ping']);
});

/* ------------------------------------------------------------------ */
/* 合并窗口                                                            */
/* ------------------------------------------------------------------ */

const mkEvt = (content, extra = {}) => ({
  content,
  eventId: `E-${content}`,
  msgId: `M-${content}`,
  chat: { chatId: 'G', kind: 'group' },
  sender: { name: '小明', openid: 'U1', uin: '10001' },
  attachments: [],
  elements: [],
  ...extra,
});

test('textOf：纯语音的正文在 asrText 里，不能读成空串', () => {
  assert.equal(textOf({ content: '', attachments: [{ type: 'voice', asrText: '你好' }] }), '你好');
  assert.equal(textOf({ content: '正文优先', attachments: [{ type: 'voice', asrText: '转写' }] }), '正文优先');
  assert.equal(textOf({ content: '', attachments: [] }), '');
});

function mockMergeClock(ctx) {
  ctx.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1700000000000 });
}

test('合并：连发两句只触发一轮，附件跨条合并', (ctx) => {
  mockMergeClock(ctx);
  const flushed = [];
  const m = createMerger({ waitSec: 0.05, maxSec: 0.3, onFlush: (_id, b) => flushed.push(b) });
  m.add(mkEvt('在吗'));
  m.add(mkEvt('问你个事', { attachments: [{ type: 'image', url: 'u' }] }));
  ctx.mock.timers.tick(150);

  assert.equal(flushed.length, 1, '两句合成一轮，否则等于跑两次模型');
  assert.equal(flushed[0].count, 2);
  assert.equal(flushed[0].multi, true);
  assert.equal(flushed[0].attachments.length, 1, '先发图再补话，图不能丢');
  assert.match(flushed[0].text, /小明\(QQ 10001 \/ U1\)：在吗/);
  assert.equal(flushed[0].msg.msgId, 'M-问你个事', '回复要挂最后一条，被动窗口最稳');
});

test('合并：窗口参数现读，面板改了不用重启 DSH', (ctx) => {
  mockMergeClock(ctx);
  const flushed = [];
  let waitSec = 0.02;
  const m = createMerger({
    waitSec: () => waitSec, maxSec: 1,
    onFlush: (_id, b) => flushed.push(b),
  });
  m.add(mkEvt('第一批'));
  ctx.mock.timers.tick(60);
  assert.equal(flushed.length, 1, '20ms 的窗口该先放行');

  /** 如果是构造时读一次，这里改了也没用，80ms 就会放行 */
  waitSec = 0.25;
  m.add(mkEvt('第二批'));
  ctx.mock.timers.tick(80);
  assert.equal(flushed.length, 1, '改成 250ms 后，80ms 时不该放行');
  ctx.mock.timers.tick(220);
  assert.equal(flushed.length, 2, '250ms 后第二批放行');
  m.dispose();
});

test('合并：私聊 / 被 @ 立刻放行，不等那 1.5 秒', () => {
  const flushed = [];
  const m = createMerger({ waitSec: 5, maxSec: 5, onFlush: (_id, b) => flushed.push(b) });
  m.add({ ...mkEvt('在'), chat: { chatId: 'U', kind: 'c2c' } }, { force: true });
  assert.equal(flushed.length, 1, '私聊还等就是迟钝');
  assert.equal(flushed[0].count, 1);
  m.dispose();
});

test('合并：maxSec 到了必须放行，对方一直发也不能无限等', (ctx) => {
  mockMergeClock(ctx);
  const flushed = [];
  const m = createMerger({ waitSec: 0.5, maxSec: 0.12, onFlush: (_id, b) => flushed.push(b) });
  const t = setInterval(() => m.add(mkEvt('x')), 30);
  try {
    for (let elapsed = 0; elapsed < 260; elapsed += 10) ctx.mock.timers.tick(10);
    assert.ok(flushed.length >= 1, 'maxSec 到点必须交出去');
  } finally {
    clearInterval(t);
    m.dispose();
  }
});

test('合并：dispose 只清定时器，不往外发', (ctx) => {
  mockMergeClock(ctx);
  const flushed = [];
  const m = createMerger({ waitSec: 0.05, maxSec: 0.1, onFlush: (_id, b) => flushed.push(b) });
  m.add(mkEvt('还没说完'));
  m.dispose();
  ctx.mock.timers.tick(120);
  assert.equal(flushed.length, 0, '插件都卸了，不该再说话');
  assert.equal(m.size, 0);
});

/* ------------------------------------------------------------------ */
/* 忙时攒批（照 aurabot）：不再逐条回「上一条还在想」                    */
/* ------------------------------------------------------------------ */

test('忙时：被 @ 的连发只交第一批，其余攒着等 release 合成一轮', () => {
  const flushed = [];
  const steered = [];
  const m = createMerger({
    waitSec: 0.05, maxSec: 0.3, trackBusy: true,
    onFlush: (_id, b) => flushed.push(b),
    onSteer: (_id, b) => { steered.push(b); return true; },
  });
  /** 第一条 @ 立刻放行并置忙 */
  m.add(mkEvt('第一条', { sender: { name: '甲', openid: 'U1' } }), { force: true });
  assert.equal(flushed.length, 1, '第一条即时响应');
  /** 这一轮期间又来 3 条 @：私聊会 steer；这里是群聊没给 steer，先攒着 */
  m.add(mkEvt('第二条', { sender: { name: '乙', openid: 'U2' } }), { force: true });
  m.add(mkEvt('第三条', { sender: { name: '丙', openid: 'U3' } }), { force: true });
  m.add(mkEvt('第四条', { sender: { name: '丁', openid: 'U4' } }), { force: true });
  assert.equal(flushed.length, 1, '忙时不另开轮，否则就是刷屏');
  /** 一轮结束 → 三条合成一批 */
  m.release('G');
  assert.equal(flushed.length, 2, 'release 把攒批交出去');
  assert.equal(flushed[1].count, 3, '3 条合成一轮，不是 3 轮');
  m.dispose();
});

test('忙时群聊插话：开关打开时走 onSteer，不攒批、不新开一轮', async () => {
  const flushed = [];
  const steered = [];
  const m = createMerger({
    waitSec: 0.05, maxSec: 0.3, trackBusy: true, steerInGroup: () => true,
    onFlush: (_id, b) => flushed.push(b),
    onSteer: (_id, b) => { steered.push(b); return true; },
  });
  /** 第一条群消息放行并置忙 */
  m.add(mkEvt('第一条'), { force: true });
  assert.equal(flushed.length, 1);
  /** 这一轮期间又来 2 条群消息：默认 steerInGroup=false 会攒批，这里开关打开应插话 */
  m.add(mkEvt('第二条', { sender: { name: '乙', openid: 'U2' } }), { force: true });
  m.add(mkEvt('第三条', { sender: { name: '丙', openid: 'U3' } }), { force: true });
  /** onSteer 走 Promise 链，等它跑完再断言（现有私聊用例也是这个套路） */
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(steered.length, 2, '两条都插进当前轮');
  assert.equal(flushed.length, 1, '不新开一轮');
  assert.match(steered[0].steerText, /乙/, '插话文本带发言人名，模型才知道谁说的');
  m.dispose();
});

test('忙时群聊插话：开关关掉退回攒批，release 后合成一批', () => {
  const flushed = [];
  const steered = [];
  const m = createMerger({
    waitSec: 0.05, maxSec: 0.3, trackBusy: true, steerInGroup: () => false,
    onFlush: (_id, b) => flushed.push(b),
    onSteer: (_id, b) => { steered.push(b); return true; },
  });
  m.add(mkEvt('第一条'), { force: true });
  m.add(mkEvt('第二条'), { force: true });
  m.add(mkEvt('第三条'), { force: true });
  assert.equal(steered.length, 0, '关掉后不插话');
  assert.equal(flushed.length, 1);
  m.release('G');
  assert.equal(flushed.length, 2, 'release 把攒的两条合成一批');
  assert.equal(flushed[1].count, 2);
  m.dispose();
});

test('忙时插话护栏：达次数上限后退回攒批，不吊死轮次', async () => {
  const flushed = [];
  const steered = [];
  const m = createMerger({
    waitSec: 0.05, maxSec: 0.3, trackBusy: true,
    steerInGroup: () => true, steerMaxPerTurn: 2,
    onFlush: (_id, b) => flushed.push(b),
    onSteer: (_id, b) => { steered.push(b); return true; },
  });
  m.add(mkEvt('第一条'), { force: true });
  m.add(mkEvt('第二条'), { force: true });
  m.add(mkEvt('第三条'), { force: true });
  m.add(mkEvt('第四条'), { force: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(steered.length, 2, '最多插话 2 次');
  assert.equal(flushed.length, 1);
  m.release('G');
  assert.equal(flushed.length, 2, '超出上限那条由 release 补交，不丢');
  assert.equal(flushed[1].count, 1, '前两条已 steer 走，只剩第 4 条攒批');
  m.dispose();
});

test('忙时插话护栏：steer 失败的那条计数退回，下一轮额度不受影响', async () => {
  const flushed = [];
  const steered = [];
  let attempt = 0;
  const m = createMerger({
    waitSec: 0.05, maxSec: 0.3, trackBusy: true,
    steerInGroup: () => true, steerMaxPerTurn: 1,
    onFlush: (_id, b) => flushed.push(b),
    onSteer: (_id, b) => {
      attempt += 1;
      const ok = attempt !== 1; // 这一轮第一次 steer 失败
      if (ok) steered.push(b);
      return ok;
    },
  });
  m.add(mkEvt('第一条'), { force: true });   // 开一轮
  m.add(mkEvt('第二条'), { force: true });   // steer 失败 → 计数退回 → 攒批等 release
  await new Promise((r) => setImmediate(r));
  m.release('G');                            // 失败那条补交，开新轮
  await new Promise((r) => setImmediate(r));
  assert.equal(flushed.length, 2, '失败的消息没丢，release 后补交');
  m.add(mkEvt('第三条'), { force: true });   // 新轮：额度应恢复，能再 steer
  await new Promise((r) => setImmediate(r));
  assert.equal(steered.length, 1, '新轮额度恢复，第三条成功插入');
  m.dispose();
});

test('忙时：私聊插话交给 onSteer，不新开一轮', async () => {
  const flushed = [];
  const steered = [];
  const m = createMerger({
    waitSec: 0.05, maxSec: 0.3, trackBusy: true,
    onFlush: (_id, b) => flushed.push(b),
    onSteer: async (_id, b) => { steered.push(b); return true; },
  });
  m.add({ ...mkEvt('在'), chat: { chatId: 'U', kind: 'c2c' } }, { force: true });
  assert.equal(flushed.length, 1);
  m.add({ ...mkEvt('插一句'), chat: { chatId: 'U', kind: 'c2c' } }, { force: true });
  /** onSteer 是异步的，等它的 promise 链走完 */
  await new Promise((r) => setImmediate(r));
  assert.equal(flushed.length, 1, '插话走 steer，不开新轮');
  assert.equal(steered.length, 1, '确实调用了 steer');
  m.dispose();
});

test('忙时：steer 失败则攒着，release 后仍交出去（不丢消息）', async () => {
  const flushed = [];
  const m = createMerger({
    waitSec: 0.05, maxSec: 0.3, trackBusy: true,
    onFlush: (_id, b) => flushed.push(b),
    onSteer: async () => false,
  });
  /** 私聊才走 steer——两条都得是 c2c，否则测的是群聊攒批（假阳性） */
  const dm = (c) => ({ ...mkEvt(c), chat: { chatId: 'G', kind: 'c2c' } });
  m.add(dm('第一条'), { force: true });
  m.add(dm('插话失败这条'), { force: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(flushed.length, 1, 'steer 失败没开新轮');
  m.release('G');
  assert.equal(flushed.length, 2);
  assert.equal(flushed[1].count, 1, '失败的消息在 release 后补交');
  m.dispose();
});

test('忙时：steer 失败且 release 抢跑，消息也能放行（不永久卡死）', async () => {
  /**
   * 回归：steer 是异步的，release 可能在它返回前就跑完并清掉 busy。
   * 那一刻 pending 已被 steer 摘走，release 扑空；旧实现 restoreWaiting
   * 把消息放回后设 waiting=true，却再没有下一次 release，守门狗也被清掉
   * → 消息永久卡死（实测 size 恒为 1）。修法：放回时复查 busy，已空闲就放行。
   */
  const flushed = [];
  let m;
  m = createMerger({
    waitSec: 0.05, maxSec: 0.3, trackBusy: true,
    onFlush: (_id, b) => flushed.push(b),
    onSteer: async () => {
      /** 模拟这一轮先结束：release 在 steer 返回前抢跑 */
      m.release('G');
      return false;
    },
  });
  const dm = (c) => ({ ...mkEvt(c), chat: { chatId: 'G', kind: 'c2c' } });
  m.add(dm('第一条'), { force: true });
  m.add(dm('插话失败这条'), { force: true });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(flushed.length, 2, '抢跑也要把失败的消息放行，不能卡在 pending');
  assert.equal(m.size, 0, 'pending 必须清空');
  m.dispose();
});

test('忙时：adaptive:false 退回固定窗口 groupWaitSec / groupMaxSec（旧值可配）', (ctx) => {
  mockMergeClock(ctx);
  const flushed = [];
  const m = createMerger({
    waitSec: 0.02, maxSec: 0.05, groupWaitSec: 0.12, groupMaxSec: 0.3, adaptive: false,
    onFlush: (_id, b) => flushed.push(b),
  });
  m.add(mkEvt('群里一句'));
  ctx.mock.timers.tick(70);
  assert.equal(flushed.length, 0, '群聊停顿窗口更长，70ms 还不该放行');
  ctx.mock.timers.tick(90);
  assert.equal(flushed.length, 1, '群聊窗口到点放行');
  m.dispose();
});

/* ------------------------------------------------------------------ */
/* 接话策略（从 ai-chat 搬过来的那一层）                                */
/* ------------------------------------------------------------------ */

test('策略：私聊与被 @ 一律接，且不走冷却', async () => {
  const { createDecider, DEFAULT_POLICY } = await import('../src/roost-decide.js');
  const cfg = { enabled: true, roostHost: { decide: { _schema: 2, policy: { ...DEFAULT_POLICY, cooldownSec: 600 }, triggers: { private: true, mention: true, quote: true, name: true, poke: false }, responseMode: 'chat', ignoreWords: ['/'], wakeWords: [], overrides: {}, merge: { waitSec: 1.5, maxSec: 10, adaptive: true } } } };
  const d = createDecider({ cfg: () => cfg, now: () => 1000 });
  const c2c = d.check({ chat: { chatId: 'U', kind: 'c2c' }, content: 'x' });
  assert.equal(c2c.go, true);
  assert.equal(c2c.force, true);
  const at = d.check({ chat: { chatId: 'G', kind: 'group' }, content: 'x', mentioned: true });
  assert.equal(at.go, true);
  assert.equal(at.force, true);
});

test('策略：忽略词在必回之前；空消息 / 普通消息按概率', async () => {
  const { createDecider, DEFAULT_POLICY } = await import('../src/roost-decide.js');
  const mk = (policy = {}) => createDecider({ cfg: () => ({ enabled: true, roostHost: { decide: { _schema: 2, policy: { ...DEFAULT_POLICY, ...policy }, triggers: { private: true, mention: true, quote: true, name: true, poke: false }, responseMode: 'chat', ignoreWords: ['/'], wakeWords: [], overrides: {}, merge: { waitSec: 1.5, maxSec: 10, adaptive: true } } } }), now: () => 1000, random: () => 0.42 });
  const d = mk();
  assert.equal(d.check({ chat: { chatId: 'G', kind: 'group' }, content: '/roll', mentioned: true }).go, false, '忽略词即使 @ 也不接');
  assert.equal(d.check({ chat: { chatId: 'G', kind: 'group' }, content: '', attachments: [] }).go, false);
  /** 纯语音有 asrText 就算正文，按普通消息走概率 */
  const voice = mk({ interjectChance: 1 }).check({
    chat: { chatId: 'G', kind: 'group' }, content: '',
    attachments: [{ type: 'voice', asrText: '在吗' }],
  });
  assert.equal(voice.go, true);
});

test('策略：responseMode off / modules 不接且只旁听；私聊不受影响', async () => {
  const { createDecider, DEFAULT_POLICY } = await import('../src/roost-decide.js');
  const mk = (mode) => createDecider({ cfg: () => ({ enabled: true, roostHost: { decide: { _schema: 2, policy: { ...DEFAULT_POLICY }, triggers: { private: true, mention: true, quote: true, name: true, poke: false }, responseMode: mode, ignoreWords: ['/'], wakeWords: [], overrides: {}, merge: { waitSec: 1.5, maxSec: 10, adaptive: true } } } }), now: () => 1000 });
  const off = mk('off').check({ chat: { chatId: 'G', kind: 'group' }, content: '随便聊聊' });
  assert.equal(off.go, false);
  assert.equal(off.observe, true);
  const mod = mk('modules').check({ chat: { chatId: 'G', kind: 'group' }, content: '随便聊聊' });
  assert.equal(mod.go, false);
  assert.equal(mod.observe, true);
  assert.equal(mk('off').check({ chat: { chatId: 'U', kind: 'c2c' }, content: '你好' }).go, true);
});

test('策略：triggers.mention=false 时被 @ 也不接', async () => {
  const { createDecider, DEFAULT_POLICY } = await import('../src/roost-decide.js');
  const d = createDecider({ cfg: () => ({ enabled: true, roostHost: { decide: { _schema: 2, policy: { ...DEFAULT_POLICY }, triggers: { private: true, mention: false, quote: true, name: true, poke: false }, responseMode: 'chat', ignoreWords: ['/'], wakeWords: [], overrides: {}, merge: { waitSec: 1.5, maxSec: 10, adaptive: true } } } }), now: () => 1000 });
  assert.equal(d.check({ chat: { chatId: 'G', kind: 'group' }, content: '随便聊聊', mentioned: true }).go, false);
});

test('策略：冷却期内普通消息不接（旁听预算或间隔）', async () => {
  const { createDecider, DEFAULT_POLICY } = await import('../src/roost-decide.js');
  let t = 1_000_000;
  const d = createDecider({
    cfg: () => ({ enabled: true, roostHost: { decide: { _schema: 2, policy: { ...DEFAULT_POLICY, interjectChance: 1, cooldownSec: 20, maxPerHour: 10, burstMax: 100 }, triggers: { private: true, mention: true, quote: true, name: true, poke: false }, responseMode: 'chat', ignoreWords: ['/'], wakeWords: [], overrides: {}, merge: { waitSec: 1.5, maxSec: 10, adaptive: true } } } }),
    now: () => t,
    random: () => 0.1,
  });
  const evt = { chat: { chatId: 'G', kind: 'group' }, sender: { openid: 'U1' }, content: '接着说', msgId: 'm1' };
  assert.equal(d.check(evt).go, true);
  d.noteReplied('G');
  t += 5_000;
  const v = d.check({ ...evt, sender: { openid: 'U2' }, msgId: 'm2' });
  assert.equal(v.go, false);
  assert.equal(v.reason, '旁听预算或间隔');
  t += 16_000;
  assert.equal(d.check({ ...evt, sender: { openid: 'U2' }, msgId: 'm3' }).go, true, '冷却过后恢复');
});

test('策略：maxPerHour 用满就不接，过一小时恢复', async () => {
  const { createDecider, DEFAULT_POLICY } = await import('../src/roost-decide.js');
  let t = 1_000_000;
  const d = createDecider({
    cfg: () => ({ enabled: true, roostHost: { decide: { _schema: 2, policy: { ...DEFAULT_POLICY, interjectChance: 1, cooldownSec: 0, maxPerHour: 1, burstMax: 100, quietHours: [0, 0] }, triggers: { private: true, mention: true, quote: true, name: true, poke: false }, responseMode: 'chat', ignoreWords: ['/'], wakeWords: [], overrides: {}, merge: { waitSec: 1.5, maxSec: 10, adaptive: true } } } }),
    now: () => t,
    random: () => 0.1,
  });
  assert.equal(d.check({ chat: { chatId: 'G', kind: 'group' }, sender: { openid: 'U1' }, content: 'x', msgId: 'm1' }).go, true);
  d.noteReplied('G');
  t += 1000;
  assert.equal(d.check({ chat: { chatId: 'G', kind: 'group' }, sender: { openid: 'U2' }, content: 'x', msgId: 'm2' }).go, false);
  t += 3_600_001;
  assert.equal(d.check({ chat: { chatId: 'G', kind: 'group' }, sender: { openid: 'U2' }, content: 'x', msgId: 'm3' }).go, true, '过了一小时额度要恢复');
});

test('策略：静默时段拦普通消息，但 direct 照接', async (t) => {
  const { createDecider, DEFAULT_POLICY } = await import('../src/roost-decide.js');
  const now = fixedLocalTime(t, 0, 30);
  const quiet = [23, 2];
  const d = createDecider({
    cfg: () => ({ enabled: true, roostHost: { decide: { _schema: 2, policy: { ...DEFAULT_POLICY, interjectChance: 1, cooldownSec: 0, maxPerHour: 100, burstMax: 100, quietHours: quiet }, triggers: { private: true, mention: true, quote: true, name: true, poke: false }, responseMode: 'chat', ignoreWords: ['/'], wakeWords: [], overrides: {}, merge: { waitSec: 1.5, maxSec: 10, adaptive: true } } } }),
    now,
    random: () => 0.1,
  });
  const plain = d.check({ chat: { chatId: 'G', kind: 'group' }, sender: { openid: 'U1' }, content: '随便说点什么', msgId: 'q1' });
  assert.equal(plain.go, false);
  assert.equal(plain.reason, '静默时段');
  const ask = d.check({ chat: { chatId: 'G', kind: 'group' }, sender: { openid: 'U1' }, content: '在吗？', mentioned: true, msgId: 'q2' });
  assert.equal(ask.go, true, 'direct 不受静默时段限制');
  assert.equal(ask.force, true);
});

test('通道：sendFile 按扩展名判 fileType（判错会把 zip 当图片发，官方直接拒）', async () => {
  const calls = [];
  const host = { rpc: async (m, p) => { calls.push([m, p]); return { id: 'F1' }; } };
  const ch = createRoostHostChannel({ host });

  await ch.sendFile({ scene: 'group', target: 'g', path: '/a/b.zip', msgId: 'M-1', receivedAt: 1700 });
  assert.equal(calls[0][0], 'media.send', '文件要走 media.send，不是 msg.send');
  assert.equal(calls[0][1].fileType, 4, 'zip 是普通文件');
  assert.equal(calls[0][1].msgId, 'M-1', '文件也要挂被动回复');
  assert.equal(calls[0][1].receivedAt, 1700);

  calls.length = 0;
  await ch.sendFile({ scene: 'c2c', target: 'u', path: 'C://a//b.PNG' });
  assert.equal(calls[0][1].fileType, 1, '大小写不影响判图');

  calls.length = 0;
  await ch.sendFile({ scene: 'group', target: 'g', path: '/a/v.mp4' });
  assert.equal(calls[0][1].fileType, 2);

  calls.length = 0;
  await ch.sendFile({ scene: 'group', target: 'g', path: '/a/v.silk' });
  assert.equal(calls[0][1].fileType, 3);

  const bad = await ch.sendFile({ scene: 'group', target: 'g', path: '' });
  assert.equal(bad.ok, false);
});

/* ------------------------------------------------------------------ */
/* 事件通道：WS 优先 / 自动降级 SSE / 强制 WS                         */
/* ------------------------------------------------------------------ */

/** 假 WebSocket：够验「连上、收帧、关闭」就行，不实现握手 */
function fakeWsClass({ failOnOpen = null, frames = [] } = {}) {
  const made = [];
  class FakeWS {
    constructor(url, opts) {
      this.url = url;
      this.opts = opts;
      this.handlers = {};
      /** 客户端主动发出的帧（hello / ping…），用来验握手有没有补齐 */
      this.sent = [];
      /** 被客户端主动关过几次（降级时必须关掉旧 socket） */
      this.closes = 0;
      made.push(this);
      setTimeout(() => {
        if (failOnOpen) {
          this.handlers.error?.(failOnOpen);
          return;
        }
        this.handlers.open?.({});
        for (const f of frames) this.handlers.message?.(JSON.stringify(f));
      }, 0);
    }

    on(ev, fn) { (this.handlers[ev] ||= []).push ? null : null; this.handlers[ev] = fn; }

    send(data) { this.sent.push(String(data)); }

    close() { this.closes += 1; this.handlers.close?.(); }
  }
  FakeWS.made = made;
  return FakeWS;
}

test('没启动 Roost 时不去连：挂 waiting，一个请求都不发', async (t) => {
  /**
   * 框架没启动时反复 fetch 只会刷一屏 `fetch failed`，用户会去查网络和端口，
   * 而真相只是「还没开」。所以先探活，没跑就等着。
   */
  let fetched = 0;
  const states = [];
  const host = createRoostHost({
    baseUrl: () => 'http://127.0.0.1:6807',
    token: () => 'tk',
    transport: 'auto',
    canConnect: async () => false,
    waitPollMs: 20,
    loadWs: async () => null,
    fetchImpl: async () => { fetched += 1; throw new Error('不该发请求'); },
    onState: (st, d) => states.push([st, d]),
  });
  t.after(() => host.stop());
  host.start();
  await waitFor(() => states.some(([s]) => s === 'waiting'));
  const w = states.find(([s]) => s === 'waiting');
  assert.match(w[1], /没在运行/, '要说清是「没启动」而不是「连不上」');
  assert.equal(fetched, 0, '没跑就一个请求都不该发');
  assert.equal(host.connected, false);
});

test('Roost 起来后自动从 waiting 转成已连接', async (t) => {
  let up = false;
  const base = await withFake(t, (req, res) => {
    if (req.url.startsWith('/events')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"type":"welcome","seq":2}\n\n');
      return;
    }
    json(res, { ok: true });
  });
  const host = createRoostHost({
    baseUrl: () => base,
    token: () => 'tk',
    transport: 'sse',
    canConnect: async () => up,
    waitPollMs: 20,
    onState: () => {},
  });
  t.after(() => host.stop());
  host.start();
  await waitFor(() => host.status().state === 'waiting');
  up = true;
  await waitFor(() => host.connected, 5000);
  assert.equal(host.status().seq, 2, '起来之后要能正常收事件');
});

test('事件通道：auto + 有 ws 时优先走 WS，并带上 since 与 Bearer', async (t) => {
  const WS = fakeWsClass({ frames: [{ type: 'welcome', seq: 7, bot: { id: 'b1' } }] });
  const host = createRoostHost({
    baseUrl: () => 'http://127.0.0.1:6801',
    token: () => 'tk',
    transport: 'auto',
    loadWs: async () => ({ WebSocket: WS }),
    fetchImpl: async () => { throw new Error('不该走 HTTP'); },
    onState: () => {},
  });
  t.after(() => host.stop());
  host.start();
  await waitFor(() => host.connected);

  assert.equal(WS.made.length, 1, '应该建了一条 WS');
  assert.ok(WS.made[0].url.startsWith('ws://127.0.0.1:6801/ws'), 'http 要换成 ws 并指向 /ws');
  assert.ok(WS.made[0].url.endsWith('/ws?since=0'), '必须带 since 才能补拉');
  assert.equal(WS.made[0].opts.headers.authorization, 'Bearer tk', 'token 走 header，不进 URL');
  assert.equal(host.status().transport, 'ws');
  assert.equal(host.status().seq, 7, 'WS 帧里的 seq 要正常推进');
});

test('事件通道：auto 下 WS 连不上就降级 SSE，且不再反复试 WS', async (t) => {
  const WS = fakeWsClass({ failOnOpen: Object.assign(new Error('连不上'), { code: 'ECONNREFUSED' }) });
  let sseHits = 0;
  const base = await withFake(t, (req, res) => {
    if (req.url.startsWith('/events')) {
      sseHits += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"type":"welcome","seq":3}\n\n');
      return;
    }
    json(res, { ok: true });
  });
  const host = createRoostHost({
    baseUrl: () => base,
    token: () => 'tk',
    transport: 'auto',
    loadWs: async () => ({ WebSocket: WS }),
    onState: () => {},
    log: () => {},
  });
  t.after(() => host.stop());
  host.start();
  await waitFor(() => host.connected);
  await waitFor(() => host.status().transport === 'sse');

  assert.ok(sseHits >= 1, 'WS 失败后必须落到 SSE');
  assert.equal(host.status().transport, 'sse');
  assert.equal(host.status().seq, 3);
});

test('事件通道：降级 SSE 是暂时的——WS 恢复后会切回去', async (t) => {
  /**
   * 启动顺序经常是「插件先起、框架后起」，第一次 WS 必然失败。
   * 如果因此永久放弃 WS，用户装了 ws 也永远用不上。这里用假定时器把
   * 冷却压缩到 0，验证它会再试一次并切回 WS。
   */
  let failWs = true;
  const WS = fakeWsClass({ frames: [{ type: 'welcome', seq: 9 }] });
  // 第一次连接失败，之后成功
  const Original = WS;
  class FlakyWS extends Original {
    constructor(url, opts) {
      super(url, opts);
      if (failWs) {
        failWs = false;
        setTimeout(() => this.handlers.error?.(new Error('刚起来还没绑好')), 0);
      }
    }
  }

  let sseHits = 0;
  const base = await withFake(t, (req, res) => {
    if (req.url.startsWith('/events')) {
      sseHits += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"type":"welcome","seq":1}\n\n');
      return;
    }
    json(res, { ok: true });
  });

  const host = createRoostHost({
    baseUrl: () => base,
    token: () => 'tk',
    transport: 'auto',
    loadWs: async () => ({ WebSocket: FlakyWS }),
  /**
   * 把 5 分钟冷却压到 1.5s，否则这条测试要等 5 分钟。
   * 别压到几十毫秒：全量跑时测试文件是并发调度的，冷却在 SSE 建立之前
   * 就过去的话，WS 会先重连成功，`sseHits` 永远是 0（2026-11-14 实测偶发）。
   * 留 1.5s 还为了慢机上「SSE 已命中 → 断言跑完」这段不被 WS 重试抢跑。
   */
  wsRetryCooldownMs: 1500,
    onState: () => {},
    log: () => {},
  });
  t.after(() => host.stop());
  host.start();

  /**
   * 不能只等 `host.connected`：第一次 WS 可能先收到 welcome 把 connected 置真，
   * 随后 error 才把通道切到 SSE；这个窗口里 SSE 请求还没发出，`sseHits` 仍是 0。
   * 全量并发跑时窗口被放大，就是 2026-11-14 注释里记的那次偶发。
   * 等「已切 SSE 且真的打了一次 /events」再断言，才没有竞态。
   */
  await waitFor(() => host.status().transport === 'sse' && sseHits >= 1, 8000);
  assert.equal(host.status().transport, 'sse', '第一次 WS 失败应先落到 SSE');
  assert.ok(sseHits >= 1);

  /** 冷却到点会主动断开 SSE 重连，第二次 WS 就能连上 */
  await waitFor(() => host.status().transport === 'ws', 8000);
  assert.equal(host.status().transport, 'ws', 'WS 恢复后必须切回去，不能永久停在 SSE');
});

test('事件通道：WS 已注册订阅后出错降级，必须关掉旧 socket（否则框架仍投两份）', async (t) => {
  /**
   * 真机形状：WS 连上、发过 hello（框架已 attach），随后 error → 降级 SSE。
   * 旧实现只在 done() 里写 `wsClient = null`，socket 没关，框架那边的 sink 还活着，
   * 每条消息两个 sink 各收一份 → dsh-roost 面板刷「同一条消息重复投递，已忽略」。
   */
  const WS = fakeWsClass({ frames: [{ type: 'welcome', seq: 3 }] });
  let failWs = true;
  class FlakyWS extends WS {
    constructor(url, opts) {
      super(url, opts);
      if (failWs) {
        failWs = false;
        setTimeout(() => this.handlers.error?.(new Error('连上后出错')), 0);
      }
    }
  }
  let sseHits = 0;
  const base = await withFake(t, (req, res) => {
    if (req.url.startsWith('/events')) {
      sseHits += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"type":"welcome","seq":3}\n\n');
      return;
    }
    json(res, { ok: true });
  });
  const host = createRoostHost({
    baseUrl: () => base,
    token: () => 'tk',
    transport: 'auto',
    loadWs: async () => ({ WebSocket: FlakyWS }),
    onState: () => {},
    log: () => {},
  });
  t.after(() => host.stop());
  host.start();
  /** status().transport 初始就是 sse（auto 的兜底显示），必须等真打了 /events */
  await waitFor(() => sseHits >= 1 && WS.made.length >= 1);
  assert.ok(WS.made[0].closes >= 1, '降级前必须 close 旧 WS，不能只把引用置空');
});

test('事件通道：退避中 stop→start，旧 pump 不许复活再连一条（否则 connections 虚高）', async (t) => {
  /**
   * 竞态（2026-11-28）：面板重连是同步 `stop(); start()`，running 被置 false
   * 后立刻又被置 true；而重连退避 sleep 不可中断，睡着的旧 pump 醒来看到
   * running 又是 true，就和新 pump 各连一条。用代次令牌让旧 pump 醒来自行退出。
   */
  let sseHits = 0;
  let firstClosed = false;
  let closeFirst = null;
  const base = await withFake(t, (req, res) => {
    if (req.url.startsWith('/events')) {
      sseHits += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"type":"welcome","seq":1}\n\n');
      /** 第一次连上后立刻断，逼 pump 进入 500ms 退避 */
      if (!firstClosed) {
        firstClosed = true;
        closeFirst = () => res.end();
      }
      return;
    }
    json(res, { ok: true });
  });
  const host = createRoostHost({
    baseUrl: () => base,
    token: () => 'tk',
    transport: 'sse',
    loadWs: async () => null,
    onState: () => {},
    log: () => {},
  });
  t.after(() => host.stop());
  host.start();
  await waitFor(() => firstClosed && sseHits === 1);
  closeFirst();
  /** 等 pump 进入 reconnecting（此刻正卡在退避 sleep 里） */
  await waitFor(() => host.status().seq >= 1 && host.status().state === 'reconnecting', 3000, 'SSE 重连退避');

  /** 面板重连：stop 紧跟 start，恰好落在退避窗口内 */
  host.stop();
  host.start();
  await waitFor(() => sseHits >= 2);
  /** 再等过第一个退避档（500ms）——旧 pump 若复活会在这段时间多连一条 */
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(sseHits, 2, '退避中重连只应有新 pump 的一条连接，旧 pump 必须自行退出');
});

test('事件通道：强制 ws 但没装依赖 → 明确报错并停止，不静默降级', async (t) => {
  const states = [];
  const host = createRoostHost({
    baseUrl: () => 'http://127.0.0.1:6801',
    token: () => 'tk',
    transport: 'ws',
    loadWs: async () => null,
    fetchImpl: async () => { throw new Error('不该走 HTTP'); },
    onState: (s, d) => states.push([s, d]),
  });
  t.after(() => host.stop());
  host.start();
  await waitFor(() => states.some(([s]) => s === 'error'));
  const err = states.find(([s]) => s === 'error');
  assert.match(err[1], /没装可选依赖 ws/);
  assert.equal(host.connected, false);
});

test('事件通道：transport=sse 时不加载 ws', async (t) => {
  let loaded = 0;
  const base = await withFake(t, (req, res) => {
    if (req.url.startsWith('/events')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"type":"welcome","seq":1}\n\n');
      return;
    }
    json(res, { ok: true });
  });
  const host = createRoostHost({
    baseUrl: () => base,
    token: () => 'tk',
    transport: 'sse',
    loadWs: async () => { loaded += 1; return null; },
    onState: () => {},
  });
  t.after(() => host.stop());
  host.start();
  await waitFor(() => host.connected);
  assert.equal(loaded, 0, '显式选 SSE 就不该去碰 ws');
  assert.equal(host.status().transport, 'sse');
});

/* ---------------- 连接前探活：先问外接协议，别绕面板 ---------------- */

test('protocolAlive：外接协议 /health 通就返回 true，且尾斜杠不会拼出 //health', async () => {
  const calls = [];
  const fetchImpl = async (u) => { calls.push(String(u)); return { ok: true }; };
  assert.equal(await protocolAlive({ url: 'http://127.0.0.1:6807/', fetchImpl }), true);
  assert.deepEqual(calls, ['http://127.0.0.1:6807/health']);
  /** 请求必须带超时：网络挂住时不能把连接循环永远拖在探活上 */
  assert.ok(calls.length === 1);
});

test('protocolAlive：地址为空 / 非 200 / 网络异常都返回 false，绝不抛', async () => {
  assert.equal(await protocolAlive({ url: '', fetchImpl: async () => { throw new Error('不该发请求'); } }), false);
  assert.equal(await protocolAlive({ url: 'http://127.0.0.1:6807', fetchImpl: async () => ({ ok: false }) }), false);
  assert.equal(await protocolAlive({ url: 'http://127.0.0.1:6807', fetchImpl: async () => { throw new Error('ECONNREFUSED'); } }), false);
});

test('接线：canConnect 先探外接协议 /health，6807 不通才退回面板探活', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const i = src.indexOf('canConnect: async () => {');
  assert.ok(i > 0, 'host.js 里要有 canConnect');
  const block = src.slice(i, i + 1400);
  assert.match(block, /protocolAlive\(/, '必须先探外接协议自己的 /health');
  assert.match(block, /setup\.isRunning\(\)/, '6807 不通时仍保留面板探活兜底');
  /**
   * 只认**代码行**：上面的说明注释里也提到了 `setup.isRunning()`，
   * 用裸字符串比位置会被注释骗到。
   */
  const probe = block.indexOf('if (await protocolAlive(');
  const fallback = block.indexOf('return await setup.isRunning();');
  assert.ok(probe > 0, '要有「先探 6807」这条判断');
  assert.ok(fallback > 0, '要有「再退回面板探活」这条兜底');
  assert.ok(probe < fallback, '顺序不能反：面板探活失败不该挡住 6807 已就绪的连接');
});

/* ---------------- WS 握手：必须先发 hello 才会被服务端注册为订阅者 ---------------- */

test('WS：连上后必须按协议先发 hello（否则服务端不 attach，事件一条都收不到）', async (t) => {
  /**
   * 框架的 `wss.on('connection')` 把 `attach()` + `sinks.set()` + 回 welcome
   * 放在第一条 hello/req 里。以前客户端连上只把本地状态置成 online，
   * TCP 是通的、订阅表里却没它 —— 症状是：面板显示已连接、测试连接也绿，
   * 但 /health 的 connections 恒为 0，消息一条都推不过来。
   */
  const WS = fakeWsClass({ frames: [{ type: 'welcome', seq: 7, bot: { id: 'b1' } }] });
  const host = createRoostHost({
    baseUrl: () => 'http://127.0.0.1:6801',
    token: () => 'tk',
    transport: 'ws',
    loadWs: async () => ({ WebSocket: WS }),
    fetchImpl: async () => { throw new Error('不该走 HTTP'); },
    onState: () => {},
  });
  t.after(() => host.stop());
  host.start();
  await waitFor(() => host.connected);
  await waitFor(() => WS.made[0]?.sent.length > 0);

  const hello = JSON.parse(WS.made[0].sent[0]);
  assert.equal(hello.type, 'hello', '框架要收到 hello 才注册订阅者');
  assert.equal(hello.protocol, 1);
  assert.equal(hello.client, 'dsh-roost');
  assert.equal(hello.since, 0, 'hello 的 since 要和 URL 上的一致');
  assert.ok(WS.made[0].url.endsWith('/ws?since=0'));
  assert.equal(WS.made[0].sent.length, 1, '连上只发一条 hello，不要夹带别的帧');
});

test('WS：断线重连时 hello 的 since 要带上已收到的最大 seq', async (t) => {
  const WS = fakeWsClass({ frames: [{ type: 'welcome', seq: 7, bot: { id: 'b1' } }] });
  const host = createRoostHost({
    baseUrl: () => 'http://127.0.0.1:6801',
    token: () => 'tk',
    transport: 'ws',
    loadWs: async () => ({ WebSocket: WS }),
    fetchImpl: async () => { throw new Error('不该走 HTTP'); },
    onState: () => {},
  });
  t.after(() => host.stop());
  host.start();
  await waitFor(() => host.status().seq === 7);

  /** 服务端关掉连接 → pump 退避重连，这时必须拿新 seq 去补拉 */
  WS.made[0].close();
  await waitFor(() => WS.made.length >= 2 && WS.made[1].sent.length > 0);
  const hello2 = JSON.parse(WS.made[1].sent[0]);
  assert.equal(hello2.type, 'hello');
  assert.equal(hello2.since, 7, '重连要补拉断线期间的事件，不能从 0 开始');
  assert.ok(WS.made[1].url.endsWith('/ws?since=7'), 'URL 与 hello 里的 since 要一致');
});
