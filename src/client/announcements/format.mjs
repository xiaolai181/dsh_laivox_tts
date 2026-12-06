import { translate as t } from '../i18n/locale.mjs'

const INTL_LOCALE = { 'zh-CN': 'zh-CN', 'zh-Hant': 'zh-TW', en: 'en' }
const DATE_TIME = { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }

export function pickAnnouncementText(text, locale) {
  if (!text) return ''
  if (locale === 'en') return text.en
  if (locale === 'zh-Hant') return text.zh_hant || text.zh
  return text.zh
}

export function formatAnnouncementRange(start, end, locale) {
  try {
    return new Intl.DateTimeFormat(INTL_LOCALE[locale] || 'zh-CN', DATE_TIME).formatRange(start, end)
  } catch {
    return `${new Date(start).toLocaleString()} – ${new Date(end).toLocaleString()}`
  }
}

export function formatAnnouncementEnd(end, now, locale) {
  const sameDay = new Date(end).toDateString() === new Date(now).toDateString()
  const opts = sameDay ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } : DATE_TIME
  try {
    return new Intl.DateTimeFormat(INTL_LOCALE[locale] || 'zh-CN', opts).format(end)
  } catch {
    return new Date(end).toLocaleString()
  }
}

export function describeAnnouncement(entry, locale, now) {
  const { item, phase } = entry
  let headline = null
  if (item.window) {
    headline = phase === 'ongoing'
      ? t('维护中，预计 {end} 恢复', { end: formatAnnouncementEnd(item.window.end, now, locale) })
      : t('{range} 维护', { range: formatAnnouncementRange(item.window.start, item.window.end, locale) })
  }
  return {
    headline,
    body: pickAnnouncementText(item.text, locale),
    linkLabel: item.link ? pickAnnouncementText(item.link.label, locale) : null,
  }
}
