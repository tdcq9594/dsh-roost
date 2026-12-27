import { h, useCallback, useEffect, useState } from './runtime.mjs'
import { get, post } from './requests.mjs'
import { Sec } from './controls.mjs'

/* ---------------- 治理 ---------------- */

/**
 * 治理：谁在用、引用有没有失效、体检 + 批量清理。
 *
 * 首屏**不扫描**（`health: null`），显示「未扫描」而不是四张 0——
 * 0 会被读成「没问题」，那比不显示更糟。
 */
function GovPanel({ toast, reload, tick, onAfter }) {
  const [gov, setGov] = useState(null)
  const [busy, setBusy] = useState(false)
  const [picked, setPicked] = useState([])
  const [tagDraft, setTagDraft] = useState('')

  const load = useCallback(async (scan) => {
    const r = await get('/personas/gov' + (scan ? '?scan=1' : ''))
    if (r.ok === false) return toast(r.message || '读不到治理信息')
    setGov(r)
    /**
     * **重复项默认勾好**。
     *
     * 理由是这两类建议的性质不同：
     *   · 「内容重复」是**确定的冗余**，两份一模一样的卡，删一份不会有任何损失；
     *   · 「长期未用」要人判断（可能只是这阵子没聊），不能替他决定。
     *
     * 敢默认勾是因为删除**可撤销**（`/personas/batch/undo`，留最近 5 批），
     * 而且按钮上就写着「删除选中（N）」——数字变了用户看得见。
     */
    setPicked(((r.health && r.health.suggestions) || [])
      .filter((x) => x.why === '内容重复')
      .map((x) => x.id))
  }, [toast])

  useEffect(() => { load(false) }, [load, tick])

  const run = async (fn) => {
    setBusy(true)
    try {
      await fn()
    } finally {
      setBusy(false)
    }
  }

  const toggle = (id) => setPicked((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]))

  if (!gov) return h('div', { className: 'roost-empty' }, '读着…')

  const health = gov.health
  const batches = gov.batches || []

  return h('div', { style: { marginTop: 8 } },
    h(Sec, { title: '正在用' },
      h('div', { className: 'roost-note', style: { marginTop: 4, color: gov.currentOk === false ? '#c0392b' : undefined } },
        `全局：${gov.currentLabel || gov.current}` + (gov.currentOk === false ? '（不存在，已回退 default）' : '')),
      (gov.refs || []).length
        ? h('div', { className: 'roost-list', style: { marginTop: 6 } },
            gov.refs.map((r) => h('div', { key: r.chatId, className: 'roost-item' },
              h('span', { className: 't', style: { color: r.ok ? undefined : '#c0392b' } },
                `${String(r.chatId).slice(0, 10)}… → ${r.ok ? r.label : `${r.id}（不存在，已回退 default）`}`),
            )))
        : h('div', { className: 'roost-note', style: { marginTop: 4 } }, '没有按会话指定的人格'),
    ),

    h(Sec, { title: '体检', right: h('button', {
      type: 'button', className: 'roost-btn', disabled: busy,
      onClick: () => run(async () => {
        await load(true)
        toast('扫完了')
      }),
    }, health ? '重新扫描' : '开始扫描') },
      !health
        ? h('div', { className: 'roost-empty' }, '未扫描——点右上角「开始扫描」')
        : h('div', null,
            h('div', { className: 'roost-note', style: { marginTop: 4 } },
              `高危 ${health.risky.length} · 重复 ${health.dup.length} 组 · 长期未用 ${health.stale.length} · 超预算 ${health.big.length}`),
            (gov.invalid || []).length
              ? h('div', { className: 'roost-note', style: { color: '#c0392b', marginTop: 4 } },
                  `引用失效 ${gov.invalid.length} 个会话（已静默回退 default）`)
              : null,

            h('div', { style: { marginTop: 10, fontSize: 12, fontWeight: 650 } },
              '清理建议',
              (health.dup || []).length
                ? h('span', { style: { fontWeight: 400, opacity: 0.6, marginLeft: 8 } },
                    '重复项已经帮你勾好了 —— 删掉的那份可以点下面的「撤销」找回')
                : null),
            (health.suggestions || []).length
              ? h('div', { className: 'roost-list' },
                  health.suggestions.map((s) => h('div', { key: s.id, className: 'roost-item' },
                    h('label', { className: 't', style: { display: 'flex', gap: 8, alignItems: 'center' } },
                      h('input', {
                        type: 'checkbox',
                        checked: picked.includes(s.id),
                        onChange: () => toggle(s.id),
                      }),
                      h('span', null, `${s.label} · ${s.why}`),
                    ),
                  )))
              : h('div', { className: 'roost-note', style: { marginTop: 4 } }, '没有可清理的（默认、正在用、被指定的都已排除）'),

            h('div', { style: { display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' } },
              h('input', {
                className: 'roost-input', value: tagDraft, placeholder: '给选中的加标签（逗号分隔）',
                'aria-label': '批量加标签', style: { maxWidth: 220 },
                onChange: (e) => setTagDraft(e.target.value),
              }),
              h('button', {
                type: 'button', className: 'roost-btn',
                disabled: busy || !picked.length || !tagDraft.trim(),
                onClick: () => run(async () => {
                  const add = tagDraft.split(/[,，]/).map((x) => x.trim()).filter(Boolean);
                  const r = await post('/personas/batch/tag', { ids: picked, add })
                  if (r.ok === false) return toast(r.message || '没改成')
                  toast(`改了 ${r.changed.length} 份的标签`)
                  setTagDraft('')
                  await load(true)
                  reload?.()
                  // 合并成一张清单之后，删/改也会改变仓库那边的状态（deleted / modified），
                  // 不刷的话「已删 N」和行内标签要等下次进页才对得上
                  onAfter?.()
                }),
              }, '加标签'),
              h('button', {
                type: 'button', className: 'roost-btn danger', disabled: busy || !picked.length,
                onClick: () => run(async () => {
                  const r = await post('/personas/batch/remove', { ids: picked })
                  if (r.ok === false) return toast(r.message || '没删成')
                  toast(`删了 ${r.removed.length} 份` + (r.batch ? '，可以撤销' : ''))
                  await load(true)
                  reload?.()
                  // 合并成一张清单之后，删/改也会改变仓库那边的状态（deleted / modified），
                  // 不刷的话「已删 N」和行内标签要等下次进页才对得上
                  onAfter?.()
                }),
              }, `删除选中（${picked.length}）`),
              h('button', {
                type: 'button', className: 'roost-btn',
                disabled: busy || !batches.length,
                /** 撤销窗口 = 最近 5 个批次（pruneBackups 按目录数留 5） */
                title: '只保留最近 5 次备份',
                onClick: () => run(async () => {
                  const r = await post('/personas/batch/undo', { batch: batches[0].ts })
                  if (r.ok === false) return toast(r.message || '没撤销成')
                  toast(`恢复了 ${r.restored.length} 份`)
                  await load(true)
                  reload?.()
                  // 合并成一张清单之后，删/改也会改变仓库那边的状态（deleted / modified），
                  // 不刷的话「已删 N」和行内标签要等下次进页才对得上
                  onAfter?.()
                }),
              }, batches.length ? `撤销上一批（${batches[0].count} 份）` : '没有可撤销的批次'),
            ),
          ),
    ),
  )
}

export { GovPanel }
