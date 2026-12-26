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
import { deliveryLabel, roleDisplayName } from '../i18n/display.mjs'

const DIFF_EMOTION_LABELS = {
  neutral: '平静',
  happy: '喜悦',
  sad: '悲伤',
  angry: '愤怒',
  afraid: '害怕',
  tense: '紧张',
  gentle: '温柔',
}

function formatLineActing(lines) {
  if (!Array.isArray(lines) || !lines.length) return ''
  return lines.map(line => {
    const rawEmo = typeof line?.emotion === 'string' && line.emotion ? line.emotion : 'neutral'
    const emoText = t(DIFF_EMOTION_LABELS[rawEmo] ?? '平静')
    const rawInstruct = typeof line?.instruct === 'string' ? line.instruct.trim() : ''
    const instText = rawInstruct ? deliveryLabel(rawInstruct) : ''
    return instText ? `${emoText} · ${instText}` : emoText
  }).join(' / ')
}

function cloneEditorial(editorial) {
  return structuredClone(editorial ?? { removed: [], annotations: {} })
}

// The step cards navigate the chapter. Starting and stopping work stays on the
// production bar, including the link into this chapter's task list.
export function StudioScene({ w, player, width = 1024, primaryOwner = null, openLexicon, openVoices, lexiconRev = 0, tab, change, roleData, staleScript, saveCreation, saveCreationAndListen, cancelCreation, openQueue, externalFocus, onExternalFocusApplied }) {
  const chapter = w.chapter
  const [newRole, setNewRole] = useState(null)
  const [focus, setFocus] = useState(null)
  const [, bumpUndo] = useState(0)
  const [autoCast, setAutoCast] = useState(null)
  const savedStudioCtx = chapter?.id ? w.getStudioView?.(chapter.id) : null
  const [selectedPartId, setSelectedPartId] = useState(() => savedStudioCtx?.selectedPartId ?? null)
  const [lexiconRules, setLexiconRules] = useState([])
  const [previewingCandidate, setPreviewingCandidate] = useState(false)
  const [onlyDiffs, setOnlyDiffs] = useState(false)
  const [diffCursor, setDiffCursor] = useState(0)
  const [versionBusy, setVersionBusy] = useState(false)
  const [pendingVersionConfirm, setPendingVersionConfirm] = useState(null)
  const [baseModifiedModal, setBaseModifiedModal] = useState(null)
  const [missingRolesModal, setMissingRolesModal] = useState(null)
  const adoptRef = useRef(null)
  const prevChapterIdRef = useRef(chapter?.id ?? null)
  const undoRef = useRef({ key: '', stack: null })
  const stackKey = chapter ? `${chapter.id}:${chapter.rev}:${chapter.editorialResultJob ?? ''}` : ''
  const candidate = chapter?.editorialCandidate ?? null
  const candidateSummary = chapter?.editorialCandidateSummary ?? null
  const hasCandidate = Boolean(candidate || candidateSummary)
  const candidateDiffs = Array.isArray(candidate?.diffs) ? candidate.diffs : []
  const op = chapter?.operation
  const chapterOpActive = Boolean(op && ['queued', 'running', 'paused'].includes(op.state))
  const castingActive = Boolean(op && ['queued', 'running'].includes(op.state) && (op.purpose === 'cast' || op.stage === 'scripting' || op.stage === 'metadata' || op.stage === 'cleaning'))
  const scriptLocked = Boolean(castingActive || previewingCandidate)
  const scriptLockReason = castingActive
    ? t('后台正在重新编剧，当前剧本暂为只读；完成后可先对比再决定是否采用。')
    : previewingCandidate
      ? t('正在预览候选剧本对比，退出预览或采用后可继续编辑。')
      : ''

  useEffect(() => {
    const nextId = chapter?.id ?? null
    if (prevChapterIdRef.current === nextId) return
    prevChapterIdRef.current = nextId
    adoptRef.current = null
    setNewRole(null)
    setAutoCast(null)
    setSelectedPartId(nextId ? (w.getStudioView?.(nextId)?.selectedPartId ?? null) : null)
    setPreviewingCandidate(false)
    setOnlyDiffs(false)
    setDiffCursor(0)
    setPendingVersionConfirm(null)
    setMissingRolesModal(null)
  }, [chapter?.id])

  useEffect(() => {
    if (!hasCandidate && previewingCandidate) {
      setPreviewingCandidate(false)
      setOnlyDiffs(false)
    }
  }, [hasCandidate, previewingCandidate])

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
    if (tab !== 'script' || !chapter || staleScript || w.busy || scriptLocked) return undefined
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
  }, [tab, chapter?.id, staleScript, w.busy, scriptLocked])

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

  const roleNameMap = useMemo(() => {
    const map = new Map([['narrator', t('旁白')]])
    for (const r of roleData.roles ?? []) if (r?.id && r?.name) map.set(r.id, r.name)
    for (const opItem of candidate?.roleOps ?? []) if (opItem?.roleId && opItem?.name && !map.has(opItem.roleId)) map.set(opItem.roleId, opItem.name)
    return map
  }, [roleData.roles, candidate?.roleOps])

  const stagedForBook = useMemo(
    () => (w.stagedVoices ?? []).filter(item => item.bookId === chapter?.book),
    [w.stagedVoices, chapter?.book],
  )
  const stagedVoiceSig = useMemo(
    () => stagedForBook.map(item => `${item.roleId}:${item.seq}:${JSON.stringify(item.voicePatch)}`).join('|'),
    [stagedForBook],
  )
  const trimSilenceSig = String(Boolean(w.settings?.values?.audioDsp?.trimSilence))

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
    if (staleScript || (w.scriptDraft && chapter.editorial?.version === 3 && w.scriptDraft.version !== 3)) {
      w.flashNotice(deferText(() => t('本章剧本已更新，请核对或恢复台词草稿后再保存')))
      change('script')
      return
    }
    const state = w.scriptDraft ?? chapter.editorial ?? { removed: [], annotations: {} }
    if ((state.version === 3 || chapter.editorial?.version === 3) && Array.isArray(state.lines ?? chapter.editorial?.lines)) {
      const { annotations: _legacyAnnotations, ...cleanState } = state
      const lines = (state.lines ?? chapter.editorial.lines).map(line => {
        if (!(part.sourceIds ?? [part.id]).includes(line.id)) return line
        const next = { ...line, roleId: id, edited: true }
        delete next.autoGenerated
        return next
      })
      pushScriptDraft({ ...cleanState, version: 3, removed: state.removed ?? chapter.editorial?.removed ?? [], lines })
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
  async function runVersionAction(action, extra = {}) {
    if (!chapter || versionBusy || typeof w.candidateAction !== 'function') return
    if ((action === 'adopt' || action === 'restore-previous') && !extra.skipDraftConfirm && w.scriptDraft) {
      setPendingVersionConfirm({ action, extra })
      return
    }
    setVersionBusy(true)
    try {
      const res = await w.candidateAction(action, extra)
      if (res?.baseModified) {
        setBaseModifiedModal({ extra })
        return
      }
      if (res?.needsRoleResolution) {
        setMissingRolesModal({ missingRoles: res.missingRoles ?? [], extra })
        return
      }
      if (res?.ok && action === 'adopt') {
        setPreviewingCandidate(false)
        setOnlyDiffs(false)
        w.flashNotice(deferText(() => t('已采用候选剧本')))
      } else if (res?.ok && action === 'restore-previous') {
        setPreviewingCandidate(false)
        setOnlyDiffs(false)
        w.flashNotice(deferText(() => res.audioRestored ? t('已恢复上一版剧本及对应音轨') : t('已恢复上一版剧本')))
      } else if ((res?.ok || res?.deleted) && action === 'discard') {
        setPreviewingCandidate(false)
        setOnlyDiffs(false)
        w.flashNotice(deferText(() => t('已放弃候选剧本，现行剧本与角色未受影响')))
      }
    } finally {
      setVersionBusy(false)
    }
  }

  function jumpDiff(step) {
    if (!candidateDiffs.length) return
    const nextIdx = (diffCursor + step + candidateDiffs.length) % candidateDiffs.length
    setDiffCursor(nextIdx)
    const item = candidateDiffs[nextIdx]
    const targetId = item?.prevLines?.[0]?.id ?? item?.anchorLineId
    if (targetId != null) {
      setFocus({ token: Date.now(), partId: targetId, openEdit: false })
    }
  }

  const activeFocus = focus ?? externalFocus
  const wideStudio = width >= 1024
  const candStats = candidate?.stats ?? candidateSummary?.stats ?? {}
  const candVersionId = candidate?.versionId ?? candidateSummary?.versionId ?? null
  const activeTaskTitle = chapterOpActive ? t('本章有进行中或暂停的制作任务，请先完成或停止后再切换剧本版本') : undefined
  const diffKindLabel = kind => ({ added: t('新增'), removed: t('删除'), 'split-merged': t('拆分/合并'), role: t('角色变更'), text: t('台词变更'), acting: t('演播变更'), changed: t('变更') }[kind] || t('变更'))
  const actingChangeCount = Number.isSafeInteger(candStats.actingChanged)
    ? candStats.actingChanged
    : candidateDiffs.filter(d => d.kind === 'acting').length
  const studioProdDemote = (primaryOwner ? (primaryOwner !== 'stage' && primaryOwner !== 'active-op') : hasCandidate) || (tab === 'script' && needsScript && !chapterOpActive)
  const studioCandidatePrimaryClass = (!primaryOwner || primaryOwner === 'candidate') ? 'lv-primary' : 'lv-subtle'
  const studioStagePrimaryClass = (!primaryOwner || primaryOwner === 'stage') && !hasCandidate && !chapterOpActive ? 'lv-primary' : 'lv-subtle'
  return <section className="lv-studio" data-wide={wideStudio || undefined}><header className="lv-heading"><h1>{chapter.title}</h1><div className="lv-inline">{chapter.hasPreviousEditorial && <button type="button" className="lv-subtle" disabled={w.busy || versionBusy || chapterOpActive} title={activeTaskTitle} onClick={() => void runVersionAction('restore-previous')}>{t('恢复上一版剧本')}</button>}{openLexicon && <button type="button" className="lv-subtle" onClick={openLexicon}><Icon name="BookText"/>{" " + t('发音词典')}</button>}<button disabled={!chapter.previousId || w.busy} onClick={()=>w.navigate({chapter:chapter.previousId,keepScene:true})}>{t("上一章")}</button><button disabled={!chapter.nextId || w.busy} onClick={()=>w.navigate({chapter:chapter.nextId,keepScene:true})}>{t("下一章")}</button></div></header>
    <PipelineHeader w={w} tab={tab} change={change} shownEngine={shownEngine}/>
    <ProductionBar w={w} demotePrimary={studioProdDemote} openQueue={() => openQueue()}/>
    {hasCandidate && <div className="lv-studio-hint" role="region" aria-label={t('候选剧本确认')}>
      <div>
        <strong>{t('新编剧候选已就绪（采用前不影响现行剧本与收听）')}</strong>
        <small className="lv-muted">
          {t('新增 {added} · 删除 {removed} · 拆分/合并 {split} · 改派角色 {role} · 演播变更 {acting} · 保留锁定 {locked}', {
            added: candStats.added ?? 0,
            removed: candStats.removed ?? 0,
            split: candStats.splitMerged ?? 0,
            role: candStats.roleChanged ?? 0,
            acting: actingChangeCount,
            locked: candStats.lockedKept ?? 0,
          })}
        </small>
      </div>
      <div className="lv-inline">
        <button type="button" disabled={versionBusy} onClick={() => {
          setPreviewingCandidate(v => {
            const next = !v
            setOnlyDiffs(next)
            return next
          })
          change('script')
        }}>{previewingCandidate ? t('退出预览') : t('查看差异')}</button>
        <button type="button" disabled={versionBusy} onClick={() => void runVersionAction('discard', candVersionId ? { versionId: candVersionId } : {})}>{t('放弃候选')}</button>
        <button type="button" className={studioCandidatePrimaryClass} disabled={versionBusy || chapterOpActive} title={activeTaskTitle} onClick={() => void runVersionAction('adopt', { versionId: candVersionId })}>{t('采用新版')}</button>
      </div>
    </div>}
    {previewingCandidate && hasCandidate && tab === 'script' && <div className="lv-panel-content" role="region" aria-label={t('候选剧本差异对比')}>
      <div className="lv-inline">
        <button type="button" disabled={!candidateDiffs.length} onClick={() => jumpDiff(-1)}>{t('上一处差异')}</button>
        <button type="button" disabled={!candidateDiffs.length} onClick={() => jumpDiff(1)}>{t('下一处差异')}</button>
        <label className="lv-check"><input type="checkbox" checked={onlyDiffs} onChange={e => setOnlyDiffs(e.target.checked)}/>{t('只看差异句')}</label>
        <small className="lv-muted">{candidateDiffs.length ? t('第 {cur} / {total} 处差异', { cur: Math.min(diffCursor + 1, candidateDiffs.length), total: candidateDiffs.length }) : t('未检测到台词差异')}</small>
      </div>
      {onlyDiffs && candidateDiffs.length > 0 && <div className="lv-diff-list">
        {candidateDiffs.map((diff, idx) => {
          const prevText = (diff.prevLines ?? []).map(l => `${roleNameMap.get(l.roleId) ?? t('历史角色')}：${l.content ?? l.source ?? ''}`).join(' / ')
          const nextText = (diff.nextLines ?? []).map(l => `${roleNameMap.get(l.roleId) ?? t('历史角色')}：${l.content ?? l.source ?? ''}`).join(' / ')
          const prevActing = formatLineActing(diff.prevLines)
          const nextActing = formatLineActing(diff.nextLines)
          const actingDiffers = Boolean(prevActing && nextActing && prevActing !== nextActing)
          const sameSpeakerAndText = Boolean(
            diff.kind === 'acting'
            && diff.prevLines?.length > 0
            && diff.nextLines?.length > 0
            && prevText === nextText,
          )
          return <article key={`${diff.index}-${diff.start}-${diff.end}`} className="lv-diff-card" data-active={idx === diffCursor || undefined}>
            <div className="lv-inline"><strong>{diffKindLabel(diff.kind)}</strong>{diff.nextLines?.some(l => l?.manualLocked) && <span className="lv-chip">{t('锁定保留')}</span>}</div>
            {sameSpeakerAndText ? <>
              <p>{nextText}</p>
              <p className="lv-diff-acting lv-muted"><small>{t('原版演播')}：</small>{prevActing}</p>
              <p className="lv-diff-acting"><small>{t('候选演播')}：</small>{nextActing}</p>
            </> : <>
              {diff.prevLines?.length > 0 && <p className="lv-muted"><small>{t('原版')}：</small>{prevText}</p>}
              {diff.nextLines?.length > 0 && <p><small>{t('候选')}：</small>{nextText}</p>}
              {actingDiffers && <p className="lv-diff-acting lv-muted"><small>{t('原版演播')}：</small>{prevActing} → <small>{t('候选演播')}：</small>{nextActing}</p>}
            </>}
          </article>
        })}
      </div>}
    </div>}
    {tab==='text' && <>
      <TextStep w={w} staleScript={Boolean(staleScript)} onAutoCast={() => void openAutoCastPreview()}/>
      <div className="lv-studio-next">
        <small>{t('正文确认后，可进入下一步检查台词与分角结果。')}</small>
        <button type="button" className="lv-subtle" onClick={() => change('script')}>{t('下一步：检查台词')}</button>
      </div>
    </>}
    {tab==='script' && <>
      {needsScript && <div className="lv-studio-hint"><div><span>{t("还没有台词。可以先让 AI 编剧，检查后再合成，也可对结构化剧本按格式自动分角。")}</span><small className="lv-muted">{t('推荐使用「LaiVox 云端精编」实现跨章人物建档与精细演播指令，也可选用「本地基础分角」快速出初稿。')}</small></div><div className="lv-inline"><button type="button" className={studioStagePrimaryClass} disabled={w.busy || productionView(chapter, w.options).active} title={productionView(chapter, w.options).active ? t('本章制作进行中') : undefined} onClick={async () => { if (chapter?.book && typeof w.saveBookPreferences === 'function') await w.saveBookPreferences(chapter.book, { editorialProvider: 'laivox-cloud' }); void w.generate('cast', false, '', { editorialProvider: 'laivox-cloud' }) }}>{t('LaiVox 云端精编')}</button><button type="button" disabled={w.busy || productionView(chapter, w.options).active} title={productionView(chapter, w.options).active ? t('本章制作进行中') : undefined} onClick={async () => { if (chapter?.book && typeof w.saveBookPreferences === 'function') await w.saveBookPreferences(chapter.book, { editorialProvider: 'builtin' }); void w.generate('cast', false, '', { editorialProvider: 'builtin' }) }}>{t('本地基础分角')}</button><button type="button" disabled={w.busy || productionView(chapter, w.options).active} title={t('适用于自带「角色：台词」格式的文本')} onClick={() => void openAutoCastPreview()}>{t("按格式自动分角（不耗 AI）")}</button></div></div>}
      <ScriptList key={chapter.id} chapter={chapter} roles={roleData.roles} draft={w.scriptDraft} setDraft={pushScriptDraft} restoreDraft={w.restoreScript} stale={Boolean(staleScript)} textDirty={w.draft.text!==undefined && w.draft.text!==chapter.text} forceReadOnly={scriptLocked} readOnlyReason={scriptLockReason} notify={w.flashNotice} busy={w.busy} player={player} options={{ ...w.options, enginesList: w.engines, stagedVoiceSig, lexiconRev, trimSilenceSig }} viewContext={savedStudioCtx} onSaveViewContext={patch => chapter?.id && w.saveStudioView?.(chapter.id, patch)} generate={w.generate} jobAction={w.jobAction} includeRange={w.includeRange} wakePoll={w.wakePoll} actions={w.actions} openSettings={focus => w.setPanel(focus || 'production')} openRoles={() => change('roles')} openVoices={openVoices} openDay={() => void w.openUsageDayAction()} packPage={w.packLink || w.keyInfo?.packPage} onPreparePack={() => void w.preparePackLink?.()} focus={activeFocus} onFocusApplied={() => { if (focus) setFocus(null); if (externalFocus) onExternalFocusApplied?.() }} pendingCount={draftChanges(w).count} confirmSave={w.decide} saveVoice={w.saveRoleVoice} narratorSetting={w.settings.values.laivoxNarratorDefault} keyInfo={w.keyInfo} packIdentity={w.packIdentity} reviewMarks={w.reviewMarks} onToggleMark={w.toggleReviewMark} onUndo={undoScript} onRedo={redoScript} canUndo={!scriptLocked && Boolean(undoRef.current.stack?.canUndo)} canRedo={!scriptLocked && Boolean(undoRef.current.stack?.canRedo)} onRefreshChapter={() => w.refresh(undefined, undefined, true)} wideLayout={wideStudio} selectedPartId={selectedPartId} onSelectPart={id => { setSelectedPartId(id); if (chapter?.id) w.saveStudioView?.(chapter.id, { selectedPartId: id }) }} openLexicon={openLexicon} lexiconRules={lexiconRules} favoriteVoices={w.favoriteVoices} newRole={part=>{adoptRef.current=part;setNewRole({token:Date.now(),chapterId:chapter.id});change('roles')}}/>
      {w.options.mode === 'multi' && <div className="lv-studio-next">
        <small>{t('台词确认后，可集中调整全章各角色的配音音色。')}</small>
        <button type="button" className="lv-subtle" onClick={() => change('roles')}>{t('下一步：核对角色音色')}</button>
      </div>}
      {wideStudio && timelineGroups.length > 0 && <MultiTrackTimeline groups={timelineGroups} roles={roleData.roles} player={player} chapter={chapter} selectedPartId={selectedPartId} onSelectPart={part => { setSelectedPartId(part.id); setFocus({ token: Date.now(), partId: part.id, openEdit: false }) }} audioDsp={w.settings?.values?.audioDsp} clearListen={w.clearListen}/>}
    </>}
    {tab==='roles' && <>
      {stagedForBook.length > 0 && (() => {
        const hasConflict = stagedForBook.some(i => i.conflict)
        const hasDanger = stagedForBook.some(i => i.needsPausedConfirm || i.blockedReason === 'dangerous' || i.blockedReason === 'uncertain')
        const hasOffline = stagedForBook.some(i => i.blockedReason === 'offline')
        const reasonText = hasConflict
          ? t('音色版本已变化，请确认是否覆盖或放弃')
          : hasOffline
            ? t('网络异常或服务暂不可达，请稍后重试')
            : hasDanger
              ? t('存在高危或待确认的暂停任务，需先人工确认处理')
              : t('当前仍有制作任务运行，任务结束后自动应用')
        return <div className="lv-studio-hint" role="status">
          <div>
            <strong>{t('音色尚未应用')} · {reasonText}</strong>
            <small className="lv-muted">{stagedForBook.map(item => item.roleName || item.roleId).join('、')}</small>
          </div>
          <div className="lv-inline">
            <button type="button" className="lv-subtle" onClick={() => void w.retryStagedVoice?.(chapter.book, { forceConflict: hasConflict })}>
              {t('重试应用')}
            </button>
            <button type="button" className="lv-subtle" onClick={() => void w.discardStagedVoice?.(chapter.book, null, null)}>
              {t('放弃更改')}
            </button>
          </div>
        </div>
      })()}
      <RoleBoard keyInfo={w.keyInfo} packHref={w.packLink || w.keyInfo?.packPage || ''} onPreparePack={() => void w.preparePackLink?.()} narratorSetting={w.settings.values.laivoxNarratorDefault} shownEngine={shownEngine} openSettings={focus => w.setPanel(focus || 'production')} openVoices={openVoices} onRefreshVoices={w.refreshLaivoxVoices} refreshingVoices={w.refreshingVoices} onRefreshChapter={() => w.refresh(undefined, undefined, true)} onUpgradeCloudCast={async () => { if (w.keyInfo?.configured === false) { w.setPanel('laivox'); return } if (chapter?.book && typeof w.saveBookPreferences === 'function') await w.saveBookPreferences(chapter.book, { editorialProvider: 'laivox-cloud' }); void w.generate('cast', false, '', { editorialProvider: 'laivox-cloud' }) }} requestNew={newRole} onConsumeNewRole={() => setNewRole(null)} onCancelNewRole={() => { adoptRef.current = null; setNewRole(null) }} openScript={roleId => { setFocus({ token: Date.now(), roleId, partId: null }); change('script') }} onCreated={created} onBlankCreate={() => { adoptRef.current = null }} saveProfile={w.saveRoleProfile} {...roleData} chapter={chapter} roleDraft={w.roleDraft} scriptDraft={w.scriptDraft} edit={w.editRole} saveVoice={w.saveRoleVoice} saveRolesBatch={w.saveRolesBatch} savingRoleIds={w.savingRoleIds} upgradeRule={w.upgradeVoiceRule} decide={w.decide} resolve={w.chooseRoleConflict} discard={w.discardRoles} options={{ ...w.options, enginesList: w.engines }} favoriteVoices={w.favoriteVoices} player={player} notify={w.flashNotice} busy={w.busy}/>
    </>}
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
    {pendingVersionConfirm && <Overlay title={t('当前有未保存修改')} close={() => !versionBusy && setPendingVersionConfirm(null)}>
      <div className="lv-panel-content">
        <p>{t('切换或采用剧本版本将放弃当前未保存的剧本草稿，是否继续？')}</p>
        <div className="lv-inline lv-dialog-actions">
          <button type="button" disabled={versionBusy} onClick={() => setPendingVersionConfirm(null)}>{t('取消')}</button>
          <button type="button" className="lv-primary" disabled={versionBusy} onClick={() => {
            const next = pendingVersionConfirm
            setPendingVersionConfirm(null)
            void runVersionAction(next.action, { ...next.extra, skipDraftConfirm: true })
          }}>{t('放弃草稿并继续')}</button>
        </div>
      </div>
    </Overlay>}
    {baseModifiedModal && <Overlay title={t('现行剧本已被修改')} close={() => !versionBusy && setBaseModifiedModal(null)}>
      <div className="lv-panel-content">
        <p>{t('生成候选期间现行剧本已被修改，是否以候选剧本覆盖现行剧本？')}</p>
        <div className="lv-inline lv-dialog-actions">
          <button type="button" disabled={versionBusy} onClick={() => setBaseModifiedModal(null)}>{t('取消')}</button>
          <button type="button" className="lv-primary" disabled={versionBusy} onClick={() => {
            const extra = baseModifiedModal.extra
            setBaseModifiedModal(null)
            void runVersionAction('adopt', { ...extra, skipDraftConfirm: true, forceOverwriteEdits: true })
          }}>{t('覆盖并采用')}</button>
        </div>
      </div>
    </Overlay>}
    {missingRolesModal && <Overlay title={t('上一版包含已删除的角色')} close={() => !versionBusy && setMissingRolesModal(null)}>
      <div className="lv-panel-content">
        <p>{t('以下角色已从本书角色库中删除，请选择恢复方式：')}</p>
        <div className="lv-chip-row">
          {missingRolesModal.missingRoles.map(r => <span key={r.id} className="lv-chip">{r.name}</span>)}
        </div>
        <div className="lv-inline lv-dialog-actions">
          <button type="button" disabled={versionBusy} onClick={() => setMissingRolesModal(null)}>{t('取消')}</button>
          <button type="button" disabled={versionBusy} onClick={() => {
            const extra = missingRolesModal.extra
            setMissingRolesModal(null)
            void runVersionAction('restore-previous', { ...extra, skipDraftConfirm: true, missingRoleAction: 'narrator' })
          }}>{t('改派给旁白')}</button>
          <button type="button" className="lv-primary" disabled={versionBusy} onClick={() => {
            const extra = missingRolesModal.extra
            setMissingRolesModal(null)
            void runVersionAction('restore-previous', { ...extra, skipDraftConfirm: true, missingRoleAction: 'recreate' })
          }}>{t('按原名重建角色')}</button>
        </div>
      </div>
    </Overlay>}
  </section>
}
