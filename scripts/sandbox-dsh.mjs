/**
 * U66 P2-B · 最小 mock-DSH harness（假模型 + 假框架 + 真实 src/host.js apply）
 * ==========================================================================
 *
 * ⚠️ 这不是真 DSH、不是真模型、不是真 QQ/Roost：
 *   · 只用于开发者在本机验证宿主内部链路（入站 → 决策/攒批 → turns.run →
 *     出站清洗/通道 → 假框架 outbox）；
 *   · 零费用、零外呼（全局 fetch 一开始就换成只允许 127.0.0.1 假框架端口的桩，
 *     假框架本身用 node:http 回环）；
 *   · 只写 mkdtemp 临时根（`.roost-sandbox` 哨兵校验；退出删除），不读真实
 *     默认数据目录（`DSH_ROOST_DATA` 指向的目录）与用户默认数据目录、不读任何真实凭据；
 *   · 不替代真机验证（真模型、真面板、真 QQ 协议、真 DSH 时序仍需真机）。
 *
 * 跑法：`node scripts/sandbox-dsh.mjs` 或 `npm run sandbox:dsh`（手动，不默认启用）。
 * 测试可直接 `import { runSandboxDsh } from '../scripts/sandbox-dsh.mjs'`。
 *
 * 本文件/`scripts/sandbox-dsh/*` 均不在 package.json `files` 白名单，不进 npm 包。
 */

import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import net from 'node:net';
import { createHash } from 'node:crypto';

import { createFakeFramework, createGuardedFetch, SANDBOX_MOCK_TOKEN } from './sandbox-dsh/fake-framework.mjs';
import { createFakeDsh } from './sandbox-dsh/fake-dsh.mjs';

export const SANDBOX_BANNER = '⚠️ mock-DSH harness：假模型 / 假框架（零费用、不联网、只写临时目录），不验真模型与真机面板';
export const SANDBOX_SENTINEL_NAME = '.roost-sandbox';
export const SANDBOX_SENTINEL_TEXT = 'roost-sandbox-dsh sentinel v1\n';
export const SANDBOX_BOT_ID = 'sandbox-mock';
export const SANDBOX_OWNER_ID = 'sandbox-owner-0001';
export const SANDBOX_HOST_TOKEN = 'sandbox-host-token';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function deepMerge(base, extra) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return extra === undefined ? base : extra;
  const out = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(extra)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

/** 找 127.0.0.1 上的临时空闲端口（给宿主自己的面板/控制面服务用，避免默认 17321 冲突） */
export async function freeLoopbackPort() {
  return await new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = Number(srv.address()?.port) || 0;
      srv.close(() => resolvePort(port));
    });
  });
}

function snapshotPath(p) {
  try {
    if (!existsSync(p)) return { path: p, exists: false, kind: '', hash: '', size: 0 };
    const st = statSync(p);
    if (st.isDirectory()) {
      return { path: p, exists: true, kind: 'dir', hash: '', size: 0 };
    }
    const buf = readFileSync(p);
    return {
      path: p,
      exists: true,
      kind: st.isFile() ? 'file' : 'other',
      hash: createHash('sha256').update(buf).digest('hex'),
      size: buf.length,
      mode: st.mode & 0o777,
    };
  } catch {
    return { path: p, exists: false, kind: '', hash: '', size: 0 };
  }
}

function sentinelOk(root) {
  try {
    const p = join(root, SANDBOX_SENTINEL_NAME);
    return existsSync(p) && readFileSync(p, 'utf8') === SANDBOX_SENTINEL_TEXT;
  } catch {
    return false;
  }
}

/** 安全测试用：只删带正确哨兵的目录 */
function removeTempRoot(root) {
  if (!sentinelOk(root)) return { removed: false, reason: 'sentinel-missing' };
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    return { removed: !existsSync(root), reason: existsSync(root) ? 'rm-failed' : '' };
  } catch (e) {
    return { removed: false, reason: String(e?.message ?? e) };
  }
}

async function isPortClosed(port, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const open = await new Promise((resolveOpen) => {
      const sock = net.connect({ host: '127.0.0.1', port }, () => {
        sock.destroy();
        resolveOpen(true);
      });
      sock.once('error', () => resolveOpen(false));
      sock.setTimeout(300, () => { sock.destroy(); resolveOpen(false); });
    });
    if (!open) return true;
    await sleep(50);
  }
  return false;
}

/** 临时安全配置：关闭自驱/主动/扩展/备份/更新/记忆/审核等副作用；只开直连假框架 */
export function buildSandboxConfig({ hostPort, frameworkUrl, token = SANDBOX_MOCK_TOKEN, ownerId = SANDBOX_OWNER_ID, overrides = {} } = {}) {
  const base = {
    enabled: true,
    dryRun: false,
    server: { port: hostPort, token: SANDBOX_HOST_TOKEN },
    roostHost: {
      // 必须 enabled=true + autoStart=false：连假框架，但绝不拉起真 Roost 进程
      enabled: true,
      url: frameworkUrl,
      token,
      transport: 'sse',
      autoStart: false,
      vision: false,
      compressImages: false,
      mediaCache: { enabled: false },
      imageRefs: { enabled: false },
      markdown: true,
      merge: {
        waitSec: 0,
        maxSec: 0,
        groupWaitSec: 0,
        groupMaxSec: 0,
        checkCompleteness: false,
        incompleteWaitSec: 0,
      },
    },
    ownerAliases: [ownerId],
    speakUp: { enabled: false, chatId: ownerId },
    awake: { enabled: false },
    autotelic: { enabled: false, heartbeatMin: 0 },
    wakeup: { enabled: false },
    channelPost: { enabled: false },
    stickers: { enabled: false },
    backup: { schedule: { enabled: false } },
    extensions: { enabled: false },
    scripts: { enabled: false },
    ext: {},
    guild: { enabled: false },
    memory: { enabled: false },
    review: { enabled: false },
    profiles: { enabled: false },
    events: { enabled: false },
    affinity: { enabled: false },
    extProactive: { enabled: false },
    selfExpression: {
      menu: { enabled: false },
      sign: { enabled: false },
      name: { enabled: false },
      avatar: { enabled: false },
      proactive: { enabled: false },
    },
    background: { enabled: false, dshJobs: false },
    tts: { enabled: false },
    chat: {
      subagent: { enabled: false },
      toolLoader: { enabled: false },
      turnTimeoutSec: 30,
    },
    model: { default: { provider: 'sandbox-mock', model: 'sandbox-mock-chat' } },
    setup: {
      roostDir: '',
      wizardVersion: 1,
      wizardSkippedVersion: 1,
      frameworkAutoUpdate: false,
      webuiPublicUrl: '',
    },
  };
  return deepMerge(base, overrides);
}

/**
 * 从给定 `inbound` 事件对象（或默认私聊一条文本）推导默认入站事件。
 */
export function defaultInboundEvent({ ownerId = SANDBOX_OWNER_ID, text = '你好，这是沙盒私聊消息。', eventId = 'sandbox-evt-1', msgId = 'sandbox-msg-1' } = {}) {
  return {
    eventId,
    msgId,
    at: Date.now(),
    chat: { chatId: ownerId, kind: 'c2c', name: '主人（沙盒）' },
    sender: { openid: ownerId, name: '主人（沙盒）' },
    content: String(text),
    mentioned: false,
    scene: { msgIdx: 'REFIDX_SANDBOX_0001' },
  };
}

/**
 * 运行一次最小链路并清理（成功/异常都会收尾）。
 *
 * @param {object} [options]
 * @param {string} [options.tempRoot] 复用已有临时根（必须带 `.roost-sandbox` 哨兵，否则拒绝启动）
 * @param {object} [options.configOverrides] 在安全配置上深合并（测试试运行/总开关等）
 * @param {string|Function} [options.reply] 假模型回复（字符串/函数）
 * @param {'text'|'throw'|'hang'} [options.agentMode] 假 agent 行为（异常/超时路径）
 * @param {object} [options.inbound] 自定义入站事件对象
 * @param {string} [options.text] 默认入站文案
 * @param {boolean} [options.expectReply] 是否等待 outbox 收到 msg.send（默认 true）
 * @param {boolean} [options.skipInbound] 不发入站事件（仅验证启动/清理）
 * @param {number} [options.timeoutMs] 等待超时（默认 15000）
 * @param {string[]} [options.guardPaths] 额外哨兵路径：运行前后快照哈希并报告（不修改）
 * @param {(info:object)=>any} [options.onReady] apply + SSE 连通后、注入入站前回调
 * @param {number} [options.hostPort] 覆盖宿主本地控制面端口（默认自动找空闲端口）
 * @param {boolean} [options.keepTempRoot] 仅调试用：true 时保留临时根（默认 false，始终删除）
 */
export async function runSandboxDsh(options = {}) {
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs) : 15000;
  let tempRoot = options.tempRoot ? resolve(options.tempRoot) : '';
  let createdTemp = false;
  if (tempRoot) {
    if (!sentinelOk(tempRoot)) {
      throw Object.assign(
        new Error(`sandbox-dsh: 缺少临时根哨兵 ${SANDBOX_SENTINEL_NAME}（或内容不符），拒绝启动`),
        { code: 'SANDBOX_SENTINEL_MISSING', tempRoot },
      );
    }
  } else {
    tempRoot = mkdtempSync(join(tmpdir(), 'roost-mock-dsh-'));
    createdTemp = true;
    writeFileSync(join(tempRoot, SANDBOX_SENTINEL_NAME), SANDBOX_SENTINEL_TEXT, { encoding: 'utf8', mode: 0o600 });
  }
  const dataDir = join(tempRoot, 'bots', SANDBOX_BOT_ID);
  const fakeHome = join(tempRoot, 'home');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  const configFile = join(dataDir, 'config.json');

  const envKeys = ['DSH_ROOST_DATA', 'DSH_ROOST_BOT', 'DSH_ROOST_SKIP_MIGRATE', 'DSH_ROOST_DEBOUNCER_OFFLINE', 'DSH_ROOST_HOME', 'HOME', 'USERPROFILE'];
  const savedEnv = {};
  for (const k of envKeys) savedEnv[k] = process.env[k];
  const oldFetch = globalThis.fetch;

  const guardPaths = Array.isArray(options.guardPaths) ? options.guardPaths.map((p) => resolve(String(p))) : [];
  const beforeGuards = guardPaths.map(snapshotPath);

  let framework = null;
  let dsh = null;
  let guardedFetch = null;
  let host = null;
  let hostModule = null;
  let config = null;
  let hostPort = 0;
  let flowError = null;
  let onReadyError = null;
  let cleanupResult = null;
  let tempRemoval = null;
  const timings = { startedAt: Date.now(), applyMs: 0, flowMs: 0, stopMs: 0 };
  const stopErrors = [];
  let stopped = false;

  const stop = async () => {
    if (stopped) return cleanupResult;
    stopped = true;
    const t0 = Date.now();
    // 1) 宿主 cleanup：fakeDsh 逆序执行全部 effect/on 清理（roost.stop / server.close / turns.dispose ...）
    if (dsh) {
      try {
        const r = await dsh.cleanup();
        cleanupResult = { ...r, order: r.order || [], errors: r.errors || [] };
      } catch (e) {
        stopErrors.push(`dsh.cleanup: ${e?.message ?? e}`);
      }
    }
    // 2) 假框架关服务与 SSE
    if (framework) {
      try { await framework.stop(); } catch (e) { stopErrors.push(`framework.stop: ${e?.message ?? e}`); }
    }
    // 3) 宿主控制面端口释放等待
    let portClosed = true;
    if (hostPort) {
      try { portClosed = await isPortClosed(hostPort, 2000); } catch { portClosed = false; }
    }
    // 4) 还原全局 fetch / 环境变量
    try { globalThis.fetch = oldFetch; } catch {}
    for (const k of envKeys) {
      try {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      } catch {}
    }
    // 5) 只在哨兵仍有效时删除临时根（keepTempRoot 仅调试）
    if (options.keepTempRoot === true) {
      tempRemoval = { removed: false, reason: 'keepTempRoot' };
    } else {
      tempRemoval = removeTempRoot(tempRoot);
    }
    timings.stopMs = Date.now() - t0;
    cleanupResult = {
      ...(cleanupResult || { order: [], errors: [] }),
      frameworkClosed: true,
      portClosed,
      tempRootRemoved: Boolean(tempRemoval?.removed),
      tempRemoveReason: tempRemoval?.reason || '',
      stopErrors,
    };
    return cleanupResult;
  };

  try {
    // 假框架只绑 127.0.0.1:0（不经过全局 fetch）
    framework = createFakeFramework({ token: SANDBOX_MOCK_TOKEN, ownerId: SANDBOX_OWNER_ID, botId: SANDBOX_BOT_ID });
    const fw = await framework.start();
    hostPort = Number(options.hostPort) || await freeLoopbackPort();

    // 强制隔离环境：临时数据目录 + 专属 botId + 跳过迁移 + 临时 HOME
    process.env.DSH_ROOST_DATA = tempRoot;
    process.env.DSH_ROOST_BOT = SANDBOX_BOT_ID;
    process.env.DSH_ROOST_SKIP_MIGRATE = '1';
    // 零外呼：去抖模型不自动下载，判定回退规则
    process.env.DSH_ROOST_DEBOUNCER_OFFLINE = '1';
    process.env.DSH_ROOST_HOME = fakeHome;
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;

    // 一开始就替换全局 fetch：除 127.0.0.1:<假框架端口> 外全部抛错并记账
    guardedFetch = createGuardedFetch({ port: fw.port });
    globalThis.fetch = guardedFetch;

    config = buildSandboxConfig({
      hostPort,
      frameworkUrl: fw.url,
      token: SANDBOX_MOCK_TOKEN,
      ownerId: SANDBOX_OWNER_ID,
      overrides: options.configOverrides || {},
    });
    writeFileSync(configFile, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });

    dsh = createFakeDsh({
      dataDir,
      root: tempRoot,
      reply: typeof options.reply !== 'undefined' ? options.reply : '这是假模型回复：收到你的测试消息。',
      agentMode: options.agentMode || 'text',
    });

    // 真实宿主（每次 query cache-bust，模块级状态互不污染）
    const hostUrl = pathToFileURL(join(ROOT, 'src', 'host.js')).href;
    hostModule = await import(`${hostUrl}?sandbox-dsh=${Date.now()}-${Math.random().toString(36).slice(2)}`);
    host = hostModule;
    const tApply = Date.now();
    host.apply(dsh.ctx);
    timings.applyMs = Date.now() - tApply;

    // 等宿主连上假框架 SSE（收到 welcome 后 onState online / caps / ext.register）
    await framework.waitForClient(timeoutMs);
    await framework.waitUntil(
      () => framework.rpcCalls.some((c) => c.method === 'system.capabilities')
        && framework.rpcCalls.some((c) => c.method === 'ext.register'),
      Math.min(timeoutMs, 4000),
      'system.capabilities + ext.register',
    );

    const info = {
      banner: SANDBOX_BANNER,
      config,
      tempRoot,
      dataDir,
      configFile,
      fakeHome,
      hostPort,
      frameworkUrl: fw.url,
      framework,
      dsh,
      guardedFetch,
      outbox: framework.outbox,
      rpcCalls: framework.rpcCalls,
      hostModule,
      host,
    };
    if (typeof options.onReady === 'function') {
      try {
        await options.onReady(info);
      } catch (e) {
        onReadyError = e;
        throw e;
      }
    }

    const tFlow = Date.now();
    if (options.skipInbound !== true) {
      const evt = options.inbound && typeof options.inbound === 'object'
        ? options.inbound
        : defaultInboundEvent({
          ownerId: SANDBOX_OWNER_ID,
          text: options.text || '你好，这是沙盒私聊消息。',
          ...(options.eventId ? { eventId: options.eventId } : {}),
          ...(options.msgId ? { msgId: options.msgId } : {}),
        });
      framework.pushMessage(evt);
    }
    const expectReply = options.expectReply !== false;
    if (expectReply) {
      await framework.waitForOutbox((out) => out.length >= 1, timeoutMs, 'outbox msg.send');
      // 给潜在的重复发送/异步收尾一点时间，便于断言没有多发
      await sleep(80);
    } else {
      // 不发/不回场景：等到宿主确实尝试过（或短暂等待）后稳定收尾
      await framework.waitUntil(
        () => dsh.followups.length > 0 || options.skipInbound === true,
        Math.min(timeoutMs, 800),
        '宿主处理/尝试',
      ).catch(() => {});
      await sleep(220);
    }
    timings.flowMs = Date.now() - tFlow;
  } catch (e) {
    flowError = e;
  } finally {
    const afterGuards = guardPaths.map(snapshotPath);
    const guardReports = guardPaths.map((p, i) => ({
      path: p,
      before: beforeGuards[i],
      after: afterGuards[i],
      unchanged: JSON.stringify(beforeGuards[i]) === JSON.stringify(afterGuards[i]),
    }));
    try {
      cleanupResult = await stop();
    } catch (e) {
      stopErrors.push(`stop: ${e?.message ?? e}`);
      cleanupResult = {
        ...(cleanupResult || {}),
        frameworkClosed: true,
        portClosed: false,
        tempRootRemoved: false,
        stopErrors,
      };
    }
    if (guardPaths.length) {
      // 把 guard 报告附在 cleanupResult 上供 finally 外使用
      cleanupResult.guardPaths = guardReports;
    }
  }

  const result = {
    banner: SANDBOX_BANNER,
    tempRoot,
    dataDir,
    fakeHome,
    hostPort,
    frameworkUrl: framework?.url || '',
    config: config || null,
    outbox: framework ? [...framework.outbox] : [],
    rpcCalls: framework ? [...framework.rpcCalls] : [],
    unhandledRpc: framework ? [...framework.unhandledRpc] : [],
    rpcMethods: framework ? [...new Set(framework.rpcCalls.map((c) => c.method))] : [],
    frames: framework ? [...framework.frames] : [],
    clientsLeft: framework ? framework.clients.length : 0,
    logs: dsh ? [...dsh.logs] : [],
    logText: dsh ? dsh.logText() : '',
    followups: dsh ? [...dsh.followups] : [],
    replies: dsh ? [...dsh.replies] : [],
    routes: dsh ? dsh.routePaths() : [],
    restrictCalls: dsh ? [...dsh.restricts] : [],
    registeredTools: dsh ? [...dsh.registeredTools] : [],
    selections: dsh ? [...dsh.selections] : [],
    serviceCalls: dsh ? [...dsh.serviceCalls] : [],
    getCalls: dsh ? [...dsh.getCalls] : [],
    guardedFetch: guardedFetch ? {
      calls: [...guardedFetch.calls],
      blocked: [...guardedFetch.blocked],
      allowedPort: guardedFetch.allowedPort,
    } : null,
    cleanup: cleanupResult || { order: [], errors: [] },
    timings,
    stoppedEnv: {
      DSH_ROOST_DATA: process.env.DSH_ROOST_DATA,
      DSH_ROOST_BOT: process.env.DSH_ROOST_BOT,
      DSH_ROOST_SKIP_MIGRATE: process.env.DSH_ROOST_SKIP_MIGRATE,
    },
    error: flowError ? { message: String(flowError?.message ?? flowError), code: String(flowError?.code || ''), stack: flowError?.stack } : null,
    onReadyError: onReadyError ? String(onReadyError?.message ?? onReadyError) : null,
    createdTemp,
  };
  if (flowError) {
    const err = flowError;
    err.sandboxResult = result;
    throw err;
  }
  return result;
}

/** CLI 入口：只手动运行；输出醒目标注假模型/假框架 */
export async function main() {
  console.log(SANDBOX_BANNER);
  console.log('（只连 127.0.0.1 假框架；不读真实数据目录/凭据、零费用、不验证真模型与真机面板）');
  try {
    const r = await runSandboxDsh();
    console.log(`✓ 最小链路完成：SSE 私聊入站 → 假 agent → 假框架 outbox 收到 msg.send（${r.outbox.length} 条）`);
    if (r.outbox[0]) console.log(`  出站目标=${r.outbox[0].chatId} 内容=${JSON.stringify(r.outbox[0].content)}`);
    console.log(`  路由注册=${r.routes.length}  RPC 方法=${r.rpcMethods.join(',')}`);
    console.log(`  清理：cleanup=${r.cleanup.order.length} 项（逆序）、端口已释放=${r.cleanup.portClosed}、临时根已删=${r.cleanup.tempRootRemoved}`);
    if (r.unhandledRpc.length) console.log(`  ⚠️ 未处理 RPC（mock 兜底）：${r.unhandledRpc.map((x) => x.method).join(',')}`);
    if (r.error) throw new Error(r.error.message);
    if (!r.cleanup.tempRootRemoved) throw new Error(`临时根清理失败：${r.cleanup.tempRemoveReason || 'unknown'}`);
    console.log(SANDBOX_BANNER);
    return 0;
  } catch (e) {
    console.error(`✗ sandbox-dsh 失败：${e?.message ?? e}`);
    if (e?.sandboxResult?.cleanup) {
      console.error(`  清理：tempRootRemoved=${e.sandboxResult.cleanup.tempRootRemoved} portClosed=${e.sandboxResult.cleanup.portClosed}`);
    }
    return 1;
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && invokedPath === resolve(fileURLToPath(import.meta.url))) {
  const code = await main();
  process.exitCode = code;
}
