import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { deferText, displayText, getLanguage, translate as t } from '../i18n/locale.mjs'
import { explain, get, post } from '../api.mjs'
import {
  computeCustomConnectivityFingerprint,
  describeProviderLanguageTags,
  getCustomProviderManifest,
  isCrossOriginChange,
  isVerifiedCustomProfile,
  listCustomProviderManifests,
  parseExtraBodyJson,
  resolveCustomProviderPortalUrl,
} from '../../domain/custom-providers.mjs'
import { previewChannel } from '../player/previewChannel.mjs'
import { Icon } from '../components/Icon.jsx'
import { CatalogStatusBar } from '../components/CatalogStatusBar.jsx'
import { CustomVoicePicker } from '../components/CustomVoicePicker.jsx'
import {
  createCustomEngineDraft,
  customDraftFingerprint,
  generateCustomEngineId,
} from './customEngineHelpers.mjs'

export { createCustomEngineDraft, customDraftFingerprint, generateCustomEngineId }

function isLoopbackHttp(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl ?? '').trim())
    if (parsed.protocol !== 'http:') return true
    const h = parsed.hostname.toLowerCase()
    return h === 'localhost' || h === '::1' || h === '[::1]' || h.endsWith('.localhost')
  } catch {
    return true
  }
}

function isValidHttpEndpoint(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl ?? '').trim())
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function formatLanguageSummary(providerId, model) {
  const summary = describeProviderLanguageTags(providerId, model)
  if (summary.tier === 'multilingual') return t('中 / 英 / 日 / 西 多语种')
  if (summary.tier === 'zh_en_ja') return t('中 / 英 / 日')
  if (summary.tier === 'zh_en') return t('中文 / 英语')
  return t('由服务端决定')
}

function providerTags(manifest) {
  const tags = []
  if (manifest.isLocal) tags.push('本机运行')
  if (manifest.supportsInstruction) tags.push('语气指令')
  if (manifest.hasOfficialSample) tags.push('官方样音')
  if (manifest.supportsSpeed) tags.push('语速调节')
  return tags
}

function decodeWavBase64(b64) {
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return new Blob([bytes], { type: 'audio/wav' })
}

async function postWithCostConfirm(endpoint, payload, { decide, title, text, confirmLabel }) {
  try {
    return await post(endpoint, payload)
  } catch (err) {
    if (err?.message !== 'CONFIRMATION_REQUIRED' || !err?.details?.costPlan) throw err
    if (typeof decide !== 'function') throw err
    const answer = await decide({
      title,
      text,
      choices: [['confirm', confirmLabel], [null, deferText(() => t('取消'))]],
    })
    if (answer !== 'confirm') return { cancelled: true }
    const { proof, ...snapshot } = err.details.costPlan
    return await post(endpoint, {
      ...payload,
      operationId: snapshot.operationId,
      costConfirmation: { snapshot, proof },
    })
  }
}

export function CustomEngineEditorView({
  initialDraft,
  adoptSettings,
  reloadEngines,
  notify,
  decide,
  onSaved,
  onBack,
  onDirtyChange,
}) {
  const manifests = useMemo(() => listCustomProviderManifests(), [])
  const [draft, setDraft] = useState(initialDraft)
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [showApiKey, setShowApiKey] = useState(false)
  const [providerGridOpen, setProviderGridOpen] = useState(() => Boolean(initialDraft?.isNew))
  const [customModelMode, setCustomModelMode] = useState(() => {
    const pm = getCustomProviderManifest(initialDraft?.provider)
    const m = String(initialDraft?.model ?? '').trim()
    return Boolean(m && pm?.modelOptions?.length && !pm.modelOptions.includes(m))
  })
  const [manualVoiceMode, setManualVoiceMode] = useState(() => !getCustomProviderManifest(initialDraft?.provider)?.isLocal && !getCustomProviderManifest(initialDraft?.provider)?.dynamicVoices && !initialDraft?.defaultVoice)
  const [catalog, setCatalog] = useState({ voices: [], meta: null, loading: false, error: '' })
  const [probeRequesting, setProbeRequesting] = useState(false)
  const [probePlaying, setProbePlaying] = useState(false)
  const probing = probeRequesting || probePlaying
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [probeSuccess, setProbeSuccess] = useState('')

  const initialSig = useMemo(() => customDraftFingerprint(initialDraft, ''), [initialDraft])
  const dirty = customDraftFingerprint(draft, apiKeyInput) !== initialSig
  const lastProbeRef = useRef(null)
  const catalogAbortRef = useRef(null)
  const probeRunRef = useRef(0)
  const aliveRef = useRef(true)
  const backBtnRef = useRef(null)
  const openedRevisionRef = useRef(null)

  useEffect(() => {
    aliveRef.current = true
    backBtnRef.current?.focus({ preventScroll: true })
    return () => {
      aliveRef.current = false
      catalogAbortRef.current?.abort()
      previewChannel()?.cancelPrefix('custom-draft-test:')
    }
  }, [])

  useEffect(() => {
    setDraft(initialDraft)
    setApiKeyInput('')
    setShowApiKey(false)
    setProviderGridOpen(Boolean(initialDraft?.isNew))
    const pm = getCustomProviderManifest(initialDraft?.provider)
    const m = String(initialDraft?.model ?? '').trim()
    setCustomModelMode(Boolean(m && pm?.modelOptions?.length && !pm.modelOptions.includes(m)))
    setManualVoiceMode(false)
    setError('')
    setProbeSuccess('')
    lastProbeRef.current = null
    openedRevisionRef.current = null
    void get('settings').then(latest => {
      if (aliveRef.current) openedRevisionRef.current = latest?.revision ?? null
    }).catch(() => {
      if (aliveRef.current) openedRevisionRef.current = null
    })
  }, [initialDraft])

  useEffect(() => {
    onDirtyChange?.(dirty)
  }, [dirty, onDirtyChange])

  const manifest = getCustomProviderManifest(draft?.provider) ?? manifests[0]
  const portalUrl = resolveCustomProviderPortalUrl(draft?.provider, draft?.baseUrl)
  const originDirty = Boolean(
    draft && !draft.isNew && draft.hasKey && !apiKeyInput.trim() && !draft.clearApiKey
    && isCrossOriginChange(draft.baselineBaseUrl, draft.baseUrl),
  )
  const showLanToggle = Boolean(draft && draft.provider === 'local-http' && !isLoopbackHttp(draft.baseUrl))
  const extraCheck = useMemo(
    () => (manifest?.supportsExtraBody ? parseExtraBodyJson(draft?.extraBodyJson) : { ok: true }),
    [manifest, draft?.extraBodyJson],
  )
  const dashscopeNonBeijingWarn = Boolean(
    draft?.provider === 'dashscope'
    && /^(?:cosyvoice-|qwen-audio-)/iu.test(String(draft.model ?? '').trim())
    && !String(draft.baseUrl ?? '').includes('.cn-beijing.maas.aliyuncs.com'),
  )

  const fetchDraftCatalog = useCallback(async (refresh = false) => {
    if (!draft || originDirty || !isValidHttpEndpoint(draft.baseUrl)) return
    catalogAbortRef.current?.abort()
    const ac = new AbortController()
    catalogAbortRef.current = ac
    setCatalog(prev => ({ ...prev, loading: true, error: '' }))
    try {
      const res = await post('custom-engines/voices', {
        ...(draft.isNew ? {} : { profileId: draft.id }),
        provider: draft.provider,
        baseUrl: draft.baseUrl.trim(),
        ...(draft.model?.trim() ? { model: draft.model.trim() } : {}),
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
        allowInsecureHttp: Boolean(draft.allowInsecureHttp),
        refresh,
      }, false, ac.signal)
      if (ac.signal.aborted || !aliveRef.current) return
      const voices = Array.isArray(res?.voices) ? res.voices : Array.isArray(res) ? res : []
      const meta = res?.meta ?? null
      setCatalog({ voices, meta, loading: false, error: '' })
    } catch (err) {
      if (ac.signal.aborted || !aliveRef.current) return
      setCatalog(prev => ({ ...prev, loading: false, error: deferText(() => explain(err)) }))
    }
  }, [draft, apiKeyInput, originDirty])

  useEffect(() => {
    void fetchDraftCatalog(false)
    return () => { catalogAbortRef.current?.abort() }
  }, [draft?.provider, draft?.baseUrl, draft?.model, originDirty])

  function onSelectProvider(nextProvider) {
    const nextManifest = getCustomProviderManifest(nextProvider)
    if (!nextManifest) return
    catalogAbortRef.current?.abort()
    probeRunRef.current += 1
    previewChannel()?.cancelPrefix('custom-draft-test:')
    lastProbeRef.current = null
    setProbeRequesting(false)
    setProbePlaying(false)
    setApiKeyInput('')
    setShowApiKey(false)
    setCustomModelMode(false)
    setManualVoiceMode(false)
    setError('')
    setProbeSuccess('')
    setDraft(cur => cur ? {
      ...cur,
      provider: nextManifest.id,
      baseUrl: nextManifest.defaultBaseUrl,
      model: nextManifest.defaultModel,
      defaultVoice: nextManifest.defaultVoice,
      extraBodyJson: '',
      allowInsecureHttp: false,
      supportsInstruct: false,
      clearApiKey: cur.hasKey ? true : false,
    } : cur)
    if (!draft?.isNew) setProviderGridOpen(false)
  }

  function buildProfilePayload() {
    const nextExtra = { ...(draft.extraBase ?? {}) }
    if (draft.defaultVoice.trim()) nextExtra.defaultVoice = draft.defaultVoice.trim()
    else delete nextExtra.defaultVoice
    if (draft.provider === 'local-http' && draft.allowInsecureHttp) nextExtra.allowInsecureHttp = true
    else delete nextExtra.allowInsecureHttp
    if (draft.provider === 'local-http' && draft.supportsInstruct) nextExtra.supportsInstruct = true
    else delete nextExtra.supportsInstruct
    if (manifest?.supportsExtraBody && draft.extraBodyJson?.trim()) {
      nextExtra.extraBodyJson = draft.extraBodyJson.trim()
    } else {
      delete nextExtra.extraBodyJson
    }
    const cleanName = draft.name.trim() || manifest.label
    return {
      id: draft.id.trim(),
      provider: draft.provider,
      name: cleanName.slice(0, 64),
      baseUrl: draft.baseUrl.trim(),
      ...(draft.model.trim() ? { model: draft.model.trim() } : {}),
      ...(Number.isSafeInteger(draft.concurrency) ? { concurrency: draft.concurrency } : {}),
      ...(Number.isSafeInteger(draft.maxChars) ? { maxChars: draft.maxChars } : {}),
      ...(Object.keys(nextExtra).length ? { extra: nextExtra } : {}),
    }
  }

  async function runDraftProbe() {
    if (saving || !draft) return
    if (probing) {
      probeRunRef.current += 1
      previewChannel()?.cancelPrefix('custom-draft-test:')
      setProbeRequesting(false)
      setProbePlaying(false)
      return
    }
    if (originDirty) {
      setError(deferText(() => t('服务地址域名已变更，请重新填写或清空 API Key 后再测试。')))
      return
    }
    if (!extraCheck.ok) {
      setError(extraCheck.error)
      return
    }
    const profilePayload = buildProfilePayload()
    const mine = ++probeRunRef.current
    setProbeRequesting(true)
    setProbePlaying(false)
    setError('')
    setProbeSuccess('')
    try {
      const res = await postWithCostConfirm('custom-engines/test', {
        draft: profilePayload,
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
        ...(draft.defaultVoice.trim() ? { voiceId: draft.defaultVoice.trim() } : {}),
        locale: getLanguage(),
      }, {
        decide,
        title: deferText(() => t('确认连接测试？')),
        text: deferText(() => t('本次测试将向所配置的平台发送一段短句，可能消耗对应平台额度。')),
        confirmLabel: deferText(() => t('确认测试')),
      })
      if (!aliveRef.current || probeRunRef.current !== mine || res?.cancelled) return
      setProbeRequesting(false)
      const draftConnectivityFp = computeCustomConnectivityFingerprint(profilePayload, {
        secret: apiKeyInput.trim() || undefined,
      })
      lastProbeRef.current = {
        key: draftConnectivityFp,
        probeFingerprint: res?.probeFingerprint || '',
      }
      setProbeSuccess(deferText(() => t('连接测试成功 · 耗时 {ms}ms · {rate} Hz', { ms: res?.ms ?? 0, rate: res?.rate ?? 24000 })))
      if (res?.audioBase64) {
        const blob = decodeWavBase64(res.audioBase64)
        const channel = previewChannel()
        if (channel?.play) {
          setProbePlaying(true)
          await channel.play(`custom-draft-test:${draft.id}:${Date.now()}`, [async () => blob], { restorePlayback: false }).catch(() => {})
        }
      }
    } catch (err) {
      if (aliveRef.current && probeRunRef.current === mine) {
        setError(deferText(() => explain(err)))
      }
    } finally {
      if (aliveRef.current && probeRunRef.current === mine) {
        setProbeRequesting(false)
        setProbePlaying(false)
      }
    }
  }

  async function saveProfile(event) {
    event.preventDefault()
    if (!draft || saving || probeRequesting) return
    probeRunRef.current += 1
    previewChannel()?.cancelPrefix('custom-draft-test:')
    setProbePlaying(false)
    if (originDirty) {
      setError(deferText(() => t('服务地址域名已变更，为防止已有 API Key 泄露给新域名，请重新填写或清空 API Key 后再保存。')))
      return
    }
    if (showLanToggle && !draft.allowInsecureHttp) {
      setError(deferText(() => t('非本机地址需勾选「允许非 HTTPS 局域网地址」后才能保存。')))
      return
    }
    if (!extraCheck.ok) {
      setError(extraCheck.error)
      return
    }
    setSaving(true)
    setError('')
    try {
      const profile = buildProfilePayload()
      const currentConnKey = computeCustomConnectivityFingerprint(profile, {
        secret: apiKeyInput.trim() || undefined,
      })
      const matchedProbeFp = lastProbeRef.current?.key === currentConnKey
        ? lastProbeRef.current.probeFingerprint
        : undefined
      if (!Number.isSafeInteger(openedRevisionRef.current)) {
        const latest = await get('settings')
        openedRevisionRef.current = latest?.revision ?? null
      }
      if (!Number.isSafeInteger(openedRevisionRef.current)) {
        setError(deferText(() => t('配置版本已变化，请重新打开后再保存。')))
        return
      }
      const res = await postWithCostConfirm('custom-engines/save', {
        expectedRevision: openedRevisionRef.current,
        profile,
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
        ...(draft.clearApiKey && !apiKeyInput.trim() ? { clearApiKey: true } : {}),
        ...(matchedProbeFp ? { draftProbeFingerprint: matchedProbeFp } : {}),
      }, {
        decide,
        title: deferText(() => t('确认验证并保存？')),
        text: deferText(() => t('保存时将向所配置的平台发送一次连接验证，可能消耗对应平台额度。')),
        confirmLabel: deferText(() => t('确认保存')),
      })
      if (res?.cancelled) return
      await (adoptSettings ? adoptSettings(res?.settings) : reloadEngines?.())
      if (res?.keyClearWarning) {
        notify?.(deferText(() => t('配置已保存；宿主凭据库不支持自动擦除 Key，请到系统凭据管理手动移除。')))
      } else if (res?.verification?.ok) {
        notify?.(deferText(() => t('已保存并验证通过，可用于全部配音模式')))
      } else if (res?.verification?.warning) {
        notify?.(deferText(() => t('配置已保存（连接待验证，{reason}）', { reason: res.verification.warning })))
      } else {
        notify?.(deferText(() => t('已保存第三方配音平台配置')))
      }
      onDirtyChange?.(false)
      onSaved?.()
    } catch (err) {
      setError(deferText(() => explain(err)))
    } finally {
      if (aliveRef.current) setSaving(false)
    }
  }

  const busy = saving
  const headerTitle = draft.isNew ? t('添加第三方配音平台') : t('编辑 · {name}', { name: draft.name || manifest.label || t('第三方配音平台') })
  const modelOptions = manifest.modelOptions ?? []
  const hasVoiceList = catalog.voices.length > 0

  return <div className="lv-settings-shell" data-subview="custom-engine-editor">
    <div className="lv-settings-subhead">
      <button ref={backBtnRef} type="button" className="lv-subtle lv-settings-back" disabled={busy} onClick={() => void onBack?.()}>
        <Icon name="ArrowLeft" size={14}/>{t('返回')}
      </button>
      <strong className="lv-settings-subhead-title">{headerTitle}</strong>
      {dirty && <span className="lv-settings-badge is-warn">{t('未保存')}</span>}
    </div>

    <div className="lv-settings-scroll">
      <form className="lv-custom-engine-form" onSubmit={saveProfile}>
        {/* 1. Provider Selection: 8-card grid on create, compact summary + switcher on edit */}
        {!draft.isNew && !providerGridOpen ? (
          <div className="lv-provider-summary">
            <div>
              <strong>{manifest.label}</strong>
              <small className="lv-muted">{formatLanguageSummary(draft.provider, draft.model)}</small>
            </div>
            <button type="button" className="lv-subtle" onClick={() => setProviderGridOpen(true)}>
              {t('更换服务商')}
            </button>
          </div>
        ) : (
          <div className="lv-custom-block">
            <div className="lv-custom-block-head">
              <span className="lv-field-label">{t('选择配音平台')}</span>
              {!draft.isNew && (
                <button type="button" className="lv-subtle" onClick={() => setProviderGridOpen(false)}>
                  {t('收起')}
                </button>
              )}
            </div>
            <div className="lv-provider-grid" role="radiogroup" aria-label={t('选择配音平台')}>
              {manifests.map(item => {
                const selected = draft.provider === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={'lv-provider-card' + (selected ? ' is-selected' : '')}
                    onClick={() => onSelectProvider(item.id)}
                  >
                    <div className="lv-provider-card-head">
                      <strong>{item.label}</strong>
                      <small className="lv-provider-lang">{formatLanguageSummary(item.id, item.defaultModel)}</small>
                    </div>
                    <div className="lv-provider-tags">
                      {providerTags(item).map(tag => (
                        <span key={tag} className="lv-tag-badge">{t(tag)}</span>
                      ))}
                    </div>
                    <small className="lv-muted">{item.description}</small>
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {/* 2. Local OpenAI TTS standard notice & collapsible spec */}
        {draft.provider === 'local-http' && (
          <div className="lv-local-contract-notice" role="note">
            <div className="lv-local-contract-head">
              <Icon name="Server" size={15}/>
              <strong>{t('自建本地配音接入说明')}</strong>
            </div>
            <small>{t('自建本地配音仅支持遵循标准 OpenAI TTS 兼容格式的接口（POST /v1/audio/speech 返回 WAV/MP3 二进制音频）。部署、适配与调试排障请自行处理，本插件不负责本地环境排障或解释。')}</small>
            <details className="lv-local-spec-details">
              <summary>{t('查看本机接口标准规范（OpenAI TTS 兼容）')}</summary>
              <div className="lv-local-spec-body">
                <small>{t('1. 语音合成接口：POST http://localhost:8880/v1/audio/speech，返回音频字节流（WAV 或 MP3，Content-Type 为 audio/wav 或 audio/mpeg）。')}</small>
                <pre className="lv-local-spec-code"><code>{`POST http://localhost:8880/v1/audio/speech
Content-Type: application/json

{
  "model": "kokoro",
  "input": "需要合成的正文文本",
  "voice": "zf_xiaoxiao",
  "response_format": "wav",
  "instructions": "可选语气说明"
}`}</code></pre>
                <small>{t('2. 可选音色目录接口：GET /v1/audio/voices 或 GET /v1/voices（用于自动列出音色，未提供也可手动填写音色 ID）。')}</small>
                <pre className="lv-local-spec-code"><code>{`{
  "voices": [
    { "id": "zf_xiaoxiao", "name": "晓晓", "gender": "female" }
  ]
}`}</code></pre>
              </div>
            </details>
          </div>
        )}

        {/* 3. Alternate endpoint capsules + cross-origin warning */}
        {Array.isArray(manifest.altBaseUrls) && manifest.altBaseUrls.length > 0 && (
          <div className="lv-custom-block">
            <span className="lv-field-label">{t('接入站点')}</span>
            <div className="lv-endpoint-pills">
              {manifest.altBaseUrls.map(alt => {
                const active = draft.baseUrl.trim().replace(/\/+$/u, '') === alt.url.replace(/\/+$/u, '')
                return (
                  <button
                    key={alt.url}
                    type="button"
                    className="lv-chip"
                    aria-pressed={active}
                    onClick={() => {
                      lastProbeRef.current = null
                      setDraft(c => ({ ...c, baseUrl: alt.url }))
                    }}
                  >
                    {alt.label}
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {originDirty && (
          <div className="lv-custom-origin-warn" role="alert">
            <small>{t('服务地址域名已变更。为防止旧 API Key 发送到新域名，请填写新站点 Key 或勾选清空原 Key。')}</small>
          </div>
        )}

        {/* 4. API Key with visibility toggle and official portal link */}
        <div className="lv-custom-block">
          <div className="lv-custom-block-head">
            <label htmlFor={`lv-key-${draft.id}`}>{manifest.requiresKey ? t('API Key') : t('API Key（本机可选）')}</label>
            {portalUrl && (
              <a href={portalUrl} target="_blank" rel="noopener noreferrer" className="lv-portal-link">
                {t('获取 Key ↗')}<Icon name="ExternalLink" size={12}/>
              </a>
            )}
          </div>
          <div className="lv-key-input-row">
            <input
              id={`lv-key-${draft.id}`}
              type={showApiKey ? 'text' : 'password'}
              autoComplete="off"
              value={apiKeyInput}
              onChange={e => {
                lastProbeRef.current = null
                setApiKeyInput(e.target.value)
              }}
              placeholder={draft.clearApiKey
                ? t('将在保存时清除已存密钥')
                : draft.hasKey
                  ? t('已安全保存至系统凭据库（输入新密钥以覆盖）')
                  : manifest.requiresKey
                    ? t('粘贴服务商 API Key')
                    : t('如本地配音开启了访问密钥可填写（否则留空）')}
            />
            <button
              type="button"
              className="lv-subtle"
              aria-label={showApiKey ? t('隐藏 API Key') : t('显示 API Key')}
              onClick={() => setShowApiKey(v => !v)}
            >
              <Icon name={showApiKey ? 'EyeOff' : 'Eye'} size={15}/>
            </button>
          </div>
          {!draft.isNew && draft.hasKey && !apiKeyInput.trim() && (
            <label className="lv-check">
              <input
                type="checkbox"
                checked={draft.clearApiKey}
                onChange={e => {
                  lastProbeRef.current = null
                  setDraft(c => ({ ...c, clearApiKey: e.target.checked }))
                }}
              />
              {' '}{t('清空已保存的 API Key')}
            </label>
          )}
        </div>

        {/* 5. Model selector + DashScope CosyVoice gateway tip */}
        <div className="lv-custom-block">
          <span className="lv-field-label">{t('语音模型')}</span>
          {modelOptions.length > 0 && !customModelMode ? (
            <select
              aria-label={t('语音模型')}
              value={modelOptions.includes(draft.model) ? draft.model : '__custom__'}
              onChange={e => {
                lastProbeRef.current = null
                if (e.target.value === '__custom__') {
                  setCustomModelMode(true)
                } else {
                  setDraft(c => ({ ...c, model: e.target.value }))
                }
              }}
            >
              {modelOptions.map(m => <option key={m} value={m}>{m}</option>)}
              <option value="__custom__">{t('自定义模型 ID…')}</option>
            </select>
          ) : (
            <div className="lv-key-input-row">
              <input
                aria-label={t('语音模型')}
                maxLength={128}
                value={draft.model}
                onChange={e => {
                  lastProbeRef.current = null
                  setDraft(c => ({ ...c, model: e.target.value }))
                }}
                placeholder={manifest.defaultModel || t('输入模型名（可留空）')}
              />
              {modelOptions.length > 0 && (
                <button
                  type="button"
                  className="lv-subtle"
                  onClick={() => {
                    setCustomModelMode(false)
                    setDraft(c => ({ ...c, model: manifest.defaultModel }))
                  }}
                >
                  {t('预设列表')}
                </button>
              )}
            </div>
          )}
          {dashscopeNonBeijingWarn && (
            <small className="lv-custom-warn-hint">
              {t('提示：CosyVoice 与 Qwen Audio 3.1 需在高级参数填写百炼业务空间 HTTP 地址（*.cn-beijing.maas.aliyuncs.com）。')}
            </small>
          )}
        </div>

        {/* 6. Default voice selector + CatalogStatusBar */}
        <div className="lv-custom-block">
          <div className="lv-custom-block-head">
            <span className="lv-field-label">{t('默认音色')}</span>
            <span className="lv-inline">
              <button
                type="button"
                className="lv-subtle"
                disabled={catalog.loading || originDirty}
                onClick={() => void fetchDraftCatalog(true)}
              >
                {catalog.loading ? t('同步中…') : t('刷新音色')}
              </button>
              <button
                type="button"
                className="lv-subtle"
                onClick={() => setManualVoiceMode(v => !v)}
              >
                {manualVoiceMode ? t('列表选择') : t('手动输入')}
              </button>
            </span>
          </div>
          <CatalogStatusBar
            meta={catalog.meta}
            loading={catalog.loading}
            error={catalog.error}
            voices={catalog.voices}
          />
          {!manualVoiceMode && hasVoiceList ? (
            <CustomVoicePicker
              voices={catalog.voices}
              value={draft.defaultVoice}
              onChange={v => setDraft(c => ({ ...c, defaultVoice: v }))}
              ariaLabel={t('默认音色')}
              placeholder={t('请选择音色…')}
            />
          ) : (
            <input
              aria-label={t('默认音色')}
              maxLength={128}
              value={draft.defaultVoice}
              onChange={e => setDraft(c => ({ ...c, defaultVoice: e.target.value }))}
              placeholder={t('输入或刷新后选择音色 ID（如 alex / Cherry）')}
            />
          )}
        </div>

        {/* 7. Collapsed advanced options (name, baseUrl, LAN HTTP, extraBodyJson, readonly id) */}
        <details className="lv-custom-advanced">
          <summary>{t('高级参数（名称、接口地址与扩展设置）')}</summary>
          <div className="lv-custom-advanced-body">
            <label>
              <span>{t('显示名称（留空则使用服务商默认名称）')}</span>
              <input
                maxLength={64}
                value={draft.name}
                onChange={e => setDraft(c => ({ ...c, name: e.target.value }))}
                placeholder={manifest.label}
              />
            </label>
            <label>
              <span>{t('接口地址')}</span>
              <input
                required
                value={draft.baseUrl}
                onChange={e => {
                  lastProbeRef.current = null
                  setDraft(c => ({ ...c, baseUrl: e.target.value }))
                }}
                placeholder={manifest.defaultBaseUrl || 'https://api.example.com/v1'}
              />
            </label>
            {showLanToggle && (
              <label className="lv-check">
                <input
                  type="checkbox"
                  checked={draft.allowInsecureHttp}
                  onChange={e => setDraft(c => ({ ...c, allowInsecureHttp: e.target.checked }))}
                />
                {' '}{t('允许非 HTTPS 局域网地址（自担明文传输风险）')}
              </label>
            )}
            {draft.provider === 'local-http' && (
              <label className="lv-check">
                <input
                  type="checkbox"
                  checked={draft.supportsInstruct}
                  onChange={e => setDraft(c => ({ ...c, supportsInstruct: e.target.checked }))}
                />
                {' '}{t('向本地配音传递语气提示（instructions 字段）')}
              </label>
            )}
            {manifest.supportsExtraBody && (
              <label>
                <span>{t('扩展请求参数 JSON（可选，不超过 4 KB）')}</span>
                <textarea
                  rows={3}
                  value={draft.extraBodyJson}
                  onChange={e => {
                    lastProbeRef.current = null
                    setDraft(c => ({ ...c, extraBodyJson: e.target.value }))
                  }}
                  placeholder='{"gain": 0}'
                />
                {!extraCheck.ok && <small role="alert" className="lv-error">{extraCheck.error}</small>}
              </label>
            )}
            <div className="lv-lexicon-grid">
              <label>
                <span>{t('单段字数上限（可选）')}</span>
                <input
                  type="number"
                  min={100}
                  max={10000}
                  value={draft.maxChars ?? ''}
                  placeholder={String(manifest.maxCharsPerRequest)}
                  onChange={e => setDraft(c => ({
                    ...c,
                    maxChars: e.target.value ? Number.parseInt(e.target.value, 10) : undefined,
                  }))}
                />
              </label>
              <label>
                <span>{t('并发上限（1–8，可选）')}</span>
                <input
                  type="number"
                  min={1}
                  max={8}
                  value={draft.concurrency ?? ''}
                  placeholder={String(manifest.ratePolicy?.maxConcurrent ?? 2)}
                  onChange={e => setDraft(c => ({
                    ...c,
                    concurrency: e.target.value ? Number.parseInt(e.target.value, 10) : undefined,
                  }))}
                />
              </label>
            </div>
            <div className="lv-custom-readonly-id">
              <small className="lv-muted">{t('内部配置标识（只读）：')}</small>
              <code>{draft.id}</code>
            </div>
            {manifest.pricingNote && <small className="lv-muted">{manifest.pricingNote}</small>}
          </div>
        </details>

        {probeSuccess && <small role="status" className="lv-ok-text">{displayText(probeSuccess)}</small>}
        {error && <small role="alert" className="lv-error">{displayText(error)}</small>}

        <div className="lv-custom-editor-footer">
          <small className="lv-muted">{t('测试发声将调用对应服务商接口；已提供官方样音的音色试听除外。')}</small>
          <div className="lv-inline">
            <button type="button" className="lv-subtle" disabled={busy || originDirty} onClick={() => void runDraftProbe()}>
              {probing ? t('停止试听') : t('测试发声')}
            </button>
            <button type="submit" className="lv-primary" disabled={busy || probeRequesting || originDirty || !extraCheck.ok}>
              {saving ? t('正在验证并保存…') : t('验证并保存')}
            </button>
            <button type="button" className="lv-subtle" disabled={busy} onClick={() => void onBack?.()}>
              {t('取消')}
            </button>
          </div>
        </div>
      </form>
    </div>
  </div>
}

export function CustomEnginesCard({
  values,
  adoptSettings,
  reloadEngines,
  notify,
  decide,
  onOpenEditor,
}) {
  const list = Array.isArray(values?.customEngines) ? values.customEngines : []
  const manifests = useMemo(() => listCustomProviderManifests(), [])
  const [busyId, setBusyId] = useState('')
  const [testingId, setTestingId] = useState('')
  const [error, setError] = useState('')
  const [testResult, setTestResult] = useState(null)
  const [diagnostics, setDiagnostics] = useState(null)
  const [diagOpen, setDiagOpen] = useState(false)
  const aliveRef = useRef(true)
  const openedRevisionRef = useRef(null)

  useEffect(() => {
    aliveRef.current = true
    void get('settings').then(latest => {
      if (aliveRef.current) openedRevisionRef.current = latest?.revision ?? null
    }).catch(() => {})
    return () => {
      aliveRef.current = false
      previewChannel()?.cancelPrefix('custom-test:')
    }
  }, [])

  const verifiedCount = list.filter(item => isVerifiedCustomProfile(item)).length

  async function deleteProfile(item) {
    if (busyId) return
    if (typeof decide === 'function') {
      const answer = await decide({
        title: deferText(() => t('删除该第三方配音平台？')),
        text: deferText(() => t('删除「{name}」后将无法继续用于合成，已存入凭据库的密钥也会同步清理。', { name: item.name || item.id })),
        choices: [['delete', deferText(() => t('确认删除'))], [null, deferText(() => t('取消'))]],
        destructive: true,
      })
      if (answer !== 'delete') return
    }
    setBusyId(item.id)
    setError('')
    try {
      if (!Number.isSafeInteger(openedRevisionRef.current)) {
        const latest = await get('settings')
        openedRevisionRef.current = latest?.revision ?? null
      }
      if (!Number.isSafeInteger(openedRevisionRef.current)) {
        setError(deferText(() => t('配置版本已变化，请重新打开后再删除。')))
        return
      }
      const res = await post('custom-engines/delete', { id: item.id, expectedRevision: openedRevisionRef.current })
      openedRevisionRef.current = res?.settings?.revision ?? openedRevisionRef.current
      await (adoptSettings ? adoptSettings(res?.settings) : reloadEngines?.())
      if (res?.keyClearWarning) {
        notify?.(deferText(() => t('配置已删除；宿主凭据库不支持自动擦除 Key，请到系统凭据管理手动移除。')))
      } else {
        notify?.(deferText(() => t('已删除第三方配音平台')))
      }
    } catch (err) {
      if (aliveRef.current) setError(deferText(() => explain(err)))
    } finally {
      if (aliveRef.current) setBusyId('')
    }
  }

  async function runTest(item) {
    const engineId = 'custom:' + item.id
    if (testingId === engineId) {
      previewChannel()?.cancelPrefix('custom-test:')
      setTestingId('')
      return
    }
    if (busyId) return
    setBusyId(item.id)
    setTestingId(engineId)
    setError('')
    setTestResult(null)
    try {
      const res = await postWithCostConfirm('custom-engines/test', {
        engine: engineId,
        ...(item.extra?.defaultVoice ? { voiceId: item.extra.defaultVoice } : {}),
        locale: getLanguage(),
      }, {
        decide,
        title: deferText(() => t('确认连接测试？')),
        text: deferText(() => t('本次测试将向所配置的平台发送一段短句，可能消耗对应平台额度。')),
        confirmLabel: deferText(() => t('确认测试')),
      })
      if (!aliveRef.current || res?.cancelled) return
      setTestResult({ ms: res.ms, rate: res.rate, bytes: res.bytes })
      // Refresh settings silently so verifiedAt badge reflects latest test immediately.
      try {
        const latestSettings = await get('settings')
        if (latestSettings?.values) await adoptSettings?.(latestSettings)
      } catch {}
      await reloadEngines?.()
      if (res?.audioBase64) {
        const blob = decodeWavBase64(res.audioBase64)
        const channel = previewChannel()
        if (channel?.play) {
          void channel.play(`custom-test:${engineId}:${Date.now()}`, [async () => blob], { restorePlayback: false }).catch(() => {})
        }
      }
    } catch (err) {
      if (aliveRef.current) setError(deferText(() => explain(err)))
    } finally {
      if (aliveRef.current) {
        setBusyId('')
        setTestingId('')
      }
    }
  }

  async function loadDiagnostics(open) {
    setDiagOpen(open)
    if (!open) return
    try {
      const res = await get('custom-engines/diagnostics')
      if (aliveRef.current) setDiagnostics(Array.isArray(res?.items) ? res.items : [])
    } catch {
      if (aliveRef.current) setDiagnostics([])
    }
  }

  async function copyDiagnostics() {
    if (!diagnostics?.length) return
    try {
      await navigator.clipboard.writeText(JSON.stringify(diagnostics, null, 2))
      notify?.(deferText(() => t('已复制脱敏诊断摘要')))
    } catch {
      notify?.(deferText(() => t('无法访问剪贴板。')))
    }
  }

  const countBadge = list.length > 0
    ? t('{count} 个配置 · {verified} 已连通', { count: list.length, verified: verifiedCount })
    : t('未配置')

  return <section className="lv-card" id="lv-custom-engines-card">
    <div className="lv-settings-card-head">
      <div className="lv-settings-card-title-group">
        <span className={'lv-settings-card-icon' + (list.length > 0 ? ' is-accent' : '')}><Icon name="Cpu" size={14}/></span>
        <h3 id="lv-custom-engines">{t('第三方配音平台')}</h3>
        <span className={'lv-settings-badge' + (verifiedCount > 0 ? ' is-ok' : '')}>{countBadge}</span>
      </div>
      <div className="lv-settings-card-actions">
        <button type="button" className="lv-subtle" disabled={Boolean(busyId)} onClick={() => onOpenEditor?.(null)}>
          <Icon name="Plus" size={14}/>{' '}{t('添加平台')}
        </button>
      </div>
    </div>

    <small className="lv-muted">
      {t('可接入硅基流动、阿里云百炼、MiniMax 等第三方配音平台，也兼容遵循 OpenAI 标准的自建本地配音；密钥仅保存在系统安全凭据库。')}
    </small>

    {list.length === 0 ? (
      <div className="lv-custom-empty-guide">
        <div className="lv-provider-tags">
          {manifests.map(m => <span key={m.id} className="lv-tag-badge">{m.label}</span>)}
        </div>
        <button type="button" className="lv-subtle" onClick={() => onOpenEditor?.(null)}>
          {t('立即添加第三方或本地配音')}
        </button>
      </div>
    ) : (
      <ul className="lv-custom-engine-list">
        {list.map(item => {
          const pm = getCustomProviderManifest(item.provider)
          const verified = isVerifiedCustomProfile(item)
          const engineId = 'custom:' + item.id
          const isTesting = testingId === engineId
          const defaultVoice = item.extra?.defaultVoice || pm?.defaultVoice || ''
          return (
            <li key={item.id} className="lv-custom-engine-row">
              <div className="lv-custom-engine-meta">
                <div className="lv-custom-engine-title">
                  <strong>{item.name}</strong>
                  <span className={'lv-settings-badge ' + (verified ? 'is-ok' : 'is-warn')}>
                    {verified ? t('已连通') : t('待验证')}
                  </span>
                </div>
                <small className="lv-muted">
                  {pm?.label ?? item.provider}
                  {defaultVoice ? ` · ${t('默认音色')} ${defaultVoice}` : ''}
                </small>
              </div>
              <div className="lv-inline">
                <button
                  type="button"
                  className="lv-subtle"
                  disabled={Boolean(busyId) && !isTesting}
                  onClick={() => void runTest(item)}
                >
                  {isTesting ? t('停止') : t('试听')}
                </button>
                <button type="button" className="lv-subtle" disabled={Boolean(busyId)} onClick={() => onOpenEditor?.(item)}>
                  {t('编辑')}
                </button>
                <button
                  type="button"
                  className="lv-subtle"
                  aria-label={t('删除')}
                  disabled={Boolean(busyId)}
                  onClick={() => void deleteProfile(item)}
                >
                  <Icon name="Trash2" size={14}/>
                </button>
              </div>
            </li>
          )
        })}
      </ul>
    )}

    {testResult && <small role="status">{t('连接测试成功 · 耗时 {ms}ms · {rate} Hz', testResult)}</small>}
    {error && <small role="alert" className="lv-error">{displayText(error)}</small>}

    <details onToggle={e => void loadDiagnostics(e.currentTarget.open)}>
      <summary>{t('最近请求诊断（脱敏）')}</summary>
      {diagOpen && <div className="lv-diag-box">
        {!diagnostics?.length ? <small className="lv-muted">{t('暂无最近请求记录。')}</small>
          : <>
            <ul className="lv-diag-list">
              {diagnostics.map((d, i) => (
                <li key={i}><small>{d.engineId} · {d.status ?? '-'} · {d.totalMs ?? 0}ms{d.code ? ` · ${d.code}` : ''}</small></li>
              ))}
            </ul>
            <button type="button" className="lv-subtle" onClick={() => void copyDiagnostics()}>{t('复制脱敏诊断')}</button>
          </>}
      </div>}
    </details>
  </section>
}
