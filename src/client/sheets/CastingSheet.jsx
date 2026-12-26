import { deferText, displayText, translate as t } from '../i18n/locale.mjs'
import { roleDisplayName, roleMatchesQuery } from '../i18n/display.mjs'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { explain, getAudio } from '../api.mjs'
import { Icon } from '../components/Icon.jsx'
import { roleColor } from '../stage/roleColor.mjs'
import { previewChannel } from '../player/previewChannel.mjs'
import { projectVoiceRoles } from '../../domain/book-voice-config.mjs'
import { resolveEngineLabel, resolveRoleVoice, sortEnginesLaiVoxFirst } from '../../domain/role-voice-resolve.mjs'
import { roleNameKey } from '../../domain/production.mjs'
import { deriveRoleVoiceState, roleVoiceBadgeLabel } from '../../domain/version-states.mjs'
import { VoicePickerContent } from '../editorial/VoicePickerContent.jsx'
import { isRoleVoiceRevisionOutdated, useEngineDirectories, useVoiceDirectory } from '../editorial/VoicePicker.jsx'
import { effectiveVoices, narratorDefaultFor } from '../studio/voiceLabels.mjs'
import { chapterRoles } from '../workbench/state.mjs'
import { scriptGroups } from '../studio/scriptAudio.mjs'
import { hasKnownSynthQuotaBlock } from '../workbench/laivoxCapabilities.mjs'
import { isEditableContinuation, isReplacementAudioChoice, setReadingDraft, setRoleDraft } from '../workbench/productionContinuation.mjs'

const PAGE_SIZE = 24
const SEARCH_THRESHOLD = 6

/**
 * 收听页非模态配音阵容侧栏：内部在「阵容列表 ↔ 单角色选音详情」之间平滑切换，
 * 严禁调用 Overlay / dialog.showModal()，确保底部 TransportDock 全程可操作。
 */
export function CastingSheet({
  w,
  scope = 'book',
  initialContext = null,
  escapeRef = null,
  onBack = null,
  close,
  onSwitchToCurrentChapter = null,
}) {
  const lockedRef = useRef(null)
  if (!lockedRef.current) {
    const ch = w.chapter
    lockedRef.current = {
      bookId: initialContext?.bookId ?? ch?.book ?? '',
      bookTitle: initialContext?.bookTitle ?? ch?.bookTitle ?? '',
      chapterId: initialContext?.chapterId ?? ch?.id ?? '',
      chapterTitle: ch?.title ?? '',
      mode: initialContext?.mode === 'reading' ? 'reading' : (initialContext?.mode === 'multi' ? 'multi' : (w.options?.mode === 'reading' ? 'reading' : 'multi')),
      purpose: initialContext?.purpose === 'review' ? 'review' : 'adjust',
      ownerCandidateVersionId: initialContext?.ownerCandidateVersionId ?? null,
      engine: initialContext?.engine ?? null,
      initialRoleId: initialContext?.roleId ?? null,
    }
  }
  const locked = lockedRef.current
  const isContinuation = scope === 'continuation'
  const isReview = locked.purpose === 'review'
  const isReading = locked.mode === 'reading'
  const sameChapter = Boolean(w.chapter?.id && w.chapter.id === locked.chapterId)
  const sameBook = Boolean(w.chapter?.book && w.chapter.book === locked.bookId)
  const chapter = sameChapter ? w.chapter : null
  const cont = isContinuation ? (w.getContinuation?.(locked.chapterId) ?? null) : null
  const reviewData = isReview && w.castReviewState?.chapterId === locked.chapterId ? w.castReviewState.review : null
  const draftCandidateVersionId = isReview
    ? (reviewData?.candidateVersionId ?? w.castReviewState?.ownerCandidateVersionId ?? w.castReviewState?.candidateVersionId ?? locked.ownerCandidateVersionId ?? null)
    : null
  const draftScopeEngine = (isReview && (reviewData?.engine || w.castReviewState?.engine || locked.engine))
    || (isContinuation && cont?.engine)
    || w.options?.engine
    || 'edge'
  const draftScopeOpts = useMemo(
    () => ({ candidateVersionId: draftCandidateVersionId, engine: draftScopeEngine }),
    [draftCandidateVersionId, draftScopeEngine],
  )
  const draftChoices = useMemo(
    () => (isContinuation
      ? (Array.isArray(cont?.roleDraftChoices) ? cont.roleDraftChoices : [])
      : (isReview ? (w.castReviewState?.draftChoices ?? w.loadCastDraftChoices?.(locked.bookId, locked.chapterId, draftScopeOpts) ?? []) : [])),
    [isContinuation, cont?.roleDraftChoices, isReview, w.castReviewState?.draftChoices, locked.bookId, locked.chapterId, draftScopeOpts],
  )

  const [scopeTab, setScopeTab] = useState('chapter')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const [pickingTarget, setPickingTarget] = useState(() => {
    if (isReading && locked.initialRoleId === '__reading__') return { kind: 'reading', roleId: 'narrator', name: t('单人朗读音色') }
    if (!isReading && locked.initialRoleId) return { kind: 'role', roleId: locked.initialRoleId, name: '' }
    return null
  })
  const [previewKey, setPreviewKey] = useState('')
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [quoting, setQuoting] = useState(false)
  const [quoteStale, setQuoteStale] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const reviewDataRef = useRef(reviewData)
  reviewDataRef.current = reviewData
  useEffect(() => {
    if (reviewData) setQuoteStale(false)
  }, [reviewData])
  const contLocked = Boolean(isContinuation && cont && !isEditableContinuation(cont))
  const droppedRoleIds = isReview && w.castReviewState?.chapterId === locked.chapterId && Array.isArray(w.castReviewState?.droppedRoleIds)
    ? w.castReviewState.droppedRoleIds
    : (Array.isArray(reviewData?.droppedRoleIds) ? reviewData.droppedRoleIds : [])
  const droppedDetails = isReview && w.castReviewState?.chapterId === locked.chapterId && Array.isArray(w.castReviewState?.droppedDetails)
    ? w.castReviewState.droppedDetails
    : (Array.isArray(reviewData?.droppedDetails) ? reviewData.droppedDetails : [])
  const isCandidateReview = Boolean(isReview && reviewData?.candidateVersionId)
  const conflictRoleIds = Array.isArray(reviewData?.conflictRoleIds) ? reviewData.conflictRoleIds : []
  const invalidChoices = Array.isArray(reviewData?.invalidChoices) ? reviewData.invalidChoices : []
  const candidateBlocked = Boolean(isCandidateReview && (reviewData?.blocked || conflictRoleIds.length > 0 || invalidChoices.length > 0))
  const triggerBtnRefs = useRef(new Map())
  const lastPickedRoleRef = useRef(null)
  const previewTokenRef = useRef(0)
  const opIdsRef = useRef({ key: '', castOpId: '', startOpId: '' })

  const engine = (isReview && reviewData?.engine) || (isContinuation && cont?.engine) || w.options?.engine || 'edge'
  const rawEngines = Array.isArray(w.engines) && w.engines.length
    ? w.engines
    : [{ id: 'edge', label: 'Edge 在线语音', kind: 'builtin' }, { id: 'laivox', label: 'LaiVox', kind: 'builtin' }]
  const orderedEngines = useMemo(() => sortEnginesLaiVoxFirst(rawEngines), [w.engines])

  const defaultDir = useVoiceDirectory(engine)
  const rolesRaw = Array.isArray(chapter?.roles) ? chapter.roles : []
  const readingRole = useMemo(() => {
    const base = projectVoiceRoles({ mode: 'reading', readingVoices: chapter?.readingVoices ?? null })[0]
    if (!isContinuation || !cont?.readingDraftChoice) return base
    const rc = cont.readingDraftChoice
    if (rc.clearOverride) return { ...base, voices: { ...(base?.voices ?? {}), override: null } }
    if (rc.engine && rc.voiceId) return { ...base, voices: { ...(base?.voices ?? {}), override: { engine: rc.engine, voiceId: rc.voiceId } } }
    return base
  }, [chapter?.readingVoices, isContinuation, cont?.readingDraftChoice])

  const extraEngines = useMemo(() => {
    const known = new Set(orderedEngines.map(e => e.id))
    const ids = []
    const addEng = eng => {
      if (eng && eng !== engine && known.has(eng) && !ids.includes(eng)) ids.push(eng)
    }
    const scan = voices => {
      addEng(voices?.override?.engine)
    }
    scan(readingRole?.voices)
    addEng(cont?.readingDraftChoice?.engine)
    for (const r of rolesRaw) scan(r?.voices)
    for (const d of draftChoices) addEng(d?.engine)
    for (const r of reviewData?.roles ?? []) addEng(r?.engine)
    for (const p of chapter?.media ?? []) addEng(p?.engine)
    addEng(chapter?.playbackJob?.engine)
    return ids
  }, [orderedEngines, readingRole, cont?.readingDraftChoice?.engine, rolesRaw, draftChoices, reviewData?.roles, chapter?.media, chapter?.playbackJob?.engine, engine])

  const extraDirs = useEngineDirectories(extraEngines, [engine])
  const catalogsByEngine = useMemo(() => {
    const map = { ...(defaultDir.voices ? { [engine]: defaultDir.voices } : {}) }
    for (const [id, dir] of Object.entries(extraDirs)) {
      if (Array.isArray(dir?.voices)) map[id] = dir.voices
    }
    return map
  }, [defaultDir.voices, engine, extraDirs])

  const directoriesByEngine = useMemo(() => {
    const map = { [engine]: defaultDir }
    for (const [id, dir] of Object.entries(extraDirs)) {
      if (dir) map[id] = { voices: dir.voices, meta: dir.meta, loading: dir.status === 'loading', problem: dir.problem || '' }
    }
    return map
  }, [defaultDir, engine, extraDirs])

  const narratorDefault = narratorDefaultFor(engine, w.keyInfo?.account, defaultDir.voices, w.settings?.values?.laivoxNarratorDefault)
  const autoVoiceMap = useMemo(() => {
    if (!chapter) return null
    return effectiveVoices(chapter, rolesRaw, defaultDir.voices, engine, chapter.voiceRule, narratorDefault)
  }, [chapter, rolesRaw, defaultDir.voices, engine, narratorDefault])

  const grouped = useMemo(() => (chapter ? scriptGroups(chapter, w.scriptDraft) : []), [chapter, w.scriptDraft])
  const split = useMemo(() => chapterRoles(rolesRaw, grouped, w.roleDraft), [rolesRaw, grouped, w.roleDraft])
  const reviewByRole = useMemo(() => new Map((reviewData?.roles ?? []).map(item => [item.roleId, item])), [reviewData?.roles])
  const draftByRole = useMemo(() => new Map(draftChoices.map(item => [item.roleId, item])), [draftChoices])
  const sheetTargetKind = isReading ? 'reading' : 'role'
  const stagedEntries = useMemo(
    () => (Array.isArray(w.stagedVoices)
      ? w.stagedVoices.filter(e => e.bookId === locked.bookId && (e.targetKind === 'reading' ? 'reading' : 'role') === sheetTargetKind)
      : []),
    [w.stagedVoices, locked.bookId, sheetTargetKind],
  )
  const stagedByKey = useMemo(
    () => new Map(stagedEntries.map(e => [`${e.targetKind === 'reading' ? 'reading' : 'role'}:${e.roleId}`, e])),
    [stagedEntries],
  )

  const playerSnap = w.player?.getSnapshot?.() ?? null
  const playingByRole = useMemo(() => {
    const map = new Map()
    const useSnap = Boolean(playerSnap?.chapter && chapter?.id && playerSnap.chapter === chapter.id && Array.isArray(playerSnap.segments) && playerSnap.segments.length)
    const media = useSnap ? playerSnap.segments : (Array.isArray(chapter?.media) ? chapter.media : [])
    for (const part of media) {
      if (!part?.ready || !part?.roleId || !part.voiceId || map.has(part.roleId)) continue
      map.set(part.roleId, { engine: part.engine || chapter?.playbackJob?.engine || engine, voiceId: part.voiceId })
    }
    return map
  }, [playerSnap?.chapter, playerSnap?.job, playerSnap?.segments, chapter?.id, chapter?.media, chapter?.playbackJob?.engine, engine])

  // 分层 Esc：处于选音详情视图时先返回阵容列表并恢复焦点，不关闭整个侧栏
  const returnToList = () => {
    const roleId = lastPickedRoleRef.current
    setPickingTarget(null)
    requestAnimationFrame(() => {
      const btn = roleId ? triggerBtnRefs.current.get(roleId) : null
      btn?.focus?.({ preventScroll: true })
    })
  }
  useEffect(() => {
    if (!escapeRef) return undefined
    escapeRef.current = () => {
      if (pickingTarget) {
        returnToList()
        return false
      }
      return true
    }
    return () => { escapeRef.current = null }
  }, [escapeRef, pickingTarget])

  useEffect(() => {
    const ch = previewChannel()
    if (!ch?.subscribe) return undefined
    return ch.subscribe(() => {
      const cur = ch.currentKey()
      if (!cur || !cur.startsWith('cast:')) {
        setPreviewKey('')
        setPreviewLoading(false)
      }
    })
  }, [])
  useEffect(() => () => {
    previewTokenRef.current += 1
    previewChannel()?.cancelPrefix('cast:')
  }, [])

  const resolveVoiceName = (eng, vid, knownName = '') => {
    if (!vid) return ''
    if (knownName && knownName !== vid) return knownName
    const list = catalogsByEngine[eng]
    const hit = Array.isArray(list) ? list.find(v => v.id === vid) : null
    if (hit?.name) return hit.name
    const dir = directoriesByEngine[eng]
    if (dir?.loading || dir?.voices == null) return t('正在读取音色…')
    if (dir?.problem) return t('已指定音色')
    return t('音色不可用')
  }

  const resolveEffForRole = role => {
    const rev = reviewByRole.get(role.id)
    if (isReview && rev) {
      return {
        engine: rev.engine,
        engineLabel: rev.engineLabel || resolveEngineLabel(rev.engine, orderedEngines, { short: true }),
        voiceId: rev.voiceId,
        voiceName: resolveVoiceName(rev.engine, rev.voiceId, rev.voiceName || ''),
        usable: rev.usable !== false,
        confirmed: rev.confirmed === true,
        source: rev.source,
        mode: rev.bindingSource === 'override' ? 'pinned' : 'auto',
      }
    }
    if (isContinuation && !isReview) {
      const draftHit = draftByRole.get(role.id)
      if (draftHit?.engine && draftHit?.voiceId) {
        return {
          engine: draftHit.engine,
          engineLabel: resolveEngineLabel(draftHit.engine, orderedEngines, { short: true }),
          voiceId: draftHit.voiceId,
          voiceName: resolveVoiceName(draftHit.engine, draftHit.voiceId),
          usable: true,
          confirmed: true,
          mode: 'pinned',
        }
      }
    }
    const resolved = resolveRoleVoice(role, engine, autoVoiceMap, {
      engines: orderedEngines,
      catalogsByEngine,
      defaultEngine: engine,
      defaultCatalog: defaultDir.voices,
    })
    return {
      ...resolved,
      voiceName: resolved.voiceId ? resolveVoiceName(resolved.engine, resolved.voiceId, resolved.voiceName || '') : resolved.voiceName,
    }
  }

  async function togglePreview(key, eng, voiceId) {
    const ch = previewChannel()
    if (!ch || !eng || !voiceId) return
    if (previewKey === key || ch.currentKey() === key) {
      previewTokenRef.current += 1
      ch.stop()
      setPreviewKey('')
      setPreviewLoading(false)
      return
    }
    const mine = ++previewTokenRef.current
    setPreviewError('')
    setPreviewKey(key)
    setPreviewLoading(true)
    try {
      await ch.play(key, [async signal => {
        const blob = await getAudio(eng, voiceId, signal)
        if (mine === previewTokenRef.current) setPreviewLoading(false)
        return blob
      }], { restorePlayback: true })
    } catch (err) {
      if (mine === previewTokenRef.current) setPreviewError(deferText(() => explain(err)))
    } finally {
      if (mine === previewTokenRef.current) {
        setPreviewKey('')
        setPreviewLoading(false)
      }
    }
  }

  const openPickerFor = (kind, roleId, name) => {
    lastPickedRoleRef.current = kind === 'reading' ? '__reading__' : roleId
    setPickingTarget({ kind, roleId, name })
  }

  const updateDraftChoice = async (targetRoleId, selectedEngine, selectedVoiceId, extra) => {
    if (contLocked) return
    const choice = extra?.override?.engine && extra?.override?.voiceId
      ? { engine: extra.override.engine, voiceId: extra.override.voiceId }
      : { clearOverride: true }
    let nextList
    if (isContinuation) {
      const updated = w.updateContinuation?.(locked.chapterId, prev => setRoleDraft(prev, targetRoleId, choice))
      nextList = updated?.roleDraftChoices ?? draftChoices
    } else {
      nextList = draftChoices.filter(item => item.roleId !== targetRoleId)
      nextList.push({ roleId: targetRoleId, ...choice })
      w.saveCastDraftChoices?.(locked.bookId, locked.chapterId, nextList, draftScopeOpts)
    }
    if (!isReview) return
    setQuoting(true)
    setQuoteStale(true)
    setSubmitError('')
    try {
      const useRedoAll = Boolean(isContinuation && isReplacementAudioChoice(cont))
      const refreshed = await w.loadCastReview?.(locked.chapterId, {
        bookId: locked.bookId,
        engine,
        mode: 'multi',
        draftChoices: nextList,
        ...(reviewData?.candidateVersionId ? { candidateVersionId: reviewData.candidateVersionId, operationId: reviewData.operationId } : {}),
        ...(useRedoAll ? { reuse: false } : (isContinuation && cont?.redoSalt ? { redoSalt: cont.redoSalt } : {})),
        allowAnyMode: true,
        keepOpen: true,
      })
      if (refreshed) setQuoteStale(false)
    } catch (err) {
      setSubmitError(deferText(() => explain(err)))
    } finally {
      setQuoting(false)
    }
  }
  const requoteReview = async () => {
    if (!isReview || quoting) return
    setQuoting(true)
    setSubmitError('')
    try {
      const useRedoAll = Boolean(isContinuation && isReplacementAudioChoice(cont))
      const refreshed = await w.loadCastReview?.(locked.chapterId, {
        bookId: locked.bookId,
        engine,
        mode: 'multi',
        draftChoices,
        ...(reviewData?.candidateVersionId ? { candidateVersionId: reviewData.candidateVersionId, operationId: reviewData.operationId } : {}),
        ...(useRedoAll ? { reuse: false } : (isContinuation && cont?.redoSalt ? { redoSalt: cont.redoSalt } : {})),
        allowAnyMode: true,
        keepOpen: true,
      })
      if (refreshed) setQuoteStale(false)
    } catch (err) {
      setSubmitError(deferText(() => explain(err)))
    } finally {
      setQuoting(false)
    }
  }

  const adoptStagedForReview = async (roleId, staged) => {
    if (!staged?.voicePatch) return
    const ov = staged.voicePatch.override
    if (ov?.engine && ov?.voiceId) {
      w.cancelStagedVoice?.(locked.bookId, roleId, 'role')
      await updateDraftChoice(roleId, ov.engine, ov.voiceId, { override: ov })
      return
    }
    const entries = Object.entries(staged.voicePatch).filter(([k, v]) => typeof v === 'string' && v.trim() && k !== 'override')
    if (entries.length) {
      const [eng, vid] = entries[0]
      w.cancelStagedVoice?.(locked.bookId, roleId, 'role')
      await updateDraftChoice(roleId, eng, vid, { override: { engine: eng, voiceId: vid } })
    }
  }

  const [savedInSheet, setSavedInSheet] = useState(false)
  useEffect(() => { setSavedInSheet(false) }, [locked.chapterId, isReading])
  const baselineState = typeof chapter?.hasCompleteBaseline === 'boolean'
    ? chapter.hasCompleteBaseline
    : (typeof chapter?.audioDiff?.hasCompleteBaseline === 'boolean' ? chapter.audioDiff.hasCompleteBaseline : null)
  const hasCompleteBaseline = baselineState === true
  const hasAnyAudio = Boolean(chapter?.media?.some(part => part?.ready))
  const savePickedVoice = async (target, selectedEngine, selectedVoiceId, extra) => {
    if (target.kind === 'reading') {
      if (isContinuation) {
        const choice = extra?.override?.engine && extra?.override?.voiceId
          ? { engine: extra.override.engine, voiceId: extra.override.voiceId }
          : { clearOverride: true }
        w.updateContinuation?.(locked.chapterId, prev => setReadingDraft(prev, choice))
        return
      }
      const res = await w.saveRoleVoice?.('narrator', selectedEngine, selectedVoiceId, { ...extra, targetKind: 'reading' })
      if (res && !res.staged && res.ok !== false) setSavedInSheet(true)
      return
    }
    if (isReview || isContinuation) {
      await updateDraftChoice(target.roleId, selectedEngine, selectedVoiceId, extra)
      return
    }
    const res = await w.saveRoleVoice?.(target.roleId, selectedEngine, selectedVoiceId, { ...extra, targetKind: 'role' })
    if (res && !res.staged && res.ok !== false) setSavedInSheet(true)
  }

  const handleConfirmCastAndStart = async () => {
    if (!reviewData || submitting) return
    const submittedReview = reviewData
    setSubmitting(true)
    setSubmitError('')
    try {
      const plan = reviewData.previewCostPlan
      // 候选核对模式下「确认阵容并继续」仅代表阵容审阅确认，不将审阅等同于付费授权，费用仍由制作单弹窗独立确认
      const costConfirmation = (!isCandidateReview && plan?.proof)
        ? { snapshot: (({ proof, ...snap }) => snap)(plan), proof: plan.proof }
        : null
      if (isContinuation) {
        const res = await w.confirmContinuationReview?.(locked.chapterId, reviewData, costConfirmation)
        if (res?.ok) {
          close?.()
          return
        }
        if (res?.stage === 'unknown' || res?.reason === 'unknown') {
          setSubmitError(deferText(() => t('正在核对提交结果')))
          return
        }
        if (res?.reason === 'cancelled') {
          if (isCandidateReview) return
          const msg = cont?.castCommitted
            ? t('音色已保存，取消重做不会撤销音色更改。')
            : ''
          if (msg) w.flashNotice?.(deferText(() => msg))
          if (onBack) onBack()
          return
        }
        if (res?.reason && res.reason !== 'stale') {
          setSubmitError(deferText(() => explain(res.error || res.reason)))
        }
        return
      }
      if (isCandidateReview && !isContinuation) {
        const res = await w.confirmCandidateAdoptReview?.(locked.chapterId, reviewData, draftChoices, costConfirmation)
        if (res?.ok) {
          close?.()
          return
        }
        if (res?.stage === 'unknown' || res?.reason === 'unknown') {
          setSubmitError(deferText(() => t('正在核对提交结果')))
          return
        }
        if (res?.reason === 'cancelled') {
          return
        }
        if (res?.reason && res.reason !== 'stale') {
          setSubmitError(deferText(() => explain(res.error || res.reason)))
        }
        return
      }
      const idKey = `${reviewData.reviewSig || ''}|${JSON.stringify(draftChoices)}`
      if (opIdsRef.current.key !== idKey) {
        opIdsRef.current = {
          key: idKey,
          castOpId: crypto.randomUUID(),
          startOpId: crypto.randomUUID(),
        }
      }
      const res = await w.confirmCastAndStart?.({
        chapter: locked.chapterId,
        bookId: locked.bookId,
        engine: reviewData.engine,
        mode: reviewData.mode,
        base: reviewData.base,
        reviewSig: reviewData.reviewSig,
        effectivePlanSig: reviewData.effectivePlanSig,
        operationId: opIdsRef.current.castOpId,
        startOperationId: opIdsRef.current.startOpId,
        draftChoices,
        ...(costConfirmation ? { costConfirmation } : {}),
        listen: true,
      })
      if (res?.ok) close?.()
    } catch (err) {
      const code = err?.message || ''
      if (code === 'CAST_REVIEW_STALE' || code === 'PLAN_SIGNATURE_MISMATCH' || code === 'CAST_VOICE_UNAVAILABLE' || code === 'MODEL_PLAN_STALE' || code === 'CONFIRMATION_REQUIRED') {
        if (reviewDataRef.current === submittedReview) setQuoteStale(true)
        setSubmitError(deferText(() => t('配音阵容或额度已变化，请重新核对后确认。')))
        if (!isContinuation) {
          void w.loadCastReview?.(locked.chapterId, {
            bookId: locked.bookId,
            engine,
            mode: 'multi',
            draftChoices,
            ...(reviewData?.candidateVersionId ? { candidateVersionId: reviewData.candidateVersionId, operationId: reviewData.operationId } : {}),
            allowAnyMode: true,
            keepOpen: true,
          }).catch(() => {})
        }
      } else {
        setSubmitError(deferText(() => explain(err)))
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleLaterReview = () => {
    if (isContinuation && onBack) {
      onBack()
      return
    }
    w.saveCastDraftChoices?.(locked.bookId, locked.chapterId, draftChoices, draftScopeOpts)
    w.setCastReviewState?.(prev => (prev ? { ...prev, open: false } : null))
    close?.()
  }

  // ===== 视图 B：单角色 / 单人朗读选音详情 =====
  if (pickingTarget) {
    const isReadingPick = pickingTarget.kind === 'reading'
    const reviewRoleHint = !isReadingPick ? reviewByRole.get(pickingTarget.roleId) : null
    const roleObj = isReadingPick
      ? readingRole
      : (rolesRaw.find(r => r.id === pickingTarget.roleId) ?? {
          id: pickingTarget.roleId,
          name: pickingTarget.name || reviewRoleHint?.name || pickingTarget.roleId,
          gender: reviewRoleHint?.gender ?? '',
          age: reviewRoleHint?.age ?? '',
          voices: {},
        })
    const eff = resolveEffForRole(roleObj)
    const displayName = isReadingPick ? t('单人朗读音色') : (pickingTarget.name || roleDisplayName(roleObj))
    const sampleLines = !isReadingPick && Array.isArray(chapter?.editorial?.lines)
      ? chapter.editorial.lines.filter(l => l?.roleId === pickingTarget.roleId && l.content).map(l => l.content).slice(0, 2)
      : []

    return <div className="lv-casting-sheet">
      {!isReadingPick && <div className="lv-casting-subhead">
        <button type="button" className="lv-subtle lv-casting-back" onClick={returnToList}>
          <Icon name="ChevronLeft" size={16}/><span>{t('返回阵容')}</span>
        </button>
        <strong className="lv-casting-subhead-title" title={displayName}>{t('为「{name}」选音', { name: displayName })}</strong>
      </div>}
      <VoicePickerContent
        key={`${pickingTarget.kind}:${pickingTarget.roleId}`}
        inline={true}
        targetKind={isReadingPick ? 'reading' : 'role'}
        draftReviewMode={isContinuation || (isReview && !isReadingPick)}
        engine={eff.mode === 'pinned' ? eff.engine : engine}
        effectiveEngine={eff.engine}
        defaultEngine={engine}
        engines={orderedEngines}
        directoriesByEngine={directoriesByEngine}
        voice={eff.mode === 'pinned' ? eff.voiceId : ''}
        narrator={isReadingPick || pickingTarget.roleId === 'narrator'}
        book={locked.bookId}
        roleName={displayName}
        roleProfile={isReadingPick ? null : roleObj}
        sampleLines={sampleLines}
        favoriteVoices={w.favoriteVoices}
        openSettings={target => w.setPanel(target || 'custom-engines')}
        keyMissing={w.keyInfo?.configured === false}
        synthQuotaBlocked={hasKnownSynthQuotaBlock(w.keyInfo)}
        packHref={w.keyInfo?.capabilities?.features?.pack !== false ? (w.packLink || w.keyInfo?.packPage || '') : ''}
        onPreparePack={() => w.preparePackLink?.()}
        voiceRevisionOutdated={!isReadingPick && isRoleVoiceRevisionOutdated(chapter, pickingTarget.roleId, eff)}
        close={close}
        onBack={returnToList}
        player={w.player}
        notify={w.flashNotice}
        onChooseSource={(selEng, selVoice, extra) => savePickedVoice(pickingTarget, selEng, selVoice, extra)}
      />
    </div>
  }

  // ===== 视图 A · 单人朗读专用精简界面 =====
  if (isReading) {
    const rawEff = resolveRoleVoice(readingRole, engine, null, {
      engines: orderedEngines,
      catalogsByEngine,
      defaultEngine: engine,
      defaultCatalog: defaultDir.voices,
    })
    const eff = {
      ...rawEff,
      voiceName: rawEff.voiceId ? resolveVoiceName(rawEff.engine, rawEff.voiceId, rawEff.voiceName || '') : rawEff.voiceName,
    }
    const stagedReading = isContinuation ? null : stagedByKey.get('reading:narrator')
    const voiceState = deriveRoleVoiceState({
      hasStaged: Boolean(stagedReading),
      audioDirty: Boolean(hasCompleteBaseline && chapter?.playbackJob?.mode === 'reading' && chapter?.playbackStale && !chapter?.accepted),
      updating: Boolean(chapter?.operation && ['queued', 'running'].includes(chapter.operation.state) && chapter.operation.mode === 'reading'),
    })
    const badgeText = roleVoiceBadgeLabel(voiceState)
    const pKey = `cast:reading:${eff.engine}:${eff.voiceId}`
    const playingNow = previewKey === pKey
    const oldReading = chapter?.playbackJob?.mode === 'reading' ? playingByRole.get('narrator') : null
    const differsFromPlaying = Boolean(oldReading && (oldReading.engine !== eff.engine || oldReading.voiceId !== eff.voiceId))
    return <div className="lv-casting-sheet">
      <div className="lv-casting-scroll">
        {onBack && <div className="lv-casting-head-row">
          <button type="button" className="lv-subtle lv-casting-back" onClick={onBack}>
            <Icon name="ChevronLeft" size={16}/><span>{t('返回重做方案')}</span>
          </button>
        </div>}
        {!sameBook && <div className="lv-casting-lock-note" role="status">
          <span>{t('当前展示《{book}》的朗读音色', { book: locked.bookTitle || t('原书籍') })}</span>
          {onSwitchToCurrentChapter && w.chapter && <button type="button" className="lv-link" onClick={onSwitchToCurrentChapter}>{t('切到当前章')}</button>}
        </div>}
        <article className="lv-casting-reading-card">
          <div className="lv-casting-reading-meta">
            <small className="lv-muted">{t('本书单人朗读音色')}</small>
            <strong title={eff.voiceName || eff.voiceId}>{eff.voiceName || eff.voiceId || t('自动分配')}</strong>
            <span>{eff.engineLabel}</span>
            {badgeText && <span className="lv-status-pill" data-tone="warn">{t(badgeText)}</span>}
            {differsFromPlaying && <small className="lv-muted">{t('正在听：{old} · 下次：{next}', {
              old: resolveVoiceName(oldReading.engine, oldReading.voiceId),
              next: eff.voiceName || eff.voiceId,
            })}</small>}
          </div>
          <div className="lv-casting-row-actions">
            {eff.voiceId && eff.usable !== false && <button type="button" className="lv-subtle lv-casting-btn"
              aria-label={playingNow ? t('停止试听') : t('试听')}
              onClick={() => void togglePreview(pKey, eff.engine, eff.voiceId)}>
              <Icon name={playingNow ? 'Square' : 'Play'} size={14}/><span>{playingNow ? (previewLoading ? t('加载中') : t('停止')) : t('试听')}</span>
            </button>}
            <button type="button" className="lv-primary lv-casting-btn"
              ref={el => { if (el) triggerBtnRefs.current.set('__reading__', el) }}
              onClick={() => openPickerFor('reading', 'narrator', t('单人朗读音色'))}>
              {t('更换音色')}
            </button>
          </div>
        </article>
        {stagedReading && (() => {
          const reasonText = stagedReading.conflict
            ? t('音色版本已变化，请确认是否覆盖或放弃')
            : stagedReading.blockedReason === 'offline'
              ? t('网络异常或服务暂不可达，请稍后重试')
              : (stagedReading.needsPausedConfirm || stagedReading.blockedReason === 'dangerous' || stagedReading.blockedReason === 'uncertain')
                ? t('存在高危或待确认的暂停任务，需先人工确认处理')
                : t('当前仍有制作任务运行，任务结束后自动应用')
          return <div className="lv-casting-staged-row" role="status">
            <span>{t('音色尚未应用')} · {reasonText}</span>
            <div className="lv-inline">
              <button type="button" className="lv-link" onClick={() => void w.retryStagedVoice?.(locked.bookId, { targetKind: 'reading', forceConflict: Boolean(stagedReading.conflict) })}>{t('重试应用')}</button>
              <button type="button" className="lv-link" onClick={() => void w.discardStagedVoice?.(locked.bookId, 'narrator', 'reading')}>{t('放弃更改')}</button>
            </div>
          </div>
        })()}
        {droppedRoleIds.length > 0 && <div className="lv-casting-lock-note" role="status">
        <span>{t('重编后有 {count} 个原预选角色已不在本章，已自动忽略并重新计价。', { count: droppedRoleIds.length })}</span>
      </div>}
      {previewError && <small className="lv-error" role="alert">{displayText(previewError)}</small>}
      </div>
      <footer className="lv-casting-foot">
        <small className="lv-muted">{isContinuation ? t('调整将在确认重做方案后生效，当前音频不受影响。') : t('仅影响本书单人朗读模式，不会改动多角色旁白。')}</small>
      </footer>
    </div>
  }

  // ===== 视图 A · 多角色配音阵容列表 =====
  const baseChapterRoles = isReview && reviewData?.roles?.length
    ? reviewData.roles.map(r => rolesRaw.find(item => item.id === r.roleId) ?? { id: r.roleId, name: r.name, gender: r.gender, age: r.age, voices: {} })
    : split.inChapter
  const sourceList = scopeTab === 'book' ? rolesRaw : baseChapterRoles
  const showSearch = scopeTab === 'book' || sourceList.length > SEARCH_THRESHOLD
  const searchKey = roleNameKey(query)
  const filtered = sourceList
    .filter(role => !searchKey || roleMatchesQuery(role, searchKey))
    .map(role => {
      const rev = reviewByRole.get(role.id)
      const eff = resolveEffForRole(role)
      const staged = isContinuation ? null : stagedByKey.get(`role:${role.id}`)
      const affectedIds = Array.isArray(chapter?.audioDiff?.affectedRoleIds) ? chapter.audioDiff.affectedRoleIds : []
      const audioDirty = Boolean(hasCompleteBaseline && chapter?.playbackStale && !chapter?.accepted && affectedIds.includes(role.id))
      const isUpdating = Boolean(chapter?.operation && ['queued', 'running'].includes(chapter.operation.state) && chapter.operation.mode === 'multi' && audioDirty)
      const vState = deriveRoleVoiceState({ hasStaged: Boolean(staged), audioDirty, updating: isUpdating })
      const unusable = eff.usable === false || !eff.voiceId
      const isUnconfirmed = Boolean(isReview && rev && !rev.confirmed && !draftByRole.has(role.id))
      const isReliableNew = Boolean(isUnconfirmed && rev?.roleOrigin === 'new')
      const isNeutralUnconfirmed = Boolean(isUnconfirmed && !isReliableNew)
      const priority = unusable ? 0 : isReliableNew ? 1 : isNeutralUnconfirmed ? 1.5 : (staged || audioDirty) ? 2 : role.id === 'narrator' ? 3 : 4
      return { role, rev, eff, staged, vState, unusable, isReliableNew, isNeutralUnconfirmed, priority }
    })
    .sort((a, b) => a.priority - b.priority || roleDisplayName(a.role).localeCompare(roleDisplayName(b.role)))

  const sameVoicePeersByRole = new Map()
  if (scopeTab === 'chapter') {
    const byVoiceKey = new Map()
    for (const role of baseChapterRoles) {
      const eff = resolveEffForRole(role)
      if (!eff?.engine || !eff?.voiceId) continue
      const k = `${eff.engine}:${eff.voiceId}`
      const list = byVoiceKey.get(k) ?? []
      list.push({ id: role.id, name: roleDisplayName(role) })
      byVoiceKey.set(k, list)
    }
    for (const list of byVoiceKey.values()) {
      if (list.length < 2) continue
      for (const item of list) {
        const others = list.filter(peer => peer.id !== item.id).map(peer => peer.name)
        if (others.length) {
          const shownNames = others.slice(0, 2).join('、')
          sameVoicePeersByRole.set(item.id, others.length > 2 ? t('{names} 等', { names: shownNames }) : shownNames)
        }
      }
    }
  }

  const maxPage = Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1)
  const curPage = Math.min(page, maxPage)
  const visibleRows = filtered.slice(curPage * PAGE_SIZE, (curPage + 1) * PAGE_SIZE)

  const byEngine = Array.isArray(reviewData?.byEngine) ? reviewData.byEngine : []
  const unconfirmedRoles = (reviewData?.roles ?? []).filter(r => !r.confirmed && !draftByRole.has(r.roleId))
  const unconfirmedCount = unconfirmedRoles.length
  const allUnconfirmedReliableNew = unconfirmedCount > 0 && unconfirmedRoles.every(r => r.roleOrigin === 'new')
  const hasUnusable = filtered.some(item => item.unusable && (scopeTab === 'chapter' || reviewByRole.has(item.role.id)))
  const diffCount = hasCompleteBaseline && Number.isInteger(chapter?.audioDiff?.missingCount) ? chapter.audioDiff.missingCount : 0
  const canInstantSwitch = hasCompleteBaseline && Boolean(chapter?.audioDiff?.canInstantSwitch)

  return <div className="lv-casting-sheet">
    <div className="lv-casting-head-tools">
      {onBack && (isReview || !isContinuation) && <div className="lv-casting-head-row">
        <button type="button" className="lv-subtle lv-casting-back" onClick={onBack}>
          <Icon name="ChevronLeft" size={16}/><span>{t('返回重做方案')}</span>
        </button>
      </div>}
      {!sameBook && <div className="lv-casting-lock-note" role="status">
        <span>{t('当前展示《{book}》的配音阵容', { book: locked.bookTitle || t('原书籍') })}</span>
        {onSwitchToCurrentChapter && w.chapter && <button type="button" className="lv-link" onClick={onSwitchToCurrentChapter}>{t('切到当前章')}</button>}
      </div>}
      {isCandidateReview && <small className="lv-muted">{t('新剧本已准备好，请先核对配音')}</small>}
      <div className="lv-casting-head-row">
        <div className="lv-segmented" role="tablist" aria-label={t('角色范围')}>
          <button type="button" role="tab" aria-selected={scopeTab === 'chapter'} onClick={() => { setScopeTab('chapter'); setPage(0) }}>
            {t('本章角色')} ({baseChapterRoles.length})
          </button>
          <button type="button" role="tab" aria-selected={scopeTab === 'book'} onClick={() => { setScopeTab('book'); setPage(0) }}>
            {t('全书角色')} ({rolesRaw.length})
          </button>
        </div>
        {isReview && unconfirmedCount > 0 && <small className="lv-casting-new-count">
          {allUnconfirmedReliableNew
            ? t('{count} 位新角色待确认', { count: unconfirmedCount })
            : t('{count} 位角色待确认音色', { count: unconfirmedCount })}
        </small>}
      </div>
      {showSearch && <input
        type="search"
        className="lv-casting-search"
        aria-label={t('搜索角色')}
        placeholder={t('搜索角色名')}
        value={query}
        onChange={e => { setQuery(e.target.value); setPage(0) }}
      />}
      {droppedRoleIds.length > 0 && <div className="lv-casting-lock-note" role="status" style={{ flexWrap: 'wrap' }}>
        <span style={{ flex: '1 1 200px' }}>{t('重编后有 {count} 个原预选角色已不在本章，已自动忽略并重新计价。', { count: droppedRoleIds.length })}</span>
        {droppedDetails.some(item => item?.name) && <details style={{ flexShrink: 0 }}>
          <summary style={{ whiteSpace: 'nowrap', cursor: 'pointer' }}>{t('查看')}</summary>
          <small className="lv-muted" style={{ display: 'block', marginTop: 4 }}>{droppedDetails.map(item => item?.name).filter(Boolean).join('、')}</small>
        </details>}
      </div>}
      {candidateBlocked && <small className="lv-error" role="alert">
        {conflictRoleIds.length > 0
          ? t('存在冲突的角色音色选择，请重新选择后再确认。')
          : reviewData?.blockedReason === 'ROLE_LOCKED'
            ? t('存在已锁定角色的音色冲突，请先调整后确认。')
            : explain(reviewData?.blockedReason || 'CAST_VOICE_UNAVAILABLE')}
      </small>}
      {previewError && <small className="lv-error" role="alert">{displayText(previewError)}</small>}
    </div>

    <div className="lv-casting-scroll" role="list" aria-label={t('配音阵容列表')}>
      {visibleRows.map(({ role, eff, staged, vState, unusable, isReliableNew, isNeutralUnconfirmed }) => {
        const displayName = roleDisplayName(role)
        const voiceTitle = eff.voiceName || eff.voiceId || t('未分配')
        const stateLabel = roleVoiceBadgeLabel(vState)
        const playingOld = playingByRole.get(role.id)
        const differs = Boolean(playingOld && eff.voiceId && (playingOld.engine !== eff.engine || playingOld.voiceId !== eff.voiceId))
        const pKey = `cast:${role.id}:${eff.engine}:${eff.voiceId}`
        const isPlaying = previewKey === pKey
        return <div key={role.id} role="listitem" className="lv-casting-row" data-unusable={unusable || undefined} data-new={(isReliableNew || isNeutralUnconfirmed) || undefined}>
          <span className="lv-casting-avatar" style={{ '--lv-role-color': roleColor(role.id) }} aria-hidden="true">{displayName.slice(0, 1)}</span>
          <div className="lv-casting-meta">
            <div className="lv-casting-name-line">
              <strong className="lv-casting-name" title={displayName} tabIndex={0}>{displayName}</strong>
              {unusable && <span className="lv-status-pill" data-tone="err">{t('音色不可用')}</span>}
              {!unusable && isReliableNew && <span className="lv-status-pill" data-tone="run">{t('新角色 · 待确认')}</span>}
              {!unusable && isNeutralUnconfirmed && <span className="lv-status-pill" data-tone="run">{t('待确认音色')}</span>}
              {!unusable && !isReliableNew && !isNeutralUnconfirmed && stateLabel && <span className="lv-status-pill" data-tone="warn">{t(stateLabel)}</span>}
            </div>
            <small className="lv-casting-voice" title={`${voiceTitle} · ${eff.engineLabel}`} tabIndex={0}>
              {voiceTitle} · {eff.engineLabel}
            </small>
            {scopeTab === 'chapter' && sameVoicePeersByRole.has(role.id) && (
              <small className="lv-casting-voice lv-muted" title={t('与 {names} 同音色', { names: sameVoicePeersByRole.get(role.id) })}>
                {t('与 {names} 同音色', { names: sameVoicePeersByRole.get(role.id) })}
              </small>
            )}
            {differs && <small className="lv-casting-diff">{t('正听：{old} · 下次：{next}', {
              old: resolveVoiceName(playingOld.engine, playingOld.voiceId),
              next: voiceTitle,
            })}</small>}
            {staged && (isReview ? (
              <div className="lv-inline">
                <small className="lv-muted">{t('另有预选')}</small>
                <button type="button" className="lv-link lv-casting-cancel-stage"
                  onClick={() => void adoptStagedForReview(role.id, staged)}>
                  {t('用于本次')}
                </button>
                <button type="button" className="lv-link lv-casting-cancel-stage"
                  onClick={() => void w.cancelStagedVoice?.(locked.bookId, role.id, 'role')}>
                  {t('取消')}
                </button>
              </div>
            ) : (() => {
              const reasonText = staged.conflict
                ? t('音色版本已变化，请确认是否覆盖或放弃')
                : staged.blockedReason === 'offline'
                  ? t('网络异常或服务暂不可达，请稍后重试')
                  : (staged.needsPausedConfirm || staged.blockedReason === 'dangerous' || staged.blockedReason === 'uncertain')
                    ? t('存在高危或待确认的暂停任务，需先人工确认处理')
                    : t('当前仍有制作任务运行，任务结束后自动应用')
              return <div className="lv-inline">
                <small className="lv-muted">{t('音色尚未应用')} · {reasonText}</small>
                <button type="button" className="lv-link lv-casting-cancel-stage"
                  onClick={() => void w.retryStagedVoice?.(locked.bookId, { targetKind: 'role', forceConflict: Boolean(staged.conflict) })}>
                  {t('重试应用')}
                </button>
                <button type="button" className="lv-link lv-casting-cancel-stage"
                  onClick={() => void w.discardStagedVoice?.(locked.bookId, role.id, 'role')}>
                  {t('放弃更改')}
                </button>
              </div>
            })())}
          </div>
          <div className="lv-casting-row-actions">
            {eff.voiceId && !unusable && <button type="button" className="lv-subtle lv-casting-btn"
              aria-label={isPlaying ? t('停止试听 {v1}', { v1: displayName }) : t('试听 {v1}', { v1: displayName })}
              onClick={() => void togglePreview(pKey, eff.engine, eff.voiceId)}>
              <Icon name={isPlaying ? 'Square' : 'Play'} size={14}/>
            </button>}
            <button type="button" className="lv-subtle lv-casting-btn"
              ref={el => { if (el) triggerBtnRefs.current.set(role.id, el) }}
              disabled={contLocked}
              aria-label={t('更换 {name} 音色', { name: displayName })}
              onClick={() => openPickerFor('role', role.id, displayName)}>
              {t('更换')}
            </button>
          </div>
        </div>
      })}
      {filtered.length === 0 && <p className="lv-muted">{t('没有匹配的角色。')}</p>}
      {maxPage > 0 && <div className="lv-heading lv-casting-pager">
        <button type="button" disabled={curPage === 0} onClick={() => setPage(p => Math.max(0, p - 1))}>{t('上一页')}</button>
        <small>{curPage + 1} / {maxPage + 1}</small>
        <button type="button" disabled={curPage >= maxPage} onClick={() => setPage(p => Math.min(maxPage, p + 1))}>{t('下一页')}</button>
      </div>}
    </div>

    <footer className="lv-casting-foot">
      {isReview ? <>
        {byEngine.length > 0 && <div className="lv-casting-quote" aria-label={t('预计合成额度')}>
          {byEngine.map(item => <div key={item.engine} className="lv-casting-quote-row">
            <span>{item.label}</span>
            <small>{item.engine === 'edge'
              ? t('在线语音 · {parts} 句', { parts: item.newParts })
              : t('新合成 {parts} 句 · 约 {chars} 字', { parts: item.newParts, chars: Number(item.newChars || 0).toLocaleString() })}</small>
          </div>)}
        </div>}
        {submitError && <small className="lv-error" role="alert">{displayText(submitError)}</small>}
        {quoteStale && !quoting && <div className="lv-inline">
          <small className="lv-muted">{t('音色已修改，需重新计算报价后再确认。')}</small>
          <button type="button" className="lv-link" onClick={() => void requoteReview()}>{t('重新计算报价')}</button>
        </div>}
        {isCandidateReview && reviewData?.oldAudioSnapshot?.hasOldAudio && <small className="lv-muted">{t('采用后将替换本章旧音频。')}</small>}
        <div className="lv-casting-foot-actions">
          <button type="button" className="lv-subtle" disabled={submitting} onClick={handleLaterReview}>{t('稍后核对')}</button>
          <button type="button" className="lv-primary" disabled={submitting || quoting || quoteStale || contLocked || hasUnusable || candidateBlocked || !reviewData} onClick={() => void handleConfirmCastAndStart()}>
            {submitting ? t('正在开始…') : quoting ? t('正在重新计算…') : (isCandidateReview ? t('确认阵容并继续') : t('确认音色并开始合成'))}
          </button>
        </div>
      </> : isContinuation ? <>
        <small className="lv-muted">{t('调整将在确认重做方案后生效，当前音频不受影响。')}</small>
        {onBack && <div className="lv-casting-foot-actions">
          <button type="button" className="lv-primary" onClick={onBack}>{t('返回重做方案')}</button>
        </div>}
      </> : <>
        <small className="lv-muted">{hasCompleteBaseline && diffCount > 0
          ? t('新音色已保存，更新 {count} 句才能听到。', { count: diffCount })
          : baselineState === null
            ? t('正在核对更新范围')
            : !hasCompleteBaseline && hasAnyAudio && (savedInSheet || chapter?.voiceDirty)
              ? t('新音色已保存，继续制作时将按新音色生成需要更新和缺失的段落。')
              : !hasAnyAudio && (savedInSheet || chapter?.voiceDirty)
                ? t('新音色已保存，开始制作时生效。')
                : t('音色修改应用于本书对应角色，已有音频仍可继续收听。')}</small>
        {stagedEntries.length > 0 && <button type="button" className="lv-link"
          onClick={() => { for (const item of stagedEntries) void w.cancelStagedVoice?.(locked.bookId, item.roleId, 'role') }}>
          {t('全部取消预选（{count}）', { count: stagedEntries.length })}
        </button>}
        {hasCompleteBaseline && canInstantSwitch && <button type="button" className="lv-primary" onClick={() => { close?.(); void w.applyCachedPlan?.() }}>
          {t('立即切换已缓存音轨（不耗额度）')}
        </button>}
        {hasCompleteBaseline && !canInstantSwitch && diffCount > 0 && !w.busy && <button type="button" className="lv-primary"
          onClick={() => { close?.(); void w.generate?.('generate', false, '', { voiceUpdateOnly: true, mode: 'multi' }) }}>
          {t('更新本章 {count} 句', { count: diffCount })}
        </button>}
      </>}
    </footer>
  </div>
}
