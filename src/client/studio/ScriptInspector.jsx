import React, { useEffect, useRef, useState } from 'react'
import { displayText, translate as t } from '../i18n/locale.mjs'
import { formatBytes } from '../api.mjs'
import { Icon } from '../components/Icon.jsx'
import { INSTRUCT_MAX, INSTRUCT_PRESETS, presetIntensity } from '../../domain/voice-direction.mjs'
import { resolveInlinePronunciation } from '../../domain/pronunciation.mjs'
import { stripPauseMarkup } from '../../domain/pause-markup.mjs'
import { isDirectedNeutral, roleDisplayName } from '../i18n/display.mjs'
import { pickTakeKey } from './scriptAudio.mjs'

const EMOTION_LABELS = { neutral: '平静', happy: '喜悦', sad: '悲伤', angry: '愤怒', afraid: '害怕', tense: '紧张', gentle: '温柔' }
const PRESET_PAUSES = [
  { label: '停顿 400ms', tag: '[pause:400ms]' },
  { label: '停顿 600ms', tag: '[pause:600ms]' },
  { label: '停顿 1.2s', tag: '[pause:1.2s]' },
]

export function ScriptInspector({
  part,
  number,
  roles,
  lineVoice,
  canPickVoice,
  onPickVoice,
  onNewRole,
  engine,
  effectiveVoice = null,
  orderedEngines = [],
  keyMissing = false,
  openSettings = null,
  onOpenVoices = null,
  supportsRetake = false,
  supportsV3Content = false,
  canStructureEdit = false,
  canMergeNext = false,
  onSplit,
  onMergeNext,
  onInsertAfter,
  onOmit,
  mode,
  readOnly,
  facts,
  ready,
  retakeBlock,
  busy,
  lexiconHits,
  onChange,
  onInsertPause,
  onInsertPronunciation,
  onPreviewRow,
  onSynthesize,
  onRetake,
  onOpenLexicon,
  takeDrawer,
  takeCounts = null,
  onLoadTakes,
  onPreviewTake,
  onActivateTake,
  onDeleteTake,
  onSwitchHistoryVoice = null,
  checkHistoryVoiceUsable = null,
  takeBusyId,
  onAiRefine,
  fragments,
  renderFragmentEditor,
  extraActions,
  pendingPart = false,
  onCancelRetake = null,
  retakeCancelling = false,
}) {
  const [draftInstruct, setDraftInstruct] = useState(part?.instruct ?? '')
  const [draftBody, setDraftBody] = useState(part?.content ?? '')
  const [inserting, setInserting] = useState(false)
  const [insertText, setInsertText] = useState('')
  const [pronOpen, setPronOpen] = useState(false)
  const [pronTerm, setPronTerm] = useState('')
  const [pronAlias, setPronAlias] = useState('')
  const [fragmentsOpen, setFragmentsOpen] = useState(false)
  const [pendingHistoryVoice, setPendingHistoryVoice] = useState(null)
  const bodyRef = useRef(null)

  useEffect(() => {
    setFragmentsOpen(false)
    setPendingHistoryVoice(null)
  }, [part?.id])

  useEffect(() => {
    setDraftInstruct(part?.instruct ?? '')
    setDraftBody(part?.content ?? '')
    setInserting(false)
    setInsertText('')
    setPronOpen(false)
    setPronTerm('')
    setPronAlias('')
  }, [part?.id, part?.instruct, part?.content])

  if (!part) {
    return <aside className="lv-inspector" aria-label={t('段落检查器')}>
      <div className="lv-inspector-empty">
        <Icon name="SlidersHorizontal" size={20}/>
        <p>{t('点击左侧任意一句台词，即可在此完成改词拆句、角色情绪、停顿注音与历史版本切换。')}</p>
      </div>
    </aside>
  }

  const cleanText = stripPauseMarkup(resolveInlinePronunciation(part.text).displayText)
  const takeKey = pickTakeKey(facts?.audio?.hits, takeCounts)
  const showsTakes = takeDrawer?.partId === part.id
  const showIntensity = part.emotion && part.emotion !== 'neutral'
  const canEditBody = supportsV3Content && part.content != null && !readOnly

  function commitInstruct() {
    const cur = part.instruct ?? ''
    if (draftInstruct !== cur) onChange?.(part, { instruct: draftInstruct || undefined })
  }

  function commitBody() {
    const next = draftBody.trim()
    if (!next || next === (part.content ?? '')) {
      setDraftBody(part.content ?? '')
      return
    }
    onChange?.(part, { content: next })
  }

  function handleInsertSubmit(event) {
    event.preventDefault()
    const clean = insertText.trim()
    if (!clean) return
    onInsertAfter?.(clean)
    setInsertText('')
    setInserting(false)
  }

  function applyPron(e) {
    e.preventDefault()
    const term = pronTerm.trim()
    const alias = pronAlias.trim()
    if (!term || !alias) return
    onInsertPronunciation?.(part, term, alias)
    setPronOpen(false)
    setPronTerm('')
    setPronAlias('')
  }

  return <aside className="lv-inspector" aria-label={t('段落检查器')}>
    <header className="lv-inspector-head">
      <div className="lv-inline">
        <strong>{t('第 {v1} 段检查器', { v1: number })}</strong>
        {facts?.status && <small className="lv-script-status">{facts.status}</small>}
      </div>
      <div className="lv-inline">
        {ready && <button type="button" className="lv-subtle" onClick={() => onPreviewRow?.(part)}>
          <Icon name="Play"/>{" " + t('试听')}
        </button>}
        {takeKey && <button type="button" className="lv-subtle" onClick={() => onLoadTakes?.(part, takeKey)}>
          <Icon name="Layers"/>{" " + t('历史版本')}
        </button>}
      </div>
    </header>

    <div className="lv-inspector-quote lv-row-editor">
      {canEditBody ? <label className="lv-inspector-field">
        <span>{t('台词')}</span>
        <textarea ref={bodyRef} rows={3} disabled={readOnly} value={draftBody}
          onChange={e => setDraftBody(e.target.value)}
          onBlur={commitBody}
          onKeyDown={e => {
            if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'b' || e.key === 'B')) {
              if (canStructureEdit && onSplit) {
                e.preventDefault()
                onSplit(e.currentTarget.selectionStart)
              }
              return
            }
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitBody() }
          }}/>
      </label> : <p>{cleanText}</p>}

      {canStructureEdit && <div className="lv-inline lv-row-edit-tools">
        <button type="button" className="lv-subtle" disabled={readOnly} title={t('在光标位置拆成两句 (Ctrl+B)')} onClick={() => onSplit?.(bodyRef.current?.selectionStart)}>
          <Icon name="Scissors"/>{" " + t('在光标处拆句')}
        </button>
        <button type="button" className="lv-subtle" disabled={readOnly || !canMergeNext} onClick={() => onMergeNext?.()}>
          <Icon name="Merge"/>{" " + t('与下句合并')}
        </button>
        <button type="button" className="lv-subtle" disabled={readOnly} onClick={() => setInserting(v => !v)}>
          <Icon name="Plus"/>{" " + t('下方插入一句')}
        </button>
        <button type="button" className="lv-subtle" disabled={readOnly} onClick={() => onOmit?.()}>
          <Icon name="Trash2"/>{" " + t('跳过此句')}
        </button>
      </div>}

      {canStructureEdit && inserting && <form className="lv-inline lv-row-insert" onSubmit={handleInsertSubmit}>
        <input aria-label={t('新台词内容')} value={insertText} onChange={e => setInsertText(e.target.value)} placeholder={t('输入要插入的台词或旁白…')} autoFocus/>
        <button type="submit" className="lv-primary" disabled={readOnly || !insertText.trim()}>{t('插入')}</button>
        <button type="button" onClick={() => { setInserting(false); setInsertText('') }}>{t('取消')}</button>
      </form>}

      {lexiconHits?.length > 0 && <div className="lv-chip-row" aria-label={t('命中的发音词典')}>
        {lexiconHits.map((hit, idx) => <span key={idx} className="lv-chip lv-lexicon-chip">{hit.term} → {hit.replacement}</span>)}
      </div>}
    </div>

    <div className="lv-inspector-section">
      <div className="lv-inspector-head">
        <label className="lv-inspector-field" style={{ flex: 1 }}>
          <span>{t('说话人')}</span>
          <select aria-label={t('说话人')} disabled={readOnly} value={part.roleId} onChange={e => onChange?.(part, { roleId: e.target.value })}>
            {roles.map(role => <option key={role.id} value={role.id}>{roleDisplayName(role)}</option>)}
          </select>
        </label>
        {onNewRole && <button type="button" className="lv-subtle" disabled={readOnly} onClick={() => onNewRole(part)}>{t('＋新角色')}</button>}
      </div>
      <div className="lv-inspector-voice">
        <small>{t('本书音色：')}{lineVoice?.(part.roleId)}</small>
        {canPickVoice?.(part.roleId) && <button type="button" className="lv-link" disabled={busy} onClick={() => onPickVoice?.(part.roleId)}>
          {t('更换此角色在本书的音色')}
        </button>}
      </div>
      <small className="lv-muted">{t('音色修改应用于本书该角色；仅「重新合成」作用于本句。')}</small>
      {effectiveVoice?.engine === 'laivox' && keyMissing && <small className="lv-error" role="status">
        {t('当前角色使用 LaiVox，需先连接 LaiVox 或更换此角色音色。')}{' '}
        {openSettings && <button type="button" className="lv-link" onClick={() => openSettings('laivox')}>{t('去连接 LaiVox')}</button>}
      </small>}
    </div>

    <div className="lv-inspector-section">
      <span>{t('情绪预设')}</span>
      <div className="lv-chip-row" role="group" aria-label={t('第 {v1} 段情绪', { v1: number })}>
        {Object.entries(EMOTION_LABELS).map(([id, label]) => {
          const directed = isDirectedNeutral(part)
          const pressed = id === 'neutral' ? (part.emotion === 'neutral' && !directed) : part.emotion === id
          return <button key={id} type="button" className="lv-chip"
            aria-pressed={pressed} disabled={readOnly}
            onClick={() => onChange?.(part, {
              emotion: id,
              intensity: id === 'neutral' ? 0 : (part.intensity === 2 ? 2 : presetIntensity(id, 0)),
              ...(id === 'neutral' && directed ? { instruct: undefined } : {}),
            })}>
            {t(label)}
          </button>
        })}
      </div>
      {isDirectedNeutral(part) && <small className="lv-muted">{t('当前按演播指令演绎')}</small>}
      {showIntensity && <div className="lv-chip-row">
        <button type="button" className="lv-chip" aria-pressed={part.intensity !== 2} disabled={readOnly}
          onClick={() => onChange?.(part, { intensity: 1 })}>{t('一般强度')}</button>
        <button type="button" className="lv-chip" aria-pressed={part.intensity === 2} disabled={readOnly}
          onClick={() => onChange?.(part, { intensity: 2 })}>{t('强烈')}</button>
      </div>}
      <label className="lv-inspector-field">
        <span>{t('语气与读法提示')}</span>
        {(() => {
          const effEngine = effectiveVoice?.engine || engine
          const effManifest = Array.isArray(orderedEngines) ? orderedEngines.find(item => item.id === effEngine) : null
          const supportsInstruct = effEngine === 'laivox' || Boolean(effManifest?.capabilities?.supportsInstruct)
          if (!supportsInstruct && effEngine) {
            return <small className="lv-muted">
              {t('当前角色使用{platform}，暂不支持手写逐句语气。', { platform: effectiveVoice?.engineLabel || effEngine })}
              {onOpenVoices && <>{" "}<button type="button" className="lv-link" onClick={onOpenVoices}>{t('试听 LaiVox 音色')}</button></>}
            </small>
          }
          return null
        })()}
        <textarea rows={2} maxLength={INSTRUCT_MAX} disabled={readOnly}
          value={draftInstruct} placeholder={INSTRUCT_PRESETS[part.emotion] ? t('默认：{v1}', { v1: INSTRUCT_PRESETS[part.emotion] }) : t('可选：填写具体语气、停顿、节奏提示')}
          onChange={e => setDraftInstruct(e.target.value)}
          onBlur={commitInstruct}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitInstruct() } }}/>
      </label>
    </div>

    {(onInsertPause || onOpenLexicon) && <div className="lv-inspector-section">
      <span>{t('停顿与发音插入')}</span>
      <div className="lv-chip-row">
        {onInsertPause && PRESET_PAUSES.map(item => <button key={item.tag} type="button" className="lv-chip" disabled={readOnly}
          onClick={() => onInsertPause(part, item.tag)}>
          {t(item.label)}
        </button>)}
        {onInsertPronunciation && <button type="button" className="lv-chip" disabled={readOnly}
          onClick={() => setPronOpen(v => !v)}>
          {t('+ 行内注音')}
        </button>}
        {onOpenLexicon && <button type="button" className="lv-chip" onClick={onOpenLexicon}>
          <Icon name="BookText" size={14}/>{" " + t('发音词典')}
        </button>}
      </div>
      {pronOpen && onInsertPronunciation && <form className="lv-inline lv-inspector-pron-form" onSubmit={applyPron}>
        <input aria-label={t('原词')} value={pronTerm} onChange={e => setPronTerm(e.target.value)} placeholder={t('原词（如：银行）')}/>
        <input aria-label={t('读音')} value={pronAlias} onChange={e => setPronAlias(e.target.value)} placeholder={t('读作（如：银航）')}/>
        <button type="submit" className="lv-primary" disabled={!pronTerm.trim() || !pronAlias.trim()}>{t('插入')}</button>
      </form>}
    </div>}

    <div className="lv-inspector-section lv-inline">
      {!ready && <button type="button" className="lv-primary" disabled={readOnly || pendingPart} onClick={() => onSynthesize?.(part)}>
        {pendingPart ? t('正在准备…') : t('合成这一段')}
      </button>}
      {ready && supportsRetake && !facts?.retakeState && <button type="button" className="lv-subtle" disabled={busy || pendingPart || Boolean(retakeBlock)}
        onClick={() => onRetake?.(part)}>
        <Icon name="RefreshCw"/>{" " + (pendingPart ? t('正在准备…') : t('重新合成'))}
      </button>}
      {facts?.retakeState === 'active' && <span className="lv-inline" role="status">
        <small className="lv-muted">{t('正在重新合成…')}</small>
        {onCancelRetake && <button type="button" className="lv-subtle" disabled={busy || retakeCancelling} onClick={() => onCancelRetake()}>
          {retakeCancelling ? t('正在取消') : t('取消重新合成')}
        </button>}
      </span>}
      {onAiRefine && <button type="button" className="lv-subtle" disabled={readOnly} onClick={() => onAiRefine(part)}>
        <Icon name="Sparkles"/>{" " + t('AI 语气建议')}
      </button>}
      {extraActions}
    </div>

    {Array.isArray(fragments) && fragments.length > 1 && renderFragmentEditor && <details className="lv-inspector-section lv-script-detail" open={fragmentsOpen} onToggle={e => setFragmentsOpen(e.currentTarget.open)}>
      <summary>{t('分别调整片段')}</summary>
      {fragmentsOpen && fragments.map(frag => <div className="lv-script-fragment" key={frag.id}>
        <p>{frag.text}</p>
        {renderFragmentEditor(frag)}
      </div>)}
    </details>}

    {showsTakes && <div className="lv-inspector-section lv-take-drawer" role="region" aria-label={t('历史版本')}>
      <strong>{t('历史版本')}</strong>
      {takeDrawer.loading ? <small role="status">{t('正在读取历史版本…')}</small>
        : takeDrawer.error ? <small role="alert" className="lv-error">{displayText(takeDrawer.error)}</small>
        : <>
          {takeDrawer.active && <div className="lv-take-row" data-active="true">
            <div className="lv-take-meta">
              <strong>{t('当前版本')}</strong>
              <small>{takeDrawer.active.codec} · {formatBytes(takeDrawer.active.bytes)}{takeDrawer.active.frames && takeDrawer.active.rate ? ` · ${(takeDrawer.active.frames / takeDrawer.active.rate).toFixed(1)}s` : ''}</small>
            </div>
            <button type="button" className="lv-subtle" onClick={() => onPreviewTake?.(takeDrawer.key)}><Icon name="Play"/>{" " + t('试听')}</button>
          </div>}
          {takeDrawer.takes.length === 0 && <small className="lv-muted">{t('暂无归档历史版本。')}</small>}
          {takeDrawer.takes.map(tk => <div key={tk.id} className="lv-take-row">
            <div className="lv-take-meta">
              <span>{tk.created ? new Date(tk.created).toLocaleTimeString() : t('历史版本')}</span>
              <small>{tk.codec} · {formatBytes(tk.bytes)}{tk.frames && tk.rate ? ` · ${(tk.frames / tk.rate).toFixed(1)}s` : ''}</small>
            </div>
            <div className="lv-inline">
              <button type="button" className="lv-subtle" onClick={() => onPreviewTake?.(takeDrawer.key, tk.id)}><Icon name="Play"/></button>
              <button type="button" className="lv-primary" disabled={Boolean(takeBusyId)} onClick={() => onActivateTake?.(takeDrawer.key, tk.id)}>{t('设为当前版本')}</button>
              <button type="button" className="lv-subtle" aria-label={t('删除版本')} disabled={Boolean(takeBusyId)} onClick={() => onDeleteTake?.(takeDrawer.key, tk.id)}><Icon name="Trash2"/></button>
            </div>
          </div>)}
          {Array.isArray(takeDrawer.voiceHistory) && takeDrawer.voiceHistory.some(item => !item.current) && (
            <div className="lv-take-voice-history" role="region" aria-label={t('跨音色历史录音')}>
              <strong>{t('跨音色历史录音')}</strong>
              {takeDrawer.voiceHistory.filter(item => !item.current).map(item => {
                const check = checkHistoryVoiceUsable ? checkHistoryVoiceUsable(item) : { usable: Boolean(item.voiceId && item.engine), reason: '' }
                return (
                  <div key={item.key} className="lv-take-row">
                    <div className="lv-take-meta">
                      <span>{item.voiceName || item.voiceId || t('未知音色')}</span>
                      <small>{item.engine || 'edge'}{item.codec ? ` · ${item.codec}` : ''}{item.bytes ? ` · ${formatBytes(item.bytes)}` : ''}</small>
                      {!check.usable && check.reason && <small className="lv-muted">{check.reason}</small>}
                    </div>
                    <div className="lv-inline">
                      <button type="button" className="lv-subtle" onClick={() => onPreviewTake?.(item.key)}><Icon name="Play"/>{" " + t('试听')}</button>
                      {onSwitchHistoryVoice && (
                        <button type="button" className="lv-subtle" disabled={!check.usable || busy} title={check.usable ? t('切回此音色（影响本书该角色）') : check.reason} onClick={() => setPendingHistoryVoice(item)}>
                          {t('切回此音色')}
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
              {pendingHistoryVoice && <div className="lv-take-confirm" role="alert">
                <small>{t('切回「{name}」将更新该角色在本书的配音配置，影响本书所有引用该角色的章节。', { name: pendingHistoryVoice.voiceName || pendingHistoryVoice.voiceId || t('该音色') })}</small>
                <div className="lv-inline">
                  <button type="button" className="lv-primary" disabled={busy} onClick={() => {
                    const target = pendingHistoryVoice
                    setPendingHistoryVoice(null)
                    void onSwitchHistoryVoice(target)
                  }}>{t('确认切回')}</button>
                  <button type="button" className="lv-subtle" onClick={() => setPendingHistoryVoice(null)}>{t('取消')}</button>
                </div>
              </div>}
            </div>
          )}
        </>}
    </div>}
  </aside>
}
