/**
 * 制作现场三态生命周期（auto | open | closed），按 chapterId + opId 记忆。
 * 新任务一律重置为 auto；手动展开/收起在当前任务结束前始终优先。
 */
export function resolveLiveState({
  saved = null,
  opId = null,
  hasAudio = false,
  hasCompleteAudio = false,
  isDifferentFromPlayback = false,
  hasPlayableReady = false,
  isPlayingThisChapter = false,
  needsAttention = false,
} = {}) {
  if (!opId) {
    return { mode: 'auto', open: false, autoFoldedOpId: null, autoAlertOpId: null }
  }
  const sameOp = saved?.liveOpId === opId
  const mode = sameOp && (saved?.liveMode === 'open' || saved?.liveMode === 'closed' || saved?.liveMode === 'auto')
    ? saved.liveMode
    : 'auto'
  let autoFoldedOpId = sameOp ? (saved?.autoFoldedOpId ?? null) : null
  let autoAlertOpId = sameOp ? (saved?.autoAlertOpId ?? null) : null

  if (mode === 'open') {
    return { mode, open: true, autoFoldedOpId, autoAlertOpId }
  }
  if (mode === 'closed') {
    if (needsAttention && autoAlertOpId !== opId) {
      autoAlertOpId = opId
      return { mode, open: true, autoFoldedOpId, autoAlertOpId }
    }
    return { mode, open: false, autoFoldedOpId, autoAlertOpId }
  }
  // mode === 'auto'：发生异常/缺口时保持展开（用户未手动收起前不自动折回）
  if (needsAttention) {
    autoAlertOpId = opId
    return { mode, open: true, autoFoldedOpId, autoAlertOpId }
  }
  if (hasCompleteAudio || (hasAudio && isDifferentFromPlayback)) {
    return { mode, open: false, autoFoldedOpId, autoAlertOpId }
  }
  if (autoFoldedOpId === opId) {
    return { mode, open: false, autoFoldedOpId, autoAlertOpId }
  }
  if (hasPlayableReady || isPlayingThisChapter) {
    autoFoldedOpId = opId
    return { mode, open: false, autoFoldedOpId, autoAlertOpId }
  }
  return { mode, open: true, autoFoldedOpId, autoAlertOpId }
}

/**
 * 展开/收起制作现场后的阅读锚点五场景滚动补偿计算。
 */
export function computeAnchorScrollCompensation({
  beforeTop,
  afterTop,
  scrollTop,
  anchorVisible = false,
  userScrolled = false,
  reducedMotion = false,
} = {}) {
  if (userScrolled) return { scrollTop: null, reason: 'user_scrolled' }
  if (!anchorVisible) return { scrollTop: null, reason: 'anchor_invisible' }
  if (!Number.isFinite(beforeTop) || !Number.isFinite(afterTop) || !Number.isFinite(scrollTop)) {
    return { scrollTop: null, reason: 'invalid' }
  }
  const delta = afterTop - beforeTop
  if (scrollTop > 0) {
    return {
      scrollTop: Math.max(0, scrollTop + delta),
      delta,
      reason: reducedMotion ? 'reduced_motion_compensated' : 'compensated',
    }
  }
  return {
    scrollTop: 0,
    delta,
    revealCurrentLine: true,
    reason: 'at_top_reveal',
  }
}
