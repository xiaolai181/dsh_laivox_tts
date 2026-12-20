import React from 'react'
import { translate as t } from '../i18n/locale.mjs'
import { Icon } from '../components/Icon.jsx'

const LOCAL_OPENAI_SPEC = `POST http://localhost:8880/v1/audio/speech
Content-Type: application/json

{
  "model": "kokoro",
  "input": "你好，这是一段本地配音测试。",
  "voice": "zf_xiaoxiao",
  "response_format": "wav",
  "instructions": "可选语气说明"
}
# 成功需返回 HTTP 200 及 WAV/MP3 二进制音频流
# 可选音色列表：GET /v1/audio/voices 或 GET /v1/voices`

export function QuickGuideCard({ onJump }) {
  return <section className="lv-card lv-guide-card" id="lv-guide" aria-labelledby="lv-guide-title">
    <div className="lv-settings-card-head">
      <div className="lv-settings-card-title-group">
        <span className="lv-settings-card-icon is-accent"><Icon name="BookOpen" size={14}/></span>
        <h3 id="lv-guide-title">{t('3 分钟快速指南')}</h3>
        <span className="lv-settings-badge">{t('6 个主题')}</span>
      </div>
    </div>
    <small className="lv-muted">
      {t('展开下方任意主题即可查看操作要点，并可一键跳转到对应功能。')}
    </small>

    <div className="lv-guide-list">
      <details className="lv-guide-item">
        <summary>{t('1. 快速上手三步曲')}</summary>
        <div className="lv-guide-body">
          <p>{t('首次打开自带 2 本预置试听示例书，点开即可直接播放。')}</p>
          <p>{t('点击顶栏「书架 → 导入文件」，可导入 TXT / EPUB / PDF / Markdown / DOCX / HTML 并支持同源追加新章，也可新建书籍粘贴正文。')}</p>
          <p>{t('选择单人朗读或多角色演绎后点击「开始制作」，前两段合成完毕即可边听边做；也可用 /laivox 在对话里快速朗读片段。')}</p>
          {onJump && <button type="button" className="lv-subtle" onClick={() => onJump('library')}>{t('打开书架导入')}</button>}
        </div>
      </details>

      <details className="lv-guide-item">
        <summary>{t('2. 选哪种语音引擎')}</summary>
        <div className="lv-guide-body">
          <p>{t('微软 Edge 在线语音：默认内置，无需账号即可开箱即用，不支持手写语气提示。')}</p>
          <p>{t('LaiVox 云端语音（推荐）：增值付费，支持每句拟人情感、手写语气指令及自有克隆音色。')}</p>
          <p>{t('第三方配音平台：自带 API Key 接入硅基流动、阿里云百炼、MiniMax、Breeze Blue、ElevenLabs、Fish Audio、小米 MiMo，按对应平台规则计费。')}</p>
          <p>{t('自建本地配音：接入用户自行部署并遵循标准 OpenAI TTS 格式的本地语音服务。')}</p>
          {onJump && <button type="button" className="lv-subtle" onClick={() => onJump('models')}>{t('去选择默认引擎')}</button>}
        </div>
      </details>

      <details className="lv-guide-item">
        <summary>{t('3. 单人朗读与轻量 AI 编剧说明')}</summary>
        <div className="lv-guide-body">
          <p>{t('单人朗读：整章用一个旁白音色直接合成，不调用任何 AI 模型。')}</p>
          <p>{t('按格式自动分角：当正文已写明「角色：台词」结构时直接拆分分配，不耗 AI 请求。')}</p>
          <p>{t('多角色 AI 编剧：使用你在 DSH 设置的模型辨别说话人与情绪，开始前会弹出预计请求数供确认。')}</p>
          <p>{t('多角色分角支持「本地基础分角」（快速初稿，可在编导台微调）与「LaiVox 云端精编」（跨章建档、防漏句校验与整章说话人复核），可在制作单中按书切换。')}</p>
          {onJump && <button type="button" className="lv-subtle" onClick={() => onJump('studio')}>{t('打开编导台')}</button>}
        </div>
      </details>

      <details className="lv-guide-item">
        <summary>{t('4. 第三方配音平台与自建本地配音（OpenAI 标准）')}</summary>
        <div className="lv-guide-body">
          <p>{t('操作流程：选配音平台与站点 → 填入 Key 或本地地址 → 刷新音色 → 测试发声 → 验证并保存。')}</p>
          <p>{t('自建本地配音仅支持遵循标准 OpenAI TTS 兼容格式的接口（POST /v1/audio/speech 直接返回 WAV/MP3 二进制流）。')}</p>
          <p>{t('提醒：本地配音服务的部署、端口映射与调试排障均由用户自行负责，插件不提供本地环境的调试或解释支持。')}</p>
          <pre className="lv-code-block"><code>{LOCAL_OPENAI_SPEC}</code></pre>
          {onJump && <button type="button" className="lv-subtle" onClick={() => onJump('custom-engines')}>{t('去添加第三方配音平台')}</button>}
        </div>
      </details>

      <details className="lv-guide-item">
        <summary>{t('5. 编导台精修、多平台混配与导出')}</summary>
        <div className="lv-guide-body">
          <p>{t('点击任意台词可在右侧面板调整角色、情绪、语气提示、插入停顿及加入发音词典，支持 Ctrl+Z / Ctrl+Y 撤销重做。')}</p>
          <p>{t('每本书独立记住自己的默认配音来源；已单独指定音色的角色始终保留原设置，编导台支持多选批量混配，音色库也可一键应用到当前书。')}</p>
          <p>{t('同书多平台混配时若某一平台限流或故障，其余平台仍继续合成进入「部分完成」，播放自动跳过缺失段，可一键重试失败段或用 Edge 补完；切换单双模式命中已缓存音轨可零等待直切。')}</p>
          <p>{t('常用快捷键：空格播放/暂停，左右键切段，Shift+左右键快进快退 10 秒，[ / ] 调语速，M 标记重听，Ctrl+K 打开命令面板。')}</p>
          <p>{t('支持导出单章 MP3/WAV、整本 ZIP、按角色对齐分轨 ZIP、零密钥工程包与含音频书包（仅限个人离线收听）。')}</p>
          {onJump && <button type="button" className="lv-subtle" onClick={() => onJump('audio-dsp')}>{t('查看音频节奏与响度设置')}</button>}
        </div>
      </details>

      <details className="lv-guide-item">
        <summary>{t('6. 常见问题与空间清理')}</summary>
        <div className="lv-guide-body">
          <p>{t('首次播放通常需要 1 到 2 秒缓冲；Edge 语音不响应手写语气属于引擎能力限制，需换用 LaiVox 或支持语气指令的第三方平台。')}</p>
          <p>{t('对话产生的音频默认 7 天未听自动清理；可在「存储与帮助」调节音频上限、缩短保留期或一键清理旧版淘汰音频。')}</p>
          {onJump && <button type="button" className="lv-subtle" onClick={() => onJump('storage')}>{t('查看存储与清理')}</button>}
        </div>
      </details>
    </div>
  </section>
}
