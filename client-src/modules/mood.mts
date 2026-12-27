import { h, useState } from './runtime.mjs'
import { post } from './requests.mjs'
import { Sec } from './controls.mjs'
import { Bar, ConfirmLink, MOOD, wordOf } from './summary-ui.mjs'
import { ago } from './format.mjs'
import { FeatureGroup } from './features.mjs'

/* ---------------- 主动搭话 ---------------- */

/**
 * 心情：从「主动搭话」里拆出来的一页。
 *
 * 原来它是 awake 的第 02 节。但「她现在心情怎么样」是**读数**，
 * 「她什么时候会来找你」是**排期**——两件事混在一页，想看一眼心情
 * 得先滚过整块「这一轮算出来的机会」。拆开之后两边都变短了。
 */
function MoodTab({ mood, reloadMood, toast, quick, config, saveCfg, feat, reloadCaps, busy }) {
  /** 3.5：半衰期与基线草稿。null = 跟随配置，失焦提交后清空 */
  const [moodDraft, setMoodDraft] = useState(null)
  const moodCfg = config?.mood || {}
  const putMood = async (patch) => {
    if (!saveCfg) return
    const r = await saveCfg({ mood: patch })
    toast(r?.ok === false ? (r.message || '没存上') : '已保存，下一轮衰减就生效')
    setMoodDraft(null)
  }
  const dval = (k) => (moodDraft !== null && moodDraft[k] !== undefined
    ? moodDraft[k]
    : String(moodCfg[k] ?? ''))

  /**
   * 自定义情绪项（V2 借鉴 4c）。
   *
   * `emoVals` 是滑块草稿：拖动时只改本地，**松手才提交**——range 的
   * onChange 每移动一格都触发，直接打接口会一秒发几十个请求。
   */
  const [emoVals, setEmoVals] = useState({})
  const [emoDraft, setEmoDraft] = useState({ key: '', label: '' })
  const emoList = Array.isArray(config?.mood?.emotions) ? config.mood.emotions : []
  /** 与后端 `src/config.js` 的 EMOTION_RESERVED 保持一致：这些键会被写进 mood.json 盖掉核心维度 */
  const EMO_RESERVED = ['valence', 'energy', 'sociability', 'reason', 'reasonAt', 'updatedAt', 'emotions', '__proto__', 'constructor', 'prototype']
  const saveEmotions = async (next) => {
    if (!saveCfg) return
    const r = await saveCfg({ mood: { emotions: next } })
    if (r?.ok === false) return toast(r.message || '没存上')
    /**
     * 滑块列表渲染源是 `/mood` 快照（`mood.emotions`），不是 config；
     * saveCfg 只更新 config，不刷快照 —— 不 reload 就是「提示已保存、列表没变」。
     */
    if (reloadMood) await reloadMood()
    toast('已保存')
  }
  const addEmotion = async () => {
    const key = emoDraft.key.trim()
    const label = emoDraft.label.trim() || key
    if (!key) return toast('先给这一项起个键名')
    if (!/^[A-Za-z\u4e00-\u9fa5][\w\u4e00-\u9fa5-]{0,23}$/.test(key)) {
      return toast('键名只能字母/汉字/数字/下划线/短横，且以字母或汉字开头')
    }
    if (key.startsWith('__') || EMO_RESERVED.includes(key)) {
      return toast('「' + key + '」是核心维度/内部字段的保留键，换一个名字')
    }
    if (emoList.some((x) => x.key === key)) return toast('这个键已经有了')
    if (emoList.length >= 7) return toast('最多 7 项（3 条核心 + 7 条自定义 = 十维）')
    await saveEmotions([
      ...emoList.map((x) => ({ key: x.key, label: x.label, default: x.default })),
      { key, label, default: 0.5 },
    ])
    setEmoDraft({ key: '', label: '' })
  }
  const removeEmotion = async (key) => {
    await saveEmotions(
      emoList.filter((x) => x.key !== key).map((x) => ({ key: x.key, label: x.label, default: x.default })),
    )
  }
  const commitEmotion = async (key) => {
    const v = Number(emoVals[key])
    if (!Number.isFinite(v)) return
    const r = await post('/mood', { emotion: { key, value: v } })
    if (r?.ok === false) return toast(r.message || '没写进去')
    reloadMood()
  }

  return h('div', null,
    h(Sec, { n: '01', title: '此刻情绪' },
      mood
        ? h('div', null,
            h('div', { className: 'roost-mood' },
              MOOD.map((m) => {
                const v = Math.max(-1, Math.min(1, Number(mood[m.key] ?? 0)))
                return h('div', { key: m.key, className: 'roost-mood-row' },
                  h('span', { className: 'roost-mood-k' }, m.label),
                  h(Bar, { v, bi: m.bi, tone: m.tone }),
                  h('span', { className: 'roost-mood-w' }, wordOf(v, m.words, m.bi)),
                )
              }),
            ),
            h('div', { className: 'roost-note' },
              mood.reason ? '原因：' + mood.reason : '还没被什么事影响过',
              mood.updatedAt ? ' · ' + ago(mood.updatedAt) : '',
            ),
            h('div', { className: 'roost-note' },
              '心情左边差、右边好；另两条从左到右是程度。这三项只决定她要不要主动开口、开口时什么语气，'
              + '不会当成数字喂给模型；没人理她，几小时后会自己回到中间。'),
            h('div', { className: 'roost-note' },
              '这三条是读数、不能拖——她的情绪由聊天的结果自己变；想影响就用下面的赞 / 踩。'),
            h('div', { style: { display: 'flex', gap: 8, marginTop: 10, alignItems: 'center' } },
              h('span', { className: 'roost-note', style: { margin: 0 } }, '手动喂一次反馈：'),
              h('button', {
                type: 'button', className: 'roost-btn',
                onClick: async () => {
                  const r = await post('/mood', { feedback: 'LIKE' })
                  toast(r?.ok === false ? (r.message || '没记上') : '记了个赞')
                  reloadMood()
                },
              }, '👍 赞'),
              h('button', {
                type: 'button', className: 'roost-btn',
                onClick: async () => {
                  const r = await post('/mood', { feedback: 'UNLIKE' })
                  toast(r?.ok === false ? (r.message || '没记上') : '记了个踩')
                  reloadMood()
                },
              }, '👎 踩'),
            ),
          )
        : h('div', { className: 'roost-empty' }, '读不到情绪——插件刚起来时会空几秒'),
    ),

    /**
     * 自定义情绪项（V2 借鉴 4c）。
     *
     * 这一版**只落盘、不进提示词**：三条核心各有事件源（点赞点踩 / 有人说话 /
     * 长时间没人理），多出来的维度没有，只能靠模型写 `<<mood: 键=值>>`
     * 或在这里拖。给没有事件源的数值接上注入，等于让语气凭空漂——
     * 先让它可见、可调，看看到底会不会被用到。
     */
    h(Sec, {
      n: '02',
      title: '自定义情绪项',
      right: h('span', { className: 'roost-note', style: { margin: 0 } }, `${emoList.length} / 7`),
    },
      h('div', { className: 'roost-note', style: { marginTop: 0 } },
        '三条核心维度（心情 / 精力 / 想说话）各有真实事件源；这里加的是你自己定义的维度，比如「烦躁」「亲昵」「好奇」。',
        '值域统一 0–1，没人动它会按上面的半衰期慢慢回到缺省值。'),
      h('div', { className: 'roost-note' },
        '注意：这一版这些维度只记录、不参与语气。它们没有事件源，先看看到底会不会被用到，再接进提示词或表情选择。'),
      (mood?.emotions || []).length
        ? h('div', { style: { marginTop: 8 } },
            (mood.emotions || []).map((it) => {
              const shown = Number(emoVals[it.key] ?? it.value)
              return h('div', {
                key: it.key,
                style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6, flexWrap: 'wrap' },
              },
                h('span', { style: { fontSize: 12, minWidth: 64 } }, it.label),
                h('input', {
                  type: 'range', min: 0, max: 1, step: 0.05,
                  style: { flex: '1 1 140px' },
                  value: Number.isFinite(shown) ? shown : 0.5,
                  onChange: (e) => setEmoVals((m) => ({ ...m, [it.key]: e.target.value })),
                  /** 松手才提交：range 的 onChange 每移一格都触发 */
                  onPointerUp: () => commitEmotion(it.key),
                  onKeyUp: () => commitEmotion(it.key),
                }),
                h('span', {
                  className: 'roost-muted', style: { fontSize: 11, width: 34, textAlign: 'right' },
                }, (Number.isFinite(shown) ? shown : 0.5).toFixed(2)),
                h('button', {
                  type: 'button', className: 'roost-btn', style: { padding: '1px 6px', fontSize: 11 },
                  onClick: () => removeEmotion(it.key),
                }, '删'),
              )
            }))
        : h('div', { className: 'roost-note', style: { margin: 0 } },
            '还没加过。下面填一个键名和显示名就行。'),
      h('div', { style: { display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' } },
        h('input', {
          className: 'roost-input', style: { width: 140 }, placeholder: '键名（如 irritated）',
          value: emoDraft.key, onChange: (e) => setEmoDraft({ ...emoDraft, key: e.target.value }),
        }),
        h('input', {
          className: 'roost-input', style: { width: 140 }, placeholder: '显示名（如 烦躁）',
          value: emoDraft.label, onChange: (e) => setEmoDraft({ ...emoDraft, label: e.target.value }),
        }),
        h('button', {
          type: 'button', className: 'roost-btn',
          disabled: !saveCfg || emoList.length >= 7,
          onClick: addEmotion,
        }, '添加'),
      ),
    ),

    /** 3.5：衰减参数。不变量（半衰期≥0.5h、基线 0.45–0.9）由后端 paramsOf 夹紧，
     *  这里只挡明显手滑（负数/超界就提示），真写了坏值后端也会救回来 */
    h(Sec, { n: '03', title: '衰减与基线' },
      h('div', { className: 'roost-note', style: { marginTop: 0 } },
        '没人理她时，情绪按指数衰减回中性：半衰期越长，一次开心/生气影响得越久。'),
      h('div', { style: { display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap', alignItems: 'center' } },
        h('label', { className: 'roost-note', style: { margin: 0 } }, '半衰期（小时，默认 4）：'),
        h('input', {
          type: 'number', min: 0.5, max: 168, step: 0.5, className: 'roost-input',
          style: { width: 90 }, value: dval('halfLifeHours'),
          onChange: (e) => setMoodDraft({ ...moodDraft, halfLifeHours: e.target.value }),
        }),
        h('label', { className: 'roost-note', style: { margin: 0 } }, '基线（0.45–0.9，默认 0.5）：'),
        h('input', {
          type: 'number', min: 0.45, max: 0.9, step: 0.05, className: 'roost-input',
          style: { width: 90 }, value: dval('baseline'),
          onChange: (e) => setMoodDraft({ ...moodDraft, baseline: e.target.value }),
        }),
        h('button', {
          type: 'button', className: 'roost-primary', disabled: !saveCfg || moodDraft === null,
          onClick: () => {
            const half = Number(dval('halfLifeHours'))
            const base = Number(dval('baseline'))
            if (!(half > 0)) return toast('半衰期得是正数')
            if (base < 0.45 || base > 0.9) return toast('基线要在 0.45–0.9 之间（必须高于低阈值 0.4）')
            putMood({ halfLifeHours: half, baseline: base })
          },
        }, '保存'),
      ),
      h('div', { className: 'roost-note' },
        '基线是衰减的落点，不是她「平时多开心」的开关：低于 0.45 会被后端夹回 0.45——衰减必须能停在低阈值之上，否则「有点累」会从事件变成常态。'),
    ),

    h(Sec, { n: '04', title: '变化记录' },
      (mood?.history || []).length
        ? h('div', { className: 'roost-list roost-scroll', style: { maxHeight: 260 } },
            mood.history.map((x, i) =>
              h('div', { key: x.at ? `${x.at}-${i}` : i, className: 'roost-item' },
                h('span', { className: 'd' }, x.at ? ago(x.at) : (x.time || '')),
                h('span', { className: 't' },
                  /**
                   * 039 · 1.7：每行「时间 · 三维 · 原因」。
                   * 数字是内部量，这里仍翻成词（与上面三条滑块同一套读法），
                   * 老环里那些只有 valence 的行会拿当前值兜底，不会显示成 0。
                   */
                  `${MOOD[0].label} ${wordOf(x.valence, MOOD[0].words, true)} · `
                  + `${MOOD[1].label} ${wordOf(x.energy, MOOD[1].words, false)} · `
                  + `${MOOD[2].label} ${wordOf(x.sociability, MOOD[2].words, false)}`,
                  x.reason ? h('span', { className: 'roost-muted' }, ` · ${x.reason}`) : null,
                ),
              )))
        : h('div', { className: 'roost-empty' }, mood ? '还没有记录' : '读不到心情数据'),
      h('div', { className: 'roost-note', style: { marginTop: 6 } },
        '最多留 200 条：只记被夸/被凶、有人说话（5 分钟一次）、她自己改心情；自然衰减不记。'),
      h(ConfirmLink, {
        label: '清空心情历史', confirmLabel: '确认清空（当前心情不动）',
        onConfirm: async () => {
          const r = await quick('mood.history.clear')
          toast(r.message || (r.ok ? '已清空' : '清空失败'))
          reloadMood()
        },
      }),
    ),

    /**
     * 2026-11-26：`moodEffects` 从权限页搬来。它管的是「心情要不要影响她说话」，
     * 放在心情页才对得上——在权限页没人会想到去那儿找。
     */
    h(Sec, { n: '05', title: '心情怎么影响说话' },
      h(FeatureGroup, {
        feat, quick, toast, reload: reloadCaps, busy, ids: ['moodEffects'],
      }),
    ),
  )
}

export { MoodTab }
