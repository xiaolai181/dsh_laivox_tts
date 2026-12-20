import { createHash, randomUUID } from 'node:crypto'
import { isCustomEngineId, supportsCapability } from '../domain/engine-caps.mjs'
import { emotions } from '../domain/production.mjs'
import { hasSpeakable, isSeparator } from '../domain/segment.mjs'
import { normalizeInstruct } from '../domain/voice-direction.mjs'
import { assertTermsAccepted, CURRENT_TERMS_VERSION } from '../domain/workflow.mjs'
import { edgeVoices } from './edge.mjs'
import { createDefaultRegistry, laivoxCatalog } from './engines/index.mjs'
import { prepareStoredAudio } from './stored-audio.mjs'
import { synthesizePart } from './synthesis.mjs'
import { readWav } from './wav.mjs'
import { buildCostPlan, costTypeForEngine, costFingerprint, engineCostIdentity, confirmationRequiredError, verifyCostConfirmation } from './cost-plan.mjs'

export const QUICK_TEXT_MAX = 2000

/**
 * Create the Quick Studio service for ad-hoc synthesis into `quick_takes`,
 * completely decoupled from chapter jobs and session instant chat speech.
 */
export function createQuickStudioService({
  library,
  gatewayFor,
  registry = createDefaultRegistry(),
  synthesize: synthesizeAudio = synthesizePart,
  prepareAudio = prepareStoredAudio,
} = {}) {
  const inflight = new Set()
  const running = new Map()
  const starting = new Set()
  let disposed = false

  function inputDigest(input) {
    return createHash('sha256').update(JSON.stringify({
      text: input.text, engine: input.engine, voiceId: input.voiceId,
      emotion: input.emotion, intensity: input.intensity, instruct: input.instruct ?? '',
    })).digest('hex')
  }

  async function persistStart(operationId, input, requestId, account, authorizedIdentity) {
    const libraryKey = typeof library.libraryId === 'function' ? await library.libraryId() : 'local'
    const digest = inputDigest(input)
    await library.recordGrant({
      operationId,
      ownerId: libraryKey,
      scopeSubject: digest,
      purpose: 'quick',
      planDigest: digest,
      scope: { inputFingerprint: digest, engine: input.engine, requestId, account, authorizedIdentity },
      claimOnly: true,
      termsVersion: CURRENT_TERMS_VERSION,
      state: 'running',
      progress: { requestId, taskId: null, takeId: null, recoveryInput: input },
      kind: 'quick',
      receipt: { operationId, state: 'running' },
    })
  }

  async function run({ text, engine = 'edge', voiceId, emotion = 'neutral', intensity = 0, instruct = '', operationId = null, requestId = null, account = null, authorizedIdentity = null, recoverTaskId = null } = {}, signal) {
    if (disposed) throw new Error('PLUGIN_STOPPED')
    signal?.throwIfAborted?.()
    const settings = (await library.settings?.())?.values ?? null
    if (!registry.isKnownEngine(engine, settings)) throw new Error('INVALID_INPUT')
    const manifest = registry.getManifest(engine, settings)
    if (typeof text !== 'string' || typeof voiceId !== 'string' || !voiceId.trim()) throw new Error('INVALID_INPUT')
    const cleanText = text.trim()
    const charLen = [...cleanText].length
    if (!cleanText || charLen > QUICK_TEXT_MAX || isSeparator(cleanText) || !hasSpeakable(cleanText)) {
      throw new Error(charLen > QUICK_TEXT_MAX ? 'TEXT_TOO_LONG' : 'INVALID_INPUT')
    }
    const cleanEmotion = emotions.includes(emotion) ? emotion : 'neutral'
    const cleanIntensity = cleanEmotion === 'neutral' ? 0 : ([0, 1, 2].includes(intensity) ? intensity : 0)
    const cleanInstruct = supportsCapability(manifest, 'supportsInstruct') ? normalizeInstruct(instruct) : ''
    const cleanVoice = voiceId.trim()

    if (engine === 'edge' && !edgeVoices.some(item => item.id === cleanVoice)) {
      throw new Error('EDGE_INVALID_VOICE')
    }

    const local = new AbortController()
    inflight.add(local)
    const scoped = signal ? AbortSignal.any([signal, local.signal]) : local.signal
    try {
      let credentialFingerprint = null
      let gatewayClient
      if (engine === 'laivox') {
        if (typeof gatewayFor !== 'function') throw new Error('LAIVOX_KEY_REQUIRED')
        const gw = await gatewayFor(account || undefined, scoped)
        gatewayClient = gw?.client
        credentialFingerprint = gw?.credentialFingerprint ?? null
        if (!recoverTaskId) {
          const catalog = await laivoxCatalog(gw, scoped)
          const voice = catalog.find(item => item.id === cleanVoice)
          if (!voice) throw new Error('VOICE_UNAVAILABLE')
          if (voice.usable === false) throw new Error('LAIVOX_VOICE_UNAVAILABLE')
        }
      } else if (isCustomEngineId(engine)) {
        if (!manifest?.configured) {
          throw new Error(manifest?.requiresKey ? 'CUSTOM_ENGINE_KEY_REQUIRED' : 'INVALID_INPUT')
        }
      }

      if (!recoverTaskId && authorizedIdentity && authorizedIdentity !== engineCostIdentity(engine, settings, account, credentialFingerprint).identity) {
        throw new Error('MODEL_PLAN_STALE')
      }
      const part = {
        id: 0,
        text: cleanText,
        voiceId: cleanVoice,
        emotion: cleanEmotion,
        intensity: cleanIntensity,
        ...(cleanInstruct ? { instruct: cleanInstruct } : {}),
        ...(engine === 'laivox' ? { requestId: requestId || randomUUID(), variant: 'standard', ...(recoverTaskId ? { taskId: recoverTaskId } : {}) } : {}),
      }

      const save = async () => {
        if (!operationId || typeof library.updateOperationState !== 'function') return
        const current = await library.operationGrant(operationId)
        await library.updateOperationState({
          operationId,
          state: 'running',
          progress: { ...(current?.progress ?? {}), requestId: part.requestId ?? requestId, taskId: part.taskId ?? null },
        })
      }
      if (operationId) await save()
      let pcm
      if (recoverTaskId) {
        const wav = await gatewayClient.audio(recoverTaskId, scoped)
        pcm = { ...readWav(wav), originalWav: wav }
      } else {
        pcm = await synthesizeAudio(engine, part, gatewayClient, save, scoped, { registry, settings, freezeGone: true })
      }
      scoped.throwIfAborted()
      const stored = engine === 'laivox' && pcm.originalWav
        ? await prepareAudio(pcm, { originalWav: pcm.originalWav, engine, signal: scoped })
        : await prepareAudio(pcm, { engine, signal: scoped })
      const duration = stored.frames != null && stored.rate
        ? stored.frames / stored.rate
        : pcm.data.byteLength / (pcm.rate * pcm.channels * 2)

      return await library.saveQuickTake({
        id: operationId || randomUUID(),
        operationId,
        text: cleanText,
        engine,
        voiceId: cleanVoice,
        emotion: cleanEmotion,
        intensity: cleanIntensity,
        instruct: cleanInstruct,
        rate: stored.rate,
        channels: stored.channels,
        codec: stored.codec,
        frames: stored.frames,
        data: stored.payload,
        payload: stored.payload,
        duration,
      })
    } finally {
      inflight.delete(local)
    }
  }

  async function start(input = {}, signal) {
    assertTermsAccepted(await library.settings())
    const engine = input.engine ?? 'edge'
    const normalized = {
      text: String(input.text ?? '').trim(), engine, voiceId: String(input.voiceId ?? '').trim(),
      emotion: input.emotion ?? 'neutral', intensity: input.intensity ?? 0, instruct: input.instruct ?? '',
    }
    if (!normalized.text || !normalized.voiceId || isSeparator(normalized.text) || !hasSpeakable(normalized.text)) throw new Error('INVALID_INPUT')
    if ([...normalized.text].length > QUICK_TEXT_MAX) throw new Error('TEXT_TOO_LONG')
    const settings = (await library.settings())?.values ?? {}
    if (!registry.isKnownEngine(engine, settings)) throw new Error('INVALID_INPUT')
    const needsConfirm = costTypeForEngine(engine) !== 'edge'
    const operationId = typeof input.operationId === 'string' && input.operationId ? input.operationId : input.costConfirmation?.snapshot?.operationId || randomUUID()
    const digest = inputDigest(normalized)
    const existingResult = existing => {
      if (existing.purpose !== 'quick' || existing.planDigest !== digest) throw new Error('OPERATION_ID_REUSED')
      return { operationId, state: existing.state, takeId: existing.progress?.takeId ?? null, reason: existing.progress?.reason ?? null }
    }
    const existing = typeof library.operationGrant === 'function' ? await library.operationGrant(operationId) : null
    if (existing) return existingResult(existing)
    let account = null, credentialFingerprint = null
    if (engine === 'laivox' && typeof gatewayFor === 'function') {
      const gw = await gatewayFor(undefined, signal)
      account = gw?.account ?? null
      credentialFingerprint = gw?.credentialFingerprint ?? null
    }
    const authorizedIdentity = engineCostIdentity(engine, settings, account, credentialFingerprint).identity
    if (needsConfirm) {
      const libraryKey = typeof library.libraryId === 'function' ? await library.libraryId() : 'local'
      const costPlan = buildCostPlan({
        operationId,
        libraryId: libraryKey,
        purpose: 'generate',
        scope: { quick: true, inputFingerprint: costFingerprint(normalized), engine, voiceId: normalized.voiceId },
        engines: [engineCostIdentity(engine, settings, account, credentialFingerprint)],
        segments: 1,
        chars: [...normalized.text].length,
      })
      if (!input.costConfirmation) throw confirmationRequiredError(costPlan)
      verifyCostConfirmation(input.costConfirmation, { costPlan, purpose: 'generate' })
    }
    if (!input.operationId && !input.costConfirmation) {
      const pending = typeof library.listPendingOperations === 'function' ? await library.listPendingOperations({ purpose: 'quick' }) : []
      const matches = pending.filter(item => item.planDigest === digest)
      if (matches.length === 1) return status(matches[0].operationId)
      if (matches.length > 1) throw Object.assign(new Error('QUICK_PENDING_AMBIGUOUS'), { details: { operations: matches.map(item => item.operationId) } })
    }
    signal?.throwIfAborted?.()
    if (disposed) throw new Error('PLUGIN_STOPPED')
    const requestId = randomUUID()
    starting.add(operationId)
    try {
      await persistStart(operationId, normalized, requestId, account, authorizedIdentity)
    } catch (error) {
      starting.delete(operationId)
      if (error?.message !== 'OPERATION_ID_REUSED') throw error
      const saved = await library.operationGrant(operationId)
      if (!saved) throw error
      return existingResult(saved)
    }
    launch(operationId, { ...input, operationId, requestId, account, authorizedIdentity })
    return { operationId, state: 'running' }
  }

  function launch(operationId, input) {
    const task = run(input, undefined).catch(async error => {
      const saved = await library.operationGrant(operationId).catch(() => null)
      if (saved?.state !== 'completed') await library.updateOperationState({
        operationId,
        state: error?.uncertain || saved?.progress?.taskId || error?.message === 'PLUGIN_STOPPED' ? 'uncertain' : 'failed',
        progress: { ...(saved?.progress ?? {}), reason: error?.message ?? 'SERVICE_UNAVAILABLE' },
      }).catch(() => {})
      throw error
    }).finally(() => running.delete(operationId))
    running.set(operationId, task)
    starting.delete(operationId)
    task.catch(() => {})
  }

  async function recover(id) {
    assertTermsAccepted(await library.settings())
    if (running.has(id) || starting.has(id)) return { operationId: id, state: 'running' }
    const grant = await library.operationGrant(id)
    if (!grant || grant.purpose !== 'quick') throw new Error('OPERATION_NOT_FOUND')
    if (grant.state === 'completed') return status(id)
    const { taskId, requestId, recoveryInput } = grant.progress ?? {}
    const { account } = grant.scope ?? {}
    if (grant.scope?.engine !== 'laivox' || !taskId || !account || !recoveryInput || inputDigest(recoveryInput) !== grant.planDigest) throw new Error('QUICK_PENDING')
    if (running.has(id) || starting.has(id)) return { operationId: id, state: 'running' }
    if (!['running', 'uncertain'].includes(grant.state)) throw new Error('QUICK_PENDING')
    starting.add(id)
    try {
      await library.updateOperationState({ operationId: id, state: 'running', expectedRevision: grant.revision, progress: grant.progress })
      launch(id, { ...recoveryInput, operationId: id, requestId, account, recoverTaskId: taskId })
      return { operationId: id, state: 'running' }
    } catch (error) { starting.delete(id); throw error }
  }

  async function pending() {
    const grants = await library.listPendingOperations({ purpose: 'quick' })
    return Promise.all(grants.map(async grant => ({
      ...(await status(grant.operationId)), engine: grant.scope?.engine ?? null,
      recoverable: Boolean(grant.scope?.engine === 'laivox' && grant.scope?.account && grant.progress?.taskId && grant.progress?.recoveryInput),
    })))
  }

  async function status(id) {
    if (typeof id !== 'string' || !id) throw new Error('INVALID_INPUT')
    const grant = await library.operationGrant(id)
    if (!grant || grant.purpose !== 'quick') throw new Error('OPERATION_NOT_FOUND')
    if (grant.progress?.takeId) {
      const take = await library.quickTake(grant.progress.takeId)
      if (!take) return { operationId: id, state: 'removed', takeId: grant.progress.takeId, reason: 'TAKE_REMOVED' }
    }
    if (grant.state === 'running' && !running.has(id) && !starting.has(id)) {
      return { operationId: id, state: 'uncertain', takeId: null, reason: 'QUICK_PENDING' }
    }
    return { operationId: id, state: grant.state, takeId: grant.progress?.takeId ?? null, reason: grant.progress?.reason ?? null }
  }

  async function synthesize(input = {}, signal) {
    const started = await start(input, signal)
    if (started.takeId) {
      return await library.quickTake(started.takeId) ?? started
    }
    const pending = running.get(started.operationId)
    if (pending) return pending
    const current = await status(started.operationId)
    if (current.takeId) {
      return await library.quickTake(current.takeId) ?? current
    }
    throw new Error(current.reason || 'QUICK_PENDING')
  }

  async function dismiss(id) {
    assertTermsAccepted(await library.settings())
    if (typeof id !== 'string' || !id) throw new Error('INVALID_INPUT')
    if (running.has(id) || starting.has(id)) throw new Error('QUICK_PENDING')
    const grant = await library.operationGrant(id)
    if (!grant || grant.purpose !== 'quick') throw new Error('OPERATION_NOT_FOUND')
    if (!['uncertain', 'running'].includes(grant.state)) {
      return { operationId: id, state: grant.state, dismissed: true }
    }
    await library.updateOperationState({
      operationId: id,
      state: 'failed',
      expectedRevision: grant.revision,
      progress: { ...(grant.progress ?? {}), reason: 'DISMISSED' },
    })
    return { operationId: id, state: 'failed', dismissed: true }
  }

  return {
    synthesize,
    start,
    status,
    pending,
    recover,
    dismiss,
    async dispose() {
      disposed = true
      const pending = [...inflight]
      inflight.clear()
      for (const controller of pending) controller.abort(new Error('PLUGIN_STOPPED'))
      await Promise.allSettled([...running.values()])
    },
  }
}
