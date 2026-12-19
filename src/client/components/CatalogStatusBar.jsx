import React from 'react'
import { deferText, displayText, translate as t } from '../i18n/locale.mjs'

export function CatalogStatusBar({ meta, loading, error, voices = [], onRefresh, onOpenSettings }) {
  if (!loading && !error && (!meta?.dynamicSupported || meta.dynamicStatus === 'skipped_no_key')) {
    return null
  }

  const list = Array.isArray(voices) ? voices : []
  const own = list.filter(v => ['personal', 'cloned', 'designed'].includes(v?.group) || v?.owner === 'mine').length
  const warn = Boolean(error || meta?.stale || meta?.unsynced || !list.length || meta?.dynamicStatus !== 'ok' || meta?.truncated)

  let text
  if (loading) {
    text = t('正在同步音色列表…')
  } else if (error) {
    text = displayText(error)
  } else if (meta?.unsynced) {
    text = t('音色列表尚未同步到最新配置')
  } else if (meta?.stale) {
    text = t('当前显示缓存音色，建议点击刷新获取最新目录')
  } else if (!list.length) {
    text = t('暂无可用音色')
  } else if (meta?.dynamicStatus === 'fallback_static') {
    text = t('云端目录读取失败，暂显示 {n} 个预置音色', { n: list.length })
  } else if (meta?.dynamicStatus !== 'ok' || meta?.truncated) {
    text = t('已加载 {n} 个音色（部分分组或分页未完全展开）', { n: list.length })
  } else if (own > 0) {
    text = t('已同步 {n} 个音色（含 {own} 个自有音色）', { n: list.length, own })
  } else {
    text = t('已同步 {n} 个音色', { n: list.length })
  }

  const extraDetail = !error && meta?.errorMessage ? String(meta.errorMessage).trim() : ''

  return <div role="status" className={'lv-catalog-status ' + (warn ? 'is-warn' : 'is-ok')}>
    <span className="lv-catalog-status-text">
      {text}{extraDetail ? ` · ${extraDetail}` : ''}
    </span>
    <span className="lv-catalog-status-actions">
      {onRefresh && !loading && (
        <button type="button" className="lv-subtle" onClick={() => onRefresh()}>
          {t('刷新音色')}
        </button>
      )}
      {onOpenSettings && (error || !list.length) && (
        <button type="button" className="lv-subtle" onClick={() => onOpenSettings()}>
          {t('去设置')}
        </button>
      )}
    </span>
  </div>
}
