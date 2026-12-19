// Breeze Blue TTS adapter with strict whitelist JSON (no extraBody),
// history-item-id zero-retry protection, INVALID_INSTRUCTION single fallback, and paged voices.
import { customEngineManifest } from '../../../domain/engine-caps.mjs'
import {
  getCustomProviderManifest,
  resolveSafeProbeText,
} from '../../../domain/custom-providers.mjs'
import { fetchPagedVoices } from './paged-voices.mjs'
import {
  clampNumber,
  cleanBaseUrl,
  mapHttpStatusToCustomError,
  readErrorDetail,
  redactSecret,
  stripTrailingV1Path,
} from './request.mjs'
import { manualVoicesFromProfile, synthesizeInChunks } from './synthesize-chunks.mjs'
import { catalogResult } from './voice-catalog.mjs'

const MANIFEST = getCustomProviderManifest('breeze')
const DEFAULT_BASE_URL = MANIFEST.defaultBaseUrl

const BREEZE_LANG_TO_ISO = {
  chinese: 'zh',
  zh: 'zh',
  english: 'en',
  en: 'en',
  japanese: 'ja',
  ja: 'ja',
  korean: 'ko',
  ko: 'ko',
  spanish: 'es',
  es: 'es',
  french: 'fr',
  fr: 'fr',
  german: 'de',
  de: 'de',
  russian: 'ru',
  ru: 'ru',
  portuguese: 'pt',
  pt: 'pt',
  italian: 'it',
  it: 'it',
}

function mapBreezeCodeToError(status, code) {
  switch (code) {
    case 'FORBIDDEN':
    case 'AUTH_REQUIRED':
      return { code: 'CUSTOM_ENGINE_AUTH_FAILED', errorKind: 'auth', scope: 'profile' }
    case 'BILLING_INSUFFICIENT_CREDITS':
    case 'API_KEY_CREDIT_LIMIT_EXCEEDED':
      return { code: 'CUSTOM_ENGINE_QUOTA_EXCEEDED', errorKind: 'quota', scope: 'profile' }
    case 'RESOURCE_NOT_FOUND':
      return { code: 'CUSTOM_ENGINE_VOICE_NOT_FOUND', errorKind: 'validation', scope: 'voice' }
    case 'BAD_REQUEST':
    case 'INVALID_INSTRUCTION':
    case 'VALIDATION_ERROR':
      return { code: 'CUSTOM_ENGINE_INVALID_REQUEST', errorKind: 'validation' }
    case 'GENERATION_CONCURRENCY_EXCEEDED':
    case 'GENERATION_CAPACITY_EXCEEDED':
    case 'RATE_LIMITED':
      return { code: 'CUSTOM_ENGINE_RATE_LIMITED', errorKind: 'rate_limit' }
    case 'GENERATION_FAILED':
    case 'GENERATION_INTERRUPTED':
    case 'DISPATCH_TIMEOUT':
    case 'INTERNAL_ERROR':
    case 'GENERATION_TIMEOUT':
      return { code: 'CUSTOM_ENGINE_UNAVAILABLE', errorKind: 'network' }
    default:
      return mapHttpStatusToCustomError(status, false)
  }
}

export function createBreezeProvider({ profile, runtime, credentials, catalogCache = null }) {
  const engineId = 'custom:' + profile.id
  let localCache = null

  function cleanRoot(baseUrl) {
    const safe = cleanBaseUrl(baseUrl, DEFAULT_BASE_URL, { isLocal: false })
    const stripped = safe.replace(/\/v1\/(?:text-to-speech|audio\/speech).*$/iu, '').replace(/\/+$/u, '')
    return stripTrailingV1Path(stripped)
  }

  function breezeSpeechUrl(baseUrl, voiceId, format) {
    const root = cleanRoot(baseUrl || DEFAULT_BASE_URL)
    return `${root}/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${encodeURIComponent(format)}&delivery=sync`
  }

  function buildBreezeError({ status, headers, rawText, key, hasInstruction = false }) {
    const historyId = headers?.get?.('history-item-id')?.trim()
    if (historyId) {
      const err = new Error('CUSTOM_ENGINE_UNAVAILABLE')
      err.status = status
      err.errorKind = 'network'
      err.noRetry = true
      err.detail = redactSecret(`请求可能已受理，未自动重发 (history-item-id: ${historyId})`, [key])
      return err
    }
    const detail = readErrorDetail(rawText, status, [key])
    const mapped = mapBreezeCodeToError(status, detail.code)
    const err = new Error(mapped.code)
    err.status = status
    err.vendorCode = detail.code
    err.errorKind = mapped.errorKind
    err.detail = detail.message
    const isInvalidInstruction = hasInstruction
      && mapped.errorKind === 'validation'
      && (detail.code === 'INVALID_INSTRUCTION' || ([400, 422].includes(status) && /instructions?/iu.test(detail.message)))
    if (isInvalidInstruction) {
      err.allowOmitInstruction = true
      err.scope = 'line'
    } else {
      err.scope = mapped.scope
        ?? (mapped.errorKind === 'validation'
          ? (/voice/iu.test(detail.message) ? 'voice' : /text|input|content/iu.test(detail.message) ? 'line' : 'profile')
          : undefined)
    }
    const retryAfterSec = Number(detail.json?.meta?.retry_after_seconds)
    if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
      err.retryAfterMs = Math.min(30_000, Math.round(retryAfterSec * 1000))
    }
    if (['auth', 'quota', 'content_blocked', 'validation'].includes(mapped.errorKind)) {
      err.noRetry = true
    }
    return err
  }

  async function requestSpeech(chunk, { voiceId, instruct, speed, language, omitInstruction = false }, { signal, key, maxAttempts, timeoutMs }) {
    if (!voiceId) throw new Error('VOICE_UNAVAILABLE')
    const format = profile.extra?.responseFormat === 'wav' ? 'wav_24000' : 'mp3'
    const url = breezeSpeechUrl(profile.baseUrl || DEFAULT_BASE_URL, voiceId, format)
    const model = String(profile.model ?? '').trim()
    // Breeze rejects unknown fields with 422: strictly whitelist payload keys.
    const whitelistBody = {
      text: chunk,
      ...(model ? { model_id: model } : {}),
    }
    const langKey = String(language ?? '').trim().toLowerCase()
    const langCode = langKey ? BREEZE_LANG_TO_ISO[langKey.split(/[-_]/u)[0]] : undefined
    if (langCode && (model.toLowerCase() !== 'breeze-tts-2' || ['zh', 'en'].includes(langCode))) {
      whitelistBody.language_code = langCode
    }
    const activeInstruct = !omitInstruction && instruct ? String(instruct).trim() : ''
    if (activeInstruct) {
      whitelistBody.instructions = activeInstruct
    }
    if (typeof speed === 'number' && Number.isFinite(speed) && speed !== 1) {
      whitelistBody.voice_settings = { speed: clampNumber(speed, 0.5, 2.0) }
    }

    return await runtime.request({
      engineId,
      kind: 'breeze',
      isLocal: false,
      allowQuery: true,
      url,
      method: 'POST',
      headers: {
        'xi-api-key': key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(whitelistBody),
      signal,
      secrets: [key],
      expectBinary: true,
      ratePolicy: MANIFEST.ratePolicy,
      textLength: chunk.length,
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      onHttpError: ({ status, headers, rawText }) => buildBreezeError({
        status,
        headers,
        rawText,
        key,
        hasInstruction: Boolean(activeInstruct),
      }),
    })
  }

  async function synthesize(part, context = {}) {
    const signal = context.signal
    const key = await credentials.getKey(profile.id)
    if (!key) throw new Error('CUSTOM_ENGINE_KEY_REQUIRED')
    if (!part?.voiceId) throw new Error('VOICE_UNAVAILABLE')
    const maxChars = Math.min(
      MANIFEST.maxCharsPerRequest,
      Number.isSafeInteger(profile.maxChars) && profile.maxChars > 0 ? profile.maxChars : MANIFEST.maxCharsPerRequest,
    )
    return synthesizeInChunks({
      text: part.text,
      maxChars,
      signal,
      checkpoint: context.checkpoint,
      synthChunk: async (chunk, { omitInstruction = false } = {}) => requestSpeech(
        chunk,
        { voiceId: part.voiceId, instruct: part.instruct, speed: part.speed, language: part.language, omitInstruction },
        { signal, key },
      ),
    })
  }

  async function probe({ voiceId, text, locale } = {}, { signal, timeoutMs = 15_000 } = {}) {
    const key = await credentials.getKey(profile.id)
    if (!key) throw new Error('CUSTOM_ENGINE_KEY_REQUIRED')
    const resolvedVoice = String(voiceId || profile.extra?.defaultVoice || '').trim()
    if (!resolvedVoice) throw new Error('VOICE_UNAVAILABLE')
    const model = String(profile.model ?? '').trim() || MANIFEST.defaultModel
    const sampleText = resolveSafeProbeText('breeze', model, text || 'Breeze Blue connection test succeeded.', locale)
    return synthesizeInChunks({
      text: sampleText,
      maxChars: MANIFEST.maxCharsPerRequest,
      signal,
      synthChunk: async chunk => requestSpeech(
        chunk,
        { voiceId: resolvedVoice },
        { signal, key, maxAttempts: 1, timeoutMs },
      ),
    })
  }

  async function listVoicesDetailed({ signal, refresh = false } = {}) {
    const manual = manualVoicesFromProfile(profile)
    const key = await credentials.getKey(profile.id)
    if (!key) {
      return catalogResult(manual, { dynamicSupported: true, dynamicStatus: 'skipped_no_key' })
    }
    const base = cleanRoot(profile.baseUrl || DEFAULT_BASE_URL)
    const fetcher = reqSignal => fetchPagedVoices({
      provider: 'breeze',
      engineId,
      baseUrl: base,
      apiKey: key,
      runtime,
      signal: reqSignal,
      onHttpError: ({ status, headers, rawText }) => buildBreezeError({ status, headers, rawText, key }),
    })

    if (catalogCache) {
      return catalogCache.getOrFetch({
        provider: 'breeze',
        baseUrl: base,
        model: '',
        apiKey: key,
        refresh,
        signal,
        fetcher,
        fallbackVoices: manual,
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
      return catalogResult(manual, {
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
    kind: 'breeze',
    manifest: (_settings, status = {}) => customEngineManifest(profile, Boolean(status.customKeys?.[profile.id] ?? profile.hasKey)),
    synthesize,
    probe,
    listVoices,
    listVoicesDetailed,
  }
}
