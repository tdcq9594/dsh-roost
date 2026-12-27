import { h, useState } from './runtime.mjs'
import { ChangelogBlock, FeedbackCard, UpdatesBlock } from './support.mjs'
import { get, post } from './requests.mjs'
import { Dropdown, Sec } from './controls.mjs'
import { NAV_GROUPS } from './navigation.mjs'
import { ExtSettingsBlock } from './extension-settings.mjs'
import { ExtCapsBlock } from './extension-info.mjs'
import { FeatureGroup } from './features.mjs'

function UpdateTab({ toast }) {
  return h('div', null,
    h(UpdatesBlock, { toast }),
    h(ChangelogBlock, { toast }),
    h(FeedbackCard, { toast }),
  )
}

/**
 * 扩展独立成一级分组（2026-11-12），下辖三页，和 aurabot 的「模块」组同构：
 *   已安装 ext / 市场 ext-market / 接口 ext-api
 *
 * 为什么拆：原来一页里同时有「档位矩阵 + 市场列表 + 已装清单 + 令牌」，
 * 装一个扩展要滚三次。拆完每页只回答一个问题。
 */
/**
 * 写扩展教程（2026-11-27，对照 aurabot 的 ModuleTutorial）。
 *
 * 懒加载：展开才读文档，不展开不占首屏。文档随包走（`docs/写一个扩展.md`），
 * 断网也能看；GitHub 链接只是补充——用户装的是本地包，不能默认他连得上 GitHub。
 */
function ExtGuideBlock({ toast }) {
  const [text, setText] = useState('')
  /**
   * 两个地址都要：GitHub 主仓 + Gitee 镜像。
   * 这里曾经只有一个 GitHub 链接，而且指向的是**框架仓**（qq-bot-roost），
   * 而这份教程只在 dsh-roost 的 docs/ 下——点过去是 404，URL 却长得像对的。
   */
  const [urls, setUrls] = useState({})
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const load = async () => {
    if (text || busy) return
    setBusy(true)
    try {
      const r = await get('/extensions/guide')
      setUrls(r?.urls || {})
      if (r?.ok) setText(r.text || '')
      else setErr(r?.message || '读不到教程')
    } finally { setBusy(false) }
  }
  const copyAll = async () => {
    try { await navigator.clipboard.writeText(text); toast('教程复制好了') }
    catch { toast('复制失败，手动选一下吧') }
  }
  /** 外链按钮：文字短、带箭头，两个站并排，哪个通点点哪个 */
  const link = (href, label) => (href
    ? h('a', { href, target: '_blank', rel: 'noreferrer', style: { fontSize: 11.5 } }, `${label} ↗`)
    : null)
  return h('details', {
    className: 'roost-note',
    style: { marginTop: 8 },
    onToggle: (e) => { if (e.target.open) load() },
  },
    h('summary', { style: { cursor: 'pointer', fontWeight: 620 } }, '写扩展教程（从清单到能跑，含最小示例）'),
    h('div', { style: { display: 'flex', gap: 8, margin: '8px 0', flexWrap: 'wrap', alignItems: 'center' } },
      h('button', { type: 'button', className: 'roost-btn roost-btn-primary', disabled: !text, onClick: copyAll }, '一键复制全文'),
      link(urls.github, '在 GitHub 上看'),
      link(urls.gitee, '在 Gitee 上看'),
      busy ? h('span', { className: 'roost-faint' }, '读着…') : null),
    err ? h('div', { style: { color: 'var(--bad)', fontSize: 11.5 } }, err) : null,
    text ? h('pre', {
      style: {
        whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 420, overflow: 'auto',
        margin: 0, fontFamily: 'ui-monospace,monospace', fontSize: 11.5, lineHeight: 1.6,
      },
    }, text) : null,
  )
}

/**
 * 「想自己写一个扩展？」（2026-11-27）。
 *
 * 对照 aurabot 的「已安装」卡补的是**引导层**：能力（骨架、市场、权限分级）
 * 本来就有，缺的是入口说明——用户打开这一页只看到一串已装清单，不知道
 * 这些本事可以自己加、写不动可以让 AI 写、写完放哪。
 *
 * 三个动作都走宿主：话术要带真实目录（前端拼会拼错），目录要在文件管理器里
 * 打开（浏览器拿不到本地路径），教程要能在断网时看。
 */
function ExtAuthoringCard({ toast }) {
  const [busy, setBusy] = useState('')
  const copyPrompt = async () => {
    setBusy('prompt')
    try {
      const r = await get('/extensions/prompt')
      if (!r?.ok) { toast(r?.message || '拿不到话术'); return }
      await navigator.clipboard.writeText(r.prompt)
      toast('复制好了，粘给 DSH，把【】里那句换成你想要的')
    } catch {
      toast('复制失败，手动选一下吧')
    } finally { setBusy('') }
  }
  const openDir = async () => {
    setBusy('open')
    try {
      const r = await post('/extensions/open', {})
      toast(r?.message || (r?.ok ? '已打开' : '打开失败'))
    } finally { setBusy('') }
  }
  return h(Sec, { title: '想自己写一个扩展？' },
    h('div', { className: 'roost-note' },
      '她会的每件额外本事都可以是一个扩展：一个目录 + 一份 plugin.json + 一个 MCP server。',
      '能单独停用、能复制一份来改、插件升级不会覆盖。不会写代码也可以——',
      '把「复制给 DSH 的话」粘给 DSH，说清你想要什么，剩下的交给它。'),
    h('div', { style: { display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap', alignItems: 'center' } },
      h('button', {
        type: 'button', className: 'roost-btn roost-btn-primary',
        disabled: busy === 'prompt', onClick: copyPrompt,
      }, busy === 'prompt' ? '拿话术中…' : '复制给 DSH 的话'),
      h('button', {
        type: 'button', className: 'roost-btn',
        disabled: busy === 'open', onClick: openDir,
      }, '打开扩展文件夹'),
      h('span', { className: 'roost-faint' }, '改完代码要重启 DSH 或重连 MCP 才生效')),
    h(ExtGuideBlock, { toast }),
  )
}

/**
 * 5.9 新建扩展向导：填几个字段，生成一份能直接跑的骨架。
 *
 * 默认收起——绝大多数人打开「已安装」是来看/改已装的东西，不是要写扩展。
 * 展开后一次只问必需项，工具声明用「一行一个 `名字|说明`」的纯文本，
 * 不做动态行编辑器：写三五个工具时敲文本比点十次「加一行」快。
 *
 * 生成成功后**不自动重载**：stdio 扩展要宿主重新拉进程，中途重载会让
 * 正在跑的对话断掉。所以只把目录和下一步摊出来，让人自己挑时机。
 */
function ExtWizardBlock({ toast }) {
  const [open, setOpen] = useState(false)
  const [f, setF] = useState({
    id: '', name: '', description: '',
    transport: 'stdio', port: '',
    tools: 'ping|测试一下通不通',
  })
  const [busy, setBusy] = useState(false)
  const [res, setRes] = useState(null)
  const set = (k, v) => setF((x) => ({ ...x, [k]: v }))

  const gen = async () => {
    /** `名字|说明` 拆开；只写名字也认（说明留空由服务端兜底成名字） */
    const tools = String(f.tools || '')
      .split('\n')
      .map((line) => {
        const [name, ...rest] = line.split('|')
        return { name: String(name ?? '').trim(), description: rest.join('|').trim() }
      })
      .filter((t) => t.name || t.description)

    setBusy(true)
    const r = await post('/extensions/scaffold', {
      id: f.id, name: f.name, description: f.description,
      transport: f.transport,
      port: Number(f.port) || undefined,
      tools,
    })
    setBusy(false)
    setRes(r)
    if (r.ok === false) return toast(r.message || '生成失败')
    toast(r.message || '已生成')
    /**
     * 生成完就把「复制给 DSH 的话」放进剪贴板（2026-11-27）。
     *
     * 用户接下来必然要做的事就是「让 AI 接着写」，而骨架里只有 TODO。
     * 少一次点击就少一个「生成了然后不知道下一步干嘛」的岔路。
     */
    if (r.prompt) {
      try {
        await navigator.clipboard.writeText(r.prompt)
        toast('骨架好了，「复制给 DSH 的话」也放进剪贴板了')
      } catch { /* 剪贴板不可用：只提示生成成功 */ }
    }
  }

  return h(Sec, {
    n: '01', title: '新建扩展',
    right: h('button', {
      type: 'button', className: 'roost-btn',
      onClick: () => { setOpen((v) => !v); if (open) setRes(null) },
    }, open ? '收起' : '写一个'),
  },
    h('div', { className: 'roost-note', style: { marginBottom: open ? 10 : 0 } },
      open
        ? '生成的是一份**能直接跑**的零依赖骨架：stdio 形态由宿主拉起子进程，http 形态自己起端口。同名目录已存在时不会覆盖。'
        : '想自己写扩展？填几个字段就能拿到可运行的骨架，不用先读协议文档。'),
    open
      ? h('div', null,
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))', gap: 8, marginBottom: 8 } },
          h('label', { style: { fontSize: 11.5 } }, '扩展 id（英文，如 weather-lite）',
            h('input', {
              className: 'roost-input', value: f.id, placeholder: 'weather-lite',
              onChange: (e) => set('id', e.target.value),
            })),
          h('label', { style: { fontSize: 11.5 } }, '显示名',
            h('input', {
              className: 'roost-input', value: f.name, placeholder: '天气',
              onChange: (e) => set('name', e.target.value),
            })),
          h('label', { style: { fontSize: 11.5 } }, '一句话说明（给模型看）',
            h('input', {
              className: 'roost-input', value: f.description, placeholder: '查天气',
              onChange: (e) => set('description', e.target.value),
            })),
          h('label', { style: { fontSize: 11.5 } }, '形态',
            h(Dropdown, {
              className: 'roost-input', value: f.transport,
              onChange: (e) => set('transport', e.target.value),
            },
              h('option', { value: 'stdio' }, 'stdio（宿主拉起）'),
              h('option', { value: 'streamable-http' }, 'streamable-http（自己起端口）'))),
          f.transport === 'streamable-http'
            ? h('label', { style: { fontSize: 11.5 } }, '端口（1024–65535，默认 18080）',
              h('input', {
                className: 'roost-input', value: f.port, placeholder: '18080',
                onChange: (e) => set('port', e.target.value),
              }))
            : null,
        ),
        h('label', { style: { fontSize: 11.5, display: 'block' } },
          '工具（一行一个：名字|说明，名字只能用字母数字下划线横线）',
          h('textarea', {
            className: 'roost-input', rows: 4, value: f.tools,
            style: { width: '100%', resize: 'vertical', fontFamily: 'ui-monospace,monospace' },
            onChange: (e) => set('tools', e.target.value),
          })),
        h('div', { style: { display: 'flex', gap: 8, marginTop: 8, alignItems: 'center' } },
          h('button', {
            type: 'button', className: 'roost-btn roost-btn-primary',
            disabled: busy, onClick: gen,
          }, busy ? '生成中…' : '生成骨架'),
          res?.ok === false
            ? h('span', { style: { fontSize: 11.5, color: 'var(--bad)' } }, res.message)
            : null),

        res?.ok === true
          ? h('div', {
            className: 'roost-note',
            style: { marginTop: 10, padding: '8px 10px', borderRadius: 8, background: 'rgba(0,160,90,.08)' },
          },
            h('div', null, `已生成到：${res.dir}`),
            h('div', { className: 'roost-muted', style: { fontSize: 11.5, marginTop: 2 } },
              `文件：${(res.files || []).join('、')}`),
            (res.warnings || []).length
              ? h('div', { style: { fontSize: 11.5, color: 'var(--warn)', marginTop: 4 } }, res.warnings.join('；'))
              : null,
            h('div', { style: { fontSize: 11.5, marginTop: 6 } }, '下一步：'),
            h('ol', { style: { margin: '2px 0 0 16px', fontSize: 11.5, lineHeight: 1.7 } },
              (res.next || []).map((s, i) => h('li', { key: i }, s))),
          )
          : null,
      )
      : null,
  )
}

/**
 * A5（第二轮对照）：扩展可以自己声明页签、还能挑一级菜单，
 * 结果是「扩展」组不再是扩展内容的全集。这张索引卡把散在各组的扩展页收在一处。
 */
function ExtPagesIndexCard({ extPages, setTab }) {
  const pages = Array.isArray(extPages) ? extPages : []
  const groupLabel = (id) => (NAV_GROUPS.find((g) => g.id === id)?.label) || id || '未指定组'
  return h(Sec, { title: '扩展自己的页面' },
    h('div', { className: 'roost-note' },
      '扩展可以声明自己的页签，挂到任意一级菜单；这一页是总索引，免得在几个组之间来回找。点了只是切页，不改动扩展。'),
    pages.length
      ? h('div', { className: 'roost-list' },
          pages.map((p) => h('div', { key: p.id, className: 'roost-item' },
            h('span', { className: 't' }, p.nav?.label || p.id,
              h('span', { className: 'd' }, ' · 挂在「' + groupLabel(p.nav?.group) + '」组')),
            h('button', {
              type: 'button', className: 'roost-btn',
              onClick: () => { if (setTab) setTab('ext:' + p.id) },
            }, '打开 ↗'),
          )),
        )
      : h('div', { className: 'roost-empty' }, '还没有扩展声明页面。装一个带界面的扩展，这里就会列出来。'),
  )
}

function ExtTab({ quick, toast, extPages, setTab, reloadExtPages, feat, reloadCaps, busy }) {
  return h('div', null,
    /**
     * 2026-11-27：引导放在最前。原来第一张卡直接是「已装扩展」的清单，
     * 用户看不到「这里的东西可以自己加」——能力都在，只是没说。
     */
    h(ExtAuthoringCard, { toast }),
    h(ExtWizardBlock, { toast }),
    h(ExtSettingsBlock, { toast, part: 'installed', reloadExtPages }),
    h(ExtPagesIndexCard, { extPages, setTab }),
    h(ExtCapsBlock, { quick, toast }),
    /**
     * 2026-11-26：`bridge`（对外联动）与 `extensions`（用户扩展）从权限页搬来。
     * 两者都是「扩展这一层要不要开」，放已安装页末尾，紧挨着它们影响的列表。
     */
    h(Sec, { title: '对外联动与用户扩展' },
      h(FeatureGroup, { feat, quick, toast, reload: reloadCaps, busy, ids: ['bridge', 'extensions'] }),
    ),
  )
}

/** 市场：能装什么、装 / 更新 / 停用 */
function ExtMarketTab({ toast, reloadExtPages }) {
  return h('div', null,
    /**
     * 逛市场的人也是「可能想写一个」的人：装了一圈发现没有想要的，
     * 下一步就是自己写。教程放这里，不用回已安装页找。
     *
     * 卡前面必须有这一句：只挂一张折叠卡，用户看到的是一个陌生的
     * 「写扩展教程」，不知道跟自己有什么关系（2026-11-27 实看出来的）。
     */
    h(ExtSettingsBlock, { toast, part: 'market', reloadExtPages }),
    h('div', { className: 'roost-note', style: { marginTop: 12 } },
      '逛了一圈没有想要的？扩展就是「一个目录 + 一份 plugin.json + 一个 MCP server」，',
      '下面这份教程带你从零写一个。写完想给别人用，教程里「想发到市场」那一节讲了怎么发。'),
    h(ExtGuideBlock, { toast }),
  )
}

export { ExtMarketTab, ExtTab, UpdateTab }
