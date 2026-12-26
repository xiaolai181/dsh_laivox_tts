import { createHash, randomUUID } from 'node:crypto'
import { isCustomEngineId } from '../domain/engine-caps.mjs'
import { parseAutoCastScript } from '../domain/auto-cast.mjs'
import { EDITORIAL_PROVIDER_CLOUD, hasReusableScript, normalizeEditorialProvider } from '../domain/workflow.mjs'
import { costFingerprint, confirmationRequiredError, verifyCostConfirmation } from './cost-plan.mjs'

const TERMINAL_STATES = new Set(['completed', 'partial', 'cancelled'])

function childOperationId(parentId, chapterId) {
  const hex = createHash('sha256').update(String(parentId) + '\0' + String(chapterId)).digest('hex')
  const variant = ((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`
}

import { resolveBookEngine } from '../domain/book-voice-config.mjs'

async function loadBookChaptersWithMeta(library, bookId, chapterIds = null, scope = 'all', { mode = null, engine = null } = {}) {
  const hasExplicitIds = Array.isArray(chapterIds)
  if (hasExplicitIds && chapterIds.length === 0) {
    return { chapters: [], scanTruncated: false }
  }
  const all = []
  let scanTruncated = false
  for (let offset = 0; ; offset += 80) {
    const page = await library.chapters(bookId, offset, '', mode ? { mode, engine } : undefined)
    all.push(...page)
    if (page.length < 80) break
    if (all.length >= 20_000) {
      const probe = await library.chapters(bookId, offset + 80, '', mode ? { mode, engine } : undefined)
      if (probe.length > 0) scanTruncated = true
      break
    }
  }
  let selected = all
  if (hasExplicitIds) {
    const want = new Set(chapterIds.filter(cid => typeof cid === 'string' && cid))
    selected = all.filter(ch => want.has(ch.id))
  }
  if (scope === 'unfinished') {
    selected = selected.filter(ch => !ch.hasAudio)
  } else if (scope === 'stale') {
    selected = selected.filter(ch => ch.hasCompleteBaseline === true && ch.audioStatus === 'stale')
  } else if (scope === 'unfinished_or_stale') {
    selected = selected.filter(ch => ['none', 'partial', 'stale'].includes(ch.audioStatus))
  }
  return { chapters: selected, scanTruncated }
}

function computeBatchScopeSignature({ bookId, scope, mode, engine, chapters }) {
  const payload = JSON.stringify({
    b: bookId,
    s: scope,
    m: mode,
    e: engine,
    c: (chapters ?? []).map(ch => [ch.id, ch.rev ?? 0, ch.audioStatus ?? null, Boolean(ch.hasCompleteBaseline)]),
  })
  return createHash('sha256').update(payload).digest('hex').slice(0, 32)
}

function deriveBatchState(jobRows, currentState = 'running', failedChapters = [], snapshot = null) {
  if (currentState === 'cancelled') return 'cancelled'
  if (currentState === 'failed') return 'failed'
  if (snapshot?.phase === 'preparing' && currentState === 'running') return 'running'
  const preFailed = Array.isArray(failedChapters) && failedChapters.length > 0
  if (!jobRows.length) return preFailed ? 'partial_failed' : 'completed'
  const active = jobRows.some(j => j && ['queued', 'running'].includes(j.state) && !j.progress?.error)
  if (active) return 'running'
  const hasPaused = jobRows.some(j => j && j.state === 'paused' && !j.progress?.error)
  if (hasPaused) return 'paused'
  const anyError = jobRows.some(j => !j || j.state === 'partial' || Boolean(j.progress?.error))
  if (anyError || preFailed) return 'partial_failed'
  if (jobRows.every(j => j?.state === 'cancelled')) return 'cancelled'
  if (jobRows.some(j => j?.state === 'cancelled')) return 'partial_failed'
  return 'completed'
}

export function createBatchPipeline({ library, jobs, production, registry }) {
  const startingBooks = new Set()
  const activePreparations = new Set()

  async function reconcileRun(run) {
    if (!run) return null
    if (run.state === 'running' && run.snapshot?.phase === 'preparing' && !activePreparations.has(run.id)) {
      // A host restart may have happened between a child commit and the final
      // batch receipt. Recover child IDs from their deterministic receipts;
      // never recreate a chargeable child automatically.
      const intended = run.snapshot.candidateIds ?? run.snapshot.chapterIds ?? []
      const members = new Set(run.jobIds ?? [])
      const operationIds = [...intended.map(cid => childOperationId(run.id, cid)), childOperationId(run.id, intended.join(','))]
      for (const operationId of operationIds) {
        const receipt = await library.operation?.(operationId)
        if (Array.isArray(receipt)) for (const id of receipt) if (typeof id === 'string') members.add(id)
      }
      const rows = await Promise.all([...members].map(id => library.job(id)))
      const recovered = new Set(rows.filter(Boolean).map(job => job.chapter))
      const failed = [...(run.failedChapters ?? [])]
      for (const chapterId of intended) if (!recovered.has(chapterId) && !failed.some(item => item.chapterId === chapterId)) {
        failed.push({ chapterId, error: 'BATCH_INTERRUPTED' })
      }
      run = await library.updateBatchRunState({
        id: run.id, jobIds: [...members], failedChapters: failed,
        state: members.size ? 'running' : 'partial_failed',
        snapshot: { ...run.snapshot, phase: 'queued' },
      })
    }
    if (run.state === 'running' && typeof library.recoverBatchBudgetLedger === 'function') {
      await library.recoverBatchBudgetLedger({ parentOperationId: run.id }).catch(() => null)
    }
    const failedChapters = Array.isArray(run.failedChapters) ? run.failedChapters : []
    const jobRows = await Promise.all((run.jobIds ?? []).map(id => library.job(id)))
    const nextState = deriveBatchState(jobRows, run.state, failedChapters, run.snapshot)
    const activeRun = nextState !== run.state
      ? await library.updateBatchRunState({ id: run.id, state: nextState })
      : run
    const counts = { total: jobRows.length, completed: 0, partial: 0, running: 0, queued: 0, paused: 0, cancelled: 0, failed: failedChapters.length }
    const items = jobRows.map((job, idx) => {
      if (!job) {
        counts.failed += 1
        return { id: run.jobIds[idx], state: 'missing', error: 'JOB_NOT_FOUND' }
      }
      if (job.state === 'partial') counts.partial += 1
      else if (job.progress?.error) counts.failed += 1
      else if (job.state === 'completed') counts.completed += 1
      else if (job.state === 'running') counts.running += 1
      else if (job.state === 'queued') counts.queued += 1
      else if (job.state === 'paused') counts.paused += 1
      else if (job.state === 'cancelled') counts.cancelled += 1
      return {
        id: job.id,
        chapter: job.chapter,
        title: job.title,
        state: job.state,
        error: job.progress?.error ?? null,
        stage: job.progress?.stage ?? null,
        pauseReason: job.progress?.pauseReason ?? null,
      }
    })
    return { ...activeRun, failedChapters, counts, items }
  }

  function batchPrepareInput(input, { engine, mode, preset, selection, operationId, bookId }) {
    const skipExistingScript = input.skipExistingScript !== false
    return {
      engine, mode, purpose: input.autoSynthesize === false ? 'cast' : 'generate',
      clean: input.clean === true && !skipExistingScript,
      forceRecast: !skipExistingScript, reuse: skipExistingScript,
      estimateAi: false, operationId,
      ...(input.autoConfirmed === true ? { autoConfirmed: true, castReviewPolicy: 'auto_confirm' } : {}),
      ...(selection ? { selection } : {}),
      ...(preset ? { presetId: preset.id } : {}),
      batchIntent: {
        bookId, skipExistingScript, autoSynthesize: input.autoSynthesize !== false,
        autoCastFallback: input.autoCastFallback !== false,
        allowAiCastOnFallback: input.allowAiCastOnFallback !== false,
        overwriteVoices: input.overwriteVoices === true, applyDsp: input.applyDsp === true,
        autoConfirmed: input.autoConfirmed === true,
      },
    }
  }

  async function estimateBatchCost(input = {}) {
    const { bookId, chapterIds = null, scope = 'all', engine, mode, skipExistingScript = true, autoCastFallback = true, presetId = null, operationId = null } = input
    if (typeof bookId !== 'string' || !bookId.trim()) throw new Error('INVALID_INPUT')
    const id = bookId.trim()
    if (await library.isSnippet?.(id)) throw new Error('BOOK_NOT_FOUND')
    const settingsValues = (await library.settings?.())?.values ?? {}
    let preset = null
    if (typeof presetId === 'string' && presetId.trim()) preset = await library.getPreset(presetId.trim())
    const resolvedEngine = resolveBookEngine({
      explicitEngine: engine || preset?.defaultEngine,
      globalDefaultEngine: settingsValues.engine,
    }).engine
    const resolvedMode = mode || preset?.defaultMode || 'multi'
    const resolvedScope = ['unfinished', 'stale', 'unfinished_or_stale'].includes(scope) ? scope : 'all'
    const { chapters, scanTruncated } = await loadBookChaptersWithMeta(library, id, chapterIds, resolvedScope, { mode: resolvedMode, engine: resolvedEngine })
    const totalMatchedCount = chapters.length
    const truncated = totalMatchedCount > 500
    const remaining = Math.max(0, totalMatchedCount - 500)
    const slice = chapters.slice(0, 500)
    const scopeSignature = computeBatchScopeSignature({
      bookId: id,
      scope: resolvedScope,
      mode: resolvedMode,
      engine: resolvedEngine,
      chapters: slice,
    })
    const totalCharacters = slice.reduce((sum, ch) => sum + (Number(ch.characters) || 0), 0)
    const readyCount = slice.filter(ch => Boolean(ch.hasAudio)).length

    let structuredAutoCastCount = 0
    let needsAiCastCount = 0
    let estimatedAiRequests = 0
    let protectedCount = 0
    const roles = (await library.roles?.(id)) ?? []
    const simulatedRoles = roles.map(role => ({ ...role, voices: { ...(role.voices ?? {}) } }))
    if (resolvedMode === 'multi') {
      for (const ch of slice) {
        const detail = await library.chapter(ch.id)
        const hasLockedLines = Boolean(detail?.editorial?.lines?.some(line => line?.manualLocked === true))
        const hasReusable = detail ? hasReusableScript(detail, simulatedRoles) : false
        if (hasLockedLines || (skipExistingScript && hasReusable)) {
          protectedCount += 1
          continue
        }
        const parsed = autoCastFallback ? parseAutoCastScript(detail?.text ?? '', simulatedRoles) : null
        if (parsed?.ok) {
          structuredAutoCastCount += 1
          for (const created of parsed.rolesToCreate ?? []) {
            if (created?.id && !simulatedRoles.some(role => role.id === created.id)) simulatedRoles.push(created)
          }
        } else {
          needsAiCastCount += 1
          estimatedAiRequests += Math.max(1, Math.ceil((Number(ch.characters) || 0) / 3500))
        }
      }
    }

    const effectiveAutoCastFallback = scope === 'stale' ? input.autoCastFallback === true : autoCastFallback
    let costPlan = null
    let reusedParts = 0
    let newChars = 0
    const staleCount = slice.filter(ch => ch.audioStatus === 'stale').length
    if (jobs && slice.length) {
      const preview = await jobs.prepare(slice.map(ch => ch.id), batchPrepareInput({ ...input, autoCastFallback: effectiveAutoCastFallback }, {
        engine: resolvedEngine, mode: resolvedMode, preset,
        selection: input.selection ?? settingsValues.selection ?? null, operationId, bookId: id,
      }))
      costPlan = preview.costPlan ?? null
      reusedParts = preview.incrementalQuote?.reusedParts ?? costPlan?.scope?.reusedParts ?? 0
      newChars = preview.incrementalQuote?.newChars ?? costPlan?.scope?.newChars ?? costPlan?.chars ?? 0
    }
    const budgetByEngine = {}
    if (resolvedEngine && resolvedEngine !== 'edge') {
      budgetByEngine[resolvedEngine] = Math.max(0, Number.isSafeInteger(newChars) && newChars > 0 ? newChars : totalCharacters)
    }
    return {
      bookId: id,
      chapterIds: slice.map(ch => ch.id),
      chapterCount: slice.length,
      totalMatchedCount,
      truncated,
      remaining,
      scanTruncated,
      scopeSignature,
      totalCharacters,
      readyCount,
      staleCount,
      reusedParts,
      newChars,
      budgetByEngine,
      structuredAutoCastCount,
      needsAiCastCount,
      estimatedAiRequests,
      protectedCount,
      engine: resolvedEngine,
      mode: resolvedMode,
      simulatedRoleCount: simulatedRoles.length,
      ...(costPlan ? { costPlan } : {}),
    }
  }

  async function startBatchProduction(input = {}, signal) {
    const bookId = typeof input.bookId === 'string' ? input.bookId.trim() : ''
    if (!bookId) throw new Error('INVALID_INPUT')
    if (await library.isSnippet?.(bookId)) throw new Error('BOOK_NOT_FOUND')

    const operationId = typeof input.operationId === 'string' && input.operationId.trim() ? input.operationId.trim() : input.costConfirmation?.snapshot?.operationId || randomUUID()
    if (operationId) {
      const replay = await library.getBatchRun(operationId)
      if (replay) {
        if (replay.book !== bookId) throw new Error('OPERATION_ID_REUSED')
        return { ...(await reconcileRun(replay)), replay: true }
      }
    }

    if (startingBooks.has(bookId)) throw new Error('BATCH_ALREADY_RUNNING')
    startingBooks.add(bookId)
    try {
      const recentRuns = await library.listBatchRuns({ book: bookId, limit: 10 })
      for (const run of recentRuns) {
        if (run.state !== 'running') continue
        const reconciled = await reconcileRun(run)
        if (reconciled?.state === 'running') throw new Error('BATCH_ALREADY_RUNNING')
      }

      const settingsValues = (await library.settings?.())?.values ?? {}
      let preset = null
      if (typeof input.presetId === 'string' && input.presetId.trim()) {
        preset = await library.getPreset(input.presetId.trim())
      }
      const engine = input.engine ?? preset?.defaultEngine ?? settingsValues.engine ?? 'edge'
      const mode = input.mode ?? preset?.defaultMode ?? 'multi'
      if (registry && !registry.isKnownEngine(engine, settingsValues)) throw new Error('INVALID_INPUT')
      if (!['reading', 'multi'].includes(mode)) throw new Error('INVALID_INPUT')
      const selection = input.selection ?? settingsValues.selection ?? null

      const scope = ['unfinished', 'stale', 'unfinished_or_stale'].includes(input.scope) ? input.scope : 'all'
      if (Array.isArray(input.chapterIds) && input.chapterIds.length === 0) throw new Error('CHAPTER_NOT_FOUND')
      const { chapters: matchedChapters } = await loadBookChaptersWithMeta(library, bookId, input.chapterIds, scope, { mode, engine })
      const chapters = matchedChapters.slice(0, 500)
      const currentScopeSig = computeBatchScopeSignature({ bookId, scope, mode, engine, chapters })
      const expectedIds = Array.isArray(input.expectedChapterIds) ? input.expectedChapterIds : null
      const expectedScopeSig = typeof input.expectedScopeSig === 'string' && input.expectedScopeSig ? input.expectedScopeSig : null
      const idsChanged = Boolean(expectedIds && (expectedIds.length !== chapters.length || expectedIds.some((cid, idx) => chapters[idx]?.id !== cid)))
      const sigChanged = Boolean(expectedScopeSig && currentScopeSig !== expectedScopeSig)
      if (idsChanged || sigChanged) {
        const err = new Error('VERSION_CONFLICT')
        err.details = {
          scopeChanged: true,
          latestIds: chapters.map(ch => ch.id),
          latestCount: chapters.length,
          totalMatchedCount: matchedChapters.length,
          latestScopeSig: currentScopeSig,
        }
        throw err
      }
      if (!chapters.length) throw new Error('CHAPTER_NOT_FOUND')

      const skipExistingScript = input.skipExistingScript !== false
      const autoSynthesize = input.autoSynthesize !== false
      const autoCastFallback = scope === 'stale' ? input.autoCastFallback === true : input.autoCastFallback !== false
      const allowAiCastOnFallback = input.allowAiCastOnFallback !== false
      const purpose = autoSynthesize ? 'generate' : 'cast'
      const parentInput = batchPrepareInput({ ...input, autoCastFallback }, { engine, mode, preset, selection, operationId, bookId })
      let parentAuthorization = null
      const originalTexts = new Map()
      if (jobs && chapters.length) {
        const preview = await jobs.prepare(chapters.map(ch => ch.id), parentInput, signal)
        if (preview.costPlan?.requiresConfirmation) {
          if (!input.costConfirmation) throw confirmationRequiredError(preview.costPlan)
          parentAuthorization = verifyCostConfirmation(input.costConfirmation, { costPlan: preview.costPlan, purpose })
        }
        for (const ch of chapters) {
          const detail = await library.chapter(ch.id)
          const approved = preview.rows.find(row => row.id === ch.id)
          if (!approved || detail.rev !== approved.rev || detail.rolesRev !== approved.rolesRev) throw new Error('VERSION_CONFLICT')
          originalTexts.set(ch.id, costFingerprint(detail.text))
        }
      }

      activePreparations.add(operationId)
      const batchSnapshot = {
        engine, mode, purpose, clean: input.clean === true, skipExistingScript,
        autoCastFallback, allowAiCastOnFallback, overwriteVoices: input.overwriteVoices === true,
        applyDsp: input.applyDsp === true, selection, presetId: preset?.id ?? null,
        chapterIds: chapters.map(ch => ch.id), phase: 'preparing',
      }
      await library.createBatchRun({
        claimOnly: true,
        id: operationId,
        book: bookId,
        presetId: preset?.id ?? null,
        jobIds: [],
        failedChapters: [],
        state: 'running',
        snapshot: batchSnapshot,
      })

      let finalized = false
      let createdRun
      let autoCastCount = 0
      let skippedProtectedCount = 0
      let appliedPreset = null
      try {
      if (preset) {
        appliedPreset = await library.applyPresetToBook({
          presetId: preset.id,
          book: bookId,
          overwriteVoices: input.overwriteVoices === true,
          applyDsp: input.applyDsp === true,
        })
      }

      const roles = (await library.roles?.(bookId)) ?? []
      const failedChapters = []
      const failedSet = new Set()
      const candidateIds = []

      for (const ch of chapters) {
        signal?.throwIfAborted?.()
        const detail = await library.chapter(ch.id)
        const hasReusable = hasReusableScript(detail, roles)
        const hasLockedLines = Boolean(detail.editorial?.lines?.some(line => line?.manualLocked === true))
        if (purpose === 'cast' && (hasLockedLines || (skipExistingScript && hasReusable))) {
          skippedProtectedCount += 1
          continue
        }
        if (autoCastFallback && mode === 'multi' && !hasReusable && !hasLockedLines && production?.autoCast) {
          try {
            await production.autoCast({
              chapter: detail.id,
              previewOnly: false,
              base: {
                rev: detail.rev,
                rolesRev: detail.rolesRev,
                editorialResultJob: detail.editorial?.resultJob ?? null,
              },
            }, signal)
            autoCastCount += 1
          } catch (err) {
            if (err?.message === 'NO_STRUCTURED_ROLES') {
              if (!allowAiCastOnFallback) {
                failedChapters.push({ chapterId: detail.id, title: detail.title, error: err.message })
                failedSet.add(detail.id)
                continue
              }
            } else {
              failedChapters.push({ chapterId: detail.id, title: detail.title, error: err?.message ?? 'SERVICE_UNAVAILABLE' })
              failedSet.add(detail.id)
              continue
            }
          }
        }
        if (!failedSet.has(detail.id)) candidateIds.push(detail.id)
      }

      if (!candidateIds.length && !failedChapters.length && !skippedProtectedCount) {
        throw new Error('MAKE_NOTHING')
      }

      const preparing = await library.getBatchRun(operationId)
      if (preparing?.state !== 'running') throw new Error('JOB_STATE_CHANGED')
      await library.updateBatchRunState({
        id: operationId, failedChapters, snapshot: { ...preparing.snapshot, candidateIds },
      })
      const assertPreparing = async () => {
        signal?.throwIfAborted?.()
        if ((await library.getBatchRun(operationId))?.state !== 'running') throw new Error('JOB_STATE_CHANGED')
      }
      const jobIds = []
      let batchPriority = null
      if (candidateIds.length > 0) {
        batchPriority = await library.reserveJobPriority()
        const basePrepareInput = { ...parentInput, estimateAi: true, batchIntent: null }
        // Child intents may cover a subset of the parent only. The parent
        // authorization was checked before applying the preset or auto-cast.
        // The locally derived proof cannot expand the approved engines/text.
        async function authorizeChild(prepared) {
          if (!prepared.costPlan?.requiresConfirmation) return null
          if (!parentAuthorization) throw confirmationRequiredError(prepared.costPlan)
          if (prepared.costPlan.scope?.cloudIdentity && prepared.costPlan.scope.cloudIdentity !== parentAuthorization.scope?.cloudIdentity) throw new Error('MODEL_PLAN_STALE')
          for (const item of prepared.costPlan.engines) {
            if (!parentAuthorization.engines.some(approved => costFingerprint(approved) === costFingerprint(item))) throw new Error('MODEL_PLAN_STALE')
          }
          for (const row of prepared.rows) {
            const detail = await library.chapter(row.id)
            if (!originalTexts.has(row.id) || originalTexts.get(row.id) !== costFingerprint(detail.text)
              || detail.rev !== row.rev || detail.rolesRev !== row.rolesRev) throw new Error('MODEL_PLAN_STALE')
          }
          const { proof, ...snapshot } = prepared.costPlan
          return { snapshot, proof }
        }

      const authorizedAutoConfirm = Boolean(
        input.autoConfirmed === true
        && parentAuthorization?.scope?.options?.autoConfirmed === true,
      )
      if (authorizedAutoConfirm && typeof library.initBatchBudget === 'function' && engine !== 'edge') {
        const capChars = input.budgetByEngine && typeof input.budgetByEngine === 'object'
          ? input.budgetByEngine
          : { [engine]: Math.max(0, Number(parentAuthorization?.chars ?? 0) || chapters.reduce((s, c) => s + (Number(c.characters) || 0), 0)) }
        const approvedEngines = (parentAuthorization?.engines ?? []).map(e => e?.engine ?? e).filter(e => e && e !== 'edge')
        if (typeof library.recordGrant === 'function' && !(await library.operationGrant?.(operationId))) {
          await library.recordGrant({
            operationId,
            ownerId: typeof library.libraryId === 'function' ? await library.libraryId() : 'local',
            scopeSubject: parentAuthorization.scopeSubject,
            purpose,
            planDigest: parentAuthorization.digest,
            scope: { ...parentAuthorization.scope, authorizedEngines: parentAuthorization.engines, budgetByEngine: capChars },
            termsVersion: parentAuthorization.termsVersion,
            kind: 'batch',
          })
        }
        await library.initBatchBudget({ operationId, budgetByEngine: capChars, approvedEngines })
      }
      const enqueueSingle = async cid => {
          const singleInput = {
            ...basePrepareInput,
            operationId: childOperationId(operationId, cid),
            ...(authorizedAutoConfirm ? { autoConfirmed: true, castReviewPolicy: 'auto_confirm', allowOverlap: false, parentBatchOperationId: operationId } : {}),
          }
          const prepared = await jobs.prepare([cid], singleInput, signal)
          const costConfirmation = await authorizeChild(prepared)
          const bases = prepared.rows.map(row => ({
            id: row.id,
            rev: row.rev,
            rolesRev: row.rolesRev,
            editorialResultJob: row.editorialResultJob ?? null,
          }))
          await assertPreparing()
          const enqueued = await jobs.enqueuePrepared([cid], {
            ...singleInput,
            bases,
            ...(prepared.aiPlan?.confirmation ? { confirmation: prepared.aiPlan.confirmation } : {}),
            ...(costConfirmation ? { costConfirmation } : {}),
          }, signal, { priority: batchPriority, deferKick: true, batchParentId: operationId })
          for (const job of enqueued) {
            if (job?.id) jobIds.push(job.id)
          }
          try {
            await library.updateBatchRunState({ id: operationId, state: 'running', jobIds, failedChapters })
          } catch (error) {
            for (const id of jobIds) await jobs.action(id, 'cancel').catch(() => {})
            throw error
          }
        }

        let batchEnqueued = false
        try {
          const childInput = {
            ...basePrepareInput,
            operationId: childOperationId(operationId, candidateIds.join(',')),
            ...(authorizedAutoConfirm ? { autoConfirmed: true, castReviewPolicy: 'auto_confirm', allowOverlap: false, parentBatchOperationId: operationId } : {}),
          }
          const prepared = await jobs.prepare(candidateIds, childInput, signal)
          const costConfirmation = await authorizeChild(prepared)
          const bases = prepared.rows.map(row => ({
            id: row.id,
            rev: row.rev,
            rolesRev: row.rolesRev,
            editorialResultJob: row.editorialResultJob ?? null,
          }))
          await assertPreparing()
          const enqueued = await jobs.enqueuePrepared(candidateIds, {
            ...childInput,
            bases,
            ...(prepared.aiPlan?.confirmation ? { confirmation: prepared.aiPlan.confirmation } : {}),
            ...(costConfirmation ? { costConfirmation } : {}),
          }, signal, { priority: batchPriority, deferKick: true, batchParentId: operationId })
          for (const job of enqueued) {
            if (job?.id) jobIds.push(job.id)
          }
          batchEnqueued = true
          try {
            await library.updateBatchRunState({ id: operationId, state: 'running', jobIds, failedChapters })
          } catch (error) {
            for (const id of jobIds) await jobs.action(id, 'cancel').catch(() => {})
            throw error
          }
        } catch (batchErr) {
          if (signal?.aborted || batchErr?.name === 'AbortError' || batchErr?.message === 'JOB_STATE_CHANGED' || batchEnqueued) throw batchErr
          batchEnqueued = false
        }

        if (!batchEnqueued) {
          for (const cid of candidateIds) {
            signal?.throwIfAborted?.()
            try {
              await enqueueSingle(cid)
            } catch (err) {
              if (signal?.aborted || err?.name === 'AbortError' || err?.message === 'JOB_STATE_CHANGED') throw err
              const ch = chapters.find(item => item.id === cid)
              failedChapters.push({ chapterId: cid, title: ch?.title ?? cid, error: err?.message ?? 'SERVICE_UNAVAILABLE' })
            }
          }
        }
      }

      if (!jobIds.length && !failedChapters.length && !skippedProtectedCount) {
        throw new Error('MAKE_NOTHING')
      }

      const runState = jobIds.length > 0 ? 'running' : (failedChapters.length > 0 ? 'partial_failed' : 'completed')
      try {
        await assertPreparing()
        createdRun = await library.updateBatchRunState({
          id: operationId,
          jobIds,
          failedChapters,
          state: runState,
          snapshot: {
            engine, mode, purpose, clean: input.clean === true, skipExistingScript,
            autoCastFallback, allowAiCastOnFallback, overwriteVoices: input.overwriteVoices === true,
            applyDsp: input.applyDsp === true, selection, presetId: preset?.id ?? null,
            chapterIds: chapters.map(ch => ch.id), phase: 'queued',
          },
        })
        finalized = true
      } catch (err) {
        for (const id of jobIds) {
          await jobs.action(id, 'cancel').catch(() => {})
        }
        throw err
      }

      if (jobIds.length > 0) {
        jobs.kick?.()
      }
      } catch (prepErr) {
        if (!finalized) {
          await library.updateBatchRunState({
            id: operationId,
            jobIds: [],
            failedChapters: [],
            state: 'failed',
            snapshot: { ...batchSnapshot, phase: 'failed', error: prepErr?.message ?? 'SERVICE_UNAVAILABLE' },
          }).catch(() => {})
        }
        throw prepErr
      }
      const status = await reconcileRun(createdRun)
      return {
        ...status,
        autoCastCount,
        skippedProtectedCount,
        appliedPreset,
        isCustomEngine: isCustomEngineId(engine),
      }
    } finally {
      activePreparations.delete(operationId)
      startingBooks.delete(bookId)
    }
  }

  async function getBatchStatus({ batchId = null, bookId = null } = {}) {
    let run = null
    if (typeof batchId === 'string' && batchId.trim()) {
      run = await library.getBatchRun(batchId.trim())
      if (!run) throw new Error('BATCH_NOT_FOUND')
      return reconcileRun(run)
    }
    if (typeof bookId === 'string' && bookId.trim()) {
      const list = await library.listBatchRuns({ book: bookId.trim(), limit: 1 })
      run = list[0] ?? null
      if (!run) return { run: null }
      return reconcileRun(run)
    }
    throw new Error('INVALID_INPUT')
  }

  async function resumeBatchRun(batchId, signal) {
    if (typeof batchId !== 'string' || !batchId.trim()) throw new Error('INVALID_INPUT')
    const run = await library.getBatchRun(batchId.trim())
    if (!run) throw new Error('BATCH_NOT_FOUND')
    const jobRows = await Promise.all((run.jobIds ?? []).map(id => library.job(id)))
    if (run.state === 'cancelled') return reconcileRun(run)
    const resumable = jobRows.filter(j => j && j.state === 'paused' && !j.progress?.error)
    const queued = jobRows.filter(j => j && j.state === 'queued')
    if (!resumable.length && !queued.length) return reconcileRun(run)
    for (const job of resumable) {
      signal?.throwIfAborted?.()
      try {
        await jobs.action(job.id, 'resume')
      } catch (err) {
        if (!['JOB_STATE_CHANGED', 'JOB_NOT_FOUND'].includes(err?.message)) throw err
      }
    }
    await library.updateBatchRunState({ id: run.id, state: 'running' })
    jobs.kick?.()
    return reconcileRun(await library.getBatchRun(run.id))
  }

  async function retryFailedChapters(batchId, signal, extra = {}) {
    if (typeof batchId !== 'string' || !batchId.trim()) throw new Error('INVALID_INPUT')
    const run = await library.getBatchRun(batchId.trim())
    if (!run) throw new Error('BATCH_NOT_FOUND')
    const jobRows = await Promise.all((run.jobIds ?? []).map(id => library.job(id)))
    const retryIds = new Set((run.failedChapters ?? []).map(item => item.chapterId).filter(Boolean))
    let hasSkippedUncertain = false
    for (const job of jobRows) {
      if (!job) continue
      const isUncertain = Boolean(job.progress?.uncertain || job.progress?.error === 'UNCERTAIN_RESULT')
      if (isUncertain) { hasSkippedUncertain = true; continue }
      if ((job.state === 'partial' || job.progress?.error) && job.chapter) retryIds.add(job.chapter)
    }
    if (!retryIds.size) {
      if (hasSkippedUncertain) throw new Error('UNCERTAIN_RESULT')
      return reconcileRun(run)
    }
    const snapshot = run.snapshot && typeof run.snapshot === 'object' ? run.snapshot : {}
    if (!snapshot.engine) throw new Error('CONFIRMATION_REQUIRED')
    const preview = await estimateBatchCost({
      ...snapshot,
      autoSynthesize: snapshot.purpose !== 'cast',
      bookId: run.book,
      chapterIds: [...retryIds],
      engine: snapshot.engine,
      mode: snapshot.mode ?? 'multi',
      skipExistingScript: snapshot.skipExistingScript !== false,
      autoCastFallback: snapshot.autoCastFallback !== false,
      presetId: null,
      operationId: extra.operationId ?? randomUUID(),
    })
    if (preview.costPlan?.requiresConfirmation && !extra.costConfirmation) {
      throw Object.assign(new Error('CONFIRMATION_REQUIRED'), { details: { costPlan: preview.costPlan, retryChapterIds: [...retryIds] } })
    }
    return startBatchProduction({
      ...snapshot,
      autoSynthesize: snapshot.purpose !== 'cast',
      bookId: run.book,
      presetId: null,
      chapterIds: [...retryIds],
      operationId: extra.operationId ?? preview.costPlan?.operationId ?? randomUUID(),
      confirmation: extra.confirmation,
      costConfirmation: extra.costConfirmation,
    }, signal)
  }

  async function cancelBatchRun(batchId) {
    if (typeof batchId !== 'string' || !batchId.trim()) throw new Error('INVALID_INPUT')
    const run = await library.getBatchRun(batchId.trim())
    if (!run) throw new Error('BATCH_NOT_FOUND')
    const current = await reconcileRun(run)
    if (current.state === 'completed') return current

    // Close admission first, so a concurrent prepare cannot silently add
    // additional members after cancellation has inspected the run.
    const cancelled = await library.updateBatchRunState({ id: run.id, state: 'cancelled' })
    const jobRows = await Promise.all((cancelled.jobIds ?? []).map(id => library.job(id)))
    const nonRunning = jobRows.filter(job => job && !TERMINAL_STATES.has(job.state) && job.state !== 'running')
    const running = jobRows.filter(job => job && job.state === 'running')
    for (const job of [...nonRunning, ...running]) {
      try {
        await jobs.action(job.id, 'cancel')
      } catch (error) {
        if (!['JOB_STATE_CHANGED', 'JOB_NOT_FOUND'].includes(error?.message)) throw error
      }
    }
    return reconcileRun(await library.getBatchRun(run.id))
  }

  return {
    estimateBatchCost,
    startBatchProduction,
    getBatchStatus,
    resumeBatchRun,
    retryFailedChapters,
    cancelBatchRun,
  }
}
