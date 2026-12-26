export const SEGMENT_VERSION = 2
export const SEGMENT_VERSION_CAST = 4
export const isAnnotationSegmentVersion = version => version === 1 || version === SEGMENT_VERSION || version === SEGMENT_VERSION_CAST
export const segmentVersion = editorial => editorial ? (editorial.version ?? 1) : SEGMENT_VERSION
const sentences = new Intl.Segmenter('zh', { granularity: 'sentence' })
const softStop = /[；;：:，、,—\s]/u
const dialogue = /^[「『“‘"']/u
const closers = { '「': '」', '『': '』', '“': '”' }
const innerMonologueCue = /心里(?:说|想|道|念|嘀咕|暗想|琢磨)|心中(?:默念|暗想|暗道|想|说|道)|心底(?:暗道|默念|想|说)|心想|心道|暗想|暗道|暗自(?:想|道|庆幸|琢磨)|心下(?:暗忖|一沉|思忖)|默念道/u
const speechCueVerb = /(?:说|问|答|喊|叫|道|笑|叹|哼|吼|嚷|骂|哭|嘀咕|嘟囔|呢喃|喃喃|低语|嘶吼|补充|打断|追问|反问|回答|解释|提醒|警告|建议|命令|吩咐|呼|回应|冷笑|苦笑|叹息|喃喃道|开口|接话)/u
const actionColonPrefix = /[\p{L}\p{N}][^\n。！？!?]{0,24}(?:说|问|答|喊|叫|道|笑|叹|吼|嚷|嘀咕|嘟囔|呢喃|喃喃|低语|嘶吼|补充|追问|反问|回答|解释|提醒|警告|命令|吩咐|回应|冷笑|苦笑|开口|低声道|沉声道|轻声道|高声道|念道|念出)\s*([：:])/u
const chatColonLine = /^\s*([^\s，。！？；：、]{1,12})[：:]\s*/u
const separator = /^(?:[-‐‑‒–—―−－─━_=＝*＊~～·•⋯…]\s*){3,}$/u

export function isSeparator(text) {
  return separator.test(text.trim())
}

// Edge keeps the connection open, answers with an empty turn and returns no
// audio at all for text that has nothing to pronounce. That is not an outage,
// so such a part must never reach the online service. A separator is only one
// example: decorative glyphs (※☆◆〓), lone punctuation (……「」) and bare dashes
// behave the same way. Letters and numbers cover every script Edge can read.
export function hasSpeakable(text) {
  return /[\p{L}\p{N}]/u.test(String(text ?? ''))
}

// Complete quotations, matched exactly like /「[^」]*」|『[^』]*』|“[^”]*”/gu: an
// opener runs to the first matching closer after it. The regex rescans the rest
// of the line for every unclosed opener, which is quadratic on noisy text; once a
// closer is known to be absent, no later opener of that kind can match either.
export function* dialogueMatches(text) {
  const missing = new Set()
  for (let index = 0; index < text.length; index++) {
    const close = closers[text[index]]
    if (!close || missing.has(close)) continue
    const end = text.indexOf(close, index + 1)
    if (end < 0) { missing.add(close); continue }
    yield { index, 0: text.slice(index, end + 1) }
    index = end
  }
}

function splitDialogue(text) {
  const parts = []
  let end = 0
  for (const match of dialogueMatches(text)) {
    if (match.index > end) parts.push(text.slice(end, match.index))
    parts.push(match[0])
    end = match.index + match[0].length
  }
  if (end < text.length) parts.push(text.slice(end))
  return parts
}

export function sourceLines(text) {
  let start = 0
  return text.split('\n').map((text, id) => {
    const line = { id, start, text }
    start += text.length + 1
    return line
  })
}

export function* iterateSourceLines(text) {
  let start = 0
  let id = 0
  while (start <= text.length) {
    const newline = text.indexOf('\n', start)
    const end = newline === -1 ? text.length : newline
    yield { id: id++, start, text: text.slice(start, end) }
    start = end + 1
  }
}

function splitLong(text) {
  if (text.length <= 180) return [text]
  const chars = [...text]
  const parts = []
  let start = 0
  while (chars.length - start > 180) {
    let end = start + 120
    while (end > start + 60 && !softStop.test(chars[end - 1])) end--
    if (end === start + 60) end = start + 120
    parts.push(chars.slice(start, end).join(''))
    start = end
  }
  parts.push(chars.slice(start).join(''))
  return parts
}

function legacySegments(text, removed = []) {
  const hidden = new Set(removed)
  const output = []
  for (const line of sourceLines(text)) {
    if (!line.text.trim() || hidden.has(line.id)) continue
    let last
    for (const sentence of sentences.segment(line.text)) {
      let start = line.start + sentence.index
      for (const text of splitDialogue(sentence.segment).flatMap(splitLong)) {
        const end = start + text.length
        const canJoin = last && !dialogue.test(text.trimStart()) && !dialogue.test(last.text.trimStart())
          && last.end === start && [...(last.text + text)].length <= 120
        if (canJoin) { last.end = end; last.text += text }
        else if (text.trim()) {
          last = { id: output.length, start, end, line: line.id, text }
          output.push(last)
        }
        start = end
      }
    }
  }
  return output
}

// Enhanced quotation scanner for v4 local casting: supports ASCII straight
// double quotes, tracks nesting depth for paired quotes (「」『』“”), and
// degrades cleanly in linear time on noisy unclosed quotes.
export function* dialogueMatchesV3(text) {
  const missing = new Set()
  for (let index = 0; index < text.length; index++) {
    const ch = text[index]
    if (ch === '"') {
      if (missing.has('"')) continue
      if (index > 0 && text[index - 1] === '\\') continue
      let end = -1
      for (let cursor = index + 1; cursor < text.length; cursor++) {
        if (text[cursor] === '"' && text[cursor - 1] !== '\\') {
          end = cursor
          break
        }
      }
      if (end < 0) { missing.add('"'); continue }
      yield { index, 0: text.slice(index, end + 1) }
      index = end
      continue
    }
    const close = closers[ch]
    if (!close || missing.has(close)) continue
    let depth = 1
    let end = -1
    for (let cursor = index + 1; cursor < text.length; cursor++) {
      const next = text[cursor]
      if (next === ch) depth++
      else if (next === close) {
        depth--
        if (depth === 0) { end = cursor; break }
      }
    }
    if (end < 0) {
      const nextOpen = text.indexOf(ch, index + 1)
      const firstClose = text.indexOf(close, index + 1)
      if (firstClose < 0) { missing.add(close); continue }
      if (nextOpen < 0 || firstClose < nextOpen) {
        yield { index, 0: text.slice(index, firstClose + 1) }
        index = firstClose
      }
      // If more openers precede the first closer without reaching depth 0, skip
      // this single unmatched opener so a balanced inner quote later on the line
      // can still match. Guard pathological all-openers-then-one-closer lines.
      else if (text.indexOf(close, firstClose + 1) < 0) {
        missing.add(close)
      }
      continue
    }
    yield { index, 0: text.slice(index, end + 1) }
    index = end
  }
}

// Keep quoted names and terms inside narration. Only a complete utterance or an
// explicit speech cue creates a dialogue boundary; old annotations keep v1 IDs.
function speechSpans(text) {
  const parts = []
  const firstContent = text.search(/\S/u)
  let end = 0
  for (const match of dialogueMatches(text)) {
    const before = text.slice(Math.max(0, match.index - 32), match.index)
    const afterStart = match.index + match[0].length
    const after = text.slice(afterStart, afterStart + 32)
    const spoken = /[。！？!?…][」』”]$/u.test(match[0]) || /[:：]\s*$/u.test(before)
      || /(?:说|问|答|喊|叫|道)\s*$/u.test(before)
      || (firstContent === match.index && (!text.slice(afterStart).trim() || /^[，,]?\s*[^，。！？!?：:]{0,8}(?:说|问|答|喊|叫|道)/u.test(after)))
    if (!spoken) continue
    if (match.index > end) parts.push({ text: text.slice(end, match.index), speech: false })
    parts.push({ text: match[0], speech: true })
    end = match.index + match[0].length
  }
  if (end < text.length) parts.push({ text: text.slice(end), speech: false })
  return parts
}

function isUrlOrRatioColon(text, colonIndex) {
  const left = text.slice(Math.max(0, colonIndex - 6), colonIndex)
  const right = text.slice(colonIndex + 1, colonIndex + 3)
  if (/https?$/iu.test(left) && right.startsWith('//')) return true
  if (/\d$/u.test(left) && /^\d/u.test(right)) return true
  return false
}

function pushActionColonSplit(text, parts) {
  const chat = chatColonLine.exec(text)
  if (chat) {
    const colonIdx = chat[0].trimEnd().length - 1
    const after = text.slice(chat[0].length)
    if (!isUrlOrRatioColon(text, colonIdx) && hasSpeakable(after) && !/^[「『“"]/u.test(after)) {
      const name = chat[1]
      if (!/[说問问答道喊叫叹嘆笑吼]/u.test(name)) {
        // Pure chat label "特勤组联络员甲：..." stays intact as one speech span
        // so the model can assign the speaker directly while preserving anchor text.
        parts.push({ text, speech: true })
        return true
      }
    }
  }
  const match = actionColonPrefix.exec(text)
  if (!match) return false
  const colonIdx = match.index + match[0].length - 1
  if (isUrlOrRatioColon(text, colonIdx)) return false
  const cut = match.index + match[0].length
  const head = text.slice(0, cut)
  const tail = text.slice(cut)
  if (!hasSpeakable(tail) || /^\s*[「『“"]/u.test(tail)) return false
  parts.push({ text: head, speech: false })
  parts.push({ text: tail, speech: true })
  return true
}

function speechSpansV3(text) {
  const parts = []
  const firstContent = text.search(/\S/u)
  const quotes = [...dialogueMatchesV3(text)]
  let end = 0
  for (let i = 0; i < quotes.length; i++) {
    const match = quotes[i]
    const before = text.slice(Math.max(0, match.index - 32), match.index)
    const afterStart = match.index + match[0].length
    const after = text.slice(afterStart, afterStart + 36)
    const innerEnd = match[0].slice(0, -1)
    const hasTrailingPunct = /[。！？!?…—―–]$/u.test(innerEnd)
    const hasCommaTail = /[，,、]$/u.test(innerEnd)
    const nextQuote = quotes[i + 1]
    const gapToNext = nextQuote ? text.slice(afterStart, nextQuote.index) : ''
    const hasLaterDialogue = Boolean(nextQuote && gapToNext.length <= 40 && !/[。！？!?]\s*$/u.test(gapToNext.trimEnd().slice(0, -1)))
    const afterHasCue = /^[，,\s]*[^，。！？!?：:]{0,20}/u.test(after)
      && speechCueVerb.test(after.split(/[。！？!?：:]/u)[0]?.slice(0, 24) ?? '')
    const beforeHasCue = /[:：]\s*$/u.test(before) || /(?:说|问|答|喊|叫|道|笑|叹|吼|嚷|骂|哭|声|语|喃|补|追|反|提|警|命|唤|喝|斥)\s*$/u.test(before)
      || (match[0].startsWith('"') && speechCueVerb.test(before.slice(-12)))
    const startsLine = firstContent === match.index
    const spoken = hasTrailingPunct
      || beforeHasCue
      || (hasCommaTail && (afterHasCue || hasLaterDialogue))
      || (startsLine && (!text.slice(afterStart).trim() || afterHasCue))
    if (!spoken) continue
    if (match.index > end) parts.push({ text: text.slice(end, match.index), speech: false })
    parts.push({ text: match[0], speech: true })
    end = match.index + match[0].length
  }
  if (end === 0 && pushActionColonSplit(text, parts)) return parts
  if (end < text.length) {
    const rest = text.slice(end)
    if (end === 0) parts.push({ text: rest, speech: false })
    else parts.push({ text: rest, speech: false })
  }
  return parts
}

// Most narration is BMP text. Count only when a surrogate pair can change the result.
function fitsCodePoints(text, limit) {
  if (text.length <= limit) return true
  if (text.length > limit * 2 || !/[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(text)) return false
  let count = 0
  for (const _ of text) if (++count > limit) return false
  return true
}

function* sentenceTexts(text) {
  for (const sentence of sentences.segment(text)) yield sentence.segment
}

export function* iterateChapterSegments(text, removed = [], version = SEGMENT_VERSION) {
  if (version === 1) {
    yield* legacySegments(text, removed)
    return
  }
  const v3 = version === SEGMENT_VERSION_CAST
  const hidden = new Set(removed)
  let id = 0
  for (const line of iterateSourceLines(text)) {
    if (!line.text.trim() || hidden.has(line.id)) continue
    let start = line.start
    let last
    let lastSpeech = false
    let lastMonologue = false
    const spans = v3 ? speechSpansV3(line.text) : speechSpans(line.text)
    for (const span of spans) {
      const hasMonologue = v3 && !span.speech && innerMonologueCue.test(span.text)
      // A short narration span starting with content would merge all its
      // sentences into one part. It starts a line or follows dialogue.
      const fitsNarration = !hasMonologue && span.text.length <= 120 && /^\S/u.test(span.text)
      const units = span.speech || fitsNarration ? [span.text] : sentenceTexts(span.text)
      for (const unit of units) {
        const unitMonologue = v3 && !span.speech && innerMonologueCue.test(unit)
        for (const text of splitLong(unit)) {
          const end = start + text.length
          if (last && !span.speech && !lastSpeech && !unitMonologue && !lastMonologue && last.end === start && fitsCodePoints(last.text + text, 120)) {
            last.end = end
            last.text += text
          } else if (text.trim()) {
            if (last) yield last
            last = { id: id++, start, end, line: line.id, text }
          }
          lastSpeech = span.speech
          lastMonologue = unitMonologue
          start = end
        }
      }
    }
    if (last) yield last
  }
}

export function segmentChapter(text, removed, version) {
  return [...iterateChapterSegments(text, removed, version)]
}

// Shared by the editor and new synthesis jobs. Never join across paragraphs,
// deleted source ranges, speakers, emotion settings or voice directions.
// Inputs stay untouched. A missing direction equals another missing one.
export function groupSpeech(parts) {
  const groups = []
  for (const part of parts) {
    const next = { ...part, roleId: part.roleId ?? 'narrator', emotion: part.emotion ?? 'neutral', intensity: part.intensity ?? 0 }
    const last = groups.at(-1)
    if (last && last.line === next.line && last.end === next.start && !isSeparator(last.text) && !isSeparator(next.text)
      && last.roleId === next.roleId && last.emotion === next.emotion && last.intensity === next.intensity
      && (last.instruct || '') === (next.instruct || '')
      && [...(last.text + next.text)].length <= 180) {
      last.text += next.text
      if (typeof last.source === 'string' && typeof next.source === 'string') last.source += next.source
      if (last.manualLocked || next.manualLocked) last.manualLocked = true
      const isManual = x => Boolean(x.edited && x.autoGenerated !== true)
      if (isManual(last) || isManual(next)) {
        last.edited = true
        delete last.autoGenerated
      } else if (last.edited || next.edited) {
        last.edited = true
        last.autoGenerated = true
      } else {
        delete last.edited
        delete last.autoGenerated
      }
      last.end = next.end
      last.sourceIds.push(next.id)
    } else groups.push({ ...next, sourceIds: [next.id] })
  }
  return groups
}
