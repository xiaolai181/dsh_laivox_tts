import { createHash, randomUUID } from 'node:crypto'
import { createMp3Encoder, encodePcm as sharedEncodePcm, mp3RateSupported } from './mp3.mjs'
import { createZipStream, ZIP_LIMIT } from './zip.mjs'
import { encodeWav, readWav, wavHeader } from './wav.mjs'
import { planComplete } from './plan.mjs'
import { decodeStoredAudio, logicalFrames, logicalPcmBytes } from './stored-audio.mjs'
import { applySoftLoudness, resamplePcm16 } from './audio-dsp.mjs'
import { DEFAULT_LOUDNESS_TARGET } from '../domain/production.mjs'
import { buildId3v2TitleTag } from '../domain/subtitles.mjs'

const EXPORT_TTL = 60_000
const EXPORT_LIMIT = 0xffffffff
const CHAPTER_GAP_SECONDS = 1.5
const PCM_SLICE_SECONDS = 5
const unsafeName = /[\\/:*?"<>|\u0000-\u001f\u007f]/gu
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu
const exportIdPattern = /^[A-Za-z0-9_-]{8,64}$/u
const COMPLIANCE_TIER_RANK = { standard_byok_edge: 1, laivox_full: 2 }

export function assertComplianceConfirmed(params, complianceTier = 'laivox_full') {
  if (params?.get?.('confirmed') !== '1') throw new Error('EXPORT_CONFIRM_REQUIRED')
  const required = complianceTier === 'standard_byok_edge' ? 'standard_byok_edge' : 'laivox_full'
  const confirmedRank = COMPLIANCE_TIER_RANK[params.get('confirmedTier')] ?? 0
  if (confirmedRank < COMPLIANCE_TIER_RANK[required]) throw new Error('EXPORT_CONFIRM_REQUIRED')
}

export function sanitizeName(value, fallback) {
  const raw = String(value ?? '').replace(unsafeName, ' ').replace(/\s+/gu, ' ').trim().toWellFormed()
  const sliced = raw.slice(0, 120).replace(/[\uD800-\uDBFF]$/u, '').replace(/[. ]+$/gu, '').trimEnd()
  if (!sliced || sliced === '.' || sliced === '..') return fallback
  if (WINDOWS_RESERVED.test(sliced)) return `_${sliced}`
  return sliced
}

export function attachment(name) {
  const ascii = name.replace(/[^\x20-\x7e]/gu, '_').replace(/["\\]/gu, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

function exportIdOf(value) {
  return exportIdPattern.test(value ?? '') ? value : randomUUID()
}

function downloadStream(iterator, signal, settle, countBytes) {
  let finished = false
  let output
  function finish(state, error) {
    if (finished) return false
    finished = true
    signal.removeEventListener('abort', abort)
    settle(state, error)
    return true
  }
  async function stopInput() {
    try { await iterator.return?.() } catch { /* the response has already stopped */ }
  }
  function abort() {
    if (!finish('cancelled')) return
    output.error(signal.reason)
    void stopInput()
  }
  return new ReadableStream({
    start(controller) {
      output = controller
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    },
    async pull(controller) {
      try {
        const { value, done } = await iterator.next()
        if (finished) return
        if (done) { finish('done'); controller.close(); return }
        countBytes?.(value.byteLength)
        controller.enqueue(value)
      } catch (error) {
        if (finish('error', error)) {
          controller.error(error)
          await stopInput()
        }
      }
    },
    cancel() {
      if (finish('cancelled')) void stopInput()
    },
  })
}

export function keySignature(key) {
  return typeof key === 'string' && key
    ? createHash('sha256').update(key).digest('hex').slice(0, 16)
    : ''
}

export async function mediaProjection(library, job, detail = true, keys = null) {
  const parts = job.progress.parts ?? []
  const specEngine = job?.spec?.engine ?? null
  const engineErrors = job?.progress?.engineErrors ?? null
  const audio = keys instanceof Map ? keys : new Map((await library.audioKeys(job.chapter)).map(part => [part.key, part]))
  return parts.map(({ id, text, source, start, end, roleId, emotion, intensity, instruct, line, key, primary, engine, error: partError }, n) => {
    const item = audio.get(key)
    const k = keySignature(key)
    // para marks the first part of a new paragraph so the player can pause a
    // little longer there. Jobs written before parts carried a line say false.
    const para = n > 0 && line !== undefined && parts[n - 1].line !== undefined && parts[n - 1].line !== line
    const resolvedEngine = engine ?? specEngine ?? null
    const err = !item ? (partError ?? (resolvedEngine ? engineErrors?.[resolvedEngine] : null) ?? null) : null
    const partEngine = engine && engine !== specEngine ? engine : (primary ? 'edge' : (!item && err && resolvedEngine ? resolvedEngine : null))
    // filled: this LaiVox part was finished with an Edge voice at the user's request.
    return { id, n, ...(k ? { k } : {}), ...(detail ? { text, ...(source !== undefined ? { source } : {}) } : {}), start, end, roleId, emotion, intensity: intensity ?? 0, instruct: instruct ?? null, para, ready: !!item,
      seconds: item ? logicalFrames(item) / item.rate : 0, ...(primary ? { filled: true } : {}), ...(partEngine ? { engine: partEngine } : {}), ...(err ? { error: err } : {}) }
  })
}

// The plugin passes its own encoder so a disabled-then-enabled plugin never reuses
// one it already disposed; tests fall back to the module's shared encoder.
function usable(job, keys) {
  return job?.spec?.purpose === 'generate' && planComplete(job.progress) &&
    job.progress.parts.every(part => keys.has(part.key))
}

async function playableJob(library, row, keys, { allowPartial = false, allowAccepted = false } = {}) {
  const operation = await library.chapterOperation(row.id, row.rev)
  if (usable(operation, keys)) return operation
  const jobs = await library.chapterJobs(row.id, row.rev)
  const found = jobs.find(job => usable(job, keys))
  if (found) return found
  if (allowAccepted && row.acceptedPlanSig) {
    if (row.acceptedJobId) {
      const accJob = await library.job?.(row.acceptedJobId).catch(() => null)
      if (accJob && usable(accJob, keys)) return { ...accJob, _acceptedExport: true }
    }
    const histFallback = await library.historicalAudioJob(row.id)
    if (histFallback && usable(histFallback, keys)) return { ...histFallback, _acceptedExport: true }
  }
  if (allowPartial) {
    const partial = jobs.find(job => job?.spec?.purpose === 'generate' && job.state === 'partial' && (job.progress?.parts ?? []).some(part => keys.has(part.key)))
    if (partial) return partial
  }
  const historical = await library.historicalAudioJob(row.id)
  return historical && historical.rev === row.rev && usable(historical, keys) ? historical : null
}

export function estimateZip(plan, format, { mode = 'zip', subtitles = 'none' } = {}) {
  let total = 22 + 4096
  for (const entry of plan.ready) {
    const name = Buffer.byteLength(entry.row.title, 'utf8') + 16
    const seconds = entry.seconds
    const body = format === 'wav' ? entry.bytes + 44 : Math.ceil(seconds * (entry.channels === 2 ? 96 : 64) * 1000 / 8 * 1.1) + 4096
    const subMargin = !subtitles || subtitles === 'none' ? 0
      : Math.min(65_536, Math.max(4096, (entry.row.characters ?? 0) * (subtitles === 'both' ? 8 : 4)))
    total += 30 + name + body + subMargin + 16 + 46 + name
  }
  if (mode === 'single' && plan.ready.length > 1) {
    const gapSeconds = (plan.ready.length - 1) * CHAPTER_GAP_SECONDS
    const first = plan.ready[0]
    total += format === 'wav'
      ? Math.round(gapSeconds * first.rate) * first.channels * 2
      : Math.ceil(gapSeconds * (first.channels === 2 ? 96 : 64) * 1000 / 8 * 1.1)
  }
  return total
}

export function planGapBytes(parts, audioDsp, rate = 24000, channels = 1) {
  if (!Array.isArray(parts) || parts.length <= 1 || !audioDsp) {
    return { totalBytes: 0, gapsBytes: [], gapsMs: [] }
  }
  const lineGapMs = Number.isInteger(audioDsp.lineGapMs) && audioDsp.lineGapMs > 0 ? audioDsp.lineGapMs : 0
  const speakerGapMs = Number.isInteger(audioDsp.speakerGapMs) && audioDsp.speakerGapMs > 0 ? audioDsp.speakerGapMs : 0
  const paragraphGapMs = Number.isInteger(audioDsp.paragraphGapMs) && audioDsp.paragraphGapMs > 0 ? audioDsp.paragraphGapMs : 0
  if (!lineGapMs && !speakerGapMs && !paragraphGapMs) {
    return { totalBytes: 0, gapsBytes: [], gapsMs: [] }
  }
  const cleanRate = Number.isInteger(rate) && rate > 0 ? rate : 24000
  const cleanChannels = Number.isInteger(channels) && channels > 0 ? channels : 1
  const bytesPerFrame = cleanChannels * 2
  const gapsBytes = []
  const gapsMs = []
  let totalBytes = 0
  for (let i = 1; i < parts.length; i++) {
    const prev = parts[i - 1]
    const next = parts[i]
    let ms = lineGapMs
    if (speakerGapMs && prev?.roleId !== next?.roleId) ms = Math.max(ms, speakerGapMs)
    const isNewPara = next?.para === true || (prev?.line !== undefined && next?.line !== undefined && prev.line !== next.line)
    if (paragraphGapMs && isNewPara) ms = Math.max(ms, paragraphGapMs)
    const frames = ms > 0 ? Math.round(cleanRate * ms / 1000) : 0
    const bytes = frames * bytesPerFrame
    gapsMs.push(ms)
    gapsBytes.push(bytes)
    totalBytes += bytes
  }
  return { totalBytes, gapsBytes, gapsMs }
}

export function collectSegmentEngine(part, keyRow, job) {
  if (typeof keyRow?.engine === 'string' && keyRow.engine) return keyRow.engine
  if (part?.primary) return 'edge'
  if (typeof part?.engine === 'string' && part.engine) return part.engine
  if (typeof job?.spec?.engine === 'string' && job.spec.engine) return job.spec.engine
  return 'laivox'
}

export function finalizeCompliance(usedSet) {
  const enginesUsed = [...usedSet]
  const complianceTier = enginesUsed.length > 0 && !enginesUsed.includes('laivox')
    ? 'standard_byok_edge'
    : 'laivox_full'
  return { enginesUsed, complianceTier, disclaimerRequired: true }
}

export function collectExportEnginesUsed(items = []) {
  const used = new Set()
  for (const item of items) {
    if (!item) continue
    used.add(collectSegmentEngine(item.part, item.keyRow, item.job))
  }
  return finalizeCompliance(used)
}

function resampledFrames(srcFrames, srcRate, dstRate) {
  if (!Number.isFinite(srcFrames) || srcFrames <= 0) return 0
  if (srcRate === dstRate) return srcFrames
  return Math.max(1, Math.round(srcFrames * dstRate / srcRate))
}

function resolveMixedTargetFormat(rows, format) {
  const first = rows[0]
  const firstRate = first?.rate || 24000
  const firstChannels = first?.channels || 1
  const mixed = rows.some(row => (row?.rate || 24000) !== firstRate || (row?.channels || 1) !== firstChannels)
  if (!mixed) return { mixed: false, rate: firstRate, channels: firstChannels }
  const uniqueRates = new Set(rows.map(row => row?.rate || 24000))
  const rate = uniqueRates.size === 1 ? firstRate : chooseStemsTargetRate(rows, format)
  const channels = rows.some(row => (row?.channels || 1) === 2) ? 2 : 1
  return { mixed: true, rate, channels }
}

function entryTotals(parts, keyRows, dsp, rate, channels, mixed) {
  const { totalBytes: gapBytes } = planGapBytes(parts, dsp, rate, channels)
  const audioFrames = mixed
    ? keyRows.reduce((total, item) => total + resampledFrames(logicalFrames(item), item.rate || 24000, rate), 0)
    : keyRows.reduce((total, item) => total + logicalFrames(item), 0)
  const audioBytes = mixed
    ? audioFrames * channels * 2
    : keyRows.reduce((total, item) => total + logicalPcmBytes(item), 0)
  const frames = audioFrames + Math.round(gapBytes / (channels * 2))
  const bytes = audioBytes + gapBytes
  return { frames, bytes, seconds: frames / rate }
}

export function singleBookWavBytes(plan) {
  if (!plan?.ready?.length) return 0
  const first = plan.ready[0]
  const gapBytes = plan.ready.length > 1
    ? Math.round(first.rate * CHAPTER_GAP_SECONDS) * first.channels * 2 * (plan.ready.length - 1)
    : 0
  return plan.ready.reduce((sum, entry) => sum + entry.bytes, 0) + gapBytes
}

export async function planBookExport(library, book, format, signal, { chapterSet = null, from = null, to = null, requireSameFormat = false, audioDsp = undefined, allowPartial = false } = {}) {
  const dsp = audioDsp === undefined ? ((await library.settings?.())?.values?.audioDsp ?? null) : audioDsp
  const allChapters = []
  for (let offset = 0; ; offset += 80) {
    signal?.throwIfAborted?.()
    const rows = await library.chapters(book, offset)
    allChapters.push(...rows)
    if (rows.length < 80) break
    if (allChapters.length >= 20_000) throw new Error('IMPORT_TOO_MANY_CHAPTERS')
  }
  const chapters = allChapters.filter(row => {
    if (chapterSet && !chapterSet.has(row.id)) return false
    if (from !== null && row.ordinal < from) return false
    if (to !== null && row.ordinal > to) return false
    return true
  })
  const ready = []
  const skipped = []
  const pending = []
  const usedEngines = new Set()
  const audioKeyMap = typeof library.audioKeysForChapters === 'function'
    ? await library.audioKeysForChapters(chapters.map(row => row.id))
    : null
  if (!chapters.length) return { chapters, ready, skipped, acceptedCount: 0, title: '小说配音（LaiVox）', totalSeconds: 0, ...finalizeCompliance(usedEngines) }
  const title = (await library.chapter(chapters[0].id)).bookTitle
  let acceptedCount = 0
  for (const row of chapters) {
    signal?.throwIfAborted?.()
    if (!row.hasAudio) { skipped.push({ row, reason: '尚未生成音频' }); continue }
    const keys = new Map((audioKeyMap?.get(row.id) ?? await library.audioKeys(row.id)).map(item => [item.key, item]))
    const job = await playableJob(library, row, keys, { allowPartial, allowAccepted: true })
    if (!job) {
      const chJobs = await library.chapterJobs?.(row.id, row.rev).catch(() => []) ?? []
      const partialJob = chJobs.find(j => j?.spec?.purpose === 'generate' && j.state === 'partial')
      const missingCount = partialJob ? (partialJob.progress?.parts ?? []).filter(p => !keys.has(p.key)).length : 0
      skipped.push({
        row,
        reason: missingCount > 0 ? `部分段落未合成（缺 ${missingCount} 段，请先重试或用 Edge 补完）` : '台词或音色已修改，请先更新音频',
        ...(missingCount > 0 ? { missingCount } : {}),
      })
      continue
    }
    if (job._acceptedExport) acceptedCount += 1
    const parts = allowPartial ? job.progress.parts.filter(part => keys.has(part.key)) : job.progress.parts
    if (!parts.length) { skipped.push({ row, reason: '尚未生成音频' }); continue }
    const keyRows = parts.map(part => keys.get(part.key))
    const uniqueRates = new Set(keyRows.map(item => item.rate || 24000))
    const firstRate = keyRows[0].rate || 24000
    if (uniqueRates.size === 1 && format === 'mp3' && !mp3RateSupported(firstRate)) {
      skipped.push({ row, reason: `采样率 ${firstRate} 不支持 MP3` })
      continue
    }
    const target = resolveMixedTargetFormat(keyRows, format)
    for (const part of parts) usedEngines.add(collectSegmentEngine(part, keys.get(part.key), job))
    if (requireSameFormat) {
      pending.push({ row, job: job.id, parts, keyRows, target, accepted: Boolean(job._acceptedExport) })
    } else {
      // Keep only what the archive needs up front; parts and keys are read again
      // chapter by chapter while streaming, so a long book is not held in memory.
      const totals = entryTotals(parts, keyRows, dsp, target.rate, target.channels, target.mixed)
      ready.push({ row, job: job.id, rate: target.rate, channels: target.channels, ...(job._acceptedExport ? { accepted: true } : {}), ...totals })
    }
  }
  if (requireSameFormat && pending.length) {
    const firstTarget = pending[0].target
    const bookMixed = pending.some(item => item.target.rate !== firstTarget.rate || item.target.channels !== firstTarget.channels)
    let bookRate = firstTarget.rate
    let bookChannels = firstTarget.channels
    if (bookMixed) {
      const allKeyRows = pending.flatMap(item => item.keyRows)
      const allRates = new Set(allKeyRows.map(item => item.rate || 24000))
      bookRate = allRates.size === 1 ? (allKeyRows[0].rate || 24000) : chooseStemsTargetRate(allKeyRows, format)
      bookChannels = allKeyRows.some(item => (item.channels || 1) === 2) ? 2 : 1
    }
    for (const item of pending) {
      const needsResample = item.target.mixed || item.keyRows.some(k => (k.rate || 24000) !== bookRate || (k.channels || 1) !== bookChannels)
      const totals = entryTotals(item.parts, item.keyRows, dsp, bookRate, bookChannels, needsResample)
      ready.push({ row: item.row, job: item.job, rate: bookRate, channels: bookChannels, ...(item.accepted ? { accepted: true } : {}), ...totals })
    }
  }
  const audioSeconds = ready.reduce((sum, entry) => sum + entry.seconds, 0)
  const gapSeconds = requireSameFormat && ready.length > 1 ? (ready.length - 1) * CHAPTER_GAP_SECONDS : 0
  return { chapters, ready, skipped, acceptedCount, title, totalSeconds: audioSeconds + gapSeconds, ...finalizeCompliance(usedEngines) }
}

function uniqueStemLabel(rawName, fallback, usedLabels) {
  const base = sanitizeName(rawName, fallback)
  let candidate = base
  let seq = 2
  while (usedLabels.has(candidate.toLowerCase())) {
    candidate = `${base}-${seq}`
    seq++
  }
  usedLabels.add(candidate.toLowerCase())
  return candidate
}

function chooseStemsTargetRate(readyRows, format) {
  const counts = new Map()
  for (const row of readyRows) {
    const r = Number.isInteger(row?.rate) && row.rate > 0 ? row.rate : 24000
    counts.set(r, (counts.get(r) ?? 0) + 1)
  }
  const rates = [...counts.keys()]
  if (rates.length === 1) {
    const only = rates[0]
    if (format === 'mp3' && !mp3RateSupported(only)) throw new Error('MP3_UNSUPPORTED_FORMAT')
    return only
  }
  const pool = format === 'mp3' ? rates.filter(r => mp3RateSupported(r)) : rates
  if (!pool.length) return 24000
  pool.sort((a, b) => (counts.get(b) - counts.get(a)) || (b - a))
  return pool[0]
}

export async function planStemsExport(library, chapterId, { mode = 'aligned', format = 'wav', includeSnapshot = false } = {}, signal) {
  if (typeof chapterId !== 'string' || !chapterId) throw new Error('INVALID_INPUT')
  const cleanMode = mode === 'clips' ? 'clips' : 'aligned'
  const cleanFormat = format === 'mp3' ? 'mp3' : 'wav'
  signal?.throwIfAborted?.()
  const chapter = await library.chapter(chapterId)
  if (!chapter) throw new Error('CHAPTER_NOT_FOUND')
  const keys = new Map((await library.audioKeys(chapterId)).map(item => [item.key, item]))
  let job = await playableJob(library, chapter, keys)
  if (!job) {
    const jobs = (await library.chapterJobs?.(chapterId, chapter.rev)) ?? []
    const historical = typeof library.historicalAudioJob === 'function'
      ? await library.historicalAudioJob(chapterId).catch(() => null)
      : null
    const candidates = historical ? [...jobs, historical] : jobs
    job = candidates.find(item => item?.spec?.purpose === 'generate' && Array.isArray(item.progress?.parts) && item.progress.parts.some(p => keys.has(p.key))) ?? null
  }
  if (!job?.progress?.parts?.length) {
    return {
      chapterId, book: chapter.book, title: chapter.title, ordinal: chapter.ordinal ?? 1,
      mode: cleanMode, format: cleanFormat, jobId: null, ready: false, stale: false, partsOpen: false,
      totalParts: 0, readyParts: 0, missingCount: 0, rate: 24000, channels: 1, mixedFormats: false,
      tracks: [], totalFrames: 0, totalBytes: 0, totalSeconds: 0, totalDurationMs: 0, estimatedBytes: 0, exceedsLimit: false,
      ...finalizeCompliance(new Set()),
    }
  }
  const parts = job.progress.parts
  const readyPartsList = parts.filter(part => keys.has(part.key))
  const readyRows = readyPartsList.map(part => keys.get(part.key))
  const partsOpen = Boolean(job.progress?.partsOpen)
  const stale = job.rev !== chapter.rev
  if (!readyRows.length) {
    return {
      chapterId, book: chapter.book, title: chapter.title, ordinal: chapter.ordinal ?? 1,
      mode: cleanMode, format: cleanFormat, jobId: job.id, ready: false, stale, partsOpen,
      totalParts: parts.length, readyParts: 0, missingCount: parts.length, rate: 24000, channels: 1, mixedFormats: false,
      tracks: [], totalFrames: 0, totalBytes: 0, totalSeconds: 0, totalDurationMs: 0, estimatedBytes: 0, exceedsLimit: false,
      ...finalizeCompliance(new Set()),
    }
  }
  const rate = chooseStemsTargetRate(readyRows, cleanFormat)
  const channels = readyRows.some(row => (row.channels || 1) === 2) ? 2 : 1
  const mixedFormats = readyRows.some(row => (row.rate || 24000) !== rate || (row.channels || 1) !== channels)
  const dsp = (await library.settings?.())?.values?.audioDsp ?? null
  const gapPlan = planGapBytes(readyPartsList, dsp, rate, channels)
  const roles = (await library.roles?.(chapter.book)) ?? []
  const roleNames = new Map(roles.map(role => [role.id, role.name]))
  if (!roleNames.has('narrator')) roleNames.set('narrator', '旁白')

  const trackMap = new Map()
  const usedEngines = new Set()
  let readyFramesSum = 0
  let readyBytesSum = 0
  let readyParts = 0
  let missingCount = 0
  let totalClipDurationMs = 0
  for (const part of parts) {
    const roleId = part.roleId || 'narrator'
    let group = trackMap.get(roleId)
    if (!group) {
      group = {
        roleId,
        roleName: roleNames.get(roleId) || (roleId === 'narrator' ? '旁白' : roleId),
        clipCount: 0,
        readyCount: 0,
        missingCount: 0,
        clipFrames: 0,
        clipBytes: 0,
        clipDurationMs: 0,
        engines: new Set(),
      }
      trackMap.set(roleId, group)
    }
    group.clipCount += 1
    const item = keys.get(part.key)
    if (!item) {
      group.missingCount += 1
      missingCount += 1
      continue
    }
    const srcRate = item.rate || rate
    const srcFrames = logicalFrames(item)
    const alignedPartFrames = srcRate === rate ? srcFrames : Math.max(srcFrames > 0 ? 1 : 0, Math.round(srcFrames * rate / srcRate))
    const alignedPartBytes = alignedPartFrames * channels * 2
    const clipDurationMs = Math.round(srcFrames * 1000 / srcRate)
    const clipRate = cleanMode === 'clips' && !(cleanFormat === 'mp3' && !mp3RateSupported(srcRate)) ? srcRate : rate
    const clipChannels = cleanMode === 'clips' ? (item.channels || 1) : channels
    const clipFrames = clipRate === srcRate ? srcFrames : Math.max(srcFrames > 0 ? 1 : 0, Math.round(srcFrames * clipRate / srcRate))
    const clipBytes = clipFrames * clipChannels * 2
    const engine = collectSegmentEngine(part, item, job)
    group.readyCount += 1
    group.clipFrames += clipFrames
    group.clipBytes += clipBytes
    group.clipDurationMs += clipDurationMs
    group.engines.add(engine)
    usedEngines.add(engine)
    readyParts += 1
    readyFramesSum += alignedPartFrames
    readyBytesSum += alignedPartBytes
    totalClipDurationMs += clipDurationMs
  }
  const alignedBytes = readyBytesSum + gapPlan.totalBytes
  const alignedFrames = readyFramesSum + Math.round(gapPlan.totalBytes / (channels * 2))
  const alignedSeconds = alignedFrames / rate
  const alignedDurationMs = Math.round(alignedSeconds * 1000)
  const totalDurationMs = cleanMode === 'aligned' ? alignedDurationMs : totalClipDurationMs
  const stemPrefix = `${String(chapter.ordinal ?? 1).padStart(3, '0')}-${sanitizeName(chapter.title, '章节')}`
  const usedLabels = new Set()
  const tracks = []
  let estimatedBody = 4096
  for (const group of trackMap.values()) {
    if (group.readyCount === 0) continue
    const safeRole = uniqueStemLabel(group.roleName, '角色', usedLabels)
    const fileName = cleanMode === 'aligned' ? `${stemPrefix}-${safeRole}.${cleanFormat}` : `stems/${safeRole}/`
    const durationMs = cleanMode === 'aligned' ? alignedDurationMs : group.clipDurationMs
    const trackBytes = cleanMode === 'aligned' ? alignedBytes : group.clipBytes
    const estEntry = cleanFormat === 'wav'
      ? trackBytes + 44 * (cleanMode === 'aligned' ? 1 : group.readyCount)
      : Math.ceil((durationMs / 1000) * (channels === 2 ? 96 : 64) * 1000 / 8 * 1.1) + 4096 * (cleanMode === 'aligned' ? 1 : group.readyCount)
    estimatedBody += estEntry + 128
    tracks.push({
      roleId: group.roleId,
      roleName: group.roleName,
      safeRole,
      fileName,
      clipCount: group.readyCount,
      missingCount: group.missingCount,
      durationMs,
      pcmBytes: trackBytes,
      engines: [...group.engines],
    })
  }
  const compliance = finalizeCompliance(usedEngines)
  const estimatedBytes = 22 + estimatedBody
  const plan = {
    chapterId,
    book: chapter.book,
    title: chapter.title,
    ordinal: chapter.ordinal ?? 1,
    mode: cleanMode,
    format: cleanFormat,
    jobId: job.id,
    ready: tracks.length > 0,
    stale,
    partsOpen,
    totalParts: parts.length,
    readyParts,
    missingCount,
    rate,
    channels,
    mixedFormats,
    tracks,
    totalFrames: alignedFrames,
    totalBytes: alignedBytes,
    totalSeconds: totalDurationMs / 1000,
    totalDurationMs,
    estimatedBytes,
    exceedsLimit: estimatedBytes > ZIP_LIMIT,
    ...compliance,
  }
  if (includeSnapshot) {
    plan._snapshot = { job, parts, readyPartsList, keys, dsp, gapPlan }
  }
  return plan
}

export function registerMediaRoutes(route, library, encodePcm = sharedEncodePcm, makeEncoder = encodePcm === sharedEncodePcm ? createMp3Encoder : null) {
  const active = new Set()
  const exports = new Map()
  function occupy(scope, errorCode = 'AUDIO_IN_USE') {
    for (const other of active) {
      if (other.book !== scope.book || (!other.clear && !scope.clear)) continue
      if (!other.chapter || !scope.chapter || other.chapter === scope.chapter) throw new Error(errorCode)
    }
    active.add(scope)
    return () => active.delete(scope)
  }
  const notFound = () => new Response(null, { status: 404 })
  const headers = { 'Content-Type': 'audio/wav' }

  const MAX_SEGMENT_CACHE_BYTES = 24 * 1024 * 1024
  const segmentCache = new Map()
  const inflightSegments = new Map()
  let segmentCacheBytes = 0

  function evictChapter(chapterId, options = null) {
    if (!chapterId) {
      segmentCache.clear()
      segmentCacheBytes = 0
      return
    }
    const keySet = Array.isArray(options?.keys) ? new Set(options.keys.filter(k => typeof k === 'string' && k)) : null
    const beforeAt = Number.isFinite(options?.beforeAt) ? options.beforeAt : null
    for (const [cacheKey, entry] of segmentCache) {
      if (entry.chapter !== chapterId) continue
      if (keySet && (!entry.key || !keySet.has(entry.key))) continue
      if (beforeAt !== null && Number.isFinite(entry.cachedAt) && entry.cachedAt > beforeAt) continue
      segmentCache.delete(cacheKey)
      segmentCacheBytes -= entry.bytes
    }
  }

  function touchSegmentCache(cacheKey, chapter, wavBuf, key = null) {
    const size = wavBuf.byteLength
    if (size > MAX_SEGMENT_CACHE_BYTES) return
    if (segmentCache.has(cacheKey)) {
      const old = segmentCache.get(cacheKey)
      segmentCache.delete(cacheKey)
      segmentCacheBytes -= old.bytes
    }
    while (segmentCacheBytes + size > MAX_SEGMENT_CACHE_BYTES && segmentCache.size > 0) {
      const oldestKey = segmentCache.keys().next().value
      const oldest = segmentCache.get(oldestKey)
      segmentCache.delete(oldestKey)
      segmentCacheBytes -= oldest.bytes
    }
    segmentCache.set(cacheKey, { chapter, key, wav: wavBuf, bytes: size, cachedAt: Date.now() })
    segmentCacheBytes += size
  }

  async function renderNormalizedWav(row, loudnessTarget, signal, decodeOpts = { lane: 'playback' }) {
    const activeTarget = loudnessTarget && loudnessTarget !== 'off' ? loudnessTarget : null
    if (row.codec === 'wav') {
      const rawWav = Buffer.from(row.pcm.buffer ?? row.pcm, row.pcm.byteOffset ?? 0, row.pcm.byteLength)
      if (!activeTarget) return rawWav
      const parsed = readWav(rawWav)
      const normalized = applySoftLoudness(parsed.data, activeTarget, parsed.rate, parsed.channels)
      return normalized === parsed.data ? rawWav : encodeWav(normalized, parsed.rate, parsed.channels)
    }
    const decoded = await decodeStoredAudio(row, signal, decodeOpts)
    const normalized = activeTarget ? applySoftLoudness(decoded, activeTarget, row.rate, row.channels) : decoded
    return encodeWav(normalized, row.rate, row.channels)
  }

  async function resolveSegmentWav(chapterId, key, row, signal, loudnessTarget = DEFAULT_LOUDNESS_TARGET) {
    const cacheKey = `${chapterId}:${key}:${row.bytes ?? row.pcm?.byteLength ?? 0}:${row.rate}:${row.channels}:${row.writeId ?? ''}:${loudnessTarget}`
    const cached = segmentCache.get(cacheKey)
    if (cached) {
      segmentCache.delete(cacheKey)
      segmentCache.set(cacheKey, cached)
      return cached.wav
    }
    const existing = inflightSegments.get(cacheKey)
    if (existing) return existing
    const promise = (async () => {
      const wav = await renderNormalizedWav(row, loudnessTarget, signal, { lane: 'playback' })
      touchSegmentCache(cacheKey, chapterId, wav, key)
      return wav
    })()
    inflightSegments.set(cacheKey, promise)
    try {
      return await promise
    } finally {
      if (inflightSegments.get(cacheKey) === promise) inflightSegments.delete(cacheKey)
    }
  }

  function wavResponseWithRange(request, wavBuf, extraHeaders = {}) {
    const total = wavBuf.byteLength
    const baseHeaders = { ...headers, 'Accept-Ranges': 'bytes', ...extraHeaders }
    const rangeHeader = request?.headers?.get?.('range')
    if (!rangeHeader || !rangeHeader.startsWith('bytes=') || rangeHeader.includes(',')) {
      return new Response(wavBuf, {
        status: 200,
        headers: { ...baseHeaders, 'Content-Length': String(total) },
      })
    }
    const spec = rangeHeader.slice(6).trim()
    const match = /^(\d*)-(\d*)$/u.exec(spec)
    if (!match || (!match[1] && !match[2])) {
      return new Response(wavBuf, {
        status: 200,
        headers: { ...baseHeaders, 'Content-Length': String(total) },
      })
    }
    let start
    let end
    if (!match[1]) {
      const suffix = Number(match[2])
      if (!Number.isSafeInteger(suffix) || suffix <= 0 || total === 0) {
        return new Response(null, { status: 416, headers: { ...baseHeaders, 'Content-Range': `bytes */${total}` } })
      }
      start = Math.max(0, total - suffix)
      end = total - 1
    } else {
      start = Number(match[1])
      end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= total || end < start) {
      return new Response(null, { status: 416, headers: { ...baseHeaders, 'Content-Range': `bytes */${total}` } })
    }
    const slice = wavBuf.subarray(start, end + 1)
    return new Response(slice, {
      status: 206,
      headers: {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': String(slice.byteLength),
      },
    })
  }

  async function* yieldSilence(totalBytes, sliceBytes, signal) {
    for (let offset = 0; offset < totalBytes; offset += sliceBytes) {
      signal?.throwIfAborted()
      yield Buffer.alloc(Math.min(sliceBytes, totalBytes - offset))
    }
  }

  async function* pcmRows(chapter, rows, signal, onRowDone, { gapPlan = null, loudnessTarget = 'off', targetRate = null, targetChannels = null } = {}) {
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index]
      signal?.throwIfAborted()
      const dstRate = targetRate ?? row.rate ?? 24000
      const dstChannels = targetChannels ?? row.channels ?? 1
      const gapBytes = index > 0 ? (gapPlan?.gapsBytes?.[index - 1] ?? 0) : 0
      if (gapBytes > 0) {
        const gapSlice = Math.max(2, dstRate * dstChannels * 2 * PCM_SLICE_SECONDS)
        yield* yieldSilence(gapBytes, gapSlice, signal)
      }
      const audio = await library.audio(chapter, row.key)
      if (!audio) throw new Error('AUDIO_MISSING')
      const srcRate = audio.rate ?? row.rate ?? dstRate
      const srcChannels = audio.channels ?? row.channels ?? dstChannels
      let pcm = await decodeStoredAudio(audio, signal)
      if (loudnessTarget && loudnessTarget !== 'off') {
        pcm = applySoftLoudness(pcm, loudnessTarget, srcRate, srcChannels)
      }
      if (srcRate !== dstRate || srcChannels !== dstChannels) {
        const frameMeta = audio.frames != null ? audio : row
        const expected = logicalPcmBytes(frameMeta)
        if (expected > 0 && pcm.byteLength !== expected) throw new Error('STORED_AUDIO_DECODE_FAILED')
        const srcFrames = logicalFrames(frameMeta)
        const dstFrames = resampledFrames(srcFrames, srcRate, dstRate)
        const dstBytes = dstFrames * dstChannels * 2
        pcm = resamplePcm16(pcm, srcRate, srcChannels, dstRate, dstChannels, dstFrames)
        if (pcm.byteLength !== dstBytes) throw new Error('STORED_AUDIO_DECODE_FAILED')
      }
      const sliceBytes = Math.max(2, dstRate * dstChannels * 2 * PCM_SLICE_SECONDS)
      if (pcm.byteLength <= sliceBytes) {
        yield pcm
      } else {
        for (let offset = 0; offset < pcm.byteLength; offset += sliceBytes) {
          signal?.throwIfAborted()
          yield pcm.subarray(offset, Math.min(pcm.byteLength, offset + sliceBytes))
        }
      }
      onRowDone?.()
    }
  }

  async function readAudioDsp() {
    return (await library.settings?.())?.values?.audioDsp ?? null
  }

  async function readLoudnessTarget() {
    try {
      const dsp = await readAudioDsp()
      const target = dsp?.loudnessTarget
      if (target === 'off' || target === 'podcast' || target === 'audiobook') return target
      return DEFAULT_LOUDNESS_TARGET
    } catch {
      return DEFAULT_LOUDNESS_TARGET
    }
  }

  function parseSelectionFilter(params) {
    const rawChapters = (params.get('chapters') ?? '').split(',').map(id => id.trim()).filter(Boolean)
    const chapterSet = rawChapters.length ? new Set(rawChapters) : null
    const fromRaw = params.get('from')
    const toRaw = params.get('to')
    const from = fromRaw && /^\d+$/u.test(fromRaw) ? Math.max(1, Number(fromRaw)) : null
    const to = toRaw && /^\d+$/u.test(toRaw) ? Math.max(1, Number(toRaw)) : null
    if (from !== null && to !== null && from > to) throw new Error('INVALID_INPUT')
    return { chapterSet, from, to }
  }

  function planBook(book, format, signal, options) {
    return planBookExport(library, book, format, signal, options)
  }

  async function chapterRows(entry) {
    const job = await library.job(entry.job)
    const parts = job?.progress?.parts ?? []
    const keys = new Map((await library.audioKeys(entry.row.id)).map(item => [item.key, item]))
    const rows = parts.map(part => keys.get(part.key))
    if (!rows.length || rows.some(row => !row)) throw new Error('AUDIO_MISSING')
    return { rows, parts }
  }

  function readmeFor(plan, format) {
    const lines = [
      `书名：${plan.title}`,
      `导出时间：${new Date().toISOString()}`,
      `格式：${format === 'mp3' ? 'MP3' : 'WAV'}`,
      `章节：共 ${plan.chapters.length} 章，已导出 ${plan.ready.length} 章`,
      '',
    ]
    if (plan.skipped.length) {
      lines.push('未完成章节：')
      for (const item of plan.skipped) lines.push(`  第 ${item.row.ordinal} 章 ${item.row.title} —— ${item.reason}`)
    } else lines.push('全部章节已导出。')
    return lines.join('\n') + '\n'
  }

  async function* wavContent(entry, signal, dsp = null) {
    if (entry.bytes > EXPORT_LIMIT - 36) throw new Error('WAV_FORMAT_MISMATCH')
    const { rows, parts } = await chapterRows(entry)
    const gapPlan = planGapBytes(parts, dsp, entry.rate, entry.channels)
    yield wavHeader(entry.bytes, entry.rate, entry.channels)
    yield* pcmRows(entry.row.id, rows, signal, undefined, { gapPlan, loudnessTarget: dsp?.loudnessTarget ?? DEFAULT_LOUDNESS_TARGET, targetRate: entry.rate, targetChannels: entry.channels })
  }

  async function* mp3Content(entry, encode = encodePcm, signal, dsp = null) {
    const { rows, parts } = await chapterRows(entry)
    const gapPlan = planGapBytes(parts, dsp, entry.rate, entry.channels)
    yield* encode(entry.rate, entry.channels, pcmRows(entry.row.id, rows, signal, undefined, { gapPlan, loudnessTarget: dsp?.loudnessTarget ?? DEFAULT_LOUDNESS_TARGET, targetRate: entry.rate, targetChannels: entry.channels }))
  }

  async function* progressContent(inner, state) {
    for await (const chunk of inner) yield chunk
    state.done += 1
  }

  function entriesFor(plan, format, state, subtitlePack = null, encode = encodePcm, signal, dsp = null) {
    const entries = []
    for (let index = 0; index < plan.ready.length; index++) {
      const entry = plan.ready[index]
      const stem = `${String(entry.row.ordinal).padStart(3, '0')}-${sanitizeName(entry.row.title, '章节')}`
      const content = format === 'wav' ? wavContent(entry, signal, dsp) : mp3Content(entry, encode, signal, dsp)
      entries.push({ name: `${stem}.${format}`, content: progressContent(content, state) })
      if (subtitlePack) entries.push(...subtitlePack.buildFiles([subtitlePack.chapters[index]], stem))
    }
    entries.push({ name: 'README.txt', content: Buffer.from(readmeFor(plan, format)) })
    return entries
  }

  async function* mergedPcmStream(plan, signal, state, dsp = null) {
    const first = plan.ready[0]
    const gapBytes = Math.round(first.rate * CHAPTER_GAP_SECONDS) * first.channels * 2
    const sliceBytes = Math.max(2, first.rate * first.channels * 2 * PCM_SLICE_SECONDS)
    for (let index = 0; index < plan.ready.length; index++) {
      signal.throwIfAborted()
      if (index > 0 && gapBytes > 0) {
        yield* yieldSilence(gapBytes, sliceBytes, signal)
      }
      const entry = plan.ready[index]
      const { rows, parts } = await chapterRows(entry)
      const gapPlan = planGapBytes(parts, dsp, entry.rate, entry.channels)
      yield* pcmRows(entry.row.id, rows, signal, undefined, { gapPlan, loudnessTarget: dsp?.loudnessTarget ?? DEFAULT_LOUDNESS_TARGET, targetRate: entry.rate, targetChannels: entry.channels })
      if (state) state.done += 1
    }
  }

  async function* singleBookAudio(plan, format, signal, state, encode = null, dsp = null) {
    const first = plan.ready[0]
    if (format === 'wav') {
      const totalBytes = singleBookWavBytes(plan)
      if (totalBytes > EXPORT_LIMIT - 36) throw new Error('WAV_FORMAT_MISMATCH')
      yield wavHeader(totalBytes, first.rate, first.channels)
      yield* mergedPcmStream(plan, signal, state, dsp)
      return
    }
    const id3 = buildId3v2TitleTag(plan.title, 'LaiVox')
    if (id3.length) yield id3
    if (typeof encode === 'function') {
      yield* encode(first.rate, first.channels, mergedPcmStream(plan, signal, state, dsp))
      return
    }
    const isolated = typeof makeEncoder === 'function' ? makeEncoder() : null
    const encoder = isolated?.encodePcm ?? encodePcm
    try {
      yield* encoder(first.rate, first.channels, mergedPcmStream(plan, signal, state, dsp))
    } finally {
      await isolated?.dispose?.().catch(() => {})
    }
  }

  route('media/clip', 'GET', async (_request, params) => {
    const chapter = params.get('chapter')
    const key = params.get('key')
    if (!chapter || !key) return notFound()
    const row = await library.audio(chapter, key)
    if (!row) return notFound()
    const loudnessTarget = await readLoudnessTarget()
    return new Response(await renderNormalizedWav(row, loudnessTarget, _request.signal, { lane: 'playback' }), { headers })
  })

  route('media/take', 'GET', async (request, params) => {
    const chapter = params.get('chapter')
    const takeId = params.get('takeId')
    if (!chapter || !takeId) return notFound()
    const row = await library.takeAudio(chapter, takeId)
    if (!row) return notFound()
    const loudnessTarget = await readLoudnessTarget()
    return new Response(await renderNormalizedWav(row, loudnessTarget, request.signal, { lane: 'playback' }), { headers })
  })

  route('media/quick', 'GET', async (request, params) => {
    const id = params.get('id')
    if (!id) return notFound()
    const row = await library.quickTakeAudio(id)
    if (!row) return notFound()
    const format = params.get('format') === 'mp3' ? 'mp3' : 'wav'
    const download = params.get('download') === '1'
    if (download) {
      const quickTier = row.engine && row.engine !== 'laivox' ? 'standard_byok_edge' : 'laivox_full'
      assertComplianceConfirmed(params, quickTier)
    }
    const loudnessTarget = await readLoudnessTarget()
    if (format === 'mp3') {
      if (!mp3RateSupported(row.rate)) throw new Error('MP3_UNSUPPORTED_FORMAT')
      let pcm = await decodeStoredAudio(row, request.signal)
      if (loudnessTarget && loudnessTarget !== 'off') {
        pcm = applySoftLoudness(pcm, loudnessTarget, row.rate, row.channels)
      }
      async function* oneChunk() { yield pcm }
      const name = `${sanitizeName(row.text.slice(0, 24), 'quick-take')}.mp3`
      const iterator = encodePcm(row.rate, row.channels, oneChunk())[Symbol.asyncIterator]()
      const stream = downloadStream(iterator, request.signal, () => {})
      return new Response(stream, { headers: {
        'Content-Type': 'audio/mpeg',
        ...(download ? { 'Content-Disposition': attachment(name) } : {}),
      } })
    }
    const wavBody = await renderNormalizedWav(row, loudnessTarget, request.signal, { lane: 'playback' })
    const name = `${sanitizeName(row.text.slice(0, 24), 'quick-take')}.wav`
    return new Response(wavBody, { headers: {
      ...headers,
      ...(download ? { 'Content-Disposition': attachment(name) } : {}),
    } })
  })

  route('media/segment', 'GET', async (request, params) => {
    const jobId = params.get('job')
    const partIndex = Number(params.get('n'))
    const requestedHash = params.get('k') || null
    let chapterId
    let partKey
    let resolvedHash = ''
    let row
    if (typeof library.segmentAudio === 'function') {
      row = await library.segmentAudio(jobId, partIndex, requestedHash)
      if (!row) return notFound()
      chapterId = row.chapter
      partKey = row.key
      resolvedHash = row.keyHash ?? keySignature(partKey)
    } else {
      const job = await library.job(jobId)
      const parts = job?.progress?.parts
      let part = parts?.[partIndex]
      if (requestedHash && Array.isArray(parts) && (!part || keySignature(part.key) !== requestedHash)) {
        const matched = parts.find(item => keySignature(item?.key) === requestedHash)
        if (matched) part = matched
      }
      if (!part) return notFound()
      chapterId = job.chapter
      partKey = part.key
      resolvedHash = keySignature(partKey)
      row = await library.audio(chapterId, partKey)
      if (!row) return notFound()
    }
    const rawLn = params.get('ln')
    const loudnessTarget = rawLn === 'off' || rawLn === 'podcast' || rawLn === 'audiobook'
      ? rawLn
      : await readLoudnessTarget()
    const wavBuf = await resolveSegmentWav(chapterId, partKey, row, request.signal, loudnessTarget)
    const immutableHit = Boolean(requestedHash && resolvedHash && requestedHash === resolvedHash)
    return wavResponseWithRange(request, wavBuf, {
      'Cache-Control': immutableHit ? 'private, max-age=300, immutable' : 'no-store',
    })
  })

  // Word timing of one part for read-along highlighting. marks are relative to
  // the part text; start is the part's offset in the chapter text.
  route('media/marks', 'GET', async (_request, params) => {
    const job = await library.job(params.get('job'))
    const part = job?.progress.parts?.[Number(params.get('n'))]
    if (!part) return notFound()
    const marks = await library.marks(job.chapter, part.key)
    return new Response(JSON.stringify({ start: part.start, marks: marks ?? [] }), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
  })

  route('media/chapter', 'GET', async (request, params) => {
    const format = params.get('format') === 'mp3' ? 'mp3' : 'wav'
    const allowPartial = params.get('allowPartial') === '1'
    const job = await library.job(params.get('job'))
    const parts = job?.progress.parts
    if (!parts?.length) return notFound()
    // A plan that is still growing would export a chapter cut off at the last
    // sentence written so far.
    if (job.spec?.purpose !== 'generate' || !planComplete(job.progress)) throw new Error('AUDIO_INCOMPLETE')
    assertComplianceConfirmed(params, 'standard_byok_edge')
    const refs = new Map((await library.audioKeys(job.chapter)).map(row => [row.key, row]))
    request.signal.throwIfAborted()
    const missing = parts.filter(part => !refs.has(part.key)).length
    if (missing > 0 && !allowPartial) {
      throw Object.assign(new Error('AUDIO_INCOMPLETE'), { details: { missing, ready: parts.length - missing, total: parts.length } })
    }
    const exportParts = allowPartial ? parts.filter(part => refs.has(part.key)) : parts
    const ordered = exportParts.map(part => refs.get(part.key))
    if (!ordered.length) return notFound()
    const usedEngines = new Set()
    for (let i = 0; i < exportParts.length; i++) usedEngines.add(collectSegmentEngine(exportParts[i], ordered[i], job))
    assertComplianceConfirmed(params, finalizeCompliance(usedEngines).complianceTier)
    const { book } = await library.chapterHeader(job.chapter)
    const id = params.has('export') ? exportIdOf(params.get('export')) : null
    if (id && (exportCancels.has(id) || exports.get(id)?.state === 'running')) throw new Error('INVALID_INPUT')
    const release = occupy({ book, chapter: job.chapter })
    // With an export id the page can follow the preparation (parts read so far)
    // through media/book/progress, as for a whole book. The response may only
    // reach the page once it is complete, so its bytes are no progress signal.
    const state = id ? { state: 'running', done: 0, total: exportParts.length, bytes: 0, error: null } : null
    if (id) exports.set(id, state)
    function settle(next, error) {
      release()
      if (!state) return
      state.state = next
      if (error) state.error = error.message ?? String(error)
      const timer = setTimeout(() => { if (exports.get(id) === state) exports.delete(id) }, EXPORT_TTL)
      timer.unref?.()
    }
    const onRowDone = state ? () => { state.done += 1 } : undefined
    const countBytes = state ? bytes => { state.bytes += bytes } : undefined
    try {
      const { mixed, rate, channels } = resolveMixedTargetFormat(ordered, format)
      const dsp = await readAudioDsp()
      const gapPlan = planGapBytes(exportParts, dsp, rate, channels)
      const loudnessTarget = dsp?.loudnessTarget ?? DEFAULT_LOUDNESS_TARGET
      if (format === 'mp3') {
        if (!mp3RateSupported(rate)) throw new Error('MP3_UNSUPPORTED_FORMAT')
        const chapter = await library.chapter(job.chapter)
        const name = `${String(chapter.ordinal).padStart(3, '0')}-${sanitizeName(chapter.title, '章节')}.mp3`
        const disposition = attachment(name)
        const iterator = encodePcm(rate, channels, pcmRows(job.chapter, ordered, request.signal, onRowDone, { gapPlan, loudnessTarget, targetRate: rate, targetChannels: channels }))[Symbol.asyncIterator]()
        const stream = downloadStream(iterator, request.signal, settle, countBytes)
        return new Response(stream, { headers: { 'Content-Type': 'audio/mpeg', 'Content-Disposition': disposition } })
      }
      const audioBytes = mixed
        ? ordered.reduce((total, row) => total + resampledFrames(logicalFrames(row), row.rate || 24000, rate) * channels * 2, 0)
        : ordered.reduce((total, row) => total + logicalPcmBytes(row), 0)
      const bytes = audioBytes + gapPlan.totalBytes
      if (bytes > EXPORT_LIMIT - 36) throw new Error('WAV_FORMAT_MISMATCH')
      async function* chapterWav() {
        yield wavHeader(bytes, rate, channels)
        yield* pcmRows(job.chapter, ordered, request.signal, onRowDone, { gapPlan, loudnessTarget, targetRate: rate, targetChannels: channels })
      }
      const stream = downloadStream(chapterWav(), request.signal, settle, countBytes)
      return new Response(stream, { headers: { ...headers, 'Content-Length': String(bytes + 44), 'Content-Disposition': 'attachment; filename="novel.wav"' } })
    } catch (error) {
      settle(request.signal.aborted ? 'cancelled' : 'error', request.signal.aborted ? undefined : error)
      throw error
    }
  })

  route('media/chapter/plan', 'GET', async (request, params) => {
    const jobId = params.get('job')
    if (typeof jobId !== 'string' || !jobId) throw new Error('INVALID_INPUT')
    const job = await library.job(jobId)
    if (!job) throw new Error('JOB_NOT_FOUND')
    const parts = job.progress?.parts ?? []
    const keys = new Map((await library.audioKeys(job.chapter)).map(item => [item.key, item]))
    const used = new Set()
    let readyCount = 0
    for (const part of parts) {
      const keyRow = keys.get(part.key)
      if (!keyRow) continue
      readyCount += 1
      used.add(collectSegmentEngine(part, keyRow, job))
    }
    return {
      job: job.id,
      chapter: job.chapter,
      readyCount,
      missingCount: Math.max(0, parts.length - readyCount),
      totalCount: parts.length,
      ...finalizeCompliance(used),
    }
  })

  route('media/chapter/subtitles', 'GET', () => Response.json({ error: 'EXPORT_DISABLED' }, { status: 403 }))

  route('media/stems/plan', 'GET', async (request, params) => {
    const chapterId = params.get('chapterId')
    if (typeof chapterId !== 'string' || !chapterId) throw new Error('INVALID_INPUT')
    const mode = params.get('mode') === 'clips' ? 'clips' : 'aligned'
    const format = params.get('format') === 'mp3' ? 'mp3' : 'wav'
    return planStemsExport(library, chapterId, { mode, format }, request.signal)
  })

  route('media/export-plan', 'GET', async (request, params) => {
    const book = params.get('book')
    if (typeof book !== 'string' || !book) throw new Error('INVALID_INPUT')
    const format = params.get('format') === 'wav' ? 'wav' : 'mp3'
    const mode = params.get('mode') === 'single' ? 'single' : 'zip'
    const filter = parseSelectionFilter(params)
    const allowPartial = params.get('allowPartial') === '1'
    const plan = await planBook(book, format, request.signal, { ...filter, requireSameFormat: mode === 'single', allowPartial })
    const estimatedBytes = estimateZip(plan, format, { mode, subtitles: 'none' })
    const estimatedBuildSeconds = plan.ready.length
      ? Math.max(1, Math.round(plan.totalSeconds * (format === 'mp3' ? 0.04 : 0.01)))
      : 0
    return {
      title: plan.title,
      mode,
      format,
      totalChapters: plan.chapters.length,
      readyCount: plan.ready.length,
      acceptedCount: plan.acceptedCount ?? 0,
      skippedCount: plan.skipped.length,
      skipped: plan.skipped.slice(0, 50).map(item => ({ ordinal: item.row.ordinal, title: item.row.title, reason: item.reason })),
      totalSeconds: Math.round(plan.totalSeconds),
      estimatedBytes,
      estimatedBuildSeconds,
      exceedsLimit: mode === 'single' && format === 'wav' ? singleBookWavBytes(plan) > EXPORT_LIMIT - 36 : estimatedBytes > ZIP_LIMIT,
      enginesUsed: plan.enginesUsed ?? [],
      complianceTier: plan.complianceTier ?? 'laivox_full',
      disclaimerRequired: plan.disclaimerRequired !== false,
    }
  })

  // Progress of a book export or a chapter download, by its export id.
  const exportCancels = new Map()
  route('media/book/cancel', 'POST', (_request, _params, body) => {
    const id = typeof body?.export === 'string' ? body.export : ''
    exportCancels.get(id)?.abort()
    return { cancelled: true }
  })

  route('media/book/progress', 'GET', (_request, params) => {
    const state = exports.get(params.get('id'))
    if (!state) return Response.json({ error: 'EXPORT_NOT_FOUND' }, { status: 404 })
    return { ...state }
  })

  route('media/book', 'GET', async (request, params) => {
    const book = params.get('book')
    if (typeof book !== 'string' || !book) throw new Error('INVALID_INPUT')
    assertComplianceConfirmed(params, 'standard_byok_edge')
    const format = params.get('format') === 'wav' ? 'wav' : 'mp3'
    const mode = params.get('mode') === 'single' ? 'single' : 'zip'
    const subtitles = 'none'
    const filter = parseSelectionFilter(params)
    const id = exportIdOf(params.get('export'))
    if (exportCancels.has(id) || exports.get(id)?.state === 'running') throw new Error('INVALID_INPUT')
    const state = { state: 'running', done: 0, total: 0, bytes: 0, error: null }
    // Occupy first: a refused export must not leave a progress entry that stays
    // `running` forever.
    const isolated = format === 'mp3' && typeof makeEncoder === 'function' ? makeEncoder() : null
    const bookEncode = isolated?.encodePcm ?? encodePcm
    let disposed = false
    function disposeIsolated() {
      if (disposed || !isolated) return
      disposed = true
      void isolated.dispose?.().catch(() => {})
    }
    const release = occupy({ book })
    const cancel = new AbortController()
    exportCancels.set(id, cancel)
    const signal = AbortSignal.any([request.signal, cancel.signal])
    exports.set(id, state)
    function finish(next, error) {
      disposeIsolated()
      release()
      if (exportCancels.get(id) === cancel) exportCancels.delete(id)
      state.state = next
      if (error) state.error = error.message ?? String(error)
      const timer = setTimeout(() => { if (exports.get(id) === state) exports.delete(id) }, EXPORT_TTL)
      timer.unref?.()
    }
    try {
      const dsp = await readAudioDsp()
      const plan = await planBook(book, format, signal, { ...filter, requireSameFormat: mode === 'single', audioDsp: dsp })
      signal.throwIfAborted()
      state.total = plan.ready.length
      if (!plan.ready.length) {
        throw Object.assign(new Error('AUDIO_INCOMPLETE'), { details: { ready: 0, total: plan.chapters.length } })
      }
      assertComplianceConfirmed(params, plan.complianceTier)
      if (mode === 'single' && format === 'wav' && singleBookWavBytes(plan) > EXPORT_LIMIT - 36) throw new Error('WAV_FORMAT_MISMATCH')
      if (estimateZip(plan, format, { mode, subtitles }) > ZIP_LIMIT) throw new Error('ZIP_TOO_LARGE')
      const baseName = sanitizeName(plan.title, '小说配音（LaiVox）')
      if (mode === 'single') {
        const iterator = singleBookAudio(plan, format, signal, state, bookEncode, dsp)[Symbol.asyncIterator]()
        const stream = downloadStream(iterator, signal, finish, bytes => { state.bytes += bytes })
        const contentType = format === 'wav' ? 'audio/wav' : 'audio/mpeg'
        return new Response(stream, { headers: { 'Content-Type': contentType, 'Content-Disposition': attachment(`${baseName}.${format}`) } })
      }
      const entries = entriesFor(plan, format, state, null, bookEncode, signal, dsp)
      const name = baseName + '.zip'
      const disposition = attachment(name)
      const zip = createZipStream(entries)
      const reader = zip.getReader()
      const stream = downloadStream({
        next: () => reader.read(),
        return() {
          try { return reader.cancel() }
          finally { reader.releaseLock() }
        },
      }, signal, (state, error) => {
        if (state === 'done') reader.releaseLock()
        finish(state, error)
      }, bytes => { state.bytes += bytes })
      return new Response(stream, { headers: { 'Content-Type': 'application/zip', 'Content-Disposition': disposition } })
    } catch (error) {
      finish(signal.aborted ? 'cancelled' : 'error', signal.aborted ? undefined : error)
      throw error
    }
  })

  route('media/stems', 'GET', async (request, params) => {
    const chapterId = params.get('chapterId')
    if (typeof chapterId !== 'string' || !chapterId) throw new Error('INVALID_INPUT')
    assertComplianceConfirmed(params, 'standard_byok_edge')
    const mode = params.get('mode') === 'clips' ? 'clips' : 'aligned'
    const format = params.get('format') === 'mp3' ? 'mp3' : 'wav'
    const allowPartial = params.get('allowPartial') === '1'
    const id = exportIdOf(params.get('export'))
    if (exportCancels.has(id) || exports.get(id)?.state === 'running') throw new Error('INVALID_INPUT')

    const chapter = await library.chapter(chapterId)
    if (!chapter) throw new Error('CHAPTER_NOT_FOUND')
    const isolated = format === 'mp3' && typeof makeEncoder === 'function' ? makeEncoder() : null
    const stemsEncode = isolated?.encodePcm ?? encodePcm
    let disposed = false
    function disposeIsolated() {
      if (disposed || !isolated) return
      disposed = true
      void isolated.dispose?.().catch(() => {})
    }
    const state = { state: 'running', done: 0, total: 0, bytes: 0, error: null }
    const release = occupy({ book: chapter.book, chapter: chapterId })
    const cancel = new AbortController()
    exportCancels.set(id, cancel)
    const signal = AbortSignal.any([request.signal, cancel.signal])
    exports.set(id, state)
    function finish(next, error) {
      disposeIsolated()
      release()
      if (exportCancels.get(id) === cancel) exportCancels.delete(id)
      state.state = next
      if (error) state.error = error.message ?? String(error)
      const timer = setTimeout(() => { if (exports.get(id) === state) exports.delete(id) }, EXPORT_TTL)
      timer.unref?.()
    }
    try {
      const plan = await planStemsExport(library, chapterId, { mode, format, includeSnapshot: true }, signal)
      signal.throwIfAborted()
      if (!plan.ready || !plan.tracks.length) {
        throw Object.assign(new Error('AUDIO_INCOMPLETE'), { details: { ready: plan.readyParts, total: plan.totalParts } })
      }
      assertComplianceConfirmed(params, plan.complianceTier)
      if ((plan.missingCount > 0 || plan.partsOpen) && !allowPartial) {
        throw Object.assign(new Error('AUDIO_INCOMPLETE'), { details: { ready: plan.readyParts, total: plan.totalParts, missing: plan.missingCount } })
      }
      if (plan.exceedsLimit) throw new Error('ZIP_TOO_LARGE')

      const { readyPartsList, keys, dsp, gapPlan } = plan._snapshot
      const loudnessTarget = dsp?.loudnessTarget ?? DEFAULT_LOUDNESS_TARGET
      const sliceBytes = Math.max(2, plan.rate * plan.channels * 2 * PCM_SLICE_SECONDS)
      state.total = mode === 'aligned'
        ? plan.tracks.length
        : plan.tracks.reduce((sum, track) => sum + track.clipCount, 0)

      async function decodeVerifiedPcm(partKey, keyRow) {
        const audio = await library.audio(chapterId, partKey)
        if (!audio) throw new Error('AUDIO_MISSING')
        const pcm = await decodeStoredAudio(audio, signal)
        const expected = logicalPcmBytes(audio.frames != null ? audio : keyRow)
        if (expected > 0 && pcm.byteLength !== expected) throw new Error('STORED_AUDIO_DECODE_FAILED')
        return { pcm, rate: audio.rate ?? keyRow.rate ?? plan.rate, channels: audio.channels ?? keyRow.channels ?? plan.channels }
      }

      async function* alignedPcmForRole(targetRole) {
        for (let index = 0; index < readyPartsList.length; index++) {
          signal.throwIfAborted()
          const gapBytes = index > 0 ? (gapPlan.gapsBytes?.[index - 1] ?? 0) : 0
          if (gapBytes > 0) yield* yieldSilence(gapBytes, sliceBytes, signal)
          const part = readyPartsList[index]
          const keyRow = keys.get(part.key)
          const srcRate = keyRow.rate || plan.rate
          const srcFrames = logicalFrames(keyRow)
          const dstFrames = srcRate === plan.rate ? srcFrames : Math.max(srcFrames > 0 ? 1 : 0, Math.round(srcFrames * plan.rate / srcRate))
          const dstBytes = dstFrames * plan.channels * 2
          if ((part.roleId || 'narrator') !== targetRole) {
            yield* yieldSilence(dstBytes, sliceBytes, signal)
            continue
          }
          const raw = await decodeVerifiedPcm(part.key, keyRow)
          let pcm = loudnessTarget && loudnessTarget !== 'off'
            ? applySoftLoudness(raw.pcm, loudnessTarget, raw.rate, raw.channels)
            : raw.pcm
          pcm = resamplePcm16(pcm, raw.rate, raw.channels, plan.rate, plan.channels, dstFrames)
          if (pcm.byteLength !== dstBytes) throw new Error('STORED_AUDIO_DECODE_FAILED')
          for (let offset = 0; offset < pcm.byteLength; offset += sliceBytes) {
            signal.throwIfAborted()
            yield pcm.subarray(offset, Math.min(pcm.byteLength, offset + sliceBytes))
          }
        }
      }

      async function* clipPcm(part, keyRow, dstRate, dstChannels, dstFrames, dstBytes) {
        signal.throwIfAborted()
        const raw = await decodeVerifiedPcm(part.key, keyRow)
        let pcm = loudnessTarget && loudnessTarget !== 'off'
          ? applySoftLoudness(raw.pcm, loudnessTarget, raw.rate, raw.channels)
          : raw.pcm
        pcm = resamplePcm16(pcm, raw.rate, raw.channels, dstRate, dstChannels, dstFrames)
        if (pcm.byteLength !== dstBytes) throw new Error('STORED_AUDIO_DECODE_FAILED')
        for (let offset = 0; offset < pcm.byteLength; offset += sliceBytes) {
          signal.throwIfAborted()
          yield pcm.subarray(offset, Math.min(pcm.byteLength, offset + sliceBytes))
        }
      }

      const entries = []
      const manifestTracks = []
      if (mode === 'aligned') {
        if (format === 'wav' && plan.totalBytes > EXPORT_LIMIT - 36) throw new Error('WAV_FORMAT_MISMATCH')
        for (const track of plan.tracks) {
          const content = (async function* () {
            if (format === 'wav') {
              yield wavHeader(plan.totalBytes, plan.rate, plan.channels)
              yield* alignedPcmForRole(track.roleId)
            } else {
              yield* stemsEncode(plan.rate, plan.channels, alignedPcmForRole(track.roleId))
            }
          })()
          entries.push({ name: track.fileName, content: progressContent(content, state) })
          manifestTracks.push({
            roleId: track.roleId,
            roleName: track.roleName,
            file: track.fileName,
            clipCount: track.clipCount,
            durationMs: track.durationMs,
            engines: track.engines,
          })
        }
      } else {
        for (const track of plan.tracks) {
          const clipFiles = []
          let seq = 0
          for (const part of readyPartsList) {
            if ((part.roleId || 'narrator') !== track.roleId) continue
            const keyRow = keys.get(part.key)
            seq += 1
            const srcRate = keyRow.rate || plan.rate
            const clipRate = (format === 'mp3' && !mp3RateSupported(srcRate)) ? plan.rate : srcRate
            const clipChannels = keyRow.channels || 1
            const srcFrames = logicalFrames(keyRow)
            const clipFrames = clipRate === srcRate ? srcFrames : Math.max(srcFrames > 0 ? 1 : 0, Math.round(srcFrames * clipRate / srcRate))
            const clipBytes = clipFrames * clipChannels * 2
            const fileName = `stems/${track.safeRole}/${String(seq).padStart(3, '0')}-${track.safeRole}.${format}`
            clipFiles.push(fileName)
            const content = (async function* () {
              if (format === 'wav') {
                yield wavHeader(clipBytes, clipRate, clipChannels)
                yield* clipPcm(part, keyRow, clipRate, clipChannels, clipFrames, clipBytes)
              } else {
                yield* stemsEncode(clipRate, clipChannels, clipPcm(part, keyRow, clipRate, clipChannels, clipFrames, clipBytes))
              }
            })()
            entries.push({ name: fileName, content: progressContent(content, state) })
          }
          manifestTracks.push({
            roleId: track.roleId,
            roleName: track.roleName,
            files: clipFiles,
            clipCount: track.clipCount,
            durationMs: track.durationMs,
            engines: track.engines,
          })
        }
      }

      const manifest = {
        chapterId: plan.chapterId,
        chapterTitle: plan.title,
        ordinal: plan.ordinal,
        mode: plan.mode,
        format: plan.format,
        sampleRate: plan.rate,
        channels: plan.channels,
        totalDurationMs: plan.totalDurationMs,
        missingCount: plan.missingCount,
        tracks: manifestTracks,
      }
      entries.push({ name: 'manifest.json', content: Buffer.from(JSON.stringify(manifest, null, 2)) })

      const baseName = `${String(plan.ordinal).padStart(3, '0')}-${sanitizeName(plan.title, '章节')}-stems-${mode}.zip`
      const zip = createZipStream(entries)
      const reader = zip.getReader()
      const stream = downloadStream({
        next: () => reader.read(),
        return() {
          try { return reader.cancel() }
          finally { reader.releaseLock() }
        },
      }, signal, (doneState, error) => {
        if (doneState === 'done') reader.releaseLock()
        finish(doneState, error)
      }, bytes => { state.bytes += bytes })
      return new Response(stream, { headers: { 'Content-Type': 'application/zip', 'Content-Disposition': attachment(baseName) } })
    } catch (error) {
      finish(signal.aborted ? 'cancelled' : 'error', signal.aborted ? undefined : error)
      throw error
    }
  })

  route('media/excerpt', 'GET', () => Response.json({ error: 'EXPORT_DISABLED' }, { status: 403 }))

  let jobsApi = null
  return { bindJobs(jobs) { jobsApi = jobs },
  async clear(target) {
    const row = target.chapter ? await library.chapterHeader(target.chapter) : null
    if (target.chapter && !row) throw new Error('CHAPTER_NOT_FOUND')
    const scope = { book: row?.book ?? target.book, chapter: target.chapter }
    jobsApi?.beginClear?.(scope)
    try {
      await jobsApi?.stopForClear?.(scope)
      const release = occupy({ ...scope, clear: true })
      try {
        let res
        try {
          res = await library.clearAudio(target)
        } catch (error) {
          if (error?.message === 'PLAYBACK_CONFLICT' && !target?.expectedPlaybackRevByChapter) {
            res = await library.clearAudio({ chapter: target.chapter, book: target.book })
          } else {
            throw error
          }
        }
        const clearedChapterIds = Array.isArray(res?.clearedChapterIds)
          ? res.clearedChapterIds
          : (target.chapter ? [target.chapter] : [])
        if (target.chapter) evictChapter(target.chapter)
        else for (const cid of clearedChapterIds) evictChapter(cid)
        return { ...(res && typeof res === 'object' ? res : { ok: true }), clearedChapterIds }
      }
      finally { release() }
    } finally {
      jobsApi?.endClear?.(scope)
    }
  },
  evictChapter,
  isScopeBusy(scope = {}) {
    if (!scope?.book) return false
    for (const other of active) {
      if (other.book !== scope.book) continue
      if (!other.chapter || !scope.chapter || other.chapter === scope.chapter) return true
    }
    return false
  },
  // Books being exported or cleared right now; stale-audio cleanup leaves them alone.
  busyBooks: () => [...new Set([...active].map(scope => scope.book).filter(Boolean))],
  async guardScope(scope, fn, errorCode = 'BOOK_EXPORTING') {
    const release = occupy({ ...scope, clear: true }, errorCode)
    try { return await fn() }
    finally { release() }
  },
  async guardBook(book, fn) {
    const release = occupy({ book, clear: true }, 'BOOK_EXPORTING')
    try { return await fn() }
    finally { release() }
  } }
}
