import { extractOpLiveParts } from './versionStatus.mjs'

export const LISTEN_POLICY_KEY = 'laivox-listen-policy:v1'

function defaultSessionStorage() {
  try { return globalThis.sessionStorage ?? null } catch { return null }
}

/**
 * 读取会话级收听策略（仅保存非付费的后台钉轨偏好，不存放任何付费授权）。
 */
export function readListenPolicies(storage = defaultSessionStorage()) {
  const map = new Map()
  if (!storage?.getItem) return map
  try {
    const raw = storage.getItem(LISTEN_POLICY_KEY)
    if (!raw) return map
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return map
    for (const [chapterId, entry] of Object.entries(parsed)) {
      if (!chapterId || !entry || typeof entry !== 'object') continue
      if (entry.mode === 'background' && typeof entry.pinnedJobId === 'string' && entry.pinnedJobId) {
        map.set(chapterId, { mode: 'background', pinnedJobId: entry.pinnedJobId })
      }
    }
  } catch {
    return new Map()
  }
  return map
}

export function writeListenPolicy(storage = defaultSessionStorage(), chapterId, policy) {
  if (!chapterId || !storage?.getItem || !storage?.setItem) return
  try {
    const current = readListenPolicies(storage)
    if (policy && policy.mode === 'background' && typeof policy.pinnedJobId === 'string' && policy.pinnedJobId) {
      current.set(chapterId, { mode: 'background', pinnedJobId: policy.pinnedJobId })
    } else {
      current.delete(chapterId)
    }
    if (current.size === 0 && storage.removeItem) {
      storage.removeItem(LISTEN_POLICY_KEY)
      return
    }
    const obj = {}
    for (const [id, entry] of current.entries()) obj[id] = entry
    storage.setItem(LISTEN_POLICY_KEY, JSON.stringify(obj))
  } catch {
    // 隐私模式或存储受限时静默退化为内存态
  }
}

/**
 * 归一化 liveParts 元组或 media 对象数组，过滤非法坐标并按字符位置保持稳定顺序。
 */
export function normalizeTrackParts(rawParts) {
  if (!Array.isArray(rawParts) || !rawParts.length) return []
  const normalized = []
  for (let i = 0; i < rawParts.length; i += 1) {
    const item = rawParts[i]
    if (!item) continue
    const start = Array.isArray(item) ? item[0] : item.start
    const end = Array.isArray(item) ? item[1] : item.end
    const ready = Array.isArray(item) ? Boolean(item[2]) : Boolean(item.ready)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || start < 0) continue
    normalized.push({ index: i, start, end, ready })
  }
  return normalized
}

/**
 * 共享字符锚点定位函数：统一驱动 bufferGateReady、decideTrack、句末监听与 listenNewVersion。
 * 使用 `end > char` 找到包含目标字符或紧邻目标字符的首段，确保绝不跳过未就绪的覆盖段。
 */
export function resolveTrackAnchor(rawParts, char = 0) {
  const parts = normalizeTrackParts(rawParts)
  if (!parts.length) {
    return { found: false, reason: 'empty', index: -1, start: 0, end: 0, exactBoundary: false, ready: false, parts }
  }
  const anchorPos = Number.isFinite(char) && char >= 0 ? char : 0
  const pos = parts.findIndex(part => part.end > anchorPos)
  if (pos < 0) {
    return { found: false, reason: 'out_of_range', index: -1, start: 0, end: 0, exactBoundary: false, ready: false, parts }
  }
  const hit = parts[pos]
  return {
    found: true,
    reason: null,
    index: hit.index,
    pos,
    start: hit.start,
    end: hit.end,
    exactBoundary: hit.start === anchorPos,
    ready: hit.ready,
    parts,
  }
}

/**
 * 判断从指定字符锚点起的新版缓冲是否达到无缝切换条件：
 * - 统一采用 resolveTrackAnchor，绝不跳过落入未就绪覆盖段的首段；
 * - requireExactBoundary=true 时，自动句末切轨仅在精确共同边界放行，避免跳读或重听半句；
 * - 整章已完成且无缺失/越界定位时放行；
 * - 未完成时锚点段及下一段均就绪放行（剩余不足 2 段时剩余全部就绪放行）；
 * - 缺乏 liveParts 且未完成时返回 false，等待完成再切。
 */
export function bufferGateReady({
  liveParts = [],
  fromChar = 0,
  completed = false,
  requireExactBoundary = false,
} = {}) {
  const anchor = resolveTrackAnchor(liveParts, fromChar)
  if (completed) {
    if (anchor.reason === 'empty') return true
    if (!anchor.found) return false
    if (requireExactBoundary && !anchor.exactBoundary) return false
    return anchor.ready
  }
  if (!anchor.found || !anchor.ready) return false
  if (requireExactBoundary && !anchor.exactBoundary) return false
  const endPos = Math.min(anchor.parts.length, anchor.pos + 2)
  for (let i = anchor.pos; i < endPos; i += 1) {
    if (!anchor.parts[i]?.ready) return false
  }
  return true
}

function hasFutureCommonBoundary(parts, segments, currentN) {
  if (!Array.isArray(parts) || !parts.length || !Array.isArray(segments) || !segments.length) return false
  const starts = new Set(parts.map(p => p.start))
  for (let i = Math.max(0, (currentN ?? 0) + 1); i < segments.length; i += 1) {
    const end = segments[i]?.end
    if (Number.isFinite(end) && starts.has(end)) return true
  }
  return false
}

/**
 * 唯一自动切轨仲裁点。
 * 返回 { requestJob, allowSwap, immediateSwap, follow, waitReason }。
 */
export function decideTrack({
  chapterId = null,
  value = null,
  snapshot = null,
  listenTarget = null,
  policy = null,
  autoFollowJobId = null,
  preferImmediateSwap = false,
} = {}) {
  const pb = value?.playbackJob ?? null
  const op = value?.operation ?? null
  const sameChapter = Boolean(snapshot?.chapter && chapterId && snapshot.chapter === chapterId)
  const playingThisNow = Boolean(sameChapter && ['playing', 'buffering'].includes(snapshot?.phase))
  const pausedThisNow = Boolean(sameChapter && snapshot?.phase === 'paused')
  const otherChapPlaying = Boolean(snapshot?.chapter && chapterId && snapshot.chapter !== chapterId && ['playing', 'buffering'].includes(snapshot?.phase))

  // 1. 后台继续听旧轨策略拥有最高优先级，全程不追新版
  if (policy?.mode === 'background' && policy.pinnedJobId) {
    return {
      requestJob: policy.pinnedJobId,
      allowSwap: false,
      immediateSwap: false,
      follow: null,
      waitReason: null,
    }
  }

  // 2. 正在播放其他章节时绝不抢播
  if (otherChapPlaying) {
    return {
      requestJob: null,
      allowSwap: false,
      immediateSwap: false,
      follow: null,
      waitReason: 'other_chapter',
    }
  }

  // 3. 本章被用户暂停时不自动切轨
  if (pausedThisNow) {
    return {
      requestJob: null,
      allowSwap: false,
      immediateSwap: false,
      follow: null,
      waitReason: null,
    }
  }

  // 4. 显式发起收听并跟随新版生成任务
  if (listenTarget?.auto && listenTarget.jobId && op?.id === listenTarget.jobId) {
    const liveParts = extractOpLiveParts(op)
    const completed = op.state === 'completed'
    if (playingThisNow && snapshot?.job && snapshot.job !== op.id) {
      const oldRev = listenTarget.oldRev ?? pb?.rev ?? null
      const newRev = op.rev ?? null
      if (oldRev !== null && newRev !== null && oldRev !== newRev) {
        return {
          requestJob: null,
          allowSwap: false,
          immediateSwap: false,
          follow: null,
          waitReason: 'rev_mismatch',
        }
      }
      if (!liveParts.length && !completed) {
        return {
          requestJob: null,
          allowSwap: false,
          immediateSwap: false,
          follow: null,
          waitReason: 'awaiting_complete',
        }
      }
      const curSeg = snapshot?.segments?.[snapshot?.n]
      const fromChar = Number.isFinite(curSeg?.end) ? curSeg.end : (Number.isFinite(curSeg?.start) ? curSeg.start : 0)
      const anchor = resolveTrackAnchor(liveParts, fromChar)
      if (bufferGateReady({ liveParts, fromChar, completed, requireExactBoundary: true })) {
        return {
          requestJob: null,
          allowSwap: false,
          immediateSwap: false,
          follow: { jobId: op.id, at: 'sentenceEnd' },
          waitReason: null,
        }
      }
      if (anchor.found && !anchor.exactBoundary && (completed || (!op.open && anchor.ready)) && !hasFutureCommonBoundary(anchor.parts, snapshot?.segments, snapshot?.n)) {
        return {
          requestJob: null,
          allowSwap: false,
          immediateSwap: false,
          follow: null,
          waitReason: 'no_common_boundary',
        }
      }
      return {
        requestJob: null,
        allowSwap: false,
        immediateSwap: false,
        follow: null,
        waitReason: 'buffering',
      }
    }
    if (!playingThisNow) {
      const startPos = Number.isSafeInteger(listenTarget.start) ? listenTarget.start : 0
      const oldRev = listenTarget.oldRev ?? pb?.rev ?? null
      const newRev = op.rev ?? null
      const endedThisOld = snapshot?.chapter === chapterId && snapshot?.phase === 'ended' && snapshot?.job && snapshot.job !== op.id
      if ((startPos > 0 || endedThisOld) && oldRev !== null && newRev !== null && oldRev !== newRev) {
        return {
          requestJob: null,
          allowSwap: false,
          immediateSwap: false,
          follow: null,
          waitReason: 'rev_mismatch',
        }
      }
      const anchor = resolveTrackAnchor(liveParts, startPos)
      const targetReadyNow = anchor.found
        ? anchor.ready
        : (anchor.reason === 'empty' && (completed || (op.synthesis?.done ?? 0) >= 1))
      if (targetReadyNow && snapshot?.job !== op.id) {
        return {
          requestJob: null,
          allowSwap: false,
          immediateSwap: false,
          follow: { jobId: op.id, at: startPos > 0 ? 'current' : 'start' },
          waitReason: null,
        }
      }
      return {
        requestJob: null,
        allowSwap: false,
        immediateSwap: false,
        follow: null,
        waitReason: snapshot?.job === op.id ? null : 'buffering',
      }
    }
  }

  // 5. 保留既有主动跟随 / 立即切换路径（如应用缓存音轨、切换模式、后台增量完成）
  const pbUsable = pb?.state === 'completed' || (pb?.state === 'partial' && Array.isArray(value?.media) && value.media.some(p => p?.ready))
  const wantsAutoFollow = Boolean(preferImmediateSwap || (autoFollowJobId && pb?.id === autoFollowJobId))
  if (wantsAutoFollow && pb?.id && pb.id !== snapshot?.job && pbUsable) {
    const immediateSwap = Boolean(preferImmediateSwap || !playingThisNow)
    return {
      requestJob: null,
      allowSwap: true,
      immediateSwap,
      follow: null,
      waitReason: null,
    }
  }

  return {
    requestJob: null,
    allowSwap: false,
    immediateSwap: false,
    follow: null,
    waitReason: null,
  }
}
