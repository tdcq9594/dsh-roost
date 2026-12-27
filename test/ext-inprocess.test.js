/**
 * 进程内动作：宿主 import 扩展的 `.mjs` 直接调函数。
 *
 * 这里最该守住的两条：
 *   · **日志形态**：宿主内部 `log` 是对象，扩展按函数用。2026-11-14 连着
 *     两次因为没转换，面板点按钮就报 `log is not a function`。所以有一条
 *     专门的回归用例。
 *   · **入口边界**：入口必须落在扩展目录内，`../` 一律拒 —— 这条是
 *     「跑扩展代码」这个形态唯一还能自己把控的地方。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runInProcessAction, clearInProcessCache, readInProcessContext } from '../src/ext-inprocess.js';

let seq = 0;
/** 每个用例一个独立扩展目录 + 唯一 id（模块缓存按 id 存） */
function makeExt(source) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-inproc-'));
  writeFileSync(join(root, 'main.mjs'), source, 'utf8');
  return { root, id: `t${++seq}`, entry: 'main.mjs' };
}

const cleanup = (root) => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch { /* Windows 上偶尔 EBUSY，清理失败不该判红 */ }
};

const OK_MODULE = `
export function createActions({ log }) {
  return {
    async ping(p) { log('ping ' + JSON.stringify(p || {})); return { ok: true, message: 'pong', data: p || null }; },
  };
}
`;

test('超时动作未结算时阻止重复执行，不影响其它动作；迟到拒绝后释放', async (t) => {
  const ext = makeExt(`
    export function createActions() {
      let calls = 0, end;
      return {
        write() { return ++calls === 1 ? new Promise((_, reject) => { end = reject; }) : calls; },
        release() { end(new Error('late')); return calls; },
      };
    }
  `);
  t.after(() => { clearInProcessCache(ext.id); cleanup(ext.root); });
  const write = () => runInProcessAction({ ...ext, action: 'write', timeoutMs: 20 });
  await assert.rejects(write(), /没返回/);
  await assert.rejects(write(), { code: 'E_ACTION_STILL_RUNNING' });
  assert.equal((await runInProcessAction({ ...ext, action: 'release' })).result, 1);
  assert.equal((await write()).result, 2);
});

test('并发超时按调用计数：迟到成功只释放一次，最后一次结算后才允许重试', async (t) => {
  const ext = makeExt(`
    export function createActions() {
      const waiting = [];
      let calls = 0;
      return {
        write() { return ++calls <= 2 ? new Promise(resolve => waiting.push(resolve)) : calls; },
        count() { return calls; },
        release() { waiting.shift()(); return waiting.length; },
      };
    }
  `);
  t.after(() => { clearInProcessCache(ext.id); cleanup(ext.root); });
  const run = action => runInProcessAction({ ...ext, action, timeoutMs: 250 });
  assert.equal((await run('count')).result, 0);
  const expires = () => assert.rejects(run('write'), { code: 'E_ACTION_TIMEOUT' });
  await Promise.all([expires(), expires()]);
  assert.equal((await run('count')).result, 2);
  assert.equal((await run('release')).result, 1);
  await assert.rejects(run('write'), { code: 'E_ACTION_STILL_RUNNING' });
  assert.equal((await run('release')).result, 0);
  assert.equal((await run('write')).result, 3);
});

test('同步 __context 的 getter 抛错也要隔离，普通动作仍可用', async (t) => {
  const ext = makeExt(`
    export const createActions = () => ({
      get __context() { throw new Error('bad getter'); },
      ping() { return 'pong'; },
    });
  `);
  t.after(() => { clearInProcessCache(ext.id); cleanup(ext.root); });
  const ping = () => runInProcessAction({ ...ext, action: 'ping' });
  assert.equal((await ping()).result, 'pong');
  assert.equal(readInProcessContext(ext.id), '');
  assert.equal((await ping()).result, 'pong');
});

test('正常调用：返回值原样带回', async () => {
  const ext = makeExt(OK_MODULE);
  try {
    clearInProcessCache(ext.id);
    const r = await runInProcessAction({ ...ext, action: 'ping', payload: { a: 1 } });
    assert.equal(r.handled, true);
    assert.equal(r.result.ok, true);
    assert.deepEqual(r.result.data, { a: 1 });
  } finally {
    clearInProcessCache(ext.id);
    cleanup(ext.root);
  }
});

test('log 传对象也不能炸（回归：log is not a function）', async () => {
  const ext = makeExt(OK_MODULE);
  try {
    clearInProcessCache(ext.id);
    const seen = [];
    const r = await runInProcessAction({
      ...ext,
      action: 'ping',
      /** 宿主里的真实形态：对象，不是函数 */
      log: { info: () => {}, warn: (m) => seen.push(String(m)) },
    });
    assert.equal(r.handled, true, '对象形态的 log 不该让动作失败');
    assert.equal(r.result.message, 'pong');
    assert.deepEqual(seen, ['ping {}'], '对象 log 的 warn 应收到扩展打的那条');
  } finally {
    clearInProcessCache(ext.id);
    cleanup(ext.root);
  }
});

test('没实现的动作 handled:false，交给队列回落', async () => {
  const ext = makeExt(OK_MODULE);
  try {
    clearInProcessCache(ext.id);
    const r = await runInProcessAction({ ...ext, action: 'nope' });
    assert.equal(r.handled, false);
  } finally {
    clearInProcessCache(ext.id);
    cleanup(ext.root);
  }
});

test('入口越界（../）直接拒', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-inproc-'));
  try {
    await assert.rejects(
      () => runInProcessAction({ id: `t${++seq}`, root, entry: '../evil.mjs', action: 'x' }),
      /必须在扩展目录内/,
    );
  } finally {
    cleanup(root);
  }
});

test('入口没有 createActions → handled:false，不抛', async () => {
  const ext = makeExt('export const nothing = 1;\n');
  try {
    clearInProcessCache(ext.id);
    const r = await runInProcessAction({ ...ext, action: 'ping' });
    assert.equal(r.handled, false);
    assert.match(r.reason, /createActions/);
  } finally {
    clearInProcessCache(ext.id);
    cleanup(ext.root);
  }
});

test('动作超时：给出可读原因，不把请求永远挂住', async () => {
  const ext = makeExt(`
export function createActions() {
  // 只由宿主的动作超时结束，不残留 5 秒定时器。
  return { slow: () => new Promise(() => {}) };
}
`);
  try {
    clearInProcessCache(ext.id);
    await assert.rejects(
      () => runInProcessAction({ ...ext, action: 'slow', timeoutMs: 60 }),
      /超过 0 秒没返回|超过 1 秒没返回/,
    );
  } finally {
    clearInProcessCache(ext.id);
    cleanup(ext.root);
  }
});

test('配置是活引用：改了 config 下一次调用就是新值', async () => {
  const ext = makeExt(`
export function createActions({ config }) {
  return { async read() { return { ok: true, message: String(config.limit ?? '') }; } };
}
`);
  try {
    clearInProcessCache(ext.id);
    const first = await runInProcessAction({ ...ext, action: 'read', config: { limit: 5 } });
    assert.equal(first.result.message, '5');

    /** 面板上把设置改成 9：不用重建模块，下一次点击就该读到 9 */
    const second = await runInProcessAction({ ...ext, action: 'read', config: { limit: 9 } });
    assert.equal(second.result.message, '9', '配置必须原地更新，不能只用创建时那份');
  } finally {
    clearInProcessCache(ext.id);
    cleanup(ext.root);
  }
});

test('配置里删掉的键也要跟着消失（不能留旧值）', async () => {
  const ext = makeExt(`
export function createActions({ config }) {
  return { async keys() { return { ok: true, message: Object.keys(config).sort().join(',') }; } };
}
`);
  try {
    clearInProcessCache(ext.id);
    await runInProcessAction({ ...ext, action: 'keys', config: { a: 1, b: 2 } });
    const r = await runInProcessAction({ ...ext, action: 'keys', config: { a: 1 } });
    assert.equal(r.result.message, 'a', 'b 被取消勾选后不该还留在配置里');
  } finally {
    clearInProcessCache(ext.id);
    cleanup(ext.root);
  }
});

test('宿主侧 env 会传进去（共享依赖目录只有宿主知道）', async () => {
  const ext = makeExt(`
export function createActions({ env }) {
  return { async deps() { return { ok: true, message: String(env.ROOST_DEPS_DIR ?? '') }; } };
}
`);
  try {
    clearInProcessCache(ext.id);
    const r = await runInProcessAction({ ...ext, action: 'deps', env: { ROOST_DEPS_DIR: 'C:/deps' } });
    assert.equal(r.result.message, 'C:/deps');
  } finally {
    clearInProcessCache(ext.id);
    cleanup(ext.root);
  }
});

/**
 * 2026-11-14：宿主把 `systemTurn`（aurabot runSystemTurn 的对等实现）注入
 * 进程内扩展，让「现在刷一轮」直接跑宿主系统会话，不再走 /v1/agent.* 三步。
 * 这条守住注入链，避免以后有人只改了 host.js 却漏了这层。
 */
test('systemTurn 能透传进 createActions 并被调用', async () => {
  const ext = makeExt(`
export function createActions({ systemTurn }) {
  return { async ping() { return { ok: true, message: await systemTurn('bili', '材料', { windowName: '刷B站' }) }; } };
}
`);
  try {
    clearInProcessCache(ext.id);
    const calls = [];
    const r = await runInProcessAction({
      ...ext,
      action: 'ping',
      systemTurn: async (...args) => { calls.push(args); return `ok:${args[0]}:${args[1]}`; },
    });
    assert.equal(r.result.message, 'ok:bili:材料');
    assert.equal(calls.length, 1);
    assert.equal(calls[0][2].windowName, '刷B站');
  } finally {
    clearInProcessCache(ext.id);
    cleanup(ext.root);
  }
});

/**
 * 2026-11-29：`loadModule()` 以前用同一个 `file://` URL 再 `import()`，
 * 而 Node 的 ESM 缓存按 URL 认模块 —— 文件改了、`mtime` 也变了，但拿回来
 * 的还是上一次那个 module namespace。表现是「面板按钮的逻辑改了没生效，
 * 只能重启宿主」，而注释里写的是「改完文件不需要重启」。
 *
 * 修法是在 URL 上带 `?v=<mtimeMs>`。这条用例守住它：入口一变，
 * 下一次调用必须拿到新导出的函数。
 */
test('改了入口文件：下一次调用拿到新代码（ESM 缓存要按 mtime 破）', async () => {
  const v1 = `
export function createActions() {
  return { async v() { return { ok: true, message: 'v1' }; } };
}
`;
  const v2 = `
export function createActions() {
  return { async v() { return { ok: true, message: 'v2' }; } };
}
`;
  const ext = makeExt(v1);
  try {
    clearInProcessCache(ext.id);
    const first = await runInProcessAction({ ...ext, action: 'v' });
    assert.equal(first.result.message, 'v1');

    const file = join(ext.root, 'main.mjs');
    /**
     * 2026-11-29 复核：原用例用 utimesSync 把 mtime 往后推，掩盖了
     * 「同一毫秒内两次改写 mtime 相同 → 缓存命中旧模块」的真 bug。
     * 改为不碰 mtime、直接改内容：指纹按内容算，同毫秒也必须换模块。
     */
    writeFileSync(file, v2, 'utf8');

    const second = await runInProcessAction({ ...ext, action: 'v' });
    assert.equal(second.result.message, 'v2', '入口文件改了，下一次点击必须用新代码');

    /** 再改回 v1（同样不碰 mtime）：指纹变化必须再次换模块，缓存不能单向卡住 */
    writeFileSync(file, v1, 'utf8');
    const third = await runInProcessAction({ ...ext, action: 'v' });
    assert.equal(third.result.message, 'v1', '同毫秒改回旧内容也要重新求值');
  } finally {
    clearInProcessCache(ext.id);
    cleanup(ext.root);
  }
});
