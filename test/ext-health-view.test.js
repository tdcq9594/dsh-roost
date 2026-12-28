/**
 * 093 · 批4 尾项 · U58-min：插件服务健康二分（统一静态状态 + 逐行上屏）
 *
 * 覆盖：
 *   · 纯函数矩阵（ext-health-view.js）：扩展 / 脚本 5 态判定、优先级、
 *     label 截断与 reason 上限、反向泄漏对照、纯函数不改入参 / 不抛；
 *     summarizeHealth 计数守恒 + 空列表；
 *   · host 接线（ts-src/host.ts 去注释切片）：extensions.get 仍保留旧返回并
 *     追加 serviceState / health；extensions.market.list 在 extMarket.list(
 *     之后追加 classifyScript(；反向对照删 token 判 false；
 *   · 真路由集成（bootHost 同型夹具）：缺必填 → unconfigured/config_missing；
 *     forceDeny → disabled/disabled_tools；清理后 ok；旧字段仍在、health 守恒；
 *   · client 切片（client-src/client.ts 去注释）：已装行 serviceState 徽章 +
 *     configStatus 回退；脚本行 serviceState + x.disabled 回退；反向对照判 false。
 *
 * 跑法：node --test test/ext-health-view.test.js（需先 npm run build:ts）
 */
import { readClientSource } from './client-source.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import ts from 'typescript';

import { classifyExtension, classifyScript, summarizeHealth } from '../src/ext-health-view.js';
import { MANIFEST_FILE } from '../src/ext-registry.js';

const HOMES = [];
after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const readSrc = (rel) => readFileSync(join(ROOT, rel), 'utf8');

/** 去注释（TS 编译器负责：字符串 / 模板 / 正则里的 `//` 不会被误当注释） */
function codeOf(rel) {
  return ts.transpileModule(rel === 'client-src/client.ts' ? readClientSource(rel) : readSrc(rel), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      removeComments: true,
    },
  }).outputText;
}

/** host.ts 里一个 `case 'op':` 到下一个同缩进 case 之前（找不到返回空串） */
function sliceHostCase(src, name) {
  const needle = `case '${name}':`;
  const start = src.indexOf(needle);
  if (start < 0) return '';
  const rest = src.slice(start + 1);
  const m = /\n[ \t]*case '/.exec(rest);
  const end = m ? start + 1 + m.index : src.length;
  return src.slice(start, end);
}

/** client.ts 里一个 4 空格缩进的 `function name(` 到下一个同缩进 function 之前 */
function sliceClientFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) return '';
  const lineEnd = src.indexOf('\n', start);
  if (lineEnd < 0) return src.slice(start);
  const rest = src.slice(lineEnd + 1);
  const m = /\n    function /.exec(rest);
  const end = m ? lineEnd + 1 + m.index : src.length;
  return src.slice(start, end);
}

// ---------------------------------------------------------------------------
// 一、纯函数矩阵：扩展
// ---------------------------------------------------------------------------

test('E1 扩展字段齐全且无负面项 → ok/ok', () => {
  const st = classifyExtension({
    foreign: false, hasToken: true, configMissing: [], loadError: null,
    manifestOk: true, disabledTools: false, disabledToken: false, revoked: false,
  });
  assert.equal(st.state, 'ok');
  assert.equal(st.code, 'ok');
  assert.equal(st.reason, '本地静态检查通过');
  assert.equal(typeof st.hint, 'string');
});

test('E2 configMissing 非空 → unconfigured/config_missing，label 顺序保留', () => {
  const st = classifyExtension({
    foreign: false, hasToken: true, configMissing: ['访问令牌', '城市'],
    loadError: null, manifestOk: true, disabledTools: false, disabledToken: false,
  });
  assert.equal(st.state, 'unconfigured');
  assert.equal(st.code, 'config_missing');
  assert.ok(st.reason.startsWith('缺 2 项必填：'));
  assert.ok(st.reason.includes('访问令牌、城市'), 'label 顺序与缺项顺序一致');
  assert.equal(st.hint, '去「设置」补齐必填项');
});

test('E3 config_missing：label 截断 ≤24 字、reason 总长 ≤120 字', () => {
  const longLabel = '很长很长的配置项名称'.repeat(4); // 40 字
  const st = classifyExtension({ configMissing: [longLabel, '短项'], hasToken: true });
  assert.equal(st.code, 'config_missing');
  assert.ok(st.reason.includes('很短'.slice(0, 0) + '短项'));
  const afterColon = st.reason.slice(st.reason.indexOf('：') + 1);
  const first = afterColon.split('、')[0];
  assert.ok(Array.from(first).length <= 24, `label 截断后应 ≤24 字，实际 ${Array.from(first).length}`);
  assert.ok(first.endsWith('…'), '截断要带省略号');
  assert.ok(!st.reason.includes(longLabel), '不得保留超长原始 label');

  const many = Array.from({ length: 40 }, (_, i) => `必填项${i}`.repeat(5));
  const big = classifyExtension({ configMissing: many, hasToken: true });
  assert.equal(big.code, 'config_missing');
  assert.ok(Array.from(big.reason).length <= 120, 'reason 不得超过 120 字');
  assert.ok(big.reason.startsWith('缺 40 项必填：'));
});

test('E4 loadError.phase===\'requires\' → unconfigured/requires_unmet', () => {
  const st = classifyExtension({
    foreign: false, hasToken: true, configMissing: [], manifestOk: true,
    loadError: { id: 'x', at: 1, phase: 'requires', reason: 'ENOENT /home/secret/dep' },
  });
  assert.equal(st.state, 'unconfigured');
  assert.equal(st.code, 'requires_unmet');
  assert.equal(st.reason, '依赖未满足');
  assert.ok(!JSON.stringify(st).includes('/home/secret'), '不得复用 loadError.reason');
});

test('E5 loadError.phase===\'warm\' → broken/warm_failed', () => {
  const st = classifyExtension({
    foreign: false, hasToken: true, configMissing: [], manifestOk: true,
    loadError: { id: 'x', at: 1, phase: 'warm', reason: 'import failed: /abs/path/index.mjs' },
  });
  assert.equal(st.state, 'broken');
  assert.equal(st.code, 'warm_failed');
  assert.equal(st.reason, '装载/预热失败');
  assert.ok(!JSON.stringify(st).includes('/abs/path'), '不得复用原始异常路径');
});

test('E6 loadError 缺省 phase（非 requires）同样判 broken/warm_failed', () => {
  const st = classifyExtension({ hasToken: true, loadError: { reason: 'boom' } });
  assert.equal(st.state, 'broken');
  assert.equal(st.code, 'warm_failed');
});

test('E7 manifestOk===false → broken/manifest_changed（不输出 why 原文）', () => {
  const st = classifyExtension({
    hasToken: true, configMissing: [], loadError: null,
    manifestOk: false, manifestWhy: '读不到清单：C:\\Users\\me\\plugin.json 被改',
  });
  assert.equal(st.state, 'broken');
  assert.equal(st.code, 'manifest_changed');
  assert.equal(st.reason, 'plugin.json 在安装后被改动');
  assert.ok(!JSON.stringify(st).includes('plugin.json 被改'));
  assert.ok(!JSON.stringify(st).includes('Users'));
});

test('E8 disabledTools 优先级压过 broken/unconfigured（同时成立时先报 disabled）', () => {
  const st = classifyExtension({
    disabledTools: true, revoked: false, disabledToken: true,
    loadError: { phase: 'warm', reason: 'boom' }, manifestOk: false,
    configMissing: ['访问令牌'], hasToken: false, foreign: false,
  });
  assert.equal(st.state, 'disabled');
  assert.equal(st.code, 'disabled_tools');
  assert.equal(st.reason, '已被停用，工具调用被拒');
});

test('E9 revoked → disabled_revoked；disabledToken → disabled_token；均压过 broken', () => {
  const rev = classifyExtension({
    revoked: true, loadError: { phase: 'warm', reason: 'boom' }, configMissing: ['城市'], hasToken: false,
  });
  assert.equal(rev.state, 'disabled');
  assert.equal(rev.code, 'disabled_revoked');

  const tok = classifyExtension({
    disabledToken: true, loadError: { phase: 'warm', reason: 'boom' }, manifestOk: false, hasToken: false,
  });
  assert.equal(tok.state, 'disabled');
  assert.equal(tok.code, 'disabled_token');
  assert.equal(tok.reason, '访问令牌已停用');
});

test('E10 foreign===true 且 hasToken===false 不误报 token_missing → ok', () => {
  const st = classifyExtension({
    foreign: true, hasToken: false, configMissing: [], loadError: null,
    manifestOk: true, disabledTools: false, disabledToken: false,
  });
  assert.equal(st.state, 'ok');
  assert.equal(st.code, 'ok');
});

test('E11 hasToken===false 且 foreign!==true → unconfigured/token_missing', () => {
  const st = classifyExtension({
    foreign: false, hasToken: false, configMissing: [], loadError: null, manifestOk: true,
  });
  assert.equal(st.state, 'unconfigured');
  assert.equal(st.code, 'token_missing');
  assert.equal(st.reason, '尚未签发访问令牌');

  const noForeignKey = classifyExtension({ hasToken: false, manifestOk: true });
  assert.equal(noForeignKey.code, 'token_missing', 'foreign 缺失按非 foreign 处理');
});

test('E12 空对象 / 非对象 / 全无有效字段 → unknown/unknown', () => {
  for (const input of [undefined, null, 42, 'bili', [], {}, { warm: false }, { unrelated: 'x' }]) {
    const st = classifyExtension(input);
    assert.equal(st.state, 'unknown', `输入 ${JSON.stringify(input)} 应判 unknown`);
    assert.equal(st.code, 'unknown');
    assert.equal(st.reason, '信息不足，无法判定');
  }
});

test('E13 反向泄漏对照：原始错误文本 / 路径 / 密钥绝不进 reason/hint', () => {
  const secret = 'sk-live-9f8e7d6c5b4a /home/secret/cookies.txt ENOENT stack: at foo (/srv/app.js:1)';
  const inputs = [
    { loadError: { phase: 'warm', reason: secret }, hasToken: true },
    { loadError: { phase: 'requires', reason: secret }, hasToken: true },
    { manifestOk: false, manifestWhy: secret, hasToken: true },
    { configMissing: ['访问令牌'], configValue: secret, hasToken: true },
    { hasToken: false, foreign: false, loadError: { phase: 'warm', reason: secret } },
    { history: secret },
  ];
  for (const input of inputs) {
    const st = classifyExtension(input);
    const text = JSON.stringify(st);
    for (const leak of ['sk-live', '/home/secret', 'cookies.txt', 'ENOENT', '/srv/app.js']) {
      assert.ok(!text.includes(leak), `输出泄漏了 ${leak}：${text}`);
    }
  }
  const scr = classifyScript({ installed: true, disabled: true, disabledReason: 'crash', runtime: secret });
  for (const leak of ['sk-live', '/home/secret', 'ENOENT']) {
    assert.ok(!JSON.stringify(scr).includes(leak), `脚本输出泄漏了 ${leak}`);
  }
});

test('E14 纯函数：不改入参、不抛（冻结对象 / 怪值）', () => {
  const input = Object.freeze({
    configMissing: Object.freeze(['访问令牌']), hasToken: Object.freeze(false),
    loadError: Object.freeze({ phase: 'requires', reason: 'x' }), manifestOk: true,
  });
  const before = JSON.stringify(input);
  const st = classifyExtension(input);
  assert.equal(st.code, 'config_missing');
  assert.equal(JSON.stringify(input), before, '入参不得被修改');

  const weird = { manifestOk: { ok: false }, disabledTools: 'true', loadError: 'boom', configMissing: '访问令牌' };
  assert.doesNotThrow(() => classifyExtension(weird));
  const w = classifyExtension(weird);
  assert.equal(typeof w.state, 'string');
  assert.equal(typeof w.code, 'string');
});

// ---------------------------------------------------------------------------
// 二、纯函数矩阵：脚本
// ---------------------------------------------------------------------------

test('S1 脚本崩溃自动停用 → broken/crash（streak 有值用句内次数）', () => {
  const st = classifyScript({
    installed: true, disabled: true, disabledReason: 'crash', rev: 'x',
    runtime: 'worker', scriptsEnabled: true, crashStreak: 5, hangStreak: 0, nextWarmAt: 0,
  });
  assert.equal(st.state, 'broken');
  assert.equal(st.code, 'crash');
  assert.equal(st.reason, '连续崩溃 5 次已停用');
  assert.equal(st.hint, '点「重试」；再次失败请查看日志');

  const bare = classifyScript({ installed: true, disabled: true, disabledReason: 'crash', scriptsEnabled: true });
  assert.equal(bare.reason, '连续崩溃 3 次已停用', 'streak 缺失用默认阈值 3');
});

test('S2 脚本卡住自动停用 → broken/hang', () => {
  const st = classifyScript({
    installed: true, disabled: true, disabledReason: 'hang', runtime: 'worker',
    scriptsEnabled: true, crashStreak: 0, hangStreak: 4, nextWarmAt: 0,
  });
  assert.equal(st.state, 'broken');
  assert.equal(st.code, 'hang');
  assert.equal(st.reason, '连续卡住 4 次已停用');
  assert.equal(st.hint, '点「重试」；检查脚本是否有死循环或长阻塞');
});

test('S3 scriptsEnabled===false → disabled/scripts_off（压过常态 ok）', () => {
  const st = classifyScript({ installed: true, disabled: false, disabledReason: '', revoked: false, runtime: 'inprocess', scriptsEnabled: false, crashStreak: 0, hangStreak: 0, nextWarmAt: 0 });
  assert.equal(st.state, 'disabled');
  assert.equal(st.code, 'scripts_off');
  assert.equal(st.reason, '脚本总开关已关闭');
});

test('S4 脚本 revoked===true → disabled/disabled_revoked', () => {
  const st = classifyScript({ installed: true, disabled: false, disabledReason: '', revoked: true, runtime: 'worker', scriptsEnabled: true });
  assert.equal(st.state, 'disabled');
  assert.equal(st.code, 'disabled_revoked');
});

test('S5 其它/缺省 disabledReason 的停用 → disabled/disabled_config', () => {
  for (const reason of ['user', '', undefined]) {
    const st = classifyScript({ installed: true, disabled: true, disabledReason: reason, revoked: false, runtime: 'worker', scriptsEnabled: true });
    assert.equal(st.state, 'disabled');
    assert.equal(st.code, 'disabled_config');
    assert.equal(st.reason, '配置中已停用');
  }
});

test('S6 已装且无负面项 → ok/ok；未装不产出（null）', () => {
  const st = classifyScript({ installed: true, disabled: false, disabledReason: '', revoked: false, runtime: 'worker', scriptsEnabled: true, crashStreak: 0, hangStreak: 0, nextWarmAt: 0 });
  assert.equal(st.state, 'ok');
  assert.equal(st.code, 'ok');
  assert.equal(st.reason, '本地静态检查通过');

  for (const input of [undefined, null, {}, { installed: false, disabled: true, disabledReason: 'crash' }, { installed: 'true' }]) {
    assert.equal(classifyScript(input), null, '未装/非对象不得产出 serviceState');
  }
});

test('S7 installed 但全无有效字段 → unknown；crash 压过总闸（自动停用优先报 broken）', () => {
  const unk = classifyScript({ installed: true });
  assert.equal(unk.state, 'unknown');
  assert.equal(unk.code, 'unknown');

  const both = classifyScript({ installed: true, disabled: true, disabledReason: 'crash', scriptsEnabled: false, revoked: true });
  assert.equal(both.state, 'broken');
  assert.equal(both.code, 'crash', '崩溃停用必须先报 broken 给出「重试」');
});

// ---------------------------------------------------------------------------
// 三、summarizeHealth
// ---------------------------------------------------------------------------

test('SM1 summarizeHealth 计数守恒（各项之和 = total）+ 空列表 / 非法条目归 unknown', () => {
  assert.deepEqual(summarizeHealth([]), { total: 0, ok: 0, disabled: 0, unconfigured: 0, broken: 0, unknown: 0 });
  const list = [
    classifyExtension({ hasToken: true, manifestOk: true }),
    classifyExtension({ configMissing: ['token'] }),
    classifyExtension({ disabledTools: true }),
    classifyExtension({ loadError: { phase: 'warm', reason: 'x' } }),
    classifyExtension({}),
    classifyExtension({ loadError: { phase: 'warm', reason: 'x' } }),
    null,
  ];
  const s = summarizeHealth(list);
  assert.equal(s.total, list.length);
  assert.equal(s.ok, 1);
  assert.equal(s.unconfigured, 1);
  assert.equal(s.disabled, 1);
  assert.equal(s.broken, 2);
  assert.equal(s.unknown, 2, 'unknown 状态 + 非法条目都计 unknown');
  assert.equal(s.ok + s.disabled + s.unconfigured + s.broken + s.unknown, s.total);
  assert.deepEqual(summarizeHealth(null), { total: 0, ok: 0, disabled: 0, unconfigured: 0, broken: 0, unknown: 0 });
});

// ---------------------------------------------------------------------------
// 四、host 接线源码切片（去注释防假阳性）
// ---------------------------------------------------------------------------

const HOST = codeOf('ts-src/host.ts');

function hostWiringOk(src) {
  const getCase = sliceHostCase(src, 'extensions.get');
  const mktCase = sliceHostCase(src, 'extensions.market.list');
  if (!getCase || !mktCase) return false;
  // 旧返回契约：usageRows / extHealth.list() / status 都还在
  if (!getCase.includes('extPanel.usageRows()')) return false;
  if (!getCase.includes('loadErrors: extHealth.list()')) return false;
  if (!getCase.includes('status: extPanel.status()')) return false;
  // 新追加：逐行 serviceState + 顶层 health
  if (!getCase.includes('classifyExtension(')) return false;
  if (!getCase.includes('serviceState')) return false;
  if (!getCase.includes('summarizeHealth(')) return false;
  if (!getCase.includes('health:')) return false;
  // 市场列表：在 extMarket.list( 之后对已装脚本行追加 serviceState
  const listAt = mktCase.indexOf('extMarket.list(');
  const clsAt = mktCase.indexOf('classifyScript(');
  if (listAt < 0 || clsAt < 0 || clsAt < listAt) return false;
  if (!mktCase.includes('serviceState')) return false;
  if (!mktCase.includes('installed !== true')) return false;
  return true;
}

test('H1 host 接线：extensions.get 保留旧字段并追加 serviceState/health；market.list 在 extMarket.list( 之后追加 classifyScript', () => {
  assert.equal(hostWiringOk(HOST), true);
  const getCase = sliceHostCase(HOST, 'extensions.get');
  assert.ok(getCase.includes('mcp__${id}__*'), 'forceDeny 规则按 mcp__<id>__* 匹配');
  assert.ok(getCase.includes('manifestStateOf('), '清单是否被改走 manifestStateOf');
  assert.ok(getCase.includes('extHealth.get('), '预热失败走 extHealth.get');
  assert.ok(!/saveConfig\(|patchConfig\(|writeFileSync\(/.test(getCase), 'extensions.get 不得写盘');
  const mktCase = sliceHostCase(HOST, 'extensions.market.list');
  assert.ok(mktCase.includes('scriptSupervisor.stateOf('), '脚本监督状态与 /status.scriptHealth 同源');
});

test('H2 host 切片反向对照：删 token 的假片段判 false', () => {
  assert.equal(hostWiringOk(HOST.replace(/classifyExtension\(/g, 'noop(')), false, '删 classifyExtension( 判 false');
  assert.equal(hostWiringOk(HOST.replace(/summarizeHealth\(/g, 'noop(')), false, '删 summarizeHealth( 判 false');
  assert.equal(hostWiringOk(HOST.replace(/classifyScript\(/g, 'noop(')), false, '删 classifyScript( 判 false');
  assert.equal(hostWiringOk(HOST.replace(/loadErrors: extHealth\.list\(\)/g, 'loadErrors: []')), false, '破坏旧 loadErrors 契约判 false');
  const fake = "case 'extensions.get': { return send(res, 200, { ok: true, ...extPanel.usageRows(), status: extPanel.status(), loadErrors: extHealth.list() }); }\n            case 'extensions.market.list': { const r = await extMarket.list({}); return send(res, 200, r); }\n            case 'x': {}";
  assert.equal(hostWiringOk(fake), false, '旧版无 serviceState 片段判 false');
});

// ---------------------------------------------------------------------------
// 五、真路由集成（bootHost 夹具，仿 test/ext-strict-required.test.js）
// ---------------------------------------------------------------------------

const noop = () => {};
process.env.ROOST_NO_OPEN = '1';
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

async function bootHost(cfgPatch = {}) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'roost-ext-health-route-'));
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
      headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin' },
      [Symbol.asyncIterator]: async function* () {
        if (body) yield Buffer.from(JSON.stringify(body));
      },
    };
    await handler(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    const raw = Buffer.concat(chunks);
    const isJson = String(headers['content-type'] || '').includes('json');
    return { status: res.statusCode, headers, text: raw.toString('utf8'), json: isJson && raw.length ? JSON.parse(raw.toString('utf8')) : null };
  };

  return { dir, call, off };
}

const extOp = (call, op, arg = {}) => call('/quick', {
  method: 'POST', body: { viaExt: '@panel', op, arg, chatId: '' },
});

const TWO_REQUIRED = {
  token: { type: 'string', label: '访问令牌', required: true },
  city: { type: 'string', label: '城市', required: true },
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

function seedExt(dir, id, decl = null) {
  const d = join(dir, 'extensions', id);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(join(d, MANIFEST_FILE), `${JSON.stringify(manifestOf(id, decl), null, 2)}\n`, 'utf8');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('I1 真路由：缺必填 → unconfigured/config_missing；forceDeny → disabled/disabled_tools；清理后 ok；旧字段与 health 守恒', async () => {
  const h = await bootHost({ extensions: { strictRequired: false } });
  try {
    seedExt(h.dir, 'looseext', TWO_REQUIRED);
    seedExt(h.dir, 'plainext', null);

    const got = (await extOp(h.call, 'extensions.get')).json;
    assert.equal(got.ok, true);
    assert.equal(Array.isArray(got.rows), true);
    assert.ok(Array.isArray(got.loadErrors), '旧 loadErrors 字段仍在');
    assert.ok(got.status && typeof got.status === 'object', '旧 status 字段仍在');
    assert.equal(typeof got.strictRequired, 'boolean');
    assert.equal(typeof got.enabled, 'boolean');
    assert.equal(typeof got.problems !== 'undefined', true);

    const loose = got.rows.find((x) => x.id === 'looseext');
    const plain = got.rows.find((x) => x.id === 'plainext');
    assert.ok(loose && plain);
    // 既有字段原样保留
    assert.equal(loose.configStatus.ok, false);
    assert.deepEqual(loose.configStatus.missing, ['访问令牌', '城市']);
    assert.equal(typeof loose.hasToken, 'boolean');
    assert.equal(typeof loose.foreign, 'boolean');
    // 新字段
    assert.equal(loose.serviceState.state, 'unconfigured');
    assert.equal(loose.serviceState.code, 'config_missing');
    assert.ok(loose.serviceState.reason.includes('访问令牌、城市'));
    assert.equal(plain.serviceState.state, 'ok', '手写且无必填的扩展静态检查通过');
    assert.equal(plain.serviceState.code, 'ok');

    // health 汇总守恒
    for (const k of ['total', 'ok', 'disabled', 'unconfigured', 'broken', 'unknown']) {
      assert.equal(typeof got.health[k], 'number', `health.${k} 应为数字`);
    }
    assert.equal(got.health.total, got.rows.length);
    assert.equal(got.health.ok + got.health.disabled + got.health.unconfigured + got.health.broken + got.health.unknown, got.health.total);
    assert.ok(got.health.unconfigured >= 1);
    assert.ok(got.health.ok >= 1);

    // 写 capabilities.json forceDeny → plainext 变已停用（disabled_tools）
    const capFile = join(h.dir, 'capabilities.json');
    fs.writeFileSync(capFile, JSON.stringify({ forceDeny: ['mcp__plainext__*'] }, null, 2), 'utf8');
    await sleep(25);
    const got2 = (await extOp(h.call, 'extensions.get')).json;
    const plain2 = got2.rows.find((x) => x.id === 'plainext');
    const loose2 = got2.rows.find((x) => x.id === 'looseext');
    assert.equal(plain2.serviceState.state, 'disabled');
    assert.equal(plain2.serviceState.code, 'disabled_tools');
    assert.equal(loose2.serviceState.code, 'config_missing', '其它扩展不受影响');
    assert.equal(plain2.hasToken, plain.hasToken, '既有字段值不变');
    assert.equal(got2.health.disabled, got.health.disabled + 1);
    assert.equal(got2.health.total, got2.rows.length);

    // 清理 forceDeny → plainext 回到 ok
    fs.rmSync(capFile, { force: true });
    await sleep(25);
    const got3 = (await extOp(h.call, 'extensions.get')).json;
    const plain3 = got3.rows.find((x) => x.id === 'plainext');
    assert.equal(plain3.serviceState.state, 'ok');
    assert.equal(plain3.serviceState.code, 'ok');
    // extensions.status 行为不变（不带 rows / health）
    const st = (await extOp(h.call, 'extensions.status')).json;
    assert.equal(st.ok, true);
    assert.ok(Array.isArray(st.loadErrors), 'extensions.status 仍带 loadErrors');
    assert.equal('health' in st, false, 'extensions.status 行为不变，不加 health');
  } finally {
    h.off?.();
  }
});

// ---------------------------------------------------------------------------
// 六、client 切片（去注释）
// ---------------------------------------------------------------------------

const CLIENT = codeOf('client-src/client.ts');

function clientWiringOk(src) {
  const block = sliceClientFn(src, 'ExtSettingsBlock');
  const badge = sliceClientFn(src, 'serviceBadgeOf');
  if (!block || !badge) return false;
  // 已装行：serviceState 优先
  if (!block.includes('x.serviceState')) return false;
  if (!block.includes('serviceBadgeOf(')) return false;
  // 回退：旧 configStatus 红点
  if (!block.includes("configStatus.ok === false")) return false;
  if (!block.includes('配置不完整 · 缺')) return false;
  // 脚本行：x.disabled 回退
  if (!block.includes("已停用（${x.disabledReason === 'hang' ? '卡住' : '崩溃'}）")) return false;
  // 徽章文案：故障 / 没配 / 已停用 / 未检测
  if (!badge.includes("'故障'")) return false;
  if (!badge.includes('没配')) return false;
  if (!badge.includes('已停用')) return false;
  if (!badge.includes('未检测')) return false;
  // 不新增 useState 读 serviceState、不发新请求
  if (/useState\([^)]*serviceState/.test(block)) return false;
  return true;
}

test('C1 client 切片：已装行按 serviceState 渲染徽章并保留 configStatus 回退；脚本行保留 x.disabled 回退', () => {
  assert.equal(clientWiringOk(CLIENT), true);
  const block = sliceClientFn(CLIENT, 'ExtSettingsBlock');
  assert.ok(block.includes('title: b.title'), '徽章 title 用服务端 reason');
  assert.ok(block.includes('onClick: b.cfgLink ? () => openCfg(x.id) : undefined'), '没配徽章可点开设置');
  const badge = sliceClientFn(CLIENT, 'serviceBadgeOf');
  assert.ok(badge.includes("code === 'manifest_changed' ? '故障（清单被改）'"));
  assert.ok(badge.includes("code === 'crash' ? '故障（崩溃）'"));
  assert.ok(badge.includes("code === 'hang' ? '故障（卡住）'"));
  assert.ok(badge.includes("code === 'token_missing' ? '没配（未授权）'"));
  assert.ok(badge.includes("code === 'disabled_revoked' ? '已停用（已撤回）'"));
  assert.match(badge, /if \(state === 'ok'\)\s*return null/, 'ok 不画徽章');
});

test('C2 client 切片反向对照：删 serviceState / 回退 token 的假片段判 false', () => {
  assert.equal(clientWiringOk(CLIENT.replace(/x\.serviceState/g, 'x.__none__')), false, '删 serviceState 判 false');
  assert.equal(clientWiringOk(CLIENT.replace(/configStatus\.ok === false/g, 'false')), false, '删 configStatus 回退判 false');
  assert.equal(clientWiringOk(CLIENT.replace(/已停用（\$\{x\.disabledReason === 'hang' \? '卡住' : '崩溃'\}）/g, '')), false, '删脚本旧回退判 false');
  assert.equal(clientWiringOk(CLIENT.replace(/function serviceBadgeOf/g, 'function noopBadge')), false, '删徽章纯函数判 false');
  const oldSnippet = "function ExtSettingsBlock() { return x.configStatus && x.configStatus.ok === false ? '配置不完整 · 缺' : null }";
  assert.equal(clientWiringOk(oldSnippet), false, '旧版无 serviceState 片段判 false');
});
