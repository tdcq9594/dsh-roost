// 088-2a / U54 批 1b：旁路用量来源归集（会话轮投影 + 直调流探针）。
//
// 锁住：
//   1. 源码接线切片（去注释后）—— reviewTurn/systemTurn/backgroundGenerate/
//      speakUp/nudge/fireReminder/awake/autotelic/promptFn/selftest 各自的
//      source/meterKey/extId，以及直调流（ext-llm/scriptLlm/polish/model.ping）
//      只在有 usage 回报时 recordOnce(source:'ext-llm')；每条带反向对照。
//   2. 可执行单测 —— 共享 meterKey 顺序记账、recordOnce 直调账本、
//      usageFromStreamChunk 容错解析、ext-llm / polish / pingModel 的
//      「带 usage 记一次 / 无 usage 不估算」以及端到端 recordOnce。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import ts from 'typescript';

import { createUsage } from '../src/usage.js';
import * as extLlm from '../src/ext-llm.js';
import { polishText } from '../src/persona-polish.js';
import { pingModel } from '../src/model-catalog.js';

/** 命名空间取用：基线没有 usageFromStreamChunk 导出时测试仍能加载（红在断言/调用，不是模块链接错误） */
const { createLlmVision, usageFromStreamChunk } = extLlm;

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const readSrc = (rel) => fs.readFileSync(join(ROOT, rel), 'utf8');

function codeOf(rel) {
  return ts.transpileModule(readSrc(rel), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      removeComments: true,
    },
  }).outputText;
}

const HOST = codeOf('ts-src/host.ts');
const EXTLLM = codeOf('ts-src/ext-llm.ts');
const POLISH = codeOf('ts-src/persona-polish.ts');
const CATALOG = codeOf('ts-src/model-catalog.ts');

function between(src, a, b, label = '') {
  const at = src.indexOf(a);
  assert.ok(at >= 0, `${label} 找不到起始锚点：${a}`);
  const end = src.indexOf(b, at + a.length);
  assert.ok(end > at, `${label} 找不到结束锚点：${b}`);
  return src.slice(at, end);
}

const cut = (seg, token) => seg.split(token).join('');
const hasAll = (seg, tokens) => tokens.every((t) => seg.includes(t));

function removeThenCheck(seg, token, tokens) {
  assert.equal(hasAll(seg, tokens), true, `正例应包含全部接线 token：${tokens.join(' | ')}`);
  assert.equal(hasAll(cut(seg, token), tokens), false, `反向对照：去掉「${token}」后必须判 false`);
}

const helperSeg = () => between(HOST, 'async function recordSessionTurn(', 'const compact = createCompact(', 'recordSessionTurn：');
const reviewSeg = () => between(HOST, 'async function reviewTurn(', 'const reviewLog = createReviewLog(', 'reviewTurn：');
const systemSeg = () => between(HOST, 'async function systemTurn(', 'const toolState = {', 'systemTurn：');
const backgroundSeg = () => between(HOST, 'const backgroundGenerate = async', 'const consolidate = createConsolidate(', 'backgroundGenerate：');
const speakupSeg = () => between(HOST, 'generate: async (prompt, opts = {}) => {', 'const v = await awake.compose({', 'speakUp：');
const nudgeSeg = () => between(HOST, "const chat = { kind: 'c2c', chatId: owner, sessionKey: owner, name: '追问'", '})().then((state) => {', 'nudge：');
const reminderSeg = () => between(HOST, 'async function fireReminder(r) {', 'async function tickReminders() {', 'fireReminder：');
const awakeSeg = () => between(HOST, 'generate: async (prompt) => {', 'if (cfg.bridge?.enabled === true) {', 'awake generate：');
const promptFnSeg = () => between(HOST, 'promptFn: async (handle, text, onChunk, meta = {}) => {', 'const autotelicDecisions = createDecisionLog(', 'promptFn：');
const hooksAgentSeg = () => between(HOST, 'agent: (a) => {', "'llm.vision': async ({ body, client }) => {", 'hooks.agent：');
const selftestSeg = () => between(HOST, "route('/selftest', async (req, res) => {", "route('/affinity',", 'selftest：');
const scriptLlmSeg = () => between(HOST, 'async function scriptLlm(id, prompt, opts = {}) {', 'async function scriptAction(id, name, payload = {}) {', 'scriptLlm：');
const visionSeg = () => between(HOST, 'const llmVision = createLlmVision({', 'function applyConfigBody(', 'llmVision wiring：');
const polishRouteSeg = () => between(HOST, "route('/personas/polish', async (req, res) => {", "route('/extensions/ui',", 'polish route：');
const pingRouteSeg = () => between(HOST, "case 'model.ping': {", "case 'model.set': {", 'model.ping：');

const u1 = (uncached = 100, cacheRead = 0, cacheWrite = 0, output = 50) => ({ uncached, cacheRead, cacheWrite, output });
const FIELDS = ['uncached', 'cacheRead', 'cacheWrite', 'output', 'turns'];

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roost-usage-bypass-'));
  const file = path.join(dir, 'usage.json');
  return { dir, file, u: createUsage({ file }) };
}

function localDay(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function dayFileOf(file, day = localDay()) {
  return path.join(path.dirname(file), 'usage', 'days', `${day}.json`);
}

function sumBySource(s, field) {
  return Object.values(s.bySource || {}).reduce((n, v) => n + (v[field] || 0), 0);
}

// ---------------------------------------------------------------- 源码接线切片

test('0) recordSessionTurn：读 projections + readUsage，5s AbortController，catch 只 debug 不抛', () => {
  const seg = helperSeg();
  const tokens = [
    'new AbortController()',
    'timers.after(() => ac.abort(), 5000',
    'projections({ sessionId: sid }, ac.signal)',
    'readUsage(v)',
    'usage.record({',
    'return false',
    'sessionUsageInflight.has(key)',
    'sessionUsageInflight.delete(key)',
  ];
  assert.equal(hasAll(seg, tokens), true, `助手缺少接线 token：${tokens.filter((t) => !seg.includes(t)).join(', ')}`);
  removeThenCheck(seg, 'readUsage(v)', tokens);
  removeThenCheck(seg, 'projections({ sessionId: sid }, ac.signal)', tokens);
  const catchAt = seg.indexOf('catch (e) {');
  assert.ok(catchAt > 0, '应有 catch (e)');
  const catchBody = seg.slice(catchAt, seg.indexOf('finally {', catchAt));
  assert.ok(catchBody.includes('log.debug('), '失败只 log.debug');
  assert.equal(catchBody.includes('throw '), false, '助手失败不得抛出、不得断轮');
});

test('1) reviewTurn 接线：source review、共用 system:review、模型取实际审核模型', () => {
  const seg = reviewSeg();
  const tokens = [
    'recordSessionTurn({',
    "source: 'review'",
    'meterKey: chat.chatId',
    'sessionId: reviewSid',
    'usageModelNameOf(agent',
    'parsedModel?.model',
  ];
  assert.equal(hasAll(seg, tokens), true, `缺少：${tokens.filter((t) => !seg.includes(t)).join(', ')}`);
  removeThenCheck(seg, "source: 'review'", tokens);
  assert.ok(seg.includes("chatId: 'system:review'"), '审核会话键仍是 system:review');
});

test('2) systemTurn 接线：source system、extId=name、会话键 system:<name>', () => {
  const seg = systemSeg();
  const tokens = [
    'recordSessionTurn({',
    "source: 'system'",
    'extId: key',
    'meterKey: chat.chatId',
    'sessionId: sysSid',
    'chatId: `system:${key}`',
  ];
  assert.equal(hasAll(seg, tokens), true, `缺少：${tokens.filter((t) => !seg.includes(t)).join(', ')}`);
  removeThenCheck(seg, 'extId: key', tokens);
});

test('3) backgroundGenerate 接线：source background、meterKey=consolidateChat（一处接全）', () => {
  const seg = backgroundSeg();
  const tokens = [
    'recordSessionTurn({',
    "source: 'background'",
    'meterKey: consolidateChat',
    'sessionId: bgSid',
  ];
  assert.equal(hasAll(seg, tokens), true, `缺少：${tokens.filter((t) => !seg.includes(t)).join(', ')}`);
  removeThenCheck(seg, "source: 'background'", tokens);
  const calls = seg.split('recordSessionTurn({').length - 1;
  assert.equal(calls, 1, 'backgroundGenerate 只应接一处（consolidate/dream/mind.refresh/gist 共用）');
});

test('4) 主动类：speakUp 老路径与 awake generate 都用 owner 会话键 + source proactive', () => {
  for (const [label, seg] of [['speakUp', speakupSeg()], ['awake', awakeSeg()]]) {
    const tokens = [
      'recordSessionTurn({',
      "source: 'proactive'",
      'meterKey: chat.chatId',
      'usageModelNameOf(agent',
    ];
    assert.equal(hasAll(seg, tokens), true, `${label} 缺少：${tokens.filter((t) => !seg.includes(t)).join(', ')}`);
    assert.ok(seg.includes("chatId: owner, sessionKey: owner"), `${label} 必须与主人私聊共用会话键 owner`);
    removeThenCheck(seg, "source: 'proactive'", tokens);
  }
});

test('5) 主动类：nudge 与 fireReminder 都传 source proactive，并与目标私聊共用 meterKey', () => {
  for (const [label, seg] of [['nudge', nudgeSeg()], ['fireReminder', reminderSeg()]]) {
    const tokens = [
      'recordSessionTurn({',
      "source: 'proactive'",
      'meterKey: chat.chatId',
      'sessionId:',
      'turns.run(',
    ];
    assert.equal(hasAll(seg, tokens), true, `${label} 缺少：${tokens.filter((t) => !seg.includes(t)).join(', ')}`);
    removeThenCheck(seg, "source: 'proactive'", tokens);
  }
  assert.ok(nudgeSeg().includes("name: '追问'"));
  assert.ok(reminderSeg().includes("name: '小闹钟'"));
});

test('6) 独立会话：自驱（autotelic）归 proactive，/v1/agent.prompt 归 system 且 extId 只取令牌 client.extId', () => {
  const seg = promptFnSeg();
  const tokens = [
    "autotelicSession ? 'proactive' : 'system'",
    'recordSessionTurn({',
    'meterKey: `agent:${sid}`',
    'sessionId: sid',
    'extId: usageExtId',
    'agentPromptExt.get(sid)',
    "String(rec?.clientId ?? '') === 'autotelic'",
  ];
  assert.equal(hasAll(seg, tokens), true, `promptFn 缺少：${tokens.filter((t) => !seg.includes(t)).join(', ')}`);
  removeThenCheck(seg, "autotelicSession ? 'proactive' : 'system'", tokens);

  const hseg = hooksAgentSeg();
  const htokens = [
    "a?.key === 'POST /v1/agent.prompt'",
    'a?.client?.extId',
    'agentPromptExt.set(apSid, apExt)',
    'agentPromptExt.delete(apSid)',
  ];
  assert.equal(hasAll(hseg, htokens), true, `hooks.agent 缺少：${htokens.filter((t) => !hseg.includes(t)).join(', ')}`);
  removeThenCheck(hseg, 'a?.client?.extId', htokens);
});

test('7) /selftest 接线：source system、meterKey=selftest', () => {
  const seg = selftestSeg();
  const tokens = [
    'recordSessionTurn({',
    "source: 'system'",
    'meterKey: chat.chatId',
    'sessionId: selfTestSid',
    "chatId: 'selftest'",
  ];
  assert.equal(hasAll(seg, tokens), true, `缺少：${tokens.filter((t) => !seg.includes(t)).join(', ')}`);
  removeThenCheck(seg, "source: 'system'", tokens);
});

test('8) 直调流：ext-llm / scriptLlm / polish / model.ping 均只在有 usage 回报时 recordOnce(source ext-llm)', () => {
  const cases = [
    ['ext-llm teardown wiring', visionSeg(), ['onUsage', "usage.recordOnce({ source: 'ext-llm'"]],
    ['scriptLlm', scriptLlmSeg(), ['usageFromStreamChunk(chunk)', "usage.recordOnce({ source: 'ext-llm'", 'extId: String(id ?? \'\')', 'if (billed)']],
    ['polish route', polishRouteSeg(), ['onUsage: (u)', "usage.recordOnce({ source: 'ext-llm'"]],
    ['model.ping', pingRouteSeg(), ['onUsage: (u)', "usage.recordOnce({ source: 'ext-llm'"]],
  ];
  for (const [label, seg, tokens] of cases) {
    assert.equal(hasAll(seg, tokens), true, `${label} 缺少：${tokens.filter((t) => !seg.includes(t)).join(', ')}`);
    removeThenCheck(seg, "source: 'ext-llm'", tokens);
  }
  // 探针本身必须逐 chunk 解析并在「有 billed」守卫之后才 recordOnce（无 usage 不估算）
  const s = scriptLlmSeg();
  assert.ok(s.indexOf('usageFromStreamChunk(chunk)') < s.indexOf('if (billed)'));
  assert.ok(s.indexOf('if (billed)') < s.indexOf("usage.recordOnce({ source: 'ext-llm'"));
});

test('9) 模块侧探针：ext-llm 导出并消费 usageFromStreamChunk，polish/model-catalog 同样只在有 billed 时回调', () => {
  assert.ok(EXTLLM.includes('export function usageFromStreamChunk'));
  assert.ok(EXTLLM.includes('usageFromStreamChunk(chunk)'));
  assert.ok(EXTLLM.includes('if (billed && typeof onUsage === \'function\')'));
  assert.ok(EXTLLM.includes('onUsage({ extId: String(body?.extId || \'\'), model: sel.model, usage: billed })'));
  assert.ok(POLISH.includes('usageFromStreamChunk(chunk)'));
  assert.ok(POLISH.includes("if (billed && typeof onUsage === 'function')"));
  assert.ok(POLISH.includes('onUsage(billed)'));
  assert.ok(CATALOG.includes('usageFromStreamChunk(chunk)'));
  assert.ok(CATALOG.includes("if (billed && typeof onUsage === 'function')"));
  assert.ok(CATALOG.includes('onUsage(billed)'));
  // 反向对照：去掉探针 token 后同一断言必须判 false（证明切片非空匹配）
  assert.equal(hasAll(cut(POLISH, 'usageFromStreamChunk(chunk)'), ['usageFromStreamChunk(chunk)', 'onUsage(billed)']), false);
  assert.equal(hasAll(cut(CATALOG, 'usageFromStreamChunk(chunk)'), ['usageFromStreamChunk(chunk)', 'onUsage(billed)']), false);
});

// ---------------------------------------------------------------- 可执行单测

test('10) 共享 meterKey 顺序记账：先 chat 后 proactive，各归各来源、总量只加一次', () => {
  const { u } = fresh();
  // 同一 DSH 会话键 owner：主轮记到累计 100/10，主动轮后记到累计 160/30
  assert.equal(u.record({ chatId: 'owner', usage: u1(100, 0, 0, 10), source: 'chat', model: 'deepseek-chat' }), true);
  assert.equal(u.record({ chatId: 'owner', usage: u1(160, 0, 0, 30), source: 'proactive', model: 'deepseek-chat' }), true);
  const s = u.summary({ days: 1 });
  assert.equal(s.bySource.chat.uncached, 100);
  assert.equal(s.bySource.chat.output, 10);
  assert.equal(s.bySource.proactive.uncached, 60);
  assert.equal(s.bySource.proactive.output, 20);
  assert.equal(s.total.uncached, 160);
  assert.equal(s.total.output, 30);
  for (const k of FIELDS) assert.equal(sumBySource(s, k), s.total[k], `Σ bySource.${k} === total.${k}`);
  assert.equal(s.chats.owner.uncached, 100, 'chats 只收 chat 来源增量');
  assert.equal(s.chats.owner.output, 10);
  assert.equal(Object.prototype.hasOwnProperty.call(s.chats, 'proactive'), false);
});

test('11) recordOnce 直调两次：全量各自相加、不进 chats/personas/顶层 models、bySource 与 sourceExts 增加', () => {
  const { file, u } = fresh();
  assert.equal(u.recordOnce({ source: 'ext-llm', extId: 'bili', model: 'deepseek-chat', usage: u1(1200, 300, 0, 80) }), true);
  assert.equal(u.recordOnce({ source: 'ext-llm', extId: 'bili', model: 'deepseek-chat', usage: u1(400, 100, 20, 30) }), true);
  const s = u.summary({ days: 1 });
  assert.equal(s.bySource['ext-llm'].uncached, 1600);
  assert.equal(s.bySource['ext-llm'].cacheRead, 400);
  assert.equal(s.bySource['ext-llm'].cacheWrite, 20);
  assert.equal(s.bySource['ext-llm'].output, 110);
  assert.equal(s.bySource['ext-llm'].turns, 2);
  assert.equal(s.total.uncached, 1600);
  assert.equal(s.total.turns, 2);
  assert.deepEqual(s.chats, {}, '直调不进 chats');
  for (const k of FIELDS) assert.equal(sumBySource(s, k), s.total[k]);

  const day = JSON.parse(fs.readFileSync(dayFileOf(file), 'utf8'));
  assert.equal(day.chats && Object.keys(day.chats).length, 0, '日文件不写 chats');
  assert.equal(day.personas, undefined, '日文件不写 personas');
  assert.equal(day.models, undefined, '日文件不写顶层 models');
  assert.equal(day.sourceExts.bili.uncached, 1600, 'sourceExts 按 extId 累加');
  assert.equal(day.sourceExts.bili.turns, 2);
  assert.equal(day.sources['ext-llm'].models['deepseek-chat'].idle.uncached || day.sources['ext-llm'].models['deepseek-chat'].peak.uncached, 1600);
});

test('12) usageFromStreamChunk：usage chunk / finish chunk 都能提取，字段名容错；无 usage 返回 null', () => {
  // usage chunk（aurabot beta proxy 口径）
  assert.deepEqual(
    usageFromStreamChunk({ type: 'usage', usage: { inputTokens: 120, cacheReadTokens: 30, cacheWriteTokens: 4, outputTokens: 8 } }),
    { uncached: 120, cacheRead: 30, cacheWrite: 4, output: 8 },
  );
  // finish chunk 顶层 usage（DSH tokenUsage 命名）
  assert.deepEqual(
    usageFromStreamChunk({
      type: 'finish', reason: { kind: 'stop' },
      usage: { uncachedInputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 2, outputTokens: 3 },
    }),
    { uncached: 10, cacheRead: 5, cacheWrite: 2, output: 3 },
  );
  // finish.reason.usage 与 snake_case
  assert.deepEqual(
    usageFromStreamChunk({
      type: 'finish', reason: { kind: 'stop', usage: { input_tokens: 7, cache_read_tokens: 2, cache_write_tokens: 1, output_tokens: 9 } },
    }),
    { uncached: 7, cacheRead: 2, cacheWrite: 1, output: 9 },
  );
  // 无 usage / 全零 / 非法 / 文本块 → null（不估算）
  assert.equal(usageFromStreamChunk({ type: 'text-delta', text: 'hi' }), null);
  assert.equal(usageFromStreamChunk({ type: 'finish', reason: { kind: 'stop' } }), null);
  assert.equal(usageFromStreamChunk({ type: 'finish', reason: { kind: 'error', failure: { message: 'x' } } }), null);
  assert.equal(usageFromStreamChunk({ type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }), null);
  assert.equal(usageFromStreamChunk({ type: 'usage', usage: { inputTokens: -5, outputTokens: 'nope' } }), null);
  assert.equal(usageFromStreamChunk(null), null);
});

test('13) ext-llm 看图：流里有 usage 回报 → onUsage 恰好一次（extId/model/usage 正确）', async () => {
  const calls = [];
  const ctx = {
    get(name) {
      if (name === 'llm') {
        return {
          stream() {
            return (async function* gen() {
              yield { type: 'text-delta', text: '画面里有一只猫' };
              yield { type: 'usage', usage: { inputTokens: 200, cacheReadTokens: 50, cacheWriteTokens: 0, outputTokens: 20 } };
              yield { type: 'finish', reason: { kind: 'stop' } };
            })();
          },
        };
      }
      if (name === 'attachments') return { async admitPromptContent(c) { return c; } };
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) };
      return null;
    },
  };
  const vision = createLlmVision({
    getCtx: () => ctx, cfgOf: () => ({}),
    onUsage: (o) => calls.push(o),
  });
  const r = await vision({
    prompt: '看看',
    images: [{ data: 'A'.repeat(2000), mediaType: 'image/jpeg' }],
    extId: 'bili',
  });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 1, '有 usage 回报才回调一次');
  assert.deepEqual(calls[0], {
    extId: 'bili', model: 'm',
    usage: { uncached: 200, cacheRead: 50, cacheWrite: 0, output: 20 },
  });
});

test('14) ext-llm 看图：无 usage 回报（含失败 finish）→ onUsage 0 次，不估算', async () => {
  const makeCtx = (failFinish) => ({
    get(name) {
      if (name === 'llm') {
        return {
          stream() {
            return (async function* gen() {
              yield { type: 'text-delta', text: '猫' };
              yield failFinish
                ? { type: 'finish', reason: { kind: 'error', failure: { message: '上游 429' } } }
                : { type: 'finish', reason: { kind: 'stop' } };
            })();
          },
        };
      }
      if (name === 'attachments') return { async admitPromptContent(c) { return c; } };
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) };
      return null;
    },
  });
  for (const failFinish of [false, true]) {
    const calls = [];
    const vision = createLlmVision({ getCtx: () => makeCtx(failFinish), cfgOf: () => ({}), onUsage: (o) => calls.push(o) });
    const r = await vision({
      prompt: '看看',
      images: [{ data: 'A'.repeat(2000), mediaType: 'image/jpeg' }],
      extId: 'bili',
    });
    assert.equal(r.ok, !failFinish);
    assert.equal(calls.length, 0, `无 usage 不得估算（failFinish=${failFinish}）`);
  }
});

test('15) 人格润色：带 usage → onUsage 一次；无 usage → 0 次不估算', async () => {
  const run = async (withUsage) => {
    const calls = [];
    const llm = {
      stream() {
        return (async function* gen() {
          yield { type: 'text-delta', text: '改后的段落。' };
          if (withUsage) yield { type: 'finish', reason: { kind: 'stop' }, usage: { inputTokens: 66, cacheReadTokens: 10, cacheWriteTokens: 0, outputTokens: 12 } };
          else yield { type: 'finish', reason: { kind: 'ok' } };
        })();
      },
    };
    const r = await polishText({
      getLlm: () => llm, sel: { provider: 'p', model: 'm' }, text: '原来的段落。',
      onUsage: (u) => calls.push(u),
    });
    assert.equal(r.ok, true);
    return calls;
  };
  const yes = await run(true);
  assert.deepEqual(yes, [{ uncached: 66, cacheRead: 10, cacheWrite: 0, output: 12 }]);
  assert.deepEqual(await run(false), []);
});

test('16) 模型测速：带 usage → onUsage 一次；无 usage → 0 次不估算', async () => {
  const run = async (withUsage) => {
    const calls = [];
    const llm = {
      stream() {
        return (async function* gen() {
          yield { type: 'text-delta', text: '在呢' };
          if (withUsage) yield { type: 'usage', usage: { inputTokens: 9, cacheReadTokens: 1, cacheWriteTokens: 0, outputTokens: 2 } };
          yield { type: 'finish', reason: { kind: 'stop' } };
        })();
      },
    };
    const r = await pingModel(() => llm, { provider: 'p', model: 'm', onUsage: (u) => calls.push(u) });
    assert.equal(r.text, '在呢');
    return calls;
  };
  assert.deepEqual(await run(true), [{ uncached: 9, cacheRead: 1, cacheWrite: 0, output: 2 }]);
  assert.deepEqual(await run(false), []);
});

test('17) 端到端：ext-llm 回调接 recordOnce，账本 bySource 只出现 ext-llm（不进 chats），无 usage 不生成记录', async () => {
  const { file, u } = fresh();
  const makeCtx = (withUsage) => ({
    get(name) {
      if (name === 'llm') {
        return {
          stream() {
            return (async function* gen() {
              yield { type: 'text-delta', text: '描述' };
              if (withUsage) yield { type: 'usage', usage: { inputTokens: 300, cacheReadTokens: 100, cacheWriteTokens: 5, outputTokens: 40 } };
              yield { type: 'finish', reason: { kind: 'stop' } };
            })();
          },
        };
      }
      if (name === 'attachments') return { async admitPromptContent(c) { return c; } };
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'vision-m' }) };
      return null;
    },
  });
  const vision = createLlmVision({
    getCtx: () => makeCtx(true), cfgOf: () => ({}),
    onUsage: ({ extId, model, usage }) => u.recordOnce({ source: 'ext-llm', extId, model, usage }),
  });
  const ok = await vision({ prompt: '看看', images: [{ data: 'A'.repeat(2000), mediaType: 'image/jpeg' }], extId: 'bili' });
  assert.equal(ok.ok, true);
  const s = u.summary({ days: 1 });
  assert.equal(s.bySource['ext-llm'].uncached, 300);
  assert.equal(s.bySource['ext-llm'].output, 40);
  assert.equal(s.bySource['ext-llm'].turns, 1);
  assert.deepEqual(s.chats, {});
  const day = JSON.parse(fs.readFileSync(dayFileOf(file), 'utf8'));
  assert.equal(day.sourceExts.bili.uncached, 300);
  assert.equal(day.sourceExts['host-gallery'], undefined);

  // 同链路无 usage：再调一次也不得多出记录
  const visionNo = createLlmVision({
    getCtx: () => makeCtx(false), cfgOf: () => ({}),
    onUsage: ({ extId, model, usage }) => u.recordOnce({ source: 'ext-llm', extId, model, usage }),
  });
  const ok2 = await visionNo({ prompt: '看看', images: [{ data: 'A'.repeat(2000), mediaType: 'image/jpeg' }], extId: 'bili' });
  assert.equal(ok2.ok, true);
  assert.equal(u.summary({ days: 1 }).bySource['ext-llm'].turns, 1, '无 usage 的调用不得估算或凭空加一轮');
});
