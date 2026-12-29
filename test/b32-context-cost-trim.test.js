/**
 * 任务 003 · 267 遗留低风险项落地回归。
 *
 * 核心契约：
 *   1. 「上次这段聊到」（closing.text）每段会话（chatId + agent.session.id）只注入一次：
 *      - 首次遇到（新会话 / 新进程首轮）→ 注入；
 *      - 同会话后续轮且收尾记录未变（at 相同）→ 跳过；
 *      - 收尾记录更新（at 变）→ 下一轮再注入一次；
 *      - 收尾记录被清 / 过期 / 本来就没有 → 不注入，也不提前占用幂等标记；
 *      - 不改 closing.json 落盘 schema，不动 awake / 面板读取语义。
 *   2. 压缩阈值 thresholdRatio 0.3 → 0.2（retainRatio 0.16 不动），面板与手册文案
 *      「约 30%」→「约 20%」，compact / config 注释同步。
 */
import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as closingMod from '../src/closing.js';

const readRepo = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const stripComments = (s) => s
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '');

/** 隔离 dataDir（dataDir() 每次读 env）并恢复现场 */
function withFreshData(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-b32-'));
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;
  try {
    return fn(dir);
  } finally {
    if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = oldEnv;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch {}
  }
}

function makeGate(maxEntries) {
  assert.equal(typeof closingMod.createClosingOnce, 'function', 'closing.js 必须导出 createClosingOnce');
  return maxEntries === undefined ? closingMod.createClosingOnce() : closingMod.createClosingOnce(maxEntries);
}

function turnClosing(gate, closingApi, chatId, sessionId) {
  assert.equal(typeof closingMod.closingTurnText, 'function', 'closing.js 必须导出 closingTurnText');
  return closingMod.closingTurnText(gate, closingApi, chatId, sessionId);
}

/** 模拟主轮正文拼装：用户原话上按主机同款方式 prepend closeText */
function runSimulatedTurn(gate, closingApi, { chatId, sessionId, said = '在吗', volatile = '', sentCtx = '' }) {
  let text = said;
  if (volatile) text = `${volatile}\n\n${text}`;
  if (sentCtx) text = `${sentCtx}\n\n${text}`;
  const closeText = turnClosing(gate, closingApi, chatId, sessionId);
  if (closeText) text = `${closeText}\n\n${text}`;
  return text;
}

/* ------------------------------------------------------------------ */
/* 1–7 closing 注入生命周期（行为断言）                                 */
/* ------------------------------------------------------------------ */

test('B32-01 同一会话连续多轮只在首轮注入 closing 文本，后续轮不再带「上次这段聊到」', () => {
  withFreshData(() => {
    const closing = closingMod.createClosing();
    assert.equal(closing.set('u1', { point: '聊完考研择校', resume: '问复习进度', kind: 'c2c' }).ok, true);
    const gate = makeGate();
    const texts = [];
    for (let i = 1; i <= 5; i++) {
      texts.push(runSimulatedTurn(gate, closing, {
        chatId: 'u1', sessionId: 'sess-1', said: `第${i}句原话`,
        volatile: '【本轮动态】场景：私聊', sentCtx: '【已发短窗】hi',
      }));
    }
    assert.ok(texts[0].includes('【上次这段聊到】'), '首轮必须注入收尾文本');
    assert.ok(texts[0].includes('收在：聊完考研择校') && texts[0].includes('可以这么接：问复习进度'));
    for (let i = 1; i < texts.length; i++) {
      assert.equal(texts[i].includes('上次这段聊到'), false, `第 ${i + 1} 轮不得重复注入收尾`);
      assert.ok(texts[i].includes(`第${i + 1}句原话`), '用户原话不受影响');
      assert.ok(texts[i].includes('【本轮动态】') && texts[i].includes('【已发短窗】'), '其它每轮段不受影响');
    }
    /** 首轮完整顺序：closeText → sentCtx → volatile → 原话（prepend 外层在前） */
    const t1 = texts[0];
    assert.ok(t1.indexOf('【上次这段聊到】') < t1.indexOf('【已发短窗】')
      && t1.indexOf('【已发短窗】') < t1.indexOf('【本轮动态】')
      && t1.indexOf('【本轮动态】') < t1.indexOf('第1句原话'));
  });
});

test('B32-02 DSH 会话切换（sessionId 变）再注入一次；新进程（新门闩实例）首轮也注入', () => {
  withFreshData(() => {
    const closing = closingMod.createClosing();
    closing.set('u2', { point: '聊到周末出行', resume: '问去没去成', kind: 'c2c' });
    const gate = makeGate();
    assert.ok(turnClosing(gate, closing, 'u2', 's-A').includes('上次这段聊到'), '会话 A 首轮注入');
    assert.equal(turnClosing(gate, closing, 'u2', 's-A'), '', '会话 A 次轮跳过');
    /** 切换 sessionId → 注入一次，随后同会话又跳过 */
    assert.ok(turnClosing(gate, closing, 'u2', 's-B').includes('上次这段聊到'), '切到新 sessionId 再注入一次');
    assert.equal(turnClosing(gate, closing, 'u2', 's-B'), '', '新会话第二轮又跳过');
    assert.equal(turnClosing(gate, closing, 'u2', 's-A'), '', '切回原会话（同一记录）也不再刷屏');

    /** 模拟进程重启：重新读盘的 closing 实例 + 全新内存门闩 → 首轮仍注入 */
    const closingAfterRestart = closingMod.createClosing();
    const gateAfterRestart = makeGate();
    assert.ok(turnClosing(gateAfterRestart, closingAfterRestart, 'u2', 's-A').includes('上次这段聊到'),
      '进程重启后内存门闩清空，首轮应重新注入');
  });
});

test('B32-03 收尾记录更新（at 变）后下一轮重新注入 1 次，之后继续跳过', () => {
  withFreshData(() => {
    const closing = closingMod.createClosing();
    const baseNow = Date.now();
    const realNow = Date.now;
    Date.now = () => baseNow;
    try {
      closing.set('u3', { point: '第一版收尾', resume: '接 A', kind: 'c2c' });
    } finally {
      Date.now = realNow;
    }
    const gate = makeGate();
    assert.ok(turnClosing(gate, closing, 'u3', 's1').includes('第一版收尾'));
    assert.equal(turnClosing(gate, closing, 'u3', 's1'), '');

    /** 记录更新（显式推进 at，避开同毫秒时钟粒度） */
    Date.now = () => baseNow + 60_000;
    try {
      closing.set('u3', { point: '第二版收尾', resume: '接 B', kind: 'c2c' });
    } finally {
      Date.now = realNow;
    }
    assert.equal(closing.get('u3').at, baseNow + 60_000);
    const afterUpdate = turnClosing(gate, closing, 'u3', 's1');
    assert.ok(afterUpdate.includes('第二版收尾'), 'at 变化后下一轮必须重新注入一次');
    assert.ok(!afterUpdate.includes('第一版收尾'));
    assert.equal(turnClosing(gate, closing, 'u3', 's1'), '', '重新注入后的再下一轮恢复跳过');
  });
});

test('B32-04 无收尾记录 → 不注入，且不提前写入「已注入」状态（后补记录仍能首轮注入）', () => {
  withFreshData(() => {
    const closing = closingMod.createClosing();
    const gate = makeGate();
    assert.equal(turnClosing(gate, closing, 'u4-new', 's1'), '', '无记录返回空串');
    assert.equal(gate.size(), 0, '无记录不应占用幂等表项');
    closing.set('u4-new', { point: '刚产生的收尾', kind: 'c2c' });
    assert.ok(turnClosing(gate, closing, 'u4-new', 's1').includes('刚产生的收尾'), '中途产生收尾后下一轮能注入');
    assert.equal(turnClosing(gate, closing, 'u4-new', 's1'), '');

    /** 被 clear 后不再注入；clear 后再 set（at 变）可再注入一次 */
    closing.clear('u4-new');
    assert.equal(turnClosing(gate, closing, 'u4-new', 's1'), '', 'clear 后不注入');
  });
});

test('B32-05 已过期收尾记录不注入；注入后在同会话内过期也不再注入', () => {
  withFreshData(() => {
    const closing = closingMod.createClosing();
    const gate = makeGate();
    const eightDays = 8 * 24 * 60 * 60 * 1000;
    const realNow = Date.now;
    Date.now = () => realNow() - eightDays;
    try {
      closing.set('u5-old', { point: '一周前收的旧话题', kind: 'c2c' });
    } finally {
      Date.now = realNow;
    }
    assert.equal(closing.get('u5-old'), null, '超过默认 7 天 TTL 的 get 应返回 null');
    assert.equal(turnClosing(gate, closing, 'u5-old', 's1'), '', '过期记录不注入');

    /** 先未过期注入一次，再跨过 TTL：后续轮不注入 */
    closing.set('u5-live', { point: '快过期的收尾', kind: 'c2c' });
    assert.ok(turnClosing(gate, closing, 'u5-live', 's1').includes('快过期的收尾'));
    Date.now = () => realNow() + eightDays;
    try {
      assert.equal(turnClosing(gate, closing, 'u5-live', 's1'), '', '记录过期后即使没换会话也不注入');
    } finally {
      Date.now = realNow;
    }
  });
});

test('B32-06 关闭幂等的反例：同一 chatId 不同 sessionId 各自首轮都能注入，互不误伤', () => {
  withFreshData(() => {
    const closing = closingMod.createClosing();
    closing.set('u6', { point: '私聊话题', kind: 'c2c' });
    closing.set('u6-peer', { point: '另一个人的话题', kind: 'c2c' });
    const gate = makeGate();
    const a1 = turnClosing(gate, closing, 'u6', 'sess-A');
    const b1 = turnClosing(gate, closing, 'u6', 'sess-B');
    assert.ok(a1.includes('私聊话题') && b1.includes('私聊话题'),
      '同 chatId 不同 sessionId 各自首轮都必须注入');
    /** 两个 chatId 共用同一个 sessionId 字符串也不能串键 */
    const c1 = turnClosing(gate, closing, 'u6-peer', 'sess-A');
    assert.ok(c1.includes('另一个人的话题'), '不同 chatId 即使 sessionId 相同也不串');
    assert.equal(turnClosing(gate, closing, 'u6', 'sess-A'), '');
    assert.equal(turnClosing(gate, closing, 'u6', 'sess-B'), '');
    assert.equal(turnClosing(gate, closing, 'u6-peer', 'sess-A'), '');
  });
});

test('B32-07 群聊（无记录）行为不变；空 sessionId 按独立键处理；门闩容量有界且 LRU 淘汰后语义正确', () => {
  withFreshData(() => {
    const closing = closingMod.createClosing();
    /** 群聊本来就不写收尾记录（set kind:'group' 被拒） */
    assert.equal(closing.set('g1', { point: '群里话题', kind: 'group' }).ok, false);
    const gate = makeGate();
    assert.equal(turnClosing(gate, closing, 'g1', 'g-sess'), '', '群聊无收尾记录 → 行为同现状（空串）');

    /** 空 sessionId 也能稳定判重 */
    closing.set('u7', { point: '无 sid 会话', kind: 'c2c' });
    assert.notEqual(turnClosing(gate, closing, 'u7', ''), '');
    assert.equal(turnClosing(gate, closing, 'u7', ''), '');

    /** 小容量门闩不无限涨内存 */
    const small = makeGate(2);
    assert.equal(small.shouldInject('c1', 's', 100), true);
    assert.equal(small.shouldInject('c2', 's', 100), true);
    assert.equal(small.shouldInject('c3', 's', 100), true);
    assert.equal(small.size(), 2, '容量上限 2 生效');
    assert.equal(small.shouldInject('c3', 's', 100), false, '最新项未被误淘汰');
  });
});

/* ------------------------------------------------------------------ */
/* 8–10 schema 兼容与主轮接线 / 顺序                                     */
/* ------------------------------------------------------------------ */

test('B32-08 不改 closing.json 落盘 schema：字段集合不变，awake/面板读取路径行为不变', () => {
  withFreshData((dir) => {
    const closing = closingMod.createClosing();
    closing.set('u8', { point: '收在这', resume: '下次这么接', why: '晚安', turns: 4, kind: 'c2c' });
    closing.notePending('u8', '明天提醒我？', 'c2c');
    const gate = makeGate();
    turnClosing(gate, closing, 'u8', 's1');
    turnClosing(gate, closing, 'u8', 's1');

    const raw = JSON.parse(readFileSync(join(process.env.DSH_ROOST_DATA, 'closing.json'), 'utf8'));
    assert.deepEqual(Object.keys(raw).sort(), ['chats', 'pending'], '顶层键集合不变');
    assert.deepEqual(Object.keys(raw.chats.u8).sort(), ['at', 'point', 'resume', 'turns', 'why'].sort(),
      'chats 单条记录字段集合不得新增幂等字段');
    assert.deepEqual(Object.keys(raw.pending.u8).sort(), ['at', 'text']);

    /** awake / 面板仍照常读到收尾与冷却 */
    assert.equal(closing.coolingDown('u8'), true);
    assert.equal(closing.list().length, 1);
    assert.equal(closing.list()[0].chatId, 'u8');
    assert.equal(closing.pending('u8').text, '明天提醒我？');
    assert.equal(closing.clearPending('u8'), true);
    assert.equal(closing.coolingDown('u8'), true, 'clearPending 不动收尾冷却');
    assert.equal(turnClosing(gate, closing, 'u8', 's2'), closing.text('u8'), 'clearPending 不影响收尾注入文案');
    assert.equal(typeof dir, 'string');
  });
});

test('B32-09 主轮源码接线：closing 经 closingTurnText 幂等注入并 prepend 进 user 文本（仅一处、turns.run 前）', () => {
  const raw = readRepo('ts-src/host.ts');
  assert.ok(raw.includes('createClosingOnce') && raw.includes('closingTurnText'), 'host.ts 应从 closing.js 引入幂等辅助');
  assert.ok(raw.includes('const closingOnce = createClosingOnce();'), '门闩应在宿主实例内创建一次（进程内共享、重启重置）');

  const code = stripComments(raw);
  const hStart = code.indexOf('async function handleTurn(');
  const hEnd = code.indexOf('const rawReply = await turns.run(', hStart);
  assert.ok(hStart > 0 && hEnd > hStart, '找不到 handleTurn 主轮区');
  const slice = code.slice(hStart, hEnd);

  const iClose = slice.indexOf('const closeText = closingTurnText(');
  assert.ok(iClose > 0, '主轮 closeText 必须由 closingTurnText 产出');
  assert.ok(slice.includes("closingTurnText(closingOnce, closing, chat.chatId, agent?.session?.id || '')"),
    '幂等键必须含 chat.chatId 与 agent?.session?.id');
  assert.ok(slice.includes('if (closeText) text = `${closeText}\\n\\n${text}`;'), 'closeText 非空时仍 prepend 到 text');
  const closeAnchor = 'const closeText = closingTurnText(';
  assert.equal(slice.indexOf('closingTurnText(', iClose + closeAnchor.length), -1, '主轮只允许一处 closing 拼入');
  assert.ok(iClose < slice.indexOf('const tag = speakerTag(payload, chat);'), 'closeText 拼入在发送者标签之前');
  /** 编译产物同步包含接线 */
  const builtHost = readRepo('src/host.js');
  assert.ok(builtHost.includes('closingTurnText(closingOnce, closing, chat.chatId'), 'src/host.js 产物须同步重建');
});

test('B32-10 注入顺序仍为 volatile → sentCtx → closeText（prepend 代码序与 b31 一致），标签仍贴原话前', () => {
  const code = stripComments(readRepo('ts-src/host.ts'));
  const hStart = code.indexOf('async function handleTurn(');
  const hEnd = code.indexOf('const rawReply = await turns.run(', hStart);
  const slice = code.slice(hStart, hEnd);
  const iVol = slice.indexOf('const volatileText = volatileTurnText');
  const iSent = slice.indexOf('const sentCtx = sentContextBlock');
  const iClose = slice.indexOf('const closeText = closingTurnText');
  assert.ok(iVol > 0 && iSent > 0 && iClose > 0, '三个锚点都必须存在');
  assert.ok(iVol < iSent && iSent < iClose, 'prepend 顺序应为 volatile → sentCtx → closeText');
  assert.ok(slice.includes('if (volatileText) text = `${volatileText}\\n\\n${text}`;'));
  assert.ok(slice.includes('if (sentCtx) text = `${sentCtx}\\n\\n${text}`;'));
  assert.ok(slice.includes('text = text.slice(0, text.length - said.length) + tag + said;'), '发送者标签逻辑不动');
});

/* ------------------------------------------------------------------ */
/* 11–13 阈值 0.2 与文案/注释/版本同步                                  */
/* ------------------------------------------------------------------ */

test('B32-11 cordis.patch.yml 4 处 compaction-basic 全部 thresholdRatio: 0.2 且 retainRatio: 0.16，注释含新依据与重启提示', () => {
  const yml = readRepo('cordis.patch.yml');
  assert.equal(yml.includes('\r'), false, 'yml 须 LF');
  assert.equal((yml.match(/thresholdRatio:\s*0\.2\b/g) || []).length, 4, '必须恰好 4 处 thresholdRatio: 0.2');
  assert.equal((yml.match(/retainRatio:\s*0\.16\b/g) || []).length, 4, '4 处 retainRatio 必须保持 0.16');
  assert.equal(/thresholdRatio:\s*0\.3\b/.test(yml), false, '不得残留 compaction thresholdRatio: 0.3');

  for (const [startId, endMarker] of [
    ['- id: preset-roost-private', '- id: preset-roost-social'],
    ['- id: preset-roost-social', '- id: preset-roost-subagent'],
    ['- id: preset-roost-subagent\n', '- id: preset-roost-subagent-workspace'],
    ['- id: preset-roost-subagent-workspace', null],
  ]) {
    const i = yml.indexOf(startId);
    const j = endMarker ? yml.indexOf(endMarker, i + startId.length) : yml.length;
    assert.ok(i >= 0 && j > i, `预设块 ${startId} 定位失败`);
    const seg = yml.slice(i, j);
    const c = seg.indexOf('id: compaction-basic');
    const t = seg.indexOf('id: tool-result-pruner', c);
    const comp = seg.slice(c, t > c ? t : undefined);
    assert.match(comp, /thresholdRatio:\s*0\.2\b/, `${startId} 的 compaction-basic 阈值须为 0.2`);
    assert.match(comp, /retainRatio:\s*0\.16\b/, `${startId} 的 compaction-basic retainRatio 须保持 0.16`);
  }
  assert.ok(yml.includes('0.15–0.2'), '注释应写明取自 267 建议区间 0.15–0.2');
  assert.ok(yml.includes('⚠️ 改完要重启 DSH 才生效'), '必须保留改完重启 DSH 提示');
});

test('B32-12 面板 / 手册 / README 出现「约 20%」且不再出现「约 30%」；compact/config/features 注释同步', () => {
  for (const rel of ['cordis.patch.yml', 'client-src/client.ts', 'client/client.js', 'docs/USER-MANUAL.md']) {
    const s = rel === 'client-src/client.ts' ? readClientSource(rel) : readRepo(rel);
    assert.ok(s.includes('约 20%'), `${rel} 必须包含「约 20%」`);
    assert.equal(s.includes('约 30%'), false, `${rel} 不得残留「约 30%」`);
  }
  const manual = readRepo('docs/USER-MANUAL.md');
  assert.ok(manual.includes('在约 20% 占用时'), '手册上下文压缩条目须写约 20%');
  const readme = readRepo('README.md');
  assert.ok(readme.includes('在约 20% 占用时'), 'README 特性表压缩条目须同步约 20%');
  assert.equal(readme.includes('约 30%'), false, 'README 不得残留压缩约 30%');

  for (const rel of ['ts-src/compact.ts', 'src/compact.js', 'ts-src/config.ts', 'src/config.js']) {
    const s = readRepo(rel);
    assert.ok(s.includes('thresholdRatio: 0.2'), `${rel} 注释须引用 thresholdRatio: 0.2`);
    assert.equal(s.includes('thresholdRatio: 0.3'), false, `${rel} 注释不得残留 thresholdRatio: 0.3`);
  }
  assert.equal(readRepo('ts-src/features.ts').includes('约 30% 触发'), false, 'features.ts 注释同步约 20%');
  assert.equal(readRepo('src/features.js').includes('约 30% 触发'), false, 'features.js 产物注释同步约 20%');
  assert.equal(readRepo('test/compact.test.js').includes('thresholdRatio: 0.3'), false, 'compact.test.js 注释同步 0.2');
});

test('B32-13 版本与边界守护：package.json 保持 1.5.4，closing.text 文案与 compact autoSwap 默认不动', () => {
  const pkg = JSON.parse(readRepo('package.json'));
  assert.equal(pkg.version, '1.5.4', '发版后版本应为 1.5.4');
  withFreshData(() => {
    const closing = closingMod.createClosing();
    closing.set('u13', { point: '文案核对', resume: '接着聊', kind: 'c2c' });
    const t = closing.text('u13');
    assert.ok(t.startsWith('【上次这段聊到】\n收在：文案核对\n可以这么接：接着聊\n（'));
    assert.ok(t.endsWith('是同一段聊天的延续，不用重新自我介绍，也不用当作没发生过。）'));
  });
});
