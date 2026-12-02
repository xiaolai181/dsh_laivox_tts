// Shared estimate for the AI confirmation sheet. The numbers mirror the real
// batching in src/host/editorial.mjs: clean sends at most 12000 characters per
// request (lines longer than 1400 characters are dropped) and only gets line
// numbers back; casting sends at most 9000 characters or 120 segments per
// request with compact per-segment replies, and may spend up to 7 requests on
// one batch while recovering missing IDs. Jobs started before these sizes keep
// their original 3000 / 2400-and-32 windows when resumed.
export const CLEAN_WINDOW = 12000
export const CAST_WINDOW = 9000
export const CAST_SEGMENTS = 120
export const CAST_REPAIRS = 7
// Typical characters per segment after local segmentation, used only to turn
// a character count into an expected segment count for the estimate.
const CHARS_PER_SEGMENT = 35

const positive = value => (Number.isFinite(value) && value > 0 ? Math.ceil(value) : 0)
const batches = (characters, window) => (characters > 0 ? Math.ceil(characters / window) : 0)

// Extract casting writes every line back, so its window follows the output
// budget. maxTokens is the DSH adapter's per-request cap (resolveModelInfo
// defaultMaxTokens); 8192 is the fallback when the host does not disclose it.
// 0.45 characters per output token leaves room for the per-line JSON fields.
export const EXTRACT_OUTPUT_CEILING = 32768
export const EXTRACT_WINDOW_MAX = 12000
export const ROSTER_OUTPUT_CEILING = 4096

export function extractOutputLimit(selection) {
  return Math.min(EXTRACT_OUTPUT_CEILING, selection?.maxTokens || 8192)
}

export function extractWindowChars(selection) {
  return Math.min(EXTRACT_WINDOW_MAX, Math.max(1500, Math.floor(extractOutputLimit(selection) * 0.45)))
}

export function estimateAiCalls({ cleanCharacters = 0, castCharacters = 0, extract = false, windowChars } = {}) {
  const clean = batches(positive(cleanCharacters), CLEAN_WINDOW)
  const castChars = positive(castCharacters)
  const cast = extract
    ? batches(castChars, windowChars || extractWindowChars({}))
    : Math.max(batches(castChars, CAST_WINDOW), batches(castChars, CAST_SEGMENTS * CHARS_PER_SEGMENT))
  return { clean, cast, requests: clean + cast, maximum: clean + cast * (extract ? 3 : CAST_REPAIRS) }
}
