import { h, useEffect, useState } from './runtime.mjs'
import { API, FEEDBACK_GROUP, get } from './requests.mjs'
import { Sec } from './controls.mjs'
import { ModelBlock } from './model-settings.mjs'

/**
 * 关于：版本、仓库、许可、反馈群。
 *
 * 以前这些散在「更新」页和 README 里——用户想知道「我装的是哪个版本、
 * 这个项目能不能商用」，得翻三处。单独一页成本极低。
 */
function AboutTab({ toast }) {
  const [ver, setVer] = useState(null)
  useEffect(() => {
    get('/update/check').then((r) => setVer(r && r.ok !== false ? r : null)).catch(() => setVer(null))
  }, [])
  const copy = (t) => {
    try { navigator.clipboard?.writeText(t) } catch {}
    toast?.('已复制')
  }
  const row = (k, v) => h('div', { style: { display: 'flex', gap: 10, padding: '3px 0' } },
    h('span', { style: { minWidth: 88, opacity: 0.72 } }, k),
    h('span', null, v),
  )
  return h('div', null,
    h(Sec, { n: '01', title: '版本' },
      /**
       * 字段名是 `own`（运行中版本）/ `installed`（磁盘上那份），
       * 以前读的是 `current` / `version`——`updater.check()` 从来不返回
       * 这两个名字，于是这块永远显示「没读到」，而「最新版本」是好的
       * （那个字段确实叫 `latest`）。
       */
      row('当前版本', ver?.own || ver?.installed || '（没读到，稍后刷新）'),
      ver?.installed && ver?.own && ver.installed !== ver.own
        ? row('已装版本', `${ver.installed}（重启后生效）`)
        : null,
      ver?.latest ? row('最新版本', ver.latest + (ver.hasUpdate ? '（有新版，去「更新」页装）' : '（已是最新）')) : null,
    ),
    h(Sec, { n: '02', title: '仓库与许可' },
      row('GitHub', h('a', { href: 'https://github.com/roost-qq/dsh-roost', target: '_blank', rel: 'noreferrer' }, 'roost-qq/dsh-roost')),
      row('Gitee', h('a', { href: 'https://gitee.com/tdcq9594/dsh-roost', target: '_blank', rel: 'noreferrer' }, 'tdcq9594/dsh-roost')),
      /**
       * 许可两层现在**都是 AGPL-3.0-only**（2026-11-26 四仓统一迁移）。
       * 旧文案说「框架是另一套协议、禁止收费与商业使用」——那是早已作废的
       * 自写协议 v2.0，和现行事实相反，已删。AGPL 不禁止商用、不禁止收费，
       * 义务只是「改过的版本对外提供服务要公开源码」。
       */
      h('div', { className: 'roost-note' },
        'dsh-roost 与框架本体 qq-bot-roost 均以 AGPL-3.0-only 发布（OSI 认可的开源许可）：'
        + '可以免费使用、修改、再分发，也允许商业使用与收费；'
        + '改过的版本只要对外提供服务，就必须一并公开源码。这一层是把它接进 DSH 的插件。'),
    ),
    h(Sec, { n: '03', title: '交流反馈群' },
      h('div', { style: { display: 'flex', gap: 14, alignItems: 'flex-start', flexWrap: 'wrap' } },
        /**
         * 二维码走宿主路由读仓库里的图（随包发布），不内联进 client.js。
         * 白底是必要的：二维码图片本身透明，深色主题下会糊成一片。
         *
         * **只给宽、高留 auto**：这张是 QQ 的群分享卡片（1005×1305，竖版，
         * 上面还有群头像和群名），不是正方形二维码。以前写死 `width:168;
         * height:168` 会把它横压竖拉——定位方块变成椭圆，扫码成功率跟着掉，
         * 而「图糊了」看起来像图片质量问题，没人会想到是 CSS 比例。
         */
        h('img', {
          src: API + '/community-qr',
          alt: '交流群二维码',
          style: { width: 168, height: 'auto', borderRadius: 6, flex: '0 0 auto', background: '#fff' },
        }),
        h('div', { style: { minWidth: 200 } },
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
            h('span', null, `QQ 群 ${FEEDBACK_GROUP}`),
            h('button', { type: 'button', className: 'roost-btn', onClick: () => copy(FEEDBACK_GROUP) }, '复制群号'),
          ),
          h('div', { className: 'roost-note' }, '手机扫码进群；出问题先看「排障」页的日志，再来群里问。'),
        ),
      ),
    ),
  )
}

/** 模型：聊天用哪个、按聊天单独选、清单里有什么。原来是「设置」里最上面那块。 */
function ModelTab({ toast, currentChatId, config, saveCfg, chats = null, chatsErr = '', setupSt = null, status = null }) {
  return h(ModelBlock, { toast, currentChatId, config, saveCfg, chats, chatsErr, setupSt, status })
}

export { AboutTab, ModelTab }
