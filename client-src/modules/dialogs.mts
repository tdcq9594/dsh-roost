import { h } from './runtime.mjs'

/**
 * 工具权限弹窗：搜索 + 分组 + 四列勾选。
 *
 * 抽成独立组件而不是内联，是为了能单独渲染测试——
 * 内联的话它默认是关着的，测试永远看不到里面的内容，
 * 「弹窗打开后是不是空白」这种问题就只能靠肉眼发现。
 */
/**
 * 布尔配置开关：复用早就写好、但一直没接上的 `.roost-switch`。
 * 只有「开 / 关」用它；多选清单和二次确认勾选仍用原生 checkbox ——
 * 那两类不是开关，换成滑块反而会被误读成互斥项。
 */
function Switch({ on, disabled, title, label, onToggle }) {
  return h('button', {
    type: 'button', className: 'roost-switch', role: 'switch',
    'aria-checked': on ? 'true' : 'false',
    'aria-label': label || undefined,
    'data-on': on ? '1' : '0',
    disabled: !!disabled, title: title || undefined,
    onClick: () => onToggle(!on),
  })
}

/** 统一确认弹窗：替掉 window.confirm（原生框和面板是两套皮，webview 里还常受限）。 */
function ConfirmModal({ title, message, confirmText, danger, busy, onConfirm, onClose, extra }) {
  return h('div', { className: 'cap-modal', onClick: onClose },
    h('div', {
      className: 'cap-modal-b', style: { width: 'min(460px,100%)' },
      onClick: (e) => e.stopPropagation(),
    },
      h('div', { className: 'cap-modal-h' },
        h('span', { className: 't' }, title || '请确认'),
        h('button', { type: 'button', className: 'roost-btn', onClick: onClose }, '关闭'),
      ),
      h('div', {
        className: 'cap-modal-c',
        style: { whiteSpace: 'pre-wrap', fontSize: 12.5, lineHeight: 1.7 },
      }, message),
      /** 可选的表单区：L3 扩展要手打 id 二次确认，其余调用方不受影响 */
      extra || null,
      h('div', {
        className: 'cap-modal-s',
        style: {
          display: 'flex', gap: 8, justifyContent: 'flex-end',
          borderBottom: 0, borderTop: '1px solid var(--line-soft)',
        },
      },
        h('button', { type: 'button', className: 'roost-btn', onClick: onClose }, '取消'),
        h('button', {
          type: 'button', className: danger ? 'roost-btn' : 'roost-primary',
          disabled: !!busy, onClick: onConfirm,
        }, busy ? '处理中…' : (confirmText || '确定')),
      ),
    ),
  )
}

/** 整页弹窗：把低频但很长的页（接入向导）从页签栏里挪出来。 */
/**
 * 整页弹窗。
 *
 * `width` 可覆盖：正文类弹窗（接入、聊天记录）要 920px 才够排两列，
 * 而「问题反馈」是一段段清单，760px 更紧凑、一屏能扫完。
 */
function PageModal({ title, onClose, children, width = 'min(920px,100%)' }) {
  return h('div', { className: 'cap-modal', onClick: onClose },
    h('div', {
      className: 'cap-modal-b', style: { width },
      onClick: (e) => e.stopPropagation(),
    },
      h('div', { className: 'cap-modal-h' },
        h('span', { className: 't' }, title),
        h('button', { type: 'button', className: 'roost-btn', onClick: onClose }, '关闭'),
      ),
      h('div', { className: 'cap-modal-c' }, children),
    ),
  )
}

export { ConfirmModal, PageModal, Switch }
