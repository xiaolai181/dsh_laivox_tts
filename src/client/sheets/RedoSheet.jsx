import { deferText, displayText, translate as t } from '../i18n/locale.mjs'
import React, { useEffect, useMemo, useState } from 'react'
import { explain } from '../api.mjs'
import { Icon } from '../components/Icon.jsx'
import { MODE_NAMES } from '../stage/ProductionBar.jsx'
import { resolveEngineLabel } from '../../domain/role-voice-resolve.mjs'
import { hasManualScriptEdits } from '../workbench/recastPolicy.mjs'
import { hasChapterAnyOldAudio, hasSameModeCompleteAudio, isEditableContinuation, patchDraft } from '../workbench/productionContinuation.mjs'

export function RedoSheet({ w, chapter, close, discard, openContinuationCasting, focusReturnRef }) {
  useEffect(() => {
    if (chapter?.id) w.beginContinuation?.(chapter)
  }, [chapter?.id])

  const cont = (chapter?.id && w.getContinuation?.(chapter.id)) || (chapter?.id ? w.beginContinuation?.(chapter) : null)
  const mode = cont?.mode ?? (w.options?.mode === 'reading' ? 'reading' : 'multi')
  const engine = cont?.engine ?? (w.options?.engine ?? 'edge')
  const scriptChoice = cont?.scriptChoice ?? 'keep'
  const audioChoice = cont?.audioChoice ?? 'diff'
  const listenChoice = cont?.listenChoice ?? 'newWhenReady'
  const phase = cont?.phase ?? 'draft'
  const isUnknown = phase === 'unknown'
  const isAwaiting = phase === 'awaiting_candidate' || phase === 'awaiting_synth'
  const isBlocked = phase === 'blocked'
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')

  const op = chapter?.operation ?? null
  const opActive = Boolean(op && ['queued', 'running', 'paused'].includes(op.state))
  const hasScript = Boolean(chapter?.editorial?.cast)
  const sameModeComplete = useMemo(
    () => hasSameModeCompleteAudio(chapter, mode),
    [chapter?.media, chapter?.playbackJob?.mode, chapter?.playbackJob?.open, mode],
  )
  const hasOldAudio = useMemo(
    () => hasChapterAnyOldAudio(chapter),
    [chapter?.hasAudio, chapter?.media, chapter?.playbackJob?.id, chapter?.alternateComplete?.id, chapter?.cachedModes, chapter?.takeCount],
  )
  const engines = Array.isArray(w.engines) && w.engines.length
    ? w.engines
    : [{ id: 'edge', label: 'Edge 在线语音', kind: 'builtin' }, { id: 'laivox', label: 'LaiVox', kind: 'builtin' }]
  const effectiveScriptChoice = mode === 'multi' && hasScript ? scriptChoice : 'keep'
  const effectiveAudioChoice = effectiveScriptChoice === 'recast' ? 'diff' : audioChoice
  const isReviewPending = phase === 'reviewing_cast' && mode === 'multi' && (Boolean(cont?.candidateVersionId) || effectiveScriptChoice !== 'recast')
  const isStateB = effectiveScriptChoice === 'keep' && effectiveAudioChoice === 'all'
  const isStateC = effectiveScriptChoice === 'recast'
  const hasManualEdits = useMemo(() => hasManualScriptEdits(chapter?.editorial), [chapter?.editorial])
  const actionPending = op?.id ? w.actions?.get?.(op.id) : null
  const roleDraftCount = Array.isArray(cont?.roleDraftChoices) ? cont.roleDraftChoices.length : 0
  const hasReadingDraft = Boolean(cont?.readingDraftChoice)
  const voiceSavedBeforeRedo = Boolean(cont?.readingDone || cont?.castCommitted)
  const editLocked = submitting || phase === 'submitting' || !isEditableContinuation(cont)

  const patch = next => {
    if (!chapter?.id || editLocked) return
    setSubmitError('')
    w.updateContinuation?.(chapter.id, prev => {
      const updated = patchDraft(prev, next)
      if (!updated || updated === prev) return updated
      const planShapeChanged = (
        updated.mode !== prev.mode
        || updated.scriptChoice !== prev.scriptChoice
        || updated.audioChoice !== prev.audioChoice
      )
      if (prev.phase === 'reviewing_cast' && planShapeChanged) {
        return {
          ...updated,
          phase: 'draft',
          editorialReady: false,
          candidateVersionId: null,
          castJobId: null,
          candidateMode: false,
          ignoreVersionId: null,
          roleDraftChoices: [],
        }
      }
      return updated
    })
  }

  const handleSubmit = async () => {
    if (!chapter?.id || submitting || opActive || isAwaiting) return
    if (isReviewPending && mode === 'multi') {
      const chapReviewState = w.castReviewState?.chapterId === chapter.id ? w.castReviewState : null
      const candId = cont?.candidateVersionId ?? chapReviewState?.ownerCandidateVersionId ?? null
      const review = chapReviewState?.review ?? null
      const reviewEngine = review?.engine ?? chapReviewState?.engine ?? null
      const reviewNeedsUser = Boolean(
        review?.requiresReview
        || review?.required
        || review?.blocked
        || (Array.isArray(chapReviewState?.draftChoices) && chapReviewState.draftChoices.length > 0),
      )
      const hasMatchingReview = Boolean(
        review
        && reviewNeedsUser
        && (!engine || !reviewEngine || engine === reviewEngine),
      )
      if (hasMatchingReview) {
        openContinuationCasting?.({
          purpose: 'review',
          mode: 'multi',
          roleId: null,
          ...(candId ? { ownerCandidateVersionId: candId } : {}),
          ...(reviewEngine || engine ? { engine: reviewEngine || engine } : {}),
        })
        return
      }
      if (candId && mode === 'multi' && typeof w.adoptCandidateAndUpdate === 'function') {
        setSubmitting(true)
        setSubmitError('')
        try {
          const res = await w.adoptCandidateAndUpdate(candId, { ...(engine ? { engine } : {}) })
          if (res?.reason === 'review_required') {
            openContinuationCasting?.({
              purpose: 'review',
              mode: 'multi',
              roleId: null,
              ownerCandidateVersionId: candId,
              ...(res?.review?.engine || engine ? { engine: res?.review?.engine || engine } : {}),
            })
            return
          }
          if (res?.reason === 'cancelled' || res?.reason === 'dismissed') return
          if (res?.ok === false && res?.error) {
            setSubmitError(deferText(() => explain(res.error)))
            return
          }
          if (res?.ok !== false) close?.()
        } catch (err) {
          setSubmitError(deferText(() => explain(err)))
        } finally {
          setSubmitting(false)
        }
        return
      }
    }
    const sameReady = Boolean(
      effectiveScriptChoice === 'keep'
      && effectiveAudioChoice === 'diff'
      && !roleDraftCount
      && !hasReadingDraft
      && sameModeComplete
      && !chapter.playbackStale
      && !chapter.accepted
      && !(chapter.audioDiff?.missingCount > 0)
      && mode === (w.options?.mode ?? mode)
      && engine === (chapter.bookDefaultEngine || w.options?.engine || engine),
    )
    if (sameReady && !isUnknown) {
      w.flashNotice?.(deferText(() => t('已是最新，可直接收听')))
      close?.()
      return
    }
    setSubmitting(true)
    setSubmitError('')
    try {
      const res = await w.submitContinuation?.(chapter.id)
      if (res?.reason === 'review_required') {
        openContinuationCasting?.({ purpose: 'review', mode: 'multi', roleId: null })
        return
      }
      if (res?.reason === 'cancelled' || res?.reason === 'dismissed') {
        return
      }
      if (res?.stage === 'unknown' || res?.reason === 'unknown') {
        setSubmitError(deferText(() => t('正在核对提交结果')))
        return
      }
      if (res?.stage === 'blocked' && res?.reason && res.reason !== 'stale') {
        if (res.reason === 'voice_staged') {
          setSubmitError(deferText(() => t('音色正在等待应用，本次未开始合成。请等待相关任务结束或取消预选后重试。')))
        } else if (res.reason === 'voice_save_failed') {
          setSubmitError(deferText(() => t('朗读音色未能保存，本次未开始合成，请重试。')))
        } else if (res.rolledBack) {
          setSubmitError(deferText(() => res.error ? `${t('未能提交，原音频已保留')} · ${explain(res.error)}` : t('未能提交，原音频已保留')))
        } else if (res.error) {
          setSubmitError(deferText(() => explain(res.error)))
        }
        return
      }
      if (res?.ok === false && res?.rolledBack) {
        setSubmitError(deferText(() => res.error ? `${t('未能提交，原音频已保留')} · ${explain(res.error)}` : t('未能提交，原音频已保留')))
        return
      }
      if (res?.reason === 'stale' || res?.ok !== false) {
        close?.()
      }
    } catch (err) {
      setSubmitError(deferText(() => (isStateB && hasOldAudio && err?.status && err.status < 500
        ? `${t('未能提交，原音频已保留')} · ${explain(err)}`
        : explain(err))))
    } finally {
      setSubmitting(false)
    }
  }

  return <div className="lv-redo-sheet">
    {isStateB ? (
      hasOldAudio ? (
        <div className="lv-redo-conflict" role="note">
          <small>{t('重新生成全部音频将清理本章现有旧音频（含历史版本），不可切回旧版。正文、角色、剧本、批注与书签均会保留。')}</small>
          {voiceSavedBeforeRedo && <small>{t('音色已保存，取消重做不会撤销音色更改。')}</small>}
        </div>
      ) : (
        <p className="lv-redo-note">{t('重新生成全部音频')}</p>
      )
    ) : isStateC ? (
      hasOldAudio ? (
        <div className="lv-redo-conflict" role="note">
          <small>{t('重新编剧生成候选期间仍保留当前音频；确认采用新剧本时将清理本章旧音频并按新剧本重新制作（不可切回旧版）。')}</small>
          {voiceSavedBeforeRedo && <small>{t('音色已保存，取消重做不会撤销音色更改。')}</small>}
        </div>
      ) : (
        <p className="lv-redo-note">{t('重编后先核对新剧本')}</p>
      )
    ) : (
      <p className="lv-redo-note">{t('现有已合成音频将保留并自动复用，仅生成差异段落。')}</p>
    )}

    {opActive && <div className="lv-redo-conflict" role="alert">
      <strong>{t('本章已有进行中的制作任务')}</strong>
      <small>{op.state === 'paused' ? t('请先继续或停止当前任务，再重新制定制作方案。') : t('请先暂停或停止当前任务，再重新制定制作方案。')}</small>
      <div className="lv-inline">
        {op.state === 'paused'
          ? <button type="button" disabled={Boolean(actionPending)} onClick={() => void w.jobAction?.(op.id, 'resume')}>{t('继续')}</button>
          : <button type="button" disabled={Boolean(actionPending)} onClick={() => void w.jobAction?.(op.id, 'pause')}>{t('暂停')}</button>}
        <button type="button" disabled={Boolean(actionPending)} onClick={() => void w.jobAction?.(op.id, 'cancel')}>{t('停止制作')}</button>
      </div>
    </div>}

    {isUnknown && <div className="lv-redo-conflict" role="alert">
      <strong>{t('正在核对提交结果')}</strong>
      <small>{t('网络异常，结果未确认。可直接重试，不会重复扣费。')}</small>
    </div>}

    {phase === 'failed' && cont?.editorialReady && <div className="lv-redo-conflict" role="alert">
      <small>{t('编剧已完成，上次核对或提交未成功，可直接重试（不会重新编剧）。')}</small>
    </div>}

    {isAwaiting && !opActive && <div className="lv-redo-conflict" role="status">
      <small>{phase === 'awaiting_candidate' ? t('正在等待编剧结果，完成后将自动衔接核对或合成。') : t('正在准备合成方案，请稍候。')}</small>
    </div>}

    {(() => {
      const stagedForBook = (w.stagedVoices ?? []).filter(item => item.bookId === chapter?.book)
      const showVoiceStaged = (isBlocked && cont?.blockedReason === 'voice_staged') || stagedForBook.length > 0
      if (!showVoiceStaged) return null
      const hasDanger = stagedForBook.some(i => i.needsPausedConfirm || i.blockedReason === 'dangerous' || i.blockedReason === 'uncertain')
      const hasConflict = stagedForBook.some(i => i.conflict)
      const hasOffline = stagedForBook.some(i => i.blockedReason === 'offline')
      const reasonText = hasConflict
        ? t('音色版本已变化，请确认是否覆盖或放弃')
        : hasOffline
          ? t('网络异常或服务暂不可达，请稍后重试')
          : hasDanger
            ? t('存在高危或待确认的暂停任务，需先人工确认处理')
            : t('当前仍有制作任务运行，任务结束后自动应用')
      return <div className="lv-redo-conflict" role="alert">
        <strong>{t('音色尚未应用')}</strong>
        <small>{reasonText}</small>
        <div className="lv-inline">
          <button type="button" className="lv-subtle" disabled={submitting}
            onClick={() => void w.retryStagedVoice?.(chapter.book, { forceConflict: hasConflict })}>
            {t('重试应用')}
          </button>
          <button type="button" className="lv-subtle" disabled={submitting}
            onClick={() => void w.discardStagedVoice?.(chapter.book, null, null)}>
            {t('放弃更改')}
          </button>
        </div>
      </div>
    })()}

    <div className="lv-field-group">
      <span className="lv-field-label">{t('制作模式')}</span>
      <div className="lv-seg-group" role="group" aria-label={t('制作模式')}>
        {Object.entries(MODE_NAMES).map(([value, label]) => (
          <button key={value} type="button" className="lv-seg-btn" aria-pressed={mode === value}
            disabled={editLocked} onClick={() => patch({
              mode: value,
              ...(hasSameModeCompleteAudio(chapter, value) || hasOldAudio ? {} : { audioChoice: 'diff' }),
            })}>{t(label)}</button>
        ))}
      </div>
    </div>

    <div className="lv-field-group">
      <span className="lv-field-label">{t('配音来源')}</span>
      <div className="lv-redo-source-row">
        <div className="lv-seg-group" role="group" aria-label={t('配音来源')}>
          {engines.map(item => (
            <button key={item.id} type="button" className="lv-seg-btn" aria-pressed={engine === item.id}
              disabled={editLocked} onClick={() => {
                if (cont?.candidateVersionId && item.id !== engine) {
                  setSubmitError('')
                  w.updateContinuation?.(chapter.id, prev => ({ ...patchDraft(prev, { engine: item.id }), roleDraftChoices: [] }))
                } else {
                  patch({ engine: item.id })
                }
              }}>
              {resolveEngineLabel(item.id, engines, { short: true })}
            </button>
          ))}
        </div>
        {openContinuationCasting && <button type="button" className="lv-subtle"
          ref={el => { if (focusReturnRef) focusReturnRef.current = el }}
          disabled={editLocked}
          onClick={() => openContinuationCasting({
            mode,
            purpose: 'adjust',
            roleId: mode === 'reading' ? '__reading__' : null,
          })}>
          <Icon name="Users" size={14}/>{" " + (mode === 'reading' ? t('朗读音色') : t('配音阵容'))}
        </button>}
      </div>
      {mode === 'multi' && roleDraftCount > 0 && <small className="lv-muted">
        {t('已调整 {count} 个角色音色（确认后生效）', { count: roleDraftCount })}
      </small>}
      {mode === 'reading' && hasReadingDraft && <small className="lv-muted">
        {t('朗读音色已调整（确认后生效）')}
      </small>}
    </div>

    {mode === 'multi' && hasScript && <div className="lv-field-group">
      <span className="lv-field-label">{t('剧本')}</span>
      <div className="lv-seg-group" role="group" aria-label={t('剧本选项')}>
        <button type="button" className="lv-seg-btn" aria-pressed={scriptChoice === 'keep'}
          disabled={editLocked} onClick={() => patch({ scriptChoice: 'keep' })}>{t('沿用现有剧本')}</button>
        <button type="button" className="lv-seg-btn" aria-pressed={scriptChoice === 'recast'}
          disabled={editLocked} onClick={() => patch({ scriptChoice: 'recast' })}>{t('重新编剧后核对')}</button>
      </div>
      {scriptChoice === 'recast' && <small className="lv-muted">
        {hasOldAudio
          ? (hasManualEdits
              ? t('本章有手改或锁定台词，重编后会提示你先对比；采用新剧本时清理旧音频。')
              : t('重编完成后将提示确认采用新剧本，确认后清理旧音频并开始合成。'))
          : (hasManualEdits
              ? t('本章有手改或锁定台词，重编后会提示你先对比后再采用。')
              : t('重编后先核对新剧本'))}
      </small>}
    </div>}

    {effectiveScriptChoice === 'keep' && <div className="lv-field-group">
      <span className="lv-field-label">{t('音频')}</span>
      <div className="lv-seg-group" role="group" aria-label={t('音频选项')}>
        <button type="button" className="lv-seg-btn" aria-pressed={effectiveAudioChoice === 'diff'}
          disabled={editLocked} onClick={() => patch({ audioChoice: 'diff' })}>{t('复用相同音频、生成差异')}</button>
        <button type="button" className="lv-seg-btn" aria-pressed={effectiveAudioChoice === 'all'}
          disabled={editLocked} onClick={() => patch({ audioChoice: 'all' })}>{t('重新生成全部音频')}</button>
      </div>
      {effectiveAudioChoice === 'all' && hasOldAudio && <small className="lv-muted">{t('清理现有旧音频后整章重新生成，避免新旧版本混淆。')}</small>}
    </div>}

    <div className="lv-field-group">
      <span className="lv-field-label">{t('收听')}</span>
      {(() => {
        const useReplacementListenLabels = isStateB || isStateC || !hasOldAudio
        return <div className="lv-seg-group" role="group" aria-label={t('收听选项')}>
          <button type="button" className="lv-seg-btn" aria-pressed={listenChoice === 'newWhenReady'}
            disabled={editLocked} onClick={() => patch({ listenChoice: 'newWhenReady' })}>
            {useReplacementListenLabels ? t('新音频就绪后自动播放') : t('新版可听后开始收听')}
          </button>
          <button type="button" className="lv-seg-btn" aria-pressed={listenChoice === 'background'}
            disabled={editLocked} onClick={() => patch({ listenChoice: 'background' })}>
            {useReplacementListenLabels ? t('稍后手动播放') : t('继续当前音频、后台制作')}
          </button>
        </div>
      })()}
      {isStateC && hasOldAudio && <small className="lv-muted">{t('候选生成期间可继续收听当前音频；采用新剧本后，按此处选择播放。')}</small>}
    </div>

    {submitError && <small className="lv-error" role="alert">{displayText(submitError)}</small>}

    <footer className="lv-redo-foot">
      <button type="button" className="lv-subtle" disabled={submitting} onClick={discard ?? close}>{t('取消重做')}</button>
      <button type="button" className="lv-primary" disabled={submitting || opActive || isAwaiting || phase === 'submitting'} onClick={() => void handleSubmit()}>
        {submitting || phase === 'submitting'
          ? t('正在准备…')
          : isUnknown
            ? t('查询结果并重试')
            : isReviewPending
              ? t('继续核对音色')
              : isStateB
                ? (hasOldAudio ? t('清理旧音频并重做') : t('重新生成全部音频'))
                : t('按此方案继续')}
      </button>
    </footer>
  </div>
}
