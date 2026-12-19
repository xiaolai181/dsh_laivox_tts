# Novel voices (LaiVox)

Turn TXT, EPUB, PDF, Markdown, DOCX, and HTML novels into single-voice readings or multi-voice audio dramas inside DeepSeek Harness: AI casting, LaiVox cloud scripting, and line-by-line Director Studio refinement. Mix engines per book—built-in Microsoft Edge online voices out of the box (no account required), expressive LaiVox cloud voices, 7 third-party BYOK providers (Xiaomi MiMo, Breeze Blue, DashScope, SiliconFlow, MiniMax, ElevenLabs, Fish Audio), and OpenAI-compatible local TTS—plus stems export, chat read-aloud, and AI queueing tools.

On first launch, two playable sample books are placed on your bookshelf—a single-voice Edge sample and a multi-voice LaiVox sample—so you can preview both styles right away and delete them anytime.

## What you can do

- **Multi-format import, play immediately**: Import TXT, EPUB, PDF, Markdown, DOCX, or HTML with automatic front/back matter filtering, 500-character previews, and zero-AI length splitting, or paste text into a new book. Playback begins as soon as the first segment is ready.
- **AI casting, cloud scripting & line-by-line refinement**: Single voice and `Speaker: line` scripts never call AI. Switch to **Multi-voice narration** using your DSH model for fast drafts, or **LaiVox Cloud Scripting** for cross-chapter cast profiles, alias merging, anti-omission checks, and expressive direction. Refine emotions, tone instructions, `[pause:600ms]` pauses, pronunciation lexicon, version rollback, and AI speaker review in the 2-column Director Studio.
- **Listen to AI replies and quick passages**: Click **Read aloud with Edge** next to an assistant message, ask the assistant to read aloud, or run `/laivox` on any passage. Chat clips stay organized under **Bookshelf → Chat audio** and can be saved to your bookshelf anytime.
- **Let AI help organize and queue**: Ask AI to check your bookshelf, prepare an import preview from your workspace, or queue chapters for production. Files delivered in chat also include one-click **Import into LaiVox**. Every import and model-assisted step shows a preview and waits for your confirmation.
- **Comfortable listening and pro export**: Adjust speed, sleep timer, resume position, bookmarks, podcast loudness leveling, and follow-along highlighting. Export chapters as MP3 / WAV, whole books as ZIP, per-role Stems ZIP, key-free `.lvproj.zip` projects, or `.laivox` archives.

## Voice engines (mix per book)

- **Microsoft Edge online voices (default)**: Ready out of the box with no sign-up—great for single-voice reading, basic multi-voice playback, and reading chat replies aloud.
- **LaiVox expressive voices (optional add-on)**: Switch in **Settings → Voice & Production** for per-line expressive delivery and access to **My voices** uploaded in the LaiVox browser extension. Requires an API key backed by a LaiVox membership reading allowance or a separately purchased read-aloud pack.
- **7 third-party BYOK providers**: Connect **Xiaomi MiMo V2.5 TTS, Breeze Blue TTS, DashScope, SiliconFlow, MiniMax, ElevenLabs, and Fish Audio** with your own API keys, assignable per role with per-provider fault isolation.
- **Self-hosted local TTS (OpenAI-compatible)**: Connect local servers implementing standard `POST /v1/audio/speech`; deployment and troubleshooting remain the user's responsibility.

## Privacy and notes

- **Language**: Follows **DSH Settings → General → Language** (Simplified Chinese, Traditional Chinese, and English).
- **Stored locally**: Your bookshelf, text, scripts, and audio stay on your machine. Unplayed chat audio expires after 7 days by default (configurable in Settings).
- **Online speech services**: Text being voiced is sent only to the speech engine you choose (Microsoft Edge, LaiVox, your configured third-party provider, or local TTS endpoint). API keys stay in the local credential store. Single-voice reading never uses DSH model quota.
- **PDF support**: Works with text-based PDFs; image-only scanned PDFs are not supported.
- **Chat assistance**: Before the assistant reads a book's text or notes, allow that book for the current conversation in the LaiVox bar. Notes and spoilers need a separate confirmation. Adding chapters or notes creates a proposal and writes only after you confirm.
- **Archive export**: `.laivox` files have no password; anyone with the file can read the text and audio. The local database is currently v22. Corruption or a newer schema stops automatic reopen.
