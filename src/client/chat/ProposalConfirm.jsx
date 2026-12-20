import { displayText, deferText, translate as t } from '../i18n/locale.mjs'
import React, { useEffect, useRef, useState } from 'react'
import { explain, get } from '../api.mjs'
import { Icon } from '../components/Icon.jsx'
import { modelIdentity, ModelOptions } from '../editorial/ModelOptions.jsx'
import { confirmButtonDisabled, makeSummary, proposalSummary } from './proposalConfirm.mjs'
import { resolveEngineLabel } from '../../domain/role-voice-resolve.mjs'
import { notePackOpened } from '../workbench/packLink.mjs'

// A proposal under the reply, in the dock or on its tool card: a text to read
// (laivox_propose, /laivox) or a production batch for a book (laivox_make).
function requestSettings() {
  try { sessionStorage.setItem('laivox-open-production', '1') } catch { /* private mode */ }
  window.dispatchEvent(new Event('laivox-request-settings'))
}

function useHostedPlan({ enabled, session, id, options, actions, formatError = explain }) {
  const [revision, setRevision] = useState(0)
  const key = JSON.stringify([session, id, options ?? null, revision])
  const [state, setState] = useState({ key: '', plan: null, pending: false, error: '' })
  useEffect(() => {
    if (!enabled) {
      setState({ key, plan: null, pending: false, error: '' })
      return undefined
    }
    const controller = new AbortController()
    setState({ key, plan: null, pending: true, error: '' })
    const timer = setTimeout(() => {
      actions.preview(session, id, options, controller.signal).then(plan => {
        if (!controller.signal.aborted) setState({ key, plan, pending: false, error: '' })
      }).catch(error => {
        if (controller.signal.aborted || error?.name === 'AbortError') return
        setState({ key, plan: null, pending: false, error: deferText(() => formatError(error)) })
      })
    }, 200)
    return () => { clearTimeout(timer); controller.abort() }
  }, [enabled, key])
  const current = enabled && state.key === key ? state : { plan: null, pending: enabled, error: '' }
  return {
    ...current,
    refresh: () => setRevision(value => value + 1),
    expire: error => setState(value => value.key === key
      ? { key, plan: null, pending: false, error: deferText(() => explain(error)) }
      : value),
  }
}

function costConfirmation(plan) {
  if (!plan?.costPlan?.requiresConfirmation) return undefined
  const { proof, ...snapshot } = plan.costPlan
  return { snapshot, proof }
}

function CostNotice({ plan }) {
  const engines = plan?.costPlan?.engines ?? []
  return <>
    {engines.some(item => item.cost === 'laivox') && <span className="lv-hmeta">{t("LaiVox（推荐 · 增值付费）· 消耗当前 Key 朗读额度 · 约 {v1} 字", { v1: plan.costPlan.chars })}</span>}
    {engines.some(item => item.cost === 'byok') && <span className="lv-hmeta">{t('当前选择第三方配音平台（自带 Key），将消耗对应平台额度。')}</span>}
  </>
}

function PlanNotice({ hosted, busy }) {
  if (!hosted.error) return null
  return <div className="lv-hline">
    <span className="lv-halert lv-hgrow" role="alert">{displayText(hosted.error)}</span>
    <button type="button" className="lv-hbtn" disabled={busy} onClick={hosted.refresh}>{t('重新预览')}</button>
  </div>
}

function useKeyMissing(needed) {
  const [missing, setMissing] = useState(false)
  useEffect(() => {
    if (!needed) { setMissing(false); return undefined }
    const abort = new AbortController()
    get('key', {}, abort.signal).then(value => { if (!abort.signal.aborted) setMissing(value?.configured === false) }).catch(() => {})
    return () => abort.abort()
  }, [needed])
  return missing
}

const makePlanError = error => error?.message === 'VERSION_CONFLICT'
  ? t('章节在制作方案生成后被修改过，请让 AI 重新生成制作方案。') : explain(error)

const patchPlanError = error => error?.message === 'VERSION_CONFLICT'
  ? t('章节在生成建议后已被修改，请刷新后重新生成精修建议。') : explain(error)

const PATCH_EMOTIONS = { neutral: '平静', happy: '喜悦', sad: '悲伤', angry: '愤怒', afraid: '害怕', tense: '紧张', gentle: '温柔' }

function speakerText(id) {
  if (!id) return ''
  return id === 'narrator' ? t('旁白') : id
}

export function ProposalConfirm(props) {
  const kind = props.proposal?.kind
  if (kind === 'make') return <MakeConfirm {...props}/>
  if (kind === 'script_patch') return <ScriptPatchConfirm {...props}/>
  if (kind === 'lexicon_patch') return <LexiconPatchConfirm {...props}/>
  if (kind === 'add_chapters') return <AddChaptersConfirm {...props}/>
  if (kind === 'add_note') return <AddNoteConfirm {...props}/>
  return <TextConfirm {...props}/>
}

function AddChaptersConfirm({ proposal, session, actions, onSettled }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  async function settle(work) {
    if (pending.current) return
    pending.current = true
    setBusy(true); setError('')
    try {
      const result = await work()
      onSettled?.(result)
    }
    catch (failure) { setError(deferText(() => explain(failure))) }
    finally { pending.current = false; setBusy(false) }
  }
  return <div className="lv-hproposal">
    <div className="lv-hline">
      <span className="lv-hdot" aria-hidden="true"/>
      <span className="lv-hgrow">
        <span className="lv-htitle">《{proposal.title}》</span>
        <span className="lv-hmeta">{" " + t('· 添加 {count} 章', { count: proposal.chapters ?? 0 })}</span>
      </span>
      <span className="lv-hactions">
        <button className="lv-hbtn lv-hprimary" disabled={busy} onClick={() => void settle(() => actions.confirm(session, proposal.id))}>{busy ? t('正在写入…') : t('确认添加章节')}</button>
        <button className="lv-hbtn" disabled={busy} onClick={() => void settle(() => actions.dismiss(session, proposal.id))}>{t('忽略')}</button>
      </span>
    </div>
    {error && <span className="lv-halert" role="alert">{displayText(error)}</span>}
  </div>
}

function AddNoteConfirm({ proposal, session, actions, onSettled }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  async function settle(work) {
    if (pending.current) return
    pending.current = true
    setBusy(true); setError('')
    try {
      const result = await work()
      onSettled?.(result)
    }
    catch (failure) { setError(deferText(() => explain(failure))) }
    finally { pending.current = false; setBusy(false) }
  }
  return <div className="lv-hproposal">
    <div className="lv-hline">
      <span className="lv-hdot" aria-hidden="true"/>
      <span className="lv-hgrow">
        <span className="lv-htitle">{t('听书批注')}</span>
        <span className="lv-hmeta"> · {proposal.quote || proposal.title}</span>
      </span>
      <span className="lv-hactions">
        <button className="lv-hbtn lv-hprimary" disabled={busy} onClick={() => void settle(() => actions.confirm(session, proposal.id))}>{busy ? t('正在写入…') : t('确认保存批注')}</button>
        <button className="lv-hbtn" disabled={busy} onClick={() => void settle(() => actions.dismiss(session, proposal.id))}>{t('忽略')}</button>
      </span>
    </div>
    {error && <span className="lv-halert" role="alert">{displayText(error)}</span>}
  </div>
}

function ScriptPatchConfirm({ proposal, session, actions, onSettled }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  const alive = useRef(true)
  useEffect(() => () => { alive.current = false }, [])
  async function settle(work) {
    if (pending.current) return
    pending.current = true
    setBusy(true); setError('')
    try {
      const result = await work()
      onSettled?.(result)
    }
    catch (failure) { if (alive.current) setError(deferText(() => patchPlanError(failure))) }
    finally { pending.current = false; if (alive.current) setBusy(false) }
  }
  const patches = Array.isArray(proposal.patches) ? proposal.patches : []
  return <div className="lv-hproposal">
    <div className="lv-hline">
      <span className="lv-hdot" aria-hidden="true"/>
      <span className="lv-hgrow">
        <span className="lv-htitle">《{proposal.title}》</span>
        <span className="lv-hmeta">{" " + t('· AI 剧本精修建议 {count} 处', { count: proposal.count ?? patches.length })}</span>
        {proposal.summary && <span className="lv-hmeta"> · {proposal.summary}</span>}
      </span>
      <span className="lv-hactions">
        <button className="lv-hbtn lv-hprimary" disabled={busy} onClick={() => void settle(() => actions.confirm(session, proposal.id))}>
          {busy ? t('正在应用…') : t('确认应用剧本修改')}
        </button>
        <button className="lv-hbtn" disabled={busy} onClick={() => void settle(() => actions.dismiss(session, proposal.id))}>{t('忽略')}</button>
        {patches.length > 0 && <button className="lv-hbtn" disabled={busy} aria-expanded={open} onClick={() => setOpen(v => !v)}>
          {open ? t('收起') : t('查看明细')}<Icon name={open ? 'ChevronUp' : 'ChevronDown'} size={14}/>
        </button>}
      </span>
    </div>
    {open && <div className="lv-hexpand">
      <ul className="lv-hlist">
        {patches.map((p, idx) => <li key={idx}>
          <span>#{p.lineId + 1}</span>
          {p.roleId && <span> · {p.before?.roleId && p.before.roleId !== p.roleId ? `${speakerText(p.before.roleId)} → ` : ''}{speakerText(p.roleId)}</span>}
          {p.emotion && <span> · {p.before?.emotion && p.before.emotion !== p.emotion ? `${t(PATCH_EMOTIONS[p.before.emotion] ?? p.before.emotion)} → ` : ''}{t(PATCH_EMOTIONS[p.emotion] ?? p.emotion)}</span>}
          {p.instruct && <span> · {p.before?.instruct ? `${p.before.instruct} → ` : ''}{p.instruct}</span>}
          {p.pauseMs && <span> · +{p.pauseMs}ms</span>}
          {p.reason && <small>（{p.reason}）</small>}
        </li>)}
      </ul>
    </div>}
    {error && <span className="lv-halert" role="alert">{displayText(error)}</span>}
  </div>
}

function LexiconPatchConfirm({ proposal, session, actions, onSettled }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  const alive = useRef(true)
  useEffect(() => () => { alive.current = false }, [])
  async function settle(work) {
    if (pending.current) return
    pending.current = true
    setBusy(true); setError('')
    try {
      const result = await work()
      onSettled?.(result)
    }
    catch (failure) { if (alive.current) setError(deferText(() => explain(failure))) }
    finally { pending.current = false; if (alive.current) setBusy(false) }
  }
  const entries = Array.isArray(proposal.entries) ? proposal.entries : []
  return <div className="lv-hproposal">
    <div className="lv-hline">
      <span className="lv-hdot" aria-hidden="true"/>
      <span className="lv-hgrow">
        <span className="lv-htitle">{proposal.title || t('发音词典')}</span>
        <span className="lv-hmeta">{" " + t('· AI 词典建议 {count} 条', { count: proposal.count ?? entries.length })}</span>
        {proposal.summary && <span className="lv-hmeta"> · {proposal.summary}</span>}
      </span>
      <span className="lv-hactions">
        <button className="lv-hbtn lv-hprimary" disabled={busy} onClick={() => void settle(() => actions.confirm(session, proposal.id))}>
          {busy ? t('正在写入…') : t('确认写入词典')}
        </button>
        <button className="lv-hbtn" disabled={busy} onClick={() => void settle(() => actions.dismiss(session, proposal.id))}>{t('忽略')}</button>
        {entries.length > 0 && <button className="lv-hbtn" disabled={busy} aria-expanded={open} onClick={() => setOpen(v => !v)}>
          {open ? t('收起') : t('查看词条')}<Icon name={open ? 'ChevronUp' : 'ChevronDown'} size={14}/>
        </button>}
      </span>
    </div>
    {open && <div className="lv-hexpand">
      <ul className="lv-hlist">
        {entries.map((entry, idx) => <li key={idx}>{entry.term} → {entry.replacement}</li>)}
      </ul>
    </div>}
    {error && <span className="lv-halert" role="alert">{displayText(error)}</span>}
  </div>
}

// A production batch: confirm or dismiss as a whole; the chapter list is only
// shown. A chapter edited since the proposal fails the confirmation, and the AI
// has to make a new batch.
function MakeConfirm({ proposal, session, actions, onSettled }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  const alive = useRef(true)
  useEffect(() => () => { alive.current = false }, [])
  const summary = makeSummary(proposal)
  const hosted = useHostedPlan({ enabled: true, session, id: proposal.id, actions, formatError: makePlanError })
  const model = modelIdentity(hosted.plan?.selection) || (hosted.pending ? t('正在读取制作方案…') : '')
  const requests = hosted.plan?.requests
  async function settle(work) {
    if (pending.current) return
    pending.current = true
    setBusy(true); setError('')
    try {
      const result = await work()
      onSettled?.(result)
    }
    catch (failure) {
      if (alive.current) {
        if (failure?.message === 'MODEL_PLAN_STALE') hosted.expire(failure)
        else setError(deferText(() => makePlanError(failure)))
      }
    }
    finally { pending.current = false; if (alive.current) setBusy(false) }
  }
  const hidden = Math.max(0, summary.chapters - summary.titles.length)
  const cloudBlock = hosted.plan?.cloudBlockCode || null
  const synthBlock = hosted.plan?.synthBlock || null
  const blockCode = cloudBlock || synthBlock?.code || null
  const keyMissingByPlan = blockCode === 'LAIVOX_KEY_REQUIRED'
  const keyMissing = useKeyMissing(summary.engine === 'LaiVox') || keyMissingByPlan
  const planBlocked = Boolean(blockCode && !keyMissingByPlan)
  const isRefundBlocked = Boolean(synthBlock?.refundHeld || blockCode === 'LAIVOX_AI_REFUND_PENDING' || blockCode === 'REFUND_PENDING')
  const [packUrls, setPackUrls] = useState({ packPage: '', aiPackPage: '' })
  useEffect(() => {
    if (!planBlocked || isRefundBlocked) return undefined
    let live = true
    get('key').then(info => {
      if (!live || !info) return
      setPackUrls({ packPage: info.packPage || '', aiPackPage: info.aiPackPage || '' })
    }).catch(() => {})
    return () => { live = false }
  }, [planBlocked, isRefundBlocked])
  const buyHref = cloudBlock === 'DSH_AI_QUOTA_REQUIRED' ? packUrls.aiPackPage : packUrls.packPage
  const buyLabel = cloudBlock === 'DSH_AI_QUOTA_REQUIRED' ? t('选购 AI 精编包 ↗') : t('购买朗读时长包 ↗')
  return <div className="lv-hproposal">
    <div className="lv-hline">
      <span className="lv-hdot" aria-hidden="true"/>
      <span className="lv-hgrow"><span className="lv-htitle">{summary.title}</span>
        <span className="lv-hmeta">{" " + summary.engine + " " + t("· 制作") + " "}{summary.chapters}{" " + t("章 ·") + " "}{summary.mode}</span>
        <CostNotice plan={hosted.plan}/>
        {summary.usesAi && model && <span className="lv-hmeta">{model}{requests == null ? '' : ' · ' + t('预计 {requests} 次常规请求', { requests })}</span>}</span>
      <span className="lv-hactions">
        <button className="lv-hbtn lv-hprimary" disabled={confirmButtonDisabled({ busy, keyMissing, usesAi: summary.usesAi, requiresPlan: true, hosted, blocked: planBlocked })} onClick={() => { if (keyMissing) { requestSettings(); return } settle(async () => {
          if (planBlocked || !hosted.plan || (summary.usesAi && !hosted.plan.confirmation)) return
          return actions.confirm(session, proposal.id, { confirmation: hosted.plan.confirmation, costConfirmation: costConfirmation(hosted.plan) })
        }) }}>{busy ? t('正在加入…') : keyMissing ? t('先连接 LaiVox') : t('确认制作')}</button>
        {planBlocked && !isRefundBlocked && buyHref && (
          <a className="lv-hbtn" href={buyHref} target="_blank" rel="noopener noreferrer" onClick={() => notePackOpened()}>{buyLabel}</a>
        )}
        {planBlocked && <button className="lv-hbtn" type="button" onClick={() => requestSettings()}>{t('去设置')}</button>}
        <button className="lv-hbtn" disabled={busy} onClick={() => settle(() => actions.dismiss(session, proposal.id))}>{t("忽略")}</button>
        <button className="lv-hbtn" disabled={busy} aria-expanded={open} onClick={() => setOpen(value => !value)}>
          {open ? t('收起') : t('章节')}<Icon name={open ? 'ChevronUp' : 'ChevronDown'} size={14}/></button>
      </span>
    </div>
    {planBlocked && <span className="lv-halert" role="alert">{explain(blockCode)}</span>}
    {open && <div className="lv-hexpand">
      <ol className="lv-hlist">{summary.titles.map((title, index) => <li key={index}>{title}</li>)}</ol>
      {hidden > 0 && <span className="lv-hhint">{t("另有") + " "}{hidden}{" " + t("章")}</span>}
      <span className="lv-hhint">{summary.usesAi && hosted.plan
        ? t("会把正文发给 {model}，预计 {requests} 次常规请求，使用 DSH 模型额度。", { model, requests })
        : summary.usesAi ? t('正在读取制作方案…')
        : t("正文发往 {v1} 在线语音，不使用 DSH 模型额度。", { v1: summary.engine })}{t("确认后排在已有任务之后，不打断正在制作的内容。")}</span>
      {summary.usesAi && (proposal.cast > 0 || proposal.mode === 'multi' || summary.mode === t('多角色演绎')) && (
        <span className="lv-hhint">{t('可在编导台微调分角与语气，或在每本书的制作单切换 LaiVox 云端精编。')}</span>
      )}
    </div>}
    <PlanNotice hosted={hosted} busy={busy}/>
    {error && <span className="lv-halert" role="alert">{displayText(error)}</span>}
  </div>
}

// A text proposal as one summary line: confirm, dismiss, or open "adjust" to edit
// the text and the AI options. The text is fetched only when "adjust" opens.
function slimSelection(value) {
  if (!value || typeof value.provider !== 'string' || typeof value.model !== 'string') return null
  const slim = { provider: value.provider, model: value.model }
  if (value.reasoningEffort === null || typeof value.reasoningEffort === 'string') slim.reasoningEffort = value.reasoningEffort
  return slim
}

function TextConfirm({ proposal, session, actions, onSettled }) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState(null)
  const [clean, setClean] = useState(proposal.clean === true)
  const [cast, setCast] = useState(proposal.cast === true)
  const [models, setModels] = useState(null)
  const [picked, setPicked] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  const alive = useRef(true)
  useEffect(() => () => { alive.current = false }, [])
  useEffect(() => {
    if (!open || text !== null) return undefined
    const controller = new AbortController()
    actions.state(session, proposal.id, controller.signal)
      .then(value => { if (alive.current && typeof value?.text === 'string') setText(value.text) })
      .catch(failure => { if (alive.current && failure?.name !== 'AbortError') setError(deferText(() => explain(failure))) })
    return () => controller.abort()
  }, [open, text, session, proposal.id])
  useEffect(() => {
    if (!open || !(clean || cast) || models) return undefined
    const controller = new AbortController()
    get('models', {}, controller.signal)
      .then(value => { if (!controller.signal.aborted) setModels(Array.isArray(value) ? value : []) })
      .catch(() => { if (!controller.signal.aborted) setModels([]) })
    return () => controller.abort()
  }, [open, clean, cast, models])
  const previewOptions = open
    ? { clean, cast, ...(text !== null ? { text } : {}), ...(picked ? { selection: picked } : {}) }
    : undefined
  const summary = proposalSummary(proposal, previewOptions ?? {})
  const hosted = useHostedPlan({ enabled: summary.usesAi || (proposal.engine && proposal.engine !== "edge"), session, id: proposal.id, options: previewOptions, actions })
  const engineName = proposal.engineLabel || resolveEngineLabel(proposal.engine || 'edge', [], { short: true })
  const pitched = open ? (cast ? 'multi' : 'reading') : (proposal.mode === 'multi' || proposal.cast === true ? 'multi' : 'reading')
  const keyMissing = useKeyMissing(proposal.engine === 'laivox')
  const model = modelIdentity(hosted.plan?.selection) || (hosted.pending ? t('正在读取制作方案…') : '')
  const requests = hosted.plan?.requests
  async function settle(work) {
    if (pending.current) return
    pending.current = true
    setBusy(true); setError('')
    // Not `onSettled?.(await work())`: an absent callback would skip evaluating
    // its argument, and the request would never be sent.
    try {
      const result = await work()
      onSettled?.(result)
    }
    catch (failure) {
      if (alive.current) {
        if (failure?.message === 'MODEL_PLAN_STALE') hosted.expire(failure)
        else setError(deferText(() => explain(failure)))
      }
    }
    finally { pending.current = false; if (alive.current) setBusy(false) }
  }
  const confirm = () => settle(async () => {
    if (!summary.usesAi && (!proposal.engine || proposal.engine === 'edge')) return actions.confirm(session, proposal.id, previewOptions)
    if (!hosted.plan || (summary.usesAi && !hosted.plan.confirmation)) return
    return actions.confirm(session, proposal.id, { ...(previewOptions ?? {}), confirmation: hosted.plan.confirmation, costConfirmation: costConfirmation(hosted.plan) })
  })
  const dismiss = () => settle(() => actions.dismiss(session, proposal.id))
  return <div className="lv-hproposal">
    <div className="lv-hline">
      <span className="lv-hdot" aria-hidden="true"/>
      <span className="lv-hgrow"><span className="lv-htitle">{summary.title}</span>
        <span className="lv-hmeta"> · {engineName} · {summary.characters.toLocaleString()}{" " + t("字 ·") + " "}{summary.mode}</span>
        {proposal.engine !== 'laivox' && <CostNotice plan={hosted.plan}/>}
        {proposal.engine === 'laivox' && <span className="lv-hmeta">{pitched === 'multi' ? t('推荐使用 LaiVox（增值付费）：按每句语气拟人演绎，消耗当前 Key 朗读额度') : t('推荐使用 LaiVox（增值付费）：拟人自然朗读，消耗当前 Key 朗读额度')}</span>}
        {summary.usesAi && model && <span className="lv-hmeta">{model}{requests == null ? '' : ' · ' + t('预计 {requests} 次常规请求', { requests })}</span>}</span>
      <span className="lv-hactions">
        <button className="lv-hbtn lv-hprimary" disabled={confirmButtonDisabled({ busy, keyMissing, usesAi: summary.usesAi, requiresPlan: Boolean(proposal.engine && proposal.engine !== 'edge'), hosted, emptyText: open && text !== null && !text.trim() })} onClick={() => { if (keyMissing) { requestSettings(); return } confirm() }}>{busy ? t('正在加入…') : keyMissing ? t('先连接 LaiVox') : t('确认生成')}</button>
        <button className="lv-hbtn" disabled={busy} onClick={dismiss}>{t("忽略")}</button>
        <button className="lv-hbtn" disabled={busy} aria-expanded={open} onClick={() => setOpen(value => !value)}>
          {open ? t('收起') : t('调整')}<Icon name={open ? 'ChevronUp' : 'ChevronDown'} size={14}/></button>
      </span>
    </div>
    {open && <div className="lv-hexpand">
      {text === null && !error ? <span className="lv-hhint">{t("正在读取正文…")}</span>
        : <textarea aria-label={t("确认要朗读的正文")} disabled={busy} rows={3} value={text ?? ''} onChange={event => setText(event.target.value)}/>}
      <small>{t('正在确认的是上面看到的正文。')}</small>
      <div>
        <label><input type="checkbox" disabled={busy} checked={clean} onChange={event => setClean(event.target.checked)}/>{" " + t("AI 清洗")}</label>
        <label><input type="checkbox" disabled={busy} checked={cast} onChange={event => setCast(event.target.checked)}/>{" " + t("AI 编剧（多角色）")}</label>
      </div>
      {(clean || cast) && models?.length > 0 && <ModelOptions models={models} selection={picked ?? proposal.selection} disabled={busy} onChange={value => setPicked(slimSelection(value))}/>}
      {proposal.engine !== 'laivox' && cast && <span className="lv-hhint">{t("当前为 Edge 在线语音，暂不支持逐句语气演绎；可在工作台改用 LaiVox（推荐 · 增值付费）。")}</span>}
      <span className="lv-hhint">{summary.usesAi && hosted.plan
        ? t("开启 AI 时会把正文发给 {model}，预计 {requests} 次常规请求，使用 DSH 模型额度。", { model, requests })
        : summary.usesAi ? t('正在读取制作方案…')
        : t("确认后正文发往 {v1}，不使用 DSH 模型额度。", { v1: engineName })}</span>
      {cast && <span className="lv-hhint">{t('可在编导台微调分角与语气，或在每本书的制作单切换 LaiVox 云端精编。')}</span>}
    </div>}
    <PlanNotice hosted={hosted} busy={busy}/>
    {error && <span className="lv-halert" role="alert">{displayText(error)}</span>}
  </div>
}
