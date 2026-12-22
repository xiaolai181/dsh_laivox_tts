// The engines the plugin can synthesize with. Edge is the default and needs no
// account; LaiVox is an optional paid service whose protocol lives entirely in
// ./laivox/. Other modules import from here only.
import { laivoxErrorCode } from './laivox/index.mjs'
import { createCustomEngineResolver } from './custom/index.mjs'
import { createEngineRegistry } from './registry.mjs'

export const engineIds = Object.freeze(['edge', 'laivox'])

export { synthesizeEdgePart } from './edge.mjs'
export { createBuiltinProviders, createEngineRegistry } from './registry.mjs'
export { createCustomEngineResolver, createCustomCredentials, createCustomHttpRuntime, validateEngineUrl } from './custom/index.mjs'

export function createDefaultRegistry({ credentials = null, fetchImpl = globalThis.fetch, customRuntime = null, ...options } = {}) {
  const customResolver = options.customResolver ?? createCustomEngineResolver({ credentials, fetchImpl, runtime: customRuntime })
  return createEngineRegistry({ ...options, customResolver })
}
export { ANNOUNCEMENT_FETCH_INTERVAL_MS, createLaivoxSession, synthesizeLaivoxPart, laivoxBundledPreview, laivoxPauseInfo, LAIVOX_TRANSIENT_CODES, GatewayError, AI_PACK_PAGE, KEY_PAGE, PACK_PAGE, PRIVACY_PAGE, START_PAGE, TERMS_PAGE, classifyLaivox,
  createAnnouncementsService, laivoxAuthorize, laivoxHandoff, laivoxPackCatalog, laivoxPairPoll, laivoxPairStart, laivoxReportTermsConsent, laivoxStatusView, laivoxSwitchLedger, laivoxUsage, assertLaivoxVoices, laivoxCatalog, laivoxPreview, getCatalogEpoch, onVoiceRevisionChange } from './laivox/index.mjs'

// An engine-specific code for a failure, or undefined to use the generic rule.
export function engineErrorCode(error) {
  return laivoxErrorCode(error)
}
