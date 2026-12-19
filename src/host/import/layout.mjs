import { createHash } from 'node:crypto'
import { modelUsageTotals } from '../model-usage.mjs'
import { computeCharSplitCuts, detectAuxChapters, materializeChapters, normalizeCuts } from './chapters.mjs'
import { projectReview, reviewBudget, REVIEW_REQUEST_LIMIT, REVIEW_VERSION } from './review.mjs'

const digest = value => createHash('sha256').update(value).digest('hex')

export function createLayout(parsed, fingerprint, filename, session) {
  const { chapters, cuts, structure, ...meta } = parsed
  const text = chapters.map(chapter => chapter.text).join('')
  return { ...meta, fingerprint, filename, lineage: digest([session ?? '', meta.format, filename.normalize('NFKC').toLowerCase()].join('\0')),
    layout: { text, source: digest(text), cuts, structure, manual: {} } }
}

export function normalizeDraft(data, session) {
  if (data.layout) return data
  let offset = 0
  const cuts = data.chapters.map(chapter => {
    const cut = { offset, title: chapter.title, kind: 'local' }
    offset += chapter.text.length
    return cut
  })
  // Earlier EPUB drafts stored each resource independently without a line break between resources.
  const chapters = data.chapters.map((chapter, index) => ({
    ...chapter, text: data.format === 'epub' && index < data.chapters.length - 1 ? chapter.text + '\n' : chapter.text,
  }))
  if (data.format === 'epub') cuts.forEach((cut, index) => { cut.offset += index })
  const ext = { txt: 'txt', pdf: 'pdf', md: 'md', docx: 'docx', html: 'html', epub: 'epub' }[data.format] ?? 'epub'
  return createLayout({ ...data, chapters, cuts, structure: {} }, data.fingerprint, data.title + '.' + ext, session)
}

export function resolveLayout(data, review) {
  const { text, cuts, manual, candidates } = data.layout
  const selectedCuts = data.layout.structure?.policyVersion ? normalizeCuts(text, cuts) : cuts
  const active = new Map(selectedCuts.map(cut => [cut.offset, cut]))
  const usedReview = review?.state?.version === REVIEW_VERSION ? review.state : null
  const suggestions = []
  if (candidates && usedReview) {
    for (const candidate of projectReview(text, candidates, usedReview)) {
      if (candidate.kind === 'learned') {
        if (active.size < 4999 && !active.has(candidate.offset)) active.set(candidate.offset, candidate)
      } else if (candidate.offset > 0 && !active.has(candidate.offset) && !Object.hasOwn(manual, candidate.offset)) {
        suggestions.push(candidate)
      }
    }
  }
  for (const [key, override] of Object.entries(manual)) {
    const offset = Number(key)
    if (override) active.set(offset, override)
    else active.delete(offset)
  }
  const effectiveTitle = typeof data.layout.bookTitle === 'string' && data.layout.bookTitle.trim()
    ? data.layout.bookTitle.trim()
    : data.title
  const titles = data.layout.titles && typeof data.layout.titles === 'object' ? data.layout.titles : {}
  const excludedMap = data.layout.excluded && typeof data.layout.excluded === 'object' ? data.layout.excluded : {}
  const rawChapters = materializeChapters(text, [...active.values()], effectiveTitle).map(chapter => {
    const customTitle = typeof titles[chapter.offset] === 'string' && titles[chapter.offset].trim()
      ? titles[chapter.offset].trim()
      : chapter.title
    return customTitle === chapter.title ? chapter : { ...chapter, title: customTitle }
  })
  const auxSet = detectAuxChapters(rawChapters)
  const chapters = rawChapters.map(chapter => {
    const aux = auxSet.has(chapter.offset)
    const excluded = Object.hasOwn(excludedMap, chapter.offset) ? Boolean(excludedMap[chapter.offset]) : aux
    return { ...chapter, aux, excluded }
  })
  const revision = digest(
    data.layout.source + '\0' + effectiveTitle +
    JSON.stringify(chapters.map(({ offset, title, kind }) => [offset, title, kind])) +
    JSON.stringify(chapters.map(chapter => chapter.excluded ? 1 : 0)),
  )
  const requests = review?.state?.requests ?? 0
  const tokens = modelUsageTotals(usedReview?.tokens, requests)
  return {
    chapters, revision, suggestions, active, title: effectiveTitle,
    ai: {
      budget: reviewBudget(text), spent: review?.state?.spent ?? 0,
      requests, requestLimit: REVIEW_REQUEST_LIMIT, ...(tokens ? { tokens } : {}),
    },
  }
}

export function splitLayoutByChars(data, review, { targetChars = 5000, chapterOffset = null } = {}) {
  const current = resolveLayout(data, review)
  const threshold = Math.round(Math.max(1000, Math.min(50_000, Number(targetChars) || 5000)) * 1.15)
  let targets
  if (chapterOffset != null) {
    const found = current.chapters.find(chapter => chapter.offset === chapterOffset)
    if (!found) throw new Error('INVALID_CHAPTER_BOUNDARY')
    targets = [found]
  } else {
    targets = current.chapters.filter(chapter => chapter.text.length > threshold)
  }
  if (!targets.length) return { added: 0 }
  const manual = data.layout.manual ?? (data.layout.manual = {})
  const collected = []
  for (const chapter of targets) {
    const cuts = computeCharSplitCuts(data.layout.text, chapter.offset, chapter.offset + chapter.text.length, targetChars)
    for (let i = 0; i < cuts.length; i++) {
      const cutOffset = cuts[i]
      if (!current.active.has(cutOffset)) {
        collected.push({ offset: cutOffset, seq: i + 2 })
      }
    }
  }
  if (!collected.length) return { added: 0 }
  if (current.chapters.length + collected.length > 5000) throw new Error('IMPORT_TOO_MANY_CHAPTERS')
  for (const { offset, seq } of collected) {
    manual[offset] = { offset, title: `第 ${seq} 节`, kind: 'manual' }
  }
  return { added: collected.length }
}

export function summary(id, data, review) {
  const { chapters, suggestions, revision, ai, title } = resolveLayout(data, review)
  const sampleStart = data.layout.structure?.sampleOffset
  const sample = sampleStart === undefined ? chapters[0]?.text.slice(0, 450) ?? ''
    : data.layout.text.slice(sampleStart, sampleStart + 450)
  return {
    id, title, format: data.format, encoding: data.encoding, split: data.split, revision, suggestions, ai,
    chapters: chapters.map(({ title: chTitle, text, offset, kind, aux, excluded }) => ({
      title: chTitle, count: text.length, offset, kind, aux, excluded,
    })),
    splitCount: chapters.filter(chapter => chapter.splitHead).length,
    warnings: data.warnings, sample,
  }
}
