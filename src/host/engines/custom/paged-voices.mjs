// Shared paginated voice catalog fetcher for Breeze Blue and ElevenLabs.
import { getCustomProviderManifest } from '../../../domain/custom-providers.mjs'
import {
  assertSafePreviewUrl,
  normalizeVoiceLanguageLabel,
  stripTrailingV1Path,
} from './request.mjs'
import { catalogResult } from './voice-catalog.mjs'

const ELEVENLABS_GROUPS = {
  cloned: 'cloned',
  generated: 'designed',
  premade: 'system',
  professional: 'personal',
}

export async function fetchPagedVoices({
  provider,
  engineId,
  baseUrl,
  apiKey,
  runtime,
  signal,
  onHttpError = null,
}) {
  const isBreeze = provider === 'breeze'
  const cleanBase = stripTrailingV1Path(baseUrl)
  const manifest = getCustomProviderManifest(provider)
  const types = isBreeze ? ['personal', 'default'] : ['']
  const lists = types.map(() => [])
  const completeGroups = []
  let truncated = false
  let pages = 0

  const outcomes = await Promise.allSettled(types.map(async (type, idx) => {
    const rows = lists[idx]
    const seenCursors = new Set()
    const seenIds = new Set()
    let cursor = ''

    for (let page = 0; page < 3; page += 1) {
      signal?.throwIfAborted?.()
      const query = new URLSearchParams()
      if (type) query.set('voice_type', type)
      query.set('page_size', '100')
      if (cursor) query.set('next_page_token', cursor)
      const url = `${cleanBase}${isBreeze ? '/v1/voices?' : '/v2/voices?'}${query.toString()}`
      const res = await runtime.request({
        engineId,
        kind: provider,
        isLocal: false,
        allowQuery: true,
        url,
        method: 'GET',
        headers: { 'xi-api-key': apiKey },
        signal,
        secrets: [apiKey],
        maxAttempts: 1,
        ratePolicy: manifest?.ratePolicy,
        onHttpError,
      })

      let json
      try {
        json = JSON.parse(res.text)
      } catch {
        throw Object.assign(new Error('CUSTOM_ENGINE_INVALID_REQUEST'), { detail: '音色列表返回非 JSON 响应', noRetry: true })
      }
      const items = json?.voices ?? json?.items
      if (!Array.isArray(items)) {
        throw Object.assign(new Error('CUSTOM_ENGINE_INVALID_REQUEST'), { detail: '音色列表格式无效', noRetry: true })
      }

      const before = rows.length
      for (const v of items) {
        const id = String(v?.voice_id ?? v?.id ?? '').trim()
        if (!id || seenIds.has(id)) continue
        seenIds.add(id)
        const tags = [v.age, v.tone, v.accent ?? v.labels?.accent].filter(t => typeof t === 'string' && t.trim())
        const previewUrl = assertSafePreviewUrl(v.preview_url)
        const rawGroup = isBreeze
          ? (type === 'personal' ? 'personal' : 'public')
          : (ELEVENLABS_GROUPS[v.category ?? ''] ?? 'public')
        rows.push({
          id,
          name: (typeof v.name === 'string' && v.name.trim()) || id,
          source: 'dynamic',
          gender: v.labels?.gender ?? v.gender,
          language: normalizeVoiceLanguageLabel(v.language_code ?? v.labels?.language ?? v.language),
          group: rawGroup,
          ...(previewUrl ? { previewUrl } : {}),
          ...(!previewUrl && v.preview_url ? { previewUnavailable: true } : {}),
          ...(tags.length ? { tags } : {}),
        })
        if (rows.length >= 300) break
      }

      pages += 1
      cursor = typeof json.next_page_token === 'string' ? json.next_page_token.trim() : ''
      if (json.has_more === false || !cursor) {
        if (json.has_more || cursor || rows.length >= 300) truncated = true
        else if (isBreeze) completeGroups.push(type === 'personal' ? 'personal' : 'public')
        break
      }
      if (seenCursors.has(cursor) || page === 2 || rows.length >= 300 || before === rows.length) {
        truncated = true
        break
      }
      seenCursors.add(cursor)
    }
  }))

  signal?.throwIfAborted?.()
  const failures = outcomes.filter(item => item.status === 'rejected')
  for (const { reason } of failures) {
    if (!pages || reason?.message === 'CUSTOM_ENGINE_AUTH_FAILED' || reason?.errorKind === 'auth') {
      throw reason
    }
  }

  const merged = catalogResult(lists.flat()).voices
  const limited = merged.slice(0, 300)
  return catalogResult(limited, {
    dynamicSupported: true,
    truncated: truncated || merged.length > 300,
    completeGroups: merged.length > 300 ? [] : completeGroups,
    dynamicStatus: failures.length > 0 ? 'partial' : 'ok',
  })
}
