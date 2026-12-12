/**
 * 任务 035：脚本接线 —— 预热 / 注入 / 动作三条链路。
 *
 * 032 把「单文件脚本」写完了，但红线禁止改 `host.ts`，于是三条链路全断着：
 * 装好的脚本只能被「列出 / 卸载」，`__context` 不进 prompt，动作调不动。
 * 这一份盯的就是那三根线有没有真接上：
 *   · **总开关**：`config.scripts.enabled = false` 时三处一起停（不是只停一处）；
 *   · **注入**：声明 `context:inject` 才调 `__context`（没声明连调都不调）；
 *   · **动作**：白名单按 `panel:action` 权限 + 非 `__` 前缀，同名以扩展为准；
 *   · **卸载**：清单缓存与模块缓存都要失效，不能还注入旧值；
 *   · **纯增量**：不传脚本源时 `join()` 的输出与改动前逐字节相同；
 *   · **存量扩展**：工厂参数、注入、动作三样都不变（最重要的一条）。
 *
 * 动作那几条走**真 `createHost`**（面板 `/roost/api/quick` → `extensions.ui.action`），
 * 因为断链恰恰在宿主那一层：模块层（032）本来就是通的，只测模块层会在修前也全绿。
 *
 * 跑法：node --test test/script-wire.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { join } from 'node:path';

import { createExtContextJoiner } from '../src/ext-context.js';
/**
 * 用**命名空间**导入：`forgetInProcess` 是本任务新加的导出，修前那份代码里没有。
 * 直接 `import { forgetInProcess }` 会让整个文件在修前 import 阶段就挂掉 ——
 * 那样每条用例都红在「函数不存在」，看不出真正的断链在哪里（任务书 ④ 明确不要这种红）。
 */
import * as inproc from '../src/ext-inprocess.js';

const {
  runInProcessAction, warmInProcess, readInProcessContext, isInProcessWarm, clearInProcessCache,
} = inproc;

const HOMES = [];
test.after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

function tmpDir(tag = 'roost-wire-') {
  const d = fs.mkdtempSync(join(os.tmpdir(), tag));
  HOMES.push(d);
  return d;
}

let seq = 0;

/**
 * 造一个「已装脚本」的目录：`<dataDir>/scripts/<id>/index.mjs` + `.source.json`。
 *
 * 落位结构与 `ext-market.js` 的 `installScriptInner` 逐字一致 —— 这里不另造一套，
 * 否则测出来的东西和真装下来的不是同一个形态。
 */
function installScript({
  id = `w${++seq}`, source, permissions = [], version = '1.0.0', dataDir = tmpDir(),
  sourceJson = null,
} = {}) {
  const root = join(dataDir, 'scripts', id);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(join(root, 'index.mjs'), source, 'utf8');
  const src = sourceJson === null
    ? { id, version, sha256: 'a'.repeat(64), size: 1, permissions, url: 'https://example.com/x.mjs', installedAt: 1 }
    : sourceJson;
  if (src !== undefined) {
    fs.writeFileSync(join(root, '.source.json'), typeof src === 'string' ? src : `${JSON.stringify(src, null, 2)}\n`, 'utf8');
  }
  return { id, root, entry: 'index.mjs', dataDir, permissions };
}

/** 造一个 inprocess 扩展（存量形态：清单里有 `ui`，**没有** `permissions`） */
function installExt({ id = `e${++seq}`, source, actions = ['ping'], dataDir = tmpDir(), ui = {} } = {}) {
  const root = join(dataDir, 'extensions', id);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(join(root, 'main.mjs'), source, 'utf8');
  fs.writeFileSync(join(root, 'plugin.json'), `${JSON.stringify({
    id,
    serverName: id,
    name: id,
    version: '1.0.0',
    description: '夹具',
    transport: 'stdio',
    command: 'node',
    ui: {
      runtime: 'inprocess',
      entry: 'main.mjs',
      nav: { label: '夹具' },
      page: 'page.html',
      actions: actions.map((a) => ({ id: a, label: a })),
      ...ui,
    },
  }, null, 2)}\n`, 'utf8');
  return { id, root, entry: 'main.mjs', dataDir };
}

const noop = () => () => {};

/**
 * 本地市场索引（只为测「市场段会不会跟着总开关走」）。
 *
 * 宿主 `extMarket.list()` 会真去拉索引；测试不能出网，所以起一个只回一份
 * 固定 JSON 的本地服务，并把 `extensions.marketSource = 'custom'` 指过来
 * （`security.ssrf.allowPrivate` 同时放开，否则 SSRF 守卫会拦回环地址）。
 */
let marketServer = null;
let marketUrl = '';
/**
 * 端口只能从 SSRF 白名单里选（`ssrf.js` 的 `DEFAULT_PORTS = [80,443,8080,8443]`），
 * 随机端口会被 `assertSafeUrl` 拒成「端口不在白名单」—— 那样索引会静默走
 * GitHub 后备源，测出来的就不是本地这份了。
 */
const MARKET_PORTS = [8080, 8443];
async function startMarket() {
  if (marketServer) return marketUrl;
  const body = JSON.stringify({
    api: 1,
    plugins: [],
    scripts: [{
      id: 'demo-script',
      name: '演示脚本',
      version: '1.0.0',
      size: 12,
      sha256: 'b'.repeat(64),
      permissions: [],
      url: 'https://example.com/demo.mjs',
    }],
  });
  for (const port of MARKET_PORTS) {
    const srv = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(body);
    });
    // eslint-disable-next-line no-await-in-loop
    const ok = await new Promise((r) => {
      srv.once('error', () => r(false));
      srv.listen(port, '127.0.0.1', () => r(true));
    });
    if (ok) {
      marketServer = srv;
      marketUrl = `http://127.0.0.1:${port}/index.json`;
      return marketUrl;
    }
  }
  return '';
}

test.after(() => {
  try { marketServer?.close(); } catch { /* 忽略 */ }
});

/**
 * 起一个**真宿主**（`createHost`），把面板 API 的 `/quick` 暴露出来。
 *
 * 与 `backup-wiring.test.js` 同一套桩：宿主只依赖 `ctx` 上的几个服务，
 * 不真的监听端口，也不连 DSH。
 */
async function bootHost({ dataDir, scripts = { enabled: true }, port = 0, extraConfig = null } = {}) {
  const data = dataDir;
  fs.mkdirSync(data, { recursive: true });
  const prev = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  fs.writeFileSync(join(data, 'config.json'), `${JSON.stringify({
    server: { port },
    scripts,
    ...(extraConfig || {}),
  }, null, 2)}\n`, 'utf8');

  const routes = new Map();
  const cleanups = [];
  const ctx = {
    agents: { get: () => null, list: () => [], create: async () => ({ id: 'a', ctx: {} }) },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's' }) },
    systemPrompt: { context: () => noop },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return noop; } },
    config: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    effect: (cb) => {
      const off = typeof cb === 'function' ? cb() : null;
      if (typeof off === 'function') cleanups.push(off);
      return noop;
    },
    on: () => noop,
    dataDir: data,
    dir: data,
  };
  const host = await import(`../src/host.js?wire=${Date.now()}-${Math.random()}`);
  host.apply(ctx);

  const call = async (path, body) => {
    const res = {
      statusCode: 0, headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      end(s) { this.body = JSON.parse(s); },
    };
    const req = {
      method: 'POST', url: path,
      headers: { host: '127.0.0.1:8931' },
      async *[Symbol.asyncIterator]() { if (body) yield JSON.stringify(body); },
    };
    const h = routes.get(path);
    assert.ok(h, `路由没注册：${path}`);
    await h(req, res);
    return res;
  };
  const quick = (op, arg) => call('/roost/api/quick', { viaExt: '@panel', op, arg });

  return {
    quick,
    data,
    done: () => {
      for (const c of cleanups) { try { c(); } catch { /* 忽略 */ } }
      if (prev === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = prev;
    },
  };
}

/** 动作按钮：返回 `{ status, body }` */
const panelAction = async (h, id, action, payload = null) => {
  const r = await h.quick('extensions.ui.action', { id, action, payload });
  return { status: r.statusCode, body: r.body };
};

/**
 * 按 `host.ts` 的装配方式拼一份脚本源（`installedScripts` + `warmScript` 的等价物）。
 *
 * **为什么要这一层**：`installedScripts()` 是 `createHost` 闭包里的局部函数，
 * 单测拿不到；而注入这条链路能不能通，取决于「清单读对了没有 + 预热传对参数了没有」。
 * 这里逐字照抄宿主那几行（扫盘规则 / 权限取 `.source.json` / `script:true`），
 * 再配静态断言钉住宿主源码里确实是这么写的（T13）。
 */
function scriptSourceOf({ dataDir, cfg = { scripts: { enabled: true } }, onWarm = null } = {}) {
  const root = join(dataDir, 'scripts');
  const list = () => {
    if (cfg?.scripts?.enabled === false) return [];
    let ents = [];
    try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
    const out = [];
    for (const ent of ents) {
      if (!ent.isDirectory() || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(ent.name)) continue;
      const dir = join(root, ent.name);
      let src = null;
      try { src = JSON.parse(fs.readFileSync(join(dir, '.source.json'), 'utf8')); } catch { continue; }
      if (!src || typeof src !== 'object' || !Array.isArray(src.permissions)) continue;
      if (!fs.existsSync(join(dir, 'index.mjs'))) continue;
      out.push({ id: ent.name, root: dir, entry: 'index.mjs', perms: src.permissions, version: String(src.version ?? '') });
    }
    return out;
  };
  const warm = (s) => warmInProcess({
    id: s.id, root: s.root, entry: s.entry,
    script: true, perms: s.perms, dataDir, host: {}, cfg,
    log: () => {},
  });
  const joiner = createExtContextJoiner({
    listOf: () => [],
    readContext: readInProcessContext,
    isWarm: isInProcessWarm,
    onCold: () => {},
    renderStatic: () => '',
    scriptSource: {
      listOf: list,
      readContext: readInProcessContext,
      isWarm: isInProcessWarm,
      onCold: (s) => { if (onWarm) onWarm(s, warm); },
    },
  });
  return { joiner, list, warm };
}

// ================================================================ 动作链路（真宿主）

test('T1 scripts.enabled=false：已装脚本不预热、不注入、动作调不动', async () => {
  const src = `
export function createActions({ id }) {
  return {
    __context: () => '【不该出现】',
    async ping() { return { ok: true, message: 'ran:' + id }; },
  };
}
`;
  /** 先证明「开着的时候三处都通」，再证明「关掉之后三处一起停」 */
  const on = installScript({ permissions: ['context:inject', 'panel:action'], source: src, dataDir: tmpDir() });
  const hOn = await bootHost({ dataDir: on.dataDir, scripts: { enabled: true } });
  try {
    const r = await panelAction(hOn, on.id, 'ping');
    assert.equal(r.status, 200, '开着的时候动作必须能调（修前这里是 404）');
    assert.equal(r.body.message, `ran:${on.id}`);
    assert.equal(isInProcessWarm(on.id), true, '动作会顺手把脚本预热上');

    const rig = scriptSourceOf({ dataDir: on.dataDir });
    assert.equal(rig.joiner('g1'), '【不该出现】', '声明了 context:inject 就要注入');
  } finally {
    hOn.done();
    clearInProcessCache(on.id);
    try { fs.rmSync(on.dataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }

  const off = installScript({ permissions: ['context:inject', 'panel:action'], source: src, dataDir: tmpDir() });
  const hOff = await bootHost({ dataDir: off.dataDir, scripts: { enabled: false } });
  try {
    const r = await panelAction(hOff, off.id, 'ping');
    assert.equal(r.status, 404, '停用之后脚本 id 在宿主眼里就不存在');
    assert.equal(isInProcessWarm(off.id), false, '停用时不许预热');
    assert.equal(readInProcessContext(off.id, {}), '', '停用时不该有上下文');

    const rig = scriptSourceOf({ dataDir: off.dataDir, cfg: { scripts: { enabled: false } } });
    assert.deepEqual(rig.list(), [], '总开关关着时清单必须为空');
    assert.equal(rig.joiner('g1'), '', '总开关关着时不注入');

    /** 模块层也有一道闸：直接调 `runInProcessAction` 同样被拒 */
    const direct = await runInProcessAction({
      id: off.id, root: off.root, entry: off.entry, action: 'ping',
      script: true, perms: off.permissions, dataDir: off.dataDir,
      cfg: { scripts: { enabled: false } },
    });
    assert.equal(direct.handled, false);
    assert.match(direct.reason, /停用/);
  } finally {
    hOff.done();
    clearInProcessCache(off.id);
    try { fs.rmSync(off.dataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

test('T1b 市场段跟着总开关走（scriptCfg 接线）', async (t) => {
  const idxUrl = await startMarket();
  if (!idxUrl) {
    /** 8080 / 8443 都被占（同一台机器上跑着别的东西）：这条跳过，其余用例不受影响 */
    t.diagnostic('8080 / 8443 都占不到，跳过市场段行为验证');
    t.skip('拿不到 SSRF 白名单端口');
    return;
  }
  const extraConfig = {
    extensions: { marketSource: 'custom', indexUrl: idxUrl },
    security: { ssrf: { allowPrivate: true } },
  };

  const boot = async (enabled) => {
    const dataDir = tmpDir();
    const h = await bootHost({ dataDir, scripts: { enabled }, extraConfig });
    const r = await h.quick('extensions.market.list', {});
    h.done();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    return r;
  };

  const on = await boot(true);
  assert.equal(on.statusCode, 200);
  assert.equal(on.body.scriptsEnabled, true, '开着的时候市场段要能看到脚本');
  assert.deepEqual(on.body.scripts.map((x) => x.id), ['demo-script'], '本地索引里那条脚本要列出来');

  /**
   * 关掉之后：`scriptCfg` 没接进 `createExtMarket` 时 `scriptsOn()` 恒真
   * （默认 `() => ({})` → `scriptsEnabled({ scripts: {} })` 走默认开），
   * 所以这条断言就是 3.2 那行的**行为**证据。
   */
  const off = await boot(false);
  assert.equal(off.statusCode, 200);
  assert.equal(off.body.scriptsEnabled, false, '总开关关着时市场段必须报 scriptsEnabled=false');
  assert.deepEqual(off.body.scripts, [], '总开关关着时市场段不列脚本');
});

test('T4 声明 panel:action：面板动作可调，返回值原样带回', async () => {
  const s = installScript({
    permissions: ['panel:action'],
    dataDir: tmpDir(),
    source: `
export function createActions({ id }) {
  return { async ping(p) { return { ok: true, message: 'pong:' + id + ':' + (p && p.n) }; } };
}
`,
  });
  const h = await bootHost({ dataDir: s.dataDir });
  try {
    const r = await panelAction(h, s.id, 'ping', { n: 7 });
    assert.equal(r.status, 200, '修前这里是 404：宿主只认扩展，脚本调不动');
    assert.equal(r.body.ok, true);
    assert.equal(r.body.mode, 'inprocess');
    assert.equal(r.body.message, `pong:${s.id}:7`);
  } finally {
    h.done();
    clearInProcessCache(s.id);
    try { fs.rmSync(s.dataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

test('T5 没声明 panel:action：动作拒，reason 指明缺哪条权限', async () => {
  const s = installScript({
    permissions: ['context:inject'],
    dataDir: tmpDir(),
    source: 'export function createActions() { return { async ping() { return { ok: true }; } }; }\n',
  });
  const h = await bootHost({ dataDir: s.dataDir });
  try {
    const r = await panelAction(h, s.id, 'ping');
    assert.equal(r.status, 400);
    assert.match(r.body.message, /panel:action/, 'reason 要说清是缺权限，不是「没这个扩展」');
  } finally {
    h.done();
    clearInProcessCache(s.id);
    try { fs.rmSync(s.dataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

test('T6 脚本 id 与扩展 id 相同：扩展胜出（防回归）', async () => {
  const dataDir = tmpDir();
  const id = 'dup-one';
  installExt({
    id, dataDir,
    source: 'export function createActions() { return { async ping() { return { ok: true, message: "ext" }; } }; }\n',
  });
  installScript({
    id, dataDir, permissions: ['panel:action'],
    source: 'export function createActions() { return { async ping() { return { ok: true, message: "script" }; } }; }\n',
  });
  const h = await bootHost({ dataDir });
  try {
    const r = await panelAction(h, id, 'ping');
    assert.equal(r.status, 200);
    assert.equal(r.body.message, 'ext', '同名时脚本不许顶掉扩展');
  } finally {
    h.done();
    clearInProcessCache(id);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

test('T7 卸载后：动作拒（清单与模块缓存都失效）', async () => {
  const s = installScript({
    permissions: ['panel:action', 'context:inject'],
    dataDir: tmpDir(),
    source: 'export function createActions() { return { __context: () => "【还在】", async ping() { return { ok: true }; } }; }\n',
  });
  const h = await bootHost({ dataDir: s.dataDir });
  try {
    const before = await panelAction(h, s.id, 'ping');
    assert.equal(before.status, 200, '修前这里就是红的（卸载前后都调不动）');

    /** 卸载 = 删目录（`ext-market.removeScript` 只删 `<dataDir>/scripts/<id>/`） */
    fs.rmSync(s.root, { recursive: true, force: true });
    const after = await panelAction(h, s.id, 'ping');
    assert.equal(after.status, 404, '卸载后动作必须拒');

    const rig = scriptSourceOf({ dataDir: s.dataDir });
    assert.equal(rig.joiner('g1'), '', '卸载后不该再注入');
  } finally {
    h.done();
    clearInProcessCache(s.id);
    try { fs.rmSync(s.dataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

test('T7b forgetInProcess：卸载后旧 __context 不再被读到', async () => {
  assert.equal(typeof inproc.forgetInProcess, 'function', '卸载后清缓存需要 forgetInProcess 这个导出');
  const s = installScript({
    permissions: ['context:inject'],
    dataDir: tmpDir(),
    source: 'export function createActions() { return { __context: () => "【旧值】" }; }\n',
  });
  try {
    await warmInProcess({ ...s, script: true, perms: s.permissions, dataDir: s.dataDir, cfg: { scripts: { enabled: true } } });
    assert.equal(isInProcessWarm(s.id), true);
    assert.equal(readInProcessContext(s.id, {}), '【旧值】');

    inproc.forgetInProcess(s.id);
    assert.equal(isInProcessWarm(s.id), false, '忘掉之后不该还 warm');
    assert.equal(readInProcessContext(s.id, {}), '', '不清缓存的话卸载后旧值会一直注入到重启');
  } finally {
    clearInProcessCache(s.id);
    try { fs.rmSync(s.dataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

test('T10 动作名以 __ 开头：拒（保留名不可外部调用）', async () => {
  const s = installScript({
    permissions: ['panel:action', 'context:inject'],
    dataDir: tmpDir(),
    source: 'export function createActions() { return { __context: () => "x", async ping() { return { ok: true }; } }; }\n',
  });
  const h = await bootHost({ dataDir: s.dataDir });
  try {
    const r = await panelAction(h, s.id, '__context');
    assert.equal(r.status, 400);
    assert.match(r.body.message, /保留名/, '修前这里是 404（宿主不认识脚本），不是「保留名」');
  } finally {
    h.done();
    clearInProcessCache(s.id);
    try { fs.rmSync(s.dataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

test('T11 .source.json 损坏 / 缺 permissions：不进清单、不预热、不报错', async () => {
  const dataDir = tmpDir();
  const good = installScript({ id: 'good-one', permissions: ['panel:action'], dataDir,
    source: 'export function createActions() { return { async ping() { return { ok: true, message: "good" }; } }; }\n' });
  const broken = installScript({ id: 'broken-json', permissions: ['panel:action'], dataDir,
    source: 'export function createActions() { return { async ping() { return { ok: true }; } }; }\n',
    sourceJson: '{ 这不是 JSON' });
  const noPerms = installScript({ id: 'no-perms', dataDir,
    source: 'export function createActions() { return { async ping() { return { ok: true }; } }; }\n',
    sourceJson: { id: 'no-perms', version: '1.0.0' } });

  const h = await bootHost({ dataDir });
  try {
    /** 同一个目录里好的一条必须照常可用 —— 这条是修前红点（基线连好的也调不动） */
    const ok = await panelAction(h, good.id, 'ping');
    assert.equal(ok.status, 200);
    assert.equal(ok.body.message, 'good');

    for (const bad of [broken, noPerms]) {
      const r = await panelAction(h, bad.id, 'ping');
      assert.equal(r.status, 404, `${bad.id} 不该被当成可用脚本`);
      assert.equal(isInProcessWarm(bad.id), false, `${bad.id} 不该被预热`);
    }

    const rig = scriptSourceOf({ dataDir });
    assert.deepEqual(rig.list().map((x) => x.id), [good.id], '清单里只该有合法那一条');
  } finally {
    h.done();
    for (const x of [good, broken, noPerms]) clearInProcessCache(x.id);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

// ================================================================ 注入链路

test('T6b 注入层同名冲突：脚本段整段跳过，扩展段照旧', () => {
  const join = createExtContextJoiner({
    listOf: () => [{ id: 'dup', dir: '/tmp/d', manifest: { id: 'dup', ui: { runtime: 'inprocess', entry: 'm.mjs' } } }],
    readContext: () => '【扩展的】',
    isWarm: () => true,
    onCold: () => {},
    renderStatic: () => '',
    scriptSource: {
      listOf: () => [{ id: 'dup', root: '/tmp/s', entry: 'index.mjs', perms: ['context:inject'] }],
      readContext: () => '【脚本的】',
      isWarm: () => true,
      onCold: () => {},
    },
  });
  assert.equal(join('g1'), '【扩展的】', '同名时脚本那段不许注入（两者共用模块缓存，真撞上会互相顶掉动作表）');
});

test('T2 声明 context:inject 的脚本：预热后 __context 出现在 join 结果里', async () => {
  const s = installScript({
    permissions: ['context:inject'],
    dataDir: tmpDir(),
    source: `
export function createActions({ id }) {
  return { __context: ({ chatId, userText }) => '【脚本' + id + '】' + chatId + '/' + userText };
}
`,
  });
  const pending = [];
  const rig = scriptSourceOf({ dataDir: s.dataDir, onWarm: (one, warm) => { pending.push(warm(one)); } });
  try {
    assert.equal(rig.joiner('g1'), '', '第一条消息还没预热，这一轮只能是空串');
    await Promise.all(pending);
    assert.equal(rig.joiner('g1'), `【脚本${s.id}】g1/`, '预热之后必须注入');
  } finally {
    clearInProcessCache(s.id);
    try { fs.rmSync(s.dataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

test('T3 没声明 context:inject：__context 连调都不调（计数器证明）', async () => {
  const markDir = tmpDir('roost-wire-mark-');
  const mark = join(markDir, 'called.txt');
  const dataDir = tmpDir();
  const withPerm = installScript({ id: 'with-perm', permissions: ['context:inject'], dataDir,
    source: 'export function createActions() { return { __context: () => "【有权限】" }; }\n' });
  const noPerm = installScript({ id: 'no-perm', permissions: [], dataDir,
    source: `
import { appendFileSync } from 'node:fs';
export function createActions() {
  return {
    __context: () => { appendFileSync(${JSON.stringify(mark)}, 'x'); return '不该出现的上下文'; },
    async ping() { return { ok: true }; },
  };
}
` });

  const pending = [];
  const rig = scriptSourceOf({ dataDir, onWarm: (one, warm) => { pending.push(warm(one)); } });
  try {
    rig.joiner('g1');
    await Promise.all(pending);
    const out = rig.joiner('g1');
    assert.equal(out, '【有权限】', '有声明的那条要注入（修前这里是空串 → 红在「注入没有」）');
    assert.equal(fs.existsSync(mark), false, '__context 被调用了：权限门只丢了返回值，没拦住调用');
  } finally {
    clearInProcessCache(withPerm.id);
    clearInProcessCache(noPerm.id);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    try { fs.rmSync(markDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

// ================================================================ 纯增量

test('T9 不传脚本参数：join() 输出与改动前逐字节相同', () => {
  const inproc = (id, entry = 'main.mjs') => ({
    id, dir: `/tmp/${id}`, manifest: { id, ui: { runtime: 'inprocess', entry } },
  });
  /** 把每个分支都走一遍：热过有内容 / 空内容 / 没热过 / 非 inprocess / 抛错 / 静态段 */
  const join = createExtContextJoiner({
    listOf: () => [
      inproc('kb'),
      inproc('empty'),
      inproc('cold'),
      { id: 'mcp', dir: '/tmp/m', manifest: { id: 'mcp', ui: { runtime: 'mcp' } } },
      inproc('boom'),
    ],
    readContext: (id, input) => {
      if (id === 'boom') throw new Error('炸了');
      if (id === 'empty') return '   ';
      return `[${id}:${input.chatId}:${input.userText}]`;
    },
    isWarm: (id) => id !== 'cold',
    onCold: () => {},
    renderStatic: () => '【静态】',
    userTextOf: (cid) => (cid === 'g1' ? '在吗' : ''),
  });
  /**
   * 期望值是**改动前**那一版算出来的（现算段按清单顺序、静态段最后、
   * 空串不占位、两段之间 `\n\n`）。任何一个字节变了这条就红。
   */
  assert.equal(join('g1'), '[kb:g1:在吗]\n\n【静态】');
  assert.equal(join('g2'), '[kb:g2:]\n\n【静态】');
  assert.equal(join(''), '[kb::]\n\n【静态】');
});

test('T9b 传 scriptSource: undefined / null / {}：仍然逐字节相同', () => {
  const mk = (extra) => createExtContextJoiner({
    listOf: () => [{ id: 'kb', dir: '/tmp/kb', manifest: { id: 'kb', ui: { runtime: 'inprocess', entry: 'm.mjs' } } }],
    readContext: () => '【现算】',
    isWarm: () => true,
    onCold: () => {},
    renderStatic: () => '【静态】',
    ...extra,
  });
  const want = '【现算】\n\n【静态】';
  assert.equal(mk({})('g1'), want);
  assert.equal(mk({ scriptSource: undefined })('g1'), want);
  assert.equal(mk({ scriptSource: null })('g1'), want);
  assert.equal(mk({ scriptSource: {} })('g1'), want, '空对象也不该改变输出');
});

// ================================================================ 存量扩展不变

test('T8 存量 inprocess 扩展：工厂参数仍是 6 个、注入照常、动作照常', async () => {
  const dataDir = tmpDir();
  const e = installExt({
    id: 'legacy-ext', dataDir,
    source: `
export function createActions(args) {
  return {
    __context: () => '【扩展上下文】',
    async ping() { return { ok: true, keys: Object.keys(args).sort() }; },
  };
}
`,
  });
  const h = await bootHost({ dataDir, scripts: { enabled: false } });
  try {
    /**
     * **总开关关着也照样跑**：`scripts.enabled` 只关脚本形态，
     * 存量扩展不传 `script` / `perms`，压根不走那个闸。
     */
    const r = await panelAction(h, e.id, 'ping');
    assert.equal(r.status, 200, '存量扩展不受 scripts.enabled 影响');
    assert.equal(r.body.ok, true);

    /** 工厂参数：多一个都算改了既有行为 */
    const warm = await warmInProcess({ id: e.id, root: e.root, entry: e.entry, cfg: { scripts: { enabled: false } } });
    assert.equal(warm.ok, true);
    const viaModule = await runInProcessAction({ id: e.id, root: e.root, entry: e.entry, action: 'ping' });
    assert.deepEqual(
      viaModule.result.keys,
      ['config', 'env', 'id', 'log', 'secrets', 'systemTurn'],
      '存量扩展的工厂参数必须恰好这 6 个',
    );

    /** 注入：`perms` 不传（= 存量）时 `readInProcessContext` 不门控 */
    assert.equal(readInProcessContext(e.id, {}), '【扩展上下文】');

    /** join 里两段互不影响：清单里没有脚本时输出只有扩展那一段 */
    const join = createExtContextJoiner({
      listOf: () => [{ id: e.id, dir: e.root, manifest: { id: e.id, ui: { runtime: 'inprocess', entry: e.entry } } }],
      readContext: readInProcessContext,
      isWarm: isInProcessWarm,
      onCold: () => {},
      renderStatic: () => '',
      scriptSource: { listOf: () => [], readContext: readInProcessContext, isWarm: isInProcessWarm, onCold: () => {} },
    });
    assert.equal(join('g1'), '【扩展上下文】');
  } finally {
    h.done();
    clearInProcessCache(e.id);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

/**
 * 任务 036 改了这条的语义。
 *
 * 035 时 `scriptHostOf()` 返回 `{}`，三个键全是 `undefined`，所以断言写成
 * 「全空」。036 给了三个**收窄过的**实现，于是这条从「全空」改成
 * **「给了，但只给窄的」**：
 *   · 宿主侧：`api` 的键集合**恰好**是 `action / llm / memory`（没声明 `fs:data` /
 *     `http` 就没有，宿主内部的 `cfg` / `sendOut` / `journal` 一个都不许漏进来）；
 *   · 模块侧（`host: {}`）：三个键仍然是 `undefined` —— 这条守的「不许拿整个
 *     host 兜底」没有放宽，只是宿主侧现在真给了。
 */
test('T12 宿主窄接口：只给 llm / action / memory 三个键，且不许拿整个 host 兜底', async () => {
  const s = installScript({
    permissions: ['llm', 'panel:action', 'memory:read'],
    dataDir: tmpDir(),
    source: `
export function createActions({ api }) {
  return {
    async probe() {
      return {
        ok: true,
        data: {
          llm: typeof api.llm,
          action: typeof api.action,
          memory: typeof api.memory,
          keys: Object.keys(api).sort(),
        },
      };
    },
  };
}
`,
  });
  const h = await bootHost({ dataDir: s.dataDir });
  try {
    /** 走真宿主：036 起三个键都有真实现，但只有这三个 */
    const r = await panelAction(h, s.id, 'probe');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data, {
      llm: 'function',
      action: 'function',
      memory: 'object',
      keys: ['action', 'llm', 'memory'],
    }, '声明了三个权限就该拿到三个窄接口，多一个键都是泄漏');
    /**
     * 模块侧仍然钉「不许兜底」：宿主什么都不给时，权限声明必须落空。
     * 这条**不能删**——它才是 032 那条设计的守卫。
     *
     * **先清模块缓存**：`createActions` 的产物按内容指纹缓存，上一次（真宿主）
     * 那次已经带着三个窄接口建好了；不清的话这次拿到的还是那份，测不到
     * 「宿主没给」这一面。
     */
    clearInProcessCache(s.id);
    const viaModule = await runInProcessAction({
      id: s.id, root: s.root, entry: s.entry, action: 'probe',
      script: true, perms: s.permissions, dataDir: s.dataDir, host: {}, cfg: { scripts: { enabled: true } },
    });
    assert.deepEqual(viaModule.result, {
      ok: true,
      data: { llm: 'undefined', action: 'undefined', memory: 'undefined', keys: [] },
    }, '宿主没给窄接口时权限声明必须落空（不许拿整个 host 兜底）');
  } finally {
    h.done();
    clearInProcessCache(s.id);
    try { fs.rmSync(s.dataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

// ================================================================ 静态接线（宿主源码）

const SRC = fs.readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
const CTX_SRC = fs.readFileSync(new URL('../ts-src/ext-context.ts', import.meta.url), 'utf8');

/** 取一段源码：从 `start` 起、到 `end` 止（找不到就报错，避免断言恒假） */
function slice(startNeedle, endNeedle, from = 0) {
  const a = SRC.indexOf(startNeedle, from);
  assert.ok(a >= 0, `找不到锚点：${startNeedle}`);
  const b = SRC.indexOf(endNeedle, a);
  assert.ok(b > a, `找不到结束锚点：${endNeedle}`);
  return SRC.slice(a, b);
}

test('T13 三条线都接在宿主里（不是只写了函数没调用）', () => {
  /** 1. 总开关：市场构造处必须传 `scriptCfg` getter，否则 `scriptsOn()` 恒真 */
  const market = slice('const extMarket = createExtMarket({', '});');
  assert.match(market, /scriptCfg:\s*\(\)\s*=>\s*cfg\.scripts/, 'createExtMarket 没接 scriptCfg');

  /** 2. 注入：joiner 必须拿到脚本那一组，且清单来自 `installedScripts()` */
  const joiner = slice('const joinExtContexts = createExtContextJoiner({', '});');
  assert.match(joiner, /scriptSource:\s*\{/, 'joinExtContexts 没接脚本源');
  assert.match(joiner, /listOf:\s*\(\)\s*=>\s*installedScripts\(\)/, '脚本清单必须走 installedScripts()（带缓存）');
  assert.match(joiner, /readContext:\s*readInProcessContext/, '脚本上下文必须复用 readInProcessContext（它按 context:inject 门控）');
  assert.match(joiner, /isWarm:\s*isInProcessWarm/);
  assert.match(joiner, /onCold:\s*\(s\)\s*=>\s*scheduleScriptWarm\(s\)/);

  /** 3. 预热必须带 `script:true`（漏了总闸就失效） */
  const warm = slice('function warmScript(s) {', '\n  }');
  assert.match(warm, /script:\s*true/, 'warmScript 漏了 script:true');
  assert.match(warm, /perms:\s*s\.perms/);
  assert.match(warm, /host:\s*scriptHostOf\(s\.id\)/);

  /** 4. 两个动作入口 + 面板动作：都要「先查扩展，再查脚本」 */
  const callReq = slice('async function handleExtCallRequest(data) {', 'const one = extRegistry.list()');
  assert.match(callReq, /if \(!extRegistry\.read\(extId\)\)/, 'handleExtCallRequest 没有「扩展没有就看脚本」的前置分支');
  assert.match(callReq, /scriptOf\(extId\)/);
  assert.match(callReq, /script: true/);

  const cmdReq = slice('async function handleExtCommandRequest(data) {', 'const one = extRegistry.list()');
  assert.match(cmdReq, /if \(!extRegistry\.read\(extId\)\)/, 'handleExtCommandRequest 没接脚本');
  assert.match(cmdReq, /scriptOf\(extId\)/);
  assert.match(cmdReq, /script: true/);

  const panel = slice("case 'extensions.ui.action': {", 'const spec = normalizeUiSpec(m.ui);');
  assert.match(panel, /if \(!extRegistry\.read\(id\)\)/, '面板动作没接脚本');
  assert.match(panel, /scriptOf\(id\)/);
  assert.match(panel, /scriptActionOf\(s, action\)/);
  assert.match(panel, /script: true/);

  /** 5. 卸载要清模块缓存：清单里消失的 id 必须 forgetInProcess */
  assert.match(SRC, /forgetInProcess\(id\)/, 'scanScripts 没清卸载掉的脚本缓存');
});

test('T13b 动作白名单：panel:action 前置 + __ 保留名', () => {
  const gate = slice('function scriptActionOf(s, action) {', '\n  }');
  assert.match(gate, /startsWith\('__'\)/, '保留名没拦');
  assert.match(gate, /hasPerm\(s\.perms, 'panel:action'\)/, '没要求 panel:action');
  /** 保留名判断要在权限判断之前：先拒的应该是「不许调」，不是「没权限」 */
  assert.ok(
    gate.indexOf("startsWith('__')") < gate.indexOf("'panel:action'"),
    '__ 判断必须在权限判断之前',
  );
});

test('T13c 清单缓存：不每轮扫盘（指纹里只有 stat，没有 readdir/readFile）', () => {
  const scan = slice('function installedScripts() {', '\n  }');
  assert.match(scan, /scriptsFingerprint/, '没有指纹就不叫缓存');
  assert.match(scan, /scriptListCache/, '没缓存：每轮都会 readdir + readFile');
  assert.doesNotMatch(scan, /readdirSync|readFileSync/, '稳态路径上不许扫盘');

  const fp = slice('function scriptsFingerprint(list) {', '\n  }');
  assert.match(fp, /statSync/, '指纹要基于 stat');
  assert.doesNotMatch(fp, /readdirSync|readFileSync/, '指纹不许读目录/读文件');
  assert.match(fp, /scriptsEnabled\(cfg\)/, '总开关要进指纹（关掉之后清单必须立刻变空）');
});

test('T13d 注入实现：脚本段与扩展段对称，且不改扩展段', () => {
  /** 脚本段必须逐条对齐扩展段的四道判断 */
  assert.match(CTX_SRC, /if \(scriptSource && typeof scriptSource === 'object'/, '没接脚本源');
  assert.match(CTX_SRC, /extIds\.has\(sid\)/, '同名以扩展为准这条没实现');
  const scriptBlock = CTX_SRC.slice(CTX_SRC.indexOf('if (scriptSource && typeof scriptSource === \'object\''));
  assert.match(scriptBlock, /typeof scriptSource\.isWarm === 'function'/, '没热过要跳过');
  assert.match(scriptBlock, /scriptSource\.onCold\(sc\)/, '没热过要踢预热');
  assert.match(scriptBlock, /\.trim\(\)/, '空串不占位');
});
