import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { MPEGDecoder } from 'mpg123-decoder'
import yauzl from 'yauzl'
import { isCustomEngineId } from '../domain/engine-caps.mjs'
import { emotions } from '../domain/production.mjs'
import { partsFromLines, SCRIPT_VERSION } from '../domain/script-lines.mjs'
import { segmentChapter, segmentVersion } from '../domain/segment.mjs'
import { createZipStream } from './zip.mjs'
import { encodeWav, readWav } from './wav.mjs'
import { logicalFrames } from './stored-audio.mjs'
import { collectSegmentEngine, finalizeCompliance, sanitizeName } from './media.mjs'
import {
  ARCHIVE_LAIVOX_MAX_BYTES, decryptLaivoxArchive, decryptLaivoxArchiveFile,
  encodeLaivoxArchive, encryptLaivoxArchive, encryptLaivoxArchiveFile,
  LAIVOX_ARCHIVE_FORMAT, parseLaivoxArchive, parseLaivoxArchiveFile, sniffLaivoxArchive,
  validateAudioEntriesInBounds, writePlainLaivoxArchiveFile,
} from './laivox-archive.mjs'

export const ARCHIVE_MAX_TOTAL_BYTES = 50 * 1024 * 1024
export const ARCHIVE_MAX_JSON_BYTES = 10 * 1024 * 1024
export const ARCHIVE_MAX_ENTRIES = 2000
export { ARCHIVE_LAIVOX_MAX_BYTES }

const SENSITIVE_KEY_NAMES = new Set(['apikey', 'api_key', 'token', 'secret', 'password', 'authorization', 'cookie', 'credentials'])
const ALLOWED_EMOTIONS = new Set(emotions)
const truncateCodePoints = (value, max) => [...String(value ?? '')].slice(0, max).join('')

const PROVIDER_KIND_MAP = {
  openai: 'openai-compat',
  'openai-compat': 'openai-compat',
  siliconflow: 'siliconflow',
  minimax: 'minimax',
  breeze: 'breeze',
  local: 'local-http',
  'local-http': 'local-http',
  custom: 'custom',
}

function stripSensitiveDeep(value) {
  if (Array.isArray(value)) return value.map(stripSensitiveDeep)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_NAMES.has(k.toLowerCase())) continue
      out[k] = stripSensitiveDeep(v)
    }
    return out
  }
  return value
}

function lookupManifest(manifests, key) {
  if (!manifests || typeof key !== 'string' || !key) return null
  if (manifests instanceof Map) return manifests.get(key) ?? null
  return Object.hasOwn(manifests, key) ? manifests[key] : null
}

import { isEngineVoiceKey, sanitizeAutoBindings, sanitizeReadingVoices } from '../domain/book-voice-config.mjs'

function sanitizeArchiveRoleVoices(voices = {}, manifests = null) {
  const bindings = []
  if (voices?.override?.engine && voices?.override?.voiceId) {
    const eng = voices.override.engine
    const manifest = lookupManifest(manifests, eng)
    bindings.push({
      slot: 'override',
      engineRef: eng,
      engineKind: manifest?.provider ?? (eng.startsWith('custom:') ? 'custom' : eng),
      ...(manifest?.model ? { modelHint: manifest.model } : {}),
      voiceId: voices.override.voiceId,
    })
  }
  for (const [engineRef, voiceId] of Object.entries(voices ?? {})) {
    if (!isEngineVoiceKey(engineRef) || typeof voiceId !== 'string' || !voiceId) continue
    const manifest = lookupManifest(manifests, engineRef)
    bindings.push({
      slot: 'default',
      engineRef,
      engineKind: manifest?.provider ?? (engineRef.startsWith('custom:') ? 'custom' : engineRef),
      ...(manifest?.model ? { modelHint: manifest.model } : {}),
      voiceId,
    })
  }
  const autoBindings = sanitizeAutoBindings(voices?.autoBindings)
  return {
    locked: voices?.locked === true,
    bindings,
    ...(autoBindings ? { autoBindings } : {}),
  }
}

function extractPresetVoiceMapFromRoles(roles = []) {
  const voiceMap = []
  for (const role of roles) {
    if (!role?.name) continue
    const voices = role.voices ?? {}
    if (voices.override?.engine && voices.override?.voiceId) {
      voiceMap.push({ rolePattern: role.name, engineRef: voices.override.engine, voiceId: voices.override.voiceId, slot: 'override' })
    }
    for (const [engineRef, voiceId] of Object.entries(voices)) {
      if (!isEngineVoiceKey(engineRef) || typeof voiceId !== 'string' || !voiceId) continue
      voiceMap.push({ rolePattern: role.name, engineRef, voiceId, slot: 'primary' })
    }
  }
  return voiceMap
}

function sanitizeLinesForExport(editorial, text) {
  if (editorial?.version === 3 && Array.isArray(editorial.lines)) {
    return editorial.lines.map((line, index) => ({
      id: Number.isSafeInteger(line.id) ? line.id : index,
      roleId: line.roleId ?? 'narrator',
      emotion: ALLOWED_EMOTIONS.has(line.emotion) ? line.emotion : 'neutral',
      intensity: !ALLOWED_EMOTIONS.has(line.emotion) || line.emotion === 'neutral'
        ? 0
        : (Number.isInteger(line.intensity) && [0, 1, 2].includes(line.intensity) ? line.intensity : 0),
      source: line.source ?? text.slice(line.start ?? 0, line.end ?? 0),
      content: line.content ?? '',
      start: line.start ?? 0,
      end: line.end ?? 0,
      ...(Number.isSafeInteger(line.line) ? { line: line.line } : {}),
      ...(line.instruct ? { instruct: line.instruct } : {}),
      ...(line.edited ? { edited: true } : {}),
      ...(line.edited && line.autoGenerated ? { autoGenerated: true } : {}),
      ...(line.synthetic ? { synthetic: true } : {}),
      ...(line.manualLocked ? { manualLocked: true } : {}),
    }))
  }
  return null
}

function normalizeImportedLines(text, rawLines, validRoleIds) {
  if (!Array.isArray(rawLines) || !rawLines.length) return []
  const body = typeof text === 'string' ? text : ''
  const usedIds = new Set()
  let nextId = 0
  let cursor = 0
  const lines = []
  for (let i = 0; i < rawLines.length; i++) {
    const item = rawLines[i]
    if (!item || typeof item !== 'object') continue
    let id = Number.isSafeInteger(item.id) && item.id >= 0 ? item.id : nextId
    while (usedIds.has(id)) id += 1
    usedIds.add(id)
    nextId = Math.max(nextId, id + 1)

    const roleId = typeof item.roleId === 'string' && (item.roleId === 'narrator' || validRoleIds.has(item.roleId))
      ? item.roleId
      : 'narrator'
    const emotion = ALLOWED_EMOTIONS.has(item.emotion) ? item.emotion : 'neutral'
    const intensity = emotion === 'neutral' ? 0 : ([0, 1, 2].includes(item.intensity) ? item.intensity : 0)

    let start = Number.isSafeInteger(item.start) ? item.start : -1
    let end = Number.isSafeInteger(item.end) ? item.end : -1
    let content = String(item.content ?? item.text ?? '').trim()
    let source = ''
    if (body.length > 0 && start >= 0 && end > start && end <= body.length) {
      source = body.slice(start, end)
      if (!content) content = source.trim()
      cursor = Math.max(cursor, end)
    } else if (body.length > 0) {
      const idx = content ? body.indexOf(content, cursor) : -1
      if (idx >= 0) {
        start = idx
        end = idx + content.length
        source = body.slice(start, end)
        cursor = end
      } else if (cursor < body.length) {
        start = cursor
        end = Math.min(body.length, cursor + Math.max(1, content.length))
        source = body.slice(start, end)
        if (!content) content = source.trim()
        cursor = end
      } else {
        continue
      }
    } else {
      continue
    }
    if (!content) content = source.trim() || ' '
    lines.push({
      id,
      roleId,
      emotion,
      intensity,
      source,
      content,
      start,
      end,
      ...(Number.isSafeInteger(item.line) && item.line >= 0 ? { line: item.line } : {}),
      ...(item.instruction || item.instruct ? { instruct: String(item.instruction ?? item.instruct).slice(0, 160) } : {}),
      ...(item.edited ? { edited: true } : {}),
      ...(item.edited && item.autoGenerated ? { autoGenerated: true } : {}),
      ...(item.synthetic ? { synthetic: true } : {}),
      ...(item.manualLocked ? { manualLocked: true } : {}),
    })
  }
  return lines
}

function sanitizeImportedEditorial(editorial, text, validRoleIds) {
  if (!editorial || typeof editorial !== 'object' || Array.isArray(editorial)) return null
  if (editorial.version !== SCRIPT_VERSION || !Array.isArray(editorial.lines)) return null
  const lines = normalizeImportedLines(text, editorial.lines, validRoleIds)
  if (!lines.length) return null
  const removed = Array.isArray(editorial.removed)
    ? editorial.removed.filter(idx => Number.isSafeInteger(idx) && idx >= 0)
    : []
  const omittedRanges = Array.isArray(editorial.omittedRanges)
    ? editorial.omittedRanges
      .filter(r => r && Number.isSafeInteger(r.start) && Number.isSafeInteger(r.end) && r.start >= 0 && r.end > r.start && r.end <= text.length)
      .map(r => ({ start: r.start, end: r.end }))
    : []
  return {
    version: SCRIPT_VERSION,
    cast: editorial.cast === true || lines.length > 0,
    cleaned: editorial.cleaned === true || removed.length > 0 || omittedRanges.length > 0,
    removed,
    omittedRanges,
    lines,
  }
}

async function loadAllChapters(library, bookId) {
  const all = []
  for (let offset = 0; ; offset += 80) {
    const page = await library.chapters(bookId, offset)
    all.push(...page)
    if (page.length < 80 || all.length >= 5000) break
  }
  return all
}

async function loadBookLexicon(library, bookId) {
  const items = (await library.listLexicon?.(`book:${bookId}`)) ?? []
  return items.map(item => ({
    term: item.term,
    replacement: item.replacement,
    precededBy: item.precededBy ?? '',
    followedBy: item.followedBy ?? '',
    caseSensitive: Boolean(item.caseSensitive),
    enabled: item.enabled !== false,
    priority: Number.isInteger(item.priority) ? item.priority : 0,
  }))
}

async function playableAudioJob(library, chapterRow, keysMap) {
  const jobs = await library.chapterJobs(chapterRow.id, chapterRow.rev)
  for (const job of jobs) {
    if (job?.spec?.purpose !== 'generate' || !Array.isArray(job.progress?.parts) || !job.progress.parts.length) continue
    if (job.state === 'completed' || job.progress.parts.every(p => keysMap.has(p.key))) return job
  }
  const hist = await library.historicalAudioJob(chapterRow.id)
  if (hist?.spec?.purpose === 'generate' && Array.isArray(hist.progress?.parts) && hist.progress.parts.some(p => keysMap.has(p.key))) {
    return hist
  }
  return null
}

export async function buildCrossAppCastPayload(library, bookId, { manifests = null } = {}) {
  const chapters = await loadAllChapters(library, bookId)
  if (!chapters.length) throw new Error('BOOK_NOT_FOUND')
  const firstDetail = await library.chapterDetail(chapters[0].id)
  const roles = (await library.roles(bookId)) ?? []
  const settings = (await library.settings?.())?.values ?? {}
  const lexicon = await loadBookLexicon(library, bookId)

  return {
    format: 'laivox-cross-app-cast',
    schemaVersion: 1,
    exportedAt: Date.now(),
    bookTitle: firstDetail.bookTitle,
    defaultEngine: firstDetail.bookDefaultEngine ?? settings.engine ?? 'edge',
    defaultMode: settings.mode ?? 'multi',
    roles: roles.map(role => ({
      id: role.id,
      name: role.name,
      gender: role.gender ?? '',
      age: role.age ?? '',
      ...(role.meta != null ? { meta: stripSensitiveDeep(role.meta) } : {}),
      ...sanitizeArchiveRoleVoices(role.voices, manifests),
    })),
    lexicon,
  }
}

export async function exportProjectArchive(library, bookId, { includePreset = true, manifests = null } = {}) {
  if (typeof bookId !== 'string' || !bookId.trim()) throw new Error('INVALID_INPUT')
  const id = bookId.trim()
  const chapters = await loadAllChapters(library, id)
  if (!chapters.length) throw new Error('BOOK_NOT_FOUND')
  const firstDetail = await library.chapterDetail(chapters[0].id)
  const bookTitle = firstDetail.bookTitle
  const roles = (await library.roles(id)) ?? []
  const lexicon = await loadBookLexicon(library, id)
  const settings = (await library.settings?.())?.values ?? {}
  const castPayload = await buildCrossAppCastPayload(library, id, { manifests })

  const presetTitle = `${truncateCodePoints(bookTitle, 60)} 配方`
  const project = {
    format: 'laivox-project-archive',
    schemaVersion: 1,
    exportedAt: Date.now(),
    book: {
      title: bookTitle,
      voiceRule: firstDetail.voiceRule ?? 2,
      defaultEngine: firstDetail.bookDefaultEngine ?? null,
      editorialProvider: firstDetail.bookEditorialProvider ?? null,
      ...(firstDetail.readingVoices && Object.keys(sanitizeReadingVoices(firstDetail.readingVoices)).length
        ? { readingVoices: sanitizeReadingVoices(firstDetail.readingVoices) }
        : {}),
    },
    roles: castPayload.roles,
    ...(includePreset ? {
      preset: {
        name: presetTitle,
        defaultEngine: firstDetail.bookDefaultEngine ?? settings.engine ?? 'edge',
        defaultMode: settings.mode ?? 'multi',
        voiceMap: extractPresetVoiceMapFromRoles(roles),
        lexicon,
        audioDsp: stripSensitiveDeep(settings.audioDsp ?? {}),
      },
    } : {}),
  }

  const entries = [
    { name: 'project.json', content: Buffer.from(JSON.stringify(project, null, 2), 'utf8') },
    { name: 'lexicon.json', content: Buffer.from(JSON.stringify({ rules: lexicon }, null, 2), 'utf8') },
    { name: 'cross-app-cast.json', content: Buffer.from(JSON.stringify(castPayload, null, 2), 'utf8') },
  ]

  for (const row of chapters) {
    const detail = await library.chapterDetail(row.id)
    const lines = sanitizeLinesForExport(detail.editorial, detail.text)
    const chapterData = {
      ordinal: detail.ordinal,
      title: detail.title,
      text: detail.text,
      editorial: lines ? {
        version: SCRIPT_VERSION,
        cast: Boolean(detail.editorial?.cast),
        cleaned: Boolean(detail.editorial?.cleaned),
        removed: Array.isArray(detail.editorial?.removed) ? detail.editorial.removed : [],
        omittedRanges: Array.isArray(detail.editorial?.omittedRanges) ? detail.editorial.omittedRanges : [],
        lines,
      } : null,
    }
    const slug = sanitizeName(detail.title, `chapter-${detail.ordinal}`)
    entries.push({
      name: `chapters/${String(detail.ordinal).padStart(4, '0')}-${slug}.json`,
      content: Buffer.from(JSON.stringify(chapterData, null, 2), 'utf8'),
    })
  }

  return {
    fileName: `${sanitizeName(bookTitle, 'project')}.lvproj.zip`,
    stream: createZipStream(entries),
    entries,
  }
}

export async function planLaivoxBookExport(library, bookId, signal) {
  if (typeof bookId !== 'string' || !bookId.trim()) throw new Error('INVALID_INPUT')
  const chapters = await loadAllChapters(library, bookId.trim())
  if (!chapters.length) throw new Error('BOOK_NOT_FOUND')
  const first = await library.chapterDetail(chapters[0].id)
  const usedEngines = new Set()
  let audioSegments = 0
  const audioKeyMap = typeof library.audioKeysForChapters === 'function'
    ? await library.audioKeysForChapters(chapters.map(row => row.id))
    : null
  for (const row of chapters) {
    signal?.throwIfAborted?.()
    if (!row.hasAudio) continue
    const keys = new Map((audioKeyMap?.get(row.id) ?? await library.audioKeys(row.id)).map(item => [item.key, item]))
    const job = await playableAudioJob(library, row, keys)
    if (!job) continue
    for (const part of job.progress.parts) {
      const keyRow = keys.get(part.key)
      if (!keyRow) continue
      audioSegments += 1
      usedEngines.add(collectSegmentEngine(part, keyRow, job))
    }
  }
  const compliance = audioSegments > 0
    ? finalizeCompliance(usedEngines)
    : { enginesUsed: [], complianceTier: 'standard_byok_edge', disclaimerRequired: true }
  return {
    bookId: bookId.trim(),
    title: first.bookTitle,
    chapterCount: chapters.length,
    audioSegments,
    ...compliance,
  }
}

function originForEngine(srcEngine) {
  if (srcEngine === 'laivox') return 'remote'
  if (isCustomEngineId(srcEngine)) return 'byok'
  return 'edge'
}

export async function exportLaivoxBookArchive(library, bookId, { encrypted = false, manifests = null, tmpDir = null, signal } = {}) {
  if (typeof bookId !== 'string' || !bookId.trim()) throw new Error('INVALID_INPUT')
  const id = bookId.trim()
  const chapters = await loadAllChapters(library, id)
  if (!chapters.length) throw new Error('BOOK_NOT_FOUND')
  const firstDetail = await library.chapterDetail(chapters[0].id)
  const bookTitle = firstDetail.bookTitle
  const roles = (await library.roles(id)) ?? []
  const roleMap = new Map(roles.map(r => [r.id, r]))
  const lexicon = await loadBookLexicon(library, id)

  const archiveChapters = []
  const audioEntries = []
  const blobSources = []
  let offset = 0

  for (const row of chapters) {
    signal?.throwIfAborted?.()
    const detail = await library.chapterDetail(row.id)
    const keys = new Map((await library.audioKeys(row.id)).map(item => [item.key, item]))
    const job = await playableAudioJob(library, row, keys)

    const presentAudioParts = []
    if (job) {
      for (const part of job.progress.parts) {
        const keyRow = keys.get(part.key)
        if (!keyRow) continue
        presentAudioParts.push({ part, keyRow })
      }
    }

    let scriptSourceParts
    if (presentAudioParts.length > 0) {
      scriptSourceParts = presentAudioParts.map(item => item.part)
    } else {
      const cleanLines = sanitizeLinesForExport(detail.editorial, detail.text)
      scriptSourceParts = cleanLines ?? partsFromLines(null, detail.text) ?? segmentChapter(detail.text, detail.editorial?.removed, segmentVersion(detail.editorial))
    }

    const usedRoleNames = []
    const seenRoleName = new Set()
    const scriptList = scriptSourceParts.map((line, index) => {
      const roleName = line.roleId === 'narrator' ? '旁白' : (roleMap.get(line.roleId)?.name ?? '旁白')
      if (roleName && roleName !== '旁白' && !seenRoleName.has(roleName)) {
        seenRoleName.add(roleName)
        usedRoleNames.push(roleName)
      }
      return {
        index,
        role: roleName,
        roleId: line.roleId ?? 'narrator',
        content: line.content ?? line.text ?? detail.text.slice(line.start ?? 0, line.end ?? 0),
        source: line.source ?? detail.text.slice(line.start ?? 0, line.end ?? 0),
        start: line.start ?? 0,
        end: line.end ?? 0,
        emotion: ALLOWED_EMOTIONS.has(line.emotion) ? line.emotion : 'neutral',
        intensity: Number.isInteger(line.intensity) ? line.intensity : 0,
        instruction: line.instruct ?? '',
        ...(line.manualLocked ? { manualLocked: true } : {}),
        edited: Boolean(line.edited),
        ...(line.autoGenerated ? { autoGenerated: true } : {}),
        hasAudio: presentAudioParts.some(({ part }) => (part.sourceIds ?? [part.id]).includes(line.id) || part.id === index),
      }
    })

    const hasAudioForChapter = presentAudioParts.length > 0
    const missingAudio = scriptList.some(line => line.hasAudio !== true)
    archiveChapters.push({
      id: detail.id,
      bookId: id,
      title: detail.title,
      seq: detail.ordinal,
      libraryOrder: detail.ordinal,
      status: hasAudioForChapter ? (missingAudio ? 'partial' : 'synthesized') : 'cleaned',
      url: '',
      rawOcrText: detail.text,
      cleanContent: detail.text,
      characters: usedRoleNames,
      cleanCharacterNames: usedRoleNames,
      activeTrack: 'ai',
      scriptList,
      updatedAt: Date.now(),
    })

    for (let i = 0; i < presentAudioParts.length; i++) {
      signal?.throwIfAborted?.()
      const { part, keyRow } = presentAudioParts[i]
      const isRawPcm = keyRow.codec === 'pcm' || !keyRow.codec
      const outCodec = isRawPcm ? 'wav' : keyRow.codec
      const mimeType = outCodec === 'mp3' ? 'audio/mpeg' : 'audio/wav'
      const outLength = isRawPcm ? (keyRow.bytes + 44) : keyRow.bytes
      const srcEngine = collectSegmentEngine(part, keyRow, job)
      audioEntries.push({
        chapterId: detail.id,
        index: i,
        bytes: outLength,
        offset,
        length: outLength,
        origin: originForEngine(srcEngine),
        track: 'ai',
        codec: outCodec,
        mimeType,
        sampleRate: keyRow.rate,
        channels: keyRow.channels,
        frames: logicalFrames(keyRow),
        ...(Number.isInteger(keyRow.trimStart) ? { trimStart: keyRow.trimStart } : {}),
      })
      blobSources.push(async () => {
        const audioRow = await library.audio(row.id, part.key)
        if (!audioRow) throw new Error('AUDIO_MISSING')
        const rawPcm = audioRow.codec === 'pcm' || !audioRow.codec
        const buf = rawPcm
          ? encodeWav(audioRow.pcm, audioRow.rate, audioRow.channels)
          : Buffer.from(audioRow.pcm.buffer ?? audioRow.pcm, audioRow.pcm.byteOffset ?? 0, audioRow.pcm.byteLength)
        if (buf.length !== outLength) throw new Error('ARCHIVE_CORRUPT')
        return buf
      })
      offset += outLength
    }
  }

  const characters = roles
    .filter(r => r.id !== 'narrator')
    .map(r => ({
      id: r.id,
      name: r.name,
      description: '',
      gender: r.gender ?? '',
      age: r.age ?? '',
      voice_id: r.voices?.laivox || r.voices?.edge || '',
    }))

  const manifest = {
    format: LAIVOX_ARCHIVE_FORMAT,
    version: 2,
    exportedAt: Date.now(),
    kind: 'book',
    includeAudio: audioEntries.length > 0,
    book: {
      id,
      title: bookTitle,
      defaultEngine: firstDetail.bookDefaultEngine ?? null,
      editorialProvider: firstDetail.bookEditorialProvider ?? null,
      voiceRule: firstDetail.voiceRule ?? 2,
      characters,
      roles: roles.map(r => ({
        id: r.id,
        name: r.name,
        gender: r.gender ?? '',
        age: r.age ?? '',
        ...(r.meta != null ? { meta: stripSensitiveDeep(r.meta) } : {}),
        ...sanitizeArchiveRoleVoices(r.voices, manifests),
      })),
      lexicon,
    },
    chapters: archiveChapters,
    audio: audioEntries,
  }

  const fileName = `${sanitizeName(bookTitle, 'book')}.laivox`
  if (tmpDir) {
    await mkdir(tmpDir, { recursive: true })
    const plainPath = join(tmpDir, `export-plain-${randomUUID()}.tmp`)
    const encPath = encrypted ? join(tmpDir, `export-enc-${randomUUID()}.tmp`) : null
    try {
      await writePlainLaivoxArchiveFile(manifest, blobSources, plainPath, signal)
      if (encrypted && encPath) {
        await encryptLaivoxArchiveFile(plainPath, encPath, { ownerKey: 'public', signal })
        await rm(plainPath, { force: true }).catch(() => {})
      }
      const targetPath = encPath || plainPath
      let cleaned = false
      const cleanup = async () => {
        if (cleaned) return
        cleaned = true
        await rm(plainPath, { force: true }).catch(() => {})
        if (encPath) await rm(encPath, { force: true }).catch(() => {})
      }
      const nodeStream = createReadStream(targetPath)
      const webStream = Readable.toWeb(nodeStream)
      const reader = webStream.getReader()
      const wrapped = new ReadableStream({
        async pull(controller) {
          try {
            const { done, value } = await reader.read()
            if (done) {
              try { reader.releaseLock() } catch {}
              controller.close()
              await cleanup()
            } else {
              controller.enqueue(value)
            }
          } catch (error) {
            try { reader.releaseLock() } catch {}
            nodeStream.destroy()
            await cleanup()
            controller.error(error)
          }
        },
        async cancel() {
          try { await reader.cancel() } catch {}
          try { reader.releaseLock() } catch {}
          nodeStream.destroy()
          await cleanup()
        },
      })
      return {
        fileName,
        stream: wrapped,
        cleanup,
        encrypted: Boolean(encrypted),
        audioCount: audioEntries.length,
      }
    } catch (err) {
      await rm(plainPath, { force: true }).catch(() => {})
      if (encPath) await rm(encPath, { force: true }).catch(() => {})
      throw err
    }
  }

  const blobs = []
  for (const loader of blobSources) {
    blobs.push(await loader())
  }
  const plainBuffer = encodeLaivoxArchive(manifest, blobs)
  const finalBuffer = encrypted
    ? await encryptLaivoxArchive(plainBuffer, { ownerKey: 'public', signal })
    : plainBuffer

  return {
    fileName,
    buffer: finalBuffer,
    encrypted: Boolean(encrypted),
    audioCount: audioEntries.length,
  }
}

export function validateZipEntryPath(fileName) {
  if (typeof fileName !== 'string' || !fileName || fileName.length > 300) throw new Error('ARCHIVE_ENTRY_UNSAFE')
  if (/[\0\\:]/u.test(fileName) || fileName.startsWith('/')) throw new Error('ARCHIVE_ENTRY_UNSAFE')
  const segments = fileName.split('/')
  if (segments.some(seg => seg === '..' || seg === '.')) throw new Error('ARCHIVE_ENTRY_UNSAFE')
  return fileName
}

export async function readSafeZipEntries(zipBuffer, { maxTotalBytes = ARCHIVE_MAX_TOTAL_BYTES, maxJsonBytes = ARCHIVE_MAX_JSON_BYTES, maxEntries = ARCHIVE_MAX_ENTRIES } = {}) {
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer)
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buf, { lazyEntries: true, validateEntrySizes: false, decodeStrings: false }, (openErr, zip) => {
      if (openErr) return reject(new Error('ARCHIVE_INVALID'))
      const files = new Map()
      let totalDecoded = 0
      let entryCount = 0
      let settled = false
      const abort = err => {
        if (settled) return
        settled = true
        try { zip.close() } catch {}
        reject(err)
      }
      zip.on('error', err => {
        const msg = err?.message ?? ''
        if (/encrypted/iu.test(msg)) abort(new Error('ARCHIVE_ENTRY_UNSAFE'))
        else abort(new Error('ARCHIVE_CORRUPT'))
      })
      zip.on('entry', entry => {
        if (settled) return
        entryCount += 1
        if (entryCount > maxEntries) return abort(new Error('ARCHIVE_TOO_LARGE'))
        if ((entry.generalPurposeBitFlag & 0x1) !== 0) return abort(new Error('ARCHIVE_ENTRY_UNSAFE'))
        const rawName = Buffer.isBuffer(entry.fileName) ? entry.fileName.toString('utf8') : entry.fileName
        let cleanName
        try { cleanName = validateZipEntryPath(rawName) }
        catch (err) { return abort(err) }
        if (cleanName.endsWith('/')) { zip.readEntry(); return }
        if (files.has(cleanName)) return abort(new Error('ARCHIVE_ENTRY_UNSAFE'))
        const isJson = cleanName.toLowerCase().endsWith('.json')
        zip.openReadStream(entry, (streamErr, stream) => {
          if (streamErr) return abort(new Error('ARCHIVE_CORRUPT'))
          const chunks = []
          let entryDecoded = 0
          stream.on('data', chunk => {
            if (settled) return
            totalDecoded += chunk.byteLength
            entryDecoded += chunk.byteLength
            if (totalDecoded > maxTotalBytes || (isJson && entryDecoded > maxJsonBytes)) {
              try { stream.destroy() } catch {}
              abort(new Error('ARCHIVE_TOO_LARGE'))
              return
            }
            chunks.push(chunk)
          })
          stream.on('error', () => abort(new Error('ARCHIVE_CORRUPT')))
          stream.on('end', () => {
            if (settled) return
            files.set(cleanName, Buffer.concat(chunks))
            zip.readEntry()
          })
        })
      })
      zip.on('end', () => {
        if (settled) return
        settled = true
        resolve(files)
      })
      zip.readEntry()
    })
  })
}

function collectUnmappedEngines(roles = [], settings = null, preset = null) {
  const configuredCustoms = new Set((settings?.customEngines ?? []).map(e => `custom:${e.id}`))
  const seen = new Set()
  const unmapped = []
  for (const role of roles) {
    for (const binding of role.bindings ?? []) {
      const ref = binding?.engineRef
      if (!ref || !isCustomEngineId(ref) || configuredCustoms.has(ref)) continue
      const key = `${ref}\0${binding.engineKind ?? ''}\0${binding.modelHint ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      unmapped.push({
        engineRef: ref,
        engineKind: binding.engineKind ?? 'custom',
        modelHint: binding.modelHint ?? '',
        roleName: role.name,
      })
    }
  }
  const presetEng = preset?.defaultEngine
  if (presetEng && isCustomEngineId(presetEng) && !configuredCustoms.has(presetEng) && !unmapped.some(u => u.engineRef === presetEng)) {
    unmapped.push({
      engineRef: presetEng,
      engineKind: 'custom',
      modelHint: '',
      roleName: preset?.name || '项目配方默认引擎',
    })
  }
  return unmapped
}

function reconstructRoleVoices(role, settings) {
  const configuredCustoms = new Set((settings?.customEngines ?? []).map(e => `custom:${e.id}`))
  const voices = {}
  if (role.locked) voices.locked = true
  for (const binding of role.bindings ?? []) {
    if (!binding?.engineRef || !binding?.voiceId) continue
    if (isCustomEngineId(binding.engineRef) && !configuredCustoms.has(binding.engineRef)) continue
    if (binding.slot === 'override') {
      voices.override = { engine: binding.engineRef, voiceId: binding.voiceId }
    } else {
      voices[binding.engineRef] = binding.voiceId
    }
  }
  const autoBindings = sanitizeAutoBindings(role.autoBindings)
  if (autoBindings) {
    const filtered = {}
    for (const [ctxEng, entry] of Object.entries(autoBindings)) {
      if (isCustomEngineId(entry.engine) && !configuredCustoms.has(entry.engine)) continue
      filtered[ctxEng] = entry
    }
    if (Object.keys(filtered).length) voices.autoBindings = filtered
  }
  return voices
}

function resolveIncomingChapterLines(text, rawScriptList, roleByName) {
  if (!Array.isArray(rawScriptList) || !rawScriptList.length) {
    const parts = segmentChapter(text)
    return parts.length ? {
      version: SCRIPT_VERSION, cast: false, cleaned: false, removed: [], omittedRanges: [],
      lines: parts.map((part, index) => ({
        id: index, roleId: 'narrator', emotion: 'neutral', intensity: 0,
        source: part.text, content: part.text, start: part.start, end: part.end,
      })),
    } : null
  }
  const validRoleIds = new Set([...roleByName.values()].map(r => r.id))
  const mappedItems = rawScriptList.map(item => {
    const roleName = String(item?.role ?? '').trim()
    const roleId = item?.roleId && (item.roleId === 'narrator' || validRoleIds.has(item.roleId))
      ? item.roleId
      : (roleName && roleName !== '旁白' ? roleByName.get(roleName)?.id : 'narrator') ?? 'narrator'
    const hasExplicitEdited = Object.hasOwn(item ?? {}, 'edited')
    const hasExplicitAuto = item?.autoGenerated === true
    const next = hasExplicitAuto
      ? { ...item, roleId, edited: true, autoGenerated: true }
      : { ...item, roleId, edited: hasExplicitEdited ? item.edited === true : true }
    if (!hasExplicitAuto) delete next.autoGenerated
    return next
  })
  const lines = normalizeImportedLines(text, mappedItems, validRoleIds)
  return lines.length ? { version: SCRIPT_VERSION, cast: true, cleaned: true, removed: [], omittedRanges: [], lines } : null
}

function sniffAudioCodec(data) {
  if (!data || data.length < 3) return null
  if (data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF') return 'wav'
  if (data[0] === 0x49 && data[1] === 0x44 && data[2] === 0x33) return 'mp3'
  if (data[0] === 0xff && (data[1] & 0xe0) === 0xe0) return 'mp3'
  return null
}

let probeDecoderQueue = Promise.resolve()
async function probeMp3Meta(buf, fallbackRate, fallbackChannels, trimStart) {
  const prev = probeDecoderQueue
  let release
  probeDecoderQueue = new Promise(resolve => { release = resolve })
  await prev
  const decoder = new MPEGDecoder()
  try {
    await decoder.ready
    const decoded = decoder.decode(Buffer.from(buf))
    if (!decoded.errors.length && decoded.sampleRate && decoded.channelData?.length) {
      const rate = decoded.sampleRate
      let channels = Number.isInteger(fallbackChannels) && (fallbackChannels === 1 || fallbackChannels === 2)
        ? fallbackChannels
        : 1
      if (!fallbackChannels && decoded.channelData.length >= 2) {
        const ch0 = decoded.channelData[0]
        const ch1 = decoded.channelData[1]
        const probeLen = Math.min(ch0.length, 512)
        for (let i = 0; i < probeLen; i++) {
          if (Math.abs(ch0[i] - ch1[i]) > 1e-6) { channels = 2; break }
        }
      }
      const total = decoded.channelData[0].length
      const trim = Number.isInteger(trimStart) && trimStart >= 0 ? trimStart : 0
      return { rate, channels, frames: Math.max(1, total - trim), trimStart: trim }
    }
  } catch { /* fall back to entry hints */ }
  finally {
    try { decoder.free() } catch {}
    release()
  }
  return {
    rate: Number.isInteger(fallbackRate) && fallbackRate > 0 ? fallbackRate : 24000,
    channels: Number.isInteger(fallbackChannels) && fallbackChannels > 0 ? fallbackChannels : 1,
    frames: null,
    trimStart: Number.isInteger(trimStart) && trimStart >= 0 ? trimStart : 0,
  }
}

async function normalizeAudioBlobForImport(entry, data) {
  const codec = entry.codec || sniffAudioCodec(data) || 'pcm'
  if (codec === 'mp3') {
    const trimStart = Number.isInteger(entry.trimStart) && entry.trimStart >= 0 ? entry.trimStart : 0
    if (Number.isInteger(entry.frames) && entry.frames > 0 && Number.isInteger(entry.sampleRate) && entry.sampleRate > 0) {
      return {
        codec: 'mp3',
        rate: entry.sampleRate,
        channels: Number.isInteger(entry.channels) && entry.channels > 0 ? entry.channels : 1,
        frames: entry.frames,
        trimStart,
        payload: data,
      }
    }
    const probed = await probeMp3Meta(data, entry.sampleRate, entry.channels, trimStart)
    return {
      codec: 'mp3',
      rate: probed.rate,
      channels: probed.channels,
      frames: probed.frames,
      trimStart: probed.trimStart,
      payload: data,
    }
  }
  if (codec === 'wav') {
    const parsed = readWav(data)
    return {
      codec: 'wav',
      rate: parsed.rate,
      channels: parsed.channels,
      frames: Math.round(parsed.data.length / (parsed.channels * 2)),
      payload: data,
    }
  }
  const rate = Number.isInteger(entry.sampleRate) && entry.sampleRate > 0 ? entry.sampleRate : 24000
  const channels = Number.isInteger(entry.channels) && entry.channels > 0 ? entry.channels : 1
  return {
    codec: 'pcm',
    rate,
    channels,
    frames: Number.isInteger(entry.frames) ? entry.frames : Math.round(data.length / (channels * 2)),
    payload: data,
  }
}

function resolveImportedAudioEngine(entry) {
  if (!entry.origin || entry.origin === 'remote') return 'laivox'
  if (entry.origin === 'edge' || entry.origin === 'local' || entry.origin === 'byok') return 'edge'
  return 'laivox'
}

async function importParsedLaivoxArchive(library, manifest, audioBlobs, activeSettings) {
  const bookTitle = (manifest.book?.title || manifest.chapters[0]?.title || '导入有声书').slice(0, 180)
  const rawRoles = Array.isArray(manifest.book?.roles) && manifest.book.roles.length
    ? manifest.book.roles
    : (Array.isArray(manifest.book?.characters) ? manifest.book.characters : [])
  const roleByName = new Map()
  const cleanRoles = []
  for (const r of rawRoles) {
    if (!r?.name) continue
    const isNarrator = r.id === 'narrator' || r.name === '旁白'
    const roleId = isNarrator ? 'narrator' : (typeof r.id === 'string' && r.id ? r.id : randomUUID())
    const clean = {
      id: roleId,
      name: isNarrator ? '旁白' : String(r.name).slice(0, 48),
      gender: ['female', 'male', ''].includes(r.gender) ? r.gender : '',
      age: r.age ?? '',
      voices: reconstructRoleVoices(r, activeSettings),
      ...(r.meta && typeof r.meta === 'object' && !Array.isArray(r.meta) ? { meta: stripSensitiveDeep(r.meta) } : {}),
      bindings: r.bindings ?? [],
    }
    roleByName.set(clean.name, clean)
    cleanRoles.push(clean)
  }

  for (const ch of manifest.chapters) {
    for (const item of ch.scriptList ?? []) {
      const name = String(item?.role ?? '').trim()
      if (!name || name === '旁白' || roleByName.has(name)) continue
      const clean = { id: randomUUID(), name: name.slice(0, 48), gender: '', age: '', voices: {}, bindings: [] }
      roleByName.set(name, clean)
      cleanRoles.push(clean)
    }
  }

  const blobMap = new Map()
  for (const item of audioBlobs) {
    if (item.entry?.track && item.entry.track !== 'ai') continue
    const key = item.entry.chapterId
    if (!blobMap.has(key)) blobMap.set(key, [])
    blobMap.get(key).push(item)
  }
  const readBlob = async item => item.data ?? (typeof item.read === 'function' ? item.read() : null)

  const cleanChapters = []
  for (let idx = 0; idx < manifest.chapters.length; idx++) {
    const ch = manifest.chapters[idx]
    const text = String(ch.cleanContent ?? ch.rawOcrText ?? '')
    const editorial = resolveIncomingChapterLines(text, ch.scriptList, roleByName)
    const chAudios = (blobMap.get(ch.id) ?? []).sort((a, b) => (a.entry.index ?? 0) - (b.entry.index ?? 0))
    const audioItems = []
    for (let pos = 0; pos < chAudios.length; pos++) {
      const item = chAudios[pos]
      const payload = await readBlob(item)
      const norm = await normalizeAudioBlobForImport(item.entry, payload)
      const targetIdx = Number.isInteger(item.entry.index) ? item.entry.index : pos
      const line = editorial?.lines?.[targetIdx] ?? editorial?.lines?.[pos] ?? null
      const partKey = `imp:${idx}:${targetIdx}:${randomUUID().slice(0, 8)}`
      audioItems.push({
        key: partKey,
        partIndex: targetIdx,
        roleId: line?.roleId ?? 'narrator',
        text: line?.content ?? text.slice(0, 40),
        start: line?.start ?? 0,
        end: line?.end ?? Math.min(text.length, 40),
        engine: resolveImportedAudioEngine(item.entry),
        ...norm,
      })
    }
    cleanChapters.push({
      ordinal: Number.isInteger(ch.libraryOrder) ? ch.libraryOrder : Number.isInteger(ch.seq) ? ch.seq : idx + 1,
      title: String(ch.title || `第 ${idx + 1} 章`).slice(0, 180),
      text,
      editorial,
      audioItems,
    })
  }

  const unmappedEngines = collectUnmappedEngines(cleanRoles, activeSettings)
  const imported = await library.importArchiveAtomic({
    bookTitle,
    defaultEngine: typeof manifest.book?.defaultEngine === 'string' ? manifest.book.defaultEngine : null,
    editorialProvider: typeof manifest.book?.editorialProvider === 'string' ? manifest.book.editorialProvider : 'builtin',
    voiceRule: Number.isInteger(manifest.book?.voiceRule) ? manifest.book.voiceRule : 2,
    roles: cleanRoles.map(({ id, name, gender, age, voices, meta }) => ({ id, name, gender, age, voices, ...(meta != null ? { meta } : {}) })),
    lexicon: Array.isArray(manifest.book?.lexicon) ? manifest.book.lexicon : [],
    preset: null,
    chapters: cleanChapters,
  })
  return { kind: 'laivox-archive', ...imported, unmappedEngines }
}

async function importZipProjectBuffer(library, buf, activeSettings) {
  if (buf.length > ARCHIVE_MAX_TOTAL_BYTES) throw new Error('ARCHIVE_TOO_LARGE')
  const files = await readSafeZipEntries(buf)
  const projectRaw = files.get('project.json')
  if (!projectRaw) throw new Error('ARCHIVE_INVALID')
  let project
  try { project = JSON.parse(projectRaw.toString('utf8')) }
  catch { throw new Error('ARCHIVE_INVALID') }
  if (!project || project.format !== 'laivox-project-archive') throw new Error('ARCHIVE_INVALID')

  let lexiconRules = []
  const lexRaw = files.get('lexicon.json')
  if (lexRaw) {
    try {
      const parsed = JSON.parse(lexRaw.toString('utf8'))
      lexiconRules = Array.isArray(parsed?.rules) ? parsed.rules : (Array.isArray(parsed) ? parsed : [])
    } catch { throw new Error('ARCHIVE_INVALID') }
  }

  const cleanRoles = (Array.isArray(project.roles) ? project.roles : []).map(r => {
    const isNarrator = r.id === 'narrator' || r.name === '旁白'
    return {
      id: isNarrator ? 'narrator' : (typeof r.id === 'string' && r.id ? r.id : randomUUID()),
      name: isNarrator ? '旁白' : String(r.name || '角色').slice(0, 48),
      gender: ['female', 'male', ''].includes(r.gender) ? r.gender : '',
      age: r.age ?? '',
      voices: reconstructRoleVoices(r, activeSettings),
      ...(r.meta && typeof r.meta === 'object' && !Array.isArray(r.meta) ? { meta: stripSensitiveDeep(r.meta) } : {}),
      bindings: r.bindings ?? [],
    }
  })
  const validRoleIds = new Set(cleanRoles.map(r => r.id))

  const chapterEntries = [...files.entries()]
    .filter(([name]) => /^chapters\/.+\.json$/iu.test(name))
    .sort(([a], [b]) => a.localeCompare(b))
  const chapters = []
  for (const [, chBuf] of chapterEntries) {
    let ch
    try { ch = JSON.parse(chBuf.toString('utf8')) }
    catch { throw new Error('ARCHIVE_INVALID') }
    if (!ch || typeof ch.text !== 'string') throw new Error('ARCHIVE_INVALID')
    chapters.push({
      ordinal: Number.isInteger(ch.ordinal) ? ch.ordinal : chapters.length + 1,
      title: String(ch.title || `第 ${chapters.length + 1} 章`).slice(0, 180),
      text: ch.text,
      editorial: sanitizeImportedEditorial(ch.editorial, ch.text, validRoleIds),
      audioItems: [],
    })
  }

  const rawPreset = project.preset ? stripSensitiveDeep(project.preset) : null
  const cleanPreset = rawPreset && typeof rawPreset === 'object' ? {
    ...rawPreset,
    name: truncateCodePoints(rawPreset.name || `${project.book?.title || '导入工程'}`, 64),
    voiceMap: Array.isArray(rawPreset.voiceMap) && rawPreset.voiceMap.length
      ? rawPreset.voiceMap
      : extractPresetVoiceMapFromRoles(cleanRoles),
    lexicon: Array.isArray(rawPreset.lexicon) ? rawPreset.lexicon : lexiconRules,
  } : null

  const unmappedEngines = collectUnmappedEngines(cleanRoles, activeSettings, cleanPreset)
  const imported = await library.importArchiveAtomic({
    bookTitle: String(project.book?.title || '导入工程').slice(0, 180),
    defaultEngine: typeof project.book?.defaultEngine === 'string' ? project.book.defaultEngine : null,
    readingVoices: project.book?.readingVoices ? sanitizeReadingVoices(project.book.readingVoices) : null,
    editorialProvider: typeof project.book?.editorialProvider === 'string' ? project.book.editorialProvider : 'builtin',
    voiceRule: Number.isInteger(project.book?.voiceRule) ? project.book.voiceRule : 2,
    roles: cleanRoles.map(({ id, name, gender, age, voices, meta }) => ({ id, name, gender, age, voices, ...(meta != null ? { meta } : {}) })),
    lexicon: lexiconRules,
    preset: cleanPreset,
    chapters,
  })
  return { kind: 'project-zip', ...imported, unmappedEngines }
}

async function importCrossAppCastBuffer(library, buf, activeSettings, targetBookId) {
  if (buf.length > ARCHIVE_MAX_JSON_BYTES) throw new Error('ARCHIVE_TOO_LARGE')
  let cast
  try { cast = JSON.parse(buf.toString('utf8')) }
  catch { throw new Error('ARCHIVE_INVALID') }
  if (!cast || typeof cast !== 'object') throw new Error('ARCHIVE_INVALID')

  const isXsChars = !Array.isArray(cast.roles) && !Array.isArray(cast.lexicon) && Array.isArray(cast.characters)
  if (!Array.isArray(cast.roles) && !Array.isArray(cast.lexicon) && !isXsChars) {
    throw new Error('ARCHIVE_INVALID')
  }

  const rawRoles = Array.isArray(cast.roles) ? cast.roles : (cast.characters ?? []).map(c => {
    const ext = c.external_voice ?? c.externalVoice ?? null
    const providerKey = ext?.provider ? (PROVIDER_KIND_MAP[String(ext.provider).toLowerCase()] ?? 'custom') : null
    const bindings = []
    if (ext?.voiceId) {
      bindings.push({ slot: 'default', engineRef: ext.engineRef || `custom:${ext.profileId || 'ext'}`, engineKind: providerKey || 'custom', voiceId: ext.voiceId })
    } else if (c.voice_id || c.speaker) {
      bindings.push({ slot: 'default', engineRef: 'laivox', engineKind: 'laivox', voiceId: c.voice_id || c.speaker })
    }
    return {
      id: c.id,
      name: c.name || '角色',
      gender: c.gender ?? '',
      age: c.age ?? '',
      bindings,
    }
  })

  const cleanRoles = rawRoles.map(r => ({
    id: r.id === 'narrator' || r.name === '旁白' ? 'narrator' : (typeof r.id === 'string' && r.id ? r.id : randomUUID()),
    name: r.name === '旁白' ? '旁白' : String(r.name || '角色').slice(0, 48),
    gender: ['female', 'male', ''].includes(r.gender) ? r.gender : '',
    age: r.age ?? '',
    voices: reconstructRoleVoices(r, activeSettings),
    bindings: r.bindings ?? [],
  }))
  const presetName = truncateCodePoints(`${cast.bookTitle || '跨端'} 配方`, 64)
  const unmappedEngines = collectUnmappedEngines(cleanRoles, activeSettings, {
    defaultEngine: cast.defaultEngine,
    name: presetName,
  })
  const voiceMap = extractPresetVoiceMapFromRoles(cleanRoles)
  const preset = await library.upsertPreset({
    name: presetName,
    defaultEngine: typeof cast.defaultEngine === 'string' ? cast.defaultEngine : 'edge',
    defaultMode: ['reading', 'multi'].includes(cast.defaultMode) ? cast.defaultMode : 'multi',
    voiceMap,
    lexicon: Array.isArray(cast.lexicon) ? cast.lexicon : [],
  })
  let applied = null
  if (typeof targetBookId === 'string' && targetBookId.trim()) {
    applied = await library.applyPresetToBook({ presetId: preset.id, book: targetBookId.trim() })
  }
  return { kind: 'cross-app-cast', preset, applied, unmappedEngines }
}

export async function importProjectArchive(library, rawBuffer, { settings = null, targetBookId = null, signal } = {}) {
  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer)
  if (!buf.length) throw new Error('ARCHIVE_INVALID')
  if (buf.length > ARCHIVE_LAIVOX_MAX_BYTES) throw new Error('ARCHIVE_TOO_LARGE')
  const activeSettings = settings ?? (await library.settings?.())?.values ?? {}

  const laivoxKind = sniffLaivoxArchive(buf)
  if (laivoxKind === 'encrypted' || laivoxKind === 'legacy') {
    const plainBuf = laivoxKind === 'encrypted'
      ? await decryptLaivoxArchive(buf, { ownerKey: 'public', signal })
      : buf
    const parsed = parseLaivoxArchive(plainBuf)
    return importParsedLaivoxArchive(library, parsed.manifest, parsed.audioBlobs, activeSettings)
  }

  if (buf.length >= 4 && buf.readUInt32BE(0) === 0x504b0304) {
    return importZipProjectBuffer(library, buf, activeSettings)
  }

  return importCrossAppCastBuffer(library, buf, activeSettings, targetBookId)
}

export async function importProjectArchiveFromFile(library, filePath, { settings = null, targetBookId = null, tmpDir = null, signal } = {}) {
  const fileSize = (await stat(filePath)).size
  if (!fileSize) throw new Error('ARCHIVE_INVALID')
  if (fileSize > ARCHIVE_LAIVOX_MAX_BYTES) throw new Error('ARCHIVE_TOO_LARGE')
  const activeSettings = settings ?? (await library.settings?.())?.values ?? {}

  const fh = await open(filePath, 'r')
  const head = Buffer.alloc(Math.min(12, fileSize))
  try {
    await fh.read(head, 0, head.length, 0)
  } finally {
    await fh.close().catch(() => {})
  }

  const laivoxKind = sniffLaivoxArchive(head)
  if (laivoxKind === 'encrypted') {
    const workDir = tmpDir || join(filePath, '..')
    const plainPath = join(workDir, `dec-plain-${randomUUID()}.tmp`)
    try {
      await decryptLaivoxArchiveFile(filePath, plainPath, { ownerKey: 'public', signal })
      const parsed = await parseLaivoxArchiveFile(plainPath, { signal })
      try {
        return await importParsedLaivoxArchive(library, parsed.manifest, parsed.audioBlobs, activeSettings)
      } finally {
        await parsed.close?.()
      }
    } finally {
      await rm(plainPath, { force: true }).catch(() => {})
    }
  }
  if (laivoxKind === 'legacy') {
    const parsed = await parseLaivoxArchiveFile(filePath, { signal })
    try {
      return await importParsedLaivoxArchive(library, parsed.manifest, parsed.audioBlobs, activeSettings)
    } finally {
      await parsed.close?.()
    }
  }
  if (head.length >= 4 && head.readUInt32BE(0) === 0x504b0304) {
    if (fileSize > ARCHIVE_MAX_TOTAL_BYTES) throw new Error('ARCHIVE_TOO_LARGE')
    const buf = await readFile(filePath)
    return importZipProjectBuffer(library, buf, activeSettings)
  }
  if (fileSize > ARCHIVE_MAX_JSON_BYTES) throw new Error('ARCHIVE_TOO_LARGE')
  const buf = await readFile(filePath)
  return importCrossAppCastBuffer(library, buf, activeSettings, targetBookId)
}
