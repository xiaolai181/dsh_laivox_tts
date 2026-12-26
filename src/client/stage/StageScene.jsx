import { deferText, translate as t } from '../i18n/locale.mjs'
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { explain } from '../api.mjs'
import { ImmersiveLines } from './ImmersiveLines.jsx'
import { ProseView } from './ProseView.jsx'
import { EmptyStage } from './EmptyStage.jsx'
import { ScriptReadyStage } from './ScriptReadyStage.jsx'
import { CandidateReadyBar } from './CandidateReadyBar.jsx'
import { MODE_NAMES, ProductionBar } from './ProductionBar.jsx'
import { ProductionLive } from './ProductionLive.jsx'
import { ProseChrome } from './ProseChrome.jsx'
import { resolveLiveState } from './liveLifecycle.mjs'
import { deriveStagePhase, resolveZeroReadyRecovery } from '../workbench/productionView.mjs'
import { hasKnownSynthQuotaBlock } from '../workbench/laivoxCapabilities.mjs'
import { resolveChapterEffectiveEngines } from '../../domain/role-voice-resolve.mjs'
import { deriveVersionStatus } from '../workbench/versionStatus.mjs'
import { decideTrack } from '../workbench/trackArbiter.mjs'
import { pauseNoticeKey } from '../workbench/pauseNotice.mjs'
import { notePackOpened } from '../workbench/packLink.mjs'

export function StageScene({ w, player, immersive, setImmersive, navigate, listenFrom, seekPlayback, interactLiveBlock, onRetryPart, auditionOperationId = null, onExitAudition = null, create, openImport, books, openBook, openLibrary, openStudio, openStudioScript = null, hasUnsavedStudioDraft = false, hasActiveSheet = false, primaryOwner = null, openGuide, openNotes, openLineInStudio, instantConfirm, uploading, uploadState, cancelUpload, onConfirmInstant, onInstantEdge, onConnectLaivox, onDismissInstant, openCasting, openRedo = null }) {
  const chapter = w.chapter
  const s = useSyncExternalStore(player.subscribe, player.getSnapshot)
  useEffect(() => {
    if (w.jumpAnchor && chapter?.id === w.jumpAnchor.chapter && immersive) setImmersive(false)
  }, [w.jumpAnchor?.key, chapter?.id])
  const hasAudio = Boolean(chapter?.media?.some(part => part.ready))
  const hasCompleteAudio = Boolean(chapter?.media?.length > 0 && chapter.media.every(part => part.ready) && !chapter?.playbackJob?.open)
  const emptyActive = Boolean(chapter?.operation && ['queued', 'running', 'paused'].includes(chapter.operation.state))
  const op = chapter?.operation ?? null
  const opId = op?.id ?? null
  const opLive = Boolean(op?.live)
  const isDifferentFromPlayback = Boolean(opId && chapter?.playbackJob?.id && opId !== chapter.playbackJob.id)
  const hasPlayableReady = Boolean(
    hasAudio && (!opId || !chapter?.playbackJob?.id || chapter.playbackJob.id === opId),
  )
  const isPlayingThisChapter = Boolean(s.chapter === chapter?.id && ['playing', 'buffering'].includes(s.phase) && (!opId || s.job === opId))
  const opPausedErr = op?.state === 'paused' && Boolean(op?.error)
  const needsAttention = Boolean(opPausedErr || op?.gaps?.length)

  const savedStage = chapter?.id ? w.getStageView?.(chapter.id) : null
  const resolvedLive = resolveLiveState({
    saved: savedStage,
    opId: opLive ? opId : null,
    hasAudio,
    hasCompleteAudio,
    isDifferentFromPlayback,
    hasPlayableReady,
    isPlayingThisChapter,
    needsAttention,
  })
  const liveOpen = resolvedLive.open
  const [, setLiveTick] = useState(0)
  const [narrowViewport, setNarrowViewport] = useState(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 480px)').matches
      : false
  ))
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const mq = window.matchMedia('(max-width: 480px)')
    const onChange = () => setNarrowViewport(mq.matches)
    onChange()
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange)
      return () => mq.removeEventListener('change', onChange)
    }
    mq.addListener?.(onChange)
    return () => mq.removeListener?.(onChange)
  }, [])
  const stageHeadRef = useRef(null)
  const narrowWaitBtnFocusedRef = useRef(false)
  const narrowWaitingOnAi = Boolean(narrowViewport && opLive && op?.state === 'queued' && op?.waitingOnAi)
    ? op.waitingOnAi
    : null
  const narrowWaitingKey = narrowWaitingOnAi ? `${narrowWaitingOnAi.id}:${narrowWaitingOnAi.runToken}` : ''
  const prevNarrowWaitKeyRef = useRef(narrowWaitingKey)
  useEffect(() => {
    const prevKey = prevNarrowWaitKeyRef.current
    prevNarrowWaitKeyRef.current = narrowWaitingKey
    if (prevKey && !narrowWaitingKey && (narrowWaitBtnFocusedRef.current || document.activeElement === document.body)) {
      narrowWaitBtnFocusedRef.current = false
      const liveHead = document.querySelector('.lv-live-head')
      if (liveHead && typeof liveHead.focus === 'function') liveHead.focus({ preventScroll: true })
      else stageHeadRef.current?.focus?.({ preventScroll: true })
    }
  }, [narrowWaitingKey])

  // 自动折叠/首次告警记入按 chapterId + opId 隔离的视图上下文，避免重复强弹或覆盖用户手动选择
  useEffect(() => {
    if (!chapter?.id || !opLive || !opId) return
    const cur = w.getStageView?.(chapter.id) ?? null
    const changed = cur?.liveOpId !== opId
      || cur?.autoFoldedOpId !== resolvedLive.autoFoldedOpId
      || cur?.autoAlertOpId !== resolvedLive.autoAlertOpId
    if (!changed) return
    w.saveStageView?.(chapter.id, {
      liveOpId: opId,
      liveMode: cur?.liveOpId === opId ? (cur?.liveMode ?? 'auto') : 'auto',
      autoFoldedOpId: resolvedLive.autoFoldedOpId,
      autoAlertOpId: resolvedLive.autoAlertOpId,
    })
  }, [chapter?.id, opId, opLive, resolvedLive.autoFoldedOpId, resolvedLive.autoAlertOpId])

  const handleToggleLiveOpen = () => {
    if (!chapter?.id || !opId) return
    const nextOpen = !liveOpen
    w.saveStageView?.(chapter.id, {
      liveOpId: opId,
      liveMode: nextOpen ? 'open' : 'closed',
      autoFoldedOpId: resolvedLive.autoFoldedOpId,
      autoAlertOpId: resolvedLive.autoAlertOpId,
    })
    setLiveTick(v => v + 1)
  }

  // 完成态平滑缓冲：任务从活跃转为 completed 时短暂保留紧凑结果条，避免区块瞬间卸载跳动
  const prevOpRef = useRef(null)
  const [completeBanner, setCompleteBanner] = useState(null)
  useEffect(() => {
    const prev = prevOpRef.current
    if (
      prev
      && chapter?.id === prev.chapterId
      && prev.opId
      && (prev.state === 'queued' || prev.state === 'running' || prev.state === 'paused')
      && op?.id === prev.opId
      && op?.state === 'completed'
    ) {
      const isCastOnly = op.purpose === 'cast'
      const completedOnOtherTrack = Boolean(chapter?.playbackJob?.id && chapter.playbackJob.id !== op.id)
      if (!isCastOnly && !completedOnOtherTrack) {
        setCompleteBanner({
          chapterId: chapter.id,
          opId: op.id,
          kind: 'generate',
          text: t('本章音频已全部就绪'),
        })
      }
    } else if (prev && prev.chapterId !== chapter?.id) {
      setCompleteBanner(null)
    }
    prevOpRef.current = chapter?.id && opId ? { chapterId: chapter.id, opId, state: op.state, purpose: op.purpose } : null
  }, [chapter?.id, opId, op?.state, op?.purpose])

  useEffect(() => {
    if (!completeBanner) return undefined
    const timer = setTimeout(() => setCompleteBanner(null), 3500)
    return () => clearTimeout(timer)
  }, [completeBanner?.opId])

  if (w.booting && !chapter) return <section role="status">{t("正在打开章节…")}</section>
  const heard = t(MODE_NAMES[chapter?.playbackJob?.mode])
  const castReviewOpen = Boolean(w.castReviewState?.open && w.castReviewState?.chapterId === chapter?.id)
  const stagePhase = deriveStagePhase(chapter, { mode: w.options?.mode, castReviewOpen })
  const showingEmptyStage = stagePhase === 'idle' || stagePhase === 'none'
  const isScriptReadyPhase = stagePhase === 'review_pending' || stagePhase === 'script_ready'
  const listenTarget = chapter?.id ? w.getListenTarget?.(chapter.id) : null
  const listenPolicy = chapter?.id ? w.getListenPolicy?.(chapter.id) : null
  const versionStatus = deriveVersionStatus({ chapter, snapshot: s, listenTarget })
  const effectiveEngines = chapter ? resolveChapterEffectiveEngines({
    chapter,
    mode: w.options?.mode === 'multi' ? 'multi' : 'reading',
    defaultEngine: w.options?.engine ?? 'edge',
    engines: w.engines ?? [],
  }) : []
  const keyMissing = Boolean(w.keyInfo?.configured === false && effectiveEngines.includes('laivox'))
  const synthQuotaBlocked = Boolean(effectiveEngines.includes('laivox') && hasKnownSynthQuotaBlock(w.keyInfo))
  const zeroReadyRecovery = !hasAudio && !emptyActive && !isScriptReadyPhase
    ? resolveZeroReadyRecovery(chapter, { keyMissing, synthQuotaBlocked, mode: w.options?.mode === 'multi' ? 'multi' : 'reading' })
    : null
  const attentionItems = Array.isArray(w.pendingAttention) ? w.pendingAttention : []
  const oldRevForLive = listenTarget?.oldRev ?? chapter?.playbackJob?.rev ?? null
  const trackDecision = chapter?.id && opLive
    ? decideTrack({ chapterId: chapter.id, value: chapter, snapshot: s, listenTarget, policy: listenPolicy })
    : null
  const liveWaitReason = trackDecision?.waitReason === 'rev_mismatch' || trackDecision?.waitReason === 'no_common_boundary'
    ? trackDecision.waitReason
    : (listenPolicy?.mode === 'background' && opLive && op?.rev != null && oldRevForLive != null && op.rev !== oldRevForLive ? 'rev_mismatch' : null)
  const hasCandidateBar = Boolean(chapter?.editorialCandidateSummary && !emptyActive)
  const effectiveOwner = primaryOwner ?? ((hasActiveSheet || hasCandidateBar) ? 'sheet' : 'stage')
  const activeCont = chapter?.id ? w.getContinuation?.(chapter.id) : null
  const candidateReviewPending = Boolean(
    hasCandidateBar
    && (
      activeCont?.phase === 'reviewing_cast'
      || (w.castReviewState?.chapterId === chapter?.id
        && w.castReviewState?.candidateVersionId === chapter?.editorialCandidateSummary?.versionId
        && w.castReviewState?.replacementAdopt === true)
    ),
  )
  const showPendingContReviewBar = Boolean(hasAudio && !emptyActive && !hasCandidateBar && activeCont?.phase === 'reviewing_cast' && !hasActiveSheet)
  const contReviewOwnsPrimary = Boolean(showPendingContReviewBar && effectiveOwner === 'stage')
  const demotePrimary = Boolean((effectiveOwner !== 'stage' && !(effectiveOwner === 'active-op' && !opLive)) || contReviewOwnsPrimary)
  const candidateDemotePrimary = effectiveOwner !== 'candidate'
  const emptyDemotePrimary = effectiveOwner !== 'stage'
  const overlayDemotePrimary = !contReviewOwnsPrimary
  const zeroRecoveryDemotePrimary = effectiveOwner !== 'stage'
  const liveDemotePrimary = effectiveOwner !== 'active-op'
  const instantPrimaryClass = effectiveOwner === 'task' ? 'lv-primary' : 'lv-subtle'
  const needsPauseAction = Boolean(chapter?.operation && pauseNoticeKey(chapter.operation))
  const elsewhere = s.chapter && chapter && s.chapter !== chapter.id && s.segments.length > 0 && ['playing', 'buffering', 'paused'].includes(s.phase)
  const prose = Boolean(chapter) && !immersive
  const immersiveStage = Boolean(chapter && hasAudio && immersive && !liveOpen)
  const opPending = opId ? w.actions?.get?.(opId) : null

  const handleOpenRoleVoice = roleId => {
    if (!openCasting || !chapter) return
    const isKnown = roleId === 'narrator' || Boolean(chapter.roles?.some(r => r?.id === roleId))
    if (!isKnown) {
      w.flashNotice?.(deferText(() => t('原角色已调整，请在配音阵容中选择对应角色')))
      openCasting({ mode: 'multi', purpose: 'adjust', autoFocus: true })
      return
    }
    openCasting({ mode: 'multi', purpose: 'adjust', roleId, autoFocus: true })
  }

  return <section className="lv-stage" data-prose={prose ? 'true' : undefined} data-immersive-stage={immersiveStage ? 'true' : undefined}>
    {narrowWaitingOnAi && (() => {
      const stageLabel = narrowWaitingOnAi.stage === 'cleaning'
        ? t('AI 清洗')
        : narrowWaitingOnAi.stage === 'metadata'
          ? t('云端角色建档')
          : narrowWaitingOnAi.stage === 'scripting'
            ? (narrowWaitingOnAi.editorialProvider === 'laivox-cloud' ? t('云端精编') : t('AI 编剧'))
            : t('处理阶段')
      const fullTitle = narrowWaitingOnAi.title || t('上一章任务')
      const fullDesc = t('正在等待《{title}》当前{stage}结束，本章已排队。', { title: fullTitle, stage: stageLabel })
      const cancellingThis = Boolean(narrowWaitingKey && w.cancellingWaitKey === narrowWaitingKey)
      return <div className="lv-live-alert lv-stage-waiting-compact" role="status" data-waiting-ai="true" aria-label={fullDesc}>
        <div className="lv-live-alert-body lv-stage-waiting-body">
          <span className="lv-stage-waiting-title" title={fullDesc}>{fullDesc}</span>
        </div>
        {typeof w.cancelWaitingAi === 'function' && <div className="lv-inline">
          <button type="button" className="lv-subtle" disabled={cancellingThis}
            onFocus={() => { narrowWaitBtnFocusedRef.current = true }}
            onBlur={() => { narrowWaitBtnFocusedRef.current = false }}
            onClick={() => void w.cancelWaitingAi(narrowWaitingOnAi)}>
            {cancellingThis ? t('正在取消…') : t('取消旧 AI 并立即开始')}
          </button>
        </div>}
      </div>
    })()}
    {elsewhere && <button type="button" className="lv-now-playing" onClick={() => navigate(s.chapter)}>
      <i aria-hidden="true"/><span>{t("正在播放：")}{s.title || t('另一章')}</span><strong>{t("回到正在播放")}</strong></button>}
    {hasUnsavedStudioDraft && openStudio && <div className="lv-studio-hint" role="status">
      <span>{t('编导台有未保存修改')}</span>
      <button type="button" className="lv-link" onClick={() => openStudio()}>{t('返回继续')}</button>
    </div>}
    {attentionItems.map(item => <div key={item.key} className="lv-studio-hint lv-attention-bar" role="status">
      <span>{item.kind === 'book'
        ? t('《{name}》角色修改待处理', { name: item.chapterTitle || t('本书') })
        : t('《{name}》修改待处理', { name: item.chapterTitle || t('章节') })}</span>
      <div className="lv-inline">
        <button type="button" className="lv-link" onClick={() => {
          const tab = item.kind === 'book' ? 'roles' : undefined
          if (item.chapterId && item.chapterId !== chapter?.id) {
            void Promise.resolve(navigate?.(item.chapterId)).then(() => openStudio?.(tab))
          } else {
            openStudio?.(tab)
          }
        }}>{t('去处理')}</button>
        {typeof w.dismissPendingAttention === 'function' && <button type="button" className="lv-subtle" onClick={() => w.dismissPendingAttention(item.key)}>{t('忽略')}</button>}
      </div>
    </div>)}
    <ProseChrome enabled={prose} forceOpen={needsPauseAction} showRail={Boolean(prose && hasAudio && !showingEmptyStage && !isScriptReadyPhase && !opLive)}>
      {chapter && <header ref={stageHeadRef} tabIndex={-1} className="lv-stage-head"><div><small className="lv-kicker">{[chapter.isSnippet ? t('对话片段') : chapter.bookTitle, chapter.isSnippet ? null : t("第 {v1} 章", { v1: chapter.ordinal }), heard].filter(Boolean).join(' · ')}</small><h1>{chapter.title}</h1></div>
        {hasAudio && <div className="lv-segmented"><button aria-pressed={immersive} onClick={() => setImmersive(true)}>{t("沉浸")}</button><button aria-pressed={!immersive} onClick={() => setImmersive(false)}>{t("全文")}</button></div>}</header>}
      {!showingEmptyStage && !isScriptReadyPhase && <ProductionBar w={w} compactInListen={hasAudio} hasExternalLive={opLive} demotePrimary={demotePrimary} openCasting={openCasting} openRedo={openRedo} openStudio={() => {
        const snap = player.getSnapshot()
        const seg = snap.chapter === chapter?.id ? snap.segments?.[snap.n] : null
        if (seg && openLineInStudio) {
          openLineInStudio({ chapterId: chapter.id, lineId: seg.id, rev: chapter.rev, start: seg.start, end: seg.end, text: seg.source ?? seg.text ?? '' })
        } else {
          openStudio?.()
        }
      }}/>}
    </ProseChrome>
    {showPendingContReviewBar && openRedo && <div className="lv-studio-hint" role="status">
      <span>{t('新剧本已就绪，正在等待核对配音阵容后开始合成')}</span>
      <button type="button" className={overlayDemotePrimary ? 'lv-subtle' : 'lv-primary'} disabled={w.busy} onClick={() => openRedo({
        view: 'casting',
        ctx: {
          bookId: chapter.book,
          bookTitle: chapter.bookTitle,
          chapterId: chapter.id,
          mode: 'multi',
          purpose: 'review',
          roleId: null,
          autoFocus: true,
          token: Date.now(),
        },
      })}>{t('继续核对音色')}</button>
    </div>}
    {chapter?.editorialCandidateSummary && !emptyActive && <CandidateReadyBar
      chapter={chapter}
      busy={w.busy}
      demotePrimary={candidateDemotePrimary}
      reviewPending={candidateReviewPending}
      onAdopt={versionId => void (async () => {
        const res = typeof w.adoptCandidateAndUpdate === 'function'
          ? await w.adoptCandidateAndUpdate(versionId)
          : await w.candidateAction?.('adopt', versionId ? { versionId } : {})
        if (res?.baseModified || res?.needsRoleResolution || res?.reason === 'CANDIDATE_BASE_MODIFIED') {
          w.flashNotice?.(deferText(() => t('候选与现行剧本存在冲突，请先在编导台对比处理')))
          ;(openStudioScript ?? openStudio)?.()
        } else if (res?.ok === false && res?.rolledBack && res?.reason !== 'cancelled' && res?.reason !== 'stale' && res?.reason !== 'review_required') {
          w.flashNotice?.(deferText(() => (res.error
            ? `${t('未能提交，原音频已保留')} · ${explain(res.error)}`
            : t('未能提交，原音频已保留'))))
        }
      })()}
      onCompare={() => (openStudioScript ?? openStudio)?.()}
      onDiscard={versionId => void w.candidateAction?.('discard', versionId ? { versionId } : {})}
    />}
    {opLive && <ProductionLive key={op.id} chapter={chapter} operation={op} player={player}
      collapsible={true} open={liveOpen} onToggleOpen={handleToggleLiveOpen}
      demotePrimary={liveDemotePrimary}
      hideWaitingOnAi={Boolean(narrowWaitingOnAi)}
      hasOldTrack={Boolean((hasAudio && isDifferentFromPlayback) || listenTarget?.oldJobId)}
      versionStatus={versionStatus}
      waitReason={liveWaitReason}
      onListenNew={w.listenNewVersion ? opts => void w.listenNewVersion(opts) : null}
      onReturnOld={w.returnToOldVersion ? () => void w.returnToOldVersion() : null}
      listenIntent={w.listenIntent} onToggleAutoPlay={w.toggleAutoPlayOnReady}
      actionPending={opPending}
      onPauseJob={op.state === 'running' || op.state === 'queued' ? () => void w.jobAction(op.id, 'pause') : null}
      onResumeJob={op.state === 'paused' ? () => void w.jobAction(op.id, 'resume') : null}
      onCancelWaitingAi={w.cancelWaitingAi}
      cancellingWaitKey={w.cancellingWaitKey}
      listenFrom={listenFrom} onInteractBlock={interactLiveBlock} auditionOperationId={auditionOperationId} onExitAudition={onExitAudition} packPage={w.packLink || w.keyInfo?.packPage} onPreparePack={() => void w.preparePackLink?.()}
      onOpenDay={() => void w.openUsageDayAction()} onOpenSettings={() => w.setPanel('production')} onOpenRoles={() => openCasting ? openCasting({ mode: 'multi', purpose: 'adjust', autoFocus: true }) : w.setPanel('roles')}
      onOpenRoleVoice={openCasting ? handleOpenRoleVoice : null}
      onSwitchEditorialLocal={() => void (async () => {
        if (chapter?.book && typeof w.saveBookPreferences === 'function') {
          await w.saveBookPreferences(chapter.book, { editorialProvider: 'builtin' })
        }
        await w.generate?.('generate', false, '', { editorialProvider: 'builtin' })
      })()}/>}
    {!opLive && completeBanner && completeBanner.chapterId === chapter?.id && <div className="lv-live-complete-banner" role="status">
      <span>{completeBanner.text}</span>
      <div className="lv-inline">
        <button type="button" className="lv-subtle" onClick={() => setCompleteBanner(null)}>{t('知道了')}</button>
      </div>
    </div>}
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
          ? <button type="button" className={instantPrimaryClass} disabled={w.busy} onClick={onConnectLaivox}>{t('连接 LaiVox')}</button>
          : instantConfirm.mode === 'need_synth_quota'
            ? <>
                <button type="button" className={instantPrimaryClass} disabled={w.busy} onClick={onInstantEdge}>{t('用 Edge 立即朗读')}</button>
                {(w.packLink || w.keyInfo?.packPage) && w.keyInfo?.capabilities?.features?.pack !== false && (
                  <a href={w.packLink || w.keyInfo.packPage} target="_blank" rel="noopener noreferrer"
                    onPointerEnter={() => void w.preparePackLink?.()} onFocus={() => void w.preparePackLink?.()} onClick={() => notePackOpened()}>
                    {t('购买朗读时长包（¥5 起）↗')}
                  </a>
                )}
              </>
            : <button type="button" className={instantPrimaryClass} disabled={w.busy} onClick={onConfirmInstant}>{t('立即开始朗读')}</button>}
        {instantConfirm.mode !== 'need_synth_quota' && <button type="button" disabled={w.busy} onClick={onInstantEdge}>{t('改用 Edge 朗读')}</button>}
        <button type="button" className="lv-subtle" onClick={onDismissInstant}>{t('暂不开始')}</button>
      </div>
    </div>}
    {!chapter ? <EmptyStage w={w} create={create} openImport={openImport} books={books} openBook={openBook} openLibrary={openLibrary} openGuide={openGuide} openCasting={openCasting} uploading={uploading} uploadState={uploadState} cancelUpload={cancelUpload}/> : !hasAudio ? <>
      {isScriptReadyPhase && <ScriptReadyStage
        chapter={chapter}
        phase={stagePhase}
        castReviewState={w.castReviewState}
        busy={w.busy}
        demotePrimary={effectiveOwner !== 'stage' || Boolean(zeroReadyRecovery)}
        onContinueReview={() => {
          const cont = w.getContinuation?.(chapter.id)
          if (cont && cont.phase === 'reviewing_cast' && openRedo) {
            openRedo({
              view: 'casting',
              ctx: {
                bookId: chapter.book,
                bookTitle: chapter.bookTitle,
                chapterId: chapter.id,
                mode: 'multi',
                purpose: 'review',
                roleId: null,
                autoFocus: true,
                token: Date.now(),
              },
            })
            return
          }
          void (typeof w.openCastReview === 'function' ? w.openCastReview(chapter.id) : openCasting?.({ mode: 'multi', purpose: 'review', autoFocus: true }))
        }}
        onStartSynth={() => void w.startListeningProduction?.()}
        onRetryReview={() => void w.openCastReview?.(chapter.id)}
        onOpenRedo={openRedo}
      />}
      {zeroReadyRecovery && <div className="lv-zero-recovery" role="region" aria-label={t('音频恢复')}>
        <div className="lv-zero-recovery-copy">
          <strong>{zeroReadyRecovery.title}</strong>
          <small>{zeroReadyRecovery.detail}</small>
        </div>
        <div className="lv-inline">
          <button type="button" className={zeroRecoveryDemotePrimary ? 'lv-subtle' : 'lv-primary'} disabled={w.busy} onClick={() => {
            if (zeroReadyRecovery.kind === 'connect') { w.setPanel?.('production'); return }
            if (zeroReadyRecovery.kind === 'quota') { void w.generate?.('generate', false, '', { engine: 'edge', mode: 'reading', listen: true }); return }
            if (zeroReadyRecovery.kind === 'review') { void (w.openCastReview ? w.openCastReview(chapter.id) : openCasting?.({ mode: 'multi', purpose: 'review', autoFocus: true })); return }
            if (zeroReadyRecovery.kind === 'resume' && op?.id) { void w.jobAction?.(op.id, 'resume'); return }
            void w.startListeningProduction?.()
          }}>{zeroReadyRecovery.primaryLabel}</button>
          {zeroReadyRecovery.canClear && typeof w.clearAudio === 'function' && <button type="button" className="lv-subtle" disabled={w.busy} onClick={() => void w.clearAudio({ chapter: chapter.id })}>{t('清理本章音频')}</button>}
        </div>
      </div>}
      {stagePhase === 'idle' && !zeroReadyRecovery && <EmptyStage w={w} create={create} openImport={openImport} openStudio={openStudio} openGuide={openGuide} openCasting={openCasting} demotePrimary={emptyDemotePrimary} uploading={uploading} uploadState={uploadState} cancelUpload={cancelUpload}/>}
      <ProseView chapter={chapter} player={player} draft={w.draft} busy={w.busy} notify={w.flashNotice} navigate={navigate} onSeek={seekPlayback ?? listenFrom} jumpAnchor={w.jumpAnchor} notes={w.chapterNotes} openNotes={openNotes} reviewMarks={w.reviewMarks} onToggleMark={w.toggleReviewMark} openLineInStudio={openLineInStudio} openCasting={openCasting} viewContext={savedStage} onSaveViewContext={patch => chapter?.id && w.saveStageView?.(chapter.id, patch)}/>
    </> : immersive
      ? <ImmersiveLines chapter={chapter} player={player} engines={w.engines} listenFrom={listenFrom} seekPlayback={seekPlayback} onRetryPart={onRetryPart} auditionOperationId={auditionOperationId} onExitAudition={onExitAudition} notify={w.flashNotice} reviewMarks={w.reviewMarks} onToggleMark={w.toggleReviewMark} openLineInStudio={openLineInStudio} onOpenRoleVoice={openCasting && chapter?.playbackJob?.mode !== 'reading' ? handleOpenRoleVoice : null}/>
      : <ProseView chapter={chapter} player={player} draft={w.draft} busy={w.busy} notify={w.flashNotice} navigate={navigate} onSeek={seekPlayback ?? listenFrom} jumpAnchor={w.jumpAnchor} notes={w.chapterNotes} openNotes={openNotes} reviewMarks={w.reviewMarks} onToggleMark={w.toggleReviewMark} openLineInStudio={openLineInStudio} openCasting={openCasting} viewContext={savedStage} onSaveViewContext={patch => chapter?.id && w.saveStageView?.(chapter.id, patch)}/>}
  </section>
}
