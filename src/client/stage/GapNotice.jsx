import { translate as t } from '../i18n/locale.mjs'
import React from 'react'
import { explain } from '../api.mjs'

export function GapNotice({ chapter, part, listenFrom, onRetryPart }) {
  if (!part || part.ready) return null
  const operation = chapter?.operation
  const active = operation && ['queued', 'running', 'paused'].includes(operation.state) ? operation : null
  const act = () => (onRetryPart ? onRetryPart(part, operation) : listenFrom?.(part.start))
  if (active && (active.state === 'running' || active.state === 'queued')) {
    return <span className="lv-gap-notice" role="status"><i className="lv-gap-spin" aria-hidden="true"/>{t("正在合成这一段，好了自动播放")}</span>
  }
  const errNote = part.error ? explain(part.error) : ''
  if (operation?.state === 'partial' || errNote) {
    return <span className="lv-gap-notice" role="status">
      {errNote && <span>{t('此段暂未合成（{reason}）', { reason: errNote })}</span>}
      {(onRetryPart || listenFrom) && <button type="button" className="lv-gap-action" onClick={act}>{t('重试或补完这一段')}</button>}
    </span>
  }
  if (active?.state === 'paused') {
    return <button type="button" className="lv-gap-action" onClick={act}>{t("继续制作并从这里听")}</button>
  }
  return <button type="button" className="lv-gap-action" onClick={act}>{t("从这里继续合成")}</button>
}
