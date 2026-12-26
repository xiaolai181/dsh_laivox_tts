import { getLanguage, translate as t } from '../i18n/locale.mjs'
import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { explain } from '../api.mjs'
import { Icon } from '../components/Icon.jsx'
import { ActivityMark, LevelBar } from '../components/Metrics.jsx'
import { AiUsage } from '../jobs/AiUsage.jsx'
import { roleColor } from './roleColor.mjs'
import { buildMosaic } from './liveMosaic.mjs'
import { emotions } from './ImmersiveLines.jsx'
import { computeAnchorScrollCompensation } from './liveLifecycle.mjs'
import { resolveLiveTrackPresentation } from '../workbench/versionStatus.mjs'
import { pauseActionSpec } from '../workbench/pauseNotice.mjs'
import { notePackOpened } from '../workbench/packLink.mjs'

const STATE_NAMES = { removed: '已清洗移除', pending: '待处理', cast: '已编剧', ready: '已合成' }

function ElapsedBadge({ startedAt, active }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active || !Number.isFinite(startedAt)) return undefined
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active, startedAt])
  if (!active || !Number.isFinite(startedAt)) return null
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000))
  return <span className="lv-live-elapsed">{t('已用 {v1} 秒', { v1: seconds })}</span>
}

function PhaseIndicator({ phase, active, failed }) {
  if (failed) return <Icon name="CircleAlert" size={14}/>
  if (!active) return <Icon name="Check" size={14}/>
  if (phase === 'synthesizing') {
    return <span className="lv-mini-wave" aria-hidden="true"><i/><i/><i/><i/></span>
  }
  if (phase === 'metadata') {
    return <ActivityMark state="running" stage="scripting"/>
  }
  return <span className="lv-stage-dot" aria-hidden="true"/>
}

// One block per segment, laid out like squares on manuscript paper. Kept in a
// memoized child so the 2-second progress polls only repaint what changed.
const Mosaic = memo(function Mosaic({ blocks, names, pick, language }) {
  return <div className="lv-live-paper" role="list" aria-label={t('制作进度（每块是一句）', undefined, language)}>
    {blocks.map(block => <button type="button" role="listitem" key={block.key} className="lv-live-block" data-state={block.state}
      data-sweep={block.sweep || undefined} data-playing={block.playing || undefined}
      style={{ '--lv-block': Math.max(8, Math.min(120, Math.round(block.chars * 1.4))) + 'px', '--lv-role-color': block.roleId ? roleColor(block.roleId) : undefined }}
      aria-label={(names(block.roleId) ? names(block.roleId) + ' · ' : '') + t(STATE_NAMES[block.state], undefined, language)
        + (block.emotion ? ' · ' + t(emotions[block.emotion] ?? block.emotion, undefined, language) : '')}
      disabled={block.state === 'removed'} onClick={() => pick(block)}/>)}
  </div>
})

function Step({ index, title, count, unit, active, done, failed, stage, state }) {
  return <li className="lv-live-step" data-active={active || undefined} data-done={(done && !failed) || undefined} data-error={failed || undefined}>
    <span className="lv-live-step-mark">{failed ? <Icon name="CircleAlert" size={12}/>
      : done ? <Icon name="Check" size={12}/>
      : active ? <ActivityMark state={state} stage={stage}/> : index}</span>
    <span>{title}</span>{count && <small>{count.done} / {count.total} {unit}</small>}
  </li>
}

function findAnchorElement(room) {
  if (!room) return null
  const preferred = room.querySelector('.lv-current-line, .lv-prose-sentence, .lv-prose p[aria-current]')
  const roomRect = room.getBoundingClientRect()
  const isVisible = el => {
    if (!el) return false
    const r = el.getBoundingClientRect()
    return r.bottom > roomRect.top && r.top < roomRect.bottom
  }
  if (preferred && isVisible(preferred)) return preferred
  const paras = room.querySelectorAll('.lv-prose p')
  for (const p of paras) {
    if (isVisible(p)) return p
  }
  return null
}

function prefersReducedMotion() {
  try { return Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) }
  catch { return false }
}

// The production as it happens: cleaning, character metadata, scripting and
// synthesis on one sheet. Supports smooth collapsible compact strip with
// reading-anchor compensation while keeping alerts and controls accessible.
export function ProductionLive({
  chapter,
  operation,
  player,
  listenFrom,
  onInteractBlock,
  auditionOperationId = null,
  onExitAudition = null,
  collapsible = true,
  open: controlledOpen,
  onToggleOpen,
  hideWaitingOnAi = false,
  hasOldTrack = false,
  versionStatus = null,
  waitReason = null,
  onListenNew = null,
  onReturnOld = null,
  listenIntent = null,
  onToggleAutoPlay = null,
  actionPending = null,
  onPauseJob = null,
  onResumeJob = null,
  onCancelWaitingAi = null,
  cancellingWaitKey = null,
  packPage,
  onPreparePack,
  onOpenDay,
  onOpenSettings,
  onOpenRoles,
  onOpenRoleVoice = null,
  onSwitchEditorialLocal,
  demotePrimary = false,
}) {
  const live = operation?.live
  const s = useSyncExternalStore(player.subscribe, player.getSnapshot)
  const [internalOpen, setInternalOpen] = useState(!collapsible)
  const open = typeof controlledOpen === 'boolean' ? controlledOpen : internalOpen
  const [mountedBody, setMountedBody] = useState(open)
  const rootRef = useRef(null)
  const headRef = useRef(null)
  const waitBtnFocusedRef = useRef(false)
  const bodyRef = useRef(null)
  const prevOpenRef = useRef(open)
  const animTimerRef = useRef(null)
  const pendingAnchorRef = useRef(null)

  const toggleOpen = () => {
    if (onToggleOpen) onToggleOpen()
    else setInternalOpen(value => !value)
  }

  // 真实可插值 180–220ms 高度过渡与阅读锚点五场景补偿
  useLayoutEffect(() => {
    const prevOpen = prevOpenRef.current
    prevOpenRef.current = open
    if (prevOpen === open) return undefined
    if (animTimerRef.current) { clearTimeout(animTimerRef.current); animTimerRef.current = null }

    const root = rootRef.current
    const room = root?.closest?.('.lv-scene-room') ?? null
    const reduced = prefersReducedMotion()

    if (!open) {
      const anchor = findAnchorElement(room)
      const beforeTop = anchor ? anchor.getBoundingClientRect().top : NaN
      const beforeScroll = room ? room.scrollTop : NaN
      const anchorVisible = Boolean(anchor)
      let userScrolled = false
      const onUserScroll = () => { userScrolled = true }
      if (room) {
        room.addEventListener('wheel', onUserScroll, { passive: true, once: true })
        room.addEventListener('touchstart', onUserScroll, { passive: true, once: true })
        room.addEventListener('keydown', onUserScroll, { passive: true, once: true })
      }
      const cleanupListeners = () => {
        if (!room) return
        room.removeEventListener('wheel', onUserScroll)
        room.removeEventListener('touchstart', onUserScroll)
        room.removeEventListener('keydown', onUserScroll)
      }
      const recordAnchor = (applyNow = false) => {
        const ctx = {
          room,
          anchor,
          beforeTop,
          beforeScroll,
          anchorVisible,
          reduced,
          isUserScrolled: () => userScrolled,
          cleanup: cleanupListeners,
        }
        if (applyNow) {
          pendingAnchorRef.current = ctx
          setMountedBody(false)
        } else {
          pendingAnchorRef.current = ctx
        }
      }

      const body = bodyRef.current
      if (reduced || !body) {
        recordAnchor(true)
        return cleanupListeners
      }
      body.style.height = body.scrollHeight + 'px'
      body.style.opacity = '1'
      // 强制布局确保浏览器记录起始像素高度
      void body.offsetHeight
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        if (animTimerRef.current) { clearTimeout(animTimerRef.current); animTimerRef.current = null }
        body.removeEventListener('transitionend', onEnd)
        recordAnchor(true)
      }
      const onEnd = e => {
        if (e.target === body && e.propertyName === 'height') finish()
      }
      body.addEventListener('transitionend', onEnd)
      requestAnimationFrame(() => {
        body.style.height = '0px'
        body.style.opacity = '0'
      })
      animTimerRef.current = setTimeout(finish, 230)
      return () => {
        body.removeEventListener('transitionend', onEnd)
        if (animTimerRef.current) { clearTimeout(animTimerRef.current); animTimerRef.current = null }
        cleanupListeners()
      }
    }

    // 展开态：挂载 body 并从 0px 插值至 scrollHeight
    setMountedBody(true)
    if (reduced) return undefined
    let finished = false
    const raf = requestAnimationFrame(() => {
      const body = bodyRef.current
      if (!body) return
      const targetH = body.scrollHeight
      body.style.height = '0px'
      body.style.opacity = '0'
      void body.offsetHeight
      const finish = () => {
        if (finished) return
        finished = true
        if (animTimerRef.current) { clearTimeout(animTimerRef.current); animTimerRef.current = null }
        body.removeEventListener('transitionend', onEnd)
        body.style.height = ''
        body.style.opacity = ''
      }
      const onEnd = e => {
        if (e.target === body && e.propertyName === 'height') finish()
      }
      body.addEventListener('transitionend', onEnd)
      requestAnimationFrame(() => {
        body.style.height = targetH + 'px'
        body.style.opacity = '1'
      })
      animTimerRef.current = setTimeout(finish, 230)
    })
    return () => {
      cancelAnimationFrame(raf)
      if (animTimerRef.current) { clearTimeout(animTimerRef.current); animTimerRef.current = null }
    }
  }, [open])

  // 在 body 真正卸载后、浏览器下一帧绘制前同步执行锚点滚动补偿，避免高度重置闪烁与 delta 归零
  useLayoutEffect(() => {
    if (mountedBody || !pendingAnchorRef.current) return
    const ctx = pendingAnchorRef.current
    pendingAnchorRef.current = null
    ctx.cleanup?.()
    const { room, anchor, beforeTop, beforeScroll, anchorVisible, reduced, isUserScrolled } = ctx
    if (!room || !anchor || !anchor.isConnected) return
    const afterTop = anchor.getBoundingClientRect().top
    const plan = computeAnchorScrollCompensation({
      beforeTop,
      afterTop,
      scrollTop: beforeScroll,
      anchorVisible,
      userScrolled: isUserScrolled(),
      reducedMotion: reduced,
    })
    if (plan.scrollTop !== null) {
      if (plan.reason === 'at_top_reveal' && plan.revealCurrentLine) {
        const roomRect = room.getBoundingClientRect()
        const rect = anchor.getBoundingClientRect()
        if (rect.top < roomRect.top || rect.bottom > roomRect.bottom) {
          anchor.scrollIntoView?.({ block: 'nearest' })
        }
      } else {
        room.scrollTop = plan.scrollTop
      }
    }
  }, [mountedBody])

  const playingPart = s.chapter === chapter?.id && s.job === operation?.id ? s.segments[s.n] : null
  const playing = playingPart ? { start: playingPart.start, end: playingPart.end } : null
  const mosaic = useMemo(() => live && chapter?.text ? buildMosaic(chapter.text, live, { playing }) : null,
    [chapter?.text, live, playing?.start, playing?.end])
  const roleName = useMemo(() => {
    const names = new Map((chapter?.roles ?? []).map(role => [role.id, role.name]))
    return id => !id ? '' : id === 'narrator' ? t('旁白') : names.get(id) ?? t('新角色')
  }, [chapter?.roles])
  const picker = useRef(null)
  const pickStable = useCallback(block => picker.current?.(block), [])
  if (!live || !chapter) return null

  const editorialProvider = operation.editorialProvider ?? live.editorialProvider ?? null
  const isCloudEditorial = editorialProvider === 'laivox-cloud'
  const stage = live.stage ?? operation.stage
  const planned = live.planned ?? null
  const cloudPhase = operation.cloudPhase ?? live.cloudPhase ?? null
  const cloudMetaDone = Boolean(operation.cloudMetaDone || live.cloudMetaDone)
  const cloudFilledGaps = Number.isInteger(operation.cloudFilledGaps) && operation.cloudFilledGaps > 0
    ? operation.cloudFilledGaps
    : (Number.isInteger(live.cloudFilledGaps) && live.cloudFilledGaps > 0 ? live.cloudFilledGaps : 0)
  const localFilledGaps = Number.isInteger(operation.localFilledGaps) && operation.localFilledGaps > 0
    ? operation.localFilledGaps
    : (Number.isInteger(live.localFilledGaps) && live.localFilledGaps > 0 ? live.localFilledGaps : 0)
  const scriptedLines = Number.isInteger(operation.scriptedLines) && operation.scriptedLines > 0
    ? operation.scriptedLines
    : (Number.isInteger(live.scriptedLines) && live.scriptedLines > 0 ? live.scriptedLines : 0)
  const cleanDiffGuardTriggered = Boolean(operation.cleanDiffGuardTriggered || live.cleanDiffGuardTriggered)
  const hasError = operation.state === 'paused' && Boolean(operation.error)
  const effectiveStage = stage
    ?? (planned?.clean ? 'cleaning'
      : planned?.metadata && !cloudMetaDone ? 'metadata'
      : planned?.cast ? 'scripting'
      : 'synthesizing')
  const isMetaActive = effectiveStage === 'metadata' || (!cloudMetaDone && effectiveStage !== 'synthesizing' && effectiveStage !== 'cleaning' && (cloudPhase === 'metadata' || cloudPhase === 'connecting'))
  const showMetaStep = (isCloudEditorial && (Boolean(live.cast) || isMetaActive || cloudMetaDone)) || Boolean(planned?.metadata)
  const synthesis = operation.synthesis ?? (live.parts ? { done: live.parts.filter(part => part[2]).length, total: live.parts.length } : null)
  const phaseKey = effectiveStage === 'cleaning' ? 'cleaning'
    : isMetaActive ? 'metadata'
    : effectiveStage === 'scripting' ? 'scripting'
    : 'synthesizing'
  const showCleanStep = Boolean(live.clean || planned?.clean)
  const showCastStep = Boolean(live.cast || planned?.cast)
  const showSynthStep = planned ? planned.synth !== false : true
  const steps = [
    showCleanStep && {
      key: 'clean',
      title: t('清洗'),
      count: live.clean ?? null,
      unit: t('批'),
      active: phaseKey === 'cleaning',
      failed: hasError && phaseKey === 'cleaning',
      done: Boolean(live.clean && live.clean.done >= live.clean.total) && !(hasError && phaseKey === 'cleaning'),
    },
    showMetaStep && {
      key: 'metadata',
      title: t('角色建档'),
      count: null,
      unit: '',
      active: phaseKey === 'metadata',
      failed: hasError && phaseKey === 'metadata',
      done: (cloudMetaDone || effectiveStage === 'scripting' || effectiveStage === 'synthesizing') && !(hasError && phaseKey === 'metadata'),
    },
    showCastStep && {
      key: 'cast',
      title: isCloudEditorial ? t('云端精编') : t('本地分角'),
      count: live.cast ?? null,
      unit: scriptedLines > 0 ? t('批 · 已出 {v1} 句', { v1: scriptedLines }) : t('批'),
      active: phaseKey === 'scripting',
      failed: hasError && phaseKey === 'scripting',
      done: Boolean(live.cast && live.cast.done >= live.cast.total) && !(hasError && phaseKey === 'scripting'),
    },
    showSynthStep && {
      key: 'synth',
      title: t('语音合成'),
      count: synthesis?.total ? synthesis : null,
      unit: t('段'),
      active: phaseKey === 'synthesizing',
      failed: hasError && phaseKey === 'synthesizing',
      done: synthesis?.total > 0 && synthesis.done >= synthesis.total && !hasError,
    },
  ].filter(Boolean)
  const activeStep = steps.find(step => step.active)
  const running = operation.state === 'running'
  const queued = operation.state === 'queued'
  const synthPct = synthesis?.total > 0 ? Math.min(100, Math.round((synthesis.done * 100) / synthesis.total)) : 0
  const bannerPill = queued ? t('排队中')
    : phaseKey === 'cleaning' ? t('清洗正文')
    : phaseKey === 'metadata' ? t('角色建档')
    : phaseKey === 'scripting' ? (isCloudEditorial ? t('云端精编') : t('本地分角'))
    : t('语音合成')
  const bannerText = hasError ? t('已暂停 · 等待处理')
    : operation.state === 'paused' ? t('已暂停')
    : queued ? t('排队中 · 即将连接开始处理…')
    : phaseKey === 'cleaning' ? (live.clean ? t('正在清洗广告与非正文行 · 第 {v1} / {v2} 批', { v1: Math.min(live.clean.total, live.clean.done + 1), v2: live.clean.total }) : t('正在清洗广告与非正文行…'))
    : phaseKey === 'metadata' ? ((cloudPhase === 'connecting' || !stage)
        ? t('正在连接 LaiVox 云端模型，准备识别本章出场人物（通常需要 5–15 秒）…')
        : t('正在云端角色建档：识别出场人物、性别年龄与性格…'))
    : phaseKey === 'scripting' ? (isCloudEditorial
        ? ((cloudPhase === 'connecting_script' || !live.cast)
            ? t('正在连接 LaiVox 云端编剧，逐句拆解台词与演播指令…')
            : t('正在云端精编台词 · 第 {v1} / {v2} 批', { v1: Math.min(live.cast.total, live.cast.done + 1), v2: live.cast.total }))
        : (live.cast ? t('正在本地分角 · 第 {v1} / {v2} 批', { v1: Math.min(live.cast.total, live.cast.done + 1), v2: live.cast.total }) : t('正在本地分角…')))
      + (scriptedLines > 0 ? t(' · 已出 {v1} 句', { v1: scriptedLines }) : '')
    : synthesis?.total > 0 ? t('正在合成语音 · {v1} / {v2} 段（{v3}%）', { v1: synthesis.done, v2: synthesis.total, v3: synthPct })
    : t('正在准备语音合成…')
  const verDone = synthesis?.done ?? versionStatus?.done ?? 0
  const verTotal = synthesis?.total ?? versionStatus?.total ?? 0
  const {
    showListenNewOld,
    showReturnOld,
    revMismatch,
    noCommonBoundary,
    foldedSummary,
  } = resolveLiveTrackPresentation({
    chapter,
    versionStatus,
    hasOldTrack,
    operationState: operation.state,
    phaseKey,
    hasError,
    queued,
    verDone,
    verTotal,
    waitReason,
    liveCast: live.cast,
    bannerPill,
    canListenNew: typeof onListenNew === 'function',
    canReturnOld: typeof onReturnOld === 'function',
    translate: t,
  })
  const showAutoPlayToggle = Boolean(
    !hasOldTrack
    && listenIntent
    && listenIntent.chapterId === chapter.id
    && listenIntent.jobId === operation.id
    && listenIntent.phase === 'bound'
    && typeof onToggleAutoPlay === 'function',
  )
  function pick(block) {
    if (block.state === 'removed') return
    if (onInteractBlock) onInteractBlock(block, operation)
    else listenFrom?.(block.start)
  }
  picker.current = pick
  const alertAction = operation.state === 'paused' && operation.error ? pauseActionSpec(operation.laivoxPause, packPage) : null
  const canSwitchLocal = ['DSH_AI_DISABLED', 'LAIVOX_AI_REFUND_PENDING', 'DSH_AI_QUOTA_REQUIRED', 'LAIVOX_AI_QUOTA'].includes(operation.error) && typeof onSwitchEditorialLocal === 'function'
  const uncertainLine = operation.uncertain && typeof operation.uncertain === 'object'
    ? [
        operation.uncertain.engine ? `engine=${operation.uncertain.engine}` : '',
        operation.uncertain.partId !== undefined ? `part=${operation.uncertain.partId}` : '',
        operation.uncertain.code ? `code=${operation.uncertain.code}` : '',
      ].filter(Boolean).join(' ')
    : ''
  const errorDetailText = [
    operation.error ? '[' + operation.error + ']' : '',
    uncertainLine,
    typeof operation.errorDetail === 'string' ? operation.errorDetail.trim() : '',
  ].filter(Boolean).join('\n')
  const stageStartedAt = operation.stageStartedAt ?? live.stageStartedAt ?? null
  const waitingOnAi = !hideWaitingOnAi && operation.state === 'queued' && operation.waitingOnAi ? operation.waitingOnAi : null
  const waitingKey = waitingOnAi ? `${waitingOnAi.id}:${waitingOnAi.runToken}` : ''
  const cancellingThisWait = Boolean(waitingKey && cancellingWaitKey === waitingKey)
  const waitingStageLabel = waitingOnAi
    ? (waitingOnAi.stage === 'cleaning'
        ? t('AI 清洗')
        : waitingOnAi.stage === 'metadata'
          ? t('云端角色建档')
          : waitingOnAi.stage === 'scripting'
            ? (waitingOnAi.editorialProvider === 'laivox-cloud' ? t('云端精编') : t('AI 编剧'))
            : t('处理阶段'))
    : ''
  const prevWaitingKeyRef = useRef(waitingKey)
  useEffect(() => {
    const prevKey = prevWaitingKeyRef.current
    prevWaitingKeyRef.current = waitingKey
    if (prevKey && !waitingKey && (waitBtnFocusedRef.current || document.activeElement === document.body)) {
      waitBtnFocusedRef.current = false
      headRef.current?.focus?.({ preventScroll: true })
    }
  }, [waitingKey])

  return <section ref={rootRef} className="lv-live" aria-label={t("制作现场")}
    data-open={open ? 'true' : 'false'}
    data-compact-folded={!mountedBody && !open ? 'true' : undefined}
    data-paused={operation.state === 'paused' || undefined}
    data-queued={operation.state === 'queued' || undefined}
    data-phase={phaseKey}>
    <header ref={headRef} tabIndex={-1} className="lv-live-head">
      {!open ? <div className="lv-live-compact-summary" role="status">
        <span className="lv-stage-pill" data-phase={phaseKey} data-error={hasError || undefined}>
          <PhaseIndicator phase={phaseKey} active={running || queued} failed={hasError}/>
          <span>{bannerPill}</span>
        </span>
        <span className="lv-live-compact-text">{foldedSummary}</span>
      </div> : <ol className="lv-live-steps">
        {operation.state === 'queued' && <li className="lv-live-step lv-live-queued-badge" role="status"><i className="lv-live-queued-dot" aria-hidden="true"/><span>{t('排队中')}</span></li>}
        {steps.map((step, index) => <Step key={step.key} index={index + 1} stage={stage} state={operation.state} {...step}/>)}
      </ol>}
      <div className="lv-live-head-actions">
        {showListenNewOld && (revMismatch || noCommonBoundary ? <>
          <button type="button" className={`${demotePrimary ? 'lv-subtle' : 'lv-primary'} lv-live-toggle`} disabled={Boolean(actionPending)} onClick={() => onListenNew({ at: 'start' })}>{t('从章首听新版')}</button>
          {noCommonBoundary && versionStatus.firstReadyStart !== null && <button type="button" className="lv-live-toggle" disabled={Boolean(actionPending)} onClick={() => onListenNew({ at: 'firstReady' })}>{t('试听已生成片段')}</button>}
        </> : versionStatus.targetReady ? (
          <button type="button" className={`${demotePrimary ? 'lv-subtle' : 'lv-primary'} lv-live-toggle`} disabled={Boolean(actionPending)} onClick={() => onListenNew({ at: 'current' })}>{t('听新版')}</button>
        ) : <>
          <button type="button" className={`${demotePrimary ? 'lv-subtle' : 'lv-primary'} lv-live-toggle`} disabled={Boolean(actionPending)} onClick={() => onListenNew({ at: 'current' })}>{t('从这里听新版（等待生成）')}</button>
          {versionStatus.firstReadyStart !== null && <button type="button" className="lv-live-toggle" disabled={Boolean(actionPending)} onClick={() => onListenNew({ at: 'firstReady' })}>{t('试听已生成片段')}</button>}
        </>)}
        {showReturnOld && <button type="button" className="lv-live-toggle" disabled={Boolean(actionPending)} onClick={() => onReturnOld()}>{t('切回旧版')}</button>}
        {showAutoPlayToggle && <label className="lv-check lv-live-autoplay-toggle">
          <input type="checkbox" checked={Boolean(listenIntent.wantsListen)} onChange={e => onToggleAutoPlay(e.target.checked)}/>
          <span>{t('首段就绪自动播放')}</span>
        </label>}
        {!open && onPauseJob && <button type="button" className="lv-live-toggle" disabled={Boolean(actionPending)} onClick={onPauseJob}>{t('暂停')}</button>}
        {!open && onResumeJob && !hasError && <button type="button" className="lv-live-toggle" disabled={Boolean(actionPending)} onClick={onResumeJob}>{t('继续')}</button>}
        {collapsible && <button type="button" className="lv-live-toggle" aria-expanded={open} onClick={toggleOpen}>{open ? t('收起') : t('展开制作现场')}</button>}
      </div>
    </header>
    {waitingOnAi && <div className="lv-live-alert" role="status" data-waiting-ai="true">
      <div className="lv-live-alert-body">
        <span>{t('正在等待《{title}》当前{stage}结束，本章已排队。', { title: waitingOnAi.title || t('上一章任务'), stage: waitingStageLabel })}</span>
      </div>
      {typeof onCancelWaitingAi === 'function' && <div className="lv-inline">
        <button type="button" className="lv-subtle" disabled={cancellingThisWait}
          onFocus={() => { waitBtnFocusedRef.current = true }}
          onBlur={() => { waitBtnFocusedRef.current = false }}
          onClick={() => void onCancelWaitingAi(waitingOnAi)}>
          {cancellingThisWait ? t('正在取消…') : t('取消旧 AI 并立即开始')}
        </button>
      </div>}
    </div>}
    {operation.state === 'paused' && operation.error && <div className="lv-live-alert" role="alert">
      <div className="lv-live-alert-body">
        <span>{explain(operation.retryAfter ? { message: operation.error, retryAfter: operation.retryAfter } : operation.error)}</span>
        {errorDetailText && <details className="lv-error-detail"><summary>{t('查看错误详情')}</summary><pre>{errorDetailText}</pre></details>}
      </div>
      {(() => {
        const alertDemote = Boolean(demotePrimary || showListenNewOld)
        const alertPrimaryClass = alertDemote ? 'lv-subtle' : 'lv-primary'
        const localIsFirst = Boolean(canSwitchLocal)
        const actionCls = localIsFirst ? 'lv-subtle' : alertPrimaryClass
        return <div className="lv-inline">
          {canSwitchLocal && <button type="button" className={alertPrimaryClass} onClick={onSwitchEditorialLocal}>{t('改用本地基础分角')}</button>}
          {alertAction?.type === 'openDay' && onOpenDay && <button type="button" className={actionCls} onClick={onOpenDay}>{t(alertAction.label)}</button>}
          {alertAction?.type === 'settings' && onOpenSettings && <button type="button" className={actionCls} onClick={onOpenSettings}>{t(alertAction.label)}</button>}
          {alertAction?.type === 'roles' && onOpenRoles && <button type="button" className={actionCls} onClick={onOpenRoles}>{t(alertAction.label)}</button>}
          {alertAction?.type === 'link' && <a className={actionCls} href={alertAction.href} target="_blank" rel="noopener noreferrer" onPointerEnter={onPreparePack} onFocus={onPreparePack} onClick={() => notePackOpened()}>{t(alertAction.label)}</a>}
        </div>
      })()}
    </div>}
    {mountedBody && <div ref={bodyRef} className="lv-live-body">
      {activeStep && <div className="lv-live-stage-banner" data-phase={phaseKey} data-paused={operation.state === 'paused' || undefined} data-error={hasError || undefined} role="status">
        <span className="lv-stage-pill" data-phase={phaseKey} data-error={hasError || undefined}>
          <PhaseIndicator phase={phaseKey} active={running || queued} failed={hasError}/>
          <span>{bannerPill}</span>
        </span>
        <span className="lv-live-stage-text">{bannerText}</span>
        {auditionOperationId && auditionOperationId === operation.id && onExitAudition && <button type="button" className="lv-link" onClick={() => onExitAudition()}>{t('返回完整旧版音轨')}</button>}
        <ElapsedBadge startedAt={stageStartedAt} active={running}/>
      </div>}
      {activeStep && <LevelBar label={phaseKey === 'synthesizing' ? t('合成进度') : t('AI 处理进度')}
        progress busy={running || queued} value={activeStep.count?.done} max={activeStep.count?.total ?? 0}
        tone={hasError ? 'warn' : operation.state === 'paused' ? 'muted' : phaseKey === 'synthesizing' ? 'accent' : 'ai'}/>}
      <AiUsage ai={operation.ai} editorialProvider={editorialProvider}/>
      {cleanDiffGuardTriggered && <small className="lv-live-help" role="status">{t('已跳过疑似误删正文，保留原文')}</small>}
      {cloudFilledGaps > 0 && <small className="lv-live-help" role="status">{t('已自动将 {count} 处短过渡语按旁白保留，可在编导台随时调整', { count: cloudFilledGaps })}</small>}
      {!isCloudEditorial && localFilledGaps > 0 && <small className="lv-live-help" role="status">{t('本地分角有 {count} 处未能确定说话人，已按旁白保留，可在编导台改派', { count: localFilledGaps })}</small>}
      {mosaic && <>
        {mosaic.blocks.length > 0 && <Mosaic blocks={mosaic.blocks} names={roleName} pick={pickStable} language={getLanguage()}/>}
        {mosaic.roles.length > 0 && <div className="lv-live-roster" aria-label={t("出场角色")}>{mosaic.roles.map(id =>
          onOpenRoleVoice
            ? <button type="button" key={id} className="lv-live-role" style={{ '--lv-role-color': roleColor(id) }} title={t('更换 {name} 音色', { name: roleName(id) })} onClick={() => onOpenRoleVoice(id)}><i className="lv-role-dot"/>{roleName(id)}</button>
            : <span key={id} className="lv-live-role" style={{ '--lv-role-color': roleColor(id) }}><i className="lv-role-dot"/>{roleName(id)}</span>)}</div>}
        {live.notes?.length > 0 && <p className="lv-live-notes"><small>{t("本批语气提示")}</small>{live.notes.map(note => <span key={note}>「{note}」</span>)}</p>}
        <small className="lv-live-help">{operation.state === 'paused'
          ? (operation.error ? '' : t('已暂停，进度停在这里。'))
          : (phaseKey !== 'synthesizing' && !synthesis?.done)
            ? (operation.purpose === 'cast'
                ? (operation.candidateMode === true
                    ? t('AI 正在重新编剧生成候选剧本，完成后可在当前页或编导台对比，不会自动扣费合成。')
                    : t('AI 正在分析本章角色与台词，完成后将提示核对角色音色，确认后再开始合成。'))
                : t('AI 正在分析本章角色与台词，完成后将自动开始合成并可点击任意句收听。'))
            : t('点已合成的块从那里听；点还没合成的块，优先合成那里。')}</small>
      </>}
      {!mosaic?.blocks.length && <small className="lv-live-help">{t("正在准备制作数据…")}</small>}
    </div>}
  </section>
}
