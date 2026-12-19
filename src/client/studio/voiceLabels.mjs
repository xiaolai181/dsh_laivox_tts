import { speakableParts, voiceAssignments } from '../../domain/voice-assignment.mjs'
import { scriptVariant } from '../../domain/text.mjs'
import { isRoleVoicePinned } from '../../domain/role-voice-resolve.mjs'

export { narratorDefaultFor } from '../../domain/voice-assignment.mjs'

// The voice each role gets, computed exactly as planning does (same rule, same
// parts filter, same catalogue). null while the catalogue is unknown.
export function effectiveVoices(chapter, roles, catalog, engine, rule = chapter?.voiceRule, narratorDefault = null) {
  if (!chapter || !Array.isArray(catalog) || !catalog.length) return null
  try {
    return voiceAssignments(speakableParts(chapter.script ?? []), roles ?? [], catalog, engine, scriptVariant(chapter.text ?? ''), rule,
      engine === 'laivox' ? narratorDefault : null)
  } catch { return null }
}

// Roles whose automatic voice differs between two assignments. Pinned roles
// (override or legacy manual selection on default engine) stay out.
export function changedAutomaticVoices(before, after, roles, engine) {
  if (!before || !after) return []
  return (roles ?? []).filter(role => role.id !== 'narrator' && !isRoleVoicePinned(role, engine)
    && before.has(role.id) && after.has(role.id) && before.get(role.id) !== after.get(role.id))
    .map(role => ({ role, from: before.get(role.id), to: after.get(role.id) }))
}

function voiceSlotTuple(role, defaultEngine, voices) {
  const ov = role?.voices?.override
  if (ov && typeof ov.engine === 'string' && ov.engine && typeof ov.voiceId === 'string' && ov.voiceId.trim()) {
    return [ov.engine, ov.voiceId.trim()]
  }
  const legacy = defaultEngine && typeof role?.voices?.[defaultEngine] === 'string' ? role.voices[defaultEngine].trim() : ''
  if (legacy) return [defaultEngine, legacy]
  const auto = voices?.get?.(role?.id) ?? ''
  return auto ? [defaultEngine || '', auto] : null
}

// Another role in `candidates` that ends up with the same (engine, voiceId), if any.
// Compatible with both legacy (role, voicesMap, candidates) and (role, voicesMap, candidates, defaultEngine) signatures.
export function sharedVoice(role, voices, candidates, defaultEngine = '') {
  const mine = defaultEngine
    ? voiceSlotTuple(role, defaultEngine, voices)
    : (voices?.has?.(role?.id) ? ['', voices.get(role.id)] : null)
  if (!mine || !mine[1]) return null
  return (candidates ?? []).find(other => {
    if (!other || other.id === role.id) return false
    const theirs = defaultEngine
      ? voiceSlotTuple(other, defaultEngine, voices)
      : (voices?.has?.(other.id) ? ['', voices.get(other.id)] : null)
    return Boolean(theirs && theirs[0] === mine[0] && theirs[1] === mine[1])
  }) ?? null
}
