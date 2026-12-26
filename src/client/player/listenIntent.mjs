/**
 * 会话级自动起播意图追踪器（绝不持久化到 localStorage / SQLite，刷新天然清零）。
 * 使用单调递增 generation 作为取消令牌，防止迟到入队响应、切章或取消后误复活播放。
 */
export function createListenIntentTracker() {
  let seq = 0
  let current = null

  const snapshot = () => (current ? { ...current } : null)

  return {
    arm({ chapterId, start = 0, wantsListen = true, allowSwitchChapter = false } = {}) {
      if (typeof chapterId !== 'string' || !chapterId) {
        seq += 1
        current = null
        return null
      }
      seq += 1
      current = {
        chapterId,
        generation: seq,
        jobId: null,
        wantsListen: Boolean(wantsListen),
        allowSwitchChapter: Boolean(allowSwitchChapter),
        start: Number.isFinite(start) && start > 0 ? Math.trunc(start) : 0,
        phase: 'armed',
      }
      return seq
    },

    bindJob(generation, jobId) {
      if (
        !current
        || current.phase !== 'armed'
        || current.generation !== generation
        || typeof jobId !== 'string'
        || !jobId
      ) {
        return false
      }
      current = { ...current, jobId, phase: 'bound' }
      return true
    },

    setWantsListen(next, generation = null) {
      if (!current || (current.phase !== 'armed' && current.phase !== 'bound')) return null
      if (generation !== null && current.generation !== generation) return snapshot()
      current = { ...current, wantsListen: Boolean(next) }
      return snapshot()
    },

    cancel() {
      seq += 1
      current = null
    },

    get() {
      return snapshot()
    },

    markConsumed(generation) {
      if (!current || current.generation !== generation) return false
      current = null
      return true
    },
  }
}

/**
 * 判定当前绑定意图是否满足真实可起播条件（严格匹配 jobId，严禁抢播别章/显式 pin/失败或 partial）。
 */
export function evaluateListenIntent({ intent, view, playerSnap } = {}) {
  if (!intent || intent.phase !== 'bound' || !intent.jobId || !intent.wantsListen) {
    return { action: 'noop' }
  }
  if (!view || view.id !== intent.chapterId) {
    return { action: 'noop' }
  }
  const op = view.operation
  if (
    op
    && op.id === intent.jobId
    && (op.state === 'cancelled' || op.state === 'partial' || (op.state === 'paused' && Boolean(op.error)))
  ) {
    return { action: 'cancel' }
  }
  const hasExplicitPin = Boolean(view.playback?.pinnedAt || view.playback?.pinMode === 'explicit')
  if (hasExplicitPin && view.playbackJob?.id !== intent.jobId) {
    return { action: 'cancel' }
  }
  const otherChapterPlaying = Boolean(
    playerSnap?.chapter
    && playerSnap.chapter !== view.id
    && (playerSnap.phase === 'playing' || playerSnap.phase === 'buffering'),
  )
  if (otherChapterPlaying && !intent.allowSwitchChapter) {
    return { action: 'wait' }
  }
  if (view.playbackStale || view.playbackJob?.id !== intent.jobId || playerSnap?.job !== intent.jobId) {
    return { action: 'wait' }
  }
  const parts = Array.isArray(view.media) ? view.media : []
  const n = intent.start > 0
    ? parts.findIndex(part => Number.isFinite(part?.end) && part.end > intent.start)
    : 0
  if (n >= 0 && parts[n]?.ready === true) {
    return { action: 'consume', n }
  }
  return { action: 'wait' }
}
