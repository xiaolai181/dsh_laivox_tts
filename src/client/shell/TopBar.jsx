import React, { useEffect, useRef } from 'react'
import { Icon } from '../components/Icon.jsx'
import { BookSwitcher } from './BookSwitcher.jsx'
import { translate as t } from '../i18n/locale.mjs'
export function TopBar({ chapter, draftBookTitle, books, openBook, scene, setScene, tasks, activeTasks, pausedTasks, openQueue, openSettings, openRail }) {
  const tabs = useRef(null)
  const activeCount = Number.isFinite(activeTasks) ? activeTasks : (tasks ?? 0)
  const pausedCount = Number.isFinite(pausedTasks) ? pausedTasks : 0
  const totalCount = activeCount + pausedCount
  const taskLabel = totalCount === 0
    ? t('任务')
    : activeCount === 0 && pausedCount > 0
      ? t('{count} 暂停', { count: pausedCount })
      : t('{count} 进行中', { count: activeCount })
  const taskTitle = totalCount === 0
    ? t('任务')
    : activeCount > 0 && pausedCount > 0
      ? t('{active} 进行中 · {paused} 暂停', { active: activeCount, paused: pausedCount })
      : taskLabel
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
    <button className="lv-task-pill" onClick={openQueue} aria-label={t('任务')} title={taskTitle}>
      {totalCount > 0 && <i/>}<span className="lv-task-label">{taskLabel}</span>
      <span className="lv-task-compact" aria-hidden="true">{totalCount > 0 ? Math.min(totalCount, 99) + (totalCount > 99 ? '+' : '') : <Icon name="ListTodo"/>}</span>
    </button>
    <button className="lv-icon-button" aria-label={t('设置')} onClick={openSettings}><Icon name="Settings"/></button>
  </header>
}
