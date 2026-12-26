import {
  projectVoiceRoles,
  readAutoBinding,
  resolveBookEngine,
  sanitizeReadingVoices,
} from '../domain/book-voice-config.mjs'
import { LAIVOX_DEFAULT_NARRATOR } from '../domain/voice-assignment.mjs'
import { narratorVoiceFingerprint } from './reading-cache.mjs'

/**
 * 统一解析某章某模式下的目标引擎、角色视图与生效单人音色信息，供 API、计划、报价与缓存共享。
 */
export function resolveVoicePlan({
  chapter = null,
  roles = [],
  readingVoices = undefined,
  mode = 'multi',
  explicitEngine = null,
  settings = null,
  isEngineKnown = null,
} = {}) {
  const effectiveReadingVoices = sanitizeReadingVoices(
    readingVoices !== undefined ? readingVoices : (chapter?.readingVoices ?? null),
  )
  const engineInfo = resolveBookEngine({
    explicitEngine,
    bookDefaultEngine: chapter?.bookDefaultEngine ?? null,
    globalDefaultEngine: settings?.engine ?? null,
    isEngineKnown,
  })
  const effectiveRoles = mode === 'reading'
    ? projectVoiceRoles({ mode: 'reading', roles, readingVoices: effectiveReadingVoices })
    : (Array.isArray(roles) ? roles : [])
  return {
    mode: mode === 'reading' ? 'reading' : 'multi',
    engine: engineInfo.engine,
    engineSource: engineInfo.source,
    engineMissing: engineInfo.engineMissing,
    readingVoices: effectiveReadingVoices,
    roles: effectiveRoles,
  }
}

/**
 * 解析单人朗读模式当前实际生效的平台、音色 ID 与持久化 revision 指纹（零网络）。
 */
export function effectiveVoiceFingerprint({
  engine,
  readingVoices = null,
  settings = null,
  spec = null,
  catalog = null,
  localRevisions = null,
  supportsVoiceRevision = null,
} = {}) {
  const name = typeof engine === 'string' && engine ? engine : 'edge'
  const voices = sanitizeReadingVoices(readingVoices)
  const ov = voices.override
  const hasOverride = Boolean(ov?.engine && ov?.voiceId)
  const legacy = !hasOverride && typeof voices[name] === 'string' ? voices[name].trim() : ''
  const bound = !hasOverride && !legacy ? readAutoBinding(voices, name) : null
  const effectiveEngine = hasOverride ? ov.engine : (legacy ? name : (bound?.engine || name))
  const effectiveVoiceId = hasOverride
    ? ov.voiceId
    : (legacy || bound?.voiceId || (effectiveEngine === 'laivox'
      ? (spec?.laivoxNarratorDefault?.voiceId ?? settings?.laivoxNarratorDefault?.voiceId ?? LAIVOX_DEFAULT_NARRATOR.voiceId)
      : ''))
  const checkRevision = typeof supportsVoiceRevision === 'boolean'
    ? supportsVoiceRevision
    : effectiveEngine === 'laivox'
  let voiceRevision = null
  if (checkRevision && effectiveVoiceId) {
    const fromCatalog = Array.isArray(catalog)
      ? catalog.find(item => item?.id === effectiveVoiceId)?.revision
      : null
    const fromLocal = localRevisions && typeof localRevisions === 'object'
      ? localRevisions[effectiveVoiceId]
      : null
    const picked = typeof fromCatalog === 'string' && fromCatalog.trim()
      ? fromCatalog.trim()
      : (typeof fromLocal === 'string' && fromLocal.trim() ? fromLocal.trim() : null)
    voiceRevision = picked
  }
  const roleLike = { id: 'narrator', name: '旁白', gender: '', voices }
  const fingerprint = narratorVoiceFingerprint(
    name,
    roleLike,
    settings,
    spec,
    voiceRevision ? { voiceRevision } : {},
  )
  return {
    engine: effectiveEngine,
    voiceId: effectiveVoiceId,
    voiceRevision,
    fingerprint,
    revisionUnknown: Boolean(checkRevision && effectiveVoiceId && !voiceRevision),
  }
}
