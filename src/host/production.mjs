import { createHash, randomUUID } from 'node:crypto'
import { defaultSettings, validAudioDsp, validCustomEngines } from '../domain/production.mjs'
import { isCustomEngineId } from '../domain/engine-caps.mjs'
import { parseAutoCastScript } from '../domain/auto-cast.mjs'
import { SCRIPT_VERSION } from '../domain/script-lines.mjs'
import { edgeVoices } from './edge.mjs'
import { createDefaultRegistry, laivoxCatalog } from './engines/index.mjs'
import { checkedText } from './input.mjs'
import { receiptBody } from './ai-plan.mjs'

const defaultRegistry = createDefaultRegistry()

// Exactly the three languages, each with an Edge voice of that language.
export function validSpeechVoices(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prefixes = { 'zh-CN': 'zh-CN-', 'zh-TW': 'zh-TW-', en: 'en-' }
  const keys = Object.keys(value)
  return keys.length === 3 && keys.every(key => Object.hasOwn(prefixes, key) && typeof value[key] === 'string'
    && value[key].startsWith(prefixes[key]) && edgeVoices.some(voice => voice.id === value[key]))
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]))
  return value
}

export function receiptFor(kind, body) {
  if (typeof body.operationId !== 'string' || !uuid.test(body.operationId)) throw new Error('INVALID_INPUT')
  return { id: body.operationId, kind, digest: createHash('sha256').update(JSON.stringify(ordered(receiptBody(body)))).digest('hex') }
}

function narratorDefaultShape(value) {
  if (value === null) return true
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const keys = Object.keys(value)
  return keys.length === 2 && typeof value.account === 'string' && value.account.length > 0 && value.account.length <= 128
    && typeof value.voiceId === 'string' && value.voiceId.length > 0 && value.voiceId.length <= 128
}

export function createProductionService(library, gatewayFor, { registry = defaultRegistry, computeImpact = null } = {}) {
  async function checkVoices(roles, signal) {
    const catalogs = new Map([['edge', edgeVoices]])
    const settings = (await library.settings?.())?.values ?? null
    for (const role of roles) {
      if (!role || typeof role.id !== 'string' || (role.create && !uuid.test(role.id))) throw new Error('INVALID_INPUT')
      if (role.voices === undefined) continue
      if (!role.voices || typeof role.voices !== 'object' || Array.isArray(role.voices)) throw new Error('INVALID_INPUT')
      for (const [engine, voice] of Object.entries(role.voices)) {
        if (engine === 'locked') {
          if (typeof voice !== 'boolean') throw new Error('INVALID_INPUT')
          continue
        }
        if (engine === 'override') {
          if (voice === null || voice === '') continue
          if (!voice || typeof voice !== 'object' || Array.isArray(voice) ||
              typeof voice.engine !== 'string' || !registry.isKnownEngine(voice.engine, settings) ||
              typeof voice.voiceId !== 'string' || !voice.voiceId.trim() || voice.voiceId.length > 160) {
            throw new Error('INVALID_INPUT')
          }
          const ovEngine = voice.engine
          const ovVoiceId = voice.voiceId.trim()
          if (!isCustomEngineId(ovEngine)) {
            if (!catalogs.has(ovEngine)) {
              if (ovEngine === 'laivox') catalogs.set(ovEngine, await laivoxCatalog(await gatewayFor(undefined, signal), signal))
              else {
                const provider = registry.getProvider(ovEngine, settings)
                try { catalogs.set(ovEngine, (await provider?.listVoices?.({ signal, settings })) ?? []) }
                catch { catalogs.set(ovEngine, []) }
              }
            }
            const ovCatalog = catalogs.get(ovEngine)
            if (ovCatalog.length > 0) {
              const item = ovCatalog.find(entry => entry.id === ovVoiceId)
              if (!item) throw new Error('VOICE_UNAVAILABLE')
              if (item.usable === false) throw new Error('LAIVOX_VOICE_UNAVAILABLE')
            }
          }
          continue
        }
        // 允许清理历史已被删除的 custom:* 孤儿单槽位键，其余未识别非空/非自定义引擎按无效输入拒绝。
        if (voice === '' && isCustomEngineId(engine)) continue
        if (!registry.isKnownEngine(engine, settings) || typeof voice !== 'string') throw new Error('INVALID_INPUT')
        if (!voice) continue
        if (!catalogs.has(engine)) {
          if (engine === 'laivox') catalogs.set(engine, await laivoxCatalog(await gatewayFor(undefined, signal), signal))
          else {
            const provider = registry.getProvider(engine, settings)
            try { catalogs.set(engine, (await provider?.listVoices?.({ signal, settings })) ?? []) }
            catch { catalogs.set(engine, []) }
          }
        }
        const catalog = catalogs.get(engine)
        if (catalog.length > 0 && !isCustomEngineId(engine)) {
          const item = catalog.find(entry => entry.id === voice)
          if (!item) throw new Error('VOICE_UNAVAILABLE')
          // A voice of the user's own that the current membership cannot use (slot locked).
          if (item.usable === false) throw new Error('LAIVOX_VOICE_UNAVAILABLE')
        }
      }
    }
  }

  async function save(body, signal, legacy = false, impactContext = null) {
    const receipt = legacy ? null : receiptFor('save', body)
    if (receipt) {
      const previous = await library.operation(receipt.id, receipt)
      if (previous) return enrichSaveReceipt(previous, signal, impactContext)
    }
    const { id, book, base, patch } = body
    if ((id != null && typeof id !== 'string') || (book != null && typeof book !== 'string') ||
        !patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('INVALID_INPUT')
    if (patch.bookTitle !== undefined && (id || book || typeof patch.bookTitle !== 'string' ||
      !patch.bookTitle.trim() || patch.bookTitle.trim().length > 180)) throw new Error('INVALID_INPUT')
    if (id && (!Number.isSafeInteger(base?.rev) || !Number.isSafeInteger(base?.rolesRev) ||
      (base.editorialResultJob !== null && typeof base.editorialResultJob !== 'string'))) throw new Error('INVALID_INPUT')
    const roles = patch.roles ?? []
    if (!Array.isArray(roles) || roles.length > 500 || (!id && (roles.length || patch.editorial !== undefined))) throw new Error('INVALID_INPUT')
    await checkVoices(roles, signal)
    signal?.throwIfAborted()
    const rawAllow = body?.allowCancelPaused
    if (rawAllow !== undefined && rawAllow !== null && rawAllow !== false && rawAllow !== true && rawAllow !== 'clean' && rawAllow !== 'safe-synth') {
      throw new Error('INVALID_INPUT')
    }
    const allowCancelPaused = rawAllow === 'safe-synth' ? 'safe-synth' : rawAllow === 'clean' ? 'clean' : rawAllow === true
    const confirmedPausedJobIds = Array.isArray(body?.confirmedPausedJobIds) ? body.confirmedPausedJobIds : null
    const confirmedPausedJobs = Array.isArray(body?.confirmedPausedJobs) ? body.confirmedPausedJobs : null
    const saved = await library.saveProduction({ id, book, base, patch: {
      ...patch, roles, ...(patch.text === undefined ? {} : { text: checkedText(patch.text) }),
    }, newId: randomUUID(), newBookId: randomUUID(), receipt, legacy, allowCancelPaused, confirmedPausedJobIds, confirmedPausedJobs })
    return enrichSaveReceipt(saved, signal, impactContext)
  }

  async function enrichSaveReceipt(saved, signal, impactContext = null) {
    if (!saved?.id) return saved
    let result = saved
    try {
      const detail = await library.chapterDetail(saved.id)
      if (detail && detail.rev === saved.rev && (detail.rolesRev ?? saved.rolesRev) === saved.rolesRev) {
        result = {
          ...saved,
          title: detail.title,
          text: detail.text,
          editorial: detail.editorial,
          characters: detail.characters,
          roles: detail.roles,
          bookTitle: detail.bookTitle,
        }
      }
    } catch {}
    if (computeImpact && Array.isArray(saved.changedRoleNames) && saved.changedRoleNames.length) {
      try {
        const hasNarratorOnly = Array.isArray(saved.changedRoleNames)
          && saved.changedRoleNames.length === 1
          && saved.changedRoleNames[0] === '旁白'
        const explicitImpactMode = impactContext?.mode === 'reading' || impactContext?.mode === 'multi'
          ? impactContext.mode
          : null
        const impactInput = explicitImpactMode
          ? { ...saved, mode: explicitImpactMode }
          : (hasNarratorOnly ? saved : { ...saved, mode: saved.mode ?? 'multi' })
        const impact = await computeImpact(impactInput, signal)
        if (impact) result = { ...result, impact }
      } catch {
        const affected = Array.isArray(saved.affectedChapterIds) ? saved.affectedChapterIds : []
        result = {
          ...result,
          impact: {
            currentChapterHasBaseline: null,
            scopeUnknown: true,
            currentChapterLines: null,
            currentChapterReused: null,
            affectedChapterIds: affected,
            otherChapterIds: [],
            otherChaptersCount: 0,
            changedRoleNames: saved.changedRoleNames,
            canInstantSwitch: false,
          },
        }
      }
    }
    return result
  }

  function saveSettings({ expectedRevision, changes }) {
    if (!Number.isSafeInteger(expectedRevision) || !changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('INVALID_INPUT')
    const cleanChanges = { ...changes }
    if (Object.hasOwn(cleanChanges, 'customEngines')) {
      const cleaned = validCustomEngines(cleanChanges.customEngines)
      if (!cleaned) throw new Error('INVALID_INPUT')
      cleanChanges.customEngines = cleaned
    }
    if (Object.hasOwn(cleanChanges, 'audioDsp')) {
      const cleaned = validAudioDsp(cleanChanges.audioDsp)
      if (!cleaned) throw new Error('INVALID_INPUT')
      cleanChanges.audioDsp = cleaned
    }
    for (const [key, value] of Object.entries(cleanChanges)) {
      if (!Object.hasOwn(defaultSettings, key)) throw new Error('INVALID_INPUT')
      if ((key === 'theme' && !['system', 'light', 'dark'].includes(value)) ||
          (key === 'skin' && !['paper', 'graphite'].includes(value)) ||
          (key === 'paragraphPause' && typeof value !== 'boolean') ||
          (key === 'mode' && !['reading', 'multi'].includes(value)) ||
          (key === 'engine' && !(value === 'edge' || value === 'laivox' || (isCustomEngineId(value) && (!cleanChanges.customEngines || registry.isKnownEngine(value, cleanChanges))))) ||
          (key === 'clean' && typeof value !== 'boolean') ||
          (key === 'autoContinue' && typeof value !== 'boolean') ||
          (key === 'chatDock' && !['auto', 'active', 'never'].includes(value)) ||
          (key === 'miniCapsule' && !['auto', 'playing', 'never'].includes(value)) ||
          (key === 'snippetRetention' && !['1d', '7d', '30d', 'never'].includes(value)) ||
          (key === 'speechVoices' && !validSpeechVoices(value)) ||
          (key === 'audioDsp' && !value) ||
          (key === 'laivoxNarratorDefault' && !narratorDefaultShape(value)) ||
          (key === 'termsAcceptedVersion' && (typeof value !== 'string' || value.length > 32 || !/^[A-Za-z0-9._-]*$/u.test(value))) ||
          (key === 'termsSyncedFor' && (typeof value !== 'string' || value.length > 96 || !/^[A-Za-z0-9._:-]*$/u.test(value))) ||
          (key === 'favoriteVoices' && (!Array.isArray(value) || value.length > 100 ||
            new Set(value).size !== value.length ||
            value.some(item => typeof item !== 'string' || !/^(?:edge|laivox|custom:[A-Za-z0-9_-]{1,64}):[^\s]{1,128}$/u.test(item)))) ||
          (key === 'audioLimit' && (!Number.isSafeInteger(value) || value < 512 * 1024 ** 2 || value > 20 * 1024 ** 3)) ||
          (key === 'selection' && value !== null && (!value ||
            !['provider', 'model'].every(k => typeof value[k] === 'string' && value[k].length <= 256) ||
            Object.keys(value).some(k => !['provider', 'model', 'reasoningEffort'].includes(k)) ||
            (value.reasoningEffort != null && (typeof value.reasoningEffort !== 'string' || value.reasoningEffort.length > 64))))) throw new Error('INVALID_INPUT')
    }
    if (Object.hasOwn(cleanChanges, 'engine') && isCustomEngineId(cleanChanges.engine) && !cleanChanges.customEngines) {
      return Promise.resolve().then(async () => {
        const persisted = { ...((await library.settings?.())?.values ?? {}), ...cleanChanges }
        if (!registry.isKnownEngine(cleanChanges.engine, persisted)) throw new Error('INVALID_INPUT')
        return library.saveSettings(expectedRevision, cleanChanges)
      })
    }
    return library.saveSettings(expectedRevision, cleanChanges)
  }

  async function confirmNarratorDefault(value, signal) {
    let session
    try { session = await gatewayFor(undefined, signal) }
    catch { throw new Error('LAIVOX_CATALOG_UNAVAILABLE') }
    if (!session?.account || session.account !== value.account) throw new Error('LAIVOX_DEFAULT_ACCOUNT')
    let catalog
    try { catalog = await laivoxCatalog(session, signal) }
    catch { throw new Error('LAIVOX_CATALOG_UNAVAILABLE') }
    const item = catalog.find(voice => voice.id === value.voiceId)
    if (!item || item.usable === false) throw new Error('LAIVOX_VOICE_UNAVAILABLE')
  }
  async function autoCast({ chapter, text, previewOnly = false, base }, _signal) {
    const id = typeof chapter === 'string' && chapter ? chapter : null
    if (!id) throw new Error('INVALID_INPUT')
    const detail = await library.chapterDetail(id)
    if (!detail) throw new Error('CHAPTER_NOT_FOUND')
    const roles = await library.roles(detail.book)
    const parsed = parseAutoCastScript(text ?? detail.text, roles)
    if (!parsed.ok) throw new Error(parsed.reason)
    if (previewOnly) {
      return {
        previewOnly: true,
        softWarn: parsed.softWarn,
        recognizedDialogueCount: parsed.recognizedDialogueCount,
        rolesToCreate: parsed.rolesToCreate,
        lines: parsed.lines,
        summary: parsed.summary,
      }
    }
    if (!Number.isSafeInteger(base?.rev) || !Number.isSafeInteger(base?.rolesRev) ||
      (base.editorialResultJob !== null && typeof base.editorialResultJob !== 'string')) {
      throw new Error('INVALID_INPUT')
    }
    const saved = await library.saveProduction({
      id: detail.id,
      book: detail.book,
      base,
      patch: {
        roles: parsed.rolesToCreate,
        editorial: {
          version: SCRIPT_VERSION,
          removed: [],
          omittedRanges: [],
          lines: parsed.lines,
        },
      },
      newId: randomUUID(),
      newBookId: randomUUID(),
      legacy: true,
      allowUpgrade: true,
    })
    return {
      ...saved,
      softWarn: parsed.softWarn,
      recognizedDialogueCount: parsed.recognizedDialogueCount,
      rolesToCreate: parsed.rolesToCreate,
      summary: parsed.summary,
    }
  }
  return { save, saveSettings, confirmNarratorDefault, autoCast }
}
