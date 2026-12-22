import { deferText, translate as t } from '../i18n/locale.mjs'
import { isCustomEngineId } from '../../domain/engine-caps.mjs'
import {
  isRoleVoicePinned,
  resolveEngineLabel,
  resolveRoleVoice,
  sortEnginesLaiVoxFirst,
} from '../../domain/role-voice-resolve.mjs'
import React, { useEffect, useMemo, useState } from 'react'
import { explain } from '../api.mjs'
import { Icon } from '../components/Icon.jsx'
import { ActivityMark, LevelBar } from '../components/Metrics.jsx'
import { Popover } from '../components/Popover.jsx'
import { JobProgress } from '../jobs/JobProgress.jsx'
import { detectNoiseLines, NOISE_SUGGEST_MIN } from '../../domain/noise.mjs'
import { ACTIVE, MODE_NAMES } from './production.mjs'
import { productionView } from '../workbench/productionView.mjs'
import { formatMixSummary } from '../workbench/enginePitch.mjs'
import { openUsageDay, pacePauseReason } from '../workbench/laivox.mjs'
import { notePackOpened, withPackTab } from '../workbench/packLink.mjs'
import { defaultEditorialProviderFor, hasKnownSynthQuotaBlock } from '../workbench/laivoxCapabilities.mjs'
import { roleDisplayName } from '../i18n/display.mjs'
import { roleColor } from './roleColor.mjs'
import { chapterRoles } from '../workbench/state.mjs'
import { scriptGroups } from '../studio/scriptAudio.mjs'
import { isRoleVoiceRevisionOutdated, useEngineDirectories, useVoiceDirectory, VoicePicker } from '../editorial/VoicePicker.jsx'

export { MODE_NAMES }

const STAGE_TEXT = {
  queued: () => t('等待制作'),
  cleaning: job => t("AI 清洗 {v1} / {v2} 批", { v1: job.counts?.clean?.done ?? 0, v2: job.counts?.clean?.total ?? 0 }),
  metadata: () => t('云端角色建档中'),
  // While scripting and synthesis overlap the number of parts still grows, so only
  // the parts already made are shown.
  scripting: job => (job.editorialProvider === 'laivox-cloud'
    ? t("云端精编 {v1} / {v2} 批", { v1: job.counts?.cast?.done ?? 0, v2: job.counts?.cast?.total ?? 0 })
    : t("AI 编剧 {v1} / {v2} 批", { v1: job.counts?.cast?.done ?? 0, v2: job.counts?.cast?.total ?? 0 }))
    + (Number.isInteger(job.scriptedLines) && job.scriptedLines > 0 ? t(' · 已出 {v1} 句', { v1: job.scriptedLines }) : '')
    + (job.open && job.synthesis?.done ? t(' · 已合成 {count} 段', { count: job.synthesis.done }) : ''),
  synthesizing: job => {
    const s = job.synthesis
    if (Number.isInteger(s?.newTotal) && Number.isInteger(s?.reused) && s.reused > 0) {
      return t("新合成 {v1} / {v2} 段（已复用 {v3} 段）", { v1: s.newDone ?? 0, v2: s.newTotal, v3: s.reused })
    }
    return t("合成 {v1} / {v2} 段", { v1: s?.done ?? 0, v2: s?.total ?? 0 })
  },
}
export function jobLine(job, pending) {
  if (pending === 'pause') return t('正在暂停…')
  if (pending === 'resume') return t('正在继续…')
  if (pending === 'cancel') return t('正在停止…')
  if (job.state === 'paused') return t('已暂停 · ') + (job.laivoxPause?.poolReason === 'pace_limit' || job.laivoxPause?.poolReason === 'pace_too_large' ? pacePauseReason(job, explain) : (job.error ? explain(job.retryAfter ? { message: job.error, retryAfter: job.retryAfter } : job.error) : job.pauseReason === 'newer-task' ? t('因开始新任务已自动暂停') : job.pauseReason === 'restart' ? t('插件重启时暂停') : t('可随时继续')))
  if (job.yieldWait && job.state === 'running') return t('等待当前 AI 批次完成')
  return (STAGE_TEXT[job.state === 'running' ? job.stage : job.state] ?? (() => t('制作中')))(job)
}

// A paused LaiVox job whose cause continuing cannot fix (quota, key, voice) offers
// the one step that can; the plain "continue" comes back once a usage day is open.
const NEEDS_ACTION = new Set(['quota', 'account', 'membership', 'outdated', 'voice'])

function LaivoxPauseActions({ w, job, pause, opened, fill, retry }) {
  const [opening, setOpening] = useState(false)
  async function openDay() {
    setOpening(true)
    try {
      const result = await openUsageDay(w.decide)
      if (result.opened) { opened(); w.flashNotice(deferText(() => t('已开启下一个使用日，点「继续制作」接着制作'))) }
      else if (result.message) w.flashNotice(result.message)
    } catch (error) { w.errors(error) }
    finally { setOpening(false) }
  }
  const main = pause.kind === 'quota' && pause.canAuthorize
    ? <button type="button" className="lv-primary" disabled={opening} onClick={() => void openDay()}>{opening ? t('正在开启…') : t('开启下一个使用日')}</button>
    : pause.kind === 'account' ? <button type="button" className="lv-primary" onClick={() => w.setPanel('production')}>{t("打开设置")}</button>
      : pause.kind === 'voice' && pause.voiceChanged && job?.id
        ? <button type="button" className="lv-primary" disabled={w.busy} onClick={() => void w.jobAction(job.id, 'refresh-voice-retry')}>{t("使用新版音色继续制作")}</button>
      : pause.kind === 'voice' ? <button type="button" className="lv-primary" onClick={() => w.setPanel('roles')}>{t("打开角色")}</button>
        // A pack key whose hours ran out or lapsed can buy more on the web page.
        : (pause.kind === 'quota' || pause.kind === 'membership') && pause.ledger === 'ai_pack' && w.keyInfo?.packPage
          ? <a className="lv-primary" href={withPackTab(w.packLink || w.keyInfo.packPage, 'ai')} target="_blank" rel="noopener noreferrer" onPointerEnter={() => void w.preparePackLink?.()} onFocus={() => void w.preparePackLink?.()} onClick={() => notePackOpened()}>{t('选购 AI 精编包 ↗')}</a>
          : (pause.kind === 'quota' || pause.kind === 'membership') && (pause.ledger === 'pack' || (!pause.canAuthorize && pause.ledger !== 'ai_pack')) && w.keyInfo?.packPage
            ? <a className="lv-primary" href={w.packLink || w.keyInfo.packPage} target="_blank" rel="noopener noreferrer" onPointerEnter={() => void w.preparePackLink?.()} onFocus={() => void w.preparePackLink?.()} onClick={() => notePackOpened()}>{t(pause.poolReason === 'pace_limit' ? '升级时长包 ↗' : '购买朗读时长包 ↗')}</a> : null
  // The other ledger is usable: the key can be switched to it on the web page instead of buying more.
  const ledgerPause = pause.kind === 'quota' || pause.kind === 'membership'
  const switchHint = !ledgerPause ? ''
    : pause.ledger === 'pack' ? (pause.membershipAvailable ? t('你的会员有效，可以在官网把这把 Key 改回使用会员额度。') : '')
      : pause.packAvailable ? t('你有可用的朗读时长包，可以在官网把这把 Key 改为使用时长包。') : ''
  // With nothing else to do (membership, outdated plugin, no usage day left), finishing with Edge is the main step.
  const openRolesAlt = pause.kind === 'voice' && pause.voiceChanged
    ? <button type="button" onClick={() => w.setPanel('roles')}>{t("打开角色")}</button>
    : null
  const actions = <div className="lv-inline">{main}{openRolesAlt}{retry && <button type="button" onClick={retry}>{t('重试')}</button>}{fill && <button type="button" className={main ? '' : 'lv-primary'} onClick={fill}>{t("用 Edge 补完剩余段")}</button>}</div>
  if (!switchHint) return actions
  return <>{actions}<small role="status">{switchHint}{w.keyInfo?.keyPage && <>{' '}<a href={w.keyInfo.keyPage} target="_blank" rel="noopener noreferrer">{t("获取或更换 API Key ↗")}</a></>}</small></>
}

// How many parts are still waiting; 0 when the job paused before planning them.
function partsLeft(job) {
  const total = Number(job.synthesis?.total ?? job.total) || 0
  return Math.max(0, total - (Number(job.synthesis?.done) || 0))
}

const FAULT_REASON_LABELS = {
  usageWall: '额度或使用日受限',
  authOrConfig: '鉴权或配置异常',
  rateLimit: '触发并发或频率限制',
  unavailable: '服务暂不可达',
  contentBlocked: '部分文案未通过审核',
  unknown: '引擎异常',
}

function ChannelFaultStack({ faults = [], w, job, engineItems, rolesList, onPickRoleVoice, onFillEngine }) {
  const [openingDay, setOpeningDay] = useState(false)
  if (!Array.isArray(faults) || !faults.length || !job) return null
  const pending = w.actions?.get?.(job.id)
  async function openDay() {
    setOpeningDay(true)
    try {
      const result = await openUsageDay(w.decide)
      if (result.opened) { w.flashNotice(deferText(() => t('已开启下一个使用日，可点击「重试此平台」继续制作'))) }
      else if (result.message) w.flashNotice(result.message)
    } catch (error) { w.errors(error) }
    finally { setOpeningDay(false) }
  }
  return <div className="lv-channel-faults" role="region" aria-label={t('分平台故障隔离详情')}>
    {faults.map(fault => {
      const label = resolveEngineLabel(fault.engine, engineItems, { short: false }) || fault.label || fault.engine
      const reasonText = t(FAULT_REASON_LABELS[fault.reason] ?? FAULT_REASON_LABELS.unknown)
      const affectedNames = (fault.affectedRoles ?? []).filter(Boolean)
      const affectedRoleIds = fault.affectedRoleIds ?? []
      const firstRoleId = affectedRoleIds[0] || (rolesList[0]?.id ?? 'narrator')
      const pause = fault.engine === 'laivox' ? fault.laivoxPause : null
      const canFillThis = fault.engine !== 'edge' && fault.reason !== 'contentBlocked' && !job.fill && !job.retake && job.purpose === 'generate'
      const tone = fault.reason === 'authOrConfig' || fault.reason === 'usageWall' ? 'error' : 'warn'
      return <article key={fault.channelKey} className="lv-channel-fault-card" data-tone={tone} role={tone === 'error' ? 'alert' : 'status'}>
        <div className="lv-channel-fault-head">
          <div className="lv-channel-fault-title">
            <strong>{label}</strong>
            <span className="lv-status-pill" data-tone={tone === 'error' ? 'err' : 'warn'}>{reasonText}</span>
          </div>
          {Number.isInteger(fault.failedCount) && fault.failedCount > 0 && <small>{t('影响 {count} 段', { count: fault.failedCount })}</small>}
        </div>
        {affectedNames.length > 0 && <small className="lv-channel-fault-roles">{t('受影响角色：{names}', { names: affectedNames.slice(0, 6).join('、') + (affectedNames.length > 6 ? '…' : '') })}</small>}
        {(fault.detail || fault.code) && <p className="lv-channel-fault-detail">{fault.detail || explain(fault.retryAfter ? { message: fault.code, retryAfter: fault.retryAfter } : fault.code)}</p>}
        <div className="lv-inline lv-channel-fault-actions">
          {(fault.code === 'LAIVOX_VOICE_CHANGED' || fault.laivoxPause?.voiceChanged) ? (
            <button type="button" className="lv-primary" disabled={w.busy || Boolean(pending)}
              onClick={() => void w.jobAction(job.id, 'refresh-voice-retry')}>
              {pending === 'refresh-voice-retry' ? t('正在刷新并重试…') : t('使用新版音色重试')}
            </button>
          ) : (
            <button type="button" className="lv-primary" disabled={w.busy || Boolean(pending)}
              onClick={() => void w.jobAction(job.id, 'retry-engine', { engine: fault.engine })}>
              {pending === 'retry-engine' ? t('正在重试…') : t('重试此平台')}
            </button>
          )}
          <button type="button" className="lv-subtle" disabled={w.busy}
            onClick={() => onPickRoleVoice(firstRoleId, fault.engine)}>
            {t('给受影响角色换音色')}
          </button>
          {pause?.kind === 'quota' && pause.canAuthorize && <button type="button" className="lv-subtle" disabled={openingDay} onClick={() => void openDay()}>
            {openingDay ? t('正在开启…') : t('开启下一个使用日')}
          </button>}
          {(pause?.kind === 'quota' || pause?.kind === 'membership') && pause?.ledger === 'pack' && w.keyInfo?.packPage && (
            <a className="lv-link" href={w.packLink || w.keyInfo.packPage} target="_blank" rel="noopener noreferrer"
              onPointerEnter={() => void w.preparePackLink?.()} onFocus={() => void w.preparePackLink?.()} onClick={() => notePackOpened()}>
              {t(pause.poolReason === 'pace_limit' ? '升级时长包 ↗' : '购买朗读时长包 ↗')}
            </a>
          )}
          {fault.engine === 'laivox' && pause?.kind !== 'quota' && (
            <button type="button" className="lv-subtle" onClick={() => w.setPanel('laivox')}>{t('打开 LaiVox 设置')}</button>
          )}
          {isCustomEngineId(fault.engine) && (
            <button type="button" className="lv-subtle" onClick={() => w.setPanel('custom-engines')}>{t('检查平台配置')}</button>
          )}
          {canFillThis && <button type="button" className="lv-subtle" disabled={w.busy || Boolean(pending)}
            onClick={() => void onFillEngine(fault.engine, label)}>
            {t('该平台剩余段改用 Edge')}
          </button>}
        </div>
      </article>
    })}
  </div>
}

export function ProductionBar({ w, compact = false, compactInListen = false, hasExternalLive = false, openQueue, openStudio = null }) {
  const chapter = w.chapter
  const job = chapter?.operation
  const active = ACTIVE.includes(job?.state)
  const pending = job ? w.actions.get(job.id) : null
  const preparing = Boolean(w.pendingStart && (!w.pendingStart.chapterId || w.pendingStart.chapterId === chapter?.id) && !active)
  const rawKeyMissing = w.keyInfo?.configured === false
  const rawEngines = Array.isArray(w.engines) && w.engines.length
    ? w.engines
    : [{ id: 'edge', label: 'Edge 在线语音', kind: 'builtin' }, { id: 'laivox', label: 'LaiVox', kind: 'builtin' }]
  const engineItems = useMemo(() => sortEnginesLaiVoxFirst(rawEngines), [w.engines])
  const view = productionView(chapter, w.options, { keyMissing: rawKeyMissing, engines: engineItems })
  const facts = view.audio
  const primary = view.next
  const shownMode = view.shown.mode
  const shownEngine = view.shown.engine
  const keyMissing = view.usesLaivox && rawKeyMissing
  // When StageScene expands ProductionLive right below, suppress duplicate bar status.
  const showStatus = active && !(hasExternalLive && job.live)
  const [cleanOnce, setCleanOnce] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [pickingRole, setPickingRole] = useState(null)
  useEffect(() => { setCleanOnce(false); setExpanded(false); setPickingRole(null) }, [chapter?.id])
  const [dayOpenedFor, setDayOpenedFor] = useState(null)
  useEffect(() => {
    if (job?.state !== 'paused' && dayOpenedFor) setDayOpenedFor(null)
  }, [job?.id, job?.state])
  const noise = useMemo(() => detectNoiseLines(chapter?.text ?? ''), [chapter?.id, chapter?.rev, chapter?.text])
  const grouped = useMemo(() => chapter ? scriptGroups(chapter, w.scriptDraft) : [], [chapter?.id, chapter?.rev, chapter?.editorialResultJob, chapter?.text, w.scriptDraft])
  const suggestClean = !active && !w.options.clean && !chapter?.editorial?.cleaned && noise.length >= NOISE_SUGGEST_MIN
  if (!chapter) return null

  const chapterRolesList = Array.isArray(chapter.roles) ? chapter.roles : []
  const rolesInChapter = chapter.text != null
    ? chapterRoles(chapterRolesList, grouped, w.roleDraft).inChapter
    : chapterRolesList
  const rosterRoles = rolesInChapter.length ? rolesInChapter : (chapterRolesList.length ? chapterRolesList : [{ id: 'narrator', name: '旁白', voices: {} }])
  const narratorRole = rosterRoles.find(r => r.id === 'narrator') ?? chapterRolesList.find(r => r.id === 'narrator') ?? { id: 'narrator', name: '旁白', voices: {} }
  const defaultDirectory = useVoiceDirectory(shownEngine)
  const extraBoundEngines = useMemo(() => {
    const known = new Set(engineItems.map(e => e.id))
    const ids = []
    for (const role of chapterRolesList) {
      const ovEng = role?.voices?.override?.engine
      if (ovEng && ovEng !== shownEngine && known.has(ovEng) && !ids.includes(ovEng)) ids.push(ovEng)
    }
    return ids
  }, [chapterRolesList, shownEngine, engineItems])
  const extraDirs = useEngineDirectories(extraBoundEngines, [shownEngine])
  const catalogsByEngine = useMemo(() => {
    const map = { ...(defaultDirectory.voices ? { [shownEngine]: defaultDirectory.voices } : {}) }
    for (const [id, dir] of Object.entries(extraDirs)) {
      if (Array.isArray(dir?.voices)) map[id] = dir.voices
    }
    return map
  }, [defaultDirectory.voices, shownEngine, extraDirs])
  const directoriesByEngine = useMemo(() => {
    const map = { [shownEngine]: defaultDirectory }
    for (const [id, dir] of Object.entries(extraDirs)) {
      if (dir) map[id] = { voices: dir.voices, meta: dir.meta, loading: dir.status === 'loading', problem: dir.problem || '' }
    }
    return map
  }, [defaultDirectory, shownEngine, extraDirs])

  const resolveEff = role => resolveRoleVoice(role, shownEngine, null, {
    engines: engineItems,
    catalogsByEngine,
    defaultEngine: shownEngine,
    defaultCatalog: defaultDirectory.voices,
  })
  const narratorEffective = resolveEff(narratorRole)
  const shownEngineLabel = resolveEngineLabel(shownEngine, engineItems, { short: true })

  // 统计本章角色按引擎的当前分布
  const rosterEngineCounts = new Map()
  for (const role of rosterRoles) {
    const eff = resolveEff(role)
    rosterEngineCounts.set(eff.engine, (rosterEngineCounts.get(eff.engine) ?? 0) + 1)
  }
  const orderedRosterMix = sortEnginesLaiVoxFirst(
    [...rosterEngineCounts.keys()].map(id => engineItems.find(e => e.id === id) ?? { id }),
  ).map(item => ({
    engine: item.id,
    label: resolveEngineLabel(item.id, engineItems, { short: true }),
    count: rosterEngineCounts.get(item.id) ?? 0,
  }))
  const isMixedRoster = orderedRosterMix.length > 1
  const mixRosterTooltip = orderedRosterMix.map(m => `${m.label}(${m.count})`).join(' · ')
  const capsuleLabel = shownMode === 'reading'
    ? (narratorEffective.mode === 'pinned'
        ? t('旁白：{voice}（{engine}）', { voice: narratorEffective.voiceName || narratorEffective.voiceId, engine: narratorEffective.engineLabel })
        : t('旁白：自动 · {engine}', { engine: narratorEffective.engineLabel }))
    : isMixedRoster
      ? t('配音阵容 · {count} 角色（{engines} 平台）', { count: rosterRoles.length, engines: orderedRosterMix.length })
      : t('配音阵容 · {count} 角色（{engine}）', { count: rosterRoles.length, engine: orderedRosterMix[0]?.label || shownEngineLabel })

  const usedInBookVoices = useMemo(() => {
    const grouped = new Map()
    for (const item of chapterRolesList) {
      const eff = resolveEff(item)
      if (eff.mode !== 'pinned' || !eff.usable || !eff.voiceId) continue
      const k = `${eff.engine}:${eff.voiceId}`
      const entry = grouped.get(k) ?? {
        engine: eff.engine,
        voiceId: eff.voiceId,
        voiceName: eff.voiceName,
        engineLabel: eff.engineLabel,
        roleNames: [],
      }
      entry.roleNames.push(roleDisplayName(item))
      grouped.set(k, entry)
    }
    return [...grouped.values()]
  }, [chapterRolesList, shownEngine, engineItems, catalogsByEngine, defaultDirectory.voices])

  async function selectDefaultEngine(nextEngine) {
    const prevEngine = w.options.engine
    if (!nextEngine || nextEngine === prevEngine) return
    if (w.roleDraft) {
      w.flashNotice(deferText(() => t('请先保存或放弃角色修改后再切换默认来源')))
      return
    }
    const nextLabel = resolveEngineLabel(nextEngine, engineItems, { short: true })
    const legacyRolesToMigrate = chapterRolesList.filter(role => {
      const ov = role?.voices?.override
      const hasOv = Boolean(ov && typeof ov.engine === 'string' && ov.engine && typeof ov.voiceId === 'string' && ov.voiceId.trim())
      const legacy = prevEngine && typeof role?.voices?.[prevEngine] === 'string' ? role.voices[prevEngine].trim() : ''
      return !hasOv && Boolean(legacy)
    })
    const pinnedNow = chapterRolesList.filter(role => isRoleVoicePinned(role, prevEngine))
    const autoCount = chapterRolesList.filter(role => !isRoleVoicePinned(role, prevEngine)).length
    const hasExistingAudio = Boolean(facts.has)
    const isEmptyBlankChapter = !hasExistingAudio && pinnedNow.length === 0 && chapterRolesList.length <= 1

    if (!isEmptyBlankChapter && autoCount > 0) {
      const summaryParts = [
        t('其余 {count} 个未指定角色将改用「{next}」自动分配', { count: autoCount, next: nextLabel }),
      ]
      if (pinnedNow.length > 0) {
        summaryParts.push(t('{count} 个已指定音色的角色保持原配置不变', { count: pinnedNow.length }))
      }
      if (hasExistingAudio) {
        summaryParts.push(t('仅受影响角色会在更新音频时重做'))
      }
      const choice = await w.decide({
        title: deferText(() => t('未指定角色改用「{next}」？', { next: nextLabel })),
        text: deferText(() => summaryParts.join('；') + '。'),
        choices: [['confirm', deferText(() => t('确认切换'))], [null, deferText(() => t('取消'))]],
      })
      if (choice !== 'confirm') return
    }

    let switched = { ok: true }
    if (typeof w.migrateLegacyVoicesAndSwitchEngine === 'function') {
      switched = await w.migrateLegacyVoicesAndSwitchEngine(prevEngine, nextEngine, legacyRolesToMigrate)
    } else {
      await w.chooseOptions({ engine: nextEngine })
    }
    if (switched?.ok === false) return
    w.flashNotice(deferText(() => t('本书默认配音来源已设为 {next}', { next: nextLabel })))
  }

  const start = (purpose = 'generate', extra = {}) => w.generate(purpose, false, '', { ...(suggestClean && cleanOnce ? { clean: true } : {}), ...extra })
  function runPrimary() {
    if (primary.kind === 'connect') return w.setPanel('production')
    if (primary.kind === 'pause') return w.jobAction(job.id, 'pause')
    if (primary.kind === 'resume') return w.jobAction(job.id, 'resume')
    if (primary.kind === 'instant-switch') return w.applyCachedPlan?.()
    if (primary.kind === 'recast-candidate') {
      setCleanOnce(false)
      const hasLockedLines = Boolean(chapter?.editorial?.lines?.some(l => l.manualLocked))
      return start('cast', {
        editorialProvider: primary.targetProvider,
        candidateMode: true,
        ...(hasLockedLines ? { showPlan: true } : {}),
      })
    }
    if (primary.kind === 'start') {
      setCleanOnce(false)
      return start()
    }
  }
  const pause = job?.state === 'paused' && job.laivoxPause && NEEDS_ACTION.has(job.laivoxPause.kind) ? job.laivoxPause : null
  const keyUnlocked = (w.keySavedAt ?? 0) > 0 && Boolean(job?.id) && !w.resumedAfterKey?.has(job.id)
  const blocked = Boolean(pause)
    && !(pause.kind === 'quota' && dayOpenedFor === job.id)
    && !(pause.kind === 'account' && keyUnlocked)
  const channelFaults = Array.isArray(job?.channelFaults) ? job.channelFaults : []
  const hasChannelFaults = !active && !preparing && channelFaults.length > 0
  // Finishing with Edge: offered when paused or partial and missing non-Edge parts remain.
  const hasUncertainState = Boolean(job?.uncertain || job?.error === 'UNCERTAIN_RESULT')
  const canFill = ['paused', 'partial'].includes(job?.state) && !hasUncertainState && !job.fill && !job.retake && job.purpose === 'generate'
    && (partsLeft(job) > 0 || (!isCustomEngineId(job?.engine) && !(Number(job.total) > 0)))
    && (job?.state === 'partial' ? (Boolean(pause) || Boolean(job.error)) : (Boolean(pause) || (Boolean(job.error) && !job.autoResume)))
    && (job?.engine === 'laivox' || isCustomEngineId(job?.engine) || job?.state === 'partial')
  const showPartialBanner = !active && job?.state === 'partial' && !preparing && !hasChannelFaults
  async function fill(targetEngine = null, targetLabel = '') {
    const left = partsLeft(job)
    const choice = await w.decide({ title: deferText(() => targetEngine ? t('{engine} 剩余段改用 Edge 补完', { engine: targetLabel || targetEngine }) : t('用 Edge 补完剩余段')),
      text: deferText(() => t('{scope}将改用 Edge 音色合成，这一章会有两种音色。以后可随时切换音色或重试原平台。',
        { scope: left > 0 ? t('缺失或失败段') : t('这一章') })),
      choices: [['fill', deferText(() => t('用 Edge 补完'))], [null, deferText(() => t('取消'))]] })
    if (choice === 'fill') await w.jobAction(job.id, 'fill-edge', targetEngine ? { engine: targetEngine } : {})
  }
  const progress = job?.stage === 'cleaning' ? job.counts?.clean : job?.stage === 'scripting' ? job.counts?.cast : job?.synthesis
  const running = job?.state === 'running' && !pending
  const isMixedAudio = facts.mixSummary?.length > 1
  const audioDisplayLabel = isMixedAudio
    ? `${facts.mode ? t(MODE_NAMES[facts.mode]) + ' · ' : ''}${t('混配 {count} 平台', { count: facts.mixSummary.length })}`
    : facts.label
  const audioMixTooltip = isMixedAudio ? formatMixSummary(facts.mixSummary) : ''
  const factsDisplay = isMixedAudio
    ? <Popover
        label={t('查看各平台音频分布')}
        className="lv-mix-trigger"
        placement="bottom-start"
        trigger={<><strong title={audioMixTooltip}>{audioDisplayLabel}</strong><Icon name="ChevronDown" size={12}/></>}>
        {() => <div className="lv-menu lv-mix-popover">
          <strong>{t('当前音频平台分布')}</strong>
          <ul className="lv-mix-popover-list">
            {facts.mixSummary.map(item => <li key={item.engine}><span>{item.label}</span><small>{t('{count} 段', { count: item.count })}</small></li>)}
          </ul>
        </div>}
      </Popover>
    : <strong>{audioDisplayLabel}</strong>
  const showAcceptStale = !active && !preparing && view.audio.has && view.audio.stale && !view.audio.accepted
  const collapsedListen = compactInListen && !expanded && !active && !preparing && Boolean(audioDisplayLabel) && (primary.kind === 'none' || showAcceptStale || view.audio.accepted) && !suggestClean && !hasChannelFaults
  if (collapsedListen) {
    return <section className="lv-production" data-compact={compact} data-listen-collapsed="true" aria-label={t("制作")}>
      <div className="lv-production-main">
        <div className="lv-production-facts">
          <small>{t("当前音频")}</small>
          {factsDisplay}{facts.note && <span data-warn={facts.stale || undefined}>{facts.note}</span>}
        </div>
        <div className="lv-production-actions">
          {chapter?.newerComplete?.id && <button type="button" className="lv-primary" disabled={w.busy} onClick={() => void w.unpinPlaybackJob?.(chapter.newerComplete.id)}>{t('切换到新版')}</button>}
          {showAcceptStale ? <>
            <button type="button" className="lv-primary" disabled={w.busy || Boolean(pending)} onClick={runPrimary}>{primary.label}</button>
            <button type="button" className="lv-subtle" disabled={w.busy} onClick={() => void w.acceptChapterAudio?.()}>{t('保留当前音频（暂不提示）')}</button>
          </> : view.audio.accepted ? (
            <button type="button" className="lv-subtle" disabled={w.busy || Boolean(pending)} onClick={runPrimary}>{t('更新音频')}</button>
          ) : <span className="lv-production-done"><Icon name="Check" size={14}/>{t("已是最新")}</span>}
          <button type="button" className="lv-subtle" onClick={() => setExpanded(true)}>{t("切换模式或重做")}</button>
        </div>
      </div>
    </section>
  }

  const pickedRoleObj = pickingRole
    ? (chapterRolesList.find(r => r.id === pickingRole.id) ?? rosterRoles.find(r => r.id === pickingRole.id) ?? { id: pickingRole.id, name: pickingRole.id === 'narrator' ? '旁白' : pickingRole.id, voices: {} })
    : null
  const pickedEff = pickedRoleObj ? resolveEff(pickedRoleObj) : null

  return <section className="lv-production" data-compact={compact} aria-label={t("制作")}>
    <div className="lv-production-main">
      <div className="lv-production-facts">
        <small>{t("当前音频")}</small>
        {factsDisplay}{facts.note && <span data-warn={facts.stale}>{facts.note}</span>}
      </div>
      <div className="lv-production-options">
        <Popover
          label={shownMode === 'reading' ? t('选择旁白配音来源与音色') : t('本章配音阵容')}
          className="lv-source-pill"
          disabled={w.busy || view.shown.locked}
          placement="bottom-start"
          trigger={<><span className="lv-source-pill-text" title={isMixedRoster ? mixRosterTooltip : capsuleLabel}>{capsuleLabel}</span><Icon name="ChevronDown" size={14}/></>}>
          {close => {
            const visibleRoster = shownMode === 'reading' ? [narratorRole] : rosterRoles.slice(0, 8)
            return <div className="lv-menu lv-roster-popover">
              <div className="lv-roster-popover-head">
                <strong>{shownMode === 'reading' ? t('旁白配音来源') : t('本章配音阵容')}</strong>
                <small className="lv-muted">{shownMode === 'reading'
                  ? t('可为旁白自由选择 LaiVox、第三方或 Edge 任意音色。')
                  : t('可为每个角色自由混配 LaiVox、第三方或 Edge 音色；互不阻塞。')}</small>
              </div>
              {shownMode !== 'reading' && orderedRosterMix.length > 0 && <div className="lv-roster-mix-tags" aria-label={t('配音平台分布')}>
                {orderedRosterMix.map(item => <span key={item.engine} className="lv-tag-badge">{item.label} · {t('{count} 角色', { count: item.count })}</span>)}
              </div>}
              <div className="lv-roster-list">
                {visibleRoster.map(role => {
                  const eff = resolveEff(role)
                  const voiceText = eff.mode === 'pinned'
                    ? (eff.voiceName ? `${eff.engineLabel} · ${eff.voiceName}` : eff.engineLabel)
                    : t('自动 · {engine}', { engine: eff.engineLabel })
                  return <button key={role.id} type="button" className="lv-roster-row" disabled={w.busy || view.shown.locked}
                    onClick={() => { close(); setPickingRole({ id: role.id, engine: eff.engine }) }}>
                    <i className="lv-role-dot" style={{ '--lv-role-color': roleColor(role.id) }} aria-hidden="true"/>
                    <span className="lv-roster-name">{roleDisplayName(role)}</span>
                    <small className="lv-roster-voice" title={voiceText}>{voiceText}</small>
                    <span className="lv-roster-swap">{t('换音色')}</span>
                  </button>
                })}
              </div>
              {shownMode !== 'reading' && rosterRoles.length > 8 && <button type="button" className="lv-link lv-source-add" onClick={() => { close(); w.setPanel('roles') }}>
                {t('查看全部 {count} 个角色 →', { count: rosterRoles.length })}
              </button>}
              <details className="lv-source-fallback-box">
                <summary>{t('本书默认配音来源：{engine}', { engine: shownEngineLabel })}</summary>
                <small className="lv-muted lv-source-popover-tip">{t('仅作用于新章节与未单独指定音色的角色，不会覆盖上方已指定的角色。')}</small>
                {engineItems.map(item => {
                  const value = item.id
                  const label = value === 'edge' ? resolveEngineLabel('edge', engineItems, { short: false }) : (item.label || resolveEngineLabel(value, engineItems))
                  const capNote = value === 'laivox'
                    ? t('支持逐句情感演绎 · 自有音色')
                    : item.isLocal
                      ? t('自建本地配音')
                      : isCustomEngineId(value)
                        ? (item.capabilities?.supportsInstruct ? t('支持逐句语气') : t('不支持逐句语气'))
                        : t('内置在线语音 · 无需账号')
                  const isSelected = shownEngine === value
                  return <button key={value} type="button" className="lv-source-option" aria-pressed={isSelected}
                    disabled={w.busy || view.shown.locked}
                    onClick={() => { close(); void selectDefaultEngine(value) }}>
                    <span className="lv-source-option-head">
                      <strong>{label}{value === 'laivox' && <span className="lv-badge-rec">{t('推荐')}</span>}</strong>
                      {isSelected && <Icon name="Check" size={14}/>}
                    </span>
                    <small>{capNote}</small>
                  </button>
                })}
                <button type="button" className="lv-link lv-source-add" onClick={() => { close(); w.setPanel('custom-engines') }}>
                  {t('+ 添加第三方平台')}
                </button>
              </details>
            </div>
          }}
        </Popover>
        {keyMissing && !active && <>
          <button type="button" className="lv-subtle lv-source-fallback" disabled={w.busy} onClick={() => void selectDefaultEngine('edge')}>
            {t('先用 Edge 制作')}
          </button>
        </>}
        <div className="lv-segmented lv-production-mode" role="group" aria-label={t("制作模式")}>
          {Object.entries(MODE_NAMES).map(([value, label]) => <button key={value} type="button" aria-pressed={shownMode === value}
            disabled={w.busy || view.shown.locked} onClick={() => {
              if (w.options.mode === value && chapter?.playbackJob?.mode === value) return
              if (chapter?.cachedModes?.[value]?.jobId && typeof w.switchPlaybackMode === 'function') void w.switchPlaybackMode(value)
              else if (w.options.mode !== value) void w.chooseOptions({ mode: value })
            }}>{t(label)}</button>)}
        </div>
        {shownMode === 'multi' && !compactInListen && (() => {
          const ep = defaultEditorialProviderFor(chapter, w.keyInfo)
          const cloudOn = ep === 'laivox-cloud'
          const pick = next => {
            if (next === ep || !chapter?.book || typeof w.saveBookPreferences !== 'function') return
            void w.saveBookPreferences(chapter.book, { editorialProvider: next })
          }
          return <div className="lv-segmented lv-production-editorial" role="group" aria-label={t('编剧引擎')}>
            <button type="button" aria-pressed={cloudOn} disabled={w.busy || view.shown.locked}
              title={t('LaiVox 云端精编：跨章人物建档、防漏句校验与细腻逐句演播指令')}
              onClick={() => pick('laivox-cloud')}>{t('云端精编')}</button>
            <button type="button" aria-pressed={!cloudOn} disabled={w.busy || view.shown.locked}
              title={t('本地基础分角：使用 DSH 模型快速生成初稿')}
              onClick={() => pick('builtin')}>{t('本地分角')}</button>
          </div>
        })()}
      </div>
      <div className="lv-production-actions">
        {chapter?.newerComplete?.id && <button type="button" className="lv-primary" disabled={w.busy} onClick={() => void w.unpinPlaybackJob?.(chapter.newerComplete.id)}>{t('切换到新版')}</button>}
        {preparing
          ? <button type="button" className="lv-primary" disabled>{t("正在准备…")}</button>
          : primary.kind === 'none'
          ? <span className="lv-production-done"><Icon name="Check" size={14}/>{t("已是最新")}</span>
          : !(blocked && primary.kind === 'resume') && <button type="button" className="lv-primary" disabled={w.busy || Boolean(pending)} onClick={runPrimary}>{primary.label}</button>}
        {active && <button type="button" disabled={Boolean(pending)} onClick={() => w.jobAction(job.id, 'cancel')}>{t("停止制作")}</button>}
        {showAcceptStale && <button type="button" className="lv-subtle" disabled={w.busy} onClick={() => void w.acceptChapterAudio?.()}>{t('保留当前音频（暂不提示）')}</button>}
        <Popover label={t("更多制作操作")} trigger={<Icon name="Ellipsis"/>} placement="bottom-end" className="lv-icon-button">
          {close => <div className="lv-menu">
            {compactInListen && openStudio && <button onClick={() => { close(); openStudio() }}>{t('去编导台精修')}</button>}
            {!compactInListen && <>
              <button disabled={w.busy || active} title={t('若这章已是新版台词，被删掉的原文上的句子会从列表消失；不会自动重新编剧。')} onClick={() => { close(); void start('clean') }}>{chapter.editorial?.cleaned ? t('重新清洗正文') : t('仅清洗正文')}</button>
              {w.options.mode === 'multi' && <>
                <button disabled={w.busy || active} onClick={() => { close(); void start('cast', { candidateMode: true }) }}>{chapter.editorial?.cast ? t('重新编剧（先对比确认）') : t('只编剧，先检查台词')}</button>
                {chapter.editorial?.cast && <button disabled={w.busy || active} onClick={() => { close(); void start('generate', { forceRecast: true, autoAdoptEditorial: true }) }}>{t('重新编剧并自动更新音频')}</button>}
              </>}
              <button disabled={w.busy || active} onClick={() => { close(); void start('generate', { showPlan: true }) }}>{t("预览制作方案")}</button>
            </>}
            {openQueue && <button onClick={() => { close(); openQueue() }}>{t("查看本章任务")}</button>}
          </div>}
        </Popover>
      </div>
    </div>
    {(primary.hint || primary.warnings.length > 0) && <small className="lv-production-hint">{[primary.hint, ...primary.warnings].filter(Boolean).join(' · ')}</small>}
    {suggestClean && <label className="lv-check lv-production-noise">
      <input type="checkbox" checked={cleanOnce} disabled={w.busy} onChange={event => setCleanOnce(event.target.checked)}/>{t('疑似广告 {count} 行 · 本次一并用 AI 清洗', { count: noise.length })}{w.options.mode === 'multi' && chapter.editorial?.cast ? t('（会重新编剧）') : ''}
    </label>}
    {preparing && !showStatus && <div className="lv-production-status" data-preparing="true">
      <span className="lv-metric-caption" role="status">
        <ActivityMark state="running" stage={w.pendingStart.purpose === 'cast' ? 'scripting' : 'synthesizing'} pending="start"/>{t('正在准备…')}
      </span>
      <LevelBar label={t('制作进度')} progress busy value={0} max={0} tone="accent"/>
    </div>}
    {hasChannelFaults && <ChannelFaultStack
      faults={channelFaults}
      w={w}
      job={job}
      engineItems={engineItems}
      rolesList={rosterRoles}
      onPickRoleVoice={(roleId, eng) => setPickingRole({ id: roleId, engine: eng })}
      onFillEngine={(eng, engLabel) => fill(eng, engLabel)}
    />}
    {showPartialBanner && <div className="lv-production-status" data-partial="true" role="status">
      <span className="lv-metric-caption">
        {t('部分完成 · {done} / {total} 段可收听（部分平台失败已隔离：{reason}）', {
          done: job.synthesis?.done ?? 0,
          total: job.synthesis?.total ?? job.total ?? 0,
          reason: explain(job.error || 'SERVICE_UNAVAILABLE'),
        })}
      </span>
      <div className="lv-inline">
        <button type="button" className="lv-primary" disabled={w.busy || Boolean(pending)} onClick={() => void w.jobAction(job.id, 'resume')}>{t('重试失败段')}</button>
        {canFill && <button type="button" className="lv-subtle" disabled={w.busy || Boolean(pending)} onClick={() => void fill()}>{t('用 Edge 补完剩余段')}</button>}
      </div>
    </div>}
    {showStatus && (() => {
      const barPhase = job.stage === 'cleaning' ? 'cleaning'
        : (job.stage === 'metadata' || (!job.cloudMetaDone && job.stage !== 'synthesizing' && job.cloudPhase === 'metadata')) ? 'metadata'
        : job.stage === 'scripting' ? 'scripting'
        : 'synthesizing'
      const barPhaseLabel = barPhase === 'cleaning' ? t('清洗正文')
        : barPhase === 'metadata' ? t('角色建档')
        : barPhase === 'scripting' ? (job.editorialProvider === 'laivox-cloud' ? t('云端精编') : t('本地分角'))
        : t('语音合成')
      const barErr = job.state === 'paused' && Boolean(job.error)
      return <div className="lv-production-status" data-paused={job.state === 'paused'} data-phase={barPhase}>
        <span className="lv-stage-pill" data-phase={barPhase} data-error={barErr || undefined}>
          {barErr ? <Icon name="CircleAlert" size={13}/>
            : running && barPhase === 'synthesizing' ? <span className="lv-mini-wave" aria-hidden="true"><i/><i/><i/><i/></span>
            : running ? <span className="lv-stage-dot" aria-hidden="true"/>
            : <Icon name="Pause" size={12}/>}
          <span>{barPhaseLabel}</span>
        </span>
        <span className="lv-metric-caption" role="status">
          {jobLine(job, pending)}
        </span>
        <LevelBar label={t('制作进度')} progress busy={running} value={progress?.done} max={progress?.total ?? 0}
          tone={job.error ? 'warn' : !running ? 'muted' : barPhase === 'synthesizing' ? 'accent' : 'ai'}/>
        {job.laivoxPause?.kind === 'held' && job.laivoxPause.until && <small role="status">{t('暂停至 {time}', { time: new Date(job.laivoxPause.until).toLocaleTimeString() })}</small>}
        {job.laivoxPause?.poolReason === 'pace_limit' && job.laivoxPause.nextExtraAt && <small role="status">{t('恢复时间 {time}', { time: new Date(job.laivoxPause.nextExtraAt).toLocaleTimeString() })}</small>}
        {job.state === 'paused' && hasUncertainState && !pending && <div className="lv-inline" role="region" aria-label={t('结果待核对')}>
          <button type="button" className="lv-subtle" disabled={w.busy} onClick={() => void w.jobAction(job.id, 'resolve-uncertain', { decision: 'later' })}>{t('稍后处理')}</button>
          <button type="button" className="lv-subtle" disabled={w.busy} onClick={() => void w.jobAction(job.id, 'resolve-uncertain', { decision: 'skip' })}>{t('跳过缺失块')}</button>
          <button type="button" className="lv-primary" disabled={w.busy} onClick={() => void w.jobAction(job.id, 'resolve-uncertain', { decision: 'regenerate' })}>{t('确认重做缺口')}</button>
        </div>}
        {blocked && !hasUncertainState && !pending && <LaivoxPauseActions w={w} job={job} pause={pause} opened={() => setDayOpenedFor(job.id)} fill={canFill ? () => void fill() : null}
          retry={((pause.kind === 'quota' && !pause.canAuthorize) || pause.kind === 'membership') ? () => void w.jobAction(job.id, 'resume') : null}/>}
        {!blocked && !hasUncertainState && canFill && !pending && <div className="lv-inline"><button type="button" onClick={() => void fill()}>{t("用 Edge 补完剩余段")}</button></div>}
        {(job.error || job.autoResume) && <details><summary>{t("详情")}</summary><JobProgress job={job} actionPending={pending} compactDetail/></details>}
      </div>
    })()}
    {!showStatus && job?.state === 'paused' && hasUncertainState && !pending && <div className="lv-production-status" data-paused="true">
      <div className="lv-inline" role="region" aria-label={t('结果待核对')}>
        <button type="button" className="lv-subtle" disabled={w.busy} onClick={() => void w.jobAction(job.id, 'resolve-uncertain', { decision: 'later' })}>{t('稍后处理')}</button>
        <button type="button" className="lv-subtle" disabled={w.busy} onClick={() => void w.jobAction(job.id, 'resolve-uncertain', { decision: 'skip' })}>{t('跳过缺失块')}</button>
        <button type="button" className="lv-primary" disabled={w.busy} onClick={() => void w.jobAction(job.id, 'resolve-uncertain', { decision: 'regenerate' })}>{t('确认重做缺口')}</button>
      </div>
    </div>}
    {pickingRole && pickedRoleObj && <VoicePicker
      key={pickingRole.id}
      engine={pickedEff?.mode === 'pinned' ? pickedEff.engine : (pickingRole.engine || shownEngine)}
      effectiveEngine={pickedEff?.mode === 'pinned' ? pickedEff.engine : (pickingRole.engine || shownEngine)}
      defaultEngine={shownEngine}
      engines={engineItems}
      directoriesByEngine={directoriesByEngine}
      voice={pickedEff?.mode === 'pinned' ? pickedEff.voiceId : ''}
      narrator={pickingRole.id === 'narrator'}
      book={chapter.book}
      roleName={roleDisplayName(pickedRoleObj)}
      usedInBookVoices={usedInBookVoices}
      favoriteVoices={w.favoriteVoices}
      openSettings={target => w.setPanel(target || 'custom-engines')}
      keyMissing={rawKeyMissing}
      synthQuotaBlocked={hasKnownSynthQuotaBlock(w.keyInfo)}
      packHref={w.keyInfo?.capabilities?.features?.pack !== false ? (w.packLink || w.keyInfo?.packPage || '') : ''}
      onPreparePack={() => w.preparePackLink?.()}
      voiceRevisionOutdated={isRoleVoiceRevisionOutdated(chapter, pickingRole.id, pickedEff)}
      close={() => setPickingRole(null)}
      player={w.player}
      notify={w.flashNotice}
      onChooseSource={(selectedEngine, selectedVoiceId, extra) => w.saveRoleVoice(pickingRole.id, selectedEngine, selectedVoiceId, extra)}/>}
  </section>
}
