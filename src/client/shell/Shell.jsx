import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { explain, get, upload } from '../api.mjs'
import { Decision, Overlay } from '../components/Overlay.jsx'
import { Sheet } from '../components/Sheet.jsx'
import { TermsConsentDialog } from '../components/TermsConsentDialog.jsx'
import { DownloadDisclaimerDialog, useDownloadDisclaimer } from '../components/DownloadDisclaimerDialog.jsx'
import { AnnouncementBanner } from '../components/AnnouncementBanner.jsx'
import { useAnnouncements } from '../announcements/useAnnouncements.mjs'
import { workbenchInsets } from '../components/frame.mjs'
import { PlanSheet } from '../sheets/PlanSheet.jsx'
import { ToastRegion } from '../components/Toast.jsx'
import { LibraryView, ImportPreview } from '../library/LibraryView.jsx'
import { LibraryScene } from '../library/LibraryScene.jsx'
import { SHELF_SPLIT_WIDTH, shelfMode, shouldLoadShelfChapters } from '../library/shelfLayout.mjs'
import { SnippetsView } from '../library/SnippetsView.jsx'
import { QueueSheet } from '../sheets/QueueSheet.jsx'
import { SettingsSheet } from '../sheets/SettingsSheet.jsx'
import { NotesSheet } from '../sheets/NotesSheet.jsx'
import { LexiconSheet } from '../sheets/LexiconSheet.jsx'
import { PresetsSheet } from '../sheets/PresetsSheet.jsx'
import { CastingSheet } from '../sheets/CastingSheet.jsx'
import { RedoSheet } from '../sheets/RedoSheet.jsx'
import { jobActive } from '../jobs/JobProgress.jsx'
import { TransportDock } from '../player/TransportDock.jsx'
import { shortcutAction, stepRate } from '../player/shortcuts.mjs'
import { continueDecision } from '../player/continuePlan.mjs'
import { mergeRoles } from '../workbench/state.mjs'
import { CURRENT_TERMS_VERSION, useWorkbench } from '../workbench/useWorkbench.mjs'
import { productionView } from '../workbench/productionView.mjs'
import { useScene } from '../workbench/useScene.mjs'
import { TopBar } from './TopBar.jsx'
import { ChapterRail } from './ChapterRail.jsx'
import { StageScene } from '../stage/StageScene.jsx'
import { StudioScene } from '../studio/StudioScene.jsx'
import { SaveBar } from '../studio/SaveBar.jsx'
import { QuickStudioScene } from '../quick/QuickStudioScene.jsx'
import { VoiceLibraryScene } from '../voices/VoiceLibraryScene.jsx'
import { CommandPalette } from '../components/CommandPalette.jsx'
import { deferText, getLanguage, translate as t } from '../i18n/locale.mjs'
import { classifyInstantListen } from '../workbench/instantListen.mjs'
import { resolveEngineLabel } from '../../domain/role-voice-resolve.mjs'
import { hasKnownSynthQuotaBlock } from '../workbench/laivoxCapabilities.mjs'

const IMPORT_ACCEPT_EXTS = new Set(['txt', 'epub', 'pdf', 'md', 'markdown', 'docx', 'html', 'htm'])
const MAX_IMPORT_BYTES = 50 * 1024 * 1024

const LAIVOX_OUTAGE_ERRORS = new Set([
  'SERVICE_UNAVAILABLE',
  'LAIVOX_RATE_LIMIT',
  'LAIVOX_AUDIO_UNAVAILABLE',
  'LAIVOX_POLL_TIMEOUT',
  'LAIVOX_REQUEST_FAILED',
  'LAIVOX_SUBMIT_PENDING',
  'LAIVOX_ABUSE_BLOCKED',
])

function useResults(path, scope, size, initialOffset, version, query) {
  const [offset, setOffset] = useState(initialOffset)
  const [state, setState] = useState({ scope, value: null, error: '' })
  const [attempt, retry] = useState(0)
  useEffect(() => { setOffset(initialOffset) }, [scope, initialOffset])
  useEffect(() => { setOffset(0) }, [query])
  useEffect(() => {
    if (scope === false) return
    const abort = new AbortController()
    const timer = setTimeout(() => {
      get(path, { q: query, offset, book: scope || undefined }, abort.signal).then(value => {
        if (!abort.signal.aborted) setState({ scope, value, error: '' })
      }).catch(error => {
        if (!abort.signal.aborted) setState(previous => ({ scope, value: previous.scope === scope ? previous.value : null, error: deferText(() => explain(error)) }))
      })
    }, query ? 250 : 0)
    return () => { clearTimeout(timer); abort.abort() }
  }, [path, scope, query, offset, version, attempt])
  const value = state.scope === scope ? state.value : null
  const count = (value?.books ?? value)?.length ?? 0
  return { value, error: state.scope === scope ? state.error : '', reload: () => retry(n => n + 1), first: () => setOffset(0),
    previous: offset > 0 ? () => setOffset(Math.max(0, offset - size)) : undefined,
    next: count === size ? () => setOffset(offset + size) : undefined }
}

export function Shell({ player, navigation, memory, isPanelActive, useSessions, openConversation }) {
  const w = useWorkbench(player, navigation, memory)
  const { chapter, options, busy, panel, page } = w
  const scene = useScene(w, memory)
  const [skin,setSkin] = useState(null)
  const [lexiconRev, setLexiconRev] = useState(0)
  const root = useRef(null)
  const sceneRoomRef = useRef(null)
  const restoringScrollRef = useRef(false)
  const scrollFrameRef = useRef(null)
  const refreshWorkbench = useRef(null)
  refreshWorkbench.current = () => void w.refresh?.(undefined, undefined, true)
  useEffect(() => {
    function onApplied(e) {
      const kind = e?.detail?.kind
      if (kind === 'lexicon_patch' || kind === 'script_patch') {
        setLexiconRev(v => v + 1)
        refreshWorkbench.current?.()
      }
    }
    window.addEventListener('laivox-proposal-applied', onApplied)
    return () => window.removeEventListener('laivox-proposal-applied', onApplied)
  }, [])
  useLayoutEffect(() => {
    const bar = root.current?.querySelector('.lv-save-bar')
    if (bar) root.current.style.setProperty('--lv-save-bar-height', Math.ceil(bar.getBoundingClientRect().height) + 'px')
    else root.current?.style.removeProperty('--lv-save-bar-height')
  })
  const fileInput = useRef(null)
  const importing = useRef(null)
  const [uploadState, setUploadState] = useState(null)
  const uploading = Boolean(uploadState)
  const [instantConfirm, setInstantConfirm] = useState(null)
  const [width, setWidth] = useState(1000)
  const shelfOpen=scene.railOpen
  const setShelfOpen=scene.setRailOpen
  const [booksQuery, setBooksQuery] = useState('')
  const [chapterQuery, setChapterQuery] = useState('')
  const [shelfQuery, setShelfQuery] = useState('')
  const [shelfPick, setShelfPick] = useState(null)
  const [shelfDetail, setShelfDetail] = useState(false)
  const [batch, setBatch] = useState(false)
  const selectingAll = useRef(null)
  const [theme, setTheme] = useState(null)
  const [activity, bumpActivity] = useState(0)
  const [notesTarget, setNotesTarget] = useState(null)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [quickPreset, setQuickPreset] = useState(null)
  const [studioFocus, setStudioFocus] = useState(null)
  const [castingCtx, setCastingCtx] = useState(null)
  const [redoView, setRedoView] = useState({ view: 'form', ctx: null })
  const redoFocusRef = useRef(null)
  const castingEscapeRef = useRef(null)
  const openRedoSheet = (view = { view: 'form', ctx: null }) => {
    const next = view && typeof view === 'object' && view.view === 'casting'
      ? view
      : { view: 'form', ctx: null }
    setRedoView(next)
    scene.openSheet('redo')
  }
  const backToRedoForm = () => {
    setRedoView({ view: 'form', ctx: null })
    w.setCastReviewState?.(prev => (prev ? { ...prev, open: false } : null))
    requestAnimationFrame(() => {
      redoFocusRef.current?.focus?.({ preventScroll: true })
    })
  }
  const closeRedo = () => {
    setRedoView({ view: 'form', ctx: null })
    w.setCastReviewState?.(prev => (prev ? { ...prev, open: false } : null))
    closePanel()
  }
  const discardRedo = () => {
    if (chapter?.id) w.discardContinuation?.(chapter.id)
    closeRedo()
  }
  const openCasting = (opts = {}) => {
    const targetChapter = w.currentChapter?.() ?? chapter
    const purpose = opts.purpose === 'review' ? 'review' : 'adjust'
    const ownerCandidateVersionId = opts.ownerCandidateVersionId
      ?? (purpose === 'review'
        ? (w.castReviewState?.ownerCandidateVersionId ?? w.castReviewState?.candidateVersionId ?? w.castReviewState?.review?.candidateVersionId ?? null)
        : null)
    const engine = opts.engine
      ?? (purpose === 'review' ? (w.castReviewState?.review?.engine ?? w.castReviewState?.engine ?? null) : null)
    setCastingCtx({
      bookId: opts.bookId ?? targetChapter?.book ?? '',
      bookTitle: opts.bookTitle ?? targetChapter?.bookTitle ?? '',
      chapterId: opts.chapterId ?? targetChapter?.id ?? '',
      mode: opts.mode === 'reading' ? 'reading' : (opts.mode === 'multi' ? 'multi' : (options.mode === 'reading' ? 'reading' : 'multi')),
      purpose,
      ownerCandidateVersionId,
      engine,
      roleId: opts.roleId ?? null,
      autoFocus: opts.autoFocus !== false,
      token: Date.now(),
    })
    scene.openSheet('casting')
  }
  const closeCasting = () => {
    setCastingCtx(null)
    w.setCastReviewState?.(prev => (prev ? { ...prev, open: false } : null))
    if (scene.sheet === 'casting') scene.closeSheet()
  }
  useEffect(() => {
    if (
      w.castReviewState?.open
      && w.castReviewState?.review
      && w.castReviewState?.chapterId === chapter?.id
      && scene.scene === 'listen'
      && (!scene.sheet || scene.sheet === 'casting' || scene.sheet === 'redo')
    ) {
      const ownerCandidateVersionId = w.castReviewState.ownerCandidateVersionId
        ?? w.castReviewState.candidateVersionId
        ?? w.castReviewState.review?.candidateVersionId
        ?? null
      const reviewEngine = w.castReviewState.review?.engine ?? w.castReviewState.engine ?? null
      const cont = chapter?.id ? w.getContinuation?.(chapter.id) : null
      if (cont && cont.phase === 'reviewing_cast') {
        if (scene.sheet !== 'redo' || redoView.view !== 'casting') {
          openRedoSheet({
            view: 'casting',
            ctx: {
              bookId: w.castReviewState.bookId ?? chapter?.book ?? '',
              bookTitle: chapter?.bookTitle ?? '',
              chapterId: w.castReviewState.chapterId ?? chapter?.id ?? '',
              mode: 'multi',
              purpose: 'review',
              ownerCandidateVersionId,
              engine: reviewEngine,
              roleId: null,
              autoFocus: false,
              token: Date.now(),
            },
          })
        }
        return
      }
      if (cont && ['awaiting_candidate', 'awaiting_synth', 'submitting', 'unknown'].includes(cont.phase)) {
        return
      }
      setCastingCtx({
        bookId: w.castReviewState.bookId ?? chapter?.book ?? '',
        bookTitle: chapter?.bookTitle ?? '',
        chapterId: w.castReviewState.chapterId ?? chapter?.id ?? '',
        mode: 'multi',
        purpose: 'review',
        ownerCandidateVersionId,
        engine: reviewEngine,
        roleId: null,
        autoFocus: false,
        token: Date.now(),
      })
      if (scene.sheet !== 'casting') scene.openSheet('casting')
    }
  }, [w.castReviewState?.open, w.castReviewState?.chapterId, w.castReviewState?.ownerCandidateVersionId, chapter?.id, scene.scene, scene.sheet, redoView.view])
  useEffect(() => {
    const discarded = w.lastDiscardedCandidate
    if (!discarded?.versionId || discarded.chapterId !== chapter?.id) return
    if (w.castReviewState?.open && (w.castReviewState?.ownerCandidateVersionId ?? w.castReviewState?.candidateVersionId ?? null) === discarded.versionId) return
    if (
      scene.sheet === 'casting'
      && castingCtx?.purpose === 'review'
      && castingCtx?.chapterId === chapter?.id
      && (castingCtx?.ownerCandidateVersionId ?? null) === discarded.versionId
    ) {
      closeCasting()
    } else if (
      scene.sheet === 'redo'
      && redoView.view === 'casting'
      && redoView.ctx?.purpose === 'review'
      && redoView.ctx?.chapterId === chapter?.id
      && (redoView.ctx?.ownerCandidateVersionId ?? null) === discarded.versionId
    ) {
      closeRedo()
    }
  }, [w.lastDiscardedCandidate?.at, w.lastDiscardedCandidate?.versionId, w.lastDiscardedCandidate?.chapterId, w.castReviewState?.open, w.castReviewState?.ownerCandidateVersionId, chapter?.id, scene.sheet, castingCtx?.purpose, castingCtx?.chapterId, castingCtx?.ownerCandidateVersionId, redoView.view, redoView.ctx?.purpose, redoView.ctx?.chapterId, redoView.ctx?.ownerCandidateVersionId])
  const openNotes = target => { setNotesTarget(target); scene.openSheet('notes') }
  function openLineInStudio(target) {
    if (target && typeof target === 'object') {
      setStudioFocus({ token: Date.now(), partId: target.lineId ?? target.partId ?? null, anchor: target })
    } else {
      setStudioFocus({ token: Date.now(), partId: target })
    }
    scene.setStudioTab('script')
    if (scene.scene !== 'studio') scene.setScene('studio', { keepStudioTab: true })
  }
  function openQuickWithVoice(engine, voiceId) {
    setQuickPreset({ token: Date.now(), engine, voiceId })
    chooseScene('quick')
  }
  const active = jobActive(chapter?.operation)
  const books = useResults('library/books', null, 40, 0, w.shelfVersion, booksQuery)
  const shelfBookId = shelfPick?.id ?? (!chapter?.isSnippet ? chapter?.book : null)
  const shelfBook = books.value?.books?.find(item => item.id === shelfBookId) ??
    shelfPick ?? (shelfBookId ? { id: shelfBookId, title: chapter.bookTitle } : null)
  const onShelf = scene.scene === 'library' && scene.libraryTab === 'books' && page !== 'import'
  const shelfSplit = width >= SHELF_SPLIT_WIDTH
  const hasShelfBooks = (books.value?.books?.length ?? 0) > 0
  const viewShelfMode = shelfMode({ split: shelfSplit, hasBooks: hasShelfBooks, hasSelectedBook: Boolean(shelfBook), detail: shelfDetail })
  const shelfChapters = useResults('library/chapters',
    shouldLoadShelfChapters({ onShelf, mode: viewShelfMode, bookId: shelfBookId }) ? shelfBookId : false, 80,
    shelfQuery || shelfBookId !== chapter?.book ? 0 : Math.floor(((chapter?.ordinal ?? 1) - 1) / 80) * 80, w.shelfVersion, shelfQuery)
  const railChapters = useResults('library/chapters', (scene.scene === 'listen' || scene.scene === 'studio' || shelfOpen || paletteOpen) ? w.book || false : false, 80,
    chapterQuery ? 0 : Math.floor(((chapter?.ordinal ?? 1) - 1) / 80) * 80, w.shelfVersion, chapterQuery)
  const roleData = useMemo(() => chapter ? mergeRoles(chapter, w.roleDraft) : { roles: [], conflicts: [] }, [chapter?.roles, w.roleDraft])
  const staleScript = w.scriptDraft && (w.scriptDraft.base.rev !== chapter?.rev || (w.scriptDraft.base.editorialResultJob ?? null) !== (chapter?.editorialResultJob ?? null))
  const text = w.draft.text ?? chapter?.text ?? ''
  const keyMissing = options.engine === 'laivox' && w.keyInfo?.configured === false
  const view = productionView(chapter, options, { keyMissing, engines: w.engines })
  const currentStatus = w.actions.get(chapter?.operation?.id)

  useEffect(() => {
    const observer = new ResizeObserver(entries => setWidth(entries[0].contentRect.width))
    observer.observe(root.current)
    return () => observer.disconnect()
  }, [])
  // Sheets and toasts sit between the top bar and the dock; both change height
  // with the window width, so their edges are measured rather than assumed.
  const insetsObserver = useRef(null)
  function placeInsets() {
    const node = root.current
    if (!node) return
    const { top, bottom } = workbenchInsets(node)
    if (node.style.getPropertyValue('--lv-top-inset') !== top + 'px') node.style.setProperty('--lv-top-inset', top + 'px')
    if (node.style.getPropertyValue('--lv-dock-inset') !== bottom + 'px') node.style.setProperty('--lv-dock-inset', bottom + 'px')
    for (const part of node.querySelectorAll(':scope > .lv-top, :scope > .lv-transport')) insetsObserver.current?.observe(part)
  }
  useLayoutEffect(() => {
    insetsObserver.current = new ResizeObserver(placeInsets)
    insetsObserver.current.observe(root.current)
    return () => insetsObserver.current.disconnect()
  }, [])
  useLayoutEffect(placeInsets)
  useEffect(() => { setChapterQuery('') }, [w.book])
  useEffect(() => {
    if (!chapter || chapter.isSnippet) return
    setShelfPick(current => current?.id === chapter.book ? current : { id: chapter.book, title: chapter.bookTitle })
  }, [chapter?.book, chapter?.isSnippet])
  // Until a chapter has been shown, the shelf opens with its newest book's
  // contents (the built-in samples on a fresh install): one click to listen.
  const autoPick = useRef(true)
  useEffect(() => {
    if (chapter) { autoPick.current = false; return }
    const first = books.value?.books?.[0]
    if (!autoPick.current || !onShelf || shelfPick || booksQuery || !first) return
    autoPick.current = false
    setShelfPick(first)
  }, [chapter, onShelf, books.value, shelfPick, booksQuery])
  useLayoutEffect(() => {
    setShelfQuery(''); setBatch(false); w.clearSelection()
    return () => selectingAll.current?.abort()
  }, [shelfBookId])
  useEffect(() => { if (width >= 1024) setShelfOpen(false) }, [width])
  useEffect(() => () => importing.current?.abort(), [])
  useEffect(() => {
    memory.theme = theme ?? w.settings.values.theme
    memory.skin = skin ?? w.settings.values.skin ?? 'paper'
    window.dispatchEvent(new Event('lv-theme-change'))
  }, [w.settings.values.theme, w.settings.values.skin, theme, skin])
  // Chapter-end handoff while the workbench is open (it owns navigation and
  // drafts). With the panel closed, index.jsx continues in the mini capsule.
  const advancing = useRef(false)
  useEffect(() => {
    if (!player.onEnded) return
    return player.onEnded(payload => {
      if (advancing.current) return
      const snap = player.getSnapshot()
      const endedChapter = payload?.chapter ?? snap.chapter ?? w.chapter?.id
      const endedJob = payload?.job ?? snap.job ?? null
      const hasPendingNewVersion = Boolean(w.hasPendingNewVersion?.(endedChapter, endedJob))
      const decision = continueDecision({ panelActive: isPanelActive?.() !== false, autoContinue: w.settings?.values?.autoContinue,
        nextId: w.chapter?.nextId, segments: snap.segments, dirty: w.dirty, open: w.chapter?.playbackJob?.open === true, hasPendingNewVersion })
      if (decision.action === 'stay') { w.flashNotice(deferText(() => t('有未保存的修改，已停在本章'))); return }
      if (decision.action !== 'workbench') return
      advancing.current = true
      const target = { chapter: decision.chapter, autoplay: true, autoContinue: true }
      const visit = w.creating ? w.navigate({ ...target, keepScene: true, keepCreation: true }) : nav(target)
      void visit.finally(() => { advancing.current = false })
    })
  }, [w.chapter?.id, w.chapter?.nextId, w.settings?.values?.autoContinue, w.dirty, w.creating])

  async function guardLeave() {
    if (typeof w.confirmLeaveWorkbench !== 'function') return true
    return w.confirmLeaveWorkbench()
  }
  function closePanel() {
    void (async () => {
      if (!await guardLeave()) return
      const hadSettings = scene.sheet === 'settings' || Boolean(w.panel)
      if (scene.sheet === 'casting') {
        setCastingCtx(null)
        w.setCastReviewState?.(prev => (prev ? { ...prev, open: false } : null))
      }
      if (scene.sheet === 'redo') {
        setRedoView({ view: 'form', ctx: null })
        w.setCastReviewState?.(prev => (prev ? { ...prev, open: false } : null))
      }
      w.setPanel(null); scene.closeSheet(); setTheme(null); setSkin(null)
      if (hadSettings) {
        try { window.dispatchEvent(new Event('lv-settings-closed')) } catch {}
      }
    })()
  }
  function notify(message) { w.flashNotice(message) }
  async function save(target, opts) { const isEvent = target && typeof target === 'object' && ('nativeEvent' in target || 'target' in target); try { await w.save(isEvent ? undefined : target, { preconfirmed: true, ...(opts ?? {}) }) } catch (error) { w.errors(error) } }
  async function saveCreation() { try { await w.save(null) } catch (error) { w.errors(error) } }
  function triggerInstantListen(targetChapter) {
    if (!targetChapter?.id) return
    const activeEngine = (w.engines ?? []).find(item => item.id === options.engine)
    if (options.engine === 'laivox' && hasKnownSynthQuotaBlock(w.keyInfo)) {
      setInstantConfirm({
        chapterId: targetChapter.id,
        mode: 'need_synth_quota',
        reason: 'synth_quota',
        engine: options.engine,
        engineLabel: resolveEngineLabel(options.engine, w.engines, { short: false }),
        clean: Boolean(options.clean),
      })
      return
    }
    const verdict = classifyInstantListen({
      engine: options.engine,
      clean: Boolean(options.clean),
      keyConfigured: w.keyInfo?.configured,
      isLocal: Boolean(activeEngine?.isLocal),
      engineConfigured: activeEngine ? activeEngine.configured !== false : true,
    })
    if (verdict.mode === 'auto') {
      setInstantConfirm(null)
      void w.generate('generate', false, '', { mode: 'reading', clean: false, listen: true })
      return
    }
    setInstantConfirm({
      chapterId: targetChapter.id,
      mode: verdict.mode,
      reason: verdict.reason,
      engine: options.engine,
      engineLabel: resolveEngineLabel(options.engine, w.engines, { short: false }),
      clean: Boolean(options.clean),
    })
  }
  async function saveCreationAndListen(autoBookTitle) {
    try {
      const committed = await w.save(null, autoBookTitle ? { autoBookTitle } : undefined)
      if (!committed) return
      const loaded = w.currentChapter?.() ?? committed
      scene.setScene('listen')
      if (loaded?.id) triggerInstantListen(loaded)
    } catch (error) {
      w.errors(error)
    }
  }
  async function openBookWithInstant(id, opts = {}) {
    const ok = await nav({ book: id })
    if (ok && opts?.instantListen) {
      const loaded = w.currentChapter?.()
      if (loaded?.id) triggerInstantListen(loaded)
    }
    return ok
  }
  useEffect(() => {
    if (!instantConfirm) return
    if (!chapter || chapter.id !== instantConfirm.chapterId || active || chapter.media?.some(part => part.ready)) {
      setInstantConfirm(null)
    }
  }, [chapter?.id, active, chapter?.media, instantConfirm])
  function exitShelfDetail() {
    setShelfDetail(false)
    if (batch) { selectingAll.current?.abort(); w.clearSelection(); setBatch(false) }
  }
  function chooseScene(value) {
    void (async () => {
      if (value === scene.scene) {
        if (scene.sheet) closePanel()
        return
      }
      const sameChapterToggle = ['studio', 'listen'].includes(scene.scene) && ['studio', 'listen'].includes(value) && Boolean(w.chapter?.id)
      if (!sameChapterToggle && !await guardLeave()) return
      if (scene.sheet || w.panel) {
        const hadSettings = scene.sheet === 'settings' || Boolean(w.panel)
        w.setPanel(null); scene.closeSheet(); setTheme(null); setSkin(null)
        if (hadSettings) {
          try { window.dispatchEvent(new Event('lv-settings-closed')) } catch {}
        }
      }
      if (w.dialog?.kind === 'plan') w.answer(null)
      if (value === 'library') exitShelfDetail()
      scene.setScene(value)
      if (value === 'listen' && w.chapter?.id) {
        w.wakePoll?.({ fast: true })
        const snap = player.getSnapshot()
        if (snap.pendingSwap && !['playing', 'buffering'].includes(snap.phase)) {
          player.applyPendingSwapNow?.()
        }
      }
    })()
  }
  function selectLibraryTab(value) {
    if (value !== 'books') exitShelfDetail()
    scene.setLibraryTab(value)
  }
  async function cancelCreation() {
    const appending = Boolean(w.appendBook)
    if (!await w.cancelCreation()) return
    if (appending) setShelfDetail(true)
    else exitShelfDetail()
    scene.setLibraryTab('books')
    scene.setScene('library')
  }
  function showOnShelf(book) {
    setBooksQuery('')
    books.first()
    setShelfPick(book)
    setShelfDetail(true)
    scene.setLibraryTab('books')
    scene.setScene('library')
  }
  async function nav(target) {
    const moved = Boolean(await w.navigate(target))
    if (moved) {
      setShelfOpen(false); setTheme(null); scene.closeSheet()
      scene.setScene(target.new ? 'studio' : 'listen')
      if (target.new) scene.setStudioTab('text')
    }
    return moved
  }
  function openQueue(scope = null) {
    void (async () => {
      if (!await guardLeave()) return
      setShelfOpen(false); w.setPanel(null); scene.closeSheet(); setTheme(null); setSkin(null)
      w.setQueueScope(scope); scene.openSheet('queue')
    })()
  }
  function blockedActions() {
    if (!w.blocked) return null
    return <div className="lv-blocked"><small>{t('{count} 个任务未结束。暂停的任务可继续或取消。', { count: w.blocked.total })}</small>
      <div className="lv-inline"><button onClick={() => openQueue({ book: w.blocked.book, chapter: w.blocked.chapter })}>{t("查看相关任务")}</button>
        {w.blocked.jobs.length === 1 && <button onClick={() => w.jobAction(w.blocked.jobs[0].id, 'cancel').finally(() => bumpActivity(n => n + 1))}>{t("取消该任务…")}</button>}</div></div>
  }
  async function openImport(task, meta = null) {
    if (importing.current) return
    const abort = new AbortController()
    importing.current = abort
    const name = meta?.name ?? ''
    setUploadState({ name, stage: 'reading' })
    const timer = setTimeout(() => {
      if (!abort.signal.aborted && importing.current === abort) setUploadState({ name, stage: 'parsing' })
    }, 450)
    try {
      const result = await task(abort.signal)
      if (!abort.signal.aborted) { w.showImport({ data: result, session: null }); scene.closeSheet(); setShelfOpen(false); w.refreshShelf() }
    } catch (error) { if (!abort.signal.aborted) w.errors(error) }
    finally {
      clearTimeout(timer)
      if (importing.current === abort) { importing.current = null; setUploadState(null) }
    }
  }
  function handleImportFile(file) {
    if (!file) return
    const dot = file.name.lastIndexOf('.')
    const ext = dot >= 0 ? file.name.slice(dot + 1).toLowerCase() : ''
    if (!IMPORT_ACCEPT_EXTS.has(ext)) {
      w.flashNotice(deferText(() => t('仅支持 TXT、EPUB、PDF、Markdown、DOCX、HTML 文件。')))
      return
    }
    if (file.size > MAX_IMPORT_BYTES) {
      w.flashNotice(deferText(() => t('文件大小超过 50 MiB 上限，请先分卷后导入。')))
      return
    }
    void openImport(signal => upload(file, signal), { name: file.name })
  }
  async function jumpBookmark() {
    const mark = chapter?.playback?.bookmark
    if (!mark) return
    if (!mark.job && Number.isSafeInteger(mark.start) && mark.start >= 0) {
      const idx = (player.getSnapshot().segments ?? []).findIndex(part => part && part.start <= mark.start && part.end > mark.start)
      if (idx >= 0 && player.getSnapshot().segments[idx]?.ready) {
        w.clearListen()
        player.seek(idx, 0)
        return
      }
      const el = document.querySelector(`[data-part-start="${mark.start}"]`)
      if (el?.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'center' })
      notify(deferText(() => t('音频已清理，已为你保留正文书签位置。')))
      return
    }
    try {
      w.clearListen()
      const updated = await w.refresh(undefined, mark.job, true)
      if (!updated || updated.playbackJob?.id !== mark.job || !updated.media[mark.n]?.ready) {
        if (updated) await w.refresh(undefined, null, true)
        notify(deferText(() => t('书签所指的音频已不可用。')))
        return
      }
      w.clearListen()
      player.seek(mark.n, mark.offset)
    } catch (error) { w.errors(error) }
  }
  function stepTo(n) {
    const snapshot = player.getSnapshot()
    const part = snapshot.segments[n]
    if (!part) return
    if (!part.ready) {
      w.flashNotice?.(deferText(() => t('此段尚未合成')))
      return
    }
    w.clearListen()
    player.seek(n)
  }
  function recastSelected() {
    if (!w.selection.size) return
    if (w.selection.size > 50) { notify(deferText(() => t('一次最多重新编剧 50 章，请分批选择'))); return }
    setShelfOpen(false)
    void w.generate('cast', true, deferText(() => t('会重新生成台词并覆盖手工修改。')), { batchBook: shelfBookId })
  }
  function changeSelection(action) {
    selectingAll.current?.abort()
    action()
  }

  const downloadDisclaimer = useDownloadDisclaimer(w.keyInfo?.termsPage)
  const [unmappedEngines, setUnmappedEngines] = useState([])
  const laivoxActive = options.engine === 'laivox' || Boolean(w.keyInfo?.configured)
  const [outageSignal, setOutageSignal] = useState(0)
  const lastOutageKey = useRef('')
  useEffect(() => {
    const opError = chapter?.operation?.engine === 'laivox' && LAIVOX_OUTAGE_ERRORS.has(chapter?.operation?.error)
      ? chapter.operation.error : ''
    const errKey = LAIVOX_OUTAGE_ERRORS.has(w.errorCode) ? `err:${w.errorCode}` : ''
    const nextKey = opError ? `op:${chapter?.operation?.id || ''}:${opError}` : errKey
    if (nextKey && nextKey !== lastOutageKey.current) {
      lastOutageKey.current = nextKey
      setOutageSignal(n => n + 1)
    } else if (!nextKey) {
      lastOutageKey.current = ''
    }
  }, [chapter?.operation?.id, chapter?.operation?.engine, chapter?.operation?.error, w.errorCode])
  const announcements = useAnnouncements({ enabled: laivoxActive, outageSignal })

  const shelf = <LibraryView books={books} chapters={shelfChapters} selectedBook={shelfBook} active={chapter?.id}
    mode={viewShelfMode} split={shelfSplit} openShelfDetail={() => setShelfDetail(true)} closeShelfDetail={exitShelfDetail} openBook={id => nav({ book: id })}
    booksQuery={booksQuery} changeBooksQuery={setBooksQuery} chapterQuery={shelfQuery} changeChapterQuery={setShelfQuery}
    selectShelfBook={setShelfPick} openChapter={id => nav({ chapter: id })} listenChapter={id => nav({ chapter: id, autoplay: true })} clearAudio={w.clearAudio}
    uploading={uploading} uploadState={uploadState} cancelUpload={() => importing.current?.abort()}
    importFile={() => fileInput.current?.click()} onDropImportFile={handleImportFile} create={() => nav({ new: true })}
    continueImport={id => openImport(signal => get('import/preview', { id, settled: 1 }, signal))}
    batch={batch} toggleBatch={() => {
      if (batch) { selectingAll.current?.abort(); w.clearSelection() }
      setBatch(!batch)
    }}
    selection={w.selection} toggleChapter={row => changeSelection(() => w.setSelection(current => {
      const next = new Map(current)
      if (next.has(row.id)) next.delete(row.id)
      else if (next.size < 500) next.set(row.id, row)
      return next
    }))} selectRows={(rows, append) => changeSelection(() => w.selectRows(rows, append))}
    invertRows={rows => changeSelection(() => w.invertRows(rows))} clearSelection={() => changeSelection(w.clearSelection)}
    selectBook={() => {
      selectingAll.current?.abort()
      const abort = new AbortController()
      selectingAll.current = abort
      void w.selectBook(shelfBookId, abort.signal)
    }} recastSelected={recastSelected}
    generateBatch={() => void w.generate('generate', true, '', { batchBook: shelfBookId })} generateStaleBatch={w.generateStaleBatch} disabled={busy}
    append={() => nav({ new: true, book: shelfBook.id, bookTitle: shelfBook.title })}
    exportState={w.exportState} exportFormat={w.exportFormat} setExportFormat={w.setExportFormat}
    exportBook={w.exportBook} cancelExport={w.cancelExport} confirmAudioDownload={downloadDisclaimer.requestDownload} openBookNotes={openNotes} openPresets={() => scene.openSheet('presets')} unmappedEngines={unmappedEngines} onArchiveImported={res => { const unmapped = res?.unmappedEngines ?? []; setUnmappedEngines(unmapped); w.refreshShelf?.(); if (res?.firstChapterId && !unmapped.length) void nav({ chapter: res.firstChapterId }) }} openSettings={focus => scene.openSheet('settings', focus)} options={options} engines={w.engines} notify={notify} renameBook={async (id, title) => {
      const saved = await w.renameBook(id, title)
      if (saved) setShelfPick(current => current?.id === id ? { ...current, title: title.trim() } : current)
      return saved
    }} deleteBook={async (id, meta) => {
      if (await w.deleteBook(id, meta)) {
        setShelfPick(current => current?.id === id ? null : current)
        if (shelfBookId === id) exitShelfDetail()
      }
    }}/>


  const appearance = { skin: skin ?? w.settings.values.skin ?? 'paper', theme: theme ?? w.settings.values.theme }
  const inProgress = (w.jobCounts.running ?? 0) + (w.jobCounts.queued ?? 0) + (w.jobCounts.paused ?? 0)
  const railBook = !chapter?.isSnippet && (chapter ? { id: chapter.book, title: chapter.bookTitle } : w.appendBook)
  const rail = <ChapterRail chapter={chapter} chapters={railChapters} query={chapterQuery} changeQuery={setChapterQuery}
    navigate={id=>nav({chapter:id})} create={railBook ? () => nav({ new: true, book: railBook.id, bookTitle: railBook.title }) : null}/>
  useEffect(() => {
    function onPaletteKeyDown(event) {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && (event.key === 'k' || event.key === 'K')) {
        if (event.defaultPrevented) return
        event.preventDefault()
        setPaletteOpen(value => !value)
      }
    }
    window.addEventListener('keydown', onPaletteKeyDown)
    return () => window.removeEventListener('keydown', onPaletteKeyDown)
  }, [])
  function handleEscapeSheet() {
    if (scene.sheet === 'casting' && castingEscapeRef.current && castingEscapeRef.current() === false) return
    if (scene.sheet === 'redo' && redoView.view === 'casting') {
      if (castingEscapeRef.current && castingEscapeRef.current() === false) return
      backToRedoForm()
      return
    }
    closePanel()
  }
  useEffect(() => {
    function onWindowKeyDown(event) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.target?.closest?.('dialog,[popover],.lv-sheet') || document.querySelector('dialog[open]')) return
      if (!scene.sheet && w.dialog?.kind !== 'plan') return
      event.preventDefault()
      if (w.dialog?.kind === 'plan' && scene.sheet !== 'settings') w.answer(null)
      else if (scene.sheet) handleEscapeSheet()
      else w.answer(null)
    }
    window.addEventListener('keydown', onWindowKeyDown)
    return () => window.removeEventListener('keydown', onWindowKeyDown)
  }, [scene.sheet, w.dialog?.kind, redoView.view])
  function keyDown(event) {
    if(event.defaultPrevented || event.target.closest('dialog,[popover],.lv-sheet'))return
    // Esc closes the open side panel even when focus has moved to the dock.
    if(event.key==='Escape' && (scene.sheet || w.dialog?.kind==='plan')){event.preventDefault();if(w.dialog?.kind==='plan' && scene.sheet!=='settings')w.answer(null);else if(scene.sheet)handleEscapeSheet();else w.answer(null);return}
    if(event.key==='Escape' && onShelf && viewShelfMode==='detail' && !event.target.closest('input,textarea,select')){event.preventDefault();exitShelfDetail();return}
    if(scene.scene==='listen' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing && !event.target.closest('input,textarea,select,[contenteditable="true"]') && (event.key==='m' || event.key==='M')){
      const snapshot=player.getSnapshot()
      const part=snapshot.segments?.[snapshot.n]
      if(Number.isSafeInteger(part?.id)){event.preventDefault();void w.toggleReviewMark?.(part.id)}
      return
    }
    if(event.target.closest('button,a,[role=tab],[role=listbox]'))return
    const action=shortcutAction(event)
    if(!action)return
    const snapshot=player.getSnapshot()
    const elapsed=snapshot.segments.slice(0,snapshot.n).reduce((sum,part)=>sum+(part.seconds||0),0)+snapshot.offset
    const actions={
      toggle:()=>{w.clearListen();player.toggle()},prev:()=>stepTo(snapshot.n-1),next:()=>stepTo(snapshot.n+1),
      slower:()=>player.speed(stepRate(snapshot.rate,-1)),faster:()=>player.speed(stepRate(snapshot.rate,1)),
      back10:()=>{if(snapshot.segments.every(part=>part.ready)){w.clearListen();player.seekTime(elapsed-10)}},
      forward10:()=>{if(snapshot.segments.every(part=>part.ready)){w.clearListen();player.seekTime(elapsed+10)}},
      search:()=>{if(width<1024){setShelfOpen(true);setTimeout(()=>root.current?.querySelector('[data-lv-chapter-search]')?.focus(),0)}else root.current?.querySelector('[data-lv-chapter-search]')?.focus()},
    }
    event.preventDefault();actions[action]?.()
  }
  const scrollViewKey = scene.scene === 'listen'
    ? `listen:${chapter?.id ?? ''}:${scene.immersive ? 'imm' : 'prose'}`
    : scene.scene === 'studio'
      ? `studio:${chapter?.id ?? ''}:${scene.studioTab}`
      : `scene:${scene.scene}`
  const scrollViewKeyRef = useRef(scrollViewKey)
  scrollViewKeyRef.current = scrollViewKey
  const getScrollMap = () => {
    if (!(memory.scrollByView instanceof Map)) memory.scrollByView = new Map()
    return memory.scrollByView
  }
  const handleSceneRoomScroll = event => {
    if (restoringScrollRef.current) return
    const map = getScrollMap()
    const key = scrollViewKeyRef.current
    if (map.has(key)) map.delete(key)
    map.set(key, event.currentTarget.scrollTop)
    while (map.size > 40) map.delete(map.keys().next().value)
  }
  useLayoutEffect(() => {
    const room = sceneRoomRef.current
    if (!room) return undefined
    if ((scene.scene === 'listen' && w.jumpAnchor && chapter?.id === w.jumpAnchor.chapter)
      || (scene.scene === 'studio' && studioFocus)) {
      return undefined
    }
    const saved = getScrollMap().get(scrollViewKey)
    restoringScrollRef.current = true
    const targetTop = Number.isFinite(saved) && saved > 0 ? saved : 0
    room.scrollTop = targetTop
    if (scrollFrameRef.current !== null) cancelAnimationFrame(scrollFrameRef.current)
    scrollFrameRef.current = requestAnimationFrame(() => {
      scrollFrameRef.current = null
      if (targetTop > 0 && Math.abs(room.scrollTop - targetTop) > 2) {
        room.scrollTop = Math.min(targetTop, Math.max(0, room.scrollHeight - room.clientHeight))
      }
      restoringScrollRef.current = false
    })
    return () => {
      if (scrollFrameRef.current !== null) {
        cancelAnimationFrame(scrollFrameRef.current)
        scrollFrameRef.current = null
      }
      restoringScrollRef.current = false
    }
  }, [scrollViewKey])
  const opActiveForPrimary = Boolean(chapter?.operation && ['queued', 'running', 'paused'].includes(chapter.operation.state))
  const hasCandidateBarForPrimary = Boolean(chapter?.editorialCandidateSummary && !opActiveForPrimary)
  const vip = w.voiceImpactPrompt
  const vipUnknown = Boolean(vip && (vip.scopeUnknown || vip.loading))
  const vipHasCurrentAction = Boolean(
    vip
    && !vipUnknown
    && !vip.currentChapterDone
    && (
      vip.audioReadyUnheard
      || (vip.currentChapterHasBaseline === true && (
        vip.canInstantSwitch
        || vip.currentChapterLines == null
        || vip.currentChapterLines > 0
      ))
    ),
  )
  const vipHasOthersAction = Boolean(vip && !vipUnknown && vip.otherChaptersCount > 0)
  const vipHasPrimary = Boolean(vipHasCurrentAction || vipHasOthersAction)
  const taskOwnedByOverlay = Boolean(
    w.blocked
    || (instantConfirm && chapter && instantConfirm.chapterId === chapter.id && !chapter.media?.some(p => p?.ready) && !opActiveForPrimary),
  )
  const primaryOwner = w.dialog
    ? 'modal'
    : scene.sheet
      ? 'sheet'
      : hasCandidateBarForPrimary
        ? 'candidate'
        : taskOwnedByOverlay
          ? 'task'
          : opActiveForPrimary
            ? 'active-op'
            : vipHasPrimary
              ? 'voice-impact'
              : 'stage'
  const voiceImpactPrimaryClass = primaryOwner === 'voice-impact' ? 'lv-primary' : 'lv-subtle'
  const vipOtherBatchLabel = vip && vip.otherChaptersCount > 500
    ? t('先更新前 500 章')
    : t('批量更新其他 {count} 章', { count: vip?.otherChaptersCount ?? 0 })
  const runVipOtherBatch = () => {
    if (!vip) return
    void w.generateStaleBatch?.(vip.bookId, {
      chapterIds: Array.isArray(vip.batchChapterIds) ? vip.batchChapterIds : (Array.isArray(vip.otherChapterIds) ? vip.otherChapterIds.slice(0, 500) : null),
      totalMatchedCount: vip.otherChaptersCount,
      mode: vip.planMode,
      engine: vip.planEngine,
    })
  }
  return <main ref={root} lang={getLanguage()} className="lv-ui lv-workbench" data-skin={appearance.skin} data-theme={appearance.theme} onKeyDown={keyDown} tabIndex={-1}>
    <input ref={fileInput} type="file" hidden accept=".txt,.epub,.pdf,.md,.markdown,.docx,.html,.htm" onChange={event=>{
      const file=event.target.files?.[0];event.target.value='';handleImportFile(file)
    }}/>
    <TopBar chapter={chapter} draftBookTitle={w.appendBook?.title} books={books.value?.books} openBook={id=>nav({book:id})} scene={scene.scene} setScene={chooseScene} tasks={inProgress} activeTasks={(w.jobCounts.running ?? 0) + (w.jobCounts.queued ?? 0)} pausedTasks={w.jobCounts.paused ?? 0} openQueue={()=>openQueue()} openSettings={()=>scene.openSheet('settings')} openRail={()=>setShelfOpen(true)}/>
    <div className="lv-shell-body">
      {width>=1024 && (scene.scene==='listen' || scene.scene==='studio') && (chapter || w.booting) && rail}
      <div className="lv-workspace-area">
      <div className="lv-scene-pane">
      <div className="lv-scene-room" ref={sceneRoomRef} onScroll={handleSceneRoomScroll}>
        {w.error && !scene.sheet && scene.sheet !== 'settings' && <div className="lv-inline lv-error lv-workbench-error" role="alert"><span className="lv-workbench-error-text">{w.error}</span>{w.memory.activeId && !w.creationSaved && <button type="button" className="lv-subtle" onClick={()=>w.reloadChapter().then(w.clearError).catch(w.errors)}>{t("重新加载")}</button>}</div>}
        {blockedActions()}
        {w.voiceImpactPrompt && (scene.scene === 'listen' || scene.scene === 'studio') && (
          <div className="lv-voice-impact-bar" role="status" aria-live="polite">
            <span className="lv-voice-impact-text">
              {w.voiceImpactPrompt.loading
                ? t('正在核对更新范围')
                : w.voiceImpactPrompt.scopeUnknown
                  ? t('未能获取更新范围')
                  : w.voiceImpactPrompt.currentChapterHasBaseline === false
                    ? t('已更新「{names}」音色 · 本章继续制作时生效 · 本书另有 {others} 章待更新', {
                        names: w.voiceImpactPrompt.changedRoleNames.join('、'),
                        others: w.voiceImpactPrompt.otherChaptersCount,
                      })
                    : w.voiceImpactPrompt.currentChapterDone
                      ? t('已开始更新本章 · 本书另有 {others} 章待更新', { others: w.voiceImpactPrompt.otherChaptersCount })
                      : w.voiceImpactPrompt.canInstantSwitch
                        ? t('已更新「{names}」音色 · 本章所需音轨已在缓存中（无需重新合成）', { names: w.voiceImpactPrompt.changedRoleNames.join('、') })
                        : w.voiceImpactPrompt.currentChapterLines != null
                          ? (w.voiceImpactPrompt.otherChaptersCount > 0
                            ? t('已更新「{names}」音色 · 影响本章 {lines} 句（其余 {reused} 句复用缓存）及本书其他 {others} 章', {
                              names: w.voiceImpactPrompt.changedRoleNames.join('、'),
                              lines: w.voiceImpactPrompt.currentChapterLines,
                              reused: w.voiceImpactPrompt.currentChapterReused ?? 0,
                              others: w.voiceImpactPrompt.otherChaptersCount,
                            })
                            : t('已更新「{names}」音色 · 影响本章 {lines} 句（其余 {reused} 句复用缓存）', {
                              names: w.voiceImpactPrompt.changedRoleNames.join('、'),
                              lines: w.voiceImpactPrompt.currentChapterLines,
                              reused: w.voiceImpactPrompt.currentChapterReused ?? 0,
                            }))
                          : t('已更新「{names}」音色 · 已标记受影响章节待更新', { names: w.voiceImpactPrompt.changedRoleNames.join('、') })}
            </span>
            <div className="lv-inline">
              {vipUnknown ? (
                !w.voiceImpactPrompt.loading && <button type="button" className="lv-subtle" disabled={busy} onClick={() => void w.retryVoiceImpact?.()}>
                  {t('重试')}
                </button>
              ) : <>
                {vipHasCurrentAction && (w.voiceImpactPrompt.audioReadyUnheard ? (
                  <button type="button" className={voiceImpactPrimaryClass} disabled={busy} onClick={() => void w.switchToReadyVoiceAudio?.(w.voiceImpactPrompt.updatingJobId, { autoplay: true })}>
                    {t('新版音频已就绪 · 立即收听')}
                  </button>
                ) : w.voiceImpactPrompt.canInstantSwitch ? (
                  <button type="button" className={voiceImpactPrimaryClass} disabled={busy} onClick={() => void w.applyCachedPlan?.({
                    engine: w.voiceImpactPrompt.planEngine,
                    mode: w.voiceImpactPrompt.planMode,
                    expectedPlanSig: w.voiceImpactPrompt.planSig,
                  })}>
                    {t('立即切换已缓存音轨（不耗额度）')}
                  </button>
                ) : (w.voiceImpactPrompt.currentChapterHasBaseline === true && (w.voiceImpactPrompt.currentChapterLines == null || w.voiceImpactPrompt.currentChapterLines > 0)) && (
                  <button type="button" className={voiceImpactPrimaryClass} disabled={busy || w.voiceImpactPrompt.updating} onClick={() => void w.generate('generate', false, '', {
                    ...(w.voiceImpactPrompt.planEngine ? { engine: w.voiceImpactPrompt.planEngine } : {}),
                    ...(w.voiceImpactPrompt.planMode ? { mode: w.voiceImpactPrompt.planMode } : {}),
                    ...(w.voiceImpactPrompt.planProvider ? { editorialProvider: w.voiceImpactPrompt.planProvider } : {}),
                    voiceUpdateOnly: true,
                    ...(w.voiceImpactPrompt.impactSig ? { expectedImpactSig: w.voiceImpactPrompt.impactSig } : {}),
                    ...(Array.isArray(w.voiceImpactPrompt.missingKeys) ? { expectedMissingKeys: w.voiceImpactPrompt.missingKeys } : {}),
                    ...(Number.isFinite(w.voiceImpactPrompt.currentChapterLines) ? { expectedMissingCount: w.voiceImpactPrompt.currentChapterLines } : {}),
                    ...(Number.isFinite(w.voiceImpactPrompt.currentChapterChars) ? { expectedMissingChars: w.voiceImpactPrompt.currentChapterChars } : {}),
                  })}>
                    {w.voiceImpactPrompt.updating
                      ? t('正在更新本章…')
                      : w.voiceImpactPrompt.currentChapterLines != null
                        ? t('仅更新本章 {count} 句', { count: w.voiceImpactPrompt.currentChapterLines })
                        : t('更新本章音频')}
                  </button>
                ))}
                {vipHasOthersAction && (
                  <button type="button" className={vipHasCurrentAction ? undefined : voiceImpactPrimaryClass} disabled={busy} onClick={runVipOtherBatch}>
                    {vipOtherBatchLabel}
                  </button>
                )}
              </>}
              <button type="button" className="lv-subtle" onClick={() => w.dismissVoiceImpact?.()}>
                {t('忽略')}
              </button>
            </div>
          </div>
        )}
        <AnnouncementBanner
          announcements={announcements}
          hasOtherBanner={Boolean((w.error && !scene.sheet && scene.sheet !== 'settings') || w.blocked)}
          onMore={() => scene.openSheet('settings', 'announcements')}
        />
        {scene.scene==='quick' && <QuickStudioScene w={w} books={books.value} openSettings={focus=>scene.openSheet('settings', focus)} openVoices={()=>chooseScene('voices')} onOpenChapter={id=>nav({chapter:id})} preset={quickPreset} confirmAudioDownload={downloadDisclaimer.requestDownload}/>}
        {scene.scene==='voices' && <VoiceLibraryScene w={w} openSettings={focus=>scene.openSheet('settings', focus)} onTryQuick={openQuickWithVoice}/>}
        {scene.scene==='listen' && <StageScene w={w} player={player} immersive={scene.immersive} setImmersive={scene.setImmersive} navigate={id=>nav({chapter:id})} listenFrom={w.listenFrom} seekPlayback={w.seekPlayback} interactLiveBlock={w.interactLiveBlock} onRetryPart={w.retryFailedPart} auditionOperationId={w.auditionOperationId} onExitAudition={w.exitOperationAudition} create={()=>nav({new:true})} openImport={()=>{ if (!uploading) fileInput.current.click() }} books={books.value?.books} openBook={id=>nav({book:id})} openLibrary={()=>chooseScene('library')} openStudio={tab => { if (tab) { scene.setStudioTab(tab); if (scene.scene !== 'studio') scene.setScene('studio', { keepStudioTab: true }) } else chooseScene('studio') }} openStudioScript={() => { scene.setStudioTab('script'); if (scene.scene !== 'studio') scene.setScene('studio', { keepStudioTab: true }) }} hasUnsavedStudioDraft={Boolean(w.scriptDraft || Object.keys(w.draft).length > 0)} hasActiveSheet={Boolean(scene.sheet)} primaryOwner={primaryOwner} openGuide={() => scene.openSheet('settings', 'guide')} openNotes={openNotes} openLineInStudio={openLineInStudio} openCasting={openCasting} openRedo={view => openRedoSheet(view)} instantConfirm={instantConfirm} uploading={uploading} uploadState={uploadState} cancelUpload={() => importing.current?.abort()} onConfirmInstant={()=>{setInstantConfirm(null);void w.generate('generate',false,'',{mode:'reading',listen:true})}} onInstantEdge={()=>{setInstantConfirm(null);void w.generate('generate',false,'',{engine:'edge',mode:'reading',clean:false,listen:true})}} onConnectLaivox={()=>{setInstantConfirm(null);scene.openSheet('settings','laivox')}} onDismissInstant={()=>setInstantConfirm(null)}/>}
        {scene.scene==='studio' && <StudioScene w={w} player={player} width={width} primaryOwner={primaryOwner} openLexicon={() => scene.openSheet('lexicon')} openVoices={() => chooseScene('voices')} lexiconRev={lexiconRev} tab={scene.studioTab} change={scene.setStudioTab} roleData={roleData} staleScript={staleScript} saveCreation={saveCreation} saveCreationAndListen={saveCreationAndListen} cancelCreation={cancelCreation} openQueue={()=>openQueue({chapter:chapter?.id})} externalFocus={studioFocus} onExternalFocusApplied={()=>setStudioFocus(null)}/>}
        {scene.scene==='library' && <LibraryScene create={()=>nav({new:true})} creatingDisabled={busy} importFile={()=>fileInput.current.click()} uploading={uploading}
          tab={page==='import' && w.importEntry ? 'books' : scene.libraryTab} setTab={page==='import' && w.importEntry ? null : selectLibraryTab}
          compactHeader={scene.libraryTab==='books' && !(page==='import' && w.importEntry) && viewShelfMode==='detail'}
          split={scene.libraryTab==='books' && !(page==='import' && w.importEntry) && viewShelfMode==='split'}>
          {scene.libraryTab==='snippets' && !(page==='import' && w.importEntry) ? <SnippetsView useSessions={useSessions} version={w.shelfVersion} decide={w.decide} notify={notify} confirmAudioDownload={downloadDisclaimer.requestDownload}
            open={(chapter,job)=>nav({chapter,job,autoplay:true})} openBook={showOnShelf} forget={w.forgetBooks}
            renamed={book=>{w.refreshShelf();if(chapter?.book===book)void w.refresh().catch(()=>{})}} openSettings={()=>scene.openSheet('settings','storage')}/>
          : page==='import' && w.importEntry ? <ImportPreview key={w.importEntry.data.id} entry={w.importEntry} close={()=>w.setPage('reader')} refresh={w.refreshShelf} decide={w.decide} openBook={openBookWithInstant} published={()=>notify(deferText(() => t('电子书已导入到书架。')))}/> : shelf}
        </LibraryScene>}
      </div>
      {!scene.sheet && !w.dialog && <ToastRegion message={w.notice} onDismiss={w.clearNotice}/>}
      </div>
      {scene.sheet==='casting' && <Sheet
        key={castingCtx?.token ?? 'casting'}
        title={castingCtx?.purpose === 'review' ? t('核对配音阵容') : castingCtx?.mode === 'reading' ? t('朗读音色') : t('配音阵容')}
        className="lv-sheet-casting"
        autoFocus={castingCtx?.autoFocus !== false}
        inlineNotice={w.notice}
        onDismissNotice={w.clearNotice}
        onEscape={() => (castingEscapeRef.current ? castingEscapeRef.current() : true)}
        close={closeCasting}>
        <CastingSheet
          w={w}
          initialContext={castingCtx}
          escapeRef={castingEscapeRef}
          close={closeCasting}
          onSwitchToCurrentChapter={() => openCasting({ purpose: 'adjust', autoFocus: true })}
        />
      </Sheet>}
      {scene.sheet==='redo' && chapter && <Sheet
        title={redoView.view === 'casting'
          ? (redoView.ctx?.purpose === 'review' ? t('核对配音阵容') : redoView.ctx?.mode === 'reading' ? t('朗读音色') : t('配音阵容'))
          : t('重新制作本章')}
        className={redoView.view === 'casting' ? 'lv-sheet-redo lv-sheet-casting' : 'lv-sheet-redo'}
        autoFocus={redoView.view === 'casting' ? redoView.ctx?.autoFocus !== false : true}
        inlineNotice={w.notice}
        onDismissNotice={w.clearNotice}
        onEscape={() => {
          if (redoView.view === 'casting') {
            if (castingEscapeRef.current && castingEscapeRef.current() === false) return false
            backToRedoForm()
            return false
          }
          return true
        }}
        close={closeRedo}>
        {redoView.view === 'casting'
          ? <CastingSheet
              key={redoView.ctx?.token ?? 'redo-casting'}
              w={w}
              scope="continuation"
              initialContext={redoView.ctx}
              escapeRef={castingEscapeRef}
              onBack={backToRedoForm}
              close={closeRedo}
            />
          : <RedoSheet
              w={w}
              chapter={chapter}
              close={closeRedo}
              discard={discardRedo}
              openContinuationCasting={ctx => {
                const isReview = ctx?.purpose === 'review'
                const reviewOwner = isReview
                  ? (ctx?.ownerCandidateVersionId ?? w.castReviewState?.ownerCandidateVersionId ?? w.castReviewState?.candidateVersionId ?? w.castReviewState?.review?.candidateVersionId ?? null)
                  : null
                const reviewEngine = isReview
                  ? (ctx?.engine ?? w.castReviewState?.review?.engine ?? w.castReviewState?.engine ?? null)
                  : (ctx?.engine ?? null)
                setRedoView(prev => {
                  const sameReview = Boolean(
                    prev?.view === 'casting'
                    && isReview
                    && prev.ctx?.purpose === 'review'
                    && prev.ctx?.chapterId === chapter.id
                    && (prev.ctx?.ownerCandidateVersionId ?? null) === reviewOwner
                    && (prev.ctx?.engine ?? null) === reviewEngine,
                  )
                  return {
                    view: 'casting',
                    ctx: {
                      ...ctx,
                      bookId: chapter.book,
                      bookTitle: chapter.bookTitle,
                      chapterId: chapter.id,
                      ...(reviewOwner ? { ownerCandidateVersionId: reviewOwner } : {}),
                      ...(reviewEngine ? { engine: reviewEngine } : {}),
                      autoFocus: true,
                      token: sameReview ? prev.ctx.token : Date.now(),
                    },
                  }
                })
              }}
              focusReturnRef={redoFocusRef}
            />}
      </Sheet>}
      {scene.sheet==='queue' && <Sheet title={t("任务")} className="lv-sheet-queue" inlineNotice={w.notice} onDismissNotice={w.clearNotice} close={closePanel}>
        <QueueSheet scope={w.queueScope} clearScope={()=>w.setQueueScope(null)} actions={w.actions} refreshKey={activity} decide={w.decide} notify={notify}
          packPage={w.packLink || w.keyInfo?.packPage} onPreparePack={w.preparePackLink}
          run={async(id,action,extra)=>{const result=await w.jobAction(id,action,extra);bumpActivity(n=>n+1);return result}} close={closePanel} open={(chapter,job)=>nav({chapter,job})} openStorage={()=>scene.openSheet('settings','storage')}/>
      </Sheet>}
      </div>
    </div>
    {(scene.scene === 'listen' || scene.scene === 'studio') && !(scene.scene === 'studio' && w.creating) && !(scene.scene === 'studio' && ['queued', 'running'].includes(chapter?.operation?.state) && (chapter?.operation?.purpose === 'cast' || ['scripting', 'metadata', 'cleaning'].includes(chapter?.operation?.stage))) && <SaveBar w={w} save={save}/>}
    {!(scene.scene === 'listen' && (!chapter || (!chapter.media?.some(part => part?.ready) && !['queued', 'running', 'paused'].includes(chapter.operation?.state))) && !player.getSnapshot().segments.length) && <TransportDock player={player} chapter={chapter} view={view} listenTarget={chapter?.id ? w.getListenTarget?.(chapter.id) : null} engines={w.engines} refresh={w.refresh} listenOlder={w.listenOlder} listenNewVersion={w.listenNewVersion} unpinPlaybackJob={w.unpinPlaybackJob} notify={notify} listenFrom={w.listenFrom} seekPlayback={w.seekPlayback} onRetryPart={w.retryFailedPart} clearListen={w.clearListen} jumpBookmark={chapter?.playback?.bookmark?jumpBookmark:null} clearAudio={chapter?.media?.some(part=>part.ready)?()=>w.clearAudio({chapter:chapter.id}):null} openNotes={openNotes} confirmAudioDownload={downloadDisclaimer.requestDownload} hideGapNotice={scene.scene === 'listen' && scene.immersive} hideNewerLink={scene.scene === 'listen'}/>}
    {shelfOpen && width<1024 && <Overlay title={t("目录")} variant="shelf" close={()=>setShelfOpen(false)} {...appearance}>{rail}<button onClick={()=>{setShelfOpen(false);chooseScene('library')}}>{t("打开书架")}</button></Overlay>}
    {scene.sheet==='settings' && <Sheet title={t("设置")} className="lv-sheet-settings" inlineNotice={w.notice} onDismissNotice={w.clearNotice} close={closePanel}>{w.error && <p className="lv-settings-top-error" role="alert">{w.error}</p>}<SettingsSheet focus={scene.focus} w={w} space={books.value?.space} player={player} announcements={announcements} laivoxActive={laivoxActive} openVoices={() => chooseScene('voices')} openScene={name => chooseScene(name)}/></Sheet>}
    {scene.sheet==='notes' && notesTarget?.book && <Sheet title={t("听书批注")} inlineNotice={w.notice} onDismissNotice={w.clearNotice} close={closePanel}><NotesSheet key={notesTarget.book || 'none'} book={notesTarget.book} bookTitle={notesTarget.bookTitle} draftNote={notesTarget.draft} navigate={target => void nav(target)} close={closePanel} notify={notify} onChanged={() => void w.reloadNotes()}/></Sheet>}
    {scene.sheet==='lexicon' && <Sheet title={t("发音词典")} inlineNotice={w.notice} onDismissNotice={w.clearNotice} close={closePanel}><LexiconSheet bookId={chapter?.book ?? null} bookTitle={chapter?.bookTitle ?? ''} notify={notify} decide={w.decide} onChanged={() => { setLexiconRev(v => v + 1); void w.refresh?.(undefined, undefined, true) }}/></Sheet>}
    {scene.sheet==='presets' && <Sheet title={t("配音方案与批量制作")} inlineNotice={w.notice} onDismissNotice={w.clearNotice} close={closePanel}><PresetsSheet bookId={(shelfBook?.id && shelfBook.id !== 'chat_readings') ? shelfBook.id : (!chapter?.isSnippet ? (chapter?.book ?? null) : null)} bookTitle={(shelfBook?.id && shelfBook.id !== 'chat_readings') ? (shelfBook?.title ?? '') : (!chapter?.isSnippet ? (chapter?.bookTitle ?? '') : '')} hasDirtyDraft={Boolean(w.dirty)} engines={w.engines} currentEngine={options.engine} currentMode={options.mode} selectedChapterIds={[...w.selection.keys()]} unmappedEngines={unmappedEngines} notify={notify} decide={w.decide} openSettings={focus => scene.openSheet('settings', focus)} onApplied={() => { w.refreshShelf?.(); void w.refresh?.(undefined, undefined, true) }}/></Sheet>}
    {w.dialog?.kind==='plan' && <Sheet key="plan" title={t("制作单")} className="lv-sheet-plan" suspended={scene.sheet === 'settings'} inlineNotice={w.notice} onDismissNotice={w.clearNotice} close={()=>w.answer(null)}><PlanSheet dialog={w.dialog} answer={w.answer} narratorSetting={w.settings.values.laivoxNarratorDefault} account={w.keyInfo?.account} keyInfo={w.keyInfo} packRequest={w.packRequest} packIdentity={w.packIdentity} openSettings={focus => scene.openSheet('settings', focus)} engines={w.engines}/></Sheet>}
    {w.dialog && w.dialog.kind!=='plan' && <Decision dialog={w.dialog} answer={w.answer} {...appearance}/>}
    {w.settingsLoaded && w.confirmedTermsVersion !== CURRENT_TERMS_VERSION && <TermsConsentDialog
      keyInfo={w.keyInfo}
      onConfirm={w.confirmTerms}
      {...appearance}
    />}
    <CommandPalette open={paletteOpen} close={()=>setPaletteOpen(false)} setScene={chooseScene} openSheet={(name, focus)=>scene.openSheet(name, focus)} togglePlayback={()=>{w.clearListen();player.toggle()}} playing={['playing','buffering'].includes(player.getSnapshot().phase)} books={books.value?.books} chapters={railChapters.value} openBook={id=>nav({book:id})} openChapter={id=>nav({chapter:id})}/>
    <DownloadDisclaimerDialog
      open={downloadDisclaimer.open}
      tier={downloadDisclaimer.tier}
      termsPage={downloadDisclaimer.termsPage}
      onConfirm={downloadDisclaimer.confirmDownload}
      onCancel={downloadDisclaimer.cancelDownload}
      {...appearance}
    />
  </main>
}
