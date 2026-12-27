import { h, useCallback, useEffect, useState } from './runtime.mjs'
import { get, post } from './requests.mjs'
import { AtRow, Pill, Sec } from './controls.mjs'
import { PageModal } from './dialogs.mjs'

/**
 * 聊天指令摘要卡（U56）：逐条开关与逐条覆盖迁到独立页签「指令管理」，
 * 设置页只留摘要 + 跳转入口。旧 `commands.enabled` / `disabled` 配置口径
 * 与 `saveCfg` 保存路径保持兼容（后端指令页也支持改 enabled）。
 */
function CommandCard({ config, saveCfg, toast, setTab }) {
  const [view, setView] = useState(null)
  const load = useCallback(async () => {
    const r = await get('/panel/chat-commands').catch(() => null)
    if (r?.ok === false) return toast?.(r.message || '读不到命令状态')
    setView(r)
  }, [])
  useEffect(() => { load() }, [load])

  const enabled = view?.enabled !== false
  const rows = Array.isArray(view?.rows) ? view.rows : []
  const active = rows.filter((x) => !x.effectiveDisabled).length
  const report = view?.report || null
  const fmtAt = (ts) => {
    const d = new Date(Number(ts) || 0)
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN')
  }

  return h(Sec, {
    n: '02', title: '聊天指令',
    right: h('button', {
      type: 'button', className: 'roost-btn',
      onClick: () => setTab && setTab('commands'),
    }, '指令管理 ↗'),
  },
    h('div', { className: 'roost-note', style: { margin: 0 } },
      '群里直接发 /model、/dstatus 这些指令。别名、禁用触发名、冷却与权限覆盖统一在「指令管理」页编辑；这里只显示摘要。'),
    h('div', { className: 'roost-at-status' },
      h(Pill, { tone: enabled ? 'ok' : '' }, enabled ? '已开' : '关着'),
      h(Pill, { tone: view?.support ? 'ok' : 'warn' },
        view?.support ? '框架支持命令' : '框架较旧，不支持'),
      h(Pill, null, view ? `${active} / ${rows.length} 条可用` : '读取中…'),
      h(Pill, null, report?.at ? `上次上报 ${fmtAt(report.at)}` : '还没上报过')),
    report?.error
      ? h('div', { className: 'roost-note', style: { color: 'var(--bad)' } }, `上次上报失败：${report.error}`)
      : null,
    Array.isArray(report?.renamed) && report.renamed.length
      ? h('div', { className: 'roost-note', style: { color: 'var(--warn)' } },
        '框架改了名：' + report.renamed.map((x) => `${x.from} → ${x.to}`).join('；'))
      : null,
    Array.isArray(report?.rejected) && report.rejected.length
      ? h('div', { className: 'roost-note', style: { color: 'var(--bad)' } },
        '没装上：' + report.rejected.map((x) => `${x.name || x.from}（${x.reason || ''}）`).join('；'))
      : null,
  )
}

/** 权限 1–5 刻度中文名（0 未知·永不满足，不提供勾选） */
const COMMAND_AUTHORITY_LABELS = { 5: '主人', 4: '管理员', 3: '群管', 2: '助手', 1: '普通成员' }
const COMMAND_AUTHORITY_ALL = [1, 2, 3, 4, 5]

function commandGateLevelsOf(row) {
  if (row?.declaredGate?.ownerOnly) return [5]
  if (row?.declaredGate?.admin) return [4, 5]
  return COMMAND_AUTHORITY_ALL
}

function splitCommandAliases(text) {
  const out = []
  for (const part of String(text || '').split(/[,，、\s]+/)) {
    const v = part.trim().toLowerCase()
    if (v && !out.includes(v)) out.push(v)
  }
  return out
}

/**
 * 指令管理页（U56）：宿主内置指令 + 扩展 ui.commands 的别名 / 禁用触发名 /
 * 冷却 / 0–5 权限覆盖。读 `GET /panel/chat-commands`，写 `POST /commands/save`。
 */
function CommandsTab({ toast }) {
  const [view, setView] = useState(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [notice, setNotice] = useState('')
  const [editing, setEditing] = useState(null)
  const [aliasesText, setAliasesText] = useState('')
  const [disabledDraft, setDisabledDraft] = useState([])
  const [cooldownText, setCooldownText] = useState('0')
  const [authDraft, setAuthDraft] = useState([])
  const [saving, setSaving] = useState(false)
  const [draftErr, setDraftErr] = useState('')

  const loadView = useCallback(async () => {
    setLoading(true)
    try {
      const r = await get('/panel/chat-commands').catch(() => null)
      if (!r || r.ok === false) {
        setErr(r?.message || '读不到指令清单（接口没通）')
        return
      }
      setView(r)
      setErr('')
    } finally { setLoading(false) }
  }, [])
  useEffect(() => { loadView() }, [loadView])

  const rows = Array.isArray(view?.rows) ? view.rows : []
  /** 198：框架命令只读视图（旧框架 available:false） */
  const fwView = view?.frameworkCommands && typeof view.frameworkCommands === 'object' && !Array.isArray(view.frameworkCommands)
    ? view.frameworkCommands : null
  const fwRows = Array.isArray(fwView?.rows) ? fwView.rows : []
  const enabled = view?.enabled !== false
  const enabledCount = rows.filter((x) => !x.effectiveDisabled).length
  const report = view?.report || null
  const fmtAt = (ts) => {
    const d = new Date(Number(ts) || 0)
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN')
  }

  const draftTriggers = editing
    ? [editing.name, ...(editing.declaredAliases || []), ...splitCommandAliases(aliasesText)]
        .filter((x, i, arr) => Boolean(x) && arr.indexOf(x) === i)
    : []
  const draftGate = editing ? commandGateLevelsOf(editing) : COMMAND_AUTHORITY_ALL
  const initialAuthors = editing
    ? ((Array.isArray(editing.authorities) && editing.authorities.length ? editing.authorities : draftGate)
        .filter((x) => draftGate.includes(x)))
    : []
  const dirty = Boolean(editing) && (
    splitCommandAliases(aliasesText).join(',') !== (editing.customAliases || []).join(',')
    || JSON.stringify([...disabledDraft].sort()) !== JSON.stringify([...(editing.disabledNames || [])].sort())
    || String(Math.round(Number(String(cooldownText).trim() || '0')) || 0) !== String(Number(editing.cooldownSec) || 0)
    || JSON.stringify([...authDraft].sort()) !== JSON.stringify([...initialAuthors].sort())
  )

  const openEditor = (row) => {
    setEditing(row)
    setAliasesText((row.customAliases || []).join('，'))
    setDisabledDraft([...(row.disabledNames || [])])
    setCooldownText(String(Number(row.cooldownSec) || 0))
    const allowed = commandGateLevelsOf(row)
    const init = Array.isArray(row.authorities) && row.authorities.length ? row.authorities : allowed
    setAuthDraft(init.filter((x) => allowed.includes(x)))
    setDraftErr('')
    setErr('')
  }

  const callSave = async (payload, okText) => {
    setSaving(true)
    setDraftErr('')
    setErr('')
    setNotice('')
    try {
      const r = await post('/commands/save', { revision: view?.revision || '', ...payload })
      if (!r || r.ok === false) {
        const msg = r?.message || r?.error || '保存失败'
        if (r?.httpStatus === 409) {
          const text = msg || '配置在别处改过了，请刷新后再试'
          setDraftErr(text)
          toast?.(text)
          await loadView()
          return false
        }
        if (r?.httpStatus === 404) {
          const text = msg || '这个命令不存在了（扩展可能被卸载）'
          setDraftErr(text)
          toast?.(text)
          setEditing(null)
          await loadView()
          return false
        }
        setDraftErr(msg)
        toast?.(msg)
        return false
      }
      const renamed = Array.isArray(r.report?.renamed) ? r.report.renamed : []
      const rejected = Array.isArray(r.report?.rejected) ? r.report.rejected : []
      const warns = []
      if (renamed.length) warns.push('框架改了名：' + renamed.map((x) => `${x.from} → ${x.to}`).join('；'))
      if (rejected.length) warns.push('没装上：' + rejected.map((x) => `${x.name || x.from}（${x.reason || ''}）`).join('；'))
      setNotice(warns.join('；'))
      toast?.(warns.length ? `已保存（${warns.join('；')}）` : (okText || '已保存'))
      setEditing(null)
      await loadView()
      return true
    } catch (e) {
      const text = '请求失败：' + (e?.message || e)
      setDraftErr(text)
      toast?.(text)
      return false
    } finally {
      setSaving(false)
    }
  }

  const saveEditor = async () => {
    if (!editing) return
    const cdRaw = String(cooldownText).trim()
    const cd = cdRaw === '' ? 0 : Number(cdRaw)
    if (!Number.isFinite(cd) || cd < 0 || cd > 86400) {
      setDraftErr('冷却秒数要在 0–86400 之间')
      toast?.('冷却秒数要在 0–86400 之间')
      return
    }
    const selected = authDraft.filter((x) => draftGate.includes(x))
    const allAllowed = draftGate.every((x) => selected.includes(x))
    const override = {
      aliases: splitCommandAliases(aliasesText),
      disabledNames: [...new Set(disabledDraft)].filter((x) => draftTriggers.includes(x)),
      cooldownSec: Math.round(cd),
      authorities: allAllowed ? [] : selected,
    }
    await callSave({ key: editing.key, override }, '已保存')
  }

  const resetEditor = async () => {
    if (!editing) return
    await callSave({ key: editing.key, reset: true }, '已恢复默认（删除该条覆盖）')
  }

  const toggleGlobal = async (next) => {
    setSaving(true)
    setErr('')
    setNotice('')
    try {
      const r = await post('/commands/save', { enabled: Boolean(next), revision: view?.revision || '' })
      if (!r || r.ok === false) {
        const msg = r?.message || '保存失败'
        setErr(msg)
        toast?.(msg)
        if (r?.httpStatus === 409) await loadView()
        return
      }
      toast?.(next ? '已打开宿主指令' : '已关闭宿主指令')
      await loadView()
    } catch (e) {
      const text = '请求失败：' + (e?.message || e)
      setErr(text)
      toast?.(text)
    } finally {
      setSaving(false)
    }
  }

  const editor = editing
    ? h(PageModal, {
        title: `编辑指令 /${editing.name}`,
        width: 'min(680px,100%)',
        onClose: () => { if (!saving) setEditing(null) },
      },
      h('div', { className: 'roost-note' },
        `${editing.ownerName || editing.source} · 键 ${editing.key}`),
      draftErr
        ? h('div', { className: 'roost-note', style: { color: 'var(--bad)', marginBottom: 6 } }, draftErr)
        : null,
      h(AtRow, {
        label: '自定义别名',
        hint: `声明别名已有 ${(editing.declaredAliases || []).length} 个，合计最多 ${view?.limits?.maxAliases || 4} 个；用逗号或空格分隔`,
      }, h('input', {
        className: 'roost-input', value: aliasesText, disabled: saving,
        placeholder: '例如：选模型',
        onChange: (e) => setAliasesText(e.target.value),
      })),
      h(AtRow, {
        label: '禁用触发名',
        hint: '勾上即禁用该触发词（主名 / 声明别名 / 自定义别名）',
      }, h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
        draftTriggers.length
          ? draftTriggers.map((t) => h('label', {
              key: t, style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 },
            },
              h('input', {
                type: 'checkbox', checked: disabledDraft.includes(t), disabled: saving,
                onChange: (e) => setDisabledDraft(e.target.checked
                  ? [...new Set([...disabledDraft, t])]
                  : disabledDraft.filter((x) => x !== t)),
              }), t === editing.name ? `${t}（主名）` : t))
          : h('span', { className: 'roost-faint' }, '没有可禁用的触发名'))),
      h(AtRow, {
        label: '冷却（秒）',
        hint: '0 = 不冷却；按「命令 + 群 + 用户」限制，重启清零；上限 86400',
      }, h('input', {
        className: 'roost-input', type: 'number', min: 0, max: 86400,
        value: cooldownText, disabled: saving,
        onChange: (e) => setCooldownText(e.target.value),
      })),
      h(AtRow, {
        label: '允许的权限档',
        hint: '只能收紧（声明门以内）；全选或不选都表示跟随命令声明门',
      }, h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
        draftGate.map((lv) => h('label', {
          key: lv, style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 },
        },
          h('input', {
            type: 'checkbox', checked: authDraft.includes(lv), disabled: saving,
            onChange: (e) => setAuthDraft(e.target.checked
              ? [...new Set([...authDraft, lv])].sort((a, b) => a - b)
              : authDraft.filter((x) => x !== lv)),
          }), `${lv} ${COMMAND_AUTHORITY_LABELS[lv] || ''}`)))),
      dirty
        ? h('div', { className: 'roost-note', style: { color: 'var(--warn, #b8860b)' } }, '有未保存的改动')
        : null,
      h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 12, flexWrap: 'wrap' } },
        h('button', {
          type: 'button', className: 'roost-btn', disabled: !dirty || saving,
          onClick: () => openEditor(editing),
        }, '还原草稿'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: saving,
          onClick: resetEditor,
        }, '恢复默认（删除覆盖）'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: saving,
          onClick: () => setEditing(null),
        }, '取消'),
        h('button', {
          type: 'button', className: 'roost-primary', disabled: saving,
          onClick: saveEditor,
        }, saving ? '保存中…' : '保存')),
    )
    : null

  return h('div', null,
    editor,
    h(Sec, {
      n: '01', title: '指令清单',
      right: h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        h('button', {
          type: 'button', className: 'roost-btn', disabled: loading,
          onClick: () => loadView(),
        }, loading ? '读取中…' : '刷新'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: saving || !view,
          onClick: () => toggleGlobal(!enabled),
        }, enabled ? '关闭宿主指令' : '打开宿主指令')),
    },
      h('div', { className: 'roost-note' },
        '宿主内置指令与扩展声明的聊天指令可在此改别名、禁用触发名、冷却与权限覆盖。'
        + '权限只能收紧（声明门仍由框架先判）；冷却按命令 + 群 + 用户计，重启清零；'
        + '框架插件命令由框架注册，本页不可改（见下方只读说明）。'),
      h('div', { className: 'roost-at-status' },
        h(Pill, { tone: enabled ? 'ok' : '' }, enabled ? '宿主指令已开' : '宿主指令关着'),
        h(Pill, { tone: view?.support ? 'ok' : 'warn' }, view?.support ? '框架支持命令' : '框架较旧，不支持'),
        h(Pill, null, view ? `${enabledCount} / ${rows.length} 条可用` : '读取中…'),
        h(Pill, null, report?.at ? `上次上报 ${fmtAt(report.at)}` : '还没上报过')),
      err ? h('div', { className: 'roost-note', style: { color: 'var(--bad)' } }, err) : null,
      notice ? h('div', { className: 'roost-note', style: { color: 'var(--warn, #b8860b)' } }, notice) : null,
      report?.error
        ? h('div', { className: 'roost-note', style: { color: 'var(--bad)' } }, `上次上报失败：${report.error}`)
        : null,
      Array.isArray(report?.renamed) && report.renamed.length
        ? h('div', { className: 'roost-note', style: { color: 'var(--warn, #b8860b)' } },
          '框架改了名：' + report.renamed.map((x) => `${x.from} → ${x.to}`).join('；'))
        : null,
      Array.isArray(report?.rejected) && report.rejected.length
        ? h('div', { className: 'roost-note', style: { color: 'var(--bad)' } },
          '没装上：' + report.rejected.map((x) => `${x.name || x.from}（${x.reason || ''}）`).join('；'))
        : null,
      h('div', { className: 'roost-list', style: { marginTop: 8 } },
        loading && !rows.length
          ? h('div', { className: 'roost-empty' }, '读取中…')
          : rows.length
            ? rows.map((row) => h('div', {
                key: row.key, className: 'roost-item', style: { display: 'block', padding: '10px 0' },
              },
                h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                  h('span', { className: 'roost-mono', style: { fontWeight: 600 } }, `${view?.prefix || '/'}${row.name}`),
                  h(Pill, { tone: row.source === 'host' ? '' : 'ok' },
                    row.source === 'host' ? 'DSH 内置' : `扩展 ${row.ownerName}`),
                  row.effectiveDisabled ? h(Pill, { tone: 'bad' }, '已禁用') : null,
                  row.hidden ? h(Pill, { tone: 'warn' }, '主名隐藏') : null,
                  h('span', { className: 'roost-faint' },
                    row.declaredGate?.ownerOnly ? '仅主人' : row.declaredGate?.admin ? '管理员以上' : '所有成员'),
                  h('button', {
                    type: 'button', className: 'roost-btn', style: { marginLeft: 'auto' },
                    disabled: saving,
                    onClick: () => openEditor(row),
                  }, '编辑')),
                row.desc ? h('div', { className: 'd', style: { marginTop: 4 } }, row.desc) : null,
                h('div', { className: 'd', style: { marginTop: 4, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
                  h('span', null, `别名：${[...(row.declaredAliases || []), ...(row.customAliases || [])].length
                    ? [...(row.declaredAliases || []), ...(row.customAliases || [])].join('、')
                    : '无'}`),
                  row.disabledNames?.length ? h(Pill, { tone: 'warn' }, `禁用 ${row.disabledNames.join('、')}`) : null,
                  Number(row.cooldownSec) > 0 ? h(Pill, null, `冷却 ${row.cooldownSec}s`) : null,
                  h(Pill, null, `权限 ${(row.authorities || []).map((x) => COMMAND_AUTHORITY_LABELS[x] || x).join('/') || '声明门'}`)),
              ))
            : h('div', { className: 'roost-empty' }, '还没有可管理的指令。')),
      ),
    h(Sec, { n: '02', title: '框架插件命令（只读）' },
      h('div', { className: 'roost-note' },
        view?.framework?.note || '框架插件命令由框架注册，本页不可改；重名由框架自动改名'),
      fwView?.available && fwRows.length
        ? [
            fwView.truncated
              ? h('div', { className: 'roost-note', style: { marginTop: 6 } },
                  `只读展示前 ${fwRows.length} 条（框架共 ${fwView.total ?? fwRows.length} 条）`)
              : null,
            h('div', { className: 'roost-list fw-commands', style: { marginTop: 8 } },
              fwRows.map((fwRow) => h('div', {
                key: fwRow.key, className: 'roost-item', style: { display: 'block', padding: '10px 0' },
              },
                h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                  h('span', { className: 'roost-mono', style: { fontWeight: 600 } }, `${view?.prefix || '/'}${fwRow.name}`),
                  h(Pill, { tone: fwRow.source === 'core' ? '' : fwRow.source === 'ext' ? 'ok' : 'warn' },
                    fwRow.source === 'core' ? '框架内核' : fwRow.source === 'ext' ? '扩展命令' : `框架插件${fwRow.plugin ? ' · ' + fwRow.plugin : ''}`),
                  fwRow.ownerOnly ? h(Pill, { tone: 'warn' }, '仅主人') : null,
                  fwRow.admin ? h(Pill, { tone: 'warn' }, '管理员以上') : null,
                  fwRow.globalAdmin ? h(Pill, { tone: 'warn' }, '全局管理员') : null,
                  fwRow.hidden ? h(Pill, null, '隐藏') : null,
                  fwRow.aliasOf ? h(Pill, null, `别名 → ${fwRow.aliasOf}`) : null,
                ),
                fwRow.desc ? h('div', { className: 'd', style: { marginTop: 4 } }, fwRow.desc) : null,
                h('div', { className: 'd', style: { marginTop: 4, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
                  fwRow.usage ? h('span', null, `用法：${fwRow.usage}`) : null,
                  fwRow.pattern ? h('span', null, `匹配：${fwRow.pattern}`) : null,
                  fwRow.pluginId ? h('span', { className: 'roost-faint' }, `插件 ${fwRow.pluginId}`) : null,
                  fwRow.section ? h('span', { className: 'roost-faint' }, `分组 ${fwRow.section}`) : null,
                  h('span', { className: 'roost-faint' }, '只读，本页不可改')),
              )),
            ),
          ]
        : h('div', { className: 'roost-note', style: { marginTop: 6 } },
            fwView?.available
              ? '框架暂未返回插件命令；以上为只读说明。'
              : '旧框架不支持读取插件命令（此区自动隐藏）；以上为只读说明。'),
      h('div', { className: 'roost-note', style: { marginTop: 6 } },
        '框架内核保留名（不可被别名占用）：' + ((view?.reserved || []).join('、') || '—')),
      h('div', { className: 'roost-note', style: { marginTop: 6 } },
        '脚本动作没有 ui.commands 声明清单，脚本命令由脚本自身在动作层处理，不在本页覆盖范围内。')),
  )
}

export { CommandCard, CommandsTab }
