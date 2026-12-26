import { isAnnotationSegmentVersion, isSeparator, iterateChapterSegments, segmentVersion } from './segment.mjs'
import { emotions } from './production.mjs'
import { SCRIPT_VERSION, uncoveredSpeakable } from './script-lines.mjs'
import { parseEngineId } from './engine-caps.mjs'
import { resolveBookEngine } from './book-voice-config.mjs'

export const EDITORIAL_PROVIDER_BUILTIN = 'builtin'
export const EDITORIAL_PROVIDER_CLOUD = 'laivox-cloud'
export const CURRENT_TERMS_VERSION = '2026-12-06'
export const normalizeEditorialProvider = value => value === EDITORIAL_PROVIDER_CLOUD ? EDITORIAL_PROVIDER_CLOUD : EDITORIAL_PROVIDER_BUILTIN

export function assertTermsAccepted(settings) {
  const values = settings?.values ?? settings
  if (values?.termsAcceptedVersion !== CURRENT_TERMS_VERSION) throw new Error('TERMS_REQUIRED')
}

function isKnownInSettings(engine, settings) {
  const parsed = parseEngineId(engine)
  if (!parsed) return false
  if (parsed.builtin) return true
  const profiles = Array.isArray(settings?.customEngines) ? settings.customEngines : []
  return profiles.some(item => item?.id === parsed.profileId)
}

export function hasReusableScript(chapter, roles) {
  const saved = chapter.editorial
  if (saved?.version === SCRIPT_VERSION) {
    return saved.cast === true && Array.isArray(saved.lines) && saved.lines.length > 0 && Array.isArray(saved.removed)
      && uncoveredSpeakable(chapter.text, saved.lines, saved.removed, saved.omittedRanges).length === 0
  }
  if (!saved?.cast || !isAnnotationSegmentVersion(segmentVersion(saved)) || !Array.isArray(saved.removed)) return false
  const ids = new Set(['narrator', ...roles.map(role => role.id)])
  let spoken = false
  for (const { id, text } of iterateChapterSegments(chapter.text, saved.removed, segmentVersion(saved))) {
    if (isSeparator(text)) continue
    spoken = true
    const item = saved.annotations?.[id]
    if (!ids.has(item?.roleId) || !emotions.includes(item.emotion) || ![0, 1, 2].includes(item.intensity)) return false
  }
  return spoken
}

export function resolveGenerationOptions(input, chapter, roles, { registry = null, settings = null } = {}) {
  const purpose = input?.purpose ?? 'generate'
  const engine = resolveBookEngine({
    explicitEngine: input?.engine,
    bookDefaultEngine: chapter?.bookDefaultEngine,
    globalDefaultEngine: settings?.engine,
  }).engine
  const mode = input?.mode ?? ((purpose === 'cast' || input?.cast === true) ? 'multi' : 'reading')
  const known = registry ? registry.isKnownEngine(engine, settings) : isKnownInSettings(engine, settings)
  if (!known || !['reading', 'multi'].includes(mode) ||
      !['generate', 'clean', 'cast'].includes(purpose)) throw new Error('INVALID_INPUT')
  const editorialProvider = normalizeEditorialProvider(input.editorialProvider ?? chapter?.bookEditorialProvider)
  const lockedCount = Array.isArray(chapter?.editorial?.lines)
    ? chapter.editorial.lines.filter(line => line?.manualLocked === true).length
    : 0
  const hasLockedLines = lockedCount > 0
  const keepLockedLines = hasLockedLines && input.unlockLockedLines !== true
  const voiceUpdateOnly = input?.voiceUpdateOnly === true
  const hasScript = hasReusableScript(chapter, roles)
  const scriptProvider = normalizeEditorialProvider(chapter?.editorial?.provider)
  const providerMismatch = mode === 'multi' && hasScript && Boolean(input?.editorialProvider || chapter?.bookEditorialProvider) && scriptProvider !== editorialProvider
  const clean = !voiceUpdateOnly && (purpose === 'clean' || input.clean === true)
  const forceRecast = !voiceUpdateOnly && (input.forceRecast === true || (providerMismatch && (purpose === 'cast' || input.unlockLockedLines === true)))
  const cast = !voiceUpdateOnly && (
    purpose === 'cast'
    || (purpose === 'generate' && mode === 'multi' && (clean || forceRecast || !hasScript))
  )
  return {
    engine, mode, purpose, clean, cast, editorialProvider, hasLockedLines, lockedCount, keepLockedLines,
    providerMismatch,
    ...(voiceUpdateOnly ? { voiceUpdateOnly: true } : {}),
    reuse: voiceUpdateOnly || (!clean && Boolean(chapter.editorial)),
  }
}
