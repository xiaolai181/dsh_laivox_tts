// 整章重新制作采用独立版本标识生成新音频 key，确保旧版音轨字节不被覆写。

const SAFE_SALT = /^[A-Za-z0-9_-]{1,64}$/

export function normalizeRedoSalt(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || !SAFE_SALT.test(trimmed)) return null
  return trimmed
}

export function resolveAudioClearedAt(playback) {
  const value = playback?.audioClearedAt
  return Number.isSafeInteger(value) && value > 0 ? value : 0
}

export function isJobAfterAudioClear(job, audioClearedAt) {
  if (!audioClearedAt) return true
  if (!job || typeof job !== 'object') return false
  const created = Number.isFinite(job.created) ? job.created : 0
  const finished = Number.isFinite(job.completed_at) ? job.completed_at : created
  return created > audioClearedAt && finished > audioClearedAt
}

export function normalizePlanRanges(ranges) {
  if (!Array.isArray(ranges) || !ranges.length) return null
  const clean = []
  for (const r of ranges) {
    if (!Number.isSafeInteger(r?.start) || !Number.isSafeInteger(r?.end) || r.end <= r.start || r.start < 0) continue
    clean.push({ start: r.start, end: r.end })
  }
  if (!clean.length) return null
  clean.sort((a, b) => a.start - b.start || a.end - b.end)
  const merged = []
  for (const item of clean) {
    const last = merged.at(-1)
    if (last && item.start <= last.end) last.end = Math.max(last.end, item.end)
    else merged.push(item)
  }
  return merged
}

export function coversFullChapterText(ranges, textLength) {
  if (!Array.isArray(ranges) || !ranges.length || !Number.isFinite(textLength) || textLength <= 0) return false
  const merged = normalizePlanRanges(ranges)
  if (!merged?.length) return false
  return merged[0].start === 0 && merged[0].end >= textLength
}

export function isIndependentFullRedo(input, textLength) {
  const salt = normalizeRedoSalt(input?.redoSalt)
  if (!salt || input?.reuse !== false || input?.partIds?.length) return false
  const scoped = normalizePlanRanges(input?.ranges ?? (input?.only ? [input.only] : null))
  return !scoped?.length || coversFullChapterText(scoped, textLength)
}

/**
 * 解析本次期望规划或任务应继承的重做版本标识：
 * 显式传入 > 当前可播放音轨（受 pin 影响）且同模式 > cachedModeJobs 同模式缓存轨 > null。
 */
export async function resolveRedoSalt({
  library,
  chapterId,
  mode = 'multi',
  explicitSalt = null,
  playableJob = undefined,
  cachedModes = undefined,
} = {}) {
  const explicit = normalizeRedoSalt(explicitSalt)
  if (explicit) return explicit
  if (!chapterId || !library) return null
  const targetMode = mode === 'reading' ? 'reading' : 'multi'

  let playable = playableJob
  if (playable === undefined) {
    const header = await library.chapterHeader?.(chapterId).catch(() => null)
    const playback = typeof header?.playback === 'string'
      ? (() => { try { return JSON.parse(header.playback) } catch { return null } })()
      : (header?.playback ?? null)
    const clearedAt = resolveAudioClearedAt(playback)
    const pinnedId = (playback?.pinMode === 'explicit' || Number.isFinite(playback?.pinnedAt))
      ? (playback?.pinnedJob || playback?.job)
      : playback?.job
    if (pinnedId) {
      const candidate = await library.job?.(pinnedId).catch(() => null)
      if (candidate?.chapter === chapterId && isJobAfterAudioClear(candidate, clearedAt)) {
        playable = candidate
      }
    }
    if (!playable) {
      const latest = await library.latestCompleteAudioJob?.(chapterId).catch(() => null)
      if (latest && isJobAfterAudioClear(latest, clearedAt)) playable = latest
    }
  }
  if (playable?.spec?.mode === targetMode) {
    return normalizeRedoSalt(playable.spec.redoSalt)
  }

  const cached = cachedModes !== undefined
    ? cachedModes
    : (typeof library.cachedModeJobs === 'function' ? await library.cachedModeJobs(chapterId).catch(() => null) : null)
  const modeHit = cached?.[targetMode]
  const fromCached = normalizeRedoSalt(modeHit?.redoSalt)
  if (fromCached) return fromCached
  if (modeHit?.jobId && typeof library.job === 'function') {
    const jobRow = await library.job(modeHit.jobId).catch(() => null)
    const fromJob = normalizeRedoSalt(jobRow?.spec?.redoSalt)
    if (fromJob) return fromJob
  }
  return null
}
