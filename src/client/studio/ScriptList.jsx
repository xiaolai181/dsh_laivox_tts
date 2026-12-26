import { isDirectedNeutral, roleDisplayName, roleMatchesQuery } from '../i18n/display.mjs'
import { roleNameKey } from '../../domain/production.mjs'
import { deferText, displayText, translate as t } from '../i18n/locale.mjs'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { RemovedLines } from './RemovedLines.jsx'
import { Icon } from '../components/Icon.jsx'
import { Overlay } from '../components/Overlay.jsx'
import { ScriptRowEditor } from './ScriptRowEditor.jsx'
import { INSTRUCT_PRESETS, presetIntensity } from '../../domain/voice-direction.mjs'
import { insertScriptLine, mergeScriptLines, omitScriptLine, splitScriptLine } from '../../domain/script-edit.mjs'
import { resolveScriptAnchor } from '../../domain/script-lines.mjs'
import { roleColor } from '../stage/roleColor.mjs'
import { segmentChapter, segmentVersion } from '../../domain/segment.mjs'
import { explain, formatBytes, get, post, url } from '../api.mjs'
import { chapterRoles } from '../workbench/state.mjs'
import { marksUnspokenName, pickTakeKey, rowAudio, rowChanged, rowQueued, rowRetakeState, scriptGroups, synthGroups, unspokenSegmentIds } from './scriptAudio.mjs'
import { stripSpeakerPrefix } from '../../domain/spoken-text.mjs'
import { applyPronunciation, resolveInlinePronunciation, stripDisplayMarkup } from '../../domain/pronunciation.mjs'
import { hasPauseMarkup, stripPauseMarkup } from '../../domain/pause-markup.mjs'
import { ScriptInspector } from './ScriptInspector.jsx'
import { edgeDeliveryNote } from '../workbench/enginePitch.mjs'
import { productionView } from '../workbench/productionView.mjs'
import { previewChannel } from '../player/previewChannel.mjs'
import { invalidateMarks } from '../player/useMarks.mjs'
import { rovingIndex } from './roving.mjs'
import { pauseActionSpec } from '../workbench/pauseNotice.mjs'
import { ensurePackLink, notePackOpened, usePackLink, withPackTab } from '../workbench/packLink.mjs'
import { hasKnownSynthQuotaBlock } from '../workbench/laivoxCapabilities.mjs'
import { isRoleVoiceRevisionOutdated, useEngineDirectories, useVoiceDirectory, VoicePicker } from '../editorial/VoicePicker.jsx'
import { effectiveVoices, narratorDefaultFor } from './voiceLabels.mjs'
import { resolveRoleVoice, sortEnginesLaiVoxFirst } from '../../domain/role-voice-resolve.mjs'
import { deriveRoleVoiceState, roleVoiceBadgeLabel } from '../../domain/version-states.mjs'

const labels = { neutral: '平静', happy: '喜悦', sad: '悲伤', angry: '愤怒', afraid: '害怕', tense: '紧张', gentle: '温柔' }

function spokenLine(part, next, roleIds, mode) {
  const cleanText = stripPauseMarkup(resolveInlinePronunciation(part.text).displayText)
  if (part.content != null || !marksUnspokenName(mode)) return cleanText
  const own = part.roleId !== 'narrator' ? stripSpeakerPrefix(cleanText, roleIds.get(part.roleId)?.name) : null
  const tag = part.roleId === 'narrator' && next && next.roleId !== 'narrator' && next.line === part.line && next.start === part.end
    ? stripSpeakerPrefix(cleanText, roleIds.get(next.roleId)?.name) : null
  const mark = own?.stripped ? own : tag?.stripped && tag.text === '' ? tag : null
  if (!mark) return cleanText
  const prefix = cleanText.slice(0, mark.offset)
  return <>{prefix ? <span aria-label={t('这个名字不会被朗读')}>{prefix}</span> : null}{mark.text}</>
}
export function ScriptList({ chapter, roles, draft, setDraft, restoreDraft, stale, textDirty, forceReadOnly = false, readOnlyReason = '', viewContext = null, onSaveViewContext = null, notify, busy, player, newRole, options, generate, jobAction, includeRange = null, wakePoll = null, actions, openSettings, openRoles, openVoices = null, openDay, packPage, onPreparePack, focus, onFocusApplied, pendingCount = 0, confirmSave, saveVoice, narratorSetting, keyInfo, packIdentity: propPackIdentity = '', reviewMarks, onToggleMark, onUndo, onRedo, canUndo = false, canRedo = false, onRefreshChapter, wideLayout = false, selectedPartId = null, onSelectPart = null, openLexicon = null, lexiconRules = null, favoriteVoices = [] }) {
  const listRef = useRef(null)
  const [roleFilter, setRoleFilter] = useState(() => viewContext?.roleFilter ?? '')
  const [search, setSearch] = useState(() => viewContext?.search ?? '')
  const [dialogueOnly, setDialogueOnly] = useState(() => Boolean(viewContext?.dialogueOnly))
  const [markedOnly, setMarkedOnly] = useState(() => Boolean(viewContext?.markedOnly))
  const [needsWorkOnly, setNeedsWorkOnly] = useState(() => Boolean(viewContext?.needsWorkOnly))
  const [takeDrawer, setTakeDrawer] = useState(null)
  const [takeBusyId, setTakeBusyId] = useState('')
  const [selection, setSelection] = useState(new Set())
  const [selecting, setSelecting] = useState(false)
  const [showAllRoleFilters, setShowAllRoleFilters] = useState(false)
  const [filtersExpanded, setFiltersExpanded] = useState(false)
  const prevFilterSigRef = useRef(null)
  const pendingPageScrollRef = useRef(false)
  const [page, setPage] = useState(() => Number.isSafeInteger(viewContext?.page) ? viewContext.page : 0)
  const [query, setQuery] = useState(() => viewContext?.search ?? '')
  useEffect(() => {
    onSaveViewContext?.({ roleFilter, search, dialogueOnly, markedOnly, needsWorkOnly, page })
  }, [roleFilter, search, dialogueOnly, markedOnly, needsWorkOnly, page])
  const [editing, setEditing] = useState(null)
  const [picking, setPicking] = useState(null)
  const [rowFocus, setRowFocus] = useState(0)
  const [plan, setPlan] = useState(null)
  const [planStale, setPlanStale] = useState(false)
  const [planTry, setPlanTry] = useState(0)
  const [aiRefine, setAiRefine] = useState(null)
  const [speakerReview, setSpeakerReview] = useState(null)
  const requestReviewHandoff = useCallback(() => post('laivox/handoff', {}), [])
  const needReviewAiPackLink = Boolean(speakerReview?.errorCode === 'DSH_AI_QUOTA_REQUIRED' && keyInfo?.configured && keyInfo?.packPage && keyInfo?.capabilities?.features?.aiPack !== false)
  const reviewPackIdentity = propPackIdentity || (keyInfo?.configured ? [keyInfo.account ?? '', keyInfo.masked ?? '', ''].join('|') : '')
  const reviewPackHref = usePackLink(keyInfo?.packPage, needReviewAiPackLink, requestReviewHandoff, reviewPackIdentity)
  const reviewAiPackHref = reviewPackHref && reviewPackHref.includes('#h=')
    ? withPackTab(reviewPackHref, 'ai')
    : (keyInfo?.aiPackPage || '')
  const [pendingPartId, setPendingPartId] = useState(null)
  useEffect(() => { setSpeakerReview(null) }, [chapter.id])
  const readOnly = stale || textDirty || busy || forceReadOnly
  const state = (stale ? null : draft) ?? chapter.editorial ?? { removed: [], annotations: {} }
  const version = segmentVersion(chapter.editorial)
  const usingLines = state.version === 3 && Array.isArray(state.lines)
  const lineById = new Map((state.lines ?? []).map(line => [line.id, line]))
  const change = (part, patch) => {
    if ((state.version === 3 || chapter.editorial?.version === 3) && Array.isArray(state.lines ?? chapter.editorial?.lines)) {
      const current = state.lines ?? chapter.editorial.lines
      const lines = current.map(line => {
        if (!(part.sourceIds ?? [part.id]).includes(line.id)) return line
        const next = { ...line, ...patch, id: line.id }
        if ('instruct' in patch && !patch.instruct) delete next.instruct
        const instructChanged = 'instruct' in patch && (patch.instruct || '') !== (line.instruct || '')
        if ((patch.content != null && patch.content !== line.content) || instructChanged || (patch.roleId && patch.roleId !== line.roleId) || (patch.emotion != null && patch.emotion !== line.emotion) || (patch.intensity != null && patch.intensity !== line.intensity)) {
          next.edited = true
          delete next.autoGenerated
        }
        return next
      })
      setDraft({ ...state, version: 3, removed: state.removed ?? chapter.editorial?.removed ?? [], lines })
      return
    }
    const annotations = { ...state.annotations }
    for (const id of part.sourceIds) {
      const previous = annotations[id] ?? { roleId: 'narrator', emotion: 'neutral', intensity: 0 }
      annotations[id] = { ...previous, ...patch, id }
    }
    setDraft({ ...state, version, annotations })
  }
  const segments = useMemo(() => usingLines ? [] : (draft && !stale ? segmentChapter(chapter.text, state.removed, version) : chapter.script), [chapter.text, chapter.script, state.removed, !!draft, stale, usingLines, version])
  const shownDraft = stale ? null : draft
  const groups = useMemo(() => scriptGroups(chapter, shownDraft), [chapter, shownDraft])
  const split = useMemo(() => chapterRoles(roles, groups, null), [roles, groups])
  const view = productionView(chapter, options, { keyMissing: options?.engine === 'laivox' && keyInfo?.configured === false, engines: options?.enginesList })
  const mode = view.shown.mode
  const unspoken = useMemo(() => unspokenSegmentIds(chapter, shownDraft, roles, mode), [chapter, shownDraft, roles, mode])
  const isUnspokenRow = part => (part.sourceIds ?? [part.id]).every(id => unspoken.has(id))
  const engine = view.shown.engine
  const orderedEngines = useMemo(() => {
    const raw = Array.isArray(options?.enginesList) && options.enginesList.length
      ? options.enginesList
      : [
          { id: 'laivox', label: 'LaiVox', isCustom: false, requiresKey: true, configured: keyInfo?.configured !== false },
          { id: 'edge', label: 'Edge 在线语音', isCustom: false, requiresKey: false, configured: true },
        ]
    return sortEnginesLaiVoxFirst(raw)
  }, [options?.enginesList, keyInfo?.configured])
  const activeManifest = orderedEngines.find(item => item.id === engine) ?? null
  const supportsRetake = Boolean(activeManifest?.capabilities?.supportsRetake ?? (engine === 'laivox' || engine.startsWith('custom:')))
  const directory = useVoiceDirectory(engine)
  const edgeDirectory = useVoiceDirectory('edge')
  const extraBoundEngines = useMemo(() => {
    const known = new Set(orderedEngines.map(e => e.id))
    const ids = []
    for (const role of roles ?? []) {
      const ovEng = role?.voices?.override?.engine
      if (ovEng && ovEng !== engine && ovEng !== 'edge' && known.has(ovEng) && !ids.includes(ovEng)) {
        ids.push(ovEng)
      }
    }
    return ids
  }, [roles, engine, orderedEngines])
  const extraDirectories = useEngineDirectories(extraBoundEngines, [engine, 'edge'])
  const catalogsByEngine = useMemo(() => {
    const map = {
      ...(edgeDirectory.voices ? { edge: edgeDirectory.voices } : {}),
      ...(directory.voices ? { [engine]: directory.voices } : {}),
    }
    for (const [id, dir] of Object.entries(extraDirectories)) {
      if (Array.isArray(dir?.voices)) map[id] = dir.voices
    }
    return map
  }, [edgeDirectory.voices, directory.voices, engine, extraDirectories])
  const directoriesByEngine = useMemo(() => {
    const map = {
      edge: edgeDirectory,
      [engine]: directory,
    }
    for (const [id, dir] of Object.entries(extraDirectories)) {
      if (dir) map[id] = { voices: dir.voices, meta: dir.meta, loading: dir.status === 'loading', problem: dir.problem || '' }
    }
    return map
  }, [edgeDirectory, directory, engine, extraDirectories])
  const narratorDefault = narratorDefaultFor(engine, keyInfo?.account, directory.voices, narratorSetting)
  const assigned = useMemo(() => effectiveVoices(chapter, roles, directory.voices, engine, chapter?.voiceRule, narratorDefault), [chapter, roles, directory.voices, engine, narratorDefault])
  const keyMissing = engine === 'laivox' && keyInfo?.configured === false
  const readPlayingKey = () => {
    const snap = player?.getSnapshot?.()
    if (!snap || snap.chapter !== chapter?.id || snap.phase !== 'playing') return null
    const seg = snap.segments?.[snap.n]
    return seg?.id ?? seg?.start ?? snap.n
  }
  const [playingKey, setPlayingKey] = useState(readPlayingKey)
  useEffect(() => {
    setPlayingKey(readPlayingKey())
    return player?.subscribe?.(() => {
      const next = readPlayingKey()
      setPlayingKey(prev => (prev === next ? prev : next))
    })
  }, [player, chapter?.id])
  useEffect(() => {
    if (!focus?.token) return undefined
    if (focus.roleId) setRoleFilter(focus.roleId)
    let resolvedId = focus.partId ?? null
    if (focus.anchor) {
      const hit = resolveScriptAnchor(focus.anchor, groups.map(p => ({ ...p, content: p.content ?? p.text ?? p.source ?? '' })))
      if (hit.match) {
        resolvedId = hit.match.id
        if (!hit.exact || hit.ambiguous) {
          notify?.(deferText(() => t(hit.ambiguous ? '检测到多处相近台词，已定位到最可能的一句，请核对后再修改' : '剧本已更新，已近似定位到相近台词，请核对')))
        }
      } else if (resolvedId == null) {
        notify?.(deferText(() => t('未在新版剧本中找到原台词位置')))
      }
    }
    if (resolvedId != null) {
      const idx = groups.findIndex(part => part.id === resolvedId || (part.sourceIds ?? []).includes(resolvedId))
      const targetPart = idx >= 0 ? groups[idx] : null
      if (targetPart) onSelectPart?.(targetPart.id)
      if (focus.openEdit !== false) setEditing(targetPart ? targetPart.id : resolvedId)
      if (idx >= 0) setPage(Math.floor(idx / 100))
    }
    onFocusApplied?.()
    return undefined
  }, [focus?.token])
  const customDefaultSig = useMemo(
    () => (Array.isArray(options?.enginesList) ? options.enginesList.filter(e => e?.isCustom).map(e => `${e.id}:${e.defaultVoice ?? e.extra?.defaultVoice ?? ''}`).join('|') : ''),
    [options?.enginesList],
  )
  const narratorSig = narratorSetting ? `${narratorSetting.account ?? ''}:${narratorSetting.voiceId ?? ''}` : ''
  const stagedVoiceSig = options?.stagedVoiceSig ?? ''
  const lexiconSig = options?.lexiconRev ?? ''
  const trimSilenceSig = options?.trimSilenceSig ?? ''
  const planConfigKey = [chapter?.id, chapter?.rev, chapter?.rolesRev, chapter?.voiceDirty, chapter?.editorialResultJob, chapter?.playbackJob?.id, chapter?.accepted, chapter?.acceptedPlanSig, chapter?.bookDefaultEngine, chapter?.operation?.id, chapter?.operation?.state, chapter?.operation?.scope, narratorSig, customDefaultSig, engine, mode, stagedVoiceSig, lexiconSig, trimSilenceSig, planTry].join('|')
  const prevPlanConfigRef = useRef('')
  useEffect(() => {
    if (!chapter?.id) return
    const configChanged = prevPlanConfigRef.current && prevPlanConfigRef.current !== planConfigKey
    prevPlanConfigRef.current = planConfigKey
    if (configChanged) setPlanStale(true)
    const abort = new AbortController()
    get('chapter/audio-plan', { id: chapter.id, engine, mode }, abort.signal).then(value => {
      if (!abort.signal.aborted) {
        setPlan(value)
        setPlanStale(false)
      }
    }).catch(() => { if (!abort.signal.aborted) { setPlan(null); setPlanStale(false) } })
    return () => abort.abort()
  }, [chapter?.id, chapter?.rev, chapter?.rolesRev, chapter?.voiceDirty, chapter?.editorialResultJob, chapter?.playbackJob?.id, chapter?.accepted, chapter?.acceptedPlanSig, chapter?.bookDefaultEngine, chapter?.operation?.id, chapter?.operation?.state, chapter?.operation?.scope, chapter?.operation?.synthesis?.done, narratorSig, customDefaultSig, engine, mode, stagedVoiceSig, lexiconSig, trimSilenceSig, planTry])
  useEffect(() => () => {
    const channel = previewChannel()
    const key = String(channel?.currentKey() ?? '')
    if (key.startsWith('line:') || key.startsWith('take:') || key.startsWith('take-active:')) channel.stop()
  }, [])
  async function previewRow(part) {
    const channel = previewChannel()
    if (!channel) return
    const key = 'line:' + part.id
    if (channel.currentKey() === key) { channel.stop(); return }
    const hits = rowAudio(part, plan).hits.filter(row => row[2] === 1 && row[3])
    try {
      await channel.play(key, hits.map(row => async () => {
        const response = await fetch(url('media/clip', { chapter: chapter.id, key: row[3] }), { cache: 'no-store' })
        if (!response.ok) { const error = new Error('CLIP_MISSING'); error.missing = true; throw error }
        return response.blob()
      }))
    } catch (error) {
      if (error?.missing) { notify(deferText(() => t('音频已不可用'))); setPlan(null); return }
      notify(deferText(() => t("试听失败：{v1}", { v1: explain(error) })))
    }
  }
  const partTarget = part => (Number.isSafeInteger(part?.start) && Number.isSafeInteger(part?.end) && part.end > part.start)
    ? { only: { start: part.start, end: part.end }, focusStart: part.start }
    : { partIds: part.sourceIds ?? [part.id], focusStart: Number.isSafeInteger(part?.start) ? part.start : 0 }
  const includePayload = part => (Number.isSafeInteger(part?.start) && Number.isSafeInteger(part?.end) && part.end > part.start)
    ? { start: part.start, end: part.end }
    : { partIds: part.sourceIds ?? [part.id] }
  async function synthesize(part) {
    try { await synthesizePart(part) }
    catch (error) { notify(deferText(() => explain(error))) }
  }
  async function synthesizePart(part) {
    setPendingPartId(part.id)
    try {
      const operation = chapter.operation
      const active = operation && ['queued', 'running', 'paused'].includes(operation.state)
      const modeName = operation?.mode === 'multi' ? '多角色演绎' : '单人朗读'
      const startPart = async () => {
        const result = await generate?.('generate', false, '', partTarget(part))
        if (result?.reason === 'busy') notify(deferText(() => t('正在处理上一个操作')))
        else if (result?.reason === 'pending') notify(deferText(() => t('上一次制作还在确认，请稍候')))
      }
      if (active && operation.engine && operation.engine !== engine) { notify(deferText(() => t('当前任务用的是另一套引擎，先等它结束或停止'))); return }
      if (active && operation.mode && operation.mode !== mode) { notify(deferText(() => t("当前任务是{v1}，先等它结束或停止", { v1: t(modeName) }))); return }
      if (active && operation.retake) { notify(deferText(() => t('本章正在重新合成指定段落，先等它结束或取消'))); return }
      if (active && operation.state === 'paused') {
        if (operation.laivoxPause && ['quota', 'account', 'membership', 'outdated', 'voice'].includes(operation.laivoxPause.kind)) {
          notify(deferText(() => t('这一段要等额度或账号的问题解决后才能继续')))
          return
        }
        if (operation.scope === 'range') {
          const inc = includeRange
            ? await includeRange(operation.id, includePayload(part), undefined, { detailed: true })
            : { included: Boolean((await post('jobs/action', { action: 'include', id: operation.id, ...includePayload(part) }))?.included), cancelled: false }
          if (inc?.cancelled) return
          if (inc?.included) {
            const resumed = jobAction
              ? await jobAction(operation.id, 'resume', { start: part.start })
              : (await post('jobs/action', { id: operation.id, action: 'resume', start: part.start }), { ok: true })
            if (resumed?.cancelled) return
            wakePoll?.({ fast: true })
            await onRefreshChapter?.()
            notify(deferText(() => t('已继续制作，并先做这一段')))
            return
          }
          await startPart()
          return
        }
        const resumed = jobAction
          ? await jobAction(operation.id, 'resume', { start: part.start })
          : (await post('jobs/action', { id: operation.id, action: 'resume', start: part.start }), { ok: true })
        if (resumed?.cancelled) return
        wakePoll?.({ fast: true })
        await onRefreshChapter?.()
        notify(deferText(() => t('已继续制作，并先做这一段')))
        return
      }
      if (active && operation.state === 'queued' && operation.scope !== 'range') {
        notify(deferText(() => t('本章任务已在排队中，稍候会自动开始')))
        return
      }
      const planPartIds = plan?.partIds
      const ownIds = part.sourceIds ?? [part.id]
      const index = plan?.parts?.findIndex((row, idx) => (row[0] < part.end && row[1] > part.start)
        || (Array.isArray(planPartIds?.[idx]) && planPartIds[idx].some(id => ownIds.includes(id)))) ?? -1
      if (active && operation.state === 'running' && operation.scope !== 'range' && index >= 0) {
        await post('jobs/action', { action: 'focus', id: operation.id, n: index })
        wakePoll?.({ fast: true })
        await onRefreshChapter?.()
        notify(deferText(() => t('已优先合成这里，稍候即可收听')))
        return
      }
      if (active && operation.scope === 'range') {
        const inc = includeRange
          ? await includeRange(operation.id, includePayload(part), undefined, { detailed: true })
          : { included: Boolean((await post('jobs/action', { action: 'include', id: operation.id, ...includePayload(part) }))?.included), cancelled: false }
        if (inc?.cancelled) return
        if (inc?.included) {
          wakePoll?.({ fast: true })
          await onRefreshChapter?.()
          notify(deferText(() => t('已加入当前制作任务')))
          return
        }
        await startPart()
        return
      }
      if (!active) await startPart()
    } finally {
      setPendingPartId(current => (current === part.id ? null : current))
    }
  }
  // Listening is the judge: a part that already has audio can be made again.
  // LaiVox gives a different take each time; the old audio stays until the new
  // one is stored. Edge answers the same text with the same audio, so it is not offered.
  async function retake(part) {
    setPendingPartId(part.id)
    try {
      const result = await generate?.('generate', false, '', { ...partTarget(part), retake: true, clean: false, keepDrafts: true })
      if (result?.ok) notify(deferText(() => t('正在重新合成这一段，完成后替换原来的音频')))
      else if (result?.reason === 'busy') notify(deferText(() => t('正在处理上一个操作')))
      else if (result?.reason === 'pending') notify(deferText(() => t('上一次制作还在确认，请稍候')))
    } catch (error) { notify(deferText(() => explain(error))) }
    finally { setPendingPartId(current => (current === part.id ? null : current)) }
  }
  async function saveAndRetake(part) {
    if (pendingCount > 1) {
      const choice = await confirmSave?.({
        title: deferText(() => t('保存并重做本句？')),
        text: deferText(() => t('会一并保存 {count} 处修改，只重做这一句。', { count: pendingCount })),
        choices: [['save', deferText(() => t('保存并重做'))], [null, deferText(() => t('取消'))]],
      })
      if (choice !== 'save') return
    }
    try {
      const result = await generate?.('generate', false, '', { ...partTarget(part), clean: false })
      if (result?.reason === 'busy') notify(deferText(() => t('正在处理上一个操作')))
      else if (result?.reason === 'pending') notify(deferText(() => t('上一次制作还在确认，请稍候')))
    } catch (error) { notify(deferText(() => explain(error))) }
  }
  const retakeStateOf = part => rowRetakeState(part, chapter.operation, mode, engine)
  const removedDirty = Boolean(draft) && [...new Set([...(chapter.editorial?.removed ?? []), ...(state.removed ?? [])])].some(id => new Set(chapter.editorial?.removed ?? []).has(id) !== new Set(state.removed ?? []).has(id))
  const retakeBlock = chapter.operation && ['queued', 'running'].includes(chapter.operation.state) ? t('本章制作结束后可以重新合成')
    : chapter.operation?.state === 'paused' ? t('本章有已暂停的任务，先继续或取消后再重新合成')
    : removedDirty ? t('已移除的行有未保存修改，先保存或放弃') : ''
  function lineFacts(part) {
    const changed = Boolean(draft) && !stale && rowChanged(part, usingLines ? state.lines : state.annotations, usingLines ? chapter.editorial?.lines : chapter.editorial?.annotations)
    const audio = rowAudio(part, plan)
    const retakeState = changed ? null : retakeStateOf(part)
    const queued = !changed && !retakeState && audio.audio !== 'ready' && rowQueued(part, chapter.operation, mode, engine)
    const text = isUnspokenRow(part) ? t('这个名字不会被朗读')
      : changed ? (mode === 'reading' ? t('已修改 · 单人朗读不使用') : t('已修改 · 保存后重新合成这一行'))
      : retakeState === 'active' ? t('重新合成中')
      : retakeState === 'paused' ? (chapter.operation?.error ? t('重新合成失败') : t('重新合成已暂停'))
      : queued ? t('排队中')
      : plan?.status === 'ok' ? (audio.audio === 'ready' ? t('已合成') : audio.audio === 'partial' ? t('部分已合成') : t('未合成')) : ''
    const edge = !changed && audio.hits.some(row => row[4] === 'edge') ? t(' · Edge 补完') : ''
    return { changed, audio, retakeState, status: text + edge }
  }
  const isMarkedRow = part => Boolean(reviewMarks && (part.sourceIds ?? [part.id]).some(id => reviewMarks.has(id)))
  const markedCount = groups.filter(isMarkedRow).length
  const filtered = groups.filter(part => {
    if (roleFilter && part.roleId !== roleFilter) return false
    if (dialogueOnly && part.roleId === 'narrator') return false
    if (markedOnly && !isMarkedRow(part)) return false
    if (needsWorkOnly) {
      const facts = lineFacts(part)
      if (!facts.changed && facts.audio.audio === 'ready') return false
    }
    const term = search.trim()
    if (term && !part.text.includes(term)) return false
    return true
  })
  const filterSig = `${roleFilter}|${search}|${dialogueOnly ? 1 : 0}|${markedOnly ? 1 : 0}|${needsWorkOnly ? 1 : 0}`
  useEffect(() => {
    if (prevFilterSigRef.current === null) {
      prevFilterSigRef.current = filterSig
      return
    }
    if (prevFilterSigRef.current === filterSig) return
    prevFilterSigRef.current = filterSig
    setPage(0)
  }, [filterSig])
  useLayoutEffect(() => {
    if (!pendingPageScrollRef.current) return
    pendingPageScrollRef.current = false
    const listEl = listRef.current
    const room = listEl?.closest?.('.lv-scene-room')
    if (!listEl || !room) return
    const stickyH = parseFloat(getComputedStyle(room).getPropertyValue('--lv-studio-sticky-h')) || 48
    const top = listEl.getBoundingClientRect().top - room.getBoundingClientRect().top + room.scrollTop - stickyH - 12
    room.scrollTop = Math.max(0, top)
  }, [page])
  function batchChange(patch) {
    const sourceIds = groups.filter(part => selection.has(part.id)).flatMap(part => part.sourceIds)
    if (!sourceIds.length) return
    change({sourceIds}, patch)
    notify(deferText(() => t('已写入草稿，尚未保存')))
  }
  const max = Math.max(0, Math.ceil(filtered.length / 100) - 1)
  const shown = Math.min(page, max)
  const pageRows = filtered.slice(shown * 100, shown * 100 + 100)
  const focusIndex = pageRows.length ? Math.min(rowFocus, pageRows.length - 1) : 0
  function onRowKey(event) {
    if (event.defaultPrevented) return
    const target = event.target
    if (target.closest('input, textarea, select, [contenteditable="true"]')) return
    if (event.key === 'Escape') {
      if (editing == null) return
      event.preventDefault()
      event.stopPropagation()
      setEditing(null)
      listRef.current?.querySelectorAll('article')[focusIndex]?.focus()
      return
    }
    if (event.key === 'Enter' && target.tagName === 'ARTICLE') {
      event.preventDefault()
      const part = pageRows[focusIndex]
      if (part) setEditing(editing === part.id ? null : part.id)
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const next = rovingIndex(event.key, focusIndex, pageRows.length)
    setRowFocus(next)
    const row = listRef.current?.querySelectorAll('article')[next]
    row?.focus({ preventScroll: true })
    row?.scrollIntoView({ block: 'nearest' })
  }
  const searchKey = roleNameKey(query)
  const listedRoles = split.inChapter.filter(role => roleMatchesQuery(role, searchKey))
  const roleIds = new Map(roles.map(role => [role.id, role]))
  const resolveEffective = role => resolveRoleVoice(role, engine, assigned, {
    engines: orderedEngines,
    catalogsByEngine,
    defaultEngine: engine,
    defaultCatalog: directory.voices,
  })
  function partRetakeInfo(part) {
    const role = roleIds.get(part?.roleId) ?? { id: part?.roleId || 'narrator', voices: {} }
    const eff = resolveEffective(role)
    const rowEngine = eff?.engine || engine
    const manifest = orderedEngines.find(item => item.id === rowEngine) ?? null
    const supported = Boolean(manifest?.capabilities?.supportsRetake ?? (rowEngine === 'laivox' || rowEngine.startsWith('custom:')))
    return { engine: rowEngine, supported }
  }
  function lineVoice(roleId) {
    const role = roleIds.get(roleId)
    if (!role) return t('自动')
    const eff = resolveEffective(role)
    if (eff.reason === 'engine_removed') return t('原平台已移除 · {engine}', { engine: eff.engineLabel })
    if (!eff.usable) return t('{name} · 音色不可用', { name: eff.voiceName || t('未设置') })
    if (eff.mode === 'pinned') return eff.voiceName ? `${eff.voiceName} · ${eff.engineLabel}` : eff.engineLabel
    if (keyMissing && eff.engine === 'laivox') return t('连接 LaiVox 后分配')
    return eff.voiceName ? t('自动 · {name} · {engine}', { name: eff.voiceName, engine: eff.engineLabel }) : t('自动 · {engine}', { engine: eff.engineLabel })
  }
  const pickerAutomatic = useMemo(() => {
    if (!picking) return ''
    const stripped = roles.map(role => {
      if (role.id !== picking) return role
      const voices = { ...role.voices }
      delete voices.override
      delete voices[engine]
      return { ...role, voices }
    })
    return effectiveVoices(chapter, stripped, directory.voices, engine, chapter?.voiceRule, narratorDefault)?.get(picking) || ''
  }, [picking, roles, chapter, directory.voices, engine, narratorDefault])
  const canPickVoice = roleId => {
    if (!saveVoice || (roleId !== 'narrator' && !chapter.roles?.some(role => role.id === roleId))) return false
    const eff = resolveEffective(roleIds.get(roleId) ?? { id: roleId, voices: {} })
    // 即便主引擎是未连接的 LaiVox，也允许跨平台选声或从 LaiVox 切往第三方/Edge。
    return Boolean(eff)
  }
  const usedInBookVoices = useMemo(() => {
    const groupedVoices = new Map()
    for (const item of roles ?? []) {
      const eff = resolveEffective(item)
      if (eff.mode !== 'pinned' || !eff.usable || !eff.voiceId) continue
      const k = `${eff.engine}:${eff.voiceId}`
      const entry = groupedVoices.get(k) ?? {
        engine: eff.engine,
        voiceId: eff.voiceId,
        voiceName: eff.voiceName,
        engineLabel: eff.engineLabel,
        roleNames: [],
      }
      entry.roleNames.push(roleDisplayName(item))
      groupedVoices.set(k, entry)
    }
    return [...groupedVoices.values()]
  }, [roles, engine, assigned, orderedEngines, catalogsByEngine, directory.voices])
  async function toggleTakeDrawer(part, key, { forceOpen = false, focusInspector = false } = {}) {
    if (!key) return
    if (!forceOpen && takeDrawer?.partId === part.id && takeDrawer?.key === key) { setTakeDrawer(null); return }
    if (focusInspector) {
      onSelectPart?.(part.id)
      if (takeDrawer?.partId === part.id && takeDrawer?.key === key) {
        try { document.querySelector('.lv-inspector .lv-take-drawer')?.scrollIntoView({ block: 'nearest' }) } catch {}
        return
      }
    }
    setTakeDrawer({ partId: part.id, key, loading: true, error: '', active: null, takes: [], voiceHistory: [] })
    try {
      const partIdNum = Number.isSafeInteger(part.sourceIds?.[0]) ? part.sourceIds[0] : (Number.isSafeInteger(part.id) ? part.id : null)
      const res = await get('chapter/takes', { chapter: chapter.id, key, ...(partIdNum !== null ? { partId: partIdNum } : {}) })
      setTakeDrawer({ partId: part.id, key, loading: false, error: '', active: res?.active ?? null, takes: res?.takes ?? [], voiceHistory: Array.isArray(res?.voiceHistory) ? res.voiceHistory : [] })
      if (focusInspector) {
        requestAnimationFrame(() => {
          try { document.querySelector('.lv-inspector .lv-take-drawer')?.scrollIntoView({ block: 'nearest' }) } catch {}
        })
      }
    } catch (error) {
      setTakeDrawer({ partId: part.id, key, loading: false, error: deferText(() => explain(error)), active: null, takes: [], voiceHistory: [] })
    }
  }
  async function previewTake(key, takeId = null) {
    const channel = previewChannel()
    if (!channel) return
    const channelKey = takeId ? `take:${takeId}` : `take-active:${key}`
    if (channel.currentKey() === channelKey) { channel.stop(); return }
    try {
      await channel.play(channelKey, [async signal => {
        const endpoint = takeId
          ? url('media/take', { chapter: chapter.id, takeId })
          : url('media/clip', { chapter: chapter.id, key })
        const response = await fetch(endpoint, { signal, cache: 'no-store' })
        if (!response.ok) throw new Error('TAKE_NOT_FOUND')
        return response.blob()
      }])
    } catch (error) {
      notify(deferText(() => t('试听失败：{v1}', { v1: explain(error) })))
    }
  }
  async function activateTakeChoice(key, takeId) {
    setTakeBusyId(takeId)
    try {
      const res = await post('chapter/takes/activate', { chapter: chapter.id, key, takeId, expectedRev: chapter.rev })
      setTakeDrawer(current => current?.key === key ? { ...current, active: res.active, takes: res.takes ?? [] } : current)
      setPlanTry(value => value + 1)
      player?.invalidateAudio?.(chapter.id)
      invalidateMarks(chapter?.playbackJob?.id || null)
      await onRefreshChapter?.()
      notify(deferText(() => t('已切换为当前版本')))
    } catch (error) {
      notify(deferText(() => explain(error)))
    } finally { setTakeBusyId('') }
  }
  async function deleteTakeChoice(key, takeId) {
    setTakeBusyId(takeId)
    try {
      const res = await post('chapter/takes/delete', { chapter: chapter.id, key, takeId })
      setTakeDrawer(current => current?.key === key ? { ...current, active: res.active, takes: res.takes ?? [] } : current)
      setPlanTry(value => value + 1)
      notify(deferText(() => t('已删除该历史版本')))
    } catch (error) {
      notify(deferText(() => explain(error)))
    } finally { setTakeBusyId('') }
  }
  function mergeMarkedRanges(list) {
    const sorted = [...list].sort((a, b) => a.start - b.start || a.end - b.end)
    const out = []
    for (const item of sorted) {
      const last = out.at(-1)
      if (last && item.start <= last.end) last.end = Math.max(last.end, item.end)
      else out.push({ ...item })
    }
    return out.slice(0, 200)
  }
  async function retakeMarked() {
    const markedParts = groups.filter(part => isMarkedRow(part) && !isUnspokenRow(part)
      && ((Number.isSafeInteger(part.start) && Number.isSafeInteger(part.end) && part.end > part.start)
        || Boolean(part.sourceIds?.length || Number.isSafeInteger(part.id))))
    if (!markedParts.length) { notify(deferText(() => t('没有可重新合成的已标记句'))); return }
    const targets = markedParts.filter(part => partRetakeInfo(part).supported || rowAudio(part, plan).audio !== 'ready')
    if (!targets.length) {
      notify(deferText(() => t('Edge 引擎对相同文本输出一致，请修改台词或语气后再保存重做')))
      return
    }
    const anyRetake = targets.some(part => partRetakeInfo(part).supported)
    const rangeParts = targets.filter(part => Number.isSafeInteger(part.start) && Number.isSafeInteger(part.end) && part.end > part.start)
    const idParts = targets.filter(part => !(Number.isSafeInteger(part.start) && Number.isSafeInteger(part.end) && part.end > part.start))
    const ranges = mergeMarkedRanges(rangeParts.map(part => ({ start: part.start, end: part.end })))
    const partIds = [...new Set(idParts.flatMap(part => part.sourceIds ?? [part.id]))].slice(0, 200)
    const focusStart = ranges[0]?.start ?? (Number.isSafeInteger(targets[0]?.start) ? targets[0].start : 0)
    try {
      const result = await generate?.('generate', false, '', {
        ...(ranges.length ? { ranges } : {}),
        ...(partIds.length ? { partIds } : {}),
        focusStart,
        ...(anyRetake ? { retake: true } : {}),
        clean: false, keepDrafts: true,
      })
      if (result?.ok) notify(deferText(() => t('已加入已标记句重新合成队列')))
      else if (result?.reason === 'busy') notify(deferText(() => t('正在处理上一个操作')))
      else if (result?.reason === 'pending') notify(deferText(() => t('上一次制作还在确认，请稍候')))
    } catch (error) { notify(deferText(() => explain(error))) }
  }
  function v3Base() {
    return {
      version: 3,
      removed: state.removed ?? chapter.editorial?.removed ?? [],
      omittedRanges: state.omittedRanges ?? chapter.editorial?.omittedRanges ?? [],
      lines: state.lines ?? chapter.editorial?.lines ?? [],
    }
  }
  function handleSplit(part, caret) {
    const base = v3Base()
    const result = splitScriptLine(base.lines, part.id, caret, chapter.text)
    if (!result) { notify(deferText(() => t('请在句中可拆分位置拆分（左右均需含可朗读文字）'))); return }
    setDraft({ ...state, ...base, lines: result.lines })
    if (takeDrawer?.partId === part.id) setTakeDrawer(null)
  }
  function handleMergeNext(part) {
    const base = v3Base()
    const result = mergeScriptLines(base.lines, part.id, chapter.text)
    if (!result) { notify(deferText(() => t('仅相邻且同一说话人的两句可合并'))); return }
    setDraft({ ...state, ...base, lines: result.lines })
    if (takeDrawer?.partId === part.id) setTakeDrawer(null)
  }
  function handleInsertAfter(part, contentText) {
    const base = v3Base()
    const result = insertScriptLine(base.lines, part.id, { roleId: part.roleId, content: contentText })
    if (!result) { notify(deferText(() => t('插入内容不能为空且需含可朗读文字'))); return }
    setDraft({ ...state, ...base, lines: result.lines })
    onSelectPart?.(result.createdId)
    if (!wideLayout) setEditing(result.createdId)
  }
  function handleOmit(part) {
    const base = v3Base()
    const prevIdx = base.lines.findIndex(item => item.id === part.id)
    const result = omitScriptLine(base, part.id)
    if (!result) return
    setDraft({ ...state, ...base, lines: result.lines, omittedRanges: result.omittedRanges })
    const fallback = result.lines[Math.min(Math.max(0, prevIdx), result.lines.length - 1)]?.id ?? null
    onSelectPart?.(fallback)
    if (editing === part.id) setEditing(null)
    if (takeDrawer?.partId === part.id) setTakeDrawer(null)
  }
  function controls(part, label) {
    const currentLines = state.lines ?? chapter.editorial?.lines ?? []
    const canStructureEdit = (usingLines || chapter.editorial?.version === 3) && !readOnly && part.sourceIds?.length === 1 && Array.isArray(currentLines)
    const idx = canStructureEdit ? currentLines.findIndex(item => item.id === part.id) : -1
    const canMergeNext = canStructureEdit && idx >= 0 && idx + 1 < currentLines.length && currentLines[idx + 1]?.roleId === part.roleId
    const rowRole = roleIds.get(part.roleId) ?? { id: part.roleId, voices: {} }
    const rowEff = resolveEffective(rowRole)
    const rowEngine = rowEff?.mode === 'pinned' && rowEff?.engine ? rowEff.engine : engine
    const rowEngineMeta = orderedEngines.find(item => item.id === rowEngine)
    const rowSupportsInstruct = Boolean(rowEngineMeta?.capabilities?.supportsInstruct ?? (rowEngine === 'laivox'))
    return <ScriptRowEditor part={part} roles={listedRoles} others={split.others} disabled={readOnly} label={label} change={patch=>change(part,patch)} newRole={newRole} engine={rowEngine} supportsInstruct={rowSupportsInstruct}
      canStructureEdit={canStructureEdit} canMergeNext={canMergeNext}
      onSplit={caret => handleSplit(part, caret)} onMergeNext={() => handleMergeNext(part)}
      onInsertAfter={txt => handleInsertAfter(part, txt)} onOmit={() => handleOmit(part)}/>
  }
  function insertPauseTag(part, tag = '[pause:600ms]') {
    if (readOnly || !(usingLines || chapter.editorial?.version === 3)) return
    const current = String(part.content ?? part.text ?? '')
    change(part, { content: `${current}${tag}` })
    notify?.(deferText(() => t('已插入停顿标签，保存后合成生效')))
  }
  function insertPronunciationTag(part, term, alias) {
    if (readOnly || !(usingLines || chapter.editorial?.version === 3)) return
    const current = String(part.content ?? part.text ?? '')
    const idx = current.indexOf(term)
    const nextContent = idx >= 0
      ? `${current.slice(0, idx)}[[${term}|${alias}]]${current.slice(idx + term.length)}`
      : `${current}[[${term}|${alias}]]`
    change(part, { content: nextContent })
    notify?.(deferText(() => t('已插入行内注音，保存后合成生效')))
  }
  function openAiRefine(partIds) {
    const cleanIds = [...new Set(partIds.filter(id => Number.isSafeInteger(id)))]
    if (!cleanIds.length) return
    if (cleanIds.length > 20) { notify?.(deferText(() => t('单次 AI 语气建议最多选择 20 行台词，请缩小选区范围。'))); return }
    setAiRefine({ lineIds: cleanIds, goal: '', busy: false, result: null, error: '' })
  }
  async function runAiRefine(goalOverride) {
    if (!aiRefine || aiRefine.busy) return
    const nextGoal = goalOverride !== undefined ? goalOverride : aiRefine.goal
    setAiRefine(cur => cur ? { ...cur, goal: nextGoal, busy: true, error: '', result: null } : cur)
    try {
      const currentLines = usingLines ? (state.lines ?? chapter.editorial?.lines) : undefined
      const res = await post('editorial/refine-selection', {
        chapterId: chapter.id,
        lineIds: aiRefine.lineIds,
        goal: nextGoal,
        ...(currentLines ? { currentDraftLines: currentLines } : {}),
      })
      setAiRefine(cur => cur ? { ...cur, busy: false, result: res } : cur)
    } catch (err) {
      setAiRefine(cur => cur ? { ...cur, busy: false, error: deferText(() => explain(err)) } : cur)
    }
  }
  function adoptAiRefine() {
    const patches = aiRefine?.result?.patches ?? []
    if (!patches.length) { setAiRefine(null); return }
    const byId = new Map(patches.map(p => [p.lineId, p]))
    let adoptedCount = 0
    if ((state.version === 3 || chapter.editorial?.version === 3) && Array.isArray(state.lines ?? chapter.editorial?.lines)) {
      const current = state.lines ?? chapter.editorial.lines
      const lines = current.map(line => {
        const p = byId.get(line.id)
        if (!p || line.manualLocked) return line
        const next = { ...line, edited: true }
        delete next.autoGenerated
        if (p.roleId) next.roleId = p.roleId
        if (p.emotion) {
          next.emotion = p.emotion
          if (p.emotion === 'neutral' && !Number.isInteger(p.intensity)) next.intensity = 0
          else if (p.emotion !== 'neutral' && !Number.isInteger(p.intensity) && (next.intensity ?? 0) === 0) next.intensity = 1
        }
        if (Number.isInteger(p.intensity)) next.intensity = next.emotion === 'neutral' ? 0 : p.intensity
        if (p.instruct !== undefined) next.instruct = p.instruct
        if (Number.isInteger(p.pauseMs) && p.pauseMs >= 50 && p.pauseMs <= 5000) {
          const base = String(next.content ?? line.text ?? '')
          if (!base.includes(`[pause:${p.pauseMs}ms]`)) next.content = `${base}[pause:${p.pauseMs}ms]`
        }
        adoptedCount++
        return next
      })
      if (!adoptedCount) { setAiRefine(null); notify?.(deferText(() => t('本次未返回可修改项。'))); return }
      // Commit batch as a single draft snapshot so Ctrl+Z undoes the whole refine pass.
      setDraft({ ...state, version: 3, removed: state.removed ?? chapter.editorial?.removed ?? [], lines })
    } else {
      const annotations = { ...state.annotations }
      for (const p of patches) {
        const prev = annotations[p.lineId] ?? { id: p.lineId, roleId: 'narrator', emotion: 'neutral', intensity: 0 }
        if (prev.manualLocked) continue
        const patchObj = {}
        if (p.roleId) patchObj.roleId = p.roleId
        if (p.emotion) {
          patchObj.emotion = p.emotion
          if (p.emotion === 'neutral' && !Number.isInteger(p.intensity)) patchObj.intensity = 0
          else if (p.emotion !== 'neutral' && !Number.isInteger(p.intensity) && (prev.intensity ?? 0) === 0) patchObj.intensity = 1
        }
        if (Number.isInteger(p.intensity)) patchObj.intensity = (patchObj.emotion ?? prev.emotion) === 'neutral' ? 0 : p.intensity
        if (p.instruct !== undefined) patchObj.instruct = p.instruct
        if (!Object.keys(patchObj).length) continue
        annotations[p.lineId] = { ...prev, ...patchObj, id: p.lineId }
        adoptedCount++
      }
      if (!adoptedCount) { setAiRefine(null); notify?.(deferText(() => t('本次未返回可修改项。'))); return }
      setDraft({ ...state, version, annotations })
    }
    setAiRefine(null)
    notify?.(deferText(() => t('已采纳 {count} 条 AI 润色建议到草稿（可 Ctrl+Z 一键撤销）', { count: adoptedCount })))
  }
  function openSpeakerReviewConfirm() {
    if (busy || readOnly) return
    if (draft) {
      notify?.(deferText(() => t('请先保存或放弃当前台词草稿，再进行说话人复核。')))
      return
    }
    setSpeakerReview({
      confirming: true,
      busy: false,
      error: '',
      errorCode: '',
      suggestions: [],
      selected: new Set(),
      skippedWindows: [],
      resumeIndex: null,
      adoptedCount: 0,
      chapterId: chapter.id,
      rev: chapter.rev,
      rolesRev: chapter.rolesRev,
      staleVersion: false,
    })
  }
  async function executeSpeakerReview(startIndex = 0) {
    if (busy || readOnly) return
    if (draft) {
      notify?.(deferText(() => t('请先保存或放弃当前台词草稿，再进行说话人复核。')))
      return
    }
    const baseChapterId = chapter.id
    const baseRev = chapter.rev
    const baseRolesRev = chapter.rolesRev
    setSpeakerReview({
      confirming: false,
      busy: true,
      error: '',
      errorCode: '',
      suggestions: [],
      selected: new Set(),
      skippedWindows: [],
      resumeIndex: null,
      adoptedCount: 0,
      chapterId: baseChapterId,
      rev: baseRev,
      rolesRev: baseRolesRev,
      staleVersion: false,
    })
    try {
      const res = await post('chapter/speaker-review', {
        chapter: baseChapterId,
        startIndex,
        confirmed: true,
        baseRev,
        baseRolesRev,
      })
      const list = Array.isArray(res?.suggestions) ? res.suggestions : []
      setSpeakerReview({
        confirming: false,
        busy: false,
        error: '',
        errorCode: '',
        suggestions: list,
        selected: new Set(list.map(item => item.lineId)),
        skippedWindows: Array.isArray(res?.skippedWindows) ? res.skippedWindows : [],
        resumeIndex: Number.isInteger(res?.resumeIndex) ? res.resumeIndex : null,
        adoptedCount: 0,
        chapterId: baseChapterId,
        rev: Number.isInteger(res?.rev) ? res.rev : baseRev,
        rolesRev: Number.isInteger(res?.rolesRev) ? res.rolesRev : baseRolesRev,
        staleVersion: false,
      })
    } catch (err) {
      const code = err?.code || err?.message || ''
      setSpeakerReview(cur => cur ? { ...cur, confirming: false, busy: false, errorCode: code, error: deferText(() => explain(err)) } : cur)
    }
  }
  function resolveReviewRoleId(suggestion) {
    if (suggestion?.narration) return 'narrator'
    if (suggestion?.character_id) {
      const byCid = roles.find(r => r?.meta?.cloudCharacterId === suggestion.character_id || r?.id === suggestion.character_id)
      if (byCid) return byCid.id
    }
    const targetName = typeof suggestion?.to === 'string' ? suggestion.to.trim() : ''
    if (targetName) {
      const k = roleNameKey(targetName)
      const byName = roles.find(r => roleNameKey(r.name) === k)
      if (byName) return byName.id
    }
    return null
  }
  function adoptSpeakerReview() {
    if (!speakerReview || speakerReview.busy || speakerReview.confirming) return
    if (draft
      || speakerReview.chapterId !== chapter?.id
      || speakerReview.rev !== chapter?.rev
      || speakerReview.rolesRev !== chapter?.rolesRev) {
      const msg = deferText(() => t('复核期间剧本或角色已变更，请重新复核。'))
      setSpeakerReview(cur => cur ? { ...cur, staleVersion: true, errorCode: 'VERSION_CONFLICT', error: msg } : cur)
      notify?.(msg)
      return
    }
    const chosen = speakerReview.suggestions.filter(s => speakerReview.selected.has(s.lineId))
    if (!chosen.length) { setSpeakerReview(null); return }
    const fixByLine = new Map()
    for (const s of chosen) {
      const roleId = resolveReviewRoleId(s)
      if (roleId) fixByLine.set(s.lineId, roleId)
    }
    if (!fixByLine.size) {
      notify?.(deferText(() => t('选中的建议未能匹配到已有角色，可直接在右侧面板手动改派。')))
      return
    }
    const current = state.lines ?? chapter.editorial?.lines ?? []
    let adoptedCount = 0
    const lines = current.map(line => {
      const nextRole = fixByLine.get(line.id)
      if (!nextRole || line.roleId === nextRole) return line
      adoptedCount += 1
      const next = { ...line, roleId: nextRole, edited: true }
      delete next.autoGenerated
      return next
    })
    if (!adoptedCount) {
      setSpeakerReview(null)
      notify?.(deferText(() => t('这些台词已经是对应说话人，无需调整。')))
      return
    }
    setDraft({ ...state, version: 3, removed: state.removed ?? chapter.editorial?.removed ?? [], lines })
    setSpeakerReview(cur => cur ? { ...cur, adoptedCount } : null)
  }
  async function syncAdoptedReview() {
    setSpeakerReview(null)
    if (typeof generate === 'function') {
      await generate('generate', false, '', { preconfirmed: true })
    }
  }
  const activePart = (selectedPartId != null ? filtered.find(part => part.id === selectedPartId) : null) ?? pageRows[focusIndex] ?? pageRows[0] ?? null
  const activePartIndex = activePart ? groups.indexOf(activePart) : -1
  const activeFacts = activePart ? lineFacts(activePart) : null
  const activeReady = Boolean(activePart && plan?.status === 'ok' && !activeFacts?.changed && activeFacts?.audio?.audio === 'ready')
  const activeLexiconHits = useMemo(() => {
    if (!activePart || !lexiconRules?.length) return []
    return applyPronunciation(activePart.text, lexiconRules).hits
  }, [activePart, lexiconRules])
  const supportsV3Content = usingLines || chapter.editorial?.version === 3
  const rowsList = <div className="lv-script" ref={listRef} onKeyDown={onRowKey}>{pageRows.map((part, index) => {
      const { roleId, emotion } = part
      const number = groups.indexOf(part) + 1
      const facts = lineFacts(part)
      const ready = plan?.status === 'ok' && !facts.changed && facts.audio.audio === 'ready'
      const speaker = roleDisplayName(roleIds.get(roleId)) ?? (roleId === 'narrator' ? t('旁白') : t('待改派'))
      const op = chapter.operation
      const opPending = op ? actions?.get(op.id) : null
      const retakeError = facts.retakeState === 'paused' && op?.error ? explain(op.retryAfter ? { message: op.error, retryAfter: op.retryAfter } : op.error) : ''
      const pauseSpec = facts.retakeState === 'paused' ? pauseActionSpec(op?.laivoxPause, packPage) : null
      const readyHits = facts.audio.hits.filter(row => row[2] === 1 && row[3])
      const archiveCount = readyHits.reduce((sum, row) => sum + (plan?.takeCounts?.[row[3]] ?? 0), 0)
      const takeKey = pickTakeKey(facts.audio.hits, plan?.takeCounts)
      const marked = isMarkedRow(part)
      const drawerOpen = takeDrawer?.partId === part.id
      const isSelected = activePart?.id === part.id
      const isPlayingRow = playingKey !== null && ((part.sourceIds ?? [part.id]).includes(playingKey) || part.start === playingKey)
      const hasInlinePron = resolveInlinePronunciation(part.text).inlineCount > 0
      const hasPause = hasPauseMarkup(part.text)
      return <article key={part.id} tabIndex={selecting ? undefined : (index === focusIndex ? 0 : -1)} style={{'--lv-role-color':roleColor(part.roleId)}} data-dialogue={part.roleId !== 'narrator'} data-review-marked={marked || undefined} data-selected={wideLayout && isSelected || undefined} data-playing={isPlayingRow || undefined} onClick={() => onSelectPart?.(part.id)} onFocus={() => { setRowFocus(index); onSelectPart?.(part.id) }}>
        {selecting && <input className="lv-script-check" type="checkbox" aria-label={t("选择第 {v1} 段", { v1: number })} checked={selection.has(part.id)} onChange={e=>setSelection(current=>{const next=new Set(current);if(e.target.checked) next.add(part.id);else next.delete(part.id);return next})}/>}
        <div className="lv-script-who"><span>{number} · {speaker}</span><small>{isDirectedNeutral(part) ? t('随演播指令') : <>{part.intensity===2?t('强烈 · '):''}{t(labels[emotion] ?? labels.neutral)}</>}</small><small>{lineVoice(roleId)}{(() => {
          const aff = Array.isArray(chapter?.audioDiff?.affectedRoleIds) ? chapter.audioDiff.affectedRoleIds : []
          const dirtyRole = Boolean(chapter?.playbackStale && !chapter?.accepted && aff.includes(roleId))
          const updRole = Boolean(chapter?.operation && ['queued', 'running'].includes(chapter.operation.state) && dirtyRole)
          const badge = roleVoiceBadgeLabel(deriveRoleVoiceState({ audioDirty: dirtyRole, updating: updRole }))
          return badge ? <span className="lv-status-pill" data-tone="warn">{t(badge)}</span> : null
        })()}{canPickVoice(roleId) && <>{" "}<button type="button" className="lv-link" disabled={busy} onClick={e => { e.stopPropagation(); setPicking(roleId) }}>{t('换音色')}</button></>}</small>{(hasInlinePron || hasPause) && <div className="lv-script-tags">{hasInlinePron && <span className="lv-tag-badge">{t('多音标注')}</span>}{hasPause && <span className="lv-tag-badge">{t('停顿')}</span>}</div>}{!wideLayout && onToggleMark && <button type="button" className="lv-link lv-mark-btn" aria-pressed={marked} onClick={() => void onToggleMark(part.id)}><Icon name="Flag"/>{" " + (marked ? t('已标记') : t('标记修改'))}</button>}</div>
        <div className="lv-script-main">
          <p>{spokenLine(part, groups[number], roleIds, mode)}</p>
          {usingLines && part.source && <details className="lv-script-source"><summary>{t("对照原文")}</summary><p>{part.source}</p></details>}
          <button className="lv-direction" onClick={()=> wideLayout ? onSelectPart?.(part.id) : setEditing(part.id)}>{part.instruct ? '— '+part.instruct : t('旧版语气')}</button>
          {retakeError && <small className="lv-script-error" role="alert">{retakeError}</small>}
        </div>
        <div className="lv-script-actions">
          {facts.status && <small className="lv-script-status" data-error={Boolean(retakeError) || undefined}>{facts.status}</small>}
          <button className="lv-subtle" aria-expanded={!wideLayout && editing === part.id} aria-label={t("调整第 {v1} 段", { v1: number })} onClick={() => { if (wideLayout) onSelectPart?.(part.id); else setEditing(editing === part.id ? null : part.id) }}>{wideLayout ? (isSelected ? t('精修中') : t('精修')) : (editing === part.id ? t('收起') : t('调整'))}</button>
          {!isUnspokenRow(part) && plan?.status === 'ok' && facts.audio.audio !== 'ready' && <button disabled={pendingPartId === part.id || Boolean((chapter.operation?.laivoxPause && ['quota', 'account', 'membership', 'outdated', 'voice'].includes(chapter.operation.laivoxPause.kind) && chapter.operation.state === 'paused') || (chapter.operation?.retake && ['queued', 'running', 'paused'].includes(chapter.operation.state)))} onClick={() => synthesize(part)}>{pendingPartId === part.id ? t('正在准备…') : chapter.operation?.state === 'running' && chapter.operation?.scope !== 'range' && chapter.operation?.mode === mode ? t('先合成这段') : t('合成这段')}</button>}
          {facts.retakeState === 'active' && jobAction && <span className="lv-script-retake-actions">
            <button type="button" className="lv-subtle" disabled={Boolean(opPending)} aria-label={t('取消重新合成第 {v1} 段', { v1: number })} onClick={() => void jobAction(op.id, 'cancel')}>{opPending === 'cancel' ? t('正在取消') : t('取消')}</button>
          </span>}
          {facts.retakeState === 'paused' && jobAction && <span className="lv-script-retake-actions">
            {pauseSpec?.type === 'settings' && openSettings && <button type="button" className="lv-primary" onClick={openSettings}>{t(pauseSpec.label)}</button>}
            {pauseSpec?.type === 'openDay' && openDay && <button type="button" className="lv-primary" onClick={openDay}>{t(pauseSpec.label)}</button>}
            {pauseSpec?.type === 'roles' && openRoles && <button type="button" className="lv-primary" onClick={openRoles}>{t(pauseSpec.label)}</button>}
            {pauseSpec?.type === 'link' && <a className="lv-link" href={pauseSpec.href} target="_blank" rel="noopener noreferrer" onPointerEnter={onPreparePack} onFocus={onPreparePack} onClick={() => notePackOpened()}>{t(pauseSpec.label)}</a>}
            <button type="button" className="lv-subtle" disabled={Boolean(opPending)} aria-label={t('重试重新合成第 {v1} 段', { v1: number })} onClick={() => void jobAction(op.id, 'resume')}>{opPending === 'resume' ? t('正在继续') : t('重试')}</button>
            <button type="button" className="lv-subtle" disabled={Boolean(opPending)} aria-label={t('取消重新合成第 {v1} 段', { v1: number })} onClick={() => void jobAction(op.id, 'cancel')}>{opPending === 'cancel' ? t('正在取消') : t('取消')}</button>
          </span>}
          {facts.changed && mode !== 'reading' && <button disabled={busy} onClick={() => void saveAndRetake(part)}>{t('保存并重做本句')}</button>}
          <span className="lv-script-extra">
            {ready && <button className="lv-script-preview" aria-label={t("试听第 {v1} 段", { v1: number })} onClick={() => previewRow(part)}><Icon name="Play"/></button>}
            {ready && (archiveCount > 0 || drawerOpen) && <button type="button" className="lv-subtle" {...(wideLayout ? {} : { 'aria-expanded': drawerOpen })} onClick={() => void toggleTakeDrawer(part, takeKey, { forceOpen: wideLayout, focusInspector: wideLayout })}><Icon name="Layers"/>{" " + t('版本 ({count})', { count: 1 + Math.max(archiveCount, takeDrawer?.partId === part.id ? takeDrawer.takes.length : 0) })}</button>}
            {(() => {
              const rowRetake = partRetakeInfo(part)
              return ready && rowRetake.supported && !facts.retakeState && <button className="lv-subtle" disabled={busy || pendingPartId === part.id || Boolean(retakeBlock)}
                title={retakeBlock || (rowRetake.engine === 'laivox' ? t('再合成一次这一段，听感会不同；计入 LaiVox 用量') : t('再合成一次这一段'))}
                aria-label={t("重新合成第 {v1} 段", { v1: number })} onClick={() => retake(part)}>{pendingPartId === part.id ? t('正在准备…') : t("重新合成")}</button>
            })()}
          </span>
        </div>
        {!wideLayout && editing === part.id && <div className="lv-script-editor-slot">
          {controls(part, t("第 {v1} 段", { v1: number }))}
          {part.sourceIds.length > 1 && <details className="lv-script-detail"><summary>{t("分别调整片段")}</summary>
            {part.sourceIds.map(id => <div className="lv-script-fragment" key={id}>
              <p>{stripDisplayMarkup((usingLines ? lineById.get(id)?.content : segments[id]?.text) ?? '')}</p>
              {controls({ ...(usingLines ? lineById.get(id) : segments[id]), ...(usingLines ? {} : state.annotations?.[id]), sourceIds: [id], text: usingLines ? lineById.get(id)?.content : segments[id]?.text, content: usingLines ? lineById.get(id)?.content : undefined }, t("原始片段 {v1} ", { v1: id + 1 }))}
            </div>)}
          </details>}
        </div>}
        {!wideLayout && drawerOpen && <div className="lv-take-drawer" role="region" aria-label={t('音频版本对比')}>
          {takeDrawer.loading ? <small role="status">{t('正在读取历史版本…')}</small>
            : takeDrawer.error ? <small role="alert" className="lv-error">{displayText(takeDrawer.error)}</small>
            : <>
              {takeDrawer.active && <div className="lv-take-row" data-active="true">
                <div className="lv-take-meta">
                  <strong>{t('当前版本')}</strong>
                  <small>{takeDrawer.active.codec} · {formatBytes(takeDrawer.active.bytes)}{takeDrawer.active.frames && takeDrawer.active.rate ? ` · ${(takeDrawer.active.frames / takeDrawer.active.rate).toFixed(1)}s` : ''}</small>
                </div>
                <div className="lv-inline">
                  <button type="button" className="lv-subtle" onClick={() => void previewTake(takeDrawer.key)}><Icon name="Play"/>{" " + t('试听')}</button>
                </div>
              </div>}
              {takeDrawer.takes.length === 0 && <small className="lv-muted">{t('暂无归档历史版本。')}</small>}
              {takeDrawer.takes.map(tk => <div key={tk.id} className="lv-take-row">
                <div className="lv-take-meta">
                  <span>{tk.created ? new Date(tk.created).toLocaleTimeString() : t('历史版本')}</span>
                  <small>{tk.codec} · {formatBytes(tk.bytes)}{tk.frames && tk.rate ? ` · ${(tk.frames / tk.rate).toFixed(1)}s` : ''}</small>
                </div>
                <div className="lv-inline">
                  <button type="button" className="lv-subtle" onClick={() => void previewTake(takeDrawer.key, tk.id)}><Icon name="Play"/>{" " + t('试听')}</button>
                  <button type="button" className="lv-primary" disabled={Boolean(takeBusyId)} onClick={() => void activateTakeChoice(takeDrawer.key, tk.id)}>{t('设为当前版本')}</button>
                  <button type="button" className="lv-subtle" disabled={Boolean(takeBusyId)} onClick={() => void deleteTakeChoice(takeDrawer.key, tk.id)}>{t('删除版本')}</button>
                </div>
              </div>)}
            </>}
        </div>}
      </article>
    })}</div>
  const activeLinesList = state.lines ?? chapter.editorial?.lines ?? []
  const activeCanStructure = Boolean(activePart && supportsV3Content && !readOnly && activePart.sourceIds?.length === 1 && Array.isArray(activeLinesList))
  const activeStructIdx = activeCanStructure ? activeLinesList.findIndex(item => item.id === activePart.id) : -1
  const activeCanMergeNext = activeCanStructure && activeStructIdx >= 0 && activeStructIdx + 1 < activeLinesList.length && activeLinesList[activeStructIdx + 1]?.roleId === activePart.roleId
  const activeFragments = activePart?.sourceIds?.length > 1 ? activePart.sourceIds.map(id => {
    const raw = usingLines ? lineById.get(id) : segments[id]
    return {
      id,
      text: stripDisplayMarkup((usingLines ? raw?.content : raw?.text) ?? ''),
      part: { ...raw, ...(usingLines ? {} : state.annotations?.[id]), sourceIds: [id], text: usingLines ? raw?.content : raw?.text, content: usingLines ? raw?.content : undefined },
      label: t('原始片段 {v1} ', { v1: id + 1 }),
    }
  }) : null
  const inspectorExtraActions = activePart && onToggleMark ? <button type="button" className="lv-subtle lv-mark-btn" aria-pressed={isMarkedRow(activePart)} onClick={() => void onToggleMark(activePart.id)}><Icon name="Flag"/>{" " + (isMarkedRow(activePart) ? t('已标记') : t('标记修改'))}</button> : null
  const chapterMixEngines = new Set(split.inChapter.map(role => resolveEffective(role).engine))
  const hasMixedFilters = chapterMixEngines.size > 1
  const hasAnyRetakeable = groups.some(part => partRetakeInfo(part).supported)
  const visibleRoleFilters = useMemo(() => {
    if (showAllRoleFilters || split.inChapter.length <= 6) return split.inChapter
    const top = split.inChapter.slice(0, 6)
    if (roleFilter && !top.some(r => r.id === roleFilter)) {
      const activeRole = split.inChapter.find(r => r.id === roleFilter)
      if (activeRole) return [...top, activeRole]
    }
    return top
  }, [showAllRoleFilters, split.inChapter, roleFilter])
  const staleFilteredParts = useMemo(() => {
    if (plan?.status !== 'ok') return []
    return groups.filter(part => !isUnspokenRow(part) && rowAudio(part, plan).audio !== 'ready')
  }, [groups, plan])
  const staleFilteredCount = staleFilteredParts.length
  async function resynthFilteredStale() {
    const targets = filtered.filter(part => !isUnspokenRow(part) && (plan?.status !== 'ok' || rowAudio(part, plan).audio !== 'ready'))
    const ids = [...new Set(targets.flatMap(part => (Array.isArray(part.sourceIds) && part.sourceIds.length ? part.sourceIds : [part.id])).filter(id => Number.isSafeInteger(id) && id >= 0))]
    if (!ids.length) return
    try {
      await generate?.('generate', false, '', { partIds: ids })
    } catch (error) {
      notify(deferText(() => explain(error)))
    }
  }
  function checkHistoryVoiceUsable(entry) {
    if (!entry?.voiceId || !entry?.engine) return { usable: false, reason: t('音色信息不完整') }
    const role = activePart ? roleIds.get(activePart.roleId) : null
    if (role?.voices?.locked) return { usable: false, reason: t('当前角色已锁定音色') }
    const list = catalogsByEngine?.[entry.engine] ?? (entry.engine === engine ? directory.voices : null)
    if (Array.isArray(list) && list.length > 0) {
      const found = list.find(item => item.id === entry.voiceId)
      if (!found) return { usable: false, reason: t('旧音色已删除或不在当前目录中') }
      if (found.usable === false) return { usable: false, reason: t('旧音色当前不可用（槽位受限）') }
    }
    return { usable: true, reason: '' }
  }
  async function switchHistoryVoice(entry) {
    const roleId = entry?.roleId || activePart?.roleId
    if (!roleId || !entry?.engine || !entry?.voiceId) return
    try {
      await saveVoice?.(roleId, entry.engine, entry.voiceId, { override: { engine: entry.engine, voiceId: entry.voiceId } })
      setPlanTry(value => value + 1)
    } catch (error) {
      notify(deferText(() => explain(error)))
    }
  }
  const activeFilterCount = (roleFilter ? 1 : 0) + (dialogueOnly ? 1 : 0)
  const showQuickMarked = markedCount > 0 || markedOnly
  const showQuickStale = staleFilteredCount > 0 || needsWorkOnly
  const hasCurrentModeBaseline = plan?.status === 'ok'
    ? plan.hasCompleteBaseline === true
    : (chapter?.planMode === mode ? chapter?.hasCompleteBaseline === true : false)
  const filtersBar = <div className="lv-script-filters">
      <div className="lv-script-filter-main">
        <input aria-label={t("搜索台词")} value={search} onChange={e=>setSearch(e.target.value)} placeholder={t("搜索台词")}/>
        <button type="button" className="lv-chip" aria-expanded={filtersExpanded} aria-pressed={filtersExpanded || activeFilterCount > 0} onClick={() => setFiltersExpanded(v => !v)}>
          {activeFilterCount > 0 ? t('筛选 ({count})', { count: activeFilterCount }) : t('筛选')}
        </button>
        {showQuickMarked && <button type="button" className="lv-chip" aria-pressed={markedOnly} onClick={() => setMarkedOnly(!markedOnly)}>{t('只看已标记 ({count})', { count: markedCount })}</button>}
        {showQuickStale && <button type="button" className="lv-chip" aria-pressed={needsWorkOnly} onClick={() => setNeedsWorkOnly(!needsWorkOnly)}>{staleFilteredCount > 0 ? (hasCurrentModeBaseline ? t('待更新 ({count} 句)', { count: staleFilteredCount }) : t('待合成 ({count} 句)', { count: staleFilteredCount })) : t('只看未合成 / 已修改')}</button>}
        <button type="button" aria-pressed={selecting} onClick={()=>{setSelecting(!selecting);setSelection(new Set())}}>{t("批量选择")}</button>
      </div>
      {(needsWorkOnly && filtered.length > 0 && staleFilteredCount > 0 || markedCount > 0 && plan?.status === 'ok') && <div className="lv-inline lv-script-filter-actions">
        {needsWorkOnly && filtered.length > 0 && staleFilteredCount > 0 && (
          <button type="button" className="lv-primary" disabled={busy || readOnly} onClick={() => void resynthFilteredStale()}>
            {t('批量重合成当前筛选的 {count} 句', { count: filtered.filter(p => !isUnspokenRow(p) && rowAudio(p, plan).audio !== 'ready').length || staleFilteredCount })}
          </button>
        )}
        {markedCount > 0 && plan?.status === 'ok' && <button type="button" className="lv-primary" disabled={busy || Boolean(retakeBlock && hasAnyRetakeable)} onClick={() => void retakeMarked()}>{t('重做已标记句 ({count})', { count: markedCount })}</button>}
      </div>}
      {filtersExpanded && <div className="lv-script-filter-drawer">
        <div className="lv-chip-row"><button className="lv-chip" aria-pressed={!roleFilter} onClick={()=>setRoleFilter('')}>{t("全部")}</button>{visibleRoleFilters.map(role=>{
          const roleEff = resolveEffective(role)
          return <button className="lv-chip" key={role.id} aria-pressed={roleFilter===role.id} onClick={()=>setRoleFilter(role.id)}><i className="lv-role-dot" style={{'--lv-role-color':roleColor(role.id)}}/>{roleDisplayName(role)} · {groups.filter(part=>part.roleId===role.id).length}{hasMixedFilters && <small className="lv-chip-engine">· {roleEff.engineLabel}</small>}</button>
        })}{split.inChapter.length > 6 && <button type="button" className="lv-chip" aria-expanded={showAllRoleFilters} onClick={() => setShowAllRoleFilters(v => !v)}>{showAllRoleFilters ? t('收起') : t('展开全部角色 ({count})', { count: split.inChapter.length })}</button>}</div>
        <div className="lv-inline">
          <label className="lv-check"><input type="checkbox" checked={dialogueOnly} onChange={e=>setDialogueOnly(e.target.checked)}/>{t("只看对白")}</label>
          {!showQuickMarked && <button type="button" className="lv-chip" aria-pressed={markedOnly} onClick={() => setMarkedOnly(!markedOnly)}>{t('只看已标记 ({count})', { count: markedCount })}</button>}
          {!showQuickStale && <button type="button" className="lv-chip" aria-pressed={needsWorkOnly} onClick={() => setNeedsWorkOnly(!needsWorkOnly)}>{t('只看未合成 / 已修改')}</button>}
        </div>
      </div>}
      {selecting && <div className="lv-inline"><span>{t("已选") + " "}{selection.size}{" " + t("段")}</span><button disabled={readOnly} onClick={()=>setSelection(new Set(filtered.map(part=>part.id)))}>{t("全选筛选结果")}</button>
        <select aria-label={t("批量改派说话人")} disabled={readOnly || !selection.size} value="" onChange={e=>batchChange({roleId:e.target.value})}><option value="">{t("改派说话人")}</option>{roles.map(role=><option key={role.id} value={role.id}>{roleDisplayName(role)}</option>)}</select>
        <select aria-label={t("批量设置情绪")} disabled={readOnly || !selection.size} value="" onChange={e => { const value = e.target.value; if (!INSTRUCT_PRESETS[value]) return; batchChange({ emotion: value, intensity: presetIntensity(value, 0), instruct: undefined }) }}><option value="">{t("设置情绪")}</option>{Object.entries(labels).map(([id,label])=><option key={id} value={id}>{t(label)}</option>)}</select>
        <button disabled={readOnly || !selection.size} onClick={()=>batchChange({instruct:undefined})}>{t("清除语气")}</button>
        <button type="button" className="lv-primary" disabled={readOnly || !selection.size} onClick={() => openAiRefine(groups.filter(p => selection.has(p.id)).flatMap(p => p.sourceIds ?? [p.id]))}><Icon name="Sparkles" size={14}/>{" " + t('AI 语气建议 ({count})', { count: selection.size })}</button></div>}
    </div>
  const workbench = wideLayout ? <div className="lv-script-workbench">
    <div className="lv-script-center">{filtersBar}{rowsList}</div>
    <ScriptInspector
      part={activePart}
      number={activePartIndex + 1}
      roles={roles}
      lineVoice={lineVoice}
      canPickVoice={canPickVoice}
      onPickVoice={setPicking}
      onNewRole={newRole}
      engine={engine}
      effectiveVoice={activePart ? resolveEffective(roleIds.get(activePart.roleId) ?? { id: activePart.roleId, voices: {} }) : null}
      orderedEngines={orderedEngines}
      keyMissing={keyInfo?.configured === false}
      openSettings={openSettings}
      onOpenVoices={openVoices}
      supportsRetake={activePart ? partRetakeInfo(activePart).supported : supportsRetake}
      supportsV3Content={supportsV3Content}
      canStructureEdit={activeCanStructure}
      canMergeNext={activeCanMergeNext}
      onSplit={caret => activePart && handleSplit(activePart, caret)}
      onMergeNext={() => activePart && handleMergeNext(activePart)}
      onInsertAfter={txt => activePart && handleInsertAfter(activePart, txt)}
      onOmit={() => activePart && handleOmit(activePart)}
      mode={mode}
      readOnly={readOnly}
      facts={activeFacts}
      ready={activeReady}
      retakeBlock={retakeBlock}
      busy={busy}
      lexiconHits={activeLexiconHits}
      onChange={change}
      onInsertPause={supportsV3Content ? insertPauseTag : null}
      onInsertPronunciation={supportsV3Content ? insertPronunciationTag : null}
      onPreviewRow={previewRow}
      onSynthesize={synthesize}
      onRetake={retake}
      onOpenLexicon={openLexicon}
      takeDrawer={takeDrawer}
      takeCounts={plan?.takeCounts}
      onLoadTakes={toggleTakeDrawer}
      onPreviewTake={previewTake}
      onActivateTake={activateTakeChoice}
      onDeleteTake={deleteTakeChoice}
      onSwitchHistoryVoice={switchHistoryVoice}
      checkHistoryVoiceUsable={checkHistoryVoiceUsable}
      takeBusyId={takeBusyId}
      onAiRefine={part => openAiRefine(part.sourceIds ?? [part.id])}
      fragments={activeFragments}
      renderFragmentEditor={frag => controls(frag.part, frag.label)}
      extraActions={inspectorExtraActions}
      pendingPart={Boolean(activePart && pendingPartId === activePart.id)}
      onCancelRetake={chapter.operation?.id && jobAction ? () => void jobAction(chapter.operation.id, 'cancel') : null}
      retakeCancelling={actions?.get(chapter.operation?.id) === 'cancel'}
    />
  </div> : <div className="lv-script-center">{filtersBar}{rowsList}</div>
  return <section className="lv-editor" aria-label={t("角色与台词")}>
    {forceReadOnly && readOnlyReason && <p className="lv-studio-hint" role="status">{readOnlyReason}</p>}
    <div className="lv-heading"><small>{synthGroups(chapter, shownDraft, roles, mode).length}{" " + t("段 · 按当前模式：")}{mode === 'multi' ? t('多角色演绎') : t('单人朗读')}{chapter.media?.length ? t(" · 当前音轨 {n} 段", { n: chapter.media.length }) : ''} · {draft ? t('修改尚未保存') : t(wideLayout ? '点击任意一句，在右侧精修' : '点击「调整」编辑配音')}{planStale ? t(" · 正在重新核算…") : plan?.status === 'ok' ? t(" · 已合成 {v1} / {v2} 段", { v1: groups.filter(part => !isUnspokenRow(part) && rowAudio(part, plan).audio === 'ready' && !rowChanged(part, usingLines ? state.lines : state.annotations, usingLines ? chapter.editorial?.lines : chapter.editorial?.annotations)).length, v2: groups.filter(part => !isUnspokenRow(part)).length }) : ''}</small>
      {engine === 'edge' && mode === 'multi' && <small>{edgeDeliveryNote('multi')}</small>}
      <div className="lv-inline">
        {mode === 'multi' && usingLines && activeLinesList.length > 0 && (
          <button type="button" className="lv-subtle" disabled={busy || readOnly}
            title={draft ? t('请先保存当前台词修改后再复核') : undefined}
            onClick={openSpeakerReviewConfirm}>
            <Icon name="Sparkles" size={14}/>{" " + t('LaiVox 说话人复核')}
          </button>
        )}
        {(usingLines || canUndo || canRedo) && <>
          <button type="button" className="lv-subtle" disabled={readOnly || !canUndo} title="Ctrl+Z" onClick={() => onUndo?.()}><Icon name="Undo2"/>{" " + t('撤销')}</button>
          <button type="button" className="lv-subtle" disabled={readOnly || !canRedo} title="Ctrl+Shift+Z" onClick={() => onRedo?.()}><Icon name="Redo2"/>{" " + t('重做')}</button>
        </>}
        {draft && <>
          <button disabled={busy} onClick={() => setDraft(null)}>{t("放弃台词草稿")}</button>
          {stale && <button disabled={busy} onClick={() => restoreDraft?.()}>{t("恢复我的修改")}</button>}
          {stale && <button onClick={() => navigator.clipboard.writeText(JSON.stringify(draft.version === 3 ? draft.lines : draft.annotations, null, 2))
            .then(() => notify(deferText(() => t('已复制台词标注草稿'))), () => notify(deferText(() => t('无法访问剪贴板。'))))}>{t("复制台词标注")}</button>}
        </>}
      </div>
    </div>
    {mode === 'multi' && Boolean(chapter.editorial?.cast || (usingLines && activeLinesList.length > 0)) && <small className="lv-muted">{chapter.editorial?.provider === 'laivox-cloud'
      ? t('由 LaiVox 云端精编生成；支持整章说话人复核，也可随时在右侧微调。')
      : t('当前台词由本地基础分角生成，可在右侧微调；也可启用 LaiVox 云端精编或整章说话人复核。')}</small>}
    {stale && <p role="status">{t("本章已有新结果。可以恢复仍对得上的修改，或放弃草稿。")}</p>}
    {textDirty && <p role="status">{t("正文有未保存修改。请先保存正文，再编辑新台词。")}</p>}
    <RemovedLines chapter={chapter} state={state} setDraft={setDraft} readOnly={readOnly}/>
    {roles.length > 40 && <label>{t("筛选可改派的角色")}<input value={query} onChange={event => setQuery(event.target.value)} placeholder={t("输入角色名查看更多")}/></label>}
    {plan?.status === 'needs-script' && <p role="status">{t("多角色演绎还没有可用台词，开始制作时会先编剧。")}</p>}
    {plan?.status === 'pending' && <p role="status">{t("正在准备这一章的分段，好了会显示哪些已经合成。")}</p>}
    {plan?.status === 'clean' && <p role="status">{t("开启了清洗，要等这次制作开始后才能判断哪些段已有音频。")}</p>}
    {mode === 'reading' && <p role="status">{t("当前是单人朗读，角色和语气不会用到。")}</p>}
    {retakeBlock && hasAnyRetakeable && plan?.status === 'ok' && groups.some(part => rowAudio(part, plan).audio === 'ready') && <p role="status">{retakeBlock}</p>}
    {plan?.status === 'needs-engine' && <p role="status">{plan.reason ? explain(plan.reason) : t("开始制作后，会显示哪些段已经合成。")}<button type="button" onClick={() => setPlanTry(value => value + 1)}>{t("重试")}</button></p>}
    {workbench}
    <div className="lv-inline">
      {shown > 0 && <button onClick={() => { pendingPageScrollRef.current = true; setPage(shown - 1) }}>{t("上一页")}</button>}
      {shown < max && <button onClick={() => { pendingPageScrollRef.current = true; setPage(shown + 1) }}>{t("下一页")}</button>}
    </div>
    {picking && (() => {
      const targetRole = roleIds.get(picking) ?? { id: picking, name: '', voices: {} }
      const targetEff = resolveEffective(targetRole)
      return <VoicePicker
        key={picking}
        engine={targetEff.mode === 'pinned' ? targetEff.engine : engine}
        effectiveEngine={targetEff.mode === 'pinned' ? targetEff.engine : engine}
        defaultEngine={engine}
        engines={orderedEngines}
        directoriesByEngine={directoriesByEngine}
        voice={targetEff.mode === 'pinned' ? targetEff.voiceId : ''}
        narrator={picking === 'narrator'}
        automatic={pickerAutomatic}
        automaticName={directory.voices?.find(voice => voice.id === pickerAutomatic)?.name || pickerAutomatic}
        book={chapter.book}
        roleName={roleDisplayName(targetRole)}
        usedInBookVoices={usedInBookVoices}
        favoriteVoices={favoriteVoices}
        openSettings={openSettings}
        keyMissing={keyInfo?.configured === false}
        synthQuotaBlocked={hasKnownSynthQuotaBlock(keyInfo)}
        packHref={keyInfo?.capabilities?.features?.pack !== false ? (packPage || keyInfo?.packPage || '') : ''}
        onPreparePack={onPreparePack}
        voiceRevisionOutdated={isRoleVoiceRevisionOutdated(chapter, picking, targetEff)}
        close={() => setPicking(null)}
        player={player}
        notify={notify}
        onChooseSource={(selectedEngine, selectedVoiceId, extra) => saveVoice(picking, selectedEngine, selectedVoiceId, extra)}/>
    })()}
    {aiRefine && <Overlay title={t('AI 语气建议')} close={() => !aiRefine.busy && setAiRefine(null)}>
      <div className="lv-panel-content">
        <small>{t('已选 {count} 句台词；仅生成局部草稿供参考，效果有限，可随时撤销，不改动原文文字。', { count: aiRefine.lineIds.length })}</small>
        <div className="lv-chip-row" role="group" aria-label={t('常用语气方向')}>
          {['紧张对峙', '温柔旁白', '增强情感张力', '添加自然停顿'].map(preset => <button key={preset} type="button" className="lv-chip" disabled={aiRefine.busy}
            onClick={() => void runAiRefine(t(preset))}>
            {t(preset)}
          </button>)}
        </div>
        <label>{t('补充语气要求（可选）')}
          <input value={aiRefine.goal} disabled={aiRefine.busy} maxLength={300}
            placeholder={t('例如：两人语气渐冷，对话之间稍留喘息感')}
            onChange={e => setAiRefine(cur => cur ? { ...cur, goal: e.target.value } : cur)}/>
        </label>
        <div className="lv-inline">
          <button type="button" className="lv-primary" disabled={aiRefine.busy} onClick={() => void runAiRefine()}>
            {aiRefine.busy ? t('正在推敲台词…') : t('生成语气建议')}
          </button>
          <button type="button" disabled={aiRefine.busy} onClick={() => setAiRefine(null)}>{t('关闭')}</button>
        </div>
        {aiRefine.error && <p role="alert" className="lv-error">{displayText(aiRefine.error)}</p>}
        {aiRefine.result && <div className="lv-lexicon-preview-box">
          <strong>{aiRefine.result.summary}</strong>
          {aiRefine.result.skippedLocked > 0 && <small>{t('已跳过 {count} 条手动锁定句。', { count: aiRefine.result.skippedLocked })}</small>}
          {!(aiRefine.result.patches?.length) ? <small className="lv-muted">{t('本次未返回可修改项。')}</small>
            : <>
              <ul className="lv-hlist">
                {aiRefine.result.patches.map((p, idx) => <li key={idx}>
                  <span>#{p.lineId + 1}</span>
                  {p.roleId && <span> · {roleDisplayName(roleIds.get(p.roleId) ?? { id: p.roleId, name: p.roleId })}</span>}
                  {p.emotion && <span> · {t(labels[p.emotion] ?? labels.neutral)}</span>}
                  {p.instruct && <span> · {p.instruct}</span>}
                  {p.pauseMs && <span> · +{p.pauseMs}ms</span>}
                  {p.reason && <small>（{p.reason}）</small>}
                </li>)}
              </ul>
              <button type="button" className="lv-primary" onClick={adoptAiRefine}>{t('采纳到草稿')}</button>
            </>}
        </div>}
      </div>
    </Overlay>}
    {speakerReview && <Overlay title={t('LaiVox 说话人复核')} close={() => !speakerReview.busy && setSpeakerReview(null)}>
      <div className="lv-panel-content">
        {speakerReview.confirming ? <>
          <p>{t('将调用 LaiVox 云端复核本章对话说话人，消耗对应 AI 精编额度。')}</p>
          <div className="lv-inline">
            <button type="button" className="lv-primary" onClick={() => void executeSpeakerReview(0)}>{t('开始复核')}</button>
            <button type="button" onClick={() => setSpeakerReview(null)}>{t('取消')}</button>
          </div>
        </> : speakerReview.busy ? <p role="status">{t('正在请 LaiVox 云端逐窗复核说话人归属…')}</p>
          : speakerReview.adoptedCount > 0 ? <>
            <p role="status">{t('已将 {count} 处说话人修正写入草稿（支持 Ctrl+Z 撤销）。', { count: speakerReview.adoptedCount })}</p>
            <small>{t('改派说话人后建议立即同步重新合成改动句，以匹配新角色音色。')}</small>
            <div className="lv-inline">
              <button type="button" className="lv-primary" onClick={() => void syncAdoptedReview()}>{t('立即同步合成改动句（未改句 0 费复用缓存）')}</button>
              <button type="button" onClick={() => setSpeakerReview(null)}>{t('稍后手动保存')}</button>
            </div>
          </> : <>
            {speakerReview.error && <>
              <p role="alert" className="lv-error">{displayText(speakerReview.error)}</p>
              <div className="lv-inline">
                {speakerReview.errorCode === 'LAIVOX_KEY_REQUIRED' && openSettings && (
                  <button type="button" className="lv-link" onClick={() => { setSpeakerReview(null); openSettings('laivox') }}>{t('去连接 LaiVox Key')}</button>
                )}
                {speakerReview.staleVersion && (
                  <button type="button" className="lv-primary" onClick={() => void executeSpeakerReview(0)}>{t('重新复核')}</button>
                )}
                {speakerReview.errorCode === 'DSH_AI_QUOTA_REQUIRED' && reviewAiPackHref && (
                  <a href={reviewAiPackHref} target="_blank" rel="noopener noreferrer"
                    onPointerEnter={() => void ensurePackLink(requestReviewHandoff, reviewPackIdentity)}
                    onFocus={() => void ensurePackLink(requestReviewHandoff, reviewPackIdentity)}
                    onClick={() => notePackOpened()}>{t('选购 AI 精编包（¥5 起 · 约 9 万字）')} ↗</a>
                )}
              </div>
            </>}
            {speakerReview.skippedWindows.length > 0 && (
              <small className="lv-muted">{t('另有 {count} 个片段因上下文不足已自动跳过。', { count: speakerReview.skippedWindows.length })}</small>
            )}
            {!speakerReview.error && speakerReview.suggestions.length === 0 && (
              <p>{t('本章当前对话说话人分配一致，未发现需要改派的句段。')}</p>
            )}
            {speakerReview.suggestions.length > 0 && <>
              <ul className="lv-hlist">
                {speakerReview.suggestions.map(s => <li key={s.lineId}>
                  <label className="lv-check">
                    <input type="checkbox" checked={speakerReview.selected.has(s.lineId)} onChange={e => {
                      const next = new Set(speakerReview.selected)
                      if (e.target.checked) next.add(s.lineId)
                      else next.delete(s.lineId)
                      setSpeakerReview(cur => cur ? { ...cur, selected: next } : cur)
                    }}/>
                    {' '}<strong>#{s.lineId + 1}</strong> {s.from} → {s.narration ? t('旁白') : (s.to || t('未指定'))}
                    {s.evidence && <small>（{s.evidence}）</small>}
                  </label>
                </li>)}
              </ul>
              <div className="lv-inline">
                <button type="button" className="lv-primary" disabled={speakerReview.selected.size === 0} onClick={adoptSpeakerReview}>
                  {t('采纳选中建议 ({count})', { count: speakerReview.selected.size })}
                </button>
                <button type="button" onClick={() => setSpeakerReview(null)}>{t('取消')}</button>
              </div>
            </>}
            {speakerReview.resumeIndex != null && speakerReview.resumeIndex < activeLinesList.length && (
              <div className="lv-inline">
                <button type="button" className="lv-subtle" onClick={() => void executeSpeakerReview(speakerReview.resumeIndex)}>
                  {t('继续复核剩余台词')}
                </button>
              </div>
            )}
          </>}
      </div>
    </Overlay>}
  </section>
}
