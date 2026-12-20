import { deferText, translate as t } from '../i18n/locale.mjs'
import { get, post } from '../api.mjs'

const PLAN_NAMES = { trial: '试用', basic: '基础版', pro: 'Pro', admin: '管理员', pack: '朗读时长包', none: '未开通' }

function shortTime(value) {
  const date = value ? new Date(value) : null
  if (!date || Number.isNaN(date.getTime())) return ''
  const pad = number => String(number).padStart(2, '0')
  return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
}

export function shortDate(value) {
  const date = value ? new Date(value) : null
  if (!date || Number.isNaN(date.getTime())) return ''
  return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0')
}

// Read-aloud time left in a pool: hours (down to 0.1) from 2 hours up, minutes below.
function poolTimeLeft(minutesLeft) {
  if (typeof minutesLeft !== 'number' || !Number.isFinite(minutesLeft)) return t('朗读剩余未知')
  const m = Math.max(0, Math.floor(minutesLeft))
  if (m < 1) return t('朗读不足 1 分钟')
  if (m < 120) return t("朗读约剩 {v1} 分钟", { v1: m })
  return t("朗读约剩 {v1} 小时", { v1: Math.floor(m / 6) / 10 })
}

// One line of usage for the LaiVox card, in the same terms as the extension.
export function usageLine(usage, { includePoolExpiry = true } = {}) {
  if (!usage) return ''
  const plan = t(PLAN_NAMES[usage.plan] ?? PLAN_NAMES.none)
  if (usage.state === 'hold') return t("{v1} · 退款审核中，云端已暂停", { v1: plan })
  if (usage.unlimited) return t("{v1} · 朗读不限量", { v1: plan })
  // Pool accounts and pack keys: a total that lasts until it runs out or expires; no days.
  if (usage.model === 'pool') {
    if (usage.state === 'inactive') return t("{v1} · 未开通或已到期", { v1: plan })
    const parts = [plan, usage.usedUp ? t('朗读额度已用完') : poolTimeLeft(usage.minutesLeft)]
    const until = shortDate(usage.pool?.endsAt)
    if (until && includePoolExpiry) parts.push(t("{v1} 到期", { v1: until }))
    return parts.join(' · ')
  }
  if (usage.state === 'none') return t("{v1} · 首次使用时开始本轮（24 小时）", { v1: plan })
  const parts = [plan]
  if (usage.usedUp) parts.push(t('本轮已用完'))
  else if (typeof usage.minutesLeft === 'number') parts.push(usage.minutesLeft < 1 ? t('今日朗读不足 1 分钟') : t("今日朗读约剩 {v1} 分钟", { v1: usage.minutesLeft }))
  else parts.push(t('朗读剩余未知'))
  if (usage.dayIndex > 0) parts.push(t("本轮第 {v1} 个使用日", { v1: usage.dayIndex }))
  const until = shortTime(usage.endsAt)
  if (until && !usage.usedUp) parts.push(t("至 {v1}", { v1: until }))
  return parts.join(' · ')
}

function durationLabel(cs) {
  if (!Number.isSafeInteger(cs) || cs < 0) return ''
  if (cs === 0) return t('0 分钟')
  const minutes = Math.floor(cs / 6000)
  if (minutes < 1) return t('不足 1 分钟')
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  if (hours > 0 && rest === 0) return t('{v1} 小时', { v1: hours })
  if (hours > 0) return t('{v1} 小时 {v2} 分钟', { v1: hours, v2: rest })
  return t('{v1} 分钟', { v1: minutes })
}

// Secondary breakdown line under the usage summary (used, total, in-flight, remaining).
export function usageBreakdown(usage) {
  if (!usage || usage.unlimited || usage.state === 'hold') return ''
  if (usage.model === 'day' && usage.state === 'none') {
    if (!Number.isInteger(usage.daysAvailable)) return ''
    return Number.isSafeInteger(usage.nominalPerDay) && usage.nominalPerDay > 0
      ? t('剩余 {v1} 个使用日 · 每日约 {v2}', { v1: usage.daysAvailable, v2: durationLabel(usage.nominalPerDay) })
      : t('剩余 {v1} 个使用日', { v1: usage.daysAvailable })
  }
  if (!usage.amounts) return ''
  const { granted, billed, reserved, remaining } = usage.amounts
  const parts = [
    usage.model === 'day'
      ? t('本轮已用 {v1} / 共 {v2}', { v1: durationLabel(billed), v2: durationLabel(granted) })
      : t('已用 {v1} / 共 {v2}', { v1: durationLabel(billed), v2: durationLabel(granted) }),
  ]
  if (reserved > 0) parts.push(t('处理中 {v1}', { v1: durationLabel(reserved) }))
  parts.push(t('剩余 {v1}', { v1: durationLabel(remaining) }))
  return parts.join(' · ')
}

// Claude-style 5h rolling pace meter view model; hidden when cap<=0 or total pool is exhausted.
export function paceMeterView(pace, { usedUp = false, held = false } = {}) {
  if (!pace || !(pace.cap > 0) || usedUp) return null
  const windowHours = pace.windowHours > 0 ? pace.windowHours : 5
  const active = pace.active === true
  const remaining = Math.max(0, Number(pace.remaining) || 0)
  const usedCentis = active ? Math.max(0, (Number(pace.billed) || 0) + (Number(pace.reserved) || 0)) : 0
  const exhausted = active && remaining <= 0
  const usedPct = !active
    ? 0
    : exhausted
      ? 100
      : Math.min(100, Math.max(0, Math.round((usedCentis * 100) / pace.cap)))
  const visualPct = active && usedCentis > 0 && usedPct === 0 ? 2 : usedPct
  const tone = held
    ? 'muted'
    : !active
      ? 'accent'
      : usedPct >= 100 || exhausted
        ? 'danger'
        : usedPct >= 80
          ? 'warn'
          : 'accent'
  const availLabel = durationLabel(remaining > 0 ? remaining : pace.cap)
  const leftLabel = durationLabel(remaining)
  const resetLabel = shortTime(pace.resetAt) || t('稍后')
  const title = t('{v1} 小时朗读额度', { v1: windowHours })
  const usedText = t('已用 {v1}%', { v1: usedPct })
  const meta = !active
    ? t('每 {v1} 小时可用 {v2} · 首次朗读后开始计时', { v1: windowHours, v2: availLabel })
    : exhausted
      ? t('本轮已用完 · {v1} 重置（总池仍有余量）', { v1: resetLabel })
      : t('剩余 {v1} · {v2} 重置', { v1: leftLabel, v2: resetLabel })
  return { windowHours, usedPct, visualPct, tone, active, exhausted, title, usedText, meta }
}

export function pacePauseReason(job, explain) {
  const pause = job?.laivoxPause
  const when = shortTime(pause?.nextExtraAt || pause?.pace?.resetAt) || t('稍后')
  if (pause?.poolReason === 'pace_limit') return t('本 5 小时朗读额度已用完，{v1} 自动重置（总池仍有余量）', { v1: when })
  if (pause?.poolReason === 'pace_too_large') return t('单次合成超过本 5 小时上限，请拆短后再试')
  return typeof explain === 'function' ? explain(job?.retryAfter ? { message: job.error, retryAfter: job.retryAfter } : job?.error) : ''
}

// Why a usage day cannot be opened right now, or '' when it can.
export function usageBlock(usage) {
  if (!usage || usage.canAuthorize) return ''
  if (usage.model === 'pool') return t('朗读额度按总额计算，不需要开启使用日。')
  // block_reason values come from the gateway's usage-day admission.
  if (usage.daysAvailable === 0 || usage.blockReason === 'no_days') return t('使用日已用完，续费后可继续使用 LaiVox。')
  if (usage.blockReason === 'window_limit') return t('本轮可额外开启的使用日已用完。')
  if (usage.blockReason === 'calendar') return t('当前按自然日计算，不能提前开启下一天。')
  const next = shortTime(usage.nextExtraAt)
  if (usage.blockReason === '24h_limit' || next) return t('24 小时内可开启的使用日已用完') + (next ? t("，{v1} 后可再开。", { v1: next }) : '。')
  return t('现在不能开启新的使用日。')
}

// The pack's price sentence for the settings card; no numbers when the price could not be read.
export function packPriceLine(catalog) {
  if (!catalog?.available) return t('时长包价格暂时无法读取。')
  const tiers = Array.isArray(catalog.tiers)
    ? catalog.tiers.filter(tier => Number.isSafeInteger(tier?.amountCents) && tier.amountCents > 0 && Number(tier?.hours) > 0)
    : []
  if (tiers.length > 1) {
    const min = tiers.reduce((best, tier) => (tier.amountCents < best.amountCents ? tier : best), tiers[0])
    const hasPace = tiers.some(tier => tier.paceHours > 0)
    if (hasPace) {
      const windowHours = catalog.paceWindowHours || 5
      const tiersList = tiers.map(tier => tier.paceHours > 0
        ? t('{v1} 小时（每 {v2} 小时可用 {v3} 小时）', { v1: tier.hours, v2: windowHours, v3: tier.paceHours })
        : t('{v1} 小时', { v1: tier.hours })).join(' / ')
      return t("时长包 {v1} 起（可选 {v2}），购买后 {v3} 天内有效。用到 {v4}% 后可再买。", {
        v1: '¥' + (min.amountCents / 100).toFixed(2), v2: tiersList, v3: catalog.windowDays, v4: catalog.thresholdPct,
      })
    }
    const hoursList = tiers.map(tier => String(tier.hours)).join(' / ')
    return t("时长包 {v1} 起（{v2} 小时可选），购买后 {v3} 天内有效。用到 {v4}% 后可再买。", {
      v1: '¥' + (min.amountCents / 100).toFixed(2), v2: hoursList, v3: catalog.windowDays, v4: catalog.thresholdPct,
    })
  }
  return t("时长包 {v1}，{v2} 小时朗读，购买后 {v3} 天内有效。用到 {v4}% 后可再买。", {
    v1: '¥' + (catalog.amountCents / 100).toFixed(2), v2: catalog.hours, v3: catalog.windowDays, v4: catalog.thresholdPct,
  })
}

export function formatAiCharsAmount(zhChars) {
  const n = Number(zhChars)
  if (!Number.isFinite(n) || n <= 0) return t('不足 1 千字')
  if (n >= 10_000) return t('{v1} 万字', { v1: (n / 10_000).toFixed(1).replace(/\.0$/, '') })
  return t('{v1} 千字', { v1: Math.max(1, Math.round(n / 1000)) })
}

export function formatAiCharsLeft(zhChars) {
  const n = Number(zhChars)
  if (!Number.isFinite(n) || n <= 0) return t('不足 1 千字')
  return t('约 {v1}', { v1: formatAiCharsAmount(n) })
}

function clampPct(value) {
  return Math.max(0, Math.min(100, Math.round(value)))
}

function resolvePackRemainingPct(pack) {
  if (!pack) return null
  if (Number.isFinite(pack.usedPct)) return clampPct(100 - pack.usedPct)
  if (Number.isFinite(pack.granted) && pack.granted > 0 && Number.isFinite(pack.remaining)) {
    return clampPct((pack.remaining * 100) / pack.granted)
  }
  return null
}

function approxRemainingText(zhChars) {
  const n = Number(zhChars)
  if (!Number.isFinite(n) || n <= 0) return t('不足 1 千字')
  return t('约剩 {v1}', { v1: formatAiCharsAmount(n) })
}

export function aiQuotaSummary({ status = null, usage = null, keyInfo = null, aiPackHrefOverride = '' } = {}) {
  const ai = usage?.ai ?? null
  const memUnlimited = ai?.unlimited === true
  const memChars = Number.isFinite(ai?.zhCharsLeft) ? ai.zhCharsLeft : null
  const memTokens = Number.isFinite(ai?.remaining) ? ai.remaining : (memChars !== null ? memChars * 2 : null)
  const memPct = Number.isFinite(ai?.remainingPct) ? clampPct(ai.remainingPct) : null
  const hasMembership = status?.ledger !== 'pack'
    && Boolean(status?.membershipAvailable || (usage && !['none', 'pack', 'trial'].includes(usage.plan)))

  const pack = usage?.aiPack ?? status?.aiPack ?? null
  const packHeld = pack?.held === true
  const packActive = Boolean(pack?.active && !packHeld)
  const packChars = Number.isFinite(pack?.zhCharsLeft) ? pack.zhCharsLeft : 0
  const packRemainingPct = packActive ? resolvePackRemainingPct(pack) : null
  const packUsedPct = packRemainingPct !== null ? clampPct(100 - packRemainingPct) : null
  const packUntil = pack?.endsAt ? shortDate(pack.endsAt) : ''

  const membershipPlentiful = hasMembership && (memUnlimited || (memTokens !== null && memPct !== null && memTokens > 350_000 && memPct > 20))
  const membershipLow = hasMembership && !membershipPlentiful && (memTokens !== null ? (memTokens <= 350_000 || (memPct !== null && memPct <= 20)) : false)

  const aiReserved = Number.isFinite(ai?.reserved) && ai.reserved > 0 ? ai.reserved : 0
  const packReserved = Number.isFinite(pack?.reserved) && pack.reserved > 0 ? pack.reserved : 0
  const hasAiReserved = aiReserved > 0 || packReserved > 0

  let caption = t('云端 AI 精编额度（跨端共用，不扣朗读时长）')
  let headline = ''
  let text = ''
  let measured = false
  let remainingPct = null
  let usedPct = null
  let breakdown = ''
  let packMeter = null

  if (packHeld) {
    caption = t('AI 精编包额度（退款审核中）')
    headline = t('AI 精编包退款审核中')
    text = t('AI 精编包退款审核中，云端精编暂不可用；可先使用本地基础分角。')
  } else if (memUnlimited) {
    caption = t('会员云端 AI 精编额度（与浏览器扩展共用）')
    headline = t('云端 AI 精编 · 不限量')
    text = t('云端 AI 精编：不限量')
  } else if (hasMembership && memChars !== null && packActive) {
    const memRem = approxRemainingText(memChars)
    const packRem = approxRemainingText(packChars)
    caption = t('优先使用会员额度，用完自动接续 AI 精编包')
    headline = `${t('云端 AI 精编')} · ${memRem}`
    text = t('云端 AI 精编：会员{mem} · 精编包{pack}', { mem: memRem, pack: packRem })
    if (memPct !== null) {
      measured = true
      remainingPct = memPct
      usedPct = clampPct(100 - memPct)
      breakdown = t('已用 {used}% · 剩余 {rem}%', { used: usedPct, rem: remainingPct })
    }
    const packTone = packRemainingPct !== null && packRemainingPct <= 15 ? 'warn' : 'accent'
    const packMeta = packUsedPct !== null
      ? (packUntil ? t('已用 {used}% · {date} 到期', { used: packUsedPct, date: packUntil }) : t('已用 {used}%', { used: packUsedPct }))
      : (packUntil ? t('{date} 到期', { date: packUntil }) : '')
    packMeter = {
      title: t('AI 精编包'),
      usedText: packRem,
      visualPct: packRemainingPct,
      tone: packTone,
      meta: packMeta,
    }
  } else if (hasMembership && memChars !== null) {
    const memRem = approxRemainingText(memChars)
    caption = t('会员云端 AI 精编额度（与浏览器扩展共用）')
    headline = `${t('云端 AI 精编')} · ${memRem}`
    text = t('云端 AI 精编：{v1}', { v1: memRem })
    if (memPct !== null) {
      measured = true
      remainingPct = memPct
      usedPct = clampPct(100 - memPct)
      breakdown = t('已用 {used}% · 剩余 {rem}%', { used: usedPct, rem: remainingPct })
    }
  } else if (packActive) {
    const packRem = approxRemainingText(packChars)
    caption = t('AI 精编包额度（跨端共用，不扣朗读时长）')
    headline = `${t('AI 精编包')} · ${packRem}`
    text = t('AI 精编包：{v1}', { v1: packRem }) + (packUntil ? `（${t('{v1} 到期', { v1: packUntil })}）` : '')
    if (packRemainingPct !== null) {
      measured = true
      remainingPct = packRemainingPct
      usedPct = packUsedPct
      breakdown = t('已用 {used}% · 剩余 {rem}%', { used: usedPct, rem: remainingPct })
        + (packUntil ? ` · ${t('{v1} 到期', { v1: packUntil })}` : '')
    } else if (packUntil) {
      breakdown = t('{v1} 到期', { v1: packUntil })
    }
  } else if (status?.features?.aiEditorial !== false) {
    headline = t('暂无云端 AI 精编额度')
    breakdown = t('开通会员或购买 AI 精编包后即可使用云端精编')
  }

  const aiPackFeatureOpen = status?.features?.aiPack !== false
  const aiPackHref = aiPackFeatureOpen ? (aiPackHrefOverride || keyInfo?.aiPackPage || '') : ''
  const membershipHref = keyInfo?.startPage || keyInfo?.keyPage || ''
  let showPackLink = false
  let packLabel = ''
  let showMembershipLink = false
  let membershipLabel = ''
  let showUpgradePro = false
  let upgradeLabel = ''

  if (!membershipPlentiful && !packHeld) {
    if (membershipLow) {
      showPackLink = Boolean(aiPackHref)
      packLabel = t('补 AI 精编包（¥5 起 · 约 9 万字）')
      showUpgradePro = Boolean(membershipHref)
      upgradeLabel = t('升级 Pro')
    } else if (!hasMembership && packActive && ((packRemainingPct !== null && packRemainingPct <= 20) || pack?.renewAllowed === true)) {
      showPackLink = Boolean(aiPackHref)
      packLabel = t('续购 AI 精编包（¥5 起 · 约 9 万字）')
      showMembershipLink = Boolean(membershipHref)
      membershipLabel = t('开通 LaiVox 会员（¥19.99 起 · 朗读+AI全包）')
    } else if (hasMembership && memTokens === null && !packActive && !status?.aiAllowed) {
      showPackLink = Boolean(aiPackHref)
      packLabel = t('补 AI 精编包（¥5 起 · 约 9 万字）')
      showUpgradePro = Boolean(membershipHref)
      upgradeLabel = t('升级 Pro')
    } else if (!packActive && !hasMembership) {
      showPackLink = Boolean(aiPackHref)
      packLabel = t('选购 AI 精编包（¥5 起 · 约 9 万字）')
      showMembershipLink = Boolean(membershipHref)
      membershipLabel = t('开通 LaiVox 会员（¥19.99 起 · 朗读+AI全包）')
    }
  }

  if (hasAiReserved && !packHeld) {
    const reservedHint = t('含处理中任务占用，结算后自动更新')
    if (breakdown) breakdown += ` · ${reservedHint}`
    else if (text) text += ` · ${reservedHint}`
  }

  return {
    caption,
    headline,
    text,
    measured,
    remainingPct,
    usedPct,
    breakdown,
    packMeter,
    held: packHeld,
    plentiful: membershipPlentiful,
    low: membershipLow,
    showPackLink,
    packLabel,
    showMembershipLink,
    membershipLabel,
    showUpgradePro,
    upgradeLabel,
    aiPackHref,
    membershipHref,
  }
}

// Which allowance the saved key draws on, with what is left of the pack.
export function ledgerLine(status) {
  if (!status) return ''
  if (status.ledger !== 'pack') {
    return status.accountState === 'trial'
      ? t('当前 Key 使用账号的试用朗读额度（与浏览器扩展共用；云端 AI 精编可配会员或 AI 精编包）。')
      : t('当前 Key 使用会员的朗读与云端 AI 精编额度（与浏览器扩展共用）。')
  }
  const pack = status.pack
  if (!pack?.active) return t('当前 Key 使用朗读时长包。')
  const until = shortDate(pack.endsAt)
  return t("当前 Key 使用朗读时长包：{v1}", { v1: poolTimeLeft(pack.minutesLeft) }) + (until ? t("，{v1} 到期", { v1: until }) : '') + t('。')
}

// Whether a denied synthesis state on a pack key should show as a gentle guidance
// note rather than a red error alert (fresh empty pack key or pure AI Editing Pack holder).
export function isSoftPackNotice(status) {
  return Boolean(
    status
    && status.synthesisAllowed === false
    && status.ledger === 'pack'
    && status.denyCode !== 'REFUND_PENDING'
    && !status.membershipAvailable
    && !status.aiPack?.held,
  )
}

// Why the key cannot synthesize, by the ledger it draws on, and what else would work.
export function deniedLine(status) {
  if (!status || status.synthesisAllowed !== false) return ''
  const refund = status.denyCode === 'REFUND_PENDING'
  if (status.ledger === 'pack') {
    if (refund) {
      const head = t('时长包退款审核中，LaiVox 暂不可用；可以继续用 Edge。')
      return status.membershipAvailable ? head + t('你的会员有效，可以在官网把这把 Key 改回使用会员额度。') : head
    }
    if (!status.membershipAvailable && !status.aiPack?.held) {
      if (status.aiAllowed === true) {
        return t('朗读时长包未开通（不影响云端 AI 精编；配音可继续用 Edge 或按需购买时长包）。')
      }
      if (!status.pack?.active && !status.aiAllowed) {
        return t('账号已连接，按需购买朗读时长包或下方 AI 精编包即可启用；未购买时仍可用 Edge 朗读。')
      }
    }
    const head = t('时长包未开通或已到期，LaiVox 暂不可用；可以继续用 Edge。')
    return status.membershipAvailable ? head + t('你的会员有效，可以在官网把这把 Key 改回使用会员额度。') : head
  }
  const head = refund
    ? t('退款审核中，LaiVox 暂不可用；可以继续用 Edge。')
    : status.accountState === 'trial_expired'
      ? t('试用已结束，LaiVox 暂不可用；可以继续用 Edge。')
      : status.accountState === 'trial_not_included'
        ? t('此账号不含试用额度，LaiVox 暂不可用；可以继续用 Edge。')
        : t('会员已到期，LaiVox 暂不可用；可以继续用 Edge。')
  return status.packAvailable ? head + t('你有可用的朗读时长包，可以在官网把这把 Key 改为使用时长包。') : head
}

// Opens the next usage day after the user confirms. The target and window come
// from the state shown in the dialog and the operation id is fixed per dialog,
// so a retry of the same request cannot open one more day.
export async function openUsageDay(decide) {
  const read = await get('laivox/usage')
  if (read?.status !== 'ok') return { opened: false, message: deferText(() => t('用量暂时无法读取，请稍后重试。')) }
  const usage = read.usage
  if (usage.ledger === 'pack' || usage.model === 'pool') return { opened: false, usage, message: deferText(() => t('朗读额度按总额计算，不需要开启使用日。')) }
  if (!usage.windowId) return { opened: false, usage, message: deferText(() => t('用量暂时无法读取，请稍后重试。')) }
  if (usageBlock(usage)) return { opened: false, usage, message: deferText(() => usageBlock(usage)) }
  const frozen = {
    account: read.account ?? null,
    windowId: usage.windowId,
    target: usage.daysAuthorized + 1,
    operationId: globalThis.crypto.randomUUID(),
  }
  const left = () => Number.isInteger(usage.daysAvailable) ? t("，剩余 {v1} 个", { v1: usage.daysAvailable }) : ''
  const choice = await decide({ title: deferText(() => t('开启下一个使用日')),
    text: deferText(() => t("本轮已开启 {v1} 个使用日{v2}。开启后用到才扣，今天没用完不会扣。", { v1: usage.daysAuthorized, v2: left() })),
    choices: [['open', deferText(() => t('开启'))], [null, deferText(() => t('取消'))]] })
  if (choice !== 'open') return { opened: false, usage }
  const latest = await get('laivox/usage')
  if (latest?.status !== 'ok') return { opened: false, message: deferText(() => t('用量暂时无法读取，请稍后重试。')) }
  if (latest.usage?.windowId !== frozen.windowId) return { opened: false, usage: latest.usage, message: deferText(() => t('使用日窗口已变化，请重新确认。')) }
  if ((latest.usage?.daysAuthorized ?? 0) >= frozen.target) return { opened: true, usage: latest.usage }
  const done = await post('laivox/usage/authorize', { target: frozen.target, windowId: frozen.windowId, operationId: frozen.operationId, account: frozen.account })
  return { opened: true, usage: done?.usage ?? latest.usage }
}
