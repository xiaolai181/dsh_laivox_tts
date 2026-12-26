import { setTimeout as delay } from 'node:timers/promises'
import { extractSourceWindows } from '../../domain/ai-batch.mjs'
import { roleNameKey } from '../../domain/production.mjs'
import { stripDisplayMarkup } from '../../domain/pronunciation.mjs'
import { alignLine, uncoveredSpeakable } from '../../domain/script-lines.mjs'
import { isSeparator, sourceLines } from '../../domain/segment.mjs'
import { normalizeInstruct } from '../../domain/voice-direction.mjs'
import { EMOTIONS, NARRATOR } from '../cast.mjs'
import { scriptVariant } from '../text.mjs'

const CLOUD_CLEAN_WINDOW = 6000
const CLOUD_EXTRACT_WINDOW = 4000
const MAX_PREV_CONTEXT_CHARS = 3800
const MAX_PREV_TAIL_ITEMS = 10
const MAX_PROVISIONAL_ROLES = 8
const MAX_NARRATION_INSTRUCTIONS = 10
const MAX_GATEWAY_CARDS = 40
const CHECKPOINT_THROTTLE_MS = 1000
const CLEAN_DIFF_MAX_REMOVED_RATIO = 0.3
const CLEAN_DIFF_MIN_ANCHOR_RATIO = 0.5
const MAX_SPEAKER_REVIEW_CHARS = 100_000
const MAX_SPEAKER_REVIEW_ITEMS = 3000

const QUOTE_PAIRS = [['「', '」'], ['『', '』'], ['“', '”'], ['"', '"']]

export function detectCloudLanguage(text) {
  const body = String(text ?? '')
  const script_variant = scriptVariant(body)
  let nonSpace = 0
  let latin = 0
  for (const ch of body) {
    if (/\s/u.test(ch)) continue
    nonSpace += 1
    if (/[A-Za-z]/u.test(ch)) latin += 1
  }
  const language = nonSpace > 0 && latin / nonSpace > 0.6 ? 'English' : 'Chinese'
  return { language, script_variant }
}

// Strip legacy inline speaker/mood bracket tags like [旁白] or [张三:喜悦]
// while keeping inline pronunciation markup [[词|pin1]] untouched.
export function stripSpeakerMarkup(text) {
  return String(text ?? '')
    .replace(/(?<!\[)\[[^[\]\r\n]{1,48}\](?!\])/gu, '')
    .replace(/[ \t]{2,}/gu, ' ')
    .trim()
}

function isRateLimitError(error) {
  if (!error || typeof error !== 'object') return false
  const code = error.code || error.message
  if (code === 'DAILY_TOKEN_LIMIT' || code === 'AI_QUOTA_EXCEEDED' || code === 'DAILY_AI_LIMIT') return false
  if (error.status === 429) return true
  return code === 'RATE_LIMITED'
    || code === 'CLEAN_BUSY'
    || code === 'METADATA_BUSY'
    || code === 'SCRIPTWRITER_BUSY'
    || code === 'SPEAKER_REVIEW_BUSY'
    || code === 'AI_TEMPORARILY_LIMITED'
}

export async function withCloudBackoff(fn, {
  signal,
  maxAttempts = 4,
  baseDelayMs = 1500,
  maxDelayMs = 15_000,
  onWait,
} = {}) {
  let attempt = 0
  while (true) {
    signal?.throwIfAborted()
    attempt += 1
    try {
      return await fn(attempt)
    } catch (error) {
      if (signal?.aborted) throw error
      if (!isRateLimitError(error) || attempt >= maxAttempts) throw error
      const retrySec = Number(error?.wait ?? error?.retryAfter)
      const waitMs = Number.isFinite(retrySec) && retrySec > 0
        ? Math.min(maxDelayMs, Math.round(retrySec * 1000))
        : Math.min(maxDelayMs, Math.round(baseDelayMs * 2 ** (attempt - 1)))
      if (typeof onWait === 'function') await onWait({ attempt, waitMs, error })
      await delay(waitMs, undefined, { signal })
    }
  }
}

function clipText(text, limit) {
  const s = typeof text === 'string' ? text.trim() : ''
  if (!s) return ''
  const chars = [...s]
  return chars.length <= limit ? s : chars.slice(0, limit).join('')
}

function tailCodePoints(text, limit = MAX_PREV_CONTEXT_CHARS) {
  const chars = [...String(text ?? '')]
  return chars.length <= limit ? chars.join('') : chars.slice(-limit).join('')
}

function normalizeForDiff(text) {
  return String(text ?? '').replace(/[\s\u3000]/gu, '').trim()
}

function lcsMatchedLeftIndices(left, right) {
  const m = left.length
  const n = right.length
  if (!m || !n) return new Set()
  if (m * n > 1_500_000) {
    const matched = new Set()
    let j = 0
    for (let i = 0; i < m && j < n; i += 1) {
      const lookahead = right.indexOf(left[i], j)
      if (lookahead >= 0 && lookahead - j <= 16) {
        matched.add(i)
        j = lookahead + 1
      }
    }
    return matched
  }
  const width = n + 1
  const dp = new Int32Array((m + 1) * width)
  for (let i = m - 1; i >= 0; i -= 1) {
    const row = i * width
    const nextRow = (i + 1) * width
    for (let j = n - 1; j >= 0; j -= 1) {
      if (left[i] === right[j]) dp[row + j] = dp[nextRow + j + 1] + 1
      else dp[row + j] = dp[nextRow + j] >= dp[row + j + 1] ? dp[nextRow + j] : dp[row + j + 1]
    }
  }
  const matched = new Set()
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (left[i] === right[j]) {
      matched.add(i)
      i += 1
      j += 1
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      i += 1
    } else {
      j += 1
    }
  }
  return matched
}

// Compute removed line IDs from original lines + cleaned text without ever
// mutating chapter.text. Rejects suspicious diffs where too many source chars
// disappear or too few lines anchor.
export function diffCleanedToRemoved(originalLines, cleanedText) {
  const origNonEmpty = originalLines
    .map(line => ({ ...line, norm: normalizeForDiff(line.text) }))
    .filter(line => line.norm.length > 0)
  if (!origNonEmpty.length) return { removedIds: [], guarded: false }

  const cleanedNorms = String(cleanedText ?? '')
    .replace(/\r\n/gu, '\n')
    .split('\n')
    .map(normalizeForDiff)
    .filter(Boolean)

  if (!cleanedNorms.length) {
    return { removedIds: [], guarded: true, reason: 'CLEAN_DIFF_EMPTY_OUTPUT' }
  }

  const origNorms = origNonEmpty.map(line => line.norm)
  const matched = lcsMatchedLeftIndices(origNorms, cleanedNorms)
  const anchorRatio = matched.size / origNonEmpty.length

  const candidateRemoved = []
  let origChars = 0
  let removedChars = 0
  for (let i = 0; i < origNonEmpty.length; i += 1) {
    const len = origNonEmpty[i].norm.length
    origChars += len
    if (!matched.has(i)) {
      candidateRemoved.push(origNonEmpty[i].id)
      removedChars += len
    }
  }

  const removedRatio = origChars > 0 ? removedChars / origChars : 0
  if (removedRatio > CLEAN_DIFF_MAX_REMOVED_RATIO || anchorRatio < CLEAN_DIFF_MIN_ANCHOR_RATIO) {
    return {
      removedIds: [],
      guarded: true,
      reason: 'CLEAN_DIFF_GUARD_TRIGGERED',
      removedRatio,
      anchorRatio,
    }
  }
  return { removedIds: candidateRemoved, guarded: false }
}

function readMetaIdentity(role) {
  const meta = role?.meta && typeof role.meta === 'object' ? role.meta : {}
  const character_id = clipText(meta.cloudCharacterId || meta.character_id || role?.id, 64)
  const name = clipText(role?.name, 40)
  const aliases = Array.isArray(meta.aliases)
    ? meta.aliases.map(a => clipText(a, 40)).filter(Boolean).slice(0, 8)
    : []
  const stable_identity = typeof meta.stableIdentity === 'string'
    ? clipText(meta.stableIdentity, 120)
    : (typeof meta.stable_identity === 'string' ? clipText(meta.stable_identity, 120) : '')
  const personality = clipText(meta.personality, 120)
  return { character_id, name, aliases, stable_identity, personality }
}

function buildKnownCharacter(role, ref = '') {
  const { character_id, name, aliases, stable_identity } = readMetaIdentity(role)
  return {
    ...(ref ? { ref } : {}),
    character_id,
    name,
    ...(aliases.length ? { aliases } : {}),
    ...(stable_identity ? { stable_identity } : {}),
  }
}

function selectKnownCharacters(text, allRoles) {
  const nonNarrator = (allRoles ?? []).filter(role => role && role.id !== NARRATOR.id)
  if (!nonNarrator.length) return { known_characters: [], refToRoleId: new Map() }
  const body = String(text ?? '')
  const matched = []
  const rest = []
  for (const role of nonNarrator) {
    const { name, aliases } = readMetaIdentity(role)
    if (!name) continue
    const hit = body.includes(name) || aliases.some(alias => body.includes(alias))
    if (hit) matched.push(role)
    else rest.push(role)
  }
  const picked = [...matched, ...rest].slice(0, MAX_GATEWAY_CARDS)
  const refToRoleId = new Map()
  const known_characters = picked.map((role, index) => {
    const ref = 'c' + (index + 1)
    refToRoleId.set(ref, role.id)
    return buildKnownCharacter(role, ref)
  })
  return { known_characters, refToRoleId }
}

export function extractChapterMentions(cloudChars, idMap, allRoles) {
  if (!Array.isArray(cloudChars) || !cloudChars.length) return null
  const roleById = new Map((allRoles ?? []).filter(Boolean).map(role => [role.id, role]))
  const out = {}
  for (const char of cloudChars) {
    if (!char || typeof char !== 'object' || !Array.isArray(char.chapter_mentions) || !char.chapter_mentions.length) continue
    const matchedRoleId = typeof char._matchedRoleId === 'string' && char._matchedRoleId ? char._matchedRoleId : ''
    const charId = typeof char.character_id === 'string' ? char.character_id.trim() : ''
    const rawKey = roleNameKey(String(char.name ?? ''))
    const roleId = matchedRoleId
      || (charId && idMap?.byCharId?.[charId])
      || (rawKey && idMap?.byName?.[rawKey])
      || ''
    if (!roleId || roleId === NARRATOR.id) continue
    const role = roleById.get(roleId)
    const excludedKeys = new Set([
      ...(role ? [roleNameKey(role.name)] : []),
      ...(rawKey ? [rawKey] : []),
      ...(Array.isArray(role?.meta?.aliases) ? role.meta.aliases.map(roleNameKey) : []),
    ].filter(Boolean))
    const list = Array.isArray(out[roleId]) ? [...out[roleId]] : []
    const seen = new Set(list.map(item => item.kind + ':' + roleNameKey(item.name)))
    for (const item of char.chapter_mentions) {
      if (!item || typeof item !== 'object') continue
      const name = clipText(String(item.name ?? '').normalize('NFKC'), 48)
      if (!name) continue
      const nameKey = roleNameKey(name)
      if (!nameKey || excludedKeys.has(nameKey)) continue
      const kind = item.kind === 'form' ? 'form' : 'reference'
      const dedupeKey = kind + ':' + nameKey
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      const evidence = clipText(String(item.evidence ?? '').normalize('NFKC'), 160)
      list.push({ name, kind, ...(evidence ? { evidence } : {}) })
      if (list.length >= 8) break
    }
    if (list.length) out[roleId] = list
  }
  return Object.keys(out).length ? out : null
}

function selectChunkCharacters(chunkText, allRoles, idMap, recentRoleIds) {
  const nonNarrator = (allRoles ?? []).filter(role => role && role.id !== NARRATOR.id)
  if (!nonNarrator.length) return []
  const matched = []
  const rest = []
  for (const role of nonNarrator) {
    const { name, aliases } = readMetaIdentity(role)
    if (!name) continue
    const mentioned = chunkText.includes(name)
      || aliases.some(alias => chunkText.includes(alias))
      || recentRoleIds?.has?.(role.id)
    if (mentioned) matched.push(role)
    else rest.push(role)
  }
  return [...matched, ...rest].slice(0, MAX_GATEWAY_CARDS).map((role, index) => {
    const { character_id, name, personality, aliases, stable_identity } = readMetaIdentity(role)
    return {
      ref: 'c' + (index + 1),
      character_id,
      name,
      ...(personality ? { personality } : {}),
      ...(aliases.length ? { aliases } : {}),
      ...(stable_identity ? { stable_identity } : {}),
    }
  })
}

function visibleChapterText(text, removed = []) {
  const hidden = new Set(removed)
  return sourceLines(text)
    .filter(line => !hidden.has(line.id))
    .map(line => line.text)
    .join('\n')
}

function toLineGroups(lines, maxChars) {
  const groups = []
  let current = []
  let chars = 0
  for (const line of lines) {
    if (!line.text.trim() || line.text.length > 1400) continue
    if (current.length && chars + line.text.length > maxChars) {
      groups.push(current)
      current = []
      chars = 0
    }
    current.push(line)
    chars += line.text.length
  }
  if (current.length) groups.push(current)
  return groups
}

function createThrottledSaver(saveFn, intervalMs = CHECKPOINT_THROTTLE_MS) {
  let lastSavedAt = 0
  let pending = null
  let timer = null
  async function flush() {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (!pending) return
    const work = pending
    pending = null
    lastSavedAt = Date.now()
    await work()
  }
  async function schedule(work, immediate = false) {
    pending = work
    const elapsed = Date.now() - lastSavedAt
    if (immediate || elapsed >= intervalMs) {
      await flush()
      return
    }
    if (!timer) {
      timer = setTimeout(() => {
        flush().catch(() => {})
      }, Math.max(0, intervalMs - elapsed))
    }
  }
  return { schedule, flush }
}

function overlapMatch(slice, spoken) {
  const normA = normalizeForDiff(slice).replace(/[「」『』“”"'，。！？、；：,.!?;:]/gu, '')
  const normB = normalizeForDiff(spoken).replace(/[「」『』“”"'，。！？、；：,.!?;:]/gu, '')
  if (!normA || !normB) return false
  if (normA === normB) return true
  const shorter = normA.length <= normB.length ? normA : normB
  const longer = normA.length > normB.length ? normA : normB
  return shorter.length >= 2 && longer.includes(shorter)
}

function expandQuoteWrap(windowText, start, end) {
  if (start <= 0 || end >= windowText.length) return { start, end }
  const left = windowText[start - 1]
  const right = windowText[end]
  for (const [open, close] of QUOTE_PAIRS) {
    if (left === open && right === close) {
      return { start: start - 1, end: end + 1 }
    }
  }
  return { start, end }
}

function resolveCloudRoleId(item, idMap, allRoles) {
  if (item?.character_id && idMap?.byCharId && Object.hasOwn(idMap.byCharId, item.character_id)) {
    return idMap.byCharId[item.character_id]
  }
  const roleName = typeof item?.role === 'string' ? item.role.trim() : ''
  if (!roleName || roleName === NARRATOR.name || roleNameKey(roleName) === roleNameKey(NARRATOR.name)) {
    return NARRATOR.id
  }
  const key = roleNameKey(roleName)
  if (idMap?.byName && Object.hasOwn(idMap.byName, key)) {
    return idMap.byName[key]
  }
  for (const role of allRoles ?? []) {
    if (!role) continue
    if (roleNameKey(role.name) === key) return role.id
    if (Array.isArray(role.meta?.aliases) && role.meta.aliases.some(alias => roleNameKey(alias) === key)) {
      return role.id
    }
  }
  return NARRATOR.id
}

export function anchorCloudItems(windowText, windowStart, items, idMap, allRoles, { initialCursor = 0 } = {}) {
  const occupied = []
  let cursor = windowStart + initialCursor
  const lines = []
  for (const item of items ?? []) {
    const content = stripSpeakerMarkup(item?.content ?? '')
    if (!content.trim() || isSeparator(content)) continue
    const roleId = resolveCloudRoleId(item, idMap, allRoles)
    const emotion = EMOTIONS.includes(item?.emotion) ? item.emotion : 'neutral'
    const intensity = Number.isInteger(item?.intensity) && item.intensity >= 0 && item.intensity <= 3 ? item.intensity : 0
    const instruct = normalizeInstruct(item?.instruction ?? item?.instruct ?? '')

    let anchored = null
    const rawStart = item?.source_start
    const rawEnd = item?.source_end
    if (Number.isInteger(rawStart) && Number.isInteger(rawEnd)
      && rawStart >= 0 && rawEnd <= windowText.length && rawEnd > rawStart) {
      const wrapped = expandQuoteWrap(windowText, rawStart, rawEnd)
      const slice = windowText.slice(wrapped.start, wrapped.end)
      const absStart = windowStart + wrapped.start
      const absEnd = windowStart + wrapped.end
      if (slice.trim() && overlapMatch(slice, content)) {
        const collides = occupied.some(range => absStart < range.end && absEnd > range.start)
        if (!collides) {
          anchored = {
            start: absStart,
            end: absEnd,
            source: slice,
            content,
            edited: false,
          }
          occupied.push({ start: absStart, end: absEnd })
          cursor = Math.max(cursor, absEnd)
        }
      }
    }

    if (!anchored) {
      const fallback = alignLine(
        windowText,
        windowStart,
        typeof item?.anchor === 'string' && item.anchor ? item.anchor : content,
        content,
        typeof item?.role === 'string' && item.role ? item.role : NARRATOR.name,
        occupied,
        cursor,
      )
      if (!fallback) continue
      cursor = Math.max(cursor, fallback.cursor ?? 0)
      occupied.push({ start: fallback.start, end: fallback.end })
      anchored = {
        start: fallback.start,
        end: fallback.end,
        source: fallback.source,
        content: fallback.content || content,
        edited: true,
        autoGenerated: true,
      }
    }

    lines.push({
      start: anchored.start,
      end: anchored.end,
      source: anchored.source,
      content: anchored.content,
      roleId,
      emotion,
      intensity,
      ...(instruct ? { instruct } : {}),
      ...(anchored.edited ? { edited: true } : {}),
      ...(anchored.autoGenerated ? { autoGenerated: true } : {}),
    })
  }
  return lines
}

const CLOUD_GAP_MAX_RATIO = 0.15
const CLOUD_GAP_MAX_SINGLE_CHARS = 200

function speakableLen(text) {
  return String(text ?? '').replace(/\s+/gu, '').length
}

export function fillCloudGapsAsNarrator(chapterText, scriptLines, gaps, nextLineId = 0) {
  const body = String(chapterText ?? '')
  const linesList = Array.isArray(scriptLines) ? [...scriptLines] : []
  const chapterLines = sourceLines(body)
  const lineOf = start => chapterLines.find(line => start >= line.start && start < line.start + line.text.length)?.id ?? 0
  let nextId = Number.isSafeInteger(nextLineId) && nextLineId >= 0 ? nextLineId : 0
  let filledCount = 0
  for (const gap of gaps ?? []) {
    if (!Number.isSafeInteger(gap?.start) || !Number.isSafeInteger(gap?.end) || gap.end <= gap.start) continue
    const slice = body.slice(gap.start, gap.end)
    const trimmed = slice.trim()
    if (!trimmed || isSeparator(trimmed)) continue
    const collides = linesList.some(item => Number.isSafeInteger(item?.start) && Number.isSafeInteger(item?.end) && gap.start < item.end && gap.end > item.start)
    if (collides) continue
    linesList.push({
      id: nextId++,
      line: lineOf(gap.start),
      start: gap.start,
      end: gap.end,
      source: slice,
      content: trimmed,
      roleId: NARRATOR.id,
      emotion: 'neutral',
      intensity: 0,
      autoFilledGap: true,
    })
    filledCount += 1
  }
  linesList.sort((a, b) => a.start - b.start || a.id - b.id)
  return { lines: linesList, filledCount, nextLineId: nextId }
}

export function classifyCloudGaps(chapterText, removed = [], chunks = [], gaps = []) {
  const totalSpeakable = speakableLen(visibleChapterText(chapterText, removed))
  let gapChars = 0
  let maxGapChars = 0
  for (const gap of gaps ?? []) {
    if (!Number.isSafeInteger(gap?.start) || !Number.isSafeInteger(gap?.end) || gap.end <= gap.start) continue
    const len = speakableLen(String(chapterText ?? '').slice(gap.start, gap.end))
    gapChars += len
    if (len > maxGapChars) maxGapChars = len
  }
  const hasEmptyChunk = Array.isArray(chunks) && chunks.some(chunk => chunk?.done && (!Array.isArray(chunk.lines) || chunk.lines.length === 0))
  const severe = hasEmptyChunk
    || maxGapChars >= CLOUD_GAP_MAX_SINGLE_CHARS
    || (totalSpeakable > 0 && gapChars / totalSpeakable >= CLOUD_GAP_MAX_RATIO)
  return { severe, totalSpeakable, gapChars, maxGapChars, hasEmptyChunk }
}

export function reopenCloudGappedChunks(progress) {
  if (!Array.isArray(progress?.cloudChunks) || !Array.isArray(progress?.gaps) || !progress.gaps.length) return false
  let reopened = false
  for (const chunk of progress.cloudChunks) {
    if (!chunk) continue
    const overlapsGap = progress.gaps.some(gap =>
      Number.isSafeInteger(gap?.start) && Number.isSafeInteger(gap?.end)
      && chunk.start < gap.end && chunk.end > gap.start)
    const emptyDone = chunk.done && (!Array.isArray(chunk.lines) || chunk.lines.length === 0)
    if (overlapsGap || emptyDone) {
      chunk.done = false
      chunk.lines = []
      reopened = true
    }
  }
  progress.castDone = progress.cloudChunks.filter(chunk => chunk?.done).length
  progress.gaps = []
  return reopened
}

function buildRoleLookups(roles) {
  const byCharId = {}
  const byName = {}
  for (const role of roles ?? []) {
    if (!role) continue
    const cloudId = role.meta?.cloudCharacterId || role.meta?.character_id
    if (cloudId) byCharId[cloudId] = role.id
    byName[roleNameKey(role.name)] = role.id
    for (const alias of role.meta?.aliases ?? []) {
      if (typeof alias === 'string' && alias.trim()) {
        byName[roleNameKey(alias)] = byName[roleNameKey(alias)] ?? role.id
      }
    }
  }
  return { byCharId, byName }
}

function normalizeProvisionalRoles(raw) {
  const out = []
  const seen = new Set()
  for (const entry of Array.isArray(raw) ? raw : []) {
    const name = typeof entry === 'string' ? entry.trim() : (typeof entry?.name === 'string' ? entry.name.trim() : '')
    if (!name) continue
    const key = roleNameKey(name)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push({ name: clipText(name, 40) })
    if (out.length >= MAX_PROVISIONAL_ROLES) break
  }
  return out
}

function unpackSSEFrame(frame, legacyEvent) {
  if (typeof legacyEvent === 'string') return { event: legacyEvent, data: frame }
  if (frame && typeof frame === 'object' && Object.hasOwn(frame, 'data')) {
    return { event: typeof frame.event === 'string' ? frame.event : 'message', data: frame.data }
  }
  return { event: 'message', data: frame }
}

export function createCloudEditorialProvider(gateway, {
  cleanWindow = CLOUD_CLEAN_WINDOW,
  extractChars = CLOUD_EXTRACT_WINDOW,
} = {}) {
  async function assertGateway() {
    const resolved = typeof gateway === 'function' ? await gateway() : gateway
    return resolved?.client ?? resolved
  }

  return {
    id: 'laivox-cloud',
    label: 'LaiVox 精编',
    qualityTier: 'cloud',
    supportsStreaming: true,
    isCloud: true,

    async cleanChapter(input, ctx = {}) {
      const client = await assertGateway()
      if (!client || typeof client.aiClean !== 'function') throw new Error('LAIVOX_AI_UNAVAILABLE')
      const { chapter, checkpoint: progress = {} } = input
      const { signal, beforeNext, onProgress, onAttempt } = ctx
      const lang = detectCloudLanguage(chapter.text)
      const groups = toLineGroups(sourceLines(chapter.text), cleanWindow)
      progress.clean ??= []
      progress.cleanTotal = groups.length
      progress.cleanDone = progress.clean.length
      progress.stage = 'cleaning'
      progress.stageStartedAt = Date.now()
      if (typeof onProgress === 'function') await onProgress({ stage: 'cleaning', cleanDone: progress.cleanDone, cleanTotal: progress.cleanTotal })

      let prevContext = typeof progress.cloudCleanPrevContext === 'string' ? progress.cloudCleanPrevContext : ''
      const saver = createThrottledSaver(async () => {
        if (typeof onProgress === 'function') await onProgress({})
      })

      for (let index = progress.clean.length; index < groups.length; index += 1) {
        if (beforeNext) await beforeNext()
        signal?.throwIfAborted()
        const group = groups[index]
        const chunkText = group.map(line => line.text).join('\n')
        progress.aiRequests = (progress.aiRequests ?? 0) + 1
        progress.aiChars = (progress.aiChars ?? 0) + chunkText.length
        progress.aiDispatch = { phase: 'clean', index, provider: 'laivox-cloud' }
        await saver.schedule(async () => { if (typeof onProgress === 'function') await onProgress({}) }, true)

        const started = Date.now()
        let resultContent = ''
        let deltaBuffer = ''
        try {
          const response = await withCloudBackoff(
            () => client.aiClean({
              chunk: chunkText,
              chunk_index: index,
              total_chunks: groups.length,
              prev_context: tailCodePoints(prevContext),
              ...lang,
            }, {
              signal,
              onEvent(frame, legacyEvent) {
                const { event, data } = unpackSSEFrame(frame, legacyEvent)
                if (event === 'result' && typeof data?.content === 'string') {
                  resultContent = data.content
                } else if (event === 'progress') {
                  progress.cloudPhase = data?.phase ?? 'clean'
                } else if (event === 'message' || !event) {
                  const piece = data?.choices?.[0]?.delta?.content ?? data?.delta ?? data?.content_delta
                  if (typeof piece === 'string') deltaBuffer += piece
                  if (typeof data?.content === 'string' && !resultContent) resultContent = data.content
                }
                saver.schedule(() => {}).catch(() => {})
              },
            }),
            { signal },
          )
          await saver.flush()
          resultContent = resultContent
            || (typeof response?.content === 'string' ? response.content : '')
            || deltaBuffer
          const diff = diffCleanedToRemoved(group, resultContent)
          if (diff.guarded) progress.cleanDiffGuardTriggered = true
          progress.clean.push(diff.removedIds)
          progress.cleanDone = progress.clean.length
          prevContext = resultContent || chunkText
          progress.cloudCleanPrevContext = tailCodePoints(prevContext)
          if (typeof onAttempt === 'function') {
            onAttempt({ phase: 'clean', batch: index, model: 'laivox-cloud', count: progress.aiRequests, ms: Date.now() - started, reason: 'stop' })
          }
        } catch (error) {
          await saver.flush()
          if (typeof onAttempt === 'function') {
            onAttempt({ phase: 'clean', batch: index, model: 'laivox-cloud', count: progress.aiRequests, ms: Date.now() - started, reason: error?.message, interrupted: Boolean(signal?.aborted) })
          }
          throw error
        } finally {
          delete progress.aiDispatch
        }
        await saver.schedule(async () => { if (typeof onProgress === 'function') await onProgress({}) }, true)
      }
      delete progress.cloudPhase
      return progress.clean.flat()
    },

    async script(input, ctx = {}) {
      const client = await assertGateway()
      if (!client || typeof client.aiMetadataStream !== 'function' || typeof client.aiScriptwriter !== 'function') {
        throw new Error('LAIVOX_AI_UNAVAILABLE')
      }
      const { chapter, removed = [], roles: initialRoles = [], checkpoint: progress = {} } = input
      const { library, signal, beforeNext, onProgress, onBatch, onAttempt } = ctx
      const lang = detectCloudLanguage(chapter.text)
      const saver = createThrottledSaver(async () => {
        if (typeof onProgress === 'function') await onProgress({})
      })

      if (library) await library.addRoles(chapter.book, [NARRATOR])
      let allRoles = library ? await library.roles(chapter.book) : initialRoles
      let idMap = progress.cloudIdMap ?? buildRoleLookups(allRoles)

      if (!progress.cloudMetaDone) {
        if (beforeNext) await beforeNext()
        signal?.throwIfAborted()
        progress.stage = 'metadata'
        progress.stageStartedAt = Date.now()
        progress.cloudMetaDone = false
        progress.cloudPhase = 'connecting'
        progress.aiRequests = (progress.aiRequests ?? 0) + 1
        const metaContent = visibleChapterText(chapter.text, removed)
        progress.aiChars = (progress.aiChars ?? 0) + metaContent.length
        progress.aiDispatch = { phase: 'metadata', index: 0, provider: 'laivox-cloud' }
        await saver.schedule(async () => { if (typeof onProgress === 'function') await onProgress({}) }, true)
        const { known_characters, refToRoleId } = selectKnownCharacters(metaContent, allRoles)
        const started = Date.now()
        let metaResult = null
        try {
          const response = await withCloudBackoff(
            () => client.aiMetadataStream({
              content: metaContent,
              ...lang,
              known_characters,
            }, {
              signal,
              onEvent(frame, legacyEvent) {
                const { event, data } = unpackSSEFrame(frame, legacyEvent)
                if (event === 'result' && data && typeof data === 'object') {
                  metaResult = data
                } else if (event === 'progress') {
                  progress.cloudPhase = data?.phase ?? 'metadata'
                }
                saver.schedule(() => {}).catch(() => {})
              },
            }),
            { signal },
          )
          await saver.flush()
          const meta = metaResult ?? response
          const rawCloudChars = Array.isArray(meta?.characters) ? meta.characters : []
          const cloudChars = rawCloudChars.map(char => {
            if (!char || typeof char !== 'object') return char
            const existingRef = typeof char.existing_ref === 'string' ? char.existing_ref.trim() : ''
            const matchedRoleId = existingRef && refToRoleId.has(existingRef) ? refToRoleId.get(existingRef) : ''
            return matchedRoleId ? { ...char, _matchedRoleId: matchedRoleId } : char
          })
          if (library && typeof library.mergeCloudRoles === 'function' && cloudChars.length) {
            const merged = await library.mergeCloudRoles(chapter.book, cloudChars)
            allRoles = merged.roles ?? await library.roles(chapter.book)
            idMap = merged.idMap ?? buildRoleLookups(allRoles)
          } else {
            idMap = buildRoleLookups(allRoles)
          }
          const chapterMentions = extractChapterMentions(cloudChars, idMap, allRoles)
          if (chapterMentions) progress.cloudChapterMentions = chapterMentions
          else delete progress.cloudChapterMentions
          progress.cloudMetaDone = true
          progress.cloudIdMap = idMap
          if (typeof onAttempt === 'function') {
            onAttempt({ phase: 'metadata', batch: 0, model: 'laivox-cloud', count: progress.aiRequests, ms: Date.now() - started, reason: 'stop' })
          }
        } catch (error) {
          await saver.flush()
          if (typeof onAttempt === 'function') {
            onAttempt({ phase: 'metadata', batch: 0, model: 'laivox-cloud', count: progress.aiRequests, ms: Date.now() - started, reason: error?.message, interrupted: Boolean(signal?.aborted) })
          }
          throw error
        } finally {
          delete progress.aiDispatch
        }
        await saver.schedule(async () => { if (typeof onProgress === 'function') await onProgress({}) }, true)
        if (beforeNext) await beforeNext()
        signal?.throwIfAborted()
      }

      delete progress.cloudPhase
      const windows = extractSourceWindows(chapter.text, removed, input.extractChars ?? extractChars)
      progress.stage = 'scripting'
      progress.stageStartedAt = Date.now()
      progress.cloudPhase = 'connecting_script'
      progress.cloudChunks ??= windows.map(win => ({
        start: win.start,
        end: win.end,
        text: win.text,
        done: false,
        lines: [],
      }))
      if (Array.isArray(progress.gaps) && progress.gaps.length > 0) {
        const prevVerdict = classifyCloudGaps(chapter.text, removed, progress.cloudChunks, progress.gaps)
        const allDone = progress.cloudChunks.length > 0 && progress.cloudChunks.every(chunk => chunk.done)
        if (prevVerdict.severe || !allDone) {
          reopenCloudGappedChunks(progress)
          await saver.schedule(async () => { if (typeof onProgress === 'function') await onProgress({}) }, true)
        }
      }
      progress.castTotal = progress.cloudChunks.length
      progress.castDone = progress.cloudChunks.filter(chunk => chunk.done).length
      await saver.schedule(async () => { if (typeof onProgress === 'function') await onProgress({}) }, true)

      const chapterLines = sourceLines(chapter.text)
      const lineOf = start => chapterLines.find(line => start >= line.start && start < line.start + line.text.length)?.id ?? 0
      let nextLineId = progress.nextLineId ?? progress.cloudChunks
        .flatMap(chunk => chunk.lines ?? [])
        .reduce((max, line) => Math.max(max, Number.isSafeInteger(line.id) ? line.id + 1 : 0), 0)

      const provisionalRoles = normalizeProvisionalRoles(progress.cloudProvisionalRoles)
      const recentNarrationInstructions = Array.isArray(progress.cloudNarrationInstructions)
        ? [...progress.cloudNarrationInstructions]
        : []
      let prevContext = ''
      let prevTailItems = []

      const priorLines = progress.cloudChunks.filter(c => c.done).flatMap(c => c.lines ?? [])
      if (priorLines.length && typeof onBatch === 'function') {
        await onBatch(priorLines)
      }

      for (let index = 0; index < progress.cloudChunks.length; index += 1) {
        const chunk = progress.cloudChunks[index]
        if (chunk.done) {
          prevContext = tailCodePoints(chunk.text)
          const roleNameById = new Map(allRoles.map(role => [role.id, role.name]))
          prevTailItems = (chunk.lines ?? []).slice(-MAX_PREV_TAIL_ITEMS).map(line => {
            const matchedRole = allRoles.find(r => r.id === line.roleId)
            return {
              character_id: matchedRole?.meta?.cloudCharacterId || matchedRole?.meta?.character_id || line.roleId,
              role: roleNameById.get(line.roleId) ?? NARRATOR.name,
              content: line.content,
              instruction: line.instruct ?? '',
            }
          })
          continue
        }

        if (beforeNext) await beforeNext()
        signal?.throwIfAborted()
        if (library) allRoles = await library.roles(chapter.book)
        const recentRoleIds = new Set(prevTailItems.map(item => idMap?.byCharId?.[item.character_id] ?? item.character_id).filter(Boolean))
        const chunk_characters = selectChunkCharacters(chunk.text, allRoles, idMap, recentRoleIds)

        progress.aiRequests = (progress.aiRequests ?? 0) + 1
        progress.aiChars = (progress.aiChars ?? 0) + chunk.text.length
        progress.aiDispatch = { phase: 'cast', index, provider: 'laivox-cloud' }
        await saver.schedule(async () => { if (typeof onProgress === 'function') await onProgress({}) }, true)

        const started = Date.now()
        const streamedItems = []
        let resultScript = null
        try {
          const response = await withCloudBackoff(
            () => client.aiScriptwriter({
              chunk: chunk.text,
              chunk_index: index,
              total_chunks: progress.cloudChunks.length,
              prev_context: prevContext,
              prev_tail_items: prevTailItems.slice(-MAX_PREV_TAIL_ITEMS),
              chunk_characters,
              provisional_roles: provisionalRoles.slice(0, MAX_PROVISIONAL_ROLES),
              narration_instructions: recentNarrationInstructions.slice(-MAX_NARRATION_INSTRUCTIONS),
              ...lang,
              speaker_review: 'manual',
              include_source_offsets: true,
            }, {
              signal,
              onEvent(frame, legacyEvent) {
                const { event, data } = unpackSSEFrame(frame, legacyEvent)
                if (event === 'script_items') {
                  const items = Array.isArray(data?.new_items)
                    ? data.new_items
                    : (Array.isArray(data?.script_items) ? data.script_items : [])
                  if (items.length) {
                    streamedItems.push(...items)
                    if (progress.cloudPhase === 'connecting_script') progress.cloudPhase = 'streaming'
                  }
                  progress.scriptedLines = Number.isInteger(data?.all_count) ? data.all_count : streamedItems.length
                } else if (event === 'phase') {
                  progress.cloudPhase = typeof data?.phase === 'string' ? data.phase : null
                } else if (event === 'result' && Array.isArray(data?.script)) {
                  resultScript = data.script
                }
                saver.schedule(() => {}).catch(() => {})
              },
            }),
            { signal },
          )
          await saver.flush()
          const rawItems = resultScript
            ?? (Array.isArray(response?.script) ? response.script : streamedItems)

          const provisionalNew = []
          const knownNameSet = new Set(allRoles.map(role => roleNameKey(role.name)))
          for (const item of rawItems) {
            const roleName = typeof item?.role === 'string' ? item.role.trim() : ''
            if (!roleName || roleNameKey(roleName) === roleNameKey(NARRATOR.name)) continue
            if (!knownNameSet.has(roleNameKey(roleName)) && !idMap?.byName?.[roleNameKey(roleName)]) {
              if (!provisionalRoles.some(p => roleNameKey(p.name) === roleNameKey(roleName))) {
                provisionalRoles.push({ name: clipText(roleName, 40) })
              }
              if (library && typeof library.mergeCloudRoles === 'function') {
                provisionalNew.push({
                  character_id: typeof item?.character_id === 'string' ? item.character_id : '',
                  name: roleName,
                })
              }
            }
          }
          if (provisionalRoles.length > MAX_PROVISIONAL_ROLES) {
            provisionalRoles.splice(0, provisionalRoles.length - MAX_PROVISIONAL_ROLES)
          }
          if (library && typeof library.mergeCloudRoles === 'function' && provisionalNew.length) {
            const merged = await library.mergeCloudRoles(chapter.book, provisionalNew)
            allRoles = merged.roles ?? await library.roles(chapter.book)
            idMap = merged.idMap ?? buildRoleLookups(allRoles)
            progress.cloudIdMap = idMap
          }

          const anchored = anchorCloudItems(chunk.text, chunk.start, rawItems, idMap, allRoles)
          const batchLines = anchored.map(line => ({
            ...line,
            id: nextLineId++,
            line: lineOf(line.start),
          }))

          chunk.lines = batchLines
          chunk.done = true
          progress.nextLineId = nextLineId
          progress.castDone = progress.cloudChunks.filter(item => item.done).length
          progress.cloudProvisionalRoles = provisionalRoles.slice(0, MAX_PROVISIONAL_ROLES)

          const roleNameById = new Map(allRoles.map(role => [role.id, role.name]))
          prevContext = tailCodePoints(chunk.text)
          prevTailItems = batchLines.slice(-MAX_PREV_TAIL_ITEMS).map(line => {
            const matchedRole = allRoles.find(r => r.id === line.roleId)
            return {
              character_id: matchedRole?.meta?.cloudCharacterId || matchedRole?.meta?.character_id || line.roleId,
              role: roleNameById.get(line.roleId) ?? NARRATOR.name,
              content: line.content,
              instruction: line.instruct ?? '',
            }
          })
          for (const line of batchLines) {
            if (line.roleId === NARRATOR.id && line.instruct && !recentNarrationInstructions.includes(line.instruct)) {
              recentNarrationInstructions.push(line.instruct)
            }
          }
          if (recentNarrationInstructions.length > MAX_NARRATION_INSTRUCTIONS) {
            recentNarrationInstructions.splice(0, recentNarrationInstructions.length - MAX_NARRATION_INSTRUCTIONS)
          }
          progress.cloudNarrationInstructions = recentNarrationInstructions

          const allDoneLines = progress.cloudChunks.filter(item => item.done).flatMap(item => item.lines ?? [])
          progress.scriptedLines = allDoneLines.length
          progress.extractLines = allDoneLines.map(line => ({
            start: line.start,
            end: line.end,
            roleId: line.roleId,
            emotion: line.emotion,
            ...(line.instruct ? { instruct: line.instruct } : {}),
          }))

          if (typeof onAttempt === 'function') {
            onAttempt({ phase: 'cast', batch: index, model: 'laivox-cloud', count: progress.aiRequests, ms: Date.now() - started, reason: 'stop' })
          }
          if (typeof onBatch === 'function' && allDoneLines.length) {
            await onBatch(allDoneLines)
          }
        } catch (error) {
          await saver.flush()
          if (typeof onAttempt === 'function') {
            onAttempt({ phase: 'cast', batch: index, model: 'laivox-cloud', count: progress.aiRequests, ms: Date.now() - started, reason: error?.message, interrupted: Boolean(signal?.aborted) })
          }
          throw error
        } finally {
          delete progress.aiDispatch
        }
        await saver.schedule(async () => { if (typeof onProgress === 'function') await onProgress({}) }, true)
      }

      let scriptLines = progress.cloudChunks
        .flatMap(chunk => chunk.lines ?? [])
        .sort((a, b) => a.start - b.start || a.id - b.id)
      let gaps = uncoveredSpeakable(chapter.text, scriptLines, removed, [])
      if (gaps.length > 0) {
        const verdict = classifyCloudGaps(chapter.text, removed, progress.cloudChunks, gaps)
        if (!verdict.severe) {
          const filled = fillCloudGapsAsNarrator(chapter.text, scriptLines, gaps, nextLineId)
          scriptLines = filled.lines
          nextLineId = filled.nextLineId
          progress.nextLineId = nextLineId
          progress.cloudFilledGaps = filled.filledCount
          progress.scriptedLines = scriptLines.length
          progress.extractLines = scriptLines.map(line => ({
            start: line.start,
            end: line.end,
            roleId: line.roleId,
            emotion: line.emotion,
            ...(line.instruct ? { instruct: line.instruct } : {}),
          }))
          gaps = []
          progress.gaps = []
        } else {
          progress.gaps = gaps
          progress.cloudFilledGaps = 0
        }
      } else {
        progress.gaps = []
      }
      await saver.schedule(async () => { if (typeof onProgress === 'function') await onProgress({}) }, true)
      if (beforeNext) await beforeNext()
      signal?.throwIfAborted()
      delete progress.cloudPhase
      const chapterMentions = progress.cloudChapterMentions && Object.keys(progress.cloudChapterMentions).length
        ? progress.cloudChapterMentions
        : null
      return {
        version: 3,
        lines: scriptLines,
        roles: allRoles,
        ...(chapterMentions ? { chapterMentions } : {}),
        gaps,
        omittedRanges: [],
        usage: {
          requests: progress.aiRequests ?? 0,
          chars: progress.aiChars ?? 0,
          tokens: progress.aiTokens,
        },
      }
    },

    async reviewSpeakers(input, { signal, onProgress } = {}) {
      const client = await assertGateway()
      if (!client || typeof client.aiSpeakerReview !== 'function') {
        throw new Error('LAIVOX_AI_UNAVAILABLE')
      }
      const { chapter, roles = [], startIndex = 0 } = input
      const lines = Array.isArray(chapter?.editorial?.lines) ? chapter.editorial.lines : []
      if (!lines.length) {
        return { windows: 0, suggestions: [], failed: 0, skippedWindows: [], resumeIndex: null }
      }
      const lang = detectCloudLanguage(chapter.text)
      const roleNameById = new Map((roles ?? []).map(role => [role.id, role.name]))
      roleNameById.set(NARRATOR.id, NARRATOR.name)
      let cursor = Number.isInteger(startIndex) && startIndex >= 0 && startIndex < lines.length ? startIndex : 0
      let slicedEntries = []
      while (cursor < lines.length) {
        const batchEntries = lines
          .slice(cursor, cursor + MAX_SPEAKER_REVIEW_ITEMS)
          .map((line, offset) => ({ line, index: cursor + offset }))
          .filter(entry => entry.line?.roleId !== NARRATOR.id)
        if (batchEntries.length) {
          slicedEntries = batchEntries
          break
        }
        cursor += MAX_SPEAKER_REVIEW_ITEMS
      }
      if (!slicedEntries.length) {
        return { windows: 0, suggestions: [], failed: 0, skippedWindows: [], resumeIndex: null }
      }
      const safeStart = cursor
      const items = slicedEntries.map(({ line, index }) => ({
        index,
        role: roleNameById.get(line.roleId) ?? NARRATOR.name,
        content: stripSpeakerMarkup(stripDisplayMarkup(line.content ?? line.source ?? '')),
      }))
      const lineByGlobalIndex = new Map(slicedEntries.map(({ line, index }) => [index, line]))

      const rawVisible = stripSpeakerMarkup(stripDisplayMarkup(visibleChapterText(chapter.text, chapter?.editorial?.removed ?? [])))
      const content = [...rawVisible].length > MAX_SPEAKER_REVIEW_CHARS
        ? [...rawVisible].slice(0, MAX_SPEAKER_REVIEW_CHARS).join('')
        : rawVisible

      const chunk_characters = selectChunkCharacters(content, roles)

      const suggestions = []
      const skippedWindows = []
      let summary = { windows: 0, failed: 0, resumeIndex: null }

      const response = await withCloudBackoff(
        () => client.aiSpeakerReview({
          content,
          ...lang,
          chunk_characters,
          items,
          start_index: safeStart,
        }, {
          signal,
          onEvent(frame, legacyEvent) {
            const { event, data } = unpackSSEFrame(frame, legacyEvent)
            if (event === 'progress' && typeof onProgress === 'function') {
              onProgress({ done: data?.done ?? 0, total: data?.total ?? 0 })
            } else if (event === 'window_skipped') {
              skippedWindows.push({ window: data?.window ?? null, reason: data?.reason ?? 'skipped' })
            } else if (event === 'suggestions' && Array.isArray(data?.fixes)) {
              for (const fix of data.fixes) {
                const targetLine = lineByGlobalIndex.get(fix?.index)
                if (!targetLine) continue
                suggestions.push({
                  lineId: targetLine.id,
                  index: fix.index,
                  from: fix.from ?? roleNameById.get(targetLine.roleId) ?? NARRATOR.name,
                  to: fix.to ?? '',
                  character_id: fix.character_id ?? '',
                  narration: Boolean(fix.narration),
                  evidence: fix.evidence ?? '',
                  window: data?.window ?? null,
                })
              }
            } else if (event === 'done') {
              summary = {
                windows: Number.isInteger(data?.windows) ? data.windows : summary.windows,
                failed: Number.isInteger(data?.failed) ? data.failed : summary.failed,
                resumeIndex: Number.isInteger(data?.resume_index) ? data.resume_index : null,
              }
            }
          },
        }),
        { signal },
      )

      if (Number.isInteger(response?.windows)) summary.windows = response.windows
      if (Number.isInteger(response?.failed)) summary.failed = response.failed
      if (Number.isInteger(response?.resume_index)) summary.resumeIndex = response.resume_index

      return {
        windows: summary.windows,
        failed: summary.failed,
        resumeIndex: summary.resumeIndex,
        skippedWindows,
        suggestions,
      }
    },
  }
}
