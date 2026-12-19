// Xiaomi MiMo V2.5 TTS adapter using /v1/chat/completions + audio,
// assistant-role target text, user-role instruction, base64 WAV decoding, and 421/content_filter checks.
import { customEngineManifest } from '../../../domain/engine-caps.mjs'
import {
  getCustomProviderManifest,
  resolveSafeProbeText,
} from '../../../domain/custom-providers.mjs'
import { base64ToBuffer, sniffAudioContainer } from './audio-decode.mjs'
import {
  cleanBaseUrl,
  mapHttpStatusToCustomError,
  readErrorDetail,
  redactSecret,
} from './request.mjs'
import { manualVoicesFromProfile, synthesizeInChunks } from './synthesize-chunks.mjs'
import { catalogResult } from './voice-catalog.mjs'

const MANIFEST = getCustomProviderManifest('mimo')
const DEFAULT_BASE_URL = MANIFEST.defaultBaseUrl

export const MIMO_STATIC_VOICES = Object.freeze([
  { id: 'mimo_default', name: 'MiMo 默认音色', source: 'static', group: 'system' },
  { id: '冰糖', name: '冰糖（中文 · 女）', language: 'Chinese', gender: 'female', source: 'static', group: 'system' },
  { id: '茉莉', name: '茉莉（中文 · 女）', language: 'Chinese', gender: 'female', source: 'static', group: 'system' },
  { id: '苏打', name: '苏打（中文 · 男）', language: 'Chinese', gender: 'male', source: 'static', group: 'system' },
  { id: '白桦', name: '白桦（中文 · 男）', language: 'Chinese', gender: 'male', source: 'static', group: 'system' },
  { id: 'Mia', name: 'Mia（英文 · 女）', language: 'English', gender: 'female', source: 'static', group: 'system' },
  { id: 'Chloe', name: 'Chloe（英文 · 女）', language: 'English', gender: 'female', source: 'static', group: 'system' },
  { id: 'Milo', name: 'Milo（英文 · 男）', language: 'English', gender: 'male', source: 'static', group: 'system' },
  { id: 'Dean', name: 'Dean（英文 · 男）', language: 'English', gender: 'male', source: 'static', group: 'system' },
])

function resolveMimoEndpoint(baseUrl) {
  const safe = cleanBaseUrl(baseUrl, DEFAULT_BASE_URL, { isLocal: false })
  const parsed = new URL(safe)
  let root = parsed.pathname.replace(/\/+$/u, '').replace(/\/chat\/completions$/iu, '')
  if (!root.endsWith('/v1')) root += '/v1'
  parsed.pathname = root + '/chat/completions'
  return parsed.toString()
}

function buildMimoHttpError({ status, headers, rawText, key }) {
  const detail = readErrorDetail(rawText, status, [key])
  if (status === 421) {
    const err = new Error('CUSTOM_ENGINE_CONTENT_BLOCKED')
    err.status = 421
    err.vendorCode = detail.code
    err.errorKind = 'content_blocked'
    err.scope = 'line'
    err.detail = '该段正文触发了小米 MiMo 内容审核拦截（421），并非 API Key 失效。'
    err.noRetry = true
    return err
  }
  const hasRetryAfter = Boolean(headers?.get?.('Retry-After'))
  if (status === 429 && !hasRetryAfter && /quota|plan|exhausted|limit reached/iu.test(detail.message)) {
    const err = new Error('CUSTOM_ENGINE_QUOTA_EXCEEDED')
    err.status = 429
    err.vendorCode = detail.code
    err.errorKind = 'quota'
    err.scope = 'profile'
    err.detail = '套餐额度不足，请检查账户余额和用量。'
    err.noRetry = true
    return err
  }
  const mapped = mapHttpStatusToCustomError(status, false)
  const err = new Error(mapped.code)
  err.status = status
  err.vendorCode = detail.code
  err.errorKind = mapped.errorKind
  err.detail = detail.message
  err.scope = mapped.scope ?? (mapped.errorKind === 'validation' && /text|content|length/iu.test(detail.message) ? 'line' : undefined)
  if (['auth', 'quota', 'content_blocked', 'validation'].includes(mapped.errorKind)) {
    err.noRetry = true
  }
  return err
}

export function createMimoProvider({ profile, runtime, credentials }) {
  const engineId = 'custom:' + profile.id

  async function requestSpeech(chunk, { voiceId, instruct }, { signal, key, maxAttempts, timeoutMs }) {
    const model = String(profile.model ?? '').trim() || MANIFEST.defaultModel
    if (/voicedesign|voiceclone/iu.test(model)) {
      throw Object.assign(new Error('CUSTOM_ENGINE_INVALID_REQUEST'), {
        detail: '当前仅支持预置音色，暂不支持声音设计或克隆模型。',
        errorKind: 'validation',
        scope: 'profile',
        noRetry: true,
      })
    }
    const voice = String(voiceId ?? '').trim() || MANIFEST.defaultVoice
    const messages = []
    if (instruct && String(instruct).trim()) {
      messages.push({ role: 'user', content: String(instruct).trim() })
    }
    // MiMo TTS requires the target speech text to be placed in assistant role.
    messages.push({ role: 'assistant', content: chunk })

    const res = await runtime.request({
      engineId,
      kind: 'mimo',
      isLocal: false,
      url: resolveMimoEndpoint(profile.baseUrl || DEFAULT_BASE_URL),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'api-key': key,
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model,
        stream: false,
        messages,
        audio: { format: 'wav', voice },
      }),
      signal,
      secrets: [key],
      ratePolicy: MANIFEST.ratePolicy,
      textLength: chunk.length,
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      onHttpError: ({ status, headers, rawText }) => buildMimoHttpError({ status, headers, rawText, key }),
    })

    let parsed
    try { parsed = JSON.parse(res.text) }
    catch { throw Object.assign(new Error('CUSTOM_ENGINE_INVALID_REQUEST'), { detail: 'MiMo 返回了非 JSON 响应', noRetry: true }) }

    const choice = parsed?.choices?.[0]
    const b64 = choice?.message?.audio?.data
    const finish = String(choice?.finish_reason ?? '')
    if (finish === 'content_filter' || (!b64 && /filter|moderation/iu.test(finish))) {
      throw Object.assign(new Error('CUSTOM_ENGINE_CONTENT_BLOCKED'), {
        detail: '该句未通过 MiMo 内容审核。',
        errorKind: 'content_blocked',
        scope: 'line',
        noRetry: true,
      })
    }
    if (typeof b64 !== 'string' || !b64.trim()) {
      throw Object.assign(new Error('AUDIO_DECODE_FAILED'), {
        detail: redactSecret('MiMo 返回响应中缺少 choices[0].message.audio.data', [key]),
        noRetry: true,
      })
    }
    const buffer = base64ToBuffer(b64)
    const contentType = sniffAudioContainer(buffer) || 'audio/wav'
    return { buffer, contentType }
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
        { voiceId: part.voiceId, instruct: part.instruct },
        { signal, key },
      ),
    })
  }

  async function probe({ voiceId, text, locale } = {}, { signal, timeoutMs = 15_000 } = {}) {
    const key = await credentials.getKey(profile.id)
    if (!key) throw new Error('CUSTOM_ENGINE_KEY_REQUIRED')
    const model = String(profile.model ?? '').trim() || MANIFEST.defaultModel
    const sampleText = resolveSafeProbeText('mimo', model, text || '小米语音测试成功。', locale)
    return synthesizeInChunks({
      text: sampleText,
      maxChars: MANIFEST.maxCharsPerRequest,
      signal,
      synthChunk: async chunk => requestSpeech(
        chunk,
        { voiceId: voiceId || profile.extra?.defaultVoice || MANIFEST.defaultVoice },
        { signal, key, maxAttempts: 1, timeoutMs },
      ),
    })
  }

  async function listVoicesDetailed() {
    return catalogResult([...MIMO_STATIC_VOICES, ...manualVoicesFromProfile(profile)], {
      dynamicSupported: false,
      dynamicStatus: 'ok',
    })
  }

  async function listVoices() {
    return (await listVoicesDetailed()).voices
  }

  return {
    id: engineId,
    kind: 'mimo',
    manifest: (_settings, status = {}) => customEngineManifest(profile, Boolean(status.customKeys?.[profile.id] ?? profile.hasKey)),
    synthesize,
    probe,
    listVoices,
    listVoicesDetailed,
  }
}
