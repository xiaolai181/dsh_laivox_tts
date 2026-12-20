// LaiVox usage: read the state, and (for accounts still on usage days) open the
// next day after the user confirmed it. Opening a day can use up a membership day,
// so the plugin never does it on its own. The target, window and idempotency key
// are fixed when the dialog opens and reused on retries: a retry after a lost
// response then repeats the same request instead of opening one more day.
// Pool accounts and pack keys have no days to open: the allowance is granted up
// front and lasts until it runs out or expires.
import { isAllowedPairAuthorizeUrl, PACK_PAGE, requestPairPoll, requestPairStart } from './client.mjs'

const featureOn = status => status?.features?.usage === true

const minutes = value => typeof value === 'number' && Number.isFinite(value) ? value : null
const safeNonNegInt = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
const text = value => typeof value === 'string' ? value : null
const ledgerOf = value => value === 'pack' ? 'pack' : 'membership'

function amountsFrom(granted, billed, reserved, remaining) {
  const g = safeNonNegInt(granted)
  const b = safeNonNegInt(billed)
  const rsv = safeNonNegInt(reserved)
  const rem = safeNonNegInt(remaining)
  if (!g || b === null || rsv === null || rem === null) return null
  return { granted: g, billed: b, reserved: rsv, remaining: rem }
}

function poolAmounts(data, tts) {
  const poolTts = data?.pool?.tts
  return amountsFrom(poolTts?.granted, poolTts?.billed, poolTts?.reserved, poolTts?.remaining)
    ?? amountsFrom(tts.nominal_per_day, tts.billed, tts.reserved, tts.remaining)
}

function dayAmounts(tts, state, daysAuthorized) {
  if (state !== 'active' && state !== 'provisional') return null
  if (!Number.isSafeInteger(daysAuthorized) || daysAuthorized <= 0) return null
  const nominal = safeNonNegInt(tts.nominal_per_day)
  if (!nominal) return null
  const granted = nominal * daysAuthorized
  if (!Number.isSafeInteger(granted) || granted <= 0) return null
  return amountsFrom(granted, tts.billed, tts.reserved, tts.remaining)
}

function paceView(pace) {
  if (!pace || typeof pace !== 'object') return null
  const remaining = Number(pace.remaining)
  return {
    windowHours: Number(pace.window_hours) > 0 ? Number(pace.window_hours) : 5,
    cap: Number(pace.cap) || 0,
    billed: Number(pace.billed) || 0,
    reserved: Number(pace.reserved) || 0,
    remaining: Number.isFinite(remaining) ? remaining : 0,
    minutesLeft: Number.isFinite(Number(pace.minutes_left)) ? Number(pace.minutes_left) : (Number.isFinite(remaining) ? Math.floor(remaining / 6000) : 0),
    resetAt: typeof pace.reset_at === 'string' ? pace.reset_at : null,
    active: pace.active === true,
  }
}

// The pool block of the gateway's usage answer (pool accounts and pack keys).
function poolView(pool) {
  if (!pool || typeof pool !== 'object') return null
  const view = {
    kind: typeof pool.kind === 'string' ? pool.kind : '',
    endsAt: text(pool.ends_at),
    usedPct: minutes(pool.used_pct) ?? 0,
    renewAllowed: pool.renew_allowed === true,
    thresholdPct: minutes(pool.renew_threshold_pct) || 90,
  }
  const pace = paceView(pool.pace)
  if (pace) view.pace = pace
  return view
}

function aiResourceView(ai) {
  if (!ai || typeof ai !== 'object') return null
  return {
    unlimited: ai.unlimited === true,
    granted: safeNonNegInt(ai.granted) ?? 0,
    billed: safeNonNegInt(ai.billed) ?? 0,
    reserved: safeNonNegInt(ai.reserved) ?? 0,
    remaining: safeNonNegInt(ai.remaining) ?? 0,
    remainingPct: minutes(ai.remaining_pct) ?? 0,
    usedPct: minutes(ai.used_pct) ?? 0,
    zhCharsLeft: safeNonNegInt(ai.zh_chars_left) ?? 0,
    enWordsLeft: safeNonNegInt(ai.en_words_left) ?? 0,
  }
}

function aiPackView(pack) {
  if (!pack || typeof pack !== 'object') return null
  return {
    exists: pack.exists === true,
    active: pack.active === true,
    held: pack.held === true,
    tier: typeof pack.tier === 'string' ? pack.tier : '',
    granted: safeNonNegInt(pack.granted) ?? 0,
    billed: safeNonNegInt(pack.billed) ?? 0,
    reserved: safeNonNegInt(pack.reserved) ?? 0,
    remaining: safeNonNegInt(pack.remaining) ?? 0,
    usedPct: minutes(pack.used_pct) ?? 0,
    zhCharsLeft: safeNonNegInt(pack.zh_chars_left) ?? 0,
    enWordsLeft: safeNonNegInt(pack.en_words_left) ?? 0,
    endsAt: text(pack.ends_at),
    renewAllowed: pack.renew_allowed === true,
  }
}

// The part of the gateway's usage status the interface shows.
export function usageView(data) {
  const tts = data?.tts ?? {}
  const window = data?.window ?? null
  const authorize = data?.authorize ?? {}
  const model = data?.model === 'pool' ? 'pool' : 'day'
  const state = typeof data?.state === 'string' ? data.state : 'none'
  const unlimited = tts.unlimited === true
  const daysAuthorized = Number.isInteger(window?.days_authorized) ? window.days_authorized : 0
  const nominalPerDay = !unlimited && safeNonNegInt(tts.nominal_per_day) > 0 ? tts.nominal_per_day : null
  const amounts = unlimited || state === 'hold' ? null
    : model === 'pool' ? poolAmounts(data, tts) : dayAmounts(tts, state, daysAuthorized)
  return {
    model,
    ledger: ledgerOf(data?.ledger),
    pool: model === 'pool' ? poolView(data?.pool) : null,
    ai: aiResourceView(data?.pool?.ai ?? data?.ai),
    aiPack: aiPackView(data?.ai_pack),
    state,
    plan: typeof data?.plan === 'string' ? data.plan : 'none',
    unlimited,
    minutesLeft: minutes(tts.minutes_left),
    remainingPct: minutes(tts.remaining_pct),
    usedUp: !unlimited && minutes(tts.remaining) !== null && minutes(tts.remaining) <= 0,
    amounts,
    nominalPerDay,
    windowId: typeof window?.id === 'string' ? window.id : '',
    daysAuthorized,
    dayIndex: Number.isInteger(window?.current_day_index) ? window.current_day_index : 0,
    endsAt: typeof window?.effective_ends_at === 'string' ? window.effective_ends_at : (typeof window?.ends_at === 'string' ? window.ends_at : null),
    daysAvailable: Number.isInteger(data?.balance?.days_available) ? data.balance.days_available : null,
    canAuthorize: data?.model !== 'pool' && authorize.can_authorize === true,
    maxTarget: Number.isInteger(authorize.max_target) ? authorize.max_target : 0,
    nextExtraAt: typeof authorize.next_extra_at === 'string' ? authorize.next_extra_at : null,
    blockReason: typeof authorize.block_reason === 'string' ? authorize.block_reason : '',
  }
}

export async function laivoxUsage(gatewayFor, signal, expectedAccount) {
  const { client, status } = await gatewayFor(expectedAccount, signal)
  if (!featureOn(status)) return { status: 'unsupported' }
  return { status: 'ok', usage: usageView(await client.usage(signal)) }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu

export async function laivoxAuthorize(gatewayFor, body, signal) {
  const target = body?.target
  const windowId = typeof body?.windowId === 'string' ? body.windowId : ''
  const operationId = typeof body?.operationId === 'string' ? body.operationId : ''
  if (!Number.isInteger(target) || target < 1 || target > 32 || !windowId || windowId.length > 64 || !UUID.test(operationId)) throw new Error('INVALID_INPUT')
  const { client, status, account } = await gatewayFor(body?.account, signal, true)
  if (!featureOn(status)) return { status: 'unsupported' }
  const current = usageView(await client.usage(signal))
  if (current.ledger === 'pack' || current.model === 'pool') throw new Error('USAGE_DAY_UNAVAILABLE')
  if (!current.windowId) throw new Error('USAGE_WINDOW_UNKNOWN')
  if (current.windowId !== windowId) throw new Error('USAGE_WINDOW_CHANGED')
  if (current.daysAuthorized >= target) return { status: 'ok', usage: current, converged: true, account: account ?? status?.account ?? null }
  if (current.canAuthorize !== true && current.daysAuthorized < target) throw new Error('USAGE_DAY_BLOCKED')
  return { status: 'ok', usage: usageView(await client.authorize({ target, windowId, operationId }, signal)), account: account ?? status?.account ?? null }
}

// The pack summary in the key status (shown in settings whatever the key's ledger).
function packView(pack) {
  if (!pack || typeof pack !== 'object') return null
  const view = {
    active: pack.active === true,
    held: pack.held === true,
    minutesLeft: typeof pack.remaining === 'number' && Number.isFinite(pack.remaining) ? Math.max(0, Math.floor(pack.remaining / 6000)) : null,
    usedPct: minutes(pack.used_pct) ?? 0,
    endsAt: text(pack.ends_at),
    renewAllowed: pack.renew_allowed === true,
  }
  const pace = paceView(pack.pace)
  if (pace) view.pace = pace
  return view
}

// Account and membership as the settings card shows them. Features missing from
// an older gateway count as off, so their entry points stay hidden.
const QQ_HOSTS = new Set(['qm.qq.com', 'qun.qq.com', 'jq.qq.com'])
const QQ_QR = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/

export function qqContactView(raw) {
  if (!raw || typeof raw !== 'object') return null
  const urlText = typeof raw.url === 'string' ? raw.url.trim() : ''
  const qr = typeof raw.qr_data_url === 'string' ? raw.qr_data_url : ''
  if (!urlText || urlText.length > 2048 || !QQ_QR.test(qr) || qr.length > 65536) return null
  let parsed
  try { parsed = new URL(urlText) } catch { return null }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null
  if (parsed.port && parsed.port !== '443') return null
  if (!QQ_HOSTS.has(parsed.hostname.toLowerCase())) return null
  const number = typeof raw.number === 'string' && /^\d{5,15}$/.test(raw.number.trim()) ? raw.number.trim() : ''
  return { url: urlText, number, qrDataUrl: qr }
}

function pendingOrderView(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = typeof raw.merchant_order_id === 'string' ? raw.merchant_order_id : ''
  if (!id) return null
  return {
    merchantOrderId: id,
    productKind: typeof raw.product_kind === 'string' ? raw.product_kind : '',
    amountCents: Number.isFinite(Number(raw.amount_cents)) ? Number(raw.amount_cents) : 0,
    createdAt: text(raw.created_at),
  }
}

function recentGrantView(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = typeof raw.merchant_order_id === 'string' ? raw.merchant_order_id : ''
  if (!id) return null
  return {
    merchantOrderId: id,
    productKind: typeof raw.product_kind === 'string' ? raw.product_kind : '',
    grantTtsCentis: Number.isFinite(Number(raw.grant_tts_centis)) ? Number(raw.grant_tts_centis) : 0,
    grantAi: Number.isFinite(Number(raw.grant_ai)) ? Number(raw.grant_ai) : 0,
    paidAt: text(raw.paid_at),
  }
}

export function laivoxStatusView({ account, status }) {
  const features = status?.features ?? {}
  return {
    account,
    emailMasked: typeof status?.email_masked === 'string' ? status.email_masked : '',
    expiresAt: typeof status?.key_expires_at === 'string' ? status.key_expires_at : null,
    synthesisAllowed: status?.synthesis_allowed !== false,
    aiAllowed: status?.ai_allowed === true,
    denyCode: typeof status?.deny_code === 'string' ? status.deny_code : null,
    features: {
      ownVoices: features.own_voices === true,
      usage: features.usage === true,
      preview: features.preview === true,
      pack: features.pack === true,
      aiEditorial: features.ai === true,
      aiPack: features.ai_pack === true,
      pair: features.pair === true,
      ledgerSwitch: features.ledger_switch === true,
    },
    minVersion: typeof status?.client?.min_version === 'string' ? status.client.min_version : '',
    outdated: status?.client?.outdated === true,
    // Older gateways send none of these: the key then counts as a membership key.
    ledger: ledgerOf(status?.ledger),
    membershipAvailable: status?.membership_available === true,
    accountState: typeof status?.account_state === 'string' ? status.account_state : null,
    packAvailable: status?.pack_available === true,
    pack: packView(status?.pack),
    aiPackAvailable: status?.ai_pack_available === true,
    aiPack: aiPackView(status?.ai_pack),
    pendingOrder: pendingOrderView(status?.pending_order),
    recentGrant: recentGrantView(status?.recent_grant),
    qqContact: qqContactView(status?.qq_contact),
  }
}

// Host-only pairing secrets: never returned to renderer.
const PAIR_MAX_ENTRIES = 16
const pairSecrets = new Map()

function prunePairSecrets(now) {
  for (const [id, item] of pairSecrets.entries()) {
    if (!item || item.expiresAt <= now) pairSecrets.delete(id)
  }
  while (pairSecrets.size >= PAIR_MAX_ENTRIES) {
    const oldest = pairSecrets.keys().next().value
    if (!oldest) break
    pairSecrets.delete(oldest)
  }
}

export async function laivoxPairStart(signal, now = Date.now()) {
  const data = await requestPairStart(signal)
  const pairId = typeof data?.pair_id === 'string' ? data.pair_id.trim() : ''
  const pollSecret = typeof data?.poll_secret === 'string' ? data.poll_secret.trim() : ''
  const userCode = typeof data?.user_code === 'string' ? data.user_code.trim() : ''
  const authorizeUrl = typeof data?.authorize_url === 'string' ? data.authorize_url.trim() : ''
  if (!/^[0-9a-f]{64}$/iu.test(pairId) || !pollSecret || !userCode || !isAllowedPairAuthorizeUrl(authorizeUrl)) {
    throw new Error('LAIVOX_REQUEST_FAILED')
  }
  const expiresInSec = Math.min(900, Math.max(30, Number(data?.expires_in) || 600))
  const intervalMs = Math.min(10_000, Math.max(1500, Number(data?.interval_ms) || 2500))
  const expiresAt = now + expiresInSec * 1000
  prunePairSecrets(now)
  pairSecrets.set(pairId, { pollSecret, expiresAt })
  return { pairId, userCode, authorizeUrl, expiresAt, intervalMs }
}

export async function laivoxPairPoll(pairIdRaw, setKey, signal, now = Date.now()) {
  const pairId = typeof pairIdRaw === 'string' ? pairIdRaw.trim() : ''
  if (!/^[0-9a-f]{64}$/iu.test(pairId)) throw new Error('INVALID_INPUT')
  prunePairSecrets(now)
  const entry = pairSecrets.get(pairId)
  if (!entry || entry.expiresAt <= now) throw new Error('PAIR_EXPIRED')
  const data = await requestPairPoll({ pairId, pollSecret: entry.pollSecret }, signal)
  if (data?.status === 'pending') {
    const intervalMs = Math.min(10_000, Math.max(1500, Number(data?.interval_ms) || 2500))
    return { status: 'pending', intervalMs }
  }
  if (data?.status === 'approved' && typeof data?.api_key === 'string' && data.api_key) {
    pairSecrets.delete(pairId)
    const key = await setKey(data.api_key, signal)
    return { status: 'approved', connected: true, key }
  }
  pairSecrets.delete(pairId)
  throw new Error('PAIR_EXPIRED')
}

export async function laivoxSwitchLedger(gatewayFor, forgetCache, ledgerRaw, signal) {
  const ledger = ledgerRaw === 'pack' ? 'pack' : (ledgerRaw === 'membership' ? 'membership' : '')
  if (!ledger) throw new Error('INVALID_INPUT')
  const { client } = await gatewayFor(undefined, signal)
  const res = await client.switchLedger(ledger, signal)
  forgetCache?.()
  const freshGw = await gatewayFor(undefined, signal, true)
  return {
    ok: true,
    ledger: res?.ledger === 'pack' ? 'pack' : 'membership',
    changed: Boolean(res?.changed),
    status: laivoxStatusView(freshGw),
  }
}

// The pack's price list, kept for five minutes (the gateway caches it as long).
const CATALOG_TTL_MS = 5 * 60_000
let catalogCache = null

export function forgetPackCatalog() { catalogCache = null }

export function packCatalogView(data) {
  const cents = Number(data?.amount_cents)
  if (data?.available !== true || data?.currency !== 'CNY' || !Number.isSafeInteger(cents) || cents <= 0) return { available: false }
  const windowDays = Number(data.window_days) > 0 ? Number(data.window_days) : 60
  const tiers = Array.isArray(data.tiers)
    ? data.tiers.flatMap(tier => {
        const tCents = Number(tier?.amount_cents)
        const tHours = Number(tier?.tts_hours) > 0 ? Number(tier.tts_hours) : Math.round((Number(tier?.tts_seconds) || 0) / 3600)
        const tID = typeof tier?.id === 'string' ? tier.id.trim() : ''
        if (!tID || !Number.isSafeInteger(tCents) || tCents <= 0 || !Number.isFinite(tHours) || tHours <= 0) return []
        const item = {
          id: tID,
          hours: tHours,
          amountCents: tCents,
          windowDays: Number(tier?.window_days) > 0 ? Number(tier.window_days) : windowDays,
          default: tier?.default === true,
        }
        if (Number(tier?.pace_tts_hours) > 0) item.paceHours = Number(tier.pace_tts_hours)
        return [item]
      })
    : []
  const view = {
    available: true,
    currency: 'CNY',
    amountCents: cents,
    hours: Number(data.tts_hours) > 0 ? Number(data.tts_hours) : Math.round((Number(data.tts_seconds) || 0) / 3600),
    windowDays,
    thresholdPct: Number(data.renew_threshold_pct) > 0 ? Number(data.renew_threshold_pct) : 90,
  }
  if (Number(data.pace_window_hours) > 0) view.paceWindowHours = Number(data.pace_window_hours)
  if (tiers.length > 0) view.tiers = tiers
  return view
}

export async function laivoxHandoff(gatewayFor, signal, now = Date.now()) {
  const { client } = await gatewayFor(undefined, signal)
  const minted = await client.handoff(signal)
  if (typeof minted?.code !== 'string' || !/^[0-9a-f]{64}$/u.test(minted.code)) throw new Error('LAIVOX_REQUEST_FAILED')
  const ttl = Math.min(600, Math.max(1, Math.floor(minted.expiresIn)))
  return { url: PACK_PAGE + '#h=' + minted.code, expiresAt: now + ttl * 1000 }
}

export async function laivoxPackCatalog(gatewayFor, signal, now = Date.now()) {
  const { client } = await gatewayFor(undefined, signal)
  if (catalogCache && now - catalogCache.at < CATALOG_TTL_MS) return catalogCache.value
  const value = { status: 'ok', catalog: packCatalogView(await client.catalog(signal)) }
  catalogCache = { at: now, value }
  return value
}

export async function laivoxReportTermsConsent(gatewayFor, body, signal) {
  const raw = typeof body?.termsVersion === 'string' ? body.termsVersion.trim() : ''
  if (!/^[A-Za-z0-9._-]{1,32}$/u.test(raw)) throw new Error('INVALID_INPUT')
  const { client, account } = await gatewayFor(undefined, signal)
  const data = await client.termsConsent(raw, signal)
  return { ok: true, account, terms_version: typeof data?.terms_version === 'string' ? data.terms_version : raw }
}
