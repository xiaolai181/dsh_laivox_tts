import { isSeparator, iterateChapterSegments, iterateSourceLines, sourceLines, SEGMENT_VERSION } from './segment.mjs'
import { CAST_SEGMENTS, CAST_WINDOW, CLEAN_WINDOW, extractOutputLimit, extractWindowChars } from './ai.mjs'
import { splitOversized } from './script-lines.mjs'

const CAST_OUTPUT_CEILING = 16384

// Output budget for one cast request: the model's own limit, capped so a single
// request stays well inside the stream timeouts.
export function castOutputLimit(selection) {
  return Math.min(CAST_OUTPUT_CEILING, selection?.maxTokens || 8192)
}

export { extractOutputLimit, extractWindowChars }

const blank = text => text.replace(/[^\r\n]/g, ' ')

// Contiguous original slices. A deleted line stays inside the window as spaces
// of the same UTF-16 length: offsets still map onto the chapter, the model sees
// nothing there, and spaces are never a coverage hole. Blank lines and
// separators stay as they are. Only kept text counts toward the limit, so a
// deleted ad does not cost a request of its own.
export function extractSourceWindows(text, removed = [], limit = extractWindowChars({})) {
  const body = String(text ?? '')
  const hidden = new Set(removed)
  const windows = []
  let current = null
  const flush = () => {
    if (!current) return
    let slice = body.slice(current.start, current.end)
    for (const range of current.masks) {
      if (range.start >= current.end) continue
      const from = range.start - current.start
      const to = Math.min(range.end, current.end) - current.start
      slice = slice.slice(0, from) + blank(slice.slice(from, to)) + slice.slice(to)
    }
    windows.push({ start: current.start, end: current.end, text: slice })
    current = null
  }
  for (const line of sourceLines(body)) {
    if (hidden.has(line.id)) {
      if (current && line.text.length) current.masks.push({ start: line.start, end: line.start + line.text.length })
      continue
    }
    if (isSeparator(line.text) || !line.text.trim()) continue
    let offset = 0
    for (const piece of splitOversized(line.text, limit)) {
      const start = line.start + offset
      const end = start + piece.length
      const size = [...piece].length
      offset += piece.length
      if (current && current.size + size <= limit) {
        current.end = end
        current.size += size
      } else {
        flush()
        current = { start, end, size, masks: [] }
      }
    }
  }
  flush()
  return windows
}

// About 25-35 output tokens per compact item; smaller budgets get fewer segments.
export function castSegmentsFor(selection, segments = CAST_SEGMENTS) {
  const limit = castOutputLimit(selection)
  return limit >= 8192 ? segments : Math.max(24, Math.floor(limit / 60))
}

function* windowGroups(items, cap, maxItems = Infinity) {
  let group = []
  let count = 0
  for (const item of items) {
    if (group.length && (count + item.text.length > cap || group.length >= maxItems)) {
      yield group
      group = []
      count = 0
    }
    group.push(item)
    count += item.text.length
  }
  if (group.length) yield group
}

export function batchWindows(items, cap, maxItems) {
  return [...windowGroups(items, cap, maxItems)]
}

function* cleanCandidates(text) {
  for (const line of iterateSourceLines(text)) {
    if (line.text.length <= 1400 && line.text.trim()) yield line
  }
}

// Regular calls only. Repair requests are possible and are not part of this count.
export function countAiBatches({ text = '', removed = [], clean = false, cast = false, cleanWindow = CLEAN_WINDOW, castWindow = { chars: CAST_WINDOW, segments: CAST_SEGMENTS }, version = SEGMENT_VERSION, extract = false, extractChars = extractWindowChars({}) } = {}) {
  let cleanCount = 0
  let castCount = 0
  if (clean) {
    for (const _ of windowGroups(cleanCandidates(text), cleanWindow)) cleanCount++
  }
  if (cast) {
    if (extract) castCount = extractSourceWindows(text, removed, extractChars).length
    else for (const group of windowGroups(iterateChapterSegments(text, removed, version), castWindow.chars, castWindow.segments)) {
      if (group.some(part => !isSeparator(part.text))) castCount++
    }
  }
  return { clean: cleanCount, cast: castCount, requests: cleanCount + castCount }
}

export const ESTIMATE_GROUP_CHAPTERS = 16
// A chapter of about 100,000 characters stays in its own group. The 256 Ki
// starting size held two such chapters, and the 500-chapter run kept too much text.
export const ESTIMATE_GROUP_UNITS = 32 * 1024

export function packEstimateGroups(rows) {
  const groups = []
  let current = []
  let units = 0
  for (const row of rows) {
    const size = Math.max(0, Number(row?.characters) || 0)
    const alone = size > ESTIMATE_GROUP_UNITS
    if (current.length && (alone || current.length >= ESTIMATE_GROUP_CHAPTERS || units + size > ESTIMATE_GROUP_UNITS)) {
      groups.push(current)
      current = []
      units = 0
    }
    current.push(row)
    units += size
    if (alone) {
      groups.push(current)
      current = []
      units = 0
    }
  }
  if (current.length) groups.push(current)
  return groups
}
