import { translate as t } from '../i18n/locale.mjs'
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ImmersiveLines } from './ImmersiveLines.jsx'
import { ProseView } from './ProseView.jsx'
import { EmptyStage } from './EmptyStage.jsx'
import { MODE_NAMES, ProductionBar } from './ProductionBar.jsx'
import { ProductionLive } from './ProductionLive.jsx'
import { ProseChrome } from './ProseChrome.jsx'
import { pauseNoticeKey } from '../workbench/pauseNotice.mjs'
import { notePackOpened } from '../workbench/packLink.mjs'
export function StageScene({ w, player, immersive, setImmersive, navigate, listenFrom, seekPlayback, interactLiveBlock, onRetryPart, auditionOperationId = null, onExitAudition = null, create, openImport, books, openBook, openLibrary, openStudio, hasUnsavedStudioDraft = false, openGuide, openNotes, openLineInStudio, instantConfirm, uploading, uploadState, cancelUpload, onConfirmInstant, onInstantEdge, onConnectLaivox, onDismissInstant }) {
  const chapter=w.chapter
  const s = useSyncExternalStore(player.subscribe, player.getSnapshot)
  useEffect(() => {
    if (w.jumpAnchor && chapter?.id === w.jumpAnchor.chapter && immersive) setImmersive(false)
  }, [w.jumpAnchor?.key, chapter?.id])
  const hasAudio = Boolean(chapter?.media?.some(part => part.ready))
  const emptyActive = Boolean(chapter?.operation && ['queued', 'running', 'paused'].includes(chapter.operation.state))
  const opId = chapter?.operation?.id ?? null
  const isSessionOp = Boolean(opId && w.sessionActiveJobId && opId === w.sessionActiveJobId && ['queued', 'running', 'paused'].includes(chapter?.operation?.state))
  const savedStage = chapter?.id ? w.getStageView?.(chapter.id) : null
  const [liveOpen, setLiveOpen] = useState(() => (typeof savedStage?.liveOpen === 'boolean' ? savedStage.liveOpen : !hasAudio))
  const manualCollapseRef = useRef(Boolean(savedStage?.manualCollapsed))
  useEffect(() => {
    const remembered = chapter?.id ? w.getStageView?.(chapter.id) : null
    if (remembered && typeof remembered.liveOpen === 'boolean') {
      manualCollapseRef.current = Boolean(remembered.manualCollapsed)
      setLiveOpen(remembered.liveOpen)
      return
    }
    manualCollapseRef.current = false
    setLiveOpen(!hasAudio || isSessionOp)
  }, [chapter?.id, opId])
  const opPausedErr = chapter?.operation?.state === 'paused' && Boolean(chapter?.operation?.error)
  useEffect(() => {
    if (!hasAudio || opPausedErr) {
      manualCollapseRef.current = false
      setLiveOpen(true)
    } else if (!manualCollapseRef.current && isSessionOp) setLiveOpen(true)
  }, [hasAudio, isSessionOp, opPausedErr])
  if (w.booting && !chapter) return <section role="status">{t("正在打开章节…")}</section>
  // The kicker describes the audio being heard, not the next production.
  const heard = t(MODE_NAMES[chapter?.playbackJob?.mode])
  // Browsing another chapter while one plays: offer the way back.
  // With some audio already playable the production sheet folds into a strip.
  const showingEmptyStage = !chapter || (!chapter.media?.length && !emptyActive)
  const needsPauseAction = Boolean(chapter?.operation && pauseNoticeKey(chapter.operation))
  const elsewhere = s.chapter && chapter && s.chapter !== chapter.id && s.segments.length > 0 && ['playing', 'buffering', 'paused'].includes(s.phase)
  const prose = Boolean(chapter) && !immersive
  const immersiveStage = Boolean(chapter && hasAudio && !emptyActive && immersive && !liveOpen)
  return <section className="lv-stage" data-prose={prose ? 'true' : undefined} data-immersive-stage={immersiveStage ? 'true' : undefined}>
    {elsewhere && <button type="button" className="lv-now-playing" onClick={() => navigate(s.chapter)}>
      <i aria-hidden="true"/><span>{t("正在播放：")}{s.title || t('另一章')}</span><strong>{t("回到正在播放")}</strong></button>}
    {hasUnsavedStudioDraft && openStudio && <div className="lv-studio-hint" role="status">
      <span>{t('编导台有未保存修改')}</span>
      <button type="button" className="lv-link" onClick={() => openStudio()}>{t('返回继续')}</button>
    </div>}
    <ProseChrome enabled={prose} forceOpen={needsPauseAction || isSessionOp}>
      {chapter && <header className="lv-stage-head"><div><small className="lv-kicker">{[chapter.isSnippet ? t('对话片段') : chapter.bookTitle, chapter.isSnippet ? null : t("第 {v1} 章", { v1: chapter.ordinal }), heard].filter(Boolean).join(' · ')}</small><h1>{chapter.title}</h1></div>
        {chapter.media?.length > 0 && <div className="lv-segmented"><button aria-pressed={immersive} onClick={()=>setImmersive(true)}>{t("沉浸")}</button><button aria-pressed={!immersive} onClick={()=>setImmersive(false)}>{t("全文")}</button></div>}</header>}
      {!showingEmptyStage && <ProductionBar w={w} compactInListen={hasAudio} hasExternalLive={Boolean(chapter?.operation?.live && liveOpen)} openStudio={() => {
        const snap = player.getSnapshot()
        const seg = snap.chapter === chapter?.id ? snap.segments?.[snap.n] : null
        if (seg && openLineInStudio) {
          openLineInStudio({ chapterId: chapter.id, lineId: seg.id, rev: chapter.rev, start: seg.start, end: seg.end, text: seg.source ?? seg.text ?? '' })
        } else {
          openStudio?.()
        }
      }}/>}
    </ProseChrome>
    {chapter?.operation?.live && <ProductionLive key={chapter.operation.id} chapter={chapter} operation={chapter.operation} player={player}
      collapsible={hasAudio} open={liveOpen} onToggleOpen={() => setLiveOpen(prev => { const next = !prev; manualCollapseRef.current = !next; if (chapter?.id) w.saveStageView?.(chapter.id, { liveOpen: next, manualCollapsed: !next }); return next })}
      listenFrom={listenFrom} onInteractBlock={interactLiveBlock} auditionOperationId={auditionOperationId} onExitAudition={onExitAudition} packPage={w.packLink || w.keyInfo?.packPage} onPreparePack={() => void w.preparePackLink?.()}
      onOpenDay={() => void w.openUsageDayAction()} onOpenSettings={() => w.setPanel('production')} onOpenRoles={() => w.setPanel('roles')}
      onSwitchEditorialLocal={() => void (async () => {
        if (chapter?.book && typeof w.saveBookPreferences === 'function') {
          await w.saveBookPreferences(chapter.book, { editorialProvider: 'builtin' })
        }
        await w.generate?.('generate', false, '', { editorialProvider: 'builtin' })
      })()}/>}
    {instantConfirm && chapter && instantConfirm.chapterId === chapter.id && !hasAudio && !emptyActive && <div className="lv-instant-confirm" role="region" aria-label={t('确认开始朗读')}>
      <span>{instantConfirm.mode === 'need_key'
        ? t('当前默认配音为 LaiVox，连接后即可开始朗读第 1 章。')
        : instantConfirm.mode === 'need_synth_quota'
          ? t('当前账号暂无 LaiVox 朗读时长；可先用 Edge 立即收听，或购买朗读时长包（¥5 起）体验 LaiVox 拟人情绪演绎。')
          : t('即将使用「{engine}」单人朗读第 1 章（{note}）', {
            engine: instantConfirm.engineLabel,
            note: instantConfirm.clean ? t('含 AI 清洗，将消耗对应额度') : t('将消耗对应配音额度'),
          })}</span>
      <div className="lv-inline">
        {instantConfirm.mode === 'need_key'
          ? <button type="button" className="lv-primary" disabled={w.busy} onClick={onConnectLaivox}>{t('连接 LaiVox')}</button>
          : instantConfirm.mode === 'need_synth_quota'
            ? <>
                <button type="button" className="lv-primary" disabled={w.busy} onClick={onInstantEdge}>{t('用 Edge 立即朗读')}</button>
                {(w.packLink || w.keyInfo?.packPage) && w.keyInfo?.capabilities?.features?.pack !== false && (
                  <a href={w.packLink || w.keyInfo.packPage} target="_blank" rel="noopener noreferrer"
                    onPointerEnter={() => void w.preparePackLink?.()} onFocus={() => void w.preparePackLink?.()} onClick={() => notePackOpened()}>
                    {t('购买朗读时长包（¥5 起）↗')}
                  </a>
                )}
              </>
            : <button type="button" className="lv-primary" disabled={w.busy} onClick={onConfirmInstant}>{t('立即开始朗读')}</button>}
        {instantConfirm.mode !== 'need_synth_quota' && <button type="button" disabled={w.busy} onClick={onInstantEdge}>{t('改用 Edge 朗读')}</button>}
        <button type="button" className="lv-subtle" onClick={onDismissInstant}>{t('暂不开始')}</button>
      </div>
    </div>}
    {!chapter ? <EmptyStage w={w} create={create} openImport={openImport} books={books} openBook={openBook} openLibrary={openLibrary} openGuide={openGuide} uploading={uploading} uploadState={uploadState} cancelUpload={cancelUpload}/> : !chapter.media?.length ? <>
      {!emptyActive && <EmptyStage w={w} create={create} openImport={openImport} openStudio={openStudio} openGuide={openGuide} uploading={uploading} uploadState={uploadState} cancelUpload={cancelUpload}/>}
      <ProseView chapter={chapter} player={player} draft={w.draft} busy={w.busy} notify={w.flashNotice} navigate={navigate} onSeek={seekPlayback ?? listenFrom} jumpAnchor={w.jumpAnchor} notes={w.chapterNotes} openNotes={openNotes} reviewMarks={w.reviewMarks} onToggleMark={w.toggleReviewMark} openLineInStudio={openLineInStudio}/>
    </> : immersive
      ? <ImmersiveLines chapter={chapter} player={player} engines={w.engines} listenFrom={listenFrom} seekPlayback={seekPlayback} onRetryPart={onRetryPart} auditionOperationId={auditionOperationId} onExitAudition={onExitAudition} notify={w.flashNotice} reviewMarks={w.reviewMarks} onToggleMark={w.toggleReviewMark} openLineInStudio={openLineInStudio}/>
      : <ProseView chapter={chapter} player={player} draft={w.draft} busy={w.busy} notify={w.flashNotice} navigate={navigate} onSeek={seekPlayback ?? listenFrom} jumpAnchor={w.jumpAnchor} notes={w.chapterNotes} openNotes={openNotes} reviewMarks={w.reviewMarks} onToggleMark={w.toggleReviewMark} openLineInStudio={openLineInStudio}/>}
  </section>
}
