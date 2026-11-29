import { groupSpeech, segmentChapter, segmentVersion } from '../../domain/segment.mjs'

const FIELDS = ['roleId', 'emotion', 'intensity', 'instruct']

export function scriptGroups(chapter, draft) {
  if (!chapter) return []
  const source = draft ?? chapter.editorial
  const version = segmentVersion(chapter.editorial)
  const segments = draft ? segmentChapter(chapter.text, source?.removed ?? [], version) : (chapter.script ?? segmentChapter(chapter.text ?? '', source?.removed ?? [], version))
  const annotations = source?.annotations ?? {}
  return groupSpeech(segments.map(part => ({ ...part, ...annotations[part.id] })))
}

export function rowChanged(part, annotations, saved) {
  return (part.sourceIds ?? [part.id]).some(id => {
    const next = annotations?.[id] ?? {}
    const previous = saved?.[id] ?? {}
    return FIELDS.some(key => (next[key] ?? undefined) !== (previous[key] ?? undefined))
  })
}

export function rowAudio(part, plan) {
  const hits = (plan?.status === 'ok' ? plan.parts : []).filter(row => row[0] < part.end && row[1] > part.start)
  const ready = hits.filter(row => row[2] === 1).length
  const audio = !hits.length ? 'missing' : ready === hits.length ? 'ready' : ready ? 'partial' : 'missing'
  return { hits, audio }
}

// The audio range for a highlight. A script row can cover several synthesized
// parts; every one of them has to be present, ready and adjacent.
export function excerptSelection(groups, media, selectedIds) {
  const selected = (groups ?? []).filter(part => selectedIds?.has(part.id))
  if (!selected.length || !media?.length) return null
  const wanted = new Set()
  for (const part of selected) {
    for (const id of part.sourceIds ?? [part.id]) {
      const index = media.findIndex(item => item.id === id)
      if (index < 0) return { error: 'gap' }
      wanted.add(index)
    }
  }
  const indices = [...wanted].sort((a, b) => a - b)
  const contiguous = indices.every((index, position) => position === 0 || index === indices[position - 1] + 1)
  if (!contiguous || indices.some(index => !media[index].ready)) return { error: 'gap' }
  const seconds = indices.reduce((sum, index) => sum + (media[index].seconds || 0), 0)
  if (indices.length > 60 || seconds > 90) return { error: 'limit' }
  return { from: indices[0], to: indices.at(-1) }
}

export function rowQueued(part, operation, mode, engine) {
  if (!operation || operation.state !== 'running' || (operation.mode && mode && operation.mode !== mode)) return false
  if (operation.engine && engine && operation.engine !== engine) return false
  if (operation.scope !== 'range') return true
  return (operation.ranges ?? []).some(range => part.start < range[1] && part.end > range[0])
}

export function rowRetakeState(part, operation, mode, engine) {
  if (!operation?.retake) return null
  if (!['queued', 'running', 'paused'].includes(operation.state)) return null
  if ((operation.mode && mode && operation.mode !== mode) || (operation.engine && engine && operation.engine !== engine)) return null
  const hits = operation.scope !== 'range' || (operation.ranges ?? []).some(range => part.start < range[1] && part.end > range[0])
  if (!hits) return null
  return operation.state === 'paused' ? 'paused' : 'active'
}
