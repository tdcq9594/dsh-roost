import { h, useCallback, useEffect, useRef, useState } from './runtime.mjs'
import { API, get, post } from './requests.mjs'
import { Dropdown, Pill, Sec } from './controls.mjs'
import { MemoryInheritBlock, SectionEditor, SpeechStyleBlock, personaViewTarget, supplementConfirmText, supplementScopeTitle, supplementScopeView, supplementWriteBody } from './persona-editor.mjs'
import { TargetPicker, buildTargetOptions, resolveTargetLabel, targetBotContextOf, targetOfflineHintOf } from './target-picker.mjs'
import { ConfirmLink } from './summary-ui.mjs'
import { Switch } from './dialogs.mjs'
import { GovPanel } from './governance.mjs'
import { FeatureGroup } from './features.mjs'

function HerTab({ config, personas, mem, chats, onPickChat, toast, save, reload, quick, repoSeed, feat, reloadCaps, busy, setupSt = null, status = null, chatsErr = '' }) {
  /** 编辑区正在打开的人格 id */
  const [editId, setEditId] = useState('')
  const [raw, setRaw] = useState('')
  const [newId, setNewId] = useState('')
  const [dirty, setDirty] = useState(false)
  /** 5.5：整份编辑仍是默认，分节编辑是新增的第二个入口（原来的一个不删） */
  const [editMode, setEditMode] = useState('raw')
  const [showNew, setShowNew] = useState(false)
  /**
   * 全局名字（0.11：名字是账号身份，不再写在人格里）。
   *
   * 用本地草稿而不是直接受控于 config：输入过程中不能每个字符都写盘，
   * 点「保存」才提交。
   */
  const [nameDraft, setNameDraft] = useState('')
  /** 用户改过名字输入框没有：没有才跟着 config 刷新，别把他正在输的内容冲掉 */
  const [nameDirty, setNameDirty] = useState(false)
  useEffect(() => {
    if (!nameDirty) setNameDraft(config?.persona?.name ?? '')
  }, [config, nameDirty])

  /**
   * 人格仓库（「从仓库更新」）。
   *
   * `repo` 是 `GET /personas/repo` 的结果：仓库里有哪些人格、本地各自
   * 什么状态（没装 / 已是最新 / 有更新 / 你改过）。服务端有 5 分钟缓存，
   * 所以进这一页拉一次不会每次都打网络。
   */
  const [repo, setRepo] = useState(repoSeed || null)
  const [repoErr, setRepoErr] = useState('')
  const [repoBusy, setRepoBusy] = useState(false)
  /** 「整理」面板（批量打标签 / 删除 / 撤销、健康扫描）。它不属于仓库，是本地清单的工具 */
  const [govOpen, setGovOpen] = useState(false)
  /** 你删过、仓库里还在的那几个默认不显示：删掉的东西不该一直挂在清单里催你 */
  const [showDeleted, setShowDeleted] = useState(false)
  const [preview, setPreview] = useState(null)
  const [riskNote, setRiskNote] = useState(null)
  /** 本地人格的搜索词。仓库视图早就有搜索框，自己的清单反而没有，200 个只能肉眼翻 */
  const [pq, setPq] = useState('')
  /**
   * 仓库里没装的那批**默认折叠**。
   *
   * 用户的诉求是「我本地就想列我下载/同步过来的那几个」——三百多份卡里
   * 绝大多数他这辈子不会装，全铺在列表里会把真正在用的挤出屏幕。
   *
   * 但**不能退回到「我的人格 / 人格仓库」两个页签**（那是更早的形态，
   * 同一个名字两边各出现一次，用户得先判断在哪一页才能动手）。
   * 所以是一张表，仓库那段收成一行，点开才展开。
   */
  const [showRepo, setShowRepo] = useState(false)
  /**
   * 编辑区改成弹窗之后，这里不再需要 `scrollIntoView`。
   *
   * 原来那行是 `block:'nearest'` —— 它只保证"刚好露出一角"，
   * 编辑区一高标题就被顶出屏幕，用户的原话是「编辑框在最下面操作有点…」。
   */

  const loadRepo = async (force) => {
    try {
      const r = await get('/personas/repo' + (force ? '?force=1' : ''))
      if (r.ok === false) { setRepoErr(r.message || '连不上仓库'); return }
      setRepo(r)
      setRepoErr('')
    } catch (e) {
      setRepoErr(e?.message || '连不上仓库')
    }
  }

  /**
   * 进这一页就查一次有没有更新（用来显示角标）。
   *
   * 失败不弹 toast——断网是常态，为此打断用户没必要，`repoErr`
   * 会在仓库面板里显示成一行灰字。
   */
  useEffect(() => { loadRepo(false) }, [])

  const pending = repo?.pending || 0

  /** 一键更新：只动「没改过」的文件，改过的跳过并报告 */
  const runSync = async () => {
    setRepoBusy(true)
    try {
      const r = await post('/personas/sync', {})
      if (r.skipped) {
        toast(r.why || '这次没更新')
      } else {
        const parts = []
        if (r.updated?.length) parts.push(`更新 ${r.updated.length} 个（${r.updated.map((x) => x.name).join('、')}）`)
        if (r.untouched?.length) parts.push(`跳过 ${r.untouched.length} 个（你改过）`)
        if (r.deleted?.length) parts.push(`${r.deleted.length} 个你删过，没动（要的话点上面的「已删」捞回来）`)
        if (r.failed?.length) parts.push(`失败 ${r.failed.length} 个（${r.failed[0].why}）`)
        toast(parts.join('；') || '已经是最新的')
        const risky = (r.updated || []).filter((x) => (x.risky || []).length)
        if (risky.length) {
          setRiskNote(risky.flatMap((x) => x.risky.map((y) => ({ ...y, id: x.id }))))
        }
      }
      await reload()
      await loadRepo(true)
    } finally {
      setRepoBusy(false)
    }
  }

  /**
   * 分节编号自己算，不写死。
   *
   * 之前每节把 '01' '02' 硬写在标题里，于是「编辑人格」那一节
   * 平时是空的占位，编号却照样占着 02 —— 情绪就跳到 03 了，
   * 看上去像少了一节。现在按实际渲染顺序编号，缺哪节后面自动跟上。
   */
  let _seq = 0
  /**
   * 分节壳子（编号自增）。
   *
   * **必须收 `...children`。** 这一页的好几块内容是并列传进来的
   * （人格列表、仓库面板、预览、覆盖提示、两段说明、新建输入框），
   * 签名只收一个 `children` 时，多出来的参数会被 JS **静默丢掉**——
   * 按钮的 onClick 照常执行、文案也变成「收起仓库」，可对应的面板
   * 永远不渲染，用户看到的就是「按了没有用」。
   */
  const sec = (title, extra, ...children) => {
    _seq += 1
    return h(Sec, Object.assign({ n: String(_seq).padStart(2, '0'), title }, extra || {}), ...children)
  }

  /** 这一页说的是「当前这个会话里她是谁」，不是「全局默认是谁」 */
  const byChat = personas?.byChat || {}
  /**
   * 按**人**指定的人格（单人专属人设）。
   *
   * 和 `byChat` 是两个维度：上面那个是「这个会话用谁」，这个是「这个人用谁」，
   * 后者优先。用户原话：「想给单人设置专属人设」。
   */
  /** 读 `/personas` 回的 bySender：reload() 只重拉那个，不重拉 /config */
  const bySender = personas?.bySender || config?.persona?.bySender || {}
  const bySenderCount = Object.keys(bySender).length
  const [senderNew, setSenderNew] = useState('')
  const [senderPick, setSenderPick] = useState('')
  /** 走专门的路由：`/config` 的 patch 是深合并，删不掉一个键 */
  const setBySender = async (senderId, id) => {
    const r = await post('/personas/by-sender', { senderId, id })
    if (r.ok === false) return toast(r.message || '没设成')
    toast(id ? '已指定' : '已移除')
    await reload()
  }
  const byChatCount = Object.keys(byChat).length
  /** 全局当前（可能被本群覆盖，选择器要显示全局值） */
  const globalId = personas?.current || config?.persona?.current || 'default'
  const chatId = mem?.chatId || ''
  /** /chats 的 chatId 是 sessionKey、originChatId 是原始 chatId；mem.chatId 可能是两者之一，按行归一 */
  const { curChat, pick: chatPick } = personaViewTarget(byChat, chatId, chats)
  const curId = chatPick || globalId
  const usage = personas?.usage || {}
  const labelOf = (id) => {
    const p = (personas?.personas || []).find((x) => x.id === id)
    return p ? (p.label || p.name || p.id) : id
  }
  /**
   * 会话显示名：和记忆页 `nameOf` 同一套口径——QQ 事件没有群名时回退到
   * chatId 短码，必须带「群 / 私聊」标签才分得清（否则群和私聊看着一样）。
   */
  const chatNameOf = (c) => {
    const tag = c?.kind === 'c2c' ? '私聊' : c?.kind === 'group' ? '群' : ''
    const nm = c?.title || (c?.chatId ? c.chatId.slice(0, 10) : '')
    return tag ? `${nm}（${tag}）` : nm
  }
  const curChatName = chatNameOf(curChat) || (chatId ? chatId.slice(0, 10) : '')
  /** 011：按群人格的目标选择器（只读 `/chats` + 当前机器人身份/在线态） */
  const targetBot = targetBotContextOf(status, setupSt)
  const targetOptions = buildTargetOptions(chats, targetBot)
  const targetOfflineHint = targetOfflineHintOf(targetBot)
  /** 011：已保存的按群人格目标也走同一份会话选项；不在列表里就标出原 chatId 可能失效 */
  const savedTargetRows = byChatCount
    ? h('div', {
        className: 'roost-tp-saved',
        style: { marginTop: 10, paddingTop: 8, borderTop: '1px solid var(--line-soft)' },
      },
        h('div', { className: 'roost-note', style: { margin: '0 0 4px' } },
          `已按会话单独指定人格（${byChatCount}）：`),
        Object.entries(byChat).map(([cid, pid]) => h('div', {
          key: cid, className: 'roost-item',
          style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap', padding: '4px 8px' },
        },
          h('span', { className: 't', title: cid }, resolveTargetLabel(targetOptions, cid)),
          h('span', { className: 'd' }, labelOf(pid)),
          h('button', {
            type: 'button', className: 'roost-btn', disabled: Boolean(busy),
            title: '移除该会话的人格指定，回到跟随全局',
            onClick: async () => {
              const r = await post('/personas/unuse', { chatId: cid })
              if (r.ok === false) return toast(r.message || '没移除成')
              toast('已恢复跟随全局')
              await reload()
            },
          }, '移除'),
        )),
      )
    : null
  /** 私聊里说「别的群」不通；按会话类型切换叫法 */
  const isC2C = curChat?.kind === 'c2c'
  const scopeName = isC2C ? '这个会话' : '这个群'
  const otherScope = isC2C ? '别的会话' : '别的群'
  /**
   * 按群覆盖：模型用 `<<persona:>>` 写进来的那一段。
   *
   * 它是**记忆文件里**的内容，不是配置——所以只在有会话时才有，
   * 而且必须能一键清掉。之前这一行被删了，覆盖一旦写进去就再也
   * 看不见、也删不掉，只能去翻记忆页。
   *
   * 2026-11-28 上移到结论旁边：上面「本群现在用 X」在有覆盖时是假象，
   * 纠正信息如果还压在人格清单两百行之后，用户根本不会看到。
   */
  const override = mem?.personaOverride || ''

  /**
   * 一张清单：本地 + 仓库里没装的。
   *
   * 原来分成「我的人格 / 人格仓库」两页，同一个名字在两边各出现一次，
   * 一边能切换、一边能安装，用户得先判断自己在哪一页才能动手。
   * 现在只有一张表：装了的能切换/编辑，没装的行内直接装。
   * 本地排前面（那是你手上有的），仓库里没装的接在后面。
   */
  /**
   * id → 和它疑似重复的其他 id（服务端按「同名 + 同字数」算的）。
   *
   * 为什么列表要自己算一份而不是用体检结果：体检要读三百多个正文，
   * 是「点体检」时才付的代价。列表进页面就得能看见角标，
   * 否则用户搜出三个一模一样的东西，还得先去点一次体检才知道它们重复。
   */
  const dupOf = personas?.dupOf || {}
  /** `persona-82876cff15` → `82876cff15`：重复时要把 id 露出来，否则两个同名项没法区分 */
  const shortId = (id) => String(id || '').replace(/^persona-/, '')

  const mineAll = personas?.personas || []
  const localIds = new Set(mineAll.map((p) => p.id))
  const repoRows = repo?.personas || []
  const repoById = new Map(repoRows.map((r) => [r.id, r]))
  /** 门槛不过时仓库行不参与：老版本解析不了新格式，装进来只会是半个人格 */
  const repoGated = Boolean(repo && repo.gate && repo.gate.ok === false)
  /** 你删过、仓库里还在的：默认不露出来，但给个入口捞回来 */
  const deletedCount = repoRows.filter((r) => r.state === 'deleted' && !localIds.has(r.id)).length
  const remoteOnly = repoGated ? [] : repoRows.filter((r) => !localIds.has(r.id)
    && (r.state === 'missing' || (r.state === 'deleted' && showDeleted)))
  const allRows = [
    ...mineAll.map((p) => ({ ...p, from: 'local', repo: repoById.get(p.id) || null })),
    ...remoteOnly.map((r) => ({
      id: r.id, label: r.label || r.name || r.id, chars: r.chars, tags: r.tags || [],
      selfName: '', from: 'repo', repo: r,
    })),
  ]
  const kw = pq.trim().toLowerCase()
  const matched = kw
    ? allRows.filter((p) =>
        [p.label || p.name || '', p.id, p.selfName || '', ...(p.tags || [])]
          .join(' ').toLowerCase().includes(kw))
    : allRows
  /**
   * 有搜索词就**两边都搜**：用户明确在找东西，把仓库那批藏起来等于让他搜不到。
   * 没搜索词时才按折叠状态决定。
   */
  const showRemote = showRepo || Boolean(kw)
  const rows = showRemote ? matched : matched.filter((p) => p.from === 'local')

  /** 装一个仓库里的人格（「装上」和「更新」是同一个动作，服务端会拒绝覆盖你改过的） */
  const installOne = async (p) => {
    const r = await post('/personas/install', { id: p.id })
    if (r.ok === false) return toast(r.why || r.message || '没装上')
    // 撞名时 localId 和仓库里的 file 不同名，不是和 id 比
    const stem = String(p.repo?.file || p.id).replace(/\.md$/i, '')
    const saved = r.localId && r.localId !== stem ? `（存为 ${r.localId}）` : ''
    toast(r.already ? '已经装过了' : `已装上${saved}${r.injected ? '，默认不许用工具' : ''}`)
    setPreview(null)
    await reload()
    await loadRepo(true)
  }

  /** 把本地那份换回仓库版本（「恢复官方」）；`deleted` 只影响文案和按钮色 */
  const restoreOne = async (p, deleted) => {
    const r = await post('/personas/restore', { id: p.id })
    // gate 不过时服务端返回 {ok:false, skipped:true, why}，没有 message
    if (r.ok === false) return toast(r.why || r.message || '没恢复成')
    toast(deleted
      ? '已恢复'
      : r.backup ? '已恢复官方版本（旧内容已备份）' : '已恢复官方版本')
    setPreview(null)
    await reload()
    await loadRepo(true)
  }

  /**
   * 关掉编辑弹窗。
   *
   * **有未保存改动就不关**，只提示。关弹窗这个动作太轻，不该承担丢正文的后果；
   * 而正文是用户自己敲的，比"顺手关掉"重要得多。
   */
  const closeEdit = () => {
    if (dirty) {
      toast('有未保存的改动，先点「保存」或「放弃改动」')
      return
    }
    setEditId('')
    setRaw('')
  }

  /** 正在编辑的那份在仓库里是什么状态（决定要不要提示「你改过」） */
  const editRepo: any = editId ? repoById.get(editId) || null : null

  /**
   * U40 批 B：已教规则（人格补全）只读小节。
   *
   * 只展示 / 单条删除 / 撤销最近一次，**不提供自由编辑入口**；
   * 没有 editId 不请求，打开编辑弹窗时拉一次。
   */
  const [sup, setSup] = useState({ persona: [], group: [], supplement: '', groupText: '', loading: false })
  const [supBusy, setSupBusy] = useState(false)
  /** 204（G1-27 U40 残余）：补全视角（persona/group）、破坏性动作二次确认与替换草稿 */
  const [supScope, setSupScope] = useState('persona')
  const [supConfirm, setSupConfirm] = useState(null)
  const [supReplaceText, setSupReplaceText] = useState('')
  const supScopeRef = useRef('persona')
  const supScopeView = supplementScopeView({ chatId, chatKind: curChat?.kind || '' })
  const supLines = supScope === 'group' ? sup.group : sup.persona
  const loadSupplement = useCallback(async (id, scope = 'persona', cid = '') => {
    if (!id) {
      setSup({ persona: [], group: [], supplement: '', groupText: '', loading: false })
      return
    }
    setSup((s) => ({ ...s, loading: true }))
    try {
      const r = scope === 'group'
        ? await get('/personas/supplement?id=' + encodeURIComponent(id) + '&chatId=' + encodeURIComponent(cid))
        : await get('/personas/supplement?id=' + encodeURIComponent(id))
      if (r?.ok === false) {
        setSup({ persona: [], group: [], supplement: '', groupText: '', loading: false })
        toast?.(r.message || '读不到已教规则')
        return
      }
      setSup({
        persona: Array.isArray(r?.lines?.persona) ? r.lines.persona : [],
        group: Array.isArray(r?.lines?.group) ? r.lines.group : [],
        supplement: String(r?.supplement || ''),
        groupText: String(r?.group || ''),
        loading: false,
      })
    } catch (e) {
      setSup({ persona: [], group: [], supplement: '', groupText: '', loading: false })
      toast?.(e?.message || '读不到已教规则')
    }
  }, [])
  useEffect(() => { loadSupplement(editId) }, [editId, loadSupplement])
  /** 换人格时回到「当前人格」视角，并清掉未确认的二次确认与替换草稿 */
  useEffect(() => {
    supScopeRef.current = 'persona'
    setSupScope('persona')
    setSupConfirm(null)
    setSupReplaceText('')
  }, [editId])
  /** 选了「本群」视角后切换会话要跟着重拉该群补全；ref 挡住换人格那一次 */
  useEffect(() => {
    if (!editId || supScopeRef.current !== 'group') return
    loadSupplement(editId, 'group', chatId)
  }, [editId, chatId, loadSupplement])
  const switchSupScope = (next) => {
    const target = next === 'group' && supScopeView.groupEnabled ? 'group' : 'persona'
    supScopeRef.current = target
    setSupScope(target)
    setSupConfirm(null)
    if (editId) loadSupplement(editId, target, target === 'group' ? chatId : '')
  }
  const removeSupplementLine = async (line) => {
    if (!editId) return
    setSupBusy(true)
    try {
      const r = await post('/personas/supplement/remove', supplementWriteBody({
        action: 'remove', id: editId, scope: supScope, chatId, line,
      }))
      if (r?.ok === false) { toast?.(r.message || '没删掉'); return }
      toast?.('已删掉这条规则')
      await loadSupplement(editId, supScope, supScope === 'group' ? chatId : '')
    } finally { setSupBusy(false) }
  }
  const undoSupplement = async () => {
    if (!editId) return
    setSupBusy(true)
    try {
      const r = await post('/personas/supplement/undo', supplementWriteBody({
        action: 'undo', id: editId, scope: supScope, chatId,
      }))
      if (r?.ok === false) { toast?.(r.message || '没有可撤销的记录'); return }
      toast?.(r.message || '已撤销上一次修改')
      await loadSupplement(editId, supScope, supScope === 'group' ? chatId : '')
    } finally { setSupBusy(false) }
  }
  /** 204：先亮内联确认条（不发请求），确认才发一次 POST，取消零请求 */
  const askSupplement = (kind) => {
    if (!editId || supBusy) return
    setSupConfirm({ kind, scope: supScope, chatId: supScope === 'group' ? chatId : '' })
  }
  const cancelSupplement = () => setSupConfirm(null)
  const confirmSupplement = async () => {
    if (!editId || !supConfirm || supBusy) return
    const { kind, scope, chatId: cid } = supConfirm
    if (kind === 'replace' && !supReplaceText.trim()) { toast?.('要替换成什么？内容不能为空'); return }
    setSupBusy(true)
    try {
      const r = kind === 'clear'
        ? await post('/personas/supplement', supplementWriteBody({ action: 'clear', id: editId, scope, chatId: cid }))
        : await post('/personas/supplement', supplementWriteBody({
            action: 'replace', id: editId, scope, chatId: cid, content: supReplaceText,
          }))
      if (r?.ok === false) { toast?.(r.message || (kind === 'clear' ? '清空失败' : '替换失败')); return }
      toast?.(r?.message || (kind === 'clear' ? '已清空' : '已替换'))
      setSupConfirm(null)
      if (kind === 'replace') setSupReplaceText('')
      await loadSupplement(editId, scope, scope === 'group' ? cid : '')
    } catch (e) {
      toast?.((kind === 'clear' ? '清空失败：' : '替换失败：') + (e?.message || e))
    } finally { setSupBusy(false) }
  }

  /**
   * U41 批 A：人格参考图素材（最多 8 张，单张 ≤5MB，PNG/JPG/WebP）。
   *
   * 只做上传 / 缩略图 / 备注 / 「作为参考图」开关 / 删除；不改人格正文、
   * 不新开页签（挂载在编辑弹窗里）。调用路径用模板字面量，与后端
   * 模板字面量注册成对，避免 routes.test.js 的单引号采集正则误判。
   */
  const [refs, setRefs] = useState([])
  const [refsLoading, setRefsLoading] = useState(false)
  const [refsBusy, setRefsBusy] = useState(false)
  const loadRefs = useCallback(async (id) => {
    if (!id) { setRefs([]); return }
    setRefsLoading(true)
    try {
      const r = await get(`/personas/refs/list?id=${encodeURIComponent(id)}`)
      if (r?.ok === false) { setRefs([]); toast?.(r.message || '读不到参考图'); return }
      setRefs(Array.isArray(r?.images) ? r.images : [])
    } catch (e) {
      setRefs([])
      toast?.(e?.message || '读不到参考图')
    } finally { setRefsLoading(false) }
  }, [])
  useEffect(() => { loadRefs(editId) }, [editId, loadRefs])
  const uploadRefs = async (fileList) => {
    const list = [...(fileList || [])]
    if (!list.length || !editId) return
    setRefsBusy(true)
    let ok = 0
    const errs = []
    for (const f of list) {
      if (f.size > 5 * 1024 * 1024) { errs.push(`${f.name} 超过 5MB`); continue }
      let data64 = ''
      try {
        data64 = await new Promise((resolve, reject) => {
          const fr = new FileReader()
          fr.onload = () => resolve(String(fr.result || ''))
          fr.onerror = () => reject(new Error('读不了这个文件'))
          fr.readAsDataURL(f)
        })
      } catch (e) { errs.push(`${f.name}：${e.message}`); continue }
      if (!data64) continue
      const r = await post(`/personas/refs/upload`, { id: editId, data: data64 })
      if (r?.ok) ok += 1
      else errs.push(`${f.name}：${r?.message || '没传上去'}`)
    }
    setRefsBusy(false)
    toast(errs.length
      ? `${ok ? `加好 ${ok} 张；` : ''}${errs.slice(0, 2).join('；')}${errs.length > 2 ? '…' : ''}`
      : `已上传 ${ok} 张`)
    if (ok) await loadRefs(editId)
  }
  const setRefNote = (imageId, note) => setRefs((cur) => cur.map((x) => (x.id === imageId ? { ...x, note } : x)))
  const saveRef = async (imageId, patch) => {
    if (!editId) return
    const r = await post(`/personas/refs/save`, { id: editId, imageId, ...patch })
    if (r?.ok === false) { toast?.(r.message || '没改成'); return }
    if (Array.isArray(r?.images)) setRefs(r.images)
  }
  const deleteRef = async (imageId) => {
    if (!editId) return
    setRefsBusy(true)
    try {
      const r = await post(`/personas/refs/delete`, { id: editId, imageId })
      if (r?.ok === false) { toast?.(r.message || '没删掉'); return }
      setRefs(Array.isArray(r?.images) ? r.images : [])
      toast?.('已删掉这张参考图')
    } finally { setRefsBusy(false) }
  }

  /**
   * U43 批 A：人格稳定度只读小节（挂在编辑弹窗里，非编号 Sec）。
   *
   * 读报告不含正文；「以当前为锚点」二次确认后 POST 再刷新。
   */
  const [stab, setStab] = useState(null)
  const [stabLoading, setStabLoading] = useState(false)
  const [stabBusy, setStabBusy] = useState(false)
  const loadStability = useCallback(async (id, cid) => {
    if (!id) { setStab(null); return }
    setStabLoading(true)
    try {
      const r = await get('/persona/stability?id=' + encodeURIComponent(id) + (cid ? '&chatId=' + encodeURIComponent(cid) : ''))
      if (r?.ok === false) {
        setStab({ disabled: String(r?.message || '').includes('未开启'), message: r?.message || '读不到稳定度' })
        return
      }
      setStab(r)
    } catch (e) {
      setStab({ error: e?.message || '读不到稳定度' })
    } finally { setStabLoading(false) }
  }, [])
  useEffect(() => { loadStability(editId, chatId) }, [editId, chatId, loadStability])
  const setStabilityAnchor = async () => {
    if (!editId) return
    setStabBusy(true)
    try {
      const r = await post('/persona/stability/anchor', { id: editId, layer: 'all', confirm: true })
      if (r?.ok === false) { toast?.(r.message || '设置锚点失败'); return }
      toast?.('已把当前状态设为锚点')
      await loadStability(editId, chatId)
    } finally { setStabBusy(false) }
  }
  const STAB_BAND = { stable: '稳定', mild: '轻度漂移', notable: '明显漂移', large: '大幅漂移', unknown: '尚未建立锚点' }
  const STAB_SRC = { manual: '人工', reset: '手动重置', 'first-seen': '首次快照' }
  const fmtDrift = (d) => (typeof d === 'number' && Number.isFinite(d) ? `${Math.round(d * 100)}%` : '—')
  const fmtTime = (t) => (Number(t) > 0 ? new Date(Number(t)).toLocaleString() : '—')

  /** 打开一个人格的正文。列表里没有 raw，得单独读一次 */
  const openPersona = async (id) => {
    const r = await get('/personas/read?id=' + encodeURIComponent(id))
    if (r.ok === false) return toast(r.message || '读不到正文')
    setEditId(id)
    setRaw(r.raw || '')
    setDirty(false)
    setEditMode('raw')
  }

  /** 5.5：分节保存成功后把整份编辑的 raw 也刷新，切回去不会看到旧正文 */
  const onSectionsSaved = async () => {
    await reload?.()
    await loadRepo?.(true)
    const r = await get('/personas/read?id=' + encodeURIComponent(editId))
    if (r?.ok !== false) { setRaw(r.raw || ''); setDirty(false) }
  }

  /**
   * 4.5 人格隔离：选择权必须在使用者手里。
   * 这里只收集选择，后端校验「没选策略不许开」；旧数据一个字节不动。
   */
  const [scopeState, setScopeState] = useState(null)
  const [scopeDraft, setScopeDraft] = useState(null)
  const loadScope = useCallback(async () => {
    const r = await get('/persona/scope')
    setScopeState(r?.ok === false ? null : r)
    setScopeDraft({
      enabled: Boolean(r?.enabled), policy: String(r?.policy || ''),
      owner: String(r?.owner || ''), byChat: { ...(r?.byChat || {}) },
    })
    return r
  }, [])
  useEffect(() => { loadScope() }, [loadScope])
  const sd = scopeDraft || { enabled: false, policy: '', owner: '', byChat: {} }
  const setSD = (patch) => setScopeDraft({ ...sd, ...patch })
  const POLICY_LABELS = {
    shared: 'A 共享：旧记忆所有人格都能读（零迁移）',
    owner: 'B 归某一个人格：其他人格从空白开始',
    perChat: 'C 逐会话指定：下面一个个人格指给旧会话',
  }
  const saveScope = async () => {
    const r = await post('/persona/scope/save', sd)
    toast(r?.ok === false ? (r.message || '没存上') : (sd.enabled ? '人格隔离已开启' : '已关掉人格隔离，回到原来的一锅记忆'))
    await loadScope()
  }

  return h('div', { className: 'pv-root' },
    /** 5.10：说话方式提炼（只学主人私聊），放在人格隔离之前——它调的是语气，不是归属 */
    h(SpeechStyleBlock, { toast }),
    /** 私聊 / 群聊规矩：后端真读进提示词，原来只能手改 config.json */
    h(Sec, { title: '说话规矩（私聊 / 群聊）' },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '这两条会进提示词：私聊可以放开，群聊要短。改完下一轮生效。'),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        h('label', { style: { flex: '1 1 240px', fontSize: 12 } },
          '私聊规矩',
          h('input', {
            className: 'roost-input', style: { width: '100%', marginTop: 3 },
            value: config?.persona?.rulesPrivate ?? '',
            placeholder: '这是和主人的私聊，可以放开聊。',
            onChange: (e) => save({ persona: { ...(config?.persona || {}), rulesPrivate: e.target.value } }),
          })),
        h('label', { style: { flex: '1 1 240px', fontSize: 12 } },
          '群聊规矩',
          h('input', {
            className: 'roost-input', style: { width: '100%', marginTop: 3 },
            value: config?.persona?.rulesSocial ?? '',
            placeholder: '这是群聊，说话要短，别刷屏。',
            onChange: (e) => save({ persona: { ...(config?.persona || {}), rulesSocial: e.target.value } }),
          })))),
    h(Sec, {
      title: '人格隔离',
      right: h('button', { type: 'button', className: 'roost-btn', onClick: loadScope }, '刷新'),
    },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '开启后，新记忆 / 日记 / 关系 / 会话各写各的人格；旧记忆归谁由你选，代码不替你定。',
        '只写归属标记，不搬动旧数据：关掉开关就回到原来的「一锅记忆」，专属键里的内容仍在盘上不丢。'),
      h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5 } },
        h('input', {
          type: 'checkbox', checked: sd.enabled,
          onChange: (e) => setSD({ enabled: Boolean(e.target.checked) }),
        }), '开启人格隔离（默认关）'),
      h('div', { style: { margin: '8px 0', display: 'flex', flexDirection: 'column', gap: 5 } },
        Object.keys(POLICY_LABELS).map((id) => h('label', {
          key: id, style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 },
        },
          h('input', {
            type: 'radio', name: 'persona-scope-policy', value: id,
            checked: sd.policy === id, onChange: () => setSD({ policy: id }),
          }), POLICY_LABELS[id]))),
      sd.policy === 'owner'
        ? h('div', { style: { marginBottom: 8, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
            h('span', { className: 'roost-muted', style: { fontSize: 11.5 } }, '旧记忆归：'),
            h(Dropdown, {
              className: 'roost-input', style: { width: 'auto', padding: '3px 8px', fontSize: 11.5 },
              value: sd.owner, onChange: (e) => setSD({ owner: e.target.value }),
            },
              h('option', { value: '' }, '选一个人格…'),
              (scopeState?.personas || []).map((x) => h('option', { key: x.id, value: x.id }, x.name))))
        : null,
      sd.policy === 'perChat'
        ? h('div', { style: { marginBottom: 8 } },
            h('div', { className: 'roost-muted', style: { fontSize: 11.5, marginBottom: 4 } },
              `给每个旧会话指一个人格（共 ${(scopeState?.keys || []).length} 个；留空 = 不归任何人格）`),
            (scopeState?.keys || []).slice(0, 40).map((k) => h('div', {
              key: k, style: { display: 'flex', gap: 6, alignItems: 'center', marginBottom: 3 },
            },
              h('span', { className: 'roost-mono', style: { fontSize: 11, flex: '1 1 auto' } }, k.slice(0, 12) + '…'),
              h(Dropdown, {
                className: 'roost-input', style: { width: 130, padding: '2px 6px', fontSize: 11 },
                value: sd.byChat[k] || '',
                onChange: (e) => {
                  const v = e.target.value;
                  const next = { ...sd.byChat };
                  /** 「不归属」要真的删键，留个空字符串会让账本里堆垃圾 */
                  if (v) next[k] = v; else delete next[k];
                  setSD({ byChat: next });
                },
              },
                h('option', { value: '' }, '不归属'),
                (scopeState?.personas || []).map((x) => h('option', { key: x.id, value: x.id }, x.name))))))
        : null,
      /**
       * 按钮行只放按钮 + 一句**短状态**。
       * 上一版把后端返回的整段 note 塞进同一个 flex 行，结果长文字和
       * 按钮挤成一行、还和卡片顶部那段说明逐字重复（截图里那块黑按钮
       * 右边拖着一长串字就是这么来的）。说明只在顶部出现一次。
       */
      h('div', {
        style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 10, marginBottom: 6 },
      },
        h('button', {
          type: 'button', className: 'roost-btn', disabled: !scopeDraft, onClick: saveScope,
        }, '保存选择'),
        h('span', { className: 'roost-muted', style: { fontSize: 11.5 } },
          !scopeState ? '读取状态…' : (scopeState.enabled ? '当前：已开启' : '当前：已关闭')),
      ),
    ),

    /**
     * 人格记忆继承：紧跟在人格隔离后面，因为它是隔离的**后续动作**——
     * 开了隔离之后，新人格从空白开始，才需要「把旧人格记得的事带过来」。
     */
    h(MemoryInheritBlock, {
      toast,
      personas: scopeState?.personas || [],
      enabled: Boolean(scopeState?.enabled),
    }),

    /**
     * 名字放在最上面：它决定「她是谁」，人格只决定「她怎么说话」。
     * 0.11 起名字全局生效——换人格不会改名。
     * 0.12 起人格可写 `selfName` 声明「我就是这个名字」（角色卡），
     * 写了会盖过这里填的全局名；所以这里的语义是「默认名字」。
     */
    h('div', { className: 'pv-top' },
      /**
       * 名字：一行「标签 + 输入 + 保存」，说明挪到下一行。
       *
       * 原来说明和输入框挤在同一行，窗口一窄输入框被压成一条缝，
       * 而那句话本身是解释语义的，不是操作提示——放行尾只会添乱。
       * 「保存」在没有改动时禁用：避免点了得到一个"已更新"的空动作。
       */
      h('div', { className: 'pv-name-sec' },
        h('div', { className: 'pv-name' },
          h('span', { className: 'pv-k' }, '名字'),
          h('input', {
            className: 'roost-input', value: nameDraft, placeholder: '她的默认名字',
            'aria-label': '她的名字',
            onChange: (e) => { setNameDraft(e.target.value); setNameDirty(true) },
          }),
          h('button', {
            type: 'button', className: 'roost-btn',
            disabled: !nameDirty || !nameDraft.trim(),
            title: nameDirty ? '保存这个名字' : '没有改动',
            onClick: async () => {
              const name = nameDraft.trim()
              if (!name) return toast('名字不能为空')
              const r = await save({ persona: { name } })
              if (r.ok === false) return toast(r.message || '没存上')
              setNameDirty(false)
              toast('名字已更新')
            },
          }, '保存'),
        ),
        h('div', { className: 'pv-hint' },
          '这是账号身份，换人格不会改名；如果人格正文写了 selfName，她会自称那个名字而不是这里这个。'),
      ),

      /**
       * 当前人格：**先回答「本群现在是谁」，再给两个作用域**。
       *
       * 原来两个下拉并排、没有「所以到底是谁」的结论——本群跟随全局时，
       * 用户看到两个框都得自己推一遍。现在顶上是一行结论，
       * 下面两格分别标清「全局默认」和「这个群」，改动前就知道影响面。
       *
       * 2026-11-28：补会话选择器 + 优先级链。原来「这个群」绑架记忆页的
       * 选择，在这页既不能换也不显示是哪个群；真正优先级最高的覆盖/按人
       * 散落在两百行之后，结论行会被打脸。现在开头就说清四层顺序。
       */
      h('div', { className: 'pv-hint', style: { marginBottom: 8 } },
        '生效顺序（后者盖前者）：全局默认 → 会话/群指定 → 按人指定 → 她自己写的 <<persona:>> 覆盖。'
        + '先在下面选会话，再设它的人格。'),
      h('div', { className: 'pv-now' },
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 } },
          h('span', { className: 'pv-k' }, '正在看'),
          h(TargetPicker, {
            options: targetOptions,
            value: chatId,
            onSelect: (id) => onPickChat?.(id),
            placeholder: '搜群名或 chatId，选中后回车确认…',
            ariaLabel: '人格页看哪个会话',
            loading: chats === null && !chatsErr,
            error: chatsErr || '',
            allowManual: true,
            statusHint: targetOfflineHint,
            style: { flex: 1, minWidth: 190 },
          }),
          chatId
            ? h('button', {
                type: 'button', className: 'roost-btn',
                title: '回到最近说话的会话',
                onClick: () => onPickChat?.(''),
              }, '最近')
            : null,
        ),
        h('div', { className: 'pv-now-head' },
          h('span', { className: 'pv-k' }, chatId ? `${curChatName} 现在用` : '现在用'),
          h('span', { className: 'pv-now-name' }, labelOf(curId)),
          override
            ? h(Pill, { tone: 'warn' }, '本会话被覆盖')
            : chatPick
              ? h(Pill, { tone: 'ok' }, '本群指定')
              : h(Pill, null, '跟随全局'),
          override
            ? h('span', { className: 'roost-note', style: { margin: 0 } },
                `实际生效：${override.slice(0, 40)}${override.length > 40 ? '…' : ''}`)
            : chatPick && chatPick !== globalId
              ? h('span', { className: 'roost-note', style: { margin: 0 } }, `全局默认是「${labelOf(globalId)}」`)
              : null,
        ),
        h('div', { className: 'roost-note', style: { margin: '0 0 6px' } },
          '下面两个下拉和人格清单行里的「用这个 / 本群用」改的是同一件事，任选一处即可。'),
        h('div', { className: 'pv-sels' },
          h('div', { className: 'pv-sel' },
            h('div', { className: 'pv-sel-h' },
              h('span', { className: 'pv-sel-k' }, '全局默认'),
              h('span', { className: 'pv-sel-d' }, '没单独指定的群都用这个'),
            ),
            h(Dropdown, {
              className: 'roost-input', value: globalId, 'aria-label': '全局当前人格',
              onChange: async (e) => {
                const id = e.target.value
                const r = await post('/personas/use', { id })
                if (r.ok === false) return toast(r.message || '没换成')
                toast('换好了')
                await reload()
              },
            },
              /** 当前人格被删/进墓碑时，受控 select 会显示空白——补一个占位选项说清楚 */
              (personas?.personas || []).some((p) => p.id === globalId) || !personas
                ? null
                : h('option', { value: globalId }, `（已删除：${globalId}）`),
              (personas?.personas || []).map((p) =>
                h('option', { key: p.id, value: p.id }, p.label || p.name || p.id))),
          ),
          chatId
            ? h('div', { className: 'pv-sel' },
                h('div', { className: 'pv-sel-h' },
                  h('span', { className: 'pv-sel-k' }, scopeName),
                  h('span', { className: 'pv-sel-d' }, `只影响${curChatName || scopeName}，${otherScope}不变`),
                ),
                h(Dropdown, {
                  className: 'roost-input', value: chatPick || '', 'aria-label': `${scopeName}使用的人格`,
                  title: `只对${curChatName || scopeName}生效；在上方「正在看」切换会话`,
                  onChange: async (e) => {
                    const id = e.target.value
                    const r = id
                      ? await post('/personas/use', { id, chatId })
                      : await post('/personas/unuse', { chatId })
                    if (r.ok === false) return toast(r.message || '没改成')
                    toast(id ? `${scopeName}已指定` : `${scopeName}已跟随全局`)
                    await reload()
                  },
                },
                  h('option', { value: '' }, personas ? `跟随全局（${labelOf(globalId)}）` : '跟随全局'),
                  /** 本群指定的那份被删了：受控 select 会显示空白，补一行说清楚（跟上面全局那个同理） */
                  chatPick && personas && !personas.personas.some((p) => p.id === chatPick)
                    ? h('option', { value: chatPick }, `（已删除：${chatPick}）`)
                    : null,
                  (personas?.personas || []).map((p) =>
                    h('option', { key: p.id, value: p.id }, p.label || p.name || p.id)))
              )
            : h('div', { className: 'pv-sel' },
                h('div', { className: 'pv-sel-h' },
                  h('span', { className: 'pv-sel-k' }, scopeName),
                  h('span', { className: 'pv-sel-d' }, '还没有会话，先聊一句'),
                ),
              ),
        ),
        savedTargetRows,
      ),

      override
        ? h('div', { style: { marginTop: 10, display: 'flex', gap: 8, alignItems: 'flex-start', flexWrap: 'wrap', border: '1px solid var(--warn, #d68910)', borderRadius: 8, padding: 9 } },
            h('div', { style: { flex: 1, minWidth: 0 } },
              h('div', { style: { fontSize: 12, fontWeight: 650 } }, '注意：本会话被她自己写的覆盖接管'),
              h('div', { className: 'roost-note', style: { marginTop: 2 } },
                `上面的「${labelOf(curId)}」只是会话/全局设定，结论行已标出实际生效的那段。要清掉就点右侧「恢复默认」。`),
            ),
            h(ConfirmLink, {
              label: '恢复默认', confirmLabel: '确认恢复？',
              onConfirm: async () => {
                const r = await quick('persona.set', '')
                toast(r.message || '回到默认人格')
                reload()
              },
            }),
          )
        : null,

      /** 009（002 ⑤-2）：换人格新开会话开关，默认关（旧行为：沿用当前 DSH 会话） */
      h('div', { className: 'roost-item', style: { marginTop: 10 } },
        h('span', { className: 't' }, '换人格时新开 DSH 会话',
          h('span', { className: 'd' }, ' · ' + (config?.persona?.switchNewSession === true ? '已开启' : '已关闭'))),
        h('div', {
          style: {
            marginLeft: 'auto', display: 'flex', alignItems: 'center',
            gap: 10, flexWrap: 'wrap', justifyContent: 'flex-end',
          },
        },
          h('span', { className: 'd', style: { textAlign: 'right' } },
            '默认关；开启后换人格会清掉该会话的旧对话映射，记忆 / 日记 / 人格文件不受影响。'),
          h(Switch, {
            on: config?.persona?.switchNewSession === true,
            disabled: !config,
            label: '换人格时新开 DSH 会话',
            onToggle: async (next) => {
              const r = await save({ persona: { switchNewSession: next } })
              if (r?.ok === false) return toast(r.message || '没存上')
              toast(next ? '已开启：换人格后新开会话' : '已关闭：换人格沿用当前会话')
            },
          })),
      )
    ),
    sec('人格', null,
      /**
       * 工具条：搜索 + 计数 + 入口。
       *
       * 装了的一律排在前面，仓库里没装的接在后面——同一张表，只是顺序不同。
       * 不再有「我的人格 / 人格仓库」两个页签：同一个名字在两边各出现一次，
       * 一边能切换一边能安装，用户得先判断自己在哪一页才能动手。
       *
       * 「从仓库更新」带角标：有几个可更新就显示几。**不自动更新**——
       * 人格突然变味比"版本旧"难受得多，必须用户自己点。
       */
      h('div', { className: 'pv-bar' },
        h('input', {
          className: 'roost-input', value: pq, placeholder: '搜名字、标签或 id',
          'aria-label': '搜索人格',
          onChange: (e) => setPq(e.target.value),
          onKeyDown: (e) => { if (e.key === 'Escape') setPq('') },
        }),
        h('button', {
          type: 'button', className: 'roost-btn',
          onClick: () => setShowNew((v) => !v),
        }, showNew ? '收起新建' : '新建'),
        h('button', {
          type: 'button', className: 'roost-btn',
          disabled: repoBusy,
          title: repoErr ? `仓库连不上：${repoErr}` : '从 dsh-roost 仓库拉最新人格（不碰你改过的）',
          onClick: runSync,
        }, repoBusy ? '更新中…' : `从仓库更新${pending ? ' ' + pending : ''}`),
        h('button', {
          type: 'button', className: 'roost-btn',
          title: '批量打标签 / 删除 / 撤销，以及重名和超预算扫描',
          onClick: () => setGovOpen((v) => !v),
        }, govOpen ? '收起整理' : '整理'),
      ),
      /**
       * 第二行只说状态：一共几份、仓库里还有几份没装、删过几份。
       *
       * 这些原来挤在工具条里，把搜索框压到 150px 宽——
       * 而搜索才是这一页最常用的控件。
       */
      h('div', { className: 'pv-sub' },
        h('span', { className: 'pv-count' },
          !personas ? '读着…'
            : kw ? `${rows.length} / ${allRows.length} 个`
              : showRepo
                // 展开时要说清 "这几个是仓库的"，否则 342 突然变 349 会让人以为多了
                ? `${rows.length} 个（本地 ${mineAll.length} + 仓库 ${remoteOnly.length}）`
                : `${mineAll.length} 个`
                  + (remoteOnly.length ? ` · 仓库还有 ${remoteOnly.length} 个没装` : '')),
        deletedCount
          ? h('button', {
              type: 'button', className: 'roost-btn',
              title: '你删过、但仓库里还有的；点开才能装回来',
              onClick: () => setShowDeleted((v) => !v),
            }, showDeleted ? '收起已删' : `已删 ${deletedCount}`)
          : null,
      ),
      /**
       * 仓库的三种异常各说一句。
       *
       * 合并成一张清单之后，「仓库拿不到」不再是"另一个页的事"——
       * 它直接决定清单里有没有那批没装的人格，所以必须在这里说明白，
       * 并且说清「本地这些不受影响」，别让人以为整个人格页挂了。
       */
      repoErr
        ? h('div', { className: 'roost-note', style: { color: '#c0392b', marginTop: -3 } },
            `仓库连不上（${repoErr}）——下面只有本地已有的人格，仓库那份暂时看不到。`)
        : null,
      repoGated
        ? h('div', { className: 'roost-note', style: { marginTop: -3 } },
            repo.gate.why + '，先升级 dsh-roost 再看仓库里的人格。')
        : null,
      repo?.stale
        ? h('div', { className: 'roost-note', style: { marginTop: -3 } },
            '用的是缓存的仓库清单，可能不是最新（点「从仓库更新」会强制重拉）。')
        : null,
      /**
       * 新建入口紧贴工具条，不用单开一节。
       *
       * 之前它占一节「编辑人格」，可那一节平时是空的（占位），
       * 真正的编辑动作又发生在点开某一行之后——入口和动作被拆到两处。
       * 现在：工具条「新建」展开输入框；点某行的「编辑」在下方展开正文。
       *
       * **位置紧贴工具条**：这几块原来排在整节末尾（人格列表 + 若干说明之后），
       * 点完按钮要往下翻半天才看到输入框，读起来就是「按了没反应」。
       * 现在按「工具条 → 新建 / 预览 → 人格列表」排，点开就在眼前。
       */
      showNew
        ? h('div', { className: 'pv-new' },
            h('input', {
              className: 'roost-input', placeholder: '新建一个：英文 id（如 lazycat）', value: newId,
              onChange: (e) => setNewId(e.target.value), style: { flex: 1 },
            }),
            h('button', {
              type: 'button', className: 'roost-primary',
              onClick: async () => {
                const id = newId.trim()
                if (!id) return toast('先给个 id')
                const seedText = `---\nname: ${id}\ntags: \n---\n\n（在这里写这个人格怎么说话）\n`
                const r = await post('/personas/save', { id, raw: seedText })
                if (r.ok === false) return toast(r.message || '没建成')
                setNewId('')
                setShowNew(false)
                toast('建好了，接着改正文')
                await reload()
                openPersona(id)
              },
            }, '建'),
            /**
             * 粘贴导入：把别人分享的人格 markdown 直接存成一个新人格。
             *
             * 配合上面的「复制这份」，两个人之间就能传人格了——
             * 不需要远端仓库，也不需要格式转换（本来就是 markdown）。
             */
            h('button', {
              type: 'button', className: 'roost-btn',
              onClick: async () => {
                const id = newId.trim()
                if (!id) return toast('先给个 id，再点粘贴导入')
                let text = ''
                try {
                  text = await navigator.clipboard.readText()
                } catch {
                  return toast('读不到剪贴板，请允许读取或手动粘贴到编辑框')
                }
                if (!text.trim()) return toast('剪贴板是空的')
                const r = await post('/personas/save', { id, raw: text, origin: 'paste' })
                if (r.ok === false) return toast(r.message || '没导入成功')
                setNewId('')
                setShowNew(false)
                toast('导入好了')
                await reload()
                openPersona(id)
              },
              }, '粘贴导入'),
          )            : null,

      /** 预览：装之前先读一遍正文。人格是要读的，光看标签决定不了 */
      preview
        ? h('div', { className: 'pv-preview' },
            h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' } },
              h('div', { style: { fontSize: 12, fontWeight: 650 } }, `预览：${preview.label || preview.name || preview.id}`),
              h('span', { className: 'roost-note', style: { margin: 0 } }, `${preview.chars || 0} 字`),
              h('button', { type: 'button', className: 'roost-btn', onClick: () => setPreview(null) }, '关闭'),
            ),
            (preview.risky || []).length
              ? h('div', { className: 'roost-note', style: { color: '#c0392b', marginTop: 6 } },
                  `⚠ 提到工具或敏感路径 ${preview.risky.length} 处（只是提醒，不拦）：`,
                  h('div', null, preview.risky.slice(0, 5).map((r, i) =>
                    h('div', { key: i }, `第 ${r.line} 行 · ${r.why}：${r.text}`))))
              : null,
            h('pre', {
              style: {
                marginTop: 8, maxHeight: 260, overflow: 'auto', fontSize: 12, lineHeight: 1.7,
                whiteSpace: 'pre-wrap', fontFamily: 'ui-monospace,Menlo,Consolas,monospace',
              },
            }, preview.text || ''),
          )
        : null,

      /**
       * 清单本体。
       *
       * 每行只留两行字（名字 / 元信息）和一排动作：
       *   · 当前行把「用这个」换成「正在用」标签——已生效的动作不该还能点；
       *   · 「用这个」（或「更新」「装上」）是唯一带边框的主操作，
       *     其余动作降到次级色 + 62% 不透明度，指到那一行或键盘聚焦才全额；
       *   · 删除逐行下沉成弱色链路（点两次的确认机制没动）。
       * 视觉上从「四颗同级按钮」变成「一个主操作 + 三个备选」，
       * 一屏几十行也不再像一排按钮墙。可点性没减，只是不再同等抢眼。
       *
       * 装了的一律在前、仓库里没装的在同一个列表的后面（中间一条分组说明），
       * 不再分成「我的人格 / 人格仓库」两页。
       */
      h('div', { className: 'pv-list' },
        rows.map((p, i) => {
          /** 仓库里有、本地没有的（含你删过的）——这类行只有「预览 / 装上」 */
          const isRepo = p.from === 'repo'
          const st = p.repo?.state || ''
          const isCur = !isRepo && p.id === curId
          const isDefault = !isRepo && p.id === 'default'
          const used = usage[p.id]?.useCount ?? usage[p.id] ?? 0
          const localChars = p.repo?.localChars || 0
          /** 第一条「仓库有、本地没有」的行前面插一个分组头：装了的一律在前，这里是分界 */
          const grp = isRepo && rows[i - 1]?.from !== 'repo'
          return [
            grp
              ? h('div', { key: 'grp-' + p.id, className: 'pv-group' },
                  `仓库里还能装的（${rows.filter((r) => r.from === 'repo').length} 个）`)
              : null,
            h('div', {
              key: p.id,
              className: 'pv-row' + (isCur ? ' is-cur' : '')
                + (isRepo ? ' is-repo' : '') + (editId === p.id ? ' is-edit' : ''),
            },
            /**
             * 两行：名字一行（带状态）、字数与标签一行。
             *
             * 之前全挤在一行，右侧还要放三个按钮——窗口一窄，名字就被压没了。
             */
            h('div', { className: 't' },
              h('div', { className: 'pv-nm' },
                p.label || p.name || p.id,
                // 人格自报的名字跟全局名不同时，标出来——否则用户会以为切了人格还是「大肥鱼」
                p.selfName && p.selfName !== p.label
                  ? h('span', { className: 'pv-alias' }, `自称 ${p.selfName}`)
                  : null,
                isRepo
                  ? h(Pill, { tone: st === 'deleted' ? 'warn' : null }, st === 'deleted' ? '已删除' : '未安装')
                  : null,
                /**
                 * 「正在用」和「有更新」可以同时成立：当前这份正好是旧版。
                 * 少写前一个的话，正在用的那一行会看不出自己是当前人格。
                 */
                isCur ? h(Pill, { tone: 'ok' }, '正在用') : null,
                !isRepo && st === 'update' ? h(Pill, { tone: 'warn' }, '有更新') : null,
                !isRepo && st === 'modified' ? h(Pill, { tone: 'warn' }, '你改过') : null,
                /**
                 * 疑似重复：**必须标在列表里**。
                 *
                 * 之前只在「体检」的建议列表里能看到，而主列表照样显示三行同名同字的卡，
                 * 用户根本不知道它们是重复的，更不知道该删哪个。
                 */
                !isRepo && dupOf[p.id] ? h(Pill, { tone: 'warn' }, `疑似重复 ${dupOf[p.id].length} 份`) : null,
              ),
              h('div', { className: 'pv-meta' },
                `${p.chars ?? 0} 字`
                // 有更新时把两个字数并排放，才看得出差多少（只给字数确实不够直观）
                + (!isRepo && st === 'update' && localChars ? `（仓库版 ${p.repo.chars} 字）` : '')
                + ((p.tags || []).length ? ` · ${p.tags.join(' / ')}` : '')
                + (used > 0 ? ` · 用过 ${used} 次` : '')
                // 重复时把 id 露出来：两份卡名字一模一样，不给个区分依据就只能瞎删
                + (dupOf[p.id] ? ` · ${shortId(p.id)}` : '')),
            ),
            h('div', { className: 'pv-acts' },
              isRepo
                ? [
                    h('button', {
                      key: 'pv',
                      type: 'button', className: 'roost-btn',
                      onClick: async () => {
                        const r = await get('/personas/repo/preview?id=' + encodeURIComponent(p.id))
                        if (r.ok === false) return toast(r.message || '预览不了')
                        setPreview(r)
                      },
                    }, '预览'),
                    /**
                     * 装 / 装回来。
                     *
                     * 「装回来」走 restore（服务端会顺手清掉墓碑，否则下次一键更新
                     * 还会把你删过的当成"你删的"跳过）；「装上」走 install。
                     */
                    st === 'deleted'
                      ? h('button', {
                          key: 'in',
                          type: 'button', className: 'roost-btn pv-main',
                          onClick: () => restoreOne(p, true),
                        }, '装回来')
                      : h('button', {
                          key: 'in',
                          type: 'button', className: 'roost-btn pv-main',
                          title: '装上这份（可以随时删掉）',
                          onClick: () => installOne(p),
                        }, '装上'),
                  ]
                : [
                    st === 'update'
                      ? h('button', {
                          key: 'up',
                          type: 'button', className: 'roost-btn pv-main',
                          title: '换成仓库里的新版本（旧内容会备份）',
                          onClick: () => installOne(p),
                        }, '更新')
                      : isCur
                        ? h(Pill, { key: 'cur', tone: 'ok' }, '正在用')
                        : h('button', {
                            key: 'use',
                            type: 'button', className: 'roost-btn pv-main',
                            title: '所有群都换成它（只改全局默认）',
                            onClick: async () => {
                              const r = await save({ persona: { current: p.id } })
                              toast(r.ok === false ? (r.message || '没换成') : '换好了')
                              reload()
                            },
                          }, '用这个'),
                    /** 只给「当前这个群」指定，不动全局 */
                    chatId && !isCur
                      ? h('button', {
                          key: 'chat',
                          type: 'button', className: 'roost-btn',
                          title: '只给这个群用，其他群还是全局那个',
                          onClick: async () => {
                            const r = await post('/personas/use', { id: p.id, chatId })
                            if (r.ok === false) return toast(r.message || '没指定成')
                            toast('本群已指定')
                            await reload()
                          },
                        }, '本群用')
                      : null,
                    h('button', {
                      key: 'edit',
                      type: 'button', className: 'roost-btn',
                      onClick: () => openPersona(p.id),
                    }, editId === p.id ? '编辑中' : '编辑'),
                    isDefault
                      ? null
                      : h('span', { key: 'del', className: 'pv-del' },
                          h(ConfirmLink, {
                            label: '删除', confirmLabel: '确认删除',
                            onConfirm: async () => {
                              const r = await post('/personas/remove', { id: p.id })
                              toast(r.ok === false ? (r.message || '没删掉') : '删了')
                              if (editId === p.id) { setEditId(''); setRaw('') }
                              await reload()
                              // 仓库快照也要重算：删掉的那份会变成 deleted，
                              // 「已删 N」的入口和状态标签都靠它
                              await loadRepo(true)
                            },
                          }),
                        ),
                  ],
            ),
          ),
          ]
        }),
        /**
         * 仓库折叠条。
         *
         * 只在**没有搜索词**时出现：有搜索词的时候 `showRemote` 强制为真
         * （用户明确在找东西，藏起来等于让他搜不到），这条就没意义了。
         */
        !kw && remoteOnly.length
          ? h('div', { style: { padding: '10px 0 2px' } },
              h('button', {
                type: 'button', className: 'roost-btn', style: { width: '100%' },
                title: '仓库里还没装的卡，装上就等于复制到本地',
                onClick: () => setShowRepo((v) => !v),
              }, showRepo
                ? `收起在线仓库（${remoteOnly.length} 个没装）`
                : `▸ 在线仓库还有 ${remoteOnly.length} 个没装`))
          : null,
        /**
         * 三种空态分开说：读着 / 一个都没有 / 搜不到。
         * 原来只有一句「读不到人格列表」——加载中也是这句话，像坏了。
         */
        !personas
          ? h('div', { className: 'pv-empty' }, '正在读取人格列表…')
          : !allRows.length
            ? h('div', { className: 'pv-empty' },
                '还没有人格。上面「新建」可以建一个，或者点「从仓库更新」装一批。')
            : !rows.length
              ? kw
                ? h('div', { className: 'pv-empty' },
                    `没有匹配「${pq.trim()}」的人格`,
                    h('div', { style: { marginTop: 9 } },
                      h('button', {
                        type: 'button', className: 'roost-btn',
                        onClick: () => setPq(''),
                      }, '清空搜索')),
                  )
                /**
                 * 本地一份都没有、但仓库里有 —— **新装用户就是这个状态**。
                 *
                 * 不区分的话会显示「没有匹配「」的人格」：搜索词明明是空的，
                 * 用户会以为页面坏了。这里要直接把话说明白并给个按钮。
                 */
                : h('div', { className: 'pv-empty' },
                    '本地还没有人格。',
                    remoteOnly.length
                      ? h('div', { style: { marginTop: 9 } },
                          h('button', {
                            type: 'button', className: 'roost-primary',
                            onClick: () => setShowRepo(true),
                          }, `看看仓库里的 ${remoteOnly.length} 个`))
                      : null,
                  )
              : null,
      ),

      /** 更新完的高危提醒（不拦，只亮出来让人自己判断） */
      riskNote && riskNote.length
        ? h('div', { style: { marginTop: 10, border: '1px solid #c0392b', borderRadius: 8, padding: 10 } },
            h('div', { style: { fontSize: 12, fontWeight: 650, color: '#c0392b' } },
              `刚更新的内容里有 ${riskNote.length} 处提到工具或敏感路径`),
            h('div', { className: 'roost-note', style: { marginTop: 4 } },
              '人格正文会进系统提示词。这些命中只是提醒——正常人格也可能提到"工具"，自己看一眼判断。'),
            h('div', { className: 'roost-note' },
              riskNote.slice(0, 6).map((r, i) => h('div', { key: i }, `[${r.id}] 第 ${r.line} 行 · ${r.why}：${r.text}`))),
            h('button', { type: 'button', className: 'roost-btn', style: { marginTop: 6 }, onClick: () => setRiskNote(null) }, '知道了'),
          )
        : null,

      /** 覆盖块已上移到「现在用」结论旁：它决定真正生效的人格，不能藏在两百行之后。 */

      /**
       * 说明折叠。
       *
       * 三段解释原来直接铺在清单末尾——200 行之后，等于没写。
       * 收进 <details> 后，要查的人展开就有，不查的人不必被推着滚，
       * 清单本身也不会被这段"文档"衬得像说明书。
       */
      h('details', { className: 'pv-help' },
        h('summary', null, '人格文件放在哪、正文怎么写'),
        h('div', { className: 'roost-note', style: { marginTop: 7 } },
          '人格正文在 personas/*.md，这里改的是文件本身。'
          + (byChatCount ? `另有 ${byChatCount} 个会话单独指定了人格（在上面的「正在用」里会显示成那个）。` : '')
          + ' 模型自己用 <<persona:>> 写的覆盖优先级更高，出现在上面那一行。'),
        /**
         * 四段式说明。
         *
         * 不写这段的话，用户只会往正文里堆散文——
         * 而「开场白」「世界书」这两段是**结构**，堆在散文里不生效。
         */
        h('div', { className: 'roost-note' },
          '正文可以分四段：默认那段是性格；'
          + '「## 开场白」是她主动搭话时习惯的第一句（不会每次照抄）；'
          + '「## 世界书」一行一条，写 `触发词1, 触发词2 | 内容`，只有聊到这些词才注入（省 token）；'
          + '「## 说话示例」写 2~3 轮对话，比任何形容词都准。'),
      ),

      /**
       * 整理面板：批量加标签 / 删除 / 撤销、重名与超预算扫描。
       *
       * 它不属于"市场"，是这张清单的维护工具，所以并进这一页，
       * 而不是再开一个入口让人猜「治理」在哪。
       */
      govOpen ? h(GovPanel, { toast, reload, tick: 0, onAfter: () => loadRepo(true) }) : null,
      /**
       * 2026-11-26：`personaCommand`（聊天里用 /persona 切人格）从权限页搬来。
       * 它是「人格清单的用法」，不是权限——放这张清单末尾，用户看完有哪些人
       * 格顺手就知道能不能在聊天里切。
       */
      h('div', { style: { marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--line-soft)' } },
        h(FeatureGroup, { feat, quick, toast, reload: reloadCaps, busy, ids: ['personaCommand'] }),
      ),
    ),

    /**
     * 按人指定：单人专属人设。
     *
     * 为什么单独一节而不是塞进上面的表：上面那张表改的是「这个群 / 全局」，
     * 这一节改的是「**这个人**」——他走到哪个群、私聊里，用的都是这一套。
     * 粒度从会话换成发送者，是用户明确要的（「想给单人设置专属人设」）。
     */
    sec('按人指定', bySenderCount ? { right: h(Pill, null, `${bySenderCount} 人`) } : null,
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '给某一个人单独指定人格：他走到哪个群、私聊里都用这一套，优先级高于「按会话」和全局。'),
      bySenderCount
        ? h('div', null, Object.entries(bySender).map(([sid, pid]) => h('div', {
            key: sid,
            style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 6, flexWrap: 'wrap' },
          },
          h('code', { className: 'roost-faint', style: { wordBreak: 'break-all' } }, sid),
          h('span', { className: 'roost-faint' }, '→'),
          h('span', null, labelOf(pid)),
          h('button', {
            type: 'button', className: 'roost-btn',
            onClick: () => setBySender(sid, ''),
          }, '移除'),
        )))
        : h('div', { className: 'roost-empty' }, '还没有按人指定的。'),
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 10, flexWrap: 'wrap' } },
        h('input', {
          className: 'roost-input',
          style: { minWidth: 240 },
          placeholder: '发送者 openid（不是群号）',
          value: senderNew,
          onChange: (e) => setSenderNew(e.target.value.trim()),
        }),
        /**
         * 私聊会话的 chatId 就是对方 openid（和 qq_set_reminder 同一个口径），
         * 给个快捷入口免得手抄一长串；仍保留手输，别人的会话也能填。
         */
        chats?.some((c) => c.kind === 'c2c')
          ? h(Dropdown, {
              className: 'roost-input', value: '', 'aria-label': '从私聊会话挑发送者',
              onChange: (e) => { if (e.target.value) setSenderNew(e.target.value) },
            },
              h('option', { value: '' }, '从私聊挑…'),
              chats.filter((c) => c.kind === 'c2c').map((c) =>
                h('option', { key: c.chatId, value: c.chatId },
                  c.title ? `${c.title}（私聊）· ${c.chatId.slice(0, 10)}` : chatNameOf(c))),
            )
          : null,
        h(Dropdown, {
          className: 'roost-input',
          value: senderPick,
          onChange: (e) => setSenderPick(e.target.value),
        },
        h('option', { value: '' }, '选一个人格…'),
        mineAll.map((p) => h('option', { key: p.id, value: p.id }, p.label || p.name || p.id))),
        h('button', {
          type: 'button', className: 'roost-btn',
          disabled: !senderNew || !senderPick,
          onClick: async () => {
            await setBySender(senderNew, senderPick)
            setSenderNew('')
            setSenderPick('')
          },
        }, '指定'),
      ),
      h('div', { className: 'roost-faint', style: { marginTop: 4 } },
        'openid 从会话记录里抄。扩展也可以调 POST /v1/session.configure 带 senderId 设置。'
        + '如果装了插件「rp人设」（persona-scope），别再对同一个人开它——'
        + '它改的是**消息正文**、这里改的是**系统提示**，两段会一起进上下文，容易打架。'),
    ),

    /**
     * 第五层：她自己写的（2026-11-12 从「记忆」页搬来）。
     *
     * 放在这里而不是记忆页：前四节记的都是**关于用户**的事，
     * 这一节回答的是「她自己最近怎么样、错在哪」——属于「她是谁」，
     * 不属于「她记得什么」。搬过来之后，记忆页只剩纯数据。
     *
     * 不显示出来的话，用户没法判断她到底变好了还是在重复同一个错，
     * 也没法在写歪的时候把它清掉。
     */
    sec('她自己', { right: mem?.self?.stats?.notes ? h(Pill, null, `${mem.self.stats.notes} 条`) : null },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '每天巩固时她自己写一条（跨群汇总，不属于任何一个群）。'
        + '只在新会话开头和每 15 轮的深度重注时读一点——每轮都灌会变成表演。'),
      mem?.self?.error
        ? h('div', { className: 'roost-note' }, `读不出来：${mem.self.error}`)
        : (mem?.self?.notes?.length || mem?.self?.chapters?.length)
          ? h('div', null,
            ...(mem.self.notes || []).map((n) =>
              h('div', { key: 'n' + n.day, style: { padding: '6px 0', borderTop: '1px solid var(--line-soft)' } },
                h('div', { className: 'roost-note', style: { marginBottom: 2 } }, n.day),
                h('div', null, n.text),
              ),
            ),
            ...(mem.self.chapters || []).map((c) =>
              h('div', { key: 'c' + c.from, style: { padding: '6px 0', borderTop: '1px solid var(--line-soft)' } },
                h('div', { className: 'roost-note', style: { marginBottom: 2 } },
                  `${c.from} → ${c.to}（压成一段）`),
                h('div', { className: 'roost-muted' }, c.text),
              ),
            ),
          )
          : h('div', { className: 'roost-note' }, '还没写过。她自己说得够多、或者被纠正过的日子才会写一条。'),
    ),

    /**
     * 编辑区：**弹窗**，不是页面上最下面的一节。
     *
     * 原来它渲染在列表之后，靠 `scrollIntoView({block:'nearest'})` 滚过来。
     * 但 `nearest` 只保证"刚好露出一角"：编辑区一高，标题就被顶到屏幕外；
     * 想回去对照上面那行，一滚就离开编辑区。用户的原话是
     * 「点编辑后，那个编辑框在最下面操作有点…」。
     *
     * 收进弹窗之后，列表和编辑不再抢同一根滚动条。
     */
    editId
      ? h('div', { className: 'cap-modal', onClick: closeEdit },
          h('div', {
            className: 'cap-modal-b',
            style: { width: 'min(920px,100%)' },
            onClick: (e) => e.stopPropagation(),
          },
          h('div', { className: 'cap-modal-h' },
            h('span', { className: 't' }, '编辑「' + labelOf(editId) + '」'),
            h('span', { className: 'roost-note', style: { margin: 0 } },
              `${raw.length} 字` + (dirty ? ' · 有未保存改动' : '')),
            h('button', { type: 'button', className: 'roost-btn', onClick: closeEdit }, '关闭'),
          ),
          h('div', { className: 'cap-modal-c' },
            /**
             * 「你改过」的恢复入口放在编辑区，而不是每行挂一颗按钮。
             *
             * 覆盖是不可逆的（有备份也要重找），把它放在**正文旁边**——
             * 你正在看自己改成什么样，才有依据决定要不要换回官方的。
             * 行内留着只会让「你改过」的行挤到五个按钮。
             */
            editRepo && editRepo.state === 'modified'
              ? h('div', { className: 'pv-warn' },
                  h('span', null,
                    `这份你改过（本地 ${raw.length} 字 / 仓库 ${editRepo.chars ?? 0} 字）。`
                    + '恢复官方会覆盖本地正文，旧内容自动备份到 personas/.backup/。'),
                  h(ConfirmLink, {
                    label: '恢复官方', confirmLabel: '确认覆盖？',
                    onConfirm: () => restoreOne({ id: editId, repo: editRepo }, false),
                  }),
                )
              : null,
            /** 5.5：两种编辑方式并列，整份编辑是原来的那个，一个控件没删 */
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 } },
              h('span', { className: 'roost-note', style: { margin: 0 } }, '编辑方式'),
              h('button', {
                type: 'button', className: 'roost-btn',
                style: editMode === 'raw' ? { fontWeight: 650, borderColor: 'var(--accent, #3b82f6)' } : undefined,
                onClick: () => setEditMode('raw'),
              }, '整份编辑'),
              h('button', {
                type: 'button', className: 'roost-btn',
                style: editMode === 'sections' ? { fontWeight: 650, borderColor: 'var(--accent, #3b82f6)' } : undefined,
                onClick: () => {
                  if (dirty) return toast('整份编辑有未保存改动，先保存或放弃')
                  setEditMode('sections')
                },
              }, '分节编辑'),
            ),
            h('textarea', {
              className: 'roost-input',
              style: {
                minHeight: 380, display: editMode === 'raw' ? undefined : 'none',
                fontFamily: 'ui-monospace,Menlo,Consolas,monospace', fontSize: 12, lineHeight: 1.7, resize: 'vertical',
              },
              value: raw,
              spellCheck: false,
              onChange: (e) => { setRaw(e.target.value); setDirty(true) },
            }),
            h('div', { style: { display: editMode === 'raw' ? 'flex' : 'none', gap: 8, marginTop: 8, alignItems: 'center', flexWrap: 'wrap' } },
              h('button', {
                type: 'button', className: 'roost-primary',
                disabled: !dirty,
                title: dirty ? '写回 personas/' + editId + '.md' : '没有改动',
                onClick: async () => {
                  const r = await post('/personas/save', { id: editId, raw })
                  toast(r.ok === false ? (r.message || '没存上') : '存好了')
                  // 改过之后这份就变成「你改过」了，仓库快照得重算，否则提示条不出现
                  if (r.ok !== false) { setDirty(false); await reload(); await loadRepo(true) }
                },
              }, dirty ? '保存（有未保存改动）' : '保存'),
              h('button', {
                type: 'button', className: 'roost-btn',
                onClick: () => { setEditId(''); setRaw(''); setDirty(false) },
              }, '放弃改动'),
              /**
               * 导出 = 把整份 markdown 复制出去。
               *
               * 这就是「人格仓库」的最小形态：人格本来就是一个 .md 文件，
               * 能复制就能分享，别人粘贴进去就能用——不需要先做一个远端服务。
               */
              h('button', {
                type: 'button', className: 'roost-btn',
                onClick: async () => {
                  try {
                    await navigator.clipboard.writeText(raw)
                    toast('已复制，发给别人就能用')
                  } catch {
                    toast('复制不了，手动全选文本框吧')
                  }
                },
              }, '复制这份'),
              h('span', { className: 'roost-note', style: { margin: 0 } },
                '--- 之间是 name/tags；正文可分四段：性格（默认）、## 开场白、## 世界书、## 说话示例。'
                + '不想手写标题就切到「分节编辑」。'),
            ),
            editMode === 'sections'
              ? h(SectionEditor, { id: editId, toast, onSaved: onSectionsSaved })
              : null,
            /**
             * U41 批 A：参考图小节。
             * 缩略图网格 + 每张备注 + 「作为参考图」开关 + 删除 + 上传；
             * 只走面板 `/personas/refs/*`，不改人格正文。
             */
            h('div', { style: { marginTop: 14, borderTop: '1px solid var(--line-soft)', paddingTop: 10 } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                h('div', { className: 'roost-note', style: { margin: 0, fontWeight: 650 } },
                  '参考图（最多 8 张，单张 ≤5MB，PNG/JPG/WebP）'),
                h('label', { className: 'roost-btn', style: { cursor: 'pointer', marginLeft: 'auto' } },
                  refsBusy ? '处理中…' : '上传',
                  h('input', {
                    type: 'file', accept: 'image/png,image/jpeg,image/webp', multiple: true, style: { display: 'none' },
                    onChange: (e) => { uploadRefs(e.target.files); e.target.value = '' },
                  })),
              ),
              h('div', { className: 'roost-note', style: { marginTop: 2, marginBottom: 6 } },
                '上传的图用于「按需查看人设参考图」：只在工具被调用时按需加载，不会每轮塞进上下文。'),
              h('div', { className: 'roost-note', style: { marginTop: 0, marginBottom: 6 } },
                '模型要调 persona_view_reference_images 读图：市场安装的人格默认 tools 为空（tools: []），'
                + '请在人格头 tools 里加上它，或保持 tools: null 才可调。'),
              refsLoading
                ? h('div', { className: 'roost-note' }, '读取中…')
                : refs.length === 0
                  ? h('div', { className: 'roost-note' }, '还没有上传参考图')
                  : h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 8 } },
                      ...refs.map((it) =>
                        h('div', {
                          key: 'ref-' + it.id,
                          style: { border: '1px solid var(--line-soft)', borderRadius: 8, padding: 6, display: 'flex', flexDirection: 'column', gap: 4 },
                        },
                          h('img', {
                            src: API + '/personas/refs/file?id=' + encodeURIComponent(editId) + '&imageId=' + encodeURIComponent(it.id),
                            alt: it.note || '参考图',
                            style: { width: '100%', height: 110, objectFit: 'cover', borderRadius: 6, background: 'var(--line-soft)' },
                          }),
                          h('input', {
                            className: 'roost-input', style: { width: '100%', fontSize: 12 },
                            placeholder: '备注（可不填，≤60 字）', maxLength: 60, value: it.note || '',
                            onChange: (e) => setRefNote(it.id, e.target.value),
                            onBlur: (e) => saveRef(it.id, { note: e.target.value }),
                          }),
                          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 } },
                            h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, flex: 1 } },
                              h('input', {
                                type: 'checkbox', checked: it.reference !== false,
                                onChange: (e) => saveRef(it.id, { reference: Boolean(e.target.checked) }),
                              }), '作为参考图'),
                            h('button', {
                              type: 'button', className: 'roost-btn', disabled: refsBusy,
                              onClick: () => deleteRef(it.id),
                            }, '删除'),
                          ),
                          h('div', { className: 'roost-note', style: { margin: 0, fontSize: 11 } },
                            `${Math.max(1, Math.round((it.bytes || 0) / 1024))} KB`),
                        ))),
            ),
            /**
             * U40 批 B：已教规则（补全）只读小节。
             * 只读列表 + 单条「删掉」+「撤销最近一次」；204 增补全视角切换与
             * 整份替换 / 清空的二次确认（确认前零请求）。
             */
            h('div', { style: { marginTop: 14, borderTop: '1px solid var(--line-soft)', paddingTop: 10 } },
              h('div', { className: 'roost-note', style: { margin: 0, fontWeight: 650 } },
                supplementScopeTitle(supScope)),
              supScopeView.showSwitch
                ? h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 4, flexWrap: 'wrap' } },
                    h('button', {
                      type: 'button', className: 'roost-btn',
                      'aria-pressed': supScope === 'persona',
                      disabled: supBusy,
                      onClick: () => switchSupScope('persona'),
                    }, '当前人格'),
                    h('button', {
                      type: 'button', className: 'roost-btn',
                      'aria-pressed': supScope === 'group',
                      disabled: supBusy || !supScopeView.groupEnabled,
                      title: supScopeView.groupEnabled ? '只看这个群的补全' : supScopeView.groupReason,
                      onClick: () => switchSupScope('group'),
                    }, '本群'),
                    !supScopeView.groupEnabled
                      ? h('span', { className: 'roost-faint' }, supScopeView.groupReason)
                      : supScope === 'group'
                        ? h('span', { className: 'roost-faint' }, `只影响 ${curChatName || chatId}`)
                        : null)
                : null,
              h('div', { className: 'roost-note', style: { marginTop: 2, marginBottom: 6 } },
                supScope === 'group'
                  ? `本群的补全：只在这个群生效的长期约定（不改人格正文）。当前看的是「${curChatName || chatId}」。`
                  : '通过对话「现场教学」写入的长期约定（不改人格正文）。只能查看、单条删掉、撤销最近一次，或整份替换 / 清空（需二次确认）。'),
              sup.loading
                ? h('div', { className: 'roost-note' }, '读取中…')
                : supLines.length === 0
                  ? h('div', { className: 'roost-note' }, supScope === 'group' ? '本群还没有教过规则' : '还没有教过规则')
                  : h('div', null,
                      ...supLines.map((line, i) =>
                        h('div', {
                          key: 'sup-' + i + '-' + line,
                          style: { display: 'flex', gap: 8, alignItems: 'center', padding: '4px 0', borderTop: '1px solid var(--line-soft)' },
                        },
                          h('span', { style: { flex: 1, fontSize: 12.5 } }, line),
                          h('button', {
                            type: 'button', className: 'roost-btn', disabled: supBusy,
                            onClick: () => removeSupplementLine(line),
                          }, '删掉'),
                        ))),
              h('div', { style: { marginTop: 8 } },
                h('button', {
                  type: 'button', className: 'roost-btn', disabled: supBusy,
                  onClick: undoSupplement,
                }, '撤销最近一次')),
              /**
               * 204（G1-27 U40 残余）：整份替换 / 清空的入口与自绘内联确认条。
               * 只读写当前视角（当前人格或本群）的补全，不碰人格正文，也不碰另一视角；
               * 点击入口只亮确认条（零请求），点取消零请求，点确认才发一次 POST；
               * 上面的列表保持只读，整份覆盖是独立动作，因此不会误改单条规则。
               */
              h('div', { style: { marginTop: 8, paddingTop: 8, borderTop: '1px dashed var(--line-soft)' } },
                h('div', { className: 'roost-note', style: { margin: 0, fontWeight: 650 } },
                  supScope === 'group' ? '整份替换 / 清空本群补全' : '整份替换 / 清空当前人格补全'),
                h('textarea', {
                  className: 'roost-input', style: { width: '100%', marginTop: 6, minHeight: 54 },
                  placeholder: '整份替换内容（每行一条）；点「替换」后还要再确认一次',
                  value: supReplaceText,
                  onChange: (e) => { setSupReplaceText(e.target.value); setSupConfirm(null) },
                }),
                h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 6, flexWrap: 'wrap' } },
                  h('button', {
                    type: 'button', className: 'roost-btn',
                    disabled: supBusy || !supReplaceText.trim(),
                    onClick: () => askSupplement('replace'),
                  }, '替换'),
                  h('button', {
                    type: 'button', className: 'roost-btn danger',
                    disabled: supBusy || supLines.length === 0,
                    onClick: () => askSupplement('clear'),
                  }, '清空')),
                supConfirm
                  ? h('div', {
                      className: 'roost-note',
                      style: { marginTop: 6, padding: '6px 8px', border: '1px solid var(--warn)', borderRadius: 6 },
                    },
                      h('div', null, supplementConfirmText({
                        kind: supConfirm.kind, scope: supConfirm.scope,
                        chatId: supConfirm.chatId, count: supScope === supConfirm.scope ? supLines.length : 0,
                      })),
                      h('div', { style: { display: 'flex', gap: 6, marginTop: 6 } },
                        h('button', {
                          type: 'button', className: 'roost-btn danger', disabled: supBusy,
                          onClick: confirmSupplement,
                        }, supConfirm.kind === 'clear' ? '确认清空' : '确认替换'),
                        h('button', {
                          type: 'button', className: 'roost-btn', disabled: supBusy,
                          onClick: cancelSupplement,
                        }, '取消')))
                  : null),
            ),
            /**
             * U43 批 A：人格稳定度只读小节（非编号 Sec，不参与页签编号）。
             */
            h(Sec, { title: '人格稳定度' },
              h('div', { className: 'roost-note', style: { marginBottom: 6 } },
                '只读观测：按锚点与当前正文 / 补全 / 档案的差异算 0~100 稳定度，不注入提示词。'),
              stabLoading && !stab
                ? h('div', { className: 'roost-note' }, '读取中…')
                : stab?.disabled
                  ? h('div', { className: 'roost-note' }, '人格稳定度未开启')
                  : stab?.error
                    ? h('div', { className: 'roost-note' }, `读不到稳定度：${stab.error}`)
                    : !stab || stab.score === null || stab.score === undefined
                      ? h('div', null,
                          h('div', { className: 'roost-note', style: { marginBottom: 6 } }, '尚未建立锚点'),
                          h(ConfirmLink, {
                            label: '以当前为锚点', confirmLabel: '确认设为锚点', danger: false, disabled: stabBusy,
                            onConfirm: setStabilityAnchor,
                          }),
                        )
                      : h('div', null,
                          h('div', { style: { fontWeight: 650, marginBottom: 4 } },
                            `稳定度 ${stab.score} / 100 · ${STAB_BAND[stab.band] || stab.band || '—'}`),
                          h('div', { className: 'roost-note', style: { marginBottom: 4 } },
                            `正文漂移 ${fmtDrift(stab.components?.body?.drift)} · `
                            + `补全漂移 ${fmtDrift(stab.components?.supplement?.drift)} · `
                            + `档案漂移 ${fmtDrift(stab.components?.profiles?.drift)}`
                            + (typeof stab.groupD_sup === 'number' ? ` · 本群补全漂移 ${fmtDrift(stab.groupD_sup)}` : '')),
                          h('div', { className: 'roost-note', style: { marginBottom: 4 } },
                            `锚点：正文 ${fmtTime(stab.anchor?.bodyAt)} / 补全 ${fmtTime(stab.anchor?.supplementAt)} / 档案 ${fmtTime(stab.anchor?.profilesAt)}`
                            + ` · 来源 ${STAB_SRC[stab.anchor?.source] || stab.anchor?.source || '—'}`),
                          h('div', { className: 'roost-note', style: { marginBottom: 6 } },
                            `近 7 天事件 ${Number(stab.events?.last7d) || 0} · 限幅 ${Number(stab.events?.clamped7d) || 0}`
                            + (Number(stab.events?.latestAt) > 0 ? ` · 最近 ${fmtTime(stab.events.latestAt)}` : '')),
                          stab.note ? h('div', { className: 'roost-note', style: { marginBottom: 6 } }, stab.note) : null,
                          h(ConfirmLink, {
                            label: '以当前为锚点', confirmLabel: '确认设为锚点', danger: false, disabled: stabBusy,
                            onConfirm: setStabilityAnchor,
                          }),
                        ),
            ),
          ),
        ),
      )
      : null,


  )
}

export { HerTab }
