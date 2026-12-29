/**
 * 174 B3b：统一异步任务与子智能体委派收口（默认翻常开 + 面板卡 10 + 只读 /tasks + 文档）。
 *
 * 覆盖任务书 test/delegation-b3b.test.js 的 ①–⑨：
 *   ① 默认 enabled/forceDelegate===true 且其它默认值不变
 *   ② 显式 false 保持、缺省取 true
 *   ③ 旧键迁移 timeoutSec→reviewTimeoutSec、maxPerTurn 丢弃
 *   ④ features.chatSubagent default true/label/desc/affects/offHint/advanced/FEATURE_HOME
 *   ⑤ 能力页/功能关闭回退语义（feature 关 → roost_task 不在工具集、主会话不收紧；开 → planDenyTools 收本机工具）
 *   ⑥ 面板卡 10 源码契约（控件字段映射/数值范围/只读说明/无 keepReadOnly/无新页签/既有卡编号不变/调 GET /tasks）
 *   ⑦ GET /tasks 行为（脱敏白名单字段、不含 goal/result、空运行时、无写方法、鉴权口径）
 *   ⑧ 文档守护（README/USER-MANUAL 覆盖 chat.subagent.* 全部键与默认值/迁移/新消息章节/<interruptible> 退役；API.md /tasks）
 *   ⑨ 版本为 1.5.3（发版后同步）、RELEASE_NOTES.md 顶部为 v1.5.3 且未留草稿代号
 *
 * 仅改 ts-src 后 build:ts；测试一律 import 构建产物 src/*.js（同现有测试惯例）。
 */
import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEFAULTS, loadConfig } from '../src/config.js';
import { DEFAULT_SUBAGENT_CFG, normalizeChatSubagent } from '../src/subagent-bridge.js';
import {
  FEATURES, FEATURE_HOME, FEATURE_GROUPS, featureDef, readFeatures,
  forcedDenyTools, visibleFeatures,
} from '../src/features.js';
import { isForcedDelegationActive } from '../src/delegation-tool.js';

const ROOT = new URL('../', import.meta.url);
const readSrc = (p) => readFileSync(new URL(p, ROOT), 'utf8');
const clientSrc = readClientSource('client-src/client.ts');
const hostSrc = readSrc('ts-src/host.ts');
const apiMd = readSrc('docs/API.md');
const readmeMd = readSrc('README.md');
const manualMd = readSrc('docs/USER-MANUAL.md');
const pkg = JSON.parse(readSrc('package.json'));

/** 从大段源码里截一张 GCard 卡（按 n 号定位，仅认 h(GCard, { 附近的编号；限制长度避免跨出组件） */
function cardByN(src, n) {
  const marker = `n: '${n}'`;
  let at = -1;
  let from = 0;
  for (;;) {
    const i = src.indexOf(marker, from);
    if (i < 0) break;
    if (src.slice(Math.max(0, i - 80), i).includes('h(GCard')) { at = i; break; }
    from = i + marker.length;
  }
  if (at < 0) return '';
  const next = src.indexOf('h(GCard,', at + marker.length);
  const end = next > at && next - at < 4000 ? next : at + 3200;
  return src.slice(at, Math.min(end, at + 3200));
}

/* ------------------------------------------------------------------ */
/* ① 默认值（B3b 最终生效值）                                          */
/* ------------------------------------------------------------------ */
test('B3b-① 027 后默认 enabled=true、forceDelegate=false + _schema:2，其余 14 键默认值不变', () => {
  const expected = {
    enabled: true,
    forceDelegate: false,
    agentPreset: 'roost-subagent',
    workspacePreset: 'roost-subagent-workspace',
    taskTimeoutMin: 30,
    maxActive: 6,
    maxActivePerUser: 2,
    resultMaxChars: 4000,
    maxTaskChars: 8000,
    reviewTimeoutSec: 120,
    allowInGroup: false,
    allowAdmin: false,
    dedupeWindowSec: 60,
    noticeRetries: 3,
    keepReadOnly: false,
    sentContextWindowSec: 180,
    _schema: 2,
  };
  assert.deepEqual(DEFAULTS.chat.subagent, expected, 'DEFAULTS.chat.subagent 必须是 027 默认值');
  assert.deepEqual(DEFAULT_SUBAGENT_CFG, expected, 'DEFAULT_SUBAGENT_CFG 同源同值');
  // 16 个配置键 + 1 个内部迁移标记 _schema，无旧键
  assert.equal(Object.keys(expected).length, 17);
  assert.equal('timeoutSec' in DEFAULTS.chat.subagent, false, '旧 timeoutSec 不进默认块');
  assert.equal('maxPerTurn' in DEFAULTS.chat.subagent, false, 'maxPerTurn 不进默认块');
});

/* ------------------------------------------------------------------ */
/* ② 显式 false 保持 + 缺省取默认 false + 一次性迁移                    */
/* ------------------------------------------------------------------ */
test('B3b-② 显式 false 保持（布尔与字符串），缺省/非法回落默认 false；无标记旧 true 迁为 false', () => {
  // 显式 false：归一化不得改回 true
  assert.equal(normalizeChatSubagent({ enabled: false }).enabled, false);
  assert.equal(normalizeChatSubagent({ forceDelegate: false }).forceDelegate, false);
  assert.equal(normalizeChatSubagent({ enabled: 'false' }).enabled, false);
  assert.equal(normalizeChatSubagent({ forceDelegate: 'false' }).forceDelegate, false);
  // 缺省 / 空 / 非法 → 取新默认 false
  assert.equal(normalizeChatSubagent(undefined).enabled, true);
  assert.equal(normalizeChatSubagent(null).forceDelegate, false);
  assert.equal(normalizeChatSubagent({}).enabled, true);
  assert.equal(normalizeChatSubagent({ agentPreset: 'only-this' }).forceDelegate, false);
  assert.equal(normalizeChatSubagent({ enabled: 'maybe' }).enabled, true, '认不出的布尔回落默认 true');
  // 无标记旧配置的 true（布尔/字符串）一次性迁为 false
  assert.equal(normalizeChatSubagent({ enabled: true, forceDelegate: true }).enabled, true);
  assert.equal(normalizeChatSubagent({ enabled: true, forceDelegate: true }).forceDelegate, false, '旧配置无标记一律迁 false');
  assert.equal(normalizeChatSubagent({ enabled: 'true' }).forceDelegate, false);
  // 带标记后才保留用户显式 true
  assert.equal(normalizeChatSubagent({ _schema: 2, forceDelegate: true }).forceDelegate, true, '带标记显式 true 保留');
  assert.equal(normalizeChatSubagent({ _schema: 2, forceDelegate: 'true' }).forceDelegate, true);
  assert.equal(normalizeChatSubagent({ _schema: 2, forceDelegate: false }).forceDelegate, false);
  assert.equal(normalizeChatSubagent({ _schema: 2 }).forceDelegate, false, '带标记缺失 → 默认 false');
  // 输出恒带当前迁移标记且幂等
  assert.equal(normalizeChatSubagent({})._schema, 2);
  assert.equal(normalizeChatSubagent({ forceDelegate: true })._schema, 2);
  assert.equal(normalizeChatSubagent(normalizeChatSubagent({ forceDelegate: true })).forceDelegate, false);
});

test('B3b-② loadConfig 路径：盘上显式 false 不被 merge/归一化改回 true', () => {
  const dir = mkdtempSync(join(tmpdir(), 'b3b-load-'));
  const prev = process.env.DSH_ROOST_DATA;
  try {
    process.env.DSH_ROOST_DATA = dir;
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      chat: { subagent: { enabled: false, forceDelegate: false } },
    }), 'utf8');
    const cfg = loadConfig();
    assert.equal(cfg.chat.subagent.enabled, false, '显式 false 必须存活');
    assert.equal(cfg.chat.subagent.forceDelegate, false, '显式 false 必须存活');
    // 同段其它缺键仍取新默认
    assert.equal(cfg.chat.subagent.maxActive, 6);
    assert.equal(cfg.chat.subagent.sentContextWindowSec, 180);
  } finally {
    if (prev === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B3b-② loadConfig 路径：盘上完全没有 subagent 段 → 取新默认（enabled true / forceDelegate false）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'b3b-load2-'));
  const prev = process.env.DSH_ROOST_DATA;
  try {
    process.env.DSH_ROOST_DATA = dir;
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ chat: { typing: true } }), 'utf8');
    const cfg = loadConfig();
    assert.equal(cfg.chat.subagent.enabled, true);
    assert.equal(cfg.chat.subagent.forceDelegate, false);
    assert.equal(cfg.chat.subagent._schema, 2);
  } finally {
    if (prev === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* ③ 旧键迁移                                                         */
/* ------------------------------------------------------------------ */
test('B3b-③ timeoutSec→reviewTimeoutSec（新键优先）、maxPerTurn 丢弃', () => {
  const n = normalizeChatSubagent({ timeoutSec: 300 });
  assert.equal(n.reviewTimeoutSec, 300);
  assert.equal('timeoutSec' in n, false);
  assert.equal(normalizeChatSubagent({ timeoutSec: 300, reviewTimeoutSec: 60 }).reviewTimeoutSec, 60, '新键优先');
  assert.equal(normalizeChatSubagent({ reviewTimeoutSec: 60, timeoutSec: 300 }).reviewTimeoutSec, 60, '与顺序无关');
  assert.equal(normalizeChatSubagent({ timeoutSec: 5 }).reviewTimeoutSec, 10, '夹 10..600');
  assert.equal(normalizeChatSubagent({ timeoutSec: 9999 }).reviewTimeoutSec, 600);
  const withOld = normalizeChatSubagent({ maxPerTurn: 3, timeoutSec: 200 });
  assert.equal('maxPerTurn' in withOld, false, 'maxPerTurn 读入即丢');
  assert.equal(withOld.reviewTimeoutSec, 200);
});

/* ------------------------------------------------------------------ */
/* ④ features.chatSubagent                                            */
/* ------------------------------------------------------------------ */
test('B3b-④ features.chatSubagent default true / 文案 / affects / 分组 / 归属', () => {
  const def = featureDef('chatSubagent');
  assert.ok(def);
  assert.equal(def.default, true, 'B3b 翻正 default:true');
  assert.deepEqual(def.affects, ['roost_task']);
  assert.equal(def.source, 'config');
  assert.deepEqual(def.path, ['chat', 'subagent', 'enabled']);
  assert.equal(def.advanced, true);
  assert.equal(def.label, '后台任务委派（默认开）');
  assert.equal(def.desc, '把长任务/耗时多步交给后台子会话执行（本机文件/命令工具交给后台子会话；联网/MCP 等取决于子预设，默认 roost-subagent 未挂），主会话默认直接处理；强制委派（高级）会收走主会话本机/联网工具');
  assert.equal(def.offHint, '关闭后主会话不再注册 roost_task（本机/联网工具照常直接可用），已运行的任务会完成并按通知回报。');
  assert.equal(FEATURE_HOME.chatSubagent, 'talk');
  const groups = FEATURE_GROUPS.filter((g) => g.ids.includes('chatSubagent'));
  assert.equal(groups.length, 1, '只在 advanced 一组');
  assert.equal(groups[0].id, 'advanced');
  assert.ok(visibleFeatures().some((f) => f.id === 'chatSubagent'));
});

/* ------------------------------------------------------------------ */
/* ⑤ 能力页/关闭回退语义                                               */
/* ------------------------------------------------------------------ */
test('B3b-⑤ 默认开不收 roost_task；显式关才收；readFeatures 缺省开', () => {
  const pool = ['roost_task', 'memory_search', 'read', 'write'];
  // 默认开（DEFAULTS）→ 不收 roost_task
  assert.equal(readFeatures({}, {}).chatSubagent, true, '裸 cfg 缺省视为开');
  assert.equal(forcedDenyTools(DEFAULTS, {}, pool).includes('roost_task'), false);
  // 显式关 → 收 roost_task
  assert.equal(readFeatures({ chat: { subagent: { enabled: false } } }, {}).chatSubagent, false);
  assert.ok(forcedDenyTools({ chat: { subagent: { enabled: false } } }, {}, pool).includes('roost_task'));
  assert.equal(readFeatures({ chat: { subagent: { enabled: 'false' } } }, {}).chatSubagent, false);
  // 显式开 → 不收
  assert.ok(!forcedDenyTools({ chat: { subagent: { enabled: true } } }, {}, pool).includes('roost_task'));
  // forcedDenyTools 仍只吐池内名字
  assert.deepEqual(forcedDenyTools(DEFAULTS, {}, ['read', 'write']), []);
});

test('B3b-⑤ forceDelegate 默认 false；带标记显式 true/false 判定矩阵（delegation-tool）', () => {
  const owner = { bucket: 'owner', kind: 'c2c', user: 'u', fromVerifiedTextMessage: true };
  const cfgOf = (o = {}) => ({ chat: { subagent: { _schema: 2, enabled: true, forceDelegate: true, ...o } } });
  // 默认（DEFAULTS：enabled true / forceDelegate false）→ 不强制委派
  assert.equal(isForcedDelegationActive({ cfg: DEFAULTS, actor: owner, supported: true }), false);
  // 带标记显式 true → 强制委派生效
  assert.equal(isForcedDelegationActive({ cfg: cfgOf(), actor: owner, supported: true }), true);
  assert.equal(isForcedDelegationActive({ cfg: cfgOf({ forceDelegate: false }), actor: owner, supported: true }), false);
  assert.equal(isForcedDelegationActive({ cfg: cfgOf({ enabled: false }), actor: owner, supported: true }), false);
  assert.equal(isForcedDelegationActive({ cfg: cfgOf(), actor: owner, supported: false }), false, '降级不强制');
  // 无标记旧 true → 一次性迁移为 false，不再强制
  assert.equal(isForcedDelegationActive({ cfg: { chat: { subagent: { enabled: true, forceDelegate: true } } }, actor: owner, supported: true }), false, '旧配置无标记迁 false');
});

/* ------------------------------------------------------------------ */
/* ⑥ 面板卡 10 源码契约                                               */
/* ------------------------------------------------------------------ */
test('B3b-⑥ 面板卡「后台任务」：5 控件字段映射 + 数值范围 + 只读说明', () => {
  // 实读：本页编号跨页签全局连续（既有 01–11）；不改既有卡编号，新卡为 12 排在卡 11 之后。
  const card = cardByN(clientSrc, '12');
  assert.ok(card.includes('后台任务'), '后台任务卡标题应为后台任务');
  assert.ok(cardByN(clientSrc, '10').includes('按群覆写'), '既有卡 10「按群覆写」编号/结构不变');
  assert.ok(cardByN(clientSrc, '11').includes('刚才为什么回'), '既有卡 11「刚才为什么回 / 不回」编号/结构不变');
  for (const key of ['forceDelegate', 'taskTimeoutMin', 'maxActive', 'maxActivePerUser', 'allowInGroup']) {
    assert.ok(card.includes(`subagent: { ${key}`) || card.includes(`subagent.${key}`) || card.includes(key),
      `卡 10 必须含 ${key} 控件`);
  }
  assert.ok(card.includes('taskRows'), '卡 10 必须展示最近任务摘要');
  assert.ok(clientSrc.includes("get('/tasks')"), 'client 必须调 GET /tasks（组件顶层 useEffect 拉取）');
  assert.ok(/最近\s*5\s*条/.test(card) || card.includes('最近 5 条'), '只读说明须写最近 5 条');
  assert.ok(card.includes('下一轮生效') || card.includes('下一轮'), '只读说明须写下一轮生效');
  assert.ok(card.includes('降级') || card.includes('不支持'), '只读说明须写自动降级');
  assert.ok(card.includes('能力页') || card.includes('总开关'), '只读说明须写总开关在能力页');
  assert.equal(card.includes('keepReadOnly'), false, 'keepReadOnly 不暴露面板');
});

test('B3b-⑥ 卡 10 数值范围（min/max）与 GNum 用法', () => {
  assert.match(clientSrc, /taskTimeoutMin[\s\S]{0,200}min:\s*1[\s\S]{0,40}max:\s*180/, 'taskTimeoutMin 1..180');
  assert.match(clientSrc, /maxActive[\s\S]{0,200}min:\s*1[\s\S]{0,40}max:\s*12/, 'maxActive 1..12');
  assert.match(clientSrc, /maxActivePerUser[\s\S]{0,200}min:\s*1[\s\S]{0,40}max:\s*4/, 'maxActivePerUser 1..4');
});

test('B3b-⑥ 无新页签、既有卡编号不变', () => {
  // 029 起旧「不回应的人」页签随旧接话筛选下架，PAGE_TABS 收敛为 3 个：single / all / decisions
  for (const t of ["['single'", "['all'", "['decisions'"]) {
    assert.ok(clientSrc.includes(t), `页签 ${t} 仍在`);
  }
  const ptBlock = clientSrc.slice(clientSrc.indexOf('const PAGE_TABS'), clientSrc.indexOf('const PAGE_TABS') + 260);
  assert.equal((ptBlock.match(/\['single',|\['all',|\['decisions',/g) || []).length, 3, '页签数按新面板为 3');
  assert.ok(!ptBlock.includes("['people'"), '旧「不回应的人」页签已下架');
  // 既有卡 01–12 编号仍在
  for (let i = 1; i <= 12; i++) {
    const n = String(i).padStart(2, '0');
    assert.ok(clientSrc.includes(`n: '${n}'`), `卡 ${n} 仍在`);
  }
});

/* ------------------------------------------------------------------ */
/* ⑦ GET /tasks 行为与源码契约                                        */
/* ------------------------------------------------------------------ */
test('B3b-⑦ GET /tasks 已注册，仅 GET，返回脱敏字段，无写方法', async () => {
  const { readFileSync: rfs, mkdtempSync: mdt, writeFileSync: wfs, rmSync: rm } = await import('node:fs');
  const { tmpdir: td } = await import('node:os');
  const { join: jn } = await import('node:path');
  const { Writable } = await import('node:stream');
  const dir = mdt(jn(td(), 'b3b-tasks-'));
  const prev = process.env.DSH_ROOST_DATA;
  try {
    process.env.DSH_ROOST_DATA = dir;
    wfs(jn(dir, 'config.json'), JSON.stringify({ chat: { subagent: { enabled: false } } }), 'utf8');
    const routes = new Map();
    const noop = () => {};
    const ctx = {
      agents: { get: () => null, list: () => [], create: async () => ({ id: 'a' }) },
      sessions: { get: () => null, list: () => [], create: () => ({ id: 's' }) },
      systemPrompt: { context: () => noop },
      webServer: { register: (r) => { routes.set(r.path, r.handler); return noop; } },
      config: {},
      logger: { info: noop, warn: noop, error: noop, debug: noop },
      effect: (cb, label) => (String(label).includes('收消息服务') ? noop : (typeof cb() === 'function' ? cb() : noop)),
      on: () => noop,
      get: () => null,
    };
    const url = new URL('../src/host.js', import.meta.url);
    url.searchParams.set('t', String(Date.now()) + Math.random());
    const host = await import(url.href);
    const off = host.apply(ctx);
    try {
      assert.ok(routes.has('/roost/api/tasks'), 'GET /tasks 必须注册');
      const handler = routes.get('/roost/api/tasks');
      const call = async (method) => {
        const chunks = [];
        const res = new Writable({ write(c, e, cb) { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c, e)); cb(); } });
        res.statusCode = 0;
        res.setHeader = noop;
        res.writeHead = (code) => { res.statusCode = Number(code); return res; };
        const req = { url: '/tasks', method, headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin' } };
        await handler(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
        const raw = Buffer.concat(chunks).toString('utf8');
        return { status: res.statusCode, json: raw ? JSON.parse(raw) : null };
      };
      // 空运行时（enabled:false）→ 空但 ok
      const r = await call('GET');
      assert.equal(r.status, 200);
      assert.deepEqual(r.json, { ok: true, active: 0, rows: [] });
      // 非 GET → 405（无写操作）
      const post = await call('POST');
      assert.equal(post.status, 405);
    } finally {
      if (typeof off === 'function') off();
    }
  } finally {
    if (prev === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prev;
    rm(dir, { recursive: true, force: true });
  }
});

test('B3b-⑦ /tasks 源码：响应白名单字段、不含 goal/result/instruction/child 路径、无写方法', () => {
  const at = hostSrc.indexOf("route('/tasks'");
  assert.ok(at > 0, 'host.ts 必须注册 route(\'/tasks\')');
  const block = hostSrc.slice(at, at + 1400);
  for (const k of ['id', 'state', 'created', 'endedAt', 'ms', 'notice']) {
    assert.ok(block.includes(k), `/tasks 响应须含 ${k}`);
  }
  // 绝不返回正文/目标/结果/子级路径
  assert.equal(/\bgoal\s*:/.test(block), false, '/tasks 不得返回 goal');
  assert.equal(/\bresult\s*:/.test(block), false, '/tasks 不得返回 result');
  assert.equal(/\binstruction\s*:/.test(block), false, '/tasks 不得返回 instruction');
  assert.equal(/openid\s*:/i.test(block), false, '/tasks 不得返回 openid');
  assert.ok(block.includes('405'), '/tasks 非 GET 返回 405');
  assert.ok(block.includes('active') && block.includes('rows'), '/tasks 返回 {ok,active,rows}');
  // 走 route() 注册 → 自动过 fence（非 skipFence）
  assert.equal(/route\('\/tasks'[\s\S]{0,400}skipFence:\s*true/.test(block), false, '/tasks 不得 skipFence');
});

/* ------------------------------------------------------------------ */
/* ⑧ 文档守护                                                         */
/* ------------------------------------------------------------------ */
test('B3b-⑧ README 特性表新增「后台任务委派（默认开）」一行', () => {
  assert.match(readmeMd, /后台任务委派（默认开）/);
  assert.match(readmeMd, /USER-MANUAL\.md#后台任务与子智能体/);
});

test('B3b-⑧ USER-MANUAL 新增两章 + 目录条目', () => {
  assert.match(manualMd, /^## 后台任务与子智能体/m, '新增「后台任务与子智能体」章');
  assert.match(manualMd, /^## 新消息补充、纠正与撤回/m, '新增「新消息补充、纠正与撤回」章');
  assert.match(manualMd, /\[后台任务与子智能体\]\(#后台任务与子智能体\)/);
  assert.match(manualMd, /\[新消息补充、纠正与撤回\]\(#新消息补充纠正与撤回\)/);
});

test('B3b-⑧ USER-MANUAL 覆盖 chat.subagent.* 全键与 B3b 默认值', () => {
  const keys = [
    'enabled', 'forceDelegate', 'agentPreset', 'workspacePreset', 'taskTimeoutMin',
    'maxActive', 'maxActivePerUser', 'resultMaxChars', 'maxTaskChars', 'reviewTimeoutSec',
    'allowInGroup', 'allowAdmin', 'dedupeWindowSec', 'noticeRetries', 'keepReadOnly',
    'sentContextWindowSec',
  ];
  for (const k of keys) assert.ok(manualMd.includes(k), `手册须覆盖 chat.subagent.${k}`);
  assert.match(manualMd, /默认开|默认\s*true/);
  assert.match(manualMd, /timeoutSec[^\n]{0,20}reviewTimeoutSec/, '手册须写旧键迁移');
  assert.match(manualMd, /maxPerTurn/, '手册须写 maxPerTurn 废弃');
  assert.match(manualMd, /显式\s*`?false`?/, '手册须写显式 false 保持');
  assert.match(manualMd, /GET\s+\/tasks|\/tasks/, '手册须写只读 /tasks');
});

test('B3b-⑧ USER-MANUAL 新消息章节关键词 + <interruptible> 退役', () => {
  for (const kw of ['1.5', '10', '180', '沉默', '撤回', '纠正', 'review token']) {
    assert.ok(manualMd.includes(kw), `新消息章节须含 ${kw}`);
  }
  assert.match(manualMd, /2\s*秒|2s/, '新消息章节须写 2 秒重打窗口');
  assert.match(manualMd, /round guard|防死循环/, '新消息章节须写 round guard 或防死循环');
  assert.match(manualMd, /<interruptible>[\s\S]{0,40}退役|退役[\s\S]{0,40}<interruptible>/, '须写 <interruptible> 退役');
});

test('B3b-⑧ API.md 生成源含 /tasks 说明（ext-docs:check 保持绿的前提）', () => {
  assert.match(apiMd, /\/tasks/);
  assert.match(apiMd, /脱敏|只读/);
  const extDocs = readSrc('ts-src/ext-docs.ts');
  assert.match(extDocs, /\/tasks/, 'API.md 是生成文件，生成源必须含 /tasks 段');
});

test('B3b-⑦ /tasks 非空运行时：返回脱敏摘要白名单，不泄漏 goal/result/child/room', async () => {
  const { mkdtempSync: mdt, writeFileSync: wfs, mkdirSync: mkdir, rmSync: rm } = await import('node:fs');
  const { tmpdir: td } = await import('node:os');
  const { join: jn } = await import('node:path');
  const { Writable } = await import('node:stream');
  const { createTask } = await import('../src/delegation-model.js');
  const dir = mdt(jn(td(), 'b3b-tasks2-'));
  const prev = process.env.DSH_ROOST_DATA;
  try {
    process.env.DSH_ROOST_DATA = dir;
    wfs(jn(dir, 'config.json'), JSON.stringify({ chat: { subagent: { enabled: true } } }), 'utf8');
    const base = {
      kind: 'subagent', room: 'owner1', sid: 's-main', user: 'owner1', login: '',
      botId: '', platform: 'qq', now: Date.now() - 60_000,
    };
    const t = createTask({ ...base, id: 'c00000000099', child: 'child-sensitive-123', goal: 'SENSITIVE_GOAL_ABC' });
    t.bucket = 'owner'; t.chatKind = 'c2c'; t.sessionKey = 'owner1';
    t.state = 'completed'; t.endedAt = t.created + 12;
    t.result = 'SENSITIVE_RESULT_XYZ';
    t.notice = { state: 'done', attempts: 1, claimedAt: t.endedAt, lastError: '' };
    mkdir(jn(dir, 'delegation'), { recursive: true });
    wfs(jn(dir, 'delegation', 'tasks.json'), JSON.stringify({
      v: 1, scope: { platform: 'qq', botId: '', selfId: '' }, seq: 1, updatedAt: Date.now(), tasks: [t],
    }), 'utf8');
    const routes = new Map();
    const noop = () => {};
    const ctx = {
      agents: { get: () => null, list: () => [], create: async () => ({ id: 'a' }) },
      sessions: { get: () => null, list: () => [], create: () => ({ id: 's' }) },
      systemPrompt: { context: () => noop },
      webServer: { register: (r) => { routes.set(r.path, r.handler); return noop; } },
      config: {},
      logger: { info: noop, warn: noop, error: noop, debug: noop },
      effect: (cb, label) => (String(label).includes('收消息服务') ? noop : (typeof cb() === 'function' ? cb() : noop)),
      on: () => noop,
      get: () => null,
    };
    const url = new URL('../src/host.js', import.meta.url);
    url.searchParams.set('t', String(Date.now()) + Math.random());
    const host = await import(url.href);
    const off = host.apply(ctx);
    try {
      const handler = routes.get('/roost/api/tasks');
      assert.ok(handler, 'GET /tasks 必须注册');
      const chunks = [];
      const res = new Writable({ write(c, e, cb) { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c, e)); cb(); } });
      res.statusCode = 0;
      res.setHeader = noop;
      res.writeHead = (code) => { res.statusCode = Number(code); return res; };
      await handler({
        url: '/tasks', method: 'GET',
        headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin' },
      }, res, { id: 'test-owner', principal: { kind: 'owner' } });
      const raw = Buffer.concat(chunks).toString('utf8');
      assert.equal(res.statusCode, 200);
      const json = JSON.parse(raw);
      assert.equal(json.ok, true);
      assert.equal(json.active, 0);
      assert.equal(json.rows.length, 1);
      const row = json.rows[0];
      assert.deepEqual(Object.keys(row).sort(), ['created', 'endedAt', 'id', 'ms', 'notice', 'state'],
        '行字段必须是白名单 {id,state,created,endedAt,ms,notice}');
      assert.deepEqual(Object.keys(row.notice).sort(), ['attempts', 'state'], 'notice 只含 state/attempts');
      assert.equal(row.id, 'c00000000099');
      assert.equal(row.state, 'completed');
      assert.equal(row.ms, 12);
      for (const secret of ['SENSITIVE_GOAL_ABC', 'SENSITIVE_RESULT_XYZ', 'child-sensitive-123', 'owner1']) {
        assert.equal(raw.includes(secret), false, `/tasks 响应不得出现 ${secret}`);
      }
    } finally {
      if (typeof off === 'function') off();
    }
  } finally {
    if (prev === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prev;
    rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* ⑨ 版本与发布说明                                                   */
/* ------------------------------------------------------------------ */
test('B3b-⑨ 版本为 1.5.3，RELEASE_NOTES.md 顶部为 v1.5.3 且未留草稿代号', () => {
  assert.equal(pkg.version, '1.5.3', '发版后版本应为 1.5.3');
  const notes = readSrc('RELEASE_NOTES.md');
  assert.ok(notes.startsWith('## v1.5.3'), 'RELEASE_NOTES.md 顶部应为 v1.5.3');
  assert.equal(notes.includes('B3b'), false, 'RELEASE_NOTES.md 不留 B3b 草稿（发版统一写 1.5.3）');
  const hostSrcCheck = readSrc('ts-src/host.ts');
  assert.ok(hostSrcCheck.length > 0);
});
