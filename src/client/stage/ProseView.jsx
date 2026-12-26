import { deferText, translate as t } from '../i18n/locale.mjs'
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { sourceLines } from '../../domain/segment.mjs'
import { positionAt } from './readingPosition.mjs'
import { useMarks, useSmoothOffset } from '../player/useMarks.mjs'
import { stripDisplayMarkup } from '../../domain/pronunciation.mjs'

function activeLineAt(lines, position) {
  if (!Number.isFinite(position)) return -1
  let left = 0, right = lines.length
  while (left < right) {
    const middle = (left + right) >>> 1
    if (lines[middle].start <= position) left = middle + 1
    else right = middle
  }
  return left > 0 ? lines[left - 1].id : -1
}

// One paragraph, with the part being spoken marked as a sentence and the part
// of it already spoken drawn darker.
function Paragraph({ line, span }) {
  const text = line.text || ' '
  if (!span) return text
  const end = line.start + line.text.length
  const from = Math.max(span.start, line.start)
  const to = Math.min(span.end, end)
  if (from >= to) return text
  const read = Math.max(from, Math.min(to, span.read))
  const at = value => value - line.start
  return <>
    {line.text.slice(0, at(from))}
    <mark className="lv-prose-sentence"><span className="lv-prose-read">{line.text.slice(at(from), at(read))}</span>{line.text.slice(at(read), at(to))}</mark>
    {line.text.slice(at(to))}
  </>
}

export function ProseView({ chapter, player, notify, onSeek, jumpAnchor, notes, openNotes, reviewMarks, onToggleMark, openLineInStudio, openCasting = null, viewContext = null, onSaveViewContext = null }) {
  const hasCleanSeed = Boolean(chapter?.cleanPreview || chapter?.editorial?.cleaned || chapter?.editorial?.removed?.length)
  const preferredTab = hasCleanSeed ? 'cleaned' : 'reader'
  const validSaved = viewContext && viewContext.proseRev === chapter?.rev
  const [tab, setTab] = useState(() => (validSaved && (viewContext.proseTab === 'reader' || (viewContext.proseTab === 'cleaned' && hasCleanSeed))) ? viewContext.proseTab : preferredTab)
  const [follow, setFollow] = useState(() => (validSaved && typeof viewContext.proseFollow === 'boolean') ? viewContext.proseFollow : true)
  const [page, setPage] = useState(() => (validSaved && Number.isSafeInteger(viewContext.prosePage) && viewContext.prosePage >= 0) ? viewContext.prosePage : 0)
  const [seenChapter, setSeenChapter] = useState(chapter?.id ?? '')
  if ((chapter?.id ?? '') !== seenChapter) {
    setSeenChapter(chapter?.id ?? '')
    setTab((validSaved && (viewContext.proseTab === 'reader' || (viewContext.proseTab === 'cleaned' && hasCleanSeed))) ? viewContext.proseTab : preferredTab)
    setFollow((validSaved && typeof viewContext.proseFollow === 'boolean') ? viewContext.proseFollow : true)
    setPage((validSaved && Number.isSafeInteger(viewContext.prosePage) && viewContext.prosePage >= 0) ? viewContext.prosePage : 0)
  }
  useEffect(() => {
    if (!chapter?.id || !onSaveViewContext) return
    onSaveViewContext({ proseTab: tab, proseFollow: follow, prosePage: page, proseRev: chapter.rev })
  }, [chapter?.id, chapter?.rev, tab, follow, page])
  const linesRef = useRef(null)
  const prevFollowChapterRef = useRef(null)
  const playing = useSyncExternalStore(player.subscribe, player.getSnapshot)
  const preview = chapter?.cleanPreview
  const removed = preview?.removed ?? chapter?.editorial?.removed
  const hasClean = Boolean(preview || chapter?.editorial?.cleaned || removed?.length)
  const cleaned = tab === 'cleaned' && hasClean
  const original = chapter?.text
  const lines = useMemo(() => original ? sourceLines(original) : [], [original])
  const visible = useMemo(() => {
    if (!cleaned || !removed?.length) return lines
    const hidden = new Set(removed)
    return lines.filter(line => !hidden.has(line.id))
  }, [lines, cleaned, removed])
  const here = playing.chapter === chapter?.id && (playing.phase !== 'idle' || playing.offset > 0 || playing.n > 0)
  const part = here ? playing.segments[playing.n] : undefined
  const offset = useSmoothOffset(playing, here)
  // A voice-only revision keeps the same words at the same offsets, so following
  // can stay. Anything else (including an unknown reason) still treats the old
  // audio as unaligned with the text.
  const stale = here && Boolean(playing.stale ?? chapter?.playbackStale) && chapter?.staleReason === 'text'
  const marks = useMarks(here && !stale ? playing.job : null, playing.n, part?.ready, playing.segments[playing.n + 1]?.ready)
  let span = null
  if (part && !stale && Number.isFinite(part.start) && Number.isFinite(part.end) && part.end > part.start) {
    const text = stripDisplayMarkup(part.text ?? original.slice(part.start, part.end))
    const cleanSource = typeof part.source === 'string' ? stripDisplayMarkup(part.source) : null
    const sameWords = cleanSource === null || cleanSource.replace(/\s+/gu, '') === String(text).replace(/\s+/gu, '')
    const { read } = positionAt(text, offset, part.seconds, marks)
    const readAt = sameWords && text.length ? part.start + Math.round(read / text.length * (part.end - part.start)) : part.end
    span = { start: part.start, end: part.end, read: readAt }
  }
  const active = activeLineAt(lines, part?.start)
  const index = useMemo(() => active < 0 ? -1 : visible.findIndex(line => line.id === active), [visible, active])
  const jumpTarget = jumpAnchor && chapter?.id === jumpAnchor.chapter ? activeLineAt(lines, jumpAnchor.start) : -1
  const max = Math.max(0, Math.ceil(visible.length / 160) - 1)
  const shown = follow && index >= 0 ? Math.floor(index / 160) : Math.min(page, max)
  const notedLines = useMemo(() => {
    const map = new Map()
    if (!Array.isArray(notes) || !notes.length || !lines.length) return map
    for (const note of notes) {
      const id = activeLineAt(lines, note.charOffset)
      if (id >= 0) map.set(id, (map.get(id) ?? 0) + 1)
    }
    return map
  }, [notes, lines])
  const pauseFollow = () => {
    if (!follow) return
    setFollow(false)
    setPage(shown)
  }
  const lineParts = useMemo(() => {
    const map = new Map()
    const media = chapter?.media ?? []
    if (!media.length || !lines.length) return map
    for (const line of lines) {
      const end = line.start + line.text.length
      const hit = media.find(item => Number.isSafeInteger(item?.id) && Number.isFinite(item.start) && Number.isFinite(item.end)
        && item.start < end && item.end > line.start)
      if (hit) map.set(line.id, hit.id)
    }
    return map
  }, [chapter?.media, lines])

  useEffect(() => {
    if (jumpTarget < 0) return
    const visiblePos = visible.findIndex(line => line.id === jumpTarget)
    const targetList = visiblePos >= 0 ? visible : lines
    const targetPos = visiblePos >= 0 ? visiblePos : lines.findIndex(line => line.id === jumpTarget)
    if (visiblePos < 0 && cleaned) setTab('reader')
    if (targetPos >= 0) {
      setFollow(false)
      setPage(Math.floor(targetPos / 160))
    }
    void targetList
  }, [jumpAnchor?.key, chapter?.id])
  useEffect(() => {
    if (jumpTarget < 0) return
    const frame = requestAnimationFrame?.(() => {
      linesRef.current?.querySelector('[data-jump-target="true"]')?.scrollIntoView?.({ block: 'center' })
    })
    return () => { if (frame !== undefined) cancelAnimationFrame?.(frame) }
  }, [jumpAnchor?.key, shown, tab])
  useEffect(() => {
    const sameChapter = prevFollowChapterRef.current === (chapter?.id ?? null)
    prevFollowChapterRef.current = chapter?.id ?? null
    if (follow && index >= 0) {
      const reduced = Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)
      linesRef.current?.querySelector('[aria-current=true]')?.scrollIntoView?.({
        block: 'center',
        behavior: sameChapter && !reduced ? 'smooth' : 'auto',
      })
    }
  }, [index, follow, tab, chapter?.id])
  useEffect(() => {
    if (tab === 'cleaned' && !hasClean) { setTab('reader'); notify(deferText(() => t('清洗预览已结束，已返回原文。'))) }
  }, [tab, hasClean])

  const hasAudio = Boolean(chapter?.media?.some(part => part.ready))

  if (!chapter) return null

  return <section className="lv-reader">
    {(hasClean || hasAudio) && <div className="lv-prose-toolbar lv-reading-width">
      {hasClean && <nav className="lv-segmented" aria-label={t("章节视图")}>{[['reader', t('原文')], ['cleaned', t('清洗后正文')]].map(([id, label]) =>
        <button key={id} aria-pressed={tab === id} onClick={() => { setTab(id); setPage(0) }}>{label}</button>)}</nav>}
      {hasAudio && <label className="lv-check"><input type="checkbox" checked={follow} onChange={e => setFollow(e.target.checked)}/>{" " + t("跟随朗读")}</label>}
      {hasAudio && !follow && <button type="button" className="lv-subtle" onClick={() => setFollow(true)}>{t('恢复跟随')}</button>}
    </div>}
    <div className="lv-reading-width">
      {stale && <p className="lv-prose-stale" role="status">{t("正文已修改，旧音频的位置可能对不上；更新音频后可逐句跟随。")}</p>}
      {cleaned && <div className="lv-heading lv-cleaned-result"><small>{preview ? t('本次清洗预览') : t('已保存的清洗结果')}{" " + t("· 移除") + " "}{removed?.length ?? 0}{" " + t("行")}</small>
        <button onClick={() => void navigator.clipboard.writeText(visible.map(line => line.text).join('\n'))
          .then(() => notify(deferText(() => t('已复制清洗后正文'))), () => notify(deferText(() => t('无法访问剪贴板，可以手动复制。'))))}>{t("复制正文")}</button></div>}
      <article className="lv-prose" ref={linesRef} aria-label={cleaned ? t('清洗后的小说正文') : t('小说原文')}
        onWheel={pauseFollow} onTouchMove={pauseFollow}
        onKeyDown={event => { if (['PageDown', 'PageUp', 'Home', 'End', 'ArrowDown', 'ArrowUp'].includes(event.key)) pauseFollow() }}>
        {visible.slice(shown * 160, (shown + 1) * 160).map(line => {
          const noteCount = notedLines.get(line.id) ?? 0
          const partId = lineParts.get(line.id)
          const marked = partId != null && Boolean(reviewMarks?.has?.(partId))
          return <p key={line.id} aria-current={active === line.id ? 'true' : undefined} data-jump-target={jumpTarget === line.id ? 'true' : undefined}
            data-has-note={noteCount > 0 ? 'true' : undefined}
            data-review-marked={marked ? 'true' : undefined}
            role={onSeek ? 'button' : undefined} tabIndex={onSeek ? 0 : undefined} aria-label={onSeek ? t('从这一行播放') : undefined}
            onClick={onSeek ? () => {
              // Selecting text to copy ends with a click too; that must not start playback or synthesis.
              if (typeof window !== 'undefined' && window.getSelection?.()?.isCollapsed === false) return
              onSeek(line.start)
            } : undefined}
            onKeyDown={onSeek ? event => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              onSeek(line.start)
            } : undefined}><Paragraph line={line} span={span}/>{noteCount > 0 && openNotes && <button type="button" className="lv-link"
              aria-label={t("查看这句的 {count} 条批注", { count: noteCount })}
              onClick={e => { e.stopPropagation(); openNotes({ book: chapter.book, bookTitle: chapter.bookTitle }) }}>{` · ✎${noteCount}`}</button>}{partId != null && (marked || active === line.id) && <>
              {onToggleMark && <button type="button" className="lv-link lv-mark-btn" aria-pressed={marked}
                onClick={e => {
                  e.stopPropagation()
                  void onToggleMark({ lineId: partId, rev: chapter.rev, start: line.start, end: line.end, text: line.text })
                }}>{marked ? ' · ⚑ ' + t('已标记') : ' · ' + t('标记修改')}</button>}
              {openLineInStudio && <button type="button" className="lv-link"
                onClick={e => {
                  e.stopPropagation()
                  openLineInStudio({
                    chapterId: chapter.id,
                    lineId: partId,
                    rev: chapter.rev,
                    start: line.start,
                    end: line.end,
                    text: line.text,
                  })
                }}>{' · ' + t('去编导台修这句')}</button>}
            </>}</p>
        })}
      </article>
      {max > 0 && <div className="lv-heading lv-page-nav"><button disabled={shown === 0} onClick={() => { setFollow(false); setPage(shown - 1) }}>{t("前一页正文")}</button>
        <small>{shown + 1} / {max + 1}</small><button disabled={shown === max} onClick={() => { setFollow(false); setPage(shown + 1) }}>{t("后一页正文")}</button></div>}
    </div>
  </section>
}
