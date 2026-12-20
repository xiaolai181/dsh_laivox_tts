import React, { useEffect, useMemo, useRef, useState } from 'react'
import { deferText, displayText, translate as t } from '../i18n/locale.mjs'
import { explain, get, post } from '../api.mjs'
import { Icon } from '../components/Icon.jsx'
import { resolveEngineLabel, sortEnginesLaiVoxFirst } from '../../domain/role-voice-resolve.mjs'

const POLL_MS = 1500
const BATCH_STATE_LABELS = {
  running: '运行中',
  paused: '已暂停',
  completed: '已完成',
  partial_failed: '部分失败',
  failed: '失败',
  cancelled: '已取消',
}

export function PresetsSheet({ bookId, bookTitle, hasDirtyDraft = false, engines = [], currentEngine = 'edge', currentMode = 'multi', selectedChapterIds = [], unmappedEngines = [], notify, openSettings, onApplied, decide }) {
  const [presets, setPresets] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const [newName, setNewName] = useState('')
  const [newDesc, setNewDesc] = useState('')
  const [editingId, setEditingId] = useState(null)
  const [editName, setEditName] = useState('')
  const [editDesc, setEditDesc] = useState('')
  const [overwriteVoices, setOverwriteVoices] = useState(false)
  const [applyDsp, setApplyDsp] = useState(false)

  const [selectedPresetId, setSelectedPresetId] = useState('')
  const [batchEngine, setBatchEngine] = useState(currentEngine || 'edge')
  const [batchMode, setBatchMode] = useState(currentMode || 'multi')
  const [scope, setScope] = useState(selectedChapterIds.length > 0 ? 'selected' : 'all')
  const [skipExistingScript, setSkipExistingScript] = useState(true)
  const [autoCastFallback, setAutoCastFallback] = useState(true)
  const [autoSynthesize, setAutoSynthesize] = useState(true)

  const [estimate, setEstimate] = useState(null)
  const [batchRun, setBatchRun] = useState(null)
  const [pollTick, setPollTick] = useState(0)
  const importInputRef = useRef(null)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  useEffect(() => {
    if (scope === 'selected' && selectedChapterIds.length === 0) {
      setScope('all')
    }
  }, [scope, selectedChapterIds.length])

  const engineList = useMemo(() => {
    const items = Array.isArray(engines) && engines.length
      ? engines
      : [
        { id: 'edge', label: 'Edge 在线语音', isCustom: false, isLocal: false },
        { id: 'laivox', label: 'LaiVox', isCustom: false, isLocal: false },
      ]
    return sortEnginesLaiVoxFirst(items)
  }, [engines])

  async function reloadPresets() {
    setLoading(true)
    setError('')
    try {
      const list = await get('presets')
      if (!alive.current) return
      setPresets(Array.isArray(list) ? list : [])
    } catch (err) {
      if (alive.current) setError(deferText(() => explain(err)))
    } finally {
      if (alive.current) setLoading(false)
    }
  }

  async function loadLatestBatch() {
    if (!bookId) { setBatchRun(null); return }
    try {
      const status = await get('batch/status', { book: bookId })
      if (alive.current) setBatchRun(status && 'run' in status ? status.run : status)
    } catch {
      if (alive.current) setBatchRun(null)
    }
  }

  useEffect(() => {
    void reloadPresets()
    void loadLatestBatch()
  }, [bookId])

  useEffect(() => {
    if (!bookId) { setEstimate(null); return undefined }
    let cancelled = false
    const chapterIds = scope === 'selected' && selectedChapterIds.length > 0 ? selectedChapterIds : undefined
    post('batch/estimate', {
      bookId,
      ...(chapterIds ? { chapterIds } : { scope }),
      engine: batchEngine,
      mode: batchMode,
      skipExistingScript,
      autoCastFallback,
      autoSynthesize,
      ...(selectedPresetId ? { presetId: selectedPresetId } : {}),
    })
      .then(data => { if (!cancelled && alive.current) setEstimate(data) })
      .catch(() => { if (!cancelled && alive.current) setEstimate(null) })
    return () => { cancelled = true }
  }, [bookId, scope, selectedChapterIds.join(','), batchEngine, batchMode, skipExistingScript, autoCastFallback, autoSynthesize, selectedPresetId])

  useEffect(() => {
    if (!batchRun?.id || batchRun.state !== 'running') return undefined
    let cancelled = false
    const timer = setInterval(async () => {
      try {
        const next = await get('batch/status', { id: batchRun.id })
        if (!cancelled && alive.current && next) {
          setBatchRun(next)
          if (next.state !== 'running') onApplied?.()
          else setPollTick(n => n + 1)
        }
      } catch {
        if (!cancelled && alive.current) setPollTick(n => n + 1)
      }
    }, POLL_MS)
    return () => { cancelled = true; clearInterval(timer) }
  }, [batchRun?.id, batchRun?.state])

  async function extractPreset(event) {
    event.preventDefault()
    if (!bookId || busy) return
    setBusy(true)
    setError('')
    try {
      const created = await post('presets/extract-from-book', {
        book: bookId,
        name: newName.trim() || undefined,
        description: newDesc.trim(),
      })
      if (!alive.current) return
      setNewName('')
      setNewDesc('')
      setPresets(prev => [created, ...prev.filter(p => p.id !== created.id)])
      setSelectedPresetId(created.id)
      notify?.(deferText(() => t('已保存配音方案「{name}」', { name: created.name })))
    } catch (err) {
      if (alive.current) setError(deferText(() => explain(err)))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  async function savePresetEdit(preset) {
    const cleanName = editName.trim()
    if (!cleanName || busy) return
    setBusy(true)
    setError('')
    try {
      const saved = await post('presets/save', {
        id: preset.id,
        name: cleanName,
        description: editDesc.trim(),
        defaultEngine: preset.defaultEngine,
        defaultMode: preset.defaultMode,
        voiceMap: preset.voiceMap,
        lexicon: preset.lexicon,
        audioDsp: preset.audioDsp,
      })
      if (!alive.current) return
      setPresets(prev => prev.map(p => (p.id === saved.id ? saved : p)))
      setEditingId(null)
      notify?.(deferText(() => t('已更新配音方案「{name}」', { name: saved.name })))
    } catch (err) {
      if (alive.current) setError(deferText(() => explain(err)))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  function exportSinglePreset(preset) {
    const payload = {
      format: 'laivox-preset',
      version: 1,
      preset: {
        name: preset.name,
        description: preset.description ?? '',
        defaultEngine: preset.defaultEngine,
        defaultMode: preset.defaultMode,
        voiceMap: preset.voiceMap ?? [],
        lexicon: preset.lexicon ?? [],
        audioDsp: preset.audioDsp ?? {},
      },
    }
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${(preset.name || 'preset').replace(/[\\/:*?"<>|]/gu, '_')}.laivox-preset.json`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  async function importPresetJson(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || busy) return
    setBusy(true)
    setError('')
    try {
      const text = await file.text()
      const raw = JSON.parse(text)
      const p = raw?.preset ?? raw
      if (!p || typeof p !== 'object' || typeof p.name !== 'string' || !p.name.trim()) {
        throw new Error('ARCHIVE_INVALID')
      }
      const saved = await post('presets/save', {
        name: p.name.trim().slice(0, 64),
        description: String(p.description ?? '').slice(0, 240),
        defaultEngine: p.defaultEngine || 'edge',
        defaultMode: ['reading', 'multi'].includes(p.defaultMode) ? p.defaultMode : 'multi',
        voiceMap: Array.isArray(p.voiceMap) ? p.voiceMap : [],
        lexicon: Array.isArray(p.lexicon) ? p.lexicon : [],
        audioDsp: p.audioDsp ?? {},
      })
      if (!alive.current) return
      setPresets(prev => [saved, ...prev.filter(item => item.id !== saved.id)])
      notify?.(deferText(() => t('已导入共享配音方案「{name}」', { name: saved.name })))
    } catch (err) {
      if (alive.current) setError(deferText(() => explain(err)))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  async function applyPreset(presetId) {
    if (!bookId || busy) return
    setBusy(true)
    setError('')
    try {
      const res = await post('presets/apply', { presetId, book: bookId, overwriteVoices, applyDsp })
      if (!alive.current) return
      const skipped = Array.isArray(res.skippedLockedRoles) && res.skippedLockedRoles.length
        ? t('（已跳过 {count} 个锁定角色）', { count: res.skippedLockedRoles.length })
        : ''
      notify?.(deferText(() => t('已套用配音方案（绑定音色 {voices} 个 · 新增词典 {lexicon} 条）', {
        voices: res.appliedVoices ?? 0,
        lexicon: res.addedLexiconCount ?? 0,
      }) + skipped))
      onApplied?.()
    } catch (err) {
      if (alive.current) setError(deferText(() => explain(err)))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  async function setDefault(id) {
    if (busy) return
    setBusy(true)
    try {
      await post('presets/default', { id })
      await reloadPresets()
    } catch (err) {
      if (alive.current) setError(deferText(() => explain(err)))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  async function removePreset(id) {
    if (busy) return
    const preset = presets.find(item => item.id === id)
    if (typeof decide === 'function') {
      const choice = await decide({
        title: deferText(() => t('删除这个配音方案？')),
        text: deferText(() => t('将删除「{name}」。已套用到书上的设置不会自动撤回。', { name: preset?.name ?? id })),
        choices: [['delete', deferText(() => t('删除'))], [null, deferText(() => t('取消'))]],
        destructive: true,
      })
      if (choice !== 'delete') return
    }
    setBusy(true)
    try {
      await post('presets/delete', { id })
      if (alive.current) {
        setPresets(prev => prev.filter(p => p.id !== id))
        if (selectedPresetId === id) setSelectedPresetId('')
      }
    } catch (err) {
      if (alive.current) setError(deferText(() => explain(err)))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  async function startBatch(event) {
    event.preventDefault()
    if (!bookId || busy) return
    setBusy(true)
    setError('')
    try {
      const chapterIds = scope === 'selected' && selectedChapterIds.length > 0 ? selectedChapterIds : undefined
      const operationId = crypto.randomUUID()
      const preview = await post('batch/estimate', {
        bookId,
        ...(chapterIds ? { chapterIds } : { scope }),
        engine: batchEngine,
        mode: batchMode,
        skipExistingScript,
        autoCastFallback,
        allowAiCastOnFallback: true,
        autoSynthesize,
        overwriteVoices,
        applyDsp,
        operationId,
        ...(selectedPresetId ? { presetId: selectedPresetId } : {}),
      })
      let costConfirmation
      if (preview?.costPlan?.requiresConfirmation) {
        if (typeof decide !== 'function') return
        const ok = await decide({
          title: deferText(() => t('开始批量制作')),
          text: deferText(() => t('本次批量制作可能产生朗读或模型用量，确认开始？')),
          choices: [['confirm', deferText(() => t('确认并继续'))], [null, deferText(() => t('取消'))]],
        })
        if (ok !== 'confirm') return
        const { proof, ...snapshot } = preview.costPlan
        costConfirmation = { snapshot, proof }
      }
      const run = await post('batch/start', {
        bookId,
        operationId,
        ...(chapterIds ? { chapterIds } : { scope }),
        ...(selectedPresetId ? { presetId: selectedPresetId } : {}),
        engine: batchEngine,
        mode: batchMode,
        skipExistingScript,
        autoCastFallback,
        allowAiCastOnFallback: true,
        autoSynthesize,
        overwriteVoices,
        applyDsp,
        ...(costConfirmation ? { costConfirmation } : {}),
      })
      if (!alive.current) return
      setBatchRun(run)
      notify?.(deferText(() => t('已创建批量任务（共 {count} 个章节任务入列）', { count: run.counts?.total ?? 0 })))
      onApplied?.()
    } catch (err) {
      if (alive.current) setError(deferText(() => explain(err)))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  async function cancelBatch() {
    if (!batchRun?.id || busy) return
    setBusy(true)
    try {
      const next = await post('batch/cancel', { id: batchRun.id })
      if (alive.current) {
        setBatchRun(next)
        notify?.(deferText(() => t('已取消剩余排队中的批量任务')))
        onApplied?.()
      }
    } catch (err) {
      if (alive.current) setError(deferText(() => explain(err)))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  async function resumeBatch() {
    if (!batchRun?.id || busy) return
    setBusy(true)
    try {
      const next = await post('batch/resume', { id: batchRun.id })
      if (alive.current) {
        setBatchRun(next)
        notify?.(deferText(() => t('已恢复批量队列执行')))
        onApplied?.()
      }
    } catch (err) {
      if (alive.current) setError(deferText(() => explain(err)))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  async function retryBatchFailed() {
    if (!batchRun?.id || busy) return
    setBusy(true)
    try {
      const operationId = crypto.randomUUID()
      let next
      try {
        next = await post('batch/retry-failed', { id: batchRun.id, operationId })
      } catch (err) {
        if (err?.message !== 'CONFIRMATION_REQUIRED' || !err?.details?.costPlan) throw err
        if (typeof decide !== 'function') return
        const ok = await decide({
          title: deferText(() => t('重试失败章节')),
          text: deferText(() => t('重试失败章节可能产生朗读或模型用量，确认继续？')),
          choices: [['confirm', deferText(() => t('确认并继续'))], [null, deferText(() => t('取消'))]],
        })
        if (ok !== 'confirm') return
        const { proof, ...snapshot } = err.details.costPlan
        next = await post('batch/retry-failed', {
          id: batchRun.id,
          operationId: err.details.costPlan.operationId ?? operationId,
          costConfirmation: { snapshot, proof },
        })
      }
      if (alive.current) {
        setBatchRun(next)
        notify?.(deferText(() => t('已将失败章节重新加入批量队列')))
        onApplied?.()
      }
    } catch (err) {
      if (alive.current) setError(deferText(() => explain(err)))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const activeEngineMeta = engineList.find(e => e.id === batchEngine)
  const batchEngineNote = batchEngine === 'laivox'
    ? t('使用 LaiVox（增值付费）将按实际合成字数扣费。')
    : activeEngineMeta?.isLocal
      ? t('当前选择自建本地配音（需自行在本机部署）。')
      : activeEngineMeta?.isCustom
        ? t('当前选择第三方配音平台（自带 Key），将消耗对应平台额度。')
        : t('使用 Edge 在线语音。')

  const failedList = [
    ...(batchRun?.failedChapters ?? []).map(f => ({ title: f.title || f.chapterId, error: f.error })),
    ...(batchRun?.items ?? []).filter(it => it.error).map(it => ({ title: it.title || it.chapter || it.id, error: it.error })),
  ]

  return <div className="lv-panel-content lv-presets-sheet" data-poll={pollTick}>
    {error && <p role="alert" className="lv-error">{displayText(error)}</p>}
    {unmappedEngines.length > 0 && <div className="lv-queue-note" role="status">
      <span>{t('当前导入的配音方案引用了尚未添加的第三方配音平台：{list}', { list: unmappedEngines.map(u => `${u.roleName} (${resolveEngineLabel(u.engineKind === 'custom' ? 'custom:unmapped' : (u.engineKind || 'custom:unmapped'), engineList, { short: false })})`).join('、') })}</span>
      {openSettings && <>{" "}<button type="button" className="lv-link" onClick={() => openSettings('custom-engines')}>{t('前往映射配置')}</button></>}
    </div>}
    {hasDirtyDraft && <small className="lv-queue-note" role="status">{t('编导台存在未保存草稿，套用配音方案或批量入列前建议先保存或放弃草稿。')}</small>}

    <section className="lv-card">
      <div className="lv-heading">
        <h3>{t('配音方案预设')}</h3>
        <div>
          <input ref={importInputRef} type="file" hidden accept=".json,application/json" onChange={importPresetJson}/>
          <button type="button" className="lv-subtle" disabled={busy} onClick={() => importInputRef.current?.click()}>
            <Icon name="Upload"/>{" " + t('导入配音方案 JSON')}
          </button>
        </div>
      </div>
      <small className="lv-muted">{t('配音方案只保存角色音色引用、词典规则与停顿音量参数，绝不包含 API Key。')}</small>

      {bookId && <form className="lv-preset-form" onSubmit={extractPreset}>
        <div className="lv-lexicon-grid">
          <label>
            <span>{t('方案名称')}</span>
            <input value={newName} maxLength={64} onChange={e => setNewName(e.target.value)}
              placeholder={bookTitle ? t('{title} 配音方案', { title: bookTitle }) : t('例如：有声书标准配置')}/>
          </label>
          <label>
            <span>{t('说明（可选）')}</span>
            <input value={newDesc} maxLength={240} onChange={e => setNewDesc(e.target.value)} placeholder={t('用途或音色说明')}/>
          </label>
        </div>
        <button type="submit" className="lv-subtle" disabled={busy}>
          <Icon name="Plus"/>{" " + t('从当前书抽取并存为配音方案')}
        </button>
      </form>}

      {bookId && <details className="lv-script-detail">
        <summary>{t('高级套用规则')}</summary>
        <div className="lv-inline">
          <label className="lv-check">
            <input type="checkbox" checked={overwriteVoices} onChange={e => setOverwriteVoices(e.target.checked)}/>
            {" " + t('覆盖未锁定角色已有音色')}
          </label>
          <label className="lv-check" title={t('停顿与音量参数为全局设置，修改静音裁剪会使其余书籍旧版音频变为需重新合成')}>
            <input type="checkbox" checked={applyDsp} onChange={e => setApplyDsp(e.target.checked)}/>
            {" " + t('同步应用全局停顿节奏与音量参数（影响全局）')}
          </label>
        </div>
      </details>}

      {loading ? <small role="status">{t('正在读取配音方案…')}</small>
        : presets.length === 0 ? <small className="lv-muted">{t('暂无配音方案。可从调好的一本书抽取方案以便后续复用。')}</small>
        : <ul className="lv-preset-list">
          {presets.map(preset => <li key={preset.id} className="lv-preset-item">
            {editingId === preset.id ? (
              <div className="lv-preset-main">
                <input value={editName} maxLength={64} aria-label={t('方案名称')} onChange={e => setEditName(e.target.value)}/>
                <input value={editDesc} maxLength={240} aria-label={t('说明（可选）')} onChange={e => setEditDesc(e.target.value)}/>
                <div className="lv-inline">
                  <button type="button" className="lv-primary" disabled={busy || !editName.trim()} onClick={() => void savePresetEdit(preset)}>{t('保存')}</button>
                  <button type="button" className="lv-subtle" onClick={() => setEditingId(null)}>{t('取消')}</button>
                </div>
              </div>
            ) : (
              <div className="lv-preset-main">
                <strong>{preset.name}{preset.isDefault ? ` · ${t('默认')}` : ''}</strong>
                <small className="lv-muted">
                  {resolveEngineLabel(preset.defaultEngine, engines, { short: false }) || t('已删除的第三方平台')} · {preset.defaultMode === 'multi' ? t('多角色演绎') : t('单人朗读')}
                  {' · '}{t('音色 {voices} 条 · 词典 {lexicon} 条', { voices: preset.voiceMap?.length ?? 0, lexicon: preset.lexicon?.length ?? 0 })}
                </small>
                {preset.description && <small className="lv-muted">{preset.description}</small>}
              </div>
            )}
            <div className="lv-inline">
              {bookId && <button type="button" className="lv-primary" disabled={busy} onClick={() => void applyPreset(preset.id)}>{t('套用到本书')}</button>}
              {!preset.isDefault && <button type="button" className="lv-subtle" disabled={busy} onClick={() => void setDefault(preset.id)}>{t('设为默认')}</button>}
              <button type="button" className="lv-subtle" disabled={busy} aria-label={t('编辑方案')} onClick={() => { setEditingId(preset.id); setEditName(preset.name); setEditDesc(preset.description ?? '') }}><Icon name="Pencil"/></button>
              <button type="button" className="lv-subtle" disabled={busy} aria-label={t('导出方案 JSON')} onClick={() => exportSinglePreset(preset)}><Icon name="Download"/></button>
              <button type="button" className="lv-subtle" disabled={busy} aria-label={t('删除方案')} onClick={() => void removePreset(preset.id)}><Icon name="Trash2"/></button>
            </div>
          </li>)}
        </ul>}
    </section>

    <section className="lv-card">
      <h3>{t('按方案批量分角与合成')}</h3>
      {!bookId ? <small className="lv-muted">{t('请先在书架选择一本书，再配置多章批量制作任务。')}</small> : (
        <form className="lv-preset-form" onSubmit={startBatch}>
          <div className="lv-lexicon-grid">
            <label>
              <span>{t('章节范围')}</span>
              <select value={scope} onChange={e => setScope(e.target.value)}>
                <option value="all">{t('全书章节')}</option>
                <option value="unfinished">{t('全书未完成章节')}</option>
                {selectedChapterIds.length > 0 && <option value="selected">{t('已选章节（{count}）', { count: selectedChapterIds.length })}</option>}
              </select>
            </label>
            <label>
              <span>{t('套用配音方案')}</span>
              <select value={selectedPresetId} onChange={e => {
                const id = e.target.value
                setSelectedPresetId(id)
                const found = presets.find(p => p.id === id)
                if (found) {
                  setBatchEngine(found.defaultEngine || batchEngine)
                  setBatchMode(found.defaultMode || batchMode)
                }
              }}>
                <option value="">{t('不套用方案（沿用本书当前配置）')}</option>
                {presets.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
          </div>
          <div className="lv-lexicon-grid">
            <label>
              <span>{t('目标语音引擎')}</span>
              <select value={batchEngine} onChange={e => setBatchEngine(e.target.value)}>
                {engineList.map(item => <option key={item.id} value={item.id}>{item.label || item.id}</option>)}
              </select>
            </label>
            <label>
              <span>{t('制作模式')}</span>
              <select value={batchMode} onChange={e => setBatchMode(e.target.value)}>
                <option value="multi">{t('多角色演绎')}</option>
                <option value="reading">{t('单人朗读')}</option>
              </select>
            </label>
          </div>
          <small className="lv-muted">{batchEngineNote}</small>

          <details className="lv-script-detail">
            <summary>{t('高级批量规则')}</summary>
            <label className="lv-check">
              <input type="checkbox" checked={skipExistingScript} onChange={e => setSkipExistingScript(e.target.checked)}/>
              {" " + t('保留已有剧本与手锁台词，只补全未编剧章节')}
            </label>
            <label className="lv-check">
              <input type="checkbox" checked={autoCastFallback} onChange={e => setAutoCastFallback(e.target.checked)}/>
              {" " + t('对未编剧结构化对话先执行按格式自动分角（不耗 AI），普通小说自动转由 AI 编剧')}
            </label>
            <label className="lv-check">
              <input type="checkbox" checked={autoSynthesize} onChange={e => setAutoSynthesize(e.target.checked)}/>
              {" " + t('剧本就绪后自动排队合成音频')}
            </label>
          </details>

          {estimate?.truncated && <small role="status">{t('一次最多处理 500 章，还剩 {count} 章未纳入本次计划', { count: estimate.remaining ?? 0 })}</small>}
          {estimate && <small role="status">{t('预计处理 {chapters} 章 · 约 {chars} 字 · 其中 {ready} 章已有音频', {
            chapters: estimate.chapterCount,
            chars: (estimate.totalCharacters ?? 0).toLocaleString(),
            ready: estimate.readyCount,
          })}{batchMode === 'multi' ? ' · ' + t('按格式自动分角 {direct} 章 · 需 AI 编剧 {ai} 章（约 {reqs} 次请求）', {
            direct: estimate.structuredAutoCastCount ?? 0,
            ai: estimate.needsAiCastCount ?? 0,
            reqs: estimate.estimatedAiRequests ?? 0,
          }) : ''}</small>}

          <div className="lv-inline">
            <button type="submit" className="lv-primary" disabled={busy || batchRun?.state === 'running' || !estimate?.chapterCount}>{t('开始批量制作')}</button>
            {openSettings && <button type="button" className="lv-subtle" onClick={() => openSettings('custom-engines')}>{t('配置引擎与模型')}</button>}
          </div>
        </form>
      )}

      {batchRun && <div className="lv-batch-status" role="status">
        <div className="lv-heading">
          <strong>{t('最近批次状态：{state}', { state: t(BATCH_STATE_LABELS[batchRun.state] ?? batchRun.state) })}</strong>
          <div className="lv-inline">
            {batchRun.state === 'paused' && (
              <button type="button" className="lv-primary" disabled={busy} onClick={() => void resumeBatch()}>{t('恢复继续')}</button>
            )}
            {failedList.length > 0 && batchRun.state !== 'running' && (
              <button type="button" className="lv-subtle" disabled={busy} onClick={() => void retryBatchFailed()}>{t('重试失败章节')}</button>
            )}
            {['running', 'paused'].includes(batchRun.state) && (
              <button type="button" className="lv-subtle" disabled={busy} onClick={() => void cancelBatch()}>{t('取消剩余任务')}</button>
            )}
          </div>
        </div>
        <small>{t('已完成 {done}/{total} · 运行中 {running} · 排队 {queued} · 暂停 {paused} · 取消 {cancelled} · 失败 {failed}', {
          done: batchRun.counts?.completed ?? 0,
          total: batchRun.counts?.total ?? 0,
          running: batchRun.counts?.running ?? 0,
          queued: batchRun.counts?.queued ?? 0,
          paused: batchRun.counts?.paused ?? 0,
          cancelled: batchRun.counts?.cancelled ?? 0,
          failed: batchRun.counts?.failed ?? 0,
        })}</small>
        {failedList.length > 0 && <ul className="lv-muted">
          {failedList.slice(0, 10).map((item, idx) => <li key={idx}>{item.title}：{explain({ message: item.error })}</li>)}
        </ul>}
      </div>}
    </section>
  </div>
}
