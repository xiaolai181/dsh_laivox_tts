import { getLanguage, translate as t } from '../i18n/locale.mjs'
import React, { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { explain } from '../api.mjs'
import { Icon } from '../components/Icon.jsx'
import { ActivityMark, LevelBar } from '../components/Metrics.jsx'
import { AiUsage } from '../jobs/AiUsage.jsx'
import { roleColor } from './roleColor.mjs'
import { buildMosaic } from './liveMosaic.mjs'
import { emotions } from './ImmersiveLines.jsx'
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

// The production as it happens: cleaning, character metadata, scripting and
// synthesis on one sheet. Clicking a synthesized block plays from there;
// clicking one that is not ready yet asks the job to synthesize it next.
export function ProductionLive({ chapter, operation, player, listenFrom, onInteractBlock, auditionOperationId = null, onExitAudition = null, collapsible = false, open: controlledOpen, onToggleOpen, packPage, onPreparePack, onOpenDay, onOpenSettings, onOpenRoles, onSwitchEditorialLocal }) {
  const live = operation?.live
  const s = useSyncExternalStore(player.subscribe, player.getSnapshot)
  const [internalOpen, setInternalOpen] = useState(!collapsible)
  const open = typeof controlledOpen === 'boolean' ? controlledOpen : internalOpen
  const toggleOpen = () => {
    if (onToggleOpen) onToggleOpen()
    else setInternalOpen(value => !value)
  }
  const playingPart = s.chapter === chapter?.id && s.job === operation?.id ? s.segments[s.n] : null
  const playing = playingPart ? { start: playingPart.start, end: playingPart.end } : null
  const mosaic = useMemo(() => live && chapter?.text ? buildMosaic(chapter.text, live, { playing }) : null,
    [chapter?.text, live, playing?.start, playing?.end])
  const roleName = useMemo(() => {
    const names = new Map((chapter?.roles ?? []).map(role => [role.id, role.name]))
    return id => !id ? '' : id === 'narrator' ? t('旁白') : names.get(id) ?? t('新角色')
  }, [chapter?.roles])
  // A stable click handler keeps the memoized mosaic from repainting on every poll.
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
  return <section className="lv-live" aria-label={t("制作现场")} data-paused={operation.state === 'paused' || undefined} data-queued={operation.state === 'queued' || undefined} data-phase={phaseKey}>
    <header className="lv-live-head">
      <ol className="lv-live-steps">
        {operation.state === 'queued' && <li className="lv-live-step lv-live-queued-badge" role="status"><i className="lv-live-queued-dot" aria-hidden="true"/><span>{t('排队中')}</span></li>}
        {steps.map((step, index) => <Step key={step.key} index={index + 1} stage={stage} state={operation.state} {...step}/>)}
      </ol>
      {collapsible && <button type="button" className="lv-live-toggle" aria-expanded={open} onClick={toggleOpen}>{open ? t('收起') : t('展开制作现场')}</button>}
    </header>
    {open && activeStep && <div className="lv-live-stage-banner" data-phase={phaseKey} data-paused={operation.state === 'paused' || undefined} data-error={hasError || undefined} role="status">
      <span className="lv-stage-pill" data-phase={phaseKey} data-error={hasError || undefined}>
        <PhaseIndicator phase={phaseKey} active={running || queued} failed={hasError}/>
        <span>{bannerPill}</span>
      </span>
      <span className="lv-live-stage-text">{bannerText}</span>
      {auditionOperationId && auditionOperationId === operation.id && onExitAudition && <button type="button" className="lv-link" onClick={() => onExitAudition()}>{t('返回完整旧版音轨')}</button>}
      <ElapsedBadge startedAt={stageStartedAt} active={running}/>
    </div>}
    {operation.state === 'paused' && operation.error && <div className="lv-live-alert" role="alert">
      <div className="lv-live-alert-body">
        <span>{explain(operation.retryAfter ? { message: operation.error, retryAfter: operation.retryAfter } : operation.error)}</span>
        {errorDetailText && <details className="lv-error-detail"><summary>{t('查看错误详情')}</summary><pre>{errorDetailText}</pre></details>}
      </div>
      <div className="lv-inline">
        {canSwitchLocal && <button type="button" className="lv-primary" onClick={onSwitchEditorialLocal}>{t('改用本地基础分角')}</button>}
        {alertAction?.type === 'openDay' && onOpenDay && <button type="button" className="lv-primary" onClick={onOpenDay}>{t(alertAction.label)}</button>}
        {alertAction?.type === 'settings' && onOpenSettings && <button type="button" className="lv-primary" onClick={onOpenSettings}>{t(alertAction.label)}</button>}
        {alertAction?.type === 'roles' && onOpenRoles && <button type="button" className="lv-primary" onClick={onOpenRoles}>{t(alertAction.label)}</button>}
        {alertAction?.type === 'link' && <a className="lv-primary" href={alertAction.href} target="_blank" rel="noopener noreferrer" onPointerEnter={onPreparePack} onFocus={onPreparePack} onClick={() => notePackOpened()}>{t(alertAction.label)}</a>}
      </div>
    </div>}
    {open && activeStep && <LevelBar label={phaseKey === 'synthesizing' ? t('合成进度') : t('AI 处理进度')}
      progress busy={running || queued} value={activeStep.count?.done} max={activeStep.count?.total ?? 0}
      tone={hasError ? 'warn' : operation.state === 'paused' ? 'muted' : phaseKey === 'synthesizing' ? 'accent' : 'ai'}/>}
    {open && <AiUsage ai={operation.ai} editorialProvider={editorialProvider}/>}
    {open && cleanDiffGuardTriggered && <small className="lv-live-help" role="status">{t('已跳过疑似误删正文，保留原文')}</small>}
    {open && cloudFilledGaps > 0 && <small className="lv-live-help" role="status">{t('已自动将 {count} 处短过渡语按旁白保留，可在编导台随时调整', { count: cloudFilledGaps })}</small>}
    {open && !isCloudEditorial && localFilledGaps > 0 && <small className="lv-live-help" role="status">{t('本地分角有 {count} 处未能确定说话人，已按旁白保留，可在编导台改派', { count: localFilledGaps })}</small>}
    {open && mosaic && <>
      {mosaic.blocks.length > 0 && <Mosaic blocks={mosaic.blocks} names={roleName} pick={pickStable} language={getLanguage()}/>}
      {mosaic.roles.length > 0 && <div className="lv-live-roster" aria-label={t("出场角色")}>{mosaic.roles.map(id =>
        <span key={id} className="lv-live-role" style={{ '--lv-role-color': roleColor(id) }}><i className="lv-role-dot"/>{roleName(id)}</span>)}</div>}
      {live.notes?.length > 0 && <p className="lv-live-notes"><small>{t("本批语气提示")}</small>{live.notes.map(note => <span key={note}>「{note}」</span>)}</p>}
      <small className="lv-live-help">{operation.state === 'paused'
        ? (operation.error ? '' : t('已暂停，进度停在这里。'))
        : (phaseKey !== 'synthesizing' && !synthesis?.done)
          ? t('AI 正在分析本章角色与台词，完成后将自动开始合成并可点击任意句收听。')
          : t('点已合成的块从那里听；点还没合成的块，优先合成那里。')}</small>
    </>}
    {open && !mosaic?.blocks.length && <small className="lv-live-help">{t("正在准备制作数据…")}</small>}
  </section>
}
