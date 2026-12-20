import { displayText, deferText, getLanguage, translate as t } from '../i18n/locale.mjs'
import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import { explain, formatBytes, get, getAudio, post } from '../api.mjs'
import { useVoiceDirectory } from '../editorial/VoicePicker.jsx'
import { RETENTION_CHOICES, shortenWarning } from '../library/snippets.mjs'
import { ModelOptions } from '../editorial/ModelOptions.jsx'
import { MODE_NAMES } from '../stage/ProductionBar.jsx'
import { engineSettingNote } from '../workbench/enginePitch.mjs'
import { aiQuotaSummary, deniedLine, isSoftPackNotice, ledgerLine, openUsageDay, paceMeterView, packPriceLine, shortDate, usageBlock, usageBreakdown, usageLine } from '../workbench/laivox.mjs'
import { ensurePackLink, notePackOpened, usePackLink, withPackTab } from '../workbench/packLink.mjs'
import { previewChannel } from '../player/previewChannel.mjs'
import { ActivityMark, LevelBar, StorageUsage } from '../components/Metrics.jsx'
import { Icon } from '../components/Icon.jsx'
import { describeAnnouncement } from '../announcements/format.mjs'
import { LAIVOX_DEFAULT_NARRATOR, narratorDefaultFor, recommendedLaivoxNarrators } from '../../domain/voice-assignment.mjs'
import { DEFAULT_LOUDNESS_TARGET } from '../../domain/production.mjs'
import { isCustomEngineId } from '../../domain/engine-caps.mjs'
import { resolveEngineLabel, sortEnginesLaiVoxFirst } from '../../domain/role-voice-resolve.mjs'
import { resolveSettingsTab, summarizeAudioDsp } from './settingsTabs.mjs'
import { CustomEnginesCard, CustomEngineEditorView, createCustomEngineDraft } from './CustomEnginesSection.jsx'
import { QuickGuideCard } from '../help/QuickGuideCard.jsx'

// Every control here takes effect and is saved as soon as it changes; there is
// no separate save step. Production choices (mode, cleaning, model, engine)
// also apply to the current session right away.

function CardHead({ id, icon, accent = false, title, badge = null, badgeTone = '', actions = null }) {
  return <div className="lv-settings-card-head">
    <div className="lv-settings-card-title-group">
      {icon && <span className={'lv-settings-card-icon' + (accent ? ' is-accent' : '')}><Icon name={icon} size={14}/></span>}
      <h3 id={id}>{title}</h3>
      {badge != null && badge !== '' && <span className={'lv-settings-badge' + (badgeTone ? ` is-${badgeTone}` : '')}>{badge}</span>}
    </div>
    {actions && <div className="lv-settings-card-actions">{actions}</div>}
  </div>
}

function Appearance({ values, save }) {
  const skin = values.skin ?? 'paper'
  const theme = values.theme ?? 'system'
  return <section className="lv-card">
    <CardHead id="lv-appearance" icon="Palette" title={t("外观")} badge={skin === 'paper' ? t('纸墨') : t('石墨')}/>
    <div className="lv-skin-previews" role="group" aria-label={t("风格")}>{[['paper', t('纸墨')], ['graphite', t('石墨')]].map(([value, label]) =>
      <button type="button" key={value} className="lv-ui lv-skin-preview" data-skin={value} data-theme={theme} aria-pressed={skin === value}
        onClick={() => { if (skin !== value) void save({ skin: value }) }}><span>{t("文")}</span>{label}</button>)}</div>
    <div className="lv-segmented" role="group" aria-label={t("明暗")}>{[['system', t('跟随系统')], ['light', t('浅色')], ['dark', t('深色')]].map(([value, label]) =>
      <button type="button" key={value} aria-pressed={theme === value} onClick={() => { if (theme !== value) void save({ theme: value }) }}>{label}</button>)}</div>
  </section>
}

function Listening({ values, save }) {
  return <section className="lv-card">
    <CardHead id="lv-listening" icon="Headphones" title={t("听书播放")}/>
    <label className="lv-check"><input type="checkbox" checked={values.paragraphPause !== false} onChange={event => void save({ paragraphPause: event.target.checked })}/>{" " + t("段落之间稍作停顿")}</label>
    <label className="lv-check"><input type="checkbox" checked={values.autoContinue !== false} onChange={event => void save({ autoContinue: event.target.checked })}/>{" " + t("章末自动续播下一章")}</label>
  </section>
}

// The LaiVox bar above the chat input. Proposals waiting for confirmation are
// shown under the reply either way; this only decides when the bar appears.
function Conversation({ values, save }) {
  const value = values.chatDock ?? 'auto'
  const capsuleValue = values.miniCapsule ?? 'auto'
  return <section className="lv-card">
    <CardHead id="lv-conversation" icon="MessageSquare" title={t("对话工作条与迷你播放条")}/>
    <span className="lv-field-label">{t("输入框上方的 LaiVox 栏")}</span>
    <div className="lv-segmented" role="group" aria-label={t("输入框上方的 LaiVox 栏")}>{[['auto', t('自动')], ['active', t('只在待确认或制作中')], ['never', t('不显示')]].map(([key, label]) =>
      <button type="button" key={key} aria-pressed={value === key} onClick={() => { if (value !== key) void save({ chatDock: key }) }}>{label}</button>)}</div>
    <small>{t("控制输入框上方的 LaiVox 栏何时显示。「自动」时也会显示「继续听」；待确认的朗读任务和导入始终显示在回答下方。")}</small>
    <span className="lv-field-label">{t("右下角迷你播放条")}</span>
    <div className="lv-segmented" role="group" aria-label={t("右下角迷你播放条")}>{[['auto', t('播放或暂停时')], ['playing', t('仅播放时')], ['never', t('不显示')]].map(([key, label]) =>
      <button type="button" key={key} aria-pressed={capsuleValue === key} onClick={() => { if (capsuleValue !== key) void save({ miniCapsule: key }) }}>{label}</button>)}</div>
    <small>{t("离开工作台后右下角悬浮播放条的显示时机；也可随时点条上的 × 关闭。对话消息的即时朗读提示不受影响。")}</small>
    <small>{t("对话右侧栏「伴听视图」会共享当前播放器状态，方便边听边聊。")}</small>
  </section>
}

// Voices for reading chat messages and AI replies aloud, by language.
const SPEECH_LANGUAGES = [['zh-CN', '简体中文', 'zh-CN-'], ['zh-TW', '繁体中文', 'zh-TW-'], ['en', '英文', 'en-']]
const SPEECH_DEFAULTS = { 'zh-CN': 'zh-CN-XiaoxiaoNeural', 'zh-TW': 'zh-TW-HsiaoChenNeural', en: 'en-US-AriaNeural' }
// The voices of one language; the chosen one stays listed even when the
// directory is still loading or no longer has it.
function speechOptions(voices, prefix, chosen) {
  const list = (voices ?? []).filter(voice => voice.id.startsWith(prefix))
  return list.some(voice => voice.id === chosen) ? list : [{ id: chosen, name: chosen }, ...list]
}
function Speech({ values, save }) {
  const chosen = { ...SPEECH_DEFAULTS, ...(values.speechVoices ?? {}) }
  const { voices, problem, reload } = useVoiceDirectory('edge')
  const [preview, setPreview] = useState({ id: null, error: '' })
  const run = useRef(0)
  useEffect(() => () => { run.current++; previewChannel()?.cancelPrefix('speech:') }, [])
  async function listen(id) {
    const channel = previewChannel()
    if (!channel) return
    if (preview.id === id) {
      run.current++
      channel.cancelPrefix('speech:')
      setPreview({ id: null, error: '' })
      return
    }
    const mine = ++run.current
    setPreview({ id, error: '' })
    try {
      await channel.play('speech:' + id, [signal => getAudio('edge', id, signal)], { restorePlayback: true })
      if (mine === run.current) setPreview({ id: null, error: '' })
    } catch (error) {
      if (mine === run.current) setPreview({ id: null, error: deferText(() => explain(error)) })
    }
  }
  return <section className="lv-card">
    <CardHead id="lv-speech" icon="Volume2" title={t("对话消息朗读（Edge）")}/>
    <small>{t("仅用于对话里「用 Edge 朗读」和 AI 即时朗读，按文字语言自动选择（不影响小说制作音色）。")}</small>
    {SPEECH_LANGUAGES.map(([key, label, prefix]) => <div className="lv-inline lv-speech-voice" key={key}>
      <label>{t(label)}<select aria-label={t("{v1}朗读音色", { v1: t(label) })} value={chosen[key]} disabled={!voices}
        onChange={event => { if (event.target.value !== chosen[key]) void save({ speechVoices: { ...chosen, [key]: event.target.value } }) }}>
        {speechOptions(voices, prefix, chosen[key]).map(voice =>
          <option key={voice.id} value={voice.id}>{voice.name ?? voice.id}</option>)}
      </select></label>
      <button type="button" aria-label={t("试听{v1}朗读音色", { v1: t(label) })} onClick={() => void listen(chosen[key])}>{preview.id === chosen[key] ? t('停止') : t('试听')}</button>
    </div>)}
    {problem && <div className="lv-inline"><small role="alert" className="lv-error">{displayText(problem)}</small><button type="button" onClick={reload}>{t("重试")}</button></div>}
    {preview.error && <small role="alert" className="lv-error">{displayText(preview.error)}</small>}
    <small>{t("朗读会把文字发送到微软 Edge 在线语音服务，不需要账号。")}</small>
  </section>
}

function Production({ options, choose, engines, models, reloadModels, busy, openVoices, newBookEngine }) {
  const rawList = Array.isArray(engines) && engines.length ? engines : [
    { id: 'edge', label: 'Edge 在线语音', kind: 'edge', provider: 'edge', isCustom: false, isLocal: false },
    { id: 'laivox', label: 'LaiVox', kind: 'laivox', provider: 'laivox', isCustom: false, isLocal: false },
  ]
  const list = sortEnginesLaiVoxFirst(rawList)
  const selectedEngine = newBookEngine || options.engine
  const activeManifest = list.find(item => item.id === selectedEngine) ?? null
  return <section className="lv-card">
    <CardHead id="lv-models" icon="AudioLines" accent title={t("制作与声音设置")} badge={resolveEngineLabel(selectedEngine, list, { short: false })} badgeTone="ok"
      actions={openVoices ? <button type="button" className="lv-subtle" onClick={openVoices}>{t("打开音色库")}</button> : null}/>
    <span className="lv-field-label">{t("新书默认配音来源")}</span>
    {list.length >= 4 ? (
      <div className="lv-engine-grid" role="group" aria-label={t("新书默认配音来源")}>{list.map(item => {
        const value = item.id
        const isCustom = isCustomEngineId(value)
        const isLocal = Boolean(item.isLocal)
        const title = item.billingNote || (value === 'laivox'
          ? t('推荐使用 · 增值付费，需 API Key（支持会员额度或朗读时长包）')
          : isLocal
            ? t('自建本地配音 · 使用本机部署的语音服务合成')
            : isCustom
              ? t('第三方配音平台（自带 Key）')
              : t('内置在线语音 · 无需账号'))
        const kindLabel = value === 'laivox'
          ? t('增值')
          : isLocal
            ? t('本地')
            : isCustom
              ? t('第三方')
              : t('内置')
        const selected = selectedEngine === value
        return <button type="button" key={value} className="lv-engine-card" disabled={busy} aria-pressed={selected}
          title={title}
          onClick={() => { if (!selected) void choose({ engine: value }) }}>
          <span className="lv-engine-card-head">
            <span className="lv-engine-card-name">{resolveEngineLabel(value, list, { short: false })}</span>
            {value === 'laivox' && <span className="lv-badge-rec">{t('推荐')}</span>}
          </span>
          <small className="lv-engine-card-kind">{kindLabel}</small>
        </button>
      })}</div>
    ) : (
      <div className="lv-segmented" role="group" aria-label={t("新书默认配音来源")}>{list.map(item => {
        const value = item.id
        const isCustom = isCustomEngineId(value)
        const isLocal = Boolean(item.isLocal)
        const title = item.billingNote || (value === 'laivox'
          ? t('推荐使用 · 增值付费，需 API Key（支持会员额度或朗读时长包）')
          : isLocal
            ? t('自建本地配音 · 使用本机部署的语音服务合成')
            : isCustom
              ? t('第三方配音平台（自带 Key）')
              : t('内置在线语音 · 无需账号'))
        const selected = selectedEngine === value
        return <button type="button" key={value} disabled={busy} aria-pressed={selected}
          title={title}
          onClick={() => { if (!selected) void choose({ engine: value }) }}>
          {resolveEngineLabel(value, list, { short: false })}{value === 'laivox' && <span className="lv-badge-rec">{t('推荐')}</span>}
        </button>
      })}</div>
    )}
    <small>{engineSettingNote(selectedEngine, options.mode, activeManifest)}</small>
    <small className="lv-muted">{t('单个角色可在编导台或选音色弹窗中随时指定其他来源（不受此默认切换影响）。')}</small>
    <span className="lv-field-label">{t("默认制作模式")}</span>
    <div className="lv-segmented" role="group" aria-label={t("默认制作模式")}>{Object.entries(MODE_NAMES).map(([value, label]) =>
      <button type="button" key={value} disabled={busy} aria-pressed={options.mode === value} onClick={() => { if (options.mode !== value) void choose({ mode: value }) }}>{t(label)}</button>)}</div>
    <label className="lv-check"><input type="checkbox" disabled={busy} checked={options.clean} onChange={event => void choose({ clean: event.target.checked })}/>{" " + t("每次制作前先用 AI 清洗正文")}</label>
    <small>{t("关闭时，检测到疑似广告行会在制作条上提示，可只对这一次清洗。")}</small>
    {models?.length ? <ModelOptions models={models} selection={options.selection ?? models[0]} disabled={busy} onChange={selection => void choose({ selection })}/>
      : <div className="lv-inline"><small>{models ? t('请先在 DSH 配置文本模型。') : t('模型列表暂不可用。')}</small><button type="button" onClick={() => reloadModels()}>{t("重试")}</button></div>}
    <small>{t("选择「本地基础分角」时会把相关正文发送给所选 DSH 模型并消耗该模型额度；也可在每本书的制作单中选用 LaiVox 云端精编。")}</small>
  </section>
}

function Storage({ values, save, space, compact, decide, changed }) {
  const stored = Number(values.audioLimit)
  const storedGib = Number.isFinite(stored) && stored > 0 ? Number((stored / 1024 ** 3).toFixed(2)) : 2
  const [limit, setLimit] = useState(String(storedGib))
  const [limitError, setLimitError] = useState('')
  const [storage, setStorage] = useState({ busy: false, message: '' })
  useEffect(() => { setLimit(String(storedGib)) }, [storedGib])
  function commitLimit() {
    const gib = Number(limit)
    if (!Number.isFinite(gib) || gib < 0.5 || gib > 20) { setLimitError(deferText(() => t('音频上限需在 0.5–20 GiB 之间。'))); return }
    setLimitError('')
    const bytes = Math.round(gib * 1024 ** 3)
    if (bytes !== stored) void save({ audioLimit: bytes })
  }
  async function compactStorage() {
    setStorage({ busy: true, message: '' })
    try {
      const result = await compact()
      const before = Number(result?.before) || 0
      const after = Number(result?.after) || 0
      setStorage({ busy: false, message: deferText(() => t("已释放 {v1}（{v2} → {v3}）", { v1: formatBytes(Math.max(0, before - after)), v2: formatBytes(before), v3: formatBytes(after) })) })
    } catch { setStorage({ busy: false, message: '' }) }
  }
  return <section className="lv-card">
    <CardHead id="lv-storage" icon="HardDrive" title={t("本地存储与清理")}/>
    <StorageUsage space={space}/>
    <label>{t("音频上限（GiB）")}<input type="number" min="0.5" max="20" step="0.5" value={limit}
      onChange={event => { setLimit(event.target.value); setLimitError('') }} onBlur={commitLimit}
      onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }}/></label>
    <small>{t("可设置 0.5–20 GiB，重新打开 DSH 后生效。")}</small>
    <small>{t("新的 LaiVox 段落优先保存为 MP3。转码失败时保留原来的 WAV，已有音频保持原样。")}</small>
    {limitError && <small role="alert" className="lv-error">{displayText(limitError)}</small>}
    <Retention values={values} save={save} decide={decide}/>
    <StaleAudio decide={decide} changed={changed}/>
    <div className="lv-inline"><button type="button" className="lv-metric-action" disabled={storage.busy} onClick={compactStorage}>
      {storage.busy && <ActivityMark state="running"/>}{storage.busy ? t('正在整理…') : t('整理存储空间')}
    </button></div>
    {storage.message && <small role="status">{displayText(storage.message)}</small>}
  </section>
}

// How long conversation readings stay after the last listen. Shortening it
// deletes the older ones at once, so it asks first when any would go.
function Retention({ values, save, decide }) {
  const value = values.snippetRetention ?? '7d'
  const [checking, setChecking] = useState(false)
  const [message, setMessage] = useState('')
  const order = ['1d', '7d', '30d', 'never']
  async function choose(next) {
    if (next === value || checking) return
    setMessage('')
    if (order.indexOf(next) < order.indexOf(value)) {
      setChecking(true)
      let count = 0
      try { count = Number((await get('snippets/expiring', { retention: next }))?.count) || 0 }
      catch (error) { setMessage(deferText(() => explain(error))); setChecking(false); return }
      setChecking(false)
      if (shortenWarning(next, count) && await decide({ title: deferText(() => t('缩短保留期？')),
        text: deferText(() => shortenWarning(next, count)),
        choices: [['save', deferText(() => t('缩短并删除'))], [null, deferText(() => t('返回'))]], destructive: true }) !== 'save') return
    }
    void save({ snippetRetention: next })
  }
  return <>
    <span className="lv-field-label">{t("对话片段保留期")}</span>
    <div className="lv-segmented" role="group" aria-label={t("对话片段保留期")}>{RETENTION_CHOICES.map(([key, label]) =>
      <button type="button" key={key} disabled={checking} aria-pressed={value === key} onClick={() => void choose(key)}>{t(label)}</button>)}</div>
    <small>{t("仅针对对话中生成的片段，从最后一次收听算起；到期后删除正文、音频和播放进度。制作中的不会删除，保存到书架的不受影响。")}</small>
    {message && <small role="alert" className="lv-error">{displayText(message)}</small>}
  </>
}

// Audio made for earlier versions of chapters (before an edit, another voice or
// mode). Measured when the settings open; removed only on request.
export function StaleAudio({ decide, changed }) {
  const [stale, setStale] = useState(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [attempt, reload] = useState(0)
  useEffect(() => {
    const abort = new AbortController()
    get('storage/stale-audio', {}, abort.signal).then(result => { if (!abort.signal.aborted) setStale(result) })
      .catch(error => { if (!abort.signal.aborted) setMessage(deferText(() => explain(error))) })
    return () => abort.abort()
  }, [attempt])
  async function clear() {
    if (await decide({ title: deferText(() => t("清理 {v1} 旧版音频？", { v1: formatBytes(stale.bytes) })),
      text: deferText(() => t("涉及 {v1} 章。当前版本和正在收听的完整版本会保留。", { v1: stale.chapters })),
      choices: [['clear', deferText(() => t('清理旧版音频'))], [null, deferText(() => t('返回'))]], destructive: true }) !== 'clear') return
    setBusy(true); setMessage('')
    try {
      const result = await post('storage/stale-audio/clear', {})
      setMessage(deferText(() => t("已清理 {v1}", { v1: formatBytes(result?.bytes) }) + (result?.skipped ? t("，{v1} 章正在制作或导出，稍后可再清理", { v1: result.skipped }) : '')))
      changed?.()
    } catch (error) { setMessage(deferText(() => explain(error))) }
    finally { setBusy(false); reload(n => n + 1) }
  }
  return <>
    <div className="lv-inline">
      <small>{t("旧版音频") + " "}{stale ? formatBytes(stale.bytes) : '—'}</small>
      {stale?.bytes > 0 && <button type="button" disabled={busy} onClick={clear}>{busy ? t('正在清理…') : t('清理')}</button>}
    </div>
    {message && <small role="status">{displayText(message)}</small>}
  </>
}

function NarratorDefault({ account, values, save, hideLabel = false }) {
  const stored = values?.laivoxNarratorDefault
  const { voices, problem, reload } = useVoiceDirectory('laivox')
  const [saveError, setSaveError] = useState('')
  const [saving, setSaving] = useState(false)
  const [preview, setPreview] = useState({ playing: false, error: '' })
  const previewKey = 'settings-narrator:' + useId()
  const previewRun = useRef(0)
  useEffect(() => () => {
    previewRun.current++
    previewChannel()?.cancel(previewKey)
  }, [previewKey])
  function stopPreview() {
    previewRun.current++
    previewChannel()?.cancel(previewKey)
    setPreview({ playing: false, error: '' })
  }
  async function listen(voiceId) {
    if (preview.playing) { stopPreview(); return }
    const channel = previewChannel()
    if (!voiceId || !channel) return
    const mine = ++previewRun.current
    setPreview({ playing: true, error: '' })
    try {
      await channel.play(previewKey, signal => getAudio('laivox', voiceId, signal), { restorePlayback: true })
      if (mine === previewRun.current) setPreview({ playing: false, error: '' })
    } catch (error) {
      if (mine === previewRun.current) setPreview({ playing: false, error: deferText(() => explain(error)) })
    }
  }
  async function choose(voiceId) {
    stopPreview()
    setSaving(true)
    setSaveError('')
    try { await save({ laivoxNarratorDefault: voiceId === LAIVOX_DEFAULT_NARRATOR.voiceId ? null : { account, voiceId } }) }
    catch (err) { setSaveError(deferText(() => explain(err))) }
    finally { setSaving(false) }
  }
  const usable = (Array.isArray(voices) ? voices : []).filter(voice => voice?.usable !== false && typeof voice?.id === 'string')
  const selected = narratorDefaultFor('laivox', account, usable, stored)
  const recommended = recommendedLaivoxNarrators(usable)
  const others = usable.filter(voice => voice.owner !== 'mine' && !recommended.includes(voice))
  const options = group => group.map(voice => <option key={voice.id} value={voice.id}>{voice.name || voice.id}</option>)
  const own = usable.filter(voice => voice.owner === 'mine')
  return <div className="lv-laivox-narrator">
    <div className="lv-laivox-voice-control">
      {hideLabel ? (
        <select aria-label={t('默认朗读／旁白音色')} value={selected?.voiceId ?? ''} disabled={saving || !voices} onChange={event => void choose(event.target.value)}>
          {!selected && <option value="" disabled>{voices ? t('默认音色不可用') : t('正在读取音色…')}</option>}
          {recommended.length > 0 && <optgroup label={t('推荐旁白音色')}>{options(recommended)}</optgroup>}
          {others.length > 0 && <optgroup label={t('系统音色')}>{options(others)}</optgroup>}
          {own.length > 0 && <optgroup label={t('我的音色')}>{options(own)}</optgroup>}
        </select>
      ) : (
        <label>{t('默认朗读／旁白音色')}
          <select value={selected?.voiceId ?? ''} disabled={saving || !voices} onChange={event => void choose(event.target.value)}>
            {!selected && <option value="" disabled>{voices ? t('默认音色不可用') : t('正在读取音色…')}</option>}
            {recommended.length > 0 && <optgroup label={t('推荐旁白音色')}>{options(recommended)}</optgroup>}
            {others.length > 0 && <optgroup label={t('系统音色')}>{options(others)}</optgroup>}
            {own.length > 0 && <optgroup label={t('我的音色')}>{options(own)}</optgroup>}
          </select>
        </label>
      )}
      <button type="button" className="lv-metric-action" disabled={saving || !selected} onClick={() => void listen(selected?.voiceId)}
        aria-pressed={preview.playing}>
        {preview.playing ? <ActivityMark state="running" stage="synthesizing"/> : <Icon name="Play" size={14}/>}
        {preview.playing ? t('停止试听') : t('试听')}
      </button>
    </div>
    <small>{t('用于单人朗读和多人制作的旁白。角色单独指定的音色优先。')}</small>
    {stored?.account && stored.account !== account && <small>{t('已保存的默认音色属于另一个账号。')}</small>}
    {voices && stored?.account && stored.account === account && stored.voiceId !== selected?.voiceId && <small>{t('已保存的默认音色目前不可用。')}</small>}
    {problem && <div className="lv-inline"><small role="alert">{displayText(problem)}</small><button type="button" onClick={reload}>{t('重试')}</button></div>}
    {(saveError || preview.error) && <small role="alert">{displayText(saveError || preview.error)}</small>}
  </div>
}

// Host describe(ref) sources that come from launch environment or .env rather than the writable credential store.
const EXTERNAL_KEY_SOURCES = new Set(['env', 'project-env', 'user-env'])

// LaiVox account card: shown once LaiVox is chosen, a key was saved, or the
// user opens the collapsed LaiVox intro. It talks to LaiVox only while mounted.
const INVALID_KEY_CODES = new Set(['LAIVOX_KEY_REQUIRED', 'LAIVOX_KEY_INVALID', 'LAIVOX_ACCOUNT_CHANGED', 'LAIVOX_KEY_SUSPENDED', 'ACCOUNT_DISABLED'])

function LaivoxSupportCard({ qqContact }) {
  const [qqCopyFailed, setQqCopyFailed] = useState(false)
  if (!qqContact) return null
  return <section className="lv-card lv-laivox-qq-card">
    <CardHead id="lv-laivox-qq" icon="MessageSquare" title={t('QQ 交流与售后群')}/>
    <small>{t('加群后可以咨询使用和付款问题。')}</small>
    <div className="lv-laivox-qq-qr"><img src={qqContact.qrDataUrl} alt={t('QQ 群二维码')}/></div>
    {qqContact.number && <div className="lv-inline">
      <button type="button" className="lv-subtle" onClick={() => {
        const number = qqContact.number
        if (!navigator.clipboard?.writeText) { setQqCopyFailed(true); return }
        navigator.clipboard.writeText(number).then(() => setQqCopyFailed(false), () => setQqCopyFailed(true))
      }}>{t('复制群号')}</button>
      {qqCopyFailed && <small>{t('复制失败，群号：')}{qqContact.number}</small>}
    </div>}
    <a href={qqContact.url} target="_blank" rel="noopener noreferrer">{t('打开 QQ 加群链接 ↗')}</a>
  </section>
}

function LaivoxCard({ keyInfo, packHref, packRequest, packIdentity, reloadKey, onStatusLoaded, onStatusStateChange, autoFocusKey = false, decide }) {
  const [secret, setSecret] = useState('')
  const [showSecret, setShowSecret] = useState(false)
  const [editingKey, setEditingKey] = useState(false)
  const [manualKeyOpen, setManualKeyOpen] = useState(false)
  const [pair, setPair] = useState(null)
  const [pairing, setPairing] = useState(false)
  const [switchingLedger, setSwitchingLedger] = useState(false)
  const pairTimerRef = useRef(null)
  const [saving, setSaving] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [message, setMessage] = useState('')
  const [failed, setFailed] = useState(false)
  const [reading, setReading] = useState(null)
  const [loading, setLoading] = useState(false)
  const [opening, setOpening] = useState(false)
  const [reloadEpoch, setReloadEpoch] = useState(0)
  const keyInputId = useId()
  const inputRef = useRef(null)
  const autoFocusedRef = useRef(false)
  const statusRequest = useRef(null)
  const loadRef = useRef(null)
  const onStatusStateChangeRef = useRef(onStatusStateChange)
  onStatusStateChangeRef.current = onStatusStateChange
  useEffect(() => {
    const onRefresh = () => { void loadRef.current?.(true) }
    window.addEventListener('lv-laivox-refresh', onRefresh)
    return () => window.removeEventListener('lv-laivox-refresh', onRefresh)
  }, [])
  const configured = keyInfo?.configured === true
  const cardKey = configured
    ? `1:${keyInfo?.keyFingerprint ?? ''}:${keyInfo?.masked ?? ''}:${keyInfo?.source ?? ''}:${reloadEpoch}`
    : `0:${reloadEpoch}`
  const current = reading?.key === cardKey ? reading : null
  const status = current?.status
  const usage = current?.usage
  async function load(fresh = false) {
    statusRequest.current?.abort()
    const request = new AbortController()
    statusRequest.current = request
    setReading(previous => previous?.key === cardKey ? { ...previous, error: '' } : { key: cardKey })
    if (!configured) { setLoading(false); return }
    setLoading(true)
    try {
      const value = await get('laivox/status', fresh ? { fresh: 1 } : {}, request.signal)
      if (request.signal.aborted) return
      if (!value?.account) throw new Error('SERVICE_UNAVAILABLE')
      onStatusLoaded?.(value)
      const sameLedger = previous => previous?.key === cardKey && previous.status?.account === value.account && previous.status.ledger === value.ledger
      setReading(previous => value.features?.usage && value.synthesisAllowed !== false && sameLedger(previous)
        ? { ...previous, status: value, ...(value.features?.pack === true ? {} : { packCatalog: null }) }
        : { key: cardKey, status: value })
      if (value.features?.pack === true) {
        void get('laivox/pack-catalog', {}, request.signal)
          .then(res => {
            if (request.signal.aborted || res?.status !== 'ok' || !res.catalog?.available) return
            setReading(previous => previous?.key === cardKey ? { ...previous, packCatalog: res.catalog } : previous)
          })
          .catch(() => {})
      }
      if (value.features?.usage && (value.synthesisAllowed !== false || value.aiAllowed === true || value.aiPackAvailable === true)) {
        const read = await get('laivox/usage', { account: value.account }, request.signal)
        if (request.signal.aborted) return
        if (read?.status === 'ok' && read.usage && (!value.ledger || !read.usage.ledger || value.ledger === read.usage.ledger)) {
          setReading(previous => ({ ...(previous?.key === cardKey ? previous : {}), key: cardKey, status: value, usage: read.usage, at: Date.now() }))
        } else {
          setReading(previous => ({ ...(previous?.key === cardKey ? previous : {}), key: cardKey, status: value, error: deferText(() => t('用量暂时无法读取，请稍后重试。')) }))
        }
      }
    } catch (error) {
      if (!request.signal.aborted) {
        const errorCode = error?.message ?? ''
        const invalid = INVALID_KEY_CODES.has(errorCode)
        setReading(previous => ({
          ...(invalid ? {} : previous), key: cardKey, errorCode, error: deferText(() => explain(error)),
        }))
      }
    } finally {
      if (!request.signal.aborted) setLoading(false)
    }
  }
  loadRef.current = load
  useEffect(() => {
    void load()
    return () => statusRequest.current?.abort()
  }, [cardKey])
  async function saveKey(event) {
    event.preventDefault()
    if (!secret.trim()) return
    setSaving(true); setMessage(''); setFailed(false)
    try {
      const next = await post('key/save', { apiKey: secret })
      statusRequest.current?.abort()
      setReading(null)
      setSecret('')
      setShowSecret(false)
      setEditingKey(false)
      await reloadKey(next)
      setReloadEpoch(n => n + 1)
      setMessage(deferText(() => t('Key 已保存')))
    } catch (error) { setFailed(true); setMessage(deferText(() => explain(error))) }
    finally { setSaving(false) }
  }
  async function clearKey() {
    if (clearing) return
    if (typeof decide === 'function') {
      const choice = await decide({
        title: deferText(() => t('清除已保存的 LaiVox Key？')),
        text: deferText(() => t('清除后需要重新保存 Key 才能继续使用 LaiVox 合成。')),
        choices: [['clear', deferText(() => t('清除 Key'))], [null, deferText(() => t('取消'))]],
        destructive: true,
      })
      if (choice !== 'clear') return
    }
    setClearing(true); setMessage(''); setFailed(false)
    try {
      const next = await post('key/clear', {})
      statusRequest.current?.abort()
      setReading(null)
      setSecret('')
      setShowSecret(false)
      setEditingKey(false)
      onStatusStateChangeRef.current?.({ status: null, keyInvalid: false, updatingKey: false })
      await reloadKey(next)
      setReloadEpoch(n => n + 1)
      if (next?.configured === true) {
        if (EXTERNAL_KEY_SOURCES.has(next.source)) {
          setMessage(deferText(() => t('已清除插件内保存的 Key，但当前环境仍配置了 LAIVOX_NOVEL_AUDIO_API_KEY。')))
        } else {
          setFailed(true)
          setMessage(deferText(() => t('Key 未能清除，请稍后重试，或重新保存新 Key 覆盖。')))
        }
      } else {
        setMessage(deferText(() => t('Key 已清除')))
      }
    } catch (error) { setFailed(true); setMessage(deferText(() => explain(error))) }
    finally { setClearing(false) }
  }
  async function openDay() {
    setOpening(true); setMessage(''); setFailed(false)
    try {
      const result = await openUsageDay(decide)
      if (result.usage) setReading(previous => previous?.key === cardKey ? { ...previous, usage: result.usage, at: Date.now() } : previous)
      if (result.opened) setMessage(deferText(() => t('已开启下一个使用日')))
      else if (result.message) { setFailed(true); setMessage(result.message) }
    } catch (error) { setFailed(true); setMessage(deferText(() => explain(error))) }
    finally { setOpening(false) }
  }
  function openKeyEditor() {
    setSecret('')
    setShowSecret(false)
    setMessage('')
    setFailed(false)
    setEditingKey(true)
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }))
  }
  function cancelKeyEditor() {
    setSecret('')
    setShowSecret(false)
    setMessage('')
    setFailed(false)
    setEditingKey(false)
  }
  const denied = status && status.synthesisAllowed === false
  // Sale paused when the gateway switched the pack feature off: no purchase link.
  const packOnSale = status?.features?.pack !== false
  const aiPackOnSale = status?.features?.aiPack !== false
  const packReady = Boolean(status) && (status.features?.pack === true || status.features?.aiPack === true)
  const cardPackHref = usePackLink(keyInfo?.packPage, Boolean(configured && packReady && keyInfo?.packPage), packRequest, packIdentity)
  const packTarget = cardPackHref || packHref || keyInfo?.packPage
  const aiPackTarget = cardPackHref && cardPackHref.includes('#h=')
    ? withPackTab(cardPackHref, 'ai')
    : (keyInfo?.aiPackPage || '')
  const preparePack = () => {
    if (configured && packReady && packIdentity && typeof packRequest === 'function') void ensurePackLink(packRequest, packIdentity)
  }
  const packLabel = !status?.pack?.active ? '购买朗读时长包 ↗' : status.pack.renewAllowed ? '续费朗读时长包 ↗' : '查看时长包 ↗'
  const packLink = packTarget && packOnSale
    ? <a href={packTarget} target="_blank" rel="noopener noreferrer" onPointerEnter={preparePack} onFocus={preparePack} onClick={() => notePackOpened()}>{t(packLabel)}</a>
    : null
  const canOpen = Boolean(!current?.error && usage?.usedUp && usage?.canAuthorize)
  const accountId = status?.account ?? keyInfo?.account
  const masked = status?.account && keyInfo?.account && status.account !== keyInfo.account ? null : keyInfo?.masked
  const expiry = status?.expiresAt ? t('Key 到期 {v1}', { v1: shortDate(status.expiresAt) }) : ''
  const poolExpiry = !denied && usage?.model === 'pool' && usage.state === 'active' && !usage.unlimited ? shortDate(usage.pool?.endsAt) : ''
  const sampled = current?.at ? new Date(current.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''
  const updatingKey = saving || clearing
  const measured = !denied && usage && !usage.unlimited && ['active', 'provisional'].includes(usage.state) && Number.isFinite(usage.remainingPct)
  const breakdown = !denied && usage ? usageBreakdown(usage) : ''
  const paceMeter = !denied && usage
    ? (usage.model === 'pool' && usage.state !== 'inactive' && !usage.unlimited
        ? paceMeterView(usage.pool?.pace, { usedUp: usage.usedUp === true, held: usage.state === 'hold' })
        : null)
    : (!denied && status?.ledger === 'pack' && status.pack?.active && (status.pack.minutesLeft ?? 0) > 0
        ? paceMeterView(status.pack?.pace, { usedUp: false, held: status.pack?.held === true })
        : null)
  const keyInvalid = Boolean(current?.errorCode && INVALID_KEY_CODES.has(current.errorCode))
  const account = accountId ? (keyInvalid ? t("当前账号 {v1}", { v1: accountId }) : t("已连接账号 {v1}", { v1: accountId })) : (keyInvalid ? '' : t('已连接 LaiVox 账号'))
  const statusUnavailable = Boolean(current?.error && !keyInvalid && !status)
  const keyFormVisible = !configured || keyInvalid || editingKey
  const headingTitle = !configured
    ? <>{t('LaiVox')} <span className="lv-badge-rec">{t('推荐 · 增值付费')}</span></>
    : keyInvalid
      ? t('LaiVox Key 已失效')
      : t('LaiVox')
  const statusBadge = !configured ? t('未连接') : keyInvalid ? t('Key 已失效') : statusUnavailable ? t('已保存') : t('已连接')
  const statusTone = !configured ? '' : keyInvalid ? 'warn' : 'ok'

  useEffect(() => {
    onStatusStateChangeRef.current?.({
      status: configured ? (status ?? null) : null,
      keyInvalid: configured ? keyInvalid : false,
      updatingKey,
    })
  }, [configured, status, keyInvalid, updatingKey])

  useEffect(() => {
    if (!autoFocusKey) {
      autoFocusedRef.current = false
      return
    }
    if (!keyFormVisible || autoFocusedRef.current) return
    const active = document.activeElement
    const otherFieldFocused = active && active !== inputRef.current && (
      active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT'
    )
    if (otherFieldFocused) return
    autoFocusedRef.current = true
    inputRef.current?.focus({ preventScroll: true })
  }, [autoFocusKey, keyFormVisible])

  const keyInputBlock = <div className="lv-laivox-key-field">
    {configured && accountId && <small className="lv-laivox-account-id" data-account={accountId}>{account}</small>}
    <label htmlFor={keyInputId}>LaiVox API Key</label>
    <div className="lv-key-input-row">
      <input
        id={keyInputId}
        ref={inputRef}
        data-settings-focus="laivox-key"
        type={showSecret ? 'text' : 'password'}
        autoComplete="off"
        value={secret}
        disabled={updatingKey || opening}
        placeholder={configured ? t('粘贴新的 LaiVox API Key 替换') : 'lvtts_…'}
        onChange={event => setSecret(event.target.value)}
      />
      <button
        type="button"
        className="lv-subtle"
        aria-label={showSecret ? t('隐藏 API Key') : t('显示 API Key')}
        onClick={() => setShowSecret(v => !v)}
      >
        <Icon name={showSecret ? 'EyeOff' : 'Eye'} size={15}/>
      </button>
    </div>
  </div>

  useEffect(() => {
    return () => {
      if (pairTimerRef.current) { clearTimeout(pairTimerRef.current); pairTimerRef.current = null }
    }
  }, [])

  function stopPairPoll() {
    if (pairTimerRef.current) { clearTimeout(pairTimerRef.current); pairTimerRef.current = null }
    setPairing(false)
  }

  async function startPair() {
    if (pairing || saving || clearing) return
    stopPairPoll()
    setPairing(true); setMessage(''); setFailed(false)
    try {
      const started = await post('key/pair/start', {})
      setPair(started)
      const pollOnce = async () => {
        try {
          const res = await post('key/pair/poll', { pairId: started.pairId })
          if (res?.status === 'approved' && res.connected) {
            stopPairPoll()
            setPair(null)
            await reloadKey(res.key)
            setReloadEpoch(n => n + 1)
            setMessage(deferText(() => t('已连接 LaiVox 账号')))
            try { window.dispatchEvent(new Event('lv-laivox-refresh')) } catch {}
            return
          }
          const delay = Math.min(10_000, Math.max(1500, Number(res?.intervalMs) || 2500))
          pairTimerRef.current = setTimeout(() => { void pollOnce() }, delay)
        } catch (err) {
          stopPairPoll()
          setPair(null)
          setFailed(true)
          setMessage(deferText(() => err?.message === 'PAIR_EXPIRED' ? t('配对已过期，请重新点击一键连接') : explain(err)))
        }
      }
      const firstDelay = Math.min(10_000, Math.max(1500, Number(started?.intervalMs) || 2500))
      pairTimerRef.current = setTimeout(() => { void pollOnce() }, firstDelay)
    } catch (error) {
      stopPairPoll()
      setFailed(true)
      setMessage(deferText(() => explain(error)))
    }
  }

  async function switchLedger(target) {
    if (switchingLedger || opening || loading || updatingKey) return
    setSwitchingLedger(true); setMessage(''); setFailed(false)
    try {
      const res = await post('laivox/ledger', { ledger: target })
      if (res?.status) {
        onStatusLoaded?.(res.status)
        setReading(previous => ({ ...(previous?.key === cardKey ? previous : {}), key: cardKey, status: res.status }))
      }
      await load(true)
      try { window.dispatchEvent(new Event('lv-laivox-refresh')) } catch {}
      setMessage(deferText(() => target === 'pack' ? t('已切换为使用朗读时长包（无需更换 Key）') : t('已切回会员朗读额度（无需更换 Key）')))
    } catch (error) {
      setFailed(true)
      setMessage(deferText(() => explain(error)))
    } finally {
      setSwitchingLedger(false)
    }
  }

  return <form className="lv-card lv-laivox-settings" onSubmit={saveKey}>
    <CardHead id="lv-laivox" icon="Sparkles" accent={configured && !keyInvalid} title={headingTitle} badge={statusBadge} badgeTone={statusTone}/>
    {configured && (status?.emailMasked || masked || expiry) && <div className="lv-laivox-account" role="status" data-account={accountId || undefined} title={accountId || undefined}>
      {status?.emailMasked && <small>{t('账号 {v1}', { v1: status.emailMasked })}</small>}
      {masked && <small>{masked}</small>}
      {expiry && <small>{expiry}</small>}
    </div>}
    {!configured && <small>{t("LaiVox 为增值付费引擎：在官网注册后即可先签发 API Key 粘贴到此处，再按需购买朗读时长包、AI 精编包或会员（新注册账号含试用朗读额度）。")}</small>}
    {configured && <section className="lv-laivox-quota" aria-label={t('朗读额度')}>
      {status?.outdated && <small role="alert">{t("请更新插件后继续使用 LaiVox。")}</small>}
      {status && !denied && <small className="lv-metric-caption"><Icon name="AudioLines" size={15}/>
        <span>{ledgerLine(status)}</span>
      </small>}
      {denied ? (isSoftPackNotice(status)
        ? <strong className="lv-quota-soft-note">{deniedLine(status)}</strong>
        : <strong role="alert">{deniedLine(status)}</strong>)
        : usage ? <strong>{usageLine(usage, { includePoolExpiry: false })}</strong>
        : (loading || current?.error) && <strong>{loading ? t('正在刷新…') : t('朗读剩余未知')}</strong>}
      {measured && <LevelBar label={t('朗读额度')} value={usage.remainingPct}
        tone={current?.error ? 'muted' : usage.remainingPct <= 15 ? 'warn' : 'accent'}/>}
      {!usage && loading && <LevelBar label={t('正在刷新…')} progress busy/>}
      {current?.error && <small role="alert">{displayText(current.error)}</small>}
      {breakdown && <small className="lv-quota-breakdown">{breakdown}</small>}
      {paceMeter && <div className="lv-pace-meter" data-tone={paceMeter.tone}>
        <div className="lv-pace-meter-head">
          <span className="lv-pace-meter-title">{paceMeter.title}</span>
          <span className="lv-pace-meter-pct">{paceMeter.usedText}</span>
        </div>
        <LevelBar label={paceMeter.title} value={paceMeter.visualPct} max={100} valueText={paceMeter.usedText} tone={paceMeter.tone}/>
        <small className="lv-pace-meter-meta">{paceMeter.meta}</small>
      </div>}
      {!denied && (poolExpiry || sampled) && <div className="lv-quota-meta">
        {poolExpiry && <small className="lv-metric-caption"><Icon name="Clock3" size={13}/><span>{t('{v1} 到期', { v1: poolExpiry })}</span></small>}
        {sampled && <small>{current?.error
          ? t('显示 {v1} 的上次读数', { v1: sampled })
          : t('更新于 {v1}', { v1: sampled })}</small>}
      </div>}
      <div className="lv-inline">
        {canOpen && <button type="button" className="lv-primary" disabled={opening || loading || updatingKey} onClick={() => void openDay()}>{opening ? t('正在开启…') : t('开启下一个使用日')}</button>}
        {!canOpen && usage?.usedUp && usage?.model !== 'pool' && usage?.ledger !== 'pack' && usageBlock(usage) && <small role="status">{usageBlock(usage)}</small>}
        <button type="button" className="lv-metric-action" disabled={loading || opening || updatingKey} onClick={() => void load(true)}>
          {loading && <ActivityMark state="running"/>}{loading ? t('正在刷新…') : current?.error ? t('重试') : t('刷新')}
        </button>
        {keyInfo?.keyPage && <a href={keyInfo.keyPage} target="_blank" rel="noopener noreferrer">{t("管理额度 ↗")}</a>}
        {status?.features?.ledgerSwitch && status.ledger === 'membership' && status.packAvailable && (
          <button type="button" className="lv-subtle" disabled={switchingLedger || loading || opening || updatingKey} onClick={() => void switchLedger('pack')}>
            {switchingLedger ? t('正在切换…') : t('切用朗读时长包')}
          </button>
        )}
        {status?.features?.ledgerSwitch && status.ledger === 'pack' && status.membershipAvailable && (
          <button type="button" className="lv-subtle" disabled={switchingLedger || loading || opening || updatingKey} onClick={() => void switchLedger('membership')}>
            {switchingLedger ? t('正在切换…') : t('切回会员额度')}
          </button>
        )}
        {packLink}
      </div>
      {current?.packCatalog?.available && <small className="lv-quota-pack-price">{packPriceLine(current.packCatalog)}</small>}
    </section>}
    {configured && (() => {
      const aiView = aiQuotaSummary({ status, usage, keyInfo, aiPackHrefOverride: aiPackTarget })
      if (!status?.features?.aiEditorial && !aiView.headline && !aiView.held) return null
      return <section className="lv-laivox-quota lv-laivox-ai-quota" aria-label={t('云端 AI 精编额度')}>
        <small className="lv-metric-caption"><Icon name="Sparkles" size={15}/><span>{aiView.caption}</span></small>
        {aiView.headline && (aiView.held ? <strong role="alert">{aiView.headline}</strong> : <strong>{aiView.headline}</strong>)}
        {aiView.measured && <LevelBar label={t('云端 AI 精编额度')} value={aiView.remainingPct}
          tone={current?.error ? 'muted' : aiView.remainingPct <= 15 ? 'warn' : 'accent'}/>}
        {aiView.breakdown && <small className="lv-quota-breakdown">{aiView.breakdown}</small>}
        {aiView.held && <small role="alert">{aiView.text}</small>}
        {aiView.packMeter && <div className="lv-pace-meter" data-tone={aiView.packMeter.tone}>
          <div className="lv-pace-meter-head">
            <span className="lv-pace-meter-title">{aiView.packMeter.title}</span>
            <span className="lv-pace-meter-pct">{aiView.packMeter.usedText}</span>
          </div>
          {Number.isFinite(aiView.packMeter.visualPct) && <LevelBar label={aiView.packMeter.title} value={aiView.packMeter.visualPct} max={100} valueText={aiView.packMeter.usedText} tone={aiView.packMeter.tone}/>}
          {aiView.packMeter.meta && <small className="lv-pace-meter-meta">{aiView.packMeter.meta}</small>}
        </div>}
        {(aiView.showPackLink || aiView.showMembershipLink || aiView.showUpgradePro) && <div className="lv-inline">
          {aiView.showPackLink && <a href={aiView.aiPackHref} target="_blank" rel="noopener noreferrer" onPointerEnter={preparePack} onFocus={preparePack} onClick={() => notePackOpened()}>{aiView.packLabel} ↗</a>}
          {aiView.showUpgradePro && <a href={aiView.membershipHref} target="_blank" rel="noopener noreferrer">{aiView.upgradeLabel} ↗</a>}
          {aiView.showMembershipLink && <a href={aiView.membershipHref} target="_blank" rel="noopener noreferrer">{aiView.membershipLabel} ↗</a>}
        </div>}
      </section>
    })()}
    {configured ? (
      keyFormVisible ? <div className="lv-laivox-key-editor">
        {keyInputBlock}
        <div className="lv-inline">
          <button type="submit" className={keyInvalid ? 'lv-primary' : ''} disabled={!secret.trim() || updatingKey || opening}>{saving ? t('正在验证…') : t('保存 Key')}</button>
          {!keyInvalid && <button type="button" className="lv-subtle" disabled={updatingKey || opening} onClick={cancelKeyEditor}>{t('取消')}</button>}
          <button type="button" className="lv-subtle" disabled={updatingKey || opening} onClick={clearKey}>{clearing ? t('正在清除…') : t('清除 Key')}</button>
          {keyInfo?.keyPage && <a href={keyInfo.keyPage} target="_blank" rel="noopener noreferrer">{t('获取 Key ↗')}</a>}
        </div>
      </div> : <div className="lv-laivox-key-bar" data-account={accountId || undefined}>
        <span className="lv-laivox-key-mask">{masked || t('已保存 API Key')}</span>
        <div className="lv-inline">
          <button type="button" className="lv-subtle" data-settings-focus="laivox-change-key" disabled={updatingKey || opening} onClick={openKeyEditor}>{t('更换 Key')}</button>
          <button type="button" className="lv-subtle" disabled={updatingKey || opening} onClick={clearKey}>{clearing ? t('正在清除…') : t('清除 Key')}</button>
          {keyInfo?.keyPage && <a href={keyInfo.keyPage} target="_blank" rel="noopener noreferrer">{t('获取 / 管理 Key ↗')}</a>}
        </div>
      </div>
    ) : <>
      <div className="lv-inline">
        <button type="button" className="lv-primary" disabled={pairing || saving || clearing} onClick={() => void startPair()}>
          {pairing ? t('正在等待浏览器授权…') : t('一键连接 LaiVox（浏览器授权）')}
        </button>
        {pairing && <button type="button" className="lv-subtle" onClick={() => { stopPairPoll(); setPair(null) }}>{t('取消')}</button>}
      </div>
      {pair && <div className="lv-laivox-pair" role="status">
        <small>{t('核对码：{code}', { code: pair.userCode })}</small>
        <div className="lv-inline">
          <a className="lv-primary" href={pair.authorizeUrl} target="_blank" rel="noopener noreferrer">{t('打开浏览器授权连接 ↗')}</a>
        </div>
      </div>}
      <details open={manualKeyOpen || autoFocusKey} onToggle={e => setManualKeyOpen(e.currentTarget.open)}>
        <summary>{t('已有连接密钥？手动粘贴')}</summary>
        {keyInputBlock}
        <div className="lv-inline">
          <button type="submit" className="lv-primary" disabled={!secret.trim() || saving || clearing}>{saving ? t('正在验证…') : t('验证并保存')}</button>
        </div>
      </details>
      <div className="lv-inline">
        {keyInfo?.startPage && <a href={keyInfo.startPage} target="_blank" rel="noopener noreferrer">{t('注册并获取 Key（新用户）↗')}</a>}
        {keyInfo?.keyPage && <a href={keyInfo.keyPage} target="_blank" rel="noopener noreferrer">{t('已有账号，获取 Key ↗')}</a>}
        {packLink}
        {keyInfo?.aiPackPage && aiPackOnSale && <a href={keyInfo.aiPackPage} target="_blank" rel="noopener noreferrer">{t('选购 AI 精编包 ↗')}</a>}
      </div>
    </>}
    {message && <small role={failed ? 'alert' : 'status'}>{displayText(message)}</small>}
  </form>
}

// Directly renders the LaiVox card without a second collapsed wrapper so API
// Key setup is one click away. Zero network requests are sent while unconfigured.
function LaivoxCardGate({ focus, keyInfo, packHref, packRequest, packIdentity, reloadKey, onStatusLoaded, onStatusStateChange, decide }) {
  return <LaivoxCard keyInfo={keyInfo} packHref={packHref} packRequest={packRequest} packIdentity={packIdentity} reloadKey={reloadKey} onStatusLoaded={onStatusLoaded} onStatusStateChange={onStatusStateChange} autoFocusKey={focus === 'laivox'} decide={decide}/>
}

function AboutUpdate({ keyInfo }) {
  const [info, setInfo] = useState(null)
  const [checking, setChecking] = useState(false)
  const [updating, setUpdating] = useState(false)
  const [copied, setCopied] = useState(false)
  const [statusMessage, setStatusMessage] = useState('')
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    get('plugin/update-info').then(value => { if (alive.current) setInfo(value) }).catch(() => {})
    return () => { alive.current = false }
  }, [])
  async function checkNow() {
    if (checking) return
    setChecking(true); setStatusMessage('')
    try {
      const value = await get('plugin/update-info', { check: 1, force: 1 })
      if (!alive.current) return
      setInfo(value)
      if (value?.error) setStatusMessage(t('无法检查更新，可在终端执行下方命令。'))
      else if (value?.available) setStatusMessage(t('发现新版本 v{version}（当前 v{current}）', { version: value.latest, current: value.running || '-' }))
      else if (value?.latest) setStatusMessage(t('已是最新版本 v{version}', { version: value.running || value.latest }))
    } catch {
      if (alive.current) setStatusMessage(t('无法检查更新，可在终端执行下方命令。'))
    } finally {
      if (alive.current) setChecking(false)
    }
  }
  async function copyCommand() {
    const command = info?.command || 'dsh plugin add dsh-laivox-tts'
    try {
      await navigator.clipboard.writeText(command)
      if (alive.current) { setCopied(true); setTimeout(() => { if (alive.current) setCopied(false) }, 2000) }
    } catch {
      if (alive.current) setStatusMessage(t('无法访问剪贴板，请手动复制下方命令。'))
    }
  }
  async function runAutoUpdate() {
    if (updating) return
    setUpdating(true); setStatusMessage('')
    try {
      const result = await post('plugin/update', {})
      if (!alive.current) return
      if (result?.ok && result.updated) setStatusMessage(t('已安装 v{version}，完全退出并重启 DSH 后生效。', { version: result.latest }))
      else if (result?.ok) setStatusMessage(t('已是最新版本 v{version}', { version: result.running || result.latest }))
      else setStatusMessage(t('请在完全退出 DSH 后，于终端执行下方更新命令。'))
    } catch {
      if (alive.current) setStatusMessage(t('请在完全退出 DSH 后，于终端执行下方更新命令。'))
    } finally {
      if (alive.current) setUpdating(false)
    }
  }
  return <section className="lv-card">
    <CardHead id="lv-about" icon="Flag" title={t("关于与更新")} badge={info?.running ? 'v' + info.running : ''}/>
    <div className="lv-inline">
      <span>{t("当前版本")}{info?.running ? ' v' + info.running : ''}</span>
      <button type="button" disabled={checking || updating} onClick={() => void checkNow()}>{checking ? t('正在检查更新…') : t('检查更新')}</button>
      {info?.available && info?.canAutoUpdate && <button type="button" className="lv-primary" disabled={updating} onClick={() => void runAutoUpdate()}>{updating ? t('正在更新…') : t('立即更新')}</button>}
    </div>
    {statusMessage && <small role="status">{statusMessage}</small>}
    <div className="lv-inline">
      <code>{info?.command || 'dsh plugin add dsh-laivox-tts'}</code>
      <button type="button" onClick={() => void copyCommand()}>{copied ? t('已复制') : t('复制更新命令')}</button>
    </div>
    <small>{t("仅在你主动点击「检查更新」时联网查询，平时不会后台请求。")}</small>
    {(keyInfo?.termsPage || keyInfo?.privacyPage) && <div className="lv-inline">
      {keyInfo?.termsPage && <a href={keyInfo.termsPage + '#disclaimer'} target="_blank" rel="noopener noreferrer">{t("用户服务协议与免责声明 ↗")}</a>}
      {keyInfo?.privacyPage && <a href={keyInfo.privacyPage} target="_blank" rel="noopener noreferrer">{t("隐私政策 ↗")}</a>}
    </div>}
  </section>
}

function AnnouncementsCard({ items = [], now, enabled }) {
  if (!enabled && items.length === 0) return null
  const locale = getLanguage()
  return <section className="lv-card">
    <CardHead id="lv-announcements" icon="Bell" accent={items.length > 0} title={t('公告与通知')} badge={items.length > 0 ? String(items.length) : ''} badgeTone={items.length > 0 ? 'warn' : ''}/>
    {items.length === 0 ? (
      <small>{t('当前暂无公告。')}</small>
    ) : (
      <ul className="lv-announce-list">
        {items.map(entry => {
          const copy = describeAnnouncement(entry, locale, now)
          return (
            <li key={entry.item.id} className={`lv-announce-item is-${entry.level}`}>
              {copy.headline && <span className="lv-announce-headline">{copy.headline}</span>}
              <span className="lv-announce-body">{copy.body}</span>
              {entry.item.link && copy.linkLabel && (
                <a className="lv-announce-link" href={entry.item.link.url} target="_blank" rel="noopener noreferrer">{copy.linkLabel}</a>
              )}
            </li>
          )
        })}
      </ul>
    )}
  </section>
}

function AudioDspCard({ values, save, expanded, onToggle }) {
  const dsp = {
    trimSilence: false,
    lineGapMs: 0,
    speakerGapMs: 0,
    paragraphGapMs: 0,
    loudnessTarget: DEFAULT_LOUDNESS_TARGET,
    ...(values?.audioDsp ?? {}),
  }
  const [lastTarget, setLastTarget] = useState(dsp.loudnessTarget !== 'off' ? dsp.loudnessTarget : DEFAULT_LOUDNESS_TARGET)
  useEffect(() => {
    if (dsp.loudnessTarget === 'podcast' || dsp.loudnessTarget === 'audiobook') setLastTarget(dsp.loudnessTarget)
  }, [dsp.loudnessTarget])
  const summary = summarizeAudioDsp(dsp)
  const badgeParts = []
  if (summary.trimSilence) badgeParts.push(t('裁剪'))
  if (summary.hasGaps) badgeParts.push(t('停顿 {gaps}', { gaps: summary.gapsText }))
  if (summary.loudnessTarget === 'podcast') badgeParts.push(t('响度统一 (-16 LUFS)'))
  else if (summary.loudnessTarget === 'audiobook') badgeParts.push(t('响度统一 (-19 LUFS)'))
  const statusBadge = summary.active ? badgeParts.join(' · ') : t('已关闭')
  const loudnessOn = dsp.loudnessTarget !== 'off'
  const update = patch => void save({ audioDsp: { ...dsp, ...patch } })

  return <section className="lv-card">
    <CardHead
      id="lv-audio-dsp"
      icon="SlidersHorizontal"
      accent={summary.active}
      title={t('停顿节奏与音量统一')}
      badge={statusBadge}
      badgeTone={summary.active ? 'ok' : ''}
      actions={<button type="button" className="lv-subtle lv-settings-fold-btn" aria-expanded={expanded} onClick={onToggle}>
        {expanded ? t('收起') : t('展开调整')}
        <Icon name={expanded ? 'ChevronUp' : 'ChevronDown'} size={14}/>
      </button>}
    />
    {expanded && <>
      <div className="lv-inline">
        <button type="button" className="lv-subtle" onClick={() => update({ speakerGapMs: 180, paragraphGapMs: 350 })}>
          {t('套用有声书推荐节奏')}
        </button>
      </div>
      <label className="lv-check">
        <input type="checkbox" checked={Boolean(dsp.trimSilence)} onChange={e => update({ trimSilence: e.target.checked })}/>
        {" " + t('合成时裁剪首尾过长静音（仅影响后续新合成段落）')}
      </label>
      <div className="lv-dsp-grid">
        <label>
          <span>{t('句间停顿（毫秒）')}</span>
          <input type="number" min={0} max={2000} step={50} value={dsp.lineGapMs} onChange={e => update({ lineGapMs: Math.max(0, Math.min(2000, Number(e.target.value) || 0)) })}/>
        </label>
        <label>
          <span>{t('换角色停顿（毫秒）')}</span>
          <input type="number" min={0} max={2000} step={50} value={dsp.speakerGapMs} onChange={e => update({ speakerGapMs: Math.max(0, Math.min(2000, Number(e.target.value) || 0)) })}/>
        </label>
        <label>
          <span>{t('换段停顿（毫秒）')}</span>
          <input type="number" min={0} max={2000} step={50} value={dsp.paragraphGapMs} onChange={e => update({ paragraphGapMs: Math.max(0, Math.min(2000, Number(e.target.value) || 0)) })}/>
        </label>
      </div>
      <label className="lv-check">
        <input type="checkbox" checked={loudnessOn} onChange={e => update({ loudnessTarget: e.target.checked ? lastTarget : 'off' })}/>
        {" " + t('自动统一响度（多音色与多平台播放/导出实时平衡音量）')}
      </label>
      {loudnessOn ? (
        <label>
          <span>{t('响度统一目标')}</span>
          <select value={dsp.loudnessTarget} onChange={e => update({ loudnessTarget: e.target.value })}>
            <option value="podcast">{t('播客推荐音量 (-16 LUFS · 默认)')}</option>
            <option value="audiobook">{t('有声书标准音量 (-19 LUFS)')}</option>
          </select>
        </label>
      ) : (
        <small className="lv-muted">{t('已关闭响度统一，播放与导出将保持各音色原始音量。')}</small>
      )}
    </>}
  </section>
}

export function SettingsSheet({ w, space, focus, player, announcements, laivoxActive: laivoxProp, openVoices, openScene }) {
  const root = useRef(null)
  const initialTab = resolveSettingsTab(focus)
  const [activeTab, setActiveTab] = useState(initialTab)
  const [productionMounted, setProductionMounted] = useState(initialTab === 'production')
  const [systemMounted, setSystemMounted] = useState(initialTab === 'system')
  const [dspExpanded, setDspExpanded] = useState(focus === 'audio-dsp')
  const [editorSession, setEditorSession] = useState(null)
  const [laivoxStatus, setLaivoxStatus] = useState(null)
  const [laivoxKeyInvalid, setLaivoxKeyInvalid] = useState(false)
  const [laivoxUpdatingKey, setLaivoxUpdatingKey] = useState(false)
  const editorDirtyRef = useRef(false)
  const requestCloseEditorRef = useRef(null)
  const wasEditorOpenRef = useRef(false)
  const values = w.settings.values
  const list = Array.isArray(values?.customEngines) ? values.customEngines : []
  const laivoxActive = laivoxProp ?? (w.options.engine === 'laivox' || Boolean(w.keyInfo?.configured))
  const hasAnnouncements = Boolean(laivoxActive && (announcements?.visible?.length ?? 0) > 0)
  const configured = w.keyInfo?.configured === true
  const narratorAccountId = laivoxStatus?.account ?? w.keyInfo?.account
  const showQQ = configured && laivoxStatus && !laivoxKeyInvalid && laivoxStatus.qqContact && (getLanguage() === 'zh-CN' || getLanguage() === 'zh-Hant')

  useEffect(() => {
    setLaivoxStatus(null)
    setLaivoxKeyInvalid(false)
  }, [w.keyInfo?.configured, w.keyInfo?.keyFingerprint, w.keyInfo?.masked])

  useEffect(() => {
    if (!focus) return
    const targetTab = resolveSettingsTab(focus)
    setActiveTab(targetTab)
    if (targetTab === 'production') setProductionMounted(true)
    if (targetTab === 'system') setSystemMounted(true)
    if (focus === 'audio-dsp') setDspExpanded(true)
    editorDirtyRef.current = false
    setEditorSession(null)
  }, [focus])

  useEffect(() => {
    if (activeTab === 'production') setProductionMounted(true)
    if (activeTab === 'system') setSystemMounted(true)
  }, [activeTab])

  useEffect(() => {
    if (!focus || editorSession) return
    const heading = root.current?.querySelector('#lv-' + focus)
    if (!heading) return
    heading.scrollIntoView({ block: 'start' })
    const section = heading.closest('section,form') ?? heading.parentElement
    if (focus === 'laivox') {
      const keyTarget = section?.querySelector('[data-settings-focus="laivox-key"]')
        ?? section?.querySelector('[data-settings-focus="laivox-change-key"]')
      keyTarget?.focus({ preventScroll: true })
      return
    }
    section?.querySelector('input,select,button')?.focus({ preventScroll: true })
  }, [focus, activeTab, productionMounted, systemMounted, dspExpanded, editorSession])

  useEffect(() => () => {
    previewChannel()?.cancelPrefix('custom-test:')
  }, [])

  function handleLaivoxStatusLoaded(value) {
    setLaivoxStatus(value)
    w.updateLaivoxCapabilities?.(value)
  }

  function handleLaivoxStatusStateChange(next) {
    if (!next) return
    setLaivoxStatus(next.status ?? null)
    setLaivoxKeyInvalid(Boolean(next.keyInvalid))
    setLaivoxUpdatingKey(Boolean(next.updatingKey))
  }

  function openCustomEditor(item) {
    previewChannel()?.cancelPrefix('custom-test:')
    editorDirtyRef.current = false
    setEditorSession(createCustomEngineDraft(item))
  }

  async function requestCloseEditor() {
    if (!editorSession) return
    if (editorDirtyRef.current && typeof w.decide === 'function') {
      const answer = await w.decide({
        title: deferText(() => t('放弃未保存更改？')),
        text: deferText(() => t('当前配音平台配置有未保存的修改。')),
        choices: [['discard', deferText(() => t('放弃修改'))], [null, deferText(() => t('继续编辑'))]],
        destructive: true,
      })
      if (answer !== 'discard') return
    }
    editorDirtyRef.current = false
    setEditorSession(null)
  }

  function handleGuideJump(target) {
    if (!target) return
    if (['library', 'listen', 'studio', 'quick', 'voices'].includes(target)) {
      openScene?.(target)
      return
    }
    const targetTab = resolveSettingsTab(target)
    setActiveTab(targetTab)
    if (targetTab === 'production') setProductionMounted(true)
    if (targetTab === 'system') setSystemMounted(true)
    if (target === 'audio-dsp') setDspExpanded(true)
    requestAnimationFrame(() => {
      const heading = root.current?.querySelector('#lv-' + target)
      if (!heading) return
      heading.scrollIntoView({ block: 'start' })
      const section = heading.closest('section,form') ?? heading
      if (target === 'laivox') {
        const keyTarget = section?.querySelector('[data-settings-focus="laivox-key"]')
          ?? section?.querySelector('[data-settings-focus="laivox-change-key"]')
        keyTarget?.focus({ preventScroll: true })
        return
      }
      section?.querySelector('input,select,button,summary')?.focus({ preventScroll: true })
    })
  }

  requestCloseEditorRef.current = requestCloseEditor

  useEffect(() => {
    const isOpen = Boolean(editorSession)
    if (!isOpen) {
      if (wasEditorOpenRef.current) {
        wasEditorOpenRef.current = false
        const returnFocusTarget = root.current?.querySelector('#lv-custom-engines-card button') ?? root.current?.closest('.lv-sheet')
        returnFocusTarget?.focus?.({ preventScroll: true })
      }
      return undefined
    }
    wasEditorOpenRef.current = true
    function onWindowEscapeCapture(event) {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (document.querySelector('dialog[open]') || event.target?.closest?.('[popover]')) return
      event.preventDefault()
      event.stopPropagation()
      void requestCloseEditorRef.current?.()
    }
    window.addEventListener('keydown', onWindowEscapeCapture, true)
    return () => window.removeEventListener('keydown', onWindowEscapeCapture, true)
  }, [Boolean(editorSession)])

  if (editorSession) {
    return <div ref={root} className="lv-settings-shell">
      <CustomEngineEditorView
        initialDraft={editorSession}
        adoptSettings={w.adoptSettings}
        reloadEngines={w.reloadEngines}
        notify={w.flashNotice}
        decide={w.decide}
        onDirtyChange={dirty => { editorDirtyRef.current = dirty }}
        onSaved={() => { editorDirtyRef.current = false; setEditorSession(null) }}
        onBack={() => void requestCloseEditor()}
      />
    </div>
  }

  const tabs = [
    { id: 'platforms', label: t('平台与 Key') },
    { id: 'production', label: t('制作与声音') },
    { id: 'general', label: t('常规') },
    { id: 'system', label: t('存储与帮助'), dot: hasAnnouncements },
  ]

  return <div ref={root} className="lv-settings-shell">
    <div className="lv-settings-tabs-wrap">
      <div className="lv-settings-tabs" role="tablist" aria-label={t('设置分类')}>
        {tabs.map(tab => {
          const selected = activeTab === tab.id
          return <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={selected}
            className={'lv-settings-tab' + (selected ? ' is-active' : '')}
            onClick={() => {
              if (tab.id !== 'platforms') previewChannel()?.cancelPrefix('custom-test:')
              if (tab.id === 'production') setProductionMounted(true)
              if (tab.id === 'system') setSystemMounted(true)
              setActiveTab(tab.id)
            }}
          >
            <span>{tab.label}</span>
            {tab.dot && <i className="lv-settings-tab-dot" aria-hidden="true"/>}
          </button>
        })}
      </div>
    </div>

    <div className="lv-settings-scroll">
      <div role="tabpanel" hidden={activeTab !== 'platforms'} className="lv-settings-tabpanel">
        <LaivoxCardGate focus={focus} keyInfo={w.keyInfo} packHref={w.packLink} packRequest={w.packRequest} packIdentity={w.packIdentity} reloadKey={w.reloadKey} onStatusLoaded={handleLaivoxStatusLoaded} onStatusStateChange={handleLaivoxStatusStateChange} decide={w.decide}/>
        <CustomEnginesCard values={values} adoptSettings={w.adoptSettings} reloadEngines={w.reloadEngines} notify={w.flashNotice} decide={w.decide} onOpenEditor={openCustomEditor}/>
      </div>

      <div role="tabpanel" hidden={activeTab !== 'production'} className="lv-settings-tabpanel">
        <Production options={w.options} choose={w.chooseOptions} engines={w.engines} models={w.models} reloadModels={w.reloadModels} busy={w.busy} openVoices={openVoices} newBookEngine={w.settings?.values?.engine}/>
        {productionMounted && configured && !laivoxUpdatingKey && (
          laivoxKeyInvalid ? <section className="lv-card lv-laivox-narrator-card">
            <CardHead id="lv-laivox-narrator" icon="Mic" title={t('默认朗读／旁白音色')} badge={t('Key 已失效')} badgeTone="warn"/>
            <small>{t('LaiVox Key 已失效，请先在「平台与 Key」更新 Key 后再设置默认旁白音色。')}</small>
            <div className="lv-inline">
              <button type="button" className="lv-subtle" onClick={() => handleGuideJump('laivox')}>{t('前往平台与 Key')}</button>
            </div>
          </section> : narratorAccountId ? <section className="lv-card lv-laivox-narrator-card">
            <CardHead id="lv-laivox-narrator" icon="Mic" title={t('默认朗读／旁白音色')} badge="LaiVox"/>
            <small className="lv-muted">{t('仅在默认或角色使用 LaiVox 配音时生效。')}</small>
            <NarratorDefault hideLabel key={narratorAccountId + ':' + (w.keyInfo?.masked ?? '')} account={narratorAccountId} values={values} save={w.saveSetting}/>
          </section> : null
        )}
        <AudioDspCard values={values} save={w.saveSetting} expanded={dspExpanded} onToggle={() => setDspExpanded(v => !v)}/>
      </div>

      <div role="tabpanel" hidden={activeTab !== 'general'} className="lv-settings-tabpanel">
        <Appearance values={values} save={w.saveSetting}/>
        <Listening values={values} save={w.saveSetting}/>
        <Speech values={values} save={w.saveSetting} player={player}/>
        <Conversation values={values} save={w.saveSetting}/>
      </div>

      <div role="tabpanel" hidden={activeTab !== 'system'} className="lv-settings-tabpanel">
        <AnnouncementsCard items={announcements?.visible ?? []} now={announcements?.now ?? Date.now()} enabled={laivoxActive}/>
        {systemMounted && <Storage values={values} save={w.saveSetting} space={space} compact={w.compact} decide={w.decide} changed={w.refreshShelf}/>}
        <QuickGuideCard onJump={handleGuideJump}/>
        {showQQ && <LaivoxSupportCard qqContact={laivoxStatus.qqContact}/>}
        <AboutUpdate keyInfo={w.keyInfo}/>
      </div>
    </div>
  </div>
}
