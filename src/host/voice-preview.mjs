import { randomUUID } from 'node:crypto'
import { edgeVoices, synthesizeEdge } from './edge.mjs'
import { decodeEdgeWav, encodeWav, readWav } from './wav.mjs'
import { applySoftLoudness } from './audio-dsp.mjs'
import { DEFAULT_LOUDNESS_TARGET } from '../domain/production.mjs'
import { isCustomEngineId } from '../domain/engine-caps.mjs'
import { resolveSafeProbeText } from '../domain/custom-providers.mjs'
import {
  assertSafePreviewUrl,
  decodeAndNormalizeTo24kPcm,
  sniffAudioContainer,
} from './engines/custom/index.mjs'
import { createDefaultRegistry, laivoxPreview } from './engines/index.mjs'
import { boundFetch } from './engines/custom/endpoint-policy.mjs'
import { buildCostPlan, claimCostIntent, confirmationRequiredError, costFingerprint, engineCostIdentity, verifyCostConfirmation } from './cost-plan.mjs'

const byteLimit = 16 * 1024 ** 2
const SAMPLE_MAX_BYTES = 5 * 1024 * 1024
const SAMPLE_TIMEOUT_MS = 15_000

// gatewayFor (optional) lets LaiVox previews come from the gateway when a key is saved;
// without it, or without a key, the samples shipped with the plugin are used.
export function createVoicePreviewService({
  synthesize = synthesizeEdge,
  decode = decodeEdgeWav,
  gatewayFor,
  registry = createDefaultRegistry(),
  library = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  let edgeActive
  let customActive
  let sampleActive = 0
  let disposed = false
  let bytes = 0
  const cache = new Map()

  async function resolvePreviewLoudnessTarget(settingsOverride) {
    let raw = settingsOverride?.audioDsp?.loudnessTarget
    if (raw === undefined && settingsOverride === undefined) {
      try {
        raw = (await library?.settings?.())?.values?.audioDsp?.loudnessTarget
      } catch {
        raw = undefined
      }
    }
    if (raw === 'off' || raw === 'podcast' || raw === 'audiobook') return raw
    return DEFAULT_LOUDNESS_TARGET
  }

  function applyPreviewLoudness(wav, target) {
    if (!target || target === 'off' || !Buffer.isBuffer(wav)) return wav
    let parsed
    try {
      parsed = readWav(wav)
    } catch {
      return wav
    }
    const normalized = applySoftLoudness(parsed.data, target, parsed.rate, parsed.channels)
    return normalized === parsed.data ? wav : encodeWav(normalized, parsed.rate, parsed.channels)
  }

  function remember(id, wav) {
    if (disposed || wav.length > byteLimit) return
    while (bytes + wav.length > byteLimit) {
      const key = cache.keys().next().value
      bytes -= cache.get(key).length
      cache.delete(key)
    }
    cache.set(id, wav)
    bytes += wav.length
  }

  function subscribe(flight, signal) {
    return new Promise((resolve, reject) => {
      flight.waiters++
      function release() {
        signal.removeEventListener('abort', abort)
        flight.waiters--
        if (!flight.waiters && !flight.settled) flight.controller.abort()
      }
      function abort() { release(); reject(signal.reason) }
      signal.addEventListener('abort', abort, { once: true })
      flight.promise.then(wav => {
        if (!signal.aborted) { release(); resolve(wav) }
      }, error => {
        if (!signal.aborted) { release(); reject(error) }
      })
    })
  }

  async function readBoundedSample(response, signal) {
    const contentLength = Number(response.headers?.get?.('content-length'))
    if (Number.isFinite(contentLength) && contentLength > SAMPLE_MAX_BYTES) {
      throw new Error('CUSTOM_ENGINE_RESPONSE_TOO_LARGE')
    }
    if (!response.body || typeof response.body.getReader !== 'function') {
      const buf = Buffer.from(await response.arrayBuffer())
      if (buf.byteLength > SAMPLE_MAX_BYTES) throw new Error('CUSTOM_ENGINE_RESPONSE_TOO_LARGE')
      return buf
    }
    const reader = response.body.getReader()
    const chunks = []
    let total = 0
    try {
      while (true) {
        signal?.throwIfAborted?.()
        const { value, done } = await reader.read()
        if (done) break
        const chunk = Buffer.from(value)
        total += chunk.byteLength
        if (total > SAMPLE_MAX_BYTES) {
          await reader.cancel().catch(() => {})
          throw new Error('CUSTOM_ENGINE_RESPONSE_TOO_LARGE')
        }
        chunks.push(chunk)
      }
    } finally {
      reader.releaseLock?.()
    }
    return Buffer.concat(chunks, total)
  }

  async function fetchOfficialSampleWav(engine, voice, safeUrl, signal, identity) {
    const cacheKey = `sample\0${engine}\0${voice}\0${safeUrl}\0${identity ?? ''}`
    if (cache.has(cacheKey)) {
      const wav = cache.get(cacheKey)
      cache.delete(cacheKey)
      cache.set(cacheKey, wav)
      return wav
    }
    const reqSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(SAMPLE_TIMEOUT_MS)])
      : AbortSignal.timeout(SAMPLE_TIMEOUT_MS)
    if (sampleActive >= 2) throw new Error('VOICE_PREVIEW_BUSY')
    sampleActive += 1
    let response
    try {
      const sampleInit = {
        method: 'GET',
        redirect: 'error',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: reqSignal,
      }
      response = (!fetchImpl || fetchImpl === globalThis.fetch)
        ? await boundFetch(safeUrl, sampleInit, { isLocal: false, allowPrivate: false })
        : await fetchImpl(safeUrl, sampleInit)
      if (!response?.ok) throw new Error('VOICE_SAMPLE_UNAVAILABLE')
      const mime = String(response.headers?.get?.('content-type') ?? '').split(';')[0].trim().toLowerCase()
      if (mime && mime !== 'application/octet-stream' && !mime.startsWith('audio/')) {
        throw new Error('VOICE_SAMPLE_UNAVAILABLE')
      }
      if (!mime) throw new Error('VOICE_SAMPLE_UNAVAILABLE')
      const rawBuf = await readBoundedSample(response, reqSignal)
      const sniffed = sniffAudioContainer(rawBuf)
      if (!sniffed) throw new Error('AUDIO_FORMAT_UNSUPPORTED')
      const pcm = await decodeAndNormalizeTo24kPcm(rawBuf, sniffed)
      const wav = encodeWav(pcm.data, pcm.rate, pcm.channels)
      readWav(wav)
      remember(cacheKey, wav)
      return wav
    } finally {
      // A slot covers body read and decode, not just response headers.
      await response?.body?.cancel?.().catch(() => {})
      sampleActive = Math.max(0, sampleActive - 1)
    }
  }

  async function loadBuiltin(engine, voice, signal) {
    if (engine === 'laivox') return laivoxPreview(voice, signal, { gatewayFor })
    if (engine !== 'edge' || !edgeVoices.some(item => item.id === voice)) throw new Error('VOICE_PREVIEW_NOT_FOUND')
    if (cache.has(voice)) {
      const wav = cache.get(voice)
      cache.delete(voice)
      cache.set(voice, wav)
      return wav
    }
    if (edgeActive && (edgeActive.key !== voice || edgeActive.controller.signal.aborted)) throw new Error('VOICE_PREVIEW_BUSY')
    if (!edgeActive) {
      const controller = new AbortController()
      const flight = { key: voice, controller, waiters: 0, settled: false }
      edgeActive = flight
      const deadline = AbortSignal.any([controller.signal, AbortSignal.timeout(24_000)])
      const text = voice.startsWith('en-') ? 'The rain is still falling softly outside the window.'
        : voice.startsWith('zh-TW-') ? '夜深了，窗外的雨還在輕輕地下。' : '夜深了，窗外的雨还在轻轻地下。'
      flight.promise = (async () => {
        const wav = await decode(await synthesize({ text, voiceId: voice }, deadline))
        deadline.throwIfAborted()
        readWav(wav)
        remember(voice, wav)
        return wav
      })().finally(() => {
        flight.settled = true
        if (edgeActive === flight) edgeActive = undefined
      })
    }
    return subscribe(edgeActive, signal)
  }

  return {
    async loadWithMeta(engine, voice, signal = new AbortController().signal, { previewUrl = null } = {}) {
      signal.throwIfAborted()
      if (disposed) throw new Error('PLUGIN_STOPPED')
      if (engine === 'laivox') {
        const raw = await loadBuiltin(engine, voice, signal)
        const target = await resolvePreviewLoudnessTarget()
        return { buffer: applyPreviewLoudness(raw, target), source: 'sample' }
      }
      if (engine === 'edge') {
        const raw = await loadBuiltin(engine, voice, signal)
        const target = await resolvePreviewLoudnessTarget()
        return { buffer: applyPreviewLoudness(raw, target), source: 'synthesized' }
      }
      if (!isCustomEngineId(engine)) throw new Error('VOICE_PREVIEW_NOT_FOUND')

      const cleanVoice = typeof voice === 'string' ? voice.trim() : ''
      if (!cleanVoice) throw new Error('VOICE_UNAVAILABLE')
      const settings = (await library?.settings?.())?.values ?? null

      let catalogSampleUrl = null
      try {
        const catalog = await registry.resolveCatalogDetailed?.(engine, { settings, signal })
        const matched = catalog?.voices?.find?.(v => v?.id === cleanVoice)
        if (matched?.previewUrl) catalogSampleUrl = matched.previewUrl
      } catch (err) {
        if (signal.aborted || err?.name === 'AbortError') throw err
      }

      const safeUrl = assertSafePreviewUrl(catalogSampleUrl || '')
      if (safeUrl) {
        try {
          const raw = await fetchOfficialSampleWav(engine, cleanVoice, safeUrl, signal, engineCostIdentity(engine, settings).identity)
          const target = await resolvePreviewLoudnessTarget(settings)
          return { buffer: applyPreviewLoudness(raw, target), source: 'sample' }
        } catch (err) {
          if (signal.aborted || err?.name === 'AbortError') throw err
          // Fall through to confirmation or synthesis fallback when sample fetch fails.
        }
      }

      throw new Error('VOICE_SAMPLE_UNAVAILABLE')
    },
    async load(engine, voice, signal = new AbortController().signal, opts = {}) {
      signal.throwIfAborted()
      if (disposed) throw new Error('PLUGIN_STOPPED')
      if (isCustomEngineId(engine)) {
        const result = await this.loadWithMeta(engine, voice, signal, opts)
        return result.buffer
      }
      const raw = await loadBuiltin(engine, voice, signal)
      const target = await resolvePreviewLoudnessTarget()
      return applyPreviewLoudness(raw, target)
    },
    async previewCustom({ engine = 'edge', voice, text, costConfirmation = null, operationId = null } = {}, signal = new AbortController().signal) {
      signal.throwIfAborted()
      if (disposed) throw new Error('PLUGIN_STOPPED')
      const settings = (await library?.settings?.())?.values ?? null
      const manifest = registry.getManifest(engine, settings)
      if (!manifest?.capabilities?.supportsCustomPreview) throw new Error('CUSTOM_PREVIEW_UNSUPPORTED')
      if (engine !== 'edge' && !isCustomEngineId(engine)) throw new Error('CUSTOM_PREVIEW_UNSUPPORTED')
      const cleanVoice = typeof voice === 'string' ? voice.trim() : ''
      if (engine === 'edge' && !edgeVoices.some(item => item.id === cleanVoice)) throw new Error('EDGE_INVALID_VOICE')
      if (!cleanVoice) throw new Error('VOICE_UNAVAILABLE')
      const clean = typeof text === 'string' ? text.trim() : ''
      const len = [...clean].length
      if (!clean || len > 80) throw new Error('INVALID_INPUT')
      const identity = engineCostIdentity(engine, settings)
      const target = await resolvePreviewLoudnessTarget(settings)
      const cacheKey = `${engine}\0${cleanVoice}\0${clean}\0${identity.identity ?? ''}`
      if (cache.has(cacheKey)) {
        const wav = cache.get(cacheKey)
        cache.delete(cacheKey)
        cache.set(cacheKey, wav)
        return applyPreviewLoudness(wav, target)
      }
      let approvedPlan = null
      if (isCustomEngineId(engine)) {
        const previewPlan = buildCostPlan({
          operationId: operationId || costConfirmation?.snapshot?.operationId || randomUUID(),
          libraryId: await library?.libraryId?.() ?? 'local',
          purpose: 'preview',
          scope: { engine, voice: cleanVoice, textFingerprint: costFingerprint(clean) },
          engines: [identity],
          chars: len,
        })
        if (!costConfirmation) throw confirmationRequiredError(previewPlan)
        approvedPlan = verifyCostConfirmation(costConfirmation, { costPlan: previewPlan, purpose: 'preview' })
      }
      const slot = engine === 'edge' ? 'edge' : 'custom'
      const current = slot === 'edge' ? edgeActive : customActive
      if (current && (current.key !== cacheKey || current.controller.signal.aborted)) throw new Error('VOICE_PREVIEW_BUSY')
      if (!current) {
        const controller = new AbortController()
        const flight = { key: cacheKey, controller, waiters: 0, settled: false }
        if (slot === 'edge') edgeActive = flight
        else customActive = flight
        const deadline = AbortSignal.any([controller.signal, AbortSignal.timeout(24_000)])
        flight.promise = (async () => {
          let wav
          if (isCustomEngineId(engine)) {
            await claimCostIntent(library, approvedPlan, 'preview')
            deadline.throwIfAborted()
            const provider = registry.getProvider(engine, settings)
            if (!provider) throw new Error('INVALID_INPUT')
            const pcm = await provider.synthesize({ id: 0, text: clean, voiceId: cleanVoice, emotion: 'neutral', intensity: 0 }, { signal: deadline, settings })
            wav = encodeWav(pcm.data, pcm.rate, pcm.channels)
          } else {
            wav = await decode(await synthesize({ text: clean, voiceId: cleanVoice }, deadline))
          }
          deadline.throwIfAborted()
          readWav(wav)
          remember(cacheKey, wav)
          return wav
        })().finally(() => {
          flight.settled = true
          if (edgeActive === flight) edgeActive = undefined
          if (customActive === flight) customActive = undefined
        })
      }
      const raw = await subscribe(slot === 'edge' ? edgeActive : customActive, signal)
      return applyPreviewLoudness(raw, target)
    },
    async dispose() {
      disposed = true
      edgeActive?.controller.abort()
      customActive?.controller.abort()
      await edgeActive?.promise.catch(() => {})
      await customActive?.promise.catch(() => {})
      cache.clear()
      bytes = 0
    },
  }
}
