import { displayText, deferText, translate as t } from '../i18n/locale.mjs'
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { explain, formatBytes, get, post, uploadArchive } from '../api.mjs'
import { downloadsSnapshot, downloadArchiveFile, resolveBookComplianceTier, resolveLaivoxArchiveTier, startStemsExportDownload, stemsExportKey, subscribeDownloads } from '../workbench/downloads.mjs'
import { roleColor } from '../stage/roleColor.mjs'
import { Popover } from '../components/Popover.jsx'
import { Icon } from '../components/Icon.jsx'
import { StorageUsage } from '../components/Metrics.jsx'
import { rovingIndex } from '../studio/roving.mjs'
import { ChapterReview, cutLabels } from './ChapterReview.jsx'
import { nextShelfDetailOnResize } from './shelfLayout.mjs'
import { resolveEngineLabel } from '../../domain/role-voice-resolve.mjs'

function exportText(state) {
  if (!state) return ''
  if (state.state === 'running') return t("正在导出 {v1}/{v2} 章（{v3}）", { v1: Number(state.done) || 0, v2: Number(state.total) || 0, v3: formatBytes(state.bytes) })
  if (state.state === 'done') return t("导出完成 · {v1}", { v1: formatBytes(state.bytes) })
  if (state.state === 'cancelled') return t('导出已取消')
  return t("导出失败{v1}", { v1: state.error ? '：' + displayText(state.error) : '' })
}

const chapterKey = chapter => chapter.offset + ':' + chapter.count
const EXPORT_PREFS_KEY = 'lv-export-prefs'
const DEFAULT_EXPORT_PREFS = { format: 'mp3', mode: 'zip', subtitles: 'none', speakers: false }

function loadExportPrefs() {
  try {
    const raw = globalThis.localStorage?.getItem?.(EXPORT_PREFS_KEY)
    if (!raw) return DEFAULT_EXPORT_PREFS
    const parsed = JSON.parse(raw)
    return {
      format: parsed?.format === 'wav' ? 'wav' : 'mp3',
      mode: parsed?.mode === 'single' ? 'single' : 'zip',
      subtitles: 'none',
      speakers: false,
    }
  } catch { return DEFAULT_EXPORT_PREFS }
}

function saveExportPrefs(cfg) {
  try {
    globalThis.localStorage?.setItem?.(EXPORT_PREFS_KEY, JSON.stringify({
      format: cfg.format,
      mode: cfg.mode,
      subtitles: cfg.subtitles,
      speakers: cfg.speakers,
    }))
  } catch { /* ignore storage restrictions */ }
}

export function ImportPreview({ entry, close, openBook, refresh, published, decide }) {
  const [data, setData] = useState(entry.data)
  const [exclude, setExclude] = useState(() => new Set((entry.data.chapters ?? []).filter(c => c.excluded).map(chapterKey)))
  const dataRef = useRef(data)
  const excludeRef = useRef(exclude)
  dataRef.current = data
  excludeRef.current = exclude
  const [duplicate, setDuplicate] = useState(null)
  const [busy, setBusy] = useState(false)
  const [reviewCanLeave, setReviewCanLeave] = useState(false)
  const [message, setMessage] = useState('')
  const [encoding, setEncoding] = useState(data.encoding)
  const [split, setSplit] = useState(data.split)
  const [page, setPage] = useState(0)
  const [filter, setFilter] = useState('all')
  const [focused, setFocused] = useState(null)
  const [renamingBook, setRenamingBook] = useState(false)
  const [bookTitleDraft, setBookTitleDraft] = useState(data.title)
  const [targetChars, setTargetChars] = useState(5000)
  const [selectedOffset, setSelectedOffset] = useState(() => {
    const first = (entry.data.chapters ?? []).find(c => !c.excluded) ?? entry.data.chapters?.[0]
    return first ? first.offset : null
  })
  const [renamingChapter, setRenamingChapter] = useState(false)
  const [chapterTitleDraft, setChapterTitleDraft] = useState('')
  const [previewState, setPreviewState] = useState({ loading: false, data: null, error: false })
  const previewCache = useRef(new Map())
  const pending = useRef(false)

  function updateExclude(next) {
    excludeRef.current = next
    setExclude(next)
  }

  function update(next) {
    const previous = dataRef.current
    const prevExclude = excludeRef.current
    const merged = Object.hasOwn(next, 'matchedBook') ? next : { ...next, matchedBook: previous.matchedBook }
    dataRef.current = merged
    setData(merged)
    setBookTitleDraft(merged.title)
    if (next.revision !== previous.revision) {
      setPage(0)
      setRenamingBook(false)
      setRenamingChapter(false)
      if (next.encoding !== previous.encoding) {
        updateExclude(new Set((next.chapters ?? []).filter(c => c.excluded).map(chapterKey)))
        if (prevExclude.size > 0) setMessage(deferText(() => t('编码已切换，请重新确认要跳过的章节。')))
      } else {
        const nextChapters = next.chapters ?? []
        const prevKeys = new Set((previous.chapters ?? []).map(chapterKey))
        const nextKeys = new Set(nextChapters.map(chapterKey))
        const kept = new Set([...prevExclude].filter(key => nextKeys.has(key)))
        for (const ch of nextChapters) {
          const k = chapterKey(ch)
          if (ch.excluded && !prevKeys.has(k)) kept.add(k)
        }
        updateExclude(kept)
        if (kept.size < prevExclude.size) setMessage(deferText(() => t('部分章节范围已变动，请确认待导入列表。')))
      }
      setDuplicate(null)
      setFocused(null)
    }
  }

  async function reloadPreview() {
    const result = await get('import/preview', { id: data.id, session: entry.session })
    update(result)
    return result
  }

  async function perform(action, fields) {
    if (pending.current || busy) return
    pending.current = true
    setBusy(true)
    setMessage('')
    try {
      const { instantListen, ...payload } = fields ?? {}
      const result = await post('import/action', { id: data.id, session: entry.session, action, ...payload })
      if (['reparse', 'rename-book', 'rename-chapter', 'toggle-exclude', 'split-by-chars'].includes(action)) {
        update(result)
        if (action === 'reparse' || action === 'split-by-chars') setFocused(null)
        if (action === 'rename-book') setRenamingBook(false)
        if (action === 'rename-chapter') {
          previewCache.current.clear()
          setRenamingChapter(false)
        }
      } else if (action === 'discard') {
        close(); refresh()
      } else if (result.duplicate) setDuplicate(result.duplicate)
      else { close(); refresh(); published?.(); await openBook(result.id, { instantListen: Boolean(instantListen) }) }
    } catch (error) {
      if (error.message === 'VERSION_CONFLICT') {
        try { await reloadPreview(); setMessage(deferText(() => t('预览已更新，请确认后再导入。'))) }
        catch (reloadError) { setMessage(deferText(() => explain(reloadError))) }
      } else setMessage(deferText(() => explain(error)))
    }
    finally { pending.current = false; setBusy(false) }
  }

  const chapters = data.chapters ?? []
  const selectedChapter = chapters.find(ch => ch.offset === selectedOffset)
    ?? chapters.find(ch => !exclude.has(chapterKey(ch)))
    ?? chapters[0]
    ?? null

  useEffect(() => {
    if (!selectedChapter) {
      setPreviewState({ loading: false, data: null, error: false })
      return undefined
    }
    if (selectedChapter.offset !== selectedOffset) setSelectedOffset(selectedChapter.offset)
    const cacheKey = `${data.revision}:${selectedChapter.offset}`
    if (previewCache.current.has(cacheKey)) {
      setPreviewState({ loading: false, data: previewCache.current.get(cacheKey), error: false })
      return undefined
    }
    const abort = new AbortController()
    setPreviewState({ loading: true, data: null, error: false })
    get('import/chapter-preview', { id: data.id, session: entry.session, offset: selectedChapter.offset, maxChars: 500 }, abort.signal)
      .then(res => {
        if (abort.signal.aborted) return
        previewCache.current.set(cacheKey, res)
        setPreviewState({ loading: false, data: res, error: false })
      })
      .catch(() => {
        if (!abort.signal.aborted) setPreviewState({ loading: false, data: null, error: true })
      })
    return () => abort.abort()
  }, [data.id, data.revision, entry.session, selectedChapter?.offset])

  const selectedOrdinals = chapters.flatMap((chapter, i) => exclude.has(chapterKey(chapter)) ? [] : [i])
  const selectedCount = selectedOrdinals.length
  const auxSkipped = chapters.filter(ch => ch.aux && exclude.has(chapterKey(ch)))
  const showCharSplitBar = chapters.some(ch => ch.count > 12_000) || (chapters.length === 1 && chapters[0].count > 5000)
  const filteredChapters = chapters.filter(ch => {
    const skipped = exclude.has(chapterKey(ch))
    if (filter === 'included') return !skipped
    if (filter === 'long') return ch.count > 10_000
    if (filter === 'short') return ch.count < 300
    if (filter === 'excluded') return skipped
    return true
  })
  const pageCount = Math.max(1, Math.ceil(filteredChapters.length / 80))
  const safePage = Math.min(page, pageCount - 1)
  const publish = (force, appendToBook, instantListen = false) => perform('publish', {
    revision: data.revision,
    duplicate: force,
    ...(appendToBook ? { appendToBook } : {}),
    chapters: selectedOrdinals,
    instantListen,
  })
  const activeExcerpt = previewState.data?.excerpt ?? data.sample ?? ''

  return <section className="lv-preview" aria-label={t("导入预览")}>
    <div className="lv-heading">
      <div>
        <small className="lv-kicker">{t("导入预览")}</small>
        {renamingBook ? <form className="lv-inline lv-import-rename" onSubmit={e => {
          e.preventDefault()
          if (bookTitleDraft.trim()) void perform('rename-book', { title: bookTitleDraft, revision: data.revision })
        }}>
          <input aria-label={t("预览书名")} value={bookTitleDraft} maxLength={180} autoFocus disabled={busy}
            onChange={e => setBookTitleDraft(e.target.value)}/>
          <button type="submit" className="lv-primary" disabled={busy || !bookTitleDraft.trim()}>{t("保存")}</button>
          <button type="button" disabled={busy} onClick={() => { setRenamingBook(false); setBookTitleDraft(data.title) }}>{t("取消")}</button>
        </form> : <div className="lv-inline">
          <h1>{data.title}</h1>
          <button type="button" className="lv-subtle" disabled={busy} onClick={() => { setBookTitleDraft(data.title); setRenamingBook(true) }}>{t("改名")}</button>
        </div>}
        <small>{data.format.toUpperCase()} · {chapters.length}{" " + t("章")} · {t('将导入 {count} 章', { count: selectedCount })}</small>
      </div>
      <button onClick={close} disabled={busy && !reviewCanLeave}>{t("暂存稍后导入")}</button>
    </div>

    {showCharSplitBar && <div className="lv-import-toolbar" role="region" aria-label={t('按字数自动分章')}>
      <span>{t('检测到长篇未分章内容，可按字数自动切分（不耗 AI）')}</span>
      <div className="lv-inline">
        <select aria-label={t("每章目标字数")} value={targetChars} disabled={busy} onChange={e => setTargetChars(Number(e.target.value))}>
          <option value={3000}>{t("约 3,000 字/章")}</option>
          <option value={5000}>{t("约 5,000 字/章（推荐）")}</option>
          <option value={10000}>{t("约 10,000 字/章")}</option>
        </select>
        <button type="button" disabled={busy} onClick={() => void perform('split-by-chars', { targetChars, revision: data.revision })}>{t("按字数分章")}</button>
      </div>
    </div>}

    {auxSkipped.length > 0 && <div className="lv-import-aux-bar" role="status">
      <span>{t('已自动跳过 {count} 页辅助内容（封面/目录/版权等）', { count: auxSkipped.length })}</span>
      <div className="lv-inline">
        <button type="button" className="lv-link" disabled={busy} onClick={() => {
          const next = new Set(exclude)
          for (const ch of auxSkipped) next.delete(chapterKey(ch))
          updateExclude(next)
        }}>{t("全部还原")}</button>
        <button type="button" className="lv-link" onClick={() => { setFilter(filter === 'excluded' ? 'all' : 'excluded'); setPage(0) }}>
          {filter === 'excluded' ? t('返回全部') : t('仅看已跳过')}
        </button>
      </div>
    </div>}

    <details className="lv-import-advanced" open={focused ? true : undefined}>
      <summary>{t("分章与正文复核")}</summary>
      {['txt', 'md', 'html'].includes(data.format) && <div className="lv-inline">
      <label>{t("编码") + " "}<select value={encoding} onChange={event => setEncoding(event.target.value)}>{['utf-8','utf-16le','utf-16be','gb18030','big5'].map(value => <option key={value}>{value}</option>)}</select></label>
      <label><input type="checkbox" checked={split} onChange={e => setSplit(e.target.checked)}/>{" " + t("自动分章")}</label>
      <button disabled={busy} onClick={() => perform('reparse', { encoding, split })}>{t("更新预览")}</button>
      {Array.isArray(data.encodingCandidates) && data.encodingCandidates.length > 1 && <small role="status">{t('检测到多种可能编码：{list}', { list: data.encodingCandidates.join(' / ') })}</small>}
      </div>}
      <ChapterReview data={data} session={entry.session} onUpdate={update} busy={busy} setBusy={setBusy} setReviewCanLeave={setReviewCanLeave} onError={setMessage}
        decide={decide} focused={focused} focus={setFocused} close={() => setFocused(null)}/>
    </details>
    {data.warnings?.includes('EPUB_TOC_FALLBACK') && <small role="status">{t("部分目录与正文不一致，已根据书内结构分章。")}</small>}
    {data.warnings?.includes('PDF_TOC_FALLBACK') && <small role="status">{t("部分目录与正文不一致，已根据排版与标题分章。")}</small>}
    {data.warnings?.includes('PDF_PARTIAL_IMAGE_PAGES') && <small role="status">{t("部分页面未检测到文字（可能是插图或扫描页），已自动跳过。")}</small>}
    {data.splitCount > 0 && <small role="status">{t("有 {v1} 章因超过 10 万字已自动拆分。", { v1: data.splitCount })}</small>}

    <div className="lv-import-filters" role="group" aria-label={t('筛选章节')}>
      {[
        ['all', t('全部') + ` (${chapters.length})`],
        ['included', t('待导入') + ` (${selectedCount})`],
        ['long', t('超长 (>1万字)')],
        ['short', t('极短 (<300字)')],
        ['excluded', t('已跳过') + ` (${chapters.length - selectedCount})`],
      ].map(([key, label]) => <button key={key} type="button" className="lv-chip-btn" aria-pressed={filter === key}
        onClick={() => { setFilter(key); setPage(0) }}>{label}</button>)}
    </div>

    <div className="lv-import-grid">
      <div className="lv-preview-list" aria-label={t("待导入章节")}>
        {filteredChapters.length === 0 && <small className="lv-muted" style={{ padding: '.6rem', display: 'block' }}>{t('当前筛选下没有章节。')}</small>}
        {filteredChapters.slice(safePage * 80, safePage * 80 + 80).map(chapter => {
          const key = chapterKey(chapter)
          const activePreview = selectedChapter?.offset === chapter.offset
          return <div className={'lv-import-item' + (activePreview ? ' is-selected' : '')} key={chapter.offset}>
            <input type="checkbox" aria-label={t("导入 {v1}", { v1: chapter.title })} disabled={busy} checked={!exclude.has(key)} onChange={event => {
              const next = new Set(exclude)
              if (event.target.checked) next.delete(key)
              else next.add(key)
              updateExclude(next)
            }}/>
            <button className="lv-link" type="button" disabled={busy} onClick={() => {
              setSelectedOffset(chapter.offset)
              setRenamingChapter(false)
            }}>{chapter.title}</button>
            <small>{chapter.aux ? t('辅助页') + ' · ' : cutLabels[chapter.kind] ? t(cutLabels[chapter.kind]) + ' · ' : ''}{chapter.count.toLocaleString()}{" " + t("字符")}</small>
          </div>
        })}
      </div>
      <div className="lv-import-preview-pane" aria-label={t("章节正文预览")}>
        {selectedChapter && <div className="lv-import-preview-head">
          {renamingChapter ? <form className="lv-inline lv-import-rename" onSubmit={e => {
            e.preventDefault()
            if (chapterTitleDraft.trim()) void perform('rename-chapter', { offset: selectedChapter.offset, title: chapterTitleDraft, revision: data.revision })
          }}>
            <input aria-label={t("新的章节名")} value={chapterTitleDraft} maxLength={180} autoFocus disabled={busy}
              onChange={e => setChapterTitleDraft(e.target.value)}/>
            <button type="submit" className="lv-primary" disabled={busy || !chapterTitleDraft.trim()}>{t("保存")}</button>
            <button type="button" disabled={busy} onClick={() => setRenamingChapter(false)}>{t("取消")}</button>
          </form> : <>
            <div>
              <strong>{selectedChapter.title}</strong>
              <small className="lv-muted"> · {selectedChapter.count.toLocaleString()}{" " + t("字符")}</small>
            </div>
            <div className="lv-inline">
              <button type="button" className="lv-subtle" disabled={busy} onClick={() => {
                setChapterTitleDraft(selectedChapter.title)
                setRenamingChapter(true)
              }}>{t("重命名本章")}</button>
              <button type="button" className="lv-subtle" disabled={busy} onClick={() => setFocused(selectedChapter)}>{t("调整本章切分")}</button>
            </div>
          </>}
        </div>}
        <blockquote aria-label={t("正文样例")}>
          {previewState.loading ? t('正在读取本章正文预览…') : activeExcerpt}
          {previewState.data?.truncated && <small className="lv-muted">{'\n' + t('（仅预览前 500 字，全文共 {count} 字）', { count: selectedChapter?.count?.toLocaleString() ?? '' })}</small>}
        </blockquote>
      </div>
    </div>
    <div className="lv-inline">
      {safePage > 0 && <button onClick={() => setPage(safePage - 1)}>{t("前 80 章")}</button>}
      {(safePage + 1) * 80 < filteredChapters.length && <button onClick={() => setPage(safePage + 1)}>{t("后 80 章")}</button>}
    </div>
    {message && <p role="alert">{displayText(message)}</p>}
    {!duplicate && data.matchedBook && <div className="lv-export" role="status">
      <span>{t("检测到书架已有同源书籍《{title}》（已有 {existing} 章，可追加 {count} 章新内容）", {
        title: data.matchedBook.title,
        existing: data.matchedBook.existingChapters,
        count: data.matchedBook.newChaptersCount,
      })}</span>
    </div>}
    <div className="lv-inline lv-import-actions">
      {duplicate ? <><span>{t("书架已有此文件")}</span><button disabled={busy} onClick={() => { close(); void openBook(duplicate) }}>{t("打开已有书")}</button><button disabled={busy} onClick={() => publish(true)}>{t("创建副本")}</button></>
        : data.matchedBook
          ? <>
            <button className="lv-primary" disabled={busy || selectedCount === 0} onClick={() => publish(false, data.matchedBook.id)}>{t("追加到《{title}》（保留角色与音频）", { title: data.matchedBook.title })}</button>
            <button disabled={busy || selectedCount === 0} onClick={() => publish(false)}>{t("作为新书导入")}</button>
          </>
          : <>
            <button className="lv-primary" disabled={busy || selectedCount === 0} onClick={() => publish(false, undefined, true)}>{t("导入并立即收听")}</button>
            <button disabled={busy || selectedCount === 0} onClick={() => publish(false, undefined, false)}>{t("导入") + " "}{selectedCount}{" " + t("章")}</button>
          </>}
      <button disabled={busy} onClick={() => { setMessage(''); reloadPreview().catch(error => setMessage(deferText(() => explain(error)))) }}>{t("重新读取")}</button>
      <button disabled={busy} onClick={() => perform('discard')}>{t("放弃导入")}</button>
    </div>
  </section>
}

function chapterState(chapter) {
  if (chapter.jobState === 'running' || chapter.jobState === 'queued') return [t('处理中'), 'lv-muted', 'run']
  if (chapter.jobState === 'paused') {
    if (chapter.jobAutoResume) return [t('自动重试中'), 'lv-muted', 'run']
    if (chapter.jobPause) return [t('需处理'), 'lv-warn', 'warn']
    if (chapter.jobError) return [t('失败'), 'lv-error', 'err']
    return [t('已暂停'), 'lv-muted', 'warn']
  }
  if (chapter.audioStatus === 'stale') return [t('待更新'), 'lv-warn', 'warn']
  if (chapter.audioStatus === 'accepted') return [t('已就绪'), 'lv-muted', 'ok']
  if (chapter.audioStatus === 'partial') return [t('部分完成'), 'lv-muted', 'warn']
  if (chapter.audioStatus === 'ready' || chapter.hasAudio) return [t('有音频'), 'lv-muted', 'ok']
  return null
}

export function LibraryView({ books, chapters, selectedBook, active, mode = 'books', split = false, openShelfDetail, closeShelfDetail, openBook,
  booksQuery, changeBooksQuery, chapterQuery, changeChapterQuery,
  selectShelfBook, openChapter, listenChapter, clearAudio, uploading, uploadState, cancelUpload, continueImport, importFile, onDropImportFile, create,
  batch, toggleBatch, selection, toggleChapter, selectRows, invertRows, clearSelection, selectBook, generateBatch, generateStaleBatch, recastSelected,
  exportState, exportFormat, setExportFormat, exportBook, cancelExport, confirmAudioDownload, renameBook, deleteBook,
  openBookNotes, openPresets, onArchiveImported, openSettings, unmappedEngines = [], disabled, append, options, engines = [], notify }) {
  const data = books.value
  const contents = chapters.value
  const rows = Array.isArray(contents) ? contents : []
  const listKey = rows.map(row => row.id).join(',')
  const activeRef = useRef(null)
  const contentsHeading = useRef(null)
  const moveToContents = useRef(false)
  const anchor = useRef(null)
  const prevSplit = useRef(split)
  const prevMode = useRef(mode)
  const returnBookId = useRef(null)
  const booksContainerRef = useRef(null)
  const [renaming, setRenaming] = useState(false)
  const [name, setName] = useState('')
  const [exportOpen, setExportOpen] = useState(false)
  const [audioTab, setAudioTab] = useState('book')
  const [backupOpen, setBackupOpen] = useState(false)
  const [manageOpen, setManageOpen] = useState(false)
  const [exportCfg, setExportCfg] = useState(() => ({ scope: 'all', from: 1, to: 1, ...loadExportPrefs() }))
  const updateExportCfg = patch => setExportCfg(prev => {
    const next = { ...prev, ...patch }
    saveExportPrefs(next)
    return next
  })
  const [exportPlan, setExportPlan] = useState(null)
  const [planError, setPlanError] = useState(false)
  const [planLoading, setPlanLoading] = useState(false)
  const stemsOpen = exportOpen && audioTab === 'stems'
  const bookExportOpen = exportOpen && audioTab === 'book'
  const [stemsCfg, setStemsCfg] = useState({ chapterId: '', mode: 'aligned', format: 'wav', allowPartial: false })
  const [stemsPlan, setStemsPlan] = useState(null)
  const [stemsLoading, setStemsLoading] = useState(false)
  const [stemsError, setStemsError] = useState('')
  const [archiveBusy, setArchiveBusy] = useState(false)
  const [archiveError, setArchiveError] = useState('')
  const [dragActive, setDragActive] = useState(false)
  const archiveInputRef = useRef(null)
  const downloads = useSyncExternalStore(subscribeDownloads, downloadsSnapshot)
  const book = selectedBook?.id
  const exportInfo = exportState && exportState.book === book ? exportState : null
  const selectedIdsKey = [...selection.keys()].sort().join(',')
  useEffect(() => {
    setRenaming(false); setName(''); setExportOpen(false); setAudioTab('book'); setBackupOpen(false); setManageOpen(false)
    setExportPlan(null); setPlanError(false)
    setStemsPlan(null); setStemsError(''); setStemsCfg(c => ({ ...c, chapterId: '' }))
    if (selectedBook?.chapters) setExportCfg(c => ({ ...c, from: 1, to: selectedBook.chapters }))
  }, [book, selectedBook?.chapters])
  useEffect(() => {
    if (!stemsOpen) return
    if (stemsCfg.chapterId && rows.some(row => row.id === stemsCfg.chapterId)) return
    const candidate = (active && rows.find(row => row.id === active)?.id)
      || rows.find(row => row.hasAudio)?.id
      || rows[0]?.id
      || ''
    if (candidate) setStemsCfg(c => ({ ...c, chapterId: candidate }))
  }, [stemsOpen, active, listKey])
  useEffect(() => {
    if (!stemsOpen || !stemsCfg.chapterId) return undefined
    const controller = new AbortController()
    setStemsLoading(true)
    setStemsError('')
    get('media/stems/plan', { chapterId: stemsCfg.chapterId, mode: stemsCfg.mode, format: stemsCfg.format }, controller.signal)
      .then(value => { if (!controller.signal.aborted) { setStemsPlan(value); setStemsError('') } })
      .catch(error => { if (!controller.signal.aborted) { setStemsPlan(null); setStemsError(deferText(() => explain(error))) } })
      .finally(() => { if (!controller.signal.aborted) setStemsLoading(false) })
    return () => controller.abort()
  }, [stemsOpen, stemsCfg.chapterId, stemsCfg.mode, stemsCfg.format])
  useEffect(() => {
    if (exportCfg.scope !== 'selected' || selectedIdsKey) return
    setExportCfg(prev => {
      if (prev.scope !== 'selected') return prev
      const next = { ...prev, scope: 'all' }
      saveExportPrefs(next)
      return next
    })
  }, [exportCfg.scope, selectedIdsKey])
  useEffect(() => {
    if (!bookExportOpen || !book) return undefined
    const controller = new AbortController()
    setPlanLoading(true)
    const params = {
      book,
      format: exportCfg.format,
      mode: exportCfg.mode,
      subtitles: 'none',
      speakers: '0',
      ...(exportCfg.scope === 'range' ? { from: exportCfg.from, to: exportCfg.to } : {}),
      ...(exportCfg.scope === 'selected' && selectedIdsKey ? { chapters: selectedIdsKey } : {}),
    }
    const timer = setTimeout(() => {
      get('media/export-plan', params, controller.signal)
        .then(value => { if (!controller.signal.aborted) { setExportPlan(value); setPlanError(false) } })
        .catch(() => { if (!controller.signal.aborted) { setExportPlan(null); setPlanError(true) } })
        .finally(() => { if (!controller.signal.aborted) setPlanLoading(false) })
    }, 350)
    return () => { clearTimeout(timer); controller.abort() }
  }, [bookExportOpen, book, exportCfg.format, exportCfg.mode, exportCfg.scope, exportCfg.from, exportCfg.to, exportCfg.subtitles, exportCfg.speakers, selectedIdsKey])
  async function saveName() {
    if (!name.trim()) return
    const saved = await renameBook(book, name)
    if (saved) { setRenaming(false); setName('') }
  }
  useEffect(() => {
    if (active) activeRef.current?.scrollIntoView({ block: 'nearest' })
  }, [active, contents])
  useEffect(() => {
    if (moveToContents.current && (mode === 'split' || mode === 'detail')) {
      moveToContents.current = false
      contentsHeading.current?.focus()
    }
  }, [book, mode])
  useEffect(() => {
    const wasSplit = prevSplit.current
    prevSplit.current = split
    if (wasSplit === split) return
    const keepDetail = nextShelfDetailOnResize({ wasSplit, isSplit: split, detail: mode === 'detail', batch, renaming })
    if (wasSplit && !split) {
      if (keepDetail && book) openShelfDetail?.()
      else closeShelfDetail?.()
    }
  }, [split, mode, batch, renaming, book])
  useEffect(() => {
    const wasMode = prevMode.current
    prevMode.current = mode
    if (wasMode === 'detail' && mode === 'books' && returnBookId.current) {
      const targetId = returnBookId.current
      returnBookId.current = null
      const buttons = [...(booksContainerRef.current?.querySelectorAll(':scope > button') ?? [])]
      buttons.find(button => button.dataset.bookId === targetId)?.focus()
    }
  }, [mode])
  useEffect(() => { anchor.current = null }, [book, batch, chapterQuery, listKey])
  function toggleAt(row, index, shift) {
    if (shift && anchor.current != null) {
      const from = Math.min(anchor.current, index)
      const to = Math.max(anchor.current, index)
      selectRows(rows.slice(from, to + 1), true)
      return
    }
    toggleChapter(row)
    anchor.current = index
  }
  const bookActions = book && <div className="lv-inline">
    <button disabled={disabled} onClick={append}>{t("添加章节")}</button>
    <button disabled={disabled} aria-pressed={batch} onClick={toggleBatch}>{batch ? t('结束选择') : t('批量选择')}</button>
    {/* Book-wide actions collapsed into 6 primary entries. */}
    <Popover label={t("书籍操作")} trigger={t("书籍操作")} placement="bottom-end">{close => <div className="lv-menu lv-book-menu">
      <button disabled={disabled || exportInfo?.state === 'running'} onClick={() => {
        close(); setBackupOpen(false); setManageOpen(false); setAudioTab('book'); setExportOpen(open => !open)
      }}>{t("导出音频…")}</button>
      {openPresets && <button disabled={disabled} onClick={() => { close(); openPresets({ book, bookTitle: selectedBook.title }) }}>{t("配音方案与批量制作…")}</button>}
      {openBookNotes && <button disabled={disabled} onClick={() => { close(); openBookNotes({ book, bookTitle: selectedBook.title }) }}>{t("听书批注与摘录")}</button>}
      <button disabled={disabled || renaming} onClick={() => { close(); setName(selectedBook.title); setRenaming(true) }}>{t("重命名")}</button>
      <button disabled={disabled || archiveBusy} onClick={() => { close(); setExportOpen(false); setManageOpen(false); setBackupOpen(open => !open) }}>{t("备份与迁移…")}</button>
      <button className="lv-destructive" disabled={disabled} onClick={() => { close(); setExportOpen(false); setBackupOpen(false); setManageOpen(open => !open) }}>{t("清理与删除…")}</button>
    </div>}</Popover>
  </div>
  async function handleArchiveUpload(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || archiveBusy) return
    setArchiveBusy(true)
    setArchiveError('')
    try {
      const result = await uploadArchive(file)
      notify?.(deferText(() => result?.kind === 'cross-app-cast'
        ? t('已导入共享配音方案「{name}」', { name: result.preset?.name || '配音方案' })
        : t('已导入《{title}》（{chapters} 章）', { title: result.bookTitle || file.name, chapters: result.chapters ?? 0 })))
      onArchiveImported?.(result)
    } catch (error) {
      setArchiveError(deferText(() => explain(error)))
    } finally {
      setArchiveBusy(false)
    }
  }
  const booksPane = <>
    <div className="lv-inline">
      <input ref={archiveInputRef} type="file" accept=".zip,.lvproj.zip,.laivox,.json" hidden onChange={e => void handleArchiveUpload(e)}/>
      <Popover label={t('更多导入')} trigger={t('更多导入')} placement="bottom-start">
        {close => <div className="lv-menu">
          <button type="button" disabled={disabled || archiveBusy} onClick={() => { close(); archiveInputRef.current?.click() }}
            title={t('工程包不包含您的任何 API Key，安全可分享')}>
            {archiveBusy ? t('正在导入归档…') : t('导入书包或配音方案（.laivox / .lvproj.zip / JSON）')}
          </button>
        </div>}
      </Popover>
    </div>
    {archiveError && <small role="alert" className="lv-error">{displayText(archiveError)}</small>}
    {unmappedEngines.length > 0 && <div className="lv-export" role="status">
      <span>{t('导入工程中包含尚未添加的第三方配音平台：{list}', { list: unmappedEngines.map(u => `${u.roleName} (${u.engineKind})`).join('、') })}</span>
      {openSettings && <button type="button" className="lv-link" onClick={() => openSettings('custom-engines')}>{t('前往映射配置')}</button>}
    </div>}
    {(uploading || uploadState) && <div className="lv-upload-progress" role="status">
      <div className="lv-upload-steps">
        <span data-active={uploadState?.stage !== 'parsing' ? 'true' : undefined}>{t('1. 读取文件')}</span>
        <span>→</span>
        <span data-active={uploadState?.stage === 'parsing' ? 'true' : undefined}>{t('2. 解析结构与分章')}</span>
        <span>→</span>
        <span>{t('3. 生成预览')}</span>
      </div>
      <div className="lv-inline">
        <small>{uploadState?.name ? t('正在处理：{name}', { name: uploadState.name }) : t("正在打开导入预览…")}</small>
        <button onClick={cancelUpload}>{t("取消")}</button>
      </div>
    </div>}
    {data?.imports?.length > 0 && <div className="lv-import-banner" role="status"><span>{t('待完成导入（{count} 本）', { count: data.imports.length })}</span>
      {data.imports.map(item => <button key={item.id} title={item.title} disabled={uploading} onClick={() => continueImport(item.id)}>{t("继续导入") + " · "}{item.title}</button>)}</div>}
    {data?.migrationWarning && <small role="status">{t("旧版存档暂未迁入，原文件仍在本机。")}</small>}
    {data?.health && data.health.ok === false && <div role="alert" className="lv-error">{t('本地书架暂时不可用：{reason}', { reason: data.health.error || t('请重新打开插件。') })}</div>}
    <input aria-label={t("搜索书名")} placeholder={t("搜索书名")} value={booksQuery} onChange={event => changeBooksQuery(event.target.value)}/>
    {books.error && <div role="alert" className="lv-error">{displayText(books.error)} <button onClick={books.reload}>{t("重试")}</button></div>}
    {!data && !books.error && <small role="status">{t("正在读取书架…")}</small>}
    {data && !data.books.length && (booksQuery
      ? <p className="lv-muted">{t('没有匹配的书籍。')}</p>
      : <div className="lv-drop-zone" data-drag-active={dragActive || undefined}>
        <strong>{t('还没有书籍')}</strong>
        <small className="lv-muted">{t('支持 TXT、EPUB、PDF、Markdown、DOCX、HTML，导入后可预览正文与调整分章。')}</small>
        <div className="lv-inline">
          {importFile && <button type="button" className="lv-primary" disabled={uploading} onClick={importFile}>{t('选择电子书 / 文档')}</button>}
          {create && <button type="button" disabled={disabled} onClick={create}>{t('粘贴一章正文')}</button>}
        </div>
      </div>)}
    <div ref={booksContainerRef} className="lv-books" onKeyDown={event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
      const buttons = [...event.currentTarget.querySelectorAll(':scope > button')]
      const index = buttons.indexOf(document.activeElement)
      if (index < 0) return
      event.preventDefault()
      buttons[rovingIndex(event.key, index, buttons.length)]?.focus()
    }}>{data?.books?.map(item => <button key={item.id} data-book-id={item.id} aria-pressed={book === item.id} disabled={disabled} onClick={() => {
      if (mode !== 'split') {
        returnBookId.current = item.id
        moveToContents.current = true
        selectShelfBook(item)
        openShelfDetail?.()
        return
      }
      if (book === item.id) contentsHeading.current?.focus()
      else { moveToContents.current = true; selectShelfBook(item) }
    }} onDoubleClick={() => {
      if (mode === 'split' && !disabled) void openBook?.(item.id)
    }}>
      <i aria-hidden="true" className="lv-book-cover" data-has-audio={item.audioBytes > 0 || undefined} style={{'--lv-role-color':roleColor(item.id)}}>
        <span className="lv-book-title">{item.title}</span>
        {item.audioBytes > 0 && <span className="lv-book-progress" aria-hidden="true"><i/></span>}
      </i>
      <span className="lv-book-meta">{item.chapters}{" " + t("章")}{item.audioBytes > 0 && <span className="lv-status-pill" data-tone="ok"><Icon name="Headphones" size={11}/>{t('可收听')}</span>}</span>
    </button>)}</div>
    <div className="lv-inline">
      {books.previous && <button onClick={books.previous}>{t("上页书架")}</button>}
      {books.next && <button onClick={books.next}>{t("更多书籍")}</button>}
    </div>
    {data?.space && <StorageUsage compact space={data.space}/>}
  </>
  const chaptersPane = <>
    {mode === 'detail' && <div className="lv-shelf-detail-bar">
      <button type="button" className="lv-subtle lv-shelf-back" onClick={closeShelfDetail}><Icon name="ChevronLeft" size={16}/><span>{t("返回书架")}</span></button>
      {bookActions}
    </div>}
    {!book && mode === 'split' && <div className="lv-shelf-empty-detail"><p className="lv-muted">{t("选择一本书查看章节目录")}</p></div>}
    {book && <>{mode === 'detail' ? <h2 ref={contentsHeading} tabIndex={-1} className="lv-shelf-detail-heading">{t('《{title}》的章节目录', { title: selectedBook.title })}</h2>
      : <div className="lv-heading lv-contents-heading">
        <h2 ref={contentsHeading} tabIndex={-1}>{t('《{title}》的章节目录', { title: selectedBook.title })}</h2>
        {bookActions}
      </div>}
      {renaming && <form className="lv-rename" onSubmit={event => { event.preventDefault(); void saveName() }}>
        <input aria-label={t("新的书名")} value={name} maxLength={180} autoFocus onChange={event => setName(event.target.value)}/>
        <button className="lv-primary" disabled={!name.trim()}>{t("保存")}</button>
        <button type="button" onClick={() => setRenaming(false)}>{t("取消")}</button>
      </form>}
      {exportInfo && <small className="lv-export" role="status">{exportText(exportInfo)}{exportInfo.state === 'running' && <>{" "}<button type="button" className="lv-link" onClick={() => cancelExport?.()}>{t('取消')}</button></>}</small>}
      {exportOpen && <div className="lv-export-panel" role="region" aria-label={t("导出音频")}>
        <div className="lv-lexicon-tabs" role="tablist" aria-label={t("导出方式")}>
          <button type="button" role="tab" aria-selected={audioTab === 'book'} onClick={() => setAudioTab('book')}>{t("整本或选章导出")}</button>
          <button type="button" role="tab" aria-selected={audioTab === 'stems'} disabled={!rows.length} onClick={() => setAudioTab('stems')}>{t("按角色分轨导出（后期剪辑用）")}</button>
        </div>
        {audioTab === 'book' && <form aria-label={t("整本或选章导出")} onSubmit={event => {
          event.preventDefault()
          const payload = {
            format: exportCfg.format,
            mode: exportCfg.mode,
            subtitles: 'none',
            speakers: false,
            ...(exportCfg.scope === 'range' ? { from: exportCfg.from, to: exportCfg.to } : {}),
            ...(exportCfg.scope === 'selected' && selectedIdsKey ? { chapters: selectedIdsKey } : {}),
          }
          const run = tier => {
            exportBook(book, { ...payload, confirmed: '1', confirmedTier: tier || exportPlan?.complianceTier || 'laivox_full' }, selectedBook.title)
            setExportOpen(false)
          }
          if (confirmAudioDownload) {
            confirmAudioDownload(run, exportPlan?.complianceTier
              ? { tier: exportPlan.complianceTier }
              : { resolveTier: () => resolveBookComplianceTier(book, payload) })
          }
          else run()
        }}>
          <div className="lv-inline">
            <label>{t("范围") + " "}<select value={exportCfg.scope} onChange={e => updateExportCfg({ scope: e.target.value })}>
              <option value="all">{t("全本")}</option>
              <option value="range">{t("章节范围")}</option>
              {selection.size > 0 && <option value="selected">{t("已选章节（{count}）", { count: selection.size })}</option>}
            </select></label>
            {exportCfg.scope === 'range' && <>
              <label>{t("从第") + " "}<input type="number" min="1" max={selectedBook.chapters || 5000} value={exportCfg.from} onChange={e => updateExportCfg({ from: Math.max(1, Number(e.target.value) || 1) })}/></label>
              <label>{t("到第") + " "}<input type="number" min="1" max={selectedBook.chapters || 5000} value={exportCfg.to} onChange={e => updateExportCfg({ to: Math.max(1, Number(e.target.value) || 1) })}/></label>
            </>}
          </div>
          <div className="lv-inline">
            <label>{t("打包") + " "}<select value={exportCfg.mode} onChange={e => updateExportCfg({ mode: e.target.value, ...(e.target.value === 'single' ? { format: 'mp3' } : {}) })}>
              <option value="zip">{t("每章一个文件（ZIP）")}</option>
              <option value="single">{t("合并为单个文件")}</option>
            </select></label>
            <label>{t("音频格式") + " "}<select value={exportCfg.format} onChange={e => updateExportCfg({ format: e.target.value })}>
              <option value="mp3">MP3</option>
              <option value="wav">WAV</option>
            </select></label>
          </div>
          <small role="status">{planLoading ? t("正在计算预计时长…")
            : exportPlan?.exceedsLimit ? t("导出内容超过 4GB 上限，请缩小范围。")
            : planError ? t("这个范围无法导出，请重新选择。")
            : exportPlan ? t("可导出 {ready}/{total} 章 · 音频约 {mins} 分钟 · 预计耗时 {eta} 秒", {
              ready: exportPlan.readyCount, total: exportPlan.totalChapters,
              mins: Math.max(1, Math.round((exportPlan.totalSeconds || 0) / 60)),
              eta: exportPlan.estimatedBuildSeconds || 1,
            }) + (exportPlan.acceptedCount ? t("（含 {count} 章已保留旧版音频）", { count: exportPlan.acceptedCount }) : '') + (exportPlan.skippedCount ? t("（跳过 {count} 章）", { count: exportPlan.skippedCount }) : '')
            : t("选择导出范围与音频格式。")}</small>
          {exportPlan && exportPlan.readyCount > 0 && <small className="lv-muted">{exportPlan.complianceTier === 'standard_byok_edge'
            ? t('音频来源：仅含 Edge / 自备或本机引擎（轻量合规确认）')
            : t('音频来源：包含 LaiVox 音轨（须确认完整服务条款）')}</small>}
          <div className="lv-inline">
            <button type="submit" className="lv-primary" disabled={disabled || exportInfo?.state === 'running' || !exportPlan || exportPlan.readyCount === 0 || exportPlan.exceedsLimit}>{t("开始导出")}</button>
            <button type="button" onClick={() => setExportOpen(false)}>{t("关闭")}</button>
          </div>
        </form>}
        {stemsOpen && (() => {
          const stemsEntry = stemsCfg.chapterId ? downloads.get(stemsExportKey(stemsCfg.chapterId, stemsCfg)) : null
          const stemsPreparing = stemsEntry?.phase === 'preparing'
          const selectedChapter = rows.find(row => row.id === stemsCfg.chapterId)
          const blockedByMissing = Boolean(stemsPlan && stemsPlan.missingCount > 0 && !stemsCfg.allowPartial)
          return <form aria-label={t("按角色分轨导出")} onSubmit={event => {
            event.preventDefault()
            if (!stemsPlan?.ready || blockedByMissing) return
            const run = tier => {
              void startStemsExportDownload({
                chapterId: stemsCfg.chapterId,
                title: selectedChapter?.title || selectedBook.title,
                mode: stemsCfg.mode,
                format: stemsCfg.format,
                allowPartial: stemsCfg.allowPartial,
                confirmed: true,
                confirmedTier: tier || stemsPlan.complianceTier || 'laivox_full',
                notify,
              })
              setExportOpen(false)
            }
            if (confirmAudioDownload) confirmAudioDownload(run, { tier: stemsPlan.complianceTier ?? 'laivox_full' })
            else run()
          }}>
            <div className="lv-inline">
              <label>{t("目标章节") + " "}
                <select value={stemsCfg.chapterId} onChange={e => setStemsCfg(c => ({ ...c, chapterId: e.target.value }))}>
                  {rows.map(row => <option key={row.id} value={row.id}>{row.ordinal}. {row.title}</option>)}
                </select>
              </label>
            </div>
            <div className="lv-inline">
              <label>{t("分轨方式") + " "}
                <select value={stemsCfg.mode} onChange={e => setStemsCfg(c => ({ ...c, mode: e.target.value }))}>
                  <option value="aligned">{t("时间轴对齐全长轨（适合后期剪辑软件）")}</option>
                  <option value="clips">{t("按角色分类切片")}</option>
                </select>
              </label>
              <label>{t("音频格式") + " "}
                <select value={stemsCfg.format} onChange={e => setStemsCfg(c => ({ ...c, format: e.target.value }))}>
                  <option value="wav">{t("WAV (24kHz 无损)")}</option>
                  <option value="mp3">MP3</option>
                </select>
              </label>
            </div>
            {stemsLoading ? <small role="status">{t("正在计算分轨方案…")}</small>
              : stemsError ? <small role="alert" className="lv-error">{displayText(stemsError)}</small>
              : stemsPlan && !stemsPlan.ready ? <small className="lv-muted">{t("该章节暂无已合成音频片段，请先生成音频。")}</small>
              : stemsPlan ? <>
                <small role="status">{t("共 {tracks} 条角色轨 · {ready}/{total} 段就绪 · 约 {size}", {
                  tracks: stemsPlan.tracks.length,
                  ready: stemsPlan.readyParts,
                  total: stemsPlan.totalParts,
                  size: formatBytes(stemsPlan.estimatedBytes),
                })}</small>
                <small className="lv-muted">{stemsPlan.tracks.map(tr => `${tr.roleName} (${tr.clipCount})`).join(' · ')}</small>
                <small className="lv-muted">{stemsPlan.complianceTier === 'standard_byok_edge'
                  ? t('音频来源：仅含 Edge / 自备或本机引擎（轻量合规确认）')
                  : t('本章包含 LaiVox 合成音轨，须确认完整服务条款')}</small>
                {stemsPlan.missingCount > 0 && <label className="lv-check">
                  <input type="checkbox" checked={stemsCfg.allowPartial} onChange={e => setStemsCfg(c => ({ ...c, allowPartial: e.target.checked }))}/>
                  {" " + t("含 {count} 段未合成或过期音频（勾选后忽略缺段继续导出）", { count: stemsPlan.missingCount })}
                </label>}
              </> : null}
            {stemsPreparing && <small className="lv-export" role="status">
              {t("正在准备分轨 ZIP · {done}/{total}", { done: stemsEntry.done, total: stemsEntry.total || '?' })}
              {" "}<button type="button" className="lv-link" onClick={() => stemsEntry.cancel()}>{t("取消")}</button>
            </small>}
            <div className="lv-inline">
              <button type="submit" className="lv-primary" disabled={disabled || stemsPreparing || !stemsPlan?.ready || blockedByMissing || stemsPlan.exceedsLimit}>{t("开始分轨导出")}</button>
              <button type="button" onClick={() => setExportOpen(false)}>{t("关闭")}</button>
            </div>
          </form>
        })()}
      </div>}
      {backupOpen && <div className="lv-export-panel" role="region" aria-label={t("备份与迁移")}>
        <strong>{t("备份与迁移")}</strong>
        <small className="lv-muted">{t("归档包与方案文件均不含任何 API Key，可安全备份或跨设备分享。")}</small>
        <div className="lv-inline">
          <button type="button" className="lv-subtle" disabled={disabled || archiveBusy} onClick={() => {
            if (archiveBusy) return
            void (async () => {
              setArchiveBusy(true)
              let started = false
              try {
                const { tier, hasAudio } = await resolveLaivoxArchiveTier(book)
                const run = confirmedTier => {
                  started = true
                  setArchiveBusy(true)
                  void downloadArchiveFile({
                    endpoint: 'archive/export-laivox',
                    params: { bookId: book, ...(hasAudio ? { confirmed: '1', confirmedTier: confirmedTier || tier } : {}) },
                    fallbackName: `${selectedBook.title}.laivox`,
                    notify: notify ?? (() => {}),
                  }).finally(() => { setArchiveBusy(false); setBackupOpen(false) })
                }
                if (hasAudio && confirmAudioDownload) {
                  setArchiveBusy(false)
                  confirmAudioDownload(run, { tier })
                } else {
                  run(tier)
                }
              } finally {
                if (!started) setArchiveBusy(false)
              }
            })()
          }}>{t("导出 .laivox 书包（跨端互通）")}</button>
          <button type="button" className="lv-subtle" disabled={disabled || archiveBusy} onClick={() => {
            if (archiveBusy) return
            void (async () => {
              setArchiveBusy(true)
              let started = false
              try {
                const { tier, hasAudio } = await resolveLaivoxArchiveTier(book)
                const run = confirmedTier => {
                  started = true
                  setArchiveBusy(true)
                  void downloadArchiveFile({
                    endpoint: 'archive/export-laivox',
                    params: { bookId: book, encrypted: '1', ...(hasAudio ? { confirmed: '1', confirmedTier: confirmedTier || tier } : {}) },
                    fallbackName: `${selectedBook.title}.laivox`,
                    notify: notify ?? (() => {}),
                  }).finally(() => { setArchiveBusy(false); setBackupOpen(false) })
                }
                if (hasAudio && confirmAudioDownload) {
                  setArchiveBusy(false)
                  confirmAudioDownload(run, { tier })
                } else {
                  run(tier)
                }
              } finally {
                if (!started) setArchiveBusy(false)
              }
            })()
          }}>{t("导出 .laivox 书包（无口令，持有文件的人可读取正文和音频）")}</button>
          <button type="button" className="lv-subtle" disabled={disabled || archiveBusy} onClick={() => {
            if (archiveBusy) return
            setArchiveBusy(true)
            void downloadArchiveFile({
              endpoint: 'archive/export',
              params: { bookId: book },
              fallbackName: `${selectedBook.title}.lvproj.zip`,
              notify: notify ?? (() => {}),
            }).finally(() => { setArchiveBusy(false); setBackupOpen(false) })
          }}>{t("导出工程模板包（.lvproj.zip，不含密钥）")}</button>
          <button type="button" className="lv-subtle" disabled={disabled || archiveBusy} onClick={() => {
            if (archiveBusy) return
            setArchiveBusy(true)
            void downloadArchiveFile({
              endpoint: 'archive/export-cast',
              params: { bookId: book },
              fallbackName: `${selectedBook.title}.cross-app-cast.json`,
              notify: notify ?? (() => {}),
            }).finally(() => { setArchiveBusy(false); setBackupOpen(false) })
          }}>{t("导出共享配音方案（JSON）")}</button>
          <button type="button" onClick={() => setBackupOpen(false)}>{t("关闭")}</button>
        </div>
      </div>}
      {manageOpen && <div className="lv-export-panel" role="region" aria-label={t("清理与删除")}>
        <strong>{t("清理与删除")}</strong>
        <small className="lv-muted">{t("清理书中音频会保留书籍正文和分角台词；删除本书会清空全部章节与音频。")}</small>
        <div className="lv-inline">
          <button type="button" className="lv-subtle" disabled={disabled} onClick={() => { setManageOpen(false); clearAudio({ book }) }}>{t("清理书中音频")}</button>
          <button type="button" className="lv-destructive" disabled={disabled} onClick={() => { setManageOpen(false); deleteBook(book, {
            title: selectedBook.title, chapters: selectedBook.chapters, audioBytes: selectedBook.audioBytes }) }}>{t("删除本书")}</button>
          <button type="button" onClick={() => setManageOpen(false)}>{t("关闭")}</button>
        </div>
      </div>}
      <input aria-label={t("搜索章节")} placeholder={t("搜索章节")} value={chapterQuery} onChange={event => changeChapterQuery(event.target.value)}/>
      {chapters.error && <div role="alert" className="lv-error">{displayText(chapters.error)} <button onClick={chapters.reload}>{t("重试")}</button></div>}
      {!contents && !chapters.error && <small role="status">{t("正在读取目录…")}</small>}
      {contents?.length === 0 && <small>{t("没有匹配的章节。")}</small>}
      {batch && <div className="lv-batch">
        <small>{t("已选") + " "}{selection.size}{" " + t("/ 500 章")}</small>
        <div className="lv-inline">
          <button disabled={!rows.length || disabled} onClick={() => selectRows(rows)}>{t("全选本页")}</button>
          <button disabled={!rows.length || disabled} onClick={() => selectRows(rows, true)}>{t("追加本页")}</button>
          <button disabled={!rows.length || disabled} onClick={() => invertRows(rows)}>{t("反选本页")}</button>
          <button disabled={!selection.size || disabled} onClick={clearSelection}>{t("清空")}</button>
          <button disabled={disabled} onClick={selectBook}>{t("全选本书")}</button>
        </div>
        <div className="lv-inline">
          <button className="lv-primary" disabled={!selection.size || disabled} onClick={generateBatch}>{t("批量制作")}</button>
          {typeof generateStaleBatch === 'function' && rows.some(r => r.audioStatus === 'stale') && (
            <button disabled={disabled} onClick={() => void generateStaleBatch(book)}>{t("更新待更新章节（仅增量重合成变更句）")}</button>
          )}
          <button disabled={!selection.size || disabled} onClick={recastSelected}>{t("重新编剧")}</button>
          {options && <small className="lv-batch-config">{t('当前设置：{engine} · {mode}', {
            engine: options.engine === 'laivox' ? t('LaiVox（推荐 · 增值付费）') : resolveEngineLabel(options.engine, engines),
            mode: options.mode === 'multi' ? t('多角色演绎') : t('单人朗读'),
          })}</small>}
        </div>
      </div>}
      <div className="lv-contents" onKeyDown={event => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
        if (event.target.closest('input, textarea, select')) return
        const items = [...event.currentTarget.querySelectorAll(':scope > div')]
        const index = items.indexOf(event.target.closest('.lv-contents > div'))
        if (index < 0) return
        event.preventDefault()
        items[rovingIndex(event.key, index, items.length)]?.querySelector('button.lv-link')?.focus()
      }}>{rows.map((chapter, index) => {
        const state = chapterState(chapter)
        return <div key={chapter.id} className={active === chapter.id ? 'lv-active' : ''}
          ref={active === chapter.id ? activeRef : undefined}>
          {batch && <input type="checkbox" aria-label={t("加入批量生成 · {v1}", { v1: chapter.title })} checked={selection.has(chapter.id)}
            disabled={disabled || (selection.size >= 500 && !selection.has(chapter.id))} readOnly
            onClick={event => toggleAt(chapter, index, event.shiftKey)}/>}
          <span className="lv-ordinal">{chapter.ordinal}</span>
          <button className="lv-link" title={chapter.title} aria-current={active === chapter.id ? 'true' : undefined} aria-label={chapter.title + (state ? ' ' + state[0] : '')} disabled={disabled}
            onClick={event => batch ? toggleAt(chapter, index, event.shiftKey) : openChapter(chapter.id)}>{chapter.title}</button>
          {state && <small className={'lv-chapter-state lv-status-pill ' + state[1]} data-tone={state[2]} title={state[0]}>{state[0]}</small>}
          {!batch && Boolean(chapter.hasAudio) && <button type="button" className="lv-chapter-listen" aria-label={t("收听") + " · " + chapter.title} onClick={() => listenChapter?.(chapter.id)}><Icon name="Play" size={13}/><span>{t("收听")}</span></button>}
        </div>
      })}</div>
      <div className="lv-inline">
        {chapters.previous && <button onClick={chapters.previous}>{t("上一页")}</button>}
        {chapters.next && <button onClick={chapters.next}>{t("下一页")}</button>}
      </div>
    </>}
  </>
  function handleDragOver(event) {
    if (!onDropImportFile) return
    event.preventDefault()
    if (!dragActive) setDragActive(true)
  }
  function handleDragLeave(event) {
    if (event.currentTarget.contains(event.relatedTarget)) return
    setDragActive(false)
  }
  function handleDrop(event) {
    if (!onDropImportFile) return
    event.preventDefault()
    setDragActive(false)
    const files = event.dataTransfer?.files
    if (files && files.length > 0) {
      onDropImportFile(files[0])
    } else {
      notify?.(deferText(() => t('当前窗口不支持直接拖入文件，请点击「导入电子书 / 文档」选择文件。')))
    }
  }
  const booksPaneProps = {
    className: 'lv-shelf-books-pane' + (dragActive ? ' is-drag-active' : ''),
    onDragEnter: handleDragOver,
    onDragOver: handleDragOver,
    onDragLeave: handleDragLeave,
    onDrop: handleDrop,
  }
  return <aside className={'lv-shelf' + (mode === 'split' ? ' lv-shelf-split' : '')} aria-label={t("书架")}>
    {mode === 'split'
      ? <><div {...booksPaneProps}>{booksPane}</div><div className="lv-shelf-chapters-pane">{chaptersPane}</div></>
      : mode === 'detail'
        ? <div className="lv-shelf-chapters-pane">{chaptersPane}</div>
        : <div {...booksPaneProps}>{booksPane}</div>}
  </aside>
}
