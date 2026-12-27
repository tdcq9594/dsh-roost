import { h, useEffect, useState } from './runtime.mjs'
import { get, post } from './requests.mjs'

/**
 * 首次接入向导（参考 aurabot 的 setupDone 全屏遮罩）。
 *
 * 新装和老用户升级都会弹：这一版移除了 ai-chat，老配置不重新接一遍就是哑的。
 * 四步走完必须由**后端**真跑一次直连自测才允许完成（`/setup/wizard/done`），
 * 前端点「完成」只是发个请求，不能自己宣布成功。
 *
 * 「暂时跳过」是给老版本 Roost 用户的逃生口：对面还没有外接协议时，
 * 得让人进得了面板去升级，否则锁死在向导里什么都做不了。
 */
const WIZ_STEPS = ['接入说明', '装好 Roost', '一键直连', '自测完成']

/** `initial*` 三个只给渲染测试注入状态用；生产不传，由 load() 拉真实值、从第 1 步开始 */
function SetupWizard({
  st, toast, onDone, reload,
  initialSetup = null, initialPair = null, initialStep = 0,
  initialPerBot = null,
}) {
  const [step, setStep] = useState(initialStep)
  const [busy, setWizardBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [pair, setWizardPair] = useState(initialPair)
  const [setupState, setSetupState] = useState(initialSetup)
  const [tested, setTested] = useState(false)
  /** C2 per-bot 162：本实例身份/迁移卡/回滚入口（拉 /per-bot/status） */
  const [perBot, setPerBot] = useState(initialPerBot)
  const [pbAction, setPbAction] = useState('')
  const [pbConfirmText, setPbConfirmText] = useState('')
  const [pbBusy, setPbBusy] = useState(false)
  /** 自己填的安装目录（绑定已有安装用），以及输入框展开开关 */
  const [dirInput, setDirInput] = useState('')
  const [dirOpen, setDirOpen] = useState(false)

  const load = async () => {
    try {
      const [p, s, pb] = await Promise.all([
        get('/roost/pair'),
        get('/setup'),
        get('/per-bot/status').catch(() => null),
      ])
      setWizardPair(p && p.ok !== false ? p : null)
      setSetupState(s && s.ok !== false ? s : null)
      setPerBot(pb && pb.ok !== false ? pb : null)
    } catch (e) {
      setMsg(`读状态失败：${e?.message ?? e}`)
    }
  }
  useEffect(() => { load() }, [])

  const call = async (path, body) => {
    setWizardBusy(true)
    setMsg('')
    try {
      const r = await post(path, body || {})
      await load()
      return r
    } catch (e) {
      setMsg(`✗ ${e?.message ?? e}`)
      return { ok: false, message: e?.message ?? String(e) }
    } finally {
      setWizardBusy(false)
    }
  }

  const doEnable = async () => {
    const r = await call('/roost/pair/enable', {})
    /** 顺带装 ws 的结果：装上了就说一句，装不上也说明会走 SSE */
    const wsNote = r?.ws
      ? (r.ws.ok
          ? `；${r.ws.mode === 'reuse' ? '框架已有 ws，直接复用' : '已给框架装好 ws'}`
          : `；给框架装 ws 没成（${r.ws.message || '原因不明'}），事件走 SSE，功能一样`)
      : ''
    setMsg(r?.ok === false
      ? `✗ ${r.message || '没配成'}${r.step === 'old-roost' ? '（这一步只能升级 Roost，不是网络问题）' : ''}`
      : `✓ 已连上 ${r.url}，密钥和端口都由插件自动配好${wsNote}`)
    setTested(false)
  }

  /**
   * 「测试连接」。
   *
   * 文案分两段：**RPC 通** 与 **事件流订阅**。以前只有前者——`system.ping`
   * 打一次就报绿，可消息走的是 `/events` / `/ws` 那条长连接，订阅没建起来
   * 一样收不到（2026-11-13 的「向导全绿但不回话」就是这么来的）。
   */
  const doTest = async () => {
    const r = await call('/roost/pair/test', {})
    const rpc = r?.ms !== undefined ? `RPC 往返 ${r.ms}ms` : 'RPC 通'
    if (r?.ok === false) { setTested(false); setMsg(`✗ ${r.message || '不通'}`); return }
    /**
     * `stream` 三态：`{ok:true}` 已订阅 / `{ok:false}` 没订阅 / `null` 这个
     * 框架版本没有 `/health`，自检不了。**没订阅要算失败**，不然又是假绿。
     */
    const s = r?.stream
    if (s && s.ok === false) {
      setTested(false)
      setMsg(`△ ${rpc}，但事件流没订阅上（connections=${s.connections}）——消息进不来，检查传输方式或重启插件`)
      return
    }
    setTested(true)
    setMsg(s
      ? `✓ ${rpc}，事件流已订阅（connections=${s.connections}）`
      : `✓ ${rpc}；这个框架版本没有 /health，事件流是否订阅无法自检`)
  }

  /**
   * 第 2 步的四个动作。**都在本页做完，不用跳去「系统 → 接入」**——
   * 向导的本意就是一条路走到底，中途把人支使去别的页最容易走丢。
   *
   * 装和绑是两件不同的事，文案必须分清：
   *   · 一键安装：下载到默认目录（`<数据目录>/roost`），不接收路径
   *   · 绑定已有：把 `setup.roostDir` 指向一份**已经存在**的安装
   * 混成一句「选择安装目录」，用户会填一个空目录然后报「这个目录不像 Roost」。
   */
  const doInstall = async () => {
    setMsg('正在下载安装，可能要一两分钟…')
    const r = await call('/setup/install', {})
    if (r?.ok === false) { setMsg(`✗ ${r.message || '装不上'}`); return }
    setMsg(`✓ ${r.message || '装好了'}，接着点「一键启动」`);
  }

  const doStart = async () => {
    setMsg('正在启动…')
    const r = await call('/setup/start', {})
    if (r?.ok === false) { setMsg(`✗ ${r.message || '起不来'}`); return }
    setMsg(`✓ ${r.message || '已启动'}`);
  }

  const doBindDir = async () => {
    const d = dirInput.trim();
    if (!d) return;
    const r = await call('/setup/dir', { dir: d });
    if (r?.ok === false) { setMsg(`✗ ${r.message || '绑定失败'}`); return }
    setDirOpen(false);
    setMsg(`✓ 已绑定 ${r.dir || d}`);
  }

  const doDone = async () => {
    const r = await call('/setup/wizard/done', {})
    if (r?.ok === false) {
      setMsg(`✗ ${r.message || '还没通过'}`)
      setTested(false)
      return
    }
    toast('接入完成')
    onDone?.()
    reload?.()
  }

  const doSkip = async () => {
    const r = await call('/setup/wizard/skip', {})
    if (r?.ok === false) { setMsg(`✗ ${r.message || '没跳过'}`); return }
    toast('先跳过，概览页会一直提示')
    onDone?.()
    reload?.()
  }

  /** C2 per-bot 162：显式请求 + 手打确认词二次确认；只登记，重启 DSH 才执行 */
  const doPerBotRequest = async (kind) => {
    const confirmWord = kind === 'migrate' ? 'MIGRATE' : 'ROLLBACK'
    if (pbConfirmText.trim() !== confirmWord) {
      setMsg(`✗ 请先输入 ${confirmWord} 确认`)
      return
    }
    setPbBusy(true)
    setMsg('')
    try {
      const r = await post(kind === 'migrate' ? '/per-bot/migrate' : '/per-bot/rollback', { confirm: confirmWord })
      if (r?.ok === false) {
        setMsg(`✗ ${r.message || '没登记上'}`)
      } else {
        setMsg(`✓ ${r?.message || '已登记，重启 DSH 后生效'}`)
        setPbAction('')
        setPbConfirmText('')
        await load()
      }
    } catch (e) {
      setMsg(`✗ ${e?.message ?? e}`)
    } finally {
      setPbBusy(false)
    }
  }

  const upgraded = Boolean(st?.wizard?.upgraded)
  const pairStep = pair?.step || 'no-roost'
  const roostReady = Boolean(setupState?.installed && setupState?.running)
  const paired = pairStep === 'ready' || pairStep === 'other-channel'

  /** 链路对比：把「少了哪一层」画出来，比一段文字好懂 */
  const chain = (items, cls) => h('div', { className: 'roost-wiz-chain ' + cls },
    items.flatMap((it, i) => [
      i ? h('span', { key: 'a' + i, className: 'roost-wiz-arrow' }, '→') : null,
      h('span', {
        key: 'n' + i,
        className: 'roost-wiz-node ' + (it.gone ? 'gone' : it.hot ? 'hot' : ''),
      }, it.label),
    ]),
  )
  const todo = (rows) => h('div', { className: 'roost-wiz-todo' },
    rows.map((r, i) => h('div', { key: r, className: 'roost-wiz-todo-row' },
      h('span', { className: 'roost-wiz-todo-num' }, String(i + 1)),
      h('span', null, r),
    )),
  )

  /** C2 per-bot 162：内嵌在向导第 1 步的身份卡 / 迁移卡 / 回滚入口（不改 WIZ_STEPS） */
  const perBotNote = perBot ? (() => {
    const id = perBot.botId || ''
    const migratedBots = Array.isArray(perBot.migratedBots) ? perBot.migratedBots : []
    const pendingMigrate = Boolean(perBot.pendingRequest)
    const pendingRollback = Boolean(perBot.pendingRollback)
    return h('div', { className: 'roost-note', style: { marginTop: 16, borderTop: '1px solid var(--line-soft)', paddingTop: 12 } },
      h('div', { style: { fontWeight: 600, marginBottom: 6 } }, '本实例身份（per-bot）'),
      h('div', null, `当前实例：${id ? id : '根目录模式（未设 DSH_ROOST_BOT）'}`),
      h('div', null, id
        ? `数据布局：per-bot（bots/${id}/；备份在 bots/<id>/backups/）`
        : '数据布局：根目录模式（备份在 backups/）'),
      h('div', { className: 'roost-mono', style: { overflowWrap: 'anywhere' } },
        `设置方法：DSH_ROOST_BOT=${id || '<机器人 id>'}，重启 DSH 后生效`),
      h('div', null, perBot.migrated
        ? '状态：已迁移到 per-bot 布局'
        : perBot.canMigrate
          ? '状态：根目录有旧数据，可迁移给这只鸟'
          : (perBot.reason ? `状态：${perBot.reason}` : '状态：尚未迁移')),
      !id
        ? h('div', null, migratedBots.length
            ? `注意：bots/ 下已有已迁移机器人（${migratedBots.join('、')}）；同一 root 只有一个未设 env 的根实例。`
            : '未设 DSH_ROOST_BOT：当前以根目录模式运行；要多鸟隔离请给每个实例设不同 DSH_ROOST_BOT。')
        : null,
      pendingMigrate
        ? h('div', null, '迁移请求已登记，重启 DSH 后生效（迁移前自动备份到 backups/pre-per-bot-*.zip）。')
        : null,
      pendingRollback
        ? h('div', null, '回滚请求已登记，重启 DSH 后生效。')
        : null,
      perBot.canMigrate && !perBot.migrated && !pendingMigrate
        ? h('div', { style: { marginTop: 8 } },
            h('div', null, '把现有数据迁给这只鸟：先自动备份到 backups/pre-per-bot-*.zip，只搬每鸟状态，'
              + '共享的 extensions/、deps/、roost/、tts-*、onnx-* 留在根；提交后重启 DSH 后生效，可回滚。'),
            pbAction === 'migrate'
              ? h('div', { style: { marginTop: 6 } },
                  h('div', null, '二次确认：输入 MIGRATE 后提交（不会在运行中搬盘）。'),
                  h('div', { style: { display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' } },
                    h('input', {
                      className: 'roost-input', placeholder: '输入 MIGRATE', value: pbConfirmText,
                      onChange: (e) => setPbConfirmText(e.target.value), style: { minWidth: 140 },
                    }),
                    h('button', {
                      type: 'button', className: 'roost-primary',
                      disabled: pbBusy || pbConfirmText.trim() !== 'MIGRATE',
                      onClick: () => doPerBotRequest('migrate'),
                    }, pbBusy ? '提交中…' : '确认迁移'),
                    h('button', {
                      type: 'button', className: 'roost-btn', disabled: pbBusy,
                      onClick: () => { setPbAction(''); setPbConfirmText('') },
                    }, '取消')))
                : h('button', {
                    type: 'button', className: 'roost-btn', style: { marginTop: 4 },
                    onClick: () => { setPbAction('migrate'); setPbConfirmText('') },
                  }, '把现有数据迁给这只鸟…'))
        : null,
      perBot.migrated && !pendingRollback
        ? h('div', { style: { marginTop: 8 } },
            pbAction === 'rollback'
              ? h('div', null,
                  h('div', null, '二次确认：输入 ROLLBACK 后提交（把 bots/<id> 数据移回根目录，重启 DSH 后生效）。'),
                  h('div', { style: { display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' } },
                    h('input', {
                      className: 'roost-input', placeholder: '输入 ROLLBACK', value: pbConfirmText,
                      onChange: (e) => setPbConfirmText(e.target.value), style: { minWidth: 140 },
                    }),
                    h('button', {
                      type: 'button', className: 'roost-btn',
                      disabled: pbBusy || pbConfirmText.trim() !== 'ROLLBACK',
                      onClick: () => doPerBotRequest('rollback'),
                    }, pbBusy ? '提交中…' : '确认回滚迁移'),
                    h('button', {
                      type: 'button', className: 'roost-btn', disabled: pbBusy,
                      onClick: () => { setPbAction(''); setPbConfirmText('') },
                    }, '取消')))
              : h('button', {
                  type: 'button', className: 'roost-btn',
                  onClick: () => { setPbAction('rollback'); setPbConfirmText('') },
                }, '回滚迁移…'))
        : null,
    )
  })() : h('div', { className: 'roost-note', style: { marginTop: 16 } }, '正在读取本实例身份（/per-bot/status）…')

  const body = [
    // 0 接入说明
    h('div', null,
      h('p', { className: 'roost-note' },
        upgraded
          ? '你从旧版升级上来了。这一版彻底移除了 ai-chat 中间层，消息改由框架外接协议直连 —— 老配置里的接入方式已经不存在，必须重新接一次，否则机器人不会回话。'
          : '欢迎使用。机器人不直接连 QQ：Roost 框架负责官方接口，这个插件负责思考和回话，两边通过框架外接协议直连。'),
      h('div', { style: { marginTop: 14 } },
        h('div', { className: 'roost-note', style: { fontSize: 12 } }, upgraded ? '旧版链路（已移除）' : '旧版链路（这一版不再使用）'),
        chain([
          { label: 'QQ' }, { label: 'Roost 框架' },
          { label: 'ai-chat 插件', gone: true }, { label: 'dsh-roost' }, { label: 'DSH' },
        ], 'old'),
        h('div', { className: 'roost-note', style: { fontSize: 12, marginTop: 10 } }, '现在'),
        chain([
          { label: 'QQ' }, { label: 'Roost 框架' },
          { label: '外接协议', hot: true }, { label: 'dsh-roost' }, { label: 'DSH' },
        ], 'now'),
      ),
      h('div', { className: 'roost-note', style: { marginTop: 16, fontWeight: 600 } }, '接下来三步'),
      todo([
        '确认 Roost 装好并启动',
        '一键直连 —— 密钥和端口自动生成，不用手填',
        '自测通过后完成接入',
      ]),
      upgraded
        ? h('div', { className: 'roost-banner', style: { marginTop: 16 } },
            '你的人格、记忆、日记、权限设置都会保留；这一步只重连消息通道。')
        : null,
      perBotNote,
    ),
    // 1 装好 Roost：装 / 绑 / 启动都在本页做完
    h('div', null,
      h('p', { className: 'roost-note' }, 'Roost 是消息进出的框架。装好、启动，就这一步能全部做完。'),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 } },
        h('div', { className: 'roost-pill' }, setupState?.installed ? `✓ 已装 v${setupState.version || '?'}` : '未安装'),
        h('div', { className: 'roost-pill' }, setupState?.running ? '✓ 正在运行' : '未运行'),
        h('div', { className: 'roost-pill' }, setupState?.hasCreds ? '✓ 机器人凭证' : '缺机器人凭证'),
        h('div', { className: 'roost-pill' }, `面板端口 ${setupState?.port || '—'}`),
      ),
      /** 目录一行：让人知道自己装在哪、也让人能把已有安装指过来 */
      setupState?.dir
        ? h('div', { className: 'roost-note', style: { marginTop: 10, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
            h('span', null, '安装位置'),
            h('span', { className: 'roost-mono', style: { overflowWrap: 'anywhere' } }, String(setupState.dir)),
            h('span', { style: { opacity: .7 } }, `（${setupState.dirHow || ''}）`),
          )
        : null,
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 } },
        !setupState?.installed
          ? h('button', {
              type: 'button', className: 'roost-primary', disabled: busy, onClick: doInstall,
            }, busy ? '处理中…' : '一键安装 Roost')
          : null,
        setupState?.installed && !setupState?.running
          ? h('button', {
              type: 'button', className: 'roost-primary', disabled: busy, onClick: doStart,
            }, busy ? '处理中…' : '一键启动 Roost')
          : null,
        setupState?.installed && setupState?.running
          ? h('div', { className: 'roost-pill' }, '✓ 已在运行，可以下一步了')
          : null,
        h('button', {
          type: 'button', className: 'roost-btn', onClick: () => setDirOpen((v) => !v),
        }, dirOpen ? '收起' : '已经装过？指定目录'),
        setupState?.webui
          ? h('button', {
              type: 'button', className: 'roost-btn',
              onClick: () => window.open(setupState.webui, '_blank', 'noopener'),
            }, '打开 Roost 面板')
          : null,
      ),
      /** 绑定已有安装：明确说「目录里必须已经有 src/main.js」，否则用户会填空目录 */
      dirOpen
        ? h('div', { style: { marginTop: 10 } },
            h('div', { className: 'roost-note', style: { marginBottom: 6 } },
              '指向一份**已经解压好的** Roost（目录里要能看到 src/main.js）。'
              + '想装到别的位置就先把包解压过去，再来这里指定。'),
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
              h('input', {
                className: 'roost-input',
                placeholder: setupState?.dir || 'D:\\bots\\qq-bot-roost',
                value: dirInput,
                onChange: (e) => setDirInput(e.target.value),
                onKeyDown: (e) => { if (e.key === 'Enter') doBindDir() },
                style: { flex: 1, minWidth: 200 },
              }),
              h('button', {
                type: 'button', className: 'roost-btn',
                disabled: !dirInput.trim() || busy, onClick: doBindDir,
              }, '用这个目录'),
            ),
          )
        : null,
      h('div', { className: 'roost-note', style: { marginTop: 12 } },
        'Roost 是零依赖的 QQ 官方机器人框架：装好、填 AppID / AppSecret、启动就行。'
        + '这一版开始它由自己的外接协议直接把消息推给本插件，不需要再装任何中间插件。'),
      !roostReady
        ? h('p', { className: 'roost-note', style: { marginTop: 10 } },
            '还没检测到在跑的 Roost：点上面的「一键安装」或指定已有目录，再点「一键启动」。')
        : null,
    ),
    // 2 一键直连
    h('div', null,
      h('p', { className: 'roost-note' },
        '点下面按钮，插件会通过 Roost 自己的面板接口开启外接协议、生成密钥、读回真实端口。地址和密钥都不用手填。'),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 } },
        h('button', {
          type: 'button', className: 'roost-primary', disabled: busy,
          onClick: doEnable,
        }, busy ? '处理中…' : paired ? '重新配对一次' : '一键直连'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: busy,
          onClick: doTest,
        }, '测试连接'),
      ),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 } },
        h('div', { className: 'roost-pill' }, pair?.host?.enabled ? '✓ 协议已开启' : '协议未开启'),
        h('div', { className: 'roost-pill' }, pair?.self?.tokenSet ? '✓ 密钥已保存' : '密钥未保存'),
        h('div', { className: 'roost-pill' }, pair?.self?.url ? '✓ 已配对' : '未配对'),
      ),
      pair?.text
        ? h('div', { className: 'roost-note', style: { marginTop: 10 } }, pair.text)
        : null,
      pairStep === 'old-roost'
        ? h('div', { className: 'roost-banner', style: { marginTop: 10 } },
            'Roost 版本太老，还没有外接协议。这只能升级 Roost 解决，不是网络或端口问题。')
        : null,
    ),
    // 3 自测完成
    h('div', null,
      h('p', { className: 'roost-note' },
        '最后真发一次协议调用，确认事件能收到、消息能发出去。通过后向导才算走完。'),
      h('div', { className: 'roost-note', style: { marginTop: 8 } },
        '「完成接入」会由服务端再自测一次，前端说了不算 —— 所以这里不会点到一半就假装配好了。'),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 } },
        h('div', { className: 'roost-pill' }, roostReady ? '✓ Roost 在跑' : '· Roost 没在跑'),
        h('div', { className: 'roost-pill' }, paired ? '✓ 已配对' : '· 还没配对'),
        h('div', { className: 'roost-pill' }, tested ? '✓ 自测通过' : '· 自测未通过'),
      ),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 } },
        h('button', {
          type: 'button', className: 'roost-btn', disabled: busy, onClick: doTest,
        }, '再测一次'),
        h('button', {
          type: 'button', className: 'roost-primary', disabled: busy, onClick: doDone,
        }, '完成接入'),
      ),
      tested ? h('div', { className: 'roost-note', style: { marginTop: 10 } }, '✓ 自测通过，可以点「完成接入」了。') : null,
    ),
  ][step]

  return h('div', { className: 'roost-wizard', role: 'dialog', 'aria-label': '首次接入向导' },
    h('div', { className: 'roost-wizard-card' },
      h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' } },
        h('div', { className: 'roost-title-lg' }, '首次接入'),
        h('span', { className: 'roost-note' }, `第 ${step + 1} / ${WIZ_STEPS.length} 步 · ${WIZ_STEPS[step]}`),
      ),
      perBot && !perBot.envSet && Array.isArray(perBot.migratedBots) && perBot.migratedBots.length
        ? h('div', { className: 'roost-note roost-warn-panel', style: { margin: '10px 0' } },
            `⚠ 检测到 bots/ 下已有已迁移机器人（${perBot.migratedBots.join('、')}），`
            + '但当前未设置 DSH_ROOST_BOT：将以根目录新建默认实例。'
            + `要访问旧数据请设置 DSH_ROOST_BOT=${perBot.migratedBots[0]} 并重启 DSH。`)
        : null,
      h('div', { style: { display: 'flex', gap: 4, margin: '14px 0' } },
        WIZ_STEPS.map((name, i) => h('button', {
          key: name, type: 'button',
          className: 'roost-pill' + (i === step ? ' on' : ''),
          style: { flex: 1, cursor: i <= step ? 'pointer' : 'default', opacity: i <= step ? 1 : 0.5 },
          onClick: () => i <= step && setStep(i),
        }, `${i + 1} ${name}`)),
      ),
      h('div', { className: 'roost-wiz-body' }, body),
      msg ? h('div', { className: 'roost-note', style: { marginTop: 10 } }, msg) : null,
      h('div', { style: { display: 'flex', gap: 8, marginTop: 18, alignItems: 'center', flexWrap: 'wrap' } },
        step > 0
          ? h('button', { type: 'button', className: 'roost-btn', onClick: () => setStep(step - 1) }, '上一步')
          : null,
        h('div', { style: { flex: 1 } }),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: busy, onClick: doSkip,
        }, '暂时跳过'),
        step < WIZ_STEPS.length - 1
          ? h('button', {
              type: 'button', className: 'roost-primary', onClick: () => setStep(step + 1),
            }, '下一步')
          : null,
      ),
    ),
  )
}

export { SetupWizard }
