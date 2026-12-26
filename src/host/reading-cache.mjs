import { createHash } from 'node:crypto'
import { LAIVOX_DEFAULT_NARRATOR } from '../domain/voice-assignment.mjs'
import { readAutoBinding } from '../domain/book-voice-config.mjs'

/**
 * Computes a stable fingerprint describing the narrator voice configuration
 * used by single-reader (`mode: 'reading'`) synthesis jobs.
 */
export function narratorVoiceFingerprint(engine, narratorRole, settings = null, spec = null, options = {}) {
  const name = typeof engine === 'string' && engine ? engine : 'edge'
  const override = narratorRole?.voices?.override
  const hasOverride = Boolean(
    override && typeof override.engine === 'string' && override.engine
    && typeof override.voiceId === 'string' && override.voiceId.trim(),
  )
  const legacy = typeof narratorRole?.voices?.[name] === 'string' ? narratorRole.voices[name].trim() : ''
  const autoBound = !hasOverride && !legacy ? readAutoBinding(narratorRole?.voices, name) : null
  const defaultVoice = name === 'laivox' && !hasOverride && !legacy && !autoBound
    ? (spec?.laivoxNarratorDefault?.voiceId ?? settings?.laivoxNarratorDefault?.voiceId ?? LAIVOX_DEFAULT_NARRATOR.voiceId)
    : null
  const customProfile = name.startsWith('custom:')
    ? settings?.customEngines?.find(item => 'custom:' + item?.id === name)
    : null
  const customDefault = !hasOverride && !legacy && !autoBound && typeof customProfile?.extra?.defaultVoice === 'string' && customProfile.extra.defaultVoice.trim()
    ? customProfile.extra.defaultVoice.trim()
    : null
  const voiceRevision = typeof options?.voiceRevision === 'string' && options.voiceRevision.trim()
    ? options.voiceRevision.trim()
    : null
  const base = {
    engine: name,
    ov: hasOverride ? [override.engine, override.voiceId.trim()] : null,
    leg: legacy || null,
    def: defaultVoice,
  }
  if (autoBound) base.auto = [autoBound.engine, autoBound.voiceId]
  if (voiceRevision) base.rev = voiceRevision
  if (customDefault) base.customDefault = customDefault
  return JSON.stringify(base)
}

/**
 * Deterministic cache key for single-reader (`mode: 'reading'`) audio that
 * depends only on chapter text, cleaned-out line indices, and narrator voice.
 */
export function computeReadingCacheKey(text, removed, narratorVoiceKey, redoSalt = null) {
  const cleaned = [...new Set((Array.isArray(removed) ? removed : []).filter(Number.isInteger))].sort((a, b) => a - b)
  const payload = {
    v: 1,
    text: String(text ?? ''),
    removed: cleaned,
    voice: String(narratorVoiceKey ?? ''),
  }
  if (typeof redoSalt === 'string' && redoSalt.trim()) payload.rd = redoSalt.trim()
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16)
}
