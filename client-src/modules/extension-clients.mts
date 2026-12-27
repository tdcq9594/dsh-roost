import { h, useEffect, useRef, useState } from './runtime.mjs'
import { EXT_POST } from './extension-info.mjs'
import { Sec } from './controls.mjs'
import { scopeNote } from './tools.mjs'
import { ConfirmLink } from './summary-ui.mjs'

/**
 * 「加载更多」的合并规则（纯函数，单测直接调）。
 *
 * `base` 是**发请求那一刻**的快照。请求在途时列表可能被新建 / 吊销重置过
 * （它们也调 `load()`），拿旧 `base` 覆盖会把已吊销的行写回去、行数也会多。
 * 所以两个前提不成立就返回 `null`，由调用方丢掉这份响应：
 *   · 当前行数必须还是发请求时那个数（没被重置过）；
 *   · 服务端 `total` 必须没变（没人在期间增删）。
 *
 * 合并按 id 去重：offset 分页在「期间增删」时必然错位，去重至少不会重复渲染
 * （重复 key 会让 React 报错、也会让计数看起来不对）。
 */
function mergeClientPage(cur, page, base) {
  const curRows = (cur && cur.rows) || []
  if (!cur || curRows.length !== base.length) return null
  if (Number(page.total) !== Number(cur.total)) return null
  const seen = new Set(base.map((c) => c.id))
  return {
    ...cur,
    total: Number(page.total) || 0,
    limit: Number(page.limit) || 20,
    hasMore: Boolean(page.hasMore),
    rows: [...curRows, ...((page.rows || []).filter((c) => !seen.has(c.id)))],
  }
}

/** 接入页：发放带 agent:write 的客户端令牌（阶段 3 缺口 2 的落点）。 */
function ExtClientsBlock({ toast }) {
  const [data, setData] = useState(null)
  const [name, setName] = useState('')
  /** §7 最小授权：默认一个 scope 都不给，高权限要单独勾 + 二次确认。 */
  const [scopes, setScopes] = useState([])
  const [confirm, setConfirm] = useState(false)
  const [issued, setIssued] = useState(null)
  const [busy, setBusy] = useState(false)
  const [moreBusy, setMoreBusy] = useState(false)
  /**
   * 列表分页。
   *
   * 一个扩展一个 `ext:<id>` 令牌，装得多的机器这张表会很长；`limit=20`
   * 一页，`offset` 往后翻。**新建 / 吊销之后一律从第 0 页重来**：分页状态
   * 留着会让「刚发的令牌」落到看不见的页上，看起来像没发出去。
   */
  /** 关键词（后端按名字 / id / scope 过滤）。空串 = 不过滤 */
  const [q, setQ] = useState('')
  /** 列表请求在途：防连点 / 连按回车打出多个请求 */
  const [listBusy, setListBusy] = useState(false)
  /** 请求序号：慢的旧响应不许盖掉新的一次搜索（「清空」后尤其明显） */
  const listSeq = useRef(0)
  const load = async ({ append = false, q: qOverride }: any = {}) => {
    /** `qOverride` 给「清空」用：`setQ` 之后这次渲染的闭包还是旧值 */
    const term = qOverride === undefined ? q : qOverride
    const base = append && data ? (data.rows || []) : []
    const seq = ++listSeq.current
    setListBusy(true)
    try {
      const r = await EXT_POST('extensions.clients.list', { limit: 20, offset: base.length, q: term })
      if (seq !== listSeq.current) return
      if (r?.ok === false) { toast(r.message || '读不到令牌列表'); return }
      if (!append) {
        setData({
          availableScopes: r.availableScopes || [],
          total: Number(r.total) || 0,
          limit: Number(r.limit) || 20,
          hasMore: Boolean(r.hasMore),
          rows: r.rows || [],
        })
        return
      }
      /** 条数变了说明期间增删过，offset 已经不可信：退回第 0 页重来一遍 */
      if (data && Number(r.total) !== Number(data.total)) {
        await load()
        return
      }
      /** 函数式更新：用**当前** state 合并，不能用闭包里那份旧快照 */
      setData((cur) => mergeClientPage(cur, r, base) || cur)
    } finally {
      /** 只有最新那次才复位忙态：否则先回来的旧请求会把按钮提前放开 */
      if (seq === listSeq.current) setListBusy(false)
    }
  }
  useEffect(() => { load() }, [])
  const create = async () => {
    setBusy(true)
    try {
      const r = await EXT_POST('extensions.clients.create', { name, scopes, confirm })
      toast(r.message || (r.ok ? '已生成' : '生成失败'))
      if (r.ok) { setIssued(r); setName(''); setScopes([]); setConfirm(false) }
      await load()
    } finally { setBusy(false) }
  }
  const revoke = async (id) => {
    const r = await EXT_POST('extensions.clients.revoke', { id })
    toast(r.message || (r.ok ? '已吊销' : '吊销失败'))
    await load()
  }
  const toggle = (s) => setScopes(scopes.includes(s) ? scopes.filter((x) => x !== s) : [...scopes, s])
  /** A4：原来一页一张卡，「发令牌」和「管令牌」挤在一起；拆成两张，控件一个不少 */
  return h('div', null,
    h(Sec, { n: '01', title: '扩展 /v1 客户端令牌' },
    h('div', { className: 'roost-note' },
      '独立会话的 agent.* 需要 agent:write。默认最小授权（不给任何 scope）；勾高权限 scope 还要再勾一次「我确认授予」。令牌只存 hash，明文只显示一次；扩展令牌由安装/卸载自动管理，不在这里发。'),
    h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
      h('input', {
        className: 'roost-input', placeholder: '客户端名字（可留空）', value: name,
        onChange: (e) => setName(e.target.value),
      }),
      h('button', { type: 'button', className: 'roost-btn', disabled: busy, onClick: create }, '生成令牌'),
    ),
    h('div', { className: 'roost-list' },
      (data?.availableScopes || []).map((s) => h('label', { key: s, className: 'roost-item', style: { display: 'inline-flex', gap: 4, marginRight: 10 } },
        h('input', { type: 'checkbox', checked: scopes.includes(s), onChange: () => { toggle(s); setConfirm(false) } }),
        h('span', { className: 'roost-code' }, s + scopeNote(s)),
      )),
    ),
    h('label', { className: 'roost-note', style: { display: 'inline-flex', gap: 6, alignItems: 'center' } },
      h('input', { type: 'checkbox', checked: confirm, onChange: (e) => setConfirm(e.target.checked) }),
      '我确认授予高权限 scope（agent:write / say:write / prompt:write / config:write / group:write / proactive:write）',
    ),
    issued
      ? h('div', { className: 'roost-note', style: { color: 'var(--ok)' } },
          `只显示这一次：${issued.id} / ${issued.token}`,
          h('br'),
          '把它填到扩展的启动环境里；刷新页面后就再也读不出来了。')
      : null,
    ),
    h(Sec, { n: '02', title: '已经发出去的令牌' },
      h('div', { className: 'roost-note' },
        '明文只在生成时显示一次，服务端只存 hash。这里能吊销的是面板发放的令牌；扩展自己的由安装 / 卸载自动管理，不在这里发。'),
      /**
       * 搜索框。后端一直支持 `q`（名字 / id / scope 子串），但前端没入口，
       * 等于白做（2026-11 复核）。回车才发请求，别每敲一个字打一次。
       */
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', margin: '6px 0' } },
        h('input', {
          /** 后端只匹配 name / id（`ext-panel.js` 的 `q`），别在文案里承诺 scope */
          className: 'roost-input', placeholder: '按名字 / id 搜（回车）', value: q,
          style: { flex: 1, minWidth: 160 },
          onChange: (e) => setQ(e.target.value),
          onKeyDown: (e) => { if (e.key === 'Enter' && !listBusy) load() },
        }),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: listBusy,
          onClick: () => { if (!listBusy) load() },
        }, listBusy ? '搜…' : '搜索'),
        q
          ? h('button', {
              type: 'button', className: 'roost-btn',
              /** 显式把空串传给这一趟，别依赖 `setQ` 之后的新渲染 */
              onClick: () => { setQ(''); load({ q: '' }) },
            }, '清空')
          : null,
      ),
      (data?.rows || []).length
        ? h('div', { className: 'roost-list' },
            data.rows.map((c) => h('div', { key: c.id, className: 'roost-item' },
              h('span', { className: 't' },
                `${c.name} · ${c.id}`,
                h('span', { className: 'd' }, ` · ${c.kind === 'ext' ? '扩展自动管理' : '面板发放'} · ${(c.scopes || []).join('、') || '无 scope'}`),
              ),
              c.kind === 'panel'
                ? h(ConfirmLink, { label: '吊销', confirmLabel: '确认吊销', onConfirm: () => revoke(c.id) })
                : null,
            )),
          )
        : h('div', { className: 'roost-empty' }, '还没有客户端。'),
      /**
       * 分页脚：只有真超过一页才出现，否则「共 N 条」这种文案纯属噪音。
       * `total` 是**过滤后**的总数（关键词搜过的也是它），不是全库条数。
       */
      (data?.total || 0) > (data?.limit || 20)
        ? h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 8 } },
            h('span', { className: 'roost-muted', style: { fontSize: 10.5 } },
              `已显示 ${(data.rows || []).length} / ${data.total} 条`),
            data.hasMore
              ? h('button', {
                  type: 'button', className: 'roost-btn', disabled: moreBusy,
                  onClick: async () => {
                    setMoreBusy(true)
                    try { await load({ append: true }) } finally { setMoreBusy(false) }
                  },
                }, moreBusy ? '翻…' : '加载更多')
              : null,
          )
        : null,
    ),
  )
}

export { ExtClientsBlock, mergeClientPage }
