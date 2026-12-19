import { hasSpeakable } from './segment.mjs'

function nextLineId(lines) {
  let max = -1
  for (const item of lines ?? []) {
    if (Number.isSafeInteger(item?.id) && item.id > max) max = item.id
  }
  return max + 1
}

function foldSliceOffset(source, targetFoldedLen) {
  let foldedCount = 0
  let utf16 = 0
  for (const ch of String(source ?? '')) {
    const width = ch.length
    for (const piece of ch.normalize('NFKC')) {
      if (/\s/u.test(piece)) continue
      foldedCount += 1
    }
    utf16 += width
    if (foldedCount >= targetFoldedLen) return utf16
  }
  return -1
}

function countNonWhitespaceNfkc(text) {
  let count = 0
  for (const ch of String(text ?? '')) {
    for (const piece of ch.normalize('NFKC')) {
      if (!/\s/u.test(piece)) count += 1
    }
  }
  return count
}

/**
 * Split one script line at `contentCaret` into two lines, keeping original text
 * spans aligned when possible or marking synthetic zero-length spans otherwise.
 */
export function splitScriptLine(lines, lineId, contentCaret, chapterText = '') {
  const list = [...(lines ?? [])]
  const index = list.findIndex(item => item.id === lineId)
  if (index < 0) return null
  const target = list[index]
  const content = String(target.content ?? '')
  const caret = Math.max(0, Math.min(content.length, Number.isSafeInteger(contentCaret) ? contentCaret : Math.floor(content.length / 2)))
  const leftText = content.slice(0, caret).trim()
  const rightText = content.slice(caret).trim()
  if (!leftText || !rightText || !hasSpeakable(leftText) || !hasSpeakable(rightText)) return null

  const newId = nextLineId(list)
  let firstSpan
  let secondSpan

  const isSourceAnchored = !target.synthetic && typeof target.source === 'string' && target.end > target.start
    && chapterText.slice(target.start, target.end) === target.source
    && countNonWhitespaceNfkc(target.source) === countNonWhitespaceNfkc(content)

  if (isSourceAnchored) {
    const leftFolded = countNonWhitespaceNfkc(leftText)
    const relMid = foldSliceOffset(target.source, leftFolded)
    if (relMid > 0 && relMid < target.source.length) {
      const mid = target.start + relMid
      firstSpan = {
        start: target.start,
        end: mid,
        source: chapterText.slice(target.start, mid),
        synthetic: false,
      }
      secondSpan = {
        start: mid,
        end: target.end,
        source: chapterText.slice(mid, target.end),
        synthetic: false,
      }
    }
  }

  if (!firstSpan) {
    firstSpan = { start: target.start, end: target.start, source: '', synthetic: true }
    secondSpan = { start: target.end, end: target.end, source: '', synthetic: true }
  }

  const leftLine = {
    ...target,
    content: leftText,
    start: firstSpan.start,
    end: firstSpan.end,
    source: firstSpan.source,
    edited: true,
    ...(firstSpan.synthetic ? { synthetic: true } : {}),
  }
  if (!firstSpan.synthetic) delete leftLine.synthetic

  const rightLine = {
    ...target,
    id: newId,
    content: rightText,
    start: secondSpan.start,
    end: secondSpan.end,
    source: secondSpan.source,
    edited: true,
    ...(secondSpan.synthetic ? { synthetic: true } : {}),
  }
  if (!secondSpan.synthetic) delete rightLine.synthetic

  const nextLines = [...list.slice(0, index), leftLine, rightLine, ...list.slice(index + 1)]
  return { lines: nextLines, createdId: newId }
}

/**
 * Merge one script line with the following adjacent line when both share the same role.
 */
export function mergeScriptLines(lines, lineId, chapterText = '') {
  const list = [...(lines ?? [])]
  const index = list.findIndex(item => item.id === lineId)
  if (index < 0 || index + 1 >= list.length) return null
  const first = list[index]
  const second = list[index + 1]
  if (first.roleId !== second.roleId) return null

  const needsSpace = /[A-Za-z0-9]$/u.test(first.content) && /^[A-Za-z0-9]/u.test(second.content)
  const mergedContent = first.content + (needsSpace ? ' ' : '') + second.content
  const contiguous = !first.synthetic && !second.synthetic && first.end === second.start
    && chapterText.slice(first.start, second.end) === first.source + second.source

  const merged = {
    ...first,
    content: mergedContent,
    edited: true,
    ...(contiguous
      ? { start: first.start, end: second.end, source: first.source + second.source }
      : { start: first.start, end: first.start, source: '', synthetic: true }),
  }
  if (contiguous) delete merged.synthetic
  if (first.manualLocked || second.manualLocked) merged.manualLocked = true

  return { lines: [...list.slice(0, index), merged, ...list.slice(index + 2)], removedId: second.id }
}

/**
 * Insert a synthetic line immediately after `afterLineId` (or at the start if null).
 */
export function insertScriptLine(lines, afterLineId, { roleId = 'narrator', content, emotion = 'neutral', intensity = 0, instruct = '' } = {}) {
  const clean = String(content ?? '').trim()
  if (!clean || !hasSpeakable(clean)) return null
  const list = [...(lines ?? [])]
  const afterIndex = afterLineId == null ? -1 : list.findIndex(item => item.id === afterLineId)
  const anchor = afterIndex >= 0 ? list[afterIndex].end : (list[0]?.start ?? 0)
  const lineNo = afterIndex >= 0 ? list[afterIndex].line : (list[0]?.line ?? 0)
  const createdId = nextLineId(list)
  const inserted = {
    id: createdId,
    roleId,
    emotion,
    intensity: emotion === 'neutral' ? 0 : intensity,
    source: '',
    start: anchor,
    end: anchor,
    line: lineNo,
    content: clean,
    edited: true,
    synthetic: true,
    ...(instruct ? { instruct } : {}),
  }
  const at = afterIndex >= 0 ? afterIndex + 1 : 0
  return { lines: [...list.slice(0, at), inserted, ...list.slice(at)], createdId }
}

/**
 * Remove one script line and append its non-shared original text span to `omittedRanges`.
 */
export function omitScriptLine(editorial, lineId) {
  const lines = [...(editorial?.lines ?? [])]
  const index = lines.findIndex(item => item.id === lineId)
  if (index < 0) return null
  const removed = lines[index]
  const remaining = [...lines.slice(0, index), ...lines.slice(index + 1)]
  const omittedRanges = [...(editorial?.omittedRanges ?? [])]

  if (!removed.synthetic && Number.isSafeInteger(removed.start) && Number.isSafeInteger(removed.end) && removed.end > removed.start) {
    const shared = remaining.some(item => item.start < removed.end && item.end > removed.start)
    if (!shared) {
      omittedRanges.push({ start: removed.start, end: removed.end })
      omittedRanges.sort((a, b) => a.start - b.start || a.end - b.end)
    }
  }

  return { lines: remaining, omittedRanges }
}

/**
 * Create a bounded linear undo/redo stack for script draft snapshots.
 */
export function createUndoStack(initialState, limit = 50) {
  const cap = Math.max(2, limit)
  const clone = value => structuredClone(value)
  let past = []
  let present = clone(initialState)
  let future = []

  return {
    get canUndo() { return past.length > 0 },
    get canRedo() { return future.length > 0 },
    get current() { return clone(present) },
    push(nextState) {
      past.push(clone(present))
      if (past.length > cap) past.shift()
      present = clone(nextState)
      future = []
      return clone(present)
    },
    undo() {
      if (!past.length) return null
      future.push(clone(present))
      present = past.pop()
      return clone(present)
    },
    redo() {
      if (!future.length) return null
      past.push(clone(present))
      present = future.pop()
      return clone(present)
    },
    reset(nextState) {
      past = []
      present = clone(nextState)
      future = []
      return clone(present)
    },
  }
}
