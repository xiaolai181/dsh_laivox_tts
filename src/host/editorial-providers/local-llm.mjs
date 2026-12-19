import { createBuiltinLightScriptwriter } from '../editorial.mjs'

export function createLocalEditorialProvider({ extractChars = null } = {}) {
  const writer = createBuiltinLightScriptwriter({ extractChars })
  return {
    id: 'builtin',
    label: '本地基础分角',
    qualityTier: 'light',
    supportsStreaming: true,
    estimate(input) {
      return writer.estimate(input)
    },
    script(input, ctx) {
      return writer.script(input, ctx)
    },
  }
}
