// 040 · 面板配置保存修复回归（#237 M1·M2）
//
// 盯住两件事：
//   1. 频道覆写保存必须提交**完整配置**（saveAll 另带 __revision），
//      服务端按 `_schema:2` 归一后 `guild.overrides.interjectChance` 不丢；
//   2. 静默起止小时用本地草稿逐项编辑、保留另一项，点保存成对提交一次，
//      不再在逐项 onBlur 里用旧值覆盖 / 清空。

import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfig, saveConfig, publicConfig } from '../src/config.js';
import { inQuietHours } from '../src/roost-decide.js';

const ROOT = new URL('../', import.meta.url);
const readSrc = (p) => readFileSync(new URL(p, ROOT), 'utf8');

/** 与 client-render.test.js 同款的极简 React 替身（rewind 保留 state） */
function makeReact() {
  const hooks = []
  let i = 0
  return {
    reset() { i = 0; hooks.length = 0 },
    rewind() { i = 0 },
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

/** 遍历元素树（含 props.right / props.children 等所有对象值） */
function walk(node, fn) {
  if (node == null || typeof node !== 'object') return
  if (Array.isArray(node)) { node.forEach((n) => walk(n, fn)); return }
  fn(node)
  for (const v of Object.values(node.props || {})) walk(v, fn)
}

function findBy(node, pred) {
  let hit = null
  walk(node, (n) => { if (!hit && pred(n)) hit = n })
  return hit
}

function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (!node || typeof node !== 'object') return node == null || node === false ? '' : String(node)
  return textOf(node.props?.children)
}

function findRow(raw, label) {
  return findBy(raw, (n) => typeof n.type === 'function' && n.type.name === 'GRow' && n.props?.label === label)
}

/** 频道页「插话概率」行里的 OvField 控件 → 真正产出的 GOvNum */
function ovNumOf(raw, label) {
  const row = findRow(raw, label)
  assert.ok(row, `缺「${label}」这一行`)
  const kids = row.props?.children
  const ctl = Array.isArray(kids) ? kids[0] : kids
  assert.equal(ctl.props.field.kind, 'pct', `「${label}」要走 pct 分派`)
  const ctrl = ctl.type(ctl.props)
  assert.equal(ctrl.type.name, 'GOvNum', 'pct 走数字框')
  return ctrl
}

function channelProps(config, saveAll, saveCfg = async () => ({ ok: true })) {
  return {
    config,
    saveCfg,
    saveAll,
    toast: () => {},
    setTab: () => {},
    chats: [{ chatId: 'guild:G1', kind: 'guild', title: '频道 A' }],
  }
}

test('040 M1：频道覆写保存提交完整配置（含 _schema 与版本标记路径），interjectChance 不丢', async () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  const cfg = {
    server: { port: 17321 },
    persona: { name: '阿璃' },
    guild: { enabled: true, sessionMode: 'guild', intentsPreset: 'basic', overrides: { 'guild:G1': { interjectChance: 0.5 } } },
    roostHost: { decide: { _schema: 2, policy: { interjectChance: 0.22 }, overrides: {} } },
  }
  const calls = []
  const cfgCalls = []
  const props = channelProps(cfg, async (p) => { calls.push(p); return { ok: true } }, async (p) => { cfgCalls.push(p); return { ok: true } })

  rt.reset()
  const raw = mod.ChannelPolicyTab(props)
  ovNumOf(raw, '插话概率').props.onSave(30)

  rt.rewind()
  const btn = findBy(mod.ChannelPolicyTab(props), (n) => n.type === 'button' && textOf(n).includes('保存覆写'))
  assert.ok(btn, '改了字段之后要能点「保存覆写」')
  await btn.props.onClick()

  assert.equal(cfgCalls.length, 0, '整份保存不能退回局部 patch')
  assert.equal(calls.length, 1, '一次保存只发一次整份请求')
  const sent = calls[0]
  assert.equal(sent.server.port, 17321, '完整配置：server 段不能丢')
  assert.equal(sent.persona.name, '阿璃', '完整配置：persona 段不能丢')
  assert.equal(sent.guild.enabled, true, '完整配置：guild 其它字段不能丢')
  assert.equal(sent.guild.sessionMode, 'guild')
  assert.equal(sent.roostHost.decide._schema, 2, '必须带 _schema:2 版本标记，服务端才按新 schema 归一')
  assert.deepEqual(sent.guild.overrides, { 'guild:G1': { interjectChance: 0.3 } }, '面板 30% 落盘 0.3')

  /* 版本标记由 RoostPage.saveAll 统一附加到整份提交上 */
  const src = readClientSource('client-src/client.ts')
  assert.ok(src.includes("post('/config?mode=full', { ...full, __revision: configRev })"), 'saveAll 要带 __revision')
  assert.ok(src.includes('guild: { ...(config.guild || {}), overrides: next }'), '频道覆写保存要展开完整配置')
})

test('040 M1：频道覆写保存失败保留草稿，可重试', async () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  const cfg = {
    guild: { overrides: { 'guild:G1': { interjectChance: 0.5 } } },
    roostHost: { decide: { _schema: 2, policy: {} } },
  }
  const props = channelProps(cfg, async () => ({ ok: false, message: '没存上' }))
  rt.reset()
  ovNumOf(mod.ChannelPolicyTab(props), '插话概率').props.onSave(30)
  rt.rewind()
  const btn = findBy(mod.ChannelPolicyTab(props), (n) => n.type === 'button' && textOf(n).includes('保存覆写'))
  await btn.props.onClick()
  rt.rewind()
  const again = findBy(mod.ChannelPolicyTab(props), (n) => n.type === 'button' && textOf(n).includes('保存覆写'))
  assert.ok(again, '保存失败不能清草稿，要能重试')
})

function groupProps(config, saveCfg) {
  return {
    config, saveCfg, saveAll: async () => ({ ok: true }),
    toast: () => {}, setTab: () => {}, chats: [],
  }
}

/** 从 GroupChatTab 未展开树里取「静默时段」行挂的 QuietHoursRow 元素 */
function findQuietEl(raw) {
  const row = findRow(raw, '静默时段')
  assert.ok(row, '缺「静默时段」行')
  const kids = row.props?.children
  const el = Array.isArray(kids) ? kids[0] : kids
  assert.equal(el?.type?.name, 'QuietHoursRow', '静默时段要交给 QuietHoursRow（草稿 + 成对提交）')
  return el
}

/** 展开 QuietHoursRow 的产出树，取出两个 GNum */
function quietNums(tree) {
  const nums = []
  walk(tree, (n) => { if (typeof n.type === 'function' && n.type.name === 'GNum') nums.push(n) })
  assert.equal(nums.length, 2, '静默时段要正好两个整点输入框')
  return nums
}

function groupCfg(quietHours) {
  return {
    roostHost: {
      decide: {
        _schema: 2,
        policy: { proactiveEnabled: true, engagedEnabled: null, interjectChance: 0.22, quietHours },
        triggers: { private: true, mention: true, quote: true, name: true, poke: false },
        responseMode: 'chat', ignoreWords: ['/'], wakeWords: [],
        overrides: {}, merge: { waitSec: 1.5, maxSec: 10, adaptive: true },
      },
    },
    chat: {}, group: {},
  }
}

test('040 M2：静默起止逐项编辑保留另一项，点保存成对提交一次', async () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  const calls = []
  const onSave = async (pair) => { calls.push(pair); return { ok: true } }

  rt.reset()
  const nums0 = quietNums(mod.QuietHoursRow({ value: [1, 8], disabled: false, onSave }))
  assert.deepEqual([nums0[0].props.value, nums0[1].props.value], [1, 8], '初始取配置值')
  nums0[0].props.onSave(22)
  assert.equal(calls.length, 0, '逐项编辑只改草稿，不能立刻发保存')

  rt.rewind()
  const nums1 = quietNums(mod.QuietHoursRow({ value: [1, 8], disabled: false, onSave }))
  assert.deepEqual([nums1[0].props.value, nums1[1].props.value], [22, 8], '改起点要保留终点')
  nums1[1].props.onSave(7)
  assert.equal(calls.length, 0, '第二项也只改草稿')

  rt.rewind()
  const tree2 = mod.QuietHoursRow({ value: [1, 8], disabled: false, onSave })
  const nums2 = quietNums(tree2)
  assert.deepEqual([nums2[0].props.value, nums2[1].props.value], [22, 7], '两项编辑互不覆盖')
  const btn = findBy(tree2, (n) => n.type === 'button' && textOf(n).includes('保存静默时段'))
  assert.ok(btn, '草稿有改动时出现显式保存按钮')
  await btn.props.onClick()

  assert.equal(calls.length, 1, '成对提交只发一次')
  assert.deepEqual(calls[0], [22, 7], '一次提交成对 [起, 止]')

  /* 保存成功后草稿清空、跟随已保存值 */
  rt.rewind()
  const tree3 = mod.QuietHoursRow({ value: [22, 7], disabled: false, onSave })
  assert.equal(findBy(tree3, (n) => n.type === 'button' && textOf(n).includes('保存静默时段')), null,
    '保存成功后不再显示保存按钮（草稿已清空）')
  assert.deepEqual(quietNums(tree3).map((n) => n.props.value), [22, 7])
})

test('040 M2：群聊页把 quietHours 接到 QuietHoursRow，成对保存写 policy.quietHours', async () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  const calls = []
  const props = groupProps(groupCfg([1, 8]), async (p) => { calls.push(p); return { ok: true } })
  rt.reset()
  const el = findQuietEl(mod.GroupChatTab(props))
  assert.deepEqual(el.props.value, [1, 8], '行组件取 policy.quietHours')
  await el.props.onSave([22, 7])
  assert.deepEqual(calls, [{ roostHost: { decide: { policy: { quietHours: [22, 7] } } } }],
    '成对提交落到 roostHost.decide.policy.quietHours')
})

test('040 M2：越界夹取 0–23、起止相同保留（= 不启用）、保存失败保留草稿', async () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  const calls = []
  const onSave = async (pair) => { calls.push(pair); return { ok: false, message: '没存上' } }
  const row = (value) => mod.QuietHoursRow({ value, disabled: false, onSave })

  rt.reset()
  quietNums(row([1, 8]))[0].props.onSave(-5)
  rt.rewind()
  const t1 = row([1, 8])
  assert.deepEqual(quietNums(t1).map((n) => n.props.value), [0, 8], '下界夹到 0 且保留终点')
  quietNums(t1)[0].props.onSave(99)
  rt.rewind()
  quietNums(row([1, 8]))[1].props.onSave(23)
  rt.rewind()
  const tree = row([1, 8])
  assert.deepEqual(quietNums(tree).map((n) => n.props.value), [23, 23], '越界夹到 23')
  const btn = findBy(tree, (n) => n.type === 'button' && textOf(n).includes('保存静默时段'))
  await btn.props.onClick()
  assert.deepEqual(calls[0], [23, 23], '起止相同照原样成对提交（不启用契约交给判定层）')

  rt.rewind()
  const afterFail = row([1, 8])
  assert.ok(findBy(afterFail, (n) => n.type === 'button' && textOf(n).includes('保存静默时段')),
    '保存失败保留草稿可重试')
  assert.deepEqual(quietNums(afterFail).map((n) => n.props.value), [23, 23])
})

test('040 后端：完整配置整份保存归一后 guild.overrides.interjectChance 与 quietHours 不丢', () => {
  const d = mkdtempSync(join(tmpdir(), 'roost-040-'))
  process.env.DSH_ROOST_DATA = d
  writeFileSync(join(d, 'config.json'), JSON.stringify({
    server: { port: 4321 },
    guild: { overrides: { 'guild:G1': { interjectChance: 0.5 } } },
  }, null, 2), 'utf8')

  const full = publicConfig(loadConfig())
  full.guild.overrides = { 'guild:G1': { proactiveEnabled: true, engagedEnabled: false, interjectChance: 0.3, responseMode: 'modules' } }
  full.roostHost.decide.policy.quietHours = [22, 7]
  saveConfig(full)

  const reloaded = loadConfig()
  assert.equal(reloaded.server.port, 4321, '整份保存后其它段不回落默认')
  assert.deepEqual(reloaded.guild.overrides['guild:G1'], {
    proactiveEnabled: true, engagedEnabled: false, interjectChance: 0.3, responseMode: 'modules',
  }, '频道覆写 4 键完整保留（含 interjectChance）')
  assert.deepEqual(reloaded.roostHost.decide.policy.quietHours, [22, 7], '静默起止成对落盘')

  /* 起止相同：原样保留，判定层按「不启用」处理 */
  const full2 = publicConfig(loadConfig())
  full2.roostHost.decide.policy.quietHours = [5, 5]
  saveConfig(full2)
  const r2 = loadConfig()
  assert.deepEqual(r2.roostHost.decide.policy.quietHours, [5, 5])
  assert.equal(inQuietHours(r2.roostHost.decide.policy.quietHours, 5), false, '起止相同 = 不启用')

  /* 非法整点回落默认 [1,8]，不写脏值 */
  const full3 = publicConfig(loadConfig())
  full3.roostHost.decide.policy.quietHours = [99, -1]
  saveConfig(full3)
  assert.deepEqual(loadConfig().roostHost.decide.policy.quietHours, [1, 8])
})
