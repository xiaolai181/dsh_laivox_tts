import { readFile } from 'node:fs/promises'

// Preset voice samples shipped with the plugin (assets/voice-previews/).
const assets = new URL('../../../../assets/voice-previews/', import.meta.url)
let manifest

export async function laivoxBundledPreview(voice, signal) {
  manifest ??= readFile(new URL('manifest.json', assets), 'utf8').then(text => JSON.parse(text.replace(/^﻿/u, '')))
    .catch(error => { manifest = undefined; throw error })
  const item = (await manifest).voices.find(item => item.id === voice)
  if (!item) throw new Error('VOICE_PREVIEW_NOT_FOUND')
  return readFile(new URL(item.file, assets), { signal })
}

// The voice catalogue per account, kept for 60s with single-flight dedup and
// epoch guard so stale responses never overwrite newer reference revisions.
export const CATALOG_TTL_MS = 60_000
const catalogs = new Map()
const catalogInflight = new Map()
let catalogEpoch = 0
const revisionListeners = new Set()

export function getCatalogEpoch() {
  return catalogEpoch
}

export function onVoiceRevisionChange(cb) {
  if (typeof cb !== 'function') return () => {}
  revisionListeners.add(cb)
  return () => { revisionListeners.delete(cb) }
}

function shape(list) {
  return (Array.isArray(list) ? list : []).filter(item => item && typeof item.id === 'string').map(item => {
    const mine = item.owner === 'mine'
    return { ...item, owner: mine ? 'mine' : 'system', ...(mine ? { auto: false } : {}), usable: item.usable !== false }
  })
}

function revisionMapOf(voices) {
  const map = {}
  for (const item of voices ?? []) {
    if (item?.id && typeof item.revision === 'string' && item.revision) map[item.id] = item.revision
  }
  return map
}

function diffRevisions(prevVoices, nextVoices) {
  if (!Array.isArray(prevVoices) || !prevVoices.length) return []
  const prev = new Map(prevVoices.map(item => [item.id, item.revision ?? '']))
  const changed = []
  for (const item of nextVoices) {
    const oldRev = prev.get(item.id)
    if (oldRev && item.revision && oldRev !== item.revision) changed.push(item.id)
  }
  return changed
}

export async function laivoxCatalog(gateway, signal, { refresh = false, maxAgeMs = null, now = Date.now } = {}) {
  const includeMine = gateway?.status?.features?.own_voices === true
  const account = gateway?.account ?? ''
  const cacheKey = account + (includeMine ? ':mine' : '')
  const cached = catalogs.get(cacheKey)
  const ttl = Number.isFinite(maxAgeMs) && maxAgeMs >= 0 ? maxAgeMs : CATALOG_TTL_MS
  if (!refresh && cached && now() - cached.at < ttl) return cached.voices

  const epochAtStart = catalogEpoch
  const inflightKey = `${epochAtStart}\u0000${cacheKey}\u0000${refresh ? 1 : 0}`
  const existing = catalogInflight.get(inflightKey)
  if (existing) return existing

  const promise = (async () => {
    const voices = shape(await gateway.client.voices(signal, { includeMine }))
    if (epochAtStart === catalogEpoch) {
      const changedVoiceIds = diffRevisions(cached?.voices, voices)
      if (changedVoiceIds.length) catalogEpoch += 1
      catalogs.set(cacheKey, { at: now(), voices })
      const revisions = revisionMapOf(voices)
      for (const listener of [...revisionListeners]) {
        try {
          await listener({ account, voices, revisions, changedVoiceIds })
        } catch {
          // Listener errors must never block catalog callers.
        }
      }
    }
    return voices
  })()

  catalogInflight.set(inflightKey, promise)
  try {
    return await promise
  } finally {
    if (catalogInflight.get(inflightKey) === promise) catalogInflight.delete(inflightKey)
  }
}

export function forgetCatalogs() {
  catalogs.clear()
  catalogEpoch += 1
  previews.clear()
  previewBytes = 0
}

// Previews from the gateway (presets and the user's own voices), cached by voice
// and revision so a changed reference voice is heard as it now sounds.
const PREVIEW_BYTES = 8 * 1024 ** 2
const previews = new Map()
let previewBytes = 0

function remember(key, wav) {
  if (wav.length > PREVIEW_BYTES) return
  if (previews.has(key)) {
    previewBytes = Math.max(0, previewBytes - previews.get(key).length)
    previews.delete(key)
  }
  while (previewBytes + wav.length > PREVIEW_BYTES && previews.size) {
    const [oldest, value] = previews.entries().next().value
    previews.delete(oldest)
    previewBytes -= value.length
  }
  previews.set(key, wav)
  previewBytes += wav.length
}

// The gateway's sample when it offers previews, otherwise (or when it fails) the
// sample shipped with the plugin.
export async function laivoxPreview(voice, signal, { gatewayFor } = {}) {
  let gateway = null
  try { gateway = gatewayFor ? await gatewayFor(undefined, signal) : null }
  catch (error) { if (error?.message !== 'LAIVOX_KEY_REQUIRED') throw error }
  if (!gateway || gateway.status?.features?.preview !== true) return laivoxBundledPreview(voice, signal)
  const catalog = await laivoxCatalog(gateway, signal).catch(() => [])
  const revision = catalog.find(item => item.id === voice)?.revision ?? ''
  const key = (gateway.account ?? '') + '\u0000' + voice + '\u0000' + revision
  if (previews.has(key)) return previews.get(key)
  try {
    const wav = await gateway.client.preview(voice, signal)
    remember(key, wav)
    return wav
  } catch (error) {
    signal?.throwIfAborted()
    return laivoxBundledPreview(voice, signal).catch(() => { throw error })
  }
}

// Before synthesizing, every LaiVox part still waiting must use a voice that
// exists, can be used, and has not changed since the part was planned (its
// reference audio changed in the extension). The role is named for the pause.
export function assertLaivoxVoices(parts, catalog) {
  const byId = new Map(catalog.map(item => [item.id, item]))
  for (const part of parts) {
    const item = byId.get(part.voiceId)
    if (!item || item.usable === false) throw Object.assign(new Error('LAIVOX_VOICE_UNAVAILABLE'), { roleId: part.roleId })
    if (part.voiceRevision && item.revision && item.revision !== part.voiceRevision) {
      throw Object.assign(new Error('LAIVOX_VOICE_CHANGED'), { roleId: part.roleId })
    }
  }
}
