import { h, useCallback, useEffect, useState } from './runtime.mjs'
import { get, post } from './requests.mjs'
import { Sec } from './controls.mjs'

/**
 * 官方 Markdown 素材池（`/v2/media-images`，机器人级共享，上限 100 张）。
 *
 * 这一节存在的唯一理由是**排障**。`<<image:>>` 发图会先传到官方图床，
 * 正常几秒内就删（`outbound-actions.js` 末尾那段）。漏下来的只有三种情况：
 * 进程崩在「上传完 / 还没删」之间、令牌缺 manage 权限、删除请求自己失败。
 * 漏一张白占一格，漏满 100 张之后**所有**发图都失败，而报错只有
 * 「上传失败」四个字——以前用户完全看不到这个池子，也就无从判断是不是满了。
 */
function MediaPoolCard({ toast, n = '04' }) {
  const [data, setData] = useState(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (cursor = '') => {
    setBusy(true)
    try {
      const qs = cursor ? '?cursor=' + encodeURIComponent(cursor) : ''
      const r = await get('/stickers/media' + qs)
      setData((prev) => {
        /**
         * 翻页时把已加载的拼进来，**按 imageId 去重**：翻页途中若有新素材
         * 传上来，游标会错位、同一条出现两次，React 的重复 key 会把整个
         * 列表渲染坏（不是只多一行）。
         */
        if (!cursor || !prev?.images?.length) return r
        const seen = new Set(prev.images.map((x) => x.imageId))
        return {
          ...r,
          images: [...prev.images, ...(r.images || []).filter((x) => !seen.has(x.imageId))],
        }
      })
    } catch {
      setData({ ok: false, message: '连不上面板后端（宿主可能刚重启）' })
    } finally { setBusy(false) }
  }, [])

  useEffect(() => { load('') }, [load])

  const del = async (it) => {
    const name = it.fileName || it.imageId
    if (!window.confirm(
      `删掉线上副本「${name}」？\n\n`
      + '配额立刻还回来，本地那张图还在图库里（下次发它会重新上传）。\n'
      + '这个池子是机器人级共享的——若别的插件正在引用它，那条引用会失效'
      + '（已经发出去的消息不受影响，平台发送时已转存副本）。',
    )) return
    const r = await post('/stickers/media/delete', { imageId: it.imageId, confirm: true })
    if (r.ok === false) return toast(r.message || '删不掉')
    toast('已删掉，配额还回来了')
    load('')
  }

  /** 固定 / 取消固定：钉住的图配额满时不会被自动淘汰 */
  const pin = async (it, next) => {
    const r = await post('/gallery/edit', { seq: it.seq, pinned: next })
    if (r.ok === false) return toast(r.message || '改不了固定状态')
    toast(next
      ? `#${it.seq} 已固定：配额满时不会淘汰它`
      : `#${it.seq} 已取消固定`)
    load('')
  }

  /**
   * 官方素材池的时间戳统一成**毫秒**。
   *
   * `created_at` / `expires_at` 官方给的是**秒**（框架原样透传成
   * `createdAt` / `expiresAt`），以前这里直接 `new Date(v)`，于是
   * 「到期」显示成 1970/1/22 04:52 —— 秒数被当成毫秒了。
   * 按量级判断而不是写死乘 1000：哪天框架改成毫秒、或者某个通道
   * 给的就是毫秒，两种都认，不会反着错一次。
   */
  const msOf = (v) => {
    const n = Number(v) || 0
    if (!n) return 0
    return n < 1e12 ? n * 1000 : n
  }

  /** 时间戳可能缺失或为 0：别渲染成 1970，那比空白更让人困惑 */
  const when = (ms) => {
    const v = msOf(ms)
    if (!v) return '未知'
    try { return new Date(v).toLocaleString('zh-CN') } catch { return '未知' }
  }

  /**
   * 到期时间给**剩余天数**，不给绝对时间。
   *
   * 这张图还能用多久，一眼就知道该不该重新上传；绝对时间还得自己在心里
   * 减一遍。已经过期就明说「已过期」，不显示负数；算出来超过十年
   * （>3650 天）基本是数据不对，宁可说「未知」也不硬编一个数。
   */
  const daysLeft = (ms) => {
    const v = msOf(ms)
    if (!v) return '到期未知'
    const diff = v - Date.now()
    if (diff <= 0) return '已过期'
    const d = Math.ceil(diff / 86_400_000)
    if (d > 3650) return '到期未知'
    return d === 1 ? '还剩 1 天' : `还剩 ${d} 天`
  }

  const quota = Number(data?.quota) || 100
  const total = Number(data?.total) || 0
  const remaining = Number.isFinite(Number(data?.remaining))
    ? Number(data.remaining)
    : Math.max(0, quota - total)
  const used = Math.max(0, quota - remaining)
  const pct = quota ? Math.min(100, Math.round((used / quota) * 100)) : 0
  const rows = Array.isArray(data?.images) ? data.images : []

  return h(Sec, {
    n, title: '线上（官方素材池）',
    right: h('button', {
      type: 'button', className: 'roost-btn', disabled: busy, onClick: () => load(''),
    }, busy ? '读取中…' : '刷新'),
  },
    h('div', { className: 'roost-note' },
      '图库里每张图发第一次时，会往官方图床上传一份、拿 qqbot-media:// 引用发出去。'
      + '这份**默认留着**——同一张图第二次发直接复用，不重传、不占新配额。'
      + '配额是机器人级共享的 100 张：不够时按「最久没动过的先走」自动淘汰，'
      + '**钉住的图不淘汰**。'),

    !data
      ? h('div', { className: 'roost-empty' }, '读着…')
      : data.ok === false
        ? h('div', { className: 'roost-empty' }, data.message || '读不到素材池')
        : h('div', null,
          h('div', { className: 'roost-note', style: { marginBottom: 6 } },
            `已用 ${used} / ${quota} · 还剩 ${remaining} 张`
            + (used >= quota
              ? ' · 满了：这时会先淘汰最久没动过的；都钉住了就得手动删'
              : '')),

          h('div', { style: { height: 6, borderRadius: 3, background: 'rgba(128,128,128,.2)', marginBottom: 10 } },
            h('div', {
              style: {
                height: '100%', borderRadius: 3, width: `${pct}%`,
                background: used >= quota ? 'var(--danger, #c0392b)' : 'var(--ok, #2a9d5c)',
                transition: 'width .3s',
              },
            })),

          rows.length === 0
            ? h('div', { className: 'roost-empty' },
              '线上还没有图——第一次发图时会自动传一份过来')
            : h('div', { className: 'roost-list roost-scroll', style: { maxHeight: 260 } },
              rows.map((it) => h('div', {
                key: it.imageId || it.fileName,
                className: 'roost-item',
                style: { alignItems: 'center' },
              },
                it.previewUrl
                  ? h('img', {
                      src: it.previewUrl, alt: it.fileName, loading: 'lazy',
                      /** 预签名链接是短时效的，只当缩略图用，不缓存也不写盘 */
                      style: { width: 34, height: 34, objectFit: 'cover', borderRadius: 4, flex: '0 0 auto' },
                    })
                  : null,
                h('span', { className: 't', style: { minWidth: 0 } },
                  /** 认得出来就是图库里的某张（`#3`）；认不出是别的插件传的 */
                  it.seq ? `#${it.seq} ` : '',
                  it.fileName || '(没文件名)',
                  h('span', { className: 'd' },
                    ` · 传于 ${when(it.createdAt)}`
                    + (it.expiresAt ? ` · ${daysLeft(it.expiresAt)}` : '')
                    + (it.seq ? '' : ' · 不是图库传的'))),
                /**
                 * 认得出的（图库自己传的）才给「固定」——别人插件传的图我们没有
                 * 它的记录，钉了也没地方存。固定 = 配额满时自动淘汰不碰它。
                 */
                it.seq
                  ? h('button', {
                      type: 'button', className: 'roost-btn',
                      style: { fontSize: 11, padding: '1px 8px', marginLeft: 'auto', flex: '0 0 auto' },
                      title: it.pinned
                        ? '已固定：配额满时不会自动淘汰它（点一下取消）'
                        : '固定：配额满时不会自动淘汰它',
                      onClick: () => pin(it, !it.pinned),
                    }, it.pinned ? '已固定' : '固定')
                  : null,
                h('button', {
                  type: 'button', className: 'roost-btn',
                  style: {
                    fontSize: 11, padding: '1px 8px', flex: '0 0 auto',
                    marginLeft: it.seq ? 4 : 'auto',
                  },
                  onClick: () => del(it),
                }, '删')))),

          data.nextCursor
            ? h('button', {
                type: 'button', className: 'roost-btn', disabled: busy,
                style: { marginTop: 8 }, onClick: () => load(data.nextCursor),
              }, busy ? '读取中…' : '加载更多')
            : null),
  )
}

/**
 * A3（第二轮对照）：「听」这一条腿终于有面板了。
 * 官方 Bot API 直接把语音转成文字（asrText），不用配 ASR、不用 Key；
 * 以前只能从提示词里猜「她听没听清」，现在排障能看见刚才转成了什么。
 * 数据来自 /asr/recent：内存里最近 20 条、正文截断 120 字、不落盘不进记忆。
 */
function AsrCard({ toast }) {
  const [rows, setRows] = useState(null)
  const [busy, setBusy] = useState(false)
  const load = useCallback(async () => {
    setBusy(true)
    try {
      const r = await get('/asr/recent')
      /** 元素也要过滤：接口契约漂了（null / 数字 / 缺 text）时不能让整张卡渲染崩 */
      setRows(Array.isArray(r?.items)
        ? r.items.filter((x) => x && typeof x === 'object' && !Array.isArray(x))
        : [])
    } catch {
      setRows([])
      if (toast) toast('读不到语音转写记录')
    } finally { setBusy(false) }
  }, [])
  useEffect(() => { load() }, [load])
  const goPreview = () => {
    /** 试听那一节保留主人定的分隔线形态，这里只给一个跳过去的入口 */
    try {
      document.getElementById('roost-tts-preview')
        ?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    } catch {}
  }
  /** 每行按最坏情况取值：Symbol / 抛 valueOf / 缺字段都不许把这一页渲染崩 */
  const str = (v) => { try { return String(v ?? '') } catch { return '' } }
  const num = (v) => { try { return Number(v) } catch { return NaN } }
  const renderRow = (r, i) => {
    const text = str(r.text)
    const at = num(r.at)
    const when = Number.isFinite(at) && at > 0
      ? new Date(at).toLocaleTimeString('zh-CN') : '时间未知'
    const chars = num(r.chars) || 0
    return h('div', { key: str(r.at ?? i) + ':' + i, className: 'roost-item' },
      h('span', { className: 't' }, r.ok ? text : '（没转出文字）',
        h('span', { className: 'd' },
          ' · ' + (r.chatId ? '会话 ' + str(r.chatId).slice(-10) : '未标会话')
          + ' · ' + when
          + (chars > text.length ? ` · 原长 ${chars} 字` : ''))),
      h('span', { className: 'd' }, r.ok ? '已转写' : '没听清'),
    )
  }
  return h(Sec, {
    n: '02', title: '听语音（官方转写）',
    right: h('button', {
      type: 'button', className: 'roost-btn', disabled: busy, onClick: load,
    }, busy ? '读取中…' : '刷新'),
  },
    h('div', { className: 'roost-note' },
      '语音由官方直接转成文字给她，这里不用配识别服务。下面是最近 20 条转写读数：只在内存里，重启就没了，不写盘、不进记忆，正文只留前 120 字。'),
    h('div', { className: 'roost-note' },
      '想看「这一轮到底注入了什么」，去「排障 → 上下文」；想听她怎么说，点下面这颗去 01 卡末尾的试听。',
      h('button', {
        type: 'button', className: 'roost-btn', style: { marginLeft: 8 }, onClick: goPreview,
      }, '去试听 ↘'),
    ),
    rows === null
      ? h('div', { className: 'roost-empty' }, '读取中…')
      : rows.length
        ? h('div', { className: 'roost-list roost-scroll' }, rows.map(renderRow))
        : h('div', { className: 'roost-empty' }, '还没有语音。发一条语音给她，这里就会出现转写。'),
  )
}

export { AsrCard, MediaPoolCard }
