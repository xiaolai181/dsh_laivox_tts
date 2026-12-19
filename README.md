# 小说配音（LaiVox）

**简体中文** · [English](README.en.md)

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的多角色有声剧配音工作台：导入 TXT、EPUB、PDF、Markdown、DOCX 与 HTML，支持 AI 自动编剧分角、LaiVox 云端精编与编导台逐句精修。支持单书多引擎混配——默认内置微软 Edge 在线语音开箱即用，可选富有情绪的 LaiVox 云端拟人配音，并支持自备 Key 接入**小米 MiMo、Breeze Blue、阿里云百炼、硅基流动、MiniMax、ElevenLabs、Fish Audio** 等 7 家第三方配音平台及 OpenAI 兼容本地 TTS。同时支持对话一键朗读、AI 排队建书与角色分轨导出，界面支持简体中文、繁体中文与英文。

![小说秒变多角色有声剧 — LaiVox DSH 多角色配音工作台](assets/screenshots/cover.png)

## 你能用它做什么

- **多格式导入，即导即听**：导入 TXT、EPUB、PDF、Markdown、DOCX 或 HTML，自动屏蔽封面/目录/版权页，支持前 500 字试读预览与无标题长文按字数零 AI 切分；也可新建书籍粘贴正文，第一段完成即可开听，不用等整章做完。
- **AI 编剧、云端精编与逐句精修**：单人朗读与规整的 `角色名：台词` 对话稿不消耗 AI；「多角色演绎」可选用本地 DSH 模型做基础分角，或启用 **LaiVox 云端精编**实现跨章人物建档、别名归并、防漏句校验与细腻逐句演播指令；搭配 **2 栏编导台**随时微调情绪预设、手写语气指令、`[pause:600ms]` 停顿、多音字发音词典、历史版本回退与 **AI 说话人复核**。
- **单书多引擎自由混配**：默认内置微软 Edge 在线语音（免账号开箱即用），可选 **LaiVox 拟人情绪配音**（支持在 LaiVox 浏览器扩展上传的「我的音色」），也可自备 Key 接入 **小米 MiMo V2.5 TTS、Breeze Blue TTS、阿里云百炼 DashScope、硅基流动 SiliconFlow、MiniMax、ElevenLabs、Fish Audio** 共 7 家第三方平台以及遵循标准 OpenAI TTS 格式的自建本地配音。同一本书的不同角色可分别指派引擎，单平台异常时健康段落继续合成不拖垮整章。
- **让 AI 当你的有声书助手**：在对话里直接说“把工作目录里的 book.txt 做成有声书”，AI 会在回答下方准备好导入预览和制作计划。点击确认后才会导入与制作，且任务自动排在已有队列之后，不会打断你正在听或正在做的书。
- **一键听 AI 回答，随手朗读片段**：点击回答下方的「用 Edge 朗读」，或直接说“读给我听”，系统会自动跳过代码块与链接地址，并读出表格文字；在输入框发送 `/laivox 一段文字` 也能快速生成音频，结果收纳在「书架 → 对话音频」。
- **专业导出与工程互通**：支持单章 MP3 / WAV、整本 ZIP、播客响度均衡，以及按角色切分的 **分轨 Stems ZIP**（时间轴对齐全长轨或单句切片）；另支持零密钥 `.lvproj.zip` 轻量工程包与 `.laivox` 跨端书包。

更完整的场景操作说明见 [使用指南](docs/GUIDE.md)。

| 沉浸式收听 | 多引擎统一选音 | 编导台逐句精修 |
|---|---|---|
| ![沉浸式收听](assets/screenshots/listen.png) | ![多引擎统一选音](assets/screenshots/roles.png) | ![编导台逐句精修](assets/screenshots/studio.png) |

| 智能导入预览 | 深色角色管理 | 对话音频片段 |
|---|---|---|
| ![智能导入预览](assets/screenshots/import.png) | ![深色角色管理](assets/screenshots/listen-dark.png) | ![对话音频片段](assets/screenshots/snippets.png) |

## 安装

安装前先准备好 `dsh` 命令：

- **DSH 桌面版**：在「应用程序」菜单中选「管理 dsh 命令…」→「安装」（位于「检查更新」下方），打开新终端执行 `dsh --version` 确认可用。桌面版的默认 Profile 名为 `desktop`。安装插件前请先启动一次桌面版，再**完全退出**（包括系统托盘），然后执行下方命令。详见 [官方桌面版文档](https://github.com/deepseek-ai/deepseek-harness/blob/38a6a5c/apps/desktop/README.zh.md#终端命令)。
- **DSH Web / 命令行版**：需要 Node.js 24.9 或更高版本，示例中使用 Profile 名 `web`。

如使用其他 Profile，将命令中的 `desktop` 替换为你的 Profile 名称即可。

### 在线安装（推荐）

```sh
dsh plugin --profile desktop add dsh-laivox-tts
```

直接安装 npm 上的预构建插件包，无需在本地编译或授权构建脚本（国内网络可自动受益于镜像加速）。

### GitHub Release 链接或离线安装包安装

如需锁定版本或无法直连 npm，可使用 Release 下载链接（将 `latest/download` 替换为 `download/v0.9.0` 可锁定版本），或从 [Releases](https://github.com/xiaolai181/dsh_laivox_tts/releases) 下载 `dsh-laivox-tts.tgz` 到本地后安装：

```sh
dsh plugin --profile desktop add "https://github.com/xiaolai181/dsh_laivox_tts/releases/latest/download/dsh-laivox-tts.tgz"
# 或使用本地文件：
dsh plugin --profile desktop add ./dsh-laivox-tts.tgz
```

<details>
<summary>从源码目录安装（开发者）</summary>

```sh
git clone https://github.com/xiaolai181/dsh_laivox_tts.git laivox-tts
cd laivox-tts
npx pnpm install          # 必须使用 pnpm，安装时会自动构建 lib/
dsh plugin --profile desktop add .
```

Profile 会直接链接到该源码目录，安装后请勿移动或删除。执行 `git pull` 更新源码后，需再次运行 `npx pnpm install` 重新构建。

> **从源码安装改回插件包安装时**：执行 `dsh plugin remove` 后，Profile 的 `node_modules` 下仍会保留 `dsh-laivox-tts` 目录链接。请先只删除该链接本身（Windows 上使用不带 `/s` 的 `rmdir`），再安装插件包，避免误删源码目录内的文件。

</details>

### 安装完成后

- **桌面版**：重新打开 DeepSeek Harness。**Web 版**：重启 `dsh web`。
- 左侧栏会出现「小说配音（LaiVox）」。
- 可通过 `dsh plugin --profile desktop list` 查看安装状态。

### 更新与卸载

- **更新**：重新运行一次安装命令即可（使用 `latest/download` 会自动获取最新版）。
- **卸载**：运行 `dsh plugin --profile desktop remove dsh-laivox-tts`。已导入的书籍与生成的音频会保留在本机。

## 五分钟上手

可在 **DSH 设置 → 通用设置 → 语言** 中切换简体中文、繁体中文或英文，工作台会同步跟随。

1. 从侧栏打开「小说配音（LaiVox）」。工作台顶部按流程顺序包含**书架**、**收听**、**编导台**、**快速配音**四个主场景页签，**音色库**可在选音色面板与快速配音入口打开。
2. 首次打开若书架为空，会自动放好两本预置试听示例：《社戏 · 月夜行船 · Edge》（Edge 单人朗读）与《绿野仙踪 · 营救铁皮人 · LaiVox》（LaiVox 多角色配音），点开即可直接试听，不需要时可随时删除。
3. 在 **书架 →「导入电子书 / 文档」** 选择 TXT / EPUB / PDF / Markdown / DOCX / HTML 小说文件（或点击「新建书籍」粘贴正文，也可导入 `.lvproj.zip` 工程包、`.laivox` 书包与跨端 JSON 配方）；分章有误时可展开前 500 字试读预览或按字数切分，确认后可一键「导入并立即收听」。
4. 在**收听**或**编导台**可选择单人朗读、多角色演绎或批量流水线：支持 AI 云端精编与本地基础分角、逐句情绪/语气指令与 `[pause:600ms]` 停顿精修、多音字词典、AI 说话人复核、播客响度均衡、角色音色配方套用与分轨 Stems ZIP 导出；第一段生成完毕即可播放，支持倍速、定时关闭、书签、随读高亮与自动续播下一章（可在设置中关闭）。

## 配音工作台核心能力

- **多引擎发声与单书混配**：内置微软 Edge 在线语音，支持可选 LaiVox 云端拟人语音、自备 Key 的 7 家第三方配音平台（**小米 MiMo V2.5 TTS、Breeze Blue TTS、阿里云百炼 DashScope、硅基流动 SiliconFlow、MiniMax、ElevenLabs、Fish Audio**），以及遵循标准 OpenAI TTS 格式的自建本地配音；同一本书的不同角色可分别指派引擎，某平台限流或异常时健康段落继续合成并标为「部分完成」，播放自动跳过缺失段且支持一键补完。
- **AI 编剧、云端精编与编导台精修**：支持本地 DSH 模型基础分角，也可按需选用 **LaiVox 云端精编**（跨章人物建档与别名归并、防漏句校验与逐句演播指令）及「LaiVox 说话人复核」（采纳修正后仅重合成改动句，未改句复用缓存）；2 栏编导台支持情绪预设、语气指令、停顿标签、发音词典与单句历史版本回退。
- **角色配方与多章批量流水线**：在**项目配方与批量制作**面板可将当前书籍的音色绑定、默认引擎与词典沉淀为**角色配方**，一键套用到新书（已锁定的单角色音色保持受保护不被覆盖）或以 JSON 导入/导出；批量流水线支持「全书章节」与「仅未制作音频章节」，结构化对话自动直分角（无 AI 请求）而普通小说可选自动回退 AI 编剧（提前统计预计请求数），进度持久化支持单章失败记录与局部重跑、全部暂停与恢复继续。
- **分轨导出与全路由分级合规校验**：在整章合辑导出之外，支持对单章导出**时间轴对齐全长轨（aligned）**或**按角色切片（clips）**的 WAV/MP3 **分轨（Stems）ZIP 包**（aligned 模式自动对多采样率与单/双声道重采样对齐）；单章、整本、分轨、快速配音下载及含音频的 `.laivox` 导出均由宿主强制核验分级合规确认状态。
- **零密钥轻量工程包与 `.laivox` 书包**：支持导出/导入 `.lvproj.zip` 工程包（仅包含剧本、角色映射、词典与配方，不含密钥也不包含音频文件，上限 50 MiB）用于轻量共享或模板迁移；如需携带已合成音频跨端互通，可导出 `.laivox` 书包（无口令，持有文件的人可读取正文和音频；流式传输，最大支持 256 MiB）。

## 隐私与费用

- **微软 Edge 在线语音**：默认内置，无需注册账号。待朗读或合成的文字会发送至微软 Edge 在线语音服务，服务可用性与条款受微软方约束。
- **第三方配音平台与自建本地配音**：配置第三方配音平台或遵循标准 OpenAI TTS 格式的自建本地配音时，合成文本仅发送至你填写的地址，相关费用与服务条款由对应平台或本地运行环境决定；API Key 保存在本机凭据存储中，不会随工程包导出；自建本地配音的部署、适配与调试排障由用户自行负责。
- **AI 辅助功能**：正文清洗、多角色演绎编剧、导演参数调优与 AI 辅助分章会使用你在 DSH 中配置的模型，并计入对应模型额度；每一步都会先展示预计请求数，经你确认后才会调用。单人朗读从不调用模型。
- **LaiVox 引擎（可选增值）**：在设置的「制作与发声」中开启并保存 API Key。支持使用会员朗读额度或单独购买的朗读时长包，合成文字会发送至 LaiVox 服务并按其隐私与保留策略处理；API Key 保存在 DSH 凭据服务中，仅在使用 LaiVox 时连接服务。自有音色的上传与管理仍在 LaiVox 浏览器扩展中进行。
- **版权与权限边界**：请仅导入并制作你拥有合法使用权的文本，生成的音频、分轨与工程包仅供个人合规使用。AI 助手仅能读取当前对话的工作目录，无法删除书架中的任何书籍。

## 数据与本地存储

你的书架、正文、台词与已生成的音频全部保存在本机：

- **存储上限**：音频缓存默认上限为 2 GiB，可在「设置 → 存储」中调整为 0.5～20 GiB（修改后重新打开 DSH 生效）。空间达到上限时会暂停新制作，你可以随时按书或按章清理音频，正文和台词会保留。
- **对话音频清理**：通过对话生成的朗读音频若超过 7 天未收听会自动清理，可在设置中改为 1 天、30 天或永不清理；转存到书架后将永久保留。
- **彻底清除**：卸载插件后删除对应的插件数据目录即可完全清除本地数据。

<details>
<summary>数据目录与升级前备份说明</summary>

- 所有数据位于当前 Profile 目录下的 `<DSH 主目录>/profiles/<Profile 名>/dsh-laivox-tts/`（DSH 主目录默认为 `~/.dsh`），其中 `library.sqlite` 保存书架、台词、任务、音频与播放进度。
- **升级前建议备份**：完全退出 DSH 后复制整个 `dsh-laivox-tts` 目录。跨版本更新可能升级本地数据库结构（当前为 v22），升级后的数据库无法再被旧版本插件打开。
- 内置试听示例仅在全新空白 Profile 首次启动时写入一次（已有书籍的老 Profile 升级不会写入），删除后重启或升级不会重新出现。

</details>

<details>
<summary>文件规格与使用须知</summary>

- **PDF 支持**：支持包含可选中文字的 PDF，暂不支持纯图片扫描版。
- **导入限制**：单个文件最大 50 MiB；EPUB 解压后不超过 150 MiB（其中单个内部文件不超过 32 MiB）；PDF 不超过 5,000 页或 3,000 万字；单本书籍最多 5,000 章。
- **对话交互说明**：确认操作按钮、导入预览与生成结果仅挂在最新一轮回答下方；朗读首句通常约需 1～2 秒准备，后续段落约 0.5～1 秒；同一对话在多个窗口同时打开时，由 AI 发起的朗读会在这些窗口同步播放。

</details>



## 许可

LaiVox 自有的插件代码采用 [MIT 许可证](LICENSE)，LaiVox TTS 服务端和服务访问权限不在此范围内。LaiVox 品牌、图标和预置试听音频按各自的授权使用，详见 [许可与第三方声明](THIRD_PARTY_NOTICES.md)。
