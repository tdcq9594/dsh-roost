/**
 * 042：`extensions.strictRequired` 严格模式（必填缺失禁止启用）专项。
 *
 * 015 只做了「看得见」（面板红点 + 「缺 N 项」），本任务补「可选硬拦」：
 *   · 默认关（无该键 / `false`）= 与 015 **逐字节一致**，必填缺失只提示；
 *   · 开 = 必填缺失时**禁止启用**该扩展，并把缺的项点名返回；
 *   · 已启用的存量扩展**不被自动停用**（升级不把在跑的东西停掉）。
 *
 * 「启用」到底落在哪：本项目扩展是 MCP 子进程，**装完即接入**，没有独立的
 * 启停动作（015 已核实）。调用链是
 *   面板「安装/更新」→ `/quick {op:'extensions.market.install'}`
 *   → host 路由 → `extMarket.install()` → `registry.install()`
 *   → `secrets.issue()/sync()` 往 `api-clients.json` 写 `ext:<id>`（`enabled:true`）
 *   → `extEnabledOf()` 从此为 true。
 * 所以闸门挂在 host 那条路由**调市场之前**：拒绝时目录还没落位、
 * `api-clients.json` 也没写 —— 「被拒」就是「没启用」，不是「启用了再报警」。
 *
 * 跑法：node --test test/ext-strict-required.test.js（需先 npm run build:ts）
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

import {
  createExtRegistry, createClientStore, createExtSecrets, extEnabledOf,
  MANIFEST_FILE, SOURCE_FILE,
} from '../src/ext-registry.js';
import { createExtConfig } from '../src/ext-config.js';
import { createExtPanel } from '../src/ext-panel.js';

const HOMES = [];
after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});
function tmpHome() {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'roost-ext-strict-'));
  HOMES.push(d);
  return d;
}

const quiet = { warn: () => {}, info: () => {}, error: () => {} };

/** `strict` 传 `undefined` = config.json 里**没有**这个键（老用户的机器就是这样）。 */
function writeCfg(dir, strict) {
  const extensions = {};
  if (strict !== undefined) extensions.strictRequired = strict;
  fs.writeFileSync(join(dir, 'config.json'), `${JSON.stringify({ extensions }, null, 2)}\n`, 'utf8');
}
function readCfg(dir) {
  try { return JSON.parse(fs.readFileSync(join(dir, 'config.json'), 'utf8')); } catch { return {}; }
}

/** 必填两项的清单声明（与 015 的 `config` 口径一致：字段名 → 声明）。 */
const TWO_REQUIRED = {
  token: { type: 'string', label: '访问令牌', required: true },
  city: { type: 'string', label: '城市', required: true },
};
const ONE_REQUIRED = {
  token: { type: 'string', label: '访问令牌', required: true },
};

function manifestOf(id, configDecl = null) {
  const m = {
    id, serverName: id, name: `扩展${id}`, description: `${id} 的说明`,
    transport: 'stdio', command: 'node', args: ['server.mjs'],
    sha256: 'b'.repeat(64), size: 128, publishedAt: '2026-11-10',
  };
  if (configDecl) m.config = configDecl;
  return m;
}

/** 同一份数据目录上「重启一次」：宿主重开就是重建这几个实例。 */
function boot(dir) {
  const secrets = createExtSecrets({ dir, log: quiet });
  const clientStore = createClientStore({ dir });
  const registry = createExtRegistry({ dir, log: quiet, secrets, clientStore });
  const extCfg = createExtConfig({ dir, log: quiet });
  /** 与 host.js 的接线一致：`cfg` 传 getter（保存后立刻生效）。 */
  const panel = createExtPanel({
    dir, registry, clientStore, secrets, config: extCfg,
    cfg: () => readCfg(dir), log: quiet,
  });
  return { dir, secrets, clientStore, registry, extCfg, panel };
}

/**
 * 造一个夹具。
 * @param {object} o
 * @param {boolean|undefined} o.strict `config.extensions.strictRequired`
 * @param {object|null} o.decl 清单里的 `config` 声明
 * @param {object|null} o.values 预先保存的配置值
 * @param {boolean} o.layDown 只把目录铺到 `extensions/<id>`，**不签发令牌**
 *   （模拟「已落位但没启用」：被上一轮拦下 / 手写目录 / 备份还原）
 */
function rig({ strict, decl = null, values = null, layDown = false, id = 'stricttest' } = {}) {
  const dir = tmpHome();
  writeCfg(dir, strict);
  const tpl = join(tmpHome(), id);
  fs.mkdirSync(tpl, { recursive: true });
  fs.writeFileSync(join(tpl, MANIFEST_FILE), `${JSON.stringify(manifestOf(id, decl), null, 2)}\n`, 'utf8');

  const h = boot(dir);
  if (layDown || values) {
    const dest = join(dir, 'extensions', id);
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(join(dest, MANIFEST_FILE), fs.readFileSync(join(tpl, MANIFEST_FILE)));
    /**
     * 带 `.source.json` = 「市场装」而不是「用户手写」：手写目录 registry.install
     * 一律拒覆盖（foreign 保护），这里造的是「装过 / 落过位」的状态。
     */
    fs.writeFileSync(join(dest, SOURCE_FILE), JSON.stringify({ repo: 'market', tag: 'v1' }), 'utf8');
  }
  if (values) {
    /** 清单先落盘，`configSpecOf` 才读得到声明（否则写进去的是一份空 spec） */
    const saved = h.extCfg.save(id, h.registry.configSpecOf(id), values);
    assert.equal(saved.ok, true, saved.message);
  }
  return { ...h, id, tpl };
}

/**
 * 「启用」的入口。宿主上有闸门就问闸门，没有就按老行为放行。
 *
 * 基线树（7471c56）**没有** `enableGate`：这正是「修前必红」的判据 ——
 * T2 在基线上会拿到 `{ok:true}` 从而断言失败，而 T1/T3/T4/T5 走的是
 * 老路径（装完即启用），必须照旧绿。
 */
function gateOf(panel, id) {
  return typeof panel.enableGate === 'function'
    ? panel.enableGate(id)
    : { ok: true, id, missing: [] };
}

/** 与路由同序：先过闸门，再走安装（安装收尾签发令牌 = 启用）。 */
function enableVia(panel, registry, tpl, id) {
  const gate = gateOf(panel, id);
  if (gate.ok === false) return gate;
  const r = registry.install(tpl, { source: { repo: 'market', tag: 'v1' } });
  assert.equal(r.ok, true, r.reason);
  return { ...gate, install: r };
}

function clientsFile(dir) {
  const f = join(dir, 'api-clients.json');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
}

function rowOf(panel, id) {
  const row = panel.usageRows().rows.find((x) => x.id === id);
  assert.ok(row, `列表里没有 ${id}`);
  return row;
}

// ---------------------------------------------------------------------------
// T1–T5：模块层
// ---------------------------------------------------------------------------

test('T1 默认（config.json 没有 strictRequired）：必填为空也能启用，红点照旧', () => {
  const r = rig({ strict: undefined, decl: ONE_REQUIRED });
  const out = enableVia(r.panel, r.registry, r.tpl, r.id);

  assert.equal(out.ok, true, '默认关：必填缺失不该参与接入判定');
  assert.equal(extEnabledOf(r.clientStore)(r.id), true, '默认关必须照旧启用');
  /** 015 的展示一个字节都没动：红点仍在，只是不拦 */
  const st = rowOf(r.panel, r.id).configStatus;
  assert.equal(st.ok, false);
  assert.deepEqual(st.missing, ['访问令牌']);
});

test('T2 严格模式 + 缺 2 项：拒绝启用，missing 两项，api-clients.json 未写入', () => {
  const r = rig({ strict: true, decl: TWO_REQUIRED, layDown: true });
  const before = clientsFile(r.dir);
  const gate = gateOf(r.panel, r.id);

  assert.equal(gate.ok, false, '严格模式下缺必填必须拒绝启用');
  assert.equal(gate.reason, 'strict_required');
  assert.deepEqual(gate.missing, ['访问令牌', '城市'], '缺的项要逐条点名，不能只说「配置不完整」');
  assert.match(gate.message, /2 项必填/);
  assert.match(gate.message, /访问令牌/);

  /** 「拒绝」= 「没启用」：记录没写、文件没变（不是启用了再报警） */
  assert.equal(extEnabledOf(r.clientStore)(r.id), false);
  assert.equal(clientsFile(r.dir), before, '被拒时不能往 api-clients.json 写任何东西');
  assert.equal((r.clientStore.list() || []).length, 0);
});

test('T3 严格模式 + 必填齐全：正常启用', () => {
  const r = rig({ strict: true, decl: TWO_REQUIRED, values: { token: 't-1', city: '杭州' } });
  const out = enableVia(r.panel, r.registry, r.tpl, r.id);

  assert.equal(out.ok, true, out.message);
  assert.deepEqual(out.missing, []);
  assert.equal(extEnabledOf(r.clientStore)(r.id), true);
  assert.equal(rowOf(r.panel, r.id).configStatus.ok, true);
});

test('T4 严格模式 + 缺必填，但**保存配置**不被拦（防死锁）', () => {
  const r = rig({ strict: true, decl: TWO_REQUIRED, layDown: true });
  /** 前提：现在是缺的（用 015 的红点口径，不依赖闸门本身） */
  assert.equal(rowOf(r.panel, r.id).configStatus.ok, false);

  const saved = r.panel.saveConfig(r.id, { token: 't-2', city: '苏州' });
  assert.equal(saved.ok, true, '严格模式绝不能拦「保存配置」，否则必填永远补不上');

  /** 补完再启用：这条链必须是通的 */
  const out = enableVia(r.panel, r.registry, r.tpl, r.id);
  assert.equal(out.ok, true, out.message);
  assert.equal(extEnabledOf(r.clientStore)(r.id), true);
});

test('T5 存量：先关严格模式启用，再开严格模式重启 → 仍启用、不被自动停用', () => {
  const r = rig({ strict: false, decl: TWO_REQUIRED });
  const first = enableVia(r.panel, r.registry, r.tpl, r.id);
  assert.equal(first.ok, true);
  assert.equal(extEnabledOf(r.clientStore)(r.id), true);
  const clientsBefore = clientsFile(r.dir);

  /** 打开严格模式 + 重启（重建实例，等价于升级后重开 DSH） */
  writeCfg(r.dir, true);
  const after = boot(r.dir);

  assert.equal(extEnabledOf(after.clientStore)(r.id), true, '升级不该把已经在跑的扩展停掉');
  assert.equal(clientsFile(r.dir), clientsBefore, '启动路径不许改写客户端记录');
  /** 红点亮着，但扩展仍然启用 —— 这正是「只提示存量、不拦存量」 */
  assert.equal(rowOf(after.panel, r.id).configStatus.ok, false);
});

// ---------------------------------------------------------------------------
// T6：路由层（开关值 + 闸门真的挂在安装/启用那条链上）
// ---------------------------------------------------------------------------

const noop = () => {};

/** 不让测试真的去连外网（宿主 import 时可能碰 fetch）。 */
process.env.ROOST_NO_OPEN = '1';
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

/**
 * 起一个假宿主，只注册面板接口（跳过会 bind 端口的那条 effect）。
 * 造法与 `test/routes.test.js` 同源。
 */
async function bootHost(cfgPatch = {}) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'roost-ext-strict-route-'));
  HOMES.push(dir);
  fs.writeFileSync(join(dir, 'config.json'), JSON.stringify(cfgPatch), 'utf8');
  process.env.DSH_ROOST_DATA = dir;

  const routes = new Map();
  const fakeCtx = {
    agents: {
      get: () => null,
      create: async () => ({ id: 'a1', ctx: { systemPrompt: { context: noop }, tools: {} } }),
      list: () => [],
    },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's1' }) },
    systemPrompt: { context: () => noop },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return noop; } },
    config: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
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
    const headers = {};
    const res = {
      statusCode: 0,
      setHeader: (k, v) => { headers[String(k).toLowerCase()] = v; },
      writeHead: (code, h) => {
        res.statusCode = Number(code) || res.statusCode;
        for (const [k, v] of Object.entries(h || {})) headers[String(k).toLowerCase()] = v;
        return res;
      },
      end: (s) => { if (s !== undefined && s !== null) chunks.push(Buffer.from(String(s), 'utf8')); },
    };
    const req = {
      url: path,
      method,
      /** 真实面板请求就是这样：回环 Host + 同源标记（否则过不了 fence） */
      headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin' },
      [Symbol.asyncIterator]: async function* () {
        if (body) yield Buffer.from(JSON.stringify(body));
      },
    };
    await handler(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    const raw = Buffer.concat(chunks);
    const isJson = String(headers['content-type'] || '').includes('json');
    return {
      status: res.statusCode,
      headers,
      text: raw.toString('utf8'),
      json: isJson && raw.length ? JSON.parse(raw.toString('utf8')) : null,
    };
  };

  return { dir, call, off };
}

const extOp = (call, op, arg = {}) => call('/quick', {
  method: 'POST', body: { viaExt: '@panel', op, arg, chatId: '' },
});

/** 铺一个「缺 2 项必填、且没有令牌记录」的扩展目录。 */
function seedLooseExt(dir, id = 'looseext') {
  const d = join(dir, 'extensions', id);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(join(d, MANIFEST_FILE),
    `${JSON.stringify(manifestOf(id, TWO_REQUIRED), null, 2)}\n`, 'utf8');
}

test('T6 路由：extensions.get 回 strictRequired 与 config.json 一致；被拒时点名缺项', async () => {
  const on = await bootHost({ extensions: { strictRequired: true } });
  try {
    seedLooseExt(on.dir);
    const got = (await extOp(on.call, 'extensions.get')).json;
    assert.equal(got.strictRequired, true, '面板拿到的开关值必须与 config.json 一致');
    const row = got.rows.find((x) => x.id === 'looseext');
    assert.ok(row, '列表里要有刚铺的扩展');
    /** 015 的既有断言照旧：结构不变、缺的项还是那两项 */
    assert.equal(typeof row.configStatus.ok, 'boolean');
    assert.ok(Array.isArray(row.configStatus.missing));
    assert.equal(row.configStatus.ok, false);
    assert.deepEqual(row.configStatus.missing, ['访问令牌', '城市']);

    /**
     * 闸门真的挂在「安装/启用」那条链上：拒绝发生在调市场之前，
     * 所以返回体就是闸门自己的拒绝（而不是市场那边「索引拉不到」之类的错）。
     * 「拒绝时一个字节都没写」由 T2 在模块层盯（这里不重复，免得一条改坏
     * 同时打红两条用例）。
     */
    const blocked = await extOp(on.call, 'extensions.market.install', { id: 'looseext' });
    assert.equal(blocked.status, 400);
    assert.equal(blocked.json.ok, false);
    assert.equal(blocked.json.reason, 'strict_required');
    assert.deepEqual(blocked.json.missing, ['访问令牌', '城市']);
  } finally { on.off?.(); }

  /** 关掉之后（重载）开关值跟着变 —— 存进 config.json 就能保持 */
  const off = await bootHost({ extensions: { strictRequired: false } });
  try {
    const got = (await extOp(off.call, 'extensions.get')).json;
    assert.equal(got.strictRequired, false);
  } finally { off.off?.(); }
});
