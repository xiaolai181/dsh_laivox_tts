import { createWriteStream } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { isCustomEngineId } from '../domain/engine-caps.mjs'
import { buildPublicAudioDiff, diffChapterAudio } from './audio-plan.mjs'
import {
  computeCustomConnectivityFingerprint,
  CUSTOM_PROVIDER_IDS,
  getCustomProviderManifest,
  isCrossOriginChange,
  isStrictLoopbackHostDomain,
  parseExtraBodyJson,
  resolveSafeProbeText,
} from '../domain/custom-providers.mjs'
import { applyPronunciation } from '../domain/pronunciation.mjs'
import { stripPauseMarkup } from '../domain/pause-markup.mjs'
import { DEFAULT_LOUDNESS_TARGET, KEEP_PREVIOUS_AUDIO, sanitizeCustomEngineProfile } from '../domain/production.mjs'
import { narratorDefaultFor } from '../domain/voice-assignment.mjs'
import { isEngineVoiceKey, projectVoiceRoles, resolveBookEngine } from '../domain/book-voice-config.mjs'
import { deriveCastReviewState } from '../domain/cast-review.mjs'
import { buildCastReview, commitCastReview, confirmCastAndStart } from './cast-review.mjs'
import { applySoftLoudness } from './audio-dsp.mjs'
import { encodeWav } from './wav.mjs'
import {
  AI_PACK_PAGE,
  createCustomCredentials,
  createDefaultRegistry,
  engineErrorCode,
  getCatalogEpoch,
  KEY_PAGE,
  laivoxAuthorize,
  laivoxCatalog,
  laivoxHandoff,
  laivoxPackCatalog,
  laivoxPairPoll,
  laivoxPairStart,
  laivoxReportTermsConsent,
  laivoxStatusView,
  laivoxSwitchLedger,
  laivoxUsage,
  onVoiceRevisionChange,
  PACK_PAGE,
  PRIVACY_PAGE,
  START_PAGE,
  TERMS_PAGE,
  validateEngineUrl,
} from './engines/index.mjs'
import { choosePlayable, isComplete, staleReason } from './playable.mjs'
import { edgeVoices } from './edge.mjs'
import { aiRefineSelection, editorialSignature, modelDirectory, modelReasoning, plainSegments } from './editorial.mjs'
import { createCloudEditorialProvider } from './editorial-providers/laivox-cloud.mjs'
import { modelUsageTotals } from './model-usage.mjs'
import { collectBytes, IMPORT_LIMIT } from './import/index.mjs'
import { checkedText, firstTitle, titleOf } from './input.mjs'
import { assertComplianceConfirmed, attachment, mediaProjection, registerMediaRoutes, sanitizeName } from './media.mjs'
import { createMp3Encoder } from './mp3.mjs'
import { segmentChapter, segmentVersion } from '../domain/segment.mjs'
import { diffScriptLines, partsFromLines, resolveScriptAnchor } from '../domain/script-lines.mjs'
import { assertTermsAccepted, CURRENT_TERMS_VERSION, resolveGenerationOptions } from '../domain/workflow.mjs'
import { buildCostPlan, claimCostIntent, confirmationRequiredError, costFingerprint, engineCostIdentity, verifyCostConfirmation } from './cost-plan.mjs'
import { allowedPartIds, allowedRanges, planComplete, resolveMixedCatalogs, toSynthesisParts } from './plan.mjs'
import { getCachedAudioDiff, invalidateAudioDiffCache, setCachedAudioDiff } from './audio-diff-cache.mjs'
import { isJobAfterAudioClear, normalizePlanRanges, resolveAudioClearedAt, resolveRedoSalt } from './redo-salt.mjs'
export { getCachedAudioDiff, invalidateAudioDiffCache, setCachedAudioDiff }
import { createProductionService } from './production.mjs'
import { scriptVariant } from './text.mjs'
import { PLUGIN_ID } from '../domain/plugin.mjs'
import { formatNotesMarkdown } from '../domain/notes.mjs'
import { proposalView } from './chat.mjs'
import { createQuickStudioService } from './quick-studio.mjs'
import { createBatchPipeline } from './batch-pipeline.mjs'
import { ARCHIVE_LAIVOX_MAX_BYTES, ARCHIVE_MAX_JSON_BYTES, ARCHIVE_MAX_TOTAL_BYTES, buildCrossAppCastPayload, exportLaivoxBookArchive, exportProjectArchive, importProjectArchive, importProjectArchiveFromFile, planLaivoxBookExport } from './project-archive.mjs'

export function errorCode(error) {
  const engineCode = engineErrorCode(error)
  if (engineCode) return engineCode
  return /^[A-Z][A-Z0-9_]+$/u.test(error?.message ?? '') ? error.message : 'SERVICE_UNAVAILABLE'
}

// Ids stored by the plugin are short strings (UUIDs). Anything else must be a
// 400, not a sqlite binding error reported as an outage.
export function idOf(value) {
  if (typeof value !== 'string' || !value || value.length > 128) throw new Error('INVALID_INPUT')
  return value
}

const offset = params => Math.min(100_000, Math.max(0, Number.parseInt(params.get('offset'), 10) || 0))
const search = params => (params.get('q') ?? '').trim().slice(0, 180)
const session = value => typeof value === 'string' && value.length > 0 && value.length <= 180 ? value : null

async function requestJSON(request) {
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') throw new Error('INVALID_INPUT')
  let bytes
  try { bytes = await collectBytes(request.body, 12 * 1024 ** 2, request.signal) }
  catch (error) {
    // Only chapter text makes a JSON body this large; the import limit's message
    // would talk about files.
    if (error?.message === 'IMPORT_TOO_LARGE') throw new Error('TEXT_TOO_LONG')
    throw error
  }
  const value = JSON.parse(bytes.toString('utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_INPUT')
  return value
}

export function jobSummary(job) {
  const { progress } = job
  const counts = {}
  for (const phase of ['clean', 'cast']) {
    const total = progress[phase + 'Total']
    if (Number.isInteger(total)) counts[phase] = {
      done: Math.min(total, progress[phase + 'Done'] ?? progress[phase]?.length ?? 0), total,
    }
  }
  const total = progress.total ?? progress.parts?.length ?? 0
  const tokens = modelUsageTotals(progress.aiTokens, progress.aiRequests)
  return { id: job.id, chapter: job.chapter, state: job.state, title: job.title, bookTitle: job.bookTitle, purpose: job.spec.purpose, rev: job.rev,
    engine: job.spec.engine, mode: job.spec.mode ?? null,
    editorialProvider: job.spec?.editorialProvider ?? null,
    ...(job.spec?.candidateMode === true || job.spec?.candidateMode === 1 ? { candidateMode: true } : {}),
    isSnippet: Boolean(job.isSnippet), stage: progress.stage, error: progress.error, errorDetail: progress.errorDetail ?? null,
    errorPart: progress.errorPart ?? null, pauseReason: progress.pauseReason,
    skipped: Number.isInteger(progress.skipped) && progress.skipped > 0 ? progress.skipped : 0,
    ...(progress.yieldWait ? { yieldWait: true } : {}),
    ...(Number.isSafeInteger(progress.retryAfter) ? { retryAfter: progress.retryAfter } : {}),
    laivoxPause: progress.laivoxPause ?? null,
    ...(job.state === 'paused' && progress.autoResume && typeof progress.autoResume === 'object' ? { autoResume: progress.autoResume } : {}),
    fill: Boolean(progress.fill), filled: (progress.parts ?? []).filter(part => part.primary).length,
    total, counts, scope: (job.spec?.only || job.spec?.ranges?.length || job.spec?.partIds?.length) ? 'range' : 'chapter',
    // Still scripting while it synthesizes: more parts will follow (see cast-pipeline.mjs).
    ...(progress.partsOpen ? { open: true } : {}),
    // A retake of a range that already had audio (see listenFields in jobs.mjs).
    ...(job.spec?.retake ? { retake: true } : {}),
    ...((job.spec?.only || job.spec?.ranges?.length) ? { ranges: allowedRanges(job.spec, progress).map(range => [range.start, range.end]) } : {}),
    ...((job.spec?.partIds?.length || progress.partIds?.length) ? { partIds: allowedPartIds(job.spec, progress) } : {}),
    ...(job.spec?.retake === true && Number.isInteger(progress.retakeTotal)
      ? { synthesis: { done: Math.min(Array.isArray(progress.retaken) ? progress.retaken.length : 0, Math.max(0, progress.retakeTotal)), total: Math.max(0, progress.retakeTotal), retake: true } }
      : Number.isInteger(progress.synthesisDone) ? { synthesis: { done: progress.synthesisDone, total } } : {}),
    ...(progress.engineErrors && Object.keys(progress.engineErrors).length ? { engineErrors: progress.engineErrors } : {}),
    ...(Array.isArray(progress.channelFaults) && progress.channelFaults.length ? { channelFaults: progress.channelFaults } : {}),
    ...(progress.partial ? { partial: true, partialMissing: progress.partialMissing ?? 0 } : {}),
    ...(progress.uncertain ? { uncertain: progress.uncertain } : {}),
    ...(Number.isInteger(progress.scriptedLines) && progress.scriptedLines > 0 ? { scriptedLines: progress.scriptedLines } : {}),
    ...(typeof progress.cloudPhase === 'string' && progress.cloudPhase ? { cloudPhase: progress.cloudPhase } : {}),
    ...(progress.cleanDiffGuardTriggered ? { cleanDiffGuardTriggered: true } : {}),
    ...(Number.isFinite(progress.stageStartedAt) ? { stageStartedAt: progress.stageStartedAt } : {}),
    ...(progress.cloudMetaDone ? { cloudMetaDone: true } : {}),
    ...(Number.isInteger(progress.cloudFilledGaps) && progress.cloudFilledGaps > 0 ? { cloudFilledGaps: progress.cloudFilledGaps } : {}),
    ...(Number.isInteger(progress.localFilledGaps) && progress.localFilledGaps > 0 ? { localFilledGaps: progress.localFilledGaps } : {}),
    ...(Number.isInteger(progress.aiRequests) ? { ai: { requests: progress.aiRequests, chars: progress.aiChars ?? 0,
      ...(tokens ? { tokens } : {}) } } : {}) }
}

function sessionJob(job) {
  return { ...jobSummary(job), ...(typeof job.nextId === 'string' && job.nextId ? { nextId: job.nextId } : {}) }
}

const defaultRegistry = createDefaultRegistry()

async function resolvePlayableForPlan(library, id, mode, jobs, readySet) {
  const completeHere = jobs.find(job => isComplete(job, readySet))
  const latestComplete = !completeHere && typeof library.latestCompleteAudioJob === 'function'
    ? await library.latestCompleteAudioJob(id)
    : null
  const cachedModes = typeof library.cachedModeJobs === 'function' ? await library.cachedModeJobs(id) : null
  const modeComplete = cachedModes?.[mode]?.jobId
    ? (jobs.find(job => job.id === cachedModes[mode].jobId) ?? (await library.job?.(cachedModes[mode].jobId)))
    : null
  return choosePlayable({
    requested: modeComplete && isComplete(modeComplete, readySet) ? modeComplete : null,
    jobs,
    latestComplete,
    ready: readySet,
    keepPrevious: KEEP_PREVIOUS_AUDIO,
  }) ?? (isComplete(latestComplete, readySet) ? latestComplete : null)
}

export async function chapterAudioPlan(library, id, engine, mode, gatewayFor, signal, { registry = defaultRegistry, refreshCatalog = false, redoSalt = null } = {}) {
  const settingsState = await library.settings?.()
  const settings = settingsState?.values ?? null
  const settingsRev = settingsState?.revision ?? 0
  if (!registry.isKnownEngine(engine, settings) || !['reading', 'multi'].includes(mode)) throw new Error('INVALID_INPUT')
  const chapter = await library.chapter(id)
  if (!chapter) throw new Error('CHAPTER_NOT_FOUND')
  const jobs = await library.chapterJobs(id, chapter.rev)
  const matching = jobs.filter(job => job.spec?.purpose === 'generate' && job.spec.engine === engine && job.spec.mode === mode)
  const active = matching.find(job => ['queued', 'running', 'paused'].includes(job.state))
  const readyRows = await library.audioKeys(chapter.id)
  const readySet = new Set(readyRows.map(item => item.key))
  const withTakes = async body => {
    if (typeof library.takeCounts !== 'function') return body
    const counts = await library.takeCounts(chapter.id)
    return counts && Object.keys(counts).length ? { ...body, takeCounts: counts } : body
  }
  const mark = parts => parts.map(part => part.primary ? [part.start, part.end, readySet.has(part.key) ? 1 : 0, part.key, 'edge']
    : [part.start, part.end, readySet.has(part.key) ? 1 : 0, part.key])

  const playable = await resolvePlayableForPlan(library, id, mode, jobs, readySet)
  const chapterPlayback = typeof chapter.playback === 'string'
    ? (() => { try { return JSON.parse(chapter.playback) } catch { return null } })()
    : (chapter.playback ?? null)
  const audioClearedAt = resolveAudioClearedAt(chapterPlayback)
  const explicitPinAt = Number.isFinite(chapterPlayback?.pinnedAt) ? chapterPlayback.pinnedAt : 0
  const isExplicitPin = Boolean(chapterPlayback?.pinMode === 'explicit' || explicitPinAt > 0)
  const preferredBaselineId = isExplicitPin
    ? (typeof chapterPlayback?.pinnedJob === 'string' && chapterPlayback.pinnedJob ? chapterPlayback.pinnedJob : chapterPlayback?.job ?? null)
    : (Number.isFinite(chapterPlayback?.modeSwitchedAt) && typeof chapterPlayback?.job === 'string' ? chapterPlayback.job : null)
  let hasCompleteBaseline = null
  let baselineJobId = null
  let baselineJob = null
  if (typeof library.completeBaselineJob === 'function') {
    try {
      const baseInfo = await library.completeBaselineJob(id, mode, preferredBaselineId)
      if (baseInfo && typeof baseInfo.hasCompleteBaseline === 'boolean') {
        hasCompleteBaseline = baseInfo.hasCompleteBaseline
        baselineJobId = baseInfo.hasCompleteBaseline ? (baseInfo.baselineJobId ?? baseInfo.job?.id ?? null) : null
        baselineJob = baseInfo.hasCompleteBaseline ? (baseInfo.job ?? null) : null
      }
    } catch {
      hasCompleteBaseline = null
      baselineJobId = null
      baselineJob = null
    }
  }
  const resolvedRedoSalt = await resolveRedoSalt({
    library,
    chapterId: id,
    mode,
    explicitSalt: redoSalt,
  })

  const modeFreshness = typeof library.chapterModeFreshness === 'function'
    ? await library.chapterModeFreshness(id, mode).catch(() => null)
    : null
  const effectiveModeDirty = modeFreshness != null ? Boolean(modeFreshness.dirty) : Boolean(chapter.voice_dirty)
  const effectiveAcceptedSig = modeFreshness != null ? (modeFreshness.accepted_plan_sig ?? null) : (chapter.accepted_plan_sig ?? null)
  const expectedDirtyRev = Number.isSafeInteger(modeFreshness?.dirty_rev) ? modeFreshness.dirty_rev : 0

  const cacheAndReturn = async (parts, freshnessStatus = 'verified', { canClearDirty = false } = {}) => {
    const buildDiff = voiceDirtyFlag => buildPublicAudioDiff({
      mode,
      plannedParts: parts,
      existingKeys: readySet,
      playableJobId: playable?.id ?? null,
      playableParts: playable?.progress?.parts ?? [],
      playableRev: playable?.rev ?? null,
      hasCompleteBaseline,
      baselineJobId,
      baselineParts: baselineJob?.progress?.parts ?? [],
      baselineRev: baselineJob?.rev ?? null,
      chapterRev: chapter.rev,
      rolesRev: chapter.rolesRev,
      engine,
      provider: chapter.editorial?.provider ?? 'builtin',
      voiceDirty: voiceDirtyFlag,
      acceptedPlanSig: effectiveAcceptedSig,
    })
    let publicDiff = buildDiff(effectiveModeDirty)
    const desiredPartsSig = typeof modeFreshness?.desired_plan_sig === 'string'
      && modeFreshness.desired_plan_sig.trim().startsWith('parts:')
      && !modeFreshness.desired_plan_sig.trim().startsWith('parts:force-refresh:')
      ? modeFreshness.desired_plan_sig.trim()
      : null
    if (effectiveModeDirty && desiredPartsSig && desiredPartsSig !== publicDiff.partsSig) {
      publicDiff = { ...publicDiff, canInstantSwitch: false, matchesPlayable: false, needsRegen: true }
    }
    if (freshnessStatus === 'verified' && !active && typeof hasCompleteBaseline === 'boolean') {
      const cacheKey = {
        chapterId: id, rev: chapter.rev, rolesRev: chapter.rolesRev, settingsRev,
        catalogEpoch: getCatalogEpoch(), engine, mode, playableJobId: playable?.id ?? null,
        baselineJobId, audioClearedAt, redoSalt: resolvedRedoSalt,
      }
      if (
        canClearDirty
        && hasCompleteBaseline === true
        && publicDiff.missingCount === 0
        && publicDiff.keysMatchPlayable === true
        && effectiveModeDirty
        && typeof library.clearModeDirtyIfCurrent === 'function'
      ) {
        const effectiveTargetEngine = mode === 'reading'
          ? (parts.find(part => typeof part?.engine === 'string' && part.engine.trim())?.engine?.trim() || engine)
          : engine
        const clearRes = await library.clearModeDirtyIfCurrent({
          chapter: id,
          mode,
          engine: effectiveTargetEngine,
          partsSig: publicDiff.partsSig,
          expectedRev: chapter.rev,
          expectedRolesRev: chapter.rolesRev,
          expectedDirtyRev,
        }).catch(() => ({ ok: false, stale: true }))
        if (clearRes?.cleared === true) {
          invalidateAudioDiffCache(id)
          publicDiff = buildDiff(false)
          setCachedAudioDiff(cacheKey, { diff: publicDiff, freshnessStatus, at: Date.now() })
        }
      } else {
        setCachedAudioDiff(cacheKey, { diff: publicDiff, freshnessStatus, at: Date.now() })
      }
    }
    const body = {
      status: 'ok',
      rev: chapter.rev,
      rolesRev: chapter.rolesRev,
      parts: mark(parts),
      freshnessStatus,
      hasCompleteBaseline,
      baselineJobId,
      audioClearedAt,
      planEngine: engine,
      planMode: mode,
      diff: publicDiff,
      audioDiff: publicDiff,
    }
    if (parts.some(part => part.synthetic || part.start === part.end)) {
      body.partIds = parts.map(part => Array.isArray(part.sourceIds) ? part.sourceIds : (Number.isSafeInteger(part.id) ? [part.id] : []))
    }
    return withTakes(body)
  }

  // 进行中非暂停任务沿用其正在执行的计划；不写入稳定态 LRU
  if (active && active.state !== 'paused' && active.progress?.parts?.length) {
    return cacheAndReturn(active.progress.parts, 'verified')
  }
  if (active && active.state !== 'paused') {
    return { status: 'pending', freshnessStatus: 'unverified', hasCompleteBaseline, baselineJobId, audioClearedAt, planEngine: engine, planMode: mode }
  }
  const roles = await library.roles(chapter.book)
  const effectiveRoles = mode === 'reading' && chapter.readingVoices != null
    ? projectVoiceRoles({ mode: 'reading', roles, readingVoices: chapter.readingVoices })
    : roles
  const spec = resolveGenerationOptions({ engine, mode, purpose: 'generate', clean: false }, chapter, roles, { registry, settings })
  if (spec.cast) return { status: 'needs-script', freshnessStatus: 'unverified', hasCompleteBaseline, baselineJobId, audioClearedAt, planEngine: engine, planMode: mode }
  const plain = plainSegments(chapter, spec)
  if (!plain) return { status: 'needs-script', freshnessStatus: 'unverified', hasCompleteBaseline, baselineJobId, audioClearedAt, planEngine: engine, planMode: mode }
  const rolesInUse = chapter.editorial?.version === 3 && Array.isArray(chapter.editorial?.lines) && chapter.editorial.lines.length
    ? roles.filter(r => r && (r.id === 'narrator' || chapter.editorial.lines.some(line => line?.roleId === r.id)))
    : roles
  const needsLaivox = mode === 'reading'
    ? ((effectiveRoles.find(r => r?.id === 'narrator')?.voices?.override?.engine || engine) === 'laivox')
    : rolesInUse.some(r => (r?.voices?.override?.engine || engine) === 'laivox') || (rolesInUse.length === 0 && engine === 'laivox')
  let catalog = edgeVoices
  let sessionAccount
  let freshnessStatus = 'verified'
  if (engine === 'laivox') {
    if (needsLaivox) {
      try {
        if (typeof gatewayFor !== 'function') {
          const fallback = matching.find(job => planComplete(job.progress))
          if (fallback) return cacheAndReturn(fallback.progress.parts, 'unverified')
          return { status: 'needs-engine', reason: 'LAIVOX_KEY_REQUIRED', freshnessStatus: 'unverified' }
        }
        const session = await gatewayFor(undefined, signal)
        sessionAccount = session.account
        catalog = await laivoxCatalog(session, signal, { refresh: refreshCatalog })
      } catch (error) {
        const fallback = matching.find(job => planComplete(job.progress))
        if (fallback) return cacheAndReturn(fallback.progress.parts, 'unverified')
        return { status: 'needs-engine', reason: errorCode(error), freshnessStatus: 'unverified' }
      }
    } else {
      catalog = []
    }
  } else if (isCustomEngineId(engine)) {
    const manifest = registry.getManifest(engine, settings)
    if (!manifest?.configured) return { status: 'needs-engine', reason: manifest?.requiresKey ? 'CUSTOM_ENGINE_KEY_REQUIRED' : 'INVALID_INPUT', freshnessStatus: 'unverified' }
    catalog = await registry.resolveCatalog(engine, { settings, roles, signal, refresh: refreshCatalog })
  }
  try {
    const narratorDefault = narratorDefaultFor(engine, sessionAccount, catalog, settings?.laivoxNarratorDefault)
    const manifests = registry.manifestMap(settings)
    const mixed = await resolveMixedCatalogs({
      engine,
      mode,
      roles: effectiveRoles,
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
    const catalogs = mixed.catalogs
    if (mixed.freshnessStatus !== 'verified') freshnessStatus = 'unverified'
    const lexiconRules = (await library.listEffectiveLexicon?.(chapter.book)) ?? []
    const planned = toSynthesisParts(plain.segments, narratorDefault ? { ...spec, laivoxNarratorDefault: narratorDefault } : spec, plain.version, effectiveRoles, catalog, scriptVariant(chapter.text), chapter.voiceRule, {
      speakText: plain.version === 3 ? 'extract-v1' : 'role-prefix-v1',
      roles: effectiveRoles,
      readingVoices: chapter.readingVoices ?? null,
      manifests,
      catalogs,
      lexiconRules,
      trimSilence: Boolean(settings?.audioDsp?.trimSilence),
      redoSalt: resolvedRedoSalt,
    })
    return cacheAndReturn(planned.parts, freshnessStatus, { canClearDirty: freshnessStatus === 'verified' && !active })
  } catch (error) {
    if (error.message === 'VOICE_UNAVAILABLE' || error.message === 'VOICE_CATALOG_EMPTY') return { status: 'voice-unavailable', freshnessStatus: 'unverified' }
    if (error.message === 'CHAPTER_EMPTY') return { status: 'ok', rev: chapter.rev, parts: [], freshnessStatus: 'verified' }
    throw error
  }
}

// Live view of an unfinished job for the production mosaic: which source lines
// cleaning removed, the speaker and emotion of every segment scripted so far,
// recent voice directions and which synthesis parts are ready. Everything comes
// from checkpoints the job already persists; very large chapters only get counts.
const LIVE_LIMIT = 2000

export function liveProjection(job, parts) {
  const progress = job.progress ?? {}
  const extract = progress.script === 'extract-v1' || progress.script === 'segment-id-v4'
  const flat = (progress.cast ?? []).flat().filter(Boolean)
  const items = extract && Array.isArray(progress.extractLines) && progress.extractLines.length ? progress.extractLines : flat
  const big = items.length > LIVE_LIMIT || (parts?.length ?? 0) > LIVE_LIMIT
  const notes = []
  for (let index = items.length - 1; index >= 0 && notes.length < 3; index--) {
    const instruct = items[index].instruct
    if (instruct && !notes.includes(instruct)) notes.push(instruct)
  }
  return {
    stage: progress.stage ?? null,
    version: progress.segmentVersion ?? null,
    planned: {
      clean: Boolean(job.spec?.clean),
      metadata: Boolean(job.spec?.cast && job.spec?.editorialProvider === 'laivox-cloud'),
      cast: Boolean(job.spec?.cast),
      synth: job.spec?.purpose !== 'cast' && job.spec?.purpose !== 'clean',
    },
    ...(job.spec?.editorialProvider ? { editorialProvider: job.spec.editorialProvider } : {}),
    ...(Number.isFinite(progress.stageStartedAt) ? { stageStartedAt: progress.stageStartedAt } : {}),
    ...(progress.cloudMetaDone ? { cloudMetaDone: true } : {}),
    ...(Number.isInteger(progress.cloudFilledGaps) && progress.cloudFilledGaps > 0 ? { cloudFilledGaps: progress.cloudFilledGaps } : {}),
    ...(Number.isInteger(progress.localFilledGaps) && progress.localFilledGaps > 0 ? { localFilledGaps: progress.localFilledGaps } : {}),
    ...(typeof progress.cloudPhase === 'string' && progress.cloudPhase ? { cloudPhase: progress.cloudPhase } : {}),
    ...(Number.isInteger(progress.scriptedLines) && progress.scriptedLines > 0 ? { scriptedLines: progress.scriptedLines } : {}),
    ...(progress.cleanDiffGuardTriggered ? { cleanDiffGuardTriggered: true } : {}),
    removed: Array.isArray(progress.clean) ? progress.clean.flat() : null,
    clean: Number.isInteger(progress.cleanTotal) ? { done: progress.clean?.length ?? 0, total: progress.cleanTotal } : null,
    cast: Number.isInteger(progress.castTotal) ? {
      done: Number.isInteger(progress.castDone) ? progress.castDone : (progress.cast?.length ?? 0),
      total: progress.castTotal,
      items: big ? null : extract
        ? items.map(item => [item.start, item.end, item.roleId, item.emotion])
        : items.map(item => [item.id, item.roleId, item.emotion]),
    } : null,
    notes: notes.reverse(),
    parts: parts?.length && !big ? parts.map(part => [part.start, part.end, part.ready ? 1 : 0]) : null,
  }
}

export async function chapterProjection(library, id, requestedJob, detail = true, { engine = null, mode = null } = {}) {
  const chapter = detail ? await library.chapterDetail(id) : await library.chapterHeader(id)
  if (!chapter) throw new Error('CHAPTER_NOT_FOUND')
  if (!detail && chapter.playback) chapter.playback = JSON.parse(chapter.playback)
  const audioClearedAt = resolveAudioClearedAt(chapter.playback)
  const rawJobs = !detail && typeof library.chapterProgressJobs === 'function'
    ? await library.chapterProgressJobs(id, chapter.rev)
    : await library.chapterJobs(id, chapter.rev)
  const jobs = rawJobs.filter(job => isJobAfterAudioClear(job, audioClearedAt))
  const readyRows = await library.audioKeys(id)
  const ready = new Set(readyRows.map(item => item.key))
  const keyMap = new Map(readyRows.map(item => [item.key, item]))
  const current = jobs.find(job => job.spec.purpose === 'generate' && job.state !== 'cancelled')
  const completeHere = jobs.some(job => isComplete(job, ready))
  const rawLatestComplete = KEEP_PREVIOUS_AUDIO && !completeHere ? await library.latestCompleteAudioJob(id) : null
  const latestComplete = rawLatestComplete && isJobAfterAudioClear(rawLatestComplete, audioClearedAt) ? rawLatestComplete : null
  const previous = requestedJob && await library.job(requestedJob)
  const requested = previous?.chapter === id && previous.spec?.purpose === 'generate' && isJobAfterAudioClear(previous, audioClearedAt) ? previous : null
  const explicitPinAt = Number.isFinite(chapter.playback?.pinnedAt) ? chapter.playback.pinnedAt : 0
  const isExplicitPin = Boolean(chapter.playback?.pinMode === 'explicit' || explicitPinAt > 0)
  const pinnedJobId = isExplicitPin
    ? (typeof chapter.playback?.pinnedJob === 'string' && chapter.playback.pinnedJob ? chapter.playback.pinnedJob : chapter.playback?.job)
    : chapter.playback?.job
  let pinned = (!current || isExplicitPin) && pinnedJobId ? await library.job(pinnedJobId) : undefined
  if (pinned?.chapter !== id || !isJobAfterAudioClear(pinned, audioClearedAt) || !(await mediaProjection(library, pinned, false, keyMap)).some(part => part.ready)) pinned = undefined
  const cachedModes = typeof library.cachedModeJobs === 'function' ? await library.cachedModeJobs(id) : { reading: null, multi: null }
  const completeJob = jobs.find(job => isComplete(job, ready)) ?? (isComplete(latestComplete, ready) ? latestComplete : null)
  let switchedJob = null
  if (!requested && Number.isFinite(chapter.playback?.modeSwitchedAt)) {
    const switchedId = chapter.playback?.job
    if (switchedId && (cachedModes.reading?.jobId === switchedId || cachedModes.multi?.jobId === switchedId)) {
      const candidate = jobs.find(job => job.id === switchedId) ?? await library.job(switchedId)
      const newerCompleteAt = completeJob ? Math.max(completeJob.completed_at ?? 0, completeJob.created ?? 0) : 0
      if (candidate?.chapter === id && isJobAfterAudioClear(candidate, audioClearedAt) && (!completeJob || completeJob.id === candidate.id || chapter.playback.modeSwitchedAt >= newerCompleteAt)) {
        switchedJob = candidate
      }
    }
  }
  const completeOrder = job => job ? (job.completed_at ?? job.created ?? 0) : 0
  const pinWinsLatest = Boolean(pinned && isExplicitPin)
  if (!current && pinned && !requested && !switchedJob && !pinWinsLatest && isComplete(latestComplete, ready) && pinned.id !== latestComplete.id && completeOrder(latestComplete) > completeOrder(pinned)) {
    pinned = undefined
  }
  let playable = choosePlayable({ requested: requested ?? switchedJob ?? (pinWinsLatest ? pinned : null), jobs, latestComplete, pinned, ready, keepPrevious: KEEP_PREVIOUS_AUDIO })
  if (!playable) playable = isComplete(latestComplete, ready) ? latestComplete : await library.historicalAudioJob(id)
  if (!playable || !isJobAfterAudioClear(playable, audioClearedAt)) playable = null
  const completeList = typeof library.listCompleteAudioJobs === 'function'
    ? await library.listCompleteAudioJobs(id, 5).catch(() => [])
    : []
  const otherComplete = completeList.find(job => job?.id && job.id !== playable?.id && isJobAfterAudioClear(job, audioClearedAt)) ?? null
  const alternateComplete = detail && otherComplete
    ? {
        id: otherComplete.id,
        mode: otherComplete.spec?.mode ?? null,
        engine: otherComplete.spec?.engine ?? null,
        rev: otherComplete.rev,
        completedAt: otherComplete.completed_at ?? otherComplete.created ?? null,
        roleNames: otherComplete.progress?.roleNames ?? null,
        redoSalt: otherComplete.spec?.redoSalt ?? null,
      }
    : null
  const alternateRev = !detail
    ? (otherComplete ? `${otherComplete.id}:${otherComplete.completed_at ?? otherComplete.created ?? 0}` : null)
    : undefined
  const previousComplete = playable && completeJob && playable.id !== completeJob.id && !isComplete(playable, ready) ? { id: completeJob.id } : null
  const newerComplete = pinWinsLatest && completeJob && pinned && completeJob.id !== pinned.id && isComplete(completeJob, ready)
    ? { id: completeJob.id, mode: completeJob.spec?.mode ?? null, engine: completeJob.spec?.engine ?? null }
    : null
  const media = playable ? await mediaProjection(library, playable, detail, keyMap) : []
  const working = await library.chapterOperation(id, chapter.rev)
  if (!detail && working?.progress?.parts) {
    working.progress = {
      ...working.progress,
      parts: working.progress.parts.map(({ text, source, ...part }) => part),
    }
  }
  const operation = working && jobSummary(working)
  let workingParts
  if (operation?.total) {
    workingParts = working.id === playable?.id ? media : await mediaProjection(library, working, false, keyMap)
    if (working.spec?.retake === true) {
      const retakeDone = Array.isArray(working.progress?.retaken) ? working.progress.retaken.length : 0
      const ranges = allowedRanges(working.spec, working.progress)
      const partIds = allowedPartIds(working.spec, working.progress)
      const coveredCount = Number.isInteger(working.progress?.retakeTotal)
        ? working.progress.retakeTotal
        : working.progress?.parts?.filter(part => {
          const ownIds = Array.isArray(part.sourceIds) ? part.sourceIds : (Number.isSafeInteger(part.id) ? [part.id] : [])
          const inRange = ranges.some(range => part.start < range.end && part.end > range.start)
          const inIds = partIds.length > 0 && ownIds.some(pid => partIds.includes(pid))
          return inRange || inIds
        }).length ?? operation.partIds?.length ?? operation.total
      const retakeTotal = Math.max(0, coveredCount)
      operation.synthesis = { done: Math.min(retakeDone, retakeTotal), total: retakeTotal, retake: true }
    } else {
      const done = workingParts.filter(part => part.ready).length
      const reused = Number.isInteger(working.progress?.reusedCount) ? working.progress.reusedCount : 0
      const newTotal = Number.isInteger(working.progress?.newTotal) ? working.progress.newTotal : Math.max(0, operation.total - reused)
      const newDone = Number.isInteger(working.progress?.reusedCount) ? Math.max(0, Math.min(newTotal, done - reused)) : done
      operation.synthesis = { done, total: operation.total, reused, newDone, newTotal }
    }
  } else if (operation && working?.spec?.retake === true && Number.isInteger(working.progress?.retakeTotal)) {
    const retakeDone = Array.isArray(working.progress?.retaken) ? working.progress.retaken.length : 0
    const retakeTotal = Math.max(0, working.progress.retakeTotal)
    operation.synthesis = { done: Math.min(retakeDone, retakeTotal), total: retakeTotal, retake: true }
  }
  if (operation && ['queued', 'running', 'paused'].includes(operation.state)) operation.live = liveProjection(working, workingParts)
  const editorialResultJob = (detail ? chapter.editorial?.resultJob : chapter.editorialResultJob) ?? null
  const canPreview = working?.progress.cleanPreviewReady && !operation.error &&
    ['queued', 'running', 'paused'].includes(operation.state) && editorialResultJob !== operation.id
  const cleanPreviewJob = canPreview ? operation.id : null
  const readingCacheHit = Boolean(playable && playable.spec?.mode === 'reading' && cachedModes?.reading?.jobId === playable.id)
  const chapterAnyModeDirty = Boolean(chapter.voice_dirty ?? chapter.voiceDirty)
  // O(1) 只读 LRU 读取，严禁在 chapterProjection 中联网/分词/写盘。
  const settingsState = await library.settings?.().catch(() => null)
  const settingsRev = settingsState?.revision ?? 0
  const reqEngine = typeof engine === 'string' && engine && defaultRegistry.isKnownEngine(engine, settingsState?.values ?? null) ? engine : null
  const reqMode = ['reading', 'multi'].includes(mode) ? mode : null
  const planEngine = reqEngine ?? playable?.spec?.engine ?? settingsState?.values?.engine ?? 'edge'
  const planMode = reqMode ?? playable?.spec?.mode ?? settingsState?.values?.mode ?? 'multi'
  const modeFreshness = typeof library.chapterModeFreshness === 'function'
    ? await library.chapterModeFreshness(id, planMode).catch(() => null)
    : null
  const voiceDirty = modeFreshness != null ? Boolean(modeFreshness.dirty) : chapterAnyModeDirty
  const acceptedPlanSig = modeFreshness != null
    ? (modeFreshness.accepted_plan_sig ?? null)
    : (chapter.accepted_plan_sig ?? chapter.acceptedPlanSig ?? null)
  const acceptedJobId = modeFreshness != null
    ? (modeFreshness.accepted_job_id ?? null)
    : (chapter.accepted_job_id ?? chapter.acceptedJobId ?? null)
  const preferredBaselineId = requested?.id ?? switchedJob?.id ?? (pinWinsLatest ? pinned?.id : null)
  let hasCompleteBaseline = null
  let baselineJobId = null
  let baselineJob = null
  if (typeof library.completeBaselineJob === 'function') {
    try {
      const baseInfo = await library.completeBaselineJob(id, planMode, preferredBaselineId)
      if (baseInfo && typeof baseInfo.hasCompleteBaseline === 'boolean') {
        hasCompleteBaseline = baseInfo.hasCompleteBaseline
        baselineJobId = baseInfo.hasCompleteBaseline ? (baseInfo.baselineJobId ?? baseInfo.job?.id ?? null) : null
        baselineJob = baseInfo.hasCompleteBaseline ? (baseInfo.job ?? null) : null
      }
    } catch {
      hasCompleteBaseline = null
      baselineJobId = null
      baselineJob = null
    }
  }
  const hasActivePlanJob = Boolean(
    working
    && ['queued', 'running', 'paused'].includes(working.state)
    && working.spec?.purpose === 'generate'
    && working.spec?.mode === planMode,
  )
  const rawCachedEntry = (!hasActivePlanJob && typeof hasCompleteBaseline === 'boolean')
    ? getCachedAudioDiff({
        chapterId: id, rev: chapter.rev, rolesRev: chapter.rolesRev, settingsRev,
        catalogEpoch: getCatalogEpoch(), engine: planEngine, mode: planMode, playableJobId: playable?.id ?? null,
        baselineJobId, audioClearedAt,
        redoSalt: await resolveRedoSalt({ library, chapterId: id, mode: planMode, cachedModes }),
      })
    : null
  const cachedEntry = rawCachedEntry
    && rawCachedEntry.diff?.hasCompleteBaseline === hasCompleteBaseline
    && (rawCachedEntry.diff?.baselineJobId ?? null) === baselineJobId
    ? rawCachedEntry
    : null
  const audioDiff = cachedEntry?.diff ?? null
  const baselineConfirmed = hasCompleteBaseline === true
  const baselineReadingCacheHit = Boolean(baselineJob && baselineJob.spec?.mode === 'reading' && cachedModes?.reading?.jobId === baselineJob.id)
  const accepted = baselineConfirmed && Boolean(
    audioDiff
      ? audioDiff.accepted
      : Boolean(acceptedPlanSig && ((baselineJob && baselineJob.rev !== chapter.rev && !baselineReadingCacheHit) || voiceDirty)),
  )
  const playbackStale = baselineConfirmed && Boolean(
    audioDiff
      ? (!audioDiff.matchesPlayable && (audioDiff.missingCount > 0 || audioDiff.canInstantSwitch))
      : ((baselineJob && baselineJob.rev !== chapter.rev && !baselineReadingCacheHit) || voiceDirty),
  )
  const candSlot = typeof library.getScriptVersionSlot === 'function'
    ? await library.getScriptVersionSlot({ chapter: id, slot: 'candidate', includeBody: detail }).catch(() => null)
    : null
  const prevSlot = typeof library.getScriptVersionSlot === 'function'
    ? await library.getScriptVersionSlot({ chapter: id, slot: 'previous', includeBody: false }).catch(() => null)
    : null
  const candJob = candSlot?.jobId ? await library.job?.(candSlot.jobId).catch(() => null) : null
  const candEngine = typeof candJob?.spec?.engine === 'string' && candJob.spec.engine.trim()
    ? candJob.spec.engine.trim()
    : null
  const editorialCandidateSummary = candSlot ? {
    versionId: candSlot.versionId,
    jobId: candSlot.jobId,
    engine: candEngine,
    provider: candSlot.provider,
    baseRev: candSlot.baseRev,
    baseRolesRev: candSlot.baseRolesRev,
    stats: candSlot.stats ?? {},
    created: candSlot.created,
  } : null
  const hasPreviousEditorial = Boolean(prevSlot)
  const previousEditorialMeta = prevSlot ? {
    versionId: prevSlot.versionId,
    jobId: prevSlot.jobId,
    provider: prevSlot.provider,
    lineCount: prevSlot.lineCount ?? 0,
    hasCompleteAudio: Boolean(prevSlot.hasCompleteAudio),
    created: prevSlot.created,
  } : null
  const state = {
    ...chapter, job: current && jobSummary(current), playbackJob: playable && jobSummary(playable), media,
    operation, editorialResultJob, cleanPreviewJob, playbackStale, cachedModes,
    hasCompleteBaseline, baselineJobId, audioClearedAt, planEngine, planMode,
    voiceDirty, chapterAnyModeDirty, audioDiff, acceptedPlanSig, acceptedJobId, accepted,
    editorialCandidateSummary,
    hasPreviousEditorial,
    previousEditorialMeta,
    // Always present, including null. A poll that omits it would leave the
    // previous "back to the old version" button up after the new one is done.
    previousComplete,
    newerComplete,
    ...(detail ? { alternateComplete } : { alternateRev }),
    ...(detail ? { staleReason: playbackStale ? staleReason(chapter.text, baselineJob ?? playable) : null } : {}),
  }
  if (!detail) return state
  if (operation && Array.isArray(working.progress?.attempts)) operation.attempts = working.progress.attempts
  const cleanPreview = canPreview ? { job: cleanPreviewJob, removed: [...new Set(working.progress.clean.flat())] } : null
  const script = chapter.editorial?.version === 3 && Array.isArray(chapter.editorial.lines)
    ? partsFromLines(chapter.editorial.lines, chapter.text)
    : segmentChapter(chapter.text, chapter.editorial?.removed, segmentVersion(chapter.editorial))
  const editorialCandidate = candSlot ? {
    ...editorialCandidateSummary,
    editorial: candSlot.editorial ?? null,
    roleOps: Array.isArray(candSlot.roleOps) ? candSlot.roleOps : [],
    diffs: diffScriptLines(chapter.editorial?.lines ?? [], candSlot.editorial?.lines ?? []),
  } : null
  // The voice every role gets is computed on the role board from the same domain
  // function, for both engines (src/client/studio/voiceLabels.mjs).
  const frozenRoleNames = playable?.progress?.roleNames && typeof playable.progress.roleNames === 'object'
    ? playable.progress.roleNames
    : null
  const playbackRoles = playable
    ? [...new Set((playable.progress?.parts ?? []).map(p => p?.roleId).filter(Boolean))].map(roleId => {
        const liveRole = chapter.roles?.find(r => r.id === roleId)
        const frozenName = frozenRoleNames?.[roleId]
        if (frozenName) return { id: roleId, name: frozenName, frozen: true }
        if (liveRole) return { id: roleId, name: liveRole.name, frozen: false }
        return { id: roleId, name: roleId === 'narrator' ? '旁白' : null, missing: roleId !== 'narrator', frozen: false }
      })
    : []
  // 仅在详情响应中做零网络纯内存核对态派生，避免轻量轮询与列表 N+1
  let castReviewState = 'none'
  if (detail) {
    const targetMode = mode === 'reading' ? 'reading' : (mode === 'multi' ? 'multi' : (playable?.spec?.mode === 'reading' ? 'reading' : 'multi'))
    const ed = chapter.editorial
    const hasScript = Boolean(ed?.version === 3 && Array.isArray(ed.lines) && ed.lines.length > 0) || Boolean(ed?.cast)
    if (targetMode === 'multi' && hasScript) {
      const targetEngine = (typeof engine === 'string' && engine.trim())
        ? engine.trim()
        : (typeof chapter.bookDefaultEngine === 'string' && chapter.bookDefaultEngine.trim()
            ? chapter.bookDefaultEngine.trim()
            : 'edge')
      const usedRoleIds = new Set()
      if (ed?.version === 3 && Array.isArray(ed.lines)) {
        for (const line of ed.lines) {
          if (line && typeof line.roleId === 'string' && line.roleId) usedRoleIds.add(line.roleId)
        }
      } else if (ed?.annotations && typeof ed.annotations === 'object') {
        for (const ann of Object.values(ed.annotations)) {
          if (ann && typeof ann.roleId === 'string' && ann.roleId) usedRoleIds.add(ann.roleId)
        }
      }
      const roleMap = new Map((chapter.roles ?? []).map(r => [r.id, r]))
      const resolvedRoles = [...usedRoleIds].map(roleId => {
        const r = roleMap.get(roleId)
        const v = r?.voices ?? {}
        const overrideVoice = typeof v.override?.voiceId === 'string' ? v.override.voiceId.trim() : ''
        const legacyVoice = typeof v[targetEngine] === 'string' ? v[targetEngine].trim() : ''
        const autoEntry = v.autoBindings?.[targetEngine]
        const autoVoice = autoEntry && typeof autoEntry.voiceId === 'string' ? autoEntry.voiceId.trim() : ''
        const voiceId = overrideVoice || legacyVoice || autoVoice || ''
        const confirmed = Boolean(overrideVoice || legacyVoice || (autoEntry?.confirmed === true && autoVoice))
        return { roleId, voiceId, confirmed, usable: true }
      })
      castReviewState = deriveCastReviewState({
        chapter,
        roles: chapter.roles ?? [],
        resolvedRoles,
        mode: 'multi',
        hasGaps: Boolean(ed?.gaps?.length),
      })
    }
  }
  return { ...state, castReviewState, cleanPreview, script, playbackRoles, editorialCandidate }
}

export function registerAPI(ctx, { library, jobs, imports, chat, gatewayFor, keyStatus, setKey, clearKey, forgetKeyCache = null, migrationWarning, voicePreview, mp3, snippets, speech, quickStudio, deliverables, updateChecker, announcements, registry = defaultRegistry, customResolver = null, modelGate = undefined, root = null }) {
  const tmpDir = root ? join(root, 'tmp') : join(tmpdir(), 'laivox-archive-tmp')
  const scanBookStaleIntersection = async ({ bookId, affectedChapterIds, excludeChapterId = null, mode, engine }) => {
    const affectedList = Array.isArray(affectedChapterIds)
      ? affectedChapterIds.filter(cid => typeof cid === 'string' && cid && cid !== excludeChapterId)
      : []
    const affectedSet = new Set(affectedList)
    if (!bookId) {
      return {
        otherChapterIds: [],
        otherChaptersCount: 0,
        batchChapterIds: [],
        batchTruncated: false,
        batchRemaining: 0,
        scanTruncated: false,
        scopeUnknown: true,
      }
    }
    if (!affectedSet.size) {
      return {
        otherChapterIds: [],
        otherChaptersCount: 0,
        batchChapterIds: [],
        batchTruncated: false,
        batchRemaining: 0,
        scanTruncated: false,
        scopeUnknown: false,
      }
    }
    try {
      const otherChapterIds = []
      const seen = new Set()
      let scanned = 0
      let scanTruncated = false
      for (let offset = 0; ; offset += 80) {
        const page = await library.chapters(bookId, offset, '', { mode, engine })
        for (const ch of page) {
          if (!ch?.id || seen.has(ch.id)) continue
          if (ch.id === excludeChapterId) continue
          if (!affectedSet.has(ch.id)) continue
          if (ch.hasCompleteBaseline === true && ch.audioStatus === 'stale') {
            seen.add(ch.id)
            otherChapterIds.push(ch.id)
          }
        }
        scanned += page.length
        if (page.length < 80) break
        if (scanned >= 20_000) {
          const probe = await library.chapters(bookId, offset + 80, '', { mode, engine })
          if (probe.length > 0) scanTruncated = true
          break
        }
      }
      const otherChaptersCount = otherChapterIds.length
      return {
        otherChapterIds,
        otherChaptersCount,
        batchChapterIds: otherChapterIds.slice(0, 500),
        batchTruncated: otherChaptersCount > 500,
        batchRemaining: Math.max(0, otherChaptersCount - 500),
        scanTruncated,
        scopeUnknown: scanTruncated,
      }
    } catch {
      return {
        otherChapterIds: [],
        otherChaptersCount: 0,
        batchChapterIds: [],
        batchTruncated: false,
        batchRemaining: 0,
        scanTruncated: false,
        scopeUnknown: true,
      }
    }
  }
  const buildRoleImpact = async (saved, signal, { skipInvalidate = false } = {}) => {
    if (!skipInvalidate) invalidateAudioDiffCache()
    const affected = Array.isArray(saved.affectedChapterIds)
      ? [...new Set(saved.affectedChapterIds.filter(cid => typeof cid === 'string' && cid))]
      : []
    const settings = (await library.settings?.())?.values ?? {}
    const chHeader = saved.id ? await library.chapterHeader?.(saved.id).catch(() => null) : null
    const bookId = saved.book ?? chHeader?.book ?? null
    const explicitMode = saved.mode === 'reading' || saved.mode === 'multi' ? saved.mode : null
    const mode = saved.targetKind === 'reading'
      ? 'reading'
      : (explicitMode ?? (settings.mode === 'reading' ? 'reading' : 'multi'))
    const baselineInfo = saved.id && typeof library.completeBaselineJob === 'function'
      ? await library.completeBaselineJob(saved.id, mode).catch(() => null)
      : null
    const baselineJob = baselineInfo?.hasCompleteBaseline === true ? (baselineInfo.job ?? null) : null
    const explicitEngine = typeof saved.engine === 'string' && saved.engine.trim() ? saved.engine.trim() : null
    const engine = resolveBookEngine({
      explicitEngine: explicitEngine ?? baselineJob?.spec?.engine,
      bookDefaultEngine: chHeader?.bookDefaultEngine ?? null,
      globalDefaultEngine: settings.engine,
    }).engine
    let currentChapterHasBaseline = saved.id ? null : false
    let baselineJobId = null
    let currentChapterLines = null
    let currentChapterReused = null
    let canInstantSwitch = false
    let planSig = null
    let impactSig = null
    let missingKeys = []
    let currentChapterChars = null
    let planProvider = null
    let currentPlanUnknown = false
    if (saved.id) {
      try {
        const plan = await chapterAudioPlan(library, saved.id, engine, mode, gatewayFor, signal, { registry })
        if (typeof plan?.hasCompleteBaseline === 'boolean') {
          currentChapterHasBaseline = plan.hasCompleteBaseline
          baselineJobId = plan.hasCompleteBaseline ? (plan.baselineJobId ?? null) : null
        } else if (typeof plan?.audioDiff?.hasCompleteBaseline === 'boolean') {
          currentChapterHasBaseline = plan.audioDiff.hasCompleteBaseline
          baselineJobId = plan.audioDiff.hasCompleteBaseline ? (plan.audioDiff.baselineJobId ?? null) : null
        } else {
          currentChapterHasBaseline = null
          baselineJobId = null
          currentPlanUnknown = true
        }
        if (plan?.audioDiff) {
          currentChapterReused = plan.audioDiff.reusedCount ?? 0
          currentChapterChars = plan.audioDiff.missingChars ?? null
          planSig = plan.audioDiff.planSig ?? null
          impactSig = plan.audioDiff.impactSig ?? null
          missingKeys = Array.isArray(plan.audioDiff.missingKeys) ? plan.audioDiff.missingKeys : []
          if (currentChapterHasBaseline === true) {
            currentChapterLines = plan.freshnessStatus === 'unverified' ? null : (plan.audioDiff.missingCount ?? 0)
            canInstantSwitch = Boolean(plan.audioDiff.canInstantSwitch)
          } else {
            currentChapterLines = null
            canInstantSwitch = false
          }
        } else if (currentChapterHasBaseline === true) {
          currentChapterLines = null
          canInstantSwitch = false
        }
        const ch = await library.chapterHeader?.(saved.id).catch(() => null)
        planProvider = ch?.editorial?.provider ?? null
      } catch {
        currentChapterHasBaseline = null
        baselineJobId = null
        currentChapterLines = null
        canInstantSwitch = false
        currentPlanUnknown = true
      }
    }
    const intersection = await scanBookStaleIntersection({
      bookId,
      affectedChapterIds: affected,
      excludeChapterId: saved.id ?? null,
      mode,
      engine,
    })
    return {
      bookId,
      chapterId: saved.id ?? null,
      currentChapterHasBaseline,
      baselineJobId,
      currentChapterLines,
      currentChapterReused,
      currentChapterChars,
      missingKeys,
      affectedChapterIds: affected,
      otherChapterIds: intersection.otherChapterIds,
      otherChaptersCount: intersection.otherChaptersCount,
      batchChapterIds: intersection.batchChapterIds,
      batchTruncated: intersection.batchTruncated,
      batchRemaining: intersection.batchRemaining,
      scanTruncated: intersection.scanTruncated,
      scopeUnknown: Boolean(intersection.scopeUnknown || currentPlanUnknown),
      changedRoleNames: saved.changedRoleNames ?? [],
      canInstantSwitch,
      planSig,
      impactSig,
      planEngine: engine,
      planMode: mode,
      planProvider,
    }
  }
  const production = createProductionService(library, gatewayFor, {
    registry,
    computeImpact: buildRoleImpact,
  })
  const quick = quickStudio ?? createQuickStudioService({ library, gatewayFor, registry })
  const batchPipeline = createBatchPipeline({ library, jobs, production, registry })
  // 跨重启持久比对参考音 revision，检测到变更时清空 Diff LRU
  const unsubRevision = onVoiceRevisionChange(async ({ account, revisions, changedVoiceIds }) => {
    if (changedVoiceIds?.length) invalidateAudioDiffCache()
    if (typeof library.syncLaivoxVoiceRevisions === 'function') {
      const synced = await library.syncLaivoxVoiceRevisions({ account: account || 'default', revisions })
      if (synced?.changedVoiceIds?.length) invalidateAudioDiffCache()
    }
  })
  ctx?.on?.('dispose', () => { unsubRevision?.() })
  const customCreds = customResolver?.credentials ?? createCustomCredentials(ctx?.credentials)
  const credentialEpoch = randomUUID()
  const verifiedProbeCache = new Map()

  async function reapCredentialSlots({ writerDead = false } = {}) {
    if (typeof library?.listCredentialSlots !== 'function') return
    let slots
    try { slots = await library.listCredentialSlots() }
    catch { return }
    let referenced = new Set()
    try {
      const latest = await library.settings()
      referenced = new Set((latest.values.customEngines ?? []).map(item => item?.keySlot).filter(Boolean))
    } catch {
      return
    }
    for (const slot of slots ?? []) {
      if (!slot?.slotId) continue
      if (referenced.has(slot.slotId)) {
        if (slot.state === 'candidate') {
          await library.activateCredentialSlot?.({ slotId: slot.slotId, profileId: slot.profileId }).catch(() => {})
        }
        continue
      }
      let leases = []
      try { leases = await library.listCredentialLeases?.({ slotId: slot.slotId }) ?? [] }
      catch { continue }
      if (!writerDead && leases.length) continue
      if (writerDead && leases.some(item => item.ownerEpoch === credentialEpoch && item.expiresAt > Date.now())) continue
      await library.markCredentialSlotDeleting?.({ slotId: slot.slotId }).catch(() => {})
      const cleared = await customCreds.deleteKey(slot.profileId, slot.slotId).catch(() => ({ cleared: false, unsupported: true }))
      if (cleared?.cleared) await library.deleteCredentialSlot?.({ slotId: slot.slotId }).catch(() => {})
      else await library.scheduleCredentialSlotRetry?.({ slotId: slot.slotId }).catch(() => {})
    }
  }

  const credentialReady = (async () => {
    customResolver?.bindLibrary?.(library, credentialEpoch, () => credentialReady)
    customCreds.bindLibrary?.(library, credentialEpoch, () => credentialReady)
    try { await library.dropForeignCredentialLeases?.({ ownerEpoch: credentialEpoch }) }
    catch { return }
    await reapCredentialSlots({ writerDead: true })
  })()
  customResolver?.bindLibrary?.(library, credentialEpoch, () => credentialReady)
  customCreds.bindLibrary?.(library, credentialEpoch, () => credentialReady)
  const VERIFIED_PROBE_TTL_MS = 15 * 60_000
  const VERIFIED_PROBE_MAX = 64

  function isStrictLoopbackLocalHttp(provider, baseUrl) {
    if (provider !== 'local-http' || typeof baseUrl !== 'string' || !baseUrl.trim()) return false
    try {
      const parsed = new URL(baseUrl.trim())
      return isStrictLoopbackHostDomain(parsed.hostname, baseUrl.trim())
    } catch {
      return false
    }
  }

  async function authorizeProbe(body, { action, engine, identity, voiceId, text, locale, provider, baseUrl }, signal) {
    if (isStrictLoopbackLocalHttp(provider, baseUrl)) return
    const costPlan = buildCostPlan({
      operationId: body?.operationId || body?.costConfirmation?.snapshot?.operationId || randomUUID(),
      libraryId: await library.libraryId?.() ?? 'local',
      purpose: 'probe',
      scope: { action, engine, voiceId, textFingerprint: costFingerprint(text ?? null), locale: locale ?? null },
      engines: [{ engine, cost: 'byok', identity }],
      chars: [...String(text ?? '')].length,
    })
    if (!body?.costConfirmation) throw confirmationRequiredError(costPlan)
    const approved = verifyCostConfirmation(body.costConfirmation, { costPlan, purpose: 'probe' })
    signal?.throwIfAborted()
    await claimCostIntent(library, approved, 'probe')
  }

  function rememberVerifiedProbe(fp) {
    if (!fp) return
    verifiedProbeCache.delete(fp)
    verifiedProbeCache.set(fp, Date.now() + VERIFIED_PROBE_TTL_MS)
    while (verifiedProbeCache.size > VERIFIED_PROBE_MAX) {
      const oldest = verifiedProbeCache.keys().next().value
      if (oldest === undefined) break
      verifiedProbeCache.delete(oldest)
    }
  }

  function hasValidVerifiedProbe(fp) {
    if (!fp) return false
    const exp = verifiedProbeCache.get(fp)
    if (!exp) return false
    if (exp <= Date.now()) {
      verifiedProbeCache.delete(fp)
      return false
    }
    return true
  }
  const safeAnnouncements = announcements ?? {
    load: async () => ({ enabled: false, version: '', fetchedAt: null, skewMs: 0, items: [], dismissed: {} }),
    dismiss: async () => ({ ok: false, dismissed: {} }),
  }
  function parseSaveAllowCancelPaused(value) {
    if (value === undefined || value === null || value === false) return false
    if (value === true || value === 'clean' || value === 'safe-synth') return value
    throw new Error('INVALID_INPUT')
  }
  const TERMS_GET = new Set([
    'settings', 'key', 'plugin/update-info', 'engines', 'models', 'announcements', 'deliverable/describe',
    'library/books', 'library/chapters', 'library/chapter-ids', 'chapter', 'chapter/progress',
    'chapter/resume', 'chapter/audio-plan', 'chapter/takes', 'chapter/marks',
    'jobs', 'jobs/page', 'jobs/item', 'batch/status', 'quick/list', 'session', 'proposal/state',
    'operations/result', 'quick/status', 'quick/pending', 'notes/list', 'snippets', 'snippets/expiring', 'storage/stale-audio',
    'import/state', 'import/preview', 'import/chapter-preview',
    'media/clip', 'media/take', 'media/quick', 'media/segment', 'media/marks', 'media/chapter',
    'media/chapter/plan', 'media/stems/plan', 'media/export-plan', 'media/book/progress', 'media/book',
    'media/stems', 'archive/export', 'archive/export-cast', 'archive/export-laivox/plan',
    'archive/export-laivox', 'notes/export',
  ])
  const TERMS_POST = new Set([
    'playback/save', 'media/book/cancel', 'batch/cancel', 'speech/cancel',
    'notes/delete', 'lexicon/delete', 'presets/delete', 'storage/stale-audio/clear',
    'custom-engines/delete', 'key/clear', 'quick/delete', 'chapter/takes/delete',
  ])
  async function enforceTerms(path, method, params, data) {
    if (typeof library?.settings !== 'function') return
    const settings = await library.settings()
    try { assertTermsAccepted(settings) }
    catch (error) {
      if (method === 'GET' && TERMS_GET.has(path)) {
        if (path === 'plugin/update-info' && (params.get('check') === '1' || params.get('force') === '1')) throw error
        return
      }
      if (method === 'POST' && TERMS_POST.has(path)) return
      if (method === 'POST' && path === 'settings/save') {
        const changes = data?.changes
        const keys = changes && typeof changes === 'object' ? Object.keys(changes) : []
        if (keys.length === 1 && keys[0] === 'termsAcceptedVersion' && changes.termsAcceptedVersion === CURRENT_TERMS_VERSION) return
      }
      if (method === 'POST' && path === 'laivox/terms-consent') {
        try { assertTermsAccepted(settings) } catch { throw error }
      }
      if (method === 'POST' && path === 'jobs/action' && ['pause', 'cancel', 'cancel-waiting-ai', 'clear-audio'].includes(data?.action)) return
      if (method === 'POST' && path === 'jobs/action' && data?.action === 'bulk' && ['pause', 'cancel'].includes(data?.mode)) return
      if (method === 'POST' && path === 'proposal/action' && data?.action === 'dismiss') return
      if (method === 'POST' && path === 'import/action' && data?.action === 'discard') return
      if (method === 'POST' && path === 'library/action' && data?.action === 'delete') return
      if (method === 'POST' && path === 'snippets/action' && ['delete', 'delete-all'].includes(data?.action)) return
      throw error
    }
  }
  function route(path, method, action, raw = false) {
    ctx.connection.fetch.register({
      path: '/api/' + PLUGIN_ID + '/' + path, methods: [method], requestBody: method === 'POST' ? 'streaming' : 'buffered',
      async fetch(request) {
        try {
          const params = new URL(request.url).searchParams
          const data = method === 'POST' && !raw ? await requestJSON(request) : undefined
          await enforceTerms(path, method, params, data)
          const value = await action(request, params, data)
          const response = value instanceof Response ? value : Response.json(value ?? null)
          if (!response.headers.has('Cache-Control')) response.headers.set('Cache-Control', 'no-store')
          return response
        } catch (error) {
          // A malformed JSON body is the caller's input, not an outage.
          const code = error instanceof SyntaxError ? 'INVALID_INPUT' : errorCode(error)
          // Unknown failures are bugs or environment problems: keep the cause in the
          // host log, never in the response.
          if (code === 'SERVICE_UNAVAILABLE') ctx.logger?.warn?.('LaiVox route ' + path + ': ' + (error?.stack ?? error?.message ?? error))
          const status = code === 'INVALID_INPUT' || code === 'EXCERPT_TOO_LONG' || ['ARCHIVE_INVALID', 'ARCHIVE_CORRUPT', 'ARCHIVE_ENTRY_UNSAFE', 'ARCHIVE_UNSUPPORTED', 'ARCHIVE_OWNER_MISMATCH'].includes(code)
            ? 400
            : code === 'ARCHIVE_TOO_LARGE'
              ? 413
              : code === 'EXPORT_CONFIRM_REQUIRED'
                ? 403
                : code.endsWith('_NOT_FOUND') ? 404 : 409
          return Response.json({
            error: code,
            current: error.current,
            details: error.details,
            detail: typeof error?.detail === 'string' && error.detail ? error.detail : undefined,
            ...(typeof error?.errorKind === 'string' && error.errorKind ? { errorKind: error.errorKind } : {}),
            ...(typeof error?.scope === 'string' && error.scope ? { scope: error.scope } : {}),
            ...(Number.isSafeInteger(error?.retryAfter) && error.retryAfter > 0 && error.retryAfter <= 86_400 ? { retryAfter: error.retryAfter } : {}),
          },
          { status, headers: { 'Cache-Control': 'no-store' } })
        }
      },
    })
  }
  const media = registerMediaRoutes(route, library, mp3?.encodePcm, createMp3Encoder)
  if (jobs && 'bindExportGuard' in jobs) jobs.bindExportGuard((book, fn) => media.guardBook(book, fn))
  if (jobs && 'bindScopeGuard' in jobs) jobs.bindScopeGuard((scope, fn) => media.guardScope(scope, fn, 'BOOK_EXPORTING'))
  if (jobs && 'bindScopeBusyCheck' in jobs) jobs.bindScopeBusyCheck(scope => media.isScopeBusy?.(scope) ?? false)
  if (jobs && 'bindMediaEvict' in jobs) jobs.bindMediaEvict((chapterId, opts) => media.evictChapter(chapterId, opts))
  if (jobs && typeof media.bindJobs === 'function') media.bindJobs(jobs)
  if (snippets && 'bindExportGuard' in snippets) snippets.bindExportGuard(async (book, fn) => media.guardBook(book, fn))
  route('models', 'GET', request => modelDirectory(ctx.llm, { signal: request.signal }))
  route('models/reasoning', 'GET', async (request, params) => {
    const provider = params.get('provider')
    const model = params.get('model')
    if (!(await modelDirectory(ctx.llm, { provider, signal: request.signal })).some(item => item.provider === provider && item.model === model)) {
      throw new Error('MODEL_NOT_CONFIGURED')
    }
    return modelReasoning(ctx.llm, provider, model, request.signal)
  })
  route('key', 'GET', async () => ({
    ...await keyStatus(),
    keyPage: KEY_PAGE,
    packPage: PACK_PAGE,
    aiPackPage: AI_PACK_PAGE,
    startPage: START_PAGE,
    termsPage: TERMS_PAGE,
    privacyPage: PRIVACY_PAGE,
  }))
  route('laivox/terms-consent', 'POST', async (request, _params, body) => {
    const status = await keyStatus()
    if (!status?.configured) return { ok: false, skipped: true }
    return laivoxReportTermsConsent(gatewayFor, body, request.signal)
  })
  route('announcements', 'GET', (request, params) => safeAnnouncements.load({ force: params.get('force') === '1', signal: request.signal }))
  route('announcements/dismiss', 'POST', (_request, _params, body) => safeAnnouncements.dismiss(body?.id, body?.key))
  route('laivox/handoff', 'POST', request => laivoxHandoff(gatewayFor, request.signal))
  // LaiVox account, membership and usage: only asked when the LaiVox card is open
  // or a paused job offers to open a usage day.
  route('laivox/status', 'GET', async (request, params) => laivoxStatusView(await gatewayFor(undefined, request.signal, params.get('fresh') === '1')))
  route('laivox/usage', 'GET', (request, params) => laivoxUsage(gatewayFor, request.signal, params.get('account') ?? undefined))
  route('laivox/usage/authorize', 'POST', (request, _params, body) => laivoxAuthorize(gatewayFor, body, request.signal))
  // The read-aloud pack's price (requires a valid key).
  route('laivox/pack-catalog', 'GET', request => laivoxPackCatalog(gatewayFor, request.signal))
  route('key/pair/start', 'POST', request => laivoxPairStart(request.signal))
  route('key/pair/poll', 'POST', (request, _params, body) => laivoxPairPoll(body?.pairId, setKey, request.signal))
  route('laivox/ledger', 'POST', (request, _params, body) => laivoxSwitchLedger(gatewayFor, forgetKeyCache, body?.ledger, request.signal))
  route('key/save', 'POST', (request, _params, body) => setKey(body.apiKey, request.signal))
  route('key/clear', 'POST', () => {
    if (typeof clearKey !== 'function') throw new Error('KEY_CLEAR_UNSUPPORTED')
    return clearKey()
  })
  route('engines', 'GET', async () => {
    const settings = (await library.settings?.())?.values ?? null
    let laivoxConfigured = false
    let laivoxCapabilities = null
    try {
      const ks = await keyStatus?.()
      laivoxConfigured = Boolean(ks?.configured)
      laivoxCapabilities = ks?.capabilities ?? null
    } catch {}
    const customKeys = await customCreds.describeProfiles(settings?.customEngines ?? [])
    return registry.listManifests(settings, { laivoxConfigured, laivoxCapabilities, customKeys })
  })
  route('custom-engines/voices', 'POST', async (request, _params, body) => {
    await credentialReady
    const provider = typeof body?.provider === 'string' ? body.provider.trim() : ''
    const baseUrl = typeof body?.baseUrl === 'string' ? body.baseUrl.trim() : ''
    if (!CUSTOM_PROVIDER_IDS.has(provider) || !baseUrl) throw new Error('INVALID_INPUT')
    const isLocal = provider === 'local-http'
    const allowInsecureHttp = Boolean(body?.allowInsecureHttp)
    validateEngineUrl(baseUrl, { isLocal, allowInsecureHttp })
    if (!customResolver || typeof customResolver.listVoicesDetailedForDraft !== 'function') {
      throw new Error('INVALID_INPUT')
    }
    const profileId = typeof body?.profileId === 'string' ? body.profileId.trim() : ''
    const current = (await library.settings?.())?.values ?? {}
    const existingList = Array.isArray(current.customEngines) ? current.customEngines : []
    const prev = profileId ? existingList.find(item => item.id === profileId) : null
    let effectiveKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : ''
    if (!effectiveKey && prev && !isCrossOriginChange(prev.baseUrl, baseUrl)) {
      effectiveKey = (await customCreds.getKey(prev.id, prev.keySlot ?? null)) ?? ''
    }
    const draftProfile = {
      id: profileId || 'draft',
      name: profileId || provider,
      provider,
      baseUrl,
      ...(typeof body?.model === 'string' && body.model.trim() ? { model: body.model.trim() } : {}),
      extra: { allowInsecureHttp },
    }
    return await customResolver.listVoicesDetailedForDraft(draftProfile, {
      apiKey: effectiveKey,
      refresh: Boolean(body?.refresh),
      signal: request.signal,
    })
  })
  route('custom-engines/save', 'POST', async (request, _params, body) => {
    await credentialReady
    const current = await library.settings()
    if (!Number.isSafeInteger(body?.expectedRevision)) throw new Error('VERSION_CONFLICT')
    const expectedRevision = body.expectedRevision
    if (current.revision !== expectedRevision) throw new Error('VERSION_CONFLICT')
    const profileInput = body?.profile && typeof body.profile === 'object' ? { ...body.profile } : null
    if (!profileInput) throw new Error('INVALID_INPUT')
    delete profileInput.keySlot
    const rawKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : ''
    let clearApiKey = body?.clearApiKey === true
    const confirmCrossOrigin = body?.confirmCrossOrigin === true
    const existingList = Array.isArray(current.values.customEngines) ? current.values.customEngines : []
    const prev = existingList.find(item => item.id === profileInput.id)
    const prevHasStoredKey = prev ? Boolean(prev.hasKey || await customCreds.hasKey(prev.id, prev.keySlot ?? null)) : false
    const crossOrigin = Boolean(prev && isCrossOriginChange(prev.baseUrl, profileInput.baseUrl))

    if (crossOrigin && prevHasStoredKey && !rawKey && !clearApiKey) {
      if (!confirmCrossOrigin) {
        throw new Error('CUSTOM_ENGINE_ORIGIN_CONFIRM_REQUIRED')
      }
      clearApiKey = true
    }

    if (profileInput.extra && Object.hasOwn(profileInput.extra, 'extraBodyJson')) {
      const checkExtra = parseExtraBodyJson(profileInput.extra.extraBodyJson)
      if (!checkExtra.ok) {
        throw Object.assign(new Error('INVALID_INPUT'), { detail: checkExtra.error })
      }
    }

    const prevRev = Number.isSafeInteger(prev?.keyRevision) && prev.keyRevision >= 0
      ? prev.keyRevision
      : (prevHasStoredKey ? 1 : 0)
    if (clearApiKey) {
      profileInput.hasKey = false
      profileInput.keyRevision = prevRev + 1
    } else if (rawKey) {
      profileInput.hasKey = true
      profileInput.keyRevision = prev ? prevRev + 1 : 1
    } else {
      const storedKey = !crossOrigin && prev ? await customCreds.hasKey(profileInput.id, prev.keySlot ?? null) : false
      profileInput.hasKey = ctx?.credentials || customResolver ? Boolean(storedKey) : Boolean((!crossOrigin && prev?.hasKey) || storedKey)
      profileInput.keyRevision = prevRev
    }

    const cleanCandidate = sanitizeCustomEngineProfile(profileInput)
    if (!cleanCandidate) throw new Error('INVALID_INPUT')

    let effectiveKey = ''
    if (clearApiKey) {
      effectiveKey = ''
    } else if (rawKey) {
      effectiveKey = rawKey
    } else if (prev && !crossOrigin) {
      effectiveKey = (await customCreds.getKey(cleanCandidate.id, prev?.keySlot ?? null)) ?? ''
    }

    const persistedFp = computeCustomConnectivityFingerprint(cleanCandidate)
    const draftFp = computeCustomConnectivityFingerprint(cleanCandidate, { secret: effectiveKey })
    const manifest = getCustomProviderManifest(cleanCandidate.provider)
    const isLocal = Boolean(manifest?.isLocal)
    const prevPersistedFp = prev ? computeCustomConnectivityFingerprint(prev) : ''

    let verifiedAt
    let verifiedFingerprint
    let verification = { ok: false, skipped: true }

    if (body?.skipProbe === true) {
      if (prev?.verifiedAt > 0 && prevPersistedFp === persistedFp && !rawKey && !clearApiKey) {
        verifiedAt = prev.verifiedAt
        verifiedFingerprint = persistedFp
        verification = { ok: true, reused: true }
      } else {
        verification = { ok: false, skipped: true, reason: 'skipped' }
      }
    } else if (typeof body?.draftProbeFingerprint === 'string' && body.draftProbeFingerprint === draftFp && hasValidVerifiedProbe(draftFp)) {
      verifiedAt = Date.now()
      verifiedFingerprint = persistedFp
      verification = { ok: true, reused: true }
    } else if (!rawKey && !clearApiKey && !crossOrigin && prev?.verifiedAt > 0 && prevPersistedFp === persistedFp) {
      verifiedAt = prev.verifiedAt
      verifiedFingerprint = persistedFp
      verification = { ok: true, reused: true }
    } else if (!isLocal && !effectiveKey) {
      verification = { ok: false, skipped: true, reason: 'missing_key' }
    } else {
      const probeVoice = String(cleanCandidate.extra?.defaultVoice ?? '').trim() || manifest?.defaultVoice || ''
      if (!probeVoice) {
        verification = { ok: false, skipped: true, reason: 'missing_voice' }
      } else if (customResolver && typeof customResolver.probeDraft === 'function') {
        await authorizeProbe(body, {
          action: 'save', engine: 'custom:' + cleanCandidate.id,
          identity: costFingerprint({ draftFp, profile: cleanCandidate }),
          voiceId: probeVoice, text: null, locale: null,
          provider: cleanCandidate.provider, baseUrl: cleanCandidate.baseUrl,
        }, request.signal)
        const probeSignal = request.signal
          ? AbortSignal.any([request.signal, AbortSignal.timeout(12_000)])
          : AbortSignal.timeout(12_000)
        try {
          await customResolver.probeDraft(cleanCandidate, {
            apiKey: effectiveKey,
            voiceId: probeVoice,
            signal: probeSignal,
            timeoutMs: 12_000,
          })
          rememberVerifiedProbe(draftFp)
          verifiedAt = Date.now()
          verifiedFingerprint = persistedFp
          verification = { ok: true, reused: false }
        } catch (err) {
          if (request.signal?.aborted) throw err
          verification = {
            ok: false,
            warning: errorCode(err),
            detail: typeof err?.detail === 'string' && err.detail ? err.detail : (err?.message ?? ''),
          }
        }
      }
    }

    const cleanProfile = sanitizeCustomEngineProfile({
      ...cleanCandidate,
      ...(verifiedAt && verifiedFingerprint ? { verifiedAt, verifiedFingerprint } : { verifiedAt: undefined, verifiedFingerprint: undefined }),
    })
    if (!cleanProfile) throw new Error('INVALID_INPUT')

    let keyClearWarning = false
    const nextSlot = rawKey ? customCreds.createCredentialSlotId() : (clearApiKey ? null : (prev?.keySlot ?? null))
    if (rawKey) {
      cleanProfile.keySlot = nextSlot
      const existingSlots = (await library.listCredentialSlots?.({ profileId: cleanProfile.id })) ?? []
      let maxSlotGen = 0
      for (const slot of existingSlots) {
        const parsedGen = Number.parseInt(String(slot?.generation ?? ''), 10)
        if (Number.isSafeInteger(parsedGen) && parsedGen > maxSlotGen) maxSlotGen = parsedGen
      }
      const nextGen = Math.max(prev ? prevRev : 0, maxSlotGen) + 1
      cleanProfile.keyRevision = nextGen
      await library.registerCredentialSlot?.({
        slotId: nextSlot,
        profileId: cleanProfile.id,
        generation: String(nextGen),
        origin: new URL(cleanProfile.baseUrl).origin,
        state: 'candidate',
      })
      try {
        await customCreds.setKey(cleanProfile.id, rawKey, nextSlot)
      } catch (error) {
        await customCreds.deleteKey(cleanProfile.id, nextSlot).catch(() => {})
        await library.deleteCredentialSlot?.({ slotId: nextSlot }).catch(() => {})
        throw error
      }
    } else if (!clearApiKey && prev?.keySlot) {
      cleanProfile.keySlot = prev.keySlot
    }
    const nextList = prev
      ? existingList.map(item => (item.id === cleanProfile.id ? cleanProfile : item))
      : [...existingList, cleanProfile]
    let saved
    try {
      saved = await production.saveSettings({ expectedRevision, changes: { customEngines: nextList } })
    } catch (error) {
      let referenced = true
      try {
        const latest = await library.settings()
        referenced = (latest.values.customEngines ?? []).some(item => item.keySlot === nextSlot)
      } catch {
        referenced = true
      }
      if (rawKey && nextSlot && referenced) {
        await library.activateCredentialSlot?.({ slotId: nextSlot, profileId: cleanProfile.id }).catch(() => {})
      } else if (rawKey && nextSlot && !referenced) {
        await customCreds.deleteKey(cleanProfile.id, nextSlot).catch(() => {})
        await library.deleteCredentialSlot?.({ slotId: nextSlot }).catch(() => {})
      }
      throw error
    }
    if (rawKey && nextSlot) await library.activateCredentialSlot?.({ slotId: nextSlot, profileId: cleanProfile.id })
    if (clearApiKey) {
      if (prev?.keySlot) await library.retireCredentialSlot?.({ slotId: prev.keySlot })
      const clearResult = prev?.keySlot
        ? { cleared: true, unsupported: false }
        : await customCreds.deleteKey(cleanProfile.id, null)
      keyClearWarning = Boolean(clearResult?.unsupported)
    } else if (rawKey && prev?.keySlot && prev.keySlot !== nextSlot) {
      await library.retireCredentialSlot?.({ slotId: prev.keySlot })
    }
    await reapCredentialSlots({ writerDead: false })
    customResolver?.invalidate?.(cleanProfile.id)
    return {
      settings: saved,
      profile: cleanProfile,
      verification,
      ...(keyClearWarning ? { keyClearWarning: true } : {}),
    }
  })
  route('custom-engines/delete', 'POST', async (_request, _params, body) => {
    await credentialReady
    const id = typeof body?.id === 'string' ? body.id.trim() : ''
    if (!id) throw new Error('INVALID_INPUT')
    const targetEngineId = 'custom:' + id
    const activeIds = (await library.bulkIds?.({ states: ['queued', 'paused', 'running'] })) ?? []
    for (const jobId of activeIds) {
      const row = await library.job(jobId)
      if (!row) continue
      if (row.spec?.engine === targetEngineId) throw new Error('TASKS_BLOCK_SAVE')
      if ((row.progress?.parts ?? []).some(part => part?.engine === targetEngineId)) throw new Error('TASKS_BLOCK_SAVE')
    }
    const current = await library.settings()
    if (!Number.isSafeInteger(body?.expectedRevision)) throw new Error('VERSION_CONFLICT')
    const expectedRevision = body.expectedRevision
    const existingList = Array.isArray(current.values.customEngines) ? current.values.customEngines : []
    const nextList = existingList.filter(item => item.id !== id)
    const changes = {
      customEngines: nextList,
      ...(current.values.engine === targetEngineId ? { engine: 'edge' } : {}),
    }
    const saved = await production.saveSettings({ expectedRevision, changes })
    customResolver?.invalidate?.(id)
    const removed = existingList.find(item => item.id === id)
    if (removed?.keySlot) await library.retireCredentialSlot?.({ slotId: removed.keySlot })
    const clearResult = removed?.keySlot
      ? { cleared: true, unsupported: false }
      : await customCreds.deleteKey(id, null)
    await reapCredentialSlots({ writerDead: false })
    const leftover = removed?.keySlot
      ? (await library.listCredentialSlots?.({ profileId: id }).catch(() => []))?.some(item => item.slotId === removed.keySlot)
      : false
    return { settings: saved, keyClearWarning: Boolean(clearResult?.unsupported) || Boolean(leftover) }
  })
  route('custom-engines/test', 'POST', async (request, _params, body) => {
    await credentialReady
    if (body?.draft && typeof body.draft === 'object') {
      const draft = { ...body.draft }
      const provider = typeof draft.provider === 'string' ? draft.provider.trim() : ''
      const baseUrl = typeof draft.baseUrl === 'string' ? draft.baseUrl.trim() : ''
      if (!CUSTOM_PROVIDER_IDS.has(provider) || !baseUrl) throw new Error('INVALID_INPUT')
      const isLocal = provider === 'local-http'
      const allowInsecureHttp = Boolean(draft.extra?.allowInsecureHttp ?? draft.allowInsecureHttp)
      validateEngineUrl(baseUrl, { isLocal, allowInsecureHttp })
      if (!customResolver || typeof customResolver.probeDraft !== 'function') throw new Error('INVALID_INPUT')

      const currentValues = (await library.settings?.())?.values ?? {}
      const existingList = Array.isArray(currentValues.customEngines) ? currentValues.customEngines : []
      const prev = draft.id ? existingList.find(item => item.id === draft.id) : null
      let effectiveKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : ''
      if (!effectiveKey && prev) {
        if (isCrossOriginChange(prev.baseUrl, baseUrl)) {
          const prevHasKey = Boolean(prev.hasKey || await customCreds.hasKey(prev.id, prev.keySlot ?? null))
          if (prevHasKey) throw new Error('CUSTOM_ENGINE_ORIGIN_CONFIRM_REQUIRED')
        } else {
          effectiveKey = (await customCreds.getKey(prev.id, prev.keySlot ?? null)) ?? ''
        }
      }
      const manifest = getCustomProviderManifest(provider)
      const model = typeof draft.model === 'string' ? draft.model.trim() : manifest?.defaultModel ?? ''
      const voiceId = typeof body?.voiceId === 'string' && body.voiceId.trim()
        ? body.voiceId.trim()
        : String(draft.extra?.defaultVoice ?? manifest?.defaultVoice ?? '').trim()
      const text = typeof body?.text === 'string' && body.text.trim()
        ? body.text.trim().slice(0, 80)
        : resolveSafeProbeText(provider, model, '你好，这是语音连接测试。', body?.locale)
      const normalizedDraft = {
        ...draft,
        provider,
        baseUrl,
        model,
        extra: { ...(draft.extra ?? {}), allowInsecureHttp },
      }
      await authorizeProbe(body, {
        action: 'test-draft', engine: 'custom:' + (normalizedDraft.id || 'draft'),
        identity: costFingerprint({ draft: normalizedDraft, fingerprint: computeCustomConnectivityFingerprint(normalizedDraft, { secret: effectiveKey }) }),
        voiceId, text, locale: body?.locale,
        provider: normalizedDraft.provider, baseUrl: normalizedDraft.baseUrl,
      }, request.signal)
      const started = Date.now()
      const pcm = await customResolver.probeDraft(normalizedDraft, {
        apiKey: effectiveKey,
        voiceId,
        text,
        locale: body?.locale,
        signal: request.signal,
        timeoutMs: 15_000,
      })
      const ms = Math.max(1, Date.now() - started)
      const draftLnRaw = currentValues?.audioDsp?.loudnessTarget
      const draftLn = draftLnRaw === 'off' || draftLnRaw === 'podcast' || draftLnRaw === 'audiobook' ? draftLnRaw : DEFAULT_LOUDNESS_TARGET
      const wavData = draftLn !== 'off' ? applySoftLoudness(pcm.data, draftLn, pcm.rate, pcm.channels) : pcm.data
      const wav = encodeWav(wavData, pcm.rate, pcm.channels)
      const probeFingerprint = computeCustomConnectivityFingerprint(normalizedDraft, { secret: effectiveKey })
      rememberVerifiedProbe(probeFingerprint)
      return { ok: true, ms, rate: pcm.rate, channels: pcm.channels, bytes: wav.byteLength, audioBase64: wav.toString('base64'), probeFingerprint }
    }

    const engine = typeof body?.engine === 'string' ? body.engine.trim() : ''
    if (!isCustomEngineId(engine)) throw new Error('INVALID_INPUT')
    const settingsState = await library.settings?.()
    const settings = settingsState?.values ?? null
    const provider = registry.getProvider(engine, settings)
    if (!provider) throw new Error('INVALID_INPUT')
    const profile = settings?.customEngines?.find(item => 'custom:' + item.id === engine) ?? null
    const pm = profile ? getCustomProviderManifest(profile.provider) : null
    const voiceId = typeof body?.voiceId === 'string' && body.voiceId.trim()
      ? body.voiceId.trim()
      : (profile?.extra?.defaultVoice ?? pm?.defaultVoice ?? 'alloy')
    const text = typeof body?.text === 'string' && body.text.trim()
      ? body.text.trim().slice(0, 80)
      : resolveSafeProbeText(profile?.provider, profile?.model, '你好，这是第三方配音平台连接测试。', body?.locale)
    await authorizeProbe(body, {
      action: 'test-saved', engine, identity: engineCostIdentity(engine, settings).identity,
      voiceId, text, locale: body?.locale,
      provider: profile?.provider, baseUrl: profile?.baseUrl,
    }, request.signal)
    const started = Date.now()
    const pcm = typeof provider.probe === 'function'
      ? await provider.probe({ voiceId, text, locale: body?.locale }, { signal: request.signal, timeoutMs: 15_000 })
      : await provider.synthesize({ id: 0, text, voiceId, emotion: 'neutral', intensity: 0 }, { signal: request.signal, settings })
    const ms = Math.max(1, Date.now() - started)
    const savedLnRaw = settings?.audioDsp?.loudnessTarget
    const savedLn = savedLnRaw === 'off' || savedLnRaw === 'podcast' || savedLnRaw === 'audiobook' ? savedLnRaw : DEFAULT_LOUDNESS_TARGET
    const wavData = savedLn !== 'off' ? applySoftLoudness(pcm.data, savedLn, pcm.rate, pcm.channels) : pcm.data
    const wav = encodeWav(wavData, pcm.rate, pcm.channels)
    let probeFingerprint
    if (profile) {
      const storedKey = (await customCreds.getKey(profile.id, profile.keySlot ?? null)) ?? ''
      probeFingerprint = computeCustomConnectivityFingerprint(profile, { secret: storedKey })
      rememberVerifiedProbe(probeFingerprint)
      const persistedFp = computeCustomConnectivityFingerprint(profile)
      if (!profile.verifiedAt || profile.verifiedFingerprint !== persistedFp) {
        const nextProfile = { ...profile, verifiedAt: Date.now(), verifiedFingerprint: persistedFp }
        const nextEngines = (settings.customEngines ?? []).map(item => (item.id === profile.id ? nextProfile : item))
        await production.saveSettings({ expectedRevision: settingsState.revision, changes: { customEngines: nextEngines } }).catch(() => {})
        customResolver?.invalidate?.(profile.id)
      }
    }
    return {
      ok: true,
      ms,
      rate: pcm.rate,
      channels: pcm.channels,
      bytes: wav.byteLength,
      audioBase64: wav.toString('base64'),
      ...(probeFingerprint ? { probeFingerprint } : {}),
    }
  })
  route('custom-engines/diagnostics', 'GET', () => ({ items: customResolver?.runtime?.listDiagnostics?.() ?? [] }))
  // refresh=1 re-reads LaiVox voices right away (after changing them in the extension).
  route('voices', 'GET', async (request, params) => {
    const engine = params.get('engine') || 'edge'
    const detailed = params.get('detailed') === '1'
    const refresh = params.get('refresh') === '1'
    const settings = (await library.settings?.())?.values ?? null
    if (!registry.isKnownEngine(engine, settings)) throw new Error('INVALID_INPUT')
    if (detailed && typeof registry.resolveCatalogDetailed === 'function') {
      const session = engine === 'laivox' ? await gatewayFor(undefined, request.signal) : null
      return await registry.resolveCatalogDetailed(engine, { settings, session, signal: request.signal, refresh })
    }
    if (engine === 'laivox') {
      return laivoxCatalog(await gatewayFor(undefined, request.signal), request.signal, { refresh })
    }
    if (engine === 'edge') return edgeVoices
    const provider = registry.getProvider(engine, settings)
    return (await provider?.listVoices?.({ signal: request.signal, settings, refresh })) ?? []
  })
  route('voices/preview', 'GET', async (request, params) => {
    if (typeof voicePreview.loadWithMeta === 'function') {
      const { buffer, source } = await voicePreview.loadWithMeta(
        params.get('engine'),
        params.get('voice'),
        request.signal,
      )
      return new Response(buffer, {
        headers: {
          'Content-Type': 'audio/wav',
          'X-Preview-Source': source || 'synthesized',
        },
      })
    }
    return new Response(await voicePreview.load(params.get('engine'), params.get('voice'), request.signal), { headers: { 'Content-Type': 'audio/wav' } })
  })
  route('settings', 'GET', () => library.settings())
  route('plugin/update-info', 'GET', (_request, params) => updateChecker?.info({ check: params.get('check') === '1', force: params.get('force') === '1' }) ?? { running: '', available: false, command: 'dsh plugin add dsh-laivox-tts' })
  route('plugin/update', 'POST', () => updateChecker?.applyUpdate() ?? { ok: false, error: 'UPDATE_MANUAL_REQUIRED', command: 'dsh plugin add dsh-laivox-tts' })
  route('settings/save', 'POST', async (request, _params, body) => {
    if (body?.changes?.laivoxNarratorDefault) await production.confirmNarratorDefault(body.changes.laivoxNarratorDefault, request.signal)
    if (isCustomEngineId(body?.changes?.engine)) {
      const currentValues = (await library.settings?.())?.values ?? {}
      const nextValues = { ...currentValues, ...body.changes }
      if (!registry.isKnownEngine(body.changes.engine, nextValues)) throw new Error('INVALID_INPUT')
    }
    const saved = await production.saveSettings(body)
    if (Object.hasOwn(body?.changes ?? {}, 'audioDsp')) {
      media.evictChapter(null)
      invalidateAudioDiffCache()
    }
    // A shorter retention takes effect now (the user confirmed the deletions),
    // not at the next hourly cleanup.
    if (Object.hasOwn(body?.changes ?? {}, 'snippetRetention')) void snippets?.sweep()
    return saved
  })
  route('operations/result', 'GET', async (_request, params) => {
    const id = params.get('id')
    const kind = params.get('kind')
    const digest = params.get('digest')
    if (typeof id !== 'string' || !id) throw new Error('INVALID_INPUT')
    const receipt = kind && digest
      ? await library.operation(id, { id, kind, digest })
      : await library.operation(id)
    const grant = typeof library.operationGrant === 'function' ? await library.operationGrant(id) : null
    if (grant) {
      if (kind && digest) {
        return { operationId: id, receipt, state: grant.state, revision: grant.revision }
      }
      return receipt
    }
    return receipt
  })
  route('notes/list', 'GET', (_request, params) => {
    const limitRaw = params.get('limit')
    const limit = limitRaw && /^\d+$/u.test(limitRaw) ? Math.min(500, Math.max(1, Number(limitRaw))) : 100
    return library.listNotes({
      book: params.get('book') || undefined,
      chapter: params.get('chapter') || undefined,
      q: search(params),
      offset: offset(params),
      limit,
    })
  })
  route('notes/save', 'POST', (_request, _params, body) => {
    if (!body || typeof body !== 'object') throw new Error('INVALID_INPUT')
    return library.saveNote({
      id: body.id,
      book: body.book,
      chapter: body.chapter,
      partIndex: body.partIndex,
      charOffset: body.charOffset,
      quote: body.quote,
      speaker: body.speaker,
      body: body.body,
    })
  })
  route('notes/delete', 'POST', (_request, _params, body) => library.deleteNote({ id: body?.id }))
  route('notes/export', 'GET', async (_request, params) => {
    const bookId = params.get('book')
    if (typeof bookId !== 'string' || !bookId) throw new Error('INVALID_INPUT')
    const book = await library.shelfBook(bookId)
    if (!book) throw new Error('BOOK_NOT_FOUND')
    const allNotes = []
    for (let off = 0; ; off += 500) {
      const page = await library.listNotes({ book: bookId, offset: off, limit: 500 })
      allNotes.push(...(page?.notes ?? []))
      if (!page?.notes?.length || allNotes.length >= (page?.total ?? 0)) break
    }
    const md = formatNotesMarkdown(book.title, allNotes)
    const name = `${sanitizeName(book.title, 'notes')}-笔记.md`
    return new Response(md, {
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': attachment(name),
      },
    })
  })
  route('editorial/refine-selection', 'POST', async (request, _params, body) => {
    const settings = (await library.settings?.())?.values ?? null
    return aiRefineSelection({
      library,
      llm: ctx?.llm,
      selection: body?.selection ?? settings?.selection ?? null,
      chapterId: body?.chapterId,
      lineIds: body?.lineIds,
      goal: body?.goal,
      currentDraftLines: body?.currentDraftLines,
      signal: request.signal,
      gate: modelGate,
    })
  })
  route('editorial/candidate-action', 'POST', async (_request, _params, body) => {
    const chapter = idOf(body?.chapter)
    const action = typeof body?.action === 'string' ? body.action : ''
    if (!['adopt', 'discard', 'restore-previous'].includes(action)) throw new Error('INVALID_INPUT')
    if (action === 'discard') {
      const res = await library.deleteScriptVersionSlot({
        chapter,
        slot: 'candidate',
        expectedVersionId: typeof body?.versionId === 'string' && body.versionId ? body.versionId : null,
      })
      invalidateAudioDiffCache(chapter)
      return res
    }
    if (action === 'adopt') {
      const versionId = idOf(body?.versionId)
      const currentChapter = await library.chapterDetail(chapter)
      if (!currentChapter) throw new Error('CHAPTER_NOT_FOUND')
      const res = await library.adoptScriptVersionCandidate({
        chapter,
        candidateVersionId: versionId,
        baseRev: Number.isSafeInteger(body?.expectedRev) ? body.expectedRev : currentChapter.rev,
        currentEditorialSig: editorialSignature(currentChapter.editorial),
        forceOverwriteEdits: body?.forceOverwriteEdits === true,
        allowCancelPaused: parseSaveAllowCancelPaused(body?.allowCancelPaused),
        ...(Array.isArray(body?.confirmedPausedJobIds) ? { confirmedPausedJobIds: body.confirmedPausedJobIds } : {}),
        ...(Array.isArray(body?.confirmedPausedJobs) ? { confirmedPausedJobs: body.confirmedPausedJobs } : {}),
      })
      invalidateAudioDiffCache(chapter)
      return res
    }
    const res = await library.restorePreviousScriptVersion({
      chapter,
      baseRev: Number.isSafeInteger(body?.expectedRev) ? body.expectedRev : undefined,
      missingRoleAction: ['recreate', 'narrator'].includes(body?.missingRoleAction) ? body.missingRoleAction : null,
      allowCancelPaused: parseSaveAllowCancelPaused(body?.allowCancelPaused),
      ...(Array.isArray(body?.confirmedPausedJobIds) ? { confirmedPausedJobIds: body.confirmedPausedJobIds } : {}),
      ...(Array.isArray(body?.confirmedPausedJobs) ? { confirmedPausedJobs: body.confirmedPausedJobs } : {}),
    })
    if (res?.ok) invalidateAudioDiffCache(chapter)
    return res
  })
  route('production/save', 'POST', async (request, _params, body) => {
    const saved = await production.save(body, request.signal)
    if (!saved?.impact) invalidateAudioDiffCache(body?.id ?? null)
    return saved
  })
  route('lexicon', 'GET', async (_request, params) => {
    const bookId = (params.get('bookId') ?? '').trim()
    const explicitScope = (params.get('scope') ?? '').trim()
    if (explicitScope) {
      return { scope: explicitScope, items: await library.listLexicon(explicitScope) }
    }
    const globalItems = await library.listLexicon('global')
    if (!bookId) return { scope: 'global', items: globalItems, globalItems }
    const bookItems = await library.listLexicon(`book:${bookId}`)
    return { scope: `book:${bookId}`, items: bookItems, globalItems }
  })
  route('lexicon/save', 'POST', async (_request, _params, body) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('INVALID_INPUT')
    const saved = await library.upsertLexicon(body)
    invalidateAudioDiffCache()
    return saved
  })
  route('lexicon/delete', 'POST', async (_request, _params, body) => {
    const deleted = await library.deleteLexicon(body?.id)
    invalidateAudioDiffCache()
    return deleted
  })
  route('presets', 'GET', () => library.listPresets())
  route('presets/save', 'POST', (_request, _params, body) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('INVALID_INPUT')
    return library.upsertPreset(body)
  })
  route('presets/delete', 'POST', (_request, _params, body) => library.deletePreset(body?.id))
  route('presets/default', 'POST', (_request, _params, body) => library.setDefaultPreset(body?.id))
  route('presets/extract-from-book', 'POST', (_request, _params, body) => library.extractPresetFromBook(body ?? {}))
  route('presets/apply', 'POST', async (_request, _params, body) => {
    const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {}
    const applied = await library.applyPresetToBook({
      ...payload,
      allowCancelPaused: parseSaveAllowCancelPaused(payload.allowCancelPaused),
      ...(Array.isArray(payload.confirmedPausedJobIds) ? { confirmedPausedJobIds: payload.confirmedPausedJobIds } : {}),
      ...(Array.isArray(payload.confirmedPausedJobs) ? { confirmedPausedJobs: payload.confirmedPausedJobs } : {}),
    })
    invalidateAudioDiffCache()
    return applied
  })
  route('batch/estimate', 'POST', (_request, _params, body) => batchPipeline.estimateBatchCost(body ?? {}))
  route('batch/start', 'POST', (request, _params, body) => batchPipeline.startBatchProduction(body ?? {}, request.signal))
  route('batch/status', 'GET', (_request, params) => batchPipeline.getBatchStatus({ batchId: params.get('id'), bookId: params.get('book') }))
  route('batch/resume', 'POST', (request, _params, body) => batchPipeline.resumeBatchRun(body?.id, request.signal))
  route('batch/retry-failed', 'POST', (request, _params, body) => batchPipeline.retryFailedChapters(body?.id, request.signal, body ?? {}))
  route('batch/cancel', 'POST', (_request, _params, body) => batchPipeline.cancelBatchRun(body?.id))
  route('archive/export', 'GET', async (_request, params) => {
    const bookId = params.get('bookId')
    if (typeof bookId !== 'string' || !bookId.trim()) throw new Error('INVALID_INPUT')
    const settings = (await library.settings?.())?.values ?? null
    const exported = await exportProjectArchive(library, bookId, { manifests: registry.manifestMap(settings) })
    return new Response(exported.stream, {
      headers: { 'Content-Type': 'application/zip', 'Content-Disposition': attachment(exported.fileName) },
    })
  })
  route('archive/export-cast', 'GET', async (_request, params) => {
    const bookId = params.get('bookId')
    if (typeof bookId !== 'string' || !bookId.trim()) throw new Error('INVALID_INPUT')
    const settings = (await library.settings?.())?.values ?? null
    const payload = await buildCrossAppCastPayload(library, bookId, { manifests: registry.manifestMap(settings) })
    return new Response(JSON.stringify(payload, null, 2), {
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': attachment(`${sanitizeName(payload.bookTitle, 'cast')}.cross-app-cast.json`) },
    })
  })
  route('archive/export-laivox/plan', 'GET', (request, params) => {
    const bookId = params.get('bookId')
    if (typeof bookId !== 'string' || !bookId.trim()) throw new Error('INVALID_INPUT')
    return planLaivoxBookExport(library, bookId, request.signal)
  })
  route('archive/export-laivox', 'GET', async (request, params) => {
    const bookId = params.get('bookId')
    if (typeof bookId !== 'string' || !bookId.trim()) throw new Error('INVALID_INPUT')
    const plan = await planLaivoxBookExport(library, bookId, request.signal)
    if (plan.audioSegments > 0) assertComplianceConfirmed(params, plan.complianceTier)
    const encrypted = params.get('encrypted') === '1'
    const settings = (await library.settings?.())?.values ?? null
    const exported = await media.guardBook(bookId.trim(), () => exportLaivoxBookArchive(library, bookId, {
      encrypted,
      manifests: registry.manifestMap(settings),
      tmpDir,
      signal: request.signal,
    }))
    return new Response(exported.stream ?? exported.buffer, {
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Disposition': attachment(exported.fileName) },
    })
  })
  route('archive/import', 'POST', async (request, params) => {
    const contentLength = Number(request.headers.get('content-length'))
    if (Number.isFinite(contentLength) && contentLength > ARCHIVE_LAIVOX_MAX_BYTES) {
      throw new Error('ARCHIVE_TOO_LARGE')
    }
    const targetBookId = typeof params.get('bookId') === 'string' && params.get('bookId').trim() ? params.get('bookId').trim() : null
    const reader = request.body?.getReader?.()
    if (!reader && typeof request.arrayBuffer !== 'function') throw new Error('ARCHIVE_INVALID')
    await mkdir(tmpDir, { recursive: true })
    const uploadPath = join(tmpDir, `import-${randomUUID()}.tmp`)
    let ws = null
    const detectLimit = head => {
      if (head.length < 4) return ARCHIVE_LAIVOX_MAX_BYTES
      if (head.length >= 8) {
        const headStr = head.toString('ascii', 0, 8)
        if (headStr === 'LAIVOXE1' || headStr === 'LAIVOXAR') return ARCHIVE_LAIVOX_MAX_BYTES
      }
      if (head.readUInt32BE(0) === 0x504b0304) return ARCHIVE_MAX_TOTAL_BYTES
      return head.length >= 8 ? ARCHIVE_MAX_JSON_BYTES : ARCHIVE_LAIVOX_MAX_BYTES
    }
    try {
      if (reader) {
        ws = createWriteStream(uploadPath)
        let totalBytes = 0
        let headBuf = Buffer.alloc(0)
        let streamLimit = ARCHIVE_LAIVOX_MAX_BYTES
        for (;;) {
          request.signal?.throwIfAborted?.()
          const { done, value } = await reader.read()
          if (done) break
          const chunk = Buffer.from(value)
          totalBytes += chunk.byteLength
          if (headBuf.length < 12) {
            headBuf = Buffer.concat([headBuf, chunk]).subarray(0, 12)
            streamLimit = detectLimit(headBuf)
          }
          if (totalBytes > streamLimit) throw new Error('ARCHIVE_TOO_LARGE')
          await new Promise((resolve, reject) => {
            const onErr = err => { ws.off('drain', onDrain); reject(err) }
            const onDrain = () => { ws.off('error', onErr); resolve() }
            ws.once('error', onErr)
            const ok = ws.write(chunk, err => {
              if (err) { ws.off('error', onErr); ws.off('drain', onDrain); reject(err) }
            })
            if (ok) { ws.off('error', onErr); resolve() }
            else ws.once('drain', onDrain)
          })
        }
        await new Promise((resolve, reject) => {
          ws.end(err => (err ? reject(err) : resolve()))
        })
      } else {
        const raw = Buffer.from(await request.arrayBuffer())
        if (raw.byteLength > detectLimit(raw.subarray(0, 12))) throw new Error('ARCHIVE_TOO_LARGE')
        await writeFile(uploadPath, raw)
      }
      const settings = (await library.settings?.())?.values ?? null
      return await importProjectArchiveFromFile(library, uploadPath, { settings, targetBookId, tmpDir, signal: request.signal })
    } finally {
      try { reader?.releaseLock() } catch {}
      ws?.destroy()
      await rm(uploadPath, { force: true }).catch(() => {})
    }
  }, true)
  route('lexicon/preview', 'POST', async (_request, _params, body) => {
    if (!body || typeof body !== 'object' || typeof body.text !== 'string') throw new Error('INVALID_INPUT')
    const bookId = typeof body.bookId === 'string' && body.bookId.trim() ? body.bookId.trim() : null
    const rules = await library.listEffectiveLexicon(bookId)
    const pron = applyPronunciation(body.text, rules)
    return {
      displayText: stripPauseMarkup(pron.displayText),
      spokenText: stripPauseMarkup(pron.spokenText),
      rawSpokenText: pron.spokenText,
      applied: pron.applied,
      hits: pron.hits,
    }
  })

  route('library/books', 'GET', async (_request, params) => ({
    books: await library.books(offset(params), search(params)), space: await library.space(), imports: await library.imports(), migrationWarning,
    health: typeof library.health === 'function' ? library.health() : { ok: true, error: null },
  }))
  route('library/chapters', 'GET', (_request, params) => library.chapters(params.get('book'), offset(params), search(params)))
  route('library/chapter-ids', 'GET', (_request, params) => library.chapterIds(params.get('book')))
  route('library/action', 'POST', async (_request, _params, body) => {
    if (!body || typeof body.book !== 'string' || !body.book) throw new Error('INVALID_INPUT')
    if (Object.keys(body).some(key => !['action', 'book', 'title'].includes(key))) throw new Error('INVALID_INPUT')
    if (body.action === 'rename') {
      const title = typeof body.title === 'string' ? body.title.trim() : ''
      if (!title || title.length > 180) throw new Error('INVALID_INPUT')
      return library.renameBook(body.book, title)
    }
    if (body.action === 'delete') {
      return media.guardBook(body.book, async () => {
        const cancelled = await jobs.cancelForBook(body.book)
        const result = await library.deleteBook(body.book)
        media.evictChapter?.(null)
        return { ...result, cancelled }
      })
    }
    throw new Error('INVALID_INPUT')
  })
  route('library/compact', 'POST', () => library.compact())
  async function attachWaitingOnAi(projection) {
    if (!projection?.operation) return projection
    if (projection.operation.state === 'queued' && typeof jobs?.waitingOnAiFor === 'function') {
      const raw = await library.job?.(projection.operation.id).catch(() => null)
      projection.operation.waitingOnAi = raw ? await jobs.waitingOnAiFor(raw) : null
    } else {
      projection.operation.waitingOnAi = null
    }
    return projection
  }
  route('chapter', 'GET', async (_request, params) => attachWaitingOnAi(await chapterProjection(library, params.get('id'), params.get('job'), true, {
    engine: params.get('engine'),
    mode: params.get('mode'),
  })))
  route('chapter/progress', 'GET', async (_request, params) => attachWaitingOnAi(await chapterProjection(library, params.get('id'), params.get('job'), false, {
    engine: params.get('engine'),
    mode: params.get('mode'),
  })))
  route('chapter/audio-plan', 'GET', (request, params) => chapterAudioPlan(library, params.get('id'), params.get('engine'), params.get('mode'), gatewayFor, request.signal, { registry, refreshCatalog: params.get('refresh') === '1' }))
  route('chapter/apply-cached-plan', 'POST', async (request, _params, body) => {
    const id = idOf(body?.chapter)
    const engine = typeof body?.engine === 'string' && body.engine ? body.engine : 'edge'
    const mode = ['reading', 'multi'].includes(body?.mode) ? body.mode : 'multi'
    const expectedPlanSig = typeof body?.expectedPlanSig === 'string' ? body.expectedPlanSig : ''
    const settingsState = await library.settings?.()
    const settings = settingsState?.values ?? null
    if (!registry.isKnownEngine(engine, settings)) throw new Error('INVALID_INPUT')
    const chapter = await library.chapter(id)
    if (!chapter) throw new Error('CHAPTER_NOT_FOUND')
    const roles = await library.roles(chapter.book)
    const effectiveRoles = mode === 'reading' && chapter.readingVoices != null
      ? projectVoiceRoles({ mode: 'reading', roles, readingVoices: chapter.readingVoices })
      : roles
    const spec = resolveGenerationOptions({ engine, mode, purpose: 'generate', clean: false }, chapter, roles, { registry, settings })
    if (spec.cast) throw new Error('VERSION_CONFLICT')
    const plain = plainSegments(chapter, spec)
    if (!plain) throw new Error('VERSION_CONFLICT')
    const rolesInUse = chapter.editorial?.version === 3 && Array.isArray(chapter.editorial?.lines) && chapter.editorial.lines.length
      ? roles.filter(r => r && (r.id === 'narrator' || chapter.editorial.lines.some(line => line?.roleId === r.id)))
      : roles
    const needsLaivox = mode === 'reading'
      ? ((effectiveRoles.find(r => r?.id === 'narrator')?.voices?.override?.engine || engine) === 'laivox')
      : rolesInUse.some(r => (r?.voices?.override?.engine || engine) === 'laivox') || (rolesInUse.length === 0 && engine === 'laivox')
    let catalog = edgeVoices
    let sessionAccount
    if (engine === 'laivox') {
      if (needsLaivox) {
        const session = await gatewayFor(undefined, request.signal)
        sessionAccount = session.account
        catalog = await laivoxCatalog(session, request.signal)
      } else {
        catalog = []
      }
    } else if (isCustomEngineId(engine)) {
      catalog = await registry.resolveCatalog(engine, { settings, roles, signal: request.signal })
    }
    const narratorDefault = narratorDefaultFor(engine, sessionAccount, catalog, settings?.laivoxNarratorDefault)
    const resolvedRedoSalt = await resolveRedoSalt({
      library,
      chapterId: id,
      mode,
      explicitSalt: body?.redoSalt ?? null,
    })
    const manifests = registry.manifestMap(settings)
    const mixed = await resolveMixedCatalogs({
      engine,
      mode,
      roles: effectiveRoles,
      readingVoices: chapter.readingVoices ?? null,
      chapter,
      settings,
      registry,
      gatewayFor,
      primaryCatalog: catalog,
      signal: request.signal,
      loadLaivoxCatalog: laivoxCatalog,
    })
    const catalogs = mixed.catalogs
    if (mixed.freshnessStatus !== 'verified') throw new Error('VERSION_CONFLICT')
    const lexiconRules = (await library.listEffectiveLexicon?.(chapter.book)) ?? []
    const planned = toSynthesisParts(plain.segments, narratorDefault ? { ...spec, laivoxNarratorDefault: narratorDefault } : spec, plain.version, effectiveRoles, catalog, scriptVariant(chapter.text), chapter.voiceRule, {
      speakText: plain.version === 3 ? 'extract-v1' : 'role-prefix-v1',
      roles: effectiveRoles, readingVoices: chapter.readingVoices ?? null, manifests, catalogs, lexiconRules,
      trimSilence: Boolean(settings?.audioDsp?.trimSilence),
      redoSalt: resolvedRedoSalt,
    })
    const readyRows = await library.audioKeys(id)
    const readySet = new Set(readyRows.map(item => item.key))
    const jobsList = await library.chapterJobs(id, chapter.rev)
    const playable = await resolvePlayableForPlan(library, id, mode, jobsList, readySet)
    const baseInfo = typeof library.completeBaselineJob === 'function'
      ? await library.completeBaselineJob(id, mode, chapter.playback?.job ?? null)
      : { hasCompleteBaseline: false, baselineJobId: null, job: null }
    const modeFreshness = typeof library.chapterModeFreshness === 'function'
      ? await library.chapterModeFreshness(id, mode).catch(() => null)
      : null
    const effectiveModeDirty = modeFreshness != null ? Boolean(modeFreshness.dirty) : Boolean(chapter.voice_dirty)
    const effectiveAcceptedSig = modeFreshness != null ? (modeFreshness.accepted_plan_sig ?? null) : (chapter.accepted_plan_sig ?? null)
    const expectedDirtyRev = Number.isSafeInteger(modeFreshness?.dirty_rev) ? modeFreshness.dirty_rev : 0
    const diff = diffChapterAudio({
      mode, plannedParts: planned.parts, existingKeys: readySet,
      playableJobId: playable?.id ?? null, playableParts: playable?.progress?.parts ?? [],
      playableRev: playable?.rev ?? null,
      hasCompleteBaseline: Boolean(baseInfo?.hasCompleteBaseline),
      baselineJobId: baseInfo?.baselineJobId ?? null,
      baselineParts: baseInfo?.job?.progress?.parts ?? [],
      baselineRev: baseInfo?.job?.rev ?? null,
      chapterRev: chapter.rev, voiceDirty: effectiveModeDirty,
      acceptedPlanSig: effectiveAcceptedSig,
    })
    if (!diff.hasCompleteBaseline || diff.missingCount > 0 || (expectedPlanSig && diff.planSig !== expectedPlanSig)) {
      throw new Error('VERSION_CONFLICT')
    }
    const jobId = randomUUID()
    const progress = {
      stage: 'completed',
      segmentVersion: plain.version,
      script: plain.version === 3 ? 'extract-v1' : 'role-prefix-v1',
      parts: planned.parts,
      partsOpen: false,
      reusedCount: planned.parts.length,
      newTotal: 0,
      synthesisDone: planned.parts.length,
      total: planned.parts.length,
    }
    const applied = await library.applyCachedCompletedJob({
      chapter: id,
      rev: chapter.rev,
      jobId,
      spec: { engine, mode, purpose: 'generate', clean: false, cast: false, reuse: true, ...(resolvedRedoSalt ? { redoSalt: resolvedRedoSalt } : {}) },
      progress,
      expectedDirtyRev,
      expectedRolesRev: chapter.rolesRev,
    })
    invalidateAudioDiffCache(id)
    return { ...applied, reusedParts: planned.parts.length }
  })
  route('chapter/accept-audio', 'POST', async (request, _params, body) => {
    const id = idOf(body?.chapter)
    let planSig = typeof body?.planSig === 'string' && body.planSig.trim() ? body.planSig.trim() : null
    let playableJobId = typeof body?.playableJobId === 'string' && body.playableJobId.trim() ? body.playableJobId.trim() : null
    const chHeader = await library.chapterHeader?.(id).catch(() => null)
    const resolvedMode = body?.mode === 'reading' || body?.mode === 'multi' ? body.mode : null
    if (!planSig && body?.planSig !== null) {
      const settings = (await library.settings?.())?.values ?? {}
      const playable = await library.latestCompleteAudioJob?.(id).catch(() => null)
      const engine = resolveBookEngine({
        explicitEngine: body?.engine ?? playable?.spec?.engine,
        bookDefaultEngine: chHeader?.bookDefaultEngine ?? null,
        globalDefaultEngine: settings.engine,
      }).engine
      const mode = resolvedMode ?? playable?.spec?.mode ?? settings.mode ?? 'multi'
      const plan = await chapterAudioPlan(library, id, engine, mode, gatewayFor, request.signal, { registry })
      planSig = plan?.audioDiff?.planSig ?? null
      playableJobId ??= playable?.id ?? null
    }
    const saved = await library.acceptChapterAudio({ chapter: id, planSig, playableJobId, mode: resolvedMode })
    invalidateAudioDiffCache(id)
    return saved
  })
  route('chapter/cast-review', 'POST', async (request, _params, body) => {
    const id = idOf(body?.chapter)
    const candidateVersionId = typeof body?.candidateVersionId === 'string' && body.candidateVersionId.trim()
      ? body.candidateVersionId.trim()
      : null
    if (candidateVersionId && typeof jobs?.prepareCandidateReview === 'function') {
      return jobs.prepareCandidateReview({
        chapterId: id,
        candidateVersionId,
        engine: typeof body?.engine === 'string' && body.engine.trim() ? body.engine.trim() : null,
        mode: body?.mode === 'reading' ? 'reading' : 'multi',
        draftChoices: Array.isArray(body?.draftChoices) ? body.draftChoices : null,
        operationId: typeof body?.operationId === 'string' && body.operationId.trim() ? body.operationId.trim() : null,
        presetId: typeof body?.presetId === 'string' && body.presetId.trim() ? body.presetId.trim() : null,
        forceOverwriteEdits: body?.forceOverwriteEdits === true,
        refreshCatalog: body?.refreshCatalog === true,
        signal: request.signal,
      })
    }
    return buildCastReview({
      library,
      chapterId: id,
      engine: typeof body?.engine === 'string' && body.engine.trim() ? body.engine.trim() : null,
      mode: body?.mode === 'reading' ? 'reading' : 'multi',
      draftChoices: Array.isArray(body?.draftChoices) ? body.draftChoices : null,
      operationId: typeof body?.operationId === 'string' && body.operationId.trim() ? body.operationId.trim() : null,
      redoSalt: typeof body?.redoSalt === 'string' ? body.redoSalt : null,
      ranges: normalizePlanRanges(body?.ranges),
      reuse: typeof body?.reuse === 'boolean' ? body.reuse : null,
      gatewayFor,
      registry,
      signal: request.signal,
      refreshCatalog: body?.refreshCatalog === true,
    })
  })
  route('chapter/confirm-cast-review', 'POST', async (request, _params, body) => {
    const id = idOf(body?.chapter)
    return commitCastReview({
      library,
      chapterId: id,
      engine: typeof body?.engine === 'string' && body.engine.trim() ? body.engine.trim() : null,
      mode: body?.mode === 'reading' ? 'reading' : 'multi',
      base: body?.base ?? null,
      reviewSig: body?.reviewSig,
      operationId: body?.operationId,
      choices: Array.isArray(body?.choices) ? body.choices : [],
      allowCancelPaused: parseSaveAllowCancelPaused(body?.allowCancelPaused),
      ...(Array.isArray(body?.confirmedPausedJobIds) ? { confirmedPausedJobIds: body.confirmedPausedJobIds } : {}),
      ...(Array.isArray(body?.confirmedPausedJobs) ? { confirmedPausedJobs: body.confirmedPausedJobs } : {}),
      candidateVersionId: typeof body?.candidateVersionId === 'string' ? body.candidateVersionId : null,
      redoSalt: typeof body?.redoSalt === 'string' ? body.redoSalt : null,
      ranges: normalizePlanRanges(body?.ranges),
      reuse: typeof body?.reuse === 'boolean' ? body.reuse : null,
      gatewayFor,
      registry,
      signal: request.signal,
    })
  })
  route('chapter/confirm-and-start', 'POST', async (request, _params, body) => {
    const id = idOf(body?.chapter)
    const result = await confirmCastAndStart({
      library,
      jobs,
      chapterId: id,
      engine: typeof body?.engine === 'string' && body.engine.trim() ? body.engine.trim() : null,
      mode: body?.mode === 'reading' ? 'reading' : 'multi',
      base: body?.base ?? null,
      reviewSig: body?.reviewSig,
      effectivePlanSig: typeof body?.effectivePlanSig === 'string' ? body.effectivePlanSig : null,
      operationId: body?.operationId,
      startOperationId: typeof body?.startOperationId === 'string' ? body.startOperationId : null,
      draftChoices: Array.isArray(body?.draftChoices) ? body.draftChoices : [],
      costConfirmation: body?.costConfirmation ?? null,
      allowCancelPaused: parseSaveAllowCancelPaused(body?.allowCancelPaused),
      ...(Array.isArray(body?.confirmedPausedJobIds) ? { confirmedPausedJobIds: body.confirmedPausedJobIds } : {}),
      ...(Array.isArray(body?.confirmedPausedJobs) ? { confirmedPausedJobs: body.confirmedPausedJobs } : {}),
      redoSalt: typeof body?.redoSalt === 'string' ? body.redoSalt : null,
      ranges: normalizePlanRanges(body?.ranges),
      reuse: typeof body?.reuse === 'boolean' ? body.reuse : null,
      gatewayFor,
      registry,
      signal: request.signal,
    })
    invalidateAudioDiffCache(id)
    return { ...result, jobs: (result.jobs ?? []).map(jobSummary) }
  })
  route('chapter/resume', 'GET', async (_request, params) => {
    const row = await library.chapterResume(params.get('id'))
    if (!row) throw new Error('CHAPTER_NOT_FOUND')
    return row
  })
  route('chapter/save', 'POST', async (request, _params, body) => {
    const text = checkedText(body.text)
    if (!body.id) return library.manual(titleOf(body.title, firstTitle(text)), text, body.book ?? undefined)
    idOf(body.id)
    const current = await library.chapterHeader(body.id)
    if (!current) throw new Error('CHAPTER_NOT_FOUND')
    try {
      await production.save({ id: body.id, base: { rev: body.rev, rolesRev: current.rolesRev,
        editorialResultJob: body.baseEditorialResultJob === undefined ? current.editorialResultJob : body.baseEditorialResultJob },
        patch: { text, title: body.title, editorial: body.editorial } }, request.signal, true)
      return library.chapter(body.id)
    }
    catch (error) {
      if (error.message === 'VERSION_CONFLICT') error.current = await library.chapter(body.id)
      throw error
    }
  })

  // Moves a book to the latest automatic voice rule (only on the user's confirmation).
  route('book/voice-rule', 'POST', (_request, _params, body) => library.setVoiceRule(body?.book, body?.rule, body?.baseRolesRev))
  route('book/preferences', 'POST', async (_request, _params, body) => {
    const book = idOf(body?.book)
    let defaultEngine
    if (Object.hasOwn(body ?? {}, 'defaultEngine')) {
      if (body.defaultEngine === null || body.defaultEngine === '') {
        defaultEngine = null
      } else if (typeof body.defaultEngine === 'string' && body.defaultEngine.trim()) {
        const currentSettings = (await library.settings?.())?.values ?? null
        const candidate = body.defaultEngine.trim()
        if (!registry.isKnownEngine(candidate, currentSettings)) throw new Error('INVALID_INPUT')
        defaultEngine = candidate
      } else {
        throw new Error('INVALID_INPUT')
      }
    }
    const editorialProvider = Object.hasOwn(body ?? {}, 'editorialProvider') ? body.editorialProvider : undefined
    const saved = await library.setBookPreferences({ book, ...(defaultEngine !== undefined ? { defaultEngine } : {}), ...(editorialProvider !== undefined ? { editorialProvider } : {}) })
    if (defaultEngine !== undefined) invalidateAudioDiffCache()
    return saved
  })
  route('book/roles/merge', 'POST', async (_request, _params, body) => {
    const book = idOf(body?.book)
    const sourceId = idOf(body?.sourceId)
    const targetId = idOf(body?.targetId)
    if (sourceId === targetId) throw new Error('INVALID_INPUT')
    const merged = await library.mergeRolesPair(book, sourceId, targetId)
    invalidateAudioDiffCache()
    return { ok: true, ...merged, roles: await library.roles(book) }
  })
  route('chapter/speaker-review', 'POST', async (request, _params, body) => {
    if (body?.confirmed !== true) throw new Error('CONFIRMATION_REQUIRED')
    const chapterId = idOf(body?.chapter)
    const chapter = await library.chapter(chapterId)
    if (!chapter) throw new Error('CHAPTER_NOT_FOUND')
    if ((body?.baseRev !== undefined && body.baseRev !== chapter.rev)
      || (body?.baseRolesRev !== undefined && body.baseRolesRev !== chapter.rolesRev)) {
      throw new Error('VERSION_CONFLICT')
    }
    if (chapter.editorial?.version !== 3 || !Array.isArray(chapter.editorial?.lines) || !chapter.editorial.lines.length) {
      throw new Error('INVALID_INPUT')
    }
    const gw = await gatewayFor(undefined, request.signal)
    const status = laivoxStatusView(gw)
    if (status.features?.aiEditorial !== true) throw new Error('DSH_AI_DISABLED')
    if (status.aiPack?.held || (!status.aiAllowed && status.denyCode === 'REFUND_PENDING')) throw new Error('LAIVOX_AI_REFUND_PENDING')
    const allowed = status.aiAllowed || status.aiPackAvailable || Boolean(status.aiPack?.active && !status.aiPack?.held)
    if (!allowed) throw new Error('DSH_AI_QUOTA_REQUIRED')
    const roles = await library.roles(chapter.book)
    const startIndex = Number.isInteger(body?.startIndex) && body.startIndex >= 0 ? body.startIndex : 0
    const review = await createCloudEditorialProvider(gw.client).reviewSpeakers({ chapter, roles, startIndex }, { signal: request.signal })
    return { ok: true, rev: chapter.rev, rolesRev: chapter.rolesRev, ...review }
  })
  const cleanVoicesPatch = (raw, settings) => {
    const cleaned = {}
    for (const [k, v] of Object.entries(raw ?? {})) {
      if (k === 'locked') {
        if (typeof v !== 'boolean') throw new Error('INVALID_INPUT')
        cleaned.locked = v
      } else if (k === 'override') {
        if (v === null) cleaned.override = null
        else if (v && typeof v === 'object' && registry.isKnownEngine(v.engine, settings) && typeof v.voiceId === 'string' && v.voiceId.trim()) {
          cleaned.override = { engine: v.engine, voiceId: v.voiceId.trim() }
        } else throw new Error('INVALID_INPUT')
      } else if (k === 'autoBindings') {
        if (v === null) cleaned.autoBindings = null
        else if (v && typeof v === 'object' && !Array.isArray(v)) cleaned.autoBindings = v
        else throw new Error('INVALID_INPUT')
      } else if (v === '' && isEngineVoiceKey(k) && (registry.isKnownEngine(k, settings) || isCustomEngineId(k))) {
        cleaned[k] = ''
      } else if (isEngineVoiceKey(k) && registry.isKnownEngine(k, settings) && typeof v === 'string') {
        cleaned[k] = v
      } else {
        throw new Error('INVALID_INPUT')
      }
    }
    return cleaned
  }
  route('book/reading-voice/save', 'POST', async (request, _params, body) => {
    const settings = (await library.settings?.())?.values ?? null
    const book = idOf(body?.book)
    const chapter = body?.chapter ? idOf(body.chapter) : null
    if (!body?.voices || typeof body.voices !== 'object' || Array.isArray(body.voices)) throw new Error('INVALID_INPUT')
    const voices = cleanVoicesPatch(body.voices, settings)
    const opId = typeof body?.operationId === 'string' && body.operationId.trim() ? body.operationId.trim() : null
    const receipt = opId ? {
      id: opId,
      kind: 'book-reading-voice-save',
      digest: createHash('sha256').update(JSON.stringify({ book, voices, seq: body?.seq ?? null })).digest('hex'),
    } : undefined
    const res = await library.saveReadingVoice({
      book,
      chapter,
      baseRolesRev: Number.isSafeInteger(body?.baseRolesRev) ? body.baseRolesRev : undefined,
      voices,
      seq: Number.isSafeInteger(body?.seq) ? body.seq : null,
      allowCancelPaused: parseSaveAllowCancelPaused(body?.allowCancelPaused),
      ...(Array.isArray(body?.confirmedPausedJobIds) ? { confirmedPausedJobIds: body.confirmedPausedJobIds } : {}),
      ...(Array.isArray(body?.confirmedPausedJobs) ? { confirmedPausedJobs: body.confirmedPausedJobs } : {}),
      ...(receipt ? { receipt } : {}),
    })
    invalidateAudioDiffCache()
    if (chapter) {
      const impact = await buildRoleImpact({ ...res, id: chapter, targetKind: 'reading' }, request.signal)
      return { ...res, impact }
    }
    return res
  })
  route('role/impact', 'POST', async (request, _params, body) => {
    const chapter = body?.chapter ? idOf(body.chapter) : null
    const book = body?.book ? idOf(body.book) : null
    if (!chapter && !book) throw new Error('INVALID_INPUT')
    const affectedChapterIds = Array.isArray(body?.affectedChapterIds)
      ? body.affectedChapterIds.filter(cid => typeof cid === 'string' && cid.trim())
      : []
    const changedRoleNames = Array.isArray(body?.changedRoleNames)
      ? body.changedRoleNames.filter(name => typeof name === 'string' && name.trim())
      : []
    const mode = body?.mode === 'reading' || body?.mode === 'multi' ? body.mode : null
    const engine = typeof body?.engine === 'string' && body.engine.trim() ? body.engine.trim() : null
    return buildRoleImpact({
      id: chapter,
      book,
      affectedChapterIds,
      changedRoleNames,
      mode,
      engine,
      targetKind: mode === 'reading' ? 'reading' : null,
    }, request.signal, { skipInvalidate: true })
  })
  route('role/save', 'POST', async (request, _params, body) => {
    const settings = (await library.settings?.())?.values ?? null
    const isReadingTarget = body?.target?.kind === 'reading' || body?.targetKind === 'reading'
    const hasOverride = Object.hasOwn(body ?? {}, 'override')
    const hasLocked = Object.hasOwn(body ?? {}, 'locked')
    if (hasLocked) {
      if (typeof body.locked !== 'boolean') throw new Error('INVALID_INPUT')
    } else if (hasOverride) {
      if (body.override !== null) {
        if (!body.override || typeof body.override !== 'object' || !registry.isKnownEngine(body.override.engine, settings)
          || typeof body.override.voiceId !== 'string' || !body.override.voiceId.trim()) {
          throw new Error('INVALID_INPUT')
        }
      }
    } else if (!registry.isKnownEngine(body.engine, settings)) {
      throw new Error('INVALID_INPUT')
    }
    idOf(body.chapter)
    const row = await library.chapterHeader(body.chapter)
    if (!row) throw new Error('CHAPTER_NOT_FOUND')
    const base = body.base && typeof body.base === 'object'
      ? { rev: body.base.rev, rolesRev: body.base.rolesRev, editorialResultJob: body.base.editorialResultJob ?? null }
      : row
    const voicesPatch = hasLocked
      ? { locked: body.locked }
      : hasOverride
        ? (() => {
            const patch = { override: body.override === null ? null : { engine: body.override.engine, voiceId: body.override.voiceId.trim() } }
            if (Array.isArray(body.clearLegacyEngines)) {
              for (const eng of body.clearLegacyEngines.slice(0, 16)) {
                if (typeof eng === 'string' && isEngineVoiceKey(eng)
                  && (registry.isKnownEngine(eng, settings) || isCustomEngineId(eng))) {
                  patch[eng] = ''
                }
              }
            }
            return patch
          })()
        : { [body.engine]: body.voice }
    if (isReadingTarget) {
      const res = await library.saveReadingVoice({
        book: row.book,
        chapter: body.chapter,
        baseRolesRev: Number.isSafeInteger(base?.rolesRev) ? base.rolesRev : undefined,
        voices: voicesPatch,
        allowCancelPaused: parseSaveAllowCancelPaused(body?.allowCancelPaused),
        ...(Array.isArray(body?.confirmedPausedJobIds) ? { confirmedPausedJobIds: body.confirmedPausedJobIds } : {}),
        ...(Array.isArray(body?.confirmedPausedJobs) ? { confirmedPausedJobs: body.confirmedPausedJobs } : {}),
      })
      invalidateAudioDiffCache()
      const impact = await buildRoleImpact({ ...res, id: body.chapter, targetKind: 'reading' }, request.signal)
      return { ...res, impact }
    }
    const forceRefresh = body?.forceRefresh === true
    if (forceRefresh && typeof gatewayFor === 'function') {
      try {
        const gw = await gatewayFor(undefined, request.signal)
        if (gw) await laivoxCatalog(gw, request.signal, { refresh: true })
      } catch {}
    }
    const explicitSaveMode = body?.mode === 'reading' || body?.mode === 'multi'
      ? body.mode
      : (body.role !== 'narrator' ? 'multi' : undefined)
    const result = await production.save({ id: body.chapter, base,
      patch: { roles: [{ id: body.role, voices: voicesPatch }] },
      allowCancelPaused: parseSaveAllowCancelPaused(body?.allowCancelPaused),
      ...(Array.isArray(body?.confirmedPausedJobIds) ? { confirmedPausedJobIds: body.confirmedPausedJobIds } : {}),
      ...(Array.isArray(body?.confirmedPausedJobs) ? { confirmedPausedJobs: body.confirmedPausedJobs } : {}) }, request.signal, true, explicitSaveMode ? { mode: explicitSaveMode } : null)
    if (!result?.impact) invalidateAudioDiffCache()
    if (forceRefresh && !result?.impact && typeof library.markRoleRefreshDirty === 'function') {
      const marked = await library.markRoleRefreshDirty({ book: row.book, roleId: body.role })
      const impact = await buildRoleImpact({
        id: body.chapter,
        ...(explicitSaveMode ? { mode: explicitSaveMode } : {}),
        affectedChapterIds: marked?.affectedChapterIds ?? [],
        changedRoleNames: marked?.roleName ? [marked.roleName] : [body.role],
      }, request.signal)
      return { ...result, affectedChapterIds: marked?.affectedChapterIds ?? [], changedRoleNames: impact.changedRoleNames, impact }
    }
    return result
  })
  route('role/save-book', 'POST', async (_request, _params, body) => {
    const settings = (await library.settings?.())?.values ?? null
    const book = idOf(body?.book)
    if (!Array.isArray(body?.roles) || !body.roles.length || body.roles.length > 500) {
      throw new Error('INVALID_INPUT')
    }
    const rolePatches = body.roles.map(item => {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id) throw new Error('INVALID_INPUT')
      if (!item.voices || typeof item.voices !== 'object' || Array.isArray(item.voices)) throw new Error('INVALID_INPUT')
      return { id: item.id, voices: cleanVoicesPatch(item.voices, settings) }
    })
    const opId = typeof body?.operationId === 'string' && body.operationId.trim() ? body.operationId.trim() : null
    const receipt = opId ? {
      id: opId,
      kind: 'role-save-book',
      digest: createHash('sha256').update(JSON.stringify({ book, roles: rolePatches, seq: body?.seq ?? null })).digest('hex'),
    } : undefined
    const res = await library.saveRoleBook({
      book,
      baseRolesRev: Number.isSafeInteger(body?.baseRolesRev) ? body.baseRolesRev : undefined,
      roles: rolePatches,
      seq: Number.isSafeInteger(body?.seq) ? body.seq : null,
      allowCancelPaused: parseSaveAllowCancelPaused(body?.allowCancelPaused),
      ...(Array.isArray(body?.confirmedPausedJobIds) ? { confirmedPausedJobIds: body.confirmedPausedJobIds } : {}),
      ...(Array.isArray(body?.confirmedPausedJobs) ? { confirmedPausedJobs: body.confirmedPausedJobs } : {}),
      ...(receipt ? { receipt } : {}),
    })
    invalidateAudioDiffCache()
    return res
  })
  route('role/save-batch', 'POST', async (request, _params, body) => {
    const settings = (await library.settings?.())?.values ?? null
    idOf(body?.chapter)
    if (!Array.isArray(body?.roles) || !body.roles.length || body.roles.length > 500) {
      throw new Error('INVALID_INPUT')
    }
    const row = await library.chapterHeader(body.chapter)
    if (!row) throw new Error('CHAPTER_NOT_FOUND')
    const base = body.base && typeof body.base === 'object'
      ? { rev: body.base.rev, rolesRev: body.base.rolesRev, editorialResultJob: body.base.editorialResultJob ?? null }
      : row
    const rolePatches = body.roles.map(item => {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id) throw new Error('INVALID_INPUT')
      if (!item.voices || typeof item.voices !== 'object' || Array.isArray(item.voices)) throw new Error('INVALID_INPUT')
      return { id: item.id, voices: cleanVoicesPatch(item.voices, settings) }
    })
    const batchSaveMode = body?.mode === 'reading' || body?.mode === 'multi'
      ? body.mode
      : (rolePatches.some(item => item.id !== 'narrator') ? 'multi' : undefined)
    const result = await production.save({
      id: body.chapter,
      base,
      patch: { roles: rolePatches },
      allowCancelPaused: parseSaveAllowCancelPaused(body?.allowCancelPaused),
      ...(Array.isArray(body?.confirmedPausedJobIds) ? { confirmedPausedJobIds: body.confirmedPausedJobIds } : {}),
      ...(Array.isArray(body?.confirmedPausedJobs) ? { confirmedPausedJobs: body.confirmedPausedJobs } : {}),
    }, request.signal, true, batchSaveMode ? { mode: batchSaveMode } : null)
    if (!result?.impact) invalidateAudioDiffCache()
    return result
  })
  route('import/upload', 'POST', (request, params) => {
    if (Number(request.headers.get('content-length')) > IMPORT_LIMIT) throw new Error('IMPORT_TOO_LARGE')
    return imports.stage(params.get('name') ?? '', request.body, null, request.signal)
  }, true)
  route('import/preview', 'GET', (request, params) => imports.preview(params.get('id'), session(params.get('session')),
    { settled: params.get('settled') === '1', signal: request.signal }))
  // Delivered files: what a file card's action route points at, then the import.
  route('deliverable/describe', 'GET', (request, params) => deliverables.describe(params.get('url') ?? '', request.signal, session(params.get('session'))))
  route('deliverable/import', 'POST', (request, _params, body) => deliverables.stage(body.url, request.signal, session(body?.session)))
  // Draft, published or gone: the import cards under a reply follow this.
  route('import/state', 'GET', (_request, params) => imports.state(params.get('id') ?? '', session(params.get('session'))))
  route('import/context', 'GET', (_request, params) => {
    const offset = params.get('offset')
    if (!offset || !/^\d+$/u.test(offset)) throw new Error('INVALID_CHAPTER_BOUNDARY')
    return imports.context(params.get('id'), session(params.get('session')), Number(offset))
  })
  route('import/chapter-preview', 'GET', (_request, params) => {
    const offset = params.get('offset')
    if (!offset || !/^\d+$/u.test(offset)) throw new Error('INVALID_CHAPTER_BOUNDARY')
    const rawMax = params.get('maxChars')
    const maxChars = rawMax && /^\d+$/u.test(rawMax) ? Number(rawMax) : 500
    return imports.chapterPreview(params.get('id'), session(params.get('session')), Number(offset), maxChars)
  })
  route('import/action', 'POST', async (request, _params, body) => {
    idOf(body?.id)
    const owner = session(body.session)
    if (body.action === 'discard') return imports.discard(body.id, owner)
    if (body.action === 'publish') {
      if (body.appendToBook !== undefined && body.appendToBook !== null && (typeof body.appendToBook !== 'string' || !body.appendToBook.trim())) throw new Error('INVALID_INPUT')
      return imports.publish(body.id, owner, body.chapters, body.duplicate, body.revision, typeof body.appendToBook === 'string' ? body.appendToBook.trim() : undefined)
    }
    if (body.action === 'reparse') return imports.reparse(body.id, owner, body, request.signal)
    if (body.action === 'analyze') return imports.analyze(body.id, owner, body.selection, request.signal)
    if (body.action === 'cut') return imports.changeCut(body.id, owner, body)
    if (body.action === 'rename-book') return imports.renameBook(body.id, owner, body)
    if (body.action === 'rename-chapter') return imports.renameChapter(body.id, owner, body)
    if (body.action === 'toggle-exclude') return imports.toggleExclude(body.id, owner, body)
    if (body.action === 'split-by-chars') return imports.splitByChars(body.id, owner, body)
    throw new Error('INVALID_INPUT')
  })

  route('jobs', 'GET', async () => (await library.jobs()).map(jobSummary))
  route('jobs/page', 'GET', async (_request, params) => {
    const state = params.get('state')
    if (state && !['running','queued','paused','partial','completed','cancelled'].includes(state)) throw new Error('INVALID_INPUT')
    const rawCheck = params.get('checkChapters')
    const checkChapters = rawCheck
      ? rawCheck.split(',').map(item => item.trim()).filter(Boolean).slice(0, 200)
      : null
    const page = await library.jobsPage({ book: params.get('book'), chapter: params.get('chapter'), state, offset: offset(params),
      limit: params.get('countsOnly') === '1' ? 0 : undefined, checkChapters })
    return { ...page, jobs: page.jobs.map(jobSummary) }
  })
  route('jobs/item', 'GET', async (_request, params) => {
    const job = await library.job(params.get('id'))
    if (!job) throw new Error('JOB_NOT_FOUND')
    const summary = jobSummary(job)
    if (Array.isArray(job.progress?.attempts)) summary.attempts = job.progress.attempts
    return summary
  })
  route('jobs/prepare', 'POST', (request, _params, body) => jobs.prepare(body.chapters, body, request.signal))
  route('jobs/action', 'POST', async (request, _params, body) => {
    if (body.action === 'start') {
      if (body.replacement === true) {
        const res = await jobs.enqueueReplacement(body.chapters, {
          ...body,
          ...(Object.hasOwn(body, 'allowCancelPaused') ? { allowCancelPaused: parseSaveAllowCancelPaused(body.allowCancelPaused) } : {}),
        }, request.signal)
        if (res?.chapter) invalidateAudioDiffCache(res.chapter)
        const summarizedJobs = await Promise.all((res?.jobs ?? []).map(async row => {
          const summary = jobSummary(row)
          summary.waitingOnAi = (row?.state === 'queued' && typeof jobs?.waitingOnAiFor === 'function')
            ? await jobs.waitingOnAiFor(row)
            : null
          return summary
        }))
        return {
          ok: true,
          replacement: true,
          replay: Boolean(res?.replay),
          chapter: res?.chapter ?? null,
          jobId: res?.jobId ?? summarizedJobs[0]?.id ?? null,
          rev: res?.rev ?? null,
          rolesRev: res?.rolesRev ?? null,
          playbackRev: res?.playbackRev ?? null,
          audioClearedAt: res?.audioClearedAt ?? null,
          adopted: res?.adopted ?? null,
          clearedAudioCount: res?.clearedAudioCount ?? 0,
          clearedTakesCount: res?.clearedTakesCount ?? 0,
          autoCancelledPausedJobIds: res?.autoCancelledPausedJobIds ?? [],
          autoCancelledPausedCount: res?.autoCancelledPausedCount ?? 0,
          jobs: summarizedJobs,
        }
      }
      const started = await jobs.enqueue(body.chapters, body, request.signal)
      for (const item of started ?? []) if (item?.chapter) invalidateAudioDiffCache(item.chapter)
      return Promise.all((started ?? []).map(async row => {
        const summary = jobSummary(row)
        summary.waitingOnAi = (row?.state === 'queued' && typeof jobs?.waitingOnAiFor === 'function')
          ? await jobs.waitingOnAiFor(row)
          : null
        return summary
      }))
    }
    if (body.action === 'cancel-waiting-ai') {
      const waitingJobId = idOf(body?.waitingJobId)
      const targetJobId = idOf(body?.targetJobId)
      const runToken = idOf(body?.runToken)
      if (typeof jobs?.cancelWaitingAi !== 'function') throw new Error('JOB_STATE_CHANGED')
      const res = await jobs.cancelWaitingAi({ waitingJobId, targetJobId, runToken })
      invalidateAudioDiffCache()
      return res
    }
    if (body.action === 'focus') {
      // Synthesize from this part next; a no-op unless the job is running now.
      idOf(body.id)
      if (!Number.isSafeInteger(body.n) || body.n < 0) throw new Error('INVALID_INPUT')
      return { focused: jobs.focus(body.id, body.n) }
    }
    if (body.action === 'include') {
      idOf(body.id)
      const hasRange = Number.isSafeInteger(body.start) && Number.isSafeInteger(body.end) && body.end > body.start
      const hasIds = Array.isArray(body.partIds) && body.partIds.length > 0 && body.partIds.length <= 200
        && body.partIds.every(id => Number.isSafeInteger(id) && id >= 0)
      if (!hasRange && !hasIds) throw new Error('INVALID_INPUT')
      return { included: await jobs.include(body.id, body.start, body.end, body.partIds, body) }
    }
    if (body.action === 'bulk-preview') {
      const ids = await jobs.bulkTargets(body.mode, body.scope)
      return { ids, jobs: await library.bulkJobFacts(ids) }
    }
    if (body.action === 'bulk') {
      const res = await jobs.bulk(body.mode, body.scope, body.ids, body.blockingJobs)
      invalidateAudioDiffCache()
      return res
    }
    if (body.action === 'clear-audio') {
      if (body.chapter != null) idOf(body.chapter)
      if ((typeof body.chapter === 'string') === (typeof body.book === 'string')) throw new Error('INVALID_INPUT')
      const res = await media.clear(body)
      for (const cid of res?.clearedChapterIds ?? (body.chapter ? [body.chapter] : [])) {
        invalidateAudioDiffCache(cid)
      }
      return res
    }
    if (body.action === 'retry-engine') {
      const res = await jobs.action(idOf(body?.id), 'retry-engine', undefined, undefined, { ...body, engine: body?.engine }, request.signal)
      if (res?.chapter) invalidateAudioDiffCache(res.chapter)
      return jobSummary(res)
    }
    if (body.action === 'fill-edge') {
      const res = await jobs.action(idOf(body?.id), 'fill-edge', undefined, undefined, { ...body, engine: body?.engine }, request.signal)
      if (res?.chapter) invalidateAudioDiffCache(res.chapter)
      return jobSummary(res)
    }
    if (body.action === 'resolve-uncertain') {
      const res = await jobs.action(idOf(body?.id), 'resolve-uncertain', undefined, undefined, body, request.signal)
      invalidateAudioDiffCache()
      return res
    }
    const res = await jobs.action(idOf(body?.id), body.action, body.action === 'resume' ? body.start : undefined, undefined, body, request.signal)
    if (res?.chapter) invalidateAudioDiffCache(res.chapter)
    return jobSummary(res)
  })
  route('playback/save', 'POST', async (_request, _params, { chapter, n, offset, rate, volume, job, bookmark, bookmarkOnly, expectedRevision, start }) => {
    const onlyBookmark = bookmarkOnly === true
    const rateValid = (onlyBookmark && rate === undefined) || (Number.isFinite(rate) && rate >= 0.5 && rate <= 2.5)
    const volumeValid = (onlyBookmark && volume === undefined) || (Number.isFinite(volume) && volume >= 0 && volume <= 1)
    if (typeof chapter !== 'string' || !Number.isInteger(n) || n < 0 || !Number.isFinite(offset) || offset < 0
      || !rateValid || !volumeValid || typeof job !== 'string'
      || (start !== undefined && (!Number.isSafeInteger(start) || start < 0))
      || (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0))) throw new Error('INVALID_INPUT')
    const jobRow = await library.job(job)
    if (jobRow?.chapter !== chapter) throw new Error('JOB_NOT_FOUND')
    const chHeader = await library.chapterHeader?.(chapter)
    const chPlayback = typeof chHeader?.playback === 'string'
      ? (() => { try { return JSON.parse(chHeader.playback) } catch { return null } })()
      : (chHeader?.playback ?? null)
    if (!isJobAfterAudioClear(jobRow, resolveAudioClearedAt(chPlayback))) throw new Error('JOB_NOT_FOUND')
    const readyKeys = new Set(((await library.audioKeys?.(chapter)) ?? []).map(item => item.key))
    const hasLivePart = (jobRow.progress?.parts ?? []).some(part => part?.key && readyKeys.has(part.key))
    if (!hasLivePart) throw new Error('JOB_NOT_FOUND')
    const bookmarkObj = { n, offset, job, ...(Number.isSafeInteger(start) ? { start } : {}) }
    const patch = onlyBookmark
      ? { at: Date.now(), bookmark: bookmarkObj }
      : { n, offset, rate, volume, job, at: Date.now(), ...(Number.isSafeInteger(start) ? { start } : {}), ...(bookmark === true ? { bookmark: bookmarkObj } : {}) }
    const saved = await library.playback(chapter, patch, expectedRevision)
    // Listening to a conversation reading restarts its retention period. Best
    // effort: a failure here must not fail the position save.
    try { await library.touchSnippet(chapter) } catch (error) { ctx.logger?.warn?.('LaiVox could not mark a reading as listened: ' + (error?.message ?? error)) }
    return saved
  })

  // 对话音频: list, rename, save to shelf, delete; retention preview.
  route('snippets', 'GET', (_request, params) => snippets.list(offset(params)))
  route('snippets/expiring', 'GET', (_request, params) => snippets.expiring(params.get('retention')))
  route('snippets/action', 'POST', (_request, _params, body) => {
    if (body.action === 'rename') return snippets.rename(body.book, body.title)
    if (body.action === 'adopt') return snippets.adopt(body.book, body.title)
    if (body.action === 'delete') return snippets.remove(body.book)
    if (body.action === 'delete-all') return snippets.removeAll()
    throw new Error('INVALID_INPUT')
  })
  // Audio from earlier versions of a chapter: measure, then remove on request.
  route('storage/stale-audio', 'GET', () => library.staleAudio(false, media.busyBooks()))
  route('chapter/takes', 'GET', async (_request, params) => {
    const chapter = idOf(params.get('chapter'))
    const key = typeof params.get('key') === 'string' ? params.get('key') : ''
    if (!key) throw new Error('INVALID_INPUT')
    const base = await library.listTakes({ chapter, key })
    const rawPartId = params.get('partId')
    if (rawPartId !== null && rawPartId !== '') {
      if (!/^\d+$/u.test(rawPartId)) throw new Error('INVALID_INPUT')
      const voiceHistory = typeof library.listPartAudioHistory === 'function'
        ? await library.listPartAudioHistory({ chapter, partId: Number(rawPartId), currentKey: key })
        : []
      return { ...base, voiceHistory }
    }
    return base
  })
  route('chapter/takes/activate', 'POST', async (_request, _params, body) => {
    const chapter = idOf(body?.chapter)
    const key = typeof body?.key === 'string' && body.key ? body.key : null
    const takeId = idOf(body?.takeId)
    if (!key || !Number.isSafeInteger(body?.expectedRev) || body.expectedRev < 0) throw new Error('INVALID_INPUT')
    const activated = await library.activateTake({ chapter, key, takeId, expectedRev: body.expectedRev })
    invalidateAudioDiffCache(chapter)
    return activated
  })
  route('chapter/takes/delete', 'POST', (_request, _params, body) => {
    const chapter = idOf(body?.chapter)
    const key = typeof body?.key === 'string' && body.key ? body.key : null
    const takeId = idOf(body?.takeId)
    if (!key) throw new Error('INVALID_INPUT')
    return library.deleteTake({ chapter, key, takeId })
  })
  route('chapter/auto-cast', 'POST', (request, _params, body) => production.autoCast(body ?? {}, request.signal))
  route('chapter/switch-mode', 'POST', async (_request, _params, body) => {
    const chapterId = idOf(body?.id)
    if (!['reading', 'multi'].includes(body?.mode)) throw new Error('INVALID_INPUT')
    const switched = await library.switchPlaybackMode(chapterId, body.mode, {
      expectedRevision: body.expectedRevision,
      jobId: body.jobId ?? null,
      switchId: body.switchId == null ? null : idOf(body.switchId),
      position: body.position ?? null,
    })
    invalidateAudioDiffCache(chapterId)
    return switched
  })
  route('chapter/pin-playback', 'POST', async (_request, _params, body) => {
    const chapter = idOf(body?.chapter)
    const unpin = body?.unpin === true
    const jobId = unpin
      ? (typeof body?.jobId === 'string' && body.jobId ? body.jobId : null)
      : idOf(body?.jobId)
    const res = await library.pinChapterPlayback({
      chapter,
      jobId,
      unpin,
      expectedPlaybackRev: Number.isSafeInteger(body?.expectedPlaybackRev) ? body.expectedPlaybackRev : null,
      switchId: body.switchId == null ? null : idOf(body.switchId),
      position: body?.position ?? null,
    })
    invalidateAudioDiffCache(chapter)
    return res
  })
  route('chapter/marks', 'GET', (_request, params) => library.listReviewMarks(idOf(params.get('chapter'))))
  route('chapter/marks/toggle', 'POST', async (_request, _params, body) => {
    const chapter = idOf(body?.chapter)
    let lineId = body?.lineId
    const hasAnchorHint = Boolean(body?.fingerprint || (typeof body?.text === 'string' && body.text.trim()) || Number.isSafeInteger(body?.rev))
    if (hasAnchorHint && body?.forceLineId !== true) {
      const detail = await library.chapter(chapter)
      const lines = detail?.editorial?.version === 3 && Array.isArray(detail.editorial.lines) ? detail.editorial.lines : null
      if (detail && lines) {
        const resolved = resolveScriptAnchor({
          lineId,
          start: Number.isFinite(body?.start) ? body.start : undefined,
          end: Number.isFinite(body?.end) ? body.end : undefined,
          text: typeof body?.text === 'string' ? body.text : '',
          fingerprint: typeof body?.fingerprint === 'string' ? body.fingerprint : '',
        }, lines)
        if (resolved.ambiguous) {
          return {
            ok: false,
            ambiguous: true,
            ambiguousCandidates: resolved.candidates.map(c => ({
              id: c.id,
              roleId: c.roleId,
              start: c.start,
              end: c.end,
              text: String(c.content ?? c.source ?? '').slice(0, 60),
            })),
          }
        }
        if (resolved.match) lineId = resolved.match.id
        else if (Number.isSafeInteger(body?.rev) && body.rev !== detail.rev) {
          return { ok: false, notFound: true }
        }
      }
    }
    return library.toggleReviewMark({
      chapter,
      lineId,
      marked: body?.marked,
      note: body?.note,
    })
  })
  route('quick/list', 'GET', (_request, params) => {
    const off = offset(params)
    const rawLimit = Number.parseInt(params.get('limit'), 10)
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(100, rawLimit) : 40
    return library.listQuickTakes({ offset: off, limit })
  })
  route('quick/synthesize', 'POST', (request, _params, body) => quick.synthesize(body ?? {}, request.signal))
  route('quick/start', 'POST', (request, _params, body) => quick.start(body ?? {}, request.signal))
  route('quick/status', 'GET', (_request, params) => quick.status(params.get('id')))
  route('quick/pending', 'GET', () => quick.pending())
  route('quick/recover', 'POST', (_request, _params, body) => quick.recover(idOf(body?.id)))
  route('quick/dismiss', 'POST', (_request, _params, body) => quick.dismiss(idOf(body?.id ?? body?.operationId)))
  route('quick/pin', 'POST', (_request, _params, body) => library.pinQuickTake({ id: idOf(body?.id), pinned: Boolean(body?.pinned) }))
  route('quick/delete', 'POST', (_request, _params, body) => library.deleteQuickTake(idOf(body?.id)))
  route('quick/promote', 'POST', (_request, _params, body) => library.promoteQuickTake({
    id: idOf(body?.id),
    book: typeof body?.book === 'string' ? body.book : null,
    bookTitle: typeof body?.bookTitle === 'string' ? body.bookTitle : '',
    chapterTitle: typeof body?.chapterTitle === 'string' ? body.chapterTitle : '',
  }))
  route('voices/preview-custom', 'POST', async (request, _params, body) => {
    const wav = await voicePreview.previewCustom(body ?? {}, request.signal)
    return new Response(wav, { headers: { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store', 'X-Preview-Source': body?.engine === 'edge' ? 'synthesized' : 'synthesized' } })
  })
  route('storage/stale-audio/clear', 'POST', async () => {
    const preview = await library.staleAudio(false, [], { listBooks: true })
    let bytes = 0
    let chapters = 0
    let skipped = preview.skipped ?? 0
    const seen = new Set()
    for (const book of preview.books ?? []) {
      if (seen.has(book)) continue
      seen.add(book)
      try {
        const part = await media.guardBook(book, () => library.staleAudio(true, [], { onlyBook: book }))
        bytes += part.bytes
        chapters += part.chapters
        skipped += part.skipped
      } catch (error) {
        if (error?.message !== 'BOOK_EXPORTING') throw error
        const held = await library.staleAudio(false, [], { onlyBook: book })
        skipped += held.chapters
      }
    }
    invalidateAudioDiffCache()
    return { bytes, chapters, skipped }
  })
  // Instant speech: accept a text, then serve its parts as MP3.
  route('speech/start', 'POST', (_request, _params, body) => speech.start({ text: body.text, voice: body.voice ?? undefined, session: session(body.session) || null, owner: typeof body.owner === 'string' ? body.owner : undefined }))
  route('speech/claim', 'POST', (_request, _params, body) => speech.claim(body.speechId, body.page))
  route('speech/part', 'GET', async (request, params) => {
    const audio = await speech.part(params.get('id') ?? '', Number(params.get('n')), request.signal)
    return new Response(audio, { headers: { 'Content-Type': 'audio/mpeg' } })
  })
  route('speech/cancel', 'POST', (_request, _params, body) => speech.cancel(String(body.speechId ?? '')))
  route('speech/warm', 'POST', async (_request, _params, body) => { await speech.warmFor(body.text); return { ok: true } })
  route('session', 'GET', async (_request, params) => {
    const id = session(params.get('id'))
    if (!id) throw new Error('SESSION_REQUIRED')
    const board = await library.sessionBoard(id)
    return {
      jobs: board.jobs.map(sessionJob), latest: board.latest ? sessionJob(board.latest) : null, overflow: board.overflow,
      // Summaries only: a command proposal can carry a long text, and this is
      // polled every couple of seconds. The text comes from proposal/state.
      proposals: (await library.proposals(id)).map(({ id: key, ...payload }) => proposalView({ id: key, payload })),
      imports: await library.imports(id),
      // The newest instant speech started in this session (tool cards the page did not see arrive).
      speech: speech?.latest(id) ?? null,
    }
  })
  route('proposal/state', 'GET', async (_request, params) => {
    const owner = session(params.get('session'))
    if (!owner) throw new Error('SESSION_REQUIRED')
    const row = await library.proposalState(params.get('id') ?? '', owner)
    if (!row) throw new Error('PROPOSAL_NOT_FOUND')
    return proposalView(row, true)
  })
  route('proposal/action', 'POST', async (_request, _params, body) => {
    const id = session(body.session)
    if (!id) throw new Error('SESSION_REQUIRED')
    if (body.action === 'dismiss') return library.dismissProposal(idOf(body?.id), id)
    if (body.action === 'preview') return chat.preview(idOf(body?.id), id, body.options ?? {}, _request.signal)
    if (body.action === 'confirm') {
      const result = await chat.confirm(idOf(body?.id), id, body.options)
      if (result?.kind === 'script_patch' || result?.kind === 'lexicon_patch' || result?.kind === 'add_chapters' || result?.kind === 'add_note') return result
      return jobSummary(result)
    }
    throw new Error('INVALID_INPUT')
  })
}
