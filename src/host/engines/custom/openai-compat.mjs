// Legacy compatibility adapter for existing openai-compat custom engine profiles.
import { customEngineManifest } from '../../../domain/engine-caps.mjs'
import { getCustomProviderManifest, parseExtraBodyJson } from '../../../domain/custom-providers.mjs'
import { redactSecret } from './request.mjs'
import { joinEndpoint, manualVoicesFromProfile, resolveSubUrl, synthesizeInChunks } from './synthesize-chunks.mjs'
import { catalogResult } from './voice-catalog.mjs'

const MANIFEST = getCustomProviderManifest('openai-compat')

export function createOpenAiCompatProvider({ profile, runtime, credentials, catalogCache = null }) {
  const engineId = 'custom:' + profile.id
  let localCache = null

  async function requestSpeech(chunk, { voiceId, speed, extraBody }, { signal, key, maxAttempts, timeoutMs }) {
    const url = resolveSubUrl(profile.baseUrl, '/v1/audio/speech')
    const format = ['mp3', 'wav'].includes(profile.extra?.responseFormat) ? profile.extra.responseFormat : 'mp3'
    const payload = {
      ...(extraBody ?? {}),
      ...(profile.model ? { model: profile.model } : {}),
      input: chunk,
      voice: voiceId,
      response_format: format,
      ...(typeof speed === 'number' && Number.isFinite(speed) ? { speed } : {}),
    }
    return runtime.request({
      engineId,
      kind: 'openai-compat',
      isLocal: false,
      url,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal,
      secrets: [key],
      expectBinary: true,
      ratePolicy: MANIFEST?.ratePolicy,
      textLength: chunk.length,
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    })
  }

  async function synthesize(part, context = {}) {
    const signal = context.signal
    const key = await credentials.getKey(profile.id)
    if (!key) throw new Error('CUSTOM_ENGINE_KEY_REQUIRED')
    const extraParsed = parseExtraBodyJson(profile.extra?.extraBodyJson)
    if (!extraParsed.ok) {
      throw Object.assign(new Error('CUSTOM_ENGINE_INVALID_REQUEST'), { detail: extraParsed.error, noRetry: true })
    }
    const maxChars = Number.isSafeInteger(profile.maxChars) && profile.maxChars > 0 ? profile.maxChars : 2000
    return synthesizeInChunks({
      text: part.text,
      maxChars,
      signal,
      checkpoint: context.checkpoint,
      synthChunk: async chunk => requestSpeech(
        chunk,
        { voiceId: part.voiceId, speed: part.speed, extraBody: extraParsed.value },
        { signal, key },
      ),
    })
  }

  async function probe({ voiceId, text } = {}, { signal, timeoutMs = 15_000 } = {}) {
    const key = await credentials.getKey(profile.id)
    if (!key) throw new Error('CUSTOM_ENGINE_KEY_REQUIRED')
    const extraParsed = parseExtraBodyJson(profile.extra?.extraBodyJson)
    if (!extraParsed.ok) {
      throw Object.assign(new Error('CUSTOM_ENGINE_INVALID_REQUEST'), { detail: extraParsed.error, noRetry: true })
    }
    const sampleText = String(text ?? '').trim() || 'Voice connection test.'
    return synthesizeInChunks({
      text: sampleText,
      maxChars: 2000,
      signal,
      synthChunk: async chunk => requestSpeech(
        chunk,
        { voiceId: voiceId || profile.extra?.defaultVoice || 'alloy', extraBody: extraParsed.value },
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
    const fetcher = async reqSignal => {
      const url = joinEndpoint(profile.baseUrl, '/v1/audio/voices')
      const res = await runtime.request({
        engineId,
        kind: 'openai-compat',
        isLocal: false,
        url,
        method: 'GET',
        headers: { Authorization: `Bearer ${key}` },
        signal: reqSignal,
        secrets: [key],
        maxAttempts: 1,
        ratePolicy: MANIFEST?.ratePolicy,
      })
      const parsed = JSON.parse(res.text)
      const items = Array.isArray(parsed?.voices) ? parsed.voices : Array.isArray(parsed?.data) ? parsed.data : []
      const normalized = items.map(v => ({
        id: String(v?.id ?? v?.voice_id ?? '').trim(),
        name: String(v?.name ?? v?.id ?? v?.voice_id ?? '').trim(),
        source: 'dynamic',
        group: 'system',
        ...(v?.gender ? { gender: v.gender } : {}),
      })).filter(v => v.id)
      const merged = normalized.length ? normalized : manual
      return catalogResult(merged, { dynamicSupported: true, dynamicStatus: 'ok' })
    }

    if (catalogCache) {
      return catalogCache.getOrFetch({
        provider: 'openai-compat',
        baseUrl: profile.baseUrl,
        model: String(profile.model ?? ''),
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
      if (err?.message === 'CUSTOM_ENGINE_AUTH_FAILED') throw err
      return catalogResult(manual, {
        dynamicSupported: true,
        dynamicStatus: manual.length ? 'fallback_static' : 'error',
        errorMessage: redactSecret(err?.detail || err?.message, [key]),
      })
    }
  }

  async function listVoices(opts = {}) {
    return (await listVoicesDetailed(opts)).voices
  }

  return {
    id: engineId,
    kind: 'openai-compat',
    manifest: (_settings, status = {}) => customEngineManifest(profile, Boolean(status.customKeys?.[profile.id] ?? profile.hasKey)),
    synthesize,
    probe,
    listVoices,
    listVoicesDetailed,
  }
}
