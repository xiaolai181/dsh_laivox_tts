import { createHash, randomUUID } from 'node:crypto'
import {
  applyDraftChoicesToRoles,
  computeDraftChoicesHash,
  computeEffectivePlanSig,
  computeReviewSignature,
  deriveCastReviewState,
} from '../domain/cast-review.mjs'
import { resolveRoleVoice, resolveEngineLabel } from '../domain/role-voice-resolve.mjs'
import { narratorDefaultFor } from '../domain/voice-assignment.mjs'
import { resolveGenerationOptions } from '../domain/workflow.mjs'
import { isCustomEngineId } from '../domain/engine-caps.mjs'
import { isEngineVoiceKey } from '../domain/book-voice-config.mjs'
import { canonicalPlan } from './ai-plan.mjs'
import { buildCostPlan, costTypeForEngine, engineCostIdentity, verifyCostConfirmation } from './cost-plan.mjs'
import { createDefaultRegistry, getCatalogEpoch, laivoxCatalog } from './engines/index.mjs'
import { plainSegments } from './editorial.mjs'
import { resolveMixedCatalogs, toSynthesisParts } from './plan.mjs'
import { scriptVariant } from './text.mjs'
import { edgeVoices } from './edge.mjs'
import { resolveVoicePlan } from './voice-plan.mjs'
import { coversFullChapterText, isIndependentFullRedo, normalizePlanRanges, normalizeRedoSalt, resolveRedoSalt } from './redo-salt.mjs'

const defaultRegistry = createDefaultRegistry()

function textSha256(text) {
  return createHash('sha256').update(String(text ?? '')).digest('hex')
}

function countChars(text) {
  return [...String(text ?? '')].length
}

/**
 * 判断持久化角色是否带有任一平台的音色绑定/确认/历史记录（纯内存检查，零 SQL / 零网络）。
 */
export function hasAnyPersistedVoiceBinding(role) {
  const v = role?.voices
  if (!v || typeof v !== 'object') return false
  if (v.override && typeof v.override.engine === 'string' && v.override.engine && typeof v.override.voiceId === 'string' && v.override.voiceId.trim()) {
    return true
  }
  for (const [k, val] of Object.entries(v)) {
    if (isEngineVoiceKey(k) && typeof val === 'string' && val.trim()) return true
  }
  if (v.autoBindings && typeof v.autoBindings === 'object') {
    for (const entry of Object.values(v.autoBindings)) {
      if (entry?.confirmed === true && typeof entry.voiceId === 'string' && entry.voiceId.trim()) return true
    }
  }
  if (v.historyCandidates && typeof v.historyCandidates === 'object') {
    for (const entry of Object.values(v.historyCandidates)) {
      if (typeof entry?.voiceId === 'string' && entry.voiceId.trim()) return true
    }
  }
  return false
}

/**
 * 基于现有已读取上下文判断角色展示来源（new | existing | unknown），与 confirmed/locked/override 完全独立。
 * 仅在现有数据能明确证明角色为新增时返回 new；缺乏可靠证据时返回 unknown（中性展示）。
 */
export function classifyRoleOrigin({
  roleId,
  rawRole = null,
  explicitNewRoleIds = null,
  remappedExistingRoleIds = null,
} = {}) {
  if (!roleId || roleId === 'narrator') return 'existing'
  if (explicitNewRoleIds instanceof Set && explicitNewRoleIds.has(roleId)) return 'new'
  if (remappedExistingRoleIds instanceof Set && remappedExistingRoleIds.has(roleId)) return 'existing'
  if (rawRole?.meta?.origin === 'new' && !hasAnyPersistedVoiceBinding(rawRole)) return 'new'
  if (hasAnyPersistedVoiceBinding(rawRole)) return 'existing'
  return 'unknown'
}

export function summarizeByEngine(plannedParts, readySet, defaultEngine, enginesMeta = []) {
  const map = new Map()
  for (const part of Array.isArray(plannedParts) ? plannedParts : []) {
    if (!part) continue
    const eng = typeof part.engine === 'string' && part.engine ? part.engine : defaultEngine
    if (!map.has(eng)) {
      map.set(eng, {
        engine: eng,
        label: resolveEngineLabel(eng, enginesMeta),
        costType: costTypeForEngine(eng),
        newParts: 0,
        newChars: 0,
        reusedParts: 0,
      })
    }
    const bucket = map.get(eng)
    if (readySet.has(part.key)) bucket.reusedParts += 1
    else {
      bucket.newParts += 1
      bucket.newChars += countChars(part.text)
    }
  }
  return [...map.values()].sort((a, b) => a.engine.localeCompare(b.engine))
}

function httpFault(code, status = 409, details = null) {
  const err = new Error(code)
  err.status = status
  if (details != null) err.details = details
  return err
}

/**
 * 只读预演章节真实配音阵容与合并报价（严禁写库、严禁发起任何 TTS 请求）。
 * 支持叠加未提交的 draftChoices，返回的 effectivePlanSig 不含可变 books.roles_rev。
 */
export async function buildCastReview({
  library,
  chapterId,
  engine = null,
  mode = 'multi',
  draftChoices = null,
  operationId = null,
  redoSalt = null,
  ranges = null,
  reuse = null,
  gatewayFor = null,
  registry = defaultRegistry,
  signal,
  refreshCatalog = false,
} = {}) {
  if (typeof chapterId !== 'string' || !chapterId) throw httpFault('INVALID_INPUT', 400)
  const chapter = await library.chapter(chapterId)
  if (!chapter) throw httpFault('CHAPTER_NOT_FOUND', 404)
  const settingsState = await library.settings?.()
  const settings = settingsState?.values ?? {}
  const targetMode = mode === 'reading' ? 'reading' : 'multi'
  const rawRoles = (await library.roles(chapter.book)) ?? []
  const voicePlan = resolveVoicePlan({
    chapter,
    roles: rawRoles,
    mode: targetMode,
    explicitEngine: engine,
    settings,
    isEngineKnown: id => registry.isKnownEngine(id, settings),
  })
  const base = {
    rev: chapter.rev,
    rolesRev: chapter.rolesRev,
    editorialResultJob: chapter.editorial?.resultJob ?? null,
  }
  const hasGaps = Boolean(chapter.editorial?.gaps?.length)
  const workingRoles = Array.isArray(draftChoices) && draftChoices.length
    ? applyDraftChoicesToRoles(voicePlan.roles, draftChoices, voicePlan.engine)
    : voicePlan.roles
  const draftChoicesHash = computeDraftChoicesHash(draftChoices ?? [])
  const enginesMeta = typeof registry.listManifests === 'function' ? registry.listManifests(settings) : []
  const spec = resolveGenerationOptions(
    { engine: voicePlan.engine, mode: targetMode, purpose: 'generate', clean: false },
    chapter,
    workingRoles,
    { registry, settings },
  )
  const plain = spec.cast ? null : plainSegments(chapter, spec)
  if (voicePlan.engineMissing || !plain || hasGaps) {
    return {
      chapterId: chapter.id,
      bookId: chapter.book,
      mode: targetMode,
      engine: voicePlan.engine,
      base,
      reviewState: voicePlan.engineMissing ? 'invalid' : 'none',
      required: false,
      blocked: Boolean(voicePlan.engineMissing),
      ...(voicePlan.engineMissing ? { blockedReason: 'ENGINE_REMOVED' } : {}),
      effectivePlanSig: null,
      reviewSig: null,
      draftChoicesHash,
      roles: [],
      byEngine: [],
      previewCostPlan: null,
    }
  }

  const usedRoleIds = new Set(
    targetMode === 'reading'
      ? ['narrator']
      : plain.segments.map(seg => seg?.roleId || 'narrator'),
  )
  const workingByIdForCheck = new Map(workingRoles.filter(Boolean).map(role => [role.id, role]))
  const rolesInUse = workingRoles.filter(r => r && usedRoleIds.has(r.id))
  const effectiveEngineOf = role => {
    const ov = role?.voices?.override
    if (ov && typeof ov.engine === 'string' && ov.engine && typeof ov.voiceId === 'string' && ov.voiceId.trim()) return ov.engine
    return voicePlan.engine
  }
  const hasPersistedVoice = (role, eng) => {
    const v = role?.voices ?? {}
    if (v.override && typeof v.override.engine === 'string' && v.override.engine && typeof v.override.voiceId === 'string' && v.override.voiceId.trim()) return true
    if (eng && typeof v[eng] === 'string' && v[eng].trim()) return true
    if (eng && v.autoBindings?.[eng]?.confirmed === true && typeof v.autoBindings[eng].voiceId === 'string' && v.autoBindings[eng].voiceId.trim()) return true
    return false
  }
  const needsLaivox = targetMode === 'reading'
    ? effectiveEngineOf(workingByIdForCheck.get('narrator')) === 'laivox'
    : (rolesInUse.some(r => effectiveEngineOf(r) === 'laivox')
      || (rolesInUse.length < usedRoleIds.size && voicePlan.engine === 'laivox')
      || (usedRoleIds.size === 0 && voicePlan.engine === 'laivox'))
  const needsPrimaryCustom = isCustomEngineId(voicePlan.engine) && (
    targetMode === 'reading'
      ? effectiveEngineOf(workingByIdForCheck.get('narrator')) === voicePlan.engine
      : (rolesInUse.some(r => effectiveEngineOf(r) === voicePlan.engine)
        || rolesInUse.length < usedRoleIds.size
        || usedRoleIds.size === 0)
  )
  const allPersistedConfirmed = [...usedRoleIds].every(rid => hasPersistedVoice(workingByIdForCheck.get(rid), voicePlan.engine))

  let catalog = edgeVoices
  let sessionAccount = null
  let credentialFingerprint = null
  const unverifiedEngines = new Set()
  if (voicePlan.engine === 'laivox') {
    if (needsLaivox) {
      try {
        if (typeof gatewayFor === 'function') {
          const session = await gatewayFor(undefined, signal)
          sessionAccount = session?.account ?? null
          credentialFingerprint = session?.credentialFingerprint ?? null
          catalog = await laivoxCatalog(session, signal, { refresh: refreshCatalog })
        } else {
          unverifiedEngines.add('laivox')
          catalog = []
        }
      } catch {
        unverifiedEngines.add('laivox')
        catalog = []
      }
    } else {
      catalog = []
    }
  } else if (isCustomEngineId(voicePlan.engine)) {
    if (needsPrimaryCustom) {
      const manifest = registry.getManifest(voicePlan.engine, settings)
      if (!manifest?.configured) {
        unverifiedEngines.add(voicePlan.engine)
        catalog = []
      } else {
        try {
          catalog = await registry.resolveCatalog(voicePlan.engine, { settings, roles: workingRoles, signal, refresh: refreshCatalog })
        } catch {
          // 已配置的自定义引擎允许手动绑定 voiceId，动态目录请求失败时不标记为 unverified
          catalog = []
        }
      }
    } else {
      catalog = []
    }
  }

  const narratorDefault = narratorDefaultFor(voicePlan.engine, sessionAccount, catalog, settings?.laivoxNarratorDefault)
  const manifests = registry.manifestMap(settings)
  const mixed = await resolveMixedCatalogs({
    engine: voicePlan.engine,
    mode: targetMode,
    roles: workingRoles,
    readingVoices: chapter.readingVoices ?? null,
    chapter,
    settings,
    registry,
    gatewayFor,
    primaryCatalog: catalog,
    signal,
    refresh: refreshCatalog,
    loadLaivoxCatalog: laivoxCatalog,
  })
  for (const eng of mixed.usedEngines ?? []) {
    if (eng === 'laivox' && !(mixed.catalogs?.laivox?.length || (voicePlan.engine === 'laivox' && catalog.length))) {
      unverifiedEngines.add('laivox')
    } else if (isCustomEngineId(eng) && !registry.getManifest(eng, settings)?.configured) {
      unverifiedEngines.add(eng)
    }
  }
  if (sessionAccount === null && credentialFingerprint === null && mixed.laivoxSession) {
    sessionAccount = mixed.laivoxSession.account ?? null
    credentialFingerprint = mixed.laivoxSession.credentialFingerprint ?? null
  }
  const catalogs = mixed.catalogs
  const resolvedRedoSalt = await resolveRedoSalt({
    library,
    chapterId: chapter.id,
    mode: targetMode,
    explicitSalt: redoSalt,
  })
  const normalizedRanges = normalizePlanRanges(ranges)
  const lexiconRules = (await library.listEffectiveLexicon?.(chapter.book)) ?? []
  let planned
  try {
    planned = toSynthesisParts(
      plain.segments,
      narratorDefault ? { ...spec, laivoxNarratorDefault: narratorDefault } : spec,
      plain.version,
      workingRoles,
      catalog,
      scriptVariant(chapter.text),
      chapter.voiceRule,
      {
        speakText: plain.version === 3 ? 'extract-v1' : 'role-prefix-v1',
        roles: workingRoles,
        readingVoices: chapter.readingVoices ?? null,
        manifests,
        catalogs,
        lexiconRules,
        trimSilence: Boolean(settings?.audioDsp?.trimSilence),
        redoSalt: resolvedRedoSalt,
      },
    )
  } catch (error) {
    if (error?.message === 'CHAPTER_EMPTY') {
      return {
        chapterId: chapter.id,
        bookId: chapter.book,
        mode: targetMode,
        engine: voicePlan.engine,
        base,
        reviewState: 'ready',
        required: false,
        blocked: false,
        effectivePlanSig: computeEffectivePlanSig({
          chapterId: chapter.id, textSha256: textSha256(chapter.text), editorialResultJob: base.editorialResultJob,
          mode: targetMode, engine: voicePlan.engine, roleBindings: [], partKeys: [],
        }),
        reviewSig: computeReviewSignature({
          bookId: chapter.book, chapterId: chapter.id, mode: targetMode, engine: voicePlan.engine,
          editorialResultJob: base.editorialResultJob, chapterRev: chapter.rev, rolesRev: chapter.rolesRev,
          roleBindings: [], catalogEpoch: getCatalogEpoch(),
        }),
        draftChoicesHash,
        roles: [],
        byEngine: [],
        previewCostPlan: null,
      }
    }
    const catalogOfflineForRole = needsLaivox && unverifiedEngines.has('laivox') && error?.message === 'VOICE_CATALOG_EMPTY'
    return {
      chapterId: chapter.id,
      bookId: chapter.book,
      mode: targetMode,
      engine: voicePlan.engine,
      base,
      reviewState: 'invalid',
      required: true,
      blocked: true,
      blockedReason: catalogOfflineForRole ? 'CATALOG_UNVERIFIED' : (error?.message || 'VOICE_UNAVAILABLE'),
      ...(catalogOfflineForRole && allPersistedConfirmed ? { allPersistedConfirmed: true } : {}),
      effectivePlanSig: null,
      reviewSig: null,
      draftChoicesHash,
      roles: [],
      byEngine: [],
      previewCostPlan: null,
    }
  }

  const partsByRole = new Map()
  const voiceByRoleFromPlan = new Map()
  for (const part of planned.parts) {
    const rid = part.roleId || 'narrator'
    partsByRole.set(rid, (partsByRole.get(rid) ?? 0) + 1)
    if (!voiceByRoleFromPlan.has(rid)) voiceByRoleFromPlan.set(rid, part)
  }
  const workingById = new Map(workingRoles.map(role => [role.id, role]))
  const rawById = new Map(rawRoles.filter(Boolean).map(role => [role.id, role]))
  if (!workingById.has('narrator')) {
    workingById.set('narrator', { id: 'narrator', name: '旁白', gender: '', age: '', voices: {} })
  }
  const autoVoiceMap = new Map([...voiceByRoleFromPlan.entries()].map(([rid, p]) => [rid, p.voiceId]))
  const catalogsByEngine = catalogs ?? { [voicePlan.engine]: catalog }
  const resolvedRoles = []
  for (const [rid, partCount] of partsByRole.entries()) {
    const role = workingById.get(rid) ?? { id: rid, name: rid, gender: '', age: '', voices: {} }
    const plannedPart = voiceByRoleFromPlan.get(rid)
    const info = resolveRoleVoice(role, voicePlan.engine, autoVoiceMap, {
      engines: enginesMeta,
      catalogsByEngine,
      defaultCatalog: catalog,
    })
    const effectiveEngine = plannedPart?.engine || info.engine || voicePlan.engine
    const effectiveVoiceId = plannedPart?.voiceId || info.voiceId || ''
    const hasDraft = Array.isArray(draftChoices) && draftChoices.some(c => c?.roleId === rid)
    const historyCandidate = role.voices?.historyCandidates?.[voicePlan.engine] ?? null
    const roleOrigin = classifyRoleOrigin({ roleId: rid, rawRole: rawById.get(rid) ?? null })
    resolvedRoles.push({
      roleId: rid,
      name: role.name ?? rid,
      gender: role.gender ?? '',
      age: role.age ?? '',
      engine: effectiveEngine,
      engineLabel: resolveEngineLabel(effectiveEngine, enginesMeta),
      voiceId: effectiveVoiceId,
      voiceName: info.voiceName || effectiveVoiceId,
      voiceRevision: typeof plannedPart?.voiceRevision === 'string' ? plannedPart.voiceRevision : null,
      source: info.source,
      bindingSource: hasDraft ? 'override' : info.bindingSource,
      confirmed: hasDraft ? true : Boolean(info.confirmed),
      usable: unverifiedEngines.has(effectiveEngine) ? false : Boolean(info.usable && effectiveVoiceId),
      ...(unverifiedEngines.has(effectiveEngine) ? { reason: 'catalog_unverified' } : (info.reason ? { reason: info.reason } : {})),
      roleOrigin,
      partCount,
      historyCandidate,
    })
  }
  resolvedRoles.sort((a, b) => (a.roleId === 'narrator' ? -1 : b.roleId === 'narrator' ? 1 : a.name.localeCompare(b.name)))

  const roleBindings = resolvedRoles.map(item => ({
    roleId: item.roleId,
    engine: item.engine,
    voiceId: item.voiceId,
    voiceRevision: item.voiceRevision,
  }))
  const effectivePlanSig = computeEffectivePlanSig({
    chapterId: chapter.id,
    textSha256: textSha256(chapter.text),
    editorialResultJob: base.editorialResultJob,
    mode: targetMode,
    engine: voicePlan.engine,
    roleBindings,
    partKeys: planned.parts.map(p => p.key),
  })
  const explicitSalt = normalizeRedoSalt(redoSalt)
  const hasDraftChoices = Array.isArray(draftChoices) && draftChoices.length > 0
  let reviewSig
  if (hasDraftChoices) {
    const persisted = await buildCastReview({
      library, chapterId, engine: voicePlan.engine, mode: targetMode,
      redoSalt: resolvedRedoSalt, ranges: normalizedRanges, reuse: explicitSalt ? reuse : true,
      gatewayFor, registry, signal, refreshCatalog,
    })
    reviewSig = persisted.reviewSig
  } else {
    reviewSig = computeReviewSignature({
      bookId: chapter.book,
      chapterId: chapter.id,
      mode: targetMode,
      engine: voicePlan.engine,
      editorialResultJob: base.editorialResultJob,
      chapterRev: chapter.rev,
      rolesRev: chapter.rolesRev,
      roleBindings,
      catalogEpoch: getCatalogEpoch(),
    })
  }
  const hasCatalogUnverified = resolvedRoles.some(r => r.reason === 'catalog_unverified')
  const reviewState = hasCatalogUnverified
    ? 'invalid'
    : deriveCastReviewState({ chapter, roles: workingRoles, resolvedRoles, mode: targetMode, hasGaps })
  const blocked = reviewState === 'invalid'
  const required = reviewState === 'required' || reviewState === 'invalid'
  const onlyCatalogUnverifiedBlocked = Boolean(
    blocked
    && hasCatalogUnverified
    && resolvedRoles.every(r => r.usable || r.reason === 'catalog_unverified'),
  )
  const catalogOnlyBlocked = Boolean(onlyCatalogUnverifiedBlocked && resolvedRoles.every(r => r.confirmed))

  const readyRows = await library.audioKeys(chapter.id)
  const readySet = new Set(readyRows.map(item => item.key))
  const isPartialRanges = Boolean(normalizedRanges?.length && !coversFullChapterText(normalizedRanges, chapter.text.length))
  const billedParts = isPartialRanges
    ? planned.parts.filter(p => normalizedRanges.some(r => p.start < r.end && p.end > r.start))
    : planned.parts
  const independentFullRedo = isIndependentFullRedo({ redoSalt: explicitSalt, reuse, ranges: normalizedRanges }, chapter.text.length)
  const byEngine = summarizeByEngine(billedParts, independentFullRedo ? new Set() : readySet, voicePlan.engine, enginesMeta)
  const newChars = byEngine.reduce((sum, item) => sum + item.newChars, 0)
  const newParts = byEngine.reduce((sum, item) => sum + item.newParts, 0)
  const reusedParts = byEngine.reduce((sum, item) => sum + item.reusedParts, 0)
  if (
    byEngine.some(item => item.engine === 'laivox')
    && sessionAccount === null
    && credentialFingerprint === null
    && typeof gatewayFor === 'function'
  ) {
    try {
      const session = await gatewayFor(undefined, signal)
      sessionAccount = session?.account ?? null
      credentialFingerprint = session?.credentialFingerprint ?? null
    } catch (error) {
      if (signal?.aborted) throw error
    }
  }
  const engineIdentities = byEngine.map(item =>
    engineCostIdentity(item.engine, settings, item.engine === 'laivox' ? sessionAccount : null, item.engine === 'laivox' ? credentialFingerprint : null),
  )
  const effectiveEngineIdentities = engineIdentities.length
    ? engineIdentities
    : [engineCostIdentity(voicePlan.engine, settings, sessionAccount, credentialFingerprint)]
  const libraryKey = typeof library.libraryId === 'function' ? await library.libraryId() : 'local'
  const previewCostPlan = buildCostPlan({
    operationId: typeof operationId === 'string' && operationId ? operationId : randomUUID(),
    libraryId: libraryKey,
    purpose: 'generate',
    scope: {
      chapterId: chapter.id,
      chapterRev: chapter.rev,
      mode: targetMode,
      engine: voicePlan.engine,
      clean: false,
      cast: false,
      effectivePlanSig,
      draftChoicesHash,
      byEngine,
      newParts,
      newChars,
      reusedParts,
      approvedNewChars: newChars,
      planSubject: null,
      ...(resolvedRedoSalt ? { redoSalt: resolvedRedoSalt } : {}),
      ...(normalizedRanges ? { ranges: normalizedRanges } : {}),
    },
    engines: effectiveEngineIdentities,
    segments: newParts,
    chars: newChars,
    modelRequests: 0,
    provisional: false,
  })

  return {
    chapterId: chapter.id,
    bookId: chapter.book,
    mode: targetMode,
    engine: voicePlan.engine,
    base,
    reviewState,
    required,
    blocked,
    ...(onlyCatalogUnverifiedBlocked ? { blockedReason: 'CATALOG_UNVERIFIED' } : {}),
    ...(catalogOnlyBlocked ? { catalogOnlyBlocked: true } : {}),
    effectivePlanSig,
    reviewSig,
    draftChoicesHash,
    redoSalt: resolvedRedoSalt,
    ranges: normalizedRanges,
    roles: resolvedRoles,
    byEngine,
    newParts,
    newChars,
    reusedParts,
    previewCostPlan,
  }
}

/**
 * 原子固化本章角色音色（未确认自动音色写入 autoBindings，显式选择写 override）。
 * 绝不持锁跨网络；同 operationId 幂等，异 payload 抛 OPERATION_ID_REUSED。
 */
export async function commitCastReview({
  library,
  chapterId,
  engine = null,
  mode = 'multi',
  base = null,
  reviewSig,
  operationId,
  choices = [],
  allowCancelPaused = false,
  confirmedPausedJobIds = null,
  confirmedPausedJobs = null,
  candidateVersionId = null,
  redoSalt = null,
  ranges = null,
  reuse = null,
  gatewayFor = null,
  registry = defaultRegistry,
  signal,
} = {}) {
  if (typeof chapterId !== 'string' || !chapterId || typeof reviewSig !== 'string' || !reviewSig) {
    throw httpFault('INVALID_INPUT', 400)
  }
  const opId = typeof operationId === 'string' && operationId.trim() ? operationId.trim() : ''
  if (!opId) throw httpFault('INVALID_INPUT', 400)

  if (candidateVersionId && typeof library.getScriptVersionSlot === 'function') {
    const slot = await library.getScriptVersionSlot({ chapter: chapterId, slot: 'candidate', includeBody: false })
    if (slot && slot.versionId === candidateVersionId) {
      throw httpFault('CANDIDATE_NOT_ADOPTED', 409)
    }
  }

  const normalizedRanges = normalizePlanRanges(ranges)
  const internalReuse = normalizeRedoSalt(redoSalt) ? reuse : true
  const current = await buildCastReview({
    library,
    chapterId,
    engine,
    mode,
    redoSalt,
    ranges: normalizedRanges,
    reuse,
    gatewayFor,
    registry,
    signal,
  })
  if (base && (base.rev !== current.base.rev || base.rolesRev !== current.base.rolesRev || (base.editorialResultJob ?? null) !== (current.base.editorialResultJob ?? null))) {
    throw httpFault('CAST_REVIEW_STALE', 409, { latest: current })
  }
  if (current.reviewSig !== reviewSig) {
    throw httpFault('CAST_REVIEW_STALE', 409, { latest: current })
  }

  const choiceByRole = new Map(
    (Array.isArray(choices) ? choices : [])
      .filter(item => item && typeof item.roleId === 'string' && item.roleId)
      .map(item => [item.roleId, item]),
  )
  const previewWithChoices = choiceByRole.size
    ? await buildCastReview({
        library,
        chapterId,
        engine: current.engine,
        mode: current.mode,
        redoSalt: current.redoSalt,
        ranges: normalizedRanges,
        reuse: internalReuse,
        draftChoices: [...choiceByRole.values()],
        gatewayFor,
        registry,
        signal,
      })
    : current
  if (previewWithChoices.blocked || previewWithChoices.roles.some(r => !r.usable || !r.voiceId)) {
    throw httpFault('CAST_VOICE_UNAVAILABLE', 409, { latest: previewWithChoices })
  }

  const rolePatches = []
  for (const role of previewWithChoices.roles) {
    const explicit = choiceByRole.get(role.roleId)
    if (explicit) {
      if (explicit.clearOverride) {
        rolePatches.push({
          id: role.roleId,
          voices: {
            override: null,
            autoBindings: {
              [current.engine]: {
                engine: role.engine,
                voiceId: role.voiceId,
                confirmed: true,
                source: role.historyCandidate ? 'history' : 'auto',
              },
            },
          },
        })
      } else if (explicit.engine && explicit.voiceId) {
        rolePatches.push({
          id: role.roleId,
          voices: {
            override: { engine: explicit.engine.trim(), voiceId: explicit.voiceId.trim() },
            autoBindings: {
              [current.engine]: {
                engine: explicit.engine.trim(),
                voiceId: explicit.voiceId.trim(),
                confirmed: true,
                source: 'auto',
              },
            },
          },
        })
      }
      continue
    }
    if (!role.confirmed) {
      rolePatches.push({
        id: role.roleId,
        voices: {
          autoBindings: {
            [current.engine]: {
              engine: role.engine,
              voiceId: role.voiceId,
              confirmed: true,
              source: role.historyCandidate ? 'history' : 'auto',
            },
          },
        },
      })
    }
  }

  const digest = computeDraftChoicesHash([
    ...rolePatches.map(p => ({
      roleId: p.id,
      engine: p.voices?.override?.engine ?? p.voices?.autoBindings?.[current.engine]?.engine ?? '',
      voiceId: p.voices?.override?.voiceId ?? p.voices?.autoBindings?.[current.engine]?.voiceId ?? '',
      clearOverride: p.voices?.override === null,
    })),
  ])
  let affectedChapterIds = []
  if (rolePatches.length) {
    const saved = await library.saveRoleBook({
      book: current.bookId,
      baseRolesRev: current.base.rolesRev,
      roles: rolePatches,
      allowCancelPaused,
      ...(Array.isArray(confirmedPausedJobIds) ? { confirmedPausedJobIds } : {}),
      ...(Array.isArray(confirmedPausedJobs) ? { confirmedPausedJobs } : {}),
      receipt: {
        id: opId,
        kind: 'cast-review-confirm',
        digest: `${reviewSig}:${digest}`,
      },
    })
    affectedChapterIds = saved.affectedChapterIds ?? []
  }
  const after = await buildCastReview({
    library,
    chapterId,
    engine: current.engine,
    mode: current.mode,
    redoSalt: current.redoSalt,
    ranges: normalizedRanges,
    reuse: internalReuse,
    gatewayFor,
    registry,
    signal,
  })
  return {
    ok: true,
    base: after.base,
    reviewSig: after.reviewSig,
    effectivePlanSig: after.effectivePlanSig,
    reviewState: after.reviewState,
    required: after.required,
    blocked: after.blocked,
    redoSalt: after.redoSalt,
    roles: after.roles,
    affectedChapterIds,
  }
}

/**
 * 合并一次点击闭环：先按幂等键重放防重复入队，再原子固化并核验等价后入队合成。
 */
export async function confirmCastAndStart({
  library,
  jobs,
  chapterId,
  engine = null,
  mode = 'multi',
  base = null,
  reviewSig,
  effectivePlanSig,
  operationId,
  startOperationId = null,
  draftChoices = [],
  costConfirmation = null,
  allowCancelPaused = false,
  confirmedPausedJobIds = null,
  confirmedPausedJobs = null,
  redoSalt = null,
  ranges = null,
  reuse = null,
  gatewayFor = null,
  registry = defaultRegistry,
  signal,
} = {}) {
  if (typeof operationId !== 'string' || !operationId.trim()) throw httpFault('INVALID_INPUT', 400)
  const opId = operationId.trim()
  const startOpId = typeof startOperationId === 'string' && startOperationId.trim()
    ? startOperationId.trim()
    : `${opId}:start`
  if (startOpId === opId) throw httpFault('INVALID_INPUT', 400)

  // 入口优先重放 startOpId，覆盖“入队成功但响应丢失”的重试场景。
  if (typeof library.operation === 'function') {
    const startPrev = await library.operation(startOpId).catch(() => null)
    if (Array.isArray(startPrev) && startPrev.length > 0) {
      const replayedJobs = await Promise.all(startPrev.map(id => library.job(id)))
      if (replayedJobs.every(Boolean)) {
        return { ok: true, replay: true, cast: { ok: true, replay: true }, jobs: replayedJobs }
      }
    }
  }

  const normalizedRanges = normalizePlanRanges(ranges)
  const explicitSalt = normalizeRedoSalt(redoSalt)
  const effectiveReuse = explicitSalt ? reuse : true
  const castAlreadyCommitted = typeof library.operation === 'function'
    ? Boolean(await library.operation(opId).catch(() => null))
    : false

  let castResult
  let castCommitted = castAlreadyCommitted
  let frozenSalt = explicitSalt
  let targetEngine = engine
  let targetMode = mode
  if (castAlreadyCommitted) {
    // 角色已于上次请求固化成功但入队未完成，跳过旧 reviewSig 核对并直接进入后续等价核验与幂等入队。
    castResult = { ok: true, replay: true }
  } else {
    const pre = await buildCastReview({
      library,
      chapterId,
      engine,
      mode,
      redoSalt: explicitSalt,
      ranges: normalizedRanges,
      reuse,
      draftChoices,
      gatewayFor,
      registry,
      signal,
    })
    if (pre.blocked) throw httpFault('CAST_VOICE_UNAVAILABLE', 409, { latest: pre })
    if (effectivePlanSig && pre.effectivePlanSig !== effectivePlanSig) {
      throw httpFault('PLAN_SIGNATURE_MISMATCH', 409, { latest: pre })
    }
    if (pre.previewCostPlan?.requiresConfirmation) {
      if (!costConfirmation) throw httpFault('CONFIRMATION_REQUIRED', 409, { costPlan: pre.previewCostPlan })
      try {
        verifyCostConfirmation(costConfirmation, {
          matchEffectivePlanSig: true,
          effectivePlanSig: pre.effectivePlanSig,
          engines: pre.previewCostPlan.engines,
          chars: pre.previewCostPlan.chars,
          byEngine: pre.byEngine,
          purpose: 'generate',
        })
      } catch {
        throw httpFault('PLAN_SIGNATURE_MISMATCH', 409, { latest: pre })
      }
    }
    frozenSalt = pre.redoSalt
    targetEngine = pre.engine
    targetMode = pre.mode
    if ((Array.isArray(draftChoices) && draftChoices.length > 0) || pre.required) {
      castResult = await commitCastReview({
        library,
        chapterId,
        engine: pre.engine,
        mode: pre.mode,
        base: base ?? pre.base,
        reviewSig,
        operationId: opId,
        choices: draftChoices,
        allowCancelPaused,
        confirmedPausedJobIds,
        confirmedPausedJobs,
        redoSalt: frozenSalt,
        ranges: normalizedRanges,
        reuse: effectiveReuse,
        gatewayFor,
        registry,
        signal,
      })
      castCommitted = true
    } else {
      castResult = {
        ok: true,
        base: pre.base,
        reviewSig: pre.reviewSig,
        effectivePlanSig: pre.effectivePlanSig,
        reviewState: pre.reviewState,
        required: pre.required,
        blocked: pre.blocked,
        redoSalt: pre.redoSalt,
        roles: pre.roles,
        affectedChapterIds: [],
      }
    }
  }

  let enqueued
  try {
    const fresh = await buildCastReview({
      library,
      chapterId,
      engine: targetEngine,
      mode: targetMode,
      redoSalt: frozenSalt,
      ranges: normalizedRanges,
      reuse: effectiveReuse,
      gatewayFor,
      registry,
      signal,
    })
    if (fresh.blocked) throw httpFault('CAST_VOICE_UNAVAILABLE', 409, { latest: fresh })
    if (effectivePlanSig && fresh.effectivePlanSig !== effectivePlanSig) {
      throw httpFault('PLAN_SIGNATURE_MISMATCH', 409, { latest: fresh })
    }
    if (fresh.previewCostPlan?.requiresConfirmation && costConfirmation) {
      const snap = verifyCostConfirmation(costConfirmation, {
        matchEffectivePlanSig: true,
        effectivePlanSig: fresh.effectivePlanSig,
        engines: fresh.previewCostPlan.engines,
        chars: fresh.previewCostPlan.chars,
        byEngine: fresh.byEngine,
        purpose: 'generate',
      })
      if (canonicalPlan(snap.scope?.byEngine ?? []) !== canonicalPlan(fresh.byEngine)) {
        throw httpFault('PLAN_SIGNATURE_MISMATCH', 409, { latest: fresh })
      }
    }

    const chapterText = (await library.chapter?.(chapterId).catch(() => null))?.text ?? ''
    const independentRedo = isIndependentFullRedo({ redoSalt: explicitSalt, reuse, ranges: normalizedRanges }, chapterText.length)
    enqueued = await jobs.enqueue([chapterId], {
      engine: fresh.engine,
      mode: fresh.mode,
      purpose: 'generate',
      clean: false,
      forceRecast: false,
      reuse: independentRedo ? false : true,
      castReviewPolicy: 'reviewed',
      reviewSig: fresh.reviewSig,
      effectivePlanSig: fresh.effectivePlanSig,
      ...(fresh.redoSalt ? { redoSalt: fresh.redoSalt } : {}),
      ...(normalizedRanges ? { ranges: normalizedRanges } : {}),
      allowOverlap: false,
      operationId: startOpId,
      bases: [{ id: chapterId, ...fresh.base }],
      ...(costConfirmation ? { costConfirmation } : {}),
    }, signal)
  } catch (err) {
    if (castCommitted && err && typeof err === 'object') {
      err.details = { ...(err.details ?? {}), castCommitted: true }
    }
    throw err
  }

  return { ok: true, cast: castResult, jobs: enqueued }
}
