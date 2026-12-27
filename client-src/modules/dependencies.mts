import { h, useCallback, useEffect, useState } from './runtime.mjs'
import { Sec } from './controls.mjs'

/**
 * 功能包（2026-11-22，能力组第三页）
 *
 * 解决的问题很具体：宿主有些能力得靠外部依赖（图片处理、音频转码），
 * 以前只有扩展 API 能触发安装，装在哪、装没装、能不能卸，用户没地方看。
 *
 * 这页做三件事：**看见、装上、卸掉**。另外把「自动查找找过哪儿」摊开——
 * 用户把包手动拷进某个扩展目录时，能一眼确认面板到底认没认出来。
 *
 * 和「扩展」组的区别：扩展是**功能**的单位，这里是**依赖**的单位。
 * 一个包可能被多个功能用（ffmpeg 既转码又抽帧），所以不挂在某个扩展下面。
 */
const DEP_GROUPS = [
  ['image', '图片处理', '图库去重、缩略图、拼长图——没装就退回简版，不会报错'],
  ['media', '媒体处理', '视频抽帧、音频转码'],
  ['misc', '其他', '按需装的小件'],
]

/**
 * 一个包的来源徽章。
 *
 * 必须说清「能用」到底是哪一份在起作用：共享目录那份面板能卸，扩展
 * 自带的那份不能（删了会把扩展弄坏）。只写「已安装」会让用户去点一个
 * 不存在的卸载按钮。
 */
function depSourceOf(p) {
  const f = p && p.found
  if (!f) return { text: '未安装', kind: 'off' }
  /**
   * 包目录在、可执行文件不在（ffmpeg 特有的半坏状态：杀毒隔离、
   * 装一半断了）。说「已装」会让用户以为能转码，实际一跑就报错。
   */
  if (p.available === false) return { text: `包在但不可用（${f.version}）`, kind: 'off' }
  if (f.kind === 'shared') return { text: `已装 ${f.version}`, kind: 'shared' }
  if (f.kind === 'ext') return { text: `由扩展 ${f.id} 提供 ${f.version}`, kind: 'other' }
  return { text: `宿主自带 ${f.version}`, kind: 'other' }
}

function DepsTab({ toast, quick, setTab }) {
  const [st, setSt] = useState(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState('')

  const load = useCallback(async () => {
    try {
      const [r, ox] = await Promise.all([
        quick('sharedDeps.status'),
        quick('onnx.status'),
      ])
      if (r && r.ok === false) { setErr(r.message || '读依赖状态失败'); return }
      /**
       * ONNX 状态并进来单独用（不塞 st.runtimes——那是语音页只读展示）。
       * onnx.status 失败不算墙：站点老版本可能没这个 op，不影响功能包页。
       */
      setSt({ ...r, onnx: ox && ox.ok !== false ? ox : null })
      setErr('')
    } catch (e) {
      setErr(e?.message || '读依赖状态失败')
    }
  }, [quick])

  useEffect(() => { load() }, [load])

  /**
   * 安装中轮询：npm 是几十秒到几分钟的事，服务端把进度放在 `installing`
   * 里（谁问都答同一份真相）。装完 `installing` 变 null，这个 effect 自己停。
   * ONNX 的三套安装器各自有 `install.running`，任一在跑就继续轮询。
   */
  const onnxBusy = (ox) => Boolean(ox && (
    ox.install?.running || ox.model?.install?.running || ox.rerankModel?.install?.running
  ))
  useEffect(() => {
    if (!st || (!st.installing && !onnxBusy(st.onnx))) return undefined
    const t = setTimeout(load, 1500)
    return () => clearTimeout(t)
  }, [st, load])

  const call = async (op, arg, okMsg, keyOverride?) => {
    const key = keyOverride || String(arg?.name || (arg?.names ? 'batch' : 'scan'))
    setBusy(key)
    try {
      const r = await quick(op, arg)
      toast?.(r && r.ok === false ? (r.message || '操作失败') : (okMsg || '好了'))
      await load()
    } catch (e) {
      toast?.(e?.message || '操作失败')
    } finally {
      setBusy('')
    }
  }

  const rescan = () => call('sharedDeps.scan', {}, '已重新扫过一遍')
  /**
   * `opts` 目前只有一个用法：ffmpeg 的「用系统那份」（`preferSystem`）。
   * 别的包不接受这个参数——它只影响 ffmpeg 的判定分支。
   */
  const install = (name, opts?) => call(
    'sharedDeps.install', { name, ...(opts || {}) },
    opts?.preferSystem ? `改用系统里的 ${name}，不再下载` : `开始安装 ${name}（可能要等一会儿）`,
  )
  const remove = (name) => {
    if (!window.confirm(`卸载 ${name}？\n\n用到它的功能会退回简版（图库不去重、缩略图直出原图之类），数据本身不会丢。`)) return
    call('sharedDeps.remove', { name }, `已卸载 ${name}`)
  }
  const installGroup = (names) => {
    if (!names.length) return
    call('sharedDeps.install', { names }, `开始安装 ${names.length} 个包，装完会自动刷新`)
  }

  /**
   * ONNX 一行：运行时 / embedding 模型 / rerank 模型共用一套渲染。
   * op 三件套（install / cancel / uninstall）服务端已接好，这里只管按钮。
   * 进度直接读服务端 `install`（percent / message / error），前端不算。
   */
  const onnxRow = (key, label, hint, spec, ops) => {
    const install = spec?.install || {}
    const running = Boolean(install.running)
    const isBusy = busy === key || running
    const bytes = spec?.usage?.bytes || 0
    const sizeText = bytes > 0 ? ` · 已占 ${(bytes / 1048576).toFixed(0)} MB` : ''
    const statusText = running
      ? (install.message || '安装中…') + (install.total > 0 ? ` ${install.percent || 0}%` : '')
      : install.error ? `失败：${install.error}`
        : spec?.ready ? `已装好${sizeText}` : '未安装'
    return h('div', {
      key,
      style: {
        border: '1px solid var(--border, rgba(128,128,128,.22))',
        borderRadius: 10, padding: '10px 12px', marginBottom: 8,
        display: 'flex', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap',
      },
    },
      h('div', { style: { flex: '1 1 320px', minWidth: 0 } },
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('b', { style: { fontSize: 13 } }, label),
          h('span', {
            style: {
              fontSize: 11, padding: '1px 7px', borderRadius: 999,
              border: '1px solid var(--border, rgba(128,128,128,.3))',
              opacity: running ? 0.95 : (spec?.ready ? 0.95 : 0.55),
            },
          }, statusText),
        ),
        h('div', { style: { fontSize: 11, opacity: 0.6, marginTop: 3, wordBreak: 'break-all' } }, hint),
        running && install.total > 0
          ? h('div', {
            style: {
              marginTop: 6, height: 4, borderRadius: 2,
              background: 'var(--border, rgba(128,128,128,.2))', overflow: 'hidden',
            },
          }, h('div', {
            style: {
              height: '100%', width: `${install.percent || 0}%`,
              background: 'var(--accent, #4a90d9)', transition: 'width .4s',
            },
          }))
          : null,
      ),
      h('div', { style: { marginLeft: 'auto', display: 'flex', gap: 6, flexWrap: 'wrap' } },
        running
          ? h('button', {
            type: 'button', className: 'roost-btn', disabled: busy === key,
            onClick: () => call(ops.cancel, {}, '已取消', key),
          }, '取消')
          : h('button', {
            type: 'button', className: 'roost-btn', disabled: isBusy,
            onClick: () => call(ops.install, {}, `开始下载${label}（可能要等一会儿）`, key),
          }, spec?.ready ? '重新安装' : '一键安装'),
        spec?.ready && !running
          ? h('button', {
            type: 'button', className: 'roost-btn', disabled: isBusy,
            onClick: () => {
              if (!window.confirm(`卸载${label}？\n\n用到它的功能会退回原样（本地向量/重排关掉），数据本身不会丢。`)) return
              call(ops.uninstall, {}, `已卸载${label}`, key)
            },
          }, '卸载')
          : null,
      ),
    )
  }

  if (err && !st) {
    return h(Sec, { n: '01', title: '功能包' },
      h('p', { style: { fontSize: 12.5, opacity: 0.8 } }, err),
      h('button', { type: 'button', className: 'roost-btn', onClick: load }, '重试'),
    )
  }
  if (!st) return h('div', { style: { padding: 16, fontSize: 12.5, opacity: 0.7 } }, '正在读依赖状态…')

  const packages = st.packages || {}
  const groups = {}
  for (const [name, p] of Object.entries(packages) as [string, any][]) {
    const g = (p && p.group) || 'misc'
    if (!groups[g]) groups[g] = []
    groups[g].push([name, p])
  }

  const card = (name, p) => {
    const src = depSourceOf(p)
    const installing = st.installing && st.installing.name === name
    /** ffmpeg 特殊：包在但二进制不在，也算「不能安装来完成」——要重装 */
    const needReinstall = name === '@ffmpeg-installer/ffmpeg' && !p.available
    const canInstall = !p.found || needReinstall
    const isBusy = busy === name || Boolean(installing)
    return h('div', {
      key: name,
      style: {
        border: '1px solid var(--border, rgba(128,128,128,.22))',
        borderRadius: 10, padding: '10px 12px', marginBottom: 8,
        display: 'flex', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap',
      },
    },
      h('div', { style: { flex: '1 1 230px', minWidth: 0 } },
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('b', { style: { fontSize: 13 } }, name),
          h('span', {
            style: {
              fontSize: 11, padding: '1px 7px', borderRadius: 999,
              border: '1px solid var(--border, rgba(128,128,128,.3))',
              opacity: src.kind === 'off' ? 0.55 : 0.95,
            },
          }, src.text),
        ),
        h('div', { style: { fontSize: 12, opacity: 0.75, marginTop: 4 } }, p.desc || ''),
        h('div', { style: { fontSize: 11, opacity: 0.55, marginTop: 2 } },
          [p.size, p.range ? `版本 ${p.range}` : ''].filter(Boolean).join(' · ')),
        p.found && p.found.kind !== 'shared'
          ? h('div', { style: { fontSize: 11, opacity: 0.6, marginTop: 3 } }, `位置：${p.found.dir || ''}`)
          : null,
        p.system
          ? h('div', { style: { fontSize: 11, opacity: 0.6, marginTop: 3 } }, `系统 PATH 里已有：${p.system}`)
          : null,
        /**
         * 来源说明：用户最常问的两句是「npm 装不上还有别的办法吗」和
         * 「为什么 ffmpeg 不能也内置」。直接把答案写在卡片上。
         */
        h('div', { style: { fontSize: 11, opacity: 0.5, marginTop: 3, lineHeight: 1.6 } },
          name === '@ffmpeg-installer/ffmpeg'
            ? 'npm 装不上时会引导用系统 ffmpeg；这个包不进内置镜像（8 个平台子包、上百 MB）'
            : 'npm 装不上时会自动改用市场内置包，不需要 npm'),
      ),
      h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', marginLeft: 'auto', flexWrap: 'wrap' } },
        installing
          ? h('span', { style: { fontSize: 11.5, opacity: 0.75 } },
              `安装中 ${Math.round((st.installing.elapsedMs || 0) / 1000)}s`
              + (st.installing.step ? ` · ${st.installing.step}` : ''))
          : null,
        canInstall
          ? h('button', {
              type: 'button', className: 'roost-btn', disabled: isBusy,
              onClick: () => install(name),
            }, isBusy ? '处理中…' : (p.found ? '重新安装' : '安装'))
          : null,
        /**
         * ffmpeg 专属：系统里那份能用、又没有可执行文件时，允许直接采纳。
         *
         * 为什么不自动采纳：扩展是通过受管块里的 `ROOST_DEPS_DIR` 找
         * `<deps>/node_modules/@ffmpeg-installer/<plat>/ffmpeg.exe` 的，系统
         * PATH 上那份它看不见。让用户自己选，才不会出现「面板说好了、
         * 扩展说没装」。
         */
        p.system && !p.available
          ? h('button', {
              type: 'button', className: 'roost-btn', disabled: isBusy,
              onClick: () => install(name, { preferSystem: true }),
            }, '用系统那份')
          : null,
        p.removable
          ? h('button', {
              type: 'button', className: 'roost-btn', disabled: isBusy,
              onClick: () => remove(name),
            }, '卸载')
          : null,
      ),
    )
  }

  return h('div', null,
    h(Sec, {
      n: '01', title: '查找范围',
      right: h('button', {
        type: 'button', className: 'roost-btn', disabled: busy === 'scan', onClick: rescan,
      }, busy === 'scan' ? '扫描中…' : '重新扫描'),
    },
      h('div', { style: { fontSize: 12.5, lineHeight: 1.95, wordBreak: 'break-all' } },
        h('div', null,
          h('span', { style: { opacity: 0.7 } }, '共享依赖目录：'),
          h('code', { style: { fontSize: 11.5 } }, st.dir || '')),
        (st.dirs || []).map((d, i) => h('div', { key: `${d.kind}-${i}` },
          h('span', { style: { opacity: 0.7 } }, `${d.label}：`),
          h('code', { style: { fontSize: 11.5 } }, d.dir || ''))),
      ),
      h('p', { style: { fontSize: 11.5, opacity: 0.6, marginTop: 6, lineHeight: 1.7 } },
        '装的只有一处（共享目录），但判断「有没有」会按上面的顺序找一遍：'
        + '扩展自带的那份、宿主自带的那份都算数，不会让你重复下载。'
        + '标着「由扩展 X 提供」的包不归这里管，删了会把那个扩展弄坏。'),
    ),
    /** 语音运行时只读展示；ONNX 那两项有自己的安装区块，不在这里（也别再跳语音页） */
    (st.runtimes || []).filter((r) => !String(r.id || '').startsWith('onnx')).length
      ? h(Sec, { n: '02', title: '语音运行时（只读）' },
          h('p', { style: { fontSize: 11.5, opacity: 0.6, margin: '0 0 8px', lineHeight: 1.7 } },
            '这两个目录装的是语音引擎，有各自的安装器和进度条。这里只让你看见'
            + '「本体一共装了什么」，装和卸请回「语音」页——两套 npm 同时接管会互相踩。'),
          (st.runtimes || []).filter((r) => !String(r.id || '').startsWith('onnx')).map((r) => h('div', {
            key: r.id,
            style: {
              border: '1px solid var(--border, rgba(128,128,128,.22))',
              borderRadius: 10, padding: '10px 12px', marginBottom: 8,
              display: 'flex', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap',
            },
          },
            h('div', { style: { flex: '1 1 230px', minWidth: 0 } },
              h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                h('b', { style: { fontSize: 13 } }, r.label || r.id),
                h('span', {
                  style: {
                    fontSize: 11, padding: '1px 7px', borderRadius: 999,
                    border: '1px solid var(--border, rgba(128,128,128,.3))',
                    opacity: r.exists ? 0.95 : 0.55,
                  },
                }, r.exists
                  ? `已装 ${r.packages.length}${r.packages.length >= 20 ? '+' : ''} 个包`
                  : '未安装'),
              ),
              h('div', { style: { fontSize: 11, opacity: 0.6, marginTop: 3, wordBreak: 'break-all' } }, r.dir || ''),
              r.exists
                ? h('div', { style: { fontSize: 11, opacity: 0.6, marginTop: 3, wordBreak: 'break-all' } },
                    r.packages.join('、') + (r.packages.length >= 20 ? ' …' : ''))
                : null,
            ),
            h('div', { style: { marginLeft: 'auto' } },
              h('button', {
                type: 'button', className: 'roost-btn', onClick: () => setTab?.('express'),
              }, '去语音页')),
          )),
        )
      : null,
    /** 本地 ONNX 能力：运行时 + 两个模型，各自安装/卸载/进度（不再误跳语音页） */
    st.onnx
      ? h(Sec, { n: '03', title: '本地智能（可选，按需安装）' },
          h('p', { style: { fontSize: 11.5, opacity: 0.6, margin: '0 0 10px', lineHeight: 1.7 } },
            '本地向量和重排的模型，不依赖任何外部 API。装好后到「记忆配置 → 召回预览与参数」'
            + '打开「本地向量 / 本地重排」开关才生效（默认关，不开零影响）。'
            + '运行时约 300 MB、embedding 模型约 450 MB、重排模型约 190 MB，按需装。'),
          onnxRow('onnx-runtime', 'ONNX 运行时',
            '推理引擎，两个本地模型的共同前置', st.onnx,
            { install: 'onnx.install', cancel: 'onnx.cancel', uninstall: 'onnx.uninstall' }),
          onnxRow('onnx-embed', '本地 embedding 模型（e5-small）',
            '中文向量；装好后在「记忆配置」开本地向量开关', st.onnx.model,
            { install: 'onnx.modelInstall', cancel: 'onnx.modelCancel', uninstall: 'onnx.modelUninstall' }),
          onnxRow('onnx-rerank', '本地重排模型（hs-rerank-1）',
            'cross-encoder；装好后在「记忆配置」开本地重排开关', st.onnx.rerankModel,
            { install: 'onnx.rerankInstall', cancel: 'onnx.rerankCancel', uninstall: 'onnx.rerankUninstall' }),
        )
      : null,
    ...DEP_GROUPS.filter(([g]) => (groups[g] || []).length).map(([g, label, hint], i) => {
      const list = groups[g]
      const missing = list.filter(([, p]) => !p.found).map(([n]) => n)
      return h(Sec, {
        key: g,
        n: String(i + 4).padStart(2, '0'),
        title: label,
        right: missing.length
          ? h('button', {
              type: 'button', className: 'roost-primary', disabled: busy === 'batch',
              onClick: () => installGroup(missing),
            }, busy === 'batch' ? '安装中…' : `安装全部 ${missing.length} 个`)
          : null,
      },
        h('p', { style: { fontSize: 11.5, opacity: 0.6, margin: '0 0 8px' } }, hint),
        list.map(([name, p]) => card(name, p)),
      )
    }),
  )
}

export { DepsTab }
