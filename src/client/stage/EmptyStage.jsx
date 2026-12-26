import { translate as t } from '../i18n/locale.mjs'
import React, { useEffect, useMemo, useState } from 'react'
import { post } from '../api.mjs'
import { SAMPLE_BOOK_IDS } from '../../domain/samples.mjs'
import { edgeDeliveryNote, laivoxCapability, planSynthesisDetail } from '../workbench/enginePitch.mjs'
import { MODE_NAMES } from './ProductionBar.jsx'
import { resolveChapterEffectiveEngines, resolveEngineLabel, resolveRoleVoice, sortEnginesLaiVoxFirst } from '../../domain/role-voice-resolve.mjs'
import { projectVoiceRoles } from '../../domain/book-voice-config.mjs'
import { useEngineDirectories, useVoiceDirectory } from '../editorial/VoicePicker.jsx'
import { defaultEditorialProviderFor, hasKnownAiQuotaBlock, hasKnownSynthQuotaBlock } from '../workbench/laivoxCapabilities.mjs'
import { notePackOpened, withPackTab } from '../workbench/packLink.mjs'

// No audio yet. The production bar above owns the mode and the start button;
// this card only says what pressing it will do, so there is one primary action.
export function EmptyStage({ w, create, openImport, books, openBook, openLibrary, openStudio, openGuide, openCasting = null, demotePrimary = false, uploading = false, uploadState = null, cancelUpload = null }) {
  const [plan, setPlan] = useState(null)
  const chapter = w.chapter
  const multi = w.options.mode === 'multi'
  const engine = w.options.engine
  const voiceDir = useVoiceDirectory(engine)
  const rawEngines = Array.isArray(w.engines) && w.engines.length
    ? w.engines
    : [{ id: 'edge', label: 'Edge 在线语音', kind: 'builtin' }, { id: 'laivox', label: 'LaiVox', kind: 'builtin' }]
  const engineItems = useMemo(() => sortEnginesLaiVoxFirst(rawEngines), [w.engines])
  const readingRole = useMemo(
    () => projectVoiceRoles({ mode: 'reading', readingVoices: chapter?.readingVoices ?? null })[0],
    [chapter?.readingVoices],
  )
  const extraEngines = useMemo(() => {
    const known = new Set(engineItems.map(e => e.id))
    const ids = []
    const add = id => { if (id && id !== engine && known.has(id) && !ids.includes(id)) ids.push(id) }
    add(readingRole?.voices?.override?.engine)
    for (const r of Array.isArray(chapter?.roles) ? chapter.roles : []) add(r?.voices?.override?.engine)
    return ids
  }, [engineItems, engine, readingRole, chapter?.roles])
  const extraDirs = useEngineDirectories(extraEngines, [engine])
  const catalogsByEngine = useMemo(() => {
    const map = { ...(voiceDir.voices ? { [engine]: voiceDir.voices } : {}) }
    for (const [id, dir] of Object.entries(extraDirs)) {
      if (Array.isArray(dir?.voices)) map[id] = dir.voices
    }
    return map
  }, [voiceDir.voices, engine, extraDirs])

  const editorialProvider = defaultEditorialProviderFor(chapter, w.keyInfo)
  const isCloudEditorial = editorialProvider === 'laivox-cloud'
  const aiQuotaBlocked = multi && !isCloudEditorial && hasKnownAiQuotaBlock(w.keyInfo)
  const packHref = w.packLink || w.keyInfo?.packPage || ''
  const aiPackHref = w.packLink && w.packLink.includes('#h=') ? withPackTab(w.packLink, 'ai') : (w.keyInfo?.aiPackPage || '')
  const signature = JSON.stringify({ ...w.options, editorialProvider, readingVoices: chapter?.readingVoices ?? null })
  useEffect(() => {
    if (!chapter?.id) return
    const abort = new AbortController()
    setPlan(null)
    post('jobs/prepare', { ...w.options, editorialProvider, purpose: 'generate', chapters: [chapter.id] }, false, abort.signal)
      .then(value => { if (!abort.signal.aborted) setPlan(value) }).catch(() => {})
    return () => abort.abort()
  }, [chapter?.id, chapter?.rev, chapter?.rolesRev, chapter?.editorialResultJob, signature, editorialProvider])
  if (!chapter) {
    const sampleBook = Array.isArray(books) ? SAMPLE_BOOK_IDS.map(id => books.find(book => book.id === id)).find(Boolean) : null
    return <div className="lv-empty-stage lv-hero"><small className="lv-kicker">{t("小说配音（LaiVox）")}</small><h1>{t("把故事读给你听")}</h1><p>{t("导入一本小说，或粘贴一章正文开始制作。")}</p>
      <div className="lv-inline"><button className={demotePrimary ? 'lv-subtle' : 'lv-primary'} disabled={uploading} onClick={openImport}>{t("导入电子书 / 文档")}</button><button onClick={create}>{t("粘贴一章正文")}</button>{sampleBook && openBook && <button onClick={() => openBook(sampleBook.id)}>{t("试听示例")}</button>}{Array.isArray(books) && books.length > 0 && openLibrary && <button onClick={openLibrary}>{t("打开书架")}</button>}{openGuide && <button type="button" className="lv-subtle" onClick={openGuide}>{t("使用说明")}</button>}</div>
      {(uploading || uploadState) && <div className="lv-upload-progress" role="status">
        <small>{uploadState?.name ? t('正在处理：{name}', { name: uploadState.name }) : t("正在打开导入预览…")}</small>
        {cancelUpload && <button type="button" onClick={cancelUpload}>{t("取消")}</button>}
      </div>}
    </div>
  }
  if (chapter.operation && ['queued', 'running', 'paused'].includes(chapter.operation.state)) return null

  const activeManifest = engineItems.find(item => item.id === engine) ?? null
  const activeEngineLabel = resolveEngineLabel(engine, engineItems, { short: false })
  const effectiveEngines = resolveChapterEffectiveEngines({
    chapter,
    mode: multi ? 'multi' : 'reading',
    defaultEngine: engine,
    engines: engineItems,
  })
  const readingEff = resolveRoleVoice(readingRole, engine, null, {
    engines: engineItems,
    catalogsByEngine,
    defaultEngine: engine,
    defaultCatalog: voiceDir.voices,
  })
  const readingDir = readingEff.engine === engine ? voiceDir : extraDirs[readingEff.engine]
  const readingVoiceLabel = (() => {
    if (!readingEff.voiceId) return t('默认音色')
    if (readingEff.voiceName && readingEff.voiceName !== readingEff.voiceId) return readingEff.voiceName
    const hit = Array.isArray(catalogsByEngine[readingEff.engine])
      ? catalogsByEngine[readingEff.engine].find(v => v.id === readingEff.voiceId)
      : null
    if (hit?.name) return hit.name
    if (readingDir?.loading || readingDir?.status === 'loading' || readingDir?.voices == null) return t('正在读取音色…')
    return readingEff.usable === false ? t('音色不可用') : t('已指定音色')
  })()

  const primaryEffectiveEngine = !multi
    ? readingEff.engine
    : (effectiveEngines.length === 1 ? effectiveEngines[0] : engine)
  const isMixedEffective = multi && effectiveEngines.length > 1
  const usesLaivox = effectiveEngines.includes('laivox')
  const keyMissing = w.keyInfo?.configured === false && usesLaivox
  const synthQuotaBlocked = usesLaivox && hasKnownSynthQuotaBlock(w.keyInfo)
  const primaryEffectiveManifest = engineItems.find(item => item.id === primaryEffectiveEngine) ?? activeManifest
  const readingOverridesDefaultEngine = !multi && readingEff.mode === 'pinned' && readingEff.engine !== engine
  const synthesisSummaryText = isMixedEffective
    ? t('混配多个来源：{labels}，各按对应平台规则合成', {
        labels: effectiveEngines.map(id => resolveEngineLabel(id, engineItems, { short: true })).join(' + '),
      })
    : (planSynthesisDetail(primaryEffectiveEngine, w.options.mode, primaryEffectiveManifest) || resolveEngineLabel(primaryEffectiveEngine, engineItems, { short: false }))

  function selectEmptyEngine(nextEngine) {
    if (!nextEngine || nextEngine === engine) return
    if (typeof w.migrateLegacyVoicesAndSwitchEngine === 'function') {
      void w.migrateLegacyVoicesAndSwitchEngine(engine, nextEngine, Array.isArray(chapter?.roles) ? chapter.roles : []).then(result => {
        if (result?.ok === false) return
      })
    } else {
      void w.chooseOptions({ engine: nextEngine })
    }
  }
  function handleSwitchToEdge() {
    if (!multi && readingEff.mode === 'pinned' && readingEff.engine === 'laivox') {
      if (openCasting) {
        openCasting({ mode: 'reading', roleId: '__reading__', purpose: 'adjust', autoFocus: true })
        return
      }
    }
    selectEmptyEngine('edge')
  }
  const primaryBtnClass = demotePrimary ? 'lv-subtle' : 'lv-primary'

  return <div className="lv-empty-stage"><small className="lv-kicker">{t("这一章还没有音频")}</small>
    <h2>{t(MODE_NAMES[w.options.mode])}</h2>
    <div className="lv-empty-controls">
      <div className="lv-empty-control-row">
        <span className="lv-field-label">{t('本书默认来源')}</span>
        <div className="lv-segmented" role="group" aria-label={t("本书默认配音来源")}>
          {engineItems.map(item => <button key={item.id} type="button" aria-pressed={engine === item.id} disabled={w.busy}
            onClick={() => selectEmptyEngine(item.id)}>
            {item.id === 'edge' ? resolveEngineLabel('edge', engineItems, { short: false }) : (item.label || resolveEngineLabel(item.id, engineItems))}
            {item.id === 'laivox' && <span className="lv-badge-rec">{t('推荐')}</span>}
          </button>)}
        </div>
      </div>
      <div className="lv-empty-control-row">
        <span className="lv-field-label">{t('制作模式')}</span>
        <div className="lv-segmented" role="group" aria-label={t("制作模式")}>
          {Object.entries(MODE_NAMES).map(([value, label]) => <button key={value} type="button" aria-pressed={w.options.mode === value}
            disabled={w.busy} onClick={() => { if (w.options.mode !== value) void w.chooseOptions({ mode: value }) }}>{t(label)}</button>)}
        </div>
      </div>
      {multi && <div className="lv-empty-control-row">
        <span className="lv-field-label">{t('编剧方式')}</span>
        <div className="lv-segmented" role="group" aria-label={t('编剧引擎')}>
          <button type="button" aria-pressed={isCloudEditorial} disabled={w.busy}
            onClick={() => { if (!isCloudEditorial && chapter?.book && typeof w.saveBookPreferences === 'function') void w.saveBookPreferences(chapter.book, { editorialProvider: 'laivox-cloud' }) }}>
            {t('LaiVox 云端精编')}<span className="lv-badge-rec">{t('推荐')}</span>
          </button>
          <button type="button" aria-pressed={!isCloudEditorial} disabled={w.busy}
            onClick={() => { if (isCloudEditorial && chapter?.book && typeof w.saveBookPreferences === 'function') void w.saveBookPreferences(chapter.book, { editorialProvider: 'builtin' }) }}>
            {t('本地基础分角')}
          </button>
        </div>
      </div>}
      <div className="lv-empty-control-row">
        <span className="lv-field-label">{multi ? t('配音阵容') : t('朗读音色')}</span>
        <div className="lv-inline">
          <span className="lv-muted" title={!multi && readingEff.voiceId ? `${readingVoiceLabel} (${readingEff.voiceId})` : undefined}>{multi
            ? t('{count} 位全书角色 · 默认 {engine}', { count: Array.isArray(chapter?.roles) ? chapter.roles.length : 1, engine: activeEngineLabel })
            : (readingOverridesDefaultEngine
                ? t('已单独指定：{voice} · {engine}（本书默认：{def}）', {
                    voice: readingVoiceLabel,
                    engine: readingEff.engineLabel,
                    def: resolveEngineLabel(engine, engineItems, { short: true }),
                  })
                : `${readingVoiceLabel} · ${readingEff.engineLabel}`)}</span>
          {openCasting && <button type="button" className="lv-subtle" disabled={w.busy}
            onClick={() => openCasting(multi
              ? { mode: 'multi', purpose: 'adjust', autoFocus: true }
              : { mode: 'reading', roleId: '__reading__', purpose: 'adjust', autoFocus: true })}>
            {multi ? t('查看配音阵容') : t('更换音色')}
          </button>}
        </div>
      </div>
    </div>
    <p>{multi
      ? (usesLaivox || primaryEffectiveManifest?.capabilities?.supportsInstruct
        ? t('AI 先读完本章，分出旁白和每个角色，再按每句的语气拟人合成。过程中随时可以暂停或停止。')
        : t('AI 先读完本章，分出旁白和每个角色，再给每句写下语气。过程中随时可以暂停或停止。'))
      : t('用一个声音按段落朗读全文，不调用 AI，马上开始合成。')}</p>
    {multi && <small className="lv-muted">{isCloudEditorial
      ? t('当前使用「LaiVox 云端精编」：跨章人物建档、防漏句校验与细腻逐句演播指令。')
      : t('当前使用「本地基础分角」：快速初稿，分角与语气大致准确，可在编导台微调。')}</small>}
    {plan && <dl className="lv-plan-summary">
      {plan.clean > 0 && <><dt>{t("正文")}</dt><dd>{t("先用 AI 清洗广告和导航行")}</dd></>}
      <dt>{t("台词")}</dt><dd>{plan.cast ? (isCloudEditorial ? t('LaiVox 云端精编，逐句情绪与语气') : t('本地基础分角，逐句情绪与语气')) : multi ? t('沿用已有台词（含你的修改）') : t('不需要')}</dd>
      <dt>{t("合成")}</dt><dd>{synthesisSummaryText}{multi && !(chapter?.editorial?.cast === true) ? ` · ${t('编剧完成后将核对角色音色与最终额度')}` : ''}</dd>
    </dl>}
    {synthQuotaBlocked && <div className="lv-empty-pitch lv-commercial-pitch" role="status">
      <small>{t('当前账号暂无 LaiVox 朗读时长。LaiVox 拟人配音支持逐句情绪与演播指令，单包 ¥5 起。')}</small>
      <div className="lv-inline">
        {packHref && w.keyInfo?.capabilities?.features?.pack !== false && (
          <a href={packHref} target="_blank" rel="noopener noreferrer"
            onPointerEnter={() => void w.preparePackLink?.()} onFocus={() => void w.preparePackLink?.()} onClick={() => notePackOpened()}>
            {t('购买朗读时长包（¥5 起）↗')}
          </a>
        )}
        <button type="button" className="lv-link" disabled={w.busy} onClick={handleSwitchToEdge}>
          {readingOverridesDefaultEngine ? t('更换为 Edge 音色') : t('改用 Edge 朗读')}
        </button>
      </div>
    </div>}
    {aiQuotaBlocked && <div className="lv-empty-pitch lv-commercial-pitch" role="status">
      <small>{t('当前已自动选用「本地基础分角」。升级 LaiVox 云端精编可获跨章人物建档与精准演播指令（¥5 起约 9 万字）。')}</small>
      {aiPackHref && w.keyInfo?.capabilities?.features?.aiPack !== false && (
        <a href={aiPackHref} target="_blank" rel="noopener noreferrer"
          onPointerEnter={() => void w.preparePackLink?.()} onFocus={() => void w.preparePackLink?.()} onClick={() => notePackOpened()}>
          {t('选购 AI 精编包（¥5 起 · 约 9 万字）↗')}
        </a>
      )}
    </div>}
    {!usesLaivox && <div className="lv-empty-pitch">
      <small>{primaryEffectiveEngine === 'edge' && multi ? edgeDeliveryNote('multi') : laivoxCapability(w.options.mode)}</small>
      <button type="button" className="lv-link" disabled={w.busy} onClick={() => {
        if (!multi && readingEff.mode === 'pinned' && readingEff.engine === 'edge' && openCasting) {
          openCasting({ mode: 'reading', roleId: '__reading__', purpose: 'adjust', autoFocus: true })
          return
        }
        selectEmptyEngine('laivox')
      }}>{t("改用 LaiVox")}</button>
    </div>}
    <div className="lv-inline lv-empty-actions">
      <button type="button" className={primaryBtnClass} disabled={w.busy}
        onClick={() => keyMissing ? w.setPanel('production') : void (typeof w.startListeningProduction === 'function' ? w.startListeningProduction() : w.generate('generate'))}>
        {keyMissing ? t('连接 LaiVox') : multi ? (!(w.chapter?.editorial?.cast === true) ? t('先编剧并核对音色') : t('开始制作')) : t('开始朗读')}
      </button>
      <button type="button" disabled={w.busy} onClick={() => void w.generate(multi && !(w.chapter?.editorial?.cast === true) ? 'cast' : 'generate', false, '', { showPlan: true })}>{t("预览制作方案")}</button>
    </div>
    <div className="lv-empty-studio-tip">
      <small>{t("需要先改正文、调台词情绪或选角色音色？")}</small>
      {openStudio && <button type="button" className="lv-link" onClick={openStudio}>{t("前往编导台调整角色与台词")}</button>}
      {openGuide && <button type="button" className="lv-link" onClick={openGuide}>{t("使用说明")}</button>}
    </div>
  </div>
}
