export const MIN_PAUSE_MS = 50
export const MAX_PAUSE_MS = 5000
export const DEFAULT_PAUSE_MS = 400

// Matches [pause], [pause 600ms], [pause:600ms], [pause 1.2s], [pause:1.2s]
const PAUSE_TAG_RE = /\[pause(?:\s*[:\s]\s*(\d+(?:\.\d+)?)(ms|s))?\]/giu

function parsePauseMs(numRaw, unitRaw) {
  if (numRaw === undefined) return DEFAULT_PAUSE_MS
  const value = Number(numRaw)
  if (!Number.isFinite(value) || value <= 0) return null
  const ms = unitRaw.toLowerCase() === 's' ? Math.round(value * 1000) : Math.round(value)
  if (ms < MIN_PAUSE_MS || ms > MAX_PAUSE_MS) return null
  return ms
}

/**
 * Parse inline `[pause]`, `[pause:500ms]`, or `[pause 1.2s]` tags into alternating
 * text and silence segments. Tags outside 50..5000ms stay literal text.
 */
export function parsePauseMarkup(text) {
  const source = String(text ?? '')
  if (!source.toLowerCase().includes('[pause')) {
    return source ? [{ type: 'text', text: source }] : []
  }
  const nodes = []
  let last = 0
  let totalPauseMs = 0
  for (const match of source.matchAll(PAUSE_TAG_RE)) {
    const ms = parsePauseMs(match[1], match[2])
    if (ms === null) continue
    const head = source.slice(last, match.index)
    if (head) nodes.push({ type: 'text', text: head })
    nodes.push({ type: 'pause', ms })
    totalPauseMs += ms
    last = match.index + match[0].length
  }
  if (!totalPauseMs) return source ? [{ type: 'text', text: source }] : []
  const tail = source.slice(last)
  if (tail) nodes.push({ type: 'text', text: tail })
  return nodes
}

/**
 * Remove valid `[pause...]` markup tags while keeping spoken text intact.
 */
export function stripPauseMarkup(text) {
  const source = String(text ?? '')
  if (!source.toLowerCase().includes('[pause')) return source
  return source.replace(PAUSE_TAG_RE, (full, numRaw, unitRaw) => {
    return parsePauseMs(numRaw, unitRaw) === null ? full : ''
  })
}

export function hasPauseMarkup(text) {
  const source = String(text ?? '')
  if (!source.toLowerCase().includes('[pause')) return false
  for (const match of source.matchAll(PAUSE_TAG_RE)) {
    if (parsePauseMs(match[1], match[2]) !== null) return true
  }
  return false
}
