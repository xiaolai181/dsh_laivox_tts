export const ANNOUNCEMENT_SCHEMA = 1
export const MAX_ANNOUNCEMENTS = 20
export const MAX_ANNOUNCEMENT_TEXT = 200
export const MAX_ANNOUNCEMENT_LABEL = 20
export const ANNOUNCEMENT_KINDS = Object.freeze(['maintenance', 'update', 'incident', 'info'])
export const ANNOUNCEMENT_AUDIENCES = Object.freeze(['online', 'offline', 'all'])

const OPTIONAL_LANGS = ['zh_hant', 'ja', 'es']
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/u
const VERSION = /^\d+(?:\.\d+){0,3}$/u
const ID = /^[a-z0-9-]{1,48}$/u
const LEVEL_RANK = { critical: 3, warning: 2, info: 1 }

const SKEW_IGNORE_MS = 2 * 60_000
const SKEW_MAX_MS = 24 * 3600_000

const isObj = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const charLen = value => [...value].length

function parseTime(value) {
  if (typeof value !== 'string' || !ISO_WITH_OFFSET.test(value)) return null
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? null : ms
}

function parseText(value, maxLen) {
  if (!isObj(value)) return null
  const ok = s => typeof s === 'string' && s.trim() !== '' && charLen(s) <= maxLen
  if (!ok(value.zh) || !ok(value.en)) return null
  const out = { zh: value.zh, en: value.en }
  for (const key of OPTIONAL_LANGS) {
    if (ok(value[key])) out[key] = value[key]
  }
  return out
}

function parseVersion(value) {
  if (value === undefined) return null
  return typeof value === 'string' && VERSION.test(value) ? value : undefined
}

export function compareVersion(a, b) {
  const pa = String(a ?? '').split('.').map(n => Number(n) || 0)
  const pb = String(b ?? '').split('.').map(n => Number(n) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff) return diff < 0 ? -1 : 1
  }
  return 0
}

// Parse one announcement entry; returns null when malformed so callers drop only bad items.
export function parseAnnouncement(raw, { isAllowedLink } = {}) {
  if (!isObj(raw)) return null
  if (typeof raw.id !== 'string' || !ID.test(raw.id)) return null
  if (typeof raw.rev !== 'number' || !Number.isInteger(raw.rev) || raw.rev < 1) return null
  if (!ANNOUNCEMENT_KINDS.includes(raw.kind)) return null
  const kind = raw.kind

  let audience = kind === 'maintenance' || kind === 'incident' ? 'online' : 'all'
  if (raw.audience !== undefined) {
    if (!ANNOUNCEMENT_AUDIENCES.includes(raw.audience)) return null
    audience = raw.audience
  }

  let window = null
  if (kind === 'maintenance') {
    if (!isObj(raw.window)) return null
    const start = parseTime(raw.window.start)
    const end = parseTime(raw.window.end)
    if (start === null || end === null || end <= start) return null
    window = { start, end }
  }

  let showFrom = null
  if (raw.show_from !== undefined) {
    showFrom = parseTime(raw.show_from)
    if (showFrom === null) return null
  }
  let showUntil = null
  if (raw.show_until !== undefined) {
    showUntil = parseTime(raw.show_until)
    if (showUntil === null) return null
  } else if (window) {
    showUntil = window.end
  }
  if (showUntil === null || (showFrom !== null && showUntil <= showFrom)) return null

  const minVersion = parseVersion(raw.min_version)
  const maxVersion = parseVersion(raw.max_version)
  if (minVersion === undefined || maxVersion === undefined) return null

  const text = parseText(raw.text, MAX_ANNOUNCEMENT_TEXT)
  if (!text) return null

  let link = null
  if (isObj(raw.link) && typeof raw.link.url === 'string' && typeof isAllowedLink === 'function' && isAllowedLink(raw.link.url)) {
    const label = parseText(raw.link.label, MAX_ANNOUNCEMENT_LABEL)
    if (label) link = { url: raw.link.url, label }
  }

  return {
    id: raw.id,
    rev: raw.rev,
    kind,
    audience,
    showFrom,
    showUntil,
    window,
    minVersion,
    maxVersion,
    text,
    link,
  }
}

export function parseAnnouncements(raw, opts = {}) {
  if (!isObj(raw) || raw.schema !== ANNOUNCEMENT_SCHEMA || !Array.isArray(raw.items)) return []
  const out = []
  const seen = new Set()
  for (const entry of raw.items.slice(0, MAX_ANNOUNCEMENTS)) {
    const parsed = parseAnnouncement(entry, opts)
    if (!parsed || seen.has(parsed.id)) continue
    seen.add(parsed.id)
    out.push(parsed)
  }
  return out
}

function phaseOf(item, now) {
  if (item.kind !== 'maintenance' || !item.window) return 'active'
  return now >= item.window.start ? 'ongoing' : 'upcoming'
}

function levelOf(item, phase) {
  if (phase === 'ongoing' || item.kind === 'incident') return 'critical'
  if (phase === 'upcoming') return 'warning'
  return 'info'
}

function inAudience(item, audienceMode) {
  return item.audience === 'all' || item.audience === audienceMode
}

function inVersion(item, version) {
  if (item.minVersion && compareVersion(version, item.minVersion) < 0) return false
  if (item.maxVersion && compareVersion(version, item.maxVersion) > 0) return false
  return true
}

function isLive(item, now) {
  if (item.showFrom !== null && now < item.showFrom) return false
  if (now >= item.showUntil) return false
  if (item.window && now >= item.window.end) return false
  return true
}

export function selectVisible(items, { now, audienceMode = 'online', version = '0.0.0', dismissed = {} } = {}) {
  const visible = []
  let nextBoundary = null
  const consider = timestamp => {
    if (timestamp != null && timestamp > now && (nextBoundary === null || timestamp < nextBoundary)) nextBoundary = timestamp
  }
  for (const item of items ?? []) {
    if (!item || !inAudience(item, audienceMode) || !inVersion(item, version)) continue
    consider(item.showFrom)
    consider(item.showUntil)
    consider(item.window?.start)
    consider(item.window?.end)
    if (!isLive(item, now)) continue
    const phase = phaseOf(item, now)
    const level = levelOf(item, phase)
    const dismissKey = `${item.rev}:${phase}`
    const isDismissed = level !== 'critical' && dismissed?.[item.id]?.key === dismissKey
    visible.push({ item, phase, level, dismissKey, dismissed: isDismissed })
  }
  visible.sort((a, b) => LEVEL_RANK[b.level] - LEVEL_RANK[a.level] || (b.item.showFrom ?? 0) - (a.item.showFrom ?? 0))
  return { visible, nextBoundary }
}

export function estimateSkew(dateHeader, sentAt, receivedAt) {
  if (!dateHeader) return 0
  const server = Date.parse(dateHeader)
  if (Number.isNaN(server)) return 0
  const skew = server - (sentAt + receivedAt) / 2
  if (Math.abs(skew) < SKEW_IGNORE_MS || Math.abs(skew) > SKEW_MAX_MS) return 0
  return Math.round(skew)
}
