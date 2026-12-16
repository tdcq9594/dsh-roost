/**
 * 085 · 订阅中心 S4b 批 4a（宿主）：`ext.call.request` 宿主动作白名单 `subscriptions.*`。
 *
 * 覆盖：
 *   · 纯逻辑 `ext-host-actions.ts`：宿主别名判定（T1）、动作白名单（T2）、
 *     pluginId 正则与 `fw:` 归属合成（T3）、body / query 形状（T4 / T5）、
 *     非宿主 / 非对象 payload / 不改入参（T6）；
 *   · 接线切片（T7–T10）：`host.ts` 的 `handleExtCallRequest` 开头有 `isHostExtId`
 *     分支且早于 `extRegistry.read(extId)`；调 `subscriptionApi.hooks[parsed.action]`、
 *     合成 `client: { extId: parsed.ownerExtId }`、list 传 query 其余传 body、
 *     回执映射 `status >= 200 && status < 400 && result?.ok !== false`；
 *     catch / parsed 失败都 `done(false, null, ...)`；脚本 / 扩展分支原样仍在。
 *
 * 接线类用例读 `ts-src/host.ts` 原文，先经 TypeScript `transpileModule` 去注释
 * 再切片（防 JSDoc 示例文字造成假阳性）。
 *
 * 跑法：node --test test/ext-host-actions.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import ts from 'typescript';

import {
  HOST_EXT_IDS,
  HOST_EXT_ACTIONS,
  isHostExtId,
  hostPluginIdOf,
  parseHostExtCall,
} from '../src/ext-host-actions.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

/** 去注释（TS 编译器负责：字符串 / 模板 / 正则里的 `//` 不会被误当注释） */
function codeOf(rel) {
  return ts.transpileModule(readFileSync(join(ROOT, rel), 'utf8'), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      removeComments: true,
    },
  }).outputText;
}

const HOST = codeOf('ts-src/host.ts');

function between(src, a, b, label) {
  const at = src.indexOf(a);
  assert.ok(at >= 0, `${label || ''}找不到起始锚点：${a}`);
  const end = src.indexOf(b, at);
  assert.ok(end > at, `${label || ''}找不到结束锚点：${b}`);
  return src.slice(at, end);
}

const callSeg = () =>
  between(HOST, 'async function handleExtCallRequest(data) {', 'const registrations = createRegistrationRegistry(', 'handleExtCallRequest：');

/** 宿主分支：`if (isHostExtId(extId)) {` 到脚本分支 `if (!extRegistry.read(extId)) {` 之间 */
function hostBranch() {
  const seg = callSeg();
  const start = seg.indexOf('if (isHostExtId(extId)) {');
  assert.ok(start >= 0, 'handleExtCallRequest 里找不到 isHostExtId(extId) 分支');
  const end = seg.indexOf('if (!extRegistry.read(extId)) {', start);
  assert.ok(end > start, '找不到脚本分支锚点');
  return seg.slice(start, end);
}

// ───────────────────────────── 纯逻辑 ─────────────────────────────

test('T1 isHostExtId：dsh / roost / host 及大小写空白容忍 → true', () => {
  for (const v of ['dsh', 'roost', 'host', ' DSH ', 'Host', ' Roost\t']) {
    assert.equal(isHostExtId(v), true, `${JSON.stringify(v)} 应是宿主别名`);
  }
  assert.deepEqual([...HOST_EXT_IDS], ['dsh', 'roost', 'host']);
});

test('T1b isHostExtId：空 / 非字符串 / 其它 extId → false', () => {
  for (const v of ['', '   ', null, undefined, 'media-parser', 'fw:x', 'dsh2', 123, {}, ['dsh']]) {
    assert.equal(isHostExtId(v), false, `${JSON.stringify(v)} 不应是宿主别名`);
  }
});

test('T2 动作白名单：4 个动作全部 ok:true 且 action 原样', () => {
  assert.deepEqual(
    [...HOST_EXT_ACTIONS],
    ['subscriptions.register', 'subscriptions.publish', 'subscriptions.unregister', 'subscriptions.list'],
  );
  for (const action of HOST_EXT_ACTIONS) {
    const r = parseHostExtCall({ extId: 'dsh', action, payload: { pluginId: 'media-parser' } });
    assert.equal(r.ok, true, `${action} 应通过`);
    assert.equal(r.action, action);
    assert.equal(r.pluginId, 'media-parser');
    assert.equal(r.ownerExtId, 'fw:media-parser');
  }
});

test('T2b 动作白名单：白名单外 / 空动作 → unsupported_action，message 带动作且 ≤120 字', () => {
  for (const action of ['subscriptions.delete', 'config.write', '', 'subscriptions.register2', 'foo']) {
    const r = parseHostExtCall({ extId: 'dsh', action, payload: { pluginId: 'media-parser' } });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'unsupported_action');
    assert.ok(r.message.includes(action));
    assert.ok(r.message.length <= 120);
  }
  const long = parseHostExtCall({ extId: 'dsh', action: 'x'.repeat(300), payload: { pluginId: 'media-parser' } });
  assert.equal(long.ok, false);
  assert.equal(long.error, 'unsupported_action');
  assert.ok(long.message.length <= 120, '超长动作名要截断到 120 字内');
});

test('T3 pluginId：合法名通过，ownerExtId 固定为 fw:<pluginId>', () => {
  for (const id of ['media-parser', 'bili', 'douyin', 'x_1', 'A', 'a'.repeat(64)]) {
    assert.equal(hostPluginIdOf({ pluginId: id }), id, `${id} 应合法`);
    const r = parseHostExtCall({ extId: 'dsh', action: 'subscriptions.register', payload: { pluginId: id } });
    assert.equal(r.ok, true, `${id} 应通过`);
    assert.equal(r.pluginId, id);
    assert.equal(r.ownerExtId, `fw:${id}`);
  }
});

test('T3b pluginId：空 / 含冒号空格斜杠中文点 / 超长 / 非字符串 → bad_plugin_id', () => {
  const bad = ['', '   ', 'a b', 'fw:media-parser', 'a:b', 'a/b', '中文', 'a.b', '-bad', '_bad', 'a'.repeat(65), 123, null];
  for (const id of bad) {
    assert.equal(hostPluginIdOf({ pluginId: id }), '', `${JSON.stringify(id)} 不应合法`);
    const r = parseHostExtCall({ extId: 'dsh', action: 'subscriptions.register', payload: { pluginId: id } });
    assert.equal(r.ok, false, `${JSON.stringify(id)} 应被拒`);
    assert.equal(r.error, 'bad_plugin_id');
    assert.ok(typeof r.message === 'string' && r.message.length > 0 && r.message.length <= 120);
  }
  assert.equal(hostPluginIdOf({}), '');
  assert.equal(hostPluginIdOf(null), '');
  assert.equal(hostPluginIdOf([]), '');
});

test('T4 register/publish/unregister：body 原样保留、query 为 undefined', () => {
  for (const action of ['subscriptions.register', 'subscriptions.publish', 'subscriptions.unregister']) {
    const body = { id: 'mp', name: 'x' };
    const r = parseHostExtCall({ extId: 'dsh', action, payload: { pluginId: 'media-parser', body } });
    assert.equal(r.ok, true);
    assert.equal(r.action, action);
    assert.equal(r.pluginId, 'media-parser');
    assert.equal(r.ownerExtId, 'fw:media-parser');
    assert.deepEqual(r.body, { id: 'mp', name: 'x' });
    assert.equal(r.query, undefined);
  }
});

test('T4b register/publish/unregister：body 缺省 OK；body 非 plain object → bad_payload', () => {
  for (const action of ['subscriptions.register', 'subscriptions.publish', 'subscriptions.unregister']) {
    const ok = parseHostExtCall({ extId: 'dsh', action, payload: { pluginId: 'media-parser' } });
    assert.equal(ok.ok, true);
    assert.equal(ok.body, undefined);

    for (const body of [[], 'x', null, 42, true]) {
      const r = parseHostExtCall({ extId: 'dsh', action, payload: { pluginId: 'media-parser', body } });
      assert.equal(r.ok, false, `${action} body=${JSON.stringify(body)} 应拒`);
      assert.equal(r.error, 'bad_payload');
    }
  }
});

test('T5 list：query 保留、body 为 undefined；query 缺省 OK；query 非对象 → bad_payload', () => {
  const r = parseHostExtCall({
    extId: 'dsh',
    action: 'subscriptions.list',
    payload: { pluginId: 'media-parser', query: { source: 'mp' } },
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.query, { source: 'mp' });
  assert.equal(r.body, undefined);
  assert.equal(r.ownerExtId, 'fw:media-parser');

  const noQuery = parseHostExtCall({ extId: 'dsh', action: 'subscriptions.list', payload: { pluginId: 'media-parser' } });
  assert.equal(noQuery.ok, true);
  assert.equal(noQuery.query, undefined);

  for (const query of [[], 'x', null, 7]) {
    const bad = parseHostExtCall({
      extId: 'dsh',
      action: 'subscriptions.list',
      payload: { pluginId: 'media-parser', query },
    });
    assert.equal(bad.ok, false, `query=${JSON.stringify(query)} 应拒`);
    assert.equal(bad.error, 'bad_payload');
  }
});

test('T6 非宿主 extId → not_host；payload 非 plain object → bad_payload；入参不被修改', () => {
  const notHost = parseHostExtCall({ extId: 'media-parser', action: 'subscriptions.list', payload: { pluginId: 'media-parser' } });
  assert.equal(notHost.ok, false);
  assert.equal(notHost.error, 'not_host');
  assert.ok(notHost.message.length <= 120);

  for (const payload of [null, [], 'x', 42, true, undefined]) {
    const r = parseHostExtCall({ extId: 'dsh', action: 'subscriptions.list', payload });
    assert.equal(r.ok, false, `payload=${JSON.stringify(payload)} 应拒`);
    assert.equal(r.error, 'bad_payload');
  }

  // 入参不被修改（深比较）且不抛异常
  const input = {
    extId: ' DSH ',
    action: ' subscriptions.register ',
    payload: { pluginId: 'media-parser', body: { id: 'mp', nested: { a: [1, 2] } } },
  };
  const snapshot = JSON.parse(JSON.stringify(input));
  const r = parseHostExtCall(input);
  assert.equal(r.ok, true);
  assert.deepEqual(input, snapshot);
  assert.equal(r.body, input.payload.body, 'body 应是同一引用（或至少深相等）');

  // 畸形输入不抛
  assert.equal(parseHostExtCall(null).ok, false);
  assert.equal(parseHostExtCall(undefined).ok, false);
  assert.equal(parseHostExtCall({}).error, 'not_host');
});

test('T6b 别名大小写/空白：roost / host 同样可用，extId 与 action 首尾空白被 trim', () => {
  for (const extId of ['roost', 'host', ' DSH ']) {
    const r = parseHostExtCall({ extId, action: ' subscriptions.list ', payload: { pluginId: ' media-parser ' } });
    assert.equal(r.ok, true);
    assert.equal(r.action, 'subscriptions.list');
    assert.equal(r.pluginId, 'media-parser');
    assert.equal(r.ownerExtId, 'fw:media-parser');
  }
});

// ───────────────────────────── 接线切片 ─────────────────────────────

test('T7 handleExtCallRequest 开头有 isHostExtId 分支，且早于 extRegistry.read(extId)', () => {
  const seg = callSeg();
  const hostAt = seg.indexOf('if (isHostExtId(extId))');
  const extAt = seg.indexOf('if (!extRegistry.read(extId))');
  const scriptAt = seg.indexOf('const s = scriptOf(extId)');
  const listAt = seg.indexOf('const one = extRegistry.list().find');
  assert.ok(hostAt >= 0, '缺 isHostExtId(extId) 分支');
  assert.ok(extAt > hostAt, '宿主分支必须在 extRegistry.read(extId) 之前');
  assert.ok(scriptAt > hostAt, '宿主分支必须在脚本查找之前');
  assert.ok(listAt > hostAt, '宿主分支必须在扩展查找之前');

  const branch = hostBranch();
  assert.ok(branch.includes('parseHostExtCall({ extId, action, payload: data?.payload })'), '分支要调 parseHostExtCall');
  assert.ok(branch.includes('isHostExtId'), '分支要判 isHostExtId');
  // import 区确实引入两个函数
  assert.ok(/import\s*\{[^}]*isHostExtId[^}]*parseHostExtCall[^}]*\}\s*from\s*['"]\.\/ext-host-actions\.js['"]/.test(HOST)
    || /import\s*\{[^}]*parseHostExtCall[^}]*isHostExtId[^}]*\}\s*from\s*['"]\.\/ext-host-actions\.js['"]/.test(HOST),
  'host.ts 要从 ./ext-host-actions.js 引入 isHostExtId / parseHostExtCall');
});

test('T8 分支调 subscriptionApi.hooks[parsed.action]，合成 client.extId=ownerExtId，list 传 query 其余传 body，映射 done(ok, result, ...)', () => {
  const b = hostBranch();
  assert.ok(b.includes('subscriptionApi.hooks'), '要取 subscriptionApi.hooks');
  assert.ok(/subscriptionApi\.hooks\?\.\[parsed\.action\]/.test(b), '要按 parsed.action 取 hook');
  assert.ok(/typeof hookFn !== 'function'/.test(b), 'hook 不存在要回执失败');
  assert.ok(b.includes('client: { extId: parsed.ownerExtId }'), '要用 fw:<pluginId> 合成 client.extId');
  assert.ok(/parsed\.action === 'subscriptions\.list'/.test(b), 'list 单独判');
  assert.ok(/arg\.query = parsed\.query \?\? \{\}/.test(b), 'list 传 query');
  assert.ok(/arg\.body = parsed\.body \?\? \{\}/.test(b), '其余传 body');
  assert.ok(b.includes('status >= 200 && status < 400 && result?.ok !== false'), '成功判据：2xx/3xx 且 body.ok !== false');
  assert.ok(/return void await done\(ok, result, /.test(b), '要把 hook 返回映射为 done(ok, result, ...)');
});

test('T9 parsed.ok=false 与 catch 都走 done(false, null, ...)', () => {
  const b = hostBranch();
  assert.ok(/if \(!parsed\.ok\)\s*return void await done\(false, null, parsed\.message\);/.test(b), '解析失败回执 parsed.message');
  const catchAt = b.indexOf('catch (e) {');
  assert.ok(catchAt > 0, '分支要有 catch');
  const catchSeg = b.slice(catchAt);
  assert.ok(/return void await done\(false, null, e\?\.message \?\? e\);/.test(catchSeg), 'catch 要回执 done(false, null, ...)');
});

test('T10 脚本 / 扩展 / 进程内分支原样仍在（关键字数量不变）', () => {
  const seg = callSeg();
  const count = (re) => (seg.match(re) || []).length;
  assert.equal(count(/runInProcessAction\(/g), 2, 'runInProcessAction 两处（脚本 + 进程内）');
  assert.equal(count(/scriptActionOf\(/g), 1, 'scriptActionOf 门保留');
  assert.equal(count(/scriptOf\(extId\)/g), 1, 'scriptOf 保留');
  assert.ok(seg.includes('没有装扩展 ${extId}'), '「没有装扩展」保留');
  assert.equal(count(/extRegistry\.list\(\)\.find/g), 1, '扩展查找保留');
  assert.ok(seg.includes('不支持进程内调用'), 'inprocess 判定保留');
  assert.ok(seg.includes('没有声明动作'), '动作白名单判定保留');
  assert.ok(seg.includes("await roost.rpc('ext.call.reply'"), 'done 定义保留');
  assert.equal(count(/ext\.call\.reply/g), 1, 'done 仍只有一处回执');
});
