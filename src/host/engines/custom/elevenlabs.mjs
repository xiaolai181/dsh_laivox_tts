// ElevenLabs TTS adapter with model-specific 422 guards (language_code & speed),
// dynamic maximum-concurrent-requests adaptation, and paginated /v2/voices catalog.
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
  normalizeVoiceLanguageLabel,
  readErrorDetail,
  readPositiveHeaderNumber,
  redactSecret,
  stripTrailingV1Path,
} from './request.mjs'
import { manualVoicesFromProfile, synthesizeInChunks } from './synthesize-chunks.mjs'
import { catalogResult } from './voice-catalog.mjs'

const MANIFEST = getCustomProviderManifest('elevenlabs')
const DEFAULT_BASE_URL = MANIFEST.defaultBaseUrl

const LANG_ISO_MAP = {
  Chinese: 'zh',
  Japanese: 'ja',
  Spanish: 'es',
  English: 'en',
}

function mapElevenLabsError(status, detailStatus) {
  const s = String(detailStatus ?? '').trim().toLowerCase()
  if (s === 'quota_exceeded') return { code: 'CUSTOM_ENGINE_QUOTA_EXCEEDED', errorKind: 'quota', scope: 'profile' }
  if (['detected_unusual_activity', 'paid_plan_required', 'invalid_api_key', 'missing_permissions'].includes(s)) {
    return { code: 'CUSTOM_ENGINE_AUTH_FAILED', errorKind: 'auth', scope: 'profile' }
  }
  if (['too_many_concurrent_requests', 'rate_limited', 'system_busy'].includes(s)) {
    return { code: 'CUSTOM_ENGINE_RATE_LIMITED', errorKind: 'rate_limit' }
  }
  if (s === 'voice_not_found') {
    return { code: 'CUSTOM_ENGINE_VOICE_NOT_FOUND', errorKind: 'validation', scope: 'voice' }
  }
  return mapHttpStatusToCustomError(status, false)
}

function buildElevenLabsError({ status, headers, rawText, key }) {
  const detail = readErrorDetail(rawText, status, [key])
  const rawDetail = detail.json?.detail
  let detailStatus = detail.code
  let message = detail.message
  if (rawDetail && typeof rawDetail === 'object' && !Array.isArray(rawDetail)) {
    if (typeof rawDetail.status === 'string') detailStatus = redactSecret(rawDetail.status, [key])
    if (typeof rawDetail.message === 'string' && rawDetail.message.trim()) {
      message = redactSecret(rawDetail.message.trim(), [key])
    }
  }
  if (detailStatus === 'detected_unusual_activity') {
    message += '（试用档位检测到异常活动，请检查代理或账户限制）'
  }
  if (detailStatus === 'paid_plan_required') {
    message += '（需要升级服务商套餐方案）'
  }
  const mapped = mapElevenLabsError(status, detailStatus)
  const err = new Error(mapped.code)
  err.status = status
  err.vendorCode = detailStatus
  err.errorKind = mapped.errorKind
  err.detail = message
  err.concurrencyHint = readPositiveHeaderNumber({ headers }, 'maximum-concurrent-requests')
  err.scope = mapped.scope ?? (status === 422 && /text|length/iu.test(message) ? 'line' : undefined)
  if (['auth', 'quota', 'content_blocked', 'validation'].includes(mapped.errorKind)) {
    err.noRetry = true
  }
  return err
}

export function createElevenLabsProvider({ profile, runtime, credentials, catalogCache = null }) {
  const engineId = 'custom:' + profile.id
  let localCache = null

  function cleanRoot(baseUrl) {
    const safe = cleanBaseUrl(baseUrl, DEFAULT_BASE_URL, { isLocal: false })
    const stripped = safe.replace(/\/v1\/(?:text-to-speech|audio\/speech).*$/iu, '').replace(/\/+$/u, '')
    return stripTrailingV1Path(stripped)
  }

  async function requestSpeech(chunk, { voiceId, speed, language }, { signal, key, maxAttempts, timeoutMs }) {
    if (!voiceId) throw new Error('VOICE_UNAVAILABLE')
    const base = cleanRoot(profile.baseUrl || DEFAULT_BASE_URL)
    const model = String(profile.model ?? '').trim() || MANIFEST.defaultModel
    const body = {
      text: chunk,
      model_id: model,
    }
    // eleven_multilingual_v2 rejects language_code with HTTP 422.
    if (['eleven_flash_v2_5', 'eleven_turbo_v2_5', 'eleven_v3', 'eleven_v4', 'eleven_v4_turbo'].includes(model)) {
      const lang = normalizeVoiceLanguageLabel(language)
      const iso = LANG_ISO_MAP[lang ?? '']
      if (iso) body.language_code = iso
    }
    // eleven_v3 and eleven_v4 series reject voice_settings.speed with HTTP 422.
    if (!/^eleven_v[34](?:$|_)/iu.test(model) && typeof speed === 'number' && Number.isFinite(speed) && speed !== 1) {
      body.voice_settings = { speed: clampNumber(speed, 0.7, 1.2) }
    }

    const endpoint = `${base}/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`
    return await runtime.request({
      engineId,
      kind: 'elevenlabs',
      isLocal: false,
      allowQuery: true,
      url: endpoint,
      method: 'POST',
      headers: {
        'xi-api-key': key,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      },
      body: JSON.stringify(body),
      signal,
      secrets: [key],
      expectBinary: true,
      ratePolicy: MANIFEST.ratePolicy,
      textLength: chunk.length,
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      onHttpError: ({ status, headers, rawText }) => buildElevenLabsError({ status, headers, rawText, key }),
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
      synthChunk: async chunk => requestSpeech(
        chunk,
        { voiceId: part.voiceId, speed: part.speed, language: part.language },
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
    const sampleText = resolveSafeProbeText('elevenlabs', model, text || 'ElevenLabs voice connection test succeeded.', locale)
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
      provider: 'elevenlabs',
      engineId,
      baseUrl: base,
      apiKey: key,
      runtime,
      signal: reqSignal,
      onHttpError: ({ status, headers, rawText }) => buildElevenLabsError({ status, headers, rawText, key }),
    })

    if (catalogCache) {
      return catalogCache.getOrFetch({
        provider: 'elevenlabs',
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
    kind: 'elevenlabs',
    manifest: (_settings, status = {}) => customEngineManifest(profile, Boolean(status.customKeys?.[profile.id] ?? profile.hasKey)),
    synthesize,
    probe,
    listVoices,
    listVoicesDetailed,
  }
}
