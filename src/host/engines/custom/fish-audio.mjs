// Fish Audio TTS adapter with model request header, s3-pro-free concurrency cap,
// x-fish-error-code / 402 spend limit mapping, and personal/public model catalog with sample URLs.
import { customEngineManifest } from '../../../domain/engine-caps.mjs'
import {
  getCustomProviderManifest,
  resolveSafeProbeText,
} from '../../../domain/custom-providers.mjs'
import {
  assertSafePreviewUrl,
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

const MANIFEST = getCustomProviderManifest('fish-audio')
const DEFAULT_BASE_URL = MANIFEST.defaultBaseUrl

const FISH_LANG_MAP = {
  Chinese: 'zh-CN',
  English: 'en',
  Japanese: 'ja',
  Spanish: 'es',
}

function buildFishError({ status, headers, rawText, key, synthesis = false }) {
  const detail = readErrorDetail(rawText, status, [key])
  const rawVendor = headers?.get?.('x-fish-error-code') || detail.code
  const vendorCode = rawVendor ? redactSecret(String(rawVendor), [key]) : undefined
  const isVoiceErr = synthesis && [400, 403, 404, 422].includes(status) && /model|reference|private|access|voice/iu.test(detail.message)
  const msg = status === 402
    ? (vendorCode === 'api_key_spend_limit_exceeded' ? 'API Key 消费上限已满' : '账户余额不足')
    : detail.message
  const mapped = isVoiceErr
    ? { code: 'CUSTOM_ENGINE_VOICE_NOT_FOUND', errorKind: 'validation', scope: 'voice' }
    : mapHttpStatusToCustomError(status, false)
  const err = new Error(mapped.code)
  err.status = status
  err.vendorCode = vendorCode
  err.errorKind = mapped.errorKind
  err.detail = msg
  err.scope = mapped.scope ?? (status === 422 && /text|length|content/iu.test(msg) ? 'line' : undefined)
  if (['auth', 'quota', 'content_blocked', 'validation'].includes(mapped.errorKind)) {
    err.noRetry = true
  }
  return err
}

export function createFishAudioProvider({ profile, runtime, credentials, catalogCache = null }) {
  const engineId = 'custom:' + profile.id
  let localCache = null

  function cleanRoot(baseUrl) {
    const safe = cleanBaseUrl(baseUrl, DEFAULT_BASE_URL, { isLocal: false })
    const stripped = safe.replace(/\/v1\/tts$/iu, '').replace(/\/+$/u, '')
    return stripTrailingV1Path(stripped)
  }

  function effectiveRatePolicy(model) {
    return String(model ?? '').trim() === 's3-pro-free'
      ? { ...MANIFEST.ratePolicy, maxConcurrent: 2 }
      : MANIFEST.ratePolicy
  }

  async function requestSpeech(chunk, { voiceId, speed, language }, { signal, key, maxAttempts, timeoutMs }) {
    const base = cleanRoot(profile.baseUrl || DEFAULT_BASE_URL)
    const model = String(profile.model ?? '').trim() || MANIFEST.defaultModel
    const voice = String(voiceId ?? '').trim() || 'default'
    const format = profile.extra?.responseFormat === 'wav' ? 'wav' : 'mp3'
    const normLang = normalizeVoiceLanguageLabel(language)
    const mappedLang = FISH_LANG_MAP[normLang ?? '']

    const body = {
      text: chunk,
      format,
      latency: 'normal',
      normalize: true,
      ...(mappedLang ? { language: mappedLang } : {}),
    }
    if (voice !== 'default') {
      body.reference_id = voice
    }
    if (typeof speed === 'number' && Number.isFinite(speed) && speed !== 1) {
      body.prosody = { speed: clampNumber(speed, 0.5, 2.0) }
    }

    return await runtime.request({
      engineId,
      kind: 'fish-audio',
      isLocal: false,
      url: `${base}/v1/tts`,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        model,
      },
      body: JSON.stringify(body),
      signal,
      secrets: [key],
      expectBinary: true,
      ratePolicy: effectiveRatePolicy(model),
      textLength: chunk.length,
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      onHttpError: ({ status, headers, rawText }) => buildFishError({ status, headers, rawText, key, synthesis: true }),
    })
  }

  async function synthesize(part, context = {}) {
    const signal = context.signal
    const key = await credentials.getKey(profile.id)
    if (!key) throw new Error('CUSTOM_ENGINE_KEY_REQUIRED')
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
    const model = String(profile.model ?? '').trim() || MANIFEST.defaultModel
    const sampleText = resolveSafeProbeText('fish-audio', model, text || 'Fish Audio 连接测试成功。', locale)
    return synthesizeInChunks({
      text: sampleText,
      maxChars: MANIFEST.maxCharsPerRequest,
      signal,
      synthChunk: async chunk => requestSpeech(
        chunk,
        { voiceId: voiceId || profile.extra?.defaultVoice || 'default' },
        { signal, key, maxAttempts: 1, timeoutMs },
      ),
    })
  }

  async function fetchModelList(base, key, path, reqSignal) {
    const res = await runtime.request({
      engineId,
      kind: 'fish-audio',
      isLocal: false,
      allowQuery: true,
      url: `${base}${path}`,
      method: 'GET',
      headers: { Authorization: `Bearer ${key}` },
      signal: reqSignal,
      secrets: [key],
      maxAttempts: 1,
      ratePolicy: MANIFEST.ratePolicy,
      onHttpError: ({ status, headers, rawText }) => buildFishError({ status, headers, rawText, key, synthesis: false }),
    })
    let parsed
    try { parsed = JSON.parse(res.text) }
    catch { throw Object.assign(new Error('CUSTOM_ENGINE_INVALID_REQUEST'), { detail: 'Fish Audio 模型列表返回非 JSON 响应', noRetry: true }) }
    const rows = Array.isArray(parsed?.items) ? parsed.items : Array.isArray(parsed?.data) ? parsed.data : []
    const out = []
    for (const item of rows) {
      const id = String(item?._id ?? item?.id ?? '').trim()
      if (!id) continue
      if (item.type && item.type !== 'tts') continue
      if (item.state && item.state !== 'trained' && item.state !== 'ready') continue
      const tags = Array.isArray(item.tags) ? item.tags.filter(t => typeof t === 'string') : []
      const languages = Array.isArray(item.languages)
        ? item.languages.map(normalizeVoiceLanguageLabel).filter(Boolean)
        : []
      const samples = Array.isArray(item.samples) ? item.samples : []
      const previewUrl = samples.map(s => assertSafePreviewUrl(s?.audio)).find(Boolean)
      out.push({
        id,
        name: String(item.title ?? id).trim() || id,
        ...(languages[0] ? { language: languages[0] } : {}),
        ...(languages.length ? { supportedLanguages: languages } : {}),
        group: path.includes('self=true') ? 'personal' : 'public',
        ...(tags.length ? { tags: tags.slice(0, 6) } : {}),
        ...(typeof item.description === 'string' && item.description.trim() ? { description: item.description.trim() } : {}),
        ...(tags.find(t => /^(male|female)$/iu.test(t)) ? { gender: tags.find(t => /^(male|female)$/iu.test(t)).toLowerCase() } : {}),
        ...(previewUrl ? { previewUrl } : {}),
        ...(!previewUrl && samples.some(s => Boolean(s?.audio)) ? { previewUnavailable: true } : {}),
        source: 'dynamic',
      })
    }
    return { voices: out, rawCount: rows.length }
  }

  async function listVoicesDetailed({ signal, refresh = false } = {}) {
    const manual = manualVoicesFromProfile(profile)
    const key = await credentials.getKey(profile.id)
    if (!key) {
      return catalogResult(manual, { dynamicSupported: true, dynamicStatus: 'skipped_no_key' })
    }
    const base = cleanRoot(profile.baseUrl || DEFAULT_BASE_URL)
    const fetcher = async reqSignal => {
      const paths = [
        '/model?self=true&page_size=50',
        '/model?language=zh&page_size=50&sort_by=task_count',
      ]
      const [selfRes, publicRes] = await Promise.allSettled(paths.map(p => fetchModelList(base, key, p, reqSignal)))
      reqSignal?.throwIfAborted?.()
      const rows = []
      for (const result of [selfRes, publicRes]) {
        if (result.status === 'fulfilled') {
          rows.push(...result.value.voices)
        } else if (reqSignal?.aborted || result.reason?.message === 'CUSTOM_ENGINE_AUTH_FAILED' || result.reason?.errorKind === 'auth') {
          throw result.reason
        }
      }
      if (selfRes.status === 'rejected' && publicRes.status === 'rejected') {
        throw selfRes.reason
      }
      return catalogResult([...rows, ...manual], {
        dynamicSupported: true,
        dynamicStatus: (selfRes.status === 'rejected' || publicRes.status === 'rejected') ? 'partial' : 'ok',
        completeGroups: [selfRes, publicRes].flatMap((r, i) => (
          r.status === 'fulfilled' && r.value.rawCount < 50
            ? [i === 0 ? 'personal' : 'public']
            : []
        )),
        truncated: [selfRes, publicRes].some(r => r.status === 'fulfilled' && r.value.rawCount >= 50),
      })
    }

    if (catalogCache) {
      return catalogCache.getOrFetch({
        provider: 'fish-audio',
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
    kind: 'fish-audio',
    manifest: (_settings, status = {}) => customEngineManifest(profile, Boolean(status.customKeys?.[profile.id] ?? profile.hasKey)),
    synthesize,
    probe,
    listVoices,
    listVoicesDetailed,
  }
}
