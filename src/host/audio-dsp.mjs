export const LOUDNESS_TARGETS_DBFS = {
  off: null,
  podcast: -16,
  podcast_16: -16,
  audiobook: -19,
  audiobook_19: -19,
}

/**
 * Allocate 16-bit signed little-endian PCM silence of durationMs.
 */
export function silencePcm(rate = 24000, channels = 1, durationMs = 0) {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return Buffer.alloc(0)
  const cleanRate = Number.isInteger(rate) && rate > 0 ? rate : 24000
  const cleanChannels = Number.isInteger(channels) && channels > 0 ? channels : 1
  const frames = Math.max(0, Math.round(cleanRate * durationMs / 1000))
  return Buffer.alloc(frames * cleanChannels * 2)
}

function frameAbsMax(pcm, frameIndex, channels, sampleBytes) {
  let maxAbs = 0
  const base = frameIndex * channels * 2
  for (let ch = 0; ch < channels; ch++) {
    const pos = base + ch * 2
    if (pos + 1 >= sampleBytes) break
    const abs = Math.abs(pcm.readInt16LE(pos))
    if (abs > maxAbs) maxAbs = abs
  }
  return maxAbs
}

/**
 * Trim leading/trailing near-silence below thresholdDb while preserving padMs
 * of natural attack/release margin. Returns original buffer when no trim applies.
 */
export function trimEdgeSilence(pcm, rate = 24000, channels = 1, { thresholdDb = -46, padMs = 45, minRemainingMs = 80 } = {}) {
  if (!Buffer.isBuffer(pcm) || !pcm.byteLength) {
    return { data: pcm ?? Buffer.alloc(0), trimmedStartMs: 0, trimmedEndMs: 0, trimmed: false }
  }
  const cleanRate = Number.isInteger(rate) && rate > 0 ? rate : 24000
  const cleanChannels = Number.isInteger(channels) && channels > 0 ? channels : 1
  const bytesPerFrame = cleanChannels * 2
  const totalFrames = Math.floor(pcm.byteLength / bytesPerFrame)
  const minFrames = Math.round(cleanRate * minRemainingMs / 1000)
  if (totalFrames <= minFrames) {
    return { data: pcm, trimmedStartMs: 0, trimmedEndMs: 0, trimmed: false }
  }
  const thresholdAmp = Math.max(1, Math.round(32767 * (10 ** (thresholdDb / 20))))
  let firstActive = -1
  for (let f = 0; f < totalFrames; f++) {
    if (frameAbsMax(pcm, f, cleanChannels, pcm.byteLength) >= thresholdAmp) {
      firstActive = f
      break
    }
  }
  if (firstActive < 0) {
    return { data: pcm, trimmedStartMs: 0, trimmedEndMs: 0, trimmed: false }
  }
  let lastActive = firstActive
  for (let f = totalFrames - 1; f > firstActive; f--) {
    if (frameAbsMax(pcm, f, cleanChannels, pcm.byteLength) >= thresholdAmp) {
      lastActive = f
      break
    }
  }
  const padFrames = Math.max(0, Math.round(cleanRate * padMs / 1000))
  const startFrame = Math.max(0, firstActive - padFrames)
  const endFrame = Math.min(totalFrames, lastActive + 1 + padFrames)
  if (startFrame === 0 && endFrame === totalFrames) {
    return { data: pcm, trimmedStartMs: 0, trimmedEndMs: 0, trimmed: false }
  }
  if (endFrame - startFrame < minFrames) {
    return { data: pcm, trimmedStartMs: 0, trimmedEndMs: 0, trimmed: false }
  }
  const trimmedStartMs = Math.round(startFrame * 1000 / cleanRate)
  const trimmedEndMs = Math.round((totalFrames - endFrame) * 1000 / cleanRate)
  const sliced = Buffer.from(pcm.subarray(startFrame * bytesPerFrame, endFrame * bytesPerFrame))
  const keptFrames = endFrame - startFrame
  const fadeFrames = Math.min(Math.max(0, Math.round(cleanRate * 3 / 1000)), Math.floor(keptFrames / 4))
  if (fadeFrames > 1) {
    if (trimmedStartMs > 0) {
      for (let f = 0; f < fadeFrames; f++) {
        const gain = f / fadeFrames
        for (let c = 0; c < cleanChannels; c++) {
          const pos = (f * cleanChannels + c) * 2
          sliced.writeInt16LE(Math.round(sliced.readInt16LE(pos) * gain), pos)
        }
      }
    }
    if (trimmedEndMs > 0) {
      for (let f = 0; f < fadeFrames; f++) {
        const frameIdx = keptFrames - 1 - f
        const gain = f / fadeFrames
        for (let c = 0; c < cleanChannels; c++) {
          const pos = (frameIdx * cleanChannels + c) * 2
          sliced.writeInt16LE(Math.round(sliced.readInt16LE(pos) * gain), pos)
        }
      }
    }
  }
  return {
    data: sliced,
    trimmedStartMs,
    trimmedEndMs,
    trimmed: true,
  }
}

/**
 * Compute RMS loudness in dBFS for signed 16-bit LE PCM samples.
 */
export function measureRmsDb(pcm) {
  if (!Buffer.isBuffer(pcm) || pcm.byteLength < 2) return -Infinity
  const samples = Math.floor(pcm.byteLength / 2)
  let sumSq = 0
  for (let i = 0; i < samples; i++) {
    const s = pcm.readInt16LE(i * 2) / 32768
    sumSq += s * s
  }
  const rms = Math.sqrt(sumSq / samples)
  if (rms <= 1e-9) return -Infinity
  return 20 * Math.log10(rms)
}

const kWeightCache = new Map()

function kWeightCoeffs(rate) {
  if (!Number.isFinite(rate) || rate < 8000 || rate > 192000) return null
  const key = Math.round(rate)
  if (kWeightCache.has(key)) return kWeightCache.get(key)
  // Stage 1: ITU-R BS.1770 high-shelf pre-filter (head acoustics).
  const f0Shelf = 1681.974450955533
  const gShelf = 3.999843853973347
  const qShelf = 0.7071752369554196
  const K1 = Math.tan(Math.PI * f0Shelf / key)
  const Vh = 10 ** (gShelf / 20)
  const Vb = Vh ** 0.4996667741545416
  const a01 = 1 + K1 / qShelf + K1 * K1
  const s1 = [
    (Vh + Vb * K1 / qShelf + K1 * K1) / a01,
    2 * (K1 * K1 - Vh) / a01,
    (Vh - Vb * K1 / qShelf + K1 * K1) / a01,
    2 * (K1 * K1 - 1) / a01,
    (1 - K1 / qShelf + K1 * K1) / a01,
  ]
  // Stage 2: ITU-R BS.1770 RLB high-pass weighting filter.
  const f0Hp = 38.13547087602444
  const qHp = 0.5003270373238773
  const K2 = Math.tan(Math.PI * f0Hp / key)
  const a02 = 1 + K2 / qHp + K2 * K2
  const s2 = [
    1 / a02,
    -2 / a02,
    1 / a02,
    2 * (K2 * K2 - 1) / a02,
    (1 - K2 / qHp + K2 * K2) / a02,
  ]
  const valid = [...s1, ...s2].every(Number.isFinite)
  const pair = valid ? { s1, s2 } : null
  kWeightCache.set(key, pair)
  return pair
}

/**
 * Measure ITU-R BS.1770-inspired K-weighted gated loudness (LUFS) in a single
 * streaming pass with zero large sample-array allocations.
 * Uses 50ms overlapping blocks (25ms step) with -55 LUFS absolute gate and
 * -10 dB relative gate so TTS leading/trailing silence does not skew levels.
 */
export function measurePerceivedLoudness(pcm, rate = 24000, channels = 1) {
  if (!Buffer.isBuffer(pcm) || pcm.byteLength < 2) {
    return { loudnessLufs: -Infinity, activeMs: 0, totalMs: 0, peak: 0 }
  }
  const cleanRate = Number.isInteger(rate) && rate > 0 ? rate : 24000
  const cleanChannels = Number.isInteger(channels) && channels > 0 ? channels : 1
  const bytesPerFrame = cleanChannels * 2
  const totalFrames = Math.floor(pcm.byteLength / bytesPerFrame)
  if (totalFrames <= 0) {
    return { loudnessLufs: -Infinity, activeMs: 0, totalMs: 0, peak: 0 }
  }
  const totalMs = totalFrames * 1000 / cleanRate
  const coeffs = kWeightCoeffs(cleanRate)
  const stepFrames = Math.max(1, Math.round(cleanRate * 0.025))
  const s1 = coeffs?.s1
  const s2 = coeffs?.s2
  // Per-channel biquad delay lines (flat typed arrays, tiny & GC-friendly).
  const st1x1 = new Float64Array(cleanChannels)
  const st1x2 = new Float64Array(cleanChannels)
  const st1y1 = new Float64Array(cleanChannels)
  const st1y2 = new Float64Array(cleanChannels)
  const st2x1 = new Float64Array(cleanChannels)
  const st2x2 = new Float64Array(cleanChannels)
  const st2y1 = new Float64Array(cleanChannels)
  const st2y2 = new Float64Array(cleanChannels)

  const halfMeans = []
  let halfEnergy = 0
  let halfCount = 0
  let totalEnergySum = 0
  let peak = 0

  for (let f = 0; f < totalFrames; f++) {
    let framePower = 0
    const base = f * bytesPerFrame
    for (let c = 0; c < cleanChannels; c++) {
      const pos = base + c * 2
      const x = pcm.readInt16LE(pos) / 32768
      const absX = x < 0 ? -x : x
      if (absX > peak) peak = absX
      let y = x
      if (coeffs) {
        const y1 = s1[0] * x + s1[1] * st1x1[c] + s1[2] * st1x2[c] - s1[3] * st1y1[c] - s1[4] * st1y2[c]
        st1x2[c] = st1x1[c]
        st1x1[c] = x
        st1y2[c] = st1y1[c]
        st1y1[c] = y1

        y = s2[0] * y1 + s2[1] * st2x1[c] + s2[2] * st2x2[c] - s2[3] * st2y1[c] - s2[4] * st2y2[c]
        st2x2[c] = st2x1[c]
        st2x1[c] = y1
        st2y2[c] = st2y1[c]
        st2y1[c] = y
      }
      framePower += y * y
    }
    halfEnergy += framePower
    totalEnergySum += framePower
    halfCount += 1
    if (halfCount === stepFrames) {
      halfMeans.push(halfEnergy / halfCount)
      halfEnergy = 0
      halfCount = 0
    }
  }
  if (halfCount > 0 && halfMeans.length === 0) {
    halfMeans.push(halfEnergy / halfCount)
  }

  // Combine consecutive 25ms half-windows into 50ms overlapping blocks.
  const blocks = []
  if (halfMeans.length >= 2) {
    for (let i = 0; i < halfMeans.length - 1; i++) {
      blocks.push((halfMeans[i] + halfMeans[i + 1]) * 0.5)
    }
  } else {
    blocks.push(totalEnergySum / totalFrames)
  }

  // Stage 1 absolute gate: -55 LUFS.
  const absThresholdEnergy = 10 ** ((-55 + 0.691) / 10)
  const absBlocks = []
  let absSum = 0
  for (let i = 0; i < blocks.length; i++) {
    const e = blocks[i]
    if (e >= absThresholdEnergy) {
      absBlocks.push(e)
      absSum += e
    }
  }
  if (!absBlocks.length) {
    return { loudnessLufs: -Infinity, activeMs: 0, totalMs, peak }
  }
  const gammaAbs = -0.691 + 10 * Math.log10(absSum / absBlocks.length)
  // Stage 2 relative gate: gammaAbs - 10 dB.
  const relThresholdEnergy = 10 ** ((gammaAbs - 10 + 0.691) / 10)
  let relSum = 0
  let relCount = 0
  for (let i = 0; i < absBlocks.length; i++) {
    const e = absBlocks[i]
    if (e >= relThresholdEnergy) {
      relSum += e
      relCount += 1
    }
  }
  const finalEnergy = relCount > 0 ? (relSum / relCount) : (absSum / absBlocks.length)
  const gatedCount = relCount > 0 ? relCount : absBlocks.length
  const loudnessLufs = finalEnergy > 1e-12 ? (-0.691 + 10 * Math.log10(finalEnergy)) : -Infinity
  const activeMs = Math.min(totalMs, gatedCount * 25 + 25)
  return { loudnessLufs, activeMs, totalMs, peak }
}

/**
 * Normalize PCM loudness toward target ('off' | 'podcast' | 'audiobook') using
 * K-weighted gated loudness measurement and a -1 dBFS soft-knee peak limiter.
 */
export function applySoftLoudness(pcm, target = 'off', rate = 24000, channels = 1) {
  const targetDb = LOUDNESS_TARGETS_DBFS[target] ?? null
  if (targetDb === null || !Buffer.isBuffer(pcm) || pcm.byteLength < 2) return pcm
  const cleanRate = Number.isInteger(rate) && rate > 0 ? rate : 24000
  const cleanChannels = Number.isInteger(channels) && channels > 0 ? channels : 1
  const { loudnessLufs, activeMs, totalMs, peak } = measurePerceivedLoudness(pcm, cleanRate, cleanChannels)
  if (!Number.isFinite(loudnessLufs) || loudnessLufs <= -65) return pcm
  // Tiered boost caps: never boost ultra-short breaths/clicks, gently lift short
  // interjections, and give full headroom to normal sentences.
  const maxBoost = (totalMs < 100 || activeMs < 60) ? 0 : (totalMs < 350 ? 6 : 12)
  const gainDb = Math.max(-18, Math.min(maxBoost, targetDb - loudnessLufs))
  const ceiling = 0.891 // ~ -1 dBFS
  if (Math.abs(gainDb) < 0.35 && peak <= ceiling) return pcm
  const gain = 10 ** (gainDb / 20)
  const samples = Math.floor(pcm.byteLength / 2)
  const out = Buffer.allocUnsafe(samples * 2)
  for (let i = 0; i < samples; i++) {
    let normalized = (pcm.readInt16LE(i * 2) / 32768) * gain
    const abs = Math.abs(normalized)
    if (abs > ceiling * 0.9) {
      const sign = normalized < 0 ? -1 : 1
      const knee = ceiling * 0.9
      const excess = (abs - knee) / (ceiling - knee)
      normalized = sign * (knee + (ceiling - knee) * Math.tanh(excess))
    }
    const clamped = Math.max(-32768, Math.min(32767, Math.round(normalized * 32767)))
    out.writeInt16LE(clamped, i * 2)
  }
  return out
}

const PUNCTUATION_RE = /^[\p{P}\p{S}]$/u

/**
 * Generate monotonic `[offsetMs, durationMs, textStart, textEnd]` pseudo-marks
 * proportional to character weights when an engine omits native word timings.
 */
export function estimatePseudoMarks(text, durationMs) {
  const source = String(text ?? '')
  const totalMs = Math.max(0, Math.round(Number(durationMs) || 0))
  if (!source || !totalMs) return []
  const units = []
  let utf16Index = 0
  for (const ch of source) {
    const start = utf16Index
    const end = start + ch.length
    utf16Index = end
    if (/^\s$/u.test(ch)) continue
    const weight = PUNCTUATION_RE.test(ch) ? 0.4 : 1.0
    units.push({ start, end, weight })
  }
  if (!units.length) return []
  const totalWeight = units.reduce((sum, u) => sum + u.weight, 0)
  const marks = []
  let accWeight = 0
  let prevMs = 0
  for (let i = 0; i < units.length; i++) {
    accWeight += units[i].weight
    const nextMs = i === units.length - 1 ? totalMs : Math.round(totalMs * accWeight / totalWeight)
    const startMs = Math.min(prevMs, Math.max(0, totalMs - 1))
    const endMs = Math.max(startMs + 1, Math.min(totalMs, nextMs))
    marks.push([startMs, endMs, units[i].start, units[i].end])
    prevMs = nextMs
  }
  return marks
}

/**
 * Remap character offsets of marks from spokenText indices into displayText
 * indices proportionally so follow-reading highlights stay aligned when lexicon
 * replacements change string length.
 */
export function remapMarksToDisplay(marks, spokenText, displayText) {
  if (!Array.isArray(marks) || !marks.length) return []
  const spoken = String(spokenText ?? '')
  const display = String(displayText ?? '')
  if (spoken === display) return marks
  const sLen = Math.max(1, spoken.length)
  const dLen = display.length
  return marks.map(([startMs, endMs, cs, ce]) => {
    const mappedStart = Math.max(0, Math.min(dLen, Math.round((Number(cs) || 0) * dLen / sLen)))
    const mappedEnd = Math.max(mappedStart, Math.min(dLen, Math.round((Number(ce) || 0) * dLen / sLen)))
    return [startMs, endMs, mappedStart, mappedEnd]
  })
}

/**
 * Resample 16-bit signed LE PCM between sample rates and/or channel counts
 * using linear interpolation. Returns the input buffer untouched when format
 * and frame count already match.
 */
export function resamplePcm16(pcm, srcRate, srcChannels, dstRate, dstChannels, dstFrames = null) {
  const sRate = Number.isInteger(srcRate) && srcRate > 0 ? srcRate : 24000
  const sCh = Number.isInteger(srcChannels) && srcChannels > 0 ? srcChannels : 1
  const dRate = Number.isInteger(dstRate) && dstRate > 0 ? dstRate : sRate
  const dCh = Number.isInteger(dstChannels) && dstChannels > 0 ? dstChannels : sCh
  const srcFrames = Math.floor((pcm?.byteLength ?? 0) / (sCh * 2))
  const outFrames = Number.isInteger(dstFrames) && dstFrames >= 0
    ? dstFrames
    : Math.max(srcFrames > 0 ? 1 : 0, Math.round(srcFrames * dRate / sRate))
  if (!outFrames) return Buffer.alloc(0)
  if (sRate === dRate && sCh === dCh && srcFrames === outFrames) return pcm
  if (!Buffer.isBuffer(pcm) || srcFrames <= 0) return Buffer.alloc(outFrames * dCh * 2)

  const readChannel = (frameIdx, chIdx) => {
    if (sCh === 1) return pcm.readInt16LE(frameIdx * 2)
    if (dCh === 1) {
      let sum = 0
      for (let c = 0; c < sCh; c++) sum += pcm.readInt16LE((frameIdx * sCh + c) * 2)
      return sum / sCh
    }
    const c = chIdx < sCh ? chIdx : sCh - 1
    return pcm.readInt16LE((frameIdx * sCh + c) * 2)
  }

  const out = Buffer.allocUnsafe(outFrames * dCh * 2)
  const ratio = srcFrames === outFrames ? 1 : sRate / dRate
  for (let i = 0; i < outFrames; i++) {
    const pos = srcFrames === outFrames ? i : (i * ratio)
    const idx0 = Math.min(srcFrames - 1, Math.floor(pos))
    const idx1 = Math.min(srcFrames - 1, idx0 + 1)
    const frac = pos - idx0
    for (let c = 0; c < dCh; c++) {
      const s0 = readChannel(idx0, c)
      const s1 = idx1 === idx0 ? s0 : readChannel(idx1, c)
      const val = Math.max(-32768, Math.min(32767, Math.round(s0 + (s1 - s0) * frac)))
      out.writeInt16LE(val, (i * dCh + c) * 2)
    }
  }
  return out
}
