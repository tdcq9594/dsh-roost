/**
 * 214 · U66 P2-B 最小 mock-DSH harness 测试（≥8 条）
 *
 * 覆盖任务书 ①–⑩：最小链路端到端、试运行/总开关、哨兵隔离、零外呼、
 * 异常/超时、清理、pack 不进包、静态契约、假框架 RPC/outbox、文档与 CLI 标注。
 * 全部只走临时目录与 127.0.0.1 假框架，不连真模型/真 QQ/真 Roost。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { spawnSync } from 'node:child_process';

import {
  runSandboxDsh,
  SANDBOX_BANNER,
  SANDBOX_SENTINEL_NAME,
  SANDBOX_SENTINEL_TEXT,
  SANDBOX_BOT_ID,
  SANDBOX_OWNER_ID,
} from '../scripts/sandbox-dsh.mjs';
import { SANDBOX_RPC_METHODS } from '../scripts/sandbox-dsh/fake-framework.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SCRIPTS = [
  join(ROOT, 'scripts', 'sandbox-dsh.mjs'),
  join(ROOT, 'scripts', 'sandbox-dsh', 'fake-dsh.mjs'),
  join(ROOT, 'scripts', 'sandbox-dsh', 'fake-framework.mjs'),
];

function tmpDir(prefix = 'roost-mock-dsh-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function rmDir(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
}

function activeTimeouts() {
  try {
    return process._getActiveHandles().filter((h) => h?.constructor?.name === 'Timeout').length;
  } catch {
    return 0;
  }
}

function canConnect(port, timeoutMs = 400) {
  return new Promise((resolveOpen) => {
    const sock = net.connect({ host: '127.0.0.1', port: Number(port) });
    const done = (v) => {
      try { sock.destroy(); } catch {}
      resolveOpen(v);
    };
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    sock.setTimeout(timeoutMs, () => done(false));
  });
}

/* ------------------------------------------------------------------ */
/* ① 最小链路端到端                                                      */
/* ------------------------------------------------------------------ */

test('① 最小链路端到端：SSE 私聊入站 → 假 agent 脚本回复 → 假框架 outbox 收到 msg.send；292 路由；带醒目标注', async () => {
  const reply = '沙盒端到端回复：好的，收到。';
  const r = await runSandboxDsh({ text: '你好，这是端到端测试。', reply });
  assert.equal(r.error, null);
  assert.ok(r.banner.includes('假模型') && r.banner.includes('假框架'), 'banner 必须醒目标注假模型/假框架');
  assert.ok(r.banner.includes('不验真模型与真机面板'));
  assert.equal(r.routes.length, 292, '真实 apply 注册 292 条路由（295 删 3 条 /review/* 路由）');
  assert.ok(r.routes.some((p) => p === '/roost/api/status'));
  assert.equal(r.outbox.length, 1, '恰好一条真实出站 msg.send');
  const sent = r.outbox[0];
  assert.equal(sent.kind, 'c2c');
  assert.equal(sent.chatId, SANDBOX_OWNER_ID);
  assert.equal(sent.content, reply, 'outbox 内容来自脚本化假模型回复');
  assert.equal(sent.params?.requestId, 'sandbox-evt-1:main', '出站请求带幂等键（eventId:main）');
  assert.equal(sent.params?.msgId, 'sandbox-msg-1', '被动回复带 msgId');
  assert.ok(r.followups.length >= 1, '假 agent 被真实 turns.run 调用');
  assert.equal(r.replies[0].text, reply);
  assert.ok(r.rpcMethods.includes('system.capabilities'));
  assert.ok(r.rpcMethods.includes('roles.resolve'));
  assert.ok(r.rpcMethods.includes('msg.send'));
  assert.deepEqual(r.unhandledRpc, [], '最小链路不应触达未列出的 RPC');
  assert.equal(r.frames.length, 1);
  assert.equal(r.frames[0].event, 'message');
  assert.equal(r.cleanup.tempRootRemoved, true);
});

/* ------------------------------------------------------------------ */
/* ② 试运行 / 总开关关                                                  */
/* ------------------------------------------------------------------ */

test('② 试运行（dryRun）与总开关关（enabled=false）：模型可照跑但 outbox 零外发', async () => {
  const dry = await runSandboxDsh({
    configOverrides: { dryRun: true },
    expectReply: false,
  });
  assert.equal(dry.outbox.length, 0, '试运行不得落 msg.send');
  assert.ok(dry.followups.length >= 1, '试运行照常跑模型（假 agent 被调用）');
  assert.equal(dry.cleanup.tempRootRemoved, true);

  const off = await runSandboxDsh({
    configOverrides: { enabled: false },
    expectReply: false,
  });
  assert.equal(off.outbox.length, 0, '总开关关不得外发');
  assert.equal(off.followups.length, 0, '总开关关不进入模型轮');
  assert.equal(off.cleanup.tempRootRemoved, true);
});

/* ------------------------------------------------------------------ */
/* ③ 哨兵隔离                                                           */
/* ------------------------------------------------------------------ */

test('③ 哨兵隔离：临时 HOME 默认目录哨兵零变化、环境变量还原；缺哨兵/哨兵不符拒绝启动且不动目录', async () => {
  // 3a 复用带哨兵的临时根：在 fake HOME 默认数据目录放哨兵文件，跑完断言零变化
  const root = tmpDir();
  writeFileSync(join(root, SANDBOX_SENTINEL_NAME), SANDBOX_SENTINEL_TEXT, 'utf8');
  const defaultData = join(root, 'home', '.dsh', 'dsh-roost');
  mkdirSync(defaultData, { recursive: true });
  const guardFile = join(defaultData, 'guard.txt');
  writeFileSync(guardFile, 'KEEP-UNCHANGED', 'utf8');
  const envBefore = {
    DSH_ROOST_DATA: process.env.DSH_ROOST_DATA,
    DSH_ROOST_BOT: process.env.DSH_ROOST_BOT,
    DSH_ROOST_SKIP_MIGRATE: process.env.DSH_ROOST_SKIP_MIGRATE,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
  };
  try {
    const r = await runSandboxDsh({ tempRoot: root, guardPaths: [guardFile] });
    assert.equal(r.outbox.length, 1);
    const g = r.cleanup.guardPaths?.[0];
    assert.ok(g, '应返回 guardPaths 报告');
    assert.equal(g.unchanged, true, '假 HOME 的默认数据目录哨兵零变化');
    assert.equal(g.before.hash, g.after.hash);
    assert.equal(g.after.exists, true);
    assert.equal(r.cleanup.tempRootRemoved, true, '临时根（含假 HOME）已删');
    assert.equal(existsSync(root), false);
    assert.equal(process.env.DSH_ROOST_DATA, envBefore.DSH_ROOST_DATA);
    assert.equal(process.env.DSH_ROOST_BOT, envBefore.DSH_ROOST_BOT);
    assert.equal(process.env.DSH_ROOST_SKIP_MIGRATE, envBefore.DSH_ROOST_SKIP_MIGRATE);
    assert.equal(process.env.HOME, envBefore.HOME);
    assert.equal(process.env.USERPROFILE, envBefore.USERPROFILE);
  } finally { rmDir(root); }

  // 3b 缺哨兵：拒绝启动、不删不动该目录
  const noSent = tmpDir();
  writeFileSync(join(noSent, 'keep.txt'), 'KEEP', 'utf8');
  try {
    await assert.rejects(
      () => runSandboxDsh({ tempRoot: noSent }),
      (e) => e?.code === 'SANDBOX_SENTINEL_MISSING' && /哨兵/.test(String(e.message)),
    );
    assert.equal(existsSync(join(noSent, 'keep.txt')), true, '拒绝启动不得动目录');
    assert.deepEqual(readdirSync(noSent), ['keep.txt'], '不建也不删任何东西');
  } finally { rmDir(noSent); }

  // 3c 哨兵内容不符同样拒绝
  const wrong = tmpDir();
  writeFileSync(join(wrong, SANDBOX_SENTINEL_NAME), 'not-the-sentinel', 'utf8');
  try {
    await assert.rejects(
      () => runSandboxDsh({ tempRoot: wrong }),
      (e) => e?.code === 'SANDBOX_SENTINEL_MISSING',
    );
    assert.equal(existsSync(wrong), true);
  } finally { rmDir(wrong); }
});

/* ------------------------------------------------------------------ */
/* ④ 零外呼                                                             */
/* ------------------------------------------------------------------ */

test('④ 零外呼：全局 fetch 桩拦截外部地址（抛 SANDBOX_FETCH_BLOCKED），仅 127.0.0.1 假框架放行、流程仍通', async () => {
  const blocked = [];
  const r = await runSandboxDsh({
    onReady: async () => {
      for (const url of ['https://example.com/rpc', 'http://127.0.0.1:1/rpc', 'http://localhost:80/']) {
        try {
          await globalThis.fetch(url);
          assert.fail(`外部 fetch 应被拦截：${url}`);
        } catch (e) {
          assert.equal(e?.code, 'SANDBOX_FETCH_BLOCKED', `应抛 SANDBOX_FETCH_BLOCKED：${url}`);
          blocked.push(url);
        }
      }
    },
  });
  assert.equal(blocked.length, 3);
  assert.equal(r.outbox.length, 1, '拦截外部 fetch 不影响本地假框架链路');
  assert.equal(r.guardedFetch.blocked.length, 3);
  assert.ok(r.guardedFetch.calls.length >= 4, '至少 /health /events /rpc 等假框架调用');
  for (const c of r.guardedFetch.calls) {
    const u = new URL(c.url);
    assert.equal(u.hostname, '127.0.0.1', '只允许 127.0.0.1');
    assert.equal(Number(u.port), r.guardedFetch.allowedPort, '只允许假框架端口');
  }
  assert.ok(r.rpcCalls.every((c) => SANDBOX_RPC_METHODS.includes(c.method)));
});

/* ------------------------------------------------------------------ */
/* ⑤ 异常 / 超时                                                        */
/* ------------------------------------------------------------------ */

test('⑤ 异常/abort 路径：假 agent 抛错与超时都不崩、有收尾、仍清理临时根与端口', async () => {
  // 5a followup 抛错：宿主按既有失败路径收尾并回一句兜底，不抛崩
  const thrown = await runSandboxDsh({ agentMode: 'throw' });
  assert.equal(thrown.error, null);
  assert.ok(thrown.outbox.length >= 1, '宿主失败兜底有出站');
  assert.match(thrown.outbox[0].content, /出了点问题/);
  assert.equal(thrown.cleanup.tempRootRemoved, true);
  assert.equal(thrown.cleanup.portClosed, true);
  assert.deepEqual(thrown.cleanup.errors, []);
  assert.deepEqual(thrown.cleanup.stopErrors, []);

  // 5b 假 agent 不吐事件 → 真实 turns.run 1s 超时收尾
  const hung = await runSandboxDsh({
    agentMode: 'hang',
    expectReply: true,
    configOverrides: { chat: { turnTimeoutSec: 1 } },
    timeoutMs: 6000,
  });
  assert.equal(hung.error, null);
  assert.ok(hung.outbox.length >= 1, '超时后有兜底出站');
  assert.match(hung.outbox[0].content, /想太久了|出了点问题/);
  assert.ok(hung.logText.includes('timeout') || hung.logText.includes('没正常结束'), '日志留痕 timeout');
  assert.equal(hung.cleanup.tempRootRemoved, true);
  assert.equal(hung.cleanup.portClosed, true);
  assert.deepEqual(hung.cleanup.errors, []);

  // 5c onReady 钩子抛错 → 仍走 finally 清理（临时根/端口），错误透传
  let sawErr = null;
  try {
    await runSandboxDsh({ onReady: async () => { throw new Error('sandbox-onready-boom'); } });
  } catch (e) {
    sawErr = e;
  }
  assert.ok(sawErr && /sandbox-onready-boom/.test(String(sawErr.message)), 'onReady 异常应透传');
  const sr = sawErr.sandboxResult;
  assert.ok(sr && sr.cleanup, '异常也带 sandboxResult.cleanup');
  assert.equal(sr.cleanup.tempRootRemoved, true, '异常路径也删临时根');
  assert.equal(sr.cleanup.portClosed, true, '异常路径也释放端口');
  assert.equal(existsSync(sr.tempRoot), false);
});

/* ------------------------------------------------------------------ */
/* ⑥ 清理                                                               */
/* ------------------------------------------------------------------ */

test('⑥ 清理：cleanup 逆序、临时根删除、端口释放、客户端归零、定时器计数不增', async () => {
  const beforeHandles = activeTimeouts();
  const r = await runSandboxDsh();
  const afterHandles = activeTimeouts();
  assert.equal(r.cleanup.tempRootRemoved, true, '临时根已删除');
  assert.equal(existsSync(r.tempRoot), false);
  assert.equal(r.cleanup.portClosed, true, '宿主控制面端口已释放');
  assert.equal(r.clientsLeft, 0, '假框架 SSE 客户端已清');
  assert.deepEqual(r.cleanup.errors, []);
  assert.deepEqual(r.cleanup.stopErrors, []);
  assert.ok(r.cleanup.order.length >= 5, 'cleanup 收集了全部 effect/on');
  const iPanel = r.cleanup.order.indexOf('dsh-roost: 面板接口');
  const iServer = r.cleanup.order.indexOf('dsh-roost: 收消息服务');
  assert.ok(iPanel >= 0 && iServer >= 0, '应包含面板与收消息服务 cleanup');
  assert.ok(iPanel < iServer, 'cleanup 应按注册逆序：后注册的面板接口先于收消息服务');
  assert.equal(await canConnect(r.hostPort), false, '宿主控制面端口连不上');
  const fwPort = Number(new URL(r.frameworkUrl).port);
  assert.equal(await canConnect(fwPort), false, '假框架端口连不上');
  assert.ok(afterHandles <= beforeHandles, `定时器计数不应增加（before=${beforeHandles}, after=${afterHandles}）`);
});

/* ------------------------------------------------------------------ */
/* ⑦ 不进包                                                             */
/* ------------------------------------------------------------------ */

test('⑦ npm pack --dry-run 共 372 files 且不含 scripts/sandbox-dsh*；package.json 有 sandbox:dsh 且 files 不带脚本', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['sandbox:dsh'], 'node scripts/sandbox-dsh.mjs');
  assert.ok(Array.isArray(pkg.files));
  assert.equal(pkg.files.some((f) => String(f).includes('sandbox-dsh')), false, 'files 白名单不得含 scripts/sandbox-dsh*');
  const pack = spawnSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: ROOT, encoding: 'utf8', shell: true, timeout: 120000,
  });
  assert.equal(pack.status, 0, `npm pack 失败：\n${pack.stdout}\n${pack.stderr}`);
  const text = String(pack.stdout);
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  assert.ok(start >= 0 && end > start, `无法解析 npm pack 输出：${text.slice(0, 300)}`);
  const data = JSON.parse(text.slice(start, end + 1));
  const files = data[0].files.map((f) => f.path);
  const addedFiles = [
    'src/host-online-media.js', 'src/host-broker-deps.js', 'src/host-persona-switch.js',
    'src/group-settings.js', 'src/turn-request.js', 'src/autotelic-revisit.js',
    'docs/接话判定第二波.md', 'src/ext-command-catalog.js',
  ];
  assert.equal(files.length, 372, '基线 364 项与 D1、D4、D7 新增的 8 项必须同时入包');
  for (const name of addedFiles) assert.ok(files.includes(name), '缺少 ' + name);
  assert.equal(files.filter(f => !addedFiles.includes(f)).length, 364);
  assert.equal(files.includes('icon.svg'), true, '品牌图标 icon.svg 必须进包（package.json files 白名单）');
  assert.equal(files.includes('src/turn-context.js'), true, '当轮动态上下文模块 src/turn-context.js 必须进包');
  assert.equal(files.some((f) => f.startsWith('scripts/sandbox-dsh')), false, 'scripts/sandbox-dsh* 不得进包');
  assert.equal(files.some((f) => f.startsWith('test/sandbox-dsh')), false, 'test/sandbox-dsh* 不得进包');
});

/* ------------------------------------------------------------------ */
/* ⑧ 静态契约                                                           */
/* ------------------------------------------------------------------ */

test('⑧ 静态契约：仅 node:* 与仓内相对依赖、无 eval、无真实路径/凭据硬编码、生产代码零引用', () => {
  for (const file of SCRIPTS) {
    assert.equal(existsSync(file), true, `缺少脚本 ${file}`);
    const src = readFileSync(file, 'utf8');
    assert.equal(/\beval\s*\(/.test(src), false, `${file} 不得使用 eval`);
    assert.equal(/new\s+Function\s*\(/.test(src), false, `${file} 不得使用 new Function`);
    assert.equal(/child_process/.test(src), false, `${file} 不得起子进程`);
    assert.equal(/C:\\\\Users|C:\\Users|\/Users\/|AppData|\.dsh[\\/]dsh-roost|[\\/]\.dsh[\\/]/.test(src), false, `${file} 不得硬编码真实数据路径`);
    assert.equal(/sk-[A-Za-z0-9]{8,}|api[_-]?key\s*[:=]\s*['"][^'"]{8,}/i.test(src), false, `${file} 不得硬编码真实凭据`);
    const specs = [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const sp of specs) {
      assert.ok(
        sp.startsWith('node:') || sp.startsWith('./') || sp.startsWith('../'),
        `${file} 存在未授权依赖：${sp}`,
      );
    }
    const dyn = [...src.matchAll(/import\s*\(\s*([^)]+)\)/g)].map((m) => m[1]);
    for (const d of dyn) {
      assert.ok(!d.includes('node_modules') && !/^['"]https?:/.test(d), `${file} 不得动态加载外部模块：${d}`);
    }
  }
  const mainSrc = readFileSync(SCRIPTS[0], 'utf8');
  assert.ok(mainSrc.includes("src', 'host.js'") || mainSrc.includes('src/host.js') || mainSrc.includes('host.js'), '只动态加载仓内真实 src/host.js');
  assert.ok(mainSrc.includes(SANDBOX_BANNER), '脚本包含醒目标注常量');
  assert.ok(mainSrc.includes('假模型') && mainSrc.includes('假框架') && mainSrc.includes('零费用'));
  assert.equal(mainSrc.includes('eval('), false);
  // 生产代码（src / ts-src）不引用 sandbox-dsh
  const hostJs = readFileSync(join(ROOT, 'src', 'host.js'), 'utf8');
  assert.equal(hostJs.includes('sandbox-dsh'), false, '生产 host.js 零引用 sandbox-dsh');
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(JSON.stringify(pkg.dependencies || {}), '{}', '未新增依赖');
});

/* ------------------------------------------------------------------ */
/* ⑨ 假框架 RPC 白名单与 outbox 形状                                     */
/* ------------------------------------------------------------------ */

test('假框架在 RPC 到达时唤醒事先登记的能力查询，不依赖其他 SSE 事件', async (t) => {
  const { createFakeFramework } = await import('../scripts/sandbox-dsh/fake-framework.mjs');
  const fw = createFakeFramework({ token: 'unit-mock-token' });
  const { url } = await fw.start();
  t.after(() => fw.stop());
  const observed = fw.waitUntil(() => fw.rpcCalls.some((r) => r.method === 'system.capabilities'), 2000, '能力查询');
  const [ready, res] = await Promise.all([observed, fetch(url + '/rpc', {
    method: 'POST', headers: { authorization: 'Bearer unit-mock-token' },
    body: JSON.stringify({ method: 'system.capabilities' }),
  })]);
  assert.equal(ready, true);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);
});

test('⑨ 假框架 RPC 白名单与 outbox 形状：只走声明方法、owner roles.resolve、msg.send 记录完整且鉴权生效', async () => {
  const r = await runSandboxDsh({ text: '测试 RPC 白名单' });
  for (const m of r.rpcMethods) assert.ok(SANDBOX_RPC_METHODS.includes(m), `未声明 RPC：${m}`);
  assert.deepEqual(r.unhandledRpc, []);
  const out = r.outbox[0];
  assert.equal(typeof out.id, 'string');
  assert.ok(out.id.startsWith('sandbox-out-'));
  assert.equal(out.kind, 'c2c');
  assert.equal(out.chatId, SANDBOX_OWNER_ID);
  assert.equal(typeof out.content, 'string');
  assert.equal(out.content, '这是假模型回复：收到你的测试消息。');
  assert.ok(out.params && typeof out.params === 'object');
  assert.equal(out.params.chatId, SANDBOX_OWNER_ID);
  assert.equal(out.params.kind, 'c2c');
  const rr = r.rpcCalls.find((x) => x.method === 'roles.resolve');
  assert.ok(rr, '必须通过 roles.resolve 判档');
  assert.equal(rr.params.userId, SANDBOX_OWNER_ID);
  assert.equal(rr.params.kind, 'c2c');

  // 假框架鉴权：无 Bearer token 的 /rpc 返回 401（直接 node:http 探一次）
  const u = new URL(r.frameworkUrl);
  // 已停止：重启一个独立假框架做鉴权断言
  const { createFakeFramework } = await import('../scripts/sandbox-dsh/fake-framework.mjs');
  const fw = createFakeFramework({ token: 'unit-mock-token' });
  const started = await fw.start();
  try {
    const status = await new Promise((resolveStatus, reject) => {
      const req = net.connect({ host: '127.0.0.1', port: started.port }, () => {
        req.write('POST /rpc HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      });
      let raw = '';
      req.on('data', (d) => { raw += d; });
      req.on('end', () => resolveStatus(Number((raw.match(/^HTTP\/1\.1 (\d+)/) || [])[1] || 0)));
      req.on('error', reject);
    });
    assert.equal(status, 401, '假框架 /rpc 必须校验假 token');
    assert.equal(u.hostname, '127.0.0.1');
  } finally {
    await fw.stop();
  }
});

/* ------------------------------------------------------------------ */
/* ⑩ 文档与 CLI 标注                                                    */
/* ------------------------------------------------------------------ */

test('⑩ 手册开发节写明「假模型/假框架/零费用/不替代真机」；CLI 输出首尾醒目标注且退出码 0', () => {
  const manual = readFileSync(join(ROOT, 'docs', 'USER-MANUAL.md'), 'utf8');
  for (const kw of ['npm run sandbox:dsh', '假模型', '假框架', '零费用', '不替代真机', '不进包', '方案 A']) {
    assert.ok(manual.includes(kw), `手册开发节缺少关键词：${kw}`);
  }
  const cli = spawnSync(process.execPath, [join(ROOT, 'scripts', 'sandbox-dsh.mjs')], {
    cwd: ROOT, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(cli.status, 0, `CLI 应退出 0：\n${cli.stdout}\n${cli.stderr}`);
  const out = String(cli.stdout);
  const lines = out.trim().split(/\r?\n/);
  assert.ok(lines[0].includes('mock-DSH harness') && lines[0].includes('假模型') && lines[0].includes('假框架'), '首行醒目标注');
  assert.ok(lines.at(-1).includes('假模型') && lines.at(-1).includes('假框架'), '末行再次醒目标注');
  assert.ok(out.includes('零费用'));
  assert.ok(out.includes('msg.send'));
  assert.ok(out.includes('临时根已删=true'));
  assert.ok(out.includes('不验真模型与真机面板'));
});
