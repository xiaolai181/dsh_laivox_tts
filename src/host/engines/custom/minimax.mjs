// MiniMax T2A v2 adapter with dual (.cn/.io) endpoints, 20+ vendor status codes,
// hex decoding, timbre_weights mixing support, and three-group voice catalog.
import { customEngineManifest } from '../../../domain/engine-caps.mjs'
import {
  getCustomProviderManifest,
  parseExtraBodyJson,
  resolveSafeProbeText,
} from '../../../domain/custom-providers.mjs'
import { hexToBuffer, sniffAudioContainer } from './audio-decode.mjs'
import {
  clampNumber,
  cleanBaseUrl,
  mapHttpStatusToCustomError,
  normalizeVoiceLanguageLabel,
  readErrorDetail,
  redactSecret,
  stripTrailingV1Path,
} from './request.mjs'
import { manualVoicesFromProfile, synthesizeInChunks } from './synthesize-chunks.mjs'
import { catalogResult } from './voice-catalog.mjs'

const MANIFEST = getCustomProviderManifest('minimax')
const DEFAULT_BASE_URL = MANIFEST.defaultBaseUrl

export const MINIMAX_STATIC_VOICES = Object.freeze([
  { id: 'male-qn-qingse', name: '青涩青年音色', gender: 'male', language: 'Chinese', source: 'static', group: 'system' },
  { id: 'female-shaonv', name: '少女音色', gender: 'female', language: 'Chinese', source: 'static', group: 'system' },
  { id: 'male-qn-jingying', name: '精英青年音色', gender: 'male', language: 'Chinese', source: 'static', group: 'system' },
  { id: 'female-yujie', name: '御姐音色', gender: 'female', language: 'Chinese', source: 'static', group: 'system' },
  { id: 'presenter_male', name: '男性主持人', gender: 'male', language: 'Chinese', source: 'static', group: 'system' },
  { id: 'presenter_female', name: '女性主持人', gender: 'female', language: 'Chinese', source: 'static', group: 'system' },
  { id: 'audiobook_male_1', name: '男性有声书 1', gender: 'male', language: 'Chinese', source: 'static', group: 'system' },
  { id: 'audiobook_female_1', name: '女性有声书 1', gender: 'female', language: 'Chinese', source: 'static', group: 'system' },
])

const MINIMAX_LANGUAGES = 'auto English Chinese Chinese,Yue Japanese Korean Spanish French Portuguese German Italian Arabic Russian Turkish Dutch Ukrainian Vietnamese Indonesian Thai Polish Romanian Greek Czech Finnish Hindi Bulgarian Danish Hebrew Malay Persian Slovak Swedish Croatian Filipino Hungarian Norwegian Slovenian Catalan Nynorsk Tamil Afrikaans'.split(' ')
const MINIMAX_LANG_MAP = {
  zh: 'Chinese',
  'zh-cn': 'Chinese',
  'zh-tw': 'Chinese',
  'zh-hant': 'Chinese',
  'zh-hans': 'Chinese',
  'zh-hk': 'Chinese,Yue',
  yue: 'Chinese,Yue',
  chinese: 'Chinese',
  en: 'English',
  'en-us': 'English',
  'en-gb': 'English',
  english: 'English',
  ja: 'Japanese',
  japanese: 'Japanese',
  ko: 'Korean',
  korean: 'Korean',
  es: 'Spanish',
  spanish: 'Spanish',
  fr: 'French',
  french: 'French',
  de: 'German',
  german: 'German',
  ru: 'Russian',
  russian: 'Russian',
  pt: 'Portuguese',
  portuguese: 'Portuguese',
  it: 'Italian',
  italian: 'Italian',
}

function normalizeMiniMaxLanguageBoost(model, language) {
  const raw = String(language ?? '').trim().toLowerCase()
  if (!raw) return undefined
  const lang = MINIMAX_LANG_MAP[raw] ?? MINIMAX_LANG_MAP[raw.split('-')[0]] ?? raw
  const match = MINIMAX_LANGUAGES.find(v => v.toLowerCase() === lang.toLowerCase())
  if (/^speech-0[12]/iu.test(model) && ['Persian', 'Filipino', 'Tamil'].includes(match ?? '')) return undefined
  return match
}

function mapMiniMaxStatusCode(statusCode) {
  if ([1004, 1013, 2038, 2049].includes(statusCode)) {
    return { code: 'CUSTOM_ENGINE_AUTH_FAILED', errorKind: 'auth', scope: 'profile' }
  }
  if (statusCode === 1008) {
    return { code: 'CUSTOM_ENGINE_QUOTA_EXCEEDED', errorKind: 'quota', scope: 'profile' }
  }
  if ([1002, 1039, 1041, 1045, 2045, 2046, 2047, 2056].includes(statusCode)) {
    return { code: 'CUSTOM_ENGINE_RATE_LIMITED', errorKind: 'rate_limit' }
  }
  if ([1026, 1027].includes(statusCode)) {
    return { code: 'CUSTOM_ENGINE_CONTENT_BLOCKED', errorKind: 'content_blocked', scope: 'line' }
  }
  if ([1000, 1001, 1024, 1033, 2064].includes(statusCode)) {
    return { code: 'CUSTOM_ENGINE_UNAVAILABLE', errorKind: 'network' }
  }
  if ([2042, 2043, 2054].includes(statusCode)) {
    return { code: 'CUSTOM_ENGINE_VOICE_NOT_FOUND', errorKind: 'validation', scope: 'voice' }
  }
  if ([2022, 2069, 1042, 2014, 2013].includes(statusCode)) {
    return { code: 'CUSTOM_ENGINE_INVALID_REQUEST', errorKind: 'validation' }
  }
  return null
}

function buildMiniMaxError(httpStatus, baseStatus, msg, apiKey) {
  const mapped = Number.isInteger(baseStatus) ? mapMiniMaxStatusCode(baseStatus) : null
  const fallback = mapHttpStatusToCustomError(httpStatus || 500, false)
  const chosen = mapped ?? fallback
  const err = new Error(chosen.code)
  err.status = httpStatus
  err.vendorCode = baseStatus !== undefined ? String(baseStatus) : undefined
  err.errorKind = chosen.errorKind
  err.detail = redactSecret(msg || `MiniMax 错误码 ${baseStatus ?? httpStatus}`, [apiKey])
  err.scope = chosen.scope
    ?? (chosen.errorKind === 'validation'
      ? ([1042, 2014].includes(baseStatus) || (baseStatus === 2013 && /text|length|文本/iu.test(err.detail))
          ? 'line'
          : 'profile')
      : undefined)
  if (['auth', 'quota', 'content_blocked', 'validation'].includes(chosen.errorKind)) {
    err.noRetry = true
  }
  return err
}

function inferMiniMaxVoiceLanguage(item) {
  const direct = normalizeVoiceLanguageLabel(item?.language)
  if (direct) return direct
  const id = String(item?.voice_id ?? '').trim()
  if (/^(?:Chinese\s*\(Mandarin\)_|Cantonese_)/iu.test(id)) return 'Chinese'
  if (/^English_/iu.test(id)) return 'English'
  if (/^Japanese_/iu.test(id)) return 'Japanese'
  if (/^Spanish_/iu.test(id)) return 'Spanish'
  return undefined
}

export function createMiniMaxProvider({ profile, runtime, credentials, catalogCache = null }) {
  const engineId = 'custom:' + profile.id
  let localCache = null

  function cleanRoot(baseUrl) {
    const safe = cleanBaseUrl(baseUrl, DEFAULT_BASE_URL, { isLocal: false })
    const strippedSpeech = safe.replace(/\/v1\/t2a_v2$/iu, '').replace(/\/+$/u, '')
    return stripTrailingV1Path(strippedSpeech)
  }

  async function requestSpeech(chunk, { voiceId, speed, language, extraObj = {} }, { signal, key, maxAttempts, timeoutMs }) {
    const base = cleanRoot(profile.baseUrl || DEFAULT_BASE_URL)
    const model = String(profile.model ?? '').trim() || MANIFEST.defaultModel
    const voice = String(voiceId ?? '').trim() || MANIFEST.defaultVoice
    const format = profile.extra?.responseFormat === 'wav' ? 'wav' : 'mp3'

    const extraVoice = extraObj.voice_setting && typeof extraObj.voice_setting === 'object' && !Array.isArray(extraObj.voice_setting)
      ? extraObj.voice_setting
      : undefined
    const extraAudio = extraObj.audio_setting && typeof extraObj.audio_setting === 'object' && !Array.isArray(extraObj.audio_setting)
      ? extraObj.audio_setting
      : undefined

    const body = {
      ...extraObj,
      model,
      text: chunk,
      stream: false,
      output_format: 'hex',
      voice_setting: {
        ...(extraVoice ?? {}),
        voice_id: voice,
        ...(typeof speed === 'number' && Number.isFinite(speed) ? { speed: clampNumber(speed, 0.5, 2.0) } : {}),
        vol: extraVoice?.vol ?? 1.0,
        pitch: extraVoice?.pitch ?? 0,
      },
      audio_setting: {
        sample_rate: 32000,
        bitrate: 128000,
        channel: 1,
        ...(extraAudio ?? {}),
        format,
      },
    }
    if (Array.isArray(extraObj.timbre_weights) && extraObj.timbre_weights.length > 0) {
      delete body.voice_setting.voice_id
    } else {
      delete body.timbre_weights
    }
    if (format === 'wav') delete body.audio_setting.bitrate
    const rawLang = String(language ?? '').trim() || (typeof extraObj.language_boost === 'string' ? extraObj.language_boost : '')
    const langBoost = normalizeMiniMaxLanguageBoost(model, rawLang)
    delete body.language_boost
    if (langBoost) body.language_boost = langBoost

    const res = await runtime.request({
      engineId,
      kind: 'minimax',
      isLocal: false,
      url: `${base}/v1/t2a_v2`,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
      secrets: [key],
      ratePolicy: MANIFEST.ratePolicy,
      textLength: chunk.length,
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      onHttpError: ({ status, rawText }) => {
        const detail = readErrorDetail(rawText, status, [key])
        const codeNum = Number(detail.code)
        return buildMiniMaxError(status, Number.isInteger(codeNum) ? codeNum : undefined, detail.message, key)
      },
    })

    let parsed
    try { parsed = JSON.parse(res.text) }
    catch { throw new Error('AUDIO_DECODE_FAILED') }

    const baseStatus = parsed?.base_resp?.status_code
    if (Number.isInteger(baseStatus) && baseStatus !== 0) {
      throw buildMiniMaxError(res.status, baseStatus, parsed?.base_resp?.status_msg, key)
    }

    const hex = parsed?.data?.audio
    if (typeof hex !== 'string' || !hex.trim()) {
      throw new Error('AUDIO_DECODE_FAILED')
    }
    const buffer = hexToBuffer(hex)
    const detectedType = sniffAudioContainer(buffer) || (format === 'wav' ? 'audio/wav' : 'audio/mpeg')
    return { buffer, contentType: detectedType }
  }

  async function synthesize(part, context = {}) {
    const signal = context.signal
    const key = await credentials.getKey(profile.id)
    if (!key) throw new Error('CUSTOM_ENGINE_KEY_REQUIRED')
    const extraParsed = parseExtraBodyJson(profile.extra?.extraBodyJson)
    if (!extraParsed.ok) {
      throw Object.assign(new Error('CUSTOM_ENGINE_INVALID_REQUEST'), { detail: extraParsed.error, noRetry: true })
    }
    const maxChars = Math.min(
      MANIFEST.maxCharsPerRequest,
      Number.isSafeInteger(profile.maxChars) && profile.maxChars > 0 ? profile.maxChars : MANIFEST.maxCharsPerRequest,
    )
    return synthesizeInChunks({
      text: part.text,
      maxChars,
      signal,
      checkpoint: context.checkpoint,
      synthChunk: async chunk => requestSpeech(
        chunk,
        { voiceId: part.voiceId, speed: part.speed, language: part.language, extraObj: extraParsed.value ?? {} },
        { signal, key },
      ),
    })
  }

  async function probe({ voiceId, text, locale } = {}, { signal, timeoutMs = 15_000 } = {}) {
    const key = await credentials.getKey(profile.id)
    if (!key) throw new Error('CUSTOM_ENGINE_KEY_REQUIRED')
    const model = String(profile.model ?? '').trim() || MANIFEST.defaultModel
    const sampleText = resolveSafeProbeText('minimax', model, text || 'MiniMax 语音连接测试成功。', locale)
    const extraParsed = parseExtraBodyJson(profile.extra?.extraBodyJson)
    if (!extraParsed.ok) {
      throw Object.assign(new Error('CUSTOM_ENGINE_INVALID_REQUEST'), { detail: extraParsed.error, noRetry: true })
    }
    return synthesizeInChunks({
      text: sampleText,
      maxChars: MANIFEST.maxCharsPerRequest,
      signal,
      synthChunk: async chunk => requestSpeech(
        chunk,
        { voiceId: voiceId || profile.extra?.defaultVoice || MANIFEST.defaultVoice, extraObj: extraParsed.value ?? {} },
        { signal, key, maxAttempts: 1, timeoutMs },
      ),
    })
  }

  async function listVoicesDetailed({ signal, refresh = false } = {}) {
    const fallback = [...MINIMAX_STATIC_VOICES, ...manualVoicesFromProfile(profile)]
    const key = await credentials.getKey(profile.id)
    if (!key) {
      return catalogResult(fallback, { dynamicSupported: true, dynamicStatus: 'skipped_no_key' })
    }

    const fetcher = async reqSignal => {
      const base = cleanRoot(profile.baseUrl || DEFAULT_BASE_URL)
      const res = await runtime.request({
        engineId,
        kind: 'minimax',
        isLocal: false,
        url: `${base}/v1/get_voice`,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ voice_type: 'all' }),
        signal: reqSignal,
        secrets: [key],
        maxAttempts: 1,
        ratePolicy: MANIFEST.ratePolicy,
        onHttpError: ({ status, rawText }) => {
          const detail = readErrorDetail(rawText, status, [key])
          const codeNum = Number(detail.code)
          return buildMiniMaxError(status, Number.isInteger(codeNum) ? codeNum : undefined, detail.message, key)
        },
      })
      let parsed
      try { parsed = JSON.parse(res.text) }
      catch { throw Object.assign(new Error('CUSTOM_ENGINE_INVALID_REQUEST'), { detail: 'MiniMax 音色列表返回非 JSON 响应', noRetry: true }) }
      const baseStatus = parsed?.base_resp?.status_code
      if (Number.isInteger(baseStatus) && baseStatus !== 0) {
        throw buildMiniMaxError(res.status, baseStatus, parsed?.base_resp?.status_msg, key)
      }
      const seen = new Set()
      const collected = []
      const groups = [
        ['cloned', parsed?.voice_cloning],
        ['designed', parsed?.voice_generation],
        ['system', parsed?.system_voice],
      ]
      for (const [group, rows] of groups) {
        for (const item of rows ?? []) {
          const id = String(item?.voice_id ?? '').trim()
          if (!id || seen.has(id)) continue
          seen.add(id)
          const lang = inferMiniMaxVoiceLanguage(item)
          const desc = Array.isArray(item.description) ? item.description.join(' · ') : item.description
          collected.push({
            id,
            name: String(item.voice_name ?? '').trim() || id,
            source: 'dynamic',
            group,
            ...(lang ? { language: lang } : {}),
            ...(desc ? { description: String(desc) } : {}),
          })
        }
      }
      return catalogResult(collected.length > 0 ? collected : fallback, { dynamicSupported: true, dynamicStatus: 'ok' })
    }

    if (catalogCache) {
      return catalogCache.getOrFetch({
        provider: 'minimax',
        baseUrl: profile.baseUrl || DEFAULT_BASE_URL,
        model: String(profile.model ?? ''),
        apiKey: key,
        refresh,
        signal,
        fetcher,
        fallbackVoices: fallback,
        dynamicSupported: true,
      })
    }
    if (!refresh && localCache && Date.now() - localCache.at < 60_000) return localCache.result
    try {
      const result = await fetcher(signal)
      localCache = { at: Date.now(), result }
      return result
    } catch (err) {
      if (err?.message === 'CUSTOM_ENGINE_AUTH_FAILED' || err?.errorKind === 'auth') throw err
      return catalogResult(fallback, {
        dynamicSupported: true,
        dynamicStatus: 'fallback_static',
        errorMessage: redactSecret(err?.detail || err?.message, [key]),
      })
    }
  }

  async function listVoices(opts = {}) {
    return (await listVoicesDetailed(opts)).voices
  }

  return {
    id: engineId,
    kind: 'minimax',
    manifest: (_settings, status = {}) => customEngineManifest(profile, Boolean(status.customKeys?.[profile.id] ?? profile.hasKey)),
    synthesize,
    probe,
    listVoices,
    listVoicesDetailed,
  }
}
