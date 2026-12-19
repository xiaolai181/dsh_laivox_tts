// Local OpenAI TTS-compatible HTTP adapter (self-hosted open-source TTS services).
// Strictly adheres to OpenAI POST /v1/audio/speech (WAV/MP3 binary stream) & optional GET voices.
import { customEngineManifest } from '../../../domain/engine-caps.mjs'
import { getCustomProviderManifest } from '../../../domain/custom-providers.mjs'
import { redactSecret } from './request.mjs'
import { joinEndpoint, manualVoicesFromProfile, resolveSubUrl, synthesizeInChunks } from './synthesize-chunks.mjs'
import { catalogResult } from './voice-catalog.mjs'

export const DEFAULT_LOCAL_HTTP_URL = 'http://localhost:8880/v1/audio/speech'
const MANIFEST = getCustomProviderManifest('local-http')

export function createLocalHttpProvider({ profile, runtime, credentials, catalogCache = null }) {
  const engineId = 'custom:' + profile.id
  const allowInsecureHttp = Boolean(profile.extra?.allowInsecureHttp)
  let localCache = null

  async function optionalHeaders(withJson = false) {
    const key = await credentials.getKey(profile.id)
    const headers = {}
    if (withJson) headers['Content-Type'] = 'application/json'
    if (key) headers.Authorization = `Bearer ${key}`
    return { headers, secrets: key ? [key] : [], key: key ?? '' }
  }

  async function requestSpeech(chunk, { voiceId, instruct, speed }, { signal, maxAttempts, timeoutMs }) {
    const base = profile.baseUrl || DEFAULT_LOCAL_HTTP_URL
    const url = resolveSubUrl(base, '/v1/audio/speech')
    const format = ['wav', 'mp3'].includes(profile.extra?.responseFormat) ? profile.extra.responseFormat : 'wav'
    const { headers, secrets } = await optionalHeaders(true)
    const payload = {
      ...(profile.model ? { model: profile.model } : {}),
      input: chunk,
      voice: voiceId,
      response_format: format,
      ...(typeof speed === 'number' && Number.isFinite(speed) && speed !== 1 ? { speed } : {}),
      ...(profile.extra?.supportsInstruct && instruct ? { instructions: instruct } : {}),
    }
    return runtime.request({
      engineId,
      kind: 'local-http',
      isLocal: true,
      allowInsecureHttp,
      allowQuery: true,
      url,
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal,
      secrets,
      expectBinary: true,
      ratePolicy: MANIFEST?.ratePolicy,
      textLength: chunk.length,
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    })
  }

  async function synthesize(part, context = {}) {
    const signal = context.signal
    const maxChars = Number.isSafeInteger(profile.maxChars) && profile.maxChars > 0 ? profile.maxChars : 2000
    return synthesizeInChunks({
      text: part.text,
      maxChars,
      signal,
      checkpoint: context.checkpoint,
      synthChunk: async chunk => requestSpeech(
        chunk,
        { voiceId: part.voiceId, instruct: part.instruct, speed: part.speed },
        { signal },
      ),
    })
  }

  async function probe({ voiceId, text } = {}, { signal, timeoutMs = 15_000 } = {}) {
    const targetVoice = String(voiceId || profile.extra?.defaultVoice || 'alloy').trim()
    const sampleText = String(text ?? '').trim() || '你好，这是自建本地配音连接测试。'
    return synthesizeInChunks({
      text: sampleText,
      maxChars: 2000,
      signal,
      synthChunk: async chunk => requestSpeech(
        chunk,
        { voiceId: targetVoice },
        { signal, maxAttempts: 1, timeoutMs },
      ),
    })
  }

  async function listVoicesDetailed({ signal, refresh = false } = {}) {
    const manual = manualVoicesFromProfile(profile)
    const base = profile.baseUrl || DEFAULT_LOCAL_HTTP_URL
    const { headers, secrets, key } = await optionalHeaders(false)

    const fetcher = async reqSignal => {
      let lastErr = null
      for (const path of ['/v1/audio/voices', '/v1/voices']) {
        try {
          const url = joinEndpoint(base, path)
          const res = await runtime.request({
            engineId,
            kind: 'local-http',
            isLocal: true,
            allowInsecureHttp,
            allowQuery: true,
            url,
            method: 'GET',
            headers,
            signal: reqSignal,
            secrets,
            maxAttempts: 1,
            ratePolicy: MANIFEST?.ratePolicy,
          })
          const parsed = JSON.parse(res.text)
          const rawList = Array.isArray(parsed?.voices) ? parsed.voices : Array.isArray(parsed) ? parsed : []
          const mapped = rawList.map(item => (typeof item === 'string'
            ? { id: item, name: item, source: 'dynamic', group: 'system' }
            : {
                id: String(item?.id ?? item?.voice_id ?? '').trim(),
                name: String(item?.name ?? item?.id ?? item?.voice_id ?? '').trim(),
                source: 'dynamic',
                group: 'system',
                ...(item?.gender ? { gender: item.gender } : {}),
                ...(item?.language ? { language: item.language } : {}),
              })).filter(v => v.id)
          if (mapped.length > 0) {
            return catalogResult([...mapped, ...manual], { dynamicSupported: true, dynamicStatus: 'ok' })
          }
        } catch (err) {
          lastErr = err
          if (err?.message === 'CUSTOM_ENGINE_AUTH_FAILED' || reqSignal?.aborted) throw err
        }
      }
      if (manual.length > 0) {
        return catalogResult(manual, {
          dynamicSupported: true,
          dynamicStatus: 'fallback_static',
          ...(lastErr ? { errorMessage: redactSecret(lastErr.detail || lastErr.message, secrets) } : {}),
        })
      }
      if (lastErr) throw lastErr
      return catalogResult([], { dynamicSupported: true, dynamicStatus: 'ok' })
    }

    if (catalogCache) {
      return catalogCache.getOrFetch({
        provider: 'local-http',
        baseUrl: base,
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
        errorMessage: redactSecret(err?.detail || err?.message, secrets),
      })
    }
  }

  async function listVoices(opts = {}) {
    return (await listVoicesDetailed(opts)).voices
  }

  return {
    id: engineId,
    kind: 'local-http',
    manifest: (_settings, status = {}) => customEngineManifest(profile, Boolean(status.customKeys?.[profile.id] ?? profile.hasKey)),
    synthesize,
    probe,
    listVoices,
    listVoicesDetailed,
  }
}
