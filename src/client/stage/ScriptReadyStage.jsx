import { translate as t } from '../i18n/locale.mjs'
import React from 'react'
import { Icon } from '../components/Icon.jsx'
import { explain } from '../api.mjs'

export function ScriptReadyStage({ chapter, phase, castReviewState, busy, demotePrimary = false, onContinueReview, onStartSynth, onRetryReview, onOpenRedo }) {
  const isReview = phase === 'review_pending'
  const reviewOpen = Boolean(castReviewState?.open && castReviewState?.chapterId === chapter?.id)
  const reviewError = castReviewState?.chapterId === chapter?.id && castReviewState?.error ? castReviewState.error : null
  const unconfirmedRoles = Array.isArray(castReviewState?.review?.roles)
    ? castReviewState.review.roles.filter(r => !r.confirmed)
    : []
  const roleCount = unconfirmedRoles.length
  const allReliableNew = roleCount > 0 && unconfirmedRoles.every(r => r.roleOrigin === 'new')

  const headline = reviewError
    ? t('剧本已就绪，核对配音阵容加载失败')
    : isReview
      ? (roleCount > 0
          ? (allReliableNew
              ? t('剧本已就绪 · 待核对 {count} 位新角色', { count: roleCount })
              : t('剧本已就绪 · 待核对 {count} 位角色音色', { count: roleCount }))
          : t('剧本已就绪 · 待核对角色音色'))
      : t('剧本已就绪 · 可确认合成额度')

  return <section className="lv-script-ready" aria-label={t('制作阶段')}>
    <div className="lv-script-ready-main">
      <div className="lv-script-ready-info">
        <div className="lv-script-ready-title">
          <Icon name="Check" size={16}/>
          <strong>{headline}</strong>
        </div>
        <ol className="lv-live-steps lv-script-ready-steps" aria-label={t('制作步骤')}>
          <li className="lv-live-step" data-done="true">
            <span className="lv-live-step-mark" aria-hidden="true">✓</span>
            <span>{t('编剧完成')}</span>
          </li>
          <li className="lv-live-step" data-active={isReview || undefined} data-done={!isReview || undefined}>
            <span className="lv-live-step-mark" aria-hidden="true">{!isReview ? '✓' : '2'}</span>
            <span>{t('核对音色')}</span>
          </li>
          <li className="lv-live-step" data-active={!isReview || undefined}>
            <span className="lv-live-step-mark" aria-hidden="true">3</span>
            <span>{t('合成')}</span>
          </li>
        </ol>
      </div>
      <div className="lv-script-ready-actions">
        {reviewError ? (
          <button type="button" className={demotePrimary ? 'lv-subtle' : 'lv-primary'} disabled={busy} onClick={onRetryReview}>{t('重试核对')}</button>
        ) : isReview ? (
          reviewOpen
            ? <span className="lv-script-ready-hint">{t('请在右侧核对配音阵容并开始合成')}</span>
            : <button type="button" className={demotePrimary ? 'lv-subtle' : 'lv-primary'} disabled={busy} onClick={onContinueReview}>{t('继续核对音色')}</button>
        ) : (
          <button type="button" className={demotePrimary ? 'lv-subtle' : 'lv-primary'} disabled={busy} onClick={onStartSynth}>{t('确认合成额度')}</button>
        )}
        {onOpenRedo && <button type="button" className="lv-subtle" disabled={busy} onClick={onOpenRedo}>{t('重新制作')}</button>}
      </div>
    </div>
    {reviewError && <small className="lv-script-ready-error" role="alert">{explain(reviewError)}</small>}
  </section>
}
