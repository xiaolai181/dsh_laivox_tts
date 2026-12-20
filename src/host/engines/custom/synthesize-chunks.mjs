import { concatPcm24k, decodeAndNormalizeTo24kPcm, splitTextByChars } from './audio-decode.mjs'

/**
 * Synthesize potentially long text across bounded chunks, decode each audio
 * response to normalized 24kHz mono PCM with a shared lazy MPEGDecoder lifecycle,
 * and concatenate the raw PCM buffers.
 */
export async function synthesizeInChunks({ text, maxChars, synthChunk, signal, checkpoint = null }) {
  const chunks = splitTextByChars(text, maxChars)
  const decoderBox = chunks.length > 1 ? { current: null } : null
  try {
    const pcmBuffers = []
    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
      const chunk = chunks[chunkIndex]
      signal?.throwIfAborted?.()
      if (!chunk.trim()) continue
      const cached = checkpoint?.load ? await checkpoint.load(chunkIndex) : null
      if (cached?.byteLength) {
        pcmBuffers.push(cached)
        continue
      }
      const { buffer, contentType, pcmRate, pcmChannels } = await (async () => {
        try {
          return await synthChunk(chunk, { omitInstruction: false, chunkIndex })
        } catch (err) {
          if (err?.allowOmitInstruction === true && err?.uncertain !== true) {
            return await synthChunk(chunk, { omitInstruction: true, chunkIndex })
          }
          throw err
        }
      })()
      const pcm = await decodeAndNormalizeTo24kPcm(buffer, contentType, {
        decoderBox,
        pcmRate,
        pcmChannels,
      })
      if (pcm.data.byteLength) {
        if (checkpoint?.save) await checkpoint.save(chunkIndex, pcm.data)
        pcmBuffers.push(pcm.data)
      }
    }
    if (checkpoint?.commit) await checkpoint.commit()
    return concatPcm24k(pcmBuffers)
  } catch (error) {
    const siblingAborted = error?.siblingAbort === true
      || error?.message === 'SIBLING_FAILED'
      || (signal?.aborted && signal.reason?.siblingAbort === true)
    if (checkpoint?.markUncertain && error?.uncertain === true && !siblingAborted) {
      await checkpoint.markUncertain(error)
    }
    throw error
  } finally {
    decoderBox?.current?.free?.()
  }
}

export function resolveSubUrl(baseUrl, defaultPath) {
  const raw = String(baseUrl ?? '').trim().replace(/\/+$/u, '')
  if (!raw) throw new Error('INVALID_INPUT')
  const parsed = new URL(raw)
  if (!parsed.pathname || parsed.pathname === '/') {
    parsed.pathname = defaultPath
    return parsed.toString()
  }
  return parsed.toString()
}

export function joinEndpoint(baseUrl, path) {
  const parsed = new URL(String(baseUrl ?? '').trim())
  const basePath = parsed.pathname.replace(/\/+$/u, '')
  // Strip known speech endpoints before appending a catalog route.
  const rootPath = basePath
    .replace(/\/v1\/audio\/speech$/u, '')
    .replace(/\/v1\/t2a_v2$/u, '')
    .replace(/\/v1\/text-to-speech.*$/u, '')
    .replace(/\/v1\/tts$/u, '')
    .replace(/\/v1\/chat\/completions$/u, '')
    .replace(/\/chat\/completions$/u, '')
    .replace(/\/api\/v1\/services\/.*$/u, '')
  parsed.pathname = rootPath + path
  parsed.search = ''
  return parsed.toString()
}

export function manualVoicesFromProfile(profile) {
  const raw = profile?.extra?.voices
  if (!Array.isArray(raw)) return []
  return raw.map(item => {
    if (typeof item === 'string' && item.trim()) {
      const id = item.trim()
      return { id, name: id }
    }
    if (item && typeof item.id === 'string' && item.id.trim()) {
      return {
        id: item.id.trim(),
        name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : item.id.trim(),
        ...(item.gender ? { gender: item.gender } : {}),
        ...(item.age_group ? { age_group: item.age_group } : {}),
      }
    }
    return null
  }).filter(Boolean)
}
