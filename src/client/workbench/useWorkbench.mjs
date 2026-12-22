import { deferText, displayText, isDeferredText, translate as t } from '../i18n/locale.mjs'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { explain, formatBytes, get, post, url } from '../api.mjs'
import { nextPollDelay } from './polling.mjs'
import { EXTRACT_SCRIPT, rebaseScriptDraft } from '../../domain/script-lines.mjs'
import { chapterBase, clearLastChapter, dropRoleVoice, getViewContext, hydrateMediaFromCache, lastChapterKey, liftDraftBase, loadStagedVoices, markStagedVoiceState, mediaPartsDigest, mergeProgress, mergeRoles, rememberJobPartTexts, removeStagedVoice, resolveRoleConflict, roleDraftUpdate, saveStagedVoices, setViewContext, upsertStagedVoice } from './state.mjs'
import { decideListen, decideLiveBlockAction, decidePlaybackSeek, runFollowListen } from '../player/listenPlan.mjs'
import { invalidateMarks } from '../player/useMarks.mjs'
import { KEEP_PREVIOUS_AUDIO } from '../../domain/production.mjs'
import { CURRENT_TERMS_VERSION } from '../../domain/workflow.mjs'
import { estimateAiCalls } from '../../domain/ai.mjs'
import { BUILTIN_MANIFESTS } from '../../domain/engine-caps.mjs'
import { createSettingsQueue } from './settingsQueue.mjs'
import { openUsageDay } from './laivox.mjs'
import { clearDraft, draftGeneration, draftKey, draftWindowId, loadDraft, saveDraft } from './draftSession.mjs'
import { defaultEditorialProviderFor, hasKnownAiQuotaBlock, hasKnownSynthQuotaBlock } from './laivoxCapabilities.mjs'
import { diffNewPausedJobs, pauseActionSpec, pauseNoticeFor, pauseNoticeKey, scanPausedJobs } from './pauseNotice.mjs'
import { ensurePackLink, notePackOpened, clearPackReturn, takePackReturn, usePackLink } from './packLink.mjs'

const pageSize = 80
const activeJob = job => ['queued', 'running', 'paused'].includes(job?.state)
const unknown = error => !error.status || error.status >= 500 || error.message === 'SERVICE_UNAVAILABLE'
const modeOptions = ({ engine, mode, clean, selection }) => ({ engine, mode, clean, selection })
// Fields that change what the workbench renders. Polls with an unchanged
// signature skip the React update but still hand the fresh value back.
const signatureOf = view => [
  view?.rev, view?.rolesRev, view?.editorialResultJob, view?.cleanPreviewJob,
  view?.operation?.id, view?.operation?.state, view?.operation?.rev,
  // Progress inside a running job: without these, cleaning and scripting
  // batches (and the production mosaic) would not repaint until synthesis.
  view?.operation?.stage, view?.operation?.total,
  view?.operation?.counts?.clean?.done, view?.operation?.counts?.clean?.total,
  view?.operation?.counts?.cast?.done, view?.operation?.counts?.cast?.total,
  view?.operation?.synthesis?.done, view?.operation?.synthesis?.total, view?.operation?.synthesis?.retake ? 1 : 0,
  view?.operation?.ai?.requests, view?.operation?.error,
  view?.operation?.cloudPhase ?? '', view?.operation?.cloudMetaDone ? 1 : 0,
  view?.operation?.scriptedLines ?? 0, view?.operation?.stageStartedAt ?? 0,
  view?.operation?.live?.stage ?? '',
  view?.operation?.live?.planned ? JSON.stringify(view.operation.live.planned) : '',
  view?.operation?.pauseReason, view?.operation?.laivoxPause?.kind, view?.operation?.laivoxPause?.until, view?.operation?.autoResume?.at, view?.operation?.live?.removed?.length,
  view?.operation?.live?.cast?.items?.length ?? 0,
  Array.isArray(view?.operation?.live?.notes) ? view.operation.live.notes.join('|') : '',
  view?.operation?.scope, view?.operation?.retake ? 1 : 0,
  Array.isArray(view?.operation?.ranges) ? view.operation.ranges.map(range => range.join(':')).join(',') : '',
  Array.isArray(view?.operation?.partIds) ? view.operation.partIds.join(',') : '',
  Array.isArray(view?.media) ? view.media.length : 0,
  Array.isArray(view?.media) ? view.media.reduce((count, part) => count + (part.ready ? 1 : 0), 0) : 0,
  view?.playbackJob?.id,
  view?.playbackJob?.state,
  view?.playbackJob?.open ? 1 : 0,
  view?.playbackJob?.mode,
  view?.playbackJob?.engine,
  view?.playbackStale ? 1 : 0,
  view?.staleReason ?? '',
  view?.voiceDirty ? 1 : 0,
  view?.accepted ? 1 : 0,
  view?.acceptedPlanSig ?? '',
  view?.audioDiff?.planSig ?? '',
  view?.audioDiff?.missingCount ?? '',
  view?.audioDiff?.canInstantSwitch ? 1 : 0,
  view?.editorialCandidateSummary?.versionId ?? '',
  Array.isArray(view?.editorialCandidate?.diffs) ? view.editorialCandidate.diffs.length : -1,
  view?.hasPreviousEditorial ? 1 : 0,
  view?.playback?.pinnedJob ?? '',
  view?.playback?.pinnedAt ?? 0,
  view?.playback?.pinMode ?? '',
  view?.newerComplete?.id ?? '',
  view?.bookDefaultEngine ?? '',
  view?.cachedModes?.reading?.jobId ?? '',
  view?.cachedModes?.multi?.jobId ?? '',
  view?.previousComplete?.id,
].join('|')

// Audio started elsewhere (the chat, the capsule) that the workbench should open.
const livePlayback = player => {
  const live = player.getSnapshot()
  return live.chapter && live.job && ['playing', 'buffering', 'paused', 'blocked'].includes(live.phase) ? live : null
}

export { CURRENT_TERMS_VERSION }

export function useWorkbench(player, navigation, memory) {
  const pending = useSyncExternalStore(navigation.subscribe, navigation.getSnapshot)
  const active = useRef(null)
  const [chapter, setChapter] = useState(null)
  const [creation, setCreation] = useState(memory.creation ?? null)
  const [, redraw] = useState(0)
  const [options, setOptions] = useState(() => memory.options ?? modeOptions(memory.settings.values))
  const optionsRef = useRef(options)
  optionsRef.current = options
  const [models, setModels] = useState(null)
  const [keyInfo, setKeyInfo] = useState(null)
  const [keySavedAt, setKeySavedAt] = useState(0)
  const [resumedAfterKey, setResumedAfterKey] = useState(() => new Set())
  const [savingRoleIds, setSavingRoleIds] = useState(() => new Set())
  const keyRead = useRef(0)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [blocked, setBlocked] = useState(null)
  const [dialog, setDialog] = useState(null)
  const [page, setPage] = useState('reader')
  const [panel, setPanel] = useState(null)
  const [importEntry, setImportEntry] = useState(null)
  const [shelfVersion, changeShelf] = useState(0)
  const shelfBumpTimer = useRef(null)
  function bumpShelfSoon() {
    if (shelfBumpTimer.current) return
    shelfBumpTimer.current = setTimeout(() => {
      shelfBumpTimer.current = null
      changeShelf(n => n + 1)
    }, 1000)
  }
  const [selection, setSelection] = useState(new Map())
  const [queueScope, setQueueScope] = useState(null)
  const [jobCounts, setJobCounts] = useState({})
  const countsRef = useRef(null)
  const [actions, setActions] = useState(new Map())
  const [voiceImpactPrompt, setVoiceImpactPrompt] = useState(null)
  const [stagedVoices, setStagedVoices] = useState(() => loadStagedVoices('local'))
  const stagedVoicesRef = useRef(stagedVoices)
  stagedVoicesRef.current = stagedVoices
  const stagedFlushInFlightRef = useRef(new Set())
  const updateStagedVoices = useCallback(updater => {
    setStagedVoices(prev => {
      const next = typeof updater === 'function' ? updater(prev) : updater
      saveStagedVoices(next, 'local')
      return next
    })
  }, [])
  const stageRoleVoice = useCallback(entry => {
    if (!entry?.bookId || !entry?.roleId || !entry?.voicePatch) return null
    let added = null
    updateStagedVoices(prev => {
      const next = upsertStagedVoice(prev, entry)
      added = next.find(item => item.bookId === entry.bookId && item.roleId === entry.roleId) ?? null
      return next
    })
    flashNotice(deferText(() => t('已预选新音色，当前制作任务完成后将自动应用')))
    return added
  }, [updateStagedVoices])
  const cancelStagedVoice = useCallback((bookId, roleId) => {
    updateStagedVoices(prev => removeStagedVoice(prev, bookId, roleId))
    flashNotice(deferText(() => t('已取消待应用音色')))
  }, [updateStagedVoices])
  const flushStagedVoices = useCallback(async ({ allowPaused = false, forceConflict = false, targetBookId = null } = {}) => {
    const entries = stagedVoicesRef.current
    if (!entries.length) return
    const byBook = new Map()
    for (const item of entries) {
      if (targetBookId && item.bookId !== targetBookId) continue
      if (!byBook.has(item.bookId)) byBook.set(item.bookId, [])
      byBook.get(item.bookId).push(item)
    }
    for (const [bookId, list] of byBook) {
      if (!allowPaused && !forceConflict && list.some(item => item.needsPausedConfirm || item.conflict)) continue
      const flushKey = bookId
      if (stagedFlushInFlightRef.current.has(flushKey)) continue
      stagedFlushInFlightRef.current.add(flushKey)
      try {
        const snapshotRoles = list.map(item => ({ id: item.roleId, voices: item.voicePatch }))
        const maxSeq = Math.max(...list.map(item => item.seq ?? 0))
        const batchOpKey = list
          .slice()
          .sort((a, b) => a.roleId.localeCompare(b.roleId))
          .map(item => item.entryId || String(item.seq ?? 0))
          .join(',')
        const baseRolesRev = list.find(item => Number.isSafeInteger(item.baseRolesRev))?.baseRolesRev
        const runSave = async rev => post('role/save-book', {
          book: bookId,
          ...(Number.isSafeInteger(rev) ? { baseRolesRev: rev } : {}),
          roles: snapshotRoles,
          seq: maxSeq,
          allowCancelPaused: allowPaused,
          operationId: `staged:${bookId}:${batchOpKey}:${allowPaused ? 'p' : 'n'}:${forceConflict ? 'f' : 's'}`,
        })
        let res = null
        try {
          res = await runSave(baseRolesRev)
        } catch (error) {
          if (error?.message === 'VERSION_CONFLICT' && Number.isSafeInteger(error?.details?.rolesRev)) {
            const latestRoles = Array.isArray(error?.details?.roles) ? error.details.roles : null
            const sameRoleMutated = !forceConflict && latestRoles && list.some(item => {
              if (!item.baseVoiceSnapshot) return false
              const live = latestRoles.find(r => r.id === item.roleId)
              if (!live) return false
              return JSON.stringify(live.voices ?? {}) !== JSON.stringify(item.baseVoiceSnapshot ?? {})
            })
            if (sameRoleMutated) {
              updateStagedVoices(prev => markStagedVoiceState(prev, bookId, { conflict: true }))
              continue
            }
            res = await runSave(error.details.rolesRev)
          } else if (error?.message === 'TASKS_BLOCK_SAVE') {
            if (error?.details?.pausedOnly === true && !allowPaused) {
              updateStagedVoices(prev => markStagedVoiceState(prev, bookId, { needsPausedConfirm: true }))
              continue
            }
            if (!allowPaused) continue
            throw error
          } else {
            throw error
          }
        }
        if (res?.roles) {
          updateStagedVoices(prev => {
            let next = prev
            for (const item of list) next = removeStagedVoice(next, item.bookId, item.roleId, item.entryId || item.seq)
            return next
          })
          if (active.current?.view?.book === bookId) {
            void refresh(undefined, undefined, false).catch(() => {})
          }
          if (life.current) {
            flashNotice(deferText(() => t('已自动应用预选的角色音色')))
          }
        }
      } catch {
        // Keep staged entries so the user can retry or cancel explicitly
      } finally {
        stagedFlushInFlightRef.current.delete(flushKey)
      }
    }
  }, [updateStagedVoices])
  useEffect(() => {
    if (!stagedVoices.length) return undefined
    const timer = setInterval(() => {
      void flushStagedVoices()
    }, 5000)
    return () => clearInterval(timer)
  }, [stagedVoices.length, flushStagedVoices])
  useEffect(() => {
    if ((!voiceImpactPrompt?.updating && !voiceImpactPrompt?.audioReadyUnheard) || !voiceImpactPrompt.chapterId) return undefined
    const finishPrompt = () => {
      setVoiceImpactPrompt(prev => {
        if (!prev) return null
        if (prev.otherChaptersCount > 0) return { ...prev, updating: false, updatingJobId: null, audioReadyUnheard: false, currentChapterDone: true, currentChapterLines: 0 }
        return null
      })
    }
    const reconcile = () => {
      const view = active.current?.view
      if (!view || view.id !== voiceImpactPrompt.chapterId) return
      const op = chapter?.operation ?? view.operation
      const pb = chapter?.playbackJob ?? view.playbackJob
      const snap = player?.getSnapshot?.()
      const snapJobId = typeof snap?.job === 'string' ? snap.job : (snap?.job?.id ?? null)
      const targetJobId = voiceImpactPrompt.updatingJobId ?? null
      if (voiceImpactPrompt.audioReadyUnheard) {
        if ((targetJobId && snapJobId === targetJobId) || (!targetJobId && pb?.id && snapJobId === pb.id)) {
          finishPrompt()
        }
        return
      }
      if (op?.id && targetJobId && op.id === targetJobId) {
        if (['paused', 'partial', 'failed', 'cancelled'].includes(op.state)) {
          setVoiceImpactPrompt(prev => prev ? { ...prev, updating: false, updatingJobId: null, audioReadyUnheard: false } : prev)
          return
        }
        if (op.state === 'completed') {
          if (snapJobId === op.id) finishPrompt()
          else setVoiceImpactPrompt(prev => prev ? { ...prev, updating: false, audioReadyUnheard: true } : prev)
          return
        }
      }
      if (targetJobId && pb?.id === targetJobId && pb.state === 'completed') {
        if (snapJobId === targetJobId) finishPrompt()
        else setVoiceImpactPrompt(prev => prev ? { ...prev, updating: false, audioReadyUnheard: true } : prev)
        return
      }
      if (!op && !(chapter?.voiceDirty ?? view.voiceDirty)) {
        if (pb?.id && snapJobId === pb.id) {
          finishPrompt()
        } else if (pb?.state === 'completed') {
          setVoiceImpactPrompt(prev => prev ? { ...prev, updating: false, audioReadyUnheard: true } : prev)
        }
      }
    }
    reconcile()
    return player?.subscribe?.(reconcile)
  }, [voiceImpactPrompt?.updating, voiceImpactPrompt?.audioReadyUnheard, voiceImpactPrompt?.updatingJobId, voiceImpactPrompt?.chapterId, chapter?.id, chapter?.rev, chapter?.operation?.id, chapter?.operation?.state, chapter?.voiceDirty, chapter?.playbackJob?.id, chapter?.playbackJob?.state, player])
  const audioPlanFetchedRef = useRef('')
  const [auditionOperationId, setAuditionOperationId] = useState(null)
  const auditionReturnRef = useRef(null)
  const detailFetchInFlightRef = useRef(new Set())
  const [pendingStart, setPendingStart] = useState(null)
  const [sessionActiveJobId, setSessionActiveJobId] = useState(null)
  // A chapter is about to be restored: the remembered one, one asked for from the
  // conversation, or audio already playing elsewhere (see the mount effect).
  const [booting, setBooting] = useState(() => Boolean(memory.activeId || pending?.chapter || pending?.book || livePlayback(player)))
  const [exportState, setExportState] = useState(null)
  const [exportFormat, setExportFormat] = useState('mp3')
  const [jumpAnchor, setJumpAnchor] = useState(null)
  const [chapterNotes, setChapterNotes] = useState([])
  const [reviewMarks, setReviewMarks] = useState(() => new Set())
  const markSeq = useRef(0)
  const [settingsLoaded, setSettingsLoaded] = useState(false)
  const [engines, setEngines] = useState(() => [BUILTIN_MANIFESTS.edge, BUILTIN_MANIFESTS.laivox])
  const [confirmedTermsVersion, setConfirmedTermsVersion] = useState('')
  const termsSyncRef = useRef('')
  const jumpSeq = useRef(0)
  const life = useRef(false)
  const navOrder = useRef(0)
  const viewOrder = useRef(0)
  const dialogRef = useRef(null)
  const planCancelled = useRef(false)
  const busyRef = useRef(new Set())
  const jobRef = useRef(new Map())
  const pendingListen = useRef(null)
  const listenOrder = useRef(0)
  const steered = useRef(new Set())
  const wakeRef = useRef(null)
  const forceFastUntilRef = useRef(0)
  const wakePoll = useCallback((opts = {}) => {
    wakeRef.current?.(opts)
  }, [])
  const navRead = useRef(null)
  const noticeTimer = useRef(null)
  const exportRef = useRef({ timer: null })
  const keyInfoRef = useRef(keyInfo)
  keyInfoRef.current = keyInfo
  const keySavedAtRef = useRef(keySavedAt)
  keySavedAtRef.current = keySavedAt
  const requestHandoff = useCallback(() => post('laivox/handoff', {}), [])
  const packIdentity = keyInfo?.configured ? [keyInfo.account ?? '', keyInfo.masked ?? '', keySavedAt].join('|') : ''
  const needQuotaPackLink = Boolean(
    (hasKnownSynthQuotaBlock(keyInfo) && keyInfo?.capabilities?.features?.pack === true)
    || (hasKnownAiQuotaBlock(keyInfo) && keyInfo?.capabilities?.features?.aiPack === true),
  )
  const needPackLink = Boolean(packIdentity && keyInfo?.packPage && (
    needQuotaPackLink ||
    (chapter?.operation?.state === 'paused' && pauseActionSpec(chapter.operation.laivoxPause, keyInfo.packPage)?.type === 'link') ||
    (chapter?.operation?.state === 'partial' && Array.isArray(chapter.operation.channelFaults)
      && chapter.operation.channelFaults.some(f => f?.engine === 'laivox' && (f.laivoxPause?.kind === 'quota' || f.laivoxPause?.kind === 'membership'))) ||
    (typeof notice === 'object' && !isDeferredText(notice) && (notice?.packLink === true || (typeof notice?.href === 'string' && notice.href.startsWith(keyInfo.packPage))))
  ))
  const packLink = usePackLink(keyInfo?.packPage, needPackLink, requestHandoff, packIdentity)
  const liveNotice = notice && typeof notice === 'object' && !isDeferredText(notice) && notice.packLink
    ? { ...notice, href: packLink || keyInfo?.packPage || notice.href }
    : notice
  const preparePackLink = useCallback(() => (packIdentity ? ensurePackLink(requestHandoff, packIdentity) : ''), [requestHandoff, packIdentity])
  const packLinkRef = useRef(packLink)
  packLinkRef.current = packLink
  const pausedBaselineRef = useRef(null)
  const seenPausedRef = useRef(new Set())
  const pendingPausedEdgeRef = useRef(null)
  const pendingBaselineShrinkRef = useRef(false)
  const pendingToastRef = useRef(null)
  const lastRetakeInvalidatedRef = useRef('')
  const lastPartialInvalidatedRef = useRef('')
  const roleSaveChainRef = useRef(Promise.resolve())
  const roleSavePendingRef = useRef(0)
  const roleSavingCountRef = useRef(new Map())
  const impactSeqRef = useRef(0)
  const latestImpactSeqRef = useRef(0)
  const markRolesSaving = (ids, delta) => {
    const counts = roleSavingCountRef.current
    const changed = new Set()
    for (const id of ids) {
      if (!id) continue
      const next = Math.max(0, (counts.get(id) ?? 0) + delta)
      if (next > 0) counts.set(id, next)
      else counts.delete(id)
      changed.add(id)
    }
    if (!changed.size || !life.current) return
    setSavingRoleIds(() => new Set(counts.keys()))
  }
  const errors = error => {
    if (!life.current) return
    setError(error)
    setBlocked(error.details?.jobs ? error.details : null)
  }
  const repaint = () => { if (life.current) redraw(n => n + 1) }
  function clearNotice() {
    if (noticeTimer.current) { clearTimeout(noticeTimer.current); noticeTimer.current = null }
    if (life.current) setNotice('')
  }
  function flashNotice(message) {
    if (!life.current) return
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
    setNotice(message)
    const duration = Number.isFinite(message?.durationMs) && message.durationMs > 0 ? message.durationMs : 6000
    noticeTimer.current = setTimeout(() => {
      noticeTimer.current = null
      if (life.current) setNotice('')
    }, duration)
  }
  function rememberExistingPaused(job) {
    if (!job?.id) return
    pausedBaselineRef.current?.add(job.id)
    const key = pauseNoticeKey(job)
    if (key) seenPausedRef.current.add(key)
  }
  function forgetPausedJob(id) {
    if (!id) return
    pausedBaselineRef.current?.delete(id)
    const prefix = id + ':'
    for (const key of seenPausedRef.current) {
      if (key.startsWith(prefix)) seenPausedRef.current.delete(key)
    }
  }
  async function openUsageDayAction() {
    try {
      const result = await openUsageDay(decide)
      if (result.opened) {
        flashNotice(deferText(() => t('已开启下一个使用日，点「继续制作」接着制作')))
        await refresh().catch(() => {})
      } else if (result.message) flashNotice(result.message)
    } catch (error) { errors(error) }
  }
  // 回前台静默低频刷新云端音色目录：>15s 且已配 Key 才发请求，失败静默吞掉
  const lastVoiceRefreshAtRef = useRef(0)
  const voiceRefreshInflightRef = useRef(null)
  const [refreshingVoices, setRefreshingVoices] = useState(false)
  async function refreshLaivoxVoices({ silent = false } = {}) {
    if (!keyInfoRef.current?.configured) return false
    if (voiceRefreshInflightRef.current) return voiceRefreshInflightRef.current
    if (!silent && life.current) setRefreshingVoices(true)
    const run = (async () => {
      try {
        lastVoiceRefreshAtRef.current = Date.now()
        await get('voices', { engine: 'laivox', refresh: 1 })
        if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent('laivox-voices-refreshed', { detail: { engine: 'laivox' } }))
        }
        if (!silent) {
          flashNotice(deferText(() => t('已刷新云端音色目录')))
          await refresh().catch(() => null)
        }
        return true
      } catch (error) {
        if (!silent) errors(error)
        return false
      } finally {
        voiceRefreshInflightRef.current = null
        if (!silent && life.current) setRefreshingVoices(false)
      }
    })()
    voiceRefreshInflightRef.current = run
    return run
  }
  useEffect(() => {
    if (!keyInfo?.configured || typeof window === 'undefined') return
    const maybeRefresh = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (Date.now() - lastVoiceRefreshAtRef.current < 15_000) return
      void refreshLaivoxVoices({ silent: true })
    }
    window.addEventListener('focus', maybeRefresh)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', maybeRefresh)
    return () => {
      window.removeEventListener('focus', maybeRefresh)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', maybeRefresh)
    }
  }, [keyInfo?.configured])

  function presentPauseNotice(job) {
    if (!life.current || !pauseNoticeKey(job)) return
    const item = pauseNoticeFor(job, {
      explain,
      packPage: packLinkRef.current || keyInfoRef.current?.packPage,
      onPreparePack: () => {
        const info = keyInfoRef.current
        if (!info?.configured) return
        void ensurePackLink(requestHandoff, [info.account ?? '', info.masked ?? '', keySavedAtRef.current].join('|'))
      },
      currentChapterId: active.current?.view?.id,
      openDay: () => void openUsageDayAction(),
      openSettings: () => setPanel('production'),
      openRoles: () => setPanel('roles'),
      openQueue: () => { setQueueScope(null); setPage('queue') },
      refreshVoiceRetry: () => void jobAction(job.id, 'refresh-voice-retry'),
    })
    if (typeof document !== 'undefined' && document.hidden) pendingToastRef.current = item
    else flashNotice(item)
  }
  const chapterKey = chapter?.id ?? 'new'
  const book = chapter?.book ?? null
  const draft = chapter ? memory.drafts.get(chapterKey) ?? {} : {}
  const appendBook = creation?.book ?? null
  const newDraft = memory.drafts.get('new') ?? {}
  const scriptDraft = memory.scripts.get(chapterKey) ?? null
  const roleDraft = book && memory.roles.get(book)
  const dirty = Object.keys(draft).length > 0 || !!scriptDraft || !!roleDraft
  const busy = [...busyRef.current].some(k => !String(k).startsWith('role-voice:'))

  function decide(spec) {
    if (dialogRef.current || !life.current) return Promise.resolve(null)
    return new Promise(resolve => {
      dialogRef.current = resolve
      setDialog(spec)
    })
  }
  function answer(value) {
    dialogRef.current?.(value)
    dialogRef.current = null
    if (value?.revise) {
      if (life.current) setDialog(previous=>({...previous,pending:true,plan:{...previous.plan,options:value.revise}}))
    } else {
      planCancelled.current = value === null && dialog?.kind === 'plan'
      if (life.current) setDialog(null)
    }
  }
  function reviseOptions(value) {
    setOptions(previous => {
      const next = typeof value === 'function' ? value(previous) : value
      memory.options = next
      return next
    })
  }
  const draftTimers = useRef(new Map())
  function sessionDraftKey(target = chapter, chapterId = chapterKey) {
    const windowId = draftWindowId()
    if (!windowId) return null
    return draftKey({
      profile: 'local',
      windowId,
      book: target?.book ?? book ?? '',
      chapter: chapterId,
      base: String((memory.drafts.get(chapterId)?.base ?? chapterBase(target))?.rev ?? ''),
    })
  }
  function persistSessionDraft(chapterId = chapterKey, target = chapter) {
    const key = sessionDraftKey(target, chapterId)
    if (!key) return false
    const body = memory.drafts.get(chapterId) ?? null
    const script = memory.scripts.get(chapterId) ?? null
    const roles = target?.book ? memory.roles.get(target.book) ?? null : null
    if (!body && !script && !roles) {
      clearDraft(key)
      return true
    }
    const ok = saveDraft(key, { body, script, roles }, draftGeneration(key))
    if (!ok) flashNotice(deferText(() => t('会话草稿未能写入，请先复制草稿以免关闭后丢失。')))
    return ok
  }
  function scheduleSessionDraft(chapterId = chapterKey, target = chapter) {
    const previous = draftTimers.current.get(chapterId)
    if (previous) clearTimeout(previous)
    draftTimers.current.set(chapterId, setTimeout(() => {
      draftTimers.current.delete(chapterId)
      persistSessionDraft(chapterId, target)
    }, 400))
  }
  function forgetSessionDraft(chapterId, target) {
    const timer = draftTimers.current.get(chapterId)
    if (timer) clearTimeout(timer)
    draftTimers.current.delete(chapterId)
    const key = sessionDraftKey(target, chapterId)
    if (key) clearDraft(key)
  }
  async function offerSessionDraft(value) {
    if (!value?.id || memory.drafts.has(value.id) || memory.scripts.has(value.id)) return
    const key = sessionDraftKey(value, value.id)
    const stored = key ? loadDraft(key) : null
    if (!stored || (!stored.body && !stored.script && !stored.roles)) return
    const sameBase = !stored.body?.base || stored.body.base.rev === value.rev
    const choice = await decide({
      title: deferText(() => t('发现未保存的会话草稿')),
      text: deferText(() => sameBase
        ? t('刷新前的草稿还在当前会话里。恢复后请核对再保存。')
        : t('草稿基于旧版本，不能直接套用。可以先复制草稿。')),
      choices: sameBase
        ? [['restore', deferText(() => t('恢复草稿'))], ['copy', deferText(() => t('复制草稿'))], [null, deferText(() => t('放弃草稿'))]]
        : [['copy', deferText(() => t('复制草稿'))], [null, deferText(() => t('放弃草稿'))]],
    })
    if (choice === 'restore' && sameBase) {
      if (stored.body) memory.drafts.set(value.id, stored.body)
      if (stored.script) memory.scripts.set(value.id, stored.script)
      if (stored.roles && value.book) memory.roles.set(value.book, stored.roles)
      repaint()
      return
    }
    if (choice === 'copy') {
      const payload = JSON.stringify({ body: stored.body, script: stored.script, roles: stored.roles ? { baseline: [...(stored.roles.baseline ?? [])], patches: [...(stored.roles.patches ?? [])] } : null }, null, 2)
      if (!navigator.clipboard?.writeText) { flashNotice(deferText(() => t('无法访问剪贴板，请手动复制。'))); return }
      navigator.clipboard.writeText(payload).then(
        () => flashNotice(deferText(() => t('草稿已复制'))),
        () => flashNotice(deferText(() => t('无法访问剪贴板，请手动复制。'))),
      )
    }
    if (choice !== 'restore') forgetSessionDraft(value.id, value)
  }
  function editDraft(value) {
    if (Object.keys(value).length) memory.drafts.set(chapterKey, { ...value, base: draft.base ?? chapterBase(chapter), book })
    else memory.drafts.delete(chapterKey)
    if (Object.keys(value).length) scheduleSessionDraft()
    else forgetSessionDraft(chapterKey, chapter)
    repaint()
  }
  function showCreation(value) {
    memory.creation = value
    if (life.current) setCreation(value)
  }
  function editNewDraft(value) {
    if (!memory.creation) showCreation({ book: null })
    memory.drafts.set('new', { ...value, book: appendBook?.id })
    repaint()
  }
  // Only move a draft onto a newer baseline. Content stays untouched so the
  // user can review it before saving again.
  function rebaseDraft(base) {
    const current = memory.drafts.get(chapterKey)
    if (!current || !base) return false
    memory.drafts.set(chapterKey, { ...current, base })
    repaint()
    return true
  }
  function editScript(value) {
    if (value) memory.scripts.set(chapterKey, { ...value, base: scriptDraft?.base ?? chapterBase(chapter) })
    else memory.scripts.delete(chapterKey)
    if (value) scheduleSessionDraft()
    else if (!memory.drafts.has(chapterKey) && !(book && memory.roles.has(book))) forgetSessionDraft(chapterKey, chapter)
    else scheduleSessionDraft()
    repaint()
  }
  function restoreScript() {
    if (!chapter || !scriptDraft) return
    memory.scripts.set(chapter.id, rebaseScriptDraft(scriptDraft, chapter))
    repaint()
  }
  function editRole(patch) {
    const current = active.current?.view
    if (!current) return
    memory.roles.set(current.book, roleDraftUpdate(memory.roles.get(current.book), current, patch))
    scheduleSessionDraft(current.id, current)
    repaint()
  }
  function chooseRoleConflict(conflict, keep) {
    const next = resolveRoleConflict(roleDraft, chapter, conflict, keep)
    if (next) memory.roles.set(book, next)
    else memory.roles.delete(book)
    repaint()
  }
  // A voice picked in the voice list is saved right away (role/save); it does
  // not wait for the draft's save button. The draft forgets that field so it
  // cannot override the saved value later. Throws for the picker to show.
  async function reloadEngines(signal) {
    try {
      const list = await get('engines', {}, signal)
      if (!signal?.aborted && Array.isArray(list) && list.length) setEngines(list)
      return list
    } catch {
      return engines
    }
  }
  function mergeVoiceImpact(chapterId, bookId, impact, seq = null) {
    if (!impact || !chapterId) return
    if (seq !== null) {
      if (seq < latestImpactSeqRef.current) return
      latestImpactSeqRef.current = seq
    }
    const hasLines = Number.isInteger(impact.currentChapterLines) && impact.currentChapterLines > 0
    const hasOthers = Number.isInteger(impact.otherChaptersCount) && impact.otherChaptersCount > 0
    const canSwitch = Boolean(impact.canInstantSwitch)
    const unknownLines = impact.currentChapterLines === null && Array.isArray(impact.changedRoleNames) && impact.changedRoleNames.length > 0
    if (!hasLines && !hasOthers && !canSwitch && !unknownLines) {
      setVoiceImpactPrompt(prev => (prev?.chapterId === chapterId ? null : prev))
      return
    }
    setVoiceImpactPrompt(prev => {
      const sameChapter = prev && prev.chapterId === chapterId
      const mergedNames = [...new Set([
        ...(sameChapter && !prev.currentChapterDone ? (prev.changedRoleNames ?? []) : []),
        ...(impact.changedRoleNames ?? []),
      ])]
      return {
        chapterId,
        bookId: bookId ?? prev?.bookId ?? null,
        changedRoleNames: mergedNames,
        currentChapterLines: impact.currentChapterLines,
        currentChapterReused: impact.currentChapterReused ?? null,
        currentChapterChars: impact.currentChapterChars ?? null,
        missingKeys: Array.isArray(impact.missingKeys) ? impact.missingKeys : [],
        affectedChapterIds: Array.isArray(impact.affectedChapterIds) ? impact.affectedChapterIds : [],
        otherChaptersCount: impact.otherChaptersCount ?? 0,
        canInstantSwitch: canSwitch,
        currentChapterDone: false,
        updating: false,
        updatingJobId: null,
        audioReadyUnheard: false,
        planSig: impact.planSig ?? (sameChapter ? (prev.planSig ?? null) : null),
        impactSig: impact.impactSig ?? (sameChapter ? (prev.impactSig ?? null) : null),
        planEngine: impact.planEngine ?? (sameChapter ? (prev.planEngine ?? null) : null),
        planMode: impact.planMode ?? (sameChapter ? (prev.planMode ?? null) : null),
        planProvider: impact.planProvider ?? (sameChapter ? (prev.planProvider ?? null) : null),
      }
    })
  }
  const dismissVoiceImpact = useCallback(() => setVoiceImpactPrompt(null), [])
  async function applyCachedPlan(overrideSpec = null) {
    const current = active.current?.view
    if (!current?.id) return null
    const targetEngine = (typeof overrideSpec?.engine === 'string' && overrideSpec.engine) ? overrideSpec.engine : options.engine
    const targetMode = ['reading', 'multi'].includes(overrideSpec?.mode) ? overrideSpec.mode : options.mode
    const expectedPlanSig = (typeof overrideSpec?.expectedPlanSig === 'string' && overrideSpec.expectedPlanSig)
      || (voiceImpactPrompt?.chapterId === current.id ? voiceImpactPrompt.planSig : null)
      || current.audioDiff?.planSig
      || ''
    try {
      const result = await post('chapter/apply-cached-plan', {
        chapter: current.id,
        engine: targetEngine,
        mode: targetMode,
        ...(expectedPlanSig ? { expectedPlanSig } : {}),
      })
      setVoiceImpactPrompt(null)
      if (active.current) active.current.preferImmediateSwap = true
      await refresh(undefined, result?.jobId ?? null, true)
      changeShelf(n => n + 1)
      flashNotice(deferText(() => t('已秒切到最新已缓存音轨（0 字）')))
      return result
    } catch (error) {
      if (error?.message === 'VERSION_CONFLICT') {
        await refresh(undefined, undefined, false).catch(() => null)
        flashNotice(deferText(() => t('音轨方案已更新，请重新查看影响提示')))
        return null
      }
      errors(error)
      return null
    }
  }
  async function acceptChapterAudio() {
    const current = active.current?.view
    if (!current?.id) return null
    try {
      const result = await post('chapter/accept-audio', {
        chapter: current.id,
        engine: options.engine,
        mode: options.mode,
      })
      setVoiceImpactPrompt(null)
      await refresh(undefined, undefined, false)
      changeShelf(n => n + 1)
      flashNotice(deferText(() => t('已保留当前音频，音色或正文再次变化时会重新提醒')))
      return result
    } catch (error) {
      errors(error)
      return null
    }
  }
  async function generateStaleBatch(targetBookId = book) {
    if (!targetBookId) return null
    const lockKey = 'batch-stale:' + targetBookId
    if (busyRef.current.has(lockKey)) return null
    busyRef.current.add(lockKey)
    repaint()
    try {
      const est = await post('batch/estimate', {
        bookId: targetBookId,
        scope: 'stale',
        engine: options.engine,
        mode: options.mode,
        autoCastFallback: false,
      })
      if (!est?.chapterIds?.length) {
        setVoiceImpactPrompt(null)
        flashNotice(deferText(() => t('本书暂无待更新章节')))
        return null
      }
      const costPlan = est.costPlan ?? null
      const needsConfirm = Boolean(costPlan?.requiresConfirmation)
      let costConfirmation
      if (needsConfirm) {
        const choice = await decide({
          title: deferText(() => t('批量更新待更新章节')),
          text: deferText(() => t('共 {chapters} 章 · 仅增量重合成变更句（约 {chars} 字，其余 {reused} 段复用缓存）', {
            chapters: est.chapterIds.length,
            chars: est.newChars ?? costPlan?.chars ?? 0,
            reused: est.reusedParts ?? costPlan?.scope?.reusedParts ?? 0,
          })),
          choices: [
            ['start', deferText(() => t('开始批量更新'))],
            [null, deferText(() => t('取消'))],
          ],
        })
        if (choice !== 'start') return null
        if (costPlan?.proof) {
          const { proof, ...snapshot } = costPlan
          costConfirmation = { snapshot, proof }
        }
      }
      const started = await post('batch/start', {
        bookId: targetBookId,
        scope: 'stale',
        engine: options.engine,
        mode: options.mode,
        autoCastFallback: false,
        chapterIds: est.chapterIds,
        ...(costPlan?.operationId ? { operationId: costPlan.operationId } : {}),
        ...(costConfirmation ? { costConfirmation } : {}),
      })
      setVoiceImpactPrompt(null)
      setQueueScope({ book: targetBookId })
      setPage('queue')
      changeShelf(n => n + 1)
      wakePoll({ fast: true })
      flashNotice(deferText(() => t('已将 {count} 个待更新章节加入批量队列', { count: est.chapterIds.length })))
      return started
    } catch (error) {
      errors(error)
      return null
    } finally {
      busyRef.current.delete(lockKey)
      repaint()
    }
  }
  async function saveRoleVoice(roleId, engine, voice, extra = {}) {
    const initial = active.current?.view
    if (!initial) throw new Error('CHAPTER_NOT_FOUND')
    const confirmedCount = Number.isInteger(extra.confirmedCount) ? extra.confirmedCount : null
    const hasLocked = Object.hasOwn(extra, 'locked')
    const hasOverride = Object.hasOwn(extra, 'override')
    const clearLegacyEngines = Array.isArray(extra.clearLegacyEngines)
      ? [...new Set(extra.clearLegacyEngines.filter(item => typeof item === 'string' && item && item !== 'override' && item !== 'locked'))].slice(0, 16)
      : []
    const forceRefresh = extra.forceRefresh === true
    if (forceRefresh && initial.operation?.id && ['paused', 'partial'].includes(initial.operation.state)) {
      const hasVoiceChanged = Boolean(initial.operation.laivoxPause?.voiceChanged)
        || (Array.isArray(initial.operation.channelFaults)
          && initial.operation.channelFaults.some(f => f?.engine === 'laivox' && (f.code === 'LAIVOX_VOICE_CHANGED' || f.laivoxPause?.voiceChanged)))
      if (hasVoiceChanged) {
        return jobAction(initial.operation.id, 'refresh-voice-retry')
      }
    }
    const lockSeq = ++impactSeqRef.current
    const roleLock = 'role-voice:' + roleId + ':' + lockSeq
    roleSavePendingRef.current += 1
    busyRef.current.add(roleLock)
    markRolesSaving([roleId], 1)
    repaint()
    const run = async () => {
      const current = active.current?.view
      if (!current) throw new Error('CHAPTER_NOT_FOUND')
      const before = chapterBase(current)
      const textSnapshot = current.text
      const editorialSnapshot = current.editorialResultJob ?? null
      const seq = lockSeq
      const payload = hasLocked
        ? { chapter: current.id, role: roleId, locked: Boolean(extra.locked), base: before }
        : hasOverride
          ? {
              chapter: current.id,
              role: roleId,
              override: extra.override,
              ...(clearLegacyEngines.length ? { clearLegacyEngines } : {}),
              ...(forceRefresh ? { forceRefresh: true } : {}),
              base: before,
            }
          : { chapter: current.id, role: roleId, engine, voice, ...(forceRefresh ? { forceRefresh: true } : {}), base: before }
      let rejoined = false
      let committed = null
      try {
        try { committed = await post('role/save', payload) }
        catch (error) {
          // A voice change affects the whole book: stage non-destructively while tasks run unless preconfirmed.
          if (error?.message !== 'TASKS_BLOCK_SAVE') throw error
          const total = error?.details?.total
          const allow = confirmedCount != null && total <= confirmedCount
          if (!allow && !hasLocked && extra?.immediate !== true) {
            const targetRole = (current.roles ?? []).find(r => r.id === roleId)
            const voicePatch = hasOverride ? { override: extra.override } : { [engine]: voice }
            const blockingJobIds = (error?.details?.jobs ?? []).map(j => j?.id).filter(Boolean)
            stageRoleVoice({
              bookId: current.book,
              roleId,
              roleName: targetRole?.name ?? roleId,
              voicePatch,
              baseRolesRev: current.rolesRev,
              baseVoiceSnapshot: targetRole?.voices ?? {},
              blockingJobIds,
              needsPausedConfirm: error?.details?.pausedOnly === true,
            })
            return { staged: true, bookId: current.book, roleId }
          }
          const decision = await stopBlockingTasks(error.details, allow ? { preconfirmed: true, allowBook: true } : {})
          if (!decision) throw error
          committed = await post('role/save', payload)
          if (decision.stopped?.length) { offerRejoin(decision.stopped); rejoined = true }
        }
        const next = hasLocked
          ? dropRoleVoice(memory.roles.get(current.book), roleId, 'locked', Boolean(extra.locked))
          : hasOverride
            ? dropRoleVoice(memory.roles.get(current.book), roleId, 'override', extra.override, clearLegacyEngines)
            : dropRoleVoice(memory.roles.get(current.book), roleId, engine, voice)
        if (next) memory.roles.set(current.book, next)
        else memory.roles.delete(current.book)
        if (committed && active.current?.view?.id === current.id) {
          const updatedView = {
            ...active.current.view,
            ...(Number.isSafeInteger(committed.rev) ? { rev: committed.rev } : {}),
            ...(Number.isSafeInteger(committed.rolesRev) ? { rolesRev: committed.rolesRev } : {}),
            ...(Object.hasOwn(committed, 'editorialResultJob') ? { editorialResultJob: committed.editorialResultJob } : {}),
            ...(Array.isArray(committed.roles) ? { roles: committed.roles } : {}),
          }
          active.current.view = updatedView
          active.current.signature = signatureOf(updatedView)
          setChapter(updatedView)
          if (updatedView.text === textSnapshot && (updatedView.editorialResultJob ?? null) === editorialSnapshot) {
            if (liftDraftBases(current.id, before, committed)) repaint()
          }
        }
        if (committed?.impact) {
          mergeVoiceImpact(current.id, current.book, committed.impact, seq)
        } else if (!rejoined) {
          flashNotice(deferText(() => t(hasLocked ? (extra.locked ? '已锁定角色音色（套用配音方案时保持不变）' : '已解除角色音色锁定') : '已保存，下次合成生效')))
        }
        return committed
      } finally {
        busyRef.current.delete(roleLock)
        markRolesSaving([roleId], -1)
        roleSavePendingRef.current = Math.max(0, roleSavePendingRef.current - 1)
        if (roleSavePendingRef.current === 0) {
          await refresh().catch(() => null)
        }
      }
    }
    const chained = roleSaveChainRef.current.catch(() => {}).then(run)
    roleSaveChainRef.current = chained
    return chained
  }
  async function saveRolesBatch(rolePatches) {
    const initial = active.current?.view
    if (!initial) throw new Error('CHAPTER_NOT_FOUND')
    if (!Array.isArray(rolePatches) || !rolePatches.length) return null
    const lockSeq = ++impactSeqRef.current
    const lockKey = 'role-voice-batch:' + lockSeq
    const patchRoleIds = rolePatches.map(item => item?.id).filter(Boolean)
    roleSavePendingRef.current += 1
    busyRef.current.add(lockKey)
    markRolesSaving(patchRoleIds, 1)
    repaint()
    const run = async () => {
      const current = active.current?.view
      if (!current) throw new Error('CHAPTER_NOT_FOUND')
      const before = chapterBase(current)
      const textSnapshot = current.text
      const editorialSnapshot = current.editorialResultJob ?? null
      const seq = lockSeq
      const payload = { chapter: current.id, base: before, roles: rolePatches }
      let committed = null
      let rejoined = false
      try {
        try { committed = await post('role/save-batch', payload) }
        catch (error) {
          if (error?.message !== 'TASKS_BLOCK_SAVE') throw error
          const decision = await stopBlockingTasks(error.details, { allowBook: true })
          if (!decision) throw error
          committed = await post('role/save-batch', { ...payload, allowCancelPaused: true })
          if (decision.stopped?.length) { offerRejoin(decision.stopped); rejoined = true }
        }
        for (const item of rolePatches) {
          for (const [k, v] of Object.entries(item.voices ?? {})) {
            const next = dropRoleVoice(memory.roles.get(current.book), item.id, k, v)
            if (next) memory.roles.set(current.book, next)
            else memory.roles.delete(current.book)
          }
        }
        if (committed && active.current?.view?.id === current.id) {
          const updatedView = {
            ...active.current.view,
            ...(Number.isSafeInteger(committed.rev) ? { rev: committed.rev } : {}),
            ...(Number.isSafeInteger(committed.rolesRev) ? { rolesRev: committed.rolesRev } : {}),
            ...(Object.hasOwn(committed, 'editorialResultJob') ? { editorialResultJob: committed.editorialResultJob } : {}),
            ...(Array.isArray(committed.roles) ? { roles: committed.roles } : {}),
          }
          active.current.view = updatedView
          active.current.signature = signatureOf(updatedView)
          setChapter(updatedView)
          if (updatedView.text === textSnapshot && (updatedView.editorialResultJob ?? null) === editorialSnapshot) {
            if (liftDraftBases(current.id, before, committed)) repaint()
          }
        }
        if (committed?.impact) {
          mergeVoiceImpact(current.id, current.book, committed.impact, seq)
        } else if (!rejoined) {
          flashNotice(deferText(() => t('已批量更新 {count} 个角色音色', { count: rolePatches.length })))
        }
        return committed
      } finally {
        busyRef.current.delete(lockKey)
        markRolesSaving(patchRoleIds, -1)
        roleSavePendingRef.current = Math.max(0, roleSavePendingRef.current - 1)
        if (roleSavePendingRef.current === 0) {
          await refresh().catch(() => null)
        }
      }
    }
    const chained = roleSaveChainRef.current.catch(() => {}).then(run)
    roleSaveChainRef.current = chained
    return chained
  }

  /**
   * 切换默认自动选角来源前，在单事务内把仅存 legacy 槽位（voices[prevEngine]）的手选角色提升写入 override，
   * 严格确保迁移成功后才写入全局/当前选项，防止半迁移状态或循环 409。
   */
  async function persistBookEngine(bookId, nextEngine) {
    reviseOptions(previous => (previous.engine === nextEngine ? previous : { ...previous, engine: nextEngine }))
    await post('book/preferences', { book: bookId, defaultEngine: nextEngine })
    if (active.current?.view?.book === bookId) {
      active.current.view = { ...active.current.view, bookDefaultEngine: nextEngine }
      setChapter(prev => (prev?.book === bookId ? { ...prev, bookDefaultEngine: nextEngine } : prev))
    }
  }

  async function saveBookPreferences(bookId, prefs = {}) {
    if (!bookId) return null
    const saved = await post('book/preferences', { book: bookId, ...prefs })
    if (saved && active.current?.view?.book === bookId) {
      if (Object.hasOwn(saved, 'defaultEngine') && saved.defaultEngine) {
        reviseOptions(previous => (previous.engine === saved.defaultEngine ? previous : { ...previous, engine: saved.defaultEngine }))
      }
      active.current.view = {
        ...active.current.view,
        bookDefaultEngine: saved.defaultEngine ?? null,
        bookEditorialProvider: saved.editorialProvider ?? active.current.view.bookEditorialProvider,
      }
      setChapter(prev => (prev?.book === bookId ? {
        ...prev,
        bookDefaultEngine: saved.defaultEngine ?? null,
        bookEditorialProvider: saved.editorialProvider ?? prev.bookEditorialProvider,
      } : prev))
    }
    return saved
  }

  async function migrateLegacyVoicesAndSwitchEngine(prevEngine, nextEngine, legacyRoles = []) {
    const current = active.current?.view
    if (!current) {
      await chooseOptions({ engine: nextEngine })
      return { ok: true, migrated: 0 }
    }
    const candidates = (Array.isArray(legacyRoles) ? legacyRoles : []).filter(role => {
      const ov = role?.voices?.override
      const hasOv = Boolean(ov && typeof ov.engine === 'string' && ov.engine && typeof ov.voiceId === 'string' && ov.voiceId.trim())
      const legacyVoice = prevEngine && typeof role?.voices?.[prevEngine] === 'string' ? role.voices[prevEngine].trim() : ''
      return !hasOv && Boolean(legacyVoice)
    })
    if (!candidates.length) {
      try {
        await persistBookEngine(current.book, nextEngine)
        return { ok: true, migrated: 0 }
      } catch (error) {
        errors(error)
        return { ok: false, reason: 'failed', error }
      }
    }
    const key = 'migrate-voices:' + current.book + ':' + prevEngine
    if (busyRef.current.has(key)) return { ok: false, reason: 'busy' }
    const before = chapterBase(current)
    const textSnapshot = current.text
    const editorialSnapshot = current.editorialResultJob ?? null
    const body = {
      id: current.id,
      book: current.book,
      base: before,
      patch: {
        roles: candidates.map(role => ({
          id: role.id,
          voices: {
            override: { engine: prevEngine, voiceId: role.voices[prevEngine].trim() },
            [prevEngine]: '',
          },
        })),
      },
    }
    busyRef.current.add(key)
    repaint()
    let committed = null
    let rejoined = false
    try {
      try {
        committed = (await operation(key, 'production/save', { body, snapshot: null })).result
      } catch (error) {
        if (error?.message !== 'TASKS_BLOCK_SAVE') throw error
        const decision = await stopBlockingTasks(error.details, { allowBook: true })
        if (!decision) return { ok: false, reason: 'dismissed' }
        committed = (await operation(key, 'production/save', { body, snapshot: null })).result
        if (decision.stopped?.length) { offerRejoin(decision.stopped); rejoined = true }
      }
      await persistBookEngine(current.book, nextEngine)
      if (!rejoined) flashNotice(deferText(() => t('已保留 {count} 个已指定音色，其余角色改用新来源自动分配', { count: candidates.length })))
      return { ok: true, migrated: candidates.length }
    } catch (error) {
      if (error?.message === 'VERSION_CONFLICT') await refresh().catch(() => {})
      errors(error)
      return { ok: false, reason: 'failed', error }
    } finally {
      busyRef.current.delete(key)
      const fresh = await refresh().catch(() => null)
      if (committed && fresh && fresh.text === textSnapshot && (fresh.editorialResultJob ?? null) === editorialSnapshot) {
        if (liftDraftBases(current.id, before, committed)) repaint()
      }
      repaint()
    }
  }
  // A role-only save (or a voice-rule upgrade) bumps this chapter without
  // rewriting its text or script. Drafts still based on the revision we just
  // replaced move onto the new base; a draft that was already stale stays put.
  function liftDraftBases(chapterId, before, committed) {
    let moved = false
    const body = memory.drafts.get(chapterId)
    const nextBody = liftDraftBase(body, before, committed)
    if (nextBody !== body) { memory.drafts.set(chapterId, nextBody); moved = true }
    const script = memory.scripts.get(chapterId)
    const nextScript = liftDraftBase(script, before, committed)
    if (nextScript !== script) { memory.scripts.set(chapterId, nextScript); moved = true }
    return moved
  }
  // Name, gender and age save on their own. The body must not include the open
  // text or script, and the operation key must not collide with a chapter save.
  async function saveRoleProfile(patch) {
    const current = active.current?.view
    if (!current || !patch?.id) return { ok: false, reason: 'failed' }
    const key = 'role-profile:' + current.book + ':' + patch.id
    if (busyRef.current.has(key)) return { ok: false, reason: 'busy' }
    const before = chapterBase(current)
    const body = { id: current.id, book: current.book, base: before, patch: { roles: [patch] } }
    busyRef.current.add(key)
    repaint()
    try {
      let committed
      let rejoined = false
      try {
        committed = (await operation(key, 'production/save', { body, snapshot: null })).result
      } catch (error) {
        if (error?.message !== 'TASKS_BLOCK_SAVE') throw error
        const decision = await stopBlockingTasks(error.details, {})
        if (!decision) { errors(error); return { ok: false, reason: 'dismissed' } }
        committed = (await operation(key, 'production/save', { body, snapshot: null })).result
        if (decision.stopped?.length) { offerRejoin(decision.stopped); rejoined = true }
      }
      liftDraftBases(current.id, before, committed)
      await refresh().catch(() => {})
      setBlocked(null)
      setError('')
      if (!rejoined) flashNotice(deferText(() => t('修改已保存')))
      return { ok: true, id: patch.id }
    } catch (error) {
      if (error?.message === 'OPERATION_PENDING') return { ok: false, reason: 'pending', error }
      if (error?.message === 'VERSION_CONFLICT') {
        await refresh().catch(() => {})
        return { ok: false, reason: 'conflict', error }
      }
      return { ok: false, reason: 'failed', error }
    } finally {
      busyRef.current.delete(key)
      repaint()
    }
  }
  // Moves the book to the latest automatic voice rule after the user confirmed.
  async function upgradeVoiceRule() {
    const current = active.current?.view
    if (!current) return false
    const before = chapterBase(current)
    const text = current.text
    const editorialResultJob = current.editorialResultJob ?? null
    let ok = false
    try {
      await post('book/voice-rule', { book: current.book, rule: 2, baseRolesRev: current.rolesRev })
      ok = true
      flashNotice(deferText(() => t('已改用新的自动分配规则')))
      return true
    } catch (error) {
      flashNotice(deferText(() => explain(error)))
      return false
    } finally {
      const fresh = await refresh().catch(() => null)
      if (ok && fresh && fresh.text === text && (fresh.editorialResultJob ?? null) === editorialResultJob) {
        if (liftDraftBases(current.id, before, { rev: fresh.rev, rolesRev: fresh.rolesRev, editorialResultJob: fresh.editorialResultJob ?? null })) repaint()
      }
    }
  }
  function discardRoles() {
    memory.roles.delete(book)
    repaint()
  }

  async function reloadNotes(chapterId = active.current?.view?.id) {
    if (!chapterId) { if (life.current) setChapterNotes([]); return }
    try {
      const res = await get('notes/list', { chapter: chapterId, limit: 200 })
      if (life.current && active.current?.view?.id === chapterId) {
        setChapterNotes(Array.isArray(res?.notes) ? res.notes : [])
      }
    } catch { /* silent for environments without notes */ }
  }

  async function reloadReviewMarks(chapterId = active.current?.view?.id) {
    const seq = ++markSeq.current
    if (!chapterId) { if (life.current) setReviewMarks(new Set()); return }
    try {
      const res = await get('chapter/marks', { chapter: chapterId })
      if (life.current && markSeq.current === seq && active.current?.view?.id === chapterId) {
        setReviewMarks(new Set((res?.marks ?? []).filter(item => item.stale !== true).map(item => item.lineId).filter(Number.isSafeInteger)))
      }
    } catch { /* silent for environments without review marks */ }
  }

  async function toggleReviewMark(lineOrAnchor, options = {}) {
    const target = active.current?.view
    const isAnchor = lineOrAnchor && typeof lineOrAnchor === 'object'
    const lineId = isAnchor ? lineOrAnchor.lineId : lineOrAnchor
    const mergedOpts = isAnchor ? { ...lineOrAnchor, ...options } : options
    if (!target?.id || !Number.isSafeInteger(lineId) || lineId < 0) return false
    const chapterId = target.id
    const wasMarked = reviewMarks.has(lineId)
    const nextMarked = mergedOpts.marked !== undefined ? Boolean(mergedOpts.marked) : !wasMarked
    const previous = new Set(reviewMarks)
    const optimistic = new Set(reviewMarks)
    if (nextMarked) optimistic.add(lineId)
    else optimistic.delete(lineId)
    setReviewMarks(optimistic)
    try {
      const payload = {
        chapter: chapterId,
        lineId,
        marked: nextMarked,
        ...(Number.isSafeInteger(mergedOpts.rev) ? { rev: mergedOpts.rev } : {}),
        ...(typeof mergedOpts.fingerprint === 'string' ? { fingerprint: mergedOpts.fingerprint } : {}),
        ...(Number.isFinite(mergedOpts.start) ? { start: mergedOpts.start } : {}),
        ...(Number.isFinite(mergedOpts.end) ? { end: mergedOpts.end } : {}),
        ...(typeof mergedOpts.text === 'string' ? { text: mergedOpts.text } : {}),
      }
      const res = await post('chapter/marks/toggle', payload)
      if (res?.ambiguous) {
        if (life.current && active.current?.view?.id === chapterId) setReviewMarks(previous)
        if (!mergedOpts.silent) flashNotice(deferText(() => t('检测到多处相近台词，请先去编导台确认后再标记')))
        return false
      }
      if (res?.notFound) {
        if (life.current && active.current?.view?.id === chapterId) setReviewMarks(previous)
        if (!mergedOpts.silent) flashNotice(deferText(() => t('未在新版剧本中找到原台词位置，请去编导台核对')))
        return false
      }
      if (life.current && active.current?.view?.id === chapterId && Array.isArray(res?.marks)) {
        setReviewMarks(new Set(res.marks.filter(item => item.stale !== true).map(item => item.lineId).filter(Number.isSafeInteger)))
      }
      if (!mergedOpts.silent) flashNotice(deferText(() => t(nextMarked ? '已标记该句，可去编导台集中重做' : '已取消标记')))
      return true
    } catch (error) {
      if (life.current && active.current?.view?.id === chapterId) setReviewMarks(previous)
      if (!mergedOpts.silent) flashNotice(deferText(() => explain(error)))
      return false
    }
  }

  function applyChapter(value, pin = null, adopt = true, autoplay = false) {
    const prevChapterId = active.current?.view?.id
    const prevBookId = active.current?.view?.book
    if (prevChapterId !== value?.id) {
      setSessionActiveJobId(null)
      setVoiceImpactPrompt(prev => (prev?.chapterId === value?.id ? prev : null))
      latestImpactSeqRef.current = 0
    }
    if (prevBookId !== value?.book) setSelection(new Map())
    active.current = { view: value, pin, signature: signatureOf(value) }
    if (adopt && (prevBookId !== value?.book || prevChapterId !== value?.id)) {
      const nextBookEngine = typeof value?.bookDefaultEngine === 'string' && value.bookDefaultEngine
        ? value.bookDefaultEngine
        : (prevBookId !== value?.book ? (memory.settings?.values?.engine ?? 'edge') : null)
      if (nextBookEngine) {
        reviseOptions(previous => (previous.engine === nextBookEngine ? previous : { ...previous, engine: nextBookEngine }))
      }
    }
    memory.activeId = value.id
    try { localStorage.setItem(lastChapterKey, value.id) } catch {}
    if (value?.operation?.state === 'paused') rememberExistingPaused(value.operation)
    setChapter(value); setPage('reader'); setPanel(null)
    setError(''); setBlocked(null); clearNotice()
    player.update(value, adopt)
    void reloadNotes(value.id)
    void reloadReviewMarks(value.id)
    void offerSessionDraft(value)
    if (autoplay && value?.playbackJob && Array.isArray(value.media) && value.media.some(part => part.ready)) player.play()
  }

  async function refresh(signal, pin, takeFocus = false) {
    const target = active.current
    if (!target) return
    if (signal && target.adopting) return
    const order = ++viewOrder.current
    const liveOpts = memory.options ?? optionsRef.current ?? options
    const params = {
      id: target.view.id,
      job: pin === undefined ? target.pin : (pin || undefined),
      ...(liveOpts?.engine ? { engine: liveOpts.engine } : {}),
      ...(liveOpts?.mode ? { mode: liveOpts.mode } : {}),
    }
    const adopting = Boolean(pin) || takeFocus
    if (adopting) target.adopting = order
    try {
      let value = await get(signal ? 'chapter/progress' : 'chapter', params, signal)
      if (signal) {
        const changed = ['rev', 'rolesRev', 'editorialResultJob', 'cleanPreviewJob'].some(key => target.view[key] !== value[key])
          || target.view.playbackJob?.id !== value.playbackJob?.id
          || (target.view.editorialCandidateSummary?.versionId ?? null) !== (value.editorialCandidateSummary?.versionId ?? null)
          || Boolean(target.view.hasPreviousEditorial) !== Boolean(value.hasPreviousEditorial)
          || Boolean(value.editorialCandidateSummary?.versionId && !target.view.editorialCandidate)
        value = changed ? await get('chapter', params, signal) : mergeProgress(target.view, value, memory)
        if (value?.playbackJob?.id && Array.isArray(value.media)) {
          const digest = mediaPartsDigest(value.media)
          if (changed) rememberJobPartTexts(memory, value.playbackJob.id, value.media, { partsDigest: digest })
          else value = { ...value, media: hydrateMediaFromCache(memory, value.playbackJob.id, value.media) }
        }
      }
      if (!life.current || active.current !== target || signal?.aborted || order < (target.applied ?? 0) ||
        (target.adopting && order < target.adopting)) return
      target.applied = order
      if (target.pinOlder && !['queued', 'running', 'paused'].includes(value.operation?.state) && !value.playback?.pinnedAt && value.playback?.pinMode !== 'explicit') {
        target.pinOlder = null
        params.job = undefined
        value = await get('chapter', { id: target.view.id, ...(liveOpts?.engine ? { engine: liveOpts.engine } : {}), ...(liveOpts?.mode ? { mode: liveOpts.mode } : {}) }, signal)
        if (!life.current || active.current !== target || signal?.aborted || order < (target.applied ?? 0) ||
          (target.adopting && order < target.adopting)) return
      } else if (params.job && !target.pinOlder && !value.playback?.pinnedAt && value.playback?.pinMode !== 'explicit' && value.operation?.purpose === 'generate' &&
        value.operation.state === 'completed' && value.operation.id !== params.job) {
        params.job = undefined
        value = await get('chapter', { id: target.view.id, ...(liveOpts?.engine ? { engine: liveOpts.engine } : {}), ...(liveOpts?.mode ? { mode: liveOpts.mode } : {}) }, signal)
        if (!life.current || active.current !== target || signal?.aborted || order < (target.applied ?? 0) ||
          (target.adopting && order < target.adopting)) return
      } else if (params.job && !target.pinOlder && value.playbackJob?.id === params.job &&
        value.previousComplete?.id &&
        (value.playbackJob.state === 'cancelled' || (value.playbackJob.state === 'paused' && !value.media?.some(p => p.ready)))) {
        params.job = undefined
        if (target.autoFollowJobId === value.playbackJob.id) target.autoFollowJobId = null
        value = await get('chapter', { id: target.view.id, ...(liveOpts?.engine ? { engine: liveOpts.engine } : {}), ...(liveOpts?.mode ? { mode: liveOpts.mode } : {}) }, signal)
        if (!life.current || active.current !== target || signal?.aborted || order < (target.applied ?? 0) ||
          (target.adopting && order < target.adopting)) return
      }
      target.pin = params.job
      const signature = signatureOf(value)
      const quiet = Boolean(signal) && target.signature === signature
      target.view = value
      target.signature = signature
      let retakeInvalidated = false
      const snapNow = player.getSnapshot()
      const playingThisNow = snapNow.chapter === value.id && snapNow.phase === 'playing'
      if (value?.operation?.retake === true) {
        const opDone = value.operation.synthesis?.done ?? 0
        const retakeKey = `${value.id}:${value.operation.id}:${opDone}:${value.operation.state}`
        const settledRetake = value.operation.state === 'completed' || value.operation.state === 'partial'
        // 批量重合成进行中且正在播放本章时不打断当前句，等本批完成或暂停/切句后生效
        if (settledRetake && !playingThisNow && lastRetakeInvalidatedRef.current !== retakeKey) {
          lastRetakeInvalidatedRef.current = retakeKey
          retakeInvalidated = true
          player.invalidateAudio?.(value.id)
          invalidateMarks(value.playbackJob?.id || null)
          invalidateMarks(value.operation.id)
        }
      } else if (value?.operation && (value.operation.scope === 'range' || (Array.isArray(value.operation.partIds) && value.operation.partIds.length > 0))) {
        const opDone = value.operation.synthesis?.done ?? 0
        const partialKey = `${value.id}:${value.operation.id}:${opDone}:${value.operation.state}`
        const settledPartial = value.operation.state === 'completed' || value.operation.state === 'partial'
        if (settledPartial && !playingThisNow && lastPartialInvalidatedRef.current !== partialKey) {
          lastPartialInvalidatedRef.current = partialKey
          retakeInvalidated = true
          player.invalidateAudio?.(value.id)
          invalidateMarks(value.playbackJob?.id || null)
          invalidateMarks(value.operation.id)
        }
      }
      if (!quiet) {
        setChapter(value)
        const pb = value.playbackJob
        const pbUsable = pb?.state === 'completed' || (pb?.state === 'partial' && value.media?.some(p => p.ready))
        const wantsAutoFollow = Boolean(target.preferImmediateSwap || (target.autoFollowJobId && pb?.id === target.autoFollowJobId))
        // 后台增量完成且正在播放本章时走句末无缝切换，不硬切正在播放的句子
        const immediateSwap = Boolean(
          wantsAutoFollow && pb?.id && pb.id !== snapNow.job && pbUsable && (target.preferImmediateSwap || !playingThisNow),
        )
        if (immediateSwap || (wantsAutoFollow && pb?.id && pb.id !== snapNow.job && pbUsable)) {
          target.preferImmediateSwap = false
          target.autoFollowJobId = null
          target.autoFollowRetake = false
        }
        player.update(value, adopting || !snapNow.job, { immediateSwap, invalidate: retakeInvalidated })
      }
      const pKey = pauseNoticeKey(value?.operation)
      if (pKey && !seenPausedRef.current.has(pKey)) {
        seenPausedRef.current.add(pKey)
        pausedBaselineRef.current?.add(value.operation.id)
        presentPauseNotice(value.operation)
      }
      return value
    } finally { if (target.adopting === order) target.adopting = null }
  }

  useEffect(() => {
    const open = event => {
      let stored = false
      try {
        stored = sessionStorage.getItem('laivox-open-production') === '1'
        if (stored) sessionStorage.removeItem('laivox-open-production')
      } catch { /* private mode has no storage */ }
      const pending = globalThis.__laivoxOpenProduction === true
      if (pending) globalThis.__laivoxOpenProduction = false
      if (!pending && event?.detail?.production !== true && !stored) return
      setPanel('production')
    }
    open()
    window.addEventListener('laivox-open-settings', open)
    return () => window.removeEventListener('laivox-open-settings', open)
  }, [])

  async function listenOlder(id) {
    const target = active.current
    if (!target || typeof id !== 'string' || !id) return
    target.pinOlder = id
    return pinPlaybackJob(id)
  }

  async function reloadChapter() {
    if (active.current) return refresh()
    if (!memory.activeId) return
    const value = await get('chapter', { id: memory.activeId })
    if (life.current && !active.current) applyChapter(value)
    return value
  }

  async function operation(key, path, input) {
    let remembered = memory.operations.get(key)
    if (remembered) {
      const raw = await get('operations/result', { id: remembered.body.operationId }).catch(() => null)
      const result = raw?.receipt ?? raw
      if (result) { memory.operations.delete(key); return { result, snapshot: remembered.snapshot, recovered: true } }
    } else {
      remembered = {
        body: {
          ...input.body,
          operationId: input.body.operationId || input.body.costConfirmation?.snapshot?.operationId || crypto.randomUUID(),
        },
        snapshot: input.snapshot,
      }
      memory.operations.set(key, remembered)
    }
    try {
      const result = await post(path, remembered.body)
      memory.operations.delete(key)
      return { result, snapshot: remembered.snapshot, recovered: false }
    } catch (error) {
      if (!unknown(error)) { memory.operations.delete(key); throw error }
      throw new Error('OPERATION_PENDING', { cause: error })
    }
  }

  // Both the client-side base check and a server 409 land here. Fetch the
  // latest projection first so a rebase uses the server's current revision.
  async function handleConflict(target) {
    if (!life.current || !active.current) return
    let fresh
    try { fresh = await refresh(undefined, target?.pin) }
    catch (error) { errors(error); return }
    if (!fresh || !life.current) return
    // Only a text draft can move onto the new version. A script draft belongs to
    // the old text and would conflict again on every save, so it is only offered
    // for copying.
    const draftKey = target?.id ?? 'new'
    const canRebase = memory.drafts.has(draftKey) && !memory.scripts.has(draftKey)
    const choice = await decide(canRebase ? {
      title: deferText(() => t('章节版本已变化')),
      text: deferText(() => t('可以载入最新版本并保留你的草稿，检查后再保存；或先复制草稿。')),
      choices: [['rebase', deferText(() => t('载入最新并保留草稿'))], ['copy', deferText(() => t('复制草稿'))], [null, deferText(() => t('暂不保存'))]],
    } : {
      title: deferText(() => t('章节版本已变化')),
      text: deferText(() => memory.scripts.has(draftKey)
        ? t('台词修改基于旧版本，不能直接套用到新版本。可以先复制草稿，放弃台词修改后再重新调整。')
        : t('最新版本已载入。可以先复制草稿，再重新修改。')),
      choices: [['copy', deferText(() => t('复制草稿'))], [null, deferText(() => t('暂不保存'))]],
    })
    if (!life.current) return
    if (choice === 'rebase') {
      if (rebaseDraft(chapterBase(fresh))) flashNotice(deferText(() => t('已载入最新版本，请检查后再次保存')))
      return
    }
    if (choice === 'copy') {
      const key = target?.id ?? 'new'
      const bodyDraft = memory.drafts.get(key) ?? {}
      const script = memory.scripts.get(key)
      const title = bodyDraft.title ?? target?.title ?? ''
      const body = bodyDraft.text ?? target?.text ?? ''
      const scriptBody = script?.version === 3 && Array.isArray(script.lines) ? script.lines : script?.annotations
      const payload = [title, body].filter(Boolean).join('\n\n')
        + (script ? '\n\n' + JSON.stringify(scriptBody, null, 2) : '')
      if (!navigator.clipboard?.writeText) { flashNotice(deferText(() => t('无法访问剪贴板，请手动复制。'))); return }
      navigator.clipboard.writeText(payload).then(
        () => flashNotice(deferText(() => t('草稿已复制'))),
        () => flashNotice(deferText(() => t('无法访问剪贴板，请手动复制。'))),
      )
    }
  }

  // A save that unfinished tasks block (TASKS_BLOCK_SAVE): saving would change the
  // revision the tasks were planned for, so they have to stop first. Ask once,
  // stop them, wait until they really ended, and report the choice; null keeps
  // the old behaviour (the error and its "related tasks" banner).
  async function stopBlockingTasks(details, { offerContinue = false, preconfirmed = false, allowBook = false } = {}) {
    if (!details?.total) return null
    const scope = details.chapter ? { chapter: details.chapter } : { book: details.book }
    const count = details.total
    const listed = details.jobs ?? []
    const waitingOnly = listed.length === count && listed.every(job => job.state === 'paused' || job.state === 'queued')
    let choice = 'stop'
    if (!(preconfirmed && waitingOnly && (allowBook || details.chapter))) choice = await decide({
      title: deferText(() => t('先停止相关任务？')),
      text: deferText(() => details.chapter
        ? t('本章还有 {count} 个制作任务未结束（含暂停的）。保存前需要先停止它们；已合成的音频会保留，重新制作时直接复用，正在进行的 AI 清洗或编剧会从头开始。', { count })
        : t('书中还有 {count} 个任务未结束（含暂停的）。修改角色或音色会影响全书，需要先停止这些任务；已合成的音频会保留，重新制作时直接复用，正在进行的 AI 清洗或编剧会从头开始。', { count })),
      choices: [
        ...(details.chapter && offerContinue ? [['continue', deferText(() => t('停止任务，保存并继续制作'))]] : []),
        ['stop', deferText(() => details.chapter ? t('停止任务并保存') : t('停止这些任务并保存'))],
        [null, deferText(() => t('返回'))],
      ],
    })
    if (!choice) return null
    const before = await post('jobs/action', { action: 'bulk-preview', mode: 'cancel', scope })
    const stopped = (before.jobs ?? []).filter(job => job.purpose === 'generate' && job.chapter)
    await post('jobs/action', { action: 'bulk', mode: 'cancel', scope })
    // A running task ends a moment after it is told to: wait until none is left.
    for (let attempt = 0; attempt < 60; attempt++) {
      const { ids } = await post('jobs/action', { action: 'bulk-preview', mode: 'cancel', scope })
      if (!ids?.length) break
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    return { choice, stopped }
  }

  async function save(target = active.current?.view, { fromGenerate = false, preconfirmed = false, autoBookTitle = '' } = {}) {
    try { return await saveOnce(target, { autoBookTitle }) }
    catch (error) {
      if (error?.message !== 'TASKS_BLOCK_SAVE' || !target) throw error
      const decision = await stopBlockingTasks(error.details, { offerContinue: !fromGenerate, preconfirmed })
      if (!decision) throw error
      const saved = await saveOnce(target, { autoBookTitle })
      if (saved && decision.choice === 'continue') {
        const job = (error.details?.jobs ?? []).find(item => item.purpose === 'generate') ?? error.details?.jobs?.[0]
        setTimeout(() => { void generate('generate', false, '', { clean: false, ...jobEngine(job) }) }, 0)
      } else if (saved && decision.stopped?.length) offerRejoin(decision.stopped)
      return saved
    }
  }

  async function saveOnce(target = active.current?.view, { autoBookTitle = '' } = {}) {
    const key = target?.id ?? 'new'
    const bodyDraft = memory.drafts.get(key)
    const script = memory.scripts.get(key)
    const scriptStale = Boolean(script?.base && target && (script.base.rev !== target.rev || (script.base.editorialResultJob ?? null) !== (target.editorialResultJob ?? null)))
    const activeScript = scriptStale ? null : script
    const roles = target && memory.roles.get(target.book)
    const requestKey = 'save:' + key
    const savedChapter = !target && creation?.savedChapter
    if (!savedChapter && !memory.operations.has(requestKey) && !bodyDraft && !activeScript && !roles) return target
    if (busyRef.current.has(requestKey)) return
    busyRef.current.add(requestKey); repaint()
    try {
      if (savedChapter) {
        const value = await get('chapter', { id: savedChapter })
        if (life.current) {
          showCreation(null)
          applyChapter(value)
        }
        return value
      }
      let dropScript = false
      const resolvedNewBookTitle = !target && !appendBook
        ? (bodyDraft?.bookTitle?.trim() || (typeof autoBookTitle === 'string' ? autoBookTitle.trim() : ''))
        : ''
      if (!memory.operations.has(requestKey)) {
        if (!target && (!bodyDraft?.text?.trim() || (!appendBook && !resolvedNewBookTitle))) {
          flashNotice(deferText(() => appendBook ? t('请填写章节正文') : t('请填写书名和首章正文')))
          return
        }
        if (roles && mergeRoles(target, roles).conflicts.length) {
          setPanel('roles')
          throw new Error('ROLE_DRAFT_CONFLICT')
        }
        if (target && bodyDraft?.text !== undefined && bodyDraft.text !== target.text && (activeScript || target.editorial)) {
          const choice = await decide({ title: deferText(() => t('保存新正文？')), text: deferText(() => t('保存后需要重新检查清洗结果和台词。之前生成的音频仍可播放。')),
            choices: [['save', deferText(() => t('保存新正文'))], [null, deferText(() => t('返回编辑'))]] })
          if (!choice) return
          dropScript = true
        }
        const live = chapterBase(target)
        const base = bodyDraft?.base ?? (dropScript ? null : activeScript?.base) ?? live
        if (target && (base.rev !== live.rev || base.editorialResultJob !== live.editorialResultJob ||
          (activeScript && !dropScript && (activeScript.base.rev !== live.rev || activeScript.base.editorialResultJob !== live.editorialResultJob)))) throw new Error('VERSION_CONFLICT')
      }
      const result = await operation(requestKey, 'production/save', {
        body: { id: target?.id, book: target?.book ?? appendBook?.id, base: chapterBase(target), patch: {
          bookTitle: !target && !appendBook ? resolvedNewBookTitle : undefined,
          title: bodyDraft?.title, text: bodyDraft?.text, editorial: dropScript ? undefined : activeScript ?? undefined,
          roles: roles ? [...roles.patches.values()] : [],
        } },
        snapshot: { bodyDraft, script: activeScript, roles },
      })
      const committed = result.result
      const snapshot = result.snapshot
      const later = memory.drafts.get(key)
      if (later === snapshot.bodyDraft) memory.drafts.delete(key)
      else if (later) {
        memory.drafts.delete(key)
        memory.drafts.set(committed.id, { ...later, base: chapterBase(committed) })
      }
      if (memory.scripts.get(key) === snapshot.script) memory.scripts.delete(key)
      if (memory.roles.get(committed.book) === snapshot.roles) memory.roles.delete(committed.book)
      forgetSessionDraft(key, target ?? committed)
      forgetSessionDraft(committed.id, committed)
      if (!target) showCreation({ book: appendBook, savedChapter: committed.id })
      if (life.current) {
        setBlocked(null); setError('')
        changeShelf(n => n + 1)
        try {
          if (target) await refresh()
          else {
            const value = await get('chapter', { id: committed.id })
            if (life.current) {
              showCreation(null)
              applyChapter(value)
            }
          }
          flashNotice(deferText(() => target ? t('修改已保存') : appendBook ? t('章节已添加') : t('书籍已创建')))
        } catch {
          flashNotice(deferText(() => t('修改已保存，刷新失败。')))
          setError(deferText(() => target ? t('请使用“重新加载”重新读取章节。') : t('内容已保存，请重试打开刚保存的章节。')))
        }
      }
      return committed
    } catch (error) {
      if (error.message === 'VERSION_CONFLICT') {
        await handleConflict(target)
        return
      }
      throw error
    } finally { busyRef.current.delete(requestKey); repaint() }
  }

  async function leave(targetId) {
    const current = active.current?.view
    if (targetId && current?.id === targetId) return 'keep'
    const key = current?.id ?? 'new'
    if (memory.operations.has('save:' + key)) {
      setError(deferText(() => current ? t('请先确认保存结果。点击“保存修改”可安全重试。') : t('请回到制作页，点击“确认保存结果”重试。')))
      return null
    }
    if (!memory.drafts.has(key) && !memory.scripts.has(key) && !memory.roles.has(current?.book)) return 'keep'
    const choice = await decide({ title: deferText(() => t('保留当前修改？')), text: deferText(() => t('当前正文、台词或书级配音还有未保存的修改。')),
      choices: [['save', deferText(() => t('保存后切换'))], ['discard', deferText(() => t('放弃并切换'))], [null, deferText(() => t('留在当前章'))]] })
    if (choice === 'save' && !await save(current)) return null
    return choice
  }

  async function confirmLeaveWorkbench() {
    if (creation) {
      const choice = await leaveCreation()
      if (!choice) return false
      if (choice === 'discard') memory.drafts.delete('new')
      return true
    }
    const current = active.current?.view
    const choice = await leave(null)
    if (!choice) return false
    if (choice === 'discard' && current) {
      memory.drafts.delete(current.id)
      memory.scripts.delete(current.id)
      memory.roles.delete(current.book)
      forgetSessionDraft(current.id, current)
    }
    return true
  }

  async function leaveCreation() {
    if (memory.operations.has('save:new')) {
      setError(deferText(() => t('请回到制作页，点击“确认保存结果”重试。')))
      return null
    }
    if (!memory.drafts.has('new')) return 'keep'
    const choice = await decide({ title: deferText(() => t('保留新建内容？')), text: deferText(() => t('书名、标题或正文还有未保存的修改。')),
      choices: [['save', deferText(() => t('保存后切换'))], ['discard', deferText(() => t('放弃并切换'))], [null, deferText(() => t('继续编辑'))]] })
    if (choice === 'save' && !await save(null)) return null
    return choice
  }

  async function cancelCreation() {
    if (busyRef.current.size || dialogRef.current || memory.operations.has('save:new')) return false
    if (memory.drafts.has('new')) {
      const choice = await decide({ title: deferText(() => t('放弃新建内容？')), text: deferText(() => t('已填写的标题和正文将被清除。')),
        choices: [['discard', deferText(() => t('放弃并返回书架'))], [null, deferText(() => t('继续编辑'))]], destructive: true })
      if (choice !== 'discard' || !life.current) return false
    }
    memory.drafts.delete('new')
    showCreation(null)
    setError('')
    return true
  }

  async function navigate(target) {
    const deciding = Boolean(dialogRef.current)
    if (deciding || busyRef.current.size) {
      // Say why nothing happened instead of ignoring the click.
      if (!target.restore) flashNotice(deferText(() => deciding ? t('请先处理当前对话框') : t('正在处理上一个操作，请稍候再试')))
      return false
    }
    const previous = active.current?.view
    if (target.new || (target.chapter && target.chapter !== previous?.id)) {
      listenOrder.current++
      pendingListen.current = null
    }
    const order = ++navOrder.current
    navRead.current?.abort()
    const abort = new AbortController()
    navRead.current = abort
    const signal = abort.signal
    try {
      let id = target.chapter
      if (target.book && !id && !target.new) {
        const rows = await get('library/chapters', { book: target.book }, signal)
        id = rows[0]?.id
        if (!id) return false
      }
      if (!life.current || order !== navOrder.current) return false
      const keepCreation = target.restore || target.keepCreation
      const sameDraft = target.new && !creation?.savedChapter && (target.book ?? null) === (appendBook?.id ?? null)
      const leavingCreation = Boolean(creation) || !previous
      let choice = 'keep'
      if (!keepCreation && !sameDraft) {
        if (leavingCreation) choice = await leaveCreation()
        else if (!target.new) choice = await leave(id)
      }
      if (!choice || !life.current || order !== navOrder.current) return false
      const value = target.new ? null : await get('chapter', { id, job: target.job }, signal)
      if (!life.current || order !== navOrder.current) return false
      if (choice === 'discard') {
        if (leavingCreation) memory.drafts.delete('new')
        else {
          memory.drafts.delete(previous.id)
          memory.scripts.delete(previous.id)
          memory.roles.delete(previous.book)
          forgetSessionDraft(previous.id, previous)
        }
      }
      if (value) {
        if (!keepCreation) showCreation(null)
        if (target.keepScene || (target.restore && creation)) memory.keepScene = value.id
        const readyForAuto = Boolean(value.playbackJob) && Array.isArray(value.media) && (target.autoContinue === true
          ? (value.media.length > 0 && value.media.every(part => part.ready))
          : value.media.some(part => part.ready))
        const autoplay = target.autoplay === true && readyForAuto
        applyChapter(value, target.job, true, autoplay)
        if (Number.isSafeInteger(target.start) && target.start >= 0) {
          setJumpAnchor({ chapter: value.id, start: target.start, key: ++jumpSeq.current })
        } else {
          setJumpAnchor(null)
        }
        if (target.autoplay && !autoplay) flashNotice(deferText(() => t('下一章还没有可播放的音频')))
      }
      else {
        showCreation({ book: target.book ? { id: target.book, title: target.bookTitle } : null })
        setPage('reader'); setPanel(null)
        setError(''); setBlocked(null); clearNotice()
      }
      return true
    } catch (error) {
      // The remembered chapter was deleted elsewhere: forget it instead of
      // reporting the same missing chapter on every open.
      if (target.restore && error?.message === 'CHAPTER_NOT_FOUND') {
        if (memory.activeId === target.chapter) memory.activeId = null
        clearLastChapter()
        return false
      }
      if (!signal.aborted && order === navOrder.current) errors(error)
      return false
    } finally {
      if (navRead.current === abort) navRead.current = null
      if (life.current && order === navOrder.current) setBooting(false)
    }
  }

  async function reloadModels(signal) {
    try { const value = await get('models', {}, signal); if (!signal?.aborted && life.current) setModels(value) }
    catch (error) { if (!signal?.aborted && life.current) { setModels(null); errors(error) } }
  }
  const capabilitiesFromStatus = status => status && typeof status === 'object' ? {
    synthesisAllowed: status.synthesisAllowed !== false,
    aiAllowed: status.aiAllowed === true,
    denyCode: status.denyCode ?? null,
    ledger: status.ledger === 'pack' ? 'pack' : 'membership',
    accountState: status.accountState ?? null,
    membershipAvailable: status.membershipAvailable === true,
    packAvailable: status.packAvailable === true,
    packActive: status.pack?.active === true,
    packHeld: status.pack?.held === true,
    aiPackAvailable: status.aiPackAvailable === true,
    aiPackActive: status.aiPack?.active === true,
    aiPackHeld: status.aiPack?.held === true,
    features: {
      pack: status.features?.pack === true,
      aiEditorial: status.features?.aiEditorial === true,
      aiPack: status.features?.aiPack === true,
      usage: status.features?.usage === true,
    },
  } : null
  const sameCapabilities = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
  const updateLaivoxCapabilities = useCallback(status => {
    const caps = capabilitiesFromStatus(status)
    if (!caps || !life.current) return
    const cur = keyInfoRef.current
    if (!cur?.configured) return
    const nextAccount = status.account && status.account !== cur.account ? status.account : cur.account
    if (sameCapabilities(cur.capabilities, caps) && nextAccount === cur.account) return
    setKeyInfo(previous => previous?.configured ? { ...previous, ...(nextAccount !== undefined ? { account: nextAccount } : {}), capabilities: caps } : previous)
    void reloadEngines()
  }, [])
  const syncInFlightRef = useRef(null)
  const lastGrantOrderRef = useRef('')
  const syncLaivoxCapabilities = useCallback(async (fresh = false) => {
    if (!keyInfoRef.current?.configured) return
    if (syncInFlightRef.current) return syncInFlightRef.current
    const keySnap = keyInfoRef.current.keyFingerprint ?? keyInfoRef.current.masked ?? ''
    const job = (async () => {
      try {
        const value = await get('laivox/status', fresh ? { fresh: 1 } : {})
        if (!life.current || !value?.account || !keyInfoRef.current?.configured) return
        const curSnap = keyInfoRef.current.keyFingerprint ?? keyInfoRef.current.masked ?? ''
        if (keySnap !== curSnap) return
        const grantId = value.recentGrant?.merchantOrderId || ''
        if (grantId && grantId !== lastGrantOrderRef.current) {
          const hadPrev = lastGrantOrderRef.current !== ''
          lastGrantOrderRef.current = grantId
          clearPackReturn()
          if (hadPrev || fresh) {
            flashNotice(deferText(() => t('额度已到账，可点击继续制作')))
          }
        }
        const caps = capabilitiesFromStatus(value)
        if (!caps) return
        const cur = keyInfoRef.current
        if (sameCapabilities(cur.capabilities, caps) && value.account === cur.account) return
        setKeyInfo(previous => previous?.configured ? { ...previous, account: value.account, capabilities: caps } : previous)
        void reloadEngines()
      } catch { /* silent background sync; never block UI */ }
      finally { syncInFlightRef.current = null }
    })()
    syncInFlightRef.current = job
    return job
  }, [])
  async function reloadKey(updated) {
    const order = ++keyRead.current
    const value = typeof updated?.configured === 'boolean' ? updated : await get('key')
    if (life.current && order === keyRead.current) {
      setKeyInfo(previous => ({ ...previous, ...value }))
      if (updated?.configured === true) {
        setKeySavedAt(Date.now())
        setResumedAfterKey(new Set())
      }
      if (value?.configured === true && !value?.capabilities) {
        void syncLaivoxCapabilities(updated?.configured === true)
      }
    }
  }
  // Settings take effect as soon as a control changes; see settingsQueue.mjs
  // for how concurrent saves are merged and conflicts handled.
  const settingSaves = useRef(null)
  settingSaves.current ??= createSettingsQueue({
    read: () => memory.settings,
    // The chat surfaces (dock) read some settings too; tell them a new value is in.
    write: value => { memory.settings = value; repaint(); try { window.dispatchEvent(new Event('lv-settings-change')) } catch {} },
    send: (expectedRevision, changes) => post('settings/save', { expectedRevision, changes }),
    fail: error => flashNotice(deferText(() => t("设置未能保存：{v1}", { v1: explain(error) }))),
  })
  const storedSelection = selection => selection ? {
    provider: selection.provider, model: selection.model,
    ...(selection.reasoningEffort != null ? { reasoningEffort: selection.reasoningEffort } : {}),
  } : null
  const favoriteVoices = Array.isArray(memory.settings?.values?.favoriteVoices) ? memory.settings.values.favoriteVoices : []
  async function adoptSettings(saved) {
    if (saved?.values) {
      settingSaves.current.adopt(saved)
      try { window.dispatchEvent(new Event('lv-settings-change')) } catch {}
      repaint()
    }
    await reloadEngines()
  }
  async function toggleFavoriteVoice(engine, voiceId) {
    if (!engine || !voiceId) return false
    const tag = `${engine}:${voiceId}`
    const current = Array.isArray(memory.settings?.values?.favoriteVoices) ? memory.settings.values.favoriteVoices : []
    const next = current.includes(tag) ? current.filter(item => item !== tag) : [tag, ...current].slice(0, 100)
    const ok = await saveSetting({ favoriteVoices: next })
    repaint()
    return ok
  }
  function saveSetting(changes) {
    return settingSaves.current.save(Object.hasOwn(changes, 'selection') ? { ...changes, selection: storedSelection(changes.selection) } : changes)
  }
  async function confirmTerms() {
    const ok = await saveSetting({ termsAcceptedVersion: CURRENT_TERMS_VERSION })
    if (ok) {
      setConfirmedTermsVersion(CURRENT_TERMS_VERSION)
      void reloadModels()
      void reloadEngines()
    }
    return ok
  }
  // Production choices apply to this session at once and become the default.
  function chooseOptions(changes) {
    if (changes?.engine && chapter?.book) {
      const { engine, ...rest } = changes
      if (Object.keys(rest).length) {
        reviseOptions(previous => ({ ...previous, ...rest }))
        void saveSetting(rest)
      }
      return saveSetting({ engine })
    }
    reviseOptions(previous => ({ ...previous, ...changes }))
    return saveSetting(changes)
  }
  async function switchPlaybackMode(mode) {
    if (!['reading', 'multi'].includes(mode)) return { ok: false, reason: 'invalid' }
    await chooseOptions({ mode })
    const current = active.current?.view
    if (!current?.id || !current?.cachedModes?.[mode]?.jobId) return { ok: true, switched: false }
    try {
      const drained = typeof player?.drainForSwitch === 'function'
        ? await player.drainForSwitch(current.id)
        : { expectedRevision: current.playbackRev, position: current.playback }
      const res = await post('chapter/switch-mode', {
        id: current.id,
        mode,
        expectedRevision: drained?.expectedRevision ?? current.playbackRev,
        jobId: current.cachedModes[mode].jobId,
        position: drained?.position ?? null,
      })
      if (!res?.ok || !res.jobId) return { ok: true, switched: false }
      if (active.current?.view?.id === current.id) {
        active.current.pin = res.jobId
        active.current.pinOlder = null
        active.current.preferImmediateSwap = true
      }
      await refresh(undefined, res.jobId, true)
      flashNotice(deferText(() => t('已切换至已缓存音轨（{mode}，0 消耗）', { mode: t(mode === 'multi' ? '多角色演绎' : '单人朗读') })))
      return { ok: true, switched: true, jobId: res.jobId }
    } catch (error) {
      errors(error)
      return { ok: false, reason: 'failed' }
    }
  }

  useEffect(() => {
    const warn = event => {
      if (!dirty && memory.drafts.size === 0 && memory.scripts.size === 0) return
      event.preventDefault()
      event.returnValue = ''
    }
    const flush = () => { if (document.hidden) persistSessionDraft() }
    globalThis.addEventListener?.('beforeunload', warn)
    document.addEventListener?.('visibilitychange', flush)
    return () => {
      globalThis.removeEventListener?.('beforeunload', warn)
      document.removeEventListener?.('visibilitychange', flush)
    }
  }, [dirty, memory])
  useEffect(() => {
    life.current = true
    const abort = new AbortController()
    let timer
    let inFlight = false
    let again = false
    const hiddenNow = () => typeof document !== 'undefined' && document.hidden
    const activePlaybackNow = () => {
      const snap = player.getSnapshot()
      return Boolean(snap.chapter && snap.job && ((!snap.settled && ['playing', 'buffering'].includes(snap.phase)) || snap.autoResuming))
    }
    async function poll() {
      if (!life.current) return
      if (inFlight) { again = true; return }
      inFlight = true
      let counts = {}
      try {
        const data = await get('jobs/page', { countsOnly: 1 }, abort.signal)
        if (abort.signal.aborted) return
        counts = data?.counts ?? {}
        // A job that finished, paused or was cancelled changes what the chapter
        // list and the shelf show (audio badges, storage), so reload them.
        const previous = countsRef.current
        countsRef.current = counts
        if (previous && ['completed', 'cancelled', 'paused'].some(key => (counts[key] ?? 0) !== (previous[key] ?? 0))) bumpShelfSoon()
        if (previous && (counts.paused ?? 0) > (previous.paused ?? 0)) pendingPausedEdgeRef.current = { retries: 0 }
        else if (previous && (counts.paused ?? 0) < (previous.paused ?? 0) && (counts.paused ?? 0) > 0 && pausedBaselineRef.current !== null) {
          pendingBaselineShrinkRef.current = true
        }
        if ((counts.paused ?? 0) === 0 && pausedBaselineRef.current !== null) {
          pausedBaselineRef.current = new Set()
          seenPausedRef.current.clear()
          pendingPausedEdgeRef.current = null
          pendingBaselineShrinkRef.current = false
        }
        setJobCounts(counts)
        // A hidden tab still refreshes the counters and active playback chapters,
        // skipping background idle chapter reads.
        if (!hiddenNow() || activePlaybackNow()) await refresh(abort.signal)
        if (!abort.signal.aborted && life.current) {
          if (pausedBaselineRef.current === null) {
            if ((counts.paused ?? 0) === 0) {
              pausedBaselineRef.current = new Set()
              pendingPausedEdgeRef.current = null
              pendingBaselineShrinkRef.current = false
            } else {
              try {
                const scanned = await scanPausedJobs(offset => get('jobs/page', { state: 'paused', offset }, abort.signal))
                if (!abort.signal.aborted && life.current) {
                  const baseline = new Set()
                  for (const job of scanned.jobs) rememberExistingPaused(job)
                  for (const job of scanned.jobs) if (job?.id) baseline.add(job.id)
                  pausedBaselineRef.current = baseline
                  pendingPausedEdgeRef.current = null
                  pendingBaselineShrinkRef.current = false
                }
              } catch { /* Silent: baseline will retry on next poll without alarming the user. */ }
            }
          } else if (pendingPausedEdgeRef.current !== null) {
            try {
              const scanned = await scanPausedJobs(offset => get('jobs/page', { state: 'paused', offset }, abort.signal))
              if (!abort.signal.aborted && life.current) {
                const newJobs = diffNewPausedJobs(pausedBaselineRef.current, scanned.jobs)
                if (scanned.complete) {
                  const merged = new Set(scanned.jobs.map(job => job.id).filter(Boolean))
                  const currentOp = active.current?.view?.operation
                  if (currentOp?.state === 'paused' && currentOp.id) merged.add(currentOp.id)
                  for (const oldId of pausedBaselineRef.current) {
                    if (!merged.has(oldId)) forgetPausedJob(oldId)
                  }
                  pausedBaselineRef.current = merged
                  pendingBaselineShrinkRef.current = false
                } else {
                  for (const job of scanned.jobs) if (job?.id) pausedBaselineRef.current.add(job.id)
                }
                const actionable = []
                for (const job of newJobs) {
                  const pKey = pauseNoticeKey(job)
                  if (pKey && !seenPausedRef.current.has(pKey)) {
                    seenPausedRef.current.add(pKey)
                    actionable.push(job)
                  }
                }
                if (actionable.length > 0) {
                  presentPauseNotice(actionable[0])
                  pendingPausedEdgeRef.current = null
                } else if (newJobs.length > 0) {
                  pendingPausedEdgeRef.current = null
                } else if ((!scanned.complete || (counts.paused ?? 0) > pausedBaselineRef.current.size) && pendingPausedEdgeRef.current.retries < 2) {
                  pendingPausedEdgeRef.current = { retries: pendingPausedEdgeRef.current.retries + 1 }
                } else {
                  pendingPausedEdgeRef.current = null
                }
              }
            } catch { /* Silent: preserve pendingPausedEdgeRef for next poll. */ }
          } else if (pendingBaselineShrinkRef.current) {
            try {
              const scanned = await scanPausedJobs(offset => get('jobs/page', { state: 'paused', offset }, abort.signal))
              if (!abort.signal.aborted && life.current && scanned.complete) {
                const stillPaused = new Set(scanned.jobs.map(job => job.id).filter(Boolean))
                const currentOp = active.current?.view?.operation
                if (currentOp?.state === 'paused' && currentOp.id) stillPaused.add(currentOp.id)
                for (const oldId of pausedBaselineRef.current) {
                  if (!stillPaused.has(oldId)) forgetPausedJob(oldId)
                }
                pausedBaselineRef.current = stillPaused
                pendingBaselineShrinkRef.current = false
              }
            } catch { /* Silent: retry shrinking baseline on next poll. */ }
          }
        }
      } catch (error) {
        if (!abort.signal.aborted && life.current) flashNotice(deferText(() => t('进度暂时无法更新，正在重试。')))
      } finally {
        inFlight = false
        if (!abort.signal.aborted && life.current) {
          if (again) { again = false; void poll() }
          else {
            const activeCount = (counts.running ?? 0) + (counts.queued ?? 0)
            timer = setTimeout(poll, nextPollDelay({
              hidden: hiddenNow(),
              fast: activeCount > 0 || Date.now() < forceFastUntilRef.current,
              fastMs: 800,
              idleMs: 8000,
              keepAlive: activePlaybackNow(),
              keepAliveMs: 8000,
            }))
          }
        }
      }
    }
    const wake = (opts = {}) => {
      if (opts?.fast) forceFastUntilRef.current = Date.now() + 8000
      if (hiddenNow() || !life.current) return
      if (takePackReturn()) {
        void syncLaivoxCapabilities(true)
        try { window.dispatchEvent(new Event('lv-laivox-refresh')) } catch { /* The settings card also reloads when opened. */ }
      }
      if (pendingToastRef.current) {
        const queued = pendingToastRef.current
        pendingToastRef.current = null
        flashNotice(queued)
      }
      clearTimeout(timer)
      if (inFlight) { again = true; return }
      void poll()
    }
    wakeRef.current = wake
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', wake)
    if (typeof window !== 'undefined') window.addEventListener('focus', wake)
    void poll()
    void reloadModels(abort.signal)
    void reloadEngines(abort.signal)
    void get('settings', {}, abort.signal).then(value => {
      if (abort.signal.aborted) return
      // A save already under way knows a newer revision than this read.
      if (!settingSaves.current.adopt(value)) {
        setConfirmedTermsVersion(memory.settings?.values?.termsAcceptedVersion ?? '')
        setSettingsLoaded(true)
        return
      }
      setConfirmedTermsVersion(value?.values?.termsAcceptedVersion ?? '')
      setSettingsLoaded(true)
      if (!memory.options) setOptions(modeOptions(value.values))
      repaint()
    }).catch(error => { if (!abort.signal.aborted) errors(error) })
    void reloadKey().catch(error => { if (!abort.signal.aborted) errors(error) })
    if (!pending?.chapter) {
      // Audio started elsewhere (the chat, the capsule) keeps playing: open its
      // chapter and job instead of the remembered one, which would replace it.
      const live = livePlayback(player)
      if (live) {
        void navigate({ chapter: live.chapter, restore: true })
      } else if (memory.activeId) void navigate({ chapter: memory.activeId, restore: true })
    }
    return () => {
      life.current = false; navOrder.current++; navRead.current?.abort(); abort.abort()
      clearTimeout(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', wake)
      if (typeof window !== 'undefined') window.removeEventListener('focus', wake)
      stopExportPoll()
      if (noticeTimer.current) clearTimeout(noticeTimer.current)
      answer(null)
    }
  }, [])

  const importOrder = useRef(0)
  function showImport(entry) { importOrder.current++; setImportEntry(entry); setPage('import'); setPanel(null) }
  useEffect(() => {
    if (!pending) return
    navigation.consume(pending)
    // "在对话音频中管理" from the conversation: the list in the library scene.
    if (pending.snippets) { setPage('snippets'); setPanel(null); return }
    if (!pending.import) { void navigate({ chapter: pending.chapter, job: pending.job, book: pending.book, start: pending.start }); return }
    const order = ++importOrder.current
    get('import/preview', { id: pending.import, session: pending.session, settled: 1 }).then(data => {
      if (life.current && importOrder.current === order) showImport({ data, session: pending.session })
    }).catch(error => { if (importOrder.current === order) errors(error) })
  }, [pending])

  function clearSelection() { setSelection(new Map()) }
  function selectRows(rows, append = false) {
    setSelection(current => {
      const next = append ? new Map(current) : new Map()
      for (const row of rows) {
        if (next.size >= 500) break
        next.set(row.id, row)
      }
      return next
    })
  }
  function invertRows(rows) {
    setSelection(current => {
      const next = new Map(current)
      for (const row of rows) {
        if (next.has(row.id)) next.delete(row.id)
        else if (next.size < 500) next.set(row.id, row)
      }
      return next
    })
  }
  async function selectBook(bookId, signal) {
    if (!bookId) return null
    try {
      const { ids, total } = await get('library/chapter-ids', { book: bookId }, signal)
      if (signal?.aborted) return null
      const list = (Array.isArray(ids) ? ids : []).slice(0, 500)
      setSelection(new Map(list.map(id => [id, { id }])))
      if (Number(total) > list.length) flashNotice(deferText(() => t("全书共 {v1} 章，已选前 {v2} 章，其余请分批生成", { v1: Number(total).toLocaleString(), v2: list.length })))
      return { total: Number(total) || list.length, selected: list.length }
    } catch (error) { if (!signal?.aborted) errors(error); return null }
  }

  // Only the engine and mode a stopped job really had; a missing value keeps the default.
  function jobEngine(job) {
    return {
      ...((job?.engine === 'edge' || job?.engine === 'laivox' || isCustomEngineId(job?.engine)) ? { engine: job.engine } : {}),
      ...(['reading', 'multi'].includes(job?.mode) ? { mode: job.mode } : {}),
    }
  }

  function offerRejoin(stopped) {
    const jobs = stopped.filter(job => job.purpose === 'generate' && job.chapter)
    const chapters = [...new Set(jobs.map(job => job.chapter))]
    if (!chapters.length) return
    const first = jobs[0]
    flashNotice({
      text: deferText(() => t('已停止 {n} 章的制作', { n: chapters.length })),
      label: t('重新加入'),
      run: () => { void generate('generate', true, '', { ...jobEngine(first), batchChapters: chapters, clean: false }) },
    })
  }

  async function generate(purpose = 'generate', batch = false, note = '', overrides = {}) {
    const { showPlan = false, batchBook = book, listen = false, keepDrafts = false, preconfirmed = false, batchChapters, ...forced } = overrides
    let current = { ...options, ...forced }
    if (purpose === 'generate' && current.engine === 'laivox' && keyInfo?.configured === false) {
      const targetChapter = batch ? null : chapter
      let allOverridden = false
      if (!batch && targetChapter) {
        const roles = Array.isArray(targetChapter.roles) ? targetChapter.roles : []
        if (current.mode === 'reading') {
          const narrator = roles.find(r => r?.id === 'narrator')
          const ov = narrator?.voices?.override?.engine
          allOverridden = Boolean(ov && ov !== 'laivox')
        } else if (targetChapter.editorial?.version === 3 && Array.isArray(targetChapter.editorial?.lines) && targetChapter.editorial.lines.length > 0 && !current.cast) {
          const used = new Set(['narrator', ...targetChapter.editorial.lines.map(l => l?.roleId).filter(Boolean)])
          allOverridden = [...used].every(id => {
            const r = roles.find(item => item?.id === id)
            const ov = r?.voices?.override?.engine
            return Boolean(ov && ov !== 'laivox')
          })
        }
      }
      if (!allOverridden) {
        setPanel('production')
        flashNotice(deferText(() => t('先连接 LaiVox')))
        return { ok: false, reason: 'key' }
      }
    }
    planCancelled.current = false
    const lock = 'start:' + (batch ? 'batch:' + batchBook : chapter?.id ?? memory.activeId ?? 'new')
    let key = lock
    const hasNonRoleBusy = () => [...busyRef.current].some(k => !String(k).startsWith('role-voice:'))
    if (dialogRef.current || hasNonRoleBusy()) return { ok: false, reason: 'busy' }
    if (roleSavePendingRef.current > 0) {
      await roleSaveChainRef.current.catch(() => {})
      if (!life.current) return { ok: false, reason: 'dismissed' }
      if (busyRef.current.size || dialogRef.current) return { ok: false, reason: 'busy' }
    } else if (busyRef.current.size) {
      return { ok: false, reason: 'busy' }
    }
    const pendingBody = memory.operations.get(lock)?.body
    if (pendingBody && ((forced.focusStart !== undefined && forced.focusStart !== pendingBody.focusStart) ||
      (forced.only && JSON.stringify(forced.only) !== JSON.stringify(pendingBody.only)) ||
      (forced.ranges && JSON.stringify(forced.ranges) !== JSON.stringify(pendingBody.ranges)) ||
      (forced.partIds && JSON.stringify(forced.partIds) !== JSON.stringify(pendingBody.partIds)))) return { ok: false, reason: 'pending' }
    busyRef.current.add(lock)
    const liveInitial = active.current?.view ?? chapter
    setPendingStart({ chapterId: batch ? null : (liveInitial?.id ?? memory.activeId ?? null), purpose, mode: current.mode, engine: current.engine })
    repaint(); setError(''); setBlocked(null)
    let saved = false
    try {
      let target = batch ? null : (active.current?.view ?? chapter)
      if (!batch && !target && memory.activeId) target = await reloadChapter()
      let input
      if (!memory.operations.has(key)) {
        const mustSave = memory.operations.has('save:' + chapterKey) || dirty
        if (!batch && (!target || mustSave)) {
          target = await save(target, { fromGenerate: true, preconfirmed })
          if (!target) return { ok: false, reason: 'failed' }
          saved = true
          key = 'start:' + target.id
        }
        if (!batch && target?.id && (target.text == null || !Array.isArray(target.roles))) {
          const fresh = await get('chapter', { id: target.id }).catch(() => null)
          if (fresh && fresh.id === target.id && fresh.rev === target.rev) target = fresh
        }
        const chapters = Array.isArray(batchChapters) && batchChapters.length ? batchChapters : batch ? [...selection.keys()] : [target.id]
        if (!chapters.length) return { ok: false, reason: 'failed' }
        const operationId = crypto.randomUUID()
        const defaultEditorialProvider = (current.mode === 'multi' || purpose === 'cast')
          ? defaultEditorialProviderFor(target, keyInfo)
          : 'builtin'
        let activeEditorialProvider = forced.editorialProvider ?? (target?.bookEditorialProvider || null) ?? defaultEditorialProvider
        let unlockLockedLines = forced.unlockLockedLines === true
        let forceRecast = forced.forceRecast === true
        for (;;) {
          const intent = {
            ...current,
            editorialProvider: activeEditorialProvider,
            ...(unlockLockedLines ? { unlockLockedLines: true } : {}),
            ...(forceRecast ? { forceRecast: true } : {}),
            purpose,
            chapters,
          }
          const controller = new AbortController()
          let estimateDialog = false
          const slowTimer = setTimeout(() => {
            if (!life.current || controller.signal.aborted) return
            estimateDialog = true
            decide({ kind: 'estimate', title: deferText(() => t('正在按章计算')),
              text: deferText(() => t('可以取消。当前这一组算完后停止。')),
              choices: [[null, deferText(() => t('取消'))]] }).then(value => { if (value == null) controller.abort() })
          }, 300)
          let plan
          try {
            plan = await post('jobs/prepare', { ...intent, estimateAi: true, operationId }, false, controller.signal)
          } catch (error) {
            if (controller.signal.aborted || error?.name === 'AbortError') return { ok: false, reason: 'dismissed' }
            const errCode = error?.code || error?.message || ''
            if (activeEditorialProvider === 'laivox-cloud'
              && ['LAIVOX_KEY_REQUIRED', 'DSH_AI_QUOTA_REQUIRED', 'DSH_AI_DISABLED', 'LAIVOX_AI_REFUND_PENDING'].includes(errCode)) {
              plan = {
                rows: [],
                characters: target?.characters ?? 0,
                clean: current.clean ? 1 : 0,
                cast: current.mode === 'multi' || purpose === 'cast' ? 1 : 0,
                needsModel: true,
                cloudBlockCode: errCode,
                aiPlan: {
                  selection: { provider: 'laivox-cloud', model: 'laivox-cloud', name: 'LaiVox 精编' },
                  requests: 0, clean: 0, cast: 0, provisional: false, confirmation: null,
                },
              }
            } else {
              throw error
            }
          } finally {
            clearTimeout(slowTimer)
            if (estimateDialog) answer('computed')
          }
          if (planCancelled.current) return { ok: false, reason: 'dismissed' }
          if (plan.needsModel && !plan.cloudBlockCode && activeEditorialProvider !== 'laivox-cloud' && !models?.length) {
            if (keyInfo?.configured) {
              plan = { ...plan, localModelMissing: true }
            } else {
              setPanel('production')
              throw new Error('MODEL_NOT_CONFIGURED')
            }
          }
          const bookChosenKey = !batch && target?.book ? 'lv:editorial-chosen:' + target.book : ''
          let alreadyChosen = false
          try { alreadyChosen = Boolean(bookChosenKey && globalThis.localStorage?.getItem?.(bookChosenKey) === '1') } catch {}
          const showEditorialChoice = Boolean(bookChosenKey && (current.mode === 'multi' || purpose === 'cast') && (plan.cast > 0 || plan.cloudBlockCode) && !alreadyChosen)
          const hosted = plan.aiPlan
          let cleanCharacters = 0
          let castCharacters = 0
          if (!hosted) {
            for (const row of plan.rows ?? []) {
              const characters = Number(row.characters) || 0
              if (row.spec?.clean) cleanCharacters += characters
              if (row.spec?.cast) castCharacters += characters
            }
            if (!cleanCharacters && !castCharacters) {
              if (plan.clean) cleanCharacters = Number(plan.characters) || 0
              if (plan.cast) castCharacters = Number(plan.characters) || 0
            }
          }
          const estimate = hosted
            ? { requests: hosted.requests, provisional: hosted.provisional === true, clean: hosted.clean, cast: hosted.cast }
            : estimateAiCalls({ cleanCharacters, castCharacters, extract: EXTRACT_SCRIPT })
          const modelName = hosted?.selection?.name ?? current.selection?.name ?? current.selection?.model ?? models?.[0]?.name ?? deferText(() => t('DSH 默认模型'))
          if (plan.needsModel || plan.cloudBlockCode || plan.synthBlock || batch || showPlan || plan.costPlan?.requiresConfirmation) {
            setPendingStart(null)
            const planReply = await decide({ kind: 'plan', title: deferText(() => t('制作单')),
              text: note,
              plan: { ...plan, chapters, estimate, modelName, options: { ...current, editorialProvider: activeEditorialProvider, unlockLockedLines }, models, chapter: target, batch, purpose, showEditorialChoice, packLink: packLinkRef.current, preparePackLink },
              choices: [['start', deferText(() => batch ? t("加入队列（{v1} 章）", { v1: chapters.length }) : t('开始制作'))], [null, deferText(() => t('取消'))]] })
            if (planReply && typeof planReply === 'object' && planReply.switchDefaultEngine) {
              const nextEng = planReply.switchDefaultEngine
              if (!batch && target?.book) await persistBookEngine(target.book, nextEng)
              else await chooseOptions({ engine: nextEng })
              current = { ...current, engine: nextEng }
              setPendingStart({ chapterId: batch ? null : (target?.id ?? null), purpose, mode: current.mode, engine: current.engine })
              continue
            }
            if (planReply && typeof planReply === 'object' && (planReply.setEditorialProvider || typeof planReply.unlockLockedLines === 'boolean' || planReply.forceRecast === true)) {
              if (planReply.setEditorialProvider) {
                if (bookChosenKey) { try { globalThis.localStorage?.setItem?.(bookChosenKey, '1') } catch {} }
                if (!batch && target?.book) await saveBookPreferences(target.book, { editorialProvider: planReply.setEditorialProvider })
                activeEditorialProvider = planReply.setEditorialProvider
                current = { ...current, editorialProvider: activeEditorialProvider }
              }
              if (typeof planReply.unlockLockedLines === 'boolean') unlockLockedLines = planReply.unlockLockedLines
              if (planReply.forceRecast === true) forceRecast = true
              setPendingStart({ chapterId: batch ? null : (target?.id ?? null), purpose, mode: current.mode, engine: current.engine })
              continue
            }
            if (planReply?.revise) {
              reviseOptions(planReply.revise)
              current = { ...planReply.revise, ...forced }
              setPendingStart({ chapterId: batch ? null : (target?.id ?? null), purpose, mode: current.mode, engine: current.engine })
              continue
            }
            if (planReply === 'refresh-plan') {
              await syncLaivoxCapabilities(true)
              setPendingStart({ chapterId: batch ? null : (target?.id ?? null), purpose, mode: current.mode, engine: current.engine })
              continue
            }
            if (planReply === 'open-laivox-settings') {
              setPanel('laivox')
              return { ok: false, reason: 'key' }
            }
            if (planReply === 'open-roles') {
              setPanel('roles')
              return { ok: false, reason: 'roles' }
            }
            if (planReply !== 'start') return { ok: false, reason: 'dismissed' }
            if (plan.cloudBlockCode || plan.synthBlock) return { ok: false, reason: 'blocked' }
            if (bookChosenKey) { try { globalThis.localStorage?.setItem?.(bookChosenKey, '1') } catch {} }
            setPendingStart({ chapterId: batch ? null : (target?.id ?? null), purpose, mode: current.mode, engine: current.engine })
          }
          input = { body: { ...intent, action: 'start', operationId, bases: plan.rows.map(({ id, rev, rolesRev, editorialResultJob }) => ({ id, rev, rolesRev, editorialResultJob })),
            ...(plan.aiPlan?.confirmation ? { confirmation: plan.aiPlan.confirmation } : {}),
            ...(plan.costPlan?.proof ? { costConfirmation: { snapshot: (({ proof, ...snapshot }) => snapshot)(plan.costPlan), proof: plan.costPlan.proof } } : {}) }, snapshot: { ids: chapters, saved } }
          break
        }
      }
      try {
        const { result, snapshot } = await operation(key, 'jobs/action', input)
        if (Array.isArray(result)) {
          for (const item of result) forgetPausedJob(typeof item === 'string' ? item : item?.id)
        }
        const first = result[0]
        if (batch) {
          setSelection(items => new Map([...items].filter(([id]) => !snapshot.ids.includes(id))))
          setQueueScope({ book: batchBook }); setPage('queue')
        }
        let refreshFailed = false
        if (!batch && active.current?.view.id === (first?.chapter ?? snapshot.ids[0])) {
          const targetChapterId = first?.chapter ?? snapshot.ids[0]
          const snap = player.getSnapshot()
          const playingThisChapter = snap.chapter === targetChapterId && ['playing', 'buffering'].includes(snap.phase)
          const isRetake = forced.retake === true
          const isPartialScope = Boolean(forced.only || forced.ranges?.length || forced.partIds?.length)
          const before = active.current.view.media ?? []
          const hadComplete = before.length > 0 && before.every(part => part.ready)
          const adopt = purpose === 'generate' && (listen || (!hadComplete && !isPartialScope) || (!isPartialScope && !KEEP_PREVIOUS_AUDIO))
          const jobId = typeof first === 'string' ? first : first?.id
          if (purpose === 'generate') {
            active.current.pin = null
            active.current.pinOlder = null
            if (!adopt && !isPartialScope && jobId) {
              active.current.preferImmediateSwap = false
              active.current.autoFollowJobId = jobId
              active.current.autoFollowRetake = isRetake
            } else {
              active.current.preferImmediateSwap = false
              active.current.autoFollowJobId = null
              active.current.autoFollowRetake = false
            }
          }
          if (purpose === 'generate' && !isPartialScope) {
            setVoiceImpactPrompt(prev => {
              if (!prev || prev.chapterId !== targetChapterId) return prev
              return { ...prev, updating: true, updatingJobId: jobId ?? null, canInstantSwitch: false }
            })
          }
          if (jobId) setSessionActiveJobId(jobId)
          await refresh(undefined, adopt ? jobId : null, adopt)
            .catch(() => { refreshFailed = true; flashNotice(deferText(() => t('已加入队列，刷新失败。任务仍可在队列查看。'))) })
        }
        if (!refreshFailed) flashNotice(deferText(() => t('已加入制作队列')))
        changeShelf(n => n + 1)
        wakePoll({ fast: true })
        return { ok: true, jobs: Array.isArray(result) ? result : [] }
      } catch (error) { if (saved) flashNotice(deferText(() => t('修改已保存。请确认生成请求结果。'))); throw error }
    } catch (error) {
      if (saved && error.message !== 'OPERATION_PENDING') flashNotice(deferText(() => t('修改已保存，生成未开始。')))
      errors(error)
      return { ok: false, reason: 'failed' }
    } finally {
      if (life.current) setPendingStart(null)
      if (!dialogRef.current && life.current) setDialog(null); busyRef.current.delete(lock); repaint()
    }
  }

  async function jobAction(id, action, extra = {}) {
    if (jobRef.current.has(id)) return { ok: false, busy: true }
    if (action === 'cancel' && !await decide({ cancelJobId: id, title: deferText(() => t('取消这个任务？')), text: deferText(() => t('任务将结束。已经生成的音频仍可播放。')),
      choices: [['cancel', deferText(() => t('取消任务'))], [null, deferText(() => t('保留任务'))]], destructive: true })) return { ok: false, cancelled: true }
    jobRef.current.set(id, action); setActions(new Map(jobRef.current))
    let result = { ok: true }
    try {
      const payload = extra && typeof extra === 'object' ? { id, action, ...extra } : { id, action }
      try { await post('jobs/action', payload) }
      catch (error) {
        const canConfirm = (action === 'resolve-uncertain' && extra.decision === 'regenerate')
          || action === 'resume'
          || action === 'retry-engine'
        if (!canConfirm || error.message !== 'CONFIRMATION_REQUIRED' || !error.details?.costPlan) throw error
        const confirmTitle = action === 'retry-engine'
          ? deferText(() => t('重试此平台'))
          : action === 'resume'
            ? deferText(() => t('继续制作'))
            : deferText(() => t('确认重做缺口'))
        const approved = await decide({
          title: confirmTitle,
          text: deferText(() => t('重试失败章节可能产生朗读或模型用量，确认继续？')),
          choices: [['confirm', confirmTitle], [null, deferText(() => t('稍后处理'))]],
        })
        if (!approved) return { ok: false, cancelled: true }
        const { proof, ...snapshot } = error.details.costPlan
        await post('jobs/action', { ...payload, operationId: snapshot.operationId, costConfirmation: { snapshot, proof } })
      }
      if (action === 'resume' || action === 'cancel' || action === 'fill-edge' || action === 'retry-engine' || action === 'refresh-voice-retry') forgetPausedJob(id)
      if (action === 'cancel' && active.current) {
        if (active.current.pin === id) active.current.pin = null
        if (active.current.autoFollowJobId === id) {
          active.current.autoFollowJobId = null
          active.current.preferImmediateSwap = false
          active.current.autoFollowRetake = false
        }
      }
      if ((action === 'resume' || action === 'retry-engine' || action === 'fill-edge' || action === 'refresh-voice-retry') && active.current?.view?.operation?.id === id) {
        if (active.current.pin !== id) {
          active.current.autoFollowJobId = id
          active.current.preferImmediateSwap = false
        }
      }
      if (action === 'resume' || action === 'retry-engine' || action === 'refresh-voice-retry') {
        setResumedAfterKey(current => {
          if (current.has(id)) return current
          const next = new Set(current)
          next.add(id)
          return next
        })
      }
    }
    catch (error) {
      const latest = await get('jobs/item', { id }).catch(() => null)
      const accepted = {
        pause: ['paused', 'completed'],
        resume: ['queued', 'running', 'completed'],
        cancel: ['cancelled', 'completed'],
        'fill-edge': ['queued', 'running', 'completed'],
        'retry-engine': ['queued', 'running', 'partial', 'completed'],
        'resolve-uncertain': ['queued', 'running', 'partial', 'completed'],
      }
      if (!accepted[action]?.includes(latest?.state)) {
        errors(error)
        result = { ok: false, error }
      }
    } finally {
      jobRef.current.delete(id)
      if (life.current) { setActions(new Map(jobRef.current)); changeShelf(n => n + 1) }
      wakePoll({ fast: true })
      await refresh().catch(errors)
    }
    return result
  }

  useEffect(() => {
    const cancelJobId = dialog?.cancelJobId
    const expectedResolve = dialogRef.current
    if (!cancelJobId || !expectedResolve) return
    const dismiss = message => {
      if (dialogRef.current !== expectedResolve) return
      answer(null)
      flashNotice(message)
    }
    if (chapter?.operation?.id === cancelJobId) {
      if (!activeJob(chapter.operation)) {
        const done = chapter.operation.state === 'completed'
        dismiss(deferText(() => t(done ? '任务已完成，无需取消' : '任务已结束，无需取消')))
      }
      return
    }
    const controller = new AbortController()
    get('jobs/item', { id: cancelJobId }, controller.signal)
      .then(item => {
        if (controller.signal.aborted || activeJob(item)) return
        const done = item?.state === 'completed'
        dismiss(deferText(() => t(done ? '任务已完成，无需取消' : '任务已结束，无需取消')))
      })
      .catch(error => {
        if (controller.signal.aborted || error?.name === 'AbortError') return
        if (error?.message === 'JOB_NOT_FOUND') {
          dismiss(deferText(() => t('任务已结束，无需取消')))
        }
      })
    return () => controller.abort()
  }, [dialog?.cancelJobId, chapter?.operation?.id, chapter?.operation?.state, jobCounts])

  async function clearAudio(target) {
    const scope = target.chapter ? '本章' : '整本书'
    if (!await decide({ title: deferText(() => t("清理{v1}音频？", { v1: t(scope) })),
      text: deferText(() => t('正文、角色、台词和书签记录会保留。已排队或暂停的相关任务将取消，重新收听需要生成音频。')),
      choices: [['clear', deferText(() => t('清理音频'))], [null, deferText(() => t('返回'))]], destructive: true })) return
    try {
      await post('jobs/action', { action: 'clear-audio', ...target })
      const current = active.current?.view
      if (current && (current.id === target.chapter || current.book === target.book)) {
        player.pause()
        active.current.pin = null
        await refresh(undefined, undefined, true)
      }
      changeShelf(n => n + 1)
      flashNotice(deferText(() => t('音频已清理')))
    } catch (error) { errors(error) }
  }

  function stopExportPoll() {
    exportRef.current.abort?.abort()
    exportRef.current.abort = null
    if (exportRef.current.timer) { clearTimeout(exportRef.current.timer); exportRef.current.timer = null }
  }

  async function exportBook(book, optionsOrFormat = exportFormat, title = '') {
    if (!book) return
    const opts = typeof optionsOrFormat === 'string' ? { format: optionsOrFormat } : (optionsOrFormat ?? {})
    const chosen = opts.format === 'wav' ? 'wav' : 'mp3'
    const mode = opts.mode === 'single' ? 'single' : 'zip'
    const subtitles = 'none'
    stopExportPoll()
    const id = crypto.randomUUID()
    const abort = new AbortController()
    exportRef.current.id = id
    exportRef.current.abort = abort
    setExportFormat(chosen)
    setExportState({ book, id, format: chosen, mode, state: 'running', done: 0, total: 0, bytes: 0, error: '' })
    const base = String(title || 'novel').trim() || 'novel'
    const ext = mode === 'single' ? chosen : 'zip'
    const anchor = document.createElement('a')
    anchor.href = url('media/book', {
      book,
      format: chosen,
      mode,
      subtitles,
      speakers: '0',
      confirmed: opts.confirmed ?? '1',
      confirmedTier: opts.confirmedTier ?? 'laivox_full',
      ...(opts.chapters ? { chapters: opts.chapters } : {}),
      ...(opts.from ? { from: opts.from } : {}),
      ...(opts.to ? { to: opts.to } : {}),
      export: id,
    })
    anchor.download = (base + '.' + ext).replace(/[\\/:*?"<>|]/g, '_')
    anchor.hidden = true
    document.body.append(anchor)
    anchor.click()
    anchor.remove()
    let attempts = 0
    const tick = async () => {
      if (!life.current || exportRef.current.id !== id || abort.signal.aborted) return
      let progress
      try { progress = await get('media/book/progress', { id }, abort.signal) }
      catch (error) {
        if (!life.current || exportRef.current.id !== id || abort.signal.aborted) return
        // The download request may reach the host slightly after the first poll.
        if (error?.message === 'EXPORT_NOT_FOUND' && attempts++ < 3) {
          exportRef.current.timer = setTimeout(tick, 1000)
          return
        }
        setExportState(current => current?.id === id ? { ...current, state: 'error', error: deferText(() => explain(error)) } : current)
        flashNotice(deferText(() => t("导出进度读取失败：{v1}", { v1: explain(error) })))
        return
      }
      if (!life.current || exportRef.current.id !== id || abort.signal.aborted) return
      const state = progress?.state === 'done' ? 'done' : progress?.state === 'running' ? 'running'
        : progress?.state === 'cancelled' ? 'cancelled' : 'error'
      const error = state === 'error' ? deferText(() => explain({ message: progress?.error ?? 'SERVICE_UNAVAILABLE' })) : ''
      setExportState(current => current?.id === id ? { ...current, ...progress, state, error } : current)
      if (state === 'running') {
        if (exportRef.current.id !== id || abort.signal.aborted) return
        exportRef.current.timer = setTimeout(tick, 1000)
        return
      }
      if (state === 'done') flashNotice(deferText(() => t("导出完成 · {v1}", { v1: formatBytes(progress?.bytes) })))
      else if (state === 'cancelled') flashNotice(deferText(() => t('导出已取消')))
      else flashNotice(deferText(() => t("导出失败：{v1}", { v1: displayText(error) })))
    }
    exportRef.current.timer = setTimeout(tick, 1000)
  }

  async function cancelExport() {
    const current = exportState
    if (!current?.id || current.state !== 'running') return
    try { await post('media/book/cancel', { export: current.id }) }
    catch (error) { flashNotice(deferText(() => explain(error))) }
  }

  async function renameBook(bookId, title) {
    const name = typeof title === 'string' ? title.trim() : ''
    if (!bookId) return false
    if (!name) { flashNotice(deferText(() => t('请输入新的书名'))); return false }
    try {
      await post('library/action', { action: 'rename', book: bookId, title: name })
      changeShelf(n => n + 1)
      if (active.current?.view.book === bookId) await refresh().catch(() => {})
      flashNotice(deferText(() => t('书名已更新')))
      return true
    } catch (error) { errors(error); return false }
  }

  // After books are deleted (from the shelf or the conversation audio list): drop
  // the open chapter, drafts and export state that belonged to them.
  function forgetBooks(bookIds) {
    const gone = new Set(bookIds)
    if (!gone.size) return
    if (gone.has(active.current?.view.book)) {
      active.current = null
      memory.activeId = null
      clearLastChapter()
      setChapter(null); setPage('reader'); setPanel(null)
      setSelection(new Map()); setError(''); setBlocked(null); clearNotice()
      player.update({ id: null, title: '', media: [] }, true)
    }
    for (const [key, value] of [...memory.drafts]) if (gone.has(value?.book)) memory.drafts.delete(key)
    if (gone.has(chapter?.book)) memory.scripts.delete(chapter.id)
    for (const id of gone) memory.roles.delete(id)
    // Only the export of a deleted book stops; another book's export carries on.
    if (exportState && gone.has(exportState.book)) { stopExportPoll(); setExportState(null) }
    changeShelf(n => n + 1)
  }

  async function deleteBook(bookId, meta = {}) {
    if (!bookId) return false
    const title = typeof meta.title === 'string' ? meta.title.trim() : ''
    const chapters = Number(meta.chapters) || 0
    const audioBytes = Number(meta.audioBytes) || 0
    const detail = () => chapters ? t("将删除 {v1} 章", { v1: chapters }) : t('将删除这本书')
    const choice = await decide({
      title: deferText(() => t("删除《{v1}》？", { v1: title || t('这本书') })),
      text: deferText(() => t('{summary}{audio}，以及该书的角色、任务和播放记录。此操作不可恢复。',
        { summary: detail(), audio: audioBytes > 0 ? t('、{v1} 音频', { v1: formatBytes(audioBytes) }) : '' })),
      choices: [['delete', deferText(() => t('删除本书'))], ['keep', deferText(() => t('保留本书'))]],
      destructive: true,
    })
    if (choice !== 'delete' || !life.current) return false
    try {
      const result = await post('library/action', { action: 'delete', book: bookId })
      forgetBooks([bookId])
      const cancelled = Number(result?.cancelled) || 0
      flashNotice(deferText(() => t("已删除《{v1}》", { v1: title || t('这本书') }) + (cancelled ? t("，已中止 {v1} 个任务", { v1: cancelled }) : '')))
      return true
    } catch (error) { errors(error); return false }
  }

  async function compact() {
    try {
      const result = await post('library/compact', {})
      changeShelf(n => n + 1)
      return result
    } catch (error) { errors(error); throw error }
  }

  const modeLabel = { reading: '单人朗读', multi: '多角色演绎' }
  function consumeListen(view = active.current?.view) {
    const intent = pendingListen.current
    if (!intent || view?.id !== intent.chapter) return
    const operation = view.operation
    if (operation && (operation.state === 'cancelled' || (operation.state === 'paused' && operation.error))) {
      pendingListen.current = null
      return
    }
    const parts = view.media ?? []
    const n = parts.findIndex(part => part.end > intent.start)
    if (n < 0 || view.playbackStale || view.playbackJob?.id !== player.getSnapshot().job) return
    const running = operation && ['queued', 'running'].includes(operation.state)
    if (!parts[n].ready && !running) return
    pendingListen.current = null
    player.seek(n, 0)
    player.play()
  }
  async function includeRange(id, startOrPayload, end, { detailed = false } = {}) {
    const payload = startOrPayload && typeof startOrPayload === 'object'
      ? { action: 'include', id, ...startOrPayload }
      : { action: 'include', id, start: startOrPayload, end: end ?? startOrPayload + 1 }
    try {
      const result = await post('jobs/action', payload)
      const included = Boolean(result?.included)
      return detailed ? { included, cancelled: false } : included
    } catch (error) {
      if (error?.message !== 'CONFIRMATION_REQUIRED' || !error?.details?.costPlan) throw error
      const plan = error.details.costPlan
      const ok = await decide({
        title: deferText(() => t('扩大朗读范围')),
        text: deferText(() => t('新增范围可能产生朗读用量，确认后才会合成。')),
        choices: [['start', deferText(() => t('确认并继续'))], [null, deferText(() => t('取消'))]],
      })
      if (ok !== 'start') return detailed ? { included: false, cancelled: true } : false
      const { proof, ...snapshot } = plan
      const result = await post('jobs/action', {
        ...payload,
        operationId: plan.operationId,
        costConfirmation: { snapshot, proof },
      })
      const included = Boolean(result?.included)
      return detailed ? { included, cancelled: false } : included
    }
  }
  async function seekPlayback(start, offset = 0) {
    const view = active.current?.view
    if (!view || !Number.isFinite(start)) return { ok: false }
    const snap = player.getSnapshot()
    const trackMedia = snap.chapter === view.id && Array.isArray(snap.segments) && snap.segments.length ? snap.segments : view.media
    const decision = decidePlaybackSeek({ ...view, media: trackMedia }, start)
    if (decision.type === 'play') {
      clearListen()
      if (snap.chapter !== view.id) {
        player.update(view, true)
      }
      if (!decision.exact) flashNotice(deferText(() => t('已跳至最近可听片段')))
      player.seek(decision.n, offset)
      player.play()
      return { ok: true, n: decision.n, exact: decision.exact }
    }
    if (decision.type === 'wait_active') {
      flashNotice(deferText(() => t('正在合成音频，完成后即可收听')))
      return { ok: false, reason: 'waiting' }
    }
    flashNotice(deferText(() => t('本章尚未生成音频，请先开始朗读或制作')))
    return { ok: false, reason: 'need_confirm', start }
  }
  async function interactLiveBlock(block, operation) {
    const view = active.current?.view
    if (!view || !operation?.id) return
    const action = decideLiveBlockAction(operation, block)
    if (action.type === 'noop') return
    if (action.type === 'audition') {
      const snap = player.getSnapshot()
      if (!auditionReturnRef.current && snap.chapter === view.id && snap.job && snap.job !== operation.id) {
        auditionReturnRef.current = { chapterId: view.id, jobId: snap.job, n: snap.n, offset: snap.offset }
      }
      setAuditionOperationId(operation.id)
      const fresh = await refresh(undefined, operation.id, true).catch(error => { errors(error); return null })
      if (!fresh || !Array.isArray(fresh.media)) return
      const idx = fresh.media.findIndex(part => Number.isFinite(part?.end) && part.end > action.start)
      const target = idx >= 0 && fresh.media[idx]?.ready ? idx : fresh.media.findIndex(part => part?.ready)
      if (target >= 0) {
        player.seek(target, 0)
        player.play()
      }
      return
    }
    if (action.type === 'retry_explicit') {
      await retryFailedPart({ start: action.start }, operation)
      return
    }
    if (action.type === 'prioritize') {
      try {
        if (operation.scope === 'range') {
          const ok = await includeRange(operation.id, action.start, action.end)
          if (!ok) return
        }
        if (operation.state === 'paused' || operation.state === 'queued') {
          await jobAction(operation.id, 'resume', { start: action.start })
        } else {
          const liveParts = Array.isArray(operation.live?.parts) ? operation.live.parts : []
          let n = liveParts.findIndex(part => Array.isArray(part)
            ? (Number.isFinite(part[1]) && part[1] > action.start)
            : (Number.isFinite(part?.end) && part.end > action.start))
          if (n < 0 && view.playbackJob?.id === operation.id) {
            n = (view.media ?? []).findIndex(part => Number.isFinite(part?.end) && part.end > action.start)
          }
          if (n >= 0) await post('jobs/action', { action: 'focus', id: operation.id, n })
          else await post('jobs/action', { action: 'resume', id: operation.id, start: action.start }).catch(() => null)
        }
        flashNotice(deferText(() => t('已优先合成这里，稍候即可收听')))
        wakePoll({ fast: true })
      } catch (error) {
        errors(error)
      }
    }
  }
  async function exitOperationAudition() {
    const ret = auditionReturnRef.current
    auditionReturnRef.current = null
    setAuditionOperationId(null)
    if (!ret?.jobId || active.current?.view?.id !== ret.chapterId) return
    const fresh = await refresh(undefined, ret.jobId, true).catch(error => { errors(error); return null })
    if (fresh && Number.isSafeInteger(ret.n)) {
      player.seek(Math.min(ret.n, Math.max(0, (fresh.media?.length ?? 1) - 1)), ret.offset ?? 0)
    }
  }
  async function retryFailedPart(part, operation) {
    if (!part) return
    if (operation?.id && ['paused', 'partial'].includes(operation.state)) {
      await jobAction(operation.id, 'resume', { start: part.start ?? 0 })
      return
    }
    await listenFrom(part.start ?? 0)
  }
  function currentCharStartOf(snap) {
    const seg = snap?.segments?.[snap?.n]
    if (!Number.isSafeInteger(seg?.start)) return null
    if (Number.isSafeInteger(seg.end) && seg.end > seg.start && seg.seconds > 0 && snap.offset > 0) {
      const frac = Math.max(0, Math.min(1, snap.offset / seg.seconds))
      return seg.start + Math.floor((seg.end - seg.start) * frac)
    }
    return seg.start
  }
  async function pinPlaybackJob(jobId) {
    const view = active.current?.view
    if (!view?.id || !jobId) return null
    const snap = player.getSnapshot()
    const charStart = currentCharStartOf(snap)
    const position = Number.isSafeInteger(charStart) ? { start: charStart } : { n: snap.n, offset: snap.offset }
    try {
      const res = await post('chapter/pin-playback', {
        chapter: view.id,
        jobId,
        expectedPlaybackRev: view.playbackRev,
        position,
      })
      await refresh(undefined, jobId, true)
      return res
    } catch (error) {
      errors(error)
      return null
    }
  }
  async function unpinPlaybackJob(targetJobId = null, { autoplay = false } = {}) {
    const view = active.current?.view
    if (!view?.id) return null
    const snap = player.getSnapshot()
    const wasPlaying = ['playing', 'buffering'].includes(snap?.phase)
    const charStart = currentCharStartOf(snap)
    const position = Number.isSafeInteger(charStart) ? { start: charStart } : { n: snap.n, offset: snap.offset }
    try {
      const res = await post('chapter/pin-playback', {
        chapter: view.id,
        unpin: true,
        ...(targetJobId ? { jobId: targetJobId } : {}),
        expectedPlaybackRev: view.playbackRev,
        position,
      })
      if (active.current) active.current.pinOlder = null
      await refresh(undefined, targetJobId || null, true)
      if (autoplay || wasPlaying) {
        const afterSnap = player?.getSnapshot?.()
        if (afterSnap?.segments?.some(p => p.ready) && !['playing', 'buffering'].includes(afterSnap?.phase)) {
          player.play?.()
        }
      }
      return res
    } catch (error) {
      errors(error)
      return null
    }
  }
  async function switchToReadyVoiceAudio(targetJobId = null, { autoplay = true } = {}) {
    const snap = player?.getSnapshot?.()
    const wasPlaying = ['playing', 'buffering'].includes(snap?.phase)
    if (snap?.pendingSwap) {
      player.applyPendingSwapNow?.()
      if ((autoplay || wasPlaying) && !['playing', 'buffering'].includes(player?.getSnapshot?.()?.phase)) {
        player.play?.()
      }
      return null
    }
    const view = active.current?.view
    const isExplicitlyPinned = Boolean(view?.playback?.pinnedJob || view?.playback?.pinnedAt || view?.playback?.pinMode === 'explicit')
    const resolvedId = targetJobId || view?.newerComplete?.id || null
    if (isExplicitlyPinned) return unpinPlaybackJob(resolvedId, { autoplay: autoplay || wasPlaying })
    await refresh(undefined, resolvedId, true)
    if (autoplay || wasPlaying) {
      const afterSnap = player?.getSnapshot?.()
      if (afterSnap?.segments?.some(p => p.ready) && !['playing', 'buffering'].includes(afterSnap?.phase)) {
        player.play?.()
      }
    }
    return null
  }
  async function candidateAction(action, extra = {}) {
    const view = active.current?.view
    if (!view?.id || !action) return null
    try {
      const res = await post('editorial/candidate-action', {
        chapter: view.id,
        action,
        expectedRev: view.rev,
        ...(extra.versionId ? { versionId: extra.versionId } : {}),
        ...(extra.forceOverwriteEdits === true ? { forceOverwriteEdits: true } : {}),
        ...(extra.missingRoleAction ? { missingRoleAction: extra.missingRoleAction } : {}),
      })
      if (res?.ok && (action === 'adopt' || action === 'restore-previous')) {
        editScript(null)
        await refresh()
      } else if ((res?.ok || res?.deleted) && action === 'discard') {
        await refresh()
      }
      return res
    } catch (error) {
      if (error?.message === 'CANDIDATE_BASE_MODIFIED') {
        return { ok: false, baseModified: true, candidateVersionId: error?.details?.candidateVersionId ?? extra.versionId ?? null }
      }
      errors(error)
      return null
    }
  }
  async function listenFrom(start, offset = 0) {
    const view = active.current?.view
    if (!view || !Number.isFinite(start)) return
    const order = ++listenOrder.current
    const runningMode = view.operation && ['queued', 'running', 'paused'].includes(view.operation.state) ? view.operation.mode : null
    const decision = decideListen({ chapter: view, playerJob: player.getSnapshot().job, start, offset, mode: runningMode || options.mode })
    await followListen(decision, view.id, start, offset, order)
  }
  function followListen(decision, chapterId, start, offset, order = listenOrder.current) {
    return runFollowListen({
      isStale: (ord, cid) => !life.current || ord !== listenOrder.current || active.current?.view?.id !== cid,
      getView: () => active.current?.view,
      getPlayerJob: () => player.getSnapshot().job,
      getMode: () => options.mode,
      seekAndPlay: (n, off) => { player.seek(n, off); player.play() },
      swapAndPlay: (n, off) => {
        const view = active.current?.view
        if (view) player.update(view, true)
        player.seek(n, off)
        player.play()
      },
      setPending: (chap, pos) => { pendingListen.current = { chapter: chap, start: pos } },
      clearPending: () => { pendingListen.current = null },
      consumeListen,
      generate: focusStart => generate('generate', false, '', { focusStart, listen: true }),
      refresh: (jobId, adopt) => refresh(undefined, jobId, adopt),
      includeRange,
      resumeJob: (id, begin) => jobAction(id, 'resume', { start: begin }),
      focusJob: (id, n) => post('jobs/action', { action: 'focus', id, n }),
      flashMismatch: mode => flashNotice(deferText(() => t('当前任务是{mode}，先等它结束或停止后，再按现在的模式从这里听', { mode: t(modeLabel[mode] ?? '另一种模式') }))),
      flashBusy: () => flashNotice(deferText(() => t('正在处理上一个操作'))),
      flashPending: () => flashNotice(deferText(() => t('上一次制作还在确认，请稍候'))),
      flashFocused: () => flashNotice(deferText(() => t('已优先合成这里，稍候即可收听'))),
      onError: errors,
    }, decision, chapterId, start, offset, order)
  }
  function clearListen() {
    listenOrder.current++
    pendingListen.current = null
  }
  useEffect(() => consumeListen(chapter), [chapter])
  useEffect(() => {
    if (!settingsLoaded || confirmedTermsVersion !== CURRENT_TERMS_VERSION) return
    if (!keyInfo?.configured || !keyInfo?.keyFingerprint) return
    const target = keyInfo.keyFingerprint + ':' + CURRENT_TERMS_VERSION
    if (memory.settings?.values?.termsSyncedFor === target || termsSyncRef.current === target) return
    termsSyncRef.current = target
    post('laivox/terms-consent', { termsVersion: CURRENT_TERMS_VERSION })
      .then(result => {
        if (life.current && result?.ok) return saveSetting({ termsSyncedFor: target })
      })
      .catch(() => {
        if (termsSyncRef.current === target) termsSyncRef.current = ''
      })
  }, [settingsLoaded, confirmedTermsVersion, keyInfo?.configured, keyInfo?.keyFingerprint, memory.settings?.values?.termsSyncedFor])
  useEffect(() => player.subscribe(() => {
    const snap = player.getSnapshot()
    const part = snap.segments[snap.n]
    const operation = active.current?.view?.operation
    if (snap.phase !== 'buffering' || !part || part.ready || operation?.state !== 'running' || operation.id !== snap.job) return
    if (operation.mode && options.mode && operation.mode !== options.mode) return
    const key = operation.id + ':' + snap.n
    if (steered.current.has(key)) return
    steered.current.add(key)
    const task = operation.scope === 'range'
      ? includeRange(operation.id, part.start, part.end).then(included => included ? post('jobs/action', { action: 'focus', id: operation.id, n: snap.n }) : null)
      : post('jobs/action', { action: 'focus', id: operation.id, n: snap.n })
    task.catch(err => {
      if (err?.message !== 'CONFIRMATION_REQUIRED' && err?.message !== 'MODEL_PLAN_STALE') {
        steered.current.delete(key)
      }
    })
  }), [player, options.mode])

  // partsDigest 单飞补拉：当当前播放音轨存在缺失 text 的段（含增长任务新增段或重排）时补拉一次详情。
  useEffect(() => {
    const jobId = chapter?.playbackJob?.id
    const media = chapter?.media
    if (!chapter?.id || !jobId || !Array.isArray(media) || !media.length) return
    const hasMissing = media.some(part => part?.text === undefined)
    if (!hasMissing) return
    const digest = mediaPartsDigest(media)
    const entry = memory.jobPartTexts?.get?.(jobId)
    if (entry && entry.lastPartsDigest === digest) return
    if (entry && Date.now() < (entry.retryAfter ?? 0)) return
    const inflightKey = `${chapter.id}:${jobId}:${digest}`
    if (detailFetchInFlightRef.current.has(inflightKey)) return
    detailFetchInFlightRef.current.add(inflightKey)
    const abort = new AbortController()
    get('chapter', { id: chapter.id, job: jobId }, abort.signal)
      .then(fresh => {
        if (abort.signal.aborted || !life.current) return
        if (fresh?.media) {
          rememberJobPartTexts(memory, jobId, fresh.media, { partsDigest: digest })
          if (active.current?.view?.id === chapter.id && active.current?.view?.playbackJob?.id === jobId) {
            const hydrated = hydrateMediaFromCache(memory, jobId, active.current.view.media)
            const nextView = { ...active.current.view, media: hydrated, ...(Array.isArray(fresh.playbackRoles) ? { playbackRoles: fresh.playbackRoles } : {}) }
            active.current.view = nextView
            setChapter(nextView)
            player.update(nextView, false)
          }
        }
      })
      .catch(() => {
        if (!memory.jobPartTexts) memory.jobPartTexts = new Map()
        const cur = memory.jobPartTexts.get(jobId) ?? { byK: new Map(), byInstance: new Map(), lastPartsDigest: '', retryAfter: 0 }
        cur.lastPartsDigest = digest
        cur.retryAfter = Date.now() + 15_000
        memory.jobPartTexts.set(jobId, cur)
      })
      .finally(() => {
        detailFetchInFlightRef.current.delete(inflightKey)
      })
    return () => abort.abort()
  }, [chapter?.id, chapter?.playbackJob?.id, chapter?.media])

  // 当章节 voiceDirty 或尚未确认的 playbackStale 且尚无 audioDiff 缓存时，异步补拉一次 audio-plan 获取精确受影响句数
  useEffect(() => {
    if (!settingsLoaded || !chapter?.id || (!chapter.voiceDirty && !(chapter.playbackStale && !chapter.accepted)) || chapter.audioDiff || ['queued', 'running'].includes(chapter.operation?.state)) return
    const key = [
      chapter.id,
      chapter.rev,
      chapter.rolesRev,
      memory.settings?.revision ?? 0,
      chapter.playbackJob?.id ?? '',
      chapter.operation?.state ?? '',
      options.engine,
      options.mode,
    ].join('|')
    if (audioPlanFetchedRef.current === key) return
    audioPlanFetchedRef.current = key
    const abort = new AbortController()
    get('chapter/audio-plan', { id: chapter.id, engine: options.engine, mode: options.mode }, abort.signal)
      .then(plan => {
        if (abort.signal.aborted || !life.current || !plan?.audioDiff) return
        const aligned = plan.audioDiff.matchesPlayable === true && !plan.audioDiff.missingCount
        const patch = {
          audioDiff: plan.audioDiff,
          ...(aligned ? { playbackStale: false, voiceDirty: false, staleReason: null } : {}),
        }
        if (active.current?.view?.id === chapter.id) {
          active.current.view = { ...active.current.view, ...patch }
          active.current.signature = signatureOf(active.current.view)
        }
        setChapter(prev => (prev && prev.id === chapter.id ? { ...prev, ...patch } : prev))
      })
      .catch(() => {})
    return () => abort.abort()
  }, [settingsLoaded, chapter?.id, chapter?.rev, chapter?.rolesRev, chapter?.voiceDirty, chapter?.playbackStale, chapter?.accepted, chapter?.audioDiff, chapter?.playbackJob?.id, chapter?.operation?.state, memory.settings?.revision, options.engine, options.mode])

  return {
    chapter, book, appendBook, creating: Boolean(creation) || !chapter, creationSaved: Boolean(creation?.savedChapter),
    creationPending: memory.operations.has('save:new'), newDraft, editNewDraft,
    draft, scriptDraft, roleDraft, dirty, busy, booting, page, setPage, panel, setPanel,
    options, reviseOptions, engines, reloadEngines, adoptSettings, models, reloadModels, keyInfo, updateLaivoxCapabilities, syncLaivoxCapabilities, packLink, packRequest: requestHandoff, packIdentity, preparePackLink, notePackOpened, keySavedAt, resumedAfterKey, reloadKey, settings: memory.settings, settingsLoaded, confirmedTermsVersion, confirmTerms, saveSetting, chooseOptions, switchPlaybackMode, favoriteVoices, toggleFavoriteVoice,
    error: typeof error === 'string' || isDeferredText(error) ? displayText(error) : explain(error), errorCode: error?.message,
    notice: liveNotice, setNotice, clearNotice, flashNotice, openUsageDayAction, errors, clearError: () => { setError(''); setBlocked(null) }, blocked, decide, dialog, answer, memory, selection, setSelection, shelfVersion,
    selectRows, invertRows, clearSelection, selectBook,
    importEntry, showImport, jobCounts, actions, jobAction, includeRange, wakePoll, pendingStart, sessionActiveJobId, queueScope, setQueueScope,
    getStudioView: id => getViewContext(memory.studioViewByChapter, id),
    saveStudioView: (id, patch) => setViewContext(memory.studioViewByChapter, id, patch),
    getStageView: id => getViewContext(memory.stageViewByChapter, id),
    saveStageView: (id, patch) => setViewContext(memory.stageViewByChapter, id, patch),
    navigate, jumpAnchor, chapterNotes, reloadNotes, reviewMarks, reloadReviewMarks, toggleReviewMark, cancelCreation, confirmLeaveWorkbench, refresh, listenOlder, reloadChapter, save, generate, candidateAction, listenFrom, seekPlayback, interactLiveBlock, auditionOperationId, exitOperationAudition, retryFailedPart, pinPlaybackJob, unpinPlaybackJob, switchToReadyVoiceAudio, clearListen, editDraft, editScript, restoreScript, editRole, saveRoleVoice, saveRolesBatch, savingRoleIds, stagedVoices, stageRoleVoice, cancelStagedVoice, flushStagedVoices, refreshLaivoxVoices, refreshingVoices, voiceImpactPrompt, dismissVoiceImpact, applyCachedPlan, acceptChapterAudio, generateStaleBatch, migrateLegacyVoicesAndSwitchEngine, saveBookPreferences, saveRoleProfile, upgradeVoiceRule, discardRoles, chooseRoleConflict, clearAudio,
    renameBook, deleteBook, forgetBooks, exportState, exportFormat, setExportFormat, exportBook, cancelExport, compact,
    player,
    currentChapter: () => active.current?.view ?? null,
    refreshShelf: () => changeShelf(n => n + 1),
  }
}
