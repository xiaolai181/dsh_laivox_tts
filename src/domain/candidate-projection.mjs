import { createHash } from 'node:crypto'
import { isCustomEngineId } from './engine-caps.mjs'
import { roleNameKey } from './production.mjs'
import { ROLE_AGES, normalizeGender } from './voice-assignment.mjs'
import { isEngineVoiceKey, sanitizeAutoBindings, sanitizeReadingVoices } from './book-voice-config.mjs'

const DEFAULT_NARRATOR = Object.freeze({ id: 'narrator', name: '旁白', gender: '', age: '' })
const ALLOWED_ENGINE_REF = ref => ref === 'edge' || ref === 'laivox' || isCustomEngineId(ref)

function stableOrder(value) {
  if (Array.isArray(value)) return value.map(stableOrder)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, stableOrder(value[k])]))
  }
  return value
}

export function stableCanonicalJson(value) {
  return JSON.stringify(stableOrder(value))
}

export function mergeRoleAliases(existingList, extras, selfName) {
  const selfKey = roleNameKey(selfName)
  const seen = new Set([selfKey])
  const out = []
  for (const item of [...(Array.isArray(existingList) ? existingList : []), ...(extras ?? [])]) {
    const clean = typeof item === 'string' ? item.normalize('NFKC').trim().slice(0, 48) : ''
    if (!clean) continue
    const k = roleNameKey(clean)
    if (!k || seen.has(k)) continue
    seen.add(k)
    out.push(clean)
    if (out.length >= 16) break
  }
  return out
}

function cloneVoices(voices) {
  if (!voices || typeof voices !== 'object' || Array.isArray(voices)) return {}
  return JSON.parse(JSON.stringify(voices))
}

function cloneMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null
  return JSON.parse(JSON.stringify(meta))
}

/**
 * 纯函数投影候选 roleOps 到书内角色列表与候选剧本，确保预览与 SQLite 事务写入严格等价。
 */
export function projectCandidateRoleOps({
  bookRoles = [],
  roleOps = [],
  editorial = null,
  narrator = DEFAULT_NARRATOR,
} = {}) {
  const roles = (Array.isArray(bookRoles) ? bookRoles : []).map(r => ({
    id: r.id,
    name: r.name,
    gender: r.gender ?? '',
    age: r.age ?? '',
    voices: cloneVoices(r.voices),
    meta: cloneMeta(r.meta),
  }))
  const byId = new Map(roles.map(r => [r.id, r]))
  const byNameKey = new Map()
  for (const r of roles) {
    byNameKey.set(roleNameKey(r.name), r)
    for (const alias of (Array.isArray(r.meta?.aliases) ? r.meta.aliases : [])) {
      const ak = roleNameKey(alias)
      if (ak && !byNameKey.has(ak)) byNameKey.set(ak, r)
    }
  }

  const remap = new Map()
  const roleInserts = []
  const roleUpdates = []
  const createdRoleIds = new Set()
  const remappedExistingRoleIds = new Set()
  let rolesChanged = false

  for (const op of Array.isArray(roleOps) ? roleOps : []) {
    if (!op || typeof op !== 'object') continue
    const tempId = op.roleId ?? op.id
    const rawName = typeof op.name === 'string' ? op.name.trim() : ''
    if (!tempId || tempId === narrator.id) continue
    const nameKey = rawName ? roleNameKey(rawName) : ''
    const existing = byId.get(tempId) ?? (nameKey ? byNameKey.get(nameKey) : null)
    if (existing) {
      remap.set(tempId, existing.id)
      if (!createdRoleIds.has(existing.id)) remappedExistingRoleIds.add(existing.id)
      const prevMeta = existing.meta && typeof existing.meta === 'object' ? existing.meta : {}
      const incomingMeta = op.meta && typeof op.meta === 'object' ? op.meta : {}
      const nextAliases = mergeRoleAliases(
        prevMeta.aliases,
        Array.isArray(incomingMeta.aliases) ? incomingMeta.aliases : [],
        existing.name,
      )
      for (const alias of nextAliases) {
        const ak = roleNameKey(alias)
        if (ak && !byNameKey.has(ak)) byNameKey.set(ak, existing)
      }
      const nextMeta = {
        ...prevMeta,
        ...(prevMeta.cloudCharacterId || incomingMeta.cloudCharacterId ? { cloudCharacterId: prevMeta.cloudCharacterId || incomingMeta.cloudCharacterId } : {}),
        ...(nextAliases.length ? { aliases: nextAliases } : {}),
        ...(prevMeta.personality || incomingMeta.personality ? { personality: prevMeta.personality || incomingMeta.personality } : {}),
        ...(prevMeta.stableIdentity || incomingMeta.stableIdentity ? { stableIdentity: prevMeta.stableIdentity || incomingMeta.stableIdentity } : {}),
        ...(prevMeta.qwenVoiceDesign || incomingMeta.qwenVoiceDesign ? { qwenVoiceDesign: prevMeta.qwenVoiceDesign || incomingMeta.qwenVoiceDesign } : {}),
        ...(prevMeta.sampleText || incomingMeta.sampleText ? { sampleText: prevMeta.sampleText || incomingMeta.sampleText } : {}),
      }
      const nextMetaVal = Object.keys(nextMeta).length ? nextMeta : null
      const nextGender = existing.gender || normalizeGender(op.gender)
      const nextAge = existing.age || (ROLE_AGES.includes(op.age) ? op.age : '')
      if (JSON.stringify({ g: nextGender, a: nextAge, m: nextMetaVal }) !== JSON.stringify({ g: existing.gender, a: existing.age, m: existing.meta })) {
        existing.gender = nextGender
        existing.age = nextAge
        existing.meta = nextMetaVal
        if (createdRoleIds.has(existing.id)) {
          const ins = roleInserts.find(item => item.id === existing.id)
          if (ins) {
            ins.gender = nextGender
            ins.age = nextAge
            ins.meta = cloneMeta(nextMetaVal)
          }
        } else {
          const prevIdx = roleUpdates.findIndex(item => item.id === existing.id)
          const updateRec = { id: existing.id, gender: nextGender, age: nextAge, meta: cloneMeta(nextMetaVal) }
          if (prevIdx >= 0) roleUpdates[prevIdx] = updateRec
          else roleUpdates.push(updateRec)
        }
        rolesChanged = true
      }
    } else if (rawName) {
      const insertId = tempId
      const metaObj = op.meta && typeof op.meta === 'object' ? cloneMeta(op.meta) : null
      const gender = normalizeGender(op.gender)
      const age = ROLE_AGES.includes(op.age) ? op.age : ''
      const created = { id: insertId, name: rawName, gender, age, voices: {}, meta: metaObj }
      roles.push(created)
      byId.set(insertId, created)
      if (nameKey) byNameKey.set(nameKey, created)
      if (Array.isArray(metaObj?.aliases)) {
        for (const alias of metaObj.aliases) {
          const ak = roleNameKey(alias)
          if (ak && !byNameKey.has(ak)) byNameKey.set(ak, created)
        }
      }
      remap.set(tempId, insertId)
      createdRoleIds.add(insertId)
      roleInserts.push({ id: insertId, name: rawName, gender, age, voices: {}, meta: cloneMeta(metaObj) })
      rolesChanged = true
    }
  }

  let mappedEditorial = editorial ? { ...editorial } : null
  if (mappedEditorial && remap.size) {
    const mapRoleId = id => (remap.has(id) ? remap.get(id) : id)
    if (Array.isArray(mappedEditorial.lines)) {
      mappedEditorial.lines = mappedEditorial.lines.map(line => (line?.roleId ? { ...line, roleId: mapRoleId(line.roleId) } : line))
    }
    if (mappedEditorial.annotations && typeof mappedEditorial.annotations === 'object' && !Array.isArray(mappedEditorial.annotations)) {
      const nextAnn = {}
      for (const [k, v] of Object.entries(mappedEditorial.annotations)) {
        nextAnn[k] = v?.roleId ? { ...v, roleId: mapRoleId(v.roleId) } : v
      }
      mappedEditorial.annotations = nextAnn
    }
  }

  return {
    roles,
    editorial: mappedEditorial,
    rolesChanged,
    roleRemap: Object.fromEntries(remap),
    roleInserts,
    roleUpdates,
    createdRoleIds,
    remappedExistingRoleIds,
  }
}

/**
 * 纯函数投影 preset voiceMap 到角色列表，严格等价于数据库写入规则。
 */
export function projectPresetVoiceMap({
  roles = [],
  voiceMap = [],
  overwriteVoices = false,
  defaultEngine = null,
  narrator = DEFAULT_NARRATOR,
} = {}) {
  const nextRoles = (Array.isArray(roles) ? roles : []).map(r => ({
    ...r,
    voices: cloneVoices(r?.voices),
    meta: cloneMeta(r?.meta),
  }))
  const rolesByNameKey = new Map(nextRoles.map(r => [roleNameKey(r.name), r]))
  const rolesById = new Map(nextRoles.map(r => [r.id, r]))
  const touchedRoleIds = new Set()
  const skippedLockedRoles = []
  const plannedWrites = []
  let appliedVoices = 0
  let touchedNarrator = false
  const overrideTargets = new Set()
  const crossPlatformPrimaryTargets = new Set()
  const list = Array.isArray(voiceMap) ? voiceMap : []

  for (const m of list) {
    if (!m || typeof m !== 'object') continue
    if (m.slot === 'override') overrideTargets.add(roleNameKey(m.rolePattern))
    else if (defaultEngine && m.engineRef && m.engineRef !== defaultEngine) crossPlatformPrimaryTargets.add(roleNameKey(m.rolePattern))
  }

  for (const mapping of list) {
    if (!mapping || typeof mapping !== 'object') continue
    if (!ALLOWED_ENGINE_REF(mapping.engineRef)) continue
    if (typeof mapping.rolePattern !== 'string' || !mapping.rolePattern || typeof mapping.voiceId !== 'string' || !mapping.voiceId) continue
    const isNarratorPattern = mapping.rolePattern === narrator.id || roleNameKey(mapping.rolePattern) === roleNameKey(narrator.name)
    let role = rolesById.get(mapping.rolePattern) ?? rolesByNameKey.get(roleNameKey(mapping.rolePattern))
    if (!role && isNarratorPattern) {
      role = { id: narrator.id, name: narrator.name, gender: narrator.gender ?? '', age: narrator.age ?? '', voices: {}, meta: null }
      nextRoles.push(role)
      rolesById.set(narrator.id, role)
      rolesByNameKey.set(roleNameKey(narrator.name), role)
    }
    if (!role) continue
    if (role.voices?.locked === true) {
      if (!skippedLockedRoles.includes(role.name)) skippedLockedRoles.push(role.name)
      continue
    }
    const nextVoices = { ...role.voices }
    let changed = false
    if (mapping.slot === 'override') {
      const existingOv = nextVoices.override
      const sameOv = existingOv?.engine === mapping.engineRef && existingOv?.voiceId === mapping.voiceId
      if ((!existingOv || overwriteVoices) && !sameOv) {
        nextVoices.override = { engine: mapping.engineRef, voiceId: mapping.voiceId }
        changed = true
      }
    } else {
      const existingVoice = nextVoices[mapping.engineRef]
      if ((!existingVoice || overwriteVoices) && existingVoice !== mapping.voiceId) {
        nextVoices[mapping.engineRef] = mapping.voiceId
        changed = true
      }
      const isCrossPlatform = Boolean(defaultEngine && mapping.engineRef !== defaultEngine)
      if (isCrossPlatform && !overrideTargets.has(roleNameKey(role.name)) && !overrideTargets.has(roleNameKey(role.id))) {
        const existingOv = nextVoices.override
        const sameOv = existingOv?.engine === mapping.engineRef && existingOv?.voiceId === mapping.voiceId
        if ((!existingOv || overwriteVoices) && !sameOv) {
          nextVoices.override = { engine: mapping.engineRef, voiceId: mapping.voiceId }
          changed = true
        }
      } else if (
        overwriteVoices
        && nextVoices.override
        && !overrideTargets.has(roleNameKey(role.name))
        && !overrideTargets.has(roleNameKey(role.id))
        && !crossPlatformPrimaryTargets.has(roleNameKey(role.name))
        && !crossPlatformPrimaryTargets.has(roleNameKey(role.id))
      ) {
        delete nextVoices.override
        changed = true
      }
    }
    if (!changed) continue
    role.voices = nextVoices
    const writeRec = { id: role.id, name: role.name, gender: role.gender ?? '', age: role.age ?? '', voices: cloneVoices(nextVoices) }
    const existingWriteIdx = plannedWrites.findIndex(w => w.id === role.id)
    if (existingWriteIdx >= 0) plannedWrites[existingWriteIdx] = writeRec
    else plannedWrites.push(writeRec)
    if (role.id === narrator.id) touchedNarrator = true
    else touchedRoleIds.add(role.id)
    appliedVoices += 1
  }

  return {
    roles: nextRoles,
    appliedVoices,
    skippedLockedRoles,
    touchedNarrator,
    touchedRoleIds,
    plannedWrites,
  }
}

/**
 * 规范化并校验候选核对草稿：按 roleRemap 归一到 canonical roleId，检测冲突、锁定违规、非法引擎/音色与消失角色。
 */
export function normalizeCandidateDraftChoices({
  rawChoices = [],
  roleRemap = {},
  validRoleIds = new Set(),
  targetRolesById = new Map(),
  knownRolesById = new Map(),
  isEngineKnown = () => true,
  maxChoices = 256,
} = {}) {
  const inputList = Array.isArray(rawChoices) ? rawChoices : []
  if (inputList.length > maxChoices) {
    return {
      normalizedChoices: [],
      droppedRoleIds: [],
      droppedDetails: [],
      conflictRoleIds: [],
      invalidChoices: [{ roleId: '', reason: 'too_many_choices' }],
      draftChoicesHash: computeNormalizedDraftHash([]),
    }
  }
  const remapLookup = roleRemap instanceof Map
    ? id => (roleRemap.has(id) ? roleRemap.get(id) : id)
    : id => (roleRemap && Object.hasOwn(roleRemap, id) ? roleRemap[id] : id)

  const acceptedByRole = new Map()
  const conflictSet = new Set()
  const droppedMap = new Map()
  const invalidChoices = []

  for (const item of inputList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rawRoleId = typeof item.roleId === 'string' ? item.roleId.trim() : ''
    if (!rawRoleId || rawRoleId.length > 128) {
      invalidChoices.push({ roleId: rawRoleId, reason: 'invalid_role_id' })
      continue
    }
    const canonicalId = remapLookup(rawRoleId)
    if (!validRoleIds.has(canonicalId)) {
      if (!droppedMap.has(canonicalId)) {
        const known = knownRolesById.get(rawRoleId) ?? knownRolesById.get(canonicalId) ?? null
        droppedMap.set(canonicalId, {
          roleId: canonicalId,
          rawRoleId,
          name: typeof known?.name === 'string' && known.name.trim() ? known.name.trim() : null,
          reason: 'not_in_script',
        })
      }
      continue
    }
    const clearOverride = item.clearOverride === true
    const eng = typeof item.engine === 'string' ? item.engine.trim().slice(0, 64) : ''
    const vid = typeof item.voiceId === 'string' ? item.voiceId.trim().slice(0, 200) : ''
    if (!clearOverride && (!eng || !vid || !isEngineKnown(eng))) {
      invalidChoices.push({ roleId: canonicalId, reason: !eng || !isEngineKnown(eng) ? 'unknown_engine' : 'empty_voice' })
      continue
    }
    const targetRole = targetRolesById.get(canonicalId) ?? null
    if (targetRole?.voices?.locked === true) {
      const curOv = targetRole.voices?.override
      const sameLockedChoice = !clearOverride && curOv?.engine === eng && curOv?.voiceId === vid
      if (!sameLockedChoice) {
        invalidChoices.push({ roleId: canonicalId, name: targetRole.name ?? null, reason: 'role_locked' })
        continue
      }
    }
    const normalized = clearOverride
      ? { roleId: canonicalId, engine: '', voiceId: '', clearOverride: true }
      : { roleId: canonicalId, engine: eng, voiceId: vid, clearOverride: false }
    const existing = acceptedByRole.get(canonicalId)
    if (existing) {
      const same = existing.clearOverride === normalized.clearOverride
        && existing.engine === normalized.engine
        && existing.voiceId === normalized.voiceId
      if (!same) conflictSet.add(canonicalId)
      continue
    }
    acceptedByRole.set(canonicalId, normalized)
  }

  for (const cid of conflictSet) acceptedByRole.delete(cid)
  const normalizedChoices = [...acceptedByRole.values()].sort((a, b) => a.roleId.localeCompare(b.roleId))
  const droppedDetails = [...droppedMap.values()].sort((a, b) => a.roleId.localeCompare(b.roleId))
  const droppedRoleIds = droppedDetails.map(item => item.roleId)
  const conflictRoleIds = [...conflictSet].sort()

  return {
    normalizedChoices,
    droppedRoleIds,
    droppedDetails,
    conflictRoleIds,
    invalidChoices,
    draftChoicesHash: computeNormalizedDraftHash(normalizedChoices),
  }
}

export function computeNormalizedDraftHash(choices = []) {
  const sorted = (Array.isArray(choices) ? choices : [])
    .filter(item => item && typeof item.roleId === 'string' && item.roleId)
    .map(item => ({
      roleId: item.roleId,
      engine: typeof item.engine === 'string' ? item.engine.trim() : '',
      voiceId: typeof item.voiceId === 'string' ? item.voiceId.trim() : '',
      clearOverride: item.clearOverride === true,
    }))
    .sort((a, b) => a.roleId.localeCompare(b.roleId))
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex').slice(0, 32)
}

/**
 * 纯内存叠加已校验的候选草稿（尊重锁定角色、保留其他引擎与 autoBindings/readingVoices）。
 */
export function applyNormalizedChoicesToRoles(roles = [], normalizedChoices = [], contextEngine = 'edge') {
  const list = Array.isArray(roles) ? roles : []
  const byId = new Map((Array.isArray(normalizedChoices) ? normalizedChoices : []).map(item => [item.roleId, item]))
  if (!byId.size) return list.map(role => ({ ...role, voices: cloneVoices(role?.voices), meta: cloneMeta(role?.meta) }))
  return list.map(role => {
    const choice = byId.get(role?.id)
    const voices = cloneVoices(role?.voices)
    if (!choice || voices.locked === true) return { ...role, voices, meta: cloneMeta(role?.meta) }
    if (choice.clearOverride) {
      delete voices.override
      if (contextEngine && isEngineVoiceKey(contextEngine) && typeof voices[contextEngine] === 'string') {
        delete voices[contextEngine]
      }
      return { ...role, voices: sanitizeReadingVoices(voices), meta: cloneMeta(role?.meta) }
    }
    if (choice.engine && choice.voiceId) {
      voices.override = { engine: choice.engine, voiceId: choice.voiceId }
    }
    return { ...role, voices, meta: cloneMeta(role?.meta) }
  })
}

/**
 * 由服务端根据已解析的目标角色与规范化选择计算最小持久 rolePatches（绝不信任浏览器传入的任意 patch）。
 */
export function buildServerCandidateRolePatches({
  resolvedRoles = [],
  normalizedChoices = [],
  contextEngine = 'edge',
  targetRolesById = new Map(),
} = {}) {
  const choiceByRole = new Map((Array.isArray(normalizedChoices) ? normalizedChoices : []).map(item => [item.roleId, item]))
  const patches = []
  for (const role of Array.isArray(resolvedRoles) ? resolvedRoles : []) {
    if (!role || typeof role.roleId !== 'string' || !role.roleId) continue
    const persisted = targetRolesById.get(role.roleId) ?? null
    if (persisted?.voices?.locked === true) continue
    const explicit = choiceByRole.get(role.roleId)
    if (explicit) {
      if (explicit.clearOverride) {
        const patchVoices = {
          override: null,
          autoBindings: {
            [contextEngine]: {
              engine: role.engine,
              voiceId: role.voiceId,
              confirmed: true,
              source: role.historyCandidate ? 'history' : 'auto',
            },
          },
        }
        if (contextEngine && isEngineVoiceKey(contextEngine) && typeof persisted?.voices?.[contextEngine] === 'string') {
          patchVoices[contextEngine] = null
        }
        patches.push({ id: role.roleId, voices: patchVoices })
      } else if (explicit.engine && explicit.voiceId) {
        patches.push({
          id: role.roleId,
          voices: {
            override: { engine: explicit.engine, voiceId: explicit.voiceId },
            autoBindings: {
              [contextEngine]: {
                engine: explicit.engine,
                voiceId: explicit.voiceId,
                confirmed: true,
                source: 'auto',
              },
            },
          },
        })
      }
      continue
    }
    if (!role.confirmed && role.engine && role.voiceId) {
      patches.push({
        id: role.roleId,
        voices: {
          autoBindings: {
            [contextEngine]: {
              engine: role.engine,
              voiceId: role.voiceId,
              confirmed: true,
              source: role.historyCandidate ? 'history' : 'auto',
            },
          },
        },
      })
    }
  }
  return patches.sort((a, b) => a.id.localeCompare(b.id))
}

/**
 * 纯函数模拟将 rolePatches 合并到目标角色上（与 database-worker#applyRoles 音色合并语义一致），
 * 用于生成最终持久角色摘要以便事务内最终核验。
 */
export function applyServerRolePatchesReadonly(roles = [], patches = []) {
  const byId = new Map((Array.isArray(roles) ? roles : []).map(r => [r.id, {
    ...r,
    voices: cloneVoices(r?.voices),
    meta: cloneMeta(r?.meta),
  }]))
  for (const patch of Array.isArray(patches) ? patches : []) {
    if (!patch?.id) continue
    let role = byId.get(patch.id)
    if (!role && patch.id === DEFAULT_NARRATOR.id) {
      role = { id: DEFAULT_NARRATOR.id, name: DEFAULT_NARRATOR.name, gender: '', age: '', voices: {}, meta: null }
      byId.set(role.id, role)
    }
    if (!role) continue
    const voices = { ...role.voices }
    for (const [k, v] of Object.entries(patch.voices ?? {})) {
      if (k === 'autoBindings') {
        if (v === null) delete voices.autoBindings
        else if (v && typeof v === 'object' && !Array.isArray(v)) {
          const nextMap = { ...(sanitizeAutoBindings(voices.autoBindings) ?? {}) }
          for (const [ctxEng, entry] of Object.entries(v)) {
            if (entry === null) delete nextMap[ctxEng]
            else {
              const cleaned = sanitizeAutoBindings({ [ctxEng]: entry })
              if (cleaned?.[ctxEng]) nextMap[ctxEng] = cleaned[ctxEng]
            }
          }
          if (Object.keys(nextMap).length) voices.autoBindings = nextMap
          else delete voices.autoBindings
        }
      } else if (v) {
        voices[k] = v
      } else {
        delete voices[k]
      }
    }
    role.voices = voices
  }
  return [...byId.values()]
}

/**
 * 计算无 revision 影响项（preset 内容、音频 DSP、生效词典）的确定性摘要。
 */
export function computeReplacementConfigDigest({
  presetId = null,
  presetVoiceMap = null,
  trimSilence = false,
  lexiconRules = [],
} = {}) {
  const normalizedLexicon = (Array.isArray(lexiconRules) ? lexiconRules : [])
    .filter(Boolean)
    .map(r => ({
      term: r.term ?? '',
      replacement: r.replacement ?? '',
      precededBy: r.precededBy ?? r.preceded_by ?? '',
      followedBy: r.followedBy ?? r.followed_by ?? '',
      caseSensitive: Boolean(r.caseSensitive ?? r.case_sensitive),
      enabled: r.enabled !== false && r.enabled !== 0,
      priority: Number(r.priority ?? 0),
    }))
    .sort((a, b) => (b.priority - a.priority) || a.term.localeCompare(b.term) || a.replacement.localeCompare(b.replacement))
  const normalizedPreset = Array.isArray(presetVoiceMap)
    ? presetVoiceMap.map(m => ({
        rolePattern: m?.rolePattern ?? '',
        engineRef: m?.engineRef ?? '',
        voiceId: m?.voiceId ?? '',
        slot: m?.slot ?? '',
      }))
    : null
  return createHash('sha256')
    .update(stableCanonicalJson({
      presetId: presetId ?? null,
      presetVoiceMap: normalizedPreset,
      trimSilence: Boolean(trimSilence),
      lexiconRules: normalizedLexicon,
    }))
    .digest('hex')
    .slice(0, 32)
}

/**
 * 计算最终目标角色与剧本的确定性摘要，供预览与数据库事务提交前做最终一致性比对。
 */
export function computeFinalTargetStateDigest({
  roles = [],
  editorial = null,
  usedRoleIds = null,
} = {}) {
  const scopeSet = usedRoleIds instanceof Set && usedRoleIds.size ? usedRoleIds : null
  const roleRows = (Array.isArray(roles) ? roles : [])
    .filter(r => r && (!scopeSet || scopeSet.has(r.id)))
    .map(r => ({
      id: r.id,
      name: r.name ?? '',
      gender: r.gender ?? '',
      age: r.age ?? '',
      voices: r.voices ?? {},
      meta: r.meta ?? null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
  return createHash('sha256')
    .update(stableCanonicalJson({ roles: roleRows, editorial: editorial ?? null }))
    .digest('hex')
    .slice(0, 32)
}
