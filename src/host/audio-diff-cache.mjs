// 宿主内存 LRU（上限 256 项）：chapterProjection 仅 O(1) 读取，严禁联网/分词/写盘。
const AUDIO_DIFF_LRU_LIMIT = 256
const audioDiffCache = new Map()

function audioDiffCacheKey({
  chapterId,
  rev,
  rolesRev,
  settingsRev,
  catalogEpoch,
  engine,
  mode,
  playableJobId,
  baselineJobId = null,
  audioClearedAt = 0,
  redoSalt = null,
}) {
  return [
    chapterId,
    rev ?? '',
    rolesRev ?? '',
    settingsRev ?? '',
    catalogEpoch ?? 0,
    engine ?? '',
    mode ?? '',
    playableJobId ?? '',
    baselineJobId ?? '',
    audioClearedAt ?? 0,
    redoSalt ?? '',
  ].join('|')
}

export function getCachedAudioDiff(params) {
  const key = audioDiffCacheKey(params)
  const hit = audioDiffCache.get(key)
  if (!hit) return null
  audioDiffCache.delete(key)
  audioDiffCache.set(key, hit)
  return hit
}

export function setCachedAudioDiff(params, entry) {
  const key = audioDiffCacheKey(params)
  if (audioDiffCache.has(key)) audioDiffCache.delete(key)
  else if (audioDiffCache.size >= AUDIO_DIFF_LRU_LIMIT) {
    const oldest = audioDiffCache.keys().next().value
    if (oldest !== undefined) audioDiffCache.delete(oldest)
  }
  audioDiffCache.set(key, entry)
  return entry
}

export function invalidateAudioDiffCache(chapterId = null) {
  if (!chapterId) { audioDiffCache.clear(); return }
  const prefix = chapterId + '|'
  for (const key of audioDiffCache.keys()) {
    if (key.startsWith(prefix)) audioDiffCache.delete(key)
  }
}
