import {
  getCustomProviderManifest,
  normalizeSupportedTargetLanguage,
} from '../../domain/custom-providers.mjs'

function voiceLanguageMatch(voice, targetLang) {
  if (!targetLang || targetLang === 'all') return 'match'
  const langs = Array.isArray(voice?.supportedLanguages) && voice.supportedLanguages.length > 0
    ? voice.supportedLanguages
    : voice?.language
      ? [voice.language]
      : []
  if (langs.length === 0) return 'unknown'
  const normalized = langs.map(normalizeSupportedTargetLanguage)
  if (normalized.includes(targetLang)) return 'match'
  if (!normalized.includes(null)) return 'mismatch'
  return 'unknown'
}

export function filterCustomVoices(voices = [], selected = '', query = '', language = 'all') {
  const term = String(query ?? '').trim().toLowerCase()
  const mine = []
  const other = []
  const seen = new Set()
  let count = 0

  for (const v of voices ?? []) {
    const id = typeof v?.id === 'string' ? v.id.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const haystack = [v.name, v.id, v.description, v.note, ...(Array.isArray(v.tags) ? v.tags : [])]
      .filter(Boolean)
      .map(s => String(s).toLowerCase())
    const textMatch = !term || haystack.some(s => s.includes(term))
    const langState = voiceLanguageMatch(v, language)
    const match = textMatch && (language === 'all' || langState !== 'mismatch')
    if (match) count += 1
    if (!match && id !== selected) continue
    const isMine = v.owner === 'mine' || ['personal', 'cloned', 'designed'].includes(v.group)
    ;(isMine ? mine : other).push(v)
  }

  if (language !== 'all') {
    const unknownOrder = v => Number(voiceLanguageMatch(v, language) === 'unknown')
    for (const list of [mine, other]) {
      list.sort((a, b) => unknownOrder(a) - unknownOrder(b))
    }
  }

  const groups = [
    { key: 'mine', label: '我的音色', list: mine },
    { key: 'public', label: '官方与公开音色', list: other },
  ].filter(g => g.list.length > 0)

  return { count, groups }
}

export function generateCustomEngineId() {
  const bytes = new Uint8Array(4)
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < 4; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  }
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return `byok_${hex}`
}

export function createCustomEngineDraft(item) {
  if (!item) {
    const manifest = getCustomProviderManifest('siliconflow')
    return {
      isNew: true,
      id: generateCustomEngineId(),
      provider: manifest.id,
      name: '',
      baseUrl: manifest.defaultBaseUrl,
      baselineBaseUrl: manifest.defaultBaseUrl,
      model: manifest.defaultModel,
      defaultVoice: manifest.defaultVoice,
      extraBodyJson: '',
      allowInsecureHttp: false,
      supportsInstruct: false,
      concurrency: undefined,
      maxChars: undefined,
      extraBase: {},
      hasKey: false,
      keyRevision: 0,
      clearApiKey: false,
    }
  }
  return {
    isNew: false,
    id: item.id,
    provider: item.provider,
    name: item.name ?? '',
    baseUrl: item.baseUrl ?? '',
    baselineBaseUrl: item.baseUrl ?? '',
    model: item.model ?? '',
    defaultVoice: item.extra?.defaultVoice ?? '',
    extraBodyJson: item.extra?.extraBodyJson ?? '',
    allowInsecureHttp: Boolean(item.extra?.allowInsecureHttp),
    supportsInstruct: Boolean(item.extra?.supportsInstruct),
    concurrency: item.concurrency,
    maxChars: item.maxChars,
    extraBase: item.extra && typeof item.extra === 'object' ? { ...item.extra } : {},
    hasKey: Boolean(item.hasKey),
    keyRevision: Number.isSafeInteger(item.keyRevision) ? item.keyRevision : (item.hasKey ? 1 : 0),
    verifiedAt: item.verifiedAt,
    verifiedFingerprint: item.verifiedFingerprint,
    clearApiKey: false,
  }
}

export function customDraftFingerprint(draft, apiKeyInput = '') {
  if (!draft) return ''
  return JSON.stringify([
    draft.id,
    draft.provider,
    draft.name,
    draft.baseUrl,
    draft.model,
    draft.defaultVoice,
    draft.extraBodyJson ?? '',
    Boolean(draft.allowInsecureHttp),
    Boolean(draft.supportsInstruct),
    draft.concurrency ?? null,
    draft.maxChars ?? null,
    Boolean(draft.clearApiKey),
    Boolean(String(apiKeyInput ?? '').trim()),
  ])
}
