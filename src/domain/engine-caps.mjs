// Declarative engine capability manifests shared between Host and Client.
// Built-in engines keep fixed manifests so existing cache keys and behavior stay identical.
import {
  describeProviderLanguageTags,
  getCustomProviderManifest,
  isVerifiedCustomProfile,
} from './custom-providers.mjs'

export const CUSTOM_ENGINE_PREFIX = 'custom:'

export const BUILTIN_MANIFESTS = Object.freeze({
  edge: Object.freeze({
    id: 'edge',
    kind: 'edge',
    provider: 'edge',
    isCustom: false,
    label: 'Edge 在线语音',
    isLocal: false,
    requiresKey: false,
    configured: true,
    billingNote: '内置在线语音 · 无需账号',
    capabilities: Object.freeze({
      modes: Object.freeze(['reading', 'multi']),
      supportsInstruct: false,
      supportsEmotionProsody: true,
      supportsRetake: false,
      supportsCustomPreview: true,
      supportsVoiceRevision: false,
      maxSegmentChars: 1200,
      recommendedConcurrency: 2,
    }),
  }),
  laivox: Object.freeze({
    id: 'laivox',
    kind: 'laivox',
    provider: 'laivox',
    isCustom: false,
    label: 'LaiVox',
    isLocal: false,
    requiresKey: true,
    configured: false,
    billingNote: '推荐使用 · 增值付费，需 API Key',
    capabilities: Object.freeze({
      modes: Object.freeze(['reading', 'multi']),
      supportsInstruct: true,
      supportsEmotionProsody: false,
      supportsRetake: true,
      supportsCustomPreview: false,
      supportsVoiceRevision: true,
      maxSegmentChars: 1200,
      recommendedConcurrency: 4,
    }),
  }),
})

export function isCustomEngineId(id) {
  return typeof id === 'string' && id.startsWith(CUSTOM_ENGINE_PREFIX) && id.length > CUSTOM_ENGINE_PREFIX.length
}

export function customProfileIdOf(id) {
  return isCustomEngineId(id) ? id.slice(CUSTOM_ENGINE_PREFIX.length) : null
}

export function parseEngineId(id) {
  if (id === 'edge' || id === 'laivox') return { builtin: true, kind: id, id }
  if (isCustomEngineId(id)) return { builtin: false, kind: 'custom', id, profileId: id.slice(CUSTOM_ENGINE_PREFIX.length) }
  return null
}

export function normalizeManifest(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id) return null
  const caps = raw.capabilities && typeof raw.capabilities === 'object' ? raw.capabilities : {}
  const modes = Array.isArray(caps.modes) && caps.modes.length
    ? caps.modes.filter(mode => mode === 'reading' || mode === 'multi')
    : ['reading', 'multi']
  const kind = typeof raw.kind === 'string' && raw.kind ? raw.kind : raw.id
  return {
    id: raw.id,
    kind,
    provider: typeof raw.provider === 'string' && raw.provider ? raw.provider : kind,
    isCustom: isCustomEngineId(raw.id),
    label: typeof raw.label === 'string' && raw.label ? raw.label : raw.id,
    isLocal: Boolean(raw.isLocal),
    requiresKey: raw.requiresKey !== false,
    configured: Boolean(raw.configured),
    billingNote: typeof raw.billingNote === 'string' ? raw.billingNote : '',
    ...(typeof raw.model === 'string' && raw.model ? { model: raw.model } : {}),
    ...(typeof raw.verified === 'boolean' ? { verified: raw.verified } : {}),
    ...(Number.isSafeInteger(raw.verifiedAt) && raw.verifiedAt > 0 ? { verifiedAt: raw.verifiedAt } : {}),
    ...(typeof raw.hasOfficialSample === 'boolean' ? { hasOfficialSample: raw.hasOfficialSample } : {}),
    ...(typeof raw.supportsSpeed === 'boolean' ? { supportsSpeed: raw.supportsSpeed } : {}),
    ...(typeof raw.supportsExtraBody === 'boolean' ? { supportsExtraBody: raw.supportsExtraBody } : {}),
    ...(raw.languageSummary && typeof raw.languageSummary === 'object' ? { languageSummary: raw.languageSummary } : {}),
    capabilities: {
      modes: modes.length ? modes : ['reading', 'multi'],
      supportsInstruct: Boolean(caps.supportsInstruct),
      supportsEmotionProsody: Boolean(caps.supportsEmotionProsody),
      supportsRetake: caps.supportsRetake !== false,
      supportsCustomPreview: caps.supportsCustomPreview !== false,
      supportsVoiceRevision: Boolean(caps.supportsVoiceRevision),
      maxSegmentChars: Number.isSafeInteger(caps.maxSegmentChars) && caps.maxSegmentChars > 0 ? caps.maxSegmentChars : 1200,
      recommendedConcurrency: Number.isSafeInteger(caps.recommendedConcurrency) && caps.recommendedConcurrency > 0 ? caps.recommendedConcurrency : 2,
    },
  }
}

export function supportsCapability(manifest, capability) {
  if (!manifest?.capabilities || typeof capability !== 'string') return false
  return Boolean(manifest.capabilities[capability])
}

export function customEngineManifest(profile, hasKey = false) {
  if (!profile || typeof profile.id !== 'string' || !profile.id) return null
  const kind = profile.provider || 'openai-compat'
  const pm = getCustomProviderManifest(kind)
  const isLocal = pm ? Boolean(pm.isLocal) : kind === 'local-http'
  const requiresKey = pm ? Boolean(pm.requiresKey) : !isLocal
  const resolvedHasKey = Boolean(hasKey)
  const configured = isLocal ? Boolean(profile.baseUrl) : Boolean(resolvedHasKey && profile.baseUrl)
  const model = (typeof profile.model === 'string' && profile.model.trim()) || pm?.defaultModel || ''
  let defaultMax = pm?.maxCharsPerRequest ?? 2000
  if (kind === 'dashscope' && model && !/^qwen3-tts/iu.test(model)) defaultMax = 2000
  let defaultConc = pm?.ratePolicy?.maxConcurrent ?? 2
  if (kind === 'fish-audio' && model === 's3-pro-free') defaultConc = 2
  const supportsInstruct = isLocal
    ? Boolean(profile.extra?.supportsInstruct)
    : Boolean(pm?.supportsInstruction)
  const verified = isVerifiedCustomProfile({ ...profile, hasKey: resolvedHasKey })
  return normalizeManifest({
    id: CUSTOM_ENGINE_PREFIX + profile.id,
    kind,
    provider: kind,
    label: profile.name || profile.id,
    isLocal,
    requiresKey,
    configured,
    model,
    verified,
    ...(verified && profile.verifiedAt ? { verifiedAt: profile.verifiedAt } : {}),
    hasOfficialSample: Boolean(pm?.hasOfficialSample),
    supportsSpeed: Boolean(pm?.supportsSpeed),
    supportsExtraBody: Boolean(pm?.supportsExtraBody),
    languageSummary: describeProviderLanguageTags(kind, model),
    billingNote: isLocal ? '自建本地配音（遵循标准 OpenAI TTS 格式，需自行部署）' : '第三方配音平台（自带 Key）',
    capabilities: {
      modes: ['reading', 'multi'],
      supportsInstruct,
      supportsEmotionProsody: false,
      supportsRetake: true,
      supportsCustomPreview: true,
      supportsVoiceRevision: false,
      maxSegmentChars: Number.isSafeInteger(profile.maxChars) && profile.maxChars > 0 ? profile.maxChars : defaultMax,
      recommendedConcurrency: Number.isSafeInteger(profile.concurrency) && profile.concurrency > 0 ? profile.concurrency : defaultConc,
    },
  })
}
