import { randomUUID } from 'node:crypto'
import { hasSpeakable, isSeparator, sourceLines } from './segment.mjs'
import { emotions, narrator, roleNameKey } from './production.mjs'
import { isBareSpeakerTag } from './script-lines.mjs'

export const PASTE_SOFT_WARN_CHARS = 20_000
export const PASTE_HARD_MAX_CHARS = 100_000

const T2S_MAP = new Map([
  ['旁', '旁'], ['白', '白'], ['張', '张'], ['陳', '陈'], ['劉', '刘'],
  ['楊', '杨'], ['黃', '黄'], ['趙', '赵'], ['吳', '吴'], ['周', '周'], ['徐', '徐'], ['孫', '孙'],
  ['馬', '马'], ['朱', '朱'], ['胡', '胡'], ['林', '林'], ['郭', '郭'], ['何', '何'], ['高', '高'],
  ['羅', '罗'], ['鄭', '郑'], ['梁', '梁'], ['謝', '谢'], ['宋', '宋'], ['唐', '唐'], ['許', '许'],
  ['韓', '韩'], ['馮', '冯'], ['鄧', '邓'], ['曹', '曹'], ['彭', '彭'], ['曾', '曾'], ['蕭', '萧'],
  ['田', '田'], ['董', '董'], ['袁', '袁'], ['潘', '潘'], ['于', '于'], ['蔣', '蒋'], ['蔡', '蔡'],
  ['余', '余'], ['杜', '杜'], ['葉', '叶'], ['程', '程'], ['蘇', '苏'], ['魏', '魏'], ['呂', '吕'],
  ['丁', '丁'], ['任', '任'], ['沈', '沈'], ['姚', '姚'], ['盧', '卢'], ['傅', '傅'], ['鍾', '钟'],
  ['姜', '姜'], ['崔', '崔'], ['譚', '谭'], ['廖', '廖'], ['范', '范'], ['汪', '汪'], ['陸', '陆'],
  ['金', '金'], ['石', '石'], ['戴', '戴'], ['賈', '贾'], ['韋', '韦'], ['夏', '夏'], ['邱', '丘'],
  ['方', '方'], ['侯', '侯'], ['鄒', '邹'], ['熊', '熊'], ['孟', '孟'], ['秦', '秦'], ['白', '白'],
  ['江', '江'], ['閻', '阎'], ['薛', '薛'], ['尹', '尹'], ['段', '段'], ['雷', '雷'], ['黎', '黎'],
  ['史', '史'], ['龍', '龙'], ['陶', '陶'], ['賀', '贺'], ['顧', '顾'], ['毛', '毛'], ['郝', '郝'],
  ['龔', '龚'], ['邵', '邵'], ['萬', '万'], ['錢', '钱'], ['嚴', '严'], ['覃', '覃'], ['武', '武'],
  ['戚', '戚'], ['莫', '莫'], ['孔', '孔'], ['向', '向'], ['湯', '汤'], ['強', '强'], ['華', '华'],
  ['東', '东'], ['蘭', '兰'], ['雲', '云'], ['鳳', '凤'], ['飛', '飞'], ['軍', '军'], ['傑', '杰'],
  ['國', '国'], ['麗', '丽'], ['靜', '静'], ['愛', '爱'], ['師', '师'], ['爺', '爷'], ['媽', '妈'],
  ['兒', '儿'], ['醫', '医'], ['長', '长'], ['門', '门'], ['風', '风'], ['書', '书'], ['語', '语'],
])

/**
 * Fold Traditional/Simplified characters and NFKC case for consistent speaker matching.
 */
export function canonicalRoleKey(name) {
  const key = roleNameKey(String(name ?? ''))
  let out = ''
  for (const ch of key) out += T2S_MAP.get(ch) ?? ch
  return out
}

/**
 * Strip lone UTF-16 surrogates and XML 1.0 illegal control characters while preserving `<系统>` brackets.
 */
export function sanitizeScriptControlChars(text) {
  const clean = String(text ?? '').replace(/\r\n?/gu, '\n').toWellFormed()
  let out = ''
  for (const ch of clean) {
    const code = ch.codePointAt(0)
    if (code === 0x09 || code === 0x0A || (code >= 0x20 && code !== 0x7F && code !== 0xFFFD)) out += ch
  }
  return out
}

const EMOTION_ALIAS = new Map([
  ['neutral', 'neutral'], ['平静', 'neutral'], ['正常', 'neutral'], ['旁白', 'neutral'],
  ['happy', 'happy'], ['开心', 'happy'], ['高兴', 'happy'], ['兴奋', 'happy'], ['愉快', 'happy'],
  ['sad', 'sad'], ['悲伤', 'sad'], ['难过', 'sad'], ['哭泣', 'sad'], ['低落', 'sad'],
  ['angry', 'angry'], ['愤怒', 'angry'], ['生气', 'angry'], ['暴怒', 'angry'],
  ['afraid', 'afraid'], ['害怕', 'afraid'], ['恐惧', 'afraid'], ['惊恐', 'afraid'],
  ['tense', 'tense'], ['紧张', 'tense'], ['焦急', 'tense'], ['压迫', 'tense'],
  ['gentle', 'gentle'], ['温柔', 'gentle'], ['轻柔', 'gentle'], ['温和', 'gentle'],
])

function resolveEmotion(rawTag) {
  const key = String(rawTag ?? '').normalize('NFKC').trim().toLowerCase()
  const mapped = EMOTION_ALIAS.get(key)
  if (mapped && emotions.includes(mapped)) return { emotion: mapped, instruct: '' }
  return { emotion: 'neutral', instruct: key ? String(rawTag).trim() : '' }
}

const BRACKET_PREFIX = /^\s*(?:\[(?:voice\s*:\s*)?([^\]]{1,24})\])(?:\s*\[(?:emotion\s*:\s*)?([^\]]{1,24})\])?\s*(.*)$/iu
const COLON_PREFIX = /^\s*([^\s，。！？；：、:\[\]]{1,16})[：:]\s*(.+)$/u
const ATTRIBUTION_VERB = /[说問问答道喊叫答叹嘆曰]/u

/**
 * Parse structured screenplay text locally without calling any LLM.
 */
export function parseAutoCastScript(chapterText, existingRoles = []) {
  const normalizedInput = sanitizeScriptControlChars(chapterText)
  const charCount = [...normalizedInput].length
  if (charCount > PASTE_HARD_MAX_CHARS) {
    return { ok: false, reason: 'TEXT_TOO_LONG', charCount }
  }
  const softWarn = charCount > PASTE_SOFT_WARN_CHARS

  const byKey = new Map([[canonicalRoleKey(narrator.name), narrator]])
  for (const role of existingRoles ?? []) {
    const key = canonicalRoleKey(role.name)
    if (key && !byKey.has(key)) byKey.set(key, role)
  }

  const rawText = String(chapterText ?? '')
  const rows = sourceLines(rawText)
  const rolesToCreate = []
  const createdByKey = new Map()
  const lines = []
  let recognizedDialogueCount = 0

  const ensureRole = speakerName => {
    const cleanName = String(speakerName ?? '').normalize('NFKC').trim()
    const key = canonicalRoleKey(cleanName)
    if (!key || key === 'narrator' || key === canonicalRoleKey(narrator.name)) return narrator.id
    if (byKey.has(key)) return byKey.get(key).id
    if (createdByKey.has(key)) return createdByKey.get(key).id
    const created = { id: randomUUID(), name: cleanName.slice(0, 48), gender: '', age: '', create: true }
    createdByKey.set(key, created)
    rolesToCreate.push(created)
    return created.id
  }

  for (const row of rows) {
    const slice = row.text
    if (isSeparator(slice) || !hasSpeakable(slice)) continue
    let roleId = narrator.id
    let emotion = 'neutral'
    let instruct = ''
    let spoken = slice

    const bracketMatch = BRACKET_PREFIX.exec(slice)
    if (bracketMatch && bracketMatch[3].trim()) {
      const speaker = bracketMatch[1].trim()
      const maybeEmotion = bracketMatch[2]
      const body = sanitizeScriptControlChars(bracketMatch[3]).trim()
      if (hasSpeakable(body)) {
        roleId = ensureRole(speaker)
        if (maybeEmotion) {
          const resolved = resolveEmotion(maybeEmotion)
          emotion = resolved.emotion
          instruct = resolved.instruct
        }
        spoken = body
        if (roleId !== narrator.id || canonicalRoleKey(speaker) === canonicalRoleKey(narrator.name)) {
          recognizedDialogueCount += 1
        }
      }
    } else {
      const colonMatch = COLON_PREFIX.exec(slice)
      if (colonMatch) {
        const candidateName = colonMatch[1].trim()
        const body = sanitizeScriptControlChars(colonMatch[2]).trim()
        const tag = candidateName + '：'
        if ((isBareSpeakerTag(tag) || (!ATTRIBUTION_VERB.test(candidateName) && [...candidateName].length <= 16))
          && hasSpeakable(body)) {
          roleId = ensureRole(candidateName)
          spoken = body
          if (roleId !== narrator.id || canonicalRoleKey(candidateName) === canonicalRoleKey(narrator.name)) {
            recognizedDialogueCount += 1
          }
        }
      }
    }

    lines.push({
      id: lines.length,
      roleId,
      emotion,
      intensity: emotion === 'neutral' ? 0 : 1,
      source: slice,
      start: row.start,
      end: row.start + slice.length,
      line: row.id,
      content: sanitizeScriptControlChars(spoken).trim(),
      edited: true,
      autoGenerated: true,
      ...(instruct ? { instruct } : {}),
    })
  }

  if (recognizedDialogueCount === 0) {
    return { ok: false, reason: 'NO_STRUCTURED_ROLES', charCount, softWarn }
  }

  return {
    ok: true,
    softWarn,
    charCount,
    recognizedDialogueCount,
    rolesToCreate,
    lines,
    summary: {
      totalLines: lines.length,
      dialogueLines: recognizedDialogueCount,
      newRoles: rolesToCreate.length,
    },
  }
}
