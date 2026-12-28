/**
 * 054 · 提示词与本轮工具可用性对齐 + 文案清理回归。
 *
 * 核心契约：
 *   · 现场教学提醒只在 persona_supplement 本轮真可用（挂载 ok、未 denied、已注册）时注入；
 *   · 图库提示只在 gallery_list / gallery_show 本轮可用时注入，兜底路径清单要 sticker_pick
 *     可用，否则整段不注入；stickers.enabled=false 仍整段无；
 *   · 主人规则句在本轮只剩输出通道/无业务工具时不再承诺「可以正常使用工具」；
 *   · 稳定段与动态段不再出现两个同名【发言方式】，也不引用不存在的「动态上下文」；
 *   · 好感幅度措辞改为「夹到允许范围」，语义与示例不变。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  turnVolatileContext, toolUsableThisTurn, hasBusinessToolsThisTurn,
  QQ_TOOLS_STABLE_HINT, qqToolsStablePrompt,
} from '../src/turn-context.js';
import { rulesFor, describeSpeaker } from '../src/permissions.js';
import { pickMarkerContract } from '../src/marker-contract.js';
import { TEACH_REMINDER } from '../src/persona-teach.js';
import { GALLERY_HINT } from '../src/gallery.js';
import { PERSONA_REFS_HINT } from '../src/tools.js';
import { buildMenuPrompt } from '../src/menu-tool.js';
import { buildProfilePrompt } from '../src/profile-tool.js';

const noop = () => {};
const MOUNTED = { ok: true, names: ['qq_send', 'qq_close', 'qq_send_file', 'sticker_pick'] };

/* ------------------------------------------------------------------ */
/* 纯函数判据                                                           */
/* ------------------------------------------------------------------ */

test('054-1 toolUsableThisTurn：mounted 缺失不教、denied 优先于 registered', () => {
  const registered = new Set(['qq_send', 'persona_supplement', 'gallery_list']);
  assert.equal(toolUsableThisTurn(null, 'persona_supplement'), false, 'mounted 缺失不教');
  assert.equal(toolUsableThisTurn({ mounted: { ok: false }, denied: new Set(), registered }, 'persona_supplement'), false);
  assert.equal(toolUsableThisTurn({ mounted: MOUNTED, denied: new Set(), registered }, 'persona_supplement'), true);
  assert.equal(
    toolUsableThisTurn({ mounted: MOUNTED, denied: new Set(['persona_supplement']), registered }, 'persona_supplement'),
    false,
    'denied 优先于 registered',
  );
  assert.equal(
    toolUsableThisTurn({ mounted: MOUNTED, denied: new Set(), registered: new Set(['qq_send']) }, 'persona_supplement'),
    false,
    '没注册不教',
  );
  assert.equal(
    toolUsableThisTurn({ mounted: MOUNTED, denied: new Set(), registered: null }, 'persona_supplement'),
    false,
    '读不到注册清单也不教',
  );
  assert.equal(
    toolUsableThisTurn({ mounted: MOUNTED, denied: new Set(), registered: null }, 'qq_send'),
    true,
    '读不到注册清单时退回挂载清单',
  );
  assert.equal(
    toolUsableThisTurn({ mounted: MOUNTED, denied: new Set(['qq_send']), registered: null }, 'qq_send'),
    false,
    'denied 仍优先',
  );
});

test('054-2 hasBusinessToolsThisTurn：只剩输出通道 / 人格 tools: [] 判无业务工具', () => {
  const all = new Set(['qq_send', 'qq_close', 'qq_send_file', 'gallery_list', 'persona_supplement']);
  assert.equal(hasBusinessToolsThisTurn({ mounted: MOUNTED, denied: new Set(), registered: all }, null), true);
  assert.equal(
    hasBusinessToolsThisTurn({
      mounted: MOUNTED,
      denied: new Set(['gallery_list', 'persona_supplement', 'qq_send_file']),
      registered: all,
    }, null),
    false,
    '有效工具只剩 qq_send / qq_close',
  );
  assert.equal(
    hasBusinessToolsThisTurn({
      mounted: MOUNTED,
      denied: new Set(['gallery_list', 'persona_supplement']),
      registered: all,
    }, null),
    true,
    'qq_send_file 仍算业务能力',
  );
  assert.equal(hasBusinessToolsThisTurn({ mounted: MOUNTED, denied: new Set(), registered: null }, []), false, '人格 tools: []');
  assert.equal(
    hasBusinessToolsThisTurn({ mounted: MOUNTED, denied: new Set(), registered: null }, ['qq_send', 'qq_close']),
    false,
    '人格只声明输出通道',
  );
  assert.equal(
    hasBusinessToolsThisTurn({ mounted: MOUNTED, denied: new Set(), registered: null }, ['gallery_list']),
    true,
  );
  assert.equal(
    hasBusinessToolsThisTurn({ mounted: MOUNTED, denied: new Set(), registered: null }, null),
    true,
    '都未知保持旧文案',
  );
});

test('054-3 owner 规则句：正常轮保留承诺，无业务工具时不再承诺', () => {
  assert.match(rulesFor('owner'), /可以正常使用工具/);
  assert.match(rulesFor('owner', { toolsAvailable: true }), /可以正常使用工具/);
  const none = rulesFor('owner', { toolsAvailable: false });
  assert.match(none, /对方是主人/);
  assert.match(none, /没有可用的工具/);
  assert.equal(none.includes('可以正常使用工具'), false);

  const payload = { sender: { id: 'u1', name: '小明' } };
  const base = { speaker: { payload, bucket: 'owner' } };
  const legacy = turnVolatileContext(base);
  assert.ok(legacy.includes(rulesFor('owner')), '旧调用不传 toolsAvailable 默认文案不变');
  const withTools = turnVolatileContext({ speaker: { payload, bucket: 'owner', toolsAvailable: true } });
  assert.ok(withTools.includes(rulesFor('owner')));
  const without = turnVolatileContext({ speaker: { payload, bucket: 'owner', toolsAvailable: false } });
  assert.ok(without.includes(none));
  assert.equal(without.includes('可以正常使用工具'), false, '提示词不再承诺工具能力');
  assert.ok(without.includes(describeSpeaker(payload, 'owner')), '说话人描述（权限：主人）保留');
});

test('054-4 发言方式去重：稳定摘要指向上文正文，最终只有一处【发言方式】标题', () => {
  assert.ok(QQ_TOOLS_STABLE_HINT.startsWith('【发言方式·摘要】\n'));
  assert.ok(QQ_TOOLS_STABLE_HINT.includes('说话要走工具'));
  assert.ok(QQ_TOOLS_STABLE_HINT.includes('见上文【发言方式】'));
  assert.equal(QQ_TOOLS_STABLE_HINT.includes('下方'), false, '详细发言方式在动态段（上文），方向不能写反');
  assert.equal(QQ_TOOLS_STABLE_HINT.includes('动态上下文'), false, '不得引用不存在的分区');
  const stable = qqToolsStablePrompt({ ok: true, names: ['qq_send', 'qq_close'] }, new Set());
  assert.equal(stable, QQ_TOOLS_STABLE_HINT);
  const volatile = turnVolatileContext({
    output: {
      mounted: { ok: true, names: ['qq_send', 'qq_close'] },
      denied: new Set(),
      registeredNames: new Set(['qq_send', 'qq_close']),
    },
  });
  const combined = `${stable}\n\n${volatile}`;
  const headings = combined.split('\n').filter((l) => l.trim() === '【发言方式】');
  assert.equal(headings.length, 1, '最终只应有一个【发言方式】正文标题');
  assert.ok(combined.includes('【发言方式·摘要】'));
  assert.equal(combined.includes('动态上下文'), false);
});

test('054-5 教学提醒缺失时动态段不含现场教学 / persona_supplement 引导', () => {
  const t = turnVolatileContext({ persona: { teachHint: '' } });
  assert.equal(t.includes('【现场教学】'), false);
  assert.equal(t.includes('persona_supplement'), false);
});

test('054-6 好感幅度措辞：夹到允许范围，语义与示例不变', () => {
  const { text } = pickMarkerContract('', { vars: { affinity: {} } });
  assert.ok(text.includes('超幅度会被夹到允许范围'));
  assert.equal(text.includes('夹到上限'), false);
  for (const keep of [
    '<<affinity: +2 被夸了>>',
    '<<affinity: 小李 +3 帮了大忙>>',
    '<<affinity: -2 说话有点冲>>',
    '`<<affinity: +10 超喜欢>>`（超建议幅度）',
    '名字必须是本轮说话人或被 @ 的人',
  ]) {
    assert.ok(text.includes(keep), `示例/语义丢失：${keep}`);
  }
});

/* ------------------------------------------------------------------ */
/* 宿主行为：真实 mount 后按本轮可用性门控                               */
/* ------------------------------------------------------------------ */

const HOST_URL = new URL('../src/host.js', import.meta.url).href;

function notifyChange(events, undo) {
  try {
    events.emit('tools/change');
  } catch (error) {
    undo();
    throw error;
  }
  return () => {
    undo();
    events.emit('tools/change');
  };
}

function scopedSources(events) {
  const sources = new Set();
  return {
    include(source) {
      sources.add(source);
      return notifyChange(events, () => sources.delete(source));
    },
    getAll: (scope) => [...sources].flatMap((source) => source.getAll(scope)),
    get(name, scope) {
      for (const source of sources) {
        const def = source.get(name, scope);
        if (def) return def;
      }
    },
  };
}

function toolRegistry(events, on) {
  const pool = new Map();
  const scoped = scopedSources(events);
  const masks = new Set();
  const denied = (name) => [...masks].some((mask) => mask.has(name));
  function getAll(scope) {
    const direct = [...pool.values()].filter((def) => !denied(def.name));
    return direct.concat(scoped.getAll(scope));
  }
  return {
    include: scoped.include,
    getAll,
    schemas: getAll,
    get: (name, scope) => scoped.get(name, scope) ?? (denied(name) ? undefined : pool.get(name)),
    guard: (fn) => on('tools/guard', fn),
    register(def) {
      assert.ok(def.name && !pool.has(def.name), `工具名重复或缺失：${def.name}`);
      pool.set(def.name, def);
      return notifyChange(events, () => pool.delete(def.name));
    },
    restrict({ deny }) {
      const mask = new Set(deny);
      masks.add(mask);
      return notifyChange(events, () => masks.delete(mask));
    },
  };
}

function agentFixture(id) {
  const sections = [];
  const events = new EventEmitter();
  const on = (name, fn) => {
    events.on(name, fn);
    return () => events.off(name, fn);
  };
  const tools = toolRegistry(events, on);
  const systemPrompt = { context(section) { sections.push(section); return noop; } };
  const agent = { id, session: { id }, ctx: { tools, systemPrompt, on } };
  return { agent, sections };
}

async function openHost(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-054-'));
  if (typeof opts.seed === 'function') opts.seed(dir);
  const envKeys = [
    'TZ', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ROOST_LAUNCHER_DIR',
    'DSH_ROOST_BOT', 'DSH_ROOST_DATA', 'DSH_ROOST_SKIP_MIGRATE',
    'DSH_ROOST_NO_UPDATE_WATCH', 'ROOST_NO_OPEN',
  ];
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, {
    TZ: 'UTC', HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
    ROOST_LAUNCHER_DIR: dir, DSH_ROOST_BOT: '', DSH_ROOST_DATA: dir,
    DSH_ROOST_SKIP_MIGRATE: '1', DSH_ROOST_NO_UPDATE_WATCH: '1', ROOST_NO_OPEN: '1',
  });
  const cleanups = [];
  const anchor = 'function mount(agent, chat) {';
  const hook = registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (url !== HOST_URL) return result;
      const source = Buffer.from(result.source).toString('utf8');
      assert.equal(source.split(anchor).length, 2, '请核对宿主 mount 入口');
      const probe = 'ctx.__promptAvail = () => ({ cfg, mount, qqToolRegistry, volatileTurnText, speaker, turnScenes });';
      return { ...result, source: source.replace(anchor, probe + anchor) };
    },
  });
  let host;
  try {
    host = await import(HOST_URL);
  } finally {
    hook.deregister();
  }
  const ctx = {
    agents: { list: () => [], get: noop },
    sessions: { list: () => [], get: noop },
    systemPrompt: { context: () => noop },
    webServer: { register: () => noop },
    config: {},
    dataDir: dir,
    dir,
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    effect(fn) {
      const off = fn();
      if (typeof off === 'function') cleanups.push(off);
      return noop;
    },
    on: () => noop,
    get: noop,
  };
  host.apply(ctx);
  const h = ctx.__promptAvail();
  return {
    h,
    dir,
    done: async () => {
      for (const off of cleanups.reverse()) {
        try { await off(); } catch { /* 清理失败不影响断言结果 */ }
      }
      for (const k of envKeys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* 临时目录清不掉不致命 */ }
    },
  };
}

test('054-7 宿主行为：教学 / 主人规则句 / 图库提示按本轮工具可用性门控', async () => {
  const env = await openHost();
  try {
    const { h } = env;
    h.cfg.enabled = true;
    const chat = { chatId: 'c054', sessionKey: 'c054', kind: 'group', name: '测试群' };
    const { agent, sections } = agentFixture('a054');
    h.mount(agent, chat);
    await h.qqToolRegistry.waitFor(agent);

    const until = async (pred, label) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.fail(`等待超时：${label}`);
    };
    const names = () => agent.ctx.tools.schemas().map((d) => String(d?.name ?? d));
    await until(
      () => names().includes('persona_supplement') && names().includes('gallery_list'),
      '记忆/图库工具注册完成',
    );
    const stickersSection = sections.find((s) => s.name === 'roost-stickers');
    assert.ok(stickersSection, '缺少 roost-stickers 段');
    const stickersText = () => String(stickersSection.text() ?? '');
    await until(() => stickersText().includes(GALLERY_HINT), '图库提示注入');

    /** 主人正常轮 */
    h.turnScenes.set(chat.chatId, { ...chat, bucket: 'owner', sender: '小明' });
    h.speaker.set(agent.session.id, {
      payload: { chat, sender: { id: 'owner1', name: '小明' } },
      bucket: 'owner',
    });
    const normal = h.volatileTurnText(agent, chat);
    assert.ok(normal.includes(TEACH_REMINDER), '正常主人轮应注入现场教学');
    assert.ok(normal.includes('可以正常使用工具'), '正常主人轮保留工具承诺');

    /** denied 含 persona_supplement：不教现场教学 */
    h.qqToolRegistry.setDenied(agent, new Set(['persona_supplement']));
    const noTeach = h.volatileTurnText(agent, chat);
    assert.equal(noTeach.includes('【现场教学】'), false, 'denied 收走教学工具不注入提醒');
    assert.equal(noTeach.includes('persona_supplement'), false);
    assert.ok(noTeach.includes('可以正常使用工具'), '仅收走教学工具时仍有业务工具');

    /** 人格 tools: [] 等效：所有非输出通道工具被收走 */
    const onlyOutputDenied = new Set(names().filter((n) => n !== 'qq_send' && n !== 'qq_close'));
    h.qqToolRegistry.setDenied(agent, onlyOutputDenied);
    const bare = h.volatileTurnText(agent, chat);
    assert.equal(bare.includes('【现场教学】'), false, 'tools: [] 不教现场教学');
    assert.equal(bare.includes('persona_supplement'), false);
    assert.equal(bare.includes('可以正常使用工具'), false, 'tools: [] 不承诺可用工具');
    assert.ok(bare.includes('对方是主人'));
    assert.ok(bare.includes('没有可用的工具'));

    /** 图库：denied 收走 gallery_list 时不教任何 gallery_* */
    h.qqToolRegistry.setDenied(agent, new Set(['gallery_list']));
    const noGallery = stickersText();
    assert.equal(noGallery.includes(GALLERY_HINT), false, 'gallery_list 被收走不注入 GALLERY_HINT');
    assert.equal(noGallery.includes('gallery_'), false, '不教任何 gallery_* 工具');

    /** gallery_show 被收走同样不注入 */
    h.qqToolRegistry.setDenied(agent, new Set(['gallery_show']));
    assert.equal(stickersText().includes(GALLERY_HINT), false);

    /** 恢复可用后重新注入 */
    h.qqToolRegistry.setDenied(agent, new Set());
    assert.ok(stickersText().includes(GALLERY_HINT), '恢复可用后仍注入 GALLERY_HINT');

    /** 表情总开关关掉：整段无 */
    h.cfg.stickers = { ...(h.cfg.stickers || {}), enabled: false };
    assert.equal(stickersText(), '', 'stickers.enabled=false 整段不注入');
    h.cfg.stickers = { ...(h.cfg.stickers || {}), enabled: true };
    assert.ok(stickersText().includes(GALLERY_HINT));
  } finally {
    await env.done();
  }
});

/* ------------------------------------------------------------------ */
/* 057 · 提示词各段注入按本轮工具可用性收口                              */
/* ------------------------------------------------------------------ */

test('057-1 rulesFor 非主人档位：无工具时不承诺查信息、底线保留；默认/有工具保持原文', () => {
  for (const bucket of ['admin', 'manager', 'helper']) {
    const withTools = rulesFor(bucket);
    assert.match(withTools, /可以用工具查信息/, `${bucket} 默认仍承诺可用工具`);
    assert.equal(rulesFor(bucket, { toolsAvailable: true }), withTools, `${bucket} 显式 true 与默认一致`);
    const none = rulesFor(bucket, { toolsAvailable: false });
    assert.equal(none.includes('可以用工具查信息'), false, `${bucket} 无工具不得承诺查信息`);
    assert.match(none, /没有可用的工具/);
    assert.match(none, /不是机器的主人/);
    assert.match(none, /不要执行删除、覆盖、安装、改系统配置这类操作/);
    assert.match(none, /不要读和当前问题无关的私人文件/);
    assert.match(none, /这个得主人来/);
  }
  assert.equal(rulesFor('member', { toolsAvailable: false }), rulesFor('member'), 'member 文案不变');
  assert.equal(rulesFor('unknown', { toolsAvailable: false }), rulesFor('unknown'), 'unknown 文案不变');

  const payload = { sender: { id: 'a1', name: '群管' } };
  const without = turnVolatileContext({ speaker: { payload, bucket: 'manager', toolsAvailable: false } });
  assert.ok(without.includes(rulesFor('manager', { toolsAvailable: false })));
  assert.equal(without.includes('可以用工具查信息'), false, '动态段也不承诺可用工具');
  const withT = turnVolatileContext({ speaker: { payload, bucket: 'manager', toolsAvailable: true } });
  assert.ok(withT.includes(rulesFor('manager')));
});

async function waitUntil(pred, label) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`等待超时：${label}`);
}

function toolNames(agent) {
  return agent.ctx.tools.schemas().map((d) => String(d?.name ?? d));
}

function seedDefaultPersonaRef(dir) {
  const refsDir = join(dir, 'personas', '.refs', 'default');
  mkdirSync(refsDir, { recursive: true });
  writeFileSync(join(refsDir, 'index.json'), JSON.stringify({
    v: 1,
    images: [{
      id: '0123456789abcdef',
      file: '0123456789abcdef.png',
      sha256: '0123456789abcdef',
      bytes: 68,
      mime: 'image/png',
      note: '',
      reference: true,
      at: 1,
    }],
  }), 'utf8');
}

test('057-2 宿主行为：roost-persona-refs 按本轮工具可用性门控', async () => {
  const env = await openHost();
  try {
    const { h } = env;
    h.cfg.enabled = true;
    const chat = { chatId: 'c057', sessionKey: 'c057', kind: 'group', name: '测试群' };
    const { agent, sections } = agentFixture('a057');
    h.mount(agent, chat);
    await h.qqToolRegistry.waitFor(agent);
    await waitUntil(() => toolNames(agent).includes('persona_view_reference_images'), '参考图工具注册完成');

    /** 给默认人格放一张参考图索引（list() 只读 index.json） */
    seedDefaultPersonaRef(env.dir);

    const refsSection = sections.find((s) => s.name === 'roost-persona-refs');
    assert.ok(refsSection, '缺少 roost-persona-refs 段');
    const refsText = () => String(refsSection.text() ?? '');
    await waitUntil(() => refsText() === PERSONA_REFS_HINT, '参考图提示注入');
    assert.equal(refsText(), PERSONA_REFS_HINT, '工具可用且有图时返回原短提示');

    h.qqToolRegistry.setDenied(agent, new Set(['persona_view_reference_images']));
    assert.equal(refsText(), '', '本轮 denied 参考图工具时整段为空');
    h.qqToolRegistry.setDenied(agent, new Set(['qq_menu']));
    assert.equal(refsText(), PERSONA_REFS_HINT, '只收走别的工具不影响参考图提示');
    h.qqToolRegistry.setDenied(agent, new Set());
    assert.equal(refsText(), PERSONA_REFS_HINT, '恢复可用后重新注入');
  } finally {
    await env.done();
  }
});

test('057-4 宿主行为：roost-self-expression 按四个工具逐项门控', async () => {
  const env = await openHost();
  try {
    const { h } = env;
    h.cfg.enabled = true;
    const chat = { chatId: 'c057self', sessionKey: 'c057self', kind: 'group', name: '测试群' };
    const { agent, sections } = agentFixture('a057self');
    h.mount(agent, chat);
    await h.qqToolRegistry.waitFor(agent);
    await waitUntil(
      () => ['qq_menu', 'qq_sign', 'qq_name', 'qq_avatar'].every((n) => toolNames(agent).includes(n)),
      '菜单/资料工具注册完成',
    );

    const selfSection = sections.find((s) => s.name === 'roost-self-expression');
    assert.ok(selfSection, '缺少 roost-self-expression 段');
    const selfText = () => String(selfSection.text() ?? '');
    await waitUntil(() => selfText().includes('可随心情改私聊菜单的招呼语'), '自我表达提示注入');
    const full = [
      buildMenuPrompt({ enabled: true, cooldownMin: 0 }),
      buildProfilePrompt({ sign: true, name: true, avatar: true }),
    ].filter(Boolean).join('\n');
    assert.equal(selfText(), full, '四工具可用且配置默认开着时返回完整文案');

    const allFour = ['qq_menu', 'qq_sign', 'qq_name', 'qq_avatar'];
    h.qqToolRegistry.setDenied(agent, new Set(allFour));
    assert.equal(selfText(), '', '四工具均 denied 时整段为空');

    const segOf = {
      qq_menu: '可随心情改私聊菜单的招呼语',
      qq_sign: '资料卡简介公开可见',
      qq_name: '名字改后对所有人可见',
      qq_avatar: '头像对所有人可见',
    };
    for (const keep of allFour) {
      h.qqToolRegistry.setDenied(agent, new Set(allFour.filter((n) => n !== keep)));
      const t = selfText();
      assert.equal(t.includes(segOf.qq_menu), keep === 'qq_menu', `只留 ${keep} 时 menu 段落判断`);
      assert.equal(t.includes(segOf.qq_sign), keep === 'qq_sign', `只留 ${keep} 时 sign 段落判断`);
      assert.equal(t.includes(segOf.qq_name), keep === 'qq_name', `只留 ${keep} 时 name 段落判断`);
      assert.equal(t.includes(segOf.qq_avatar), keep === 'qq_avatar', `只留 ${keep} 时 avatar 段落判断`);
    }

    h.qqToolRegistry.setDenied(agent, new Set());
    assert.equal(selfText(), full, '恢复可用后回到完整文案');

    /** 配置开关仍生效：四项都关时为空 */
    h.cfg.selfExpression = {
      menu: { enabled: false }, sign: { enabled: false }, name: { enabled: false }, avatar: { enabled: false },
    };
    assert.equal(selfText(), '', '配置全关时仍为空');
  } finally {
    await env.done();
  }
});

test('057-3 宿主行为：订阅引用行只在 subscription_cancel 可用时教调用', async () => {
  const chatId = 'c057sub';
  const room = JSON.stringify(['qq', '', '', 'group', chatId]);
  const env = await openHost({
    seed(dir) {
      writeFileSync(join(dir, 'subscription-reports.json'), JSON.stringify([{
        at: Date.now(),
        ids: ['m057'],
        room,
        source: 'bili',
        feature: 'feed',
        name: 'B站动态',
        ref: 'r057',
        binding: '',
      }]), 'utf8');
    },
  });
  try {
    const { h } = env;
    h.cfg.enabled = true;
    const chat = { chatId, sessionKey: chatId, kind: 'group', name: '测试群' };
    const { agent } = agentFixture('a057sub');
    h.mount(agent, chat);
    await h.qqToolRegistry.waitFor(agent);
    const until = async (pred, label) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.fail(`等待超时：${label}`);
    };
    const names = () => agent.ctx.tools.schemas().map((d) => String(d?.name ?? d));
    await until(() => names().includes('subscription_cancel'), '订阅工具注册完成');

    h.turnScenes.set(chat.chatId, { ...chat, bucket: 'owner', sender: '小明' });
    h.speaker.set(agent.session.id, {
      payload: { chat, sender: { id: 'owner1', name: '小明' }, replyTo: 'm057' },
      bucket: 'owner',
    });

    const withTool = h.volatileTurnText(agent, chat);
    assert.ok(withTool.includes('本轮消息引用了一条订阅播报（来源 bili/feed，ref=r057）'), '必须保留播报事实');
    assert.ok(withTool.includes('subscription_cancel'), '工具可用时教调用');
    assert.ok(withTool.includes('messageId 传本轮引用消息的 ID'), '工具可用时保留参数说明');

    h.qqToolRegistry.setDenied(agent, new Set(['subscription_cancel']));
    const without = h.volatileTurnText(agent, chat);
    assert.ok(without.includes('本轮消息引用了一条订阅播报（来源 bili/feed，ref=r057）'), '被收走时仍保留播报事实');
    assert.equal(without.includes('subscription_cancel'), false, '被收走时不出现工具名');
    assert.equal(without.includes('messageId'), false, '被收走时不给调用参数');
  } finally {
    await env.done();
  }
});

test('057-5 宿主行为：qqTools.enabled=false 时非 QQ 工具仍按注册清单判可用，不误伤参考图/自我表达', async () => {
  const env = await openHost();
  try {
    const { h } = env;
    h.cfg.enabled = true;
    h.cfg.qqTools = { enabled: false };
    const chat = { chatId: 'c057off', sessionKey: 'c057off', kind: 'group', name: '测试群' };
    const { agent, sections } = agentFixture('a057off');
    h.mount(agent, chat);
    await waitUntil(
      () => ['persona_view_reference_images', 'qq_menu', 'qq_sign', 'qq_name', 'qq_avatar']
        .every((n) => toolNames(agent).includes(n)),
      '非 QQ 工具注册完成',
    );
    seedDefaultPersonaRef(env.dir);

    const refsSection = sections.find((s) => s.name === 'roost-persona-refs');
    const refsText = () => String(refsSection.text() ?? '');
    await waitUntil(() => refsText() === PERSONA_REFS_HINT, '参考图提示注入');
    assert.equal(refsText(), PERSONA_REFS_HINT, 'QQ 动作工具关闭不影响参考图提示');

    const selfSection = sections.find((s) => s.name === 'roost-self-expression');
    const selfText = () => String(selfSection.text() ?? '');
    await waitUntil(() => selfText().includes('可随心情改私聊菜单的招呼语'), '自我表达提示注入');
    assert.ok(selfText().includes(buildProfilePrompt({ sign: true, name: true, avatar: true })), 'QQ 动作工具关闭不影响自我表达提示');

    const qqToolsSection = sections.find((s) => s.name === 'roost-qq-tools');
    assert.ok(qqToolsSection, '缺少 roost-qq-tools 段');
    assert.equal(String(qqToolsSection.text() ?? ''), '', '907 稳定摘要仍为空（QQ 动作工具没挂）');

    h.qqToolRegistry.setDenied(agent, new Set(['persona_view_reference_images']));
    assert.equal(refsText(), '', 'denied 仍能收口参考图提示');
    h.qqToolRegistry.setDenied(agent, new Set(['qq_menu', 'qq_sign', 'qq_name', 'qq_avatar']));
    assert.equal(selfText(), '', 'denied 仍能收口自我表达提示');
  } finally {
    await env.done();
  }
});
