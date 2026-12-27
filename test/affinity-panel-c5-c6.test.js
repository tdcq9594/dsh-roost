// 069 · 好感度面板补齐（C5 tiers 逐条编辑器 + C6 下次衰减倒计时与导出）的验收测试。
//
// 覆盖四层：
//   · T1–T4 `affinity.nextDecayInfo()`：禁用 / 无记录 / linear 整日边界 /
//     floor 排除 / decayedAt 高水位 / tiers 命中与非法回退（与 `decayTick` 同口径）；
//   · T5 `affinity.exportData()`：全量含 events / score / label / exportedAt，
//     只读、不写盘、不落服务端文件；
//   · T6 宿主源码切片：`/affinity/export` 的 Content-Disposition 下发与
//     `/affinity` 顶层字段（并回既有 rows / diag）；
//   · T7 配置层 tiers 规则往返（`normalizeAffinity`）；
//   · T8–T11 面板：tiers 逐条编辑器分支与保存校验、倒计时文案、导出按钮，
//     含真实渲染与 linear 模式反向对照。
//
// 全部动态 import / 源码切片：基线树（000641b）上没有 `nextDecayInfo` /
// `exportData` / 新面板分支，红在「缺什么」而不是整份文件加载失败。

import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { normalizeAffinity } from '../src/config.js';

const DAY = 86_400_000;

async function loadAffinity() {
  try {
    return await import('../src/affinity.js');
  } catch {
    return null;
  }
}

function tempFile() {
  const dir = mkdtempSync(join(tmpdir(), 'roost-affinity-c5c6-'));
  return { file: join(dir, 'affinity.json'), dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const baseCfg = (decay = {}) => ({
  enabled: true,
  decay: { enabled: false, mode: 'linear', idleDays: 30, step: 1, floor: 30, rules: [], ...decay },
});

/** 剥注释：切片断言只看代码本身，注释里写着关键词不算数（也防改坏实证被注释骗过） */
function stripComments(src) {
  let out = '';
  let i = 0;
  let quote = '';
  while (i < src.length) {
    const ch = src[i];
    const nx = src[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\') { out += nx ?? ''; i += 2; continue; }
      if (ch === quote) quote = '';
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; out += ch; i++; continue; }
    if (ch === '/' && nx === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && nx === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

const readHost = () => stripComments(readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8'));
const readClient = () => stripComments(readClientSource('client-src/client.ts'));

/* ================================================================== */
/* T1 禁用 / 无记录                                                     */
/* ================================================================== */

test('T1 nextDecayInfo：衰减禁用 → enabled:false；启用但无记录 → enabled:true 且 nextDecayAt:null', async () => {
  const m = await loadAffinity();
  assert.ok(m, 'src/affinity.js 不存在');

  const t = tempFile();
  let clock = 1_700_000_000_000;
  try {
    const cfg = baseCfg();
    const a = m.createAffinity({ file: t.file, now: () => clock, log: () => {}, cfgOf: () => cfg });
    assert.equal(typeof a.nextDecayInfo, 'function', '实例要暴露 nextDecayInfo（C6 只读计算）');

    const off = a.nextDecayInfo();
    assert.equal(off.enabled, false, 'decay.enabled 默认 false');
    assert.equal(off.nextDecayAt, null, '禁用时没有下一次衰减时间');
    assert.equal(off.daysUntilNext, null, '禁用时剩余天数也是 null');

    cfg.decay.enabled = true;
    const empty = a.nextDecayInfo();
    assert.equal(empty.enabled, true, '启用后 enabled 如实反映开关');
    assert.equal(empty.mode, 'linear', '默认口径 linear');
    assert.equal(empty.nextDecayAt, null, '没有记录时没有下一次衰减');
    assert.equal(empty.daysUntilNext, null, '没有记录时剩余天数为 null');
    assert.equal(existsSync(t.file), false, '只读计算不能顺手把 affinity.json 写出来');
  } finally {
    t.cleanup();
  }
});

/* ================================================================== */
/* T2 linear 整日边界                                                   */
/* ================================================================== */

test('T2 nextDecayInfo（linear）：lastAt + idleDays + 1 整日才到点；已到点显示 0；decayTick 后前进一天', async () => {
  const m = await loadAffinity();
  assert.ok(m, 'src/affinity.js 不存在');

  const t = tempFile();
  let clock = 1_700_000_000_000;
  try {
    const cfg = baseCfg({ enabled: true, idleDays: 30, step: 1, floor: 30 });
    const a = m.createAffinity({ file: t.file, now: () => clock, log: () => {}, cfgOf: () => cfg });
    assert.equal(typeof a.nextDecayInfo, 'function', '实例要暴露 nextDecayInfo');
    a.set('u1', 60);
    const lastAt = a.detail('u1').lastAt;

    const info = a.nextDecayInfo();
    const dueAt = lastAt + 30 * DAY + DAY;
    assert.equal(info.nextDecayAt, dueAt, 'startAt = lastAt + idleDays*DAY，要跨过 startAt+1 整日才掉分');
    assert.equal(info.daysUntilNext, 31, '刚记完分时距下次衰减 31 天（ceil）');

    clock = dueAt - 5 * DAY;
    assert.equal(a.nextDecayInfo().daysUntilNext, 5, '到点前 5 天显示 5');
    clock = dueAt - 1;
    assert.equal(a.nextDecayInfo().daysUntilNext, 1, '不足一天向上取整为 1');
    clock = dueAt;
    assert.equal(a.nextDecayInfo().daysUntilNext, 0, '到点当天显示 0（已到点）');
    clock = dueAt + 3 * DAY;
    assert.equal(a.nextDecayInfo().daysUntilNext, 0, '已过点不出现负数，仍是 0');

    /** 与 decayTick 同口径：到点前一刻不掉，到点那一刻掉一次，然后下一次推进一天 */
    clock = dueAt - 1;
    assert.equal(a.decayTick().changed, 0, '差 1ms 没到整日边界，不衰减');
    clock = dueAt;
    assert.equal(a.decayTick().changed, 1, '到点那一刻 decayTick 真的扣分');
    assert.equal(a.get('u1').score, 59);
    const after = a.nextDecayInfo();
    assert.equal(after.nextDecayAt, dueAt + DAY, 'decayedAt 高水位更新后，下一次要再过一天');
    assert.equal(after.daysUntilNext, 1, '刚衰减完还剩 1 天');
  } finally {
    t.cleanup();
  }
});

/* ================================================================== */
/* T3 floor 排除 / decayedAt 高水位                                     */
/* ================================================================== */

test('T3 nextDecayInfo：已到 floor 的人不参与；decayedAt 高水位按同一口径抬升起点', async () => {
  const m = await loadAffinity();
  assert.ok(m, 'src/affinity.js 不存在');

  const t = tempFile();
  let clock = 1_700_000_000_000;
  try {
    const cfg = baseCfg({ enabled: true, idleDays: 30, step: 1, floor: 30 });
    const a = m.createAffinity({ file: t.file, now: () => clock, log: () => {}, cfgOf: () => cfg });
    assert.equal(typeof a.nextDecayInfo, 'function', '实例要暴露 nextDecayInfo');

    a.set('low', 30);
    assert.equal(a.nextDecayInfo().nextDecayAt, null, '只有已在 floor 的人时没有下一次衰减');
    a.set('low', 20);
    assert.equal(a.nextDecayInfo().nextDecayAt, null, '低于 floor 的人同样不会掉分');

    a.set('ok', 60);
    const okAt = a.detail('ok').lastAt;
    assert.equal(a.nextDecayInfo().nextDecayAt, okAt + 31 * DAY, '只有高于 floor 的人参与');

    /** 高水位线：同一天跑过一次后，所有人按 max(lastAt+idleDays*DAY, decayedAt) 算 */
    clock = okAt + 31 * DAY;
    assert.equal(a.decayTick().changed, 1);
    const info = a.nextDecayInfo();
    assert.equal(info.nextDecayAt, clock + DAY, 'decayedAt 抬高了起点，下一次是明天同一时刻');
    assert.equal(info.daysUntilNext, 1);
  } finally {
    t.cleanup();
  }
});

/* ================================================================== */
/* T4 tiers 规则                                                        */
/* ================================================================== */

test('T4 nextDecayInfo（tiers）：按当前分命中各自规则；非法/空规则回退 linear', async () => {
  const m = await loadAffinity();
  assert.ok(m, 'src/affinity.js 不存在');

  const t = tempFile();
  let clock = 1_700_000_000_000;
  try {
    const cfg = baseCfg({
      enabled: true,
      mode: 'tiers',
      rules: [
        { min: 0, max: 70, idleDays: 30, step: 1, floor: 30 },
        { min: 70, max: 100, idleDays: 10, step: 2, floor: 70 },
      ],
    });
    const a = m.createAffinity({ file: t.file, now: () => clock, log: () => {}, cfgOf: () => cfg });
    assert.equal(typeof a.nextDecayInfo, 'function', '实例要暴露 nextDecayInfo');
    a.set('close', 85);
    a.set('far', 45);
    const base = a.detail('close').lastAt;

    const info = a.nextDecayInfo();
    assert.equal(info.mode, 'tiers');
    assert.equal(info.nextDecayAt, base + 10 * DAY + DAY, '85 分命中 [70,100]：idleDays=10，最近的那个');
    assert.equal(info.daysUntilNext, 11);

    /** 高分档掉到自己的 floor=70 后不再参与，下一次看低分档（31 天） */
    clock = base + 11 * DAY;
    assert.equal(a.decayTick().changed, 1, 'close 先掉分');
    assert.equal(a.get('close').score, 83);
    a.set('close', 70);
    assert.equal(a.get('close').score, 70);
    /** set 会把 close 的 lastAt 挪到现在；把 far 的 lastAt 保持原值即可比较：close 在 floor 排除 */
    const next = a.nextDecayInfo();
    assert.equal(next.mode, 'tiers');
    assert.ok(next.nextDecayAt > clock, '仍有人（far）可衰减');

    /** rules 为空 → 与 decayTick 一样回退 linear，不抛 */
    cfg.decay.rules = [];
    const fb = a.nextDecayInfo();
    assert.equal(fb.mode, 'linear', '空规则回退 linear（与 decayTick 一致）');
    assert.equal(fb.enabled, true);

    /** rules 全是非法项 → 同样回退 linear */
    cfg.decay.rules = [{ min: 'x', max: null, idleDays: 'y' }, null];
    assert.equal(a.nextDecayInfo().mode, 'linear', '非法规则不能把倒计时弄哑');

    /** 只有 floor 排除的边界：close=70 命中 [70,100] 的 floor=70 → 不再衰减 */
    const t2 = tempFile();
    try {
      const cfg2 = baseCfg({ enabled: true, mode: 'tiers', rules: [{ min: 0, max: 100, idleDays: 10, step: 2, floor: 70 }] });
      const b = m.createAffinity({ file: t2.file, now: () => clock, log: () => {}, cfgOf: () => cfg2 });
      b.set('x', 70);
      assert.equal(b.nextDecayInfo().nextDecayAt, null, 'tiers 的 floor 也要排除已到底的人');
    } finally {
      t2.cleanup();
    }
  } finally {
    t.cleanup();
  }
});

/* ================================================================== */
/* T5 导出数据                                                          */
/* ================================================================== */

test('T5 exportData：全量 people 含 events/score/label/exportedAt，只读不写盘不落服务端文件', async () => {
  const m = await loadAffinity();
  assert.ok(m, 'src/affinity.js 不存在');

  const t = tempFile();
  let clock = 1_700_000_000_000;
  try {
    const cfg = baseCfg();
    const a = m.createAffinity({ file: t.file, now: () => clock, log: () => {}, cfgOf: () => cfg });
    assert.equal(typeof a.exportData, 'function', '实例要暴露 exportData（C6 导出）');

    assert.deepEqual(a.exportData().people, [], '空库导出 people 为空数组');
    assert.equal(a.exportData().count, 0);

    a.nudge('u1', 3, '被夸了', 'g1');
    clock += 1000;
    a.nudge('u2', -2, '说话冲', 'g2');

    const before = readFileSync(t.file, 'utf8');
    const beforeList = readdirSync(t.dir).sort();
    const data = a.exportData();

    assert.equal(data.exportedAt, new Date(clock).toISOString(), 'exportedAt 是 ISO 时间');
    assert.equal(data.count, 2);
    assert.equal(data.people.length, 2, '全量导出');
    const u1 = data.people.find((p) => p.key === 'u1');
    const u2 = data.people.find((p) => p.key === 'u2');
    assert.ok(u1 && u2, '两个人都要导出');
    assert.equal(u1.score, 63);
    assert.equal(u1.label, '友善');
    assert.equal(u1.lastReason, '被夸了');
    assert.equal(u1.hits, 1);
    assert.ok(Array.isArray(u1.events) && u1.events.length === 1, '导出要带因果链 events');
    assert.equal(u1.events[0].reason, '被夸了');
    assert.equal(u1.events[0].chatId, 'g1');
    assert.equal(u2.score, 58);
    assert.equal(u2.events[0].delta, -2);

    assert.equal(readFileSync(t.file, 'utf8'), before, '导出只读：affinity.json 一个字节都不改');
    assert.deepEqual(readdirSync(t.dir).sort(), beforeList, '导出不落服务端文件（目录里不多东西）');
  } finally {
    t.cleanup();
  }
});

/* ================================================================== */
/* T6 宿主路由切片                                                      */
/* ================================================================== */

test('T6 宿主：/affinity 顶层带倒计时字段且保留 rows/diag；/affinity/export 以附件下发 JSON 不落文件', () => {
  const host = readHost();

  const listStart = host.indexOf("route('/affinity',");
  const oneStart = host.indexOf("route('/affinity/one'");
  assert.ok(listStart > 0 && oneStart > listStart, '找不到 /affinity 路由段');
  const listSlice = host.slice(listStart, oneStart);
  assert.ok(listSlice.includes('nextDecayInfo()'), '/affinity 要调用 nextDecayInfo()');
  for (const k of ['nextDecayAt', 'daysUntilNext', 'decayEnabled']) {
    assert.ok(listSlice.includes(k), `/affinity 顶层缺 ${k}`);
  }
  assert.ok(listSlice.includes('rows: affinity.list()'), '原有 rows 不能被破坏');
  assert.ok(listSlice.includes('diag: affinity.diag()'), '原有 diag 不能被破坏');

  const expStart = host.indexOf("route('/affinity/export'");
  assert.ok(expStart > 0, '宿主缺 /affinity/export 路由');
  const expEndMark = host.indexOf('\n      }),', expStart);
  assert.ok(expEndMark > expStart, '解析不到 /affinity/export 路由结尾');
  const expSlice = host.slice(expStart, expEndMark);
  assert.ok(expSlice.includes('affinity.exportData()'), '导出路由要取 exportData()');
  assert.ok(expSlice.includes('application/json'), '响应类型是 JSON');
  assert.ok(expSlice.includes('content-disposition') && expSlice.includes('attachment'), '要带 Content-Disposition 附件头');
  assert.ok(expSlice.includes('JSON.stringify'), '响应体是 JSON 文本');
  assert.ok(!expSlice.includes('writeJsonAtomic') && !expSlice.includes('writeFileSync'), '导出不许写服务端文件');
  assert.ok(!host.includes("'/v1/affinity"), '好感度仍不开放给扩展');
});

/* ================================================================== */
/* T7 配置层 tiers 往返                                                 */
/* ================================================================== */

test('T7 normalizeAffinity：tiers 规则字段归一化 / 丢非法项 / 最多 20 条，归一化后 nextDecayInfo 生效', async () => {
  const m = await loadAffinity();
  assert.ok(m, 'src/affinity.js 不存在');

  const a = {
    decay: {
      enabled: true,
      mode: 'tiers',
      idleDays: 30,
      step: 1,
      floor: 30,
      rules: [
        { min: 0, max: 70.4, idleDays: 30.2, step: 2.5, floor: 30 },
        { min: 70, max: 100, idleDays: 10, step: 2, floor: 70 },
        null,
        [],
        { min: 'x', max: 10 },
      ],
    },
  };
  normalizeAffinity(a);
  assert.equal(a.decay.rules.length, 3, 'null / 数组等非对象项被丢掉，对象项保留');
  assert.deepEqual(a.decay.rules[0], { min: 0, max: 70, idleDays: 30, step: 2.5, floor: 30 },
    'min/max/idleDays/floor 取整、step 保留小数（与 config.ts 同口径）');
  assert.deepEqual(a.decay.rules[1], { min: 70, max: 100, idleDays: 10, step: 2, floor: 70 });
  assert.deepEqual(a.decay.rules[2], { min: -100, max: 10, idleDays: 30, step: 1, floor: 30 },
    '非数字字段按 config.ts 的默认值兜底（不静默丢整条）');

  const many = { decay: { mode: 'tiers', rules: Array.from({ length: 25 }, (_, i) => ({ min: i, max: i + 1, idleDays: 1, step: 1, floor: 0 })) } };
  normalizeAffinity(many);
  assert.equal(many.decay.rules.length, 20, '规则最多 20 条');

  /** 归一化后的配置直接给实例用：tiers 生效 */
  const t = tempFile();
  try {
    const cfg = { enabled: true, decay: a.decay };
    const clock = 1_700_000_000_000;
    const inst = m.createAffinity({ file: t.file, now: () => clock, log: () => {}, cfgOf: () => cfg });
    assert.equal(typeof inst.nextDecayInfo, 'function', '实例要暴露 nextDecayInfo');
    inst.set('close', 85);
    const info = inst.nextDecayInfo();
    assert.equal(info.mode, 'tiers');
    assert.equal(info.nextDecayAt, clock + 10 * DAY + DAY, '归一化后的 tiers 规则生效');
  } finally {
    t.cleanup();
  }
});

/* ================================================================== */
/* T8 面板：tiers 编辑器源码切片                                         */
/* ================================================================== */

test('T8 面板源码：tiers 模式显示逐条编辑器（增/删/改 + 整份校验保存），linear 不渲染', () => {
  const src = readClient();

  assert.match(src, /aff\?\.decay\?\.mode === 'tiers'\s*\?\s*h\('div'/,
    '编辑器必须由 decay.mode === tiers 直接条件渲染（不是下拉选项那处同名字符串）');
  assert.ok(src.includes('tiers 分层规则'), '缺 tiers 编辑器标题');
  assert.ok(src.includes('const checkTiers ='), '缺前端同口径校验 checkTiers');
  for (const k of ['min', 'max', 'idleDays', 'step', 'floor']) {
    assert.ok(src.includes(`'${k}'`), `tiers 编辑器缺字段 ${k}`);
  }
  for (const b of ['添加一条规则', '删除', '保存规则', '还原为已保存的']) {
    assert.ok(src.includes(b), `tiers 编辑器缺按钮/文案「${b}」`);
  }

  /** 校验函数与后端同口径：数字有限、区间不反、天数/步长/floor 范围 */
  const ckStart = src.indexOf('const checkTiers =');
  const ck = src.slice(ckStart, src.indexOf('const savedTiers', ckStart));
  for (const must of ['Number.isFinite', 'min > max', 'idleDays', 'step', 'floor']) {
    assert.ok(ck.includes(must), `checkTiers 缺判据 ${must}`);
  }

  /** 整份保存走 saveAff，不逐条即时写盘（patchTier / removeTier / addTier 不许调 save*） */
  const patchStart = src.indexOf('const patchTier =');
  const patch = src.slice(patchStart, src.indexOf('const addTier =', patchStart));
  assert.ok(!patch.includes('saveAff') && !patch.includes('saveCfg'), '逐条编辑不能即时写盘');
  const saveStart = src.indexOf('const saveTiers =');
  const save = src.slice(saveStart, src.indexOf('return h(', saveStart));
  assert.ok(save.includes('saveAff({ decay: { ...(aff?.decay || {}), rules: r.rules } })'),
    '整份保存要用 saveAff 并保留 decay 其它字段');
  assert.ok(save.includes("if (!r.ok) return toast('tiers 规则不合法：' + r.issue)"),
    '非法输入要前端提示并拦下保存');
});

/* ================================================================== */
/* T9 面板：倒计时与导出源码切片                                         */
/* ================================================================== */

test('T9 面板源码：人物页显示下次衰减倒计时与「导出好感度」按钮（fetch 附件下载）', () => {
  const src = readClient();

  for (const s of ['下次衰减：还有', '下次衰减：已到点', '下次衰减：未启用', '下次衰减：暂无记录']) {
    assert.ok(src.includes(s), `缺倒计时文案「${s}」`);
  }
  const dtStart = src.indexOf('const decayInfoText =');
  const dt = src.slice(dtStart, src.indexOf('const saveChatProfile', dtStart));
  for (const k of ['daysUntilNext', 'nextDecayAt', 'decayEnabled']) {
    assert.ok(dt.includes(k), `倒计时显示要读后端字段 ${k}`);
  }

  assert.ok(src.includes('导出好感度'), '缺「导出好感度」按钮文案');
  assert.ok(src.includes("fetch(API + '/affinity/export')"), '导出要走 /affinity/export');
  const exStart = src.indexOf('const exportAffinity =');
  const ex = src.slice(exStart, dtStart);
  for (const must of ['createObjectURL', 'a.download', 'res.blob()', '好感度已导出']) {
    assert.ok(ex.includes(must), `导出流程缺 ${must}`);
  }
  /** 导出是下载文件，不落服务端文件：前端不做 POST 写文件 */
  assert.ok(!ex.includes("post('/affinity/export'"), '导出应是 GET 下载，不是写盘 POST');
});

/* ================================================================== */
/* T10 真实渲染：人物页导出按钮 / 倒计时                                  */
/* ================================================================== */

function makeReact() {
  const hooks = [];
  let i = 0;
  return {
    reset() { i = 0; hooks.length = 0; },
    React: {
      createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      useState: (init) => {
        const k = i++;
        if (!(k in hooks)) hooks[k] = typeof init === 'function' ? init() : init;
        return [hooks[k], (v) => { hooks[k] = v; }];
      },
      useEffect: () => { i++; },
      useCallback: (fn) => { i++; return fn; },
      useRef: (v) => {
        const k = i++;
        if (!(k in hooks)) hooks[k] = { current: v };
        return hooks[k];
      },
      Fragment: 'fragment',
    },
  };
}

function loadClientMod(react) {
  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  let mod = null;
  const win = {
    __ModuleLoader__: {
      load: (cfg) => { mod = cfg.factory((name) => (name === 'react' ? react : {})); },
    },
  };
  globalThis.__roostClientWindow = win;
  // eslint-disable-next-line no-new-func
  new Function('window', src)(win);
  return mod;
}

function expand(node, rt) {
  if (node == null || node === false || node === true) return null;
  if (typeof node === 'string' || typeof node === 'number') return node;
  if (Array.isArray(node)) return node.map((n) => expand(n, rt));
  if (typeof node.type === 'function') {
    rt.reset();
    return expand(node.type(node.props || {}), rt);
  }
  return { ...node, props: { ...node.props, children: expand(node.props?.children, rt) } };
}

function textOf(node) {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  const kids = node.props?.children;
  return kids ? (Array.isArray(kids) ? kids.map(textOf).join('') : textOf(kids)) : '';
}

function walk(node, fn) {
  if (node == null || typeof node !== 'object') return;
  if (Array.isArray(node)) return node.forEach((n) => walk(n, fn));
  fn(node);
  walk(node.props?.children, fn);
}

test('T10 渲染：人物页出现「导出好感度」按钮与「下次衰减」倒计时文案', () => {
  const store = {};
  globalThis.localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
  };
  const rt = makeReact();
  const mod = loadClientMod(rt.React);
  const tree = expand(mod.PeopleTab({
    mem: { chatId: 'G1', profiles: [], events: [], graph: { stats: { entities: 0, edges: 0, ended: 0, episodes: 0 }, edges: [] }, chats: [], scene: null },
    toast: () => {}, reload: () => {}, quick: async () => ({ ok: true }), busy: false, setTab: () => {},
  }), rt);
  const txt = textOf(tree);
  assert.ok(txt.includes('导出好感度'), '人物页要出现「导出好感度」按钮');
  assert.ok(txt.includes('下次衰减'), '人物页好感度段要显示下次衰减倒计时');
  /** 空数据态也不能白屏/丢按钮 */
  assert.ok(txt.includes('还没有好感记录'), '既有空态文案保留');
  assert.ok(txt.includes('立即衰减'), '既有「立即衰减」按钮保留');
});

/* ================================================================== */
/* T11 真实渲染：ConfigTab 的 tiers 编辑器分支 + linear 反向对照          */
/* ================================================================== */

test('T11 渲染：ConfigTab 在 tiers 模式渲染 2 条规则的 10 个输入框与按钮；linear 模式不渲染编辑器', () => {
  const rt = makeReact();
  const mod = loadClientMod(rt.React);
  const baseAff = {
    enabled: true, mode: 'galgame', inject: true,
    decay: { enabled: true, mode: 'tiers', idleDays: 30, step: 1, floor: 30, rules: [
      { min: 0, max: 70, idleDays: 30, step: 1, floor: 30 },
      { min: 70, max: 100, idleDays: 10, step: 2, floor: 70 },
    ] },
    budget: { enabled: false, maxTotal: 12000 },
    levels: [],
  };
  const props = (affinity) => ({
    config: { enabled: true, tts: {}, memory: {}, affinity },
    save: () => {}, saveCfg: () => {}, toast: () => {},
    stickers: null, setupSt: null, reload: () => {},
  });

  const tiersTree = expand(mod.ConfigTab(props(baseAff)), rt);
  const tiersTxt = textOf(tiersTree);
  assert.ok(tiersTxt.includes('tiers 分层规则'), 'tiers 模式要渲染规则编辑器');
  assert.ok(tiersTxt.includes('添加一条规则') && tiersTxt.includes('保存规则'), '编辑器要有增条与保存按钮');
  const fieldInputs = [];
  walk(tiersTree, (n) => {
    if (n.type === 'input' && ['min', 'max', 'idleDays', 'step', 'floor'].includes(n.props?.placeholder)) fieldInputs.push(n.props.placeholder);
  });
  assert.equal(fieldInputs.length, 10, `2 条规则应有 10 个字段输入框，实得 ${fieldInputs.length}`);

  /** 反向对照：linear 模式不出现 tiers 编辑器（避免两条口径的控件同时摆着） */
  const linear = { ...baseAff, decay: { ...baseAff.decay, mode: 'linear' } };
  const linearTxt = textOf(expand(mod.ConfigTab(props(linear)), rt));
  assert.ok(!linearTxt.includes('tiers 分层规则'), 'linear 模式不该渲染 tiers 编辑器');
  assert.ok(linearTxt.includes('保存档位'), '其它高级配置控件仍在');
});
