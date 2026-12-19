// Alibaba Cloud DashScope (Qwen3-TTS / CosyVoice / Qwen-Audio) adapter with dual
// endpoints, OSS pre-signed URL whitelist, no-Bearer audio fetch, and noRetry guard.
import { customEngineManifest } from '../../../domain/engine-caps.mjs'
import {
  getCustomProviderManifest,
  resolveSafeProbeText,
} from '../../../domain/custom-providers.mjs'
import {
  clampNumber,
  cleanBaseUrl,
  isPrivateOrDisallowedHost,
  mapHttpStatusToCustomError,
  readErrorDetail,
  redactSecret,
} from './request.mjs'
import { manualVoicesFromProfile, synthesizeInChunks } from './synthesize-chunks.mjs'
import { catalogResult } from './voice-catalog.mjs'

const MANIFEST = getCustomProviderManifest('dashscope')
const DEFAULT_BASE_URL = MANIFEST.defaultBaseUrl

const DASHSCOPE_PRESET_ENTRIES = Object.freeze([
  { id: 'Cherry', name: '芊悦 Cherry（女 · 阳光自然）', gender: 'female', language: 'Chinese', source: 'static', line: 'qwen3' },
  { id: 'Serena', name: '苏瑶 Serena（女 · 温柔知性）', gender: 'female', language: 'Chinese', source: 'static', line: 'qwen3' },
  { id: 'Ethan', name: '晨煦 Ethan（男 · 温暖活力）', gender: 'male', language: 'Chinese', source: 'static', line: 'qwen3' },
  { id: 'Chelsie', name: '千雪 Chelsie（女 · 二次元清亮）', gender: 'female', language: 'Chinese', source: 'static', line: 'qwen3' },
  { id: 'Momo', name: '茉兔 Momo（女 · 灵动俏皮）', gender: 'female', language: 'Chinese', source: 'static', line: 'qwen3' },
  { id: 'Vivian', name: '十三 Vivian（女 · 酷飒直接）', gender: 'female', language: 'Chinese', source: 'static', line: 'qwen3' },
  { id: 'Moon', name: '月白 Moon（男 · 率性青年）', gender: 'male', language: 'Chinese', source: 'static', line: 'qwen3' },
  { id: 'Maia', name: '四月 Maia（女 · 知性理性）', gender: 'female', language: 'Chinese', source: 'static', line: 'qwen3' },
  { id: 'Kai', name: '凯 Kai（男 · 磁性低沉）', gender: 'male', language: 'Chinese', source: 'static', line: 'qwen3' },
  { id: 'Bella', name: '萌宝 Bella（女 · 软萌可爱）', gender: 'female', language: 'Chinese', source: 'static', line: 'qwen3' },
  { id: 'Jennifer', name: '詹妮弗 Jennifer（女 · 美式英文）', gender: 'female', language: 'English', source: 'static', line: 'qwen3' },
  { id: 'Ryan', name: '甜茶 Ryan（男 · 英剧感）', gender: 'male', language: 'English', source: 'static', line: 'qwen3' },
  { id: 'Sunny', name: '晴儿 Sunny（女 · 四川话）', gender: 'female', language: 'Chinese', source: 'static', note: '四川话', line: 'qwen3' },
  { id: 'Eric', name: '程川 Eric（男 · 四川话）', gender: 'male', language: 'Chinese', source: 'static', note: '四川话', line: 'qwen3' },
  { id: 'Rocky', name: '阿强 Rocky（男 · 粤语）', gender: 'male', language: 'Chinese', source: 'static', note: '粤语', line: 'qwen3' },
  { id: 'Kiki', name: '阿清 Kiki（女 · 粤语）', gender: 'female', language: 'Chinese', source: 'static', note: '粤语', line: 'qwen3' },
  { id: 'Dylan', name: '北京小爷 Dylan（男 · 北京话）', gender: 'male', language: 'Chinese', source: 'static', note: '北京话', line: 'qwen3' },
  { id: 'Jada', name: '上海阿姐 Jada（女 · 上海话）', gender: 'female', language: 'Chinese', source: 'static', note: '上海话', line: 'qwen3' },
  { id: 'Roy', name: '阿杰 Roy（男 · 闽南语）', gender: 'male', language: 'Chinese', source: 'static', note: '闽南语', line: 'qwen3' },
  ...['Nofish', 'Katerina', 'Aiden', 'Eldric Sage', 'Mia', 'Mochi', 'Bellona', 'Vincent', 'Bunny', 'Neil', 'Elias', 'Arthur', 'Nini', 'Seren', 'Pip', 'Stella', 'Li', 'Marcus', 'Peter']
    .map(id => ({
      id,
      name: id,
      line: 'qwen3',
      source: 'static',
      note: { Li: '南京话', Marcus: '陕西话', Peter: '天津话' }[id],
    })),
  ...['longxiaoxia_v2', 'longcheng_v2', 'loongyuuma_v2', 'loongyuuna_v2'].map(id => ({
    id,
    name: id,
    line: 'cosyvoice-v2',
    source: 'static',
    language: id.startsWith('loong') ? 'Japanese' : 'Chinese',
    supportedLanguages: id.startsWith('loong') ? ['Japanese'] : ['Chinese', 'English'],
  })),
  { id: 'longanhuan_v3.1', name: '龙安欢 v3.1（女 · 欢快自然）', gender: 'female', language: 'Chinese', source: 'static', line: 'qwen-audio-3.1' },
  { id: 'longanlingxin_v3.1', name: '龙安灵心 v3.1（女 · 灵动清脆）', gender: 'female', language: 'Chinese', source: 'static', line: 'qwen-audio-3.1' },
  { id: 'xunanchuan_v3.1', name: '许南川 v3.1（男 · 温和儒雅）', gender: 'male', language: 'Chinese', source: 'static', line: 'qwen-audio-3.1' },
  { id: 'longanfengyue_v3.1', name: '龙安风月 v3.1（女 · 温柔知性）', gender: 'female', language: 'Chinese', source: 'static', line: 'qwen-audio-3.1' },
  { id: 'longanyang', name: '龙安洋（男 · 标准旁白）', gender: 'male', language: 'Chinese', source: 'static', lines: ['cosyvoice-v3-flash', 'cosyvoice-v3-plus'] },
  { id: 'longanhuan', name: '龙安欢 v3（女 · 欢快自然）', gender: 'female', language: 'Chinese', source: 'static', lines: ['cosyvoice-v3-flash', 'cosyvoice-v3-plus'] },
  { id: 'longhuhu_v3', name: '龙呼呼 v3（女 · 可爱童声）', gender: 'female', language: 'Chinese', source: 'static', line: 'cosyvoice-v3-flash' },
  { id: 'longlaotie_v3', name: '龙老铁 v3（男 · 东北话）', gender: 'male', language: 'Chinese', source: 'static', line: 'cosyvoice-v3-flash' },
  { id: 'longxiaochun_v2', name: '龙小淳 v2（女 · 温和女声）', gender: 'female', language: 'Chinese', source: 'static', line: 'cosyvoice-v2' },
  { id: 'longwan_v2', name: '龙婉 v2（女 · 温柔知性）', gender: 'female', language: 'Chinese', source: 'static', line: 'cosyvoice-v2' },
])

export function isQwen3TtsModel(model) {
  return String(model ?? '').trim().toLowerCase().startsWith('qwen3-tts')
}

export function defaultDashscopeVoiceForModel(model) {
  if (isQwen3TtsModel(model)) return 'Cherry'
  if (/^cosyvoice-v2/iu.test(model)) return 'longxiaochun_v2'
  if (/^qwen-audio/iu.test(model)) return 'longanhuan_v3.1'
  return /^cosyvoice-v3[.]5/iu.test(model) ? '' : 'longanyang'
}

export function isOfficialDashscopeNonBeijingHost(baseUrl) {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase().replace(/\.+$/u, '')
    if (!host.endsWith('.aliyuncs.com') && host !== 'aliyuncs.com') return false
    if (host === 'dashscope.aliyuncs.com' || host.endsWith('.cn-beijing.maas.aliyuncs.com')) return false
    return true
  } catch {
    return false
  }
}

export function isOfficialDashscopeAudioHost(host) {
  const normalized = String(host ?? '').toLowerCase().replace(/\.+$/u, '')
  return (
    normalized === 'aliyuncs.com'
    || normalized.endsWith('.aliyuncs.com')
    || normalized === 'alicdn.com'
    || normalized.endsWith('.alicdn.com')
  )
}

export function validateDashscopeAudioDownloadUrl(audioUrl, apiBaseUrl) {
  let parsed
  try {
    parsed = new URL(String(audioUrl ?? '').trim())
  } catch {
    throw Object.assign(new Error('CUSTOM_ENGINE_INVALID_REQUEST'), { detail: '阿里云百炼返回了无效的音频下载地址', noRetry: true })
  }
  if (parsed.username || parsed.password) {
    throw Object.assign(new Error('CUSTOM_ENGINE_INVALID_REQUEST'), { detail: '音频下载地址不允许包含用户名或密码', noRetry: true })
  }
  const rawHost = parsed.hostname
  if (isPrivateOrDisallowedHost(rawHost)) {
    throw Object.assign(new Error('CUSTOM_ENGINE_INSECURE_URL'), { detail: '音频下载地址指向被禁止的本地或内网地址', noRetry: true })
  }
  const host = rawHost.toLowerCase().replace(/\.+$/u, '')
  const isOfficialHost = isOfficialDashscopeAudioHost(host)
  try {
    const apiHost = new URL(apiBaseUrl).hostname.toLowerCase().replace(/\.+$/u, '')
    if ((apiHost === 'aliyuncs.com' || apiHost.endsWith('.aliyuncs.com')) && !isOfficialHost) {
      throw Object.assign(new Error('CUSTOM_ENGINE_INSECURE_URL'), {
        detail: '阿里云百炼官方接口返回的音频地址域名不在官方白名单内',
        noRetry: true,
      })
    }
  } catch (err) {
    if (err?.message === 'CUSTOM_ENGINE_INSECURE_URL') throw err
  }
  const protocol = parsed.protocol.toLowerCase()
  if (protocol === 'https:') {
    return { downloadUrl: parsed }
  }
  if (protocol === 'http:') {
    if (isOfficialHost && parsed.hostname.toLowerCase() === host && (parsed.port === '' || parsed.port === '80')) {
      const upgraded = new URL(parsed.href)
      upgraded.protocol = 'https:'
      upgraded.port = ''
      return { downloadUrl: upgraded, httpFallbackUrl: parsed }
    }
    throw Object.assign(new Error('CUSTOM_ENGINE_INSECURE_URL'), {
      detail: '音频下载地址仅允许 https:// 或阿里云官方 80 端口 http:// 地址',
      noRetry: true,
    })
  }
  throw Object.assign(new Error('CUSTOM_ENGINE_INSECURE_URL'), { detail: '音频下载地址协议非法', noRetry: true })
}

function truncateDashscopeInstruction(raw, maxWeight = 100) {
  let weight = 0
  let out = ''
  for (const ch of String(raw ?? '').trim()) {
    const w = /[\u3400-\u9fff\uf900-\ufaff]/u.test(ch) ? 2 : 1
    if (weight + w > maxWeight) break
    weight += w
    out += ch
  }
  return out
}

const DASHSCOPE_LANG_MAP = {
  chinese: { qwen3: 'Chinese', iso: 'zh' },
  zh: { qwen3: 'Chinese', iso: 'zh' },
  'zh-cn': { qwen3: 'Chinese', iso: 'zh' },
  'zh-tw': { qwen3: 'Chinese', iso: 'zh' },
  english: { qwen3: 'English', iso: 'en' },
  en: { qwen3: 'English', iso: 'en' },
  japanese: { qwen3: 'Japanese', iso: 'ja' },
  ja: { qwen3: 'Japanese', iso: 'ja' },
  korean: { qwen3: 'Korean', iso: 'ko' },
  ko: { qwen3: 'Korean', iso: 'ko' },
  spanish: { qwen3: 'Spanish', iso: 'es' },
  es: { qwen3: 'Spanish', iso: 'es' },
  french: { qwen3: 'French', iso: 'fr' },
  fr: { qwen3: 'French', iso: 'fr' },
  german: { qwen3: 'German', iso: 'de' },
  de: { qwen3: 'German', iso: 'de' },
  russian: { qwen3: 'Russian', iso: 'ru' },
  ru: { qwen3: 'Russian', iso: 'ru' },
  portuguese: { qwen3: 'Portuguese', iso: 'pt' },
  pt: { qwen3: 'Portuguese', iso: 'pt' },
  italian: { qwen3: 'Italian', iso: 'it' },
  it: { qwen3: 'Italian', iso: 'it' },
}

function mapDashscopeLanguage(language) {
  const key = String(language ?? '').trim().toLowerCase()
  if (!key) return undefined
  const code = key.split(/[-_]/u)[0]
  return DASHSCOPE_LANG_MAP[key]
    ?? DASHSCOPE_LANG_MAP[code]
    ?? (['th', 'id', 'vi', 'ms', 'fil', 'ar'].includes(code) ? { iso: code, qwen3: '' } : undefined)
}

function mapDashscopeVendorError(status, code = '', message = '', apiKey = '') {
  let mapped = mapHttpStatusToCustomError(status, false)
  if (/Arrearage|AllocationQuota|FreeTierOnly/u.test(code) || status === 402) {
    mapped = { code: 'CUSTOM_ENGINE_QUOTA_EXCEEDED', errorKind: 'quota', scope: 'profile' }
  } else if (/DataInspection/u.test(code)) {
    mapped = { code: 'CUSTOM_ENGINE_CONTENT_BLOCKED', errorKind: 'content_blocked', scope: 'line' }
  } else if (/^Throttling/u.test(code)) {
    mapped = { code: 'CUSTOM_ENGINE_RATE_LIMITED', errorKind: 'rate_limit' }
  } else if (/^(InvalidApiKey|AccessDenied)/u.test(code)) {
    mapped = { code: 'CUSTOM_ENGINE_AUTH_FAILED', errorKind: 'auth', scope: 'profile' }
  } else if (/^InvalidParameter/u.test(code)) {
    mapped = { code: 'CUSTOM_ENGINE_INVALID_REQUEST', errorKind: 'validation' }
  } else if (/^(InternalError|SystemError)/u.test(code)) {
    mapped = { code: 'CUSTOM_ENGINE_UNAVAILABLE', errorKind: 'network' }
  }
  const err = new Error(mapped.code)
  err.status = status
  err.vendorCode = code
  err.errorKind = mapped.errorKind
  err.detail = redactSecret(message || `DashScope error (${code || status})`, [apiKey])
  err.scope = mapped.scope ?? (mapped.errorKind === 'validation'
    ? (/voice/iu.test(err.detail) ? 'voice' : /text|content/iu.test(err.detail) ? 'line' : 'profile')
    : undefined)
  if (['auth', 'quota', 'content_blocked', 'validation'].includes(mapped.errorKind)) {
    err.noRetry = true
  }
  return err
}

function staticPresetsForModel(model) {
  if (!defaultDashscopeVoiceForModel(model)) return []
  const family = isQwen3TtsModel(model)
    ? 'qwen3'
    : /^qwen-audio/iu.test(model)
      ? 'qwen-audio-3.1'
      : /^cosyvoice-v2/iu.test(model)
        ? 'cosyvoice-v2'
        : /^cosyvoice-v3-plus/iu.test(model)
          ? 'cosyvoice-v3-plus'
          : 'cosyvoice-v3-flash'
  return DASHSCOPE_PRESET_ENTRIES
    .filter(e => (e.lines ? e.lines.includes(family) : e.line === family))
    .map(({ line: _line, lines: _lines, ...voice }) => ({
      ...voice,
      group: 'system',
      supportedLanguages: voice.supportedLanguages ?? (voice.note ? ['Chinese']
        : family.startsWith('cosyvoice') ? ['Chinese', 'English', 'Japanese'] : undefined),
    }))
}

export function createDashscopeProvider({ profile, runtime, credentials, catalogCache = null }) {
  const engineId = 'custom:' + profile.id
  let localCache = null

  function cleanRoot(baseUrl) {
    const safe = cleanBaseUrl(baseUrl, DEFAULT_BASE_URL, { isLocal: false })
    return safe.replace(/\/api\/v1\/services\/.*$/iu, '').replace(/\/+$/u, '')
  }

  async function downloadOssAudio({ targetUrl, allowInsecureHttp, signal, apiKey }) {
    const res = await runtime.request({
      engineId,
      kind: 'dashscope',
      isLocal: false,
      allowInsecureHttp,
      allowQuery: true,
      url: targetUrl,
      method: 'GET',
      headers: {}, // Never forward DashScope Bearer API Key to OSS pre-signed URL.
      signal,
      secrets: [apiKey],
      maxAttempts: 1,
      expectBinary: true,
      ratePolicy: { ...MANIFEST.ratePolicy, maxRetries: 0 },
    })
    return res
  }

  async function requestSpeech(chunk, { voiceId, instruct, speed, language }, { signal, key, maxAttempts, timeoutMs }) {
    const base = cleanRoot(profile.baseUrl || DEFAULT_BASE_URL)
    const model = String(profile.model ?? '').trim() || MANIFEST.defaultModel
    if (/^cosyvoice/iu.test(model) && isOfficialDashscopeNonBeijingHost(base)) {
      throw Object.assign(new Error('CUSTOM_ENGINE_INVALID_REQUEST'), {
        detail: 'CosyVoice 模型仅支持阿里云百炼北京（华北2）及对应业务空间 HTTP 接入点，暂不支持新加坡等官方非北京节点',
        errorKind: 'validation',
        scope: 'profile',
        noRetry: true,
      })
    }
    const lang = mapDashscopeLanguage(language)
    const qwen3Line = isQwen3TtsModel(model)
    const endpoint = qwen3Line
      ? `${base}/api/v1/services/aigc/multimodal-generation/generation`
      : `${base}/api/v1/services/audio/tts/SpeechSynthesizer`

    let body
    if (qwen3Line) {
      const input = {
        text: chunk,
        voice: String(voiceId ?? '').trim() || MANIFEST.defaultVoice,
      }
      if (lang?.qwen3) input.language_type = lang.qwen3
      body = { model, input }
    } else {
      const format = profile.extra?.responseFormat === 'wav' ? 'wav' : 'mp3'
      const input = {
        text: chunk,
        voice: String(voiceId ?? '').trim() || defaultDashscopeVoiceForModel(model),
        format,
      }
      if (typeof speed === 'number' && Number.isFinite(speed) && speed !== 1) {
        input.rate = clampNumber(speed, 0.5, 2.0)
      }
      if (/^qwen-audio-/iu.test(model) && instruct && String(instruct).trim()) {
        const inst = truncateDashscopeInstruction(instruct, 100)
        if (inst) input.instruction = inst
      }
      if (lang?.iso) input.language_hints = [lang.iso]
      body = { model, input }
    }

    const res = await runtime.request({
      engineId,
      kind: 'dashscope',
      isLocal: false,
      url: endpoint,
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
        return mapDashscopeVendorError(status, detail.code, detail.message, key)
      },
    })

    let json
    try { json = JSON.parse(res.text) }
    catch { throw Object.assign(new Error('CUSTOM_ENGINE_INVALID_REQUEST'), { detail: '阿里云百炼返回非 JSON 响应', noRetry: true }) }

    const bizCode = json?.code !== undefined && json?.code !== null ? String(json.code).trim() : ''
    if (bizCode && bizCode !== '200') {
      throw mapDashscopeVendorError(res.status, bizCode, json?.message, key)
    }
    const audioUrl = String(json?.output?.audio?.url ?? '').trim()
    const validated = validateDashscopeAudioDownloadUrl(audioUrl, base)

    try {
      try {
        return await downloadOssAudio({
          targetUrl: validated.downloadUrl.href,
          allowInsecureHttp: false,
          signal,
          apiKey: key,
        })
      } catch (innerErr) {
        const canFallback = Boolean(validated.httpFallbackUrl)
          && !signal?.aborted
          && innerErr?.name !== 'AbortError'
          && !innerErr?.status
          && innerErr?.message !== 'CUSTOM_ENGINE_INVALID_REQUEST'
        if (!canFallback) throw innerErr
        return await downloadOssAudio({
          targetUrl: validated.httpFallbackUrl.href,
          allowInsecureHttp: true,
          signal,
          apiKey: key,
        })
      }
    } catch (downloadErr) {
      if (downloadErr instanceof Error) {
        downloadErr.noRetry = true
        throw downloadErr
      }
      throw Object.assign(new Error('CUSTOM_ENGINE_UNAVAILABLE'), { noRetry: true, cause: downloadErr })
    }
  }

  async function synthesize(part, context = {}) {
    const signal = context.signal
    const key = await credentials.getKey(profile.id)
    if (!key) throw new Error('CUSTOM_ENGINE_KEY_REQUIRED')
    const model = String(profile.model ?? '').trim() || MANIFEST.defaultModel
    const defaultMax = isQwen3TtsModel(model) ? 550 : 2000
    const maxChars = Number.isSafeInteger(profile.maxChars) && profile.maxChars > 0 ? Math.min(defaultMax, profile.maxChars) : defaultMax
    return synthesizeInChunks({
      text: part.text,
      maxChars,
      signal,
      checkpoint: context.checkpoint,
      synthChunk: async chunk => requestSpeech(
        chunk,
        { voiceId: part.voiceId, instruct: part.instruct, speed: part.speed, language: part.language },
        { signal, key },
      ),
    })
  }

  async function probe({ voiceId, text, locale } = {}, { signal, timeoutMs = 15_000 } = {}) {
    const key = await credentials.getKey(profile.id)
    if (!key) throw new Error('CUSTOM_ENGINE_KEY_REQUIRED')
    const model = String(profile.model ?? '').trim() || MANIFEST.defaultModel
    const sampleText = resolveSafeProbeText('dashscope', model, text || '阿里云百炼语音连接测试成功。', locale)
    return synthesizeInChunks({
      text: sampleText,
      maxChars: isQwen3TtsModel(model) ? 550 : 2000,
      signal,
      synthChunk: async chunk => requestSpeech(
        chunk,
        { voiceId: voiceId || profile.extra?.defaultVoice || defaultDashscopeVoiceForModel(model) },
        { signal, key, maxAttempts: 1, timeoutMs },
      ),
    })
  }

  async function listVoicesDetailed({ signal, refresh = false } = {}) {
    const model = String(profile.model ?? '').trim() || MANIFEST.defaultModel
    const staticOut = [...staticPresetsForModel(model), ...manualVoicesFromProfile(profile)]
    const dynamicSupported = /^(?:cosyvoice-|qwen-audio-)/iu.test(model)
    const key = await credentials.getKey(profile.id)
    if (!dynamicSupported || !key) {
      return catalogResult(staticOut, {
        dynamicSupported,
        dynamicStatus: dynamicSupported ? 'skipped_no_key' : 'ok',
      })
    }

    const fetcher = async reqSignal => {
      const base = cleanRoot(profile.baseUrl || DEFAULT_BASE_URL)
      const dynamic = []
      const seen = new Set()
      let truncated = false
      for (let page = 0; page < 3; page += 1) {
        reqSignal?.throwIfAborted?.()
        const res = await runtime.request({
          engineId,
          kind: 'dashscope',
          isLocal: false,
          url: `${base}/api/v1/services/audio/tts/customization`,
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: 'voice-enrollment',
            input: { action: 'list_voice', page_index: page, page_size: 100 },
          }),
          signal: reqSignal,
          secrets: [key],
          maxAttempts: 1,
          ratePolicy: MANIFEST.ratePolicy,
          onHttpError: ({ status, rawText }) => {
            const detail = readErrorDetail(rawText, status, [key])
            return mapDashscopeVendorError(status, detail.code, detail.message, key)
          },
        })
        let json
        try { json = JSON.parse(res.text) }
        catch { throw Object.assign(new Error('CUSTOM_ENGINE_INVALID_REQUEST'), { detail: '复刻音色列表返回非 JSON 响应', noRetry: true }) }
        const bizCode = json?.code !== undefined && json?.code !== null ? String(json.code).trim() : ''
        if (bizCode && bizCode !== '200') {
          throw mapDashscopeVendorError(res.status, bizCode, json?.message, key)
        }
        const list = json?.output?.voice_list
        if (!Array.isArray(list)) {
          throw new Error('CUSTOM_ENGINE_INVALID_REQUEST')
        }
        for (const item of list) {
          const vid = String(item?.voice_id ?? '').trim()
          if (!vid || (item.status && item.status !== 'OK')) continue
          const targetModel = String(item.target_model ?? '').trim()
          const matchesModel = targetModel ? targetModel === model : vid.startsWith(`${model}-`)
          if (!matchesModel || seen.has(vid)) continue
          seen.add(vid)
          dynamic.push({
            id: vid,
            name: `${vid}（复刻音色）`,
            source: 'dynamic',
            group: 'cloned',
            note: targetModel || model,
          })
        }
        if (list.length < 100) break
        if (page === 2) truncated = true
      }
      return catalogResult([...dynamic, ...staticOut], {
        dynamicSupported: true,
        dynamicStatus: 'ok',
        ...(truncated ? { truncated: true } : {}),
      })
    }

    if (catalogCache) {
      return catalogCache.getOrFetch({
        provider: 'dashscope',
        baseUrl: profile.baseUrl || DEFAULT_BASE_URL,
        model,
        apiKey: key,
        refresh,
        signal,
        fetcher,
        fallbackVoices: staticOut,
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
      return catalogResult(staticOut, {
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
    kind: 'dashscope',
    manifest: (_settings, status = {}) => customEngineManifest(profile, Boolean(status.customKeys?.[profile.id] ?? profile.hasKey)),
    synthesize,
    probe,
    listVoices,
    listVoicesDetailed,
  }
}
