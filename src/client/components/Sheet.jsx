import { displayText, isDeferredText, translate as t } from '../i18n/locale.mjs'
import React, { useId, useLayoutEffect, useRef } from 'react'
import { Icon } from './Icon.jsx'
import { notePackOpened } from '../workbench/packLink.mjs'

const FOCUSABLE = 'button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),a[href],[tabindex]:not([tabindex="-1"])'

// A side panel inside the workbench, between the top bar and the transport
// dock. It is not modal: the dock, the chapter and the top bar stay usable, so
// opening settings or the task list never interrupts listening. Destructive
// confirmations still use the modal Decision dialog.
export function Sheet({ title, close, children, className = '', suspended = false, autoFocus = true, onEscape = null, inlineNotice = null, onDismissNotice = null }) {
  const node = useRef(null)
  const closing = useRef(close)
  const escapeHandler = useRef(onEscape)
  const wasSuspended = useRef(false)
  const label = useId()
  closing.current = close
  escapeHandler.current = onEscape
  useLayoutEffect(() => {
    const sheet = node.current
    const opener = document.activeElement
    const first = sheet.querySelector('[autofocus]') ?? sheet.querySelector('.lv-sheet-body ' + FOCUSABLE.split(',').join(',.lv-sheet-body '))
    if (!suspended && autoFocus) (first ?? sheet).focus({ preventScroll: true })
    return () => {
      // Only hand focus back when it was still inside the panel; a listener who
      // moved on to the dock keeps their place.
      const current = document.activeElement
      if (opener?.isConnected && (!current || current === document.body || sheet.contains(current))) opener.focus({ preventScroll: true })
    }
  }, [])
  useLayoutEffect(() => {
    const sheet = node.current
    if (!sheet) return
    sheet.inert = suspended
    if (wasSuspended.current && !suspended) {
      const first = sheet.querySelector('[autofocus]') ?? sheet.querySelector('.lv-sheet-body ' + FOCUSABLE.split(',').join(',.lv-sheet-body '))
      ;(first ?? sheet).focus({ preventScroll: true })
    }
    wasSuspended.current = suspended
  }, [suspended])
  function keyDown(event) {
    if (event.key !== 'Escape' || event.defaultPrevented || event.target.closest?.('[popover]')) return
    if (typeof escapeHandler.current === 'function' && escapeHandler.current(event) === false) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    event.preventDefault()
    event.stopPropagation()
    closing.current()
  }
  const structured = inlineNotice && typeof inlineNotice === 'object' && !isDeferredText(inlineNotice) ? inlineNotice : null
  const noticeText = structured ? structured.text : inlineNotice
  const hasNoticeAction = Boolean(structured?.label && (typeof structured.run === 'function' || typeof structured.href === 'string'))
  return <aside ref={node} className={'lv-sheet ' + className + (suspended ? ' lv-sheet-suspended' : '')} role="dialog" aria-modal="false" aria-hidden={suspended ? 'true' : undefined} aria-labelledby={label} tabIndex={-1} onKeyDown={keyDown}>
    <header className="lv-sheet-head"><h2 id={label}>{title}</h2><button type="button" className="lv-icon-button" onClick={close} aria-label={t("关闭")}><Icon name="X"/></button></header>
    {noticeText && <div className="lv-sheet-notice" role="status" aria-live="polite">
      <span>{displayText(noticeText)}</span>
      {hasNoticeAction && typeof structured.href === 'string' && <a href={structured.href} target="_blank" rel="noopener noreferrer" onPointerEnter={() => structured.onPrepare?.()} onFocus={() => structured.onPrepare?.()} onClick={() => { if (structured.packLink || structured.href.includes('#h=')) notePackOpened(); onDismissNotice?.() }}>{displayText(structured.label)}</a>}
      {hasNoticeAction && typeof structured.run === 'function' && <button type="button" onClick={() => { onDismissNotice?.(); structured.run?.() }}>{displayText(structured.label)}</button>}
      {onDismissNotice && <button type="button" className="lv-toast-close" aria-label={t('关闭提示')} onClick={() => onDismissNotice()}>×</button>}
    </div>}
    <div className="lv-sheet-body">{children}</div>
  </aside>
}
