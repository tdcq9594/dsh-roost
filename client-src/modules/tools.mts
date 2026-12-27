import { CAP_BUCKETS } from './policy.mjs'
import { h } from './runtime.mjs'

/** 能认出来的工具标一句中文 / 来源插件，只做展示，绝不改工具 key。 */
const TOOL_NOTE = {
  edit: '改文件', write: '写文件', read: '读文件', read_image: '读图片',
  working_directory: '看工作目录', pwsh: '跑 PowerShell', bash: '跑命令',
  load_workspace_dependencies: '加载工作区依赖',
  memory_search: '查记忆', memory_note: '记一笔',
  qq_send: '发言出口', qq_close: '收尾出口', qq_send_file: '发文件',
  sticker_pick: '挑表情包',
  list_mcp_resources: 'MCP 资源列表',
  list_mcp_resource_templates: 'MCP 资源模板',
  read_mcp_resource: '读 MCP 资源',
}
const TOOL_PREFIX = [
  ['gh_', 'GitHub'], ['pr_', 'GitHub · PR'], ['issue_', 'GitHub · 议题'],
  ['review_', 'GitHub · 审查'], ['ops_', '运维'], ['acp_', '会话 / 图片'],
  ['memory_', '记忆'], ['qq_', '发言'], ['sticker_', '表情包'],
]
const MCP_TAIL = {
  exec: '执行', edit: '编辑', read: '读取', macro: '宏', feed: '订阅流',
  search: '搜索', list: '列表', get: '查询', write: '写入', add: '新增',
}
/** /v1 的 scope 名同样是英文，给一句中文；不认识的留空 */
const SCOPE_LABEL = {
  'message:write': '发消息', 'say:write': '代她发言',
  'state:read': '读状态', 'state:write': '存自己的数据', 'context:read': '读上下文',
  'memory:read': '读记忆', 'memory:write': '写记忆',
  'proactive:write': '主动发言', 'session:write': '写会话',
  'prompt:write': '写提示词', 'agent:write': '开独立会话',
  'config:write': '改配置', 'group:write': '管群', 'core:write': '接管内置功能',
  'rule:write': '加长期规则', 'groups:read': '读群清单',
  'mood:write': '改心情',
  'history:read': '读历史原文',
  'subscriptions:read': '读订阅来源', 'subscriptions:write': '投递订阅播报',
  'model:write': '改模型与配额', 'host:maintenance': '动程序本体',
  'memory:purge': '彻底删记忆', 'ext:manage': '管其它扩展',
}
const scopeNote = (s) => (SCOPE_LABEL[s] ? `（${SCOPE_LABEL[s]}）` : '')
const scopesText = (arr) => (arr || []).map((s) => s + scopeNote(s)).join('、')
/**
 * 151 批量更新：把 results[] 拆成「L2 聚合确认」与「L3 逐条确认」两组。
 * L3（confirm:'type-name' / skipped:'tier-confirm'）绝不并入批量授权；
 * 没有确认详情或已成功的行两边都不进。
 */
const batchConfirmRowsOf = (rows) => (Array.isArray(rows) ? rows : []).filter((x) => (
  x && x.ok !== true && x.reason === 'needs_scope_confirm'
  && x.skipped !== 'tier-confirm' && x.confirm !== 'type-name'
))
const batchTierRowsOf = (rows) => (Array.isArray(rows) ? rows : []).filter((x) => (
  x && (x.skipped === 'tier-confirm' || x.confirm === 'type-name')
))
/** 聚合确认弹窗正文：逐项列出扩展名、所需 scope（中文名）与 risks 人话后果 */
const batchConfirmMessageOf = (rows) => {
  const lines = ['以下扩展需要你确认权限后才能更新：', '']
  for (const x of rows || []) {
    const name = x?.name || x?.id || ''
    const tierNote = x?.tierLabel ? ` · 权限 ${x?.tier || ''} ${x.tierLabel}`.trim() : ''
    lines.push(`· ${name}（${x?.id || ''}）${tierNote}`)
    const sc = Array.isArray(x?.scopes) ? x.scopes : []
    lines.push(`  申请权限：${sc.length ? scopesText(sc) : '（见下方后果说明）'}`)
    const risks = Array.isArray(x?.risks) ? x.risks : []
    if (risks.length) {
      lines.push('  可能后果：')
      for (const r of risks) lines.push(`    · ${typeof r === 'string' ? r : (r?.text || '')}`)
    }
    lines.push('')
  }
  lines.push('确认后将一次性授予上述权限并更新这些扩展；取消不会授予任何权限。')
  return lines.join('\n')
}
/** ext-tier.js 给的是语义色名，映射到面板现有的主题变量，亮/暗主题都看得清 */
const tierColorOf = (c) => ({
  green: 'var(--good, #16a34a)', blue: 'var(--accent, #3b82f6)',
  orange: 'var(--warn, #d97706)', red: 'var(--bad, #dc2626)',
}[c] || 'var(--dsw-alias-label-secondary, #8a93a6)')

const toolNote = (n) => {
  if (n.startsWith('mcp__')) {
    const parts = n.split('__')
    const srv = parts[1] || 'MCP'
    const tail = parts.slice(2).join('__')
    /** gf_edit / gf_exec 这类带前缀的，用最后一段认动作 */
    const zh = MCP_TAIL[tail] || MCP_TAIL[String(tail).split('_').pop()]
    return `（${srv} 扩展${zh ? ' · ' + zh : ''}）`
  }
  if (TOOL_NOTE[n]) return `（${TOOL_NOTE[n]}）`
  for (const [pre, label] of TOOL_PREFIX) if (n.startsWith(pre)) return `（${label}）`
  return ''
}

function ToolsModal({ pool, caps, busy, danger, pinned, suggested, riskGroups,
  allowedIn, onSetLevel = () => {}, q, setQ, onClose }: any) {
  const kw = String(q || '').trim().toLowerCase()
  const filtered = (pool || []).filter((n) => !kw || n.toLowerCase().includes(kw))
  const isLocked = (n) => (pinned || []).includes(n)
  const isSuggested = (n) => (suggested || []).includes(n)
  /**
   * 一行一个连续滑块。档位从高到低排（主人→群成员），位置 = 开放到哪一档：
   * 前 k+1 档给、其余收走。旧数据若有洞（主人开、管理员关、群管开），
   * 归到最高的连续档；拨一下就会重写成连续，不会再留下洞。
   */
  const tierRow = (n, locked) => {
    let level = -1
    for (let i = 0; i < CAP_BUCKETS.length; i++) {
      if (!allowedIn(CAP_BUCKETS[i][0], n)) break
      level = i
    }
    const pct = `${Math.max(0, level) / (CAP_BUCKETS.length - 1) * 100}%`
    return h('div', {
      className: 'cap-tiers', 'data-level': String(level),
      'data-locked': locked ? '1' : '0',
      role: 'radiogroup', 'aria-label': `${n} 开放到哪一档`, tabIndex: 0,
      onKeyDown: (e) => {
        if (locked || busy || !caps?.enabled) return
        const step = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0
        if (!step) return
        e.preventDefault()
        /** -1 = 一档都不给（灰钮停在起点），点任一档位或按右键即可恢复 */
        const next = Math.max(-1, Math.min(CAP_BUCKETS.length - 1, level + step))
        onSetLevel(n, next)
      },
    },
      h('div', { className: 'cap-track' },
        h('i', { className: 'cap-fill', style: { width: pct } }),
        h('i', { className: 'cap-knob', style: { left: pct } }),
      ),
      CAP_BUCKETS.map(([id, label], i) => h('button', {
        key: id,
        type: 'button', className: 'cap-tier', role: 'radio',
        'aria-checked': i === level ? 'true' : 'false',
        'aria-label': `开放到${label}：${n}`,
        'data-on': i <= level ? '1' : '0',
        title: `拨到「${label}」：这一档及更高档可用，更低档不可用`,
        disabled: busy || !caps?.enabled || locked,
        onClick: () => onSetLevel(n, i),
      })),
    )
  }

  return h('div', { className: 'cap-modal', onClick: onClose },
    h('div', { className: 'cap-modal-b', onClick: (e) => e.stopPropagation() },
      h('div', { className: 'cap-modal-h' },
        h('span', { className: 't' }, `工具权限（${(pool || []).length} 个）`),
        h('button', { type: 'button', className: 'roost-btn', onClick: onClose }, '关闭'),
      ),
      h('div', { className: 'cap-modal-s' },
        h('input', {
          className: 'roost-input',
          type: 'search',
          placeholder: '搜工具名，比如 search / memory / gh_',
          value: q,
          onChange: (e) => setQ(e.target.value),
        }),
      ),
      h('div', { className: 'cap-modal-c' },
        h('div', { className: 'cap-tool-h' },
          h('span', { className: 'n' }, '工具名'),
          h('span', { className: 'cap-tiers' },
            CAP_BUCKETS.map(([id, label]) =>
              h('span', { key: id, className: 't', title: label }, label))),
        ),
        filtered.length
          ? (riskGroups || []).map(([title, pick]) => {
              const names = filtered.filter(pick)
              if (!names.length) return null
              return h('div', { key: title, style: { marginTop: '10px' } },
                h('div', { className: 'cap-group-t' }, `${title} · ${names.length}`),
                names.map((n) => {
                  const locked = isLocked(n)
                  return h('div', { key: n, className: 'cap-tool' },
                    h('span', {
                      className: 'n',
                      title: locked
                        ? '钉住项：关掉它机器人就说不出话'
                        : isSuggested(n) ? '建议保留：关掉不影响说话，只是它会少一样本事' : n,
                    },
                      ((danger || {})[n] ? '🔴 ' : '') + n + (locked ? ' 🔒' : ''),
                      toolNote(n)
                        ? h('span', { className: 'note' }, ' ' + toolNote(n))
                        : null),
                    tierRow(n, locked),
                  )
                }),
              )
            })
          : h('div', { className: 'roost-empty' }, `没有匹配「${q}」的工具`),
      ),
      h('div', { style: { padding: '0 16px 14px', fontSize: 11, opacity: 0.6, lineHeight: 1.7 } },
        '滑块拨到某一档 = 这一档及更高档可用，更低档不可用；档位从左到右是主人 → 群成员。灰色滑块 = 一档都不给，点任一档位或按方向键即可恢复。',
        h('br'),
        '🔒 钉住项：只有发言出口和收尾两个，关了它就彻底说不出话，所以不给动。🔴 是危险动作——它真的会动你电脑上的东西。',
        h('br'),
        '某一档现在是「全权」时，把滑块拨低会把 * 展开成具体清单；原本「跟随更低档」的档被拨过之后会记下一个增量，不再纯跟随。'),
    ),
  )
}

/**
 * 2.8：批量添加群白名单之前的**预演**（纯函数，不写盘）。
 *
 * 批量输入框最容易变成「点完不知道加了什么」：重复的不说、手滑粘进来的
 * 私聊号也塞进群白名单、格式错的静默丢掉。面板要当场报
 * 「新增 / 重复 / 跳过主人 / 格式错」四个数，这类统计必须可测。
 *
 * 「跳过主人」在我们这套里的准确含义：**这个 id 在会话表里是私聊**。
 * 主人 openid 存在框架的 config/bots/<id>.json，dsh-roost 读不到全量名单，
 * 所以不假装做了精确比对；私聊对象一律归框架的「主人与群组」管，
 * 塞进群白名单既不生效也会误导。aurabot 能精确跳过是因为名单在它自己手里。
 *
 * 分隔符用换行 / 逗号 / 分号；每行允许 `chatId 备注名`，名字里可以有空格。
 * `next` 是合并后的**整份**数组（保留原有 enabled），交给 saveCfg 整份覆盖——
 * patchConfig 对数组是直接替换，不会像字典那样局部合并。
 */
function planGroupWhitelist(raw, opts) {
  const groups = (opts && opts.groups) || []
  const chats = (opts && opts.chats) || []
  const have = new Map()
  for (const g of (Array.isArray(groups) ? groups : [])) {
    const chatId = String((g && g.chatId) || '').trim()
    if (!chatId) continue
    have.set(chatId, {
      chatId,
      name: String((g && g.name) || ''),
      enabled: g.enabled !== false,
    })
  }
  const kindById = new Map()
  for (const c of (Array.isArray(chats) ? chats : [])) {
    const chatId = String((c && c.chatId) || '').trim()
    if (chatId) kindById.set(chatId, String((c && c.kind) || ''))
  }
  const stats = { added: 0, duplicate: 0, skippedOwner: 0, invalid: 0 }
  const items = []
  const notes = []
  for (const line of String(raw == null ? '' : raw).split(/[\r\n,;，；]+/)) {
    const text = line.trim()
    if (!text) continue
    const parts = text.split(/\s+/)
    const chatId = String(parts[0] || '').trim()
    /** 官方 openid / 群号都是这串字符；挡住粘进来的 URL、@、中文句子 */
    if (!/^[A-Za-z0-9_-]{4,128}$/.test(chatId)) {
      stats.invalid += 1
      notes.push('格式不对：' + text.slice(0, 40))
      continue
    }
    if (have.has(chatId)) {
      stats.duplicate += 1
      notes.push('已经在名单里：' + chatId)
      continue
    }
    if (kindById.get(chatId) === 'c2c') {
      stats.skippedOwner += 1
      notes.push('私聊对象，归框架「主人与群组」管：' + chatId)
      continue
    }
    const name = parts.slice(1).join(' ').trim() || chatId.slice(0, 12)
    const row = { chatId, name, enabled: true }
    have.set(chatId, row)
    items.push(row)
    stats.added += 1
  }
  return { items, stats, notes, next: Array.from(have.values()) }
}

/** 「从最近会话导入」：只取群，且已经在名单里的不带进输入框 */
function suggestGroupWhitelist(chats, groups) {
  const have = new Set((Array.isArray(groups) ? groups : []).map((g) => String((g && g.chatId) || '')))
  return (Array.isArray(chats) ? chats : [])
    .filter((c) => c && c.kind === 'group' && String(c.chatId || '') && !have.has(String(c.chatId)))
    .map((c) => (c.chatId + ' ' + String(c.title || '').replace(/\s+/g, ' ').trim()).trim())
}

export { ToolsModal, batchConfirmMessageOf, batchConfirmRowsOf, batchTierRowsOf, planGroupWhitelist, scopeNote, scopesText, suggestGroupWhitelist, tierColorOf, toolNote }
