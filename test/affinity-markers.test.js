// 好感度标签 `<<affinity: …>>` 的测试：从「进正文」到「入库」这一整条链路。
//
// 这个文件锁的是**标签**，不是数值模型（那在 `affinity.test.js`）。
// 七条规矩里最容易被写错的三条在这里各有用例：
//   · 关闭功能时**仍然要剥离**——否则用户一关开关就开始漏标签进群；
//   · 代码块里的不解析也不剥离——模型举例写代码时不能被吃掉；
//   · 名字命中 0 个或多个一律整条忽略——猜错了就是给错人加分。
//
// `src/affinity.js` 在基线树上不存在，所以用**动态 import**：静态 import 会让
// 整份文件加载失败，把「关闭时仍剥离」这类守卫用例一起拖红（039 踩过）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createMarkerApplier } from '../src/apply-markers.js';

async function loadAffinity() {
  try {
    return await import('../src/affinity.js');
  } catch {
    return null;
  }
}

/** 只记账的假依赖，跟 `apply-markers.test.js` 同一套口径 */
function fakeDeps() {
  const calls = [];
  const rec = (name) => (...args) => {
    calls.push([name, ...args]);
    return undefined;
  };
  return {
    calls,
    memory: {
      add: rec('memory.add'),
      remove: () => 0,
      supersede: () => ({ ok: true }),
      setPersonaOverride: rec('memory.setPersonaOverride'),
      clearChat: rec('memory.clearChat'),
    },
    journal: { forget: () => 0, clearChat: rec('journal.clearChat') },
    self: { forget: () => 0 },
    closing: { set: () => ({ ok: true }) },
    mood: { set: rec('mood.set') },
    log: { debug: () => {}, info: () => {}, warn: () => {} },
  };
}

/** 真 affinity + 临时文件：要验「盘上到底变没变」的用例都用它 */
function realAffinity(mod, { enabled = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-affinity-mk-'));
  const file = join(dir, 'affinity.json');
  const a = mod.createAffinity({ file, now: () => 1_700_000_000_000, log: () => {}, cfgOf: () => ({ enabled }) });
  return { a, file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const callerOf = (over = {}) => ({
  bucket: 'member',
  senderId: 'u1',
  speakers: [
    { id: 'u1', name: '小李' },
    { id: 'u2', name: '老王' },
  ],
  ...over,
});

test('省略名字：算在当前说话人头上，分照加、正文干净', async () => {
  const mod = await loadAffinity();
  assert.ok(mod, 'src/affinity.js 还不存在（好感度内核未实现）');

  const t = realAffinity(mod);
  try {
    const apply = createMarkerApplier({ ...fakeDeps(), affinity: t.a });
    const r = apply('你真好 <<affinity: +3 被夸了>>', 'g1', '', 'group', null, callerOf());

    assert.equal(r.text, '你真好', '标签要摘干净，不能漏进群');
    assert.equal(t.a.get('u1').score, 63, '默认 60 加 3 = 63');
    const ev = t.a.get('u1').events;
    assert.equal(ev.length, 1, 'events 多一条');
    assert.equal(ev[0].reason, '被夸了');
    assert.equal(ev[0].chatId, 'g1');
    assert.deepEqual(r.affinity, { changed: 1, skipped: 0 }, '返回结构要给宿主 debug 日志用');
  } finally {
    t.cleanup();
  }
});

test('给了名字且只命中一个：记在那个人头上', async () => {
  const mod = await loadAffinity();
  assert.ok(mod, 'src/affinity.js 还不存在');

  const t = realAffinity(mod);
  try {
    const apply = createMarkerApplier({ ...fakeDeps(), affinity: t.a });
    const r = apply('<<affinity: 老王 +5 帮了大忙>>', 'g1', '', 'group', null, callerOf());

    assert.equal(r.text, '');
    assert.equal(t.a.get('u2').score, 65, '老王 60 + 5');
    assert.equal(t.a.get('u1').score, 60, '当前说话人小李不受影响');
    assert.deepEqual(r.affinity, { changed: 1, skipped: 0 });
  } finally {
    t.cleanup();
  }
});

test('名字命中多个（本轮有两个同名的人）：整条忽略，正文不动，skipped +1', async () => {
  const mod = await loadAffinity();
  assert.ok(mod, 'src/affinity.js 还不存在');

  const t = realAffinity(mod);
  try {
    const apply = createMarkerApplier({ ...fakeDeps(), affinity: t.a });
    const r = apply('好的 <<affinity: 小李 +5 记错了人>> 就这样', 'g1', '', 'group', null, callerOf({
      speakers: [{ id: 'u1', name: '小李' }, { id: 'u9', name: '小李' }],
    }));

    assert.equal(r.text, '好的  就这样', '只摘标签，正文一个字都不许动');
    assert.equal(t.a.list().length, 0, '猜不准就不记，不挑第一个');
    assert.deepEqual(r.affinity, { changed: 0, skipped: 1 });
  } finally {
    t.cleanup();
  }
});

test('名字命中 0 个：整条忽略，不落到当前说话人头上', async () => {
  const mod = await loadAffinity();
  assert.ok(mod, 'src/affinity.js 还不存在');

  const t = realAffinity(mod);
  try {
    const apply = createMarkerApplier({ ...fakeDeps(), affinity: t.a });
    const r = apply('<<affinity: 张三 +5 谁啊>>', 'g1', '', 'group', null, callerOf());

    assert.equal(r.text, '');
    assert.equal(t.a.list().length, 0, '找不到人就别记，别退回到当前说话人');
    assert.deepEqual(r.affinity, { changed: 0, skipped: 1 });
  } finally {
    t.cleanup();
  }
});

test('enabled=false：标签照样摘干净，affinity.json 一个字节都不写', async () => {
  const mod = await loadAffinity();
  assert.ok(mod, 'src/affinity.js 还不存在');

  const t = realAffinity(mod, { enabled: false });
  try {
    const apply = createMarkerApplier({ ...fakeDeps(), affinity: t.a });
    const r = apply('你真烦 <<affinity: -5 被骂了>>', 'g1', '', 'group', null, callerOf());

    assert.equal(r.text, '你真烦', '关了功能也必须剥离——否则一关开关就开始漏标签进群');
    assert.equal(existsSync(t.file), false, '不记分就不该产生文件');
    assert.deepEqual(r.affinity, { changed: 0, skipped: 0 }, '关着不算 skipped，那是「想记但没记成」');
  } finally {
    t.cleanup();
  }
});

/** 只记账的假好感度模块：验「有没有被调用」时比真实例更直接 */
function fakeAffinity({ enabled = true } = {}) {
  const calls = [];
  return {
    calls,
    affinity: {
      enabled: () => enabled,
      nudge: (key, delta, reason, chatId, bucket) => {
        calls.push({ key, delta, reason, chatId, bucket });
        return { ok: true, from: 60, to: 60 + delta, delta, label: '友善', event: { at: 0 } };
      },
      injectText: () => '',
    },
  };
}

test('代码块里的标签：不解析、也不剥离（围栏 + 行内）', () => {
  const fake = fakeAffinity();
  const apply = createMarkerApplier({ ...fakeDeps(), affinity: fake.affinity });

  const fenced = '写法是这样：\n```\n<<affinity: +3 被夸了>>\n```\n记住别乱用';
  const r1 = apply(fenced, 'g1', '', 'group', null, callerOf());
  assert.ok(r1.text.includes('<<affinity: +3 被夸了>>'), `围栏里的标记要原样留着，实得 ${JSON.stringify(r1.text)}`);

  const inline = '就是 `<<affinity: +3>>` 这个写法';
  const r2 = apply(inline, 'g1', '', 'group', null, callerOf());
  assert.ok(r2.text.includes('`<<affinity: +3>>`'), `行内代码同样原样保留，实得 ${JSON.stringify(r2.text)}`);

  assert.deepEqual(fake.calls, [], '代码块里既不记分也不摘');
});

test('未闭合的标签：被摘掉，不入库', () => {
  const fake = fakeAffinity();
  const apply = createMarkerApplier({ ...fakeDeps(), affinity: fake.affinity });
  const r = apply('好吧 <<affinity: +3 被夸了', 'g1', '', 'group', null, callerOf());

  assert.equal(r.text, '好吧', '截断的标记没有闭合位置，留着就是原样进群');
  assert.deepEqual(fake.calls, [], '没闭合就不执行');
});

test('单条标签的 delta 夹在 ±15（与 v2 同口径）', async () => {
  const mod = await loadAffinity();
  assert.ok(mod, 'src/affinity.js 还不存在');

  const t = realAffinity(mod);
  try {
    const apply = createMarkerApplier({ ...fakeDeps(), affinity: t.a });
    /** 从 0 起步：全程不阻尼，才能把「夹到 15」和「阻尼」两件事分开验 */
    t.a.set('u1', 0, '起点清零');
    const r = apply('<<affinity: +40 夸爆了>>', 'g1', '', 'group', null, callerOf());

    assert.equal(r.text, '');
    const ev = t.a.get('u1').events[0];
    assert.equal(ev.rawDelta, 15, '解析层只夹 ±15，剩下的交给 applyDelta 的阻尼');
    assert.equal(ev.delta, 15, '0 起步全程不阻尼，正好涨 15');
    assert.equal(t.a.get('u1').score, 15);
  } finally {
    t.cleanup();
  }
});

test('守卫：老调用（第 6 参数还是字符串档位、没接 affinity）不炸，标签照样摘', () => {
  const deps = fakeDeps();
  const apply = createMarkerApplier(deps);
  const r = apply('好 <<affinity: +3 被夸了>>', 'g1', '', 'group', null, 'member');
  assert.equal(r.text, '好', '没有好感度模块时也必须摘掉，不能漏标签');
  assert.equal(r.affinity, undefined, '没接模块就不给 affinity 字段');
});
