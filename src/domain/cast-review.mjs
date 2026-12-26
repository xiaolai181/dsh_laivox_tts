import { createHash } from 'node:crypto'
import { hasReusableScript } from './workflow.mjs'
import { sanitizeReadingVoices } from './book-voice-config.mjs'

function stableSortBindings(roleBindings = []) {
  return (Array.isArray(roleBindings) ? roleBindings : [])
    .filter(item => item && typeof item.roleId === 'string' && item.roleId)
    .map(item => ({
      roleId: item.roleId,
      engine: typeof item.engine === 'string' ? item.engine : '',
      voiceId: typeof item.voiceId === 'string' ? item.voiceId : '',
      voiceRevision: typeof item.voiceRevision === 'string' ? item.voiceRevision : null,
    }))
    .sort((a, b) => a.roleId.localeCompare(b.roleId))
}

function stableSortChoices(draftChoices = []) {
  return (Array.isArray(draftChoices) ? draftChoices : [])
    .filter(item => item && typeof item.roleId === 'string' && item.roleId)
    .map(item => ({
      roleId: item.roleId,
      engine: typeof item.engine === 'string' ? item.engine.trim() : '',
      voiceId: typeof item.voiceId === 'string' ? item.voiceId.trim() : '',
      clearOverride: item.clearOverride === true,
    }))
    .sort((a, b) => a.roleId.localeCompare(b.roleId))
}

/**
 * 派生章节核对状态：none | required | ready | invalid。
 * 老书全为已确认且可用角色时返回 ready，可跳过阵容核对直达额度确认。
 */
export function deriveCastReviewState({
  chapter = null,
  roles = [],
  resolvedRoles = [],
  mode = 'multi',
  hasGaps = false,
} = {}) {
  if (mode !== 'multi') return 'none'
  if (!chapter || hasGaps || !hasReusableScript(chapter, roles)) return 'none'
  const list = Array.isArray(resolvedRoles) ? resolvedRoles : []
  if (!list.length) return 'ready'
  if (list.some(role => role?.usable === false)) return 'invalid'
  if (list.some(role => role?.confirmed !== true)) return 'required'
  if (list.some(role => !role?.voiceId)) return 'invalid'
  return 'ready'
}

/**
 * 规范化哈希未提交选音草稿，用于绑定预演报价。
 */
export function computeDraftChoicesHash(draftChoices = []) {
  const sorted = stableSortChoices(draftChoices)
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex').slice(0, 32)
}

/**
 * 计算不含易变 chapter.rev / books.roles_rev 的有效音轨计划签名，
 * 避免固化写库递增版本号后立即令刚确认的预演报价失效。
 */
export function computeEffectivePlanSig({
  chapterId = '',
  textSha256 = '',
  editorialResultJob = null,
  mode = 'multi',
  engine = '',
  roleBindings = [],
  partKeys = [],
} = {}) {
  const payload = JSON.stringify({
    c: chapterId ?? '',
    t: typeof textSha256 === 'string' ? textSha256 : '',
    e: editorialResultJob ?? null,
    m: mode ?? 'multi',
    g: engine ?? '',
    b: stableSortBindings(roleBindings),
    k: Array.isArray(partKeys) ? partKeys.map(k => (typeof k === 'string' ? k : '')) : [],
  })
  return createHash('sha256').update(payload).digest('hex').slice(0, 32)
}

/**
 * 计算核对签名（仅纳入本章实际出场角色，不含全书未出场角色、展示名或 UI 页码）。
 */
export function computeReviewSignature({
  bookId = '',
  chapterId = '',
  mode = 'multi',
  engine = '',
  editorialResultJob = null,
  chapterRev = null,
  rolesRev = null,
  roleBindings = [],
  catalogEpoch = 0,
} = {}) {
  const payload = JSON.stringify({
    bk: bookId ?? '',
    ch: chapterId ?? '',
    m: mode ?? 'multi',
    g: engine ?? '',
    ej: editorialResultJob ?? null,
    r: chapterRev ?? null,
    rr: rolesRev ?? null,
    ep: Number.isSafeInteger(catalogEpoch) ? catalogEpoch : 0,
    b: stableSortBindings(roleBindings),
  })
  return createHash('sha256').update(payload).digest('hex').slice(0, 32)
}

/**
 * 纯内存叠加未提交选音草稿到角色列表，供只读预演报价使用，绝不修改输入或写库。
 */
export function applyDraftChoicesToRoles(roles = [], draftChoices = [], contextEngine = 'edge') {
  const list = Array.isArray(roles) ? roles : []
  const byId = new Map(stableSortChoices(draftChoices).map(item => [item.roleId, item]))
  if (!byId.size) return list.map(role => ({ ...role, voices: { ...(role?.voices ?? {}) } }))
  return list.map(role => {
    const choice = byId.get(role?.id)
    const voices = role?.voices && typeof role.voices === 'object' ? { ...role.voices } : {}
    if (!choice) return { ...role, voices }
    if (choice.clearOverride) {
      delete voices.override
      if (contextEngine && typeof voices[contextEngine] === 'string') delete voices[contextEngine]
      return { ...role, voices: sanitizeReadingVoices(voices) }
    }
    if (choice.engine && choice.voiceId) {
      voices.override = { engine: choice.engine, voiceId: choice.voiceId }
    }
    return { ...role, voices }
  })
}
