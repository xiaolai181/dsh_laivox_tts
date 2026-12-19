import { createHash, randomUUID } from 'node:crypto'
import { createDefaultRegistry } from './engines/index.mjs'
import { isCustomEngineId } from '../domain/engine-caps.mjs'
import { parsePauseMarkup, stripPauseMarkup } from '../domain/pause-markup.mjs'
import { resolveInlinePronunciation, stripDisplayMarkup } from '../domain/pronunciation.mjs'
import { estimatePseudoMarks, remapMarksToDisplay, silencePcm, trimEdgeSilence } from './audio-dsp.mjs'

const defaultRegistry = createDefaultRegistry()

function ensureNonEmptyAudio(pcm, rateFallback = 24000, channelsFallback = 1) {
  const rate = pcm?.rate || rateFallback
  const channels = pcm?.channels || channelsFallback
  if (pcm?.data && pcm.data.byteLength > 0) return pcm
  return { ...(pcm ?? {}), rate, channels, data: silencePcm(rate, channels, 100) }
}

function durationMsOf(data, rate, channels) {
  if (!data?.byteLength) return 0
  return Math.round(data.byteLength / ((rate || 24000) * (channels || 1) * 2) * 1000)
}

function derivedPieceRequestId(baseId, pieceIndex) {
  if (!baseId) return randomUUID()
  const hex = createHash('sha256').update(`${baseId}:piece:${pieceIndex}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function finalizePcm(pcm, engine, originalText, spokenText, hasPause, trimSilence) {
  let out = ensureNonEmptyAudio(pcm)
  const displayText = stripDisplayMarkup(originalText)
  if (trimSilence && !out.skipped && out.data?.byteLength) {
    const trimmed = trimEdgeSilence(out.data, out.rate, out.channels)
    if (trimmed.trimmed) {
      out = { ...out, data: trimmed.data, trimmed: true }
      delete out.originalWav
      if (trimmed.trimmedStartMs > 0 && Array.isArray(out.marks)) {
        const totalMs = Math.max(1, durationMsOf(out.data, out.rate, out.channels))
        out.marks = out.marks.map(([startMs, endMs, s, e]) => {
          const nextStart = Math.max(0, Math.min(totalMs - 1, startMs - trimmed.trimmedStartMs))
          const nextEnd = Math.max(nextStart + 1, Math.min(totalMs, endMs - trimmed.trimmedStartMs))
          return [nextStart, nextEnd, s, e]
        })
      }
    }
  }
  const cleanSpoken = stripPauseMarkup(spokenText || originalText || '')
  if (!out.skipped && Array.isArray(out.marks) && out.marks.length && !hasPause && cleanSpoken !== displayText) {
    out = { ...out, marks: remapMarksToDisplay(out.marks, cleanSpoken, displayText) }
  }
  if (!out.skipped && (!Array.isArray(out.marks) || !out.marks.length) && displayText && (isCustomEngineId(engine) || hasPause)) {
    const totalMs = durationMsOf(out.data, out.rate, out.channels)
    out = { ...out, marks: estimatePseudoMarks(displayText, totalMs) }
  }
  return out
}

// Synthesizes one part with the registered provider. The 5-arg prefix stays as
// the queue's injection contract (createJobQueue's `synthesize`).
export async function synthesizePart(engine, part, gateway, save, signal, options = {}) {
  const registry = options?.registry ?? defaultRegistry
  const provider = registry.getProvider(engine, options?.settings)
  if (!provider) throw new Error('INVALID_INPUT')

  const context = {
    gateway,
    save,
    signal,
    settings: options?.settings,
    customRuntime: options?.customRuntime,
    checkpoint: options?.checkpoint ?? part?.checkpoint ?? null,
    pieceIndex: options?.pieceIndex ?? 0,
    freezeGone: options?.freezeGone === true,
  }
  const trimSilence = Boolean(options?.settings?.audioDsp?.trimSilence)
  const rawSpoken = typeof part?.spokenText === 'string' ? part.spokenText : (part?.text ?? '')
  const nodes = parsePauseMarkup(rawSpoken)
  const hasPause = nodes.some(node => node.type === 'pause')

  if (!hasPause) {
    const synthPart = rawSpoken === part.text ? part : { ...part, text: rawSpoken }
    const rawResult = await provider.synthesize(synthPart, context)
    if (synthPart !== part) {
      for (const field of ['requestId', 'taskId', 'capacityRetries', 'resubmits', 'downloaded']) {
        if (synthPart[field] === undefined) delete part[field]
        else part[field] = synthPart[field]
      }
    }
    return finalizePcm(rawResult, engine, part?.text ?? '', rawSpoken, false, trimSilence)
  }

  const origTextNodes = parsePauseMarkup(part?.text ?? '').filter(node => node.type === 'text')
  let baseRate = 0
  let baseChannels = 0
  const chunks = []
  const marks = []
  let offsetMs = 0
  let charCursor = 0
  let pieceIndex = 0
  let allSkipped = true

  for (const node of nodes) {
    signal?.throwIfAborted?.()
    if (node.type === 'pause') {
      if (baseRate > 0) {
        const gap = silencePcm(baseRate, baseChannels, node.ms)
        if (gap.byteLength) chunks.push(gap)
      } else if (node.ms > 0) {
        chunks.push({ pendingPauseMs: node.ms })
      }
      offsetMs += node.ms
      continue
    }
    part.pieceIndex = pieceIndex
    const origNodeText = origTextNodes[pieceIndex]?.text ?? node.text
    const displayPiece = resolveInlinePronunciation(origNodeText).displayText
    if (!node.text.trim()) {
      charCursor += displayPiece.length
      pieceIndex += 1
      continue
    }
    const pieceStates = part.pieceStates ?? (part.pieceStates = {})
    const pState = pieceStates[pieceIndex] ?? (pieceStates[pieceIndex] = {
      requestId: derivedPieceRequestId(part.requestId, pieceIndex),
    })
    const piecePart = {
      ...part,
      text: node.text,
      pieceIndex,
      requestId: pState.requestId,
      taskId: pState.taskId,
      resubmits: pState.resubmits,
      capacityRetries: pState.capacityRetries,
    }
    const syncPieceState = () => {
      for (const field of ['requestId', 'taskId', 'resubmits', 'capacityRetries']) {
        if (piecePart[field] === undefined) delete pState[field]
        else pState[field] = piecePart[field]
      }
    }
    const pieceContext = {
      ...context,
      save: async () => {
        syncPieceState()
        return context.save?.()
      },
    }
    const synthesized = await provider.synthesize(piecePart, pieceContext)
    syncPieceState()
    const piece = ensureNonEmptyAudio(synthesized, baseRate || 24000, baseChannels || 1)
    if (!baseRate) {
      baseRate = piece.rate || 24000
      baseChannels = piece.channels || 1
    }
    if (!piece.skipped) allSkipped = false
    const pieceMs = durationMsOf(piece.data, piece.rate || baseRate, piece.channels || baseChannels)
    chunks.push(piece.data)
    if (!piece.skipped) {
      const localMarks = Array.isArray(piece.marks) && piece.marks.length
        ? remapMarksToDisplay(piece.marks, node.text, displayPiece)
        : estimatePseudoMarks(displayPiece, pieceMs)
      for (const [startMs, endMs, s, e] of localMarks) {
        marks.push([startMs + offsetMs, endMs + offsetMs, s + charCursor, e + charCursor])
      }
    }
    offsetMs += pieceMs
    charCursor += displayPiece.length
    pieceIndex += 1
  }

  const finalRate = baseRate || 24000
  const finalChannels = baseChannels || 1
  const resolvedChunks = chunks.map(item => (item && typeof item === 'object' && 'pendingPauseMs' in item)
    ? silencePcm(finalRate, finalChannels, item.pendingPauseMs)
    : item).filter(buf => buf?.byteLength > 0)

  const combined = {
    rate: finalRate,
    channels: finalChannels,
    data: resolvedChunks.length ? Buffer.concat(resolvedChunks) : silencePcm(finalRate, finalChannels, 100),
    ...(marks.length ? { marks } : {}),
    ...(allSkipped && resolvedChunks.length ? { skipped: true } : {}),
  }
  return finalizePcm(combined, engine, part?.text ?? '', rawSpoken, true, trimSilence)
}
