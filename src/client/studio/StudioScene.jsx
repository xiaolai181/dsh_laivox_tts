import { deferText, displayText, translate as t } from '../i18n/locale.mjs'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { explain, get, post } from '../api.mjs'
import { Overlay } from '../components/Overlay.jsx'
import { Icon } from '../components/Icon.jsx'
import { PipelineHeader } from './PipelineHeader.jsx'
import { CreateChapterForm, TextStep } from './TextStep.jsx'
import { ScriptList } from './ScriptList.jsx'
import { RoleBoard } from './RoleBoard.jsx'
import { scriptGroups } from './scriptAudio.mjs'
import { MultiTrackTimeline } from '../player/MultiTrackTimeline.jsx'
import { ProductionBar } from '../stage/ProductionBar.jsx'
import { productionView } from '../workbench/productionView.mjs'
import { chapterBase } from '../workbench/state.mjs'
import { draftChanges } from './SaveBar.jsx'
import { segmentVersion } from '../../domain/segment.mjs'
import { createUndoStack } from '../../domain/script-edit.mjs'
import { roleDisplayName } from '../i18n/display.mjs'

function cloneEditorial(editorial) {
  return structuredClone(editorial ?? { removed: [], annotations: {} })
}

// The step cards navigate the chapter. Starting and stopping work stays on the
// production bar, including the link into this chapter's task list.
export function StudioScene({ w, player, width = 1024, openLexicon, openVoices, lexiconRev = 0, tab, change, roleData, staleScript, saveCreation, saveCreationAndListen, cancelCreation, openQueue, externalFocus, onExternalFocusApplied }) {
  const [newRole, setNewRole] = useState(null)
  const [focus, setFocus] = useState(null)
  const [, bumpUndo] = useState(0)
  const [autoCast, setAutoCast] = useState(null)
  const [selectedPartId, setSelectedPartId] = useState(null)
  const [lexiconRules, setLexiconRules] = useState([])
  const adoptRef = useRef(null)
  const undoRef = useRef({ key: '', stack: null })
  const chapter = w.chapter
  const stackKey = chapter ? `${chapter.id}:${chapter.rev}:${chapter.editorialResultJob ?? ''}` : ''

  useEffect(() => {
    adoptRef.current = null
    setNewRole(null)
    setAutoCast(null)
    setSelectedPartId(null)
  }, [chapter?.id])

  useEffect(() => {
    if (!chapter?.book) { setLexiconRules([]); return }
    const abort = new AbortController()
    get('lexicon', { bookId: chapter.book }, abort.signal).then(res => {
      if (!abort.signal.aborted) {
        const merged = [...(res?.items ?? []), ...(res?.globalItems ?? [])]
        setLexiconRules(merged)
      }
    }).catch(() => { if (!abort.signal.aborted) setLexiconRules([]) })
    return () => abort.abort()
  }, [chapter?.book, chapter?.rev, lexiconRev])

  const shownDraft = staleScript ? null : w.scriptDraft
  const timelineGroups = useMemo(() => chapter ? scriptGroups(chapter, shownDraft) : [], [chapter, shownDraft])

  useEffect(() => {
    if (!stackKey) {
      undoRef.current = { key: '', stack: null }
      return
    }
    const seed = (!staleScript && w.scriptDraft) ? w.scriptDraft : chapter?.editorial
    undoRef.current = { key: stackKey, stack: createUndoStack(cloneEditorial(seed), 50) }
    bumpUndo(n => n + 1)
  }, [stackKey])

  function ensureStack() {
    if (!chapter) return null
    if (undoRef.current.key !== stackKey || !undoRef.current.stack) {
      const seed = (!staleScript && w.scriptDraft) ? w.scriptDraft : chapter.editorial
      undoRef.current = { key: stackKey, stack: createUndoStack(cloneEditorial(seed), 50) }
    }
    return undoRef.current.stack
  }

  function pushScriptDraft(nextDraft) {
    if (nextDraft === null) {
      w.editScript(null)
      undoRef.current.stack?.reset(cloneEditorial(chapter?.editorial))
      bumpUndo(n => n + 1)
      return
    }
    const stack = ensureStack()
    const snapshot = stack ? stack.push(nextDraft) : nextDraft
    w.editScript(snapshot)
    bumpUndo(n => n + 1)
  }

  function undoScript() {
    const stack = undoRef.current.stack
    if (!stack?.canUndo) return
    const prev = stack.undo()
    if (!prev) return
    w.editScript(prev)
    bumpUndo(n => n + 1)
  }

  function redoScript() {
    const stack = undoRef.current.stack
    if (!stack?.canRedo) return
    const next = stack.redo()
    if (!next) return
    w.editScript(next)
    bumpUndo(n => n + 1)
  }

  useEffect(() => {
    if (tab !== 'script' || !chapter || staleScript || w.busy) return undefined
    function onStudioKey(event) {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.defaultPrevented) return
      if (event.target?.closest?.('input,textarea,select,[contenteditable="true"],dialog,[popover]')) return
      const key = event.key.toLowerCase()
      if (key === 'z' && !event.shiftKey) {
        if (!undoRef.current.stack?.canUndo) return
        event.preventDefault()
        undoScript()
      } else if ((key === 'z' && event.shiftKey) || key === 'y') {
        if (!undoRef.current.stack?.canRedo) return
        event.preventDefault()
        redoScript()
      }
    }
    window.addEventListener('keydown', onStudioKey)
    return () => window.removeEventListener('keydown', onStudioKey)
  }, [tab, chapter?.id, staleScript, w.busy])

  async function openAutoCastPreview() {
    if (!chapter) return
    if (w.draft.text !== undefined && w.draft.text !== chapter.text) {
      w.flashNotice(deferText(() => t('正文有未保存修改，请先保存正文后再按格式自动分角')))
      return
    }
    setAutoCast({ loading: true, preview: null, applying: false, error: '' })
    try {
      const preview = await post('chapter/auto-cast', { chapter: chapter.id, previewOnly: true, base: chapterBase(chapter) })
      setAutoCast({ loading: false, preview, applying: false, error: '' })
    } catch (error) {
      setAutoCast(null)
      w.flashNotice(deferText(() => explain(error)))
    }
  }

  async function confirmAutoCast() {
    if (!chapter || !autoCast || autoCast.applying) return
    setAutoCast(current => current ? { ...current, applying: true, error: '' } : current)
    try {
      await post('chapter/auto-cast', { chapter: chapter.id, previewOnly: false, base: chapterBase(chapter) })
      w.editScript(null)
      await w.reloadChapter()
      setAutoCast(null)
      change('script')
      w.flashNotice(deferText(() => t('已应用按格式自动分角结果')))
    } catch (error) {
      setAutoCast(current => current ? { ...current, applying: false, error: deferText(() => explain(error)) } : current)
    }
  }

  if (!chapter && w.booting) return <section className="lv-studio" role="status">{t("正在打开章节…")}</section>
  if (w.creating) return <section className="lv-studio">
    <h1>{w.appendBook ? t('添加章节') : t('新建书籍')}</h1>
    <CreateChapterForm w={w} save={saveCreation} saveAndListen={saveCreationAndListen} cancel={cancelCreation}/>
  </section>
  const needsScript = w.options.mode==='multi' && !chapter.editorial?.cast && !(chapter.editorial?.version === 3 && Array.isArray(chapter.editorial?.lines) && chapter.editorial.lines.length > 0)
  const shownEngine = productionView(chapter, w.options, { keyMissing: w.options.engine === 'laivox' && w.keyInfo?.configured === false, engines: w.engines }).shown.engine
  function created(id) {
    const part = adoptRef.current
    adoptRef.current = null
    if (!part) return
    const state = w.scriptDraft ?? chapter.editorial ?? { removed: [], annotations: {} }
    if (chapter.editorial?.version === 3 && Array.isArray(state.lines ?? chapter.editorial?.lines)) {
      const lines = (state.lines ?? chapter.editorial.lines).map(line => (part.sourceIds ?? [part.id]).includes(line.id) ? { ...line, roleId: id, edited: true } : line)
      pushScriptDraft({ ...state, version: 3, removed: state.removed ?? chapter.editorial.removed ?? [], lines })
      setFocus({ token: Date.now(), roleId: id, partId: part.id })
      change('script')
      return
    }
    const annotations = { ...state.annotations }
    for (const sourceId of part.sourceIds) {
      const previous = annotations[sourceId] ?? { roleId: 'narrator', emotion: 'neutral', intensity: 0 }
      annotations[sourceId] = { ...previous, roleId: id, id: sourceId }
    }
    pushScriptDraft({ ...state, version: segmentVersion(chapter.editorial), annotations })
    setFocus({ token: Date.now(), roleId: id, partId: part.id })
    change('script')
  }
  const activeFocus = focus ?? externalFocus
  const wideStudio = width >= 1024
  return <section className="lv-studio" data-wide={wideStudio || undefined}><header className="lv-heading"><h1>{chapter.title}</h1><div className="lv-inline">{openLexicon && <button type="button" className="lv-subtle" onClick={openLexicon}><Icon name="BookText"/>{" " + t('发音词典')}</button>}<button disabled={!chapter.previousId || w.busy} onClick={()=>w.navigate({chapter:chapter.previousId,keepScene:true})}>{t("上一章")}</button><button disabled={!chapter.nextId || w.busy} onClick={()=>w.navigate({chapter:chapter.nextId,keepScene:true})}>{t("下一章")}</button></div></header>
    <ProductionBar w={w} openQueue={() => openQueue()}/>
    <PipelineHeader w={w} tab={tab} change={change} shownEngine={shownEngine}/>
    {tab==='text' && <>
      <TextStep w={w} staleScript={Boolean(staleScript)} onAutoCast={() => void openAutoCastPreview()}/>
      <div className="lv-studio-next">
        <small>{t('正文确认后，可进入下一步检查台词与分角结果。')}</small>
        <button type="button" className="lv-subtle" onClick={() => change('script')}>{t('下一步：检查台词')}</button>
      </div>
    </>}
    {tab==='script' && <>
      {needsScript && <div className="lv-studio-hint"><div><span>{t("还没有台词。可以先让 AI 编剧，检查后再合成，也可对结构化剧本按格式自动分角。")}</span><small className="lv-muted">{t('推荐使用「LaiVox 云端精编」实现跨章人物建档与精细演播指令，也可选用「本地基础分角」快速出初稿。')}</small></div><div className="lv-inline"><button type="button" className="lv-primary" disabled={w.busy || productionView(chapter, w.options).active} title={productionView(chapter, w.options).active ? t('本章制作进行中') : undefined} onClick={async () => { if (chapter?.book && typeof w.saveBookPreferences === 'function') await w.saveBookPreferences(chapter.book, { editorialProvider: 'laivox-cloud' }); void w.generate('cast', false, '', { editorialProvider: 'laivox-cloud' }) }}>{t('LaiVox 云端精编')}</button><button type="button" disabled={w.busy || productionView(chapter, w.options).active} title={productionView(chapter, w.options).active ? t('本章制作进行中') : undefined} onClick={async () => { if (chapter?.book && typeof w.saveBookPreferences === 'function') await w.saveBookPreferences(chapter.book, { editorialProvider: 'builtin' }); void w.generate('cast', false, '', { editorialProvider: 'builtin' }) }}>{t('本地基础分角')}</button><button type="button" disabled={w.busy || productionView(chapter, w.options).active} title={t('适用于自带「角色：台词」格式的文本')} onClick={() => void openAutoCastPreview()}>{t("按格式自动分角（不耗 AI）")}</button></div></div>}
      <ScriptList key={chapter.id} chapter={chapter} roles={roleData.roles} draft={w.scriptDraft} setDraft={pushScriptDraft} restoreDraft={w.restoreScript} stale={Boolean(staleScript)} textDirty={w.draft.text!==undefined && w.draft.text!==chapter.text} notify={w.flashNotice} busy={w.busy} player={player} options={{ ...w.options, enginesList: w.engines }} generate={w.generate} jobAction={w.jobAction} includeRange={w.includeRange} wakePoll={w.wakePoll} actions={w.actions} openSettings={focus => w.setPanel(focus || 'production')} openRoles={() => change('roles')} openVoices={openVoices} openDay={() => void w.openUsageDayAction()} packPage={w.packLink || w.keyInfo?.packPage} onPreparePack={() => void w.preparePackLink?.()} focus={activeFocus} onFocusApplied={() => { if (focus) setFocus(null); if (externalFocus) onExternalFocusApplied?.() }} pendingCount={draftChanges(w).count} confirmSave={w.decide} saveVoice={w.saveRoleVoice} narratorSetting={w.settings.values.laivoxNarratorDefault} keyInfo={w.keyInfo} packIdentity={w.packIdentity} reviewMarks={w.reviewMarks} onToggleMark={w.toggleReviewMark} onUndo={undoScript} onRedo={redoScript} canUndo={Boolean(undoRef.current.stack?.canUndo)} canRedo={Boolean(undoRef.current.stack?.canRedo)} onRefreshChapter={() => w.refresh(undefined, undefined, true)} wideLayout={wideStudio} selectedPartId={selectedPartId} onSelectPart={setSelectedPartId} openLexicon={openLexicon} lexiconRules={lexiconRules} favoriteVoices={w.favoriteVoices} newRole={part=>{adoptRef.current=part;setNewRole({token:Date.now(),chapterId:chapter.id});change('roles')}}/>
      {w.options.mode === 'multi' && <div className="lv-studio-next">
        <small>{t('台词确认后，可集中调整全章各角色的配音音色。')}</small>
        <button type="button" className="lv-subtle" onClick={() => change('roles')}>{t('下一步：核对角色音色')}</button>
      </div>}
      {wideStudio && timelineGroups.length > 0 && <MultiTrackTimeline groups={timelineGroups} roles={roleData.roles} player={player} chapter={chapter} selectedPartId={selectedPartId} onSelectPart={part => { setSelectedPartId(part.id); setFocus({ token: Date.now(), partId: part.id, openEdit: false }) }} audioDsp={w.settings?.values?.audioDsp} clearListen={w.clearListen}/>}
    </>}
    {tab==='roles' && <RoleBoard keyInfo={w.keyInfo} packHref={w.packLink || w.keyInfo?.packPage || ''} onPreparePack={() => void w.preparePackLink?.()} narratorSetting={w.settings.values.laivoxNarratorDefault} shownEngine={shownEngine} openSettings={focus => w.setPanel(focus || 'production')} openVoices={openVoices} onRefreshChapter={() => w.refresh(undefined, undefined, true)} onUpgradeCloudCast={async () => { if (w.keyInfo?.configured === false) { w.setPanel('laivox'); return } if (chapter?.book && typeof w.saveBookPreferences === 'function') await w.saveBookPreferences(chapter.book, { editorialProvider: 'laivox-cloud' }); void w.generate('cast', false, '', { editorialProvider: 'laivox-cloud' }) }} requestNew={newRole} onConsumeNewRole={() => setNewRole(null)} onCancelNewRole={() => { adoptRef.current = null; setNewRole(null) }} openScript={roleId => { setFocus({ token: Date.now(), roleId, partId: null }); change('script') }} onCreated={created} onBlankCreate={() => { adoptRef.current = null }} saveProfile={w.saveRoleProfile} {...roleData} chapter={chapter} roleDraft={w.roleDraft} scriptDraft={w.scriptDraft} edit={w.editRole} saveVoice={w.saveRoleVoice} savingRoleIds={w.savingRoleIds} upgradeRule={w.upgradeVoiceRule} decide={w.decide} resolve={w.chooseRoleConflict} discard={w.discardRoles} options={{ ...w.options, enginesList: w.engines }} favoriteVoices={w.favoriteVoices} player={player} notify={w.flashNotice} busy={w.busy}/>}
    {autoCast && <Overlay title={t('按格式自动分角预览')} close={() => !autoCast.applying && setAutoCast(null)}>
      <div className="lv-panel-content">
        {autoCast.loading ? <p role="status">{t('正在解析结构化剧本…')}</p> : <>
          <p>{t('共识别 {total} 段台词，其中对白 {dialogue} 句。不消耗任何 AI 对话额度。', { total: autoCast.preview?.lines?.length ?? 0, dialogue: autoCast.preview?.recognizedDialogueCount ?? 0 })}</p>
          {autoCast.preview?.softWarn && <p role="status">{t('章节较长，已启用大篇幅快速解析，应用后可随时在编导台微调。')}</p>}
          {(autoCast.preview?.rolesToCreate?.length ?? 0) > 0 && (
            <div className="lv-chip-row" role="group" aria-label={t('待新建角色')}>
              <small>{t('将新建角色：')}</small>
              {autoCast.preview.rolesToCreate.map(role => <span key={role.id} className="lv-chip">{roleDisplayName(role)}</span>)}
            </div>
          )}
          {autoCast.error && <p role="alert" className="lv-error">{displayText(autoCast.error)}</p>}
          <div className="lv-inline lv-dialog-actions">
            <button type="button" disabled={autoCast.applying} onClick={() => setAutoCast(null)}>{t('取消')}</button>
            <button type="button" className="lv-primary" disabled={autoCast.applying} onClick={() => void confirmAutoCast()}>
              {autoCast.applying ? t('正在应用…') : t('确认应用到剧本')}
            </button>
          </div>
        </>}
      </div>
    </Overlay>}
  </section>
}
