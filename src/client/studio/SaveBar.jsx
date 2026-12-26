import { deferText, translate as t } from '../i18n/locale.mjs'
import React, { useMemo } from 'react'
import { groupSpeech, segmentChapter, segmentVersion } from '../../domain/segment.mjs'
import { productionView } from '../workbench/productionView.mjs'

// Only the title and the text are edits; the draft also carries its base and book.
const textEdits = draft => ['text', 'title'].filter(key => draft?.[key] !== undefined).length
export function scriptDraftStale(w) {
  const state = w.scriptDraft
  const chapter = w.chapter
  if (!state?.base || !chapter) return false
  return state.base.rev !== chapter.rev || (state.base.editorialResultJob ?? null) !== (chapter.editorialResultJob ?? null)
}
export function draftChanges(w) {
  if (!w.chapter) return {groups:0,count:0}
  const state = scriptDraftStale(w) ? null : w.scriptDraft
  const changed = state?.version === 3 && Array.isArray(state.lines)
    ? (() => {
        const oldLines = w.chapter.editorial?.lines ?? []
        const oldById = new Map(oldLines.map(item => [item.id, item]))
        const currentIds = new Set(state.lines.map(item => item.id))
        const editedOrAdded = state.lines.filter(line => {
          const old = oldById.get(line.id)
          if (!old) return true
          return ['content', 'roleId', 'emotion', 'intensity', 'instruct'].some(key => line[key] !== old[key])
        }).length
        const deletedOrMerged = oldLines.filter(item => !currentIds.has(item.id)).length
        const omitChanged = JSON.stringify(w.chapter.editorial?.omittedRanges ?? []) !== JSON.stringify(state.omittedRanges ?? []) ? 1 : 0
        return editedOrAdded + deletedOrMerged + omitChanged
      })()
    : (state ? groupSpeech(segmentChapter(w.chapter.text,state.removed,segmentVersion(w.chapter.editorial)).map(part=>({...part,...state.annotations[part.id]}))) : []).filter(group=>group.sourceIds.some(id=>{
    const row=state.annotations[id] ?? {}, old=w.chapter.editorial?.annotations?.[id] ?? {}
    return ['roleId','emotion','intensity','instruct'].some(key=>row[key]!==old[key])
  })).length
  const oldRemoved=new Set(w.chapter.editorial?.removed ?? [])
  const newRemoved=new Set(state?.removed ?? oldRemoved)
  const removedChanges=[...new Set([...oldRemoved,...newRemoved])].filter(id=>oldRemoved.has(id)!==newRemoved.has(id)).length
  return {groups:changed,count:textEdits(w.draft)+changed+removedChanges+(w.roleDraft?.patches.size ?? 0)}
}
export function SaveBar({ w, save, blocked }) {
  const changes=useMemo(()=>draftChanges(w),[w.chapter,w.draft,w.scriptDraft,w.roleDraft])
  if (!w.dirty || !w.chapter) return null
  const staleScript = scriptDraftStale(w)
  const pendingChapterSave = Boolean(w.pendingSaveIds?.has?.(w.chapter.id))
  const hasChapterDraft = Boolean(textEdits(w.draft) || w.scriptDraft)
  const waitOtherChapter = Boolean(w.roleDraft && w.pendingRoleBooks?.has?.(w.chapter.book))
  const pendingSave = pendingChapterSave || (waitOtherChapter && !hasChapterDraft)
  const saveBlocked = staleScript && !textEdits(w.draft) && !w.roleDraft
  const types=[textEdits(w.draft)?t('正文'):'',!staleScript && w.scriptDraft?t('台词'):'',w.roleDraft?t('配音'):''].filter(Boolean)
  const view = productionView(w.chapter, w.options, { keyMissing: w.options.engine === 'laivox' && w.keyInfo?.configured === false, engines: w.engines })
  const rolesOnly = Boolean(w.roleDraft) && !textEdits(w.draft) && !w.scriptDraft
  const consequence = [view.locks.save, rolesOnly ? t('音色改动影响全书，其他章节需要各自更新') : ''].filter(Boolean).join(' · ')
  const kinds = [textEdits(w.draft) ? 'text' : '', w.scriptDraft ? 'script' : '', w.roleDraft ? 'roles' : ''].filter(Boolean)
  const kindLabel = kind => kind === 'text' ? t('放弃正文') : kind === 'script' ? t('放弃台词') : t('放弃配音')
  function applyDiscard(choice) {
    if (choice === 'all' || choice === 'text') w.editDraft({})
    if (choice === 'all' || choice === 'script') w.editScript(null)
    if (choice === 'all' || choice === 'roles') w.discardRoles()
    if (choice === 'all' || (choice === 'text' && !w.scriptDraft) || (choice === 'script' && !textEdits(w.draft))) {
      w.clearPendingSave?.(w.chapter.id)
      w.dismissPendingAttention?.(`chapter:${w.chapter.id}`)
    }
    if (choice === 'all' || choice === 'roles') {
      if (w.chapter?.book) w.dismissPendingAttention?.(`book:${w.chapter.book}`)
    }
  }
  async function discard() {
    if (kinds.length > 1) {
      const choice = await w.decide({ title: deferText(() => t('放弃哪一类修改？')), text: deferText(() => t('被放弃的修改无法恢复。')), choices: [...kinds.map(kind => [kind, deferText(kindLabel.bind(null, kind))]), ['all', deferText(() => t('全部放弃'))], [null, deferText(() => t('继续编辑'))]], destructive: true })
      if (choice) applyDiscard(choice)
      return
    }
    if (await w.decide({ title: deferText(() => t('放弃未保存的修改？')), text: deferText(() => t('这次修改会丢失，无法恢复。')), choices: [['discard', deferText(() => t('放弃修改'))], [null, deferText(() => t('继续编辑'))]], destructive: true }) !== 'discard') return
    applyDiscard(kinds[0] || 'all')
  }
  if (pendingSave) {
    if (saveBlocked) {
      return <div className="lv-save-bar" role="region" aria-label={t("未保存修改")}>
        <span>{t('本章已有新结果。可以恢复仍对得上的修改，或放弃草稿。')}</span>
        <button disabled={w.busy} onClick={() => void discard()}>{t("放弃")}</button>
        <button className="lv-save-action" disabled>{t('停止制作并立即应用')}</button>
      </div>
    }
    const op = w.chapter.operation
    const opFaultPaused = op?.state === 'paused' && Boolean(op.error || op.laivoxPause || op.uncertain)
    const isPaidEngine = engineId => {
      if (!engineId || engineId === 'edge') return false
      if (engineId === 'laivox') return true
      const meta = (w.engines ?? []).find(item => item?.id === engineId)
      if (!meta) return true
      return meta.isLocal !== true
    }
    const activeRoles = Array.isArray(w.chapter.roles) ? w.chapter.roles : []
    const activeMode = op?.mode ?? w.options?.mode ?? 'reading'
    const activeEngine = op?.engine ?? w.options?.engine ?? ''
    const usedRoleIds = activeMode === 'reading'
      ? ['narrator']
      : (w.chapter.editorial?.version === 3 && Array.isArray(w.chapter.editorial.lines) && w.chapter.editorial.lines.length
          ? [...new Set(w.chapter.editorial.lines.map(l => l?.roleId ?? 'narrator').filter(Boolean))]
          : (w.chapter.editorial?.annotations && typeof w.chapter.editorial.annotations === 'object'
              ? (() => {
                  const segs = segmentChapter(w.chapter.text ?? '', w.chapter.editorial.removed, segmentVersion(w.chapter.editorial))
                  return [...new Set(segs.map(seg => w.chapter.editorial.annotations?.[seg.id]?.roleId ?? 'narrator').filter(Boolean))]
                })()
              : ['narrator']))
    const roleUsesPaid = role => {
      const ovEngine = role?.voices?.override?.engine
      if (ovEngine) return isPaidEngine(ovEngine)
      const abEngine = activeEngine ? role?.voices?.autoBindings?.[activeEngine]?.engine : ''
      if (abEngine) return isPaidEngine(abEngine)
      return false
    }
    const usesPaidInActiveJob = Boolean(
      isPaidEngine(op?.engine)
      || (activeMode === 'reading'
          ? (isPaidEngine(w.chapter.readingVoices?.override?.engine) || (activeEngine && isPaidEngine(w.chapter.readingVoices?.autoBindings?.[activeEngine]?.engine)))
          : activeRoles.some(r => usedRoleIds.includes(r?.id) && roleUsesPaid(r))),
    )
    const hasTextDiff = w.draft?.text !== undefined && w.draft.text !== w.chapter.text
    const scriptDiffCount = Math.max(0, changes.count - textEdits(w.draft) - (w.roleDraft?.patches.size ?? 0))
    const hasContentEdit = Boolean(hasTextDiff || (!staleScript && scriptDiffCount > 0))
    const roleOnlyStaged = !pendingChapterSave && waitOtherChapter
    const pendingText = roleOnlyStaged
      ? t('有章节正在制作，角色修改已暂存，可等待完成或点击右侧停止并立即应用')
      : opFaultPaused
        ? t('制作已暂停，处理任务或点击右侧停止并立即应用修改')
        : usesPaidInActiveJob && hasContentEdit
          ? t('修改已暂存（当前仍按旧内容合成，可停止并立即改用新内容）')
          : t('修改已暂存，本章制作结束后自动应用')
    return <div className="lv-save-bar" role="region" aria-label={t("未保存修改")}>
      <span>{pendingText}</span>
      <button disabled={w.busy} onClick={() => void discard()}>{t("放弃")}</button>
      {waitOtherChapter && <button disabled={w.busy} onClick={() => void save(w.chapter)}>{t('重试保存')}</button>}
      <button className="lv-save-action" disabled={w.busy} onClick={() => void save(w.chapter, { forceStop: true })}>{t('停止制作并立即应用')}</button>
    </div>
  }
  return <div className="lv-save-bar" role="region" aria-label={t("未保存修改")}><span>{saveBlocked ? t('本章已有新结果。可以恢复仍对得上的修改，或放弃草稿。') : t('{types}有 {count} 处修改未保存', { types: types.join(t('、')), count: changes.count })}{changes.groups>0 && !w.roleDraft ? t(" · 约 {v1} 段台词受影响", { v1: changes.groups }) : ''}{consequence && <small>{consequence}</small>}</span>
    <button disabled={w.busy} onClick={() => void discard()}>{t("放弃")}</button>
    <button disabled={w.busy || saveBlocked} onClick={save}>{t("保存修改")}</button>
    <button className="lv-save-action" disabled={w.busy || saveBlocked} onClick={() => void w.generate('generate', false, '', { clean: false, preconfirmed: true })}>{rolesOnly ? t('保存并更新本章音频') : view.audio.has ? t('保存并更新音频') : t('保存并开始制作')}</button>{blocked}</div>
}
