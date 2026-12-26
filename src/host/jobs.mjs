import { createHash, randomUUID } from 'node:crypto'
import { isCustomEngineId } from '../domain/engine-caps.mjs'
import { resolveEngineLabel, resolveRoleVoice } from '../domain/role-voice-resolve.mjs'
import { deriveCastReviewState } from '../domain/cast-review.mjs'
import {
  applyNormalizedChoicesToRoles,
  applyServerRolePatchesReadonly,
  buildServerCandidateRolePatches,
  computeFinalTargetStateDigest,
  computeNormalizedDraftHash,
  computeReplacementConfigDigest,
  normalizeCandidateDraftChoices,
  stableCanonicalJson,
} from '../domain/candidate-projection.mjs'
import { resolveCandidatePreview } from './candidate-preview.mjs'
import {
  channelKeyFor,
  classifyEngineError,
  createChannelBreaker,
  noteChannelFaultPart,
  upsertChannelFault,
} from '../domain/channel-faults.mjs'
import { LAIVOX_DEFAULT_NARRATOR, LAIVOX_PREFERENCE, normalizeGender, narratorDefaultFor, ROLE_AGES } from '../domain/voice-assignment.mjs'
import { roleNameKey } from '../domain/production.mjs'
import { setTimeout as delay } from 'node:timers/promises'
import { edgeVoices } from './edge.mjs'
import { scriptVariant } from './text.mjs'
import { SEGMENT_VERSION_CAST } from '../domain/segment.mjs'
import { chooseVoices, editorialSignature, plainSegments, reopenGappedWindows, resolvePluginModel } from './editorial.mjs'
import { allowedPartIds, allowedRanges, chapterRolesInScope, effectiveEnginesForChapter, mergeRanges, partCovered, planComplete, resolveMixedCatalogs, speechParts, toSynthesisParts } from './plan.mjs'
import { invalidateAudioDiffCache } from './audio-diff-cache.mjs'
import { checkExpectedImpact, diffChapterAudio } from './audio-plan.mjs'
import { coversChapter, keepAccepted, planPrefix } from './cast-pipeline.mjs'
import { buildCastReview, classifyRoleOrigin, summarizeByEngine } from './cast-review.mjs'
import { coversFullChapterText, isIndependentFullRedo, normalizePlanRanges, normalizeRedoSalt, resolveRedoSalt } from './redo-salt.mjs'
import { projectVoiceRoles } from '../domain/book-voice-config.mjs'
import { synthesizePart } from './synthesis.mjs'
import { prepareStoredAudio } from './stored-audio.mjs'
import { receiptFor } from './production.mjs'
import { AI_PLAN_VERSION, chapterFingerprint, optionSnapshot, samePlan, selectionSnapshot, signAiPlan, verifyAiPlan } from './ai-plan.mjs'
import { CAST_WINDOW, CLEAN_WINDOW, extractWindowChars } from '../domain/ai.mjs'
import { EXTRACT_SCRIPT } from '../domain/script-lines.mjs'
import { castSegmentsFor, packEstimateGroups } from '../domain/ai-batch.mjs'
import { assertLaivoxVoices, classifyLaivox, createDefaultRegistry, laivoxCatalog, laivoxStatusView, laivoxUsage, LAIVOX_TRANSIENT_CODES, laivoxPauseInfo } from './engines/index.mjs'
import { assertTermsAccepted, CURRENT_TERMS_VERSION, EDITORIAL_PROVIDER_CLOUD, normalizeEditorialProvider, resolveGenerationOptions } from '../domain/workflow.mjs'
import { buildCostPlan, claimCostIntent, collectPlanEngines, costFingerprint, engineCostIdentity, confirmationRequiredError, verifyCostConfirmation } from './cost-plan.mjs'
import { computeReadingCacheKey, narratorVoiceFingerprint } from './reading-cache.mjs'

const purposeNames = new Set(['generate', 'clean', 'cast'])
const modes = new Set(['reading', 'multi'])
const AI_PROTECTED_STAGES = new Set(['cleaning', 'metadata', 'scripting'])
const DETAIL_LIMIT = 600
const CLAIM_RETRY_MIN = 250
const CLAIM_RETRY_MAX = 10_000

function isExplicitPureSynthesisJob(job) {
  if (!job) return false
  const spec = job.spec ?? {}
  const progress = job.progress ?? {}
  if (progress.aiDispatch) return false
  if (progress.partsOpen === true) return false
  if (spec.purpose && spec.purpose !== 'generate') return false
  if (progress.stage === 'synthesizing') return true
  if (!progress.stage && !spec.clean && !spec.cast) return true
  return false
}

function isProtectedAiJob(job) {
  if (!job) return false
  return !isExplicitPureSynthesisJob(job)
}

// Expected failures carry a short `detail` (for example the edge worker's
// stderr). Keep one line so it can be persisted and shown without layout jumps.
function failureDetail(error) {
  const value = typeof error?.detail === 'string' ? error.detail.replace(/\s+/gu, ' ').trim() : ''
  return value ? value.slice(0, DETAIL_LIMIT) : null
}

function rangeAlreadyAuthorized(job, start, end, partIds) {
  const spec = job?.spec ?? {}
  const progress = job?.progress ?? {}
  const scoped = Boolean(spec.only || spec.ranges?.length || spec.partIds?.length || progress.ranges?.length || progress.partIds?.length)
  if (!scoped) return true
  if (Array.isArray(partIds) && partIds.length) {
    const allowed = new Set([...(spec.partIds ?? []), ...(progress.partIds ?? [])])
    if (partIds.every(id => allowed.has(id))) return true
  }
  if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && end > start) {
    const ranges = mergeRanges([
      ...(spec.only ? [spec.only] : []),
      ...(spec.ranges ?? []),
      ...(progress.ranges ?? []),
    ])
    if (ranges.some(range => start >= range.start && end <= range.end)) return true
  }
  return false
}

// The failing paragraph is independent from the engine's stderr detail.
function failurePart(error) {
  const part = error?.part
  if (!part) return null
  const n = Number.isInteger(part.n) && part.n >= 0 ? part.n : null
  const text = typeof part.text === 'string' ? part.text.replace(/\s+/gu, ' ').trim().slice(0, 80) : ''
  return n === null && !text ? null : { n, text }
}

// Two Edge parts in flight: enough to hide worker start-up and network latency
// while staying gentle with the online service. Set to 1 to go back to serial.
export const EDGE_CONCURRENCY = 2

// A paused Edge job retries itself before asking the user. The waits grow so a
// short outage heals quietly while a long one still ends up paused. Only these
// failures are retried: content and configuration errors never heal by waiting.
export const EDGE_AUTO_RESUME_WAITS = [15_000, 60_000, 300_000]
const EDGE_TRANSIENT = new Set(['EDGE_UNAVAILABLE', 'EDGE_TIMEOUT', 'EDGE_EMPTY_AUDIO', 'EDGE_WORKER_START_FAILED'])

// A LaiVox part that fails transiently (busy, unreachable) after its own retries
// goes back to the queue instead of pausing the chapter, as long as the run made
// progress within this window; past it the job pauses as before.
export const LAIVOX_TRANSIENT_WINDOW = 5 * 60_000
// Taking a requeued part again waits at least this long (or the gateway's Retry-After).
const REQUEUE_COOLDOWN = 3000
// Several task ids learned close together are saved in one checkpoint.
const TASK_SAVE_DELAY = 1000
// LaiVox multi-role production synthesizes each cast batch while the next one is
// written. false goes back to scripting the whole chapter first (rollback).
export const CAST_SYNTHESIS_OVERLAP = true
// false stops a new job from reusing request ids the gateway already accepted
// for this chapter. Default keeps them, so cancelling and starting again does
// not pay twice for the same sentence.
const INHERIT_ACCEPTED = true
// A lower bound on a LaiVox part's stored size. Used only to refuse a submit
// that could not be stored; under-estimating never blocks a part that fits.
const LAIVOX_BYTES_PER_CHAR = 4000

function retakeWriteId(job, part) {
  return createHash('sha256').update(`${job.id}\n${part.key}\n${part.requestId ?? ''}`).digest('hex').slice(0, 32)
}

function retakeStored(row, part) {
  return Boolean(row) && part.retake === true && row.writeId && row.writeId === part.localWriteId
}

function hasMixedEngineSetup(roles, mainEngine, mode, opts = {}) {
  if (mode !== 'multi') return false
  return effectiveEnginesForChapter(roles, mainEngine, mode, opts).size > 1
}

const FALLBACK_LAIVOX_CATALOG = Object.freeze(
  [...new Set(Object.values(LAIVOX_PREFERENCE).flat(2).concat([LAIVOX_DEFAULT_NARRATOR.voiceId]))]
    .map(id => ({ id, name: id, usable: true })),
)

export function createJobQueue({ library, editorial, llm, gatewayFor, errorCode, logger, synthesize = synthesizePart, edgeConcurrency = EDGE_CONCURRENCY, autoResumeWaits = EDGE_AUTO_RESUME_WAITS, transientWindow = LAIVOX_TRANSIENT_WINDOW, registry = createDefaultRegistry() }) {
  let guardBookExport = async (_book, run) => run()
  let guardScopeExport = null
  let isScopeBusyCheck = () => false
  let mediaEvict = null
  let flight
  let dispatcher
  let claiming
  let controlChain = Promise.resolve()
  const clearBooks = new Set()
  const clearChapters = new Set()
  let closed = false
  let wake = false
  let claimRetry
  let claimRetryDelay = CLAIM_RETRY_MIN

  function enqueueControl(task) {
    const run = controlChain.then(task, task)
    controlChain = run.then(() => {}, () => {})
    return run
  }

  function currentQueueSkip() {
    return { books: [...clearBooks], chapters: [...clearChapters] }
  }

  async function peekHigherFor(jobPriority) {
    if (!Number.isFinite(jobPriority)) return null
    const skip = currentQueueSkip()
    if (typeof library.peekNextQueued === 'function') {
      const head = await library.peekNextQueued(skip)
      return head && Number.isFinite(head.priority) && head.priority > jobPriority ? head : null
    }
    if (typeof library.hasHigherQueued === 'function') {
      const has = await library.hasHigherQueued(jobPriority, skip)
      return has ? { id: null, priority: jobPriority + 1 } : null
    }
    return null
  }

  async function reconcileYieldWait() {
    return enqueueControl(async () => {
      const active = flight
      if (!active || active.committing || active.controller.signal.aborted || !active.yieldRequested) return
      const higher = await peekHigherFor(active.job.priority)
      if (flight !== active || active.committing || active.controller.signal.aborted) return
      if (!higher) {
        active.yieldRequested = false
        if (active.job.progress?.yieldWait) {
          delete active.job.progress.yieldWait
          await library.checkpoint(active.job.id, 'running', active.job.progress).catch(() => {})
        }
        active.onYieldCleared?.()
      }
    }).catch(() => {})
  }
  // Automatic retries per job. The attempt count outlives a re-queue so a
  // flapping service cannot loop forever; a user action or a completed run
  // forgets it. Keeping it in memory means a plugin restart simply leaves the
  // job paused for the user instead of resuming with a stale deadline.
  const autoResume = new Map()
  // 'open' while lanes can still claim; 'closed' once this run has left the loop.
  const synthesisByJob = new Map()
  // Where the listener wants synthesis to continue, for the running job only.
  const focusByJob = new Map()

  function clearAutoResumeTimer(record) {
    if (!record?.timer) return
    clearTimeout(record.timer)
    record.timer = undefined
  }

  function forgetAutoResume(id) {
    const record = autoResume.get(id)
    if (!record) return
    clearAutoResumeTimer(record)
    autoResume.delete(id)
  }

  // Decide (and stamp) the schedule before the checkpoint so the queue page can
  // show it, then let the caller arm the timer once the row is really paused.
  function hasUncertain(job) {
    return job?.progress?.error === 'UNCERTAIN_RESULT' || Boolean(job?.progress?.uncertain)
      || Boolean(job?.progress?.parts?.some(part => part?.uncertain))
  }

  function planAutoResume(job, state) {
    const id = job.id
    const record = autoResume.get(id)
    const attempt = record?.attempt ?? 0
    // A model call was dispatched and its batch is not saved. The provider may
    // already have accepted it, so a synthesis retry must not send it again.
    if (state === 'paused' && (job.progress?.aiDispatch || hasUncertain(job))) {
      forgetAutoResume(id)
      delete job.progress.autoResume
      return null
    }
    // Edge outages and LaiVox busy/unreachable spells heal by waiting; quota, key,
    // membership and content problems never do and wait for the user.
    // A LaiVox job being finished with Edge also heals from Edge outages; neither
    // retry ever calls LaiVox for parts already switched to Edge.
    if (state === 'paused' && (job.progress?.errorEngine ?? job.spec.engine) === 'laivox' && job.progress.laivoxPause?.kind === 'held') {
      const until = Number(job.progress.laivoxPause.until) || Date.now()
      const wait = Math.max(0, until + 5000 - Date.now())
      job.progress.autoResume = { attempt: 1, at: Date.now() + wait }
      return { attempt: 1, wait, error: job.progress.error }
    }
    const failedEngine = job.progress?.errorEngine ?? job.spec.engine
    const transient = failedEngine === 'edge' ? EDGE_TRANSIENT : failedEngine === 'laivox'
      ? (job.progress.fill ? new Set([...LAIVOX_TRANSIENT_CODES, ...EDGE_TRANSIENT]) : LAIVOX_TRANSIENT_CODES) : null
    const resumable = state === 'paused' && Boolean(transient?.has(job.progress.error)) && attempt < autoResumeWaits.length
    if (!resumable) {
      forgetAutoResume(id)
      delete job.progress.autoResume
      return null
    }
    const wait = autoResumeWaits[attempt]
    job.progress.autoResume = { attempt: attempt + 1, at: Date.now() + wait }
    return { attempt: attempt + 1, wait, error: job.progress.error }
  }

  function scheduleAutoResume(job, plan) {
    if (closed) return
    const timer = setTimeout(() => { void resumeQuietly(job.id, plan.error) }, plan.wait)
    timer.unref?.()
    autoResume.set(job.id, { attempt: plan.attempt, error: plan.error, timer })
  }

  async function resumeQuietly(id, error) {
    const record = autoResume.get(id)
    if (record) record.timer = undefined
    if (closed) return
    let row
    try { row = await library.job(id) } catch { return }
    // The user may have paused, cancelled or resumed meanwhile, and a newer run
    // may already have failed with another code.
    if (closed || !row || row.state !== 'paused' || row.progress.error !== error || hasUncertain(row)) return
    try {
      // Keep the original priority: an automatic retry must never preempt the
      // job the user started in the meantime.
      await library.transition(id, 'paused', 'queued')
    } catch { return }
    kick()
  }

  async function normalize(input, resolvedSelection) {
    const purpose = input.purpose ?? 'generate'
    const engine = input.engine ?? 'edge'
    const settings = (await library.settings?.())?.values ?? null
    if (!registry.isKnownEngine(engine, settings) || !purposeNames.has(purpose)) throw new Error('INVALID_INPUT')
    if (input.mode !== undefined && !modes.has(input.mode)) throw new Error('INVALID_INPUT')
    const clean = purpose === 'clean' || input.clean === true
    const cast = purpose === 'cast' || input.cast === true
    const spec = { engine, purpose, clean, cast, reuse: input.reuse === true, ...(input.mode === undefined ? {} : { mode: input.mode }) }
    if (clean || cast) spec.selection = resolvedSelection ?? await resolvePluginModel(llm, input.selection)
    return spec
  }

  // Rewrites the waiting parts of a paused or partial job as Edge parts. A part
  // LaiVox already accepted (it has a task, so it is paid for) keeps LaiVox while
  // the gateway is reachable. Custom failed parts can also fall back to Edge.
  async function fillWithEdge(chapter, progress, gatewayReachable, targetEngine = null, redoSalt = null) {
    const ready = new Set((await library.audioKeys(chapter.id)).map(item => item.key))
    const targets = progress.parts.flatMap((part, index) => {
      if (ready.has(part.key) || part.engine === 'edge') return []
      if (targetEngine && (part.engine ?? 'laivox') !== targetEngine) return []
      if (!part.taskId || !gatewayReachable || Boolean(part.error)) return [index]
      return []
    })
    if (!targets.length) return
    // One Edge plan for the whole chapter keeps each role on one voice.
    const variant = progress.parts.find(part => part.variant)?.variant ?? scriptVariant(chapter.text)
    const settings = (await library.settings?.())?.values ?? null
    const manifests = registry.manifestMap(settings)
    const lexiconRules = (await library.listEffectiveLexicon?.(chapter.book)) ?? []
    const rawRoles = await library.roles(chapter.book)
    const edgeRoles = rawRoles.map(role => (role?.voices?.override
      ? { ...role, voices: { ...role.voices, override: null } }
      : role))
    const edge = chooseVoices(progress.parts, edgeRoles, edgeVoices, 'edge', variant, {
      version: progress.segmentVersion,
      rule: chapter.voiceRule,
      manifests,
      lexiconRules,
      trimSilence: Boolean(settings?.audioDsp?.trimSilence),
      redoSalt: normalizeRedoSalt(redoSalt),
    })
    for (const index of targets) {
      const part = progress.parts[index]
      part.primary = { engine: part.engine ?? 'laivox', voiceId: part.voiceId, key: part.key }
      part.engine = 'edge'
      part.voiceId = edge[index].voiceId
      part.key = edge[index].key
      delete part.error
      delete part.requestId; delete part.taskId; delete part.resubmits; delete part.voiceRevision
    }
    if (targetEngine) {
      if (progress.engineErrors) {
        delete progress.engineErrors[targetEngine]
        if (!Object.keys(progress.engineErrors).length) delete progress.engineErrors
      }
      if (Array.isArray(progress.channelFaults)) {
        progress.channelFaults = progress.channelFaults.filter(item => item?.engine !== targetEngine)
        if (!progress.channelFaults.length) delete progress.channelFaults
      }
    } else {
      delete progress.engineErrors
      delete progress.channelFaults
    }
  }

  // Existing accepted tasks can be downloaded, but old tasks missing a
  // durable authorization cannot originate new paid work.
  const supportsGrants = Boolean(library.jobGrants && library.operationGrant)
  async function authorizedFor(id) {
    if (!supportsGrants) return null
    for (const grant of (await library.jobGrants(id)).reverse()) {
      const operation = await library.operationGrant(grant.operationId)
      if (Array.isArray(operation?.scope?.authorizedEngines)) {
        return operation.termsVersion === CURRENT_TERMS_VERSION ? operation.scope : null
      }
    }
    return null
  }

  async function execute(job, signal) {
    assertTermsAccepted(await library.settings())
    if (hasUncertain(job)) throw new Error('UNCERTAIN_RESULT')
    const chapter = await library.chapter(job.chapter)
    const { spec, progress } = job
    if (chapter.rev !== job.rev) throw new Error('VERSION_CONFLICT')
    if (supportsGrants && (spec.clean || spec.cast) &&
        (!progress.stage || ['cleaning', 'metadata', 'scripting'].includes(progress.stage))) {
      const authorization = await authorizedFor(job.id)
      if (!authorization) throw new Error('CONFIRMATION_REQUIRED')
      if (normalizeEditorialProvider(spec.editorialProvider) === EDITORIAL_PROVIDER_CLOUD) {
        const gw = await gatewayFor(progress.account ?? undefined, signal)
        const identity = engineCostIdentity('laivox', null, gw?.account ?? null, gw?.credentialFingerprint ?? null).identity
        if (authorization.cloudIdentity !== identity) throw new Error('MODEL_PLAN_STALE')
        progress.cloudAuthorizedIdentity = identity
        if (gw?.account) progress.account = gw.account
      }
    }
    const retryTarget = typeof progress.retryEngine === 'string' && progress.retryEngine ? progress.retryEngine : null
    const fillTargetEngineEarly = typeof progress.fill === 'object' ? (progress.fill?.engine || null) : null
    const clearScopeEngine = retryTarget || fillTargetEngineEarly
    delete progress.retryEngine
    progress.error = null
    progress.pauseReason = null
    progress.errorDetail = null
    progress.errorPart = null
    delete progress.partial
    delete progress.partialMissing
    if (clearScopeEngine) {
      if (progress.engineErrors && typeof progress.engineErrors === 'object') {
        delete progress.engineErrors[clearScopeEngine]
        if (!Object.keys(progress.engineErrors).length) delete progress.engineErrors
      }
      if (Array.isArray(progress.channelFaults)) {
        progress.channelFaults = progress.channelFaults.filter(item => item?.engine !== clearScopeEngine)
        if (!progress.channelFaults.length) delete progress.channelFaults
      }
      for (const p of progress.parts ?? []) {
        if ((p?.engine ?? spec.engine) === clearScopeEngine && p?.error) delete p.error
      }
      if (clearScopeEngine === 'laivox') delete progress.laivoxPause
    } else {
      delete progress.engineErrors
      delete progress.channelFaults
      for (const p of progress.parts ?? []) if (p?.error) delete p.error
      delete progress.laivoxPause
    }
    delete progress.autoResume
    const save = () => library.checkpoint(job.id, 'running', progress)
    signal.throwIfAborted()
    if (!progress.stage) {
      const isCloudInit = normalizeEditorialProvider(spec.editorialProvider) === EDITORIAL_PROVIDER_CLOUD
      progress.stage = spec.clean ? 'cleaning'
        : (spec.cast && isCloudInit && !progress.cloudMetaDone) ? 'metadata'
        : spec.cast ? 'scripting'
        : 'synthesizing'
      progress.stageStartedAt = Date.now()
      if (progress.stage === 'metadata') progress.cloudPhase = 'connecting'
      await save()
    }
    if (flight?.job.id === job.id && flight.yieldRequested) {
      await beforeNextModel(job, signal)
    }
    const bookRolesEarly = spec.purpose === 'generate' ? await library.roles(chapter.book) : []
    const scopedRolesEarly = spec.purpose === 'generate' ? chapterRolesInScope(bookRolesEarly, chapter) : []
    const usedEnginesEarly = spec.purpose === 'generate'
      ? effectiveEnginesForChapter(scopedRolesEarly, spec.engine, spec.mode, { hasUncast: Boolean(spec.cast), readingVoices: chapter.readingVoices ?? null })
      : new Set()
    const needsLaivox = retryTarget ? retryTarget === 'laivox' : usedEnginesEarly.has('laivox')
    const mixedEarly = usedEnginesEarly.size > 1
    const brokenEngines = new Map()
    const earlyEngineErrors = new Map()
    if (clearScopeEngine && progress.engineErrors) {
      for (const [eng, code] of Object.entries(progress.engineErrors)) {
        if (eng !== clearScopeEngine && typeof code === 'string' && code) brokenEngines.set(eng, code)
      }
    }
    let gateway
    if (spec.purpose === 'generate' && needsLaivox) {
      try { gateway = await gatewayFor(progress.account ?? spec.laivoxNarratorDefault?.account, signal) }
      catch (error) {
        if (signal.aborted) throw error
        if ((mixedEarly || spec.engine !== 'laivox') && !progress.fill) {
          const code = errorCode(error)
          brokenEngines.set('laivox', code)
          earlyEngineErrors.set('laivox', error)
          progress.engineErrors = { ...(progress.engineErrors ?? {}), laivox: code }
          gateway = undefined
        } else {
          // Finishing with Edge was chosen because LaiVox is unavailable: go on without it.
          if (!progress.fill) throw error
          gateway = undefined
        }
      }
    }
    signal.throwIfAborted()
    if (gateway) {
      progress.account = gateway.account
      await save()
    }
    const choice = spec.laivoxNarratorDefault
    const narratorDefault = gateway && (!choice?.account || choice.account === gateway.account) ? choice ?? null : null
    const isCloudEditorial = normalizeEditorialProvider(spec.editorialProvider) === EDITORIAL_PROVIDER_CLOUD
    const legacyCast = Array.isArray(progress.cast) && progress.cast.length > 0 && !['extract-v1', 'segment-id-v4'].includes(progress.script)
    if (!legacyCast && !progress.parts?.length && !progress.script && (spec.mode === 'multi' || (spec.purpose === 'cast' && spec.mode === 'reading'))) {
      if (EXTRACT_SCRIPT && !isCloudEditorial && spec.cast) {
        progress.script = 'segment-id-v4'
        progress.speakText = 'extract-v1'
        progress.segmentVersion = SEGMENT_VERSION_CAST
        await save()
      } else if (EXTRACT_SCRIPT && (spec.cast || chapter.editorial?.version === 3)) {
        progress.script = 'extract-v1'
        progress.speakText = 'extract-v1'
        progress.segmentVersion = 3
        await save()
      }
    }
    if ((progress.script === 'extract-v1' || progress.script === 'segment-id-v4') && progress.gaps?.length) progress.partsOpen = true
    const hasLockedToKeep = spec.unlockLockedLines !== true && Array.isArray(chapter.editorial?.lines) && chapter.editorial.lines.some(line => line?.manualLocked === true)
    const allowOverlap = !spec.castReviewPolicy && spec.autoConfirmed !== true && spec.allowOverlap !== false
    if (CAST_SYNTHESIS_OVERLAP && allowOverlap && !hasLockedToKeep && normalizeEditorialProvider(spec.editorialProvider) !== EDITORIAL_PROVIDER_CLOUD
      && spec.purpose === 'generate' && spec.cast && spec.engine === 'laivox' && gateway && !mixedEarly
      && !spec.only && !spec.ranges?.length && !spec.partIds?.length && !progress.ranges?.length && !progress.partIds?.length && !progress.fill && !planComplete(progress)) {
      await overlapCastAndSynthesis({ job, chapter, gateway, narratorDefault, save, signal })
      if ((await library.revision(job.chapter)) !== job.rev) throw new Error('VERSION_CONFLICT')
      return
    }
    if (!planComplete(progress)) {
      const prepared = await editorial.prepare(chapter, job, save, signal, { beforeNext: () => beforeNextModel(job, signal) })
      signal.throwIfAborted()
      if (spec.purpose !== 'generate') {
        if (!spec.candidateMode && spec.presetId && library.applyPresetRolesForActiveJob) {
          await library.applyPresetRolesForActiveJob({ presetId: spec.presetId, book: chapter.book })
        }
        if (progress.gaps?.length) {
          progress.partsOpen = true
          const error = new Error('MODEL_CAST_INCOMPLETE')
          error.detail = progress.gaps[0].preview || '剧本还有缺口'
          await save()
          throw error
        }
        delete progress.partsOpen
        return
      }
      if (!spec.candidateMode && spec.presetId && library.applyPresetRolesForActiveJob) {
        await library.applyPresetRolesForActiveJob({ presetId: spec.presetId, book: chapter.book })
      }
      if (progress.gaps?.length) {
        progress.partsOpen = true
        const error = new Error('MODEL_CAST_INCOMPLETE')
        error.detail = progress.gaps[0].preview || '剧本存在较大缺口'
        await save()
        throw error
      }
      await beforeNextModel(job, signal)
      signal.throwIfAborted()
      // Dividers and parts with nothing to pronounce never reach the engine; Edge
      // answers them with an empty stream, which used to pause the whole chapter.
      // Single-narrator reading ignores the cast, including any voice direction
      // left by an earlier multi-role script. speechParts keeps that order.
      const rawBookRoles = await library.roles(chapter.book)
      const bookRoles = spec.mode === 'reading' && chapter.readingVoices != null
        ? projectVoiceRoles({ mode: 'reading', roles: rawBookRoles, readingVoices: chapter.readingVoices })
        : rawBookRoles
      if (!progress.parts?.length && progress.script !== 'extract-v1' && progress.script !== 'segment-id-v4') progress.speakText = 'role-prefix-v1'
      const shaped = speechParts(prepared, spec, { speakText: progress.speakText, roles: bookRoles })
      progress.skipped = shaped.skipped
      if (!shaped.parts.length) throw new Error('CHAPTER_EMPTY')
      const variant = scriptVariant(chapter.text)
      // A LaiVox job finished with Edge before LaiVox ever planned it uses Edge voices throughout.
      const settings = (await library.settings?.())?.values ?? null
      const edgePlan = spec.engine === 'edge' || (progress.fill && !gateway && spec.engine === 'laivox')
      const planEngine = edgePlan ? 'edge' : spec.engine
      const catalog = planEngine === 'edge'
        ? edgeVoices
        : planEngine === 'laivox'
          ? (gateway ? await laivoxCatalog(gateway, signal) : FALLBACK_LAIVOX_CATALOG)
          : await registry.resolveCatalog(planEngine, { settings, roles: bookRoles, signal })
      const manifests = registry.manifestMap(settings)
      const mixed = await resolveMixedCatalogs({
        engine: planEngine,
        mode: spec.mode,
        roles: bookRoles,
        readingVoices: chapter.readingVoices ?? null,
        chapter,
        prepared,
        settings,
        registry,
        gateway: brokenEngines.has('laivox') ? null : gateway,
        primaryCatalog: catalog,
        signal,
        brokenEngines,
        fallbackLaivoxCatalog: FALLBACK_LAIVOX_CATALOG,
        loadLaivoxCatalog: laivoxCatalog,
      })
      const catalogs = mixed.catalogs
      const lexiconRules = (await library.listEffectiveLexicon?.(chapter.book)) ?? []
      const ready = new Set((await library.audioKeys(chapter.id)).map(item => item.key))
      // A partial plan from an overlapped run (finished here because the user chose
      // Edge) may hold parts LaiVox already accepted: they keep their ids. A new
      // job also keeps ids the gateway already accepted for this chapter, but
      // only for parts that still have no audio, and never for a retake.
      const inherited = INHERIT_ACCEPTED && !spec.retake && spec.engine === 'laivox'
        ? (await library.acceptedParts(chapter.id, job.id)).filter(part => !ready.has(part.key)) : []
      const chooseRoles = edgePlan && spec.engine !== 'edge'
        ? bookRoles.map(role => role?.voices?.override?.engine === 'laivox'
            ? { ...role, voices: { ...role.voices, override: null } }
            : role)
        : bookRoles
      progress.parts = keepAccepted(chooseVoices(shaped.parts, chooseRoles, catalog, planEngine, variant,
        { version: progress.segmentVersion, rule: chapter.voiceRule, narratorDefault, manifests, catalogs, lexiconRules, trimSilence: Boolean(settings?.audioDsp?.trimSilence), redoSalt: spec.redoSalt ?? null }), [...inherited, ...(progress.parts ?? [])])
      // 冻结本音轨规划时的角色名称快照，确保后续改名或删除角色不篡改历史音轨显示。
      progress.roleNames = Object.fromEntries(
        [...new Set(progress.parts.map(p => p?.roleId).filter(Boolean))]
          .map(rid => [rid, rid === 'narrator' ? '旁白' : (bookRoles.find(r => r.id === rid)?.name ?? '')])
          .filter(([, name]) => Boolean(name)),
      )
      if (progress.gaps?.length) progress.partsOpen = true
      else delete progress.partsOpen
      if (edgePlan && spec.engine !== 'edge') {
        for (const part of progress.parts) {
          if (!isCustomEngineId(part.engine)) part.engine = 'edge'
        }
      }
    }
    const fillTargetEngine = typeof progress.fill === 'object' ? (progress.fill?.engine || null) : null
    if (progress.fill) await fillWithEdge(chapter, progress, Boolean(gateway) && !brokenEngines.has('laivox'), fillTargetEngine, spec.redoSalt ?? null)
    const activeSerial = flight && flight.job.id === job.id ? flight : null
    if (activeSerial) {
      let serialCheck = await enqueueControl(async () => {
        if (flight !== activeSerial || activeSerial.committing || activeSerial.controller.signal.aborted) return 'aborted'
        if (!activeSerial.yieldRequested) {
          progress.stage = 'synthesizing'
          progress.stageStartedAt = Date.now()
          delete progress.cloudPhase
          return 'synthesizing'
        }
        const higher = await peekHigherFor(job.priority)
        if (flight !== activeSerial || activeSerial.committing || activeSerial.controller.signal.aborted) return 'aborted'
        if (!higher) {
          activeSerial.yieldRequested = false
          delete progress.yieldWait
          progress.stage = 'synthesizing'
          progress.stageStartedAt = Date.now()
          delete progress.cloudPhase
          return 'synthesizing'
        }
        delete progress.yieldWait
        await library.checkpoint(job.id, 'running', progress).catch(() => {})
        if (flight !== activeSerial || activeSerial.committing || activeSerial.controller.signal.aborted) return 'aborted'
        activeSerial.controller.abort(new Error('JOB_SUPERSEDED'))
        return 'aborted'
      })
      if (serialCheck === 'aborted') {
        signal.throwIfAborted()
        throw new Error('JOB_SUPERSEDED')
      }
    } else {
      await beforeNextModel(job, signal)
      signal.throwIfAborted()
      progress.stage = 'synthesizing'
      progress.stageStartedAt = Date.now()
      delete progress.cloudPhase
    }
    if (spec.retake) {
      progress.retakeTotal = progress.parts.filter(part => partCovered(part, spec, progress)).length
      if (!Array.isArray(progress.retaken)) progress.retaken = []
    }
    const ready = new Set((await library.audioKeys(chapter.id)).map(item => item.key))
    if (!spec.retake) {
      const scopedAll = Boolean(spec.only || spec.ranges?.length || spec.partIds?.length)
        ? progress.parts.filter(part => partCovered(part, spec, progress))
        : progress.parts
      const reusedHere = scopedAll.filter(part => ready.has(part.key)).length
      if (!Number.isInteger(progress.reusedCount)) {
        progress.reusedCount = reusedHere
        progress.newTotal = Math.max(0, scopedAll.length - reusedHere)
      }
    }
    await save()
    // A retake redoes the parts of its range that have audio too, each once: a
    // resumed retake skips the parts it already replaced. LaiVox is asked for a
    // new take (is_retry) under a new request id, so it is a new synthesis.
    const retaken = new Set(progress.retaken ?? [])
    const pending = progress.parts.flatMap((part, index) => {
      if (retryTarget && (part.engine ?? spec.engine) !== retryTarget) return []
      if (!retryTarget && fillTargetEngine && part.error && (part.engine ?? spec.engine) !== 'edge') return []
      return spec.retake
        ? (partCovered(part, spec, progress) && !retaken.has(index) ? [[part, index]] : [])
        : (ready.has(part.key) ? [] : [[part, index]])
    })
    for (const [part] of pending) delete part.error
    if (spec.retake) for (const [part] of pending) part.retake = true
    // 防缓存淘汰超额扣费硬闸门：核验待新合成付费字符数 <= approvedNewChars
    const approvedNewChars = (await authorizedFor(job.id))?.approvedNewChars
    if (Number.isSafeInteger(approvedNewChars)) {
      const pendingPaidChars = pending.reduce((sum, [part]) => {
        const eng = part.engine ?? spec.engine
        if (eng === 'edge' || part.taskId) return sum
        return sum + [...String(part.text ?? '')].length
      }, 0)
      if (pendingPaidChars > approvedNewChars) {
        progress.error = 'MODEL_PLAN_STALE'
        progress.errorDetail = `待合成付费字数 (${pendingPaidChars}) 超出已确认增量 (${approvedNewChars})，请重新确认制作单。`
        await save()
        throw new Error('MODEL_PLAN_STALE')
      }
    }
    // 批量自动预算四态预占：调用供应商前按 (jobId, scopeRev) 单事务原子预占
    const parentBatchOp = typeof spec.parentBatchOperationId === 'string' && spec.parentBatchOperationId ? spec.parentBatchOperationId : null
    const scopeRev = Number.isSafeInteger(spec.budgetScopeRev) && spec.budgetScopeRev >= 1 ? spec.budgetScopeRev : 1
    let budgetReserved = false
    if (parentBatchOp && typeof library.reserveBatchBudget === 'function') {
      const engineUsage = {}
      for (const [part] of pending) {
        const eng = part.engine ?? spec.engine
        if (!eng || eng === 'edge' || part.taskId) continue
        engineUsage[eng] = (engineUsage[eng] ?? 0) + [...String(part.text ?? '')].length
      }
      if (Object.keys(engineUsage).length > 0) {
        const reserved = await library.reserveBatchBudget({ parentOperationId: parentBatchOp, jobId: job.id, scopeRev, engineUsage })
        if (!reserved?.ok) {
          progress.error = 'BATCH_BUDGET_EXCEEDED'
          progress.errorDetail = `本地授权预算不足（${reserved?.engine || spec.engine}），本章已转为待单章确认。`
          await save()
          throw new Error('BATCH_BUDGET_EXCEEDED')
        }
        budgetReserved = true
      }
    }
    try {
      await synthesizeParts({ job, chapter, gateway, save, signal, ready, pending, brokenEngines, earlyEngineErrors, retryTarget })
      if (budgetReserved && typeof library.settleBatchBudget === 'function') {
        await library.settleBatchBudget({ parentOperationId: parentBatchOp, jobId: job.id, scopeRev }).catch(() => {})
      }
    } catch (error) {
      if (budgetReserved) {
        const sentAny = pending.some(([part]) => Boolean(part.requestId || part.taskId))
        if (!sentAny && typeof library.releaseBatchBudget === 'function') {
          await library.releaseBatchBudget({ parentOperationId: parentBatchOp, jobId: job.id, scopeRev }).catch(() => {})
        } else if (hasUncertain(job) && typeof library.markBatchBudgetUncertain === 'function') {
          await library.markBatchBudgetUncertain({ parentOperationId: parentBatchOp, jobId: job.id, scopeRev }).catch(() => {})
        }
      }
      throw error
    }
    if (progress.gaps?.length) {
      progress.partsOpen = true
      const error = new Error('MODEL_CAST_INCOMPLETE')
      error.detail = progress.gaps[0].preview || '剧本还有缺口'
      await save()
      throw error
    }
    if ((await library.revision(job.chapter)) !== job.rev) throw new Error('VERSION_CONFLICT')
  }

  // Scripting and synthesis together. Each finished cast batch is planned with the
  // roles as they were when this run started (roles found later are appended, which
  // never moves an earlier role's voice), and its parts join the lanes at once. The
  // plan only grows: a resumed run keeps the parts already planned, with their
  // request and task ids. When the cast is complete the plan must cover the chapter.
  async function overlapCastAndSynthesis({ job, chapter, gateway, narratorDefault, save, signal }) {
    const { spec, progress } = job
    const planSpec = { ...spec, laivoxNarratorDefault: narratorDefault }
    const catalog = await laivoxCatalog(gateway, signal)
    const variant = scriptVariant(chapter.text)
    const settings = (await library.settings?.())?.values ?? null
    const manifests = registry.manifestMap(settings)
    const lexiconRules = (await library.listEffectiveLexicon?.(chapter.book)) ?? []
    const trimSilence = Boolean(settings?.audioDsp?.trimSilence)
    const snapshot = await library.roles(chapter.book)
    const known = new Set(snapshot.map(role => role.id))
    const rolesNow = async () => {
      if (spec.presetId && library.applyPresetRolesForActiveJob) {
        await library.applyPresetRolesForActiveJob({ presetId: spec.presetId, book: chapter.book })
      }
      if (progress.gaps?.length) {
        progress.partsOpen = true
        const error = new Error('MODEL_CAST_INCOMPLETE')
        error.detail = progress.gaps[0].preview || '剧本存在较大缺口'
        await save()
        throw error
      }
      return [...snapshot, ...(await library.roles(chapter.book)).filter(role => !known.has(role.id))]
    }
    progress.parts ??= []
    reopenGappedWindows(progress)
    if (!progress.parts.length && progress.script !== 'extract-v1' && progress.script !== 'segment-id-v4') progress.speakText = 'role-prefix-v1'
    progress.partsOpen = true
    const ready = new Set((await library.audioKeys(chapter.id)).map(item => item.key))
    const inherited = INHERIT_ACCEPTED ? await library.acceptedParts(chapter.id, job.id) : []
    const pending = progress.parts.flatMap((part, index) => ready.has(part.key) ? [] : [[part, index]])
    const activeRef = flight?.job.id === job.id ? flight : null
    const pipeline = new AbortController()
    const scoped = AbortSignal.any([signal, pipeline.signal])
    const controls = {
      wake: () => {},
      isDispatchFrozen: () => Boolean(progress.partsOpen && activeRef?.yieldRequested),
      hasInflight: () => false,
      drainInflight: () => Promise.resolve(),
      onFailure: error => pipeline.abort(error),
    }
    // Every part this run has planned, including ones a later prefix replaced or
    // held back. A part that comes back with the same key keeps its request and
    // task ids, so LaiVox is never asked (and paid) twice for it.
    const seen = [...progress.parts]
    async function extend(prefix, final) {
      const planned = planPrefix(prefix, final, { spec: planSpec, roles: await rolesNow(), catalog, variant, version: progress.segmentVersion, rule: chapter.voiceRule, speakText: progress.speakText, manifests, lexiconRules, trimSilence })
      if (progress.speakText === 'extract-v1') {
        const previous = progress.parts
        const used = new Set()
        const next = []
        const added = []
        for (const part of planned.parts) {
          const same = previous.findIndex((old, index) => !used.has(index) && old.key === part.key && JSON.stringify(old.sourceIds ?? []) === JSON.stringify(part.sourceIds ?? []))
          if (same >= 0) {
            used.add(same)
            next.push(previous[same])
            continue
          }
          const prior = seen.findLast(old => old.key === part.key && (old.requestId || old.taskId))
          if (prior) keepAccepted([part], [prior])
          else {
            if ((part.engine ?? spec.engine) === 'laivox') assertLaivoxVoices([part], catalog)
            keepAccepted([part], inherited.filter(item => !ready.has(item.key)))
          }
          if ((part.engine ?? spec.engine) === 'laivox' && !part.requestId) part.requestId = randomUUID()
          seen.push(part)
          added.push(part)
          next.push(part)
        }
        progress.parts = next
        const at = new Map(next.map((part, index) => [part, index]))
        for (const entry of pending) if (at.has(entry[0])) entry[1] = at.get(entry[0])
        if (added.length || next.length !== previous.length) {
          await save()
          if (added.length) {
            pending.push(...added.map(part => [part, at.get(part)]).filter(([item]) => !ready.has(item.key)))
            if (!Number.isInteger(focusByJob.get(job.id))) {
              const origin = Number.isSafeInteger(progress.aim) ? progress.aim : Number.isSafeInteger(spec.focusStart) ? spec.focusStart : null
              const index = origin === null ? -1 : progress.parts.findIndex(part => part.end > origin)
              if (index >= 0) focusByJob.set(job.id, index)
            }
            controls.wake()
          }
        }
        return planned
      }
      const mismatch = planned.parts.slice(0, progress.parts.length).findIndex((part, index) => part.key !== progress.parts[index].key)
      if (mismatch >= 0) logger?.warn?.('LaiVox job ' + job.id + ' plan differs from the parts already planned at ' + mismatch + '; keeping those')
      const added = planned.parts.slice(progress.parts.length)
      if (added.length) {
        const laivoxAdded = added.filter(part => (part.engine ?? spec.engine) === 'laivox')
        if (laivoxAdded.length) assertLaivoxVoices(laivoxAdded, catalog)
        keepAccepted(added, inherited.filter(part => !ready.has(part.key)))
        for (const part of laivoxAdded) if (!part.requestId) part.requestId = randomUUID()
        const first = progress.parts.length
        progress.parts.push(...added)
        await save()
        pending.push(...added.map((part, offset) => [part, first + offset]).filter(([part]) => !ready.has(part.key)))
        if (!Number.isInteger(focusByJob.get(job.id))) {
          const origin = Number.isSafeInteger(progress.aim) ? progress.aim : Number.isSafeInteger(spec.focusStart) ? spec.focusStart : null
          const index = origin === null ? -1 : progress.parts.findIndex(part => part.end > origin)
          if (index >= 0) focusByJob.set(job.id, index)
        }
        controls.wake()
      }
      return planned
    }
    const synthesis = synthesizeParts({ job, chapter, gateway, save, signal: scoped, ready, pending, open: () => Boolean(progress.partsOpen), controls })
    // A synthesis failure stops the scripting too; its error is the one reported.
    synthesis.catch(error => pipeline.abort(error))
    if (activeRef) {
      activeRef.hasOverlapInflight = () => controls.hasInflight?.() ?? false
      activeRef.drainOverlapInflight = () => controls.drainInflight?.() ?? Promise.resolve()
      activeRef.onYieldCleared = () => controls.wake?.()
    }
    let prepared
    try {
      prepared = await editorial.prepare(chapter, job, save, scoped, { onCastBatch: prefix => extend(prefix, false), beforeNext: () => beforeNextModel(job, scoped) })
      signal.throwIfAborted()
      await beforeNextModel(job, scoped)
      signal.throwIfAborted()
      const final = await extend(prepared, true)
      if (!progress.parts.length) throw new Error('CHAPTER_EMPTY')
      if (!coversChapter(progress.parts, prepared, spec, { speakText: progress.speakText, roles: await rolesNow() })) throw new Error('PLAN_MISMATCH')
      progress.skipped = final.skipped
      await beforeNextModel(job, scoped)
      signal.throwIfAborted()
    } catch (error) {
      const cause = pipeline.signal.aborted ? pipeline.signal.reason : error
      pipeline.abort(cause)
      await synthesis.catch(() => {})
      if (activeRef) {
        activeRef.hasOverlapInflight = undefined
        activeRef.drainOverlapInflight = undefined
        activeRef.onYieldCleared = undefined
      }
      throw cause
    }
    try {
      // 在 enqueueControl 内原子检查让位并同步关闭 partsOpen / 切入 synthesizing，避免 prefer 竞态导致 runChannel 永久冻结
      let overlapTransition = 'synthesizing'
      for (;;) {
        const outcome = await enqueueControl(async () => {
          if (scoped.aborted || (activeRef && (flight !== activeRef || activeRef.committing || activeRef.controller.signal.aborted))) {
            return 'aborted'
          }
          if (!activeRef || !activeRef.yieldRequested) {
            if (!progress.gaps?.length) delete progress.partsOpen
            progress.stage = 'synthesizing'
            progress.stageStartedAt = Date.now()
            delete progress.cloudPhase
            return 'synthesizing'
          }
          const higher = await peekHigherFor(job.priority)
          if (scoped.aborted || flight !== activeRef || activeRef.committing || activeRef.controller.signal.aborted) {
            return 'aborted'
          }
          if (!higher) {
            activeRef.yieldRequested = false
            delete progress.yieldWait
            if (!progress.gaps?.length) delete progress.partsOpen
            progress.stage = 'synthesizing'
            progress.stageStartedAt = Date.now()
            delete progress.cloudPhase
            return 'synthesizing'
          }
          if (controls.hasInflight?.() === true) return 'need-drain'
          delete progress.yieldWait
          await library.checkpoint(job.id, 'running', progress).catch(() => {})
          if (scoped.aborted || flight !== activeRef || activeRef.committing || activeRef.controller.signal.aborted) {
            return 'aborted'
          }
          activeRef.controller.abort(new Error('JOB_SUPERSEDED'))
          return 'aborted'
        })
        if (outcome === 'need-drain') {
          await (controls.drainInflight?.() ?? Promise.resolve())
          continue
        }
        overlapTransition = outcome
        break
      }
      if (overlapTransition === 'aborted') {
        const cause = pipeline.signal.aborted ? pipeline.signal.reason : (signal.reason ?? new Error('JOB_SUPERSEDED'))
        pipeline.abort(cause)
        await synthesis.catch(() => {})
        if (pipeline.signal.aborted) throw pipeline.signal.reason
        signal.throwIfAborted()
        throw new Error('JOB_SUPERSEDED')
      }
      await save()
      controls.wake()
      await synthesis
    } catch (error) {
      pipeline.abort(error)
      await synthesis.catch(() => {})
      throw error
    } finally {
      if (activeRef) {
        activeRef.hasOverlapInflight = undefined
        activeRef.drainOverlapInflight = undefined
        activeRef.onYieldCleared = undefined
      }
    }
    if (progress.gaps?.length) {
      progress.partsOpen = true
      const error = new Error('MODEL_CAST_INCOMPLETE')
      error.detail = progress.gaps[0].preview || '剧本还有缺口'
      await save()
      throw error
    }
  }

  // The synthesis half of a job. pending is a list of [part, index] that may grow
  // while open() is true (scripting still running); controls.wake() tells the
  // lanes about new parts. Mixed chapters isolate each engine into its own pool.
  async function synthesizeParts({ job, chapter, gateway, save, signal, ready, pending, open = () => false, controls = {}, brokenEngines = new Map(), earlyEngineErrors = new Map(), retryTarget = null }) {
    const { spec, progress } = job
    const settings = (await library.settings?.())?.values ?? null
    const authorizedEngines = (await authorizedFor(job.id))?.authorizedEngines ?? null
    const manifests = registry.manifestMap(settings)
    const manifestList = Object.values(manifests ?? {})
    const bookRoles = await library.roles(chapter.book).catch(() => [])
    const rolesById = new Map(bookRoles.map(role => [role.id, role]))
    const roleNameOf = roleId => (!roleId || roleId === 'narrator') ? '旁白' : (rolesById.get(roleId)?.name || roleId)
    const engineLabelOf = eng => resolveEngineLabel(eng, manifestList, { short: false }) || eng
    // Keys stored by a lane in this run. A row that was already on disk is not a new retake.
    const storedThisRun = new Map()
    controls.wake = () => {}
    const distinctEngines = new Set(progress.parts.map(part => part?.primary?.engine ?? part?.engine ?? spec.engine).filter(Boolean))
    const isMixedChapter = (!(progress.fill && !progress.fill.engine) && distinctEngines.size > 1) || (Boolean(retryTarget) && distinctEngines.size > 1)
    const distinctVoicesByEngine = new Map()
    for (const part of progress.parts) {
      const pe = part?.engine ?? spec.engine
      if (!pe || !part?.voiceId) continue
      let set = distinctVoicesByEngine.get(pe)
      if (!set) { set = new Set(); distinctVoicesByEngine.set(pe, set) }
      set.add(part.voiceId)
    }
    const channelBreaker = createChannelBreaker()
    let firstEngineError = null

    function recordFault({ error, eng, part, index, cls }) {
      const pause = eng === 'laivox' ? laivoxPauseInfo(error) : null
      const retryAfter = Number.isSafeInteger(error?.retryAfter) && error.retryAfter > 0 && error.retryAfter <= 86_400
        ? error.retryAfter
        : null
      const channelKey = cls.scope === 'line'
        ? `line:${eng}`
        : cls.scope === 'voice'
          ? channelKeyFor(eng, part?.voiceId || '')
          : channelKeyFor(eng)
      const detail = failureDetail(error)
        || (typeof error?.message === 'string' && !/^[A-Z][A-Z0-9_]+$/u.test(error.message) ? error.message.slice(0, DETAIL_LIMIT) : null)
      progress.channelFaults = upsertChannelFault(progress.channelFaults, {
        channelKey,
        engine: eng,
        label: engineLabelOf(eng),
        scope: cls.scope,
        reason: cls.reason,
        code: cls.code,
        detail,
        voiceId: cls.scope === 'voice' ? (part?.voiceId || null) : null,
        index,
        roleId: part?.roleId,
        roleName: roleNameOf(part?.roleId),
        laivoxPause: pause,
        retryAfter,
      })
      return channelKey
    }

    function markEngineTripped(eng, error, cls) {
      const code = cls.code || errorCode(error)
      brokenEngines.set(eng, code)
      channelBreaker.tripEngine(eng, { code })
      firstEngineError ??= error
      progress.engineErrors = { ...(progress.engineErrors ?? {}), [eng]: code }
      const cKey = channelKeyFor(eng)
      for (const [p, idx] of pending) {
        if ((p.engine ?? spec.engine) !== eng || ready.has(p.key)) continue
        p.error = code
        progress.channelFaults = upsertChannelFault(progress.channelFaults, {
          channelKey: cKey,
          engine: eng,
          label: engineLabelOf(eng),
          scope: 'profile',
          reason: cls.reason,
          code,
          detail: failureDetail(error),
          index: idx,
          roleId: p.roleId,
          roleName: roleNameOf(p.roleId),
          laivoxPause: eng === 'laivox' ? laivoxPauseInfo(error) : null,
          retryAfter: Number.isSafeInteger(error?.retryAfter) && error.retryAfter > 0 && error.retryAfter <= 86_400 ? error.retryAfter : null,
        })
      }
    }

    for (const [earlyEng, earlyCode] of brokenEngines.entries()) {
      if (!earlyEngineErrors.has(earlyEng) && Array.isArray(progress.channelFaults) && progress.channelFaults.some(c => c?.engine === earlyEng)) {
        continue
      }
      const earlyErr = earlyEngineErrors.get(earlyEng) ?? new Error(earlyCode)
      const cls = classifyEngineError(earlyErr, earlyEng)
      markEngineTripped(earlyEng, earlyErr, { ...cls, scope: 'profile', code: earlyCode })
    }

    // A voice deleted, locked or changed since planning pauses the job (or isolates
    // LaiVox in a mixed-engine chapter so healthy engines keep running).
    const laivoxPending = pending.map(([part]) => part).filter(part => (part.engine ?? spec.engine) === 'laivox' && !part.taskId)
    if (!gateway && laivoxPending.length && spec.purpose === 'generate' && !brokenEngines.has('laivox')) {
      try {
        gateway = await gatewayFor(progress.account ?? spec.laivoxNarratorDefault?.account, signal)
        if (gateway) {
          progress.account = gateway.account
          await save()
        }
      } catch (error) {
        if (signal.aborted) throw error
        if ((isMixedChapter || spec.engine !== 'laivox') && !progress.fill) {
          const code = errorCode(error)
          brokenEngines.set('laivox', code)
          progress.engineErrors = { ...(progress.engineErrors ?? {}), laivox: code }
          gateway = undefined
        } else if (!progress.fill) throw error
      }
    }
    if (gateway && !brokenEngines.has('laivox') && laivoxPending.length) {
      try {
        assertLaivoxVoices(laivoxPending, await laivoxCatalog(gateway, signal))
      } catch (voiceErr) {
        if (isMixedChapter && !signal.aborted) {
          const cls = classifyEngineError(voiceErr, 'laivox')
          markEngineTripped('laivox', voiceErr, { ...cls, scope: 'profile' })
        } else {
          throw voiceErr
        }
      }
    }
    const laivoxUsable = Boolean(gateway) && !brokenEngines.has('laivox')
    const hasLaivoxPending = laivoxUsable && (spec.engine === 'laivox'
      ? (pending.length === 0 || pending.some(([part]) => (part.engine ?? spec.engine) === 'laivox'))
      : pending.some(([part]) => (part.engine ?? spec.engine) === 'laivox'))
    const onlyEdgePending = !hasLaivoxPending && pending.every(([part]) => (part.engine ?? spec.engine) === 'edge')
    const activeNonEdgeEngine = pending.map(([part]) => part.engine ?? spec.engine).find(eng => eng && eng !== 'edge' && !brokenEngines.has(eng))
    const manifestConcurrency = Number(registry.getManifest(activeNonEdgeEngine ?? spec.engine, settings)?.capabilities?.recommendedConcurrency) || 2
    const edgeOnly = !hasLaivoxPending
    const lanes = edgeOnly
      ? (onlyEdgePending ? Math.max(1, edgeConcurrency) : Math.min(9, Math.max(1, manifestConcurrency) + 1))
      : 0
    // Every LaiVox part still to submit gets its request id in one save, before any
    // submission: an id is always on disk before the gateway sees it.
    let assigned = false
    for (const part of laivoxPending) if (!part.requestId) { part.requestId = randomUUID(); assigned = true }
    if (assigned) await save()
    const local = new AbortController()
    const scoped = AbortSignal.any([signal, local.signal])
    let failure
    const claimed = new Set()
    // One synthesis per audio key. A second lane that draws the same key waits
    // for the first and keeps its result instead of paying again.
    const inflightKeys = new Map()
    let lastProgress = -Infinity
    const timings = []
    // Task ids are merged into one checkpoint; every other save is written at once
    // and supersedes a pending merge. Closed before the job's final state is written,
    // so a late 'running' checkpoint can never overwrite it.
    let mergeTimer = null
    let mergeWrite = null
    let saverClosed = false
    function saveFor(part) {
      return kind => {
        if (kind !== 'task') {
          clearTimeout(mergeTimer); mergeTimer = null
          return saverClosed ? Promise.resolve() : save()
        }
        lastProgress = Date.now()
        timing(part).accepted = Date.now()
        if (saverClosed || mergeTimer) return Promise.resolve()
        mergeTimer = setTimeout(() => {
          mergeTimer = null
          if (!saverClosed) mergeWrite = save().catch(error => logger?.warn?.('LaiVox job ' + job.id + ' could not save task ids: ' + (error?.message ?? error)))
        }, TASK_SAVE_DELAY)
        mergeTimer.unref?.()
        return Promise.resolve()
      }
    }
    async function closeSaver() {
      saverClosed = true
      clearTimeout(mergeTimer); mergeTimer = null
      await mergeWrite
    }
    const timingOf = new Map()
    const timing = part => { let entry = timingOf.get(part); if (!entry) { entry = {}; timingOf.set(part, entry) } return entry }
    const bounded = Boolean(spec.only || spec.ranges?.length || spec.partIds?.length)
      || (progress.ranges?.length > 0) || (progress.partIds?.length > 0)
    if (!Number.isInteger(focusByJob.get(job.id))) {
      const origin = Number.isSafeInteger(progress.aim) ? progress.aim : Number.isSafeInteger(spec.focusStart) ? spec.focusStart : null
      if (origin !== null) {
        const partIds = allowedPartIds(spec, progress)
        const index = progress.parts.findIndex(part => part.end > origin || (partIds.length > 0 && partCovered(part, { partIds })))
        if (index >= 0) focusByJob.set(job.id, index)
      }
    }
    function permitted(part, targetEngine = null) {
      const partEng = part?.engine ?? spec.engine
      if (part?.skipped === true) return false
      if (targetEngine && partEng !== targetEngine) return false
      if (brokenEngines.has(partEng) || channelBreaker.isPartBlocked(partEng, part?.voiceId)) return false
      if (!bounded) return true
      return partCovered(part, spec, progress)
    }
    const isSiblingAbort = err => err?.siblingAbort === true
      || err?.message === 'SIBLING_FAILED'
      || (local.signal.aborted && local.signal.reason?.siblingAbort === true && (!signal.aborted || (Boolean(failure) && signal.reason === failure)))
    const failWith = error => {
      // The first real error wins; sibling lanes stop on an explicit sentinel
      // abort so they are never misattributed as UNCERTAIN_RESULT.
      if (signal.aborted) return
      if (!failure) {
        failure = error
        local.abort(Object.assign(new Error('SIBLING_FAILED'), { siblingAbort: true, cause: error }))
        controls.onFailure?.(error)
      }
    }

    // Processes one claimed part inside an engine channel. Returns 'ok', 'requeued', or 'isolated'.
    async function runSlot(targetEngine, entry, slot, channelState, engSignal) {
      const [part, index] = entry
      timing(part).claimed = Date.now()
      engSignal.throwIfAborted()
      if ((await library.revision(job.chapter)) !== job.rev) throw new Error('VERSION_CONFLICT')
      const engine = part.engine ?? spec.engine
      if (!part.retake && ready.has(part.key)) return 'ok'
      if (progress.speakText === 'extract-v1' && !progress.parts.includes(part)) return 'ok'
      if (part.downloaded) {
        const existing = await library.audio(chapter.id, part.key)
        if (existing && (!part.retake || retakeStored(existing, part))) {
          if (part.retake) {
            progress.retaken = [...new Set([...(progress.retaken ?? []), index])]
            await save()
          }
          ready.add(part.key)
          return 'ok'
        }
      }
      const earlier = inflightKeys.get(part.key)
      let finishInflight
      let flight
      if (earlier?.requeued) {
        flight = earlier
        flight.requeued = false
        finishInflight = flight.finish
      } else if (earlier) {
        await earlier.promise.catch(() => {})
        if (part.retake) {
          if (storedThisRun.has(part.key)) {
            progress.retaken = [...new Set([...(progress.retaken ?? []), index])]
            await save()
            ready.add(part.key)
            return 'ok'
          }
        } else if (ready.has(part.key)) return 'ok'
        else if (!part.retake) return 'ok'
      }
      if (!flight) {
        flight = { promise: new Promise(resolve => { finishInflight = resolve }), requeued: false, requestId: part.requestId ?? null }
        flight.finish = finishInflight
        inflightKeys.set(part.key, flight)
      }
      let pcm
      try {
        const { used, limit } = await library.space()
        engSignal.throwIfAborted()
        const prior = part.retake ? await library.audioInfo(chapter.id, part.key) : null
        engSignal.throwIfAborted()
        if (!(part.retake && prior?.bytes > 0)) {
          const estimate = engine === 'laivox' && !part.taskId ? LAIVOX_BYTES_PER_CHAR * [...(part.text ?? '')].length : 0
          if ((estimate ? used + estimate > limit : used >= limit)) throw new Error('AUDIO_LIMIT')
        }
        try {
          if (engine === 'laivox' && !gateway && !progress.fill) {
            gateway = await gatewayFor(progress.account ?? spec.laivoxNarratorDefault?.account, engSignal)
            if (gateway) {
              progress.account = gateway.account
              await save()
            }
          }
          if (engine !== 'edge' && !part.taskId && supportsGrants) {
            if (!authorizedEngines) throw new Error('CONFIRMATION_REQUIRED')
            const actual = engineCostIdentity(engine, settings, gateway?.account ?? null, gateway?.credentialFingerprint ?? null)
            if (!authorizedEngines.some(item => samePlan(item, actual))) throw new Error('MODEL_PLAN_STALE')
          }
          const chunkPrefix = () => `${part.key}#p${Number.isSafeInteger(part.pieceIndex) ? part.pieceIndex : 0}#c`
          const checkpoint = {
            async load(chunkIndex) {
              const row = await library.audio(chapter.id, chunkPrefix() + chunkIndex)
              return row?.pcm ?? null
            },
            async saveChunk(chunkIndex, data) {
              const pieceIndex = Number.isSafeInteger(part.pieceIndex) ? part.pieceIndex : 0
              await library.putAudio(chapter.id, job.rev, chunkPrefix() + chunkIndex, { rate: 24000, channels: 1, data })
              part.chunks = [...(part.chunks ?? []).filter(item => item.index !== chunkIndex), { index: chunkIndex, pieceIndex, state: 'done' }]
              await save()
            },
            async markUncertain(error) {
              if (isSiblingAbort(error)) return
              const pieceIndex = Number.isSafeInteger(part.pieceIndex) ? part.pieceIndex : 0
              part.uncertain = { pieceIndex, engine, code: error?.message ?? 'UNCERTAIN_RESULT' }
              progress.uncertain ??= { partId: part.id ?? index, pieceIndex, engine, code: error?.message ?? 'UNCERTAIN_RESULT' }
              await save()
            },
            async commit() {
              const prefix = chunkPrefix()
              const keys = (await library.audioKeys(chapter.id)).filter(item => String(item.key).startsWith(prefix))
              for (const item of keys) await library.deleteAudio(chapter.id, item.key)
              delete part.chunks
              delete part.uncertain
            },
          }
          checkpoint.save = checkpoint.saveChunk
          pcm = await synthesize(engine, part, gateway?.client, saveFor(part), engSignal, { registry, settings, checkpoint })
        } catch (caught) {
          // A sibling lane stopped by failWith must unwind cleanly without
          // polluting part.uncertain or overwriting the primary fault.
          if (isSiblingAbort(caught)) return 'isolated'
          // If this engine channel was tripped by a sibling lane while in-flight (not a parent abort), unwind cleanly.
          if (targetEngine && engSignal.aborted && !scoped.aborted) {
            part.error ??= channelBreaker.getEngineError(engine)?.code ?? 'SERVICE_UNAVAILABLE'
            return 'isolated'
          }
          let error = caught
          if (gateway && caught?.message === 'INVALID_INPUT' && caught?.status === 400) {
            try { assertLaivoxVoices([part], await laivoxCatalog(gateway, engSignal, { refresh: true })) }
            catch (voice) { if (/^LAIVOX_VOICE_/u.test(voice?.message ?? '')) error = voice }
          }
          if (error?.uncertain === true) {
            part.uncertain ??= { engine, code: error.message || 'UNCERTAIN_RESULT' }
            progress.uncertain ??= { partId: part.id ?? index, ...part.uncertain }
            progress.error = 'UNCERTAIN_RESULT'
            throw Object.assign(new Error('UNCERTAIN_RESULT'), { cause: error, uncertain: true })
          }
          if (engine === 'laivox' && !scoped.aborted && !engSignal.aborted && classifyLaivox(error) === 'transient'
            && Date.now() - lastProgress < transientWindow) {
            claimed.delete(slot)
            if (slot < channelState.cursor) channelState.cursor = slot
            const wait = Math.max(REQUEUE_COOLDOWN, (Number(error?.wait) || 0) * 1000)
            channelState.cooling.set(slot, Date.now() + wait)
            logger?.warn?.('LaiVox job ' + job.id + ' requeued part ' + index + ' after ' + (error?.message ?? error))
            channelState.requeued(wait)
            flight.requeued = true
            return 'requeued'
          }
          if (error?.message === 'CUSTOM_ENGINE_CONTENT_BLOCKED' && !error.detail) {
            error.detail = '该段正文未通过内容审核拦截，可调整文案后重试，API Key 仍有效。'
          }
          if (!error.part) error.part = { n: index, text: String(part.text ?? '').slice(0, 80) }
          error.engine = engine
          progress.errorEngine = engine
          const isFatal = scoped.aborted || ['VERSION_CONFLICT', 'AUDIO_LIMIT', 'BOOK_EXPORTING'].includes(error?.message)
          if (isFatal) throw error

          const cls = classifyEngineError(error, engine)
          const singleEngineVoiceIsolation = cls.scope === 'voice' && (distinctVoicesByEngine.get(engine)?.size ?? 0) > 1
          const singleEngineLineIsolation = cls.scope === 'line' && pending.length > 1
          if (isMixedChapter || singleEngineVoiceIsolation || singleEngineLineIsolation) {
            firstEngineError ??= error
            part.error = cls.code
            progress.errorPart = error.part
            if (cls.scope === 'line') {
              recordFault({ error, eng: engine, part, index, cls })
              await save().catch(() => {})
              return 'isolated'
            }
            if (cls.scope === 'voice') {
              channelBreaker.tripVoice(engine, part.voiceId)
              const vKey = recordFault({ error, eng: engine, part, index, cls })
              for (const [p, idx] of pending) {
                if ((p.engine ?? spec.engine) === engine && p.voiceId === part.voiceId && !ready.has(p.key)) {
                  p.error = cls.code
                  progress.channelFaults = noteChannelFaultPart(progress.channelFaults, vKey, {
                    index: idx, roleId: p.roleId, roleName: roleNameOf(p.roleId),
                  })
                }
              }
              await save().catch(() => {})
              return 'isolated'
            }
            const shouldTrip = cls.tripImmediately || channelBreaker.noteStreak(engine, cls.reason, cls.streakThreshold)
            recordFault({ error, eng: engine, part, index, cls })
            if (shouldTrip) {
              markEngineTripped(engine, error, cls)
            }
            await save().catch(() => {})
            return 'isolated'
          }
          throw error
        }

        engSignal.throwIfAborted()
        channelBreaker.resetStreak(engine)
        if (pcm.skipped) progress.skipped = (progress.skipped ?? 0) + 1
        let stored = pcm
        if (engine === 'laivox' && !pcm.skipped && (pcm.originalWav || pcm.trimmed)) {
          part.downloaded = true
          if (part.retake) part.localWriteId = retakeWriteId(job, part)
          await save()
          stored = await prepareStoredAudio(pcm, {
            ...(pcm.originalWav ? { originalWav: pcm.originalWav } : { allowPcmFallback: true }),
            engine,
            signal: engSignal,
          })
        } else if (isCustomEngineId(engine)) {
          if (part.retake) {
            part.localWriteId = retakeWriteId(job, part)
            await save()
          }
          stored = await prepareStoredAudio(pcm, { engine, signal: engSignal })
        }
        if (stored === pcm) stored = { ...pcm, engine }
        else if (!stored.engine) stored.engine = engine
        timing(part).synthesized = Date.now()
        try {
          const partIds = Array.isArray(part?.sourceIds) && part.sourceIds.length
            ? part.sourceIds
            : (Number.isSafeInteger(part?.id) ? [part.id] : [])
          const partMeta = partIds.length ? {
            partIds,
            voiceId: part?.voiceId ?? null,
            voiceName: part?.voiceName ?? null,
            roleId: part?.roleId ?? null,
            engine,
          } : null
          const saveAudio = () => (part.retake === true
            ? library.archiveAndPutAudio(chapter.id, job.rev, part.key, stored, { writeId: part.localWriteId, partMeta })
            : library.putAudio(chapter.id, job.rev, part.key, stored, { replace: false, writeId: null, partMeta }))
          if (part.retake) await guardBookExport(chapter.book, saveAudio)
          else await saveAudio()
        } catch (error) {
          if (scoped.aborted || error?.message === 'BOOK_EXPORTING' || error?.message === 'AUDIO_LIMIT' || error?.message === 'VERSION_CONFLICT') throw error
          const existing = await library.audio(chapter.id, part.key)
          const kept = existing && (!part.retake || retakeStored(existing, part))
          if (!kept) throw error
        }
        if (part.retake) {
          const confirmed = !part.localWriteId || retakeStored(await library.audio(chapter.id, part.key), part)
          if (confirmed) {
            progress.retaken = [...new Set([...(progress.retaken ?? []), index])]
            await save()
          }
        }
        storedThisRun.set(part.key, part.localWriteId ?? true)
        ready.add(part.key)
        lastProgress = Date.now()
        channelState.cooling.delete(slot)
        const done = timing(part)
        done.stored = Date.now()
        timings.push(done)
        delete part.error
        logger?.debug?.('laivox timing ' + job.id + ' part ' + index + ' ' + JSON.stringify({
          engine,
          accepted: done.accepted ? done.accepted - done.claimed : null,
          synthesized: done.synthesized - done.claimed,
          stored: done.stored - done.claimed,
          lanes: gateway?.client?.lanes?.() ?? lanes,
        }))
        return 'ok'
      } finally {
        if (typeof finishInflight === 'function') finishInflight()
        if (flight && inflightKeys.get(part.key) === flight) inflightKeys.delete(part.key)
      }
    }

    // Runs one independent supervisor pool bound either to a specific engine (isolated channel)
    // or all engines when `targetEngine` is null (single-engine / open overlap mode).
    async function runChannel(targetEngine) {
      const channelState = { cursor: 0, cooling: new Map(), claims: 0, requeued: () => {} }
      const engSignal = targetEngine ? channelBreaker.signalFor(targetEngine, scoped) : scoped
      const coolingNow = (slot, now = Date.now()) => channelState.cooling.size > 0 && channelState.cooling.get(slot) > now

      function claim() {
        const focus = focusByJob.get(job.id)
        if (Number.isInteger(focus)) {
          const at = pending.findIndex((entry, slot) => !claimed.has(slot) && !coolingNow(slot) && entry[1] >= focus && permitted(entry[0], targetEngine))
          if (at >= 0) { claimed.add(at); channelState.claims++; return [...pending[at], at] }
        }
        for (let slot = channelState.cursor; slot < pending.length; slot++) {
          if (claimed.has(slot)) {
            if (slot === channelState.cursor) channelState.cursor = slot + 1
            continue
          }
          if (coolingNow(slot) || !permitted(pending[slot][0], targetEngine)) continue
          const pendingKey = pending[slot][0]?.key
          if (pendingKey && inflightKeys.has(pendingKey) && !pending[slot][0]?.retake) continue
          claimed.add(slot)
          channelState.claims++
          if (slot === channelState.cursor) channelState.cursor = slot + 1
          return [...pending[slot], slot]
        }
        return null
      }

      const running = new Set()
      const isFrozen = () => !targetEngine && typeof controls.isDispatchFrozen === 'function' && controls.isDispatchFrozen()
      const drainWaiters = new Set()
      const notifyDrainIfIdle = () => {
        if (drainWaiters.size > 0 && (running.size === 0 || scoped.aborted || engSignal.aborted)) {
          for (const resolve of [...drainWaiters]) {
            drainWaiters.delete(resolve)
            resolve()
          }
        }
      }
      let wakeUp = null
      let wakeTimer = null
      let wakeAt = Infinity
      const wake = () => { const resolve = wakeUp; wakeUp = null; resolve?.() }
      if (!targetEngine) {
        controls.wake = wake
        controls.hasInflight = () => running.size > 0 && !scoped.aborted && !engSignal.aborted
        controls.drainInflight = () => {
          if (running.size === 0 || scoped.aborted || engSignal.aborted) return Promise.resolve()
          return new Promise(resolve => {
            drainWaiters.add(resolve)
            notifyDrainIfIdle()
          })
        }
      }

      channelState.requeued = wait => {
        const at = Date.now() + wait
        if (at >= wakeAt) return
        clearTimeout(wakeTimer)
        wakeAt = at
        wakeTimer = setTimeout(() => { wakeAt = Infinity; wake() }, wait + 5)
        wakeTimer.unref?.()
      }
      const rearm = (now = Date.now()) => {
        const deadlines = pending.flatMap((entry, slot) => !claimed.has(slot) && channelState.cooling.has(slot) && permitted(entry[0], targetEngine) ? [channelState.cooling.get(slot)] : [])
        if (deadlines.length) channelState.requeued(Math.max(1, Math.min(...deadlines) - now))
      }

      const target = () => {
        if (targetEngine === 'laivox') return Math.max(1, Number(gateway?.client?.lanes?.()) || 1)
        if (targetEngine === 'edge') return Math.max(1, edgeConcurrency)
        if (targetEngine) {
          const rec = Number(registry.getManifest(targetEngine, settings)?.capabilities?.recommendedConcurrency) || 2
          return Math.min(9, Math.max(1, rec) + 1)
        }
        if (edgeOnly) return Math.max(1, lanes)
        const allowed = Math.max(1, Number(gateway?.client?.lanes?.()) || 1)
        const edgeParts = pending.some(([part]) => part.engine === 'edge')
        return edgeParts ? Math.min(allowed, Math.max(1, edgeConcurrency)) : allowed
      }

      const unsubscribe = (targetEngine === 'laivox' || (!targetEngine && !edgeOnly))
        ? (gateway?.client?.onLanesChange?.(wake) ?? (() => {}))
        : (() => {})
      const onParentAbort = () => { notifyDrainIfIdle(); wake() }
      scoped.addEventListener('abort', onParentAbort, { once: true })
      const onEngAbort = engSignal !== scoped ? () => { notifyDrainIfIdle(); wake() } : null
      if (onEngAbort) engSignal.addEventListener('abort', onEngAbort, { once: true })

      const takeable = (now = Date.now()) => !isFrozen() && pending.some((entry, slot) => !claimed.has(slot) && !coolingNow(slot, now) && permitted(entry[0], targetEngine))
      const cooled = (now = Date.now()) => pending.some((entry, slot) => !claimed.has(slot) && coolingNow(slot, now) && permitted(entry[0], targetEngine))

      async function worker(shouldStop) {
        while (!failure && !engSignal.aborted) {
          if (shouldStop() || isFrozen()) return
          const next = claim()
          if (!next) return
          const [part, index, slot] = next
          const outcome = await runSlot(targetEngine, [part, index], slot, channelState, engSignal)
          if (outcome === 'requeued') return
        }
      }

      try {
        for (;;) {
          if (scoped.aborted || engSignal.aborted) break
          const now = Date.now()
          while (!failure && !engSignal.aborted && !isFrozen() && running.size < target() && takeable(now)) {
            const run = worker(() => running.size > target()).catch(err => {
              if (targetEngine && engSignal.aborted && !scoped.aborted) return
              failWith(err)
            }).finally(() => { running.delete(run); notifyDrainIfIdle(); wake() })
            running.add(run)
          }
          if (failure || engSignal.aborted) break
          if (!running.size && !takeable(now) && !cooled(now) && !isFrozen() && (!(!targetEngine && open()))) break
          if (!running.size && !takeable(now) && !isFrozen()) rearm(now)
          await new Promise(resolve => { wakeUp = resolve })
        }
        await Promise.allSettled([...running])
      } finally {
        notifyDrainIfIdle()
        unsubscribe()
        scoped.removeEventListener('abort', onParentAbort)
        if (onEngAbort) engSignal.removeEventListener('abort', onEngAbort)
        clearTimeout(wakeTimer)
        if (!targetEngine) {
          controls.wake = () => {}
          controls.hasInflight = () => false
          controls.drainInflight = () => Promise.resolve()
        }
      }
    }

    synthesisByJob.set(job.id, 'open')
    try {
      if (open()) {
        await runChannel(null)
      } else {
        const channelEngines = [...new Set(pending.map(([part]) => part.engine ?? spec.engine).filter(Boolean))]
        if (channelEngines.length <= 1) {
          await runChannel(channelEngines[0] ?? null)
        } else {
          await Promise.allSettled(channelEngines.map(eng => runChannel(eng)))
        }
      }
      if (failure) throw failure
      scoped.throwIfAborted()
    } finally {
      channelBreaker.dispose()
      synthesisByJob.set(job.id, 'closed')
      await closeSaver()
      if (timings.length) {
        const sorted = key => timings.map(entry => entry[key] - entry.claimed).filter(Number.isFinite).sort((a, b) => a - b)
        const pick = (values, q) => values.length ? values[Math.min(values.length - 1, Math.floor(values.length * q))] : null
        const stored = sorted('stored')
        logger?.info?.('laivox timing summary ' + job.id + ' ' + JSON.stringify({ parts: timings.length,
          p50: pick(stored, 0.5), p90: pick(stored, 0.9), lanes: gateway?.client?.lanes?.() ?? lanes }))
      }
    }
    const explicitlySkipped = progress.parts.filter(part => part.skipped === true && !ready.has(part.key))
    if (explicitlySkipped.length) {
      progress.partial = true
      progress.partialMissing = explicitlySkipped.length
      await save()
    }
    const missingParts = progress.parts.filter(part => !ready.has(part.key) && (brokenEngines.has(part.engine ?? spec.engine) || Boolean(part.error)))
    if (missingParts.length > 0 || (!progress.fill && brokenEngines.size > 0)) {
      const canPartial = isMixedChapter || (Array.isArray(progress.channelFaults) && progress.channelFaults.length > 0 && missingParts.length > 0)
      if (missingParts.length > 0 && canPartial) {
        for (const p of missingParts) {
          const eng = p.engine ?? spec.engine
          if (!p.error && brokenEngines.has(eng)) p.error = brokenEngines.get(eng)
        }
        const anyReady = progress.parts.some(part => ready.has(part.key))
        if (anyReady) {
          const firstCode = [...brokenEngines.values()][0] ?? missingParts[0].error ?? 'SERVICE_UNAVAILABLE'
          progress.partial = true
          progress.partialMissing = missingParts.length + explicitlySkipped.filter(part => !missingParts.includes(part)).length
          progress.error = firstCode
          progress.errorDetail = firstEngineError ? failureDetail(firstEngineError) : null
          await save()
        } else {
          throw firstEngineError ?? Object.assign(new Error([...brokenEngines.values()][0] ?? 'SERVICE_UNAVAILABLE'))
        }
      } else if (brokenEngines.size > 0 && !progress.fill) {
        throw firstEngineError ?? Object.assign(new Error([...brokenEngines.values()][0] ?? 'SERVICE_UNAVAILABLE'))
      }
    }
  }

  async function finish(active) {
    const { job, controller: { signal } } = active
    let state = 'completed'
    try {
      signal.throwIfAborted()
      await execute(job, signal)
      signal.throwIfAborted()
      if (job.progress?.partial) state = 'partial'
    } catch (error) {
      job.progress.error = error?.uncertain || hasUncertain(job) ? 'UNCERTAIN_RESULT' : signal.aborted ? null : errorCode(error)
      job.progress.errorDetail = signal.aborted ? null : failureDetail(error)
      job.progress.errorPart = signal.aborted ? null : failurePart(error)
      const retryAfter = Number.isSafeInteger(error?.retryAfter) && error.retryAfter > 0 && error.retryAfter <= 86_400 ? error.retryAfter : null
      if (!signal.aborted && retryAfter) job.progress.retryAfter = retryAfter
      else delete job.progress.retryAfter
      // What a paused LaiVox job lets the user do next (open a usage day, replace the key…).
      const failedEngine = error?.engine ?? job.progress.errorEngine ?? job.spec.engine
      job.progress.errorEngine = signal.aborted ? null : failedEngine
      const pause = !signal.aborted && (failedEngine === 'laivox' || job.spec.editorialProvider === 'laivox-cloud') ? laivoxPauseInfo(error) : null
      if (pause) job.progress.laivoxPause = pause
      else delete job.progress.laivoxPause
      job.progress.pauseReason = signal.reason?.message === 'JOB_SUPERSEDED' ? 'newer-task'
        : signal.reason?.message === 'PLUGIN_STOPPED' ? 'restart' : null
      delete job.progress.yieldWait
      state = job.progress.error !== 'UNCERTAIN_RESULT' && (signal.reason?.message === 'JOB_CANCELLED' || job.progress.error === 'VERSION_CONFLICT') ? 'cancelled' : 'paused'
      if (job.progress.error) {
        logger?.warn?.('LaiVox job ' + job.id + ' failed: ' + job.progress.error
          + (job.progress.errorDetail ? ' · ' + job.progress.errorDetail : '')
          + (job.progress.errorPart ? ' · part ' + job.progress.errorPart.n + ' len ' + (job.progress.errorPart.text?.length ?? 0) : ''))
      }
    }
    // A focus only steers the run it was given to; a resumed run starts in order.
    focusByJob.delete(job.id)
    synthesisByJob.delete(job.id)
    active.committing = true
    const resume = planAutoResume(job, state)
    const saved = await commit(job, state)
    if (resume && saved === state) scheduleAutoResume(job, resume)
    return { row: { ...job, state: saved } }
  }

  // The final checkpoint is what releases the queue: a row left in `running`
  // blocks every later job and refuses pause and cancel. Retry briefly, then fall
  // back to the smallest possible write (state only) so the queue can move on.
  async function commit(job, state) {
    let failure
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await library.checkpoint(job.id, state, job.progress, { retake: job.spec?.retake === true })
        invalidateAudioDiffCache(job.chapter)
        return state
      } catch (error) {
        failure = error
        if (closed) break
        if (attempt < 2) await delay(250)
      }
    }
    logger?.warn?.('LaiVox job ' + job.id + ' could not save its final state (' + state + '): ' + (failure?.message ?? failure))
    try {
      await library.transition(job.id, 'running', 'paused')
      return 'paused'
    } catch (error) {
      logger?.warn?.('LaiVox job ' + job.id + ' is still marked running: ' + (error?.message ?? error))
      throw failure
    }
  }

  function launch(job) {
    if (!job) return null
    const active = {
      job,
      runToken: randomUUID(),
      controller: new AbortController(),
      committing: false,
      yieldRequested: false,
      cancelWaitingTriggered: false,
      cancelWaitingByWaitingJobId: null,
      hasOverlapInflight: undefined,
      drainOverlapInflight: undefined,
      onYieldCleared: undefined,
    }
    flight = active
    // A queued job no longer needs its pending retry, but the attempt count
    // stays so a job that keeps failing cannot retry forever.
    clearAutoResumeTimer(autoResume.get(job.id))
    if (closed) active.controller.abort(new Error('PLUGIN_STOPPED'))
    active.settled = finish(active).catch(error => {
      logger?.warn?.('LaiVox job ' + job.id + ' ended unexpectedly: ' + (error?.message ?? error))
      return { error }
    }).finally(() => {
      flight = undefined
      kick()
    })
    return active
  }

  async function dispatch() {
    do {
      wake = false
      if (closed || flight) return
      claiming = library.next({ books: [...clearBooks], chapters: [...clearChapters] }).then(launch)
      try {
        await claiming
        claimRetryDelay = CLAIM_RETRY_MIN
      } finally { claiming = undefined }
    } while (wake && !closed)
  }

  function kick() {
    if (closed) return
    wake = true
    if (dispatcher || claimRetry) return
    dispatcher = dispatch().catch(error => {
      if (closed) return
      if (claimRetryDelay === CLAIM_RETRY_MIN) logger?.warn?.('LaiVox could not claim a queued job: ' + (error?.message ?? error))
      claimRetry = setTimeout(() => {
        claimRetry = undefined
        kick()
      }, claimRetryDelay)
      claimRetry.unref?.()
      claimRetryDelay = Math.min(claimRetryDelay * 2, CLAIM_RETRY_MAX)
    }).finally(() => {
      dispatcher = undefined
      if (wake) kick()
    })
  }

  async function prefer(priority) {
    return enqueueControl(async () => {
      if (closed) return
      // A pending claim may already have selected an older job. The dispatcher
      // handles claim failures independently of the submission we just saved.
      if (claiming) {
        await claiming.catch(() => null)
      }
      const active = flight
      if (!active || active.committing || active.controller.signal.aborted) {
        kick()
        return
      }
      const currentPriority = active.job.priority
      if (!Number.isFinite(currentPriority)) {
        kick()
        return
      }
      const higher = await peekHigherFor(currentPriority)
      // Recheck flight identity, committing flag and abort signal after awaiting queue lookup.
      if (flight !== active || active.committing || active.controller.signal.aborted) {
        kick()
        return
      }
      if (!higher || (Number.isFinite(priority) && higher.priority <= currentPriority)) {
        kick()
        return
      }
      if (isExplicitPureSynthesisJob(active.job)) {
        active.controller.abort(new Error('JOB_SUPERSEDED'))
      } else {
        const alreadyRequested = active.yieldRequested === true
        active.yieldRequested = true
        active.job.progress.yieldWait = true
        if (!alreadyRequested) {
          library.checkpoint(active.job.id, 'running', active.job.progress).catch(() => {})
        }
      }
      kick()
    })
  }

  async function beforeNextModel(job, signal) {
    for (;;) {
      const active = flight
      if (signal?.aborted || !active || active.job.id !== job.id || active.committing || active.controller.signal.aborted) {
        signal?.throwIfAborted()
        return
      }
      const token = active.runToken
      const outcome = await enqueueControl(async () => {
        if (signal?.aborted || flight !== active || active.runToken !== token || active.committing || active.controller.signal.aborted) {
          return 'aborted'
        }
        if (!active.yieldRequested) return 'continue'
        const higher = await peekHigherFor(job.priority)
        if (signal?.aborted || flight !== active || active.runToken !== token || active.committing || active.controller.signal.aborted) {
          return 'aborted'
        }
        if (!higher) {
          active.yieldRequested = false
          if (job.progress.yieldWait) {
            delete job.progress.yieldWait
            await library.checkpoint(job.id, 'running', job.progress).catch(() => {})
          }
          active.onYieldCleared?.()
          return 'continue'
        }
        if (typeof active.drainOverlapInflight === 'function' && active.hasOverlapInflight?.() === true) {
          return 'need-drain'
        }
        delete job.progress.yieldWait
        await library.checkpoint(job.id, 'running', job.progress).catch(() => {})
        if (signal?.aborted || flight !== active || active.runToken !== token || active.committing || active.controller.signal.aborted) {
          return 'aborted'
        }
        active.controller.abort(new Error('JOB_SUPERSEDED'))
        return 'aborted'
      })
      if (outcome === 'need-drain') {
        await (active.drainOverlapInflight?.() ?? Promise.resolve())
        continue
      }
      signal?.throwIfAborted()
      return
    }
  }

  async function waitingOnAiFor(waitingJob) {
    if (!waitingJob || waitingJob.state !== 'queued') return null
    const active = flight
    if (!active || active.committing || active.controller.signal.aborted) return null
    if (active.job.id === waitingJob.id) return null
    if (!isProtectedAiJob(active.job)) return null
    if (!Number.isFinite(waitingJob.priority) || !Number.isFinite(active.job.priority)
      || waitingJob.priority <= active.job.priority) {
      return null
    }
    const token = active.runToken
    const head = await peekHigherFor(active.job.priority)
    if (flight !== active || active.runToken !== token || active.committing || active.controller.signal.aborted) return null
    if (!isProtectedAiJob(active.job)) return null
    if (!head || head.id !== waitingJob.id) return null
    const rawStage = active.job.progress?.stage
    const stage = AI_PROTECTED_STAGES.has(rawStage) ? rawStage : null
    const editorialProvider = stage ? normalizeEditorialProvider(active.job.spec?.editorialProvider) : null
    const ch = await library.chapterHeader?.(active.job.chapter).catch(() => null)
    if (flight !== active || active.runToken !== token || active.committing || active.controller.signal.aborted) return null
    if (!isProtectedAiJob(active.job)) return null
    return {
      id: active.job.id,
      title: typeof ch?.title === 'string' && ch.title.trim() ? ch.title : null,
      stage,
      editorialProvider,
      waitingJobId: waitingJob.id,
      runToken: token,
    }
  }

  async function cancelWaitingAi({ waitingJobId, targetJobId, runToken } = {}) {
    if (typeof waitingJobId !== 'string' || !waitingJobId
      || typeof targetJobId !== 'string' || !targetJobId
      || typeof runToken !== 'string' || !runToken) {
      throw new Error('INVALID_INPUT')
    }
    return enqueueControl(async () => {
      const activeBefore = flight
      if (!activeBefore || activeBefore.job.id !== targetJobId || activeBefore.runToken !== runToken) {
        throw new Error('JOB_STATE_CHANGED')
      }
      const waitingRow = await library.job(waitingJobId)
      if (!waitingRow || waitingRow.state !== 'queued') {
        throw new Error('JOB_STATE_CHANGED')
      }
      const head = await peekHigherFor(activeBefore.job.priority)
      // No await allowed between final state checks and abort().
      const active = flight
      if (!active || active !== activeBefore || active.job.id !== targetJobId
        || active.runToken !== runToken || active.committing) {
        throw new Error('JOB_STATE_CHANGED')
      }
      if (active.cancelWaitingTriggered) {
        if (active.cancelWaitingByWaitingJobId === waitingJobId) {
          return { ok: true, alreadyCancelling: true, targetJobId, waitingJobId, runToken }
        }
        throw new Error('JOB_STATE_CHANGED')
      }
      if (active.controller.signal.aborted) {
        throw new Error('JOB_STATE_CHANGED')
      }
      if (!isProtectedAiJob(active.job)) {
        throw new Error('JOB_STATE_CHANGED')
      }
      if (!head || head.id !== waitingJobId
        || !Number.isFinite(waitingRow.priority)
        || !Number.isFinite(active.job.priority)
        || waitingRow.priority <= active.job.priority) {
        throw new Error('JOB_STATE_CHANGED')
      }
      forgetAutoResume(targetJobId)
      active.cancelWaitingTriggered = true
      active.cancelWaitingByWaitingJobId = waitingJobId
      active.controller.abort(new Error('JOB_CANCELLED'))
      return { ok: true, alreadyCancelling: false, targetJobId, waitingJobId, runToken }
    })
  }

  async function narratorSnapshot(signal) {
    const choice = (await library.settings())?.values?.laivoxNarratorDefault
    if (!choice?.account) return LAIVOX_DEFAULT_NARRATOR
    try {
      const session = await gatewayFor(undefined, signal)
      if (session?.account !== choice.account) return LAIVOX_DEFAULT_NARRATOR
      const catalog = await laivoxCatalog(session, signal)
      return narratorDefaultFor('laivox', session.account, catalog, choice) ?? LAIVOX_DEFAULT_NARRATOR
    } catch {
      return LAIVOX_DEFAULT_NARRATOR
    }
  }

  function freezeNarrator(spec, snapshot) {
    if (spec?.engine !== 'laivox' || !snapshot || Object.hasOwn(spec, 'laivoxNarratorDefault')) return spec
    return { ...spec, laivoxNarratorDefault: snapshot }
  }

  async function resumeMatchedPaused(jobs, entries, priority) {
    let woke = false
    const out = [...jobs]
    for (let index = 0; index < out.length; index++) {
      const job = out[index]
      if (!job || job.id === entries[index]?.id || job.state !== 'paused' || hasUncertain(job)) continue
      forgetAutoResume(job.id)
      try {
        out[index] = await library.transition(job.id, 'paused', 'queued', priority)
        woke = true
      } catch (error) {
        if (error?.message !== 'JOB_STATE_CHANGED') throw error
        out[index] = await library.job(job.id) ?? job
      }
    }
    return { jobs: out, woke }
  }

  async function readingKeyFor(chapterId, frozenSpec, catalog = null, overrides = null) {
    if (frozenSpec?.purpose !== 'generate' || frozenSpec?.mode !== 'reading' || frozenSpec?.clean) return null
    const chapter = await library.chapter(chapterId)
    if (!chapter) return null
    const settings = (await library.settings?.())?.values ?? null
    const readingVoices = overrides?.readingVoices !== undefined
      ? overrides.readingVoices
      : (chapter.readingVoices ?? ((await library.roles(chapter.book)).find(role => role.id === 'narrator')?.voices ?? null))
    const readingRole = { id: 'narrator', name: '旁白', gender: '', voices: readingVoices ?? {} }
    let voiceRevision = null
    if (frozenSpec.engine === 'laivox' && Array.isArray(catalog)) {
      const ov = readingVoices?.override
      const leg = typeof readingVoices?.laivox === 'string' ? readingVoices.laivox.trim() : ''
      const voiceId = (ov?.engine === 'laivox' ? ov.voiceId : null) || leg || frozenSpec?.laivoxNarratorDefault?.voiceId || settings?.laivoxNarratorDefault?.voiceId || 'narrator_female'
      const matched = catalog.find(item => item?.id === voiceId)
      if (typeof matched?.revision === 'string' && matched.revision.trim()) voiceRevision = matched.revision.trim()
    }
    const removed = Array.isArray(overrides?.removed) ? overrides.removed : (chapter.editorial?.removed ?? [])
    return computeReadingCacheKey(
      chapter.text,
      removed,
      narratorVoiceFingerprint(frozenSpec.engine, readingRole, settings, frozenSpec, voiceRevision ? { voiceRevision } : {}),
      frozenSpec?.redoSalt ?? null,
    )
  }

  async function enqueue(chapters, spec, session, priority, signal) {
    const frozen = freezeNarrator(spec, spec?.engine === 'laivox' ? await narratorSnapshot(signal) : null)
    let lvCatalog = null
    if (frozen?.engine === 'laivox' && frozen?.mode === 'reading' && frozen?.purpose === 'generate' && !frozen?.clean) {
      try {
        const gw = typeof gatewayFor === 'function' ? await gatewayFor(undefined, signal) : null
        if (gw) lvCatalog = await laivoxCatalog(gw, signal).catch(() => null)
      } catch {}
    }
    const isWholeGenerate = frozen?.purpose === 'generate'
      && frozen?.retake !== true
      && !frozen?.only
      && !(Array.isArray(frozen?.ranges) && frozen.ranges.length > 0)
      && !(Array.isArray(frozen?.partIds) && frozen.partIds.length > 0)
    const entries = await Promise.all(chapters.map(async chapter => {
      const readingKey = await readingKeyFor(chapter.id, frozen, lvCatalog)
      const mode = frozen?.mode === 'reading' ? 'reading' : 'multi'
      let freshnessFields = null
      if (isWholeGenerate) {
        const freshness = typeof library.chapterModeFreshness === 'function'
          ? await library.chapterModeFreshness(chapter.id, mode).catch(() => null)
          : null
        const modeDirtyRev = Number.isSafeInteger(freshness?.dirty_rev) ? freshness.dirty_rev : 0
        const frozenRolesRev = Number.isSafeInteger(chapter?.rolesRev) ? chapter.rolesRev : null
        freshnessFields = { modeDirtyRev, frozenRolesRev }
      }
      const nextSpec = {
        ...frozen,
        ...(readingKey ? { readingKey } : {}),
        ...(freshnessFields ?? {}),
      }
      return { id: randomUUID(), chapter: chapter.id, rev: chapter.rev, session, spec: nextSpec }
    }))
    const inserted = await library.enqueue(entries, priority)
    const { jobs, woke } = await resumeMatchedPaused(inserted, entries, priority)
    if (woke || jobs.some((job, index) => job.id === entries[index].id)) await prefer(priority)
    return jobs
  }

  const CLOUD_MODEL_SELECTION = { provider: EDITORIAL_PROVIDER_CLOUD, model: EDITORIAL_PROVIDER_CLOUD, name: 'LaiVox 精编', maxTokens: 8192 }

  async function resolveCloudEditorialQuota(signal) {
    const gw = await gatewayFor(undefined, signal)
    const status = laivoxStatusView(gw)
    if (status.features?.aiEditorial !== true) throw new Error('DSH_AI_DISABLED')
    if (status.aiPack?.held || (!status.aiAllowed && status.denyCode === 'REFUND_PENDING')) throw new Error('LAIVOX_AI_REFUND_PENDING')
    const allowed = status.aiAllowed || status.aiPackAvailable || Boolean(status.aiPack?.active && !status.aiPack?.held)
    if (!allowed) throw new Error('DSH_AI_QUOTA_REQUIRED')
    let usage = null
    if (status.features?.usage && typeof gw.client?.usage === 'function') {
      try {
        const res = await laivoxUsage(async () => gw, signal)
        if (res?.status === 'ok') usage = res.usage
      } catch {}
    }
    return {
      account: status.account,
      ledger: status.ledger ?? null,
      plan: usage?.plan ?? null,
      aiAllowed: status.aiAllowed,
      aiPackAvailable: status.aiPackAvailable,
      aiPack: usage?.aiPack ?? status.aiPack,
      ai: usage?.ai ?? null,
      features: status.features,
    }
  }

  async function resolveSynthQuotaBlock(rows, input, signal, overrides = null) {
    if (input?.purpose !== 'generate') return null
    let usesLaivox = false
    let affectedMode = 'default'
    let laivoxRoleCount = 0
    if (overrides && typeof overrides.usesLaivox === 'boolean') {
      usesLaivox = overrides.usesLaivox
      affectedMode = overrides.affectedMode ?? (input?.engine === 'laivox' ? 'default' : 'mixed')
      laivoxRoleCount = Number.isInteger(overrides.laivoxRoleCount) ? overrides.laivoxRoleCount : 0
    } else {
      const defaultEngine = input?.engine || 'edge'
      if (defaultEngine === 'laivox') {
        const rolesByBook = new Map()
        let anyLaivox = false
        for (const row of rows ?? []) {
          let ch = null
          if (typeof library.chapter === 'function') {
            try { ch = await library.chapter(row.id) } catch {}
          }
          const bookId = row?.book || ch?.book || null
          if (!bookId) { anyLaivox = true; break }
          if (!rolesByBook.has(bookId)) {
            try { rolesByBook.set(bookId, (await library.roles(bookId)) ?? []) }
            catch { rolesByBook.set(bookId, []) }
          }
          const allRoles = rolesByBook.get(bookId)
          const scopedRoles = input?.mode === 'reading'
            ? allRoles.filter(role => role?.id === 'narrator')
            : chapterRolesInScope(allRoles, ch)
          const hasUncast = input?.mode !== 'reading' && Boolean(row?.spec?.cast || input?.cast)
          const eff = effectiveEnginesForChapter(scopedRoles, 'laivox', input?.mode || row?.spec?.mode || 'reading', { hasUncast })
          if (eff.has('laivox')) { anyLaivox = true; break }
        }
        usesLaivox = !rows?.length || anyLaivox
      } else {
        const rolesByBook = new Map()
        const countedRoleIds = new Set()
        for (const row of rows ?? []) {
          let ch = null
          if (typeof library.chapter === 'function') {
            try { ch = await library.chapter(row.id) } catch {}
          }
          const bookId = row?.book || ch?.book || null
          if (!bookId) continue
          if (!rolesByBook.has(bookId)) {
            try { rolesByBook.set(bookId, (await library.roles(bookId)) ?? []) }
            catch { rolesByBook.set(bookId, []) }
          }
          const allRoles = rolesByBook.get(bookId)
          const scopedRoles = input?.mode === 'reading'
            ? allRoles.filter(role => role?.id === 'narrator')
            : chapterRolesInScope(allRoles, ch)
          for (const role of scopedRoles) {
            if (role?.voices?.override?.engine === 'laivox' && typeof role.voices.override.voiceId === 'string' && role.voices.override.voiceId.trim()) {
              countedRoleIds.add(`${bookId}:${role.id}`)
            }
          }
        }
        if (countedRoleIds.size > 0) {
          usesLaivox = true
          affectedMode = 'mixed'
          laivoxRoleCount = countedRoleIds.size
        }
      }
    }
    if (!usesLaivox) return null
    try {
      const gw = await gatewayFor(undefined, signal)
      const status = laivoxStatusView(gw)
      if (gw?.status?.synthesis_allowed === true) return null
      if (gw?.status?.synthesis_allowed !== false) throw new Error('LAIVOX_STATUS_UNKNOWN')
      return {
        code: status.denyCode || 'MEMBERSHIP_EXPIRED',
        ledger: status.ledger ?? 'membership',
        accountState: status.accountState ?? null,
        refundHeld: status.denyCode === 'REFUND_PENDING',
        membershipAvailable: status.membershipAvailable === true,
        packAvailable: status.packAvailable === true,
        packOnSale: status.features?.pack !== false,
        affectedMode,
        laivoxRoleCount,
      }
    } catch (error) {
      if (signal?.aborted) throw error
      if (error?.message === 'LAIVOX_KEY_REQUIRED') {
        return {
          code: 'LAIVOX_KEY_REQUIRED',
          ledger: 'membership',
          accountState: null,
          refundHeld: false,
          membershipAvailable: false,
          packAvailable: false,
          packOnSale: true,
          affectedMode,
          laivoxRoleCount,
        }
      }
      return {
        code: 'LAIVOX_STATUS_UNKNOWN',
        retryable: true,
        ledger: 'membership',
        accountState: null,
        refundHeld: false,
        membershipAvailable: false,
        packAvailable: false,
        packOnSale: true,
        affectedMode,
        laivoxRoleCount,
      }
    }
  }

  async function costEngines(rows, input, settings, signal, preset = null) {
    const extra = new Set()
    // A preset may introduce an override after the initial chapter snapshot.
    // Reserve that potential engine in the parent intent before applying it.
    if ((input?.purpose ?? 'generate') === 'generate') {
      for (const mapping of preset?.voiceMap ?? []) {
        if (registry.isKnownEngine(mapping.engineRef, settings)) extra.add(mapping.engineRef)
      }
    }
    const rolesByBook = new Map()
    for (const row of rows ?? []) {
      if (row.spec?.purpose !== 'generate' || !row.book || !library.roles) continue
      if (!rolesByBook.has(row.book)) rolesByBook.set(row.book, await library.roles(row.book))
      const roles = rolesByBook.get(row.book)
      const chapter = await library.chapter?.(row.id ?? row.chapter)
      const scoped = row.spec.cast ? roles : chapterRolesInScope(roles, chapter)
      for (const engine of effectiveEnginesForChapter(scoped, row.spec.engine, row.spec.mode, { hasUncast: row.spec.cast, readingVoices: chapter?.readingVoices ?? null })) extra.add(engine)
    }
    let gateway = null
    if (collectPlanEngines(rows, input, settings, extra).some(item => item.engine === 'laivox')) {
      try { gateway = await gatewayFor?.(undefined, signal) }
      catch (error) { if (signal?.aborted) throw error }
    }
    return collectPlanEngines(rows, input, settings, extra, gateway?.account ?? null, gateway?.credentialFingerprint ?? null)
  }

  async function prepareChatCost(text, input, session, subject, signal) {
    const settings = (await library.settings()).values
    const engines = await costEngines([], input, settings, signal)
    return buildCostPlan({
      operationId: subject ? 'chat-' + subject : randomUUID(),
      libraryId: await library.libraryId?.() ?? 'local',
      planSubject: subject ?? null, session, purpose: 'generate',
      scope: { text: costFingerprint(text), clean: input.clean === true, cast: input.cast === true,
        options: optionSnapshot(input), selection: input.selection ?? settings.selection ?? null },
      engines, chars: text.length,
    })
  }

  async function computeIncrementalQuote(rows, input, settings, signal) {
    // 含 clean/cast、preset 覆写或自动分角 fallback 的批量保持保守全章报价
    if (input?.presetId || input?.batchIntent?.autoCastFallback) return null
    if (!Array.isArray(rows) || !rows.length) return null
    if (rows.some(row => row.spec?.purpose !== 'generate' || row.spec?.clean || row.spec?.cast)) return null
    let totalNewParts = 0
    let totalReusedParts = 0
    let totalNewChars = 0
    let canInstantSwitchAll = rows.length === 1
    let lastImpactSig = null
    let lastMissingKeys = []
    let lastMeta = null
    let lastActualEngines = null
    let lastByEngine = null
    let lastRedoSalt = null
    const catalogsCache = new Map()
    const manifests = registry.manifestMap(settings)
    const enginesMeta = typeof registry.listManifests === 'function' ? registry.listManifests(settings) : []
    for (const row of rows) {
      const ch = await library.chapter?.(row.id)
      if (!ch) return null
      // 无任何缓存音频时必然零复用，仅非单章已核对路径跳过云端目录查询避免无谓联网
      const readyRows = await library.audioKeys?.(ch.id)
      const allowZeroReadyQuote = input?.castReviewPolicy === 'reviewed' && rows.length === 1
      if (!Array.isArray(readyRows) || (!readyRows.length && !allowZeroReadyQuote)) return null
      const roles = (await library.roles?.(ch.book)) ?? []
      const plain = plainSegments(ch, row.spec)
      if (!plain) return null
      const engine = row.spec.engine
      const mode = row.spec.mode
      const usedEngines = effectiveEnginesForChapter(chapterRolesInScope(roles, ch), engine, mode, {
        readingVoices: ch.readingVoices ?? null,
      })
      let catalog = edgeVoices
      let sessionAccount
      if (engine === 'laivox') {
        if (usedEngines.has('laivox')) {
          if (!catalogsCache.has('laivox')) {
            try {
              const session = await gatewayFor?.(undefined, signal)
              sessionAccount = session?.account
              catalogsCache.set('laivox', await laivoxCatalog(session, signal, { refresh: input?.refreshCatalog === true }))
              catalogsCache.set('laivox:account', sessionAccount)
              catalogsCache.set('laivox:session', {
                account: session?.account ?? null,
                credentialFingerprint: session?.credentialFingerprint ?? null,
              })
            } catch { return null }
          } else {
            sessionAccount = catalogsCache.get('laivox:account')
          }
          catalog = catalogsCache.get('laivox')
        } else {
          catalog = []
        }
      } else if (isCustomEngineId(engine)) {
        if (usedEngines.has(engine)) {
          if (!catalogsCache.has(engine)) {
            try { catalogsCache.set(engine, await registry.resolveCatalog(engine, { settings, roles, signal, refresh: input?.refreshCatalog === true })) }
            catch { return null }
          }
          catalog = catalogsCache.get(engine)
        } else {
          catalog = []
        }
      }
      const narratorDefault = narratorDefaultFor(engine, sessionAccount, catalog, settings?.laivoxNarratorDefault)
      const rowSalt = await resolveRedoSalt({
        library,
        chapterId: row.id,
        mode,
        explicitSalt: input?.redoSalt ?? row.spec?.redoSalt ?? null,
      })
      const mixed = await resolveMixedCatalogs({
        engine,
        mode,
        roles,
        readingVoices: ch.readingVoices ?? null,
        chapter: ch,
        settings,
        registry,
        gatewayFor,
        primaryCatalog: catalog,
        signal,
        refresh: input?.refreshCatalog === true,
        catalogsCache,
        loadLaivoxCatalog: laivoxCatalog,
      })
      if (mixed.freshnessStatus !== 'verified') return null
      const catalogs = mixed.catalogs
      const lexiconRules = (await library.listEffectiveLexicon?.(ch.book)) ?? []
      let planned
      try {
        planned = toSynthesisParts(plain.segments, narratorDefault ? { ...row.spec, laivoxNarratorDefault: narratorDefault } : row.spec, plain.version, roles, catalog, scriptVariant(ch.text), ch.voiceRule, {
          speakText: plain.version === 3 ? 'extract-v1' : 'role-prefix-v1',
          roles, readingVoices: ch.readingVoices ?? null, manifests, catalogs, lexiconRules,
          trimSilence: Boolean(settings?.audioDsp?.trimSilence),
          redoSalt: rowSalt,
        })
      } catch { return null }
      const readySet = new Set(readyRows.map(item => item.key))
      const jobsList = (await library.chapterJobs?.(ch.id, ch.rev)) ?? []
      const playable = jobsList.find(j => j.spec?.purpose === 'generate' && j.state === 'completed' && planComplete(j.progress) && (j.progress.parts ?? []).every(p => readySet.has(p.key))) ?? null
      const baselineRes = typeof library.completeBaselineJob === 'function'
        ? await library.completeBaselineJob(ch.id, mode, ch.playback?.job ?? null)
        : (playable ? { hasCompleteBaseline: true, baselineJobId: playable.id, job: playable } : { hasCompleteBaseline: false, baselineJobId: null, job: null })
      const hasBaseline = baselineRes?.hasCompleteBaseline === true
      const baselineJob = hasBaseline ? (baselineRes.job ?? null) : null
      const normalizedRanges = normalizePlanRanges(input?.ranges ?? (input?.only ? [input.only] : null))
      const isPartialRanges = Boolean(normalizedRanges?.length && !coversFullChapterText(normalizedRanges, ch.text.length))
      const diff = diffChapterAudio({
        mode,
        plannedParts: planned.parts,
        existingKeys: readySet,
        playableJobId: playable?.id ?? null,
        playableParts: playable?.progress?.parts ?? [],
        hasCompleteBaseline: hasBaseline,
        baselineJobId: hasBaseline ? (baselineRes.baselineJobId ?? baselineJob?.id ?? null) : null,
        baselineParts: hasBaseline ? (baselineJob?.progress?.parts ?? null) : null,
        chapterRev: ch.rev,
        rolesRev: ch.rolesRev,
        engine,
        provider: ch.editorial?.provider ?? 'builtin',
        voiceUpdateOnly: input?.voiceUpdateOnly === true,
        only: input?.only ?? null,
        ranges: input?.ranges ?? null,
        partIds: input?.partIds ?? null,
      })
      const independentFullRedo = isIndependentFullRedo(input, ch.text.length)
      if (rows.length === 1) lastRedoSalt = rowSalt
      if (input?.retake === true && !independentFullRedo) {
        const targetParts = diff.totalParts > 0
          ? planned.parts.filter(p => partCovered(p, input))
          : planned.parts
        totalNewParts += targetParts.length
        totalNewChars += targetParts.reduce((s, p) => s + [...String(p.text ?? '')].length, 0)
        canInstantSwitchAll = false
        if (rows.length === 1 && allowZeroReadyQuote) {
          lastByEngine = summarizeByEngine(targetParts, new Set(), engine, enginesMeta)
          const actualSet = new Set((targetParts ?? []).map(p => (typeof p?.engine === 'string' && p.engine ? p.engine : engine)))
          lastActualEngines = actualSet.size ? [...actualSet].sort() : [engine]
        }
      } else {
        const billedParts = isPartialRanges
          ? planned.parts.filter(p => normalizedRanges.some(r => p.start < r.end && p.end > r.start))
          : planned.parts
        if (independentFullRedo) {
          totalNewParts += billedParts.length
          totalNewChars += billedParts.reduce((s, p) => s + [...String(p.text ?? '')].length, 0)
          canInstantSwitchAll = false
        } else {
          totalNewParts += diff.missingCount
          totalReusedParts += diff.reusedCount
          totalNewChars += diff.missingChars
          if (!diff.canInstantSwitch) canInstantSwitchAll = false
        }
        lastImpactSig = diff.impactSig ?? null
        lastMissingKeys = Array.isArray(diff.missingParts) ? [...new Set(diff.missingParts.map(p => p?.key).filter(Boolean))] : []
        lastMeta = { mode, engine, provider: ch.editorial?.provider ?? 'builtin' }
        if (rows.length === 1 && allowZeroReadyQuote) {
          lastByEngine = summarizeByEngine(billedParts, independentFullRedo ? new Set() : readySet, engine, enginesMeta)
          const actualSet = new Set((billedParts ?? []).map(p => (typeof p?.engine === 'string' && p.engine ? p.engine : engine)))
          lastActualEngines = actualSet.size ? [...actualSet].sort() : [engine]
        }
      }
    }
    return {
      newParts: totalNewParts,
      reusedParts: totalReusedParts,
      newChars: totalNewChars,
      impactSig: rows.length === 1 ? lastImpactSig : null,
      missingKeys: rows.length === 1 ? lastMissingKeys : [],
      ...(rows.length === 1 && lastMeta ? lastMeta : {}),
      ...(rows.length === 1 && lastRedoSalt ? { redoSalt: lastRedoSalt } : {}),
      ...(rows.length === 1 && Array.isArray(lastByEngine) ? { byEngine: lastByEngine } : {}),
      ...(rows.length === 1 && Array.isArray(lastActualEngines) ? { actualEngines: lastActualEngines } : {}),
      canInstantSwitch: canInstantSwitchAll && totalNewParts === 0,
    }
  }

  async function attachCostPlan(result, input, planSubject, signal) {
    const settings = (await library.settings?.())?.values ?? {}
    const preset = input?.presetId && library.getPreset ? await library.getPreset(input.presetId) : null
    const rawEngines = await costEngines(result.rows, input, settings, signal, preset)
    const incQuote = result.incrementalQuote ?? null
    let engines = rawEngines
    if (Array.isArray(incQuote?.actualEngines) && incQuote.actualEngines.length > 0) {
      const byId = new Map(rawEngines.map(item => [item.engine, item]))
      let extraGateway = null
      const needsMissingLaivox = incQuote.actualEngines.includes('laivox') && !byId.has('laivox')
      if (needsMissingLaivox) {
        try { extraGateway = await gatewayFor?.(undefined, signal) }
        catch (error) { if (signal?.aborted) throw error }
      }
      const selected = []
      for (const eng of [...new Set(incQuote.actualEngines)].sort()) {
        if (byId.has(eng)) selected.push(byId.get(eng))
        else if (eng === 'laivox') selected.push(engineCostIdentity(eng, settings, extraGateway?.account ?? null, extraGateway?.credentialFingerprint ?? null))
        else selected.push(engineCostIdentity(eng, settings, null, null))
      }
      engines = selected
    }
    const quotedChars = incQuote ? incQuote.newChars : (result.characters ?? 0)
    // Cloud AI uses a separate entitlement from narration, but must bind the
    // very same verified account/key at preview and dispatch.
    let cloudIdentity = null
    if ((result.rows ?? []).some(row => (row.spec?.clean || row.spec?.cast) &&
      normalizeEditorialProvider(row.spec?.editorialProvider) === EDITORIAL_PROVIDER_CLOUD)) {
      let gw
      try { gw = await gatewayFor?.(undefined, signal) } catch (error) { if (signal?.aborted) throw error }
      cloudIdentity = engineCostIdentity('laivox', null, gw?.account ?? null, gw?.credentialFingerprint ?? null).identity
    }
    const libraryKey = typeof library.libraryId === 'function' ? await library.libraryId() : 'local'
    const operationId = typeof input?.operationId === 'string' && input.operationId ? input.operationId : randomUUID()
    const costPlan = buildCostPlan({
      operationId,
      libraryId: libraryKey,
      planSubject: planSubject ?? input?.planSubject ?? null,
      purpose: input?.purpose ?? 'generate',
      scope: {
        chapters: (result.rows ?? []).map(row => ({ id: row.id, rev: row.rev, rolesRev: row.rolesRev ?? null, editorialResultJob: row.editorialResultJob ?? null })),
        engine: input?.engine ?? settings.engine ?? 'edge',
        mode: input?.mode ?? null,
        clean: input?.retake !== true && (input?.clean === true || result.clean > 0),
        cast: input?.retake !== true && result.cast > 0,
        ranges: input?.ranges ?? null,
        partIds: input?.partIds ?? null,
        options: optionSnapshot(input ?? {}),
        selection: input?.selection ?? settings.selection ?? null,
        preset: preset ? costFingerprint(preset) : input?.presetId ?? null,
        batchIntent: input?.batchIntent ?? null,
        editorialProviders: (result.rows ?? []).map(row => row.spec?.editorialProvider ?? null),
        cloudIdentity,
        ...(incQuote ? {
          newChars: incQuote.newChars,
          newParts: incQuote.newParts,
          reusedParts: incQuote.reusedParts,
          approvedNewChars: incQuote.newChars,
          ...(Array.isArray(incQuote.byEngine) ? { byEngine: incQuote.byEngine } : {}),
        } : {}),
        ...((incQuote?.redoSalt ?? normalizeRedoSalt(input?.redoSalt)) ? { redoSalt: incQuote?.redoSalt ?? normalizeRedoSalt(input?.redoSalt) } : {}),
        ...(typeof input?.castReviewPolicy === 'string' && input.castReviewPolicy ? { castReviewPolicy: input.castReviewPolicy } : {}),
        ...(typeof input?.reviewSig === 'string' && input.reviewSig ? { reviewSig: input.reviewSig } : {}),
        ...(typeof input?.effectivePlanSig === 'string' && input.effectivePlanSig ? { effectivePlanSig: input.effectivePlanSig } : {}),
        ...(input?.autoConfirmed === true ? { autoConfirmed: true } : {}),
      },
      engines,
      segments: incQuote ? incQuote.newParts : (result.rows ?? []).length,
      chars: quotedChars,
      modelRequests: result.aiPlan?.requests ?? 0,
      provisional: result.aiPlan?.provisional === true,
    })
    return { ...result, costPlan }
  }

  const CANDIDATE_REVIEW_TTL_MS = 15 * 60 * 1000
  const SYNTH_PERM_FRESH_WINDOW_MS = 15_000

  function synthBlockToError(synthBlock) {
    const rawCode = synthBlock?.code
    const code = typeof rawCode === 'string' && /^[A-Z][A-Z0-9_]+$/u.test(rawCode)
      ? rawCode
      : 'LAIVOX_STATUS_UNKNOWN'
    return Object.assign(new Error(code), { details: { synthBlock } })
  }

  async function verifyLiveSynthPermissionForReplacement({
    usesLaivox,
    affectedMode,
    laivoxRoleCount,
    expectedCredentialFingerprint = null,
    expectedAccount = null,
    signal,
  }) {
    if (!usesLaivox) return { ok: true, checkedAt: Date.now() }
    try {
      const gw = await gatewayFor(undefined, signal)
      const status = laivoxStatusView(gw)
      if (gw?.status?.synthesis_allowed !== true) {
        const block = gw?.status?.synthesis_allowed === false
          ? {
              code: status.denyCode || 'MEMBERSHIP_EXPIRED',
              ledger: status.ledger ?? 'membership',
              accountState: status.accountState ?? null,
              refundHeld: status.denyCode === 'REFUND_PENDING',
              membershipAvailable: status.membershipAvailable === true,
              packAvailable: status.packAvailable === true,
              packOnSale: status.features?.pack !== false,
              affectedMode,
              laivoxRoleCount,
            }
          : {
              code: 'LAIVOX_STATUS_UNKNOWN',
              retryable: true,
              ledger: 'membership',
              accountState: null,
              refundHeld: false,
              membershipAvailable: false,
              packAvailable: false,
              packOnSale: true,
              affectedMode,
              laivoxRoleCount,
            }
        return { ok: false, block }
      }
      const liveFp = gw?.credentialFingerprint ?? null
      const liveAccount = gw?.account ?? null
      if (
        (expectedCredentialFingerprint !== null && liveFp !== expectedCredentialFingerprint)
        || (expectedAccount !== null && liveAccount !== expectedAccount)
      ) {
        return { ok: false, identityChanged: true }
      }
      return { ok: true, checkedAt: Date.now(), account: liveAccount, credentialFingerprint: liveFp }
    } catch (error) {
      if (signal?.aborted) throw error
      if (error?.message === 'LAIVOX_KEY_REQUIRED') {
        return {
          ok: false,
          block: {
            code: 'LAIVOX_KEY_REQUIRED',
            ledger: 'membership',
            accountState: null,
            refundHeld: false,
            membershipAvailable: false,
            packAvailable: false,
            packOnSale: true,
            affectedMode,
            laivoxRoleCount,
          },
        }
      }
      return {
        ok: false,
        block: {
          code: 'LAIVOX_STATUS_UNKNOWN',
          retryable: true,
          ledger: 'membership',
          accountState: null,
          refundHeld: false,
          membershipAvailable: false,
          packAvailable: false,
          packOnSale: true,
          affectedMode,
          laivoxRoleCount,
        },
      }
    }
  }

  function buildCandidateReviewProofSnapshot({
    operationId,
    chapterId,
    candidateVersionId,
    candidateContentDigest,
    base,
    mode,
    engine,
    draftChoicesHash,
    droppedRoleIds,
    presetId,
    configDigest,
    targetPlanDigest,
    finalTargetStateDigest,
    oldAudioSnapshot,
    engines,
    chars,
    expiresAt,
  }) {
    return {
      v: 1,
      kind: 'candidate-review',
      operationId,
      chapterId,
      candidateVersionId,
      candidateContentDigest,
      base: {
        rev: base.rev,
        rolesRev: base.rolesRev,
        editorialSig: base.editorialSig ?? null,
      },
      mode,
      engine,
      draftChoicesHash,
      droppedRoleIds: Array.isArray(droppedRoleIds) ? [...droppedRoleIds] : [],
      presetId: presetId ?? null,
      configDigest,
      targetPlanDigest,
      finalTargetStateDigest,
      oldAudioHasAudio: Boolean(oldAudioSnapshot?.hasOldAudio),
      oldAudioScopeDigest: oldAudioSnapshot?.scopeDigest ?? '',
      oldAudioClearedAt: Number.isSafeInteger(oldAudioSnapshot?.audioClearedAt) ? oldAudioSnapshot.audioClearedAt : 0,
      engines,
      chars,
      expiresAt,
    }
  }

  function verifyCandidateReviewConfirmation(confirmation, expected) {
    let snap
    try {
      snap = verifyAiPlan(confirmation)
    } catch {
      throw Object.assign(new Error('PLAN_SIGNATURE_MISMATCH'), { details: { latestReview: expected.latestReview, reason: 'invalid_review_proof' } })
    }
    if (snap.v !== 1 || snap.kind !== 'candidate-review') {
      throw Object.assign(new Error('PLAN_SIGNATURE_MISMATCH'), { details: { latestReview: expected.latestReview, reason: 'invalid_review_proof' } })
    }
    if (!Number.isFinite(snap.expiresAt) || snap.expiresAt < Date.now()) {
      throw Object.assign(new Error('PLAN_SIGNATURE_MISMATCH'), { details: { latestReview: expected.latestReview, reason: 'review_proof_expired' } })
    }
    const left = { ...snap, expiresAt: undefined }
    const right = { ...expected.snapshot, expiresAt: undefined }
    if (stableCanonicalJson(left) !== stableCanonicalJson(right)) {
      throw Object.assign(new Error('PLAN_SIGNATURE_MISMATCH'), { details: { latestReview: expected.latestReview, reason: 'review_scope_changed' } })
    }
    return snap
  }

  async function prepareReplacementInternal(ids, input, signal, planSubject, { softReviewErrors = false } = {}) {
    if (!Array.isArray(ids) || ids.length !== 1 || typeof ids[0] !== 'string' || !ids[0]) {
      throw new Error('INVALID_INPUT')
    }
    if (input?.purpose && input.purpose !== 'generate') throw new Error('INVALID_INPUT')
    const chapterId = ids[0]
    const chapter = await library.chapter(chapterId)
    if (!chapter) throw new Error('CHAPTER_NOT_FOUND')
    const settings = (await library.settings?.())?.values ?? {}
    const mode = input?.mode === 'reading' ? 'reading' : 'multi'
    const engine = typeof input?.engine === 'string' && input.engine.trim()
      ? input.engine.trim()
      : (chapter.bookDefaultEngine || settings.engine || 'edge')
    if (!registry.isKnownEngine(engine, settings)) throw new Error('INVALID_INPUT')

    const rawBookRoles = (await library.roles?.(chapter.book)) ?? []
    const rawById = new Map(rawBookRoles.filter(Boolean).map(r => [r.id, r]))
    let targetChapter = chapter
    let baseTargetRoles = rawBookRoles
    const candidateVersionId = typeof input?.candidateVersionId === 'string' && input.candidateVersionId.trim()
      ? input.candidateVersionId.trim()
      : null
    let currentEditorialSig = editorialSignature(chapter.editorial)
    let effectivePresetId = typeof input?.presetId === 'string' && input.presetId.trim() ? input.presetId.trim() : null
    let candidatePreview = null

    if (candidateVersionId) {
      candidatePreview = await resolveCandidatePreview({
        library,
        chapter,
        rawRoles: rawBookRoles,
        candidateVersionId,
        presetId: effectivePresetId,
        forceOverwriteEdits: input?.forceOverwriteEdits === true,
        defaultEngine: chapter.bookDefaultEngine ?? settings.engine ?? engine,
      })
      targetChapter = candidatePreview.targetChapter
      baseTargetRoles = candidatePreview.targetRoles
      currentEditorialSig = candidatePreview.currentEditorialSig
      effectivePresetId = candidatePreview.effectivePresetId
    }

    const baseSpec = resolveGenerationOptions(
      { engine, mode, purpose: 'generate', clean: false, reuse: false },
      targetChapter,
      baseTargetRoles,
      { registry, settings },
    )
    if (baseSpec.cast) throw new Error('VERSION_CONFLICT')
    const spec = { ...baseSpec, purpose: 'generate', clean: false, cast: false, reuse: false, retake: false }
    delete spec.redoSalt

    const plain = plainSegments(targetChapter, spec)
    if (!plain) throw new Error('CHAPTER_EMPTY')

    const usedRoleIds = new Set(
      mode === 'reading'
        ? ['narrator']
        : plain.segments.map(seg => seg?.roleId || 'narrator'),
    )
    const baseTargetById = new Map(baseTargetRoles.filter(Boolean).map(r => [r.id, r]))
    const knownRolesById = new Map([...rawById.entries(), ...baseTargetById.entries()])
    const rawDraftInput = Array.isArray(input?.roleDraftChoices)
      ? input.roleDraftChoices
      : (Array.isArray(input?.draftChoices) ? input.draftChoices : [])

    const draftNorm = candidateVersionId && mode === 'multi'
      ? normalizeCandidateDraftChoices({
          rawChoices: rawDraftInput,
          roleRemap: candidatePreview?.roleRemap ?? {},
          validRoleIds: usedRoleIds,
          targetRolesById: baseTargetById,
          knownRolesById,
          isEngineKnown: id => registry.isKnownEngine(id, settings),
        })
      : {
          normalizedChoices: [],
          droppedRoleIds: [],
          droppedDetails: [],
          conflictRoleIds: [],
          invalidChoices: [],
          draftChoicesHash: computeNormalizedDraftHash([]),
        }

    const workingTargetRoles = candidateVersionId && mode === 'multi'
      ? applyNormalizedChoicesToRoles(baseTargetRoles, draftNorm.normalizedChoices, engine)
      : baseTargetRoles

    const effectiveRoles = mode === 'reading' && targetChapter.readingVoices != null
      ? projectVoiceRoles({ mode: 'reading', roles: workingTargetRoles, readingVoices: targetChapter.readingVoices })
      : workingTargetRoles
    const usedEngines = effectiveEnginesForChapter(chapterRolesInScope(effectiveRoles, targetChapter), engine, mode, {
      readingVoices: targetChapter.readingVoices ?? null,
    })

    let catalog = edgeVoices
    let sessionAccount = null
    let credentialFingerprint = null
    let laivoxCatalogBlock = null
    const unverifiedEngines = new Set()
    if (engine === 'laivox') {
      if (usedEngines.has('laivox')) {
        try {
          const session = await gatewayFor?.(undefined, signal)
          sessionAccount = session?.account ?? null
          credentialFingerprint = session?.credentialFingerprint ?? null
          catalog = await laivoxCatalog(session, signal, { refresh: input?.refreshCatalog === true })
        } catch (err) {
          if (signal?.aborted) throw err
          laivoxCatalogBlock = {
            code: err?.message === 'LAIVOX_KEY_REQUIRED' ? 'LAIVOX_KEY_REQUIRED' : 'LAIVOX_STATUS_UNKNOWN',
            ...(err?.message === 'LAIVOX_KEY_REQUIRED' ? {} : { retryable: true }),
            ledger: 'membership',
            accountState: null,
            refundHeld: false,
            membershipAvailable: false,
            packAvailable: false,
            packOnSale: true,
            affectedMode: 'default',
            laivoxRoleCount: 0,
          }
          unverifiedEngines.add('laivox')
          catalog = []
        }
      } else {
        catalog = []
      }
    } else if (isCustomEngineId(engine)) {
      if (usedEngines.has(engine)) {
        try {
          catalog = await registry.resolveCatalog(engine, { settings, roles: effectiveRoles, signal, refresh: input?.refreshCatalog === true })
        } catch (err) {
          if (signal?.aborted) throw err
          if (!softReviewErrors) throw err
          if (!registry.getManifest(engine, settings)?.configured) unverifiedEngines.add(engine)
          catalog = []
        }
      } else {
        catalog = []
      }
    }

    const narratorDefault = narratorDefaultFor(engine, sessionAccount, catalog, settings?.laivoxNarratorDefault)
    const manifests = registry.manifestMap(settings)
    const catalogsCache = new Map()
    if (engine === 'laivox' && catalog.length) {
      catalogsCache.set('laivox', catalog)
      catalogsCache.set('laivox:account', sessionAccount)
      catalogsCache.set('laivox:session', { account: sessionAccount, credentialFingerprint })
    }
    const mixed = await resolveMixedCatalogs({
      engine,
      mode,
      roles: effectiveRoles,
      readingVoices: targetChapter.readingVoices ?? null,
      chapter: targetChapter,
      settings,
      registry,
      gatewayFor,
      primaryCatalog: catalog,
      signal,
      refresh: input?.refreshCatalog === true,
      catalogsCache,
      loadLaivoxCatalog: laivoxCatalog,
    })
    const needsLaivoxForUnverified = Boolean(
      laivoxCatalogBlock
      || ((mixed.usedEngines?.has?.('laivox') || usedEngines.has('laivox'))
        && !(mixed.catalogs?.laivox?.length || (engine === 'laivox' && catalog.length))),
    )
    if (mixed.freshnessStatus !== 'verified' || laivoxCatalogBlock) {
      for (const eng of mixed.usedEngines ?? []) {
        if (eng === 'laivox' && !(mixed.catalogs?.laivox?.length || (engine === 'laivox' && catalog.length))) {
          unverifiedEngines.add('laivox')
        } else if (isCustomEngineId(eng) && !registry.getManifest(eng, settings)?.configured) {
          unverifiedEngines.add(eng)
        }
      }
    }
    if (sessionAccount === null && credentialFingerprint === null && mixed.laivoxSession) {
      sessionAccount = mixed.laivoxSession.account ?? null
      credentialFingerprint = mixed.laivoxSession.credentialFingerprint ?? null
    }

    const lexiconRules = (await library.listEffectiveLexicon?.(chapter.book)) ?? []
    const configDigest = computeReplacementConfigDigest({
      presetId: candidatePreview?.preset?.id ?? effectivePresetId,
      presetVoiceMap: candidatePreview?.preset?.voiceMap ?? null,
      trimSilence: Boolean(settings?.audioDsp?.trimSilence),
      lexiconRules,
    })
    const oldAudioSnapshot = await library.inspectChapterAudioScope(chapterId)
    const blocking = typeof library.inspectChapterGuardBlocking === 'function'
      ? await library.inspectChapterGuardBlocking(chapterId)
      : null
    const exporting = Boolean(isScopeBusyCheck({ book: chapter.book, chapter: chapterId }))
    const operationId = typeof input?.operationId === 'string' && input.operationId.trim()
      ? input.operationId.trim()
      : randomUUID()

    if ((mixed.freshnessStatus !== 'verified' || laivoxCatalogBlock) && !softReviewErrors) {
      if (needsLaivoxForUnverified) {
        const earlyRowSummary = {
          id: chapter.id,
          book: chapter.book,
          rev: chapter.rev,
          rolesRev: chapter.rolesRev,
          editorialResultJob: chapter.editorial?.resultJob ?? null,
          characters: chapter.characters ?? [...String(chapter.text ?? '')].length,
          spec,
        }
        const earlySynthBlock = (await resolveSynthQuotaBlock(
          [earlyRowSummary],
          { ...input, purpose: 'generate', engine, mode },
          signal,
          {
            usesLaivox: true,
            affectedMode: engine === 'laivox' ? 'default' : 'mixed',
            laivoxRoleCount: engine === 'laivox' ? 0 : Math.max(1, [...usedRoleIds].filter(rid => {
              const role = effectiveRoles.find(r => r.id === rid)
              const ov = role?.voices?.override
              return ov?.engine === 'laivox'
            }).length),
          },
        )) ?? laivoxCatalogBlock
        if (earlySynthBlock) {
          const earlyBaseInfo = {
            rev: chapter.rev,
            rolesRev: chapter.rolesRev,
            editorialResultJob: chapter.editorial?.resultJob ?? null,
            editorialSig: currentEditorialSig,
            playbackRev: oldAudioSnapshot.playbackRev,
            playbackSnapshot: oldAudioSnapshot.playback,
          }
          return {
            rows: [earlyRowSummary],
            characters: earlyRowSummary.characters,
            clean: 0,
            cast: 0,
            needsModel: false,
            synthBlock: earlySynthBlock,
            aiPlan: { selection: null, requests: 0, clean: 0, cast: 0, provisional: false, confirmation: null },
            costPlan: null,
            replacement: {
              chapterId: chapter.id,
              bookId: chapter.book,
              mode,
              engine,
              base: earlyBaseInfo,
              candidateVersionId,
              candidateContentDigest: candidatePreview?.candidateContentDigest ?? null,
              currentEditorialSig,
              presetId: effectivePresetId,
              configDigest,
              targetPlanDigest: null,
              oldAudioSnapshot,
              blocking,
              exporting,
            },
            _internal: {
              serverRolePatches: [],
              configDigest,
              finalTargetStateDigest: null,
              usedRoleIds: [...usedRoleIds],
              usesLaivox: true,
              affectedMode: engine === 'laivox' ? 'default' : 'mixed',
              laivoxRoleCount: earlySynthBlock.laivoxRoleCount ?? 0,
              laivoxAccount: sessionAccount,
              laivoxCredentialFingerprint: credentialFingerprint,
              narratorDefault,
              catalog,
              targetEditorialRemoved: targetChapter.editorial?.removed ?? [],
              expectedProofSnapshot: null,
            },
          }
        }
      }
      throw new Error('VOICE_UNAVAILABLE')
    }

    let planned
    try {
      planned = toSynthesisParts(
        plain.segments,
        narratorDefault ? { ...spec, laivoxNarratorDefault: narratorDefault } : spec,
        plain.version,
        effectiveRoles,
        catalog,
        scriptVariant(targetChapter.text),
        targetChapter.voiceRule,
        {
          speakText: plain.version === 3 ? 'extract-v1' : 'role-prefix-v1',
          roles: effectiveRoles,
          readingVoices: targetChapter.readingVoices ?? null,
          manifests,
          catalogs: mixed.catalogs,
          lexiconRules,
          trimSilence: Boolean(settings?.audioDsp?.trimSilence),
          redoSalt: null,
        },
      )
    } catch (error) {
      if (softReviewErrors && candidateVersionId) {
        const catalogOffline = usedEngines.has('laivox') && unverifiedEngines.has('laivox') && error?.message === 'VOICE_CATALOG_EMPTY'
        return {
          candidateReview: {
            chapterId: chapter.id,
            bookId: chapter.book,
            mode,
            engine,
            operationId,
            candidateVersionId,
            candidateContentDigest: candidatePreview?.candidateContentDigest ?? null,
            isReplacement: true,
            base: {
              rev: chapter.rev,
              rolesRev: chapter.rolesRev,
              editorialResultJob: chapter.editorial?.resultJob ?? null,
              editorialSig: currentEditorialSig,
              playbackRev: oldAudioSnapshot.playbackRev,
              playbackSnapshot: oldAudioSnapshot.playback,
            },
            reviewState: 'invalid',
            required: true,
            requiresReview: true,
            blocked: true,
            blockedReason: catalogOffline ? 'CATALOG_UNVERIFIED' : (error?.message || 'VOICE_UNAVAILABLE'),
            roles: [],
            roleRemap: candidatePreview?.roleRemap ?? {},
            draftChoices: draftNorm.normalizedChoices,
            draftChoicesHash: draftNorm.draftChoicesHash,
            droppedRoleIds: draftNorm.droppedRoleIds,
            droppedDetails: draftNorm.droppedDetails,
            conflictRoleIds: draftNorm.conflictRoleIds,
            invalidChoices: draftNorm.invalidChoices,
            byEngine: [],
            newParts: 0,
            newChars: 0,
            reusedParts: 0,
            oldAudioSnapshot,
            blocking,
            exporting,
            previewCostPlan: null,
            costPlan: null,
            candidateReviewProof: null,
          },
        }
      }
      throw error
    }
    if (!planned?.parts?.length) throw new Error('CHAPTER_EMPTY')

    const enginesMeta = typeof registry.listManifests === 'function' ? registry.listManifests(settings) : []
    const byEngine = summarizeByEngine(planned.parts, new Set(), engine, enginesMeta)
    const newParts = planned.parts.length
    const newChars = byEngine.reduce((sum, item) => sum + item.newChars, 0)
    const actualEngines = [...new Set(byEngine.map(item => item.engine))].sort()

    function buildPlanDisplayRoles() {
      const partsByRole = new Map()
      const voiceByRoleFromPlan = new Map()
      for (const part of planned.parts) {
        const rid = mode === 'reading' ? 'narrator' : (part.roleId || 'narrator')
        partsByRole.set(rid, (partsByRole.get(rid) ?? 0) + 1)
        if (!voiceByRoleFromPlan.has(rid)) voiceByRoleFromPlan.set(rid, part)
      }
      const workingById = new Map(effectiveRoles.map(role => [role.id, role]))
      if (!workingById.has('narrator')) {
        workingById.set('narrator', { id: 'narrator', name: '旁白', gender: '', age: '', voices: {} })
      }
      const autoVoiceMap = new Map([...voiceByRoleFromPlan.entries()].map(([rid, p]) => [rid, p.voiceId]))
      const catalogsByEngine = mixed.catalogs ?? { [engine]: catalog }
      const choiceSet = new Set(draftNorm.normalizedChoices.map(c => c.roleId))
      const list = []
      for (const [rid, partCount] of partsByRole.entries()) {
        const role = workingById.get(rid) ?? { id: rid, name: rid, gender: '', age: '', voices: {} }
        const plannedPart = voiceByRoleFromPlan.get(rid)
        const info = resolveRoleVoice(role, engine, autoVoiceMap, {
          engines: enginesMeta,
          catalogsByEngine,
          defaultCatalog: catalog,
        })
        const effectiveEngine = plannedPart?.engine || info.engine || engine
        const effectiveVoiceId = plannedPart?.voiceId || info.voiceId || ''
        const hasDraft = Boolean(candidateVersionId && mode === 'multi' && choiceSet.has(rid))
        const historyCandidate = role.voices?.historyCandidates?.[engine] ?? null
        const roleOrigin = candidateVersionId && mode === 'multi'
          ? classifyRoleOrigin({
              roleId: rid,
              rawRole: rawById.get(rid) ?? null,
              explicitNewRoleIds: candidatePreview?.createdRoleIds ?? null,
              remappedExistingRoleIds: candidatePreview?.remappedExistingRoleIds ?? null,
            })
          : 'existing'
        const locked = mode === 'reading'
          ? Boolean(targetChapter.readingVoices?.locked === true)
          : Boolean(baseTargetById.get(rid)?.voices?.locked === true)
        list.push({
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
          locked,
          roleOrigin,
          partCount,
          historyCandidate,
        })
      }
      list.sort((a, b) => (a.roleId === 'narrator' ? -1 : b.roleId === 'narrator' ? 1 : a.name.localeCompare(b.name)))
      return list
    }

    const displayRoles = buildPlanDisplayRoles()
    const resolvedScriptProvider = typeof targetChapter.editorial?.provider === 'string' && targetChapter.editorial.provider.trim()
      ? targetChapter.editorial.provider.trim()
      : null
    const planDisplay = {
      scriptProvider: resolvedScriptProvider,
      targetRoles: displayRoles.map(role => ({
        roleId: role.roleId,
        name: role.name,
        engine: role.engine,
        engineLabel: role.engineLabel,
        voiceId: role.voiceId,
        voiceName: role.voiceName,
        partCount: role.partCount,
        confirmed: role.confirmed,
        locked: role.locked,
      })),
      newParts,
      newChars,
      reusedParts: 0,
      clearOldAudio: Boolean(oldAudioSnapshot?.hasOldAudio),
      reusable: false,
      byEngine,
      actualEngines,
    }

    // 仅候选采用（多角色）进入候选核对推导、草稿冲突检查与服务端角色补丁生成；普通全量重做绝不触发候选写入副作用
    let resolvedRoles = []
    let serverRolePatches = []
    let reviewState = 'ready'
    let reviewRequired = false
    let reviewBlocked = false
    let reviewBlockedReason = null
    if (candidateVersionId && mode === 'multi') {
      resolvedRoles = displayRoles
      const hasConflict = draftNorm.conflictRoleIds.length > 0
      const hasInvalid = draftNorm.invalidChoices.length > 0
      const hasUnverified = resolvedRoles.some(r => r.reason === 'catalog_unverified')
      reviewState = (hasConflict || hasInvalid || hasUnverified)
        ? 'invalid'
        : deriveCastReviewState({
            chapter: targetChapter,
            roles: effectiveRoles,
            resolvedRoles,
            mode: 'multi',
            hasGaps: Boolean(targetChapter.editorial?.gaps?.length),
          })
      reviewBlocked = reviewState === 'invalid' || hasConflict || hasInvalid
      reviewRequired = reviewState === 'required' || reviewBlocked
      if (hasConflict) reviewBlockedReason = 'DRAFT_CHOICE_CONFLICT'
      else if (hasInvalid) reviewBlockedReason = draftNorm.invalidChoices[0]?.reason === 'role_locked' ? 'ROLE_LOCKED' : 'INVALID_DRAFT_CHOICE'
      else if (hasUnverified) reviewBlockedReason = 'CATALOG_UNVERIFIED'
      else if (reviewBlocked) reviewBlockedReason = 'CAST_VOICE_UNAVAILABLE'

      if (!reviewBlocked) {
        serverRolePatches = buildServerCandidateRolePatches({
          resolvedRoles,
          normalizedChoices: draftNorm.normalizedChoices,
          contextEngine: engine,
          targetRolesById: baseTargetById,
        })
      }
    }

    const projectedFinalRoles = serverRolePatches.length
      ? applyServerRolePatchesReadonly(baseTargetRoles, serverRolePatches)
      : baseTargetRoles
    const finalTargetStateDigest = computeFinalTargetStateDigest({
      roles: projectedFinalRoles,
      editorial: targetChapter.editorial,
      usedRoleIds,
    })

    const targetPlanDigest = createHash('sha256')
      .update(stableCanonicalJson({
        mode,
        engine,
        candidateVersionId,
        candidateContentDigest: candidatePreview?.candidateContentDigest ?? null,
        draftChoicesHash: draftNorm.draftChoicesHash,
        configDigest,
        finalTargetStateDigest,
        parts: planned.parts.map(p => ({ key: p.key, engine: p.engine ?? engine, voiceId: p.voiceId })),
      }))
      .digest('hex')

    const rowSummary = {
      id: chapter.id,
      book: chapter.book,
      rev: chapter.rev,
      rolesRev: chapter.rolesRev,
      editorialResultJob: chapter.editorial?.resultJob ?? null,
      characters: chapter.characters ?? [...String(chapter.text ?? '')].length,
      spec,
    }
    const usesLaivox = actualEngines.includes('laivox')
    const laivoxRoleIds = new Set(
      planned.parts.filter(p => (p.engine ?? engine) === 'laivox').map(p => p.roleId || 'narrator'),
    )
    const synthBlock = await resolveSynthQuotaBlock(
      [rowSummary],
      { ...input, purpose: 'generate', engine, mode },
      signal,
      {
        usesLaivox,
        affectedMode: engine === 'laivox' ? 'default' : 'mixed',
        laivoxRoleCount: laivoxRoleIds.size,
      },
    )

    if (usesLaivox && sessionAccount === null && credentialFingerprint === null && typeof gatewayFor === 'function') {
      try {
        const gw = await gatewayFor(undefined, signal)
        sessionAccount = gw?.account ?? null
        credentialFingerprint = gw?.credentialFingerprint ?? null
      } catch (err) {
        if (signal?.aborted) throw err
      }
    }

    const engineIdentities = actualEngines.map(eng =>
      engineCostIdentity(eng, settings, eng === 'laivox' ? sessionAccount : null, eng === 'laivox' ? credentialFingerprint : null),
    )
    const effectiveEngineIdentities = engineIdentities.length
      ? engineIdentities
      : [engineCostIdentity(engine, settings, sessionAccount, credentialFingerprint)]
    const libraryKey = typeof library.libraryId === 'function' ? await library.libraryId() : 'local'
    const costPlan = buildCostPlan({
      operationId,
      libraryId: libraryKey,
      planSubject: planSubject ?? input?.planSubject ?? null,
      purpose: 'generate',
      scope: {
        replacement: true,
        chapterId: chapter.id,
        rev: chapter.rev,
        rolesRev: chapter.rolesRev,
        editorialResultJob: chapter.editorial?.resultJob ?? null,
        mode,
        engine,
        candidateVersionId,
        ...(candidatePreview ? { candidateContentDigest: candidatePreview.candidateContentDigest } : {}),
        forceOverwriteEdits: input?.forceOverwriteEdits === true,
        presetId: effectivePresetId,
        configDigest,
        ...(candidateVersionId ? {
          draftChoicesHash: draftNorm.draftChoicesHash,
          droppedRoleIds: draftNorm.droppedRoleIds,
          finalTargetStateDigest,
        } : {}),
        targetPlanDigest,
        oldAudioHasAudio: oldAudioSnapshot.hasOldAudio,
        oldAudioScopeDigest: oldAudioSnapshot.scopeDigest,
        oldAudioClearedAt: oldAudioSnapshot.audioClearedAt,
        newParts,
        newChars,
        reusedParts: 0,
        approvedNewChars: newChars,
        byEngine,
        redoSalt: null,
      },
      engines: effectiveEngineIdentities,
      segments: newParts,
      chars: newChars,
      modelRequests: 0,
      provisional: false,
    })

    const baseInfo = {
      rev: chapter.rev,
      rolesRev: chapter.rolesRev,
      editorialResultJob: chapter.editorial?.resultJob ?? null,
      editorialSig: currentEditorialSig,
      playbackRev: oldAudioSnapshot.playbackRev,
      playbackSnapshot: oldAudioSnapshot.playback,
    }

    let candidateReview = null
    let expectedProofSnapshot = null
    if (candidateVersionId) {
      const requiresReview = Boolean(
        mode === 'multi'
        && (reviewRequired || reviewBlocked || draftNorm.normalizedChoices.length > 0 || draftNorm.droppedRoleIds.length > 0),
      )
      expectedProofSnapshot = buildCandidateReviewProofSnapshot({
        operationId,
        chapterId: chapter.id,
        candidateVersionId,
        candidateContentDigest: candidatePreview.candidateContentDigest,
        base: baseInfo,
        mode,
        engine,
        draftChoicesHash: draftNorm.draftChoicesHash,
        droppedRoleIds: draftNorm.droppedRoleIds,
        presetId: effectivePresetId,
        configDigest,
        targetPlanDigest,
        finalTargetStateDigest,
        oldAudioSnapshot,
        engines: costPlan.engines,
        chars: costPlan.chars,
        expiresAt: Date.now() + CANDIDATE_REVIEW_TTL_MS,
      })
      const candidateReviewProof = !reviewBlocked ? signAiPlan(expectedProofSnapshot) : null
      candidateReview = {
        chapterId: chapter.id,
        bookId: chapter.book,
        mode,
        engine,
        operationId,
        candidateVersionId,
        candidateContentDigest: candidatePreview.candidateContentDigest,
        isReplacement: true,
        base: baseInfo,
        reviewState,
        required: reviewRequired,
        requiresReview,
        blocked: reviewBlocked,
        ...(reviewBlockedReason ? { blockedReason: reviewBlockedReason } : {}),
        roles: resolvedRoles,
        roleRemap: candidatePreview.roleRemap,
        draftChoices: draftNorm.normalizedChoices,
        draftChoicesHash: draftNorm.draftChoicesHash,
        droppedRoleIds: draftNorm.droppedRoleIds,
        droppedDetails: draftNorm.droppedDetails,
        conflictRoleIds: draftNorm.conflictRoleIds,
        invalidChoices: draftNorm.invalidChoices,
        byEngine,
        newParts,
        newChars,
        reusedParts: 0,
        targetPlanDigest,
        oldAudioSnapshot,
        blocking,
        exporting,
        ...(synthBlock ? { synthBlock } : {}),
        previewCostPlan: costPlan,
        costPlan,
        candidateReviewProof,
      }
    }

    return {
      rows: [rowSummary],
      characters: newChars,
      clean: 0,
      cast: 0,
      needsModel: false,
      incrementalQuote: {
        newParts,
        reusedParts: 0,
        newChars,
        impactSig: null,
        missingKeys: planned.parts.map(p => p.key),
        mode,
        engine,
        provider: resolvedScriptProvider,
        byEngine,
        actualEngines,
        canInstantSwitch: false,
      },
      planDisplay,
      ...(synthBlock ? { synthBlock } : {}),
      aiPlan: { selection: null, requests: 0, clean: 0, cast: 0, provisional: false, confirmation: null },
      costPlan,
      ...(candidateReview ? { candidateReview } : {}),
      replacement: {
        chapterId: chapter.id,
        bookId: chapter.book,
        mode,
        engine,
        base: baseInfo,
        candidateVersionId,
        candidateContentDigest: candidatePreview?.candidateContentDigest ?? null,
        currentEditorialSig,
        presetId: effectivePresetId,
        configDigest,
        targetPlanDigest,
        oldAudioSnapshot,
        blocking,
        exporting,
      },
      _internal: {
        serverRolePatches,
        configDigest,
        finalTargetStateDigest,
        usedRoleIds: [...usedRoleIds],
        usesLaivox,
        affectedMode: engine === 'laivox' ? 'default' : 'mixed',
        laivoxRoleCount: laivoxRoleIds.size,
        laivoxAccount: usesLaivox ? sessionAccount : null,
        laivoxCredentialFingerprint: usesLaivox ? credentialFingerprint : null,
        narratorDefault,
        catalog,
        targetEditorialRemoved: targetChapter.editorial?.removed ?? [],
        expectedProofSnapshot,
      },
    }
  }

  async function prepareReplacement(ids, input, signal, planSubject) {
    const full = await prepareReplacementInternal(ids, input, signal, planSubject)
    const { _internal: _hidden, ...publicResult } = full
    return publicResult
  }

  async function prepareCandidateReview({
    chapterId,
    candidateVersionId,
    engine = null,
    mode = 'multi',
    draftChoices = null,
    operationId = null,
    presetId = null,
    forceOverwriteEdits = false,
    refreshCatalog = false,
    signal,
    planSubject = null,
  } = {}) {
    if (typeof chapterId !== 'string' || !chapterId || typeof candidateVersionId !== 'string' || !candidateVersionId.trim()) {
      throw new Error('INVALID_INPUT')
    }
    const full = await prepareReplacementInternal(
      [chapterId],
      {
        replacement: true,
        candidateVersionId: candidateVersionId.trim(),
        engine,
        mode,
        roleDraftChoices: Array.isArray(draftChoices) ? draftChoices : [],
        operationId,
        presetId,
        forceOverwriteEdits: forceOverwriteEdits === true,
        refreshCatalog: refreshCatalog === true,
      },
      signal,
      planSubject,
      { softReviewErrors: true },
    )
    return full.candidateReview
  }

  function normalizeOldAudioAuth(input) {
    const raw = input?.oldAudioAuthorization
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return {
        confirmed: raw.confirmed === true,
        hasOldAudio: raw.hasOldAudio === true,
        scopeDigest: typeof raw.scopeDigest === 'string' ? raw.scopeDigest : '',
        audioClearedAt: Number.isSafeInteger(raw.audioClearedAt) ? raw.audioClearedAt : 0,
      }
    }
    if (
      Object.hasOwn(input ?? {}, 'clearAudioConfirmed')
      || Object.hasOwn(input ?? {}, 'expectedOldAudioScopeDigest')
      || Object.hasOwn(input ?? {}, 'expectedOldAudioHasAudio')
    ) {
      return {
        confirmed: input.clearAudioConfirmed === true,
        hasOldAudio: input.expectedOldAudioHasAudio === true,
        scopeDigest: typeof input.expectedOldAudioScopeDigest === 'string' ? input.expectedOldAudioScopeDigest : '',
        audioClearedAt: Number.isSafeInteger(input.expectedAudioClearedAt) ? input.expectedAudioClearedAt : 0,
      }
    }
    return null
  }

  function replacementReceiptInput(chapterId, input, auth) {
    const rawDrafts = Array.isArray(input?.roleDraftChoices)
      ? input.roleDraftChoices
      : (Array.isArray(input?.draftChoices) ? input.draftChoices : [])
    const reviewSnap = input?.candidateReviewConfirmation?.snapshot
    const reviewScopeDigest = reviewSnap && typeof reviewSnap === 'object' && !Array.isArray(reviewSnap)
      ? createHash('sha256').update(stableCanonicalJson({ ...reviewSnap, expiresAt: undefined })).digest('hex').slice(0, 32)
      : null
    return {
      operationId: input?.operationId,
      replacement: true,
      chapter: chapterId,
      mode: input?.mode === 'reading' ? 'reading' : 'multi',
      engine: typeof input?.engine === 'string' ? input.engine.trim() : null,
      baseRev: Number.isSafeInteger(input?.base?.rev)
        ? input.base.rev
        : (Array.isArray(input?.bases) && input.bases.length === 1 && input.bases[0]?.id === chapterId && Number.isSafeInteger(input.bases[0]?.rev) ? input.bases[0].rev : null),
      baseRolesRev: Number.isSafeInteger(input?.base?.rolesRev)
        ? input.base.rolesRev
        : (Array.isArray(input?.bases) && input.bases.length === 1 && input.bases[0]?.id === chapterId && Number.isSafeInteger(input.bases[0]?.rolesRev) ? input.bases[0].rolesRev : null),
      candidateVersionId: typeof input?.candidateVersionId === 'string' && input.candidateVersionId.trim() ? input.candidateVersionId.trim() : null,
      forceOverwriteEdits: input?.forceOverwriteEdits === true,
      presetId: typeof input?.presetId === 'string' && input.presetId.trim() ? input.presetId.trim() : null,
      focusStart: Number.isSafeInteger(input?.focusStart) ? input.focusStart : null,
      expectedTargetPlanDigest: typeof input?.expectedTargetPlanDigest === 'string' ? input.expectedTargetPlanDigest : null,
      ...(rawDrafts.length ? { roleDraftChoicesHash: computeNormalizedDraftHash(rawDrafts) } : {}),
      ...(reviewScopeDigest ? { reviewScopeDigest } : {}),
      ...(Array.isArray(input?.confirmedPausedJobIds) && input.confirmedPausedJobIds.length
        ? { confirmedPausedJobIds: [...new Set(input.confirmedPausedJobIds)].sort() }
        : {}),
      oldAudioAuthorization: auth ? {
        confirmed: auth.confirmed === true,
        hasOldAudio: auth.hasOldAudio === true,
        scopeDigest: auth.scopeDigest ?? '',
        audioClearedAt: auth.audioClearedAt ?? 0,
      } : null,
    }
  }

  async function enqueueReplacement(ids, input, signal, options = {}) {
    assertTermsAccepted(await library.settings())
    if (!Array.isArray(ids) || ids.length !== 1 || typeof ids[0] !== 'string' || !ids[0]) {
      throw new Error('INVALID_INPUT')
    }
    const chapterId = ids[0]
    const oldAudioAuthorization = normalizeOldAudioAuth(input)
    const receipt = receiptFor('replace-audio', replacementReceiptInput(chapterId, input, oldAudioAuthorization))
    const previous = await library.operation(receipt.id, receipt)
    if (previous) {
      const liveJob = previous.jobId ? await library.job(previous.jobId) : null
      if (!liveJob) throw new Error('JOB_NOT_FOUND')
      return { ...previous, job: liveJob, jobs: [liveJob], replay: true }
    }
    if (!oldAudioAuthorization) throw new Error('INVALID_INPUT')

    // 排他区外完成所有只读准备、权限核验、审阅校验与费用校验，绝不持锁跨网络
    const prepared = await prepareReplacementInternal(ids, input, signal, options.planSubject)
    const internal = prepared._internal
    if (prepared.synthBlock) {
      throw synthBlockToError(prepared.synthBlock)
    }

    const rep = prepared.replacement
    if (rep.candidateVersionId) {
      const candReview = prepared.candidateReview
      if (candReview?.blocked) {
        const code = candReview.blockedReason === 'DRAFT_CHOICE_CONFLICT' || candReview.blockedReason === 'INVALID_DRAFT_CHOICE' || candReview.blockedReason === 'ROLE_LOCKED'
          ? 'INVALID_INPUT'
          : 'CAST_VOICE_UNAVAILABLE'
        throw Object.assign(new Error(code), { details: { latestReview: candReview, reason: candReview.blockedReason } })
      }
      if (candReview?.requiresReview) {
        if (!input?.candidateReviewConfirmation) {
          throw Object.assign(new Error('CONFIRMATION_REQUIRED'), { details: { latestReview: candReview, reason: 'cast_review_required' } })
        }
        verifyCandidateReviewConfirmation(input.candidateReviewConfirmation, {
          snapshot: internal.expectedProofSnapshot,
          latestReview: candReview,
        })
      }
    }

    const liveOld = rep.oldAudioSnapshot
    if (liveOld.hasOldAudio && oldAudioAuthorization.confirmed !== true) {
      throw Object.assign(new Error('CONFIRMATION_REQUIRED'), { details: { oldAudioSnapshot: liveOld } })
    }
    if (
      Boolean(oldAudioAuthorization.hasOldAudio) !== liveOld.hasOldAudio
      || oldAudioAuthorization.scopeDigest !== liveOld.scopeDigest
      || oldAudioAuthorization.audioClearedAt !== liveOld.audioClearedAt
    ) {
      throw Object.assign(new Error('PLAN_SIGNATURE_MISMATCH'), { details: { latestOldAudio: liveOld } })
    }
    if (typeof input?.expectedTargetPlanDigest === 'string' && input.expectedTargetPlanDigest && input.expectedTargetPlanDigest !== rep.targetPlanDigest) {
      throw Object.assign(new Error('PLAN_SIGNATURE_MISMATCH'), { details: { latestTargetPlanDigest: rep.targetPlanDigest } })
    }

    const submittedBase = input?.base && typeof input.base === 'object'
      ? input.base
      : (Array.isArray(input?.bases) && input.bases.length === 1 && input.bases[0]?.id === chapterId ? input.bases[0] : null)
    if (!submittedBase || !Number.isSafeInteger(submittedBase.rev) || !Number.isSafeInteger(submittedBase.rolesRev) || !Number.isSafeInteger(submittedBase.playbackRev)) {
      throw new Error('INVALID_INPUT')
    }
    if (
      submittedBase.rev !== rep.base.rev
      || submittedBase.rolesRev !== rep.base.rolesRev
      || (Object.hasOwn(submittedBase, 'editorialResultJob') && (submittedBase.editorialResultJob ?? null) !== (rep.base.editorialResultJob ?? null))
    ) {
      throw Object.assign(new Error('VERSION_CONFLICT'), { details: rep.base })
    }

    if (prepared.costPlan?.requiresConfirmation) {
      if (!input.costConfirmation) throw confirmationRequiredError(prepared.costPlan)
      verifyCostConfirmation(input.costConfirmation, {
        costPlan: prepared.costPlan,
        planSubject: options.planSubject ?? input.planSubject ?? null,
        purpose: 'generate',
      })
    }

    const row = prepared.rows[0]
    const narrator = row.spec?.engine === 'laivox'
      ? (internal.narratorDefault ?? LAIVOX_DEFAULT_NARRATOR)
      : null
    const baseSpec = freezeNarrator({
      ...row.spec,
      purpose: 'generate',
      clean: false,
      cast: false,
      reuse: false,
      retake: false,
      ...(Number.isSafeInteger(input?.focusStart) && input.focusStart >= 0 ? { focusStart: input.focusStart } : {}),
    }, narrator)
    delete baseSpec.redoSalt
    delete baseSpec.presetId
    const readingKey = await readingKeyFor(
      chapterId,
      baseSpec,
      internal.catalog ?? null,
      { removed: internal.targetEditorialRemoved },
    )
    const finalSpec = readingKey ? { ...baseSpec, readingKey } : baseSpec
    signal?.throwIfAborted()

    const priority = Number.isSafeInteger(options.priority) ? options.priority : await library.reserveJobPriority()
    const newJobId = randomUUID()
    const libraryKey = typeof library.libraryId === 'function' ? await library.libraryId() : 'local'
    const grant = {
      operationId: receipt.id,
      ownerId: libraryKey,
      scopeSubject: prepared.costPlan?.scopeSubject ?? libraryKey,
      purpose: 'generate',
      planDigest: prepared.costPlan?.digest ?? receipt.digest,
      scope: { ...prepared.costPlan.scope, authorizedEngines: prepared.costPlan.engines },
      termsVersion: CURRENT_TERMS_VERSION,
      range: { ranges: null, partIds: null },
      kind: receipt.kind,
      receipt: null,
    }
    const candidatePayload = rep.candidateVersionId ? {
      versionId: rep.candidateVersionId,
      currentEditorialSig: rep.currentEditorialSig,
      forceOverwriteEdits: input?.forceOverwriteEdits === true,
      presetId: rep.presetId,
    } : null
    const allowCancelPaused = input?.allowCancelPaused === undefined ? 'safe-synth' : input.allowCancelPaused
    const runExclusive = fn => guardScopeExport
      ? guardScopeExport({ book: rep.bookId, chapter: chapterId }, fn)
      : guardBookExport(rep.bookId, fn)

    let committed = null
    for (let permRetry = 0; permRetry < 2; permRetry += 1) {
      // 排他区外获取最新短时权限快照，避免 prepare 与进入锁之间的 await 窗口发生静默失效
      const livePerm = await verifyLiveSynthPermissionForReplacement({
        usesLaivox: internal.usesLaivox,
        affectedMode: internal.affectedMode,
        laivoxRoleCount: internal.laivoxRoleCount,
        expectedCredentialFingerprint: internal.laivoxCredentialFingerprint,
        expectedAccount: internal.laivoxAccount,
        signal,
      })
      if (!livePerm.ok) {
        if (livePerm.identityChanged) {
          throw Object.assign(new Error('PLAN_SIGNATURE_MISMATCH'), { details: { reason: 'credential_changed' } })
        }
        throw synthBlockToError(livePerm.block)
      }
      signal?.throwIfAborted()

      let staleAfterLockWait = false
      await runExclusive(async () => {
        if (internal.usesLaivox && (Date.now() - livePerm.checkedAt) > SYNTH_PERM_FRESH_WINDOW_MS) {
          staleAfterLockWait = true
          return
        }
        clearChapters.add(chapterId)
        try {
          if (flight?.job?.chapter === chapterId && !flight.controller.signal.aborted) {
            throw new Error('TASKS_BLOCK_SAVE')
          }
          committed = await library.replaceChapterAudio({
            chapter: chapterId,
            base: {
              rev: submittedBase.rev,
              rolesRev: submittedBase.rolesRev,
              editorialResultJob: Object.hasOwn(submittedBase, 'editorialResultJob') ? submittedBase.editorialResultJob : rep.base.editorialResultJob,
              playbackRev: submittedBase.playbackRev,
              playbackSnapshot: Object.hasOwn(submittedBase, 'playbackSnapshot') ? submittedBase.playbackSnapshot : undefined,
            },
            candidate: candidatePayload,
            oldAudioAuthorization,
            job: {
              id: newJobId,
              session: options.session ?? null,
              spec: finalSpec,
              priority,
            },
            rolePatches: internal.serverRolePatches,
            expectedConfigDigest: internal.configDigest,
            expectedFinalRolesDigest: internal.finalTargetStateDigest,
            usedRoleIds: internal.usedRoleIds,
            allowCancelPaused,
            confirmedPausedJobIds: Array.isArray(input?.confirmedPausedJobIds) ? input.confirmedPausedJobIds : null,
            confirmedPausedJobs: Array.isArray(input?.confirmedPausedJobs) ? input.confirmedPausedJobs : null,
            bookmarkStartOverride: Number.isSafeInteger(input?.bookmarkStartOverride) ? input.bookmarkStartOverride : undefined,
            receipt,
            grant,
          })
          if (!committed.replay) {
            invalidateAudioDiffCache(chapterId)
            if (typeof mediaEvict === 'function') {
              try {
                mediaEvict(chapterId, { keys: committed.clearedKeys ?? [], beforeAt: committed.audioClearedAt })
              } catch (err) {
                logger?.warn?.('Post-replacement cache evict failed (deferred to sweep): ' + (err?.message ?? err))
              }
            }
          }
        } finally {
          clearChapters.delete(chapterId)
        }
      })
      if (!staleAfterLockWait) break
      if (permRetry === 1) {
        throw synthBlockToError({
          code: 'LAIVOX_STATUS_UNKNOWN',
          retryable: true,
          ledger: 'membership',
          accountState: null,
          refundHeld: false,
          membershipAvailable: false,
          packAvailable: false,
          packOnSale: true,
          affectedMode: internal.affectedMode,
          laivoxRoleCount: internal.laivoxRoleCount,
        })
      }
    }

    if (!committed.replay && !options.deferKick) {
      await prefer(priority)
    }
    return { ...committed, jobs: committed?.job ? [committed.job] : [] }
  }

  async function prepare(ids, input, signal, planSubject) {
    if (input?.replacement === true) {
      return prepareReplacement(ids, input, signal, planSubject)
    }
    const result = await prepareCore(ids, input, signal, planSubject)
    if (input?.estimateAi !== true && !result?.aiPlan) {
      return attachCostPlan({ ...result, aiPlan: { requests: 0, provisional: false } }, input, planSubject, signal)
    }
    return attachCostPlan(result, input, planSubject, signal)
  }

  async function prepareCore(ids, input, signal, planSubject) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 500 || ids.some(id => typeof id !== 'string')) throw new Error('INVALID_INPUT')
    const rows = await library.prepareBatch([...new Set(ids)], input)
    const settings = (await library.settings?.())?.values ?? {}
    // 无论 estimateAi 真假，非 clean/cast 且无 preset/autoCastFallback 均统一走确定性增量报价
    const incrementalQuote = await computeIncrementalQuote(rows, input, settings, signal)
    const summarize = list => ({ rows: list, characters: list.reduce((total, row) => total + row.characters, 0),
      clean: list.filter(row => row.spec.clean).length, cast: list.filter(row => row.spec.cast).length,
      needsModel: list.some(row => row.spec.clean || row.spec.cast),
      ...(incrementalQuote ? { incrementalQuote } : {}) })
    if (input?.estimateAi !== true) return summarize(rows)
    signal?.throwIfAborted()
    if (input.retake === true) {
      const plain = rows.map(row => ({ ...row, spec: { ...row.spec, clean: false, cast: false, reuse: true } }))
      const synthBlock = await resolveSynthQuotaBlock(plain, input, signal)
      return {
        ...summarize(plain),
        needsModel: false,
        ...(synthBlock ? { synthBlock } : {}),
        aiPlan: { selection: null, requests: 0, clean: 0, cast: 0, provisional: false, confirmation: null },
      }
    }
    const synthBlock = await resolveSynthQuotaBlock(rows, input, signal)
    if (!summarize(rows).needsModel) {
      return {
        ...summarize(rows),
        ...(synthBlock ? { synthBlock } : {}),
        aiPlan: { selection: null, requests: 0, clean: 0, cast: 0, provisional: false, confirmation: null },
      }
    }
    const modelRows = rows.filter(row => row.spec.clean || row.spec.cast)
    const needsCloud = modelRows.some(row => normalizeEditorialProvider(row.spec.editorialProvider) === EDITORIAL_PROVIDER_CLOUD)
    const needsLocalModel = modelRows.some(row => normalizeEditorialProvider(row.spec.editorialProvider) !== EDITORIAL_PROVIDER_CLOUD)
    let cloudQuota = null
    let cloudBlockCode = null
    if (needsCloud) {
      try {
        cloudQuota = await resolveCloudEditorialQuota(signal)
      } catch (error) {
        const code = error?.code || error?.message || ''
        if (['LAIVOX_KEY_REQUIRED', 'DSH_AI_QUOTA_REQUIRED', 'DSH_AI_DISABLED', 'LAIVOX_AI_REFUND_PENDING'].includes(code)) {
          cloudBlockCode = code
        } else {
          throw error
        }
      }
    }
    if (cloudBlockCode) {
      return {
        ...summarize(rows),
        cloudBlockCode,
        ...(synthBlock ? { synthBlock } : {}),
        aiPlan: {
          selection: { provider: EDITORIAL_PROVIDER_CLOUD, model: EDITORIAL_PROVIDER_CLOUD, name: 'LaiVox 精编' },
          requests: 0, clean: 0, cast: 0, provisional: false, confirmation: null,
        },
      }
    }
    const resolved = needsLocalModel
      ? await resolvePluginModel(llm, input.selection, signal)
      : CLOUD_MODEL_SELECTION
    signal?.throwIfAborted()
    const counted = new Map()
    for (const group of packEstimateGroups(rows)) {
      signal?.throwIfAborted()
      const estimated = await library.estimateGroup(group.map(row => row.id), input, {
        cleanWindow: CLEAN_WINDOW,
        castWindow: { chars: CAST_WINDOW, segments: castSegmentsFor(resolved) },
        extract: false,
        version: SEGMENT_VERSION_CAST,
        extractChars: extractWindowChars(resolved),
      })
      for (const item of estimated) counted.set(item.id, item)
    }
    const merged = rows.map(row => {
      const fresh = counted.get(row.id)
      return fresh ? { ...row, rev: fresh.rev, rolesRev: fresh.rolesRev, editorialResultJob: fresh.editorialResultJob,
        characters: fresh.characters, spec: fresh.spec } : row
    })
    const totals = [...counted.values()].reduce((sum, item) => ({
      requests: sum.requests + item.requests, clean: sum.clean + item.clean, cast: sum.cast + item.cast,
      provisional: sum.provisional || item.provisional,
    }), { requests: 0, clean: 0, cast: 0, provisional: false })
    const snapshot = {
      v: AI_PLAN_VERSION, chapters: chapterFingerprint(merged), options: optionSnapshot(input),
      selection: selectionSnapshot(resolved, input.selection), requests: totals.requests,
      provisional: totals.provisional, text: null,
      ...(planSubject ? { planSubject } : {}),
    }
    return {
      ...summarize(merged),
      ...(synthBlock ? { synthBlock } : {}),
      aiPlan: {
        selection: { ...snapshot.selection, name: resolved.name ?? resolved.model },
        requests: totals.requests, clean: totals.clean, cast: totals.cast, provisional: totals.provisional,
        ...(cloudQuota ? { cloudQuota } : {}),
        confirmation: signAiPlan(snapshot),
      },
    }
  }

  // `options` comes only from a confirmed AI make proposal: priority 0
  // queues behind every reserved priority and never supersedes the running job;
  // session ties the jobs to the conversation. The HTTP route passes neither.
  async function enqueuePrepared(ids, input, signal, options = {}) {
    assertTermsAccepted(await library.settings())
    if (input.confirmation && (input.confirmation.snapshot?.planSubject ?? null) !== (options.planSubject ?? null)) {
      throw new Error('MODEL_PLAN_STALE')
    }
    const receipt = receiptFor('start', input)
    const previous = await library.operation(receipt.id, receipt)
    if (previous) {
      const jobs = await Promise.all(previous.map(id => library.job(id)))
      if (jobs.some(job => !job)) throw new Error('JOB_NOT_FOUND')
      return jobs
    }
    const priority = Number.isSafeInteger(options.priority) ? options.priority : await library.reserveJobPriority()
    const prepared = await prepare(ids, { ...input, estimateAi: input.estimateAi === true || Boolean(input.confirmation) }, signal, options.planSubject)
    if (typeof input.expectedImpactSig === 'string' && input.expectedImpactSig) {
      if (!prepared.incrementalQuote) {
        const err = new Error('PLAN_SIGNATURE_MISMATCH')
        err.status = 409
        err.details = { latest: null, reason: 'incremental_quote_unavailable' }
        throw err
      }
      const check = checkExpectedImpact({
        expectedImpactSig: input.expectedImpactSig,
        currentDiff: {
          impactSig: prepared.incrementalQuote.impactSig,
          missingCount: prepared.incrementalQuote.newParts,
          missingChars: prepared.incrementalQuote.newChars,
          missingKeys: prepared.incrementalQuote.missingKeys ?? [],
        },
        previousMissingKeys: Array.isArray(input.expectedMissingKeys) ? input.expectedMissingKeys : null,
        expectedMode: input.mode ?? null,
        expectedEngine: input.engine ?? null,
        expectedProvider: input.editorialProvider ?? null,
        currentMode: prepared.incrementalQuote.mode ?? null,
        currentEngine: prepared.incrementalQuote.engine ?? null,
        currentProvider: prepared.incrementalQuote.provider ?? null,
      })
      if (!check.ok) {
        const err = new Error('PLAN_SIGNATURE_MISMATCH')
        err.status = 409
        err.details = { latest: prepared.incrementalQuote }
        throw err
      }
    }
    const { rows } = prepared
    if (!Array.isArray(input.bases) || input.bases.length !== rows.length) throw new Error('INVALID_INPUT')
    const frozenSalt = normalizeRedoSalt(input.redoSalt) ?? (rows.length === 1 ? (prepared.incrementalQuote?.redoSalt ?? null) : null)
    const normalizedInputRanges = normalizePlanRanges(input.ranges)
    const singleChapter = rows.length === 1 ? await library.chapter?.(rows[0].id).catch(() => null) : null
    const singleTextLen = typeof singleChapter?.text === 'string'
      ? singleChapter.text.length
      : (Number.isFinite(rows[0]?.characters) ? rows[0].characters : 0)
    const coversWhole = rows.length === 1 && !input.partIds?.length && (
      coversFullChapterText(normalizedInputRanges, singleTextLen)
      || coversFullChapterText(normalizePlanRanges(input.only ? [input.only] : null), singleTextLen)
    )
    const isIndependentRedo = rows.length === 1 && isIndependentFullRedo(input, singleTextLen)
    if (prepared.costPlan?.requiresConfirmation) {
      if (!input.costConfirmation) throw confirmationRequiredError(prepared.costPlan)
      const useEffectiveMatch = input.castReviewPolicy === 'reviewed' && typeof input.effectivePlanSig === 'string' && input.effectivePlanSig.length > 0
      verifyCostConfirmation(input.costConfirmation, useEffectiveMatch ? {
        matchEffectivePlanSig: true,
        effectivePlanSig: input.effectivePlanSig,
        engines: prepared.costPlan.engines,
        chars: prepared.costPlan.chars,
        ...(Array.isArray(prepared.incrementalQuote?.byEngine) ? { byEngine: prepared.incrementalQuote.byEngine } : {}),
        planSubject: options.planSubject ?? input.planSubject ?? null,
        purpose: input.purpose ?? 'generate',
      } : {
        costPlan: prepared.costPlan,
        planSubject: options.planSubject ?? input.planSubject ?? null,
        purpose: input.purpose ?? 'generate',
      })
    }
    // 两阶段与自动授权策略校验：禁止未确认的付费多角色章节静默开始 TTS
    const isAutoConfirmPolicy = input.castReviewPolicy === 'auto_confirm'
    if (isAutoConfirmPolicy) {
      if (!input.costConfirmation?.snapshot?.scope?.options?.autoConfirmed) {
        const err = new Error('CONFIRMATION_REQUIRED')
        err.status = 409
        throw err
      }
    }
    const isReviewedPolicy = input.castReviewPolicy === 'reviewed'
    const hasTrueSubRange = Boolean((input.only || input.ranges?.length || input.partIds?.length) && !coversWhole)
    const isScopedOrUpdate = Boolean((input.retake && !isIndependentRedo) || input.voiceUpdateOnly || hasTrueSubRange)
    const hasPaidEngine = (prepared.costPlan?.engines ?? []).some(e => e?.engine && e.engine !== 'edge')
    if (input.purpose === 'generate' && (input.mode ?? rows[0]?.spec?.mode) === 'multi' && !isScopedOrUpdate) {
      if (isReviewedPolicy) {
        if (rows.some(r => r.spec.cast)) {
          const err = new Error('CAST_REVIEW_REQUIRED')
          err.status = 409
          throw err
        }
        if (rows.length === 1) {
          if (typeof input.reviewSig !== 'string' || !input.reviewSig) {
            const err = new Error('CAST_REVIEW_REQUIRED')
            err.status = 409
            throw err
          }
          const currentReview = await buildCastReview({
            library,
            chapterId: rows[0].id,
            engine: rows[0].spec.engine,
            mode: 'multi',
            redoSalt: frozenSalt,
            ranges: normalizedInputRanges,
            gatewayFor,
            registry,
            signal,
          })
          if (currentReview.required || currentReview.blocked) {
            const err = new Error('CAST_REVIEW_REQUIRED')
            err.status = 409
            err.details = { latest: currentReview }
            throw err
          }
          if (currentReview.reviewSig !== input.reviewSig) {
            const err = new Error('CAST_REVIEW_STALE')
            err.status = 409
            err.details = { latest: currentReview }
            throw err
          }
        }
      } else if (!isAutoConfirmPolicy && hasPaidEngine) {
        if (rows.some(r => r.spec.cast)) {
          const err = new Error('CAST_REVIEW_REQUIRED')
          err.status = 409
          throw err
        }
        if (rows.length === 1) {
          const currentReview = await buildCastReview({
            library,
            chapterId: rows[0].id,
            engine: rows[0].spec.engine,
            mode: 'multi',
            redoSalt: frozenSalt,
            ranges: normalizedInputRanges,
            gatewayFor,
            registry,
            signal,
          })
          const isOfflineConfirmed = currentReview.blockedReason === 'CATALOG_UNVERIFIED'
            && (currentReview.catalogOnlyBlocked === true || currentReview.allPersistedConfirmed === true)
          if ((currentReview.required || currentReview.blocked) && !isOfflineConfirmed) {
            const err = new Error('CAST_REVIEW_REQUIRED')
            err.status = 409
            err.details = { latest: currentReview }
            throw err
          }
        }
      }
    }
    const bases = new Map(input.bases.map(base => [base?.id, base]))
    for (const row of rows) {
      const base = bases.get(row.id)
      if (!base || ['rev', 'rolesRev', 'editorialResultJob'].some(key => row[key] !== base[key])) throw new Error('VERSION_CONFLICT')
    }
    const listen = listenFields(input, rows.length)
    const modelRows = listen?.retake ? [] : rows.filter(row => row.spec.clean || row.spec.cast)
    const wantsModel = modelRows.length > 0
    const wantsCloud = modelRows.some(row => normalizeEditorialProvider(row.spec.editorialProvider) === EDITORIAL_PROVIDER_CLOUD)
    const wantsLocalModel = modelRows.some(row => normalizeEditorialProvider(row.spec.editorialProvider) !== EDITORIAL_PROVIDER_CLOUD)
    if (wantsCloud && !input.confirmation) throw new Error('CONFIRMATION_REQUIRED')
    if (wantsCloud) await resolveCloudEditorialQuota(signal)
    let selection
    if (input.confirmation) {
      const snapshot = verifyAiPlan(input.confirmation)
      if (!samePlan(snapshot.chapters, chapterFingerprint(rows)) || !samePlan(snapshot.options, optionSnapshot(input))) throw new Error('MODEL_PLAN_STALE')
      if (wantsModel) {
        if (wantsLocalModel) {
          try { selection = await resolvePluginModel(llm, input.selection, signal) }
          catch (error) {
            if (error?.message === 'MODEL_NOT_CONFIGURED' || error?.message === 'MODEL_REASONING_UNSUPPORTED') throw new Error('MODEL_PLAN_STALE')
            throw error
          }
        } else {
          selection = CLOUD_MODEL_SELECTION
        }
        if (!samePlan(snapshot.selection, selectionSnapshot(selection, input.selection))) throw new Error('MODEL_PLAN_STALE')
      } else if (snapshot.requests !== 0) throw new Error('MODEL_PLAN_STALE')
    } else if (wantsModel) {
      selection = wantsLocalModel ? await resolvePluginModel(llm, input.selection, signal) : CLOUD_MODEL_SELECTION
    }
    const narrator = rows.some(row => row.spec?.engine === 'laivox') ? await narratorSnapshot(signal) : null
    const entries = await Promise.all(rows.map(async ({ id, rev, rolesRev, editorialResultJob, spec }) => {
      // 单句重录保留原剧本并走旧 key 归档；整章独立新版重做使用新标识且不设 retake，确保完整收口。
      const base = listen?.retake && !isIndependentRedo
        ? { ...spec, ...listen, clean: false, cast: false, reuse: true }
        : isIndependentRedo
          ? { ...spec, ...(listen ? { ...listen, retake: false } : {}), clean: false, cast: false, reuse: false, redoSalt: frozenSalt }
          : listen ? { ...spec, ...listen } : spec
      const frozen = freezeNarrator({
        ...(base.clean || base.cast ? { ...base, selection } : base),
        ...(frozenSalt && !base.redoSalt ? { redoSalt: frozenSalt } : {}),
        ...(typeof input.presetId === 'string' && input.presetId.trim() ? { presetId: input.presetId.trim() } : {}),
        ...(input.candidateMode === true ? { candidateMode: true } : {}),
        ...(input.autoAdoptEditorial === true ? { autoAdoptEditorial: true } : {}),
        ...(input.unlockLockedLines === true ? { unlockLockedLines: true } : {}),
        ...(input.voiceUpdateOnly === true ? { voiceUpdateOnly: true } : {}),
        ...(typeof input.castReviewPolicy === 'string' && input.castReviewPolicy ? { castReviewPolicy: input.castReviewPolicy } : {}),
        ...(typeof input.reviewSig === 'string' && input.reviewSig ? { reviewSig: input.reviewSig } : {}),
        ...(typeof input.effectivePlanSig === 'string' && input.effectivePlanSig ? { effectivePlanSig: input.effectivePlanSig } : {}),
        ...(input.allowOverlap === false ? { allowOverlap: false } : {}),
        ...(input.autoConfirmed === true ? { autoConfirmed: true } : {}),
        ...(typeof input.parentBatchOperationId === 'string' && input.parentBatchOperationId ? { parentBatchOperationId: input.parentBatchOperationId } : {}),
      }, narrator)
      const readingKey = await readingKeyFor(id, frozen)
      const isWholeGenerate = frozen?.purpose === 'generate'
        && frozen?.retake !== true
        && (!hasTrueSubRange || frozen?.voiceUpdateOnly === true)
      let freshnessFields = null
      if (isWholeGenerate) {
        const mode = frozen?.mode === 'reading' ? 'reading' : 'multi'
        const freshness = typeof library.chapterModeFreshness === 'function'
          ? await library.chapterModeFreshness(id, mode).catch(() => null)
          : null
        const modeDirtyRev = Number.isSafeInteger(freshness?.dirty_rev) ? freshness.dirty_rev : 0
        const frozenRolesRev = Number.isSafeInteger(rolesRev) ? rolesRev : null
        freshnessFields = { modeDirtyRev, frozenRolesRev }
      }
      const nextSpec = {
        ...frozen,
        ...(readingKey ? { readingKey } : {}),
        ...(freshnessFields ?? {}),
      }
      return {
        id: randomUUID(), chapter: id, rev, rolesRev, editorialResultJob, session: options.session ?? null,
        spec: nextSpec,
      }
    }))
    signal?.throwIfAborted()
    const claim = options.claim ? {
      id: options.claim.id, session: options.claim.session,
      payload: { ...options.claim.summary, job: entries[0]?.id ?? null, chapter: entries[0]?.chapter ?? null },
    } : null
    const libraryKey = typeof library.libraryId === 'function' ? await library.libraryId() : 'local'
    const grant = receipt ? {
      operationId: receipt.id,
      ownerId: libraryKey,
      scopeSubject: prepared.costPlan?.scopeSubject ?? libraryKey,
      purpose: input.purpose ?? 'generate',
      planDigest: prepared.costPlan?.digest ?? receipt.digest,
      scope: { ...prepared.costPlan.scope, authorizedEngines: prepared.costPlan.engines },
      termsVersion: CURRENT_TERMS_VERSION,
      range: {
        ranges: input.ranges ?? (input.only ? [input.only] : null),
        partIds: input.partIds ?? null,
      },
      kind: receipt.kind,
      receipt: null,
    } : null
    const result = await library.enqueue(entries, priority, receipt, claim, grant, options.batchParentId ?? null)
    if (!result.replay) {
      const { jobs, woke } = await resumeMatchedPaused(result.jobs, entries, priority)
      if (!options.deferKick && (woke || jobs.some((job, index) => job.id === entries[index].id))) await prefer(priority)
      return jobs
    }
    return result.jobs
  }

  function listenFields(input, count) {
    const hasFocus = input.focusStart !== undefined
    const hasOnly = input.only !== undefined
    const hasRanges = input.ranges !== undefined
    const hasPartIds = input.partIds !== undefined
    // retake: synthesize the parts of the range(s) again even though they have audio
    // (the user did not like how they sound). Only for one chapter.
    if (input.retake !== undefined && (input.retake !== true || (!hasOnly && !hasRanges && !hasPartIds))) throw new Error('INVALID_INPUT')
    if (!hasFocus && !hasOnly && !hasRanges && !hasPartIds) return null
    if (count !== 1) throw new Error('INVALID_INPUT')
    const extra = {}
    if (hasFocus) {
      if (!Number.isSafeInteger(input.focusStart) || input.focusStart < 0) throw new Error('INVALID_INPUT')
      extra.focusStart = input.focusStart
    }
    if (hasOnly) {
      const start = input.only?.start
      const end = input.only?.end
      if (!input.only || typeof input.only !== 'object' || Array.isArray(input.only) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) throw new Error('INVALID_INPUT')
      extra.only = { start, end }
    }
    if (hasRanges) {
      if (!Array.isArray(input.ranges) || input.ranges.length < 1 || input.ranges.length > 200) throw new Error('INVALID_INPUT')
      for (const range of input.ranges) {
        if (!range || typeof range !== 'object' || Array.isArray(range)
          || !Number.isSafeInteger(range.start) || range.start < 0
          || !Number.isSafeInteger(range.end) || range.end <= range.start) throw new Error('INVALID_INPUT')
      }
      extra.ranges = mergeRanges(input.ranges)
    }
    if (hasPartIds) {
      if (!Array.isArray(input.partIds) || input.partIds.length < 1 || input.partIds.length > 200) throw new Error('INVALID_INPUT')
      const ids = []
      for (const id of input.partIds) {
        if (!Number.isSafeInteger(id) || id < 0) throw new Error('INVALID_INPUT')
        ids.push(id)
      }
      extra.partIds = [...new Set(ids)]
    }
    if (input.retake === true) extra.retake = true
    return extra
  }

  function liveFlight(id) {
    const active = flight?.job.id === id ? flight : null
    return active && !active.committing && !active.controller.signal.aborted ? active : null
  }

  // The claim writes `running` before `flight` exists. A conditional write that
  // loses that race waits for the flight instead of treating the job as idle.
  async function whenRunning(id, apply) {
    for (let attempt = 0; attempt < 40; attempt++) {
      const active = liveFlight(id)
      if (active) return apply(active)
      await delay(25)
    }
    return false
  }

  async function writeAim(id, start) {
    const apply = async active => {
      active.job.progress.aim = start
      const index = (active.job.progress.parts ?? []).findIndex(part => part.end > start)
      if (index >= 0) focusByJob.set(id, index)
      await library.checkpoint(id, 'running', active.job.progress)
      return true
    }
    const active = liveFlight(id)
    if (active) { await apply(active); return }
    const job = await library.job(id)
    if (!job) throw new Error('JOB_NOT_FOUND')
    if (!['queued', 'paused'].includes(job.state)) throw new Error('JOB_STATE_CHANGED')
    job.progress.aim = start
    if (await library.checkpointIf(id, job.state, job.progress)) return
    if (await whenRunning(id, apply)) return
    throw new Error('JOB_STATE_CHANGED')
  }

  // "Finish with Edge": mark the paused or partial job, then continue it as usual.
  async function markFillEdge(id, targetEngine = null) {
    const job = await library.job(id)
    if (!job) throw new Error('JOB_NOT_FOUND')
    if (job.spec?.purpose !== 'generate' || job.spec?.retake) throw new Error('INVALID_INPUT')
    if (!['paused', 'partial'].includes(job.state)) throw new Error('JOB_STATE_CHANGED')
    if (hasUncertain(job)) throw new Error('UNCERTAIN_RESULT')
    if (targetEngine !== null && (typeof targetEngine !== 'string' || !targetEngine || targetEngine === 'edge')) {
      throw new Error('INVALID_INPUT')
    }
    const ready = new Set((await library.audioKeys(job.chapter)).map(item => item.key))
    const hasNonEdgeMissing = (job.progress?.parts ?? []).some(part =>
      !ready.has(part.key) && part.engine !== 'edge' && (!targetEngine || (part.engine ?? job.spec?.engine) === targetEngine))
    if ((targetEngine || job.spec?.engine !== 'laivox') && !hasNonEdgeMissing) throw new Error('INVALID_INPUT')
    const nextFill = { time: Date.now(), ...(targetEngine ? { engine: targetEngine } : {}) }
    if (!job.progress?.fill || targetEngine) await library.markFill(id, nextFill)
  }

  async function cloudIdentityForJob(job, signal) {
    const needsCloud = (job?.spec?.clean || job?.spec?.cast)
      && normalizeEditorialProvider(job?.spec?.editorialProvider) === EDITORIAL_PROVIDER_CLOUD
      && (!job.progress?.stage || ['cleaning', 'metadata', 'scripting'].includes(job.progress.stage))
    if (!needsCloud) return null
    let gw = null
    try { gw = await gatewayFor?.(job.progress?.account ?? undefined, signal) }
    catch (error) { if (signal?.aborted) throw error }
    return engineCostIdentity('laivox', null, gw?.account ?? null, gw?.credentialFingerprint ?? null).identity
  }

  async function ensureJobGrant(job, kind, extra = {}, signal) {
    if (!supportsGrants || typeof library.recordGrant !== 'function') return
    const progress = job?.progress ?? {}
    const needsAi = Boolean((job?.spec?.clean || job?.spec?.cast)
      && (!progress.stage || ['cleaning', 'metadata', 'scripting'].includes(progress.stage)))
    // 全局切 Edge 补完且无需待执行 AI/云端步骤时，所有剩余段均走零计费 Edge，直接放行
    if (!needsAi && progress.fill && !progress.fill.engine) return
    const settings = (await library.settings?.())?.values ?? {}
    const chapter = await library.chapter(job.chapter)
    if (!chapter) return
    const rawEngines = await costEngines([{ id: job.chapter, book: chapter.book, spec: job.spec, progress }], job.spec, settings, signal)
    const filledEngine = typeof progress.fill?.engine === 'string' && progress.fill.engine ? progress.fill.engine : null
    const engines = filledEngine ? rawEngines.filter(item => item.engine !== filledEngine) : rawEngines
    const hasNonEdgeSynth = engines.some(item => item.engine !== 'edge')
    // 纯 Edge 且无需待执行 AI/云端步骤时直接放行
    if (!needsAi && !hasNonEdgeSynth) return
    const cloudIdentity = await cloudIdentityForJob(job, signal)
    const currentAuth = await authorizedFor(job.id)
    const authOk = Boolean(
      Array.isArray(currentAuth?.authorizedEngines)
      && (!cloudIdentity || currentAuth.cloudIdentity === cloudIdentity)
      && engines.every(req => currentAuth.authorizedEngines.some(item => samePlan(item, req)))
    )
    if (authOk) return
    // ensureJobGrant 恢复暂停/重试时按剩余未完成段字数报价
    const readyForGrant = Array.isArray(progress.parts) && progress.parts.length
      ? new Set((await library.audioKeys(job.chapter)).map(item => item.key))
      : null
    const pendingChars = readyForGrant
      ? progress.parts.reduce((sum, part) => (readyForGrant.has(part.key) ? sum : sum + [...String(part.text ?? '')].length), 0)
      : [...String(chapter.text ?? '')].length
    const costPlan = buildCostPlan({
      operationId: extra.operationId || extra.costConfirmation?.snapshot?.operationId || randomUUID(),
      libraryId: await library.libraryId(),
      purpose: 'generate',
      scope: {
        recovery: kind,
        jobId: job.id,
        rev: job.rev,
        ...(cloudIdentity ? { cloudIdentity } : {}),
        ...(readyForGrant ? { approvedNewChars: pendingChars } : {}),
      },
      engines,
      chars: pendingChars,
      segments: (progress.parts ?? []).length || 1,
    })
    if (!extra.costConfirmation) throw confirmationRequiredError(costPlan)
    const approved = verifyCostConfirmation(extra.costConfirmation, { costPlan, purpose: 'generate' })
    await library.recordGrant({
      operationId: approved.operationId,
      ownerId: await library.libraryId(),
      scopeSubject: costPlan.scopeSubject,
      purpose: 'generate',
      planDigest: approved.digest,
      scope: {
        ...approved.scope,
        authorizedEngines: approved.engines,
        ...(cloudIdentity ? { cloudIdentity } : {}),
      },
      termsVersion: CURRENT_TERMS_VERSION,
      jobIds: [job.id],
      kind,
    })
  }

  async function retryEngineJob(id, targetEngine, batchPriority, extra = {}, signal) {
    if (typeof targetEngine !== 'string' || !targetEngine) throw new Error('INVALID_INPUT')
    forgetAutoResume(id)
    const priority = batchPriority ?? await library.reserveJobPriority()
    for (let attempt = 0; attempt < 3; attempt++) {
      const job = await library.job(id)
      if (!job) throw new Error('JOB_NOT_FOUND')
      if (job.spec?.purpose !== 'generate') throw new Error('INVALID_INPUT')
      if (!['paused', 'partial'].includes(job.state)) throw new Error('JOB_STATE_CHANGED')
      if (hasUncertain(job)) throw new Error('UNCERTAIN_RESULT')
      await ensureJobGrant(job, 'retry-engine', extra, signal)
      const p = job.progress ?? {}
      for (const part of p.parts ?? []) {
        if ((part?.engine ?? job.spec?.engine) === targetEngine && part?.error) delete part.error
      }
      if (p.engineErrors && typeof p.engineErrors === 'object') {
        delete p.engineErrors[targetEngine]
        if (!Object.keys(p.engineErrors).length) delete p.engineErrors
      }
      if (Array.isArray(p.channelFaults)) {
        p.channelFaults = p.channelFaults.filter(item => item?.engine !== targetEngine)
        if (!p.channelFaults.length) delete p.channelFaults
      }
      if (targetEngine === 'laivox') delete p.laivoxPause
      if (p.fill?.engine === targetEngine) delete p.fill
      p.retryEngine = targetEngine
      delete p.partial
      delete p.partialMissing
      p.error = null
      p.errorDetail = null
      p.errorPart = null
      const saved = await library.checkpointIf(id, job.state, p)
      if (!saved) continue
      const row = await library.transition(id, job.state, 'queued', priority)
      if (batchPriority === undefined) await prefer(row.priority)
      return row
    }
    throw new Error('JOB_STATE_CHANGED')
  }

  async function resolveUncertain(id, extra = {}, signal) {
    const job = await library.job(id)
    if (!job) throw new Error('JOB_NOT_FOUND')
    if (job.state !== 'paused' || (job.progress?.error !== 'UNCERTAIN_RESULT' && !job.progress?.uncertain && !job.progress?.parts?.some(item => item?.uncertain))) {
      throw new Error('JOB_STATE_CHANGED')
    }
    const decision = extra?.decision
    if (!['later', 'skip', 'regenerate', 'check'].includes(decision)) throw new Error('INVALID_INPUT')
    const progress = job.progress ?? {}
    if (decision === 'later' || decision === 'check') {
      return { state: job.state, revision: job.rev, operationId: extra.operationId ?? null, missingParts: progress.uncertain ? [progress.uncertain] : [] }
    }
    const uncertainParts = (progress.parts ?? []).filter(item => item?.uncertain)
    if (!uncertainParts.length && !progress.uncertain) throw new Error('JOB_STATE_CHANGED')
    if (decision === 'skip') {
      for (const part of uncertainParts) {
        part.skipped = true
        part.incomplete = true
        delete part.uncertain
      }
      progress.partial = true
    } else {
      const settings = (await library.settings())?.values ?? {}
      const chapter = await library.chapter(job.chapter)
      const engines = await costEngines([{ id: job.chapter, book: chapter.book, spec: job.spec, progress }], job.spec, settings, signal)
      const cloudIdentity = await cloudIdentityForJob(job, signal)
      const costPlan = buildCostPlan({
        operationId: extra.operationId || extra.costConfirmation?.snapshot?.operationId || randomUUID(),
        libraryId: await library.libraryId(),
        purpose: 'generate',
        scope: {
          recovery: 'regenerate',
          jobId: id,
          rev: job.rev,
          parts: uncertainParts.map(part => ({
            id: part.id, key: part.key, uncertain: part.uncertain, textFingerprint: costFingerprint(part.text),
          })),
          ...(cloudIdentity ? { cloudIdentity } : {}),
        },
        engines,
        chars: uncertainParts.length
          ? uncertainParts.reduce((sum, part) => sum + [...String(part.text ?? '')].length, 0)
          : [...String(chapter?.text ?? '')].length,
        segments: uncertainParts.length || 1,
      })
      if (!extra.costConfirmation) throw confirmationRequiredError(costPlan)
      const approved = verifyCostConfirmation(extra.costConfirmation, { costPlan, purpose: 'generate' })
      if (typeof library.recordGrant === 'function') {
        await library.recordGrant({
          operationId: approved.operationId,
          ownerId: await library.libraryId(),
          scopeSubject: costPlan.scopeSubject,
          purpose: 'generate',
          planDigest: approved.digest,
          scope: {
            ...approved.scope,
            authorizedEngines: approved.engines,
            ...(cloudIdentity ? { cloudIdentity } : {}),
          },
          termsVersion: CURRENT_TERMS_VERSION,
          jobIds: [id],
          kind: 'resolve-uncertain',
        })
      }
      for (const part of uncertainParts) {
        delete part.uncertain
        delete part.downloaded
        delete part.taskId
        delete part.requestId
        delete part.skipped
      }
    }
    delete progress.uncertain
    progress.error = null
    await library.checkpoint(id, 'paused', progress)
    const row = await library.transition(id, 'paused', 'queued', await library.reserveJobPriority())
    kick()
    return { state: row.state, revision: row.rev, operationId: extra.operationId ?? null, missingParts: [] }
  }

  async function refreshVoiceAndRetry(id, batchPriority, signal) {
    forgetAutoResume(id)
    const priority = batchPriority ?? await library.reserveJobPriority()
    const job = await library.job(id)
    if (!job) throw new Error('JOB_NOT_FOUND')
    if (job.spec?.purpose !== 'generate') throw new Error('INVALID_INPUT')
    if (!['paused', 'partial'].includes(job.state)) throw new Error('JOB_STATE_CHANGED')
    const gateway = await gatewayFor?.(job.progress?.account ?? job.spec?.laivoxNarratorDefault?.account, signal)
    if (!gateway) throw new Error('LAIVOX_KEY_REQUIRED')
    const catalog = await laivoxCatalog(gateway, signal, { refresh: true })
    const byId = new Map(catalog.map(item => [item.id, item]))
    const p = { ...(job.progress ?? {}) }
    const ready = new Set((await library.audioKeys(job.chapter)).map(item => item.key))
    const chapter = await library.chapter(job.chapter)
    const roles = await library.roles(chapter.book)
    const settings = (await library.settings?.())?.values ?? null
    const manifests = registry.manifestMap(settings)
    const lexiconRules = (await library.listEffectiveLexicon?.(chapter.book)) ?? []
    let updatedParts = 0
    let unavailableRoleId = null
    if (Array.isArray(p.parts) && p.parts.length) {
      const nextParts = p.parts.map(part => {
        const partEng = part?.engine ?? job.spec?.engine
        if (partEng !== 'laivox' || ready.has(part.key)) return part
        const item = byId.get(part.voiceId)
        if (!item || item.usable === false) {
          unavailableRoleId ??= part.roleId ?? null
          return part
        }
        if (item.revision && item.revision !== part.voiceRevision) {
          const roleId = part.roleId ?? 'narrator'
          const hasRole = roles.some(r => r.id === roleId)
          const patchedRoles = hasRole
            ? roles.map(r => r.id === roleId ? { ...r, voices: { ...(r.voices ?? {}), override: { engine: 'laivox', voiceId: part.voiceId } } } : r)
            : [...roles, { id: roleId, name: roleId, gender: '', age: '', voices: { override: { engine: 'laivox', voiceId: part.voiceId } } }]
          const [replanned] = chooseVoices(
            [{ ...part, roleId, voiceRevision: undefined }],
            patchedRoles,
            catalog,
            'laivox',
            part.variant ?? scriptVariant(chapter.text),
            { version: p.segmentVersion, rule: chapter.voiceRule, narratorDefault: job.spec?.laivoxNarratorDefault ?? null, manifests, lexiconRules, trimSilence: Boolean(settings?.audioDsp?.trimSilence), redoSalt: job.spec?.redoSalt ?? null },
          )
          updatedParts += 1
          const next = { ...replanned, voiceRevision: item.revision }
          delete next.error
          delete next.taskId
          delete next.downloaded
          next.requestId = randomUUID()
          return next
        }
        if (part.error === 'LAIVOX_VOICE_CHANGED') {
          const next = { ...part }
          delete next.error
          return next
        }
        return part
      })
      p.parts = nextParts
    }
    if (unavailableRoleId) {
      p.laivoxPause = { kind: 'voice', roleId: unavailableRoleId }
      p.error = 'LAIVOX_VOICE_UNAVAILABLE'
      await library.checkpointIf(id, job.state, p)
      if (job.state === 'partial') await library.transition(id, 'partial', 'paused')
      throw Object.assign(new Error('LAIVOX_VOICE_UNAVAILABLE'), { roleId: unavailableRoleId })
    }
    if (p.engineErrors?.laivox?.code === 'LAIVOX_VOICE_CHANGED' || p.engineErrors?.laivox === 'LAIVOX_VOICE_CHANGED') {
      delete p.engineErrors.laivox
      if (!Object.keys(p.engineErrors).length) delete p.engineErrors
    }
    if (Array.isArray(p.channelFaults)) {
      p.channelFaults = p.channelFaults.filter(item => !(item?.engine === 'laivox' && (item?.code === 'LAIVOX_VOICE_CHANGED' || item?.laivoxPause?.voiceChanged)))
      if (!p.channelFaults.length) delete p.channelFaults
    }
    delete p.laivoxPause
    delete p.partial
    delete p.partialMissing
    p.error = null
    p.errorDetail = null
    p.errorPart = null
    const saved = await library.checkpointIf(id, job.state, p)
    if (!saved) throw new Error('JOB_STATE_CHANGED')
    const row = await library.transition(id, job.state, 'queued', priority)
    if (batchPriority === undefined) await prefer(row.priority)
    return { ...row, updatedParts }
  }

  async function performAction(id, action, start, batchPriority, extra = {}, signal) {
    if (action === 'refresh-voice-retry') {
      if (start !== undefined) throw new Error('INVALID_INPUT')
      return refreshVoiceAndRetry(id, batchPriority, signal)
    }
    if (action === 'retry-engine') {
      if (start !== undefined) throw new Error('INVALID_INPUT')
      return retryEngineJob(id, extra?.engine, batchPriority, extra, signal)
    }
    if (action === 'resolve-uncertain') {
      return resolveUncertain(id, extra, signal)
    }
    if (action === 'fill-edge') {
      if (start !== undefined) throw new Error('INVALID_INPUT')
      await markFillEdge(id, extra?.engine ?? null)
      action = 'resume'
    }
    if (!['pause', 'cancel', 'resume'].includes(action)) throw new Error('INVALID_INPUT')
    if (start !== undefined && (action !== 'resume' || !Number.isSafeInteger(start) || start < 0)) throw new Error('INVALID_INPUT')
    if (action === 'resume' && hasUncertain(await library.job(id))) throw new Error('UNCERTAIN_RESULT')
    if (start !== undefined) await writeAim(id, start)
    // A user decision always wins over the automatic schedule.
    forgetAutoResume(id)
    const target = { pause: 'paused', cancel: 'cancelled', resume: 'queued' }[action]
    const priority = action === 'resume' ? batchPriority ?? await library.reserveJobPriority() : null
    for (let attempt = 0; attempt < 3; attempt++) {
      const job = await library.job(id)
      if (!job) throw new Error('JOB_NOT_FOUND')
      if (extra?.blockingJob) assertConfirmedJob(job, extra.blockingJob)
      if (job.state === target || (action === 'resume' && job.state === 'running')) return job
      if (action === 'resume' && job.spec?.purpose === 'generate') {
        await ensureJobGrant(job, 'resume', extra, signal)
      }
      if (job.state === 'running' && action !== 'resume') {
        const active = flight ?? await claiming
        if (active?.job.id !== id) continue
        if (extra?.blockingJob) assertConfirmedJob(active.job, extra.blockingJob)
        if (!active.committing && !active.controller.signal.aborted) {
          active.controller.abort(new Error(action === 'cancel' ? 'JOB_CANCELLED' : 'JOB_PAUSED'))
        }
        const { row, error } = await active.settled
        if (error) throw error
        // Cancel may follow a concurrent pause and can still apply to the paused row.
        if (action === 'cancel' && row.state === 'paused' && !hasUncertain(row)) continue
        return row
      }
      const allowed = (job.state === 'queued' && action !== 'resume')
        || (job.state === 'paused' && action !== 'pause')
        || (job.state === 'partial' && action !== 'pause')
      if (!allowed) throw new Error('JOB_STATE_CHANGED')
      try {
        const row = await library.transition(id, job.state, target, priority, extra?.blockingJob ? job : null)
        if (action === 'resume' && batchPriority === undefined) await prefer(row.priority)
        else if (job.state === 'queued' && (action === 'cancel' || action === 'pause')) await reconcileYieldWait()
        return row
      } catch (error) {
        if (error.message !== 'JOB_STATE_CHANGED') throw error
      }
    }
    throw new Error('JOB_STATE_CHANGED')
  }

  const bulkStates = { pause: ['queued', 'running'], resume: ['paused'], cancel: ['queued', 'running', 'paused'] }

  async function bulkTargets(mode, scope, ids) {
    if (!Object.hasOwn(bulkStates, mode)) throw new Error('INVALID_INPUT')
    if (scope !== undefined && scope !== null) {
      if (typeof scope !== 'object' || Array.isArray(scope)) throw new Error('INVALID_INPUT')
      if (Object.keys(scope).some(key => !['book', 'chapter', 'state'].includes(key))) throw new Error('INVALID_INPUT')
      if (scope.book != null && (typeof scope.book !== 'string' || !scope.book)) throw new Error('INVALID_INPUT')
      if (scope.chapter != null && (typeof scope.chapter !== 'string' || !scope.chapter)) throw new Error('INVALID_INPUT')
      if (scope.state != null && !['queued', 'paused', 'running'].includes(scope.state)) throw new Error('INVALID_INPUT')
    }
    const states = scope?.state ? bulkStates[mode].filter(state => state === scope.state) : bulkStates[mode]
    return states.length ? library.bulkIds({ book: scope?.book ?? undefined, chapter: scope?.chapter ?? undefined, states, ids }) : []
  }

  function assertConfirmedJob(job, snapshot) {
    if (!job || job.id !== snapshot.id || job.chapter !== snapshot.chapter || job.rev !== snapshot.rev
      || job.state !== snapshot.state || (job.spec?.purpose ?? 'generate') !== snapshot.purpose
      || (job.spec?.mode ?? null) !== snapshot.mode || (job.spec?.engine ?? null) !== snapshot.engine
      || (job.progress?.error || null) !== snapshot.error
      || Boolean(job.progress?.laivoxPause) !== snapshot.laivoxPause
      || hasUncertain(job) !== Boolean(snapshot.uncertain)
      || (Object.hasOwn(snapshot, 'stage') && (job.progress?.stage ?? null) !== (snapshot.stage ?? null))
      || (Object.hasOwn(snapshot, 'partsOpen') && Boolean(job.progress?.partsOpen) !== Boolean(snapshot.partsOpen))
      || (Object.hasOwn(snapshot, 'aiDispatch') && Boolean(job.progress?.aiDispatch) !== Boolean(snapshot.aiDispatch))) throw new Error('JOB_STATE_CHANGED')
  }

  async function bulk(mode, scope, confirmed, blockingJobs) {
    if (confirmed !== undefined && (!Array.isArray(confirmed) || confirmed.length > 1000 ||
        confirmed.some(id => typeof id !== 'string' || !id) || new Set(confirmed).size !== confirmed.length)) {
      throw new Error('INVALID_INPUT')
    }
    const guarded = blockingJobs !== undefined
    if (guarded && (mode !== 'cancel' || !Array.isArray(confirmed) || !Array.isArray(blockingJobs)
      || blockingJobs.length !== confirmed.length || blockingJobs.some((j, i) => j?.id !== confirmed[i]
        || !['queued', 'running'].includes(j.state)))) throw new Error('INVALID_INPUT')
    const ids = await bulkTargets(mode, scope, confirmed)
    const snapshots = guarded ? new Map(blockingJobs.map(j => [j.id, j])) : null
    if (guarded) {
      if (ids.length !== confirmed.length) throw new Error('JOB_STATE_CHANGED')
      // Check the entire selection before stopping anything, then recheck at each transition.
      for (const id of ids) assertConfirmedJob(await library.job(id), snapshots.get(id))
      // Stopping a running job wakes the queue. Remove its confirmed waiting jobs first.
      ids.sort((a, b) => Number(snapshots.get(a).state === 'running') - Number(snapshots.get(b).state === 'running'))
    }
    let priority
    if (mode === 'resume' && ids.length) {
      const { used, limit } = await library.space()
      if (used >= limit) throw new Error('AUDIO_LIMIT')
      priority = await library.reserveJobPriority()
    }
    const errors = {}
    let applied = 0
    let skipped = confirmed ? confirmed.length - ids.length : 0
    let failed = 0
    let resumed = false
    for (const id of ids) {
      try {
        const row = await performAction(id, mode, undefined, priority, { blockingJob: snapshots?.get(id) })
        if (guarded && row.state !== 'cancelled') throw new Error('JOB_STATE_CHANGED')
        if (mode === 'resume' && row.state === 'queued' && row.priority === priority) resumed = true
        applied++
      } catch (error) {
        if (guarded) throw error
        if (['JOB_STATE_CHANGED', 'JOB_NOT_FOUND'].includes(error.message)) { skipped++; continue }
        failed++
        const code = errorCode(error)
        errors[code] = (errors[code] ?? 0) + 1
      }
    }
    // Resume the whole group at one priority. Only preempt after it is queued,
    // so its own jobs never interrupt each other.
    if (resumed) await prefer(priority)
    return { matched: confirmed?.length ?? ids.length, applied, skipped, failed, errors }
  }

  async function cancelForBook(book) {
    if (typeof book !== 'string' || !book) throw new Error('INVALID_INPUT')
    const ids = await library.activeJobsForBook(book)
    let cancelled = 0
    for (const id of ids) {
      try {
        await performAction(id, 'cancel')
        cancelled++
      } catch (error) {
        // The job may have finished or changed state between the scan and the action.
        if (error.message === 'JOB_NOT_FOUND' || error.message === 'JOB_STATE_CHANGED') continue
        throw error
      }
    }
    return cancelled
  }

  return {
    kick,
    preferAndKick: prefer,
    waitingOnAiFor,
    cancelWaitingAi,
    prepare,
    enqueuePrepared,
    enqueueReplacement,
    bulkTargets,
    cancelForBook,
    beginClear(target = {}) {
      if (target.book) clearBooks.add(target.book)
      if (target.chapter) clearChapters.add(target.chapter)
    },
    endClear(target = {}, { deferKick = false } = {}) {
      if (target.book) clearBooks.delete(target.book)
      if (target.chapter) clearChapters.delete(target.chapter)
      if (!deferKick) kick()
    },
    async stopForClear(target = {}) {
      const ids = target.book
        ? await library.activeJobsForBook(target.book)
        : (await library.chapterJobs?.(target.chapter, (await library.chapterHeader(target.chapter))?.rev) ?? []).map(job => job.id)
      for (const id of ids) {
        try { await performAction(id, 'cancel') }
        catch (error) {
          if (!['JOB_NOT_FOUND', 'JOB_STATE_CHANGED'].includes(error?.message)) throw error
        }
      }
    },
    bindExportGuard(fn) {
      if (typeof fn !== 'function') {
        guardBookExport = async (_book, run) => run()
        return
      }
      guardBookExport = fn.length >= 2
        ? fn
        : async (book, run) => {
          if (fn(book)) throw new Error('BOOK_EXPORTING')
          return run()
        }
    },
    bindScopeGuard(fn) {
      guardScopeExport = typeof fn === 'function' ? fn : null
    },
    bindScopeBusyCheck(fn) {
      isScopeBusyCheck = typeof fn === 'function' ? fn : () => false
    },
    bindMediaEvict(fn) {
      mediaEvict = typeof fn === 'function' ? fn : null
    },
    async enqueue(ids, input, signal) {
      if (input?.replacement === true) return enqueueReplacement(ids, input, signal)
      if (input.mode !== undefined || input.operationId !== undefined) return enqueuePrepared(ids, input, signal)
      if (normalizeEditorialProvider(input?.editorialProvider) === EDITORIAL_PROVIDER_CLOUD) throw new Error('CONFIRMATION_REQUIRED')
      if (!Array.isArray(ids) || !ids.length || ids.length > 500) throw new Error('INVALID_INPUT')
      const opId = input.operationId ?? input.costConfirmation?.snapshot?.operationId
      const prepared = await prepare(ids, { ...input, ...(opId ? { operationId: opId } : {}), estimateAi: input.estimateAi === true }, signal)
      if (prepared.costPlan?.requiresConfirmation) {
        if (!input.costConfirmation) throw confirmationRequiredError(prepared.costPlan)
        verifyCostConfirmation(input.costConfirmation, {
          costPlan: prepared.costPlan,
          purpose: input.purpose ?? 'generate',
        })
        return enqueuePrepared(ids, {
          ...input,
          operationId: opId ?? prepared.costPlan.operationId,
          bases: input.bases ?? prepared.rows.map(row => ({ id: row.id, rev: row.rev, rolesRev: row.rolesRev, editorialResultJob: row.editorialResultJob ?? null })),
        }, signal)
      }
      // Model validation can finish out of order across submissions.
      const priority = await library.reserveJobPriority()
      const spec = await normalize(input)
      const chapters = []
      for (const id of new Set(ids)) {
        const chapter = await library.chapterHeader(id)
        if (!chapter) throw new Error('CHAPTER_NOT_FOUND')
        chapters.push(chapter)
      }
      return enqueue(chapters, spec, null, priority, signal)
    },
    prepareChatCost,
    prepareCandidateReview,
    async submitText(title, text, input, session, proposal, resolvedSelection) {
      assertTermsAccepted(await library.settings())
      const plan = await prepareChatCost(text, input, session, proposal?.id)
      let grant = null
      if (plan.requiresConfirmation) {
        if (!input.costConfirmation) throw confirmationRequiredError(plan)
        const approved = verifyCostConfirmation(input.costConfirmation, { costPlan: plan, purpose: 'generate', planSubject: proposal?.id })
        grant = { operationId: approved.operationId, ownerId: await library.libraryId?.() ?? 'local',
          scopeSubject: approved.scopeSubject, planDigest: approved.digest, purpose: 'generate',
          termsVersion: approved.termsVersion, scope: { ...approved.scope, authorizedEngines: approved.engines } }
      }
      const priority = await library.reserveJobPriority()
      const spec = await normalize(input, resolvedSelection)
      const snapshot = spec.engine === 'laivox' ? await narratorSnapshot() : null
      const job = await library.createChatJob({ proposal, session, title, text, spec: freezeNarrator(spec, snapshot), priority, grant })
      await prefer(job.priority)
      return job
    },
    action: performAction,
    bulk,
    // Synthesize the running job from part n onwards next. Returns false when
    // the job is not the one running, so a stale request never steers a later run.
    focus(id, n) {
      if (!flight || flight.job.id !== id || flight.committing || flight.controller.signal.aborted) return false
      focusByJob.set(id, n)
      return true
    },
    // Fold another source range or part id list into the running, queued, or paused scoped job.
    // A finished synthesis loop reports false so the caller can start a new job.
    async include(id, start, end, partIds, extra = {}) {
      const hasRange = Number.isSafeInteger(start) && Number.isSafeInteger(end) && end > start
      const hasIds = Array.isArray(partIds) && partIds.length > 0 && partIds.length <= 200
        && partIds.every(pid => Number.isSafeInteger(pid) && pid >= 0)
      if (typeof id !== 'string' || (!hasRange && !hasIds)) throw new Error('INVALID_INPUT')
      let job = await library.job(id)
      if (!job) return false
      const covered = rangeAlreadyAuthorized(job, start, end, partIds)
      if (!covered) {
        const settings = (await library.settings?.())?.values ?? {}
        const chapter = await library.chapter(job.chapter)
        const engines = await costEngines([{ id: job.chapter, book: chapter.book, spec: job.spec, progress: job.progress }], job.spec, settings)
        const needsConfirm = engines.some(item => (item?.engine ?? item) !== 'edge')
        if (needsConfirm) {
          const libraryKey = typeof library.libraryId === 'function' ? await library.libraryId() : 'local'
          const operationId = typeof extra.operationId === 'string' && extra.operationId ? extra.operationId : extra.costConfirmation?.snapshot?.operationId || randomUUID()
          const costPlan = buildCostPlan({
            operationId,
            libraryId: libraryKey,
            purpose: 'generate',
            scope: {
              jobId: id,
              ranges: hasRange ? [{ start, end }] : null,
              partIds: hasIds ? partIds : null,
              engine: job.spec?.engine ?? 'edge',
            },
            engines,
            segments: hasIds ? partIds.length : 1,
            chars: 0,
          })
          if (!extra.costConfirmation) throw confirmationRequiredError(costPlan)
          verifyCostConfirmation(extra.costConfirmation, {
            costPlan,
            purpose: 'generate',
          })
          if (typeof library.recordGrant === 'function') {
            await library.recordGrant({
              operationId: extra.costConfirmation.snapshot.operationId,
              ownerId: libraryKey,
              scopeSubject: costPlan.scopeSubject,
              purpose: 'generate',
              planDigest: extra.costConfirmation.snapshot.digest,
              scope: costPlan.scope,
              termsVersion: CURRENT_TERMS_VERSION,
              range: { ranges: hasRange ? [{ start, end }] : null, partIds: hasIds ? partIds : null },
              jobIds: [id],
              scopeRev: ((await library.jobGrants?.(id))?.length ?? 0) + 1,
              kind: 'include',
            })
          }
        }
      }
      const mergeScope = progress => {
        if (hasRange) {
          progress.ranges = mergeRanges([...(progress.ranges ?? []), { start, end }])
          progress.aim = start
        }
        if (hasIds) {
          progress.partIds = [...new Set([...(progress.partIds ?? []), ...partIds])]
        }
      }
      const isScoped = spec => Boolean(spec?.only || spec?.ranges?.length || spec?.partIds?.length)
      const apply = async active => {
        if (!isScoped(active.job.spec) || synthesisByJob.get(id) === 'closed' || active.committing || active.controller.signal.aborted) return false
        const progress = active.job.progress
        mergeScope(progress)
        const index = (progress.parts ?? []).findIndex(part => (hasRange && part.end > start) || (hasIds && partCovered(part, { partIds })))
        if (synthesisByJob.get(id) === 'open' && index >= 0) focusByJob.set(id, index)
        await library.checkpoint(id, 'running', progress)
        return true
      }
      const active = liveFlight(id)
      if (active) return apply(active)
      job = await library.job(id)
      if (!isScoped(job?.spec) || !['queued', 'paused'].includes(job.state)) return false
      mergeScope(job.progress)
      if (await library.checkpointIf(id, job.state, job.progress)) return true
      const caught = await whenRunning(id, apply)
      return caught === false ? false : caught
    },
    async dispose() {
      closed = true
      clearTimeout(claimRetry)
      for (const record of autoResume.values()) clearAutoResumeTimer(record)
      autoResume.clear()
      flight?.controller.abort(new Error('PLUGIN_STOPPED'))
      await dispatcher
      await flight?.settled
    },
  }
}
