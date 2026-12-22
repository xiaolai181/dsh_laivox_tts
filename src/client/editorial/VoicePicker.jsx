import { displayText, deferText, translate as t } from '../i18n/locale.mjs'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { explain, get, getAudio, previewCustomAudio } from '../api.mjs'
import { previewChannel } from '../player/previewChannel.mjs'
import { Overlay } from '../components/Overlay.jsx'
import { CatalogStatusBar } from '../components/CatalogStatusBar.jsx'
import { recommendedLaivoxNarrators } from '../../domain/voice-assignment.mjs'
import { isCustomEngineId } from '../../domain/engine-caps.mjs'
import { normalizeSupportedTargetLanguage } from '../../domain/custom-providers.mjs'
import { resolveEngineLabel, sortEnginesLaiVoxFirst } from '../../domain/role-voice-resolve.mjs'
import { notePackOpened } from '../workbench/packLink.mjs'

export function useVoiceDirectory(engine) {
  const [loaded, setLoaded] = useState({ engine, voices: null, meta: null, problem: '' })
  const [retry, setRetry] = useState({ n: 0, fresh: false })
  useEffect(() => {
    const abort = new AbortController()
    setLoaded({ engine, voices: null, meta: null, problem: '' })
    get('voices', { engine, detailed: 1, ...(retry.fresh ? { refresh: 1 } : {}) }, abort.signal).then(result => {
      if (abort.signal.aborted) return
      if (Array.isArray(result)) {
        setLoaded({ engine, voices: result, meta: null, problem: '' })
      } else {
        setLoaded({
          engine,
          voices: Array.isArray(result?.voices) ? result.voices : [],
          meta: result?.meta ?? null,
          problem: '',
        })
      }
    }).catch(error => {
      if (!abort.signal.aborted) setLoaded({ engine, voices: null, meta: null, problem: deferText(() => explain(error)) })
    })
    return () => abort.abort()
  }, [engine, retry])

  const isCurrent = loaded.engine === engine
  const voices = isCurrent ? loaded.voices : null
  const problem = isCurrent ? loaded.problem : ''
  return {
    voices,
    meta: isCurrent ? loaded.meta : null,
    loading: voices === null && !problem,
    problem,
    reload: () => setRetry(value => ({ n: value.n + 1, fresh: false })),
    refresh: () => setRetry(value => ({ n: value.n + 1, fresh: true })),
  }
}

/**
 * 仅按当前页面实际绑定到的引擎集合按需拉取并缓存目录，绝不唤醒未使用的沉睡第三方平台。
 */
export function useEngineDirectories(engineIds = [], skipEngines = []) {
  const skipSet = useMemo(() => new Set((skipEngines ?? []).filter(Boolean)), [Array.isArray(skipEngines) ? skipEngines.join('|') : ''])
  const normalizedIds = useMemo(() => {
    const unique = []
    for (const id of engineIds ?? []) {
      if (typeof id !== 'string' || !id || skipSet.has(id) || unique.includes(id)) continue
      unique.push(id)
    }
    return unique
  }, [Array.isArray(engineIds) ? engineIds.join('|') : '', skipSet])

  const [dirs, setDirs] = useState({})
  const [refreshSeq, setRefreshSeq] = useState(0)
  const inFlightRef = useRef(new Set())
  const cacheRef = useRef({})

  useEffect(() => {
    cacheRef.current = dirs
  }, [dirs])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onRefreshed = event => {
      const targetEngine = event?.detail?.engine || 'laivox'
      if (!normalizedIds.includes(targetEngine)) return
      const nextCache = { ...cacheRef.current }
      delete nextCache[targetEngine]
      cacheRef.current = nextCache
      setDirs(prev => {
        if (!Object.hasOwn(prev, targetEngine)) return prev
        const next = { ...prev }
        delete next[targetEngine]
        return next
      })
      setRefreshSeq(n => n + 1)
    }
    window.addEventListener('laivox-voices-refreshed', onRefreshed)
    return () => window.removeEventListener('laivox-voices-refreshed', onRefreshed)
  }, [normalizedIds.join('|')])

  useEffect(() => {
    const controllers = []
    for (const id of normalizedIds) {
      const existing = cacheRef.current[id]
      if (existing?.status === 'ready' || inFlightRef.current.has(id)) continue
      const abort = new AbortController()
      controllers.push(abort)
      inFlightRef.current.add(id)
      setDirs(prev => ({
        ...prev,
        [id]: { status: 'loading', voices: null, meta: null, problem: '' },
      }))
      get('voices', { engine: id, detailed: 1 }, abort.signal).then(result => {
        if (abort.signal.aborted) return
        const voices = Array.isArray(result) ? result : (Array.isArray(result?.voices) ? result.voices : [])
        const meta = Array.isArray(result) ? null : (result?.meta ?? null)
        setDirs(prev => ({ ...prev, [id]: { status: 'ready', voices, meta, problem: '' } }))
      }).catch(error => {
        if (abort.signal.aborted) {
          setDirs(prev => prev[id]?.status === 'loading' ? { ...prev, [id]: { status: 'idle', voices: null, meta: null, problem: '' } } : prev)
          return
        }
        setDirs(prev => ({
          ...prev,
          [id]: { status: 'error', voices: null, meta: null, problem: deferText(() => explain(error)) },
        }))
      }).finally(() => {
        inFlightRef.current.delete(id)
      })
    }
    return () => {
      for (const abort of controllers) abort.abort()
    }
  }, [normalizedIds.join('|'), refreshSeq])

  return dirs
}

function isMineVoice(item) {
  return item?.owner === 'mine' || ['personal', 'cloned', 'designed'].includes(item?.group)
}

function voiceMatchesLanguage(item, language) {
  if (!language) return true
  const langs = Array.isArray(item?.supportedLanguages) && item.supportedLanguages.length
    ? item.supportedLanguages
    : item?.language
      ? [item.language]
      : []
  if (langs.length === 0) return true
  return langs.map(normalizeSupportedTargetLanguage).includes(language)
}

function parseFavoriteTag(tag) {
  if (typeof tag !== 'string' || !tag) return null
  if (tag.startsWith('custom:')) {
    const rest = tag.slice(7)
    const idx = rest.indexOf(':')
    if (idx <= 0) return null
    return { engine: 'custom:' + rest.slice(0, idx), voiceId: rest.slice(idx + 1) }
  }
  const idx = tag.indexOf(':')
  if (idx <= 0) return null
  return { engine: tag.slice(0, idx), voiceId: tag.slice(idx + 1) }
}

// A LaiVox voice of the user's own that the current membership cannot use.
const LOCKED = '当前账号状态下暂不可用于合成'

function toChannelState(dir) {
  if (!dir) return null
  if (Array.isArray(dir.voices)) return { status: 'ready', voices: dir.voices, meta: dir.meta ?? null, error: '' }
  if (dir.problem) return { status: 'error', voices: null, meta: null, error: dir.problem }
  if (dir.loading) return { status: 'loading', voices: null, meta: null, error: '' }
  return null
}

export function isRoleVoiceRevisionOutdated(chapter, roleId, eff) {
  if (!chapter || !roleId || eff?.engine !== 'laivox') return false
  const pause = chapter.operation?.laivoxPause
  if (pause?.voiceChanged && (!pause.roleId || pause.roleId === roleId)) return true
  const faults = chapter.operation?.channelFaults
  if (Array.isArray(faults) && faults.some(f => f?.engine === 'laivox'
    && (f.code === 'LAIVOX_VOICE_CHANGED' || f.laivoxPause?.voiceChanged)
    && (!Array.isArray(f.affectedRoleIds) || !f.affectedRoleIds.length || f.affectedRoleIds.includes(roleId)))) {
    return true
  }
  if (chapter.voiceDirty && Array.isArray(chapter.audioDiff?.affectedRoleIds)
    && chapter.audioDiff.affectedRoleIds.includes(roleId)) {
    return true
  }
  return false
}

// choose(voice, extra) saves the voice and may reject; the panel stays open to show why.
// draftOnly: the role exists only in the unsaved draft, so the voice joins the draft.
export function VoicePicker({
  engine,
  defaultEngine = '',
  engines = [],
  directoriesByEngine = null,
  directory = null,
  voice = '',
  effectiveEngine = '',
  choose,
  onChooseSource,
  close,
  player,
  notify,
  draftOnly = false,
  book,
  roleName = '',
  roleProfile = null,
  narrator = false,
  automatic = '',
  automaticName = '',
  usedInBookVoices = [],
  favoriteVoices = [],
  openSettings,
  keyMissing = false,
  synthQuotaBlocked = false,
  packHref = '',
  onPreparePack = null,
  voiceRevisionOutdated = false,
  roleOrder = [],
  currentRoleId = '',
  onSwitchRole = null,
  sampleLines = [],
}) {
  const orderedEngines = useMemo(() => {
    const base = Array.isArray(engines) && engines.length
      ? engines
      : [
          { id: 'laivox', label: 'LaiVox', isCustom: false, requiresKey: true, configured: !keyMissing, capabilities: { supportsInstruct: true } },
          { id: 'edge', label: 'Edge 在线语音', isCustom: false, requiresKey: false, configured: true, capabilities: { supportsInstruct: false } },
          ...(engine && !['laivox', 'edge'].includes(engine)
            ? [{ id: engine, label: resolveEngineLabel(engine, []), isCustom: isCustomEngineId(engine), capabilities: { supportsInstruct: false } }]
            : []),
        ]
    return sortEnginesLaiVoxFirst(base)
  }, [engines, engine, keyMissing])

  const chapterDefaultEngine = defaultEngine || engine || orderedEngines[0]?.id || 'edge'
  const initialChannel = (effectiveEngine && orderedEngines.some(item => item.id === effectiveEngine))
    ? effectiveEngine
    : (engine && orderedEngines.some(item => item.id === engine))
      ? engine
      : chapterDefaultEngine

  const [activeChannel, setActiveChannel] = useState(initialChannel)
  const [selectionEngine, setSelectionEngine] = useState(voice ? initialChannel : '')
  const [selection, setSelection] = useState(voice || '')
  const [dirStates, setDirStates] = useState(() => {
    const init = {}
    if (directory) {
      const converted = toChannelState(directory)
      if (converted) init[engine || initialChannel] = converted
    }
    if (directoriesByEngine && typeof directoriesByEngine === 'object') {
      for (const [engId, dirObj] of Object.entries(directoriesByEngine)) {
        const converted = toChannelState(dirObj)
        if (converted) init[engId] = converted
      }
    }
    return init
  })

  useEffect(() => {
    const converted = toChannelState(directory)
    if (!converted) return
    const targetEngine = engine || initialChannel
    setDirStates(prev => {
      if (prev[targetEngine]?.status === 'ready' && prev[targetEngine]?.voices === converted.voices) return prev
      return { ...prev, [targetEngine]: converted }
    })
  }, [engine, directory?.voices, directory?.loading, directory?.problem])

  useEffect(() => {
    if (!directoriesByEngine || typeof directoriesByEngine !== 'object') return
    setDirStates(prev => {
      let next = prev
      for (const [engId, dirObj] of Object.entries(directoriesByEngine)) {
        const converted = toChannelState(dirObj)
        if (!converted) continue
        if (prev[engId]?.status === 'ready' && prev[engId]?.voices === converted.voices) continue
        if (next === prev) next = { ...prev }
        next[engId] = converted
      }
      return next
    })
  }, [directoriesByEngine])

  const [query, setQuery] = useState('')
  const [gender, setGender] = useState('')
  const [age, setAge] = useState('')
  const [language, setLanguage] = useState('')
  const [page, setPage] = useState(0)
  const [problem, setProblem] = useState('')
  const [confirmSynthVoiceId, setConfirmSynthVoiceId] = useState('')
  const [tasks, setTasks] = useState(null)
  const [playing, setPlaying] = useState(null)
  const [saving, setSaving] = useState(false)
  const [saveProblem, setSaveProblem] = useState('')
  const [channelReloadToken, setChannelReloadToken] = useState({ eng: '', n: 0, fresh: false })
  const [suspendedForSettings, setSuspendedForSettings] = useState(false)
  const settingsReturnListener = useRef(null)

  const alive = useRef(true)
  useEffect(() => () => {
    alive.current = false
    if (settingsReturnListener.current) {
      window.removeEventListener('lv-settings-closed', settingsReturnListener.current)
      settingsReturnListener.current = null
    }
  }, [])
  function jumpToSettings(focusTarget) {
    if (!openSettings) return
    if (settingsReturnListener.current) window.removeEventListener('lv-settings-closed', settingsReturnListener.current)
    const onClosed = () => {
      settingsReturnListener.current = null
      if (!alive.current) return
      setSuspendedForSettings(false)
      setChannelReloadToken({ eng: activeChannel, n: Date.now(), fresh: true })
    }
    settingsReturnListener.current = onClosed
    window.addEventListener('lv-settings-closed', onClosed, { once: true })
    setSuspendedForSettings(true)
    openSettings(focusTarget)
  }

  useEffect(() => {
    if (draftOnly || !book) return undefined
    const abort = new AbortController()
    get('jobs/page', { book, countsOnly: 1 }, abort.signal).then(res => {
      const counts = res?.counts ?? {}
      const total = (counts.running ?? 0) + (counts.queued ?? 0) + (counts.paused ?? 0)
      if (!abort.signal.aborted) setTasks(total)
    }).catch(() => { if (!abort.signal.aborted) setTasks(null) })
    return () => abort.abort()
  }, [book, draftOnly])

  const run = useRef(0)
  function stop(update = true) {
    run.current++
    previewChannel()?.cancelPrefix('voice:')
    if (update) setPlaying(null)
  }
  useEffect(() => () => {
    run.current++
    previewChannel()?.cancelPrefix('voice:')
  }, [])

  const activeManifest = useMemo(
    () => orderedEngines.find(item => item.id === activeChannel) ?? { id: activeChannel, label: resolveEngineLabel(activeChannel, orderedEngines), capabilities: { supportsInstruct: activeChannel === 'laivox' } },
    [orderedEngines, activeChannel],
  )

  const laivoxNotConfigured = activeChannel === 'laivox' && (keyMissing || activeManifest?.configured === false)

  // 按需懒加载当前激活来源标签的目录；切走中止请求时状态复位为 'idle' 防卡死。
  useEffect(() => {
    if (laivoxNotConfigured) return undefined
    const currentState = dirStates[activeChannel]
    const manualForce = channelReloadToken.eng === activeChannel && channelReloadToken.n > 0
    if (!manualForce && currentState && (currentState.status === 'ready' || currentState.status === 'loading')) {
      return undefined
    }
    const abort = new AbortController()
    const fresh = manualForce && channelReloadToken.fresh
    setDirStates(prev => ({
      ...prev,
      [activeChannel]: { status: 'loading', voices: null, meta: null, error: '' },
    }))
    get('voices', { engine: activeChannel, detailed: 1, ...(fresh ? { refresh: 1 } : {}) }, abort.signal).then(result => {
      if (abort.signal.aborted) return
      const loadedVoices = Array.isArray(result) ? result : (Array.isArray(result?.voices) ? result.voices : [])
      const loadedMeta = Array.isArray(result) ? null : (result?.meta ?? null)
      setDirStates(prev => ({
        ...prev,
        [activeChannel]: { status: 'ready', voices: loadedVoices, meta: loadedMeta, error: '' },
      }))
    }).catch(error => {
      if (abort.signal.aborted) {
        setDirStates(prev => ({
          ...prev,
          [activeChannel]: { status: 'idle', voices: null, meta: null, error: '' },
        }))
        return
      }
      setDirStates(prev => ({
        ...prev,
        [activeChannel]: { status: 'error', voices: null, meta: null, error: deferText(() => explain(error)) },
      }))
    })
    return () => {
      abort.abort()
      setDirStates(prev => {
        if (prev[activeChannel]?.status !== 'loading') return prev
        return { ...prev, [activeChannel]: { status: 'idle', voices: null, meta: null, error: '' } }
      })
    }
  }, [activeChannel, laivoxNotConfigured, channelReloadToken.eng, channelReloadToken.n])

  const activeDir = dirStates[activeChannel] ?? { status: 'idle', voices: null, meta: null, error: '' }
  const voices = activeDir.voices
  const meta = activeDir.meta
  const loading = activeDir.status === 'loading'
  const directoryError = activeDir.error
  const reload = () => setChannelReloadToken(prev => ({ eng: activeChannel, n: prev.n + 1, fresh: false }))
  const refresh = () => setChannelReloadToken(prev => ({ eng: activeChannel, n: prev.n + 1, fresh: true }))

  function switchChannel(nextEngine) {
    if (!nextEngine || nextEngine === activeChannel) return
    stop()
    setProblem('')
    setConfirmSynthVoiceId('')
    setPage(0)
    setActiveChannel(nextEngine)
  }

  async function play(id, allowSynthesize = false) {
    const channel = previewChannel()
    if (!channel) return
    if (playing?.id === id && playing?.engine === activeChannel) { stop(); return }
    const mine = ++run.current
    setProblem('')
    setConfirmSynthVoiceId('')
    setPlaying({ engine: activeChannel, id, loading: true })
    try {
      await channel.play('voice:' + activeChannel + ':' + id, [async signal => {
        const blob = allowSynthesize && isCustomEngineId(activeChannel)
          ? await previewCustomAudio({ engine: activeChannel, voice: id, text: '你好，这是语音试听样本。' }, signal, { confirmed: true })
          : await getAudio(activeChannel, id, signal)
        if (mine === run.current) setPlaying({ engine: activeChannel, id, loading: false })
        return blob
      }])
      if (mine === run.current) setPlaying(null)
    } catch (error) {
      if (mine === run.current) {
        setPlaying(null)
        if (error?.message === 'VOICE_SAMPLE_UNAVAILABLE' && isCustomEngineId(activeChannel) && !allowSynthesize) {
          setConfirmSynthVoiceId(id)
        } else {
          setProblem(deferText(() => explain(error)))
        }
      }
    }
  }

  const isPinnedChoice = Boolean(selection && selectionEngine)
  const sameChoice = (isPinnedChoice ? `${selectionEngine}:${selection}` : '') === (voice ? `${initialChannel}:${voice}` : '')
  const applyingRevision = Boolean(sameChoice && voiceRevisionOutdated)
  const submitHandler = onChooseSource ?? choose

  async function confirm() {
    stop()
    const legacyList = isPinnedChoice
      ? [...new Set([chapterDefaultEngine, selectionEngine].filter(Boolean))]
      : [...new Set([chapterDefaultEngine].filter(Boolean))]
    const extra = isPinnedChoice
      ? {
          override: { engine: selectionEngine, voiceId: selection },
          clearLegacyEngines: legacyList,
          ...(applyingRevision ? { forceRefresh: true } : {}),
          ...(tasks != null ? { confirmedCount: tasks } : {}),
        }
      : {
          override: null,
          clearLegacyEngines: legacyList,
          ...(tasks != null ? { confirmedCount: tasks } : {}),
        }
    const argEngine = isPinnedChoice ? selectionEngine : chapterDefaultEngine
    const argVoice = isPinnedChoice ? selection : ''

    if (draftOnly) {
      if (onChooseSource) onChooseSource(argEngine, argVoice, extra)
      else choose?.(argVoice, extra)
      close()
      notify(deferText(() => t('音色已加入草稿，保存角色后生效。')))
      return
    }
    setSaving(true); setSaveProblem('')
    try {
      if (onChooseSource) await onChooseSource(argEngine, argVoice, extra)
      else await choose?.(argVoice, extra)
      close()
    } catch (error) {
      if (alive.current) setSaveProblem(deferText(() => explain(error)))
    } finally {
      if (alive.current) setSaving(false)
    }
  }

  const customEngine = isCustomEngineId(activeChannel)
  const labelGender = raw => ['male', '男'].includes(raw) ? 'male' : ['female', '女'].includes(raw) ? 'female' : 'unknown'
  const ages = [...new Set((voices ?? []).map(item => item.age_group ?? item.age ?? t('未标注')))]
  const filtered = (voices ?? []).filter(item => (item.name ?? item.id).toLowerCase().includes(query.trim().toLowerCase()) &&
    (!gender || labelGender(item.gender) === gender) &&
    (!age || (item.age_group ?? item.age ?? t('未标注')) === age) &&
    (!customEngine || voiceMatchesLanguage(item, language)))
  const grouped = (voices ?? []).some(item => isMineVoice(item) || (activeChannel === 'laivox' && item.owner))
  const laivoxNarrator = activeChannel === 'laivox' && narrator
  const recommended = laivoxNarrator ? recommendedLaivoxNarrators(filtered) : []
  const presets = filtered.filter(item => !recommended.includes(item) && (!grouped || !isMineVoice(item)))
  const mine = grouped ? filtered.filter(isMineVoice) : []
  const maximum = Math.max(0, Math.ceil(presets.length / 30) - 1)
  const shown = Math.min(page, maximum)

  const selectedDir = selectionEngine ? dirStates[selectionEngine] : null
  const selectedIsLoading = Boolean(selectionEngine && (!selectedDir || selectedDir.status === 'loading'))
  const selectedCustom = isCustomEngineId(selectionEngine)
  // 目录正在加载中时不误判为「原音色已不可用」。
  const usable = !isPinnedChoice
    || selectedCustom
    || selectedIsLoading
    || Boolean(selectedDir?.voices?.some(item => item.id === selection && item.usable !== false))
  const unchanged = !draftOnly
    && !applyingRevision
    && sameChoice

  // 跨平台「收藏与本书已用」快捷芯片，不并发唤醒沉睡平台：未缓存目录时直接用 ID + 友好平台名展示。
  const quickChips = useMemo(() => {
    const items = []
    const seen = new Set()
    const lookupName = (eng, vid) => {
      const list = dirStates[eng]?.voices
      const hit = Array.isArray(list) ? list.find(v => v.id === vid) : null
      return hit?.name || ''
    }
    for (const used of usedInBookVoices ?? []) {
      if (!used?.engine || !used?.voiceId) continue
      const k = `${used.engine}:${used.voiceId}`
      if (seen.has(k)) continue
      seen.add(k)
      const engLabel = used.engineLabel || resolveEngineLabel(used.engine, orderedEngines, { short: true })
      const vName = used.voiceName || lookupName(used.engine, used.voiceId) || used.voiceId
      items.push({
        key: k,
        engine: used.engine,
        voiceId: used.voiceId,
        voiceName: vName,
        engineLabel: engLabel,
        badge: Array.isArray(used.roleNames) && used.roleNames.length
          ? t('本书：{names}', { names: used.roleNames.slice(0, 2).join('、') })
          : t('本书已用'),
      })
    }
    for (const tag of favoriteVoices ?? []) {
      const parsed = parseFavoriteTag(tag)
      if (!parsed || !orderedEngines.some(e => e.id === parsed.engine)) continue
      const k = `${parsed.engine}:${parsed.voiceId}`
      if (seen.has(k)) continue
      seen.add(k)
      const engLabel = resolveEngineLabel(parsed.engine, orderedEngines, { short: true })
      const vName = lookupName(parsed.engine, parsed.voiceId) || parsed.voiceId
      items.push({
        key: k,
        engine: parsed.engine,
        voiceId: parsed.voiceId,
        voiceName: vName,
        engineLabel: engLabel,
        badge: t('收藏'),
      })
    }
    return items.slice(0, 12)
  }, [usedInBookVoices, favoriteVoices, orderedEngines, dirStates])

  // 渠道栏布局：总数 <=4 全部平铺为 Tab；>4 展示最多 3 个快捷 Tab（含 LaiVox 与当前激活来源）+ 下拉框。
  const { visibleTabs, useOverflowSelect } = useMemo(() => {
    if (orderedEngines.length <= 4) return { visibleTabs: orderedEngines, useOverflowSelect: false }
    const picked = []
    const add = item => { if (item && !picked.some(x => x.id === item.id)) picked.push(item) }
    add(orderedEngines.find(item => item.id === 'laivox'))
    add(orderedEngines.find(item => item.id === activeChannel))
    for (const item of orderedEngines) {
      if (picked.length >= 3) break
      add(item)
    }
    return { visibleTabs: picked, useOverflowSelect: true }
  }, [orderedEngines, activeChannel])

  const defaultEngineLabel = resolveEngineLabel(chapterDefaultEngine, orderedEngines, { short: true })
  const autoSummaryLabel = automaticName ? `${automaticName}（${defaultEngineLabel}）` : defaultEngineLabel
  const selectedEngineLabel = selectionEngine ? resolveEngineLabel(selectionEngine, orderedEngines, { short: true }) : ''
  const selectedVoiceDisplay = isPinnedChoice
    ? (selectedDir?.voices?.find(item => item.id === selection)?.name || selection)
    : ''

  const row = item => <div className="lv-voice-row" key={item.id} title={item.usable === false ? t(LOCKED) : undefined}>
    <label className="lv-choice" title={item.name ?? item.id}>
      <input type="radio" name="lv-voice" checked={selectionEngine === activeChannel && selection === item.id} disabled={item.usable === false}
        onChange={() => { stop(); setSelectionEngine(activeChannel); setSelection(item.id) }}/>
      <span>{item.name || item.id}</span>
      <small>{[
        isMineVoice(item)
          ? (item.usable === false ? t(LOCKED) : (item.note || ''))
          : [
              item.id.startsWith('en-US') ? t('美式英语') : item.id.startsWith('en-GB') ? t('英式英语') : item.id.startsWith('zh-TW') ? t('繁体中文') : '',
              item.age === 'child' ? t('童声') : '',
              item.auto === false ? t('口音，需手动选择') : '',
              item.note || '',
            ].filter(Boolean).join(' · '),
        activeChannel === chapterDefaultEngine && automatic && item.id === automatic ? t('本章自动结果') : '',
      ].filter(Boolean).join(' · ')}</small>
    </label>
    <button type="button" aria-label={playing?.id === item.id && playing?.engine === activeChannel ? t("停止试听 {v1}", { v1: item.name ?? item.id }) : t("试听 {v1}", { v1: item.name ?? item.id })}
      onClick={() => play(item.id)}>{playing?.id === item.id && playing?.engine === activeChannel ? (playing.loading ? t('取消试听') : t('停止')) : t('试听')}</button>
  </div>

  if (suspendedForSettings) return null

  const profileGender = roleProfile?.gender === 'male' || roleProfile?.gender === 'female' ? roleProfile.gender : ''
  const profileAgeLabels = { child: '儿童', teen: '少年', young: '青年', middle: '中年', elder: '老年' }
  const profileAgeText = profileAgeLabels[roleProfile?.age] ? t(profileAgeLabels[roleProfile.age]) : ''
  const profileTip = [roleProfile?.meta?.personality, roleProfile?.meta?.qwenVoiceDesign].filter(Boolean).join(' · ')
  const showRoleBrief = Boolean(
    (roleProfile && !narrator && (profileGender || profileAgeText || profileTip))
    || (Array.isArray(sampleLines) && sampleLines.length > 0)
    || (Array.isArray(roleOrder) && roleOrder.length > 1 && typeof onSwitchRole === 'function'),
  )

  return <Overlay title={t("选择音色")} close={close}>
    <div className="lv-panel-content">
      <div className="lv-picker-channels" role="region" aria-label={t('发声来源')}>
        <div className="lv-picker-channel-tabs" role="tablist">
          {visibleTabs.map(item => <button key={item.id} type="button" role="tab" aria-selected={activeChannel === item.id}
            className="lv-picker-channel-tab"
            onClick={() => switchChannel(item.id)}>
            <span>{item.id === 'edge' ? resolveEngineLabel('edge', orderedEngines, { short: false }) : (item.label || resolveEngineLabel(item.id, orderedEngines))}</span>
            {item.id === 'laivox' && <span className="lv-badge-rec">{t('推荐')}</span>}
          </button>)}
        </div>
        {useOverflowSelect && <select aria-label={t('全部来源')} className="lv-picker-channel-select" value={activeChannel} onChange={e => switchChannel(e.target.value)}>
          {orderedEngines.map(item => <option key={item.id} value={item.id}>
            {(item.id === 'laivox' ? t('LaiVox（推荐）') : item.label || resolveEngineLabel(item.id, orderedEngines))}
          </option>)}
        </select>}
        {openSettings && <button type="button" className="lv-subtle lv-picker-add-platform" onClick={() => jumpToSettings('custom-engines')}>
          {t('+ 添加平台')}
        </button>}
      </div>

      {activeChannel === 'laivox' && synthQuotaBlocked && (
        <div className="lv-commercial-pitch" role="status">
          <small>{t('当前可试听 LaiVox 拟人音色；用于章节合成需开通朗读时长包（¥5 起）或会员。')}</small>
          {packHref && (
            <a href={packHref} target="_blank" rel="noopener noreferrer"
              onPointerEnter={() => void onPreparePack?.()} onFocus={() => void onPreparePack?.()} onClick={() => notePackOpened()}>
              {t('购买朗读时长包（¥5 起）↗')}
            </a>
          )}
        </div>
      )}

      {showRoleBrief && <div className="lv-picker-role-brief" role="region" aria-label={t('当前角色画像')}>
        <div className="lv-picker-role-brief-head">
          <strong>{roleName || roleProfile.name}</strong>
          {Array.isArray(roleOrder) && roleOrder.length > 1 && typeof onSwitchRole === 'function' && (() => {
            const idx = roleOrder.findIndex(r => r?.id === currentRoleId)
            const prevRole = idx > 0 ? roleOrder[idx - 1] : null
            const nextRole = idx >= 0 && idx < roleOrder.length - 1 ? roleOrder[idx + 1] : null
            return (
              <span className="lv-inline lv-picker-role-nav">
                <button type="button" className="lv-subtle" disabled={!prevRole} onClick={() => prevRole && onSwitchRole(prevRole.id)}>{t('上一个角色')}</button>
                <button type="button" className="lv-subtle" disabled={!nextRole} onClick={() => nextRole && onSwitchRole(nextRole.id)}>{t('下一个角色')}</button>
              </span>
            )
          })()}
          {profileGender && <span className={'lv-attr-chip lv-attr-chip--' + profileGender}>
            {profileGender === 'male' ? '♂ ' + t('男') : '♀ ' + t('女')}
          </span>}
          {profileAgeText && <span className="lv-attr-chip lv-attr-chip--age">{profileAgeText}</span>}
          {profileGender && <button type="button" className="lv-subtle lv-picker-gender-quick"
            aria-pressed={gender === profileGender}
            onClick={() => { setGender(cur => cur === profileGender ? '' : profileGender); setPage(0) }}>
            {gender === profileGender
              ? t('显示全部性别')
              : (profileGender === 'male' ? t('仅看男声') : t('仅看女声'))}
          </button>}
        </div>
        {profileTip && <small>{profileTip}</small>}
        {Array.isArray(sampleLines) && sampleLines.length > 0 && (
          <div className="lv-picker-sample-lines" aria-label={t('代表台词')}>
            {sampleLines.slice(0, 2).map((line, idx) => (
              <small key={idx} className="lv-muted">“{String(line).slice(0, 60)}{String(line).length > 60 ? '…' : ''}”</small>
            ))}
          </div>
        )}
      </div>}

      <label className="lv-choice lv-voice-auto">
        <input type="radio" name="lv-voice" checked={!isPinnedChoice} onChange={() => { stop(); setSelectionEngine(''); setSelection('') }}/>
        <span>{narrator
          ? t('跟随默认旁白（当前：{name}）', { name: autoSummaryLabel })
          : t('跟随默认自动选角（当前：{name}）', { name: autoSummaryLabel })}</span>
      </label>

      {quickChips.length > 0 && <div className="lv-picker-quick-row" aria-label={t('收藏与本书已用')}>
        <small>{t('收藏与本书已用')}</small>
        <div className="lv-chip-row">
          {quickChips.map(chip => <button key={chip.key} type="button" className="lv-chip"
            aria-pressed={selectionEngine === chip.engine && selection === chip.voiceId}
            onClick={() => {
              stop()
              setActiveChannel(chip.engine)
              setSelectionEngine(chip.engine)
              setSelection(chip.voiceId)
              setPage(0)
            }}>
            <strong>{chip.voiceName}</strong>
            <small>{chip.engineLabel} · {chip.badge}</small>
          </button>)}
        </div>
      </div>}

      {laivoxNotConfigured && <div className="lv-picker-laivox-guide" role="status">
        <p>{t('连接 LaiVox，启用逐句拟人情感演绎与自有克隆音色')}</p>
        <div className="lv-inline">
          {openSettings && <button type="button" className="lv-primary" onClick={() => jumpToSettings('laivox')}>{t('去连接 LaiVox')}</button>}
          <small>{t('也可直接点击上方第三方平台或 Edge 标签立即使用。')}</small>
        </div>
      </div>}

      {!laivoxNotConfigured && isCustomEngineId(activeChannel) && activeManifest?.capabilities?.supportsInstruct === false && (
        <p className="lv-picker-cap-note" role="status">{t('当前平台不支持逐句手写语气，需要细腻情绪演绎时可在上方切回 LaiVox')}</p>
      )}
      {!laivoxNotConfigured && activeChannel === 'edge' && (
        <p className="lv-picker-cap-note" role="status">{t('Edge 在线语音无需账号、不支持逐句手写语气；需要细腻情绪演绎时可在上方切回 LaiVox')}</p>
      )}

      {!laivoxNotConfigured && <>
        <label>{t("搜索音色")}<input value={query} onChange={event => { setQuery(event.target.value); setPage(0) }} placeholder={t("按名称搜索")}/></label>
        <div className="lv-inline"><label>{t("性别")}<select value={gender} onChange={event => { setGender(event.target.value); setPage(0) }}>
          <option value="">{t("全部")}</option><option value="female">{t("女声")}</option><option value="male">{t("男声")}</option><option value="unknown">{t("未标注")}</option>
        </select></label>
        {activeChannel === 'laivox' && ages.length > 0 && <label>{t("年龄")}<select value={age} onChange={event => { setAge(event.target.value); setPage(0) }}>
          <option value="">{t("全部")}</option>{ages.map(item => <option key={item}>{item}</option>)}
        </select></label>}
        {customEngine && <label>{t("语种")}<select value={language} onChange={event => { setLanguage(event.target.value); setPage(0) }}>
          <option value="">{t("全部")}</option>
          <option value="Chinese">{t("中文")}</option>
          <option value="English">{t("英语")}</option>
          <option value="Japanese">{t("日语")}</option>
          <option value="Spanish">{t("西班牙语")}</option>
        </select></label>}</div>
        {customEngine && (
          <CatalogStatusBar
            meta={meta}
            loading={loading}
            error={directoryError}
            voices={voices ?? []}
            onRefresh={refresh}
          />
        )}
        {voices === null && !directoryError && <p role="status">{t("正在读取音色…")}</p>}
        {directoryError && <p role="alert" className="lv-error">{displayText(directoryError)} <button type="button" onClick={reload}>{t("重新加载")}</button></p>}
        {problem && <p role="alert" className="lv-error">{displayText(problem)}</p>}
        {confirmSynthVoiceId && (
          <div className="lv-catalog-status is-warn" role="status">
            <span>{t('该音色暂无官方样音，是否使用当前接口合成试听一句？（将按平台规则计费）')}</span>
            <span className="lv-catalog-status-actions">
              <button type="button" className="lv-subtle" onClick={() => void play(confirmSynthVoiceId, true)}>{t('继续试听')}</button>
              <button type="button" className="lv-subtle" onClick={() => setConfirmSynthVoiceId('')}>{t('取消')}</button>
            </span>
          </div>
        )}
        {voices && filtered.length === 0 && !grouped && <p className="lv-muted">{t("没有符合筛选条件的音色。")}</p>}
        {recommended.length > 0 && <section aria-label={t('推荐旁白音色')} className="lv-narrator-recommendations">
          <small>{t('推荐旁白音色')}</small>
          <div className="lv-voice-list">{recommended.map(row)}</div>
        </section>}
        {grouped && <div className="lv-heading"><small>{customEngine ? t("官方与公开音色") : t("系统音色")}</small><button type="button" onClick={refresh}>{t("刷新")}</button></div>}
        <div className="lv-voice-list">{presets.slice(shown * 30, (shown + 1) * 30).map(row)}</div>
        {maximum > 0 && <div className="lv-heading"><button disabled={!shown} onClick={() => setPage(shown - 1)}>{t("上一页")}</button>
          <small>{shown + 1} / {maximum + 1}</small><button disabled={shown === maximum} onClick={() => setPage(shown + 1)}>{t("下一页")}</button></div>}
        {grouped && <><div className="lv-heading"><small>{t("我的音色")}</small><button type="button" onClick={refresh}>{t("刷新")}</button></div>
          {mine.length ? <div className="lv-voice-list">{mine.map(row)}</div>
            : <p className="lv-muted">{customEngine ? t("暂无自有或克隆音色。") : t("在 LaiVox 浏览器扩展中上传自有音色后，点此刷新即可使用。")}</p>}</>}
        {customEngine && <label className="lv-custom-voice-input">
          <span>{t('自定义音色 ID（可直接填入接口支持的音色名）')}</span>
          <input value={selectionEngine === activeChannel ? selection : ''} onChange={e => { stop(); setSelectionEngine(activeChannel); setSelection(e.target.value) }} placeholder={t('例如：alloy / alex / zf_xiaoxiao')}/>
        </label>}
      </>}

      {!usable && selectedDir?.status === 'ready' && <small role="status" className="lv-error">{t("原音色已不可用，请重新选择。")}</small>}
      {/* Stays at the bottom of the panel: the list can be long. */}
      {!draftOnly && <><p role="status">{t("{name} 在本书已生成的音频，会在下次制作时重新合成", { name: roleName })}</p>
        {tasks > 0 && <p role="status">{t("会先停止本书 {count} 个未结束的任务", { count: tasks })}</p>}</>}
      <div className="lv-voice-actions">
        <small className="lv-muted">{isPinnedChoice
          ? t('将使用：{engine} · {voice}（仅对「{role}」生效）', { engine: selectedEngineLabel, voice: selectedVoiceDisplay, role: roleName || t('当前角色') })
          : t('将使用：跟随默认自动选角（仅对「{role}」生效）', { role: roleName || t('当前角色') })}</small>
        {saveProblem && <small role="alert" className="lv-error">{displayText(saveProblem)}</small>}
        <div className="lv-inline lv-dialog-actions"><button type="button" onClick={close}>{t("取消")}</button>
          <button type="button" className="lv-primary" disabled={unchanged || !usable || saving || (!submitHandler)} onClick={() => void confirm()}>
            {saving ? t('正在保存…') : draftOnly ? t('加入草稿') : applyingRevision ? t('应用新版参考音') : t('使用此音色')}</button></div>
      </div>
    </div>
  </Overlay>
}
