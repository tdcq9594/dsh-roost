import { h, useCallback, useEffect, useRef, useState } from './runtime.mjs'
import { get, post, req } from './requests.mjs'
import { AtRow, Dropdown, Pill, Sec } from './controls.mjs'

/**
 * U55 批 3：插件过滤页（自然语言生成 → 框架校验 → dry-run 样例 → 确认启用）。
 *
 * **确认前绝不发保存请求**：只有 `confirmSave` 会打 `PUT /panel/plugin-filters/save`；
 * 生成只调 `POST /panel/plugin-filters/generate`，dry-run 只调 `POST /panel/plugin-filters/check`。
 * 框架版本过低（426）时显示升级提示并禁用操作，不静默降级。
 */
function PluginFiltersTab({ toast }) {
  const DEFAULT_SAMPLES = [
    {
      name: '群聊普通成员', kind: 'group', isDirect: false, chatId: 'g1', groupId: 'g1',
      guildId: '', channelId: '', userId: 'u1', botId: 'main', isCommand: false,
      command: '', level: 9999, isOwner: false, mentioned: false,
    },
    {
      name: '私聊主人', kind: 'c2c', isDirect: true, chatId: 'u1', groupId: '',
      guildId: '', channelId: '', userId: 'u1', botId: 'main', isCommand: false,
      command: '', level: 0, isOwner: true, mentioned: false,
    },
    {
      name: '群命令', kind: 'group', isDirect: false, chatId: 'g1', groupId: 'g1',
      guildId: '', channelId: '', userId: 'u2', botId: 'main', isCommand: true,
      command: 'help', level: 2, isOwner: false, mentioned: true,
    },
  ]
  const SAMPLE_KEYS = [
    'kind', 'isDirect', 'chatId', 'groupId', 'guildId', 'channelId',
    'userId', 'botId', 'isCommand', 'command', 'level', 'isOwner', 'mentioned',
  ]
  const [plugins, setPlugins] = useState([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [upgrade, setUpgrade] = useState('')
  const [pluginId, setPluginId] = useState('')
  const [description, setDescription] = useState('')
  const [candidate, setCandidate] = useState(null)
  const [generating, setGenerating] = useState(false)
  const [genErr, setGenErr] = useState('')
  const [genNotice, setGenNotice] = useState('')
  const [saving, setSaving] = useState(false)
  const [checking, setChecking] = useState(false)
  const [checkResult, setCheckResult] = useState(null)
  const [notice, setNotice] = useState('')
  const [samples, setSamples] = useState(() => DEFAULT_SAMPLES.map((x) => ({ ...x })))
  const abortRef = useRef(null)
  const runSeq = useRef(0)

  const badgeOf = (f) => {
    if (f?.enabled && f?.valid === false) return { text: '无效', tone: 'bad' }
    if (f?.enabled) return { text: '已启用', tone: 'ok' }
    return { text: '无', tone: '' }
  }

  const loadPlugins = useCallback(async () => {
    setLoading(true)
    try {
      const r = await get('/panel/plugin-filters/plugins')
      if (!r || r.ok === false) {
        if (r?.httpStatus === 426 || r?.error === 'framework_too_old') {
          setUpgrade(r?.message || '框架版本过低（需 ≥ 1.2.6-beta.2），请先升级框架，或到框架面板手动配置')
          setErr('')
        } else {
          setErr(r?.message || '读不到插件列表（接口没通）')
        }
        return
      }
      if (r.supported === false) {
        setUpgrade(r.message || '框架版本过低（需 ≥ 1.2.6-beta.2），请先升级框架，或到框架面板手动配置')
        return
      }
      setUpgrade('')
      setErr('')
      const list = Array.isArray(r.plugins) ? r.plugins : []
      setPlugins(list)
      setPluginId((cur) => (cur && list.some((p) => p.id === cur) ? cur : (list[0]?.id || '')))
    } catch (e) {
      setErr('读取插件列表失败：' + (e?.message || e))
    } finally {
      setLoading(false)
    }
  }, [])
  useEffect(() => { loadPlugins() }, [loadPlugins])

  const selected = plugins.find((p) => p.id === pluginId) || null
  const filter = selected?.filter || null
  const selectedBadge = badgeOf(filter)

  const sendJson = (path, method, body, signal?) => req(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(signal ? { signal } : {}),
  })

  const failureText = (r, fallback) => {
    if (r?.httpStatus === 426 || r?.error === 'framework_too_old') {
      const msg = r?.message || '框架版本过低（需 ≥ 1.2.6-beta.2），请先升级框架，或到框架面板手动配置'
      setUpgrade(msg)
      return msg
    }
    return r?.message || r?.error || fallback
  }

  const runGenerate = async () => {
    if (upgrade) { toast?.(upgrade); return }
    const pid = String(pluginId || '').trim()
    const desc = String(description || '').trim()
    if (!pid) { setGenErr('先选一个插件'); toast?.('先选一个插件'); return }
    if (!desc) { setGenErr('先用自然语言写下过滤需求'); toast?.('先用自然语言写下过滤需求'); return }
    setGenErr('')
    setGenNotice('')
    setCandidate(null)
    setCheckResult(null)
    setGenerating(true)
    const seq = ++runSeq.current
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
    abortRef.current = controller
    try {
      const r = await sendJson('/panel/plugin-filters/generate', 'POST', { pluginId: pid, description: desc }, controller?.signal)
      if (seq !== runSeq.current) return
      if (!r || r.ok === false) {
        const msg = failureText(r, '生成失败')
        setGenErr(msg)
        if (r?.raw) {
          setCandidate({
            raw: r.raw, normalized: r.normalized || '', description: r.description || '',
            valid: false, error: r.error || '', message: r.message || '',
          })
        }
        toast?.(msg)
        return
      }
      setCandidate({
        raw: r.raw || '', normalized: r.normalized || '',
        description: r.description || '', valid: true, error: '',
      })
      setGenNotice('生成完成：请核对候选表达式，确认无误后再点「确认启用」（确认前不会保存）')
    } catch (e) {
      if (seq !== runSeq.current) return
      const msg = e?.name === 'AbortError' ? '已取消生成' : ('生成失败：' + (e?.message || e))
      setGenErr(msg)
      toast?.(msg)
    } finally {
      if (seq === runSeq.current) {
        setGenerating(false)
        abortRef.current = null
      }
    }
  }

  const cancelGenerate = () => {
    runSeq.current += 1
    try { abortRef.current?.abort?.() } catch {}
    abortRef.current = null
    setGenerating(false)
    setGenNotice('已取消生成（未保存）')
  }

  const updateSample = (idx, key, value) => {
    setSamples((rows) => rows.map((r, i) => (i === idx ? { ...r, [key]: value } : r)))
  }
  const addSample = () => {
    if (samples.length >= 50) { toast?.('样例最多 50 条'); return }
    setSamples((rows) => rows.concat([{
      name: `样例 ${rows.length + 1}`, kind: 'group', isDirect: false, chatId: 'g1', groupId: 'g1',
      guildId: '', channelId: '', userId: 'u1', botId: 'main', isCommand: false,
      command: '', level: 9999, isOwner: false, mentioned: false,
    }]))
  }
  const removeSample = (idx) => {
    setSamples((rows) => (rows.length <= 1 ? rows : rows.filter((_, i) => i !== idx)))
  }

  const runCheck = async () => {
    const expr = String(candidate?.normalized || '').trim()
    if (!expr) { setGenErr('先有可校验的表达式'); return }
    setChecking(true)
    setCheckResult(null)
    setGenErr('')
    try {
      const payloadSamples = samples.map((s) => {
        const out = {}
        for (const k of SAMPLE_KEYS) {
          if (k === 'level') {
            const n = Number(s[k])
            out[k] = Number.isFinite(n) ? n : 9999
          } else if (['isDirect', 'isCommand', 'isOwner', 'mentioned'].includes(k)) {
            out[k] = s[k] === true
          } else {
            out[k] = String(s[k] ?? '')
          }
        }
        return out
      })
      const r = await post('/panel/plugin-filters/check', { expression: expr, samples: payloadSamples })
      if (!r || r.ok === false) {
        const msg = failureText(r, '校验失败')
        setGenErr(msg)
        toast?.(msg)
        return
      }
      setCheckResult(r)
      if (r.valid === false) setGenNotice('表达式校验未通过：' + (r.message || r.error || '语法不合法'))
    } catch (e) {
      setGenErr('校验失败：' + (e?.message || e))
    } finally {
      setChecking(false)
    }
  }

  const confirmSave = async () => {
    if (upgrade) { toast?.(upgrade); return }
    const pid = String(pluginId || '').trim()
    const expr = String(candidate?.normalized || '').trim()
    if (!pid || !expr || candidate?.valid !== true) {
      setGenErr('没有可保存的合法候选表达式')
      toast?.('没有可保存的合法候选表达式')
      return
    }
    setSaving(true)
    setGenErr('')
    setNotice('')
    try {
      const r = await sendJson('/panel/plugin-filters/save', 'PUT', {
        pluginId: pid,
        prompt: String(description || '').trim(),
        expression: expr,
      })
      if (!r || r.ok === false) {
        const msg = failureText(r, '保存失败')
        setGenErr(msg)
        toast?.(msg)
        return
      }
      const msg = '已启用该插件过滤器'
      setNotice(msg)
      toast?.(msg)
      setCandidate(null)
      setCheckResult(null)
      await loadPlugins()
    } catch (e) {
      const msg = '保存失败：' + (e?.message || e)
      setGenErr(msg)
      toast?.(msg)
    } finally {
      setSaving(false)
    }
  }

  const clearFilter = async () => {
    if (upgrade) { toast?.(upgrade); return }
    const pid = String(pluginId || '').trim()
    if (!pid) { toast?.('先选一个插件'); return }
    setSaving(true)
    setGenErr('')
    setNotice('')
    try {
      const r = await sendJson('/panel/plugin-filters', 'DELETE', { pluginId: pid })
      if (!r || r.ok === false) {
        const msg = failureText(r, '清空失败')
        setGenErr(msg)
        toast?.(msg)
        return
      }
      const msg = r.removed ? '已清空该插件过滤器' : '该插件本来没有过滤器'
      setNotice(msg)
      toast?.(msg)
      setCandidate(null)
      setCheckResult(null)
      await loadPlugins()
    } catch (e) {
      const msg = '清空失败：' + (e?.message || e)
      setGenErr(msg)
      toast?.(msg)
    } finally {
      setSaving(false)
    }
  }

  const boolCell = (s, idx, key) => h('td', null, h('input', {
    type: 'checkbox', checked: s[key] === true, disabled: saving || checking || Boolean(upgrade),
    onChange: (e) => updateSample(idx, key, e.target.checked),
  }))

  return h('div', null,
    h(Sec, {
      n: '01', title: '插件过滤',
      right: h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        h('button', {
          type: 'button', className: 'roost-btn', disabled: loading,
          onClick: () => loadPlugins(),
        }, loading ? '读取中…' : '刷新')),
    },
      upgrade
        ? h('div', { className: 'roost-note', style: { color: 'var(--bad)' } }, `升级提示：${upgrade}`)
        : null,
      h('div', { className: 'roost-note' },
        '用自然语言描述想让某个插件在什么情况下生效；生成只给候选，确认启用前不会保存，'
        + '写回统一经框架 /api/plugin-filters/*。生成会调模型（最长约 15 秒），框架请求 15 秒，总预算约 30 秒。'),
      err ? h('div', { className: 'roost-note', style: { color: 'var(--bad)' } }, err) : null,
      h(AtRow, { label: '插件', hint: '只列出普通插件（ext:* 与 __core 不可过滤）；徽章：无 / 已启用 / 无效' },
        h(Dropdown, {
          value: pluginId, disabled: loading || Boolean(upgrade),
          className: 'roost-input', style: { width: '100%' },
          onChange: (e) => {
            setPluginId(e.target.value)
            setCandidate(null)
            setCheckResult(null)
            setGenErr('')
            setNotice('')
          },
        }, plugins.length
          ? plugins.map((p) => {
              const b = badgeOf(p.filter)
              return h('option', { key: p.id, value: p.id }, `${p.name || p.id}（${b.text}）`)
            })
          : h('option', { value: '' }, loading ? '读取中…' : '没有可过滤的插件'))),
      selected ? h('div', { className: 'roost-note' },
        h('span', null, '当前状态：'),
        h(Pill, { tone: selectedBadge.tone }, selectedBadge.text),
        filter?.expression ? h('code', { className: 'roost-mono', style: { marginLeft: 6 } }, filter.expression) : null,
        filter?.error ? h('span', { style: { color: 'var(--bad)', marginLeft: 6 } }, `（${filter.error}）`) : null) : null,
      h(AtRow, { label: '自然语言描述', hint: '例如：只让群 123 里的管理员和主人触发这个插件；不接收私聊' },
        h('textarea', {
          className: 'roost-input', rows: 3, value: description,
          disabled: generating || saving || Boolean(upgrade),
          placeholder: '用一句话说明这个插件在什么情况下才生效',
          onChange: (e) => setDescription(e.target.value),
        })),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 8 } },
        h('button', {
          type: 'button', className: 'roost-primary',
          disabled: generating || saving || Boolean(upgrade),
          onClick: runGenerate,
        }, generating ? '生成中…' : '生成'),
        generating ? h('button', { type: 'button', className: 'roost-btn', onClick: cancelGenerate }, '取消') : null,
        candidate ? h('button', {
          type: 'button', className: 'roost-btn',
          disabled: generating || saving || Boolean(upgrade),
          onClick: runGenerate,
        }, '重新生成') : null,
        h('span', { className: 'roost-faint' },
          generating ? '正在生成（模型最长约 15 秒，可点取消）…' : '等待态可取消；超时会明确提示且不会保存。')),
      genErr ? h('div', { className: 'roost-note', style: { color: 'var(--bad)' } }, genErr) : null,
      genNotice ? h('div', { className: 'roost-note', style: { color: 'var(--warn, #b8860b)' } }, genNotice) : null,
      notice ? h('div', { className: 'roost-note', style: { color: 'var(--ok)' } }, notice) : null,
      candidate ? h('div', { className: 'roost-note', style: { marginTop: 8 } },
        h('strong', null, '候选展示'),
        candidate.raw ? h('div', { className: 'roost-mono' }, `模型原始输出：${candidate.raw}`) : null,
        candidate.normalized ? h('div', { className: 'roost-mono' }, `归一化表达式：${candidate.normalized}`) : null,
        candidate.description ? h('div', null, `中文解释：${candidate.description}`) : null,
        candidate.valid === false
          ? h('div', { style: { color: 'var(--bad)' } }, `未通过：${candidate.message || candidate.error || '表达式不合法'}`)
          : null,
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 } },
          h('button', {
            type: 'button', className: 'roost-primary',
            disabled: !candidate.valid || saving || Boolean(upgrade),
            onClick: confirmSave,
          }, saving ? '保存中…' : '确认启用'),
          h('button', {
            type: 'button', className: 'roost-btn',
            disabled: saving || Boolean(upgrade),
            onClick: clearFilter,
          }, '清空'),
          h('button', {
            type: 'button', className: 'roost-btn',
            disabled: checking || !candidate.valid || Boolean(upgrade),
            onClick: runCheck,
          }, checking ? '试跑中…' : '试跑样例（dry-run）')))
        : h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
          h('button', {
            type: 'button', className: 'roost-btn',
            disabled: saving || Boolean(upgrade) || !pluginId,
            onClick: clearFilter,
          }, '清空')),
      h('div', { style: { marginTop: 12 } },
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('strong', null, 'dry-run 样例表'),
          h('span', { className: 'roost-faint' }, `默认 3 条，可增删（最多 50 条）；点「试跑样例（dry-run）」查看命中结果`),
          h('button', {
            type: 'button', className: 'roost-btn',
            disabled: samples.length >= 50 || Boolean(upgrade),
            onClick: addSample,
          }, '添加样例')),
        h('table', { className: 'roost-table', style: { width: '100%', marginTop: 6 } },
          h('thead', null, h('tr', null,
            ['说明', 'kind', 'isDirect', 'userId', 'groupId', 'isCommand', 'command', 'level', 'isOwner', 'mentioned', '']
              .map((t, i) => h('th', { key: i }, t)))),
          h('tbody', null, samples.map((s, idx) => h('tr', { key: idx },
            h('td', null, h('input', {
              className: 'roost-input', value: s.name || '',
              onChange: (e) => updateSample(idx, 'name', e.target.value),
            })),
            h('td', null, h(Dropdown, {
              className: 'roost-input', value: s.kind || 'group',
              onChange: (e) => updateSample(idx, 'kind', e.target.value),
            }, ['group', 'c2c', 'guild', 'dm'].map((k) => h('option', { key: k, value: k }, k)))),
            boolCell(s, idx, 'isDirect'),
            h('td', null, h('input', {
              className: 'roost-input', value: s.userId || '',
              onChange: (e) => updateSample(idx, 'userId', e.target.value),
            })),
            h('td', null, h('input', {
              className: 'roost-input', value: s.groupId || '',
              onChange: (e) => updateSample(idx, 'groupId', e.target.value),
            })),
            boolCell(s, idx, 'isCommand'),
            h('td', null, h('input', {
              className: 'roost-input', value: s.command || '',
              onChange: (e) => updateSample(idx, 'command', e.target.value),
            })),
            h('td', null, h('input', {
              className: 'roost-input', type: 'number', value: s.level,
              onChange: (e) => updateSample(idx, 'level', e.target.value),
            })),
            boolCell(s, idx, 'isOwner'),
            boolCell(s, idx, 'mentioned'),
            h('td', null, h('button', {
              type: 'button', className: 'roost-btn',
              disabled: samples.length <= 1,
              onClick: () => removeSample(idx),
            }, '删除'))))))),
      checkResult ? h('div', { className: 'roost-note', style: { marginTop: 8 } },
        checkResult.valid === false
          ? h('div', { style: { color: 'var(--bad)' } },
            `dry-run 校验未通过：${checkResult.message || checkResult.error || '语法不合法'}`)
          : h('div', null,
            `dry-run 校验通过：${checkResult.description || '（无中文解释）'}`),
        Array.isArray(checkResult.results)
          ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 } },
            checkResult.results.map((x) => h(Pill, {
              key: x.index, tone: x.pass ? 'ok' : '',
            }, `样例 ${Number(x.index) + 1}：${x.pass ? '命中' : '不命中'}`)))
          : null) : null),
  )
}

export { PluginFiltersTab }
