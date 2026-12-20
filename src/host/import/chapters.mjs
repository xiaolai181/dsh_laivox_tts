const ordinal = '[0-9〇零一二三四五六七八九十百千万萬两兩廿卅]+'
const explicit = new RegExp('^第\\s*(' + ordinal + ')\\s*([章回节節卷部集])(?:[\\s:：.、·—-]*)(.*)$', 'iu')
const boxed = new RegExp('^([【〔［\\[])\\s*(' + ordinal + ')\\s*[】〕］\\]]\\s*(.*)$', 'u')
const enumerated = new RegExp('^(' + ordinal + ')([.、:：])\\s*(.+)$', 'u')
const chapterWord = /^chapter\s+([0-9]+|[ivxlcdm]+)(?:\b|$)[\s.:—-]*(.*)$/iu
const special = /^(?:序章|楔子|前言|序言|尾声|尾聲|后记|後記|终章|終章|番外)(?:$|[ ：:]+\S.{0,48}$)/u
const sentenceEnd = /[。！？!?；;”’」』]$/u

function numberOf(value) {
  if (/^\d+$/u.test(value)) return Number(value)
  const digits = '零一二三四五六七八九'
  const text = value.replaceAll('〇','零').replaceAll(/[两兩]/gu,'二').replaceAll('廿','二十').replaceAll('卅','三十')
  if ([...text].every(char => digits.includes(char))) return Number([...text].map(char => digits.indexOf(char)).join(''))
  let result = 0, n = 0, section = 0
  const units = { 十: 10, 百: 100, 千: 1000 }
  for (const char of text) {
    if (char === '万' || char === '萬') {
      result += (section + (n || (section ? 0 : 1))) * 10000
      section = 0
      n = 0
    } else if (units[char]) { section += (n || 1) * units[char]; n = 0 }
    else if (digits.includes(char)) n = digits.indexOf(char)
    else return null
  }
  return result + section + n
}

export function headingStyle(line, tag) {
  if (!line || line.length > 100 || sentenceEnd.test(line) || /^[“「『"'〈]/u.test(line)) return null
  const comparable = line.normalize('NFKC')
  let match
  if ((match = explicit.exec(comparable))) return { family: '第…' + match[2], number: numberOf(match[1]), strong: true }
  if ((match = chapterWord.exec(comparable))) return { family: 'Chapter …', number: numberOf(match[1]), strong: true }
  if (special.test(comparable)) return { family: '序章与番外', strong: true }
  if ((match = boxed.exec(comparable))) return { family: match[1] + '…', number: numberOf(match[2]) }
  if (/^(?:【[^】]{2,48}】|\[[^\]]{2,48}\])$/u.test(comparable)) return { family: comparable[0] + '章名' }
  if ((match = enumerated.exec(comparable))) return { family: '编号' + match[2], number: numberOf(match[1]) }
  if (tag) return { family: tag, titleTag: true }
  return null
}

export function* linesOf(text) {
  let start = 0
  while (start < text.length) {
    const next = text.indexOf('\n', start)
    const end = next < 0 ? text.length : next
    const value = text.slice(start, end)
    yield { offset: start, end, value, title: value.trim().slice(0, 101) }
    start = end + 1
  }
}

function followingBody(text, start, end) {
  for (let cursor = start; cursor < end;) {
    const limit = text.indexOf('\n', cursor)
    const endLine = limit === -1 ? end : Math.min(limit, end)
    const line = text.slice(cursor, endLine).trim()
    if (line.length > 15 || /[。！？]/u.test(line)) return true
    cursor = endLine + 1
  }
  return false
}

export function chapterCandidates(text, headings = [], resources = []) {
  const tags = new Map()
  for (const { offset, tag } of headings) if (!tags.has(offset) || tag === 'epub:chapter') tags.set(offset, tag)
  const boundaries = new Set(resources)
  const candidates = []
  let previousLooseRegion = -1
  let blankBefore = true
  for (const line of linesOf(text)) {
    const tag = tags.get(line.offset)
    const style = headingStyle(line.title, tag) ?? (tag === 'epub:chapter' ? { family: tag } : null)
    if (tag === 'epub:chapter') style.strong = true
    const atResource = boundaries.has(line.offset)
    const region = Math.floor(line.offset / 4000)
    const loose = region !== previousLooseRegion && blankBefore && line.title.length >= 2 &&
      line.title.length <= 34 && !/[。！？!?，、；]$/u.test(line.title)
    if (loose && !style && !atResource) previousLooseRegion = region
    if (style || atResource || loose) {
      if (candidates.length >= 100_000) throw new Error('IMPORT_TOO_MANY_CHAPTERS')
      candidates.push({ offset: line.offset, end: line.end, title: line.title, family: style?.family,
        number: style?.number, strong: style?.strong, tag, atResource, blankBefore })
    }
    blankBefore = !line.title
  }
  // A copied contents list usually has no prose between repeated headings.
  const bodyOccurrences = new Map()
  const shaped = candidates.filter(item => item.family)
  const key = item => item.family + '\0' + (item.number ?? item.title)
  for (const [index, current] of shaped.entries()) {
    const end = shaped[index + 1]?.offset ?? text.length
    const distance = end - current.end
    const hasBody = distance >= 170 || followingBody(text, current.end + 1, end)
    current.body = hasBody
    if (hasBody) bodyOccurrences.set(key(current), current.offset)
  }
  for (const item of shaped) {
    item.contents = !item.body && bodyOccurrences.get(key(item)) > item.offset
  }
  return candidates
}

function strongSequence(group) {
  const numbers = group.filter(row => Number.isSafeInteger(row.number))
  if (numbers.length < 3) return false
  let steps = 0
  for (let i = 1; i < numbers.length; i++) {
    if (numbers[i].number === numbers[i - 1].number + 1) steps++
  }
  return steps >= numbers.length * .6
}

export function findLocalCuts(text, { anchors = [], headings = [], resources = [] } = {}) {
  if (anchors.length) return anchors.map(item => ({ ...item, kind: 'structure' }))
  const candidates = chapterCandidates(text, headings, resources)
  const groups = Map.groupBy(candidates.filter(item => item.family && item.body && !item.contents), item => item.family)
  const confirmed = new Set()
  for (const [family, group] of groups) {
    const sameResources = group.filter(item => item.atResource).length >= 2
    if ((group.length >= 4 && strongSequence(group)) || (group[0].tag === 'h1' && group.length >= 2) ||
      (group[0].tag && sameResources)) confirmed.add(family)
  }
  return candidates.filter(item => !item.contents && (item.strong || confirmed.has(item.family)))
    .map(item => ({ offset: item.offset, title: item.title, kind: item.tag ? 'structure' : 'local' }))
}

export function normalizeCuts(text, cuts) {
  const unique = new Map()
  for (const cut of cuts) {
    const offset = cut.offset
    if (!Number.isInteger(offset) || offset < 0 || offset >= text.length ||
        (offset > 0 && text[offset - 1] !== '\n') || unique.has(offset)) continue
    unique.set(offset, cut)
  }
  return [...unique.values()].sort((a, b) => a.offset - b.offset)
}

export function materializeChapters(text, cuts, bookTitle) {
  const starts = normalizeCuts(text, cuts)
  if (starts[0]?.offset !== 0) starts.unshift({ offset: 0, title: bookTitle, kind: 'local' })
  const chapters = []
  let fallbackNumber = 0
  for (const [i, start] of starts.entries()) {
    const end = starts[i + 1]?.offset ?? text.length
    const body = text.slice(start.offset, end)
    if (!body.trim()) {
      if (chapters.length) chapters.at(-1).text += body
      else if (starts[i + 1]) starts[i + 1] = { ...starts[i + 1], offset: start.offset }
      continue
    }
    const title = start.title || '建议分节 ' + ++fallbackNumber
    chapters.push({ offset: start.offset, title, kind: start.kind, text: body })
  }
  return splitOversized(chapters)
}

// A chapter past this length cannot be edited (the text limit) and makes
// production checkpoints enormous. Split on a paragraph, then a sentence,
// then a hard cut, and keep every piece at or under the limit.
export function splitOversized(chapters, limit = 100_000) {
  const out = []
  for (const chapter of chapters) {
    if (chapter.text.length <= limit) { out.push(chapter); continue }
    const pieces = []
    let rest = chapter.text
    while (rest.length > limit) {
      // The newline has to sit inside the piece, so the piece stays within the limit.
      let cut = rest.lastIndexOf('\n', limit - 1)
      if (cut > 0) cut += 1
      else {
        const window = rest.slice(0, limit)
        const sentence = Math.max(...['。', '！', '？', '.', '!', '?'].map(mark => window.lastIndexOf(mark)))
        cut = sentence > 0 ? sentence + 1 : limit
      }
      if (cut <= 0 || cut > limit) cut = limit
      pieces.push(rest.slice(0, cut))
      rest = rest.slice(cut)
    }
    if (rest) pieces.push(rest)
    let offset = chapter.offset
    pieces.forEach((text, index) => {
      out.push({
        offset, title: chapter.title + ' · 第 ' + (index + 1) + ' 部分',
        kind: index === 0 ? chapter.kind : 'split', splitHead: index === 0, text,
      })
      offset += text.length
    })
  }
  return out
}

export function contextAt(text, offset, bounds = null) {
  if (!Number.isInteger(offset) || offset < 0 || offset >= text.length || (offset > 0 && text[offset - 1] !== '\n')) throw new Error('INVALID_CHAPTER_BOUNDARY')
  const previous = offset > 1 ? text.lastIndexOf('\n', offset - 2) + 1 : 0
  const following = text.indexOf('\n', offset)
  const lines = []
  const prevStarts = []
  let backCursor = offset
  while (backCursor > 0 && prevStarts.length < 6) {
    const start = backCursor > 1 ? text.lastIndexOf('\n', backCursor - 2) + 1 : 0
    prevStarts.unshift(start)
    backCursor = start
  }
  for (const start of prevStarts) {
    const nl = text.indexOf('\n', start)
    const end = nl >= 0 ? nl : text.length
    lines.push({ offset: start, text: text.slice(start, end), current: false })
  }
  let fwdCursor = offset
  while (fwdCursor < text.length && lines.length < prevStarts.length + 10) {
    const nl = text.indexOf('\n', fwdCursor)
    const end = nl >= 0 ? nl : text.length
    lines.push({ offset: fwdCursor, text: text.slice(fwdCursor, end), current: fwdCursor === offset })
    if (nl < 0 || nl + 1 >= text.length) break
    fwdCursor = nl + 1
  }
  const result = {
    offset, before: text.slice(Math.max(0, offset - 320), offset), after: text.slice(offset, offset + 320),
    previous: offset > 0 ? previous : null,
    next: following >= 0 && following + 1 < text.length ? following + 1 : null,
    lines,
  }
  if (bounds && Number.isInteger(bounds.start) && Number.isInteger(bounds.end)
    && bounds.start >= 0 && bounds.start <= offset && offset < bounds.end && bounds.end <= text.length) {
    result.chapterStart = bounds.start
    result.chapterEnd = bounds.end
    const jumpAt = ratio => nearestLineStartInRange(text, bounds.start, bounds.end, Math.round(bounds.start + (bounds.end - bounds.start) * ratio))
    result.jumps = {
      p25: jumpAt(0.25),
      p50: jumpAt(0.5),
      p75: jumpAt(0.75),
      nextBlank: nextBlankStartInRange(text, offset, bounds.end),
    }
  }
  return result
}

const AUX_STRUCTURAL_RE = /^(?:封面|书封|封底|版权(?:页|信息)?|版權(?:頁|資訊)?|扉页|扉頁|书名页|書名頁|图书在版编目|CIP|目\s*[录錄]|注\s*[释釋]|参考文献|索\s*引|cover|copyright|title\s*page|table\s*of\s*contents|contents|imprint|colophon|bibliography|index|notes|endnotes|footnotes)$/iu
const AUX_SHORT_RE = /^(?:内容简介|简介|内容提要|作者简介|前言|序言?|自序|代序|序曲|译者序|推荐序|后记|後記|译后记|编后记|跋|致谢|致謝|鸣谢|出版说明|编者按|献词|题词|preface|foreword|afterword|acknowledgments?|dedication|epigraph|about\s+the\s+author)$/iu
const STRONG_NUMBERED_TITLE_RE = /^(?:第\s*[一二三四五六七八九十百千万零〇0-9]+\s*[章节回卷部篇集]|\d{1,3}[.．、\s])/u

function hasStrongAuxContentSignal(title, text) {
  const cleanTitle = String(title ?? '').trim()
  if (STRONG_NUMBERED_TITLE_RE.test(cleanTitle)) return false
  const body = String(text ?? '')
  if (!body || body.length > 3500) return false
  if (/(?:ISBN|图书在版编目)/iu.test(body)) return true
  if (/(?:版权所有|Copyright)/iu.test(body) && /(?:出版社|版次|印次)/u.test(body)) return true
  const hasRuleLine = /(?:-{4,}|—{4,}|─{4,})/u.test(body)
  const hasBookHeader = /^\s*书名[：:][^\n]{1,60}(?:\r?\n|$)/u.test(body)
  if (hasBookHeader && hasRuleLine) return true
  const hasAuthorBio = /作者简介[：:]?/u.test(body)
  const hasDialogueQuotes = (body.match(/[“「『][^”」』]{4,}[”」』]/gu) ?? []).length >= 2
  if (hasAuthorBio && hasRuleLine && !hasDialogueQuotes) return true
  return false
}

export function detectAuxChapters(chapters) {
  const aux = new Set()
  if (!Array.isArray(chapters) || chapters.length <= 1) return aux
  for (let i = 0; i < chapters.length; i++) {
    const chapter = chapters[i]
    const clean = String(chapter?.title ?? '').trim().replace(/^[《「『【\[(\s]+|[》」』】\])\s]+$/gu, '').trim()
    const bodyLen = String(chapter?.text ?? '').length
    if (clean && AUX_STRUCTURAL_RE.test(clean) && bodyLen <= 3500) {
      aux.add(chapter.offset)
      continue
    }
    if (clean && AUX_SHORT_RE.test(clean) && bodyLen < 500) {
      aux.add(chapter.offset)
      continue
    }
    const isEdge = i === 0 || i === chapters.length - 1 || /^分节\s*\d+/u.test(clean)
    if (isEdge && hasStrongAuxContentSignal(clean, chapter?.text)) {
      aux.add(chapter.offset)
    }
  }
  if (aux.size >= chapters.length) {
    let keep = chapters[0]
    for (const chapter of chapters) {
      if ((chapter.text?.length ?? 0) > (keep.text?.length ?? 0)) keep = chapter
    }
    if (keep) aux.delete(keep.offset)
  }
  return aux
}

export function chapterExcerptAt(text, startOffset, endOffset, maxChars = 500) {
  if (!Number.isInteger(startOffset) || !Number.isInteger(endOffset) || startOffset < 0 || startOffset >= endOffset || endOffset > text.length) {
    throw new Error('INVALID_CHAPTER_BOUNDARY')
  }
  const limit = Math.max(100, Math.min(2000, Math.round(Number(maxChars) || 500)))
  const chars = [...text.slice(startOffset, endOffset)]
  return {
    offset: startOffset,
    end: endOffset,
    count: endOffset - startOffset,
    excerpt: chars.slice(0, limit).join(''),
    truncated: chars.length > limit,
  }
}

function nearestLineStartInRange(text, rangeStart, rangeEnd, target) {
  const clipped = Math.max(rangeStart + 1, Math.min(rangeEnd - 1, target))
  let forward = -1
  let pos = clipped
  while (pos < rangeEnd) {
    const nl = text.indexOf('\n', pos - 1)
    if (nl < 0 || nl + 1 >= rangeEnd) break
    const candidate = nl + 1
    if (candidate > rangeStart) { forward = candidate; break }
    pos = candidate + 1
  }
  let backward = -1
  const backNl = text.lastIndexOf('\n', clipped - 1)
  if (backNl >= rangeStart && backNl + 1 > rangeStart && backNl + 1 < rangeEnd) backward = backNl + 1
  if (forward > 0 && backward > 0) return Math.abs(forward - clipped) <= Math.abs(clipped - backward) ? forward : backward
  return forward > 0 ? forward : (backward > 0 ? backward : null)
}

function nextBlankStartInRange(text, offset, rangeEnd) {
  let cursor = offset
  while (cursor < rangeEnd) {
    const nl = text.indexOf('\n', cursor)
    if (nl < 0 || nl + 1 >= rangeEnd) return null
    const nextStart = nl + 1
    const nextNl = text.indexOf('\n', nextStart)
    const lineEnd = nextNl >= 0 ? Math.min(nextNl, rangeEnd) : rangeEnd
    if (!text.slice(nextStart, lineEnd).trim()) {
      let bodyStart = nextStart
      while (bodyStart < rangeEnd) {
        const bnl = text.indexOf('\n', bodyStart)
        const bend = bnl >= 0 ? Math.min(bnl, rangeEnd) : rangeEnd
        if (text.slice(bodyStart, bend).trim()) return bodyStart
        if (bnl < 0 || bnl + 1 >= rangeEnd) break
        bodyStart = bnl + 1
      }
      return nextStart > offset ? nextStart : null
    }
    cursor = nextStart
  }
  return null
}

function findBestSplitBoundary(text, cursor, endOffset, target) {
  const ideal = cursor + target
  const margin = Math.min(800, Math.floor(target * 0.25))
  const lo = Math.max(cursor + Math.floor(target * 0.5), ideal - margin)
  const hi = Math.min(endOffset - 1, ideal + margin)
  let bestBlank = null
  let bestBlankDist = Infinity
  let bestLine = null
  let bestLineDist = Infinity
  let scan = lo
  while (scan <= hi) {
    const nl = text.indexOf('\n', scan - 1)
    if (nl < 0 || nl + 1 > hi) break
    const candidate = nl + 1
    if (candidate > cursor && candidate < endOffset) {
      const dist = Math.abs(candidate - ideal)
      const isBlankFollow = nl > 0 && text[nl - 1] === '\n'
      if (isBlankFollow && dist < bestBlankDist) { bestBlank = candidate; bestBlankDist = dist }
      if (dist < bestLineDist) { bestLine = candidate; bestLineDist = dist }
    }
    scan = Math.max(scan + 1, candidate + 1)
  }
  if (bestBlank != null) return bestBlank
  if (bestLine != null) return bestLine
  const fwdNl = text.indexOf('\n', Math.max(cursor, hi))
  if (fwdNl >= 0 && fwdNl + 1 > cursor && fwdNl + 1 < endOffset) return fwdNl + 1
  const backNl = text.lastIndexOf('\n', Math.min(endOffset - 2, lo))
  if (backNl >= cursor && backNl + 1 > cursor && backNl + 1 < endOffset) return backNl + 1
  return null
}

export function computeCharSplitCuts(text, startOffset, endOffset, targetChars = 5000) {
  if (!Number.isInteger(startOffset) || !Number.isInteger(endOffset) || startOffset < 0 || startOffset >= endOffset || endOffset > text.length) {
    throw new Error('INVALID_CHAPTER_BOUNDARY')
  }
  const target = Math.max(1000, Math.min(50_000, Math.round(Number(targetChars) || 5000)))
  if (endOffset - startOffset <= Math.round(target * 1.15)) return []
  const cuts = []
  let cursor = startOffset
  while (endOffset - cursor > Math.round(target * 1.15)) {
    const cut = findBestSplitBoundary(text, cursor, endOffset, target)
    if (cut == null) {
      if (!cuts.length) throw new Error('NO_LINE_BREAK_FOR_SPLIT')
      break
    }
    if (cut <= cursor || cut >= endOffset) break
    cuts.push(cut)
    cursor = cut
  }
  return cuts
}
