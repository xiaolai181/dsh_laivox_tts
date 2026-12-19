// Pure domain model for multi-TTS channel fault classification, per-engine/per-voice
// circuit breaking, fault aggregation, and structured recovery actions.

export const CHANNEL_FAULT_REASONS = Object.freeze([
  'usageWall',
  'authOrConfig',
  'rateLimit',
  'unavailable',
  'contentBlocked',
  'unknown',
])

export function channelKeyFor(engine, voiceId = '') {
  if (engine === 'laivox' || engine === 'edge') {
    return voiceId ? `voice:${engine}:${voiceId}` : engine
  }
  return voiceId ? `voice:${engine}:${voiceId}` : `engine:${engine}`
}

export function classifyEngineError(error, engine = '') {
  const code = typeof error === 'string'
    ? error
    : (typeof error?.message === 'string' ? error.message : '')
  const errorKind = typeof error?.errorKind === 'string' ? error.errorKind : ''
  const explicitScope = typeof error?.scope === 'string' ? error.scope : ''
  const pauseKind = typeof error?.laivoxPause?.kind === 'string' ? error.laivoxPause.kind : ''

  if (
    explicitScope === 'line'
    || errorKind === 'content_blocked'
    || code === 'CUSTOM_ENGINE_CONTENT_BLOCKED'
  ) {
    return {
      scope: 'line',
      reason: 'contentBlocked',
      tripImmediately: false,
      streakThreshold: Infinity,
      code: code || 'CUSTOM_ENGINE_CONTENT_BLOCKED',
    }
  }

  if (
    explicitScope === 'voice'
    || code === 'CUSTOM_ENGINE_VOICE_NOT_FOUND'
    || code === 'VOICE_UNAVAILABLE'
    || /^LAIVOX_VOICE_/u.test(code)
  ) {
    return {
      scope: 'voice',
      reason: 'authOrConfig',
      tripImmediately: true,
      streakThreshold: 1,
      code: code || 'VOICE_UNAVAILABLE',
    }
  }

  if (
    engine === 'laivox' && (
      ['quota', 'membership'].includes(pauseKind)
      || /^LAIVOX_(?:QUOTA|CREDIT|USAGE_DAY|MEMBERSHIP|PLAN)/u.test(code)
    )
  ) {
    return {
      scope: 'profile',
      reason: 'usageWall',
      tripImmediately: true,
      streakThreshold: 1,
      code: code || 'LAIVOX_QUOTA_EXCEEDED',
    }
  }

  if (
    errorKind === 'auth'
    || errorKind === 'quota'
    || explicitScope === 'profile'
    || (engine === 'laivox' && (['account', 'outdated'].includes(pauseKind) || code === 'LAIVOX_KEY_REQUIRED'))
    || [
      'CUSTOM_ENGINE_AUTH_FAILED',
      'CUSTOM_ENGINE_QUOTA_EXCEEDED',
      'CUSTOM_ENGINE_KEY_REQUIRED',
      'CUSTOM_ENGINE_INSECURE_URL',
      'CUSTOM_ENGINE_CIRCUIT_OPEN',
      'LAIVOX_KEY_REQUIRED',
    ].includes(code)
  ) {
    return {
      scope: 'profile',
      reason: 'authOrConfig',
      tripImmediately: true,
      streakThreshold: 1,
      code: code || 'CUSTOM_ENGINE_AUTH_FAILED',
    }
  }

  if (
    errorKind === 'rate_limit'
    || code === 'CUSTOM_ENGINE_RATE_LIMITED'
    || code === 'LAIVOX_BUSY'
  ) {
    return {
      scope: 'profile',
      reason: 'rateLimit',
      tripImmediately: false,
      streakThreshold: 3,
      code: code || 'CUSTOM_ENGINE_RATE_LIMITED',
    }
  }

  if (
    errorKind === 'network'
    || errorKind === 'protocol'
    || code === 'CUSTOM_ENGINE_UNAVAILABLE'
    || code === 'CUSTOM_ENGINE_TIMEOUT'
    || code === 'LOCAL_TTS_UNAVAILABLE'
    || /^EDGE_/u.test(code)
    || /^LAIVOX_(?:UNAVAILABLE|TIMEOUT|NETWORK)/u.test(code)
  ) {
    return {
      scope: 'profile',
      reason: 'unavailable',
      tripImmediately: false,
      streakThreshold: 3,
      code: code || 'SERVICE_UNAVAILABLE',
    }
  }

  if (errorKind === 'validation') {
    return {
      scope: 'profile',
      reason: 'authOrConfig',
      tripImmediately: true,
      streakThreshold: 1,
      code: code || 'CUSTOM_ENGINE_INVALID_REQUEST',
    }
  }

  return {
    scope: 'profile',
    reason: 'unknown',
    tripImmediately: false,
    streakThreshold: 3,
    code: code || 'SERVICE_UNAVAILABLE',
  }
}

export function createChannelBreaker() {
  const brokenEngines = new Map()
  const brokenVoices = new Set()
  const streaks = new Map()
  const children = new Map()

  const voiceKey = (engine, voiceId) => `${engine}\u0000${voiceId}`

  return {
    signalFor(engine, parentSignal) {
      if (!engine || parentSignal?.aborted) return parentSignal
      const existing = children.get(engine)
      if (existing) return existing.ac.signal
      const ac = new AbortController()
      const onParentAbort = () => ac.abort(parentSignal.reason)
      if (brokenEngines.has(engine)) {
        ac.abort(new Error(brokenEngines.get(engine)?.code || 'CHANNEL_TRIPPED'))
      } else if (parentSignal) {
        parentSignal.addEventListener('abort', onParentAbort, { once: true })
      }
      children.set(engine, {
        ac,
        detach: () => parentSignal?.removeEventListener?.('abort', onParentAbort),
      })
      return ac.signal
    },
    tripEngine(engine, meta = {}) {
      if (!engine) return false
      const already = brokenEngines.has(engine)
      const prev = brokenEngines.get(engine)
      const info = typeof meta === 'string' ? { code: meta } : { ...meta }
      if (already) {
        brokenEngines.set(engine, { ...prev, ...info })
        return false
      }
      brokenEngines.set(engine, info)
      const child = children.get(engine)
      if (child && !child.ac.signal.aborted) {
        child.ac.abort(new Error(info.code || 'CHANNEL_TRIPPED'))
      }
      return true
    },
    isEngineBroken(engine) {
      return brokenEngines.has(engine)
    },
    getEngineError(engine) {
      return brokenEngines.get(engine) ?? null
    },
    brokenEngines() {
      return new Map(brokenEngines)
    },
    tripVoice(engine, voiceId) {
      if (!engine || !voiceId) return false
      const key = voiceKey(engine, voiceId)
      if (brokenVoices.has(key)) return false
      brokenVoices.add(key)
      return true
    },
    isVoiceBroken(engine, voiceId) {
      return Boolean(engine && voiceId && brokenVoices.has(voiceKey(engine, voiceId)))
    },
    isPartBlocked(engine, voiceId = '') {
      if (brokenEngines.has(engine)) return true
      return Boolean(voiceId && brokenVoices.has(voiceKey(engine, voiceId)))
    },
    noteStreak(engine, _kind, threshold = 3) {
      if (!engine) return false
      const count = (streaks.get(engine) ?? 0) + 1
      streaks.set(engine, count)
      return count >= Math.max(1, threshold)
    },
    resetStreak(engine) {
      if (engine) streaks.delete(engine)
    },
    dispose() {
      for (const child of children.values()) child.detach()
      children.clear()
    },
  }
}

function mergeUniqueStrings(prev = [], add = []) {
  const seen = new Set(prev.filter(item => typeof item === 'string' && item.trim()))
  const out = [...seen]
  for (const item of add) {
    if (typeof item !== 'string') continue
    const clean = item.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

function mergeSortedIndices(prev = [], add = []) {
  const set = new Set()
  for (const idx of prev) if (Number.isInteger(idx) && idx >= 0) set.add(idx)
  for (const idx of add) if (Number.isInteger(idx) && idx >= 0) set.add(idx)
  return [...set].sort((a, b) => a - b)
}

export function upsertChannelFault(list = [], entry) {
  if (!entry || !entry.channelKey) return Array.isArray(list) ? list : []
  const pos = list.findIndex(item => item.channelKey === entry.channelKey)
  const indices = mergeSortedIndices(
    [],
    [
      ...(Array.isArray(entry.failedIndices) ? entry.failedIndices : []),
      ...(Number.isInteger(entry.index) ? [entry.index] : []),
    ],
  )
  const roleIds = mergeUniqueStrings(
    [],
    [
      ...(Array.isArray(entry.affectedRoleIds) ? entry.affectedRoleIds : []),
      ...(entry.roleId ? [entry.roleId] : []),
    ],
  )
  const roleNames = mergeUniqueStrings(
    [],
    [
      ...(Array.isArray(entry.affectedRoles) ? entry.affectedRoles : []),
      ...(entry.roleName ? [entry.roleName] : []),
    ],
  )
  if (pos < 0) {
    const created = {
      channelKey: entry.channelKey,
      engine: entry.engine,
      label: entry.label || entry.engine || '',
      scope: entry.scope || 'profile',
      reason: entry.reason || 'unknown',
      code: entry.code || 'SERVICE_UNAVAILABLE',
      detail: entry.detail || null,
      voiceId: entry.voiceId || null,
      affectedRoleIds: roleIds,
      affectedRoles: roleNames,
      failedIndices: indices,
      failedCount: indices.length,
      ...(entry.laivoxPause ? { laivoxPause: entry.laivoxPause } : {}),
      ...(Number.isSafeInteger(entry.retryAfter) ? { retryAfter: entry.retryAfter } : {}),
    }
    return [...list, created]
  }
  const prev = list[pos]
  const nextIndices = mergeSortedIndices(prev.failedIndices, indices)
  const next = list.slice()
  next[pos] = {
    ...prev,
    label: entry.label || prev.label,
    scope: entry.scope || prev.scope,
    reason: entry.reason || prev.reason,
    code: entry.code || prev.code,
    detail: entry.detail ?? prev.detail,
    voiceId: entry.voiceId ?? prev.voiceId,
    affectedRoleIds: mergeUniqueStrings(prev.affectedRoleIds, roleIds),
    affectedRoles: mergeUniqueStrings(prev.affectedRoles, roleNames),
    failedIndices: nextIndices,
    failedCount: nextIndices.length,
    ...(entry.laivoxPause ? { laivoxPause: entry.laivoxPause } : prev.laivoxPause ? { laivoxPause: prev.laivoxPause } : {}),
    ...(Number.isSafeInteger(entry.retryAfter) ? { retryAfter: entry.retryAfter } : Number.isSafeInteger(prev.retryAfter) ? { retryAfter: prev.retryAfter } : {}),
  }
  return next
}

export function noteChannelFaultPart(list = [], channelKey, { index, roleId, roleName } = {}) {
  if (!Array.isArray(list) || !channelKey) return Array.isArray(list) ? list : []
  const pos = list.findIndex(item => item.channelKey === channelKey)
  if (pos < 0) return list
  const prev = list[pos]
  const nextIndices = mergeSortedIndices(prev.failedIndices, Number.isInteger(index) ? [index] : [])
  const nextRoleIds = mergeUniqueStrings(prev.affectedRoleIds, roleId ? [roleId] : [])
  const nextRoleNames = mergeUniqueStrings(prev.affectedRoles, roleName ? [roleName] : [])
  if (
    nextIndices.length === (prev.failedIndices?.length ?? 0)
    && nextRoleIds.length === (prev.affectedRoleIds?.length ?? 0)
    && nextRoleNames.length === (prev.affectedRoles?.length ?? 0)
  ) {
    return list
  }
  const next = list.slice()
  next[pos] = {
    ...prev,
    affectedRoleIds: nextRoleIds,
    affectedRoles: nextRoleNames,
    failedIndices: nextIndices,
    failedCount: nextIndices.length,
  }
  return next
}

export function faultActionsFor(fault) {
  if (!fault || typeof fault !== 'object') return ['retryChannel', 'switchVoices']
  if (fault.engine === 'edge') return ['retryChannel', 'switchVoices']
  if (fault.engine === 'laivox') {
    if (fault.reason === 'usageWall') return ['laivoxAction', 'retryChannel', 'switchVoices', 'fillEdge']
    return ['retryChannel', 'switchVoices', 'openConfig', 'fillEdge']
  }
  if (fault.reason === 'contentBlocked') return ['retryChannel', 'switchVoices']
  return ['retryChannel', 'switchVoices', 'openConfig', 'fillEdge']
}
