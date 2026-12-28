/**
 * 019：让「上次恢复失败」看得见（018 的配套）。
 *
 * 018 让失败**会反序回滚**，但失败本身是静默的：回滚干净时用户只看到「文件变回去了」，
 * 有残留时那次启动被 `.restore-failed.json` 拦住、连日志都没有。这里守四件事：
 *   · T7 `failedRestore()` 的读口径（018 已实现，防回归）；
 *   · T8 `/backup/status` 这条只读路由（修前不存在 → 必红）+ 启动 warn 打不打；
 *   · T9 产物接线（`src/host.js` 的导入/启动 warn、`client/client.js` 的读取）——
 *        源码改了但没重跑 `build:ts` 的典型失效，靠产物断言兜住；
 *   · T10 重新导入并成功换上之后标记被清、接口回到 `null`（依赖 018 的成功路径）。
 *
 * 全部用临时目录 + 真 zip（`createBackup` → `stageRestore`），不起真服务：
 * 路由通过 `ctx.webServer.register` 收到的那张表直接调用 handler。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as backup from '../src/backup.js';

const { createBackup, failedRestore, stageRestore, applyPendingRestore } = backup;

/** 018 失败时写进 `.restore-failed.json` 的形状（`backup.js:rollbackFailedRestore`） */
const MARKER = {
  at: 1765000000000,
  atText: '2026-12-06T08:00:00.000Z',
  error: '磁盘满',
  applied: ['config.json', 'f1.txt'],
  restored: 2,
  residual: [],
  kept: null,
  stage: null,
};

const noop = () => () => {};

/**
 * 起一个宿主：只用到 `apply` 里与备份相关的那几段（启动恢复 + 路由注册）。
 * 日志收到数组里——T8 要断言「启动时真的 warn 了一句」。
 */
async function boot({ marker = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-bak-vis-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const cleanups = [];
  const logs = [];

  writeFileSync(join(data, 'config.json'), JSON.stringify({ server: { port: 17321 } }), 'utf8');
  if (marker) writeFileSync(join(data, '.restore-failed.json'), JSON.stringify(marker, null, 2), 'utf8');

  const routes = new Map();
  const log = (level) => (...a) => logs.push({ level, text: a.map(String).join(' ') });
  const ctx = {
    agents: { get: () => null, list: () => [], create: async () => ({ id: 'a', ctx: {} }) },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's' }) },
    systemPrompt: { context: () => noop },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return noop; } },
    config: {},
    logger: { info: log('info'), warn: log('warn'), error: log('error'), debug: log('debug') },
    effect: (cb) => {
      const off = typeof cb === 'function' ? cb() : null;
      if (typeof off === 'function') cleanups.push(off);
      return noop;
    },
    on: () => noop,
    dataDir: data,
    dir,
  };
  const host = await import(`../src/host.js?vis=${Date.now()}-${Math.random()}`);
  host.apply(ctx);

  const call = async (path, method = 'GET') => {
    const res = {
      statusCode: 0, headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      end(s) { this.body = JSON.parse(s); },
    };
    const req = {
      method, url: path, headers: { host: '127.0.0.1:8931' },
      async *[Symbol.asyncIterator]() {},
    };
    const h = routes.get(path);
    assert.ok(h, `路由没注册：${path}`);
    await h(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    return res;
  };
  const status = () => call('/roost/api/backup/status');

  return {
    call, status, data, logs,
    done: () => {
      for (const c of cleanups) { try { c(); } catch {} }
      if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = oldEnv;
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

/* ---------------- T7 读取口径 ---------------- */

test('T7 failedRestore：有标记返回对象（at/error/residual），无标记 null', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'roost-bak-vis-t7-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  assert.equal(failedRestore(root), null, '干净目录必须是 null，不能是 undefined 或空对象');

  writeFileSync(join(root, '.restore-failed.json'), JSON.stringify(MARKER), 'utf8');
  const f = failedRestore(root);
  assert.ok(f && typeof f === 'object', '有标记要返回对象');
  assert.equal(f.at, MARKER.at, '要有失败时间');
  assert.equal(f.error, MARKER.error, '要有原因');
  assert.deepEqual(f.residual, [], '要有残留清单');
  assert.deepEqual(f, MARKER, '原样读回，不加工');

  writeFileSync(join(root, '.restore-failed.json'), '{坏 JSON', 'utf8');
  assert.equal(failedRestore(root), null, '坏文件当「没有」，不能让面板崩');
});

/* ---------------- T8 路由 + 启动 warn ---------------- */

test('T8 /backup/status：无标记 lastFailure:null，有标记原样返回；启动各打一次 warn（有标记时）', async (t) => {
  const clean = await boot();
  t.after(clean.done);
  const r1 = await clean.status();
  assert.equal(r1.statusCode, 200);
  assert.deepEqual(
    r1.body,
    { ok: true, lastFailure: null, authReset: null, rollbackPending: null, snapshotJob: null, schemaHealth: null },
    '干净时要给 null（116 批 2 追加 rollbackPending/snapshotJob；119 追加 schemaHealth）',
  );
  assert.ok(
    !clean.logs.some((x) => x.text.includes('上次备份恢复失败')),
    `没有标记就不许有这条日志（零噪声），实际：${JSON.stringify(clean.logs)}`,
  );

  const dirty = await boot({ marker: MARKER });
  t.after(dirty.done);
  const r2 = await dirty.status();
  assert.equal(r2.statusCode, 200);
  assert.equal(r2.body.ok, true);
  assert.deepEqual(r2.body.lastFailure, MARKER, '有标记要原样返回（面板靠它渲染）');

  const warned = dirty.logs.filter((x) => x.level === 'warn' && x.text.includes('上次备份恢复失败'));
  assert.equal(warned.length, 1, `启动要恰好 warn 一条，实际：${JSON.stringify(dirty.logs)}`);
  assert.match(warned[0].text, new RegExp(MARKER.error), 'warn 里要有原因');
  assert.match(warned[0].text, /残留 0 项/, 'warn 里要有残留数');

  // 只读：读一次不能把标记弄没，否则「重新导入成功」之前的警告会自己消失
  assert.ok(existsSync(join(dirty.data, '.restore-failed.json')), '接口与启动日志都不许清标记');
  assert.deepEqual((await dirty.status()).body.lastFailure, MARKER, '再读一次还是同一份');
});

/* ---------------- T9 产物接线 ---------------- */

test('T9 产物：src/host.js 有 failedRestore 导入与启动 warn，client/client.js 读 lastFailure', () => {
  const host = readFileSync(new URL('../src/host.js', import.meta.url), 'utf8');
  assert.match(
    host,
    /import\s*\{[^}]*\bfailedRestore\b[^}]*\}\s*from\s*'\.\/backup\.js'/,
    'src/host.js 要从 ./backup.js 导入 failedRestore（改的是 ts-src，得重跑 build:ts）',
  );
  assert.ok(host.includes('上次备份恢复失败（'), 'src/host.js 要有启动那条 warn 文案');
  assert.ok(
    host.includes('lastFailure: failedRestore(dataDir())'),
    'src/host.js 的 /backup/status 要返回 lastFailure',
  );
  assert.match(host, /route\('\/backup\/status'/, '路由要真的注册了');

  /** 启动那段必须在第一次 loadConfig() 之前——标记读在配置读之前是契约 */
  const atWarn = host.indexOf('上次备份恢复失败（');
  const atLoad = host.indexOf('let cfg = loadConfig()');
  assert.ok(atLoad > 0, '前置：host.js 里应能找到 `let cfg = loadConfig()`');
  assert.ok(atWarn < atLoad, '启动 warn 必须在 loadConfig() 之前（与 applyPendingRestore 同段）');

  const client = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  assert.ok(client.includes('/backup/status'), 'client/client.js 要请求 /backup/status');
  assert.ok(client.includes('lastFailure'), 'client/client.js 要读 lastFailure');
  assert.ok(client.includes('上次恢复失败（'), '面板要有那条提示文案');
});

/* ---------------- T10 成功后回到 null ---------------- */

test('T10 重新导入并成功换上之后，/backup/status 的 lastFailure 变回 null', async (t) => {
  const b = await boot({ marker: MARKER });
  t.after(b.done);
  assert.deepEqual((await b.status()).body.lastFailure, MARKER, '前置：先有失败标记');

  /** 造一份真备份，暂存到同一个数据目录，再跑一次启动时的那步 */
  const src = mkdtempSync(join(tmpdir(), 'roost-bak-vis-src-'));
  t.after(() => rmSync(src, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  writeFileSync(join(src, 'config.json'), JSON.stringify({ server: { port: 17321 } }), 'utf8');
  writeFileSync(join(src, 'f1.txt'), 'NEW-1', 'utf8');

  const zip = createBackup({ root: src, out: join(src, 'backups'), now: new Date('2026-12-10T03:00:00.000Z') }).file;
  const st = stageRestore({ zip, root: b.data });
  assert.equal(st.ok, true, `暂存要成功：${JSON.stringify(st)}`);

  /** 成功路径（018）自己会清标记——019 一行都不加 */
  const applied = applyPendingRestore({ root: b.data, now: 1700000000000 });
  assert.ok(applied.applied >= 1, '前置：这次要真的换上');
  assert.equal(readFileSync(join(b.data, 'f1.txt'), 'utf8'), 'NEW-1');

  const after = await b.status();
  assert.equal(after.body.ok, true);
  assert.equal(after.body.lastFailure, null, '成功换上之后警告要消失');
  /** 111 批 1：成功恢复后会留下授权清理通知（authReset） */
  assert.equal(after.body.authReset?.items?.length, 5, '成功换上后 authReset 应列出 5 项授权清理');
});
