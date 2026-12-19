import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { resolvePluginModel } from '../editorial.mjs'
import { chapterExcerptAt, contextAt } from './chapters.mjs'
import { createLayout, normalizeDraft, resolveLayout, splitLayoutByChars, summary } from './layout.mjs'
import { runReview, REVIEW_VERSION } from './review.mjs'

export const IMPORT_LIMIT = 50 * 1024 ** 2
const idPattern = /^[0-9a-f-]{36}$/u

async function waitForImport(start, signal) {
  if (!signal) return start()
  signal.throwIfAborted()
  let abort
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      Promise.resolve(start()).then(resolve, reject)
    })
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export async function collectBytes(body, limit, signal) {
  signal?.throwIfAborted()
  const asyncIterator = body?.[Symbol.asyncIterator]?.()
  const iterator = asyncIterator ?? body?.[Symbol.iterator]?.()
  if (!iterator) throw new Error('INVALID_INPUT')
  const chunks = []
  let size = 0
  let done = false
  try {
    for (;;) {
      const step = await waitForImport(() => iterator.next(), signal)
      signal?.throwIfAborted()
      if (step.done) { done = true; break }
      const bytes = asyncIterator ? step.value : await waitForImport(() => step.value, signal)
      signal?.throwIfAborted()
      size += bytes.byteLength
      if (size > limit) throw new Error('IMPORT_TOO_LARGE')
      chunks.push(bytes)
    }
    return Buffer.concat(chunks, size)
  } finally {
    // Closing an async iterator can wait for the same stalled read. The
    // abandoned iterator has no access to the library or the collected bytes.
    if (!done) void Promise.resolve().then(() => iterator.return?.()).catch(() => {})
  }
}

function parseInWorker(input, signal, workers, timeoutMs, workerURL) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const worker = new Worker(workerURL, { env: {} })
    workers?.add(worker)
    let settled = false
    let timer = null
    const finish = (fn) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      workers?.delete(worker)
      fn()
    }
    const abort = () => { void worker.terminate(); finish(() => reject(signal.reason)) }
    signal?.addEventListener('abort', abort, { once: true })
    timer = setTimeout(() => { void worker.terminate(); finish(() => reject(new Error('IMPORT_FAILED'))) }, timeoutMs)
    timer.unref?.()
    worker.once('error', () => { void worker.terminate(); finish(() => reject(new Error('IMPORT_FAILED'))) })
    worker.once('exit', () => { setImmediate(() => finish(() => reject(new Error('IMPORT_FAILED')))) })
    worker.once('message', ({ value, error }) => { finish(() => error ? reject(new Error(error)) : resolve(value)) })
    worker.postMessage(input)
  })
}

export function createImportService(library, root, llm, options = {}) {
  const rawRoot = join(root, 'import-source')
  const roundMs = Number.isFinite(options.roundMs) ? options.roundMs : undefined
  const shutdown = new AbortController()
  let running = false
  let closed = false
  let finished = Promise.resolve()
  let activeReview = null
  const settleMs = options.settleMs ?? 5_000
  const parseTimeoutMs = options.parseTimeoutMs ?? 600_000
  const workerURL = options.workerURL ?? new URL('./import-worker.mjs', import.meta.url)
  const reviewFor = (id, session) => activeReview?.id === id && activeReview.session === session ? activeReview : null
  // Parser workers in flight, terminated when the plugin shuts down so none keeps
  // running against a closed library.
  const workers = new Set()
  const importSignal = caller => caller ? AbortSignal.any([caller, shutdown.signal]) : shutdown.signal
  const rawPath = id => join(rawRoot, id + '.txt')
  const keepRaw = format => ['txt', 'md', 'html'].includes(format)
  async function exclusive(fn) {
    if (closed) throw new Error('PLUGIN_STOPPED')
    if (running) throw new Error('IMPORT_RUNNING')
    running = true
    const task = (async () => {
      try { return await fn() }
      finally { running = false }
    })()
    finished = task.then(() => {}, () => {})
    return task
  }
  async function find(id, session) {
    if (!idPattern.test(id)) throw new Error('IMPORT_NOT_FOUND')
    const row = await library.import(id)
    if (!row || row.session !== session) throw new Error('IMPORT_NOT_FOUND')
    return normalizeDraft(row.payload, session)
  }
  function validate(data) {
    if (!data.chapters.length) throw new Error('CHAPTER_EMPTY')
    if (data.chapters.length > 5000) throw new Error('IMPORT_TOO_MANY_CHAPTERS')
    return data
  }
  async function present(id, data, review) {
    const view = summary(id, data, review)
    const resolved = resolveLayout(data, review)
    const matchedBook = await library.findRelatedBook({
      fingerprint: data.fingerprint,
      title: resolved.title ?? data.title,
      chapters: resolved.chapters.map(({ title: chTitle, text: chText }) => ({ title: chTitle, text: chText })),
    })
    return { ...view, matchedBook }
  }
  async function analyze(id, session, selection, signal) {
    const linked = importSignal(signal)
    const data = await find(id, session)
    const selected = await waitForImport(() => resolvePluginModel(llm, selection, linked), linked)
    linked.throwIfAborted()
    const layout = data.layout
    const current = await library.importReview(layout.source)
    let version = current?.rev ?? 0
    if (!layout.candidates) {
      layout.candidates = await parseInWorker({ format: 'review', text: layout.text, cuts: layout.cuts, structure: layout.structure }, linked, workers, parseTimeoutMs, workerURL)
      linked.throwIfAborted()
      await library.saveImport(id, session, data)
    }
    const previous = await library.relatedImportReview(data.lineage, layout.source)
    const state = current?.state?.version === REVIEW_VERSION ? current.state : { spent: current?.state?.spent, requests: current?.state?.requests }
    const result = await runReview({
      text: layout.text, candidates: layout.candidates, state,
      previous: previous?.version === REVIEW_VERSION ? previous : undefined,
      llm, selection: selected, signal: linked, ...(roundMs === undefined ? {} : { roundMs }), gate: options.gate,
      async checkpoint(updated) {
        version = await library.saveImportReview(layout.source, data.lineage, version, updated)
      },
    })
    const view = summary(id, data, { state: result.state })
    const resolved = resolveLayout(data, { state: result.state })
    const matchedBook = await library.findRelatedBook({
      fingerprint: data.fingerprint,
      title: data.title,
      chapters: resolved.chapters.map(({ title: chTitle, text: chText }) => ({ title: chTitle, text: chText })),
    })
    const withBook = { ...view, matchedBook }
    if (result.partial) withBook.ai = { ...withBook.ai, partial: true }
    return withBook
  }
  return {
    // Drafts left neither imported nor discarded for 30 days.
    expire: before => exclusive(async () => {
      let removed = 0
      for (const { id } of await library.staleImports(before)) {
        await library.discardImport(id)
        await rm(rawPath(id), { force: true }).catch(() => {})
        removed++
      }
      return removed
    }),
    async dispose() {
      closed = true
      shutdown.abort(new Error('PLUGIN_STOPPED'))
      await finished
      await Promise.all([...workers].map(worker => worker.terminate()))
    },
    stage: (name, stream, session = null, signal) => exclusive(async () => {
      const linked = importSignal(signal)
      const ext = extname(name).slice(1).toLowerCase()
      const format = ext === 'markdown' ? 'md' : ext === 'htm' ? 'html' : ext
      if (!['epub', 'txt', 'pdf', 'md', 'html', 'docx'].includes(format)) throw new Error('IMPORT_TYPE_INVALID')
      const filename = basename(name.replaceAll('\\','/'))
      const title = basename(filename, extname(filename)).trim().slice(0, 180) || '未命名小说'
      if ((await library.imports(session)).length >= 20) throw new Error('IMPORT_PREVIEW_LIMIT')
      const bytes = await collectBytes(stream, IMPORT_LIMIT, linked)
      if (!bytes.length) throw new Error('CHAPTER_EMPTY')
      const id = randomUUID()
      const fingerprint = createHash('sha256').update(bytes).digest('hex')
      const data = validate(await parseInWorker({ bytes, title, format }, linked, workers, parseTimeoutMs, workerURL))
      linked.throwIfAborted()
      if (keepRaw(format)) {
        await mkdir(rawRoot, { recursive: true, mode: 0o700 })
        linked.throwIfAborted()
      }
      let saved = false
      try {
        if (keepRaw(format)) await writeFile(rawPath(id), bytes, { flag: 'wx', mode: 0o600, signal: linked })
        const draft = createLayout(data, fingerprint, filename, session)
        const review = await library.importReview(draft.layout.source)
        if (review?.state?.version === REVIEW_VERSION) {
          const { text, cuts, structure } = draft.layout
          draft.layout.candidates = await parseInWorker({ format: 'review', text, cuts, structure }, linked, workers, parseTimeoutMs, workerURL)
        }
        linked.throwIfAborted()
        await library.saveImport(id, session, draft)
        saved = true
        const view = summary(id, draft, review)
        const resolved = resolveLayout(draft, review)
        const matchedBook = await library.findRelatedBook({
          fingerprint: draft.fingerprint,
          title: draft.title,
          chapters: resolved.chapters.map(({ title: chTitle, text: chText }) => ({ title: chTitle, text: chText })),
        })
        return { ...view, matchedBook }
      } catch (error) {
        if (keepRaw(format)) {
          if (saved) {
            try { await library.discardImport(id) }
            catch (cleanup) {
              error.cleanup = cleanup.message ?? String(cleanup)
              throw error
            }
          }
          await rm(rawPath(id), { force: true }).catch(() => {})
        }
        throw error
      }
    }),
    // Where an import stands, for the cards that offered it: still a
    // draft, published (the book keeps the import's id or append target), or gone.
    async state(id, session = null) {
      if (!idPattern.test(id)) throw new Error('IMPORT_NOT_FOUND')
      const row = await library.import(id)
      if (row && row.session === session) return { state: 'pending' }
      const published = await library.publishedImport(id, session)
      if (published) {
        const book = await library.shelfBook(published.book)
        return book ? { state: 'published', book: book.id, title: book.title } : { state: 'gone' }
      }
      return { state: 'gone' }
    },
    async preview(id, session = null, { settled = false, signal } = {}) {
      let data = await find(id, session)
      const active = settled && reviewFor(id, session)
      if (active) {
        const timeout = AbortSignal.timeout(settleMs)
        const caller = importSignal(signal)
        try { await waitForImport(() => active.done, AbortSignal.any([caller, timeout])) }
        catch (error) {
          caller.throwIfAborted()
          if (timeout.aborted) throw new Error('IMPORT_RUNNING')
          throw error
        }
        data = await find(id, session)
      }
      const review = await library.importReview(data.layout.source)
      if (settled) {
        signal?.throwIfAborted()
        if (reviewFor(id, session)) throw new Error('IMPORT_RUNNING')
      }
      const view = summary(id, data, review)
      const resolved = resolveLayout(data, review)
      const matchedBook = await library.findRelatedBook({
        fingerprint: data.fingerprint,
        title: data.title,
        chapters: resolved.chapters.map(({ title: chTitle, text: chText }) => ({ title: chTitle, text: chText })),
      })
      return { ...view, matchedBook }
    },
    async context(id, session, offset) {
      const data = await find(id, session)
      const review = await library.importReview(data.layout.source)
      const resolved = resolveLayout(data, review)
      const owner = resolved.chapters.find(ch => offset >= ch.offset && offset < ch.offset + ch.text.length)
      const bounds = owner ? { start: owner.offset, end: owner.offset + owner.text.length } : null
      return contextAt(data.layout.text, offset, bounds)
    },
    async chapterPreview(id, session, offset, maxChars = 500) {
      const data = await find(id, session)
      const review = await library.importReview(data.layout.source)
      const resolved = resolveLayout(data, review)
      const chapter = resolved.chapters.find(ch => ch.offset === offset)
      if (!chapter) throw new Error('INVALID_CHAPTER_BOUNDARY')
      const excerpt = chapterExcerptAt(data.layout.text, chapter.offset, chapter.offset + chapter.text.length, maxChars)
      return { ...excerpt, title: chapter.title, kind: chapter.kind, aux: chapter.aux, excluded: chapter.excluded }
    },
    renameBook: (id, session, { title, revision }) => exclusive(async () => {
      const clean = typeof title === 'string' ? title.trim() : ''
      if (!clean || clean.length > 180) throw new Error('INVALID_INPUT')
      const data = await find(id, session)
      const review = await library.importReview(data.layout.source)
      const current = resolveLayout(data, review)
      if (revision !== current.revision) throw new Error('VERSION_CONFLICT')
      data.title = clean
      data.layout.bookTitle = clean
      await library.saveImport(id, session, data)
      return present(id, data, review)
    }),
    renameChapter: (id, session, { offset, title, revision }) => exclusive(async () => {
      const clean = typeof title === 'string' ? title.trim() : ''
      if (!Number.isInteger(offset) || offset < 0 || !clean || clean.length > 180) throw new Error('INVALID_INPUT')
      const data = await find(id, session)
      const review = await library.importReview(data.layout.source)
      const current = resolveLayout(data, review)
      if (revision !== current.revision) throw new Error('VERSION_CONFLICT')
      if (!current.chapters.some(ch => ch.offset === offset)) throw new Error('INVALID_CHAPTER_BOUNDARY')
      data.layout.titles = { ...(data.layout.titles ?? {}), [offset]: clean }
      await library.saveImport(id, session, data)
      return present(id, data, review)
    }),
    toggleExclude: (id, session, { offset, offsets, excluded, revision }) => exclusive(async () => {
      if (typeof excluded !== 'boolean') throw new Error('INVALID_INPUT')
      const list = Array.isArray(offsets) ? offsets : (offset != null ? [offset] : [])
      if (!list.length || list.length > 5000 || list.some(o => !Number.isInteger(o) || o < 0)) throw new Error('INVALID_INPUT')
      const data = await find(id, session)
      const review = await library.importReview(data.layout.source)
      const current = resolveLayout(data, review)
      if (revision !== current.revision) throw new Error('VERSION_CONFLICT')
      const validOffsets = new Set(current.chapters.map(ch => ch.offset))
      for (const item of list) {
        if (!validOffsets.has(item)) throw new Error('INVALID_CHAPTER_BOUNDARY')
      }
      const nextExcluded = { ...(data.layout.excluded ?? {}) }
      for (const item of list) nextExcluded[item] = excluded
      data.layout.excluded = nextExcluded
      await library.saveImport(id, session, data)
      return present(id, data, review)
    }),
    splitByChars: (id, session, { targetChars, chapterOffset, revision }) => exclusive(async () => {
      const data = await find(id, session)
      const review = await library.importReview(data.layout.source)
      const current = resolveLayout(data, review)
      if (revision !== current.revision) throw new Error('VERSION_CONFLICT')
      const parsedTarget = targetChars == null ? 5000 : Number(targetChars)
      if (!Number.isFinite(parsedTarget) || parsedTarget < 1000 || parsedTarget > 50_000) throw new Error('INVALID_INPUT')
      if (chapterOffset != null && (!Number.isInteger(chapterOffset) || chapterOffset < 0)) throw new Error('INVALID_CHAPTER_BOUNDARY')
      splitLayoutByChars(data, review, { targetChars: parsedTarget, chapterOffset: chapterOffset ?? null })
      validate(resolveLayout(data, review))
      await library.saveImport(id, session, data)
      return present(id, data, review)
    }),
    analyze(id, session, selection, signal) {
      const owner = { id, session, done: null }
      const task = exclusive(() => {
        activeReview = owner
        return analyze(id, session, selection, signal)
      })
      const clear = () => { if (activeReview === owner) activeReview = null }
      owner.done = task.then(clear, clear)
      return task
    },
    changeCut: (id, session, { from, to, revision }) => exclusive(async () => {
      const data = await find(id, session)
      const { layout } = data
      const review = await library.importReview(layout.source)
      const current = resolveLayout(data, review)
      if (revision !== current.revision) throw new Error('VERSION_CONFLICT')
      if (from == null && to == null) throw new Error('INVALID_CHAPTER_BOUNDARY')
      if (from != null) {
        if (!Number.isInteger(from) || from <= 0 || (!current.active.has(from) && !current.suggestions.some(item => item.offset === from))) {
          throw new Error('INVALID_CHAPTER_BOUNDARY')
        }
        layout.manual[from] = false
      }
      if (to != null) {
        if (to === 0 || (to !== from && current.active.has(to))) throw new Error('INVALID_CHAPTER_BOUNDARY')
        contextAt(layout.text, to)
        const existing = current.suggestions.find(item => item.offset === to) ?? current.active.get(from)
        layout.manual[to] = { offset: to, title: existing?.title ?? '', kind: 'manual' }
      }
      validate(resolveLayout(data, review))
      await library.saveImport(id, session, data)
      const saved = summary(id, data, review)
      const resolved = resolveLayout(data, review)
      const matchedBook = await library.findRelatedBook({
        fingerprint: data.fingerprint,
        title: data.title,
        chapters: resolved.chapters.map(({ title: chTitle, text: chText }) => ({ title: chTitle, text: chText })),
      })
      return { ...saved, matchedBook }
    }),
    reparse: (id, session, { encoding, split }, signal) => exclusive(async () => {
      const linked = importSignal(signal)
      const old = await find(id, session)
      if (!['txt', 'md', 'html'].includes(old.format)) throw new Error('IMPORT_TYPE_INVALID')
      const bytes = await readFile(rawPath(id), { signal: linked })
      const effectiveTitle = typeof old.layout.bookTitle === 'string' && old.layout.bookTitle.trim() ? old.layout.bookTitle.trim() : old.title
      const data = validate(await parseInWorker({ bytes, title: effectiveTitle, format: old.format, encoding, split }, linked, workers, parseTimeoutMs, workerURL))
      linked.throwIfAborted()
      const draft = createLayout(data, old.fingerprint, old.filename, session)
      if (old.layout.bookTitle) draft.layout.bookTitle = old.layout.bookTitle
      if (draft.layout.source === old.layout.source) {
        draft.layout.manual = old.layout.manual
        if (old.layout.titles) draft.layout.titles = old.layout.titles
        if (old.layout.excluded) draft.layout.excluded = old.layout.excluded
        if (draft.split === old.split) draft.layout.candidates = old.layout.candidates
      }
      await library.saveImport(id, session, draft)
      const review = await library.importReview(draft.layout.source)
      return present(id, draft, review)
    }),
    publish: (id, session, selection, duplicate, revision, appendToBook) => exclusive(async () => {
      const published = await library.publishedImport(id, session)
      if (published) return { id: published.book }
      const data = await find(id, session)
      const resolved = validate(resolveLayout(data, await library.importReview(data.layout.source)))
      if (revision !== undefined && revision !== resolved.revision) throw new Error('VERSION_CONFLICT')
      const ordinals = selection ?? resolved.chapters.map((_, index) => index)
      if (!Array.isArray(ordinals) || !ordinals.length || ordinals.some(index => !Number.isInteger(index) || !resolved.chapters[index])) throw new Error('INVALID_INPUT')
      const uniqueOrdinals = [...new Set(ordinals)].sort((a, b) => a - b)
      const result = appendToBook
        ? await library.mergeBookChapters({ id, session, targetBook: appendToBook, chapters: uniqueOrdinals.map(i => resolved.chapters[i]) })
        : await library.publishImport(id, session, { ...data, title: resolved.title, chapters: resolved.chapters }, uniqueOrdinals, duplicate === true)
      if (result.id && keepRaw(data.format)) await rm(rawPath(id), { force: true }).catch(() => {})
      return result
    }),
    discard: (id, session) => exclusive(async () => {
      const data = await find(id, session)
      await library.discardImport(id)
      if (keepRaw(data.format)) await rm(rawPath(id), { force: true }).catch(() => {})
    }),
  }
}
