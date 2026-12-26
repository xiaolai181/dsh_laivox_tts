import { translate as t } from '../i18n/locale.mjs'
import React from 'react'
import { Icon } from '../components/Icon.jsx'
import { hasManualScriptEdits } from '../workbench/recastPolicy.mjs'
import { hasChapterAnyOldAudio } from '../workbench/productionContinuation.mjs'

export function CandidateReadyBar({ chapter, busy, demotePrimary = false, reviewPending = false, onAdopt, onCompare, onDiscard }) {
  const summary = chapter?.editorialCandidateSummary
  if (!summary) return null
  const stats = summary.stats ?? {}
  const structCount = (stats.added ?? 0) + (stats.removed ?? 0) + (stats.splitMerged ?? 0) + (stats.roleChanged ?? 0) + (stats.textChanged ?? 0)
  const actingCount = Number.isSafeInteger(stats.actingChanged) ? stats.actingChanged : 0
  const totalCount = Number.isSafeInteger(stats.diffCount) ? stats.diffCount : (structCount + actingCount)
  const titleText = structCount > 0 && actingCount > 0
    ? t('新剧本已就绪 · 结构改动 {struct} 处 · 演播微调 {acting} 处', { struct: structCount, acting: actingCount })
    : (actingCount > 0 && structCount === 0
      ? t('新剧本已就绪 · 演播微调 {acting} 处', { acting: actingCount })
      : t('新剧本已就绪 · 改动 {count} 处', { count: totalCount }))
  const hasManual = hasManualScriptEdits(chapter?.editorial)
  const hasOldAudio = hasChapterAnyOldAudio(chapter)
  const versionId = summary.versionId ?? null
  const hintText = hasOldAudio
    ? (hasManual
        ? t('本章有手改或锁定台词，建议先对比；采用后将清理本章旧音频。')
        : t('采用后将清理本章现有旧音频，正文、角色、批注与书签保留。'))
    : (hasManual ? t('本章有手改或锁定台词，建议先对比') : '')

  return <section className="lv-script-ready lv-candidate-ready" role="region" aria-label={t('新剧本已就绪')}>
    <div className="lv-script-ready-main">
      <div className="lv-script-ready-info">
        <div className="lv-script-ready-title">
          <Icon name="Check" size={16}/>
          <strong>{titleText}</strong>
        </div>
        {hintText && <small className="lv-script-ready-hint">{hintText}</small>}
      </div>
      <div className="lv-script-ready-actions">
        <button type="button" className={demotePrimary ? 'lv-subtle' : 'lv-primary'} disabled={busy} onClick={() => onAdopt?.(versionId)}>
          {reviewPending ? t('继续核对音色') : (hasOldAudio ? t('采用并重做音频') : t('采用并制作音频'))}
        </button>
        <button type="button" className="lv-subtle" disabled={busy} onClick={() => onCompare?.()}>{t('去编导台对比')}</button>
        <button type="button" className="lv-subtle" disabled={busy} onClick={() => onDiscard?.(versionId)}>{t('放弃')}</button>
      </div>
    </div>
  </section>
}
