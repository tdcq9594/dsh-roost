// 044 · 好感度交互层（判定模式 / 预算 / 分级 / 观测 / 面板）的验收测试。
//
// 与 `affinity.test.js`（数值模型）、`affinity-markers.test.js`（标签链路）分工：
// 这里锁的是**这一版新增的那一层**：
//   · T1/T3 契约里到底教了模型什么（「能解析但没人教」= 功能不存在）；
//   · T2    关闭后仍剥离（043 红线，本项只防回归）；
//   · T8    总预算闸门（正向拒、负向照常）；
//   · T9    面板数据接口的形状（列表不带 events、详情带）；
//   · T10   九档可改的校验（非法整份回退，默认档位输出不变）；
//   · T11   观测环形缓冲（治「模型不写标签」的证据链）；
//   · T12   人物页真的画出「好感」列；
//   · T13   守卫：`affinity` 不进 `DOWNSTREAM_MARKERS`。
//
// 全部用**命名空间 / 动态 import**：基线树（043 之后、044 之前）里没有
// `affinityOn` / `vars` / `detail` / `diag`，静态具名导入会让整份文件加载失败，
// 把「关闭仍剥离」这类守卫用例一起拖红。取到 `undefined` 时按旧行为走，
// 红在**真因**上（契约里没有那一行），不是红在「模块不存在」。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as M from '../src/marker-contract.js';
import { createMarkerApplier } from '../src/apply-markers.js';
import { normalizeAffinity } from '../src/config.js';

async function loadAffinity() {
  try {
    return await import('../src/affinity.js');
  } catch {
    return null;
  }
}

const ALL_TOOLS = new Set(['qq_send', 'qq_send_file', 'qq_retract', 'memory_search']);

/** 契约正文：`affinityOn` / `vars` 在基线上不存在时退化成旧调用（正是要暴露的现状） */
function contractText({ affinityOn = true, kind = 'c2c', canWriteFacts = true, affinity = undefined } = {}) {
  const caps = M.markerCaps
    ? M.markerCaps({ kind, tools: ALL_TOOLS, canWriteFacts, connected: false, affinityOn })
    : undefined;
  const opts = { picks: false, caps };
  if (affinity) opts.vars = { affinity };
  return M.pickMarkerContract(null, opts).text;
}

function tempFile() {
  const dir = mkdtempSync(join(tmpdir(), 'roost-affinity-ui-'));
  return { file: join(dir, 'affinity.json'), dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/* ================================================================== */
/* T1 契约教写法：正例三连 + 两条反例 + 幅度现读                          */
/* ================================================================== */

test('T1 契约：affinityOn 时教 <<affinity: …>>（3 正例 + 2 反例），关掉时整行消失', () => {
  const on = contractText({ affinityOn: true, affinity: { upMin: 1, upMax: 3, downMin: 1, downMax: 5, mode: 'galgame' } });

  assert.ok(on.includes('<<affinity:'), 'enabled:true 时契约必须教这个标签，否则模型根本不知道能写');

  /** 三条正例必须**整条**出现：治「记得有这个功能、忘了怎么写」 */
  for (const m of [
    '<<affinity: +2 被夸了>>',
    '<<affinity: 小李 +3 帮了大忙>>',
    '<<affinity: -2 说话有点冲>>',
  ]) {
    assert.ok(on.includes(m), `契约缺正例 ${m}`);
  }
  /** 两条反例：超幅度 / 名字认不准 */
  for (const m of ['<<affinity: +10 超喜欢>>', '<<affinity: 群里那位 +2>>']) {
    assert.ok(on.includes(m), `契约缺反例 ${m}`);
  }
  assert.ok(on.includes('超建议幅度'), '反例要说明「为什么不该这么写」');
  assert.ok(on.includes('认不准整条忽略'), '写名字时必须说清「只在说话人里找」');
  assert.ok(on.includes('正例') && on.includes('反例'), '两段要显式标出来');

  /** 幅度现读配置，不写死 */
  assert.ok(on.includes('+1～+3'), '正向幅度取 upMin～upMax');
  assert.ok(on.includes('-1～-5'), '负向幅度取 downMin～downMax');
  const wider = contractText({ affinityOn: true, affinity: { upMin: 2, upMax: 4, downMin: 3, downMax: 6 } });
  assert.ok(wider.includes('+2～+4') && wider.includes('-3～-6'), '改配置后契约要跟着变（现读，不缓存）');

  /** 关掉 → 这一行整条不出现（教了记不进去 = 教了做不到） */
  const off = contractText({ affinityOn: false, affinity: { mode: 'galgame' } });
  assert.ok(!off.includes('<<affinity:'), 'enabled:false 时不能教这个标签');
  assert.ok(off.includes('【回复里的标记】'), '首句说明仍要在');

  /**
   * 反证：`MARKER_CONTRACT`（全量常量）永远带这一行——它是「全能力」的输出，
   * 只有运行时裁剪才会摘掉。这一条同时防「把文案挪进常量、动态值进不去」。
   */
  assert.ok(M.MARKER_CONTRACT.includes('<<affinity:'), '全量常量要含 affinity 行');
});

/* ================================================================== */
/* T2 关闭后仍剥离（043 红线）                                          */
/* ================================================================== */

function fakeDeps(extra = {}) {
  const rec = () => () => undefined;
  return {
    memory: {
      add: rec(), remove: () => 0, supersede: () => ({ ok: true }),
      setPersonaOverride: rec(), clearChat: rec(),
    },
    journal: { forget: () => 0, clearChat: rec() },
    self: { forget: () => 0 },
    closing: { set: () => ({ ok: true }) },
    mood: { set: rec() },
    log: { debug: () => {}, info: () => {}, warn: () => {} },
    ...extra,
  };
}

test('T2 enabled:false：正文里已有的 <<affinity: +3>> 仍被剥离，只是不记分', async () => {
  const m = await loadAffinity();
  assert.ok(m, 'src/affinity.js 不存在');

  const t = tempFile();
  try {
    const a = m.createAffinity({ file: t.file, now: () => 1000, log: () => {}, cfgOf: () => ({ enabled: false }) });
    const apply = createMarkerApplier(fakeDeps({ affinity: a }));
    const out = apply('这句话里有个标记<<affinity: +3 被夸了>>，其余照发', 'g1', '', 'group', null, {
      bucket: 'member', senderId: 'u1', speakers: [{ id: 'u1', name: '小李' }],
    });
    assert.ok(!out.text.includes('<<affinity'), '关掉功能也不许把标签漏进群（043 红线）');
    assert.ok(out.text.includes('这句话里有个标记'), '只摘标签，正文不许动');
    assert.equal(a.get('u1').score, 60, '关着不记分');
  } finally {
    t.cleanup();
  }
});

/* ================================================================== */
/* T3 三种判定模式                                                      */
/* ================================================================== */

test('T3 判定模式：galgame / realistic / custom 各自命中关键词，custom 空回退 galgame', () => {
  const galgame = contractText({ affinity: { mode: 'galgame' } });
  assert.ok(galgame.includes('玩笑') && galgame.includes('不扣分'), 'galgame 要写明「玩笑调侃不扣分」');

  const realistic = contractText({ affinity: { mode: 'realistic' } });
  assert.ok(realistic.includes('刷屏'), 'realistic 要写明「刷屏、反复求夸不涨分」');
  assert.ok(realistic.includes('越界'), 'realistic 要写明越界立刻扣');
  assert.ok(!realistic.includes('玩笑、调侃不扣分'), '两档口径不能同时出现，否则模型两边都看得到');

  const custom = contractText({ affinity: { mode: 'custom', customPrompt: '只认事实，不认撒娇' } });
  assert.ok(custom.includes('只认事实，不认撒娇'), 'custom 要用用户原文');
  assert.ok(!custom.includes('玩笑、调侃不扣分'), 'custom 时不该再叠内置口径');

  /** 空 customPrompt 必须回退 galgame，不许出现空段或 undefined */
  for (const empty of ['', '   ', undefined, null]) {
    const off = contractText({ affinity: { mode: 'custom', customPrompt: empty } });
    assert.ok(!/undefined|null/.test(off), `customPrompt=${String(empty)} 时不许出现 undefined/null`);
    assert.ok(off.includes('玩笑') && off.includes('不扣分'), 'custom 空 → 回退 galgame');
  }

  /** 单段 + 去控制字符 + 800 字上限：清洗在配置归一化里做一遍，渲染侧再兜一次 */
  const a = { mode: 'custom', customPrompt: '第一行\n第二行\u0007' };
  normalizeAffinity(a);
  assert.ok(!a.customPrompt.includes('\n'), '自定义口径必须是单段（换行会撑破一行契约）');
  assert.ok(!a.customPrompt.includes('\u0007'), '控制字符要清掉');
  const long = { mode: 'custom', customPrompt: '长'.repeat(2000) };
  normalizeAffinity(long);
  assert.equal(long.customPrompt.length, 800, '上限 800 字');
});

/* ================================================================== */
/* T8 总预算                                                           */
/* ================================================================== */

test('T8 预算：总分到顶后正向被拒（reason=budget），负向照常生效', async () => {
  const m = await loadAffinity();
  assert.ok(m, 'src/affinity.js 不存在');

  const t = tempFile();
  try {
    const cfg = { enabled: true, budget: { enabled: true, maxTotal: 200 } };
    const a = m.createAffinity({ file: t.file, now: () => 1000, log: () => {}, cfgOf: () => cfg });
    a.set('u1', 100);
    a.set('u2', 100);

    const up = a.nudge('u1', 3, '被夸了', 'g1');
    assert.equal(up.ok, false, '全库 200 已到顶，正向必须拒');
    assert.equal(up.reason, 'budget', '要能区分「预算拒」和「推不动」');
    assert.equal(a.get('u1').score, 100, '被拒时分数不动');

    const down = a.nudge('u1', -5, '说话冲', 'g1');
    assert.equal(down.ok, true, '负向不受预算限制');
    assert.equal(down.to, 95);

    assert.equal(a.diag().budgetRejected, 1, '拒绝次数记在实例内（不落盘）');

    /** 关掉预算就照常涨（判据现读配置） */
    cfg.budget.enabled = false;
    a.set('u1', 90);
    assert.equal(a.nudge('u1', 1).ok, true, '预算关了不该再拦');

    /**
     * `maxTotal` 有下限（≥ 人数 × 10），否则用户填 100 会把所有人锁死在起始分。
     * 纯函数单独可测，不依赖实例状态。
     */
    assert.ok(typeof m.budgetMaxTotal === 'function', 'budgetMaxTotal 要导出（面板与测试共用一份判据）');
    assert.equal(m.budgetMaxTotal({ maxTotal: 5 }, 3), 30, '3 人时下限是 30，不是用户填的 5');
    assert.equal(m.budgetMaxTotal({ maxTotal: 5000 }, 3), 5000, '填得比下限大就照用');

    /**
     * 判据必须在 `applyDelta` **之前**：合计到顶但目标**还有上涨空间**时，
     * 「先算再拒」会留下已经动过的分（面板上的数字和事件就对不上了）。
     */
    const t2 = tempFile();
    try {
      const cfg2 = { enabled: true, budget: { enabled: true, maxTotal: 140 } };
      const b = m.createAffinity({ file: t2.file, now: () => 1000, log: () => {}, cfgOf: () => cfg2 });
      b.set('p1', 70);
      b.set('p2', 70);
      const up2 = b.nudge('p1', 3, '被夸了', 'g1');
      assert.equal(up2.ok, false, '合计 140 = 上限，正向要拒');
      assert.equal(up2.reason, 'budget');
      assert.equal(b.get('p1').score, 70, '拒的时候一分都不许动（说明判据在 applyDelta 之前）');
    } finally {
      t2.cleanup();
    }
  } finally {
    t.cleanup();
  }
});

/* ================================================================== */
/* T9 面板数据接口                                                     */
/* ================================================================== */

test('T9 /affinity 列表不含 events、/affinity/one 含；set 回显夹取值；clear 带 key 只删一个', async () => {
  const m = await loadAffinity();
  assert.ok(m, 'src/affinity.js 不存在');

  const t = tempFile();
  try {
    const a = m.createAffinity({ file: t.file, now: () => 1000, log: () => {}, cfgOf: () => ({ enabled: true }) });
    a.nudge('u1', 3, '被夸了', 'g1');
    a.nudge('u2', -2, '说话冲', 'g1');

    const rows = a.list();
    assert.equal(rows.length, 2);
    for (const r of rows) {
      assert.ok(!('events' in r), '200 人 × 100 条太大，列表不能带 events');
      for (const k of ['key', 'score', 'label', 'lastAt', 'lastReason', 'hits']) {
        assert.ok(k in r, `列表行缺 ${k}`);
      }
    }

    assert.ok(typeof a.detail === 'function', '详情要单开一个方法（/affinity/one）');
    const one = a.detail('u1');
    assert.equal(one.key, 'u1');
    assert.ok(Array.isArray(one.events) && one.events.length === 1, '详情要带因果链');
    assert.equal(one.events[0].reason, '被夸了');
    assert.equal(one.events[0].chatId, 'g1', '因果链要能看出「在哪个会话里」');

    const s = a.set('u1', 500, '手滑');
    assert.equal(s.to, 100, '越界回显夹取后的值，不回显用户填的 500');

    a.clear('u1');
    assert.equal(a.list().length, 1, '带 key 只删一个');
    assert.ok(a.list()[0].key === 'u2');

    /** 路由真的挂在宿主上（面板调的那六个路径都要有后端） */
    const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
    for (const p of ['/affinity', '/affinity/one', '/affinity/set', '/affinity/clear', '/affinity/decay', '/affinity/diag']) {
      assert.ok(host.includes(`'${p}'`), `宿主缺路由 ${p}`);
    }
    /**
     * 不给扩展/脚本：没有 `/v1` 版本，也不该出现在 `api-v1` 的 scope 表里。
     * 这是主人侧的主观判断，开门给扩展等于把「她怎么看待这个人」变成公共数据。
     */
    assert.ok(!host.includes("'/v1/affinity"), '好感度不开放给扩展');
  } finally {
    t.cleanup();
  }
});

/* ================================================================== */
/* T10 九档可改                                                         */
/* ================================================================== */

test('T10 levels 非法（重叠 / 缺端点 / 只有 2 档）→ 整份回退内置，62 仍是「友善」', async () => {
  const m = await loadAffinity();
  assert.ok(m, 'src/affinity.js 不存在');
  const builtin = m.levelsOf();
  assert.equal(builtin.length, 9);

  const bad = [
    /** 重叠：第二档从 90 起，与第一档 [90,100] 交叠 */
    [{ min: 90, max: 100, name: '挚爱' }, { min: 90, max: 99, name: '亲近' }, { min: -100, max: 90, name: '其余' }],
    /** 缺端点：最低档不从 -100 起 */
    [{ min: -90, max: 100, name: '全部' }, { min: -100, max: -90, name: '极差' }, { min: 0, max: 50, name: '中间' }],
    /** 只有 2 档 */
    [{ min: -100, max: 0, name: '差' }, { min: 0, max: 100, name: '好' }],
    'not-an-array',
  ];
  for (const levels of bad) {
    const a = { levels };
    normalizeAffinity(a);
    assert.deepEqual(a.levels, builtin, `非法档位要整份回退内置：${JSON.stringify(levels).slice(0, 40)}`);
  }

  /** 合法的自定义档位要真的生效（不是一律覆盖成内置） */
  const ok = { levels: [
    { min: -100, max: 0, name: '路人' },
    { min: 0, max: 60, name: '眼熟' },
    { min: 60, max: 100, name: '自己人' },
  ] };
  normalizeAffinity(ok);
  assert.equal(ok.levels.length, 3, '合法档位原样保留');
  assert.equal(m.labelOf(62, ok.levels), '自己人', 'labelOf 要认传进来的档位');
  assert.equal(m.labelOf(62), '友善', '不传档位时仍用内置九档');
  assert.deepEqual(m.levelsOf(ok), ok.levels, 'levelsOf(cfg) 读配置');
  assert.deepEqual(m.levelsOf(), builtin, '不传配置时是内置九档');
});

/* ================================================================== */
/* T11 观测                                                             */
/* ================================================================== */

test('T11 diag：喂 20 轮（3 轮带标签）→ withTag=3 / noTag=17，lastRaw 是最后一条 0 命中', async () => {
  const m = await loadAffinity();
  assert.ok(m, 'src/affinity.js 不存在');

  const t = tempFile();
  try {
    const a = m.createAffinity({ file: t.file, now: () => 1000, log: () => {}, cfgOf: () => ({ enabled: true }) });
    for (let i = 0; i < 20; i++) {
      const tagged = i === 2 || i === 9 || i === 15;
      a.noteTurn({
        changed: tagged ? 1 : 0,
        skipped: 0,
        text: tagged ? `第 ${i} 轮 <<affinity: +1 被夸了>>` : `第 ${i} 轮没有标签`,
      });
    }
    const d = a.diag();
    assert.equal(d.turns, 20, '窗口内 20 轮');
    assert.equal(d.withTag, 3, '3 轮带标签');
    assert.equal(d.noTag, 17, '17 轮没有');
    assert.equal(d.lastRaw, '第 19 轮没有标签', 'lastRaw 是**最后一条解析到 0 条**的片段（排查写歪的证据）');
    assert.equal(d.lastTagAt, 1000, '最近一次带标签的时间');

    /** 只存截断片段，别把整段回复塞进内存 */
    a.noteTurn({ changed: 0, skipped: 0, text: 'x'.repeat(500) });
    assert.ok(a.diag().lastRaw.length <= 160, '片段最多 160 字');

    /** 环形缓冲只留最近 20 轮 */
    for (let i = 0; i < 10; i++) a.noteTurn({ changed: 0, skipped: 0, text: `后补 ${i}` });
    const d2 = a.diag();
    assert.equal(d2.turns, 20, '窗口固定 20 轮');
    assert.ok(d2.withTag <= 3, '被挤出窗口的轮次不再计入');
    assert.ok(typeof d2.skippedTotal === 'number' && typeof d2.budgetRejected === 'number', 'diag 两个计数器都在');

    /** 不落盘：观测只在内存（重启即空）；连文件都不该被观测写出来 */
    assert.equal(existsSync(t.file), false, '只有观测、没有任何记分时，盘上不该出现文件');
    if (existsSync(t.file)) {
      assert.equal(readFileSync(t.file, 'utf8').includes('没有标签'), false, '观测片段不许落盘');
    }
  } finally {
    t.cleanup();
  }
});

/* ================================================================== */
/* T12 面板                                                             */
/* ================================================================== */

/** 够用的 React 替身（同 test/client-render.test.js） */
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

function loadClient(react) {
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

const store = {};
globalThis.localStorage = {
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
};

const memFixture = {
  chatId: 'G1',
  profiles: [{ name: '阿岚', impression: '爱在半夜发图', tips: '别催她睡' }],
  events: [],
  graph: { stats: { entities: 0, edges: 0, ended: 0, episodes: 0 }, edges: [] },
  chats: [], scene: null,
};
const tabProps = (extra = {}) => ({
  mem: memFixture, toast: () => {}, reload: () => {},
  quick: async () => ({ ok: true }), busy: false, setTab: () => {},
  ...extra,
});

test('T12 人物页画出「好感」列与详情节，不锁具体分数', () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  const txt = textOf(expand(mod.PeopleTab(tabProps()), rt));

  assert.ok(txt.includes('好感'), '人物页要出现「好感」（列/节标题）');
  /** 空数据态也要能说清楚，不能白屏 */
  assert.ok(txt.includes('还没有好感记录'), '没有记录时给空态文案');
  assert.ok(txt.includes('立即衰减'), '衰减要有个手动入口（不然只能等 6 小时一次）');

  /**
   * 下面这些在**有数据 / 点开某人**时才画（测试渲染里没有 `/affinity` 返回，
   * effect 在 Node 里不跑），所以查源码：列的四个字段 + 两个清理入口 + 因果链。
   */
  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  for (const must of ['等级', '最近原因', '趋势', '因果链', '清零此人', '清空全部']) {
    assert.ok(src.includes(must), `好感度列/详情缺「${must}」`);
  }
  assert.ok(src.includes("'/affinity'"), '面板要走 /affinity（低频状态单独取，不塞进 /memory）');
  assert.ok(!src.includes('mem.affinity'), '不许把好感度塞进 /memory 快照');
});

/* ================================================================== */
/* T13 守卫：affinity 不是出站动作标记                                   */
/* ================================================================== */

test('T13 DOWNSTREAM_MARKERS 不含 affinity（它是记忆类，进正文这一层就摘）', async () => {
  const mod = await import('../src/markers.js');
  assert.ok(Array.isArray(mod.DOWNSTREAM_MARKERS));
  assert.ok(!mod.DOWNSTREAM_MARKERS.includes('affinity'),
    'affinity 混进 DOWNSTREAM_MARKERS 就会被出站层原样放行，标签直接进群');
  assert.ok(mod.VALUE_MARKERS.includes('affinity'), '但要在 VALUE_MARKERS 里（截断时也要认它）');
});
