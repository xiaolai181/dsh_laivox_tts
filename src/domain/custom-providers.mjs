// Shared manifest, language matrix, URL/extra-body validators, and connectivity
// fingerprint helpers for external custom TTS providers and local HTTP TTS.

const LOOPBACK_IPV4 = [127, 0, 0, 1].join('.')

export const CANONICAL_TTS_LANGUAGES = Object.freeze([
  'Chinese',
  'English',
  'Japanese',
  'Spanish',
])

export const CUSTOM_PROVIDER_MANIFESTS = Object.freeze({
  siliconflow: Object.freeze({
    id: 'siliconflow',
    label: '硅基流动 SiliconFlow (CosyVoice2)',
    description: '国内直连低延迟首选；支持 CosyVoice2-0.5B（中英日韩+方言）、8 预置音色与上传参考音色 URI。',
    defaultBaseUrl: 'https://api.siliconflow.cn/v1',
    altBaseUrls: Object.freeze([
      Object.freeze({ label: '国内站 (.cn)', url: 'https://api.siliconflow.cn/v1' }),
      Object.freeze({ label: '国际站 (.com)', url: 'https://api.siliconflow.com/v1' }),
    ]),
    portalUrl: 'https://cloud.siliconflow.cn',
    authKind: 'bearer',
    listedInPicker: true,
    isLocal: false,
    requiresKey: true,
    defaultModel: 'FunAudioLLM/CosyVoice2-0.5B',
    modelOptions: Object.freeze(['FunAudioLLM/CosyVoice2-0.5B']),
    defaultVoice: 'alex',
    maxCharsPerRequest: 10000,
    formats: Object.freeze(['mp3', 'wav']),
    audioEncoding: 'binary',
    supportsExtraBody: true,
    supportsInstruction: true,
    supportsSpeed: true,
    hasOfficialSample: false,
    dynamicVoices: true,
    ratePolicy: Object.freeze({
      maxConcurrent: 3,
      maxRpm: 120,
      maxRetries: 3,
      baseDelayMs: 1200,
      baseTimeoutMs: 35000,
      timeoutPer1kCharsMs: 6000,
      maxTimeoutMs: 90000,
      retryOnTimeout: false,
    }),
    pricingNote: '按输入文本 UTF-8 字节数计费；已自动排除已下线的 fish-speech-1.5 与 IndexTTS-2。',
    supportedLanguages: Object.freeze(['Chinese', 'English', 'Japanese']),
    modelSupportedLanguages: Object.freeze({
      'FunAudioLLM/CosyVoice2-0.5B': Object.freeze(['Chinese', 'English', 'Japanese']),
      'fnlp/MOSS-TTSD-v0.5': Object.freeze(['Chinese', 'English']),
    }),
  }),
  dashscope: Object.freeze({
    id: 'dashscope',
    label: '阿里云百炼 DashScope',
    description: 'Qwen3 直连，CosyVoice 与 Qwen Audio 3.1 请填写百炼业务空间 HTTP 地址 https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com。',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com',
    altBaseUrls: Object.freeze([
      Object.freeze({ label: '北京 (华北2)', url: 'https://dashscope.aliyuncs.com' }),
      Object.freeze({ label: '新加坡 (国际)', url: 'https://dashscope-intl.aliyuncs.com' }),
    ]),
    portalUrl: 'https://bailian.console.aliyun.com/#/api-key',
    authKind: 'bearer',
    listedInPicker: true,
    isLocal: false,
    requiresKey: true,
    defaultModel: 'qwen3-tts-flash',
    modelOptions: Object.freeze([
      'qwen3-tts-flash',
      'qwen-audio-3.1-tts-flash',
      'qwen-audio-3.1-tts-plus',
      'cosyvoice-v3-flash',
      'cosyvoice-v3-plus',
      'cosyvoice-v2',
    ]),
    defaultVoice: 'Cherry',
    maxCharsPerRequest: 550,
    formats: Object.freeze(['wav', 'mp3']),
    audioEncoding: 'binary',
    supportsExtraBody: false,
    supportsInstruction: true,
    supportsSpeed: true,
    hasOfficialSample: false,
    dynamicVoices: true,
    ratePolicy: Object.freeze({
      maxConcurrent: 2,
      maxRpm: 150,
      maxRetries: 3,
      baseDelayMs: 1200,
      baseTimeoutMs: 35000,
      timeoutPer1kCharsMs: 6000,
      maxTimeoutMs: 90000,
      retryOnTimeout: false,
    }),
    pricingNote: 'Qwen3-TTS 单段安全切分 550 字；CosyVoice 支持调速与 voice-enrollment 过审复刻音色。',
    supportedLanguages: Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
    modelSupportedLanguages: Object.freeze({
      'qwen3-tts-flash': Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
      'qwen-audio-3.1-tts-flash': Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
      'qwen-audio-3.1-tts-plus': Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
      'cosyvoice-v3-flash': Object.freeze(['Chinese', 'English', 'Japanese']),
      'cosyvoice-v3-plus': Object.freeze(['Chinese', 'English', 'Japanese']),
      'cosyvoice-v2': Object.freeze(['Chinese', 'English', 'Japanese']),
    }),
  }),
  minimax: Object.freeze({
    id: 'minimax',
    label: 'MiniMax T2A v2',
    description: '长文本主力引擎；纯 Bearer 鉴权无需 GroupId，原生返回 hex 音频。',
    defaultBaseUrl: 'https://api.minimax.cn',
    altBaseUrls: Object.freeze([
      Object.freeze({ label: '国内默认 (api.minimax.cn)', url: 'https://api.minimax.cn' }),
      Object.freeze({ label: '海外站点 (api.minimax.io)', url: 'https://api.minimax.io' }),
    ]),
    portalUrl: 'https://platform.minimax.cn',
    authKind: 'bearer',
    listedInPicker: true,
    isLocal: false,
    requiresKey: true,
    defaultModel: 'speech-2.8-hd',
    modelOptions: Object.freeze([
      'speech-2.8-hd',
      'speech-2.8-turbo',
      'speech-2.6-hd',
      'speech-2.6-turbo',
      'speech-02-hd',
      'speech-02-turbo',
    ]),
    defaultVoice: 'male-qn-qingse',
    maxCharsPerRequest: 4500,
    formats: Object.freeze(['mp3', 'wav']),
    audioEncoding: 'hex',
    supportsExtraBody: true,
    supportsInstruction: false,
    supportsSpeed: true,
    hasOfficialSample: false,
    dynamicVoices: true,
    ratePolicy: Object.freeze({
      maxConcurrent: 2,
      maxRpm: 20,
      maxRetries: 3,
      baseDelayMs: 1500,
      baseTimeoutMs: 35000,
      timeoutPer1kCharsMs: 6000,
      maxTimeoutMs: 90000,
      retryOnTimeout: false,
    }),
    pricingNote: '按字符计费（1 汉字=2 字符）；speech-2.8-hd / turbo 支持多语种。',
    supportedLanguages: Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
    modelSupportedLanguages: Object.freeze({
      'speech-2.8-hd': Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
      'speech-2.8-turbo': Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
      'speech-2.6-hd': Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
      'speech-2.6-turbo': Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
      'speech-02-hd': Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
      'speech-02-turbo': Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
    }),
  }),
  breeze: Object.freeze({
    id: 'breeze',
    label: 'Breeze Blue TTS',
    description: '支持语气指令与多方言音色筛选；原生 24kHz 输出，单段安全切分 ≤800 字符。',
    defaultBaseUrl: 'https://api.breeze.blue',
    altBaseUrls: Object.freeze([]),
    portalUrl: 'https://breezeblue.ai',
    authKind: 'xi-api-key',
    listedInPicker: true,
    isLocal: false,
    requiresKey: true,
    defaultModel: 'breeze-tts-2-multilingual',
    modelOptions: Object.freeze(['breeze-tts-2-multilingual', 'breeze-tts-2']),
    defaultVoice: '',
    maxCharsPerRequest: 800,
    formats: Object.freeze(['mp3', 'wav']),
    audioEncoding: 'binary',
    supportsExtraBody: false,
    supportsInstruction: true,
    supportsSpeed: true,
    hasOfficialSample: true,
    dynamicVoices: true,
    ratePolicy: Object.freeze({
      maxConcurrent: 2,
      maxRpm: 90,
      maxRetries: 3,
      baseDelayMs: 1200,
      baseTimeoutMs: 35000,
      timeoutPer1kCharsMs: 6000,
      maxTimeoutMs: 90000,
      retryOnTimeout: false,
    }),
    pricingNote: '按字符单元计费；已合成段落会本地缓存，不重复扣费。',
    supportedLanguages: Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
    modelSupportedLanguages: Object.freeze({
      'breeze-tts-2-multilingual': Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
      'breeze-tts-2': Object.freeze(['Chinese', 'English']),
    }),
  }),
  elevenlabs: Object.freeze({
    id: 'elevenlabs',
    label: 'ElevenLabs',
    description: '海外高拟真多语种引擎；填写 API Key 后可同步账号音色列表并直接试听官方样音。',
    defaultBaseUrl: 'https://api.elevenlabs.io',
    altBaseUrls: Object.freeze([]),
    portalUrl: 'https://elevenlabs.io/app/settings/api-keys',
    authKind: 'xi-api-key',
    listedInPicker: true,
    isLocal: false,
    requiresKey: true,
    defaultModel: 'eleven_multilingual_v2',
    modelOptions: Object.freeze([
      'eleven_multilingual_v2',
      'eleven_flash_v2_5',
      'eleven_v3',
      'eleven_v4',
      'eleven_v4_turbo',
    ]),
    defaultVoice: '',
    maxCharsPerRequest: 2000,
    formats: Object.freeze(['mp3']),
    audioEncoding: 'binary',
    supportsExtraBody: false,
    supportsInstruction: false,
    supportsSpeed: true,
    hasOfficialSample: true,
    dynamicVoices: true,
    ratePolicy: Object.freeze({
      maxConcurrent: 2,
      maxRpm: 90,
      maxRetries: 3,
      baseDelayMs: 1200,
      baseTimeoutMs: 35000,
      timeoutPer1kCharsMs: 6000,
      maxTimeoutMs: 90000,
      retryOnTimeout: false,
    }),
    pricingNote: 'eleven_v3 与 eleven_v4 系列会自动略过语速字段，避免上游 422 报错。',
    supportedLanguages: Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
    modelSupportedLanguages: Object.freeze({
      eleven_multilingual_v2: Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
      eleven_flash_v2_5: Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
      eleven_v3: Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
      eleven_v4: Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
      eleven_v4_turbo: Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
    }),
  }),
  'fish-audio': Object.freeze({
    id: 'fish-audio',
    label: 'Fish Audio',
    description: '支持 s3-pro 多语种克隆声线；建议选择固定音色 ID，避免逐句变声。',
    defaultBaseUrl: 'https://api.fish.audio',
    altBaseUrls: Object.freeze([]),
    portalUrl: 'https://fish.audio/zh-CN/go-api/api-keys',
    authKind: 'bearer',
    listedInPicker: true,
    isLocal: false,
    requiresKey: true,
    defaultModel: 's3-pro',
    modelOptions: Object.freeze([
      's3-pro',
      's3-pro-free',
      's2.1-pro',
      's2-pro',
      'drama-3',
    ]),
    defaultVoice: '',
    maxCharsPerRequest: 2000,
    formats: Object.freeze(['mp3', 'wav']),
    audioEncoding: 'binary',
    supportsExtraBody: false,
    supportsInstruction: false,
    supportsSpeed: true,
    hasOfficialSample: true,
    dynamicVoices: true,
    ratePolicy: Object.freeze({
      maxConcurrent: 4,
      maxRpm: 120,
      maxRetries: 3,
      baseDelayMs: 1200,
      baseTimeoutMs: 35000,
      timeoutPer1kCharsMs: 6000,
      maxTimeoutMs: 90000,
      retryOnTimeout: false,
    }),
    pricingNote: '通过请求头 model 选择模型版本；s3-pro-free 自动限制并发为 2。',
    supportedLanguages: Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
    modelSupportedLanguages: Object.freeze({
      's3-pro': Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
      's3-pro-free': Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
      's2.1-pro': Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
      's2-pro': Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
      'drama-3': Object.freeze(['Chinese', 'English', 'Japanese', 'Spanish']),
    }),
  }),
  mimo: Object.freeze({
    id: 'mimo',
    label: '小米 MiMo V2.5 TTS',
    description: '通过 /v1/chat/completions 返回音频，支持语气指令与 9 个中英预置音色。',
    defaultBaseUrl: 'https://api.xiaomimimo.com/v1',
    altBaseUrls: Object.freeze([
      Object.freeze({ label: '按量付费', url: 'https://api.xiaomimimo.com/v1' }),
      Object.freeze({ label: '套餐站点', url: 'https://token-plan-cn.xiaomimimo.com/v1' }),
    ]),
    portalUrl: 'https://mimo.mi.com/platform/console/api-keys',
    authKind: 'api-key',
    listedInPicker: true,
    isLocal: false,
    requiresKey: true,
    defaultModel: 'mimo-v2.5-tts',
    modelOptions: Object.freeze(['mimo-v2.5-tts']),
    defaultVoice: 'mimo_default',
    maxCharsPerRequest: 2400,
    formats: Object.freeze(['wav']),
    audioEncoding: 'base64',
    supportsExtraBody: false,
    supportsInstruction: true,
    supportsSpeed: false,
    hasOfficialSample: false,
    dynamicVoices: false,
    ratePolicy: Object.freeze({
      maxConcurrent: 3,
      maxRpm: 90,
      maxRetries: 3,
      baseDelayMs: 1200,
      baseTimeoutMs: 35000,
      timeoutPer1kCharsMs: 6000,
      maxTimeoutMs: 90000,
      retryOnTimeout: false,
    }),
    pricingNote: '平台试用/计费政策可能随时调整，请以服务商官网为准；暂不支持持久音色克隆 ID。',
    supportedLanguages: Object.freeze(['Chinese', 'English']),
    modelSupportedLanguages: Object.freeze({
      'mimo-v2.5-tts': Object.freeze(['Chinese', 'English']),
    }),
  }),
  'local-http': Object.freeze({
    id: 'local-http',
    label: '自建本地配音（OpenAI 兼容）',
    description: '仅支持接入遵循标准 OpenAI TTS 格式（POST /v1/audio/speech 返回 WAV/MP3 二进制音频）的自建本地配音；本地部署与调试排障由用户自行负责，不提供本地环境排障或解释支持。',
    defaultBaseUrl: 'http://localhost:8880/v1/audio/speech',
    altBaseUrls: Object.freeze([]),
    portalUrl: null,
    authKind: 'optional-bearer',
    listedInPicker: true,
    isLocal: true,
    requiresKey: false,
    defaultModel: '',
    modelOptions: Object.freeze([]),
    defaultVoice: '',
    maxCharsPerRequest: 2000,
    formats: Object.freeze(['wav', 'mp3']),
    audioEncoding: 'binary',
    supportsExtraBody: false,
    supportsInstruction: false,
    supportsSpeed: false,
    hasOfficialSample: false,
    dynamicVoices: true,
    ratePolicy: Object.freeze({
      maxConcurrent: 2,
      maxRpm: 240,
      maxRetries: 2,
      baseDelayMs: 600,
      baseTimeoutMs: 35000,
      timeoutPer1kCharsMs: 6000,
      maxTimeoutMs: 90000,
      retryOnTimeout: false,
    }),
    pricingNote: '自建本地配音需遵循标准 OpenAI TTS 接口格式，部署与调试由用户自行处理。',
    supportedLanguages: Object.freeze([]),
  }),
  'openai-compat': Object.freeze({
    id: 'openai-compat',
    label: 'OpenAI 兼容接口（历史配置）',
    description: '用于向后兼容历史保存的通用 OpenAI TTS 兼容接口配置。',
    defaultBaseUrl: '',
    altBaseUrls: Object.freeze([]),
    portalUrl: null,
    authKind: 'bearer',
    listedInPicker: false,
    isLocal: false,
    requiresKey: true,
    defaultModel: '',
    modelOptions: Object.freeze([]),
    defaultVoice: '',
    maxCharsPerRequest: 2000,
    formats: Object.freeze(['mp3', 'wav']),
    audioEncoding: 'binary',
    supportsExtraBody: true,
    supportsInstruction: false,
    supportsSpeed: true,
    hasOfficialSample: false,
    dynamicVoices: true,
    ratePolicy: Object.freeze({
      maxConcurrent: 2,
      maxRpm: 90,
      maxRetries: 2,
      baseDelayMs: 1000,
      baseTimeoutMs: 35000,
      timeoutPer1kCharsMs: 6000,
      maxTimeoutMs: 90000,
      retryOnTimeout: false,
    }),
    pricingNote: '历史兼容配置，按对应上游服务商计费。',
    supportedLanguages: Object.freeze([]),
  }),
})

export const CUSTOM_PROVIDER_IDS = Object.freeze(new Set(Object.keys(CUSTOM_PROVIDER_MANIFESTS)))

export function getCustomProviderManifest(providerId) {
  if (typeof providerId !== 'string') return null
  return Object.hasOwn(CUSTOM_PROVIDER_MANIFESTS, providerId) ? CUSTOM_PROVIDER_MANIFESTS[providerId] : null
}

export function listCustomProviderManifests({ includeHidden = false } = {}) {
  const all = Object.values(CUSTOM_PROVIDER_MANIFESTS)
  return includeHidden ? all : all.filter(item => item.listedInPicker !== false)
}

export function resolveCustomProviderPortalUrl(providerId, baseUrl) {
  let host = ''
  if (typeof baseUrl === 'string' && baseUrl.trim()) {
    try { host = new URL(baseUrl.trim()).hostname.toLowerCase() } catch {}
  }
  switch (providerId) {
    case 'siliconflow':
      return host.endsWith('.com') ? 'https://cloud.siliconflow.com' : 'https://cloud.siliconflow.cn'
    case 'dashscope':
      return host.includes('dashscope-intl') || host.includes('ap-southeast') || host.includes('eu-central')
        ? 'https://modelstudio.console.alibabacloud.com/'
        : 'https://bailian.console.aliyun.com/#/api-key'
    case 'minimax':
      return host.endsWith('.io') ? 'https://platform.minimax.io' : 'https://platform.minimax.cn'
    default:
      return getCustomProviderManifest(providerId)?.portalUrl ?? null
  }
}

export function normalizeSupportedTargetLanguage(lang) {
  const norm = String(lang ?? '').trim().toLowerCase()
  if (!norm || norm === 'auto') return 'Chinese'
  if (norm === 'chinese' || norm === 'zh' || norm.startsWith('zh-') || norm.startsWith('zh_') || norm === '简体中文' || norm === '繁體中文') {
    return 'Chinese'
  }
  if (norm === 'english' || norm === 'en' || norm.startsWith('en-') || norm.startsWith('en_')) {
    return 'English'
  }
  if (norm === 'japanese' || norm === 'ja' || norm === 'jp' || norm.startsWith('ja-') || norm.startsWith('ja_')) {
    return 'Japanese'
  }
  if (norm === 'spanish' || norm === 'es' || norm.startsWith('es-') || norm.startsWith('es_')) {
    return 'Spanish'
  }
  return null
}

function lookupModelLanguages(manifest, model) {
  const map = manifest?.modelSupportedLanguages
  if (!map || typeof map !== 'object') return null
  const normalized = (String(model ?? '').trim() || manifest.defaultModel || '').toLowerCase()
  if (!normalized) return null
  for (const [key, langs] of Object.entries(map)) {
    if (key.toLowerCase() === normalized) return langs
  }
  const strippedDate = normalized.replace(/(?:-\d{4}-\d{2}-\d{2}|-\d{8})$/u, '')
  if (strippedDate !== normalized) {
    for (const [key, langs] of Object.entries(map)) {
      if (key.toLowerCase() === strippedDate) return langs
    }
  }
  return null
}

export function getCustomModelLanguageSupport(providerId, model, lang) {
  const manifest = getCustomProviderManifest(providerId)
  const target = normalizeSupportedTargetLanguage(lang)
  if (target === null) {
    if (!manifest) return 'unknown'
    const normalized = (String(model ?? '').trim() || manifest.defaultModel || '').toLowerCase()
    if (
      providerId === 'mimo'
      || (providerId === 'breeze' && normalized === 'breeze-tts-2')
      || (providerId === 'siliconflow' && normalized === 'fnlp/moss-ttsd-v0.5')
    ) {
      return 'unsupported'
    }
    return 'unknown'
  }
  if (!manifest) return 'unknown'
  const modelLangs = lookupModelLanguages(manifest, model)
  if (modelLangs) return modelLangs.includes(target) ? 'supported' : 'unsupported'
  if (providerId === 'mimo' && Array.isArray(manifest.supportedLanguages)) {
    return manifest.supportedLanguages.includes(target) ? 'supported' : 'unsupported'
  }
  return 'unknown'
}

function summarizeLanguages(languages) {
  if (!Array.isArray(languages) || languages.length === 0) {
    return { tier: 'custom', languages: [] }
  }
  if (languages.includes('Spanish') && languages.includes('Japanese')) {
    return { tier: 'multilingual', languages: [...languages] }
  }
  if (languages.includes('Japanese')) {
    return { tier: 'zh_en_ja', languages: [...languages] }
  }
  return { tier: 'zh_en', languages: [...languages] }
}

export function describeProviderLanguageTags(providerId, model) {
  const manifest = getCustomProviderManifest(providerId)
  if (!manifest) return { tier: 'custom', languages: [] }
  if (typeof model === 'string' && model.trim()) {
    const modelLangs = lookupModelLanguages(manifest, model)
    if (modelLangs) return summarizeLanguages(modelLangs)
    if (providerId === 'mimo') return summarizeLanguages(manifest.supportedLanguages)
    return { tier: 'custom', languages: [] }
  }
  return summarizeLanguages(manifest.supportedLanguages)
}

export function resolveSafeProbeText(providerId, model, uiProbeText = '你好，这是语音连接测试。', uiLocale = '') {
  const fallbackText = String(uiProbeText ?? '').trim() || '你好，这是语音连接测试。'
  const rawLocale = String(uiLocale ?? '').trim().toLowerCase()
  const langHint = rawLocale
    ? (rawLocale.startsWith('zh') ? 'Chinese' : rawLocale.split(/[-_]/)[0])
    : (/[\u3040-\u30ff]/u.test(fallbackText) ? 'Japanese' : /[\u4e00-\u9fff]/u.test(fallbackText) ? 'Chinese' : 'English')
  if (getCustomModelLanguageSupport(providerId, model, langHint) === 'unsupported') {
    return 'Voice connection test.'
  }
  return fallbackText
}

export function hashSecretForFingerprint(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return 'empty'
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return `${s.length}_${(h >>> 0).toString(16)}`
}

export function normalizeBaseUrlForCompare(raw) {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    const path = parsed.pathname.replace(/\/+$/u, '')
    return `${parsed.origin.toLowerCase()}${path}`
  } catch {
    return trimmed.replace(/\/+$/u, '')
  }
}

export function computeCustomConnectivityFingerprint(profile, { secret } = {}) {
  const provider = String(profile?.provider ?? '').trim()
  const baseUrl = normalizeBaseUrlForCompare(profile?.baseUrl)
  const model = String(profile?.model ?? '').trim()
  const extraBodyJson = String(profile?.extra?.extraBodyJson ?? profile?.extraBodyJson ?? '').trim()
  const allowInsecureHttp = profile?.extra?.allowInsecureHttp === true || profile?.allowInsecureHttp === true ? '1' : '0'
  const keyPart = secret !== undefined
    ? `s:${hashSecretForFingerprint(secret)}`
    : `r:${Number.isSafeInteger(profile?.keyRevision) && profile.keyRevision >= 0 ? profile.keyRevision : 0}`
  return [provider, baseUrl, model, extraBodyJson, allowInsecureHttp, keyPart].join('|')
}

export function isVerifiedCustomProfile(profile) {
  if (!profile || typeof profile !== 'object') return false
  const manifest = getCustomProviderManifest(profile.provider)
  if (!manifest) return false
  if (manifest.requiresKey && !profile.hasKey) return false
  if (!Number.isSafeInteger(profile.verifiedAt) || profile.verifiedAt <= 0) return false
  if (typeof profile.verifiedFingerprint !== 'string' || !profile.verifiedFingerprint) return false
  return profile.verifiedFingerprint === computeCustomConnectivityFingerprint(profile)
}

export function parseExtraBodyJson(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: undefined }
  if (typeof raw !== 'string') return { ok: false, error: '扩展参数必须是 JSON 字符串' }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, value: undefined }
  if (Buffer.byteLength(trimmed, 'utf8') > 4096) {
    return { ok: false, error: '扩展参数不能超过 4 KB' }
  }
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { ok: false, error: '扩展参数不是合法的 JSON 格式' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '扩展参数必须是 JSON 对象（例如 {"gain": 0}）' }
  }
  return { ok: true, value: parsed }
}

export function safeUrlOrigin(url) {
  const raw = String(url ?? '').trim()
  if (!raw) return ''
  try {
    return new URL(raw).origin.toLowerCase()
  } catch {
    return ''
  }
}

export function isCrossOriginChange(prevUrl, nextUrl) {
  const prevOrigin = safeUrlOrigin(prevUrl)
  const nextOrigin = safeUrlOrigin(nextUrl)
  return Boolean(prevOrigin && nextOrigin && prevOrigin !== nextOrigin)
}

function expandIpv6Groups(raw) {
  const value = String(raw ?? '').toLowerCase().trim()
  if (!value || !value.includes(':')) return null
  const zoneIdx = value.indexOf('%')
  const clean = zoneIdx >= 0 ? value.slice(0, zoneIdx) : value
  let ipv6 = clean
  let embedded = null
  const lastColon = clean.lastIndexOf(':')
  const tail = clean.slice(lastColon + 1)
  if (tail.includes('.')) {
    if (!/^\d+\.\d+\.\d+\.\d+$/u.test(tail)) return null
    const octets = tail.split('.').map(Number)
    if (octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null
    embedded = octets.join('.')
    ipv6 = clean.slice(0, lastColon + 1) + '0:0'
  }
  const halves = ipv6.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - left.length - right.length
  if (halves.length === 2 ? missing < 0 : missing !== 0) return null
  const full = halves.length === 2
    ? [...left, ...Array(missing).fill('0'), ...right]
    : left
  if (full.length !== 8) return null
  const groups = full.map(part => {
    if (!/^[\da-f]{1,4}$/u.test(part)) return NaN
    return Number.parseInt(part, 16)
  })
  if (groups.some(n => Number.isNaN(n))) return null
  return { groups, embedded }
}

export function extractEmbeddedIpv4(raw) {
  if (!raw || typeof raw !== 'string') return null
  const host = raw.toLowerCase().replace(/\.+$/gu, '').replace(/^\[|\]$/gu, '')
  if (!host.includes(':')) return null
  const parsed = expandIpv6Groups(host)
  if (!parsed) return null
  const { groups, embedded } = parsed
  const isIpv4Mapped = groups[0] === 0 && groups[1] === 0 && groups[2] === 0
    && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff
  const isNat64WellKnown = groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0
    && groups[3] === 0 && groups[4] === 0 && groups[5] === 0
  if (!isIpv4Mapped && !isNat64WellKnown) return null
  if (embedded) return embedded
  const a = (groups[6] >> 8) & 0xff
  const b = groups[6] & 0xff
  const c = (groups[7] >> 8) & 0xff
  const d = groups[7] & 0xff
  return `${a}.${b}.${c}.${d}`
}

function isDisallowedIpv4(host) {
  const [a, b] = host.split('.').map(Number)
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127)
}

export function isPrivateOrDisallowedHostDomain(raw) {
  if (!raw || typeof raw !== 'string' || raw.includes('..')) return true
  const host = raw.toLowerCase().replace(/\.+$/gu, '').replace(/^\[|\]$/gu, '')
  if (!host || /(^|\.)(localhost|local|internal)$/u.test(host)) return true
  if (host.includes(':')) {
    const embedded = extractEmbeddedIpv4(host)
    if (embedded) return isDisallowedIpv4(embedded)
    const first = Number.parseInt(host.split(':')[0], 16)
    return host.startsWith('::')
      || first >= 0xfc00
      || /^(?:fc|fd|fe[89ab]|ff)[\da-f]?:/iu.test(host)
      || /^(?:64:ff9b:|100::|2002:)/iu.test(host)
  }
  if (!/^\d+\.\d+\.\d+\.\d+$/u.test(host)) return !host.includes('.')
  return isDisallowedIpv4(host)
}

export function isStrictLoopbackHostDomain(parsedHostname, rawUrl) {
  const stripPort = value => {
    const s = String(value ?? '').trim().toLowerCase()
    if (!s) return ''
    if (s.startsWith('[')) {
      const m = /^(\[[^\]]+\])(?::\d*)?$/u.exec(s)
      return m ? m[1] : ''
    }
    const m = /^([^:]+)(?::\d*)?$/u.exec(s)
    return m ? m[1] : ''
  }
  const extractRawHost = value => {
    const trimmed = String(value ?? '').trim()
    const scheme = /^[a-z][a-z0-9+.-]*:\/\/([^/?#\\]*)/iu.exec(trimmed)
    if (!scheme) return ''
    const authority = scheme[1]
    if (!authority || authority.includes('@')) return ''
    return stripPort(authority)
  }
  const parsedHost = stripPort(parsedHostname)
  const rawHost = extractRawHost(rawUrl)
  const allowed = new Set(['localhost', LOOPBACK_IPV4, '[::1]'])
  return allowed.has(parsedHost) && parsedHost === rawHost
}
