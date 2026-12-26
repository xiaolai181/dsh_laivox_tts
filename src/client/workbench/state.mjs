import { defaultSettings, narrator } from '../../domain/production.mjs'
import { isCustomEngineId } from '../../domain/engine-caps.mjs'

export const lastChapterKey = 'dsh-laivox-tts-last-chapter'
export const legacyLastChapterKey = 'laivox-novel-audio-last-chapter'
export function lastChapter() {
  try {
    const current = localStorage.getItem(lastChapterKey)
    if (current) return current
    const legacy = localStorage.getItem(legacyLastChapterKey)
    if (!legacy) return null
    try { localStorage.setItem(lastChapterKey, legacy) } catch { /* the legacy key still answers this read */ }
    return legacy
  } catch { return null }
}
export function clearLastChapter() {
  try { localStorage.removeItem(lastChapterKey) } catch { /* storage may be blocked */ }
  try { localStorage.removeItem(legacyLastChapterKey) } catch { /* storage may be blocked */ }
}
export const JOB_PART_TEXT_CACHE_LIMIT = 12
export const VIEW_CONTEXT_CACHE_LIMIT = 20

function touchLru(map, key, value, limit) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > limit) {
    const oldest = map.keys().next().value
    map.delete(oldest)
  }
}

export function mediaPartsDigest(media) {
  if (!Array.isArray(media) || !media.length) return '0::0'
  const missing = media.reduce((count, part) => count + (part?.text === undefined ? 1 : 0), 0)
  return `${media.length}:${media[0]?.k ?? ''}:${media.at(-1)?.k ?? ''}:${missing}`
}

function instanceKey(n, part) {
  return `${n}:${part?.id ?? ''}:${part?.k ?? ''}`
}

export function rememberJobPartTexts(memory, jobId, media, { partsDigest = null } = {}) {
  if (!memory || !jobId || !Array.isArray(media)) return
  if (!(memory.jobPartTexts instanceof Map)) memory.jobPartTexts = new Map()
  const existing = memory.jobPartTexts.get(jobId) ?? {
    byK: new Map(),
    byInstance: new Map(),
    lastPartsDigest: '',
    retryAfter: 0,
  }
  media.forEach((part, n) => {
    if (!part) return
    if (part.k && typeof part.text === 'string') {
      existing.byK.set(part.k, part.text)
    }
    const inst = instanceKey(n, part)
    const prev = existing.byInstance.get(inst) ?? {}
    const next = {
      ...prev,
      ...(typeof part.source === 'string' ? { source: part.source } : {}),
      ...(typeof part.roleId === 'string' ? { roleId: part.roleId } : {}),
      ...(typeof part.engine === 'string' ? { engine: part.engine } : {}),
      ...(Number.isFinite(part.start) ? { start: part.start } : {}),
      ...(Number.isFinite(part.end) ? { end: part.end } : {}),
    }
    if (Object.keys(next).length) existing.byInstance.set(inst, next)
  })
  if (partsDigest !== null) existing.lastPartsDigest = partsDigest
  touchLru(memory.jobPartTexts, jobId, existing, JOB_PART_TEXT_CACHE_LIMIT)
}

export function hydrateMediaFromCache(memory, jobId, media) {
  if (!memory?.jobPartTexts || !jobId || !Array.isArray(media)) return media
  const entry = memory.jobPartTexts.get(jobId)
  if (!entry) return media
  touchLru(memory.jobPartTexts, jobId, entry, JOB_PART_TEXT_CACHE_LIMIT)
  return media.map((part, n) => {
    if (!part) return part
    const text = part.text === undefined && part.k && entry.byK.has(part.k)
      ? entry.byK.get(part.k)
      : part.text
    const inst = entry.byInstance.get(instanceKey(n, part))
    const source = part.source === undefined && inst?.source !== undefined ? inst.source : part.source
    const roleId = part.roleId === undefined && inst?.roleId !== undefined ? inst.roleId : part.roleId
    const engine = part.engine === undefined && inst?.engine !== undefined ? inst.engine : part.engine
    if (text === part.text && source === part.source && roleId === part.roleId && engine === part.engine) return part
    return {
      ...part,
      ...(text !== undefined ? { text } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(roleId !== undefined ? { roleId } : {}),
      ...(engine !== undefined ? { engine } : {}),
    }
  })
}

export function setChapterViewContext(map, chapterId, value) {
  if (!(map instanceof Map) || !chapterId) return
  touchLru(map, chapterId, value, VIEW_CONTEXT_CACHE_LIMIT)
}

export function createWorkbenchMemory() {
  return {
    immersive: true,
    skin: 'paper',
    activeId: lastChapter(),
    drafts: new Map(),
    scripts: new Map(),
    roles: new Map(),
    operations: new Map(),
    jobPartTexts: new Map(),
    studioViewByChapter: new Map(),
    stageViewByChapter: new Map(),
    studioTabByChapter: new Map(),
    scrollByView: new Map(),
    settings: { revision: 0, values: defaultSettings },
    options: null,
  }
}

export const chapterBase = chapter => chapter && ({
  rev: chapter.rev, rolesRev: chapter.rolesRev, editorialResultJob: chapter.editorialResultJob ?? null,
})

export function roleDraftUpdate(draft, chapter, patch) {
  const baseline = draft?.baseline ?? new Map(chapter.roles.map(role => [role.id, role]))
  const patches = new Map(draft?.patches)
  const prior = patches.get(patch.id)
  patches.set(patch.id, {
    ...prior,
    ...patch,
    ...(patch.voices ? { voices: { ...prior?.voices, ...patch.voices } } : {}),
    ...(patch.meta ? { meta: { ...prior?.meta, ...patch.meta } } : {}),
  })
  return { patches, baseline }
}

// A voice chosen in the picker is saved at once. Any draft value for the same
// role and engine would override it on the next save, and the old baseline would
// report a false conflict, so both follow the saved value. Returns null when the
// draft has nothing left.
export function dropRoleVoice(draft, roleId, engine, saved, extraEngines = []) {
  if (!draft) return null
  const patches = new Map(draft.patches)
  const baseline = new Map(draft.baseline)
  const enginesToDrop = [engine, ...(Array.isArray(extraEngines) ? extraEngines : [])].filter(Boolean)
  const patch = patches.get(roleId)
  if (patch?.voices) {
    const voices = { ...patch.voices }
    let dirty = false
    for (const key of enginesToDrop) {
      if (Object.hasOwn(voices, key)) {
        delete voices[key]
        dirty = true
      }
    }
    if (dirty) {
      const next = { ...patch, voices }
      if (!Object.keys(voices).length) delete next.voices
      if (Object.keys(next).length === 1) patches.delete(roleId)
      else patches.set(roleId, next)
    }
  }
  const before = baseline.get(roleId)
  if (before) {
    const voices = { ...before.voices }
    for (const key of enginesToDrop) {
      if (key === engine) {
        if (saved) voices[key] = saved
        else delete voices[key]
      } else {
        delete voices[key]
      }
    }
    baseline.set(roleId, { ...before, voices })
  }
  return patches.size ? { patches, baseline } : null
}

export function chapterRoles(roles, groups, draft) {
  const counts = new Map()
  for (const part of groups ?? []) {
    if (!part?.roleId) continue
    counts.set(part.roleId, (counts.get(part.roleId) ?? 0) + 1)
  }
  const byId = new Map((roles ?? []).map(role => [role.id, role]))
  const narratorRole = byId.get('narrator') ?? { id: 'narrator', name: '旁白', gender: '', voices: {} }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
  const inChapter = []
  const seen = new Set()
  for (const [id, count] of ranked) {
    const role = byId.get(id) ?? (id === 'narrator' ? narratorRole : null)
    if (!role) continue
    inChapter.push({ ...role, count })
    seen.add(id)
  }
  if (!seen.has('narrator')) {
    inChapter.push({ ...narratorRole, count: 0 })
    seen.add('narrator')
  }
  for (const patch of draft?.patches?.values() ?? []) {
    if (!patch?.create || seen.has(patch.id) || !byId.has(patch.id)) continue
    inChapter.push({ ...byId.get(patch.id), count: 0 })
    seen.add(patch.id)
  }
  return { inChapter, others: (roles ?? []).filter(role => !seen.has(role.id)) }
}

export function mergeRoles(chapter, draft) {
  const roles = new Map([[narrator.id, narrator], ...chapter.roles.map(role => [role.id, role])])
  const conflicts = []
  for (const patch of draft?.patches.values() ?? []) {
    const saved = roles.get(patch.id)
    const base = draft.baseline.get(patch.id) ?? (patch.id === narrator.id ? narrator : null)
    if (patch.create && saved) {
      conflicts.push({ role: patch.id, field: 'create', label: '角色已存在' })
      continue
    }
    function compare(field, value, old, live, label) {
      if (value !== undefined && live !== old && live !== value) conflicts.push({ role: patch.id, field, label, value, live })
    }
    compare('name', patch.name, base?.name, saved?.name, '角色名')
    compare('gender', patch.gender, base?.gender, saved?.gender, '性别')
    compare('age', patch.age, base?.age ?? '', saved?.age ?? '', '年龄')
    const voices = { ...saved?.voices }
    for (const [engine, voice] of Object.entries(patch.voices ?? {})) {
      if (engine === 'override') {
        const nextStr = JSON.stringify(voice ?? null)
        const baseStr = JSON.stringify(base?.voices?.override ?? null)
        const liveStr = JSON.stringify(saved?.voices?.override ?? null)
        if (voice !== undefined && liveStr !== baseStr && liveStr !== nextStr) {
          conflicts.push({ role: patch.id, field: 'override', label: '跨引擎覆写音色', value: voice, live: saved?.voices?.override ?? null })
        }
        if (voice && typeof voice === 'object' && voice.engine && voice.voiceId) voices.override = voice
        else delete voices.override
        continue
      }
      if (engine === 'locked') {
        compare('locked', Boolean(voice), Boolean(base?.voices?.locked), Boolean(saved?.voices?.locked), '音色锁定')
        if (voice) voices.locked = true
        else delete voices.locked
        continue
      }
      const voiceLabel = engine === 'edge' ? 'Edge 音色' : engine === 'laivox' ? 'LaiVox 音色' : '自定义音色'
      compare(engine, voice, base?.voices?.[engine] ?? '', saved?.voices?.[engine] ?? '', voiceLabel)
      if (voice) voices[engine] = voice
      else delete voices[engine]
    }
    const meta = patch.meta ? { ...saved?.meta, ...patch.meta } : saved?.meta
    if (patch.meta && typeof patch.meta === 'object') {
      const metaFields = [
        ['aliases', '别名'],
        ['stableIdentity', '跨章稳定身份'],
        ['personality', '性格与人设'],
        ['qwenVoiceDesign', 'AI 声线特征描述'],
        ['sampleText', '示例台词'],
      ]
      for (const [key, label] of metaFields) {
        if (!Object.hasOwn(patch.meta, key) || patch.meta[key] === undefined) continue
        const nextVal = patch.meta[key]
        const baseVal = base?.meta?.[key]
        const liveVal = saved?.meta?.[key]
        const norm = v => key === 'aliases'
          ? JSON.stringify(Array.isArray(v) ? v : [])
          : String(v ?? '')
        if (norm(liveVal) !== norm(baseVal) && norm(liveVal) !== norm(nextVal)) {
          conflicts.push({
            role: patch.id,
            field: `meta.${key}`,
            label,
            value: key === 'aliases' ? (Array.isArray(nextVal) ? nextVal.join('、') : '') : String(nextVal ?? ''),
            live: key === 'aliases' ? (Array.isArray(liveVal) ? liveVal.join('、') : '') : String(liveVal ?? ''),
          })
        }
      }
    }
    roles.set(patch.id, {
      id: patch.id,
      name: patch.name ?? saved?.name,
      gender: patch.gender ?? saved?.gender,
      age: patch.age ?? saved?.age ?? '',
      voices,
      ...(meta !== undefined ? { meta } : {}),
    })
  }
  return { roles: [...roles.values()], conflicts }
}

export function resolveRoleConflict(draft, chapter, conflict, keep) {
  const patches = new Map(draft.patches)
  const baseline = new Map(draft.baseline)
  const patch = { ...patches.get(conflict.role) }
  const saved = chapter.roles.find(role => role.id === conflict.role) ?? narrator
  const previous = { ...baseline.get(conflict.role) }
  if (conflict.field === 'create') patches.delete(conflict.role)
  else if (typeof conflict.field === 'string' && conflict.field.startsWith('meta.')) {
    const key = conflict.field.slice(5)
    previous.meta = { ...previous.meta, [key]: saved.meta?.[key] }
    patch.meta = { ...patch.meta }
    if (!keep) delete patch.meta[key]
    if (!Object.keys(patch.meta).length) delete patch.meta
    patches.set(patch.id, patch)
  } else if (['edge', 'laivox', 'override', 'locked'].includes(conflict.field) || isCustomEngineId(conflict.field)) {
    const field = conflict.field
    previous.voices = { ...previous.voices, [field]: saved.voices?.[field] }
    patch.voices = { ...patch.voices }
    if (!keep) delete patch.voices[field]
    if (!Object.keys(patch.voices).length) delete patch.voices
    patches.set(patch.id, patch)
  } else {
    previous[conflict.field] = saved[conflict.field]
    if (!keep) delete patch[conflict.field]
    patches.set(patch.id, patch)
  }
  baseline.set(conflict.role, previous)
  for (const [id, item] of patches) if (Object.keys(item).length === 1) patches.delete(id)
  return patches.size ? { patches, baseline } : null
}

// A progress poll carries media without text. Keep text by `part.k` and instance
// metadata by `(n, id, k)` so duplicate short lines never swap speaker identity.
export function mergeProgress(view, progress, memory = null) {
  if (!progress || typeof progress !== 'object') return view
  if (view?.id && progress.id && view.id !== progress.id) return view
  if (view?.book && progress.book && view.book !== progress.book) return view
  const before = Array.isArray(view?.media) ? view.media : []
  const jobId = progress?.playbackJob?.id ?? view?.playbackJob?.id ?? null
  const prevByK = new Map()
  const prevByInstance = new Map()
  for (let i = 0; i < before.length; i++) {
    const item = before[i]
    if (!item) continue
    if (item.k && typeof item.text === 'string') prevByK.set(item.k, item.text)
    prevByInstance.set(instanceKey(i, item), item)
  }
  const sameJob = (view?.playbackJob?.id ?? null) === jobId
  const rawMedia = Array.isArray(progress?.media)
    ? progress.media.map((part, n) => {
        const inst = prevByInstance.get(instanceKey(n, part))
        const fallback = sameJob && before[n] && before[n].id === part.id && (!part.k || !before[n].k || before[n].k === part.k)
          ? before[n]
          : null
        const hit = inst ?? fallback
        const text = part.text === undefined
          ? (part.k && prevByK.has(part.k) ? prevByK.get(part.k) : hit?.text)
          : part.text
        const source = part.source === undefined && hit?.source !== undefined ? hit.source : part.source
        const roleId = part.roleId === undefined && hit?.roleId !== undefined ? hit.roleId : part.roleId
        const engine = part.engine === undefined && hit?.engine !== undefined ? hit.engine : part.engine
        return text === part.text && source === part.source && roleId === part.roleId && engine === part.engine
          ? part
          : {
              ...part,
              ...(text !== undefined ? { text } : {}),
              ...(source !== undefined ? { source } : {}),
              ...(roleId !== undefined ? { roleId } : {}),
              ...(engine !== undefined ? { engine } : {}),
            }
      })
    : progress?.media
  const media = Array.isArray(rawMedia) ? hydrateMediaFromCache(memory, jobId, rawMedia) : rawMedia
  if (memory && jobId && Array.isArray(media)) rememberJobPartTexts(memory, jobId, media)

  const hasExplicitBaseline = Object.hasOwn(progress, 'hasCompleteBaseline')
  const nextBaseline = hasExplicitBaseline
    ? (typeof progress.hasCompleteBaseline === 'boolean' ? progress.hasCompleteBaseline : null)
    : null
  const nextBaselineJobId = Object.hasOwn(progress, 'baselineJobId')
    ? progress.baselineJobId
    : (nextBaseline === true ? (view?.baselineJobId ?? null) : null)
  const baselineExplicitlyNotTrue = nextBaseline !== true

  const hasExplicitContext = Object.hasOwn(progress, 'book')
    && Object.hasOwn(progress, 'audioClearedAt')
    && Object.hasOwn(progress, 'planMode')
    && Object.hasOwn(progress, 'planEngine')
  const sameDiffScope = hasExplicitContext
    && view?.id === progress?.id
    && (view?.book ?? null) === (progress.book ?? null)
    && view?.rev === progress?.rev
    && view?.rolesRev === progress?.rolesRev
    && (view?.playbackJob?.id ?? null) === (progress?.playbackJob?.id ?? null)
    && (view?.audioClearedAt ?? 0) === (progress.audioClearedAt ?? 0)
    && (view?.planMode ?? null) === (progress.planMode ?? null)
    && (view?.planEngine ?? null) === (progress.planEngine ?? null)
    && (view?.hasCompleteBaseline ?? null) === (nextBaseline ?? null)
    && (view?.baselineJobId ?? null) === (nextBaselineJobId ?? null)
    && Boolean(view?.voiceDirty) === Boolean(progress?.voiceDirty)

  const keepAudioDiff = progress?.audioDiff === null
    && view?.audioDiff
    && sameDiffScope
    && !baselineExplicitlyNotTrue
  const nextPlaybackStale = baselineExplicitlyNotTrue ? false : progress?.playbackStale
  const nextAccepted = baselineExplicitlyNotTrue ? false : progress?.accepted
  const keepStaleReason = progress?.staleReason === undefined
    && view?.staleReason !== undefined
    && nextPlaybackStale !== false
    && !baselineExplicitlyNotTrue
  const keepPlaybackRoles = progress?.playbackRoles === undefined && sameJob && Array.isArray(view?.playbackRoles)
  return {
    ...view,
    ...progress,
    hasCompleteBaseline: nextBaseline,
    baselineJobId: nextBaselineJobId,
    ...(baselineExplicitlyNotTrue ? { playbackStale: false, accepted: false, staleReason: null } : {}),
    ...(media === undefined ? {} : { media }),
    ...(keepAudioDiff ? { audioDiff: view.audioDiff } : {}),
    ...(keepPlaybackRoles ? { playbackRoles: view.playbackRoles } : {}),
    ...(nextPlaybackStale === false
      ? { staleReason: null }
      : keepStaleReason
        ? { staleReason: view.staleReason }
        : {}),
  }
}

export function liftDraftBase(draft, before, committed) {
  if (!draft?.base || !before || !committed) return draft
  const beforeEd = before.editorialResultJob ?? null
  const committedEd = committed.editorialResultJob ?? null
  if (committedEd !== beforeEd) return draft
  const revStep = committed.rev === before.rev + 1
    && (committed.rolesRev === before.rolesRev || committed.rolesRev === before.rolesRev + 1)
  const rolesStep = committed.rev === before.rev && committed.rolesRev === before.rolesRev + 1
  if (!revStep && !rolesStep) return draft
  if (draft.base.rev !== before.rev || draft.base.rolesRev !== before.rolesRev || (draft.base.editorialResultJob ?? null) !== beforeEd) return draft
  return { ...draft, base: { rev: committed.rev, rolesRev: committed.rolesRev, editorialResultJob: committedEd } }
}

const STAGED_VOICES_PREFIX = 'lv:staged-voices:v1:'

export function stagedVoicesStorageKey(libraryId = 'local') {
  return `${STAGED_VOICES_PREFIX}${String(libraryId || 'local')}`
}

export function loadStagedVoices(libraryId = 'local', storage = typeof globalThis !== 'undefined' ? globalThis.localStorage : null) {
  if (!storage || typeof storage.getItem !== 'function') return []
  try {
    const raw = storage.getItem(stagedVoicesStorageKey(libraryId))
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed)
      ? parsed
        .filter(item => item && typeof item.bookId === 'string' && typeof item.roleId === 'string')
        .map(item => {
          const targetKind = item.targetKind === 'reading' ? 'reading' : 'role'
          return {
            ...item,
            targetKind,
            blockedReason: typeof item.blockedReason === 'string' && item.blockedReason
              ? item.blockedReason
              : (item.conflict ? 'conflict' : (item.needsPausedConfirm ? 'dangerous' : 'active')),
            needsUserAction: Boolean(item.needsUserAction || item.conflict || item.needsPausedConfirm),
            entryId: typeof item.entryId === 'string' && item.entryId
              ? item.entryId
              : targetKind === 'reading'
                ? `legacy-${item.bookId}-reading-${item.roleId}-${item.seq ?? 0}-${item.createdAt ?? 0}`
                : `legacy-${item.bookId}-${item.roleId}-${item.seq ?? 0}-${item.createdAt ?? 0}`,
          }
        })
      : []
  } catch {
    return []
  }
}

export function saveStagedVoices(entries, libraryId = 'local', storage = typeof globalThis !== 'undefined' ? globalThis.localStorage : null) {
  if (!storage || typeof storage.setItem !== 'function') return
  try {
    storage.setItem(stagedVoicesStorageKey(libraryId), JSON.stringify(Array.isArray(entries) ? entries : []))
  } catch {}
}

function createStagedEntryId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID()
  return `sv-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export function upsertStagedVoice(entries, entry) {
  const list = Array.isArray(entries) ? entries : []
  const nextSeq = (list.reduce((m, item) => Math.max(m, Number.isSafeInteger(item?.seq) ? item.seq : 0), 0)) + 1
  const targetKind = entry.targetKind === 'reading' ? 'reading' : 'role'
  const normalized = {
    entryId: typeof entry.entryId === 'string' && entry.entryId ? entry.entryId : createStagedEntryId(),
    bookId: entry.bookId,
    targetKind,
    roleId: entry.roleId,
    roleName: entry.roleName ?? entry.roleId,
    voicePatch: entry.voicePatch,
    baseRolesRev: Number.isSafeInteger(entry.baseRolesRev) ? entry.baseRolesRev : null,
    baseVoiceSnapshot: entry.baseVoiceSnapshot && typeof entry.baseVoiceSnapshot === 'object' ? JSON.parse(JSON.stringify(entry.baseVoiceSnapshot)) : null,
    blockingJobIds: Array.isArray(entry.blockingJobIds) ? [...new Set(entry.blockingJobIds.filter(Boolean))] : [],
    needsPausedConfirm: Boolean(entry.needsPausedConfirm),
    conflict: Boolean(entry.conflict),
    blockedReason: typeof entry.blockedReason === 'string' && entry.blockedReason
      ? entry.blockedReason
      : (entry.conflict ? 'conflict' : (entry.needsPausedConfirm ? 'dangerous' : 'active')),
    needsUserAction: Boolean(entry.needsUserAction || entry.conflict || entry.needsPausedConfirm),
    seq: Number.isSafeInteger(entry.seq) ? entry.seq : nextSeq,
    createdAt: Date.now(),
  }
  const rest = list.filter(item => !((item.targetKind === 'reading' ? 'reading' : 'role') === targetKind && item.bookId === normalized.bookId && item.roleId === normalized.roleId))
  return [...rest, normalized]
}

export function markStagedVoiceState(entries, bookId, patch, targetKind = null) {
  const normKind = targetKind === 'reading' ? 'reading' : (targetKind === 'role' ? 'role' : null)
  return (Array.isArray(entries) ? entries : []).map(item => {
    const itemKind = item.targetKind === 'reading' ? 'reading' : 'role'
    if (item.bookId !== bookId) return item
    if (normKind && itemKind !== normKind) return item
    return { ...item, ...patch }
  })
}

export function removeStagedVoice(entries, bookId, roleId, entryIdOrSeq = null, targetKind = null) {
  const normKind = targetKind === 'reading' ? 'reading' : (targetKind === 'role' ? 'role' : null)
  return (Array.isArray(entries) ? entries : []).filter(item => {
    const itemKind = item.targetKind === 'reading' ? 'reading' : 'role'
    if (item.bookId !== bookId || item.roleId !== roleId) return true
    if (normKind && itemKind !== normKind) return true
    if (typeof entryIdOrSeq === 'string' && entryIdOrSeq) {
      return item.entryId !== entryIdOrSeq
    }
    if (Number.isSafeInteger(entryIdOrSeq) && Number.isSafeInteger(item.seq) && item.seq > entryIdOrSeq) return true
    return false
  })
}

const VIEW_CONTEXT_LIMIT = 20

export function getViewContext(map, chapterId) {
  if (!(map instanceof Map) || !chapterId) return null
  if (!map.has(chapterId)) return null
  const val = map.get(chapterId)
  map.delete(chapterId)
  map.set(chapterId, val)
  return val
}

export function setViewContext(map, chapterId, patch) {
  if (!(map instanceof Map) || !chapterId || !patch || typeof patch !== 'object') return null
  const prev = map.has(chapterId) ? map.get(chapterId) : {}
  const next = { ...prev, ...patch }
  map.delete(chapterId)
  map.set(chapterId, next)
  while (map.size > VIEW_CONTEXT_LIMIT) {
    const oldest = map.keys().next().value
    map.delete(oldest)
  }
  return next
}
