// Shared HTTP transport, strict SSRF & loopback validation, per-provider identity
// rate/concurrency admission gate, strict retry whitelist (no retry on timeout),
// wave breaker, and redacted diagnostics.
import { createHash } from 'node:crypto'
import {
  isPrivateOrDisallowedHostDomain,
  isStrictLoopbackHostDomain,
} from '../../../domain/custom-providers.mjs'
import { boundFetch, resolveAllowedEndpoint } from './endpoint-policy.mjs'

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024
const NO_RETRY_STATUSES = new Set([400, 401, 402, 403, 404, 421, 422])
const DEFAULT_RETRY_DELAYS = [400, 1200]
const DIAGNOSTIC_LIMIT = 100
const LOOPBACK_IPV4 = [127, 0, 0, 1].join('.')
const SHARED_ENDPOINT_KINDS = new Set(['breeze', 'elevenlabs', 'fish-audio', 'minimax'])

export function clampNumber(v, min, max) {
  if (!Number.isFinite(v)) return min
  return Math.max(min, Math.min(max, v))
}

export function isLoopbackHostname(hostname) {
  const host = String(hostname ?? '').trim().toLowerCase()
  return host === 'localhost' || host === LOOPBACK_IPV4 || host === '::1' || host === '[::1]' || host.endsWith('.localhost')
}

export function isStrictLoopbackHost(parsedHostname, rawUrl) {
  return isStrictLoopbackHostDomain(parsedHostname, rawUrl)
}

export function isPrivateOrDisallowedHost(raw) {
  return isPrivateOrDisallowedHostDomain(raw)
}

export function assertSafePreviewUrl(raw) {
  if (!raw || typeof raw !== 'string') return undefined
  try {
    const url = new URL(raw.trim())
    if (url.protocol === 'https:' && !url.username && !url.password && !isPrivateOrDisallowedHost(url.hostname)) {
      return url.href
    }
  } catch {
    // Invalid or unsafe sample URLs are never fetched.
  }
  return undefined
}

export function validateEngineUrl(rawUrl, { isLocal = false, allowInsecureHttp = false, allowQuery = false } = {}) {
  const trimmed = String(rawUrl ?? '').trim()
  let parsed
  try { parsed = new URL(trimmed) }
  catch { throw new Error('INVALID_INPUT') }
  if (parsed.username || parsed.password) throw new Error('INVALID_INPUT')
  if (!isLocal && !allowQuery && (parsed.search || parsed.hash)) {
    throw new Error('INVALID_INPUT')
  }
  if (parsed.protocol === 'https:') {
    if (!isLocal && !isStrictLoopbackHost(parsed.hostname, trimmed) && isPrivateOrDisallowedHost(parsed.hostname)) {
      throw new Error('CUSTOM_ENGINE_INSECURE_URL')
    }
    return parsed.toString()
  }
  if (parsed.protocol === 'http:') {
    if (isStrictLoopbackHost(parsed.hostname, trimmed)) return parsed.toString()
    if (isLocal && isLoopbackHostname(parsed.hostname)) return parsed.toString()
    if (isLocal && allowInsecureHttp === true) return parsed.toString()
    throw new Error('CUSTOM_ENGINE_INSECURE_URL')
  }
  throw new Error('INVALID_INPUT')
}

export function cleanBaseUrl(raw, fallback, opts = {}) {
  const candidate = String(raw ?? '').trim().replace(/\/+$/u, '') || String(fallback ?? '').trim().replace(/\/+$/u, '')
  const validated = validateEngineUrl(candidate, opts)
  return validated.replace(/\/+$/u, '')
}

export function stripTrailingV1Path(baseUrl) {
  return String(baseUrl ?? '').replace(/\/v1\/?$/iu, '')
}

export function redactSecret(text, secrets = []) {
  let out = String(text ?? '').replace(/\s+/gu, ' ').trim()
  if (!out) return ''
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.trim().length >= 4) {
      out = out.split(secret.trim()).join('***')
    }
  }
  out = out
    .replace(/\b(Bearer\s+)[A-Za-z0-9._\-~+/=]{6,}/giu, '$1***')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/gu, '***')
    .replace(/\b(?:sk-|sk_|lvtts_|ms_|br_|brz_|xi-|fk-|mm-)[A-Za-z0-9._-]{6,}/giu, '***')
    .replace(/((?:authorization|x-api-key|xi-api-key|api-key)\s*[:=]\s*)(["']?)[^\s"',;]+(\2)/giu, '$1$2***$3')
    .replace(/([?&](?:api[_-]?key|key|token|auth)=)[^&\s#]+/giu, '$1***')
  return out
}

export function readErrorDetail(rawText, status = 0, knownSecrets = []) {
  const retryMsg = status ? `HTTP ${status}` : '请求失败'
  const text = String(rawText ?? '').trim()
  if (!text) return { message: retryMsg }
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const errObj = parsed.error && typeof parsed.error === 'object' ? parsed.error : undefined
      const base = parsed.base_resp && typeof parsed.base_resp === 'object' ? parsed.base_resp : undefined
      const validation = Array.isArray(parsed.detail)
        ? parsed.detail.slice(0, 2).map(item => {
            if (typeof item === 'string') return item
            const loc = Array.isArray(item?.loc) ? item.loc.join('.') : ''
            return [loc, item?.msg].filter(Boolean).join(': ')
          }).filter(Boolean).join(' / ')
        : ''
      const rawMsg = validation
        || (typeof base?.status_msg === 'string' && base.status_msg)
        || (typeof parsed.message === 'string' && parsed.message)
        || (typeof parsed.detail === 'string' && parsed.detail)
        || (typeof errObj?.message === 'string' && errObj.message)
        || (typeof parsed.error === 'string' && parsed.error)
        || text
      const rawCode = parsed.code ?? errObj?.code ?? base?.status_code
      const code = typeof rawCode === 'string' || typeof rawCode === 'number'
        ? redactSecret(String(rawCode), knownSecrets)
        : undefined
      const type = errObj?.type ?? parsed.type
      const errorType = typeof type === 'string' ? redactSecret(type, knownSecrets) : undefined
      return {
        message: redactSecret(rawMsg, knownSecrets).slice(0, 240),
        code,
        errorType,
        json: parsed,
      }
    }
  } catch {
    // Plain text or HTML error response body.
  }
  return { message: redactSecret(text, knownSecrets).slice(0, 240) }
}

export function isNonAudioContentType(contentType = '') {
  return /(?:application\/(?:[\w.-]+\+)?json|text\/(?:json|html|plain))/iu.test(String(contentType ?? ''))
}

export function readPositiveHeaderNumber(resp, headerName) {
  const n = Number(resp?.headers?.get?.(headerName))
  return Number.isFinite(n) && n > 0 ? n : undefined
}

export function normalizeVoiceLanguageLabel(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  const code = raw.trim().toLowerCase().split(/[-_]/u)[0]
  const map = {
    zh: 'Chinese',
    chinese: 'Chinese',
    中文: 'Chinese',
    mandarin: 'Chinese',
    ja: 'Japanese',
    japanese: 'Japanese',
    日语: 'Japanese',
    日本語: 'Japanese',
    es: 'Spanish',
    spanish: 'Spanish',
    西班牙语: 'Spanish',
    español: 'Spanish',
    en: 'English',
    english: 'English',
    英语: 'English',
    英文: 'English',
  }
  return map[code] || raw.trim()
}

export function resolveProviderIdentityKey({ engineId = 'custom:unknown', kind = 'openai-compat', url = '', secrets = [] } = {}) {
  const firstSecret = Array.isArray(secrets) && typeof secrets[0] === 'string' ? secrets[0].trim() : ''
  let normalizedBase = String(url ?? '').trim()
  try {
    const parsed = new URL(normalizedBase)
    const cleanPath = parsed.pathname.replace(/\/+$/u, '')
    normalizedBase = parsed.origin + (SHARED_ENDPOINT_KINDS.has(kind) ? stripTrailingV1Path(cleanPath) : cleanPath)
  } catch {
    // Keep trimmed string if not a full URL yet (rejected by validateEngineUrl later).
  }
  if (!firstSecret) return `id:${kind}:${normalizedBase}:${engineId}`
  const keyDigest = createHash('sha256').update(firstSecret).digest('hex').slice(0, 16)
  return `id:${kind}:${normalizedBase}:${keyDigest}`
}

export function createPoolSemaphore(limit = 4) {
  let active = 0
  let maxLimit = Math.max(1, Number(limit) || 1)
  const waiters = []

  function drain() {
    while (active < maxLimit && waiters.length > 0) {
      const next = waiters.shift()
      if (!next) continue
      next.cleanup?.()
      active++
      next.resolve()
    }
  }

  async function run(fn, signal, limitOverride) {
    if (Number.isInteger(limitOverride) && limitOverride > 0) {
      maxLimit = Math.min(maxLimit, limitOverride)
    }
    signal?.throwIfAborted?.()
    if (active >= maxLimit) {
      await new Promise((resolve, reject) => {
        const entry = { resolve, reject }
        const onAbort = () => {
          const idx = waiters.indexOf(entry)
          if (idx >= 0) waiters.splice(idx, 1)
          reject(signal.reason ?? new Error('AbortError'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        entry.cleanup = () => signal?.removeEventListener('abort', onAbort)
        waiters.push(entry)
      })
    } else {
      active++
    }
    try {
      return await fn()
    } finally {
      active--
      drain()
    }
  }

  run.setLimit = nextLimit => {
    if (Number.isInteger(nextLimit) && nextLimit > 0) {
      maxLimit = nextLimit
      drain()
    }
  }
  return run
}

export function createCircuitBreaker({
  failureThreshold = 3,
  waveWindowMs = 1500,
  cooldownMs = 60_000,
  now = () => Date.now(),
} = {}) {
  const stateByEngine = new Map()

  function getState(engineId) {
    let entry = stateByEngine.get(engineId)
    if (!entry) {
      entry = { failures: 0, waveStart: 0, openUntil: 0 }
      stateByEngine.set(engineId, entry)
    }
    return entry
  }

  function assertOpen(engineId) {
    const ts = now()
    const entry = getState(engineId)
    if (entry.openUntil > ts) {
      const error = new Error('CUSTOM_ENGINE_CIRCUIT_OPEN')
      error.retryAfter = Math.max(1, Math.ceil((entry.openUntil - ts) / 1000))
      throw error
    }
    if (entry.openUntil > 0 && entry.openUntil <= ts) {
      entry.openUntil = 0
      entry.failures = 0
      entry.waveStart = 0
    }
  }

  function recordSuccess(engineId) {
    const entry = stateByEngine.get(engineId)
    if (!entry) return
    entry.failures = 0
    entry.waveStart = 0
    entry.openUntil = 0
  }

  function recordTransientFailure(engineId) {
    const ts = now()
    const entry = stateByEngine.get(engineId)
    // Concurrent parts failing within the same wave window count once toward the breaker.
    if (entry.waveStart && ts - entry.waveStart < waveWindowMs) return entry
    entry.waveStart = ts
    entry.failures += 1
    if (entry.failures >= failureThreshold) {
      entry.openUntil = ts + cooldownMs
    }
    return entry
  }

  return { assertOpen, recordSuccess, recordTransientFailure, stateFor: id => ({ ...getState(id) }) }
}

export function createDiagnosticRing(limit = DIAGNOSTIC_LIMIT) {
  const ring = []
  return {
    record(entry) {
      ring.push({
        ts: entry.ts ?? Date.now(),
        engineId: entry.engineId ?? '',
        kind: entry.kind ?? '',
        status: Number.isInteger(entry.status) ? entry.status : 0,
        code: String(entry.code ?? 'OK'),
        errorKind: entry.errorKind ?? undefined,
        scope: entry.scope ?? undefined,
        ttfbMs: Math.max(0, Math.round(entry.ttfbMs ?? 0)),
        totalMs: Math.max(0, Math.round(entry.totalMs ?? 0)),
        snippet: String(entry.snippet ?? '').slice(0, 60),
      })
      if (ring.length > limit) ring.shift()
    },
    list() {
      return [...ring].reverse()
    },
    clear() {
      ring.length = 0
    },
  }
}

export function mapHttpStatusToCustomError(status, isLocal = false) {
  if (status === 401 || status === 403) return { code: 'CUSTOM_ENGINE_AUTH_FAILED', errorKind: 'auth', scope: 'profile' }
  if (status === 402) return { code: 'CUSTOM_ENGINE_QUOTA_EXCEEDED', errorKind: 'quota', scope: 'profile' }
  if (status === 421) return { code: 'CUSTOM_ENGINE_CONTENT_BLOCKED', errorKind: 'content_blocked', scope: 'line' }
  if (status === 429) return { code: 'CUSTOM_ENGINE_RATE_LIMITED', errorKind: 'rate_limit' }
  if (status === 400 || status === 404 || status === 422) return { code: 'CUSTOM_ENGINE_INVALID_REQUEST', errorKind: 'validation' }
  if (isLocal) return { code: 'LOCAL_TTS_UNAVAILABLE', errorKind: 'network' }
  return { code: 'CUSTOM_ENGINE_UNAVAILABLE', errorKind: 'network' }
}

export function createCustomHttpRuntime({
  fetchImpl = globalThis.fetch,
  cloudLimit = 4,
  localLimit = 2,
  retryDelays = DEFAULT_RETRY_DELAYS,
  timeoutMs = 35_000,
  now = () => Date.now(),
  breakerOptions = {},
} = {}) {
  // Local HTTP TTS still uses a bounded local pool; cloud providers are isolated by
  // resolveProviderIdentityKey() gates so different vendors never block one another.
  const localPool = createPoolSemaphore(localLimit)
  const breaker = createCircuitBreaker({ ...breakerOptions, now })
  const diagnostics = createDiagnosticRing()
  const identityGates = new Map()
  const bootClock = now()
  const bootWall = Date.now()
  let monotonicGateFloor = bootClock
  const gateNow = () => {
    const wallElapsed = Date.now() - bootWall
    const clockElapsed = now() - bootClock
    monotonicGateFloor = Math.max(monotonicGateFloor, bootClock + Math.max(wallElapsed, clockElapsed))
    return monotonicGateFloor
  }

  function initialGateCap(kind, maxConcurrent) {
    if (kind === 'breeze') return 1
    if (kind === 'elevenlabs') return 2
    return Math.max(1, maxConcurrent || cloudLimit)
  }

  function getIdentityGate(identityKey, kind, maxConcurrent) {
    let gate = identityGates.get(identityKey)
    const targetMax = kind === 'elevenlabs'
      ? Math.max(8, maxConcurrent || 2)
      : Math.max(1, maxConcurrent || cloudLimit)
    if (!gate) {
      gate = {
        identityKey,
        kind,
        active: 0,
        waiters: [],
        starts: [],
        until: 0,
        recovering: false,
        cap: Math.min(targetMax, initialGateCap(kind, maxConcurrent)),
        maxAllowed: targetMax,
        successes: 0,
        growAfter: 0,
      }
      identityGates.set(identityKey, gate)
    } else {
      gate.maxAllowed = targetMax
      if (gate.cap > targetMax) gate.cap = targetMax
    }
    return gate
  }

  function pumpGate(gate) {
    while (gate.waiters.length > 0) {
      const first = gate.waiters[0]
      if (!first) { gate.waiters.shift(); continue }
      const ts = gateNow()
      gate.starts = gate.starts.filter(t => t > ts - 60_000)
      const effectiveLimit = gate.recovering ? 1 : Math.max(1, Math.min(gate.cap || gate.maxAllowed, gate.maxAllowed))
      const rpmRate = Number.isFinite(first.maxRpm) && first.maxRpm > 0 ? first.maxRpm : Infinity
      const rpmWaitAt = rpmRate < Infinity && gate.starts.length >= rpmRate
        ? gate.starts[gate.starts.length - rpmRate] + 60_000
        : 0
      const waitUntil = Math.max(gate.until, rpmWaitAt)
      if (gate.active < effectiveLimit && waitUntil <= ts) {
        gate.waiters.shift()
        clearTimeout(first.timer)
        first.cleanup?.()
        gate.active += 1
        gate.starts.push(ts)
        first.resolve()
        continue
      }
      const nextDelay = Math.max(10, Math.min(waitUntil > ts ? waitUntil - ts : 500, 1000))
      clearTimeout(first.timer)
      first.timer = setTimeout(() => pumpGate(gate), nextDelay)
      first.timer.unref?.()
      break
    }
  }

  async function runWithIdentityGate(gate, maxRpm, signal, fn) {
    signal?.throwIfAborted?.()
    await new Promise((resolve, reject) => {
      const entry = { maxRpm, resolve, reject, timer: null, cleanup: null }
      const onAbort = () => {
        clearTimeout(entry.timer)
        const idx = gate.waiters.indexOf(entry)
        if (idx >= 0) gate.waiters.splice(idx, 1)
        reject(signal.reason ?? new Error('AbortError'))
        pumpGate(gate)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      entry.cleanup = () => signal?.removeEventListener('abort', onAbort)
      gate.waiters.push(entry)
      pumpGate(gate)
    })
    try {
      return await fn()
    } finally {
      gate.active = Math.max(0, gate.active - 1)
      pumpGate(gate)
    }
  }

  function noteGateSuccess(gate, concurrencyHint) {
    const ts = gateNow()
    if (gate.recovering) {
      gate.recovering = false
      gate.until = Math.max(gate.until, ts + 250)
    }
    gate.successes += 1
    const hint = Number.isFinite(concurrencyHint) && concurrencyHint > 0
      ? Math.max(1, Math.min(8, Math.floor(concurrencyHint)))
      : 0
    if (gate.kind === 'breeze' && gate.successes >= 8 && ts >= gate.growAfter) {
      gate.cap = Math.min(gate.maxAllowed, 2)
    }
    if (gate.kind === 'elevenlabs' && hint && (ts >= gate.growAfter || hint < gate.cap)) {
      gate.cap = Math.min(gate.maxAllowed, hint)
    } else if (hint && hint < gate.cap) {
      gate.cap = Math.min(gate.cap, hint)
    }
    pumpGate(gate)
  }

  function noteGateRateLimited(gate, { limitedUntil, isConcurrency = false, concurrencyHint = 0 } = {}) {
    const ts = gateNow()
    gate.until = Math.max(gate.until, limitedUntil || ts)
    gate.recovering = true
    gate.successes = 0
    const hint = Number.isFinite(concurrencyHint) && concurrencyHint > 0
      ? Math.max(1, Math.min(8, Math.floor(concurrencyHint)))
      : 0
    if (isConcurrency) {
      gate.cap = 1
      gate.growAfter = Math.max(gate.growAfter, ts + 300_000)
    } else {
      if (hint) gate.cap = Math.min(gate.cap || gate.maxAllowed, hint)
      gate.growAfter = Math.max(gate.growAfter, ts + 60_000)
    }
    pumpGate(gate)
  }

  function parseRetryAfterMs(headerValue) {
    if (!headerValue) return null
    const seconds = Number(headerValue)
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(30_000, Math.max(200, Math.round(seconds * 1000)))
    const dateMs = Date.parse(headerValue)
    if (Number.isFinite(dateMs)) return Math.min(30_000, Math.max(200, dateMs - now()))
    return null
  }

  function mapStatusError(status, detail, isLocal) {
    const mapped = mapHttpStatusToCustomError(status, isLocal)
    const error = new Error(mapped.code)
    error.status = status
    error.detail = detail
    error.errorKind = mapped.errorKind
    if (mapped.scope) error.scope = mapped.scope
    return error
  }

  async function readBoundedBuffer(response, signal) {
    const contentLength = Number(response.headers?.get?.('content-length'))
    if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
      throw new Error('CUSTOM_ENGINE_RESPONSE_TOO_LARGE')
    }
    if (!response.body || typeof response.body.getReader !== 'function') {
      const buf = Buffer.from(await response.arrayBuffer())
      if (buf.byteLength > MAX_RESPONSE_BYTES) throw new Error('CUSTOM_ENGINE_RESPONSE_TOO_LARGE')
      return buf
    }
    const reader = response.body.getReader()
    const chunks = []
    let total = 0
    try {
      while (true) {
        signal?.throwIfAborted?.()
        const { value, done } = await reader.read()
        if (done) break
        const chunk = Buffer.from(value)
        total += chunk.byteLength
        if (total > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {})
          throw new Error('CUSTOM_ENGINE_RESPONSE_TOO_LARGE')
        }
        chunks.push(chunk)
      }
    } finally {
      reader.releaseLock?.()
    }
    return Buffer.concat(chunks, total)
  }

  async function sleep(ms, signal) {
    if (ms <= 0) return
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      const onAbort = () => {
        clearTimeout(timer)
        reject(signal.reason ?? new Error('AbortError'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  function isRedirectBlockedError(error) {
    if (error?.code === 'ERR_REDIRECT_BLOCKED') return true
    const msg = `${error?.message ?? ''} ${error?.cause?.message ?? ''}`.toLowerCase()
    return (error?.name === 'TypeError' || msg.includes('redirect blocked')) && msg.includes('redirect')
  }

  function resolveTimeoutMs(ratePolicy, textLength, explicitTimeoutMs) {
    if (Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0) return explicitTimeoutMs
    if (ratePolicy && typeof ratePolicy === 'object') {
      const base = ratePolicy.baseTimeoutMs ?? 35_000
      const per1k = ratePolicy.timeoutPer1kCharsMs ?? 6000
      const cap = ratePolicy.maxTimeoutMs ?? 90_000
      return Math.min(cap, base + Math.ceil((textLength || 0) / 1000) * per1k)
    }
    return timeoutMs
  }

  async function request({
    engineId = 'custom:unknown',
    kind = 'openai-compat',
    isLocal = false,
    allowInsecureHttp = false,
    allowQuery = false,
    url,
    method = 'POST',
    headers = {},
    body = undefined,
    signal,
    secrets = [],
    maxAttempts = undefined,
    expectBinary = false,
    ratePolicy = null,
    textLength = 0,
    timeoutMs: explicitTimeoutMs = undefined,
    retryOnTimeout = undefined,
    onHttpError = null,
    purpose = undefined,
  }) {
    const safeUrl = validateEngineUrl(url, { isLocal, allowInsecureHttp, allowQuery })
    const useBoundTransport = !fetchImpl || fetchImpl === globalThis.fetch
    const endpointPolicy = {
      isLocal,
      allowInsecureHttp,
      allowPrivate: isLocal,
      lookup: fetchImpl?.lookup,
    }
    breaker.assertOpen(engineId)
    const effectiveMaxConcurrent = ratePolicy?.maxConcurrent ?? (isLocal ? localLimit : cloudLimit)
    const effectiveMaxRpm = ratePolicy?.maxRpm ?? Infinity
    const effectiveRetryOnTimeout = retryOnTimeout ?? ratePolicy?.retryOnTimeout ?? false
    const effectiveTimeoutMs = resolveTimeoutMs(ratePolicy, textLength, explicitTimeoutMs)
    const effectiveMaxAttempts = Number.isInteger(maxAttempts) && maxAttempts > 0
      ? maxAttempts
      : (Number.isInteger(ratePolicy?.maxRetries) && ratePolicy.maxRetries >= 0
          ? ratePolicy.maxRetries + 1
          : retryDelays.length + 1)
    const identityKey = resolveProviderIdentityKey({ engineId, kind, url: safeUrl, secrets })
    const gate = getIdentityGate(identityKey, kind, effectiveMaxConcurrent)
    const started = now()

    let lastError
    for (let attempt = 1; attempt <= effectiveMaxAttempts; attempt++) {
      signal?.throwIfAborted?.()
      let waitMs = 0
      try {
        const executeFetch = async () => {
          return await runWithIdentityGate(gate, effectiveMaxRpm, signal, async () => {
            signal?.throwIfAborted?.()
            const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs)
            const reqSignal = signal
              ? AbortSignal.any([signal, timeoutSignal])
              : timeoutSignal
            const reqStart = now()
            const response = useBoundTransport
              ? await boundFetch(safeUrl, {
                method,
                headers,
                body,
                redirect: 'error',
                signal: reqSignal,
              }, {
                ...endpointPolicy,
                endpoint: await resolveAllowedEndpoint(safeUrl, endpointPolicy, reqSignal),
              })
              : await fetchImpl(safeUrl, {
                method,
                headers,
                body,
                redirect: 'error',
                signal: reqSignal,
              })
            const ttfbMs = now() - reqStart
            const contentType = response.headers?.get?.('content-type') ?? ''
            const concurrencyHint = readPositiveHeaderNumber(response, 'maximum-concurrent-requests')

            if (!response.ok) {
              if (response.status >= 300 && response.status < 400) {
                const detail = `HTTP ${response.status} redirect blocked`
                diagnostics.record({
                  ts: now(),
                  engineId,
                  kind,
                  status: response.status,
                  code: 'CUSTOM_ENGINE_INVALID_REQUEST',
                  errorKind: 'protocol',
                  ttfbMs,
                  totalMs: now() - started,
                  snippet: detail,
                })
                throw Object.assign(new Error('CUSTOM_ENGINE_INVALID_REQUEST'), {
                  status: response.status,
                  detail,
                  errorKind: 'protocol',
                  noRetry: true,
                })
              }
              const rawText = await response.text().catch(() => '')
              const safeDetail = redactSecret(rawText, secrets).slice(0, 240)
              const defaultErr = mapStatusError(response.status, safeDetail, isLocal)
              const customErr = typeof onHttpError === 'function'
                ? await onHttpError({ status: response.status, headers: response.headers, rawText, defaultError: defaultErr })
                : null
              const err = customErr instanceof Error ? customErr : defaultErr
              if (!err.status) err.status = response.status
              if (err.detail === undefined) err.detail = safeDetail
              if (!err.concurrencyHint && concurrencyHint) err.concurrencyHint = concurrencyHint
              diagnostics.record({
                ts: now(),
                engineId,
                kind,
                status: response.status,
                code: err.message,
                errorKind: err.errorKind,
                scope: err.scope,
                ttfbMs,
                totalMs: now() - started,
                snippet: redactSecret(err.detail || safeDetail, secrets),
              })
              if (err.noRetry || NO_RETRY_STATUSES.has(response.status)) {
                err.noRetry = true
                throw err
              }
              if (response.status >= 500) breaker.recordTransientFailure(engineId)
              if (err.retryAfterMs === undefined) {
                err.retryAfterMs = response.status === 429 ? parseRetryAfterMs(response.headers?.get?.('retry-after')) : null
              }
              if (err.errorKind === 'rate_limit' || response.status === 429) {
                const isConcurr = /concurr/i.test(String(err.vendorCode ?? ''))
                const base = ratePolicy?.baseDelayMs ?? (retryDelays[attempt - 1] ?? 1200)
                const floor = isConcurr ? Math.max(4000, base) : base
                const jitter = Math.floor(Math.random() * 251)
                const computedWait = Math.max(err.retryAfterMs ?? 0, Math.min(30_000, floor * 2 ** (attempt - 1))) + jitter
                err._computedRateWaitMs = computedWait
                noteGateRateLimited(gate, {
                  limitedUntil: gateNow() + computedWait,
                  isConcurrency: isConcurr,
                  concurrencyHint: err.concurrencyHint || concurrencyHint || 0,
                })
              }
              throw err
            }

            if (expectBinary && isNonAudioContentType(contentType)) {
              const rawText = await response.text().catch(() => '')
              const parsed = readErrorDetail(rawText, response.status, secrets)
              const defaultErr = Object.assign(new Error('CUSTOM_ENGINE_INVALID_REQUEST'), {
                status: response.status,
                detail: parsed.message,
                errorKind: 'protocol',
                noRetry: true,
              })
              const customErr = typeof onHttpError === 'function'
                ? await onHttpError({ status: response.status, headers: response.headers, rawText, defaultError: defaultErr })
                : null
              const err = customErr instanceof Error ? customErr : defaultErr
              err.noRetry = true
              diagnostics.record({
                ts: now(),
                engineId,
                kind,
                status: response.status,
                code: err.message,
                errorKind: err.errorKind ?? 'protocol',
                scope: err.scope,
                ttfbMs,
                totalMs: now() - started,
                snippet: redactSecret(err.detail || parsed.message, secrets),
              })
              throw err
            }

            const buffer = await readBoundedBuffer(response, reqSignal)
            breaker.recordSuccess(engineId)
            noteGateSuccess(gate, concurrencyHint)
            diagnostics.record({
              ts: now(),
              engineId,
              kind,
              status: response.status,
              code: 'OK',
              ttfbMs,
              totalMs: now() - started,
              snippet: '',
            })
            if (expectBinary) {
              return { buffer, contentType, status: response.status, headers: response.headers, concurrencyHint }
            }
            return {
              buffer,
              text: buffer.toString('utf8'),
              contentType,
              status: response.status,
              headers: response.headers,
              concurrencyHint,
            }
          })
        }
        const result = isLocal ? await localPool(executeFetch, signal) : await executeFetch()
        return result
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError' || error === signal?.reason) throw error
        if (isRedirectBlockedError(error)) {
          const detail = redactSecret(error?.message ?? 'redirect blocked', secrets).slice(0, 240)
          diagnostics.record({
            ts: now(),
            engineId,
            kind,
            status: 0,
            code: 'CUSTOM_ENGINE_INVALID_REQUEST',
            errorKind: 'protocol',
            ttfbMs: 0,
            totalMs: now() - started,
            snippet: detail,
          })
          throw Object.assign(new Error('CUSTOM_ENGINE_INVALID_REQUEST'), { detail, cause: error, noRetry: true })
        }
        if (error?.noRetry || NO_RETRY_STATUSES.has(error?.status) || error?.message === 'CUSTOM_ENGINE_RESPONSE_TOO_LARGE') {
          throw error
        }
        const requestPurpose = purpose ?? (String(method).toUpperCase() === 'GET' ? 'read' : 'synthesis')
        if (error?.status) {
          lastError = error
          const unknownCharge = requestPurpose === 'synthesis' && error.status >= 500
          if (unknownCharge) {
            error.uncertain = true
            error.noRetry = true
            throw error
          }
          const baseDelay = ratePolicy?.baseDelayMs ?? retryDelays[attempt - 1] ?? 800
          waitMs = error._computedRateWaitMs ?? error.retryAfterMs ?? Math.min(30_000, baseDelay * 2 ** (attempt - 1))
        } else {
          const isTimeout = error?.name === 'TimeoutError'
          const code = error?.message === 'CUSTOM_ENGINE_INSECURE_URL'
            ? error.message
            : isTimeout
              ? 'CUSTOM_ENGINE_TIMEOUT'
              : isLocal
                ? 'LOCAL_TTS_UNAVAILABLE'
                : 'CUSTOM_ENGINE_UNAVAILABLE'
          const wrapped = error instanceof Error && error.message === code
            ? error
            : Object.assign(new Error(code), {
                detail: redactSecret(error?.message ?? code, secrets).slice(0, 240),
                cause: error,
                errorKind: 'network',
              })
          diagnostics.record({
            ts: now(),
            engineId,
            kind,
            status: 0,
            code,
            errorKind: 'network',
            ttfbMs: 0,
            totalMs: now() - started,
            snippet: redactSecret(error?.message ?? '', secrets),
          })
          breaker.recordTransientFailure(engineId)
          const netCode = error?.code ?? error?.cause?.code
          const isBeforeConnect = error?.beforeConnect === true
            || ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EACCES'].includes(netCode)
          if (requestPurpose === 'synthesis' || (isTimeout && !effectiveRetryOnTimeout)) {
            wrapped.noRetry = true
            wrapped.uncertain = requestPurpose === 'synthesis' && !isBeforeConnect
            throw wrapped
          }
          lastError = wrapped
          waitMs = retryDelays[attempt - 1] ?? 600
        }
      }
      if (attempt < effectiveMaxAttempts) {
        await sleep(waitMs, signal)
        continue
      }
      throw lastError
    }
    throw lastError
  }

  return {
    request,
    diagnostics,
    breaker,
    gateStateFor: identityKey => {
      const g = identityGates.get(identityKey)
      return g ? {
        identityKey: g.identityKey,
        kind: g.kind,
        active: g.active,
        cap: g.cap,
        maxAllowed: g.maxAllowed,
        recovering: g.recovering,
        successes: g.successes,
        until: g.until,
        growAfter: g.growAfter,
      } : null
    },
    listDiagnostics: () => diagnostics.list(),
  }
}
