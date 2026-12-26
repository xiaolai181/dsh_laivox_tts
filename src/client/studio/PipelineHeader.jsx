import { translate as t } from '../i18n/locale.mjs'
import React, { useId, useLayoutEffect, useRef } from 'react'
import { draftChanges } from './SaveBar.jsx'
import { chapterRoles, mergeRoles } from '../workbench/state.mjs'
import { scriptGroups, synthGroups } from './scriptAudio.mjs'
import { isRoleVoicePinned, resolveEngineLabel, resolveRoleVoice } from '../../domain/role-voice-resolve.mjs'

// Compact single-row sticky secondary navigation inside the studio scene.
// Detailed chapter summaries stay accessible via aria-describedby and title.
export function PipelineHeader({ w, tab, change, shownEngine }) {
  const id = useId()
  const navRef = useRef(null)
  useLayoutEffect(() => {
    const nav = navRef.current
    const room = nav?.closest?.('.lv-scene-room')
    if (!nav || !room) return undefined
    const apply = () => {
      const h = Math.round(nav.getBoundingClientRect().height) || 48
      room.style.setProperty('--lv-studio-sticky-h', `${h}px`)
      room.style.setProperty('--lv-studio-scroll-pad', `${h + 12}px`)
    }
    apply()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(apply) : null
    observer?.observe(nav)
    return () => {
      observer?.disconnect()
      room.style.removeProperty('--lv-studio-sticky-h')
      room.style.removeProperty('--lv-studio-scroll-pad')
    }
  }, [])
  const chapter=w.chapter
  const state=w.scriptDraft ?? chapter?.editorial
  const annotations=state?.version === 3 && Array.isArray(state.lines) ? state.lines : Object.values(state?.annotations ?? {})
  const legacy=state?.version === 3 ? Boolean(state.cast && state.lines.every(row => !row.instruct)) : chapter?.editorial?.cast && Object.values(chapter.editorial.annotations ?? {}).every(row=>!row.instruct)
  const bookRoles=chapter ? mergeRoles(chapter,w.roleDraft).roles : []
  const roles=chapter ? chapterRoles(bookRoles, scriptGroups(chapter, w.scriptDraft), w.roleDraft).inChapter : []
  const engine = shownEngine || w.options.engine
  const manual = roles.filter(role => isRoleVoicePinned(role, engine)).length
  const engineLabel = resolveEngineLabel(engine, w.engines, { short: true })
  const usedSources = new Set(roles.map(role => resolveRoleVoice(role, engine, null, { engines: w.engines }).engine))
  const hasMixedSources = usedSources.size > 1
  const sourceText = hasMixedSources
    ? t('混合引擎 · {v1} 种来源', { v1: usedSources.size })
    : usedSources.size === 1
      ? resolveEngineLabel([...usedSources][0], w.engines, { short: true })
      : engineLabel
  const changes=draftChanges(w)
  const scriptGroupsCount = chapter ? synthGroups(chapter, w.scriptDraft, bookRoles, w.options.mode).length : 0
  const trackPartsCount = chapter?.media?.length ?? 0
  const roleCount = new Set(annotations.map(row => row.roleId)).size
  const script = legacy
    ? t('旧版台词（无逐句语气）')
    : annotations.length
      ? (trackPartsCount > 0 && trackPartsCount !== scriptGroupsCount
          ? t("{v1} 句剧本 · 当前音轨 {v2} 段 · {v3} 个角色", { v1: scriptGroupsCount, v2: trackPartsCount, v3: roleCount })
          : t("{v1} 段 · {v2} 个角色 · 逐句语气", { v1: scriptGroupsCount, v2: roleCount }))
      : t('尚未编剧')
  const roleSummary = manual
    ? t("{v1} · 本章 {v2} 个角色 · {v3} 个已指定", { v1: sourceText, v2: roles.length, v3: manual })
    : t("{v1} · 本章 {v2} 个角色 · 全部自动分配", { v1: sourceText, v2: roles.length })
  const op = chapter?.operation
  const opActive = Boolean(op && ['queued', 'running'].includes(op.state))
  const textBadge = Object.keys(w.draft).length ? t('有未保存修改') : (opActive && op.stage === 'cleaning' ? t('清洗中') : '')
  const scriptBadge = w.scriptDraft
    ? t("{v1} 处未保存", { v1: changes.groups })
    : (opActive && ['metadata', 'scripting'].includes(op.stage)
        ? t('编剧中')
        : (w.options.mode === 'multi' && annotations.length === 0 && !state?.cast ? t('需编剧') : ''))
  const roleBadge = w.roleDraft ? t('配音草稿未保存') : (hasMixedSources ? t('混合引擎') : '')
  const steps=[
    ['text',t('正文'),t("{v1} 字 · ", { v1: (w.draft.text ?? chapter?.text ?? '').length })+(state?.cleaned?t("已清洗 {v1} 行", { v1: state.removed.length }):t('未清洗')),textBadge,Boolean(Object.keys(w.draft).length),Boolean((w.draft.text ?? chapter?.text ?? '').length > 0 && !Object.keys(w.draft).length)],
    ['script',t('台词'),script+(w.options.mode==='reading'&&annotations.length?t(' · 单人朗读时不用'):''),scriptBadge,Boolean(w.scriptDraft),Boolean(annotations.length > 0 && !w.scriptDraft)],
    ['roles',t('角色'),roleSummary,roleBadge,Boolean(w.roleDraft),Boolean(roles.length > 0 && !w.roleDraft)],
  ]
  return <nav ref={navRef} className="lv-pipeline" aria-label={t("制作步骤")}>{steps.map(([step,label,summary,badge,dirty,done],i)=><button key={step} type="button" aria-label={label} aria-describedby={id+step}
    title={summary} aria-current={step===tab?'step':undefined} data-done={done || undefined} onClick={()=>change(step)}>
    <span className="lv-pipeline-number" aria-hidden="true">{done && step !== tab ? '✓' : String(i+1).padStart(2,'0')}</span>
    <strong aria-hidden="true">{label}</strong>
    <small id={id+step} className="lv-sr-only">{summary}</small>
    {badge && <span className="lv-pipeline-badge" data-dirty={dirty || undefined}>{badge}</span>}
  </button>)}</nav>
}
