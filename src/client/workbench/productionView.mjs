import { translate as t } from '../i18n/locale.mjs'
import { isRoleVoicePinned, resolveEngineLabel, resolveRoleVoice, sortEnginesLaiVoxFirst } from '../../domain/role-voice-resolve.mjs'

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

function audioOf(chapter, engines = []) {
  const parts = chapter?.media ?? []
  const ready = parts.filter(part => part.ready).length
  const playback = chapter?.playbackJob
  if (!playback || !ready) return { has: false, complete: false, stale: false, staleReason: null, engine: null, mode: null, label: t('尚未制作'), note: '', mixSummary: [] }
  const accepted = Boolean(chapter.accepted || chapter.audioDiff?.accepted)
  const stale = !accepted && Boolean(chapter.playbackStale)
  const reason = chapter.staleReason ?? null
  const diff = chapter.audioDiff ?? null
  const note = stale
    ? (diff?.canInstantSwitch
      ? t('所需音轨已在缓存中 · 可秒切新版')
      : Number.isInteger(diff?.missingCount) && diff.missingCount > 0
        ? t('待重合成 {missing} 句 · {reused} 句复用缓存', { missing: diff.missingCount, reused: diff.reusedCount ?? 0 })
        : (reason === 'text' ? t('正文已修改') : reason === 'edit' ? t('台词或音色已修改') : t('内容已修改')))
    : accepted
      ? t('当前播放已保留的旧音轨 · 随时可更新')
      : ready < parts.length ? t('已生成 {v1} / {v2} 段', { v1: ready, v2: parts.length }) : ''
  const mode = playback.mode ? t(MODE_NAMES[playback.mode]) : ''
  const mixSummary = computeMixSummary(parts, playback.engine ?? null, engines)
  return {
    has: true, complete: ready === parts.length && !playback.open, stale, accepted, staleReason: stale ? reason : null,
    engine: playback.engine ?? null, mode: playback.mode ?? null, mixSummary,
    label: [mode, engineName(playback.engine, engines)].filter(Boolean).join(' · '), note,
  }
}

function rolesInRecipe(chapter, mode) {
  const raw = Array.isArray(chapter?.roles) ? chapter.roles : []
  if (mode === 'reading') {
    return [raw.find(r => r?.id === 'narrator') ?? { id: 'narrator', name: '旁白', voices: {} }]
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
  else if (audio.stale && chapter?.audioDiff?.canInstantSwitch) next = { kind: 'instant-switch', label: t('秒切新版（0 字）'), hint: t('所需音轨已在缓存中'), warnings }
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
      ? t('本章有制作正在进行，保存前需要先停止它')
      : t('会停止本章暂停的制作，已合成的音频保留'),
    retake: running ? t('本章制作结束后可以重新合成')
      : job?.state === 'paused' ? t('本章有已暂停的任务，先继续或取消后再重新合成') : null,
    edit: null,
  }
  return { shown, audio, newer, older, next, locks, active, usesLaivox }
}
