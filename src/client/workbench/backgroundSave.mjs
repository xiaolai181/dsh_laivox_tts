import { chapterBase, mergeRoles } from './state.mjs'

/**
 * 按资源键（如 chapter:<id> / book:<id>）串行化异步写入的轻量互斥表，
 * 用于隔离手动保存、后台自动保存与音色预选落盘，避免并发假冲突。
 */
export function createResourceMutex() {
  const tails = new Map()
  return {
    async runExclusive(keys, fn) {
      const list = [...new Set((Array.isArray(keys) ? keys : [keys]).filter(Boolean))].sort()
      if (!list.length) return fn()
      const prevs = list.map(k => tails.get(k)).filter(Boolean)
      let release
      const gate = new Promise(resolve => { release = resolve })
      for (const k of list) tails.set(k, gate)
      try {
        if (prevs.length) await Promise.allSettled(prevs)
        return await fn()
      } finally {
        release()
        for (const k of list) {
          if (tails.get(k) === gate) tails.delete(k)
        }
      }
    },
    isLocked(key) {
      return Boolean(key && tails.has(key))
    },
  }
}

export function hasDraftChanged(before, after) {
  if (!before && !after) return false
  if (!before || !after) return true
  if (before.bodyDraft !== after.bodyDraft) return true
  if (before.script !== after.script) return true
  if (before.roles !== after.roles) return true
  if (before.bodyDraft && after.bodyDraft) {
    if (before.bodyDraft.title !== after.bodyDraft.title || before.bodyDraft.text !== after.bodyDraft.text) return true
  }
  if (before.roles && after.roles) {
    if ((before.roles.patches?.size ?? 0) !== (after.roles.patches?.size ?? 0)) return true
  }
  return false
}

function hasTextEdits(draft) {
  return Boolean(draft && (draft.title !== undefined || draft.text !== undefined))
}

function defaultIsFaultPaused(op) {
  return Boolean(op?.state === 'paused' && (op.error || op.laivoxPause || op.uncertain))
}

function isDetailsFaultPaused(details) {
  if (!details || typeof details !== 'object') return false
  const listed = Array.isArray(details.jobs) ? details.jobs : []
  if (details.pausedOnly !== true) return false
  return listed.some(j => Boolean(j?.error || j?.laivoxPause || j?.uncertain))
}

function isDetailsCleanPaused(details) {
  if (!details || typeof details !== 'object') return false
  if (details.cleanPausedOnly === true) return true
  if (details.pausedOnly !== true) return false
  const listed = Array.isArray(details.jobs) ? details.jobs : []
  return listed.every(j => !j?.error && !j?.laivoxPause && !j?.uncertain)
}

function buildSaveBody({ kind, freshChapter, snapshot, dropScript = false, allowCancelPaused = false, confirmedPausedJobIds = null, confirmedPausedJobs = null }) {
  const isBook = kind === 'book'
  const bodyDraft = isBook ? undefined : snapshot?.bodyDraft
  const activeScript = isBook || dropScript ? undefined : snapshot?.script
  const roles = isBook ? snapshot?.roles : null
  return {
    id: freshChapter.id,
    book: freshChapter.book,
    base: chapterBase(freshChapter),
    ...(allowCancelPaused === 'clean' ? { allowCancelPaused: 'clean' } : allowCancelPaused === true ? { allowCancelPaused: true } : {}),
    ...(Array.isArray(confirmedPausedJobIds) && confirmedPausedJobIds.length ? { confirmedPausedJobIds } : {}),
    ...(Array.isArray(confirmedPausedJobs) && confirmedPausedJobs.length ? { confirmedPausedJobs } : {}),
    patch: {
      title: bodyDraft?.title,
      text: bodyDraft?.text,
      editorial: activeScript ?? undefined,
      roles: roles ? [...roles.patches.values()] : [],
    },
  }
}

/**
 * 无副作用后台保存核心：
 * - 不修改全局 busyRef、不弹窗、不切换面板、不写全局 error；
 * - 前置拦截正文确认、角色冲突、版本冲突、故障暂停并返回结构化 needsAttention；
 * - 纯净暂停任务自动带 allowCancelPaused 重试一次。
 */
export async function runBackgroundSave({
  kind = 'chapter',
  chapterId,
  bookId = '',
  chapterTitle = '',
  snapshot,
  freshChapter,
  confirmedDropScript = false,
  postSave,
  isFaultPaused = defaultIsFaultPaused,
} = {}) {
  if (!freshChapter?.id || typeof postSave !== 'function') {
    return { status: 'noop', chapterId, bookId, chapterTitle }
  }
  const title = chapterTitle || freshChapter.title || ''
  const resolvedBook = bookId || freshChapter.book || ''
  const bodyDraft = kind === 'book' ? null : (snapshot?.bodyDraft ?? null)
  const script = kind === 'book' ? null : (snapshot?.script ?? null)
  const roles = kind === 'book' ? (snapshot?.roles ?? null) : null

  if (kind === 'book') {
    if (!roles || !(roles.patches?.size > 0)) {
      return { status: 'noop', chapterId: freshChapter.id, bookId: resolvedBook, chapterTitle: title }
    }
    if (mergeRoles(freshChapter, roles).conflicts.length > 0) {
      return { status: 'needsAttention', reason: 'role_conflict', chapterId: freshChapter.id, bookId: resolvedBook, chapterTitle: title }
    }
  } else {
    if (!hasTextEdits(bodyDraft) && !script) {
      return { status: 'noop', chapterId: freshChapter.id, bookId: resolvedBook, chapterTitle: title }
    }
    if (isFaultPaused(freshChapter.operation)) {
      return { status: 'needsAttention', reason: 'fault_paused', chapterId: freshChapter.id, bookId: resolvedBook, chapterTitle: title }
    }
    const textChanged = bodyDraft?.text !== undefined && bodyDraft.text !== freshChapter.text
    const hasScriptOrEditorial = Boolean(script || freshChapter.editorial)
    let dropScript = false
    if (textChanged && hasScriptOrEditorial) {
      if (!confirmedDropScript) {
        return { status: 'needsAttention', reason: 'confirm_text', chapterId: freshChapter.id, bookId: resolvedBook, chapterTitle: title }
      }
      dropScript = true
    }
    const live = chapterBase(freshChapter)
    const draftBase = bodyDraft?.base ?? (dropScript ? null : script?.base) ?? live
    if (
      draftBase.rev !== live.rev
      || (draftBase.editorialResultJob ?? null) !== (live.editorialResultJob ?? null)
      || (script && !dropScript && (
        script.base?.rev !== live.rev
        || (script.base?.editorialResultJob ?? null) !== (live.editorialResultJob ?? null)
      ))
    ) {
      return { status: 'needsAttention', reason: 'version_conflict', chapterId: freshChapter.id, bookId: resolvedBook, chapterTitle: title }
    }
  }

  const dropScript = Boolean(
    kind === 'chapter'
    && confirmedDropScript
    && bodyDraft?.text !== undefined
    && bodyDraft.text !== freshChapter.text
    && (script || freshChapter.editorial),
  )

  const attempt = async (allowCancelPaused, confirmedPausedJobIds = null, confirmedPausedJobs = null) => {
    const body = buildSaveBody({ kind, freshChapter, snapshot, dropScript, allowCancelPaused, confirmedPausedJobIds, confirmedPausedJobs })
    const committed = await postSave(body)
    return { status: 'committed', committed, cancelledPaused: Boolean(allowCancelPaused), chapterId: freshChapter.id, bookId: resolvedBook, chapterTitle: title }
  }

  try {
    return await attempt(false)
  } catch (error) {
    const code = error?.message || ''
    if (code === 'TASKS_BLOCK_SAVE') {
      const details = error?.details
      if (isDetailsFaultPaused(details)) {
        return { status: 'needsAttention', reason: 'fault_paused', chapterId: freshChapter.id, bookId: resolvedBook, chapterTitle: title }
      }
      if (isDetailsCleanPaused(details)) {
        try {
          return await attempt('clean', details?.pausedJobIds ?? null, details?.pausedJobsSnapshot ?? null)
        } catch (retryErr) {
          const retryCode = retryErr?.message || ''
          if (retryCode === 'TASKS_BLOCK_SAVE') {
            if (isDetailsFaultPaused(retryErr?.details)) {
              return { status: 'needsAttention', reason: 'fault_paused', chapterId: freshChapter.id, bookId: resolvedBook, chapterTitle: title }
            }
            return { status: 'blocked', chapterId: freshChapter.id, bookId: resolvedBook, chapterTitle: title }
          }
          if (retryCode === 'VERSION_CONFLICT') {
            return { status: 'needsAttention', reason: 'version_conflict', chapterId: freshChapter.id, bookId: resolvedBook, chapterTitle: title }
          }
          if (retryCode === 'ROLE_DRAFT_CONFLICT') {
            return { status: 'needsAttention', reason: 'role_conflict', chapterId: freshChapter.id, bookId: resolvedBook, chapterTitle: title }
          }
          return { status: 'retryable', error: retryErr, chapterId: freshChapter.id, bookId: resolvedBook, chapterTitle: title }
        }
      }
      return { status: 'blocked', chapterId: freshChapter.id, bookId: resolvedBook, chapterTitle: title }
    }
    if (code === 'VERSION_CONFLICT') {
      return { status: 'needsAttention', reason: 'version_conflict', chapterId: freshChapter.id, bookId: resolvedBook, chapterTitle: title }
    }
    if (code === 'ROLE_DRAFT_CONFLICT') {
      return { status: 'needsAttention', reason: 'role_conflict', chapterId: freshChapter.id, bookId: resolvedBook, chapterTitle: title }
    }
    return { status: 'retryable', error, chapterId: freshChapter.id, bookId: resolvedBook, chapterTitle: title }
  }
}
