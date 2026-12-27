/**
 * 批25 · 247（主人拍板 1B + 2C）
 * A（1B）：原豁免的纯缓存/诊断/运行态租约 4 项纳入清数据 CLEAR（只挪进 backups 不删除）。
 * B（2C）：旧式无快照 steps-only 行动单必须显式 legacy:true（严格布尔 true），否则 rejected；
 *          needsSnapshot 为真时 legacy:true 不能绕过 216 证据快照/窗口签名/房间校验。
 * 跑法：node --test test/b25-legacy-ticket.test.js
 */
import { readClientSource } from './client-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { clearDataPlan, DSH_CLEAR_NAMES, DSH_KEEP_NAMES } from '../src/support-reset.js';
import { createAutotelic, buildObservationWindows, WAITING_FILE } from '../src/autotelic.js';
import { createExecV5 } from '../src/autotelic-exec.js';

const readSrc = (rel) => fs.readFileSync(new URL('../' + rel, import.meta.url), 'utf8');

/** 批25 · 1B：四项纯缓存/诊断/运行态租约 */
const B25_CLEAR = ['media-cache', 'activate-error.log', 'autotelic-env.json', 'ports.json'];
/** 其余仍豁免项（本轮不得动） */
const STAY_EXEMPT = [
  'ext-pins.json', 'memory-review.lock', 'modules', 'rewrite-backups', 'roost', 'scripts',
  'tts-edge', 'tts-models', 'tts-runtime', 'workspace',
];

function freshDir(t) {
  const d = mkdtempSync(join(tmpdir(), 'roost-b25-'));
  t.after(() => { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* 回收 */ } });
  return d;
}

const stepsTicket = (extra = {}) => ({
  id: 'b25-steps-only', intent: '整理笔记', tag: '牵挂',
  steps: [{ desc: '读一遍笔记', level: 'read-only' }],
  budget: { maxSteps: 2, timeoutMs: 1000 }, ownerSide: false,
  ...extra,
});

/** 引擎夹具：默认桩执行器计数；可注入 custom executor / observe / extra */
function rig(t, { executor = null, observe = undefined, extra = {} } = {}) {
  const dir = freshDir(t);
  const st = { ran: 0, ticket: null, opts: null, calls: 0 };
  const exec = executor
    ? { async run(ticket, opts) { st.calls += 1; st.ticket = ticket; st.opts = opts; return executor.run(ticket, opts); } }
    : { async run(ticket, opts) { st.ran += 1; st.ticket = ticket; st.opts = opts; return { status: 'done' }; } };
  const e = createAutotelic({ dir, cfgOf: () => ({ enabled: true }), observe, executor: exec, log: () => {}, ...extra });
  return { dir, e, st };
}

/* ------------------------------------------------------------------ A · 1B */

test('批25 1B：四个纯缓存/诊断/租约项在 DSH_CLEAR_NAMES、不在 DSH_KEEP_NAMES，CLEAR 无重复且与 KEEP 不交集', () => {
  for (const name of B25_CLEAR) {
    assert.ok(DSH_CLEAR_NAMES.includes(name), 'CLEAR 缺 ' + name);
    assert.equal(DSH_KEEP_NAMES.includes(name), false, name + ' 不应进 KEEP');
  }
  for (const name of STAY_EXEMPT) {
    assert.equal(DSH_CLEAR_NAMES.includes(name), false, name + ' 仍应豁免，不应进 CLEAR');
    assert.equal(DSH_KEEP_NAMES.includes(name), false, name + ' 也不该塞进 KEEP');
  }
  assert.equal(new Set(DSH_CLEAR_NAMES).size, DSH_CLEAR_NAMES.length, 'CLEAR 名单有重复');
  assert.deepEqual(DSH_CLEAR_NAMES.filter((n) => DSH_KEEP_NAMES.includes(n)), [], 'CLEAR 与 KEEP 不得交集');
});

test('批25 1B：clearDataPlan(dsh) 纳入四项，挪进 backups/<stamp>/，不在 kept，其余豁免项不产生 job', () => {
  const plan = clearDataPlan({ side: 'dsh', dshDir: join(process.cwd(), 'fixture-data'), stamp: 'clear-b25' });
  assert.equal(plan.ok, true);
  const byFrom = new Map(plan.jobs.map((j) => [basename(j.from), j]));
  assert.equal(plan.jobs.length, DSH_CLEAR_NAMES.length);
  for (const name of B25_CLEAR) {
    const job = byFrom.get(name);
    assert.ok(job, '计划缺 ' + name);
    assert.equal(job.side, 'dsh');
    assert.ok(job.to.includes(join('backups', 'clear-b25')), name + ' 应备份到 backups/clear-b25');
    assert.equal(basename(job.to), name);
    assert.equal(plan.kept.includes(name), false, name + ' 不应在 kept');
  }
  for (const name of STAY_EXEMPT) {
    assert.equal(byFrom.has(name), false, name + ' 仍豁免，不应进清理计划');
    assert.equal(plan.kept.includes(name), false, name + ' 不应进 kept');
  }
  assert.deepEqual(plan.kept, [...DSH_KEEP_NAMES]);
});

test('批25 1B 源码契约：DSH_CLEAR_NAMES 段含四项与批25 注释，KEEP 段未动', () => {
  const src = readSrc('ts-src/support-reset.ts');
  const cAt = src.indexOf('export const DSH_CLEAR_NAMES = Object.freeze([');
  assert.ok(cAt > 0, '找不到 DSH_CLEAR_NAMES');
  const cEnd = src.indexOf(']);', cAt);
  const clearBlock = src.slice(cAt, cEnd);
  assert.match(clearBlock, /批25\s*·\s*1B/);
  for (const name of B25_CLEAR) assert.ok(clearBlock.includes("'" + name + "'"), 'CLEAR 段缺 ' + name);
  for (const name of [...STAY_EXEMPT, 'config.json', 'secrets']) {
    assert.equal(clearBlock.includes("'" + name + "'"), false, name + ' 不得进 CLEAR');
  }
  const kAt = src.indexOf('export const DSH_KEEP_NAMES = Object.freeze([');
  assert.ok(kAt > 0, '找不到 DSH_KEEP_NAMES');
  const kEnd = src.indexOf(']);', kAt);
  const keepBlock = src.slice(kAt, kEnd);
  for (const name of ['config.json', 'secrets', 'personas', 'extensions', 'backups']) {
    assert.ok(keepBlock.includes("'" + name + "'"), 'KEEP 段缺 ' + name);
  }
  for (const name of [...B25_CLEAR, ...STAY_EXEMPT]) {
    assert.equal(keepBlock.includes("'" + name + "'"), false, name + ' 不得进 KEEP');
  }
});

test('批25 1B：b19 豁免表已收敛（EXEMPT 不含四项，仍含其余豁免），新增 1B 断言在位', () => {
  const b19 = readSrc('test/b19-support-reset-clear.test.js');
  const eAt = b19.indexOf('const EXEMPT = new Set([');
  assert.ok(eAt > 0, '找不到 EXEMPT 表');
  const eEnd = b19.indexOf(']);', eAt);
  const block = b19.slice(eAt, eEnd);
  for (const name of B25_CLEAR) assert.equal(block.includes("'" + name + "'"), false, name + ' 不应再留在 EXEMPT');
  for (const name of STAY_EXEMPT) assert.ok(block.includes("'" + name + "'"), name + ' 仍应留在 EXEMPT');
  assert.match(b19, /MUST_ADD_B25/);
});

test('批25 1B：面板清数据文案提到纯缓存/诊断，且保留原有类别关键字', () => {
  const client = readClientSource('client-src/client.ts');
  const line = client.split('\n').find((l) => l.includes('记忆 / 日志 / 图库'));
  assert.ok(line, '找不到清数据文案行');
  assert.match(line, /群印象/);
  assert.match(line, /自驱/);
  assert.match(line, /后台任务/);
  assert.match(line, /缓存/);
  assert.match(line, /诊断/);
  assert.match(line, /backups/);
  assert.match(line, /不直接删/);
});

/* ------------------------------------------------------------------ B · 2C */

const noteRows = [
  { id: 'l1', at: 1000, ts: 1000, source: 'note', tag: '牵挂', text: '她自己写下的一条本地笔记', chatId: '' },
  { id: 'l2', at: 2000, ts: 2000, source: 'note', tag: '牵挂', text: '又过一段时间想起这件事', chatId: '' },
];
const localSnapshot = () => {
  const w = buildObservationWindows(noteRows, { maxRows: 40 })[0];
  return { signature: w.signature, kind: 'local', chatId: '', items: noteRows.map((r) => ({ id: r.id, at: r.at, source: r.source, text: r.text })) };
};

test('批25 2C：steps-only 无 legacy → rejected（why 含 legacy 与 216），一步不执行', async (t) => {
  const { e, st } = rig(t);
  const r = await e.execute(stepsTicket({ id: 'b25-no-legacy' }));
  assert.equal(r.ok, false);
  assert.equal(r.status, 'rejected');
  assert.match(String(r.why), /legacy/);
  assert.match(String(r.why), /216/);
  assert.equal(st.ran, 0, '被拒时一步不执行');
});

test('批25 2C：steps-only + legacy:true → 正常执行（不注入 verify、不注快照、不落等待名单，旧行为保持）', async (t) => {
  const { e, st, dir } = rig(t);
  const r = await e.execute(stepsTicket({ id: 'b25-legacy-ok', legacy: true }));
  assert.equal(r.ok, true, r.why || '');
  assert.equal(r.status, 'done');
  assert.equal(st.ran, 1);
  assert.equal(st.opts.verify, undefined, 'legacy 兼容路径不注入 verify');
  assert.equal(st.ticket.evidenceSnapshot, undefined);
  assert.equal(fs.existsSync(join(dir, WAITING_FILE)), false, 'legacy 不落等待名单');

  let stepped = 0;
  const realExec = createExecV5({
    hooks: { execStep: async () => { stepped += 1; return { ok: true, observation: '读完了' }; } },
    log: {},
  });
  const { e: e2, dir: dir2 } = rig(t, { executor: realExec });
  const r2 = await e2.execute(stepsTicket({ id: 'b25-legacy-real', legacy: true }));
  assert.equal(r2.ok, true, r2.why || '');
  assert.equal(r2.status, 'done');
  assert.equal(stepped, 1);
  assert.equal(fs.existsSync(join(dir2, WAITING_FILE)), false);
});

test('批25 2C：legacy 严格布尔 —— false/"true"/1/{}/[] 均 rejected，不执行', async (t) => {
  for (const legacy of [false, 'true', 1, 'yes', {}, []]) {
    const { e, st } = rig(t);
    const r = await e.execute(stepsTicket({ id: 'b25-strict-' + typeof legacy, legacy }));
    assert.equal(r.ok, false, 'legacy=' + JSON.stringify(legacy));
    assert.equal(r.status, 'rejected', 'legacy=' + JSON.stringify(legacy));
    assert.match(String(r.why), /legacy/, 'legacy=' + JSON.stringify(legacy));
    assert.equal(st.ran, 0, 'legacy=' + JSON.stringify(legacy) + ' 不执行');
  }
  const { e, st } = rig(t);
  const r = await e.execute(stepsTicket({ id: 'b25-missing', legacy: undefined }));
  assert.equal(r.status, 'rejected');
  assert.equal(st.ran, 0);
});

test('批25 2C：legacy:true 不能绕过 216 —— 带 chatId/证据/窗口字段但缺 evidenceSnapshot 仍 rejected', async (t) => {
  const cases = [
    ['chatId', { chatId: 'roomA' }],
    ['evidence', { evidence: ['o1'] }],
    ['windowSignature', { windowSignature: 'sig-x' }],
    ['windowKind', { windowKind: 'room' }],
    ['chatId+evidence', { chatId: 'roomA', evidence: ['o1', 'o2'] }],
    ['invalid-snap', { evidenceSnapshot: {} }],
    ['invalid-snap2', { evidenceSnapshot: { signature: '', items: [] } }],
  ];
  for (const [name, extra] of cases) {
    const { e, st } = rig(t);
    const r = await e.execute(stepsTicket({ id: 'b25-guard-' + name, legacy: true, ...extra }));
    assert.equal(r.ok, false, name);
    assert.equal(r.status, 'rejected', name);
    assert.match(String(r.why), /缺少不可变证据快照/, name + ' 应被 216 守卫拒绝');
    assert.equal(st.ran, 0, name + ' 一步不执行');
  }
});

test('批25 2C：legacy:true + 合法证据快照 → 走 216 守卫路径（verify 注入并放行、快照冻结、伪造证据拒绝）', async (t) => {
  const snap = localSnapshot();
  const observe = { list: () => noteRows };
  const { e, st } = rig(t, { observe });
  const r = await e.execute(stepsTicket({ id: 'b25-snap-ok', legacy: true, evidenceSnapshot: snap, evidence: ['l1', 'l2'] }));
  assert.equal(r.ok, true, r.why || '');
  assert.equal(r.status, 'done');
  assert.equal(st.ran, 1);
  assert.equal(typeof st.opts.verify, 'function', 'needsSnapshot 为真时必注入 verify（即使 legacy:true）');
  assert.equal(Object.isFrozen(st.ticket.evidenceSnapshot), true, '执行器拿到冻结快照');
  const v = await st.opts.verify(st.ticket);
  assert.equal(v.ok, true, '窗口签名未变，守卫放行：' + (v.why || ''));
  assert.equal(st.ticket.legacy, true, 'legacy 字段照常透传（仅标记兼容路径）');

  const tampered = stepsTicket({ id: 'b25-snap-bad', legacy: true, evidenceSnapshot: snap, evidence: ['l1', 'zz'] });
  const bad = await e.execute(tampered);
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 'rejected');
  assert.match(String(bad.why), /不在当前证据快照内/);
  assert.equal(st.ran, 1, '伪造证据被拒，不再调执行器');
});

test('批25 2C：legacy:true 不能绕过房间/窗口签名校验（合法快照但签名或房间不符仍 rejected）', async (t) => {
  const snap = localSnapshot();
  {
    const { e, st } = rig(t, { observe: { list: () => noteRows } });
    const r = await e.execute(stepsTicket({ id: 'b25-sig-mismatch', legacy: true, evidenceSnapshot: snap, windowSignature: 'sig-other' }));
    assert.equal(r.ok, false);
    assert.equal(r.status, 'rejected');
    assert.match(String(r.why), /窗口签名与证据快照不一致/);
    assert.equal(st.ran, 0);
  }
  {
    const roomSnap = {
      signature: 'sig-room-b25', kind: 'room', chatId: 'roomA',
      items: [{ id: 'a1', at: 1, source: 'chat', text: '房间A里的话' }],
    };
    const { e, st } = rig(t, { observe: { list: () => [] } });
    const r = await e.execute(stepsTicket({ id: 'b25-room-mismatch', legacy: true, chatId: 'roomB', evidenceSnapshot: roomSnap, evidence: ['a1'] }));
    assert.equal(r.ok, false);
    assert.equal(r.status, 'rejected');
    assert.match(String(r.why), /房间与证据快照房间不一致/);
    assert.equal(st.ran, 0);
  }
});

test('批25 2C 源码契约：autotelic 严格 legacy !== true 门槛 + host 路由注释 + client 提示 + 409 透传不变', () => {
  const auto = readSrc('ts-src/autotelic.ts');
  const nAt = auto.indexOf('const needsSnapshot');
  assert.ok(nAt > 0, '找不到 needsSnapshot 判定');
  const cAt = auto.indexOf('const c = cfg();', nAt);
  assert.ok(cAt > nAt, '找不到 execute 里 needsSnapshot 段收尾');
  const block = auto.slice(Math.max(0, nAt - 2200), cAt + 30);
  assert.match(block, /legacy/i);
  assert.match(block, /必须显式/);
  assert.match(block, /legacy !== true/, '需严格判定 ticket.legacy !== true');
  assert.match(block, /旧式无快照行动单需显式 legacy:true/, '拒绝文案需写明旧式无快照单需显式 legacy:true');
  assert.match(block, /不受 216[\s\S]{0,60}守卫保护/, '保留 legacy 路径不受 216 守卫保护说明');
  assert.match(block, /不注入 .?verify.?/, '保留不注入 verify 说明');
  assert.match(block, /不能绕过/, '注明 legacy:true 不能绕过 216 守卫');
  assert.match(auto, /\}\s*else if \(ticket\?\.legacy !== true\) \{/, 'legacy 门槛只在 needsSnapshot 为假的 else 分支');
  assert.equal((auto.match(/legacy !== true/g) || []).length, 1, 'legacy 严格判定只出现一次（else 分支）');

  const host = readSrc('ts-src/host.ts');
  const hAt = host.indexOf("route('/autotelic/execute'");
  assert.ok(hAt > 0, '找不到 /autotelic/execute 路由');
  const hBlock = host.slice(Math.max(0, hAt - 1600), hAt + 800);
  assert.match(hBlock, /legacy/i);
  assert.match(hBlock, /216/);
  assert.match(hBlock, /必须显式写/);
  assert.match(hBlock, /不能绕过/);
  assert.match(hBlock, /masterOff\(\)/);
  assert.match(hBlock, /Array\.isArray\(ticket\.steps\)/);
  assert.match(hBlock, /r\.ok \? 200 : 409/, '路由状态码逻辑不变（rejected 由 409 透传）');

  const client = readClientSource('client-src/client.ts');
  const uAt = client.indexOf('执行行动单（贴 JSON');
  assert.ok(uAt > 0, '找不到执行行动单文案');
  const uBlock = client.slice(uAt, uAt + 500);
  assert.match(uBlock, /legacy/, 'client 执行区需提示 legacy:true');
  assert.match(uBlock, /evidenceSnapshot/, 'client 提示需说明带 evidenceSnapshot 照常');
});
