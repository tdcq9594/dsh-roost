import { h, useState } from './runtime.mjs'
import { post } from './requests.mjs'
import { Dropdown, Sec } from './controls.mjs'

/** 更新：版本与更新说明 + 反馈群。属于「这台机器怎么维护」，不跟聊天设置混。 */
/**
 * 5.7 模拟测试：假主人 / 假群友发一句，逐步显示每一层怎么处理。
 *
 * 这页**只读**——它调 `/simulate/run`，服务端跑纯函数、一条都不真发。
 * 所以界面上不设「确认发送」之类的东西，文案也要把「不会真发」说在前面，
 * 否则用户会以为自己在测试群里发了条消息。
 *
 * 为什么不做成弹窗：结果有 6 层，弹窗里滚起来很难看；而且改一句话再跑一次
 * 是高频动作，整页留得住输入框和上一次结果。
 */
const SIM_PERSONAS = [
  { id: 'owner', label: '主人（私聊）', kind: 'c2c', bucket: 'owner', name: '主人', mentioned: false },
  { id: 'member', label: '群友（@ 她）', kind: 'group', bucket: 'member', name: '群友', mentioned: true },
  { id: 'stranger', label: '群友（没 @）', kind: 'group', bucket: 'member', name: '群友', mentioned: false },
]

function SimTab({ toast }) {
  const [text, setText] = useState('')
  const [persona, setPersona] = useState('owner')
  const [busy, setBusy] = useState(false)
  const [res, setRes] = useState(null)

  const run = async () => {
    if (!text.trim()) return toast('先写一句要模拟的话')
    const p = SIM_PERSONAS.find((x) => x.id === persona) || SIM_PERSONAS[0]
    setBusy(true)
    const r = await post('/simulate/run', {
      text, kind: p.kind, mentioned: p.mentioned, bucket: p.bucket, name: p.name,
    })
    setBusy(false)
    if (r.ok === false) return toast(r.message || '模拟失败')
    setRes(r)
  }

  const mark = (ok) => (ok === true ? '✓' : ok === false ? '✗' : '·')
  const tone = (ok) => (ok === true ? 'var(--ok)' : ok === false ? 'var(--bad)' : 'var(--muted, #888)')

  /** 每层展开一行最关键的细节，其余不铺开——面板不是日志 */
  const detailLine = (s) => {
    const d = s.detail || {}
    if (s.layer === 'inbound') return d.rendered ? `AI 看到的是：${d.rendered}` : ''
    if (s.layer === 'model') {
      if (!d.provider) return d.effort ? `思考强度：${d.effort}` : ''
      return `${d.provider} / ${d.model}${d.effort ? ` · 强度 ${d.effort}` : ''}（${d.source}）`
    }
    if (s.layer === 'tools') {
      if (!d.available) return ''
      const cut = d.denied?.length ? `；收走：${d.denied.slice(0, 6).join('、')}${d.denied.length > 6 ? '…' : ''}` : ''
      return `能用 ${d.available.length} / ${d.total} 个${cut}`
    }
    if (s.layer === 'decide') {
      if (d.cooling) return `冷却中，会等 ${Math.ceil((d.delayMs || 0) / 1000)} 秒再把消息一起交出去`
      return d.force ? '这句是「明确在叫她」，刹车策略不拦' : ''
    }
    return ''
  }

  return h('div', null,
    h(Sec, {
      n: '01', title: '发一句试试',
      right: res
        ? h('button', {
          type: 'button', className: 'roost-btn',
          onClick: () => {
            const lines = [`【模拟结果】${res.summary}`]
            for (const s of res.steps || []) lines.push(`${mark(s.ok)} ${s.title}：${s.reason}`)
            lines.push('（本次是 dry run，一条消息都没真发）')
            navigator.clipboard?.writeText(lines.join('\n')).then(
              () => toast('已复制'),
              () => toast('复制失败，手动选一下吧'),
            )
          },
        }, '复制结果')
        : null,
    },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '假扮一个人发一句话，看框架会怎么处理。**不会真的发出去**，也不会写投递账本、不动冷却和配额。'),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-start' } },
        h(Dropdown, {
          className: 'roost-input', style: { width: 'auto', minWidth: 140 },
          value: persona, onChange: (e) => setPersona(e.target.value),
        }, SIM_PERSONAS.map((p) => h('option', { key: p.id, value: p.id }, p.label))),
        h('textarea', {
          className: 'roost-input', rows: 3, value: text,
          placeholder: '比如：在吗 / 今天好热 / /roll',
          style: { flex: '1 1 320px', minWidth: 220, resize: 'vertical' },
          onChange: (e) => setText(e.target.value),
          onKeyDown: (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) run() },
        }),
        h('button', {
          type: 'button', className: 'roost-btn roost-btn-primary',
          disabled: busy, onClick: run,
        }, busy ? '算着…' : '跑一次'),
      ),
    ),

    res
      ? h(Sec, { n: '02', title: '每一层怎么处理' },
        h('div', {
          className: 'roost-note',
          style: {
            marginBottom: 10, padding: '8px 10px', borderRadius: 8,
            background: res.verdict === 'reply' ? 'rgba(0,160,90,.08)' : 'rgba(160,160,160,.10)',
          },
        }, res.summary),
        h('div', { className: 'roost-list' },
          (res.steps || []).map((s, i) =>
            h('div', { key: i, className: 'roost-item', style: { alignItems: 'flex-start' } },
              h('span', { style: { flex: '0 0 14px', color: tone(s.ok), fontWeight: 700 } }, mark(s.ok)),
              h('span', { className: 't' },
                h('div', { style: { fontWeight: 600 } }, s.title),
                h('div', { className: 'roost-muted', style: { fontSize: 11.5 } }, s.reason),
                detailLine(s)
                  ? h('div', { className: 'roost-muted', style: { fontSize: 11, marginTop: 2, opacity: .8 } }, detailLine(s))
                  : null,
              ),
            ),
          ),
        ),
        h('div', { className: 'roost-note', style: { marginTop: 10 } },
          '出站内容取决于模型输出，模拟不跑模型（跑一次要花钱，结果也不可复现）——这里只算「会不会发、走哪条通道、要不要等」。'),
      )
      : null,
  )
}

export { SimTab }
