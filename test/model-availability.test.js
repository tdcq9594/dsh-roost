// 070 · U03 无可用模型时暂停调用 —— model-availability 纯逻辑 + host 接线切片。
//
// 纯逻辑全部注入假 llm / 假时钟（不依赖真实 5 分钟等待、不落盘）：
//   T1–T3  无 provider / 列表空 / 某 provider 无模型 / 列表抛错 / 有模型
//   T4     catalog 30s 缓存、并发去重、过期重拉、reset 重拉
//   T5     listModels 超时归 failed
//   T6–T7  凭据失败识别（code / message 两种形态）与 5 分钟冷却
//   T8     requireModel 抛 ModelUnavailable（code === MODEL_UNAVAILABLE）
//   T9     无 discovery 能力时退化不误拦，只保留凭据 block
//   T10    modelFailure 翻译与透传
//   T11    源码切片：agentFor 的 requireModel 在 controller().create 之前、
//          /status 的 modelIssue、applyDefaultModel / reviewTurn 的 modelFailure、
//          setModelFor / applyDefaultModel / /status 的 reset（含反向对照）

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createModelAvailability,
  ModelUnavailable,
  MODEL_MESSAGES,
  MODEL_UNAVAILABLE,
} from '../src/model-availability.js';

const SEL = { provider: 'p', model: 'm' };

function fakeLlm({ providers = ['p'], models = { p: [{ id: 'm' }] }, calls = null } = {}) {
  const c = calls || { listProviders: 0, listModels: [] };
  return {
    calls: c,
    listProviders() {
      c.listProviders += 1;
      return providers;
    },
    async listModels(provider) {
      c.listModels.push(provider);
      const v = models[provider];
      if (typeof v === 'function') return v(provider);
      if (v instanceof Error) throw v;
      return v ?? [];
    },
  };
}

/* ================================================================== */
/* T1 无 provider / listProviders 空 → 暂无可用模型                     */
/* ================================================================== */

test('T1 无 provider / listProviders 返回空 → modelIssue 给「暂无可用模型」', async () => {
  const a = createModelAvailability({ llm: fakeLlm({ providers: [] }), now: () => 1000 });
  assert.equal(await a.modelIssue(SEL), MODEL_MESSAGES.noModel);
  assert.equal(await a.modelIssue(null), MODEL_MESSAGES.noModel, 'catalog.error 优先于「sel 无 provider」');

  /** 有模型时 sel 无 provider 才返回空串 */
  const b = createModelAvailability({ llm: fakeLlm(), now: () => 1000 });
  assert.equal(await b.modelIssue({}), '');
});

/* ================================================================== */
/* T2 某 provider listModels 为空 / 抛错 / 有模型                       */
/* ================================================================== */

test('T2 provider 无模型 → 服务暂不可用；listModels 抛错 → 无法读取列表；有模型 → 空串', async () => {
  /** 另一个 provider 有模型（rows 非空），本 provider 为空 → 只对本 provider 报暂不可用 */
  const empty = createModelAvailability({
    llm: fakeLlm({ providers: ['p', 'q'], models: { p: [], q: [{ id: 'ok' }] } }),
    now: () => 1000,
  });
  assert.equal(await empty.modelIssue(SEL), MODEL_MESSAGES.unavailable);

  /** 整份列表一行都没有、也没失败 → 暂无可用模型 */
  const onlyEmpty = createModelAvailability({
    llm: fakeLlm({ providers: ['p'], models: { p: [] } }),
    now: () => 1000,
  });
  assert.equal(await onlyEmpty.modelIssue(SEL), MODEL_MESSAGES.noModel);

  /** 另一个 provider 有模型，本 provider 抛错 → 只对本 provider 报无法读取列表 */
  const bad = createModelAvailability({
    llm: fakeLlm({ providers: ['p', 'q'], models: { p: new Error('boom'), q: [{ id: 'ok' }] } }),
    now: () => 1000,
  });
  assert.equal(await bad.modelIssue(SEL), MODEL_MESSAGES.listUnavailable);

  const ok = createModelAvailability({ llm: fakeLlm(), now: () => 1000 });
  assert.equal(await ok.modelIssue(SEL), '');
});

/* ================================================================== */
/* T3 多 provider：一个空一个失败，rows 为空 → 无法读取列表              */
/* ================================================================== */

test('T3 多个 provider 全部无行：有失败 → 无法读取列表；否则 → 暂无可用模型', async () => {
  const calls = { listProviders: 0, listModels: [] };
  const mixed = createModelAvailability({
    llm: fakeLlm({ providers: ['a', 'b'], models: { a: [], b: new Error('nope') }, calls }),
    now: () => 1000,
  });
  assert.equal(await mixed.modelIssue({ provider: 'a', model: 'x' }), MODEL_MESSAGES.listUnavailable);
  assert.deepEqual(calls.listModels.sort(), ['a', 'b']);

  const onlyEmpty = createModelAvailability({
    llm: fakeLlm({ providers: ['a', 'b'], models: { a: [], b: [] } }),
    now: () => 1000,
  });
  assert.equal(await onlyEmpty.modelIssue({ provider: 'a', model: 'x' }), MODEL_MESSAGES.noModel);
});

/* ================================================================== */
/* T4 catalog 30s 缓存 / 并发去重 / 过期重拉 / reset 重拉               */
/* ================================================================== */

test('T4 catalog 30s 内不重复 discovery；并发只探一次；过期与 reset 后重拉', async () => {
  let clock = 1_700_000_000_000;
  const calls = { listProviders: 0, listModels: [] };
  const llm = fakeLlm({ calls });
  const a = createModelAvailability({ llm, now: () => clock });

  assert.equal(await a.modelIssue(SEL), '');
  assert.equal(calls.listProviders, 1);
  assert.deepEqual(calls.listModels, ['p']);

  clock += 29_999;
  assert.equal(await a.modelIssue(SEL), '');
  assert.equal(calls.listProviders, 1, '30s 内必须命中缓存');

  clock += 2;
  assert.equal(await a.modelIssue(SEL), '');
  assert.equal(calls.listProviders, 2, '过期后必须重拉');

  a.reset();
  assert.equal(await a.modelIssue(SEL), '');
  assert.equal(calls.listProviders, 3, 'reset 后必须重新探测');

  /** 并发去重：三个同时发起，只允许一次 discovery */
  const calls2 = { listProviders: 0, listModels: [] };
  const slowLlm = {
    calls: calls2,
    listProviders: async () => {
      calls2.listProviders += 1;
      await new Promise((r) => setTimeout(r, 20));
      return ['p'];
    },
    async listModels(provider) {
      calls2.listModels.push(provider);
      await new Promise((r) => setTimeout(r, 10));
      return [{ id: 'm' }];
    },
  };
  const b = createModelAvailability({ llm: slowLlm, now: () => clock });
  const got = await Promise.all([b.modelIssue(SEL), b.modelIssue(SEL), b.modelIssue(SEL)]);
  assert.deepEqual(got, ['', '', '']);
  assert.equal(calls2.listProviders, 1, '并发探测必须去重');
  assert.deepEqual(calls2.listModels, ['p']);
});

/* ================================================================== */
/* T5 listModels 超时 → failed → 无法读取列表                          */
/* ================================================================== */

test('T5 listModels 超时（可注入 listTimeoutMs）归 failed → 无法读取列表', async () => {
  const never = new Promise(() => {});
  const llm = fakeLlm({ providers: ['p'], models: { p: () => never } });
  const a = createModelAvailability({ llm, now: () => 1000, listTimeoutMs: 25 });
  const started = Date.now();
  assert.equal(await a.modelIssue(SEL), MODEL_MESSAGES.listUnavailable);
  assert.ok(Date.now() - started < 1000, '超时探针应很快收敛，不能等默认 8s');
});

/* ================================================================== */
/* T6 凭据失败识别 + 5 分钟冷却 + 恢复                                  */
/* ================================================================== */

test('T6 credentialFailure 认 code 与 message 两种形态并 block 5 分钟，5 分钟后恢复', async () => {
  let clock = 1_700_000_000_000;
  const a = createModelAvailability({ llm: fakeLlm(), now: () => clock });

  assert.equal(a.credentialFailure('p', Object.assign(new Error('x'), { code: 'MISSING_CREDENTIAL' })), true);
  assert.equal(await a.modelIssue(SEL), MODEL_MESSAGES.noCredentials);
  clock += 5 * 60_000 - 1;
  assert.equal(await a.modelIssue(SEL), MODEL_MESSAGES.noCredentials, '差 1ms 仍在冷却');
  clock += 1;
  assert.equal(await a.modelIssue(SEL), '', '满 5 分钟后恢复');

  assert.equal(a.credentialFailure('p', Object.assign(new Error('y'), { code: 'INVALID_CREDENTIAL' })), true);
  assert.equal(await a.modelIssue(SEL), MODEL_MESSAGES.noCredentials);
  a.reset();
  assert.equal(await a.modelIssue(SEL), '', 'reset 清掉冷却');

  assert.equal(a.credentialFailure('p', new Error('No API key for provider route: deepseek')), true);
  assert.equal(await a.modelIssue(SEL), MODEL_MESSAGES.noCredentials);

  /** 非凭据错误不 block，返回 false */
  a.reset();
  assert.equal(a.credentialFailure('p', Object.assign(new Error('rate limited'), { code: 'RATE_LIMIT' })), false);
  assert.equal(a.credentialFailure('p', new Error('timeout')), false);
  assert.equal(await a.modelIssue(SEL), '');
});

/* ================================================================== */
/* T7 requireModel 抛 ModelUnavailable                                  */
/* ================================================================== */

test('T7 requireModel 不可用时抛 ModelUnavailable（code=MODEL_UNAVAILABLE），可用时通过', async () => {
  const bad = createModelAvailability({ llm: fakeLlm({ providers: [] }), now: () => 1000 });
  await assert.rejects(
    () => bad.requireModel(SEL),
    (e) => {
      assert.ok(e instanceof ModelUnavailable);
      assert.equal(e.code, 'MODEL_UNAVAILABLE');
      assert.equal(e.code, MODEL_UNAVAILABLE);
      assert.equal(e.message, MODEL_MESSAGES.noModel);
      return true;
    },
  );

  const good = createModelAvailability({ llm: fakeLlm(), now: () => 1000 });
  assert.equal(await good.requireModel(SEL), SEL, '可用时原样返回 sel');
});

/* ================================================================== */
/* T8 无 discovery 能力时退化不误拦                                     */
/* ================================================================== */

test('T8 无 listProviders/listModels 时不因「列不出」拦人，只保留凭据 block', async () => {
  let clock = 1_700_000_000_000;
  const noDiscovery = { stream: () => {}, resolveModelInfo: async () => ({}) };
  const a = createModelAvailability({ llm: noDiscovery, now: () => clock });
  assert.equal(await a.modelIssue(SEL), '', '缺 discovery 能力不能误拦正常用户');
  assert.equal(await a.requireModel(SEL), SEL);

  assert.equal(a.credentialFailure('p', Object.assign(new Error('x'), { code: 'MISSING_CREDENTIAL' })), true);
  assert.equal(await a.modelIssue(SEL), MODEL_MESSAGES.noCredentials, '凭据 block 仍生效');
  clock += 5 * 60_000;
  assert.equal(await a.modelIssue(SEL), '');

  const noLlm = createModelAvailability({ getLlm: () => null, now: () => clock });
  assert.equal(await noLlm.modelIssue(SEL), '');
  assert.equal(await noLlm.modelIssue(null), '');
});

/* ================================================================== */
/* T9 modelFailure 翻译与透传                                           */
/* ================================================================== */

test('T9 modelFailure 把凭据错误转成 ModelUnavailable，其余错误原样返回', () => {
  const a = createModelAvailability({ llm: fakeLlm(), now: () => 1000 });
  const cred = Object.assign(new Error('no key'), { code: 'MISSING_CREDENTIAL' });
  const mapped = a.modelFailure('p', cred);
  assert.ok(mapped instanceof ModelUnavailable);
  assert.equal(mapped.code, MODEL_UNAVAILABLE);
  assert.equal(mapped.message, MODEL_MESSAGES.noCredentials);

  const other = new Error('502 bad gateway');
  assert.equal(a.modelFailure('p', other), other, '非凭据错误必须原样返回（同一引用）');
});

/* ================================================================== */
/* T10 状态按实例隔离（无全局单例）                                     */
/* ================================================================== */

test('T10 状态按实例隔离：一个实例的 blocked 不影响另一个', async () => {
  const a = createModelAvailability({ llm: fakeLlm(), now: () => 1000 });
  const b = createModelAvailability({ llm: fakeLlm(), now: () => 1000 });
  a.credentialFailure('p', Object.assign(new Error('x'), { code: 'MISSING_CREDENTIAL' }));
  assert.equal(await a.modelIssue(SEL), MODEL_MESSAGES.noCredentials);
  assert.equal(await b.modelIssue(SEL), '', '另一个实例不受影响');
});

/* ================================================================== */
/* T11 源码切片（剥注释 + 反向对照）                                    */
/* ================================================================== */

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

function sliceBetween(src, start, end) {
  const a = src.indexOf(start);
  assert.ok(a >= 0, `切片起点不存在：${start}`);
  const b = src.indexOf(end, a + start.length);
  assert.ok(b > a, `切片终点不存在：${end}`);
  return src.slice(a, b);
}

/** 反向对照用：agentFor 的 requireModel 必须早于 controller().create */
function requireBeforeCreate(segment) {
  const a = segment.indexOf('requireModel(');
  const b = segment.indexOf('controller().create(');
  return a >= 0 && b >= 0 && a < b;
}

test('T11 源码切片：agentFor requireModel 在 controller().create 之前；/status modelIssue；modelFailure 与 reset 接线', () => {
  const raw = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const src = stripComments(raw);

  const agentFor = sliceBetween(src, 'async function agentFor(rawChat)', 'async function systemTurn(');
  assert.ok(requireBeforeCreate(agentFor), 'agentFor 段必须调用 requireModel 且在 controller().create 之前');
  assert.ok(agentFor.indexOf('requireModel(') < agentFor.indexOf('sessions.get('), 'requireModel 必须在 sessions.get 之前');
  assert.match(agentFor, /modelStateOf\(chat\.chatId,\s*chat\.kind\)\.effective/);
  /** 反向对照：把顺序颠倒的假片段喂给同一判据必须判 false（证明判据不是恒真） */
  assert.equal(
    requireBeforeCreate("const r = await controller().create({}); await modelAvailability.requireModel(sel);"),
    false,
    '反向对照：requireModel 在 create 之后必须被判 false',
  );

  const applyDefault = sliceBetween(src, 'async function applyDefaultModel(', 'async function agentFor(');
  assert.match(applyDefault, /modelAvailability\.modelFailure\(selProvider,\s*e\)/, 'applyDefaultModel catch 必须调 modelFailure');
  assert.match(applyDefault, /modelAvailability\.reset\(\)/, 'applyDefaultModel 成功后必须 reset');

  const setModel = sliceBetween(src, 'function setModelFor(arg: any = {})', 'async function applyDefaultModel(');
  const resetCount = (setModel.match(/modelAvailability\.reset\(\)/g) || []).length;
  assert.ok(resetCount >= 4, `setModelFor 四个写入分支都要 reset（实际 ${resetCount}）`);

  const review = sliceBetween(src, 'async function reviewTurn(', 'const reviewLog = createReviewLog(');
  assert.match(review, /modelAvailability\.modelFailure\(reviewProvider,\s*e\)/, 'reviewTurn 模型错误路径必须调 modelFailure');

  const status = sliceBetween(src, "route('/status'", "route('/scripts/retry'");
  assert.match(status, /modelIssue/, '/status 响应必须带 modelIssue');
  assert.match(status, /modelAvailability\.reset\(\)/, '/status?refresh=1 必须 reset');
  assert.match(status, /searchParams\.get\('refresh'\)/, '/status 必须识别 refresh 查询参数');

  /** 反向对照：不含 reset 的假片段判 false */
  const fakeSetModel = 'function setModelFor(arg) { cfg = saveConfig(cur); return { ok: true }; }';
  assert.equal(/modelAvailability\.reset\(\)/.test(fakeSetModel), false, '反向对照：没写 reset 的片段不能通过');
});
