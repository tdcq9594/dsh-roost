import { API } from './requests.mjs'

/* ---------------- 人物 / 备份（2.3） ---------------- */

/**
 * 导出整包：记忆页与备份页共用一份，别让两处按钮走出两条逻辑。
 * 浏览器只能靠 <a download> 落盘；失败要说清原因，
 * 不能静默吞掉再弹「备份已导出」。
 */
const downloadBackupZip = async (toast, reload) => {
  try {
    const res = await fetch(API + '/backup/export')
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const blob = await res.blob()
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'dsh-roost-backup.zip'
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => { try { URL.revokeObjectURL(url) } catch {} }, 1000)
    toast('备份已导出')
    if (reload) reload()
  } catch (e) {
    toast('导出失败：' + e.message)
  }
}

export { downloadBackupZip }
