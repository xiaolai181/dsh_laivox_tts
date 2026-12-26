import { translate as t } from '../i18n/locale.mjs'
import { isRoleVoicePinned, resolveEngineLabel, resolveRoleVoice, sortEnginesLaiVoxFirst } from '../../domain/role-voice-resolve.mjs'
import { projectVoiceRoles } from '../../domain/book-voice-config.mjs'

export const MODE_NAMES = { reading: '单人朗读', multi: '多角色演绎' }
const ACTIVE = ['queued', 'running', 'paused']

const engineName = (engine, engines = []) => resolveEngineLabel(engine, engines, { short: true })

function computeMixSummary(parts, fallbackEngine, engines = []) {
  if (!Array.isArray(parts) || !parts.length) return []
  const counts = new Map()
  for (const part of parts) {
    const eng = (typeof part?.engine === 'string' && part.engine) ? part.engine : fallbackEngine
    if (!eng) continue
    counts.set(eng, (counts.get(eng) ?? 0) + 1)
  }
  if (counts.size <= 1) return []
  const orderedIds = sortEnginesLaiVoxFirst(
    [...counts.keys()].map(id => (Array.isArray(engines) ? engines.find(item => item?.id === id) : null) ?? { id }),
  ).map(item => item.id)
  return orderedIds.map(id => ({
    engine: id,
    label: engineName(id, engines),
    count: counts.get(id) ?? 0,
  }))
}

function resolveBaselineState(chapter) {
  if (typeof chapter?.hasCompleteBaseline === 'boolean') return chapter.hasCompleteBaseline
  if (typeof chapter?.audioDiff?.hasCompleteBaseline === 'boolean') return chapter.audioDiff.hasCompleteBaseline
  return null
}

function audioOf(chapter, engines = []) {
  const parts = chapter?.media ?? []
  const ready = parts.filter(part => part.ready).length
  const playback = chapter?.playbackJob
  const baselineState = resolveBaselineState(chapter)
  const hasCompleteBaseline = baselineState === true
  if (!playback || !ready) {
    return {
      has: false,
      complete: false,
      hasCompleteBaseline,
      baselineState,
      readyCount: ready,
      totalCount: parts.length,
      stale: false,
      accepted: false,
      staleReason: null,
      engine: null,
      mode: null,
      label: t('尚未制作'),
      note: '',
      mixSummary: [],
    }
  }
  const accepted = hasCompleteBaseline && Boolean(chapter.accepted || chapter.audioDiff?.accepted)
  const stale = hasCompleteBaseline && !accepted && Boolean(chapter.playbackStale)
  const reason = chapter.staleReason ?? null
  const diff = chapter.audioDiff ?? null
  const note = stale
    ? (diff?.canInstantSwitch
      ? t('所需音轨已在缓存中 · 可秒切新版')
      : Number.isInteger(diff?.missingCount) && diff.missingCount > 0
        ? t('待重合成 {missing} 句 · {reused} 句复用缓存', { missing: diff.missingCount, reused: diff.reusedCount ?? 0 })
        : (reason === 'text' ? t('正文已修改') : reason === 'edit' ? t('台词或音色已修改') : t('内容已修改')))
    : accepted
      ? t('已保留当前音频，暂不提示更新')
      : ready < parts.length ? t('已生成 {v1} / {v2} 段', { v1: ready, v2: parts.length }) : ''
  const mode = playback.mode ? t(MODE_NAMES[playback.mode]) : ''
  const mixSummary = computeMixSummary(parts, playback.engine ?? null, engines)
  return {
    has: true,
    complete: hasCompleteBaseline && ready === parts.length && !playback.open,
    hasCompleteBaseline,
    baselineState,
    readyCount: ready,
    totalCount: parts.length,
    stale,
    accepted,
    staleReason: stale ? reason : null,
    engine: playback.engine ?? null,
    mode: playback.mode ?? null,
    mixSummary,
    label: [mode, engineName(playback.engine, engines)].filter(Boolean).join(' · '),
    note,
  }
}

function rolesInRecipe(chapter, mode) {
  const raw = Array.isArray(chapter?.roles) ? chapter.roles : []
  if (mode === 'reading') {
    return projectVoiceRoles({ mode: 'reading', readingVoices: chapter?.readingVoices ?? null })
  }
  const lines = Array.isArray(chapter?.editorial?.lines) ? chapter.editorial.lines : null
  if (lines?.length && raw.length) {
    const usedIds = new Set(['narrator'])
    for (const line of lines) if (line?.roleId) usedIds.add(line.roleId)
    const scoped = raw.filter(r => r && usedIds.has(r.id))
    if (scoped.length) return scoped
  }
  return raw
}

function hasRecipeEngineShift(chapter, mode, defaultEngine, scopedRoles, engines) {
  const playback = chapter?.playbackJob
  const parts = Array.isArray(chapter?.media) ? chapter.media : []
  if (!playback || !parts.length) return false
  if (mode === 'reading') {
    const narrator = scopedRoles[0] ?? { id: 'narrator', voices: {} }
    const plannedEngine = resolveRoleVoice(narrator, defaultEngine, null, { engines }).engine
    const audioEngine = playback.engine ?? parts.find(p => p?.engine)?.engine ?? null
    return Boolean(audioEngine && plannedEngine && audioEngine !== plannedEngine)
  }
  if (!scopedRoles.length) {
    return Boolean(playback.engine && playback.engine !== defaultEngine)
  }
  const rolesById = new Map(scopedRoles.map(role => [role.id, role]))
  for (const part of parts) {
    if (!part) continue
    const role = rolesById.get(part.roleId) ?? rolesById.get('narrator')
    const plannedEngine = resolveRoleVoice(role, defaultEngine, null, { engines }).engine
    const existingEngine = (typeof part.engine === 'string' && part.engine) ? part.engine : (playback.engine ?? defaultEngine)
    if (existingEngine && plannedEngine && existingEngine !== plannedEngine) return true
  }
  const hasUnpinned = scopedRoles.some(role => !isRoleVoicePinned(role, defaultEngine)) || !chapter?.editorial?.cast
  return hasUnpinned && Boolean(playback.engine && playback.engine !== defaultEngine)
}

export function deriveStagePhase(chapter, { mode = 'reading', castReviewOpen = false } = {}) {
  if (!chapter) return 'none'
  const op = chapter.operation ?? null
  const active = Boolean(op && ACTIVE.includes(op.state))
  if (active) {
    if (op.purpose === 'cast' || ['cleaning', 'metadata', 'scripting'].includes(op.stage)) {
      return 'scripting'
    }
    return 'synthesizing'
  }
  const parts = Array.isArray(chapter.media) ? chapter.media : []
  const readyCount = parts.filter(part => part?.ready).length
  const hasAnyReady = readyCount > 0
  const hasAllReady = parts.length > 0 && readyCount === parts.length && !chapter.playbackJob?.open
  const hasScript = Boolean(chapter.editorial?.cast)

  if (!hasAnyReady) {
    if (mode === 'multi' && hasScript) {
      if (castReviewOpen || chapter.castReviewState === 'required' || chapter.castReviewState === 'invalid') {
        return 'review_pending'
      }
      return 'script_ready'
    }
    return 'idle'
  }
  if (!hasAllReady) return 'partial'
  return 'complete'
}

const QUOTA_ERROR_CODES = new Set(['LAIVOX_SYNTH_QUOTA', 'LAIVOX_QUOTA', 'QUOTA_EXCEEDED', 'INSUFFICIENT_QUOTA'])

/**
 * 章节无任何可播放分段且无活跃任务时，按异常类型推导唯一主行动恢复入口。
 * 已有剧本的待核对/就绪态交给 ScriptReadyStage 处理，绝不退回大空态。
 */
export function resolveZeroReadyRecovery(chapter, { keyMissing = false, synthQuotaBlocked = false, mode = 'reading' } = {}) {
  if (!chapter) return null
  const parts = Array.isArray(chapter.media) ? chapter.media : []
  const hasReady = parts.some(part => part?.ready)
  if (hasReady) return null
  const op = chapter.operation ?? null
  const opState = op?.state ?? ''
  if (['queued', 'running'].includes(opState)) return null
  const hasPlaceholders = parts.length > 0
  const hasStoppedOp = ['paused', 'failed', 'cancelled', 'partial'].includes(opState)
  if (!hasPlaceholders && !hasStoppedOp) return null

  const errCode = op?.error ?? ''
  const canClear = hasPlaceholders
  if (keyMissing || errCode === 'KEY_MISSING' || errCode === 'LAIVOX_KEY_MISSING' || errCode === 'UNAUTHORIZED') {
    return {
      kind: 'connect',
      title: t('尚未连接 LaiVox'),
      detail: t('当前章节音频未能生成，连接 LaiVox 后即可继续制作。'),
      primaryLabel: t('连接 LaiVox'),
      canClear,
    }
  }
  if (synthQuotaBlocked || QUOTA_ERROR_CODES.has(errCode)) {
    return {
      kind: 'quota',
      title: t('当前朗读额度不足'),
      detail: t('可改用 Edge 在线语音立即朗读，或补充额度后重试。'),
      primaryLabel: t('改用 Edge 朗读'),
      canClear,
    }
  }
  if (mode === 'multi' && chapter.editorial?.cast && (chapter.castReviewState === 'required' || chapter.castReviewState === 'invalid')) {
    return {
      kind: 'review',
      title: t('配音阵容待核对'),
      detail: t('核对角色音色并确认后即可开始生成音频。'),
      primaryLabel: t('核对配音阵容'),
      canClear,
    }
  }
  if (opState === 'paused') {
    return {
      kind: 'resume',
      title: t('音频制作已暂停'),
      detail: t('当前尚无可播放分段，继续任务即可生成音频。'),
      primaryLabel: t('继续制作'),
      canClear,
    }
  }
  return {
    kind: 'retry',
    title: t('尚未生成可播放音频'),
    detail: opState === 'cancelled'
      ? t('上次制作已取消，可重新开始生成本章音频。')
      : t('上次制作未生成可播放音频，可重新生成或清理无效占位。'),
    primaryLabel: t('重新生成音频'),
    canClear,
  }
}

// One reading of the chapter for the production bar, the script page, the save
// bar and the player. `shown` follows a running job; `next` is the one button.
export function productionView(chapter, options = {}, { keyMissing = false, engines = [] } = {}) {
  const engine = options.engine ?? 'edge'
  const mode = options.mode ?? 'reading'
  const job = chapter?.operation ?? null
  const active = Boolean(job && ACTIVE.includes(job.state))
  const shown = {
    engine: active && job.engine ? job.engine : engine,
    mode: active && job.mode ? job.mode : mode,
    locked: active,
  }
  const audio = audioOf(chapter, engines)
  const playbackId = chapter?.playbackJob?.id ?? null
  const newer = active && (job.purpose ?? 'generate') === 'generate' && job.id !== playbackId
    ? { id: job.id, done: job.synthesis?.done ?? 0, total: job.synthesis?.total ?? job.total ?? 0,
      scope: job.scope === 'range' || job.retake ? 'range' : 'chapter', state: job.state, retake: Boolean(job.retake) }
    : null
  const filled = chapter?.playbackJob?.filled || (chapter?.media ?? []).filter(part => part.filled).length
  const older = chapter?.previousComplete?.id && chapter.previousComplete.id !== playbackId ? { id: chapter.previousComplete.id } : null
  const scopedRoles = rolesInRecipe(chapter, mode)
  const resolvedEngines = scopedRoles.map(role => resolveRoleVoice(role, engine, null, { engines }).engine)
  const uncastFallback = mode === 'multi' && (!scopedRoles.length || !chapter?.editorial?.cast)
  const usesLaivox = resolvedEngines.includes('laivox') || (uncastFallback && engine === 'laivox')

  const warnings = []
  if (options.clean && mode === 'multi' && chapter?.editorial?.cast) warnings.push(t('会先清洗并重新编剧，覆盖手工修改的台词'))
  if (!active && mode === 'multi' && !chapter?.editorial?.cast) warnings.push(t('开始前会先用 AI 编剧'))
  if (usesLaivox && keyMissing && engine !== 'laivox') {
    warnings.push(t('有角色使用了 LaiVox，请先连接 LaiVox 或为该角色更换音色'))
  }
  const recipeChanged = audio.has && hasRecipeEngineShift(chapter, mode, engine, scopedRoles, engines)
  const targetEditorial = chapter?.bookEditorialProvider === 'laivox-cloud' ? 'laivox-cloud' : 'builtin'
  const scriptEditorial = chapter?.editorial?.provider === 'laivox-cloud' ? 'laivox-cloud' : 'builtin'
  const explicitProviderSwitch = mode === 'multi'
    && Boolean(chapter?.editorial?.cast)
    && Boolean(chapter?.bookEditorialProvider)
    && targetEditorial !== scriptEditorial
    ? {
        from: scriptEditorial,
        targetProvider: targetEditorial,
        label: targetEditorial === 'laivox-cloud' ? t('用云端精编重编') : t('改用本地分角重编'),
        hint: targetEditorial === 'laivox-cloud'
          ? t('当前为本地分角剧本；重编将生成待确认候选（可先逐处对比）')
          : t('当前为云端精编剧本；重编将生成本地分角候选（可先逐处对比）'),
      }
    : null
  let next
  if (active) next = job.state === 'paused'
    ? { kind: 'resume', label: t('继续制作'), hint: '', warnings }
    : { kind: 'pause', label: t('暂停制作'), hint: '', warnings }
  else if (usesLaivox && keyMissing && (engine === 'laivox' || resolvedEngines.every(e => e === 'laivox'))) {
    next = { kind: 'connect', label: t('连接 LaiVox'), hint: t('保存 API Key 后才能用 LaiVox 制作'), warnings }
  }
  else if (audio.complete && filled > 0 && engine === 'laivox') next = {
    kind: 'start', label: t('用 LaiVox 重做 {v1} 段', { v1: filled }), hint: t('其余段复用'), warnings,
  }
  else if (!audio.has) next = { kind: 'start', label: t('开始制作'), hint: '', warnings }
  else if (audio.mode && audio.mode !== mode) next = {
    kind: 'start', label: t('改为{v1}', { v1: t(MODE_NAMES[mode]) }),
    hint: t('已有的音频在完成前仍可收听'), warnings,
  }
  else if (explicitProviderSwitch) next = {
    kind: 'recast-candidate',
    label: explicitProviderSwitch.label,
    hint: explicitProviderSwitch.hint,
    targetProvider: explicitProviderSwitch.targetProvider,
    warnings,
  }
  else if (audio.baselineState === false) next = {
    kind: 'start',
    label: t('继续制作'),
    hint: audio.readyCount < audio.totalCount
      ? t('已生成 {v1} / {v2} 段，继续时将复用仍匹配的音频', { v1: audio.readyCount, v2: audio.totalCount })
      : t('只合成缺少的段'),
    warnings,
  }
  else if (audio.baselineState === null) next = audio.readyCount < audio.totalCount
    ? { kind: 'start', label: t('继续制作'), hint: t('只合成缺少的段'), warnings }
    : { kind: 'none', label: t('正在核对更新范围'), hint: '', warnings }
  else if (audio.stale && chapter?.audioDiff?.canInstantSwitch) next = { kind: 'instant-switch', label: t('切换已缓存新版（不耗额度）'), hint: t('所需音轨已在缓存中'), warnings }
  else if (audio.stale) next = {
    kind: 'start',
    label: Number.isInteger(chapter?.audioDiff?.missingCount) && chapter.audioDiff.missingCount > 0
      ? t('仅重合成 {count} 句', { count: chapter.audioDiff.missingCount })
      : t('更新音频'),
    hint: t('只重做受影响的段，其余复用'),
    warnings,
  }
  else if (recipeChanged) next = {
    kind: 'start', label: t('更新音频'),
    hint: t('仅重新合成变更角色或段落，其余自动复用'), warnings,
  }
  else if (audio.accepted) next = { kind: 'start', label: t('更新音频'), hint: '', warnings }
  else if (!audio.complete) next = { kind: 'start', label: t('继续制作'), hint: t('只合成缺少的段'), warnings }
  else next = { kind: 'none', label: t('已是最新'), hint: '', warnings }
  const running = Boolean(job && ['queued', 'running'].includes(job.state))
  const locks = {
    save: !active ? null : job.state === 'running'
      ? t('本章正在制作，保存后将在制作结束时自动应用')
      : t('保存时会取消暂停的制作，已合成的音频保留'),
    retake: running ? t('本章制作结束后可以重新合成')
      : job?.state === 'paused' ? t('本章有已暂停的任务，先继续或取消后再重新合成') : null,
    edit: null,
  }
  const phase = deriveStagePhase(chapter, { mode })
  const stageStatus = phase === 'synthesizing' && audio.has && job?.id !== playbackId
    ? { kind: 'background_new', text: t('正在听旧版，新版后台制作中') }
    : phase === 'scripting' || phase === 'synthesizing'
      ? { kind: 'active', text: t('正在制作') }
      : phase === 'review_pending'
        ? { kind: 'review_pending', text: t('待核对音色') }
        : phase === 'script_ready'
          ? { kind: 'script_ready', text: t('剧本已就绪，可开始合成') }
          : phase === 'partial'
            ? { kind: 'partial_continue', text: t('有部分未合成，可继续制作') }
            : phase === 'complete'
              ? { kind: 'ready', text: t('已是最新') }
              : { kind: 'idle', text: '' }
  return { shown, audio, newer, older, next, locks, active, usesLaivox, stageStatus, phase }
}
