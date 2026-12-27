// 029 · 接话判定面板重画（按 V2 形态的新配置面）
//
// 盯住三件事：
//   1. 新契约的键与控件都在（首屏旋钮 / 触发方式 / 高级折叠 / 迁移提示 / 决策链映射）；
//   2. 旧判据键名在面板源码与产物里彻底下架（测试会扫）；
//   3. 按群 / 按频道覆写只剩 4 个键，决策链枚举映射是可直接单测的纯函数。

import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ROOT = new URL('../', import.meta.url);
const readSrc = (p) => readFileSync(new URL(p, ROOT), 'utf8');
const clientTs = readClientSource('client-src/client.ts');
const clientJs = readSrc('client/client.js');

/** 与 client-render.test.js 同款的极简 React 替身，只够把组件跑起来 */
function makeReact() {
  const hooks = []
  let i = 0
  return {
    reset() { i = 0; hooks.length = 0 },
    React: {
      createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      useState: (init) => {
        const k = i++
        if (!(k in hooks)) hooks[k] = typeof init === 'function' ? init() : init
        return [hooks[k], (v) => { hooks[k] = v }]
      },
      useEffect: () => { i++ },
      useCallback: (fn) => { i++; return fn },
      useRef: (v) => { const k = i++; if (!(k in hooks)) hooks[k] = { current: v }; return hooks[k] },
      Fragment: 'fragment',
    },
  }
}

function loadClient(react) {
  const src = readSrc('client/client.js')
  let mod = null
  const win = {
    __ModuleLoader__: { load: (cfg) => { mod = cfg.factory((name) => (name === 'react' ? react : {})) } },
  }
  // eslint-disable-next-line no-new-func
  new Function('window', src)(win)
  return mod
}

function flattenTree(tree) {
  const flat = []
  ;(function walk(n) {
    if (!n || typeof n !== 'object') return
    if (Array.isArray(n)) { n.forEach(walk); return }
    flat.push(n)
    walk(n.props?.children)
  })(tree)
  return flat
}

function renderPanel(mod) {
  const config = {
    roostHost: {
      decide: {
        policy: { proactiveEnabled: true, engagedEnabled: null, interjectChance: 0.22 },
        triggers: { private: true, mention: true, quote: true, name: true, poke: false },
        responseMode: 'chat', ignoreWords: ['/'], wakeWords: [],
        overrides: {}, merge: { waitSec: 1.5, maxSec: 10, adaptive: true },
        _migrated: { at: '2026-12-26T00:00:00.000Z', cleared: ['interests', 'minRelevance'] },
      },
    },
    chat: {}, group: {},
  }
  return mod.GroupChatTab({
    config, saveCfg: async () => ({ ok: true }), saveAll: async () => ({ ok: true }),
    toast: () => {}, setTab: () => {}, chats: [],
  })
}

test('029 面板源码含新契约全部键名', () => {
  for (const key of [
    'proactiveEnabled', 'engagedEnabled', 'interjectChance', 'quietHours',
    'triggers', 'responseMode', 'ignoreWords', 'wakeWords',
    'policy', '_migrated', 'overrides', 'mustMaxPerHour', 'ignoreAtOthers',
    'burstMax', 'burstWindowSec', 'cooldownSec', 'maxPerHour', 'engagedMax',
    'guestQuietFrom', 'guestQuietTo', 'adaptive',
  ]) {
    assert.ok(clientTs.includes(key), `client-src/client.ts 缺新键「${key}」`)
  }
  assert.ok(clientTs.includes('put({ roostHost: { decide: { merge: { [k]: v } } } })'),
    '自适应等待要走 roostHost.decide.merge')
  assert.ok(clientTs.includes('put({ roostHost: { decide: { policy: { [k]: v } } } })'),
    'policy 字段要写到 roostHost.decide.policy')
  assert.ok(clientTs.includes('put({ roostHost: { decide: { triggers: { [k]: v } } } })'),
    '触发开关要写到 roostHost.decide.triggers')
})

/**
 * 截取 decide / 群聊策略相关区段（源码与产物共用同一组锚点）：
 *   1. 群聊策略常量与卡片：RESPONSE_MODE_OPTIONS → CH_SECTIONS（含 OV_FIELDS、GroupChatTab、ChannelPolicyTab）；
 *   2. 配置说明：roostHost 帮助条 → chat 帮助条（含 decide / responseMode / group 说明）。
 * 不再对整份文件做无差别 includes——autotelic 卡的 quietStartHour/quietEndHour 是独立功能的合法键，
 * 由下面的字面量断言单独盯住。
 */
function decideRegions(text, file) {
  const cut = (from, to, label, minLen) => {
    const s = text.indexOf(from)
    assert.ok(s >= 0, `${file} 缺区段起点「${from}」（${label}）`)
    const e = text.indexOf(to, s)
    assert.ok(e > s, `${file} 缺区段终点「${to}」（${label}）`)
    const region = text.slice(s, e)
    assert.ok(region.length > minLen, `${file} 的${label}区段异常偏短（${region.length} 字符）`)
    return region
  }
  return [
    ['群聊策略面板', cut('const RESPONSE_MODE_OPTIONS', 'const CH_SECTIONS = [', '群聊策略面板', 5000)],
    ['配置说明', cut("['roostHost', '直连 roost'", "['chat', '会话'", '配置说明', 300)],
  ]
}

test('029 面板源码不再出现已下架的旧键名', () => {
  for (const gone of [
    'interruptChance', 'minRelevance', 'minRecentMessages', 'activeWindowSec',
    'quietStartHour', 'maxRepliesPerMin', 'shortAskMustReply', 'replyToMe',
    'windowMin', 'memberFilter', 'responseModes', 'responseDefault',
    'engageMin', 'engagedMaxTurns', 'interests',
  ]) {
    for (const [file, text] of [['client-src/client.ts', clientTs], ['client/client.js', clientJs]]) {
      for (const [label, region] of decideRegions(text, file)) {
        assert.ok(!region.includes(gone), `${file} 的${label}区段仍含旧键「${gone}」`)
      }
    }
  }
  const rmBlock = clientTs.slice(clientTs.indexOf('const RESPONSE_MODE_OPTIONS'), clientTs.indexOf('const RESPONSE_MODE_OPTIONS') + 400)
  assert.ok(!rmBlock.includes('observe'), '响应模式选项里不该再有 observe')
  assert.ok(!clientTs.includes('只旁听'), '旧响应模式文案「只旁听」已下架')
  assert.ok(!clientTs.includes("['observe'"), "响应模式选项不再出现 ['observe'")
  assert.ok(!clientTs.includes("n: '01', title: '话题与群活跃度'"), '旧话题卡已下架')
})

test('029 autotelic 安静时段键保持字面量（不再为旧键扫描做拼接）', () => {
  assert.ok(clientTs.includes('c.quietStartHour'), 'autotelic 卡要直接读 c.quietStartHour')
  assert.ok(clientTs.includes('c.quietEndHour'), 'autotelic 卡要直接读 c.quietEndHour')
  assert.ok(clientTs.includes('patch({ quietStartHour:'), 'autotelic 卡要直接写 quietStartHour')
  assert.ok(clientTs.includes('patch({ quietEndHour:'), 'autotelic 卡要直接写 quietEndHour')
  assert.ok(clientTs.includes('c.quietStartHour === c.quietEndHour'), '起止相同提示要直接比较两个字面量键')
  assert.ok(!clientTs.includes("['quiet', 'Start', 'Hour']"), 'client-src/client.ts 不该再用 join 拼接 quietStartHour')
  assert.ok(!clientTs.includes("['quiet', 'End', 'Hour']"), 'client-src/client.ts 不该再用 join 拼接 quietEndHour')
  assert.ok(clientJs.includes('quietStartHour') && clientJs.includes('quietEndHour'),
    '产物 client/client.js 要含 autotelic 安静时段字面量键')
  assert.ok(!clientJs.includes("['quiet', 'Start', 'Hour']") && !clientJs.includes("['quiet', 'End', 'Hour']"),
    '产物 client/client.js 不该再有安静时段键的拼接写法')
})

test('029 覆写只保留 4 个键，群/频道共用同一份字段表', () => {
  const start = clientTs.indexOf('const OV_FIELDS = [')
  assert.ok(start >= 0, '缺 OV_FIELDS')
  const end = clientTs.indexOf('\n    ]', start)
  assert.ok(end > start, 'OV_FIELDS 没找到结尾')
  const block = clientTs.slice(start, end)
  const keys = [...block.matchAll(/key:\s*'([^']+)'/g)].map((m) => m[1])
  assert.deepEqual(keys, ['proactiveEnabled', 'engagedEnabled', 'interjectChance', 'responseMode'],
    '覆写只允许 4 个键，顺序固定')
  assert.ok(!block.includes('quietStartHour') && !block.includes('mode'), '旧覆写键已清掉')

  assert.ok(clientTs.includes('decide: { ...decide, overrides: rest }'), '按群覆写要落到 decide.overrides')
  assert.ok(clientTs.includes('guild: { ...(config.guild || {}), overrides: next }'),
    '按频道覆写仍是 guild.overrides（040：整份保存带完整配置）')
  assert.equal((clientTs.match(/OV_FIELDS\.map/g) || []).length, 2, '按群 / 按频道两处都走 OV_FIELDS')
})

test('029 决策链枚举中文映射：纯函数导出、未知值原样显示', () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  assert.equal(typeof mod.decideEnumLabel, 'function', 'decideEnumLabel 要导出给单测')
  const cases = [
    ['kind', 'direct', '直接叫她'],
    ['kind', 'continue', '接着聊'],
    ['kind', 'candidate', '群友在聊'],
    ['kind', 'ambiguous', '没太看懂'],
    ['kind', 'background', '背景闲聊'],
    ['tier', 'direct', '必回'],
    ['tier', 'continue', '连聊'],
    ['tier', 'interject', '插话'],
    ['decision', 'reply', '接'],
    ['decision', 'skip', '不接'],
    ['decision', 'observe', '旁听'],
    ['decision', 'blocked', '被拦下'],
    ['decision', 'throttled', '被限流'],
  ]
  for (const [group, value, label] of cases) {
    assert.equal(mod.decideEnumLabel(group, value), label, `${group}.${value} 中文标签`)
  }
  assert.equal(mod.decideEnumLabel('kind', 'unknown-kind'), 'unknown-kind', '未知枚举原样显示')
  assert.equal(mod.decideEnumLabel('decision', ''), '', '空值不报错')
  assert.equal(mod.decideEnumLabel('nope', 'x'), 'x', '未知分组原样显示')
})

test('029 首屏：继续回应三态与响应模式三选', () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  const flat = flattenTree(renderPanel(mod))

  const eng = flat.find((n) => n.type?.name === 'Dropdown'
    && JSON.stringify(n.props?.children).includes('跟随插话概率'))
  assert.ok(eng, '缺继续回应三态下拉')
  const engTxt = JSON.stringify(eng)
  for (const opt of ['跟随插话概率', '开', '关']) {
    assert.ok(engTxt.includes(opt), `三态缺「${opt}」`)
  }

  const rmButtons = flat.filter((n) => n.type === 'button'
    && ['正常', '仅扩展模块', '不回复（仍旁听）'].some((t) => JSON.stringify(n.props?.children).includes(t)))
  assert.ok(rmButtons.length >= 3, '响应模式三选按钮要在')
})

test('029 首屏：poke 开关带通道说明', () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  const flat = flattenTree(renderPanel(mod))
  const pokeRow = flat.find((n) => n.type?.name === 'GRow' && n.props?.label === '戳一戳')
  assert.ok(pokeRow, '缺戳一戳开关行')
  assert.ok(String(pokeRow.props?.hint || '').includes('官方通道暂无此事件，开启后待通道支持生效'),
    'poke 开关要标通道说明')
})

test('029 迁移提示与高级折叠：文案、知道了、默认收起', () => {
  assert.ok(clientTs.includes('升级时已停用旧版的接话筛选（话题词/群冷清），这些旧设置不再生效'),
    '迁移提示文案要在')
  assert.ok(clientTs.includes('知道了'), '迁移提示要有「知道了」按钮')
  assert.ok(clientTs.includes("title: '高级（一般不用动）', defaultOpen: false"),
    '高级折叠默认收起且标题写明一般不用动')
  assert.ok(clientTs.includes('自适应等待'), '高级折叠里要有自适应等待')
  assert.ok(clientTs.includes('h(GNum, { value: numOr(policy.mustMaxPerHour, 100)'), '缺必回每小时上限')
})
