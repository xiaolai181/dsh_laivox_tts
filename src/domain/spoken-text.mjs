import { hasSpeakable, isSeparator } from './segment.mjs'

const bareName = /^[^\s，。！？；：、]{1,12}$/u

// Drop a leading bare name and colon. The offset is a UTF-16 index into the original text.
export function stripSpeakerPrefix(text, roleName) {
  const body = String(text ?? '')
  const name = String(roleName ?? '').normalize('NFKC').trim()
  if (!bareName.test(name)) return { text: body, offset: 0, stripped: false }
  const chars = [...body]
  const nameChars = [...name]
  let lead = 0
  while (lead < chars.length && /\s/u.test(chars[lead])) lead += 1
  if (chars.length - lead < nameChars.length + 1) return { text: body, offset: 0, stripped: false }
  for (let index = 0; index < nameChars.length; index++) {
    if (chars[lead + index].normalize('NFKC') !== nameChars[index]) return { text: body, offset: 0, stripped: false }
  }
  const colon = chars[lead + nameChars.length].normalize('NFKC')
  if (colon !== ':' && colon !== '：') return { text: body, offset: 0, stripped: false }
  let index = lead + nameChars.length + 1
  while (index < chars.length && /\s/u.test(chars[index])) index += 1
  const offset = chars.slice(0, index).join('').length
  return { text: body.slice(offset), offset, stripped: true }
}

export function withoutSpeakerPrefix(text, roleName) {
  return stripSpeakerPrefix(text, roleName).text
}

function roleNames(roles) {
  const names = new Map((roles ?? []).map(role => [role.id, role.name]))
  if (!names.has('narrator')) names.set('narrator', '旁白')
  return names
}

// Reading mode is applied by the caller before this runs, so a single narrator keeps every name.
export function applySpokenParts(parts, { speakText, roles } = {}) {
  if (speakText !== 'role-prefix-v1') return { parts, skipped: 0 }
  const names = roleNames(roles)
  const next = []
  let skipped = 0
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]
    const following = parts[index + 1]
    if (part.roleId === 'narrator' && following && following.roleId !== 'narrator'
      && following.line === part.line && following.start === part.end) {
      const tag = stripSpeakerPrefix(part.text, names.get(following.roleId) ?? '')
      if (tag.stripped && tag.text === '') { skipped += 1; continue }
    }
    if (part.roleId !== 'narrator') {
      const stripped = stripSpeakerPrefix(part.text, names.get(part.roleId) ?? '')
      if (stripped.stripped) {
        next.push({ ...part, text: stripped.text, start: part.start + stripped.offset })
        continue
      }
    }
    next.push(part)
  }
  const before = next.length
  const spoken = next.filter(part => !isSeparator(part.text ?? '') && hasSpeakable(part.text))
  return { parts: spoken, skipped: skipped + before - spoken.length }
}
