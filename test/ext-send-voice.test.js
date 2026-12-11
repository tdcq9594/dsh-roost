/**
 * S01：`/v1/send` 的 `voice` 字段（扩展主动发语音条）。
 *
 * 这批用例先于实现写好：在基线 worktree（e881dc2，只有本文件）里实跑，
 * 前 7 条必须红、第 8 条（回归锁）必须绿；实现落地后 8 条全绿。
 *
 * 第 8 条的写法是特意设计的：`voice === null` 不能直接断言（改前没有这个键，
 * 直接断言会是 undefined → 红，不是回归锁）。用
 *   Object.hasOwn(body,'voice') ? body.voice : null
 * 让「改前无键」与「改后有键且为 null」都得到 null（绿），
 * 而把 out.voice 缺省成 undefined 会得到 undefined（红），证明断言有鉴别力。
 *
 * 跑法：node --test test/ext-send-voice.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createExtApiHooks } from '../src/ext-api-hooks.js';

/** 一套可控假依赖；sendVoice / send 的每次调用都记进 calls 里。 */
function rig(over = {}) {
  const calls = { send: [], sendVoice: [], outActions: [], hasAuthz: [] };
  const hooks = createExtApiHooks({
    cfgOf: () => ({ speakUp: { enabled: true, chatId: 'u1' } }),
    moodOf: () => ({ valence: 0, energy: 0.5 }),
    moodTextOf: () => '平静',
    memoryOf: () => ({
      listRanked: () => ({ global: [], chat: [] }),
      add: () => true,
      hasAuthz: (chatId, scope) => { calls.hasAuthz.push([chatId, scope]); return over.authz === true; },
    }),
    journalOf: () => ({ recent: () => [] }),
    aliasesOf: () => [],
    channelOf: () => ({
      get: () => ({
        send: async (p) => { calls.send.push(p); return { ok: true, id: 'm1' }; },
        sendVoice: async (p) => { calls.sendVoice.push(p); return over.sendVoiceResult ?? { ok: true, id: 'v1' }; },
      }),
    }),
    outActionsOf: () => (async (a) => { calls.outActions.push(a); return { ok: true }; }),
    dataDirOf: () => over.dataDir ?? '',
    agentFor: async () => ({ agent: {} }),
    mount: () => {},
    onInbound: () => {},
    lastBucketOf: () => '',
    setupOf: () => ({ roostOwner: () => 'u1', ownersConfigured: true }),
  });
  return { hooks, calls };
}

/** 建一个 <dataDir>/extension-data/singer/ 目录，放一个合法 silk 与一个 exe；另建一个数据目录外的 outside/。 */
function voiceDir() {
  const dir = mkdtempSync(join(tmpdir(), 'roost-s01-voice-'));
  const data = join(dir, 'extension-data', 'singer');
  mkdirSync(data, { recursive: true });
  const silk = join(data, 'song.silk');
  writeFileSync(silk, 'SILK');
  writeFileSync(join(data, 'run.exe'), 'MZ');
  const outside = join(dir, 'outside');
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'secret.silk'), 'X');
  return { dir, data, silk, outside };
}

const cleanup = (dir) => {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* 系统回收 */ }
};

// ---------------------------------------------------------------- voice

test('S01-1 合法 .silk：out.voice.ok=true，sendVoice 收到该绝对路径', async (t) => {
  const { dir, silk } = voiceDir();
  t.after(() => cleanup(dir));
  const { hooks, calls } = rig({ dataDir: dir });
  const r = await hooks.send({ body: { target: 'u1', voice: silk }, client: { extId: 'singer' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.voice?.ok, true);
  assert.equal(calls.sendVoice.length, 1, '只发一条语音');
  assert.equal(calls.sendVoice[0].path, silk, '语音要把校验后的路径原样交给 sendVoice');
  assert.equal(calls.sendVoice[0].scene, 'c2c');
  assert.equal(calls.sendVoice[0].target, 'u1');
  assert.equal('requestId' in calls.sendVoice[0], false, 'sendVoice 没有 requestId 参数，不许照 send 抄');
  assert.equal('hasGroupAuthz' in calls.sendVoice[0], false, 'sendVoice 没有 hasGroupAuthz 参数');
});

test('S01-2 voice + text 同发：文本一条、语音一条', async (t) => {
  const { dir, silk } = voiceDir();
  t.after(() => cleanup(dir));
  const { hooks, calls } = rig({ dataDir: dir });
  const r = await hooks.send({ body: { target: 'u1', text: ' 听这首 ', voice: silk }, client: { extId: 'singer' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.text?.ok, true);
  assert.equal(r.body.voice?.ok, true);
  assert.equal(calls.send.length, 1, '文本一条');
  assert.equal(calls.sendVoice.length, 1, '语音一条');
});

test('S01-3 voice 路径越界（目录外 / ../ 逃逸 / 软链逃逸）：400，sendVoice 未被调用', async (t) => {
  const { dir, data, outside } = voiceDir();
  t.after(() => cleanup(dir));
  // 兄弟目录：前缀相同但不在 singer 的数据目录下
  const evil = join(dir, 'extension-data', 'singer-evil');
  mkdirSync(evil, { recursive: true });
  writeFileSync(join(evil, 'bad.silk'), 'X');

  const bads = [join(evil, 'bad.silk'), '../singer-evil/bad.silk'];
  // 软链逃逸：在 singer 数据目录里建一个指向「目录外」的 junction（Windows 免管理员）
  const link = join(data, 'escape');
  try {
    symlinkSync(outside, link, 'junction');
    bads.push(join(link, 'secret.silk'));
  } catch { /* 平台不给建软链就只跑前两条，路径越界已被覆盖 */ }

  for (const bad of bads) {
    const { hooks, calls } = rig({ dataDir: dir });
    // 带 text：改前会按 text 成功发送（200），断言 400 必红；改后因 voice 越界拒绝
    const r = await hooks.send({ body: { target: 'u1', text: 'hi', voice: bad }, client: { extId: 'singer' } });
    assert.equal(r.status, 400, `${bad} 应被拒，实际 ${r.status}：${JSON.stringify(r.body)}`);
    assert.equal(calls.sendVoice.length, 0, `${bad} 不该发出去`);
  }
});

test('S01-4 voice 文件不存在 / 是目录：400，sendVoice 未被调用', async (t) => {
  const { dir, data } = voiceDir();
  t.after(() => cleanup(dir));
  for (const bad of [join(data, 'nope.silk'), data]) {
    const { hooks, calls } = rig({ dataDir: dir });
    const r = await hooks.send({ body: { target: 'u1', text: 'hi', voice: bad }, client: { extId: 'singer' } });
    assert.equal(r.status, 400, `${bad} 应被拒，实际 ${r.status}`);
    assert.equal(calls.sendVoice.length, 0);
  }
});

test('S01-5 voice 扩展名在 DENY_EXT（.exe）：400，sendVoice 未被调用', async (t) => {
  const { dir, data } = voiceDir();
  t.after(() => cleanup(dir));
  const { hooks, calls } = rig({ dataDir: dir });
  const r = await hooks.send({ body: { target: 'u1', text: 'hi', voice: join(data, 'run.exe') }, client: { extId: 'singer' } });
  assert.equal(r.status, 400);
  assert.match(r.body.message ?? '', /可执行文件/);
  assert.equal(calls.sendVoice.length, 0);
});

test('S01-6 没绑 extId 的令牌带 voice：403（与 files 同口径）', async (t) => {
  const { dir, silk } = voiceDir();
  t.after(() => cleanup(dir));
  const { hooks, calls } = rig({ dataDir: dir });
  // 带 text：改前会按 text 成功（200），断言 403 必红
  const r = await hooks.send({ body: { target: 'u1', text: 'hi', voice: silk }, client: {} });
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.equal(calls.sendVoice.length, 0);
});

test('S01-7 群聊无 group_push 授权带 voice：403（沿用现有判定）', async (t) => {
  const { dir, silk } = voiceDir();
  t.after(() => cleanup(dir));
  const { hooks, calls } = rig({ dataDir: dir, authz: false });
  // 只带 voice：改前在「至少给一个」处就 400（红），改后走到群授权判定 403
  const r = await hooks.send({ body: { scene: 'group', target: 'g1', voice: silk }, client: { extId: 'singer' } });
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.match(r.body.message ?? '', /group_push/);
  assert.equal(calls.sendVoice.length, 0);
});

// ---------------------------------------------------------------- 回归锁

test('S01-8 回归锁：无 voice 的旧请求，voice 为 null，其余字段与改前一致', async (t) => {
  const { dir } = voiceDir();
  t.after(() => cleanup(dir));
  const { hooks, calls } = rig({ dataDir: dir });
  const r = await hooks.send({ body: { target: 'u1', text: '  你好  ' }, client: {} });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.scene, 'c2c');
  assert.equal(r.body.target, 'u1');
  assert.deepEqual(r.body.text, { ok: true, id: 'm1', message: '' });
  assert.deepEqual(r.body.files, []);
  assert.equal(r.body.card, null);
  assert.equal(calls.send.length, 1);
  // 核心鉴别力：改前无 voice 键 → 取 null（绿）；改后 voice:null（绿）；
  // 若把 out.voice 缺省成 undefined → 键存在但值 undefined → 红。
  assert.equal(Object.hasOwn(r.body, 'voice') ? r.body.voice : null, null,
    `无 voice 请求不该带出语音结果，实际 ${JSON.stringify(r.body.voice)}`);
});
