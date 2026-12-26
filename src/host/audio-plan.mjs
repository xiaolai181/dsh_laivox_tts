import { computeImpactSignature, diffChapterAudio } from '../domain/audio-diff.mjs'

export { computeImpactSignature, diffChapterAudio }

export function buildPublicAudioDiff(diffInput) {
  const diff = diffChapterAudio(diffInput)
  const missingKeys = Array.isArray(diff.missingParts)
    ? [...new Set(diff.missingParts.map(p => (typeof p?.key === 'string' ? p.key : '')).filter(Boolean))]
    : []
  return {
    totalParts: diff.totalParts,
    reusedCount: diff.reusedCount,
    missingCount: diff.missingCount,
    missingChars: diff.missingChars,
    missingKeys,
    affectedRoleIds: diff.affectedRoleIds,
    canInstantSwitch: diff.canInstantSwitch,
    accepted: diff.accepted,
    needsRegen: diff.needsRegen,
    planSig: diff.planSig,
    partsSig: diff.partsSig,
    impactSig: diff.impactSig,
    playableJobId: diff.playableJobId,
    hasCompleteBaseline: diff.hasCompleteBaseline,
    baselineJobId: diff.baselineJobId,
    keysMatchPlayable: diff.keysMatchPlayable,
    matchesPlayable: diff.matchesPlayable,
  }
}

export function checkExpectedImpact({
  expectedImpactSig,
  currentDiff,
  previousMissingKeys = null,
  expectedMode = null,
  expectedEngine = null,
  expectedProvider = null,
  currentMode = null,
  currentEngine = null,
  currentProvider = null,
} = {}) {
  if (!expectedImpactSig || typeof expectedImpactSig !== 'string') return { ok: true, shrunk: false }
  const modeMismatch = Boolean(expectedMode && currentMode && expectedMode !== currentMode)
  const engineMismatch = Boolean(expectedEngine && currentEngine && expectedEngine !== currentEngine)
  const providerMismatch = Boolean(expectedProvider && currentProvider && expectedProvider !== currentProvider)
  if (modeMismatch || engineMismatch || providerMismatch) {
    return { ok: false, reason: 'PLAN_SIGNATURE_MISMATCH', latest: currentDiff }
  }
  if (currentDiff?.impactSig === expectedImpactSig) return { ok: true, shrunk: false, sameSet: true }
  if (!Array.isArray(previousMissingKeys) || !Array.isArray(currentDiff?.missingKeys)) {
    return { ok: false, reason: 'PLAN_SIGNATURE_MISMATCH', latest: currentDiff }
  }
  const prevSet = new Set(previousMissingKeys.filter(k => typeof k === 'string' && k))
  const currentKeys = currentDiff.missingKeys.filter(k => typeof k === 'string' && k)
  const currentSet = new Set(currentKeys)
  const isSubset = currentKeys.every(k => prevSet.has(k))
  if (!isSubset) {
    return { ok: false, reason: 'PLAN_SIGNATURE_MISMATCH', latest: currentDiff }
  }
  const shrunk = currentSet.size < prevSet.size
  return { ok: true, shrunk, sameSet: !shrunk, latest: currentDiff }
}
