import React, { useEffect, useMemo, useRef, useState } from 'react'
import { explain, formatBytes, get, post, url } from '../api.mjs'
import { Icon } from '../components/Icon.jsx'
import { Overlay } from '../components/Overlay.jsx'
import { Popover } from '../components/Popover.jsx'
import { useEngineDirectories, useVoiceDirectory } from '../editorial/VoicePicker.jsx'
import { deferText, displayText, translate as t } from '../i18n/locale.mjs'
import { previewChannel } from '../player/previewChannel.mjs'
import { emotions } from '../stage/ImmersiveLines.jsx'
import { INSTRUCT_MAX, normalizeInstruct, presetIntensity } from '../../domain/voice-direction.mjs'
import { isCustomEngineId } from '../../domain/engine-caps.mjs'
import { resolveEngineLabel, sortEnginesLaiVoxFirst } from '../../domain/role-voice-resolve.mjs'
import { canLaivoxSynthesize, hasKnownSynthQuotaBlock, preferredFallbackEngine } from '../workbench/laivoxCapabilities.mjs'
import { notePackOpened } from '../workbench/packLink.mjs'

const QUICK_TEXT_MAX = 2000

function triggerDownload(takeId, format, label, confirmedTier = 'laivox_full') {
  const safeBase = String(label || 'quick-voice').slice(0, 32).replace(/[\\/:*?"<>|\s]+/gu, '_') || 'quick-voice'
  const anchor = document.createElement('a')
  anchor.href = url('media/quick', { id: takeId, format, download: 1, confirmed: '1', confirmedTier })
  anchor.download = `${safeBase}.${format}`
  anchor.hidden = true
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
}

function formatDuration(seconds) {
  const value = Math.max(0, Math.round(Number(seconds) || 0))
  const min = Math.floor(value / 60)
  const sec = value % 60
  return `${min}:${String(sec).padStart(2, '0')}`
}

export function QuickStudioScene({ w, books, openSettings, openVoices, onOpenChapter, preset, confirmAudioDownload }) {
  const rawEngineItems = Array.isArray(w.engines) && w.engines.length
    ? w.engines
    : [{ id: 'edge', label: 'Edge', kind: 'builtin', capabilities: { supportsInstruct: false } }, { id: 'laivox', label: 'LaiVox', kind: 'builtin', capabilities: { supportsInstruct: true } }]
  const engineItems = useMemo(() => sortEnginesLaiVoxFirst(rawEngineItems), [w.engines])
  const [engine, setEngine] = useState(() => {
    const fallback = preferredFallbackEngine(engineItems)
    const wanted = w.options?.engine && engineItems.some(e => e.id === w.options.engine)
      ? w.options.engine
      : (engineItems[0]?.id || 'laivox')
    if (wanted === 'laivox' && !canLaivoxSynthesize(w.keyInfo)) return fallback
    return wanted
  })
  const [voiceId, setVoiceId] = useState('')
  const [emotion, setEmotion] = useState('neutral')
  const [intensity, setIntensity] = useState(0)
  const [instruct, setInstruct] = useState('')
  const [text, setText] = useState('')
  const [items, setItems] = useState([])
  const [pendingTakes, setPendingTakes] = useState([])
  const [loading, setLoading] = useState(true)
  const [listError, setListError] = useState('')
  const [synthError, setSynthError] = useState('')
  const [synthesizing, setSynthesizing] = useState(false)
  const [playingId, setPlayingId] = useState(null)
  const [busyId, setBusyId] = useState('')
  const [promoteTarget, setPromoteTarget] = useState(null)
  const [promoteMode, setPromoteMode] = useState('new')
  const [promoteBook, setPromoteBook] = useState('')
  const [promoteBookTitle, setPromoteBookTitle] = useState('')
  const [promoteChapterTitle, setPromoteChapterTitle] = useState('')
  const [promoting, setPromoting] = useState(false)
  const [promoteError, setPromoteError] = useState('')
  const alive = useRef(true)
  const playToken = useRef(0)
  const submittingRef = useRef(false)

  const directory = useVoiceDirectory(engine)
  const historyEngines = useMemo(() => {
    const known = new Map(engineItems.map(item => [item.id, item]))
    const out = []
    const seen = new Set()
    for (const item of items) {
      const id = item?.engine
      if (!id || id === engine || seen.has(id)) continue
      const manifest = known.get(id)
      if (!manifest) continue
      if (id === 'laivox' && w.keyInfo?.configured === false) continue
      if (manifest?.configured === false) continue
      seen.add(id)
      out.push(id)
    }
    return out
  }, [items, engine, engineItems, w.keyInfo?.configured])
  const extraDirs = useEngineDirectories(historyEngines, [engine])
  const usableVoices = useMemo(
    () => (directory.voices ?? []).filter(voice => voice.usable !== false),
    [directory.voices],
  )
  const favoriteSet = useMemo(() => new Set(w.favoriteVoices ?? []), [w.favoriteVoices])
  const favoriteQuick = useMemo(
    () => usableVoices.filter(voice => favoriteSet.has(`${engine}:${voice.id}`)),
    [usableVoices, favoriteSet, engine],
  )
  const voiceNames = useMemo(() => {
    const map = new Map()
    for (const voice of directory.voices ?? []) map.set(`${engine}:${voice.id}`, voice.name || voice.id)
    for (const [engId, dir] of Object.entries(extraDirs ?? {})) {
      if (!Array.isArray(dir?.voices)) continue
      for (const voice of dir.voices) map.set(`${engId}:${voice.id}`, voice.name || voice.id)
    }
    return map
  }, [directory.voices, engine, extraDirs])

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      playToken.current++
      previewChannel()?.cancelPrefix('quick:')
    }
  }, [])

  useEffect(() => {
    if (!preset?.token) return
    if (preset.engine && engineItems.some(e => e.id === preset.engine)) setEngine(preset.engine)
    if (preset.voiceId) setVoiceId(preset.voiceId)
  }, [preset?.token])

  useEffect(() => {
    if (!usableVoices.length) return
    if (voiceId && usableVoices.some(voice => voice.id === voiceId)) return
    const firstFav = usableVoices.find(voice => favoriteSet.has(`${engine}:${voice.id}`))
    setVoiceId((firstFav ?? usableVoices[0]).id)
  }, [usableVoices, voiceId, favoriteSet, engine])

  async function loadList() {
    setLoading(true)
    setListError('')
    try {
      const result = await get('quick/list', { limit: 50 })
      if (!alive.current) return
      setItems(Array.isArray(result?.items) ? result.items : [])
    } catch (error) {
      if (alive.current) setListError(deferText(() => explain(error)))
    } finally {
      if (alive.current) setLoading(false)
    }
  }

  async function refreshPending() {
    try {
      const pending = await get('quick/pending')
      if (alive.current && Array.isArray(pending)) setPendingTakes(pending)
    } catch { /* older host: the existing take list remains usable */ }
  }

  async function checkPending(item) {
    setBusyId(item.operationId)
    setSynthError('')
    try {
      const current = await get('quick/status', { id: item.operationId })
      if (current.state === 'uncertain' && item.recoverable) {
        await post('quick/recover', { id: item.operationId })
      }
      await refreshPending()
      await loadList()
      if (current.state === 'uncertain' && !item.recoverable && alive.current) setSynthError(deferText(() => t('上次请求结果尚未确认，请勿重复提交。')))
    } catch (error) {
      if (alive.current) setSynthError(deferText(() => explain(error)))
    } finally { if (alive.current) setBusyId('') }
  }

  useEffect(() => {
    void loadList()
    void refreshPending()
    const timer = setInterval(() => { if (!document.hidden) void refreshPending() }, 5000)
    return () => clearInterval(timer)
  }, [])

  const activeManifest = engineItems.find(item => item.id === engine) ?? null
  const supportsInstruct = Boolean(activeManifest?.capabilities?.supportsInstruct ?? (engine === 'laivox'))
  const isCustom = isCustomEngineId(engine)
  const trimmed = text.trim()
  const charCount = [...trimmed].length
  const instructTooLong = [...instruct].length > INSTRUCT_MAX
  const keyMissing = engine === 'laivox' && w.keyInfo?.configured === false
  const synthQuotaBlocked = engine === 'laivox' && hasKnownSynthQuotaBlock(w.keyInfo)
  const canSynthesize = !synthesizing && !keyMissing && !synthQuotaBlocked && Boolean(voiceId.trim()) && charCount >= 1 && charCount <= QUICK_TEXT_MAX && !instructTooLong

  async function playTake(id) {
    const channel = previewChannel()
    if (!channel) return
    const key = `quick:${id}`
    if (playingId === id || channel.currentKey() === key) {
      playToken.current++
      channel.stop()
      setPlayingId(null)
      return
    }
    const mine = ++playToken.current
    setPlayingId(id)
    setSynthError('')
    try {
      await channel.play(key, [async signal => {
        const response = await fetch(url('media/quick', { id, format: 'wav' }), { signal, cache: 'no-store' })
        if (!response.ok) {
          const payload = await response.json().catch(() => null)
          throw new Error(payload?.error || 'SERVICE_UNAVAILABLE')
        }
        return response.blob()
      }])
      if (alive.current && playToken.current === mine) setPlayingId(null)
    } catch (error) {
      if (alive.current && playToken.current === mine) {
        setPlayingId(null)
        setSynthError(deferText(() => explain(error)))
      }
    }
  }

  async function synthesize() {
    if (!canSynthesize || submittingRef.current) return
    submittingRef.current = true
    setSynthesizing(true)
    setSynthError('')
    try {
      const payload = {
        text: trimmed,
        engine,
        voiceId: voiceId.trim(),
        emotion,
        intensity: emotion === 'neutral' ? 0 : intensity,
        ...(supportsInstruct && normalizeInstruct(instruct) ? { instruct: normalizeInstruct(instruct) } : {}),
      }
      if (engine !== 'edge' && pendingTakes.some(item => item.engine === engine)) {
        if (typeof w.decide !== 'function') return
        const confirmedNew = await w.decide({
          title: deferText(() => t('确认新建配音？')),
          text: deferText(() => t('仍有未确认的配音结果，重新录制可能产生额外用量。是否新建配音？')),
          choices: [['confirm', deferText(() => t('确认并继续'))], [null, deferText(() => t('取消'))]],
        })
        if (confirmedNew !== 'confirm') return
      }
      const operationId = crypto.randomUUID()
      let started
      try {
        started = await post('quick/start', { ...payload, operationId })
      } catch (error) {
        if (error?.message !== 'CONFIRMATION_REQUIRED' || !error?.details?.costPlan) throw error
        if (typeof w.decide !== 'function') return
        const ok = await w.decide({
          title: deferText(() => t('开始快速配音')),
          text: deferText(() => t('本次快速配音可能产生朗读用量，确认开始？')),
          choices: [['confirm', deferText(() => t('确认并继续'))], [null, deferText(() => t('取消'))]],
        })
        if (ok !== 'confirm') return
        const { proof, ...snapshot } = error.details.costPlan
        started = await post('quick/start', { ...payload, operationId: error.details.costPlan.operationId, costConfirmation: { snapshot, proof } })
      }
      let takeId = started?.takeId ?? null
      for (let i = 0; i < 80 && !takeId; i++) {
        const current = await get('quick/status', { id: started.operationId })
        if (current?.takeId) { takeId = current.takeId; break }
        if (['failed', 'removed', 'uncertain'].includes(current?.state)) throw new Error(current.reason || current.state)
        await new Promise(resolve => setTimeout(resolve, 250))
      }
      if (!takeId) throw new Error('QUICK_PENDING')
      const listed = await get('quick/list', { limit: 40 })
      const created = listed.items?.find(item => item.id === takeId)
      if (!alive.current) return
      if (created) setItems(current => [created, ...current.filter(item => item.id !== created.id)])
      if (created) void playTake(created.id)
    } catch (error) {
      if (alive.current) setSynthError(deferText(() => explain(error)))
    } finally {
      submittingRef.current = false
      if (alive.current) {
        setSynthesizing(false)
        void refreshPending()
      }
    }
  }

  async function dismissPending(item) {
    if (busyId) return
    setBusyId(item.operationId)
    try {
      await post('quick/dismiss', { id: item.operationId })
      if (!alive.current) return
      await refreshPending()
    } catch (error) {
      if (alive.current) w.flashNotice(deferText(() => explain(error)))
    } finally {
      if (alive.current) setBusyId('')
    }
  }

  async function togglePin(item) {
    setBusyId(item.id)
    try {
      const updated = await post('quick/pin', { id: item.id, pinned: !item.pinned })
      if (!alive.current) return
      setItems(current => current.map(row => row.id === item.id ? updated : row))
    } catch (error) {
      w.flashNotice(deferText(() => explain(error)))
    } finally {
      if (alive.current) setBusyId('')
    }
  }

  async function removeTake(item) {
    if (busyId) return
    if (typeof w.decide === 'function') {
      const choice = await w.decide({
        title: deferText(() => t('删除这条快速配音？')),
        text: deferText(() => t('删除后无法恢复这条试听结果。')),
        choices: [['delete', deferText(() => t('删除'))], [null, deferText(() => t('取消'))]],
        destructive: true,
      })
      if (choice !== 'delete') return
    }
    setBusyId(item.id)
    try {
      await post('quick/delete', { id: item.id })
      if (!alive.current) return
      if (playingId === item.id) {
        playToken.current++
        previewChannel()?.cancelPrefix(`quick:${item.id}`)
        setPlayingId(null)
      }
      setItems(current => current.filter(row => row.id !== item.id))
    } catch (error) {
      w.flashNotice(deferText(() => explain(error)))
    } finally {
      if (alive.current) setBusyId('')
    }
  }

  function refillFromTake(item) {
    if (item.engine && engineItems.some(e => e.id === item.engine)) setEngine(item.engine)
    if (item.voiceId) setVoiceId(item.voiceId)
    setEmotion(emotions[item.emotion] ? item.emotion : 'neutral')
    setIntensity(Number.isInteger(item.intensity) ? item.intensity : 0)
    setInstruct(item.instruct ?? '')
    setText(item.text ?? '')
  }

  function openPromote(item) {
    const bookList = books?.books ?? []
    setPromoteTarget(item)
    setPromoteMode(bookList.length ? 'append' : 'new')
    setPromoteBook(bookList[0]?.id ?? '')
    setPromoteBookTitle(item.text.slice(0, 18))
    setPromoteChapterTitle(item.text.slice(0, 24))
    setPromoteError('')
  }

  async function confirmPromote(event) {
    event.preventDefault()
    if (!promoteTarget || promoting) return
    setPromoting(true)
    setPromoteError('')
    try {
      const payload = promoteMode === 'append' && promoteBook
        ? { id: promoteTarget.id, book: promoteBook, chapterTitle: promoteChapterTitle.trim() }
        : { id: promoteTarget.id, bookTitle: promoteBookTitle.trim(), chapterTitle: promoteChapterTitle.trim() }
      const result = await post('quick/promote', payload)
      if (!alive.current) return
      setPromoteTarget(null)
      w.refreshShelf()
      w.flashNotice(deferText(() => t('已转存到书架章节')))
      if (result?.chapter) await onOpenChapter?.(result.chapter)
    } catch (error) {
      if (alive.current) setPromoteError(deferText(() => explain(error)))
    } finally {
      if (alive.current) setPromoting(false)
    }
  }

  function requestDownload(item, format) {
    const tier = item?.engine && item.engine !== 'laivox' ? 'standard_byok_edge' : 'laivox_full'
    const run = confirmedTier => triggerDownload(item.id, format, item.text, confirmedTier || tier)
    if (confirmAudioDownload) {
      confirmAudioDownload(run, { tier })
    } else run(tier)
  }

  return <section className="lv-quick" aria-label={t('快速配音')}>
    <header className="lv-heading">
      <div>
        <h1>{t('快速配音')}</h1>
        <small className="lv-quick-sub">{t('输入短句直接试配与收藏，无需先建书籍和章节。')}</small>
      </div>
      <div className="lv-inline">
        {openVoices && <button type="button" onClick={openVoices}><Icon name="Mic"/>{" " + t('浏览全部音色')}</button>}
        {openSettings && <button type="button" className="lv-subtle" onClick={() => openSettings('guide')}>{t('使用说明')}</button>}
      </div>
    </header>

    <div className="lv-quick-composer">
      <div className="lv-quick-controls">
        <div className="lv-heading">
          <div className="lv-segmented" role="group" aria-label={t('合成引擎')}>
            {engineItems.map(item => <button key={item.id} type="button" aria-pressed={engine === item.id} onClick={() => setEngine(item.id)}>
              {resolveEngineLabel(item.id, engineItems, { short: false })}{item.id === 'laivox' && <span className="lv-badge-rec">{t('推荐')}</span>}
            </button>)}
          </div>
        </div>
        {engine === 'laivox' && !hasKnownSynthQuotaBlock(w.keyInfo) && <small className="lv-quick-billing">{t('使用 LaiVox 按实际字数计费')}</small>}
        {engine === 'laivox' && hasKnownSynthQuotaBlock(w.keyInfo) && (
          <div className="lv-quick-notice lv-commercial-pitch" role="status">
            <span>{t('当前可试听 LaiVox 拟人音色；合成需开通朗读时长包（¥5 起）或会员。')}</span>
            <div className="lv-inline">
              {(w.packLink || w.keyInfo?.packPage) && w.keyInfo?.capabilities?.features?.pack !== false && (
                <a className="lv-primary" href={w.packLink || w.keyInfo.packPage} target="_blank" rel="noopener noreferrer"
                  onPointerEnter={() => void w.preparePackLink?.()} onFocus={() => void w.preparePackLink?.()} onClick={() => notePackOpened()}>
                  {t('购买朗读时长包（¥5 起）↗')}
                </a>
              )}
              <button type="button" className="lv-subtle" onClick={() => setEngine('edge')}>{t('切回 Edge 配音')}</button>
            </div>
          </div>
        )}
        {isCustom && <small className="lv-quick-billing">{activeManifest?.billingNote || (activeManifest?.isLocal ? t('自建本地配音 · 使用本机部署的语音服务合成') : t('第三方配音平台（自带 Key）'))}</small>}

        {keyMissing ? (
          <div className="lv-quick-notice" role="status">
            <span>{t('尚未配置 LaiVox API Key，暂时无法浏览或合成 LaiVox 音色。')}</span>
            <button type="button" className="lv-primary" onClick={() => openSettings?.('laivox')}>{t('前往设置')}</button>
          </div>
        ) : (
          <div className="lv-quick-voice-row">
            {usableVoices.length > 0 ? <label className="lv-quick-voice-select">
              <span>{t('音色')}</span>
              <select aria-label={t('选择音色')} value={voiceId} onChange={event => setVoiceId(event.target.value)}>
                {usableVoices.map(voice => (
                  <option key={voice.id} value={voice.id}>{voice.name || voice.id}</option>
                ))}
              </select>
            </label> : <label className="lv-quick-voice-select">
              <span>{t('音色 ID')}</span>
              <input value={voiceId} onChange={event => setVoiceId(event.target.value)} placeholder={isCustom ? t('填入该接口支持的音色 ID') : t('正在读取音色…')}/>
            </label>}
            {voiceId && (
              <button type="button" className="lv-subtle" aria-pressed={favoriteSet.has(`${engine}:${voiceId}`)}
                onClick={() => void w.toggleFavoriteVoice?.(engine, voiceId)}>
                <Icon name="Star"/>{" " + (favoriteSet.has(`${engine}:${voiceId}`) ? t('已收藏') : t('收藏'))}
              </button>
            )}
          </div>
        )}

        {favoriteQuick.length > 0 && (
          <div className="lv-chip-row" role="group" aria-label={t('收藏音色快捷切换')}>
            {favoriteQuick.map(voice => (
              <button key={voice.id} type="button" className="lv-chip" aria-pressed={voiceId === voice.id}
                onClick={() => setVoiceId(voice.id)}>
                <Icon name="Star"/>{voice.name || voice.id}
              </button>
            ))}
          </div>
        )}

        <details className="lv-script-detail">
          <summary>{t('情绪与语气提示（可选）')}{(emotion !== 'neutral' || instruct.trim()) ? ` · ${t(emotions[emotion] ?? '平静')}` : ''}</summary>
          <div className="lv-chip-row" role="group" aria-label={t('情绪')}>
            {Object.entries(emotions).map(([key, label]) => (
              <button key={key} type="button" className="lv-chip" aria-pressed={emotion === key}
                onClick={() => { setEmotion(key); setIntensity(presetIntensity(key, 0)) }}>
                {t(label)}
              </button>
            ))}
          </div>

          <label className="lv-quick-instruct">
            <span>{t('语气指令（可选）')}</span>
            <input value={instruct} onChange={event => setInstruct(event.target.value)} disabled={!supportsInstruct}
              placeholder={supportsInstruct ? t('例如：轻声耳语，语速略慢') : t('当前所选引擎不支持手写语气指令')}/>
            {instructTooLong && <small role="status">{t('语气最多 60 字')}</small>}
          </label>
        </details>
      </div>

      <label className="lv-quick-text">
        <span>{t('输入配音文本')}</span>
        <textarea rows={4} value={text} onChange={event => setText(event.target.value)}
          placeholder={t('写下要试配的台词或旁白（按 Ctrl+Enter 立即生成）')}
          onKeyDown={event => {
            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
              event.preventDefault()
              if (canSynthesize) void synthesize()
            }
          }}/>
      </label>

      <div className="lv-heading">
        <small data-warn={charCount > QUICK_TEXT_MAX || undefined}>{charCount} / {QUICK_TEXT_MAX} {t('字')}</small>
        <div className="lv-inline">
          <button type="button" className="lv-primary" disabled={!canSynthesize} onClick={() => void synthesize()}>
            {synthesizing ? t('正在合成…') : t('立即合成并试听')}
          </button>
        </div>
      </div>

      {pendingTakes.length > 0 && <div className="lv-quick-sub">
        <strong>{t('待核对的快速配音')}</strong>
        {pendingTakes.map(item => <div className="lv-inline" key={item.operationId}>
          <span>{resolveEngineLabel(item.engine, engineItems)} · {item.state === 'running' ? t('正在合成…') : t('结果待核对')}</span>
          <button type="button" className="lv-subtle" disabled={Boolean(busyId)} onClick={() => void checkPending(item)}>{t('查看结果')}</button>
          {!item.recoverable && <button type="button" className="lv-subtle" disabled={Boolean(busyId)} onClick={() => void dismissPending(item)}>{t('清除记录')}</button>}
        </div>)}
      </div>}
      {synthError && <div role="alert" className="lv-error lv-inline">
        <span>{displayText(synthError)}</span>
        {engine === 'laivox' && <>
          {openSettings && <button type="button" className="lv-subtle" onClick={() => openSettings()}>{t('前往设置')}</button>}
          <button type="button" className="lv-subtle" onClick={() => { setEngine('edge'); setSynthError('') }}>{t('切回 Edge 试听')}</button>
        </>}
      </div>}
    </div>

    <div className="lv-quick-history">
      <div className="lv-heading">
        <h2>{t('最近配音')}</h2>
        <button type="button" className="lv-subtle" onClick={() => void loadList()} disabled={loading}>{t('刷新')}</button>
      </div>
      {loading && items.length === 0 && <p role="status">{t('正在载入配音记录…')}</p>}
      {listError && <p role="alert" className="lv-error">{displayText(listError)} <button type="button" onClick={() => void loadList()}>{t('重试')}</button></p>}
      {!loading && !listError && items.length === 0 && <p className="lv-muted">{t('还没有快速配音记录。写下一段话，按 Ctrl+Enter 立即试听。')}</p>}

      <ul className="lv-quick-list">
        {items.map(item => {
          const isPlaying = playingId === item.id
          const isBusy = busyId === item.id
          const voiceLabel = voiceNames.get(`${item.engine}:${item.voiceId}`) || item.voiceId
          return <li key={item.id} className="lv-quick-card" data-pinned={item.pinned || undefined}>
            <div className="lv-quick-card-head">
              <div className="lv-quick-meta">
                <strong>{voiceLabel}</strong>
                {item.pinned && <span className="lv-tag-badge">{t('已置顶')}</span>}
                <span>{resolveEngineLabel(item.engine, engineItems, { short: true })}</span>
                <span>{t(emotions[item.emotion] ?? '平静')}</span>
                {item.instruct && <span>· {item.instruct}</span>}
                <span>· {formatDuration(item.duration)}</span>
                <span>· {formatBytes(item.bytes)}</span>
              </div>
              <div className="lv-inline">
                <button type="button" className="lv-subtle" aria-pressed={isPlaying} onClick={() => void playTake(item.id)}>
                  <Icon name={isPlaying ? 'Square' : 'Play'}/>{" " + (isPlaying ? t('停止') : t('试听'))}
                </button>
                <button type="button" className="lv-subtle" onClick={() => requestDownload(item, 'mp3')}><Icon name="Download"/>{" MP3"}</button>
                <button type="button" className="lv-subtle" onClick={() => openPromote(item)}><Icon name="BookPlus"/>{" " + t('转存到书架')}</button>
                <Popover label={t('更多配音操作')} trigger={t('更多')} placement="bottom-end">{close => <div className="lv-menu">
                  <button type="button" disabled={isBusy} aria-pressed={item.pinned}
                    title={item.pinned ? t('取消置顶保护') : t('置顶保护，防止自动清理')} onClick={() => { close(); void togglePin(item) }}>
                    {item.pinned ? t('取消置顶') : t('置顶')}
                  </button>
                  <button type="button" onClick={() => { close(); refillFromTake(item) }}>{t('复用这次设置')}</button>
                  <button type="button" onClick={() => { close(); requestDownload(item, 'wav') }}>{t('下载 WAV')}</button>
                  <button type="button" className="lv-destructive" disabled={isBusy} onClick={() => { close(); void removeTake(item) }}>{t('删除配音')}</button>
                </div>}</Popover>
              </div>
            </div>
            <p>{item.text}</p>
          </li>
        })}
      </ul>
    </div>

    {promoteTarget && <Overlay title={t('转存到书架')} close={() => !promoting && setPromoteTarget(null)}>
      <form className="lv-panel-content" onSubmit={confirmPromote}>
        <p>{promoteTarget.text.slice(0, 80)}{promoteTarget.text.length > 80 ? '…' : ''}</p>
        {(books?.books?.length ?? 0) > 0 && (
          <div className="lv-segmented" role="group" aria-label={t('转存方式')}>
            <button type="button" aria-pressed={promoteMode === 'append'} onClick={() => setPromoteMode('append')}>{t('追加到现有书籍')}</button>
            <button type="button" aria-pressed={promoteMode === 'new'} onClick={() => setPromoteMode('new')}>{t('创建新书')}</button>
          </div>
        )}
        {promoteMode === 'append' && (books?.books?.length ?? 0) > 0 ? (
          <label>{t('目标书籍')}
            <select value={promoteBook} onChange={event => setPromoteBook(event.target.value)}>
              {(books?.books ?? []).map(book => <option key={book.id} value={book.id}>{book.title}</option>)}
            </select>
          </label>
        ) : (
          <label>{t('新书名')}
            <input value={promoteBookTitle} maxLength={180} required onChange={event => setPromoteBookTitle(event.target.value)}/>
          </label>
        )}
        <label>{t('章节标题')}
          <input value={promoteChapterTitle} maxLength={180} onChange={event => setPromoteChapterTitle(event.target.value)}/>
        </label>
        {promoteError && <p role="alert" className="lv-error">{displayText(promoteError)}</p>}
        <div className="lv-inline lv-dialog-actions">
          <button type="button" disabled={promoting} onClick={() => setPromoteTarget(null)}>{t('取消')}</button>
          <button type="submit" className="lv-primary" disabled={promoting || (promoteMode === 'new' && !promoteBookTitle.trim())}>
            {promoting ? t('正在转存…') : t('转存并打开章节')}
          </button>
        </div>
      </form>
    </Overlay>}
  </section>
}
