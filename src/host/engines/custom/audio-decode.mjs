import { MPEGDecoder } from 'mpg123-decoder'

export const TARGET_RATE = 24000
export const TARGET_CHANNELS = 1

function floatToInt16Sample(value) {
  const clamped = Math.max(-1, Math.min(1, value))
  return clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767)
}

function resampleFloatToMono24k(samples, srcRate) {
  if (!samples.length || !srcRate) return Buffer.alloc(0)
  if (srcRate === TARGET_RATE) {
    const out = Buffer.allocUnsafe(samples.length * 2)
    for (let i = 0; i < samples.length; i++) out.writeInt16LE(floatToInt16Sample(samples[i]), i * 2)
    return out
  }

  // Weighted triangular anti-aliasing low-pass pass before linear decimation when downsampling (covers 44.1kHz too).
  let source = samples
  if (srcRate > TARGET_RATE) {
    const half = Math.max(1, Math.floor(srcRate / TARGET_RATE))
    const filtered = new Float32Array(samples.length)
    for (let i = 0; i < samples.length; i++) {
      const start = Math.max(0, i - half)
      const end = Math.min(samples.length - 1, i + half)
      let sum = 0
      let weightSum = 0
      for (let j = start; j <= end; j++) {
        const w = (half + 1) - Math.abs(j - i)
        sum += samples[j] * w
        weightSum += w
      }
      filtered[i] = sum / weightSum
    }
    source = filtered
  }

  const targetCount = Math.max(1, Math.round(source.length * TARGET_RATE / srcRate))
  const out = Buffer.allocUnsafe(targetCount * 2)
  const ratio = (source.length - 1) / Math.max(1, targetCount - 1)
  for (let i = 0; i < targetCount; i++) {
    const pos = i * ratio
    const left = Math.floor(pos)
    const right = Math.min(source.length - 1, left + 1)
    const frac = pos - left
    const sample = source[left] + (source[right] - source[left]) * frac
    out.writeInt16LE(floatToInt16Sample(sample), i * 2)
  }
  return out
}

function parseWavFlexible(buffer) {
  if (buffer.byteLength < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('WAV_INVALID')
  }
  let fmt = null
  let dataStart = -1
  let dataLength = 0

  let offset = 12
  while (offset + 8 <= buffer.byteLength) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const bodyStart = offset + 8
    const available = Math.max(0, buffer.byteLength - bodyStart)
    if (id === 'fmt ') {
      if (size < 16 || available < 16) throw new Error('WAV_INVALID')
      let formatCode = buffer.readUInt16LE(bodyStart)
      const channels = buffer.readUInt16LE(bodyStart + 2)
      const sampleRate = buffer.readUInt32LE(bodyStart + 4)
      const bitsPerSample = buffer.readUInt16LE(bodyStart + 14)
      // WAVE_FORMAT_EXTENSIBLE (0xfffe): read 2-byte subformat code at +24 when cbSize >= 22.
      if (formatCode === 0xfffe && size >= 40 && available >= 40) {
        formatCode = buffer.readUInt16LE(bodyStart + 24)
      }
      fmt = { formatCode, channels, sampleRate, bitsPerSample }
    } else if (id === 'data') {
      dataStart = bodyStart
      // Streaming WAV chunks often leave data chunk length as 0 or 0xFFFFFFFF.
      dataLength = (size === 0 || size === 0xffffffff) ? available : Math.min(size, available)
      break
    }
    const step = size + (size % 2)
    if (size === 0xffffffff || bodyStart + step > buffer.byteLength) break
    offset = bodyStart + step
  }

  if (!fmt || dataStart < 0 || fmt.channels < 1 || fmt.channels > 2 || fmt.sampleRate < 8000 || fmt.sampleRate > 96000) {
    throw new Error('WAV_INVALID')
  }

  const bytesPerSample = fmt.bitsPerSample / 8
  const frameBytes = bytesPerSample * fmt.channels
  if (!Number.isInteger(bytesPerSample) || frameBytes <= 0) throw new Error('WAV_INVALID')
  const frames = Math.floor(dataLength / frameBytes)
  const mono = new Float32Array(frames)

  if (fmt.formatCode === 3 && fmt.bitsPerSample === 32) {
    for (let f = 0; f < frames; f++) {
      let acc = 0
      const base = dataStart + f * frameBytes
      for (let c = 0; c < fmt.channels; c++) acc += buffer.readFloatLE(base + c * 4)
      mono[f] = acc / fmt.channels
    }
  } else if (fmt.formatCode === 1 && fmt.bitsPerSample === 16) {
    for (let f = 0; f < frames; f++) {
      let acc = 0
      const base = dataStart + f * frameBytes
      for (let c = 0; c < fmt.channels; c++) acc += buffer.readInt16LE(base + c * 2) / 32768
      mono[f] = acc / fmt.channels
    }
  } else {
    throw new Error('AUDIO_FORMAT_UNSUPPORTED')
  }

  return { mono, sampleRate: fmt.sampleRate }
}

function isLikelyMp3(buffer, contentType = '') {
  if (/mpeg|mp3/iu.test(contentType)) return true
  if (buffer.byteLength >= 3 && buffer.toString('ascii', 0, 3) === 'ID3') return true
  if (buffer.byteLength >= 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return true
  return false
}

function isLikelyWav(buffer, contentType = '') {
  if (/wav|wave/iu.test(contentType)) return buffer.byteLength >= 12
  return buffer.byteLength >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WAVE'
}

function hexNibble(code) {
  if (code >= 48 && code <= 57) return code - 48
  if (code >= 65 && code <= 70) return code - 55
  if (code >= 97 && code <= 102) return code - 87
  return -1
}

export function hexToBuffer(hex) {
  const clean = String(hex ?? '').trim()
  if (!clean || clean.length % 2 !== 0) throw new Error('AUDIO_DECODE_FAILED')
  const out = Buffer.allocUnsafe(clean.length >>> 1)
  for (let i = 0; i < out.length; i += 1) {
    const hi = hexNibble(clean.charCodeAt(i * 2))
    const lo = hexNibble(clean.charCodeAt(i * 2 + 1))
    if (hi < 0 || lo < 0) throw new Error('AUDIO_DECODE_FAILED')
    out[i] = (hi << 4) | lo
  }
  return out
}

export function base64ToBuffer(raw) {
  const stripped = String(raw ?? '').trim().replace(/^data:[^;,]+;base64,/iu, '').replace(/\s+/gu, '')
  if (!stripped || stripped.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(stripped)) {
    throw new Error('AUDIO_DECODE_FAILED')
  }
  const buf = Buffer.from(stripped, 'base64')
  if (!buf.byteLength) throw new Error('AUDIO_DECODE_FAILED')
  return buf
}

function isMpegSyncHeader(b0, b1, b2) {
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return false
  const ver = (b1 >> 3) & 0x03
  const layer = (b1 >> 1) & 0x03
  const brIdx = (b2 >> 4) & 0x0f
  const srIdx = (b2 >> 2) & 0x03
  return ver !== 1 && layer !== 0 && brIdx !== 0 && brIdx !== 15 && srIdx !== 3
}

export function sniffAudioContainer(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? [])
  if (bytes.byteLength < 16) return null
  if (
    bytes.byteLength >= 44
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45
  ) {
    return 'audio/wav'
  }
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    return 'audio/mpeg'
  }
  const scanLimit = Math.min(bytes.byteLength - 3, 64)
  for (let i = 0; i <= scanLimit; i += 1) {
    if (isMpegSyncHeader(bytes[i], bytes[i + 1], bytes[i + 2])) return 'audio/mpeg'
  }
  return null
}

export async function decodeAndNormalizeTo24kPcm(buffer, contentType = '', { decoderBox = null, pcmRate = TARGET_RATE, pcmChannels = 1 } = {}) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  if (!bytes.byteLength) return { rate: TARGET_RATE, channels: TARGET_CHANNELS, data: Buffer.alloc(0), empty: true }

  if (/pcm/iu.test(contentType) && !isLikelyWav(bytes, contentType) && !isLikelyMp3(bytes, contentType)) {
    const frames = Math.floor(bytes.byteLength / (2 * pcmChannels))
    const mono = new Float32Array(frames)
    for (let f = 0; f < frames; f++) {
      let acc = 0
      for (let c = 0; c < pcmChannels; c++) acc += bytes.readInt16LE((f * pcmChannels + c) * 2) / 32768
      mono[f] = acc / pcmChannels
    }
    return { rate: TARGET_RATE, channels: TARGET_CHANNELS, data: resampleFloatToMono24k(mono, pcmRate) }
  }

  const sniffed = sniffAudioContainer(bytes)
  if (!sniffed && !/pcm/iu.test(contentType)) {
    throw new Error('AUDIO_FORMAT_UNSUPPORTED')
  }

  if (sniffed === 'audio/wav' || (!sniffed && isLikelyWav(bytes, contentType))) {
    const { mono, sampleRate } = parseWavFlexible(bytes)
    return { rate: TARGET_RATE, channels: TARGET_CHANNELS, data: resampleFloatToMono24k(mono, sampleRate) }
  }

  if (sniffed === 'audio/mpeg' || (!sniffed && isLikelyMp3(bytes, contentType))) {
    let ownDecoder = null
    let decoder = decoderBox?.current ?? null
    const reused = Boolean(decoder)
    if (!decoder) {
      const fresh = new MPEGDecoder()
      await fresh.ready
      decoder = fresh
      if (decoderBox) decoderBox.current = fresh
      else ownDecoder = fresh
    }
    try {
      if (reused) await decoder.reset?.()
      const decoded = decoder.decode(bytes)
      if ((decoded?.errors?.length && !decoded?.samplesDecoded) || !decoded?.channelData?.length || !decoded.sampleRate) {
        throw new Error('AUDIO_DECODE_FAILED')
      }
      const chCount = decoded.channelData.length
      const length = decoded.channelData[0].length
      let mono
      if (chCount === 1) {
        mono = decoded.channelData[0]
      } else {
        mono = new Float32Array(length)
        for (let i = 0; i < length; i++) {
          let acc = 0
          for (let c = 0; c < chCount; c++) acc += decoded.channelData[c][i] ?? 0
          mono[i] = acc / chCount
        }
      }
      const maxTrim = Math.min(Math.round(decoded.sampleRate * 0.06), Math.floor(mono.length / 4))
      let trimStart = 0
      while (trimStart < maxTrim && Math.abs(mono[trimStart]) < 0.0015) trimStart += 1
      let trimEnd = mono.length
      while (trimEnd > trimStart + maxTrim && (mono.length - trimEnd) < maxTrim && Math.abs(mono[trimEnd - 1]) < 0.0015) trimEnd -= 1
      const trimmedMono = trimStart > 0 || trimEnd < mono.length ? mono.subarray(trimStart, trimEnd) : mono
      return { rate: TARGET_RATE, channels: TARGET_CHANNELS, data: resampleFloatToMono24k(trimmedMono, decoded.sampleRate) }
    } finally {
      ownDecoder?.free?.()
    }
  }

  throw new Error('AUDIO_FORMAT_UNSUPPORTED')
}

export function concatPcm24k(chunks) {
  const buffers = []
  let total = 0
  for (const item of chunks ?? []) {
    const buf = Buffer.isBuffer(item) ? item : item?.data
    if (!buf?.byteLength) continue
    buffers.push(buf)
    total += buf.byteLength
  }
  return { rate: TARGET_RATE, channels: TARGET_CHANNELS, data: Buffer.concat(buffers, total) }
}

const STRONG_BREAK_RE = /[。！？!?\n；;]/u
const WEAK_BREAK_RE = /[，,、：:\s]/u

export function splitTextByChars(text, maxChars) {
  const input = String(text ?? '')
  const limit = Number.isSafeInteger(maxChars) && maxChars > 0 ? Math.max(16, maxChars) : 1200
  const codepoints = Array.from(input)
  if (codepoints.length <= limit) return [input]

  const out = []
  let start = 0
  while (start < codepoints.length) {
    const remaining = codepoints.length - start
    if (remaining <= limit) {
      const tail = codepoints.slice(start).join('')
      if (tail.trim()) out.push(tail)
      break
    }
    const minSearch = start + Math.max(1, Math.floor(limit * 0.5))
    const maxEnd = start + limit
    let splitAt = -1
    for (let i = maxEnd - 1; i >= minSearch; i -= 1) {
      if (STRONG_BREAK_RE.test(codepoints[i])) {
        splitAt = i + 1
        break
      }
    }
    if (splitAt < 0) {
      for (let i = maxEnd - 1; i >= minSearch; i -= 1) {
        if (WEAK_BREAK_RE.test(codepoints[i])) {
          splitAt = i + 1
          break
        }
      }
    }
    if (splitAt <= start) splitAt = maxEnd
    const piece = codepoints.slice(start, splitAt).join('')
    if (piece.trim()) out.push(piece)
    start = splitAt
  }
  return out.length ? out : [input]
}
