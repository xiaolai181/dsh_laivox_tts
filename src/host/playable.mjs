import { KEEP_PREVIOUS_AUDIO } from '../domain/production.mjs'
import { planComplete } from './plan.mjs'

const generate = job => job?.spec?.purpose === 'generate'
const alive = job => generate(job) && job.state !== 'cancelled'

// Every planned part has audio, and the plan is no longer growing.
export function isComplete(job, ready) {
  const progress = job?.progress
  if (!alive(job) || job.state !== 'completed' || !planComplete(progress) || !ready) return false
  return progress.parts.every(part => ready.has(part.key))
}

const hasAnyReady = (job, ready) => alive(job) && Boolean(ready)
  && Array.isArray(job?.progress?.parts) && job.progress.parts.some(part => ready.has(part.key))

// Which job the player follows. `jobs` is the current revision, newest first.
// `requested` is a job the user asked to hear. `latestComplete` is the newest
// complete job of any revision, already loaded by the caller when needed.
export function choosePlayable({ requested, jobs = [], latestComplete = null, pinned = null, historical = null, ready, keepPrevious = KEEP_PREVIOUS_AUDIO } = {}) {
  if (requested && generate(requested)) return requested
  const list = Array.isArray(jobs) ? jobs : []
  if (!keepPrevious) return list.find(alive) ?? pinned ?? historical ?? null
  const completeHere = list.find(job => isComplete(job, ready))
  if (completeHere) return completeHere
  // 完整旧音轨永远优先于当前版本的 partial 残缺音轨，避免部分失败毁掉连续收听。
  if (isComplete(latestComplete, ready)) return latestComplete
  const partialHere = list.find(job => job.state === 'partial' && hasAnyReady(job, ready))
  if (partialHere) return partialHere
  const current = list.find(alive)
  if (current) return current
  return pinned ?? historical ?? null
}

// 'text' when a saved part's words differ from the chapter; 'edit' when the
// words match (the script or the voices changed). Null when it cannot be told
// apart, including chapters segmented before version 2.
export function staleReason(text, job) {
  const version = job?.progress?.segmentVersion
  const parts = job?.progress?.parts
  if (!(version >= 2) || !Array.isArray(parts) || !parts.length) return null
  if (parts.some(part => typeof part.text !== 'string')) return null
  const body = typeof text === 'string' ? text : ''
  if (job?.progress?.script === 'extract-v1' || job?.progress?.script === 'segment-id-v4') {
    if (parts.some(part => typeof part.source !== 'string')) return null
    return parts.some(part => body.slice(part.start, part.end) !== part.source) ? 'text' : 'edit'
  }
  return parts.some(part => body.slice(part.start, part.end) !== part.text) ? 'text' : 'edit'
}
