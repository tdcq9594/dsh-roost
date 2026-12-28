/**
 * 044 P2-2：扩展切/清人格后同步刷新会话人格缓存，立即 /reset 清到新人格的作用域键。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import { createSessions } from '../src/sessions.js';
import { createExtPersona } from '../src/ext-persona.js';
import { runExtPersonaSwitch } from '../src/host.js';

const noop = () => () => {};
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

function clearStoreKey(store, key) {
  const e = store.getEntry(key);
  if (!e || !e.sessionId) return;
  store.set(key, '', { preset: e.preset, title: e.title, kind: e.kind, originChatId: e.originChatId });
}

function makeCacheChain({ cfg, cacheSeed, rows }) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-044-cache-'));
  const store = createSessions({ dataDir: dir });
  for (const [k, v] of Object.entries(rows)) store.set(k, v, { title: k, kind: 'group' });
  let cur = structuredClone(cfg);
  let prevCfg = null;
  const keywordPick = new Map();
  const keywordNote = new Map();
  const cache = new Map(Object.entries(cacheSeed));
  const api = createExtPersona({
    personas: { list: () => [{ id: 'default', label: 'default' }, { id: 'teacher', label: 'teacher' }, { id: 'snarky', label: 'snarky' }], save() {} },
    cfgOf: () => cur,
    loadDiskCfg: () => structuredClone(cur),
    saveCfg: (next) => { prevCfg = structuredClone(cur); cur = structuredClone(next); return cur; },
    onSwitched: (info) => {
      runExtPersonaSwitch({
        prevCfg: prevCfg || {}, cfg: cur, keywordPick, keywordNote,
        resolveKeys: (k) => ({ chatId: k, sessionKey: k }),
        switchEnabled: cur.persona.switchNewSession === true,
        resetSession: (pk, sk, ids) => {
          for (const k of [pk, sk]) for (const pid of ids) clearStoreKey(store, `${k}::p:${pid}`);
        },
        remember: (sk, id) => cache.set(sk, id),
      }, info.chatId, info.label, { cleared: info.cleared === true });
    },
  });
  /** 模拟宿主 `/reset`：按缓存里当前生效人格清对应作用域键 */
  const resetCurrent = (chatId) => {
    const pid = cache.get(chatId) || 'default';
    clearStoreKey(store, `${chatId}::p:${pid}`);
    return pid;
  };
  return { dir, store, api, cache, keywordPick, keywordNote, resetCurrent };
}

const CACHE_CASES = [
  {
    tag: '044-cache-1', name: '切换',
    cfg: { persona: { current: 'default', byChat: { G1: 'snarky' }, switchNewSession: false }, model: { default: {}, byChat: {} } },
    cacheSeed: { G1: 'snarky' },
    rows: { 'G1::p:snarky': 'sess-snarky' },
    body: { chatId: 'G1', persona: 'teacher' },
    wantCache: 'teacher', wantPid: 'teacher',
    newRow: { key: 'G1::p:teacher', sid: 'sess-teacher-new' },
    keepKey: 'G1::p:snarky', keepSid: 'sess-snarky',
  },
  {
    tag: '044-cache-2', name: '清除',
    cfg: { persona: { current: 'default', byChat: { G1: 'teacher' }, switchNewSession: false }, model: { default: {}, byChat: {} } },
    cacheSeed: { G1: 'teacher' },
    rows: { 'G1::p:teacher': 'sess-teacher' },
    body: { chatId: 'G1', clear: ['persona'] },
    wantCache: 'default', wantPid: 'default',
    newRow: { key: 'G1::p:default', sid: 'sess-default-new' },
    keepKey: 'G1::p:teacher', keepSid: 'sess-teacher',
  },
];

for (const c of CACHE_CASES) {
  test(`${c.tag} 扩展${c.name}后立即刷新缓存：/reset 清目标作用域键、旧键保留`, async (t) => {
    const h = makeCacheChain({ cfg: c.cfg, cacheSeed: c.cacheSeed, rows: c.rows });
    t.after(() => { try { rmSync(h.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {} });
    const r = await h.api['session.configure']({ body: c.body });
    assert.equal(r.status, 200);
    assert.equal(h.cache.get('G1'), c.wantCache, `${c.name}成功后缓存同步为最终生效人格`);
    if (c.body.clear) {
      assert.match(String(h.keywordNote.get('G1')), /回到全局设定/);
    } else {
      assert.equal(h.store.getEntry(c.keepKey).sessionId, c.keepSid, '开关关闭：切换本身不清会话');
    }

    /** 下一轮按新人格新开会话后立即 /reset：清的是最终人格的键，被清掉的旧人格键保留 */
    h.store.set(c.newRow.key, c.newRow.sid, { title: 'N', kind: 'group' });
    const clearedPid = h.resetCurrent('G1');
    assert.equal(clearedPid, c.wantPid);
    assert.equal(h.store.getEntry(c.newRow.key).sessionId, '', '最终人格作用域键被清');
    assert.equal(h.store.getEntry(c.keepKey).sessionId, c.keepSid, '旧人格作用域键保留（缓存没刷新时会被误清）');
  });
}

/** 真实 host：面板 /personas/use 后立即 /quick context.clear 按缓存刷新后的新人格清作用域键 */
async function bootHost({ cfg = {}, sessions = {}, ownership = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-044-cache-host-'));
  mkdirSync(join(dir, 'personas'), { recursive: true });
  for (const id of ['default', 'teacher', 'snarky']) {
    writeFileSync(join(dir, 'personas', `${id}.md`), `---\nlabel: ${id}\n---\n\n## 性格\n${id} 的语气。\n`, 'utf8');
  }
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg), 'utf8');
  writeFileSync(join(dir, 'sessions.json'), JSON.stringify({ chats: sessions }), 'utf8');
  if (ownership) writeFileSync(join(dir, 'persona-ownership.json'), JSON.stringify(ownership), 'utf8');
  process.env.DSH_ROOST_DATA = dir;
  const routes = new Map();
  const fakeCtx = {
    agents: { get: () => null, list: () => [], create: async () => ({ id: 'a', ctx: {} }) },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's' }) },
    systemPrompt: { context: noop },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return noop; } },
    config: {},
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    effect: (cb, label) => {
      if (String(label).includes('收消息服务')) return noop;
      const off = cb();
      return typeof off === 'function' ? off : noop;
    },
    on: () => noop,
  };
  const url = new URL('../src/host.js', import.meta.url);
  url.searchParams.set('t', String(Date.now()) + Math.random());
  const host = await import(url.href);
  const off = host.apply(fakeCtx);
  const call = async (path, { method = 'GET', body = null } = {}) => {
    const handler = routes.get('/roost/api' + path.split('?')[0]);
    if (!handler) throw new Error(`路由没注册：${path}`);
    const chunks = [];
    const res = new Writable({ write(c, e, cb) { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c, e)); cb(); } });
    res.statusCode = 0;
    res.setHeader = () => {};
    res.writeHead = (code) => { res.statusCode = code; return res; };
    const req = {
      url: path, method,
      headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin' },
      [Symbol.asyncIterator]: async function* () { if (body) yield Buffer.from(JSON.stringify(body)); },
    };
    await handler(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    const raw = Buffer.concat(chunks);
    return { status: res.statusCode, json: raw.length ? JSON.parse(raw.toString('utf8')) : null };
  };
  return {
    dir, call, off,
    readSessions: () => JSON.parse(readFileSync(join(dir, 'sessions.json'), 'utf8')).chats || {},
  };
}

test('044-cache-3 真实 host：/personas/use 切人格后立即 context.clear 只清新人格作用域键', async () => {
  const OWNERSHIP_SHARED = { policy: 'shared', owner: '', byChat: {}, marks: {} };
  const h = await bootHost({
    cfg: { persona: { current: 'default', byChat: { G1: 'teacher' }, switchNewSession: false, scope: { enabled: true } } },
    ownership: OWNERSHIP_SHARED,
    sessions: {
      'G1::p:teacher': { sessionId: 'sess-t', preset: 'roost-social', title: 'T', kind: 'group', at: 1 },
      'G1::p:default': { sessionId: 'sess-d', preset: 'roost-social', title: 'D', kind: 'group', at: 1 },
      'G1::p:snarky': { sessionId: 'sess-s', preset: 'roost-social', title: 'S', kind: 'group', at: 1 },
    },
  });
  try {
    const r = await h.call('/personas/use', { method: 'POST', body: { id: 'snarky', chatId: 'G1' } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(h.readSessions()['G1::p:snarky'].sessionId, 'sess-s', '开关关闭：切换本身不清会话');
    const q = await h.call('/quick', { method: 'POST', body: { viaExt: '@panel', op: 'context.clear', chatId: 'G1' } });
    assert.equal(q.status, 200, JSON.stringify(q.json));
    const s = h.readSessions();
    assert.equal(s['G1::p:snarky'].sessionId, '', '缓存刷新为 snarky 后，/reset 清新人格作用域键');
    assert.equal(s['G1::p:teacher'].sessionId, 'sess-t', '旧人格 teacher 键保留');
    assert.equal(s['G1::p:default'].sessionId, 'sess-d', '无关 default 键保留');
  } finally {
    try { h.off?.(); } catch {}
    delete process.env.DSH_ROOST_DATA;
    try { rmSync(h.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});
