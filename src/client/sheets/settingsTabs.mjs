import { DEFAULT_LOUDNESS_TARGET } from '../../domain/production.mjs'

export const SETTINGS_TABS = ['platforms', 'production', 'general', 'system']

const TAB_BY_FOCUS = {
  laivox: 'platforms',
  'custom-engines': 'platforms',
  models: 'production',
  'audio-dsp': 'production',
  appearance: 'general',
  listening: 'general',
  speech: 'general',
  conversation: 'general',
  storage: 'system',
  announcements: 'system',
  guide: 'system',
  about: 'system',
}

export function resolveSettingsTab(focus) {
  if (typeof focus !== 'string' || !focus) return 'platforms'
  return TAB_BY_FOCUS[focus] ?? 'platforms'
}

export function summarizeAudioDsp(rawDsp) {
  const dsp = rawDsp && typeof rawDsp === 'object' ? rawDsp : {}
  const trimSilence = Boolean(dsp.trimSilence)
  const lineGapMs = Number.isFinite(Number(dsp.lineGapMs)) ? Math.max(0, Number(dsp.lineGapMs)) : 0
  const speakerGapMs = Number.isFinite(Number(dsp.speakerGapMs)) ? Math.max(0, Number(dsp.speakerGapMs)) : 0
  const paragraphGapMs = Number.isFinite(Number(dsp.paragraphGapMs)) ? Math.max(0, Number(dsp.paragraphGapMs)) : 0
  const hasGaps = lineGapMs > 0 || speakerGapMs > 0 || paragraphGapMs > 0
  const loudnessTarget = dsp.loudnessTarget === undefined
    ? DEFAULT_LOUDNESS_TARGET
    : (['podcast', 'audiobook'].includes(dsp.loudnessTarget) ? dsp.loudnessTarget : 'off')
  const active = trimSilence || hasGaps || loudnessTarget !== 'off'
  return {
    active,
    trimSilence,
    hasGaps,
    gapsText: hasGaps ? `${lineGapMs}/${speakerGapMs}/${paragraphGapMs}ms` : '',
    loudnessTarget,
  }
}
