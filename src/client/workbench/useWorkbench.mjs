import { deferText, displayText, isDeferredText, translate as t } from '../i18n/locale.mjs'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { explain, fetchCastReview, formatBytes, get, post, submitCastReview, submitCastReviewAndStart, url } from '../api.mjs'
import { nextPollDelay } from './polling.mjs'
import { EXTRACT_SCRIPT, rebaseScriptDraft } from '../../domain/script-lines.mjs'
import { chapterBase, clearLastChapter, dropRoleVoice, getViewContext, hydrateMediaFromCache, lastChapterKey, liftDraftBase, loadStagedVoices, markStagedVoiceState, mediaPartsDigest, mergeProgress, mergeRoles, rememberJobPartTexts, removeStagedVoice, resolveRoleConflict, roleDraftUpdate, saveStagedVoices, setViewContext, upsertStagedVoice } from './state.mjs'
import { decideListen, decideLiveBlockAction, decidePlaybackSeek, runFollowListen } from '../player/listenPlan.mjs'
import { hasPendingNewVersionTarget } from '../player/continuePlan.mjs'
import { createListenIntentTracker, evaluateListenIntent } from '../player/listenIntent.mjs'
import { createOpGenTracker, isStaleOp, matchesExpectedJob } from './opGuard.mjs'
import { createResourceMutex, hasDraftChanged, runBackgroundSave } from './backgroundSave.mjs'
import { bufferGateReady, decideTrack, readListenPolicies, resolveTrackAnchor, writeListenPolicy } from './trackArbiter.mjs'
import { extractOpLiveParts } from './versionStatus.mjs'
import { resolveChapterEffectiveEngines } from '../../domain/role-voice-resolve.mjs'
import {
  beginContinuationAttempt,
  clearContinuationUnknown,
  createContinuation,
  filterValidRoleDraftChoices,
  isReplacementAudioChoice,
  isTerminalContinuation,
  isUnknownSubmitError,
  markContinuationUnknown,
  markReadingCommitted,
  normalizeContinuationForChapter,
  ownsContinuationAttempt,
  toCastConfirmPayload,
  toReplacementPreparePayload,
  toReplacementStartPayload,
  transition as transitionContinuation,
  wantsAutoListen,
} from './productionContinuation.mjs'
import { invalidateMarks } from '../player/useMarks.mjs'
import { KEEP_PREVIOUS_AUDIO } from '../../domain/production.mjs'
import { CURRENT_TERMS_VERSION } from '../../domain/workflow.mjs'

export function matchesCandidateVersion(entry, summary) {
  if (!entry || !summary || !summary.versionId) return false
  if (entry.candidateVersionId && entry.candidateVersionId === summary.versionId) return true
  if (summary.jobId && (entry.castJobId === summary.jobId || entry.castOpId === summary.jobId)) return true
  return false
}

export function buildCastDraftKey(bookId, chapterId, { candidateVersionId = null, engine = null } = {}) {
  const candId = typeof candidateVersionId === 'string' && candidateVersionId.trim() ? candidateVersionId.trim() : ''
  if (candId) {
    const eng = typeof engine === 'string' && engine.trim() ? engine.trim() : 'default'
    return `lv:cast-cand-draft:v1:${String(bookId || '')}:${String(chapterId || '')}:${candId}:${eng}`
  }
  return `lv:cast-draft:v1:${String(bookId || '')}:${String(chapterId || '')}`
}

function buildCastDraftIndexKey(bookId, chapterId, candidateVersionId) {
  return `lv:cast-cand-draft-idx:v1:${String(bookId || '')}:${String(chapterId || '')}:${String(candidateVersionId || '')}`
}

export function clearCandidateDraftChoicesFromStorage(storage, bookId, chapterId, candidateVersionId) {
  if (!storage || !bookId || !chapterId || !candidateVersionId) return 0
  const prefix = `lv:cast-cand-draft:v1:${String(bookId)}:${String(chapterId)}:${String(candidateVersionId)}:`
  const idxKey = buildCastDraftIndexKey(bookId, chapterId, candidateVersionId)
  const toDelete = new Set()
  try {
    const rawIdx = storage.getItem?.(idxKey)
    const indexedEngines = rawIdx ? JSON.parse(rawIdx) : []
    if (Array.isArray(indexedEngines)) {
      for (const eng of indexedEngines) {
        if (typeof eng === 'string' && eng) toDelete.add(prefix + eng)
      }
    }
  } catch {}
  try {
    const len = Number(storage.length) || 0
    for (let i = 0; i < len; i += 1) {
      const k = storage.key?.(i)
      if (typeof k === 'string' && k.startsWith(prefix)) toDelete.add(k)
    }
  } catch {}
  let deleted = 0
  try {
    for (const k of toDelete) {
      storage.removeItem?.(k)
      deleted += 1
    }
    storage.removeItem?.(idxKey)
  } catch {}
  return deleted
}

export function resolveCandidateAdoptContext({
  activeCont = null,
  priorEntry = null,
  summary = null,
  view = null,
  fallbackEngine = 'edge',
  explicitEngine = null,
  loadDrafts = null,
} = {}) {
  const matchedCont = matchesCandidateVersion(activeCont, summary) ? activeCont : null
  const matchedPrior = matchesCandidateVersion(priorEntry, summary) ? priorEntry : null
  const effectiveEngine = explicitEngine
    || matchedCont?.engine
    || matchedPrior?.engine
    || summary?.engine
    || view?.playbackJob?.engine
    || view?.bookDefaultEngine
    || fallbackEngine
    || 'edge'
  const candId = summary?.versionId ?? null
  const useContDrafts = Boolean(
    matchedCont
    && (!explicitEngine || matchedCont.engine === effectiveEngine)
    && Array.isArray(matchedCont.roleDraftChoices)
    && matchedCont.roleDraftChoices.length,
  )
  const usePriorDrafts = Boolean(
    !useContDrafts
    && matchedPrior
    && (!explicitEngine || matchedPrior.engine === effectiveEngine)
    && Array.isArray(matchedPrior.roleDraftChoices)
    && matchedPrior.roleDraftChoices.length,
  )
  const rawDrafts = useContDrafts
    ? matchedCont.roleDraftChoices
    : (usePriorDrafts
        ? matchedPrior.roleDraftChoices
        : (typeof loadDrafts === 'function' ? loadDrafts({ candidateVersionId: candId, engine: effectiveEngine }) : []))
  return { matchedCont, matchedPrior, effectiveEngine, rawDrafts }
}
import { estimateAiCalls } from '../../domain/ai.mjs'
import { BUILTIN_MANIFESTS, isCustomEngineId } from '../../domain/engine-caps.mjs'
import { createSettingsQueue } from './settingsQueue.mjs'
import { openUsageDay } from './laivox.mjs'
import { clearBookDrafts, clearBookRoleDrafts, clearDraft, draftGeneration, draftKey, draftWindowId, loadDraft, saveDraft } from './draftSession.mjs'
import { defaultEditorialProviderFor, hasKnownAiQuotaBlock, hasKnownSynthQuotaBlock } from './laivoxCapabilities.mjs'
import { diffNewPausedJobs, pauseActionSpec, pauseNoticeFor, pauseNoticeKey, scanPausedJobs } from './pauseNotice.mjs'
import { ensurePackLink, notePackOpened, clearPackReturn, takePackReturn, usePackLink } from './packLink.mjs'
import { hasManualScriptEdits } from './recastPolicy.mjs'

// Only the engine and mode a stopped job really had; a missing value keeps the default.
export function jobEngine(job) {
  return {
    ...((job?.engine === 'edge' || job?.engine === 'laivox' || isCustomEngineId(job?.engine)) ? { engine: job.engine } : {}),
    ...(['reading', 'multi'].includes(job?.mode) ? { mode: job.mode } : {}),
  }
}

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
  view?.operation?.pauseReason, view?.operation?.yieldWait ? 1 : 0,
  view?.operation?.waitingOnAi?.id ?? '', view?.operation?.waitingOnAi?.stage ?? '',
  view?.operation?.waitingOnAi?.waitingJobId ?? '', view?.operation?.waitingOnAi?.runToken ?? '',
  view?.operation?.laivoxPause?.kind, view?.operation?.laivoxPause?.until, view?.operation?.autoResume?.at, view?.operation?.live?.removed?.length,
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
  view?.hasCompleteBaseline === true ? '1' : view?.hasCompleteBaseline === false ? '0' : 'u',
  view?.baselineJobId ?? '',
  view?.audioClearedAt ?? 0,
  view?.staleReason ?? '',
  view?.voiceDirty ? 1 : 0,
  view?.accepted ? 1 : 0,
  view?.acceptedPlanSig ?? '',
  view?.audioDiff?.planSig ?? '',
  view?.audioDiff?.hasCompleteBaseline === true ? '1' : view?.audioDiff?.hasCompleteBaseline === false ? '0' : 'u',
  view?.audioDiff?.baselineJobId ?? '',
  view?.audioDiff?.missingCount ?? '',
  view?.audioDiff?.canInstantSwitch ? 1 : 0,
  view?.editorialCandidateSummary?.versionId ?? '',
  Array.isArray(view?.editorialCandidate?.diffs) ? view.editorialCandidate.diffs.length : -1,
  view?.hasPreviousEditorial ? 1 : 0,
  view?.playback?.pinnedJob ?? '',
  view?.playback?.pinnedAt ?? 0,
  view?.playback?.pinMode ?? '',
  view?.newerComplete?.id ?? '',
  view?.alternateComplete?.id ?? '',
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
  const [cancellingWaitKey, setCancellingWaitKey] = useState(null)
  const cancellingWaitRef = useRef(null)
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
    const targetKind = entry.targetKind === 'reading' ? 'reading' : 'role'
    let added = null
    updateStagedVoices(prev => {
      const next = upsertStagedVoice(prev, { ...entry, targetKind })
      added = next.find(item => (item.targetKind === 'reading' ? 'reading' : 'role') === targetKind && item.bookId === entry.bookId && item.roleId === entry.roleId) ?? null
      return next
    })
    return added
  }, [updateStagedVoices])
  const clearVoiceStagedLocksForBook = useCallback(bookId => {
    if (!bookId) return
    let cleared = false
    for (const [cid, cont] of [...continuationsRef.current.entries()]) {
      if (cont?.bookId === bookId && cont?.phase === 'blocked' && cont?.blockedReason === 'voice_staged') {
        continuationsRef.current.set(cid, transitionContinuation(cont, 'draft', { blockedReason: null, lastError: null }))
        cleared = true
      }
    }
    if (cleared) bumpContinuationRev(n => n + 1)
  }, [])
  const cancelStagedVoice = useCallback((bookId, roleId, targetKind = 'role') => {
    const normKind = targetKind === 'reading' ? 'reading' : 'role'
    let remainingForBook = 0
    updateStagedVoices(prev => {
      const next = roleId == null
        ? prev.filter(item => !(item.bookId === bookId && (targetKind == null || (item.targetKind === 'reading' ? 'reading' : 'role') === normKind)))
        : removeStagedVoice(prev, bookId, roleId, null, normKind)
      remainingForBook = next.filter(item => item.bookId === bookId).length
      return next
    })
    if (remainingForBook === 0) {
      clearVoiceStagedLocksForBook(bookId)
      if (active.current?.view?.book === bookId) {
        void refresh(undefined, undefined, false).catch(() => {})
      }
    }
  }, [updateStagedVoices, clearVoiceStagedLocksForBook])
  const flushStagedVoices = useCallback(async ({ allowPaused = false, forceConflict = false, targetBookId = null, targetKind: filterKind = null, interactive = false } = {}) => {
    const entries = stagedVoicesRef.current
    if (!entries.length) return { ok: true, applied: 0 }
    const byGroup = new Map()
    for (const item of entries) {
      if (targetBookId && item.bookId !== targetBookId) continue
      const kind = item.targetKind === 'reading' ? 'reading' : 'role'
      if (filterKind && kind !== filterKind) continue
      const groupKey = `${item.bookId}:${kind}`
      if (!byGroup.has(groupKey)) byGroup.set(groupKey, { bookId: item.bookId, targetKind: kind, list: [] })
      byGroup.get(groupKey).list.push(item)
    }
    let totalApplied = 0
    for (const [flushKey, group] of byGroup) {
      const { bookId, targetKind, list } = group
      if (!interactive && !allowPaused && !forceConflict && list.some(item => item.conflict || item.needsUserAction || item.needsPausedConfirm || item.blockedReason === 'offline')) continue
      if (stagedFlushInFlightRef.current.has(flushKey)) continue
      stagedFlushInFlightRef.current.add(flushKey)
      try {
        await saveMutexRef.current.runExclusive([`book:${bookId}`], async () => {
        const maxSeq = Math.max(...list.map(item => item.seq ?? 0))
        const batchOpKey = list
          .slice()
          .sort((a, b) => a.roleId.localeCompare(b.roleId))
          .map(item => item.entryId || String(item.seq ?? 0))
          .join(',')
        const baseRolesRev = list.find(item => Number.isSafeInteger(item.baseRolesRev))?.baseRolesRev
        const effectivePolicy = allowPaused === true ? true : 'safe-synth'
        const runSave = async (rev, pausedPolicy = effectivePolicy, blockDetails = null) => {
          const confirmArgs = pausedConfirmArgs(blockDetails)
          const policyTag = pausedPolicy === true ? 't' : pausedPolicy === 'safe-synth' ? 's' : pausedPolicy === 'clean' ? 'c' : 'n'
          if (targetKind === 'reading') {
            const latest = list[list.length - 1]
            return post('book/reading-voice/save', {
              book: bookId,
              ...(active.current?.view?.book === bookId && active.current?.view?.id ? { chapter: active.current.view.id } : {}),
              ...(Number.isSafeInteger(rev) ? { baseRolesRev: rev } : {}),
              voices: latest.voicePatch,
              seq: maxSeq,
              allowCancelPaused: pausedPolicy,
              ...confirmArgs,
              operationId: `staged-reading:${bookId}:${batchOpKey}:${policyTag}:${forceConflict ? 'f' : 's'}`,
            })
          }
          return post('role/save-book', {
            book: bookId,
            ...(Number.isSafeInteger(rev) ? { baseRolesRev: rev } : {}),
            roles: list.map(item => ({ id: item.roleId, voices: item.voicePatch })),
            seq: maxSeq,
            allowCancelPaused: pausedPolicy,
            ...confirmArgs,
            operationId: `staged:${bookId}:${batchOpKey}:${policyTag}:${forceConflict ? 'f' : 's'}`,
          })
        }
        let res = null
        try {
          res = await runSave(baseRolesRev, effectivePolicy)
        } catch (error) {
          if (error?.message === 'VERSION_CONFLICT' && Number.isSafeInteger(error?.details?.rolesRev)) {
            const latestRoles = Array.isArray(error?.details?.roles) ? error.details.roles : null
            const latestReading = error?.details?.readingVoices && typeof error.details.readingVoices === 'object' ? error.details.readingVoices : null
            const sameRoleMutated = targetKind === 'reading'
              ? (!forceConflict && latestReading !== null && list.some(item => (
                  Boolean(item.baseVoiceSnapshot) && JSON.stringify(latestReading ?? {}) !== JSON.stringify(item.baseVoiceSnapshot ?? {})
                )))
              : (!forceConflict && latestRoles && list.some(item => {
                  if (!item.baseVoiceSnapshot) return false
                  const live = latestRoles.find(r => r.id === item.roleId)
                  if (!live) return false
                  return JSON.stringify(live.voices ?? {}) !== JSON.stringify(item.baseVoiceSnapshot ?? {})
                }))
            if (sameRoleMutated) {
              updateStagedVoices(prev => markStagedVoiceState(prev, bookId, { conflict: true, blockedReason: 'conflict', needsUserAction: true }, targetKind))
              return
            }
            res = await runSave(error.details.rolesRev, effectivePolicy)
          } else if (error?.message === 'TASKS_BLOCK_SAVE') {
            if (isSafeSynthPausedBlock(error?.details) && effectivePolicy !== 'safe-synth') {
              res = await runSave(baseRolesRev, 'safe-synth', error?.details)
            } else if (isCleanPausedBlock(error?.details) && !allowPaused) {
              res = await runSave(baseRolesRev, 'clean', error?.details)
              if (res && life.current) flashNotice(deferText(() => t('已取消暂停中的任务并应用预选音色')))
            } else if (interactive) {
              const decision = await stopBlockingTasks(error?.details, { allowBook: true })
              if (!decision) return
              res = await runSave(baseRolesRev, decision.allowCancelPaused ? true : 'safe-synth', error?.details)
            } else {
              const dangerous = isDangerousPausedBlock(error?.details)
              const reason = error?.details?.hasUncertain ? 'uncertain' : (dangerous ? 'dangerous' : 'active')
              updateStagedVoices(prev => markStagedVoiceState(prev, bookId, {
                needsPausedConfirm: dangerous,
                blockedReason: reason,
                needsUserAction: dangerous,
              }, targetKind))
              return
            }
          } else if (unknown(error)) {
            updateStagedVoices(prev => markStagedVoiceState(prev, bookId, {
              blockedReason: 'offline',
              needsUserAction: true,
            }, targetKind))
            if (interactive && life.current) flashNotice(deferText(() => t('网络异常或服务暂不可达，请稍后重试')))
            return
          } else {
            throw error
          }
        }
        if (res && (res.roles || res.ok || res.readingVoices !== undefined || res.rolesRev !== undefined)) {
          totalApplied += list.length
          let remainingForBook = 0
          updateStagedVoices(prev => {
            let next = prev
            for (const item of list) next = removeStagedVoice(next, item.bookId, item.roleId, item.entryId || item.seq, targetKind)
            remainingForBook = next.filter(item => item.bookId === bookId).length
            return next
          })
          const autoCnt = Number(res.autoCancelledPausedCount) || 0
          if (autoCnt > 0 && life.current) {
            flashNotice(deferText(() => t('已清理 {count} 个已暂停的旧制作任务并保存，已合成音频已保留', { count: autoCnt })))
          }
          if (remainingForBook === 0) clearVoiceStagedLocksForBook(bookId)
          if (active.current?.view?.book === bookId) {
            void refresh(undefined, undefined, false).catch(() => {})
          }
        }
        })
      } catch {
        // Keep staged entries so the user can retry or discard explicitly
      } finally {
        stagedFlushInFlightRef.current.delete(flushKey)
      }
    }
    return { ok: true, applied: totalApplied }
  }, [updateStagedVoices, clearVoiceStagedLocksForBook])
  const retryStagedVoice = useCallback((bookId, { targetKind = null, forceConflict = false } = {}) => {
    return flushStagedVoices({ targetBookId: bookId, targetKind, forceConflict, interactive: true })
  }, [flushStagedVoices])
  const discardStagedVoice = useCallback((bookId, roleId = null, targetKind = null) => {
    cancelStagedVoice(bookId, roleId, targetKind)
  }, [cancelStagedVoice])
  useEffect(() => {
    if (!stagedVoices.length) return undefined
    void flushStagedVoices()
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
  const audioPlanReqSeqRef = useRef(0)
  const voiceImpactRef = useRef(null)
  voiceImpactRef.current = voiceImpactPrompt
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
  const handledCastCompleteRef = useRef(new Set())
  const pendingRecastRef = useRef(new Map())
  const autoAdoptInFlightRef = useRef(new Set())
  const saveMutexRef = useRef(createResourceMutex())
  const bgSaveInFlightRef = useRef(new Set())
  const bgRetryAfterRef = useRef(new Map())
  const activeBooksRef = useRef(null)
  const activeChaptersRef = useRef(null)
  const activeMatchedChaptersRef = useRef(null)
  const activeChaptersTruncatedRef = useRef(false)
  const pendingAttentionRef = useRef(new Map())
  const [pendingAttention, setPendingAttention] = useState([])
  const setPendingAttentionEntry = useCallback((key, entry) => {
    if (!key) return
    if (entry) {
      pendingAttentionRef.current.set(key, { key, ...entry })
    } else {
      pendingAttentionRef.current.delete(key)
    }
    if (life.current) setPendingAttention([...pendingAttentionRef.current.values()])
  }, [])
  const dismissPendingAttention = useCallback(key => setPendingAttentionEntry(key, null), [setPendingAttentionEntry])
  const pendingSaveRef = useRef(new Map())
  const autoSaveInFlightRef = useRef(new Set())
  const pendingRoleBooksRef = useRef(new Map())
  const autoRoleSaveInFlightRef = useRef(new Set())
  const [pendingSaveIds, setPendingSaveIds] = useState(() => new Set())
  const [pendingSaveInfo, setPendingSaveInfo] = useState(() => new Map())
  const [pendingRoleBooks, setPendingRoleBooks] = useState(() => new Map())
  const currentCountsSig = () => countsRef.current
    ? `${countsRef.current.running ?? 0}:${countsRef.current.queued ?? 0}:${countsRef.current.paused ?? 0}`
    : ''
  const markPendingRoleBook = useCallback((bookId, state) => {
    if (!bookId) return
    const prev = pendingRoleBooksRef.current.get(bookId) ?? null
    if (state) {
      const curView = active.current?.view
      const nextEntry = {
        blockedCountsSig: typeof state === 'object' && typeof state.blockedCountsSig === 'string' ? state.blockedCountsSig : '',
        chapterId: (typeof state === 'object' && state.chapterId) || prev?.chapterId || (curView?.book === bookId ? curView?.id : '') || '',
        bookTitle: (typeof state === 'object' && state.bookTitle) || prev?.bookTitle || (curView?.book === bookId ? curView?.bookTitle : '') || '',
      }
      const changed = !prev || prev.blockedCountsSig !== nextEntry.blockedCountsSig || prev.chapterId !== nextEntry.chapterId || prev.bookTitle !== nextEntry.bookTitle
      pendingRoleBooksRef.current.set(bookId, nextEntry)
      if (changed && life.current) setPendingRoleBooks(new Map(pendingRoleBooksRef.current))
    } else if (prev) {
      pendingRoleBooksRef.current.delete(bookId)
      if (life.current) setPendingRoleBooks(new Map(pendingRoleBooksRef.current))
    }
  }, [])
  const markPendingSave = useCallback((chapterId, state) => {
    if (!chapterId) return
    const prev = pendingSaveRef.current.get(chapterId) ?? null
    if (state) {
      const curView = active.current?.view
      const nextEntry = typeof state === 'object'
        ? {
            dropScript: Boolean(state.dropScript),
            book: state.book ?? prev?.book ?? (curView?.id === chapterId ? curView?.book : null) ?? null,
            title: state.title ?? prev?.title ?? (curView?.id === chapterId ? curView?.title : '') ?? '',
            blockedCountsSig: typeof state.blockedCountsSig === 'string' ? state.blockedCountsSig : (prev?.blockedCountsSig ?? ''),
          }
        : {
            dropScript: false,
            book: prev?.book ?? (curView?.id === chapterId ? curView?.book : null) ?? null,
            title: prev?.title ?? (curView?.id === chapterId ? curView?.title : '') ?? '',
            blockedCountsSig: prev?.blockedCountsSig ?? '',
          }
      const changed = !prev
        || prev.dropScript !== nextEntry.dropScript
        || prev.book !== nextEntry.book
        || prev.title !== nextEntry.title
        || prev.blockedCountsSig !== nextEntry.blockedCountsSig
      pendingSaveRef.current.set(chapterId, nextEntry)
      if (changed && life.current) {
        setPendingSaveIds(new Set(pendingSaveRef.current.keys()))
        setPendingSaveInfo(new Map(pendingSaveRef.current))
      }
    } else if (prev) {
      pendingSaveRef.current.delete(chapterId)
      if (life.current) {
        setPendingSaveIds(new Set(pendingSaveRef.current.keys()))
        setPendingSaveInfo(new Map(pendingSaveRef.current))
      }
    }
  }, [])
  const clearPendingSave = useCallback(chapterId => {
    markPendingSave(chapterId, false)
    if (chapterId) dismissPendingAttention(`chapter:${chapterId}`)
  }, [markPendingSave, dismissPendingAttention])
  const isScriptStaleFor = (script, target) => Boolean(
    script?.base && target && (script.base.rev !== target.rev || (script.base.editorialResultJob ?? null) !== (target.editorialResultJob ?? null)),
  )
  const hasBodyEdit = bodyDraft => Boolean(bodyDraft && (bodyDraft.title !== undefined || bodyDraft.text !== undefined))
  const hasSavableChapterDraft = target => {
    if (!target?.id) return false
    const bodyDraft = memory.drafts.get(target.id)
    const script = memory.scripts.get(target.id)
    return hasBodyEdit(bodyDraft) || Boolean(script && !isScriptStaleFor(script, target))
  }
  const hasOpFaultState = op => Boolean(op?.error || op?.laivoxPause || op?.uncertain)
  const isCleanPausedBlock = (details, liveOp = null, allowInferredPaused = false) => {
    if (details?.chapter && hasOpFaultState(liveOp)) return false
    if (details?.scopeChanged === true) return false
    if (details?.hasUncertain === true || details?.hasDangerousPaused === true || details?.hasDangerousBlocking === true) return false
    if (details?.safeSynthPausedOnly === false) return false
    if (typeof details?.cleanPausedOnly === 'boolean') return details.cleanPausedOnly === true
    const listed = Array.isArray(details?.jobs) ? details.jobs : []
    const pausedOnly = details?.pausedOnly === true || (
      allowInferredPaused
      && listed.length > 0
      && listed.length === details?.total
      && listed.every(j => j?.state === 'paused')
    )
    if (!pausedOnly) return false
    return listed.every(j => j?.purpose === 'generate' && j?.stage === 'synthesizing' && !j?.partsOpen && !j?.aiDispatch && !j?.error && !j?.laivoxPause && !j?.uncertain)
  }
  const isSafeSynthPausedBlock = details => Boolean(
    details?.pausedOnly === true
    && details?.safeSynthPausedOnly === true
    && !details?.hasDangerousPaused
    && !details?.hasDangerousBlocking
    && !details?.hasUncertain
    && !details?.scopeChanged,
  )
  const isDangerousPausedBlock = details => Boolean(
    details?.hasUncertain || details?.hasDangerousPaused || details?.hasDangerousBlocking,
  )
  const pausedConfirmArgs = details => ({
    ...(Array.isArray(details?.pausedJobIds) && details.pausedJobIds.length ? { confirmedPausedJobIds: details.pausedJobIds } : {}),
    ...(Array.isArray(details?.pausedJobsSnapshot) && details.pausedJobsSnapshot.length ? { confirmedPausedJobs: details.pausedJobsSnapshot } : {}),
  })
  const castReviewSeqByChapterRef = useRef(new Map())
  const castReviewsByChapterRef = useRef(new Map())
  const explicitModeByChapterRef = useRef(new Map())
  const discardedCandidateRef = useRef(new Map())
  const [lastDiscardedCandidate, setLastDiscardedCandidate] = useState(null)
  const chapterClearEpochRef = useRef(new Map())
  const adoptedReplacementJobsRef = useRef(new Set())
  const adoptInFlightRef = useRef(new Set())
  const pendingAdoptOpRef = useRef(new Map())
  const opGenRef = useRef(createOpGenTracker())
  const versionSwitchSeqRef = useRef(0)
  const switchTokenSeqRef = useRef(0)
  const continuationsRef = useRef(new Map())
  const [, bumpContinuationRev] = useState(0)
  const listenTargetRef = useRef(memory ? (memory.listenTargets ??= new Map()) : new Map())
  const listenPolicyRef = useRef(null)
  if (listenPolicyRef.current === null) listenPolicyRef.current = readListenPolicies()
  const [listenTargetRev, bumpListenTargetRev] = useState(0)
  const setListenPolicy = useCallback((chapterId, policy) => {
    if (!chapterId) return
    if (policy?.mode === 'background' && typeof policy.pinnedJobId === 'string' && policy.pinnedJobId) {
      const entry = { mode: 'background', pinnedJobId: policy.pinnedJobId }
      listenPolicyRef.current.set(chapterId, entry)
      writeListenPolicy(undefined, chapterId, entry)
    } else {
      listenPolicyRef.current.delete(chapterId)
      writeListenPolicy(undefined, chapterId, null)
    }
    bumpListenTargetRev(n => n + 1)
  }, [])
  const sentenceSwapCleanupRef = useRef(null)
  const listenIntentRef = useRef(createListenIntentTracker())
  const [listenIntent, setListenIntent] = useState(null)
  const syncListenIntent = useCallback(() => {
    if (life.current) setListenIntent(listenIntentRef.current.get())
  }, [])
  const autoplayBlockedRef = useRef(false)
  const toggleAutoPlayOnReady = useCallback(next => {
    const enabled = Boolean(next)
    listenIntentRef.current.setWantsListen(enabled)
    const intent = listenIntentRef.current.get()
    if (intent?.chapterId) {
      const lt = listenTargetRef.current.get(intent.chapterId)
      if (lt && (!intent.jobId || lt.jobId === intent.jobId) && lt.auto !== enabled) {
        let allowUpdate = true
        if (enabled) {
          const curView = active.current?.view
          const op = curView?.operation
          const blockedByOp = Boolean(
            op && (['failed', 'cancelled', 'partial'].includes(op.state) || (op.state === 'paused' && Boolean(op.error))),
          )
          allowUpdate = curView?.id === intent.chapterId && !blockedByOp
        }
        if (allowUpdate) {
          listenTargetRef.current.set(intent.chapterId, { ...lt, auto: enabled })
          bumpListenTargetRev(n => n + 1)
        }
      }
    }
    syncListenIntent()
  }, [syncListenIntent])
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
  const impactReintersectSeqRef = useRef(0)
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
      base: String((memory.drafts.get(chapterId)?.base ?? memory.scripts.get(chapterId)?.base ?? chapterBase(target))?.rev ?? ''),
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
    const ok = saveDraft(key, {
      body,
      script,
      roles,
      pendingSave: Boolean(pendingSaveRef.current.has(chapterId)),
      pendingRoleBook: Boolean(target?.book && pendingRoleBooksRef.current.has(target.book)),
    }, draftGeneration(key))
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
      if (stored.body) memory.drafts.set(value.id, { ...stored.body, book: stored.body.book ?? value.book })
      if (stored.script) memory.scripts.set(value.id, { ...stored.script, book: stored.script.book ?? value.book })
      if (stored.roles && value.book) memory.roles.set(value.book, stored.roles)
      if (stored.pendingSave && (stored.body || stored.script)) {
        markPendingSave(value.id, { book: value.book, title: value.title })
      }
      if (stored.pendingRoleBook && stored.roles && value.book) {
        markPendingRoleBook(value.book, { chapterId: value.id, bookTitle: value.bookTitle })
      }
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
    if (Object.keys(value).length) {
      memory.drafts.set(chapterKey, { ...value, base: draft.base ?? chapterBase(chapter), book })
      scheduleSessionDraft()
    } else {
      memory.drafts.delete(chapterKey)
      const pending = pendingSaveRef.current.get(chapterKey)
      const hasScript = memory.scripts.has(chapterKey)
      const hasRoles = Boolean(book && memory.roles.has(book))
      if (hasScript && pending?.dropScript) {
        markPendingSave(chapterKey, { ...pending, dropScript: false })
      } else if (!hasScript) {
        markPendingSave(chapterKey, false)
      }
      if (!hasScript && !hasRoles) forgetSessionDraft(chapterKey, chapter)
      else persistSessionDraft(chapterKey, chapter)
    }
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
  function rebaseDraft(base, targetKey = chapterKey) {
    const current = memory.drafts.get(targetKey)
    if (!current || !base) return false
    memory.drafts.set(targetKey, { ...current, base })
    repaint()
    return true
  }
  function editScript(value) {
    if (value) memory.scripts.set(chapterKey, { ...value, book: chapter?.book ?? book, base: scriptDraft?.base ?? chapterBase(chapter) })
    else {
      memory.scripts.delete(chapterKey)
      if (!memory.drafts.has(chapterKey)) markPendingSave(chapterKey, false)
    }
    if (value) scheduleSessionDraft()
    else if (!memory.drafts.has(chapterKey) && !(book && memory.roles.has(book))) forgetSessionDraft(chapterKey, chapter)
    else persistSessionDraft(chapterKey, chapter)
    repaint()
  }
  function restoreScript() {
    if (!chapter || !scriptDraft) return
    memory.scripts.set(chapter.id, rebaseScriptDraft(scriptDraft, chapter))
    scheduleSessionDraft(chapter.id, chapter)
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
    else {
      memory.roles.delete(book)
      if (book) {
        markPendingRoleBook(book, false)
        clearBookRoleDrafts(book)
      }
    }
    if (chapter?.id) persistSessionDraft(chapter.id, chapter)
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
    if (!impact || !chapterId) return false
    if (active.current?.view?.id && active.current.view.id !== chapterId) return false
    if (seq !== null) {
      if (seq < latestImpactSeqRef.current) return false
      latestImpactSeqRef.current = seq
    }
    const reintersectToken = ++impactReintersectSeqRef.current
    const currentHasBaseline = typeof impact.currentChapterHasBaseline === 'boolean'
      ? impact.currentChapterHasBaseline
      : null
    const incomingAffected = Array.isArray(impact.affectedChapterIds)
      ? [...new Set(impact.affectedChapterIds.filter(cid => typeof cid === 'string' && cid))]
      : []
    const incomingOtherIds = Array.isArray(impact.otherChapterIds)
      ? [...new Set(impact.otherChapterIds.filter(cid => typeof cid === 'string' && cid && cid !== chapterId))]
      : []
    const otherChaptersCount = Number.isInteger(impact.otherChaptersCount)
      ? impact.otherChaptersCount
      : incomingOtherIds.length
    const batchChapterIds = Array.isArray(impact.batchChapterIds)
      ? impact.batchChapterIds
      : incomingOtherIds.slice(0, 500)
    const scopeUnknown = Boolean(impact.scopeUnknown || currentHasBaseline === null)
    const hasLines = currentHasBaseline === true && Number.isInteger(impact.currentChapterLines) && impact.currentChapterLines > 0
    const canSwitch = currentHasBaseline === true && Boolean(impact.canInstantSwitch)
    const unknownLines = currentHasBaseline === true && impact.currentChapterLines === null && Array.isArray(impact.changedRoleNames) && impact.changedRoleNames.length > 0
    const hasOthers = otherChaptersCount > 0

    const prev = voiceImpactRef.current
    const sameChapter = Boolean(prev && prev.chapterId === chapterId && (!bookId || !prev.bookId || prev.bookId === bookId))
    const samePlanCtx = Boolean(
      sameChapter
      && !prev.currentChapterDone
      && (prev.planMode ?? null) === (impact.planMode ?? prev.planMode ?? null)
      && (prev.planEngine ?? null) === (impact.planEngine ?? prev.planEngine ?? null),
    )
    const prevAffected = samePlanCtx && Array.isArray(prev.affectedChapterIds) ? prev.affectedChapterIds : []
    const mergedAffected = [...new Set([...prevAffected, ...incomingAffected])]
    const needsReintersect = Boolean(
      samePlanCtx
      && prevAffected.some(cid => cid !== chapterId && !incomingAffected.includes(cid)),
    )

    if (!hasLines && !hasOthers && !canSwitch && !unknownLines && !scopeUnknown && !needsReintersect) {
      setVoiceImpactPrompt(cur => (cur?.chapterId === chapterId ? null : cur))
      return false
    }

    const mergedNames = [...new Set([
      ...(sameChapter && !prev.currentChapterDone ? (prev.changedRoleNames ?? []) : []),
      ...(impact.changedRoleNames ?? []),
    ])]
    const optimisticOtherIds = samePlanCtx
      ? [...new Set([...(prev.otherChapterIds ?? []).filter(cid => cid !== chapterId), ...incomingOtherIds])]
      : incomingOtherIds
    const resolvedOtherIds = needsReintersect ? optimisticOtherIds : incomingOtherIds
    const resolvedOtherCount = needsReintersect ? optimisticOtherIds.length : otherChaptersCount
    const resolvedBatchIds = needsReintersect ? optimisticOtherIds.slice(0, 500) : batchChapterIds
    const nextPlanMode = impact.planMode ?? (sameChapter ? (prev.planMode ?? null) : null)
    const nextPlanEngine = impact.planEngine ?? (sameChapter ? (prev.planEngine ?? null) : null)
    const nextBookId = bookId ?? impact.bookId ?? prev?.bookId ?? null

    setVoiceImpactPrompt({
      chapterId,
      bookId: nextBookId,
      changedRoleNames: mergedNames,
      currentChapterHasBaseline: currentHasBaseline,
      baselineJobId: currentHasBaseline === true ? (impact.baselineJobId ?? null) : null,
      currentChapterLines: currentHasBaseline === true ? impact.currentChapterLines : null,
      currentChapterReused: impact.currentChapterReused ?? null,
      currentChapterChars: impact.currentChapterChars ?? null,
      missingKeys: Array.isArray(impact.missingKeys) ? impact.missingKeys : [],
      affectedChapterIds: mergedAffected,
      otherChapterIds: resolvedOtherIds,
      otherChaptersCount: resolvedOtherCount,
      batchChapterIds: resolvedBatchIds,
      batchTruncated: resolvedOtherCount > 500,
      batchRemaining: Math.max(0, resolvedOtherCount - 500),
      scanTruncated: Boolean(impact.scanTruncated),
      scopeUnknown,
      loading: needsReintersect,
      canInstantSwitch: canSwitch,
      currentChapterDone: false,
      updating: false,
      updatingJobId: null,
      audioReadyUnheard: false,
      planSig: impact.planSig ?? (sameChapter ? (prev.planSig ?? null) : null),
      impactSig: impact.impactSig ?? (sameChapter ? (prev.impactSig ?? null) : null),
      planEngine: nextPlanEngine,
      planMode: nextPlanMode,
      planProvider: impact.planProvider ?? (sameChapter ? (prev.planProvider ?? null) : null),
    })

    if (needsReintersect && nextBookId) {
      void post('role/impact', {
        book: nextBookId,
        chapter: chapterId,
        affectedChapterIds: mergedAffected,
        changedRoleNames: mergedNames,
        ...(nextPlanMode ? { mode: nextPlanMode } : {}),
        ...(nextPlanEngine ? { engine: nextPlanEngine } : {}),
      }).then(fresh => {
        if (!life.current || reintersectToken !== impactReintersectSeqRef.current) return
        if (active.current?.view?.id && active.current.view.id !== chapterId) return
        if (!fresh) return
        const freshBaseline = typeof fresh.currentChapterHasBaseline === 'boolean' ? fresh.currentChapterHasBaseline : null
        const freshOtherIds = Array.isArray(fresh.otherChapterIds) ? fresh.otherChapterIds : []
        const freshOtherCount = Number.isInteger(fresh.otherChaptersCount) ? fresh.otherChaptersCount : freshOtherIds.length
        const freshHasLines = freshBaseline === true && Number.isInteger(fresh.currentChapterLines) && fresh.currentChapterLines > 0
        const freshCanSwitch = freshBaseline === true && Boolean(fresh.canInstantSwitch)
        const freshUnknownLines = freshBaseline === true && fresh.currentChapterLines === null && mergedNames.length > 0
        const freshUnknown = Boolean(fresh.scopeUnknown || freshBaseline === null)
        if (!freshHasLines && freshOtherCount === 0 && !freshCanSwitch && !freshUnknownLines && !freshUnknown) {
          setVoiceImpactPrompt(cur => (cur?.chapterId === chapterId ? null : cur))
          return
        }
        setVoiceImpactPrompt(cur => (cur && cur.chapterId === chapterId ? {
          ...cur,
          currentChapterHasBaseline: freshBaseline,
          baselineJobId: freshBaseline === true ? (fresh.baselineJobId ?? null) : null,
          currentChapterLines: freshBaseline === true ? fresh.currentChapterLines : null,
          currentChapterReused: fresh.currentChapterReused ?? cur.currentChapterReused,
          currentChapterChars: fresh.currentChapterChars ?? cur.currentChapterChars,
          missingKeys: Array.isArray(fresh.missingKeys) ? fresh.missingKeys : cur.missingKeys,
          otherChapterIds: freshOtherIds,
          otherChaptersCount: freshOtherCount,
          batchChapterIds: Array.isArray(fresh.batchChapterIds) ? fresh.batchChapterIds : freshOtherIds.slice(0, 500),
          batchTruncated: freshOtherCount > 500,
          batchRemaining: Math.max(0, freshOtherCount - 500),
          scanTruncated: Boolean(fresh.scanTruncated),
          scopeUnknown: freshUnknown,
          loading: false,
          canInstantSwitch: freshCanSwitch,
          planSig: fresh.planSig ?? cur.planSig,
          impactSig: fresh.impactSig ?? cur.impactSig,
          planEngine: fresh.planEngine ?? cur.planEngine,
          planMode: fresh.planMode ?? cur.planMode,
          planProvider: fresh.planProvider ?? cur.planProvider,
        } : cur))
      }).catch(() => {
        if (!life.current || reintersectToken !== impactReintersectSeqRef.current) return
        setVoiceImpactPrompt(cur => (cur && cur.chapterId === chapterId ? { ...cur, loading: false, scopeUnknown: true } : cur))
      })
    }
    return true
  }
  const dismissVoiceImpact = useCallback(() => setVoiceImpactPrompt(null), [])
  async function retryVoiceImpact() {
    const cur = voiceImpactRef.current
    if (!cur?.chapterId || !cur?.bookId) return null
    const reintersectToken = ++impactReintersectSeqRef.current
    setVoiceImpactPrompt(prev => (prev && prev.chapterId === cur.chapterId ? { ...prev, loading: true } : prev))
    try {
      const fresh = await post('role/impact', {
        book: cur.bookId,
        chapter: cur.chapterId,
        affectedChapterIds: cur.affectedChapterIds ?? [],
        changedRoleNames: cur.changedRoleNames ?? [],
        ...(cur.planMode ? { mode: cur.planMode } : {}),
        ...(cur.planEngine ? { engine: cur.planEngine } : {}),
      })
      if (!life.current || reintersectToken !== impactReintersectSeqRef.current) return null
      if (active.current?.view?.id && active.current.view.id !== cur.chapterId) return null
      mergeVoiceImpact(cur.chapterId, cur.bookId, { ...fresh, changedRoleNames: cur.changedRoleNames ?? fresh?.changedRoleNames ?? [] }, null)
      return fresh
    } catch {
      if (life.current && reintersectToken === impactReintersectSeqRef.current) {
        setVoiceImpactPrompt(prev => (prev && prev.chapterId === cur.chapterId ? { ...prev, loading: false, scopeUnknown: true } : prev))
      }
      return null
    }
  }
  async function applyCachedPlan(overrideSpec = null) {
    const current = active.current?.view
    if (!current?.id) return null
    const targetId = current.id
    const gen = opGenRef.current.current(targetId)
    const seq = ++versionSwitchSeqRef.current
    const switchGuard = () => life.current && seq === versionSwitchSeqRef.current && active.current?.view?.id === targetId && !opGenRef.current.isStale(targetId, gen)
    const targetEngine = (typeof overrideSpec?.engine === 'string' && overrideSpec.engine) ? overrideSpec.engine : options.engine
    const targetMode = ['reading', 'multi'].includes(overrideSpec?.mode) ? overrideSpec.mode : options.mode
    const expectedPlanSig = (typeof overrideSpec?.expectedPlanSig === 'string' && overrideSpec.expectedPlanSig)
      || (voiceImpactPrompt?.chapterId === targetId ? voiceImpactPrompt.planSig : null)
      || current.audioDiff?.planSig
      || ''
    try {
      const result = await post('chapter/apply-cached-plan', {
        chapter: targetId,
        engine: targetEngine,
        mode: targetMode,
        ...(expectedPlanSig ? { expectedPlanSig } : {}),
      })
      if (!switchGuard()) return { ...(result ?? {}), deferred: true, chapterId: targetId }
      setVoiceImpactPrompt(null)
      setListenPolicy(targetId, null)
      listenTargetRef.current.delete(targetId)
      bumpListenTargetRev(n => n + 1)
      if (active.current?.view?.id === targetId) {
        active.current.pinOlder = null
        active.current.preferImmediateSwap = true
      }
      await refresh(undefined, result?.jobId ?? null, true, switchGuard)
      changeShelf(n => n + 1)
      flashNotice(deferText(() => t('已秒切到最新已缓存音轨（0 字）')))
      return result
    } catch (error) {
      if (!switchGuard()) return null
      if (error?.message === 'VERSION_CONFLICT') {
        await refresh(undefined, undefined, false, switchGuard).catch(() => null)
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
  async function generateStaleBatch(targetBookId = book, scopeOverride = null) {
    if (!targetBookId) return null
    const promptScope = scopeOverride && typeof scopeOverride === 'object' ? scopeOverride : null
    const explicitChapterIds = Array.isArray(promptScope?.chapterIds)
      ? promptScope.chapterIds.filter(cid => typeof cid === 'string' && cid).slice(0, 500)
      : null
    if (Array.isArray(promptScope?.chapterIds) && explicitChapterIds.length === 0) {
      setVoiceImpactPrompt(null)
      flashNotice(deferText(() => t('本书暂无待更新章节')))
      return null
    }
    const targetMode = ['reading', 'multi'].includes(promptScope?.mode) ? promptScope.mode : options.mode
    const targetEngine = typeof promptScope?.engine === 'string' && promptScope.engine ? promptScope.engine : options.engine
    const lockKey = 'batch-stale:' + targetBookId
    if (busyRef.current.has(lockKey)) return null
    busyRef.current.add(lockKey)
    repaint()
    try {
      const est = await post('batch/estimate', {
        bookId: targetBookId,
        scope: 'stale',
        ...(explicitChapterIds ? { chapterIds: explicitChapterIds } : {}),
        engine: targetEngine,
        mode: targetMode,
        autoCastFallback: false,
      })
      if (!est?.chapterIds?.length) {
        setVoiceImpactPrompt(null)
        flashNotice(deferText(() => t('本书暂无待更新章节')))
        return null
      }
      const totalMatched = Number.isInteger(promptScope?.totalMatchedCount)
        ? Math.max(promptScope.totalMatchedCount, est.totalMatchedCount ?? est.chapterIds.length)
        : (est.totalMatchedCount ?? est.chapterIds.length)
      const batchRemaining = Math.max(0, totalMatched - est.chapterIds.length)
      const costPlan = est.costPlan ?? null
      const needsConfirm = Boolean(costPlan?.requiresConfirmation)
      let costConfirmation
      if (needsConfirm) {
        const baseDetail = t('共 {chapters} 章 · 仅增量重合成变更句（约 {chars} 字，其余 {reused} 段复用缓存）', {
          chapters: est.chapterIds.length,
          chars: est.newChars ?? costPlan?.chars ?? 0,
          reused: est.reusedParts ?? costPlan?.scope?.reusedParts ?? 0,
        })
        const batchNote = batchRemaining > 0
          ? t('本次处理 500 章，剩余 {remaining} 章需另行发起。', { remaining: batchRemaining })
          : ''
        const choice = await decide({
          title: deferText(() => t('批量更新待更新章节')),
          text: deferText(() => (batchNote ? `${baseDetail}\n${batchNote}` : baseDetail)),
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
        engine: targetEngine,
        mode: targetMode,
        autoCastFallback: false,
        chapterIds: est.chapterIds,
        expectedChapterIds: est.chapterIds,
        ...(est.scopeSignature ? { expectedScopeSig: est.scopeSignature } : {}),
        ...(costPlan?.operationId ? { operationId: costPlan.operationId } : {}),
        ...(costConfirmation ? { costConfirmation } : {}),
      })
      setVoiceImpactPrompt(null)
      setQueueScope({ book: targetBookId })
      setPage('queue')
      changeShelf(n => n + 1)
      wakePoll({ fast: true })
      const acceptedCount = Array.isArray(started?.jobIds)
        ? started.jobIds.length
        : (Number.isInteger(started?.enqueuedCount) ? started.enqueuedCount : est.chapterIds.length)
      const exactBatchRemaining = acceptedCount === est.chapterIds.length
        ? Math.max(0, totalMatched - acceptedCount)
        : 0
      const hasUnqueuedRemainder = totalMatched > acceptedCount
      flashNotice(deferText(() => (!needsConfirm && exactBatchRemaining > 0
        ? t('已加入 {count} 章更新，另有 {remaining} 章尚未加入', {
            count: acceptedCount,
            remaining: exactBatchRemaining,
          })
        : (!needsConfirm && hasUnqueuedRemainder
            ? t('已加入 {count} 章更新，仍有未加入章节需另行发起', { count: acceptedCount })
            : t('已将 {count} 个待更新章节加入批量队列', { count: acceptedCount })))))
      return started
    } catch (error) {
      if (error?.message === 'VERSION_CONFLICT' && error?.details?.scopeChanged) {
        const latestIds = Array.isArray(error.details.latestIds) ? error.details.latestIds : []
        const latestTotal = Number.isInteger(error.details.totalMatchedCount) ? error.details.totalMatchedCount : latestIds.length
        setVoiceImpactPrompt(prev => {
          if (!prev || prev.bookId !== targetBookId) return prev
          if (latestIds.length === 0 && !(prev.currentChapterHasBaseline === true && prev.currentChapterLines > 0)) return null
          return {
            ...prev,
            otherChapterIds: latestIds,
            otherChaptersCount: latestTotal,
            batchChapterIds: latestIds.slice(0, 500),
            batchTruncated: latestTotal > 500,
            batchRemaining: Math.max(0, latestTotal - 500),
          }
        })
        flashNotice(deferText(() => t('待更新章节范围已变化，请重新核对后确认')))
        return null
      }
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
    const captured = {
      chapterId: initial.id,
      bookId: initial.book,
      base: chapterBase(initial),
      textSnapshot: initial.text,
      editorialSnapshot: initial.editorialResultJob ?? null,
      targetRole: (initial.roles ?? []).find(r => r.id === roleId) ?? null,
      readingVoices: initial.readingVoices ?? null,
      targetKind: extra.targetKind === 'reading' ? 'reading' : 'role',
    }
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
      const live = active.current?.view ?? null
      const sameChapter = live?.id === captured.chapterId
      const sameBook = live?.book === captured.bookId
      const before = sameChapter ? chapterBase(live) : captured.base
      const textSnapshot = sameChapter ? live.text : captured.textSnapshot
      const editorialSnapshot = sameChapter ? (live.editorialResultJob ?? null) : captured.editorialSnapshot
      const targetRole = (sameBook ? (live.roles ?? []).find(r => r.id === roleId) : null) ?? captured.targetRole
      const seq = lockSeq
      const voicesPatch = hasLocked
        ? { locked: Boolean(extra.locked) }
        : hasOverride
          ? {
              override: extra.override,
              ...Object.fromEntries(clearLegacyEngines.map(eng => [eng, ''])),
            }
          : { [engine]: voice }
      const payload = hasLocked
        ? { chapter: captured.chapterId, role: roleId, mode: 'multi', locked: Boolean(extra.locked), base: before }
        : hasOverride
          ? {
              chapter: captured.chapterId,
              role: roleId,
              mode: 'multi',
              override: extra.override,
              ...(clearLegacyEngines.length ? { clearLegacyEngines } : {}),
              ...(forceRefresh ? { forceRefresh: true } : {}),
              base: before,
            }
          : { chapter: captured.chapterId, role: roleId, mode: 'multi', engine, voice, ...(forceRefresh ? { forceRefresh: true } : {}), base: before }
      const useBookRoute = !sameBook
      const isReadingTarget = captured.targetKind === 'reading'
      const customOpId = typeof extra.operationId === 'string' && extra.operationId.trim() ? extra.operationId.trim() : null
      const submit = (allowCancelPaused = false, blockDetails = null) => {
        const confirmArgs = pausedConfirmArgs(blockDetails)
        return isReadingTarget
          ? post('book/reading-voice/save', {
              book: captured.bookId,
              chapter: captured.chapterId,
              ...(Number.isSafeInteger(before?.rolesRev) ? { baseRolesRev: before.rolesRev } : {}),
              voices: voicesPatch,
              seq,
              allowCancelPaused,
              ...confirmArgs,
              operationId: customOpId ? (allowCancelPaused ? `${customOpId}:p` : customOpId) : `reading-save:${captured.bookId}:${seq}:${allowCancelPaused ? 'p' : 'n'}`,
            })
          : useBookRoute
            ? post('role/save-book', {
                book: captured.bookId,
                ...(Number.isSafeInteger(before?.rolesRev) ? { baseRolesRev: before.rolesRev } : {}),
                roles: [{ id: roleId, voices: voicesPatch }],
                seq,
                allowCancelPaused,
                ...confirmArgs,
                operationId: customOpId ? (allowCancelPaused ? `${customOpId}:p` : customOpId) : `role-save:${captured.bookId}:${roleId}:${seq}:${allowCancelPaused ? 'p' : 'n'}`,
              })
            : post('role/save', allowCancelPaused
                ? { ...payload, allowCancelPaused, ...confirmArgs }
                : payload)
      }
      let rejoined = false
      let committed = null
      try {
        try { committed = await submit('safe-synth') }
        catch (error) {
          // A voice change affects the whole book: stage non-destructively while tasks run unless preconfirmed.
          if (error?.message !== 'TASKS_BLOCK_SAVE') throw error
          if (isSafeSynthPausedBlock(error?.details)) {
            committed = await submit('safe-synth', error?.details)
          } else if (isCleanPausedBlock(error?.details)) {
            committed = await submit('clean', error?.details)
            flashNotice(deferText(() => t('已取消暂停中的任务并保存音色，已合成的音频保留')))
          } else {
            const total = error?.details?.total
            const allow = confirmedCount != null && total <= confirmedCount
            const dangerous = isDangerousPausedBlock(error?.details)
            if (!dangerous && !allow && !hasLocked && extra?.immediate !== true) {
              const voicePatch = hasOverride ? { override: extra.override } : { [engine]: voice }
              const blockingJobIds = (error?.details?.blockingJobs ?? error?.details?.jobs ?? []).map(j => j?.id).filter(Boolean)
              stageRoleVoice({
                bookId: captured.bookId,
                targetKind: captured.targetKind,
                roleId,
                roleName: targetRole?.name ?? roleId,
                voicePatch,
                baseRolesRev: before?.rolesRev ?? null,
                baseVoiceSnapshot: captured.targetKind === 'reading'
                  ? (sameBook && live && Object.hasOwn(live, 'readingVoices') ? (live.readingVoices ?? {}) : (captured.readingVoices ?? {}))
                  : (targetRole?.voices ?? {}),
                blockingJobIds,
                needsPausedConfirm: false,
                blockedReason: 'active',
                needsUserAction: false,
              })
              return { staged: true, bookId: captured.bookId, roleId }
            }
            const decision = await stopBlockingTasks(error.details, allow && !dangerous ? { preconfirmed: true, allowBook: true } : { allowBook: true })
            if (!decision) throw error
            committed = await submit(decision.allowCancelPaused ? true : 'safe-synth', error?.details)
            if (decision.stopped?.length) { offerRejoin(decision.stopped); rejoined = true }
          }
        }
        const next = hasLocked
          ? dropRoleVoice(memory.roles.get(captured.bookId), roleId, 'locked', Boolean(extra.locked))
          : hasOverride
            ? dropRoleVoice(memory.roles.get(captured.bookId), roleId, 'override', extra.override, clearLegacyEngines)
            : dropRoleVoice(memory.roles.get(captured.bookId), roleId, engine, voice)
        if (next) memory.roles.set(captured.bookId, next)
        else memory.roles.delete(captured.bookId)
        if (committed && active.current?.view?.id === captured.chapterId) {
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
            if (liftDraftBases(captured.chapterId, before, committed)) repaint()
          }
        }
        const autoCancelledCount = Number(committed?.autoCancelledPausedCount) || 0
        if (isReadingTarget && committed) {
          cancelStagedVoice(captured.bookId, 'narrator', 'reading')
        }
        const showedBanner = Boolean(committed?.impact && active.current?.view?.book === captured.bookId && mergeVoiceImpact(captured.chapterId, captured.bookId, committed.impact, seq))
        if (autoCancelledCount > 0 && !rejoined) {
          flashNotice(deferText(() => t('已清理 {count} 个已暂停的旧制作任务并保存，已合成音频已保留', { count: autoCancelledCount })))
        } else if (!showedBanner && !rejoined) {
          flashNotice(deferText(() => t(hasLocked ? (extra.locked ? '已锁定角色音色（套用配音方案时保持不变）' : '已解除角色音色锁定') : '已保存，下次合成生效')))
        }
        return committed
      } finally {
        busyRef.current.delete(roleLock)
        markRolesSaving([roleId], -1)
        roleSavePendingRef.current = Math.max(0, roleSavePendingRef.current - 1)
        if (roleSavePendingRef.current === 0 && active.current?.view?.book === captured.bookId) {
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
    const captured = {
      chapterId: initial.id,
      bookId: initial.book,
      base: chapterBase(initial),
      textSnapshot: initial.text,
      editorialSnapshot: initial.editorialResultJob ?? null,
    }
    const lockSeq = ++impactSeqRef.current
    const lockKey = 'role-voice-batch:' + lockSeq
    const patchRoleIds = rolePatches.map(item => item?.id).filter(Boolean)
    roleSavePendingRef.current += 1
    busyRef.current.add(lockKey)
    markRolesSaving(patchRoleIds, 1)
    repaint()
    const run = async () => {
      const live = active.current?.view ?? null
      const sameChapter = live?.id === captured.chapterId
      const sameBook = live?.book === captured.bookId
      const before = sameChapter ? chapterBase(live) : captured.base
      const textSnapshot = sameChapter ? live.text : captured.textSnapshot
      const editorialSnapshot = sameChapter ? (live.editorialResultJob ?? null) : captured.editorialSnapshot
      const seq = lockSeq
      const payload = { chapter: captured.chapterId, mode: 'multi', base: before, roles: rolePatches }
      const useBookRoute = !sameBook
      const submit = (allowCancelPaused = false, blockDetails = null) => {
        const confirmArgs = pausedConfirmArgs(blockDetails)
        return useBookRoute
          ? post('role/save-book', {
              book: captured.bookId,
              ...(Number.isSafeInteger(before?.rolesRev) ? { baseRolesRev: before.rolesRev } : {}),
              roles: rolePatches,
              seq,
              allowCancelPaused,
              ...confirmArgs,
              operationId: `role-save-batch:${captured.bookId}:${seq}:${allowCancelPaused ? 'p' : 'n'}`,
            })
          : post('role/save-batch', allowCancelPaused ? { ...payload, allowCancelPaused, ...confirmArgs } : payload)
      }
      let committed = null
      let rejoined = false
      try {
        try { committed = await submit('safe-synth') }
        catch (error) {
          if (error?.message !== 'TASKS_BLOCK_SAVE') throw error
          if (isSafeSynthPausedBlock(error?.details)) {
            committed = await submit('safe-synth', error?.details)
          } else if (isCleanPausedBlock(error?.details)) {
            committed = await submit('clean', error?.details)
            flashNotice(deferText(() => t('已取消暂停中的任务并保存音色，已合成的音频保留')))
          } else {
            const decision = await stopBlockingTasks(error.details, { allowBook: true })
            if (!decision) throw error
            committed = await submit(decision.allowCancelPaused ? true : 'safe-synth', error?.details)
            if (decision.stopped?.length) { offerRejoin(decision.stopped); rejoined = true }
          }
        }
        for (const item of rolePatches) {
          for (const [k, v] of Object.entries(item.voices ?? {})) {
            const next = dropRoleVoice(memory.roles.get(captured.bookId), item.id, k, v)
            if (next) memory.roles.set(captured.bookId, next)
            else memory.roles.delete(captured.bookId)
          }
        }
        if (committed && active.current?.view?.id === captured.chapterId) {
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
            if (liftDraftBases(captured.chapterId, before, committed)) repaint()
          }
        }
        const autoCancelledCount = Number(committed?.autoCancelledPausedCount) || 0
        const showedBanner = Boolean(committed?.impact && active.current?.view?.book === captured.bookId && mergeVoiceImpact(captured.chapterId, captured.bookId, committed.impact, seq))
        if (autoCancelledCount > 0 && !rejoined) {
          flashNotice(deferText(() => t('已清理 {count} 个已暂停的旧制作任务并保存，已合成音频已保留', { count: autoCancelledCount })))
        } else if (!showedBanner && !rejoined) {
          flashNotice(deferText(() => t('已批量更新 {count} 个角色音色', { count: rolePatches.length })))
        }
        return committed
      } finally {
        busyRef.current.delete(lockKey)
        markRolesSaving(patchRoleIds, -1)
        roleSavePendingRef.current = Math.max(0, roleSavePendingRef.current - 1)
        if (roleSavePendingRef.current === 0 && active.current?.view?.book === captured.bookId) {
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
    await post('book/preferences', { book: bookId, defaultEngine: nextEngine })
    if (life.current && active.current?.view?.book === bookId) {
      reviseOptions(previous => (previous.engine === nextEngine ? previous : { ...previous, engine: nextEngine }))
      audioPlanFetchedRef.current = ''
      const cleared = { ...active.current.view, bookDefaultEngine: nextEngine, hasCompleteBaseline: null, baselineJobId: null, audioDiff: null, playbackStale: false, accepted: false }
      active.current.view = cleared
      setChapter(prev => (prev?.book === bookId ? { ...prev, bookDefaultEngine: nextEngine, hasCompleteBaseline: null, baselineJobId: null, audioDiff: null, playbackStale: false, accepted: false } : prev))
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
        if (isCleanPausedBlock(error?.details)) {
          committed = (await operation(key, 'production/save', { body: { ...body, allowCancelPaused: 'clean', ...pausedConfirmArgs(error?.details) }, snapshot: null })).result
        } else {
          const decision = await stopBlockingTasks(error.details, { allowBook: true })
          if (!decision) return { ok: false, reason: 'dismissed' }
          committed = (await operation(key, 'production/save', { body: { ...body, allowCancelPaused: decision.allowCancelPaused, ...pausedConfirmArgs(error?.details) }, snapshot: null })).result
          if (decision.stopped?.length) { offerRejoin(decision.stopped); rejoined = true }
        }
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
        if (isCleanPausedBlock(error?.details)) {
          committed = (await operation(key, 'production/save', { body: { ...body, allowCancelPaused: 'clean', ...pausedConfirmArgs(error?.details) }, snapshot: null })).result
          flashNotice(deferText(() => t('已取消暂停中的任务并保存修改，已合成的音频保留')))
          rejoined = true
        } else if (!patch.create) {
          editRole(patch)
          markPendingRoleBook(current.book, { blockedCountsSig: currentCountsSig() })
          setBlocked(null)
          setError('')
          flashNotice(deferText(() => t('有章节正在制作，角色修改已暂存到底部保存栏，任务结束后可一键保存')))
          return { ok: true, id: patch.id, staged: true }
        } else {
          const decision = await stopBlockingTasks(error.details, {})
          if (!decision) { errors(error); return { ok: false, reason: 'dismissed' } }
          committed = (await operation(key, 'production/save', { body: { ...body, allowCancelPaused: decision.allowCancelPaused, ...pausedConfirmArgs(error?.details) }, snapshot: null })).result
          if (decision.stopped?.length) { offerRejoin(decision.stopped); rejoined = true }
        }
      }
      const existingRoleDraft = memory.roles.get(current.book)
      if (existingRoleDraft?.patches?.has(patch.id)) {
        const nextPatches = new Map(existingRoleDraft.patches)
        const nextBaseline = new Map(existingRoleDraft.baseline)
        nextPatches.delete(patch.id)
        const liveRole = current.roles?.find(item => item.id === patch.id)
        if (liveRole) {
          nextBaseline.set(patch.id, {
            ...liveRole,
            ...(patch.name !== undefined ? { name: patch.name } : {}),
            ...(patch.gender !== undefined ? { gender: patch.gender } : {}),
            ...(patch.age !== undefined ? { age: patch.age } : {}),
            ...(patch.meta ? { meta: { ...liveRole.meta, ...patch.meta } } : {}),
          })
        }
        if (nextPatches.size === 0) {
          memory.roles.delete(current.book)
          markPendingRoleBook(current.book, false)
          clearBookRoleDrafts(current.book)
        } else {
          memory.roles.set(current.book, { patches: nextPatches, baseline: nextBaseline })
          persistSessionDraft(current.id, current)
        }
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
    if (book) {
      markPendingRoleBook(book, false)
      dismissPendingAttention(`book:${book}`)
      clearBookRoleDrafts(book)
    }
    if (chapter?.id) persistSessionDraft(chapter.id, chapter)
    if (active.current?.view) maybeFlushPendingChapterWork(active.current.view)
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
      if (prevChapterId) opGenRef.current.invalidate(prevChapterId)
      if (value?.id) opGenRef.current.invalidate(value.id)
      versionSwitchSeqRef.current += 1
      setSessionActiveJobId(null)
      setVoiceImpactPrompt(prev => (prev?.chapterId === value?.id ? prev : null))
      latestImpactSeqRef.current = 0
      if (prevChapterId) {
        const prevLt = listenTargetRef.current.get(prevChapterId)
        if (prevLt?.switching) {
          listenTargetRef.current.set(prevChapterId, { ...prevLt, switching: false })
        }
        bumpListenTargetRev(n => n + 1)
      }
      sentenceSwapCleanupRef.current?.()
      sentenceSwapCleanupRef.current = null
      if (prevChapterId) {
        const curReview = castReviewsByChapterRef.current.get(prevChapterId)
        if (curReview?.open) {
          castReviewsByChapterRef.current.set(prevChapterId, { ...curReview, open: false })
        }
      }
      setCastReviewState(value?.id ? (castReviewsByChapterRef.current.get(value.id) ?? null) : null)
    }
    if (prevBookId !== value?.book) setSelection(new Map())
    active.current = { view: value, pin, signature: signatureOf(value) }
    if (adopt && (prevBookId !== value?.book || prevChapterId !== value?.id)) {
      const nextBookEngine = typeof value?.bookDefaultEngine === 'string' && value.bookDefaultEngine
        ? value.bookDefaultEngine
        : (prevBookId !== value?.book ? (memory.settings?.values?.engine ?? 'edge') : null)
      const shouldRestoreMulti = Boolean(
        prevChapterId !== value?.id
        && value?.id
        && !value?.media?.some(part => part?.ready)
        && value?.editorial?.cast === true
        && explicitModeByChapterRef.current.get(value.id) !== 'reading'
        && !(activeJob(value?.operation) && value.operation?.mode === 'reading'),
      )
      if (nextBookEngine || shouldRestoreMulti) {
        reviseOptions(previous => {
          const nextEngine = nextBookEngine || previous.engine
          const nextMode = shouldRestoreMulti ? 'multi' : previous.mode
          if (previous.engine === nextEngine && previous.mode === nextMode) return previous
          return { ...previous, engine: nextEngine, mode: nextMode }
        })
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
    if (autoplay && value?.playbackJob && Array.isArray(value.media) && value.media.some(part => part.ready)) {
      listenOrder.current++
      listenIntentRef.current.cancel()
      setListenIntent(null)
      player.play()
    }
    if (value?.id && value?.book) {
      const existingScript = memory.scripts.get(value.id)
      if (existingScript && !existingScript.book) {
        memory.scripts.set(value.id, { ...existingScript, book: value.book })
      }
    }
    maybeFlushPendingChapterWork(value)
  }

  function drainBackgroundSaves() {
    if (!life.current) return
    const nowSig = currentCountsSig()
    const nowMs = Date.now()
    for (const [cid, entry] of [...pendingSaveRef.current.entries()]) {
      const bgKey = `chapter:${cid}`
      if (bgSaveInFlightRef.current.has(bgKey) || autoSaveInFlightRef.current.has(cid) || busyRef.current.has('save:' + cid)) continue
      if (entry?.blockedCountsSig && entry.blockedCountsSig === nowSig) continue
      if ((bgRetryAfterRef.current.get(bgKey) ?? 0) > nowMs) continue
      const matched = activeMatchedChaptersRef.current
      const chapterBusy = matched?.queried?.has(cid)
        ? matched.active.has(cid)
        : (activeChaptersRef.current === null || activeChaptersTruncatedRef.current || activeChaptersRef.current.has(cid))
      if (chapterBusy) continue
      const bodyDraft = memory.drafts.get(cid) ?? null
      const script = memory.scripts.get(cid) ?? null
      if (!hasBodyEdit(bodyDraft) && !script) {
        markPendingSave(cid, false)
        continue
      }
      bgSaveInFlightRef.current.add(bgKey)
      void saveMutexRef.current.runExclusive([bgKey], async () => {
        const snapshot = {
          bodyDraft: memory.drafts.get(cid) ?? null,
          script: memory.scripts.get(cid) ?? null,
          roles: null,
        }
        const fresh = await get('chapter', { id: cid }).catch(() => null)
        if (!life.current || !fresh?.id) return
        const prevSessionKey = sessionDraftKey(fresh, cid)
        const result = await runBackgroundSave({
          kind: 'chapter',
          chapterId: cid,
          bookId: entry?.book || fresh.book || '',
          chapterTitle: entry?.title || fresh.title || '',
          snapshot,
          freshChapter: fresh,
          confirmedDropScript: Boolean(entry?.dropScript),
          postSave: body => post('production/save', body),
          isFaultPaused: hasOpFaultState,
        })
        if (!life.current) return
        if (result.status === 'committed') {
          bgRetryAfterRef.current.delete(bgKey)
          if (memory.drafts.get(cid) === snapshot.bodyDraft) {
            memory.drafts.delete(cid)
          } else if (memory.drafts.get(cid) && result.committed) {
            memory.drafts.set(cid, { ...memory.drafts.get(cid), base: chapterBase(result.committed) })
          }
          if (memory.scripts.get(cid) === snapshot.script) {
            memory.scripts.delete(cid)
          } else if (memory.scripts.get(cid) && result.committed) {
            const curScript = memory.scripts.get(cid)
            if (!curScript.base || (curScript.base.editorialResultJob ?? null) === (result.committed.editorialResultJob ?? null)) {
              memory.scripts.set(cid, { ...curScript, base: chapterBase(result.committed) })
            }
          }
          const stillHasChapterDraft = hasBodyEdit(memory.drafts.get(cid)) || Boolean(memory.scripts.get(cid))
          if (stillHasChapterDraft) {
            persistSessionDraft(cid, result.committed ?? fresh)
            markPendingSave(cid, { ...entry, blockedCountsSig: '' })
          } else {
            if (prevSessionKey) clearDraft(prevSessionKey)
            forgetSessionDraft(cid, fresh)
            markPendingSave(cid, false)
          }
          dismissPendingAttention(bgKey)
          changeShelf(n => n + 1)
          const label = result.chapterTitle || fresh.title || t('章节')
          flashNotice(deferText(() => result.cancelledPaused
            ? t('已取消暂停中的制作任务并保存修改，已合成的音频会在重新制作时复用')
            : t('《{name}》暂存修改已自动保存', { name: label })))
          if (active.current?.view?.id === cid) {
            void refresh().catch(() => {})
          }
          repaint()
        } else if (result.status === 'needsAttention') {
          bgRetryAfterRef.current.delete(bgKey)
          markPendingSave(cid, false)
          setPendingAttentionEntry(bgKey, {
            kind: 'chapter',
            chapterId: cid,
            bookId: result.bookId,
            chapterTitle: result.chapterTitle,
            reason: result.reason,
          })
        } else if (result.status === 'blocked') {
          markPendingSave(cid, { ...entry, blockedCountsSig: currentCountsSig() })
        } else if (result.status === 'retryable') {
          bgRetryAfterRef.current.set(bgKey, Date.now() + 15000)
        } else if (result.status === 'noop') {
          bgRetryAfterRef.current.delete(bgKey)
          markPendingSave(cid, false)
        }
      }).catch(() => {}).finally(() => {
        bgSaveInFlightRef.current.delete(bgKey)
      })
    }

    for (const [bId, entry] of [...pendingRoleBooksRef.current.entries()]) {
      const bgKey = `book:${bId}`
      if (bgSaveInFlightRef.current.has(bgKey) || autoRoleSaveInFlightRef.current.has(bId)) continue
      if (entry?.blockedCountsSig && entry.blockedCountsSig === nowSig) continue
      if ((bgRetryAfterRef.current.get(bgKey) ?? 0) > nowMs) continue
      if (activeBooksRef.current === null || activeBooksRef.current.has(bId)) continue
      if (!memory.roles.has(bId)) {
        markPendingRoleBook(bId, false)
        continue
      }
      const targetCid = entry?.chapterId
        || (active.current?.view?.book === bId ? active.current.view.id : '')
        || ([...memory.drafts.entries()].find(([, d]) => d?.book === bId)?.[0] ?? '')
        || ([...memory.scripts.entries()].find(([, s]) => s?.book === bId)?.[0] ?? '')
      if (!targetCid) continue
      bgSaveInFlightRef.current.add(bgKey)
      void saveMutexRef.current.runExclusive([bgKey], async () => {
        const snapshot = { bodyDraft: null, script: null, roles: memory.roles.get(bId) ?? null }
        const fresh = await get('chapter', { id: targetCid }).catch(() => null)
        if (!life.current || !fresh?.id) return
        const beforeBase = chapterBase(fresh)
        const result = await runBackgroundSave({
          kind: 'book',
          chapterId: targetCid,
          bookId: bId,
          chapterTitle: entry?.bookTitle || fresh.bookTitle || fresh.title || '',
          snapshot,
          freshChapter: fresh,
          postSave: body => post('production/save', body),
          isFaultPaused: hasOpFaultState,
        })
        if (!life.current) return
        if (result.status === 'committed') {
          const committed = result.committed
          if (committed) {
            const draftChapterIds = new Set([...memory.drafts.keys(), ...memory.scripts.keys()])
            for (const dcid of draftChapterIds) {
              const d = memory.drafts.get(dcid)
              const s = memory.scripts.get(dcid)
              if (dcid === targetCid || d?.book === bId || s?.book === bId) {
                liftDraftBases(dcid, beforeBase, committed)
              }
            }
          }
          if (memory.roles.get(bId) === snapshot.roles) {
            memory.roles.delete(bId)
            clearBookRoleDrafts(bId)
          }
          markPendingRoleBook(bId, false)
          dismissPendingAttention(bgKey)
          changeShelf(n => n + 1)
          flashNotice(deferText(() => t('暂存的角色修改已自动保存')))
          if (active.current?.view?.book === bId) {
            void refresh().catch(() => {})
          }
          repaint()
        } else if (result.status === 'needsAttention') {
          bgRetryAfterRef.current.delete(bgKey)
          markPendingRoleBook(bId, false)
          setPendingAttentionEntry(bgKey, {
            kind: 'book',
            chapterId: targetCid,
            bookId: bId,
            chapterTitle: result.chapterTitle,
            reason: result.reason,
          })
        } else if (result.status === 'blocked') {
          markPendingRoleBook(bId, { ...entry, blockedCountsSig: currentCountsSig() })
        } else if (result.status === 'retryable') {
          bgRetryAfterRef.current.set(bgKey, Date.now() + 15000)
        } else if (result.status === 'noop') {
          bgRetryAfterRef.current.delete(bgKey)
          markPendingRoleBook(bId, false)
        }
      }).catch(() => {}).finally(() => {
        bgSaveInFlightRef.current.delete(bgKey)
      })
    }
  }

  function maybeFlushPendingChapterWork(value) {
    if (!life.current || !value?.id || active.current?.view?.id !== value.id) return
    const summary = value?.editorialCandidateSummary ?? null
    const recastEntry = pendingRecastRef.current.get(value.id)
    const activeCont = continuationsRef.current.get(value.id) ?? null
    if (
      activeCont?.phase === 'awaiting_candidate'
      && activeCont.castJobId
      && value.operation?.id === activeCont.castJobId
      && ['failed', 'cancelled'].includes(value.operation.state)
    ) {
      pendingRecastRef.current.delete(value.id)
      const nextPhase = value.operation.state === 'cancelled' ? 'cancelled' : 'failed'
      if (nextPhase === 'cancelled') continuationsRef.current.delete(value.id)
      else continuationsRef.current.set(value.id, transitionContinuation(activeCont, 'failed', { lastError: value.operation.error ?? 'CAST_FAILED' }))
      bumpContinuationRev(n => n + 1)
    } else if (
      recastEntry?.castOpId
      && value.operation?.id === recastEntry.castOpId
      && ['failed', 'cancelled'].includes(value.operation.state)
    ) {
      pendingRecastRef.current.delete(value.id)
    } else if (recastEntry?.pendingAutoSynth && !activeJob(value.operation)) {
      const snapNow = player.getSnapshot()
      const otherChapPlaying = Boolean(snapNow.chapter && snapNow.chapter !== value.id && ['playing', 'buffering'].includes(snapNow.phase))
      pendingRecastRef.current.set(value.id, {
        ...recastEntry,
        pendingAutoSynth: false,
        autoAdopt: false,
        auto: otherChapPlaying ? false : recastEntry.auto,
        book: value.book,
      })
      void continueAfterEditorialReady(value.id, value, {
        explicitAuto: otherChapPlaying ? false : Boolean(recastEntry.auto),
      }).then(startRes => {
        if (startRes?.reason === 'stale') {
          const cur = pendingRecastRef.current.get(value.id) ?? recastEntry
          pendingRecastRef.current.set(value.id, { ...cur, autoAdopt: false, pendingAutoSynth: true, book: value.book })
        } else if (startRes?.ok === false && startRes?.reason !== 'review_required') {
          pendingRecastRef.current.delete(value.id)
        }
      }).catch(() => {
        pendingRecastRef.current.delete(value.id)
      })
    } else if (
      recastEntry?.autoAdopt === true
      && recastEntry?.preAuth
      && recastEntry.preAuth.consumed !== true
      && recastEntry.preAuth.chapterId === value.id
      && recastEntry.preAuth.castOpId === recastEntry.castOpId
      && summary?.versionId
      && summary.versionId !== recastEntry.ignoreVersionId
      && Boolean(recastEntry.castOpId)
      && summary.jobId === recastEntry.castOpId
      && value.rev === recastEntry.baseRev
      && !hasManualScriptEdits(value.editorial)
      && !activeJob(value.operation)
    ) {
      const adoptKey = `adopt:${value.id}`
      if (!adoptInFlightRef.current.has(adoptKey) && !autoAdoptInFlightRef.current.has(adoptKey)) {
        if (hasSavableChapterDraft(value) || memory.drafts.has(value.id) || memory.scripts.has(value.id)) {
          const alreadyNotified = recastEntry.fallbackNotifiedForVersion === summary.versionId
          pendingRecastRef.current.set(value.id, {
            ...recastEntry,
            autoAdopt: false,
            preAuth: { ...recastEntry.preAuth, consumed: true },
            fallbackNotifiedForVersion: summary.versionId,
            book: value.book,
          })
          if (!alreadyNotified) {
            flashNotice(deferText(() => t('检测到章节有未保存修改或内容变化，新剧本已就绪，请核对后手动采用')))
          }
        } else {
          const boundPreAuth = { ...recastEntry.preAuth, candidateVersionId: summary.versionId }
          // 关闭自动采用防轮询重试，但保留同 scope 有效 preAuth 供退回手动后免重复清理弹窗（仅成功/取消/变更/放弃时失效）
          pendingRecastRef.current.set(value.id, {
            ...recastEntry,
            autoAdopt: false,
            preAuth: boundPreAuth,
            book: value.book,
          })
          adoptInFlightRef.current.add(adoptKey)
          autoAdoptInFlightRef.current.add(adoptKey)
          const snapNow = player.getSnapshot()
          const otherChapPlaying = Boolean(snapNow.chapter && snapNow.chapter !== value.id && ['playing', 'buffering'].includes(snapNow.phase))
          const effectiveEngine = recastEntry.engine || value.bookDefaultEngine || optionsRef.current?.engine || options.engine || 'edge'
          const autoOpId = crypto.randomUUID()
          const autoDrafts = Array.isArray(recastEntry.roleDraftChoices) ? recastEntry.roleDraftChoices : []
          void (async () => {
            try {
              const candReview = await fetchCastReview({
                chapter: value.id,
                engine: effectiveEngine,
                mode: 'multi',
                candidateVersionId: summary.versionId,
                operationId: autoOpId,
                ...(autoDrafts.length ? { draftChoices: autoDrafts } : {}),
              })
              const needsManualReview = Boolean(
                !candReview
                || candReview.requiresReview
                || candReview.required
                || candReview.blocked
                || candReview.synthBlock
                || candReview.costPlan?.requiresConfirmation
                || (Array.isArray(candReview.draftChoices) && candReview.draftChoices.length > 0)
                || (Array.isArray(candReview.droppedRoleIds) && candReview.droppedRoleIds.length > 0),
              )
              if (needsManualReview) {
                const curRec = pendingRecastRef.current.get(value.id)
                if (!curRec || curRec.castOpId !== recastEntry.castOpId) return
                const alreadyNotified = curRec.fallbackNotifiedForVersion === summary.versionId
                pendingRecastRef.current.set(value.id, {
                  ...curRec,
                  autoAdopt: false,
                  preAuth: boundPreAuth,
                  roleDraftChoices: Array.isArray(candReview?.draftChoices) ? candReview.draftChoices : autoDrafts,
                  fallbackNotifiedForVersion: summary.versionId,
                  book: value.book,
                })
                if (!alreadyNotified && life.current && active.current?.view?.id === value.id) {
                  flashNotice(deferText(() => t('新剧本已准备好，请先核对配音')))
                }
                return
              }
              const res = await submitReplacement(value.id, {
                mode: 'multi',
                engine: effectiveEngine,
                operationId: candReview.operationId || autoOpId,
                candidateVersionId: summary.versionId,
                candidateReviewConfirmation: candReview.candidateReviewProof ?? null,
                listen: otherChapPlaying ? false : Boolean(recastEntry.auto),
                confirmKind: 'adopt',
                preAuthorizedOldAudio: boundPreAuth,
                isAutoPath: true,
                targetChapter: value,
              })
              if (res?.ok) {
                const curRec = pendingRecastRef.current.get(value.id)
                if (curRec && curRec.castOpId === recastEntry.castOpId) pendingRecastRef.current.delete(value.id)
                return
              }
              const curRec = pendingRecastRef.current.get(value.id)
              if (!curRec || curRec.castOpId !== recastEntry.castOpId) return
              const alreadyNotified = curRec.fallbackNotifiedForVersion === summary.versionId
              pendingRecastRef.current.set(value.id, {
                ...curRec,
                autoAdopt: false,
                preAuth: boundPreAuth,
                fallbackNotifiedForVersion: summary.versionId,
                book: value.book,
              })
              if (!alreadyNotified && life.current && active.current?.view?.id === value.id) {
                flashNotice(deferText(() => t('新剧本已就绪，请先核对差异后再采用')))
              }
            } catch {
              const curRec = pendingRecastRef.current.get(value.id)
              if (!curRec || curRec.castOpId !== recastEntry.castOpId) return
              const alreadyNotified = curRec.fallbackNotifiedForVersion === summary.versionId
              pendingRecastRef.current.set(value.id, {
                ...curRec,
                autoAdopt: false,
                preAuth: boundPreAuth,
                fallbackNotifiedForVersion: summary.versionId,
                book: value.book,
              })
              if (!alreadyNotified && life.current && active.current?.view?.id === value.id) {
                flashNotice(deferText(() => t('新剧本已准备好，请先核对配音')))
              }
            } finally {
              adoptInFlightRef.current.delete(adoptKey)
              autoAdoptInFlightRef.current.delete(adoptKey)
            }
          })()
        }
      }
    } else if (recastEntry?.autoAdopt && summary?.versionId && !activeJob(value.operation)) {
      // 缺有效预授权、来源不匹配、版本变化或存在手改：退出自动路径并保留候选供手动复核
      const alreadyNotified = recastEntry.fallbackNotifiedForVersion === summary.versionId
      pendingRecastRef.current.set(value.id, {
        ...recastEntry,
        autoAdopt: false,
        ...(recastEntry.preAuth ? { preAuth: { ...recastEntry.preAuth, consumed: true } } : {}),
        fallbackNotifiedForVersion: summary.versionId,
        book: value.book,
      })
      if (!alreadyNotified) {
        flashNotice(deferText(() => t('检测到章节有未保存修改或内容变化，新剧本已就绪，请核对后手动采用')))
      }
    }
    const rolePending = value.book ? pendingRoleBooksRef.current.get(value.book) : null
    if (rolePending && !autoRoleSaveInFlightRef.current.has(value.book) && !bgSaveInFlightRef.current.has(`book:${value.book}`)) {
      if (!memory.roles.has(value.book)) {
        markPendingRoleBook(value.book, false)
      } else {
        const activeRunningOrQueued = activeBooksRef.current !== null
          ? activeBooksRef.current.has(value.book)
          : (countsRef.current === null || ((countsRef.current.running ?? 0) + (countsRef.current.queued ?? 0)) > 0)
        const nowSig = currentCountsSig()
        if (!activeRunningOrQueued && !(rolePending.blockedCountsSig && rolePending.blockedCountsSig === nowSig) && !busyRef.current.has('save:' + value.id)) {
          autoRoleSaveInFlightRef.current.add(value.book)
          let cancelledPaused = false
          void save(value, { autoFlush: true, rolesOnlyFlush: true, silentDeferNotice: true, onCancelledPaused: () => { cancelledPaused = true } })
            .then(saved => {
              if (!saved) {
                if (pendingRoleBooksRef.current.has(value.book)) {
                  markPendingRoleBook(value.book, { blockedCountsSig: currentCountsSig() })
                }
                return
              }
              markPendingRoleBook(value.book, false)
              if (life.current && !cancelledPaused) {
                flashNotice(deferText(() => t('暂存的修改已保存')))
              }
            })
            .catch(err => {
              markPendingRoleBook(value.book, false)
              if (life.current) errors(err)
            })
            .finally(() => {
              autoRoleSaveInFlightRef.current.delete(value.book)
            })
        }
      }
    }
    const pendingEntry = pendingSaveRef.current.get(value.id)
    if (
      pendingEntry
      && !autoSaveInFlightRef.current.has(value.id)
      && !bgSaveInFlightRef.current.has(`chapter:${value.id}`)
      && !['queued', 'running'].includes(value.operation?.state)
    ) {
      if (value.operation?.state === 'paused' && hasOpFaultState(value.operation)) return
      const bodyDraft = memory.drafts.get(value.id)
      const script = memory.scripts.get(value.id)
      if (!hasBodyEdit(bodyDraft) && !script) {
        markPendingSave(value.id, false)
        return
      }
      if (!hasBodyEdit(bodyDraft) && isScriptStaleFor(script, value)) {
        markPendingSave(value.id, false)
        flashNotice(deferText(() => t('本章剧本已更新，请核对或恢复台词草稿后再保存')))
        return
      }
      if (busyRef.current.has('save:' + value.id)) return
      autoSaveInFlightRef.current.add(value.id)
      const wasPaused = value.operation?.state === 'paused'
      const hadReadyAudio = Boolean(value.media?.some(part => part?.ready))
      let cancelledPaused = false
      void save(value, { autoFlush: true, onCancelledPaused: () => { cancelledPaused = true } })
        .then(saved => {
          if (saved?.needsConfirm) {
            markPendingSave(value.id, false)
            if (life.current) flashNotice(deferText(() => t('正文已改动，请点击保存并确认新正文')))
            return
          }
          if (!saved) return
          markPendingSave(value.id, false)
          if (life.current && !wasPaused && !cancelledPaused) {
            if (hadReadyAudio && active.current?.view?.id === value.id) {
              flashNotice({
                text: deferText(() => t('暂存的修改已保存')),
                label: t('更新音频'),
                run: () => { void startListeningProduction() },
              })
            } else {
              flashNotice(deferText(() => t('暂存的修改已保存')))
            }
          }
        })
        .catch(err => {
          if (life.current) errors(err)
        })
        .finally(() => {
          autoSaveInFlightRef.current.delete(value.id)
        })
    }
  }

  function checkedPlaybackRev(expected, fresh) {
    // No local position writes can advance the revision while the switch barrier is held.
    if (fresh && Number.isSafeInteger(expected) && fresh.playbackRev !== expected) {
      throw new Error('PLAYBACK_CONFLICT')
    }
    return expected ?? fresh?.playbackRev ?? null
  }

  async function refresh(signal, pin, takeFocus = false, guard = null, { deferPlayerBind = false, switchRev = null } = {}) {
    const target = active.current
    if (!target) return
    if (signal && target.adopting) return
    if (typeof guard === 'function' && !guard()) return null
    const order = ++viewOrder.current
    const liveOpts = memory.options ?? optionsRef.current ?? options
    const bgPolicy = listenPolicyRef.current.get(target.view.id) ?? null
    const requestedPin = typeof pin === 'string' && pin
      ? pin
      : (target.pin ?? (bgPolicy?.mode === 'background' ? bgPolicy.pinnedJobId : undefined))
    const params = {
      id: target.view.id,
      job: requestedPin,
      ...(liveOpts?.engine ? { engine: liveOpts.engine } : {}),
      ...(liveOpts?.mode ? { mode: liveOpts.mode } : {}),
    }
    const adopting = deferPlayerBind ? false : (Boolean(pin) || takeFocus)
    if (adopting) target.adopting = order
    try {
      let value = await get(signal ? 'chapter/progress' : 'chapter', params, signal)
      if (deferPlayerBind) checkedPlaybackRev(switchRev, value)
      if (signal) {
        const curAltRev = target.view.alternateComplete?.id
          ? `${target.view.alternateComplete.id}:${target.view.alternateComplete.completedAt ?? 0}`
          : null
        const changed = ['rev', 'rolesRev', 'editorialResultJob', 'cleanPreviewJob'].some(key => target.view[key] !== value[key])
          || target.view.playbackJob?.id !== value.playbackJob?.id
          || curAltRev !== (value.alternateRev ?? null)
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
      const curOptsNow = memory.options ?? optionsRef.current ?? options
      if ((liveOpts?.mode && curOptsNow?.mode && liveOpts.mode !== curOptsNow.mode)
        || (liveOpts?.engine && curOptsNow?.engine && liveOpts.engine !== curOptsNow.engine)) return null
      if (typeof guard === 'function' && !guard()) return null
      target.applied = order
      const activeLt = listenTargetRef.current.get(target.view.id)
      if (activeLt?.jobId) {
        if (value.operation?.id === activeLt.jobId) {
          if (['failed', 'cancelled'].includes(value.operation.state)) {
            if (activeLt.auto || activeLt.switching) {
              listenTargetRef.current.set(target.view.id, { ...activeLt, auto: false, switching: false, seenOp: true, missedOpCount: 0 })
              bumpListenTargetRev(n => n + 1)
            }
          } else if (!activeLt.seenOp || activeLt.missedOpCount) {
            listenTargetRef.current.set(target.view.id, { ...activeLt, seenOp: true, missedOpCount: 0 })
          }
        } else if (value.playbackJob?.id !== activeLt.jobId && activeLt.auto) {
          const nextMissed = (activeLt.missedOpCount ?? 0) + 1
          if (activeLt.seenOp || nextMissed >= 3) {
            listenTargetRef.current.set(target.view.id, { ...activeLt, auto: false, missedOpCount: nextMissed })
            bumpListenTargetRev(n => n + 1)
          } else {
            listenTargetRef.current.set(target.view.id, { ...activeLt, missedOpCount: nextMissed })
          }
        }
      }
      const hasReadyMediaNow = Boolean(value.media?.some(p => p?.ready))
      const policyPinned = Boolean(bgPolicy?.mode === 'background' && bgPolicy.pinnedJobId && params.job === bgPolicy.pinnedJobId)
      const keepOldNow = Boolean((activeLt?.kind === 'keepOld' || policyPinned) && hasReadyMediaNow)
      if (policyPinned && value.playbackJob?.id !== bgPolicy.pinnedJobId) {
        setListenPolicy(target.view.id, null)
      }
      if (!keepOldNow && target.pinOlder && !['queued', 'running', 'paused'].includes(value.operation?.state) && !value.playback?.pinnedAt && value.playback?.pinMode !== 'explicit') {
        target.pinOlder = null
        params.job = undefined
        value = await get('chapter', { id: target.view.id, ...(liveOpts?.engine ? { engine: liveOpts.engine } : {}), ...(liveOpts?.mode ? { mode: liveOpts.mode } : {}) }, signal)
        if (!life.current || active.current !== target || signal?.aborted || order < (target.applied ?? 0) ||
          (target.adopting && order < target.adopting)) return
      } else if (!keepOldNow && params.job && !target.pinOlder && !value.playback?.pinnedAt && value.playback?.pinMode !== 'explicit' && value.operation?.purpose === 'generate' &&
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
      if (typeof guard === 'function' && !guard()) return null
      target.pin = params.job
      const prevOpBeforeUpdate = target.view?.operation ?? null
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
      const livePolicyNow = listenPolicyRef.current.get(value.id) ?? null
      const decision = decideTrack({
        chapterId: value.id,
        value,
        snapshot: snapNow,
        listenTarget: listenTargetRef.current.get(value.id) ?? null,
        policy: livePolicyNow,
        autoFollowJobId: target.autoFollowJobId,
        preferImmediateSwap: target.preferImmediateSwap,
      })
      if (!quiet) {
        setChapter(value)
        const pb = value.playbackJob
        const pbUsable = pb?.state === 'completed' || (pb?.state === 'partial' && value.media?.some(p => p.ready))
        const wantsAutoFollow = Boolean(target.preferImmediateSwap || (target.autoFollowJobId && pb?.id === target.autoFollowJobId))
        if (decision.allowSwap && wantsAutoFollow && pb?.id && pb.id !== snapNow.job && pbUsable) {
          target.preferImmediateSwap = false
          target.autoFollowJobId = null
          target.autoFollowRetake = false
        }
        const activeIntent = listenIntentRef.current.get()
        const skipEarlyReplacementBind = Boolean(
          !snapNow.job
          && !adopting
          && activeIntent
          && activeIntent.chapterId === value.id
          && activeIntent.jobId
          && value.playbackJob?.id === activeIntent.jobId
          && !value.media?.some(p => p?.ready),
        )
        if (!deferPlayerBind) {
          player.update(value, adopting || (!snapNow.job && !skipEarlyReplacementBind), {
            immediateSwap: decision.immediateSwap,
            invalidate: retakeInvalidated,
            allowSwap: decision.allowSwap,
          })
        }
      }
      const pKey = pauseNoticeKey(value?.operation)
      if (pKey && !seenPausedRef.current.has(pKey)) {
        seenPausedRef.current.add(pKey)
        pausedBaselineRef.current?.add(value.operation.id)
        presentPauseNotice(value.operation)
      }
      const nextOp = value?.operation ?? null
      const contForChapter = continuationsRef.current.get(value.id) ?? null
      const castJustCompleted = Boolean(
        nextOp?.purpose === 'cast'
        && nextOp.state === 'completed'
        && !nextOp.candidateMode
        && !(contForChapter?.candidateMode === true)
        && !(value?.editorialCandidateSummary?.versionId && value?.editorialCandidateSummary?.jobId === nextOp.id)
        && !(value?.editorial?.gaps?.length)
        && prevOpBeforeUpdate?.id === nextOp.id
        && ['queued', 'running', 'paused'].includes(prevOpBeforeUpdate.state),
      )
      const awaitingNonCandidateReady = Boolean(
        contForChapter?.phase === 'awaiting_candidate'
        && !contForChapter.candidateMode
        && contForChapter.castJobId
        && !activeJob(nextOp)
        && value?.editorial?.cast === true
        && !(value?.editorial?.gaps?.length)
        && (value?.editorial?.resultJob === contForChapter.castJobId || (nextOp?.id === contForChapter.castJobId && nextOp.state === 'completed')),
      )
      if (castJustCompleted || awaitingNonCandidateReady) {
        const completedCastId = castJustCompleted ? nextOp.id : contForChapter.castJobId
        const castKey = `${value.id}:${completedCastId}`
        if (!handledCastCompleteRef.current.has(castKey)) {
          handledCastCompleteRef.current.add(castKey)
          void continueAfterEditorialReady(value.id, value, { castJobId: completedCastId, castKey })
            .catch(err => {
              handledCastCompleteRef.current.delete(castKey)
              if (!life.current) return
              setChapterCastReview(value.id, {
                open: false,
                chapterId: value.id,
                bookId: value.book ?? '',
                review: null,
                error: err?.message || 'SERVICE_UNAVAILABLE',
              })
            })
        }
      }
      maybeFlushPendingChapterWork(value)
      const pendingLt = listenTargetRef.current.get(value.id)
      if (decision.follow && pendingLt?.auto && pendingLt.jobId === decision.follow.jobId) {
        const snapLt = player.getSnapshot()
        const oldJobId = snapLt.chapter === value.id ? snapLt.job : (value.playbackJob?.id ?? null)
        if (decision.follow.at === 'sentenceEnd') {
          if (!sentenceSwapCleanupRef.current) {
            const startN = snapLt.n
            const unsub = player.subscribe(() => {
              const cur = player.getSnapshot()
              const isLastEnded = Boolean(
                cur.chapter === value.id
                && cur.job === oldJobId
                && cur.phase === 'ended'
                && cur.n >= Math.max(0, (cur.segments?.length ?? 1) - 1),
              )
              if (cur.chapter !== value.id || cur.job !== oldJobId || (!['playing', 'buffering'].includes(cur.phase) && !isLastEnded)) {
                unsub()
                sentenceSwapCleanupRef.current = null
                return
              }
              if (cur.n !== startN || isLastEnded) {
                const lt = listenTargetRef.current.get(value.id)
                if (!lt?.auto || lt.jobId !== decision.follow.jobId) {
                  unsub()
                  sentenceSwapCleanupRef.current = null
                  return
                }
                const curOp = active.current?.view?.operation
                const oldRevNow = lt.oldRev ?? active.current?.view?.playbackJob?.rev ?? null
                if (curOp?.id === decision.follow.jobId && oldRevNow !== null && curOp?.rev != null && curOp.rev !== oldRevNow) {
                  listenTargetRef.current.set(value.id, { ...lt, auto: false })
                  bumpListenTargetRev(n => n + 1)
                  unsub()
                  sentenceSwapCleanupRef.current = null
                  return
                }
                const curLiveParts = curOp?.id === decision.follow.jobId ? extractOpLiveParts(curOp) : []
                const curCompleted = curOp?.id === decision.follow.jobId && curOp?.state === 'completed'
                const nextSegStart = isLastEnded
                  ? 0
                  : (Number.isFinite(cur.segments?.[cur.n]?.start) ? cur.segments[cur.n].start : 0)
                if (!bufferGateReady({ liveParts: curLiveParts, fromChar: nextSegStart, completed: curCompleted, requireExactBoundary: !isLastEnded })) {
                  if (isLastEnded) {
                    listenTargetRef.current.set(value.id, { ...lt, start: 0 })
                    bumpListenTargetRev(n => n + 1)
                    unsub()
                    sentenceSwapCleanupRef.current = null
                  }
                  return
                }
                unsub()
                sentenceSwapCleanupRef.current = null
                const switchToken = ++switchTokenSeqRef.current
                listenTargetRef.current.set(value.id, { ...lt, auto: false, switching: switchToken })
                bumpListenTargetRev(n => n + 1)
                void listenNewVersion({ at: isLastEnded ? 'start' : 'current', jobId: decision.follow.jobId, switchToken, autoTriggered: true })
              }
            })
            sentenceSwapCleanupRef.current = unsub
          }
        } else {
          const switchToken = ++switchTokenSeqRef.current
          listenTargetRef.current.set(value.id, { ...pendingLt, auto: false, switching: switchToken, oldJobId })
          bumpListenTargetRev(n => n + 1)
          void listenNewVersion({ at: decision.follow.at, jobId: decision.follow.jobId, switchToken, autoTriggered: true })
        }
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
    if (!target?.view?.id || typeof id !== 'string' || !id) return
    const targetId = target.view.id
    const prevPinOlder = target.pinOlder
    target.pinOlder = id
    const res = await pinPlaybackJob(id, { preservePolicy: true })
    if (res && res.ok !== false && res.reason !== 'stale' && active.current?.view?.id === targetId) {
      setListenPolicy(targetId, { mode: 'background', pinnedJobId: id })
    } else if (active.current === target && target.pinOlder === id) {
      target.pinOlder = prevPinOlder
    }
    return res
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
    if (!life.current || !target) return
    const isCurrent = active.current?.view?.id === target.id
    let fresh
    try {
      fresh = isCurrent
        ? await refresh(undefined, target?.pin)
        : await get('chapter', { id: target.id })
    }
    catch (error) { errors(error); return }
    if (!fresh || !life.current) return
    // Only a text draft can move onto the new version. A script draft belongs to
    // the old text and would conflict again on every save, so it is only offered
    // for copying.
    const conflictKey = target?.id ?? 'new'
    const canRebase = memory.drafts.has(conflictKey) && !memory.scripts.has(conflictKey)
    const choice = await decide(canRebase ? {
      title: deferText(() => t('章节版本已变化')),
      text: deferText(() => t('可以载入最新版本并保留你的草稿，检查后再保存；或先复制草稿。')),
      choices: [['rebase', deferText(() => t('载入最新并保留草稿'))], ['copy', deferText(() => t('复制草稿'))], [null, deferText(() => t('暂不保存'))]],
    } : {
      title: deferText(() => t('章节版本已变化')),
      text: deferText(() => memory.scripts.has(conflictKey)
        ? t('台词修改基于旧版本，不能直接套用到新版本。可以先复制草稿，放弃台词修改后再重新调整。')
        : t('最新版本已载入。可以先复制草稿，再重新修改。')),
      choices: [['copy', deferText(() => t('复制草稿'))], [null, deferText(() => t('暂不保存'))]],
    })
    if (!life.current) return
    if (choice === 'rebase') {
      if (rebaseDraft(chapterBase(fresh), conflictKey)) flashNotice(deferText(() => t('已载入最新版本，请检查后再次保存')))
      return
    }
    if (choice === 'copy') {
      const bodyDraft = memory.drafts.get(conflictKey) ?? {}
      const script = memory.scripts.get(conflictKey)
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
  async function stopBlockingTasks(details, { offerContinue = false, preconfirmed = false, allowBook = false, skipConfirm = false } = {}) {
    if (!details?.total) return null
    const scope = details.chapter ? { chapter: details.chapter } : { book: details.book }
    const count = details.total
    const listed = details.jobs ?? []
    const dangerous = isDangerousPausedBlock(details)
    if (details.hasUncertain) {
      const checkChoice = await decide({
        title: deferText(() => t('先停止相关任务？')),
        text: deferText(() => t('相关任务可能仍有 AI 进度或用量待确认。停止后可能需要重新处理，已生成音频会保留。')),
        choices: [
          ['queue', deferText(() => t('查看待核对任务'))],
          [null, deferText(() => t('返回'))],
        ],
      })
      if (checkChoice === 'queue') {
        setQueueScope({ book: details.book ?? null })
        setPage('queue')
      }
      return null
    }
    const waitingOnly = !dangerous && !details.hasUncertain && !details.scopeChanged && listed.length === count
      && listed.every(job => (job.state === 'paused' || job.state === 'queued') && !hasOpFaultState(job))
    let choice = 'stop'
    if (!((skipConfirm && !dangerous && !details.hasUncertain && !details.scopeChanged) || (preconfirmed && waitingOnly && (allowBook || details.chapter)))) choice = await decide({
      title: deferText(() => t('先停止相关任务？')),
      text: deferText(() => dangerous
        ? t('相关任务可能仍有 AI 进度或用量待确认。停止后可能需要重新处理，已生成音频会保留。')
        : (details.chapter
            ? t('本章还有 {count} 个制作任务未结束（含暂停的）。保存前需要先停止它们；已合成的音频会保留，重新制作时直接复用，正在进行的 AI 清洗或编剧会从头开始。', { count })
            : t('书中还有 {count} 个任务未结束（含暂停的）。修改角色或音色会影响全书，需要先停止这些任务；已合成的音频会保留，重新制作时直接复用，正在进行的 AI 清洗或编剧会从头开始。', { count }))),
      choices: [
        ...(details.chapter && offerContinue ? [['continue', deferText(() => t('停止任务，保存并继续制作'))]] : []),
        ['stop', deferText(() => details.chapter ? t('停止任务并保存') : t('停止这些任务并保存'))],
        [null, deferText(() => t('返回'))],
      ],
    })
    if (!choice) return null
    // The displayed list may be truncated. Never expand a save decision to a book-wide cancel.
    const jobs = details.blockingJobs
    if (!Array.isArray(jobs) || jobs.length !== count || new Set(jobs.map(j => j.id)).size !== count) {
      throw new Error('JOB_STATE_CHANGED')
    }
    const activeJobs = jobs.filter(j => j.state === 'queued' || j.state === 'running')
    const paused = jobs.filter(j => j.state === 'paused' || j.state === 'partial')
    if (activeJobs.length + paused.length !== count || (paused.length && paused.length !== details.pausedJobsSnapshot?.length)) {
      throw new Error('JOB_STATE_CHANGED')
    }
    if (activeJobs.length) {
      const result = await post('jobs/action', {
        action: 'bulk', mode: 'cancel', scope, ids: activeJobs.map(j => j.id), blockingJobs: activeJobs,
      })
      // The host waits for running jobs to settle. Paused jobs are cancelled in the save transaction.
      if (result.applied !== activeJobs.length || result.failed || result.skipped) throw new Error('JOB_STATE_CHANGED')
    }
    const stopped = jobs.filter(job => job.purpose === 'generate' && job.chapter)
    return { choice, stopped, allowCancelPaused: paused.length > 0 }
  }

  async function save(target = active.current?.view, { fromGenerate = false, preconfirmed = false, forceStop = false, autoBookTitle = '', autoFlush = false, includeRoles = false, skipRoles = false, rolesOnlyFlush = false, silentDeferNotice = false, onCancelledPaused = null } = {}) {
    let dropScriptConfirmed = Boolean(target?.id && pendingSaveRef.current.get(target.id)?.dropScript)
    const saveOpts = {
      autoBookTitle,
      autoFlush,
      includeRoles,
      skipRoles,
      rolesOnlyFlush,
      confirmedDropScript: dropScriptConfirmed,
      onDropScriptConfirmed: value => { dropScriptConfirmed = Boolean(value) },
    }
    try {
      const saved = await saveOnce(target, saveOpts)
      if (saved && !saved.needsConfirm && target?.id && !rolesOnlyFlush) markPendingSave(target.id, false)
      return saved
    }
    catch (error) {
      if (error?.message !== 'TASKS_BLOCK_SAVE' || !target) throw error
      const details = error.details ?? {}
      const listed = Array.isArray(details.jobs) ? details.jobs : []
      const allListed = listed.length > 0 && listed.length === details.total
      const liveOp = active.current?.view?.id === target.id ? active.current.view.operation : target.operation
      const opHasFault = hasOpFaultState(liveOp)
      const allPaused = allListed && listed.every(job => job.state === 'paused')
      const allCleanPaused = isCleanPausedBlock(details, liveOp, true)
      const allActiveGen = Boolean(details.chapter) && (typeof details.allActiveGenerate === 'boolean'
        ? details.allActiveGenerate
        : (allListed && listed.every(job => !job.uncertain && ['queued', 'running'].includes(job.state) && (job.purpose ?? 'generate') === 'generate')))
      const roleDraftNow = target.book ? memory.roles.get(target.book) : null
      const roleEditDeferrable = !details.chapter && Boolean(roleDraftNow) && [...roleDraftNow.patches.values()].every(item => !item?.create) && (typeof details.allRoleDeferrable === 'boolean'
        ? details.allRoleDeferrable
        : (allListed && listed.every(job => ['queued', 'running', 'paused'].includes(job.state))))
      const allChapterGenOrPaused = Boolean(details.chapter) && !liveOp?.uncertain && !details.hasUncertain && (typeof details.allGenerateOrPaused === 'boolean'
        ? details.allGenerateOrPaused
        : (allListed && listed.every(job => !job.uncertain && (job.state === 'paused' || (['queued', 'running'].includes(job.state) && (job.purpose ?? 'generate') === 'generate')))))
      if (isSafeSynthPausedBlock(details) && !forceStop) {
        const saved = await saveOnce(target, { ...saveOpts, confirmedDropScript: dropScriptConfirmed,
          pauseApproval: { allowCancelPaused: 'safe-synth', ...pausedConfirmArgs(details) } })
        if (saved && !saved.needsConfirm) {
          if (!rolesOnlyFlush) markPendingSave(target.id, false)
          onCancelledPaused?.()
          const autoCnt = Number(saved.autoCancelledPausedCount) || details.pausedJobIds?.length || 1
          flashNotice(deferText(() => t('已清理 {count} 个已暂停的旧制作任务并保存，已合成音频已保留', { count: autoCnt })))
        }
        return saved
      }
      if (allCleanPaused && !forceStop) {
        const saved = await saveOnce(target, { ...saveOpts, confirmedDropScript: dropScriptConfirmed,
          pauseApproval: { allowCancelPaused: 'clean', ...pausedConfirmArgs(details) } })
        if (saved && !saved.needsConfirm) {
          if (!rolesOnlyFlush) markPendingSave(target.id, false)
          onCancelledPaused?.()
          flashNotice(deferText(() => t('已取消暂停中的制作任务并保存修改，已合成的音频会在重新制作时复用')))
        }
        return saved
      }
      if (!fromGenerate && !forceStop && roleEditDeferrable) {
        const hasChapEdit = !rolesOnlyFlush && (hasBodyEdit(memory.drafts.get(target.id)) || Boolean(memory.scripts.get(target.id)))
        const blocksSelf = Boolean(details.blocksSelfChapter) || listed.some(j => j?.chapter === target.id) || ['queued', 'running', 'paused'].includes(liveOp?.state)
        if (hasChapEdit && !blocksSelf) {
          const savedChap = await saveOnce(target, { ...saveOpts, skipRoles: true, confirmedDropScript: dropScriptConfirmed })
          if (savedChap && !savedChap.needsConfirm) markPendingSave(target.id, false)
          markPendingRoleBook(target.book, { blockedCountsSig: currentCountsSig() })
          if (!silentDeferNotice && !autoFlush && savedChap && !savedChap.needsConfirm) {
            flashNotice(deferText(() => t('本章修改已保存；有其他章节正在制作，角色修改已暂存')))
          }
          return null
        }
        if (hasChapEdit && blocksSelf) {
          markPendingSave(target.id, { dropScript: dropScriptConfirmed, book: target.book })
        }
        markPendingRoleBook(target.book, { blockedCountsSig: currentCountsSig() })
        if (!silentDeferNotice && !autoFlush) flashNotice(deferText(() => t('有章节正在制作，角色修改已暂存，任务结束后可点击保存')))
        return null
      }
      if (!fromGenerate && !forceStop && (allActiveGen || (details.chapter && allPaused && opHasFault))) {
        markPendingSave(target.id, { dropScript: dropScriptConfirmed, book: target.book })
        if (!silentDeferNotice && active.current?.view?.id !== target.id) {
          flashNotice(deferText(() => t('修改已暂存，本章制作结束后会自动应用')))
        }
        return null
      }
      const skipConfirm = Boolean(forceStop && allChapterGenOrPaused)
      const decision = await stopBlockingTasks(details, { offerContinue: !fromGenerate, preconfirmed, skipConfirm })
      if (!decision) throw error
      const saved = await saveOnce(target, { ...saveOpts, confirmedDropScript: dropScriptConfirmed,
        pauseApproval: decision.allowCancelPaused ? { allowCancelPaused: true, ...pausedConfirmArgs(details) } : null })
      if (saved && !saved.needsConfirm) {
        if (!rolesOnlyFlush) markPendingSave(target.id, false)
        if (skipConfirm) {
          flashNotice(deferText(() => t('已停止当前制作并保存修改，已合成的音频会在更新时复用')))
        } else if (decision.choice === 'continue') {
          const job = listed.find(item => item.purpose === 'generate') ?? listed[0]
          setTimeout(() => { void generate('generate', false, '', { clean: false, ...jobEngine(job) }) }, 0)
        } else if (decision.stopped?.length) offerRejoin(decision.stopped)
      }
      return saved
    }
  }

  async function saveOnce(target = active.current?.view, { autoBookTitle = '', autoFlush = false, includeRoles = false, skipRoles = false, rolesOnlyFlush = false, confirmedDropScript = false, onDropScriptConfirmed = null, pauseApproval = null } = {}) {
    const key = target?.id ?? 'new'
    const bodyDraft = rolesOnlyFlush ? undefined : memory.drafts.get(key)
    const script = rolesOnlyFlush ? undefined : memory.scripts.get(key)
    const scriptStale = isScriptStaleFor(script, target)
    const activeScript = scriptStale ? null : script
    const roles = (skipRoles || (autoFlush && !includeRoles && !rolesOnlyFlush)) ? null : (target && memory.roles.get(target.book))
    const requestKey = 'save:' + key
    const savedChapter = !target && creation?.savedChapter
    if (!savedChapter && !memory.operations.has(requestKey) && !bodyDraft && !activeScript && !roles) return target
    if (busyRef.current.has(requestKey)) return
    busyRef.current.add(requestKey); repaint()
    const mutexKeys = roles && target?.book ? [`chapter:${key}`, `book:${target.book}`] : [`chapter:${key}`]
    return saveMutexRef.current.runExclusive(mutexKeys, async () => {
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
          if (confirmedDropScript) {
            dropScript = true
          } else if (autoFlush) {
            return { needsConfirm: true }
          } else {
            const choice = await decide({ title: deferText(() => t('保存新正文？')), text: deferText(() => t('保存后需要重新检查清洗结果和台词。之前生成的音频仍可播放。')),
              choices: [['save', deferText(() => t('保存新正文'))], [null, deferText(() => t('返回编辑'))]] })
            if (!choice) return
            dropScript = true
            onDropScriptConfirmed?.(true)
          }
        }
        const live = chapterBase(target)
        const base = bodyDraft?.base ?? (dropScript ? null : activeScript?.base) ?? live
        if (target && (base.rev !== live.rev || base.editorialResultJob !== live.editorialResultJob ||
          (activeScript && !dropScript && (activeScript.base.rev !== live.rev || activeScript.base.editorialResultJob !== live.editorialResultJob)))) throw new Error('VERSION_CONFLICT')
      }
      const beforeBase = target ? chapterBase(target) : null
      const prevSessionKey = sessionDraftKey(target, key)
      const winId = draftWindowId()
      const prevTargetRevKey = target?.id && winId
        ? draftKey({ profile: 'local', windowId: winId, book: target.book ?? book ?? '', chapter: target.id, base: String(target.rev ?? '') })
        : null
      const result = await operation(requestKey, 'production/save', {
        body: { ...pauseApproval, id: target?.id, book: target?.book ?? appendBook?.id, base: chapterBase(target), patch: {
          bookTitle: !target && !appendBook ? resolvedNewBookTitle : undefined,
          title: bodyDraft?.title, text: bodyDraft?.text, editorial: dropScript ? undefined : activeScript ?? undefined,
          roles: roles ? [...roles.patches.values()] : [],
        } },
        snapshot: { bodyDraft, script: activeScript, roles },
      })
      const committed = result.result
      const snapshot = result.snapshot
      if (rolesOnlyFlush && target?.book && beforeBase) {
        const draftChapterIds = new Set([...memory.drafts.keys(), ...memory.scripts.keys()])
        for (const cid of draftChapterIds) {
          const d = memory.drafts.get(cid)
          const s = memory.scripts.get(cid)
          if (cid === key || d?.book === committed.book || s?.book === committed.book) {
            liftDraftBases(cid, beforeBase, committed)
          }
        }
      }
      if (!rolesOnlyFlush) {
        const later = memory.drafts.get(key)
        if (later === snapshot.bodyDraft) memory.drafts.delete(key)
        else if (later) {
          memory.drafts.delete(key)
          memory.drafts.set(committed.id, { ...later, base: chapterBase(committed) })
        }
        if (memory.scripts.get(key) === snapshot.script) memory.scripts.delete(key)
      }
      if (snapshot.roles && memory.roles.get(committed.book) === snapshot.roles) {
        memory.roles.delete(committed.book)
        markPendingRoleBook(committed.book, false)
        dismissPendingAttention(`book:${committed.book}`)
        clearBookRoleDrafts(committed.book)
      }
      if (!rolesOnlyFlush && committed?.id) dismissPendingAttention(`chapter:${committed.id}`)
      for (const timerKey of [key, committed.id]) {
        const timer = draftTimers.current.get(timerKey)
        if (timer) clearTimeout(timer)
        draftTimers.current.delete(timerKey)
      }
      if (prevSessionKey) clearDraft(prevSessionKey)
      if (prevTargetRevKey && prevTargetRevKey !== prevSessionKey) clearDraft(prevTargetRevKey)
      if (key !== committed.id) forgetSessionDraft(key, target ?? committed)
      const hasRemainingDraft = memory.drafts.has(committed.id) || memory.scripts.has(committed.id) || (committed.book && memory.roles.has(committed.book))
      if (hasRemainingDraft) persistSessionDraft(committed.id, committed)
      else forgetSessionDraft(committed.id, committed)
      if (!target) showCreation({ book: appendBook, savedChapter: committed.id })
      if (life.current) {
        setBlocked(null); setError('')
        changeShelf(n => n + 1)
        try {
          if (target) {
            if (active.current?.view?.id === target.id) await refresh()
          } else {
            const value = await get('chapter', { id: committed.id })
            if (life.current) {
              showCreation(null)
              applyChapter(value)
            }
          }
          if (!autoFlush) flashNotice(deferText(() => target ? t('修改已保存') : appendBook ? t('章节已添加') : t('书籍已创建')))
        } catch {
          flashNotice(deferText(() => t('修改已保存，刷新失败。')))
          setError(deferText(() => target ? t('请使用“重新加载”重新读取章节。') : t('内容已保存，请重试打开刚保存的章节。')))
        }
      }
      return committed
    } catch (error) {
      if (error.message === 'VERSION_CONFLICT') {
        if (target?.id) markPendingSave(target.id, false)
        await handleConflict(target)
        return
      }
      throw error
    } finally { busyRef.current.delete(requestKey); repaint() }
    })
  }

  async function leave(targetId, targetBook = null) {
    const current = active.current?.view
    if (targetId && current?.id === targetId) return 'keep'
    const key = current?.id ?? 'new'
    if (memory.operations.has('save:' + key)) {
      setError(deferText(() => current ? t('请先确认保存结果。点击“保存修改”可安全重试。') : t('请回到制作页，点击“确认保存结果”重试。')))
      return null
    }
    const hasUnstagedChapterDraft = (hasBodyEdit(memory.drafts.get(key)) || Boolean(memory.scripts.get(key)))
      && !(current?.id && pendingSaveRef.current.has(current.id))
    const sameBookNav = Boolean(targetId) && (!targetBook || targetBook === current?.book)
    const hasBlockingRoleDraft = Boolean(current?.book && memory.roles.has(current.book))
      && !(sameBookNav && pendingRoleBooksRef.current.has(current.book))
    if (!hasUnstagedChapterDraft && !hasBlockingRoleDraft) return 'keep'
    const choice = await decide({ title: deferText(() => t('保留当前修改？')), text: deferText(() => t('当前正文、台词或书级配音还有未保存的修改。')),
      choices: [['save', deferText(() => t('保存后切换'))], ['discard', deferText(() => t('放弃并切换'))], [null, deferText(() => t('留在当前章'))]] })
    if (choice === 'save') {
      const saved = await save(current, { silentDeferNotice: true })
      const stillHasUnstaged = current?.id
        ? ((hasBodyEdit(memory.drafts.get(current.id)) || Boolean(memory.scripts.get(current.id))) && !pendingSaveRef.current.has(current.id))
        : false
      const stagedAny = Boolean(current?.id && (pendingSaveRef.current.has(current.id) || (current.book && pendingRoleBooksRef.current.has(current.book))))
      if (!saved && !stillHasUnstaged && stagedAny) return 'staged'
      if (!saved) return null
    }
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
      markPendingSave(current.id, false)
      markPendingRoleBook(current.book, false)
      clearBookRoleDrafts(current.book)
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
        else if (!target.new) choice = await leave(id, target.book ?? null)
      }
      if (!choice || !life.current || order !== navOrder.current) return false
      const value = target.new ? null : await get('chapter', { id, job: target.job }, signal)
      if (!life.current || order !== navOrder.current) return false
      // 仅在真正离开原章且本次导航成为最后生效结果时撤销旧章待自动播放意图，避免取消/空书/失败/乱序误清
      if (target.new || (value && value.id !== previous?.id)) {
        listenOrder.current++
        listenIntentRef.current.cancel()
        setListenIntent(null)
      }
      if (choice === 'discard') {
        if (leavingCreation) memory.drafts.delete('new')
        else {
          memory.drafts.delete(previous.id)
          memory.scripts.delete(previous.id)
          memory.roles.delete(previous.book)
          markPendingSave(previous.id, false)
          markPendingRoleBook(previous.book, false)
          clearBookRoleDrafts(previous.book)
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
        if (choice === 'staged') {
          flashNotice(deferText(() => t('上一章修改已暂存，制作结束后自动保存')))
        }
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
    if (changes && Object.hasOwn(changes, 'mode') && (changes.mode === 'reading' || changes.mode === 'multi')) {
      const curChapId = active.current?.view?.id
      if (curChapId) explicitModeByChapterRef.current.set(curChapId, changes.mode)
    }
    if (changes && (Object.hasOwn(changes, 'mode') || Object.hasOwn(changes, 'engine'))) {
      audioPlanFetchedRef.current = ''
      if (active.current?.view) {
        const invalidated = { ...active.current.view, hasCompleteBaseline: null, baselineJobId: null, audioDiff: null, playbackStale: false, accepted: false }
        active.current.view = invalidated
        setChapter(prev => (prev?.id === invalidated.id ? { ...prev, hasCompleteBaseline: null, baselineJobId: null, audioDiff: null, playbackStale: false, accepted: false } : prev))
      }
    }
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
    const targetId = current.id
    const gen = opGenRef.current.current(targetId)
    const seq = ++versionSwitchSeqRef.current
    const switchGuard = () => life.current && seq === versionSwitchSeqRef.current && active.current?.view?.id === targetId && !opGenRef.current.isStale(targetId, gen)
    let barrierToken = null
    let committedServerRev = null
    try {
      let expectedRevision = current.playbackRev
      let position = current.playback ?? null
      if (typeof player?.beginSwitch === 'function') {
        const ticket = await player.beginSwitch(targetId)
        barrierToken = ticket?.token ?? null
        if (ticket?.stale || !switchGuard()) {
          if (barrierToken !== null) { player.abortSwitch?.(barrierToken); barrierToken = null }
          return { ok: false, reason: 'stale' }
        }
        if (Number.isSafeInteger(ticket?.expectedRevision)) expectedRevision = ticket.expectedRevision
        if (ticket?.position) position = ticket.position
      } else if (typeof player?.drainForSwitch === 'function') {
        const drained = await player.drainForSwitch(targetId)
        if (!switchGuard()) return { ok: false, reason: 'stale' }
        if (Number.isSafeInteger(drained?.expectedRevision)) expectedRevision = drained.expectedRevision
        if (drained?.position) position = drained.position
      }
      const switchId = crypto.randomUUID()
      let res
      try {
        res = await post('chapter/switch-mode', {
          id: targetId, switchId,
          mode,
          expectedRevision,
          jobId: current.cachedModes[mode].jobId,
          position,
        })
      } catch (postError) {
        if (barrierToken !== null && postError?.message !== 'PLAYBACK_CONFLICT' && isUnknownSubmitError(postError)) {
          const rec = await get('chapter', { id: targetId }).catch(() => null)
          if (!rec) {
            player.abortSwitch?.(barrierToken, { markConflict: true })
            barrierToken = null
            throw postError
          }
          if (Number.isSafeInteger(expectedRevision) && rec.playbackRev === expectedRevision) {
            player.abortSwitch?.(barrierToken, { playbackRev: rec.playbackRev })
            barrierToken = null
            throw postError
          }
          const matchedSwitch = Number.isSafeInteger(expectedRevision)
            && rec.playbackRev === expectedRevision + 1
            && rec.playback?.switchId === switchId
            && rec.playbackJob?.id === current.cachedModes[mode].jobId
          if (matchedSwitch) {
            res = { ok: true, jobId: current.cachedModes[mode].jobId, playbackRev: rec.playbackRev, reconciled: true }
          } else {
            player.abortSwitch?.(barrierToken, { markConflict: true })
            barrierToken = null
            throw new Error('PLAYBACK_CONFLICT')
          }
        } else {
          throw postError
        }
      }
      if (Number.isSafeInteger(res?.playbackRev)) committedServerRev = res.playbackRev
      if (!switchGuard()) {
        if (barrierToken !== null) {
          player.commitSwitch?.(barrierToken, { chapter: null, playbackRev: committedServerRev, takeFocus: false })
          barrierToken = null
        }
        return { ok: false, reason: 'stale' }
      }
      if (!res?.ok || !res.jobId) {
        if (barrierToken !== null) {
          player.abortSwitch?.(barrierToken, { playbackRev: committedServerRev, hostCommitted: committedServerRev !== null })
          barrierToken = null
        }
        return { ok: true, switched: false }
      }
      setListenPolicy(targetId, null)
      listenTargetRef.current.delete(targetId)
      bumpListenTargetRev(n => n + 1)
      if (active.current?.view?.id === targetId) {
        active.current.pin = res.jobId
        active.current.pinOlder = null
        active.current.preferImmediateSwap = true
      }
      const fresh = await refresh(undefined, res.jobId, barrierToken === null, switchGuard, { deferPlayerBind: barrierToken !== null, switchRev: committedServerRev })
      if (barrierToken !== null) {
        const authRev = checkedPlaybackRev(committedServerRev, fresh)
        if (fresh && switchGuard()) {
          player.commitSwitch?.(barrierToken, { chapter: fresh, playbackRev: authRev, takeFocus: true })
        } else {
          player.commitSwitch?.(barrierToken, { chapter: null, playbackRev: authRev, takeFocus: false })
        }
        barrierToken = null
      }
      if (switchGuard()) {
        flashNotice(deferText(() => t('已切换至已缓存音轨（{mode}，0 消耗）', { mode: t(mode === 'multi' ? '多角色演绎' : '单人朗读') })))
      }
      return { ok: true, switched: true, jobId: res.jobId }
    } catch (error) {
      if (barrierToken !== null) {
        player.abortSwitch?.(barrierToken, {
          playbackRev: committedServerRev,
          hostCommitted: committedServerRev !== null,
          markConflict: error?.message === 'PLAYBACK_CONFLICT',
        })
        barrierToken = null
      }
      if (switchGuard()) errors(error)
      return { ok: false, reason: error?.message === 'PLAYBACK_CONFLICT' ? 'conflict' : 'failed' }
    } finally {
      if (barrierToken !== null) {
        player.abortSwitch?.(barrierToken, { playbackRev: committedServerRev, hostCommitted: committedServerRev !== null })
        barrierToken = null
      }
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
        const pendingChIds = [...pendingSaveRef.current.keys()]
        const data = await get('jobs/page', {
          countsOnly: 1,
          ...(pendingChIds.length ? { checkChapters: pendingChIds.join(',') } : {}),
        }, abort.signal)
        if (abort.signal.aborted) return
        counts = data?.counts ?? {}
        if (Array.isArray(data?.activeBooks)) activeBooksRef.current = new Set(data.activeBooks)
        if (Array.isArray(data?.activeChapters)) activeChaptersRef.current = new Set(data.activeChapters)
        activeChaptersTruncatedRef.current = Boolean(data?.activeChaptersTruncated)
        activeMatchedChaptersRef.current = pendingChIds.length && Array.isArray(data?.activeMatchedChapters)
          ? { queried: new Set(pendingChIds), active: new Set(data.activeMatchedChapters) }
          : null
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
        drainBackgroundSaves()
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
    const isTransientBootError = err => Boolean(
      err
      && err.name !== 'AbortError'
      && (err.message === 'SERVICE_UNAVAILABLE' || err.status === 503 || (err instanceof TypeError && !err.status)),
    )
    const runBootRetry = async (fn, delays = [400, 900]) => {
      let attempt = 0
      for (;;) {
        try { return await fn() }
        catch (err) {
          if (abort.signal.aborted || attempt >= delays.length || !isTransientBootError(err)) throw err
          const waitMs = delays[attempt++]
          await new Promise(resolve => {
            const tmr = setTimeout(resolve, waitMs)
            abort.signal.addEventListener('abort', () => { clearTimeout(tmr); resolve() }, { once: true })
          })
          if (abort.signal.aborted) throw err
        }
      }
    }
    void poll()
    void reloadModels(abort.signal)
    void reloadEngines(abort.signal)
    void runBootRetry(() => get('settings', {}, abort.signal)).then(value => {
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
    void runBootRetry(() => reloadKey()).catch(error => { if (!abort.signal.aborted) errors(error) })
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
      for (const tmr of draftTimers.current.values()) clearTimeout(tmr)
      draftTimers.current.clear()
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
    const {
      showPlan = false,
      batchBook = book,
      listen = false,
      keepDrafts = false,
      preconfirmed = false,
      batchChapters,
      operationId: explicitOperationId = null,
      targetChapterId: explicitTargetId = null,
      targetChapter: explicitTargetChapter = null,
      generation: explicitGen = null,
      ...forced
    } = overrides
    const lockedChapter = batch ? null : (explicitTargetChapter ?? active.current?.view ?? chapter)
    const lockedChapterId = batch ? null : (explicitTargetId ?? lockedChapter?.id ?? memory.activeId ?? null)
    const lockedBookId = batch ? null : (lockedChapter?.book ?? null)
    const lockedGen = batch || !lockedChapterId
      ? 0
      : (Number.isInteger(explicitGen) ? explicitGen : opGenRef.current.current(lockedChapterId))
    const isTargetAlive = () => batch || !isStaleOp({
      alive: life.current,
      currentChapterId: active.current?.view?.id ?? null,
      targetChapterId: lockedChapterId,
      currentGen: opGenRef.current.current(lockedChapterId),
      opGen: lockedGen,
    })
    let current = { ...options, ...forced }
    if (purpose === 'generate' && keyInfo?.configured === false) {
      let needsLaivox = false
      if (batch) {
        needsLaivox = current.engine === 'laivox'
      } else if (lockedChapter) {
        const effective = resolveChapterEffectiveEngines({
          chapter: lockedChapter,
          mode: current.mode,
          defaultEngine: current.engine,
          engines: Array.isArray(engines) ? engines : [],
          recast: Boolean(current.cast),
        })
        needsLaivox = effective.includes('laivox')
      } else {
        needsLaivox = current.engine === 'laivox'
      }
      if (needsLaivox) {
        setPanel('production')
        flashNotice(deferText(() => t('先连接 LaiVox')))
        return { ok: false, reason: 'key' }
      }
    }
    planCancelled.current = false
    const lock = 'start:' + (batch ? 'batch:' + batchBook : lockedChapterId ?? 'new')
    let key = lock
    const hasNonRoleBusy = () => [...busyRef.current].some(k => !String(k).startsWith('role-voice:'))
    if (dialogRef.current || hasNonRoleBusy()) return { ok: false, reason: 'busy' }
    if (roleSavePendingRef.current > 0) {
      await roleSaveChainRef.current.catch(() => {})
      if (!life.current) return { ok: false, reason: 'dismissed' }
      if (!isTargetAlive()) return { ok: false, reason: 'stale' }
      if (busyRef.current.size || dialogRef.current) return { ok: false, reason: 'busy' }
    } else if (busyRef.current.size) {
      return { ok: false, reason: 'busy' }
    }
    const pendingEntry = memory.operations.get(lock)
    const pendingBody = pendingEntry?.body
    const normalizedExplicitOpId = !batch && typeof explicitOperationId === 'string' && explicitOperationId.trim()
      ? explicitOperationId.trim()
      : null
    const hasPendingMismatch = Boolean(
      pendingBody && (
        (normalizedExplicitOpId && pendingBody.operationId && pendingBody.operationId !== normalizedExplicitOpId)
        || (forced.focusStart !== undefined && forced.focusStart !== pendingBody.focusStart)
        || (forced.only && JSON.stringify(forced.only) !== JSON.stringify(pendingBody.only))
        || (forced.ranges && JSON.stringify(forced.ranges) !== JSON.stringify(pendingBody.ranges))
        || (forced.partIds && JSON.stringify(forced.partIds) !== JSON.stringify(pendingBody.partIds))
      ),
    )
    if (hasPendingMismatch) {
      const checkedRaw = pendingBody?.operationId
        ? await get('operations/result', { id: pendingBody.operationId }).catch(() => null)
        : null
      const checkedReceipt = checkedRaw?.receipt ?? checkedRaw
      if (checkedReceipt) {
        memory.operations.delete(lock)
      } else {
        return { ok: false, reason: 'pending', stage: 'unknown', pendingOperationId: pendingBody?.operationId ?? null }
      }
    }
    busyRef.current.add(lock)
    const liveInitial = lockedChapter
    setPendingStart({ chapterId: batch ? null : lockedChapterId, purpose, mode: current.mode, engine: current.engine })
    repaint(); setError(''); setBlocked(null)
    let saved = false
    let armedListenGen = null
    let allowSwitchChapter = forced.switchPolicy === 'switch'
    let startSubmitted = false
    let submittedOpId = normalizedExplicitOpId || memory.operations.get(key)?.body?.operationId || null
    let prepareFailed = false
    try {
      let target = batch ? null : lockedChapter
      if (!batch && !target && lockedChapterId) target = await reloadChapter()
      if (!isTargetAlive()) return { ok: false, reason: 'stale' }
      const snapBeforeStart = player.getSnapshot()
      if (!batch && purpose === 'generate' && listen && target?.id) {
        const otherPlaying = Boolean(
          snapBeforeStart.chapter
          && snapBeforeStart.chapter !== target.id
          && ['playing', 'buffering'].includes(snapBeforeStart.phase),
        )
        if (otherPlaying && !forced.switchPolicy) {
          const policy = await decide({
            title: deferText(() => t('正在收听其他章节')),
            text: deferText(() => t('当前正在播放「{title}」，新章节制作完成后如何处理？', { title: snapBeforeStart.title || t('另一章') })),
            choices: [
              ['stay', deferText(() => t('继续听当前章（本章后台制作）'))],
              ['switch', deferText(() => t('本章就绪后自动切换播放'))],
              [null, deferText(() => t('取消'))],
            ],
          })
          if (!policy) return { ok: false, reason: 'dismissed' }
          if (!isTargetAlive()) return { ok: false, reason: 'stale' }
          if (policy === 'switch') allowSwitchChapter = true
        }
      }
      let input
      if (!memory.operations.has(key)) {
        const mustSave = memory.operations.has('save:' + (lockedChapterId ?? 'new')) || (active.current?.view?.id === lockedChapterId && dirty)
        if (!batch && (!target || mustSave)) {
          target = await save(target, { fromGenerate: true, preconfirmed })
          if (!target) return { ok: false, reason: 'failed' }
          if (!batch && lockedChapterId && target.id !== lockedChapterId) return { ok: false, reason: 'stale' }
          if (!batch && lockedChapterId && !isTargetAlive()) return { ok: false, reason: 'stale' }
          saved = true
          key = 'start:' + target.id
        }
        if (!batch && target?.id && (target.text == null || !Array.isArray(target.roles))) {
          const fresh = await get('chapter', { id: target.id }).catch(() => null)
          if (!isTargetAlive()) return { ok: false, reason: 'stale' }
          if (fresh && fresh.id === target.id && fresh.rev === target.rev) target = fresh
        }
        const chapters = Array.isArray(batchChapters) && batchChapters.length ? batchChapters : batch ? [...selection.keys()] : [target.id]
        if (!chapters.length) return { ok: false, reason: 'failed', stage: 'blocked' }
        const operationId = normalizedExplicitOpId || crypto.randomUUID()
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
              prepareFailed = true
              throw error
            }
          } finally {
            clearTimeout(slowTimer)
            if (estimateDialog) answer('computed')
          }
          if (planCancelled.current) return { ok: false, reason: 'dismissed' }
          if (!isTargetAlive()) return { ok: false, reason: 'stale' }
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
            if (planReply && typeof planReply === 'object' && (planReply.setEditorialProvider || typeof planReply.unlockLockedLines === 'boolean' || planReply.forceRecast === true || typeof planReply.autoConfirmed === 'boolean')) {
              if (planReply.setEditorialProvider) {
                if (bookChosenKey) { try { globalThis.localStorage?.setItem?.(bookChosenKey, '1') } catch {} }
                if (!batch && target?.book) await saveBookPreferences(target.book, { editorialProvider: planReply.setEditorialProvider })
                activeEditorialProvider = planReply.setEditorialProvider
                current = { ...current, editorialProvider: activeEditorialProvider }
              }
              if (typeof planReply.unlockLockedLines === 'boolean') unlockLockedLines = planReply.unlockLockedLines
              if (planReply.forceRecast === true) forceRecast = true
              if (typeof planReply.autoConfirmed === 'boolean') {
                if (planReply.autoConfirmed) {
                  current = { ...current, autoConfirmed: true, castReviewPolicy: 'auto_confirm' }
                } else {
                  const { autoConfirmed: _a, castReviewPolicy: _p, ...rest } = current
                  current = rest
                }
              }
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
            if (!planReply || planReply !== 'start') {
              if (!isTargetAlive()) return { ok: false, reason: 'stale' }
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
            if (!isTargetAlive()) return { ok: false, reason: 'stale' }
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
      if (!isTargetAlive()) return { ok: false, reason: 'stale' }
      try {
        const isPartialScopePre = Boolean(forced.only || forced.ranges?.length || forced.partIds?.length)
        const preTarget = batch ? null : target
        const preExplicitPin = Boolean(preTarget?.playback?.pinnedAt || preTarget?.playback?.pinMode === 'explicit')
        const preHadComplete = Boolean(preTarget?.media?.length > 0 && preTarget.media.every(part => part.ready))
        const snapNowPre = player.getSnapshot()
        const otherPlayingPre = Boolean(preTarget?.id && snapNowPre.chapter && snapNowPre.chapter !== preTarget.id && ['playing', 'buffering'].includes(snapNowPre.phase))
        const canArmListen = Boolean(
          !batch
          && purpose === 'generate'
          && listen
          && preTarget?.id
          && !preExplicitPin
          && !(preHadComplete && !isPartialScopePre)
          && (!otherPlayingPre || allowSwitchChapter),
        )
        if (canArmListen) {
          armedListenGen = listenIntentRef.current.arm({
            chapterId: preTarget.id,
            start: forced.focusStart ?? 0,
            wantsListen: true,
            allowSwitchChapter,
          })
          syncListenIntent()
        }
        startSubmitted = true
        submittedOpId = input?.body?.operationId ?? memory.operations.get(key)?.body?.operationId ?? submittedOpId
        const { result, snapshot } = await operation(key, 'jobs/action', input)
        if (Array.isArray(result)) {
          for (const item of result) forgetPausedJob(typeof item === 'string' ? item : item?.id)
        }
        const first = Array.isArray(result) ? result[0] : null
        const enqueuedJobId = typeof first === 'string' ? first : (first?.id ?? null)
        const enqueuedStage = purpose === 'cast' ? 'cast-enqueued' : 'synth-enqueued'
        if (!batch && !enqueuedJobId) {
          if (armedListenGen !== null && listenIntentRef.current.get()?.generation === armedListenGen) {
            listenIntentRef.current.cancel()
            syncListenIntent()
          }
          return { ok: false, reason: 'failed', stage: 'blocked', jobs: Array.isArray(result) ? result : [] }
        }
        if (batch) {
          setSelection(items => new Map([...items].filter(([id]) => !snapshot.ids.includes(id))))
          setQueueScope({ book: batchBook }); setPage('queue')
        }
        let refreshFailed = false
        const stillTarget = isTargetAlive() && active.current?.view?.id === (first?.chapter ?? snapshot.ids[0])
        if (!batch && stillTarget) {
          const targetChapterId = first?.chapter ?? snapshot.ids[0]
          const isRetake = forced.retake === true
          const isPartialScope = Boolean(forced.only || forced.ranges?.length || forced.partIds?.length)
          const before = active.current.view.media ?? []
          const hadComplete = before.length > 0 && before.every(part => part.ready)
          const hasExplicitPin = Boolean(active.current.view.playback?.pinnedAt || active.current.view.playback?.pinMode === 'explicit')
          const jobId = enqueuedJobId
          const intentBound = armedListenGen !== null && jobId
            ? listenIntentRef.current.bindJob(armedListenGen, jobId)
            : false
          if (armedListenGen !== null) syncListenIntent()
          const adopt = purpose === 'generate' && !hasExplicitPin && (
            (intentBound && (!hadComplete || allowSwitchChapter))
            || (listen && !hadComplete && !isPartialScope && !otherPlayingPre)
            || (!hadComplete && !isPartialScope)
            || (!isPartialScope && !KEEP_PREVIOUS_AUDIO && !hadComplete)
          )
          if (purpose === 'generate') {
            active.current.pin = null
            active.current.pinOlder = null
            if (!adopt && !isPartialScope && jobId && listen !== false && listenPolicyRef.current.get(targetChapterId)?.mode !== 'background') {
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
          await refresh(undefined, adopt ? jobId : null, adopt, isTargetAlive)
            .catch(() => { refreshFailed = true; flashNotice(deferText(() => t('已加入队列，刷新失败。任务仍可在队列查看。'))) })
          if (intentBound && isTargetAlive()) consumeListen(active.current?.view)
        } else if (armedListenGen !== null && listenIntentRef.current.get()?.generation === armedListenGen) {
          listenIntentRef.current.cancel()
          syncListenIntent()
        }
        if (!batch && !stillTarget) {
          changeShelf(n => n + 1)
          wakePoll({ fast: true })
          return {
            ok: true,
            stage: enqueuedStage,
            jobId: enqueuedJobId,
            deferred: true,
            chapterId: first?.chapter ?? snapshot.ids[0] ?? lockedChapterId,
            jobs: Array.isArray(result) ? result : [],
          }
        }
        if (!refreshFailed) flashNotice(deferText(() => t('已加入制作队列')))
        changeShelf(n => n + 1)
        wakePoll({ fast: true })
        return { ok: true, stage: enqueuedStage, jobId: enqueuedJobId, jobs: Array.isArray(result) ? result : [] }
      } catch (error) {
        if (armedListenGen !== null && listenIntentRef.current.get()?.generation === armedListenGen) {
          listenIntentRef.current.cancel()
          syncListenIntent()
        }
        if (saved) flashNotice(deferText(() => t('修改已保存。请确认生成请求结果。')))
        throw error
      }
    } catch (error) {
      const isUnknownWrite = Boolean(
        error?.message === 'OPERATION_PENDING'
        || (startSubmitted && (memory.operations.has(key) || isUnknownSubmitError(error))),
      )
      if (isUnknownWrite) {
        if (isTargetAlive()) errors(error)
        return {
          ok: false,
          reason: 'unknown',
          stage: 'unknown',
          operationId: submittedOpId ?? memory.operations.get(key)?.body?.operationId ?? null,
          pendingKey: key,
          error,
        }
      }
      if (!batch && !isTargetAlive()) return { ok: false, reason: 'stale', error }
      if (error?.message === 'CAST_REVIEW_REQUIRED' || error?.message === 'CAST_REVIEW_STALE' || error?.message === 'PLAN_SIGNATURE_MISMATCH') {
        const targetId = batch ? null : lockedChapterId
        const targetBookId = batch ? '' : (lockedBookId ?? '')
        const activeChapView = targetId && active.current?.view?.id === targetId ? active.current.view : lockedChapter
        if (error?.message === 'CAST_REVIEW_REQUIRED' && !batch && !(activeChapView?.editorial?.cast === true)) {
          flashNotice(deferText(() => t('本章尚未编剧，请先完成编剧并核对角色音色后再开始合成。')))
          return { ok: false, reason: 'review_required', stage: 'review-required', error }
        }
        if (targetId && !batch) {
          const draftChoices = loadCastDraftChoices(targetBookId, targetId)
          void loadCastReview(targetId, { bookId: targetBookId, engine: current.engine, mode: current.mode, draftChoices })
            .then(review => {
              if (!isTargetAlive() || !review) return
              if (review.required || review.blocked) {
                setChapterCastReview(targetId, {
                  open: true,
                  chapterId: targetId,
                  bookId: targetBookId,
                  review,
                  draftChoices,
                  ownerCandidateVersionId: review?.candidateVersionId ?? null,
                  engine: review?.engine ?? current.engine ?? null,
                  error: null,
                })
              }
            })
            .catch(() => {})
        }
        flashNotice(deferText(() => t('方案或配音阵容已变化，请核对后重新确认。')))
        return { ok: false, reason: 'review_required', stage: 'review-required', error }
      }
      if (saved && error.message !== 'OPERATION_PENDING') flashNotice(deferText(() => t('修改已保存，生成未开始。')))
      errors(error)
      return { ok: false, reason: prepareFailed ? 'prepare_failed' : 'failed', stage: 'blocked', error }
    } finally {
      if (life.current) setPendingStart(null)
      if (!dialogRef.current && life.current) setDialog(null); busyRef.current.delete(lock); repaint()
    }
  }

  async function cancelWaitingAi(waitingOnAi) {
    if (!waitingOnAi?.id || !waitingOnAi?.waitingJobId || !waitingOnAi?.runToken) return { ok: false }
    const key = `${waitingOnAi.id}:${waitingOnAi.runToken}`
    if (cancellingWaitRef.current === key) return { ok: false, busy: true }
    cancellingWaitRef.current = key
    setCancellingWaitKey(key)
    try {
      await post('jobs/action', {
        action: 'cancel-waiting-ai',
        waitingJobId: waitingOnAi.waitingJobId,
        targetJobId: waitingOnAi.id,
        runToken: waitingOnAi.runToken,
      })
      await refresh().catch(() => {})
      wakePoll()
      return { ok: true }
    } catch (error) {
      if (error?.message === 'JOB_STATE_CHANGED' || error?.message === 'JOB_NOT_FOUND') {
        flashNotice(deferText(() => t('任务已变化，正在刷新')))
        await refresh().catch(() => {})
        wakePoll()
        return { ok: false, stale: true }
      }
      flashNotice(deferText(() => t('取消失败，请重试')))
      return { ok: false, error }
    } finally {
      if (cancellingWaitRef.current === key) {
        cancellingWaitRef.current = null
        if (life.current) setCancellingWaitKey(null)
      }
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
      if (action === 'cancel' || action === 'pause') {
        if (listenIntentRef.current.get()?.jobId === id) clearListen()
      }
      if (action === 'cancel' && active.current) {
        if (active.current.pin === id) active.current.pin = null
        if (active.current.autoFollowJobId === id) {
          active.current.autoFollowJobId = null
          active.current.preferImmediateSwap = false
          active.current.autoFollowRetake = false
        }
        if (active.current.view?.operation?.id === id && active.current.view?.id) {
          pendingRecastRef.current.delete(active.current.view.id)
        }
        for (const [cid, lt] of listenTargetRef.current.entries()) {
          if (lt?.jobId === id) {
            listenTargetRef.current.delete(cid)
            pendingRecastRef.current.delete(cid)
          }
        }
        let contCleared = false
        for (const [cid, cont] of [...continuationsRef.current.entries()]) {
          if (cont?.castJobId === id || cont?.synthesisJobId === id) {
            continuationsRef.current.delete(cid)
            pendingRecastRef.current.delete(cid)
            contCleared = true
          }
        }
        if (contCleared) bumpContinuationRev(n => n + 1)
        sentenceSwapCleanupRef.current?.()
        sentenceSwapCleanupRef.current = null
        bumpListenTargetRev(n => n + 1)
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
    const isChapter = Boolean(target?.chapter)
    const curView = active.current?.view
    const targetName = isChapter
      ? (curView?.id === target.chapter ? curView.title : t('本章'))
      : (curView?.book === target.book ? curView.bookTitle : t('本书'))
    if (!await decide({
      title: deferText(() => isChapter ? t('清理《{name}》音频？', { name: targetName || t('本章') }) : t('清理《{name}》全部音频？', { name: targetName || t('本书') })),
      text: deferText(() => t('将删除{scope}全部已生成音频（含历史版本），并停止正在进行、排队或暂停的制作任务。正文、角色、剧本、批注与书签均会保留；清理后如需收听需要重新生成音频。', { scope: isChapter ? t('本章') : t('整本书') })),
      choices: [['clear', deferText(() => t('清理音频'))], [null, deferText(() => t('取消'))]],
      destructive: true,
    })) return
    try {
      const res = await post('jobs/action', { action: 'clear-audio', ...target })
      const ids = new Set(Array.isArray(res?.clearedChapterIds) && res.clearedChapterIds.length
        ? res.clearedChapterIds
        : (target.chapter ? [target.chapter] : []))
      const snap = player.getSnapshot()
      const current = active.current?.view
      const hitCurrentView = Boolean(current?.id && (ids.has(current.id) || (target.book && current.book === target.book)))
      const shouldUnbindPlayer = Boolean(
        (snap.chapter && ids.has(snap.chapter))
        || (target.book && snap.book === target.book),
      )
      const playerWasUnbound = shouldUnbindPlayer
        ? Boolean(player.unbind?.({ chapter: snap.chapter, book: target.book ?? null, clearedChapterIds: [...ids] }))
        : (player.unbind?.({ clearedChapterIds: [...ids] }), false)
      versionSwitchSeqRef.current += 1
      if (current?.id && hitCurrentView) ids.add(current.id)
      for (const cid of ids) {
        chapterClearEpochRef.current.set(cid, (chapterClearEpochRef.current.get(cid) ?? 0) + 1)
        opGenRef.current.invalidate(cid)
        listenTargetRef.current.delete(cid)
        pendingRecastRef.current.delete(cid)
        continuationsRef.current.delete(cid)
        castReviewsByChapterRef.current.delete(cid)
        listenPolicyRef.current.delete(cid)
        writeListenPolicy(undefined, cid, null)
        if (auditionReturnRef.current?.chapterId === cid) {
          auditionReturnRef.current = null
          setAuditionOperationId(null)
        }
        if (listenIntentRef.current.get()?.chapterId === cid) clearListen()
      }
      bumpContinuationRev(n => n + 1)
      bumpListenTargetRev(n => n + 1)
      setCastReviewState(prev => (prev?.chapterId && ids.has(prev.chapterId) ? null : prev))
      setVoiceImpactPrompt(prev => (prev?.chapterId && ids.has(prev.chapterId) ? null : prev))
      if (hitCurrentView && active.current) {
        active.current.pin = null
        active.current.pinOlder = null
        await refresh(undefined, undefined, playerWasUnbound)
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
    const activeView = active.current?.view ?? null
    if (gone.has(activeView?.book)) {
      active.current = null
      memory.activeId = null
      clearLastChapter()
      setChapter(null); setPage('reader'); setPanel(null)
      setSelection(new Map()); setError(''); setBlocked(null); clearNotice()
      player.update({ id: null, title: '', media: [] }, true)
    }
    const removedKeys = new Set()
    for (const [key, value] of [...memory.drafts]) {
      if (gone.has(value?.book)) {
        memory.drafts.delete(key)
        markPendingSave(key, false)
        pendingRecastRef.current.delete(key)
        removedKeys.add(key)
      }
    }
    for (const [key, value] of [...memory.scripts]) {
      if (gone.has(value?.book) || (gone.has(activeView?.book) && key === activeView?.id)) {
        memory.scripts.delete(key)
        markPendingSave(key, false)
        pendingRecastRef.current.delete(key)
        removedKeys.add(key)
      }
    }
    for (const [cid, entry] of [...pendingRecastRef.current]) {
      if (gone.has(entry?.book)) pendingRecastRef.current.delete(cid)
    }
    for (const id of gone) {
      memory.roles.delete(id)
      markPendingRoleBook(id, false)
      clearBookDrafts(id)
    }
    for (const [cid, entry] of [...pendingSaveRef.current]) {
      if (gone.has(entry?.book) || (gone.has(activeView?.book) && cid === activeView?.id)) {
        markPendingSave(cid, false)
        removedKeys.add(cid)
      }
    }
    for (const [aKey, aItem] of [...pendingAttentionRef.current]) {
      if (gone.has(aItem?.bookId) || removedKeys.has(aItem?.chapterId)) {
        pendingAttentionRef.current.delete(aKey)
      }
    }
    if (life.current) setPendingAttention([...pendingAttentionRef.current.values()])
    for (const k of removedKeys) {
      const tmr = draftTimers.current.get(k)
      if (tmr) clearTimeout(tmr)
      draftTimers.current.delete(k)
    }
    updateStagedVoices(prev => prev.filter(item => !gone.has(item.bookId)))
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
    const intent = listenIntentRef.current.get()
    if (!intent) return
    const decision = evaluateListenIntent({ intent, view, playerSnap: player.getSnapshot() })
    if (decision.action === 'cancel') {
      listenIntentRef.current.cancel()
      syncListenIntent()
      return
    }
    if (decision.action !== 'consume') return
    if (!listenIntentRef.current.markConsumed(intent.generation)) return
    syncListenIntent()
    player.seek(decision.n, 0)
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
  async function postPinPlayback(targetId, payload, fallbackRev, switchGuard, { holdBarrier = false } = {}) {
    let expectedPlaybackRev = fallbackRev
    let barrierToken = null
    if (typeof player?.beginSwitch === 'function') {
      const ticket = await player.beginSwitch(targetId)
      barrierToken = ticket?.token ?? null
      if (ticket?.stale || (switchGuard && !switchGuard())) {
        if (barrierToken !== null) player.abortSwitch?.(barrierToken)
        return { ok: false, reason: 'stale', barrierToken: null }
      }
      if (Number.isSafeInteger(ticket?.expectedRevision)) expectedPlaybackRev = ticket.expectedRevision
    } else if (typeof player?.drainForSwitch === 'function') {
      const drained = await player.drainForSwitch(targetId).catch(() => null)
      if (switchGuard && !switchGuard()) return { ok: false, reason: 'stale', barrierToken: null }
      if (Number.isSafeInteger(drained?.expectedRevision)) expectedPlaybackRev = drained.expectedRevision
    }
    try {
      const switchId = crypto.randomUUID()
      let res
      try {
        res = await post('chapter/pin-playback', { ...payload, switchId, chapter: targetId, expectedPlaybackRev })
      } catch (postError) {
        if (barrierToken !== null && postError?.message !== 'PLAYBACK_CONFLICT' && isUnknownSubmitError(postError)) {
          // 写入请求超时/断网结果未知：单次有界只读对账权威状态，禁止盲覆写他窗或回退旧 revision
          const rec = await get('chapter', { id: targetId }).catch(() => null)
          if (!rec) {
            player.abortSwitch?.(barrierToken, { markConflict: true })
            barrierToken = null
            throw postError
          }
          if (Number.isSafeInteger(expectedPlaybackRev) && rec.playbackRev === expectedPlaybackRev) {
            player.abortSwitch?.(barrierToken, { playbackRev: rec.playbackRev })
            barrierToken = null
            throw postError
          }
          // Another window may have pinned the same job at a different position.
          const expectedPinned = payload?.unpin === true ? null : (payload?.jobId ?? null)
          const actualPinned = rec.playback?.pinnedJob ?? null
          const matchedOutcome = Number.isSafeInteger(expectedPlaybackRev)
            && rec.playbackRev === expectedPlaybackRev + 1
            && rec.playback?.switchId === switchId
            && (payload?.unpin === true ? !actualPinned : actualPinned === expectedPinned)
          if (matchedOutcome) {
            res = { ok: true, playbackRev: rec.playbackRev, reconciled: true }
          } else {
            player.abortSwitch?.(barrierToken, { markConflict: true })
            barrierToken = null
            throw new Error('PLAYBACK_CONFLICT')
          }
        } else {
          throw postError
        }
      }
      if (switchGuard && !switchGuard()) {
        if (barrierToken !== null) {
          player.commitSwitch?.(barrierToken, { chapter: null, playbackRev: res?.playbackRev, takeFocus: false })
        }
        return { ok: false, reason: 'stale', playbackRev: res?.playbackRev ?? null, barrierToken: null }
      }
      if (!holdBarrier && barrierToken !== null) {
        player.commitSwitch?.(barrierToken, { chapter: null, playbackRev: res?.playbackRev, takeFocus: false, restoredJob: payload.jobId })
        return { ...res, barrierToken: null }
      }
      return { ...res, barrierToken }
    } catch (error) {
      if (barrierToken !== null) {
        player.abortSwitch?.(barrierToken, { markConflict: error?.message === 'PLAYBACK_CONFLICT' })
      }
      throw error
    }
  }
  async function pinPlaybackJob(jobId, { preservePolicy = false } = {}) {
    const view = active.current?.view
    if (!view?.id || !jobId) return null
    const targetId = view.id
    const gen = opGenRef.current.current(targetId)
    const seq = ++versionSwitchSeqRef.current
    const switchGuard = () => life.current && seq === versionSwitchSeqRef.current && active.current?.view?.id === targetId && !opGenRef.current.isStale(targetId, gen)
    const snap = player.getSnapshot()
    const charStart = currentCharStartOf(snap)
    const position = Number.isSafeInteger(charStart) ? { start: charStart } : { n: snap.n, offset: snap.offset }
    let barrierToken = null
    let committedServerRev = null
    try {
      const res = await postPinPlayback(targetId, { jobId, position }, view.playbackRev, switchGuard, { holdBarrier: true })
      barrierToken = res?.barrierToken ?? null
      if (Number.isSafeInteger(res?.playbackRev)) committedServerRev = res.playbackRev
      if (!switchGuard() || res?.reason === 'stale') {
        if (barrierToken !== null) {
          player.commitSwitch?.(barrierToken, { chapter: null, playbackRev: committedServerRev, takeFocus: false })
          barrierToken = null
        }
        return { ok: false, reason: 'stale' }
      }
      if (!preservePolicy) {
        setListenPolicy(targetId, null)
        listenTargetRef.current.delete(targetId)
        bumpListenTargetRev(n => n + 1)
      }
      const fresh = await refresh(undefined, jobId, barrierToken === null, switchGuard, { deferPlayerBind: barrierToken !== null, switchRev: committedServerRev })
      if (barrierToken !== null) {
        const authRev = checkedPlaybackRev(committedServerRev, fresh)
        if (fresh && switchGuard()) {
          player.commitSwitch?.(barrierToken, { chapter: fresh, playbackRev: authRev, takeFocus: true })
        } else {
          player.commitSwitch?.(barrierToken, { chapter: null, playbackRev: authRev, takeFocus: false })
        }
        barrierToken = null
      }
      return res
    } catch (error) {
      if (barrierToken !== null) {
        player.abortSwitch?.(barrierToken, { playbackRev: committedServerRev, hostCommitted: committedServerRev !== null, markConflict: error?.message === 'PLAYBACK_CONFLICT' })
        barrierToken = null
      }
      if (switchGuard()) errors(error)
      return null
    } finally {
      if (barrierToken !== null) {
        player.abortSwitch?.(barrierToken, { playbackRev: committedServerRev, hostCommitted: committedServerRev !== null })
        barrierToken = null
      }
    }
  }
  async function unpinPlaybackJob(targetJobId = null, { autoplay = false } = {}) {
    const view = active.current?.view
    if (!view?.id) return null
    const targetId = view.id
    const gen = opGenRef.current.current(targetId)
    const seq = ++versionSwitchSeqRef.current
    const switchGuard = () => life.current && seq === versionSwitchSeqRef.current && active.current?.view?.id === targetId && !opGenRef.current.isStale(targetId, gen)
    const snap = player.getSnapshot()
    const wasPlaying = ['playing', 'buffering'].includes(snap?.phase)
    const charStart = currentCharStartOf(snap)
    const position = Number.isSafeInteger(charStart) ? { start: charStart } : { n: snap.n, offset: snap.offset }
    let barrierToken = null
    let committedServerRev = null
    try {
      const res = await postPinPlayback(targetId, {
        unpin: true,
        ...(targetJobId ? { jobId: targetJobId } : {}),
        position,
      }, view.playbackRev, switchGuard, { holdBarrier: true })
      barrierToken = res?.barrierToken ?? null
      if (Number.isSafeInteger(res?.playbackRev)) committedServerRev = res.playbackRev
      if (!switchGuard() || res?.reason === 'stale') {
        if (barrierToken !== null) {
          player.commitSwitch?.(barrierToken, { chapter: null, playbackRev: committedServerRev, takeFocus: false })
          barrierToken = null
        }
        return { ok: false, reason: 'stale' }
      }
      setListenPolicy(targetId, null)
      if (active.current) active.current.pinOlder = null
      clearListen()
      const nextSeq = ++versionSwitchSeqRef.current
      const postGuard = () => life.current && nextSeq === versionSwitchSeqRef.current && active.current?.view?.id === targetId && !opGenRef.current.isStale(targetId, gen)
      const fresh = await refresh(undefined, targetJobId || null, barrierToken === null, postGuard, { deferPlayerBind: barrierToken !== null, switchRev: committedServerRev })
      if (barrierToken !== null) {
        const authRev = checkedPlaybackRev(committedServerRev, fresh)
        if (fresh && postGuard()) {
          player.commitSwitch?.(barrierToken, { chapter: fresh, playbackRev: authRev, takeFocus: true })
        } else {
          player.commitSwitch?.(barrierToken, { chapter: null, playbackRev: authRev, takeFocus: false })
        }
        barrierToken = null
      }
      if (!postGuard()) return { ok: false, reason: 'stale' }
      if (targetJobId && !matchesExpectedJob(fresh, targetJobId)) {
        return { ok: false, reason: 'fallback_to_old', actualJobId: fresh?.playbackJob?.id ?? null }
      }
      if (autoplay || wasPlaying) {
        const afterSnap = player?.getSnapshot?.()
        if (afterSnap?.segments?.some(p => p.ready) && !['playing', 'buffering'].includes(afterSnap?.phase)) {
          player.play?.()
        }
      }
      return res
    } catch (error) {
      if (barrierToken !== null) {
        player.abortSwitch?.(barrierToken, { playbackRev: committedServerRev, hostCommitted: committedServerRev !== null, markConflict: error?.message === 'PLAYBACK_CONFLICT' })
        barrierToken = null
      }
      if (switchGuard()) errors(error)
      return null
    } finally {
      if (barrierToken !== null) {
        player.abortSwitch?.(barrierToken, { playbackRev: committedServerRev, hostCommitted: committedServerRev !== null })
        barrierToken = null
      }
    }
  }
  async function switchToReadyVoiceAudio(targetJobId = null, { autoplay = true } = {}) {
    const view = active.current?.view
    const snap = player?.getSnapshot?.()
    const wasPlaying = ['playing', 'buffering'].includes(snap?.phase)
    clearListen()
    if (snap?.pendingSwap) {
      player.applyPendingSwapNow?.()
      if ((autoplay || wasPlaying) && !['playing', 'buffering'].includes(player?.getSnapshot?.()?.phase)) {
        player.play?.()
      }
      return null
    }
    if (!view?.id) return null
    const targetId = view.id
    const gen = opGenRef.current.current(targetId)
    const seq = versionSwitchSeqRef.current
    const switchGuard = () => life.current && seq === versionSwitchSeqRef.current && active.current?.view?.id === targetId && !opGenRef.current.isStale(targetId, gen)
    const isExplicitlyPinned = Boolean(view?.playback?.pinnedJob || view?.playback?.pinnedAt || view?.playback?.pinMode === 'explicit')
    const resolvedId = targetJobId || view?.newerComplete?.id || null
    if (isExplicitlyPinned) return unpinPlaybackJob(resolvedId, { autoplay: autoplay || wasPlaying })
    const fresh = await refresh(undefined, resolvedId, true, switchGuard)
    if (!switchGuard()) return { ok: false, reason: 'stale' }
    if (resolvedId && !matchesExpectedJob(fresh, resolvedId)) {
      return { ok: false, reason: 'fallback_to_old', actualJobId: fresh?.playbackJob?.id ?? null }
    }
    if (autoplay || wasPlaying) {
      const afterSnap = player?.getSnapshot?.()
      if (afterSnap?.segments?.some(p => p.ready) && !['playing', 'buffering'].includes(afterSnap?.phase)) {
        player.play?.()
      }
    }
    return null
  }
  async function candidateAction(action, extra = {}) {
    const view = extra.targetChapter ?? active.current?.view
    if (!view?.id || !action) return null
    const targetId = view.id
    const gen = Number.isInteger(extra.generation) ? extra.generation : opGenRef.current.current(targetId)
    try {
      const res = await post('editorial/candidate-action', {
        chapter: targetId,
        action,
        expectedRev: view.rev,
        ...(extra.versionId ? { versionId: extra.versionId } : {}),
        ...(extra.forceOverwriteEdits === true ? { forceOverwriteEdits: true } : {}),
        ...(extra.missingRoleAction ? { missingRoleAction: extra.missingRoleAction } : {}),
        ...(action === 'adopt' || action === 'restore-previous' ? { allowCancelPaused: 'safe-synth' } : {}),
      })
      if (res?.ok && (action === 'adopt' || action === 'restore-previous')) {
        pendingRecastRef.current.delete(targetId)
        memory.scripts.delete(targetId)
        if (!memory.drafts.has(targetId)) markPendingSave(targetId, false)
        forgetSessionDraft(targetId, view)
        repaint()
        if (!isStaleOp({ alive: life.current, currentChapterId: active.current?.view?.id ?? null, targetChapterId: targetId, currentGen: opGenRef.current.current(targetId), opGen: gen })) {
          await refresh(undefined, undefined, false, () => life.current && active.current?.view?.id === targetId && !opGenRef.current.isStale(targetId, gen))
        }
      } else if ((res?.ok || res?.deleted) && action === 'discard') {
        const discardedVersionId = extra.versionId ?? view?.editorialCandidateSummary?.versionId ?? null
        const discardSummary = discardedVersionId
          ? { versionId: discardedVersionId, jobId: view?.editorialCandidateSummary?.jobId ?? null }
          : null
        const nextGen = opGenRef.current.next(targetId)
        if (discardedVersionId) {
          discardedCandidateRef.current.set(targetId, discardedVersionId)
          setLastDiscardedCandidate({ chapterId: targetId, versionId: discardedVersionId, at: Date.now() })
        }
        const curRecast = pendingRecastRef.current.get(targetId)
        if (!discardSummary || !curRecast || matchesCandidateVersion(curRecast, discardSummary) || curRecast.candidateVersionId === discardedVersionId) {
          pendingRecastRef.current.delete(targetId)
        }
        if (discardedVersionId) {
          pendingAdoptOpRef.current.delete(`${targetId}:${discardedVersionId}`)
        } else {
          for (const k of [...pendingAdoptOpRef.current.keys()]) {
            if (k.startsWith(targetId + ':')) pendingAdoptOpRef.current.delete(k)
          }
        }
        const liveCont = continuationsRef.current.get(targetId)
        const contMatchesDiscarded = Boolean(
          liveCont
          && (discardSummary
            ? (matchesCandidateVersion(liveCont, discardSummary) || liveCont.candidateVersionId === discardedVersionId)
            : (liveCont.phase === 'awaiting_candidate' || liveCont.phase === 'reviewing_cast' || liveCont.candidateVersionId)),
        )
        if (contMatchesDiscarded) {
          continuationsRef.current.delete(targetId)
          bumpContinuationRev(n => n + 1)
        }
        setChapterCastReview(targetId, prev => {
          if (!prev) return null
          const prevOwner = prev.ownerCandidateVersionId ?? prev.candidateVersionId ?? prev.review?.candidateVersionId ?? null
          if (discardedVersionId && prevOwner !== discardedVersionId) return prev
          if (!discardedVersionId && !prevOwner && !prev.replacementAdopt) return prev
          return null
        })
        if (view?.book && discardedVersionId) {
          clearCandidateDraftChoices(view.book, targetId, discardedVersionId)
        }
        if (!isStaleOp({ alive: life.current, currentChapterId: active.current?.view?.id ?? null, targetChapterId: targetId, currentGen: opGenRef.current.current(targetId), opGen: nextGen })) {
          await refresh(undefined, undefined, false, () => life.current && active.current?.view?.id === targetId && !opGenRef.current.isStale(targetId, nextGen))
        }
      }
      return res
    } catch (error) {
      if (error?.message === 'CANDIDATE_BASE_MODIFIED') {
        return { ok: false, baseModified: true, candidateVersionId: error?.details?.candidateVersionId ?? extra.versionId ?? null }
      }
      if (!isStaleOp({ alive: life.current, currentChapterId: active.current?.view?.id ?? null, targetChapterId: targetId, currentGen: opGenRef.current.current(targetId), opGen: gen })) {
        errors(error)
      }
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
      setPending: (chap, pos) => {
        const cur = listenIntentRef.current.get()
        const view = active.current?.view
        const targetJobId = view?.operation?.id ?? view?.playbackJob?.id ?? null
        if (cur && cur.chapterId === chap && cur.phase === 'bound' && cur.jobId === targetJobId) return
        const gen = listenIntentRef.current.arm({ chapterId: chap, start: pos, wantsListen: true })
        if (gen !== null && targetJobId) listenIntentRef.current.bindJob(gen, targetJobId)
        syncListenIntent()
      },
      clearPending: () => { clearListen() },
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
    versionSwitchSeqRef.current += 1
    listenIntentRef.current.cancel()
    syncListenIntent()
    sentenceSwapCleanupRef.current?.()
    sentenceSwapCleanupRef.current = null
    const chapId = active.current?.view?.id
    if (chapId && listenTargetRef.current.has(chapId)) {
      const cur = listenTargetRef.current.get(chapId)
      if (cur?.auto || cur?.switching) {
        listenTargetRef.current.set(chapId, { ...cur, auto: false, switching: false })
        bumpListenTargetRev(n => n + 1)
      }
    }
  }
  useEffect(() => () => {
    listenIntentRef.current.cancel()
    for (const [cid, lt] of listenTargetRef.current.entries()) {
      if (lt?.switching) listenTargetRef.current.set(cid, { ...lt, switching: false })
    }
  }, [])
  useEffect(() => consumeListen(chapter), [chapter])
  useEffect(() => player.subscribe(() => {
    const snap = player.getSnapshot()
    if (snap.autoplayBlocked && !autoplayBlockedRef.current) {
      autoplayBlockedRef.current = true
      flashNotice(deferText(() => t('音频已就绪，请点击播放按钮开始收听')))
    } else if (!snap.autoplayBlocked && autoplayBlockedRef.current) {
      autoplayBlockedRef.current = false
    }
    const intent = listenIntentRef.current.get()
    if (intent && intent.phase === 'bound' && intent.jobId && snap.job === intent.jobId) {
      consumeListen(active.current?.view)
    }
  }), [player])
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

  // 当章节 voiceDirty、未确认 playbackStale 或基准资格未知且尚无 audioDiff 时，异步补拉一次 audio-plan 并按完整上下文核对回包
  useEffect(() => {
    const baselineUnknown = chapter?.hasCompleteBaseline === null || chapter?.hasCompleteBaseline === undefined
    const needsFetch = Boolean(chapter?.voiceDirty || (chapter?.playbackStale && !chapter?.accepted) || baselineUnknown)
    if (!settingsLoaded || !chapter?.id || !needsFetch || chapter.audioDiff || ['queued', 'running'].includes(chapter.operation?.state)) return
    const reqContext = {
      chapterId: chapter.id,
      bookId: chapter.book ?? null,
      rev: chapter.rev,
      rolesRev: chapter.rolesRev,
      settingsRev: memory.settings?.revision ?? 0,
      playbackJobId: chapter.playbackJob?.id ?? null,
      audioClearedAt: chapter.audioClearedAt ?? 0,
      opState: chapter.operation?.state ?? '',
      engine: options.engine,
      mode: options.mode,
    }
    const key = [
      reqContext.chapterId,
      reqContext.bookId ?? '',
      reqContext.rev,
      reqContext.rolesRev,
      reqContext.settingsRev,
      reqContext.playbackJobId ?? '',
      reqContext.audioClearedAt,
      reqContext.opState,
      reqContext.engine,
      reqContext.mode,
    ].join('|')
    if (audioPlanFetchedRef.current === key) return
    audioPlanFetchedRef.current = key
    const reqSeq = ++audioPlanReqSeqRef.current
    const abort = new AbortController()
    const matchesCurrent = view => Boolean(
      view
      && view.id === reqContext.chapterId
      && (view.book ?? null) === reqContext.bookId
      && view.rev === reqContext.rev
      && view.rolesRev === reqContext.rolesRev
      && (view.playbackJob?.id ?? null) === reqContext.playbackJobId
      && (view.audioClearedAt ?? 0) === reqContext.audioClearedAt
      && optionsRef.current?.engine === reqContext.engine
      && optionsRef.current?.mode === reqContext.mode,
    )
    get('chapter/audio-plan', { id: reqContext.chapterId, engine: reqContext.engine, mode: reqContext.mode }, abort.signal)
      .then(plan => {
        if (abort.signal.aborted || !life.current || reqSeq !== audioPlanReqSeqRef.current) return
        if (!matchesCurrent(active.current?.view)) return
        const resolvedBaseline = typeof plan?.hasCompleteBaseline === 'boolean'
          ? plan.hasCompleteBaseline
          : (typeof plan?.audioDiff?.hasCompleteBaseline === 'boolean' ? plan.audioDiff.hasCompleteBaseline : null)
        const resolvedBaselineJobId = resolvedBaseline === true
          ? (plan?.baselineJobId ?? plan?.audioDiff?.baselineJobId ?? null)
          : null
        let patch
        if (resolvedBaseline === false) {
          patch = {
            hasCompleteBaseline: false,
            baselineJobId: null,
            playbackStale: false,
            accepted: false,
            staleReason: null,
            audioDiff: plan?.audioDiff ?? null,
          }
        } else if (resolvedBaseline === true && plan?.audioDiff) {
          const aligned = plan.audioDiff.matchesPlayable === true && !plan.audioDiff.missingCount
          patch = {
            hasCompleteBaseline: true,
            baselineJobId: resolvedBaselineJobId,
            audioDiff: plan.audioDiff,
            ...(aligned ? { playbackStale: false, voiceDirty: false, staleReason: null } : {}),
          }
        } else if (resolvedBaseline === null) {
          patch = {
            hasCompleteBaseline: null,
            baselineJobId: null,
            playbackStale: false,
            accepted: false,
            staleReason: null,
            audioDiff: null,
          }
        } else {
          patch = { hasCompleteBaseline: resolvedBaseline, baselineJobId: resolvedBaselineJobId }
        }
        if (matchesCurrent(active.current?.view)) {
          active.current.view = { ...active.current.view, ...patch }
          active.current.signature = signatureOf(active.current.view)
        }
        setChapter(prev => (matchesCurrent(prev) ? { ...prev, ...patch } : prev))
      })
      .catch(() => {
        if (abort.signal.aborted || !life.current || reqSeq !== audioPlanReqSeqRef.current) return
        if (!matchesCurrent(active.current?.view)) return
        const patch = { hasCompleteBaseline: null, baselineJobId: null, playbackStale: false, accepted: false, audioDiff: null }
        active.current.view = { ...active.current.view, ...patch }
        active.current.signature = signatureOf(active.current.view)
        setChapter(prev => (matchesCurrent(prev) ? { ...prev, ...patch } : prev))
      })
    return () => abort.abort()
  }, [settingsLoaded, chapter?.id, chapter?.book, chapter?.rev, chapter?.rolesRev, chapter?.voiceDirty, chapter?.playbackStale, chapter?.accepted, chapter?.hasCompleteBaseline, chapter?.audioClearedAt, chapter?.audioDiff, chapter?.playbackJob?.id, chapter?.operation?.state, memory.settings?.revision, options.engine, options.mode])

  const [castReviewState, setCastReviewStateRaw] = useState(null)
  const setChapterCastReview = useCallback((chapterId, nextOrUpdater) => {
    if (!chapterId) return
    const prev = castReviewsByChapterRef.current.get(chapterId) ?? null
    const next = typeof nextOrUpdater === 'function' ? nextOrUpdater(prev) : nextOrUpdater
    if (next) castReviewsByChapterRef.current.set(chapterId, next)
    else castReviewsByChapterRef.current.delete(chapterId)
    if (life.current && active.current?.view?.id === chapterId) {
      setCastReviewStateRaw(next)
    }
  }, [])
  const setCastReviewState = useCallback(nextOrUpdater => {
    setCastReviewStateRaw(prev => {
      const next = typeof nextOrUpdater === 'function' ? nextOrUpdater(prev) : nextOrUpdater
      if (next?.chapterId) {
        castReviewsByChapterRef.current.set(next.chapterId, next)
      } else if (next === null && prev?.chapterId) {
        castReviewsByChapterRef.current.delete(prev.chapterId)
      }
      return next
    })
  }, [])
  const castDraftKey = (bookId, chapterId, opts = {}) => buildCastDraftKey(bookId, chapterId, opts)
  const loadCastDraftChoices = (bookId, chapterId, opts = {}) => {
    try {
      const raw = globalThis.localStorage?.getItem?.(castDraftKey(bookId, chapterId, opts))
      const parsed = raw ? JSON.parse(raw) : []
      return Array.isArray(parsed) ? parsed : []
    } catch { return [] }
  }
  const saveCastDraftChoices = (bookId, chapterId, choices, opts = {}) => {
    try {
      const key = castDraftKey(bookId, chapterId, opts)
      const candId = typeof opts?.candidateVersionId === 'string' && opts.candidateVersionId.trim() ? opts.candidateVersionId.trim() : ''
      const eng = typeof opts?.engine === 'string' && opts.engine.trim() ? opts.engine.trim() : 'default'
      if (Array.isArray(choices) && choices.length) {
        globalThis.localStorage?.setItem?.(key, JSON.stringify(choices))
        if (candId) {
          const idxKey = buildCastDraftIndexKey(bookId, chapterId, candId)
          const rawIdx = globalThis.localStorage?.getItem?.(idxKey)
          const prevList = rawIdx ? JSON.parse(rawIdx) : []
          const nextList = Array.isArray(prevList) ? [...new Set([...prevList, eng])] : [eng]
          globalThis.localStorage?.setItem?.(idxKey, JSON.stringify(nextList))
        }
      } else {
        globalThis.localStorage?.removeItem?.(key)
      }
    } catch {}
  }
  const clearCandidateDraftChoices = (bookId, chapterId, candidateVersionId) =>
    clearCandidateDraftChoicesFromStorage(globalThis.localStorage, bookId, chapterId, candidateVersionId)
  const getListenTarget = useCallback(chapterId => {
    if (!chapterId) return null
    return listenTargetRef.current.get(chapterId) ?? null
  }, [listenTargetRev])

  const getListenPolicy = useCallback(chapterId => {
    if (!chapterId) return null
    return listenPolicyRef.current.get(chapterId) ?? null
  }, [listenTargetRev])

  const hasPendingNewVersion = useCallback((chapterId, currentJobId = null) => {
    const view = active.current?.view
    const activeOperation = view?.id === chapterId ? (view.operation ?? null) : null
    const playbackRev = view?.id === chapterId ? (view.playbackJob?.rev ?? null) : null
    const listenPolicy = chapterId ? (listenPolicyRef.current.get(chapterId) ?? null) : null
    return hasPendingNewVersionTarget(listenTargetRef.current, chapterId, currentJobId, { activeOperation, listenPolicy, playbackRev })
  }, [])

  const setListenWhenReady = useCallback((chapterId, jobId, { auto = true, start = 0, oldJobId: explicitOldJobId = undefined, oldRev: explicitOldRev = undefined } = {}) => {
    if (!chapterId || !jobId) return
    const snap = player.getSnapshot()
    const view = active.current?.view
    const resolvedOldJob = explicitOldJobId !== undefined
      ? (explicitOldJobId && explicitOldJobId !== jobId ? explicitOldJobId : null)
      : ((snap.chapter === chapterId && snap.job && snap.job !== jobId)
          ? snap.job
          : (view?.id === chapterId && view?.playbackJob?.id && view.playbackJob.id !== jobId ? view.playbackJob.id : null))
    const resolvedOldRev = explicitOldRev !== undefined
      ? explicitOldRev
      : (view?.id === chapterId ? (view?.playbackJob?.rev ?? null) : null)
    listenTargetRef.current.set(chapterId, {
      jobId,
      oldJobId: resolvedOldJob,
      oldRev: resolvedOldRev,
      kind: 'follow',
      auto: Boolean(auto),
      start: Number.isSafeInteger(start) ? start : 0,
    })
    bumpListenTargetRev(n => n + 1)
  }, [])

  async function listenNewVersion({ at = 'current', jobId = null, switchToken = null, autoTriggered = false } = {}) {
    const mySwitchToken = switchToken ?? ++switchTokenSeqRef.current
    const view = active.current?.view
    const op = view?.operation
    const targetJobId = jobId || op?.id
    const releaseTokenOn = cid => {
      if (cid) {
        const latestLt = listenTargetRef.current.get(cid)
        if (latestLt?.switching === mySwitchToken) {
          listenTargetRef.current.set(cid, { ...latestLt, switching: false })
          bumpListenTargetRev(n => n + 1)
        }
        return
      }
      for (const [k, v] of listenTargetRef.current.entries()) {
        if (v?.switching === mySwitchToken) {
          listenTargetRef.current.set(k, { ...v, switching: false })
          bumpListenTargetRev(n => n + 1)
        }
      }
    }
    if (!view?.id || !targetJobId) {
      releaseTokenOn(view?.id)
      return { ok: false }
    }
    const targetId = view.id
    const gen = opGenRef.current.current(targetId)
    const seq = ++versionSwitchSeqRef.current
    const switchGuard = () => life.current && seq === versionSwitchSeqRef.current && active.current?.view?.id === targetId && !opGenRef.current.isStale(targetId, gen)
    const snap = player.getSnapshot()
    const sameChap = snap.chapter === targetId
    const prevListenTarget = listenTargetRef.current.get(targetId) ?? null
    if (autoTriggered) {
      const otherPlayingNow = Boolean(snap.chapter && snap.chapter !== targetId && ['playing', 'buffering'].includes(snap.phase))
      if (otherPlayingNow || (sameChap && snap.phase === 'paused')) {
        if (prevListenTarget) {
          listenTargetRef.current.set(targetId, { ...prevListenTarget, auto: false, switching: false })
          bumpListenTargetRev(n => n + 1)
        }
        releaseTokenOn(targetId)
        return { ok: false, reason: otherPlayingNow ? 'other_chapter' : 'user_paused' }
      }
    }
    const wasPlayingOld = Boolean(sameChap && ['playing', 'buffering'].includes(snap.phase) && snap.job && snap.job !== targetJobId)
    const initialSnapN = snap.n
    const oldJobId = (sameChap && snap.job && snap.job !== targetJobId)
      ? snap.job
      : (view.playbackJob?.id && view.playbackJob.id !== targetJobId ? view.playbackJob.id : (prevListenTarget?.oldJobId ?? null))
    auditionReturnRef.current = null
    setAuditionOperationId(null)
    sentenceSwapCleanupRef.current?.()
    sentenceSwapCleanupRef.current = null

    let targetChar = 0
    if (at === 'current' && sameChap) {
      targetChar = currentCharStartOf(snap) ?? 0
    } else if (at === 'firstReady') {
      const liveParts = Array.isArray(op?.live?.parts) ? op.live.parts : []
      const hit = liveParts.find(p => Array.isArray(p) ? Boolean(p[2]) : Boolean(p?.ready))
      targetChar = hit ? (Array.isArray(hit) ? hit[0] : (hit.start ?? 0)) : 0
    }

    const prevPolicy = listenPolicyRef.current.get(targetId) ?? null
    const prevPinOlder = active.current?.pinOlder ?? null
    const prevOldRev = prevListenTarget?.oldRev ?? view.playbackJob?.rev ?? null
    const position = Number.isSafeInteger(targetChar) ? { start: targetChar } : { n: snap.n, offset: snap.offset }
    const hadServerPin = Boolean(
      view.playback?.pinnedJob
      || view.playback?.pinnedAt
      || view.playback?.pinMode === 'explicit'
      || prevPolicy?.mode === 'background',
    )
    let didServerUnpin = false
    let readBarrierRev = null
    let unpinnedRev = view.playbackRev
    let committedServerRev = null
    let barrierToken = null
    const restorePreviousPin = async (fallbackRev, { keepAuto = false } = {}) => {
      if (prevListenTarget) {
        listenTargetRef.current.set(targetId, { ...prevListenTarget, auto: keepAuto ? true : prevListenTarget.auto, switching: false })
      } else {
        listenTargetRef.current.delete(targetId)
      }
      bumpListenTargetRev(n => n + 1)
      if (prevPolicy?.mode === 'background') setListenPolicy(targetId, prevPolicy)
      if (active.current && prevPinOlder) active.current.pinOlder = prevPinOlder
      if (didServerUnpin && oldJobId) {
        const revForRestore = Number.isSafeInteger(fallbackRev)
          ? fallbackRev
          : (Number.isSafeInteger(committedServerRev) ? committedServerRev : unpinnedRev)
        await postPinPlayback(targetId, { jobId: oldJobId, position }, revForRestore, switchGuard).catch(() => null)
      }
    }
    const clearSwitchingFlag = () => releaseTokenOn(targetId)
    try {
      // 第一步：切轨前先以不抢焦点的只读投影二次核实目标 job 与最新 media 连续缓冲，绝不提前停止旧轨
      const liveOpts = memory.options ?? optionsRef.current ?? options
      const probe = await get('chapter', {
        id: targetId,
        job: targetJobId,
        ...(liveOpts?.engine ? { engine: liveOpts.engine } : {}),
        ...(liveOpts?.mode ? { mode: liveOpts.mode } : {}),
      }).catch(error => { if (switchGuard()) errors(error); return null })
      if (!switchGuard()) return { ok: false, reason: 'stale' }
      if (!probe || !Array.isArray(probe.media) || !probe.media.length) {
        if (prevListenTarget) {
          listenTargetRef.current.set(targetId, { ...prevListenTarget, switching: false })
          bumpListenTargetRev(n => n + 1)
        }
        return { ok: false }
      }
      if (!matchesExpectedJob(probe, targetJobId)) {
        if (prevListenTarget) {
          listenTargetRef.current.set(targetId, { ...prevListenTarget, switching: false })
          bumpListenTargetRev(n => n + 1)
        }
        if (!autoTriggered) {
          flashNotice(deferText(() => t('新版暂无可播放片段，当前继续播放原音频')))
        }
        return { ok: false, reason: 'fallback_to_old', actualJobId: probe.playbackJob?.id ?? null }
      }

      // 统一锚点与连续缓冲计算：自动切轨在 probe 阶段即须通过两段连续缓冲与精确边界/rev 核验
      let idx = 0
      const requireExact = Boolean(at === 'current' && wasPlayingOld)
      if (at === 'firstReady') {
        const readyIdx = probe.media.findIndex(part => part?.ready)
        idx = readyIdx >= 0 ? readyIdx : 0
      } else {
        const anchor = resolveTrackAnchor(probe.media, targetChar)
        idx = anchor.found ? anchor.index : 0
      }
      if (autoTriggered) {
        if (wasPlayingOld && prevOldRev != null && probe.playbackJob?.rev != null && probe.playbackJob.rev !== prevOldRev) {
          if (prevListenTarget) {
            listenTargetRef.current.set(targetId, { ...prevListenTarget, auto: false, switching: false })
            bumpListenTargetRev(n => n + 1)
          }
          return { ok: false, reason: 'rev_mismatch' }
        }
        const probeFromChar = at === 'firstReady' ? (probe.media[idx]?.start ?? 0) : targetChar
        const probeGateOk = bufferGateReady({
          liveParts: probe.media,
          fromChar: probeFromChar,
          completed: probe.playbackJob?.state === 'completed',
          requireExactBoundary: requireExact,
        })
        if (!probeGateOk) {
          if (prevListenTarget) {
            listenTargetRef.current.set(targetId, { ...prevListenTarget, auto: true, switching: false })
            bumpListenTargetRev(n => n + 1)
          }
          return { ok: false, reason: 'media_not_ready' }
        }
      }

      // 第二步：目标已核实，建立播放写入屏障覆盖 unpin + 权威 revision 对账 + 绑定新轨全窗口
      if (hadServerPin) {
        try {
          const unpinRes = await postPinPlayback(targetId, { unpin: true, position }, probe.playbackRev ?? view.playbackRev, switchGuard, { holdBarrier: true })
          barrierToken = unpinRes?.barrierToken ?? null
          if (Number.isSafeInteger(unpinRes?.playbackRev)) {
            unpinnedRev = unpinRes.playbackRev
            committedServerRev = unpinRes.playbackRev
          }
          if (!switchGuard() || unpinRes?.reason === 'stale') {
            if (barrierToken !== null) {
              player.commitSwitch?.(barrierToken, { chapter: null, playbackRev: committedServerRev, takeFocus: false })
              barrierToken = null
            }
            return { ok: false, reason: 'stale' }
          }
          didServerUnpin = true
        } catch (error) {
          if (switchGuard()) errors(error)
          return { ok: false, reason: 'unpin_failed' }
        }
      } else if (typeof player?.beginSwitch === 'function') {
        const ticket = await player.beginSwitch(targetId)
        readBarrierRev = ticket?.expectedRevision ?? view.playbackRev
        barrierToken = ticket?.token ?? null
        if (ticket?.stale || !switchGuard()) {
          if (barrierToken !== null) { player.abortSwitch?.(barrierToken); barrierToken = null }
          return { ok: false, reason: 'stale' }
        }
      }

      // 第三步：获取最终权威章节快照。自动切轨先只读拉取并完成全量二次核验，通过前绝不污染视图或播放器
      const fresh = autoTriggered
        ? await get('chapter', {
            id: targetId,
            job: targetJobId,
            ...(liveOpts?.engine ? { engine: liveOpts.engine } : {}),
            ...(liveOpts?.mode ? { mode: liveOpts.mode } : {}),
          }).catch(error => { if (error?.message === 'PLAYBACK_CONFLICT') throw error; if (switchGuard()) errors(error); return null })
        : await refresh(undefined, targetJobId, barrierToken === null, switchGuard, { deferPlayerBind: barrierToken !== null, switchRev: committedServerRev ?? readBarrierRev })
            .catch(error => { if (error?.message === 'PLAYBACK_CONFLICT') throw error; if (switchGuard()) errors(error); return null })

      const latestAuthRev = checkedPlaybackRev(committedServerRev ?? readBarrierRev, fresh)

      if (!switchGuard()) {
        if (barrierToken !== null) {
          player.commitSwitch?.(barrierToken, { chapter: null, playbackRev: latestAuthRev, takeFocus: false })
          barrierToken = null
        }
        return { ok: false, reason: 'stale' }
      }
      if (!fresh || !Array.isArray(fresh.media) || !fresh.media.length) {
        if (barrierToken !== null) { player.abortSwitch?.(barrierToken, { playbackRev: latestAuthRev, hostCommitted: didServerUnpin }); barrierToken = null }
        await restorePreviousPin(latestAuthRev)
        return { ok: false }
      }
      if (!matchesExpectedJob(fresh, targetJobId)) {
        if (barrierToken !== null) { player.abortSwitch?.(barrierToken, { playbackRev: latestAuthRev, hostCommitted: didServerUnpin }); barrierToken = null }
        await restorePreviousPin(latestAuthRev)
        if (!autoTriggered) flashNotice(deferText(() => t('新版暂无可播放片段，当前继续播放原音频')))
        return { ok: false, reason: 'fallback_to_old', actualJobId: fresh.playbackJob?.id ?? null }
      }

      if (autoTriggered) {
        const snapAfter = player.getSnapshot()
        const sameChapAfter = snapAfter.chapter === targetId
        const pausedNow = Boolean(sameChapAfter && snapAfter.phase === 'paused')
        const otherPlayingAfter = Boolean(snapAfter.chapter && snapAfter.chapter !== targetId && ['playing', 'buffering'].includes(snapAfter.phase))
        const leftOldTrack = Boolean(wasPlayingOld && (!sameChapAfter || !['playing', 'buffering'].includes(snapAfter.phase) || (snapAfter.job && snapAfter.job !== oldJobId)))
        const userSeeked = Boolean(
          wasPlayingOld
          && sameChapAfter
          && (snapAfter.n !== initialSnapN || (at === 'current' && (currentCharStartOf(snapAfter) ?? targetChar) !== targetChar)),
        )
        const revMismatchAfter = Boolean(wasPlayingOld && prevOldRev != null && fresh.playbackJob?.rev != null && fresh.playbackJob.rev !== prevOldRev)
        let freshIdx = 0
        if (at === 'firstReady') {
          const readyIdx = fresh.media.findIndex(part => part?.ready)
          freshIdx = readyIdx >= 0 ? readyIdx : 0
        } else {
          const anchor = resolveTrackAnchor(fresh.media, targetChar)
          freshIdx = anchor.found ? anchor.index : 0
        }
        const finalFromChar = at === 'firstReady' ? (fresh.media[freshIdx]?.start ?? 0) : targetChar
        const finalGateOk = bufferGateReady({
          liveParts: fresh.media,
          fromChar: finalFromChar,
          completed: fresh.playbackJob?.state === 'completed',
          requireExactBoundary: requireExact,
        })
        if (pausedNow || otherPlayingAfter || leftOldTrack || userSeeked || revMismatchAfter || !finalGateOk) {
          const rejectReason = pausedNow || leftOldTrack
            ? 'user_paused'
            : otherPlayingAfter
              ? 'other_chapter'
              : userSeeked
                ? 'user_seeked'
                : revMismatchAfter
                  ? 'rev_mismatch'
                  : 'media_not_ready'
          if (barrierToken !== null) {
            player.abortSwitch?.(barrierToken, { playbackRev: latestAuthRev, hostCommitted: didServerUnpin })
            barrierToken = null
          }
          const keepAuto = rejectReason === 'media_not_ready' || rejectReason === 'user_seeked'
          await restorePreviousPin(latestAuthRev, { keepAuto })
          if (!keepAuto && prevListenTarget) {
            listenTargetRef.current.set(targetId, { ...prevListenTarget, auto: false, switching: false })
            bumpListenTargetRev(n => n + 1)
          }
          return { ok: false, reason: rejectReason }
        }
        // 自动切轨终检全通过：现在同步视图层状态，随后在屏障内原子提交
        if (active.current?.view?.id === targetId) {
          active.current.pin = targetJobId
          active.current.pinOlder = null
          active.current.view = fresh
          active.current.signature = signatureOf(fresh)
          setChapter(fresh)
        }
      }

      if (active.current) active.current.pinOlder = null
      listenTargetRef.current.set(targetId, { jobId: targetJobId, oldJobId, oldRev: prevOldRev, kind: at === 'firstReady' ? 'preview' : 'follow', auto: false, switching: mySwitchToken, start: targetChar })
      setListenPolicy(targetId, null)
      bumpListenTargetRev(n => n + 1)

      if (at === 'firstReady') {
        const readyIdx = fresh.media.findIndex(part => part?.ready)
        idx = readyIdx >= 0 ? readyIdx : 0
      } else {
        const anchor = resolveTrackAnchor(fresh.media, targetChar)
        idx = anchor.found ? anchor.index : 0
      }

      if (barrierToken !== null) {
        player.commitSwitch?.(barrierToken, {
          chapter: fresh,
          playbackRev: latestAuthRev,
          takeFocus: true,
        })
        barrierToken = null
      }

      if (!fresh.media[idx]?.ready && op?.id === targetJobId && ['queued', 'running', 'paused'].includes(op.state)) {
        if (op.state === 'paused' || op.state === 'queued') {
          await jobAction(targetJobId, 'resume', { start: fresh.media[idx]?.start ?? targetChar }).catch(() => null)
        } else {
          await post('jobs/action', { action: 'focus', id: targetJobId, n: idx }).catch(() => null)
        }
        if (!switchGuard()) return { ok: false, reason: 'stale' }
        wakePoll({ fast: true })
      }
      if (!switchGuard()) return { ok: false, reason: 'stale' }
      player.seek(idx, 0)
      player.play()
      return { ok: true, jobId: targetJobId, n: idx, ready: Boolean(fresh.media[idx]?.ready) }
    } catch (error) {
      if (error?.message !== 'PLAYBACK_CONFLICT') throw error
      if (barrierToken !== null) player.abortSwitch?.(barrierToken, { markConflict: true })
      barrierToken = null
      if (switchGuard()) errors(error)
      return { ok: false, reason: 'conflict' }
    } finally {
      if (barrierToken !== null) {
        player.abortSwitch?.(barrierToken, { playbackRev: committedServerRev, hostCommitted: committedServerRev !== null })
        barrierToken = null
      }
      clearSwitchingFlag()
    }
  }

  async function returnToOldVersion() {
    const view = active.current?.view
    if (!view?.id) return { ok: false }
    const targetId = view.id
    const gen = opGenRef.current.current(targetId)
    const seq = ++versionSwitchSeqRef.current
    const switchGuard = () => life.current && seq === versionSwitchSeqRef.current && active.current?.view?.id === targetId && !opGenRef.current.isStale(targetId, gen)
    const lt = listenTargetRef.current.get(targetId)
    const oldJobId = lt?.oldJobId || view.previousComplete?.id || view.alternateComplete?.id || null
    const newJobId = lt?.jobId || (view.operation?.purpose === 'generate' ? view.operation.id : null)
    if (!oldJobId) return { ok: false }
    const snap = player.getSnapshot()
    const wasPlaying = snap.chapter === targetId && ['playing', 'buffering'].includes(snap.phase)
    const charPos = snap.chapter === targetId ? (currentCharStartOf(snap) ?? 0) : 0
    sentenceSwapCleanupRef.current?.()
    sentenceSwapCleanupRef.current = null
    const position = Number.isSafeInteger(charPos) ? { start: charPos } : { n: snap.n, offset: snap.offset }
    let barrierToken = null
    let pinRes = null
    let committedServerRev = null
    try {
      pinRes = await postPinPlayback(targetId, { jobId: oldJobId, position }, view.playbackRev, switchGuard, { holdBarrier: true })
      barrierToken = pinRes?.barrierToken ?? null
      if (Number.isSafeInteger(pinRes?.playbackRev)) committedServerRev = pinRes.playbackRev
      if (!switchGuard() || pinRes?.reason === 'stale') {
        if (barrierToken !== null) {
          player.commitSwitch?.(barrierToken, { chapter: null, playbackRev: committedServerRev, takeFocus: false })
          barrierToken = null
        }
        return { ok: false, reason: 'stale' }
      }
      if (newJobId) {
        listenTargetRef.current.set(targetId, { jobId: newJobId, oldJobId, kind: 'keepOld', auto: false, start: charPos })
      } else {
        listenTargetRef.current.delete(targetId)
      }
      setListenPolicy(targetId, { mode: 'background', pinnedJobId: oldJobId })
      bumpListenTargetRev(n => n + 1)
      if (active.current) active.current.pinOlder = oldJobId
      const fresh = await refresh(undefined, oldJobId, barrierToken === null, switchGuard, { deferPlayerBind: barrierToken !== null, switchRev: committedServerRev })
        .catch(error => { if (error?.message === 'PLAYBACK_CONFLICT') throw error; if (switchGuard()) errors(error); return null })
      const authRev = checkedPlaybackRev(committedServerRev, fresh)
      if (!switchGuard()) {
        if (barrierToken !== null) {
          player.commitSwitch?.(barrierToken, { chapter: null, playbackRev: authRev, takeFocus: false })
          barrierToken = null
        }
        return { ok: false, reason: 'stale' }
      }
      if (!fresh || !Array.isArray(fresh.media) || !fresh.media.length) {
        if (barrierToken !== null) {
          player.commitSwitch?.(barrierToken, { chapter: null, playbackRev: authRev, takeFocus: false })
          barrierToken = null
        }
        return { ok: false }
      }
      if (!matchesExpectedJob(fresh, oldJobId)) {
        if (barrierToken !== null) {
          player.commitSwitch?.(barrierToken, { chapter: null, playbackRev: authRev, takeFocus: false })
          barrierToken = null
        }
        return { ok: false, reason: 'fallback_to_old', actualJobId: fresh.playbackJob?.id ?? null }
      }
      if (barrierToken !== null) {
        player.commitSwitch?.(barrierToken, {
          chapter: fresh,
          playbackRev: authRev,
          takeFocus: true,
        })
        barrierToken = null
      }
      const anchor = resolveTrackAnchor(fresh.media, charPos)
      const idx = anchor.found ? anchor.index : 0
      player.seek(idx, 0)
      if (wasPlaying) player.play()
      return { ok: true, jobId: oldJobId, n: idx }
    } catch (error) {
      if (barrierToken !== null) {
        player.abortSwitch?.(barrierToken, { playbackRev: committedServerRev, hostCommitted: committedServerRev !== null, markConflict: error?.message === 'PLAYBACK_CONFLICT' })
        barrierToken = null
      }
      if (switchGuard()) errors(error)
      return { ok: false, reason: error?.message === 'PLAYBACK_CONFLICT' ? 'conflict' : 'failed' }
    } finally {
      if (barrierToken !== null) {
        player.abortSwitch?.(barrierToken, { playbackRev: committedServerRev, hostCommitted: committedServerRev !== null })
        barrierToken = null
      }
    }
  }

  async function loadCastReview(chapterId, extra = {}) {
    const targetId = chapterId || active.current?.view?.id || chapter?.id
    if (!targetId) return null
    const bookId = extra.bookId || (active.current?.view?.id === targetId ? active.current.view.book : '') || (chapter?.id === targetId ? chapter.book : '') || ''
    const reqMode = extra.mode ?? 'multi'
    const reqEngine = extra.engine ?? options.engine
    const ownerCandidateVersionId = typeof extra.candidateVersionId === 'string' && extra.candidateVersionId ? extra.candidateVersionId : null
    const draftChoices = Array.isArray(extra.draftChoices)
      ? extra.draftChoices
      : loadCastDraftChoices(bookId, targetId, { candidateVersionId: ownerCandidateVersionId, engine: reqEngine })
    const reqGen = Number.isInteger(extra.generation) ? extra.generation : opGenRef.current.current(targetId)
    if (ownerCandidateVersionId && extra.bindEngineToCandidate === true && reqEngine) {
      const curCont = continuationsRef.current.get(targetId)
      if (curCont && !isTerminalContinuation(curCont) && curCont.candidateVersionId === ownerCandidateVersionId && curCont.engine !== reqEngine) {
        continuationsRef.current.set(targetId, { ...curCont, engine: reqEngine })
        bumpContinuationRev(n => n + 1)
      }
      const curRecast = pendingRecastRef.current.get(targetId)
      if (curRecast && (curRecast.candidateVersionId === ownerCandidateVersionId || (active.current?.view?.editorialCandidateSummary?.versionId === ownerCandidateVersionId && matchesCandidateVersion(curRecast, active.current.view.editorialCandidateSummary)))) {
        pendingRecastRef.current.set(targetId, { ...curRecast, candidateVersionId: ownerCandidateVersionId, engine: reqEngine })
      } else if (!curRecast && active.current?.view?.id === targetId && active.current?.view?.editorialCandidateSummary?.versionId === ownerCandidateVersionId) {
        pendingRecastRef.current.set(targetId, {
          candidateVersionId: ownerCandidateVersionId,
          castOpId: active.current.view.editorialCandidateSummary.jobId ?? null,
          engine: reqEngine,
          autoAdopt: false,
          book: bookId,
        })
      }
    }
    const seq = (castReviewSeqByChapterRef.current.get(targetId) ?? 0) + 1
    castReviewSeqByChapterRef.current.set(targetId, seq)
    const isStillValid = () => {
      if (!life.current) return false
      if (seq !== castReviewSeqByChapterRef.current.get(targetId)) return false
      if (opGenRef.current.isStale(targetId, reqGen)) return false
      if (ownerCandidateVersionId) {
        if (discardedCandidateRef.current.get(targetId) === ownerCandidateVersionId) return false
        const liveView = active.current?.view?.id === targetId ? active.current.view : null
        if (liveView && liveView.editorialCandidateSummary && liveView.editorialCandidateSummary.versionId !== ownerCandidateVersionId) return false
      }
      return true
    }
    try {
      const review = await fetchCastReview({
        chapter: targetId,
        engine: reqEngine,
        mode: reqMode,
        ...(draftChoices.length ? { draftChoices } : {}),
        ...(ownerCandidateVersionId ? { candidateVersionId: ownerCandidateVersionId } : {}),
        ...(typeof extra.operationId === 'string' && extra.operationId ? { operationId: extra.operationId } : {}),
        ...(typeof extra.presetId === 'string' && extra.presetId ? { presetId: extra.presetId } : {}),
        ...(extra.forceOverwriteEdits === true ? { forceOverwriteEdits: true } : {}),
        ...(typeof extra.redoSalt === 'string' && extra.redoSalt ? { redoSalt: extra.redoSalt } : {}),
        ...(typeof extra.reuse === 'boolean' ? { reuse: extra.reuse } : {}),
        refreshCatalog: extra.refreshCatalog === true,
      })
      const liveMode = memory.options?.mode ?? optionsRef.current?.mode ?? options.mode
      if (isStillValid() && (reqMode !== 'multi' || liveMode === 'multi' || extra.allowAnyMode)) {
        const effectiveDrafts = Array.isArray(review?.draftChoices) ? review.draftChoices : draftChoices
        const resolvedCandId = review?.candidateVersionId ?? ownerCandidateVersionId ?? null
        setChapterCastReview(targetId, prev => ({
          ...(prev?.chapterId === targetId ? prev : {}),
          open: active.current?.view?.id === targetId ? Boolean(prev?.open) : false,
          chapterId: targetId,
          bookId,
          review,
          draftChoices: effectiveDrafts,
          ownerCandidateVersionId: resolvedCandId,
          engine: review?.engine ?? reqEngine ?? null,
          ...(Array.isArray(review?.droppedRoleIds) ? { droppedRoleIds: review.droppedRoleIds } : {}),
          ...(Array.isArray(review?.droppedDetails) ? { droppedDetails: review.droppedDetails } : {}),
          ...(resolvedCandId ? { candidateVersionId: resolvedCandId } : {}),
          ...(review?.operationId ? { operationId: review.operationId } : {}),
          error: null,
        }))
      }
      return review
    } catch (error) {
      const liveMode = memory.options?.mode ?? optionsRef.current?.mode ?? options.mode
      if (isStillValid() && (reqMode !== 'multi' || liveMode === 'multi' || extra.allowAnyMode)) {
        setChapterCastReview(targetId, prev => ({
          ...(prev?.chapterId === targetId ? prev : {}),
          open: extra.keepOpen === true ? Boolean(prev?.open) : false,
          chapterId: targetId,
          bookId,
          ownerCandidateVersionId: prev?.ownerCandidateVersionId ?? ownerCandidateVersionId ?? null,
          error: error?.message || 'SERVICE_UNAVAILABLE',
        }))
      }
      throw error
    }
  }
  async function openCastReview(chapterId, extra = {}) {
    const targetId = chapterId || active.current?.view?.id || chapter?.id
    if (!targetId) return null
    const bookId = extra.bookId || (active.current?.view?.id === targetId ? active.current.view.book : '') || (chapter?.id === targetId ? chapter.book : '') || ''
    const reqEngine = extra.engine ?? options.engine
    const ownerCandidateVersionId = typeof extra.candidateVersionId === 'string' && extra.candidateVersionId ? extra.candidateVersionId : null
    const reqGen = opGenRef.current.current(targetId)
    const draftChoices = Array.isArray(extra.draftChoices)
      ? extra.draftChoices
      : loadCastDraftChoices(bookId, targetId, { candidateVersionId: ownerCandidateVersionId, engine: reqEngine })
    try {
      const review = await loadCastReview(targetId, {
        bookId,
        engine: reqEngine,
        mode: extra.mode ?? 'multi',
        draftChoices,
        ...(ownerCandidateVersionId ? { candidateVersionId: ownerCandidateVersionId } : {}),
        ...(extra.bindEngineToCandidate === true ? { bindEngineToCandidate: true } : {}),
        generation: reqGen,
        allowAnyMode: true,
      })
      if (
        life.current
        && review
        && !opGenRef.current.isStale(targetId, reqGen)
        && (!ownerCandidateVersionId || discardedCandidateRef.current.get(targetId) !== ownerCandidateVersionId)
      ) {
        const resolvedCandId = review?.candidateVersionId ?? ownerCandidateVersionId ?? null
        setChapterCastReview(targetId, {
          open: active.current?.view?.id === targetId,
          chapterId: targetId,
          bookId,
          review,
          draftChoices,
          ownerCandidateVersionId: resolvedCandId,
          engine: review?.engine ?? reqEngine ?? null,
          ...(resolvedCandId ? { candidateVersionId: resolvedCandId } : {}),
          error: null,
        })
      }
      return review
    } catch {
      return null
    }
  }
  async function confirmCastReview(payload = {}) {
    const res = await submitCastReview(payload)
    if (payload.bookId && payload.chapter) saveCastDraftChoices(payload.bookId, payload.chapter, [])
    await refresh().catch(() => null)
    return res
  }
  async function confirmCastAndStart(payload = {}) {
    const targetChapter = active.current?.view ?? chapter
    const chapId = payload.chapter || targetChapter?.id || null
    const gen = Number.isInteger(payload.generation) ? payload.generation : (chapId ? opGenRef.current.current(chapId) : 0)
    const isCurrentChap = () => !isStaleOp({
      alive: life.current,
      currentChapterId: active.current?.view?.id ?? null,
      targetChapterId: chapId,
      currentGen: opGenRef.current.current(chapId),
      opGen: gen,
    })
    const snap = player.getSnapshot()
    const hasExplicitPin = Boolean(targetChapter?.playback?.pinnedAt || targetChapter?.playback?.pinMode === 'explicit')
    const hadComplete = Boolean(targetChapter?.media?.length > 0 && targetChapter.media.every(part => part.ready))
    const otherPlaying = Boolean(snap.chapter && chapId && snap.chapter !== chapId && ['playing', 'buffering'].includes(snap.phase))
    let genToken = null
    if (payload.listen !== false && chapId && !hasExplicitPin && !hadComplete && !otherPlaying) {
      genToken = listenIntentRef.current.arm({ chapterId: chapId, start: 0, wantsListen: true })
      syncListenIntent()
    }
    try {
      const res = await submitCastReviewAndStart(payload)
      if (payload.bookId && payload.chapter) saveCastDraftChoices(payload.bookId, payload.chapter, [])
      if (life.current && chapId) setChapterCastReview(chapId, null)
      const firstJob = res?.jobs?.[0]
      const jobId = typeof firstJob === 'string' ? firstJob : (firstJob?.id ?? null)
      if (!jobId) {
        if (genToken !== null && listenIntentRef.current.get()?.generation === genToken) {
          listenIntentRef.current.cancel()
          syncListenIntent()
        }
        return { ...res, ok: false, reason: 'failed', stage: 'blocked' }
      }
      if (!isCurrentChap()) {
        if (genToken !== null && listenIntentRef.current.get()?.generation === genToken) {
          listenIntentRef.current.cancel()
          syncListenIntent()
        }
        if (payload.listen !== false && listenPolicyRef.current.get(chapId)?.mode !== 'background') {
          setListenWhenReady(chapId, jobId, { auto: true, start: 0 })
        }
        changeShelf(n => n + 1)
        wakePoll({ fast: true })
        return { ...res, ok: true, stage: 'synth-enqueued', jobId, deferred: true, chapterId: chapId }
      }
      if (genToken !== null && jobId) {
        listenIntentRef.current.bindJob(genToken, jobId)
        syncListenIntent()
      }
      const hadPendingRecast = Boolean(chapId && pendingRecastRef.current.has(chapId))
      bindPendingRecast(chapId, res, { forceNoAuto: payload.listen === false })
      if (!hadPendingRecast && chapId && jobId && payload.listen !== false && !hasExplicitPin && listenPolicyRef.current.get(chapId)?.mode !== 'background') {
        setListenWhenReady(chapId, jobId, { auto: !otherPlaying, start: 0 })
      }
      if (jobId) setSessionActiveJobId(jobId)
      changeShelf(n => n + 1)
      wakePoll({ fast: true })
      const shouldAdopt = Boolean(payload.listen !== false && jobId && !hasExplicitPin && !hadComplete && !otherPlaying)
      const fresh = await refresh(undefined, shouldAdopt ? jobId : undefined, shouldAdopt, isCurrentChap).catch(() => null)
      if (genToken !== null && jobId && isCurrentChap()) consumeListen(fresh ?? active.current?.view)
      return { ...res, ok: true, stage: 'synth-enqueued', jobId }
    } catch (error) {
      if (genToken !== null && listenIntentRef.current.get()?.generation === genToken) {
        listenIntentRef.current.cancel()
        syncListenIntent()
      }
      throw error
    }
  }
  function bindPendingRecast(chapterId, res, { forceNoAuto = false } = {}) {
    const entry = chapterId ? pendingRecastRef.current.get(chapterId) : null
    if (!entry || res?.ok === false) return
    if (res?.stage === 'cast-enqueued') return
    const firstJob = res?.jobs?.[0]
    const jobId = res?.jobId ?? (typeof firstJob === 'string' ? firstJob : firstJob?.id)
    if (jobId) {
      setListenWhenReady(chapterId, jobId, { auto: forceNoAuto ? false : entry.auto, start: 0 })
      pendingRecastRef.current.delete(chapterId)
    }
  }
  async function handoffSynthesisSuccess(
    chapterId,
    cont,
    jobId,
    { targetBookId = null, oldJobId = null, oldRev = null, listen = null, isCurrentUI = true, continuationId = null, attemptToken = null, clearEpoch = null } = {},
  ) {
    if (!chapterId || !jobId) return false
    const expectedContId = continuationId ?? cont?.id ?? null
    const expectedAttempt = attemptToken ?? cont?.attemptToken ?? null
    const entryClearEpoch = Number.isInteger(clearEpoch) ? clearEpoch : (chapterClearEpochRef.current.get(chapterId) ?? 0)
    const autoListen = cont ? wantsAutoListen(cont) : (listen !== false)
    const effectiveBookId = targetBookId || cont?.bookId || (active.current?.view?.id === chapterId ? active.current.view.book : '') || ''
    const effectiveOldJob = cont?.oldJobId ?? oldJobId ?? (active.current?.view?.id === chapterId ? active.current.view.playbackJob?.id ?? null : null)
    const effectiveOldRev = cont?.oldRev ?? oldRev ?? (active.current?.view?.id === chapterId ? active.current.view.playbackJob?.rev ?? null : null)
    if (cont) {
      await persistContinuationOptions(cont, effectiveBookId, { isCurrentUI: isCurrentUI && active.current?.view?.id === chapterId }).catch(() => {})
    }
    if (!life.current) return false
    if ((chapterClearEpochRef.current.get(chapterId) ?? 0) !== entryClearEpoch) return false
    if (expectedContId && !ownsContinuationAttempt(continuationsRef.current.get(chapterId), expectedContId, expectedAttempt)) {
      return false
    }
    if (cont?.listenChoice === 'background') {
      if (effectiveOldJob) setListenPolicy(chapterId, { mode: 'background', pinnedJobId: effectiveOldJob })
      setListenWhenReady(chapterId, jobId, { auto: false, start: 0, oldJobId: effectiveOldJob, oldRev: effectiveOldRev })
    } else if (autoListen) {
      setListenPolicy(chapterId, null)
      setListenWhenReady(chapterId, jobId, { auto: true, start: 0, oldJobId: effectiveOldJob, oldRev: effectiveOldRev })
    } else {
      setListenWhenReady(chapterId, jobId, { auto: false, start: 0, oldJobId: effectiveOldJob, oldRev: effectiveOldRev })
    }
    const curRecast = pendingRecastRef.current.get(chapterId)
    if (curRecast && (!expectedContId || !curRecast.continuationId || curRecast.continuationId === expectedContId)) {
      pendingRecastRef.current.delete(chapterId)
    }
    setChapterCastReview(chapterId, null)
    const liveCont = continuationsRef.current.get(chapterId)
    if (!expectedContId || (liveCont?.id === expectedContId && (!expectedAttempt || liveCont.attemptToken === expectedAttempt))) {
      if (continuationsRef.current.delete(chapterId)) bumpContinuationRev(n => n + 1)
    }
    return true
  }
  async function recastChapter(opts = {}) {
    const {
      auto = true,
      allowAutoAdopt = false,
      triggerSource = 'manual',
      engine = null,
      editorialProvider = null,
      roleDraftChoices = null,
      targetChapterId = null,
      targetChapter = null,
      generation = null,
      operationId = null,
      continuationId = null,
    } = opts
    const view = targetChapter ?? active.current?.view ?? chapter
    const chapId = targetChapterId ?? view?.id ?? null
    if (!chapId || !view) return { ok: false, reason: 'missing', stage: 'blocked' }
    const manual = hasManualScriptEdits(view.editorial)
    const ignoreVersionId = view.editorialCandidateSummary?.versionId ?? null
    const effectiveEngine = engine || view.bookDefaultEngine || optionsRef.current?.engine || options.engine || 'edge'

    let preAuth = null
    const wantsAutoAdopt = Boolean(allowAutoAdopt === true && !continuationId && !manual)
    if (wantsAutoAdopt) {
      let oldSnap = null
      try {
        const prep = await post('jobs/prepare', {
          chapters: [chapId],
          replacement: true,
          mode: 'multi',
          engine: effectiveEngine,
        })
        oldSnap = prep?.replacement?.oldAudioSnapshot ?? null
      } catch {
        oldSnap = null
      }
      if (oldSnap) {
        const hasOld = Boolean(oldSnap.hasOldAudio)
        let confirmed = false
        if (hasOld) {
          const choice = await decide({
            title: deferText(() => t('重新编剧并替换本章音频？')),
            text: deferText(() => t('编剧期间保留旧音频（失败或取消不受影响）；编剧成功且通过检查后将自动清理本章旧音频并按新剧本重新合成，无法切回旧版。')),
            choices: [['recast', deferText(() => t('确认重编并替换'))], [null, deferText(() => t('取消'))]],
            destructive: true,
          })
          if (choice !== 'recast') return { ok: false, reason: 'cancelled', stage: 'blocked' }
          confirmed = true
        }
        preAuth = {
          confirmed,
          hasOldAudio: hasOld,
          scopeDigest: typeof oldSnap.scopeDigest === 'string' ? oldSnap.scopeDigest : '',
          audioClearedAt: Number.isSafeInteger(oldSnap.audioClearedAt) ? oldSnap.audioClearedAt : 0,
          chapterId: chapId,
          book: view.book,
          baseRev: view.rev,
          triggerSource,
          createdAt: Date.now(),
          consumed: false,
        }
      }
    }

    const res = await generate('cast', false, '', {
      mode: 'multi',
      candidateMode: true,
      ...(engine ? { engine } : {}),
      ...(editorialProvider ? { editorialProvider } : {}),
      ...(operationId ? { operationId } : {}),
      targetChapterId: chapId,
      targetChapter: view,
      ...(Number.isInteger(generation) ? { generation } : {}),
    })
    if (res?.ok === false) return res
    const firstJob = res?.jobs?.[0]
    const castOpId = res?.jobId ?? (typeof firstJob === 'string' ? firstJob : (firstJob?.id ?? null))
    if (!castOpId) return { ok: false, reason: 'failed', stage: 'blocked' }
    // Continuations register only after their caller rechecks ownership of the attempt.
    if (continuationId) return { ...res, ok: true, stage: 'cast-enqueued', jobId: castOpId }
    pendingRecastRef.current.set(chapId, {
      continuationId: null,
      autoAdopt: Boolean(wantsAutoAdopt && !manual && preAuth),
      auto: Boolean(auto),
      castOpId,
      ignoreVersionId,
      baseRev: view.rev,
      engine: engine ?? null,
      editorialProvider: editorialProvider ?? null,
      roleDraftChoices: Array.isArray(roleDraftChoices) ? roleDraftChoices : null,
      book: view.book,
      preAuth: preAuth ? { ...preAuth, castOpId } : null,
    })
    return { ...res, ok: true, stage: 'cast-enqueued', jobId: castOpId }
  }
  async function handoffReplacementSuccess(
    chapterId,
    cont,
    res,
    { targetBookId = null, listen = true, isCurrentUI = true, continuationId = null, attemptToken = null } = {},
  ) {
    const jobId = res?.jobId ?? res?.jobs?.[0]?.id ?? null
    if (!chapterId || !jobId) return false
    if (adoptedReplacementJobsRef.current.has(jobId)) return true
    adoptedReplacementJobsRef.current.add(jobId)

    const effectiveBookId = targetBookId || cont?.bookId || (active.current?.view?.id === chapterId ? active.current.view.book : '') || ''
    if (cont) {
      await persistContinuationOptions(cont, effectiveBookId, { isCurrentUI: isCurrentUI && active.current?.view?.id === chapterId }).catch(() => {})
    }
    if (!life.current) return false

    const snapNow = player.getSnapshot()
    const currentView = active.current?.view
    const stillOnChapter = Boolean(currentView?.id === chapterId)
    const playingReplacedChapter = Boolean(snapNow.chapter === chapterId && snapNow.job !== jobId)
    const otherChapPlaying = Boolean(snapNow.chapter && snapNow.chapter !== chapterId && ['playing', 'buffering'].includes(snapNow.phase))
    const userPausedManually = Boolean(snapNow.chapter === chapterId && snapNow.phase === 'paused')

    if (playingReplacedChapter) {
      player.unbind?.({ chapter: chapterId, clearedChapterIds: [chapterId] })
    } else {
      player.unbind?.({ clearedChapterIds: [chapterId] })
    }
    versionSwitchSeqRef.current += 1
    chapterClearEpochRef.current.set(chapterId, (chapterClearEpochRef.current.get(chapterId) ?? 0) + 1)
    opGenRef.current.next(chapterId)
    listenTargetRef.current.delete(chapterId)
    listenPolicyRef.current.delete(chapterId)
    writeListenPolicy(undefined, chapterId, null)
    if (auditionReturnRef.current?.chapterId === chapterId) {
      auditionReturnRef.current = null
      setAuditionOperationId(null)
    }

    const shouldAutoListen = Boolean(
      listen === true
      && !res?.replay
      && stillOnChapter
      && !otherChapPlaying
      && !userPausedManually,
    )
    if (shouldAutoListen) {
      const intentGen = listenIntentRef.current.arm({ chapterId, start: 0, wantsListen: true })
      if (intentGen !== null) listenIntentRef.current.bindJob(intentGen, jobId)
      syncListenIntent()
      setListenWhenReady(chapterId, jobId, { auto: true, start: 0, oldJobId: null, oldRev: null })
    } else {
      setListenWhenReady(chapterId, jobId, { auto: false, start: 0, oldJobId: null, oldRev: null })
    }

    const curRecast = pendingRecastRef.current.get(chapterId)
    if (curRecast && (!continuationId || !curRecast.continuationId || curRecast.continuationId === continuationId)) {
      pendingRecastRef.current.delete(chapterId)
    }
    setChapterCastReview(chapterId, null)
    const liveCont = continuationsRef.current.get(chapterId)
    if (!continuationId || (liveCont?.id === continuationId && (!attemptToken || liveCont.attemptToken === attemptToken))) {
      if (continuationsRef.current.delete(chapterId)) bumpContinuationRev(n => n + 1)
    }
    setVoiceImpactPrompt(prev => (prev?.chapterId === chapterId ? null : prev))
    setSessionActiveJobId(jobId)
    changeShelf(n => n + 1)
    wakePoll({ fast: true })

    if (stillOnChapter && active.current) {
      active.current.pin = null
      active.current.pinOlder = null
      // 开启首段自动播放时不提前强绑尚未就绪的新 jobId，由 listenIntent + 首段就绪轮询单次接管起播
      const fresh = await refresh(undefined, shouldAutoListen ? null : jobId, false, () => active.current?.view?.id === chapterId).catch(() => null)
      if (shouldAutoListen && active.current?.view?.id === chapterId) consumeListen(fresh ?? active.current?.view)
    }
    if (res?.autoCancelledPausedCount > 0 && stillOnChapter) {
      const isRunningNow = res?.job?.state === 'running' || res?.jobs?.[0]?.state === 'running'
      flashNotice(deferText(() => (isRunningNow
        ? t('已取消 {count} 个暂停任务，新制作已开始', { count: res.autoCancelledPausedCount })
        : t('已取消 {count} 个暂停任务，新制作已加入队列', { count: res.autoCancelledPausedCount }))))
    }
    return true
  }

  function isBlockingCoveredByConfirmation(details, confirmedAllow, confirmedJobs) {
    if (!confirmedAllow) return false
    const total = Number(details?.total)
    if (total === 0) return true
    if (!Number.isFinite(total) || total < 0) return false
    if (details?.activeCount > 0 || details?.pausedOnly !== true) return false
    if (details?.hasUncertain === true || details?.hasDangerousPaused === true || details?.hasDangerousBlocking === true || details?.scopeChanged === true) return false
    const liveSnapshots = Array.isArray(details?.pausedJobsSnapshot) ? details.pausedJobsSnapshot : []
    if (liveSnapshots.length !== total || !Array.isArray(confirmedJobs) || confirmedJobs.length !== total) return false
    const byId = new Map()
    for (const item of confirmedJobs) {
      if (item && typeof item.id === 'string' && item.id) byId.set(item.id, item)
    }
    if (byId.size !== total) return false
    for (const live of liveSnapshots) {
      const prev = byId.get(live.id)
      if (!prev) return false
      if ((prev.state ?? null) !== (live.state ?? null)) return false
      if ((prev.mode ?? null) !== (live.mode ?? null)) return false
      if ((prev.engine ?? null) !== (live.engine ?? null)) return false
      if ((prev.error || null) !== (live.error || null)) return false
      if (Boolean(prev.laivoxPause) !== Boolean(live.laivoxPause)) return false
      if (Boolean(prev.uncertain) !== Boolean(live.uncertain)) return false
      if ((prev.purpose ?? null) !== (live.purpose ?? null)) return false
      if ((prev.stage ?? null) !== (live.stage ?? null)) return false
      if (Boolean(prev.partsOpen) !== Boolean(live.partsOpen)) return false
      if (Boolean(prev.aiDispatch) !== Boolean(live.aiDispatch)) return false
      if ((prev.rev ?? null) !== (live.rev ?? null)) return false
      if ((prev.chapter ?? null) !== (live.chapter ?? null)) return false
      if ((prev.scope ?? 'chapter') !== (live.scope ?? 'chapter')) return false
    }
    return true
  }

  async function submitReplacement(
    chapterId,
    {
      cont = null,
      mode = 'multi',
      engine = null,
      operationId = null,
      candidateVersionId = null,
      forceOverwriteEdits = false,
      presetId = null,
      roleDraftChoices = null,
      candidateReviewConfirmation = null,
      listen = true,
      confirmKind = 'redo',
      preAuthorizedOldAudio = null,
      isAutoPath = false,
      wasUnknown = false,
      providedCostConfirmation = null,
      targetChapter = null,
      continuationId = null,
      attemptToken = null,
      entryClearEpoch = null,
      gen = null,
    } = {},
  ) {
    const view = targetChapter ?? (active.current?.view?.id === chapterId ? active.current.view : null)
    const opId = operationId || cont?.startOpId || crypto.randomUUID()
    const baseEpoch = Number.isInteger(entryClearEpoch) ? entryClearEpoch : (chapterClearEpochRef.current.get(chapterId) ?? 0)
    const baseGen = Number.isInteger(gen) ? gen : opGenRef.current.current(chapterId)
    const owns = () => life.current
      && (chapterClearEpochRef.current.get(chapterId) ?? 0) === baseEpoch
      && (!continuationId || ownsContinuationAttempt(continuationsRef.current.get(chapterId), continuationId, attemptToken))
    const isCurrentUI = () => !isStaleOp({
      alive: life.current,
      currentChapterId: active.current?.view?.id ?? null,
      targetChapterId: chapterId,
      currentGen: opGenRef.current.current(chapterId),
      opGen: baseGen,
    })

    if (wasUnknown && opId) {
      const raw = await get('operations/result', { id: opId }).catch(() => null)
      if (!owns()) return { ok: false, reason: 'stale', stage: 'blocked' }
      const receipt = raw?.receipt ?? raw
      const recJobId = receipt?.jobId ?? (Array.isArray(receipt) ? receipt[0] : (receipt?.jobs?.[0]?.id ?? null))
      if (recJobId) {
        await handoffReplacementSuccess(chapterId, cont ? clearContinuationUnknown(cont) : null, { ...(typeof receipt === 'object' ? receipt : {}), jobId: recJobId, replay: true }, {
          targetBookId: cont?.bookId || view?.book || '',
          listen,
          isCurrentUI: isCurrentUI(),
          continuationId,
          attemptToken,
        })
        return { ok: true, stage: 'synth-enqueued', jobId: recJobId, recovered: true, replacement: true }
      }
    }

    const effectiveMode = mode === 'reading' ? 'reading' : 'multi'
    const effectiveEngine = engine || cont?.engine || view?.bookDefaultEngine || optionsRef.current?.engine || options.engine || 'edge'
    const draftLike = cont ?? { chapterId, mode: effectiveMode, engine: effectiveEngine, startOpId: opId }

    let confirmedAllowCancelPaused = false
    let confirmedPausedJobIds = null
    let confirmedPausedJobs = null
    let confirmedOldSnap = null
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let prepared
      try {
        prepared = await post('jobs/prepare', toReplacementPreparePayload(draftLike, {
          operationId: opId,
          candidateVersionId,
          roleDraftChoices,
          forceOverwriteEdits,
          presetId,
        }))
      } catch (err) {
        if (!owns()) return { ok: false, reason: 'stale', stage: 'blocked' }
        return { ok: false, reason: err?.message || 'failed', stage: 'blocked', rolledBack: true, error: err }
      }
      if (!owns()) return { ok: false, reason: 'stale', stage: 'blocked' }
      if (prepared?.replacement?.exporting) {
        return { ok: false, reason: 'BOOK_EXPORTING', stage: 'blocked', rolledBack: true, error: new Error('BOOK_EXPORTING') }
      }
      if (prepared?.synthBlock) {
        const blockCode = prepared.synthBlock.code || 'LAIVOX_STATUS_UNKNOWN'
        const blockErr = Object.assign(new Error(blockCode), { details: { synthBlock: prepared.synthBlock } })
        return { ok: false, reason: blockCode, stage: 'blocked', rolledBack: true, details: prepared.synthBlock, error: blockErr }
      }
      const blockDetails = prepared?.replacement?.blocking
      if (
        Number(blockDetails?.total) > 0
        && !isSafeSynthPausedBlock(blockDetails)
        && !isBlockingCoveredByConfirmation(blockDetails, confirmedAllowCancelPaused, confirmedPausedJobs)
      ) {
        if (isAutoPath || attempt >= 2) {
          return { ok: false, reason: 'TASKS_BLOCK_SAVE', stage: 'blocked', rolledBack: true, details: blockDetails }
        }
        let stopped
        try {
          stopped = await stopBlockingTasks(blockDetails)
        } catch (err) {
          if (!owns()) return { ok: false, reason: 'stale', stage: 'blocked' }
          return { ok: false, reason: err?.message || 'failed', stage: 'blocked', rolledBack: true, error: err }
        }
        if (!owns()) return { ok: false, reason: 'stale', stage: 'blocked' }
        if (!stopped) return { ok: false, reason: 'cancelled', stage: 'blocked', rolledBack: true }
        if (stopped?.allowCancelPaused) {
          confirmedAllowCancelPaused = true
          confirmedPausedJobIds = Array.isArray(blockDetails?.pausedJobIds) ? blockDetails.pausedJobIds : null
          confirmedPausedJobs = Array.isArray(blockDetails?.pausedJobsSnapshot) ? blockDetails.pausedJobsSnapshot : null
        } else {
          confirmedAllowCancelPaused = false
          confirmedPausedJobIds = null
          confirmedPausedJobs = null
        }
        continue
      }
      const reusedAllConfirmedCount = Boolean(
        candidateVersionId
        && !prepared?.candidateReview?.requiresReview
        && Array.isArray(prepared?.planDisplay?.targetRoles)
        && prepared.planDisplay.targetRoles.length > 0,
      ) ? prepared.planDisplay.targetRoles.length : 0

      const oldSnap = prepared?.replacement?.oldAudioSnapshot ?? { hasOldAudio: false, scopeDigest: '', audioClearedAt: 0 }
      let clearAudioConfirmed = false
      if (oldSnap.hasOldAudio) {
        const preMatches = Boolean(
          preAuthorizedOldAudio
          && preAuthorizedOldAudio.confirmed === true
          && preAuthorizedOldAudio.hasOldAudio === true
          && preAuthorizedOldAudio.scopeDigest === oldSnap.scopeDigest
          && preAuthorizedOldAudio.audioClearedAt === oldSnap.audioClearedAt,
        )
        const priorMatches = Boolean(
          confirmedOldSnap
          && confirmedOldSnap.hasOldAudio === true
          && confirmedOldSnap.scopeDigest === oldSnap.scopeDigest
          && confirmedOldSnap.audioClearedAt === oldSnap.audioClearedAt,
        )
        if (preMatches || priorMatches) {
          clearAudioConfirmed = true
        } else if (isAutoPath) {
          return { ok: false, reason: 'auth_required', stage: 'blocked', rolledBack: true }
        } else {
          const confirmed = await decide(confirmKind === 'adopt'
            ? {
                title: deferText(() => t('采用新剧本并清理旧音频？')),
                text: deferText(() => (reusedAllConfirmedCount > 0
                  ? `${t('采用新剧本后将清理本章现有音频（含历史版本）并按新剧本重新制作，无法切回旧版音频。正文、角色、批注与书签均会保留。')}\n${t('本章 {count} 位角色音色均已确认，将沿用现有配音阵容。', { count: reusedAllConfirmedCount })}`
                  : t('采用新剧本后将清理本章现有音频（含历史版本）并按新剧本重新制作，无法切回旧版音频。正文、角色、批注与书签均会保留。'))),
                choices: [['adopt', deferText(() => t('清理并采用'))], [null, deferText(() => t('取消'))]],
                destructive: true,
              }
            : {
                title: deferText(() => t('清理旧音频并重新制作？')),
                text: deferText(() => t('确定后将清理本章现有音频（含历史版本）并重新整章合成，无法切回旧版音频。正文、角色、剧本、批注与书签均会保留。')),
                choices: [['confirm', deferText(() => t('清理并重做'))], [null, deferText(() => t('取消'))]],
                destructive: true,
              })
          if (!owns()) return { ok: false, reason: 'stale', stage: 'blocked' }
          if (!confirmed) return { ok: false, reason: 'cancelled', stage: 'blocked', rolledBack: true }
          clearAudioConfirmed = true
          confirmedOldSnap = { hasOldAudio: true, scopeDigest: oldSnap.scopeDigest, audioClearedAt: oldSnap.audioClearedAt }
        }
      }

      let costConfirmation = null
      const costPlan = prepared?.costPlan ?? null
      if (costPlan?.requiresConfirmation) {
        if (
          providedCostConfirmation?.proof
          && providedCostConfirmation?.snapshot?.operationId === costPlan.operationId
          && (!costPlan.digest || providedCostConfirmation.snapshot?.digest === costPlan.digest)
        ) {
          costConfirmation = providedCostConfirmation
        } else if (isAutoPath) {
          return { ok: false, reason: 'cost_confirm_required', stage: 'blocked', rolledBack: true }
        } else {
          const planReply = await decide({
            kind: 'plan',
            title: deferText(() => t('制作单')),
            plan: {
              ...prepared,
              planDisplay: prepared?.planDisplay ?? null,
              replacement: true,
              clearOldAudio: Boolean(prepared?.planDisplay?.clearOldAudio ?? oldSnap?.hasOldAudio),
              reusedAllConfirmedCount,
              chapters: [chapterId],
              estimate: { requests: 0, provisional: false, clean: 0, cast: 0 },
              options: {
                ...(optionsRef.current ?? options),
                mode: effectiveMode,
                engine: effectiveEngine,
                reuse: false,
                editorialProvider: prepared?.planDisplay?.scriptProvider ?? null,
              },
              chapter: view,
              batch: false,
              purpose: 'generate',
              packLink: packLinkRef.current,
              preparePackLink,
            },
            choices: [['start', deferText(() => t('开始制作'))], [null, deferText(() => t('取消'))]],
          })
          if (!owns()) return { ok: false, reason: 'stale', stage: 'blocked' }
          if (planReply === 'open-laivox-settings') {
            setPanel?.('production')
            return { ok: false, reason: 'cancelled', stage: 'blocked', rolledBack: true }
          }
          if (planReply === 'refresh-plan') continue
          if (planReply !== 'start') {
            return { ok: false, reason: 'cancelled', stage: 'blocked', rolledBack: true }
          }
          if (costPlan?.proof) {
            const { proof, ...snapshot } = costPlan
            costConfirmation = { snapshot, proof }
          }
        }
      }

      try {
        const startPayload = toReplacementStartPayload(draftLike, prepared, {
          operationId: opId,
          clearAudioConfirmed,
          costConfirmation,
          candidateReviewConfirmation,
          roleDraftChoices,
          allowCancelPaused: confirmedAllowCancelPaused ? true : 'safe-synth',
          confirmedPausedJobIds,
          confirmedPausedJobs,
          candidateVersionId,
          forceOverwriteEdits,
          presetId,
        })
        const res = await post('jobs/action', startPayload)
        if (!owns()) {
          if (res?.jobId) {
            await handoffReplacementSuccess(chapterId, null, res, {
              targetBookId: cont?.bookId || view?.book || '',
              listen: false,
              isCurrentUI: false,
            })
          }
          return { ok: true, stage: 'synth-enqueued', jobId: res?.jobId ?? null, deferred: true, replacement: true }
        }
        await handoffReplacementSuccess(chapterId, cont ? clearContinuationUnknown(cont) : null, res, {
          targetBookId: cont?.bookId || view?.book || '',
          listen,
          isCurrentUI: isCurrentUI(),
          continuationId,
          attemptToken,
        })
        return { ...res, ok: true, stage: 'synth-enqueued', jobId: res?.jobId ?? res?.jobs?.[0]?.id ?? null, replacement: true }
      } catch (err) {
        if (!owns()) return { ok: false, reason: 'stale', stage: 'blocked' }
        if (err?.message === 'TASKS_BLOCK_SAVE' && !isAutoPath && attempt < 2 && err?.details) {
          let stopped
          try {
            stopped = await stopBlockingTasks(err.details)
          } catch (stopErr) {
            if (!owns()) return { ok: false, reason: 'stale', stage: 'blocked' }
            return { ok: false, reason: stopErr?.message || 'failed', stage: 'blocked', rolledBack: true, error: stopErr }
          }
          if (!owns()) return { ok: false, reason: 'stale', stage: 'blocked' }
          if (!stopped) return { ok: false, reason: 'cancelled', stage: 'blocked', rolledBack: true }
          if (stopped?.allowCancelPaused) {
            confirmedAllowCancelPaused = true
            confirmedPausedJobIds = Array.isArray(err.details?.pausedJobIds) ? err.details.pausedJobIds : null
            confirmedPausedJobs = Array.isArray(err.details?.pausedJobsSnapshot) ? err.details.pausedJobsSnapshot : null
          } else {
            confirmedAllowCancelPaused = false
            confirmedPausedJobIds = null
            confirmedPausedJobs = null
          }
          continue
        }
        if (isUnknownSubmitError(err)) {
          return { ok: false, reason: 'unknown', stage: 'unknown', operationId: opId, error: err }
        }
        return { ok: false, reason: err?.message || 'failed', stage: 'blocked', rolledBack: true, error: err }
      }
    }
    return { ok: false, reason: 'failed', stage: 'blocked', rolledBack: true }
  }

  async function continueAfterEditorialReady(
    chapterId,
    chapterView,
    { explicitAuto = null, castJobId = null, castKey = null, targetGen = null, fromContinuation = null, reuseAttempt = false } = {},
  ) {
    const view = chapterView ?? (active.current?.view?.id === chapterId ? active.current.view : null)
    if (!chapterId || !view) return { ok: false, reason: 'missing', stage: 'blocked' }
    const rawCont = fromContinuation ?? continuationsRef.current.get(chapterId) ?? null
    const recastEntry = pendingRecastRef.current.get(chapterId) ?? null
    const contId = rawCont?.id ?? null
    const gen = Number.isInteger(targetGen) ? targetGen : opGenRef.current.current(chapterId)
    const entryClearEpoch = chapterClearEpochRef.current.get(chapterId) ?? 0
    let workingCont = rawCont
    if (workingCont && !isTerminalContinuation(workingCont)) {
      const moved = workingCont.phase === 'awaiting_synth'
        ? { ...workingCont, editorialReady: true, ...(castJobId ? { castJobId } : {}) }
        : transitionContinuation(workingCont, 'awaiting_synth', { editorialReady: true, ...(castJobId ? { castJobId } : {}) })
      workingCont = reuseAttempt && moved.attemptToken ? moved : beginContinuationAttempt(moved)
      continuationsRef.current.set(chapterId, workingCont)
      bumpContinuationRev(n => n + 1)
    }
    const attemptToken = workingCont?.attemptToken ?? null
    const ownsAttempt = () => life.current
      && (chapterClearEpochRef.current.get(chapterId) ?? 0) === entryClearEpoch
      && (!contId || ownsContinuationAttempt(continuationsRef.current.get(chapterId), contId, attemptToken))
    const isCurrentUI = () => !isStaleOp({
      alive: life.current,
      currentChapterId: active.current?.view?.id ?? null,
      targetChapterId: chapterId,
      currentGen: opGenRef.current.current(chapterId),
      opGen: gen,
    })

    const bookId = workingCont?.bookId || view.book || ''
    const frozenEngine = workingCont?.engine || recastEntry?.engine || memory.options?.engine || optionsRef.current?.engine || options.engine
    const frozenEditorialProvider = workingCont?.editorialProvider ?? recastEntry?.editorialProvider ?? null
    const isReplaceAll = isReplacementAudioChoice(workingCont)
    const frozenRedoSalt = isReplaceAll
      ? null
      : ((workingCont && !(workingCont.mode === 'multi' && workingCont.scriptChoice === 'recast'))
          ? (workingCont.redoSalt ?? null)
          : null)
    const rawDrafts = workingCont
      ? (Array.isArray(workingCont.roleDraftChoices) ? workingCont.roleDraftChoices : [])
      : (Array.isArray(recastEntry?.roleDraftChoices) ? recastEntry.roleDraftChoices : loadCastDraftChoices(bookId, chapterId))
    const desiredAuto = workingCont
      ? wantsAutoListen(workingCont)
      : (explicitAuto !== null ? Boolean(explicitAuto) : (recastEntry ? Boolean(recastEntry.auto) : true))
    const oldJobId = workingCont?.oldJobId ?? view.playbackJob?.id ?? null
    const oldRev = workingCont?.oldRev ?? view.playbackJob?.rev ?? null

    const markRecoverableFailure = reason => {
      if (castKey) handledCastCompleteRef.current.delete(castKey)
      if (!ownsAttempt()) return
      if (workingCont) {
        continuationsRef.current.set(chapterId, transitionContinuation(clearContinuationUnknown(workingCont), 'failed', {
          editorialReady: true,
          lastError: reason || 'SERVICE_UNAVAILABLE',
        }))
        bumpContinuationRev(n => n + 1)
      }
    }

    try {
      const reviewReuse = (isReplaceAll || (frozenRedoSalt && workingCont?.audioChoice === 'all')) ? false : undefined
      let review = await loadCastReview(chapterId, {
        bookId,
        engine: frozenEngine,
        mode: 'multi',
        draftChoices: rawDrafts,
        ...(frozenRedoSalt ? { redoSalt: frozenRedoSalt } : {}),
        ...(reviewReuse === false ? { reuse: false } : {}),
        allowAnyMode: true,
      })
      if (!ownsAttempt()) return { ok: false, reason: 'stale', stage: 'blocked' }
      if (!review) {
        markRecoverableFailure('SERVICE_UNAVAILABLE')
        return { ok: false, reason: 'failed', stage: 'blocked' }
      }

      const { validChoices, droppedRoleIds } = filterValidRoleDraftChoices(rawDrafts, review.roles)
      if (droppedRoleIds.length > 0) {
        if (workingCont) {
          workingCont = { ...workingCont, roleDraftChoices: validChoices }
          continuationsRef.current.set(chapterId, workingCont)
          bumpContinuationRev(n => n + 1)
        } else {
          saveCastDraftChoices(bookId, chapterId, validChoices)
        }
        review = await loadCastReview(chapterId, {
          bookId,
          engine: frozenEngine,
          mode: 'multi',
          draftChoices: validChoices,
          ...(frozenRedoSalt ? { redoSalt: frozenRedoSalt } : {}),
          ...(reviewReuse === false ? { reuse: false } : {}),
          allowAnyMode: true,
        })
        if (!ownsAttempt()) return { ok: false, reason: 'stale', stage: 'blocked' }
        if (!review) {
          markRecoverableFailure('SERVICE_UNAVAILABLE')
          return { ok: false, reason: 'failed', stage: 'blocked' }
        }
        if (isCurrentUI()) {
          flashNotice(deferText(() => t('重编后部分预选角色已变更，请重新核对配音阵容')))
        }
      }

      const needsReview = Boolean(review?.required || review?.blocked || validChoices.length > 0 || droppedRoleIds.length > 0)
      if (needsReview) {
        if (workingCont) {
          continuationsRef.current.set(chapterId, transitionContinuation(workingCont, 'reviewing_cast', {
            editorialReady: true,
            roleDraftChoices: validChoices,
            castJobId: castJobId ?? workingCont.castJobId ?? null,
          }))
          bumpContinuationRev(n => n + 1)
        }
        setChapterCastReview(chapterId, {
          open: isCurrentUI(),
          chapterId,
          bookId,
          review,
          draftChoices: validChoices,
          droppedRoleIds,
          error: null,
        })
        return { ok: false, reason: 'review_required', stage: 'review-required', review }
      }

      const snapNow = player.getSnapshot()
      const otherChapPlaying = Boolean(snapNow.chapter && snapNow.chapter !== chapterId && ['playing', 'buffering'].includes(snapNow.phase))
      const latestView = active.current?.view?.id === chapterId ? active.current.view : view
      if (isReplaceAll) {
        const repRes = await submitReplacement(chapterId, {
          cont: workingCont,
          mode: 'multi',
          engine: review.engine,
          operationId: workingCont?.startOpId ?? null,
          listen: otherChapPlaying ? false : desiredAuto,
          confirmKind: 'redo',
          targetChapter: latestView,
          continuationId: contId,
          attemptToken,
          entryClearEpoch,
          gen,
        })
        if (repRes?.ok) return repRes
        if (!ownsAttempt()) return { ok: false, reason: 'stale', stage: 'blocked' }
        if (repRes?.stage === 'unknown' || repRes?.reason === 'unknown') {
          if (workingCont) {
            continuationsRef.current.set(chapterId, markContinuationUnknown(workingCont, {
              operationId: repRes.operationId ?? workingCont.startOpId,
              key: 'replace:' + chapterId,
              stage: 'synth',
              lastError: 'OPERATION_PENDING',
            }))
            bumpContinuationRev(n => n + 1)
          }
          return repRes
        }
        if (repRes?.reason === 'cancelled') {
          if (workingCont) {
            continuationsRef.current.set(chapterId, transitionContinuation(clearContinuationUnknown(workingCont), 'draft', { lastError: null }))
            bumpContinuationRev(n => n + 1)
          }
          return repRes
        }
        markRecoverableFailure(repRes?.reason ?? 'failed')
        return repRes
      }
      const synthRes = await generate('generate', false, '', {
        mode: 'multi',
        engine: review.engine,
        ...(frozenEditorialProvider ? { editorialProvider: frozenEditorialProvider } : {}),
        castReviewPolicy: 'reviewed',
        reviewSig: review.reviewSig,
        effectivePlanSig: review.effectivePlanSig,
        ...(frozenRedoSalt ? { redoSalt: frozenRedoSalt, reuse: false } : {}),
        ...(workingCont?.startOpId ? { operationId: workingCont.startOpId } : {}),
        listen: otherChapPlaying ? false : desiredAuto,
        ...(otherChapPlaying ? { switchPolicy: 'stay' } : {}),
        targetChapterId: chapterId,
        targetChapter: latestView,
        generation: gen,
      })
      if (!ownsAttempt()) return { ok: false, reason: 'stale', stage: 'blocked' }
      if (synthRes?.ok && synthRes.stage === 'synth-enqueued' && synthRes.jobId) {
        await handoffSynthesisSuccess(chapterId, workingCont, synthRes.jobId, {
          targetBookId: bookId,
          oldJobId,
          oldRev,
          listen: otherChapPlaying ? false : desiredAuto,
          isCurrentUI: isCurrentUI(),
          continuationId: contId,
          attemptToken,
          clearEpoch: entryClearEpoch,
        })
        return synthRes
      }
      if (synthRes?.stage === 'unknown' || synthRes?.reason === 'unknown') {
        if (workingCont) {
          continuationsRef.current.set(chapterId, markContinuationUnknown(workingCont, {
            operationId: synthRes.operationId ?? workingCont.startOpId,
            key: synthRes.pendingKey ?? ('start:' + chapterId),
            stage: 'synth',
            lastError: 'OPERATION_PENDING',
          }))
          bumpContinuationRev(n => n + 1)
        }
        return synthRes
      }
      if (synthRes?.reason === 'review_required') {
        if (workingCont) {
          continuationsRef.current.set(chapterId, transitionContinuation(workingCont, 'reviewing_cast', { editorialReady: true }))
          bumpContinuationRev(n => n + 1)
        }
        return synthRes
      }
      markRecoverableFailure(synthRes?.reason ?? 'failed')
      return synthRes
    } catch (error) {
      markRecoverableFailure(error?.message || 'SERVICE_UNAVAILABLE')
      return { ok: false, reason: 'failed', stage: 'blocked', error }
    }
  }
  function resolveValidCandidatePreAuth(priorEntry, view, versionId) {
    const pa = priorEntry?.preAuth
    if (!pa || pa.consumed === true || !view?.id || pa.chapterId !== view.id) return null
    if (pa.castOpId && view.editorialCandidateSummary?.jobId && pa.castOpId !== view.editorialCandidateSummary.jobId) return null
    if (Number.isSafeInteger(priorEntry?.baseRev) && view.rev !== priorEntry.baseRev) return null
    if (hasManualScriptEdits(view.editorial)) return null
    if (pa.candidateVersionId && versionId && pa.candidateVersionId !== versionId) return null
    return { ...pa, ...(versionId ? { candidateVersionId: versionId } : {}) }
  }
  function invalidateCandidatePreAuth(chapterId) {
    const cur = pendingRecastRef.current.get(chapterId)
    if (cur?.preAuth && cur.preAuth.consumed !== true) {
      pendingRecastRef.current.set(chapterId, { ...cur, preAuth: { ...cur.preAuth, consumed: true } })
    }
  }
  async function adoptCandidateAndUpdate(versionId, extra = {}) {
    const view = active.current?.view ?? chapter
    if (!view?.id) return null
    const targetId = view.id
    const resolvedVersionId = versionId || view.editorialCandidateSummary?.versionId || null
    if (!resolvedVersionId) return null
    const adoptLockKey = 'adopt:' + targetId
    if (adoptInFlightRef.current.has(adoptLockKey) || autoAdoptInFlightRef.current.has(adoptLockKey)) {
      return { ok: false, reason: 'busy', stage: 'blocked' }
    }
    adoptInFlightRef.current.add(adoptLockKey)
    const adoptOpKey = `${targetId}:${resolvedVersionId}`
    const pendingAdopt = pendingAdoptOpRef.current.get(adoptOpKey) ?? null
    const priorEntry = pendingRecastRef.current.get(targetId)
    const priorCont = continuationsRef.current.get(targetId)
    const activeCont = priorCont && !isTerminalContinuation(priorCont) ? priorCont : null
    const candSummary = view?.editorialCandidateSummary?.versionId === resolvedVersionId
      ? view.editorialCandidateSummary
      : {
          versionId: resolvedVersionId,
          jobId: view?.editorialCandidateSummary?.jobId ?? null,
          engine: view?.editorialCandidateSummary?.engine ?? null,
        }
    const { matchedCont, matchedPrior, effectiveEngine, rawDrafts } = resolveCandidateAdoptContext({
      activeCont,
      priorEntry,
      summary: candSummary,
      view,
      fallbackEngine: optionsRef.current?.engine || options.engine || 'edge',
      explicitEngine: typeof extra.engine === 'string' && extra.engine.trim() ? extra.engine.trim() : null,
      loadDrafts: opts => loadCastDraftChoices(view.book, targetId, opts),
    })
    const desiredAuto = matchedCont ? wantsAutoListen(matchedCont) : (matchedPrior ? Boolean(matchedPrior.auto) : true)
    const snapNow = player.getSnapshot()
    const otherChapPlaying = Boolean(snapNow.chapter && snapNow.chapter !== targetId && ['playing', 'buffering'].includes(snapNow.phase))
    const effectiveAuto = desiredAuto && !otherChapPlaying
    const gen = opGenRef.current.next(targetId)
    const entryClearEpoch = chapterClearEpochRef.current.get(targetId) ?? 0
    const operationId = pendingAdopt?.operationId || matchedCont?.startOpId || crypto.randomUUID()

    try {
      if (pendingAdopt?.unknown && pendingAdopt.operationId) {
        const raw = await get('operations/result', { id: pendingAdopt.operationId }).catch(() => null)
        const receipt = raw?.receipt ?? raw
        const recJobId = receipt?.jobId ?? (Array.isArray(receipt) ? receipt[0] : (receipt?.jobs?.[0]?.id ?? null))
        if (recJobId) {
          pendingAdoptOpRef.current.delete(adoptOpKey)
          await handoffReplacementSuccess(targetId, matchedCont ? clearContinuationUnknown(matchedCont) : null, { ...(typeof receipt === 'object' ? receipt : {}), jobId: recJobId, replay: true }, {
            targetBookId: matchedCont?.bookId || view.book || '',
            listen: false,
            isCurrentUI: life.current && active.current?.view?.id === targetId,
          })
          return { ok: true, stage: 'synth-enqueued', jobId: recJobId, recovered: true, replacement: true }
        }
      }

      let review
      try {
        review = await loadCastReview(targetId, {
          bookId: view.book,
          engine: effectiveEngine,
          mode: 'multi',
          candidateVersionId: resolvedVersionId,
          operationId,
          draftChoices: rawDrafts,
          generation: gen,
          ...(typeof extra.engine === 'string' && extra.engine.trim() ? { bindEngineToCandidate: true } : {}),
          allowAnyMode: true,
        })
      } catch (err) {
        if (err?.message === 'CANDIDATE_BASE_MODIFIED') {
          return { ok: false, baseModified: true, reason: 'CANDIDATE_BASE_MODIFIED', rolledBack: true, error: err }
        }
        return { ok: false, reason: err?.message || 'failed', stage: 'blocked', rolledBack: true, error: err }
      }
      if (!life.current || active.current?.view?.id !== targetId || opGenRef.current.current(targetId) !== gen) {
        return { ok: false, reason: 'stale', stage: 'blocked', deferred: true, chapterId: targetId }
      }

      const normalizedDrafts = Array.isArray(review?.draftChoices) ? review.draftChoices : rawDrafts
      const droppedIds = Array.isArray(review?.droppedRoleIds) ? review.droppedRoleIds : []
      const droppedDetails = Array.isArray(review?.droppedDetails) ? review.droppedDetails : []
      const needsReview = Boolean(
        review?.requiresReview
        || review?.required
        || review?.blocked
        || normalizedDrafts.length > 0
        || droppedIds.length > 0,
      )
      if (needsReview) {
        const unboundDraftCont = Boolean(
          !matchedCont
          && activeCont
          && activeCont.phase === 'draft'
          && !activeCont.candidateVersionId
          && !activeCont.castJobId
          && !activeCont.submitAttempted,
        )
        const targetContForReview = matchedCont ?? (unboundDraftCont ? activeCont : null)
        if (targetContForReview) {
          const reviewPatch = {
            editorialReady: true,
            engine: review?.engine || effectiveEngine,
            roleDraftChoices: normalizedDrafts,
            candidateVersionId: resolvedVersionId,
            startOpId: review?.operationId || operationId,
          }
          const updatedCont = targetContForReview.phase === 'reviewing_cast'
            ? { ...targetContForReview, ...reviewPatch }
            : transitionContinuation(targetContForReview, 'reviewing_cast', reviewPatch)
          continuationsRef.current.set(targetId, updatedCont)
          bumpContinuationRev(n => n + 1)
        }
        setChapterCastReview(targetId, {
          open: true,
          chapterId: targetId,
          bookId: view.book,
          review,
          draftChoices: normalizedDrafts,
          droppedRoleIds: droppedIds,
          droppedDetails,
          candidateVersionId: resolvedVersionId,
          ownerCandidateVersionId: resolvedVersionId,
          engine: review?.engine || effectiveEngine,
          operationId: review?.operationId || operationId,
          replacementAdopt: true,
          error: null,
        })
        return { ok: false, reason: 'review_required', stage: 'review-required', review }
      }

      const validPreAuth = resolveValidCandidatePreAuth(matchedPrior, view, resolvedVersionId)
      const repRes = await submitReplacement(targetId, {
        cont: matchedCont,
        mode: 'multi',
        engine: review?.engine || effectiveEngine,
        operationId: review?.operationId || operationId,
        candidateVersionId: resolvedVersionId,
        roleDraftChoices: [],
        candidateReviewConfirmation: review?.candidateReviewProof ?? null,
        listen: effectiveAuto,
        confirmKind: 'adopt',
        preAuthorizedOldAudio: validPreAuth,
        wasUnknown: Boolean(pendingAdopt?.unknown),
        targetChapterId: targetId,
        targetChapter: view,
        entryClearEpoch,
        gen,
      })
      if (repRes?.reason === 'cancelled') invalidateCandidatePreAuth(targetId)
      if (repRes?.stage === 'unknown' || repRes?.reason === 'unknown') {
        pendingAdoptOpRef.current.set(adoptOpKey, { operationId: repRes.operationId ?? (review?.operationId || operationId), unknown: true })
        flashNotice(deferText(() => t('正在核对提交结果')))
      } else {
        pendingAdoptOpRef.current.delete(adoptOpKey)
      }
      const staleAfterAdopt = !repRes?.ok
        ? isStaleOp({
            alive: life.current,
            currentChapterId: active.current?.view?.id ?? null,
            targetChapterId: targetId,
            currentGen: opGenRef.current.current(targetId),
            opGen: gen,
          })
        : Boolean(repRes?.deferred || !life.current || active.current?.view?.id !== targetId)
      if (repRes?.reason === 'CANDIDATE_BASE_MODIFIED') {
        return { ok: false, baseModified: true, reason: 'CANDIDATE_BASE_MODIFIED', rolledBack: true }
      }
      if (staleAfterAdopt) {
        if (repRes?.ok) pendingRecastRef.current.delete(targetId)
        return { ...(repRes ?? { ok: false, reason: 'stale' }), deferred: true, chapterId: targetId }
      }
      if (repRes?.ok) {
        clearCandidateDraftChoices(view.book, targetId, resolvedVersionId)
        pendingRecastRef.current.delete(targetId)
        return { ...repRes, ok: true }
      }
      return repRes
    } finally {
      adoptInFlightRef.current.delete(adoptLockKey)
    }
  }
  async function confirmCandidateAdoptReview(chapterId, review, draftChoices = [], costConfirmation = null) {
    const view = active.current?.view
    if (!chapterId || !view || view.id !== chapterId || !review?.candidateVersionId) {
      return { ok: false, reason: 'stale', stage: 'blocked' }
    }
    const adoptLockKey = 'adopt:' + chapterId
    if (adoptInFlightRef.current.has(adoptLockKey) || autoAdoptInFlightRef.current.has(adoptLockKey)) {
      return { ok: false, reason: 'busy', stage: 'blocked' }
    }
    adoptInFlightRef.current.add(adoptLockKey)
    const adoptOpKey = `${chapterId}:${review.candidateVersionId}`
    const pendingAdopt = pendingAdoptOpRef.current.get(adoptOpKey) ?? null
    const priorCont = continuationsRef.current.get(chapterId)
    const activeCont = priorCont && !isTerminalContinuation(priorCont) ? priorCont : null
    const priorEntry = pendingRecastRef.current.get(chapterId)
    const desiredAuto = activeCont ? wantsAutoListen(activeCont) : (priorEntry ? Boolean(priorEntry.auto) : true)
    const snapNow = player.getSnapshot()
    const otherChapPlaying = Boolean(snapNow.chapter && snapNow.chapter !== chapterId && ['playing', 'buffering'].includes(snapNow.phase))
    const effectiveAuto = desiredAuto && !otherChapPlaying
    const opId = pendingAdopt?.operationId || review.operationId || activeCont?.startOpId || crypto.randomUUID()
    const gen = opGenRef.current.current(chapterId)
    const entryClearEpoch = chapterClearEpochRef.current.get(chapterId) ?? 0
    try {
      const validPreAuth = resolveValidCandidatePreAuth(priorEntry, view, review.candidateVersionId)
      const repRes = await submitReplacement(chapterId, {
        cont: activeCont,
        mode: 'multi',
        engine: review.engine,
        operationId: opId,
        candidateVersionId: review.candidateVersionId,
        roleDraftChoices: Array.isArray(draftChoices) ? draftChoices : [],
        candidateReviewConfirmation: review.candidateReviewProof ?? null,
        providedCostConfirmation: costConfirmation,
        listen: effectiveAuto,
        confirmKind: 'adopt',
        preAuthorizedOldAudio: validPreAuth,
        wasUnknown: Boolean(pendingAdopt?.unknown),
        targetChapter: view,
        continuationId: activeCont?.id ?? null,
        attemptToken: activeCont?.attemptToken ?? null,
        entryClearEpoch,
        gen,
      })
      if (repRes?.reason === 'cancelled') invalidateCandidatePreAuth(chapterId)
      if (repRes?.stage === 'unknown' || repRes?.reason === 'unknown') {
        pendingAdoptOpRef.current.set(adoptOpKey, { operationId: repRes.operationId ?? opId, unknown: true })
      } else {
        pendingAdoptOpRef.current.delete(adoptOpKey)
      }
      if (repRes?.ok) {
        clearCandidateDraftChoices(view.book, chapterId, review.candidateVersionId)
        pendingRecastRef.current.delete(chapterId)
        setChapterCastReview(chapterId, null)
        return repRes
      }
      if (['PLAN_SIGNATURE_MISMATCH', 'CAST_REVIEW_STALE', 'CAST_VOICE_UNAVAILABLE', 'MODEL_PLAN_STALE', 'CONFIRMATION_REQUIRED'].includes(repRes?.reason)) {
        const err = repRes.error instanceof Error ? repRes.error : new Error(repRes.reason)
        throw err
      }
      return repRes
    } finally {
      adoptInFlightRef.current.delete(adoptLockKey)
    }
  }
  const getContinuation = useCallback(chapterId => {
    if (!chapterId) return null
    return continuationsRef.current.get(chapterId) ?? null
  }, [])
  const beginContinuation = useCallback(targetChapter => {
    const chap = targetChapter ?? active.current?.view ?? chapter
    if (!chap?.id) return null
    const existing = continuationsRef.current.get(chap.id)
    if (existing && !isTerminalContinuation(existing)) return existing
    const created = createContinuation({ chapter: chap, options })
    continuationsRef.current.set(chap.id, created)
    bumpContinuationRev(n => n + 1)
    return created
  }, [chapter, options])
  const updateContinuation = useCallback((chapterId, updater) => {
    if (!chapterId || typeof updater !== 'function') return null
    const prev = continuationsRef.current.get(chapterId)
    if (!prev) return null
    const next = updater(prev)
    if (!next || next === prev) return prev
    continuationsRef.current.set(chapterId, next)
    bumpContinuationRev(n => n + 1)
    return next
  }, [])
  const discardContinuation = useCallback(chapterId => {
    if (!chapterId) return
    const prev = continuationsRef.current.get(chapterId)
    opGenRef.current.next(chapterId)
    const ownerCandId = prev?.candidateVersionId ?? null
    const existingPending = pendingRecastRef.current.get(chapterId)
    if (existingPending) {
      const matchesOwned = Boolean(
        (prev?.id && existingPending.continuationId && existingPending.continuationId === prev.id)
        || (ownerCandId && existingPending.candidateVersionId === ownerCandId)
        || (prev?.castJobId && existingPending.castOpId === prev.castJobId),
      )
      if (matchesOwned) pendingRecastRef.current.delete(chapterId)
    }
    if (continuationsRef.current.delete(chapterId)) bumpContinuationRev(n => n + 1)
    setChapterCastReview(chapterId, cur => {
      if (!cur) return null
      const curOwner = cur.ownerCandidateVersionId ?? cur.candidateVersionId ?? cur.review?.candidateVersionId ?? null
      if (!ownerCandId) return curOwner === null ? null : cur
      return curOwner === ownerCandId ? null : cur
    })
    if (prev?.readingDone || prev?.castCommitted) {
      flashNotice(deferText(() => t('音色修改已保存，本次合成已取消。')))
    }
  }, [setChapterCastReview])
  async function persistContinuationOptions(c, targetBookId, { isCurrentUI = true } = {}) {
    if (isCurrentUI && active.current?.view?.book === targetBookId && c.mode !== options.mode) {
      await chooseOptions({ mode: c.mode })
    }
    const liveBookEngine = active.current?.view?.book === targetBookId
      ? (active.current?.view?.bookDefaultEngine ?? options.engine)
      : null
    if (targetBookId && c.engine && c.engine !== liveBookEngine) {
      await persistBookEngine(targetBookId, c.engine)
    }
  }
  async function submitContinuation(chapterId) {
    const target = active.current?.view
    if (!chapterId || !target || target.id !== chapterId) return { ok: false, reason: 'stale', stage: 'blocked' }
    const existing = continuationsRef.current.get(chapterId)
    if (!existing) return { ok: false, reason: 'missing', stage: 'blocked' }
    const contId = existing.id
    const gen = opGenRef.current.current(chapterId)
    const entryClearEpoch = chapterClearEpochRef.current.get(chapterId) ?? 0
    const wasUnknown = existing.phase === 'unknown'
    const isReplaceAll = isReplacementAudioChoice(existing)
    let cur = beginContinuationAttempt(
      isReplaceAll
        ? transitionContinuation(existing, 'submitting', { submitAttempted: true, lastError: null, blockedReason: null, redoSalt: null })
        : normalizeContinuationForChapter(
            transitionContinuation(existing, 'submitting', { submitAttempted: true, lastError: null, blockedReason: null }),
            target,
          ),
    )
    const attemptToken = cur.attemptToken
    const ownsAttempt = () => life.current
      && (chapterClearEpochRef.current.get(chapterId) ?? 0) === entryClearEpoch
      && ownsContinuationAttempt(continuationsRef.current.get(chapterId), contId, attemptToken)
    const isCurrentUI = () => !isStaleOp({
      alive: life.current,
      currentChapterId: active.current?.view?.id ?? null,
      targetChapterId: chapterId,
      currentGen: opGenRef.current.current(chapterId),
      opGen: gen,
    })
    continuationsRef.current.set(chapterId, cur)
    bumpContinuationRev(n => n + 1)
    const prevPolicy = listenPolicyRef.current.get(chapterId) ?? null
    const bgPinJob = cur.listenChoice === 'background' ? (cur.oldJobId ?? target.playbackJob?.id ?? null) : null
    if (bgPinJob) setListenPolicy(chapterId, { mode: 'background', pinnedJobId: bgPinJob })
    const rollbackBgPolicy = () => {
      if (bgPinJob) setListenPolicy(chapterId, prevPolicy)
    }
    try {
      const autoListen = wantsAutoListen(cur)
      const recast = cur.scriptChoice === 'recast'
      const recastBase = wasUnknown && cur.pendingStage === 'cast' && cur.recastBase
        ? cur.recastBase
        : { rev: target.rev, ignoreVersionId: target.editorialCandidateSummary?.versionId ?? null,
            autoAdopt: false }
      const acceptCast = async (castJobId, candidateMode) => {
        await persistContinuationOptions(cur, cur.bookId || target.book, { isCurrentUI: isCurrentUI() }).catch(() => {})
        if (!ownsAttempt()) return false
        if (autoListen) setListenPolicy(chapterId, null)
        // RedoSheet 态 C 仅生成候选供用户手动核对采用，绝不自动采用清旧音频
        const autoAdopt = false
        const ignoreVersionId = candidateMode ? recastBase.ignoreVersionId : null
        continuationsRef.current.set(chapterId, transitionContinuation(clearContinuationUnknown(cur), 'awaiting_candidate', {
          castJobId, candidateMode, ignoreVersionId, autoAdopt,
        }))
        if (candidateMode) {
          pendingRecastRef.current.set(chapterId, {
            continuationId: contId, attemptToken, autoAdopt, auto: autoListen, castOpId: castJobId,
            ignoreVersionId, baseRev: recastBase.rev, engine: cur.engine, editorialProvider: cur.editorialProvider,
            roleDraftChoices: cur.roleDraftChoices, book: target.book,
          })
        }
        bumpContinuationRev(n => n + 1)
        if (candidateMode && isCurrentUI()) maybeFlushPendingChapterWork(active.current.view)
        return true
      }
      // 未知提交恢复：先按原 operationId 向宿主核实回执，已受理则零重复请求直接收口
      if (wasUnknown && cur.pendingOpId) {
        const raw = await get('operations/result', { id: cur.pendingOpId }).catch(() => null)
        if (!ownsAttempt()) return { ok: false, reason: 'stale', stage: 'blocked' }
        const receipt = raw?.receipt ?? raw
        if (receipt) {
          if (cur.pendingOpKey) memory.operations.delete(cur.pendingOpKey)
          const first = Array.isArray(receipt) ? receipt[0] : (Array.isArray(receipt?.jobs) ? receipt.jobs[0] : receipt)
          const recoveredJobId = typeof first === 'string' ? first : (first?.id ?? receipt?.jobId ?? null)
          if (recoveredJobId) {
            if (cur.pendingStage === 'cast') {
              if (!await acceptCast(recoveredJobId, recast)) return { ok: false, reason: 'stale', stage: 'blocked' }
              return { ok: true, stage: 'cast-enqueued', jobId: recoveredJobId, recovered: true }
            }
            if (isReplaceAll) {
              await handoffReplacementSuccess(chapterId, clearContinuationUnknown(cur), { ...(typeof receipt === 'object' ? receipt : {}), jobId: recoveredJobId, replay: true }, {
                targetBookId: cur.bookId || target.book,
                listen: false,
                isCurrentUI: isCurrentUI(),
                continuationId: contId,
                attemptToken,
              })
              return { ok: true, stage: 'synth-enqueued', jobId: recoveredJobId, recovered: true, replacement: true }
            }
            await handoffSynthesisSuccess(chapterId, clearContinuationUnknown(cur), recoveredJobId, {
              targetBookId: cur.bookId || target.book,
              oldJobId: cur.oldJobId,
              oldRev: cur.oldRev,
              isCurrentUI: isCurrentUI(),
              continuationId: contId,
              attemptToken,
              clearEpoch: entryClearEpoch,
            })
            return { ok: true, stage: 'synth-enqueued', jobId: recoveredJobId, recovered: true }
          }
        }
      }

      if (cur.mode === 'reading') {
        let effectiveTarget = target
        if (cur.readingDraftChoice && !cur.readingDone) {
          const rc = cur.readingDraftChoice
          const saveRes = rc.clearOverride
            ? await saveRoleVoice('narrator', cur.engine, '', { override: null, targetKind: 'reading', operationId: cur.readingOpId })
            : await saveRoleVoice('narrator', rc.engine, rc.voiceId, { override: { engine: rc.engine, voiceId: rc.voiceId }, targetKind: 'reading', operationId: cur.readingOpId })
          if (!ownsAttempt()) return { ok: false, reason: 'stale', stage: 'blocked' }
          const reallySaved = Boolean(
            saveRes
            && saveRes.staged !== true
            && (saveRes.readingVoices !== undefined || saveRes.rolesRev !== undefined || saveRes.ok === true),
          )
          if (!reallySaved) {
            rollbackBgPolicy()
            const reason = saveRes?.staged ? 'voice_staged' : 'voice_save_failed'
            continuationsRef.current.set(chapterId, transitionContinuation(cur, 'blocked', { blockedReason: reason, lastError: reason }))
            bumpContinuationRev(n => n + 1)
            if (isCurrentUI()) {
              flashNotice(deferText(() => (saveRes?.staged
                ? t('音色正在等待应用，本次未开始合成')
                : t('朗读音色未能保存，本次未开始合成'))))
            }
            return { ok: false, reason, stage: 'blocked', staged: Boolean(saveRes?.staged) }
          }
          cur = markReadingCommitted(cur, rc)
          continuationsRef.current.set(chapterId, cur)
          bumpContinuationRev(n => n + 1)
          const freshChap = await get('chapter', { id: chapterId }).catch(() => null)
          if (!ownsAttempt()) return { ok: false, reason: 'stale', stage: 'blocked' }
          if (freshChap?.id === chapterId) {
            effectiveTarget = freshChap
            if (active.current?.view?.id === chapterId) {
              active.current.view = freshChap
              active.current.signature = signatureOf(freshChap)
              setChapter(freshChap)
            }
          }
        }
        if (isReplaceAll) {
          const repRes = await submitReplacement(chapterId, {
            cont: cur,
            mode: 'reading',
            engine: cur.engine,
            operationId: cur.startOpId,
            listen: autoListen,
            confirmKind: 'redo',
            wasUnknown,
            targetChapter: effectiveTarget,
            continuationId: contId,
            attemptToken,
            entryClearEpoch,
            gen,
          })
          if (repRes?.ok) return repRes
          if (!ownsAttempt()) return { ok: false, reason: 'stale', stage: 'blocked' }
          rollbackBgPolicy()
          if (repRes?.stage === 'unknown' || repRes?.reason === 'unknown') {
            continuationsRef.current.set(chapterId, markContinuationUnknown(cur, {
              operationId: repRes.operationId ?? cur.startOpId,
              key: 'replace:' + chapterId,
              stage: 'synth',
              lastError: 'OPERATION_PENDING',
            }))
            bumpContinuationRev(n => n + 1)
            return repRes
          }
          if (repRes?.reason === 'cancelled') {
            continuationsRef.current.set(chapterId, transitionContinuation(clearContinuationUnknown(cur), 'draft', { lastError: null }))
            bumpContinuationRev(n => n + 1)
            return repRes
          }
          continuationsRef.current.set(chapterId, transitionContinuation(clearContinuationUnknown(cur), 'failed', { lastError: repRes?.reason ?? 'failed' }))
          bumpContinuationRev(n => n + 1)
          return repRes
        }
        const res = await generate('generate', false, '', {
          mode: 'reading',
          engine: cur.engine,
          listen: autoListen,
          operationId: cur.startOpId,
          ...(cur.redoSalt ? { redoSalt: cur.redoSalt, reuse: false } : {}),
          targetChapterId: chapterId,
          targetChapter: effectiveTarget,
          generation: gen,
        })
        if (!ownsAttempt()) return { ok: false, reason: 'stale', stage: 'blocked' }
        if (res?.ok && res.stage === 'synth-enqueued' && res.jobId) {
          await handoffSynthesisSuccess(chapterId, clearContinuationUnknown(cur), res.jobId, {
            targetBookId: cur.bookId || effectiveTarget.book,
            oldJobId: cur.oldJobId,
            oldRev: cur.oldRev,
            isCurrentUI: isCurrentUI(),
            continuationId: contId,
            attemptToken,
            clearEpoch: entryClearEpoch,
          })
          return res
        }
        rollbackBgPolicy()
        if (res?.stage === 'unknown' || res?.reason === 'unknown') {
          continuationsRef.current.set(chapterId, markContinuationUnknown(cur, {
            operationId: res.operationId ?? cur.startOpId,
            key: res.pendingKey ?? ('start:' + chapterId),
            stage: 'synth',
            lastError: 'OPERATION_PENDING',
          }))
          bumpContinuationRev(n => n + 1)
          return res
        }
        continuationsRef.current.set(chapterId, transitionContinuation(clearContinuationUnknown(cur), 'failed', { lastError: res?.reason ?? 'failed' }))
        bumpContinuationRev(n => n + 1)
        return res
      }
      if (cur.scriptChoice === 'recast' && !cur.editorialReady) {
        const res = await recastChapter({
          auto: autoListen,
          engine: cur.engine,
          editorialProvider: cur.editorialProvider,
          roleDraftChoices: cur.roleDraftChoices,
          targetChapterId: chapterId,
          targetChapter: target,
          generation: gen,
          operationId: cur.castOpId,
          continuationId: cur.id,
        })
        if (!ownsAttempt()) return { ok: false, reason: 'stale', stage: 'blocked' }
        if (res?.stage === 'unknown' || res?.reason === 'unknown') {
          rollbackBgPolicy()
          continuationsRef.current.set(chapterId, markContinuationUnknown({ ...cur, recastBase }, {
            operationId: res.operationId ?? cur.castOpId,
            key: res.pendingKey ?? ('start:' + chapterId),
            stage: 'cast',
            lastError: 'OPERATION_PENDING',
          }))
          bumpContinuationRev(n => n + 1)
          return res
        }
        if (!res?.ok || res.stage !== 'cast-enqueued' || !res.jobId) {
          rollbackBgPolicy()
          continuationsRef.current.set(chapterId, transitionContinuation(clearContinuationUnknown(cur), 'failed', { lastError: res?.reason ?? 'failed' }))
          bumpContinuationRev(n => n + 1)
          return res
        }
        if (!await acceptCast(res.jobId, true)) return { ok: false, reason: 'stale', stage: 'blocked' }
        return res
      }
      const hasScript = target.editorial?.version === 3
        && Array.isArray(target.editorial?.lines)
        && target.editorial.lines.length > 0
        && target.editorial.cast === true
      if (!hasScript && !cur.editorialReady) {
        const res = await generate('cast', false, '', {
          mode: 'multi',
          engine: cur.engine,
          ...(cur.editorialProvider ? { editorialProvider: cur.editorialProvider } : {}),
          candidateMode: false,
          operationId: cur.castOpId,
          targetChapterId: chapterId,
          targetChapter: target,
          generation: gen,
        })
        if (!ownsAttempt()) return { ok: false, reason: 'stale', stage: 'blocked' }
        if (res?.stage === 'unknown' || res?.reason === 'unknown') {
          rollbackBgPolicy()
          continuationsRef.current.set(chapterId, markContinuationUnknown(cur, {
            operationId: res.operationId ?? cur.castOpId,
            key: res.pendingKey ?? ('start:' + chapterId),
            stage: 'cast',
            lastError: 'OPERATION_PENDING',
          }))
          bumpContinuationRev(n => n + 1)
          return res
        }
        if (!res?.ok || res.stage !== 'cast-enqueued' || !res.jobId) {
          rollbackBgPolicy()
          continuationsRef.current.set(chapterId, transitionContinuation(clearContinuationUnknown(cur), 'failed', { lastError: res?.reason ?? 'failed' }))
          bumpContinuationRev(n => n + 1)
          return res
        }
        if (!await acceptCast(res.jobId, false)) return { ok: false, reason: 'stale', stage: 'blocked' }
        return res
      }
      const res = await continueAfterEditorialReady(chapterId, target, {
        targetGen: gen,
        fromContinuation: cur,
        reuseAttempt: true,
      })
      if (!ownsAttempt()) return { ok: false, reason: 'stale', stage: 'blocked' }
      if (res?.ok === false && res?.reason !== 'review_required') {
        rollbackBgPolicy()
      }
      return res
    } catch (error) {
      if (ownsAttempt()) {
        rollbackBgPolicy()
        const isUnk = isUnknownSubmitError(error)
        continuationsRef.current.set(chapterId, isUnk
          ? markContinuationUnknown(cur, {
              operationId: cur.mode === 'multi' && !cur.editorialReady ? cur.castOpId : cur.startOpId,
              key: 'start:' + chapterId,
              stage: cur.mode === 'multi' && !cur.editorialReady ? 'cast' : 'synth',
              lastError: error?.message || 'SERVICE_UNAVAILABLE',
            })
          : transitionContinuation(clearContinuationUnknown(cur), 'failed', { lastError: error?.message || 'SERVICE_UNAVAILABLE' }))
        bumpContinuationRev(n => n + 1)
      }
      if (isCurrentUI()) throw error
      return { ok: false, reason: isUnknownSubmitError(error) ? 'unknown' : 'failed', stage: 'blocked', deferred: true }
    }
  }
  async function confirmContinuationReview(chapterId, review, costConfirmation = null) {
    const target = active.current?.view
    if (!chapterId || !target || target.id !== chapterId) return { ok: false, reason: 'stale', stage: 'blocked' }
    const existing = continuationsRef.current.get(chapterId)
    if (!existing) return { ok: false, reason: 'missing', stage: 'blocked' }
    const contId = existing.id
    const gen = opGenRef.current.current(chapterId)
    const entryClearEpoch = chapterClearEpochRef.current.get(chapterId) ?? 0
    const wasUnknown = existing.phase === 'unknown'
    const isReplaceAll = isReplacementAudioChoice(existing)
    const cur = beginContinuationAttempt(
      isReplaceAll
        ? transitionContinuation(existing, 'submitting', { submitAttempted: true, lastError: null, blockedReason: null, redoSalt: null })
        : normalizeContinuationForChapter(
            transitionContinuation(existing, 'submitting', { submitAttempted: true, lastError: null, blockedReason: null }),
            target,
          ),
    )
    const attemptToken = cur.attemptToken
    const ownsAttempt = () => life.current
      && (chapterClearEpochRef.current.get(chapterId) ?? 0) === entryClearEpoch
      && ownsContinuationAttempt(continuationsRef.current.get(chapterId), contId, attemptToken)
    const isCurrentUI = () => !isStaleOp({
      alive: life.current,
      currentChapterId: active.current?.view?.id ?? null,
      targetChapterId: chapterId,
      currentGen: opGenRef.current.current(chapterId),
      opGen: gen,
    })
    continuationsRef.current.set(chapterId, cur)
    bumpContinuationRev(n => n + 1)
    const prevPolicy = listenPolicyRef.current.get(chapterId) ?? null
    const bgPinJob = cur.listenChoice === 'background' ? (cur.oldJobId ?? target.playbackJob?.id ?? null) : null
    if (bgPinJob) setListenPolicy(chapterId, { mode: 'background', pinnedJobId: bgPinJob })
    let latestCur = cur
    try {
      if (wasUnknown && cur.startOpId) {
        const raw = await get('operations/result', { id: cur.startOpId }).catch(() => null)
        if (!ownsAttempt()) return { ok: false, reason: 'stale', stage: 'blocked' }
        const receipt = raw?.receipt ?? raw
        const firstRec = Array.isArray(receipt) ? receipt[0] : (Array.isArray(receipt?.jobs) ? receipt.jobs[0] : receipt)
        const recJobId = typeof firstRec === 'string' ? firstRec : (firstRec?.id ?? receipt?.jobId ?? null)
        if (recJobId) {
          if (isReplaceAll) {
            await handoffReplacementSuccess(chapterId, clearContinuationUnknown(cur), { ...(typeof receipt === 'object' ? receipt : {}), jobId: recJobId, replay: true }, {
              targetBookId: cur.bookId || target.book,
              listen: false,
              isCurrentUI: isCurrentUI(),
              continuationId: contId,
              attemptToken,
            })
            return { ok: true, stage: 'synth-enqueued', jobId: recJobId, recovered: true, replacement: true }
          }
          await handoffSynthesisSuccess(chapterId, clearContinuationUnknown(cur), recJobId, {
            targetBookId: cur.bookId || target.book,
            oldJobId: cur.oldJobId,
            oldRev: cur.oldRev,
            isCurrentUI: isCurrentUI(),
            continuationId: contId,
            attemptToken,
            clearEpoch: entryClearEpoch,
          })
          return { ok: true, stage: 'synth-enqueued', jobId: recJobId, recovered: true }
        }
      }
      if (review?.candidateVersionId) {
        const latestViewForCand = active.current?.view?.id === chapterId ? active.current.view : target
        const validPreAuth = resolveValidCandidatePreAuth(pendingRecastRef.current.get(chapterId), latestViewForCand, review.candidateVersionId)
        const repRes = await submitReplacement(chapterId, {
          cont: latestCur,
          mode: 'multi',
          engine: review.engine,
          operationId: review.operationId || latestCur.startOpId,
          candidateVersionId: review.candidateVersionId,
          roleDraftChoices: Array.isArray(latestCur.roleDraftChoices) ? latestCur.roleDraftChoices : [],
          candidateReviewConfirmation: review.candidateReviewProof ?? null,
          providedCostConfirmation: costConfirmation,
          listen: wantsAutoListen(latestCur),
          confirmKind: 'adopt',
          preAuthorizedOldAudio: validPreAuth,
          wasUnknown,
          targetChapter: latestViewForCand,
          continuationId: contId,
          attemptToken,
          entryClearEpoch,
          gen,
        })
        if (repRes?.reason === 'cancelled') invalidateCandidatePreAuth(chapterId)
        if (repRes?.ok) {
          clearCandidateDraftChoices(latestCur.bookId || target.book, chapterId, review.candidateVersionId)
          return repRes
        }
        if (!ownsAttempt()) return { ok: false, reason: 'stale', stage: 'blocked' }
        if (['CAST_REVIEW_STALE', 'PLAN_SIGNATURE_MISMATCH', 'CAST_VOICE_UNAVAILABLE', 'MODEL_PLAN_STALE', 'CONFIRMATION_REQUIRED'].includes(repRes?.reason)) {
          throw (repRes.error instanceof Error ? repRes.error : new Error(repRes.reason))
        }
        if (bgPinJob) setListenPolicy(chapterId, prevPolicy)
        if (repRes?.stage === 'unknown' || repRes?.reason === 'unknown') {
          continuationsRef.current.set(chapterId, markContinuationUnknown(latestCur, {
            operationId: repRes.operationId ?? (review.operationId || latestCur.startOpId),
            key: 'replace:' + chapterId,
            stage: 'synth',
            lastError: 'OPERATION_PENDING',
          }))
          bumpContinuationRev(n => n + 1)
          return repRes
        }
        if (repRes?.reason === 'cancelled') {
          continuationsRef.current.set(chapterId, transitionContinuation(clearContinuationUnknown(latestCur), 'reviewing_cast', { lastError: null }))
          bumpContinuationRev(n => n + 1)
          return repRes
        }
        continuationsRef.current.set(chapterId, transitionContinuation(clearContinuationUnknown(latestCur), 'failed', { lastError: repRes?.reason ?? 'failed' }))
        bumpContinuationRev(n => n + 1)
        return repRes
      }
      if (isReplaceAll) {
        if (!latestCur.castCommitted && ((Array.isArray(latestCur.roleDraftChoices) && latestCur.roleDraftChoices.length > 0) || review?.required)) {
          await confirmCastReview({
            chapter: latestCur.chapterId,
            bookId: latestCur.bookId,
            engine: review.engine,
            mode: 'multi',
            base: review.base,
            reviewSig: review.reviewSig,
            operationId: latestCur.castOpId,
            choices: Array.isArray(latestCur.roleDraftChoices) ? latestCur.roleDraftChoices : [],
            allowCancelPaused: 'safe-synth',
          })
          if (!ownsAttempt()) return { ok: false, reason: 'stale', stage: 'blocked' }
          latestCur = { ...latestCur, castCommitted: true, roleDraftChoices: [] }
          continuationsRef.current.set(chapterId, latestCur)
          bumpContinuationRev(n => n + 1)
        }
        const latestView = active.current?.view?.id === chapterId ? active.current.view : target
        const repRes = await submitReplacement(chapterId, {
          cont: latestCur,
          mode: 'multi',
          engine: review.engine,
          operationId: latestCur.startOpId,
          listen: wantsAutoListen(latestCur),
          confirmKind: 'redo',
          wasUnknown,
          providedCostConfirmation: costConfirmation,
          targetChapter: latestView,
          continuationId: contId,
          attemptToken,
          entryClearEpoch,
          gen,
        })
        if (repRes?.ok) return repRes
        if (!ownsAttempt()) return { ok: false, reason: 'stale', stage: 'blocked' }
        if (['CAST_REVIEW_STALE', 'PLAN_SIGNATURE_MISMATCH', 'CAST_VOICE_UNAVAILABLE', 'MODEL_PLAN_STALE'].includes(repRes?.reason)) {
          const staleErr = repRes.error instanceof Error ? repRes.error : new Error(repRes.reason)
          if (latestCur.castCommitted) staleErr.details = { ...(staleErr.details ?? {}), castCommitted: true }
          throw staleErr
        }
        if (bgPinJob) setListenPolicy(chapterId, prevPolicy)
        if (repRes?.stage === 'unknown' || repRes?.reason === 'unknown') {
          continuationsRef.current.set(chapterId, markContinuationUnknown(latestCur, {
            operationId: repRes.operationId ?? latestCur.startOpId,
            key: 'replace:' + chapterId,
            stage: 'synth',
            lastError: 'OPERATION_PENDING',
          }))
          bumpContinuationRev(n => n + 1)
          return repRes
        }
        if (repRes?.reason === 'cancelled') {
          continuationsRef.current.set(chapterId, transitionContinuation(clearContinuationUnknown(latestCur), 'draft', { lastError: null }))
          bumpContinuationRev(n => n + 1)
          return repRes
        }
        continuationsRef.current.set(chapterId, transitionContinuation(clearContinuationUnknown(latestCur), 'failed', { lastError: repRes?.reason ?? 'failed' }))
        bumpContinuationRev(n => n + 1)
        return repRes
      }
      const payload = { ...toCastConfirmPayload(cur, review, costConfirmation), generation: gen }
      const res = await confirmCastAndStart(payload)
      if (!ownsAttempt()) return { ok: false, reason: 'stale', stage: 'blocked' }
      const firstJob = res?.jobs?.[0]
      const jobId = res?.jobId ?? (typeof firstJob === 'string' ? firstJob : (firstJob?.id ?? null))
      if (!jobId) {
        if (bgPinJob) setListenPolicy(chapterId, prevPolicy)
        continuationsRef.current.set(chapterId, transitionContinuation(clearContinuationUnknown(cur), 'failed', { lastError: 'failed' }))
        bumpContinuationRev(n => n + 1)
        return { ok: false, reason: 'failed', stage: 'blocked' }
      }
      await handoffSynthesisSuccess(chapterId, clearContinuationUnknown(cur), jobId, {
        targetBookId: cur.bookId || target.book,
        oldJobId: cur.oldJobId,
        oldRev: cur.oldRev,
        isCurrentUI: isCurrentUI(),
        continuationId: contId,
        attemptToken,
        clearEpoch: entryClearEpoch,
      })
      return { ...res, ok: true, stage: 'synth-enqueued', jobId }
    } catch (error) {
      if (ownsAttempt()) {
        if (bgPinJob) setListenPolicy(chapterId, prevPolicy)
        const code = error?.message || ''
        if (code === 'CONFIRMATION_REQUIRED' || code === 'CAST_REVIEW_STALE' || code === 'PLAN_SIGNATURE_MISMATCH' || code === 'CAST_VOICE_UNAVAILABLE' || code === 'MODEL_PLAN_STALE') {
          continuationsRef.current.set(chapterId, transitionContinuation(clearContinuationUnknown(latestCur), 'reviewing_cast', {
            ...((latestCur.castCommitted || error?.details?.castCommitted) ? { castCommitted: true } : {}),
            lastError: code,
          }))
          bumpContinuationRev(n => n + 1)
          if (isCurrentUI()) {
            const useRedoReuse = isReplaceAll || (latestCur.audioChoice === 'all' && !(latestCur.mode === 'multi' && latestCur.scriptChoice === 'recast') && latestCur.redoSalt)
            void loadCastReview(chapterId, {
              bookId: latestCur.bookId || target.book,
              engine: latestCur.engine,
              mode: 'multi',
              draftChoices: latestCur.roleDraftChoices,
              ...(review?.candidateVersionId ? { candidateVersionId: review.candidateVersionId, operationId: review.operationId || latestCur.startOpId } : {}),
              ...(isReplaceAll ? { reuse: false } : (useRedoReuse ? { redoSalt: latestCur.redoSalt, reuse: false } : (latestCur.redoSalt ? { redoSalt: latestCur.redoSalt } : {}))),
              allowAnyMode: true,
              keepOpen: true,
            }).catch(() => {})
          }
        } else {
          const isUnk = isUnknownSubmitError(error)
          continuationsRef.current.set(chapterId, isUnk
            ? markContinuationUnknown(latestCur, {
                operationId: latestCur.startOpId,
                key: 'start:' + chapterId,
                stage: 'synth',
                lastError: code || 'SERVICE_UNAVAILABLE',
              })
            : transitionContinuation(clearContinuationUnknown(latestCur), 'failed', {
                ...((latestCur.castCommitted || error?.details?.castCommitted) ? { castCommitted: true } : {}),
                lastError: code || 'SERVICE_UNAVAILABLE',
              }))
          bumpContinuationRev(n => n + 1)
        }
      }
      if (isCurrentUI()) throw error
      return { ok: false, reason: isUnknownSubmitError(error) ? 'unknown' : 'failed', stage: 'blocked', deferred: true }
    }
  }
  async function startListeningProduction(overrides = {}) {
    const {
      targetChapterId: explicitId = null,
      targetChapter: explicitChapter = null,
      generation: explicitGen = null,
      ...restOverrides
    } = overrides
    const target = explicitChapter ?? active.current?.view ?? chapter
    const targetId = explicitId ?? target?.id ?? null
    const gen = Number.isInteger(explicitGen) ? explicitGen : (targetId ? opGenRef.current.current(targetId) : 0)
    const isTargetAlive = () => !isStaleOp({
      alive: life.current,
      currentChapterId: active.current?.view?.id ?? null,
      targetChapterId: targetId,
      currentGen: opGenRef.current.current(targetId),
      opGen: gen,
    })
    const targetMode = restOverrides.mode ?? options.mode
    if (targetMode === 'reading') {
      return generate('generate', false, '', { mode: 'reading', listen: true, ...restOverrides, ...(targetId ? { targetChapterId: targetId, targetChapter: target, generation: gen } : {}) })
    }
    if (!targetId || !target) return generate('cast', false, '', { mode: 'multi', ...restOverrides })
    const hasScript = target.editorial?.version === 3 && Array.isArray(target.editorial?.lines) && target.editorial.lines.length > 0 && target.editorial.cast === true
    if (!hasScript || restOverrides.forceRecast === true) {
      return generate('cast', false, '', { mode: 'multi', candidateMode: hasScript && restOverrides.forceRecast === true, ...restOverrides, targetChapterId: targetId, targetChapter: target, generation: gen })
    }
    const activeCont = targetId ? continuationsRef.current.get(targetId) : null
    const effectiveEngine = restOverrides.engine ?? activeCont?.engine ?? memory.options?.engine ?? optionsRef.current?.engine ?? options.engine
    const draftChoices = activeCont
      ? (Array.isArray(activeCont.roleDraftChoices) ? activeCont.roleDraftChoices : [])
      : (Array.isArray(restOverrides.draftChoices) ? restOverrides.draftChoices : loadCastDraftChoices(target.book, targetId))
    const review = await loadCastReview(targetId, {
      engine: effectiveEngine,
      mode: 'multi',
      bookId: target.book,
      draftChoices,
      ...(restOverrides.redoSalt ? { redoSalt: restOverrides.redoSalt } : {}),
      allowAnyMode: true,
    })
    if (!isTargetAlive()) return { ok: false, reason: 'stale', stage: 'blocked', chapterId: targetId }
    if (review?.required || review?.blocked || draftChoices.length > 0) {
      if (activeCont && !isTerminalContinuation(activeCont)) {
        continuationsRef.current.set(targetId, transitionContinuation(activeCont, 'reviewing_cast'))
        bumpContinuationRev(n => n + 1)
      }
      setCastReviewState({ open: true, chapterId: targetId, bookId: target.book, review, draftChoices })
      return { ok: false, reason: 'review_required', stage: 'review-required', review }
    }
    const res = await generate('generate', false, '', {
      mode: 'multi',
      engine: review?.engine ?? effectiveEngine,
      castReviewPolicy: 'reviewed',
      reviewSig: review?.reviewSig,
      effectivePlanSig: review?.effectivePlanSig,
      listen: true,
      ...restOverrides,
      targetChapterId: targetId,
      targetChapter: target,
      generation: gen,
    })
    if (res?.ok && res.stage === 'synth-enqueued' && res.jobId && targetId) {
      await handoffSynthesisSuccess(targetId, activeCont, res.jobId, {
        targetBookId: target.book,
        oldJobId: target.playbackJob?.id ?? null,
        listen: restOverrides.listen !== false,
        isCurrentUI: isTargetAlive(),
      })
    }
    return res
  }

  return {
    chapter, book, appendBook, creating: Boolean(creation) || !chapter, creationSaved: Boolean(creation?.savedChapter),
    creationPending: memory.operations.has('save:new'), newDraft, editNewDraft,
    draft, scriptDraft, roleDraft, dirty, busy, booting, page, setPage, panel, setPanel,
    options, reviseOptions, engines, reloadEngines, adoptSettings, models, reloadModels, keyInfo, updateLaivoxCapabilities, syncLaivoxCapabilities, packLink, packRequest: requestHandoff, packIdentity, preparePackLink, notePackOpened, keySavedAt, resumedAfterKey, reloadKey, settings: memory.settings, settingsLoaded, confirmedTermsVersion, confirmTerms, saveSetting, chooseOptions, switchPlaybackMode, favoriteVoices, toggleFavoriteVoice,
    error: typeof error === 'string' || isDeferredText(error) ? displayText(error) : explain(error), errorCode: error?.message,
    notice: liveNotice, setNotice, clearNotice, flashNotice, openUsageDayAction, errors, clearError: () => { setError(''); setBlocked(null) }, blocked, decide, dialog, answer, memory, selection, setSelection, shelfVersion,
    selectRows, invertRows, clearSelection, selectBook,
    importEntry, showImport, jobCounts, actions, jobAction, cancelWaitingAi, cancellingWaitKey, includeRange, wakePoll, pendingStart, sessionActiveJobId, queueScope, setQueueScope,
    getStudioView: id => getViewContext(memory.studioViewByChapter, id),
    saveStudioView: (id, patch) => setViewContext(memory.studioViewByChapter, id, patch),
    getStageView: id => getViewContext(memory.stageViewByChapter, id),
    saveStageView: (id, patch) => setViewContext(memory.stageViewByChapter, id, patch),
    castReviewState, setCastReviewState, lastDiscardedCandidate, loadCastDraftChoices, saveCastDraftChoices, clearCandidateDraftChoices, loadCastReview, openCastReview, confirmCastReview, confirmCastAndStart, confirmCandidateAdoptReview, startListeningProduction, recastChapter, adoptCandidateAndUpdate, getContinuation, beginContinuation, updateContinuation, discardContinuation, submitContinuation, confirmContinuationReview, listenIntent, toggleAutoPlayOnReady, getListenTarget, getListenPolicy, hasPendingNewVersion, setListenWhenReady, listenNewVersion, returnToOldVersion,
    navigate, jumpAnchor, chapterNotes, reloadNotes, reviewMarks, reloadReviewMarks, toggleReviewMark, cancelCreation, confirmLeaveWorkbench, refresh, listenOlder, reloadChapter, save, pendingSaveIds, pendingSaveInfo, pendingRoleBooks, pendingAttention, dismissPendingAttention, clearPendingSave, generate, candidateAction, listenFrom, seekPlayback, interactLiveBlock, auditionOperationId, exitOperationAudition, retryFailedPart, pinPlaybackJob, unpinPlaybackJob, switchToReadyVoiceAudio, clearListen, editDraft, editScript, restoreScript, editRole, saveRoleVoice, saveRolesBatch, savingRoleIds, stagedVoices, stageRoleVoice, cancelStagedVoice, flushStagedVoices, retryStagedVoice, discardStagedVoice, refreshLaivoxVoices, refreshingVoices, voiceImpactPrompt, dismissVoiceImpact, retryVoiceImpact, applyCachedPlan, acceptChapterAudio, generateStaleBatch, migrateLegacyVoicesAndSwitchEngine, saveBookPreferences, saveRoleProfile, upgradeVoiceRule, discardRoles, chooseRoleConflict, clearAudio,
    renameBook, deleteBook, forgetBooks, exportState, exportFormat, setExportFormat, exportBook, cancelExport, compact,
    player,
    currentChapter: () => active.current?.view ?? null,
    refreshShelf: () => changeShelf(n => n + 1),
  }
}
