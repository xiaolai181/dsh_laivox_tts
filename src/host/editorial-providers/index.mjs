import {
  EDITORIAL_PROVIDER_BUILTIN,
  EDITORIAL_PROVIDER_CLOUD,
  normalizeEditorialProvider,
} from '../../domain/workflow.mjs'
import { createLocalEditorialProvider } from './local-llm.mjs'
import { createCloudEditorialProvider } from './laivox-cloud.mjs'

export {
  EDITORIAL_PROVIDER_BUILTIN,
  EDITORIAL_PROVIDER_CLOUD,
  normalizeEditorialProvider,
  createLocalEditorialProvider,
  createCloudEditorialProvider,
}

export function resolveEditorialProvider(name, { gateway, extractChars = null } = {}) {
  const id = normalizeEditorialProvider(name)
  if (id === EDITORIAL_PROVIDER_CLOUD) {
    return createCloudEditorialProvider(gateway, { extractChars })
  }
  return createLocalEditorialProvider({ extractChars })
}

export function createEditorialProviderRegistry({ gatewayFor, extractChars = null } = {}) {
  return {
    list() {
      return [
        { id: EDITORIAL_PROVIDER_BUILTIN, label: '本地基础分角', qualityTier: 'light', supportsStreaming: true, isCloud: false },
        { id: EDITORIAL_PROVIDER_CLOUD, label: 'LaiVox 精编', qualityTier: 'cloud', supportsStreaming: true, isCloud: true },
      ]
    },
    resolve(name, { signal } = {}) {
      const id = normalizeEditorialProvider(name)
      if (id === EDITORIAL_PROVIDER_CLOUD) {
        const gateway = typeof gatewayFor === 'function'
          ? async () => {
              const gw = await gatewayFor(undefined, signal)
              return gw?.client ?? gw
            }
          : null
        return createCloudEditorialProvider(gateway, { extractChars })
      }
      return createLocalEditorialProvider({ extractChars })
    },
  }
}
