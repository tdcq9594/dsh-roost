import { h, useEffect, useState } from './runtime.mjs'
import { API, get, post, secretNames } from './requests.mjs'
import { Dropdown, Sec } from './controls.mjs'
import { downloadBackupZip } from './backup-download.mjs'
import { ConfirmLink } from './summary-ui.mjs'

/**
 * 备份页：E4 那块从记忆页里长出一个正门。
 *
 * **导入在这里，但语义必须说死**：整包恢复只暂存到 `.restore/`、下次启动才换上。
 * 以前因为怕人误会「点完就已经恢复了」而不放按钮，代价是换电脑迁移只能开终端打
 * 命令（导出却只要点一下），最需要人的那一步反而最麻烦。现在补上按钮，靠三件事
 * 防误会：按钮旁的文案、第 02 节「等着下次启动生效的恢复」、以及成功气泡里
 * 明写「重启 DSH 后生效 / 现有数据没动」。
 *
 * 「不会带过去的」照 src/backup.js 的 SKIP / shouldSkip 实写，
 * 不凭印象编：尤其 secrets/ 是扩展长期令牌明文，必须显式说清。
 */
function BackupTab({ mem, toast, reload, quick, busy, setTab, config, saveCfg }) {
  const backups = mem?.backups || []
  const pending = mem?.restorePending
  const shortTime = (at) => new Date(at).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  })

  /**
   * 018 的失败标记（019）：恢复失败会**反序回滚**，数据目录悄悄变回恢复前，
   * 而用户只看到「我的文件怎么变回去了」。宿主启动时已经打过 warn，这里把它
   * 摆到页面上——**有标记才渲染**，没有就一个字都不多。
   *
   * 跟着 `mem` 变：本页的 `reload()` 刷的是 `/memory`，重新导入并成功换上之后
   * `mem` 会换成新对象，这里顺带重新读一次 `/backup/status`（标记由宿主的
   * 成功路径清掉，面板不负责清）。读不到就当没有——备份页本身还要能用。
   *
   * 同一份 `/backup/status` 里还带着恢复后的授权重置通知（authReset）、
   * 预约中的历史回滚（rollbackPending）、快照任务（snapshotJob）与数据库
   * 结构自检结果（schemaHealth）；缺字段的旧宿主一律当没有。
   */
  const [lastFailure, setLastFailure] = useState(null)
  const [authReset, setAuthReset] = useState(null)
  const [rollbackPending, setRollbackPending] = useState(null)
  const [snapshotJob, setSnapshotJob] = useState(null)
  const [schemaHealth, setSchemaHealth] = useState(null)
  /** null = 还没读到（显示读取中）；[] = 确实没有快照 */
  const [snapshots, setSnapshots] = useState(null)
  /** 旧版 backups/*.zip 整包（不在快照回滚列表，只提示数量与恢复方式） */
  const [legacyZips, setLegacyZips] = useState(null)
  const [snapBusy, setSnapBusy] = useState(false)
  const [rollbackBusy, setRollbackBusy] = useState(false)
  const [ackBusy, setAckBusy] = useState(false)

  const applyStatus = (r) => {
    if (!r || r.ok === false) return
    setLastFailure(r.lastFailure || null)
    setAuthReset(r.authReset || null)
    setRollbackPending(r.rollbackPending || null)
    setSnapshotJob(r.snapshotJob || null)
    setSchemaHealth(r.schemaHealth || null)
  }
  const refreshStatus = async () => {
    try { applyStatus(await get('/backup/status')) } catch { /* 读不到就保持旧值 */ }
  }
  const refreshSnapshots = async () => {
    try {
      const r = await get(`/backup/snapshots`)
      if (r && r.ok !== false && Array.isArray(r.snapshots)) setSnapshots(r.snapshots)
      else setSnapshots((prev) => (Array.isArray(prev) ? prev : []))
      if (r && r.ok !== false) setLegacyZips(r.legacyZips && Number(r.legacyZips.count) > 0 ? r.legacyZips : null)
      else setLegacyZips(null)
    } catch {
      setSnapshots((prev) => (Array.isArray(prev) ? prev : []))
      setLegacyZips(null)
    }
  }
  useEffect(() => {
    let gone = false
    get('/backup/status').then((r) => {
      if (gone || !r || r.ok === false) return
      setLastFailure(r.lastFailure || null)
      setAuthReset(r.authReset || null)
      setRollbackPending(r.rollbackPending || null)
      setSnapshotJob(r.snapshotJob || null)
      setSchemaHealth(r.schemaHealth || null)
    }).catch(() => { /* 读不到就当没有 */ })
    get(`/backup/snapshots`).then((r) => {
      if (gone) return
      if (r && r.ok !== false && Array.isArray(r.snapshots)) setSnapshots(r.snapshots)
      else setSnapshots([])
      if (r && r.ok !== false) setLegacyZips(r.legacyZips && Number(r.legacyZips.count) > 0 ? r.legacyZips : null)
    }).catch(() => { if (!gone) { setSnapshots([]); setLegacyZips(null) } })
    return () => { gone = true }
  }, [mem])

  /**
   * 暂存一份恢复：上传的 zip，或清单里现成的一份，走同一个回调。
   *
   * 面板不重复校验——格式、`data/` 前缀、路径穿越、解包上限全在宿主的
   * `stageRestore()` 里，这里只把失败原文显示出来，别用一句「失败了」盖掉。
   */
  const stageBackup = async (path, init) => {
    try {
      const res = await fetch(API + path, init)
      const r = await res.json().catch(() => ({}))
      if (!res.ok || r.ok === false) throw new Error(r.message || ('HTTP ' + res.status))
      toast(r.message || '已暂存，重启 DSH 后生效')
      if (r.warn) toast('⚠ ' + r.warn)
      /** 162：旧根包（无 botId）在 per-bot 下放行但必须把 legacy 警告显出来 */
      if (r.info?.legacy || r.info?.warn) {
        toast('⚠ ' + (r.info.warn || '这是旧版根模式备份（不含 botId），将按当前机器人恢复；如非本意请取消 DSH_ROOST_BOT 以根模式恢复'))
      }
      if (reload) reload()
    } catch (e) {
      toast('没成：' + e.message)
    }
  }

  /** 选文件 → 确认 → 上传。用临时 input，省得为一次选择挂个 ref */
  const pickAndImport = () => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.zip,application/zip'
    input.onchange = () => {
      const f = input.files && input.files[0]
      if (!f) return
      if (!/\.zip$/i.test(f.name)) return toast('要选 .zip 备份文件')
      const ok = window.confirm(`用「${f.name}」暂存一份恢复？\n\n`
        + '只暂存到 .restore/，重启 DSH 后才换上；现有数据现在一个字节都不会动。')
      if (!ok) return
      stageBackup('/backup/import', { method: 'POST', body: f })
    }
    input.click()
  }

  /** 批 116：立即创建一份完整目录快照（失败原文照给，别用一句「失败了」盖掉） */
  const createFullSnapshot = async () => {
    if (snapBusy || busy) return
    setSnapBusy(true)
    try {
      const r = await post(`/backup/snapshot`, {})
      if (r?.ok === false) { toast('快照没做成：' + (r.message || '未知原因')); return }
      toast(`已生成完整快照（${r?.files ?? 0} 个文件）`)
      await Promise.all([refreshSnapshots(), refreshStatus()])
      if (reload) reload()
    } catch (e) {
      toast('快照失败：' + e.message)
    } finally {
      setSnapBusy(false)
    }
  }

  /** 批 116：预约历史回滚（重启生效）；二次确认讲清自动备份与快照不可变 */
  const askRollbackTo = (s) => {
    const ok = window.confirm(`回滚到「${s?.label || s?.kind || s?.id || ''}」？\n\n`
      + '回滚前会先自动备份当前数据为一份新快照；原快照不会删除/修改。\n'
      + '确认后只预约，下次启动 DSH 后才生效；生效前可以点「取消回滚」反悔。')
    if (!ok) return
    rollbackToSnapshot(s.id)
  }
  const rollbackToSnapshot = async (snapshotId) => {
    if (!snapshotId || rollbackBusy) return
    setRollbackBusy(true)
    try {
      const r = await post(`/backup/rollback`, { snapshotId })
      if (r?.ok === false) { toast('预约回滚失败：' + (r.message || '未知原因')); return }
      toast('已预约回滚，重启 DSH 后生效')
      await refreshStatus()
      if (reload) reload()
    } catch (e) {
      toast('预约回滚失败：' + e.message)
    } finally {
      setRollbackBusy(false)
    }
  }
  const cancelRollbackPending = async () => {
    if (rollbackBusy) return
    setRollbackBusy(true)
    try {
      const r = await post(`/backup/rollback`, { cancel: true })
      if (r?.ok === false) { toast('取消失败：' + (r.message || '未知原因')); return }
      toast('已取消回滚预约')
      await refreshStatus()
    } catch (e) {
      toast('取消失败：' + e.message)
    } finally {
      setRollbackBusy(false)
    }
  }
  const ackAuthResetNotice = async () => {
    if (ackBusy) return
    setAckBusy(true)
    try {
      const r = await post(`/backup/ack-auth-reset`, {})
      if (r?.ok === false) { toast('没清掉：' + (r.message || '未知原因')); return }
      await refreshStatus()
    } catch (e) {
      toast('没清掉：' + e.message)
    } finally {
      setAckBusy(false)
    }
  }

  /** 4.3/4.4：定时与云备份。推送结果就地展示（reason 分类给不同指引） */
  const [pushResult, setPushResult] = useState(null)
  const [pushBusy, setPushBusy] = useState(false)
  const [bkDraft, setBkDraft] = useState(null)
  const sched = config?.backup?.schedule || {}
  const remote = config?.backup?.remote || {}
  const sval = (k, fallback) => (bkDraft !== null && bkDraft[k] !== undefined
    ? bkDraft[k]
    : String(sched[k] ?? fallback))
  const putBackup = async (patch) => {
    if (!saveCfg) return
    const r = await saveCfg({ backup: patch })
    /** 换备份仓库（owner/repo、WebDAV 地址）后旧令牌会被清空，提示要讲明白 */
    const dropped = Array.isArray(r?.droppedSecrets) ? r.droppedSecrets : []
    toast(r?.ok === false
      ? (r.message || '没存上')
      : dropped.length
        ? `已保存，但 ${secretNames(dropped)} 因目标地址变更被清空，请重新填写`
        : '已保存')
    setBkDraft(null)
  }
  const runNow = async () => {
    setPushBusy(true)
    try {
      const r = await post('/backup/run-now', { push: true })
      if (r?.ok === false) setPushResult({ ok: false, message: r.message || '没跑成' })
      else setPushResult({
        ok: true,
        name: r.name,
        remote: r.remote || null,
      })
      reload()
    } catch (e) {
      setPushResult({ ok: false, message: e.message })
    } finally {
      setPushBusy(false)
    }
  }

  if (!mem) return h('div', null,
    h('div', { className: 'roost-empty' }, '读取备份状态…'),
    h('div', { className: 'roost-note' }, '一直停在这儿的话，去「排障」页看看 /memory 有没有报错。'),
    h('button', {
      type: 'button', className: 'roost-btn',
      onClick: () => { if (reload) reload() },
    }, '重试'),
  )

  return h('div', null,
    h(Sec, { n: '01', title: '导出备份' },
      lastFailure
        ? h('div', { className: 'roost-note roost-warn-panel', style: { marginBottom: 8 } },
            `上次恢复失败（${lastFailure.at ? shortTime(lastFailure.at) : '未知时间'}）：${lastFailure.error || '未知原因'}。`
            + ((lastFailure.residual || []).length
                ? `有 ${lastFailure.residual.length} 项未能回滚，暂存已保留，请人工处理。`
                : '已回滚到恢复前状态，可重新选择备份文件再试。')
            + '（重新导入成功后这条提示会自动消失。）')
        : null,
      authReset
        ? h('div', { className: 'roost-note roost-warn-panel', style: { marginBottom: 8 } },
            `恢复后已重置授权（${authReset.at ? shortTime(authReset.at) : '未知时间'}）：`
            + '主人别名（ownerAliases）、权限档（permissions）、能力策略（capabilities）、'
            + '扩展授权范围（api-clients）、人格归属（persona-ownership）。请到对应页重新确认。',
            h('button', {
              type: 'button', className: 'roost-btn', style: { marginLeft: 8 },
              disabled: busy || ackBusy, onClick: ackAuthResetNotice,
            }, '知道了'))
        : null,
      schemaHealth && schemaHealth.ok === false
        ? h('div', { className: 'roost-note roost-warn-panel', style: { marginBottom: 8 } },
            '恢复后的数据库结构需要检查：'
            + (Array.isArray(schemaHealth.dbs)
              ? schemaHealth.dbs.filter((d) => d && d.ok === false)
                  .map((d) => `${d.file || '数据库'}：${d.message || '结构异常'}`).join('；')
              : '')
            + '。现有打开流程会自动补列；缺表/损坏请从备份或历史快照恢复，或联系维护者；'
            + '不会自动重建空库以免掩盖数据丢失。')
        : null,
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '打包配置、记忆、日记、图谱、人格等；SQLite 用一致性快照，运行中导出也安全。'
        + '⚠ 包里含 config.json（里面有密钥、端口、路径），别外传；'
        + '**导入会连旧机器的 config.json 一起带过来**（只把数据目录那段换成本机路径）。'
        + '导入只暂存到 .restore/，**重启 DSH 才换上**，现有数据不动，随时能在第 02 节反悔。'),
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        'per-bot 模式（设了 DSH_ROOST_BOT=<id>）备份保存在 bots/<id>/backups/，'
        + '只含当前机器人的每鸟状态；跨机器人恢复会被拒绝（提示切换 DSH_ROOST_BOT 或取消 env 以根模式恢复），'
        + '旧版根模式备份（无 botId）在 per-bot 下会以 legacy 警告放行；per-bot 备份在根模式下需设对应 DSH_ROOST_BOT。'
        + '根模式备份不再带走共享的 roost/、extensions/、deps/、tts-models/、tts-runtime/、tts-edge/（可重装）。'),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
        h('button', {
          type: 'button', className: 'roost-primary',
          onClick: () => downloadBackupZip(toast, reload),
        }, '导出备份（zip）'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: busy,
          title: '换电脑迁移时用：从本机选一个之前导出的 zip',
          onClick: pickAndImport,
        }, '导入备份（zip）'),
      ),
    ),

    h(Sec, { n: '02', title: '等着下次启动生效的恢复' },
      pending
        ? h('div', { className: 'roost-note' },
            `有一份整包恢复等着下次启动生效（${pending.files} 个文件，${pending.createdAt || ''}）。`,
            h('button', {
              type: 'button', className: 'roost-btn', style: { marginLeft: 8 },
              onClick: async () => {
                const r = await quick('backup.cancelRestore')
                toast(r.message || '已取消')
                reload()
              },
            }, '取消这次恢复'))
        : h('div', { className: 'roost-empty' }, '没有待生效的恢复。导入整包后这里会出现一条，可以反悔。'),
    ),

    h(Sec, {
      n: '03', title: `备份清单（${backups.length}）`,
      right: h('button', { type: 'button', className: 'roost-btn', onClick: () => reload && reload() }, '刷新'),
    },
      backups.length
        ? h('div', { style: { display: 'grid', gap: 4 } },
            backups.slice(0, 20).map((b, i) => h('div', {
              key: i, className: 'roost-note',
              style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', margin: 0 },
            },
              '· ' + shortTime(b.at) + ' ' + b.label + ' · ' + (b.bytes / 1024).toFixed(1) + ' KB',
              b.kind === 'retention'
                ? h(ConfirmLink, {
                    label: '还原这一份', confirmLabel: '确认还原这些原文', disabled: busy,
                    onConfirm: async () => {
                      const r = await quick('backup.restoreRetention', { name: b.name })
                      toast(r.message || '还原了')
                      reload()
                    },
                  })
                : h(ConfirmLink, {
                    label: '用它恢复', confirmLabel: '确认暂存这份备份', disabled: busy,
                    /** 零上传：文件已经在 backups/ 里，把名字交给宿主就行 */
                    onConfirm: () => stageBackup('/backup/restore-local', {
                      method: 'POST',
                      headers: { 'content-type': 'application/json' },
                      body: JSON.stringify({ name: b.name }),
                    }),
                  }),
            )))
        : h('div', { className: 'roost-empty' }, '还没有备份。'),
      backups.length > 20
        ? h('div', { className: 'roost-note' }, `只列最近 20 份，共 ${backups.length} 份。`)
        : null,
    ),

    h(Sec, { n: '04', title: '不会带过去的' },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '照打包与快照规则实列。下面这些随时能重建、或者本来就不该复制出去：'),
      h('div', { style: { display: 'grid', gap: 4 } }, [
        ['backups/ · backups/snapshots/', '备份自身与历史快照（例外：pre-retention-*.json 行级原文会带走）'],
        ['.restore/ 与恢复/回滚标记', '.restore-*、.rollback-* 暂存与状态标记，换电脑与快照都不需要'],
        ['logs/ · tmp/ · voice-cache/ · archive-cache/', '日志与缓存'],
        ['media-cache/', '入站图片读缓存（可重建；关闭入站图片缓存后不再写入）'],
        ['secrets/', '扩展长期令牌明文，故意排除'],
        ['onnx-runtime/ · onnx-models/ · .market-tmp/ · node_modules/', '可重装的运行时/模型、安装暂存与依赖'],
        ['bots/ · roost/ · extensions/ · deps/ · tts-models/ · tts-runtime/ · tts-edge/',
          'per-bot 保留目录与共享资产（可重装；根模式备份也不带走共享扩展/依赖/语音模型）'],
        ['.tmp · SQLite WAL/SHM · 符号链接 · 单文件 >2GB', '临时文件、超大文件与链接'],
      ].map(([k, v], i) => h('div', { key: i, className: 'roost-note' }, '· ' + k + '：' + v))),
      h('div', { className: 'roost-note', style: { marginTop: 8 } },
        '快照与整包都只覆盖当前数据目录：per-bot 模式下共享的 extensions/、deps/、onnx-*、tts-* '
        + '与别的机器人不带走（可重装或重建）；快照里的 SQLite（journal.sqlite / graph.sqlite）'
        + '用 VACUUM INTO 做一致性副本，不直接复制运行中的库；恢复/回滚时旧的 -wal / -shm 会一起挪走。'),
      h('div', { className: 'roost-note', style: { marginTop: 8 } },
        '整包上限 4GB、解包总量上限 512MB（防 zip 炸弹）。往云端推是加密后的（第 05 节）。'),
    ),

    /** 4.3/4.4：定时备份 + 加密云备份。与定时 tick 同一个 runBackup */
    h(Sec, { n: '05', title: '定时备份与云备份' },
      h('div', { className: 'roost-note', style: { marginTop: 0 } },
        '每天到点自动导一份 zip 到本地，留最近几份；配了远端就先 AES 加密再推——口令没配就拒推，不推明文。'),
      h('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 8, alignItems: 'center' } },
        h('label', { className: 'roost-note', style: { margin: 0, display: 'flex', gap: 6, alignItems: 'center' } },
          h('input', {
            type: 'checkbox', checked: bkDraft?.enabled !== undefined
              ? bkDraft.enabled
              : sched.enabled === true,
            onChange: (e) => setBkDraft({ ...bkDraft, enabled: e.target.checked }),
          }),
          '每天自动备份'),
        h('label', { className: 'roost-note', style: { margin: 0, display: 'flex', gap: 6, alignItems: 'center' } },
          '点（0–23，默认 4）：',
          h('input', {
            type: 'number', min: 0, max: 23, className: 'roost-input', style: { width: 64 },
            value: sval('hour', 4), onChange: (e) => setBkDraft({ ...bkDraft, hour: e.target.value }),
          })),
        h('label', { className: 'roost-note', style: { margin: 0, display: 'flex', gap: 6, alignItems: 'center' } },
          '留最近几份：',
          h('input', {
            type: 'number', min: 1, max: 60, className: 'roost-input', style: { width: 64 },
            value: sval('keep', 7), onChange: (e) => setBkDraft({ ...bkDraft, keep: e.target.value }),
          })),
        h('button', {
          type: 'button', className: 'roost-primary', disabled: !saveCfg || bkDraft === null,
          onClick: () => {
            const hour = Number(sval('hour', 4))
            const keep = Number(sval('keep', 7))
            if (!(hour >= 0 && hour <= 23)) return toast('时刻得在 0–23')
            if (!(keep >= 1)) return toast('至少留一份')
            putBackup({ schedule: { enabled: bkDraft?.enabled === true, hour, keep } })
          },
        }, '保存定时'),
      ),
      h('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 12, alignItems: 'center' } },
        h('label', { className: 'roost-note', style: { margin: 0, display: 'flex', gap: 6, alignItems: 'center' } },
          '远端：',
          h(Dropdown, {
            className: 'roost-input', style: { width: 150 },
            value: remote.kind || '',
            onChange: (e) => saveCfg && putBackup({ remote: { ...remote, kind: e.target.value } }),
          },
            h('option', { value: '' }, '不推云端'),
            h('option', { value: 'gitee' }, 'Gitee 私有仓'),
            h('option', { value: 'webdav' }, 'WebDAV'))),
        remote.kind === 'gitee'
          ? ['owner', 'repo', 'token'].map((k) => h('input', {
              key: k, className: 'roost-input', style: { width: k === 'token' ? 220 : 120 },
              placeholder: k === 'token' ? '私人令牌' : k,
              value: String(remote.gitee?.[k] ?? ''),
              onChange: (e) => putBackup({ remote: { ...remote, gitee: { ...(remote.gitee || {}), [k]: e.target.value } } }),
            }))
          : null,
        remote.kind === 'webdav'
          ? ['url', 'user', 'pass'].map((k) => h('input', {
              key: k, className: 'roost-input', style: { width: k === 'url' ? 220 : 120 },
              placeholder: k === 'url' ? 'https://…/dav' : (k === 'pass' ? '密码' : k),
              type: k === 'pass' ? 'password' : 'text',
              value: String(remote.webdav?.[k] ?? ''),
              onChange: (e) => putBackup({ remote: { ...remote, webdav: { ...(remote.webdav || {}), [k]: e.target.value } } }),
            }))
          : null,
        h('input', {
          className: 'roost-input', style: { width: 180 }, type: 'password',
          placeholder: '加密口令（必填才推）', value: String(remote.passphrase ?? ''),
          onChange: (e) => saveCfg && putBackup({ remote: { ...remote, passphrase: e.target.value } }),
        }),
      ),
      remote.kind === 'gitee'
        ? h('div', { className: 'roost-note', style: { marginTop: 6 } },
          'Gitee 仓库必须设为私有——推送前会硬校验 private，公开仓直接拒绝（记忆里有隐私）。令牌要有该仓库的写权限。')
        : null,
      remote.kind === 'webdav'
        ? h('div', { className: 'roost-note', style: { marginTop: 6 } },
          'WebDAV 目录不存在时多数服务器会自动创建；鉴权失败和网络失败会分开报，不是一句「备份失败」。')
        : null,
      h('div', { style: { display: 'flex', gap: 8, marginTop: 10, alignItems: 'center' } },
        h('button', {
          type: 'button', className: 'roost-primary', disabled: pushBusy || busy,
          onClick: runNow,
        }, pushBusy ? '备份中…' : '立即备份并推送'),
        h('span', { className: 'roost-note', style: { margin: 0 } },
          '没配远端时只做本地备份（等同第 01 节导出，多留一份在 backups/ 目录）。'),
      ),
      pushResult
        ? h('div', { className: 'roost-note', style: { marginTop: 8 } },
            pushResult.ok
              ? `本地已生成 ${pushResult.name || ''}`
                + (pushResult.remote
                  ? (pushResult.remote.ok
                    ? `；已加密推到 ${remote.kind === 'gitee' ? 'Gitee' : 'WebDAV'}`
                    : `；但云备份没推成【${pushResult.remote.reason || 'unknown'}】：${pushResult.remote.message}`)
                  : '')
              : `失败：${pushResult.message}`)
        : null,
    ),

    /** 批 116：历史快照与回滚（预约 + 重启生效；回滚前自动备份当前） */
    h(Sec, {
      n: '06', title: '历史回滚',
      right: h('button', {
        type: 'button', className: 'roost-btn',
        onClick: () => { refreshSnapshots(); refreshStatus() },
      }, '刷新'),
    },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '把当前数据目录做成完整目录快照（SQLite 用 VACUUM INTO 一致副本，跳过日志/缓存/secrets 等）。'
        + '回滚前会先自动备份当前数据为一份新快照；原快照不会删除/修改。预约后下次启动生效。'),
      rollbackPending
        ? h('div', { className: 'roost-note roost-warn-panel', style: { marginBottom: 8 } },
            `有一份历史回滚等着下次启动生效（回滚到快照 ${rollbackPending.snapshotId || ''}）。`
            + '重启前可以取消。',
            h('button', {
              type: 'button', className: 'roost-btn', style: { marginLeft: 8 },
              disabled: busy || rollbackBusy, onClick: cancelRollbackPending,
            }, '取消回滚'))
        : null,
      snapshotJob
        ? h('div', { className: 'roost-note', style: { marginBottom: 8 } },
            `快照进行中：${snapshotJob.done ?? 0}/${snapshotJob.total ?? 0} 个文件（${snapshotJob.kind || 'manual'}）。`)
        : null,
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8 } },
        h('button', {
          type: 'button', className: 'roost-primary',
          disabled: busy || snapBusy || !!pending || !!rollbackPending || !!snapshotJob,
          onClick: createFullSnapshot,
        }, snapBusy ? '备份中…' : '立即完整备份'),
        h('span', { className: 'roost-note', style: { margin: 0 } },
          '完整目录快照存在本机 backups/snapshots/，不打包、不推送。')),
      legacyZips && Number(legacyZips.count) > 0
        ? h('div', { className: 'roost-note roost-warn-panel', style: { marginBottom: 8 } },
            `另有 ${legacyZips.count} 份旧版整包备份（backups/*.zip），不在快照回滚列表；如需恢复请用第 01 节的「导入备份（zip）」，或第 03 节该份整包的「用它恢复」。`)
        : null,
      snapshots === null
        ? h('div', { className: 'roost-empty' }, '读取历史快照…')
        : snapshots.length
          ? h('div', { style: { display: 'grid', gap: 4 } },
              snapshots.map((s) => h('div', {
                key: s.id, className: 'roost-note',
                style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', margin: 0 },
              },
                `· ${s.label || s.kind || s.id}（${s.kind || ''}） · ${shortTime(s.createdAt)} · ${s.files ?? 0} 个文件`
                + ` · ${((Number(s.bytes) || 0) / 1024).toFixed(1)} KB · 版本 ${s.version || '未知'} · id ${s.id}`,
                s.note ? `（${s.note}）` : null,
                h('button', {
                  type: 'button', className: 'roost-btn danger',
                  disabled: busy || !!pending || !!rollbackPending || rollbackBusy || !!snapshotJob,
                  onClick: () => askRollbackTo(s),
                }, '回滚到此快照'))))
          : h('div', { className: 'roost-empty' },
              '还没有历史快照。点「立即完整备份」创建一份，以后可以回滚到它。'),
    ),
  )
}

export { BackupTab }
