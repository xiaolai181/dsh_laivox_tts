import { hasSpeakable, isSeparator, sourceLines } from './segment.mjs'
import { stripSpeakerPrefix } from './spoken-text.mjs'

export const EXTRACT_SCRIPT = true
export const SCRIPT_VERSION = 3

const openers = { '「': '」', '『': '』', '“': '”', '"': '"' }
const bareName = /^[^\s，。！？；：、]{1,12}$/u
const bareSpeakerTag = /^[^\s，。！？；：、]{1,12}[：:]$/u
const spokenAttribution = /[说問问答道喊叫答叹嘆]/u

// A chat label such as "林夏：" is not spoken. "他说：" still is: it names how the line was said.
export function isBareSpeakerTag(text) {
  const trimmed = String(text ?? '').trim()
  return bareSpeakerTag.test(trimmed) && !spokenAttribution.test(trimmed)
}

function foldIndex(text) {
  const chars = []
  const map = []
  let utf16 = 0
  const source = String(text ?? '')
  for (const ch of source) {
    const width = ch.length
    for (const piece of ch.normalize('NFKC')) {
      if (/\s/u.test(piece)) continue
      const normalized = piece === '…' ? '.' : (piece === '—' || piece === '―' || piece === '–' ? '-' : (piece === '“' || piece === '”' ? '"' : piece))
      // Collapse consecutive ellipsis dots and em/en dashes so "……" matches "..."
      // and "——" matches "--" while extending the last span's UTF-16 end.
      const prev = chars.at(-1)
      if ((normalized === '.' && prev === '.') || (normalized === '-' && prev === '-')) {
        map[map.length - 1].end = utf16 + width
        continue
      }
      chars.push(normalized)
      for (let u = 0; u < normalized.length; u += 1) map.push({ start: utf16, end: utf16 + width })
    }
    utf16 += width
  }
  return { folded: chars.join(''), map }
}

function fold(text) {
  return foldIndex(text).folded
}

function overlaps(start, end, occupied) {
  return (occupied ?? []).some(range => start < range.end && end > range.start)
}

function codePointBefore(text, index) {
  if (index <= 0) return null
  const prev = [...text.slice(0, index)].at(-1)
  return { char: prev, start: index - prev.length }
}

function absorbPrefix(text, start, end, roleName) {
  const name = String(roleName ?? '').normalize('NFKC').trim()
  if (!bareName.test(name)) return { start, end }
  let cursor = start
  let guard = 0
  while (cursor > 0 && guard < 8) {
    const prev = codePointBefore(text, cursor)
    if (!prev || !/\s/u.test(prev.char)) break
    cursor = prev.start
    guard += 1
  }
  const quote = codePointBefore(text, cursor)
  let opener = null
  if (quote && openers[quote.char]) {
    opener = quote.char
    cursor = quote.start
    guard = 0
    while (cursor > 0 && guard < 8) {
      const space = codePointBefore(text, cursor)
      if (!space || !/\s/u.test(space.char)) break
      cursor = space.start
      guard += 1
    }
  }
  const colon = codePointBefore(text, cursor)
  if (!colon || (colon.char.normalize('NFKC') !== '：' && colon.char.normalize('NFKC') !== ':')) return { start, end }
  cursor = colon.start
  const nameChars = [...name]
  const before = [...text.slice(0, cursor)]
  if (before.length < nameChars.length) return { start, end }
  const tail = before.slice(-nameChars.length).map(ch => ch.normalize('NFKC')).join('')
  if (tail !== nameChars.join('')) return { start, end }
  const nameStart = before.slice(0, -nameChars.length).join('').length
  if (nameStart > 0 && !/\s/u.test(codePointBefore(text, nameStart)?.char ?? '')) return { start, end }
  let nextEnd = end
  if (opener) {
    const closer = openers[opener]
    const after = [...text.slice(end)][0]
    if (after === closer) nextEnd = end + after.length
  }
  return { start: nameStart, end: nextEnd }
}

function spokenOf(source, roleName) {
  const stripped = stripSpeakerPrefix(source, roleName)
  let text = stripped.stripped ? stripped.text : source
  const chars = [...text]
  const closer = chars.length >= 2 ? openers[chars[0]] : null
  if (closer && chars.at(-1) === closer) text = chars.slice(1, -1).join('')
  return text
}

function hasQuoteBoundary(body, start, end) {
  const before = start > 0 ? body[start - 1] : ''
  const after = end < body.length ? body[end] : ''
  return Boolean(openers[before] && after === openers[before])
}

function isFullUtteranceBoundary(body, start, end) {
  if (hasQuoteBoundary(body, start, end)) return true
  if (start === 0) return true
  const prev = body[start - 1]
  return prev === '\n' || /[。！？!?：:；;]/u.test(prev)
}

function alignLineWithNorm(windowText, windowStart, claimedAnchor, claimedContent, roleName, occupied = [], cursor = 0) {
  const body = String(windowText ?? '')
  const wanted = fold(claimedContent)
  if (!wanted) return null
  const { folded, map } = foldIndex(body)
  const anchor = fold(claimedAnchor).slice(0, 8)
  const hits = []
  let from = 0
  while (from <= folded.length - wanted.length) {
    const at = folded.indexOf(wanted, from)
    if (at < 0) break
    const rawStart = map[at].start
    const rawEnd = map[at + wanted.length - 1].end
    const expanded = absorbPrefix(body, rawStart, rawEnd, roleName)
    let start = expanded.start
    let end = expanded.end
    // Absorb tight outer quotes when the model stripped them from a quoted short line.
    if (start === rawStart && end === rawEnd && hasQuoteBoundary(body, rawStart, rawEnd)) {
      start -= 1
      end += 1
    }
    const source = body.slice(start, end)
    const content = spokenOf(source, roleName)
    const absStart = windowStart + start
    const absEnd = windowStart + end
    const same = wanted === fold(content) || wanted === fold(source)
    if (same && absEnd > absStart && !overlaps(absStart, absEnd, occupied)) {
      hits.push({
        start: absStart,
        end: absEnd,
        source,
        content,
        quoted: hasQuoteBoundary(body, rawStart, rawEnd),
        bounded: isFullUtteranceBoundary(body, start, end),
      })
    }
    from = at + 1
  }
  const pick = list => {
    const quotedPool = list.filter(hit => hit.quoted)
    const scope = quotedPool.length ? quotedPool : list
    const anchored = anchor ? scope.filter(hit => fold(hit.source).startsWith(anchor) || fold(hit.content).startsWith(anchor)) : []
    const pool = anchored.length ? anchored : scope
    const boundedPool = pool.filter(hit => hit.bounded)
    if (boundedPool.length) return boundedPool[0]
    return pool[0]
  }
  const forward = hits.filter(hit => hit.start >= cursor)
  if (forward.length) {
    const chosen = pick(forward)
    return { start: chosen.start, end: chosen.end, source: chosen.source, content: chosen.content, cursor: chosen.end }
  }
  // Bounded local backfill for inverted attribution ("台词。"他说。): search
  // uncovered hits before cursor without rewinding cursor.
  const backfill = hits.filter(hit => hit.start < cursor && cursor - hit.start <= 240)
  if (backfill.length) {
    const chosen = pick(backfill)
    return { start: chosen.start, end: chosen.end, source: chosen.source, content: chosen.content, cursor }
  }
  return null
}

// Locate one claimed sentence inside a contiguous source window.
// `cursor` is an original offset; repeated short lines are taken in order.
export function alignLine(windowText, windowStart, claimedAnchor, claimedContent, roleName, occupied = [], cursor = 0) {
  return alignLineWithNorm(windowText, windowStart, claimedAnchor, claimedContent, roleName, occupied, cursor)
}

function cutUnits(text, marks) {
  const units = []
  let current = ''
  for (const ch of String(text ?? '')) {
    current += ch
    if (marks.test(ch)) {
      units.push(current)
      current = ''
    }
  }
  if (current) units.push(current)
  return units
}

function splitHard(text, limit) {
  const chars = [...text]
  const parts = []
  for (let index = 0; index < chars.length; index += limit) parts.push(chars.slice(index, index + limit).join(''))
  return parts
}

function splitSoft(text, limit) {
  const units = cutUnits(text, /[，、；]/u)
  const parts = []
  let current = ''
  for (const unit of units) {
    if ([...unit].length > limit) {
      if (current) parts.push(current)
      current = ''
      parts.push(...splitHard(unit, limit))
      continue
    }
    if (current && [...current + unit].length > limit) {
      parts.push(current)
      current = unit
    } else current += unit
  }
  if (current) parts.push(current)
  return parts
}

// Pack a passage into contiguous slices no longer than `limit` code points.
export function splitOversized(text, limit) {
  const size = Number(limit)
  if (!Number.isSafeInteger(size) || size < 1) throw new Error('INVALID_INPUT')
  const body = String(text ?? '')
  if ([...body].length <= size) return body ? [body] : []
  const sentences = cutUnits(body, /[。！？!?\n]/u)
  const chunks = []
  let current = ''
  for (const sentence of sentences) {
    if ([...sentence].length > size) {
      if (current) chunks.push(current)
      current = ''
      chunks.push(...splitSoft(sentence, size))
      continue
    }
    if (current && [...current + sentence].length > size) {
      chunks.push(current)
      current = sentence
    } else current += sentence
  }
  if (current) chunks.push(current)
  return chunks
}

function removedRanges(text, removed) {
  const hidden = new Set(removed ?? [])
  return sourceLines(text).filter(line => hidden.has(line.id)).map(line => ({ start: line.start, end: line.start + line.text.length }))
}

function inside(index, ranges) {
  return ranges.some(range => index >= range.start && index < range.end)
}

// Speakable holes in the original chapter. Deleted lines and separators are not holes.
export function partsFromLines(lines, text) {
  const rows = typeof text === 'string' ? sourceLines(text) : []
  const lineOf = line => Number.isSafeInteger(line.line) ? line.line
    : rows.find(row => line.start >= row.start && line.start <= row.start + row.text.length)?.id ?? 0
  return [...(lines ?? [])].sort((a, b) => a.start - b.start || a.id - b.id).map(line => ({
    id: line.id, start: line.start, end: line.end, line: lineOf(line), text: line.content, content: line.content, source: line.source,
    roleId: line.roleId ?? 'narrator', emotion: line.emotion ?? 'neutral', intensity: line.intensity ?? 0,
    ...(line.instruct ? { instruct: line.instruct } : {}),
    ...(line.edited ? { edited: true } : {}),
    ...(line.edited && line.autoGenerated ? { autoGenerated: true } : {}),
    ...(line.synthetic ? { synthetic: true } : {}),
    ...(line.manualLocked ? { manualLocked: true } : {}),
  }))
}

// A stale script draft must not overwrite a newly published script. Lift it onto
// the current chapter: keep removed lines from the published result, and copy
// back only hand-edited rows whose source still matches a published line.
export function rebaseScriptDraft(draft, chapter) {
  const published = chapter?.editorial ?? {}
  const base = {
    rev: chapter?.rev,
    rolesRev: chapter?.rolesRev,
    editorialResultJob: chapter?.editorialResultJob ?? null,
  }
  const removed = Array.isArray(published.removed) ? [...published.removed] : []
  const textLen = String(chapter?.text ?? '').length
  const omittedRanges = (Array.isArray(draft?.omittedRanges) ? draft.omittedRanges : (published.omittedRanges ?? []))
    .filter(range => Number.isSafeInteger(range?.start) && Number.isSafeInteger(range?.end) && range.start >= 0 && range.end > range.start && range.end <= textLen)
  if (published.version === 3 && Array.isArray(published.lines)) {
    const hidden = removedRanges(chapter?.text ?? '', removed)
    const hitsRemoved = line => hidden.some(range => line.start < range.end && line.end > range.start)
    const edits = (draft?.lines ?? []).filter(line => line?.edited && !line?.autoGenerated && !line?.synthetic && typeof line.source === 'string' && !hitsRemoved(line))
    const syntheticLines = (draft?.lines ?? []).filter(line => line?.synthetic && !hitsRemoved(line) && Number.isSafeInteger(line.start) && line.start <= textLen)
    const used = new Set()
    const publishedLines = published.lines.filter(line => !hitsRemoved(line))
    const sourceCount = new Map()
    for (const line of publishedLines) sourceCount.set(line.source, (sourceCount.get(line.source) ?? 0) + 1)
    const sameIdentity = (item, line) => Number.isSafeInteger(item?.id) && item.id === line.id
      && Number.isSafeInteger(item?.start) && item.start === line.start
      && Number.isSafeInteger(item?.end) && item.end === line.end
      && item.source === line.source
    const lines = publishedLines.map(line => {
      let index = edits.findIndex((item, offset) => !used.has(offset) && sameIdentity(item, line))
      if (index < 0 && sourceCount.get(line.source) === 1) {
        const matches = edits.map((item, offset) => ({ item, offset })).filter(({ item, offset }) => !used.has(offset) && item.source === line.source)
        if (matches.length === 1) index = matches[0].offset
      }
      if (index < 0) return line
      used.add(index)
      const edit = edits[index]
      const next = {
        ...line,
        content: edit.content,
        roleId: edit.roleId,
        emotion: edit.emotion,
        intensity: edit.intensity,
        edited: true,
      }
      delete next.autoGenerated
      if (edit.instruct) next.instruct = edit.instruct
      else delete next.instruct
      if (edit.manualLocked) next.manualLocked = true
      else delete next.manualLocked
      return next
    })
    for (const extra of syntheticLines) lines.push({ ...extra })
    const unmatched = edits.filter((_, offset) => !used.has(offset))
    return {
      version: 3, lines, removed,
      ...(unmatched.length ? { unmatchedEdits: unmatched.map(item => ({ ...item })) } : {}),
      ...(published.provider ? { provider: published.provider } : draft?.provider ? { provider: draft.provider } : {}),
      ...(omittedRanges.length ? { omittedRanges } : {}),
      ...(published.annotations ? { annotations: published.annotations } : {}),
      base,
    }
  }
  return {
    ...draft, removed,
    ...(published.provider ? { provider: published.provider } : draft?.provider ? { provider: draft.provider } : {}),
    ...(omittedRanges.length ? { omittedRanges } : {}), base,
  }
}

export function uncoveredSpeakable(text, lines, removed = [], omitted = []) {
  const body = String(text ?? '')
  const hidden = [
    ...removedRanges(body, removed),
    ...(omitted ?? []).filter(r => Number.isSafeInteger(r?.start) && Number.isSafeInteger(r?.end) && r.end > r.start),
  ]
  const covered = (lines ?? []).filter(line => Number.isSafeInteger(line?.start) && Number.isSafeInteger(line?.end))
  const gaps = []
  for (const line of sourceLines(body)) {
    if ((removed ?? []).includes(line.id) || isSeparator(line.text)) continue
    let hole = null
    let index = line.start
    for (const ch of line.text) {
      const next = index + ch.length
      const coveredHere = covered.some(item => index < item.end && next > item.start) || inside(index, hidden)
      if (coveredHere) {
        if (hole) gaps.push(hole)
        hole = null
      } else {
        hole ??= { start: index, end: index }
        hole.end = next
      }
      index = next
    }
    if (hole) gaps.push(hole)
  }
  return gaps.filter(gap => {
    const slice = body.slice(gap.start, gap.end)
    return hasSpeakable(slice) && !isBareSpeakerTag(slice)
  }).map(gap => ({
    start: gap.start,
    end: gap.end,
    preview: [...body.slice(gap.start, gap.end)].slice(0, 20).join(''),
  }))
}

export function lineFingerprint(text) {
  const normalized = String(text ?? '')
    .normalize('NFKC')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase()
  if (!normalized) return ''
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= c ^ (i & 0xff)
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}-${normalized.length}`
}

function normMatchText(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase()
}

function overlapLen(aStart, aEnd, bStart, bEnd) {
  if (!Number.isFinite(aStart) || !Number.isFinite(aEnd) || !Number.isFinite(bStart) || !Number.isFinite(bEnd)) return 0
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart))
}

function lineDisplayText(line) {
  return String(line?.content ?? line?.text ?? line?.source ?? '')
}

export function resolveScriptAnchor(anchor, lines) {
  const list = Array.isArray(lines) ? lines : []
  if (!anchor || !list.length) return { match: null, exact: false, ambiguous: false, candidates: [] }
  const anchorText = String(anchor.text ?? '')
  const anchorNorm = normMatchText(anchorText)
  const anchorFp = typeof anchor.fingerprint === 'string' && anchor.fingerprint
    ? anchor.fingerprint
    : (anchorText ? lineFingerprint(anchorText) : '')

  if (anchor.lineId !== undefined && anchor.lineId !== null) {
    const byId = list.find(line => String(line?.id) === String(anchor.lineId))
    if (byId) {
      const candidateText = lineDisplayText(byId)
      const candidateFp = lineFingerprint(candidateText)
      const candidateNorm = normMatchText(candidateText)
      const fpCompatible = !anchorFp || candidateFp === anchorFp || (anchorNorm && candidateNorm === anchorNorm)
      if (fpCompatible) {
        return { match: byId, exact: true, ambiguous: false, candidates: [byId] }
      }
    }
  }

  if (Number.isFinite(anchor.start) && Number.isFinite(anchor.end) && anchor.end > anchor.start) {
    let bestOverlap = 0
    const scored = []
    for (const line of list) {
      const ov = overlapLen(anchor.start, anchor.end, line?.start, line?.end)
      if (ov > 0) {
        scored.push({ line, ov })
        if (ov > bestOverlap) bestOverlap = ov
      }
    }
    if (bestOverlap > 0) {
      const top = scored.filter(item => item.ov === bestOverlap).map(item => item.line)
      if (top.length === 1) {
        const only = top[0]
        const textMatches = !anchorNorm || normMatchText(lineDisplayText(only)) === anchorNorm
        return { match: only, exact: textMatches, ambiguous: false, candidates: top }
      }
      if (anchorNorm) {
        const refined = top.filter(line => normMatchText(lineDisplayText(line)) === anchorNorm)
        if (refined.length === 1) {
          return { match: refined[0], exact: true, ambiguous: false, candidates: refined }
        }
        if (refined.length > 1) {
          return { match: refined[0], exact: false, ambiguous: true, candidates: refined }
        }
      }
      return { match: top[0], exact: false, ambiguous: true, candidates: top }
    }
  }

  if (anchorNorm) {
    const textHits = list.filter(line => normMatchText(lineDisplayText(line)) === anchorNorm)
    if (textHits.length === 1) {
      return { match: textHits[0], exact: true, ambiguous: false, candidates: textHits }
    }
    if (textHits.length > 1) {
      return { match: textHits[0], exact: false, ambiguous: true, candidates: textHits }
    }
  }

  return { match: null, exact: false, ambiguous: false, candidates: [] }
}

function isLineLocked(line) {
  return Boolean(line && line.manualLocked === true)
}

function cloneLockedLine(line) {
  return {
    ...line,
    manualLocked: true,
  }
}

export function enforceLockedLines(prevLines, nextLines, chapterText = '') {
  const locked = (Array.isArray(prevLines) ? prevLines : [])
    .filter(line => isLineLocked(line) && Number.isSafeInteger(line.start) && Number.isSafeInteger(line.end) && line.end > line.start)
    .map(cloneLockedLine)
    .sort((a, b) => a.start - b.start || a.end - b.end)
  const incoming = (Array.isArray(nextLines) ? nextLines : []).map(line => ({ ...line }))
  if (!locked.length) {
    return { lines: incoming.sort((a, b) => (a.start ?? 0) - (b.start ?? 0) || (a.id ?? 0) - (b.id ?? 0)), preservedCount: 0, conflicts: [] }
  }

  const body = String(chapterText ?? '')
  const usedIds = new Set(locked.map(line => line.id))
  let nextId = incoming.reduce((max, line) => (Number.isSafeInteger(line?.id) && line.id > max ? line.id : max), 0)
  for (const line of locked) {
    if (Number.isSafeInteger(line.id) && line.id > nextId) nextId = line.id
  }
  const allocId = candidate => {
    if (Number.isSafeInteger(candidate) && !usedIds.has(candidate)) {
      usedIds.add(candidate)
      return candidate
    }
    nextId += 1
    usedIds.add(nextId)
    return nextId
  }

  const conflicts = []
  const keptNext = []

  for (const item of incoming) {
    if (!Number.isSafeInteger(item?.start) || !Number.isSafeInteger(item?.end) || item.end <= item.start) {
      keptNext.push(item)
      continue
    }
    let spans = [{ start: item.start, end: item.end }]
    let touched = false
    for (const lock of locked) {
      const nextSpans = []
      for (const span of spans) {
        if (span.end <= lock.start || span.start >= lock.end) {
          nextSpans.push(span)
          continue
        }
        touched = true
        if (span.start < lock.start) nextSpans.push({ start: span.start, end: lock.start })
        if (span.end > lock.end) nextSpans.push({ start: lock.end, end: span.end })
      }
      spans = nextSpans
    }
    if (!touched) {
      keptNext.push({ ...item, id: allocId(item.id), manualLocked: false })
      continue
    }
    for (const span of spans) {
      const slice = body ? body.slice(span.start, span.end) : ''
      if (body && !hasSpeakable(slice)) continue
      keptNext.push({
        ...item,
        id: allocId(null),
        start: span.start,
        end: span.end,
        ...(body ? { source: slice, content: slice.trim() || slice } : {}),
        manualLocked: false,
      })
    }
  }

  // Deduplicate exact overlapping locks if legacy data had duplicates
  const finalLocked = []
  for (const lock of locked) {
    const clash = finalLocked.find(prev => overlapLen(prev.start, prev.end, lock.start, lock.end) > 0)
    if (clash) {
      conflicts.push({
        type: 'locked-overlap',
        start: lock.start,
        end: lock.end,
        lineId: lock.id,
        preview: lineDisplayText(lock).slice(0, 20),
      })
      continue
    }
    finalLocked.push(lock)
  }

  const merged = [...keptNext, ...finalLocked].sort((a, b) => (a.start ?? 0) - (b.start ?? 0) || (a.id ?? 0) - (b.id ?? 0))
  return {
    lines: merged,
    preservedCount: finalLocked.length,
    conflicts,
  }
}

export function validateScriptLineRanges(lines, chapterText, lockedSnapshot = [], removed = [], omitted = []) {
  const body = String(chapterText ?? '')
  const list = Array.isArray(lines) ? lines : []
  const sorted = [...list]
    .filter(line => line && Number.isSafeInteger(line.start) && Number.isSafeInteger(line.end))
    .sort((a, b) => a.start - b.start || a.end - b.end)

  const overlaps = []
  let prev = null
  for (const line of sorted) {
    if (line.start < 0 || line.end > body.length || line.end <= line.start) {
      overlaps.push({
        type: 'out-of-bounds',
        lineId: line.id,
        start: line.start,
        end: line.end,
      })
      continue
    }
    if (prev && line.start < prev.end) {
      overlaps.push({
        type: 'overlap',
        firstId: prev.id,
        secondId: line.id,
        start: line.start,
        end: Math.min(prev.end, line.end),
      })
    }
    if (!prev || line.end > prev.end) prev = line
  }

  const uncovered = uncoveredSpeakable(body, sorted, removed, omitted)
  const lockViolations = []
  for (const lock of Array.isArray(lockedSnapshot) ? lockedSnapshot : []) {
    if (!lock) continue
    const found = list.find(line =>
      line?.id === lock.id
      || (line?.start === lock.start && line?.end === lock.end),
    )
    if (!found) {
      lockViolations.push({ type: 'missing', lineId: lock.id, start: lock.start, end: lock.end })
      continue
    }
    const textChanged = lineDisplayText(found) !== lineDisplayText(lock)
    const roleChanged = found.roleId !== lock.roleId
    const emotionChanged = (found.emotion ?? 'neutral') !== (lock.emotion ?? 'neutral')
    const instructChanged = (found.instruct ?? '') !== (lock.instruct ?? '')
    const rangeChanged = found.start !== lock.start || found.end !== lock.end
    if (textChanged || roleChanged || emotionChanged || instructChanged || rangeChanged || !isLineLocked(found)) {
      lockViolations.push({
        type: 'modified',
        lineId: lock.id,
        start: lock.start,
        end: lock.end,
        reasons: [
          ...(textChanged ? ['text'] : []),
          ...(roleChanged ? ['role'] : []),
          ...(emotionChanged ? ['emotion'] : []),
          ...(instructChanged ? ['instruct'] : []),
          ...(rangeChanged ? ['range'] : []),
          ...(!isLineLocked(found) ? ['unlocked'] : []),
        ],
      })
    }
  }

  return {
    ok: uncovered.length === 0 && overlaps.length === 0 && lockViolations.length === 0,
    uncovered,
    overlaps,
    lockViolations,
  }
}

export function diffScriptLines(prevLines, nextLines) {
  const prevList = (Array.isArray(prevLines) ? prevLines : []).slice().sort((a, b) => (a.start ?? 0) - (b.start ?? 0) || (a.id ?? 0) - (b.id ?? 0))
  const nextList = (Array.isArray(nextLines) ? nextLines : []).slice().sort((a, b) => (a.start ?? 0) - (b.start ?? 0) || (a.id ?? 0) - (b.id ?? 0))
  const diffs = []
  let i = 0
  let j = 0
  while (i < prevList.length || j < nextList.length) {
    if (i >= prevList.length) {
      const added = nextList[j++]
      diffs.push({ index: diffs.length, kind: 'added', anchorLineId: added.id, start: added.start, end: added.end, prevLines: [], nextLines: [added] })
      continue
    }
    if (j >= nextList.length) {
      const removed = prevList[i++]
      diffs.push({ index: diffs.length, kind: 'removed', anchorLineId: removed.id, start: removed.start, end: removed.end, prevLines: [removed], nextLines: [] })
      continue
    }
    const p = prevList[i]
    const n = nextList[j]
    if (p.start === n.start && p.end === n.end) {
      const sameText = lineDisplayText(p) === lineDisplayText(n)
      const sameRole = p.roleId === n.roleId
      const sameEmotion = (p.emotion ?? 'neutral') === (n.emotion ?? 'neutral')
      const sameInstruct = (p.instruct ?? '') === (n.instruct ?? '')
      if (!sameText || !sameRole || !sameEmotion || !sameInstruct) {
        const kind = !sameRole ? 'role' : (!sameText ? 'text' : 'acting')
        diffs.push({ index: diffs.length, kind, anchorLineId: n.id, start: n.start, end: n.end, prevLines: [p], nextLines: [n] })
      }
      i++; j++
      continue
    }
    if (p.end <= n.start) {
      diffs.push({ index: diffs.length, kind: 'removed', anchorLineId: p.id, start: p.start, end: p.end, prevLines: [p], nextLines: [] })
      i++
      continue
    }
    if (n.end <= p.start) {
      diffs.push({ index: diffs.length, kind: 'added', anchorLineId: n.id, start: n.start, end: n.end, prevLines: [], nextLines: [n] })
      j++
      continue
    }
    const pGroup = [prevList[i++]]
    const nGroup = [nextList[j++]]
    let maxEnd = Math.max(pGroup[0].end ?? 0, nGroup[0].end ?? 0)
    while (true) {
      if (i < prevList.length && (prevList[i].start ?? 0) < maxEnd) {
        const nextP = prevList[i++]
        pGroup.push(nextP)
        if ((nextP.end ?? 0) > maxEnd) maxEnd = nextP.end
        continue
      }
      if (j < nextList.length && (nextList[j].start ?? 0) < maxEnd) {
        const nextN = nextList[j++]
        nGroup.push(nextN)
        if ((nextN.end ?? 0) > maxEnd) maxEnd = nextN.end
        continue
      }
      break
    }
    const kind = (pGroup.length > 1 || nGroup.length > 1) ? 'split-merged' : 'changed'
    diffs.push({
      index: diffs.length,
      kind,
      anchorLineId: nGroup[0]?.id ?? pGroup[0]?.id ?? null,
      start: Math.min(pGroup[0]?.start ?? 0, nGroup[0]?.start ?? 0),
      end: maxEnd,
      prevLines: pGroup,
      nextLines: nGroup,
    })
  }
  return diffs
}

export function computeEditorialDiffStats(prevLines, nextLines) {
  const prevList = Array.isArray(prevLines) ? prevLines : []
  const nextList = Array.isArray(nextLines) ? nextLines : []
  const diffs = diffScriptLines(prevList, nextList)
  let added = 0
  let removed = 0
  let splitMerged = 0
  let roleChanged = 0
  let actingChanged = 0
  let textChanged = 0
  let lockedKept = 0
  for (const d of diffs) {
    if (d.kind === 'added') added += d.nextLines.length
    else if (d.kind === 'removed') removed += d.prevLines.length
    else if (d.kind === 'split-merged') splitMerged += 1
    else if (d.kind === 'role') roleChanged += d.nextLines.length
    else if (d.kind === 'acting') actingChanged += d.nextLines.length
    else if (d.kind === 'text') textChanged += d.nextLines.length
    else if (d.kind === 'changed') {
      const pRoles = d.prevLines.map(x => x?.roleId).join(',')
      const nRoles = d.nextLines.map(x => x?.roleId).join(',')
      if (pRoles !== nRoles) roleChanged += d.nextLines.length
      else textChanged += d.nextLines.length
    }
  }
  const prevLocked = prevList.filter(isLineLocked)
  for (const lock of prevLocked) {
    const matched = nextList.find(n => n?.id === lock.id && isLineLocked(n) && n?.start === lock.start && n?.end === lock.end)
    if (matched) lockedKept += 1
  }
  return {
    added,
    removed,
    splitMerged,
    roleChanged,
    actingChanged,
    textChanged,
    lockedKept,
    totalPrev: prevList.length,
    totalNext: nextList.length,
    diffCount: diffs.length,
  }
}
