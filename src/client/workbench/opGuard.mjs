// 按章节维护单调递增的操作世代，并校验异步响应是否仍属于当前章节与当前请求。

export function createOpGenTracker() {
  const map = new Map()
  return {
    current(chapterId) {
      if (!chapterId) return 0
      return map.get(chapterId) ?? 0
    },
    next(chapterId) {
      if (!chapterId) return 0
      const value = (map.get(chapterId) ?? 0) + 1
      map.set(chapterId, value)
      return value
    },
    invalidate(chapterId) {
      if (!chapterId) return 0
      const value = (map.get(chapterId) ?? 0) + 1
      map.set(chapterId, value)
      return value
    },
    isStale(chapterId, generation) {
      if (!chapterId) return false
      return (map.get(chapterId) ?? 0) !== generation
    },
  }
}

export function isStaleOp({ alive = true, currentChapterId = null, targetChapterId = null, currentGen = 0, opGen = 0 } = {}) {
  if (!alive) return true
  if (!targetChapterId) return false
  if (currentChapterId !== targetChapterId) return true
  return currentGen !== opGen
}

export function matchesExpectedJob(fresh, expectedJobId) {
  if (!expectedJobId) return false
  return fresh?.playbackJob?.id === expectedJobId
}
