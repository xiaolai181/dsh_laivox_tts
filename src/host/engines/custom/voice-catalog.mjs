// In-memory LRU voice catalog cache with salted key hashing and safe fallback metadata.
import { createHash, randomBytes } from 'node:crypto'
import { normalizeBaseUrlForCompare } from '../../../domain/custom-providers.mjs'
import { redactSecret } from './request.mjs'

const CACHE_SALT = randomBytes(16).toString('hex')

export function catalogResult(rows = [], metadata = {}) {
  const byId = new Map()
  for (const row of rows ?? []) {
    const id = typeof row?.id === 'string' ? row.id.trim() : ''
    if (!id || byId.has(id)) continue
    const source = row.source === 'static' ? 'static' : 'dynamic'
    byId.set(id, {
      ...row,
      id,
      name: typeof row.name === 'string' && row.name.trim() ? row.name.trim() : id,
      source,
      group: row.group ?? (source === 'static' ? 'system' : 'personal'),
    })
  }
  const voices = [...byId.values()]
  const dynamicCount = voices.filter(v => v.source === 'dynamic').length
  return {
    voices,
    meta: {
      dynamicSupported: true,
      dynamicStatus: 'ok',
      ...metadata,
      totalCount: voices.length,
      dynamicCount,
      staticCount: voices.length - dynamicCount,
    },
  }
}

function catalogCacheKey({ provider, baseUrl, model, apiKey }) {
  const secretHash = createHash('sha256')
    .update(CACHE_SALT)
    .update('\0')
    .update(String(apiKey ?? '').trim())
    .digest('hex')
    .slice(0, 16)
  return JSON.stringify([
    String(provider ?? '').trim(),
    normalizeBaseUrlForCompare(baseUrl),
    String(model ?? '').trim(),
    secretHash,
  ])
}

export function createVoiceCatalogCache({
  ttlMs = 60_000,
  maxEntries = 64,
  now = () => Date.now(),
} = {}) {
  const cache = new Map()
  const flights = new Map()

  function put(key, result) {
    cache.delete(key)
    cache.set(key, { at: now(), expiresAt: now() + ttlMs, result })
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }

  function isAuthFailure(err) {
    return err?.message === 'CUSTOM_ENGINE_AUTH_FAILED' || err?.errorKind === 'auth'
  }

  async function getOrFetch({
    provider,
    baseUrl,
    model = '',
    apiKey = '',
    refresh = false,
    signal,
    fetcher,
    fallbackVoices = [],
    dynamicSupported = true,
  }) {
    signal?.throwIfAborted?.()
    const key = catalogCacheKey({ provider, baseUrl, model, apiKey })
    const ts = now()
    const cached = cache.get(key)
    if (!refresh && cached && cached.expiresAt > ts) {
      cache.delete(key)
      cache.set(key, cached)
      return cached.result
    }
    const existingFlight = flights.get(key)
    if (existingFlight && !refresh) {
      return await existingFlight
    }

    const promise = (async () => {
      try {
        const result = await fetcher(signal)
        const normalized = result?.voices && result?.meta
          ? result
          : catalogResult(Array.isArray(result) ? result : [], { dynamicSupported })
        if (normalized.meta.dynamicStatus !== 'error') {
          put(key, normalized)
        }
        return normalized
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') throw err
        if (isAuthFailure(err)) {
          cache.delete(key)
          throw err
        }
        const safeMessage = redactSecret(err?.detail || err?.message || '目录加载失败', [apiKey])
        if (Array.isArray(fallbackVoices) && fallbackVoices.length > 0) {
          return catalogResult(fallbackVoices, {
            dynamicSupported,
            dynamicStatus: 'fallback_static',
            errorMessage: safeMessage,
            errorCode: err?.message,
          })
        }
        if (cached?.result?.voices?.length > 0) {
          return catalogResult(cached.result.voices, {
            ...cached.result.meta,
            stale: true,
            dynamicStatus: 'error',
            errorMessage: safeMessage,
            errorCode: err?.message,
          })
        }
        return catalogResult([], {
          dynamicSupported,
          dynamicStatus: 'error',
          errorMessage: safeMessage,
          errorCode: err?.message,
        })
      } finally {
        if (flights.get(key) === promise) flights.delete(key)
      }
    })()

    flights.set(key, promise)
    return await promise
  }

  function clear() {
    cache.clear()
    flights.clear()
  }

  function deleteByProvider(provider) {
    const prefix = `[${JSON.stringify(String(provider ?? '').trim())},`
    for (const key of cache.keys()) {
      if (key.startsWith(prefix)) cache.delete(key)
    }
  }

  return { getOrFetch, clear, deleteByProvider }
}
