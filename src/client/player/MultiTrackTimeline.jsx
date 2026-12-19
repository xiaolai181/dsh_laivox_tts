import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { translate as t } from '../i18n/locale.mjs'
import { Icon } from '../components/Icon.jsx'
import { roleColor } from '../stage/roleColor.mjs'
import { roleDisplayName } from '../i18n/display.mjs'
import { stripDisplayMarkup } from '../../domain/pronunciation.mjs'

const WINDOW_THRESHOLD = 200
const WINDOW_SIZE = 160
const MANUAL_LOCK_MS = 1500
const MAX_ROLE_LANES = 5

function mediaIndexForPart(part, media) {
  if (!part || !Array.isArray(media) || !media.length) return -1
  const ids = part.sourceIds ?? (Number.isSafeInteger(part.id) ? [part.id] : [])
  if (ids.length) {
    const byId = media.findIndex(seg => ids.includes(seg?.id))
    if (byId >= 0) return byId
  }
  if (Number.isFinite(part.start) && Number.isFinite(part.end)) {
    const bySpan = media.findIndex(seg => Number.isFinite(seg?.start) && Number.isFinite(seg?.end) && seg.start < part.end && seg.end > part.start)
    if (bySpan >= 0) return bySpan
  }
  return -1
}

export function MultiTrackTimeline({ groups, roles, player, chapter, selectedPartId, onSelectPart, audioDsp, clearListen }) {
  const s = useSyncExternalStore(player.subscribe, player.getSnapshot)
  const [collapsed, setCollapsed] = useState(true)
  const [inPoint, setInPoint] = useState(null)
  const [outPoint, setOutPoint] = useState(null)
  const [looping, setLooping] = useState(false)
  const manualRef = useRef(0)

  const items = groups ?? []
  const total = items.length
  const media = chapter?.media ?? []

  useEffect(() => {
    setInPoint(null)
    setOutPoint(null)
    setLooping(false)
    player.setLoopRange?.(null)
  }, [chapter?.id, player])

  const partToMedia = useMemo(
    () => items.map(part => mediaIndexForPart(part, media)),
    [items, media],
  )

  // Viewport window slicing for long chapters (> 200 segments) so DOM stays light.
  const activeIdx = useMemo(() => {
    const sel = items.findIndex(p => p.id === selectedPartId)
    if (sel >= 0) return sel
    if (s.chapter === chapter?.id) {
      const byPlay = partToMedia.findIndex(idx => idx === s.n)
      if (byPlay >= 0) return byPlay
    }
    return Math.min(Math.max(0, s.n || 0), Math.max(0, total - 1))
  }, [items, selectedPartId, s.chapter, chapter?.id, s.n, partToMedia, total])

  const windowSlice = useMemo(() => {
    if (total <= WINDOW_THRESHOLD) return { offset: 0, slice: items }
    const start = Math.max(0, Math.min(total - WINDOW_SIZE, activeIdx - Math.floor(WINDOW_SIZE / 3)))
    return { offset: start, slice: items.slice(start, start + WINDOW_SIZE) }
  }, [items, total, activeIdx])

  const lanes = useMemo(() => {
    const countByRole = new Map()
    for (const part of windowSlice.slice) {
      const id = part.roleId || 'narrator'
      countByRole.set(id, (countByRole.get(id) ?? 0) + 1)
    }
    const roleMap = new Map((roles ?? []).map(r => [r.id, r]))
    const ordered = [...countByRole.entries()]
      .sort((a, b) => (a[0] === 'narrator' ? -1 : b[0] === 'narrator' ? 1 : b[1] - a[1]))
    const mainIds = ordered.slice(0, MAX_ROLE_LANES).map(([id]) => id)
    const result = mainIds.map(id => ({
      id,
      label: id === 'narrator' ? t('旁白') : (roleDisplayName(roleMap.get(id)) || id),
      color: roleColor(id),
      other: false,
    }))
    if (ordered.length > MAX_ROLE_LANES) {
      result.push({ id: '__others__', label: t('其他角色'), color: 'var(--lv-ink-mute)', other: true })
    }
    return result
  }, [windowSlice.slice, roles])

  // Drive player-level seamless I/O looping (covers final segment before chapterEnded).
  useEffect(() => {
    if (!looping || inPoint === null || outPoint === null) {
      player.setLoopRange?.(null)
      return undefined
    }
    const lo = Math.min(inPoint, outPoint)
    const hi = Math.max(inPoint, outPoint)
    const mapped = []
    for (let i = lo; i <= hi; i++) {
      const mIdx = partToMedia[i]
      if (mIdx >= 0) mapped.push(mIdx)
    }
    if (!mapped.length) {
      player.setLoopRange?.(null)
      return undefined
    }
    const mediaLo = Math.min(...mapped)
    const mediaHi = Math.max(...mapped)
    player.setLoopRange?.({ from: mediaLo, to: mediaHi })
    if (Date.now() >= manualRef.current && s.phase === 'playing' && s.chapter === chapter?.id && (s.n > mediaHi || s.n < mediaLo)) {
      player.seek?.(mediaLo)
    }
    return () => { player.setLoopRange?.(null) }
  }, [looping, inPoint, outPoint, partToMedia, s.n, s.phase, s.chapter, chapter?.id, player])

  // Keyboard shortcuts I (set In), O (set Out), L (toggle Loop) — only active while expanded and outside inputs.
  useEffect(() => {
    if (collapsed) return undefined
    function onKey(event) {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return
      if (event.target?.closest?.('input,textarea,select,[contenteditable="true"],dialog,[popover]')) return
      const key = event.key.toLowerCase()
      if (key === 'i') {
        event.preventDefault()
        setInPoint(activeIdx)
      } else if (key === 'o') {
        event.preventDefault()
        setOutPoint(activeIdx)
        if (inPoint !== null) setLooping(true)
      } else if (key === 'l') {
        if (inPoint !== null && outPoint !== null) {
          event.preventDefault()
          setLooping(v => !v)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [collapsed, activeIdx, inPoint, outPoint])

  const loopDuration = useMemo(() => {
    if (inPoint === null || outPoint === null) return 0
    const lo = Math.min(inPoint, outPoint)
    const hi = Math.max(inPoint, outPoint)
    let sec = 0
    for (let i = lo; i <= hi; i++) {
      const mIdx = partToMedia[i]
      const seg = mIdx >= 0 ? media[mIdx] : null
      sec += seg?.seconds || Math.max(1, (stripDisplayMarkup(items[i]?.text ?? '').length || 10) / 5)
    }
    if (audioDsp?.lineGapMs > 0) sec += Math.max(0, hi - lo) * audioDsp.lineGapMs / 1000
    if (audioDsp?.speakerGapMs > 0) {
      for (let i = lo + 1; i <= hi; i++) {
        if (items[i]?.roleId !== items[i - 1]?.roleId) sec += audioDsp.speakerGapMs / 1000
      }
    }
    return sec
  }, [inPoint, outPoint, partToMedia, media, items, audioDsp])

  if (!total) return null

  function jumpTo(globalIdx, part) {
    manualRef.current = Date.now() + MANUAL_LOCK_MS
    onSelectPart?.(part)
    const mIdx = partToMedia[globalIdx]
    const seg = mIdx >= 0 ? s.segments?.[mIdx] : null
    if (mIdx >= 0 && seg?.ready) {
      clearListen?.()
      player.seek?.(mIdx)
    }
  }

  return <section className="lv-timeline" aria-label={t('多角色分轨时间轴')} data-collapsed={collapsed || undefined}>
    <header className="lv-timeline-head">
      <div className="lv-inline">
        <button type="button" className="lv-subtle" onClick={() => setCollapsed(v => !v)} aria-expanded={!collapsed}>
          <Icon name={collapsed ? 'ChevronUp' : 'ChevronDown'}/>{" " + t('多角色时间轴 ({count} 段)', { count: total })}
        </button>
        {total > WINDOW_THRESHOLD && <small className="lv-muted">
          {t('窗口显示 {from}–{to}', { from: windowSlice.offset + 1, to: windowSlice.offset + windowSlice.slice.length })}
        </small>}
      </div>
      <div className="lv-inline">
        <button type="button" className="lv-chip" onClick={() => setInPoint(activeIdx)}>
          {inPoint === null ? t('循环起点 (I)') : t('I: #{n}', { n: inPoint + 1 })}
        </button>
        <button type="button" className="lv-chip" onClick={() => { setOutPoint(activeIdx); if (inPoint !== null) setLooping(true) }}>
          {outPoint === null ? t('循环终点 (O)') : t('O: #{n}', { n: outPoint + 1 })}
        </button>
        <button type="button" className="lv-chip" aria-pressed={looping} disabled={inPoint === null || outPoint === null}
          onClick={() => setLooping(v => !v)}>
          <Icon name="Repeat" size={14}/>{" " + (looping ? t('循环中 ({sec}s)', { sec: Math.round(loopDuration) }) : t('区间循环'))}
        </button>
        {(inPoint !== null || outPoint !== null) && <button type="button" className="lv-subtle" onClick={() => { setInPoint(null); setOutPoint(null); setLooping(false) }}>
          {t('清除区间')}
        </button>}
      </div>
    </header>

    {!collapsed && <div className="lv-timeline-lanes">
      {lanes.map(lane => {
        const mainIds = new Set(lanes.filter(l => !l.other).map(l => l.id))
        return <div key={lane.id} className="lv-timeline-lane">
          <span className="lv-timeline-label" style={{ '--lv-role-color': lane.color }}>{lane.label}</span>
          <div className="lv-timeline-blocks">
            {windowSlice.slice.map((part, localIdx) => {
              const globalIdx = windowSlice.offset + localIdx
              const rid = part.roleId || 'narrator'
              const belongs = lane.other ? !mainIds.has(rid) : rid === lane.id
              if (!belongs) return null
              const mIdx = partToMedia[globalIdx]
              const mediaSeg = mIdx >= 0 ? media[mIdx] : null
              const isPlaying = s.chapter === chapter?.id && mIdx >= 0 && s.n === mIdx && s.phase === 'playing'
              const isSelected = part.id === selectedPartId
              const state = mediaSeg?.ready
                ? (chapter?.playbackStale ? 'stale' : 'ready')
                : chapter?.operation?.state === 'running' ? 'gen' : 'empty'
              const inLoop = inPoint !== null && outPoint !== null && globalIdx >= Math.min(inPoint, outPoint) && globalIdx <= Math.max(inPoint, outPoint)
              const cleanSnippet = stripDisplayMarkup(part.text ?? '').slice(0, 36)
              return <button key={part.id} type="button" className="lv-timeline-block"
                style={{ '--lv-role-color': roleColor(rid) }}
                data-state={state} data-selected={isSelected || undefined} data-playing={isPlaying || undefined} data-loop={inLoop || undefined}
                title={`#${globalIdx + 1} · ${cleanSnippet}`}
                onClick={() => jumpTo(globalIdx, part)}>
                {globalIdx + 1}
              </button>
            })}
          </div>
        </div>
      })}
    </div>}
  </section>
}
