// Credential storage adapter for custom BYOK and optional local-http profiles.
// Uses the host ctx.credentials API without ever persisting raw keys to SQLite.

import { randomUUID } from 'node:crypto'

export const CUSTOM_KEY_PREFIX = 'LAIVOX_CUSTOM_KEY_'
export const CUSTOM_SLOT_PREFIX = 'LAIVOX_SLOT_V1_'

export function customKeyRef(profileId) {
  if (typeof profileId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(profileId)) {
    throw new Error('INVALID_INPUT')
  }
  return CUSTOM_KEY_PREFIX + profileId
}

export function createCredentialSlotId() {
  return CUSTOM_SLOT_PREFIX + randomUUID()
}

export function createCustomCredentials(credentials = null, options = {}) {
  let library = options.library ?? null
  let ownerEpoch = options.ownerEpoch ?? 'local'
  let ready = typeof options.ready === 'function' ? options.ready : null
  const leaseTtlMs = Number.isSafeInteger(options.leaseTtlMs) ? options.leaseTtlMs : 120_000

  function bindLibrary(nextLibrary, epoch, nextReady = null) {
    library = nextLibrary ?? null
    if (typeof epoch === 'string' && epoch) ownerEpoch = epoch
    if (typeof nextReady === 'function') ready = nextReady
  }

  async function waitReady() {
    if (typeof ready === 'function') await ready()
  }

  function refFor(profileId, slotId = null) {
    if (typeof slotId === 'string' && slotId.startsWith(CUSTOM_SLOT_PREFIX)) return slotId
    return customKeyRef(profileId)
  }

  async function withLease(slotId, fn) {
    await waitReady()
    if (!slotId || typeof library?.acquireCredentialLease !== 'function') return await fn()
    const readerId = randomUUID()
    let leased = false
    try {
      await library.acquireCredentialLease({ slotId, ownerEpoch, readerId, ttlMs: leaseTtlMs })
      leased = true
    } catch (error) {
      const slots = await library.listCredentialSlots?.().catch(() => null)
      if (!Array.isArray(slots)) throw error
      if (slots.some(item => item.slotId === slotId)) throw error
    }
    try {
      return await fn()
    } finally {
      if (leased) await library.releaseCredentialLease?.({ slotId, ownerEpoch, readerId }).catch(() => {})
    }
  }

  async function readRef(ref) {
    if (!credentials || typeof credentials.resolve !== 'function') return null
    const resolved = await credentials.resolve(ref)
    return typeof resolved?.value === 'string' && resolved.value ? resolved.value : null
  }

  async function getKey(profileId, slotId = null) {
    return await withLease(slotId, async () => {
      const value = await readRef(refFor(profileId, slotId))
      if (value) return value
      if (slotId) return await readRef(customKeyRef(profileId))
      return null
    })
  }

  async function hasKey(profileId, slotId = null) {
    await waitReady()
    if (!credentials) return false
    const ref = refFor(profileId, slotId)
    if (typeof credentials.describe === 'function') {
      const info = await credentials.describe(ref)
      if (info?.configured) return true
      if (!slotId) return false
      const legacy = await credentials.describe(customKeyRef(profileId))
      return Boolean(legacy?.configured)
    }
    if (typeof credentials.resolve === 'function') {
      const resolved = await credentials.resolve(ref)
      if (resolved?.value) return true
      if (!slotId) return false
      const legacy = await credentials.resolve(customKeyRef(profileId))
      return Boolean(legacy?.value)
    }
    return false
  }

  async function setKey(profileId, apiKey, slotId = null) {
    const ref = refFor(profileId, slotId)
    if (typeof apiKey !== 'string') throw new Error('INVALID_INPUT')
    const clean = apiKey.trim()
    if (!clean || clean.length > 512 || /[\r\n\u0000-\u001f]/u.test(clean)) {
      throw new Error('INVALID_INPUT')
    }
    if (!credentials || typeof credentials.set !== 'function') {
      throw new Error('CREDENTIALS_UNAVAILABLE')
    }
    await credentials.set(ref, clean)
    return true
  }

  async function deleteKey(profileId, slotId = null) {
    const ref = refFor(profileId, slotId)
    if (!credentials) return { cleared: false, unsupported: true }
    const remove = typeof credentials.unset === 'function'
      ? () => credentials.unset(ref)
      : typeof credentials.delete === 'function'
        ? () => credentials.delete(ref)
        : null
    if (!remove) return { cleared: false, unsupported: true }
    await remove()
    return { cleared: true, unsupported: false }
  }

  async function describeProfiles(profiles = []) {
    const status = {}
    for (const profile of profiles) {
      if (!profile?.id) continue
      try { status[profile.id] = await hasKey(profile.id, profile.keySlot ?? null) }
      catch { status[profile.id] = false }
    }
    return status
  }

  return { getKey, hasKey, describeProfiles, setKey, deleteKey, createCredentialSlotId, bindLibrary }
}
