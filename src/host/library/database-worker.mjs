import { parentPort, workerData } from 'node:worker_threads'
import { statSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { isCustomEngineId } from '../../domain/engine-caps.mjs'
import { DEFAULT_LOUDNESS_TARGET, defaultSettings, emotions, narrator, roleNameKey, validateProductionPatch } from '../../domain/production.mjs'
import { firstTitle, proposalSummary, titleOf } from '../input.mjs'
import { EDITORIAL_PROVIDER_CLOUD, normalizeEditorialProvider, resolveGenerationOptions } from '../../domain/workflow.mjs'
import { countAiBatches } from '../../domain/ai-batch.mjs'
import { extractWindowChars } from '../../domain/ai.mjs'
import { SEGMENT_VERSION, segmentChapter, segmentVersion } from '../../domain/segment.mjs'
import { normalizeInstruct } from '../../domain/voice-direction.mjs'
import { retentionCutoff } from '../snippets.mjs'
import { normalizeGender, ROLE_AGES, VOICE_RULE_LATEST } from '../../domain/voice-assignment.mjs'
import { SAMPLE_MIGRATION_PREFIX } from '../../domain/samples.mjs'
import { buildCompleteBaselineWhere, completeAudioJobWhere, completeJobOrder, isCompleteBaselineJob } from './complete-job-sql.mjs'
import { isJobAfterAudioClear, resolveAudioClearedAt } from '../redo-salt.mjs'
import { computeReadingCacheKey, narratorVoiceFingerprint } from '../reading-cache.mjs'
import { buildPreviewExcerpt, computeProgressPercent, extractSpeakerLines, matchChapterByQuery, matchRoleIds, resolvePlaybackCutoff, UNHEARD_OPENING } from '../../domain/companion.mjs'
import { BOOK_NOTES_LIMIT, NOTE_BODY_LIMIT, NOTE_QUOTE_LIMIT, NOTE_SPEAKER_LIMIT } from '../../domain/notes.mjs'
import { computePartsContentSignature, computePlanSignature } from '../../domain/audio-diff.mjs'
import {
  NON_ENGINE_VOICE_KEYS,
  allocateDistinctRoleName,
  isEngineVoiceKey,
  isGenericRoleName,
  matchCloudRole,
  readAutoBinding,
  roleIdentityKey,
  sanitizeAutoBindings,
  sanitizeHistoryCandidates,
  sanitizeReadingVoices,
} from '../../domain/book-voice-config.mjs'
import {
  computeFinalTargetStateDigest,
  computeReplacementConfigDigest,
  mergeRoleAliases,
  projectCandidateRoleOps,
  projectPresetVoiceMap,
} from '../../domain/candidate-projection.mjs'

function libraryErrorCode(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  const message = String(error?.message ?? error ?? '')
  const blob = `${code} ${message}`
  const hit = blob.match(/SQLITE_CORRUPT|SQLITE_NOTADB|SQLITE_FULL|SQLITE_READONLY|SQLITE_PERM|EACCES|EPERM|ENOSPC|LIBRARY_VERSION_UNSUPPORTED/)
  if (hit) return hit[0]
  if (/not a database|file is not a database/i.test(blob)) return 'SQLITE_NOTADB'
  if (/malformed|disk image/i.test(blob)) return 'SQLITE_CORRUPT'
  if (/readonly|read-only/i.test(blob)) return 'SQLITE_READONLY'
  if (/disk is full|database or disk is full/i.test(blob)) return 'SQLITE_FULL'
  if (/^[A-Z][A-Z0-9_]+$/u.test(message)) return message
  return message || code || 'LIBRARY_CLOSED'
}

let db
try {
  db = new DatabaseSync(workerData)
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=4000')
  db.exec('BEGIN IMMEDIATE')
} catch (error) {
  parentPort.postMessage({ error: libraryErrorCode(error) })
  process.exit(0)
}
const version = db.prepare('PRAGMA user_version').get().user_version
if (version > 25) {
  parentPort.postMessage({ error: 'LIBRARY_VERSION_UNSUPPORTED' })
  process.exit(0)
}
if (!version) db.exec([
  'CREATE TABLE IF NOT EXISTS books(id TEXT PRIMARY KEY,title TEXT NOT NULL,fingerprint TEXT,created INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS books_fingerprint ON books(fingerprint)',
  'CREATE TABLE IF NOT EXISTS chapters(id TEXT PRIMARY KEY,book TEXT NOT NULL REFERENCES books ON DELETE CASCADE, ordinal INTEGER NOT NULL,title TEXT NOT NULL,text TEXT NOT NULL,rev INTEGER NOT NULL DEFAULT 1,editorial TEXT,playback TEXT,UNIQUE(book,ordinal))',
  'CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,chapter TEXT NOT NULL REFERENCES chapters ON DELETE CASCADE,rev INTEGER NOT NULL,session TEXT,state TEXT NOT NULL,spec TEXT NOT NULL,progress TEXT NOT NULL DEFAULT \'{}\',created INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS jobs_queue ON jobs(state,created)',
  'CREATE INDEX IF NOT EXISTS jobs_chapter ON jobs(chapter,created DESC)',
  'CREATE TABLE IF NOT EXISTS audio(chapter TEXT NOT NULL REFERENCES chapters ON DELETE CASCADE,key TEXT NOT NULL,rate INTEGER NOT NULL,channels INTEGER NOT NULL,bytes INTEGER NOT NULL,pcm BLOB NOT NULL,PRIMARY KEY(chapter,key))',
  'CREATE TABLE IF NOT EXISTS roles(book TEXT NOT NULL REFERENCES books ON DELETE CASCADE,id TEXT NOT NULL,name TEXT NOT NULL,gender TEXT NOT NULL,voices TEXT NOT NULL,PRIMARY KEY(book,id))',
  'CREATE TABLE IF NOT EXISTS imports(id TEXT PRIMARY KEY,session TEXT,payload TEXT NOT NULL,created INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS proposals(id TEXT PRIMARY KEY,session TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL,created INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS proposals_session ON proposals(session,state,created)',
  'CREATE TABLE IF NOT EXISTS migrations(id TEXT PRIMARY KEY)',
  'PRAGMA user_version=1',
].join(';'))

if (version < 2) db.exec([
  'ALTER TABLE chapters ADD COLUMN characters INTEGER NOT NULL DEFAULT 0',
  'UPDATE chapters SET characters=length(text)',
  'CREATE TABLE audio_usage(used INTEGER NOT NULL)',
  'INSERT INTO audio_usage SELECT coalesce(sum(bytes),0) FROM audio',
  'CREATE TRIGGER audio_insert AFTER INSERT ON audio BEGIN UPDATE audio_usage SET used=used+new.bytes; END',
  'CREATE TRIGGER audio_delete AFTER DELETE ON audio BEGIN UPDATE audio_usage SET used=used-old.bytes; END',
  'PRAGMA user_version=2',
].join(';'))

if (version < 3) db.exec('CREATE TABLE published_imports(id TEXT PRIMARY KEY,session TEXT); PRAGMA user_version=3')
if (version < 4) db.exec([
  'CREATE TABLE import_reviews(source TEXT PRIMARY KEY,lineage TEXT NOT NULL,rev INTEGER NOT NULL,updated INTEGER NOT NULL,state TEXT NOT NULL)',
  'CREATE INDEX import_reviews_lineage ON import_reviews(lineage,updated DESC)',
  'PRAGMA user_version=4',
].join(';'))
if (version < 5) db.exec([
  'ALTER TABLE jobs ADD COLUMN priority INTEGER NOT NULL DEFAULT 0',
  'DROP INDEX IF EXISTS jobs_queue',
  'CREATE INDEX jobs_queue ON jobs(state,priority DESC,created)',
  'CREATE TABLE job_priorities(value INTEGER NOT NULL)',
  'INSERT INTO job_priorities VALUES(0)',
  'PRAGMA user_version=5',
].join(';'))
if (version < 6) db.exec([
  'ALTER TABLE books ADD COLUMN roles_rev INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE chapters ADD COLUMN playback_rev INTEGER NOT NULL DEFAULT 0',
  'CREATE TABLE settings(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL,value TEXT NOT NULL)',
  'CREATE TABLE operations(id TEXT PRIMARY KEY,kind TEXT NOT NULL,digest TEXT NOT NULL,result TEXT NOT NULL,created INTEGER NOT NULL)',
  'PRAGMA user_version=6',
].join(';'))
if (version < 7) db.exec([
  'CREATE TABLE IF NOT EXISTS key_meta(id INTEGER PRIMARY KEY CHECK(id=1),account TEXT NOT NULL,updated INTEGER NOT NULL)',
  'PRAGMA user_version=7',
].join(';'))
// v8: per-word timing of synthesized parts, kept apart from `audio` so older
// builds keep reading and writing their audio rows unchanged. The trigger ties
// the timing to its audio row, so every path that deletes audio cleans it up.
if (version < 8) db.exec([
  'CREATE TABLE IF NOT EXISTS audio_marks(chapter TEXT NOT NULL REFERENCES chapters ON DELETE CASCADE,key TEXT NOT NULL,marks TEXT NOT NULL,PRIMARY KEY(chapter,key))',
  'CREATE TRIGGER IF NOT EXISTS audio_marks_cleanup AFTER DELETE ON audio BEGIN DELETE FROM audio_marks WHERE chapter=old.chapter AND key=old.key; END',
  'PRAGMA user_version=8',
].join(';'))
// Conversation readings reuse chapter/audio storage, but are not shelf books.
// Never infer this origin from a title: existing user books keep their identity.
if (version < 9) db.exec([
  'CREATE TABLE IF NOT EXISTS chat_readings(book TEXT PRIMARY KEY REFERENCES books ON DELETE CASCADE,session TEXT NOT NULL)',
  'PRAGMA user_version=9',
].join(';'))
// v10: conversation readings expire after the retention period, counted from the
// last listen. Existing readings start counting now, not from their creation:
// otherwise the first sweep after the upgrade would delete them unannounced.
// Handled proposals keep only their summary (the text lives in the chapter).
if (version < 10) {
  const now = Date.now()
  // The query helpers are declared further down; use the database directly here.
  // A file whose version was lowered by hand (tests, a downgrade and re-upgrade)
  // may already have the column; only add it when missing.
  const columns = db.prepare('PRAGMA table_info(chat_readings)').all().map(column => column.name)
  if (!columns.includes('touched')) db.exec('ALTER TABLE chat_readings ADD COLUMN touched INTEGER NOT NULL DEFAULT 0')
  db.prepare('UPDATE chat_readings SET touched=?').run(now)
  const update = db.prepare('UPDATE proposals SET payload=? WHERE id=?')
  for (const row of db.prepare("SELECT id,payload FROM proposals WHERE state<>'pending'").all()) {
    update.run(JSON.stringify(proposalSummary(JSON.parse(row.payload))), row.id)
  }
  db.exec('PRAGMA user_version=10')
}
// v11: the voice rule a book was created with (1 = by gender only, 2 = gender and
// age) and an age band per role. Every existing book keeps rule 1 so its voices
// and audio keys stay as they are; new books are created with rule 2.
if (version < 11) {
  const has = (table, name) => db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === name)
  if (!has('books', 'voice_rule')) db.exec('ALTER TABLE books ADD COLUMN voice_rule INTEGER NOT NULL DEFAULT 1')
  if (!has('roles', 'age')) db.exec("ALTER TABLE roles ADD COLUMN age TEXT NOT NULL DEFAULT ''")
  db.exec('PRAGMA user_version=11')
}
// v12: stored audio may be pcm, the original wav, or mp3. Old rows stay pcm and
// keep their bytes; frames and trim are filled only for rows written after this.
if (version < 12) {
  const names = db.prepare('PRAGMA table_info(audio)').all().map(column => column.name)
  if (!names.includes('codec')) db.exec("ALTER TABLE audio ADD COLUMN codec TEXT NOT NULL DEFAULT 'pcm'")
  if (!names.includes('frames')) db.exec('ALTER TABLE audio ADD COLUMN frames INTEGER')
  if (!names.includes('trim_start')) db.exec('ALTER TABLE audio ADD COLUMN trim_start INTEGER')
  if (!names.includes('write_id')) db.exec('ALTER TABLE audio ADD COLUMN write_id TEXT')
  db.exec('PRAGMA user_version=12')
}
// v13: listening notes & highlighted quotes, cascaded with books/chapters
// without pinning stale audio.
if (version < 13) {
  db.exec([
    `CREATE TABLE IF NOT EXISTS notes(
      id TEXT PRIMARY KEY,
      book TEXT NOT NULL REFERENCES books ON DELETE CASCADE,
      chapter TEXT NOT NULL REFERENCES chapters ON DELETE CASCADE,
      part_index INTEGER NOT NULL DEFAULT 0,
      char_offset INTEGER NOT NULL DEFAULT 0,
      quote TEXT NOT NULL,
      speaker TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      created INTEGER NOT NULL,
      updated INTEGER NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS notes_book ON notes(book, created DESC)',
    'CREATE INDEX IF NOT EXISTS notes_chapter ON notes(chapter, char_offset)',
    'PRAGMA user_version=13',
  ].join(';'))
}
if (version < 14) {
  db.exec([
    `CREATE TABLE IF NOT EXISTS audio_takes(
      id TEXT PRIMARY KEY,
      chapter TEXT NOT NULL REFERENCES chapters ON DELETE CASCADE,
      key TEXT NOT NULL,
      rate INTEGER NOT NULL,
      channels INTEGER NOT NULL,
      bytes INTEGER NOT NULL,
      pcm BLOB NOT NULL,
      codec TEXT NOT NULL DEFAULT 'pcm',
      frames INTEGER,
      trim_start INTEGER,
      write_id TEXT,
      marks TEXT,
      created INTEGER NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS audio_takes_lookup ON audio_takes(chapter, key, created DESC)',
    'CREATE TRIGGER IF NOT EXISTS audio_takes_insert AFTER INSERT ON audio_takes BEGIN UPDATE audio_usage SET used=used+new.bytes; END',
    'CREATE TRIGGER IF NOT EXISTS audio_takes_delete AFTER DELETE ON audio_takes BEGIN UPDATE audio_usage SET used=used-old.bytes; END',
    `CREATE TABLE IF NOT EXISTS quick_takes(
      id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      engine TEXT NOT NULL,
      voice_id TEXT NOT NULL,
      emotion TEXT NOT NULL DEFAULT 'neutral',
      intensity INTEGER NOT NULL DEFAULT 0,
      instruct TEXT NOT NULL DEFAULT '',
      rate INTEGER NOT NULL,
      channels INTEGER NOT NULL,
      bytes INTEGER NOT NULL,
      pcm BLOB NOT NULL,
      codec TEXT NOT NULL DEFAULT 'pcm',
      frames INTEGER,
      duration REAL NOT NULL DEFAULT 0,
      pinned INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS quick_takes_created ON quick_takes(created DESC)',
    'CREATE TRIGGER IF NOT EXISTS quick_takes_insert AFTER INSERT ON quick_takes BEGIN UPDATE audio_usage SET used=used+new.bytes; END',
    'CREATE TRIGGER IF NOT EXISTS quick_takes_delete AFTER DELETE ON quick_takes BEGIN UPDATE audio_usage SET used=used-old.bytes; END',
    `CREATE TABLE IF NOT EXISTS review_marks(
      chapter TEXT NOT NULL REFERENCES chapters ON DELETE CASCADE,
      line_id INTEGER NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created INTEGER NOT NULL,
      PRIMARY KEY(chapter, line_id)
    )`,
    'PRAGMA user_version=14',
  ].join(';'))
}
if (version < 15) {
  const has = (table, name) => db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === name)
  db.exec([
    `CREATE TABLE IF NOT EXISTS lexicon(
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      term TEXT NOT NULL,
      replacement TEXT NOT NULL,
      preceded_by TEXT NOT NULL DEFAULT '',
      followed_by TEXT NOT NULL DEFAULT '',
      case_sensitive INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      priority INTEGER NOT NULL DEFAULT 0,
      updated INTEGER NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS lexicon_scope ON lexicon(scope, enabled, priority DESC)',
  ].join(';'))
  if (!has('audio', 'engine')) db.exec('ALTER TABLE audio ADD COLUMN engine TEXT')
  if (!has('audio_takes', 'engine')) db.exec('ALTER TABLE audio_takes ADD COLUMN engine TEXT')
  db.exec('PRAGMA user_version=15')
}
if (version < 16) {
  db.exec([
    `CREATE TABLE IF NOT EXISTS presets(
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      default_engine TEXT NOT NULL,
      default_mode TEXT NOT NULL,
      voice_map_json TEXT NOT NULL,
      lexicon_ids_json TEXT NOT NULL,
      audio_dsp_json TEXT NOT NULL,
      is_default INTEGER NOT NULL DEFAULT 0,
      updated INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS batch_runs(
      id TEXT PRIMARY KEY,
      book TEXT NOT NULL REFERENCES books ON DELETE CASCADE,
      preset_id TEXT,
      job_ids_json TEXT NOT NULL,
      state TEXT NOT NULL,
      created INTEGER NOT NULL,
      updated INTEGER NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS batch_runs_book ON batch_runs(book, created DESC)',
    'PRAGMA user_version=16',
  ].join(';'))
}
if (version < 17) {
  const has = (table, name) => db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === name)
  if (!has('jobs', 'completed_at')) {
    db.exec('ALTER TABLE jobs ADD COLUMN completed_at INTEGER')
    db.exec("UPDATE jobs SET completed_at=created WHERE state='completed' AND completed_at IS NULL")
  }
  if (!has('batch_runs', 'failed_chapters')) {
    db.exec("ALTER TABLE batch_runs ADD COLUMN failed_chapters TEXT NOT NULL DEFAULT '[]'")
  }
  db.exec('PRAGMA user_version=17')
}
if (version < 18) {
  const has = (table, name) => db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === name)
  if (!has('books', 'default_engine')) db.exec('ALTER TABLE books ADD COLUMN default_engine TEXT')
  if (!has('books', 'editorial_provider')) db.exec('ALTER TABLE books ADD COLUMN editorial_provider TEXT')
  if (!has('roles', 'meta')) db.exec('ALTER TABLE roles ADD COLUMN meta TEXT')
  db.exec('PRAGMA user_version=18')
}
if (version < 19) {
  db.exec(`CREATE TABLE IF NOT EXISTS credential_slots(
    slot_id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    generation TEXT NOT NULL,
    origin TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    retry_at INTEGER NOT NULL,
    UNIQUE(profile_id, generation)
  )`)
  db.exec('CREATE INDEX IF NOT EXISTS credential_slots_state ON credential_slots(state, retry_at)')
  db.exec(`CREATE TABLE IF NOT EXISTS credential_leases(
    slot_id TEXT NOT NULL,
    owner_epoch TEXT NOT NULL,
    reader_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY(slot_id, owner_epoch, reader_id)
  )`)
  db.exec('CREATE INDEX IF NOT EXISTS credential_leases_expires ON credential_leases(expires_at)')
  db.exec('PRAGMA user_version=19')
}
if (version < 20) {
  db.exec(`CREATE TABLE IF NOT EXISTS audit_meta(
    name TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`)
  db.exec(`CREATE TABLE IF NOT EXISTS operation_grants(
    operation_id TEXT PRIMARY KEY REFERENCES operations(id),
    owner_id TEXT NOT NULL,
    scope_subject TEXT NOT NULL,
    purpose TEXT NOT NULL,
    plan_digest TEXT NOT NULL,
    scope_json TEXT NOT NULL,
    terms_version TEXT NOT NULL,
    consumed_at INTEGER NOT NULL
  )`)
  db.exec('CREATE INDEX IF NOT EXISTS operation_grants_owner ON operation_grants(owner_id, purpose, plan_digest)')
  db.exec(`CREATE TABLE IF NOT EXISTS operation_state(
    operation_id TEXT PRIMARY KEY REFERENCES operations(id),
    state TEXT NOT NULL,
    revision INTEGER NOT NULL,
    progress_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`)
  db.exec('CREATE INDEX IF NOT EXISTS operation_state_updated ON operation_state(state, updated_at)')
  db.exec(`CREATE TABLE IF NOT EXISTS job_grants(
    job_id TEXT NOT NULL,
    scope_rev INTEGER NOT NULL,
    operation_id TEXT NOT NULL REFERENCES operation_grants(operation_id),
    range_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(job_id, scope_rev)
  )`)
  db.exec('CREATE INDEX IF NOT EXISTS job_grants_operation ON job_grants(operation_id, job_id)')
  db.exec('PRAGMA user_version=20')
}
if (version < 21) {
  const has = (table, name) => db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === name)
  if (!has('batch_runs', 'snapshot_json')) db.exec("ALTER TABLE batch_runs ADD COLUMN snapshot_json TEXT NOT NULL DEFAULT '{}'")
  db.exec('PRAGMA user_version=21')
}
if (version < 22) {
  const has = (table, name) => db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === name)
  if (!has('review_marks', 'span_start')) db.exec('ALTER TABLE review_marks ADD COLUMN span_start INTEGER')
  if (!has('review_marks', 'span_end')) db.exec('ALTER TABLE review_marks ADD COLUMN span_end INTEGER')
  if (!has('review_marks', 'fingerprint')) db.exec("ALTER TABLE review_marks ADD COLUMN fingerprint TEXT NOT NULL DEFAULT ''")
  if (!has('review_marks', 'stale')) db.exec('ALTER TABLE review_marks ADD COLUMN stale INTEGER NOT NULL DEFAULT 0')
  db.exec('PRAGMA user_version=22')
}
// v23: accepted old audio signatures/job pointer, zero-drift voice_dirty flag,
// and zero-copy cross-voice part history index cleaned up with `audio`.
if (version < 23) {
  const has = (table, name) => db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === name)
  if (!has('chapters', 'accepted_plan_sig')) db.exec('ALTER TABLE chapters ADD COLUMN accepted_plan_sig TEXT')
  if (!has('chapters', 'accepted_job_id')) db.exec('ALTER TABLE chapters ADD COLUMN accepted_job_id TEXT')
  if (!has('chapters', 'voice_dirty')) db.exec('ALTER TABLE chapters ADD COLUMN voice_dirty INTEGER NOT NULL DEFAULT 0')
  db.exec([
    `CREATE TABLE IF NOT EXISTS part_audio_index(
      chapter TEXT NOT NULL REFERENCES chapters ON DELETE CASCADE,
      part_id INTEGER NOT NULL,
      key TEXT NOT NULL,
      engine TEXT,
      voice_id TEXT,
      voice_name TEXT,
      role_id TEXT,
      created INTEGER NOT NULL,
      PRIMARY KEY(chapter, part_id, key)
    )`,
    'CREATE INDEX IF NOT EXISTS part_audio_index_lookup ON part_audio_index(chapter, part_id, created DESC)',
    'CREATE TRIGGER IF NOT EXISTS part_audio_index_cleanup AFTER DELETE ON audio BEGIN DELETE FROM part_audio_index WHERE chapter=old.chapter AND key=old.key; END',
    'PRAGMA user_version=23',
  ].join(';'))
}
if (version < 24) {
  db.exec([
    `CREATE TABLE IF NOT EXISTS chapter_script_versions(
      chapter TEXT NOT NULL REFERENCES chapters ON DELETE CASCADE,
      slot TEXT NOT NULL CHECK(slot IN ('candidate', 'previous')),
      version_id TEXT NOT NULL,
      job_id TEXT,
      base_rev INTEGER NOT NULL,
      base_roles_rev INTEGER NOT NULL,
      base_editorial_sig TEXT,
      text_sha256 TEXT NOT NULL,
      provider TEXT NOT NULL,
      editorial_json TEXT NOT NULL,
      role_ops_json TEXT NOT NULL DEFAULT '[]',
      stats_json TEXT NOT NULL DEFAULT '{}',
      audio_job_id TEXT,
      created INTEGER NOT NULL,
      PRIMARY KEY(chapter, slot)
    )`,
    'PRAGMA user_version=24',
  ].join(';'))
}
// v25: book-level single-reader voices, mode-scoped freshness tracking,
// offline historical candidate aggregation (never marked confirmed), and
// default_engine backfill when unambiguous. Zero network, audio bytes intact.
if (version < 25) {
  const has = (table, name) => db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === name)
  if (!has('books', 'reading_voices')) db.exec('ALTER TABLE books ADD COLUMN reading_voices TEXT')
  db.exec(`CREATE TABLE IF NOT EXISTS chapter_mode_freshness(
    chapter TEXT NOT NULL REFERENCES chapters ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK(mode IN ('reading', 'multi')),
    target_engine TEXT,
    desired_plan_sig TEXT,
    completed_plan_sig TEXT,
    completed_job_id TEXT,
    dirty INTEGER NOT NULL DEFAULT 0,
    dirty_rev INTEGER NOT NULL DEFAULT 0,
    accepted_plan_sig TEXT,
    accepted_job_id TEXT,
    PRIMARY KEY(chapter, mode)
  )`)
  const safeParse = raw => {
    if (!raw) return null
    try { return JSON.parse(raw) } catch { return null }
  }
  const booksList = db.prepare('SELECT id, default_engine, EXISTS(SELECT 1 FROM chat_readings WHERE book=books.id) AS isSnippet FROM books').all()
  const upsertReadingVoices = db.prepare('UPDATE books SET reading_voices=? WHERE id=?')
  const setBookEngine = db.prepare('UPDATE books SET default_engine=? WHERE id=? AND default_engine IS NULL')
  const readNarratorVoices = db.prepare("SELECT voices FROM roles WHERE book=? AND id='narrator'")
  const bookCompletedJobs = db.prepare(`
    SELECT j.spec, j.progress FROM jobs j JOIN chapters c ON c.id=j.chapter
    WHERE c.book=? AND j.state='completed'
      AND json_extract(j.spec,'$.purpose')='generate'
      AND json_extract(j.spec,'$.only') IS NULL
      AND coalesce(json_array_length(j.spec,'$.ranges'), 0) = 0
      AND coalesce(json_array_length(j.spec,'$.partIds'), 0) = 0
      AND coalesce(json_extract(j.spec,'$.retake'), 0) = 0
      AND coalesce(json_array_length(j.progress,'$.ranges'), 0) = 0
      AND coalesce(json_array_length(j.progress,'$.partIds'), 0) = 0
  `)
  const readBookRoles = db.prepare('SELECT id, voices FROM roles WHERE book=?')
  const updateRoleVoices = db.prepare('UPDATE roles SET voices=? WHERE book=? AND id=?')

  for (const bk of booksList) {
    // 1. 克隆旧 narrator 音色槽至 books.reading_voices（仅保留合法音色槽，不含 meta）
    const curBook = db.prepare('SELECT reading_voices FROM books WHERE id=?').get(bk.id)
    if (!curBook?.reading_voices) {
      const narRow = readNarratorVoices.get(bk.id)
      const cleaned = sanitizeReadingVoices(safeParse(narRow?.voices))
      if (Object.keys(cleaned).length) upsertReadingVoices.run(JSON.stringify(cleaned), bk.id)
    }

    const completed = bookCompletedJobs.all(bk.id)
    // 2. 老书 default_engine IS NULL 且非对话片段：全部完整生成任务引擎唯一一致才回填
    if (!bk.default_engine && !bk.isSnippet && completed.length) {
      const engines = new Set()
      for (const row of completed) {
        const sp = safeParse(row.spec)
        if (typeof sp?.engine === 'string' && sp.engine.trim()) engines.add(sp.engine.trim())
      }
      if (engines.size === 1) setBookEngine.run([...engines][0], bk.id)
    }

    // 3. 离线从完整历史多角色 job.progress.parts 聚合唯一历史候选（不宣称已确认）
    const seen = new Map() // roleId -> Map(contextEngine -> Set(voiceKey))
    for (const row of completed) {
      const sp = safeParse(row.spec)
      if (sp?.mode !== 'multi' || !sp?.engine) continue
      const ctxEngine = String(sp.engine).trim()
      const parts = safeParse(row.progress)?.parts
      if (!Array.isArray(parts)) continue
      for (const part of parts) {
        if (!part || typeof part.roleId !== 'string' || !part.roleId || part.roleId === 'narrator') continue
        const pVoice = typeof part.voiceId === 'string' ? part.voiceId.trim() : ''
        const pEngine = typeof part.engine === 'string' && part.engine.trim() ? part.engine.trim() : ctxEngine
        if (!pVoice) continue
        if (!seen.has(part.roleId)) seen.set(part.roleId, new Map())
        const byCtx = seen.get(part.roleId)
        if (!byCtx.has(ctxEngine)) byCtx.set(ctxEngine, new Set())
        byCtx.get(ctxEngine).add(`${pEngine}\0${pVoice}`)
      }
    }
    if (seen.size) {
      for (const role of readBookRoles.all(bk.id)) {
        const byCtx = seen.get(role.id)
        if (!byCtx) continue
        const voices = safeParse(role.voices) ?? {}
        if (voices.override?.engine && voices.override?.voiceId) continue
        let dirty = false
        const candidates = { ...(sanitizeHistoryCandidates(voices.historyCandidates) ?? {}) }
        for (const [ctxEngine, comboSet] of byCtx.entries()) {
          if (comboSet.size !== 1) continue
          if (typeof voices[ctxEngine] === 'string' && voices[ctxEngine].trim()) continue
          if (readAutoBinding(voices, ctxEngine)) continue
          const [eng, vid] = [...comboSet][0].split('\0')
          if (!candidates[ctxEngine]) {
            candidates[ctxEngine] = { engine: eng, voiceId: vid, confirmed: false, source: 'history' }
            dirty = true
          }
        }
        if (dirty) {
          voices.historyCandidates = candidates
          updateRoleVoices.run(JSON.stringify(voices), bk.id, role.id)
        }
      }
    }
  }

  // 4. 迁移 chapter_mode_freshness（仅涉及有音频、标脏或有接受态的章节）
  const candChapters = db.prepare(`
    SELECT c.id, c.rev, c.voice_dirty AS voiceDirty, c.accepted_plan_sig AS acceptedPlanSig, c.accepted_job_id AS acceptedJobId,
      EXISTS(SELECT 1 FROM audio WHERE chapter=c.id) AS hasAudio
    FROM chapters c
    WHERE EXISTS(SELECT 1 FROM audio WHERE chapter=c.id) OR c.voice_dirty=1 OR c.accepted_plan_sig IS NOT NULL
  `).all()
  const latestModeJob = db.prepare(`
    SELECT j.id, j.rev, j.spec, j.progress FROM jobs j
    WHERE j.chapter=? AND j.state='completed'
      AND json_extract(j.spec,'$.purpose')='generate'
      AND json_extract(j.spec,'$.mode')=?
      AND json_extract(j.spec,'$.only') IS NULL
      AND coalesce(json_array_length(j.spec,'$.ranges'), 0) = 0
      AND coalesce(json_array_length(j.spec,'$.partIds'), 0) = 0
      AND coalesce(json_extract(j.spec,'$.retake'), 0) = 0
      AND coalesce(json_array_length(j.progress,'$.ranges'), 0) = 0
      AND coalesce(json_array_length(j.progress,'$.partIds'), 0) = 0
    ORDER BY coalesce(j.completed_at, j.created) DESC, j.rowid DESC LIMIT 1
  `)
  const acceptedJobLookup = db.prepare("SELECT json_extract(spec,'$.mode') AS mode FROM jobs WHERE id=?")
  const insertFreshness = db.prepare(`
    INSERT OR IGNORE INTO chapter_mode_freshness(
      chapter, mode, target_engine, desired_plan_sig, completed_plan_sig, completed_job_id,
      dirty, dirty_rev, accepted_plan_sig, accepted_job_id
    ) VALUES(?,?,?,?,?,?,?,0,?,?)
  `)
  for (const ch of candChapters) {
    const accMode = ch.acceptedJobId ? acceptedJobLookup.get(ch.acceptedJobId)?.mode : null
    let wroteAny = false
    for (const mode of ['reading', 'multi']) {
      const job = latestModeJob.get(ch.id, mode)
      if (!job && accMode !== mode) continue
      const sp = job ? safeParse(job.spec) : null
      const prog = job ? safeParse(job.progress) : null
      const sig = job && Array.isArray(prog?.parts) && prog.parts.length
        ? computePlanSignature({ playableJobId: job.id, plannedParts: prog.parts })
        : null
      const isAcc = accMode === mode && Boolean(ch.acceptedPlanSig)
      const isDirty = ch.voiceDirty ? 1 : (job && job.rev !== ch.rev ? 1 : 0)
      insertFreshness.run(
        ch.id, mode, sp?.engine ?? null, null, sig, job?.id ?? null,
        isDirty, isAcc ? ch.acceptedPlanSig : null, isAcc ? ch.acceptedJobId : null,
      )
      wroteAny = true
    }
    if (!wroteAny && (ch.voiceDirty || ch.acceptedPlanSig)) {
      insertFreshness.run(ch.id, 'multi', null, null, null, null, 1, null, null)
    }
  }

  db.exec('PRAGMA user_version=25')
}
// One-time idempotent migration without bumping user_version: enable default
// loudness normalization for untouched legacy settings while preserving any
// explicit user customization or later opt-out.
if (!db.prepare("SELECT 1 hit FROM migrations WHERE id='loudness-default-v1' LIMIT 1").get()) {
  const row = db.prepare('SELECT revision,value FROM settings WHERE id=1').get()
  if (row?.value) {
    try {
      const parsed = JSON.parse(row.value)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const dsp = parsed.audioDsp
        const isUntouchedLegacy = !dsp
          || (typeof dsp === 'object'
            && !Array.isArray(dsp)
            && Boolean(dsp.trimSilence) === false
            && (dsp.lineGapMs ?? 0) === 0
            && (dsp.speakerGapMs ?? 0) === 0
            && (dsp.paragraphGapMs ?? 0) === 0
            && (dsp.loudnessTarget ?? 'off') === 'off')
        if (isUntouchedLegacy) {
          parsed.audioDsp = {
            ...defaultSettings.audioDsp,
            ...(dsp && typeof dsp === 'object' && !Array.isArray(dsp) ? dsp : {}),
            loudnessTarget: DEFAULT_LOUDNESS_TARGET,
          }
          db.prepare('UPDATE settings SET revision=revision+1,value=? WHERE id=1').run(JSON.stringify(parsed))
        }
      }
    } catch { /* Leave unreadable settings untouched */ }
  }
  db.prepare("INSERT OR IGNORE INTO migrations(id) VALUES('loudness-default-v1')").run()
}
db.exec('COMMIT')

let audioLimit = 2 * 1024 ** 3
// false restores the old rule: any role change bumps every chapter. Default is the
// scoped rule (a rename bumps nothing; a voice change bumps only chapters that
// quote that role). Rollback by setting this to false.
const SCOPED_ROLE_REV = true

const get = (query, ...args) => db.prepare(query).get(...args)
const all = (query, ...args) => db.prepare(query).all(...args)
const run = (query, ...args) => db.prepare(query).run(...args)
const json = JSON.stringify
const parse = value => value == null ? null : JSON.parse(value)
const unpack = row => row && ({ ...row, spec: parse(row.spec), progress: parse(row.progress) })
const fault = (message, details) => Object.assign(new Error(message), { details })

function operation({ id, kind, digest }) {
  const row = get('SELECT kind,digest,result FROM operations WHERE id=?', id)
  if (!row) return null
  if (kind && (row.kind !== kind || row.digest !== digest)) throw fault('OPERATION_ID_REUSED')
  return parse(row.result)
}

function record(receipt, result) {
  if (receipt) run('INSERT INTO operations VALUES(?,?,?,?,?)', receipt.id, receipt.kind, receipt.digest, json(result), Date.now())
}

function writeOperationGrant(grant, jobIds = []) {
  if (!grant?.operationId) return
  const now = Date.now()
  run(`INSERT INTO operation_grants(operation_id,owner_id,scope_subject,purpose,plan_digest,scope_json,terms_version,consumed_at)
    VALUES(?,?,?,?,?,?,?,?)`,
    grant.operationId, grant.ownerId, grant.scopeSubject, grant.purpose, grant.planDigest, json(grant.scope ?? {}), grant.termsVersion, now)
  run(`INSERT INTO operation_state(operation_id,state,revision,progress_json,updated_at) VALUES(?,?,?,?,?)`,
    grant.operationId, grant.state ?? 'accepted', 1, json(grant.progress ?? {}), now)
  const jobs = Array.isArray(jobIds) ? jobIds : []
  for (const jobId of jobs) {
    if (typeof jobId !== 'string' || !jobId) continue
    const nextRev = (get('SELECT max(scope_rev) AS maxRev FROM job_grants WHERE job_id=?', jobId)?.maxRev ?? 0) + 1
    run(`INSERT INTO job_grants(job_id,scope_rev,operation_id,range_json,created_at) VALUES(?,?,?,?,?)`,
      jobId, nextRev, grant.operationId, json(grant.range ?? grant.scope ?? {}), now)
  }
}

function operationGrant({ id } = {}) {
  if (typeof id !== 'string' || !id) return null
  const grant = get('SELECT * FROM operation_grants WHERE operation_id=?', id)
  if (!grant) return null
  const state = get('SELECT state,revision,progress_json,updated_at FROM operation_state WHERE operation_id=?', id)
  return {
    operationId: grant.operation_id,
    ownerId: grant.owner_id,
    scopeSubject: grant.scope_subject,
    purpose: grant.purpose,
    planDigest: grant.plan_digest,
    scope: parse(grant.scope_json),
    termsVersion: grant.terms_version,
    consumedAt: grant.consumed_at,
    state: state?.state ?? 'accepted',
    revision: state?.revision ?? 1,
    progress: parse(state?.progress_json) ?? {},
  }
}

function jobGrants({ jobId } = {}) {
  if (typeof jobId !== 'string' || !jobId) return []
  return all('SELECT job_id,scope_rev,operation_id,range_json,created_at FROM job_grants WHERE job_id=? ORDER BY scope_rev,created_at', jobId)
    .map(row => ({ jobId: row.job_id, scopeRev: row.scope_rev, operationId: row.operation_id, range: parse(row.range_json), createdAt: row.created_at }))
}

function updateOperationState({ operationId, state, progress, expectedRevision } = {}) {
  if (typeof operationId !== 'string' || !operationId) throw fault('INVALID_INPUT')
  const current = get('SELECT state,revision,progress_json FROM operation_state WHERE operation_id=?', operationId)
  if (!current) throw fault('OPERATION_NOT_FOUND')
  if (Number.isSafeInteger(expectedRevision) && current.revision !== expectedRevision) throw fault('VERSION_CONFLICT')
  const nextProgress = progress && typeof progress === 'object' ? progress : parse(current.progress_json) ?? {}
  const nextState = typeof state === 'string' && state ? state : current.state
  run('UPDATE operation_state SET state=?, revision=revision+1, progress_json=?, updated_at=? WHERE operation_id=?',
    nextState, json(nextProgress), Date.now(), operationId)
  return operationGrant({ id: operationId })
}

function listPendingOperations({ purpose = null } = {}) {
  const rows = purpose
    ? all("SELECT g.operation_id FROM operation_grants g JOIN operation_state s ON s.operation_id=g.operation_id WHERE g.purpose=? AND s.state IN ('pending','running','uncertain') ORDER BY s.updated_at DESC LIMIT 20", purpose)
    : all("SELECT operation_id FROM operation_state WHERE state IN ('pending','running','uncertain') ORDER BY updated_at DESC LIMIT 20")
  return rows.map(row => operationGrant({ id: row.operation_id }))
}

function recordGrant(grant) {
  const previous = get('SELECT operation_id FROM operation_grants WHERE operation_id=?', grant?.operationId)
  if (previous) {
    const existing = operationGrant({ id: grant.operationId })
    if (grant.claimOnly || ['ownerId', 'scopeSubject', 'purpose', 'planDigest'].some(key => existing[key] !== grant[key])) {
      throw fault('OPERATION_ID_REUSED')
    }
    return existing
  }
  if (get('SELECT id FROM operations WHERE id=?', grant?.operationId)) throw fault('OPERATION_ID_REUSED')
  run('INSERT INTO operations VALUES(?,?,?,?,?)', grant.operationId, grant.kind ?? 'grant', grant.planDigest ?? grant.operationId, json(grant.receipt ?? { granted: true }), Date.now())
  writeOperationGrant(grant, grant.jobIds ?? [])
  return operationGrant({ id: grant.operationId })
}

function summarizeLedger(ledger) {
  const caps = ledger?.budgetByEngine && typeof ledger.budgetByEngine === 'object' ? ledger.budgetByEngine : {}
  const settled = {}
  const reserved = {}
  const uncertain = {}
  const remaining = {}
  for (const entry of Object.values(ledger?.entries ?? {})) {
    if (!entry || entry.state === 'released') continue
    const target = entry.state === 'settled' ? settled : entry.state === 'uncertain' ? uncertain : reserved
    const usage = entry.actualUsage ?? entry.engineUsage ?? {}
    for (const [eng, raw] of Object.entries(usage)) {
      const amount = Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0
      if (!amount) continue
      target[eng] = (target[eng] ?? 0) + amount
    }
  }
  for (const [eng, rawCap] of Object.entries(caps)) {
    const cap = Number.isFinite(rawCap) && rawCap >= 0 ? Math.trunc(rawCap) : 0
    remaining[eng] = Math.max(0, cap - (settled[eng] ?? 0) - (reserved[eng] ?? 0) - (uncertain[eng] ?? 0))
  }
  return { settled, reserved, uncertain, remaining }
}

function readLedgerState(parentOperationId) {
  const row = get('SELECT state,revision,progress_json FROM operation_state WHERE operation_id=?', parentOperationId)
  if (!row) throw fault('OPERATION_NOT_FOUND')
  const progress = parse(row.progress_json) ?? {}
  const ledger = progress.budgetLedger && typeof progress.budgetLedger === 'object'
    ? progress.budgetLedger
    : { budgetByEngine: {}, approvedEngines: [], entries: {} }
  ledger.entries ??= {}
  ledger.approvedEngines ??= []
  ledger.budgetByEngine ??= {}
  return { row, progress, ledger }
}

function initBatchBudget({ operationId, budgetByEngine = {}, approvedEngines = [] } = {}) {
  if (typeof operationId !== 'string' || !operationId) throw fault('INVALID_INPUT')
  const { row, progress } = readLedgerState(operationId)
  const cleanCaps = {}
  for (const [eng, cap] of Object.entries(budgetByEngine ?? {})) {
    if (typeof eng === 'string' && eng && Number.isFinite(cap) && cap >= 0) cleanCaps[eng] = Math.trunc(cap)
  }
  const cleanEngines = [...new Set((Array.isArray(approvedEngines) ? approvedEngines : []).filter(e => typeof e === 'string' && e))]
  const nextLedger = {
    budgetByEngine: cleanCaps,
    approvedEngines: cleanEngines,
    entries: progress.budgetLedger?.entries ?? {},
  }
  progress.budgetLedger = nextLedger
  run('UPDATE operation_state SET progress_json=?, revision=revision+1, updated_at=? WHERE operation_id=?',
    json(progress), Date.now(), operationId)
  return { ok: true, revision: row.revision + 1, ...summarizeLedger(nextLedger) }
}

function reserveBatchBudget({ parentOperationId, jobId, scopeRev = 1, engineUsage = {} } = {}) {
  if (typeof parentOperationId !== 'string' || !parentOperationId || typeof jobId !== 'string' || !jobId || !Number.isSafeInteger(scopeRev) || scopeRev < 1) {
    throw fault('INVALID_INPUT')
  }
  const { row, progress, ledger } = readLedgerState(parentOperationId)
  const key = `${jobId}:${scopeRev}`
  const existingGrant = get('SELECT range_json FROM job_grants WHERE job_id=? AND scope_rev=? AND operation_id=?', jobId, scopeRev, parentOperationId)
  if (ledger.entries[key] || existingGrant) {
    const entry = ledger.entries[key] ?? parse(existingGrant?.range_json)
    return { ok: true, idempotent: true, state: entry?.state ?? 'reserved', ...summarizeLedger(ledger) }
  }
  const cleanUsage = {}
  for (const [eng, raw] of Object.entries(engineUsage ?? {})) {
    if (typeof eng !== 'string' || !eng || eng === 'edge') continue
    const amount = Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0
    if (amount > 0) cleanUsage[eng] = amount
  }
  const approvedSet = new Set(ledger.approvedEngines)
  const totals = summarizeLedger(ledger)
  for (const [eng, delta] of Object.entries(cleanUsage)) {
    if (approvedSet.size > 0 && !approvedSet.has(eng)) {
      return { ok: false, reason: 'ENGINE_NOT_AUTHORIZED', engine: eng, remaining: totals.remaining }
    }
    if (Object.hasOwn(ledger.budgetByEngine, eng)) {
      const cap = ledger.budgetByEngine[eng]
      const used = (totals.settled[eng] ?? 0) + (totals.reserved[eng] ?? 0) + (totals.uncertain[eng] ?? 0)
      if (used + delta > cap) {
        return { ok: false, reason: 'BUDGET_EXCEEDED', engine: eng, needed: delta, remaining: totals.remaining }
      }
    }
  }
  const now = Date.now()
  const entry = { jobId, scopeRev, state: 'reserved', engineUsage: cleanUsage, updatedAt: now }
  ledger.entries[key] = entry
  progress.budgetLedger = ledger
  run(
    `INSERT INTO job_grants(job_id,scope_rev,operation_id,range_json,created_at) VALUES(?,?,?,?,?)
     ON CONFLICT(job_id,scope_rev) DO UPDATE SET range_json=excluded.range_json`,
    jobId, scopeRev, parentOperationId, json(entry), now,
  )
  run('UPDATE operation_state SET progress_json=?, revision=revision+1, updated_at=? WHERE operation_id=?',
    json(progress), now, parentOperationId)
  return { ok: true, idempotent: false, state: 'reserved', revision: row.revision + 1, ...summarizeLedger(ledger) }
}

function transitionBatchBudgetEntry(parentOperationId, jobId, scopeRev, nextState, actualUsage = null) {
  if (typeof parentOperationId !== 'string' || !parentOperationId || typeof jobId !== 'string' || !jobId || !Number.isSafeInteger(scopeRev) || scopeRev < 1) {
    throw fault('INVALID_INPUT')
  }
  const { row, progress, ledger } = readLedgerState(parentOperationId)
  const key = `${jobId}:${scopeRev}`
  const entry = ledger.entries[key]
  if (!entry) return { ok: false, reason: 'ENTRY_NOT_FOUND', ...summarizeLedger(ledger) }
  if (nextState === 'released' && entry.state !== 'reserved') {
    return { ok: false, reason: 'CANNOT_RELEASE_STATE', state: entry.state, ...summarizeLedger(ledger) }
  }
  if (nextState === 'uncertain' && entry.state === 'settled') {
    return { ok: true, state: 'settled', ...summarizeLedger(ledger) }
  }
  if (nextState === 'settled' && entry.state === 'released') {
    return { ok: false, reason: 'ALREADY_RELEASED', state: entry.state, ...summarizeLedger(ledger) }
  }
  const now = Date.now()
  entry.state = nextState
  entry.updatedAt = now
  if (actualUsage && typeof actualUsage === 'object') entry.actualUsage = actualUsage
  ledger.entries[key] = entry
  progress.budgetLedger = ledger
  run('UPDATE job_grants SET range_json=? WHERE job_id=? AND scope_rev=?', json(entry), jobId, scopeRev)
  run('UPDATE operation_state SET progress_json=?, revision=revision+1, updated_at=? WHERE operation_id=?',
    json(progress), now, parentOperationId)
  return { ok: true, state: nextState, revision: row.revision + 1, ...summarizeLedger(ledger) }
}

function recoverBatchBudgetLedger({ parentOperationId } = {}) {
  if (typeof parentOperationId !== 'string' || !parentOperationId) throw fault('INVALID_INPUT')
  const { progress, ledger } = readLedgerState(parentOperationId)
  const rows = all('SELECT job_id, scope_rev, range_json FROM job_grants WHERE operation_id=? ORDER BY created_at, scope_rev', parentOperationId)
  let changed = false
  for (const r of rows) {
    const key = `${r.job_id}:${r.scope_rev}`
    const parsed = parse(r.range_json)
    if (parsed && typeof parsed === 'object' && parsed.state && !ledger.entries[key]) {
      ledger.entries[key] = parsed
      changed = true
    }
  }
  if (changed) {
    progress.budgetLedger = ledger
    run('UPDATE operation_state SET progress_json=?, revision=revision+1, updated_at=? WHERE operation_id=?',
      json(progress), Date.now(), parentOperationId)
  }
  return { ok: true, entries: ledger.entries, budgetByEngine: ledger.budgetByEngine, approvedEngines: ledger.approvedEngines, ...summarizeLedger(ledger) }
}

function parseAllowCancelPausedPolicy(value) {
  if (value === undefined || value === null || value === false) return false
  if (value === true || value === 'clean' || value === 'safe-synth') return value
  throw fault('INVALID_INPUT')
}

function hasRowUncertain(row) {
  if (!row) return false
  if (row.uncertain || row.partUncertain || row.error === 'UNCERTAIN_RESULT') return true
  if (row.progress) {
    const p = typeof row.progress === 'string' ? parse(row.progress) : row.progress
    if (p?.error === 'UNCERTAIN_RESULT' || p?.uncertain || p?.parts?.some?.(part => part?.uncertain)) return true
  }
  return false
}

function blockingJobSnapshot(row) {
  return { ...snapshotPausedJobRow(row), chapter: row.chapter, rev: row.rev, purpose: row.purpose ?? 'generate' }
}

function snapshotPausedJobRow(row) {
  const uncertain = hasRowUncertain(row)
  const aiDispatch = row.aiDispatch != null && row.aiDispatch !== 0 && row.aiDispatch !== false && row.aiDispatch !== ''
  const partsOpen = Boolean(row.partsOpen)
  return {
    id: row.id,
    chapter: row.chapter ?? null,
    rev: Number.isSafeInteger(row.rev) ? row.rev : null,
    state: row.state ?? null,
    purpose: typeof row.purpose === 'string' && row.purpose ? row.purpose : null,
    mode: typeof row.mode === 'string' && row.mode ? row.mode : null,
    engine: typeof row.engine === 'string' && row.engine ? row.engine : null,
    stage: typeof row.stage === 'string' && row.stage ? row.stage : null,
    partsOpen,
    aiDispatch,
    scope: row.scope === 'scoped' ? 'scoped' : 'chapter',
    error: typeof row.error === 'string' && row.error ? row.error : null,
    laivoxPause: Boolean(row.laivoxPause),
    uncertain,
  }
}

const GUARD_JOB_COLS = `SELECT j.id,j.chapter,j.rev,j.state,j.created,j.rowid AS _rowid,c.title,j.progress,
  json_extract(j.spec,'$.engine') engine,
  json_extract(j.spec,'$.mode') mode,
  json_extract(j.spec,'$.purpose') purpose,
  json_extract(j.progress,'$.stage') stage,
  json_extract(j.progress,'$.partsOpen') partsOpen,
  json_extract(j.progress,'$.aiDispatch') aiDispatch,
  json_extract(j.progress,'$.error') error,
  json_extract(j.progress,'$.laivoxPause') laivoxPause,
  json_extract(j.progress,'$.uncertain') uncertain,
  CASE WHEN json_extract(j.spec,'$.only') IS NOT NULL
    OR (json_type(j.spec,'$.ranges')='array' AND json_array_length(j.spec,'$.ranges')>0)
    OR (json_type(j.spec,'$.partIds')='array' AND json_array_length(j.spec,'$.partIds')>0)
    OR (json_type(j.progress,'$.ranges')='array' AND json_array_length(j.progress,'$.ranges')>0)
    OR (json_type(j.progress,'$.partIds')='array' AND json_array_length(j.progress,'$.partIds')>0)
    THEN 'scoped' ELSE 'chapter' END scope`

const AI_GUARD_STAGES = new Set(['cleaning', 'metadata', 'scripting'])

function isSnapshotSafeSynthPaused(snap) {
  if (!snap) return false
  if (snap.state !== 'paused' && snap.state !== 'partial') return false
  if (snap.purpose !== 'generate') return false
  if (snap.mode !== 'reading' && snap.mode !== 'multi') return false
  if (snap.stage !== 'synthesizing') return false
  if (snap.partsOpen || snap.aiDispatch || snap.uncertain) return false
  if (snap.error === 'UNCERTAIN_RESULT') return false
  return true
}

function isSnapshotExplicitDanger(snap) {
  if (!snap) return true
  if (snap.uncertain || snap.error === 'UNCERTAIN_RESULT') return true
  if (snap.aiDispatch || snap.partsOpen) return true
  if (snap.stage && AI_GUARD_STAGES.has(snap.stage)) return true
  if (snap.purpose && snap.purpose !== 'generate') return true
  return false
}

function isSnapshotDangerousBlocking(snap) {
  if (!snap) return true
  if (isSnapshotExplicitDanger(snap)) return true
  if (!snap.purpose || snap.purpose !== 'generate') return true
  if (snap.mode !== 'reading' && snap.mode !== 'multi') return true
  if (snap.state === 'paused' || snap.state === 'partial') {
    return snap.stage !== 'synthesizing'
  }
  return false
}

function isRowFault(row) {
  return Boolean(
    row.state === 'partial'
    || (typeof row.error === 'string' && row.error !== '')
    || row.laivoxPause
    || hasRowUncertain(row),
  )
}

function jobMatchesChangedScope(row, { mode = null, changedRoles = null, preservedEnginesByRole = null, changedReadingEngines = null } = {}) {
  if ((mode === 'reading' || mode === 'multi') && !row.mode) {
    return { affected: true, unknownMode: true }
  }
  if (mode === 'reading' && changedReadingEngines instanceof Set && changedReadingEngines.size > 0) {
    if (typeof row.engine === 'string' && row.engine && !changedReadingEngines.has(row.engine)) {
      return { affected: false, unknownMode: false }
    }
  }
  if (mode === 'multi' && changedRoles instanceof Set && changedRoles.size > 0) {
    const progress = parse(row.progress)
    const parts = Array.isArray(progress?.parts) ? progress.parts : null
    let relevantRoles = changedRoles
    if (parts && parts.length > 0 && parts.every(p => typeof p?.roleId === 'string' && p.roleId)) {
      const hit = new Set()
      for (const p of parts) {
        if (changedRoles.has(p.roleId)) hit.add(p.roleId)
      }
      if (hit.size === 0) return { affected: false, unknownMode: false }
      relevantRoles = hit
    }
    if (preservedEnginesByRole instanceof Map && typeof row.engine === 'string' && row.engine) {
      let allPreserved = true
      for (const rId of relevantRoles) {
        if (!preservedEnginesByRole.get(rId)?.has(row.engine)) {
          allPreserved = false
          break
        }
      }
      if (allPreserved) return { affected: false, unknownMode: false }
    }
  }
  return { affected: true, unknownMode: false }
}

function hasPausedSnapshotChanged(liveSnapshots, confirmedPausedJobIds, confirmedPausedJobs) {
  if (Array.isArray(confirmedPausedJobs) && confirmedPausedJobs.length > 0) {
    const byId = new Map()
    for (const item of confirmedPausedJobs) {
      if (item && typeof item.id === 'string' && item.id) byId.set(item.id, item)
    }
    if (byId.size !== liveSnapshots.length) return true
    for (const live of liveSnapshots) {
      const prev = byId.get(live.id)
      if (!prev) return true
      if ((prev.state ?? null) !== (live.state ?? null)) return true
      if ((prev.mode ?? null) !== (live.mode ?? null)) return true
      if ((prev.engine ?? null) !== (live.engine ?? null)) return true
      if ((prev.error || null) !== (live.error || null)) return true
      if (Boolean(prev.laivoxPause) !== Boolean(live.laivoxPause)) return true
      if (Boolean(prev.uncertain) !== Boolean(live.uncertain)) return true
      if (Object.hasOwn(prev, 'purpose') && (prev.purpose ?? null) !== (live.purpose ?? null)) return true
      if (Object.hasOwn(prev, 'stage') && (prev.stage ?? null) !== (live.stage ?? null)) return true
      if (Object.hasOwn(prev, 'partsOpen') && Boolean(prev.partsOpen) !== Boolean(live.partsOpen)) return true
      if (Object.hasOwn(prev, 'aiDispatch') && Boolean(prev.aiDispatch) !== Boolean(live.aiDispatch)) return true
      if (Object.hasOwn(prev, 'rev') && (prev.rev ?? null) !== (live.rev ?? null)) return true
      if (Object.hasOwn(prev, 'chapter') && (prev.chapter ?? null) !== (live.chapter ?? null)) return true
      if (Object.hasOwn(prev, 'scope') && (prev.scope ?? 'chapter') !== (live.scope ?? 'chapter')) return true
    }
    return false
  }
  if (Array.isArray(confirmedPausedJobIds) && confirmedPausedJobIds.length > 0) {
    const confirmedSet = new Set(confirmedPausedJobIds.filter(id => typeof id === 'string' && id))
    if (confirmedSet.size !== liveSnapshots.length) return true
    if (liveSnapshots.some(item => !confirmedSet.has(item.id))) return true
  }
  return false
}

function classifyGuardRows(allRows, { unknownModeCount = 0 } = {}) {
  const snapshots = allRows.map(snapshotPausedJobRow)
  const activeRows = []
  const pausedRows = []
  const pausedSnapshots = []
  let faultCount = 0
  let uncertainCount = 0
  let nonGenActiveCount = 0
  let explicitDangerCount = 0
  let dangerousBlockingCount = 0
  let dangerousPausedCount = 0
  let safeSynthPausedCount = 0

  for (let i = 0; i < allRows.length; i += 1) {
    const row = allRows[i]
    const snap = snapshots[i]
    const isActive = row.state === 'queued' || row.state === 'running'
    const isPausedLike = row.state === 'paused' || row.state === 'partial'
    if (snap.uncertain) uncertainCount += 1
    if (isSnapshotExplicitDanger(snap)) explicitDangerCount += 1
    if (isSnapshotDangerousBlocking(snap)) dangerousBlockingCount += 1
    if (isActive) {
      activeRows.push(row)
      if ((snap.purpose ?? 'generate') !== 'generate') nonGenActiveCount += 1
    } else if (isPausedLike) {
      pausedRows.push(row)
      pausedSnapshots.push(snap)
      if (isRowFault(row)) faultCount += 1
      if (isSnapshotSafeSynthPaused(snap)) safeSynthPausedCount += 1
      else dangerousPausedCount += 1
    }
  }

  const total = allRows.length
  const pausedOnly = total > 0 && activeRows.length === 0 && pausedRows.length === total
  const hasUncertain = uncertainCount > 0
  const hasExplicitDanger = explicitDangerCount > 0
  const hasDangerousBlocking = dangerousBlockingCount > 0
  const hasDangerousPaused = dangerousPausedCount > 0
  const safeSynthPausedOnly = pausedOnly && !hasUncertain && !hasDangerousBlocking && !hasDangerousPaused && safeSynthPausedCount === pausedRows.length
  const cleanPausedOnly = pausedOnly && faultCount === 0 && unknownModeCount === 0 && !hasUncertain && !hasExplicitDanger && !hasDangerousBlocking && !hasDangerousPaused
  return {
    total,
    activeRows,
    pausedRows,
    pausedSnapshots,
    safeSynthPausedCount,
    dangerousBlockingCount,
    uncertainCount,
    pausedOnly,
    hasUncertain,
    hasExplicitDanger,
    hasDangerousBlocking,
    hasDangerousPaused,
    safeSynthPausedOnly,
    cleanPausedOnly,
    nonGenActive: nonGenActiveCount > 0,
    activeCount: activeRows.length,
  }
}

function assertIdle(book, chapter, affectedChapterIds = null, { allowCancelPaused = false, confirmedPausedJobIds = null, confirmedPausedJobs = null } = {}) {
  const policy = parseAllowCancelPausedPolicy(allowCancelPaused)
  const stripInternal = ({ progress: _p, created: _c, _rowid: _r, ...rest }) => rest
  if (Array.isArray(affectedChapterIds)) {
    if (!affectedChapterIds.length) return { autoCancelledPausedJobIds: [], autoCancelledPausedCount: 0 }
    const marks = affectedChapterIds.map(() => '?').join(',')
    const where = `FROM jobs j JOIN chapters c ON c.id=j.chapter WHERE c.book=? AND c.id IN (${marks}) AND j.state='running'`
    const allRows = all(`${GUARD_JOB_COLS} ${where} ORDER BY j.created DESC,j.rowid DESC`, book, ...affectedChapterIds)
    if (allRows.length) {
      const cls = classifyGuardRows(allRows)
      throw fault('TASKS_BLOCK_SAVE', {
        book, chapter: null, total: cls.total,
        pausedOnly: false, cleanPausedOnly: false, safeSynthPausedOnly: false,
        hasUncertain: cls.hasUncertain,
        hasDangerousPaused: cls.hasDangerousPaused,
        hasDangerousBlocking: cls.hasDangerousBlocking,
        allActiveGenerate: !cls.nonGenActive && !cls.hasUncertain,
        allGenerateOrPaused: !cls.nonGenActive && !cls.hasUncertain,
        blockingJobs: allRows.map(blockingJobSnapshot),
        jobs: allRows.slice(0, 10).map(stripInternal),
      })
    }
    return { autoCancelledPausedJobIds: [], autoCancelledPausedCount: 0 }
  }
  const column = chapter ? 'c.id' : 'c.book'
  const scope = chapter ?? book
  const where = `FROM jobs j JOIN chapters c ON c.id=j.chapter WHERE ${column}=? AND j.state IN ('queued','running','paused','partial')`
  const allRows = all(`${GUARD_JOB_COLS} ${where} ORDER BY j.created DESC,j.rowid DESC`, scope)
  if (!allRows.length) return { autoCancelledPausedJobIds: [], autoCancelledPausedCount: 0 }
  const cls = classifyGuardRows(allRows)
  const liveSnapshots = cls.pausedSnapshots
  const allPausedIds = liveSnapshots.map(item => item.id)
  const scopeChanged = cls.pausedOnly && hasPausedSnapshotChanged(liveSnapshots, confirmedPausedJobIds, confirmedPausedJobs)
  const canAutoCancel = cls.pausedOnly && !scopeChanged && !cls.hasUncertain && Boolean(
    policy === true
    || (policy === 'clean' && cls.cleanPausedOnly && !cls.hasExplicitDanger && !cls.hasDangerousBlocking && !cls.hasDangerousPaused)
    || (policy === 'safe-synth' && cls.safeSynthPausedOnly && !cls.hasDangerousBlocking),
  )
  if (canAutoCancel) {
    return cancelJobIdsAtomicDetailed(allPausedIds)
  }
  throw fault('TASKS_BLOCK_SAVE', {
    book, chapter, total: cls.total,
    pausedOnly: cls.pausedOnly,
    cleanPausedOnly: cls.cleanPausedOnly,
    safeSynthPausedOnly: cls.safeSynthPausedOnly,
    hasUncertain: cls.hasUncertain,
    hasDangerousPaused: cls.hasDangerousPaused,
    hasDangerousBlocking: cls.hasDangerousBlocking,
    scopeChanged,
    ...(liveSnapshots.length ? { pausedJobIds: allPausedIds, pausedJobsSnapshot: liveSnapshots } : {}),
    blockingJobs: allRows.map(blockingJobSnapshot),
    allActiveGenerate: cls.activeCount === cls.total && !cls.nonGenActive && !cls.hasUncertain,
    allGenerateOrPaused: !cls.nonGenActive && !cls.hasUncertain,
    jobs: allRows.slice(0, 10).map(stripInternal),
  })
}

function cancelJobIdsAtomicDetailed(jobIds) {
  const unique = [...new Set((Array.isArray(jobIds) ? jobIds : []).filter(id => typeof id === 'string' && id))]
  if (!unique.length) return { autoCancelledPausedJobIds: [], autoCancelledPausedCount: 0 }
  const cancelledIds = []
  for (let i = 0; i < unique.length; i += 200) {
    const chunk = unique.slice(i, i + 200)
    const marks = chunk.map(() => '?').join(',')
    const rows = all(
      `UPDATE jobs SET state='cancelled' WHERE id IN (${marks}) AND state IN ('paused','partial') RETURNING id`,
      ...chunk,
    )
    for (const r of rows) if (r?.id) cancelledIds.push(r.id)
  }
  return { autoCancelledPausedJobIds: cancelledIds, autoCancelledPausedCount: cancelledIds.length }
}

function cancelJobIdsAtomic(jobIds) {
  return cancelJobIdsAtomicDetailed(jobIds).autoCancelledPausedCount
}

function cancelVoicePausedJobs(affectedChapterIds, { book = null, mode = null, excludeCastOnly = true, changedRoles = null } = {}) {
  if (!Array.isArray(affectedChapterIds) || !affectedChapterIds.length) return 0
  const ids = [...new Set(affectedChapterIds.filter(id => typeof id === 'string' && id))]
  if (!ids.length) return 0
  const marks = ids.map(() => '?').join(',')
  const bookClause = typeof book === 'string' && book ? 'AND c.book=?' : ''
  const bookArgs = typeof book === 'string' && book ? [book] : []
  const modeClause = mode === 'reading' || mode === 'multi' ? "AND json_extract(j.spec,'$.mode')=?" : ''
  const modeArgs = mode === 'reading' || mode === 'multi' ? [mode] : []
  const purposeClause = excludeCastOnly ? "AND coalesce(json_extract(j.spec,'$.purpose'),'generate') != 'cast'" : ''
  const rows = all(
    `SELECT j.id, j.progress, json_extract(j.spec,'$.mode') mode, json_extract(j.spec,'$.engine') engine
     FROM jobs j JOIN chapters c ON c.id=j.chapter
     WHERE c.id IN (${marks}) ${bookClause} ${modeClause} ${purposeClause}
       AND j.state IN ('paused','partial')
       AND json_extract(j.progress,'$.error') IN ('LAIVOX_VOICE_CHANGED','LAIVOX_VOICE_UNAVAILABLE')`,
    ...ids, ...bookArgs, ...modeArgs,
  )
  const matched = rows
    .filter(row => jobMatchesChangedScope(row, { mode, changedRoles }).affected)
    .map(row => row.id)
  return cancelJobIdsAtomic(matched)
}

function guardAffectedTaskGroups(
  book,
  groups,
  { allowCancelPaused = false, selfChapterId = null, confirmedPausedJobIds = null, confirmedPausedJobs = null } = {},
) {
  const policy = parseAllowCancelPausedPolicy(allowCancelPaused)
  const validGroups = (Array.isArray(groups) ? groups : [])
    .map(g => ({
      chapterIds: [...new Set((Array.isArray(g?.chapterIds) ? g.chapterIds : []).filter(id => typeof id === 'string' && id))],
      mode: g?.mode === 'reading' || g?.mode === 'multi' ? g.mode : null,
      excludeCastOnly: g?.excludeCastOnly === true,
      changedRoles: g?.changedRoles instanceof Set && g.changedRoles.size ? g.changedRoles : null,
      preservedEnginesByRole: g?.preservedEnginesByRole instanceof Map && g.preservedEnginesByRole.size ? g.preservedEnginesByRole : null,
      changedReadingEngines: g?.changedReadingEngines instanceof Set && g.changedReadingEngines.size ? g.changedReadingEngines : null,
    }))
    .filter(g => g.chapterIds.length > 0)
  if (!validGroups.length) return { autoCancelledPausedJobIds: [], autoCancelledPausedCount: 0 }

  const activeById = new Map()
  const pausedById = new Map()
  let unknownModeCount = 0

  for (const g of validGroups) {
    const marks = g.chapterIds.map(() => '?').join(',')
    const modeFilter = g.mode
      ? "AND (json_extract(j.spec,'$.mode')=? OR json_extract(j.spec,'$.mode') IS NULL)"
      : ''
    const modeArgs = g.mode ? [g.mode] : []
    const purposeFilter = g.excludeCastOnly ? "AND coalesce(json_extract(j.spec,'$.purpose'),'generate') != 'cast'" : ''

    const activeRows = all(
      `${GUARD_JOB_COLS} FROM jobs j JOIN chapters c ON c.id=j.chapter
       WHERE c.book=? AND c.id IN (${marks}) AND j.state IN ('running','queued') ${modeFilter} ${purposeFilter}
       ORDER BY j.created DESC,j.rowid DESC`,
      book, ...g.chapterIds, ...modeArgs,
    )
    for (const row of activeRows) {
      const match = jobMatchesChangedScope(row, g)
      if (!match.affected) continue
      if (!activeById.has(row.id)) activeById.set(row.id, row)
    }

    const pausedRows = all(
      `${GUARD_JOB_COLS} FROM jobs j JOIN chapters c ON c.id=j.chapter
       WHERE c.book=? AND c.id IN (${marks}) ${modeFilter} ${purposeFilter}
         AND j.state IN ('paused','partial')
       ORDER BY j.created DESC,j.rowid DESC`,
      book, ...g.chapterIds, ...modeArgs,
    )
    for (const row of pausedRows) {
      const match = jobMatchesChangedScope(row, g)
      if (!match.affected) continue
      if (match.unknownMode) unknownModeCount += 1
      if (!pausedById.has(row.id)) pausedById.set(row.id, row)
    }
  }

  const sortDesc = (a, b) => (b.created - a.created) || (b._rowid - a._rowid)
  const stripInternal = ({ progress: _p, created: _c, _rowid: _r, ...rest }) => rest

  if (activeById.size > 0) {
    const blockers = [...activeById.values(), ...pausedById.values()].sort(sortDesc)
    const cls = classifyGuardRows(blockers, { unknownModeCount })
    const pausedJobsSnapshot = cls.pausedSnapshots
    const selfHit = selfChapterId ? blockers.filter(r => r.chapter === selfChapterId).length : 0
    throw fault('TASKS_BLOCK_SAVE', {
      book, chapter: null, total: blockers.length,
      pausedOnly: false, cleanPausedOnly: false, safeSynthPausedOnly: false,
      allRoleDeferrable: !cls.hasDangerousBlocking,
      blocksSelfChapter: selfHit > 0,
      hasUncertain: cls.hasUncertain,
      hasDangerousPaused: cls.hasDangerousPaused,
      hasDangerousBlocking: cls.hasDangerousBlocking,
      ...(pausedJobsSnapshot.length ? { pausedJobsSnapshot, pausedJobIds: pausedJobsSnapshot.map(j => j.id) } : {}),
      blockingJobs: blockers.map(blockingJobSnapshot),
      jobs: blockers.slice(0, 10).map(stripInternal),
    })
  }

  if (pausedById.size === 0) return { autoCancelledPausedJobIds: [], autoCancelledPausedCount: 0 }

  const allPaused = [...pausedById.values()].sort(sortDesc)
  const cls = classifyGuardRows(allPaused, { unknownModeCount })
  const liveSnapshots = cls.pausedSnapshots
  const allPausedIds = liveSnapshots.map(item => item.id)
  const selfHit = selfChapterId ? allPaused.filter(r => r.chapter === selfChapterId).length : 0
  const scopeChanged = hasPausedSnapshotChanged(liveSnapshots, confirmedPausedJobIds, confirmedPausedJobs)
  const canAutoCancel = !scopeChanged && !cls.hasUncertain && Boolean(
    policy === true
    || (policy === 'clean' && cls.cleanPausedOnly && !cls.hasExplicitDanger && !cls.hasDangerousBlocking && !cls.hasDangerousPaused)
    || (policy === 'safe-synth' && cls.safeSynthPausedOnly && !cls.hasDangerousBlocking),
  )

  if (!canAutoCancel) {
    throw fault('TASKS_BLOCK_SAVE', {
      book, chapter: null, total: allPaused.length,
      pausedOnly: true,
      cleanPausedOnly: cls.cleanPausedOnly,
      safeSynthPausedOnly: cls.safeSynthPausedOnly,
      allRoleDeferrable: !cls.hasDangerousBlocking,
      blocksSelfChapter: selfHit > 0,
      hasUncertain: cls.hasUncertain,
      hasDangerousPaused: cls.hasDangerousPaused,
      hasDangerousBlocking: cls.hasDangerousBlocking,
      scopeChanged,
      pausedJobIds: allPausedIds,
      pausedJobsSnapshot: liveSnapshots,
      blockingJobs: allPaused.map(blockingJobSnapshot),
      jobs: allPaused.slice(0, 10).map(stripInternal),
    })
  }
  return cancelJobIdsAtomicDetailed(allPausedIds)
}

function guardAffectedRoleTasks(
  book,
  affectedChapterIds,
  { allowCancelPaused = false, mode = null, selfChapterId = null, excludeCastOnly = false, confirmedPausedJobIds = null, confirmedPausedJobs = null, changedRoles = null, preservedEnginesByRole = null, changedReadingEngines = null } = {},
) {
  return guardAffectedTaskGroups(
    book,
    [{ chapterIds: affectedChapterIds, mode, excludeCastOnly, changedRoles, preservedEnginesByRole, changedReadingEngines }],
    { allowCancelPaused, selfChapterId, confirmedPausedJobIds, confirmedPausedJobs },
  )
}

function activeJobsForBook(book) {
  if (typeof book !== 'string' || !book) throw fault('INVALID_INPUT')
  return all(`SELECT j.id FROM jobs j JOIN chapters c ON c.id=j.chapter
    WHERE c.book=? AND j.state IN ('running','queued','paused') ORDER BY j.created,j.rowid`, book).map(row => row.id)
}

// Rule changes only go up and only when nothing of the book is being produced:
// planned parts keep the voices they were planned with.
function setVoiceRule({ book, rule, baseRolesRev } = {}) {
  if (typeof book !== 'string' || !book || rule !== VOICE_RULE_LATEST || !Number.isSafeInteger(baseRolesRev)) throw fault('INVALID_INPUT')
  const row = get('SELECT voice_rule,roles_rev FROM books WHERE id=?', book)
  if (!row) throw fault('BOOK_NOT_FOUND')
  if (row.voice_rule >= rule) return { voiceRule: row.voice_rule, rolesRev: row.roles_rev }
  if (row.roles_rev !== baseRolesRev) throw fault('VERSION_CONFLICT')
  if (activeJobsForBook(book).length) throw fault('BOOK_BUSY')
  run('UPDATE books SET voice_rule=?,roles_rev=roles_rev+1 WHERE id=?', rule, book)
  // Same book-wide revision as a gender or age change, so existing audio reads as
  // out of date. Chapters whose voices did not move still reuse their audio.
  invalidateDesiredAudio({ book, modes: ['reading', 'multi'], bumpChapterRev: true })
  return { voiceRule: rule, rolesRev: row.roles_rev + 1 }
}

function setBookPreferences({ book, defaultEngine, editorialProvider } = {}) {
  if (typeof book !== 'string' || !book.trim()) throw fault('INVALID_INPUT')
  const bookId = book.trim()
  const row = get('SELECT id, default_engine, editorial_provider, reading_voices FROM books WHERE id=?', bookId)
  if (!row) throw fault('BOOK_NOT_FOUND')
  let nextEngine = row.default_engine ?? null
  if (defaultEngine !== undefined) {
    if (defaultEngine === null || defaultEngine === '') nextEngine = null
    else if (typeof defaultEngine === 'string' && defaultEngine.trim() && defaultEngine.trim().length <= 64) nextEngine = defaultEngine.trim()
    else throw fault('INVALID_INPUT')
  }
  let nextEditorial = row.editorial_provider ?? null
  if (editorialProvider !== undefined) {
    if (editorialProvider === null || editorialProvider === '') nextEditorial = null
    else if (typeof editorialProvider === 'string' && editorialProvider.trim() && editorialProvider.trim().length <= 64) nextEditorial = editorialProvider.trim()
    else throw fault('INVALID_INPUT')
  }
  run('UPDATE books SET default_engine=?, editorial_provider=? WHERE id=?', nextEngine, nextEditorial, bookId)
  if ((row.default_engine ?? null) !== nextEngine) {
    const hasReadingOverride = Boolean(sanitizeReadingVoices(parse(row.reading_voices))?.override?.engine)
    invalidateDesiredAudio({
      book: bookId,
      modes: hasReadingOverride ? ['multi'] : ['reading', 'multi'],
      targetEngine: nextEngine,
    })
  }
  return { book: bookId, defaultEngine: nextEngine, editorialProvider: nextEditorial }
}

function bookStats(book) {
  const row = get(`SELECT (SELECT count(*) FROM chapters WHERE book=?) chapters,
    (SELECT coalesce(sum(a.bytes),0) FROM audio a JOIN chapters c ON c.id=a.chapter WHERE c.book=?) audioBytes`, book, book)
  return { chapters: row?.chapters ?? 0, audioBytes: row?.audioBytes ?? 0 }
}

// Audio that no job of the chapter's current revision refers to (any engine, any
// mode): left over from edits, new voices or a new script. Chapters with an
// active job and books in use (exporting, clearing) are skipped. Without
// `apply` it only measures.
function partKeys(progress) {
  const keys = []
  for (const part of parse(progress)?.parts ?? []) if (typeof part?.key === 'string') keys.push(part.key)
  return keys
}

function localLaivoxRevisions() {
  const rows = all("SELECT value FROM audit_meta WHERE name LIKE 'laivox_voice_revisions:%'")
  const merged = {}
  for (const row of rows) {
    const parsed = parse(row?.value)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    for (const [id, rev] of Object.entries(parsed)) {
      if (typeof id === 'string' && id && typeof rev === 'string' && rev) merged[id] = rev
    }
  }
  return merged
}

function findCachedModeJobs(chapterId) {
  const ch = get(`SELECT c.id,c.book,c.rev,c.text,c.editorial,c.playback,b.reading_voices AS readingVoices
    FROM chapters c JOIN books b ON b.id=c.book WHERE c.id=?`, chapterId)
  if (!ch) return { reading: null, multi: null }
  const clearedAt = resolveAudioClearedAt(parse(ch.playback))
  const clearGuard = clearedAt > 0 ? 'AND j.created > ? AND coalesce(j.completed_at, j.created) > ?' : ''
  const clearArgs = clearedAt > 0 ? [clearedAt, clearedAt] : []
  const editorial = parse(ch.editorial)
  const readingVoices = sanitizeReadingVoices(parse(ch.readingVoices))
  const readingRole = { id: narrator.id, name: narrator.name, gender: '', voices: readingVoices }
  const currentSettings = settings().values
  const localRevs = localLaivoxRevisions()
  const multiBaselineWhere = buildCompleteBaselineWhere('j', { chapterExpr: '?', modeExpr: "'multi'" })
  const multiRow = get(
    `SELECT j.id,j.rev,j.spec,j.progress FROM jobs j
     WHERE ${multiBaselineWhere}
       AND j.rev=? ${clearGuard}
     ORDER BY ${completeJobOrder} LIMIT 1`,
    chapterId, ch.rev, ...clearArgs,
  )
  const multiSpec = multiRow ? parse(multiRow.spec) : null
  const multi = multiRow ? { jobId: multiRow.id, engine: multiSpec?.engine ?? null, rev: multiRow.rev, redoSalt: multiSpec?.redoSalt ?? null } : null

  const readingBaselineWhere = buildCompleteBaselineWhere('j', { chapterExpr: '?', modeExpr: "'reading'" })
  const readingCandidates = all(
    `SELECT j.id,j.rev,j.spec,j.progress FROM jobs j
     WHERE ${readingBaselineWhere} ${clearGuard}
     ORDER BY CASE WHEN j.rev=? THEN 0 ELSE 1 END, ${completeJobOrder} LIMIT 8`,
    chapterId, ...clearArgs, ch.rev,
  )
  let reading = null
  for (const row of readingCandidates) {
    const sp = parse(row.spec)
    if (!sp) continue
    const eng = sp.engine || 'edge'
    const ov = readingVoices.override
    const leg = typeof readingVoices[eng] === 'string' ? readingVoices[eng].trim() : ''
    const bound = readAutoBinding(readingVoices, eng)
    const effectiveEngine = ov?.engine || (leg ? eng : bound?.engine || eng)
    const effectiveVoiceId = ov?.voiceId || leg || bound?.voiceId
      || (effectiveEngine === 'laivox' ? (currentSettings?.laivoxNarratorDefault?.voiceId ?? 'narrator_female') : '')
    const needsRevision = effectiveEngine === 'laivox'
    const voiceRevision = needsRevision && effectiveVoiceId ? (localRevs[effectiveVoiceId] ?? null) : null
    const expectedKey = computeReadingCacheKey(
      ch.text,
      editorial?.removed ?? [],
      narratorVoiceFingerprint(sp.engine, readingRole, currentSettings, null, voiceRevision ? { voiceRevision } : {}),
      sp.redoSalt ?? null,
    )
    const storedKey = typeof sp.readingKey === 'string' && sp.readingKey ? sp.readingKey : null
    const matches = storedKey ? storedKey === expectedKey : row.rev === ch.rev
    if (matches) {
      reading = { jobId: row.id, engine: sp.engine ?? null, rev: row.rev, redoSalt: sp.redoSalt ?? null }
      break
    }
  }
  return { reading, multi }
}

function listCompleteAudioJobs({ chapter, limit = 5 } = {}) {
  if (typeof chapter !== 'string' || !chapter) throw fault('INVALID_INPUT')
  const max = Number.isSafeInteger(limit) && limit > 0 ? Math.min(20, limit) : 5
  const row = get('SELECT playback FROM chapters WHERE id=?', chapter)
  if (!row) return []
  const clearedAt = resolveAudioClearedAt(parse(row.playback))
  return all(
    `SELECT j.* FROM jobs j
     WHERE j.chapter=? AND json_extract(j.spec,'$.purpose')='generate'
       AND coalesce(json_extract(j.spec,'$.retake'), 0) = 0
       AND j.state<>'cancelled' AND json_extract(j.progress,'$.partsOpen') IS NOT 1
       AND json_array_length(j.progress,'$.parts')>0
       AND NOT EXISTS (SELECT 1 FROM json_each(j.progress,'$.parts') p
         WHERE NOT EXISTS (SELECT 1 FROM audio a WHERE a.chapter=j.chapter AND a.key=json_extract(p.value,'$.key')))
       ${clearedAt > 0 ? 'AND j.created > ? AND coalesce(j.completed_at, j.created) > ?' : ''}
     ORDER BY ${completeJobOrder} LIMIT ?`,
    ...(clearedAt > 0 ? [chapter, clearedAt, clearedAt, max] : [chapter, max]),
  )
}

function resolveBookmarkStart(prevBookmark, chapterId) {
  if (!prevBookmark || typeof prevBookmark !== 'object') return null
  if (Number.isSafeInteger(prevBookmark.start) && prevBookmark.start >= 0) return prevBookmark.start
  if (typeof prevBookmark.job === 'string' && prevBookmark.job && Number.isSafeInteger(prevBookmark.n) && prevBookmark.n >= 0) {
    const jobRow = get('SELECT progress FROM jobs WHERE id=? AND chapter=?', prevBookmark.job, chapterId)
    const parts = parse(jobRow?.progress)?.parts
    const start = parts?.[prevBookmark.n]?.start
    if (Number.isSafeInteger(start) && start >= 0) return start
  }
  return null
}

const SAFE_PLAYBACK_MUTABLE_KEYS = new Set(['n', 'offset', 'at', 'start', 'bookmark', 'rate', 'volume'])

function inspectChapterAudioScope({ chapter } = {}) {
  if (typeof chapter !== 'string' || !chapter) throw fault('INVALID_INPUT')
  const row = get('SELECT id, book, rev, playback, playback_rev AS playbackRev FROM chapters WHERE id=?', chapter)
  if (!row) throw fault('CHAPTER_NOT_FOUND')
  const playback = parse(row.playback) ?? null
  const audioClearedAt = resolveAudioClearedAt(playback)
  const audioKeyRows = all('SELECT key FROM audio WHERE chapter=? ORDER BY key ASC', chapter)
  const audioKeys = audioKeyRows.map(item => item.key)
  const takeCount = get('SELECT count(*) total FROM audio_takes WHERE chapter=?', chapter)?.total ?? 0
  const completeJobs = listCompleteAudioJobs({ chapter, limit: 20 })
  const completeJobIds = completeJobs.map(item => item.id).sort()
  const modes = [...new Set(completeJobs.map(item => parse(item.spec)?.mode).filter(m => m === 'reading' || m === 'multi'))].sort()
  const hasOldAudio = audioKeys.length > 0 || takeCount > 0
  const scopeDigest = createHash('sha256')
    .update(json({ audioKeys, takeCount, audioClearedAt, completeJobIds }))
    .digest('hex')
  return {
    chapter,
    book: row.book,
    rev: row.rev,
    hasOldAudio,
    audioCount: audioKeys.length,
    takeCount,
    audioClearedAt,
    modes,
    completeJobIds,
    scopeDigest,
    playbackRev: row.playbackRev,
    playback,
  }
}

function inspectChapterGuardBlocking({ chapter } = {}) {
  if (typeof chapter !== 'string' || !chapter) throw fault('INVALID_INPUT')
  const row = get('SELECT id, book FROM chapters WHERE id=?', chapter)
  if (!row) throw fault('CHAPTER_NOT_FOUND')
  const rows = all(`${GUARD_JOB_COLS} FROM jobs j JOIN chapters c ON c.id=j.chapter
    WHERE j.chapter=? AND j.state IN ('queued','running','paused','partial')
    ORDER BY j.created DESC, j.rowid DESC`, chapter)
  const classified = classifyGuardRows(rows)
  return {
    book: row.book,
    chapter,
    total: rows.length,
    activeCount: classified.activeRows.length,
    pausedCount: classified.pausedRows.length,
    safeSynthPausedCount: classified.safeSynthPausedCount,
    dangerousBlockingCount: classified.dangerousBlockingCount,
    uncertainCount: classified.uncertainCount,
    pausedOnly: classified.pausedOnly,
    cleanPausedOnly: classified.cleanPausedOnly,
    safeSynthPausedOnly: classified.safeSynthPausedOnly,
    hasUncertain: classified.hasUncertain,
    hasDangerousPaused: classified.hasDangerousPaused,
    hasDangerousBlocking: classified.hasDangerousBlocking,
    ...(classified.pausedSnapshots.length ? {
      pausedJobIds: classified.pausedSnapshots.map(item => item.id),
      pausedJobsSnapshot: classified.pausedSnapshots,
    } : {}),
    blockingJobs: rows.map(blockingJobSnapshot),
    jobs: rows.map(item => ({
      ...snapshotPausedJobRow(item),
      title: item.title ?? '',
    })),
  }
}

function assertReplacementPlaybackCompatible(expectedPlayback, livePlayback, expectedPlaybackRev, livePlaybackRev) {
  if (!Number.isSafeInteger(expectedPlaybackRev) || expectedPlaybackRev < 0) {
    throw fault('PLAYBACK_CONFLICT', { playbackRev: livePlaybackRev })
  }
  if (livePlaybackRev === expectedPlaybackRev) return
  if (expectedPlayback === undefined) {
    throw fault('PLAYBACK_CONFLICT', { playbackRev: livePlaybackRev })
  }
  const prev = expectedPlayback && typeof expectedPlayback === 'object' && !Array.isArray(expectedPlayback) ? expectedPlayback : {}
  const live = livePlayback && typeof livePlayback === 'object' && !Array.isArray(livePlayback) ? livePlayback : {}
  const allKeys = new Set([...Object.keys(prev), ...Object.keys(live)])
  for (const key of allKeys) {
    if (SAFE_PLAYBACK_MUTABLE_KEYS.has(key)) continue
    const prevVal = Object.hasOwn(prev, key) ? prev[key] : undefined
    const liveVal = Object.hasOwn(live, key) ? live[key] : undefined
    if (json(prevVal ?? null) !== json(liveVal ?? null)) {
      throw fault('PLAYBACK_CONFLICT', { playbackRev: livePlaybackRev, changedKey: key })
    }
  }
  if (resolveAudioClearedAt(prev) !== resolveAudioClearedAt(live)) {
    throw fault('PLAYBACK_CONFLICT', { playbackRev: livePlaybackRev, changedKey: 'audioClearedAt' })
  }
  const prevJob = typeof prev.job === 'string' && prev.job ? prev.job : null
  const liveJob = typeof live.job === 'string' && live.job ? live.job : null
  if (prevJob !== liveJob) {
    throw fault('PLAYBACK_CONFLICT', { playbackRev: livePlaybackRev, changedKey: 'job' })
  }
  if (live.bookmark && typeof live.bookmark === 'object' && typeof live.bookmark.job === 'string' && live.bookmark.job) {
    if (prevJob && live.bookmark.job !== prevJob) {
      throw fault('PLAYBACK_CONFLICT', { playbackRev: livePlaybackRev, changedKey: 'bookmark.job' })
    }
  }
}

function replaceChapterAudio({
  chapter,
  base = null,
  candidate = null,
  oldAudioAuthorization = null,
  job = null,
  rolePatches = null,
  expectedConfigDigest = null,
  expectedFinalRolesDigest = null,
  usedRoleIds = null,
  allowCancelPaused = 'safe-synth',
  confirmedPausedJobIds = null,
  confirmedPausedJobs = null,
  bookmarkStartOverride = undefined,
} = {}) {
  if (typeof chapter !== 'string' || !chapter || !base || typeof base !== 'object' || !job || typeof job !== 'object') {
    throw fault('INVALID_INPUT')
  }
  if (typeof job.id !== 'string' || !job.id || !job.spec || typeof job.spec !== 'object' || Array.isArray(job.spec)) {
    throw fault('INVALID_INPUT')
  }
  const policy = parseAllowCancelPausedPolicy(allowCancelPaused)
  const current = get('SELECT c.*, b.roles_rev AS rolesRev, b.default_engine AS bookDefaultEngine FROM chapters c JOIN books b ON b.id=c.book WHERE c.id=?', chapter)
  if (!current) throw fault('CHAPTER_NOT_FOUND')
  const currentEditorial = parse(current.editorial)
  const currentEditorialResultJob = currentEditorial?.resultJob ?? null
  if (
    current.rev !== base.rev
    || current.rolesRev !== base.rolesRev
    || (Object.hasOwn(base, 'editorialResultJob') && currentEditorialResultJob !== (base.editorialResultJob ?? null))
  ) {
    throw fault('VERSION_CONFLICT', {
      id: chapter,
      rev: current.rev,
      rolesRev: current.rolesRev,
      editorialResultJob: currentEditorialResultJob,
    })
  }

  const livePlayback = parse(current.playback) ?? {}
  assertReplacementPlaybackCompatible(base.playbackSnapshot, livePlayback, base.playbackRev, current.playback_rev)

  const liveAudioScope = inspectChapterAudioScope({ chapter })
  if (!oldAudioAuthorization || typeof oldAudioAuthorization !== 'object') {
    throw fault('INVALID_INPUT')
  }
  if (liveAudioScope.hasOldAudio && oldAudioAuthorization.confirmed !== true) {
    throw fault('CONFIRMATION_REQUIRED', { oldAudioSnapshot: liveAudioScope })
  }
  if (
    typeof oldAudioAuthorization.scopeDigest !== 'string'
    || !Number.isSafeInteger(oldAudioAuthorization.audioClearedAt)
    || Boolean(oldAudioAuthorization.hasOldAudio) !== liveAudioScope.hasOldAudio
    || oldAudioAuthorization.scopeDigest !== liveAudioScope.scopeDigest
    || oldAudioAuthorization.audioClearedAt !== liveAudioScope.audioClearedAt
  ) {
    throw fault('PLAN_SIGNATURE_MISMATCH', { latestOldAudio: liveAudioScope })
  }

  // 在任何写库或取消任务前，先行校验候选、无 revision 配置摘要，并纯内存计算全部角色变动与跨章受影响范围
  let cand = null
  let candEditorial = null
  let effectivePreset = null
  let presetRow = null
  let presetObj = null
  let roleOpsProjected = null
  let presetProjected = null
  const currentBookRoles = all('SELECT id,name,gender,age,voices,meta FROM roles WHERE book=? ORDER BY rowid', current.book)
    .map(r => ({ ...r, voices: parse(r.voices) ?? {}, meta: parse(r.meta) }))

  if (candidate && typeof candidate === 'object') {
    const candidateVersionId = typeof candidate.versionId === 'string' ? candidate.versionId : ''
    if (!candidateVersionId) throw fault('INVALID_INPUT')
    cand = get("SELECT * FROM chapter_script_versions WHERE chapter=? AND slot='candidate'", chapter)
    if (!cand) throw fault('CANDIDATE_NOT_FOUND')
    if (cand.version_id !== candidateVersionId) {
      throw fault('CANDIDATE_REPLACED', { currentVersionId: cand.version_id })
    }
    if (hashTextSha256(current.text) !== cand.text_sha256) {
      throw fault('CANDIDATE_STALE')
    }
    const forceOverwriteEdits = candidate.forceOverwriteEdits === true
    const currentEditorialSig = candidate.currentEditorialSig ?? null
    if (!forceOverwriteEdits && cand.base_editorial_sig && currentEditorialSig !== null && cand.base_editorial_sig !== currentEditorialSig) {
      throw fault('CANDIDATE_BASE_MODIFIED', { candidateVersionId: cand.version_id })
    }
    candEditorial = parse(cand.editorial_json)
    effectivePreset = candidate.presetId || candEditorial?._pendingPresetId || null
    const roleOps = parse(cand.role_ops_json) ?? []
    roleOpsProjected = projectCandidateRoleOps({
      bookRoles: currentBookRoles,
      roleOps,
      editorial: candEditorial,
      narrator,
    })
    if (effectivePreset && typeof effectivePreset === 'string' && effectivePreset.trim()) {
      presetRow = get('SELECT * FROM presets WHERE id=?', effectivePreset.trim())
      if (presetRow) {
        presetObj = presetProjection(presetRow)
        const effectiveDefaultEngine = current.bookDefaultEngine ?? settings().values?.engine ?? presetObj.defaultEngine ?? 'edge'
        presetProjected = projectPresetVoiceMap({
          roles: roleOpsProjected.roles,
          voiceMap: presetObj.voiceMap,
          overwriteVoices: false,
          defaultEngine: effectiveDefaultEngine,
          narrator,
        })
      }
    }
  }

  if (typeof expectedConfigDigest === 'string' && expectedConfigDigest) {
    const liveSettings = settings()?.values ?? {}
    const liveLexicon = listEffectiveLexicon({ book: current.book }) ?? []
    const liveConfigDigest = computeReplacementConfigDigest({
      presetId: presetObj?.id ?? (typeof effectivePreset === 'string' && effectivePreset.trim() ? effectivePreset.trim() : null),
      presetVoiceMap: presetObj?.voiceMap ?? null,
      trimSilence: Boolean(liveSettings?.audioDsp?.trimSilence),
      lexiconRules: liveLexicon,
    })
    if (liveConfigDigest !== expectedConfigDigest) {
      throw fault('PLAN_SIGNATURE_MISMATCH', { reason: 'config_changed' })
    }
  }

  const normalizedPatches = Array.isArray(rolePatches)
    ? rolePatches.filter(p => p && typeof p.id === 'string' && p.id)
    : []

  // 汇总所有角色变化（候选 roleOps + preset + 服务端 rolePatches）对其他章节的影响，确保单次聚合任务守卫
  const rolesBeforeById = new Map(currentBookRoles.map(r => [r.id, r]))
  const rolesAfterPresetById = new Map(((presetProjected?.roles ?? roleOpsProjected?.roles) ?? currentBookRoles).map(r => [r.id, r]))
  let otherBookWide = false
  const otherChangedRoles = new Set()
  const otherPreservedEnginesByRole = new Map()
  const notePreserved = (rid, eng) => {
    if (!rid || !eng) return
    let set = otherPreservedEnginesByRole.get(rid)
    if (!set) {
      set = new Set()
      otherPreservedEnginesByRole.set(rid, set)
    }
    set.add(eng)
  }

  if (roleOpsProjected) {
    for (const upd of roleOpsProjected.roleUpdates) {
      const prev = rolesBeforeById.get(upd.id)
      if (prev && (prev.gender !== upd.gender || prev.age !== upd.age)) {
        const hasFixedVoice = Boolean(prev.voices?.override?.voiceId)
          || Boolean(prev.voices?.autoBindings && Object.keys(prev.voices.autoBindings).length > 0)
        if (!hasFixedVoice) otherChangedRoles.add(upd.id)
      }
    }
  }
  if (presetProjected && presetProjected.appliedVoices > 0) {
    if (presetProjected.touchedNarrator) otherBookWide = true
    for (const rid of presetProjected.touchedRoleIds) otherChangedRoles.add(rid)
  }
  for (const patch of normalizedPatches) {
    const baseRole = rolesAfterPresetById.get(patch.id) ?? (patch.id === narrator.id ? narrator : null)
    if (!baseRole) throw fault('VERSION_CONFLICT')
    if (baseRole.voices?.locked === true && patch.voices && Object.keys(patch.voices).length > 0) {
      throw fault('VERSION_CONFLICT')
    }
    const prevVoices = baseRole.voices ?? {}
    const nextVoices = { ...prevVoices }
    for (const [k, v] of Object.entries(patch.voices ?? {})) {
      if (k === 'autoBindings') {
        if (v === null) delete nextVoices.autoBindings
        else if (v && typeof v === 'object' && !Array.isArray(v)) {
          const nextMap = { ...(sanitizeAutoBindings(nextVoices.autoBindings) ?? {}) }
          for (const [ctxEng, entry] of Object.entries(v)) {
            if (entry === null) delete nextMap[ctxEng]
            else {
              const cleaned = sanitizeAutoBindings({ [ctxEng]: entry })
              if (cleaned?.[ctxEng]) nextMap[ctxEng] = cleaned[ctxEng]
            }
          }
          if (Object.keys(nextMap).length) nextVoices.autoBindings = nextMap
          else delete nextVoices.autoBindings
        }
      } else if (v) {
        nextVoices[k] = v
      } else {
        delete nextVoices[k]
      }
    }
    const stripLock = v => {
      if (!v || typeof v !== 'object') return {}
      const { locked: _l, ...rest } = v
      return rest
    }
    if (json(stripLock(nextVoices)) !== json(stripLock(prevVoices))) {
      if (patch.id === narrator.id) {
        otherBookWide = true
      } else {
        otherChangedRoles.add(patch.id)
      }
      const beforeOv = prevVoices.override
      const nextOv = nextVoices.override
      if (
        !beforeOv
        && nextOv?.engine
        && nextOv?.voiceId
        && typeof prevVoices[nextOv.engine] === 'string'
        && prevVoices[nextOv.engine] === nextOv.voiceId
        && !nextVoices[nextOv.engine]
      ) {
        notePreserved(patch.id, nextOv.engine)
      }
      if (!nextOv && beforeOv?.engine && beforeOv?.voiceId) {
        if (typeof nextVoices[beforeOv.engine] === 'string' && nextVoices[beforeOv.engine] === beforeOv.voiceId) {
          notePreserved(patch.id, beforeOv.engine)
        }
      }
      for (const [k, val] of Object.entries(prevVoices)) {
        if (!isEngineVoiceKey(k) || typeof val !== 'string' || !val) continue
        if (nextVoices[k] === val && (!nextOv || nextOv.engine === k)) {
          if (beforeOv && beforeOv.engine !== k) continue
          if (nextOv && nextOv.engine === k && nextOv.voiceId !== val) continue
          notePreserved(patch.id, k)
        }
      }
    }
  }

  let affectedOtherChapterIds = []
  let affectsOtherReading = false
  if (otherBookWide) {
    const bookReadingRow = get('SELECT reading_voices FROM books WHERE id=?', current.book)
    affectsOtherReading = !bookReadingRow?.reading_voices
    affectedOtherChapterIds = all('SELECT id FROM chapters WHERE book=? AND id<>?', current.book, chapter).map(r => r.id)
  } else if (otherChangedRoles.size > 0) {
    const needles = [...otherChangedRoles].map(roleId => '"roleId":' + JSON.stringify(roleId))
    const roleClause = needles.map(() => "instr(ifnull(editorial,''), ?) > 0").join(' OR ')
    affectedOtherChapterIds = all(
      `SELECT id FROM chapters WHERE book=? AND id<>? AND (${roleClause})`,
      current.book, chapter, ...needles,
    ).map(r => r.id)
  }

  const guardResult = affectedOtherChapterIds.length > 0
    ? guardAffectedTaskGroups(
        current.book,
        [
          { chapterIds: [chapter], mode: null, excludeCastOnly: false },
          {
            chapterIds: affectedOtherChapterIds,
            mode: affectsOtherReading ? null : 'multi',
            excludeCastOnly: false,
            changedRoles: otherBookWide ? null : (otherChangedRoles.size ? otherChangedRoles : null),
            preservedEnginesByRole: otherPreservedEnginesByRole.size ? otherPreservedEnginesByRole : null,
          },
        ],
        {
          allowCancelPaused: policy,
          selfChapterId: chapter,
          confirmedPausedJobIds,
          confirmedPausedJobs,
        },
      )
    : assertIdle(current.book, chapter, null, {
        allowCancelPaused: policy,
        confirmedPausedJobIds,
        confirmedPausedJobs,
      })

  // 先在清理旧音频前从最新 playback（含同轨刚写入的书签）解析出绝对字符偏移书签
  const nextBookmarkStart = Number.isSafeInteger(bookmarkStartOverride) && bookmarkStartOverride >= 0
    ? bookmarkStartOverride
    : resolveBookmarkStart(livePlayback.bookmark, chapter)

  let adoptedInfo = null
  let workingRev = current.rev
  let anyRoleTableChanged = false
  let finalEditorialForDigest = currentEditorial

  if (cand && roleOpsProjected) {
    if (currentEditorial) {
      const prevWithNames = { ...currentEditorial, roleNames: { ...collectBookRoleNames(current.book), ...(currentEditorial.roleNames ?? {}) } }
      run(`INSERT INTO chapter_script_versions(
          chapter,slot,version_id,job_id,base_rev,base_roles_rev,base_editorial_sig,
          text_sha256,provider,editorial_json,role_ops_json,stats_json,audio_job_id,created
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(chapter,slot) DO UPDATE SET
          version_id=excluded.version_id,
          job_id=excluded.job_id,
          base_rev=excluded.base_rev,
          base_roles_rev=excluded.base_roles_rev,
          base_editorial_sig=excluded.base_editorial_sig,
          text_sha256=excluded.text_sha256,
          provider=excluded.provider,
          editorial_json=excluded.editorial_json,
          role_ops_json=excluded.role_ops_json,
          stats_json=excluded.stats_json,
          audio_job_id=NULL,
          created=excluded.created`,
      chapter, 'previous', randomUUID(), currentEditorial.resultJob ?? null,
      current.rev, current.rolesRev, candidate.currentEditorialSig ?? null,
      cand.text_sha256, currentEditorial.provider ?? 'builtin',
      json(prevWithNames), '[]', '{}',
      null, Date.now())
    }
    for (const ins of roleOpsProjected.roleInserts) {
      run('INSERT INTO roles(book,id,name,gender,age,voices,meta) VALUES(?,?,?,?,?,?,?) ON CONFLICT(book,id) DO NOTHING',
        current.book, ins.id, ins.name, ins.gender, ins.age, json(ins.voices ?? {}), ins.meta == null ? null : json(ins.meta))
    }
    for (const upd of roleOpsProjected.roleUpdates) {
      run('UPDATE roles SET gender=?,age=?,meta=? WHERE book=? AND id=?',
        upd.gender, upd.age, upd.meta == null ? null : json(upd.meta), current.book, upd.id)
    }
    if (roleOpsProjected.rolesChanged) anyRoleTableChanged = true

    if (presetProjected && presetProjected.appliedVoices > 0) {
      for (const write of presetProjected.plannedWrites) {
        run(`INSERT INTO roles(book,id,name,gender,age,voices) VALUES(?,?,?,?,?,?)
          ON CONFLICT(book,id) DO UPDATE SET voices=excluded.voices`,
        current.book, write.id, write.name, write.gender, write.age, json(write.voices))
      }
      anyRoleTableChanged = true
    }

    const nextEditorial = {
      ...roleOpsProjected.editorial,
      resultJob: cand.job_id ?? roleOpsProjected.editorial?.resultJob ?? null,
    }
    delete nextEditorial._pendingPresetId
    delete nextEditorial.roleNames
    finalEditorialForDigest = nextEditorial

    const updatedCand = run('UPDATE chapters SET rev=rev+1, editorial=?, accepted_plan_sig=NULL, accepted_job_id=NULL WHERE id=? AND rev=?',
      json(nextEditorial), chapter, workingRev)
    if (updatedCand.changes !== 1) throw fault('VERSION_CONFLICT')
    workingRev += 1
    remapReviewMarks(chapter, nextEditorial)
    run("DELETE FROM chapter_script_versions WHERE chapter=? AND slot='candidate'", chapter)
    adoptedInfo = {
      candidateVersionId: cand.version_id,
      editorialResultJob: nextEditorial.resultJob ?? null,
      roleRemap: roleOpsProjected.roleRemap,
      rolesChanged: roleOpsProjected.rolesChanged,
    }
  }

  if (normalizedPatches.length > 0) {
    const patchRes = applyRoles(current.book, normalizedPatches)
    if (patchRes.changed) anyRoleTableChanged = true
  }

  if (anyRoleTableChanged) {
    run('UPDATE books SET roles_rev=roles_rev+1 WHERE id=?', current.book)
    if (affectedOtherChapterIds.length > 0) {
      const marks = affectedOtherChapterIds.map(() => '?').join(',')
      run(
        `UPDATE chapters SET rev=rev+1, accepted_plan_sig=NULL, accepted_job_id=NULL WHERE book=? AND id IN (${marks})`,
        current.book, ...affectedOtherChapterIds,
      )
      invalidateDesiredAudio({ chapterIds: affectedOtherChapterIds, modes: affectsOtherReading ? ['reading', 'multi'] : ['multi'], bumpChapterRev: false })
    }
  }

  if (typeof expectedFinalRolesDigest === 'string' && expectedFinalRolesDigest) {
    const persistedRoles = all('SELECT id,name,gender,age,voices,meta FROM roles WHERE book=? ORDER BY rowid', current.book)
      .map(r => ({ ...r, voices: parse(r.voices) ?? {}, meta: parse(r.meta) }))
    const scopeSet = Array.isArray(usedRoleIds) && usedRoleIds.length ? new Set(usedRoleIds) : null
    const actualFinalDigest = computeFinalTargetStateDigest({
      roles: persistedRoles,
      editorial: finalEditorialForDigest,
      usedRoleIds: scopeSet,
    })
    if (actualFinalDigest !== expectedFinalRolesDigest) {
      throw fault('VERSION_CONFLICT', { reason: 'target_state_mismatch' })
    }
  }

  const clearedKeys = all('SELECT key FROM audio WHERE chapter=? ORDER BY key ASC', chapter).map(r => r.key)
  const clearedTakesCount = get('SELECT count(*) total FROM audio_takes WHERE chapter=?', chapter)?.total ?? 0
  const prevClearedAt = resolveAudioClearedAt(livePlayback)
  const audioClearedAt = Math.max(Date.now(), prevClearedAt + 1)
  const nextPlayback = { audioClearedAt }
  if (Number.isFinite(livePlayback.rate)) nextPlayback.rate = livePlayback.rate
  if (Number.isFinite(livePlayback.volume)) nextPlayback.volume = livePlayback.volume
  if (nextBookmarkStart !== null) nextPlayback.bookmark = { start: nextBookmarkStart }

  const clearedRow = get(
    `UPDATE chapters SET rev=rev+1, playback=?, playback_rev=playback_rev+1,
      voice_dirty=0, accepted_plan_sig=NULL, accepted_job_id=NULL
     WHERE id=? AND rev=? AND playback_rev=?
     RETURNING rev, playback_rev AS playbackRev`,
    json(nextPlayback), chapter, workingRev, current.playback_rev,
  )
  if (!clearedRow) throw fault('PLAYBACK_CONFLICT', { chapter })

  run('DELETE FROM audio WHERE chapter=?', chapter)
  run('DELETE FROM audio_takes WHERE chapter=?', chapter)
  run('DELETE FROM chapter_mode_freshness WHERE chapter=?', chapter)
  run('DELETE FROM part_audio_index WHERE chapter=?', chapter)
  run("UPDATE chapter_script_versions SET audio_job_id=NULL WHERE chapter=? AND slot='previous'", chapter)

  const finalRev = clearedRow.rev
  const finalPlaybackRev = clearedRow.playbackRev
  const finalRolesRev = get('SELECT roles_rev FROM books WHERE id=?', current.book)?.roles_rev ?? current.rolesRev

  const cleanSpec = {
    ...job.spec,
    purpose: 'generate',
    reuse: false,
    retake: false,
    modeDirtyRev: 0,
    frozenRolesRev: Number.isSafeInteger(finalRolesRev) ? finalRolesRev : null,
  }
  delete cleanSpec.redoSalt
  const cleanTargetEngine = typeof cleanSpec.engine === 'string' && cleanSpec.engine.trim() ? cleanSpec.engine.trim() : null
  const cleanTargetMode = cleanSpec.mode === 'reading' ? 'reading' : 'multi'
  if (cleanTargetEngine) {
    run(
      `INSERT INTO chapter_mode_freshness(chapter, mode, target_engine, desired_plan_sig, dirty, dirty_rev)
       VALUES(?, ?, ?, NULL, 0, 0)
       ON CONFLICT(chapter, mode) DO UPDATE SET
         target_engine=excluded.target_engine,
         desired_plan_sig=NULL`,
      chapter, cleanTargetMode, cleanTargetEngine,
    )
  }
  const jobCreated = Math.max(Date.now(), audioClearedAt + 1)
  const priority = Number.isSafeInteger(job.priority) ? job.priority : 0
  const session = typeof job.session === 'string' && job.session ? job.session : null
  const insertedRow = get(
    `INSERT INTO jobs(id,chapter,rev,session,state,spec,progress,created,priority)
     VALUES(?,?,?,?,'queued',?,'{}',?,?) RETURNING *`,
    job.id, chapter, finalRev, session, json(cleanSpec), jobCreated, priority,
  )
  if (!insertedRow) throw fault('VERSION_CONFLICT')

  return {
    ok: true,
    chapter,
    jobId: insertedRow.id,
    job: unpack(insertedRow),
    rev: finalRev,
    rolesRev: finalRolesRev,
    playbackRev: finalPlaybackRev,
    audioClearedAt,
    adopted: adoptedInfo,
    clearedKeys,
    clearedAudioCount: clearedKeys.length,
    clearedTakesCount,
    autoCancelledPausedJobIds: guardResult.autoCancelledPausedJobIds,
    autoCancelledPausedCount: guardResult.autoCancelledPausedCount,
  }
}

function clearAudioScope({ chapter = null, book = null, expectedPlaybackRevByChapter = null, bookmarkStarts = null } = {}) {
  const hasChapter = typeof chapter === 'string' && chapter.length > 0
  const hasBook = typeof book === 'string' && book.length > 0
  if (hasChapter === hasBook) throw fault('INVALID_INPUT')
  const rows = hasChapter
    ? all('SELECT id, book, playback, playback_rev AS playbackRev FROM chapters WHERE id=?', chapter)
    : all('SELECT id, book, playback, playback_rev AS playbackRev FROM chapters WHERE book=?', book)
  if (hasChapter && !rows.length) throw fault('CHAPTER_NOT_FOUND')
  const expectedMap = expectedPlaybackRevByChapter && typeof expectedPlaybackRevByChapter === 'object' ? expectedPlaybackRevByChapter : null
  const overrideStarts = bookmarkStarts && typeof bookmarkStarts === 'object' ? bookmarkStarts : null
  if (expectedMap) {
    for (const ch of rows) {
      if (Object.hasOwn(expectedMap, ch.id) && Number.isSafeInteger(expectedMap[ch.id]) && ch.playbackRev !== expectedMap[ch.id]) {
        throw fault('PLAYBACK_CONFLICT', { chapter: ch.id, playbackRev: ch.playbackRev })
      }
    }
  }
  const clearedChapterIds = []
  const now = Date.now()
  for (const ch of rows) {
    const prev = parse(ch.playback) ?? {}
    const prevClearedAt = resolveAudioClearedAt(prev)
    const audioClearedAt = Math.max(now, prevClearedAt + 1)
    const nextPlayback = { audioClearedAt }
    if (Number.isFinite(prev.rate)) nextPlayback.rate = prev.rate
    if (Number.isFinite(prev.volume)) nextPlayback.volume = prev.volume
    const nextStart = overrideStarts && Object.hasOwn(overrideStarts, ch.id)
      ? (Number.isSafeInteger(overrideStarts[ch.id]) && overrideStarts[ch.id] >= 0 ? overrideStarts[ch.id] : null)
      : resolveBookmarkStart(prev.bookmark, ch.id)
    if (nextStart !== null) nextPlayback.bookmark = { start: nextStart }
    const updated = get(
      `UPDATE chapters SET rev=rev+1, playback=?, playback_rev=playback_rev+1,
        voice_dirty=0, accepted_plan_sig=NULL, accepted_job_id=NULL
       WHERE id=? AND playback_rev=? RETURNING id`,
      json(nextPlayback), ch.id, ch.playbackRev,
    )
    if (!updated) throw fault('PLAYBACK_CONFLICT', { chapter: ch.id })
    clearedChapterIds.push(ch.id)
  }
  if (clearedChapterIds.length) {
    const placeholders = clearedChapterIds.map(() => '?').join(',')
    run(`UPDATE jobs SET state='cancelled' WHERE chapter IN (${placeholders}) AND state IN ('queued','paused','running')`, ...clearedChapterIds)
    run(`DELETE FROM audio WHERE chapter IN (${placeholders})`, ...clearedChapterIds)
    run(`DELETE FROM audio_takes WHERE chapter IN (${placeholders})`, ...clearedChapterIds)
    run(`DELETE FROM chapter_mode_freshness WHERE chapter IN (${placeholders})`, ...clearedChapterIds)
  }
  return { ok: true, chapter: hasChapter ? chapter : null, book: hasBook ? book : null, clearedChapterIds }
}

function cachedModeJobs(args) {
  const chapterId = typeof args === 'string' ? args : args?.id
  if (typeof chapterId !== 'string' || !chapterId) throw fault('INVALID_INPUT')
  return findCachedModeJobs(chapterId)
}

function switchPlaybackMode({ id, mode, expectedRevision, jobId = null, position = null, switchId = null } = {}) {
  if (typeof id !== 'string' || !id || !['reading', 'multi'].includes(mode)) throw fault('INVALID_INPUT')
  const cached = findCachedModeJobs(id)
  const hit = cached[mode]
  if (!hit) return { ok: false, reason: 'miss' }
  if (jobId && jobId !== hit.jobId) return { ok: false, reason: 'miss' }
  const row = get('SELECT playback, playback_rev AS playbackRev FROM chapters WHERE id=?', id)
  if (!row) throw fault('CHAPTER_NOT_FOUND')
  if (Number.isSafeInteger(expectedRevision) && row.playbackRev !== expectedRevision) {
    throw fault('PLAYBACK_CONFLICT', { playbackRev: row.playbackRev })
  }
  const prev = parse(row.playback) ?? {}
  if (switchId) prev.switchId = switchId
  else delete prev.switchId
  const now = Date.now()
  const n = Number.isSafeInteger(position?.n) && position.n >= 0 ? position.n : (Number.isSafeInteger(prev.n) ? prev.n : 0)
  const offset = Number.isFinite(position?.offset) && position.offset >= 0 ? position.offset : (Number.isFinite(prev.offset) ? prev.offset : 0)
  const nextPlayback = {
    ...prev,
    job: hit.jobId,
    n,
    offset,
    at: now,
    modeSwitchedAt: now,
  }
  delete nextPlayback.pinnedJob
  delete nextPlayback.pinnedAt
  delete nextPlayback.pinMode
  if (Number.isSafeInteger(position?.start)) nextPlayback.start = position.start
  const updated = get('UPDATE chapters SET playback=?,playback_rev=playback_rev+1 WHERE id=? AND playback_rev=? RETURNING playback_rev AS playbackRev',
    json(nextPlayback), id, row.playbackRev)
  if (!updated) throw fault('PLAYBACK_CONFLICT')
  return { ok: true, jobId: hit.jobId, mode, engine: hit.engine, rev: hit.rev, playbackRev: updated.playbackRev, n, offset }
}

function staleAudio({ apply = false, skipBooks = [], onlyBook = null, listBooks = false, includeBreakdown = false, purgeHistoryVersions = false } = {}) {
  const skip = new Set(Array.isArray(skipBooks) ? skipBooks : [])
  const books = []
  const touchedChapters = new Set()
  const skippedChapters = new Set()
  let staleAudioBytes = 0
  let takesBytes = 0
  let chapters = 0
  let skipped = 0
  for (const chapter of all('SELECT DISTINCT c.id,c.book,c.rev,c.playback,c.accepted_job_id AS acceptedJobId FROM chapters c JOIN audio a ON a.chapter=c.id')) {
    if (onlyBook && chapter.book !== onlyBook) continue
    const current = new Set()
    // The revision being produced, the newest finished version at any revision,
    // and the version the listener pinned, bookmarked, or explicitly accepted.
    for (const job of all('SELECT progress FROM jobs WHERE chapter=? AND rev=?', chapter.id, chapter.rev)) {
      for (const key of partKeys(job.progress)) current.add(key)
    }
    const latest = get(`SELECT j.progress progress FROM jobs j WHERE ${completeAudioJobWhere} ORDER BY ${completeJobOrder} LIMIT 1`, chapter.id)
    for (const key of partKeys(latest?.progress)) current.add(key)
    const latestPartial = get(
      `SELECT j.progress progress FROM jobs j
       WHERE j.chapter=? AND json_extract(j.spec,'$.purpose')='generate' AND j.state='partial'
         AND EXISTS (SELECT 1 FROM json_each(j.progress,'$.parts') p
           JOIN audio a ON a.chapter=j.chapter AND a.key=json_extract(p.value,'$.key'))
       ORDER BY coalesce(j.completed_at, j.created) DESC, j.created DESC, j.rowid DESC LIMIT 1`,
      chapter.id,
    )
    for (const key of partKeys(latestPartial?.progress)) current.add(key)
    const playback = parse(chapter.playback)
    const prevVersionAudio = purgeHistoryVersions
      ? null
      : get("SELECT audio_job_id AS audioJobId FROM chapter_script_versions WHERE chapter=? AND slot='previous' AND audio_job_id IS NOT NULL", chapter.id)?.audioJobId
    const pinnedJobs = [...new Set([playback?.pinnedJob, playback?.job, playback?.bookmark?.job, chapter.acceptedJobId, prevVersionAudio].filter(id => typeof id === 'string' && id))]
    for (const pinned of pinnedJobs) {
      const job = get('SELECT progress FROM jobs WHERE id=? AND chapter=?', pinned, chapter.id)
      for (const key of partKeys(job?.progress)) current.add(key)
    }
    const cachedModes = findCachedModeJobs(chapter.id)
    for (const cachedId of [cachedModes.reading?.jobId, cachedModes.multi?.jobId]) {
      if (!cachedId) continue
      const cachedJob = get('SELECT progress FROM jobs WHERE id=? AND chapter=?', cachedId, chapter.id)
      for (const key of partKeys(cachedJob?.progress)) current.add(key)
    }
    if (!purgeHistoryVersions) {
      for (const completeRow of listCompleteAudioJobs({ chapter: chapter.id, limit: 5 })) {
        for (const key of partKeys(completeRow?.progress)) current.add(key)
      }
    }
    const stale = all('SELECT key,bytes FROM audio WHERE chapter=?', chapter.id).filter(row => !current.has(row.key))
    if (!stale.length) continue
    if (skip.has(chapter.book) || get("SELECT 1 one FROM jobs WHERE chapter=? AND state IN ('queued','running','paused')", chapter.id)) {
      skippedChapters.add(chapter.id)
      skipped++
      continue
    }
    if (listBooks) books.push(chapter.book)
    touchedChapters.add(chapter.id)
    chapters++
    for (const row of stale) {
      staleAudioBytes += row.bytes
      if (apply) run('DELETE FROM audio WHERE chapter=? AND key=?', chapter.id, row.key)
    }
  }
  for (const take of all('SELECT t.id,t.chapter,t.bytes,c.book FROM audio_takes t JOIN chapters c ON c.id=t.chapter')) {
    if (onlyBook && take.book !== onlyBook) continue
    if (skip.has(take.book) || get("SELECT 1 one FROM jobs WHERE chapter=? AND state IN ('queued','running','paused')", take.chapter)) {
      if (!skippedChapters.has(take.chapter)) { skippedChapters.add(take.chapter); skipped++ }
      continue
    }
    if (listBooks) books.push(take.book)
    if (!touchedChapters.has(take.chapter)) { touchedChapters.add(take.chapter); chapters++ }
    takesBytes += take.bytes
    if (apply) run('DELETE FROM audio_takes WHERE id=?', take.id)
  }
  const result = { bytes: staleAudioBytes + takesBytes, chapters, skipped }
  if (includeBreakdown) result.breakdown = { staleAudioBytes, takesBytes }
  if (listBooks) result.books = [...new Set(books)]
  return result
}

function listTakes({ chapter, key } = {}) {
  if (typeof chapter !== 'string' || !chapter || typeof key !== 'string' || !key) throw fault('INVALID_INPUT')
  const activeRow = get('SELECT rate,channels,bytes,codec,frames,trim_start AS trimStart,write_id AS writeId,engine FROM audio WHERE chapter=? AND key=?', chapter, key)
  const activeMarks = activeRow ? get('SELECT marks FROM audio_marks WHERE chapter=? AND key=?', chapter, key) : null
  const archiveRows = all('SELECT id,rate,channels,bytes,codec,frames,trim_start AS trimStart,write_id AS writeId,engine,marks,created FROM audio_takes WHERE chapter=? AND key=? ORDER BY created DESC, rowid DESC', chapter, key)
  return {
    active: activeRow ? {
      active: true,
      bytes: activeRow.bytes,
      codec: activeRow.codec,
      frames: activeRow.frames,
      rate: activeRow.rate,
      channels: activeRow.channels,
      trimStart: activeRow.trimStart,
      writeId: activeRow.writeId,
      engine: activeRow.engine ?? null,
      hasMarks: Boolean(activeMarks?.marks),
    } : null,
    takes: archiveRows.map(row => ({
      id: row.id,
      active: false,
      bytes: row.bytes,
      codec: row.codec,
      frames: row.frames,
      rate: row.rate,
      channels: row.channels,
      trimStart: row.trimStart,
      writeId: row.writeId,
      engine: row.engine ?? null,
      hasMarks: Boolean(row.marks),
      created: row.created,
    })),
  }
}

function takeCounts({ chapter } = {}) {
  if (typeof chapter !== 'string' || !chapter) throw fault('INVALID_INPUT')
  const rows = all('SELECT key, COUNT(*) AS count FROM audio_takes WHERE chapter=? GROUP BY key', chapter)
  const counts = {}
  for (const row of rows) counts[row.key] = row.count
  return counts
}

function writePartAudioIndex(chapter, key, partMeta, fallbackEngine = null) {
  if (!partMeta || typeof partMeta !== 'object') return
  const rawIds = Array.isArray(partMeta.partIds) && partMeta.partIds.length
    ? partMeta.partIds
    : (Number.isSafeInteger(partMeta.partId) ? [partMeta.partId] : [])
  const ids = [...new Set(rawIds.filter(id => Number.isSafeInteger(id) && id >= 0))]
  if (!ids.length) return
  const eng = typeof partMeta.engine === 'string' && partMeta.engine ? partMeta.engine : fallbackEngine
  const voiceId = typeof partMeta.voiceId === 'string' && partMeta.voiceId ? partMeta.voiceId : null
  const voiceName = typeof partMeta.voiceName === 'string' && partMeta.voiceName ? partMeta.voiceName : null
  const roleId = typeof partMeta.roleId === 'string' && partMeta.roleId ? partMeta.roleId : null
  const now = Date.now()
  for (const partId of ids) {
    run(`INSERT OR REPLACE INTO part_audio_index(chapter,part_id,key,engine,voice_id,voice_name,role_id,created)
      VALUES(?,?,?,?,?,?,?,?)`, chapter, partId, key, eng, voiceId, voiceName, roleId, now)
  }
}

function listPartAudioHistory({ chapter, partId, currentKey = null } = {}) {
  if (typeof chapter !== 'string' || !chapter || !Number.isSafeInteger(partId) || partId < 0) {
    throw fault('INVALID_INPUT')
  }
  const rows = all(`SELECT i.key, i.engine, i.voice_id AS voiceId, i.voice_name AS voiceName,
      i.role_id AS roleId, i.created, a.rate, a.channels, a.bytes, a.codec, a.frames
    FROM part_audio_index i
    JOIN audio a ON a.chapter=i.chapter AND a.key=i.key
    WHERE i.chapter=? AND i.part_id=?
    ORDER BY i.created DESC, i.rowid DESC`, chapter, partId)
  return rows.map(row => ({ ...row, current: Boolean(currentKey && row.key === currentKey) }))
}

function setChapterVoiceDirty({ chapterIds = null, book = null, dirty = true, modes = ['reading', 'multi'] } = {}) {
  const modeList = [...new Set((Array.isArray(modes) ? modes : [modes]).filter(m => m === 'reading' || m === 'multi'))]
  const targetModes = modeList.length ? modeList : ['reading', 'multi']
  let ids = []
  if (Array.isArray(chapterIds) && chapterIds.length) {
    ids = [...new Set(chapterIds.filter(id => typeof id === 'string' && id))]
  } else if (typeof book === 'string' && book) {
    ids = all('SELECT id FROM chapters WHERE book=? AND EXISTS(SELECT 1 FROM audio WHERE chapter=chapters.id)', book).map(r => r.id)
  }
  if (!ids.length) return { updated: 0 }
  if (dirty) {
    invalidateDesiredAudio({ chapterIds: ids, modes: targetModes, bumpChapterRev: false, alwaysMarkDirty: true })
    return { updated: ids.length }
  }
  const marks = ids.map(() => '?').join(',')
  const modeMarks = targetModes.map(() => '?').join(',')
  run(`UPDATE chapter_mode_freshness SET dirty=0, accepted_plan_sig=NULL, accepted_job_id=NULL WHERE chapter IN (${marks}) AND mode IN (${modeMarks})`, ...ids, ...targetModes)
  for (const cid of ids) syncChapterDirtyProjection(cid)
  return { updated: ids.length }
}

function markRoleRefreshDirty({ book, roleId, mode = 'multi' } = {}) {
  if (typeof book !== 'string' || !book || typeof roleId !== 'string' || !roleId) throw fault('INVALID_INPUT')
  const roleRow = get('SELECT name FROM roles WHERE book=? AND id=?', book, roleId)
  const roleName = roleRow?.name ?? (roleId === narrator.id ? narrator.name : roleId)
  const affectedChapterIds = roleId === narrator.id
    ? all('SELECT id FROM chapters WHERE book=?', book).map(r => r.id)
    : all("SELECT id FROM chapters WHERE book=? AND instr(ifnull(editorial,''), ?) > 0", book, '"roleId":' + JSON.stringify(roleId)).map(r => r.id)
  if (affectedChapterIds.length) {
    const targetMode = mode === 'reading' ? 'reading' : 'multi'
    let targetModes
    if (targetMode === 'reading') {
      targetModes = ['reading']
    } else if (roleId === narrator.id) {
      const bookRow = get('SELECT reading_voices AS readingVoices FROM books WHERE id=?', book)
      const readingVoices = sanitizeReadingVoices(parse(bookRow?.readingVoices))
      targetModes = readingVoices?.override?.voiceId ? ['multi'] : ['multi', 'reading']
    } else {
      targetModes = ['multi']
    }
    invalidateDesiredAudio({
      chapterIds: affectedChapterIds,
      modes: targetModes,
      bumpChapterRev: false,
      alwaysMarkDirty: true,
      desiredPlanSig: 'parts:force-refresh:' + randomUUID(),
    })
    const changedRoles = targetMode === 'multi' && roleId !== narrator.id ? new Set([roleId]) : null
    cancelVoicePausedJobs(affectedChapterIds, { book, mode: targetMode, excludeCastOnly: true, changedRoles })
  }
  return { affectedChapterIds, roleName }
}

function invalidateDesiredAudio({ book = null, chapterIds = null, modes = ['reading', 'multi'], bumpChapterRev = false, targetEngine = undefined, alwaysMarkDirty = false, desiredPlanSig = null } = {}) {
  const modeList = [...new Set((Array.isArray(modes) ? modes : [modes]).filter(m => m === 'reading' || m === 'multi'))]
  if (!modeList.length) return { updated: 0 }
  let ids = []
  if (Array.isArray(chapterIds)) {
    ids = [...new Set(chapterIds.filter(id => typeof id === 'string' && id))]
  } else if (typeof book === 'string' && book) {
    ids = all('SELECT id FROM chapters WHERE book=?', book).map(r => r.id)
  }
  if (!ids.length) return { updated: 0 }
  const marks = ids.map(() => '?').join(',')
  if (bumpChapterRev) {
    run(`UPDATE chapters SET rev=rev+1, voice_dirty=1, accepted_plan_sig=NULL, accepted_job_id=NULL WHERE id IN (${marks})`, ...ids)
  } else if (alwaysMarkDirty) {
    run(`UPDATE chapters SET voice_dirty=1, accepted_plan_sig=NULL, accepted_job_id=NULL WHERE id IN (${marks})`, ...ids)
  } else {
    run(`UPDATE chapters SET voice_dirty=1, accepted_plan_sig=NULL, accepted_job_id=NULL WHERE id IN (${marks}) AND EXISTS(SELECT 1 FROM audio WHERE chapter=chapters.id)`, ...ids)
  }
  const updateEngine = targetEngine !== undefined
  const cleanEngine = typeof targetEngine === 'string' && targetEngine.trim().length > 0 ? targetEngine.trim() : null
  const cleanDesiredSig = typeof desiredPlanSig === 'string' && desiredPlanSig.trim().length > 0 ? desiredPlanSig.trim() : null
  const upsert = db.prepare(`
    INSERT INTO chapter_mode_freshness(chapter, mode, target_engine, desired_plan_sig, dirty, dirty_rev, accepted_plan_sig, accepted_job_id)
    VALUES(?, ?, ?, ?, 1, 1, NULL, NULL)
    ON CONFLICT(chapter, mode) DO UPDATE SET
      target_engine=CASE WHEN ?=1 THEN excluded.target_engine ELSE chapter_mode_freshness.target_engine END,
      desired_plan_sig=excluded.desired_plan_sig,
      dirty=1,
      dirty_rev=chapter_mode_freshness.dirty_rev+1,
      accepted_plan_sig=NULL,
      accepted_job_id=NULL
  `)
  let updated = 0
  for (const cid of ids) {
    for (const mode of modeList) {
      updated += upsert.run(cid, mode, cleanEngine, cleanDesiredSig, updateEngine ? 1 : 0).changes
    }
  }
  return { updated, chapterIds: ids }
}

function chapterModeFreshness({ chapter, mode = null } = {}) {
  if (typeof chapter !== 'string' || !chapter) throw fault('INVALID_INPUT')
  if (mode === 'reading' || mode === 'multi') {
    const row = get('SELECT * FROM chapter_mode_freshness WHERE chapter=? AND mode=?', chapter, mode)
    return row ? { ...row, dirty: Boolean(row.dirty) } : null
  }
  return all('SELECT * FROM chapter_mode_freshness WHERE chapter=?', chapter).map(row => ({ ...row, dirty: Boolean(row.dirty) }))
}

function setChapterModeFreshness({ chapter, mode, targetEngine = undefined, desiredPlanSig = undefined } = {}) {
  if (typeof chapter !== 'string' || !chapter || !['reading', 'multi'].includes(mode)) throw fault('INVALID_INPUT')
  const cur = get('SELECT * FROM chapter_mode_freshness WHERE chapter=? AND mode=?', chapter, mode)
  const nextEngine = targetEngine === undefined ? (cur?.target_engine ?? null) : (typeof targetEngine === 'string' && targetEngine.trim() ? targetEngine.trim() : null)
  const nextDesired = desiredPlanSig === undefined ? (cur?.desired_plan_sig ?? null) : (typeof desiredPlanSig === 'string' && desiredPlanSig.trim() ? desiredPlanSig.trim() : null)
  run(`INSERT INTO chapter_mode_freshness(chapter, mode, target_engine, desired_plan_sig, dirty, dirty_rev)
    VALUES(?, ?, ?, ?, 0, 0)
    ON CONFLICT(chapter, mode) DO UPDATE SET
      target_engine=excluded.target_engine,
      desired_plan_sig=excluded.desired_plan_sig`, chapter, mode, nextEngine, nextDesired)
  return { ok: true, chapter, mode, targetEngine: nextEngine, desiredPlanSig: nextDesired }
}

function resolveAuthoritativeTargetEngine({ mode, readingVoices = null, freshness = null, bookDefaultEngine = null, settingsEngine = null } = {}) {
  if (mode === 'reading') {
    const overrideEngine = typeof readingVoices?.override?.engine === 'string' && readingVoices.override.engine.trim()
      ? readingVoices.override.engine.trim()
      : null
    if (overrideEngine) return overrideEngine
  }
  const freshEngine = typeof freshness?.target_engine === 'string' && freshness.target_engine.trim()
    ? freshness.target_engine.trim()
    : null
  if (freshEngine) return freshEngine
  const bookEngine = typeof bookDefaultEngine === 'string' && bookDefaultEngine.trim()
    ? bookDefaultEngine.trim()
    : null
  if (bookEngine) return bookEngine
  const cfgEngine = typeof settingsEngine === 'string' && settingsEngine.trim()
    ? settingsEngine.trim()
    : null
  return cfgEngine || 'edge'
}

function clearModeDirtyIfCurrent({ chapter, mode, engine, partsSig, expectedRev, expectedRolesRev = null, expectedDirtyRev } = {}) {
  if (
    typeof chapter !== 'string' || !chapter
    || !['reading', 'multi'].includes(mode)
    || typeof engine !== 'string' || !engine.trim()
    || typeof partsSig !== 'string' || !partsSig.trim()
    || !Number.isSafeInteger(expectedRev)
    || !Number.isSafeInteger(expectedDirtyRev)
  ) {
    throw fault('INVALID_INPUT')
  }
  const chap = get(
    `SELECT c.id, c.rev, b.roles_rev AS rolesRev, b.default_engine AS bookDefaultEngine, b.reading_voices AS readingVoices
     FROM chapters c JOIN books b ON b.id=c.book WHERE c.id=?`,
    chapter,
  )
  if (!chap) return { ok: false, stale: true }
  const freshness = get('SELECT * FROM chapter_mode_freshness WHERE chapter=? AND mode=?', chapter, mode)
  const currentDirtyRev = Number.isSafeInteger(freshness?.dirty_rev) ? freshness.dirty_rev : 0
  if (chap.rev !== expectedRev || currentDirtyRev !== expectedDirtyRev) {
    return { ok: false, stale: true }
  }
  if (mode === 'multi' && Number.isSafeInteger(expectedRolesRev) && chap.rolesRev !== expectedRolesRev) {
    return { ok: false, stale: true }
  }
  const cleanEngine = engine.trim()
  const cleanPartsSig = partsSig.trim()
  const authoritativeTargetEngine = resolveAuthoritativeTargetEngine({
    mode,
    readingVoices: sanitizeReadingVoices(parse(chap.readingVoices)),
    freshness,
    bookDefaultEngine: chap.bookDefaultEngine,
    settingsEngine: settings().values?.engine,
  })
  const desiredSig = typeof freshness?.desired_plan_sig === 'string' && freshness.desired_plan_sig.trim()
    ? freshness.desired_plan_sig.trim()
    : null
  if (cleanEngine !== authoritativeTargetEngine || (desiredSig && desiredSig.startsWith('parts:') && desiredSig !== cleanPartsSig)) {
    return { ok: false, targetMismatch: true, authoritativeTargetEngine }
  }
  run(
    `INSERT INTO chapter_mode_freshness(chapter, mode, target_engine, desired_plan_sig, dirty, dirty_rev, accepted_plan_sig, accepted_job_id)
     VALUES(?, ?, ?, ?, 0, 0, NULL, NULL)
     ON CONFLICT(chapter, mode) DO UPDATE SET
       target_engine=excluded.target_engine,
       desired_plan_sig=excluded.desired_plan_sig,
       dirty=0,
       accepted_plan_sig=NULL,
       accepted_job_id=NULL`,
    chapter, mode, cleanEngine, cleanPartsSig,
  )
  syncChapterDirtyProjection(chapter)
  return { ok: true, cleared: true }
}

function syncChapterDirtyProjection(chapterId) {
  const baselineWhere = buildCompleteBaselineWhere('j', {
    chapterExpr: 'c.id',
    modeExpr: 'f.mode',
    clearedAtExpr: "json_extract(c.playback,'$.audioClearedAt')",
    allowVoiceUpdateOnly: true,
  })
  const row = get(
    `SELECT EXISTS(
       SELECT 1 FROM chapter_mode_freshness f
       JOIN chapters c ON c.id=f.chapter
       WHERE f.chapter=? AND f.dirty=1
         AND EXISTS(SELECT 1 FROM jobs j WHERE ${baselineWhere})
     ) AS anyDirty`,
    chapterId,
  )
  if (!row?.anyDirty) {
    run('UPDATE chapters SET voice_dirty=0, accepted_plan_sig=NULL, accepted_job_id=NULL WHERE id=?', chapterId)
  } else {
    run('UPDATE chapters SET voice_dirty=1 WHERE id=?', chapterId)
  }
}

function completeJob({ id, progress, completedAt = Date.now() } = {}) {
  const job = get('SELECT id, chapter, rev, spec, created, completed_at FROM jobs WHERE id=?', id)
  if (!job) throw fault('JOB_NOT_FOUND')
  const chap = get(
    `SELECT c.id, c.book, c.rev, c.playback, b.roles_rev AS rolesRev, b.default_engine AS bookDefaultEngine, b.reading_voices AS readingVoices
     FROM chapters c JOIN books b ON b.id=c.book WHERE c.id=?`,
    job.chapter,
  )
  const clearedAt = resolveAudioClearedAt(parse(chap?.playback))
  const safeCompletedAt = Math.max(completedAt, clearedAt + 1)
  run('UPDATE jobs SET state=?,progress=?,completed_at=coalesce(completed_at,?) WHERE id=?', 'completed', json(progress), safeCompletedAt, id)
  const spec = parse(job.spec) ?? {}
  if (spec.purpose !== 'generate') return { ok: true }
  if (!chap) return { ok: true, clearedDirty: false }
  const readyKeys = new Set(all('SELECT key FROM audio WHERE chapter=?', job.chapter).map(r => r.key))
  const completedJobObj = {
    id,
    chapter: job.chapter,
    state: 'completed',
    spec,
    progress,
    created: job.created,
    completed_at: safeCompletedAt,
  }
  if (!isCompleteBaselineJob(completedJobObj, readyKeys, {
    chapterId: job.chapter,
    audioClearedAt: clearedAt,
    allowVoiceUpdateOnly: true,
  })) {
    return { ok: true, clearedDirty: false }
  }
  const mode = spec.mode === 'reading' ? 'reading' : 'multi'
  const hasModeDirtyRev = Number.isSafeInteger(spec.modeDirtyRev)
  const hasFrozenRolesRev = Number.isSafeInteger(spec.frozenRolesRev)
  const chapRevMatches = (mode === 'reading' && hasModeDirtyRev) || chap.rev === job.rev
  if (!chapRevMatches) return { ok: true, clearedDirty: false }
  const specEngine = typeof spec.engine === 'string' && spec.engine.trim() ? spec.engine.trim() : null
  const readingPartEngine = mode === 'reading' && Array.isArray(progress?.parts)
    ? (progress.parts.find(p => typeof p?.engine === 'string' && p.engine.trim())?.engine?.trim() ?? null)
    : null
  const engine = readingPartEngine || specEngine
  const completedPlanSig = computePlanSignature({ playableJobId: id, plannedParts: progress.parts })
  const completedPartsSig = computePartsContentSignature(progress.parts)
  const freshness = get('SELECT * FROM chapter_mode_freshness WHERE chapter=? AND mode=?', job.chapter, mode)
  const authoritativeTargetEngine = resolveAuthoritativeTargetEngine({
    mode,
    readingVoices: sanitizeReadingVoices(parse(chap.readingVoices)),
    freshness,
    bookDefaultEngine: chap.bookDefaultEngine,
    settingsEngine: settings().values?.engine,
  })
  const engineMatches = !engine || engine === authoritativeTargetEngine
  const revMatches = !hasModeDirtyRev || (freshness?.dirty_rev ?? 0) === spec.modeDirtyRev
  const rolesRevMatches = mode !== 'multi' || !hasFrozenRolesRev || chap.rolesRev === spec.frozenRolesRev
  const desiredSig = typeof freshness?.desired_plan_sig === 'string' && freshness.desired_plan_sig.trim()
    ? freshness.desired_plan_sig.trim()
    : null
  const desiredIsPartsSig = Boolean(desiredSig && desiredSig.startsWith('parts:'))
  let sigMatches
  if (hasModeDirtyRev) {
    sigMatches = !desiredIsPartsSig || desiredSig === completedPartsSig
  } else if (freshness?.dirty) {
    sigMatches = desiredIsPartsSig && desiredSig === completedPartsSig
  } else {
    sigMatches = !desiredSig || (desiredIsPartsSig ? desiredSig === completedPartsSig : desiredSig === completedPlanSig)
  }
  const canClear = Boolean(engineMatches && revMatches && rolesRevMatches && sigMatches)
  if (canClear) {
    run(`INSERT INTO chapter_mode_freshness(chapter, mode, target_engine, desired_plan_sig, completed_plan_sig, completed_job_id, dirty, dirty_rev, accepted_plan_sig, accepted_job_id)
      VALUES(?, ?, ?, ?, ?, ?, 0, 0, NULL, NULL)
      ON CONFLICT(chapter, mode) DO UPDATE SET
        target_engine=coalesce(excluded.target_engine, chapter_mode_freshness.target_engine),
        desired_plan_sig=excluded.desired_plan_sig,
        completed_plan_sig=excluded.completed_plan_sig,
        completed_job_id=excluded.completed_job_id,
        dirty=0,
        accepted_plan_sig=NULL,
        accepted_job_id=NULL`,
    job.chapter, mode, engine, completedPartsSig, completedPlanSig, id)
    syncChapterDirtyProjection(job.chapter)
  }
  return { ok: true, clearedDirty: canClear }
}

function acceptChapterAudio({ chapter, planSig = null, playableJobId = null, mode = null } = {}) {
  if (typeof chapter !== 'string' || !chapter) throw fault('INVALID_INPUT')
  const row = get('SELECT id FROM chapters WHERE id=?', chapter)
  if (!row) throw fault('CHAPTER_NOT_FOUND')
  const nextSig = typeof planSig === 'string' && planSig.trim() ? planSig.trim() : null
  const nextJob = nextSig && typeof playableJobId === 'string' && playableJobId.trim() ? playableJobId.trim() : null
  const targetMode = mode === 'reading' || mode === 'multi'
    ? mode
    : (nextJob ? get("SELECT json_extract(spec,'$.mode') AS mode FROM jobs WHERE id=?", nextJob)?.mode : null)
  if (targetMode === 'reading' || targetMode === 'multi') {
    run(`INSERT INTO chapter_mode_freshness(chapter, mode, dirty, dirty_rev, accepted_plan_sig, accepted_job_id)
      VALUES(?, ?, 0, 0, ?, ?)
      ON CONFLICT(chapter, mode) DO UPDATE SET
        accepted_plan_sig=excluded.accepted_plan_sig,
        accepted_job_id=excluded.accepted_job_id`, chapter, targetMode, nextSig, nextJob)
    if (nextSig) {
      run('UPDATE chapters SET accepted_plan_sig=?, accepted_job_id=? WHERE id=?', nextSig, nextJob, chapter)
    } else {
      const otherAccepted = get('SELECT accepted_plan_sig AS sig, accepted_job_id AS jobId FROM chapter_mode_freshness WHERE chapter=? AND accepted_plan_sig IS NOT NULL LIMIT 1', chapter)
      run('UPDATE chapters SET accepted_plan_sig=?, accepted_job_id=? WHERE id=?', otherAccepted?.sig ?? null, otherAccepted?.jobId ?? null, chapter)
    }
  } else {
    run('UPDATE chapters SET accepted_plan_sig=?, accepted_job_id=? WHERE id=?', nextSig, nextJob, chapter)
  }
  return { ok: true, acceptedPlanSig: nextSig, acceptedJobId: nextJob }
}

function applyCachedCompletedJob({ chapter, rev, jobId, spec, progress, expectedDirtyRev = null, expectedRolesRev = null } = {}) {
  if (typeof chapter !== 'string' || !chapter || typeof jobId !== 'string' || !jobId) throw fault('INVALID_INPUT')
  const chap = get(
    `SELECT c.rev, c.playback, b.roles_rev AS rolesRev, b.default_engine AS bookDefaultEngine, b.reading_voices AS readingVoices
     FROM chapters c JOIN books b ON b.id=c.book WHERE c.id=?`,
    chapter,
  )
  if (!chap || chap.rev !== rev) throw fault('VERSION_CONFLICT')
  const mode = spec?.mode === 'reading' ? 'reading' : 'multi'
  const parts = Array.isArray(progress?.parts) ? progress.parts : []
  const specEngine = typeof spec?.engine === 'string' && spec.engine.trim() ? spec.engine.trim() : null
  const effectiveEngine = mode === 'reading'
    ? (parts.find(p => typeof p?.engine === 'string' && p.engine.trim())?.engine?.trim() || specEngine)
    : specEngine
  const freshness = get('SELECT * FROM chapter_mode_freshness WHERE chapter=? AND mode=?', chapter, mode)
  const currentDirtyRev = Number.isSafeInteger(freshness?.dirty_rev) ? freshness.dirty_rev : 0
  if (Number.isSafeInteger(expectedDirtyRev) && currentDirtyRev !== expectedDirtyRev) {
    throw fault('VERSION_CONFLICT')
  }
  if (mode === 'multi' && Number.isSafeInteger(expectedRolesRev) && chap.rolesRev !== expectedRolesRev) {
    throw fault('VERSION_CONFLICT')
  }
  const authoritativeTargetEngine = resolveAuthoritativeTargetEngine({
    mode,
    readingVoices: sanitizeReadingVoices(parse(chap.readingVoices)),
    freshness,
    bookDefaultEngine: chap.bookDefaultEngine,
    settingsEngine: settings().values?.engine,
  })
  if (effectiveEngine && effectiveEngine !== authoritativeTargetEngine) {
    throw fault('VERSION_CONFLICT', { reason: 'target_engine_mismatch', authoritativeTargetEngine })
  }
  const completedPlanSig = parts.length ? computePlanSignature({ playableJobId: jobId, plannedParts: parts }) : null
  const completedPartsSig = parts.length ? computePartsContentSignature(parts) : null
  const desiredSig = typeof freshness?.desired_plan_sig === 'string' && freshness.desired_plan_sig.trim()
    ? freshness.desired_plan_sig.trim()
    : null
  const isStrictDesiredTarget = Boolean(
    freshness?.dirty
    && desiredSig
    && desiredSig.startsWith('parts:')
    && !desiredSig.startsWith('parts:force-refresh:'),
  )
  if (isStrictDesiredTarget && desiredSig !== completedPartsSig) {
    throw fault('VERSION_CONFLICT', { reason: 'desired_plan_sig_mismatch' })
  }
  const prevPlayback = parse(chap.playback)
  const switchedAt = Number(prevPlayback?.modeSwitchedAt)
  const clearedAt = resolveAudioClearedAt(prevPlayback)
  const now = Math.max(Date.now(), Number.isFinite(switchedAt) ? switchedAt + 1 : 0, clearedAt + 1)
  run(`INSERT INTO jobs(id,chapter,rev,session,state,spec,progress,created,completed_at,priority)
    VALUES(?,?,?,NULL,'completed',?,?,?,?,0)`,
  jobId, chapter, rev, json(spec), json(progress), now, now)
  run(`INSERT INTO chapter_mode_freshness(chapter, mode, target_engine, desired_plan_sig, completed_plan_sig, completed_job_id, dirty, dirty_rev, accepted_plan_sig, accepted_job_id)
    VALUES(?, ?, ?, ?, ?, ?, 0, 0, NULL, NULL)
    ON CONFLICT(chapter, mode) DO UPDATE SET
      target_engine=coalesce(excluded.target_engine, chapter_mode_freshness.target_engine),
      desired_plan_sig=excluded.desired_plan_sig,
      completed_plan_sig=excluded.completed_plan_sig,
      completed_job_id=excluded.completed_job_id,
      dirty=0,
      accepted_plan_sig=NULL,
      accepted_job_id=NULL`,
  chapter, mode, effectiveEngine ?? authoritativeTargetEngine, completedPartsSig, completedPlanSig, jobId)
  syncChapterDirtyProjection(chapter)
  return { ok: true, jobId, rev }
}

function syncLaivoxVoiceRevisions({ account = 'default', revisions = {} } = {}) {
  const scope = typeof account === 'string' && account.trim() ? account.trim() : 'default'
  const metaKey = 'laivox_voice_revisions:' + scope
  const incoming = {}
  if (revisions && typeof revisions === 'object') {
    for (const [id, rev] of Object.entries(revisions)) {
      if (typeof id === 'string' && id && typeof rev === 'string' && rev) incoming[id] = rev
    }
  }
  const existingRow = get('SELECT value FROM audit_meta WHERE name=?', metaKey)
  let previous = {}
  if (existingRow?.value) {
    try {
      const parsed = JSON.parse(existingRow.value)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) previous = parsed
    } catch { previous = {} }
  }
  const changedVoiceIds = []
  for (const [id, rev] of Object.entries(incoming)) {
    if (previous[id] && previous[id] !== rev) changedVoiceIds.push(id)
  }
  const merged = { ...previous, ...incoming }
  run('INSERT INTO audit_meta(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value',
    metaKey, json(merged))
  if (!changedVoiceIds.length) return { changedVoiceIds: [], dirtyChapters: 0 }

  const changedSet = new Set(changedVoiceIds)
  let dirtyChapters = 0
  const affectedChapters = new Set()
  const readingAffected = new Set()
  const multiAffected = new Set()
  const voiceHitsChange = (voices) => {
    if (!voices || typeof voices !== 'object') return false
    if (voices.override?.engine === 'laivox' && changedSet.has(voices.override.voiceId)) return true
    if (typeof voices.laivox === 'string' && changedSet.has(voices.laivox)) return true
    if (voices.autoBindings && typeof voices.autoBindings === 'object') {
      for (const binding of Object.values(voices.autoBindings)) {
        if (binding?.confirmed === true && binding.engine === 'laivox' && changedSet.has(binding.voiceId)) return true
      }
    }
    return false
  }
  const booksWithAudio = all('SELECT DISTINCT c.book, b.reading_voices AS readingVoices FROM chapters c JOIN books b ON b.id=c.book WHERE EXISTS(SELECT 1 FROM audio WHERE chapter=c.id)')
  for (const { book, readingVoices } of booksWithAudio) {
    const rVoices = parse(readingVoices) ?? {}
    if (voiceHitsChange(rVoices)) {
      for (const ch of all('SELECT id FROM chapters WHERE book=? AND EXISTS(SELECT 1 FROM audio WHERE chapter=chapters.id)', book)) {
        readingAffected.add(ch.id)
        affectedChapters.add(ch.id)
      }
    }
    const bookRoles = all('SELECT id, voices FROM roles WHERE book=?', book)
    const hitRoleIds = new Set()
    for (const role of bookRoles) {
      if (voiceHitsChange(parse(role.voices) ?? {})) hitRoleIds.add(role.id)
    }
    if (!hitRoleIds.size) continue
    if (hitRoleIds.has(narrator.id)) {
      for (const ch of all('SELECT id FROM chapters WHERE book=? AND EXISTS(SELECT 1 FROM audio WHERE chapter=chapters.id)', book)) {
        multiAffected.add(ch.id)
        affectedChapters.add(ch.id)
      }
      continue
    }
    const needles = [...hitRoleIds].map(id => '"roleId":' + JSON.stringify(id))
    const clause = needles.map(() => "instr(ifnull(editorial,''), ?) > 0").join(' OR ')
    const matched = all(`SELECT id FROM chapters WHERE book=? AND EXISTS(SELECT 1 FROM audio WHERE chapter=chapters.id) AND (${clause})`,
      book, ...needles)
    for (const ch of matched) {
      multiAffected.add(ch.id)
      affectedChapters.add(ch.id)
    }
  }
  // 同样检查全局默认旁白是否命中已变更的 revision
  const cfg = settings().values
  const defaultVoiceId = cfg?.laivoxNarratorDefault?.voiceId
  if (typeof defaultVoiceId === 'string' && changedSet.has(defaultVoiceId)) {
    const rows = all(`SELECT c.id FROM chapters c WHERE EXISTS(SELECT 1 FROM audio WHERE chapter=c.id)
      AND NOT EXISTS(SELECT 1 FROM roles r WHERE r.book=c.book AND r.id='narrator'
        AND (json_extract(r.voices,'$.override.voiceId') IS NOT NULL OR json_extract(r.voices,'$.laivox') IS NOT NULL))`)
    for (const row of rows) {
      multiAffected.add(row.id)
      affectedChapters.add(row.id)
    }
    const readingRows = all(`SELECT c.id, b.reading_voices AS readingVoices FROM chapters c JOIN books b ON b.id=c.book
      WHERE EXISTS(SELECT 1 FROM audio WHERE chapter=c.id)`)
    for (const row of readingRows) {
      const rv = parse(row.readingVoices) ?? {}
      const hasBound = Boolean(rv.override?.voiceId || (typeof rv.laivox === 'string' && rv.laivox) || readAutoBinding(rv, 'laivox'))
      if (!hasBound) {
        readingAffected.add(row.id)
        affectedChapters.add(row.id)
      }
    }
  }
  if (readingAffected.size) invalidateDesiredAudio({ chapterIds: [...readingAffected], modes: ['reading'] })
  if (multiAffected.size) invalidateDesiredAudio({ chapterIds: [...multiAffected], modes: ['multi'] })
  dirtyChapters = affectedChapters.size
  return { changedVoiceIds, dirtyChapters, affectedChapterIds: [...affectedChapters] }
}

function archiveAndPutAudio({ chapter, rev, key, audio, writeId = null, maxArchive = 3, partMeta = null } = {}) {
  const chap = get('SELECT rev FROM chapters WHERE id=?', chapter)
  if (!chap || chap.rev !== rev) throw fault('VERSION_CONFLICT')
  const codec = audio?.codec === 'mp3' || audio?.codec === 'wav' ? audio.codec : 'pcm'
  const payload = codec === 'pcm' ? audio?.data : (audio?.payload ?? audio?.data)
  if (!payload?.length || !Number.isInteger(audio?.rate) || !Number.isInteger(audio?.channels)) throw fault('INVALID_INPUT')
  const frames = Number.isInteger(audio.frames) ? audio.frames : null
  const trimStart = Number.isInteger(audio.trimStart) ? audio.trimStart : null
  const engine = typeof audio.engine === 'string' && audio.engine ? audio.engine : null
  const newMarks = Array.isArray(audio.marks) && audio.marks.length ? json(audio.marks) : null
  const oldAudio = get('SELECT rate,channels,bytes,pcm,codec,frames,trim_start AS trimStart,write_id AS writeId,engine FROM audio WHERE chapter=? AND key=?', chapter, key)
  const oldMarks = oldAudio ? get('SELECT marks FROM audio_marks WHERE chapter=? AND key=?', chapter, key) : null
  const usageNow = () => get('SELECT used FROM audio_usage').used

  if (!oldAudio) {
    if (usageNow() + payload.length > audioLimit) throw fault('AUDIO_LIMIT')
    run('INSERT INTO audio(chapter,key,rate,channels,bytes,pcm,codec,frames,trim_start,write_id,engine) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      chapter, key, audio.rate, audio.channels, payload.length, payload, codec, frames, trimStart, writeId, engine)
    if (newMarks) run('INSERT OR IGNORE INTO audio_marks(chapter,key,marks) VALUES(?,?,?)', chapter, key, newMarks)
    writePartAudioIndex(chapter, key, partMeta, engine)
    return listTakes({ chapter, key })
  }

  const archived = all('SELECT id,bytes FROM audio_takes WHERE chapter=? AND key=? ORDER BY created ASC, rowid ASC', chapter, key)
  while (archived.length > Math.max(0, maxArchive - 1)) {
    const oldest = archived.shift()
    run('DELETE FROM audio_takes WHERE id=?', oldest.id)
  }
  while (archived.length > 0 && usageNow() + payload.length > audioLimit) {
    const oldest = archived.shift()
    run('DELETE FROM audio_takes WHERE id=?', oldest.id)
  }

  if (usageNow() + payload.length <= audioLimit) {
    run('INSERT INTO audio_takes(id,chapter,key,rate,channels,bytes,pcm,codec,frames,trim_start,write_id,engine,marks,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      randomUUID(), chapter, key, oldAudio.rate, oldAudio.channels, oldAudio.bytes, oldAudio.pcm, oldAudio.codec || 'pcm',
      oldAudio.frames ?? null, oldAudio.trimStart ?? null, oldAudio.writeId ?? null, oldAudio.engine ?? null, oldMarks?.marks ?? null, Date.now())
  } else if (usageNow() - oldAudio.bytes + payload.length > audioLimit) {
    throw fault('AUDIO_LIMIT')
  }

  run('DELETE FROM audio WHERE chapter=? AND key=?', chapter, key)
  run('INSERT INTO audio(chapter,key,rate,channels,bytes,pcm,codec,frames,trim_start,write_id,engine) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    chapter, key, audio.rate, audio.channels, payload.length, payload, codec, frames, trimStart, writeId, engine)
  if (newMarks) run('INSERT OR IGNORE INTO audio_marks(chapter,key,marks) VALUES(?,?,?)', chapter, key, newMarks)
  writePartAudioIndex(chapter, key, partMeta, engine)
  return listTakes({ chapter, key })
}

function activateTake({ chapter, key, takeId, expectedRev, maxArchive = 3 } = {}) {
  const chap = get('SELECT rev FROM chapters WHERE id=?', chapter)
  if (!chap || chap.rev !== expectedRev) throw fault('VERSION_CONFLICT')
  if (get("SELECT 1 one FROM jobs WHERE chapter=? AND state='running' AND json_extract(spec,'$.retake')=1", chapter)) {
    throw fault('TASKS_BLOCK_SAVE')
  }
  const target = get('SELECT id,rate,channels,bytes,pcm,codec,frames,trim_start AS trimStart,write_id AS writeId,engine,marks FROM audio_takes WHERE id=? AND chapter=? AND key=?',
    takeId, chapter, key)
  if (!target) throw fault('TAKE_NOT_FOUND')
  const oldAudio = get('SELECT rate,channels,bytes,pcm,codec,frames,trim_start AS trimStart,write_id AS writeId,engine FROM audio WHERE chapter=? AND key=?', chapter, key)
  const oldMarks = oldAudio ? get('SELECT marks FROM audio_marks WHERE chapter=? AND key=?', chapter, key) : null

  run('DELETE FROM audio_takes WHERE id=?', target.id)
  if (oldAudio) {
    const archived = all('SELECT id FROM audio_takes WHERE chapter=? AND key=? ORDER BY created ASC, rowid ASC', chapter, key)
    while (archived.length > Math.max(0, maxArchive - 1)) {
      const oldest = archived.shift()
      run('DELETE FROM audio_takes WHERE id=?', oldest.id)
    }
    run('INSERT INTO audio_takes(id,chapter,key,rate,channels,bytes,pcm,codec,frames,trim_start,write_id,engine,marks,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      randomUUID(), chapter, key, oldAudio.rate, oldAudio.channels, oldAudio.bytes, oldAudio.pcm, oldAudio.codec || 'pcm',
      oldAudio.frames ?? null, oldAudio.trimStart ?? null, oldAudio.writeId ?? null, oldAudio.engine ?? null, oldMarks?.marks ?? null, Date.now())
    run('DELETE FROM audio WHERE chapter=? AND key=?', chapter, key)
  }
  if (get('SELECT used FROM audio_usage').used + target.bytes > audioLimit) throw fault('AUDIO_LIMIT')
  run('INSERT INTO audio(chapter,key,rate,channels,bytes,pcm,codec,frames,trim_start,write_id,engine) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    chapter, key, target.rate, target.channels, target.bytes, target.pcm, target.codec || 'pcm',
    target.frames ?? null, target.trimStart ?? null, target.writeId ?? null, target.engine ?? null)
  if (target.marks) run('INSERT OR IGNORE INTO audio_marks(chapter,key,marks) VALUES(?,?,?)', chapter, key, target.marks)
  return listTakes({ chapter, key })
}

function deleteTake({ chapter, key, takeId } = {}) {
  const { changes } = run('DELETE FROM audio_takes WHERE id=? AND chapter=? AND key=?', takeId, chapter, key)
  if (!changes) throw fault('TAKE_NOT_FOUND')
  return listTakes({ chapter, key })
}

function quickTakeProjection(row) {
  return {
    id: row.id,
    text: row.text,
    engine: row.engine,
    voiceId: row.voiceId,
    emotion: row.emotion,
    intensity: row.intensity,
    instruct: row.instruct,
    rate: row.rate,
    channels: row.channels,
    bytes: row.bytes,
    codec: row.codec,
    frames: row.frames,
    duration: row.duration,
    pinned: Boolean(row.pinned),
    created: row.created,
  }
}

function listQuickTakes({ offset = 0, limit = 40 } = {}) {
  const cap = Math.min(100, Math.max(1, Number.isSafeInteger(limit) ? limit : 40))
  const off = Math.max(0, Number.isSafeInteger(offset) ? offset : 0)
  const rows = all(`SELECT id,text,engine,voice_id AS voiceId,emotion,intensity,instruct,rate,channels,bytes,codec,frames,duration,pinned,created
    FROM quick_takes ORDER BY pinned DESC, created DESC, rowid DESC LIMIT ? OFFSET ?`, cap, off)
  const total = get('SELECT count(*) total FROM quick_takes')?.total ?? 0
  return { items: rows.map(quickTakeProjection), total }
}

function saveQuickTake(args = {}) {
  const entry = args.entry ?? args
  const maxCount = Number.isSafeInteger(args.maxCount) ? args.maxCount : (Number.isSafeInteger(args.options?.maxCount) ? args.options.maxCount : 100)
  const codec = entry.codec === 'mp3' || entry.codec === 'wav' ? entry.codec : 'pcm'
  const payload = codec === 'pcm' ? entry.data : (entry.payload ?? entry.data)
  if (!payload?.length || !Number.isInteger(entry.rate) || !Number.isInteger(entry.channels) ||
      typeof entry.text !== 'string' || !entry.text.trim() ||
      typeof entry.engine !== 'string' || !entry.engine ||
      typeof entry.voiceId !== 'string' || !entry.voiceId) throw fault('INVALID_INPUT')
  const frames = Number.isInteger(entry.frames) ? entry.frames : null
  const duration = Number.isFinite(entry.duration) && entry.duration >= 0
    ? entry.duration
    : (frames != null ? frames / entry.rate : payload.length / (entry.rate * entry.channels * 2))
  const pinned = entry.pinned ? 1 : 0
  const evictable = () => all(`SELECT id,bytes,engine FROM quick_takes WHERE pinned=0
    ORDER BY CASE WHEN engine='edge' THEN 0 ELSE 1 END, created ASC, rowid ASC`)
  const countNow = () => get('SELECT count(*) total FROM quick_takes')?.total ?? 0
  const usageNow = () => get('SELECT used FROM audio_usage').used

  const pool = evictable()
  while (countNow() >= maxCount) {
    const candidate = pool.shift()
    if (!candidate) throw fault('QUICK_TAKES_FULL')
    if (candidate.engine !== 'edge') throw fault('QUICK_TAKES_FULL')
    run('DELETE FROM quick_takes WHERE id=?', candidate.id)
  }
  while (usageNow() + payload.length > audioLimit) {
    const candidate = pool.shift()
    if (!candidate || candidate.engine !== 'edge') throw fault('AUDIO_LIMIT')
    run('DELETE FROM quick_takes WHERE id=?', candidate.id)
  }

  const id = typeof entry.id === 'string' && entry.id ? entry.id : randomUUID()
  const created = Number.isSafeInteger(entry.created) ? entry.created : Date.now()
  run(`INSERT INTO quick_takes(id,text,engine,voice_id,emotion,intensity,instruct,rate,channels,bytes,pcm,codec,frames,duration,pinned,created)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, entry.text, entry.engine, entry.voiceId, entry.emotion ?? 'neutral', entry.intensity ?? 0,
    entry.instruct ?? '', entry.rate, entry.channels, payload.length, payload, codec, frames, duration, pinned, created)
  if (entry.operationId) {
    const grant = operationGrant({ id: entry.operationId })
    if (!grant || grant.purpose !== 'quick') throw fault('OPERATION_NOT_FOUND')
    updateOperationState({ operationId: entry.operationId, state: 'completed', progress: { requestId: grant.progress?.requestId ?? null, taskId: grant.progress?.taskId ?? null, takeId: id } })
  }
  return quickTakeProjection(get(`SELECT id,text,engine,voice_id AS voiceId,emotion,intensity,instruct,rate,channels,bytes,codec,frames,duration,pinned,created
    FROM quick_takes WHERE id=?`, id))
}

function pinQuickTake({ id, pinned = true } = {}) {
  if (typeof id !== 'string' || !id) throw fault('INVALID_INPUT')
  const { changes } = run('UPDATE quick_takes SET pinned=? WHERE id=?', pinned ? 1 : 0, id)
  if (!changes) throw fault('QUICK_TAKE_NOT_FOUND')
  return quickTakeProjection(get(`SELECT id,text,engine,voice_id AS voiceId,emotion,intensity,instruct,rate,channels,bytes,codec,frames,duration,pinned,created
    FROM quick_takes WHERE id=?`, id))
}

function deleteQuickTake({ id } = {}) {
  if (typeof id !== 'string' || !id) throw fault('INVALID_INPUT')
  const { changes } = run('DELETE FROM quick_takes WHERE id=?', id)
  if (!changes) throw fault('QUICK_TAKE_NOT_FOUND')
  return { id, deleted: true }
}

function promoteQuickTake({ id, book = null, bookTitle = '', chapterTitle = '' } = {}) {
  if (typeof id !== 'string' || !id) throw fault('INVALID_INPUT')
  const item = get('SELECT * FROM quick_takes WHERE id=?', id)
  if (!item) throw fault('QUICK_TAKE_NOT_FOUND')
  const now = Date.now()
  let targetBook = typeof book === 'string' && book.trim() ? book.trim() : null
  if (targetBook) {
    const existingBook = get('SELECT id FROM books WHERE id=?', targetBook)
    if (!existingBook) throw fault('BOOK_NOT_FOUND')
    if (get('SELECT 1 FROM chat_readings WHERE book=?', targetBook)) throw fault('INVALID_INPUT')
    if ((get('SELECT count(*) total FROM chapters WHERE book=?', targetBook)?.total ?? 0) >= 5000) {
      throw fault('IMPORT_TOO_MANY_CHAPTERS')
    }
  } else {
    targetBook = randomUUID()
    const bTitle = titleOf(bookTitle, firstTitle(item.text))
    const defEngine = typeof settings().values?.engine === 'string' && settings().values.engine.trim() ? settings().values.engine.trim() : 'edge'
    run('INSERT INTO books(id,title,fingerprint,created,voice_rule,default_engine,editorial_provider) VALUES(?,?,NULL,?,?,?,NULL)', targetBook, bTitle, now, VOICE_RULE_LATEST, defEngine)
  }

  const chapterId = randomUUID()
  const cTitle = titleOf(chapterTitle, firstTitle(item.text))
  const text = item.text
  const partKey = createHash('sha256').update(json([item.engine, item.voice_id, text, item.emotion, item.intensity, item.instruct, item.id])).digest('hex')
  const jobId = randomUUID()
  const spec = { engine: item.engine, purpose: 'generate', clean: false, cast: false, reuse: false, mode: 'reading' }
  const progress = {
    stage: 'completed',
    parts: [{
      id: 0,
      start: 0,
      end: text.length,
      line: 0,
      text,
      roleId: narrator.id,
      emotion: item.emotion,
      intensity: item.intensity,
      ...(item.instruct ? { instruct: item.instruct } : {}),
      voiceId: item.voice_id,
      key: partKey,
      engine: item.engine,
    }],
  }

  run(`INSERT INTO chapters(id,book,ordinal,title,text,characters)
    VALUES(?,?,(SELECT coalesce(max(ordinal),0)+1 FROM chapters WHERE book=?),?,?,length(?))`,
    chapterId, targetBook, targetBook, cTitle, text, text)
  if (get('SELECT used FROM audio_usage').used + item.bytes > audioLimit) throw fault('AUDIO_LIMIT')
  run("INSERT INTO jobs(id,chapter,rev,session,state,spec,progress,created,completed_at,priority) VALUES(?,?,1,NULL,'completed',?,?,?,?,0)",
    jobId, chapterId, json(spec), json(progress), now, now)
  run('INSERT INTO audio(chapter,key,rate,channels,bytes,pcm,codec,frames,trim_start,write_id,engine) VALUES(?,?,?,?,?,?,?,?,NULL,NULL,?)',
    chapterId, partKey, item.rate, item.channels, item.bytes, item.pcm, item.codec || 'pcm', item.frames ?? null, item.engine ?? null)
  return { book: targetBook, chapter: chapterId, job: jobId }
}

function markFingerprint(line) {
  if (!line || typeof line !== 'object') return ''
  return [line.start ?? '', line.end ?? '', line.source ?? line.content ?? ''].join('\u0001')
}

function chapterLines(chapterId) {
  const row = get('SELECT editorial FROM chapters WHERE id=?', chapterId)
  const editorial = parse(row?.editorial)
  return Array.isArray(editorial?.lines) ? editorial.lines : []
}

function listReviewMarks({ chapter } = {}) {
  if (typeof chapter !== 'string' || !chapter) throw fault('INVALID_INPUT')
  if (!get('SELECT id FROM chapters WHERE id=?', chapter)) throw fault('CHAPTER_NOT_FOUND')
  return {
    marks: all('SELECT line_id AS lineId,note,created,span_start AS start,span_end AS end,fingerprint,stale FROM review_marks WHERE chapter=? ORDER BY line_id ASC', chapter)
      .map(row => ({ ...row, stale: row.stale === 1 })),
  }
}

function toggleReviewMark({ chapter, lineId, marked, note } = {}) {
  if (typeof chapter !== 'string' || !chapter || !Number.isSafeInteger(lineId) || lineId < 0) throw fault('INVALID_INPUT')
  if (!get('SELECT id FROM chapters WHERE id=?', chapter)) throw fault('CHAPTER_NOT_FOUND')
  if (note !== undefined && (typeof note !== 'string' || [...note].length > 400)) throw fault('INVALID_INPUT')
  const existing = get('SELECT line_id FROM review_marks WHERE chapter=? AND line_id=?', chapter, lineId)
  const nextMarked = typeof marked === 'boolean' ? marked : !existing
  if (nextMarked) {
    const cleanNote = typeof note === 'string' ? note.trim() : ''
    const line = chapterLines(chapter).find(item => item?.id === lineId) ?? null
    const fingerprint = markFingerprint(line)
    if (existing) {
      if (note !== undefined) run('UPDATE review_marks SET note=?,span_start=?,span_end=?,fingerprint=?,stale=0 WHERE chapter=? AND line_id=?',
        cleanNote, line?.start ?? null, line?.end ?? null, fingerprint, chapter, lineId)
    } else {
      run('INSERT INTO review_marks(chapter,line_id,note,created,span_start,span_end,fingerprint,stale) VALUES(?,?,?,?,?,?,?,0)',
        chapter, lineId, cleanNote, Date.now(), line?.start ?? null, line?.end ?? null, fingerprint)
    }
  } else if (existing) {
    run('DELETE FROM review_marks WHERE chapter=? AND line_id=?', chapter, lineId)
  }
  return listReviewMarks({ chapter })
}

function remapReviewMarks(chapterId, editorial) {
  const lines = Array.isArray(editorial?.lines) ? editorial.lines : []
  const marks = all('SELECT line_id,note,created,fingerprint FROM review_marks WHERE chapter=?', chapterId)
  if (!marks.length) return
  run('DELETE FROM review_marks WHERE chapter=?', chapterId)
  const used = new Set()
  for (const mark of marks) {
    const fingerprint = typeof mark.fingerprint === 'string' ? mark.fingerprint : ''
    const matches = fingerprint
      ? lines.filter(line => markFingerprint(line) === fingerprint && !used.has(line.id))
      : []
    if (matches.length === 1) {
      const line = matches[0]
      used.add(line.id)
      run('INSERT INTO review_marks(chapter,line_id,note,created,span_start,span_end,fingerprint,stale) VALUES(?,?,?,?,?,?,?,0)',
        chapterId, line.id, mark.note, mark.created, line.start ?? null, line.end ?? null, fingerprint)
      continue
    }
    const sameId = lines.find(line => line?.id === mark.line_id)
    const sameText = sameId && fingerprint && markFingerprint(sameId) === fingerprint
    if (sameText && !used.has(sameId.id)) {
      used.add(sameId.id)
      run('INSERT INTO review_marks(chapter,line_id,note,created,span_start,span_end,fingerprint,stale) VALUES(?,?,?,?,?,?,?,0)',
        chapterId, sameId.id, mark.note, mark.created, sameId.start ?? null, sameId.end ?? null, fingerprint)
      continue
    }
    run('INSERT INTO review_marks(chapter,line_id,note,created,span_start,span_end,fingerprint,stale) VALUES(?,?,?,?,?,?,?,1)',
      chapterId, mark.line_id, mark.note, mark.created, null, null, fingerprint)
  }
}

// Add chapters to a book (or a new one) in one transaction. A chapter
// whose title and text equal one already in the book (or earlier in this call)
// is skipped. The caller validated titles and texts; ordinals follow the last.
function appendChapters({ book, bookTitle, chapters } = {}) {
  let id = book
  let title = bookTitle
  if (id) {
    const row = get('SELECT b.title,EXISTS(SELECT 1 FROM chat_readings WHERE book=b.id) snippet FROM books b WHERE b.id=?', id)
    if (!row) throw fault('BOOK_NOT_FOUND')
    if (row.snippet) throw fault('INVALID_INPUT')
    title = row.title
  } else {
    id = randomUUID()
    const defEngine = typeof settings().values?.engine === 'string' && settings().values.engine.trim() ? settings().values.engine.trim() : 'edge'
    run('INSERT INTO books(id,title,fingerprint,created,voice_rule,default_engine,editorial_provider) VALUES(?,?,?,?,?,?,NULL)', id, title, null, Date.now(), VOICE_RULE_LATEST, defEngine)
  }
  const digest = text => createHash('sha256').update(text).digest('hex')
  // Only chapters with the same title and length are read in full.
  const same = db.prepare('SELECT text FROM chapters WHERE book=? AND title=? AND characters=length(?)')
  const insert = db.prepare('INSERT INTO chapters(id,book,ordinal,title,text,characters) VALUES(?,?,coalesce((SELECT max(ordinal) FROM chapters WHERE book=?),0)+1,?,?,length(?))')
  const seen = new Set()
  const added = []
  let skipped = 0
  for (const chapter of chapters) {
    const key = chapter.title + '|' + digest(chapter.text)
    if (seen.has(key) || same.all(id, chapter.title, chapter.text).some(row => row.text === chapter.text)) { skipped++; continue }
    const total = get('SELECT count(*) total FROM chapters WHERE book=?', id)?.total ?? 0
    if (total >= 5000) throw fault('IMPORT_TOO_MANY_CHAPTERS')
    seen.add(key)
    const chapterId = randomUUID()
    insert.run(chapterId, id, id, chapter.title, chapter.text, chapter.text)
    added.push(chapterId)
  }
  return { book: id, bookTitle: title, added, skipped }
}

function renameBook({ book, title } = {}) {
  if (typeof book !== 'string' || !book) throw fault('INVALID_INPUT')
  const value = typeof title === 'string' ? title.trim() : ''
  if (!value || value.length > 180) throw fault('INVALID_INPUT')
  const { changes } = run('UPDATE books SET title=? WHERE id=?', value, book)
  if (!changes) throw fault('BOOK_NOT_FOUND')
  return { id: book, title: value }
}

function deleteBook({ book } = {}) {
  if (typeof book !== 'string' || !book) throw fault('INVALID_INPUT')
  if (!get('SELECT id FROM books WHERE id=?', book)) throw fault('BOOK_NOT_FOUND')
  // The route cancels active jobs first; this guard closes the window between
  // that cancellation and the delete (the command runs in one transaction).
  const active = get("SELECT count(*) total FROM jobs j JOIN chapters c ON c.id=j.chapter WHERE c.book=? AND j.state IN ('running','queued','paused')", book)?.total ?? 0
  if (active) throw fault('JOBS_ACTIVE', { book, total: active })
  const stats = bookStats(book)
  run('DELETE FROM published_imports WHERE id=?', book)
  const appended = all("SELECT id FROM operations WHERE kind='import-append' AND json_extract(result,'$.book')=?", book)
  for (const row of appended) {
    if (typeof row.id === 'string' && row.id.startsWith('import-target:')) {
      run('DELETE FROM published_imports WHERE id=?', row.id.slice('import-target:'.length))
    }
  }
  run("DELETE FROM operations WHERE kind='import-append' AND json_extract(result,'$.book')=?", book)
  run('DELETE FROM lexicon WHERE scope=?', 'book:' + book)
  run('DELETE FROM books WHERE id=?', book)
  return stats
}

function deleteSnippet({ book, now } = {}) {
  const snippet = get('SELECT touched FROM chat_readings WHERE book=?', book)
  if (!snippet) return null
  if (now !== undefined) {
    const before = retentionCutoff(settings().values.snippetRetention, now)
    if (before === null || snippet.touched >= before) return null
  }
  return deleteBook({ book })
}

function configureAudioLimit({ bytes } = {}) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw fault('INVALID_INPUT')
  audioLimit = bytes
  return { limit: audioLimit }
}

function space() {
  return { used: get('SELECT used FROM audio_usage')?.used ?? 0, limit: audioLimit }
}

function compact() {
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const before = statSync(workerData).size
  db.exec('VACUUM')
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  return { before, after: statSync(workerData).size }
}

// The worker handles one command at a time, so the idle check and the VACUUM
// cannot be split by a job claim.
function compactIfIdle() {
  const active = get("SELECT count(*) total FROM jobs WHERE state IN ('running','queued','paused')")?.total ?? 0
  if (active) throw fault('JOBS_ACTIVE')
  return compact()
}

function keyMeta() {
  return get('SELECT account,updated FROM key_meta WHERE id=1') ?? null
}

function setKeyMeta({ account } = {}) {
  if (typeof account !== 'string' || !account) throw fault('INVALID_INPUT')
  run(`INSERT INTO key_meta(id,account,updated) VALUES(1,?,?)
    ON CONFLICT(id) DO UPDATE SET account=excluded.account,updated=excluded.updated`, account, Date.now())
  return keyMeta()
}

function clearKeyMeta() {
  run('DELETE FROM key_meta WHERE id=1')
  return null
}

function sampleSeedState() {
  const seeded = Boolean(get('SELECT 1 hit FROM migrations WHERE id LIKE ? LIMIT 1', SAMPLE_MIGRATION_PREFIX + '%'))
  if (seeded) return { seeded: true, empty: false }
  const hasData = Boolean(get('SELECT 1 hit WHERE EXISTS(SELECT 1 FROM books) OR EXISTS(SELECT 1 FROM imports) OR EXISTS(SELECT 1 FROM published_imports)'))
  return { seeded: false, empty: !hasData }
}

function seedSamples({ packId, markOnly = false, books = [], now = Date.now() } = {}) {
  if (typeof packId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(packId)) throw fault('INVALID_INPUT')
  const state = sampleSeedState()
  if (state.seeded) return { status: 'already_seeded', books: 0 }
  if (!state.empty || markOnly === true) {
    run('INSERT OR IGNORE INTO migrations(id) VALUES(?)', SAMPLE_MIGRATION_PREFIX + packId)
    return { status: 'skipped_existing_library', books: 0 }
  }
  if (!Array.isArray(books) || !books.length || !Number.isSafeInteger(now)) throw fault('INVALID_INPUT')
  let totalBytes = 0
  for (const entry of books) {
    if (!entry?.book?.id || !entry?.chapter?.id || !entry?.job?.id || !Array.isArray(entry.audio) || !entry.audio.length) {
      throw fault('INVALID_INPUT')
    }
    for (const item of entry.audio) {
      const length = item?.payload?.byteLength ?? 0
      if (!length || !Number.isInteger(item.rate) || !Number.isInteger(item.channels)) throw fault('INVALID_INPUT')
      totalBytes += length
    }
  }
  const used = get('SELECT used FROM audio_usage')?.used ?? 0
  if (used + totalBytes > audioLimit) throw fault('AUDIO_LIMIT')

  for (let index = 0; index < books.length; index++) {
    const entry = books[index]
    const created = now - index
    const defEngine = typeof entry.book.defaultEngine === 'string' && entry.book.defaultEngine.trim()
      ? entry.book.defaultEngine.trim()
      : (typeof entry.job?.spec?.engine === 'string' && entry.job.spec.engine.trim()
        ? entry.job.spec.engine.trim()
        : (typeof settings().values?.engine === 'string' && settings().values.engine.trim() ? settings().values.engine.trim() : 'edge'))
    run('INSERT INTO books(id,title,fingerprint,created,roles_rev,voice_rule,default_engine,editorial_provider) VALUES(?,?,NULL,?,?,?,?,NULL)',
      entry.book.id, entry.book.title, created, entry.book.rolesRev ?? 0, entry.book.voiceRule, defEngine)
    for (const role of entry.roles ?? []) {
      run('INSERT INTO roles(book,id,name,gender,age,voices) VALUES(?,?,?,?,?,?)',
        entry.book.id, role.id, role.name, role.gender ?? '', role.age ?? '', json(role.voices ?? {}))
    }
    run('INSERT INTO chapters(id,book,ordinal,title,text,rev,editorial,playback,characters,playback_rev) VALUES(?,?,1,?,?,1,?,NULL,length(?),0)',
      entry.chapter.id, entry.book.id, entry.chapter.title, entry.chapter.text,
      entry.chapter.editorial ? json(entry.chapter.editorial) : null, entry.chapter.text)
    run("INSERT INTO jobs(id,chapter,rev,session,state,spec,progress,created,completed_at,priority) VALUES(?,?,1,NULL,'completed',?,?,?,?,0)",
      entry.job.id, entry.chapter.id, json(entry.job.spec), json(entry.job.progress), created, created)
    for (const item of entry.audio) {
      const codec = item.codec === 'mp3' || item.codec === 'wav' ? item.codec : 'pcm'
      run('INSERT INTO audio(chapter,key,rate,channels,bytes,pcm,codec,frames,trim_start,write_id) VALUES(?,?,?,?,?,?,?,?,?,NULL)',
        entry.chapter.id, item.key, item.rate, item.channels, item.payload.byteLength, item.payload, codec,
        Number.isInteger(item.frames) ? item.frames : null, Number.isInteger(item.trimStart) ? item.trimStart : null)
      if (Array.isArray(item.marks) && item.marks.length) {
        run('INSERT INTO audio_marks(chapter,key,marks) VALUES(?,?,?)', entry.chapter.id, item.key, json(item.marks))
      }
    }
  }
  run('INSERT INTO migrations(id) VALUES(?)', SAMPLE_MIGRATION_PREFIX + packId)
  return { status: 'seeded', books: books.length, bytes: totalBytes }
}

function applyRoles(book, patches) {
  const roles = new Map(all('SELECT id,name,gender,age,voices,meta FROM roles WHERE book=? ORDER BY rowid', book)
    .map(role => [role.id, { ...role, voices: parse(role.voices), meta: parse(role.meta) }]))
  const changed = new Map()
  const preservedEnginesByRole = new Map()
  const seen = new Set()
  // 'book' widens every chapter (gender, age, or the narrator, who is in all of
  // them). A set names the roles whose own voice changed or who were just
  // created: only chapters that quote them go stale. A rename is neither.
  let bookWide = false
  const affected = new Set()
  const changedRoleNames = []
  const seenRoleNames = new Set()
  const noteChangedName = (roleName) => {
    if (roleName && !seenRoleNames.has(roleName)) {
      seenRoleNames.add(roleName)
      changedRoleNames.push(roleName)
    }
  }
  const renamed = []
  for (const patch of patches) {
    if (seen.has(patch.id)) throw fault('INVALID_INPUT')
    seen.add(patch.id)
    const exists = roles.get(patch.id)
    const original = exists ?? (patch.id === narrator.id ? narrator : null)
    if ((original && patch.create) || (!original && !patch.create)) throw fault('VERSION_CONFLICT')
    if (patch.id === narrator.id && (patch.name !== undefined || patch.gender !== undefined || patch.age !== undefined)) throw fault('INVALID_INPUT')
    const name = patch.name === undefined ? original?.name : typeof patch.name === 'string' && patch.name.normalize('NFKC').trim()
    const gender = patch.gender === undefined ? original?.gender ?? '' : patch.gender
    const age = patch.age === undefined ? original?.age ?? '' : patch.age
    if (!name || name.length > 48 || !['female', 'male', ''].includes(gender) || !['', ...ROLE_AGES].includes(age)) throw fault('INVALID_INPUT')
    const voices = { ...original?.voices }
    for (const [engine, voice] of Object.entries(patch.voices ?? {})) {
      if (engine === 'autoBindings') {
        if (voice === null) {
          delete voices.autoBindings
        } else if (voice && typeof voice === 'object' && !Array.isArray(voice)) {
          const nextMap = { ...(sanitizeAutoBindings(voices.autoBindings) ?? {}) }
          for (const [ctxEng, entry] of Object.entries(voice)) {
            if (entry === null) delete nextMap[ctxEng]
            else {
              const cleaned = sanitizeAutoBindings({ [ctxEng]: entry })
              if (cleaned?.[ctxEng]) nextMap[ctxEng] = cleaned[ctxEng]
            }
          }
          if (Object.keys(nextMap).length) voices.autoBindings = nextMap
          else delete voices.autoBindings
        }
      } else if (engine === 'historyCandidates') {
        if (voice === null) delete voices.historyCandidates
        else {
          const cleaned = sanitizeHistoryCandidates(voice)
          if (cleaned) voices.historyCandidates = cleaned
          else delete voices.historyCandidates
        }
      } else if (voice) {
        voices[engine] = voice
      } else {
        delete voices[engine]
      }
    }
    let nextMeta = original?.meta ?? null
    if (patch.meta !== undefined) {
      if (patch.id === narrator.id) throw fault('INVALID_INPUT')
      if (patch.meta !== null && (typeof patch.meta !== 'object' || Array.isArray(patch.meta))) throw fault('INVALID_INPUT')
      nextMeta = sanitizeEditableMeta(original?.meta ?? null, patch.meta, name)
    } else if (patch.name !== undefined && Array.isArray(nextMeta?.aliases) && nextMeta.aliases.length) {
      const cleanedAliases = mergeAliases([], nextMeta.aliases, name)
      const updated = { ...nextMeta }
      if (cleanedAliases.length) updated.aliases = cleanedAliases
      else delete updated.aliases
      nextMeta = Object.keys(updated).length ? updated : null
    }
    if (Array.isArray(nextMeta?.aliases) && nextMeta.aliases.length) {
      for (const alias of nextMeta.aliases) {
        const aliasKey = roleNameKey(alias)
        if (!aliasKey) continue
        const hitsOther = aliasKey === roleNameKey(narrator.name) || [...roles.values()].some(candidate => {
          if (candidate.id === patch.id) return false
          if (roleNameKey(candidate.name) === aliasKey) return true
          return Array.isArray(candidate.meta?.aliases) && candidate.meta.aliases.some(item => roleNameKey(item) === aliasKey)
        })
        if (hitsOther) throw fault('ROLE_ALIAS_CONFLICT', { role: patch.id, alias })
      }
    }
    const next = { id: patch.id, name, gender, age, voices, meta: nextMeta }
    // The narrator constant and rows read before v11 have no age: compare as ''.
    const before = original && { id: original.id, name: original.name, gender: original.gender, age: original.age ?? '', voices: original.voices, meta: original.meta ?? null }
    const created = !exists && patch.id !== narrator.id
    if (json(next) !== json(before) || created) {
      changed.set(next.id, next)
      const stripLock = v => {
        if (!v || typeof v !== 'object') return {}
        const { locked: _locked, ...rest } = v
        return rest
      }
      const voicesChanged = json(stripLock(next.voices)) !== json(stripLock(before?.voices))
      const beforeOv = before?.voices?.override
      const nextOv = next.voices?.override
      if (
        !beforeOv
        && nextOv?.engine
        && nextOv?.voiceId
        && typeof before?.voices?.[nextOv.engine] === 'string'
        && before.voices[nextOv.engine] === nextOv.voiceId
        && !next.voices?.[nextOv.engine]
      ) {
        let engSet = preservedEnginesByRole.get(next.id)
        if (!engSet) {
          engSet = new Set()
          preservedEnginesByRole.set(next.id, engSet)
        }
        engSet.add(nextOv.engine)
      }
      const profileChanged = Boolean(before) && (next.gender !== before.gender || next.age !== before.age)
      const hasUnifiedOverride = Boolean(next.voices?.override?.voiceId)
      const hasConfirmedAuto = Boolean(next.voices?.autoBindings && Object.keys(next.voices.autoBindings).length > 0)
      if (before && patch.id !== narrator.id && next.name !== before.name && !voicesChanged && !profileChanged) {
        renamed.push({ id: next.id, from: before.name, to: next.name })
      }
      if (patch.id === narrator.id) {
        if (voicesChanged) {
          bookWide = true
          noteChangedName(next.name)
        }
      } else if (profileChanged) {
        // 非旁白改性别/年龄：已有手动 override 或已确认 autoBindings 时不影响有效音色，不误标脏
        if (!hasUnifiedOverride && !hasConfirmedAuto) {
          affected.add(patch.id)
          noteChangedName(next.name)
        }
      } else if (created || voicesChanged) {
        affected.add(patch.id)
        if (voicesChanged) noteChangedName(next.name)
      }
    }
    roles.set(next.id, next)
  }
  for (const role of changed.values()) {
    if (role.id !== narrator.id && role.name !== (get('SELECT name FROM roles WHERE book=? AND id=?', book, role.id)?.name)) {
      const key = roleNameKey(role.name)
      if (key === roleNameKey(narrator.name) || [...roles.values()].some(candidate => candidate.id !== role.id && roleNameKey(candidate.name) === key)) {
        throw fault('ROLE_NAME_EXISTS', { role: role.id })
      }
    }
    run(`INSERT INTO roles(book,id,name,gender,age,voices,meta) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(book,id) DO UPDATE SET name=excluded.name,gender=excluded.gender,age=excluded.age,voices=excluded.voices,meta=excluded.meta`,
    book, role.id, role.name, role.gender, role.age ?? '', json(role.voices), role.meta == null ? null : json(role.meta))
  }
  const scope = bookWide ? 'book' : affected.size ? { roles: affected } : 'none'
  return { roles: [...roles.values()], changed: changed.size > 0, scope, renamed, changedRoleNames, preservedEnginesByRole }
}

function saveProduction({ id, book, base, patch, newId, newBookId, legacy, allowUpgrade = false, allowCancelPaused = false, confirmedPausedJobIds = null, confirmedPausedJobs = null }) {
  if (!id) {
    if (typeof patch.text !== 'string') throw fault('INVALID_INPUT')
    const title = titleOf(patch.title, firstTitle(patch.text))
    const bookId = book ?? newBookId
    if (!book) {
      const defEngine = typeof settings().values?.engine === 'string' && settings().values.engine.trim() ? settings().values.engine.trim() : 'edge'
      run('INSERT INTO books(id,title,fingerprint,created,voice_rule,default_engine,editorial_provider) VALUES(?,?,NULL,?,?,?,NULL)', bookId, titleOf(patch.bookTitle, title), Date.now(), VOICE_RULE_LATEST, defEngine)
    }
    else if (!get('SELECT id FROM books WHERE id=?', bookId)) throw fault('BOOK_NOT_FOUND')
    else if (get('SELECT 1 FROM chat_readings WHERE book=?', bookId)) throw fault('INVALID_INPUT')
    else if ((get('SELECT count(*) total FROM chapters WHERE book=?', bookId)?.total ?? 0) >= 5000) throw fault('IMPORT_TOO_MANY_CHAPTERS')
    run(`INSERT INTO chapters(id,book,ordinal,title,text,characters)
      VALUES(?,?,(SELECT coalesce(max(ordinal),0)+1 FROM chapters WHERE book=?),?,?,length(?))`,
    newId, bookId, bookId, title, patch.text, patch.text)
    return { id: newId, book: bookId, rev: 1, editorialResultJob: null,
      rolesRev: get('SELECT roles_rev FROM books WHERE id=?', bookId).roles_rev }
  }
  const current = get('SELECT c.*,b.roles_rev rolesRev FROM chapters c JOIN books b ON b.id=c.book WHERE c.id=?', id)
  if (!current) throw fault('CHAPTER_NOT_FOUND')
  current.editorial = parse(current.editorial)
  const editorialResultJob = current.editorial?.resultJob ?? null
  if ((book && current.book !== book) || current.rev !== base.rev || current.rolesRev !== base.rolesRev ||
      editorialResultJob !== base.editorialResultJob) throw fault('VERSION_CONFLICT', { id, rev: current.rev, rolesRev: current.rolesRev, editorialResultJob })
  const voiceEdit = patch.roles.length > 0
  const { roles, changed, scope, renamed, changedRoleNames, preservedEnginesByRole } = applyRoles(current.book, patch.roles)
  const text = patch.text ?? current.text
  const title = titleOf(patch.title, current.title)
  if (text !== current.text && patch.editorial !== undefined && !legacy) throw fault('SCRIPT_TEXT_CONFLICT')
  const editorial = text !== current.text ? null : patch.editorial === undefined ? current.editorial
    : validateProductionPatch(current, patch.editorial, roles, !legacy, { allowUpgrade })
  const contentChanged = text !== current.text || json(editorial) !== json(current.editorial)
  const chapterChanged = contentChanged || title !== current.title
  // 先精确算出受音色/属性变更影响的章节集合，仅拦截这些章节上的 running 任务
  let affectedChapterIds = []
  if (scope === 'book') {
    affectedChapterIds = all('SELECT id FROM chapters WHERE book=?', current.book).map(r => r.id)
  } else if (scope.roles?.size) {
    const needles = [...scope.roles].map(roleId => '"roleId":' + JSON.stringify(roleId))
    const roleClause = needles.map(() => "instr(ifnull(editorial,''), ?) > 0").join(' OR ')
    affectedChapterIds = all(`SELECT id FROM chapters WHERE book=? AND (${roleClause})`, current.book, ...needles).map(r => r.id)
  }
  let guardResult = { autoCancelledPausedJobIds: [], autoCancelledPausedCount: 0 }
  if (voiceEdit) {
    const changedRoles = scope === 'book' ? null : (scope.roles?.size ? scope.roles : null)
    if (contentChanged) {
      const otherTargets = affectedChapterIds.filter(cid => cid !== id)
      const groups = [
        { chapterIds: [id], mode: null, excludeCastOnly: false },
        ...(otherTargets.length ? [{ chapterIds: otherTargets, mode: 'multi', excludeCastOnly: false, changedRoles, preservedEnginesByRole }] : []),
      ]
      guardResult = guardAffectedTaskGroups(current.book, groups, { allowCancelPaused, selfChapterId: id, confirmedPausedJobIds, confirmedPausedJobs })
    } else if (affectedChapterIds.length) {
      guardResult = guardAffectedRoleTasks(current.book, affectedChapterIds, { allowCancelPaused, mode: 'multi', selfChapterId: id, excludeCastOnly: false, confirmedPausedJobIds, confirmedPausedJobs, changedRoles, preservedEnginesByRole })
    }
  } else if (chapterChanged) {
    guardResult = assertIdle(current.book, id, null, { allowCancelPaused, confirmedPausedJobIds, confirmedPausedJobs })
  }
  if (chapterChanged) {
    run('UPDATE chapters SET title=?,text=?,characters=length(?),editorial=? WHERE id=?',
      title, text, text, editorial === null ? null : json(editorial), id)
    if (text !== current.text) run('DELETE FROM chapter_script_versions WHERE chapter=?', id)
    remapReviewMarks(id, editorial)
  }
  // 改名只让正文里出现「旧名或新名加冒号」且引用该角色的章节升版本，因为笔录体的朗读文本会变。
  // 音色变化仍按原契约递增受影响章节 rev，但模式级 freshness 仅标脏 multi，绝不阻塞 reading 清脏。
  if (changed) run('UPDATE books SET roles_rev=roles_rev+1 WHERE id=?', current.book)
  const bookWide = changed && (!SCOPED_ROLE_REV || scope === 'book')
  let bumped = false
  if (bookWide) {
    run('UPDATE chapters SET rev=rev+1, accepted_plan_sig=NULL, accepted_job_id=NULL WHERE book=?', current.book)
    bumped = true
  } else if (contentChanged || scope.roles?.size || renamed.length) {
    const needles = scope.roles ? [...scope.roles].map(roleId => '"roleId":' + JSON.stringify(roleId)) : []
    const roleClause = needles.length ? needles.map(() => "instr(ifnull(editorial,''), ?) > 0").join(' OR ') : '0'
    const renameClause = renamed.length
      ? renamed.map(() => "(instr(ifnull(editorial,''), ?) > 0 AND (instr(text, ?) > 0 OR instr(text, ?) > 0 OR instr(text, ?) > 0 OR instr(text, ?) > 0))").join(' OR ')
      : '0'
    const renameArgs = renamed.flatMap(item => ['"roleId":' + JSON.stringify(item.id), item.from + ':', item.from + '：', item.to + ':', item.to + '：'])
    const args = [current.book]
    const self = contentChanged ? 'id=?' : '0'
    if (contentChanged) args.push(id)
    args.push(...needles)
    run(`UPDATE chapters SET rev=rev+1, accepted_plan_sig=NULL, accepted_job_id=NULL WHERE book=? AND (${self} OR ${roleClause} OR ${renameClause})`, ...args, ...renameArgs)
    bumped = contentChanged || Boolean(get('SELECT 1 hit FROM chapters WHERE id=? AND rev=?', id, current.rev + 1))
  }
  if (contentChanged) {
    invalidateDesiredAudio({ chapterIds: [id], modes: ['reading', 'multi'], bumpChapterRev: false })
  }
  if (changedRoleNames.length && affectedChapterIds.length) {
    const touchedNarrator = scope === 'book' || Boolean(scope?.roles?.has?.(narrator.id))
    let roleModes = ['multi']
    if (touchedNarrator) {
      const bRow = get('SELECT reading_voices AS readingVoices FROM books WHERE id=?', current.book)
      const rVoices = sanitizeReadingVoices(parse(bRow?.readingVoices))
      if (!rVoices?.override?.voiceId) roleModes = ['multi', 'reading']
    }
    invalidateDesiredAudio({ chapterIds: affectedChapterIds, modes: roleModes, bumpChapterRev: false, alwaysMarkDirty: true })
  }
  return {
    id,
    book: current.book,
    rev: current.rev + Number(bumped),
    rolesRev: current.rolesRev + Number(changed),
    editorialResultJob: editorial?.resultJob ?? null,
    autoCancelledPausedJobIds: guardResult.autoCancelledPausedJobIds,
    autoCancelledPausedCount: guardResult.autoCancelledPausedCount,
    ...(voiceEdit ? { affectedChapterIds, changedRoleNames } : {}),
  }
}

function libraryId() {
  const row = get("SELECT value FROM audit_meta WHERE name='library_id'")
  if (row?.value) return row.value
  const value = randomUUID()
  run("INSERT INTO audit_meta(name,value) VALUES('library_id',?)", value)
  return value
}

function settings() {
  const row = get('SELECT revision,value FROM settings WHERE id=1')
  const parsed = parse(row?.value)
  const values = { ...defaultSettings, ...parsed }
  values.audioDsp = {
    ...defaultSettings.audioDsp,
    ...(parsed?.audioDsp && typeof parsed.audioDsp === 'object' && !Array.isArray(parsed.audioDsp) ? parsed.audioDsp : {}),
  }
  values.laivoxNarratorDefault ??= defaultSettings.laivoxNarratorDefault
  return { revision: row?.revision ?? 0, values }
}

function registerCredentialSlot({ slotId, profileId, generation, origin, state = 'candidate' } = {}) {
  if (!slotId || !profileId || !generation || !origin) throw fault('INVALID_INPUT')
  run('INSERT INTO credential_slots(slot_id,profile_id,generation,origin,state,created_at,retry_at) VALUES(?,?,?,?,?,?,?)',
    slotId, profileId, generation, origin, state, Date.now(), 0)
  return { slotId, state }
}

function activateCredentialSlot({ slotId, profileId } = {}) {
  const row = get('SELECT slot_id, profile_id, state FROM credential_slots WHERE slot_id=?', slotId)
  if (!row || row.profile_id !== profileId) throw fault('INVALID_INPUT')
  run("UPDATE credential_slots SET state='retired' WHERE profile_id=? AND state='active' AND slot_id<>?", profileId, slotId)
  run("UPDATE credential_slots SET state='active' WHERE slot_id=?", slotId)
  return { slotId, state: 'active' }
}

function retireCredentialSlot({ slotId } = {}) {
  run("UPDATE credential_slots SET state='retired' WHERE slot_id=?", slotId)
  return { slotId, state: 'retired' }
}

function listCredentialSlots({ profileId } = {}) {
  if (profileId) return all('SELECT slot_id AS slotId, profile_id AS profileId, generation, origin, state, created_at AS createdAt, retry_at AS retryAt FROM credential_slots WHERE profile_id=?', profileId)
  return all('SELECT slot_id AS slotId, profile_id AS profileId, generation, origin, state, created_at AS createdAt, retry_at AS retryAt FROM credential_slots')
}

function acquireCredentialLease({ slotId, ownerEpoch, readerId, ttlMs = 30_000 } = {}) {
  const row = get("SELECT state FROM credential_slots WHERE slot_id=?", slotId)
  if (!row || row.state !== 'active') throw fault('INVALID_INPUT')
  run('INSERT OR REPLACE INTO credential_leases(slot_id,owner_epoch,reader_id,expires_at) VALUES(?,?,?,?)',
    slotId, ownerEpoch, readerId, Date.now() + ttlMs)
  return { slotId, readerId }
}

function releaseCredentialLease({ slotId, ownerEpoch, readerId } = {}) {
  run('DELETE FROM credential_leases WHERE slot_id=? AND owner_epoch=? AND reader_id=?', slotId, ownerEpoch, readerId)
  return { released: true }
}

function listCredentialLeases({ slotId } = {}) {
  if (slotId) {
    return all('SELECT slot_id AS slotId, owner_epoch AS ownerEpoch, reader_id AS readerId, expires_at AS expiresAt FROM credential_leases WHERE slot_id=?', slotId)
  }
  return all('SELECT slot_id AS slotId, owner_epoch AS ownerEpoch, reader_id AS readerId, expires_at AS expiresAt FROM credential_leases')
}

function dropForeignCredentialLeases({ ownerEpoch } = {}) {
  if (!ownerEpoch) throw fault('INVALID_INPUT')
  run('DELETE FROM credential_leases WHERE owner_epoch<>?', ownerEpoch)
  return { dropped: true }
}

function markCredentialSlotDeleting({ slotId } = {}) {
  run("UPDATE credential_slots SET state='deleting', retry_at=? WHERE slot_id=?", Date.now(), slotId)
  return { slotId, state: 'deleting' }
}

function scheduleCredentialSlotRetry({ slotId, retryAt } = {}) {
  run('UPDATE credential_slots SET retry_at=? WHERE slot_id=?', Number.isSafeInteger(retryAt) ? retryAt : Date.now() + 30_000, slotId)
  return { slotId }
}

function deleteCredentialSlot({ slotId } = {}) {
  run('DELETE FROM credential_leases WHERE slot_id=?', slotId)
  run('DELETE FROM credential_slots WHERE slot_id=?', slotId)
  return { slotId, deleted: true }
}

function saveSettings({ expected, changes }) {
  const current = settings()
  if (expected !== current.revision) throw fault('VERSION_CONFLICT', current)
  const result = { revision: current.revision + 1, values: { ...current.values, ...changes } }
  result.values.laivoxNarratorDefault ??= defaultSettings.laivoxNarratorDefault
  run('INSERT INTO settings VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,value=excluded.value',
    result.revision, json(result.values))
  if (Object.hasOwn(changes, 'audioLimit') && Number.isSafeInteger(changes.audioLimit)) audioLimit = changes.audioLimit
  if (Boolean(current.values?.audioDsp?.trimSilence) !== Boolean(result.values?.audioDsp?.trimSilence)) {
    const allChapterIds = all('SELECT id FROM chapters').map(r => r.id)
    run("UPDATE chapters SET rev=rev+1, accepted_plan_sig=NULL, accepted_job_id=NULL WHERE id NOT IN (SELECT chapter FROM jobs WHERE state IN ('queued','running','paused'))")
    if (allChapterIds.length) invalidateDesiredAudio({ chapterIds: allChapterIds, modes: ['reading', 'multi'], bumpChapterRev: false })
  }
  const prevNarrator = json(current.values?.laivoxNarratorDefault ?? null)
  const nextNarrator = json(result.values?.laivoxNarratorDefault ?? null)
  const customDefaults = list => (Array.isArray(list) ? list : [])
    .map(item => [item?.id ?? '', item?.extra?.defaultVoice ?? ''])
    .sort((a, b) => a[0].localeCompare(b[0]))
  const prevCustomDefaults = json(customDefaults(current.values?.customEngines))
  const nextCustomDefaults = json(customDefaults(result.values?.customEngines))
  if (prevNarrator !== nextNarrator || prevCustomDefaults !== nextCustomDefaults) {
    const audioChapterIds = all('SELECT id FROM chapters WHERE EXISTS(SELECT 1 FROM audio WHERE chapter=chapters.id)').map(r => r.id)
    if (audioChapterIds.length) invalidateDesiredAudio({ chapterIds: audioChapterIds, modes: ['reading', 'multi'], bumpChapterRev: false })
  }
  return result
}

function prepareBatch({ ids, input }) {
  const meta = db.prepare(`SELECT c.id,c.book,c.title,c.characters,c.rev,b.roles_rev rolesRev,
    b.editorial_provider bookEditorialProvider,
    json_extract(c.editorial,'$.resultJob') editorialResultJob,
    json_extract(c.editorial,'$.cast') cast,json_extract(c.editorial,'$.provider') editorialProvider,c.editorial IS NOT NULL hasEditorial
    FROM chapters c JOIN books b ON b.id=c.book WHERE c.id=?`)
  const bookRoles = new Map()
  const currentSettings = settings().values
  return ids.map(id => {
    const row = meta.get(id)
    if (!row) throw fault('CHAPTER_NOT_FOUND')
    let chapter = {
      bookEditorialProvider: row.bookEditorialProvider,
      editorial: row.hasEditorial ? { provider: row.editorialProvider ?? 'builtin' } : null,
    }
    let roles = []
    if (input.mode === 'multi' && !input.clean && (input.purpose ?? 'generate') === 'generate' && row.cast) {
      const stored = get('SELECT text,editorial FROM chapters WHERE id=?', id)
      chapter = { bookEditorialProvider: row.bookEditorialProvider, text: stored.text, editorial: parse(stored.editorial) }
      if (!bookRoles.has(row.book)) bookRoles.set(row.book, all('SELECT id FROM roles WHERE book=?', row.book))
      roles = bookRoles.get(row.book)
    }
    const { cast, hasEditorial, bookEditorialProvider: _ep, editorialProvider: _cep, ...header } = row
    return { ...header, spec: resolveGenerationOptions(input, chapter, roles, { settings: currentSettings }) }
  })
}

const estimateChapter = db.prepare(`SELECT c.id,c.book,c.text,c.characters,c.rev,c.editorial,b.roles_rev rolesRev,
  b.editorial_provider bookEditorialProvider
  FROM chapters c JOIN books b ON b.id=c.book WHERE c.id=?`)
const estimateRoles = db.prepare('SELECT id FROM roles WHERE book=?')

function estimateGroup({ ids, input, cleanWindow, castWindow, version, extract, extractChars }) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 16) throw fault('INVALID_INPUT')
  const books = new Map()
  const currentSettings = settings().values
  const estimated = ids.map(id => {
    const row = estimateChapter.get(id)
    if (!row) throw fault('CHAPTER_NOT_FOUND')
    let roles = books.get(row.book)
    if (!roles) books.set(row.book, roles = estimateRoles.all(row.book))
    const editorial = row.editorial ? parse(row.editorial) : null
    const chapter = { text: row.text, editorial, bookEditorialProvider: row.bookEditorialProvider }
    const resolved = resolveGenerationOptions(input, chapter, roles, { settings: currentSettings })
    const spec = input?.retake === true ? { ...resolved, clean: false, cast: false, reuse: true } : resolved
    const provisional = spec.clean && spec.cast
    const removed = spec.clean ? [] : (spec.reuse || spec.purpose === 'cast' ? editorial?.removed ?? [] : [])
    const isCloud = normalizeEditorialProvider(spec.editorialProvider) === EDITORIAL_PROVIDER_CLOUD
    const counts = spec.clean || spec.cast
      ? countAiBatches({
        text: row.text,
        removed,
        clean: spec.clean,
        cast: spec.cast,
        cleanWindow: isCloud ? 6000 : cleanWindow,
        castWindow,
        version: isCloud ? undefined : (Number.isSafeInteger(version) ? version : SEGMENT_VERSION),
        extract: isCloud ? Boolean(spec.cast) : (extract === true && Boolean(spec.cast)),
        extractChars: isCloud ? 4000 : (Number.isFinite(extractChars) ? extractChars : extractWindowChars({})),
        metadata: isCloud && Boolean(spec.cast),
      })
      : { clean: 0, metadata: 0, cast: 0, requests: 0 }
    return {
      id: row.id, rev: row.rev, rolesRev: row.rolesRev, editorialResultJob: editorial?.resultJob ?? null,
      characters: row.characters, spec, provisional, clean: counts.clean, cast: counts.cast, requests: counts.requests,
    }
  })
  try { db.exec('PRAGMA shrink_memory') } catch { /* the connection stays usable when the pragma is unavailable */ }
  return estimated
}

function progressStateForBook(bookId) {
  const chapters = all('SELECT id,ordinal,title,characters FROM chapters WHERE book=? ORDER BY ordinal', bookId)
  const latest = get(`SELECT c.id,c.ordinal,c.title,c.text,c.editorial,c.playback
    FROM chapters c WHERE c.book=? AND c.playback IS NOT NULL
    ORDER BY coalesce(json_extract(c.playback,'$.at'),0) DESC, c.ordinal DESC LIMIT 1`, bookId)
  if (!latest) return { chapters, progressRow: null, progressOrdinal: 0, cutoff: 0, percent: 0 }
  const playback = parse(latest.playback)
  let jobParts = null
  if (typeof playback?.job === 'string' && playback.job) {
    const jobRow = get('SELECT progress FROM jobs WHERE id=? AND chapter=?', playback.job, latest.id)
    jobParts = parse(jobRow?.progress)?.parts ?? null
  }
  const cutoff = resolvePlaybackCutoff(latest.text, playback, parse(latest.editorial), jobParts)
  const percent = computeProgressPercent(chapters, latest.ordinal, cutoff, latest.text.length)
  return { chapters, progressRow: latest, progressOrdinal: latest.ordinal, cutoff, percent, jobParts }
}

function recentListeningBook() {
  const row = get(`SELECT b.id,b.title,c.id currentChapterId,c.title currentChapterTitle,c.ordinal currentOrdinal
    FROM chapters c JOIN books b ON b.id=c.book
    WHERE c.playback IS NOT NULL AND NOT EXISTS(SELECT 1 FROM chat_readings WHERE book=b.id)
    ORDER BY coalesce(json_extract(c.playback,'$.at'),0) DESC, b.created DESC, c.ordinal DESC LIMIT 1`)
  if (row) {
    const { percent } = progressStateForBook(row.id)
    return { ...row, percent }
  }
  const fallback = get(`SELECT b.id,b.title FROM books b
    WHERE NOT EXISTS(SELECT 1 FROM chat_readings WHERE book=b.id)
    ORDER BY b.created DESC, b.id LIMIT 1`)
  return fallback ? { ...fallback, currentChapterId: null, currentChapterTitle: null, currentOrdinal: null, percent: 0 } : null
}

function resolveBookTarget(bookId) {
  const id = typeof bookId === 'string' && bookId.trim() ? bookId.trim() : recentListeningBook()?.id
  if (!id) throw fault('BOOK_NOT_FOUND')
  const book = get('SELECT id,title FROM books b WHERE id=? AND NOT EXISTS(SELECT 1 FROM chat_readings WHERE book=b.id)', id)
  if (!book) throw fault('BOOK_NOT_FOUND')
  return book
}

function rolesForBook(bookId) {
  return all('SELECT id,name,gender,age FROM roles WHERE book=? ORDER BY rowid', bookId)
}

function chapterReadingContext({ book, chapter, mode = 'recent', limit = 3000, allowSpoilers = false } = {}) {
  const targetBook = resolveBookTarget(book)
  const cap = Math.min(12000, Math.max(200, Number.isSafeInteger(limit) ? limit : 3000))
  const state = progressStateForBook(targetBook.id)
  if (!state.chapters.length) throw fault('CHAPTER_NOT_FOUND')
  const roles = rolesForBook(targetBook.id)
  const roleMap = new Map(roles.map(role => [role.id, role]))
  const hasExplicitChapter = typeof chapter === 'string' && chapter.trim() !== ''
  const useChapter = hasExplicitChapter ? matchChapterByQuery(state.chapters, chapter) : null
  if (hasExplicitChapter && !useChapter) throw fault('CHAPTER_NOT_FOUND')
  const targetMeta = (mode === 'chapter' || hasExplicitChapter) && useChapter
    ? useChapter
    : state.chapters.find(row => row.ordinal === state.progressOrdinal) ?? state.chapters[0]
  const target = get('SELECT id,ordinal,title,text,editorial,playback FROM chapters WHERE id=?', targetMeta.id)
  if (!target) throw fault('CHAPTER_NOT_FOUND')
  const spoilerAhead = !allowSpoilers && (
    (state.progressOrdinal > 0 && target.ordinal > state.progressOrdinal) ||
    (state.progressOrdinal === 0 && target.ordinal > 1)
  )
  if (spoilerAhead) {
    return {
      spoilerBlocked: true,
      book: targetBook.id,
      bookTitle: targetBook.title,
      chapter: target.id,
      chapterTitle: target.title,
      ordinal: target.ordinal,
      progressOrdinal: state.progressOrdinal,
      progressTitle: state.progressRow?.title ?? null,
      percent: state.percent,
      roles,
    }
  }
  const editorial = parse(target.editorial)
  let maxEnd = target.text.length
  if (!allowSpoilers) {
    if (state.progressOrdinal > 0 && target.ordinal === state.progressOrdinal) maxEnd = state.cutoff
    else if (state.progressOrdinal === 0 && target.ordinal === 1) maxEnd = Math.min(target.text.length, Math.min(cap, UNHEARD_OPENING))
  }
  const within = target.text.slice(0, maxEnd)
  const excerpt = within.length > cap ? within.slice(within.length - cap) : within
  let previousExcerpt = ''
  if (excerpt.length < cap && target.ordinal > 1) {
    const prevMeta = state.chapters.find(row => row.ordinal === target.ordinal - 1)
    if (prevMeta) {
      const prevRow = get('SELECT title,text FROM chapters WHERE id=?', prevMeta.id)
      const remain = cap - excerpt.length
      if (prevRow?.text) previousExcerpt = prevRow.text.slice(Math.max(0, prevRow.text.length - remain))
    }
  }
  let speakerLines = []
  if (maxEnd > 0) {
    if (editorial) {
      speakerLines = extractSpeakerLines(target.text, editorial, roleMap, maxEnd, 80)
    } else {
      const jobRow = get(`SELECT j.progress FROM jobs j WHERE ${completeAudioJobWhere} ORDER BY ${completeJobOrder} LIMIT 1`, target.id)
      const parts = parse(jobRow?.progress)?.parts ?? []
      speakerLines = parts.filter(p => Number.isFinite(p.start) && p.start < maxEnd).slice(0, 80).flatMap(p => {
        const end = Number.isFinite(p.end) ? Math.min(p.end, maxEnd) : maxEnd
        const maxLen = Math.max(0, end - p.start)
        const slice = end > p.start ? target.text.slice(p.start, end).trim() : ''
        const text = slice || String(p.text ?? '').slice(0, maxLen).trim()
        if (!text) return []
        return [{
          id: p.id, start: p.start, end,
          roleId: p.roleId ?? 'narrator',
          speaker: roleMap.get(p.roleId)?.name ?? (p.roleId === 'narrator' || !p.roleId ? '旁白' : p.roleId),
          emotion: p.emotion ?? 'neutral',
          text,
        }]
      })
    }
  }
  return {
    spoilerBlocked: false,
    book: targetBook.id,
    bookTitle: targetBook.title,
    chapter: target.id,
    chapterTitle: target.title,
    ordinal: target.ordinal,
    progressOrdinal: state.progressOrdinal,
    progressTitle: state.progressRow?.title ?? null,
    percent: state.percent,
    hasStarted: state.progressOrdinal > 0,
    truncatedToOffset: maxEnd,
    excerpt,
    previousExcerpt,
    speakerLines,
    roles,
  }
}

function searchBookContent({ book, query = '', roleName = '', limit = 40, allowSpoilers = false } = {}) {
  const targetBook = resolveBookTarget(book)
  const cleanQuery = typeof query === 'string' ? query.trim() : ''
  const cleanRole = typeof roleName === 'string' ? roleName.trim() : ''
  if (!cleanQuery && !cleanRole) throw fault('INVALID_INPUT')
  const capLimit = Math.min(40, Math.max(1, Number.isSafeInteger(limit) ? limit : 40))
  const state = progressStateForBook(targetBook.id)
  const roles = rolesForBook(targetBook.id)
  const roleMap = new Map(roles.map(role => [role.id, role]))
  const matchedRoles = cleanRole ? matchRoleIds(roles, cleanRole) : null
  const roleNeedles = matchedRoles ? [...matchedRoles].map(id => `"roleId":${JSON.stringify(id)}`) : []
  const needleLower = cleanQuery.toLowerCase()
  const hits = []
  let totalChars = 0
  const stmt = db.prepare('SELECT id,ordinal,title,text,editorial FROM chapters WHERE book=? ORDER BY ordinal')
  for (const row of stmt.iterate(targetBook.id)) {
    if (hits.length >= capLimit || totalChars >= 12000) break
    const opening = Math.min(row.text.length, UNHEARD_OPENING)
    const heardEnd = !allowSpoilers
      ? (state.progressOrdinal === 0 ? (row.ordinal === 1 ? opening : 0)
        : row.ordinal < state.progressOrdinal ? row.text.length
        : row.ordinal === state.progressOrdinal ? state.cutoff : 0)
      : row.text.length
    const isAhead = offset => offset >= heardEnd
    const visible = row.text.slice(0, heardEnd)
    if (cleanRole) {
      let matchedAnySpeaker = false
      if (row.editorial && roleNeedles.some(needle => row.editorial.includes(needle))) {
        matchedAnySpeaker = true
        const editorial = parse(row.editorial)
        const lines = extractSpeakerLines(row.text, editorial, roleMap, row.text.length, 500)
        for (const line of lines) {
          if (!matchedRoles.has(line.roleId)) continue
          if (cleanQuery && !line.text.toLowerCase().includes(needleLower)) continue
          const safeText = row.text.slice(line.start, Math.min(line.end, heardEnd)).trim()
          const queryInSafe = !cleanQuery || safeText.toLowerCase().includes(needleLower)
          const ahead = isAhead(line.start) || !queryInSafe
          const excerpt = !allowSpoilers && ahead ? '' : (allowSpoilers ? line.text : safeText).slice(0, 200)
          hits.push({ chapterId: row.id, ordinal: row.ordinal, chapterTitle: row.title, start: line.start, speaker: line.speaker, excerpt, aheadOfProgress: ahead })
          totalChars += excerpt.length
          if (hits.length >= capLimit || totalChars >= 12000) break
        }
      }
      if (!matchedAnySpeaker && !cleanQuery && row.text.includes(cleanRole)) {
        const idx = row.text.indexOf(cleanRole)
        const ahead = isAhead(idx)
        const excerpt = !allowSpoilers && ahead ? '' : buildPreviewExcerpt(visible, idx, 60)
        hits.push({ chapterId: row.id, ordinal: row.ordinal, chapterTitle: row.title, start: idx, speaker: cleanRole, excerpt, aheadOfProgress: ahead })
        totalChars += excerpt.length
      }
      continue
    }
    const lowerText = row.text.toLowerCase()
    const idx = lowerText.indexOf(needleLower)
    if (idx < 0) continue
    let speaker = null
    if (row.editorial) {
      const editorial = parse(row.editorial)
      const lines = extractSpeakerLines(row.text, editorial, roleMap, visible.length, 500)
      const hitLine = lines.find(line => idx >= line.start && idx < line.end)
      if (hitLine) speaker = hitLine.speaker
    }
    const ahead = isAhead(idx)
    const excerpt = !allowSpoilers && ahead ? '' : buildPreviewExcerpt(visible, idx, 60)
    hits.push({ chapterId: row.id, ordinal: row.ordinal, chapterTitle: row.title, start: idx, speaker, excerpt, aheadOfProgress: ahead })
    totalChars += excerpt.length
  }
  return { book: targetBook.id, bookTitle: targetBook.title, progressOrdinal: state.progressOrdinal, percent: state.percent, hits, totalHits: hits.length }
}

function heardCap(row, state) {
  if (state.progressOrdinal === 0) return row.ordinal === 1 ? Math.min(row.text.length, UNHEARD_OPENING) : 0
  if (row.ordinal < state.progressOrdinal) return row.text.length
  if (row.ordinal === state.progressOrdinal) return state.cutoff
  return 0
}

function safePreview(row, start, state) {
  const cap = heardCap(row, state)
  if (start >= cap) return ''
  return buildPreviewExcerpt(row.text.slice(0, cap), start, 60)
}

function locateChapterPosition({ book, chapter, query } = {}) {
  const targetBook = resolveBookTarget(book)
  const chapters = all('SELECT id,ordinal,title FROM chapters WHERE book=? ORDER BY ordinal', targetBook.id)
  if (!chapters.length) throw fault('CHAPTER_NOT_FOUND')
  const cleanChapter = typeof chapter === 'string' ? chapter.trim() : ''
  const cleanQuery = typeof query === 'string' ? query.trim() : ''
  let targetMeta = cleanChapter ? matchChapterByQuery(chapters, cleanChapter) : null
  if (cleanChapter && !targetMeta) throw fault('CHAPTER_NOT_FOUND')
  let start = 0
  let preview = ''
  if (targetMeta) {
    const row = get('SELECT id,ordinal,title,text FROM chapters WHERE id=?', targetMeta.id)
    if (cleanQuery) {
      const idx = row.text.toLowerCase().indexOf(cleanQuery.toLowerCase())
      if (idx >= 0) start = idx
    }
    preview = safePreview(row, start, progressStateForBook(targetBook.id))
    return { book: targetBook.id, bookTitle: targetBook.title, chapter: row.id, chapterTitle: row.title, ordinal: row.ordinal, start, preview }
  }
  if (cleanQuery) {
    const needle = cleanQuery.toLowerCase()
    const stmt = db.prepare('SELECT id,ordinal,title,text FROM chapters WHERE book=? ORDER BY ordinal')
    for (const row of stmt.iterate(targetBook.id)) {
      const idx = row.text.toLowerCase().indexOf(needle)
      if (idx >= 0) {
        return { book: targetBook.id, bookTitle: targetBook.title, chapter: row.id, chapterTitle: row.title, ordinal: row.ordinal, start: idx, preview: safePreview(row, idx, progressStateForBook(targetBook.id)) }
      }
    }
    throw fault('CHAPTER_NOT_FOUND')
  }
  const state = progressStateForBook(targetBook.id)
  const currentMeta = state.chapters.find(row => row.ordinal === state.progressOrdinal) ?? chapters[0]
  const row = get('SELECT id,ordinal,title,text FROM chapters WHERE id=?', currentMeta.id)
  return { book: targetBook.id, bookTitle: targetBook.title, chapter: row.id, chapterTitle: row.title, ordinal: row.ordinal, start: 0, preview: safePreview(row, 0, state) }
}

const normImportKey = value => String(value ?? '').normalize('NFKC').replace(/\s+/gu, '').toLowerCase()
const textDigest = value => createHash('sha256').update(String(value ?? '').trimEnd()).digest('hex')

function findRelatedBook({ fingerprint, title, chapters } = {}) {
  if (fingerprint && get('SELECT id FROM books WHERE fingerprint=? LIMIT 1', fingerprint)) return null
  if (!Array.isArray(chapters) || !chapters.length) return null
  const sample = chapters.slice(0, 3).map(ch => ({
    title: normImportKey(ch.title),
    lead: normImportKey(String(ch.text ?? '').slice(0, 80)),
  }))
  const targetTitle = normImportKey(title)
  const candidates = all(`SELECT id,title FROM books b
    WHERE NOT EXISTS(SELECT 1 FROM chat_readings WHERE book=b.id)
    ORDER BY created DESC, id LIMIT 200`)
  for (const cand of candidates) {
    const firstRows = all('SELECT title,text FROM chapters WHERE book=? ORDER BY ordinal LIMIT 3', cand.id)
    if (!firstRows.length) continue
    let headMatches = 0
    for (let i = 0; i < Math.min(firstRows.length, sample.length); i++) {
      const a = normImportKey(firstRows[i].title)
      const b = sample[i].title
      const leadA = normImportKey(String(firstRows[i].text ?? '').slice(0, 80))
      const leadB = sample[i].lead
      if (a && a === b && (!leadA || !leadB || leadA.slice(0, 40) === leadB.slice(0, 40))) headMatches++
    }
    const candTitle = normImportKey(cand.title)
    const titleRelated = Boolean(targetTitle && candTitle && (candTitle === targetTitle || candTitle.includes(targetTitle) || targetTitle.includes(candTitle)))
    const requiredHeads = Math.min(firstRows.length, sample.length, 2)
    if (headMatches < requiredHeads && !(titleRelated && headMatches >= 1)) continue
    const existingRows = all('SELECT title,text FROM chapters WHERE book=?', cand.id)
    const existingKeys = new Set(existingRows.map(r => r.title + '|' + textDigest(r.text)))
    const seen = new Set()
    let newCount = 0
    for (const ch of chapters) {
      const k = ch.title + '|' + textDigest(ch.text)
      if (!existingKeys.has(k) && !seen.has(k)) {
        seen.add(k)
        newCount++
      }
    }
    if (newCount > 0) {
      return { id: cand.id, title: cand.title, existingChapters: existingRows.length, newChaptersCount: newCount }
    }
  }
  return null
}

function mergeBookChapters({ id, session, targetBook, chapters } = {}) {
  if (typeof id !== 'string' || !id || typeof targetBook !== 'string' || !targetBook || !Array.isArray(chapters)) throw fault('INVALID_INPUT')
  const draft = get('SELECT session FROM imports WHERE id=?', id)
  if (!draft || draft.session !== (session ?? null)) throw fault('IMPORT_NOT_FOUND')
  const book = get('SELECT id,title,EXISTS(SELECT 1 FROM chat_readings WHERE book=b.id) snippet FROM books b WHERE id=?', targetBook)
  if (!book) throw fault('BOOK_NOT_FOUND')
  if (book.snippet) throw fault('INVALID_INPUT')
  const existingRows = all('SELECT title,text FROM chapters WHERE book=?', targetBook)
  const existingKeys = new Set(existingRows.map(r => r.title + '|' + textDigest(r.text)))
  const seen = new Set()
  const toAdd = []
  for (const ch of chapters) {
    const k = ch.title + '|' + textDigest(ch.text)
    if (existingKeys.has(k) || seen.has(k)) continue
    seen.add(k)
    toAdd.push(ch)
  }
  if (existingRows.length + toAdd.length > 5000) throw fault('IMPORT_TOO_MANY_CHAPTERS')
  const appended = toAdd.length ? appendChapters({ book: targetBook, chapters: toAdd }) : { added: [], skipped: 0 }
  run('DELETE FROM imports WHERE id=?', id)
  run('INSERT INTO published_imports VALUES(?,?)', id, session ?? null)
  run('INSERT OR REPLACE INTO operations(id,kind,digest,result,created) VALUES(?,?,?,?,?)',
    'import-target:' + id, 'import-append', session ?? '', json({ book: targetBook }), Date.now())
  return { id: targetBook, added: appended.added.length, skipped: chapters.length - toAdd.length, appended: true }
}

const noteProjection = `SELECT n.id,n.book,n.chapter,n.part_index partIndex,n.char_offset charOffset,n.quote,n.speaker,n.body,n.created,n.updated,
  c.title chapterTitle,c.ordinal,b.title bookTitle
  FROM notes n JOIN chapters c ON c.id=n.chapter JOIN books b ON b.id=n.book`

function listNotes({ book, chapter, q = '', limit = 100, offset = 0 } = {}) {
  const scope = []
  const args = []
  if (typeof book === 'string' && book.trim()) { scope.push('n.book=?'); args.push(book.trim()) }
  if (typeof chapter === 'string' && chapter.trim()) { scope.push('n.chapter=?'); args.push(chapter.trim()) }
  const cleanQ = typeof q === 'string' ? q.trim() : ''
  if (cleanQ) {
    const pattern = '%' + cleanQ.replace(/[\\%_]/gu, '\\$&') + '%'
    scope.push("(n.quote LIKE ? ESCAPE '\\' OR n.body LIKE ? ESCAPE '\\' OR n.speaker LIKE ? ESCAPE '\\')")
    args.push(pattern, pattern, pattern)
  }
  const where = scope.length ? ' WHERE ' + scope.join(' AND ') : ''
  const cap = Math.min(500, Math.max(1, Number.isSafeInteger(limit) ? limit : 100))
  const off = Math.max(0, Number.isSafeInteger(offset) ? offset : 0)
  const notes = all(noteProjection + where + ' ORDER BY n.created DESC, n.id LIMIT ? OFFSET ?', ...args, cap, off)
  const total = get('SELECT count(*) total FROM notes n' + where, ...args)?.total ?? 0
  return { notes, total }
}

function saveNote({ id, book, chapter, partIndex = 0, charOffset = 0, quote, speaker, body } = {}) {
  const now = Date.now()
  if (typeof id === 'string' && id.trim()) {
    const noteId = id.trim()
    const existing = get('SELECT * FROM notes WHERE id=?', noteId)
    if (!existing) throw fault('NOTE_NOT_FOUND')
    if (quote !== undefined && typeof quote !== 'string') throw fault('INVALID_INPUT')
    if (body !== undefined && typeof body !== 'string') throw fault('INVALID_INPUT')
    if (speaker !== undefined && typeof speaker !== 'string') throw fault('INVALID_INPUT')
    const nextQuote = quote === undefined ? existing.quote : quote.trim()
    const nextBody = body === undefined ? existing.body : body.trim()
    const nextSpeaker = speaker === undefined ? existing.speaker : speaker.trim()
    if (!nextQuote || [...nextQuote].length > NOTE_QUOTE_LIMIT || [...nextBody].length > NOTE_BODY_LIMIT || [...nextSpeaker].length > NOTE_SPEAKER_LIMIT) {
      throw fault('INVALID_INPUT')
    }
    run('UPDATE notes SET quote=?,speaker=?,body=?,updated=? WHERE id=?', nextQuote, nextSpeaker, nextBody, now, noteId)
    return get(noteProjection + ' WHERE n.id=?', noteId)
  }
  if (typeof chapter !== 'string' || !chapter.trim()) throw fault('INVALID_INPUT')
  const chapRow = get(`SELECT c.id,c.book,EXISTS(SELECT 1 FROM chat_readings WHERE book=c.book) snippet
    FROM chapters c WHERE c.id=?`, chapter.trim())
  if (!chapRow) throw fault('CHAPTER_NOT_FOUND')
  if (chapRow.snippet) throw fault('INVALID_INPUT')
  if (typeof book === 'string' && book.trim() && book.trim() !== chapRow.book) throw fault('BOOK_NOT_FOUND')
  const cleanQuote = typeof quote === 'string' ? quote.trim() : ''
  const cleanBody = typeof body === 'string' ? body.trim() : ''
  const cleanSpeaker = typeof speaker === 'string' ? speaker.trim() : ''
  if (!cleanQuote || [...cleanQuote].length > NOTE_QUOTE_LIMIT || [...cleanBody].length > NOTE_BODY_LIMIT || [...cleanSpeaker].length > NOTE_SPEAKER_LIMIT) {
    throw fault('INVALID_INPUT')
  }
  const part = Number.isSafeInteger(partIndex) && partIndex >= 0 ? partIndex : 0
  const offset = Number.isSafeInteger(charOffset) && charOffset >= 0 ? charOffset : 0
  const count = get('SELECT count(*) total FROM notes WHERE book=?', chapRow.book)?.total ?? 0
  if (count >= BOOK_NOTES_LIMIT) throw fault('NOTES_LIMIT')
  const noteId = randomUUID()
  run('INSERT INTO notes(id,book,chapter,part_index,char_offset,quote,speaker,body,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?)',
    noteId, chapRow.book, chapRow.id, part, offset, cleanQuote, cleanSpeaker, cleanBody, now, now)
  return get(noteProjection + ' WHERE n.id=?', noteId)
}

function deleteNote({ id } = {}) {
  if (typeof id !== 'string' || !id.trim()) throw fault('INVALID_INPUT')
  const noteId = id.trim()
  const { changes } = run('DELETE FROM notes WHERE id=?', noteId)
  if (!changes) throw fault('NOTE_NOT_FOUND')
  return { id: noteId, deleted: true }
}

const LEXICON_LIMIT_PER_SCOPE = 1000

function normalizeLexiconScope(rawScope) {
  const scope = typeof rawScope === 'string' ? rawScope.trim() : ''
  if (scope === 'global') return 'global'
  if (scope.startsWith('book:') && scope.length > 5 && scope.length <= 128) return scope
  throw fault('INVALID_INPUT')
}

function lexiconProjection(row) {
  return {
    id: row.id,
    scope: row.scope,
    term: row.term,
    replacement: row.replacement,
    precededBy: row.preceded_by ?? '',
    followedBy: row.followed_by ?? '',
    caseSensitive: Boolean(row.case_sensitive),
    enabled: Boolean(row.enabled),
    priority: row.priority ?? 0,
    updated: row.updated,
  }
}

function listLexicon({ scope = 'global' } = {}) {
  const cleanScope = normalizeLexiconScope(scope)
  return all('SELECT * FROM lexicon WHERE scope=? ORDER BY priority DESC, updated DESC, id', cleanScope).map(lexiconProjection)
}

function listEffectiveLexicon({ bookId = null } = {}) {
  const scopes = ['global']
  if (typeof bookId === 'string' && bookId.trim()) scopes.push(`book:${bookId.trim()}`)
  const placeholders = scopes.map(() => '?').join(',')
  return all(`SELECT * FROM lexicon WHERE enabled=1 AND scope IN (${placeholders}) ORDER BY priority DESC, updated DESC, id`, ...scopes).map(lexiconProjection)
}

function bumpChaptersForLexiconScope(scope) {
  if (typeof scope === 'string' && scope.startsWith('book:')) {
    const bookId = scope.slice(5)
    const idleIds = all("SELECT id FROM chapters WHERE book=? AND id NOT IN (SELECT chapter FROM jobs WHERE state IN ('queued','running','paused'))", bookId).map(r => r.id)
    run("UPDATE chapters SET rev=rev+1, accepted_plan_sig=NULL, accepted_job_id=NULL WHERE book=? AND id NOT IN (SELECT chapter FROM jobs WHERE state IN ('queued','running','paused'))", bookId)
    if (idleIds.length) invalidateDesiredAudio({ chapterIds: idleIds, modes: ['reading', 'multi'], bumpChapterRev: false })
  } else {
    const idleIds = all("SELECT id FROM chapters WHERE id NOT IN (SELECT chapter FROM jobs WHERE state IN ('queued','running','paused'))").map(r => r.id)
    run("UPDATE chapters SET rev=rev+1, accepted_plan_sig=NULL, accepted_job_id=NULL WHERE id NOT IN (SELECT chapter FROM jobs WHERE state IN ('queued','running','paused'))")
    if (idleIds.length) invalidateDesiredAudio({ chapterIds: idleIds, modes: ['reading', 'multi'], bumpChapterRev: false })
  }
}

function upsertLexicon(entry = {}) {
  const scope = normalizeLexiconScope(entry.scope ?? 'global')
  if (scope.startsWith('book:')) {
    const bookId = scope.slice(5)
    if (!get('SELECT 1 ok FROM books WHERE id=?', bookId)) throw fault('BOOK_NOT_FOUND')
  }
  const term = typeof entry.term === 'string' ? entry.term.trim() : ''
  const replacement = typeof entry.replacement === 'string' ? entry.replacement.trim() : ''
  const precededBy = typeof entry.precededBy === 'string' ? entry.precededBy.trim() : ''
  const followedBy = typeof entry.followedBy === 'string' ? entry.followedBy.trim() : ''
  if (!term || [...term].length > 128 || !replacement || [...replacement].length > 256 ||
      [...precededBy].length > 64 || [...followedBy].length > 64) {
    throw fault('INVALID_INPUT')
  }
  const caseSensitive = entry.caseSensitive ? 1 : 0
  const enabled = entry.enabled === false ? 0 : 1
  const priority = Number.isInteger(entry.priority) ? Math.max(-1000, Math.min(1000, entry.priority)) : 0
  const now = Date.now()
  const cleanId = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : ''
  if (cleanId) {
    const existing = get('SELECT id,scope FROM lexicon WHERE id=?', cleanId)
    if (!existing) throw fault('INVALID_INPUT')
    run(`UPDATE lexicon SET scope=?,term=?,replacement=?,preceded_by=?,followed_by=?,case_sensitive=?,enabled=?,priority=?,updated=? WHERE id=?`,
      scope, term, replacement, precededBy, followedBy, caseSensitive, enabled, priority, now, cleanId)
    bumpChaptersForLexiconScope(scope === existing.scope ? scope : 'global')
    return lexiconProjection(get('SELECT * FROM lexicon WHERE id=?', cleanId))
  }
  const count = get('SELECT count(*) total FROM lexicon WHERE scope=?', scope)?.total ?? 0
  if (count >= LEXICON_LIMIT_PER_SCOPE) throw fault('LEXICON_LIMIT')
  const id = randomUUID()
  run(`INSERT INTO lexicon(id,scope,term,replacement,preceded_by,followed_by,case_sensitive,enabled,priority,updated) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    id, scope, term, replacement, precededBy, followedBy, caseSensitive, enabled, priority, now)
  bumpChaptersForLexiconScope(scope)
  return lexiconProjection(get('SELECT * FROM lexicon WHERE id=?', id))
}

function deleteLexicon({ id } = {}) {
  if (typeof id !== 'string' || !id.trim()) throw fault('INVALID_INPUT')
  const cleanId = id.trim()
  const existing = get('SELECT scope FROM lexicon WHERE id=?', cleanId)
  const { changes } = run('DELETE FROM lexicon WHERE id=?', cleanId)
  if (!changes) throw fault('INVALID_INPUT')
  bumpChaptersForLexiconScope(existing?.scope ?? 'global')
  return { id: cleanId, deleted: true }
}

function consumeProposalAndApplyScriptPatch({ id, session, allowCancelPaused = false, confirmedPausedJobIds = null, confirmedPausedJobs = null } = {}) {
  if (typeof id !== 'string' || !id || typeof session !== 'string' || !session) throw fault('INVALID_INPUT')
  const row = get("SELECT payload FROM proposals WHERE id=? AND session=? AND state='pending'", id, session)
  if (!row) throw fault('PROPOSAL_NOT_FOUND')
  const payload = parse(row.payload)
  if (!payload || payload.kind !== 'script_patch' || typeof payload.chapter !== 'string' || !Array.isArray(payload.patches) || !Number.isSafeInteger(payload.expectedRev)) {
    throw fault('PROPOSAL_NOT_FOUND')
  }
  const summary = proposalSummary(payload)
  const claim = run("UPDATE proposals SET state='accepted',payload=? WHERE id=? AND session=? AND state='pending'", json(summary), id, session)
  if (claim.changes !== 1) throw fault('PROPOSAL_NOT_FOUND')

  const chap = get('SELECT id,book,rev,text,editorial FROM chapters WHERE id=?', payload.chapter)
  if (!chap) throw fault('CHAPTER_NOT_FOUND')
  if (chap.rev !== payload.expectedRev) throw fault('VERSION_CONFLICT')

  const parsedEditorial = parse(chap.editorial)
  const edVersion = segmentVersion(parsedEditorial)
  const editorial = parsedEditorial
    ? { ...parsedEditorial, version: parsedEditorial.version ?? edVersion }
    : { version: edVersion, removed: [], annotations: {} }
  const roleSet = new Set(['narrator', ...all('SELECT id FROM roles WHERE book=?', chap.book).map(r => r.id)])
  const patchById = new Map()
  for (const item of payload.patches) {
    if (Number.isSafeInteger(item?.lineId)) patchById.set(item.lineId, item)
  }

  let appliedCount = 0
  let skippedLocked = 0
  const applyLineMeta = (target, patch, allowPauseContent) => {
    let changed = false
    const next = { ...target }
    if (typeof patch.roleId === 'string' && roleSet.has(patch.roleId) && patch.roleId !== next.roleId) {
      next.roleId = patch.roleId
      changed = true
    }
    if (typeof patch.emotion === 'string' && emotions.includes(patch.emotion)) {
      if (patch.emotion !== next.emotion) {
        next.emotion = patch.emotion
        if (patch.emotion === 'neutral' && !Number.isInteger(patch.intensity)) next.intensity = 0
        else if (patch.emotion !== 'neutral' && !Number.isInteger(patch.intensity) && (next.intensity ?? 0) === 0) next.intensity = 1
        changed = true
      }
    }
    if (Number.isInteger(patch.intensity) && patch.intensity >= 0 && patch.intensity <= 2) {
      const clamped = (next.emotion ?? 'neutral') === 'neutral' ? 0 : patch.intensity
      if (clamped !== next.intensity) {
        next.intensity = clamped
        changed = true
      }
    }
    if (patch.instruct !== undefined) {
      if (patch.instruct === null || patch.instruct === '') {
        if ('instruct' in next) { delete next.instruct; changed = true }
      } else {
        const cleanInstruct = normalizeInstruct(patch.instruct)
        if (cleanInstruct && cleanInstruct !== next.instruct) {
          next.instruct = cleanInstruct
          changed = true
        }
      }
    }
    if (allowPauseContent && Number.isInteger(patch.pauseMs) && patch.pauseMs >= 50 && patch.pauseMs <= 5000) {
      const base = String(next.content ?? next.text ?? '')
      if (!base.includes(`[pause:${patch.pauseMs}ms]`)) {
        next.content = `${base}[pause:${patch.pauseMs}ms]`
        changed = true
      }
    }
    return { next, changed }
  }

  if (editorial.version === 3 && Array.isArray(editorial.lines)) {
    editorial.lines = editorial.lines.map(line => {
      const p = patchById.get(line.id)
      if (!p) return line
      if (line.manualLocked) { skippedLocked++; return line }
      const { next, changed } = applyLineMeta(line, p, true)
      if (!changed) return line
      appliedCount++
      const updated = { ...next, edited: true }
      delete updated.autoGenerated
      return updated
    })
  } else {
    const segments = segmentChapter(chap.text, editorial.removed ?? [], edVersion)
    const validIds = new Set(segments.map(seg => seg.id))
    const annotations = { ...(editorial.annotations ?? {}) }
    for (const [lineId, p] of patchById.entries()) {
      if (!validIds.has(lineId)) continue
      const prev = annotations[lineId] ?? { id: lineId, roleId: 'narrator', emotion: 'neutral', intensity: 0 }
      if (prev.manualLocked) { skippedLocked++; continue }
      const { next, changed } = applyLineMeta(prev, p, false)
      if (!changed) continue
      annotations[lineId] = { ...next, id: lineId }
      appliedCount++
    }
    editorial.annotations = annotations
  }

  let guardResult = { autoCancelledPausedJobIds: [], autoCancelledPausedCount: 0 }
  let nextRev = chap.rev
  if (appliedCount > 0) {
    guardResult = assertIdle(chap.book, chap.id, null, { allowCancelPaused, confirmedPausedJobIds, confirmedPausedJobs })
    run('UPDATE chapters SET editorial=?,rev=rev+1,accepted_plan_sig=NULL,accepted_job_id=NULL WHERE id=?', json(editorial), chap.id)
    invalidateDesiredAudio({ chapterIds: [chap.id], modes: ['multi'], bumpChapterRev: false, alwaysMarkDirty: true })
    nextRev = chap.rev + 1
  }
  return {
    kind: 'script_patch',
    chapter: chap.id,
    rev: nextRev,
    appliedCount,
    skippedLocked,
    autoCancelledPausedJobIds: guardResult.autoCancelledPausedJobIds,
    autoCancelledPausedCount: guardResult.autoCancelledPausedCount,
  }
}

function consumeProposalAndApplyLexicon({ id, session } = {}) {
  if (typeof id !== 'string' || !id || typeof session !== 'string' || !session) throw fault('INVALID_INPUT')
  const row = get("SELECT payload FROM proposals WHERE id=? AND session=? AND state='pending'", id, session)
  if (!row) throw fault('PROPOSAL_NOT_FOUND')
  const payload = parse(row.payload)
  if (!payload || payload.kind !== 'lexicon_patch' || !Array.isArray(payload.entries) || !payload.entries.length) {
    throw fault('PROPOSAL_NOT_FOUND')
  }
  const summary = proposalSummary(payload)
  const claim = run("UPDATE proposals SET state='accepted',payload=? WHERE id=? AND session=? AND state='pending'", json(summary), id, session)
  if (claim.changes !== 1) throw fault('PROPOSAL_NOT_FOUND')
  const saved = []
  for (const entry of payload.entries) {
    saved.push(upsertLexicon({ ...entry, scope: entry.scope ?? payload.scope ?? 'global' }))
  }
  return { kind: 'lexicon_patch', scope: payload.scope ?? 'global', appliedCount: saved.length, items: saved }
}

function consumeProposalAndAppendChapters({ id, session } = {}) {
  if (typeof id !== 'string' || !id || typeof session !== 'string' || !session) throw fault('INVALID_INPUT')
  const pending = get("SELECT payload FROM proposals WHERE id=? AND session=? AND state='pending'", id, session)
  if (!pending) {
    const done = get('SELECT state,payload FROM proposals WHERE id=? AND session=?', id, session)
    const payload = parse(done?.payload)
    if (done?.state === 'accepted' && payload?.kind === 'add_chapters' && payload.result) return payload.result
    throw fault('PROPOSAL_NOT_FOUND')
  }
  const payload = parse(pending.payload)
  if (!payload || payload.kind !== 'add_chapters' || !Array.isArray(payload.chapters) || !payload.chapters.length) throw fault('PROPOSAL_NOT_FOUND')
  const result = appendChapters({ book: payload.book, bookTitle: payload.bookTitle, chapters: payload.chapters })
  const summary = { ...proposalSummary(payload), result }
  const claim = run("UPDATE proposals SET state='accepted',payload=? WHERE id=? AND session=? AND state='pending'", json(summary), id, session)
  if (claim.changes !== 1) throw fault('PROPOSAL_NOT_FOUND')
  return { kind: 'add_chapters', ...result }
}

function consumeProposalAndAddNote({ id, session } = {}) {
  if (typeof id !== 'string' || !id || typeof session !== 'string' || !session) throw fault('INVALID_INPUT')
  const pending = get("SELECT payload FROM proposals WHERE id=? AND session=? AND state='pending'", id, session)
  if (!pending) {
    const done = get('SELECT state,payload FROM proposals WHERE id=? AND session=?', id, session)
    const payload = parse(done?.payload)
    if (done?.state === 'accepted' && payload?.kind === 'add_note' && payload.result) return payload.result
    throw fault('PROPOSAL_NOT_FOUND')
  }
  const payload = parse(pending.payload)
  if (!payload || payload.kind !== 'add_note' || typeof payload.quote !== 'string') throw fault('PROPOSAL_NOT_FOUND')
  const result = saveNote({
    book: payload.book, chapter: payload.chapter, quote: payload.quote, body: payload.body,
    speaker: payload.speaker, partIndex: payload.partIndex, charOffset: payload.charOffset,
  })
  const summary = { ...proposalSummary(payload), result }
  const claim = run("UPDATE proposals SET state='accepted',payload=? WHERE id=? AND session=? AND state='pending'", json(summary), id, session)
  if (claim.changes !== 1) throw fault('PROPOSAL_NOT_FOUND')
  return { kind: 'add_note', ...result }
}

const ALLOWED_ENGINE_REF = ref => ref === 'edge' || ref === 'laivox' || isCustomEngineId(ref)

function sanitizeVoiceMapList(rawList) {
  if (!Array.isArray(rawList)) return []
  const out = []
  const seen = new Set()
  for (const item of rawList.slice(0, 200)) {
    if (!item || typeof item !== 'object') continue
    const rolePattern = typeof item.rolePattern === 'string' ? item.rolePattern.trim().slice(0, 64) : ''
    const engineRef = typeof item.engineRef === 'string' ? item.engineRef.trim().slice(0, 80) : ''
    const voiceId = typeof item.voiceId === 'string' ? item.voiceId.trim().slice(0, 128) : ''
    const slot = item.slot === 'override' ? 'override' : 'primary'
    if (!rolePattern || !engineRef || !voiceId || !ALLOWED_ENGINE_REF(engineRef)) continue
    const sig = `${roleNameKey(rolePattern)}\0${slot}\0${engineRef}`
    if (seen.has(sig)) continue
    seen.add(sig)
    out.push({
      rolePattern,
      engineRef,
      voiceId,
      slot,
      ...(typeof item.instruct === 'string' && item.instruct.trim() ? { instruct: item.instruct.trim().slice(0, 120) } : {}),
      ...(Number.isFinite(item.rate) ? { rate: item.rate } : {}),
    })
  }
  return out
}

function sanitizePresetLexiconList(rawList) {
  if (!Array.isArray(rawList)) return []
  const out = []
  for (const item of rawList.slice(0, 500)) {
    if (!item || typeof item !== 'object') continue
    const term = typeof item.term === 'string' ? item.term.trim().slice(0, 128) : ''
    const replacement = typeof item.replacement === 'string' ? item.replacement.trim().slice(0, 256) : ''
    if (!term || !replacement) continue
    out.push({
      term,
      replacement,
      precededBy: typeof item.precededBy === 'string' ? item.precededBy.trim().slice(0, 64) : '',
      followedBy: typeof item.followedBy === 'string' ? item.followedBy.trim().slice(0, 64) : '',
      caseSensitive: Boolean(item.caseSensitive),
      enabled: item.enabled !== false,
      priority: Number.isInteger(item.priority) ? Math.max(-1000, Math.min(1000, item.priority)) : 0,
    })
  }
  return out
}

function sanitizePresetAudioDsp(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const clampGap = v => Number.isInteger(v) ? Math.max(0, Math.min(2000, v)) : 0
  const loudnessTarget = src.loudnessTarget === undefined
    ? DEFAULT_LOUDNESS_TARGET
    : (['off', 'podcast', 'audiobook'].includes(src.loudnessTarget) ? src.loudnessTarget : 'off')
  return {
    trimSilence: Boolean(src.trimSilence),
    lineGapMs: clampGap(src.lineGapMs),
    speakerGapMs: clampGap(src.speakerGapMs),
    paragraphGapMs: clampGap(src.paragraphGapMs),
    loudnessTarget,
  }
}

function presetProjection(row) {
  if (!row) return null
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? '',
    defaultEngine: row.default_engine,
    defaultMode: row.default_mode,
    voiceMap: parse(row.voice_map_json) ?? [],
    lexicon: parse(row.lexicon_ids_json) ?? [],
    audioDsp: sanitizePresetAudioDsp(parse(row.audio_dsp_json)),
    isDefault: Boolean(row.is_default),
    updated: row.updated,
  }
}

function listPresets() {
  return all('SELECT * FROM presets ORDER BY is_default DESC, updated DESC, name').map(presetProjection)
}

function getPreset({ id } = {}) {
  if (typeof id !== 'string' || !id.trim()) throw fault('INVALID_INPUT')
  const row = get('SELECT * FROM presets WHERE id=?', id.trim())
  if (!row) throw fault('PRESET_NOT_FOUND')
  return presetProjection(row)
}

function upsertPreset(entry = {}) {
  const name = typeof entry.name === 'string' ? entry.name.trim() : ''
  const defaultEngine = typeof entry.defaultEngine === 'string' ? entry.defaultEngine.trim() : 'edge'
  const defaultMode = ['reading', 'multi'].includes(entry.defaultMode) ? entry.defaultMode : 'multi'
  if (!name || [...name].length > 64 || !defaultEngine) throw fault('INVALID_INPUT')
  const description = typeof entry.description === 'string' ? entry.description.trim().slice(0, 240) : ''
  const voiceMap = sanitizeVoiceMapList(entry.voiceMap)
  const lexicon = sanitizePresetLexiconList(entry.lexicon)
  const audioDsp = sanitizePresetAudioDsp(entry.audioDsp)
  const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : randomUUID()
  const existing = get('SELECT is_default FROM presets WHERE id=?', id)
  const isDefault = entry.isDefault === undefined ? (existing ? existing.is_default : 0) : (entry.isDefault === true ? 1 : 0)
  const now = Date.now()
  if (isDefault) run('UPDATE presets SET is_default=0 WHERE is_default<>0 AND id<>?', id)
  run(`INSERT INTO presets(id,name,description,default_engine,default_mode,voice_map_json,lexicon_ids_json,audio_dsp_json,is_default,updated)
    VALUES(?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name,description=excluded.description,default_engine=excluded.default_engine,
      default_mode=excluded.default_mode,voice_map_json=excluded.voice_map_json,lexicon_ids_json=excluded.lexicon_ids_json,
      audio_dsp_json=excluded.audio_dsp_json,is_default=excluded.is_default,updated=excluded.updated`,
  id, name, description, defaultEngine, defaultMode, json(voiceMap), json(lexicon), json(audioDsp), isDefault, now)
  return presetProjection(get('SELECT * FROM presets WHERE id=?', id))
}

function deletePreset({ id } = {}) {
  if (typeof id !== 'string' || !id.trim()) throw fault('INVALID_INPUT')
  const cleanId = id.trim()
  const { changes } = run('DELETE FROM presets WHERE id=?', cleanId)
  if (!changes) throw fault('PRESET_NOT_FOUND')
  return { id: cleanId, deleted: true }
}

function setDefaultPreset({ id } = {}) {
  if (typeof id !== 'string' || !id.trim()) throw fault('INVALID_INPUT')
  const cleanId = id.trim()
  const row = get('SELECT id FROM presets WHERE id=?', cleanId)
  if (!row) throw fault('PRESET_NOT_FOUND')
  run('UPDATE presets SET is_default=0 WHERE is_default<>0')
  run('UPDATE presets SET is_default=1, updated=? WHERE id=?', Date.now(), cleanId)
  return presetProjection(get('SELECT * FROM presets WHERE id=?', cleanId))
}

function extractPresetFromBook({ book, name, description = '', isDefault = false } = {}) {
  if (typeof book !== 'string' || !book.trim()) throw fault('INVALID_INPUT')
  const bookId = book.trim()
  const bookRow = get('SELECT id,title,default_engine FROM books WHERE id=? AND NOT EXISTS(SELECT 1 FROM chat_readings WHERE book=?)', bookId, bookId)
  if (!bookRow) throw fault('BOOK_NOT_FOUND')
  const currentSettings = settings().values
  const roles = all('SELECT id,name,voices FROM roles WHERE book=? ORDER BY rowid', bookId)
  const voiceMap = []
  for (const role of roles) {
    const voices = parse(role.voices) ?? {}
    if (voices.override?.engine && voices.override?.voiceId) {
      voiceMap.push({ rolePattern: role.name, engineRef: voices.override.engine, voiceId: voices.override.voiceId, slot: 'override' })
    }
    for (const [engineKey, voiceId] of Object.entries(voices)) {
      if (!isEngineVoiceKey(engineKey) || typeof voiceId !== 'string' || !voiceId) continue
      voiceMap.push({ rolePattern: role.name, engineRef: engineKey, voiceId, slot: 'primary' })
    }
  }
  const lexicon = all("SELECT term,replacement,preceded_by,followed_by,case_sensitive,enabled,priority FROM lexicon WHERE scope=? AND enabled=1 ORDER BY priority DESC, updated DESC", `book:${bookId}`)
    .map(row => ({
      term: row.term,
      replacement: row.replacement,
      precededBy: row.preceded_by ?? '',
      followedBy: row.followed_by ?? '',
      caseSensitive: Boolean(row.case_sensitive),
      enabled: true,
      priority: row.priority ?? 0,
    }))
  const presetName = typeof name === 'string' && name.trim() ? name.trim().slice(0, 64) : `${bookRow.title} 配方`.slice(0, 64)
  return upsertPreset({
    name: presetName,
    description,
    defaultEngine: bookRow.default_engine ?? currentSettings.engine ?? 'edge',
    defaultMode: currentSettings.mode ?? 'multi',
    voiceMap,
    lexicon,
    audioDsp: currentSettings.audioDsp,
    isDefault,
  })
}

function applyPresetVoiceMapToRoles(bookId, voiceMap, { overwriteVoices = false, defaultEngine = null, dryRun = false } = {}) {
  const roleObjs = all('SELECT id,name,gender,age,voices,meta FROM roles WHERE book=? ORDER BY rowid', bookId)
    .map(r => ({ ...r, voices: parse(r.voices) ?? {}, meta: parse(r.meta) }))
  const projected = projectPresetVoiceMap({
    roles: roleObjs,
    voiceMap,
    overwriteVoices,
    defaultEngine,
    narrator,
  })
  if (!dryRun) {
    for (const write of projected.plannedWrites) {
      run(`INSERT INTO roles(book,id,name,gender,age,voices) VALUES(?,?,?,?,?,?)
        ON CONFLICT(book,id) DO UPDATE SET voices=excluded.voices`,
      bookId, write.id, write.name, write.gender, write.age, json(write.voices))
    }
  }
  return {
    appliedVoices: projected.appliedVoices,
    skippedLockedRoles: projected.skippedLockedRoles,
    touchedNarrator: projected.touchedNarrator,
    touchedRoleIds: projected.touchedRoleIds,
    plannedWrites: projected.plannedWrites,
  }
}

function applyPresetToBook({ presetId, book, overwriteVoices = false, applyDsp = false, allowCancelPaused = false, confirmedPausedJobIds = null, confirmedPausedJobs = null } = {}) {
  const policy = parseAllowCancelPausedPolicy(allowCancelPaused)
  if (typeof presetId !== 'string' || !presetId.trim() || typeof book !== 'string' || !book.trim()) throw fault('INVALID_INPUT')
  const presetRow = get('SELECT * FROM presets WHERE id=?', presetId.trim())
  if (!presetRow) throw fault('PRESET_NOT_FOUND')
  const bookId = book.trim()
  const bookRow = get('SELECT id, default_engine FROM books WHERE id=? AND NOT EXISTS(SELECT 1 FROM chat_readings WHERE book=?)', bookId, bookId)
  if (!bookRow) throw fault('BOOK_NOT_FOUND')
  const preset = presetProjection(presetRow)
  const effectiveDefaultEngine = bookRow.default_engine ?? settings().values?.engine ?? preset.defaultEngine ?? 'edge'

  // 同一事务内先计算真实变更（跳过 locked 角色、算新增词典与 DSP 变化），再按真实影响范围执行守卫
  const voicePlan = applyPresetVoiceMapToRoles(bookId, preset.voiceMap, { overwriteVoices, defaultEngine: effectiveDefaultEngine, dryRun: true })
  const existingRules = all('SELECT term,replacement,preceded_by,followed_by FROM lexicon WHERE scope IN (?, ?)', 'global', `book:${bookId}`)
  const ruleKey = r => `${r.term}\0${r.replacement}\0${r.precededBy ?? r.preceded_by ?? ''}\0${r.followedBy ?? r.followed_by ?? ''}`
  const existingSet = new Set(existingRules.map(ruleKey))
  const currentLexiconCount = get('SELECT count(*) total FROM lexicon WHERE scope=?', `book:${bookId}`)?.total ?? 0
  const lexiconToAdd = []
  for (const item of preset.lexicon) {
    if (existingSet.has(ruleKey(item))) continue
    if (currentLexiconCount + lexiconToAdd.length >= LEXICON_LIMIT_PER_SCOPE) break
    existingSet.add(ruleKey(item))
    lexiconToAdd.push(item)
  }
  const currentSettings = applyDsp ? settings() : null
  const dspChanged = Boolean(applyDsp && json(preset.audioDsp) !== json(currentSettings?.values?.audioDsp))

  if (voicePlan.appliedVoices === 0 && lexiconToAdd.length === 0 && !dspChanged) {
    return {
      book: bookId,
      presetId: preset.id,
      appliedVoices: 0,
      skippedLockedRoles: voicePlan.skippedLockedRoles,
      addedLexiconCount: 0,
      autoCancelledPausedJobIds: [],
      autoCancelledPausedCount: 0,
    }
  }

  let guardResult = { autoCancelledPausedJobIds: [], autoCancelledPausedCount: 0 }
  let presetAffectedChapterIds = []
  if (lexiconToAdd.length > 0 || dspChanged || voicePlan.touchedNarrator || !SCOPED_ROLE_REV) {
    guardResult = assertIdle(bookId, null, null, { allowCancelPaused: policy, confirmedPausedJobIds, confirmedPausedJobs })
  } else if (voicePlan.touchedRoleIds.size > 0) {
    const needles = [...voicePlan.touchedRoleIds].map(roleId => '"roleId":' + JSON.stringify(roleId))
    const roleClause = needles.map(() => "instr(ifnull(editorial,''), ?) > 0").join(' OR ')
    presetAffectedChapterIds = all(`SELECT id FROM chapters WHERE book=? AND (${roleClause})`, bookId, ...needles).map(r => r.id)
    if (presetAffectedChapterIds.length) {
      guardResult = guardAffectedRoleTasks(bookId, presetAffectedChapterIds, {
        allowCancelPaused: policy,
        mode: 'multi',
        excludeCastOnly: false,
        confirmedPausedJobIds,
        confirmedPausedJobs,
        changedRoles: voicePlan.touchedRoleIds,
      })
    }
  }

  for (const write of voicePlan.plannedWrites) {
    run(`INSERT INTO roles(book,id,name,gender,age,voices) VALUES(?,?,?,?,?,?)
      ON CONFLICT(book,id) DO UPDATE SET voices=excluded.voices`,
    bookId, write.id, write.name, write.gender, write.age, json(write.voices))
  }
  const { appliedVoices, skippedLockedRoles, touchedNarrator, touchedRoleIds } = voicePlan
  if (appliedVoices > 0) {
    run('UPDATE books SET roles_rev=roles_rev+1 WHERE id=?', bookId)
    if (!SCOPED_ROLE_REV || touchedNarrator) {
      run('UPDATE chapters SET rev=rev+1, accepted_plan_sig=NULL, accepted_job_id=NULL WHERE book=?', bookId)
      invalidateDesiredAudio({ book: bookId, modes: ['reading', 'multi'], bumpChapterRev: false, alwaysMarkDirty: true })
    } else if (touchedRoleIds.size) {
      const needles = [...touchedRoleIds].map(roleId => '"roleId":' + JSON.stringify(roleId))
      const roleClause = needles.map(() => "instr(ifnull(editorial,''), ?) > 0").join(' OR ')
      run(`UPDATE chapters SET rev=rev+1, accepted_plan_sig=NULL, accepted_job_id=NULL WHERE book=? AND (${roleClause})`, bookId, ...needles)
      if (presetAffectedChapterIds.length) {
        invalidateDesiredAudio({ chapterIds: presetAffectedChapterIds, modes: ['multi'], bumpChapterRev: false, alwaysMarkDirty: true })
      }
    }
  }

  let addedLexiconCount = 0
  for (const item of lexiconToAdd) {
    run(`INSERT INTO lexicon(id,scope,term,replacement,preceded_by,followed_by,case_sensitive,enabled,priority,updated) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      randomUUID(), `book:${bookId}`, item.term, item.replacement, item.precededBy ?? '', item.followedBy ?? '',
      item.caseSensitive ? 1 : 0, item.enabled === false ? 0 : 1, item.priority ?? 0, Date.now())
    addedLexiconCount += 1
  }
  if (addedLexiconCount > 0) {
    bumpChaptersForLexiconScope(`book:${bookId}`)
    invalidateDesiredAudio({ book: bookId, modes: ['reading', 'multi'], bumpChapterRev: false, alwaysMarkDirty: true })
  }
  if (dspChanged) {
    invalidateDesiredAudio({ book: bookId, modes: ['reading', 'multi'], bumpChapterRev: false, alwaysMarkDirty: true })
  }

  let settingsResult = null
  if (applyDsp) {
    settingsResult = saveSettings({ expected: currentSettings.revision, changes: { audioDsp: preset.audioDsp } })
  }

  return {
    book: bookId,
    presetId: preset.id,
    appliedVoices,
    skippedLockedRoles,
    addedLexiconCount,
    autoCancelledPausedJobIds: guardResult.autoCancelledPausedJobIds,
    autoCancelledPausedCount: guardResult.autoCancelledPausedCount,
    ...(settingsResult ? { settingsRevision: settingsResult.revision } : {}),
  }
}

function applyPresetRolesForActiveJob({ presetId, book } = {}) {
  if (typeof presetId !== 'string' || !presetId.trim() || typeof book !== 'string' || !book.trim()) return { appliedVoices: 0 }
  const presetRow = get('SELECT * FROM presets WHERE id=?', presetId.trim())
  if (!presetRow) return { appliedVoices: 0 }
  const bookId = book.trim()
  const bookRow = get('SELECT default_engine FROM books WHERE id=?', bookId)
  const preset = presetProjection(presetRow)
  const effectiveDefaultEngine = bookRow?.default_engine ?? settings().values?.engine ?? preset.defaultEngine ?? 'edge'
  const { appliedVoices } = applyPresetVoiceMapToRoles(bookId, preset.voiceMap, { overwriteVoices: false, defaultEngine: effectiveDefaultEngine })
  if (appliedVoices > 0) run('UPDATE books SET roles_rev=roles_rev+1 WHERE id=?', bookId)
  return { appliedVoices }
}

const BATCH_STATES = new Set(['running', 'paused', 'completed', 'partial_failed', 'failed', 'cancelled'])

function batchRunProjection(row) {
  if (!row) return null
  return {
    id: row.id,
    book: row.book,
    presetId: row.preset_id ?? null,
    jobIds: parse(row.job_ids_json) ?? [],
    failedChapters: row.failed_chapters ? (parse(row.failed_chapters) ?? []) : [],
    snapshot: row.snapshot_json ? (parse(row.snapshot_json) ?? {}) : {},
    state: row.state,
    created: row.created,
    updated: row.updated,
  }
}

function createBatchRun({ id = randomUUID(), book, presetId = null, jobIds = [], failedChapters = [], state = 'running', snapshot = null, claimOnly = false } = {}) {
  if (typeof book !== 'string' || !book.trim() || !Array.isArray(jobIds)) throw fault('INVALID_INPUT')
  const now = Date.now()
  const cleanId = typeof id === 'string' && id.trim() ? id.trim() : randomUUID()
  if (claimOnly) {
    if (get('SELECT id FROM batch_runs WHERE id=?', cleanId)) throw fault('OPERATION_ID_REUSED')
    if (get("SELECT id FROM batch_runs WHERE book=? AND state='running'", book.trim())) throw fault('BATCH_ALREADY_RUNNING')
  }
  const cleanState = BATCH_STATES.has(state) ? state : 'running'
  const cleanFailed = Array.isArray(failedChapters) ? failedChapters : []
  const cleanSnapshot = snapshot && typeof snapshot === 'object' ? snapshot : {}
  run(`INSERT INTO batch_runs(id,book,preset_id,job_ids_json,failed_chapters,state,created,updated,snapshot_json) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET preset_id=excluded.preset_id,job_ids_json=excluded.job_ids_json,failed_chapters=excluded.failed_chapters,state=excluded.state,updated=excluded.updated,snapshot_json=excluded.snapshot_json`,
  cleanId, book.trim(), presetId ?? null, json(jobIds), json(cleanFailed), cleanState, now, now, json(cleanSnapshot))
  return batchRunProjection(get('SELECT * FROM batch_runs WHERE id=?', cleanId))
}

function getBatchRun({ id } = {}) {
  if (typeof id !== 'string' || !id.trim()) throw fault('INVALID_INPUT')
  const row = get('SELECT * FROM batch_runs WHERE id=?', id.trim())
  return batchRunProjection(row)
}

function listBatchRuns({ book = null, limit = 20 } = {}) {
  const cleanLimit = Math.min(100, Math.max(1, Number.isInteger(limit) ? limit : 20))
  if (typeof book === 'string' && book.trim()) {
    return all('SELECT * FROM batch_runs WHERE book=? ORDER BY created DESC, rowid DESC LIMIT ?', book.trim(), cleanLimit).map(batchRunProjection)
  }
  return all('SELECT * FROM batch_runs ORDER BY created DESC, rowid DESC LIMIT ?', cleanLimit).map(batchRunProjection)
}

function updateBatchRunState({ id, state, jobIds, failedChapters, snapshot } = {}) {
  if (typeof id !== 'string' || !id.trim()) throw fault('INVALID_INPUT')
  const existing = get('SELECT * FROM batch_runs WHERE id=?', id.trim())
  if (!existing) throw fault('BATCH_NOT_FOUND')
  if (existing.state === 'cancelled' && state && state !== 'cancelled') throw fault('JOB_STATE_CHANGED')
  const nextState = BATCH_STATES.has(state) ? state : existing.state
  const nextJobIds = Array.isArray(jobIds) ? json(jobIds) : existing.job_ids_json
  const nextFailed = Array.isArray(failedChapters) ? json(failedChapters) : (existing.failed_chapters ?? '[]')
  const nextSnapshot = snapshot && typeof snapshot === 'object' ? json(snapshot) : existing.snapshot_json
  run('UPDATE batch_runs SET state=?, job_ids_json=?, failed_chapters=?, snapshot_json=?, updated=? WHERE id=?', nextState, nextJobIds, nextFailed, nextSnapshot, Date.now(), id.trim())
  return batchRunProjection(get('SELECT * FROM batch_runs WHERE id=?', id.trim()))
}

function segmentAudio({ jobId, partIndex, expectedKeyHash = null } = {}) {
  if (typeof jobId !== 'string' || !jobId.trim() || !Number.isInteger(partIndex) || partIndex < 0) return null
  const job = get('SELECT chapter, progress FROM jobs WHERE id=?', jobId.trim())
  if (!job) return null
  const parts = parse(job.progress)?.parts
  if (!Array.isArray(parts) || !parts.length) return null
  let part = parts[partIndex]
  const cleanHash = typeof expectedKeyHash === 'string' && expectedKeyHash.trim() ? expectedKeyHash.trim() : null
  const hashOf = key => typeof key === 'string' && key ? createHash('sha256').update(key).digest('hex').slice(0, 16) : ''
  if (cleanHash && (!part || hashOf(part.key) !== cleanHash)) {
    const matched = parts.find(item => hashOf(item?.key) === cleanHash)
    if (matched) part = matched
  }
  if (!part?.key) return null
  const row = get('SELECT rate,channels,bytes,pcm,codec,frames,trim_start AS trimStart,write_id AS writeId,engine FROM audio WHERE chapter=? AND key=?', job.chapter, part.key)
  if (!row) return null
  return { chapter: job.chapter, key: part.key, keyHash: hashOf(part.key), ...row }
}

function importArchiveAtomic({ bookTitle, defaultEngine = null, readingVoices = null, editorialProvider = 'builtin', voiceRule = 2, roles = [], lexicon = [], preset = null, chapters = [] } = {}) {
  const title = typeof bookTitle === 'string' && bookTitle.trim() ? bookTitle.trim().slice(0, 180) : ''
  if (!title || !Array.isArray(chapters) || !chapters.length || chapters.length > 5000) throw fault('INVALID_INPUT')

  let totalAudioBytes = 0
  for (const ch of chapters) {
    for (const audio of ch.audioItems ?? []) {
      const len = audio?.payload?.byteLength ?? 0
      if (!len || !Number.isInteger(audio.rate) || !Number.isInteger(audio.channels)) throw fault('ARCHIVE_CORRUPT')
      totalAudioBytes += len
    }
  }
  if (totalAudioBytes > 0) {
    const used = get('SELECT used FROM audio_usage')?.used ?? 0
    if (used + totalAudioBytes > audioLimit) throw fault('AUDIO_LIMIT')
  }

  const now = Date.now()
  const bookId = randomUUID()
  const fallbackDef = typeof settings().values?.engine === 'string' && settings().values.engine.trim() ? settings().values.engine.trim() : 'edge'
  const cleanDefaultEngine = typeof defaultEngine === 'string' && defaultEngine.trim() ? defaultEngine.trim().slice(0, 64) : fallbackDef
  const cleanEditorialProvider = typeof editorialProvider === 'string' && editorialProvider.trim() ? editorialProvider.trim().slice(0, 64) : null
  const narratorRole = roles.find(r => r?.id === 'narrator')
  const cleanedReadingVoices = sanitizeReadingVoices(readingVoices ?? narratorRole?.voices ?? null)
  const readingVoicesJson = Object.keys(cleanedReadingVoices).length ? json(cleanedReadingVoices) : null
  run('INSERT INTO books(id,title,fingerprint,created,roles_rev,voice_rule,default_engine,editorial_provider,reading_voices) VALUES(?,?,NULL,?,0,?,?,?,?)',
    bookId, title, now, Number.isInteger(voiceRule) ? voiceRule : VOICE_RULE_LATEST, cleanDefaultEngine, cleanEditorialProvider, readingVoicesJson)

  for (const role of roles) {
    if (!role?.id || !role?.name) continue
    run(`INSERT INTO roles(book,id,name,gender,age,voices,meta) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(book,id) DO UPDATE SET name=excluded.name,gender=excluded.gender,age=excluded.age,voices=excluded.voices,meta=excluded.meta`,
    bookId, role.id, role.name, role.gender ?? '', ROLE_AGES.includes(role.age) ? role.age : '', json(role.voices ?? {}), role.meta == null ? null : json(role.meta))
  }

  let importedChapters = 0
  let importedAudios = 0
  let firstChapterId = null
  const ordered = [...chapters].sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0))
  for (let i = 0; i < ordered.length; i++) {
    const ch = ordered[i]
    if (typeof ch.text !== 'string') throw fault('INVALID_INPUT')
    const chId = randomUUID()
    if (!firstChapterId) firstChapterId = chId
    const chTitle = typeof ch.title === 'string' && ch.title.trim() ? ch.title.trim().slice(0, 180) : `第 ${i + 1} 章`
    const editorialJson = ch.editorial ? json(ch.editorial) : null
    run('INSERT INTO chapters(id,book,ordinal,title,text,rev,editorial,playback,characters,playback_rev) VALUES(?,?,?,?,?,1,?,NULL,length(?),0)',
      chId, bookId, i + 1, chTitle, ch.text, editorialJson, ch.text)
    importedChapters += 1

    const audioItems = Array.isArray(ch.audioItems) ? ch.audioItems : []
    if (audioItems.length > 0) {
      const jobId = randomUUID()
      const parts = audioItems.map((item, idx) => ({
        id: idx,
        start: item.start ?? 0,
        end: item.end ?? 0,
        text: item.text ?? '',
        roleId: item.roleId ?? 'narrator',
        emotion: 'neutral',
        intensity: 0,
        voiceId: item.engine ?? 'edge',
        engine: item.engine ?? 'edge',
        key: item.key,
      }))
      const engine = audioItems.some(item => item.engine === 'laivox') ? 'laivox' : (audioItems[0].engine ?? 'edge')
      run("INSERT INTO jobs(id,chapter,rev,session,state,spec,progress,created,completed_at,priority) VALUES(?,?,1,NULL,'completed',?,?,?,?,0)",
        jobId, chId,
        json({ engine, mode: 'multi', purpose: 'generate', clean: false, cast: false, reuse: false }),
        json({ stage: 'synthesizing', parts }),
        now + i, now + i)
      for (const item of audioItems) {
        const buf = Buffer.from(item.payload.buffer, item.payload.byteOffset, item.payload.byteLength)
        const codec = item.codec === 'mp3' || item.codec === 'wav' ? item.codec : 'pcm'
        run('INSERT INTO audio(chapter,key,rate,channels,bytes,pcm,codec,frames,trim_start,write_id,engine) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
          chId, item.key, item.rate, item.channels, buf.length, buf, codec,
          Number.isInteger(item.frames) ? item.frames : null,
          Number.isInteger(item.trimStart) ? item.trimStart : null,
          null,
          item.engine ?? null)
        importedAudios += 1
      }
    }
  }

  let importedLexicon = 0
  for (const rule of lexicon) {
    if (!rule?.term || !rule?.replacement) continue
    const count = get('SELECT count(*) total FROM lexicon WHERE scope=?', `book:${bookId}`)?.total ?? 0
    if (count >= LEXICON_LIMIT_PER_SCOPE) break
    run(`INSERT INTO lexicon(id,scope,term,replacement,preceded_by,followed_by,case_sensitive,enabled,priority,updated) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      randomUUID(), `book:${bookId}`, String(rule.term).slice(0, 128), String(rule.replacement).slice(0, 256),
      String(rule.precededBy ?? '').slice(0, 64), String(rule.followedBy ?? '').slice(0, 64),
      rule.caseSensitive ? 1 : 0, rule.enabled === false ? 0 : 1, Number.isInteger(rule.priority) ? rule.priority : 0, now)
    importedLexicon += 1
  }

  let savedPreset = null
  if (preset && typeof preset === 'object') {
    const safeName = [...String(preset.name || `${title} 配方`)].slice(0, 64).join('')
    savedPreset = upsertPreset({
      name: safeName,
      description: preset.description ?? '',
      defaultEngine: preset.defaultEngine ?? 'edge',
      defaultMode: preset.defaultMode ?? 'multi',
      voiceMap: preset.voiceMap ?? [],
      lexicon: preset.lexicon ?? lexicon,
      audioDsp: preset.audioDsp,
      isDefault: false,
    })
  }

  return {
    bookId,
    bookTitle: title,
    firstChapterId,
    chapters: importedChapters,
    audios: importedAudios,
    lexicon: importedLexicon,
    presetId: savedPreset?.id ?? null,
  }
}

const GENERIC_PROVISIONAL_ROLE_NAMES = new Set([
  '男人', '女人', '陌生人', '神秘人', '老人', '少年', '少女', '男子', '女子', '路人', '声音', '未知角色',
])

function normalizeCloudAge(raw) {
  const val = String(raw ?? '').trim().toLowerCase()
  if (!val) return ''
  if (val === 'child' || val === '儿童' || val === '幼年') return 'child'
  if (val === 'teen' || val === '少年' || val === 'adolescent') return 'teen'
  if (val === 'young' || val === '青年' || val === 'adult') return 'young'
  if (val === 'middle' || val === '中年') return 'middle'
  if (val === 'elder' || val === '老年' || val === 'senior') return 'elder'
  return ''
}

function sanitizeMetaText(value, limit) {
  return typeof value === 'string' && value.trim() ? value.normalize('NFKC').trim().slice(0, limit) : ''
}

function sanitizeEditableMeta(existingMeta, patchMeta, selfName) {
  const base = existingMeta && typeof existingMeta === 'object' && !Array.isArray(existingMeta) ? { ...existingMeta } : {}
  if (patchMeta === null) {
    delete base.aliases
    delete base.personality
    delete base.stableIdentity
    delete base.qwenVoiceDesign
    return Object.keys(base).length ? base : null
  }
  if (Object.hasOwn(patchMeta, 'aliases')) {
    if (patchMeta.aliases === null) delete base.aliases
    else if (Array.isArray(patchMeta.aliases)) {
      const nextAliases = mergeAliases([], patchMeta.aliases, selfName)
      if (nextAliases.length) base.aliases = nextAliases
      else delete base.aliases
    } else throw fault('INVALID_INPUT')
  }
  const textRules = [
    ['personality', 200],
    ['stableIdentity', 200],
    ['qwenVoiceDesign', 300],
    ['timbreNote', 200],
  ]
  for (const [key, limit] of textRules) {
    if (!Object.hasOwn(patchMeta, key)) continue
    if (patchMeta[key] !== null && typeof patchMeta[key] !== 'string') throw fault('INVALID_INPUT')
    const cleaned = sanitizeMetaText(patchMeta[key], limit)
    if (cleaned) base[key] = cleaned
    else delete base[key]
  }
  return Object.keys(base).length ? base : null
}

function mergeChapterMentionLists(targetList, sourceList) {
  const out = []
  const seen = new Set()
  for (const item of [...(Array.isArray(targetList) ? targetList : []), ...(Array.isArray(sourceList) ? sourceList : [])]) {
    if (!item || typeof item !== 'object') continue
    const name = sanitizeMetaText(item.name, 48)
    if (!name) continue
    const kind = item.kind === 'form' ? 'form' : 'reference'
    const key = kind + ':' + roleNameKey(name)
    if (seen.has(key)) continue
    seen.add(key)
    const evidence = sanitizeMetaText(item.evidence, 160)
    out.push({ name, kind, ...(evidence ? { evidence } : {}) })
    if (out.length >= 8) break
  }
  return out
}

function mergeAliases(existingList, extras, selfName) {
  return mergeRoleAliases(existingList, extras, selfName)
}

function mergeCloudRoles({ book, characters } = {}) {
  if (typeof book !== 'string' || !book.trim() || !Array.isArray(characters)) throw fault('INVALID_INPUT')
  const bookId = book.trim()
  if (!get('SELECT id FROM books WHERE id=?', bookId)) throw fault('BOOK_NOT_FOUND')
  const rows = all('SELECT id,name,gender,age,voices,meta FROM roles WHERE book=? ORDER BY rowid', bookId)
    .map(row => ({
      id: row.id,
      name: row.name,
      gender: row.gender ?? '',
      age: row.age ?? '',
      voices: parse(row.voices) ?? {},
      meta: parse(row.meta) ?? null,
    }))
  const byId = new Map(rows.map(r => [r.id, r]))
  const byCharId = {}
  const byName = {}
  let changed = false

  const nameTaken = (candidateName, ignoreId) => {
    const k = roleNameKey(candidateName)
    if (k === roleNameKey(narrator.name)) return true
    for (const r of rows) {
      if (r.id !== ignoreId && roleNameKey(r.name) === k) return true
    }
    return false
  }

  for (const char of characters) {
    if (!char || typeof char !== 'object') continue
    const rawName = String(char.name ?? '').normalize('NFKC').trim().slice(0, 48)
    if (!rawName) continue
    const rawKey = roleNameKey(rawName)
    if (!rawKey || rawKey === roleNameKey(narrator.name) || rawKey === 'narrator') continue
    const charId = typeof char.character_id === 'string' && char.character_id.trim() ? char.character_id.trim().slice(0, 64) : ''
    const charAliases = Array.isArray(char.aliases)
      ? char.aliases.map(a => String(a ?? '').normalize('NFKC').trim().slice(0, 48)).filter(Boolean)
      : []
    const match = matchCloudRole(rows, char, { narratorId: narrator.id })
    if (match.skip) continue
    const matched = match.matched

    const gender = normalizeGender(char.gender)
    const age = normalizeCloudAge(char.age_group ?? char.age)
    const personality = sanitizeMetaText(char.personality, 200)
    const stableIdentity = sanitizeMetaText(char.stable_identity, 200)
    const qwenVoiceDesign = sanitizeMetaText(char.qwen_voice_design, 300)
    const sampleText = sanitizeMetaText(char.sample_text, 80)

    if (matched) {
      const prevJson = json({ name: matched.name, gender: matched.gender, age: matched.age, meta: matched.meta })
      let nextName = matched.name
      const extraAliases = [...charAliases]
      if (GENERIC_PROVISIONAL_ROLE_NAMES.has(matched.name) && !GENERIC_PROVISIONAL_ROLE_NAMES.has(rawName) && !isGenericRoleName(rawName) && !nameTaken(rawName, matched.id)) {
        extraAliases.unshift(matched.name)
        nextName = rawName
      } else if (roleNameKey(matched.name) !== rawKey) {
        extraAliases.unshift(rawName)
      }
      const nextGender = matched.gender || gender
      const nextAge = matched.age || age
      const prevMeta = matched.meta && typeof matched.meta === 'object' ? matched.meta : {}
      const nextAliases = mergeAliases(prevMeta.aliases, extraAliases, nextName)
      const nextMeta = {
        ...prevMeta,
        ...(prevMeta.cloudCharacterId || charId ? { cloudCharacterId: prevMeta.cloudCharacterId || charId } : {}),
        ...(nextAliases.length ? { aliases: nextAliases } : {}),
        ...(personality || prevMeta.personality ? { personality: personality || prevMeta.personality } : {}),
        ...(stableIdentity || prevMeta.stableIdentity ? { stableIdentity: stableIdentity || prevMeta.stableIdentity } : {}),
        ...(qwenVoiceDesign || prevMeta.qwenVoiceDesign ? { qwenVoiceDesign: qwenVoiceDesign || prevMeta.qwenVoiceDesign } : {}),
        ...(sampleText || prevMeta.sampleText ? { sampleText: sampleText || prevMeta.sampleText } : {}),
      }
      const nextMetaVal = Object.keys(nextMeta).length ? nextMeta : null
      if (json({ name: nextName, gender: nextGender, age: nextAge, meta: nextMetaVal }) !== prevJson) {
        matched.name = nextName
        matched.gender = nextGender
        matched.age = nextAge
        matched.meta = nextMetaVal
        run('UPDATE roles SET name=?,gender=?,age=?,meta=? WHERE book=? AND id=?',
          nextName, nextGender, nextAge, nextMetaVal == null ? null : json(nextMetaVal), bookId, matched.id)
        changed = true
      }
      if (charId) byCharId[charId] = matched.id
      byName[rawKey] = matched.id
    } else {
      const displayName = nameTaken(rawName, '') ? allocateDistinctRoleName(rawName, rows) : rawName
      const distinctKey = roleIdentityKey(displayName)
      let newId = createHash('sha256').update(distinctKey + (charId ? ':' + charId : '')).digest('hex').slice(0, 24)
      if (byId.has(newId)) newId = createHash('sha256').update(distinctKey + ':' + (charId || randomUUID())).digest('hex').slice(0, 24)
      const nextAliases = mergeAliases([], charAliases, displayName)
      const meta = {
        ...(charId ? { cloudCharacterId: charId } : {}),
        ...(nextAliases.length ? { aliases: nextAliases } : {}),
        ...(personality ? { personality } : {}),
        ...(stableIdentity ? { stableIdentity } : {}),
        ...(qwenVoiceDesign ? { qwenVoiceDesign } : {}),
        ...(sampleText ? { sampleText } : {}),
      }
      const metaVal = Object.keys(meta).length ? meta : null
      run('INSERT INTO roles(book,id,name,gender,age,voices,meta) VALUES(?,?,?,?,?,?,?)',
        bookId, newId, displayName, gender, age, '{}', metaVal == null ? null : json(metaVal))
      const created = { id: newId, name: displayName, gender, age, voices: {}, meta: metaVal }
      rows.push(created)
      byId.set(newId, created)
      changed = true
      if (charId) byCharId[charId] = newId
      byName[rawKey] = newId
    }
  }
  if (changed) run('UPDATE books SET roles_rev=roles_rev+1 WHERE id=?', bookId)
  return { roles: rows, idMap: { byCharId, byName }, changed }
}

function hashTextSha256(text) {
  return createHash('sha256').update(typeof text === 'string' ? text : '').digest('hex')
}

function scriptVersionRowSummary(row, includeBody = false) {
  if (!row) return null
  const base = {
    chapter: row.chapter,
    slot: row.slot,
    versionId: row.version_id,
    jobId: row.job_id ?? null,
    baseRev: row.base_rev,
    baseRolesRev: row.base_roles_rev,
    baseEditorialSig: row.base_editorial_sig ?? null,
    textSha256: row.text_sha256,
    provider: row.provider,
    stats: parse(row.stats_json) ?? {},
    audioJobId: row.audio_job_id ?? null,
    created: row.created,
  }
  if (!includeBody) return base
  return {
    ...base,
    editorial: parse(row.editorial_json),
    roleOps: parse(row.role_ops_json) ?? [],
  }
}

function saveScriptVersionCandidate({ chapter, versionId = null, jobId = null, baseRev, baseRolesRev, baseEditorialSig = null, textSha256, provider, editorial, roleOps = [], stats = {}, audioJobId = null } = {}) {
  if (typeof chapter !== 'string' || !chapter || typeof textSha256 !== 'string' || !editorial || typeof editorial !== 'object') {
    throw fault('INVALID_INPUT')
  }
  const current = get('SELECT id,text FROM chapters WHERE id=?', chapter)
  if (!current) throw fault('CHAPTER_NOT_FOUND')
  if (hashTextSha256(current.text) !== textSha256) throw fault('CANDIDATE_STALE')
  const vid = typeof versionId === 'string' && versionId ? versionId : randomUUID()
  const now = Date.now()
  run(`INSERT INTO chapter_script_versions(
      chapter,slot,version_id,job_id,base_rev,base_roles_rev,base_editorial_sig,
      text_sha256,provider,editorial_json,role_ops_json,stats_json,audio_job_id,created
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(chapter,slot) DO UPDATE SET
      version_id=excluded.version_id,
      job_id=excluded.job_id,
      base_rev=excluded.base_rev,
      base_roles_rev=excluded.base_roles_rev,
      base_editorial_sig=excluded.base_editorial_sig,
      text_sha256=excluded.text_sha256,
      provider=excluded.provider,
      editorial_json=excluded.editorial_json,
      role_ops_json=excluded.role_ops_json,
      stats_json=excluded.stats_json,
      audio_job_id=excluded.audio_job_id,
      created=excluded.created`,
  chapter, 'candidate', vid, jobId ?? null,
  Number.isSafeInteger(baseRev) ? baseRev : 0,
  Number.isSafeInteger(baseRolesRev) ? baseRolesRev : 0,
  baseEditorialSig ?? null,
  textSha256,
  typeof provider === 'string' && provider ? provider : 'builtin',
  json(editorial),
  json(Array.isArray(roleOps) ? roleOps : []),
  json(stats && typeof stats === 'object' ? stats : {}),
  audioJobId ?? null,
  now)
  return scriptVersionRowSummary(get("SELECT * FROM chapter_script_versions WHERE chapter=? AND slot='candidate'", chapter), false)
}

function isCompleteAudioJobRow(chapterId, audioJob, clearedAt = 0) {
  return isCompleteBaselineJob(
    audioJob,
    key => Boolean(get('SELECT 1 ok FROM audio WHERE chapter=? AND key=?', chapterId, key)),
    { chapterId, audioClearedAt: clearedAt, allowVoiceUpdateOnly: true },
  )
}

function getScriptVersionSlot({ chapter, slot, includeBody = false } = {}) {
  if (typeof chapter !== 'string' || !chapter || !['candidate', 'previous'].includes(slot)) throw fault('INVALID_INPUT')
  const row = get('SELECT * FROM chapter_script_versions WHERE chapter=? AND slot=?', chapter, slot)
  if (!row) return null
  const out = scriptVersionRowSummary(row, includeBody)
  if (slot === 'previous') {
    const ed = parse(row.editorial_json)
    out.lineCount = Array.isArray(ed?.lines) ? ed.lines.length : 0
    if (out.audioJobId) {
      const chRow = get('SELECT playback FROM chapters WHERE id=?', chapter)
      const clearedAt = resolveAudioClearedAt(parse(chRow?.playback))
      const job = get('SELECT id,state,spec,progress,created,completed_at FROM jobs WHERE id=? AND chapter=?', out.audioJobId, chapter)
      out.hasCompleteAudio = isCompleteAudioJobRow(chapter, job, clearedAt)
    } else {
      out.hasCompleteAudio = false
    }
  }
  return out
}

function deleteScriptVersionSlot({ chapter, slot = 'candidate', expectedVersionId = null } = {}) {
  if (typeof chapter !== 'string' || !chapter || !['candidate', 'previous'].includes(slot)) throw fault('INVALID_INPUT')
  if (slot === 'candidate' && typeof expectedVersionId === 'string' && expectedVersionId) {
    const existing = get("SELECT version_id FROM chapter_script_versions WHERE chapter=? AND slot='candidate'", chapter)
    if (existing && existing.version_id !== expectedVersionId) {
      throw fault('CANDIDATE_REPLACED', { currentVersionId: existing.version_id })
    }
  }
  const { changes } = run('DELETE FROM chapter_script_versions WHERE chapter=? AND slot=?', chapter, slot)
  return { ok: true, deleted: changes > 0 }
}

function findMatchedCompleteAudioJob(chapterId, chapterRev) {
  const chRow = get('SELECT playback FROM chapters WHERE id=?', chapterId)
  const clearedAt = resolveAudioClearedAt(parse(chRow?.playback))
  const clearGuard = clearedAt > 0 ? 'AND j.created > ? AND coalesce(j.completed_at, j.created) > ?' : ''
  const clearArgs = clearedAt > 0 ? [clearedAt, clearedAt] : []
  const row = get(`SELECT j.* FROM jobs j
    WHERE j.chapter=? AND j.rev=? AND j.state='completed'
      AND json_extract(j.spec,'$.purpose')='generate'
      AND coalesce(json_extract(j.spec,'$.retake'), 0) = 0
      AND (
        coalesce(json_extract(j.spec,'$.voiceUpdateOnly'), 0) = 1
        OR (
          json_extract(j.spec,'$.only') IS NULL
          AND coalesce(json_array_length(j.spec,'$.ranges'), 0) = 0
          AND coalesce(json_array_length(j.spec,'$.partIds'), 0) = 0
          AND coalesce(json_array_length(j.progress,'$.ranges'), 0) = 0
          AND coalesce(json_array_length(j.progress,'$.partIds'), 0) = 0
        )
      )
      AND json_extract(j.progress,'$.partsOpen') IS NOT 1
      AND json_array_length(j.progress,'$.parts') > 0
      AND NOT EXISTS (
        SELECT 1 FROM json_each(j.progress,'$.parts') p
        WHERE NOT EXISTS (SELECT 1 FROM audio a WHERE a.chapter=j.chapter AND a.key=json_extract(p.value,'$.key'))
      )
      ${clearGuard}
    ORDER BY CASE WHEN json_extract(j.spec,'$.mode')='multi' THEN 0 ELSE 1 END,
      coalesce(j.completed_at, j.created) DESC, j.created DESC, j.rowid DESC LIMIT 1`, chapterId, chapterRev, ...clearArgs)
  return row ? unpack(row) : null
}

function applyRoleOpsIdempotent(bookId, roleOps = [], editorial = null) {
  const rows = all('SELECT id,name,gender,age,voices,meta FROM roles WHERE book=? ORDER BY rowid', bookId)
    .map(r => ({ ...r, voices: parse(r.voices) ?? {}, meta: parse(r.meta) }))
  const projected = projectCandidateRoleOps({
    bookRoles: rows,
    roleOps,
    editorial,
    narrator,
  })
  for (const ins of projected.roleInserts) {
    run('INSERT INTO roles(book,id,name,gender,age,voices,meta) VALUES(?,?,?,?,?,?,?) ON CONFLICT(book,id) DO NOTHING',
      bookId, ins.id, ins.name, ins.gender, ins.age, json(ins.voices ?? {}), ins.meta == null ? null : json(ins.meta))
  }
  for (const upd of projected.roleUpdates) {
    run('UPDATE roles SET gender=?,age=?,meta=? WHERE book=? AND id=?',
      upd.gender, upd.age, upd.meta == null ? null : json(upd.meta), bookId, upd.id)
  }
  return {
    editorial: projected.editorial,
    rolesChanged: projected.rolesChanged,
    roleRemap: projected.roleRemap,
  }
}

function collectBookRoleNames(bookId) {
  const rows = all('SELECT id, name FROM roles WHERE book=?', bookId)
  const out = { [narrator.id]: narrator.name }
  for (const r of rows) {
    if (r?.id && r?.name) out[r.id] = r.name
  }
  return out
}

function adoptScriptVersionCandidate({ chapter, candidateVersionId, baseRev, currentEditorialSig = null, forceOverwriteEdits = false, presetId = null, allowCancelPaused = false, confirmedPausedJobIds = null, confirmedPausedJobs = null } = {}) {
  if (typeof chapter !== 'string' || !chapter || typeof candidateVersionId !== 'string' || !candidateVersionId) {
    throw fault('INVALID_INPUT')
  }
  const current = get('SELECT c.*, b.roles_rev AS rolesRev FROM chapters c JOIN books b ON b.id=c.book WHERE c.id=?', chapter)
  if (!current) throw fault('CHAPTER_NOT_FOUND')
  if (Number.isSafeInteger(baseRev) && current.rev !== baseRev) {
    throw fault('VERSION_CONFLICT', { id: chapter, rev: current.rev, rolesRev: current.rolesRev })
  }
  const cand = get("SELECT * FROM chapter_script_versions WHERE chapter=? AND slot='candidate'", chapter)
  if (!cand) throw fault('CANDIDATE_NOT_FOUND')
  if (cand.version_id !== candidateVersionId) {
    throw fault('CANDIDATE_REPLACED', { currentVersionId: cand.version_id })
  }
  if (hashTextSha256(current.text) !== cand.text_sha256) {
    throw fault('CANDIDATE_STALE')
  }
  if (!forceOverwriteEdits && cand.base_editorial_sig && currentEditorialSig !== null && cand.base_editorial_sig !== currentEditorialSig) {
    throw fault('CANDIDATE_BASE_MODIFIED', { candidateVersionId: cand.version_id })
  }
  const guardResult = assertIdle(current.book, chapter, null, { allowCancelPaused, confirmedPausedJobIds, confirmedPausedJobs })
  const prevEditorial = parse(current.editorial)
  if (prevEditorial) {
    const matchedAudio = findMatchedCompleteAudioJob(chapter, current.rev)
    const prevWithNames = { ...prevEditorial, roleNames: { ...collectBookRoleNames(current.book), ...(prevEditorial.roleNames ?? {}) } }
    run(`INSERT INTO chapter_script_versions(
        chapter,slot,version_id,job_id,base_rev,base_roles_rev,base_editorial_sig,
        text_sha256,provider,editorial_json,role_ops_json,stats_json,audio_job_id,created
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(chapter,slot) DO UPDATE SET
        version_id=excluded.version_id,
        job_id=excluded.job_id,
        base_rev=excluded.base_rev,
        base_roles_rev=excluded.base_roles_rev,
        base_editorial_sig=excluded.base_editorial_sig,
        text_sha256=excluded.text_sha256,
        provider=excluded.provider,
        editorial_json=excluded.editorial_json,
        role_ops_json=excluded.role_ops_json,
        stats_json=excluded.stats_json,
        audio_job_id=excluded.audio_job_id,
        created=excluded.created`,
    chapter, 'previous', randomUUID(), prevEditorial.resultJob ?? null,
    current.rev, current.rolesRev, currentEditorialSig ?? null,
    cand.text_sha256, prevEditorial.provider ?? 'builtin',
    json(prevWithNames), '[]', '{}',
    matchedAudio?.id ?? null, Date.now())
  }
  const candEditorial = parse(cand.editorial_json)
  const roleOps = parse(cand.role_ops_json) ?? []
  const applied = applyRoleOpsIdempotent(current.book, roleOps, candEditorial)
  const nextEditorial = {
    ...applied.editorial,
    resultJob: cand.job_id ?? applied.editorial?.resultJob ?? null,
  }
  const effectivePreset = presetId || candEditorial?._pendingPresetId || null
  delete nextEditorial._pendingPresetId
  delete nextEditorial.roleNames
  if (applied.rolesChanged) run('UPDATE books SET roles_rev=roles_rev+1 WHERE id=?', current.book)
  run('UPDATE chapters SET rev=rev+1, editorial=?, accepted_plan_sig=NULL, accepted_job_id=NULL WHERE id=? AND rev=?', json(nextEditorial), chapter, current.rev)
  invalidateDesiredAudio({ chapterIds: [chapter], modes: ['reading', 'multi'], bumpChapterRev: false })
  if (effectivePreset && typeof applyPresetRolesForActiveJob === 'function') {
    applyPresetRolesForActiveJob({ presetId: effectivePreset, book: current.book })
  }
  remapReviewMarks(chapter, nextEditorial)
  run("DELETE FROM chapter_script_versions WHERE chapter=? AND slot='candidate'", chapter)
  return {
    ok: true,
    chapter,
    rev: current.rev + 1,
    rolesRev: get('SELECT roles_rev FROM books WHERE id=?', current.book)?.roles_rev ?? current.rolesRev,
    editorialResultJob: nextEditorial.resultJob ?? null,
    roleRemap: applied.roleRemap,
    rolesChanged: applied.rolesChanged,
    autoCancelledPausedJobIds: guardResult.autoCancelledPausedJobIds,
    autoCancelledPausedCount: guardResult.autoCancelledPausedCount,
  }
}

function pinChapterPlayback({ chapter, jobId = null, expectedPlaybackRev = null, position = null, unpin = false, switchId = null } = {}) {
  if (typeof chapter !== 'string' || !chapter) throw fault('INVALID_INPUT')
  if (!unpin && (typeof jobId !== 'string' || !jobId)) throw fault('INVALID_INPUT')
  const row = get('SELECT playback, playback_rev AS playbackRev FROM chapters WHERE id=?', chapter)
  if (!row) throw fault('CHAPTER_NOT_FOUND')
  if (Number.isSafeInteger(expectedPlaybackRev) && row.playbackRev !== expectedPlaybackRev) {
    throw fault('PLAYBACK_CONFLICT', { playbackRev: row.playbackRev })
  }
  if (typeof jobId === 'string' && jobId) {
    const job = get('SELECT id, created, completed_at FROM jobs WHERE id=? AND chapter=?', jobId, chapter)
    if (!job || !isJobAfterAudioClear(job, resolveAudioClearedAt(parse(row.playback)))) throw fault('JOB_NOT_FOUND')
    const hasAudio = get(
      `SELECT 1 AS hit FROM jobs j JOIN json_each(j.progress,'$.parts') p
       JOIN audio a ON a.chapter=j.chapter AND a.key=json_extract(p.value,'$.key')
       WHERE j.id=? AND j.chapter=? LIMIT 1`,
      jobId, chapter,
    )
    if (!hasAudio) throw fault('JOB_NOT_FOUND')
  }
  const prev = parse(row.playback) ?? {}
  if (switchId) prev.switchId = switchId
  else delete prev.switchId
  const now = Date.now()
  if (unpin) {
    const hasStart = Number.isSafeInteger(position?.start) && position.start >= 0
    const nextPlayback = {
      ...prev,
      ...(typeof jobId === 'string' && jobId ? { job: jobId } : {}),
      at: now,
      ...(hasStart
        ? { start: position.start }
        : {
            ...(Number.isSafeInteger(position?.n) && position.n >= 0 ? { n: position.n } : {}),
            ...(Number.isFinite(position?.offset) && position.offset >= 0 ? { offset: position.offset } : {}),
          }),
    }
    if (hasStart) {
      delete nextPlayback.n
      delete nextPlayback.offset
    }
    delete nextPlayback.pinnedJob
    delete nextPlayback.pinnedAt
    delete nextPlayback.pinMode
    const updated = get('UPDATE chapters SET playback=?,playback_rev=playback_rev+1 WHERE id=? AND playback_rev=? RETURNING playback_rev AS playbackRev',
      json(nextPlayback), chapter, row.playbackRev)
    if (!updated) throw fault('PLAYBACK_CONFLICT')
    return { ok: true, jobId: nextPlayback.job ?? null, playbackRev: updated.playbackRev, unpinned: true }
  }
  const hasStart = Number.isSafeInteger(position?.start) && position.start >= 0
  const hasN = Number.isSafeInteger(position?.n) && position.n >= 0
  const nextPlayback = {
    ...prev,
    job: jobId,
    pinnedJob: jobId,
    pinnedAt: now,
    pinMode: 'explicit',
    at: now,
    ...(hasStart ? { start: position.start } : {}),
    ...(hasN ? { n: position.n } : {}),
    ...(Number.isFinite(position?.offset) && position.offset >= 0 ? { offset: position.offset } : {}),
  }
  if (hasStart && !hasN) {
    delete nextPlayback.n
    delete nextPlayback.offset
  }
  const updated = get('UPDATE chapters SET playback=?,playback_rev=playback_rev+1 WHERE id=? AND playback_rev=? RETURNING playback_rev AS playbackRev',
    json(nextPlayback), chapter, row.playbackRev)
  if (!updated) throw fault('PLAYBACK_CONFLICT')
  return { ok: true, jobId, pinnedJob: jobId, playbackRev: updated.playbackRev, pinnedAt: now, pinMode: 'explicit' }
}

function restorePreviousScriptVersion({ chapter, baseRev, missingRoleAction = null, allowCancelPaused = false, confirmedPausedJobIds = null, confirmedPausedJobs = null } = {}) {
  if (typeof chapter !== 'string' || !chapter) throw fault('INVALID_INPUT')
  const current = get('SELECT c.*, b.roles_rev AS rolesRev FROM chapters c JOIN books b ON b.id=c.book WHERE c.id=?', chapter)
  if (!current) throw fault('CHAPTER_NOT_FOUND')
  if (Number.isSafeInteger(baseRev) && current.rev !== baseRev) {
    throw fault('VERSION_CONFLICT', { id: chapter, rev: current.rev, rolesRev: current.rolesRev })
  }
  const prevRow = get("SELECT * FROM chapter_script_versions WHERE chapter=? AND slot='previous'", chapter)
  if (!prevRow) throw fault('PREVIOUS_SCRIPT_NOT_FOUND')
  if (hashTextSha256(current.text) !== prevRow.text_sha256) throw fault('CANDIDATE_STALE')

  const prevEditorial = parse(prevRow.editorial_json)
  const bookRoles = all('SELECT id,name,meta FROM roles WHERE book=?', current.book)
    .map(r => ({ ...r, meta: parse(r.meta) }))
  const existingRoleIds = new Set([narrator.id, ...bookRoles.map(r => r.id)])
  const referencedIds = new Set()
  for (const line of (Array.isArray(prevEditorial?.lines) ? prevEditorial.lines : [])) {
    if (line?.roleId && line.roleId !== narrator.id) referencedIds.add(line.roleId)
  }
  for (const ann of Object.values(prevEditorial?.annotations ?? {})) {
    if (ann?.roleId && ann.roleId !== narrator.id) referencedIds.add(ann.roleId)
  }
  const mergedMap = new Map()
  const deletedRoleIds = []
  for (const rid of referencedIds) {
    if (existingRoleIds.has(rid)) continue
    const byHint = bookRoles.find(r => r.meta?.mergedFrom?.includes?.(rid))
    if (byHint) mergedMap.set(rid, byHint.id)
    else deletedRoleIds.push(rid)
  }
  if (deletedRoleIds.length > 0 && !['recreate', 'narrator'].includes(missingRoleAction)) {
    return {
      ok: false,
      needsRoleResolution: true,
      missingRoles: deletedRoleIds.map(id => ({ id, name: prevEditorial?.roleNames?.[id] || id })),
    }
  }
  const guardResult = assertIdle(current.book, chapter, null, { allowCancelPaused, confirmedPausedJobIds, confirmedPausedJobs })
  let rolesChanged = false
  const roleRemap = new Map(mergedMap)
  if (deletedRoleIds.length > 0 && missingRoleAction === 'recreate') {
    for (const rid of deletedRoleIds) {
      const name = prevEditorial?.roleNames?.[rid] || ('角色-' + rid.slice(0, 6))
      run('INSERT INTO roles(book,id,name,gender,age,voices,meta) VALUES(?,?,?,?,?,?,NULL) ON CONFLICT(book,id) DO NOTHING',
        current.book, rid, name, '', '', '{}')
      rolesChanged = true
    }
  } else if (deletedRoleIds.length > 0 && missingRoleAction === 'narrator') {
    for (const rid of deletedRoleIds) roleRemap.set(rid, narrator.id)
  }
  const remapId = id => (roleRemap.has(id) ? roleRemap.get(id) : id)
  const restoredEditorial = { ...prevEditorial }
  delete restoredEditorial.roleNames
  if (Array.isArray(prevEditorial?.lines)) {
    restoredEditorial.lines = prevEditorial.lines.map(line => line?.roleId ? { ...line, roleId: remapId(line.roleId) } : line)
  }
  if (prevEditorial?.annotations && typeof prevEditorial.annotations === 'object') {
    restoredEditorial.annotations = Object.fromEntries(
      Object.entries(prevEditorial.annotations).map(([k, v]) => [k, v?.roleId ? { ...v, roleId: remapId(v.roleId) } : v]),
    )
  }
  const curEditorial = parse(current.editorial)
  if (curEditorial) {
    const matchedCurAudio = findMatchedCompleteAudioJob(chapter, current.rev)
    const curWithNames = { ...curEditorial, roleNames: { ...collectBookRoleNames(current.book), ...(curEditorial.roleNames ?? {}) } }
    run(`UPDATE chapter_script_versions SET
        version_id=?, job_id=?, base_rev=?, base_roles_rev=?, text_sha256=?,
        provider=?, editorial_json=?, audio_job_id=?, created=?
      WHERE chapter=? AND slot='previous'`,
    randomUUID(), curEditorial.resultJob ?? null, current.rev, current.rolesRev, prevRow.text_sha256,
    curEditorial.provider ?? 'builtin', json(curWithNames), matchedCurAudio?.id ?? null, Date.now(), chapter)
  } else {
    run("DELETE FROM chapter_script_versions WHERE chapter=? AND slot='previous'", chapter)
  }
  if (rolesChanged) run('UPDATE books SET roles_rev=roles_rev+1 WHERE id=?', current.book)
  run('UPDATE chapters SET rev=rev+1, editorial=?, accepted_plan_sig=NULL, accepted_job_id=NULL WHERE id=? AND rev=?', json(restoredEditorial), chapter, current.rev)
  invalidateDesiredAudio({ chapterIds: [chapter], modes: ['reading', 'multi'], bumpChapterRev: false })
  remapReviewMarks(chapter, restoredEditorial)

  let audioRestored = false
  let playbackRev = current.playback_rev
  if (prevRow.audio_job_id) {
    const clearedAt = resolveAudioClearedAt(parse(current.playback))
    const audioJob = get('SELECT id,state,spec,progress,created,completed_at FROM jobs WHERE id=? AND chapter=?', prevRow.audio_job_id, chapter)
    if (isCompleteAudioJobRow(chapter, audioJob, clearedAt)) {
      const pinned = pinChapterPlayback({ chapter, jobId: prevRow.audio_job_id, expectedPlaybackRev: current.playback_rev })
      audioRestored = true
      playbackRev = pinned.playbackRev
    }
  }
  return {
    ok: true,
    chapter,
    rev: current.rev + 1,
    rolesRev: get('SELECT roles_rev FROM books WHERE id=?', current.book)?.roles_rev ?? current.rolesRev,
    editorialResultJob: restoredEditorial.resultJob ?? null,
    audioRestored,
    audioJobId: audioRestored ? prevRow.audio_job_id : null,
    playbackRev,
    mergedRoleRemap: Object.fromEntries(mergedMap),
    autoCancelledPausedJobIds: guardResult.autoCancelledPausedJobIds,
    autoCancelledPausedCount: guardResult.autoCancelledPausedCount,
  }
}

function saveRoleBook({ book, baseRolesRev, roles: rolePatches = [], seq = null, allowCancelPaused = false, confirmedPausedJobIds = null, confirmedPausedJobs = null } = {}) {
  if (typeof book !== 'string' || !book || !Array.isArray(rolePatches) || !rolePatches.length) {
    throw fault('INVALID_INPUT')
  }
  const bookRow = get('SELECT id, roles_rev AS rolesRev FROM books WHERE id=?', book)
  if (!bookRow) throw fault('BOOK_NOT_FOUND')
  if (Number.isSafeInteger(baseRolesRev) && bookRow.rolesRev !== baseRolesRev) {
    const latestRoles = all('SELECT id, name, voices FROM roles WHERE book=?', book).map(r => ({
      id: r.id,
      name: r.name,
      voices: parse(r.voices) ?? {},
    }))
    throw fault('VERSION_CONFLICT', { book, rolesRev: bookRow.rolesRev, roles: latestRoles })
  }
  const { roles, changed, scope, renamed, changedRoleNames, preservedEnginesByRole } = applyRoles(book, rolePatches)
  let affectedChapterIds = []
  if (scope === 'book') {
    affectedChapterIds = all('SELECT id FROM chapters WHERE book=?', book).map(r => r.id)
  } else if (scope.roles?.size) {
    const needles = [...scope.roles].map(roleId => '"roleId":' + JSON.stringify(roleId))
    const roleClause = needles.map(() => "instr(ifnull(editorial,''), ?) > 0").join(' OR ')
    affectedChapterIds = all(`SELECT id FROM chapters WHERE book=? AND (${roleClause})`, book, ...needles).map(r => r.id)
  }
  let guardResult = { autoCancelledPausedJobIds: [], autoCancelledPausedCount: 0 }
  if (affectedChapterIds.length) {
    const changedRoles = scope === 'book' ? null : (scope.roles?.size ? scope.roles : null)
    guardResult = guardAffectedRoleTasks(book, affectedChapterIds, { allowCancelPaused, mode: 'multi', excludeCastOnly: false, confirmedPausedJobIds, confirmedPausedJobs, changedRoles, preservedEnginesByRole })
  }
  if (changed) run('UPDATE books SET roles_rev=roles_rev+1 WHERE id=?', book)
  const bookWide = changed && (!SCOPED_ROLE_REV || scope === 'book')
  if (bookWide) {
    run('UPDATE chapters SET rev=rev+1, accepted_plan_sig=NULL, accepted_job_id=NULL WHERE book=?', book)
  } else if (scope.roles?.size || renamed.length) {
    const needles = scope.roles ? [...scope.roles].map(roleId => '"roleId":' + JSON.stringify(roleId)) : []
    const roleClause = needles.length ? needles.map(() => "instr(ifnull(editorial,''), ?) > 0").join(' OR ') : '0'
    const renameClause = renamed.length
      ? renamed.map(() => "(instr(ifnull(editorial,''), ?) > 0 AND (instr(text, ?) > 0 OR instr(text, ?) > 0 OR instr(text, ?) > 0 OR instr(text, ?) > 0))").join(' OR ')
      : '0'
    const renameArgs = renamed.flatMap(item => ['"roleId":' + JSON.stringify(item.id), item.from + ':', item.from + '：', item.to + ':', item.to + '：'])
    run(`UPDATE chapters SET rev=rev+1, accepted_plan_sig=NULL, accepted_job_id=NULL WHERE book=? AND (${roleClause} OR ${renameClause})`, book, ...needles, ...renameArgs)
  }
  if (changedRoleNames.length && affectedChapterIds.length) {
    const touchedNarrator = scope === 'book' || Boolean(scope?.roles?.has?.(narrator.id))
    let roleModes = ['multi']
    if (touchedNarrator) {
      const bRow = get('SELECT reading_voices AS readingVoices FROM books WHERE id=?', book)
      const rVoices = sanitizeReadingVoices(parse(bRow?.readingVoices))
      if (!rVoices?.override?.voiceId) roleModes = ['multi', 'reading']
    }
    invalidateDesiredAudio({ chapterIds: affectedChapterIds, modes: roleModes, bumpChapterRev: false, alwaysMarkDirty: true })
  }
  return {
    book,
    roles,
    rolesRev: bookRow.rolesRev + Number(changed),
    affectedChapterIds,
    changedRoleNames,
    autoCancelledPausedJobIds: guardResult.autoCancelledPausedJobIds,
    autoCancelledPausedCount: guardResult.autoCancelledPausedCount,
    ...(seq !== null ? { seq } : {}),
  }
}

function saveReadingVoice({ book, chapter = null, baseRolesRev, voices = {}, seq = null, allowCancelPaused = false, confirmedPausedJobIds = null, confirmedPausedJobs = null } = {}) {
  if (typeof book !== 'string' || !book || !voices || typeof voices !== 'object' || Array.isArray(voices)) {
    throw fault('INVALID_INPUT')
  }
  const bookRow = get('SELECT id, roles_rev AS rolesRev, default_engine AS defaultEngine, reading_voices AS readingVoices FROM books WHERE id=?', book)
  if (!bookRow) throw fault('BOOK_NOT_FOUND')
  if (Number.isSafeInteger(baseRolesRev) && bookRow.rolesRev !== baseRolesRev) {
    throw fault('VERSION_CONFLICT', { book, rolesRev: bookRow.rolesRev, readingVoices: parse(bookRow.readingVoices) ?? {} })
  }
  const prevVoices = sanitizeReadingVoices(parse(bookRow.readingVoices))
  const nextVoices = { ...prevVoices }
  for (const [key, value] of Object.entries(voices)) {
    if (key === 'autoBindings') {
      if (value === null) delete nextVoices.autoBindings
      else if (value && typeof value === 'object' && !Array.isArray(value)) {
        const nextMap = { ...(sanitizeAutoBindings(nextVoices.autoBindings) ?? {}) }
        for (const [ctxEng, entry] of Object.entries(value)) {
          if (entry === null) delete nextMap[ctxEng]
          else {
            const cleaned = sanitizeAutoBindings({ [ctxEng]: entry })
            if (cleaned?.[ctxEng]) nextMap[ctxEng] = cleaned[ctxEng]
          }
        }
        if (Object.keys(nextMap).length) nextVoices.autoBindings = nextMap
        else delete nextVoices.autoBindings
      }
    } else if (key === 'locked') {
      if (value === true) nextVoices.locked = true
      else delete nextVoices.locked
    } else if (key === 'override') {
      if (value === null) delete nextVoices.override
      else if (value && typeof value === 'object' && typeof value.engine === 'string' && value.engine.trim() && typeof value.voiceId === 'string' && value.voiceId.trim()) {
        nextVoices.override = { engine: value.engine.trim().slice(0, 64), voiceId: value.voiceId.trim().slice(0, 200) }
      } else {
        throw fault('INVALID_INPUT')
      }
    } else if (isEngineVoiceKey(key)) {
      if (typeof value === 'string' && value.trim()) nextVoices[key] = value.trim().slice(0, 200)
      else delete nextVoices[key]
    }
  }
  const stripLock = v => {
    if (!v || typeof v !== 'object') return {}
    const { locked: _locked, ...rest } = v
    return rest
  }
  const changed = json(nextVoices) !== json(prevVoices)
  const voicesChanged = json(stripLock(nextVoices)) !== json(stripLock(prevVoices))
  let changedReadingEngines = null
  const overrideChanged = json(nextVoices.override ?? null) !== json(prevVoices.override ?? null)
  const autoChanged = json(nextVoices.autoBindings ?? null) !== json(prevVoices.autoBindings ?? null)
  if (voicesChanged && !overrideChanged && !autoChanged) {
    const touchedEngines = new Set()
    const keys = new Set([...Object.keys(prevVoices), ...Object.keys(nextVoices)])
    for (const k of keys) {
      if (isEngineVoiceKey(k) && (prevVoices[k] ?? '') !== (nextVoices[k] ?? '')) touchedEngines.add(k)
    }
    if (touchedEngines.size > 0) changedReadingEngines = touchedEngines
  }
  const effectiveReadingChanged = voicesChanged && !(prevVoices.override && !overrideChanged && !autoChanged && changedReadingEngines)
  let guardResult = { autoCancelledPausedJobIds: [], autoCancelledPausedCount: 0 }
  const chapterIds = all('SELECT id FROM chapters WHERE book=?', book).map(r => r.id)
  if (effectiveReadingChanged && chapterIds.length) {
    guardResult = guardAffectedRoleTasks(book, chapterIds, { allowCancelPaused, mode: 'reading', excludeCastOnly: false, confirmedPausedJobIds, confirmedPausedJobs, changedReadingEngines })
  }
  if (changed) {
    const cleaned = sanitizeReadingVoices(nextVoices)
    run('UPDATE books SET reading_voices=?, roles_rev=roles_rev+1 WHERE id=?', Object.keys(cleaned).length ? json(cleaned) : null, book)
  }
  if (effectiveReadingChanged && chapterIds.length) {
    invalidateDesiredAudio({
      chapterIds,
      modes: ['reading'],
      bumpChapterRev: false,
      ...(overrideChanged ? { targetEngine: nextVoices.override?.engine ?? bookRow.defaultEngine ?? null } : {}),
    })
  }
  return {
    book,
    ...(chapter ? { chapter } : {}),
    targetKind: 'reading',
    readingVoices: sanitizeReadingVoices(nextVoices),
    rolesRev: bookRow.rolesRev + Number(changed),
    affectedChapterIds: voicesChanged ? chapterIds : [],
    changedRoleNames: voicesChanged ? ['朗读声音'] : [],
    autoCancelledPausedJobIds: guardResult.autoCancelledPausedJobIds,
    autoCancelledPausedCount: guardResult.autoCancelledPausedCount,
    ...(seq !== null ? { seq } : {}),
  }
}

function mergeRolesPair({ book, sourceId, targetId } = {}) {
  if (typeof book !== 'string' || !book.trim() || typeof sourceId !== 'string' || typeof targetId !== 'string') throw fault('INVALID_INPUT')
  const bookId = book.trim()
  if (!sourceId || !targetId || sourceId === targetId || sourceId === narrator.id || targetId === narrator.id) {
    throw fault('INVALID_INPUT')
  }
  if (!get('SELECT id FROM books WHERE id=?', bookId)) throw fault('BOOK_NOT_FOUND')
  const src = get('SELECT id,name,gender,age,voices,meta FROM roles WHERE book=? AND id=?', bookId, sourceId)
  const dst = get('SELECT id,name,gender,age,voices,meta FROM roles WHERE book=? AND id=?', bookId, targetId)
  if (!src || !dst) throw fault('INVALID_INPUT')

  const srcVoices = parse(src.voices) ?? {}
  const dstVoices = parse(dst.voices) ?? {}
  const nextVoices = { ...dstVoices }
  if (!nextVoices.override?.voiceId && srcVoices.override?.engine && srcVoices.override?.voiceId) {
    nextVoices.override = srcVoices.override
  }
  const srcMeta = parse(src.meta) ?? {}
  const dstMeta = parse(dst.meta) ?? {}
  const mergedAliases = mergeAliases(dstMeta.aliases, [src.name, ...(Array.isArray(srcMeta.aliases) ? srcMeta.aliases : [])], dst.name)
  const mergedFrom = [...new Set([...(Array.isArray(dstMeta.mergedFrom) ? dstMeta.mergedFrom : []), sourceId, ...(Array.isArray(srcMeta.mergedFrom) ? srcMeta.mergedFrom : [])])]
  const nextMeta = {
    ...dstMeta,
    mergedFrom,
    ...(dstMeta.cloudCharacterId || srcMeta.cloudCharacterId ? { cloudCharacterId: dstMeta.cloudCharacterId || srcMeta.cloudCharacterId } : {}),
    ...(mergedAliases.length ? { aliases: mergedAliases } : {}),
    ...(dstMeta.personality || srcMeta.personality ? { personality: dstMeta.personality || srcMeta.personality } : {}),
    ...(dstMeta.stableIdentity || srcMeta.stableIdentity ? { stableIdentity: dstMeta.stableIdentity || srcMeta.stableIdentity } : {}),
    ...(dstMeta.qwenVoiceDesign || srcMeta.qwenVoiceDesign ? { qwenVoiceDesign: dstMeta.qwenVoiceDesign || srcMeta.qwenVoiceDesign } : {}),
    ...(dstMeta.sampleText || srcMeta.sampleText ? { sampleText: dstMeta.sampleText || srcMeta.sampleText } : {}),
  }
  const nextGender = dst.gender || src.gender || ''
  const nextAge = dst.age || src.age || ''
  const nextMetaVal = Object.keys(nextMeta).length ? nextMeta : null

  const chapterRows = all('SELECT id,rev,editorial FROM chapters WHERE book=?', bookId)
  let updatedChapters = 0
  for (const ch of chapterRows) {
    if (!ch.editorial) continue
    const ed = parse(ch.editorial)
    if (!ed || typeof ed !== 'object') continue
    let dirty = false
    if (ed.version === 3 && Array.isArray(ed.lines)) {
      ed.lines = ed.lines.map(line => {
        if (line?.roleId !== sourceId) return line
        dirty = true
        const next = { ...line, roleId: targetId, edited: true }
        delete next.autoGenerated
        return next
      })
    }
    if (ed.annotations && typeof ed.annotations === 'object') {
      for (const item of Object.values(ed.annotations)) {
        if (item && item.roleId === sourceId) {
          item.roleId = targetId
          dirty = true
        }
      }
    }
    if (ed.chapterMentions && typeof ed.chapterMentions === 'object' && Array.isArray(ed.chapterMentions[sourceId])) {
      const mergedMentions = mergeChapterMentionLists(ed.chapterMentions[targetId], ed.chapterMentions[sourceId])
      if (mergedMentions.length) ed.chapterMentions[targetId] = mergedMentions
      delete ed.chapterMentions[sourceId]
      if (!Object.keys(ed.chapterMentions).length) delete ed.chapterMentions
      dirty = true
    }
    if (dirty) {
      run('UPDATE chapters SET editorial=?,rev=rev+1,accepted_plan_sig=NULL,accepted_job_id=NULL WHERE id=?', json(ed), ch.id)
      updatedChapters++
    }
  }

  run('UPDATE roles SET gender=?,age=?,voices=?,meta=? WHERE book=? AND id=?',
    nextGender, nextAge, json(nextVoices), nextMetaVal == null ? null : json(nextMetaVal), bookId, targetId)
  run('DELETE FROM roles WHERE book=? AND id=?', bookId, sourceId)
  run('UPDATE books SET roles_rev=roles_rev+1 WHERE id=?', bookId)
  return {
    target: { id: targetId, name: dst.name, gender: nextGender, age: nextAge, voices: nextVoices, meta: nextMetaVal },
    removedId: sourceId,
    updatedChapters,
  }
}

parentPort.on('message', ({ id, statements, transaction, close, command, args, receipt }) => {
  try {
    if (close) { db.close(); parentPort.postMessage({ id }); parentPort.close(); return }
    if (transaction) db.exec(transaction === 'read' ? 'BEGIN' : 'BEGIN IMMEDIATE')
    const previous = receipt && operation(receipt)
    let batchParent = null
    if (receipt && !previous && args?.batchParentId) {
      batchParent = get('SELECT state,job_ids_json,snapshot_json FROM batch_runs WHERE id=?', args.batchParentId)
      if (batchParent?.state !== 'running' || parse(batchParent.snapshot_json)?.phase !== 'preparing') throw fault('JOB_STATE_CHANGED')
    }
    let value
    if (previous) value = { replay: true, result: previous }
    else if (command === 'saveProduction') value = saveProduction(args)
    else if (command === 'operation') value = operation(args)
    else if (command === 'operationGrant') value = operationGrant(args)
    else if (command === 'jobGrants') value = jobGrants(args)
    else if (command === 'recordGrant') value = recordGrant(args)
    else if (command === 'updateOperationState') value = updateOperationState(args)
    else if (command === 'listPendingOperations') value = listPendingOperations(args)
    else if (command === 'settings') value = settings()
    else if (command === 'libraryId') value = libraryId()
    else if (command === 'saveSettings') value = saveSettings(args)
    else if (command === 'registerCredentialSlot') value = registerCredentialSlot(args)
    else if (command === 'activateCredentialSlot') value = activateCredentialSlot(args)
    else if (command === 'retireCredentialSlot') value = retireCredentialSlot(args)
    else if (command === 'listCredentialSlots') value = listCredentialSlots(args)
    else if (command === 'acquireCredentialLease') value = acquireCredentialLease(args)
    else if (command === 'releaseCredentialLease') value = releaseCredentialLease(args)
    else if (command === 'listCredentialLeases') value = listCredentialLeases(args)
    else if (command === 'dropForeignCredentialLeases') value = dropForeignCredentialLeases(args)
    else if (command === 'markCredentialSlotDeleting') value = markCredentialSlotDeleting(args)
    else if (command === 'scheduleCredentialSlotRetry') value = scheduleCredentialSlotRetry(args)
    else if (command === 'deleteCredentialSlot') value = deleteCredentialSlot(args)
    else if (command === 'prepareBatch') value = prepareBatch(args)
    else if (command === 'estimateGroup') value = estimateGroup(args)
    else if (command === 'propose') {
      if (get("SELECT count(*) total FROM proposals WHERE session=? AND state='pending'", args.session).total >= 10) throw fault('PROPOSAL_LIMIT')
      run("INSERT INTO proposals VALUES(?,?,?,'pending',?)", args.id, args.session, json(args.value), Date.now())
    }
    else if (command === 'addRoles') {
      let inserted = 0
      for (const role of args.roles) inserted += run('INSERT INTO roles(book,id,name,gender,age,voices) VALUES(?,?,?,?,?,?) ON CONFLICT(book,id) DO NOTHING',
        args.book, role.id, role.name, role.gender, ROLE_AGES.includes(role.age) ? role.age : '', '{}').changes
      if (inserted) run('UPDATE books SET roles_rev=roles_rev+1 WHERE id=?', args.book)
    }
    else if (command === 'activeJobsForBook') value = activeJobsForBook(args?.book)
    else if (command === 'setVoiceRule') value = setVoiceRule(args)
    else if (command === 'setBookPreferences') value = setBookPreferences(args)
    else if (command === 'deleteBook') value = deleteBook(args)
    else if (command === 'deleteSnippet') value = deleteSnippet(args)
    else if (command === 'renameBook') value = renameBook(args)
    else if (command === 'appendChapters') value = appendChapters(args)
    else if (command === 'staleAudio') value = staleAudio(args)
    else if (command === 'configureAudioLimit') value = configureAudioLimit(args)
    else if (command === 'space') value = space()
    else if (command === 'compact') value = compact()
    else if (command === 'compactIfIdle') value = compactIfIdle()
    else if (command === 'keyMeta') value = keyMeta()
    else if (command === 'setKeyMeta') value = setKeyMeta(args)
    else if (command === 'clearKeyMeta') value = clearKeyMeta()
    else if (command === 'sampleSeedState') value = sampleSeedState()
    else if (command === 'seedSamples') value = seedSamples(args)
    else if (command === 'recentListeningBook') value = recentListeningBook()
    else if (command === 'chapterReadingContext') value = chapterReadingContext(args)
    else if (command === 'searchBookContent') value = searchBookContent(args)
    else if (command === 'locateChapterPosition') value = locateChapterPosition(args)
    else if (command === 'findRelatedBook') value = findRelatedBook(args)
    else if (command === 'mergeBookChapters') value = mergeBookChapters(args)
    else if (command === 'listNotes') value = listNotes(args)
    else if (command === 'saveNote') value = saveNote(args)
    else if (command === 'deleteNote') value = deleteNote(args)
    else if (command === 'archiveAndPutAudio') value = archiveAndPutAudio(args)
    else if (command === 'writePartAudioIndex') { writePartAudioIndex(args.chapter, args.key, args.partMeta, args.engine ?? null); value = { ok: true } }
    else if (command === 'listPartAudioHistory') value = listPartAudioHistory(args)
    else if (command === 'setChapterVoiceDirty') value = setChapterVoiceDirty(args)
    else if (command === 'markRoleRefreshDirty') value = markRoleRefreshDirty(args)
    else if (command === 'acceptChapterAudio') value = acceptChapterAudio(args)
    else if (command === 'applyCachedCompletedJob') value = applyCachedCompletedJob(args)
    else if (command === 'syncLaivoxVoiceRevisions') value = syncLaivoxVoiceRevisions(args)
    else if (command === 'listTakes') value = listTakes(args)
    else if (command === 'takeCounts') value = takeCounts(args)
    else if (command === 'activateTake') value = activateTake(args)
    else if (command === 'deleteTake') value = deleteTake(args)
    else if (command === 'listQuickTakes') value = listQuickTakes(args)
    else if (command === 'saveQuickTake') value = saveQuickTake(args)
    else if (command === 'pinQuickTake') value = pinQuickTake(args)
    else if (command === 'deleteQuickTake') value = deleteQuickTake(args)
    else if (command === 'promoteQuickTake') value = promoteQuickTake(args)
    else if (command === 'listReviewMarks') value = listReviewMarks(args)
    else if (command === 'toggleReviewMark') value = toggleReviewMark(args)
    else if (command === 'listLexicon') value = listLexicon(args)
    else if (command === 'listEffectiveLexicon') value = listEffectiveLexicon(args)
    else if (command === 'upsertLexicon') value = upsertLexicon(args)
    else if (command === 'deleteLexicon') value = deleteLexicon(args)
    else if (command === 'consumeProposalAndApplyScriptPatch') value = consumeProposalAndApplyScriptPatch(args)
    else if (command === 'consumeProposalAndApplyLexicon') value = consumeProposalAndApplyLexicon(args)
    else if (command === 'consumeProposalAndAppendChapters') value = consumeProposalAndAppendChapters(args)
    else if (command === 'consumeProposalAndAddNote') value = consumeProposalAndAddNote(args)
    else if (command === 'listPresets') value = listPresets()
    else if (command === 'getPreset') value = getPreset(args)
    else if (command === 'upsertPreset') value = upsertPreset(args)
    else if (command === 'deletePreset') value = deletePreset(args)
    else if (command === 'setDefaultPreset') value = setDefaultPreset(args)
    else if (command === 'extractPresetFromBook') value = extractPresetFromBook(args)
    else if (command === 'applyPresetToBook') value = applyPresetToBook(args)
    else if (command === 'applyPresetRolesForActiveJob') value = applyPresetRolesForActiveJob(args)
    else if (command === 'createBatchRun') value = createBatchRun(args)
    else if (command === 'getBatchRun') value = getBatchRun(args)
    else if (command === 'listBatchRuns') value = listBatchRuns(args)
    else if (command === 'updateBatchRunState') value = updateBatchRunState(args)
    else if (command === 'importArchiveAtomic') value = importArchiveAtomic(args)
    else if (command === 'segmentAudio') value = segmentAudio(args)
    else if (command === 'cachedModeJobs') value = cachedModeJobs(args)
    else if (command === 'listCompleteAudioJobs') value = listCompleteAudioJobs(args)
    else if (command === 'clearAudioScope') value = clearAudioScope(args)
    else if (command === 'inspectChapterAudioScope') value = inspectChapterAudioScope(args)
    else if (command === 'inspectChapterGuardBlocking') value = inspectChapterGuardBlocking(args)
    else if (command === 'replaceChapterAudio') value = replaceChapterAudio(args)
    else if (command === 'switchPlaybackMode') value = switchPlaybackMode(args)
    else if (command === 'mergeCloudRoles') value = mergeCloudRoles(args)
    else if (command === 'mergeRolesPair') value = mergeRolesPair(args)
    else if (command === 'saveScriptVersionCandidate') value = saveScriptVersionCandidate(args)
    else if (command === 'getScriptVersionSlot') value = getScriptVersionSlot(args)
    else if (command === 'deleteScriptVersionSlot') value = deleteScriptVersionSlot(args)
    else if (command === 'adoptScriptVersionCandidate') value = adoptScriptVersionCandidate(args)
    else if (command === 'restorePreviousScriptVersion') value = restorePreviousScriptVersion(args)
    else if (command === 'pinChapterPlayback') value = pinChapterPlayback(args)
    else if (command === 'saveRoleBook') value = saveRoleBook(args)
    else if (command === 'saveReadingVoice') value = saveReadingVoice(args)
    else if (command === 'completeJob') value = completeJob(args)
    else if (command === 'chapterModeFreshness') value = chapterModeFreshness(args)
    else if (command === 'setChapterModeFreshness') value = setChapterModeFreshness(args)
    else if (command === 'clearModeDirtyIfCurrent') value = clearModeDirtyIfCurrent(args)
    else if (command === 'initBatchBudget') value = initBatchBudget(args)
    else if (command === 'reserveBatchBudget') value = reserveBatchBudget(args)
    else if (command === 'settleBatchBudget') value = transitionBatchBudgetEntry(args.parentOperationId, args.jobId, args.scopeRev ?? 1, 'settled', args.actualUsage ?? null)
    else if (command === 'releaseBatchBudget') value = transitionBatchBudgetEntry(args.parentOperationId, args.jobId, args.scopeRev ?? 1, 'released')
    else if (command === 'markBatchBudgetUncertain') value = transitionBatchBudgetEntry(args.parentOperationId, args.jobId, args.scopeRev ?? 1, 'uncertain')
    else if (command === 'recoverBatchBudgetLedger') value = recoverBatchBudgetLedger(args)
    else value = statements.map(({ sql, args, mode, expect }) => {
      const result = db.prepare(sql)[mode](...args)
      if (expect !== undefined && result.changes !== expect) throw new Error('VERSION_CONFLICT')
      return result
    })
    if (receipt && !previous) {
      const objectReceipt = command === 'saveProduction' || command === 'saveRoleBook' || command === 'saveReadingVoice' || command === 'replaceChapterAudio'
      const result = objectReceipt ? value : value.slice(-args.count).map(row => row.id)
      record(receipt, result)
      if (args?.grant) {
        const grantJobIds = command === 'replaceChapterAudio'
          ? (value?.jobId ? [value.jobId] : [])
          : (Array.isArray(result) ? result : [])
        writeOperationGrant({ ...args.grant, operationId: args.grant.operationId ?? receipt.id }, grantJobIds)
      }
      if (batchParent) {
        const members = [...new Set([...(parse(batchParent.job_ids_json) ?? []), ...(Array.isArray(result) ? result : [])])]
        run('UPDATE batch_runs SET job_ids_json=?,updated=? WHERE id=?', json(members), Date.now(), args.batchParentId)
      }
      value = { replay: false, result, value }
    }
    if (transaction) db.exec('COMMIT')
    parentPort.postMessage({ id, value })
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    parentPort.postMessage({ id, error: libraryErrorCode(error), details: error.details })
  }
})
parentPort.postMessage({ ready: true })
