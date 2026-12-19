import React, { useMemo, useState } from 'react'
import { translate as t } from '../i18n/locale.mjs'
import { filterCustomVoices } from '../sheets/customEngineHelpers.mjs'

export { filterCustomVoices }

const LANG_FILTERS = [
  ['all', '全部'],
  ['Chinese', '中文'],
  ['English', '英语'],
  ['Japanese', '日语'],
  ['Spanish', '西班牙语'],
]

function optionLabel(voice) {
  const name = String(voice?.name ?? '').trim()
  const id = String(voice?.id ?? '').trim()
  if (!name || name === id) return id
  return name.includes(id) ? name : `${name} (${id})`
}

export function CustomVoicePicker({
  voices = [],
  value = '',
  onChange,
  ariaLabel,
  placeholder,
  disabled = false,
}) {
  const [query, setQuery] = useState('')
  const [language, setLanguage] = useState('all')
  const { count, groups } = useMemo(
    () => filterCustomVoices(voices, value, query, language),
    [voices, value, query, language],
  )
  const showFilters = (voices?.length ?? 0) > 8 || Boolean(query) || language !== 'all'
  const hasSelectedInList = Boolean(value) && (voices ?? []).some(v => v?.id === value)

  return <div className="lv-custom-picker">
    {showFilters && (
      <div className="lv-custom-picker-filters">
        <div className="lv-custom-picker-search">
          <input
            type="search"
            value={query}
            placeholder={t('搜索音色')}
            aria-label={t('搜索音色')}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => {
              if (!e.nativeEvent?.isComposing && e.key === 'Escape' && query) {
                e.preventDefault()
                e.stopPropagation()
                setQuery('')
              }
            }}
          />
          <small aria-live="polite">{t('{n} 个匹配', { n: count })}</small>
        </div>
        <div className="lv-custom-picker-langs" role="group" aria-label={t('语种筛选')}>
          {LANG_FILTERS.map(([code, label]) => (
            <button
              type="button"
              key={code}
              className="lv-chip"
              aria-pressed={language === code}
              onClick={() => setLanguage(code)}
            >
              {t(label)}
            </button>
          ))}
        </div>
      </div>
    )}
    <select
      aria-label={ariaLabel || t('默认音色')}
      value={value}
      disabled={disabled}
      onChange={e => onChange?.(e.target.value)}
    >
      {placeholder && <option value="">{placeholder}</option>}
      {value && !hasSelectedInList && <option value={value}>{value}</option>}
      {groups.map(g => (
        <optgroup key={g.key} label={t(g.label)}>
          {g.list.map(v => (
            <option key={v.id} value={v.id}>{optionLabel(v)}</option>
          ))}
        </optgroup>
      ))}
    </select>
  </div>
}
