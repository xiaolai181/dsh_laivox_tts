import { createHash } from 'node:crypto'
import { editorialSignature } from './editorial.mjs'
import {
  projectCandidateRoleOps,
  projectPresetVoiceMap,
  stableCanonicalJson,
} from '../domain/candidate-projection.mjs'

/**
 * 只读解析候选剧本及其等效角色/预设投影，绝不写库。
 * 与数据库 worker 共享同一纯投影函数，保证预览与最终提交严格等价。
 */
export async function resolveCandidatePreview({
  library,
  chapter,
  rawRoles = [],
  candidateVersionId,
  presetId = null,
  forceOverwriteEdits = false,
  defaultEngine = 'edge',
} = {}) {
  if (!chapter || typeof candidateVersionId !== 'string' || !candidateVersionId.trim()) {
    throw new Error('INVALID_INPUT')
  }
  const cand = await library.getScriptVersionSlot?.({ chapter: chapter.id, slot: 'candidate', includeBody: true })
  if (!cand) throw new Error('CANDIDATE_NOT_FOUND')
  if (cand.versionId !== candidateVersionId.trim()) {
    throw Object.assign(new Error('CANDIDATE_REPLACED'), { details: { currentVersionId: cand.versionId } })
  }
  const textHash = createHash('sha256').update(typeof chapter.text === 'string' ? chapter.text : '').digest('hex')
  if (textHash !== cand.textSha256) throw new Error('CANDIDATE_STALE')
  const currentEditorialSig = editorialSignature(chapter.editorial)
  if (forceOverwriteEdits !== true && cand.baseEditorialSig && currentEditorialSig !== null && cand.baseEditorialSig !== currentEditorialSig) {
    throw Object.assign(new Error('CANDIDATE_BASE_MODIFIED'), { details: { candidateVersionId: cand.versionId } })
  }

  let effectivePresetId = typeof presetId === 'string' && presetId.trim() ? presetId.trim() : null
  if (!effectivePresetId && typeof cand.editorial?._pendingPresetId === 'string' && cand.editorial._pendingPresetId.trim()) {
    effectivePresetId = cand.editorial._pendingPresetId.trim()
  }

  const candidateContentDigest = createHash('sha256')
    .update(stableCanonicalJson({
      versionId: cand.versionId,
      jobId: cand.jobId ?? null,
      textSha256: cand.textSha256 ?? null,
      editorial: cand.editorial ?? null,
      roleOps: Array.isArray(cand.roleOps) ? cand.roleOps : [],
    }))
    .digest('hex')
    .slice(0, 32)

  const roleOpsProjected = projectCandidateRoleOps({
    bookRoles: rawRoles,
    roleOps: Array.isArray(cand.roleOps) ? cand.roleOps : [],
    editorial: cand.editorial && typeof cand.editorial === 'object' ? cand.editorial : null,
  })
  const mappedEditorial = roleOpsProjected.editorial
    ? { ...roleOpsProjected.editorial, resultJob: cand.jobId ?? roleOpsProjected.editorial.resultJob ?? null }
    : null
  if (mappedEditorial) {
    delete mappedEditorial._pendingPresetId
    delete mappedEditorial.roleNames
  }

  let targetRoles = roleOpsProjected.roles
  let preset = null
  let presetProjectionResult = null
  if (effectivePresetId && typeof library.getPreset === 'function') {
    preset = await library.getPreset(effectivePresetId).catch(() => null)
    if (preset?.voiceMap?.length) {
      presetProjectionResult = projectPresetVoiceMap({
        roles: targetRoles,
        voiceMap: preset.voiceMap,
        overwriteVoices: false,
        defaultEngine: chapter.bookDefaultEngine ?? defaultEngine ?? preset.defaultEngine ?? 'edge',
      })
      targetRoles = presetProjectionResult.roles
    }
  }

  return {
    cand,
    currentEditorialSig,
    candidateContentDigest,
    effectivePresetId,
    preset,
    targetChapter: { ...chapter, editorial: mappedEditorial },
    targetRoles,
    roleRemap: roleOpsProjected.roleRemap,
    createdRoleIds: roleOpsProjected.createdRoleIds,
    remappedExistingRoleIds: roleOpsProjected.remappedExistingRoleIds,
    rolesChangedByOps: roleOpsProjected.rolesChanged,
    presetProjection: presetProjectionResult,
  }
}
