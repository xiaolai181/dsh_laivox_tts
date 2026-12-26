import { roleDisplayName, roleMatchesQuery } from '../i18n/display.mjs'
import { deferText, displayText, translate as t } from '../i18n/locale.mjs'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { roleColor } from '../stage/roleColor.mjs'
import { roleNameKey } from '../../domain/production.mjs'
import { ROLE_AGES } from '../../domain/voice-assignment.mjs'
import {
  isRoleVoicePinned,
  resolveEngineLabel,
  resolveRoleVoice,
  sortEnginesLaiVoxFirst,
} from '../../domain/role-voice-resolve.mjs'
import { chapterRoles, mergeRoles } from '../workbench/state.mjs'
import { scriptGroups } from './scriptAudio.mjs'
import { changedAutomaticVoices, effectiveVoices, narratorDefaultFor, sharedVoice } from './voiceLabels.mjs'
import { isRoleVoiceRevisionOutdated, useEngineDirectories, useVoiceDirectory, VoicePicker } from '../editorial/VoicePicker.jsx'
import { explain, getAudio, post } from '../api.mjs'
import { Icon } from '../components/Icon.jsx'
import { Overlay } from '../components/Overlay.jsx'
import { previewChannel } from '../player/previewChannel.mjs'
import { hasKnownSynthQuotaBlock } from '../workbench/laivoxCapabilities.mjs'
import { deriveRoleVoiceState, roleVoiceBadgeLabel } from '../../domain/version-states.mjs'
import { buildReassignAutoPatch, buildRestoreAutoPatch } from '../../domain/book-voice-config.mjs'

const AGE_LABELS = { child: '儿童', teen: '少年', young: '青年', middle: '中年', elder: '老年' }
const hasProfileDetail = role => Boolean(
  role?.meta?.personality
  || role?.meta?.stableIdentity
  || role?.meta?.qwenVoiceDesign
  || role?.meta?.sampleText,
)
const normalizeAliasInput = raw => typeof raw === 'string' ? raw.normalize('NFKC').trim().slice(0, 48) : ''
const sameStringArray = (a, b) => {
  const la = Array.isArray(a) ? a : []
  const lb = Array.isArray(b) ? b : []
  return la.length === lb.length && la.every((item, i) => item === lb[i])
}
// Edge voices only stand in for each other within one language prefix.
const family = (engine, id) => engine === 'edge' ? String(id).split('-').slice(0, 2).join('-') : ''

export function RoleBoard({
  roles,
  chapter,
  scriptDraft,
  roleDraft,
  conflicts,
  edit,
  saveVoice,
  saveRolesBatch,
  savingRoleIds,
  saveProfile,
  upgradeRule,
  decide,
  resolve,
  discard,
  options,
  player,
  notify,
  busy,
  requestNew,
  onConsumeNewRole,
  onCancelNewRole,
  keyInfo,
  shownEngine,
  openSettings,
  openVoices,
  onRefreshVoices = null,
  refreshingVoices = false,
  onRefreshChapter = null,
  onUpgradeCloudCast = null,
  narratorSetting,
  openScript,
  onCreated,
  onBlankCreate,
  favoriteVoices = [],
  packHref = '',
  onPreparePack = null,
}) {
  const blankForm = () => ({
    id: crypto.randomUUID(),
    create: true,
    name: '',
    gender: '',
    age: '',
    aliases: [],
    aliasInput: '',
    personality: '',
    stableIdentity: '',
    qwenVoiceDesign: '',
  })
  const [form, setForm] = useState(null)
  const [formProblem, setFormProblem] = useState('')
  const [formPending, setFormPending] = useState(false)
  const [expandedRoleIds, setExpandedRoleIds] = useState(() => new Set())
  useEffect(() => {
    if (requestNew && requestNew.chapterId === chapter.id) {
      setFormProblem('')
      setForm(blankForm())
      onConsumeNewRole?.()
    }
  }, [requestNew, chapter.id])

  const [picking, setPicking] = useState(null)
  const [pickingBulk, setPickingBulk] = useState(false)
  const [selectedIds, setSelectedIds] = useState(() => new Set())
  const [bulkBusy, setBulkBusy] = useState(false)
  const [mergeForm, setMergeForm] = useState(null)
  const mergeableRoles = useMemo(() => roles.filter(r => r && r.id !== 'narrator'), [roles])
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const [preview, setPreview] = useState(null)
  const previewToken = useRef(0)
  useEffect(() => { setSelectedIds(new Set()); setPickingBulk(false) }, [chapter.id])

  const engine = shownEngine || options.engine
  const orderedEngines = useMemo(() => {
    const raw = Array.isArray(options?.enginesList) && options.enginesList.length
      ? options.enginesList
      : [
          { id: 'laivox', label: 'LaiVox', isCustom: false, requiresKey: true, configured: keyInfo?.configured !== false },
          { id: 'edge', label: 'Edge 在线语音', isCustom: false, requiresKey: false, configured: true },
        ]
    return sortEnginesLaiVoxFirst(raw)
  }, [options?.enginesList, keyInfo?.configured])

  const edgeDirectory = useVoiceDirectory('edge')
  const directory = useVoiceDirectory(engine)
  const groups = useMemo(() => scriptGroups(chapter, scriptDraft), [chapter, scriptDraft])
  const split = useMemo(() => chapterRoles(roles, groups, roleDraft), [roles, groups, roleDraft])
  const counts = useMemo(() => new Map(split.inChapter.map(role => [role.id, role.count])), [split])

  const narratorDefault = narratorDefaultFor(engine, keyInfo?.account, directory.voices, narratorSetting)
  const voices = useMemo(() => effectiveVoices(chapter, roles, directory.voices, engine, chapter?.voiceRule, narratorDefault),
    [chapter, roles, directory.voices, engine, narratorDefault])

  // 仅收集当前实际出场或所有已绑定过的已知非默认来源，按需懒加载目录以解析中文音色名，不唤醒沉睡平台。
  const extraBoundEngines = useMemo(() => {
    const known = new Set(orderedEngines.map(e => e.id))
    const ids = []
    for (const role of roles ?? []) {
      const ovEng = role?.voices?.override?.engine
      if (ovEng && ovEng !== engine && ovEng !== 'edge' && known.has(ovEng) && !ids.includes(ovEng)) {
        ids.push(ovEng)
      }
    }
    return ids
  }, [roles, engine, orderedEngines])
  const extraDirectories = useEngineDirectories(extraBoundEngines, [engine, 'edge'])

  const catalogsByEngine = useMemo(() => {
    const map = {
      ...(edgeDirectory.voices ? { edge: edgeDirectory.voices } : {}),
      ...(directory.voices ? { [engine]: directory.voices } : {}),
    }
    for (const [id, dir] of Object.entries(extraDirectories)) {
      if (Array.isArray(dir?.voices)) map[id] = dir.voices
    }
    return map
  }, [edgeDirectory.voices, directory.voices, engine, extraDirectories])

  const directoriesByEngine = useMemo(() => {
    const map = {
      edge: edgeDirectory,
      [engine]: directory,
    }
    for (const [id, dir] of Object.entries(extraDirectories)) {
      if (dir) map[id] = { voices: dir.voices, meta: dir.meta, loading: dir.status === 'loading', problem: dir.problem || '' }
    }
    return map
  }, [edgeDirectory, directory, engine, extraDirectories])

  const cascade = useMemo(() => {
    if (!roleDraft) return []
    const saved = effectiveVoices(chapter, mergeRoles(chapter, null).roles, directory.voices, engine, chapter?.voiceRule, narratorDefault)
    return changedAutomaticVoices(saved, voices, roles, engine)
  }, [roleDraft, chapter, directory.voices, engine, voices, roles, narratorDefault])

  const ruleChanges = useMemo(() => chapter.voiceRule === 1
    ? changedAutomaticVoices(voices, effectiveVoices(chapter, roles, directory.voices, engine, 2, narratorDefault), roles, engine) : [],
  [chapter, voices, roles, directory.voices, engine, narratorDefault])

  const searchKey = roleNameKey(query)
  const filtered = (query.trim() ? roles : split.inChapter).filter(role => roleMatchesQuery(role, searchKey))
  const maximum = Math.max(0, Math.ceil(filtered.length / 24) - 1)
  const shown = Math.min(page, maximum)

  const keyMissing = engine === 'laivox' && keyInfo?.configured === false
  const resolveEffective = role => resolveRoleVoice(role, engine, voices, {
    engines: orderedEngines,
    catalogsByEngine,
    defaultEngine: engine,
    defaultCatalog: directory.voices,
  })

  const usedHere = new Set(split.inChapter.map(role => resolveEffective(role).voiceId))
  const clash = role => {
    if (role.id === 'narrator' || !voices) return null
    const mine = resolveEffective(role)
    if (mine.engine !== engine || !mine.voiceId) return null
    const other = sharedVoice(role, voices, split.inChapter, engine)
    if (!other) return null
    const spare = (directory.voices ?? []).some(voice => voice.auto !== false && voice.usable !== false && !usedHere.has(voice.id) && family(engine, voice.id) === family(engine, mine.voiceId))
    return spare ? other : null
  }

  const laivoxVoiceGone = role => {
    const eff = resolveEffective(role)
    if (eff.engine !== 'laivox' || !eff.voiceId) return false
    if (eff.mode !== 'pinned') return false
    if (keyInfo?.configured === false) return true
    const cat = catalogsByEngine.laivox
    return Array.isArray(cat) && !cat.some(voice => voice.id === eff.voiceId && voice.usable !== false)
  }

  const previewKeyOf = (role, eff) => eff?.voiceId ? `role:${role.id}:${eff.engine}:${eff.voiceId}` : ''
  useEffect(() => {
    const channel = previewChannel()
    if (!channel?.subscribe) return undefined
    return channel.subscribe(() => {
      const key = channel.currentKey()
      setPreview(current => {
        if (!current) return null
        if (key === current.key) return current.phase === 'playing' ? current : { ...current, phase: 'playing' }
        if (!key && current.phase === 'loading') return current
        return null
      })
    })
  }, [player])

  async function previewRole(role, eff) {
    const channel = previewChannel()
    if (!eff?.voiceId || !channel || !eff.usable || (eff.engine === 'laivox' && keyInfo?.configured === false)) return
    const key = previewKeyOf(role, eff)
    if (channel.currentKey() === key || preview?.key === key) {
      previewToken.current++
      channel.stop()
      setPreview(null)
      return
    }
    const mine = ++previewToken.current
    setPreview({ key, phase: 'loading' })
    try { await channel.play(key, [signal => getAudio(eff.engine, eff.voiceId, signal)], { restorePlayback: true }) }
    catch (error) { if (mine === previewToken.current) notify(deferText(() => explain(error))) }
    finally { if (mine === previewToken.current) setPreview(null) }
  }

  const pickerAutomatic = useMemo(() => {
    if (!picking) return ''
    const stripped = roles.map(item => {
      if (item.id !== picking.id) return item
      const next = { ...item.voices }
      delete next.override
      delete next[engine]
      return { ...item, voices: next }
    })
    return effectiveVoices(chapter, stripped, directory.voices, engine, chapter?.voiceRule, narratorDefault)?.get(picking.id) || ''
  }, [picking, roles, chapter, directory.voices, engine, narratorDefault])

  const usedInBookVoices = useMemo(() => {
    const groupedVoices = new Map()
    for (const item of roles ?? []) {
      const eff = resolveRoleVoice(item, engine, voices, {
        engines: orderedEngines,
        catalogsByEngine,
        defaultEngine: engine,
        defaultCatalog: directory.voices,
      })
      if (eff.mode !== 'pinned' || !eff.usable || !eff.voiceId) continue
      const k = `${eff.engine}:${eff.voiceId}`
      const entry = groupedVoices.get(k) ?? {
        engine: eff.engine,
        voiceId: eff.voiceId,
        voiceName: eff.voiceName,
        engineLabel: eff.engineLabel,
        roleNames: [],
      }
      entry.roleNames.push(roleDisplayName(item))
      groupedVoices.set(k, entry)
    }
    return [...groupedVoices.values()]
  }, [roles, engine, voices, orderedEngines, catalogsByEngine, directory.voices])

  // A role that exists only in the unsaved draft cannot be saved on its own.
  const draftOnly = id => id !== 'narrator' && !chapter.roles?.some(role => role.id === id)
  const roleBusy = id => busy || Boolean(savingRoleIds?.has?.(id))
  const voiceName = (name, id) => {
    const list = catalogsByEngine[name]
    return list?.find(voice => voice.id === id)?.name || id
  }

  async function confirmUpgrade() {
    const shownChanges = ruleChanges.slice(0, 8).map(change => roleDisplayName(change.role) + '：' + voiceName(engine, change.from) + ' → ' + voiceName(engine, change.to))
    const choice = await decide({
      title: deferText(() => t('按新规则重新分配音色？')),
      text: deferText(() => t('自动分配会按性别和年龄重新挑选：{list}{more}。这些角色已生成的音频会在下次制作时重新合成，LaiVox 按用量计费；手动选过的音色不变。',
        { list: shownChanges.join('；'), more: ruleChanges.length > 8 ? t('等 {count} 个角色', { count: ruleChanges.length }) : '' })),
      choices: [['upgrade', deferText(() => t('重新分配'))], [null, deferText(() => t('取消'))]],
    })
    if (choice === 'upgrade') await upgradeRule()
  }

  const valid = form?.name.trim() && !roles.some(role => role.id !== form.id && roleNameKey(role.name) === roleNameKey(form.name))
  const metaDirty = Boolean(form) && (form.create
    ? Boolean(form.aliases?.length || form.aliasInput?.trim() || form.personality?.trim() || form.stableIdentity?.trim() || form.qwenVoiceDesign?.trim())
    : (!sameStringArray(form.aliases, form.original?.meta?.aliases)
      || Boolean(form.aliasInput?.trim())
      || (form.personality ?? '') !== (form.original?.meta?.personality ?? '')
      || (form.stableIdentity ?? '') !== (form.original?.meta?.stableIdentity ?? '')
      || (form.qwenVoiceDesign ?? '') !== (form.original?.meta?.qwenVoiceDesign ?? '')))
  const formDirty = Boolean(form) && (form.create
    ? Boolean(form.name || form.gender || form.age || metaDirty)
    : (['name', 'gender', 'age'].some(field => form[field] !== (form.original?.[field] ?? '')) || metaDirty))

  function closeForm() {
    if (!formDirty) { setForm(null); setFormProblem(''); setFormPending(false); onCancelNewRole?.(); return }
    void decide({
      title: deferText(() => t('放弃这次修改？')),
      text: deferText(() => t('这次填写的内容会丢失。')),
      choices: [['discard', deferText(() => t('放弃修改'))], [null, deferText(() => t('继续编辑'))]],
      destructive: true,
    }).then(choice => { if (choice === 'discard') { setForm(null); setFormProblem(''); setFormPending(false); onCancelNewRole?.() } })
  }

  function openEditor(role) {
    setFormProblem('')
    setForm({
      id: role.id,
      name: role.name,
      gender: role.gender || '',
      age: role.age ?? '',
      aliases: Array.isArray(role.meta?.aliases) ? [...role.meta.aliases] : [],
      aliasInput: '',
      personality: role.meta?.personality ?? '',
      stableIdentity: role.meta?.stableIdentity ?? '',
      qwenVoiceDesign: role.meta?.qwenVoiceDesign ?? '',
      original: role,
    })
  }

  function validateCandidateAlias(raw, currentForm) {
    const clean = normalizeAliasInput(raw)
    if (!clean) return { error: '' }
    const key = roleNameKey(clean)
    if (!key) return { error: t('请输入有效的别名。') }
    if (key === roleNameKey(currentForm.name)) return { error: t('别名不能与角色名相同。') }
    if ((currentForm.aliases ?? []).some(item => roleNameKey(item) === key)) return { error: t('该别名已添加。') }
    if ((currentForm.aliases ?? []).length >= 16) return { error: t('每个角色最多添加 16 个别名。') }
    const clashRole = roles.find(role => {
      if (role.id === currentForm.id) return false
      if (roleNameKey(role.name) === key) return true
      return Array.isArray(role.meta?.aliases) && role.meta.aliases.some(item => roleNameKey(item) === key)
    })
    if (clashRole) return { error: t('别名与书中「{name}」冲突。', { name: roleDisplayName(clashRole) }) }
    return { alias: clean, error: '' }
  }

  function addAliasChip() {
    if (!form) return
    const check = validateCandidateAlias(form.aliasInput, form)
    if (check.error) { setFormProblem(check.error); return }
    if (!check.alias) return
    setFormProblem('')
    setForm(cur => cur ? { ...cur, aliases: [...(cur.aliases ?? []), check.alias], aliasInput: '' } : cur)
  }

  function removeAliasChip(aliasToRemove) {
    setFormProblem('')
    setForm(cur => cur ? { ...cur, aliases: (cur.aliases ?? []).filter(item => item !== aliasToRemove) } : cur)
  }

  const roleDraftOnlyEdits = Boolean(roleDraft) && [...roleDraft.patches.values()].every(item => !item?.create)
  const formBlockedByRoleDraft = Boolean(roleDraft) && (Boolean(form?.create) || !roleDraftOnlyEdits)

  async function submitForm(event) {
    event.preventDefault()
    if (!valid || busy || formBlockedByRoleDraft || !saveProfile) return
    const { original, aliasInput, aliases, personality, stableIdentity, qwenVoiceDesign, ...patch } = form
    let nextAliases = Array.isArray(aliases) ? [...aliases] : []
    if (typeof aliasInput === 'string' && aliasInput.trim()) {
      const check = validateCandidateAlias(aliasInput, form)
      if (check.error) { setFormProblem(check.error); return }
      if (check.alias) nextAliases.push(check.alias)
    }
    const cleanSelfKey = roleNameKey(patch.name)
    nextAliases = nextAliases.filter(item => roleNameKey(item) !== cleanSelfKey)
    for (const alias of nextAliases) {
      const key = roleNameKey(alias)
      const clashName = roles.find(role => role.id !== patch.id && roleNameKey(role.name) === key)
      if (clashName) {
        setFormProblem(t('别名与书中「{name}」冲突。', { name: roleDisplayName(clashName) }))
        return
      }
    }
    const changed = field => patch[field] !== (original?.[field] ?? '')
    const prevMeta = original?.meta ?? {}
    const trimmedPersonality = (personality ?? '').trim()
    const trimmedIdentity = (stableIdentity ?? '').trim()
    const trimmedVoiceDesign = (qwenVoiceDesign ?? '').trim()
    const nextMetaPatch = {}
    if (!original ? nextAliases.length > 0 : !sameStringArray(nextAliases, prevMeta.aliases)) {
      nextMetaPatch.aliases = nextAliases
    }
    if (!original ? Boolean(trimmedPersonality) : trimmedPersonality !== (prevMeta.personality ?? '')) {
      nextMetaPatch.personality = trimmedPersonality
    }
    if (!original ? Boolean(trimmedIdentity) : trimmedIdentity !== (prevMeta.stableIdentity ?? '')) {
      nextMetaPatch.stableIdentity = trimmedIdentity
    }
    if (!original ? Boolean(trimmedVoiceDesign) : trimmedVoiceDesign !== (prevMeta.qwenVoiceDesign ?? '')) {
      nextMetaPatch.qwenVoiceDesign = trimmedVoiceDesign
    }
    const body = {
      id: patch.id, ...(patch.create ? { create: true } : {}),
      ...(!original || changed('name') ? { name: patch.name.trim() } : {}),
      ...(!original || changed('gender') ? { gender: patch.gender } : {}),
      ...((original ? changed('age') : patch.age) ? { age: patch.age } : {}),
      ...(Object.keys(nextMetaPatch).length ? { meta: nextMetaPatch } : {}),
    }
    const result = await saveProfile(body)
    if (result?.ok) {
      const created = patch.create
      setForm(null)
      setFormProblem('')
      setFormPending(false)
      if (created) onCreated?.(patch.id)
      return
    }
    if (result?.reason === 'dismissed' || result?.reason === 'busy') return
    setFormPending(result?.reason === 'pending')
    setFormProblem(result?.reason === 'conflict' ? t('角色已在别处修改，已载入最新内容，请再保存一次。') : explain(result?.error || { message: 'SERVICE_UNAVAILABLE' }))
  }

  const formKey = form ? [form.id, form.name, form.gender, form.age].join('\u0000') : ''
  const formVoices = useMemo(() => {
    if (!form || !directory.voices?.length) return null
    const existing = roles.find(role => role.id === form.id)
    const nextRole = { id: form.id, name: form.name, gender: form.gender, age: form.age, voices: existing?.voices ?? {} }
    if (isRoleVoicePinned(nextRole, engine)) return { manual: true }
    const nextRoles = roles.some(role => role.id === form.id) ? roles.map(role => role.id === form.id ? { ...role, ...nextRole } : role) : [...roles, nextRole]
    const next = effectiveVoices(chapter, nextRoles, directory.voices, engine, chapter?.voiceRule, narratorDefault)
    return { afterId: next?.get(form.id) || '', others: changedAutomaticVoices(voices, next, nextRoles, engine).filter(change => change.role.id !== form.id) }
  }, [formKey, roles, chapter, directory.voices, engine, narratorDefault, voices])

  function formPreview() {
    if (!formVoices) return t('正在读取音色…')
    if (formVoices.manual) return t('已手动指定音色，性别和年龄不会改变它。')
    const afterName = formVoices.afterId ? voiceName(engine, formVoices.afterId) : t('自动')
    const beforeId = voices?.get(form.id) || ''
    const self = beforeId && formVoices.afterId && beforeId !== formVoices.afterId
      ? t('本章自动音色：{from} → {to}', { from: voiceName(engine, beforeId), to: afterName })
      : t('本章自动音色：{name}', { name: afterName })
    return formVoices.others.length ? self + t('。同时改变：{names}', { names: formVoices.others.slice(0, 6).map(change => roleDisplayName(change.role)).join('、') }) : self
  }

  const working = Boolean(chapter.operation && ['queued', 'running', 'paused'].includes(chapter.operation.state))
  function countLabel(role) {
    if (!counts.has(role.id)) return t('书内角色')
    const count = counts.get(role.id)
    const label = t("本章 {v1} 段", { v1: count })
    if (count > 0 && openScript) return <button type="button" className="lv-link" onClick={() => openScript(role.id)}>{label}</button>
    return label
  }

  function resetToAuto(role) {
    const clearList = [...new Set([engine, role?.voices?.override?.engine].filter(Boolean))]
    if (draftOnly(role.id)) {
      const clearPatch = { override: null }
      if (engine) clearPatch[engine] = ''
      edit({ id: role.id, voices: clearPatch })
      return Promise.resolve()
    }
    return saveVoice(role.id, engine, '', { override: null, clearLegacyEngines: clearList })
  }

  const orphanRoles = useMemo(
    () => split.inChapter.filter(r => resolveEffective(r).reason === 'engine_removed'),
    [split.inChapter, engine, voices, orderedEngines, catalogsByEngine, directory.voices],
  )
  const unassignedRoles = useMemo(
    () => filtered.filter(r => !isRoleVoicePinned(r, engine)),
    [filtered, engine],
  )
  function toggleSelected(roleId) {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(roleId)) next.delete(roleId)
      else next.add(roleId)
      return next
    })
  }
  async function recoverAllOrphans() {
    if (!orphanRoles.length || bulkBusy || Boolean(roleDraft)) return
    setBulkBusy(true)
    const failed = []
    try {
      for (const role of orphanRoles) {
        try { await resetToAuto(role) }
        catch (error) { failed.push(roleDisplayName(role) + '：' + explain(error)) }
      }
      if (failed.length) notify(deferText(() => t('部分角色未能恢复默认：{detail}', { detail: failed.join('；') })))
      else notify(deferText(() => t('已恢复 {count} 个角色的默认自动分配', { count: orphanRoles.length })))
    } finally {
      setBulkBusy(false)
    }
  }
  async function applyBulkReset() {
    const targets = [...selectedIds].map(id => roles.find(r => r.id === id)).filter(Boolean)
    if (!targets.length || bulkBusy || Boolean(roleDraft)) return
    setBulkBusy(true)
    try {
      const patches = targets.map(role => ({ id: role.id, voices: buildRestoreAutoPatch(role.voices) }))
      if (typeof saveRolesBatch === 'function') {
        await saveRolesBatch(patches)
      } else {
        for (const role of targets) await resetToAuto(role)
      }
      setSelectedIds(new Set())
    } catch (error) {
      notify(deferText(() => t('部分角色未能恢复默认：{detail}', { detail: explain(error) })))
    } finally {
      setBulkBusy(false)
    }
  }
  const reassignablePatches = useMemo(
    () => buildReassignAutoPatch(roles, engine, { includeLocked: false }),
    [roles, engine],
  )
  async function reassignAutoRoles() {
    if (!reassignablePatches.length || bulkBusy || Boolean(roleDraft)) return
    const choice = await decide({
      title: deferText(() => t('重新自动分配未锁定角色？')),
      text: deferText(() => t('将清除 {count} 个未锁定角色的已确认自动音色并重新分配；手动指定和已锁定的角色保持不变。', { count: reassignablePatches.length })),
      choices: [['reassign', deferText(() => t('重新自动分配'))], [null, deferText(() => t('取消'))]],
    })
    if (choice !== 'reassign') return
    setBulkBusy(true)
    try {
      if (typeof saveRolesBatch === 'function') {
        await saveRolesBatch(reassignablePatches)
      }
      notify(deferText(() => t('已清除 {count} 个角色的自动绑定，将在下次核对或制作时重新分配', { count: reassignablePatches.length })))
    } catch (error) {
      notify(deferText(() => explain(error)))
    } finally {
      setBulkBusy(false)
    }
  }
  async function applyBulkVoice(selectedEngine, selectedVoiceId, extra) {
    const targets = [...selectedIds].map(id => roles.find(r => r.id === id)).filter(Boolean)
    if (!targets.length) return
    setBulkBusy(true)
    try {
      const draftTargets = []
      const livePatches = []
      for (const role of targets) {
        const nextVoices = { override: extra?.override ?? null }
        for (const legacyEng of extra?.clearLegacyEngines ?? []) nextVoices[legacyEng] = ''
        if (draftOnly(role.id)) draftTargets.push({ id: role.id, voices: nextVoices })
        else livePatches.push({ id: role.id, voices: nextVoices })
      }
      for (const patch of draftTargets) edit(patch)
      if (livePatches.length) {
        if (typeof saveRolesBatch === 'function') {
          await saveRolesBatch(livePatches)
        } else {
          for (const patch of livePatches) await saveVoice(patch.id, selectedEngine, selectedVoiceId, extra)
        }
      }
      setSelectedIds(new Set())
    } catch (error) {
      notify(deferText(() => t('部分角色未能更新音色：{detail}', { detail: explain(error) })))
    } finally {
      setBulkBusy(false)
    }
  }

  function previewButton(role, eff) {
    const key = previewKeyOf(role, eff)
    const mine = preview?.key === key
    const icon = mine && preview.phase === 'loading' ? 'LoaderCircle' : mine ? 'Pause' : 'Play'
    const label = mine && preview.phase === 'loading' ? t('正在试听') : mine ? t('停止试听') : t('试听')
    const unready = !key || !eff.usable || (eff.engine === 'laivox' && keyInfo?.configured === false) || !previewChannel()
    return <button type="button" className="lv-subtle lv-role-preview" aria-label={label + ' ' + roleDisplayName(role)} disabled={roleBusy(role.id) || unready}
      title={eff.engine === 'laivox' && keyInfo?.configured === false ? t('连接 LaiVox 后可试听') : label}
      onClick={() => previewRole(role, eff)}><Icon name={icon}/></button>
  }

  function voiceLabelText(eff) {
    if (eff.reason === 'engine_removed') return t('原平台已移除，请重选 · {engine}', { engine: eff.engineLabel })
    if (!eff.usable) return t('{voice} · 音色不可用', { voice: eff.voiceName || t('未设置') })
    if (eff.mode === 'pinned') {
      return eff.voiceName ? `${eff.voiceName} · ${eff.engineLabel}` : eff.engineLabel
    }
    if (eff.engine === 'laivox' && keyMissing) return t('连接 LaiVox 后分配 · 或切其他平台')
    return eff.voiceName ? t('自动 · {name} · {engine}', { name: eff.voiceName, engine: eff.engineLabel }) : t('自动 · {engine}', { engine: eff.engineLabel })
  }

  function voiceLabelParts(eff) {
    if (eff.reason === 'engine_removed') {
      return { primary: t('原平台已移除，请重选'), secondary: eff.engineLabel }
    }
    if (!eff.usable) {
      return { primary: t('{voice} · 音色不可用', { voice: eff.voiceName || t('未设置') }), secondary: eff.engineLabel }
    }
    if (eff.mode === 'pinned') {
      return { primary: eff.voiceName || eff.engineLabel, secondary: eff.voiceName ? eff.engineLabel : '' }
    }
    if (eff.engine === 'laivox' && keyMissing) {
      return { primary: t('连接 LaiVox 后分配'), secondary: t('或切其他平台') }
    }
    return {
      primary: eff.voiceName ? t('自动 · {name}', { name: eff.voiceName }) : t('自动分配'),
      secondary: eff.engineLabel,
    }
  }

  function voiceButton(role, eff, { stacked = false } = {}) {
    const label = voiceLabelText(eff)
    const parts = voiceLabelParts(eff)
    return <button type="button" className="lv-role-pick" disabled={roleBusy(role.id)} title={label}
      onClick={() => setPicking({ id: role.id, engine: eff.engine })}
      aria-label={t("为{v1}选择音色", { v1: roleDisplayName(role) })}>
      {stacked ? <span className="lv-role-pick-stack">
        <span className="lv-role-pick-top">
          <span className="lv-role-pick-name">{parts.primary}</span>
          {eff.mode === 'pinned' && <span className="lv-role-pin-badge">{t('已指定')}</span>}
        </span>
        {parts.secondary && <span className="lv-role-pick-engine">{parts.secondary}</span>}
      </span> : <span className="lv-role-pick-main">
        {eff.mode === 'pinned' && <span className="lv-role-pin-badge">{t('已指定')}</span>}
        <span className="lv-role-pick-label">{label}</span>
      </span>}
      <small>{t("换音色")}</small>
    </button>
  }

  function lockButton(role) {
    const locked = Boolean(role.voices?.locked)
    const tip = locked ? t('已锁定音色：套用配音方案时保持不变（点击解锁）') : t('锁定音色（套用配音方案时保持不变）')
    return <button type="button" className="lv-subtle lv-icon-button lv-role-lock-btn" aria-pressed={locked}
      aria-label={locked ? t('解锁 {name} 音色', { name: roleDisplayName(role) }) : t('锁定 {name} 音色', { name: roleDisplayName(role) })}
      title={tip} disabled={roleBusy(role.id)}
      onClick={() => {
        const nextLocked = !locked
        if (draftOnly(role.id)) edit({ id: role.id, voices: { locked: nextLocked } })
        else void saveVoice(role.id, engine, '', { locked: nextLocked })
      }}>
      <Icon name={locked ? 'Lock' : 'Unlock'}/>
    </button>
  }

  const defaultSourceLabel = resolveEngineLabel(engine, orderedEngines, { short: false })
  const pickingRole = picking ? roles.find(role => role.id === picking.id) ?? { id: picking.id, name: '' } : null
  const pickingEffective = pickingRole ? resolveEffective(pickingRole) : null
  const isCloudEditorial = chapter.editorial?.provider === 'laivox-cloud'
  const hasCloudProfiles = useMemo(
    () => split.inChapter.some(r => r.id !== 'narrator' && Boolean(r.meta?.cloudCharacterId)),
    [split.inChapter],
  )
  const showCloudBanner = isCloudEditorial || hasCloudProfiles
  const hasEditorialCast = Boolean(chapter.editorial?.cast || (chapter.editorial?.version === 3 && Array.isArray(chapter.editorial?.lines) && chapter.editorial.lines.length > 0))
  const chapterMentionsMap = chapter.editorial?.chapterMentions && typeof chapter.editorial.chapterMentions === 'object'
    ? chapter.editorial.chapterMentions
    : null
  const profiledCount = useMemo(
    () => split.inChapter.filter(r => r.id !== 'narrator' && (r.gender || r.age || r.meta?.cloudCharacterId)).length,
    [split.inChapter],
  )
  const toggleRoleExpand = roleId => {
    setExpandedRoleIds(prev => {
      const next = new Set(prev)
      if (next.has(roleId)) next.delete(roleId)
      else next.add(roleId)
      return next
    })
  }
  const renderRoleBadges = role => {
    const chips = []
    if (role.id !== 'narrator') {
      if (role.gender === 'male') chips.push(<span key="g" className="lv-attr-chip lv-attr-chip--male">{'♂ ' + t('男')}</span>)
      else if (role.gender === 'female') chips.push(<span key="g" className="lv-attr-chip lv-attr-chip--female">{'♀ ' + t('女')}</span>)
      if (AGE_LABELS[role.age]) chips.push(<span key="a" className="lv-attr-chip lv-attr-chip--age">{t(AGE_LABELS[role.age])}</span>)
      if (role.meta?.cloudCharacterId) chips.push(<span key="c" className="lv-attr-chip lv-attr-chip--cloud">{t('云端档案')}</span>)
    }
    const aff = Array.isArray(chapter?.audioDiff?.affectedRoleIds) ? chapter.audioDiff.affectedRoleIds : []
    const audioDirty = Boolean(chapter?.playbackStale && !chapter?.accepted && aff.includes(role.id))
    const updating = Boolean(chapter?.operation && ['queued', 'running'].includes(chapter.operation.state) && audioDirty)
    const stateLabel = roleVoiceBadgeLabel(deriveRoleVoiceState({ audioDirty, updating }))
    if (stateLabel) chips.push(<span key="vs" className="lv-status-pill" data-tone="warn">{t(stateLabel)}</span>)
    if (!chips.length) return null
    return <span className="lv-role-badges">{chips}</span>
  }

  async function submitMergeRoles(event) {
    event.preventDefault()
    if (!mergeForm || mergeForm.busy) return
    const { sourceId, targetId } = mergeForm
    if (!sourceId || !targetId || sourceId === targetId) return
    setMergeForm(cur => cur ? { ...cur, busy: true, error: '' } : cur)
    try {
      const res = await post('book/roles/merge', { book: chapter.book, sourceId, targetId })
      setMergeForm(null)
      await onRefreshChapter?.()
      notify?.(deferText(() => t('已合并重复角色，共更新 {count} 章台词。', { count: res?.updatedChapters ?? 0 })))
    } catch (err) {
      setMergeForm(cur => cur ? { ...cur, busy: false, error: deferText(() => explain(err)) } : cur)
    }
  }

  return <div className="lv-panel-content">
    <div className="lv-heading"><small>{t('本章出场 {count} 个角色 · 默认来源：{source} · 音色设置作用于《{title}》全书。', { count: split.inChapter.length, source: defaultSourceLabel, title: chapter.bookTitle })}</small>
      <div className="lv-inline">
        {keyInfo?.configured && onRefreshVoices && (
          <button type="button" className="lv-subtle" disabled={busy || refreshingVoices}
            onClick={() => { void onRefreshVoices({ silent: false }) }}>
            <Icon name="RefreshCw"/>{" " + (refreshingVoices ? t('正在刷新…') : t('刷新云端音色'))}
          </button>
        )}
        {openVoices && <button type="button" className="lv-subtle" disabled={busy} onClick={() => openVoices()}>{t("打开音色库")}</button>}
        {mergeableRoles.length >= 2 && <button type="button" className="lv-subtle" disabled={busy || working || Boolean(roleDraft)}
          title={roleDraft ? t('先保存或放弃角色修改') : working ? t('制作结束后可合并角色') : undefined}
          onClick={() => setMergeForm({ sourceId: mergeableRoles[0].id, targetId: mergeableRoles[1].id, busy: false, error: '' })}>
          {t('合并重复角色')}
        </button>}
        <button disabled={busy} onClick={() => { onBlankCreate?.(); setFormProblem(''); setForm(blankForm()) }}>{t("新增角色")}</button>
      </div></div>
    {showCloudBanner && <div className="lv-role-source-banner is-cloud" role="status">
      <Icon name="Sparkles"/>
      <span>{profiledCount > 0
        ? t('LaiVox 云端建档 · 已为 {count} 个角色识别性别、年龄与人物画像，跨章持续复用', { count: profiledCount })
        : t('LaiVox 云端建档 · 跨章识别角色身份、别名与声线画像')}</span>
    </div>}
    {!showCloudBanner && hasEditorialCast && <div className="lv-role-source-banner" role="status">
      <span>{t('当前角色来自本地基础分角，仅提取出场名 · 升级 LaiVox 云端精编可自动补全性别、年龄、别名与跨章档案')}</span>
      {onUpgradeCloudCast && <button type="button" className="lv-subtle" disabled={busy || working} onClick={() => void onUpgradeCloudCast()}>
        {keyInfo?.configured === false ? t('连接 LaiVox 开启云端精编') : t('切至云端精编')}
      </button>}
    </div>}
    {options.mode === 'reading' && <p role="status">{t("当前是单人朗读，仅「旁白」的音色会生效。")}</p>}
    {ruleChanges.length > 0 && <div className="lv-heading lv-rule-note"><small>{working ? t('本书沿用旧的自动分配规则（制作结束后可改用新规则）') : t('本书沿用旧的自动分配规则')}</small>
      <button disabled={busy || working || Boolean(roleDraft)} title={roleDraft ? t('先保存或放弃角色修改') : undefined} onClick={() => void confirmUpgrade()}>{t('按新规则重新分配')}</button></div>}
    {roleDraft && <div className="lv-heading"><small role="status">{t("角色修改尚未保存")}</small><button disabled={busy} onClick={() => { setForm(null); setFormProblem(''); discard() }}>{t("放弃配音草稿")}</button></div>}
    {cascade.length > 0 && <small role="status" className="lv-role-clash">{t('保存后 {count} 个角色的自动音色会改变：{names}。这些角色已生成的音频会重新合成。',
      { count: cascade.length, names: cascade.slice(0, 6).map(change => roleDisplayName(change.role)).join('、') + (cascade.length > 6 ? '…' : '') })}</small>}
    {conflicts.map(conflict => <div key={conflict.role + ':' + conflict.field} className="lv-card">
      <p>{roleDisplayName(roles.find(role => role.id === conflict.role))} · {t('{field}已变化', { field: t(conflict.label) })}</p>
      {conflict.field !== 'create' && <small>{t("当前") + " "}{String(conflict.live ?? t('未设置'))}{" " + t("· 草稿") + " "}{String(conflict.value ?? t('未设置'))}</small>}
      <div className="lv-inline"><button disabled={busy} onClick={() => resolve(conflict, false)}>{t("使用当前值")}</button>
        {conflict.field !== 'create' && <button disabled={busy} onClick={() => resolve(conflict, true)}>{t("保留草稿值")}</button>}</div>
    </div>)}
    {roles.length > 6 && <label>{t("搜索角色")}<input placeholder={t("按角色名或别名搜索")} value={query} onChange={event => { setQuery(event.target.value); setPage(0) }}/></label>}
    {orphanRoles.length > 0 && <div className="lv-queue-note" role="status">
      <span>{t('{count} 个角色原配置平台已移除，建议恢复默认或重选音色。', { count: orphanRoles.length })}</span>
      <button type="button" className="lv-subtle" disabled={busy || bulkBusy || Boolean(roleDraft)} onClick={() => void recoverAllOrphans()}>{t('一键恢复默认')}</button>
    </div>}
    {filtered.length > 1 && <div className="lv-inline lv-role-batch-bar">
      <button type="button" className="lv-subtle" disabled={busy || bulkBusy} onClick={() => {
        if (selectedIds.size > 0) setSelectedIds(new Set())
        else setSelectedIds(new Set((unassignedRoles.length ? unassignedRoles : filtered).map(r => r.id)))
      }}>{selectedIds.size > 0 ? t('取消选择 ({count})', { count: selectedIds.size }) : (unassignedRoles.length ? t('全选未指定角色 ({count})', { count: unassignedRoles.length }) : t('全选本章角色'))}</button>
      {selectedIds.size > 0 && <>
        <button type="button" className="lv-primary" disabled={busy || bulkBusy || Boolean(roleDraft)} onClick={() => setPickingBulk(true)}>{t('批量跨平台混配 ({count})', { count: selectedIds.size })}</button>
        <button type="button" className="lv-subtle" disabled={busy || bulkBusy || Boolean(roleDraft)} onClick={() => void applyBulkReset()}>{t('批量恢复默认')}</button>
      </>}
      {selectedIds.size === 0 && reassignablePatches.length > 0 && !roleDraft && (
        <button type="button" className="lv-subtle" disabled={busy || bulkBusy || working} onClick={() => void reassignAutoRoles()}>{t('重新自动分配')}</button>
      )}
    </div>}
    <div className="lv-role-grid">{filtered.slice(shown * 24, (shown + 1) * 24).map(role => {
      const eff = resolveEffective(role)
      const other = clash(role)
      const orphan = eff.reason === 'engine_removed'
      const missingVoice = laivoxVoiceGone(role)
      const needLaivoxConnect = eff.engine === 'laivox' && keyInfo?.configured === false
      const aliases = Array.isArray(role.meta?.aliases) ? role.meta.aliases : []
      const mentions = Array.isArray(chapterMentionsMap?.[role.id]) ? chapterMentionsMap[role.id] : []
      const references = mentions.filter(item => item.kind !== 'form')
      const forms = mentions.filter(item => item.kind === 'form')
      const expandable = role.id !== 'narrator' && hasProfileDetail(role)
      const expanded = expandedRoleIds.has(role.id)
      return <article className="lv-card lv-role-card" key={role.id} style={{ '--lv-role-color': roleColor(role.id) }}>
        <div className="lv-role-head">
          <div className="lv-inline lv-role-head-main">
            {filtered.length > 1 && <input type="checkbox" aria-label={t('选择 {name}', { name: roleDisplayName(role) })} checked={selectedIds.has(role.id)} disabled={busy || bulkBusy} onChange={() => toggleSelected(role.id)}/>}
            <div className="lv-role-identity">
              <div className="lv-role-title-row">
                <strong>{roleDisplayName(role)}</strong>
                {renderRoleBadges(role)}
              </div>
              <small>{countLabel(role)}</small>
              {aliases.length > 0 && <small className="lv-role-aliases" title={aliases.join(' / ')}>
                {t('别名')}：{aliases.slice(0, 3).join(' / ')}{aliases.length > 3 ? ` +${aliases.length - 3}` : ''}
              </small>}
              {references.length > 0 && <small className="lv-role-mentions">
                {t('本章称呼')}：{references.map((item, idx) => <React.Fragment key={item.name}>{idx > 0 ? ' / ' : ''}<span title={item.evidence || undefined}>{item.name}</span></React.Fragment>)}
              </small>}
              {forms.length > 0 && <small className="lv-role-mentions">
                {t('本章形态')}：{forms.map((item, idx) => <React.Fragment key={item.name}>{idx > 0 ? ' / ' : ''}<span title={item.evidence || undefined}>{item.name}</span></React.Fragment>)}
              </small>}
            </div>
          </div>
          <div className="lv-inline">
            {expandable && <button type="button" className="lv-subtle lv-icon-button" aria-expanded={expanded}
              aria-label={expanded ? t('收起 {name} 人物画像', { name: roleDisplayName(role) }) : t('查看 {name} 人物画像', { name: roleDisplayName(role) })}
              title={expanded ? t('收起人物画像') : t('查看人物画像与声线建议')}
              onClick={() => toggleRoleExpand(role.id)}>
              <Icon name={expanded ? 'ChevronUp' : 'ChevronDown'}/>
            </button>}
            {eff.mode === 'pinned' && !orphan && <button type="button" className="lv-link lv-role-reset-auto" disabled={roleBusy(role.id)} onClick={() => resetToAuto(role)}>{t("恢复自动")}</button>}
            {lockButton(role)}
            {role.id !== 'narrator' && <button type="button" className="lv-subtle lv-icon-button" aria-label={t('编辑 {name}', { name: roleDisplayName(role) })} disabled={busy} onClick={() => openEditor(role)}><Icon name="Pencil"/></button>}
          </div>
        </div>
        {expanded && <div className="lv-role-profile-expand">
          {(role.meta?.stableIdentity || role.meta?.personality) && <div>
            <span className="lv-role-profile-label">{t('性格与身份')}</span>
            <p>{[role.meta.stableIdentity, role.meta.personality].filter(Boolean).join(' · ')}</p>
          </div>}
          {role.meta?.qwenVoiceDesign && <div>
            <span className="lv-role-profile-label">{t('AI 声线建议')}</span>
            <p>{role.meta.qwenVoiceDesign}</p>
          </div>}
          {role.meta?.sampleText && <div>
            <span className="lv-role-profile-label">{t('口癖例句')}</span>
            <p>「{role.meta.sampleText}」</p>
          </div>}
        </div>}
        {other && <small className="lv-role-clash">{t('与「{name}」同一音色 ·', { name: roleDisplayName(other) }) + " "}<button type="button" className="lv-link" disabled={roleBusy(role.id)} onClick={() => setPicking({ id: role.id, engine: eff.engine })}>{t("换音色")}</button></small>}
        {orphan && <small className="lv-role-clash">{t('原平台已移除，将按默认自动分配 ·') + " "}<button type="button" className="lv-link" disabled={roleBusy(role.id)} onClick={() => setPicking({ id: role.id, engine })}>{t("换音色")}</button>{" · "}<button type="button" className="lv-link" disabled={roleBusy(role.id)} onClick={() => resetToAuto(role)}>{t("恢复自动")}</button></small>}
        {!orphan && missingVoice && <small className="lv-role-clash">{needLaivoxConnect ? t("未连接 LaiVox ·") : t("音色不可用 ·")}{" "}<button type="button" className="lv-link" disabled={roleBusy(role.id)} onClick={() => setPicking({ id: role.id, engine: 'laivox' })}>{t("换音色")}</button></small>}
        <div className="lv-role-voice">
          {previewButton(role, eff)}
          {voiceButton(role, eff, { stacked: true })}
          {needLaivoxConnect && openSettings && <button type="button" className="lv-link" onClick={() => openSettings('laivox')}>{t('连接 LaiVox')}</button>}
        </div>
      </article>
    })}</div>
    {!query.trim() && split.others.length > 0 && <details className="lv-role-others"><summary>{t("全书其他角色（")}{split.others.length}）</summary>
      <div className="lv-role-list">{split.others.map(role => {
        const eff = resolveEffective(role)
        const aliases = Array.isArray(role.meta?.aliases) ? role.meta.aliases : []
        return <div className="lv-role-row" key={role.id} style={{ '--lv-role-color': roleColor(role.id) }}>
          <strong title={aliases.length ? `${t('别名')}：${aliases.join(' / ')}` : undefined}>{roleDisplayName(role)}</strong>
          {renderRoleBadges(role)}
          {previewButton(role, eff)}
          {voiceButton(role, eff)}
          {lockButton(role)}
          {role.id !== 'narrator' && <button type="button" className="lv-subtle lv-icon-button" aria-label={t('编辑 {name}', { name: roleDisplayName(role) })} disabled={busy} onClick={() => openEditor(role)}><Icon name="Pencil"/></button>}
        </div>
      })}</div></details>}
    {maximum > 0 && <div className="lv-heading"><button disabled={!shown} onClick={() => setPage(shown - 1)}>{t("上一页")}</button>
      <small>{shown + 1} / {maximum + 1}</small><button disabled={shown === maximum} onClick={() => setPage(shown + 1)}>{t("下一页")}</button></div>}
    {form && <Overlay title={form.create ? t('新增角色') : t('编辑 {name}', { name: roleDisplayName(form.original ?? { id: form.id, name: form.name }) })} close={closeForm}>
      <form className="lv-panel-content" onSubmit={submitForm}>
        <label>{t("角色名")}<input autoFocus value={form.name} maxLength={48} onChange={event => setForm({ ...form, name: event.target.value })}/></label>
        <div className="lv-field-group" role="group" aria-label={t('性别')}>
          <span className="lv-field-label">{t('性别')}</span>
          <div className="lv-seg-group">
            {[['', t('未标注')], ['male', '♂ ' + t('男')], ['female', '♀ ' + t('女')]].map(([val, label]) => (
              <button key={val || 'unset'} type="button" className={'lv-seg-btn' + (val ? ' is-' + val : '')}
                aria-pressed={form.gender === val}
                onClick={() => setForm({ ...form, gender: val })}>{label}</button>
            ))}
          </div>
        </div>
        <div className="lv-field-group" role="group" aria-label={t('年龄')}>
          <span className="lv-field-label">{t('年龄')}</span>
          <div className="lv-seg-group">
            <button type="button" className="lv-seg-btn" aria-pressed={form.age === ''} onClick={() => setForm({ ...form, age: '' })}>{t('未标注')}</button>
            {ROLE_AGES.map(age => (
              <button key={age} type="button" className="lv-seg-btn" aria-pressed={form.age === age} onClick={() => setForm({ ...form, age })}>{t(AGE_LABELS[age])}</button>
            ))}
          </div>
        </div>
        <small role="status">{formPreview()}</small>
        <div className="lv-field-group">
          <span className="lv-field-label">{t('别名（跨章归并依据）')}</span>
          {(form.aliases?.length ?? 0) > 0 && <div className="lv-alias-chips">
            {form.aliases.map(alias => <span key={alias} className="lv-alias-chip">
              <span>{alias}</span>
              <button type="button" aria-label={t('删除别名 {name}', { name: alias })} onClick={() => removeAliasChip(alias)}>×</button>
            </span>)}
          </div>}
          <div className="lv-alias-input-row">
            <input value={form.aliasInput ?? ''} maxLength={48} placeholder={t('输入别称或头衔，如：叶教授')}
              onChange={event => { setForm({ ...form, aliasInput: event.target.value }); if (formProblem) setFormProblem('') }}
              onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); addAliasChip() } }}/>
            <button type="button" className="lv-subtle" onClick={addAliasChip}>{t('添加')}</button>
          </div>
        </div>
        <label>{t('跨章稳定身份')}
          <input value={form.stableIdentity ?? ''} maxLength={200} placeholder={t('例如：清华大学物理系教授')}
            onChange={event => setForm({ ...form, stableIdentity: event.target.value })}/>
        </label>
        <label>{t('性格与人设')}
          <textarea rows={2} value={form.personality ?? ''} maxLength={200} placeholder={t('例如：沉稳严谨、温和理性')}
            onChange={event => setForm({ ...form, personality: event.target.value })}/>
        </label>
        <label>{t('AI 声线特征描述')}
          <textarea rows={2} value={form.qwenVoiceDesign ?? ''} maxLength={300} placeholder={t('例如：中年男声，低沉稳重，语速偏慢')}
            onChange={event => setForm({ ...form, qwenVoiceDesign: event.target.value })}/>
          <small className="lv-muted">{t('用于选音参考与后续章节云端精编。')}</small>
        </label>
        {form.name.trim() && !valid && <small className="lv-error">{t("书中已有同名角色。")}</small>}
        {formBlockedByRoleDraft && <small className="lv-error">{t('先保存或放弃角色修改')}</small>}
        {formProblem && <small role="alert" className="lv-error">{formProblem}</small>}
        {formPending && <small role="status">{t('重试会先确认上一次提交的结果；之后改动的内容要在确认后再保存一次。')}</small>}
        <div className="lv-inline"><button type="button" onClick={closeForm}>{t("取消")}</button>
          <button className="lv-primary" disabled={!valid || busy || formBlockedByRoleDraft}>{formPending ? t('重试') : t('保存')}</button></div>
      </form>
    </Overlay>}
    {picking && pickingRole && <VoicePicker
      key={picking.id}
      engine={pickingEffective?.mode === 'pinned' ? pickingEffective.engine : engine}
      effectiveEngine={pickingEffective?.mode === 'pinned' ? pickingEffective.engine : engine}
      defaultEngine={engine}
      engines={orderedEngines}
      directoriesByEngine={directoriesByEngine}
      voice={pickingEffective?.mode === 'pinned' ? pickingEffective.voiceId : ''}
      narrator={picking.id === 'narrator'}
      automatic={pickerAutomatic}
      automaticName={pickerAutomatic ? voiceName(engine, pickerAutomatic) : ''}
      draftOnly={draftOnly(picking.id)}
      book={chapter.book}
      roleName={roleDisplayName(pickingRole)}
      roleProfile={pickingRole}
      roleOrder={filtered.map(r => ({ id: r.id, name: roleDisplayName(r) }))}
      currentRoleId={picking.id}
      onSwitchRole={nextRoleId => {
        const nextRole = roles.find(r => r.id === nextRoleId)
        if (!nextRole) return
        const nextEff = resolveEffective(nextRole)
        setPicking({ id: nextRole.id, engine: nextEff?.mode === 'pinned' ? nextEff.engine : engine })
      }}
      sampleLines={groups.filter(g => g.roleId === picking.id && g.text).slice(0, 2).map(g => g.text)}
      usedInBookVoices={usedInBookVoices}
      favoriteVoices={favoriteVoices}
      openSettings={openSettings}
      keyMissing={keyInfo?.configured === false}
      synthQuotaBlocked={hasKnownSynthQuotaBlock(keyInfo)}
      packHref={keyInfo?.capabilities?.features?.pack !== false ? (packHref || keyInfo?.packPage || '') : ''}
      onPreparePack={onPreparePack}
      voiceRevisionOutdated={isRoleVoiceRevisionOutdated(chapter, picking.id, pickingEffective)}
      close={() => setPicking(null)}
      player={player}
      notify={notify}
      onChooseSource={(selectedEngine, selectedVoiceId, extra) => {
        if (draftOnly(picking.id)) {
          const nextVoices = { override: extra.override ?? null }
          for (const legacyEng of extra.clearLegacyEngines ?? []) nextVoices[legacyEng] = ''
          return edit({ id: picking.id, voices: nextVoices })
        }
        return saveVoice(picking.id, selectedEngine, selectedVoiceId, extra)
      }}/>}
    {pickingBulk && selectedIds.size > 0 && <VoicePicker
      key="bulk-picker"
      engine={engine}
      effectiveEngine={engine}
      defaultEngine={engine}
      engines={orderedEngines}
      directoriesByEngine={directoriesByEngine}
      voice=""
      book={chapter.book}
      roleName={t('已选 {count} 个角色', { count: selectedIds.size })}
      usedInBookVoices={usedInBookVoices}
      favoriteVoices={favoriteVoices}
      openSettings={openSettings}
      keyMissing={keyInfo?.configured === false}
      synthQuotaBlocked={hasKnownSynthQuotaBlock(keyInfo)}
      packHref={keyInfo?.capabilities?.features?.pack !== false ? (packHref || keyInfo?.packPage || '') : ''}
      onPreparePack={onPreparePack}
      close={() => setPickingBulk(false)}
      player={player}
      notify={notify}
      onChooseSource={(selectedEngine, selectedVoiceId, extra) => applyBulkVoice(selectedEngine, selectedVoiceId, extra)}/>}
    {mergeForm && <Overlay title={t('合并重复角色')} close={() => !mergeForm.busy && setMergeForm(null)}>
      <form className="lv-panel-content" onSubmit={submitMergeRoles}>
        <small>{t('会把原角色的所有跨章台词迁移到目标角色，并合并别名；若目标角色尚未手选音色，则继承原角色音色，操作不可撤销。')}</small>
        <label>{t('原角色（合并后删除）')}
          <select disabled={mergeForm.busy} value={mergeForm.sourceId} onChange={e => {
            const nextSource = e.target.value
            setMergeForm(cur => {
              if (!cur) return cur
              const nextTarget = cur.targetId === nextSource
                ? (mergeableRoles.find(r => r.id !== nextSource)?.id ?? '')
                : cur.targetId
              return { ...cur, sourceId: nextSource, targetId: nextTarget }
            })
          }}>
            {mergeableRoles.map(role => <option key={role.id} value={role.id}>{roleDisplayName(role)}</option>)}
          </select>
        </label>
        <label>{t('目标角色（保留）')}
          <select disabled={mergeForm.busy} value={mergeForm.targetId} onChange={e => {
            const nextTarget = e.target.value
            setMergeForm(cur => cur ? { ...cur, targetId: nextTarget } : cur)
          }}>
            {mergeableRoles.filter(r => r.id !== mergeForm.sourceId).map(role => <option key={role.id} value={role.id}>{roleDisplayName(role)}</option>)}
          </select>
        </label>
        {mergeForm.error && <small role="alert" className="lv-error">{displayText(mergeForm.error)}</small>}
        <div className="lv-inline">
          <button type="button" disabled={mergeForm.busy} onClick={() => setMergeForm(null)}>{t('取消')}</button>
          <button type="submit" className="lv-primary" disabled={mergeForm.busy || !mergeForm.sourceId || !mergeForm.targetId || mergeForm.sourceId === mergeForm.targetId}>
            {mergeForm.busy ? t('正在合并…') : t('确认合并')}
          </button>
        </div>
      </form>
    </Overlay>}
  </div>
}
