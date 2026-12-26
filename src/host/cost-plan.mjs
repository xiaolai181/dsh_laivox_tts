import { createHash } from 'node:crypto'
import { canonicalPlan, signAiPlan, verifyAiPlan } from './ai-plan.mjs'
import { CURRENT_TERMS_VERSION } from '../domain/workflow.mjs'
import { isCustomEngineId } from '../domain/engine-caps.mjs'

const COST_PLAN_TTL_MS = 15 * 60_000

export function costTypeForEngine(engine) {
  if (!engine || engine === 'edge') return 'edge'
  if (engine === 'laivox') return 'laivox'
  if (isCustomEngineId(engine)) return 'byok'
  return 'unknown'
}

export function costFingerprint(value) {
  return createHash('sha256').update(canonicalPlan(value)).digest('hex')
}

export function engineCostIdentity(engine, settings, account = null, credentialFingerprint = null) {
  const profile = settings?.customEngines?.find(item => 'custom:' + item.id === engine)
  return {
    engine, cost: costTypeForEngine(engine),
    identity: profile ? costFingerprint({
      id: profile.id, provider: profile.provider, baseUrl: profile.baseUrl, model: profile.model,
      keySlot: profile.keySlot ?? null, keyRevision: profile.keyRevision ?? 0, hasKey: profile.hasKey === true,
      extra: profile.extra ?? null,
    }) : engine === 'laivox' ? costFingerprint({ account, credentialFingerprint }) : null,
  }
}

export function collectPlanEngines(rows, input, settings, extra = [], account = null, credentialFingerprint = null) {
  const engines = new Set()
  const fallback = input?.engine || settings?.engine || 'edge'
  engines.add(fallback)
  for (const row of rows ?? []) {
    if (row?.spec?.engine) engines.add(row.spec.engine)
    for (const part of row?.progress?.parts ?? row?.spec?.parts ?? []) {
      if (part?.engine) engines.add(part.engine)
    }
  }
  for (const engine of extra) engines.add(engine)
  return [...engines].sort().map(engine => engineCostIdentity(engine, settings, account, credentialFingerprint))
}

export function planRequiresConfirmation({ purpose = 'generate', clean = false, cast = false, engines = [] } = {}) {
  if (clean || cast) return true
  if (purpose && purpose !== 'generate' && purpose !== 'preview' && purpose !== 'probe') return true
  if (purpose === 'preview' || purpose === 'probe') return engines.some(item => (item?.engine ?? item) !== 'edge')
  return engines.some(item => (item?.engine ?? item) !== 'edge')
}

export function scopeSubjectOf({ libraryId, purpose, engines, planSubject = null, session = null }) {
  return createHash('sha256').update(canonicalPlan({
    libraryId: libraryId || 'local',
    purpose: purpose || 'generate',
    engines: (engines ?? []).map(item => item.engine ?? item).sort(),
    planSubject: planSubject ?? null,
    session: session ?? null,
  })).digest('hex')
}

export function buildCostPlan({
  operationId,
  libraryId,
  planSubject = null,
  session = null,
  purpose = 'generate',
  scope,
  engines,
  segments = 0,
  chars = 0,
  modelRequests = 0,
  provisional = false,
  termsVersion = CURRENT_TERMS_VERSION,
} = {}) {
  const requiresConfirmation = planRequiresConfirmation({ purpose, clean: scope?.clean, cast: scope?.cast, engines })
  const snapshot = {
    v: 1,
    operationId,
    scopeSubject: scopeSubjectOf({ libraryId, purpose, engines, planSubject, session }),
    planSubject: planSubject ?? null,
    purpose,
    scope,
    engines,
    segments: Number.isSafeInteger(segments) ? segments : 0,
    chars: Number.isSafeInteger(chars) ? chars : 0,
    modelRequests: Number.isSafeInteger(modelRequests) ? modelRequests : 0,
    provisional: provisional === true,
    requiresConfirmation,
    termsVersion,
    expiresAt: Date.now() + COST_PLAN_TTL_MS,
  }
  const digest = createHash('sha256').update(canonicalPlan({
    ...snapshot,
    expiresAt: undefined,
  })).digest('hex')
  const signed = signAiPlan({ ...snapshot, digest })
  return { ...signed.snapshot, proof: signed.proof }
}

export function verifyCostConfirmation(confirmation, expected = {}) {
  const snapshot = verifyAiPlan(confirmation)
  if (snapshot.v !== 1) throw new Error('MODEL_PLAN_STALE')
  if (!Number.isFinite(snapshot.expiresAt) || snapshot.expiresAt < Date.now()) throw new Error('MODEL_PLAN_STALE')
  const digest = createHash('sha256').update(canonicalPlan({
    ...snapshot,
    proof: undefined,
    digest: undefined,
    expiresAt: undefined,
  })).digest('hex')
  if (digest !== snapshot.digest) throw new Error('MODEL_PLAN_STALE')
  if (snapshot.termsVersion !== CURRENT_TERMS_VERSION) throw new Error('MODEL_PLAN_STALE')
  // The signature is not authorization for an arbitrary subsequent request.
  // Estimates may be refreshed independently; the actual authorized scope and
  // engine identities must be identical to the preview.
  if (expected.matchEffectivePlanSig === true && expected.effectivePlanSig) {
    if (
      snapshot.scope?.effectivePlanSig !== expected.effectivePlanSig ||
      (expected.engines && canonicalPlan(snapshot.engines) !== canonicalPlan(expected.engines)) ||
      (Number.isSafeInteger(expected.chars) && snapshot.chars !== expected.chars) ||
      (expected.byEngine && canonicalPlan(snapshot.scope?.byEngine ?? null) !== canonicalPlan(expected.byEngine))
    ) throw new Error('MODEL_PLAN_STALE')
    if ((expected.planSubject ?? null) !== (snapshot.planSubject ?? null)) throw new Error('MODEL_PLAN_STALE')
    if (expected.purpose && snapshot.purpose !== expected.purpose) throw new Error('MODEL_PLAN_STALE')
    return snapshot
  }
  if (expected.costPlan && (
    snapshot.operationId !== expected.costPlan.operationId ||
    snapshot.scopeSubject !== expected.costPlan.scopeSubject ||
    canonicalPlan(snapshot.scope) !== canonicalPlan(expected.costPlan.scope) ||
    canonicalPlan(snapshot.engines) !== canonicalPlan(expected.costPlan.engines) ||
    snapshot.chars !== expected.costPlan.chars
  )) throw new Error('MODEL_PLAN_STALE')
  if (expected.operationId && snapshot.operationId !== expected.operationId) throw new Error('MODEL_PLAN_STALE')
  if (expected.scopeSubject && snapshot.scopeSubject !== expected.scopeSubject) throw new Error('MODEL_PLAN_STALE')
  if ((expected.planSubject ?? null) !== (snapshot.planSubject ?? null)) throw new Error('MODEL_PLAN_STALE')
  if (expected.purpose && snapshot.purpose !== expected.purpose) throw new Error('MODEL_PLAN_STALE')
  return snapshot
}

export function confirmationRequiredError(costPlan) {
  return Object.assign(new Error('CONFIRMATION_REQUIRED'), { details: { costPlan } })
}

export async function claimCostIntent(library, plan, kind) {
  if (!library?.recordGrant) return
  await library.recordGrant({
    operationId: plan.operationId,
    ownerId: await library.libraryId?.() ?? 'local',
    scopeSubject: plan.scopeSubject, purpose: plan.purpose,
    planDigest: plan.digest, scope: plan.scope,
    termsVersion: plan.termsVersion, kind, claimOnly: true,
    state: 'accepted',
  })
}
