import { translate as t } from '../i18n/locale.mjs'
import { isPreviewReady, isReplacementReady } from '../../domain/version-states.mjs'
import { post, url } from '../api.mjs'
import { DEFAULT_LOUDNESS_TARGET } from '../../domain/production.mjs'

// Extra silence before the first part of a new paragraph. Sentences inside a
// paragraph follow each other without a gap.
export const PARAGRAPH_PAUSE_MS = 280
export const SLEEP_MINUTES = [15, 30, 60]
export const SINGLE_ELEMENT_AUDIO = true
const FADE_MS = 3000
const FADE_STEPS = 30

// audio / spare: two elements alternate so the next part is already loaded when
// the current one ends. A caller that injects only `audio` (the unit tests)
// gets the single-element behavior. Elements keep their default
// preservesPitch, which is why playback does not use Web Audio.
function storedVolume(storage) {
  try {
    const raw = storage?.getItem?.('lv-volume')
    if (raw === null || raw === undefined || String(raw).trim() === '') return 1
    const value = Number(raw)
    if (Number.isFinite(value) && value >= 0 && value <= 1) return value
  } catch { /* storage can be blocked */ }
  return 1
}

export function isMobileWebKit(ua = typeof navigator !== 'undefined' ? navigator.userAgent : '') {
  const text = String(ua ?? '')
  if (!text || /Electron/i.test(text)) return false
  if (/(?:iPhone|iPad|iPod)/i.test(text)) return true
  return /Macintosh/i.test(text) && /Safari/i.test(text) && !/Chrome|Chromium|Edg/i.test(text)
    && typeof navigator !== 'undefined' && Number(navigator.maxTouchPoints) > 1
}

export function createPlayerController({
  audio, spare, save = value => post('playback/save', value, true),
  getPreferences = () => ({ paragraphPause: true }),
  mediaSession = globalThis.navigator?.mediaSession,
  storage = globalThis.localStorage,
  singleElement,
  fetchImpl = globalThis.fetch,
  createObjectURL = globalThis.URL?.createObjectURL?.bind(globalThis.URL),
  revokeObjectURL = globalThis.URL?.revokeObjectURL?.bind(globalThis.URL),
} = {}) {
  const useSingleBlob = singleElement === true || (SINGLE_ELEMENT_AUDIO && singleElement === undefined && audio === undefined && spare === undefined && isMobileWebKit())
  let active = audio ?? new Audio()
  let standby = useSingleBlob ? null : (spare !== undefined ? spare : (audio ? null : new Audio()))
  const elements = [active, standby].filter(Boolean)
  let state = { chapter: null, book: null, title: '', bookTitle: '', job: null, nextId: null, segments: [], roleNames: {}, n: 0, offset: 0, rate: 1, volume: storedVolume(storage), phase: 'idle', sleep: null, swapped: '', pendingSwap: false, autoResuming: false, partialJob: false, skippedParts: 0, blockedPart: null, autoplayBlocked: false }
  const rolesRecord = (roles, fallback) => Array.isArray(roles)
    ? Object.fromEntries(roles.filter(r => r?.id).map(r => [r.id, r.name ?? '']))
    : (fallback ?? {})
  let source = ''
  let audioEpoch = 0
  let explicitLn = false
  let standbySource = ''
  let activeBlobUrl = ''
  let preloaded = null
  let preloadAbort = null
  let intent = false
  let request = 0
  let persisted = 0
  let seekOffset = 0
  let previewStop
  let endedNotified = false
  let manualSeek = false
  // The last part ended while the job was still adding parts (scripting and
  // synthesis overlap): the player waits past the end instead of ending.
  let overrun = false
  let pendingSwap = null
  let swappedTimer = null
  let pauseTimer = null
  let sleepTimer = null
  let fadeTimer = null
  let loopRange = null
  let switchBarrierSeq = 0
  const saves = new Map()
  const switchTickets = new Map()
  const listeners = new Set()
  const endedListeners = new Set()

  function clearSwappedTimer() {
    if (swappedTimer !== null) {
      clearTimeout(swappedTimer)
      swappedTimer = null
    }
  }

  function scheduleSwappedClear() {
    clearSwappedTimer()
    swappedTimer = setTimeout(() => {
      swappedTimer = null
      if (state.swapped) publish({ swapped: '' })
    }, 4000)
  }

  function publish(update) {
    state = { ...state, ...update }
    if (Object.hasOwn(update, 'swapped')) {
      if (update.swapped) scheduleSwappedClear()
      else clearSwappedTimer()
    }
    if (update.phase !== undefined) {
      sessionCall(session => {
        session.playbackState = state.phase === 'playing' || state.phase === 'buffering' ? 'playing' : state.phase === 'paused' ? 'paused' : 'none'
      })
    }
    for (const listener of listeners) listener()
  }

  function saveState(record, update) {
    if (state.chapter === record.chapter) publish(update)
  }

  // A failed bookmark stays retryable until it is saved: a later routine position
  // save must not clear it (it only supersedes a failed routine save).
  function drain(record) {
    if (record.disposed || record.running || !record.queue.length || record.conflict) return
    const item = record.queue.shift()
    record.running = true
    function done(result, error) {
      record.running = false
      if (record.disposed) return
      if (error) {
        if (!record.failed?.bookmark || item.bookmark) record.failed = item
        if (error.message === 'PLAYBACK_CONFLICT') {
          record.conflict = true
          record.queue.length = 0
        }
        saveState(record, { saveMessage: error.message === 'PLAYBACK_CONFLICT' ? '播放进度已在其他窗口更新。请重新打开本章。' :
          item.bookmark ? '书签保存失败，可重试。' : '播放位置尚未保存，可重试。', saveFailed: true })
      } else {
        record.revision = result?.revision ?? record.revision
        if (record.failed === item || (record.failed && !record.failed.bookmark) || item.bookmark) record.failed = null
        if (item.bookmark) saveState(record, { saveMessage: '书签已保存', saveFailed: false })
        else if (state.chapter === record.chapter && state.saveFailed && !record.failed) saveState(record, { saveMessage: '', saveFailed: false })
      }
      drain(record)
    }
    try {
      const result = save({ ...item, expectedRevision: record.revision })
      if (result?.then) result.then(value => done(value), error => done(null, error))
      else done(result)
    } catch (error) { done(null, error) }
  }

  function persist(bookmark = false) {
    const { chapter, job, n, offset, rate, volume } = state
    if (!chapter || !job) return
    persisted = Date.now()
    const record = saves.get(chapter)
    if (!record || record.conflict) return
    const start = state.segments[n]?.start
    const snapshot = { chapter, job, n, offset, rate, volume, bookmark, ...(Number.isSafeInteger(start) ? { start } : {}) }
    if (record.awaitingBind && !bookmark) return
    if (record.awaitingBind) snapshot.bookmarkOnly = true
    if (record.hold) {
      if (bookmark) record.deferredBookmark = snapshot
      return
    }
    if (bookmark) {
      const first = record.queue.findIndex(item => item.bookmark)
      if (first !== -1) record.queue.splice(first, 1)
    } else if (record.queue.at(-1)?.bookmark === false) record.queue.pop()
    record.queue.push(snapshot)
    drain(record)
  }

  const segmentUrl = (n, seg = state.segments[n]) => {
    const k = seg?.k ? seg.k : undefined
    const ln = getPreferences?.()?.audioDsp?.loudnessTarget ?? DEFAULT_LOUDNESS_TARGET
    return url('media/segment', {
      job: state.job,
      n,
      ...(k ? { k } : {}),
      ...(explicitLn || ln !== DEFAULT_LOUDNESS_TARGET ? { ln } : {}),
      ...(audioEpoch ? { v: audioEpoch } : {}),
    })
  }

  function clearPause() {
    if (pauseTimer !== null) clearTimeout(pauseTimer)
    pauseTimer = null
  }

  function nearestPartIndex(media, start) {
    if (!Array.isArray(media) || !media.length) return 0
    if (!Number.isSafeInteger(start)) return 0
    const direct = media.findIndex(part => Number.isSafeInteger(part.end) && part.end > start)
    if (direct >= 0) return direct
    const preceding = media.findLastIndex(part => Number.isSafeInteger(part.start) && part.start <= start)
    if (preceding >= 0) return preceding
    return Math.max(0, media.length - 1)
  }
  const partIndex = (media, start) => nearestPartIndex(media, start)
  function playbackReady(chapter, allowPartial = false) {
    if (allowPartial) return isPreviewReady(chapter) && chapter?.playbackJob?.state !== 'running' && chapter?.playbackJob?.state !== 'queued' && !chapter?.playbackJob?.open
    return isReplacementReady(chapter)
  }
  function countMixEngines(chapter) {
    const media = chapter?.media ?? []
    const fallback = chapter?.playbackJob?.engine ?? ''
    const seen = new Set()
    for (const part of media) {
      const eng = typeof part?.engine === 'string' && part.engine ? part.engine : fallback
      if (eng) seen.add(eng)
    }
    return seen.size
  }
  function keptSegments(media, chapterId) {
    if (state.chapter !== chapterId || !Array.isArray(media)) return media
    const byK = new Map()
    const byInstance = new Map()
    ;(state.segments ?? []).forEach((part, n) => {
      if (!part) return
      if (part.k && typeof part.text === 'string') byK.set(part.k, part.text)
      if (part.text !== undefined || part.source !== undefined || part.engine !== undefined || part.roleId !== undefined) {
        byInstance.set(`${n}:${part.id ?? ''}:${part.k ?? ''}`, part)
      }
    })
    return media.map((part, n) => {
      const savedInst = part ? byInstance.get(`${n}:${part.id ?? ''}:${part.k ?? ''}`) : undefined
      const savedText = part?.text === undefined && part?.k && byK.has(part.k) ? byK.get(part.k) : savedInst?.text
      const source = part?.source === undefined ? savedInst?.source : part.source
      const engine = part?.engine === undefined ? savedInst?.engine : part.engine
      const roleId = part?.roleId === undefined ? savedInst?.roleId : part.roleId
      if (savedText === part?.text && source === part?.source && engine === part?.engine && roleId === part?.roleId) return part
      return {
        ...part,
        ...(part?.text === undefined && savedText !== undefined ? { text: savedText } : {}),
        ...(part?.source === undefined && source !== undefined ? { source } : {}),
        ...(part?.engine === undefined && engine !== undefined ? { engine } : {}),
        ...(part?.roleId === undefined && roleId !== undefined ? { roleId } : {}),
      }
    })
  }
  function swapTo(chapter, at, wasPlaying, { smoothOffset = false, invalidate = false, pausedPhase = false, targetOffset = null } = {}) {
    pendingSwap = null
    if (invalidate) audioEpoch++
    const job = chapter.playbackJob?.id ?? null
    const jobState = chapter.playbackJob?.state
    const finished = wasPlaying && Number.isSafeInteger(at) && !(chapter.media ?? []).some(part => Number.isSafeInteger(part.end) && part.end > at)
    suspend()
    source = ''
    clearStandby()
    revokeActiveBlob()
    const nextN = finished ? Math.max(0, (chapter.media?.length ?? 1) - 1) : nearestPartIndex(chapter.media, at)
    const seg = chapter.media?.[nextN]
    let nextOffset = 0
    if (!finished && Number.isFinite(targetOffset) && targetOffset > 0 && seg) {
      nextOffset = seg.seconds > 0
        ? Math.min(targetOffset, Math.max(0, seg.seconds - 0.05))
        : targetOffset
    } else if (smoothOffset && !finished && Number.isSafeInteger(at)) {
      if (seg && seg.seconds > 0 && Number.isSafeInteger(seg.start) && Number.isSafeInteger(seg.end) && seg.end > seg.start && at > seg.start && at < seg.end) {
        nextOffset = Math.min(Math.max(0, seg.seconds - 0.1), ((at - seg.start) / (seg.end - seg.start)) * seg.seconds)
      }
    }
    const mixedCount = countMixEngines(chapter)
    publish({
      chapter: chapter.id, title: chapter.title ?? '', bookTitle: chapter.bookTitle ?? '', job, nextId: chapter.nextId ?? null,
      segments: keptSegments(chapter.media, chapter.id), roleNames: rolesRecord(chapter.roles, state.roleNames),
      n: nextN, offset: nextOffset, phase: finished ? 'ended' : (pausedPhase && !wasPlaying ? 'paused' : 'idle'),
      settled: jobState !== 'running' && jobState !== 'queued',
      partialJob: jobState === 'partial',
      generationStopped: jobState === 'paused' || jobState === 'cancelled' || jobState === 'partial',
      autoResuming: jobState === 'paused' && Number.isFinite(chapter.playbackJob?.autoResume?.at),
      growing: false, stale: chapter.playbackStale, blockedPart: null, skippedParts: 0, pendingSwap: false,
      swapped: chapter.playbackStale ? '' : { engine: chapter.playbackJob?.engine ?? '', mode: chapter.playbackJob?.mode ?? '', ...(mixedCount > 1 ? { mixedCount } : {}) },
    })
    persist()
    if (finished) {
      const newLast = (chapter.media ?? []).at(-1)
      chapterEnded(newLast?.seconds)
      return
    }
    if (wasPlaying) { intent = true; start() }
  }
  function currentCharPosition() {
    const from = state.segments[state.n]
    let at = Number.isSafeInteger(from?.start) ? from.start : 0
    if (pauseTimer === null && from && Number.isSafeInteger(from.start) && Number.isSafeInteger(from.end) && from.end > from.start) {
      const dur = from.seconds || (Number.isFinite(active.duration) ? active.duration : 0)
      const frac = dur > 0 ? Math.max(0, Math.min(1, (state.offset || 0) / dur)) : 0
      at = from.start + Math.floor((from.end - from.start) * frac)
    }
    return at
  }
  function takeSwap() {
    const next = pendingSwap
    if (!next) return
    swapTo(next.chapter, next.at, true, { invalidate: Boolean(next.invalidate) })
  }
  function revokeActiveBlob() {
    if (!activeBlobUrl) return
    try { revokeObjectURL?.(activeBlobUrl) } catch { /* ignore revoke errors */ }
    activeBlobUrl = ''
  }
  function clearPreload() {
    if (preloadAbort) {
      preloadAbort.abort()
      preloadAbort = null
    }
    if (preloaded?.blobUrl) {
      try { revokeObjectURL?.(preloaded.blobUrl) } catch { /* ignore revoke errors */ }
    }
    preloaded = null
  }
  function applySource(target) {
    if (useSingleBlob && preloaded?.target === target && preloaded.blobUrl) {
      const nextBlob = preloaded.blobUrl
      preloaded = null
      const previousBlob = activeBlobUrl
      activeBlobUrl = nextBlob
      active.src = nextBlob
      if (previousBlob) {
        try { revokeObjectURL?.(previousBlob) } catch { /* ignore revoke errors */ }
      }
      return
    }
    revokeActiveBlob()
    active.src = target
  }
  function clearStandby() {
    standbySource = ''
    clearPreload()
    if (!standby) return
    standby.pause()
    standby.removeAttribute('src')
    standby.load?.()
  }

  // Load the next part into the idle element while the current one plays,
  // or preload a Blob ObjectURL in single-element mobile Safari mode.
  function preload() {
    if (!intent || !state.job || pauseTimer !== null) return
    const nextIndex = state.partialJob
      ? state.segments.findIndex((seg, index) => index > state.n && seg?.ready)
      : state.n + 1
    const next = nextIndex >= 0 ? state.segments[nextIndex] : null
    if (!next?.ready) return
    const target = segmentUrl(nextIndex)
    if (useSingleBlob) {
      if (preloaded?.target === target || preloadAbort?.target === target) return
      clearPreload()
      if (typeof fetchImpl !== 'function' || typeof createObjectURL !== 'function') return
      const controller = new AbortController()
      controller.target = target
      preloadAbort = controller
      Promise.resolve(fetchImpl(target, { cache: 'no-store', signal: controller.signal }))
        .then(response => (response?.ok ? response.blob() : null))
        .then(blob => {
          if (!blob || controller.signal.aborted || preloadAbort !== controller) return
          const blobUrl = createObjectURL(blob)
          if (controller.signal.aborted || preloadAbort !== controller) {
            try { revokeObjectURL?.(blobUrl) } catch {}
            return
          }
          preloadAbort = null
          preloaded = { target, blobUrl }
        })
        .catch(() => { if (preloadAbort === controller) preloadAbort = null })
      return
    }
    if (!standby) return
    if (standbySource === target) return
    standbySource = target
    standby.preload = 'auto'
    standby.src = target
    standby.load?.()
  }

  function suspend() {
    intent = false
    request++
    clearPause()
    active.pause()
  }

  function playActive() {
    const version = ++request
    active.defaultPlaybackRate = state.rate
    active.playbackRate = state.rate
    active.volume = state.volume
    endedNotified = false
    publish({ phase: 'playing', blockedPart: null })
    void Promise.resolve(active.play()).catch(err => {
      if (version === request && intent) {
        intent = false
        if (err?.name === 'NotAllowedError') publish({ phase: 'paused', autoplayBlocked: true })
        else publish({ phase: 'error' })
      }
    })
    preload()
  }

  function start() {
    if (!intent || !state.job) return
    const row = state.segments[state.n]
    // A stopped generation may leave the current segment without audio. Say so
    // instead of silently flipping back to paused.
    if (state.generationStopped && !row?.ready) {
      if (state.partialJob && !manualSeek) {
        const nextReady = state.segments.findIndex((seg, index) => index > state.n && seg?.ready)
        if (nextReady >= 0) {
          publish({ n: nextReady, offset: 0, skippedParts: (state.skippedParts || 0) + (nextReady - state.n), blockedPart: null })
          persist()
          start()
          return
        }
        if (state.segments.some(seg => seg?.ready)) {
          chapterEnded()
          return
        }
      }
      suspend()
      publish({ phase: 'blocked', blockedPart: { n: state.n, error: row?.error ?? null, engine: row?.engine ?? null } })
      return
    }
    if (!row) {
      // Waited past the end for parts that no longer come: the chapter ends now.
      if (overrun && !state.growing && state.segments.length) {
        overrun = false
        publish({ n: state.segments.length - 1 })
        chapterEnded()
        return
      }
      publish({ phase: state.settled && state.segments.length ? 'ended' : 'buffering' })
      if (state.phase === 'ended') intent = false
      return
    }
    overrun = false
    const ready = row.ready && (state.n > 0 || state.segments.length === 1 || state.segments[1]?.ready || state.settled)
    if (!ready) { publish({ phase: 'buffering' }); return }
    const next = segmentUrl(state.n)
    if (source === next && state.phase === 'playing') return
    if (next !== source) {
      source = next
      seekOffset = state.offset
      applySource(next)
    }
    playActive()
  }

  // Continue with state.n after a part ended. Swap to the preloaded element
  // when it holds exactly this part; otherwise load it the regular way.
  function advance() {
    pauseTimer = null
    if (pendingSwap) { takeSwap(); return }
    if (!intent) return
    const row = state.segments[state.n]
    const target = segmentUrl(state.n)
    if (useSingleBlob && preloaded?.target === target && row?.ready) {
      source = target
      const offset = state.offset
      seekOffset = offset
      applySource(target)
      playActive()
      return
    }
    if (standby && standbySource === target && row?.ready) {
      const previous = active
      active = standby
      standby = previous
      standbySource = ''
      source = target
      // A jump made during the paragraph pause already moved the offset into this
      // part. The preloaded element has its metadata, so apply it right away.
      const offset = state.offset
      seekOffset = 0
      if (offset > 0) {
        if (active.readyState >= 1 && Number.isFinite(active.duration)) active.currentTime = Math.min(offset, Math.max(0, active.duration - 0.05))
        else seekOffset = offset
      }
      playActive()
      return
    }
    publish({ phase: 'buffering' })
    start()
  }

  // Event handlers only listen to the element that is currently playing; the
  // standby element loads silently in the background.
  const fromActive = handler => event => { if (!event?.target || event.target === active) handler() }
  const onMetadata = () => {
    if (Number.isFinite(active.duration) && active.duration > 0) {
      if (seekOffset > 0) active.currentTime = Math.min(seekOffset, Math.max(0, active.duration - 0.05))
      seekOffset = 0
    }
  }
  const onWaiting = () => {
    if (source && intent && state.phase === 'playing') publish({ phase: 'buffering' })
  }
  const onPlaying = () => {
    if (source && intent && state.phase === 'buffering') publish({ phase: 'playing' })
  }
  const onTime = () => {
    if (!source || !intent || state.phase !== 'playing') return
    publish({ offset: active.currentTime })
    if (Date.now() - persisted > 4000) persist()
  }
  const onEnded = () => {
    if (pendingSwap) { takeSwap(); return }
    if (!source || !intent || state.phase !== 'playing') return
    if (loopRange && state.n >= loopRange.to && state.segments[loopRange.from]) {
      clearPause()
      request++
      active.pause()
      source = ''
      clearStandby()
      revokeActiveBlob()
      publish({ n: loopRange.from, offset: 0, phase: 'buffering' })
      start()
      persist()
      return
    }
    manualSeek = false
    let nextIndex = state.n + 1
    if (state.partialJob && nextIndex < state.segments.length && !state.segments[nextIndex]?.ready) {
      const nextReady = state.segments.findIndex((seg, index) => index >= nextIndex && seg?.ready)
      if (nextReady < 0) {
        chapterEnded()
        return
      }
      publish({ skippedParts: (state.skippedParts || 0) + (nextReady - nextIndex) })
      nextIndex = nextReady
    }
    const last = nextIndex >= state.segments.length
    if (last && state.growing) {
      if (state.generationStopped) {
        publish({ phase: 'blocked', blockedPart: { n: state.n, error: state.segments[state.n]?.error ?? null, engine: state.segments[state.n]?.engine ?? null } })
        return
      }
      overrun = true
      publish({ n: nextIndex, offset: 0, phase: 'buffering' })
      return
    }
    if (!last) {
      const prefs = getPreferences?.()
      const dsp = prefs?.audioDsp
      const prevSeg = state.segments[state.n]
      const nextSeg = state.segments[nextIndex]
      const paragraph = nextSeg?.para === true && prefs?.paragraphPause !== false
      let pauseMs = 0
      if (dsp) {
        if (dsp.lineGapMs > 0) pauseMs = Math.max(pauseMs, dsp.lineGapMs)
        if (dsp.speakerGapMs > 0 && prevSeg?.roleId !== nextSeg?.roleId) pauseMs = Math.max(pauseMs, dsp.speakerGapMs)
        if (dsp.paragraphGapMs > 0 && nextSeg?.para === true) pauseMs = Math.max(pauseMs, dsp.paragraphGapMs)
      }
      if (paragraph && !(dsp?.paragraphGapMs > 0)) {
        pauseMs = Math.max(pauseMs, PARAGRAPH_PAUSE_MS)
      }
      clearPause()
      // While pausing between paragraphs or custom gaps the player still counts as playing.
      if (pauseMs > 0 && !useSingleBlob) {
        pauseTimer = setTimeout(advance, pauseMs)
        publish({ n: nextIndex, offset: 0, phase: 'playing', blockedPart: null })
        persist()
      } else {
        publish({ n: nextIndex, offset: 0, phase: 'buffering', blockedPart: null })
        persist()
        advance()
      }
      return
    }
    chapterEnded()
  }
  function chapterEnded(overrideDuration) {
    const endDuration = Number.isFinite(overrideDuration) && overrideDuration >= 0
      ? overrideDuration
      : (active.duration || state.offset)
    publish({ offset: endDuration, phase: 'ended' })
    persist()
    intent = false
    if (endedNotified) return
    endedNotified = true
    // "Stop at the end of this chapter" consumes the chapter end, so the
    // workbench does not continue with the next chapter.
    if (state.sleep?.mode === 'chapter') {
      publish({ sleep: null })
      return
    }
    for (const listener of endedListeners) {
      try { listener({ chapter: state.chapter, job: state.job, nextId: state.nextId }) } catch { /* listeners must not break playback */ }
    }
  }
  const onError = () => {
    if (source && intent) { intent = false; clearPause(); publish({ phase: 'error' }) }
  }
  // A preload that fails must not be swapped in later; the part then loads the regular way.
  const onAnyError = event => {
    if (event?.target && event.target !== active) {
      if (event.target === standby) standbySource = ''
      return
    }
    onError()
  }
  const events = {
    loadedmetadata: fromActive(onMetadata),
    timeupdate: fromActive(onTime),
    waiting: fromActive(onWaiting),
    stalled: fromActive(onWaiting),
    playing: fromActive(onPlaying),
    ended: fromActive(onEnded),
    error: onAnyError,
  }
  for (const element of elements) for (const [key, listener] of Object.entries(events)) element.addEventListener(key, listener)

  function setVolume(level) {
    for (const element of elements) element.volume = level
  }

  let fadeStarted = false
  function clearSleep() {
    if (sleepTimer !== null) clearInterval(sleepTimer)
    if (fadeTimer !== null) clearInterval(fadeTimer)
    if (fadeTimer !== null) setVolume(state.volume)
    sleepTimer = null
    fadeTimer = null
    fadeStarted = false
  }

  function fadeOut() {
    if (fadeStarted) return
    fadeStarted = true
    let step = 0
    const restore = state.volume
    fadeTimer = setInterval(() => {
      step++
      setVolume(restore * Math.max(0, 1 - step / FADE_STEPS))
      if (step < FADE_STEPS) return
      clearInterval(fadeTimer)
      fadeTimer = null
      api.pause()
      setVolume(restore)
      publish({ sleep: null })
    }, FADE_MS / FADE_STEPS)
  }

  function sessionCall(fn) {
    if (!mediaSession) return
    try { fn(mediaSession) } catch { /* some hosts reject individual actions */ }
  }

  const sessionActions = ['play', 'pause', 'previoustrack', 'nexttrack']

  // A chapter saved at its very end would play for a moment and immediately
  // continue with the next chapter. Reopening it starts it over instead.
  function resumePoint(saved, media) {
    if (saved && !Number.isSafeInteger(saved.n) && Number.isSafeInteger(saved.start) && Array.isArray(media) && media.length) {
      return { n: partIndex(media, saved.start), offset: 0 }
    }
    const n = Math.min(saved?.n ?? 0, Math.max(0, media.length - 1))
    const offset = saved?.offset ?? 0
    const seconds = media[n]?.seconds || 0
    if (n === media.length - 1 && seconds > 0 && offset >= seconds - 0.1) return { n: 0, offset: 0 }
    return { n, offset }
  }

  const api = {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    getSnapshot: () => state,
    update(chapter, takeFocus = false, { immediateSwap = false, invalidate = false, allowSwap = false } = {}) {
      const job = chapter.playbackJob?.id ?? null
      const bound = saves.get(chapter.id)
      if (bound?.conflict && !takeFocus) return
      if (bound?.awaitingBind && !bound.hold) {
        if (!takeFocus) return
        // Reopen against an authoritative chapter before saving ordinary positions again.
        bound.awaitingBind = false
        bound.conflict = true
      }
      const jobState = chapter.playbackJob?.state
      const settled = jobState !== 'running' && jobState !== 'queued'
      const partialJob = jobState === 'partial'
      const generationStopped = jobState === 'paused' || jobState === 'cancelled' || partialJob
      const autoResuming = jobState === 'paused' && Number.isFinite(chapter.playbackJob?.autoResume?.at)
      // The job is still planning more parts (it scripts and synthesizes at once).
      const growing = chapter.playbackJob?.open === true
      if (allowSwap && state.chapter === chapter.id && state.job && job && state.job !== job && !takeFocus && playbackReady(chapter, immediateSwap && invalidate)) {
        const from = state.segments[state.n]
        if (immediateSwap || !intent) {
          let at = Number.isSafeInteger(from?.start) ? from.start : 0
          if (from && Number.isSafeInteger(from.start) && Number.isSafeInteger(from.end) && from.end > from.start && state.offset > 0) {
            const dur = from.seconds || (Number.isFinite(active.duration) ? active.duration : 0)
            const frac = dur > 0 ? Math.max(0, Math.min(1, (state.offset || 0) / dur)) : 0
            at = from.start + Math.floor((from.end - from.start) * frac)
          }
          swapTo(chapter, at, intent, { smoothOffset: Boolean(immediateSwap || (!intent && state.offset > 0)), invalidate, pausedPhase: !intent && state.phase === 'paused' })
        } else {
          pendingSwap = {
            chapter,
            at: Number.isSafeInteger(from?.end) ? from.end : from?.start,
            invalidate: Boolean(pendingSwap?.invalidate || invalidate),
          }
          if (!state.pendingSwap) publish({ pendingSwap: true })
        }
        return
      }
      if (state.chapter === chapter.id && state.job === job) {
        const record = saves.get(chapter.id)
        let position
        if (takeFocus && record?.conflict) {
          record.revision = chapter.playbackRev
          record.conflict = false
          record.failed = null
          suspend()
          source = ''
          clearStandby()
          revokeActiveBlob()
          const saved = chapter.playback?.job === job ? chapter.playback : null
          position = { ...resumePoint(saved, chapter.media), phase: 'idle' }
        } else if (!overrun && Array.isArray(chapter.media) && chapter.media.length && state.n >= chapter.media.length) {
          const prevStart = state.segments[state.n]?.start ?? state.segments.at(-1)?.start
          position = { n: nearestPartIndex(chapter.media, prevStart), offset: 0 }
        } else if (!overrun && Array.isArray(chapter.media) && chapter.media.length) {
          const curKey = state.segments[state.n]?.k
          if (curKey && chapter.media[state.n]?.k !== curKey) {
            const moved = chapter.media.findIndex(item => item?.k === curKey)
            if (moved >= 0 && moved !== state.n) position = { n: moved }
          }
        }
        publish({ title: chapter.title ?? state.title, nextId: chapter.nextId ?? null, segments: keptSegments(chapter.media, chapter.id), roleNames: rolesRecord(chapter.roles, state.roleNames), settled, partialJob, generationStopped, autoResuming, growing,
          stale: chapter.playbackStale, ...(takeFocus || state.chapter !== chapter.id ? { swapped: '' } : {}),
          ...position, ...(takeFocus && !record?.failed ? { saveMessage: '', saveFailed: false } : {}) })
        // blocked waits for audio that a stopped job could not make. Once the job
        // runs again or the part exists, hand the play button back (still no
        // automatic start).
        if (state.phase === 'blocked' && (!generationStopped || state.segments[state.n]?.ready)) publish({ phase: 'paused', blockedPart: null })
        if (state.phase === 'buffering') start()
        else if (state.phase === 'playing') preload()
        return
      }
      if (!takeFocus) return
      if (invalidate) audioEpoch++
      pendingSwap = null
      clearSwappedTimer()
      loopRange = null
      if (state.chapter) persist()
      previewStop?.()
      suspend()
      source = ''
      clearStandby()
      revokeActiveBlob()
      endedNotified = false
      manualSeek = false
      let record = saves.get(chapter.id)
      const unsaved = record ? ([...record.queue].reverse().find(item => item.job === job) ?? (record.failed?.job === job ? record.failed : null)) : null
      const saved = unsaved ?? (chapter.playback?.job === job ? chapter.playback : null)
      const sameChapterStart = state.chapter === chapter.id ? state.segments?.[state.n]?.start : undefined
      const placed = saved
        ? resumePoint(saved, chapter.media)
        : Number.isSafeInteger(chapter.playback?.start)
          ? { n: partIndex(chapter.media, chapter.playback.start), offset: 0 }
          : Number.isSafeInteger(sameChapterStart)
            ? { n: partIndex(chapter.media, sameChapterStart), offset: 0 }
            : resumePoint(null, chapter.media)
      if (chapter.id && (!record || record.conflict)) {
        record = { chapter: chapter.id, revision: chapter.playbackRev, queue: [] }
        saves.set(chapter.id, record)
      } else if (record && !record.conflict && !record.running && !record.queue.length) {
        record.revision = chapter.playbackRev
      }
      // "Stop at the end of this chapter" belongs to the chapter it was set on.
      if (state.sleep?.mode === 'chapter' && state.sleep.chapter !== chapter.id) publish({ sleep: null })
      publish({
        chapter: chapter.id, book: chapter.book ?? null, title: chapter.title, bookTitle: chapter.bookTitle ?? '', job, nextId: chapter.nextId ?? null, segments: keptSegments(chapter.media, chapter.id),
        roleNames: rolesRecord(chapter.roles, {}),
        ...placed,
        rate: saved?.rate ?? state.rate, volume: state.volume, phase: 'idle',
        settled, partialJob, generationStopped, autoResuming, growing, stale: chapter.playbackStale, swapped: '', pendingSwap: false, skippedParts: 0, blockedPart: null, saveMessage: '', saveFailed: Boolean(record?.failed),
      })
      overrun = false
      sessionCall(session => {
        if (typeof globalThis.MediaMetadata === 'function') {
          session.metadata = new globalThis.MediaMetadata({ title: chapter.title ?? '', artist: chapter.bookTitle ?? '', album: t('小说配音（LaiVox）') })
        }
      })
    },
    applyPendingSwapNow() {
      if (!pendingSwap) return false
      const next = pendingSwap
      const wasPlaying = intent
      swapTo(next.chapter, currentCharPosition(), wasPlaying, {
        smoothOffset: wasPlaying,
        pausedPhase: !wasPlaying,
        invalidate: Boolean(next.invalidate),
      })
      return true
    },
    toggle() {
      if (intent) {
        if (pendingSwap) {
          const next = pendingSwap
          swapTo(next.chapter, currentCharPosition(), false, {
            pausedPhase: true,
            invalidate: Boolean(next.invalidate),
          })
          return
        }
        suspend()
        publish({ phase: 'paused' })
        persist()
      } else this.play()
    },
    play() {
      if (intent || !state.job) return
      previewStop?.()
      // An element that failed does not pick a source again by itself: reload it.
      if (state.phase === 'error') source = ''
      if (state.autoplayBlocked) publish({ autoplayBlocked: false })
      if (state.phase === 'ended') {
        this.seek(0)
        manualSeek = false
      }
      intent = true
      start()
    },
    onEnded(callback) {
      endedListeners.add(callback)
      return () => { endedListeners.delete(callback) }
    },
    pause() {
      if (pendingSwap) {
        const next = pendingSwap
        swapTo(next.chapter, currentCharPosition(), false, {
          pausedPhase: true,
          invalidate: Boolean(next.invalidate),
        })
        return
      }
      if (!intent) {
        if (state.autoplayBlocked) publish({ autoplayBlocked: false })
        return
      }
      suspend()
      publish({ phase: 'paused', ...(state.autoplayBlocked ? { autoplayBlocked: false } : {}) })
      persist()
    },
    yieldMediaSession() {
      if (intent) return
      sessionCall(session => { session.playbackState = 'none' })
    },
    registerPreviewStop(callback) {
      previewStop = callback
      return () => { if (previewStop === callback) previewStop = null }
    },
    retrySave() {
      const record = saves.get(state.chapter)
      if (!record?.failed || record.conflict) return
      record.queue.unshift(record.failed)
      drain(record)
    },
    seek(n, offset = 0) {
      if (pendingSwap) {
        const next = pendingSwap
        const targetStart = Number.isSafeInteger(state.segments[n]?.start)
          ? state.segments[n].start
          : state.segments[state.n]?.start
        swapTo(next.chapter, Number.isSafeInteger(targetStart) ? targetStart : 0, intent, {
          pausedPhase: !intent,
          targetOffset: offset > 0 ? offset : null,
          invalidate: Boolean(next.invalidate),
        })
        return
      }
      const seg = state.segments[n]
      if (!seg) return
      manualSeek = !seg.ready
      const target = segmentUrl(n, seg)
      request++
      clearPause()
      if (standby && standbySource === target && seg.ready && Number(standby.readyState) >= 2) {
        active.pause()
        const previous = active
        active = standby
        standby = previous
        standby.pause?.()
        standby.removeAttribute?.('src')
        standby.load?.()
        standbySource = ''
        source = target
        seekOffset = 0
        if (offset > 0 && Number.isFinite(active.duration)) {
          active.currentTime = Math.min(offset, Math.max(0, active.duration - 0.05))
        } else if (offset > 0) {
          seekOffset = offset
        }
        publish({ n, offset, phase: intent ? 'playing' : 'paused', blockedPart: null })
        if (intent) playActive()
        persist()
        return
      }
      active.pause()
      source = ''
      clearStandby()
      revokeActiveBlob()
      publish({ n, offset, phase: intent ? 'buffering' : 'paused', blockedPart: seg.ready ? null : state.blockedPart, ...(state.autoplayBlocked ? { autoplayBlocked: false } : {}) })
      start()
      persist()
    },
    seekTime(seconds) {
      const segments = state.segments
      if (!segments.length) return
      const duration = segments.reduce((total, part) => total + (part.seconds || 0), 0)
      const target = Math.max(0, Math.min(Number(seconds) || 0, duration))
      let n = 0
      let start = 0
      for (let index = 0; index < segments.length; index++) {
        const length = segments[index].seconds || 0
        if (target < start + length || index === segments.length - 1) { n = index; break }
        start += length
      }
      const offset = Math.max(0, Math.min(target - start, Math.max(0, (segments[n]?.seconds || 0) - 0.05)))
      if (n === state.n && pauseTimer !== null) {
        publish({ offset })
        persist()
        return
      }
      if (n === state.n && pauseTimer === null && source === segmentUrl(n) && Number.isFinite(active.duration)) {
        active.currentTime = Math.min(offset, Math.max(0, active.duration - 0.05))
        // After the chapter ended, a seek inside the last part is where play resumes.
        publish({ offset, ...(state.phase === 'ended' ? { phase: 'paused' } : {}) })
        persist()
        return
      }
      this.seek(n, offset)
    },
    speed(rate) {
      for (const element of elements) {
        element.defaultPlaybackRate = rate
        element.playbackRate = rate
      }
      publish({ rate })
      persist()
    },
    volume(volume) {
      setVolume(volume)
      try { storage?.setItem?.('lv-volume', String(volume)) } catch { /* storage can be blocked */ }
      publish({ volume })
      persist()
    },
    // mode: 15 | 30 | 60 minutes, 'chapter' (stop at the end of this chapter), or null to cancel.
    sleep(mode) {
      clearSleep()
      if (mode === 'chapter') { publish({ sleep: { mode, chapter: state.chapter } }); return }
      if (!SLEEP_MINUTES.includes(mode)) { publish({ sleep: null }); return }
      const until = Date.now() + mode * 60_000
      publish({ sleep: { mode, until } })
      sleepTimer = setInterval(() => {
        if (Date.now() < until) return
        clearInterval(sleepTimer)
        sleepTimer = null
        fadeOut()
      }, 1000)
    },
    bookmark() { persist(true) },
    flush() { persist() },
    async beginSwitch(chapterId, signal) {
      if (!chapterId) {
        return {
          token: null,
          chapterId: null,
          expectedRevision: null,
          position: { n: state.n, offset: state.offset, start: state.segments[state.n]?.start },
        }
      }
      let record = saves.get(chapterId)
      if (!record) {
        record = { chapter: chapterId, revision: null, queue: [] }
        saves.set(chapterId, record)
      }
      const token = ++switchBarrierSeq
      record.hold = true
      record.switchToken = token
      switchTickets.set(token, { chapterId, record })
      try {
        while (record.queue.length || record.running) {
          if (signal?.aborted) {
            const abortErr = new Error('ABORTED')
            abortErr.name = 'AbortError'
            throw abortErr
          }
          if (record.disposed || record.switchToken !== token) {
            return {
              token,
              chapterId,
              stale: true,
              expectedRevision: record.revision ?? null,
              position: { n: state.n, offset: state.offset, start: state.segments[state.n]?.start },
            }
          }
          await new Promise(resolve => setTimeout(resolve, 15))
        }
        if (record.disposed || record.switchToken !== token) {
          return {
            token,
            chapterId,
            stale: true,
            expectedRevision: record.revision ?? null,
            position: { n: state.n, offset: state.offset, start: state.segments[state.n]?.start },
          }
        }
        if (record.conflict) throw new Error('PLAYBACK_CONFLICT')
        return {
          token,
          chapterId,
          stale: false,
          expectedRevision: record.revision ?? null,
          position: { n: state.n, offset: state.offset, start: state.segments[state.n]?.start },
        }
      } catch (error) {
        if (record.switchToken === token) {
          record.hold = false
          record.switchToken = null
        }
        switchTickets.delete(token)
        throw error
      }
    },
    commitSwitch(token, { chapter: nextChapter = null, playbackRev = null, takeFocus = true, invalidate = false, flushNew = false, restoredJob = null } = {}) {
      const ticket = switchTickets.get(token)
      if (!ticket) return false
      switchTickets.delete(token)
      const { record } = ticket
      if (record.disposed || record.switchToken !== token) return false
      const authRev = Number.isSafeInteger(playbackRev)
        ? playbackRev
        : (Number.isSafeInteger(nextChapter?.playbackRev) ? nextChapter.playbackRev : record.revision)
      if (Number.isSafeInteger(authRev)) record.revision = authRev
      record.queue.length = 0
      record.conflict = false
      record.awaitingBind = !(nextChapter && takeFocus) && !(restoredJob && state.job === restoredJob)
      if (record.failed?.bookmark) record.failed.bookmarkOnly = true
      else record.failed = null
      const deferredBookmark = record.deferredBookmark ?? null
      record.deferredBookmark = null
      try {
        if (nextChapter && takeFocus) {
          // 仍在 record.hold=true 下绑定目标轨，防止 update() 先 flush 旧轨位置
          api.update(
            Number.isSafeInteger(authRev) ? { ...nextChapter, playbackRev: authRev } : nextChapter,
            true,
            { invalidate },
          )
        }
      } finally {
        if (record.switchToken === token) {
          record.hold = false
          record.switchToken = null
        }
      }
      if (Number.isSafeInteger(authRev)) record.revision = authRev
      if (deferredBookmark) {
        // 切轨屏障期内的显式书签必须保真点击瞬间的原轨 job/n/offset/start，绝不可改写为新轨位置；
        // 当已切往新轨时通过 bookmarkOnly 仅写 bookmark 字段，绝不覆盖新轨顶层播放位置。
        record.queue.push({ ...deferredBookmark, bookmark: true, bookmarkOnly: true })
        drain(record)
      } else if (flushNew && nextChapter && takeFocus) {
        persist()
      }
      return true
    },
    abortSwitch(token, { playbackRev = null, markConflict = false, hostCommitted = false } = {}) {
      const ticket = switchTickets.get(token)
      if (!ticket) return false
      switchTickets.delete(token)
      const { record } = ticket
      if (record.disposed || record.switchToken !== token) return false
      record.hold = false
      record.switchToken = null
      const deferredBookmark = record.deferredBookmark ?? null
      record.deferredBookmark = null
      if (markConflict) {
        record.conflict = true
        record.queue.length = 0
        saveState(record, { saveMessage: '播放进度已在其他窗口更新。请重新打开本章。', saveFailed: true })
        return true
      }
      if (Number.isSafeInteger(playbackRev)) record.revision = playbackRev
      if (hostCommitted) {
        record.awaitingBind = true
        if (record.failed?.bookmark) record.failed.bookmarkOnly = true
        else record.failed = null
      }
      if (deferredBookmark) {
        record.queue.push({ ...deferredBookmark, bookmarkOnly: true })
        drain(record)
      }
      return true
    },
    async drainForSwitch(chapterId, signal) {
      persist()
      const record = saves.get(chapterId)
      if (!record) return { expectedRevision: null, position: { n: state.n, offset: state.offset, start: state.segments[state.n]?.start } }
      record.hold = true
      try {
        while (record.queue.length || record.running) {
          signal?.throwIfAborted?.()
          await new Promise(resolve => setTimeout(resolve, 15))
        }
        if (record.conflict) throw new Error('PLAYBACK_CONFLICT')
        return {
          expectedRevision: record.revision ?? null,
          position: { n: state.n, offset: state.offset, start: state.segments[state.n]?.start },
        }
      } finally {
        record.hold = false
      }
    },
    invalidateAudio(chapterId = null, { seamless = false } = {}) {
      audioEpoch++
      if (seamless) explicitLn = true
      if (chapterId && state.chapter !== chapterId) return
      if (seamless) {
        clearStandby()
        if (intent) {
          if (state.phase === 'playing') preload()
        } else {
          source = ''
          revokeActiveBlob()
          active.pause()
          active.removeAttribute?.('src')
          active.load?.()
        }
        return
      }
      source = ''
      clearPause()
      clearStandby()
      revokeActiveBlob()
      if (intent) {
        start()
      } else {
        active.pause()
        active.removeAttribute?.('src')
        active.load?.()
      }
    },
    setLoopRange(range) {
      if (range && Number.isInteger(range.from) && Number.isInteger(range.to)) {
        loopRange = { from: Math.min(range.from, range.to), to: Math.max(range.from, range.to) }
      } else {
        loopRange = null
      }
    },
    unbind({ chapter = null, book = null, clearedChapterIds = [] } = {}) {
      const ids = new Set((Array.isArray(clearedChapterIds) ? clearedChapterIds : []).filter(Boolean))
      if (chapter) ids.add(chapter)
      for (const cid of ids) {
        const record = saves.get(cid)
        if (record) {
          record.disposed = true
          record.hold = false
          record.switchToken = null
          record.deferredBookmark = null
          record.queue.length = 0
          if (saves.get(cid) === record) saves.delete(cid)
        }
      }
      const hitCurrent = Boolean(
        (state.chapter && ids.has(state.chapter))
        || (book && state.book && state.book === book),
      )
      if (!hitCurrent) return false
      if (state.chapter) {
        const curRecord = saves.get(state.chapter)
        if (curRecord) {
          curRecord.disposed = true
          curRecord.hold = false
          curRecord.switchToken = null
          curRecord.deferredBookmark = null
          curRecord.queue.length = 0
          if (saves.get(state.chapter) === curRecord) saves.delete(state.chapter)
        }
      }
      intent = false
      preloadAbort?.abort()
      preloadAbort = null
      previewStop?.()
      clearPause()
      clearSwappedTimer()
      clearSleep()
      pendingSwap = null
      loopRange = null
      suspend()
      source = ''
      clearStandby()
      revokeActiveBlob()
      endedNotified = false
      manualSeek = false
      overrun = false
      publish({
        chapter: null, book: null, title: '', bookTitle: '', job: null, nextId: null, segments: [],
        roleNames: {}, n: 0, offset: 0, phase: 'idle', sleep: null, swapped: '', pendingSwap: false,
        settled: true, partialJob: false, generationStopped: false, autoResuming: false, growing: false,
        stale: false, skippedParts: 0, blockedPart: null, saveMessage: '', saveFailed: false,
      })
      return true
    },
    dispose() {
      persist()
      previewStop?.()
      suspend()
      clearStandby()
      revokeActiveBlob()
      clearSleep()
      clearSwappedTimer()
      loopRange = null
      endedListeners.clear()
      for (const element of elements) {
        for (const [key, listener] of Object.entries(events)) element.removeEventListener(key, listener)
        element.removeAttribute('src')
        element.load()
      }
      sessionCall(session => { for (const action of sessionActions) session.setActionHandler(action, null) })
    },
  }

  setVolume(state.volume)
  sessionCall(session => {
    session.setActionHandler('play', () => api.play())
    session.setActionHandler('pause', () => api.pause())
    session.setActionHandler('previoustrack', () => api.seek(state.n - 1))
    session.setActionHandler('nexttrack', () => api.seek(state.n + 1))
  })
  return api
}
