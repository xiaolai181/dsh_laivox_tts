import React, { useEffect, useState } from 'react'
import { deferText, displayText, translate as t } from '../i18n/locale.mjs'
import { explain, get, post } from '../api.mjs'
import { Icon } from '../components/Icon.jsx'

export function LexiconSheet({ bookId, bookTitle, notify, onChanged, decide }) {
  const [scopeTab, setScopeTab] = useState(() => bookId ? 'book' : 'global')
  const [items, setItems] = useState([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [form, setForm] = useState({
    id: '',
    term: '',
    replacement: '',
    precededBy: '',
    followedBy: '',
    priority: 0,
    caseSensitive: false,
    enabled: true,
  })
  const [previewInput, setPreviewInput] = useState('')
  const [previewResult, setPreviewResult] = useState(null)
  const [previewBusy, setPreviewBusy] = useState(false)

  useEffect(() => {
    if (!bookId && scopeTab === 'book') setScopeTab('global')
  }, [bookId, scopeTab])

  const activeScope = scopeTab === 'book' && bookId ? `book:${bookId}` : 'global'

  async function load(signal) {
    setLoading(true)
    setError('')
    try {
      const data = await get('lexicon', { scope: activeScope }, signal)
      if (!signal?.aborted) setItems(Array.isArray(data?.items) ? data.items : [])
    } catch (err) {
      if (!signal?.aborted) setError(deferText(() => explain(err)))
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }

  useEffect(() => {
    const abort = new AbortController()
    void load(abort.signal)
    return () => abort.abort()
  }, [activeScope])

  function resetForm() {
    setForm({ id: '', term: '', replacement: '', precededBy: '', followedBy: '', priority: 0, caseSensitive: false, enabled: true })
  }

  async function saveRule(event) {
    event.preventDefault()
    if (saving) return
    const term = form.term.trim()
    const replacement = form.replacement.trim()
    if (!term || !replacement) return
    setSaving(true)
    setError('')
    try {
      await post('lexicon/save', {
        ...(form.id ? { id: form.id } : {}),
        scope: activeScope,
        term,
        replacement,
        precededBy: form.precededBy.trim(),
        followedBy: form.followedBy.trim(),
        priority: Number.parseInt(form.priority, 10) || 0,
        caseSensitive: Boolean(form.caseSensitive),
        enabled: Boolean(form.enabled),
      })
      resetForm()
      await load()
      onChanged?.()
      notify?.(deferText(() => t('已保存发音规则')))
    } catch (err) {
      setError(deferText(() => explain(err)))
    } finally {
      setSaving(false)
    }
  }

  async function toggleRule(rule) {
    setSaving(true)
    try {
      await post('lexicon/save', { ...rule, enabled: !rule.enabled })
      await load()
      onChanged?.()
    } catch (err) {
      setError(deferText(() => explain(err)))
    } finally {
      setSaving(false)
    }
  }

  async function removeRule(id) {
    if (saving) return
    if (typeof decide === 'function') {
      const choice = await decide({
        title: deferText(() => t('删除这条发音规则？')),
        text: deferText(() => t('删除后需要重新添加才能恢复。')),
        choices: [['delete', deferText(() => t('删除'))], [null, deferText(() => t('取消'))]],
        destructive: true,
      })
      if (choice !== 'delete') return
    }
    setSaving(true)
    try {
      await post('lexicon/delete', { id })
      if (form.id === id) resetForm()
      await load()
      onChanged?.()
      notify?.(deferText(() => t('已删除发音规则')))
    } catch (err) {
      setError(deferText(() => explain(err)))
    } finally {
      setSaving(false)
    }
  }

  async function runPreview(event) {
    event?.preventDefault?.()
    if (!previewInput.trim() || previewBusy) return
    setPreviewBusy(true)
    try {
      const res = await post('lexicon/preview', { text: previewInput, bookId: bookId || undefined })
      setPreviewResult(res)
    } catch (err) {
      setError(deferText(() => explain(err)))
    } finally {
      setPreviewBusy(false)
    }
  }

  return <div className="lv-lexicon-sheet">
    <div className="lv-lexicon-tabs" role="tablist" aria-label={t('发音词典作用域')}>
      <button type="button" role="tab" aria-selected={scopeTab === 'book'} disabled={!bookId}
        onClick={() => { resetForm(); setScopeTab('book') }}>
        {bookId ? t('本书专用 · {title}', { title: bookTitle || t('当前书籍') }) : t('本书专用（请先打开书籍）')}
      </button>
      <button type="button" role="tab" aria-selected={scopeTab === 'global'}
        onClick={() => { resetForm(); setScopeTab('global') }}>
        {t('全局通用')}
      </button>
    </div>

    <p className="lv-muted">
      {t('优先按“本书专用 → 全局通用”、上下文约束更严格、词组更长顺序匹配；仅替换合成时的读音，不改动页面展示文本。')}
    </p>

    <form className="lv-lexicon-form" onSubmit={saveRule}>
      <div className="lv-lexicon-grid">
        <label>
          <span>{t('原词（多音字/专有名词）')}</span>
          <input required maxLength={128} value={form.term} onChange={e => setForm(f => ({ ...f, term: e.target.value }))} placeholder={t('例如：银行')}/>
        </label>
        <label>
          <span>{t('期望读音或同音替换词')}</span>
          <input required maxLength={256} value={form.replacement} onChange={e => setForm(f => ({ ...f, replacement: e.target.value }))} placeholder={t('例如：银hang 或 银航')}/>
        </label>
      </div>
      <details className="lv-script-detail" open={Boolean(form.precededBy || form.followedBy || Number(form.priority) !== 0 || form.caseSensitive || !form.enabled) || undefined}>
        <summary>{t('高级匹配条件（可选）')}</summary>
        <div className="lv-lexicon-grid">
          <label>
            <span>{t('仅当紧跟在此字词后（可选）')}</span>
            <input maxLength={64} value={form.precededBy} onChange={e => setForm(f => ({ ...f, precededBy: e.target.value }))} placeholder={t('如：姓（匹配 姓单）')}/>
          </label>
          <label>
            <span>{t('仅当紧随其后是（可选）')}</span>
            <input maxLength={64} value={form.followedBy} onChange={e => setForm(f => ({ ...f, followedBy: e.target.value }))} placeholder={t('如：卡')}/>
          </label>
        </div>
        <div className="lv-lexicon-meta-row">
          <label className="lv-lexicon-priority">
            <span>{t('优先级')}</span>
            <input type="number" min={-1000} max={1000} value={form.priority} onChange={e => setForm(f => ({ ...f, priority: e.target.value }))}/>
          </label>
          <label className="lv-check">
            <input type="checkbox" checked={form.caseSensitive} onChange={e => setForm(f => ({ ...f, caseSensitive: e.target.checked }))}/>
            {t('区分英文大小写')}
          </label>
          <label className="lv-check">
            <input type="checkbox" checked={form.enabled} onChange={e => setForm(f => ({ ...f, enabled: e.target.checked }))}/>
            {t('启用')}
          </label>
        </div>
      </details>
      <div className="lv-inline">
        <button type="submit" className="lv-primary" disabled={saving || !form.term.trim() || !form.replacement.trim()}>
          <Icon name={form.id ? 'Check' : 'Plus'}/>{" " + (form.id ? t('更新规则') : t('添加规则'))}
        </button>
        {form.id && <button type="button" className="lv-subtle" onClick={resetForm}>{t('取消编辑')}</button>}
      </div>
    </form>

    {error && <p role="alert" className="lv-error">{displayText(error)}</p>}

    <form className="lv-lexicon-preview" onSubmit={runPreview}>
      <label>
        <span>{t('即时试测（验证当前词典替换效果）')}</span>
        <div className="lv-inline">
          <input value={previewInput} onChange={e => setPreviewInput(e.target.value)} placeholder={t('输入样句测试实际送入引擎的读音…')}/>
          <button type="submit" disabled={previewBusy || !previewInput.trim()}>{previewBusy ? t('测试中…') : t('测试命中')}</button>
        </div>
      </label>
      {previewResult && <div className="lv-lexicon-preview-box">
        <div><small>{t('页面显示：')}</small><span>{previewResult.displayText}</span></div>
        <div><small>{t('送入引擎：')}</small><strong>{previewResult.spokenText}</strong></div>
        <small className="lv-muted">{t('共命中 {count} 处替换', { count: previewResult.applied ?? 0 })}</small>
      </div>}
    </form>

    <section className="lv-lexicon-list" aria-label={t('词典规则列表')}>
      <h3>{t('已配置规则 ({count})', { count: items.length })}</h3>
      {loading ? <p role="status" className="lv-muted">{t('正在读取词典…')}</p>
        : !items.length ? <p className="lv-muted">{t('当前作用域暂无自定义发音规则。')}</p>
        : <ul className="lv-lexicon-ul">
          {items.map(rule => <li key={rule.id} className="lv-lexicon-item" data-disabled={!rule.enabled}>
            <div className="lv-lexicon-item-main">
              <strong>{rule.term} → {rule.replacement}</strong>
              <small className="lv-muted">
                {[
                  rule.precededBy ? t('前接：{v1}', { v1: rule.precededBy }) : '',
                  rule.followedBy ? t('后接：{v1}', { v1: rule.followedBy }) : '',
                  t('权重 {n}', { n: rule.priority ?? 0 }),
                ].filter(Boolean).join(' · ')}
              </small>
            </div>
            <div className="lv-inline">
              <button type="button" className="lv-subtle" onClick={() => void toggleRule(rule)}>
                {rule.enabled ? t('停用') : t('启用')}
              </button>
              <button type="button" className="lv-subtle" onClick={() => setForm({ ...rule })}>{t('编辑')}</button>
              <button type="button" className="lv-subtle" aria-label={t('删除规则 {term}', { term: rule.term })} onClick={() => void removeRule(rule.id)}>
                <Icon name="Trash2"/>
              </button>
            </div>
          </li>)}
        </ul>}
    </section>
  </div>
}
