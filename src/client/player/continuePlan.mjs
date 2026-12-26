// Who continues with the next chapter when one ends. Exactly one owner acts:
// the workbench while its panel is open (it owns navigation and drafts), the
// mini capsule otherwise (it keeps playing in place without switching panels).
export function hasPendingNewVersionTarget(
  listenTargets,
  chapterId,
  currentJobId = null,
  { activeOperation = null, listenPolicy = null, playbackRev = null, onlySwitching = false } = {},
) {
  if (!listenTargets || typeof listenTargets.get !== 'function' || !chapterId) return false
  const lt = listenTargets.get(chapterId)
  if (!lt?.jobId || (currentJobId && lt.jobId === currentJobId)) return false
  if (listenPolicy?.mode === 'background') return false
  if (activeOperation && activeOperation.id === lt.jobId && ['failed', 'cancelled'].includes(activeOperation.state)) {
    return false
  }
  if (onlySwitching) return Boolean(lt.switching)
  if (lt.switching) return true
  const effectiveOldRev = lt.oldRev ?? playbackRev
  if (activeOperation && activeOperation.id === lt.jobId && effectiveOldRev != null && activeOperation.rev != null && activeOperation.rev !== effectiveOldRev) {
    return false
  }
  return Boolean(lt.auto)
}

export function continueDecision({ panelActive, autoContinue, nextId, segments, dirty = false, open = false, hasPendingNewVersion = false }) {
  if (open || hasPendingNewVersion) return { action: 'none' }
  if (!nextId || autoContinue === false) return { action: 'none' }
  // Only a fully made chapter hands over; a gap means the listener stopped early.
  if (!Array.isArray(segments) || !segments.length || !segments.every(part => part.ready)) return { action: 'none' }
  if (!panelActive) return { action: 'capsule', chapter: nextId }
  // Continuing would ask whether to keep unsaved edits; stay instead of interrupting.
  if (dirty) return { action: 'stay', reason: 'dirty' }
  return { action: 'workbench', chapter: nextId }
}
