import { SEGMENT_VERSION, isAnnotationSegmentVersion, segmentVersion, segmentChapter, sourceLines } from './segment.mjs'
import { normalizeInstruct } from './voice-direction.mjs'
import { SCRIPT_VERSION, uncoveredSpeakable } from './script-lines.mjs'
import { stripSpeakerPrefix } from './spoken-text.mjs'
import { LAIVOX_DEFAULT_NARRATOR } from './voice-assignment.mjs'
import { hasSpeakable } from './segment.mjs'
import {
  CUSTOM_PROVIDER_IDS,
  isPrivateOrDisallowedHostDomain,
  isStrictLoopbackHostDomain,
  parseExtraBodyJson,
} from './custom-providers.mjs'

// While a new production is unfinished, playback stays on the previous complete
// version. Set to false only to restore the old behaviour (a new job takes over
// the player as soon as it is created). Host and client both read this.
export const KEEP_PREVIOUS_AUDIO = true
// A part may be submitted again under a new request id at most this many times.
export const MAX_RESUBMITS = 2

export const DEFAULT_LOUDNESS_TARGET = 'podcast'
export const emotions = ['neutral', 'happy', 'sad', 'angry', 'afraid', 'tense', 'gentle']
export const narrator = { id: 'narrator', name: '旁白', gender: '', voices: {} }
export const roleNameKey = name => name.normalize('NFKC').trim().toLowerCase()
export const defaultSettings = { theme: 'system', skin: 'paper', paragraphPause: true, engine: 'edge', mode: 'reading', clean: false, selection: null, autoContinue: true, audioLimit: 2 * 1024 ** 3, chatDock: 'auto', miniCapsule: 'auto', snippetRetention: '7d', laivoxNarratorDefault: LAIVOX_DEFAULT_NARRATOR, termsAcceptedVersion: '', termsSyncedFor: '', favoriteVoices: [], customEngines: [],
  audioDsp: { trimSilence: false, lineGapMs: 0, speakerGapMs: 0, paragraphGapMs: 0, loudnessTarget: DEFAULT_LOUDNESS_TARGET },
  // Voices for instant speech, by the language of the text.
  speechVoices: { 'zh-CN': 'zh-CN-XiaoxiaoNeural', 'zh-TW': 'zh-TW-HsiaoChenNeural', en: 'en-US-AriaNeural' } }

export function validAudioDsp(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const trimSilence = Boolean(raw.trimSilence)
  const gap = value => (Number.isInteger(value) && value >= 0 && value <= 2000 ? value : null)
  const lineGapMs = raw.lineGapMs === undefined ? 0 : gap(raw.lineGapMs)
  const speakerGapMs = raw.speakerGapMs === undefined ? 0 : gap(raw.speakerGapMs)
  const paragraphGapMs = raw.paragraphGapMs === undefined ? 0 : gap(raw.paragraphGapMs)
  const loudnessTarget = raw.loudnessTarget === undefined ? DEFAULT_LOUDNESS_TARGET : raw.loudnessTarget
  if (lineGapMs === null || speakerGapMs === null || paragraphGapMs === null) return null
  if (!['off', 'podcast', 'audiobook'].includes(loudnessTarget)) return null
  return { trimSilence, lineGapMs, speakerGapMs, paragraphGapMs, loudnessTarget }
}

const CUSTOM_KINDS = CUSTOM_PROVIDER_IDS
const CUSTOM_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u

export function sanitizeCustomEngineProfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : ''
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 64) : ''
  const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim().slice(0, 512) : ''
  if (!CUSTOM_ID_PATTERN.test(id) || !CUSTOM_KINDS.has(provider) || !name || !baseUrl) return null
  let parsed
  try { parsed = new URL(baseUrl) } catch { return null }
  if (parsed.username || parsed.password) return null
  const isLocal = provider === 'local-http'
  if (!isLocal && (parsed.search || parsed.hash)) return null
  const extra = raw.extra && typeof raw.extra === 'object' && !Array.isArray(raw.extra) ? { ...raw.extra } : undefined
  if (extra && 'apiKey' in extra) delete extra.apiKey
  if (extra && Object.hasOwn(extra, 'extraBodyJson')) {
    const check = parseExtraBodyJson(extra.extraBodyJson)
    if (!check.ok) return null
    if (!check.value) delete extra.extraBodyJson
    else extra.extraBodyJson = String(extra.extraBodyJson).trim()
  }
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname.toLowerCase()
    const strictLoopback = isStrictLoopbackHostDomain(parsed.hostname, baseUrl)
    const localLoopback = strictLoopback || (isLocal && (host === '::1' || host === '[::1]' || host.endsWith('.localhost')))
    if (!localLoopback && !(isLocal && extra?.allowInsecureHttp === true)) return null
  } else if (parsed.protocol === 'https:') {
    if (!isLocal && !isStrictLoopbackHostDomain(parsed.hostname, baseUrl) && isPrivateOrDisallowedHostDomain(parsed.hostname)) {
      return null
    }
  } else {
    return null
  }
  const normalizedUrl = parsed.pathname === '/' && !parsed.search && !parsed.hash
    ? parsed.origin
    : parsed.toString()
  const verifiedAt = Number.isSafeInteger(raw.verifiedAt) && raw.verifiedAt > 0 ? raw.verifiedAt : undefined
  const verifiedFingerprint = typeof raw.verifiedFingerprint === 'string' && raw.verifiedFingerprint.trim()
    ? raw.verifiedFingerprint.trim().slice(0, 256)
    : undefined
  const keyRevision = Number.isSafeInteger(raw.keyRevision) && raw.keyRevision >= 0 ? raw.keyRevision : undefined
  const keySlot = typeof raw.keySlot === 'string' && /^LAIVOX_SLOT_V1_[A-Za-z0-9-]{8,80}$/u.test(raw.keySlot.trim())
    ? raw.keySlot.trim()
    : undefined
  const clean = {
    id,
    name,
    provider,
    baseUrl: normalizedUrl,
    ...(typeof raw.model === 'string' && raw.model.trim() ? { model: raw.model.trim().slice(0, 128) } : {}),
    ...(Number.isSafeInteger(raw.maxChars) && raw.maxChars >= 100 && raw.maxChars <= 10_000 ? { maxChars: raw.maxChars } : {}),
    ...(Number.isSafeInteger(raw.concurrency) && raw.concurrency >= 1 && raw.concurrency <= 8 ? { concurrency: raw.concurrency } : {}),
    hasKey: Boolean(raw.hasKey),
    ...(keyRevision !== undefined ? { keyRevision } : {}),
    ...(keySlot !== undefined ? { keySlot } : {}),
    ...(verifiedAt !== undefined && verifiedFingerprint ? { verifiedAt, verifiedFingerprint } : {}),
    ...(extra && Object.keys(extra).length ? { extra } : {}),
  }
  return clean
}

export function validCustomEngines(list) {
  if (!Array.isArray(list) || list.length > 20) return null
  const out = []
  const seen = new Set()
  for (const item of list) {
    const clean = sanitizeCustomEngineProfile(item)
    if (!clean || seen.has(clean.id)) return null
    seen.add(clean.id)
    out.push(clean)
  }
  return out
}

function foldSpoken(value) {
  return String(value ?? '').normalize('NFKC').replace(/\s+/gu, '')
}

function spokenMatches(source, content, roleName) {
  if (foldSpoken(content) === foldSpoken(source)) return true
  const stripped = stripSpeakerPrefix(source, roleName)
  let text = stripped.stripped ? stripped.text : source
  const chars = [...text]
  const closer = { '「': '」', '『': '』', '“': '”' }[chars[0]]
  if (chars.length >= 2 && closer && chars.at(-1) === closer) text = chars.slice(1, -1).join('')
  return foldSpoken(content) === foldSpoken(text)
}

function normalizeOmittedRanges(raw, textLength) {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('INVALID_INPUT')
  const sorted = raw.map(range => {
    if (!range || typeof range !== 'object' || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end)
      || range.start < 0 || range.end <= range.start || range.end > textLength) throw new Error('INVALID_INPUT')
    return { start: range.start, end: range.end }
  }).sort((a, b) => a.start - b.start || a.end - b.end)
  const merged = []
  for (const range of sorted) {
    const last = merged.at(-1)
    if (last && range.start < last.end) throw new Error('INVALID_INPUT')
    if (last && range.start === last.end) last.end = range.end
    else merged.push(range)
  }
  return merged
}

function validateScriptLines(current, value, roles) {
  const count = sourceLines(current.text).length
  if (!Array.isArray(value.removed) || value.removed.some(id => !Number.isInteger(id) || id < 0 || id >= count) ||
      !Array.isArray(value.lines)) throw new Error('INVALID_INPUT')
  const omittedRanges = normalizeOmittedRanges(value.omittedRanges, current.text.length)
  const known = new Map([[narrator.id, narrator.name], ...roles.map(role => [role.id, role.name])])
  const seen = new Set()
  const lines = []
  for (const item of value.lines) {
    const id = item?.id
    const synthetic = item?.synthetic === true
    const manualLocked = item?.manualLocked === true
    if (!Number.isSafeInteger(id) || id < 0 || seen.has(id) || !known.has(item.roleId) ||
        !emotions.includes(item.emotion) || ![0, 1, 2].includes(item.intensity) ||
        (item.instruct != null && typeof item.instruct !== 'string') ||
        typeof item.source !== 'string' || typeof item.content !== 'string' || !item.content.trim() ||
        !Number.isSafeInteger(item.start) || !Number.isSafeInteger(item.end) || item.start < 0 || item.end > current.text.length) {
      throw new Error('INVALID_INPUT')
    }
    const instruct = normalizeInstruct(item.instruct)
    const edited = item.edited === true
    const autoGenerated = edited && item.autoGenerated === true
    if (synthetic) {
      if (!edited || item.end < item.start) throw new Error('INVALID_INPUT')
      if (item.end > item.start && current.text.slice(item.start, item.end) !== item.source) throw new Error('INVALID_INPUT')
      if (item.end === item.start && item.source !== '') throw new Error('INVALID_INPUT')
      if (!hasSpeakable(item.content)) throw new Error('INVALID_INPUT')
    } else {
      if (item.end <= item.start || current.text.slice(item.start, item.end) !== item.source) throw new Error('INVALID_INPUT')
      if (!edited && !spokenMatches(item.source, item.content, known.get(item.roleId))) throw new Error('INVALID_INPUT')
    }
    seen.add(id)
    const lineNo = Number.isSafeInteger(item.line) ? item.line
      : sourceLines(current.text).find(row => item.start >= row.start && item.start <= row.start + row.text.length)?.id
    lines.push({
      id, roleId: item.roleId, emotion: item.emotion, intensity: item.emotion === 'neutral' ? 0 : item.intensity,
      source: item.source, start: item.start, end: item.end, content: item.content,
      ...(Number.isSafeInteger(lineNo) ? { line: lineNo } : {}),
      ...(instruct ? { instruct } : {}), ...(edited ? { edited: true } : {}),
      ...(autoGenerated ? { autoGenerated: true } : {}),
      ...(synthetic ? { synthetic: true } : {}), ...(manualLocked ? { manualLocked: true } : {}),
    })
  }
  const removed = [...new Set(value.removed)]
  return {
    removed,
    ...(omittedRanges.length ? { omittedRanges } : {}),
    lines,
    version: SCRIPT_VERSION,
    ...(typeof current.editorial?.provider === 'string' && current.editorial.provider ? { provider: current.editorial.provider } : {}),
    ...(current.editorial?.chapterMentions && typeof current.editorial.chapterMentions === 'object' && Object.keys(current.editorial.chapterMentions).length
      ? { chapterMentions: current.editorial.chapterMentions }
      : {}),
    cast: lines.length > 0 && uncoveredSpeakable(current.text, lines, removed, omittedRanges).length === 0,
    cleaned: Boolean(current.editorial?.cleaned || current.editorial?.removed?.length || removed.length),
    resultJob: current.editorial?.resultJob ?? null,
  }
}

export function validateProductionPatch(current, value, roles, complete = true, { allowUpgrade = false } = {}) {
  if (value == null) return null
  if (value.version === SCRIPT_VERSION || current.editorial?.version === SCRIPT_VERSION) {
    if (value.version !== SCRIPT_VERSION || (!allowUpgrade && current.editorial && current.editorial.version !== SCRIPT_VERSION)) {
      throw new Error('INVALID_INPUT')
    }
    return validateScriptLines(current, value, roles)
  }
  const { removed, annotations } = value
  const count = sourceLines(current.text).length
  if (!Array.isArray(removed) || removed.some(id => !Number.isInteger(id) || id < 0 || id >= count) ||
      !annotations || typeof annotations !== 'object' || Array.isArray(annotations)) throw new Error('INVALID_INPUT')
  const version = value.version ?? segmentVersion(current.editorial)
  if (!isAnnotationSegmentVersion(version) || version !== segmentVersion(current.editorial)) throw new Error('INVALID_INPUT')
  const segments = segmentChapter(current.text, removed, version)
  const known = new Set([narrator.id, ...roles.map(role => role.id)])
  const checked = {}
  for (const [key, item] of Object.entries(annotations)) {
    const id = Number(key)
    if (String(id) !== key || !Number.isSafeInteger(id) || !segments[id] || !known.has(item?.roleId) ||
        !emotions.includes(item.emotion) || ![0, 1, 2].includes(item.intensity) ||
        (item.instruct != null && typeof item.instruct !== 'string')) throw new Error('INVALID_INPUT')
    // A blank or non-compliant direction is dropped rather than rejected, so
    // the segment falls back to the legacy behavior for its emotion.
    const instruct = normalizeInstruct(item.instruct)
    checked[id] = { id, roleId: item.roleId, emotion: item.emotion, intensity: item.emotion === 'neutral' ? 0 : item.intensity,
      ...(instruct ? { instruct } : {}) }
  }
  if (complete) for (const { id } of segments) checked[id] ??= { id, roleId: narrator.id, emotion: 'neutral', intensity: 0 }
  return { removed: [...new Set(removed)], annotations: checked, version,
    ...(typeof current.editorial?.provider === 'string' && current.editorial.provider ? { provider: current.editorial.provider } : {}),
    ...(current.editorial?.chapterMentions && typeof current.editorial.chapterMentions === 'object' && Object.keys(current.editorial.chapterMentions).length
      ? { chapterMentions: current.editorial.chapterMentions }
      : {}),
    cast: complete ? segments.length > 0 : value.cast === true,
    cleaned: Boolean(current.editorial?.cleaned || current.editorial?.removed?.length),
    resultJob: current.editorial?.resultJob ?? null }
}
