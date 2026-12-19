import React, { useEffect, useRef, useState } from 'react'
import { get } from '../api.mjs'
import { translate as t } from '../i18n/locale.mjs'
import { Overlay } from './Overlay.jsx'

let cachedTermsPage = ''
let termsPagePromise = null

export function resetDownloadDisclaimerCacheForTests() {
  cachedTermsPage = ''
  termsPagePromise = null
}

function loadTermsPage() {
  if (cachedTermsPage) return Promise.resolve(cachedTermsPage)
  if (!termsPagePromise) {
    termsPagePromise = get('key')
      .then(data => {
        if (typeof data?.termsPage === 'string' && data.termsPage) cachedTermsPage = data.termsPage
        return cachedTermsPage
      })
      .catch(() => '')
      .finally(() => { termsPagePromise = null })
  }
  return termsPagePromise
}

export function useDownloadDisclaimer(termsPageProp) {
  const [open, setOpen] = useState(false)
  const [tier, setTier] = useState('laivox_full')
  const [lazyTermsPage, setLazyTermsPage] = useState(cachedTermsPage)
  const pendingAction = useRef(null)
  const seqRef = useRef(0)

  useEffect(() => {
    if (!open || tier !== 'laivox_full' || termsPageProp || lazyTermsPage) return
    let active = true
    void loadTermsPage().then(url => {
      if (active && url) setLazyTermsPage(url)
    })
    return () => { active = false }
  }, [open, tier, termsPageProp, lazyTermsPage])

  function requestDownload(action, options = {}) {
    if (typeof action !== 'function') return
    const seq = ++seqRef.current
    pendingAction.current = action
    if (options?.tier === 'standard_byok_edge' || options?.tier === 'laivox_full') {
      setTier(options.tier)
      setOpen(true)
      return
    }
    if (typeof options?.resolveTier === 'function') {
      void Promise.resolve()
        .then(() => options.resolveTier())
        .then(resolved => resolved === 'standard_byok_edge' ? 'standard_byok_edge' : 'laivox_full')
        .catch(() => 'laivox_full')
        .then(resolvedTier => {
          if (seqRef.current !== seq) return
          setTier(resolvedTier)
          setOpen(true)
        })
      return
    }
    setTier('laivox_full')
    setOpen(true)
  }

  function confirmDownload() {
    seqRef.current += 1
    const confirmedTier = tier
    const action = pendingAction.current
    pendingAction.current = null
    setOpen(false)
    action?.(confirmedTier)
  }

  function cancelDownload() {
    seqRef.current += 1
    pendingAction.current = null
    setOpen(false)
  }

  return {
    open,
    tier,
    termsPage: termsPageProp || lazyTermsPage,
    requestDownload,
    confirmDownload,
    cancelDownload,
  }
}

export function DownloadDisclaimerDialog({ open, tier = 'laivox_full', termsPage, onConfirm, onCancel, theme, skin }) {
  if (!open) return null
  if (tier === 'standard_byok_edge') {
    return <Overlay title={t("音频合规与自备引擎确认")} close={onCancel} variant="confirm" theme={theme} skin={skin}>
      <ul>
        <li>{t("内容合规与版权自责：请确认原文本来源合法且不含色情、暴力、低俗、违法或侵权内容，并由您独立承担相应法律责任。")}</li>
        <li>{t("配音来源使用责任：本次导出音频由 Edge 在线语音、第三方配音平台或自建本地配音生成，请自行遵守对应平台或服务的使用规范与条款。")}</li>
      </ul>
      <div className="lv-inline lv-dialog-actions">
        <button type="button" className="lv-primary" onClick={onConfirm}>{t("我已知晓并承诺遵守，继续下载")}</button>
        <button type="button" autoFocus onClick={onCancel}>{t("取消")}</button>
      </div>
    </Overlay>
  }
  return <Overlay title={t("音频下载与使用免责声明")} close={onCancel} variant="confirm" theme={theme} skin={skin}>
    <ul>
      <li>{t("仅供本人收听：本次下载的音频仅供您本人个人离线收听使用，严禁公开传播、分享给他人、上传至任何网络平台/社群或用于商业用途。")}</li>
      <li>{t("内容合规与版权自责：您应确保原文本来源合法且不含色情、暴力、低俗、违法或侵权内容，并独立承担全部法律责任。")}</li>
      <li>{t("违规后果：因违规使用、侵权或擅自传播引发的一切后果由您自行承担，本平台不承担连带责任并保留终止服务的权利。")}</li>
    </ul>
    {termsPage && <p><a href={termsPage + '#disclaimer'} target="_blank" rel="noopener noreferrer">{t("查看完整《用户服务协议与免责声明》↗")}</a></p>}
    <div className="lv-inline lv-dialog-actions">
      <button type="button" className="lv-primary" onClick={onConfirm}>{t("我已知晓并承诺遵守，继续下载")}</button>
      <button type="button" autoFocus onClick={onCancel}>{t("取消")}</button>
    </div>
  </Overlay>
}
