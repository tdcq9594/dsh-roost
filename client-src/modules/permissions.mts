import { h, useState } from './runtime.mjs'
import { CAP_BUCKETS, CAP_FALLBACK, planToolToggle } from './policy.mjs'
import { ToolsModal, planGroupWhitelist, suggestGroupWhitelist, toolNote } from './tools.mjs'
import { Dropdown, Sec } from './controls.mjs'

function CapsTab({ caps, preview, chats, feat, retention, quota, toast, reload, quick, busy,
  config, saveCfg, setupSt, setTab, goTab, toolLoader }) {
  /**
   * 工具面板是**弹窗**，不是页面上的一节。
   *
   * 二十多个工具 × 四个勾位铺在页面上就是一米多长，滚到底已经忘了上面在讲什么。
   * 收进弹窗之后，页面上只留一行「逐个调整（25 个）」，要细调的人再进去。
   *
   * **hooks 必须在 `if (!caps) return` 之前**——条件返回之后再调 hook
   * 会让 hook 顺序在两次渲染之间变化，React 直接报错。
   */
  const [toolsOpen, setToolsOpen] = useState(false)
  const [toolQ, setToolQ] = useState('')
  /**
   * 「数值 / 下拉」型设置正在编辑的值。
   *
   * 不能直接拿 `feat.settings[id]` 当受控 value：用户每敲一个字符就会
   * 发一次 patch，敲「30」会先存 3 再存 30；而且服务端还没回来时
   * 输入框会被旧值覆盖，看起来像打不了字。
   * 所以编辑期间用本地草稿，失焦 / 回车才提交。
   */
  const [featDraft, setFeatDraft] = useState({})
  /**
   * 次数限制当前在编辑哪一档。
   *
   * 默认「群成员」：那是绝大多数人真正要限的档——
   * 主人的额度他一般懒得改，而群友才是最需要管住的那批人。
   */
  const [quotaBucket, setQuotaBucket] = useState('member')
  /**
   * 「刚点了添加、还没填数字」的工具。
   *
   * 只存在前端、**不写配置**：填 0 才落盘会让人莫名其妙地禁用一个工具。
   * 它唯一的作用是把那一行的空输入框显示出来。
   */
  const [addingTools, setAddingTools] = useState([])
  /** 2.8 授权名单：批量输入草稿。只是本页草稿，点「加进名单」才写配置 */
  const [wlDraft, setWlDraft] = useState('')
  const BUCKET = CAP_BUCKETS

  /** 按来源前缀分组；认不出的归「其他」 */
  const GROUP_OF = (n) => {
    if (n.startsWith('mcp__')) return 'MCP'
    if (/^(gh_|pr_|issue_|review_)/.test(n)) return 'GitHub'
    if (n.startsWith('ops_')) return '运维'
    if (/^(memory_|qq_|sticker_)/.test(n)) return '记忆 / 发言（自带）'
    if (/^(edit|read|write|read_image|working_directory|pwsh|bash)$/.test(n)) return '文件 / 命令'
    if (n.startsWith('acp_')) return '会话 / 图片'
    return '其他'
  }

  if (!caps) return h('div', { className: 'roost-empty' }, '正在读工具清单…')

  /** 2.8：名单来自 config.awake.groups；chats 用来认出「这个 id 其实是私聊」 */
  const wlGroups = Array.isArray(config?.awake?.groups) ? config.awake.groups : []
  const wlPlan = planGroupWhitelist(wlDraft, { groups: wlGroups, chats: chats || [] })
  const saveGroups = async (next, okMsg) => {
    if (!saveCfg) return toast('配置还没读到，等一下再试')
    const r = await saveCfg({ awake: { groups: next } })
    toast(r?.ok === false ? (r.message || '没存上') : okMsg)
    setWlDraft('')
    reload()
  }

  const enable = async () => {
    const r = await quick('capabilities.init')
    toast(r.message || (r.ok ? '已启用' : '启用失败'))
    reload()
  }

  const ack = async () => {
    await quick('capabilities.ack')
    reload()
  }

  /**
   * 四个角色 = 四套 allow 预设。
   *
   * 为什么不让人从 30 多个工具里勾：绝大多数人只想知道"它在这个档位算老几"。
   * 角色是给他们的；想抠细节的往下走到工具清单（下一版）。
   *
   * 顺序按**危险度递增**排，默认第一项是最保守的——手滑点到最右边才出事。
   */
  const ROLES = [
    {
      /**
       * 「跟随」= 不写 `allow`，自动等于所有更低档的并集。
       *
       * 这是群管 / 助手的**默认形态**，也是它们的正确形态：
       * 你调了「群成员」那一档，它们跟着变，不用改三遍。
       * 一旦给它们选了具体角色，它们就固定下来，不再跟随。
       */
      id: 'inherit',
      label: '跟随',
      hint: '和更低的档位一样，跟着变。想让它们多点什么就选右边任何一个',
      inherit: true,
    },
    {
      id: 'chat',
      label: '只聊天',
      hint: '只会回话、记人、发表情，不碰你电脑上的任何东西',
      allow: ['memory_search', 'memory_note', 'qq_send', 'sticker_pick'],
    },
    {
      id: 'read',
      label: '能查能看',
      hint: '加上读文件、看图片、查 GitHub —— 只读，改不了',
      allow: [
        'memory_search', 'memory_note', 'qq_send', 'sticker_pick',
        'read', 'read_image', 'working_directory', 'search_context',
        'gh_search', 'gh_repo',
      ],
    },
    {
      /**
       * 「能干活」用**分组**列举，不是 `*`。
       *
       * 差别在以后：分组只覆盖我们已经认识的那几类（文件/运维/GitHub/MCP），
       * 以后新装的插件不会因为它就被放行；`*` 则是"连将来的一起给"。
       * 这两个必须能区分开，否则「能干活」和「全权」就是同一个东西。
       */
      id: 'work',
      label: '能干活',
      hint: '加上改文件、跑命令、调 MCP。⚠️ 它真的会动你电脑上的东西',
      allow: [
        'memory_search', 'memory_note', 'qq_send', 'sticker_pick',
        'group:files', 'group:ops', 'group:github', 'group:mcp',
      ],
    },
    { id: 'all', label: '全权', hint: '所有工具，**包括以后新装的插件**', allow: ['*'] },
  ]

  /** 当前这档属于哪个角色：按 allow 完全相等判，判不出来就是「自定义」 */
  const roleOf = (allow) => {
    /**
     * 没写 `allow` = 继承更低的档。
     *
     * 这个分支必须排在前面：`JSON.stringify([])` 是 `'[]'`，
     * 不匹配任何角色，界面会显示成「自定义」——用户看到
     * 「群管：自定义」会以为自己配过什么，实际上他什么都没动。
     */
    if (!Array.isArray(allow)) return 'inherit'
    const key = JSON.stringify([...allow].sort())
    /**
     * **必须跳过没有 `allow` 的角色**。
     *
     * 「跟随」这一项只有 `inherit: true`，故意没有 `allow`（它不是一个具体权限集）。
     * 不加这个判断，`[...r.allow]` 就是 `[...undefined]` → `TypeError: r.allow is not iterable`，
     * 整个能力页连同 Roost 面板一起黑屏——2026-11-05 02:41 就是这么崩的。
     *
     * 测试当时没抓到，因为用例里 `caps.store.defaults` 是空的，
     * `roleOf(undefined)` 走上面那行 early return，根本没走到 `find`。
     */
    const hit = ROLES.find((r) => Array.isArray(r.allow)
      && JSON.stringify([...r.allow].sort()) === key)
    return hit ? hit.id : 'custom'
  }

  const setRole = async (bucket, role) => {
    if (!caps.enabled) {
      toast('先点上面「启用能力策略」')
      return
    }
    const defaults = { ...(caps.store?.defaults || {}) }
    /** 保留已有的 `deny`：用户手配的例外不该因为换个角色就被清掉 */
    const prev = { ...(caps.store?.defaults?.[bucket] || {}) }
    if (role.inherit) {
      /**
       * 「跟随」= 把 `allow` 整段删掉，不是写成空数组。
       * `allow: []` 的语义是「这一档什么都不给」，正好相反。
       */
      delete prev.allow
    } else {
      prev.allow = [...role.allow]
    }
    defaults[bucket] = prev
    const r = await quick('capabilities.patch', { defaults })
    toast(r.message || (r.ok ? '改好了，下一条消息生效' : '没改成'))
    reload()
  }

  /**
   * 改某个群的例外。`val === null` = 删掉这条记录（回到跟随默认）。
   *
   * 覆盖是**增量**的：删掉就干净了，不会在文件里留一个空对象。
   */
  const setChat = async (chatId, val, label) => {
    if (!caps.enabled) {
      toast('先点上面「启用能力策略」')
      return
    }
    const next = { ...(caps.store?.chats || {}) }
    if (val) next[chatId] = { ...val, label: label || '' }
    else delete next[chatId]
    const r = await quick('capabilities.patch', { chats: next })
    toast(r.message || (r.ok ? '改好了，下一条消息生效' : '没改成'))
    reload()
  }

  /**
   * 171 · 工具定义折叠卡片的保存：走既有 saveCfg（/config?mode=patch），不新增路由。
   * 数值范围与后端 normalizeChatToolLoader 一致（1..8 / 1..20 / 1..120）。
   */
  const saveTl = async (patch) => {
    if (!saveCfg) {
      toast('配置还没读到，等一下再试')
      return
    }
    const cur = { ...(config?.chat?.toolLoader || {}) }
    const next = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled === true,
      maxGroups: typeof patch.maxGroups === 'number' ? patch.maxGroups : Number(cur.maxGroups) || 3,
      ttlTurns: typeof patch.ttlTurns === 'number' ? patch.ttlTurns : Number(cur.ttlTurns) || 3,
      ttlMinutes: typeof patch.ttlMinutes === 'number' ? patch.ttlMinutes : Number(cur.ttlMinutes) || 5,
    }
    const r = await saveCfg({ chat: { ...(config?.chat || {}), toolLoader: next } })
    toast(r?.ok === false ? (r.message || '没存上') : '已保存，下一条消息生效')
    if (reload) reload()
  }
  /**
   * U64 · 群管工具聚合开关：只写 `chat.groupTools.aggregate`（saveCfg 走
   * `/config?mode=patch` 深合并，不会覆盖其它 chat 键；`legacyAlias` 不暴露，
   * 属高级配置项、默认 false）。
   */
  const saveGt = async (on) => {
    if (!saveCfg) {
      toast('配置还没读到，等一下再试')
      return
    }
    const r = await saveCfg({ chat: { groupTools: { aggregate: Boolean(on) } } })
    toast(r?.ok === false ? (r.message || '没存上') : '已保存，下一条消息生效')
    if (reload) reload()
  }
  const saveTlNum = async (key, raw, min, max) => {
    const n = Number(String(raw ?? '').trim())
    if (!Number.isFinite(n)) {
      toast(`填 ${min}–${max} 的数字`)
      return
    }
    const v = Math.min(max, Math.max(min, Math.round(n)))
    await saveTl({ [key]: v })
  }

  /**
   * 开/关一个功能。
   *
   * 后端会拒掉「依赖没满足」的组合（比如主动搭话关着却要开判断层），
   * 这里把原因直接 toast 出来——比把按钮灰掉又不说原因要好。
   */
  const toggleFeat = async (id, on) => {
    const r = await quick('features.patch', { id, on })
    toast(r.message || (r.ok ? '改好了，下一条消息生效' : '没改成'))
    reload()
  }

  /**
   * 改「数值 / 下拉」型设置。
   *
   * 布尔项走 `on`，这里走 `value`——后端 `features.patch` 按 `kind` 分开收。
   * 共用一个字段会出事：`on: 0` 是「关」，而 `queueMax: 0` 是「不排队」，
   * 两个 0 语义不同。
   *
   * 不管成功失败都清草稿：失败时让输入框回到服务端的真值，
   * 否则页面显示一个根本没保存的数，比报错更糟。
   */
  const setFeatValue = async (id, value) => {
    const r = await quick('features.patch', { id, value })
    toast(r.message || (r.ok ? '已保存' : '没改成'))
    setFeatDraft((d) => {
      const n = { ...d }
      delete n[id]
      return n
    })
    reload()
  }

  /**
   * 渲染一组配额行。
   *
   * @param {'builtin'|'tool'} kind
   *   builtin = 内置动作（语音/发文件/表情包…）；
   *   tool = 工具，**除了已经配过的，还要把池子里没配过的也列出来**——
   *          不列的话用户根本不知道能给哪些工具设次数，只能去翻文档。
   */
  const quotaRows = (kind) => {
    const builtin = (quota && quota.builtin) || []
    const rows = (quota && quota.rows) || []
    const pool = (quota && quota.pool) || []
    const isBuiltin = (f) => kind === 'builtin' ? builtin.includes(f) : !builtin.includes(f)
    const configured = rows.filter((r) => isBuiltin(r.feature))
    /**
     * 工具那一组**默认只列已配了额度的**。
     *
     * 二十多个工具全铺出来就是用户说的「划不到头」。想加新的时候
     * 用下面那个下拉挑一个，挑完这一行才出现——列表长度跟着「你真正
     * 管了几个工具」走，而不是跟着装了多少插件走。
     */
    const names = kind === 'builtin'
      ? configured.map((r) => r.feature)
      : [...new Set([...configured.map((r) => r.feature), ...addingTools])]

    const addPick = kind === 'tool' && pool.length
      ? h('div', { key: '__add', style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '4px' } },
          h(Dropdown, {
            className: 'roost-input',
            style: { flex: '1 1 auto', padding: '3px 6px' },
            value: '',
            disabled: busy,
            onChange: (e) => {
              const v = e.target.value
              if (!v) return
              e.target.value = ''
              if (!addingTools.includes(v)) setAddingTools([...addingTools, v])
            },
          },
            h('option', { value: '' }, `＋ 给某个工具加次数限制${pool.length ? `（池里 ${pool.filter((n) => !builtin.includes(n)).length} 个）` : ''}`),
            pool.filter((n) => !builtin.includes(n) && !names.includes(n))
              .map((n) => h('option', { key: n, value: n },
                n + (toolNote(n) ? ' ' + toolNote(n) : ''))),
          ),
        )
      : null

    if (!names.length) {
      return [h('div', { key: 'empty', className: 'roost-note', style: { margin: 0 } },
        kind === 'tool' ? '还没有限过任何工具的次数。下面挑一个就行。' : '这一组还没有可配的东西。'), addPick].filter(Boolean)
    }

    return names.map((name) => {
      const r = configured.find((x) => x.feature === name)
      const perLabel = !r ? '每人' : r.per === 'person' ? '每人' : r.per === 'chat' ? '每个群' : '全局'
      const winLabel = !r ? '每天' : r.window === 'day' ? '每天'
        : r.window === 'hour' ? '每小时'
          : r.window === 'minute' ? '每分钟'
            : r.window === 'turn' ? '每轮' : '每条'
      /**
       * 当前档位的**实际**额度：该档单独设过就用它，否则跟随默认。
       *
       * 两个值要能区分开：用户改完群成员那一档，回头切到主人，
       * 看到的应该还是主人自己的数——如果这里只读 `max`，
       * 四档会永远显示同一个数字，界面上根本看不出「分级」这件事。
       */
      const bv = r && r.byBucket ? r.byBucket[quotaBucket] : undefined
      const own = bv !== undefined
      const maxNum = own ? Number(bv) : (r ? Number(r.max) : -1)
      const unlimited = !(maxNum >= 0)
      const full = !unlimited && Number(r.peak) >= maxNum
      const wired = !r || r.wired !== false
      const shown = r ? String(r.label || name) : name
      /** 后端已给中文 label 的不用再标；纯英文工具名补一句括号说明 */
      const note = toolNote(name) && !/[^\x00-\x7F]/.test(shown) ? toolNote(name) : ''
      return h('div', { key: name, className: 'cap-row', style: { alignItems: 'center', opacity: wired ? 1 : 0.6 } },
        h('div', { className: 'cap-row-b' },
          h('div', null,
            shown,
            note ? h('span', { className: 'roost-note', style: { margin: 0 } }, ' ' + note) : null,
            wired ? null : ' · 暂未生效'),
          h('div', { className: 'roost-note', style: { margin: 0 } },
            unlimited ? `${perLabel} · ${winLabel} · 不限`
              : `${perLabel} · ${winLabel} · 目前最多 ${r.peak}`,
            own ? ' · 这一档单独设了' : '',
            full ? ' · 🔴 用满了' : '',
            wired ? '' : ' · 还没接到实际动作上，填了也不拦'),
        ),
        h('div', { className: 'cap-cap' },
          h('input', {
            type: 'number',
            min: '0',
            /**
             * 占位符带上建议值。
             *
             * 默认额度是「不限」（见 `quota.js` 的 `QUOTA_DEFAULTS`），
             * 所以每一行都是空的——只说「不限」等于让人自己猜该填几。
             * `suggest` 是服务端给的经验数，照抄就行。
             */
            placeholder: r && r.suggest ? `不限（建议 ${r.suggest}）` : '不限',
            /** -1 = 不限，输入框留空表示它；直接显示 -1 会让人以为填错了 */
            defaultValue: unlimited ? '' : String(maxNum),
            title: '留空 = 不限；0 = 完全禁用',
            disabled: busy,
            /** 非受控 + 失焦提交：受控输入在没有重渲染的环境里会吃掉输入 */
            onBlur: (e) => setQuota(name, e.target.value, quotaBucket),
          }),
          '次',
          r
            ? h('button', {
                type: 'button', className: 'roost-btn',
                disabled: busy,
                onClick: () => resetQuota(name),
              }, '清零')
            : null,
        ),
      )
    }).concat(addPick ? [addPick] : [])
  }

  /**
   * 改某个功能**在某一档**的额度。留空 = 不限（写 -1），交给后端判。
   *
   * 一定带 `bucket`：不带就是改「所有档位的默认值」，
   * 用户改群成员会把主人一起改了——那就不叫分级了。
   */
  const setQuota = async (feature, raw, bucket = quotaBucket) => {
    const txt = String(raw ?? '').trim()
    const max = txt === '' ? -1 : Number(txt)
    if (!Number.isFinite(max)) {
      toast('填一个数字，或者留空表示不限')
      return
    }
    const r = await quick('quota.patch', { feature, max, bucket })
    toast(r.message || (r.ok ? '改好了' : '没改成'))
    reload()
  }

  const resetQuota = async (feature) => {
    const r = await quick('quota.reset', { feature })
    toast(r.message || (r.ok ? '清零了' : '没清成'))
    reload()
  }

  /**
   * 2026-11-26：`featList` / `featOnCount` / `featOffCount` 随「她会做什么」
   * 那一节一起删了——33 个开关已分到各功能页，权限页不再统计「开着几个」。
   * 开关本身由各页的 `FeatureGroup` 渲染。
   */

  const results = (preview && preview.results) || []
  const byBucket = Object.fromEntries(results.map((r) => [r.bucket, r]))
  const pool = (preview && preview.pool) || Object.keys(caps.store?.seen?.tools || [])
  const pending = caps.pending || { added: [], gone: [] }
  const added = pending.added || []
  const gone = pending.gone || []
  const changed = added.length || gone.length

  const groups = {}
  for (const n of pool) {
    const g = GROUP_OF(n)
    if (!groups[g]) groups[g] = []
    groups[g].push(n)
  }

  const withNote = (n) => n + (toolNote(n) ? ' ' + toolNote(n) : '')
  const listOf = (names, max = 5) =>
    names.slice(0, max).map(withNote).join('、') + (names.length > max ? ` …+${names.length - max}` : '')

  /** 钉住项：关掉会失忆或说不出话，界面上不给勾（服务端也会把它们钉回来） */
  /**
   * 硬钉：**不可勾掉**。判据是「没了它就完全说不出话」——
   * 只有发言出口和主动收尾两个。
   *
   * 这里必须和后端 `capabilities.js` 的 `PINNED_KEEP` 保持一致：
   * 前端锁着、后端放行 = 用户以为自己关不掉，其实能关；
   * 反过来更糟——用户以为关掉了，实际每次都被钉回来。
   */
  const PINNED = ['qq_send', 'qq_close']
  /**
   * 建议保留：能勾掉，但标一下。记忆、表情、技能关掉都不会让机器人失声，
   * 只是"不记得你""语气变干"，那是主人的选择。
   */
  const SUGGESTED = ['memory_search', 'memory_note', 'sticker_pick']

  /** 危险标记**由服务端给**（`preview.danger`）——通配语义在 `capabilities.js` 里，前端再实现一遍必然漂 */
  const danger = (preview && preview.danger) || {}

  const RISK_GROUPS = [
    ['会改你的电脑', (n) => !!danger[n]],
    ['会对外说话', (n) => /^qq_/.test(n) && !danger[n]],
    ['只看不改', (n) => !danger[n] && !/^qq_/.test(n)],
  ]

  const allowedIn = (bucket, name) => ((byBucket[bucket] && byBucket[bucket].allow) || []).includes(name)

  /**
   * 把滑块拨到第 k 档：前 k+1 档给、其余收走，一次提交。
   *
   * 逐档调 patch 会连发五次、后一次覆盖前一次，所以先把五档全算好再提交。
   * 真正算「变成什么样」的还是模块级的 `planToolToggle()`——那段逻辑出过两次事
   * （`deny` 被冲掉、继承档取消写成 `allow: []`），不要在这里另写一套。
   */
  const setToolLevel = async (name, k) => {
    if (!caps.enabled) {
      toast('先点上面「启用能力策略」')
      return
    }
    /**
     * 展开 `*` 必须用「挂载了哪些工具」(pool)，不能用 preview 的最终生效清单：
     * 后者已被 forceDeny / chat.deny 削过，写回 defaults 会把临时收紧固化成永久配置。
     * 预览整个读不到时更要拒绝——空清单会把该档写成 `allow:[]`，
     * 那不是「收走这一个工具」，而是整档清零并断掉继承链。
     */
    if (!Array.isArray(pool) || !pool.length) {
      toast('工具清单还没读到，刷新一下再拨')
      return
    }
    const defaults = { ...(caps.store?.defaults || {}) }
    CAP_BUCKETS.forEach(([bucket], i) => {
      defaults[bucket] = planToolToggle({
        cur: caps.store?.defaults?.[bucket],
        name,
        on: i <= k,
        expanded: pool,
      })
    })
    const r = await quick('capabilities.patch', { defaults })
    toast(r.message || (r.ok ? '改好了，下一条消息生效' : '没改成'))
    reload()
  }

  const toolsModal = toolsOpen
    ? h(ToolsModal, {
        pool,
        caps,
        busy,
        danger,
        pinned: PINNED,
        suggested: SUGGESTED,
        riskGroups: RISK_GROUPS,
        allowedIn,
        onSetLevel: setToolLevel,
        q: toolQ,
        setQ: setToolQ,
        onClose: () => setToolsOpen(false),
      })
    : null

  return h('div', null,
    toolsModal,
    h(Sec, {
      n: '01', title: '工具与权限',
      right: h('button', { type: 'button', className: 'roost-btn', onClick: reload }, '刷新'),
    },
      h('div', { className: 'roost-note' },
        '你在 DSH 里装的插件、接的 MCP，工具会自动进到机器人手里。这一页让你看清有哪些，以及给了谁。'),
      caps.enabled
        ? h('div', { className: 'roost-note' },
            '已启用：策略存在 capabilities.json，改完下一条消息生效，不用重启 DSH。')
        : h('div', null,
            h('div', { className: 'roost-note' },
              '还没启用。现在按 config.json 里的 permissions 走（老规则）。启用后以那份配置为起点，不会悄悄降权。'),
            h('button', { type: 'button', className: 'roost-btn', disabled: busy, onClick: enable }, '启用能力策略'),
          ),
      changed
        ? h('div', { className: 'roost-item' },
            h('span', { className: 't' },
              '列表有变化',
              h('span', { className: 'd' },
                added.length ? ` · 新增 ${added.length} 个` : '',
                gone.length ? ` · 失效 ${gone.length} 个` : '',
                added.length ? `（${listOf(added, 4)}）` : '',
              ),
            ),
            h('button', { type: 'button', className: 'roost-btn', onClick: ack }, '我知道了'),
          )
        : null,
    ),

    /**
     * 2026-11-26：33 个功能开关按 `FEATURE_HOME`（`src/features.js`）搬到各功能页，
     * 权限页只剩「谁能用」。这里留一张指路牌，**不占分节编号**——
     * 它不是一个功能分节，只是导航。
     *
     * 按钮用 `.roost-chip` 而不是 `.roost-btn`：一屏 11 个主按钮会喧宾夺主，
     * 灰底小胶囊更像「目录」而不是「操作」。
     */
    h('div', { className: 'cap-group' },
      h('div', { className: 'cap-group-t' }, '功能开关已分到各页'),
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '「有没有这个功能」不再在权限页调：运行态在概览，说话方式在聊天，'
        + '记忆在记忆页，主动搭话在主动搭话页……这一页只管「谁能用」。'
        + '下面按你常调的顺序排，点一下直达。'),
      h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
        ...[
          ['总开关 / 试运行', 'summary'],
          ['说话方式', 'talk', 'say'],
          ['排队与插话', 'talk', 'queue'],
          /** 记忆页四段：开关 / 事实 / 召回各一条，别让人进去再自己翻页签 */
          ['记忆 · 开关与遗忘', 'memory', 'now'],
          ['记忆 · 事实与关系', 'memory', 'facts'],
          ['记忆 · 召回与数据', 'memory', 'data'],
          ['主动搭话 · 总开关', 'awake', 'gate'],
          ['主动搭话 · 排期与机会', 'awake', 'plan'],
          /** 引用 / 撤回的唯一控件在群聊策略「所有群默认」那一页签 */
          ['引用 / 撤回', 'groupchat', 'all'],
          ['语音', 'express'],
          ['图库', 'stickers'],
          ['心情', 'mood'],
          ['人物', 'people'],
          ['人格', 'her'],
          ['安全防护', 'security'],
          ['扩展', 'ext'],
        ].map(([label, to, sub]) => h('button', {
          key: to + (sub || ''), type: 'button', className: 'roost-chip',
          onClick: () => {
            if (goTab) goTab(to, sub)
            else if (setTab) setTab(to)
            toast(`已切到「${label}」`)
          },
        }, `${label} ↗`)),
      ),
    ),

    h(Sec, {
      n: '02', title: '五个档位',
      right: h('span', { className: 'roost-note', style: { margin: 0 } }, `工具池 ${pool.length} 个`),
    },
      /**
       * 没启用时，下面这份是**按默认策略试算**的结果，和真实生效无关
       * （真实生效还走旧的 permissions）。不说明的话，用户会以为
       * 「这里有内容 = 已经管上了」，然后再也不点启用。
       */
      caps.enabled
        ? null
        : h('div', { className: 'roost-note' },
            '还没启用。下面是按默认策略算出来的预览，用来让你看看启用后大致是什么样；现在实际生效的还是设置页那一套。'),
      results.length
        ? h('div', { className: 'roost-list roost-scroll' },
            BUCKET.map(([id, label, who]) => {
              const r = byBucket[id]
              if (!r) return null
              const allow = r.allow || []
              const deny = r.deny || []
              /**
               * 当前角色按**配置原文**判（`store.defaults[b].allow`），
               * 不按试算结果判：试算会把 `*` 和 `group:x` 展开成几十个名字，
               * 拿它去和预设的 `['*']` 比永远不相等，界面会一直显示「自定义」。
               */
              const cur = roleOf(caps.store?.defaults?.[id]?.allow)
              return h('div', { key: id, className: 'cap-card' },
                h('div', { className: 'cap-card-h' },
                  h('span', { className: 'n' }, label),
                  h('span', { className: 'm' }, who),
                  h('span', { className: 'c' },
                    `能用 ${allow.length} · 收走 ${deny.length}`,
                    cur === 'inherit' ? ' · 跟随更低档' : cur === 'custom' ? ' · 自定义' : ''),
                ),
                h('div', { className: 'cap-card-b' },
                  /**
                   * 用 `.roost-chip` 而不是 `.roost-btn`：
                   * chip 有 `[data-on="1"]` 的选中样式（描边 + 加粗 + 淡底），
                   * btn 没有——所以之前四个按钮长得一模一样，看不出选了哪个。
                   */
                  ROLES.filter((role) => !role.inherit || id !== 'owner').map((role) =>
                    h('button', {
                      key: role.id,
                      type: 'button',
                      className: 'roost-chip',
                      'data-on': cur === role.id ? '1' : '0',
                      'data-role': role.id,
                      title: role.hint,
                      disabled: busy || !caps.enabled,
                      onClick: () => setRole(id, role),
                    }, (cur === role.id ? '✓ ' : '') + role.label),
                  ),
                ),
                h('div', { className: 'cap-card-a', title: allow.join('、') },
                  allow.length ? `能用：${listOf(allow, 8)}` : '什么都调不了'),
              )
            }).concat([
              /**
               * 兜底档只展示、不给按钮。
               * 它不是一个「配置项」，而是「出问题时降到哪」——
               * 给了入口就等于给了手动放开它的机会。
               */
              h('div', { key: 'unknown', className: 'cap-card', style: { opacity: 0.5 } },
                h('div', { className: 'cap-card-h' },
                  h('span', { className: 'n' }, CAP_FALLBACK[1]),
                  h('span', { className: 'm' }, CAP_FALLBACK[2]),
                  h('span', { className: 'c' }, '🔒 固定'),
                ),
                h('div', { className: 'cap-card-a' },
                  '拿不到权限信息时用这一档。没有操作入口，是故意的——它是最后一道闸。'),
              ),
            ]),
          )
        : h('div', { className: 'roost-empty' },
            caps.enabled
              ? '还没有观察记录：在群里说一句话，这一页就有数据了。'
              : '启用之后这里会显示五个档位各能用什么。'),
    ),

    h(Sec, {
      n: '03', title: '工具清单',
      right: h('span', { className: 'roost-note', style: { margin: 0 } },
        h('button', {
          type: 'button',
          className: 'roost-btn',
          style: { marginRight: '8px' },
          disabled: busy || !caps.enabled || !pool.length,
          onClick: () => setToolsOpen(true),
        }, `逐个调整${pool.length ? `（${pool.length} 个）` : ''}`),
        '按来源分组'),
    },
      (() => {
        const tl = config?.chat?.toolLoader || {}
        const tlOn = tl.enabled === true
        const tli = preview?.toolLoader || toolLoader || {}
        const tlInfoOn = tli.enabled === true
        const loadedGroups = Array.isArray(toolLoader?.loadedGroups) ? toolLoader.loadedGroups : []
        const savedTokens = Number.isFinite(Number(toolLoader?.savedTokens)) ? Number(toolLoader.savedTokens) : null
        return h('div', { className: 'cap-group' },
          h('div', { className: 'cap-group-t' }, '工具定义折叠'),
          h('div', { className: 'roost-note' },
            '默认关闭。开启后只常驻 8 个工具（7 个核心工具 + roost_task，后者仅后台任务委派开关打开时注册）与 load_tools，其余 40 个宿主工具按组暂存（memory_review 在 memory-extra 组）、由模型按需调用 load_tools 加载；'
            + '开启后需模型支持延迟工具，否则退回全量工具表。DSH 预设工具与 mcp__ 扩展工具不折叠。'),
          h('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', margin: '6px 0' } },
            h('label', { style: { display: 'inline-flex', gap: 6, alignItems: 'center', cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: tlOn,
                disabled: busy || !saveCfg,
                onChange: (e) => saveTl({ enabled: Boolean(e.target.checked) }),
              }),
              tlOn ? '已开启工具定义折叠' : '开启工具定义折叠'),
            h('span', { className: 'roost-note', style: { margin: 0, display: 'inline-flex', gap: 6, alignItems: 'center' } },
              '最多组数',
              h('input', {
                type: 'number', className: 'roost-input', style: { width: '72px' },
                defaultValue: String(tl.maxGroups ?? 3), min: '1', max: '8',
                disabled: busy || !saveCfg, title: '1–8，默认 3',
                onBlur: (e) => saveTlNum('maxGroups', e.target.value, 1, 8),
              }),
              '保留轮数',
              h('input', {
                type: 'number', className: 'roost-input', style: { width: '72px' },
                defaultValue: String(tl.ttlTurns ?? 3), min: '1', max: '20',
                disabled: busy || !saveCfg, title: '1–20，默认 3',
                onBlur: (e) => saveTlNum('ttlTurns', e.target.value, 1, 20),
              }),
              '保留分钟',
              h('input', {
                type: 'number', className: 'roost-input', style: { width: '72px' },
                defaultValue: String(tl.ttlMinutes ?? 5), min: '1', max: '120',
                disabled: busy || !saveCfg, title: '1–120，默认 5',
                onBlur: (e) => saveTlNum('ttlMinutes', e.target.value, 1, 120),
              }),
            ),
          ),
          h('div', { className: 'roost-note', style: { margin: 0 } },
            tlInfoOn
              ? `常驻 ${tli.resident} 个 · 延迟 ${tli.deferred} 个 · 当前已加载组：${loadedGroups.length ? loadedGroups.join('、') : '无'}${savedTokens != null ? ` · 估算节省 ~${savedTokens} tokens` : ''}`
              : (tlOn ? '已开启：常驻核心与 load_tools，其余按组加载（刷新能力页后显示计数）' : '未开启：全部工具仍按原方式常驻注册（默认行为不变）')),
        )
      })(),
      (() => {
        const gt = config?.chat?.groupTools || {}
        const gtOn = gt.aggregate === true
        return h('div', { className: 'cap-group' },
          h('div', { className: 'cap-group-t' }, '群管工具聚合'),
          h('div', { className: 'roost-note' },
            '默认关闭：群管仍是 8 个独立工具（qq_group_info / qq_mute / qq_group_members / qq_mute_status / '
            + 'qq_retract_other / qq_ban_all / qq_join_request / qq_group_brief）。'
            + '开启后只注册 2 个聚合工具：qq_group（只读：info / members / mute_status / brief，'
            + '非主人只允许 info，brief 仅主人私聊）与 qq_group_admin（主人写：mute / retract_other / ban_all / join_request，'
            + '入群申请列表 joinAction=list 仍对非主人开放）。'
            + '能力页工具清单与默认档位会按聚合名显示；旧配置里的旧 8 名在聚合模式下自动归一为聚合名，'
            + '关回本开关（aggregate:false）即无损回滚。高级项 legacyAlias 默认 false（仅聚合开启时可额外挂旧名薄壳）。'),
          h('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', margin: '6px 0' } },
            h('label', { style: { display: 'inline-flex', gap: 6, alignItems: 'center', cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: gtOn,
                disabled: busy || !saveCfg,
                onChange: (e) => saveGt(Boolean(e.target.checked)),
              }),
              gtOn ? '已开启群管工具聚合（qq_group + qq_group_admin）' : '开启群管工具聚合'),
          ),
          h('div', { className: 'roost-note', style: { margin: 0 } },
            gtOn
              ? '当前聚合模式：工具清单显示 qq_group / qq_group_admin；旧 8 名不再注册（legacyAlias:true 除外）。'
              : '当前旧版模式：8 个独立群管工具原样注册，行为与升级前一致。'),
        )
      })(),
      pool.length
        ? h('div', { className: 'roost-list roost-scroll' },
            Object.keys(groups).map((g) =>
              /** 不能套 .roost-item：横排 flex 里 .d 是不换行的长工具名，
                  会把「其他 · 4 个」挤成一个字一行（2026-11-11 截图）。 */
              h('div', { key: g, className: 'diag-item' },
                h('div', { className: 't' }, g,
                  h('span', { className: 'd' }, ` · ${groups[g].length} 个`)),
                h('div', { className: 'd', title: groups[g].map(withNote).join('、') },
                  listOf(groups[g], 5)),
              ),
            ),
          )
        : h('div', { className: 'roost-empty' }, '还没看到工具。先让它在群里回一句话。'),
      h('div', { className: 'roost-note' },
        '清单来自 DSH 实际挂载的工具，不是我们写死的名单——装了新插件、接了新 MCP，这里会自己多出来。'),
    ),

    h(Sec, {
      n: '04', title: '分群例外',
      right: h('span', { className: 'roost-note', style: { margin: 0 } }, '只配例外'),
    },
      h('div', { className: 'roost-note' },
        '默认按档位。这里只配例外——**没有列出来的群，一律走上面的默认**。'),
      /** A2：同一份「按群」设置两个入口，把「谁管哪一半」和跳转写清楚 */
      h('div', { className: 'roost-note' },
        '这半页只管「谁能用」（跟随默认 / 只能聊天）。单个群只调接话开关/继续回应/插话概率/响应模式，在「群聊策略 → 单个群」，两边改的是同一份配置。',
        h('button', {
          type: 'button', className: 'roost-btn', style: { marginLeft: 8 },
          onClick: () => { if (setTab) setTab('groupchat') },
        }, '去按群覆写 ↗'),
      ),
      (chats || []).length
        ? h('div', { className: 'roost-list roost-scroll' },
            (chats || []).map((c) => {
              const ov = caps.store?.chats?.[c.chatId]
              const mode = ov?.chatOnly ? 'chatOnly' : ov ? 'custom' : 'inherit'
              return h('div', { key: c.chatId, className: 'roost-item' },
                h('span', { className: 't' },
                  c.title || String(c.chatId).slice(0, 10),
                  h('span', { className: 'd' },
                    ' · ' + (mode === 'chatOnly' ? '只能聊天' : mode === 'custom' ? '自定义覆盖' : '跟随默认')),
                ),
                h('span', { className: 'd' },
                  h('button', {
                    type: 'button', className: 'roost-btn',
                    'data-on': mode === 'inherit' ? '1' : '0',
                    style: { marginRight: '6px', opacity: mode === 'inherit' ? 1 : 0.75 },
                    disabled: busy || !caps.enabled,
                    onClick: () => setChat(c.chatId, null, c.title),
                  }, '跟随默认'),
                  h('button', {
                    type: 'button', className: 'roost-btn',
                    'data-on': mode === 'chatOnly' ? '1' : '0',
                    style: { opacity: mode === 'chatOnly' ? 1 : 0.75 },
                    disabled: busy || !caps.enabled,
                    onClick: () => setChat(c.chatId, { chatOnly: true, label: c.title || '' }, c.title),
                  }, '只能聊天'),
                ),
              )
            }),
          )
        : h('div', { className: 'roost-empty' },
            '还没有群说过话。等它在某个群回一句，这里就会出现那个群。'),
      h('div', { className: 'roost-note' },
        '「只能聊天」是硬承诺：不管群成员档被改成什么，这个群都只给回话必需的工具。适合公开群。'),
      h('div', { className: 'roost-note' },
        '列表只包含**说过话的群**——群名来自 Roost 推过来的消息，没说过话的群这里看不到，但它照样走默认。'),
    ),

    /**
     * 次数限制放在最后。
     *
     * 前面的都决定「能不能」，这一节决定「一天能几次」——
     * 前者是主人每天要看的，后者是配一次就不动的，所以放末尾。
     */
    h(Sec, { n: '05', title: '次数限制',
      right: h('span', { className: 'roost-note', style: { margin: 0, display: 'inline-flex', alignItems: 'center', gap: '6px' } },
        '按',
        h(Dropdown, {
          className: 'roost-input',
          style: { width: 'auto', padding: '2px 6px' },
          value: quotaBucket,
          onChange: (e) => setQuotaBucket(e.target.value),
        },
          BUCKET.map(([id, label]) => h('option', { key: id, value: id }, label)),
        ),
        '算',
        h('button', { type: 'button', className: 'roost-btn', style: { marginLeft: '6px' }, onClick: reload }, '刷新'),
      ) },
      h('div', { className: 'roost-note' },
        '默认全部不限——装上新版本不会突然开始拦人，填了数字才开始算。留空 = 不限，填 0 = 完全禁用。防刷屏用的，不是安全边界——换个号就能绕，真正拦人的是上面的档位。'),
      quota && quota.rows && quota.rows.length
        ? h('div', null,
            /**
             * 内置动作和工具**分开列**。
             *
             * 内置那几个（语音条 / 发文件 / 表情包）是「她主动做的事」，
             * 用户脑子里有明确概念；工具是「她能调的能力」，数量几十个，
             * 混在一张表里会把前三行淹掉。
             */
            h('div', { className: 'cap-group' },
              h('div', { className: 'cap-group-t' }, '她主动做的事'),
              h('div', { className: 'cap-group-b' }, quotaRows('builtin')),
            ),
            h('div', { className: 'cap-group' },
              h('div', { className: 'cap-group-t' },
                '工具（只填想限的）',
                h('span', { style: { fontWeight: 400, marginLeft: '8px' } },
                  quota.poolSource === 'live' ? `清单来自 DSH，共 ${(quota.pool || []).length} 个`
                    : quota.poolSource === 'seen' ? '当前没有活着的会话，清单来自上次记录'
                      : '还没看到任何工具'),
              ),
              h('div', { className: 'cap-group-b' }, quotaRows('tool')),
            ),
          )
        : h('div', { className: 'roost-empty' }, '正在读用量…'),
      h('div', { className: 'roost-note' },
        '「目前最多用到」看的是**用得最多的那一个**，不是总和——十个人各用一次不等于超了十倍。'),
      h('div', { className: 'roost-note' },
        '工具次数是**真的当场拦**（DSH 的 tools.guard）：超了这一次调用直接失败，模型会被告知「别再试」。'),
      h('div', { className: 'roost-note' },
        '想给主人单独放宽：把上面的下拉切到「主人」，填一个更大的数——那一档会单独存一份，不影响别人。'),
    ),

    /**
     * 2.8 授权名单：aurabot 的「私聊用户 / 群白名单 / 主人」三张表。
     * 我们的主人名单在框架侧（config/bots/<id>.json），这里只读 + 指路，
     * 绝不放一个改了不生效的编辑框；群白名单是自己的 awake.groups，
     * 才做批量添加与实时统计。
     */
    h(Sec, { n: '06', title: '授权名单',
      right: h('span', { className: 'roost-note', style: { margin: 0 } },
        '群归这里管 · 主人归框架面板') },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '五档管「能做什么」，名单管「在哪儿能用」。群白名单是「允许她在这些群主动说话」，默认全关；'
        + '主人 openid 存在 Roost 框架的 config/bots/<id>.json，由框架面板的「主人与群组」管，'
        + '这一页只读展示，不提供一个改了不生效的输入框。'),

      h('div', { className: 'cap-group' },
        h('div', { className: 'cap-group-t' }, '主人 / 私聊对象（框架管）'),
        h('div', { className: 'roost-note', style: { marginBottom: 8 } },
          setupSt?.ownersConfigured
            ? `框架里已设 ${setupSt.ownerCount || 0} 个主人，分布在 ${(setupSt.bots || []).length} 个机器人里。`
            : '框架里还没配主人。没设主人时她只能聊天、不能动工具。'),
        (setupSt?.bots || []).length
          ? h('div', { style: { display: 'grid', gap: 4, marginBottom: 8 } },
              setupSt.bots.map((b, i) => h('div', { key: i, className: 'roost-note' },
                '· ' + (b.name || b.id || '未命名') + ' · 主人 ' + (b.ownerCount ?? 0) + ' 个'
                + (b.appId ? '' : '（没填 AppID）'))))
          : h('div', { className: 'roost-empty', style: { marginBottom: 8 } }, '还读不到机器人清单。'),
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
          h('button', {
            type: 'button', className: 'roost-btn',
            onClick: () => { if (setTab) setTab('setup') },
          }, '去接入页第 6 步'),
          setupSt?.webui
            ? h('button', {
                type: 'button', className: 'roost-btn',
                onClick: () => window.open(String(setupSt.webui) + '#groups', '_blank', 'noopener'),
              }, '打开框架面板的「主人与群组」')
            : null,
        ),
      ),

      h('div', { className: 'cap-group' },
        h('div', { className: 'cap-group-t' }, `群白名单（${wlGroups.length}）`),
        h('div', { className: 'roost-note', style: { marginBottom: 8 } },
          '一行一个，可以写「群 chatId 备注名」，也可以用逗号 / 分号分隔；'
          + '从「会话」页复制 chatId，或点「从最近会话导入」把见过的群列进草稿先看一眼。'),
        h('textarea', {
          className: 'roost-input', rows: 4,
          style: { width: '100%', minHeight: 76, resize: 'vertical' },
          placeholder: 'GROUP_OPENID_1 测试群\nGROUP_OPENID_2',
          value: wlDraft,
          onChange: (e) => setWlDraft(e.target.value),
        }),
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', margin: '8px 0' } },
          h('button', {
            type: 'button', className: 'roost-btn',
            onClick: () => {
              const rows = suggestGroupWhitelist(chats, wlGroups)
              if (!rows.length) return toast('最近会话里没有新群')
              setWlDraft((wlDraft ? wlDraft.trim() + '\n' : '') + rows.join('\n'))
            },
          }, '从最近会话导入'),
          h('button', {
            type: 'button', className: 'roost-primary',
            disabled: busy || wlPlan.stats.added === 0 || !saveCfg,
            onClick: () => saveGroups(wlPlan.next, `加了 ${wlPlan.stats.added} 个群`),
          }, `把 ${wlPlan.stats.added} 条加进名单`),
        ),
        /** 四项统计每次渲染都重算：纯函数、不写盘、不发请求 */
        h('div', { className: 'roost-note', style: { marginBottom: 8 } },
          `新增 ${wlPlan.stats.added} · 重复 ${wlPlan.stats.duplicate} · 跳过主人/私聊 ${wlPlan.stats.skippedOwner} · 格式错 ${wlPlan.stats.invalid}`),
        wlPlan.notes.length
          ? h('details', null,
              h('summary', { className: 'roost-muted', style: { fontSize: 12, cursor: 'pointer' } },
                `逐条说明（${wlPlan.notes.length}）`),
              h('div', { style: { display: 'grid', gap: 4, marginTop: 6 } },
                wlPlan.notes.slice(0, 12).map((n, i) => h('div', { key: i, className: 'roost-note' }, '· ' + n))))
          : null,
        wlGroups.length
          ? h('div', { style: { display: 'grid', gap: 4, marginTop: 8 } },
              wlGroups.map((g, i) => h('div', {
                key: g.chatId || i, className: 'roost-note',
                style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', margin: 0 },
              },
                h('label', { style: { display: 'inline-flex', gap: 6, alignItems: 'center' } },
                  h('input', {
                    type: 'checkbox', checked: g.enabled !== false,
                    onChange: () => saveGroups(
                      wlGroups.map((x) => x.chatId === g.chatId
                        ? { ...x, enabled: x.enabled === false } : x),
                      '已更新',
                    ),
                  }),
                  g.enabled === false ? '关' : '开'),
                h('span', { className: 't' }, g.name || g.chatId),
                h('span', { className: 'roost-code' }, g.chatId),
                h('button', {
                  type: 'button', className: 'roost-btn danger',
                  onClick: () => saveGroups(wlGroups.filter((x) => x.chatId !== g.chatId), '已移出名单'),
                }, '移出'),
              )))
          : h('div', { className: 'roost-empty', style: { marginTop: 8 } },
              '名单是空的 —— 一个群都不会主动说话。'),
        h('div', { className: 'roost-note', style: { marginTop: 8 } },
          '光在白名单里还不够：群主动另需一条 group_push 授权（官方硬前置），在「主动搭话」页记。'),
      ),
    ),
  )
}

export { CapsTab }
