import { h } from './runtime.mjs'
import { Pill, Sec } from './controls.mjs'
import { Bar, Row } from './summary-ui.mjs'
import { ago } from './format.mjs'
import { post } from './requests.mjs'
import { USAGE_SOURCE_LABELS } from './usage.mjs'

/* ---------------- 上下文（压缩 + 注入） ---------------- */

/**
 * 2.7：单独进 `context` 隐藏页时保留 01–05 编号；拼进「排障」页时
 * 传 `numbered: false`——那里 LogsTab 已经有一个 01，再来一组 01
 * 会让人以为编号乱了。分区用 `.roost-diag-h` 标题区分，不靠编号。
 */
function ContextTab({ ctxInfo, mind, usageInfo, stickers, toast, reload, busy, numbered = true }) {
  /** 计费 token = 三个互不重叠的桶之和（和 compact 的命中率同一口径） */
  const billedOf = (b) => Number((b?.uncached || 0) + (b?.cacheRead || 0) + (b?.cacheWrite || 0))
  const p = ctxInfo?.pressure || {}
  const th = ctxInfo?.cfg || {}
  const b = mind?.budgets?.memory || {}
  const pct = p.percent
  /**
   * `usageInfo` 有、但 `total` 缺（老服务端 / 中间层返回 `{}`）时不能直接点。
   * 以前 `usageInfo.total.output` 会抛，整页进 `RenderBoundary` 变成
   * 「面板渲染出错」——「排障」和「上下文」两页都会中。
   */
  const ut = usageInfo?.total || {}
  /**
   * 088-2b：按来源（近 7 天）。`bySource` 由服务端 `usage.summary()` 给出
   * （key 为来源枚举，可能含 `unknown` 残差）；旧服务端可能缺字段、
   * 中间层可能给数组/非对象——一律当「无来源明细」，不能把整节打崩。
   */
  const bySrc = usageInfo?.bySource && typeof usageInfo.bySource === 'object' && !Array.isArray(usageInfo.bySource)
    ? usageInfo.bySource as Record<string, any>
    : null
  const srcEntries = bySrc
    ? Object.entries(bySrc)
        .map(([key, v]: [string, any], i) => ({ key, v, i, billed: billedOf(v) }))
        .sort((a, b) => (b.billed - a.billed) || (a.i - b.i))
    : []
  const totalBilled = Number(billedOf(ut))
  /** 金额列只在服务端明确声明有价（priced === true）的来源存在时才出现 */
  const srcShowCost = srcEntries.some(({ v }) => v?.cost && v.cost.priced === true)
  const srcTh = { textAlign: 'left' as const, padding: '4px 8px', fontWeight: 600, borderBottom: '1px solid var(--line-soft)' }
  const srcTd = { padding: '4px 8px', borderBottom: '1px solid var(--line-soft)' }

  return h('div', null,
    h(Sec, { n: numbered ? '01' : null, title: '窗口占用', right: h('button', { type: 'button', className: 'roost-btn', onClick: reload }, '刷新') },
      pct == null
        ? h('div', { className: 'roost-empty' },
            '读不到占用。服务商还没回报过用量时会这样——这时按轮数兜底：聊到 ',
            h('span', { className: 'roost-code' }, th.maxTurns ?? 40),
            ' 轮会压一次。')
        : h('div', null,
            h('div', { className: 'roost-mood-row', style: { marginBottom: 6 } },
              h('span', { className: 'roost-mood-k' }, '占用'),
              h(Bar, { v: pct / 100 }),
              h('span', { className: 'roost-mood-w' }, pct.toFixed(1) + '%'),
            ),
            h('div', { className: 'roost-note' },
              `已用 ${(p.projected || p.tokens || 0).toLocaleString()} / ${(p.window || 0).toLocaleString()} tokens`),
          ),
      h('div', { className: 'roost-note' },
        /**
         * 2026-12-03 起日常压缩改成 DSH 摘要续聊，换会话退为手动/误归档兜底。
         * 文案必须跟着分支走：还写「到 85% 就换新会话」会让用户以为它在自动换，
         * 实际根本不动——「说了不动」比「没说」更难查。
         *
         * 下面那个「约 20%」是写死的：面板读不到 `cordis.patch.yml`。
         * 改 yml 的 `thresholdRatio` 时必须同步这一句，否则用户看到的数是旧的。
         */
        th.autoSwap === true
          ? `自动换会话已打开：群聊到 ${th.atPercentGroup ?? 85}%、私聊到 ${th.atPercentC2C ?? 75}% 就换新会话。`
            + '换一次会话 prompt 缓存整段失效，只有在摘要续聊不够用时才建议开。'
          : '日常压缩交给引擎：会话用到约 20% 就把最旧那段换成摘要、接着聊，缓存只从替换点起失效。'
            + '这里不再自动换会话（那会打掉整个缓存），需要时用下面「现在就压一次」手动换。'),
    ),

    h(Sec, { n: numbered ? '02' : null, title: '压缩' },
      ctxInfo?.last
        ? h('div', null,
            h(Row, { k: '上次' }, `${ago(ctxInfo.last.at)} · 开场 ${ctxInfo.last.openingLen} 字`),
            h(Row, { k: '会话' },
              h('span', { className: 'roost-mono' }, `${String(ctxInfo.last.from).slice(-8)} → ${String(ctxInfo.last.to).slice(-8)}`),
            ),
          )
        : h('div', { className: 'roost-empty' }, '还没压过'),
      /**
       * 缓存命中率：调阈值的唯一依据。
       *
       * 上面那个数是"压的那一刻旧会话累计多少"——压完就换新会话、
       * 从零开始，所以它没有第二次机会，只能在压的瞬间记下来。
       * 下面那个是当前会话的实时值，两个放在一起看才知道阈值该往哪调。
       */
      h('div', { style: { marginTop: 10 } },
        h(Row, { k: '当前命中' },
          p?.usage?.cacheHit == null
            ? '还没有用量数据'
            : `${p.usage.cacheHit.toFixed(1)}%（读 ${(p.usage.cacheRead || 0).toLocaleString()} / 计费 ${(p.usage.billed || 0).toLocaleString()}）`),
        (ctxInfo?.history || []).slice(-3).reverse().map((h2, i) =>
          h(Row, { k: i === 0 ? '压之前' : '' },
            `${ago(h2.at)} · 占用 ${h2.percent == null ? '—' : h2.percent.toFixed(0) + '%'}`
            + ` · 命中 ${h2.cacheHit == null ? '—' : h2.cacheHit.toFixed(1) + '%'}`),
        ),
      ),
      h('div', { className: 'roost-note' },
        '命中率低 = 缓存反复失效，多半是压得太勤或者注入的东西每轮都在变。'),
      h('div', { style: { display: 'flex', gap: 8, marginTop: 10 } },
        h('button', {
          type: 'button', className: 'roost-primary', disabled: busy,
          onClick: async () => {
            const r = await post('/compact', {})
            toast(r.ok ? '换好了，新的开场已经就位' : (r.why || r.message || '没换成'))
            reload()
          },
        }, busy ? '压着…' : '现在就压一次'),
      ),
      h('div', { className: 'roost-note' },
        '换会话不等于删对话：旧会话原样留着，随时回去翻。新会话的第一句会带摘要 + 最近原话 + 没办完的约定。'),
    ),

    h(Sec, { n: numbered ? '03' : null, title: '这一轮注入了什么' },
      !mind
        ? h('div', { className: 'roost-empty' }, '还没聊过，读不到注入内容')
        : h('div', null,
            h('div', { className: 'roost-muted', style: { fontSize: 12, marginBottom: 4 } },
              `稳定段 ${b.staticLen ?? 0} 字（进 system prompt，缓存可复用）`),
            h('pre', { className: 'roost-pre' }, mind.memoryStaticText || '（空）'),
            h('div', { className: 'roost-muted', style: { fontSize: 12, margin: '10px 0 4px' } },
              `易变段 ${b.dynamicLen ?? 0} 字（拼在用户消息前，不污染缓存）`),
            h('pre', { className: 'roost-pre' }, mind.memoryDynamicText || '（空）'),
            stickers
              ? h('div', { className: 'roost-note' },
                  `表情包：order 901 · ${stickers.items?.length || 0} 张 · 约 ${stickers.chars || 0} 字`
                  + '（进稳定段，跟着缓存走）')
              : null,
            h('div', { className: 'roost-note' },
              '分成两段就是为了让 system prompt 的前缀保持稳定。每轮都变的东西塞进系统提示，等于每轮主动作废一次缓存。'),
          ),
    ),

    h(Sec, { n: numbered ? '04' : null, title: '记忆工具' },
      mind?.tools
        ? h('div', null,
            h(Row, { k: '状态' },
              mind.tools.ok
                ? h('span', null, h(Pill, { tone: 'ok' }, '已挂上'), ' ', mind.tools.names.join('、'))
                : h('span', null, h(Pill, { tone: 'warn' }, '没挂上'), ' ', mind.tools.reason),
            ),
            h('div', { className: 'roost-note' },
              '挂上了她才能主动翻日记（memory_search）、主动记东西（memory_note）。没挂上只是少了这两手，自动注入照常。'),
          )
        : h('div', { className: 'roost-empty' }, '还没聊过'),
    ),

    /**
     * 用量：回答用户真正会问的两个问题——这个群这个月花了多少、哪个群最费。
     * 上面那些是「调阈值用的实时数」，这里是「账单口径的累计数」，两回事。
     */
    h(Sec, { n: numbered ? '05' : null, title: '用量' },
      !usageInfo
        ? h('div', { className: 'roost-empty' }, '还没有用量数据（要先聊过，且服务商回报过 usage）')
        : h('div', null,
            h(Row, { k: '近 7 天' },                  /**
               * **只统计 token，不折算金额。**
               * 订阅制、免费额度、自建模型都不按 token 收钱，
               * 硬乘一个单价出来的美元数不是账单，只会误导。
               */
              `计费 ${Number(billedOf(ut)).toLocaleString()}`
              + ` · 输出 ${Number(ut.output || 0).toLocaleString()}`
              + ` · 命中 ${ut.cacheHit == null ? '—' : ut.cacheHit + '%'}`),
            h(Row, { k: '轮数' }, String(ut.turns || 0)),
            Object.entries(usageInfo.chats || {})
              .sort((a, b) => billedOf(b[1]) - billedOf(a[1]))
              .slice(0, 3)
              .map(([cid, v]: [string, any], i) =>
                h(Row, { k: i === 0 ? '最多' : '' },
                  `${String(cid).slice(0, 8)} · ${v.turns} 轮 · 计费 ${Number(billedOf(v)).toLocaleString()}`),
              ),
            h('div', { style: { marginTop: 10 } },
              h('div', { className: 'roost-muted', style: { fontSize: 12, marginBottom: 4 } }, '按来源（近 7 天）'),
              !bySrc || Object.keys(bySrc).length === 0
                ? h('div', { className: 'roost-muted' }, '暂无按来源明细（旧记录未分来源）')
                : h('div', { style: { maxHeight: 220, overflow: 'auto', border: '1px solid var(--line-soft)', borderRadius: 8 } },
                    h('table', { style: { width: '100%', borderCollapse: 'collapse', fontSize: 12 } },
                      h('thead', null,
                        h('tr', null,
                          h('th', { style: srcTh }, '来源'),
                          h('th', { style: srcTh }, '轮次'),
                          h('th', { style: srcTh }, '计费 token'),
                          h('th', { style: srcTh }, '占比'),
                          h('th', { style: srcTh }, '命中'),
                          srcShowCost ? h('th', { style: srcTh }, '金额') : null,
                        ),
                      ),
                      h('tbody', null,
                        srcEntries.map(({ key, v, billed }) =>
                          h('tr', { key },
                            h('td', { style: srcTd }, USAGE_SOURCE_LABELS[key] || key),
                            h('td', { style: srcTd }, String(v?.turns || 0)),
                            h('td', { style: srcTd }, Number(billed).toLocaleString()),
                            h('td', { style: srcTd }, totalBilled > 0 ? `${(billed / totalBilled * 100).toFixed(1)}%` : '—'),
                            h('td', { style: srcTd }, v?.cacheHit == null ? '—' : `${v.cacheHit}%`),
                            srcShowCost
                              ? h('td', { style: srcTd }, v?.cost && v.cost.priced === true ? `¥${Number(v.cost.yuan || 0).toFixed(2)}` : '—')
                              : null,
                          ),
                        ),
                      ),
                    ),
                  ),
            ),
          ),
      h('div', { className: 'roost-note' },
        '这里只统计 token，不折算金额——订阅制或免费额度下算出来的美元数不是账单。'
        + '按「天 × 会话」记在 data/usage.json，只存数字不存内容。'),
    ),
  )
}

export { ContextTab }
