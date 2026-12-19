import React, { useEffect, useRef } from 'react'
import { Icon } from '../components/Icon.jsx'
import { BookSwitcher } from './BookSwitcher.jsx'
import { translate as t } from '../i18n/locale.mjs'
export function TopBar({ chapter, draftBookTitle, books, openBook, scene, setScene, tasks, openQueue, openSettings, openRail }) {
  const tabs = useRef(null)
  useEffect(() => {
    const selected = tabs.current?.querySelector('[aria-selected=true]')
    selected?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
  }, [scene])
  return <header className="lv-top">
    <button className="lv-rail-toggle lv-icon-button" aria-label={t('目录')} onClick={openRail}><Icon name="Menu"/></button>
    <div className="lv-brand"><span className="lv-mark"><Icon name="AudioLines"/></span><strong>LaiVox</strong></div>
    <div className="lv-book-switcher"><BookSwitcher chapter={chapter} draftBookTitle={draftBookTitle} books={books} openBook={openBook} openLibrary={() => setScene('library')}/></div>
    <nav ref={tabs} className="lv-scene-tabs" role="tablist" aria-label={t('工作台')} tabIndex={0}
      onKeyDown={event => {
        if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
        const items = [...event.currentTarget.querySelectorAll('[role=tab]')]
        const index = items.findIndex(item => item.getAttribute('aria-selected') === 'true')
        const next = items[index + (event.key === 'ArrowRight' ? 1 : -1)]
        if (!next) return
        event.preventDefault()
        next.click()
        next.focus()
      }}>
      {[['library','书架'],['listen','收听'],['studio','编导台'],['quick','快速配音'],['voices','音色库']].map(([value,label]) => <button role="tab" key={value} aria-selected={scene===value} onClick={() => setScene(value)}>{t(label)}</button>)}
    </nav>
    <button className="lv-task-pill" onClick={openQueue} aria-label={t('任务')} title={tasks > 0 ? t('{count} 个任务', { count: tasks }) : t('任务')}>
      {tasks > 0 && <i/>}<span className="lv-task-label">{tasks > 0 ? t('{count} 个任务', { count: tasks }) : t('任务')}</span>
      <span className="lv-task-compact" aria-hidden="true">{tasks > 0 ? Math.min(tasks, 99) + (tasks > 99 ? '+' : '') : <Icon name="ListTodo"/>}</span>
    </button>
    <button className="lv-icon-button" aria-label={t('设置')} onClick={openSettings}><Icon name="Settings"/></button>
  </header>
}
