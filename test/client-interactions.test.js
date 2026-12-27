import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
const tick = () => new Promise(resolve => setImmediate(resolve))

// 单组件一次拥有一组 hooks。按依赖执行 effect 与清理，不吞异常，不按槽位篡改状态。
function mount(tab, respond = () => ({ ok: true })) {
  const hooks = [], listeners = new Map(), calls = [], intervals = new Set()
  const storage = new Map([['roost.tab', tab]])
  let cursor, effects, panel
  function memo(value, deps) {
    const i = cursor++, old = hooks[i]
    if (deps && old?.deps?.length === deps.length && deps.every((v, j) => Object.is(v, old.deps[j]))) return old
    return hooks[i] = { value, deps, cleanup: old?.cleanup }
  }
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    Fragment: 'fragment',
    useRef: current => memo({ current }, []).value,
    useCallback: (fn, deps) => memo(fn, deps).value,
    useState(init) {
      const i = cursor++
      const slot = hooks[i] ??= { value: typeof init === 'function' ? init() : init }
      return [slot.value, v => { slot.value = typeof v === 'function' ? v(slot.value) : v }]
    },
    useEffect(fn, deps) {
      const old = hooks[cursor], slot = memo(fn, deps)
      if (old !== slot) effects.push(() => { old?.cleanup?.(); slot.cleanup = fn() })
    },
  }
  const win = {
    __ModuleLoader__: { load: cfg => { panel = cfg.factory(() => react) } },
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: (name, fn) => { if (listeners.get(name) === fn) listeners.delete(name) },
  }
  const fetch = async (url, options) => {
    const path = url.replace(/^\/roost\/api/, '')
    calls.push(path)
    const body = await respond(path, options)
    return { status: body.httpStatus ?? 200, text: async () => JSON.stringify(body) }
  }
  const localStorage = { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) }
  new Function('window', 'document', 'fetch', 'localStorage', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', source)(
    win, { getElementById: () => ({}) }, fetch, localStorage,
    fn => { intervals.add(fn); return fn }, fn => intervals.delete(fn), () => 1, () => {})
  function render(name = 'RoostPage', props = {}) {
    cursor = 0
    effects = []
    const tree = panel[name](props)
    for (const effect of effects) effect()
    return tree
  }
  const unmount = () => hooks.forEach(h => h.cleanup?.())
  return { panel, render, unmount, storage, listeners, intervals, calls }
}

function all(tree, match) {
  if (Array.isArray(tree)) return tree.flatMap(child => all(child, match))
  if (!tree?.props) return []
  return [...(match(tree) ? [tree] : []), ...all([tree.props.children, tree.props.right], match)]
}
const text = node => Array.isArray(node) ? node.map(text).join('') : node?.props ? text(node.props.children) : String(node ?? '')
const byType = (tree, type) => all(tree, n => n.type === type)[0]
const button = (tree, label) => all(tree, n => n.type === 'button' && text(n).includes(label))[0]
const config = { server: { port: 4321 } }
const ok = { ok: true, config, revision: 'r1', chats: [] }

test('频道、群管、老链接直达时按需预取，一次挂载各读一次', async () => {
  for (const tab of ['ch-home', 'ch-policy', 'ch-api', 'ch-post', 'groupadmin', 'ch-message']) {
    const rt = mount(tab, () => ok)
    rt.render()
    await tick()
    rt.render()
    await tick()
    assert.equal(rt.calls.filter(p => p === '/chats').length, 1, tab)
    assert.equal(rt.calls.filter(p => p === '/config').length, ['ch-home', 'ch-policy'].includes(tab) ? 1 : 0, tab)
    rt.unmount()
  }
})

test('从深链打开配置相关页面时均会读配置，不靠先去设置页', async () => {
  for (const tab of ['memory', 'backup', 'mood', 'talk', 'awake', 'autotelic', 'security', 'config']) {
    const rt = mount(tab, () => ok)
    rt.render()
    await tick()
    assert.equal(rt.calls.filter(p => p === '/config').length, 1, tab)
    rt.unmount()
  }
})

test('设置页区分读取中、错误和成功；无效快照不能打开，重试双击只发送一次', async () => {
  let attempt = 0
  const rt = mount('config', path => {
    if (path !== '/config') return ok
    attempt++
    return attempt === 1 ? { ok: false, message: '暂时不可用' } : attempt === 2 ? { ok: true, config: [] } : ok
  })
  const initial = rt.render()
  assert.ok(all(initial, n => n.props['aria-busy'] === true).length)
  await tick()
  const failed = rt.render()
  assert.equal(byType(failed, rt.panel.ConfigTab), undefined)
  assert.match(text(failed), /暂时不可用/)
  const retry = button(failed, '重试')
  retry.props.onClick()
  retry.props.onClick()
  await tick()
  const malformed = rt.render()
  assert.equal(attempt, 2)
  assert.equal(byType(malformed, rt.panel.ConfigTab), undefined)
  button(malformed, '重试').props.onClick()
  await tick()
  const ready = byType(rt.render(), rt.panel.ConfigTab)
  assert.deepEqual(ready.props.config, config)
  assert.equal(attempt, 3)
  rt.unmount()
})

test('配置未就绪时不允许整份替换或基于默认值提交局部改动', async () => {
  const rt = mount('groupchat', () => ok)
  const props = byType(rt.render(), rt.panel.GroupChatTab).props
  assert.equal((await props.saveAll({})).ok, false)
  assert.equal((await props.saveCfg({ guild: {} })).ok, false)
  assert.deepEqual(rt.calls.filter(p => p.includes('mode=')), [])
  rt.unmount()
})

function editor(save) {
  const rt = mount('config')
  const messages = []
  const props = { config, save, toast: m => messages.push(m), leaveGuard: { current: null } }
  const render = () => rt.render('ConfigTab', props)
  button(render(), '编辑配置全文').props.onClick()
  const input = () => byType(render(), 'textarea').props
  const change = value => input().onChange({ target: { value } })
  const submit = () => all(render(), n => n.type === 'button' && text(n) === '保存')[0].props
  return { ...rt, render, messages, props, input, change, submit }
}

test('配置全文 409 保留原稿，选择新基线后才可重试，成功使用归一后的配置', async () => {
  const latest = { server: { port: 5000 } }
  const normalized = { server: { port: 6000 }, extra: true }
  const draft = '{"server":{"port":6000}}'
  let tries = 0
  const e = editor(async value => {
    assert.deepEqual(value, JSON.parse(draft))
    if (++tries === 1) return { ok: false, httpStatus: 409, config: latest, message: '配置已更新' }
    return { ok: true, config: normalized, message: '保存成功，部分服务需重启' }
  })
  e.change(draft)
  await e.submit().onClick()
  e.props.config = latest
  assert.equal(e.input().value, draft)
  assert.equal(e.submit().disabled, true)
  assert.match(text(e.render()), /配置已更新/)
  button(e.render(), '仍用我的草稿').props.onClick()
  assert.equal(e.submit().disabled, false)
  await e.submit().onClick()
  e.props.config = normalized
  assert.equal(e.input().value, JSON.stringify(normalized, null, 2))
  assert.equal(e.submit().disabled, true)
  assert.equal(e.messages.at(-1), '保存成功，部分服务需重启')
  assert.equal(tries, 2)
  e.unmount()
})

test('全文即时校验根类型和语法，不回显有误的正文，可定位并撤销', () => {
  const e = editor(() => assert.fail('不能提交非法草稿'))
  assert.equal(e.submit().disabled, true)
  for (const draft of ['null', '[]', '1', '{"private":"do-not-echo",}']) {
    e.change(draft)
    assert.equal(e.input()['aria-invalid'], true)
    assert.equal(e.submit().disabled, true)
    const message = all(e.render(), n => n.props.id === e.input()['aria-describedby'])[0]
    assert.equal(message.props.role, 'alert')
    assert.doesNotMatch(text(message), /do-not-echo/)
  }
  let focused = false, range
  e.input().ref.current = { focus: () => { focused = true }, setSelectionRange: (...v) => { range = v } }
  button(e.render(), '定位错误').props.onClick()
  assert.ok(focused && range[0] >= 0)
  assert.ok(e.listeners.has('beforeunload'))
  button(e.render(), '还原').props.onClick()
  assert.equal(e.input()['aria-invalid'], false)
  assert.equal(e.input().value, JSON.stringify(config, null, 2))
  assert.equal(e.listeners.has('beforeunload'), false)
  e.unmount()
})

test('保存中双击只提交一次，失败不清稿，未保存标记随卸载解除', async () => {
  let finish, count = 0
  const e = editor(() => { count++; return new Promise(resolve => { finish = resolve }) })
  e.change('{"enabled":true}')
  const save = e.submit().onClick
  const sending = save()
  save()
  assert.equal(count, 1)
  assert.equal(e.input().readOnly, true)
  assert.equal(e.props.leaveGuard.current(), false)
  finish({ ok: false, message: '请稍后重试' })
  await sending
  assert.equal(e.input().value, '{"enabled":true}')
  assert.equal(e.submit().disabled, false)
  assert.match(text(e.render()), /请稍后重试/)
  assert.equal(e.props.leaveGuard.current(), false)
  e.unmount()
  assert.equal(e.props.leaveGuard.current, null)
  assert.equal(e.listeners.has('beforeunload'), false)
})

test('配置页切换受编辑器保护，整份写入走真实接口路径并带最新版本号', async () => {
  const submitted = []
  const rt = mount('config', (path, init) => {
    if (path.includes('mode=')) submitted.push([path, JSON.parse(init.body)])
    return ok
  })
  rt.render()
  await tick()
  const props = byType(rt.render(), rt.panel.ConfigTab).props
  props.leaveGuard.current = () => false
  props.setTab('logs')
  assert.equal(rt.storage.get('roost.tab'), 'config')
  props.leaveGuard.current = null
  await props.save(config)
  assert.deepEqual(submitted, [['/config?mode=full', { ...config, __revision: 'r1' }]])
  props.setTab('logs')
  assert.equal(rt.storage.get('roost.tab'), 'logs')
  rt.unmount()
})

test('日志轮询、手动刷新共用在途请求；晚回的失败不清空最近成功快照', async () => {
  const requests = []
  const rt = mount('logs', p => p === '/logs' ? new Promise(r => requests.push(r)) : ok)
  const logs = () => byType(rt.render(), rt.panel.LogsTab).props
  const first = logs()
  for (const poll of rt.intervals) poll()
  first.onReload()
  await tick()
  assert.equal(requests.length, 1)
  requests[0]({ ok: true, entries: [{ text: '保留这条' }] })
  await tick()
  assert.equal(logs().logs[0].text, '保留这条')
  logs().onReload()
  await tick()
  requests[1]({ ok: false, message: '读取失败' })
  await tick()
  const current = logs()
  assert.equal(current.logs[0].text, '保留这条')
  const view = mount('logs').render('LogsTab', current)
  assert.match(text(view), /读取失败/)
  assert.match(text(view), /保留这条/)
  assert.ok(button(view, '重试'))
  current.onToggleAuto(false)
  logs()
  assert.equal(rt.intervals.size, 0)
  rt.unmount()
})

test('日志切页后只接受新页面的结果，首次失败不冒充空列表', async () => {
  const requests = []
  const rt = mount('logs', p => p === '/logs' ? new Promise(r => requests.push(r)) : ok)
  const tree = rt.render()
  await tick()
  all(tree, n => n.props.className === 'roost-grp' && text(n).includes('概览'))[0].props.onClick()
  rt.render()
  await tick()
  assert.equal(requests.length, 2)
  requests[1]({ ok: false, message: '超时' })
  await tick()
  requests[0]({ ok: true, entries: [{ text: '旧响应' }] })
  await tick()
  const overview = byType(rt.render(), rt.panel.OverviewTab).props
  assert.equal(overview.logs, null)
  assert.match(overview.logError, /超时/)
  const view = mount('logs').render('LogsTab', overview)
  assert.match(text(view), /超时/)
  assert.doesNotMatch(text(view), /还没有日志/)
  rt.unmount()
})

test('日志筛选无结果可一键清除，恢复列表不重新请求', () => {
  const rt = mount('logs')
  const props = { logs: [{ text: '信息正文', level: 'info' }], onReload: () => assert.fail() }
  const render = () => rt.render('LogsTab', props)
  byType(render(), rt.panel.Dropdown).props.onChange({ target: { value: 'warn' } })
  const empty = render()
  assert.match(text(empty), /当前筛选下没有日志/)
  button(empty, '清除筛选').props.onClick()
  assert.match(text(render()), /信息正文/)
  rt.unmount()
})

test('高级配置保存规则和档位失败不丢稿，保存期间再次修改不会被旧响应清掉', async () => {
  const rt = mount('config')
  const messages = []
  const props = {
    config: { affinity: { decay: { mode: 'tiers', rules: [] } } },
    toast: m => messages.push(m),
    saveCfg: async () => ({ ok: false, message: '未能写入' }),
  }
  const render = () => rt.render('ConfigTab', props)
  button(render(), '添加一条规则').props.onClick()
  await button(render(), '保存规则').props.onClick()
  assert.ok(all(render(), n => n.props.title === 'idleDays').length, '失败时保留规则')
  const levels = () => all(render(), n => n.type === 'textarea' && n.props.rows === 5 && typeof n.props.onChange === 'function')[0].props
  const changed = levels().value.replace('普通', '一般')
  levels().onChange({ target: { value: changed } })
  await button(render(), '保存档位').props.onClick()
  assert.equal(levels().value, changed)
  assert.deepEqual(messages, ['未能写入', '未能写入'])
  const next = changed.replace('一般', '熟悉')
  let finish
  props.saveCfg = () => new Promise(resolve => { finish = resolve })
  const save = button(render(), '保存档位').props.onClick()
  levels().onChange({ target: { value: next } })
  finish({ ok: true })
  await save
  assert.equal(levels().value, next)
  rt.unmount()
})

test('分组和页签各留一个 Tab 入口，左右环绕、首尾定位，移焦不自动切页', () => {
  const rt = mount('config', () => ok)
  const tree = rt.render()
  const lists = all(tree, n => n.props.role === 'tablist')
  assert.equal(lists.length, 2)
  const area = all(tree, n => n.props.role === 'tabpanel')[0]
  assert.ok(area?.props['aria-label'])
  for (const list of lists) {
    const tabs = all(list, n => n.props.role === 'tab')
    assert.equal(all(list, n => n.type === 'button').length, tabs.length, '查找按钮在 tablist 外')
    assert.equal(tabs.filter(n => n.props.tabIndex === 0).length, 1)
    assert.equal(tabs.find(n => n.props.tabIndex === 0).props['aria-selected'], 'true')
    assert.ok(tabs.every(n => n.props['aria-controls'] === area.props.id))
    const parentElement = { querySelectorAll: () => items }
    let focused = -1
    const items = tabs.map((_, i) => ({ parentElement, focus: () => { focused = i } }))
    function key(i, key, extra = {}) {
      let prevented = false
      tabs[i].props.onKeyDown({ key, currentTarget: items[i], preventDefault: () => { prevented = true }, ...extra })
      return prevented
    }
    assert.ok(key(0, 'ArrowLeft'))
    assert.equal(focused, tabs.length - 1)
    assert.ok(key(focused, 'ArrowRight'))
    assert.equal(focused, 0)
    assert.ok(key(0, 'End'))
    assert.equal(focused, tabs.length - 1)
    assert.ok(key(focused, 'Home'))
    assert.equal(focused, 0)
    assert.equal(key(0, 'ArrowLeft', { altKey: true }), false)
    assert.equal(key(0, 'Tab'), false)
    assert.equal(rt.storage.get('roost.tab'), 'config')
  }
  rt.unmount()
})

test('历史隐藏页没有高亮分组时仍可通过 Tab 回到导航', () => {
  const rt = mount('context', () => ok)
  const tree = rt.render()
  const groups = all(tree, n => n.props.className === 'roost-grp')
  assert.equal(groups.filter(n => n.props.tabIndex === 0).length, 1)
  assert.equal(groups[0].props.tabIndex, 0)
  assert.ok(all(tree, n => n.props['aria-current'] === 'page').length)
  rt.unmount()
})
