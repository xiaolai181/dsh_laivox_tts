// 连续制作意图状态机：集中管理模式、配音来源、草案、任务阶段与稳定幂等 ID，确认前零全局副作用。

export const CONTINUATION_PHASES = Object.freeze([
  'draft',
  'submitting',
  'reviewing_cast',
  'awaiting_candidate',
  'awaiting_synth',
  'synthesizing',
  'unknown',
  'failed',
  'blocked',
  'done',
  'cancelled',
])

const TRANSITIONS = Object.freeze({
  draft: new Set(['submitting', 'reviewing_cast', 'cancelled']),
  submitting: new Set([
    'reviewing_cast',
    'awaiting_candidate',
    'awaiting_synth',
    'synthesizing',
    'unknown',
    'failed',
    'blocked',
    'draft',
    'cancelled',
  ]),
  reviewing_cast: new Set(['submitting', 'awaiting_synth', 'draft', 'failed', 'blocked', 'cancelled']),
  awaiting_candidate: new Set(['reviewing_cast', 'awaiting_synth', 'submitting', 'synthesizing', 'failed', 'blocked', 'cancelled']),
  awaiting_synth: new Set(['draft', 'reviewing_cast', 'submitting', 'synthesizing', 'unknown', 'failed', 'blocked', 'cancelled']),
  unknown: new Set(['submitting', 'awaiting_candidate', 'synthesizing', 'failed', 'blocked', 'cancelled']),
  failed: new Set(['draft', 'submitting', 'awaiting_synth', 'reviewing_cast', 'cancelled']),
  blocked: new Set(['draft', 'submitting', 'awaiting_synth', 'reviewing_cast', 'cancelled']),
  synthesizing: new Set(['done', 'failed', 'cancelled']),
  done: new Set(),
  cancelled: new Set(),
})

export const EDITABLE_PHASES = new Set(['draft', 'reviewing_cast', 'failed', 'blocked'])
const TERMINAL_PHASES = new Set(['done', 'cancelled'])
const ALLOWED_PATCH_KEYS = new Set(['mode', 'engine', 'editorialProvider', 'scriptChoice', 'audioChoice', 'listenChoice'])
const BUSINESS_CODE_RE = /^[A-Z][A-Z0-9_]+$/u
const UNKNOWN_CODES = new Set(['SERVICE_UNAVAILABLE', 'TIMEOUT', 'NETWORK', 'OPERATION_PENDING'])

function defaultMakeId() {
  return crypto.randomUUID()
}

function makeRedoSalt(makeId) {
  return String(makeId()).replace(/-/gu, '').slice(0, 24)
}

export function normalizeReadingChoice(choice) {
  if (choice === null || choice === undefined) return null
  if (typeof choice !== 'object') return undefined
  if (choice.clearOverride === true) return { clearOverride: true }
  if (typeof choice.engine === 'string' && choice.engine.trim() && typeof choice.voiceId === 'string' && choice.voiceId.trim()) {
    return { engine: choice.engine.trim(), voiceId: choice.voiceId.trim() }
  }
  return undefined
}

export function readingChoiceFingerprint(choice) {
  const norm = normalizeReadingChoice(choice)
  if (!norm) return ''
  if (norm.clearOverride) return 'auto'
  return `${norm.engine}:${norm.voiceId}`
}

export function canTransition(from, to) {
  const allowed = TRANSITIONS[from]
  return Boolean(allowed && allowed.has(to))
}

export function transition(continuation, to, extra = {}) {
  if (!continuation || !canTransition(continuation.phase, to)) return continuation
  return { ...continuation, ...extra, phase: to }
}

export function isEditableContinuation(continuation) {
  return Boolean(continuation && EDITABLE_PHASES.has(continuation.phase))
}

export function isTerminalContinuation(continuation) {
  if (!continuation) return true
  if (TERMINAL_PHASES.has(continuation.phase)) return true
  if (typeof continuation.synthesisJobId === 'string' && continuation.synthesisJobId) return true
  return false
}

export function beginContinuationAttempt(continuation, makeId = defaultMakeId) {
  if (!continuation) return continuation
  const nextSeq = (Number.isSafeInteger(continuation.attemptSeq) ? continuation.attemptSeq : 0) + 1
  return {
    ...continuation,
    attemptSeq: nextSeq,
    attemptToken: makeId(),
  }
}

export function ownsContinuationAttempt(current, continuationId, attemptToken) {
  if (!current || !continuationId) return false
  if (current.id !== continuationId) return false
  if (attemptToken && current.attemptToken !== attemptToken) return false
  return !TERMINAL_PHASES.has(current.phase)
}

export function createContinuation({ chapter, options = {}, makeId = defaultMakeId } = {}) {
  const mode = options?.mode === 'reading' ? 'reading' : 'multi'
  const engine = typeof options?.engine === 'string' && options.engine.trim()
    ? options.engine.trim()
    : (typeof chapter?.bookDefaultEngine === 'string' && chapter.bookDefaultEngine.trim()
        ? chapter.bookDefaultEngine.trim()
        : 'edge')
  const editorialProvider = typeof options?.editorialProvider === 'string' && options.editorialProvider.trim()
    ? options.editorialProvider.trim()
    : (typeof chapter?.bookEditorialProvider === 'string' && chapter.bookEditorialProvider.trim()
        ? chapter.bookEditorialProvider.trim()
        : null)
  return {
    id: makeId(),
    chapterId: chapter?.id ?? '',
    bookId: chapter?.book ?? '',
    mode,
    engine,
    editorialProvider,
    scriptChoice: 'keep',
    audioChoice: 'diff',
    listenChoice: 'newWhenReady',
    redoSalt: null,
    oldJobId: chapter?.playbackJob?.id ?? null,
    oldRev: Number.isSafeInteger(chapter?.playbackJob?.rev)
      ? chapter.playbackJob.rev
      : (Number.isSafeInteger(chapter?.rev) ? chapter.rev : null),
    roleDraftChoices: [],
    readingDraftChoice: null,
    committedReadingFingerprint: null,
    castOpId: makeId(),
    startOpId: makeId(),
    readingOpId: makeId(),
    readingDone: false,
    castCommitted: false,
    submitAttempted: false,
    editorialReady: false,
    pendingOpKey: null,
    pendingOpId: null,
    pendingStage: null,
    castJobId: null,
    candidateMode: false,
    ignoreVersionId: null,
    autoAdopt: false,
    synthesisJobId: null,
    attemptSeq: 0,
    attemptToken: null,
    lastError: null,
    blockedReason: null,
    phase: 'draft',
    jobIds: [],
  }
}

export function patchDraft(continuation, patch = {}, makeId = defaultMakeId) {
  if (!continuation || !EDITABLE_PHASES.has(continuation.phase)) return continuation
  if (!patch || typeof patch !== 'object') return continuation
  const next = { ...continuation }
  let changed = false
  let affectsSubmission = false
  for (const key of Object.keys(patch)) {
    if (!ALLOWED_PATCH_KEYS.has(key)) continue
    let value = patch[key]
    if (key === 'mode') value = value === 'reading' ? 'reading' : 'multi'
    else if (key === 'scriptChoice') value = value === 'recast' ? 'recast' : 'keep'
    else if (key === 'audioChoice') value = value === 'all' ? 'all' : 'diff'
    else if (key === 'listenChoice') value = value === 'background' ? 'background' : 'newWhenReady'
    else if (key === 'editorialProvider') {
      if (value !== null && (typeof value !== 'string' || !value.trim())) continue
      value = typeof value === 'string' ? value.trim() : null
    } else if (key === 'engine' && (typeof value !== 'string' || !value.trim())) continue
    if (typeof value === 'string' && key === 'engine') value = value.trim()
    if (next[key] === value) continue
    next[key] = value
    changed = true
    if (key !== 'listenChoice') affectsSubmission = true
  }
  if (!changed) return continuation
  if (next.mode === 'reading' && next.scriptChoice !== 'keep') next.scriptChoice = 'keep'
  if (next.scriptChoice === 'recast' && continuation.scriptChoice !== 'recast') next.editorialReady = false
  if (next.mode === 'multi' && next.scriptChoice === 'recast') next.redoSalt = null
  else if (next.audioChoice === 'all' && !next.redoSalt) next.redoSalt = makeRedoSalt(makeId)
  else if (next.audioChoice === 'diff' && next.redoSalt !== null) next.redoSalt = null
  if (next.submitAttempted && affectsSubmission && !next.pendingOpId) {
    next.castOpId = makeId()
    next.startOpId = makeId()
    next.submitAttempted = false
    next.lastError = null
    next.blockedReason = null
    if (next.phase === 'failed' || next.phase === 'blocked') next.phase = 'draft'
  }
  return next
}

export function setRoleDraft(continuation, roleId, choice, makeId = defaultMakeId) {
  if (!continuation || !EDITABLE_PHASES.has(continuation.phase)) return continuation
  if (typeof roleId !== 'string' || !roleId) return continuation
  const rest = (Array.isArray(continuation.roleDraftChoices) ? continuation.roleDraftChoices : [])
    .filter(item => item?.roleId !== roleId)
  let nextList = rest
  if (choice !== null && choice !== undefined) {
    if (choice.clearOverride) {
      nextList = [...rest, { roleId, clearOverride: true }]
    } else if (typeof choice.engine === 'string' && choice.engine.trim() && typeof choice.voiceId === 'string' && choice.voiceId.trim()) {
      nextList = [...rest, { roleId, engine: choice.engine.trim(), voiceId: choice.voiceId.trim() }]
    } else {
      return continuation
    }
  }
  const next = { ...continuation, roleDraftChoices: nextList }
  if (next.submitAttempted && !next.pendingOpId) {
    next.castOpId = makeId()
    next.startOpId = makeId()
    next.submitAttempted = false
    next.lastError = null
    next.blockedReason = null
    if (next.phase === 'failed' || next.phase === 'blocked') next.phase = 'draft'
  }
  return next
}

export function setReadingDraft(continuation, choice, makeId = defaultMakeId) {
  if (!continuation || !EDITABLE_PHASES.has(continuation.phase)) return continuation
  const nextChoice = normalizeReadingChoice(choice)
  if (nextChoice === undefined) return continuation
  const prevFp = readingChoiceFingerprint(continuation.readingDraftChoice)
  const nextFp = readingChoiceFingerprint(nextChoice)
  const committedFp = typeof continuation.committedReadingFingerprint === 'string'
    ? continuation.committedReadingFingerprint
    : null
  const stillCommitted = Boolean(
    continuation.readingDone
    && committedFp !== null
    && nextFp === committedFp
    && nextFp !== '',
  )
  const next = {
    ...continuation,
    readingDraftChoice: nextChoice,
    readingDone: stillCommitted,
  }
  if (!stillCommitted && (nextFp !== prevFp || !continuation.readingOpId)) {
    next.readingOpId = makeId()
  }
  if (next.submitAttempted && nextFp !== prevFp && !next.pendingOpId) {
    next.castOpId = makeId()
    next.startOpId = makeId()
    next.submitAttempted = false
    next.lastError = null
    next.blockedReason = null
    if (next.phase === 'failed' || next.phase === 'blocked') next.phase = 'draft'
  }
  return next
}

export function markContinuationUnknown(continuation, { operationId = null, key = null, stage = null, lastError = 'OPERATION_PENDING' } = {}) {
  if (!continuation) return continuation
  return transition(continuation, 'unknown', {
    submitAttempted: true,
    pendingOpId: operationId || continuation.pendingOpId || null,
    pendingOpKey: key || continuation.pendingOpKey || null,
    pendingStage: stage || continuation.pendingStage || null,
    lastError,
  })
}

export function clearContinuationUnknown(continuation) {
  if (!continuation) return continuation
  return {
    ...continuation,
    pendingOpId: null,
    pendingOpKey: null,
    pendingStage: null,
  }
}

export function markReadingCommitted(continuation, choice) {
  if (!continuation) return continuation
  const fp = readingChoiceFingerprint(choice)
  if (!fp) return continuation
  return {
    ...continuation,
    readingDone: true,
    committedReadingFingerprint: fp,
  }
}

export function filterValidRoleDraftChoices(draftChoices, reviewRoles) {
  const list = Array.isArray(draftChoices) ? draftChoices : []
  if (!list.length) return { validChoices: [], droppedRoleIds: [] }
  const validIds = new Set(
    (Array.isArray(reviewRoles) ? reviewRoles : [])
      .map(item => item?.roleId ?? item?.id ?? '')
      .filter(Boolean),
  )
  if (!validIds.size) return { validChoices: list, droppedRoleIds: [] }
  const validChoices = []
  const droppedRoleIds = []
  for (const item of list) {
    if (!item?.roleId) continue
    if (validIds.has(item.roleId)) validChoices.push(item)
    else droppedRoleIds.push(item.roleId)
  }
  return { validChoices, droppedRoleIds }
}

export function hasSameModeCompleteAudio(chapter, mode) {
  const parts = Array.isArray(chapter?.media) ? chapter.media : []
  const targetMode = mode === 'reading' ? 'reading' : 'multi'
  return Boolean(
    chapter?.playbackJob?.mode === targetMode
    && parts.length > 0
    && parts.every(p => p?.ready)
    && !chapter?.playbackJob?.open,
  )
}

export function normalizeContinuationForChapter(continuation, chapter) {
  if (!continuation) return continuation
  const allowAll = continuation.audioChoice === 'all'
    && !(continuation.mode === 'multi' && continuation.scriptChoice === 'recast')
    && hasSameModeCompleteAudio(chapter, continuation.mode)
  if (!allowAll && (continuation.audioChoice === 'all' || continuation.redoSalt !== null)) {
    return { ...continuation, audioChoice: 'diff', redoSalt: null }
  }
  return continuation
}

export function wantsAutoListen(continuation) {
  return continuation?.listenChoice === 'newWhenReady'
}

export function toCastConfirmPayload(continuation, review, costConfirmation = null) {
  const useRedoSalt = continuation.audioChoice === 'all'
    && !(continuation.mode === 'multi' && continuation.scriptChoice === 'recast')
    && continuation.redoSalt
  return {
    chapter: continuation.chapterId,
    bookId: continuation.bookId,
    engine: review.engine,
    mode: 'multi',
    base: review.base,
    reviewSig: review.reviewSig,
    effectivePlanSig: review.effectivePlanSig,
    operationId: continuation.castOpId,
    startOperationId: continuation.startOpId,
    draftChoices: Array.isArray(continuation.roleDraftChoices) ? continuation.roleDraftChoices : [],
    ...(useRedoSalt ? { redoSalt: useRedoSalt, reuse: false } : {}),
    listen: wantsAutoListen(continuation),
    ...(costConfirmation ? { costConfirmation } : {}),
  }
}

export function hasChapterAnyOldAudio(chapter) {
  if (!chapter || typeof chapter !== 'object') return false
  if (chapter.hasAudio === true) return true
  if (Array.isArray(chapter.media) && chapter.media.some(p => p?.ready)) return true
  if (typeof chapter.playbackJob?.id === 'string' && chapter.playbackJob.id && chapter.playbackJob.state === 'completed') return true
  if (typeof chapter.previousComplete?.id === 'string' && chapter.previousComplete.id) return true
  if (typeof chapter.newerComplete?.id === 'string' && chapter.newerComplete.id) return true
  if (typeof chapter.alternateComplete?.id === 'string' && chapter.alternateComplete.id) return true
  if (typeof chapter.cachedModes?.reading?.jobId === 'string' && chapter.cachedModes.reading.jobId) return true
  if (typeof chapter.cachedModes?.multi?.jobId === 'string' && chapter.cachedModes.multi.jobId) return true
  if (Number.isFinite(chapter.takeCount) && chapter.takeCount > 0) return true
  return false
}

export function isReplacementAudioChoice(continuation) {
  return Boolean(
    continuation
    && continuation.audioChoice === 'all'
    && !(continuation.mode === 'multi' && continuation.scriptChoice === 'recast'),
  )
}

export function toReplacementPreparePayload(continuation, extra = {}) {
  const mode = continuation?.mode === 'reading' ? 'reading' : 'multi'
  const roleDraftChoices = Array.isArray(extra.roleDraftChoices)
    ? extra.roleDraftChoices
    : (Array.isArray(continuation?.roleDraftChoices) ? continuation.roleDraftChoices : [])
  return {
    chapters: [continuation.chapterId],
    replacement: true,
    mode,
    engine: continuation.engine,
    operationId: extra.operationId ?? continuation.startOpId,
    ...(extra.candidateVersionId ? { candidateVersionId: extra.candidateVersionId } : {}),
    ...(extra.candidateVersionId && roleDraftChoices.length ? { roleDraftChoices } : {}),
    ...(extra.forceOverwriteEdits === true ? { forceOverwriteEdits: true } : {}),
    ...(extra.presetId ? { presetId: extra.presetId } : {}),
  }
}

export function toReplacementStartPayload(
  continuation,
  prepared,
  {
    operationId = null,
    clearAudioConfirmed = false,
    costConfirmation = null,
    candidateReviewConfirmation = null,
    roleDraftChoices = null,
    allowCancelPaused = 'safe-synth',
    confirmedPausedJobIds = null,
    confirmedPausedJobs = null,
    candidateVersionId = null,
    forceOverwriteEdits = false,
    presetId = null,
    focusStart = undefined,
  } = {},
) {
  const rep = prepared?.replacement
  const oldSnap = rep?.oldAudioSnapshot ?? {}
  const drafts = Array.isArray(roleDraftChoices)
    ? roleDraftChoices
    : (Array.isArray(continuation?.roleDraftChoices) ? continuation.roleDraftChoices : [])
  return {
    action: 'start',
    replacement: true,
    chapters: [continuation.chapterId],
    mode: rep?.mode ?? (continuation?.mode === 'reading' ? 'reading' : 'multi'),
    engine: rep?.engine ?? continuation.engine,
    operationId: operationId ?? prepared?.costPlan?.operationId ?? continuation.startOpId,
    base: rep?.base,
    expectedTargetPlanDigest: rep?.targetPlanDigest ?? null,
    oldAudioAuthorization: {
      confirmed: Boolean(clearAudioConfirmed),
      hasOldAudio: Boolean(oldSnap.hasOldAudio),
      scopeDigest: typeof oldSnap.scopeDigest === 'string' ? oldSnap.scopeDigest : '',
      audioClearedAt: Number.isSafeInteger(oldSnap.audioClearedAt) ? oldSnap.audioClearedAt : 0,
    },
    allowCancelPaused,
    ...(Array.isArray(confirmedPausedJobIds) ? { confirmedPausedJobIds } : {}),
    ...(Array.isArray(confirmedPausedJobs) ? { confirmedPausedJobs } : {}),
    ...(candidateVersionId ? { candidateVersionId } : {}),
    ...(candidateVersionId && drafts.length ? { roleDraftChoices: drafts } : {}),
    ...(candidateReviewConfirmation ? { candidateReviewConfirmation } : {}),
    ...(forceOverwriteEdits === true ? { forceOverwriteEdits: true } : {}),
    ...(presetId ? { presetId } : {}),
    ...(Number.isSafeInteger(focusStart) && focusStart >= 0 ? { focusStart } : {}),
    ...(costConfirmation ? { costConfirmation } : {}),
  }
}

export function isUnknownSubmitError(err) {
  if (!err) return true
  if (Number.isFinite(err?.status) && err.status >= 500) return true
  const message = typeof err?.message === 'string' ? err.message.trim() : ''
  if (!message || !BUSINESS_CODE_RE.test(message)) return true
  return UNKNOWN_CODES.has(message)
}
