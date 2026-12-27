const React = require('react')
const { useState, useEffect, useCallback, useRef } = React
const h = React.createElement
/**
 * 触屏设备（dsh-go WebView / 手机浏览器）一律用底部弹窗做下拉。
 *
 * 自定义 Dropdown 靠 JS 算 fixed 坐标 + document.mousedown 关闭 + scroll
 * 重定位；WebView 里布局视口与可视视口可能不一致，弹层会落到屏外，
 * 用户看到的就是「点了没反应」（2026-11-29 dsh-go「正在看」下拉反馈）。
 * 桌面仍保留自定义弹层与圆角设计。
 */
const COARSE_POINTER = (() => {
  const mm = typeof window !== 'undefined' ? window.matchMedia : null
  if (typeof mm !== 'function') return false
  try {
    return Boolean(mm.call(window, '(pointer: coarse)').matches
      || mm.call(window, '(hover: none)').matches)
  } catch {
    return false
  }
})()
/** 底部弹窗滚动锁：引用计数，多个下拉不会互相解锁 */
let sheetLockCount = 0
function lockBodyScroll(on) {
  if (typeof document === 'undefined') return
  sheetLockCount = Math.max(0, sheetLockCount + (on ? 1 : -1))
  const body = typeof document.querySelector === 'function' ? document.querySelector('.roost-scroll-body') : null
  if (!body) return
  if (sheetLockCount > 0) body.classList.add('is-locked')
  else body.classList.remove('is-locked')
}
const inject = ['slots']
const PANEL_ID = 'roost'

export { COARSE_POINTER, PANEL_ID, React, h, inject, lockBodyScroll, useCallback, useEffect, useRef, useState }
