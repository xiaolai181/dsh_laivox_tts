import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { Readable } from 'node:stream'
import { isIP } from 'node:net'
import {
  extractEmbeddedIpv4,
  isPrivateOrDisallowedHostDomain,
  isStrictLoopbackHostDomain,
} from '../../../domain/custom-providers.mjs'

const LOOPBACK_IPV4 = [127, 0, 0, 1].join('.')

function fail(code = 'CUSTOM_ENGINE_INSECURE_URL') {
  throw new Error(code)
}

function isLoopbackAddress(address, family) {
  const value = String(address ?? '').toLowerCase()
  const embedded = extractEmbeddedIpv4(value)
  if (embedded) return embedded === LOOPBACK_IPV4 || embedded.startsWith('127.')
  if (family === 6 || value.includes(':')) return value === '::1'
  return value === LOOPBACK_IPV4 || value.startsWith('127.')
}

function isPrivateAddress(address) {
  return isPrivateOrDisallowedHostDomain(String(address ?? ''))
}

function isLanAddress(address) {
  const value = String(address).toLowerCase()
  const embedded = extractEmbeddedIpv4(value)
  const ipv4 = embedded ?? (isIP(value) === 4 ? value : null)
  if (ipv4) {
    const [a, b] = ipv4.split('.').map(Number)
    return a === 10 || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
  }
  if (isIP(value) === 6) return /^f[cd]/iu.test(value)
  return false
}

function headersFromIncoming(incoming) {
  const headers = new Headers()
  for (const [key, value] of Object.entries(incoming.headers ?? {})) {
    if (Array.isArray(value)) value.forEach(item => headers.append(key, item))
    else if (value != null) headers.set(key, String(value))
  }
  return headers
}

function pinnedLookup(endpoint) {
  return (_hostname, options, callback) => {
    if (typeof options === 'function') {
      callback = options
      options = {}
    }
    if (options?.all) callback(null, [{ address: endpoint.address, family: endpoint.family }])
    else callback(null, endpoint.address, endpoint.family)
  }
}

function validateResolvedRecords(records, { isLocal, allowPrivate }) {
  const list = Array.isArray(records) ? records : [records]
  if (!list.length) fail()
  const normalized = list.map(item => ({
    address: item.address,
    family: item.family === 6 || String(item.address).includes(':') ? 6 : 4,
  }))
  if (normalized.some(item => !isIP(item.address))) fail()
  const loopbacks = normalized.filter(item => isLoopbackAddress(item.address, item.family))
  const privates = normalized.filter(item => !isLoopbackAddress(item.address, item.family) && isPrivateAddress(item.address))
  const publics = normalized.filter(item => !isLoopbackAddress(item.address, item.family) && !isPrivateAddress(item.address))
  if (privates.some(item => !isLanAddress(item.address))) fail()
  if (loopbacks.length && (privates.length || publics.length)) fail()
  if (privates.length && publics.length) fail()
  if (!isLocal && publics.length !== normalized.length && !allowPrivate) fail()
  if (isLocal && !loopbacks.length && !(allowPrivate && privates.length === normalized.length)) fail()
  if (privates.length && !allowPrivate && !isLocal) fail()
  return normalized
}

export async function resolveAllowedEndpoint(url, policy = {}, signal) {
  signal?.throwIfAborted?.()
  const raw = String(url ?? '').trim()
  let parsed
  try { parsed = new URL(raw) } catch { throw new Error('INVALID_INPUT') }
  if (parsed.username || parsed.password) throw new Error('INVALID_INPUT')
  const isLocal = policy.isLocal === true
  const allowInsecureHttp = policy.allowInsecureHttp === true
  const allowPrivate = policy.allowPrivate === true
  if (parsed.protocol === 'https:') {
    if (!isLocal && !isStrictLoopbackHostDomain(parsed.hostname, raw) && isPrivateOrDisallowedHostDomain(parsed.hostname) && !allowPrivate) {
      fail()
    }
  } else if (parsed.protocol === 'http:') {
    const loopback = isStrictLoopbackHostDomain(parsed.hostname, raw)
      || parsed.hostname === '::1' || parsed.hostname === '[::1]' || parsed.hostname.endsWith('.localhost')
    if (!(loopback || (isLocal && allowInsecureHttp))) fail()
  } else {
    throw new Error('INVALID_INPUT')
  }

  const lookup = typeof policy.lookup === 'function' ? policy.lookup : dnsLookup
  let records
  try {
    records = await lookup(parsed.hostname.replace(/^\[|\]$/gu, ''), { all: true })
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    fail()
  }
  const normalized = validateResolvedRecords(records, { isLocal, allowPrivate })
  signal?.throwIfAborted?.()
  let again
  try {
    again = await lookup(parsed.hostname.replace(/^\[|\]$/gu, ''), { all: true })
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    fail()
  }
  const normalizedAgain = validateResolvedRecords(again, { isLocal, allowPrivate })
  const merged = []
  const seen = new Set()
  for (const item of [...normalizedAgain, ...normalized]) {
    if (seen.has(item.address)) continue
    seen.add(item.address)
    merged.push(item)
  }
  const chosen = merged[0]

  return {
    origin: parsed.origin,
    hostname: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80),
    address: chosen.address,
    family: chosen.family,
    addresses: merged,
    servername: parsed.hostname,
    href: parsed.toString(),
    protocol: parsed.protocol,
    path: parsed.pathname + parsed.search,
  }
}

export async function boundFetch(url, init = {}, policy = {}) {
  const signal = init.signal
  signal?.throwIfAborted?.()
  const endpoint = policy.endpoint ?? await resolveAllowedEndpoint(url, policy, signal)
  const parsed = new URL(endpoint.href ?? url)
  const candidates = Array.isArray(endpoint.addresses) && endpoint.addresses.length
    ? endpoint.addresses
    : [{ address: endpoint.address, family: endpoint.family }]
  const isSafeMethod = ['GET', 'HEAD'].includes(String(init.method ?? 'GET').toUpperCase())
  const bodyReplayable = init.body == null
    || typeof init.body === 'string'
    || Buffer.isBuffer(init.body)
    || ArrayBuffer.isView(init.body)
  let lastError
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]
    const connectTimeoutMs = candidates.length > 1 && i < candidates.length - 1 ? 4000 : 0
    try {
      return await connectPinned(parsed, { ...endpoint, ...candidate }, init, signal, connectTimeoutMs)
    } catch (error) {
      lastError = error
      if (signal?.aborted) throw error
      const canFallback = isSafeMethod || (error?.beforeConnect === true && bodyReplayable)
      if (!canFallback) throw error
      if (!['EACCES', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT'].includes(error?.code)) throw error
    }
  }
  throw lastError
}

function connectPinned(parsed, endpoint, init, signal, connectTimeoutMs = 0) {
  const transport = parsed.protocol === 'https:' ? httpsRequest : httpRequest
  const headers = { ...(init.headers ?? {}) }
  if (!Object.keys(headers).some(key => key.toLowerCase() === 'host')) {
    headers.Host = parsed.host
  }
  const isHttps = parsed.protocol === 'https:'
  return new Promise((resolve, reject) => {
    let connected = false
    let connectTimer = null
    const clearConnectTimer = () => {
      if (connectTimer) {
        clearTimeout(connectTimer)
        connectTimer = null
      }
    }
    const req = transport({
      protocol: parsed.protocol,
      hostname: endpoint.hostname.replace(/^\[|\]$/gu, ''),
      servername: isHttps ? endpoint.servername : undefined,
      port: endpoint.port,
      path: endpoint.path ?? (parsed.pathname + parsed.search),
      method: init.method ?? 'GET',
      headers,
      lookup: pinnedLookup(endpoint),
      agent: false,
    }, incoming => {
      connected = true
      clearConnectTimer()
      const status = incoming.statusCode
      if (init.redirect === 'error' && Number.isInteger(status) && status >= 300 && status < 400) {
        incoming.resume()
        signal?.removeEventListener?.('abort', abort)
        reject(Object.assign(new Error('redirect blocked'), { code: 'ERR_REDIRECT_BLOCKED' }))
        return
      }
      if (!Number.isInteger(status) || status < 200 || status > 599) {
        incoming.resume()
        signal?.removeEventListener?.('abort', abort)
        reject(Object.assign(new Error('Invalid HTTP status code'), { code: 'ERR_INVALID_HTTP_RESPONSE' }))
        return
      }
      const bodyless = String(init.method ?? 'GET').toUpperCase() === 'HEAD' || [204, 205, 304].includes(status)
      if (bodyless) incoming.resume()
      resolve(new Response(bodyless ? null : Readable.toWeb(incoming), {
        status,
        statusText: incoming.statusMessage ?? '',
        headers: headersFromIncoming(incoming),
      }))
    })
    req.on('socket', socket => {
      if (isHttps) {
        if (socket.authorized !== undefined && !socket.connecting) {
          connected = true
          clearConnectTimer()
        } else {
          socket.once('secureConnect', () => {
            connected = true
            clearConnectTimer()
          })
        }
      } else if (socket.connecting === false) {
        connected = true
        clearConnectTimer()
      } else {
        socket.once('connect', () => {
          connected = true
          clearConnectTimer()
        })
      }
    })
    if (connectTimeoutMs > 0) {
      connectTimer = setTimeout(() => {
        if (connected) return
        const err = Object.assign(new Error('Connect timeout'), { code: 'ETIMEDOUT', beforeConnect: true })
        req.destroy(err)
      }, connectTimeoutMs)
      connectTimer.unref?.()
    }
    const abort = () => {
      clearConnectTimer()
      req.destroy(signal?.reason ?? new Error('AbortError'))
    }
    if (signal) {
      if (signal.aborted) {
        abort()
        reject(signal.reason ?? new Error('AbortError'))
        return
      }
      signal.addEventListener('abort', abort, { once: true })
    }
    req.on('error', error => {
      clearConnectTimer()
      signal?.removeEventListener?.('abort', abort)
      if (!connected && error && typeof error === 'object') {
        error.beforeConnect = true
      }
      reject(error)
    })
    req.on('close', () => {
      clearConnectTimer()
      signal?.removeEventListener?.('abort', abort)
    })
    if (init.body != null) req.write(init.body)
    req.end()
  })
}
