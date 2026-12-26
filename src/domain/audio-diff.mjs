import { createHash } from 'node:crypto'

/**
 * 确定性计算章节音轨计划签名，用于「保留当前音频（accepted_plan_sig）」
 * 及 0 字秒切（apply-cached-plan）的乐观并发校验。
 * 任一 plannedPart.key 变更或 playableJobId 变化都会产生新签名。
 */
export function computePlanSignature({ playableJobId = null, plannedParts = [] } = {}) {
  const keys = Array.isArray(plannedParts)
    ? plannedParts.map(part => (typeof part?.key === 'string' ? part.key : ''))
    : []
  const payload = `${String(playableJobId ?? '')}|${keys.join(',')}`
  return createHash('sha256').update(payload).digest('hex').slice(0, 32)
}

export function computePartsContentSignature(plannedParts = []) {
  const keys = Array.isArray(plannedParts)
    ? plannedParts.map(part => (typeof part?.key === 'string' ? part.key : ''))
    : []
  return 'parts:' + createHash('sha256').update(keys.join(',')).digest('hex').slice(0, 32)
}

/**
 * 确定性计算增量更新影响范围签名，绑定剧本/角色版本、模式、引擎、编剧来源及实际缺失集合。
 * 与 planSig 解耦：即使计划 key 集合未变，只要实际缺失片段或字符数变化，impactSig 必然改变。
 */
export function computeImpactSignature({
  chapterRev = null,
  rolesRev = null,
  mode = 'multi',
  engine = '',
  provider = '',
  missingKeys = [],
  missingChars = 0,
  voiceUpdateOnly = false,
} = {}) {
  const keys = Array.isArray(missingKeys)
    ? [...new Set(missingKeys.filter(k => typeof k === 'string' && k))].sort()
    : []
  const payload = JSON.stringify({
    r: chapterRev ?? null,
    rr: rolesRev ?? null,
    m: mode ?? 'multi',
    e: engine ?? '',
    p: provider ?? '',
    c: Number.isFinite(missingChars) ? missingChars : 0,
    v: Boolean(voiceUpdateOnly),
    k: keys,
  })
  return createHash('sha256').update(payload).digest('hex').slice(0, 32)
}

function normalizeRanges(ranges) {
  const list = []
  for (const range of ranges ?? []) {
    if (!Number.isSafeInteger(range?.start) || !Number.isSafeInteger(range?.end) || range.end <= range.start) continue
    list.push({ start: range.start, end: range.end })
  }
  return list
}

function normalizePartIds(partIds) {
  if (!Array.isArray(partIds) || !partIds.length) return []
  return [...new Set(partIds.filter(id => Number.isSafeInteger(id) && id >= 0))]
}

function partInScope(part, ranges, ids) {
  if (ranges.some(range => part.start < range.end && part.end > range.start)) return true
  if (!ids.length) return false
  const rowIds = Array.isArray(part?.sourceIds) ? part.sourceIds : (Number.isSafeInteger(part?.id) ? [part.id] : [])
  return rowIds.some(id => ids.includes(id))
}

/**
 * 以 Plan-vs-Audio Key 精确差集作为章节新鲜度唯一真源。
 * 严格隔离 mode === 'reading' 与 mode === 'multi'。
 */
export function diffChapterAudio({
  mode = 'multi',
  plannedParts = [],
  existingKeys = new Set(),
  playableJobId = null,
  playableParts = [],
  playableRev = null,
  hasCompleteBaseline = undefined,
  baselineJobId = undefined,
  baselineParts = undefined,
  baselineRev = undefined,
  chapterRev = null,
  rolesRev = null,
  engine = '',
  provider = '',
  voiceUpdateOnly = false,
  voiceDirty = false,
  acceptedPlanSig = null,
  only = null,
  ranges = null,
  partIds = null,
} = {}) {
  const parts = Array.isArray(plannedParts) ? plannedParts : []
  const ready = existingKeys instanceof Set
    ? existingKeys
    : new Set(Array.isArray(existingKeys) ? existingKeys : [])
  const scopedRanges = normalizeRanges([...(only ? [only] : []), ...(Array.isArray(ranges) ? ranges : [])])
  const scopedIds = normalizePartIds(partIds)
  const isScoped = scopedRanges.length > 0 || scopedIds.length > 0
  const scopedParts = isScoped ? parts.filter(part => partInScope(part, scopedRanges, scopedIds)) : parts

  const missingParts = scopedParts.filter(part => !ready.has(part?.key))
  const reusedCount = scopedParts.length - missingParts.length
  const missingChars = missingParts.reduce((sum, part) => sum + [...String(part?.text ?? '')].length, 0)
  const affectedRoleIds = mode === 'reading'
    ? (missingParts.length > 0 ? ['narrator'] : [])
    : [...new Set(missingParts.map(part => (typeof part?.roleId === 'string' && part.roleId ? part.roleId : 'narrator')))]

  const normalizedBaseline = typeof hasCompleteBaseline === 'boolean' ? hasCompleteBaseline : null
  const resolvedBaselineJobId = normalizedBaseline === true
    ? (typeof baselineJobId === 'string' && baselineJobId
        ? baselineJobId
        : (typeof playableJobId === 'string' && playableJobId ? playableJobId : null))
    : null
  const compareJobId = normalizedBaseline === true
    ? (resolvedBaselineJobId ?? playableJobId ?? null)
    : (playableJobId ?? null)
  const compareParts = normalizedBaseline === true && Array.isArray(baselineParts)
    ? baselineParts
    : (Array.isArray(playableParts) ? playableParts : [])
  const compareRev = normalizedBaseline === true && baselineRev !== undefined
    ? baselineRev
    : playableRev

  const planSig = computePlanSignature({ playableJobId: compareJobId, plannedParts: parts })
  const partsSig = computePartsContentSignature(parts)
  const impactSig = computeImpactSignature({
    chapterRev,
    rolesRev,
    mode,
    engine,
    provider,
    missingKeys: missingParts.map(part => part?.key),
    missingChars,
    voiceUpdateOnly,
  })
  const keysMatch = Boolean(
    normalizedBaseline === true
    && compareJobId
    && compareParts.length === parts.length
    && compareParts.every((part, index) => part?.key === parts[index]?.key),
  )
  const revMatches = chapterRev === null || compareRev === null || compareRev === chapterRev
  const keysMatchPlayable = Boolean(normalizedBaseline === true && keysMatch && revMatches)
  const matchesPlayable = normalizedBaseline === true && keysMatch && revMatches && !voiceDirty
  const canInstantSwitch = normalizedBaseline === true && missingParts.length === 0 && !matchesPlayable && !isScoped && parts.length > 0
  const accepted = normalizedBaseline === true && Boolean(
    acceptedPlanSig
    && acceptedPlanSig === planSig
    && !matchesPlayable
    && missingParts.length > 0,
  )
  const needsRegen = normalizedBaseline === true && missingParts.length > 0 && !accepted

  return {
    totalParts: scopedParts.length,
    reusedCount,
    missingParts,
    missingCount: missingParts.length,
    missingChars,
    affectedRoleIds,
    planSig,
    partsSig,
    impactSig,
    playableJobId: playableJobId ?? null,
    hasCompleteBaseline: normalizedBaseline,
    baselineJobId: resolvedBaselineJobId,
    keysMatchPlayable,
    matchesPlayable,
    canInstantSwitch,
    accepted,
    needsRegen,
  }
}
