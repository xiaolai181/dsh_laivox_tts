import React, { useEffect, useState } from 'react'
import { getLanguage, translate as t } from '../i18n/locale.mjs'
import { describeAnnouncement } from '../announcements/format.mjs'

export function AnnouncementBanner({ announcements, hasOtherBanner = false, onMore }) {
  const [collapsed, setCollapsed] = useState(false)
  const active = (announcements?.visible ?? []).filter(entry => !entry.dismissed)
  const primary = active[0] ?? null

  useEffect(() => {
    setCollapsed(false)
  }, [primary?.item?.id, primary?.phase])

  if (!primary) return null
  if (hasOtherBanner && primary.level === 'info') return null

  const locale = getLanguage()
  const copy = describeAnnouncement(primary, locale, announcements?.now ?? Date.now())
  const critical = primary.level === 'critical'
  const isCollapsed = critical && collapsed
  const moreCount = active.length - 1
  const hasActions = Boolean((primary.item.link && copy.linkLabel) || moreCount > 0 || !critical)

  return <div className={`lv-announce is-${primary.level}${isCollapsed ? ' is-collapsed' : ''}`} role={critical ? 'alert' : 'status'}>
    <div className="lv-announce-head">
      {isCollapsed ? (
        <span className="lv-announce-text lv-announce-oneline">{copy.headline ?? copy.body}</span>
      ) : (
        <span className="lv-announce-text">
          {copy.headline && <span className="lv-announce-headline">{copy.headline}</span>}
          <span className="lv-announce-body">{copy.body}</span>
        </span>
      )}
      {critical && <button type="button" className="lv-announce-toggle" aria-expanded={!isCollapsed} onClick={() => setCollapsed(value => !value)}>
        {isCollapsed ? t('展开') : t('收起')}
      </button>}
    </div>
    {!isCollapsed && hasActions && <div className="lv-announce-actions">
      {primary.item.link && copy.linkLabel && (
        <a className="lv-announce-link" href={primary.item.link.url} target="_blank" rel="noopener noreferrer">{copy.linkLabel}</a>
      )}
      {moreCount > 0 && (
        <button type="button" className="lv-announce-btn" onClick={onMore}>{t('还有 {count} 条', { count: moreCount })}</button>
      )}
      {!critical && (
        <button type="button" className="lv-announce-btn lv-announce-dismiss" onClick={() => announcements.dismiss(primary)}>{t('知道了')}</button>
      )}
    </div>}
  </div>
}
