import React, { useState } from 'react'
import { translate as t } from '../i18n/locale.mjs'
import { Overlay } from './Overlay.jsx'

export function TermsConsentDialog({ keyInfo, onConfirm, theme, skin }) {
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState(false)

  async function accept() {
    if (saving) return
    setSaving(true)
    setSaveError(false)
    const ok = await onConfirm()
    if (!ok) {
      setSaving(false)
      setSaveError(true)
    }
  }

  return <Overlay title={t("用户服务协议与免责声明")} close={() => {}} dismissible={false} variant="confirm" theme={theme} skin={skin}>
    <p>{t("在开始使用「小说音频」前，请您仔细阅读并同意以下内容合规与免责条款：")}</p>
    <ul>
      <li>{t("技术工具中立：本插件仅为语音合成与文本辅助工具，不提供或推荐任何小说内容；您对导入文本及音色来源的合法性与合规性独立承担全部法律责任。")}</li>
      <li>{t("禁止违法违规内容（个人私听不豁免）：严禁处理、合成或导出任何违法、淫秽色情、低俗、血腥暴力、侵害未成年人权益或侵权内容；即使仅限个人私下收听亦严格禁止。")}</li>
      <li>{t("个人离线收听与禁止传播：导出或保存的所有音频仅供您本人个人非商业离线收听，严禁公开传播、分享给他人、上传平台或用于商业用途。")}</li>
    </ul>
    {(keyInfo?.termsPage || keyInfo?.privacyPage) && <div className="lv-inline">
      {keyInfo?.termsPage && <a href={keyInfo.termsPage + '#disclaimer'} target="_blank" rel="noopener noreferrer">{t("查看完整《用户服务协议与免责声明》↗")}</a>}
      {keyInfo?.privacyPage && <a href={keyInfo.privacyPage} target="_blank" rel="noopener noreferrer">{t("查看《隐私政策》↗")}</a>}
    </div>}
    {saveError && <p className="lv-error" role="alert">{t("同意状态保存失败，请检查插件状态后重试。")}</p>}
    <div className="lv-inline lv-dialog-actions">
      <button type="button" className="lv-primary" disabled={saving} autoFocus onClick={() => void accept()}>
        {saving ? t("正在保存…") : t("我已阅读并同意以上协议与免责声明")}
      </button>
    </div>
  </Overlay>
}
