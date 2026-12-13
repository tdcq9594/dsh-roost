/**
 * 任务 049 · 遗留清理守门。
 *
 * 要钉住的是**六处「看起来还在、其实已经死了」的东西**——它们都不会让任何
 * 现有测试变红，只会让后来的人照着假线索改代码：
 *
 *   T1  `ts-src/host.ts` 第 1 行的 `TODO(ts-host-src-cleanup)` 指向 003 的 §遗留，
 *       而那份遗留（`@ts-nocheck`）在 006 就清零了；`ts-src/tools.ts` 的顶层
 *       `declare const refund` 是悬空引用的补丁，真正的 `refund` 是同函数内的
 *       `let refund = null`。两处一起收口，003 的清单才算清空。
 *   T2  039 之后面板读的是 `mood.json` 里的 history，旧 `mood-history.json` 环
 *       只剩写、没有读（`list()` 零调用点）——继续写等于往盘上堆没人看的数据。
 *       停写，**文件留盘**（用户可能想回看/回滚）。
 *   T3  停写不能丢信息：`mood.feedback()` 必须已经把这条记进 `mood.json`。
 *       这是 T2 的守卫——只有它绿，删旧 push 才是等价的。
 *   T4  `dm:` 是**频道私信**（`account.ts` 的 `isChannelKey()` 口径），039 当时
 *       刻意不冒充 platform 落 unknown；现在归 `guild`。这是口径变更，别的档位
 *       一个都不许动。
 *   T5  T4 的口径必须一路走到统计：一条 `chatId: 'dm:123'` 的 journal 行进
 *       频道桶，且不再产生「未知」桶。
 *   T6  `sweepPkg()` 以前在 `install()` 开头无条件跑，那时 `want` / `cacheRoot`
 *       还没算出来，本次要用的缓存若已过期会**先删再重下**——确认权限那一步
 *       的复用就永远命中不了。现在清到 `installInner` 的 finally，并保护本次
 *       那一份。
 *   T7  T6 的守卫：保护不等于关掉清理。同一棵过期目录，不传 protect 时必须被删。
 *
 * 跑法：`node --test test/leftover-cleanup.test.js`
 *
 * 不出网：T6/T7 只碰 `pkgRootOf()` 算出来的本地目录，`sweepPkg()` 本身不做任何
 * 网络请求。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { sceneOf, sceneStats } from '../src/source-stats.js';
import { createExtMarket, PKG_CACHE_DAYS_DEFAULT } from '../src/ext-market.js';
import { createExtRegistry } from '../src/ext-registry.js';
import { createMood } from '../src/mood.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** 读 `ts-src` 原文：结构守护走源码，不走产物（产物会被 build:ts 整份重写） */
const readSrc = (name) => fs.readFileSync(join(ROOT, 'ts-src', name), 'utf8');

const TMP = [];
test.after(() => {
  for (const d of TMP) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* Windows 偶发 ENOTEMPTY，与被测代码无关 */ }
  }
});

function tmpDir(prefix) {
  const d = fs.mkdtempSync(join(os.tmpdir(), prefix));
  TMP.push(d);
  return d;
}

// ---------------------------------------------------------------- 结构（T1/T2）

test('T1 过期标记与死声明都已清掉', () => {
  const host = readSrc('host.ts');
  assert.equal(host.includes('ts-host-src-cleanup'), false,
    'ts-src/host.ts 不该再引用 003 的 §遗留：`@ts-nocheck` 已在 006 清零');

  const tools = readSrc('tools.ts');
  assert.equal(tools.includes('declare const refund'), false,
    '顶层 `declare const refund` 是死声明：真 `refund` 是 795 行的 `let refund = null`');
});

test('T2 旧心情环已停写（文件留盘，代码不再引用）', () => {
  const host = readSrc('host.ts');
  assert.equal(host.includes('mood-history.json'), false,
    '建环那行（4466）已删；`recallLog` 用的是 recall-log.json');
  assert.equal(host.includes('moodHistory'), false,
    '两处 push（11525 / 16140）与一处 clear（15123）都已删');
});

// ---------------------------------------------------------------- 心情落点（T3）

test('T3 心情历史改落 mood.json：feedback 之后 history 有记录', () => {
  const dir = tmpDir('roost-049-mood-');
  const prev = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;
  try {
    const mood = createMood();
    const r = mood.feedback('like');
    assert.equal(r.applied, true, 'like 必须被认出来');

    const raw = JSON.parse(fs.readFileSync(join(dir, 'mood.json'), 'utf8'));
    assert.ok(Array.isArray(raw.history), 'mood.json 必须带 history 键');
    assert.ok(raw.history.length >= 1, 'feedback 这条必须进 mood.json 的 history（删旧 push 不丢信息）');
    assert.equal(raw.history[raw.history.length - 1].reason, '被夸了', '落的是这次反馈的原因');

    assert.ok(mood.history({ limit: 200 }).length >= 1, '读接口也拿得到');
  } finally {
    if (prev === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prev;
  }
});

// ---------------------------------------------------------------- 场景口径（T4/T5）

test('T4 sceneOf：dm: 归频道，其余档位一个不动', () => {
  assert.equal(sceneOf('dm:123'), 'guild', 'dm: 是频道私信，归频道');
  assert.equal(sceneOf('dm:'), 'guild', '空 id 也还是频道私信键');
  assert.equal(sceneOf('guild:1'), 'guild', '频道本身不变');
  assert.equal(sceneOf('group:1'), 'group', '群聊不变');
  assert.equal(sceneOf('c2c:1'), 'c2c', '私聊不变');
  assert.equal(sceneOf(''), 'unknown', '空串仍是未知');
});

test('T5 sceneStats：dm: 的 journal 行进频道桶，未知桶不出现', () => {
  const rows = sceneStats({
    journals: [{ chatId: 'dm:123', kind: 'chat', role: 'user', text: '在吗' }],
  });
  const guild = rows.find((r) => r.scene === 'guild');
  assert.ok(guild, '必须有频道桶（dm: 归 guild）');
  assert.equal(guild.episodes, 1, '一条 chat 行进 episodes');
  assert.equal(guild.total, 1);
  assert.equal(rows.some((r) => r.scene === 'unknown'), false, '不该再落「未知」');
});

// ---------------------------------------------------------------- 包缓存（T6/T7）

/** 最小可用的市场实例：T6/T7 只碰 `pkgRootOf()` / `sweepPkg()`，不出网 */
function marketAt(dir) {
  return createExtMarket({
    dir,
    registry: createExtRegistry({ dir }),
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
}

/**
 * 造一棵「早于 cutoff」的缓存目录。
 *
 * 目录名固定 `demo@aaaaaaaaaaaa`（= `pkgRootOf('demo', 'a'.repeat(64))` 的结果），
 * `pkg.json.at` 取 `PKG_CACHE_DAYS_DEFAULT + 1` 天前——按默认保留期一定过期。
 */
function seedStalePkg(market) {
  const root = market.pkgRootOf('demo', 'a'.repeat(64));
  assert.equal(root.endsWith(join('.pkg', 'demo@aaaaaaaaaaaa')), true, `缓存目录规则变了：${root}`);
  fs.mkdirSync(join(root, 'demo'), { recursive: true });
  fs.writeFileSync(join(root, 'demo', 'x.txt'), 'x\n', 'utf8');
  const at = Date.now() - (PKG_CACHE_DAYS_DEFAULT + 1) * 24 * 3600 * 1000;
  fs.writeFileSync(join(root, 'pkg.json'),
    `${JSON.stringify({ repo: 'o/r', branch: 'main', sha256: 'a'.repeat(64), at })}\n`, 'utf8');
  return root;
}

test('T6 sweepPkg(protect)：本次正在用的那一份绝不被删', () => {
  const market = marketAt(tmpDir('roost-049-pkg-keep-'));
  const root = seedStalePkg(market);

  const res = market.sweepPkg(['demo@aaaaaaaaaaaa']);
  assert.equal(fs.existsSync(root), true, '传了 protect 就必须留下这一份（否则确认那一步永远命中不了）');
  assert.equal(res.removed, 0, 'protect 的那一份不计入 removed');
  assert.equal(res.kept, 1, 'protect 的那一份按「最新」计入配额');
});

test('T7 sweepPkg([])：不传 protect 时过期目录照样被删（保护不是关掉清理）', () => {
  const market = marketAt(tmpDir('roost-049-pkg-sweep-'));
  const root = seedStalePkg(market);

  const res = market.sweepPkg([]);
  assert.equal(fs.existsSync(root), false, '过期缓存必须回收，否则 512 MB 上限永远收不住');
  assert.equal(res.removed, 1);
});
