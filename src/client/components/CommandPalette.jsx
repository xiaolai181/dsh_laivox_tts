import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Icon } from './Icon.jsx'
import { workbenchFrame } from './frame.mjs'
import { translate as t } from '../i18n/locale.mjs'

export function CommandPalette({ open, close, setScene, openSheet, togglePlayback, playing, books, chapters, openBook, openChapter }) {
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const dialogRef = useRef(null)
  const inputRef = useRef(null)

  useEffect(() => {
    if (!open) return undefined
    const dialog = dialogRef.current
    const opener = document.activeElement
    if (dialog && !dialog.open) {
      const { workbench } = workbenchFrame(dialog)
      if (workbench?.dataset.skin) dialog.dataset.skin = workbench.dataset.skin
      if (workbench?.dataset.theme) dialog.dataset.theme = workbench.dataset.theme
      dialog.showModal()
    }
    setQuery('')
    setActiveIndex(0)
    const timer = setTimeout(() => inputRef.current?.focus(), 0)
    return () => {
      clearTimeout(timer)
      if (dialog?.open) dialog.close()
      if (opener?.isConnected) opener.focus()
    }
  }, [open])

  const items = useMemo(() => {
    const list = [
      { id: 'scene:library', group: t('工作台'), label: t('切换到书架'), run: () => setScene('library') },
      { id: 'scene:listen', group: t('工作台'), label: t('切换到收听'), run: () => setScene('listen') },
      { id: 'scene:studio', group: t('工作台'), label: t('切换到编导台'), run: () => setScene('studio') },
      { id: 'scene:quick', group: t('工作台'), label: t('切换到快速配音'), run: () => setScene('quick') },
      { id: 'scene:voices', group: t('工作台'), label: t('打开音色库'), run: () => setScene('voices') },
      { id: 'sheet:queue', group: t('面板'), label: t('查看任务队列'), run: () => openSheet('queue') },
      { id: 'sheet:settings', group: t('面板'), label: t('打开设置'), run: () => openSheet('settings') },
      { id: 'sheet:guide', group: t('面板'), label: t('打开使用说明'), run: () => openSheet('settings', 'guide') },
      { id: 'player:toggle', group: t('播放'), label: playing ? t('暂停朗读') : t('开始或继续朗读'), run: () => togglePlayback() },
    ]
    for (const book of (books ?? []).slice(0, 20)) {
      list.push({ id: `book:${book.id}`, group: t('书籍'), label: book.title, run: () => openBook(book.id) })
    }
    for (const row of (chapters ?? []).slice(0, 30)) {
      list.push({ id: `chapter:${row.id}`, group: t('章节'), label: `${row.ordinal ? `${row.ordinal}. ` : ''}${row.title}`, run: () => openChapter(row.id) })
    }
    const term = query.trim().toLowerCase()
    if (!term) return list
    return list.filter(item => item.label.toLowerCase().includes(term) || item.group.toLowerCase().includes(term))
  }, [query, playing, books, chapters])

  useEffect(() => {
    setActiveIndex(current => items.length ? Math.min(current, items.length - 1) : 0)
  }, [items.length])

  function execute(item) {
    if (!item) return
    close()
    item.run()
  }

  function onKeyDown(event) {
    event.stopPropagation()
    if (event.key === 'Escape') {
      event.preventDefault()
      close()
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex(current => items.length ? (current + 1) % items.length : 0)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex(current => items.length ? (current - 1 + items.length) % items.length : 0)
      return
    }
    if (event.key === 'Enter' && items.length) {
      event.preventDefault()
      execute(items[activeIndex] ?? items[0])
    }
  }

  if (!open) return null

  return <dialog ref={dialogRef} className="lv-ui lv-overlay lv-overlay-confirm lv-palette-dialog" aria-label={t('命令面板')}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); close() }}
    onClick={event => { if (event.target === event.currentTarget) close() }}
    onKeyDown={onKeyDown}>
    <section className="lv-overlay-body lv-palette">
      <div className="lv-palette-input">
        <Icon name="Search"/>
        <input ref={inputRef} value={query} onChange={event => { setQuery(event.target.value); setActiveIndex(0) }}
          placeholder={t('搜索页面、操作、书籍或章节…')} aria-label={t('搜索命令')}/>
        <button type="button" className="lv-subtle" onClick={close} aria-label={t('关闭')}><Icon name="X"/></button>
      </div>
      <ul className="lv-palette-list" role="listbox" aria-label={t('命令结果')}>
        {items.length === 0 && <li className="lv-muted">{t('没有匹配的命令。')}</li>}
        {items.slice(0, 24).map((item, index) => (
          <li key={item.id}>
            <button type="button" role="option" aria-selected={index === activeIndex}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => execute(item)}>
              <small>{item.group}</small>
              <span>{item.label}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  </dialog>
}
