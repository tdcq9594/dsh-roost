import { h, useEffect, useState } from './runtime.mjs'
import { Sec } from './controls.mjs'
import { FeatureGroup } from './features.mjs'

/**
 * 聊天页（2026-11-26）：她**怎么把一句话说出去**。
 *
 * 这些开关原来是权限页「她会做什么」里的一坨。用户在权限页找「引用回复」
 * 本来就不顺手，而它们既不属于人格（不是她是谁）、也不属于记忆
 * （不是她记得什么）、更不属于群聊策略（那是「接不接」不是「怎么说」），
 * 是 33 个开关里唯一没有归属页的一域，所以单开一页挂在「人设」组。
 *
 * 页内两个页签照群聊策略页的做法（`PAGE_TABS` + `display:none`）：
 * 只切显示、不卸载，草稿和滚动位置都不会丢。
 */
function TalkTab({ feat, quick, toast, reload, busy, subHint, setTab, config, saveCfg }) {
  const VIEWS = [['say', '说话方式'], ['queue', '排队与插话']]
  const [view, setView] = useState('say')
  /** 三级跳转：别的页点「去调这一段」可以直达某个页签（见 RoostPage 的 `goTab`） */
  useEffect(() => {
    if (subHint && VIEWS.some(([id]) => id === subHint)) setView(subHint)
  }, [subHint])

  /**
   * 说话方式只放三样。引用回复 / 引用概率 / 撤回**不在这儿**：
   * 群聊策略页「所有群默认」的最后一张卡早就有这三个控件，还带概率滑杆
   * 与撤回时限说明。这边再画一份就是两份 UI 写同一份 `config.qqTools`，
   * 谁也看不见对方改了什么——所以这里只留一行指路。
   */
  const SAY = ['qqTools', 'closing', 'sendFile', 'chatDupSimilarity', 'chatDupThreshold', 'chatDupWindowSec', 'chatDupMinLen']
  const QUEUE = ['steerInGroup', 'queueMax', 'queueMinBudgetSec']
  /**
   * 兜底：`FEATURE_HOME` 以后新增的 talk 开关如果没被上面两个清单点到名，
   * 一律挂到「排队与插话」末尾，宁可位置不理想也不能从界面上消失。
   */
  const covered = new Set([...SAY, ...QUEUE])
  const rest = (feat?.features || [])
    .filter((f) => f.home === 'talk' && !covered.has(f.id))
    .map((f) => f.id)

  return h('div', null,
    h('div', { className: 'roost-note' },
      '这几个开关原来在「权限 → 她会做什么」里。它们管的是「怎么把一句话说出去」，'
      + '和「谁能用什么工具」是两件事，所以搬到这一页。改完都是下一条消息生效。'),
    h('div', { className: 'roost-subtabs' },
      VIEWS.map(([id, label]) => h('button', {
        key: id, type: 'button', className: 'roost-subtab',
        'data-on': view === id ? '1' : '0',
        onClick: () => setView(id),
      }, label))),
    h('div', { className: 'roost-pane', style: { display: view === 'say' ? '' : 'none' } },
      h(Sec, {
        n: '01', title: '说话方式',
        right: h('span', { className: 'roost-note', style: { margin: 0 } }, '分段 · 收尾 · 附件'),
      },
        h(FeatureGroup, {
          feat, quick, toast, reload, busy,
          groups: [
            { label: '分段与退场', ids: ['qqTools'] },
            { label: '收尾与附件', ids: ['closing', 'sendFile'] },
          ],
        }),
        /**
         * U63 出站去重（`chat.outboundDedup`）：独立卡片，保存只写新键。
         * 旧 `chat.dupSimilarity` 由配置层迁移清理（保存后不再落盘）。
         */
        (() => {
          const dd = config?.chat?.outboundDedup || {}
          const numOr = (v, d) => {
            const n = Number(v)
            return Number.isFinite(n) ? n : d
          }
          const cur = {
            enabled: dd.enabled === true,
            threshold: numOr(dd.threshold, 0.45),
            windowSec: numOr(dd.windowSec, 600),
            minLen: numOr(dd.minLen, 8),
            maxCompare: numOr(dd.maxCompare, 3),
            maxChars: numOr(dd.maxChars, 2000),
            segmentDedupe: dd.segmentDedupe === true,
          }
          const saveDd = (patch) => {
            if (!saveCfg) { toast('配置还没读到，等一下再试'); return }
            saveCfg({ chat: { outboundDedup: { ...cur, ...patch } } })
          }
          return h('div', {
            className: 'roost-note',
            style: { marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--line-soft)' },
          },
            h('div', { style: { fontSize: 12.5, fontWeight: 600, marginBottom: 6 } }, '出站去重（默认关）'),
            h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
              h('input', {
                type: 'checkbox', checked: cur.enabled,
                disabled: !saveCfg || Boolean(busy),
                onChange: (e) => saveDd({ enabled: Boolean(e.target.checked) }),
              }), '同一段别发两遍（长回合复述抑制）'),
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8, fontSize: 12 } },
              h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
                '阈值（0.2–0.9）',
                h('input', {
                  className: 'roost-input', type: 'number', min: 0.2, max: 0.9, step: 0.05, style: { width: 70 },
                  value: cur.threshold,
                  disabled: !saveCfg || Boolean(busy),
                  onChange: (e) => {
                    const n = Number(e.target.value)
                    if (!Number.isFinite(n)) return toast('阈值填 0.2–0.9')
                    saveDd({ threshold: Math.min(0.9, Math.max(0.2, n)) })
                  },
                }), '（推荐 0.45）')),
            h('details', { style: { marginTop: 8 } },
              h('summary', { style: { fontSize: 12, cursor: 'pointer' } }, '高级：时间窗 / 最短长度 / 比较条数 / 同轮分段'),
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8, fontSize: 12 } },
                h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
                  '时间窗',
                  h('input', {
                    className: 'roost-input', type: 'number', min: 0, max: 3600, style: { width: 74 },
                    value: cur.windowSec,
                    disabled: !saveCfg || Boolean(busy),
                    onChange: (e) => {
                      const n = Number(e.target.value)
                      if (!Number.isFinite(n)) return toast('时间窗填 0–3600 秒')
                      saveDd({ windowSec: Math.min(3600, Math.max(0, Math.round(n))) })
                    },
                  }), '秒（0=关）'),
                h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
                  '最短字数',
                  h('input', {
                    className: 'roost-input', type: 'number', min: 1, max: 20, style: { width: 58 },
                    value: cur.minLen,
                    disabled: !saveCfg || Boolean(busy),
                    onChange: (e) => {
                      const n = Number(e.target.value)
                      if (!Number.isFinite(n)) return toast('最短字数填 1–20')
                      saveDd({ minLen: Math.min(20, Math.max(1, Math.round(n))) })
                    },
                  })),
                h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
                  '比较条数',
                  h('input', {
                    className: 'roost-input', type: 'number', min: 1, max: 5, style: { width: 52 },
                    value: cur.maxCompare,
                    disabled: !saveCfg || Boolean(busy),
                    onChange: (e) => {
                      const n = Number(e.target.value)
                      if (!Number.isFinite(n)) return toast('比较条数填 1–5')
                      saveDd({ maxCompare: Math.min(5, Math.max(1, Math.round(n))) })
                    },
                  })),
                h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
                  '最长比较',
                  h('input', {
                    className: 'roost-input', type: 'number', min: 200, max: 4000, step: 100, style: { width: 66 },
                    value: cur.maxChars,
                    disabled: !saveCfg || Boolean(busy),
                    onChange: (e) => {
                      const n = Number(e.target.value)
                      if (!Number.isFinite(n)) return toast('最长比较填 200–4000')
                      saveDd({ maxChars: Math.min(4000, Math.max(200, Math.round(n))) })
                    },
                  }), '字'),
                h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
                  h('input', {
                    type: 'checkbox', checked: cur.segmentDedupe,
                    disabled: !saveCfg || Boolean(busy),
                    onChange: (e) => saveDd({ segmentDedupe: Boolean(e.target.checked) }),
                  }), '同轮分段也去重（默认关）')),
              h('div', { className: 'roost-muted', style: { fontSize: 11, marginTop: 6 } },
                '短句、URL/代码、媒体/卡片、模型标记、引用、否定/数字改口一律放行；被拦不入已发记录。')))
        })(),
        /** 私聊「正在输入」与上游重试：后端真读，原来只能改 config.json */
        h('div', {
          className: 'roost-note',
          style: { marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--line-soft)' },
        },
          h('div', { style: { fontSize: 12.5, fontWeight: 600, marginBottom: 6 } }, '正在输入与上游重试'),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            h('input', {
              type: 'checkbox', checked: config?.chat?.typing !== false,
              disabled: !saveCfg || Boolean(busy),
              onChange: (e) => saveCfg({
                chat: { ...(config?.chat || {}), typing: Boolean(e.target.checked) },
              }),
            }), '私聊回话前先显示「正在输入」（默认开）'),
          h('details', { style: { marginTop: 8 } },
            h('summary', { style: { fontSize: 12, cursor: 'pointer' } }, '上游重试（网关挂掉时补一轮，默认开）'),
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8, fontSize: 12 } },
              h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
                h('input', {
                  type: 'checkbox', checked: config?.chat?.upstreamRetry?.enabled !== false,
                  disabled: !saveCfg || Boolean(busy),
                  onChange: (e) => saveCfg({
                    chat: {
                      ...(config?.chat || {}),
                      upstreamRetry: {
                        ...(config?.chat?.upstreamRetry || {}),
                        enabled: Boolean(e.target.checked),
                      },
                    },
                  }),
                }), '开启'),
              h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
                '补几次',
                h('input', {
                  className: 'roost-input', type: 'number', min: 0, max: 3, style: { width: 54 },
                  value: config?.chat?.upstreamRetry?.attempts ?? 1,
                  onChange: (e) => {
                    const n = Number(e.target.value)
                    if (!Number.isFinite(n)) return toast('补几次填 0–3')
                    saveCfg({
                      chat: {
                        ...(config?.chat || {}),
                        upstreamRetry: {
                          ...(config?.chat?.upstreamRetry || {}),
                          attempts: Math.min(3, Math.max(0, Math.round(n))),
                        },
                      },
                    })
                  },
                })),
              h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
                '等多久',
                h('input', {
                  className: 'roost-input', type: 'number', min: 0, max: 30000, step: 500, style: { width: 74 },
                  value: config?.chat?.upstreamRetry?.delayMs ?? 3000,
                  onChange: (e) => {
                    const n = Number(e.target.value)
                    if (!Number.isFinite(n)) return toast('等待毫秒填 0–30000')
                    saveCfg({
                      chat: {
                        ...(config?.chat || {}),
                        upstreamRetry: {
                          ...(config?.chat?.upstreamRetry || {}),
                          delayMs: Math.min(30000, Math.max(0, Math.round(n))),
                        },
                      },
                    })
                  },
                }), '毫秒'),
              h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
                '整轮总预算',
                h('input', {
                  className: 'roost-input', type: 'number', min: 30, max: 600, style: { width: 64 },
                  value: config?.chat?.upstreamRetry?.budgetSec ?? 170,
                  onChange: (e) => {
                    const n = Number(e.target.value)
                    if (!Number.isFinite(n)) return toast('总预算填 30–600 秒')
                    saveCfg({
                      chat: {
                        ...(config?.chat || {}),
                        upstreamRetry: {
                          ...(config?.chat?.upstreamRetry || {}),
                          budgetSec: Math.min(600, Math.max(30, Math.round(n))),
                        },
                      },
                    })
                  },
                }), '秒')),
            h('div', { className: 'roost-muted', style: { fontSize: 11, marginTop: 6 } },
              '只对上游 5xx / 网关挂掉补一轮；blocked / empty / busy 重投只会刷屏。'))),
        /**
         * 引用 / 撤回不重复渲染，只指路。写成 `roost-note` + 一个 chip，
         * 而不是再开一张卡：那两项在群聊策略页已经有完整控件与说明。
         */
        h('div', {
          className: 'roost-note',
          style: { marginTop: 14, paddingTop: 10, borderTop: '1px solid var(--line-soft)' },
        },
          '「引用回复 / 引用概率 / 说错了能自己撤回」在群聊策略页的最后一张卡——'
          + '那边有概率滑杆和撤回时限说明，改的是同一份配置，这里不再放第二份。',
          h('button', {
            type: 'button', className: 'roost-chip',
            style: { marginLeft: 8 },
            onClick: () => { if (setTab) setTab('groupchat') },
          }, '去群聊策略 ↗'),
        ),
      )),
    h('div', { className: 'roost-pane', style: { display: view === 'queue' ? '' : 'none' } },
      h(Sec, {
        n: '02', title: '排队与插话',
        right: h('span', { className: 'roost-note', style: { margin: 0 } }, '只在消息来不及回时起作用'),
      },
        h('div', { className: 'roost-note' },
          '她正忙着回上一条时又来一条，是排队、插话还是先放着——这一组决定这个。'
          + '平时不用管，觉得「回得太慢 / 老被打断」再来调。'),
        h(FeatureGroup, {
          feat, quick, toast, reload, busy,
          groups: [{ label: '', ids: [...QUEUE, ...rest] }],
        }),
      )),
  )
}

export { TalkTab }
