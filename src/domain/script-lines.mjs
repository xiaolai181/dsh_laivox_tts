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
    const edits = (draft?.lines ?? []).filter(line => line?.edited && !line?.synthetic && typeof line.source === 'string' && !hitsRemoved(line))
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
