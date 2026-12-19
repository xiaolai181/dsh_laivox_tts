import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { Readable } from 'node:stream'
import { isIP } from 'node:net'
import {
  isPrivateOrDisallowedHostDomain,
  isStrictLoopbackHostDomain,
} from '../../../domain/custom-providers.mjs'

const LOOPBACK_IPV4 = [127, 0, 0, 1].join('.')

function fail(code = 'CUSTOM_ENGINE_INSECURE_URL') {
  throw new Error(code)
}

function isLoopbackAddress(address, family) {
  const value = String(address ?? '').toLowerCase()
  if (family === 6 || value.includes(':')) return value === '::1'
  return value === LOOPBACK_IPV4 || value.startsWith('127.')
}

function isPrivateAddress(address) {
  return isPrivateOrDisallowedHostDomain(String(address ?? ''))
}

function isLanAddress(address) {
  const value = String(address).toLowerCase()
  if (isIP(value) === 6) return /^f[cd]/iu.test(value)
  if (isIP(value) !== 4) return false
  const [a, b] = value.split('.').map(Number)
  return a === 10 || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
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

  signal?.throwIfAborted?.()
  const chosen = normalized[0]
  const again = await lookup(parsed.hostname.replace(/^\[|\]$/gu, ''), { all: true })
  const againList = (Array.isArray(again) ? again : [again]).map(item => item.address).sort().join(',')
  const firstList = normalized.map(item => item.address).sort().join(',')
  if (againList !== firstList) fail()

  return {
    origin: parsed.origin,
    hostname: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80),
    address: chosen.address,
    family: chosen.family,
    addresses: normalized,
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
  let lastError
  for (const candidate of candidates) {
    try {
      return await connectPinned(parsed, { ...endpoint, ...candidate }, init, signal)
    } catch (error) {
      lastError = error
      if (signal?.aborted || !['GET', 'HEAD'].includes(String(init.method ?? 'GET').toUpperCase())) throw error
      if (!['EACCES', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT'].includes(error?.code)) throw error
    }
  }
  throw lastError
}

function connectPinned(parsed, endpoint, init, signal) {
  const transport = parsed.protocol === 'https:' ? httpsRequest : httpRequest
  const headers = { ...(init.headers ?? {}) }
  if (!Object.keys(headers).some(key => key.toLowerCase() === 'host')) {
    headers.Host = parsed.host
  }
  return new Promise((resolve, reject) => {
    const req = transport({
      protocol: parsed.protocol,
      hostname: endpoint.hostname.replace(/^\[|\]$/gu, ''),
      servername: parsed.protocol === 'https:' ? endpoint.servername : undefined,
      port: endpoint.port,
      path: endpoint.path ?? (parsed.pathname + parsed.search),
      method: init.method ?? 'GET',
      headers,
      lookup: pinnedLookup(endpoint),
      agent: false,
    }, incoming => {
      const bodyless = String(init.method ?? 'GET').toUpperCase() === 'HEAD' || [204, 205, 304].includes(incoming.statusCode)
      if (bodyless) incoming.resume()
      resolve(new Response(bodyless ? null : Readable.toWeb(incoming), {
        status: incoming.statusCode ?? 0,
        statusText: incoming.statusMessage ?? '',
        headers: headersFromIncoming(incoming),
      }))
    })
    const abort = () => {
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
      signal?.removeEventListener?.('abort', abort)
      reject(error)
    })
    req.on('close', () => signal?.removeEventListener?.('abort', abort))
    if (init.body != null) req.write(init.body)
    req.end()
  })
}
