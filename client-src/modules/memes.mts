import { h, useEffect, useState } from './runtime.mjs'
import { get, post } from './requests.mjs'
import { Sec } from './controls.mjs'
import { ConfirmLink } from './summary-ui.mjs'

/**
 * 梗库：全局词条（命中才注入）。
 *
 * 为什么不放在人格页：词条**不跟人设走**——换人格它还在，同一个梗也不用
 * 复制进每个人格文件。为什么要单独一页而不是一个弹窗：这是用户会反复
 * 往里加东西的地方（导入自己的词库），得像图库一样能翻、能搜、能删。
 */
function MemesTab({ toast }) {
  const [rows, setRows] = useState(null)
  const [limits, setLimits] = useState(null)
  const [q, setQ] = useState('')
  const [draft, setDraft] = useState({ title: '', aliases: '', summary: '' })
  const [importText, setImportText] = useState('')
  /** 回复体检（AI 味）：只检测，结果就地显示，不写回任何东西 */
  const [checkText, setCheckText] = useState('')
  const [check, setCheck] = useState(null)
  const [busy, setBusy] = useState('')
  /** 204（G1-27 U47 B3）：只读「试查」——走 POST /memes/lookup，不写词条/不落盘 */
  const [lookupQ, setLookupQ] = useState('')
  const [lookupRows, setLookupRows] = useState(null)
  const [lookupBusy, setLookupBusy] = useState(false)
  const LOOKUP_VIA = {
    exact: '字面（完全）', contains: '字面（包含）', initials: '首字母',
    'initials-contains': '首字母（包含）', fuzzy: '模糊',
  }
  const runLookup = async () => {
    const query = String(lookupQ || '').trim()
    if (!query) { setLookupRows(null); return }
    setLookupBusy(true)
    try {
      const r = await post('/memes/lookup', { query, limit: 3 })
      if (r?.ok === false) { setLookupRows(null); toast(r.message || '试查失败'); return }
      setLookupRows(Array.isArray(r?.rows) ? r.rows : [])
    } catch (e) {
      setLookupRows(null)
      toast('试查失败：' + (e?.message || e))
    } finally { setLookupBusy(false) }
  }

  const load = async () => {
    try {
      const r = await get('/memes')
      setRows(Array.isArray(r?.entries) ? r.entries : [])
      setLimits(r?.limits || null)
    } catch { setRows([]) }
  }
  useEffect(() => { if (!rows) load() }, [])

  const act = async (payload, done) => {
    setBusy(payload.action || 'x')
    try {
      const r = await post('/memes', payload)
      if (Array.isArray(r?.entries)) setRows(r.entries)
      toast(r?.message || (r?.ok ? done : '没成功'))
      return r
    } catch (e) {
      toast('请求失败：' + (e?.message || e))
      return null
    } finally { setBusy('') }
  }

  const add = async () => {
    const r = await act({ action: 'add', entry: draft }, '已添加')
    /** 只有真写进去了才清表单——失败时留着让人改了再点，别让人重打一遍 */
    if (r?.ok) setDraft({ title: '', aliases: '', summary: '' })
  }

  const doImport = () => {
    let data
    try {
      data = JSON.parse(importText || '[]')
    } catch {
      toast('不是合法 JSON。支持 [{title, aliases, summary}] 或 {"entries":[…]')
      return
    }
    const entries = Array.isArray(data) ? data : (Array.isArray(data?.entries) ? data.entries : null)
    if (!entries) { toast('要一个数组，或带 entries 数组的对象'); return }
    act({ action: 'import', entries }, '导入完成')
  }

  const keyword = String(q || '').trim().toLowerCase()
  const shown = (rows || []).filter((x) => !keyword
    || String(x.title || '').toLowerCase().includes(keyword)
    || (x.aliases || []).some((a) => String(a).toLowerCase().includes(keyword))
    || String(x.summary || '').toLowerCase().includes(keyword))

  return h('div', null,
    h(Sec, { n: '01', title: '梗库' },
      h('div', { className: 'roost-note' },
        '群里说到这些词时，词条会随那一轮的提示词一起注入（最多 2 条）。'
        + '它和人设里的「世界书」用的是同一套「命中才注入」，差别是**不跟人设走**：换人格、换群都还在。'
        + (limits ? ` 上限 ${limits.maxEntries} 条，标题 ${limits.title} 字、释义 ${limits.summary} 字。` : '')),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8, alignItems: 'center' } },
        h('input', {
          className: 'roost-input', style: { flex: '1 1 200px' },
          placeholder: '搜标题 / 别名 / 释义', value: q,
          onChange: (e) => setQ(e.target.value),
        }),
        h('span', { className: 'roost-faint' }, rows === null ? '读取中…' : `${shown.length} / ${rows.length} 条`),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: busy === 'load',
          onClick: () => { setBusy('load'); load().finally(() => setBusy('')) },
        }, '刷新'),
        rows && rows.length
          ? h(ConfirmLink, {
              label: '清空词库',
              confirmLabel: `确认清空 ${rows.length} 条`,
              disabled: !!busy,
              onConfirm: () => act({ action: 'clear' }, '已清空'),
            })
          : null,
      ),
      h('div', { className: 'roost-list roost-scroll', style: { marginTop: 8, maxHeight: 380 } },
        rows === null
          ? h('div', { className: 'roost-empty' }, '读取中…')
          : shown.length
            ? shown.map((x) => h('div', { key: x.title, className: 'ext-row' },
                h('span', { className: 't' },
                  x.title,
                  (x.aliases || []).length
                    ? h('span', { className: 'd' }, ` · 别名：${x.aliases.join('、')}`)
                    : null,
                  h('div', { className: 'd', style: { marginTop: 2 } }, x.summary),
                ),
                h(ConfirmLink, {
                  label: '删',
                  confirmLabel: '确认删',
                  danger: false,
                  disabled: !!busy,
                  onConfirm: () => act({ action: 'remove', title: x.title }, '已删除'),
                }),
              ))
            : h('div', { className: 'roost-empty' }, keyword ? '没有匹配的词条。' : '还没有词条，下面加一条，或导入自己的词库。'),
      ),
    ),
    h(Sec, { n: '02', title: '加一条' },
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        h('input', {
          className: 'roost-input', style: { flex: '1 1 160px' },
          placeholder: '词条（必填，如「叠甲」）', value: draft.title,
          onChange: (e) => setDraft({ ...draft, title: e.target.value }),
        }),
        h('input', {
          className: 'roost-input', style: { flex: '1 1 160px' },
          placeholder: '别名，逗号分隔（可空）', value: draft.aliases,
          onChange: (e) => setDraft({ ...draft, aliases: e.target.value }),
        }),
      ),
      h('textarea', {
        className: 'roost-input', style: { width: '100%', marginTop: 8, minHeight: 62 },
        placeholder: '释义（必填）：一句话说清别人用这个词时是什么意思',
        value: draft.summary,
        onChange: (e) => setDraft({ ...draft, summary: e.target.value }),
      }),
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 } },
        h('button', {
          type: 'button', className: 'roost-primary', disabled: !!busy,
          onClick: add,
        }, busy === 'add' ? '保存中…' : '添加 / 覆盖同名词条'),
        h('span', { className: 'roost-faint' }, '同名词条会被覆盖，不会变成两条。'),
      ),
    ),
    h(Sec, { n: '03', title: '批量导入' },
      h('div', { className: 'roost-note' },
        '粘贴 JSON 数组，每项 `{ "title": "…", "aliases": ["…"], "summary": "…" }`；也认 `{"entries": […]} `。'
        + '**全部合法才写入**，有一条不合格就一条都不写。同名词条按覆盖处理。'),
      h('textarea', {
        className: 'roost-input', style: { width: '100%', marginTop: 8, minHeight: 110, fontFamily: 'monospace' },
        placeholder: '[{"title":"赛博考古","summary":"翻旧帖旧视频了解当时流行的事"},…]',
        value: importText,
        onChange: (e) => setImportText(e.target.value),
      }),
      h('div', { style: { display: 'flex', gap: 8, marginTop: 6 } },
        h('button', {
          type: 'button', className: 'roost-btn', disabled: !!busy || !importText.trim(),
          onClick: doImport,
        }, busy === 'import' ? '导入中…' : '导入'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: !!busy,
          onClick: () => {
            const sample = JSON.stringify([
              { title: '电子榨菜', aliases: [], summary: '吃饭时看的轻松视频' },
            ], null, 2)
            setImportText(sample)
          },
        }, '填个样例'),
      ),
    ),
    h(Sec, { n: '04', title: '回复体检' },
      h('div', { className: 'roost-note' },
        '贴一段她说过的话（或你准备让她说的话），看有没有「模型腔」。'
        + '**只看不改**：她的语气来自人格正文，自动改写会把人格改掉，所以这里只标位置。'),
      h('textarea', {
        className: 'roost-input', style: { width: '100%', marginTop: 8, minHeight: 90 },
        placeholder: '作为AI助手，我建议你先……总的来说，希望对你有帮助。',
        value: checkText,
        onChange: (e) => { setCheckText(e.target.value); setCheck(null) },
      }),
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 } },
        h('button', {
          type: 'button', className: 'roost-btn', disabled: !!busy || !checkText.trim(),
          onClick: async () => {
            setBusy('check')
            try {
              const r = await post('/ai-flavor/check', { text: checkText })
              setCheck(r?.ok === false ? { summary: r.message || '检查失败', hits: [] } : r)
            } catch (e) {
              setCheck({ summary: '检查失败：' + (e?.message || e), hits: [] })
            } finally { setBusy('') }
          },
        }, busy === 'check' ? '检查中…' : '检查'),
        check?.summary
          ? h('span', {
              className: 'roost-note', style: { margin: 0, color: check.verdict === 'strong' ? 'var(--bad)' : undefined },
            }, check.summary)
          : null,
      ),
      check?.hits?.length
        ? h('div', { className: 'roost-list', style: { marginTop: 8 } },
            check.hits.map((x, i) => h('div', { key: i, className: 'ext-row' },
              h('span', { className: 't' },
                h('span', { className: 'roost-code' }, x.text),
                h('span', { className: 'd', style: { marginLeft: 8 } }, x.note),
              ),
            )))
        : null,
    ),
    /**
     * 204（G1-27 U47 B3）：只读「试查」——与 lookup_meme 同一评分口径，但走面板
     * 只读路由 `/memes/lookup`：不改词条、不落盘、不调写接口、不占模型轮配额。
     */
    h(Sec, { n: '05', title: '试查（只读）' },
      h('div', { className: 'roost-note' },
        '查一下某句话会命中哪些词条：展示命中词条、命中方式与分数。'
        + '**只读**：不改词条、不落盘、不调用写接口，也不占模型每轮的查询次数。'),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8, alignItems: 'center' } },
        h('input', {
          className: 'roost-input', style: { flex: '1 1 200px' },
          placeholder: '输入一句话或拼音首字母（如 破防 / pf）',
          value: lookupQ,
          onChange: (e) => { setLookupQ(e.target.value); setLookupRows(null) },
          onKeyDown: (e) => { if (e.key === 'Enter') runLookup() },
        }),
        h('button', {
          type: 'button', className: 'roost-btn',
          disabled: lookupBusy || !lookupQ.trim(),
          onClick: runLookup,
        }, lookupBusy ? '试查中…' : '试查'),
        lookupRows !== null
          ? h('span', { className: 'roost-faint' }, `命中 ${lookupRows.length} 条`)
          : null,
      ),
      lookupRows !== null
        ? (lookupRows.length
            ? h('div', { className: 'roost-list', style: { marginTop: 8 } },
                lookupRows.map((x, i) => h('div', { key: i, className: 'ext-row' },
                  h('span', { className: 't' },
                    h('span', { className: 'roost-code' }, String(x?.key || '')),
                    h('span', { className: 'd', style: { marginLeft: 8 } },
                      `${LOOKUP_VIA[x?.via] || String(x?.via || '未知')} · ${Number(x?.score) || 0} 分`),
                    x?.text ? h('div', { className: 'd', style: { marginTop: 2 } }, String(x.text)) : null,
                  ),
                )))
            : h('div', { className: 'roost-empty', style: { marginTop: 8 } }, '没有命中词条。'))
        : null,
    ),
  )
}

export { MemesTab }
