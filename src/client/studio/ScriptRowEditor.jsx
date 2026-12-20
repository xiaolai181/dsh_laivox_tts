import { isDirectedNeutral, roleDisplayName } from '../i18n/display.mjs'
import { translate as t } from '../i18n/locale.mjs'
import React, { useEffect, useRef, useState } from 'react'
import { normalizeInstruct, INSTRUCT_PRESETS, presetIntensity, legacyInstruct } from '../../domain/voice-direction.mjs'
import { emotions } from '../stage/ImmersiveLines.jsx'
import { Tooltip } from '../components/Popover.jsx'
import { Icon } from '../components/Icon.jsx'

const MAX_ROLE_CHIPS = 6

// Three choices per line, top to bottom: who speaks, the emotion, and how it
// is said. Picking an emotion applies its first preset; each preset carries
// its own intensity (shown as dots), so there is no separate intensity field.
export function ScriptRowEditor({ part, roles, others = [], disabled, label, change, newRole, engine = 'edge', supportsInstruct = null, canStructureEdit = false, canMergeNext = false, onSplit, onMergeNext, onInsertAfter, onOmit }) {
  const canInstruct = supportsInstruct ?? (engine === 'laivox')
  const emotion = INSTRUCT_PRESETS[part.emotion] ? part.emotion : 'neutral'
  const [direction, setDirection] = useState(part.instruct ?? '')
  const [body, setBody] = useState(part.content ?? '')
  const [inserting, setInserting] = useState(false)
  const [insertText, setInsertText] = useState('')
  const textareaRef = useRef(null)
  useEffect(() => setDirection(part.instruct ?? ''), [part.instruct])
  useEffect(() => setBody(part.content ?? ''), [part.content])
  function commitBody() {
    const value = body.trim()
    if (!value || value === (part.content ?? '')) { setBody(part.content ?? ''); return }
    change({ content: value })
  }
  const custom = part.instruct && !INSTRUCT_PRESETS[emotion]?.includes(part.instruct)
  function commitDirection() {
    const value = normalizeInstruct(direction)
    setDirection(value)
    if (value !== (part.instruct ?? '')) change({ instruct: value || undefined })
  }
  function handleInsertSubmit(event) {
    event.preventDefault()
    const clean = insertText.trim()
    if (!clean) return
    onInsertAfter?.(clean)
    setInsertText('')
    setInserting(false)
  }
  return <div className="lv-row-editor">
    {roles.length <= MAX_ROLE_CHIPS
      ? <div className="lv-inline lv-row-roles" role="group" aria-label={t("{v1}角色", { v1: label })}>{roles.map(role=><button disabled={disabled} key={role.id} aria-pressed={part.roleId===role.id} onClick={()=>change({roleId:role.id})}>{roleDisplayName(role)}</button>)}<button disabled={disabled} className="lv-subtle" onClick={() => newRole(part)}>{t("＋新角色")}</button></div>
      : <div className="lv-inline lv-row-roles"><label>{t("说话人")}<select aria-label={t("{v1}角色", { v1: label })} disabled={disabled} value={roles.some(role => role.id === part.roleId) ? part.roleId : ''} onChange={event=>change({roleId:event.target.value})}>
          {roles.map(role=><option key={role.id} value={role.id}>{roleDisplayName(role)}</option>)}</select></label><button disabled={disabled} className="lv-subtle" onClick={() => newRole(part)}>{t("＋新角色")}</button></div>}
    {others.length > 0 && <label>{t("其他角色")}<select aria-label={t("{v1}其他角色", { v1: label })} disabled={disabled} value={others.some(role => role.id === part.roleId) ? part.roleId : ''} onChange={event => event.target.value && change({ roleId: event.target.value })}>
      <option value="">{t("其他角色…")}</option>{others.map(role => <option key={role.id} value={role.id}>{roleDisplayName(role)}</option>)}</select></label>}
    <div className="lv-inline lv-row-emotions" role="group" aria-label={t("{v1}情绪", { v1: label })}>{Object.entries(emotions).map(([value,name])=>{
      const directed = isDirectedNeutral(part)
      const pressed = value === 'neutral' ? (emotion === 'neutral' && !directed) : emotion === value
      return <button disabled={disabled} key={value} aria-pressed={pressed} onClick={()=>change({
        emotion: value,
        intensity: presetIntensity(value, 0),
        ...(value === 'neutral' && directed ? { instruct: undefined } : {}),
      })}>{t(name)}</button>
    })}</div>
    {isDirectedNeutral(part) && <small className="lv-muted">{t('当前按演播指令演绎')}</small>}
    <div className="lv-row-directions">
      {part.content != null && <label>{t('台词')}<textarea ref={textareaRef} disabled={disabled} value={body} onChange={event => setBody(event.target.value)} onBlur={commitBody} onKeyDown={event => {
        if ((event.ctrlKey || event.metaKey) && !event.altKey && (event.key === 'b' || event.key === 'B')) {
          if (canStructureEdit && onSplit) {
            event.preventDefault()
            onSplit(event.currentTarget.selectionStart)
          }
          return
        }
        if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); commitBody() }
      }}/></label>}
      {canStructureEdit && <div className="lv-inline lv-row-edit-tools">
        <button type="button" className="lv-subtle" disabled={disabled} title={t('在光标位置拆成两句 (Ctrl+B)')} onClick={() => onSplit?.(textareaRef.current?.selectionStart)}><Icon name="Scissors"/>{" " + t('在光标处拆句')}</button>
        <button type="button" className="lv-subtle" disabled={disabled || !canMergeNext} onClick={() => onMergeNext?.()}><Icon name="Merge"/>{" " + t('与下句合并')}</button>
        <button type="button" className="lv-subtle" disabled={disabled} onClick={() => setInserting(value => !value)}><Icon name="Plus"/>{" " + t('下方插入一句')}</button>
        <button type="button" className="lv-subtle" disabled={disabled} onClick={() => onOmit?.()}><Icon name="Trash2"/>{" " + t('跳过此句')}</button>
      </div>}
      {canStructureEdit && inserting && <form className="lv-inline lv-row-insert" onSubmit={handleInsertSubmit}>
        <input aria-label={t('新台词内容')} value={insertText} onChange={event => setInsertText(event.target.value)} placeholder={t('输入要插入的台词或旁白…')} autoFocus/>
        <button type="submit" className="lv-primary" disabled={disabled || !insertText.trim()}>{t('插入')}</button>
        <button type="button" onClick={() => { setInserting(false); setInsertText('') }}>{t('取消')}</button>
      </form>}
      <div className="lv-row-custom">
        <label>{custom ? t('自定义语气') : t('或写一句语气')}<input disabled={disabled} value={direction} placeholder={t('例如：') + t(legacyInstruct(emotion,part.intensity) || '轻声说，带点犹豫')}
          onChange={e=>setDirection(e.target.value)} onBlur={() => commitDirection()} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); commitDirection() } }}/></label>
        <button type="button" disabled={disabled} onClick={() => commitDirection()}>{t('使用')}</button>
        <Tooltip text={t("Edge 仅按情绪和强度调整语速与音调；手写语气在使用 LaiVox（推荐 · 增值付费）或支持语气指令的第三方配音平台时直接生效。")}><span className="lv-help" tabIndex={0} aria-label={t("语气说明")}>?</span></Tooltip>
      </div>
      {!canInstruct && <small className="lv-row-engine-hint">{engine === 'edge'
        ? t("手写语气在使用 LaiVox 引擎（推荐 · 增值付费）时直接生效；Edge 仅按情绪调整语速与音调。")
        : t("当前角色所用平台暂不支持手写语气；可改选 LaiVox 或支持语气指令的平台。")}</small>}
      {[...direction].length>60 && <small role="status">{t("语气最多 60 字")}</small>}
    </div>
  </div>
}
