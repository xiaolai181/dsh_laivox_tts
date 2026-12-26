export const NON_ENGINE_VOICE_KEYS = Object.freeze(new Set([
  'override',
  'locked',
  'autoBindings',
  'historyCandidates',
]))

export const GENERIC_ROLE_NAMES = Object.freeze(new Set([
  '老人', '老者', '老头', '老妇', '老太', '老太太', '老爷子', '老伯', '老大爷', '老奶奶',
  '青年', '少年', '少女', '男孩', '女孩', '男童', '女童', '孩子', '小孩', '儿童',
  '男人', '女人', '男子', '女子', '中年人', '路人', '群众', '众人', '有人',
  '声音', '未知', '未知说话人', '神秘人', '黑衣人', '陌生人',
  '士兵', '卫兵', '侍卫', '警察', '民警', '医生', '护士', '服务员', '店员', '伙计',
  '掌柜', '老板', '老板娘', '司机', '管家', '仆人', '丫鬟', '随从', '保镖',
  '老师', '学生', '记者', '秘书', '助手', '助理', '广播', '系统',
  '甲', '乙', '丙', '丁',
  'man', 'woman', 'boy', 'girl', 'child', 'elder', 'old man', 'old woman',
  'stranger', 'voice', 'unknown', 'soldier', 'guard', 'doctor', 'nurse',
  'waiter', 'clerk', 'driver', 'crowd', 'someone', 'system',
]))

export function isEngineVoiceKey(key) {
  return typeof key === 'string' && key.length > 0 && !NON_ENGINE_VOICE_KEYS.has(key)
}

export function roleIdentityKey(value) {
  return String(value ?? '').normalize('NFKC').trim().toLowerCase()
}

export function isGenericRoleName(name) {
  const key = roleIdentityKey(name)
  if (!key) return true
  if (GENERIC_ROLE_NAMES.has(key)) return true
  // 匹配 “路人甲 / 士兵1 / 老人A / 老人（2）” 等泛称变体
  return /^(?:路人|士兵|卫兵|侍卫|警察|医生|护士|服务员|店员|伙计|男人|女人|男子|女子|老人|老者|少年|少女|男孩|女孩|声音|神秘人|黑衣人|陌生人)[甲乙丙丁戊己庚辛\d一二三四五六七八九十a-zA-Z（）()\s_-]*$/u.test(key)
}

function sanitizeBindingEntry(entry, { defaultConfirmed = true, defaultSource = 'auto' } = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const engine = typeof entry.engine === 'string' ? entry.engine.trim().slice(0, 64) : ''
  const voiceId = typeof entry.voiceId === 'string' ? entry.voiceId.trim().slice(0, 200) : ''
  if (!engine || !voiceId) return null
  const source = entry.source === 'history' ? 'history' : defaultSource
  return {
    engine,
    voiceId,
    confirmed: defaultConfirmed ? entry.confirmed !== false : false,
    source,
  }
}

export function sanitizeAutoBindings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out = {}
  for (const [contextEngine, entry] of Object.entries(raw)) {
    const key = typeof contextEngine === 'string' ? contextEngine.trim().slice(0, 64) : ''
    if (!key) continue
    const cleaned = sanitizeBindingEntry(entry, { defaultConfirmed: true, defaultSource: 'auto' })
    if (cleaned && cleaned.confirmed === true) out[key] = cleaned
  }
  return Object.keys(out).length ? out : null
}

export function sanitizeHistoryCandidates(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out = {}
  for (const [contextEngine, entry] of Object.entries(raw)) {
    const key = typeof contextEngine === 'string' ? contextEngine.trim().slice(0, 64) : ''
    if (!key) continue
    const cleaned = sanitizeBindingEntry(entry, { defaultConfirmed: false, defaultSource: 'history' })
    if (cleaned) out[key] = { ...cleaned, confirmed: false, source: 'history' }
  }
  return Object.keys(out).length ? out : null
}

export function sanitizeReadingVoices(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  if (raw.locked === true) out.locked = true
  if (raw.override && typeof raw.override === 'object' && !Array.isArray(raw.override)) {
    const eng = typeof raw.override.engine === 'string' ? raw.override.engine.trim().slice(0, 64) : ''
    const vid = typeof raw.override.voiceId === 'string' ? raw.override.voiceId.trim().slice(0, 200) : ''
    if (eng && vid) out.override = { engine: eng, voiceId: vid }
  }
  for (const [key, value] of Object.entries(raw)) {
    if (!isEngineVoiceKey(key)) continue
    if (typeof value === 'string' && value.trim()) out[key] = value.trim().slice(0, 200)
  }
  const autoBindings = sanitizeAutoBindings(raw.autoBindings)
  if (autoBindings) out.autoBindings = autoBindings
  const historyCandidates = sanitizeHistoryCandidates(raw.historyCandidates)
  if (historyCandidates) out.historyCandidates = historyCandidates
  return out
}

export function readAutoBinding(voices, contextEngine) {
  if (!voices || typeof voices !== 'object' || typeof contextEngine !== 'string' || !contextEngine) return null
  const entry = voices.autoBindings?.[contextEngine]
  if (!entry || typeof entry !== 'object' || entry.confirmed !== true) return null
  const engine = typeof entry.engine === 'string' && entry.engine.trim() ? entry.engine.trim() : ''
  const voiceId = typeof entry.voiceId === 'string' && entry.voiceId.trim() ? entry.voiceId.trim() : ''
  if (!engine || !voiceId) return null
  return {
    engine,
    voiceId,
    confirmed: true,
    source: entry.source === 'history' ? 'history' : 'auto',
  }
}

export function writeAutoBinding(voices, contextEngine, binding) {
  const base = voices && typeof voices === 'object' && !Array.isArray(voices) ? { ...voices } : {}
  const cleaned = sanitizeBindingEntry({ ...binding, confirmed: true }, { defaultConfirmed: true, defaultSource: 'auto' })
  if (!cleaned || typeof contextEngine !== 'string' || !contextEngine.trim()) return base
  const prevMap = sanitizeAutoBindings(base.autoBindings) ?? {}
  base.autoBindings = { ...prevMap, [contextEngine.trim()]: cleaned }
  return base
}

export function clearAutoBinding(voices, contextEngine) {
  const base = voices && typeof voices === 'object' && !Array.isArray(voices) ? { ...voices } : {}
  if (!base.autoBindings || typeof base.autoBindings !== 'object') return base
  const nextMap = { ...base.autoBindings }
  if (contextEngine) delete nextMap[contextEngine]
  if (Object.keys(nextMap).length) base.autoBindings = nextMap
  else delete base.autoBindings
  return base
}

/**
 * 单人朗读模式将 books.reading_voices 投影为逻辑 narrator 角色对象，不向数据库插入假角色。
 */
export function projectVoiceRoles({ mode, roles = [], readingVoices = null } = {}) {
  const list = Array.isArray(roles) ? roles : []
  if (mode !== 'reading') return list
  const voices = sanitizeReadingVoices(readingVoices)
  return [{ id: 'narrator', name: '旁白', gender: '', age: '', voices }]
}

/**
 * 书级默认引擎解析：本次显式选择 > 有效 books.default_engine > 老书未设置时的全局默认。
 * 已删除的自定义平台绝不静默回退到其他引擎。
 */
export function resolveBookEngine({
  explicitEngine = null,
  bookDefaultEngine = null,
  globalDefaultEngine = null,
  isEngineKnown = null,
} = {}) {
  const clean = value => (typeof value === 'string' && value.trim() ? value.trim() : null)
  const check = id => (typeof isEngineKnown === 'function' ? Boolean(isEngineKnown(id)) : true)
  const explicit = clean(explicitEngine)
  if (explicit) {
    return { engine: explicit, source: 'explicit', engineMissing: !check(explicit) }
  }
  const bookDef = clean(bookDefaultEngine)
  if (bookDef) {
    return { engine: bookDef, source: 'book', engineMissing: !check(bookDef) }
  }
  const globalDef = clean(globalDefaultEngine) ?? 'edge'
  return { engine: globalDef, source: 'global', engineMissing: !check(globalDef) }
}

/**
 * 恢复自动音色：仅清除目标的手动 override 与旧版引擎指定，保留已确认的 autoBindings。
 */
export function buildRestoreAutoPatch(voices = {}) {
  const patch = { override: null }
  if (voices && typeof voices === 'object') {
    for (const key of Object.keys(voices)) {
      if (isEngineVoiceKey(key)) patch[key] = ''
    }
  }
  return patch
}

/**
 * 显式重新自动分配：仅清空未手动指定（且默认未锁定）角色的当前引擎 autoBindings。
 */
export function buildReassignAutoPatch(roles = [], contextEngine, { includeLocked = false } = {}) {
  if (typeof contextEngine !== 'string' || !contextEngine) return []
  const patches = []
  for (const role of Array.isArray(roles) ? roles : []) {
    if (!role?.id || role.id === 'narrator') continue
    const voices = role.voices ?? {}
    if (!includeLocked && voices.locked === true) continue
    if (voices.override?.engine && voices.override?.voiceId) continue
    if (typeof voices[contextEngine] === 'string' && voices[contextEngine].trim()) continue
    if (!readAutoBinding(voices, contextEngine)) continue
    patches.push({ id: role.id, voices: { autoBindings: { [contextEngine]: null } } })
  }
  return patches
}

/**
 * 统计整本书内仅归属单个角色的非泛称别名映射，用于召回与匹配，避免通用称谓误合并。
 */
export function uniqueNonGenericAliasesByRole(roles = [], { narratorId = 'narrator' } = {}) {
  const owners = new Map()
  for (const role of Array.isArray(roles) ? roles : []) {
    if (!role?.id || role.id === narratorId) continue
    const aliases = Array.isArray(role.meta?.aliases) ? role.meta.aliases : []
    for (const rawAlias of aliases) {
      const key = roleIdentityKey(rawAlias)
      if (!key || isGenericRoleName(rawAlias)) continue
      if (!owners.has(key)) owners.set(key, new Set())
      owners.get(key).add(role.id)
    }
  }
  const byRole = new Map()
  for (const [key, set] of owners.entries()) {
    if (set.size !== 1) continue
    const roleId = [...set][0]
    if (!byRole.has(roleId)) byRole.set(roleId, [])
    byRole.get(roleId).push(key)
  }
  return byRole
}

/**
 * 正式角色表与候选沙盒共用的云端角色匹配逻辑：
 * 显式 matchedId > 稳定 cloudCharacterId > 非泛称精确姓名 > 唯一非泛称别名。
 * 泛称无稳定 ID 依据时不按同名强行跨章合并。
 */
export function matchCloudRole(existingRoles = [], char = {}, { narratorId = 'narrator' } = {}) {
  const rawName = String(char?.name ?? '').normalize('NFKC').trim().slice(0, 48)
  const rawKey = roleIdentityKey(rawName)
  if (!rawKey || rawKey === roleIdentityKey('旁白') || rawKey === 'narrator') {
    return { skip: true, matched: null, rawName, rawKey }
  }
  const rows = (Array.isArray(existingRoles) ? existingRoles : []).filter(r => r && r.id !== narratorId)
  const charId = typeof char?.character_id === 'string' && char.character_id.trim()
    ? char.character_id.trim().slice(0, 64)
    : ''
  const matchedRoleId = typeof char?._matchedRoleId === 'string' && char._matchedRoleId.trim()
    ? char._matchedRoleId.trim()
    : ''
  if (matchedRoleId && matchedRoleId !== narratorId) {
    const byMatched = rows.find(r => r.id === matchedRoleId)
    if (byMatched) return { skip: false, matched: byMatched, rawName, rawKey, charId }
  }
  if (charId) {
    const byCloudId = rows.find(r => r.meta?.cloudCharacterId === charId || r.meta?.character_id === charId)
    if (byCloudId) return { skip: false, matched: byCloudId, rawName, rawKey, charId }
  }
  if (!isGenericRoleName(rawName)) {
    const byExact = rows.find(r => roleIdentityKey(r.name) === rawKey)
    if (byExact) return { skip: false, matched: byExact, rawName, rawKey, charId }
    const charAliases = Array.isArray(char?.aliases)
      ? char.aliases.map(a => String(a ?? '').normalize('NFKC').trim().slice(0, 48)).filter(Boolean)
      : []
    const incomingKeys = new Set([rawKey, ...charAliases.map(roleIdentityKey).filter(Boolean)])
    const aliasHits = rows.filter(r => {
      const keys = [
        roleIdentityKey(r.name),
        ...(Array.isArray(r.meta?.aliases) ? r.meta.aliases.map(roleIdentityKey) : []),
      ].filter(Boolean)
      return keys.some(k => incomingKeys.has(k))
    })
    if (aliasHits.length === 1) return { skip: false, matched: aliasHits[0], rawName, rawKey, charId }
  }
  return { skip: false, matched: null, rawName, rawKey, charId }
}

/**
 * 为同名冲突的泛称新角色生成带限定后缀的展示名，保证唯一约束同时保留独立持久 ID。
 */
export function allocateDistinctRoleName(baseName, existingRoles = [], { maxLen = 48 } = {}) {
  const taken = new Set((Array.isArray(existingRoles) ? existingRoles : []).map(r => roleIdentityKey(r?.name)))
  const base = String(baseName ?? '').normalize('NFKC').trim().slice(0, maxLen)
  if (!base || !taken.has(roleIdentityKey(base))) return base
  for (let i = 2; i < 1000; i++) {
    const suffix = `（${i}）`
    const candidate = base.slice(0, Math.max(1, maxLen - suffix.length)) + suffix
    if (!taken.has(roleIdentityKey(candidate))) return candidate
  }
  return base
}
