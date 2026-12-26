import { roleDisplayName } from '../i18n/display.mjs'
import { displayText, translate as t } from '../i18n/locale.mjs'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { explain } from '../api.mjs'
import { useEngineDirectories, useVoiceDirectory } from '../editorial/VoicePicker.jsx'
import { modelIdentity } from '../editorial/ModelOptions.jsx'
import { synthGroups } from '../studio/scriptAudio.mjs'
import { roleColor } from '../stage/roleColor.mjs'
import { effectiveVoices, narratorDefaultFor } from '../studio/voiceLabels.mjs'
import { formatMixSummary, planSynthesisDetail } from '../workbench/enginePitch.mjs'
import { aiQuotaSummary } from '../workbench/laivox.mjs'
import { preferredFallbackEngine } from '../workbench/laivoxCapabilities.mjs'
import { ensurePackLink, notePackOpened, usePackLink, withPackTab } from '../workbench/packLink.mjs'
import { chapterRoles } from '../workbench/state.mjs'
import {
  isRoleVoicePinned,
  resolveEngineLabel,
  resolveRoleVoice,
  sortEnginesLaiVoxFirst,
  summarizeChapterVoices,
} from '../../domain/role-voice-resolve.mjs'

const MAX_PLAN_ROLE_CHIPS = 6

export function PlanSheet({ dialog, answer, narratorSetting, account, engines = [], keyInfo = null, packRequest = null, packIdentity = '' }) {
  const plan = dialog.plan
  const options = plan.options
  const orderedEngines = useMemo(() => sortEnginesLaiVoxFirst(engines), [engines])
  const directory = useVoiceDirectory(options.engine)
  const chapter = plan.chapter
  const extraEngines = useMemo(() => {
    const ids = []
    for (const role of chapter?.roles ?? []) {
      const ovEng = role?.voices?.override?.engine
      if (ovEng && ovEng !== options.engine && !ids.includes(ovEng)) ids.push(ovEng)
    }
    return ids
  }, [chapter?.roles, options.engine])
  const extraDirs = useEngineDirectories(extraEngines, [options.engine])
  const catalogsByEngine = useMemo(() => {
    const map = directory.voices ? { [options.engine]: directory.voices } : {}
    for (const [id, dir] of Object.entries(extraDirs)) {
      if (Array.isArray(dir?.voices)) map[id] = dir.voices
    }
    return map
  }, [directory.voices, options.engine, extraDirs])

  const narratorDefault = narratorDefaultFor(options.engine, account, directory.voices, narratorSetting)
  const isReplacementPlan = Boolean(plan.replacement)
  const serverDisplay = isReplacementPlan && plan.planDisplay && typeof plan.planDisplay === 'object'
    ? plan.planDisplay
    : null
  const plannedGroups = useMemo(() => (serverDisplay || !chapter ? [] : synthGroups(chapter, null, chapter.roles, options.mode)), [serverDisplay, chapter, options.mode])
  const segments = serverDisplay && Number.isSafeInteger(serverDisplay.newParts) ? serverDisplay.newParts : plannedGroups.length
  const reusable = !plan.batch
    && !isReplacementPlan
    && !plan.clearOldAudio
    && serverDisplay?.reusable !== false
    && options.reuse !== false
    && Boolean(chapter?.media?.some(part => part.ready))
  const assigned = !plan.batch && !serverDisplay && chapter ? effectiveVoices(chapter, chapter.roles, directory.voices, options.engine, chapter.voiceRule, narratorDefault) : null

  const mixSummary = useMemo(() => {
    if (plan.batch) return null
    if (serverDisplay && Array.isArray(serverDisplay.byEngine)) {
      const byEngine = serverDisplay.byEngine.map(item => ({
        engine: item.engine,
        engineLabel: item.engineLabel || resolveEngineLabel(item.engine, orderedEngines, { short: true }),
        segments: Number.isSafeInteger(item.newParts) ? item.newParts : (Number.isSafeInteger(item.segments) ? item.segments : 0),
        newChars: Number.isSafeInteger(item.newChars) ? item.newChars : 0,
      }))
      return { byEngine, isMixed: byEngine.length > 1 }
    }
    if (!chapter) return null
    return summarizeChapterVoices(plannedGroups, chapter.roles ?? [], options.engine, assigned, orderedEngines)
  }, [plan.batch, serverDisplay, chapter, plannedGroups, options.engine, assigned, orderedEngines])

  const voiceName = id => directory.voices?.find(voice => voice.id === id)?.name ?? id
  const chip = role => {
    const eff = resolveRoleVoice(role, options.engine, assigned, {
      engines: orderedEngines,
      catalogsByEngine,
      defaultEngine: options.engine,
      defaultCatalog: directory.voices,
    })
    if (eff.mode === 'pinned') {
      return eff.engine !== options.engine
        ? `${eff.voiceName}（${eff.engineLabel}）`
        : eff.voiceName
    }
    return eff.voiceName ? t('自动 · {name}', { name: eff.voiceName }) : t('自动')
  }

  const actualScriptProvider = serverDisplay
    ? (serverDisplay.scriptProvider ?? null)
    : (chapter?.editorial ? (chapter.editorial.provider ?? null) : (options.editorialProvider ?? null))
  const editorialProvider = options.editorialProvider === 'laivox-cloud' ? 'laivox-cloud' : 'builtin'
  const isCloudEditorial = editorialProvider === 'laivox-cloud'
  const lockedCount = (plan.rows ?? []).reduce((sum, row) => sum + (Number(row?.spec?.lockedCount) || 0), 0)
  const [showAllRoles, setShowAllRoles] = useState(false)
  const refreshFiredRef = useRef(false)
  const refreshTimerRef = useRef(null)

  const synthBlock = plan.synthBlock ?? null
  const isQuotaBlocked = Boolean(synthBlock || plan.cloudBlockCode)
  useEffect(() => {
    refreshFiredRef.current = false
    if (!isQuotaBlocked) return undefined
    const onRefresh = () => {
      if (refreshFiredRef.current || dialog.pending) return
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current)
      refreshTimerRef.current = setTimeout(() => {
        if (refreshFiredRef.current || dialog.pending) return
        refreshFiredRef.current = true
        answer('refresh-plan')
      }, 400)
    }
    window.addEventListener('lv-laivox-refresh', onRefresh)
    return () => {
      window.removeEventListener('lv-laivox-refresh', onRefresh)
      if (refreshTimerRef.current) { clearTimeout(refreshTimerRef.current); refreshTimerRef.current = null }
    }
  }, [isQuotaBlocked, dialog.pending])
  const needPlanPackLink = Boolean(
    keyInfo?.configured
    && keyInfo?.packPage
    && (synthBlock || plan.cloudBlockCode === 'DSH_AI_QUOTA_REQUIRED' || plan.aiPlan?.cloudQuota),
  )
  const livePackHref = usePackLink(plan.packLink || keyInfo?.packPage, needPlanPackLink, packRequest, packIdentity)
  const synthPackHref = livePackHref || plan.packLink || keyInfo?.packPage || ''
  const aiPackHandoffHref = livePackHref && livePackHref.includes('#h=')
    ? withPackTab(livePackHref, 'ai')
    : (keyInfo?.aiPackPage || '')
  const preparePlanPack = () => {
    if (keyInfo?.configured && packIdentity && typeof packRequest === 'function') {
      void ensurePackLink(packRequest, packIdentity)
    } else {
      void plan.preparePackLink?.()
    }
  }
  const fallbackEngine = preferredFallbackEngine(orderedEngines)
  const fallbackLabel = resolveEngineLabel(fallbackEngine, orderedEngines, { short: false })
  const defaultEngineLabel = resolveEngineLabel(options.engine, orderedEngines, { short: false })

  const roleList = Array.isArray(chapter?.roles) ? chapter.roles : []
  const narratorRole = roleList.find(role => role.id === 'narrator') ?? { id: 'narrator', name: '旁白', voices: {} }
  const pinnedOtherRoles = useMemo(
    () => roleList.filter(role => role.id !== 'narrator' && isRoleVoicePinned(role, options.engine)),
    [roleList, options.engine],
  )
  const chapterInScopeRoles = useMemo(() => {
    if (plan.batch || plan.cast > 0) return []
    if (serverDisplay && Array.isArray(serverDisplay.targetRoles)) {
      return serverDisplay.targetRoles.map(role => ({
        id: role.roleId,
        name: role.name ?? role.roleId,
        count: role.partCount ?? 0,
        serverRole: role,
      }))
    }
    if (!chapter) return []
    const inChapter = chapterRoles(roleList, plannedGroups).inChapter
    const sorted = [...inChapter].sort((a, b) => {
      if (a.id === 'narrator') return -1
      if (b.id === 'narrator') return 1
      return (b.count ?? 0) - (a.count ?? 0)
    })
    return sorted
  }, [plan.batch, serverDisplay, chapter, plan.cast, roleList, plannedGroups])
  const visibleRoles = showAllRoles ? chapterInScopeRoles : chapterInScopeRoles.slice(0, MAX_PLAN_ROLE_CHIPS)
  const hiddenRoleCount = Math.max(0, chapterInScopeRoles.length - MAX_PLAN_ROLE_CHIPS)
  const chipLabel = role => {
    if (role?.serverRole) {
      const sr = role.serverRole
      const vName = sr.voiceName || sr.voiceId || t('自动')
      const base = sr.engine && sr.engine !== options.engine && sr.engineLabel
        ? `${vName}（${sr.engineLabel}）`
        : vName
      return Number.isSafeInteger(sr.partCount) && sr.partCount > 0
        ? `${base} · ${t('{v1} 段', { v1: sr.partCount })}`
        : base
    }
    return chip(role)
  }

  const cloudQuota = plan.aiPlan?.cloudQuota ?? null
  const aiView = useMemo(() => {
    if (!isCloudEditorial) return null
    return aiQuotaSummary({
      status: cloudQuota
        ? {
            ledger: cloudQuota.ledger ?? (cloudQuota.aiPackAvailable && !cloudQuota.aiAllowed ? 'pack' : 'membership'),
            aiPack: cloudQuota.aiPack,
            membershipAvailable: Boolean(cloudQuota.ai),
            features: cloudQuota.features ?? null,
          }
        : null,
      usage: cloudQuota
        ? {
            ai: cloudQuota.ai,
            aiPack: cloudQuota.aiPack,
            plan: cloudQuota.plan ?? (cloudQuota.ai ? 'basic' : 'pack'),
          }
        : null,
      keyInfo,
      aiPackHrefOverride: aiPackHandoffHref,
    })
  }, [isCloudEditorial, cloudQuota, keyInfo, aiPackHandoffHref])

  const openedNarrator = useRef(undefined)
  if (openedNarrator.current === undefined && assigned) openedNarrator.current = assigned.get('narrator') ?? null
  const narratorNow = assigned?.get('narrator') ?? null
  const narratorChanged = openedNarrator.current !== undefined && openedNarrator.current !== narratorNow
  const [acknowledged, setAcknowledged] = useState(false)
  function choose(value) {
    if (value === 'start' && narratorChanged && !acknowledged) {
      setAcknowledged(true)
      return
    }
    answer(value)
  }

  const incScope = plan.costPlan?.scope ?? null
  const incNewChars = serverDisplay && Number.isSafeInteger(serverDisplay.newChars)
    ? serverDisplay.newChars
    : (Number.isSafeInteger(incScope?.newChars) ? incScope.newChars : null)
  const incNewParts = serverDisplay && Number.isSafeInteger(serverDisplay.newParts)
    ? serverDisplay.newParts
    : (Number.isSafeInteger(incScope?.newParts) ? incScope.newParts : null)
  const incReusedParts = serverDisplay
    ? 0
    : (Number.isSafeInteger(incScope?.reusedParts) ? incScope.reusedParts : null)
  const chapterChars = !plan.batch && Number(plan.characters) > 0 ? Number(plan.characters) : 0
  const quotedChars = incNewChars !== null ? incNewChars : chapterChars
  const chapterEstMins = quotedChars > 0 ? Math.max(1, Math.round(quotedChars / 250)) : 0
  const scope = plan.batch ? t("{v1} 章 · {v2} 字", { v1: plan.chapters.length, v2: Number(plan.characters || 0).toLocaleString() }) : null
  const effectiveSingleEngine = !plan.batch && plan.cast === 0 && mixSummary?.byEngine?.length === 1
    ? mixSummary.byEngine[0].engine
    : options.engine
  const synthText = (!isReplacementPlan && incReusedParts !== null && incReusedParts > 0 && incNewParts !== null)
    ? (incNewParts === 0
      ? t('缓存复用 {reused} 句 · 全部已缓存，0 字秒切新版', { reused: incReusedParts })
      : t('缓存复用 {reused} 句 · 本次仅新合成 {next} 句（约 {chars} 字）', { reused: incReusedParts, next: incNewParts, chars: quotedChars.toLocaleString() }))
    : mixSummary?.isMixed
      ? t('{total} 段（按角色混用：{mix}，将分别按各平台规则计费）', { total: segments, mix: formatMixSummary(mixSummary.byEngine) })
        + (reusable ? t('。已有音频的段会直接复用') : '')
      : (plan.batch ? scope : t("{v1} 段", { v1: segments })) + ' · ' + planSynthesisDetail(effectiveSingleEngine, options.mode, orderedEngines.find(e => e.id === effectiveSingleEngine))
        + (reusable ? t('。已有音频的段会直接复用') : '')

  const steps = []
  if (plan.clean > 0) steps.push({ key: 'clean', title: t('清洗正文'), ai: true,
    text: (plan.batch ? t("{v1} 章", { v1: plan.clean }) : t('本章')) + t('：删除广告、导航、水印等非正文行，不改写原文。') })
  if (plan.cast > 0) steps.push({ key: 'cast', title: t('编剧'), ai: true,
    text: (plan.batch ? t("{v1} 章", { v1: plan.cast }) : t('本章')) + t('：分出旁白与角色，为每句定情绪和语气。')
      + (plan.clean > 0 && options.mode === 'multi' ? t('清洗后会重新编剧，覆盖手工修改的台词。') : '') })
  if (plan.purpose === 'generate') steps.push({ key: 'synth', title: t('合成'), ai: false, text: synthText })

  const showEditorialGroup = options.mode === 'multi' || plan.purpose === 'cast'
  const showEditorialCards = showEditorialGroup && (plan.needsModel || plan.cast > 0 || Boolean(plan.cloudBlockCode))
  const hasExistingScript = Boolean(chapter?.editorial?.cast === true || isReplacementPlan)
  const showRecastCloudShortcut = showEditorialGroup && !showEditorialCards && hasExistingScript && actualScriptProvider === 'builtin'
  const showUnknownProviderNote = showEditorialGroup && !showEditorialCards && hasExistingScript && actualScriptProvider === null
  const reusedAllConfirmedCount = Number.isSafeInteger(plan.reusedAllConfirmedCount) && plan.reusedAllConfirmedCount > 0 ? plan.reusedAllConfirmedCount : 0

  return <div className="lv-plan-sheet" aria-busy={Boolean(dialog.pending)}>
    {dialog.text && <p className="lv-plan-note">{displayText(dialog.text)}</p>}
    {reusedAllConfirmedCount > 0 && (
      <p className="lv-plan-note lv-muted">{t('本章 {count} 位角色音色均已确认，将沿用现有配音阵容。', { count: reusedAllConfirmedCount })}</p>
    )}
    {quotedChars > 0 && plan.purpose === 'generate' && (
      <p className="lv-plan-note lv-muted">{incReusedParts > 0
        ? t('本次新合成约 {chars} 字 · 预计生成约 {mins} 分钟音频（其余 {reused} 句直接复用缓存）', {
          chars: quotedChars.toLocaleString(),
          mins: chapterEstMins,
          reused: incReusedParts,
        })
        : t('约 {chars} 字 · 预计生成约 {mins} 分钟音频（仅供参考，非最终计费承诺）', {
          chars: quotedChars.toLocaleString(),
          mins: chapterEstMins,
        })}</p>
    )}
    {incNewParts === 0 && incReusedParts > 0 && plan.purpose === 'generate' && (
      <p className="lv-plan-note" role="status">{t('全部 {reused} 句均已命中本地缓存，0 字即可秒切新版音轨。', { reused: incReusedParts })}</p>
    )}
    {narratorChanged && <p className="lv-plan-note" role="status">{t('默认旁白已改为 {name}。请再确认一次后再开始。', { name: voiceName(narratorNow) })}</p>}
    {showEditorialCards && <div className="lv-editorial-pick" role="group" aria-label={t('选择编剧引擎')}>
      <button type="button" className="lv-editorial-pick-card" aria-pressed={isCloudEditorial} disabled={dialog.pending}
        onClick={() => answer({ setEditorialProvider: 'laivox-cloud' })}>
        <strong>{t('LaiVox 云端精编')} <span className="lv-badge-rec">{t('推荐')}</span></strong>
        <small>{t('跨章人物建档与别名归并、防漏句校验与细腻逐句演播指令。')}</small>
      </button>
      <button type="button" className="lv-editorial-pick-card" aria-pressed={!isCloudEditorial} disabled={dialog.pending}
        onClick={() => answer({ setEditorialProvider: 'builtin' })}>
        <strong>{t('本地基础分角')}</strong>
        <small>{t('使用 DSH 本地模型快速生成初稿，不保证复杂对话精度，可在编导台微调。')}</small>
      </button>
    </div>}
    {showRecastCloudShortcut && <div className="lv-inline">
      <small className="lv-muted">{t('当前已有台词（本地基础分角）· 如需更准分角与细腻语气，可重编。')}</small>
      <button type="button" className="lv-link" disabled={dialog.pending}
        onClick={() => answer({ setEditorialProvider: 'laivox-cloud', forceRecast: true })}>{t('改用 LaiVox 云端精编重编')}</button>
    </div>}
    {showUnknownProviderNote && <div className="lv-inline">
      <small className="lv-muted">{t('当前已有台词，确认后将按当前剧本重新制作。')}</small>
    </div>}
    {plan.localModelMissing && !isCloudEditorial && <p className="lv-error" role="alert">
      {t('未检测到可用的 DSH 本地模型。可直接切换为「LaiVox 云端精编」，或前往设置配置本地模型。')}
    </p>}
    {lockedCount > 0 && (options.mode === 'multi' || plan.purpose === 'cast') && (
      <label className="lv-check">
        <input type="checkbox" disabled={dialog.pending} checked={Boolean(options.unlockLockedLines)}
          onChange={e => answer({ setEditorialProvider: editorialProvider, unlockLockedLines: e.target.checked })}/>
        {' ' + t('本章有 {count} 句手动锁定台词（勾选以解锁并整章重编，不勾选则跳过锁定句）', { count: lockedCount })}
      </label>
    )}
    <ol className="lv-plan-steps">{steps.map((step, index) => <li key={step.key}>
      <span className="lv-plan-index">{index + 1}</span>
      <div><h3>{step.title}{step.ai && <small className="lv-ai-label">AI</small>}</h3><p>{step.text}</p>
        {step.key === 'cast' && <small className="lv-muted">{isCloudEditorial
          ? t('LaiVox 云端精编：跨章人物建档、说话人防漏校验与细腻逐句演播指令。')
          : t('本地基础分角：快速初稿，分角与语气大致准确，可在编导台微调或改用 LaiVox 云端精编。')}</small>}
        {step.key === 'synth' && !plan.batch && (chapter || serverDisplay) && (plan.cast > 0 ? (
          <div className="lv-plan-voices-summary">
            <span className="lv-voice-chip"><i className="lv-role-dot" style={{ '--lv-role-color': roleColor('narrator') }}/>{roleDisplayName(narratorRole)} · {chip(narratorRole)}</span>
            <small className="lv-muted">{t('其余出场角色将在编剧完成后按「{engine}」自动分配。', { engine: defaultEngineLabel })}</small>
            {pinnedOtherRoles.length > 0 && (
              <details className="lv-plan-pinned-details">
                <summary>{t('查看已固定音色的全书角色（{count} 个）', { count: pinnedOtherRoles.length })}</summary>
                <div className="lv-inline lv-plan-voices">{pinnedOtherRoles.map(role =>
                  <span key={role.id} className="lv-voice-chip"><i className="lv-role-dot" style={{ '--lv-role-color': roleColor(role.id) }}/>{roleDisplayName(role)} · {chip(role)}</span>)}</div>
              </details>
            )}
          </div>
        ) : chapterInScopeRoles.length > 0 && (
          <div className="lv-plan-voices-wrap">
            <div className="lv-inline lv-plan-voices">{visibleRoles.map(role =>
              <span key={role.id} className="lv-voice-chip"><i className="lv-role-dot" style={{ '--lv-role-color': roleColor(role.id) }}/>{roleDisplayName(role)} · {chipLabel(role)}</span>)}</div>
            {hiddenRoleCount > 0 && (
              <button type="button" className="lv-link lv-plan-voices-toggle" onClick={() => setShowAllRoles(prev => !prev)}>
                {showAllRoles ? t('收起角色列表') : t('展开全部 {count} 个本章角色', { count: chapterInScopeRoles.length })}
              </button>
            )}
          </div>
        ))}
        {step.key === 'synth' && synthBlock && (
          <div className="lv-commercial-pitch" role="alert">
            <p className="lv-error">{synthBlock.code === 'LAIVOX_KEY_REQUIRED'
              ? t('尚未连接 LaiVox API Key，暂无法使用 LaiVox 语音合成。')
              : synthBlock.refundHeld
                ? t('LaiVox 朗读额度退款审核中，暂不可用于合成。')
                : synthBlock.affectedMode === 'mixed'
                  ? t('本章有 {count} 个角色固定使用 LaiVox 音色，但当前账号暂无可用朗读时长。', { count: synthBlock.laivoxRoleCount || 1 })
                  : t('当前账号暂无可用 LaiVox 朗读时长。')}</p>
            <small>{t('LaiVox 拟人配音支持逐句情绪与演播指令、自有克隆音色，单包 ¥5 起、按需即买即用。')}</small>
            <div className="lv-inline">
              {synthBlock.code === 'LAIVOX_KEY_REQUIRED' && (
                <button type="button" className="lv-primary" onClick={() => answer('open-laivox-settings')}>{t('去连接 LaiVox Key')}</button>
              )}
              {synthBlock.code !== 'LAIVOX_KEY_REQUIRED' && !synthBlock.refundHeld && synthBlock.packOnSale && synthPackHref && (
                <a className="lv-primary" href={synthPackHref} target="_blank" rel="noopener noreferrer"
                  onPointerEnter={preparePlanPack} onFocus={preparePlanPack} onClick={() => notePackOpened()}>
                  {t('购买朗读时长包（¥5 起）↗')}
                </a>
              )}
              <button type="button" className="lv-subtle" disabled={dialog.pending} onClick={() => answer('refresh-plan')}>
                {t('我已付款，刷新额度')}
              </button>
              {synthBlock.affectedMode === 'default'
                ? <button type="button" className="lv-subtle" disabled={dialog.pending} onClick={() => answer({ switchDefaultEngine: fallbackEngine })}>
                    {t('改用 {engine} 合成', { engine: fallbackLabel })}
                  </button>
                : <button type="button" className="lv-subtle" disabled={dialog.pending} onClick={() => answer('open-roles')}>
                    {t('去编导台调整这 {count} 个角色音色', { count: synthBlock.laivoxRoleCount || 1 })}
                  </button>}
            </div>
          </div>
        )}
      </div>
    </li>)}</ol>
    {plan.needsModel && <div className="lv-plan-cost">
      {isCloudEditorial ? <>
        {plan.cloudBlockCode ? <>
          <p className="lv-error" role="alert">{displayText(explain(plan.cloudBlockCode))}</p>
          <small className="lv-muted">{t('LaiVox 云端精编具备跨章人物建档、别名归并、防漏句校验与逐句演播指令，¥5 起约 9 万字（扩展与 DSH 共用）。')}</small>
          <div className="lv-inline">
            {plan.cloudBlockCode === 'LAIVOX_KEY_REQUIRED' && (
              <button type="button" className="lv-link" onClick={() => answer('open-laivox-settings')}>{t('去连接 LaiVox Key')}</button>
            )}
            {aiView?.showPackLink && <a className="lv-primary" href={aiView.aiPackHref} target="_blank" rel="noopener noreferrer"
              onPointerEnter={preparePlanPack} onFocus={preparePlanPack} onClick={() => notePackOpened()}>{aiView.packLabel} ↗</a>}
            {aiView?.showMembershipLink && <a href={aiView.membershipHref} target="_blank" rel="noopener noreferrer">{aiView.membershipLabel} ↗</a>}
            <button type="button" className="lv-subtle" disabled={dialog.pending} onClick={() => answer('refresh-plan')}>{t('我已付款，刷新额度')}</button>
            <button type="button" className="lv-subtle" disabled={dialog.pending} onClick={() => answer({ setEditorialProvider: 'builtin' })}>{t('改用本地基础分角')}</button>
          </div>
        </> : <>
          <p>{chapterChars > 0
            ? t('LaiVox 云端精编 · 预计处理约 {chars} 字（约 {requests} 次云端处理）。', { chars: chapterChars.toLocaleString(), requests: Math.max(1, plan.estimate.requests || 1) })
            : t('LaiVox 云端精编 · 预计约 {requests} 次云端处理。', { requests: Math.max(1, plan.estimate.requests || 1) })}</p>
          {aiView?.text && <p>{aiView.text}</p>}
          {aiView?.low && (aiView.showPackLink || aiView.showUpgradePro) && <div className="lv-inline">
            {aiView.showPackLink && <a href={aiView.aiPackHref} target="_blank" rel="noopener noreferrer"
              onPointerEnter={preparePlanPack} onFocus={preparePlanPack} onClick={() => notePackOpened()}>{aiView.packLabel} ↗</a>}
            {aiView.showUpgradePro && <a href={aiView.membershipHref} target="_blank" rel="noopener noreferrer">{aiView.upgradeLabel} ↗</a>}
          </div>}
        </>}
      </> : <>
        {plan.aiPlan?.selection && <p>{modelIdentity(plan.aiPlan.selection)}</p>}
        <p>{plan.estimate.cast > 0
          ? t('预计约 {requests} 次请求（超长章节或漏句时可能少量补发，通常不超过 {max} 次），使用 DSH 模型额度。', { requests: plan.estimate.requests, max: plan.estimate.requests + 2 * plan.estimate.cast })
          : t('预计 {requests} 次常规请求，使用 DSH 模型额度。', { requests: plan.estimate.requests })}
          {plan.estimate.provisional ? t('清洗完成后，编剧次数可能调整。') : ''}</p>
      </>}
    </div>}
    {plan.purpose === 'cast' && <p className="lv-muted">{t('本阶段仅识别人物与台词，不消耗语音合成额度；完成后将核对角色音色与实际合成费用再开始合成。')}</p>}
    {plan.batch && plan.purpose === 'generate' && (
      <label className="lv-check">
        <input type="checkbox" disabled={dialog.pending} checked={Boolean(options.autoConfirmed)}
          onChange={e => answer({ autoConfirmed: e.target.checked })}/>
        {' ' + t('自动分配新角色并直接合成（按本地授权预算上限预占，非网关实际扣费）')}
      </label>
    )}
    <footer className="lv-inline lv-plan-actions">{dialog.choices.map(([value, label], index) =>
      <button key={index} type="button" disabled={dialog.pending || (value === 'start' && (Boolean(plan.cloudBlockCode) || Boolean(synthBlock) || (Boolean(plan.localModelMissing) && !isCloudEditorial)))}
        className={value === 'start' ? 'lv-primary' : ''} onClick={() => choose(value)}>{displayText(label)}</button>)}</footer>
  </div>
}
