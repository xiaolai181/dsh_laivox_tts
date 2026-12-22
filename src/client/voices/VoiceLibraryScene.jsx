import React, { useEffect, useMemo, useRef, useState } from 'react'
import { explain, get, getAudio, post, previewCustomAudio, url } from '../api.mjs'
import { Icon } from '../components/Icon.jsx'
import { Popover } from '../components/Popover.jsx'
import { CatalogStatusBar } from '../components/CatalogStatusBar.jsx'
import { useVoiceDirectory } from '../editorial/VoicePicker.jsx'
import { deferText, displayText, translate as t } from '../i18n/locale.mjs'
import { roleDisplayName } from '../i18n/display.mjs'
import { previewChannel } from '../player/previewChannel.mjs'
import { isCustomEngineId } from '../../domain/engine-caps.mjs'
import { getCustomProviderManifest, normalizeSupportedTargetLanguage } from '../../domain/custom-providers.mjs'
import { sortEnginesLaiVoxFirst } from '../../domain/role-voice-resolve.mjs'
import { hasKnownSynthQuotaBlock } from '../workbench/laivoxCapabilities.mjs'
import { notePackOpened } from '../workbench/packLink.mjs'

function genderBucket(raw) {
  if (['female', '女'].includes(raw)) return 'female'
  if (['male', '男'].includes(raw)) return 'male'
  return 'unknown'
}

function genderLabel(raw) {
  const bucket = genderBucket(raw)
  return bucket === 'female' ? t('女声') : bucket === 'male' ? t('男声') : t('未标注')
}

function isMineVoice(voice) {
  return voice?.owner === 'mine' || ['personal', 'cloned', 'designed'].includes(voice?.group)
}

function matchesCustomLang(voice, language) {
  if (!language) return true
  const langs = Array.isArray(voice?.supportedLanguages) && voice.supportedLanguages.length
    ? voice.supportedLanguages
    : voice?.language
      ? [voice.language]
      : []
  if (langs.length === 0) return true
  return langs.map(normalizeSupportedTargetLanguage).includes(language)
}

const EDGE_VOICE_DOWN = new Set(['EDGE_UNAVAILABLE', 'EDGE_EMPTY_AUDIO', 'EDGE_INVALID_VOICE', 'VOICE_PREVIEW_NOT_FOUND'])

export function VoiceLibraryScene({ w, openSettings, onTryQuick }) {
  const rawEngineItems = Array.isArray(w.engines) && w.engines.length
    ? w.engines
    : [{ id: 'edge', label: 'Edge 在线语音', kind: 'builtin' }, { id: 'laivox', label: 'LaiVox 音色', kind: 'builtin' }]
  const engineItems = useMemo(() => sortEnginesLaiVoxFirst(rawEngineItems), [w.engines])
  const [engine, setEngine] = useState(() => (w.options?.engine && engineItems.some(e => e.id === w.options.engine))
    ? w.options.engine
    : (engineItems[0]?.id || 'laivox'))
  const [query, setQuery] = useState('')
  const [gender, setGender] = useState('')
  const [age, setAge] = useState('')
  const [language, setLanguage] = useState('')
  const [onlyFavorites, setOnlyFavorites] = useState(false)
  const [customText, setCustomText] = useState('')
  const [playingId, setPlayingId] = useState('')
  const [savingDefaultId, setSavingDefaultId] = useState('')
  const [applyingRoleKey, setApplyingRoleKey] = useState('')
  const [rowError, setRowError] = useState({ id: '', message: '' })
  const alive = useRef(true)
  const run = useRef(0)

  const directory = useVoiceDirectory(engine)
  const isCustom = isCustomEngineId(engine)
  const activeManifest = engineItems.find(item => item.id === engine) ?? null
  const customProfile = isCustom
    ? (w.settings?.values?.customEngines ?? []).find(item => 'custom:' + item.id === engine) ?? null
    : null
  const customPm = customProfile ? getCustomProviderManifest(customProfile.provider) : null
  const supportsCustomPreview = Boolean(activeManifest?.capabilities?.supportsCustomPreview ?? (engine === 'edge' || isCustom))
  const keyMissing = (engine === 'laivox' && w.keyInfo?.configured === false)
    || (isCustom && Boolean(customPm?.requiresKey) && !customProfile?.hasKey && activeManifest?.configured === false)
  const favoriteSet = useMemo(() => new Set(w.favoriteVoices ?? []), [w.favoriteVoices])
  const currentDefault = w.settings?.values?.laivoxNarratorDefault
  const customDefaultVoice = customProfile ? (customProfile.extra?.defaultVoice || customPm?.defaultVoice || '') : ''

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      run.current++
      previewChannel()?.cancelPrefix('voicelib:')
    }
  }, [])

  useEffect(() => {
    run.current++
    previewChannel()?.cancelPrefix('voicelib:')
    setPlayingId('')
    setRowError({ id: '', message: '' })
    setAge('')
    setLanguage('')
  }, [engine])

  const ages = useMemo(() => {
    const list = new Set()
    for (const item of directory.voices ?? []) {
      const value = item.age_group ?? item.age
      if (value) list.add(value)
    }
    return [...list]
  }, [directory.voices])

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase()
    return (directory.voices ?? []).filter(voice => {
      if (term && !String(voice.name ?? voice.id).toLowerCase().includes(term) && !String(voice.id).toLowerCase().includes(term)) return false
      if (gender && genderBucket(voice.gender) !== gender) return false
      if (age && (voice.age_group ?? voice.age) !== age) return false
      if (isCustom && !matchesCustomLang(voice, language)) return false
      if (onlyFavorites && !favoriteSet.has(`${engine}:${voice.id}`)) return false
      return true
    })
  }, [directory.voices, query, gender, age, language, onlyFavorites, favoriteSet, engine, isCustom])

  const hasCustomGroups = isCustom
    && filtered.some(isMineVoice)
    && filtered.some(v => !isMineVoice(v))

  async function playPreview(voice, allowSynthesize = false) {
    const channel = previewChannel()
    if (!channel) return
    const key = `voicelib:${engine}:${voice.id}`
    if (!allowSynthesize && (playingId === voice.id || channel.currentKey() === key)) {
      run.current++
      channel.stop()
      setPlayingId('')
      return
    }
    const mine = ++run.current
    const snippet = customText.trim()
    setRowError({ id: '', message: '' })
    setPlayingId(voice.id)
    try {
      await channel.play(key, [async signal => {
        if (supportsCustomPreview && snippet) {
          if (isCustom && !allowSynthesize) throw new Error('CONFIRMATION_REQUIRED')
          return previewCustomAudio({ engine, voice: voice.id, text: snippet }, signal, { confirmed: true })
        }
        if (allowSynthesize && isCustom) {
          return previewCustomAudio({ engine, voice: voice.id, text: '你好，这是语音试听样本。' }, signal, { confirmed: true })
        }
        return getAudio(engine, voice.id, signal)
      }])
      if (alive.current && run.current === mine) setPlayingId('')
    } catch (error) {
      if (!alive.current || run.current !== mine) return
      setPlayingId('')
      if ((error?.message === 'VOICE_SAMPLE_UNAVAILABLE' || error?.message === 'CONFIRMATION_REQUIRED') && isCustom && !allowSynthesize && typeof w.decide === 'function') {
        const answer = await w.decide({
          title: deferText(() => t('试听该音色？')),
          text: deferText(() => t('该音色暂无官方样音，是否使用当前配置的接口实时合成试听一句？（将按平台规则计费）')),
          choices: [['allow', deferText(() => t('继续试听'))], [null, deferText(() => t('取消'))]],
        })
        if (answer === 'allow' && alive.current) {
          await playPreview(voice, true)
        }
        return
      }
      const msg = engine === 'edge' && EDGE_VOICE_DOWN.has(error?.message)
        ? deferText(() => t('该在线音色暂不可用'))
        : deferText(() => explain(error))
      setRowError({ id: voice.id, message: msg })
    }
  }

  async function setAsDefaultNarrator(voice) {
    const account = w.keyInfo?.account
    if (!account) {
      w.flashNotice?.(deferText(() => t('尚未获取到 LaiVox 账号信息，请先在设置中确认连接状态')))
      return
    }
    const ok = await w.saveSetting?.({
      laivoxNarratorDefault: {
        account,
        voiceId: voice.id,
      },
    })
    if (ok) w.flashNotice(deferText(() => t('已将「{name}」设为默认旁白音色', { name: voice.name || voice.id })))
  }

  async function setAsDefaultCustomVoice(voice) {
    if (!customProfile || savingDefaultId) return
    setSavingDefaultId(voice.id)
    try {
      const nextProfile = {
        ...customProfile,
        extra: {
          ...(customProfile.extra ?? {}),
          defaultVoice: voice.id,
        },
      }
      const latest = await get('settings')
      const res = await post('custom-engines/save', {
        expectedRevision: latest?.revision,
        profile: nextProfile,
        skipProbe: true,
      })
      await w.adoptSettings?.(res?.settings)
      await w.reloadEngines?.()
      w.flashNotice?.(deferText(() => t('已将「{name}」设为默认音色', { name: voice.name || voice.id })))
    } catch (error) {
      w.flashNotice?.(deferText(() => explain(error)))
    } finally {
      if (alive.current) setSavingDefaultId('')
    }
  }

  async function applyVoiceToBookRole(voice, role) {
    if (!w.chapter?.book || !w.saveRoleVoice || applyingRoleKey) return
    const key = `${voice.id}:${role.id}`
    setApplyingRoleKey(key)
    try {
      await w.saveRoleVoice(role.id, engine, voice.id, { override: { engine, voiceId: voice.id } })
      w.flashNotice?.(deferText(() => t('已将「{voice}」应用到《{book}》的「{role}」', {
        voice: voice.name || voice.id,
        book: w.chapter.bookTitle || '',
        role: roleDisplayName(role),
      })))
    } catch (error) {
      w.flashNotice?.(deferText(() => explain(error)))
    } finally {
      if (alive.current) setApplyingRoleKey('')
    }
  }

const AGE_LABELS = { child: '儿童', teen: '少年', young: '青年', adult: '成年', middle: '中年', elder: '老年' }
const ageLabel = value => AGE_LABELS[value] ? t(AGE_LABELS[value]) : value

  function renderVoiceCard(voice) {
    const fav = favoriteSet.has(`${engine}:${voice.id}`)
    const isPlaying = playingId === voice.id
    const isDefault = engine === 'laivox'
      ? (currentDefault?.voiceId === voice.id && (!currentDefault?.account || currentDefault.account === w.keyInfo?.account))
      : (isCustom && customDefaultVoice === voice.id)
    const err = rowError.id === voice.id ? rowError.message : ''
    return <article key={voice.id} className="lv-voice-card" data-locked={voice.usable === false || undefined}>
      <div className="lv-voice-card-head">
        <div>
          <strong>{voice.name || voice.id}</strong>
          <div className="lv-voice-tags">
            <small>{genderLabel(voice.gender)}</small>
            {(voice.age_group ?? voice.age) && <small>· {ageLabel(voice.age_group ?? voice.age)}</small>}
            {voice.language && <small>· {voice.language}</small>}
            {isMineVoice(voice) && <small>· {t('我的音色')}</small>}
            {voice.note && <small>· {voice.note}</small>}
            {isDefault && <small className="lv-voice-badge">{engine === 'laivox' ? t('默认旁白') : t('当前默认')}</small>}
          </div>
        </div>
        <button type="button" className="lv-subtle" aria-pressed={fav}
          aria-label={fav ? t('取消收藏 {name}', { name: voice.name || voice.id }) : t('收藏 {name}', { name: voice.name || voice.id })}
          onClick={() => void w.toggleFavoriteVoice?.(engine, voice.id)}>
          <Icon name="Star"/>
        </button>
      </div>
      {err && <small role="alert" className="lv-error">{displayText(err)}</small>}
      {voice.usable === false && <small className="lv-muted">{t('当前账号状态下暂不可用于合成')}</small>}
      <div className="lv-inline">
        <button type="button" className="lv-subtle" onClick={() => void playPreview(voice)}>
          <Icon name={isPlaying ? 'Square' : 'Play'}/>{" " + (isPlaying ? t('停止') : t('试听'))}
        </button>
        {onTryQuick && voice.usable !== false && (
          <button type="button" className="lv-subtle" onClick={() => onTryQuick(engine, voice.id)}>
            {t('在快速配音中试用')}
          </button>
        )}
        {engine === 'laivox' && voice.usable !== false && !isDefault && (
          <button type="button" className="lv-subtle" disabled={!w.keyInfo?.account} onClick={() => void setAsDefaultNarrator(voice)}>
            {t('设为默认旁白')}
          </button>
        )}
        {isCustom && customProfile && !isDefault && (
          <button type="button" className="lv-subtle" disabled={savingDefaultId === voice.id} onClick={() => void setAsDefaultCustomVoice(voice)}>
            {savingDefaultId === voice.id ? t('保存中…') : t('设为默认音色')}
          </button>
        )}
        {w.chapter?.book && voice.usable !== false && !keyMissing && (() => {
          const bookRoles = Array.isArray(w.chapter.roles) && w.chapter.roles.length
            ? w.chapter.roles
            : [{ id: 'narrator', name: '旁白' }]
          const orderedRoles = [
            ...bookRoles.filter(r => r.id === 'narrator'),
            ...bookRoles.filter(r => r.id !== 'narrator'),
          ]
          return <Popover label={t('应用到当前书')} trigger={t('应用到当前书')} className="lv-subtle" placement="bottom-start">
            {close => <div className="lv-menu">
              {orderedRoles.map(role => (
                <button key={role.id} type="button" disabled={Boolean(applyingRoleKey)} onClick={() => { close(); void applyVoiceToBookRole(voice, role) }}>
                  {role.id === 'narrator' ? t('设为本书旁白') : roleDisplayName(role)}
                </button>
              ))}
            </div>}
          </Popover>
        })()}
      </div>
    </article>
  }

  return <section className="lv-voices" aria-label={t('音色库')}>
    <header className="lv-heading">
      <div>
        <h1>{t('音色库')}</h1>
        <small className="lv-quick-sub">{t('试听、收藏常用音色，或设置默认旁白。')}</small>
      </div>
      <div className="lv-inline">
        <div className="lv-segmented lv-voice-engines" role="tablist" aria-label={t('音色库分区')}>
          {engineItems.map(item => <button key={item.id} role="tab" aria-selected={engine === item.id} onClick={() => setEngine(item.id)}
            ref={node => { if (engine === item.id) node?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' }) }}>
            {item.id === 'edge' ? t('Edge 在线语音') : item.id === 'laivox' ? t('LaiVox 音色') : (item.label || item.id)}
            {item.id === 'laivox' && <span className="lv-badge-rec">{t('推荐')}</span>}
          </button>)}
        </div>
        <button type="button" className="lv-subtle" onClick={() => openSettings?.('custom-engines')}>
          <Icon name="Plus" size={14}/>{" " + t('添加第三方平台')}
        </button>
        <button type="button" onClick={() => {
          directory.refresh()
          if (engine === 'laivox') void w.refreshLaivoxVoices?.({ silent: false })
        }}><Icon name="RefreshCw"/>{" " + t('刷新目录')}</button>
        {isCustom && (
          <button type="button" className="lv-subtle" onClick={() => openSettings?.('custom-engines')}>
            <Icon name="Settings" size={14}/>{" " + t('去设置')}
          </button>
        )}
      </div>
    </header>

    <div className="lv-voices-toolbar">
      <input aria-label={t('搜索音色')} value={query} onChange={event => setQuery(event.target.value)} placeholder={t('按名称搜索')}/>
      <select aria-label={t('性别')} value={gender} onChange={event => setGender(event.target.value)}>
        <option value="">{t('全部性别')}</option>
        <option value="female">{t('女声')}</option>
        <option value="male">{t('男声')}</option>
        <option value="unknown">{t('未标注')}</option>
      </select>
      {ages.length > 0 && (
        <select aria-label={t('年龄')} value={age} onChange={event => setAge(event.target.value)}>
          <option value="">{t('全部年龄')}</option>
          {ages.map(item => <option key={item} value={item}>{ageLabel(item)}</option>)}
        </select>
      )}
      {isCustom && (
        <select aria-label={t('语种')} value={language} onChange={event => setLanguage(event.target.value)}>
          <option value="">{t('全部语种')}</option>
          <option value="Chinese">{t('中文')}</option>
          <option value="English">{t('英语')}</option>
          <option value="Japanese">{t('日语')}</option>
          <option value="Spanish">{t('西班牙语')}</option>
        </select>
      )}
      <button type="button" className="lv-chip" aria-pressed={onlyFavorites} onClick={() => setOnlyFavorites(!onlyFavorites)}>
        <Icon name="Star"/>{" " + t('仅看收藏')}
      </button>
    </div>

    {engine === 'laivox' && hasKnownSynthQuotaBlock(w.keyInfo) && (
      <div className="lv-quick-notice lv-commercial-pitch" role="status">
        <span>{t('当前可试听 LaiVox 拟人音色；用于章节合成需开通朗读时长包（¥5 起）或会员。')}</span>
        {(w.packLink || w.keyInfo?.packPage) && w.keyInfo?.capabilities?.features?.pack !== false && (
          <a className="lv-primary" href={w.packLink || w.keyInfo.packPage} target="_blank" rel="noopener noreferrer"
            onPointerEnter={() => void w.preparePackLink?.()} onFocus={() => void w.preparePackLink?.()} onClick={() => notePackOpened()}>
            {t('购买朗读时长包（¥5 起）↗')}
          </a>
        )}
      </div>
    )}

    {isCustom && !keyMissing && (
      <CatalogStatusBar
        meta={directory.meta}
        loading={directory.loading}
        error={directory.problem}
        voices={directory.voices ?? []}
        onRefresh={directory.refresh}
        onOpenSettings={() => openSettings?.('custom-engines')}
      />
    )}

    {supportsCustomPreview && (
      <div className="lv-voices-custom">
        <label>
          <span>{t('自定义试听短句（最多 80 字）')}</span>
          <input value={customText} maxLength={80} onChange={event => setCustomText(event.target.value)}
            placeholder={t('输入自定义短句后点「试听」，留空则播放默认样音')}/>
        </label>
        <small>{[...customText].length} / 80</small>
      </div>
    )}

    {keyMissing ? (
      <div className="lv-quick-notice" role="status">
        <span>{engine === 'laivox'
          ? t('尚未配置 LaiVox API Key，前往设置填写后即可浏览与试听系统及我的音色。')
          : t('该配音平台尚未填写 API Key，前往设置填写后即可刷新并试听音色。')}</span>
        <button type="button" className="lv-primary" onClick={() => openSettings?.(engine === 'laivox' ? 'laivox' : 'custom-engines')}>{t('前往设置')}</button>
      </div>
    ) : directory.problem ? (
      <div className="lv-quick-notice" role="alert">
        <span>{displayText(directory.problem)}</span>
        <button type="button" onClick={directory.reload}>{t('重试')}</button>
      </div>
    ) : directory.voices === null ? (
      <p role="status">{t('正在读取音色…')}</p>
    ) : filtered.length === 0 ? (
      <p className="lv-muted">{t('没有符合筛选条件的音色。')}</p>
    ) : hasCustomGroups ? (
      <div className="lv-voices-groups">
        <section className="lv-voices-group">
          <h2 className="lv-voices-group-title">{t('我的音色')}</h2>
          <div className="lv-voices-grid">{filtered.filter(isMineVoice).map(renderVoiceCard)}</div>
        </section>
        <section className="lv-voices-group">
          <h2 className="lv-voices-group-title">{t('官方与公开音色')}</h2>
          <div className="lv-voices-grid">{filtered.filter(v => !isMineVoice(v)).map(renderVoiceCard)}</div>
        </section>
      </div>
    ) : (
      <div className="lv-voices-grid">
        {filtered.map(renderVoiceCard)}
      </div>
    )}
  </section>
}
