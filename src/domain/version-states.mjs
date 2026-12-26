// 四维正交状态枚举与双轨就绪判定契约（纯函数，无 IO / UI 依赖）。

export const SCRIPT_STATES = Object.freeze({
  EMPTY: 'empty',
  ACTIVE: 'active',
  CANDIDATE_RUNNING: 'candidate_running',
  CANDIDATE_READY: 'candidate_ready',
})

export const TASK_STATES = Object.freeze({
  QUEUED: 'queued',
  RUNNING: 'running',
  PAUSED: 'paused',
  PARTIAL: 'partial',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
})

export const PLAYER_TRACK_STATES = Object.freeze({
  LISTENING_OLD_COMPLETE: 'listening_old_complete',
  AUDITIONING_NEW: 'auditioning_new',
  SWAP_PENDING: 'swap_pending',
  LISTENING_CURRENT: 'listening_current',
})

export const ROLE_VOICE_STATES = Object.freeze({
  ORIGINAL: 'original',
  STAGED_UNSAVED: 'staged_unsaved',
  SAVED_AUDIO_STALE: 'saved_audio_stale',
  UPDATING_AUDIO: 'updating_audio',
  AUDIO_READY_UNHEARD: 'audio_ready_unheard',
  HEARING_NEW_VOICE: 'hearing_new_voice',
})

const hasActiveScript = chapter => Boolean(
  chapter?.editorial?.cast
  || (chapter?.editorial?.version === 3 && Array.isArray(chapter?.editorial?.lines) && chapter.editorial.lines.length > 0),
)

export function isCandidateOperation(operation) {
  return Boolean(
    operation
    && ['queued', 'running', 'paused'].includes(operation.state)
    && operation.purpose === 'cast'
    && operation.candidateMode === true,
  )
}

export function deriveScriptState(chapter) {
  if (!chapter) return SCRIPT_STATES.EMPTY
  if (chapter.editorialCandidateSummary?.versionId || chapter.editorialCandidate?.versionId) {
    return SCRIPT_STATES.CANDIDATE_READY
  }
  if (isCandidateOperation(chapter.operation)) {
    return SCRIPT_STATES.CANDIDATE_RUNNING
  }
  return hasActiveScript(chapter) ? SCRIPT_STATES.ACTIVE : SCRIPT_STATES.EMPTY
}

// 仅用于判定用户能否主动点击试听新版（partial 有任一 ready 段即可）。
export function isPreviewReady(chapter) {
  const media = chapter?.media
  return Array.isArray(media) && media.some(part => part?.ready)
}

// 唯有 100% 完成且计划已收口的音轨，才允许自动替换完整旧音轨。
export function isReplacementReady(chapter) {
  const job = chapter?.playbackJob
  const media = chapter?.media
  return Boolean(
    job
    && job.state === 'completed'
    && !job.open
    && Array.isArray(media)
    && media.length > 0
    && media.every(part => part?.ready),
  )
}

export function derivePlayerTrackState({ chapter = null, playerSnapshot = null, auditionOperationId = null } = {}) {
  const activeJobId = playerSnapshot?.job ?? chapter?.playbackJob?.id ?? null
  if (auditionOperationId && activeJobId === auditionOperationId) {
    return PLAYER_TRACK_STATES.AUDITIONING_NEW
  }
  if (playerSnapshot?.pendingSwap) {
    return PLAYER_TRACK_STATES.SWAP_PENDING
  }
  const stale = Boolean(playerSnapshot?.stale ?? chapter?.playbackStale)
  const segments = Array.isArray(playerSnapshot?.segments) && playerSnapshot.segments.length
    ? playerSnapshot.segments
    : (Array.isArray(chapter?.media) ? chapter.media : [])
  const complete = segments.length > 0 && segments.every(part => part?.ready)
  if (stale && complete) return PLAYER_TRACK_STATES.LISTENING_OLD_COMPLETE
  return PLAYER_TRACK_STATES.LISTENING_CURRENT
}

export function deriveRoleVoiceState({
  hasStaged = false,
  audioDirty = false,
  updating = false,
  audioReadyUnheard = false,
  hearingNewVoice = false,
} = {}) {
  if (hasStaged) return ROLE_VOICE_STATES.STAGED_UNSAVED
  if (updating) return ROLE_VOICE_STATES.UPDATING_AUDIO
  if (audioReadyUnheard) return ROLE_VOICE_STATES.AUDIO_READY_UNHEARD
  if (audioDirty) return ROLE_VOICE_STATES.SAVED_AUDIO_STALE
  if (hearingNewVoice) return ROLE_VOICE_STATES.HEARING_NEW_VOICE
  return ROLE_VOICE_STATES.ORIGINAL
}

// 面向用户界面的极简外显徽标：仅在需要感知或行动时展示。
export function roleVoiceBadgeLabel(state) {
  if (state === ROLE_VOICE_STATES.STAGED_UNSAVED) return '待应用'
  if (state === ROLE_VOICE_STATES.UPDATING_AUDIO) return '更新中'
  if (state === ROLE_VOICE_STATES.AUDIO_READY_UNHEARD) return '新音频可听'
  if (state === ROLE_VOICE_STATES.SAVED_AUDIO_STALE) return '待更新音频'
  return ''
}
