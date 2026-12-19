import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { estimateSkew, parseAnnouncements } from '../../../domain/announcements.mjs'
import { ANNOUNCEMENTS_URL, CLIENT_VERSION, isAllowedAnnouncementLink } from './client.mjs'

export const ANNOUNCEMENT_FETCH_INTERVAL_MS = 10 * 60_000
const FETCH_TIMEOUT_MS = 5000
const MAX_BYTES = 64 * 1024
const FAILURE_BACKOFF_MS = 60_000
const FORCE_THROTTLE_MS = 60_000
const DISMISSED_TTL_MS = 90 * 24 * 3600_000

const ID_RE = /^[a-z0-9-]{1,48}$/u
const DISMISS_KEY_RE = /^[1-9]\d*:(?:upcoming|ongoing|active)$/u

const isObj = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function isCacheEntry(value) {
  return isObj(value) && typeof value.fetchedAt === 'number' && typeof value.skewMs === 'number' && 'raw' in value
}

function cleanDismissed(raw, timestamp) {
  if (!isObj(raw)) return {}
  const next = {}
  for (const [id, entry] of Object.entries(raw)) {
    if (ID_RE.test(id) && isObj(entry) && typeof entry.key === 'string' && DISMISS_KEY_RE.test(entry.key)
        && typeof entry.at === 'number' && timestamp - entry.at < DISMISSED_TTL_MS) {
      next[id] = { key: entry.key, at: entry.at }
    }
  }
  return next
}

async function readJSON(filePath) {
  if (!filePath) return null
  try {
    const raw = await readFile(filePath, 'utf8')
    return JSON.parse(raw.replace(/^\uFEFF/u, ''))
  } catch {
    return null
  }
}

async function writeJSONAtomic(filePath, value) {
  if (!filePath) return
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    await mkdir(dirname(filePath), { recursive: true })
    await writeFile(tmpPath, JSON.stringify(value), 'utf8')
    await rename(tmpPath, filePath)
  } catch {
    await unlink(tmpPath).catch(() => {})
  }
}

async function readResponseJSON(response) {
  if (typeof response.arrayBuffer === 'function') {
    const buf = Buffer.from(await response.arrayBuffer())
    if (buf.byteLength > MAX_BYTES) throw new Error('payload too large')
    return JSON.parse(buf.toString('utf8').replace(/^\uFEFF/u, ''))
  }
  if (typeof response.text === 'function') {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) throw new Error('payload too large')
    return JSON.parse(text.replace(/^\uFEFF/u, ''))
  }
  return response.json()
}

export function createAnnouncementsService({
  root = '',
  keyStatus,
  library,
  version = CLIENT_VERSION,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  logger,
} = {}) {
  const cachePath = root ? join(root, 'announcements-cache.json') : ''
  const dismissedPath = root ? join(root, 'announcements-dismissed.json') : ''

  let cacheLoaded = false
  let cacheEntry = null
  let dismissedLoaded = false
  let dismissedState = {}
  let inFlight = null
  let lastFailureAt = 0
  let lastForceAt = 0
  let dismissQueue = Promise.resolve()

  async function ensureCache() {
    if (cacheLoaded) return cacheEntry
    const disk = await readJSON(cachePath)
    cacheLoaded = true
    cacheEntry = isCacheEntry(disk) ? disk : null
    return cacheEntry
  }

  async function ensureDismissed() {
    if (dismissedLoaded) return dismissedState
    const disk = await readJSON(dismissedPath)
    dismissedLoaded = true
    dismissedState = cleanDismissed(disk, now())
    return dismissedState
  }

  async function isEnabled() {
    try {
      const key = await keyStatus?.()
      if (key?.configured) return true
    } catch {}
    try {
      const settings = await library?.settings?.()
      if (settings?.values?.engine === 'laivox') return true
    } catch {}
    return false
  }

  async function fetchRemote() {
    if (inFlight) return inFlight
    const task = (async () => {
      if (typeof fetchImpl !== 'function') return cacheEntry
      const sentAt = now()
      const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS)
      try {
        const response = await fetchImpl(ANNOUNCEMENTS_URL, {
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          signal: timeoutSignal,
        })
        if (!response?.ok) throw new Error(`HTTP ${response?.status ?? 'ERR'}`)
        const raw = await readResponseJSON(response)
        const receivedAt = now()
        const dateHeader = typeof response.headers?.get === 'function' ? response.headers.get('date') : null
        const entry = {
          fetchedAt: receivedAt,
          raw,
          skewMs: estimateSkew(dateHeader, sentAt, receivedAt),
        }
        cacheLoaded = true
        cacheEntry = entry
        lastFailureAt = 0
        await writeJSONAtomic(cachePath, entry)
        return entry
      } catch (error) {
        lastFailureAt = now()
        logger?.warn?.('LaiVox announcements fetch failed: ' + (error?.message ?? error))
        return cacheEntry
      }
    })().finally(() => {
      if (inFlight === task) inFlight = null
    })
    inFlight = task
    return task
  }

  async function load({ force = false } = {}) {
    if (!await isEnabled()) {
      return { enabled: false, version, fetchedAt: null, skewMs: 0, items: [], dismissed: {} }
    }
    const cached = await ensureCache()
    const timestamp = now()
    let shouldFetch = false
    if (force) {
      if (lastForceAt === 0 || timestamp - lastForceAt >= FORCE_THROTTLE_MS) {
        lastForceAt = timestamp
        shouldFetch = true
      }
    } else {
      const fresh = Boolean(cached && cached.fetchedAt <= timestamp && timestamp - cached.fetchedAt < ANNOUNCEMENT_FETCH_INTERVAL_MS)
      const inBackoff = lastFailureAt > 0 && timestamp - lastFailureAt < FAILURE_BACKOFF_MS
      if (!fresh && !inBackoff) shouldFetch = true
    }

    const entry = shouldFetch ? await fetchRemote() : cached
    const latestDismissed = await ensureDismissed()
    const items = entry ? parseAnnouncements(entry.raw, { isAllowedLink: isAllowedAnnouncementLink }) : []
    return {
      enabled: true,
      version,
      fetchedAt: entry?.fetchedAt ?? null,
      skewMs: entry?.skewMs ?? 0,
      items,
      dismissed: { ...latestDismissed },
    }
  }

  async function dismiss(id, key) {
    if (typeof id !== 'string' || !ID_RE.test(id) || typeof key !== 'string' || !DISMISS_KEY_RE.test(key)) {
      throw new Error('INVALID_INPUT')
    }
    const run = dismissQueue.then(async () => {
      const timestamp = now()
      const current = await ensureDismissed()
      const next = cleanDismissed(current, timestamp)
      next[id] = { key, at: timestamp }
      dismissedLoaded = true
      dismissedState = next
      await writeJSONAtomic(dismissedPath, next)
      return { ok: true, dismissed: { ...next } }
    })
    dismissQueue = run.catch(() => {})
    return run
  }

  return { load, dismiss }
}
