export function classifyInstantListen({ engine = 'edge', clean = false, keyConfigured = true, isLocal = false, engineConfigured = true } = {}) {
  if (clean) return { mode: 'confirm', reason: 'clean_ai' }
  if (engine === 'edge') return { mode: 'auto', reason: 'edge' }
  if (engine === 'laivox' && keyConfigured === false) return { mode: 'need_key', reason: 'laivox_no_key' }
  return { mode: 'confirm', reason: 'paid_engine' }
}

export function deriveBookTitleFromText(text) {
  const raw = String(text ?? '')
  for (const line of raw.split(/\r?\n/u)) {
    const cleaned = line
      .replace(/^\s*#+\s*/u, '')
      .trim()
      .replace(/^[《「『【\[(\s]+|[》」』】\])\s]+$/gu, '')
      .trim()
    if (!cleaned) continue
    const chars = [...cleaned]
    return chars.length > 24 ? chars.slice(0, 24).join('') + '…' : cleaned
  }
  return '未命名正文'
}
