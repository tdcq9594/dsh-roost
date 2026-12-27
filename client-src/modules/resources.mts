import { h, useCallback, useRef, useState } from './runtime.mjs'
import { get, post } from './requests.mjs'

// 每个面板实例独立。重试与切页用同一把锁，失败后也允许下一次请求。
function useOnce() {
  const pending = useRef(new Map())
  return useCallback((key, fn) => {
    const jobs = pending.current
    if (!jobs.has(key)) {
      const job = Promise.resolve().then(fn).finally(() => jobs.delete(key))
      jobs.set(key, job)
      // 后台预取不由事件处理器等待。请求的业务错误仍由各 loader 展示。
      job.catch(() => {})
    }
    return jobs.get(key)
  }, [])
}

const CONFIG_TABS = new Set([
  'config', 'security', 'caps', 'her', 'express', 'stickers', 'groupchat', 'model',
  'memory', 'backup', 'mood', 'talk', 'awake', 'autotelic', 'ch-home', 'ch-policy',
])
const CHANNEL_CHAT_TABS = new Set(['groupadmin', 'ch-home', 'ch-policy', 'ch-api', 'ch-post'])

function resourceNotice(label, error, retry, busy = false) {
  return h('div', {
    className: 'roost-resource', role: error ? 'alert' : 'status', 'aria-busy': busy || !error,
  },
    h('span', null, error ? label + '读取失败：' + error : '正在读取' + label + '…'),
    error ? h('button', {
      type: 'button', className: 'roost-btn', onClick: retry, disabled: busy,
      'aria-label': '重新读取' + label,
    }, busy ? '重试中…' : '重试') : null)
}

function isConfig(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

function usePanelConfig() {
  // 配置与版本号属于同一个快照，不能先后写入两个 state。
  const [snapshot, setSnapshot] = useState(null)
  const [configError, setConfigError] = useState('')
  const epoch = useRef(0)
  const config = snapshot?.config ?? null
  const configRev = snapshot?.revision ?? ''
  const applySnapshot = useCallback(r => {
    if (!isConfig(r.config)) return false
    epoch.current++
    setSnapshot({ config: r.config, revision: String(r.revision || '') })
    setConfigError('')
    return true
  }, [])

  const loadConfig = useCallback(async () => {
    const seq = ++epoch.current
    setConfigError('')
    const r = await get('/config')
    // 在途读取不能覆盖刚保存的配置或 409 带回的新版本。
    if (seq !== epoch.current) return
    if (r.ok === false || r.httpStatus >= 400 || !applySnapshot(r)) {
      setConfigError(String(r.message || '没有收到有效的配置对象'))
    }
  }, [applySnapshot])

  // 首次接入只提交向导明确指定的字段，不依赖完整快照。
  const saveSetup = useCallback(async patch => {
    const r = await post('/config?mode=patch', patch)
    if (r.ok !== false && r.httpStatus < 400) applySnapshot(r)
    return r
  }, [applySnapshot])
  const notReady = () => ({ ok: false, message: '配置尚未读完，请读取成功后再保存' })
  const saveCfg = useCallback(async patch => config ? saveSetup(patch) : notReady(), [config, saveSetup])
  const saveAll = useCallback(async full => {
    if (!config || !isConfig(full)) return notReady()
    const r = await post('/config?mode=full', { ...full, __revision: configRev })
    if (r.httpStatus === 409) {
      applySnapshot(r)
      return { ...r, ok: false }
    }
    if (r.ok === false || r.httpStatus >= 400) return { ...r, ok: false }
    if (!applySnapshot(r)) return { ok: false, message: '未收到保存后的配置，请核对后重试' }
    return r
  }, [config, configRev, applySnapshot])

  return { config, configError, loadConfig, saveCfg, saveAll, saveSetup }
}

export { CHANNEL_CHAT_TABS, CONFIG_TABS, resourceNotice, useOnce, usePanelConfig }
