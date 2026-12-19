// Single source of truth for LaiVox's orthogonal synthesis and cloud-editorial
// capabilities on the client. Missing `capabilities` keeps legacy callers and
// offline tests treating a configured key as allowed until status arrives.

export function canLaivoxSynthesize(keyInfo) {
  if (!keyInfo?.configured) return false
  if (!keyInfo.capabilities || typeof keyInfo.capabilities !== 'object') return true
  return keyInfo.capabilities.synthesisAllowed !== false
}

export function hasKnownSynthQuotaBlock(keyInfo) {
  return Boolean(
    keyInfo?.configured
    && keyInfo.capabilities
    && typeof keyInfo.capabilities === 'object'
    && keyInfo.capabilities.synthesisAllowed === false,
  )
}

export function canLaivoxCloudEditorial(keyInfo) {
  if (!keyInfo?.configured) return false
  if (!keyInfo.capabilities || typeof keyInfo.capabilities !== 'object') return true
  return keyInfo.capabilities.aiAllowed === true
}

export function hasKnownAiQuotaBlock(keyInfo) {
  return Boolean(
    keyInfo?.configured
    && keyInfo.capabilities
    && typeof keyInfo.capabilities === 'object'
    && keyInfo.capabilities.aiAllowed === false,
  )
}

export function defaultEditorialProviderFor(chapter, keyInfo) {
  const saved = chapter?.bookEditorialProvider
  if (saved === 'laivox-cloud' || saved === 'builtin') return saved
  return canLaivoxCloudEditorial(keyInfo) ? 'laivox-cloud' : 'builtin'
}

export function preferredFallbackEngine(engines = []) {
  if (Array.isArray(engines)) {
    const thirdParty = engines.find(item => (
      item
      && typeof item.id === 'string'
      && item.id
      && item.id !== 'laivox'
      && item.id !== 'edge'
      && item.configured !== false
    ))
    if (thirdParty) return thirdParty.id
  }
  return 'edge'
}
