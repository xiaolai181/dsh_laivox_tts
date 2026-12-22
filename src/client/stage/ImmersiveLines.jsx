import { translate as t } from '../i18n/locale.mjs'
import { deliveryLabel, isDirectedNeutral } from '../i18n/display.mjs'
import React, { useEffect, useRef, useSyncExternalStore } from 'react'
import { Icon } from '../components/Icon.jsx'
import { roleColor } from './roleColor.mjs'
import { positionAt } from './readingPosition.mjs'
import { useMarks, useSmoothOffset } from '../player/useMarks.mjs'
import { GapNotice } from './GapNotice.jsx'
import { stripDisplayMarkup } from '../../domain/pronunciation.mjs'
import { resolveEngineLabel } from '../../domain/role-voice-resolve.mjs'
export const emotions = { neutral: '平静', happy: '喜悦', sad: '悲伤', angry: '愤怒', afraid: '害怕', tense: '紧张', gentle: '温柔' }

function partText(chapter, part) {
  if (typeof part?.text === 'string' && part.text.length > 0) return stripDisplayMarkup(part.text)
  if (typeof part?.text === 'string') return ''
  // 仅当历史音轨经服务端字面校验确认正文未变（staleReason === 'edit'）时才安全切片原文。
  const canSlice = !chapter?.playbackStale || chapter?.staleReason === 'edit'
  const start = part?.start ?? 0
  const end = part?.end ?? 0
  if (canSlice && typeof chapter?.text === 'string' && end > start && end <= chapter.text.length) {
    return stripDisplayMarkup(chapter.text.slice(start, end))
  }
  return t('正在同步台词…')
}

function resolveLineRoleName(chapter, roleId) {
  if (roleId === 'narrator') return t('旁白')
  const frozen = chapter?.playbackRoles?.find?.(role => role.id === roleId)
  if (frozen) {
    if (frozen.name) return frozen.name
    if (frozen.missing) return t('历史角色')
  }
  return chapter?.roles?.find?.(role => role.id === roleId)?.name ?? t('历史角色')
}

export function ImmersiveLines({ chapter, player, engines = [], listenFrom, seekPlayback, onRetryPart, notify, reviewMarks, onToggleMark, openLineInStudio, auditionOperationId = null, onExitAudition = null }) {
  const s = useSyncExternalStore(player.subscribe, player.getSnapshot)
  const here = s.chapter === chapter.id
  const segments = here ? s.segments : chapter.media
  const current = here ? s.n : 0
  const part = segments[current]
  const offset = useSmoothOffset(s, here)
  const marks = useMarks(here ? s.job : null, current, part?.ready, segments[current + 1]?.ready)
  const currentText = part ? partText(chapter, part) : ''
  const position = here ? positionAt(currentText, offset, part?.seconds, marks) : { read: 0, word: null }
  const ratio = currentText.length ? position.read / currentText.length : 0
  const from = Math.max(0, current - 2)
  const isMultiCast = chapter?.playbackJob?.mode === 'multi' || segments.some(item => item?.roleId && item.roleId !== 'narrator')
  const isStaleTrack = Boolean(here ? s.stale : chapter?.playbackStale)
  const isAuditioning = Boolean(auditionOperationId && here && s.job === auditionOperationId)
  const opActive = chapter?.operation && ['queued', 'running'].includes(chapter.operation.state) ? chapter.operation : null
  const onLineClick = start => (seekPlayback ? seekPlayback(start) : listenFrom?.(start))
  const currentRef = useRef(null)
  const lastFocusRef = useRef({ chapterId: null, n: null })

  useEffect(() => {
    const raf = globalThis.requestAnimationFrame
    const caf = globalThis.cancelAnimationFrame
    const run = () => {
      const el = currentRef.current
      const sameChapter = lastFocusRef.current.chapterId === chapter?.id && lastFocusRef.current.n !== null
      lastFocusRef.current = { chapterId: chapter?.id ?? null, n: current }
      if (!el?.scrollIntoView) return
      const reduced = Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)
      const behavior = !sameChapter || reduced ? 'auto' : 'smooth'
      const room = el.closest?.('.lv-scene-room')
      if (room?.getBoundingClientRect && el.getBoundingClientRect) {
        const rect = el.getBoundingClientRect()
        const roomRect = room.getBoundingClientRect()
        if (rect.height > roomRect.height - 48) {
          if (rect.top < roomRect.top + 8 || rect.top > roomRect.top + 56) {
            el.scrollIntoView({ block: 'start', behavior })
          }
        } else if (rect.top < roomRect.top + 24 || rect.bottom > roomRect.bottom - 24) {
          el.scrollIntoView({ block: 'center', behavior })
        }
        return
      }
      el.scrollIntoView({ block: 'center', behavior })
    }
    if (typeof raf === 'function') {
      const frame = raf(run)
      return () => { if (typeof caf === 'function') caf(frame) }
    }
    run()
    return undefined
  }, [current, chapter?.id])

  return <div className="lv-immersive" aria-label={t("沉浸收听")} data-timing={marks?.length ? 'word' : 'estimate'}>
    {(isAuditioning || isStaleTrack) && <div className="lv-track-status-bar" role="status">
      {isAuditioning ? <>
        <span>{t('正在试听新版片段')}</span>
        {onExitAudition && <button type="button" className="lv-link" onClick={() => onExitAudition()}>{t('返回完整旧版音轨')}</button>}
      </> : <>
        <span>{opActive?.synthesis?.total > 0
          ? t('正在收听旧版音轨 · 新版制作中 {done} / {total}', { done: opActive.synthesis.done ?? 0, total: opActive.synthesis.total })
          : t('正在收听旧版音轨')}</span>
      </>}
    </div>}
    {segments.slice(from, current + 3).map((line, index) => {
    const n = from + index
    const selected = n === current
    const isDialogue = line.roleId !== 'narrator'
    const distance = Math.abs(n - current)
    const text = selected ? currentText : partText(chapter, line)
    const role = resolveLineRoleName(chapter, line.roleId)
    const [wordStart, wordEnd] = selected && position.word ? position.word : [position.read, position.read]
    const canMark = Number.isSafeInteger(line.id) && line.id >= 0
    const marked = canMark && Boolean(reviewMarks?.has?.(line.id))
    const playingHere = Boolean(selected && here && s.phase === 'playing')
    const lineEngine = line.engine || chapter.playbackJob?.engine || ''
    const lineEngineLabel = lineEngine ? resolveEngineLabel(lineEngine, engines, { short: true }) : ''
    const anchor = canMark ? {
      partId: line.id,
      jobId: here ? (s.job ?? chapter?.playbackJob?.id ?? null) : (chapter?.playbackJob?.id ?? null),
      start: line.start,
      end: line.end,
      text: line.source ?? line.text ?? '',
      roleId: line.roleId ?? null,
      fingerprint: [line.start ?? '', line.end ?? '', line.source ?? line.text ?? ''].join('\u0001'),
    } : null
    return <div ref={selected ? currentRef : undefined} key={line.id ?? n} className={selected ? 'lv-current-line' : 'lv-context-line'} data-dialogue={isDialogue} data-distance={!selected ? distance : undefined} data-playing={playingHere || undefined} data-review-marked={marked || undefined} style={{ '--lv-role-color': roleColor(line.roleId) }}>
      {selected && <div className="lv-speaking">
        <span className="lv-speaking-who">
          {isDialogue
            ? <span className="lv-speaking-badge"><i className="lv-role-dot"/><strong>{role}</strong></span>
            : <><i className="lv-role-dot"/><strong>{role}</strong></>}
          {playingHere && <span className="lv-mini-wave" aria-hidden="true"><i/><i/><i/><i/></span>}
          {!isDirectedNeutral(line) && <span>· {line.intensity === 2 ? t('强烈 · ') : ''}{t(emotions[line.emotion] ?? '平静')}</span>}
          {line.instruct && <span>· {deliveryLabel(line.instruct)}</span>}
          {lineEngineLabel && <small className="lv-speaking-engine">{lineEngineLabel}</small>}
        </span>
        {(canMark && (onToggleMark || openLineInStudio)) && <span className="lv-speaking-tools">
          {canMark && onToggleMark && <button type="button" className="lv-link lv-mark-btn" aria-pressed={marked} title={t('快捷键 M：标记修改')} onClick={() => void onToggleMark(anchor ?? line.id)}><Icon name="Flag"/>{" " + (marked ? t('已标记') : t('标记修改'))}</button>}
          {canMark && openLineInStudio && <button type="button" className="lv-link" onClick={() => openLineInStudio(anchor ?? line.id)}>{t('去编导台修这句')}</button>}
        </span>}
      </div>}
      <button type="button" className="lv-line-button" onClick={() => onLineClick(line.start)}>
        {selected ? <>
          <span className="lv-read">{text.slice(0, wordStart)}</span>
          {wordEnd > wordStart && <span className="lv-word">{text.slice(wordStart, wordEnd)}</span>}
          <span className="lv-unread">{text.slice(Math.max(wordEnd, position.read))}</span>
        </> : <>
          {isMultiCast && <span className="lv-context-role"><i className="lv-role-dot"/><span>{role}</span></span>}
          <span className="lv-context-text">{text}</span>
        </>}
      </button>
      {selected && <div className="lv-sentence-progress"><i style={{ width: ratio * 100 + '%' }}/></div>}
      {selected && <GapNotice chapter={chapter} part={line} listenFrom={listenFrom} onRetryPart={onRetryPart}/>}
    </div>
  })}</div>
}
