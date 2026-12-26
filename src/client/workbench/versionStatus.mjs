import { translate as t } from '../i18n/locale.mjs'

// 统一推导收听页当前播放轨与进行中新版制作任务的关系，供状态条与播放器共享。
const ACTIVE_STATES = ['queued', 'running', 'paused']

function segmentIndexForChar(parts, charStart) {
  if (!Array.isArray(parts) || !parts.length) return -1
  if (!Number.isSafeInteger(charStart) || charStart <= 0) return 0
  const hit = parts.findIndex(part => Number.isFinite(part?.end) && part.end > charStart)
  return hit >= 0 ? hit : 0
}

export function extractOpLiveParts(operation) {
  const parts = operation?.live?.parts
  if (!Array.isArray(parts)) return []
  return parts.map((item, idx) => {
    if (Array.isArray(item)) {
      return { n: idx, start: item[0], end: item[1], ready: Boolean(item[2]) }
    }
    return { n: idx, start: item?.start ?? 0, end: item?.end ?? 0, ready: Boolean(item?.ready) }
  })
}

export function deriveVersionStatus({ chapter = null, snapshot = null, listenTarget = null } = {}) {
  const op = chapter?.operation ?? null
  const isGenOp = Boolean(op && (op.purpose ?? 'generate') === 'generate')
  const opActive = Boolean(isGenOp && ACTIVE_STATES.includes(op.state))
  const playbackJobId = chapter?.playbackJob?.id ?? null
  const opId = (opActive && op.id !== playbackJobId)
    ? op.id
    : (listenTarget?.jobId && (op?.id === listenTarget.jobId || playbackJobId === listenTarget.jobId) ? listenTarget.jobId : null)

  const sameChapter = Boolean(snapshot?.chapter && chapter?.id && snapshot.chapter === chapter.id)
  const snapJob = sameChapter ? snapshot?.job : null
  const otherChapterActive = Boolean(
    snapshot?.chapter && chapter?.id && snapshot.chapter !== chapter.id && ['playing', 'buffering'].includes(snapshot?.phase),
  )
  const playbackPhase = otherChapterActive
    ? 'other_chapter'
    : sameChapter && ['playing', 'buffering'].includes(snapshot?.phase)
      ? 'playing'
      : sameChapter && snapshot?.phase === 'paused'
        ? 'paused'
        : 'idle'
  const production = !isGenOp || !op
    ? 'none'
    : op.state === 'paused'
      ? 'paused'
      : ['queued', 'running'].includes(op.state)
        ? 'active'
        : op.state === 'completed'
          ? 'completed'
          : 'none'
  const switchable = {
    alternateId: chapter?.alternateComplete?.id ?? null,
    newerId: chapter?.newerComplete?.id ?? null,
  }

  if (!opId && !(opActive && isGenOp)) {
    const playing = sameChapter && snapJob ? 'current' : 'none'
    return {
      playing,
      selectedTrack: playing,
      playbackPhase,
      production,
      switchable,
      hasOldTrack: false,
      opId: null,
      done: 0,
      total: 0,
      targetReady: false,
      targetStart: 0,
      firstReadyStart: null,
      anyReady: false,
      completed: Boolean(op?.state === 'completed' && isGenOp),
      hasNewJob: false,
    }
  }

  const effectiveOpId = opId ?? op?.id ?? null
  const matchingOp = op && op.id === effectiveOpId ? op : null
  const done = matchingOp?.synthesis?.done ?? (Array.isArray(chapter?.media) && playbackJobId === effectiveOpId ? chapter.media.filter(p => p?.ready).length : 0)
  const total = matchingOp?.synthesis?.total ?? matchingOp?.total ?? (Array.isArray(chapter?.media) && playbackJobId === effectiveOpId ? chapter.media.length : 0)
  const completed = Boolean(matchingOp?.state === 'completed')

  const liveParts = extractOpLiveParts(matchingOp)
  const mediaParts = playbackJobId === effectiveOpId && Array.isArray(chapter?.media) && chapter.media.length
    ? chapter.media
    : liveParts
  const firstReadyPart = mediaParts.find(p => p?.ready)
  const anyReady = Boolean(firstReadyPart) || done > 0
  const firstReadyStart = firstReadyPart && Number.isSafeInteger(firstReadyPart.start) ? firstReadyPart.start : null

  const curSeg = sameChapter ? snapshot?.segments?.[snapshot?.n] : null
  const targetStart = Number.isSafeInteger(curSeg?.start) ? curSeg.start : 0
  const targetIdx = segmentIndexForChar(mediaParts, targetStart)
  const targetReady = Boolean(targetIdx >= 0 && mediaParts[targetIdx]?.ready)

  const hasOldTrack = Boolean(
    listenTarget?.oldJobId
    || (playbackJobId && effectiveOpId && playbackJobId !== effectiveOpId && chapter?.media?.some(p => p?.ready)),
  )

  let playing = 'none'
  if (sameChapter && snapJob) {
    if (effectiveOpId && snapJob === effectiveOpId && (hasOldTrack || Boolean(matchingOp && opActive))) {
      playing = hasOldTrack ? 'new' : 'current'
    } else if (effectiveOpId && snapJob !== effectiveOpId && hasOldTrack) {
      playing = 'old'
    } else {
      playing = 'current'
    }
  }

  return {
    playing,
    selectedTrack: playing,
    playbackPhase,
    production,
    switchable,
    hasOldTrack,
    opId: effectiveOpId,
    done,
    total,
    targetReady,
    targetStart,
    firstReadyStart,
    anyReady,
    completed,
    hasNewJob: Boolean(effectiveOpId && (hasOldTrack || matchingOp?.state !== 'completed')),
    oldJobId: listenTarget?.oldJobId ?? (playbackJobId && playbackJobId !== effectiveOpId ? playbackJobId : null),
  }
}

/**
 * 统一计算制作状态条左侧折叠摘要与右侧版本切换按钮，保证左右消费同一轨道真相源，
 * 与播放状态正交组合，避免出现「当前为旧版 + 切回旧版」自相矛盾。
 */
export function resolveLiveTrackPresentation({
  chapter = null,
  versionStatus = null,
  hasOldTrack = false,
  operationState = null,
  phaseKey = 'synthesizing',
  hasError = false,
  queued = false,
  verDone = 0,
  verTotal = 0,
  waitReason = null,
  liveCast = null,
  bannerPill = '',
  canListenNew = false,
  canReturnOld = false,
  translate = t,
} = {}) {
  const verPlaying = versionStatus?.playing ?? 'none'
  const opId = versionStatus?.opId ?? chapter?.operation?.id ?? null
  const activeTrack = verPlaying === 'new' || verPlaying === 'old'
    ? verPlaying
    : (hasOldTrack && opId && chapter?.playbackJob?.id === opId)
      ? 'new'
      : hasOldTrack
        ? 'old'
        : 'none'
  const isActivelyPlaying = versionStatus?.playbackPhase === 'playing'
  const revMismatch = waitReason === 'rev_mismatch'
  const noCommonBoundary = waitReason === 'no_common_boundary'
  const showReturnOld = Boolean(hasOldTrack && activeTrack === 'new' && canReturnOld)
  const showListenNewOld = Boolean(hasOldTrack && activeTrack === 'old' && versionStatus?.anyReady && canListenNew)

  let foldedSummary
  if (hasError) {
    foldedSummary = translate('已暂停 · 等待处理')
  } else if (operationState === 'paused') {
    if (activeTrack === 'new') {
      foldedSummary = isActivelyPlaying
        ? translate('正在收听新版 · 新版已暂停 {v1} / {v2}', { v1: verDone, v2: verTotal })
        : translate('当前为新版 · 新版已暂停 {v1} / {v2}', { v1: verDone, v2: verTotal })
    } else if (activeTrack === 'old') {
      foldedSummary = isActivelyPlaying
        ? translate('正在收听旧版 · 新版已暂停 {v1} / {v2}', { v1: verDone, v2: verTotal })
        : translate('当前为旧版 · 新版已暂停 {v1} / {v2}', { v1: verDone, v2: verTotal })
    } else {
      foldedSummary = translate('已暂停')
    }
  } else if (queued) {
    foldedSummary = translate('排队中')
  } else if (phaseKey === 'synthesizing' && verTotal > 0) {
    if (activeTrack === 'new') {
      foldedSummary = isActivelyPlaying
        ? translate('正在收听新版 · 仍在生成 {v1} / {v2}', { v1: verDone, v2: verTotal })
        : translate('当前为新版 · 仍在生成 {v1} / {v2}', { v1: verDone, v2: verTotal })
    } else if (noCommonBoundary) {
      foldedSummary = translate('新旧分段不同 · 新版 {v1} / {v2}，可手动切新版', { v1: verDone, v2: verTotal })
    } else if (activeTrack === 'old') {
      foldedSummary = isActivelyPlaying
        ? translate('正在收听旧版 · 新版 {v1} / {v2}', { v1: verDone, v2: verTotal })
        : translate('当前为旧版 · 新版 {v1} / {v2}', { v1: verDone, v2: verTotal })
    } else {
      foldedSummary = translate('新版制作中 {v1} / {v2}', { v1: verDone, v2: verTotal })
    }
  } else if (phaseKey === 'scripting' && liveCast) {
    foldedSummary = translate('编剧中 · 第 {v1} / {v2} 批', { v1: Math.min(liveCast.total, liveCast.done + 1), v2: liveCast.total })
  } else {
    foldedSummary = bannerPill
  }

  return {
    activeTrack,
    isActivelyPlaying,
    revMismatch,
    noCommonBoundary,
    showListenNewOld,
    showReturnOld,
    foldedSummary,
  }
}
