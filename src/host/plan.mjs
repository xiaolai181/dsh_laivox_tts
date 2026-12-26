import { groupSpeech } from '../domain/segment.mjs'
import { isCustomEngineId } from '../domain/engine-caps.mjs'
import { applySpokenParts } from '../domain/spoken-text.mjs'
import { speakableParts } from '../domain/voice-assignment.mjs'
import { projectVoiceRoles, readAutoBinding } from '../domain/book-voice-config.mjs'
import { edgeVoices } from './edge.mjs'
import { chooseVoices } from './editorial.mjs'

export function chapterRolesInScope(roles, chapter) {
  const list = Array.isArray(roles) ? roles : []
  if (chapter?.editorial?.version === 3 && Array.isArray(chapter.editorial.lines) && chapter.editorial.lines.length > 0) {
    const usedIds = new Set(['narrator'])
    for (const line of chapter.editorial.lines) {
      if (line?.roleId) usedIds.add(line.roleId)
    }
    return list.filter(role => role && usedIds.has(role.id))
  }
  return list
}

export function effectiveEnginesForChapter(roles, mainEngine, mode, { hasUncast = false, readingVoices = null } = {}) {
  const effectiveRoles = mode === 'reading' && readingVoices != null
    ? projectVoiceRoles({ mode, roles, readingVoices })
    : (Array.isArray(roles) ? roles : [])
  const list = Array.isArray(effectiveRoles) ? effectiveRoles : []
  if (mode === 'reading') {
    const narratorRole = list.find(r => r?.id === 'narrator')
    const bound = readAutoBinding(narratorRole?.voices, mainEngine)
    const eff = narratorRole?.voices?.override?.engine
      || (mainEngine && typeof narratorRole?.voices?.[mainEngine] === 'string' && narratorRole.voices[mainEngine].trim() ? mainEngine : null)
      || bound?.engine
      || mainEngine
    return new Set([eff].filter(Boolean))
  }
  const engines = new Set()
  const narratorRole = list.find(r => r?.id === 'narrator')
  const navBound = readAutoBinding(narratorRole?.voices, mainEngine)
  const navEng = narratorRole?.voices?.override?.engine || navBound?.engine || mainEngine
  if (navEng) engines.add(navEng)
  for (const role of list) {
    if (!role || role.id === 'narrator') continue
    const bound = readAutoBinding(role.voices, mainEngine)
    const eng = role.voices?.override?.engine || bound?.engine || mainEngine
    if (eng) engines.add(eng)
  }
  if (hasUncast && mainEngine) engines.add(mainEngine)
  if (!engines.size && mainEngine) engines.add(mainEngine)
  return engines
}

/**
 * 统一解析章节混配引擎所需的全部非主引擎音色目录，确保计划/差集/报价/秒切与实际合成产出一致的音频 Key。
 */
export async function resolveMixedCatalogs({
  engine,
  mode,
  roles,
  readingVoices = null,
  chapter = null,
  prepared = null,
  settings = null,
  registry = null,
  gateway = null,
  gatewayFor = null,
  primaryCatalog = [],
  signal,
  refresh = false,
  brokenEngines = null,
  catalogsCache = null,
  fallbackLaivoxCatalog = null,
  loadLaivoxCatalog = null,
  hasUncast = false,
} = {}) {
  const scopedChapter = prepared
    ? { ...(chapter ?? {}), editorial: { ...(chapter?.editorial ?? {}), lines: prepared } }
    : chapter
  const scopedRoles = chapterRolesInScope(roles, scopedChapter)
  const effectiveReadingVoices = readingVoices ?? scopedChapter?.readingVoices ?? null
  const used = effectiveEnginesForChapter(scopedRoles, engine, mode, { hasUncast, readingVoices: effectiveReadingVoices })
  const catalogs = {}
  let freshnessStatus = 'verified'
  let laivoxSession = gateway
    ? { account: gateway.account ?? null, credentialFingerprint: gateway.credentialFingerprint ?? null }
    : null

  if (engine !== 'edge' && used.has('edge')) {
    catalogs.edge = edgeVoices
  }

  if (engine !== 'laivox' && used.has('laivox')) {
    if (brokenEngines?.has?.('laivox') && fallbackLaivoxCatalog) {
      catalogs.laivox = fallbackLaivoxCatalog
    } else if (catalogsCache?.has?.('laivox')) {
      catalogs.laivox = catalogsCache.get('laivox')
      const cachedSession = catalogsCache.get('laivox:session')
      if (cachedSession && !laivoxSession) laivoxSession = cachedSession
    } else if (typeof loadLaivoxCatalog === 'function') {
      try {
        const session = gateway ?? (typeof gatewayFor === 'function' ? await gatewayFor(undefined, signal) : null)
        if (session) {
          laivoxSession = {
            account: session.account ?? null,
            credentialFingerprint: session.credentialFingerprint ?? null,
          }
          const cat = await loadLaivoxCatalog(session, signal, { refresh })
          catalogs.laivox = cat
          catalogsCache?.set?.('laivox', cat)
          catalogsCache?.set?.('laivox:session', laivoxSession)
        } else if (fallbackLaivoxCatalog) {
          catalogs.laivox = fallbackLaivoxCatalog
        } else {
          freshnessStatus = 'unverified'
        }
      } catch {
        if (fallbackLaivoxCatalog) catalogs.laivox = fallbackLaivoxCatalog
        else freshnessStatus = 'unverified'
      }
    } else if (fallbackLaivoxCatalog) {
      catalogs.laivox = fallbackLaivoxCatalog
    } else {
      freshnessStatus = 'unverified'
    }
  }

  for (const eng of used) {
    if (eng === engine || !isCustomEngineId(eng)) continue
    if (catalogsCache?.has?.(eng)) {
      catalogs[eng] = catalogsCache.get(eng)
      continue
    }
    if (typeof registry?.resolveCatalog !== 'function') {
      freshnessStatus = 'unverified'
      continue
    }
    try {
      const cat = await registry.resolveCatalog(eng, { settings, roles, signal, refresh })
      catalogs[eng] = cat
      catalogsCache?.set?.(eng, cat)
    } catch {
      freshnessStatus = 'unverified'
    }
  }

  const hasExtraCatalogs = Object.keys(catalogs).length > 0
  if (hasExtraCatalogs) catalogs[engine] = primaryCatalog
  return { catalogs: hasExtraCatalogs ? catalogs : null, freshnessStatus, usedEngines: used, laivoxSession }
}

// The same post-process execute applies once prepare has returned segments.
export function speechParts(prepared, spec, options = {}) {
  let parts = speakableParts(prepared)
  let skipped = prepared.length - parts.length
  if (spec.mode === 'reading') parts = parts.map(({ instruct: _instruct, ...part }) => ({ ...part, roleId: 'narrator', emotion: 'neutral', intensity: 0 }))
  if (options.speakText === 'extract-v1') {
    if (parts.some(part => typeof part.source !== 'string' || !Number.isSafeInteger(part.line))) throw new Error('PLAN_MISMATCH')
    return { parts: groupSpeech(parts), skipped }
  }
  const spoken = applySpokenParts(parts, options)
  skipped += spoken.skipped
  parts = groupSpeech(spoken.parts)
  return { parts, skipped }
}

// A job's plan is complete once it has parts and is not still growing while the
// chapter is being scripted (progress.partsOpen). Anything that treats the parts
// as the whole chapter (resuming, playback, exports) must ask this.
export function planComplete(progress) {
  return Boolean(progress?.parts?.length) && !progress.partsOpen
}

export function toSynthesisParts(prepared, spec, version, roles, catalog, variant, rule, options = {}) {
  const effectiveRoles = spec?.mode === 'reading' && options?.readingVoices != null
    ? projectVoiceRoles({ mode: 'reading', roles, readingVoices: options.readingVoices })
    : roles
  const shaped = speechParts(prepared, spec, { ...options, roles: options.roles ?? effectiveRoles })
  if (!shaped.parts.length) throw new Error('CHAPTER_EMPTY')
  return { skipped: shaped.skipped, parts: chooseVoices(shaped.parts, effectiveRoles, catalog, spec.engine, variant, {
    version,
    rule,
    narratorDefault: spec.laivoxNarratorDefault ?? null,
    manifest: options.manifest ?? null,
    manifests: options.manifests ?? null,
    catalogs: options.catalogs ?? null,
    lexiconRules: options.lexiconRules ?? null,
    trimSilence: Boolean(options.trimSilence),
    redoSalt: options.redoSalt ?? spec?.redoSalt ?? null,
  }) }
}

export function mergeRanges(ranges) {
  const sorted = []
  for (const range of ranges ?? []) {
    if (!Number.isSafeInteger(range?.start) || !Number.isSafeInteger(range?.end) || range.end <= range.start) continue
    sorted.push({ start: range.start, end: range.end })
  }
  sorted.sort((a, b) => a.start - b.start || a.end - b.end)
  const merged = []
  for (const range of sorted) {
    const last = merged.at(-1)
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end)
    else merged.push(range)
  }
  return merged
}

export function allowedRanges(spec, progress) {
  return mergeRanges([
    ...(spec?.only ? [spec.only] : []),
    ...(Array.isArray(spec?.ranges) ? spec.ranges : []),
    ...(Array.isArray(progress?.ranges) ? progress.ranges : []),
  ])
}

export function allowedPartIds(spec, progress) {
  return [...new Set([
    ...(Array.isArray(spec?.partIds) ? spec.partIds : []),
    ...(Array.isArray(progress?.partIds) ? progress.partIds : []),
  ].filter(id => Number.isSafeInteger(id) && id >= 0))]
}

export function covers(part, ranges) {
  return ranges.some(range => part.start < range.end && part.end > range.start)
}

export function partCovered(part, spec, progress) {
  if (covers(part, allowedRanges(spec, progress))) return true
  const ids = allowedPartIds(spec, progress)
  if (!ids.length) return false
  const rowIds = Array.isArray(part?.sourceIds) ? part.sourceIds : [part?.id]
  return rowIds.some(id => ids.includes(id))
}
