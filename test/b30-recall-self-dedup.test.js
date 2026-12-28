/**
 * 批30（264）：【可能有关的旧事】排除本轮消息自身（消除自我回声重复注入）。
 *
 * 验证层级：
 *   1. 纯函数 `filterCurrentHits`（src/recent-rows.js）：eventIds 精确剔除（短句也生效）
 *      + bodyText 正文去重（复用 inBody / DEDUP_MIN_CHARS=4 防误剔）+ 预览路径零变化 + 脏数据；
 *   2. 真实渲染段提取执行：从 src/host.js `memoryDynamic` 抽出 hitSec 代码块，用真
 *      `filterCurrentHits` 与真 `memoryLines` 跑，验证全滤光无孤立标题 / 预览原样渲染；
 *   3. 源码接线（stripComments 后的 ts-src/host.ts 与 build 产物 src/host.js）；
 *   4. 宿主级端到端：真实宿主 apply + 假 SSE 网关入站（不触真实 AI/QQ/embedding/rerank），
 *      查 /mind（st.hits 与 memoryDynamicText）与 /memory/recall-preview（dry 原始召回）。
 */

import { applyOfflineHost } from './offline-host.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { toolScope } from './d2-tool-scope.js';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import * as recentRows from '../src/recent-rows.js';
import { memoryLines } from '../src/memory-line.js';

const { inBody, normText, DEDUP_MIN_CHARS } = recentRows;

const noop = () => {};
const noopOff = () => noop;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OWNER = 'owner_openid_264_recall_self_dedup';

/** 剥掉块注释与行注释（保留字符串字面量），与 test/review-model.test.js 同款 */
function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 2;
      out += ' ';
      continue;
    }
    if (c === '/' && d === '/') {
      const end = src.indexOf('\n', i + 2);
      if (end < 0) break;
      i = end;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      out += c;
      i += 1;
      while (i < n) {
        const ch = src[i];
        out += ch;
        i += 1;
        if (ch === '\\' && i < n) {
          out += src[i];
          i += 1;
          continue;
        }
        if (ch === quote) break;
      }
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

function fch(hits, opts) {
  assert.equal(typeof recentRows.filterCurrentHits, 'function', 'recent-rows.js 必须导出 filterCurrentHits');
  return recentRows.filterCurrentHits(hits, opts);
}

/* ---------------- 1. 纯函数 filterCurrentHits ---------------- */

test('eventIds 命中当前 payload.id 剔除；合并行仅含 payload.eventIds 之一（不含 id）也剔除，不改入参', () => {
  const hits = [
    { id: 'j1', eventIds: ['EV-B', 'EV-A'], text: '第一条合并进来的话' },
    { id: 'j2', eventIds: ['EV-A'], text: '只有 eventIds 含当前 payload.id' },
    { id: 'j3', eventIds: ['EV-C'], text: '别的会话或别轮的正常旧事' },
  ];
  const snapshot = JSON.stringify(hits);
  const out = fch(hits, { currentEventIds: ['MSG-1', ' EV-A '], bodyText: '' });
  assert.deepEqual(out.map((h) => h.id), ['j3']);
  assert.equal(JSON.stringify(hits), snapshot, '纯函数不得改写入参数组/行');
});

test('不带 eventIds / 空数组 / null 的历史行不因缺 id 被一刀切删光；空白当前 id 不误匹配', () => {
  const hits = [
    { id: 'old1', text: '去年冬天一起去哈尔滨看冰灯' },
    { id: 'old2', eventIds: [], text: '前年春天在杭州西湖边散步' },
    { id: 'old3', eventIds: null, text: '秋天爬香山的约定' },
    { id: 'old4', eventIds: ['', '   '], text: '历史行里空字符串 id 不能撞上空白当前 id' },
  ];
  const out = fch(hits, { currentEventIds: [null, undefined, '', '   '], bodyText: '' });
  assert.deepEqual(out.map((h) => h.id), ['old1', 'old2', 'old3', 'old4']);
});

test('极短当前消息（「好」长度 < DEDUP_MIN_CHARS）只要 eventIds 匹配仍被精确剔除', () => {
  assert.ok(DEDUP_MIN_CHARS >= 2 && '好'.length < DEDUP_MIN_CHARS);
  const hits = [
    { id: 'j1', eventIds: [12345], text: '好' },
    { id: 'j2', eventIds: ['EV-OLD'], text: '好' },
  ];
  const out = fch(hits, { currentEventIds: [12345, 'MSG-X'], bodyText: '好' });
  assert.deepEqual(out.map((h) => h.id), ['j2'], 'eventIds 剔除不受最小字数限制，另一句「好」不误伤');
});

test('bodyText 正文去重：仅差换行/空格/缩进剔除；>=4 字子串命中按 inBody 语义剔除', () => {
  const raw = '我们下个月去青峰岭露营看流星';
  const hits = [
    { id: 'j1', text: `  我们下个月\n  去青峰岭露营\t 看流星  ` },
    { id: 'j2', text: '下个月去青峰岭' },
    { id: 'j3', text: '周五晚上记得带相机和三脚架' },
  ];
  const out = fch(hits, { currentEventIds: [], bodyText: `你说的是：${raw}，对吧？` });
  assert.deepEqual(out.map((h) => h.id), ['j3']);
  assert.equal(normText(hits[0].text), normText(raw), '测试前提：normText 后相同');
});

test('短于 DEDUP_MIN_CHARS 的无关历史行保留（防误剔历史同词短句）', () => {
  const bodyText = '好呀我们今天聊了很久';
  const hits = [
    { id: 'h1', text: '好' },
    { id: 'h2', text: '好呀' },
    { id: 'h3', text: '今天聊了很久' },
  ];
  const out = fch(hits, { currentEventIds: [], bodyText });
  assert.ok(inBody('好', normText(bodyText)) === false && inBody('好呀', normText(bodyText)) === false);
  assert.deepEqual(out.map((h) => h.id), ['h1', 'h2'], '「好」「好呀」<4 字不剔；「今天聊了很久」>=4 字按 inBody 剔');
});

test('bodyText 为空串（面板预览 / memoryStatic）：只按 currentEventIds 过滤，不做正文去重', () => {
  const hits = [
    { id: 'a', eventIds: ['EV-1'], text: '当前消息原文一模一样' },
    { id: 'b', eventIds: ['EV-9'], text: '当前消息原文一模一样' },
    { id: 'c', text: '当前消息原文一模一样' },
  ];
  const preview = fch(hits, { bodyText: '' });
  assert.deepEqual(preview.map((h) => h.id), ['a', 'b', 'c'], '不传 currentEventIds 时预览原样保留');
  const filtered = fch(hits, { currentEventIds: ['EV-1'], bodyText: '' });
  assert.deepEqual(filtered.map((h) => h.id), ['b', 'c'], '只按 id 剔，不因文本相同剔掉无 id 交集行');
});

test('脏数据不抛异常：h.text 为 null/undefined/空串/数字、h 为非对象、hits 非数组', () => {
  const dirty = [
    { id: 'n1', text: null, eventIds: null },
    { id: 'n2', text: undefined },
    { id: 'n3', text: '' },
    { id: 'n4', text: 0, eventIds: [0] },
    { id: 'ok', text: '正常的一句历史回忆' },
    null,
    undefined,
    42,
    'string-row',
  ];
  let out;
  assert.doesNotThrow(() => { out = fch(dirty, { currentEventIds: [null, {}], bodyText: '正常的一句历史回忆' }); });
  assert.deepEqual(out.map((r) => r.id), ['n1', 'n2', 'n3', 'n4']);
  assert.doesNotThrow(() => {
    assert.deepEqual(fch(null), []);
    assert.deepEqual(fch(undefined), []);
    assert.deepEqual(fch('abc', { currentEventIds: 'EV-1' }), []);
  });
  assert.deepEqual(fch([{ id: 'x', eventIds: ['EV-1'], text: 'x' }], { currentEventIds: 'EV-1' }).length, 1,
    '非数组 currentEventIds 被忽略而不抛错');

  const evilToString = { toString() { throw new Error('bad toString'); } };
  const nonCallableToString = { toString: 1, valueOf: 2 };
  const badProxy = new Proxy({}, { get() { throw new Error('trap'); } });
  const dirtyRows = () => ([
    { id: 'e1', eventIds: [evilToString, nonCallableToString, Symbol('s')], text: null },
    { id: 'e2', eventIds: [badProxy], text: { toString: 1 } },
    { id: 'keep', eventIds: ['EV-OK'], text: '正常保留的历史行' },
  ]);
  assert.doesNotThrow(() => {
    const out = fch(dirtyRows(), {
      currentEventIds: [evilToString, nonCallableToString, Symbol('s2'), 'EV-1'],
      bodyText: '正常保留的历史行',
    });
    assert.deepEqual(out.map((r) => r.id), ['e1', 'e2'], '抛错型 id 不炸；正常 bodyText 仍把「正常保留的历史行」正文去重');
    const badBody = fch(dirtyRows(), { currentEventIds: ['EV-1'], bodyText: { toString: 1 } });
    assert.deepEqual(badBody.map((r) => r.id), ['e1', 'e2', 'keep'], 'bodyText 本身畸形时安全退回空串、不抛错');
  });
});

test('幂等与双保险：onInbound（ids+bodyText）→ memoryDynamic（仅 bodyText）二次过滤结果不变', () => {
  const opts1 = { currentEventIds: ['EV-SELF'], bodyText: '本轮这句原话很长不会被误剔吧' };
  const hits = [
    { id: 's', eventIds: ['EV-SELF'], text: '好' },
    { id: 'm', eventIds: [], text: '本轮这句原话' },
    { id: 'k', eventIds: ['EV-KEEP'], text: '去年秋天在香山看过红叶' },
  ];
  const once = fch(hits, opts1);
  const twice = fch(once, { bodyText: opts1.bodyText });
  assert.deepEqual(once.map((h) => h.id), ['k']);
  assert.deepEqual(twice, once);
});

/* ---------------- 2. 提取 src/host.js 真实 hitSec 渲染代码段执行 ---------------- */

function runRealHitSec(stHits, bodyText) {
  const js = stripComments(readFileSync(new URL('../src/host.js', import.meta.url), 'utf8'));
  const dynStart = js.indexOf('function memoryDynamic(');
  assert.ok(dynStart > 0, 'src/host.js 找得到 memoryDynamic');
  const h0 = js.indexOf("let hitSec = '';", dynStart);
  const h1 = js.indexOf('let idxSec', h0);
  assert.ok(h0 > dynStart && h1 > h0, 'src/host.js 找得到 hitSec 代码段');
  const code = js.slice(h0, h1);
  // 直接执行宿主真实代码块（非测试内重写），注入真实 filterCurrentHits 与 memoryLines
  const fn = new Function(
    'st', 'bodyText', 'bucket', 'chatId', 'filterCurrentHits', 'memoryLines',
    `${code}\nreturn hitSec;`,
  );
  return { code, hitSec: fn({ hits: stHits }, bodyText, 'member', 'chat-1', recentRows.filterCurrentHits, memoryLines) };
}

test('真实 hitSec 渲染段：全部命中被正文过滤后不出现「【可能有关的旧事】」孤立标题或空行', () => {
  const bodyText = '本轮刚发的长句原话在这里';
  const selfOnly = [{ at: Date.now(), chatId: 'chat-1', role: 'user', text: bodyText }];
  const { code, hitSec } = runRealHitSec(selfOnly, bodyText);
  assert.ok(code.includes('filterCurrentHits'), '真实 hitSec 代码段里调用了 filterCurrentHits（非注释）');
  assert.equal(hitSec, '', '全部被过滤时 hitSec 必须是空串（无标题、无换行）');
  assert.ok(!hitSec.includes('【可能有关的旧事】'));

  const mixed = [...selfOnly, { at: Date.now() - 86400000, chatId: 'chat-1', role: 'user', text: '昨天说明天想去爬山' }];
  const partial = runRealHitSec(mixed, bodyText).hitSec;
  assert.ok(partial.startsWith('【可能有关的旧事】\n· '), `有保留行时正常带标题渲染：${partial}`);
  assert.ok(!partial.includes(bodyText), '保留行里不再出现本轮原话');
  assert.ok(partial.includes('昨天说明天想去爬山'));

  assert.equal(runRealHitSec([], bodyText).hitSec, '', 'st.hits 为空时 hitSec 为空');
});

test('真实 hitSec 渲染段：预览路径 bodyText=""（memoryStatic / 面板预览）行为零变化', () => {
  const rows = [{ at: Date.now() - 3600000, chatId: 'chat-1', role: 'user', text: '预览里应照常显示的旧事' }];
  const { hitSec } = runRealHitSec(rows, '');
  assert.ok(hitSec.startsWith('【可能有关的旧事】\n'), '预览 bodyText 空时不做正文去重，标题与行照常输出');
  assert.ok(hitSec.includes('预览里应照常显示的旧事'));
});

/* ---------------- 3. 源码接线（剥注释后检查 ts 与 build 产物） ---------------- */

function assertOnInboundWiring(rawSrc, label) {
  const code = stripComments(rawSrc);
  const iRecall = code.indexOf('const r = await recallFor(chat.chatId, text)');
  assert.ok(iRecall > 0, `${label}: 找得到 onInbound 里的 recallFor(chat.chatId, text)`);
  const iSet = code.indexOf('memState.set(chat.chatId, { deep, hits', iRecall);
  assert.ok(iSet > iRecall, `${label}: 找得到 recallFor 之后的 memState.set(chat.chatId, { deep, hits`);
  const slice = code.slice(iRecall, iSet);

  assert.ok(slice.includes('filterCurrentHits'), `${label}: memState.set 前对 hits 调用了 filterCurrentHits`);
  assert.ok(/hits\s*=\s*filterCurrentHits\(/.test(slice), `${label}: 过滤结果必须写回 hits`);
  assert.match(slice, /filterCurrentHits\(\s*hits\s*,\s*\{[^}]*\bcurrentEventIds\b[^}]*\}\s*\)/, `${label}: filterCurrentHits(hits, ...) 调用参数里必须实传 currentEventIds`);
  assert.ok(slice.includes('payload?.id') && slice.includes('payload.eventIds'), `${label}: currentEventIds 来自 payload.id + payload.eventIds`);
  assert.ok(slice.includes('bodyText'), `${label}: onInbound 同时传了 bodyText 兜底`);
  assert.ok(!slice.includes('recalledStore'), `${label}: 过滤段严禁读写 recalledStore`);
  assert.ok(!slice.includes('journalAdd'), `${label}: 过滤段不改动/重复调用日记写入`);

  // recallFor 定义体本身不挂过滤：面板召回预览（dry）保持原始检索结果
  const r0 = code.indexOf('const recallFor = async');
  assert.ok(r0 > 0, `${label}: 找得到 recallFor 定义`);
  const iSearch = code.indexOf('searchWithShortContext(', r0);
  assert.ok(iSearch > r0, `${label}: recallFor 体内有 searchWithShortContext 检索`);
  const rEnd = code.indexOf('};', iSearch);
  assert.ok(rEnd > iSearch, `${label}: 找得到 recallFor 结束锚点`);
  assert.ok(!code.slice(r0, rEnd).includes('filterCurrentHits'), `${label}: recallFor 原始检索函数内不得调用 filterCurrentHits`);

  const calls = code.match(/\bfilterCurrentHits\b/g) || [];
  assert.equal(calls.length, 3, `${label}: filterCurrentHits 全文恰 3 处（1 import + 2 调用），不多不少`);
}

function assertMemoryDynamicWiring(rawSrc, label) {
  const code = stripComments(rawSrc);
  const d0 = code.indexOf('function memoryDynamic(');
  const d1 = code.indexOf('function sentContextBlock(', d0);
  assert.ok(d0 > 0 && d1 > d0, `${label}: 找得到 memoryDynamic 完整切片`);
  const slice = code.slice(d0, d1);

  const iFilter = slice.indexOf('filterCurrentHits(');
  const iLines = slice.indexOf('memoryLines(');
  assert.ok(iFilter > 0, `${label}: memoryDynamic 内调用了 filterCurrentHits`);
  assert.ok(iLines > iFilter, `${label}: 先 filterCurrentHits 再 memoryLines（不能先拼格式串再 inBody）`);
  assert.match(slice, /filterCurrentHits\(st\.hits,\s*\{\s*bodyText\s*\}\)/, `${label}: 传的是 bodyText 变量本身而非空串`);
  assert.match(slice, /memoryLines\(filteredHits,/, `${label}: memoryLines 接收 filteredHits 而非原始 st.hits`);
  assert.match(slice, /if\s*\(\s*lines\.length\s*\)\s*hitSec\s*=/, `${label}: 保留 lines.length 判空防孤立标题`);
  assert.ok(!slice.includes('recalledStore'), `${label}: memoryDynamic 渲染段不碰 recalledStore`);
}

test('接线：ts-src/host.ts 的 onInbound 在 memState.set 前过滤 hits，recallFor 不改、不碰 recalledStore', () => {
  assertOnInboundWiring(readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8'), 'host.ts');
});

test('接线：build 产物 src/host.js 同步包含 onInbound 过滤与 memoryDynamic 正文去重', () => {
  const js = readFileSync(new URL('../src/host.js', import.meta.url), 'utf8');
  assertOnInboundWiring(js, 'src/host.js');
  assertMemoryDynamicWiring(js, 'src/host.js');
});

test('接线：memoryDynamic 的 st.hits 先经 bodyText 过滤再交 memoryLines，且无孤立标题（ts 与 js）', () => {
  assertMemoryDynamicWiring(readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8'), 'host.ts');
  assertMemoryDynamicWiring(readFileSync(new URL('../src/host.js', import.meta.url), 'utf8'), 'src/host.js');
});

/* ---------------- 4. 宿主级端到端（真 apply + SSE 入站，不触真 AI / QQ / 向量） ---------------- */

async function freePort() {
  return await new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function bootInboundHost(markerText) {
  const fakePort = await freePort();
  const evt = {
    content: markerText, eventId: 'EV-264-SELF-1', msgId: 'MSG-264-SELF-1', at: Date.now(),
    mentioned: true,
    chat: { chatId: 'U264', kind: 'c2c', name: '私聊264' },
    sender: { name: '测试用户', openid: 'U264', uin: '100264' },
    attachments: [], elements: [],
  };
  const roostSrv = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); return; }
    if (u.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(': hi\n\n');
      res.write(`data: ${JSON.stringify({ type: 'welcome', seq: 1 })}\n\n`);
      const t = setTimeout(() => {
        res.write(`data: ${JSON.stringify({ type: 'event', seq: 2, event: 'message', data: evt })}\n\n`);
      }, 20);
      res.on('close', () => clearTimeout(t));
      return;
    }
    if (u.pathname === '/rpc') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let method = '';
        try { method = JSON.parse(body).method; } catch {}
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data: method === 'system.ping' ? { pong: 1 } : {} }));
      });
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise((r) => roostSrv.listen(fakePort, '127.0.0.1', r));

  const dir = mkdtempSync(join(tmpdir(), 'roost-b264-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const hostPort = await freePort();
  writeFileSync(join(data, 'memory.json'), JSON.stringify({
    global: [], chats: {}, meta: { global: {}, chats: {} }, personas: {}, authz: {}, schemaVersion: 2,
  }), 'utf8');
  writeFileSync(join(data, 'config.json'), JSON.stringify({
    server: { port: hostPort, token: '' },
    ownerAliases: [OWNER],
    speakUp: { chatId: OWNER },
    // 不配 memory.embedding / rerank → 纯关键词检索，不加载向量/重排模型
    memory: { enabled: true, hits: 5, consolidateChat: 'consolidate', embedding: null },
    profiles: { enabled: false },
    roostHost: {
      enabled: true, url: `http://127.0.0.1:${fakePort}`, token: '', transport: 'sse',
      merge: { waitSec: 0.01, maxSec: 0.05, groupWaitSec: 0.01, groupMaxSec: 0.05 },
    },
  }), 'utf8');

  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const routes = new Map();
  const cleanups = [];
  const agent = {
    id: 'a1',
    ctx: {
      systemPrompt: { context: noopOff },
      ...toolScope(['qq_send']),
    },
  };
  const svc = {
    create: async () => ({ id: 'w1', sessionId: 's1' }),
    rename: async () => {}, get: () => null, list: () => [{ id: 'w1' }],
    resolveAgent: async () => ({ agent }),
  };
  const ctx = {
    agents: { get: () => agent, list: () => [agent], create: async () => agent },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's2' }) },
    systemPrompt: { context: noopOff },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return noopOff; } },
    config: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    effect: (cb) => { const o = typeof cb === 'function' ? cb() : null; if (typeof o === 'function') cleanups.push(o); return noopOff; },
    on: () => noopOff,
    get: () => svc,
    dataDir: data,
    dir,
  };
  const host = await import(`../src/host.js?b264=${Date.now()}-${Math.random()}`);
  applyOfflineHost(host, ctx);

  const call = async (path, { method = 'GET', body = undefined } = {}) => {
    const key = `/roost/api${String(path).split('?')[0]}`;
    const h = routes.get(key);
    assert.ok(h, `路由没注册：${path}`);
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      end(s) { try { this.body = s ? JSON.parse(s) : null; } catch { this.body = s; } },
    };
    const req = {
      method, url: `/roost/api${path}`, headers: { host: '127.0.0.1:8931' },
      async *[Symbol.asyncIterator]() { if (body !== undefined && body !== null) yield JSON.stringify(body); },
    };
    await h(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    return { status: res.statusCode, body: res.body };
  };

  return {
    call,
    done: async () => {
      for (const c of cleanups) { try { c(); } catch {} }
      await sleep(40);
      roostSrv.closeAllConnections?.();
      await new Promise((r) => roostSrv.close(() => r()));
      if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = oldEnv;
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    },
  };
}

test('宿主端到端：本轮入站照写日记、recallFor dry 预览原样返回，但 st.hits 与【可能有关的旧事】不含自回声', async () => {
  const markerText = 'CHAINT264青峰岭露营看流星原话';
  const b = await bootInboundHost(markerText);
  try {
    let mind = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 20000) {
      const r = await b.call('/mind?chatId=U264');
      const round = r.body?.budgets?.memory?.round || 0;
      if (r.body?.scene?.chatId === 'U264' && round >= 1) { mind = r.body; break; }
      await sleep(50);
    }
    assert.ok(mind, '入站后 /mind 应出现 U264 场景且 round >= 1');

    // 1) 日记照记 & recallFor 原始返回不改：dry 预览仍能搜到刚写入的本轮原话
    const prev = await b.call('/memory/recall-preview', {
      method: 'POST', body: { chatId: 'U264', text: markerText },
    });
    assert.equal(prev.status, 200);
    assert.equal(prev.body?.ok, true);
    const rawHits = prev.body?.hits || [];
    assert.ok(
      rawHits.some((h) => String(h.text || '').includes(markerText)),
      `日记必须照记且 recallFor(dry) 返回原始命中（含本轮原话），实际：${JSON.stringify(rawHits)}`,
    );

    // 2) 入站 memState.hits 已剔除本轮自命中
    const stHits = mind.budgets?.memory?.hits || [];
    assert.ok(
      stHits.every((h) => !String(h.text || '').includes(markerText)),
      `st.hits 不得残留本轮原话自命中，实际：${JSON.stringify(stHits)}`,
    );

    // 3) memoryDynamic 预览（不传 bodyText）里也没有本轮自命中行；若旧事块没了则无孤立标题
    const dyn = String(mind.memoryDynamicText || '');
    const mIdx = dyn.indexOf('【可能有关的旧事】');
    if (mIdx >= 0) {
      const after = dyn.slice(mIdx + '【可能有关的旧事】'.length);
      const firstLineEnd = after.indexOf('\n');
      const firstBlockLines = after.split('\n').filter((l) => l.startsWith('· '));
      assert.ok(firstBlockLines.length > 0, '【可能有关的旧事】标题下不得是空块/孤立标题');
      assert.ok(!after.includes(markerText), '【可能有关的旧事】块内不得出现本轮原话');
      assert.ok(firstLineEnd !== 0, '标题后紧跟换行列表');
    } else {
      assert.ok(!dyn.includes('当时：' + markerText), '没有旧事块时更不应出现本轮当时行');
    }
  } finally {
    await b.done();
  }
});
