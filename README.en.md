# Novel voices (LaiVox)

[简体中文](README.md) · **English**

A multi-voice audio drama studio plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH). Import TXT, EPUB, PDF, Markdown, DOCX, and HTML into single-voice readings or multi-voice audio dramas—with AI casting, LaiVox cloud scripting, and line-by-line refinement in the 2-column Director Studio. Mix engines per book: built-in Microsoft Edge online voices out of the box (no account required), expressive LaiVox cloud voices, 7 third-party BYOK providers (**Xiaomi MiMo, Breeze Blue, DashScope, SiliconFlow, MiniMax, ElevenLabs, Fish Audio**), and OpenAI-compatible local TTS. Includes stems export, one-click chat read-aloud, AI queueing tools, and Simplified Chinese, Traditional Chinese, and English UI.

![Turn Novels into Multi-Voice Audio Dramas — LaiVox Voice Studio for DSH](assets/screenshots/cover.png)

## What you can do

- **Multi-format import, play immediately**: Import TXT, EPUB, PDF, Markdown, DOCX, or HTML with automatic front/back matter filtering, 500-character chapter previews, and zero-AI splitting by character count—or paste text into a new book. Playback begins as soon as the first segment is ready.
- **AI scripting, cloud refinement & Director Studio**: Single voice and structured `Speaker: line` scripts never call AI. Switch to **Multi-voice narration** using your local DSH model for fast drafts, or choose **LaiVox Cloud Scripting** for cross-chapter cast profiles, alias merging, anti-omission checks, and expressive per-line direction. Fine-tune lines in the 2-column Director Studio with emotion presets, tone instructions, `[pause:600ms]` pauses, pronunciation lexicon, line revision history, and **AI speaker review**.
- **Mix multiple voice engines per book**: Combine built-in Microsoft Edge voices (no account required), optional **LaiVox expressive voices** (with access to **My voices** uploaded in the LaiVox browser extension), 7 BYOK platforms (**Xiaomi MiMo V2.5 TTS, Breeze Blue TTS, DashScope, SiliconFlow, MiniMax, ElevenLabs, Fish Audio**), and OpenAI-compatible local TTS. Assign a different engine to each character; if one provider hits a limit, healthy segments finish normally and can be played with missing segments skipped.
- **Let AI help organize and queue**: Ask AI in chat to turn a book in your workspace into an audiobook. It prepares an import preview and a production plan below its reply, waits for your confirmation, and queues AI jobs behind your own without interrupting active playback or production.
- **Read AI replies and quick snippets aloud**: Click **Read aloud with Edge** next to any assistant message, or ask the assistant to read aloud (code blocks and URLs are skipped, table cells are read). You can also send `/laivox some text` to voice a passage—results stay organized under **Bookshelf → Chat audio**.
- **Pro exports & portable project bundles**: Export single-chapter MP3 / WAV, whole-book ZIP, podcast loudness leveling, time-aligned or per-role **Stems ZIP**, key-free `.lvproj.zip` project bundles, and cross-app `.laivox` archives.

Step-by-step walkthroughs are in the [user guide](docs/GUIDE.md) (Chinese).

| Immersive Listening | Unified Multi-Engine Picker | Director Studio Refinement |
|---|---|---|
| ![Immersive Listening](assets/screenshots/listen.png) | ![Unified Multi-Engine Picker](assets/screenshots/roles.png) | ![Director Studio Refinement](assets/screenshots/studio.png) |

| Smart Import Preview | Dark Cast Management | Chat Audio Snippets |
|---|---|---|
| ![Smart Import Preview](assets/screenshots/import.png) | ![Dark Cast Management](assets/screenshots/listen-dark.png) | ![Chat Audio Snippets](assets/screenshots/snippets.png) |

## Install

Make sure the `dsh` command is available:

- **DSH Desktop**: open the application menu and choose **Manage dsh Command… → Install** (below **Check for Updates…**). Open a new terminal and run `dsh --version` to verify. Desktop uses the `desktop` profile. Launch Desktop once before installing, then **fully quit it** (including from the system tray) before running the commands below. See the [official Desktop docs](https://github.com/deepseek-ai/deepseek-harness/blob/38a6a5c/apps/desktop/README.md#terminal-command).
- **DSH Web / CLI**: requires Node.js 24.9 or later. Replace `desktop` with `web` (or your own profile name) in the commands below.

### Online install (recommended)

```sh
dsh plugin --profile desktop add dsh-laivox-tts
```

This installs the prebuilt package from npm—nothing is compiled locally and no install scripts run.

### Install from GitHub Release or offline package

If npm is unavailable or you prefer pinning a release tarball, install via URL or download `dsh-laivox-tts.tgz` from [Releases](https://github.com/xiaolai181/dsh_laivox_tts/releases) (replace `latest/download` with `download/v0.9.2` to pin a version):

```sh
dsh plugin --profile desktop add "https://github.com/xiaolai181/dsh_laivox_tts/releases/latest/download/dsh-laivox-tts.tgz"
# Or from a downloaded local file:
dsh plugin --profile desktop add ./dsh-laivox-tts.tgz
```

<details>
<summary>Install from a source folder (for developers)</summary>

```sh
git clone https://github.com/xiaolai181/dsh_laivox_tts.git laivox-tts
cd laivox-tts
npx pnpm install          # pnpm is required; this also builds lib/
dsh plugin --profile desktop add .
```

The profile links directly to this folder, so keep it in place. After `git pull`, run `npx pnpm install` again to rebuild.

> **Switching back from a source install to a release package**: after `dsh plugin remove`, a `dsh-laivox-tts` link remains inside the profile's `node_modules`. Remove only that link (on Windows, use `rmdir` without `/s`) before reinstalling so files in your source folder are not deleted.

</details>

### After installing

- **Desktop**: reopen DeepSeek Harness. **Web**: restart `dsh web`.
- **Novel voices (LaiVox)** appears in the sidebar.
- Verify installed plugins with `dsh plugin --profile desktop list`.

### Update and uninstall

- **Update**: run the install command again (`latest/download` pulls the newest release).
- **Uninstall**: run `dsh plugin --profile desktop remove dsh-laivox-tts`. Your books and audio remain on disk.

## First five minutes

Choose your preferred language under **DSH Settings → General → Language** (Simplified Chinese, Traditional Chinese, or English).

1. Open **Novel voices (LaiVox)** from the sidebar. The workbench has four primary tabs (**Quick Studio**, **Listen**, **Director Studio**, and **Bookshelf**) plus a **Voice Library** button, with tasks and settings in the top right.
2. On a fresh empty profile, first launch places two ready-to-play sample books on your bookshelf—a single-voice Edge sample and a multi-voice LaiVox sample—so you can listen right away without an API key and delete them anytime.
3. Go to **Bookshelf → Import eBook / Document** to pick a TXT / EPUB / PDF / Markdown / DOCX / HTML file (or click **New book** to paste text, or import `.lvproj.zip`, `.laivox`, and JSON cast presets). Preview the first 500 characters per chapter or split by length with zero AI before confirming **Import & listen now**.
4. Open a chapter on **Listen** or **Director Studio** to choose **Single voice**, **Multi-voice narration**, or **Batch pipeline**: refine per-line emotions, tone instructions, `[pause:600ms]` pauses, pronunciation lexicon, and **AI speaker review**, with podcast loudness leveling, role presets, and stems ZIP export. Playback starts as soon as the first segment finishes, with speed control, sleep timer, bookmarks, follow-along highlighting, and optional auto-advance to the next chapter.

## Voice Studio Capabilities

- **Multi-engine mixing & fault isolation**: Combine built-in Microsoft Edge voices, optional expressive LaiVox cloud voices, 7 BYOK third-party providers (**Xiaomi MiMo V2.5 TTS, Breeze Blue TTS, DashScope, SiliconFlow, MiniMax, ElevenLabs, Fish Audio**), and standard OpenAI-compatible local TTS per role. If one provider hits rate limits or errors, healthy segments finish normally and can be played while skipping missing clips.
- **AI casting, cloud scripting & line-by-line refinement**: Draft roles quickly with your configured DSH model, or opt into **LaiVox Cloud Scripting** (cross-chapter cast profiles, alias merging, anti-omission checks, expressive direction) and **AI speaker review** (re-synthesize only edited lines while reusing cached clips). The 2-column Director Studio supports emotion presets, custom tone instructions, pause tags, pronunciation lexicon, and line version rollback.
- **Role presets & persistent batch runs**: Extract role bindings and lexicon rules into reusable JSON presets (preserving individually locked role voices), estimate AI casting costs across all or unfinished chapters, and pause, resume, cancel, or retry failed chapters in persistent batch runs.
- **Role stems & server-verified tiered compliance**: Export chapter audio as time-aligned full tracks (`aligned`) or per-role clips (`clips`) in WAV or MP3 ZIP bundles (aligned mode automatically resamples mixed-rate/channel clips to match). Every audio download route—chapter, whole-book, stems, quick studio download, and audio-bearing `.laivox`—verifies the matching compliance tier on the host.
- **Key-free `.lvproj.zip` & cross-app `.laivox` bundles**: `.lvproj.zip` archives (up to 50 MiB) carry scripts, roles, lexicon, and presets without API keys or binary audio. For cross-app transfer with synthesized audio, export `.laivox` bundles with no password: anyone who has the file can read the text and audio (streamed up to 256 MiB).

## Privacy and cost

- **Microsoft Edge online voices**: Built in as the default with no account needed. Text being voiced is sent to Microsoft's online Edge speech service; availability and terms are governed by Microsoft.
- **Third-party & local TTS services**: When using a third-party platform or an OpenAI-compatible local TTS server, text is sent only to the endpoint you configure under that provider's pricing and terms. API keys stay in DSH's local credential store and are never included in exported project bundles; deployment and troubleshooting of local TTS servers remain the user's responsibility.
- **AI features**: Text cleanup, multi-voice scripting, and AI chapter detection use the model configured in DSH and count against that model's quota. Every step displays the expected request count and waits for your confirmation. **Single voice** never calls a model.
- **LaiVox engine (optional add-on)**: Enable under **Settings → Production & Voice Engine** with an API key backed by a membership reading allowance or a separately purchased read-aloud pack. Text submitted for synthesis is sent to the LaiVox service under its service and retention policies. The API key is stored in DSH's credential store and LaiVox is only contacted when you use it. Uploading and editing custom voices stay in the LaiVox browser extension.
- **Rights and boundaries**: Import and voice only texts you own or are legally permitted to use; generated audio is for personal, lawful use. The AI assistant can only read files inside the current chat workspace and cannot delete books from your bookshelf.

## Local data and storage

Your bookshelf, text, scripts, and audio stay on your machine:

- **Audio storage limit**: 2 GiB by default, configurable from 0.5 to 20 GiB under **Settings → Storage** (takes effect after reopening DSH). Production pauses if the limit is reached; you can clear audio per book or chapter while keeping text and scripts intact.
- **Chat audio retention**: Unplayed chat audio expires after 7 days by default (configurable to 1 day, 30 days, or never). Saving a clip to the bookshelf keeps it permanently.
- **Complete removal**: Uninstall the plugin and delete its plugin data folder to wipe all local files.

<details>
<summary>Data folder and backup notes before upgrading</summary>

- All plugin data lives in `<DSH home>/profiles/<profile>/dsh-laivox-tts/` (default DSH home: `~/.dsh`), with `library.sqlite` storing your bookshelf, scripts, jobs, audio, and playback progress.
- **Back up before upgrading**: fully quit DSH and copy the entire `dsh-laivox-tts` folder. A newer release may upgrade the local database schema (currently v22), which older plugin versions cannot open.
- Built-in sample books are seeded only once on a fresh empty profile (existing profiles with books are untouched on upgrade) and will not reappear after deletion.

</details>

<details>
<summary>File limits and usage notes</summary>

- **PDF support**: Text-based PDFs are supported; image-only scanned PDFs are not supported.
- **Import limits**: Up to 50 MiB per file; EPUB archives up to 150 MiB uncompressed (32 MiB per internal file); PDFs up to 5,000 pages or 30 million characters; up to 5,000 chapters per book.
- **Chat behavior**: Confirmation controls, import previews, and outcomes appear only below the latest reply. The first read-aloud sentence usually takes 1–2 seconds to start (0.5–1 second for subsequent sentences). If the same chat is open in two windows, AI-triggered read-aloud plays in both.

</details>



## License

The LaiVox plugin code is released under the [MIT License](LICENSE). The LaiVox TTS server and access to it are not covered. The LaiVox brand, icons and preset voice samples are under their own terms. See [Third-party notices](THIRD_PARTY_NOTICES.md).
