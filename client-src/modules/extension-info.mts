import { post } from './requests.mjs'
import { h, useEffect, useState } from './runtime.mjs'
import { Dropdown, Sec } from './controls.mjs'
import { toolNote } from './tools.mjs'

/* ---------------- 扩展面板（2026-11-12 独立成一级分组「扩展」，下辖三页） ---------------- */

/** 三段都走 /quick 的扩展 op；这些是全局设置，chatId 留空。 */
/**
 * `extra` 给扩展页面的转发用：带 `{ viaExt: id }`，服务端据此按该扩展
 * **实际授予的 scope** 判权（见 `src/ext-quick-guard.js`）。
 * 面板自己的按钮不传，保持全权。
 */
const EXT_POST = (op, arg?, extra?) => post('/quick', { op, arg, chatId: '', ...(extra || {}) })
const EXT_BUCKET_LABEL = {
  owner: '主人', admin: '管理员', manager: '群管', helper: '助手', member: '群成员', unknown: '未识别',
}
/** 与 src/ext-panel.js 的 REJECTION_LAYERS 同顺序；前端只用来把英文层名翻成中文。 */
const EXT_LAYER_LABEL = {
  fence: '接入栅栏 / 令牌鉴权',
  capabilities: '权限页的收紧规则',
  quota: '次数限制',
  acl: '扩展记忆命名空间 ACL',
  guard: '执行期工具 guard',
}

/**
 * 扩展档位：按 `mcp__<id>__` 前缀自动归组 + 六档矩阵 + dry-run + 五层拒绝诊断。
 * 现挂在「扩展 → 已安装」页里，`Sec` 不带编号，免得和该页其它块撞号。
 */
function ExtCapsBlock({ quick, toast }) {
  const [buckets, setBuckets] = useState(null)
  const [diag, setDiag] = useState(null)
  const [list, setList] = useState([])
  const [pick, setPick] = useState('')
  const [dry, setDry] = useState(null)
  const [busy, setBusy] = useState(false)

  const load = async () => {
    const [a, b, c] = await Promise.all([
      EXT_POST('extensions.get'),
      EXT_POST('extensions.buckets'),
      EXT_POST('extensions.diagnose', { limit: 20 }),
    ])
    setList(a.rows || [])
    setBuckets(b)
    setDiag(c)
    if (!pick && (a.rows || []).length) setPick(a.rows[0].id)
  }
  useEffect(() => { load() }, [])

  /** 试算只读：算「选中扩展的工具在各档会少几个」，确认后才真写 forceDeny。 */
  const preview = () => {
    if (!pick || !buckets) return
    const prefix = `mcp__${pick}__`
    const rows = (buckets.buckets || []).map((b) => ({
      bucket: b.bucket,
      hit: (b.allow || []).filter((n) => String(n).startsWith(prefix)).length,
      total: b.allowCount,
    }))
    setDry({
      id: pick, prefix, rows,
      affected: rows.filter((r) => r.hit > 0).length,
      totalHits: rows.reduce((n, r) => n + r.hit, 0),
    })
  }

  /** 应用复用阶段 1 的 C′：forceDeny 支持通配且持久化，跨档硬否决。 */
  const apply = async () => {
    if (!dry) return
    setBusy(true)
    try {
      /** 不拿 load 时的快照做读-改-写：两个人同时收紧时后点的会盖掉前点的。 */
      const fresh = await EXT_POST('extensions.buckets')
      const next = [...(fresh.rules?.forceDeny || buckets.rules?.forceDeny || []), `${dry.prefix}*`]
      const r = await quick('capabilities.patch', { forceDeny: [...new Set(next)] })
      toast(r.message || (r.ok ? '已收紧' : '收紧失败'))
      setDry(null)
      await load()
    } finally { setBusy(false) }
  }

  return h(Sec, {
    title: '扩展能力分组 · 六档矩阵 / 试算 / 拒绝诊断',
    right: h('button', { type: 'button', className: 'roost-btn', onClick: load }, '刷新'),
  },
    h('div', { className: 'roost-note' },
      '按 mcp__<扩展id>__ 前缀自动归组。「实际生效档位」用和真实生效同一份策略算；发言人身份缺失时的兜底退化会在这里明说，不静默。'),
    /** 常驻显示兜底档：退化状态由后端读真实 speaker 表，前端不自报。 */
    h('div', {
      className: 'roost-note',
      style: buckets?.fallback?.degraded ? { color: 'var(--warn)' } : undefined,
    },
      `档位兜底：${buckets?.fallback?.reason || '读不到兜底信息'}`,
      buckets?.fallback
        ? `（兜底档 ${buckets.fallback.effective} 允许 ${buckets.fallback.allowCount === null ? '未能试算' : buckets.fallback.allowCount + ' 个工具'}，活跃会话 ${buckets.fallback.activeSessions ?? '未知'}）`
        : '',
    ),
    h('div', { className: 'roost-list' },
      (buckets?.buckets || []).map((b) => h('div', { key: b.bucket, className: 'roost-item' },
        h('span', { className: 't' },
          `${EXT_BUCKET_LABEL[b.bucket] || b.bucket}（${b.bucket}）`,
          h('span', { className: 'd' }, ` · 允许 ${b.allowCount === null ? '未能试算' : b.allowCount + ' 个工具'}`),
        ),
      )),
    ),
    list.length
      ? h('div', { className: 'roost-note', style: { marginTop: 8 } },
          '六档矩阵 · 每个扩展当前可调取的工具数：',
          h('div', { className: 'roost-list' },
            list.map((x) => h('div', { key: x.id, className: 'roost-item' },
              h('span', { className: 't' }, x.name,
                h('span', { className: 'd' }, ` · mcp__${x.id}__*（${x.id} 扩展的全部工具）`),
                h('span', { className: 'd' },
                  ' · ' + (buckets?.buckets || []).map((b) =>
                    `${EXT_BUCKET_LABEL[b.bucket] || b.bucket}:${(b.allow || []).filter((n) => String(n).startsWith(`mcp__${x.id}__`)).length}`).join(' / '),
                ),
              ),
            )),
          ),
        )
      : h('div', { className: 'roost-empty' }, '还没装扩展。装好后在「扩展 → 已安装」里改说明。'),
    h('div', { className: 'roost-note', style: { marginTop: 8 } },
      'dry-run 预览：选一个扩展先试算，确认后才写进 forceDeny。',
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 } },
        h(Dropdown, {
          className: 'roost-input', value: pick,
          onChange: (e) => { setPick(e.target.value); setDry(null) },
        }, list.map((x) => h('option', { key: x.id, value: x.id },
          x.id + (x.name && x.name !== x.id ? `（${x.name}）` : '')))),
        h('button', { type: 'button', className: 'roost-btn', disabled: !pick, onClick: preview }, '试算'),
        dry
          ? h('button', { type: 'button', className: 'roost-btn', disabled: busy, onClick: apply }, '确认收紧')
          : null,
      ),
      dry
        ? h('div', { className: 'roost-note', style: { marginTop: 6 } },
            `确认后「群友明天会少这 ${dry.totalHits} 个能力」，影响 ${dry.affected} 个档位；次数覆盖仍由下面「次数限制」一节配置。`,
            h('div', { className: 'roost-list' },
              dry.rows.filter((r) => r.hit > 0).map((r) => h('div', { key: r.bucket, className: 'roost-item' },
                h('span', { className: 't' }, `${EXT_BUCKET_LABEL[r.bucket] || r.bucket}：少 ${r.hit} 个`),
              )),
            ),
          )
        : null,
    ),
    h('div', { className: 'roost-note', style: { marginTop: 8 } },
      '统一「为什么没生效」诊断：五层来源各自可分辨，最近 N 次拒绝带工具名 / 档位 / 命中的规则。',
      h('div', { className: 'roost-list' },
        (diag?.layers || []).map((L) => {
          const rules = (L.rules || []).join('；').slice(0, 220)
          return h('div', { key: L.id, className: 'diag-item' },
            h('div', { className: 't' },
              h('span', null, L.label),
              h('span', { className: 'd' }, `捕获 ${L.events} 次`),
              L.wired ? null : h('span', { className: 'd' }, '规则层，实际拦截事件由 guard 记'),
            ),
            rules ? h('div', { className: 'd' }, rules) : null,
          )
        }),
      ),
      (diag?.recent || []).length
        ? h('div', { className: 'roost-list' },
            diag.recent.slice(0, 5).map((r, i) => h('div', { key: i, className: 'diag-item' },
              h('div', { className: 't' },
                `${r.tool}${toolNote(r.tool) ? ' ' + toolNote(r.tool) : ''} · ${EXT_BUCKET_LABEL[r.bucket] || r.bucket}`),
              h('div', { className: 'd' }, `${EXT_LAYER_LABEL[r.layer] || r.layer}：${r.rule}`),
            )),
          )
        : h('div', { className: 'roost-empty' }, '最近没有拒绝记录。'),
    ),
  )
}

/**
 * 119：脚本停用行的时间后缀。
 * 只在 `disabled === true` 且 `/status.scriptHealth[id].disabledAt > 0` 时追加本地时间
 * （格式与面板其它时间一致 `toLocaleString('zh-CN')`）；缺 / 0 / 非法值返回空串。
 */
function scriptDisabledAtSuffix(x, scriptHealth) {
  if (!x || x.disabled !== true) return ''
  const rec = scriptHealth && typeof scriptHealth === 'object'
    ? scriptHealth[String(x.id ?? '')] : null
  const at = Number(rec?.disabledAt) || 0
  if (!(at > 0)) return ''
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return ''
  return ` · ${d.toLocaleString('zh-CN')}`
}

/**
 * U58（093）：后端 `serviceState` → 面板徽章的短文本 / 颜色 / title。
 * `ok` 与无效输入返回 null（不画）；行上没有 `serviceState` 时由调用方回退旧字段。
 * 文案与 092 §4.3 短文本一致；`title` 取服务端固定中文 `reason`（不含原始异常），
 * 204：`hint` 非空时拼成 `reason · hint`（reason 空则只留 hint），总长 ≤160 码点；
 * `hint` 空/非字符串时与旧输出逐字一致。
 */
function serviceBadgeOf(st) {
  if (!st || typeof st !== 'object') return null
  const state = String(st.state || '')
  const code = String(st.code || '')
  const reason = String(st.reason || '')
  const hint = typeof st.hint === 'string' ? st.hint.trim() : ''
  let title = reason
  if (hint) {
    const joined = reason ? `${reason} · ${hint}` : hint
    const cps = Array.from(joined)
    title = cps.length > 160 ? cps.slice(0, 159).join('') + '…' : joined
  }
  if (state === 'ok') return null
  if (state === 'broken') {
    const text = code === 'manifest_changed' ? '故障（清单被改）'
      : code === 'manifest_invalid' ? '故障（清单无效）'
      : code === 'crash' ? '故障（崩溃）'
      : code === 'hang' ? '故障（卡住）'
      : '故障'
    return { text, color: 'var(--bad)', title, cfgLink: false }
  }
  if (state === 'unconfigured') {
    if (code === 'config_missing') {
      const m = /缺\s*(\d+)\s*项/.exec(title)
      return { text: m ? `没配 · 缺 ${m[1]} 项` : '没配', color: 'var(--warn)', title, cfgLink: true }
    }
    const text = code === 'requires_unmet' ? '没配（缺依赖）'
      : code === 'token_missing' ? '没配（未授权）'
      : '没配'
    return { text, color: 'var(--warn)', title, cfgLink: true }
  }
  if (state === 'disabled') {
    const text = code === 'disabled_revoked' ? '已停用（已撤回）' : '已停用'
    return { text, color: 'var(--muted, #888)', title, cfgLink: false }
  }
  if (state === 'unknown') return { text: '未检测', color: 'var(--muted, #888)', title, cfgLink: false }
  return null
}

export { EXT_POST, ExtCapsBlock, scriptDisabledAtSuffix, serviceBadgeOf }
