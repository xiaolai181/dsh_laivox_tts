import {
  BUILTIN_MANIFESTS,
  customEngineManifest,
  isCustomEngineId,
  normalizeManifest,
} from '../../domain/engine-caps.mjs'
import { edgeProsody, instructFor } from '../../domain/voice-direction.mjs'
import { edgeVoices } from '../edge.mjs'
import { synthesizeEdgePart } from './edge.mjs'
import { laivoxCatalog, laivoxPreview, synthesizeLaivoxPart } from './laivox/index.mjs'

function cloneManifest(base, overrides = {}) {
  return normalizeManifest({
    ...base,
    ...overrides,
    capabilities: {
      ...base.capabilities,
      ...(overrides.capabilities ?? {}),
    },
  })
}

export function createBuiltinProviders({
  synthesizeEdge = synthesizeEdgePart,
  synthesizeLaivox = synthesizeLaivoxPart,
} = {}) {
  const edge = {
    id: 'edge',
    kind: 'edge',
    manifest() {
      return cloneManifest(BUILTIN_MANIFESTS.edge)
    },
    async synthesize(part, { signal } = {}) {
      return synthesizeEdge(part, edgeProsody(part.emotion, part.intensity), signal)
    },
    async listVoices() {
      return edgeVoices
    },
  }

  const laivox = {
    id: 'laivox',
    kind: 'laivox',
    manifest(_settings, status = {}) {
      const caps = status.laivoxCapabilities
      return cloneManifest(BUILTIN_MANIFESTS.laivox, {
        configured: Boolean(status.laivoxConfigured),
        ...(caps && typeof caps === 'object' ? {
          synthesisAllowed: caps.synthesisAllowed !== false,
          aiAllowed: caps.aiAllowed === true,
        } : {}),
      })
    },
    async synthesize(part, { gateway, save, signal, freezeGone = false } = {}) {
      return synthesizeLaivox(part, instructFor(part), gateway, save, signal, { freezeGone })
    },
    async listVoices({ session, signal, refresh = false } = {}) {
      return laivoxCatalog(session, signal, { refresh })
    },
    async preview(voice, { signal, gatewayFor } = {}) {
      return laivoxPreview(voice, signal, { gatewayFor })
    },
  }

  return { edge, laivox }
}

/**
 * Runtime registry routing synthesis, capability discovery, and voice catalogs
 * across built-in providers and configured custom engines.
 */
export function createEngineRegistry({
  builtIns = createBuiltinProviders(),
  customResolver = null,
} = {}) {
  function findProfile(engineId, settings) {
    if (!isCustomEngineId(engineId)) return null
    const list = Array.isArray(settings?.customEngines) ? settings.customEngines : []
    const profileId = engineId.slice('custom:'.length)
    return list.find(item => item?.id === profileId) ?? null
  }

  function isKnownEngine(engineId, settings = null) {
    if (typeof engineId !== 'string' || !engineId) return false
    if (Object.hasOwn(builtIns, engineId)) return true
    if (customResolver && isCustomEngineId(engineId)) {
      if (typeof customResolver.has === 'function') return Boolean(customResolver.has(engineId, settings))
      return Boolean(customResolver.resolve(engineId, settings))
    }
    return false
  }

  function getProvider(engineId, settings = null) {
    if (Object.hasOwn(builtIns, engineId)) return builtIns[engineId]
    if (customResolver && isCustomEngineId(engineId)) {
      return customResolver.resolve(engineId, settings) ?? null
    }
    return null
  }

  function getManifest(engineId, settings = null, status = {}) {
    const provider = getProvider(engineId, settings)
    if (provider && typeof provider.manifest === 'function') {
      return provider.manifest(settings, status)
    }
    const profile = findProfile(engineId, settings)
    if (profile && isKnownEngine(engineId, settings)) {
      const hasKey = Boolean(status.customKeys?.[profile.id] ?? profile.hasKey)
      return customEngineManifest(profile, hasKey)
    }
    return null
  }

  function listManifests(settings = null, status = {}) {
    const items = []
    for (const id of Object.keys(builtIns)) {
      const manifest = getManifest(id, settings, status)
      if (manifest) items.push(manifest)
    }
    const profiles = Array.isArray(settings?.customEngines) ? settings.customEngines : []
    for (const profile of profiles) {
      if (!profile?.id) continue
      const engineId = 'custom:' + profile.id
      if (!isKnownEngine(engineId, settings)) continue
      const manifest = getManifest(engineId, settings, status)
      if (manifest) items.push(manifest)
    }
    return items
  }

  function manifestMap(settings = null, status = {}) {
    const out = {}
    for (const item of listManifests(settings, status)) out[item.id] = item
    return out
  }

  async function resolveCatalogDetailed(engineId, { settings = null, roles = [], session = null, signal, refresh = false } = {}) {
    if (engineId === 'edge') {
      return {
        voices: edgeVoices,
        meta: { dynamicSupported: false, dynamicStatus: 'ok', totalCount: edgeVoices.length, dynamicCount: 0, staticCount: edgeVoices.length },
      }
    }
    if (engineId === 'laivox') {
      const voices = await laivoxCatalog(session, signal, { refresh })
      return {
        voices,
        meta: { dynamicSupported: true, dynamicStatus: 'ok', totalCount: voices.length, dynamicCount: voices.length, staticCount: 0 },
      }
    }
    const provider = getProvider(engineId, settings)
    if (!provider) throw new Error('INVALID_INPUT')
    let result
    if (typeof provider.listVoicesDetailed === 'function') {
      result = await provider.listVoicesDetailed({ signal, settings, refresh })
    } else {
      let list = []
      if (typeof provider.listVoices === 'function') {
        try { list = await provider.listVoices({ signal, settings, refresh }) } catch { list = [] }
      }
      result = {
        voices: list,
        meta: { dynamicSupported: true, dynamicStatus: 'ok', totalCount: list.length, dynamicCount: list.length, staticCount: 0 },
      }
    }
    const out = [...(result.voices ?? [])]
    const profile = findProfile(engineId, settings)
    const defaultVoice = profile?.extra?.defaultVoice
    if (typeof defaultVoice === 'string' && defaultVoice.trim()) {
      const id = defaultVoice.trim()
      const idx = out.findIndex(item => item?.id === id)
      if (idx >= 0) {
        const [matched] = out.splice(idx, 1)
        out.unshift({ ...matched, isDefault: true })
      } else {
        out.unshift({ id, name: id, source: 'static', group: 'system', isDefault: true })
      }
    }
    const seen = new Set(out.map(item => item?.id).filter(Boolean))
    for (const role of roles ?? []) {
      const explicit = role?.voices?.[engineId]
      if (typeof explicit === 'string' && explicit.trim() && !seen.has(explicit.trim())) {
        const id = explicit.trim()
        seen.add(id)
        out.push({ id, name: id, source: 'static', group: 'system' })
      }
      const ov = role?.voices?.override
      if (ov?.engine === engineId && typeof ov.voiceId === 'string' && ov.voiceId.trim() && !seen.has(ov.voiceId.trim())) {
        const id = ov.voiceId.trim()
        seen.add(id)
        out.push({ id, name: id, source: 'static', group: 'system' })
      }
    }
    return {
      voices: out,
      meta: {
        ...(result.meta ?? { dynamicSupported: true, dynamicStatus: 'ok' }),
        totalCount: out.length,
      },
    }
  }

  async function resolveCatalog(engineId, opts = {}) {
    if (engineId === 'edge') return edgeVoices
    if (engineId === 'laivox') return laivoxCatalog(opts.session ?? null, opts.signal, { refresh: Boolean(opts.refresh) })
    try {
      const detailed = await resolveCatalogDetailed(engineId, opts)
      return detailed.voices
    } catch (err) {
      if (err?.message === 'INVALID_INPUT') throw err
      const provider = getProvider(engineId, opts.settings ?? null)
      if (!provider) throw err
      const profile = findProfile(engineId, opts.settings ?? null)
      const fallback = []
      const seen = new Set()
      const defaultVoice = profile?.extra?.defaultVoice
      if (typeof defaultVoice === 'string' && defaultVoice.trim()) {
        seen.add(defaultVoice.trim())
        fallback.push({ id: defaultVoice.trim(), name: defaultVoice.trim(), isDefault: true })
      }
      for (const role of opts.roles ?? []) {
        const explicit = role?.voices?.[engineId]
        if (typeof explicit === 'string' && explicit.trim() && !seen.has(explicit.trim())) {
          seen.add(explicit.trim())
          fallback.push({ id: explicit.trim(), name: explicit.trim() })
        }
        const ov = role?.voices?.override
        if (ov?.engine === engineId && typeof ov.voiceId === 'string' && ov.voiceId.trim() && !seen.has(ov.voiceId.trim())) {
          seen.add(ov.voiceId.trim())
          fallback.push({ id: ov.voiceId.trim(), name: ov.voiceId.trim() })
        }
      }
      return fallback
    }
  }

  async function probeDraft(draftProfile, opts = {}) {
    if (customResolver && typeof customResolver.probeDraft === 'function') {
      return await customResolver.probeDraft(draftProfile, opts)
    }
    throw new Error('INVALID_INPUT')
  }

  return {
    isKnownEngine,
    getProvider,
    getManifest,
    listManifests,
    manifestMap,
    resolveCatalog,
    resolveCatalogDetailed,
    probeDraft,
    builtInIds: Object.freeze(Object.keys(builtIns)),
  }
}

export function createDefaultRegistry(options = {}) {
  return createEngineRegistry(options)
}
