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
  const [lazyTermsPage, setLazyTermsPage] = useState(cachedTermsPage)
  const pendingAction = useRef(null)

  useEffect(() => {
    if (!open || termsPageProp || lazyTermsPage) return
    let active = true
    void loadTermsPage().then(url => {
      if (active && url) setLazyTermsPage(url)
    })
    return () => { active = false }
  }, [open, termsPageProp, lazyTermsPage])

  function requestDownload(action) {
    if (typeof action !== 'function') return
    pendingAction.current = action
    setOpen(true)
  }

  function confirmDownload() {
    const action = pendingAction.current
    pendingAction.current = null
    setOpen(false)
    action?.()
  }

  function cancelDownload() {
    pendingAction.current = null
    setOpen(false)
  }

  return {
    open,
    termsPage: termsPageProp || lazyTermsPage,
    requestDownload,
    confirmDownload,
    cancelDownload,
  }
}

export function DownloadDisclaimerDialog({ open, termsPage, onConfirm, onCancel, theme, skin }) {
  if (!open) return null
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
