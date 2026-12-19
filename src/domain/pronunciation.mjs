import { stripPauseMarkup } from './pause-markup.mjs'

const INLINE_PATTERN = /\[\[([^[\]]{1,256})\]\]/gu

export function stripDisplayMarkup(text) {
  return stripPauseMarkup(resolveInlinePronunciation(text).displayText)
}

function sortKey(rule) {
  const scopeRank = typeof rule?.scope === 'string' && rule.scope.startsWith('book:') ? 2 : 1
  const priority = Number.isInteger(rule?.priority) ? rule.priority : 0
  const hasContext = (rule?.precededBy ? 1 : 0) + (rule?.followedBy ? 1 : 0)
  const termLen = [...String(rule?.term ?? '')].length
  const id = String(rule?.id ?? '')
  return { scopeRank, priority, hasContext, termLen, id }
}

/**
 * Sort enabled pronunciation rules from highest precedence to lowest:
 * book scope > global scope, higher priority first, contextual before
 * unconditional, longer term first, then deterministic id order.
 */
export function sortLexiconRules(rules) {
  return [...(rules ?? [])]
    .filter(rule => rule && rule.enabled !== false && typeof rule.term === 'string' && rule.term.length > 0 && typeof rule.replacement === 'string')
    .sort((a, b) => {
      const ka = sortKey(a)
      const kb = sortKey(b)
      if (ka.scopeRank !== kb.scopeRank) return kb.scopeRank - ka.scopeRank
      if (ka.priority !== kb.priority) return kb.priority - ka.priority
      if (ka.hasContext !== kb.hasContext) return kb.hasContext - ka.hasContext
      if (ka.termLen !== kb.termLen) return kb.termLen - ka.termLen
      return ka.id < kb.id ? -1 : ka.id > kb.id ? 1 : 0
    })
}

function splitInlineSegments(text) {
  const source = String(text ?? '')
  if (!source.includes('[[')) {
    return {
      displayText: source,
      spokenText: source,
      inlineCount: 0,
      segments: source ? [{ display: source, spoken: source, locked: false }] : [],
    }
  }
  let displayText = ''
  let spokenText = ''
  let inlineCount = 0
  const segments = []
  let last = 0
  for (const match of source.matchAll(INLINE_PATTERN)) {
    const start = match.index
    const raw = match[1]
    const bar = raw.indexOf('|')
    const head = source.slice(last, start)
    if (head) {
      displayText += head
      spokenText += head
      segments.push({ display: head, spoken: head, locked: false })
    }
    let shown = raw
    let spoken = raw
    if (bar >= 0) {
      shown = raw.slice(0, bar)
      spoken = raw.slice(bar + 1) || shown
    }
    displayText += shown
    spokenText += spoken
    segments.push({ display: shown, spoken, locked: true })
    inlineCount += 1
    last = start + match[0].length
  }
  const tail = source.slice(last)
  if (tail) {
    displayText += tail
    spokenText += tail
    segments.push({ display: tail, spoken: tail, locked: false })
  }
  return { displayText, spokenText, inlineCount, segments }
}

/**
 * Resolve inline `[[display|spoken]]` or `[[spoken]]` pronunciation tags into
 * separate visual display text and clean spoken text without touching normal text.
 */
export function resolveInlinePronunciation(text) {
  const { displayText, spokenText, inlineCount } = splitInlineSegments(text)
  return { displayText, spokenText, inlineCount }
}

function splitCandidates(raw, norm) {
  if (!raw) return null
  const list = String(raw).split(/[,|]/u).map(item => norm(item.trim())).filter(Boolean)
  return list.length ? list : null
}

function matchesAt(haystack, lowerHaystack, index, prepared, contextFull, contextLower, contextOffset) {
  const target = prepared.caseSensitive ? haystack : lowerHaystack
  const needle = prepared.needle
  if (!target.startsWith(needle, index)) return false
  const ctxTarget = prepared.caseSensitive ? contextFull : contextLower
  const ctxAt = contextOffset + index
  if (prepared.precededList) {
    const ok = prepared.precededList.some(prefix => ctxAt >= prefix.length && ctxTarget.startsWith(prefix, ctxAt - prefix.length))
    if (!ok) return false
  }
  if (prepared.followedList) {
    const after = ctxAt + needle.length
    const ok = prepared.followedList.some(suffix => ctxTarget.startsWith(suffix, after))
    if (!ok) return false
  }
  return true
}

/**
 * Apply inline pronunciation tags followed by single-pass left-to-right
 * non-overlapping literal lexicon replacements (never using user RegExp).
 * Inline [[display|spoken]] segments stay locked against secondary lexicon edits.
 */
export function applyPronunciation(text, rules = []) {
  const raw = String(text ?? '')
  const inline = splitInlineSegments(raw)
  const ordered = sortLexiconRules(rules)
  if (!ordered.length) {
    return {
      displayText: inline.displayText,
      spokenText: inline.spokenText,
      applied: inline.inlineCount,
      hits: [],
    }
  }
  const prepared = ordered.map(rule => {
    const caseSensitive = Boolean(rule.caseSensitive)
    const norm = value => (caseSensitive ? value : value.toLowerCase())
    return {
      rule,
      caseSensitive,
      needle: norm(rule.term),
      precededList: splitCandidates(rule.precededBy, norm),
      followedList: splitCandidates(rule.followedBy, norm),
      replacement: rule.replacement,
    }
  })

  const contextFull = inline.displayText
  const contextLower = contextFull.toLowerCase()
  let out = ''
  let ruleHits = 0
  const hits = []
  let contextOffset = 0
  for (const seg of inline.segments) {
    if (seg.locked) {
      out += seg.spoken
      contextOffset += seg.display.length
      continue
    }
    const haystack = seg.spoken
    const lowerHaystack = haystack.toLowerCase()
    let cursor = 0
    while (cursor < haystack.length) {
      let matched = null
      for (const item of prepared) {
        if (matchesAt(haystack, lowerHaystack, cursor, item, contextFull, contextLower, contextOffset)) {
          matched = item
          break
        }
      }
      if (matched) {
        out += matched.replacement
        hits.push({
          id: matched.rule.id ?? null,
          term: matched.rule.term,
          replacement: matched.replacement,
          offset: contextOffset + cursor,
        })
        ruleHits += 1
        cursor += matched.needle.length
      } else {
        out += haystack[cursor]
        cursor += 1
      }
    }
    contextOffset += seg.display.length
  }
  return {
    displayText: inline.displayText,
    spokenText: out,
    applied: inline.inlineCount + ruleHits,
    hits,
  }
}
