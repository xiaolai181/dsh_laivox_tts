import { CUSTOM_ENGINE_PREFIX, customEngineManifest, isCustomEngineId } from '../../../domain/engine-caps.mjs'
import { createCustomCredentials } from './credentials.mjs'
import { createCustomHttpRuntime, validateEngineUrl } from './request.mjs'
import { createOpenAiCompatProvider } from './openai-compat.mjs'
import { createSiliconFlowProvider } from './siliconflow.mjs'
import { createDashscopeProvider } from './dashscope.mjs'
import { createMiniMaxProvider } from './minimax.mjs'
import { createBreezeProvider } from './breeze.mjs'
import { createElevenLabsProvider } from './elevenlabs.mjs'
import { createFishAudioProvider } from './fish-audio.mjs'
import { createMimoProvider } from './mimo.mjs'
import { createLocalHttpProvider } from './local-http.mjs'
import { createVoiceCatalogCache } from './voice-catalog.mjs'

export { createCustomCredentials, customKeyRef } from './credentials.mjs'
export { boundFetch, resolveAllowedEndpoint } from './endpoint-policy.mjs'
export {
  assertSafePreviewUrl,
  cleanBaseUrl,
  createCustomHttpRuntime,
  isLoopbackHostname,
  isPrivateOrDisallowedHost,
  isStrictLoopbackHost,
  readErrorDetail,
  redactSecret,
  validateEngineUrl,
} from './request.mjs'
export {
  base64ToBuffer,
  concatPcm24k,
  decodeAndNormalizeTo24kPcm,
  hexToBuffer,
  sniffAudioContainer,
  splitTextByChars,
} from './audio-decode.mjs'
export { catalogResult, createVoiceCatalogCache } from './voice-catalog.mjs'

const FACTORIES = {
  siliconflow: createSiliconFlowProvider,
  dashscope: createDashscopeProvider,
  minimax: createMiniMaxProvider,
  breeze: createBreezeProvider,
  elevenlabs: createElevenLabsProvider,
  'fish-audio': createFishAudioProvider,
  mimo: createMimoProvider,
  'local-http': createLocalHttpProvider,
  'openai-compat': createOpenAiCompatProvider,
}

export const CUSTOM_PROVIDER_KINDS = Object.freeze(Object.keys(FACTORIES))

export function createCustomEngineResolver({
  credentials = null,
  fetchImpl = globalThis.fetch,
  runtime = null,
  catalogCache = null,
  library = null,
  ownerEpoch = 'local',
  ...runtimeOptions
} = {}) {
  const credAdapter = createCustomCredentials(credentials, { library, ownerEpoch })
  const httpRuntime = runtime ?? createCustomHttpRuntime({ fetchImpl, ...runtimeOptions })
  const sharedCatalogCache = catalogCache ?? createVoiceCatalogCache()
  const providerCache = new Map()

  function profileFor(engineId, settings) {
    if (!isCustomEngineId(engineId)) return null
    const id = engineId.slice(CUSTOM_ENGINE_PREFIX.length)
    const profiles = Array.isArray(settings?.customEngines) ? settings.customEngines : []
    return profiles.find(item => item?.id === id) ?? null
  }

  function has(engineId, settings) {
    const profile = profileFor(engineId, settings)
    return Boolean(profile && Object.hasOwn(FACTORIES, profile.provider))
  }

  function resolve(engineId, settings) {
    const profile = profileFor(engineId, settings)
    if (!profile || !Object.hasOwn(FACTORIES, profile.provider)) return null
    const sig = JSON.stringify([
      profile.id,
      profile.provider,
      profile.name,
      profile.baseUrl,
      profile.model,
      profile.maxChars,
      profile.concurrency,
      Boolean(profile.hasKey),
      profile.keyRevision ?? 0,
      profile.keySlot ?? '',
      profile.extra ?? null,
    ])
    const cached = providerCache.get(profile.id)
    if (cached && cached.sig === sig) return cached.provider
    const boundCredentials = {
      getKey: id => credAdapter.getKey(id, profile.keySlot ?? null),
      hasKey: id => credAdapter.hasKey(id, profile.keySlot ?? null),
      setKey: (id, key) => credAdapter.setKey(id, key, profile.keySlot ?? null),
      deleteKey: id => credAdapter.deleteKey(id, profile.keySlot ?? null),
    }
    const provider = FACTORIES[profile.provider]({
      profile,
      runtime: httpRuntime,
      credentials: boundCredentials,
      catalogCache: sharedCatalogCache,
    })
    providerCache.set(profile.id, { sig, provider })
    return provider
  }

  function createDraftProvider(draftProfile, { apiKey = undefined } = {}) {
    if (!draftProfile || typeof draftProfile.provider !== 'string' || !Object.hasOwn(FACTORIES, draftProfile.provider)) {
      return null
    }
    const cleanId = typeof draftProfile.id === 'string' && draftProfile.id.trim()
      ? draftProfile.id.trim()
      : 'draft'
    const hasExplicitApiKeyArg = apiKey !== undefined
    const explicitKey = typeof apiKey === 'string' ? apiKey.trim() : ''
    const normalizedProfile = {
      ...draftProfile,
      id: cleanId,
      hasKey: Boolean(explicitKey) || (!hasExplicitApiKeyArg && Boolean(draftProfile.hasKey)),
    }
    const draftCredentials = {
      async getKey() {
        // When the caller explicitly provides apiKey (including '' on cross-origin),
        // never fall back to stored credentials for the old origin.
        if (hasExplicitApiKeyArg) return explicitKey || null
        if (draftProfile.id && typeof draftProfile.id === 'string') {
          return credAdapter.getKey(draftProfile.id, draftProfile.keySlot ?? null)
        }
        return null
      },
    }
    return FACTORIES[draftProfile.provider]({
      profile: normalizedProfile,
      runtime: httpRuntime,
      credentials: draftCredentials,
      catalogCache: sharedCatalogCache,
    })
  }

  async function listVoicesDetailedForDraft(draftProfile, { apiKey = undefined, refresh = false, signal } = {}) {
    const provider = createDraftProvider(draftProfile, { apiKey })
    if (!provider) throw new Error('INVALID_INPUT')
    if (typeof provider.listVoicesDetailed === 'function') {
      return await provider.listVoicesDetailed({ signal, refresh })
    }
    const voices = (await provider.listVoices?.({ signal, refresh })) ?? []
    return {
      voices,
      meta: {
        dynamicSupported: true,
        dynamicStatus: 'ok',
        totalCount: voices.length,
        dynamicCount: voices.length,
        staticCount: 0,
      },
    }
  }

  async function probeDraft(draftProfile, { apiKey = undefined, voiceId, text, locale, signal, timeoutMs = 15_000 } = {}) {
    const provider = createDraftProvider(draftProfile, { apiKey })
    if (!provider) throw new Error('INVALID_INPUT')
    if (typeof provider.probe === 'function') {
      return await provider.probe({ voiceId, text, locale }, { signal, timeoutMs })
    }
    return await provider.synthesize({ id: 0, text: text || 'Voice connection test.', voiceId, emotion: 'neutral', intensity: 0 }, { signal })
  }

  function invalidate(profileId) {
    if (profileId) {
      const existing = providerCache.get(profileId)
      if (existing?.provider?.kind) {
        sharedCatalogCache.deleteByProvider(existing.provider.kind)
      }
      providerCache.delete(profileId)
    } else {
      providerCache.clear()
      sharedCatalogCache.clear()
    }
  }

  return {
    has,
    resolve,
    invalidate,
    createDraftProvider,
    listVoicesDetailedForDraft,
    probeDraft,
    credentials: credAdapter,
    bindLibrary: (nextLibrary, epoch, ready) => credAdapter.bindLibrary(nextLibrary, epoch, ready),
    runtime: httpRuntime,
    catalogCache: sharedCatalogCache,
    manifestFor: (profile, hasKey) => customEngineManifest(profile, hasKey),
  }
}
