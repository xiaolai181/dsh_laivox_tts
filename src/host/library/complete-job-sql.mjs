// Newest finished generate job at any revision: the plan is closed and every
// part has audio. Shared by latestCompleteAudioJob and stale-audio cleanup so
// the two cannot drift.
export const completeAudioJobWhere = `j.chapter=? AND json_extract(j.spec,'$.purpose')='generate'
  AND j.state<>'cancelled' AND json_extract(j.progress,'$.partsOpen') IS NOT 1
  AND json_array_length(j.progress,'$.parts')>0
  AND NOT EXISTS (SELECT 1 FROM json_each(j.progress,'$.parts') p
    WHERE NOT EXISTS (SELECT 1 FROM audio a WHERE a.chapter=j.chapter AND a.key=json_extract(p.value,'$.key')))`

export const completeJobOrder = 'coalesce(j.completed_at, j.created) DESC, j.created DESC, j.rowid DESC'

export const latestCompleteAudioJobSQL = `SELECT j.* FROM jobs j WHERE ${completeAudioJobWhere}
  ORDER BY ${completeJobOrder} LIMIT 1`

export function normalizeBaselineMode(raw) {
  return raw === 'reading' || raw === 'multi' ? raw : null
}

// Unified whole-chapter complete baseline eligibility predicate shared by
// chapter list, chapter detail/plan, cached mode lookup and worker checks.
// clearedAtExpr, when provided, must be a bind-free SQL expression (e.g.
// json_extract(c.playback,'$.audioClearedAt')).
export function buildCompleteBaselineWhere(jobAlias = 'j', {
  chapterExpr = '?',
  modeExpr = null,
  clearedAtExpr = null,
  allowVoiceUpdateOnly = false,
} = {}) {
  const j = jobAlias
  const wholeChapterGuard = allowVoiceUpdateOnly
    ? `(coalesce(json_extract(${j}.spec,'$.voiceUpdateOnly'), 0) = 1
        OR ((json_extract(${j}.spec,'$.only') IS NULL OR json_extract(${j}.spec,'$.only')=0)
          AND coalesce(json_array_length(${j}.spec,'$.ranges'), 0) = 0
          AND coalesce(json_array_length(${j}.spec,'$.partIds'), 0) = 0
          AND coalesce(json_array_length(${j}.progress,'$.ranges'), 0) = 0
          AND coalesce(json_array_length(${j}.progress,'$.partIds'), 0) = 0))`
    : `(json_extract(${j}.spec,'$.only') IS NULL OR json_extract(${j}.spec,'$.only')=0)
      AND coalesce(json_array_length(${j}.spec,'$.ranges'), 0) = 0
      AND coalesce(json_array_length(${j}.spec,'$.partIds'), 0) = 0
      AND coalesce(json_array_length(${j}.progress,'$.ranges'), 0) = 0
      AND coalesce(json_array_length(${j}.progress,'$.partIds'), 0) = 0`

  const clauses = [
    `${j}.chapter=${chapterExpr}`,
    `json_extract(${j}.spec,'$.purpose')='generate'`,
    `${j}.state='completed'`,
    modeExpr
      ? `json_extract(${j}.spec,'$.mode')=${modeExpr}`
      : `json_extract(${j}.spec,'$.mode') IN ('reading','multi')`,
    `coalesce(json_extract(${j}.progress,'$.partsOpen'), 0) = 0`,
    `coalesce(json_extract(${j}.progress,'$.partial'), 0) = 0`,
    `coalesce(json_extract(${j}.spec,'$.retake'), 0) = 0`,
    wholeChapterGuard,
    `json_type(${j}.progress,'$.parts')='array'`,
    `json_array_length(${j}.progress,'$.parts')>0`,
    `NOT EXISTS (SELECT 1 FROM json_each(${j}.progress,'$.parts') p
      WHERE json_type(p.value,'$.key')<>'text'
        OR length(trim(json_extract(p.value,'$.key')))=0
        OR NOT EXISTS (SELECT 1 FROM audio a WHERE a.chapter=${j}.chapter AND a.key=json_extract(p.value,'$.key')))`,
  ]
  if (clearedAtExpr) {
    clauses.push(`(coalesce(CASE WHEN typeof(${clearedAtExpr}) IN ('integer','real') AND ${clearedAtExpr} > 0 THEN ${clearedAtExpr} ELSE 0 END, 0) = 0
      OR (${j}.created > ${clearedAtExpr} AND coalesce(${j}.completed_at, ${j}.created) > ${clearedAtExpr}))`)
  }
  return clauses.join('\n  AND ')
}

export function isCompleteBaselineJob(job, readyKeys, {
  chapterId = null,
  mode = null,
  audioClearedAt = 0,
  allowVoiceUpdateOnly = false,
} = {}) {
  if (!job || typeof job !== 'object') return false
  if (chapterId && job.chapter != null && job.chapter !== chapterId) return false
  if (job.state !== 'completed') return false
  const spec = typeof job.spec === 'string'
    ? (() => { try { return JSON.parse(job.spec) } catch { return null } })()
    : job.spec
  if (!spec || spec.purpose !== 'generate') return false
  const jobMode = normalizeBaselineMode(spec.mode)
  if (!jobMode) return false
  if (mode && jobMode !== mode) return false
  if (spec.retake === true || spec.retake === 1) return false
  const progress = typeof job.progress === 'string'
    ? (() => { try { return JSON.parse(job.progress) } catch { return null } })()
    : job.progress
  if (!progress || typeof progress !== 'object') return false
  if (progress.partsOpen === true || progress.partsOpen === 1) return false
  if (progress.partial === true || progress.partial === 1) return false
  const isVoiceUpdate = allowVoiceUpdateOnly && (spec.voiceUpdateOnly === true || spec.voiceUpdateOnly === 1)
  if (!isVoiceUpdate) {
    if (spec.only) return false
    if (Array.isArray(spec.ranges) && spec.ranges.length > 0) return false
    if (Array.isArray(spec.partIds) && spec.partIds.length > 0) return false
    if (Array.isArray(progress.ranges) && progress.ranges.length > 0) return false
    if (Array.isArray(progress.partIds) && progress.partIds.length > 0) return false
  }
  if (!Array.isArray(progress.parts) || progress.parts.length === 0) return false
  if (Number.isSafeInteger(audioClearedAt) && audioClearedAt > 0) {
    const created = Number.isFinite(job.created) ? job.created : 0
    const finished = Number.isFinite(job.completed_at) ? job.completed_at : created
    if (!(created > audioClearedAt && finished > audioClearedAt)) return false
  }
  const hasKey = typeof readyKeys === 'function'
    ? readyKeys
    : (readyKeys instanceof Set ? key => readyKeys.has(key) : () => false)
  for (const part of progress.parts) {
    if (typeof part?.key !== 'string' || !part.key.trim()) return false
    if (!hasKey(part.key)) return false
  }
  return true
}
