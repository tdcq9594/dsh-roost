import { h, useCallback, useEffect, useState } from './runtime.mjs'
import { get, post } from './requests.mjs'
import { Dropdown, Sec } from './controls.mjs'
import { ago } from './format.mjs'
import { ConfirmLink } from './summary-ui.mjs'

/**
 * 群管页（2026-12-03 重排为七块）
 *
 * 改动的原因很具体：以前禁言、踢人都要手填 32 位 openid，而 openid 只有在
 * 消息事件里才看得到——功能是通的，路是断的。现在**成员从列表里点选**，
 * textarea 保留作手填补充；名单优先取官方接口，没开内邀就退回账本里
 * 说过话的人，并且**必须标出来**，否则会被当成全群名单。
 *
 * 七块的顺序按「先看后动」排：状态 → 成员 → 禁言 → 最近消息 → 踢人 → 审批 → 记录。
 * 「最近消息」单列一块，是因为撤回要选中**某一条消息**，按人摆按钮摆不进去；
 * 消息 ID 只有账本里有，所以这块直接读账本，老库缺列时如实说「撤回不了」。
 */
function GroupAdminTab({ chats, toast }) {
  const groups = (chats || []).filter((c) => c.kind === 'group')
  const [gid, setGid] = useState('')
  const [info, setInfo] = useState(null)
  const [busy, setBusy] = useState(false)
  const [targets, setTargets] = useState('')
  const [sel, setSel] = useState([])
  const [seconds, setSeconds] = useState(600)
  const [customMin, setCustomMin] = useState('')
  const [black, setBlack] = useState(false)
  const [query, setQuery] = useState('')
  const [reqs, setReqs] = useState(null)
  const [mem, setMem] = useState(null)
  const [muteSt, setMuteSt] = useState(null)
  const [stg, setStg] = useState(null)
  const [rc, setRc] = useState(null)
  const [auditRows, setAuditRows] = useState(null)
  const [note, setNote] = useState('')

  const pick = gid || groups[0]?.chatId || ''
  const manual = targets.split(/[\s,，、;]+/).map((s) => s.trim()).filter(Boolean)
  const who = Array.from(new Set([...(Array.isArray(sel) ? sel : []), ...manual]))
  /** 「自定义」时按分钟算；非法输入回落到 10 分钟，别默默变成解禁 */
  const effSeconds = seconds === 'custom'
    ? Math.max(1, Math.floor(Number(customMin) || 0)) * 60
    : Number(seconds) || 0

  const enc = (v) => encodeURIComponent(v)

  const load = useCallback(async (id) => {
    if (!id) {
      setInfo(null); setReqs(null); setMem(null); setMuteSt(null); setStg(null); setRc(null); setAuditRows(null)
      return
    }
    setBusy(true)
    try {
      const r = await get('/group/info?groupId=' + enc(id))
      setInfo(r)
      /** 只读的几块不看 canManage：状态与成员就算管不了也该能看见 */
      setMem(await get('/group/members?groupId=' + enc(id)))
      setMuteSt(await get('/group/mute_status?groupId=' + enc(id)))
      setRc(await get('/group/recent?groupId=' + enc(id) + '&limit=20'))
      setAuditRows(await get('/group/audit?groupId=' + enc(id) + '&limit=50'))
      if (r && r.ok && r.canManage) {
        const j = await post('/group/join', { groupId: id, action: 'list' })
        setReqs(j && j.ok ? (j.requests || []) : [])
        setStg(await get('/group/strategies?groupId=' + enc(id)))
      } else {
        setReqs(null)
        setStg(null)
      }
    } catch (e) {
      setNote('读不到群状态：' + (e.message || e))
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => { load(pick) }, [pick, load])
  /** 换群要把上一群的勾选清掉，否则会把 A 群的人名带到 B 群去执行 */
  useEffect(() => { setSel([]); setTargets(''); setQuery(''); setNote('') }, [pick])

  const act = async (path, body, okText) => {
    setBusy(true)
    setNote('')
    try {
      const r = await post(path, body)
      const msg = r && r.ok ? okText : (r?.message || '没成功')
      setNote(msg)
      toast?.(msg)
      await load(pick)
    } catch (e) {
      setNote('失败：' + (e.message || e))
    } finally {
      setBusy(false)
    }
  }

  if (!groups.length) {
    return h(Sec, { n: '01', title: '群' },
      h('div', { className: 'roost-empty' }, '还没有群会话。让它在群里说一句话，这里就会出现那个群。'),
      h('div', { className: 'roost-note' },
        '官方没有「群列表」接口，群只能从消息事件里发现 —— 所以这里列的是它待过、说过话的群。'),
    )
  }

  const roleText = { owner: '群主', admin: '管理员', member: '普通成员' }
  const picker = h(Dropdown, {
    value: pick,
    onChange: (e) => setGid(e.target.value),
    className: 'roost-btn',
    style: { minWidth: 200 },
  }, groups.map((g) => h('option', { key: g.chatId, value: g.chatId }, g.title || g.chatId.slice(0, 10))))

  const toggleSel = (openid) => {
    setSel((prev) => {
      const list = Array.isArray(prev) ? prev : []
      return list.includes(openid) ? list.filter((x) => x !== openid) : list.concat(openid)
    })
  }

  const memberRows = (mem && mem.ok && Array.isArray(mem.members)) ? mem.members : []
  const q = query.trim().toLowerCase()
  const shownMembers = q
    ? memberRows.filter((m) => String(m.name || '').toLowerCase().includes(q))
    : memberRows

  const mode = muteSt && muteSt.ok ? (muteSt.globalRule?.mode || 'none') : ''
  const muted = (muteSt && muteSt.ok && Array.isArray(muteSt.members)) ? muteSt.members : []
  const strategies = (stg && stg.ok && Array.isArray(stg.strategies)) ? stg.strategies : []

  const targetLine = h('div', { className: 'roost-note' },
    who.length
      ? `这次的目标：${who.length} 人（列表选中 ${Array.isArray(sel) ? sel.length : 0} + 手填 ${manual.length}）`
      : '还没选目标：从下面「成员」里点，或在第 03 块手填 openid。')

  return h('div', null,
    h(Sec, {
      n: '01', title: '这个群现在什么状态',
      right: h('button', { type: 'button', className: 'roost-btn', onClick: () => load(pick), disabled: busy }, '刷新'),
    },
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8 } },
        picker,
        h('span', { className: 'd' }, busy ? '读着…' : ''),
      ),
      !info
        ? h('div', { className: 'roost-empty' }, busy ? '读着…' : '选一个群看看')
        : !info.ok
          ? h('div', { className: 'roost-empty' }, info.message || '读不到（外接协议没连上？）')
          : h('div', null,
              h('div', { style: { display: 'flex', gap: 14, flexWrap: 'wrap' } },
                h('span', null, '群名 ', h('b', null, info.name || '（没读到）')),
                h('span', null, '我的角色 ', h('b', null, roleText[info.role] || info.role || '未知')),
                h('span', null, '能不能管 ', h('b', null, info.canManage ? '能' : '不能')),
                h('span', null, '群管内邀 ', h('b', null, info.invited ? '已开' : '没开')),
              ),
              /** 三个徽标：一眼看出「为什么没人说话」和「为什么成员列表是残的」 */
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 } },
                mode === 'always' ? h('span', { className: 'roost-chip' }, '全员禁言中') : null,
                mode === 'schedule' ? h('span', { className: 'roost-chip' }, '定时禁言生效中') : null,
                !info.invited ? h('span', { className: 'roost-chip' }, '内邀未开：成员 / 黑名单 / 踢人不可用') : null,
              ),
              !info.canManage && info.manageReason
                ? h('div', { className: 'roost-note' }, '管不了的原因：' + info.manageReason)
                : null,
              info.used
                ? h('div', { className: 'roost-note' },
                    `今天已用：禁言 ${info.used.mute} 次、踢人 ${info.used.kick} 次、审批 ${info.used.join} 次`
                    + `、全员禁言 ${info.used.banAll ?? 0} 次、撤回 ${info.used.retract ?? 0} 次`)
                : null,
            ),
      note ? h('div', { className: 'roost-note' }, note) : null,
    ),

    h(Sec, {
      n: '02', title: '成员',
      right: h('input', {
        value: query,
        onChange: (e) => setQuery(e.target.value),
        placeholder: '按昵称筛',
        className: 'roost-input',
        style: { width: 140 },
      }),
    },
      !mem
        ? h('div', { className: 'roost-empty' }, '读着…')
        : !mem.ok
          ? h('div', { className: 'roost-empty' }, mem.message || '读不到成员名单')
          : h('div', null,
              mem.from === 'ledger'
                ? h('div', { className: 'roost-note' },
                    '这是账本里最近说过话的人，不是全部成员：官方成员列表要「群管内邀」白名单。')
                : null,
              !shownMembers.length
                ? h('div', { className: 'roost-empty' }, q ? '没有匹配的人。' : '这个群还没有可用的成员记录。')
                : h('div', { className: 'roost-list roost-scroll' },
                    shownMembers.map((m, i) => {
                      const on = (Array.isArray(sel) ? sel : []).includes(m.openid)
                      return h('div', {
                        key: m.openid || i,
                        className: 'roost-item',
                        style: on ? { background: 'var(--sel-bg, rgba(0,0,0,.04))' } : null,
                      },
                        h('span', { className: 't' }, m.name || '（无昵称）',
                          h('span', { className: 'd' }, ' · ' + String(m.openid || '').slice(0, 10) + '…'
                            + (m.lastAt ? ' · 上次发言 ' + ago(m.lastAt) : ''))),
                        h('span', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                          h('button', {
                            type: 'button',
                            className: 'roost-btn' + (on ? ' armed' : ''),
                            onClick: () => toggleSel(m.openid),
                          }, on ? '已选' : '选中'),
                          h('button', {
                            type: 'button',
                            className: 'roost-btn',
                            disabled: busy,
                            onClick: () => act('/group/mute', {
                              groupId: pick, targets: [m.openid], seconds: 600, confirm: true,
                            }, `已禁言 ${m.name || '该成员'} 10 分钟`),
                          }, '禁言 10 分钟'),
                          h(ConfirmLink, {
                            label: '踢出',
                            confirmLabel: '确认踢出',
                            disabled: busy || !info || !info.invited,
                            onConfirm: () => act('/group/kick', {
                              groupId: pick, targets: [m.openid], addToBlacklist: false, confirm: true,
                            }, `已踢出 ${m.name || '该成员'}`),
                          }),
                          h('button', {
                            type: 'button',
                            className: 'roost-btn',
                            disabled: busy || !info || !info.invited,
                            onClick: () => act('/group/blacklist', {
                              groupId: pick, action: 'add', targets: [m.openid],
                            }, `已把 ${m.name || '该成员'} 加入黑名单`),
                          }, '拉黑'),
                        ),
                      )
                    }),
                  ),
              h('div', { className: 'roost-note' },
                '「拉黑」要求对方已经不在群里；还在群里的话先踢再拉黑（踢人时可以勾「同时拉黑」）。'),
            ),
    ),

    h(Sec, { n: '03', title: '禁言 / 解禁' },
      /** 在禁名单：来自官方状态接口，不必本地存一份，昵称与到期时间都是现成的 */
      muted.length
        ? h('div', { className: 'roost-list roost-scroll', style: { marginBottom: 10 } },
            muted.map((m, i) => h('div', { key: m.memberOpenid || i, className: 'roost-item' },
              h('span', { className: 't' }, m.username || '（无昵称）',
                h('span', { className: 'd' },
                  ' · ' + (m.expireAt ? '到 ' + new Date(m.expireAt).toLocaleString() : '到期时间未知'))),
              h(ConfirmLink, {
                label: '解禁', confirmLabel: '确认解禁',
                disabled: busy,
                onConfirm: () => act('/group/mute', {
                  groupId: pick, targets: [m.memberOpenid], seconds: 0, confirm: true,
                }, `已解禁 ${m.username || '该成员'}`),
              }),
            )),
          )
        : h('div', { className: 'roost-note' },
            muteSt && muteSt.ok ? '现在没有人在禁言名单里。' : '读不到禁言名单（框架版本较旧或接口未返回）。'),
      targetLine,
      h('textarea', {
        value: targets,
        onChange: (e) => setTargets(e.target.value),
        rows: 2,
        placeholder: '也可以手填 openid，一行一个',
        className: 'roost-input',
        style: { width: '100%', marginTop: 6, marginBottom: 8 },
      }),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
        h(Dropdown, {
          value: String(seconds),
          onChange: (e) => setSeconds(e.target.value === 'custom' ? 'custom' : Number(e.target.value)),
          className: 'roost-btn',
        },
          [['60', '1 分钟'], ['600', '10 分钟'], ['3600', '1 小时'], ['86400', '1 天'],
            ['259200', '3 天'], ['604800', '7 天'], ['2592000', '30 天'],
            ['custom', '自定义分钟'], ['0', '解禁']]
            .map(([v, t]) => h('option', { key: v, value: v }, t))),
        seconds === 'custom'
          ? h('input', {
              value: customMin,
              onChange: (e) => setCustomMin(e.target.value),
              placeholder: '分钟',
              className: 'roost-input',
              style: { width: 80 },
            })
          : null,
        h(ConfirmLink, {
          label: effSeconds ? '禁言' : '解禁',
          confirmLabel: '确认执行',
          disabled: busy,
          onConfirm: () => act('/group/mute', {
            groupId: pick, targets: who, seconds: effSeconds, confirm: true,
          }, effSeconds ? '已禁言' : '已解禁'),
        }),
        h('span', { className: 'd' },
          effSeconds ? `时长 ${effSeconds} 秒` : '解禁'),
      ),

      /** 全员禁言：读得准、写不一定生效，所以三种结果分开说 */
      h('div', { style: { marginTop: 14, paddingTop: 10, borderTop: '1px dashed var(--line, rgba(0,0,0,.12))' } },
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
          h('b', null, '全员禁言'),
          h('span', { className: 'd' },
            !muteSt || !muteSt.ok
              ? '读不到当前状态'
              : muteSt.supported === false
                ? '接口没返回规则，只能看到在禁名单'
                : mode === 'always' ? '现在是「全员禁言中」'
                  : mode === 'schedule' ? '现在是「按定时规则禁言」' : '现在是「未开启」'),
        ),
        mode === 'schedule'
          ? h('div', { className: 'roost-note' },
              '定时规则只读：'
              + ((muteSt.globalRule?.scheduleRules || []).length + (muteSt.globalRule?.recurringRules || []).length)
              + ' 条。写入定时规则这版不做，请到 QQ 群设置里改。')
          : null,
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 } },
          h(ConfirmLink, {
            label: '开启全员禁言',
            confirmLabel: '确认让全群不能发言',
            disabled: busy || mode === 'always',
            vivid: true,
            onConfirm: () => act('/group/ban_all', { groupId: pick, mode: 'always', confirm: true }, '已开启全员禁言'),
          }),
          h('ConfirmLink', {
            label: '关闭全员禁言',
            confirmLabel: '确认关闭',
            danger: false,
            disabled: busy || mode === 'none',
            onConfirm: () => act('/group/ban_all', { groupId: pick, mode: 'none', confirm: true }, '已关闭全员禁言'),
          }),
        ),
        h('div', { className: 'roost-note' },
          '开启需要机器人是群管理员。官方未开放这条写入时，会如实回报「请求没生效」，那就只能去 QQ 群设置里操作。'),
      ),
    ),

    h(Sec, { n: '04', title: '最近消息（撤回）', right: h('button', { type: 'button', className: 'roost-btn', onClick: () => load(pick) }, '刷新') },
      /** 撤回要有官方消息 ID，而 ID 只有账本里有——所以这一块读账本，不另存一份 */
      rc === null
        ? h('div', { className: 'roost-empty' }, '读着…')
        : !rc.ok
          ? h('div', { className: 'roost-empty' }, rc.message || '读不到最近消息')
          : !(rc.items || []).length
            ? h('div', { className: 'roost-empty' }, '账本里还没有这个群的消息。')
            : h('div', null,
                !rc.withMsgId
                  ? h('div', { className: 'roost-note' }, '账本没记消息 ID（老库），这一块只能看不能撤。')
                  : null,
                h('div', { className: 'roost-list roost-scroll' },
                  rc.items.map((m, i) => h('div', { key: m.seq || i, className: 'roost-item' },
                    h('span', { className: 't' }, (m.self ? '它自己' : m.who || '（未知）') + '：'
                      + String(m.text || '').slice(0, 60),
                    h('span', { className: 'd' }, ' · ' + (m.time || ''))),
                    m.self
                      ? h('span', { className: 'd' }, '自己发的')
                      : !m.msgId
                        ? h('span', { className: 'd' }, '撤回不了（账本没记消息 ID）')
                        : h(ConfirmLink, {
                          label: '撤回',
                          confirmLabel: '确认撤回',
                          disabled: busy,
                          onConfirm: () => act('/group/retract', {
                            groupId: pick, msgId: m.msgId, confirm: true,
                          }, '已撤回'),
                        }),
                  )),
                ),
                h('div', { className: 'roost-note' },
                  '官方只允许撤「普通成员 2 分钟内」的消息；超时或对方是管理员会直接报错误码。'),
              ),
    ),

    h(Sec, { n: '05', title: '踢人' },
      !info || !info.invited
        ? h('div', null,
            h('div', { className: 'roost-empty' }, '踢人需要「群管内邀」白名单，现在没开。'),
            h('div', { className: 'roost-note' },
              '去 QQ 开放平台为这个机器人申请「群管内邀」权限，通过后回来点「刷新」。禁言不需要这个。'),
          )
        : h('div', null,
            h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', marginBottom: 8 } },
              h('input', { type: 'checkbox', checked: black, onChange: (e) => setBlack(e.target.checked) }),
              h('span', null, '踢出去的同时拉黑（以后不能再进）'),
            ),
            h(ConfirmLink, {
              label: '踢出',
              confirmLabel: '确认踢出',
              disabled: busy,
              onConfirm: () => act('/group/kick', {
                groupId: pick, targets: who, addToBlacklist: black, confirm: true,
              }, '已踢出'),
            }),
            targetLine,
          ),
    ),

    h(Sec, { n: '06', title: '入群申请', right: h('button', { type: 'button', className: 'roost-btn', onClick: () => load(pick) }, '刷新') },
      reqs === null
        ? h('div', { className: 'roost-empty' }, info && info.canManage ? '读着…' : '机器人不是管理员时没有审批入口')
        : !reqs.length
          ? h('div', { className: 'roost-empty' }, '现在没有待处理的申请。')
          : h('div', { className: 'roost-list roost-scroll' },
              reqs.map((r, i) => {
                const who2 = r.member_openid || r.openid || ''
                const rid = r.join_request_id || r.joinRequestId || ''
                return h('div', { key: rid || who2 || i, className: 'roost-item' },
                  h('span', { className: 't' }, r.nick || r.nickname || who2.slice(0, 12) || '（没拿到昵称）',
                    h('span', { className: 'd' }, r.apply_at || r.at ? ' · ' + ago(r.apply_at || r.at) : '')),
                  h('span', { className: 'd' }, r.apply_text || r.applyText || ''),
                  h('span', { style: { display: 'flex', gap: 6 } },
                    h(ConfirmLink, {
                      label: '通过', confirmLabel: '确认通过',
                      onConfirm: () => act('/group/join', { groupId: pick, action: 'approve', memberOpenid: who2, joinRequestId: rid, confirm: true }, '已通过'),
                    }),
                    h(ConfirmLink, {
                      label: '拒绝', confirmLabel: '确认拒绝',
                      onConfirm: () => act('/group/join', { groupId: pick, action: 'decline', memberOpenid: who2, joinRequestId: rid, confirm: true }, '已拒绝'),
                    }),
                  ),
                )
              }),
            ),

      /** 自动审批策略：官方接口是全机器人维度，这里只显示关联本群的 */
      h('div', { style: { marginTop: 14, paddingTop: 10, borderTop: '1px dashed var(--line, rgba(0,0,0,.12))' } },
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 6 } },
          h('b', null, '自动审批策略'),
          stg && stg.ok
            ? h('span', { className: 'd' }, `关联本群 ${strategies.length} 条 / 全部 ${stg.total ?? 0} 条`)
            : null,
          h(ConfirmLink, {
            label: '为这个群建一条',
            confirmLabel: '确认创建',
            danger: false,
            disabled: busy,
            onConfirm: () => act('/group/strategy', {
              action: 'create', groupId: pick, patch: { groupOpenids: [pick], remark: '面板创建' }, confirm: true,
            }, '已创建策略'),
          }),
        ),
        !stg
          ? h('div', { className: 'roost-note' }, '机器人不是管理员时读不到策略。')
          : !stg.ok
            ? h('div', { className: 'roost-note' },
                stg.reason === 'need_framework'
                  ? '框架版本较旧，缺这条出口；升级框架后可用。'
                  : (stg.message || '读不到策略'))
            : !strategies.length
              ? h('div', { className: 'roost-empty' }, '还没有关联这个群的策略。')
              : h('div', { className: 'roost-list roost-scroll' },
                  strategies.map((s) => h('div', { key: s.strategyId, className: 'roost-item' },
                    h('span', { className: 't' }, (s.remark || '（无备注）'),
                      h('span', { className: 'd' },
                        ` · ${s.isEnable === 'on' ? '启用中' : '已停用'}`
                        + (s.expireAt ? ' · 到 ' + String(s.expireAt).slice(0, 10) : '')
                        + (s.whitelistCount ? ` · 白名单 ${s.whitelistCount} 人` : ''))),
                    h('span', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                      h(ConfirmLink, {
                        label: s.isEnable === 'on' ? '停用' : '启用',
                        confirmLabel: '确认改动',
                        danger: s.isEnable === 'on',
                        disabled: busy,
                          onConfirm: () => act('/group/strategy', {
                            action: 'update', groupId: pick, confirm: true,
                            strategyId: s.strategyId, patch: { isEnable: s.isEnable === 'on' ? 'off' : 'on' },
                          }, s.isEnable === 'on' ? '已停用' : '已启用'),
                      }),
                      h(ConfirmLink, {
                        label: '执行',
                        confirmLabel: '确认执行（约 10 分钟）',
                        danger: false,
                        disabled: busy,
                          onConfirm: () => act('/group/strategy', {
                            action: 'execute', groupId: pick, confirm: true,
                            strategyId: s.strategyId, patch: {},
                          }, '已发起执行，官方约 10 分钟完成'),
                      }),
                      h(ConfirmLink, {
                        label: '删除',
                        confirmLabel: '确认删除',
                        disabled: busy,
                          onConfirm: () => act('/group/strategy', {
                            action: 'delete', groupId: pick, confirm: true,
                            strategyId: s.strategyId, patch: {},
                          }, '已删除策略'),
                      }),
                    ),
                  )),
                ),
        h('div', { className: 'roost-note' },
          '策略需要机器人是该群管理员才会实际生效；白名单填的是 QQ 号，不是 openid。'),
      ),
    ),

    h(Sec, { n: '07', title: '操作记录', right: h('button', { type: 'button', className: 'roost-btn', onClick: () => load(pick) }, '刷新') },
      !auditRows
        ? h('div', { className: 'roost-empty' }, '读着…')
        : !auditRows.ok
          ? h('div', { className: 'roost-empty' }, auditRows.message || '读不到操作记录')
          : !(auditRows.rows || []).length
            ? h('div', { className: 'roost-empty' }, '这个群还没有群管操作记录。')
            : h('div', { className: 'roost-list roost-scroll' },
                (auditRows.rows || []).map((r, i) => h('div', { key: (r.at || 0) + ':' + i, className: 'roost-item' },
                  h('span', { className: 't' }, r.op || '（未知动作）',
                    h('span', { className: 'd' }, ' · ' + ago(r.at))),
                  h('span', { className: 'd' }, r.note || ''),
                )),
              ),
      h('div', { className: 'roost-note' },
        '只列这个群的群管动作（禁言、踢人、撤回、全员禁言、黑名单、自动审批策略）。审计日志只保留最近一段，更早的会被滚动覆盖。'),
    ),
  )
}

export { GroupAdminTab }
