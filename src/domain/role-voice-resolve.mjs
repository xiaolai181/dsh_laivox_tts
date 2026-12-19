import { isCustomEngineId } from './engine-caps.mjs'

export const REMOVED_ENGINE_LABEL = '已删除的第三方平台'

function engineSortRank(id) {
  if (id === 'laivox') return 0
  if (id === 'edge') return 2
  return 1
}

/**
 * 统一把可用发声来源按「LaiVox（推荐） → 已添加第三方平台（保持相对顺序） → Edge 在线语音」排序。
 */
export function sortEnginesLaiVoxFirst(engines) {
  if (!Array.isArray(engines)) return []
  return engines
    .map((item, index) => ({ item, index, rank: engineSortRank(item?.id) }))
    .filter(entry => entry.item && typeof entry.item.id === 'string' && entry.item.id)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(entry => entry.item)
}

/**
 * 把任意引擎 ID 解析为对客户友好的平台名称，严禁暴露 `byok_*` 或 `custom:*` 裸 ID。
 */
export function resolveEngineLabel(engineId, engines = [], { short = false } = {}) {
  if (typeof engineId !== 'string' || !engineId) return ''
  const matched = Array.isArray(engines) ? engines.find(item => item?.id === engineId) : null
  if (matched?.label) {
    if (engineId === 'edge' && short) return 'Edge'
    return matched.label
  }
  if (engineId === 'laivox') return 'LaiVox'
  if (engineId === 'edge') return short ? 'Edge' : 'Edge 在线语音'
  if (isCustomEngineId(engineId)) return REMOVED_ENGINE_LABEL
  return engineId
}

/**
 * 判断角色是否已经明确指定音色（📌），兼容新版 `override` 与历史 `voices[defaultEngine]`。
 */
export function isRoleVoicePinned(role, defaultEngine = '') {
  const ov = role?.voices?.override
  if (ov && typeof ov.engine === 'string' && ov.engine && typeof ov.voiceId === 'string' && ov.voiceId.trim()) {
    return true
  }
  if (defaultEngine && typeof role?.voices?.[defaultEngine] === 'string' && role.voices[defaultEngine].trim()) {
    return true
  }
  return false
}

function catalogEntriesFor(engineId, opts) {
  const byEngine = opts?.catalogsByEngine
  if (byEngine instanceof Map) {
    const entry = byEngine.get(engineId)
    return Array.isArray(entry) ? entry : Array.isArray(entry?.voices) ? entry.voices : null
  }
  if (byEngine && typeof byEngine === 'object') {
    const entry = byEngine[engineId]
    return Array.isArray(entry) ? entry : Array.isArray(entry?.voices) ? entry.voices : null
  }
  if (opts?.defaultEngine && engineId === opts.defaultEngine && Array.isArray(opts.defaultCatalog)) {
    return opts.defaultCatalog
  }
  return null
}

function engineExists(engineId, engines, opts) {
  if (engineId === 'laivox' || engineId === 'edge') return true
  if (Array.isArray(engines) && engines.length > 0) return engines.some(item => item?.id === engineId)
  return !isCustomEngineId(engineId) || opts?.assumeKnownEngines === true
}

/**
 * 统一解析角色当前实际生效的音色与来源。
 * 优先级严格为：voices.override ＞ voices[defaultEngine]（历史兼容） ＞ autoVoiceMap。
 */
export function resolveRoleVoice(role, defaultEngine, autoVoiceMap, opts = {}) {
  const engines = Array.isArray(opts?.engines) ? opts.engines : []
  const shortLabel = opts?.shortLabel !== false
  const ov = role?.voices?.override
  const hasOverride = Boolean(ov && typeof ov.engine === 'string' && ov.engine && typeof ov.voiceId === 'string' && ov.voiceId.trim())
  const legacyVoice = !hasOverride && defaultEngine && typeof role?.voices?.[defaultEngine] === 'string'
    ? role.voices[defaultEngine].trim()
    : ''

  let mode = 'auto'
  let source = 'auto'
  let engine = defaultEngine || 'edge'
  let voiceId = ''
  if (hasOverride) {
    mode = 'pinned'
    source = 'override'
    engine = ov.engine
    voiceId = ov.voiceId.trim()
  } else if (legacyVoice) {
    mode = 'pinned'
    source = 'legacy'
    engine = defaultEngine
    voiceId = legacyVoice
  } else {
    voiceId = autoVoiceMap?.get?.(role?.id) ?? ''
  }

  const knownEngine = engineExists(engine, engines, opts)
  const catalog = catalogEntriesFor(engine, { ...opts, defaultEngine })
  const matchedVoice = voiceId && Array.isArray(catalog) ? catalog.find(item => item?.id === voiceId) : null
  const engineLabel = resolveEngineLabel(engine, engines, { short: shortLabel })
  const voiceName = matchedVoice?.name || voiceId

  let usable = true
  let reason = ''
  if (!knownEngine) {
    usable = false
    reason = 'engine_removed'
  } else if (voiceId && Array.isArray(catalog) && !isCustomEngineId(engine)) {
    if (!matchedVoice || matchedVoice.usable === false) {
      usable = false
      reason = 'voice_unavailable'
    }
  } else if (voiceId && Array.isArray(catalog) && matchedVoice?.usable === false) {
    usable = false
    reason = 'voice_unavailable'
  }

  return {
    mode,
    source,
    engine,
    engineLabel,
    voiceId,
    voiceName,
    usable,
    ...(reason ? { reason } : {}),
  }
}

/**
 * 统计整章分段实际归属的平台分布与指定角色数量，供制作条与制作单共享。
 */
export function summarizeChapterVoices(partsOrGroups, roles = [], defaultEngine = 'edge', autoVoiceMap = null, engines = []) {
  const rolesById = new Map((roles ?? []).map(role => [role.id, role]))
  const counts = new Map()
  let totalParts = 0
  for (const part of partsOrGroups ?? []) {
    if (!part) continue
    totalParts += 1
    let eng = typeof part.engine === 'string' && part.engine ? part.engine : ''
    if (!eng) {
      const role = rolesById.get(part.roleId) ?? rolesById.get('narrator')
      eng = resolveRoleVoice(role, defaultEngine, autoVoiceMap, { engines }).engine
    }
    counts.set(eng, (counts.get(eng) ?? 0) + 1)
  }

  const orderedIds = sortEnginesLaiVoxFirst(
    [...counts.keys()].map(id => {
      const found = Array.isArray(engines) ? engines.find(item => item?.id === id) : null
      return found ?? { id }
    }),
  ).map(item => item.id)

  const byEngine = orderedIds.map(engine => ({
    engine,
    label: resolveEngineLabel(engine, engines, { short: true }),
    count: counts.get(engine) ?? 0,
  }))

  let pinnedRoleCount = 0
  for (const role of roles ?? []) {
    if (isRoleVoicePinned(role, defaultEngine)) pinnedRoleCount += 1
  }

  return {
    byEngine,
    totalParts,
    isMixed: byEngine.length > 1,
    pinnedRoleCount,
  }
}
