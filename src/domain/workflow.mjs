import { isSeparator, iterateChapterSegments, SEGMENT_VERSION, segmentVersion } from './segment.mjs'
import { emotions } from './production.mjs'
import { SCRIPT_VERSION, uncoveredSpeakable } from './script-lines.mjs'

export function hasReusableScript(chapter, roles) {
  const saved = chapter.editorial
  if (saved?.version === SCRIPT_VERSION) {
    return saved.cast === true && Array.isArray(saved.lines) && saved.lines.length > 0 && Array.isArray(saved.removed)
      && uncoveredSpeakable(chapter.text, saved.lines, saved.removed).length === 0
  }
  if (!saved?.cast || ![1, SEGMENT_VERSION].includes(segmentVersion(saved)) || !Array.isArray(saved.removed)) return false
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

export function resolveGenerationOptions(input, chapter, roles) {
  const { engine, mode, purpose = 'generate' } = input
  if (!['edge', 'laivox'].includes(engine) || !['reading', 'multi'].includes(mode) ||
      !['generate', 'clean', 'cast'].includes(purpose)) throw new Error('INVALID_INPUT')
  const clean = purpose === 'clean' || (purpose === 'generate' && input.clean === true)
  const cast = purpose === 'cast' || (purpose === 'generate' && mode === 'multi' &&
    (clean || !hasReusableScript(chapter, roles)))
  return { engine, mode, purpose, clean, cast, reuse: !clean && Boolean(chapter.editorial) }
}
