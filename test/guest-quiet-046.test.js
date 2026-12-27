// 046 · 面板「对外静默」时段草稿与成对提交（#239 P2-4）
//
// 后端要求 guestQuietFrom / guestQuietTo 两个都合法且不同才生效，否则成对置 null；
// 旧面板两个 input 的 onChange 各发一次单键 setPolicy，从空白永远存不上。
// 这里钉住：两栏只改草稿、保留另一栏、点「保存对外静默」一次成对提交两键；
// 清空 = 成对提交 null 停用；缺一栏 / 起止相同不提交并给提示；失败保留草稿可重试。

import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfig, saveConfig, publicConfig } from '../src/config.js';

const ROOT = new URL('../', import.meta.url);
const readSrc = (p) => readFileSync(new URL(p, ROOT), 'utf8');

/** 与 panel-save-040.test.js 同款的极简 React 替身（rewind 保留 state） */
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

/** 展开 GuestQuietRow 产出树，取出两个 time 输入框与「保存对外静默」按钮 */
function parts(tree) {
  const times = []
  walk(tree, (n) => { if (n.type === 'input' && n.props?.type === 'time') times.push(n) })
  assert.equal(times.length, 2, '对外静默要正好两个 time 输入框')
  const btn = findBy(tree, (n) => n.type === 'button' && textOf(n).includes('保存对外静默'))
  return { times, btn, txt: textOf(tree) }
}

/** 用保留 state 的替身依次填起止两栏，返回填完后的渲染片段 */
function fillBoth(mod, rt, props, [from, to]) {
  rt.reset()
  parts(mod.GuestQuietRow(props)).times[0].props.onChange({ target: { value: from } })
  rt.rewind()
  parts(mod.GuestQuietRow(props)).times[1].props.onChange({ target: { value: to } })
  rt.rewind()
  return parts(mod.GuestQuietRow(props))
}

function groupCfg(policy = {}) {
  return {
    roostHost: {
      decide: {
        _schema: 2,
        policy: {
          proactiveEnabled: true, engagedEnabled: null, interjectChance: 0.22,
          quietHours: [1, 8], guestQuietFrom: null, guestQuietTo: null, ...policy,
        },
        triggers: { private: true, mention: true, quote: true, name: true, poke: false },
        responseMode: 'chat', ignoreWords: ['/'], wakeWords: [],
        overrides: {}, merge: { waitSec: 1.5, maxSec: 10, adaptive: true },
      },
    },
    chat: {}, group: {},
  }
}

/** 从 GroupChatTab 未展开树里取「对外静默」行挂的 GuestQuietRow 元素 */
function findGuestEl(raw) {
  const row = findBy(raw, (n) => typeof n.type === 'function' && n.type.name === 'GRow' && n.props?.label === '对外静默')
  assert.ok(row, '缺「对外静默」行')
  assert.equal(row.props.hint, '这段内只有主人叫得醒；两个都填才生效，留空 = 不启用', '保留原 hint 文案')
  const kids = row.props?.children
  const el = Array.isArray(kids) ? kids[0] : kids
  assert.equal(el?.type?.name, 'GuestQuietRow', '对外静默要交给 GuestQuietRow（草稿 + 成对提交）')
  return el
}

test('046 组件：从空白先填一栏只改草稿、不保存；补全两栏点保存成对提交一次并回显', async () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  const calls = []
  const onSave = async (patch) => { calls.push(patch); return { ok: true } }
  const props = { valueFrom: null, valueTo: null, disabled: false, onSave }

  rt.reset()
  const p0 = parts(mod.GuestQuietRow(props))
  assert.deepEqual(p0.times.map((n) => n.props.value), ['', ''], '空白配置回显为空')
  assert.ok(p0.times.every((n) => n.props['aria-label']), '两个输入框要带可访问性名称')
  assert.equal(p0.btn, null, '没有改动时不显示保存按钮')

  p0.times[0].props.onChange({ target: { value: '22:00' } })
  assert.equal(calls.length, 0, 'onChange 只改草稿，不得直接发保存')

  rt.rewind()
  const p1 = parts(mod.GuestQuietRow(props))
  assert.deepEqual(p1.times.map((n) => n.props.value), ['22:00', ''], '改起点保留终点（空白）')
  assert.ok(p1.btn, '有改动就出现保存按钮')
  assert.equal(p1.btn.props.disabled, true, '只填一栏时不允许保存')
  assert.ok(p1.txt.includes('两个都填才生效'), '缺一栏要给明确提示')
  await p1.btn.props.onClick()
  assert.equal(calls.length, 0, '禁用态点击也不得提交')

  p1.times[1].props.onChange({ target: { value: '07:00' } })
  assert.equal(calls.length, 0, '第二栏也只改草稿')

  rt.rewind()
  const p2 = parts(mod.GuestQuietRow(props))
  assert.deepEqual(p2.times.map((n) => n.props.value), ['22:00', '07:00'], '两栏编辑互不覆盖')
  assert.equal(p2.btn.props.disabled, false, '两栏都填且不同可保存')
  await p2.btn.props.onClick()
  assert.equal(calls.length, 1, '成对提交只发一次')
  assert.deepEqual(calls[0], { from: '22:00', to: '07:00' }, '一次提交同时带起止两键')

  rt.rewind()
  const p3 = parts(mod.GuestQuietRow({ ...props, valueFrom: '22:00', valueTo: '07:00' }))
  assert.deepEqual(p3.times.map((n) => n.props.value), ['22:00', '07:00'], '成功后跟随新配置回显')
  assert.equal(p3.btn, null, '成功后草稿清空，保存按钮消失')
})

test('046 组件：已有 22:00/07:00 清空两栏成对提交 null，成功后回落空白', async () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  const calls = []
  const onSave = async (patch) => { calls.push(patch); return { ok: true } }
  const props = { valueFrom: '22:00', valueTo: '07:00', disabled: false, onSave }

  rt.reset()
  const p0 = parts(mod.GuestQuietRow(props))
  assert.deepEqual(p0.times.map((n) => n.props.value), ['22:00', '07:00'])

  p0.times[0].props.onChange({ target: { value: '' } })
  rt.rewind()
  const p1 = parts(mod.GuestQuietRow(props))
  assert.deepEqual(p1.times.map((n) => n.props.value), ['', '07:00'], '清起点保留终点')
  assert.equal(p1.btn.props.disabled, true, '只清一栏时不可保存')
  assert.ok(p1.txt.includes('两个都填才生效'))
  await p1.btn.props.onClick()
  assert.equal(calls.length, 0, '缺一栏不得提交（否则后端成对置 null，等于悄悄停用）')

  p1.times[1].props.onChange({ target: { value: '' } })
  rt.rewind()
  const p2 = parts(mod.GuestQuietRow(props))
  assert.deepEqual(p2.times.map((n) => n.props.value), ['', ''], '清终点保留起点（已空）')
  assert.equal(p2.btn.props.disabled, false, '两栏都空 = 停用，可保存')
  await p2.btn.props.onClick()
  assert.equal(calls.length, 1, '停用也只发一次')
  assert.deepEqual(calls[0], { from: null, to: null }, '清空成对提交 null')

  rt.rewind()
  const p3 = parts(mod.GuestQuietRow({ ...props, valueFrom: null, valueTo: null }))
  assert.deepEqual(p3.times.map((n) => n.props.value), ['', ''], '停用后回落空白')
  assert.equal(p3.btn, null)
})

test('046 组件：两栏相同 = 不启用、disabled 时不提交，均给明确提示/禁用态', async () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  const calls = []
  const onSave = async (patch) => { calls.push(patch); return { ok: true } }

  const same = fillBoth(mod, rt, { valueFrom: null, valueTo: null, disabled: false, onSave }, ['22:00', '22:00'])
  assert.deepEqual(same.times.map((n) => n.props.value), ['22:00', '22:00'])
  assert.equal(same.btn.props.disabled, true, '起止相同不允许保存')
  assert.ok(same.txt.includes('起止相同 = 不启用'), '起止相同要明确提示')
  await same.btn.props.onClick()
  assert.equal(calls.length, 0, '起止相同不提交')

  const dis = fillBoth(mod, rt, { valueFrom: null, valueTo: null, disabled: true, onSave }, ['22:00', '07:00'])
  assert.ok(dis.times.every((n) => n.props.disabled === true), '输入框随 disabled 禁用')
  assert.equal(dis.btn.props.disabled, true, '保存按钮随 disabled 禁用')
  await dis.btn.props.onClick()
  assert.equal(calls.length, 0, 'disabled 时即使调用 onClick 也不提交')
})

test('046 组件：保存失败保留草稿可重试，成功后清草稿', async () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  let ok = false
  const calls = []
  const onSave = async (patch) => { calls.push(patch); return ok ? { ok: true } : { ok: false, message: '没存上' } }
  const props = { valueFrom: null, valueTo: null, disabled: false, onSave }

  const p = fillBoth(mod, rt, { valueFrom: null, valueTo: null, disabled: false, onSave }, ['22:00', '07:00'])
  await p.btn.props.onClick()
  assert.equal(calls.length, 1)

  rt.rewind()
  const afterFail = parts(mod.GuestQuietRow(props))
  assert.deepEqual(afterFail.times.map((n) => n.props.value), ['22:00', '07:00'], '失败保留草稿')
  assert.ok(afterFail.btn && afterFail.btn.props.disabled === false, '失败后保存按钮仍在、可重试')

  ok = true
  await afterFail.btn.props.onClick()
  assert.equal(calls.length, 2, '重试再发一次')
  assert.deepEqual(calls[1], { from: '22:00', to: '07:00' })

  rt.rewind()
  const afterOk = parts(mod.GuestQuietRow({ ...props, valueFrom: '22:00', valueTo: '07:00' }))
  assert.equal(afterOk.btn, null, '成功后草稿清空')
  assert.deepEqual(afterOk.times.map((n) => n.props.value), ['22:00', '07:00'])
})

test('046 群聊页：对外静默行接 GuestQuietRow，一次保存同时提交 guestQuietFrom/guestQuietTo', async () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  const calls = []
  const toasts = []
  const props = {
    config: groupCfg({ guestQuietFrom: null, guestQuietTo: null }),
    saveCfg: async (p) => { calls.push(p); return { ok: true } },
    saveAll: async () => ({ ok: true }),
    toast: (m) => toasts.push(m), setTab: () => {}, chats: [],
  }
  rt.reset()
  const el = findGuestEl(mod.GroupChatTab(props))
  assert.equal(el.props.valueFrom, null, '行组件取 policy.guestQuietFrom')
  assert.equal(el.props.valueTo, null, '行组件取 policy.guestQuietTo')
  assert.equal(el.props.disabled, false)

  await el.props.onSave({ from: '22:00', to: '07:00' })
  assert.equal(calls.length, 1, '成对提交只调一次 saveCfg')
  assert.deepEqual(calls[0], {
    roostHost: { decide: { policy: { guestQuietFrom: '22:00', guestQuietTo: '07:00' } } },
  }, 'patch 同时包含 guestQuietFrom 与 guestQuietTo')
  assert.equal(Object.keys(calls[0].roostHost.decide.policy).length, 2)
  assert.deepEqual(toasts, ['已保存，下一轮生效'], '复用 put 的现有 toast')

  await el.props.onSave({ from: null, to: null })
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1], {
    roostHost: { decide: { policy: { guestQuietFrom: null, guestQuietTo: null } } },
  }, '清空成对提交 null')

  const src = readClientSource('client-src/client.ts')
  const js = readSrc('client/client.js')
  assert.ok(!src.includes("setPolicy('guestQuietFrom'") && !src.includes("setPolicy('guestQuietTo'"),
    '对外静默不得再走单键 setPolicy')
  assert.ok(!js.includes("setPolicy('guestQuietFrom'") && !js.includes("setPolicy('guestQuietTo'"),
    '产物同样不得残留单键 setPolicy')
})

test('046 后端闭环：成对 patch 经归一化与面板回显一致；单键/相同被置 null', () => {
  const d = mkdtempSync(join(tmpdir(), 'roost-046-'))
  process.env.DSH_ROOST_DATA = d
  writeFileSync(join(d, 'config.json'), JSON.stringify({
    server: { port: 4321 },
    roostHost: { decide: { _schema: 2, policy: {} } },
  }, null, 2), 'utf8')

  const echo = () => {
    const p = loadConfig().roostHost.decide.policy
    return { from: p.guestQuietFrom || '', to: p.guestQuietTo || '' }
  }
  const apply = (patch) => {
    const full = publicConfig(loadConfig())
    Object.assign(full.roostHost.decide.policy, patch)
    saveConfig(full)
    return echo()
  }

  assert.deepEqual(echo(), { from: '', to: '' }, '初始空白')
  assert.deepEqual(apply({ guestQuietFrom: '22:00' }), { from: '', to: '' },
    '单键 patch 被后端归一成双 null（旧面板从空白存不上的根因）')
  assert.deepEqual(apply({ guestQuietFrom: '22:00', guestQuietTo: '07:00' }),
    { from: '22:00', to: '07:00' }, '成对 patch 生效且与面板回显一致')
  assert.deepEqual(apply({ guestQuietFrom: '22:00', guestQuietTo: '22:00' }),
    { from: '', to: '' }, '起止相同归一为不启用')
  assert.deepEqual(apply({ guestQuietFrom: '22:00', guestQuietTo: '07:00' }),
    { from: '22:00', to: '07:00' }, '重新成对写回生效')
  assert.deepEqual(apply({ guestQuietFrom: null, guestQuietTo: null }),
    { from: '', to: '' }, '成对 null 停用')
  assert.equal(loadConfig().server.port, 4321, '整份保存其它段不丢')
})
