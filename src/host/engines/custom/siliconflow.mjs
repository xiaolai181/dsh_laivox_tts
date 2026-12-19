// SiliconFlow (CosyVoice2 / MOSS-TTSD) TTS adapter with dual endpoints,
// <|endofprompt|> instruction injection, extraBody support, and cloned voice catalog.
import { customEngineManifest } from '../../../domain/engine-caps.mjs'
import {
  getCustomProviderManifest,
  parseExtraBodyJson,
  resolveSafeProbeText,
} from '../../../domain/custom-providers.mjs'
import {
  clampNumber,
  cleanBaseUrl,
  mapHttpStatusToCustomError,
  normalizeVoiceLanguageLabel,
  readErrorDetail,
  redactSecret,
} from './request.mjs'
import { manualVoicesFromProfile, synthesizeInChunks } from './synthesize-chunks.mjs'
import { catalogResult } from './voice-catalog.mjs'

const MANIFEST = getCustomProviderManifest('siliconflow')
const DEFAULT_BASE_URL = MANIFEST.defaultBaseUrl

export const SILICONFLOW_STATIC_VOICES = Object.freeze([
  { id: 'alex', name: 'Alex（男 · 沉稳）', gender: 'male', source: 'static', group: 'system' },
  { id: 'benjamin', name: 'Benjamin（男 · 低沉）', gender: 'male', source: 'static', group: 'system' },
  { id: 'charles', name: 'Charles（男 · 磁性）', gender: 'male', source: 'static', group: 'system' },
  { id: 'david', name: 'David（男 · 欢快）', gender: 'male', source: 'static', group: 'system' },
  { id: 'anna', name: 'Anna（女 · 沉稳）', gender: 'female', source: 'static', group: 'system' },
  { id: 'bella', name: 'Bella（女 · 激情）', gender: 'female', source: 'static', group: 'system' },
  { id: 'claire', name: 'Claire（女 · 温柔）', gender: 'female', source: 'static', group: 'system' },
  { id: 'diana', name: 'Diana（女 · 欢快）', gender: 'female', source: 'static', group: 'system' },
])

export function resolveSiliconFlowVoice(model, voice) {
  const v = String(voice ?? '').trim() || MANIFEST.defaultVoice
  if (v.startsWith('speech:') || v.includes(':')) return v
  const m = String(model ?? '').trim() || MANIFEST.defaultModel
  return `${m}:${v}`
}

function resolveSiliconFlowEndpoint(baseUrl, subPath) {
  const safeBase = cleanBaseUrl(baseUrl, DEFAULT_BASE_URL, { isLocal: false })
  const parsed = new URL(safeBase)
  let root = parsed.pathname.replace(/\/+$/u, '').replace(/\/audio\/speech$/iu, '')
  if (!root.endsWith('/v1')) root += '/v1'
  parsed.pathname = root + subPath
  return parsed.toString()
}

function mapSiliconFlowError(status, detail, apiKey) {
  let code = mapHttpStatusToCustomError(status, false).code
  let errorKind = mapHttpStatusToCustomError(status, false).errorKind
  if (detail.code === '30001' || detail.code === '30011') {
    code = 'CUSTOM_ENGINE_QUOTA_EXCEEDED'
    errorKind = 'quota'
  } else if (detail.code === '50505') {
    code = 'CUSTOM_ENGINE_UNAVAILABLE'
    errorKind = 'network'
  } else if (detail.code === '20012') {
    code = 'CUSTOM_ENGINE_INVALID_REQUEST'
    errorKind = 'validation'
  }
  const err = new Error(code)
  err.status = status
  err.detail = redactSecret(detail.message, [apiKey])
  err.vendorCode = detail.code
  err.errorKind = errorKind
  err.scope = errorKind === 'validation'
    ? (detail.code === '20012' ? 'profile'
        : /voice|音色/iu.test(detail.message) ? 'voice'
        : /text|input|文本/iu.test(detail.message) ? 'line' : 'profile')
    : undefined
  if (errorKind === 'quota' || errorKind === 'auth' || errorKind === 'validation') {
    err.noRetry = true
  }
  return err
}

export function createSiliconFlowProvider({ profile, runtime, credentials, catalogCache = null }) {
  const engineId = 'custom:' + profile.id
  let localCache = null

  function getStaticAndManual(model) {
    if (/moss-ttsd/iu.test(model)) return []
    const manual = manualVoicesFromProfile(profile)
    return [...SILICONFLOW_STATIC_VOICES, ...manual]
  }

  async function requestSpeech(chunk, { voiceId, instruct, speed, extraBody }, { signal, key, maxAttempts, timeoutMs }) {
    const url = resolveSiliconFlowEndpoint(profile.baseUrl || DEFAULT_BASE_URL, '/audio/speech')
    const model = String(profile.model ?? '').trim() || MANIFEST.defaultModel
    const hasReferences = Array.isArray(extraBody?.references) && extraBody.references.length > 0
    if (/moss-ttsd/iu.test(model) && !hasReferences) {
      throw Object.assign(new Error('CUSTOM_ENGINE_INVALID_REQUEST'), {
        detail: 'MOSS-TTSD 需要在扩展 JSON 中配置 references 并使用 [S1]/[S2] 标签。',
        errorKind: 'validation',
        scope: 'profile',
        noRetry: true,
      })
    }
    const resolvedVoice = hasReferences ? '' : resolveSiliconFlowVoice(model, voiceId)
    const activeModel = resolvedVoice.includes(':') && !resolvedVoice.startsWith('speech:')
      ? resolvedVoice.split(':')[0] || model
      : model
    let inputText = chunk
    if (instruct && String(instruct).trim() && /cosyvoice2/iu.test(activeModel) && !inputText.includes('<|endofprompt|>')) {
      inputText = `${String(instruct).trim()}<|endofprompt|>${inputText}`
    }
    const format = profile.extra?.responseFormat === 'wav' ? 'wav' : 'mp3'
    const body = {
      ...(extraBody ?? {}),
      model: activeModel,
      input: inputText,
      voice: resolvedVoice,
      response_format: format,
      stream: false,
    }
    if (!hasReferences) delete body.references
    if (typeof speed === 'number' && Number.isFinite(speed)) {
      body.speed = clampNumber(speed, 0.25, 4.0)
    }

    return await runtime.request({
      engineId,
      kind: 'siliconflow',
      isLocal: false,
      url,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
      secrets: [key],
      expectBinary: true,
      ratePolicy: MANIFEST.ratePolicy,
      textLength: inputText.length,
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      onHttpError: ({ status, rawText }) => mapSiliconFlowError(status, readErrorDetail(rawText, status, [key]), key),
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
        { voiceId: part.voiceId, instruct: part.instruct, speed: part.speed, extraBody: extraParsed.value },
        { signal, key },
      ),
    })
  }

  async function probe({ voiceId, text, locale } = {}, { signal, timeoutMs = 15_000 } = {}) {
    const key = await credentials.getKey(profile.id)
    if (!key) throw new Error('CUSTOM_ENGINE_KEY_REQUIRED')
    const model = String(profile.model ?? '').trim() || MANIFEST.defaultModel
    const sampleText = resolveSafeProbeText('siliconflow', model, text || '硅基流动语音连接测试成功。', locale)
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
        { voiceId: voiceId || profile.extra?.defaultVoice || MANIFEST.defaultVoice, extraBody: extraParsed.value },
        { signal, key, maxAttempts: 1, timeoutMs },
      ),
    })
  }

  async function listVoicesDetailed({ signal, refresh = false } = {}) {
    const model = String(profile.model ?? '').trim() || MANIFEST.defaultModel
    const staticAndManual = getStaticAndManual(model)
    if (/moss-ttsd/iu.test(model)) {
      return catalogResult([], { dynamicSupported: false, dynamicStatus: 'ok' })
    }
    const key = await credentials.getKey(profile.id)
    if (!key) {
      return catalogResult(staticAndManual, { dynamicSupported: true, dynamicStatus: 'skipped_no_key' })
    }

    const fetcher = async reqSignal => {
      const url = resolveSiliconFlowEndpoint(profile.baseUrl || DEFAULT_BASE_URL, '/audio/voice/list')
      const res = await runtime.request({
        engineId,
        kind: 'siliconflow',
        isLocal: false,
        url,
        method: 'GET',
        headers: { Authorization: `Bearer ${key}` },
        signal: reqSignal,
        secrets: [key],
        maxAttempts: 1,
        ratePolicy: MANIFEST.ratePolicy,
        onHttpError: ({ status, rawText }) => mapSiliconFlowError(status, readErrorDetail(rawText, status, [key]), key),
      })
      let parsed
      try { parsed = JSON.parse(res.text) }
      catch { throw Object.assign(new Error('CUSTOM_ENGINE_INVALID_REQUEST'), { detail: '音色列表返回非 JSON 响应', noRetry: true }) }
      const list = Array.isArray(parsed?.results)
        ? parsed.results
        : Array.isArray(parsed?.result)
          ? parsed.result
          : Array.isArray(parsed?.data)
            ? parsed.data
            : []
      const dynamic = list
        .filter(item => typeof (item?.uri ?? item?.id) === 'string' && String(item.uri ?? item.id).trim())
        .map(item => {
          const id = String(item.uri ?? item.id).trim()
          const name = String(item.customName ?? item.name ?? id).trim() || id
          const lang = normalizeVoiceLanguageLabel(item.language)
          return {
            id,
            name: `${name}（自建音色）`,
            source: 'dynamic',
            group: 'cloned',
            ...(lang ? { language: lang } : {}),
            ...(item.gender ? { gender: item.gender } : {}),
            ...(item.model && item.model !== model ? { note: `仅适配 ${item.model}` } : {}),
          }
        })
      dynamic.sort((a, b) => Number(Boolean(a.note)) - Number(Boolean(b.note)))
      return catalogResult([...dynamic, ...staticAndManual], { dynamicSupported: true, dynamicStatus: 'ok' })
    }

    if (catalogCache) {
      return catalogCache.getOrFetch({
        provider: 'siliconflow',
        baseUrl: profile.baseUrl || DEFAULT_BASE_URL,
        model,
        apiKey: key,
        refresh,
        signal,
        fetcher,
        fallbackVoices: staticAndManual,
        dynamicSupported: true,
      })
    }
    if (!refresh && localCache && Date.now() - localCache.at < 60_000) {
      return localCache.result
    }
    try {
      const result = await fetcher(signal)
      localCache = { at: Date.now(), result }
      return result
    } catch (err) {
      if (err?.message === 'CUSTOM_ENGINE_AUTH_FAILED' || err?.errorKind === 'auth') throw err
      return catalogResult(staticAndManual, {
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
    kind: 'siliconflow',
    manifest: (_settings, status = {}) => customEngineManifest(profile, Boolean(status.customKeys?.[profile.id] ?? profile.hasKey)),
    synthesize,
    probe,
    listVoices,
    listVoicesDetailed,
  }
}
