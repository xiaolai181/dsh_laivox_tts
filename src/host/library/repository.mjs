import { randomUUID, createHash } from 'node:crypto'
import { mkdir, writeFile, stat } from 'node:fs/promises'
import { existsSync, createReadStream } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { DatabaseSync, backup } from 'node:sqlite'
import { proposalSummary } from '../input.mjs'
import { VOICE_RULE_LATEST } from '../../domain/voice-assignment.mjs'
import { buildCompleteBaselineWhere, completeJobOrder, latestCompleteAudioJobSQL, normalizeBaselineMode } from './complete-job-sql.mjs'
import { MAX_RESUBMITS } from '../../domain/production.mjs'
import { resolveAudioClearedAt } from '../redo-salt.mjs'

const parse = value => value ? JSON.parse(value) : null
const json = value => value == null ? null : JSON.stringify(value)
const sql = (sql, args = [], mode = 'run', expect) => ({ sql, args, mode, expect })
// Every new book uses the latest voice rule and captures the effective default engine; only migrated legacy work keeps rule 1.
const newBook = (id, title, fingerprint, rule = VOICE_RULE_LATEST, defaultEngine = 'edge') => sql('INSERT INTO books(id,title,fingerprint,created,voice_rule,default_engine,editorial_provider) VALUES(?,?,?,?,?,?,NULL)', [id, title, fingerprint, Date.now(), rule, defaultEngine || 'edge'])
const newChapter = (id, book, n, title, text) => sql('INSERT INTO chapters(id,book,ordinal,title,text,characters) VALUES(?,?,?,?,?,length(?))', [id, book, n, title, text, text])
const unpack = row => row && ({ ...row, spec: parse(row.spec), progress: parse(row.progress) })
export const AUDIO_LIMIT = 2 * 1024 ** 3
const titlePattern = value => '%' + value.replace(/[\\%_]/gu, '\\$&') + '%'
const jobProjection = `SELECT j.id,j.chapter,j.rev,j.session,j.state,j.created,c.title,b.title bookTitle,
  EXISTS(SELECT 1 FROM chat_readings WHERE book=b.id) isSnippet,
  json_object('engine',json_extract(j.spec,'$.engine'),'purpose',json_extract(j.spec,'$.purpose'),'mode',json_extract(j.spec,'$.mode'),'editorialProvider',json_extract(j.spec,'$.editorialProvider'),'candidateMode',json_extract(j.spec,'$.candidateMode')) spec,
  json_object('stage',json_extract(j.progress,'$.stage'),'error',json_extract(j.progress,'$.error'),
    'pauseReason',json_extract(j.progress,'$.pauseReason'),
    'uncertain',json_extract(j.progress,'$.uncertain'),
    'yieldWait',json_extract(j.progress,'$.yieldWait'),'retryAfter',json_extract(j.progress,'$.retryAfter'),
    'total',coalesce(json_array_length(j.progress,'$.parts'),0),
    'cleanTotal',json_extract(j.progress,'$.cleanTotal'),'cleanDone',json_array_length(j.progress,'$.clean'),
    'castTotal',json_extract(j.progress,'$.castTotal'),'castDone',coalesce(json_extract(j.progress,'$.castDone'),json_array_length(j.progress,'$.cast')),
    'autoResume',json_extract(j.progress,'$.autoResume'),'aiRequests',json_extract(j.progress,'$.aiRequests'),'aiChars',json_extract(j.progress,'$.aiChars'),
    'aiTokens',json_extract(j.progress,'$.aiTokens'),
    'synthesisDone',CASE WHEN json_extract(j.progress,'$.stage')='synthesizing' AND j.state IN ('running','paused','queued') THEN
      (SELECT count(*) FROM json_each(j.progress,'$.parts') part
      JOIN audio a ON a.chapter=j.chapter AND a.key=json_extract(part.value,'$.key')) END) progress
  FROM jobs j JOIN chapters c ON c.id=j.chapter JOIN books b ON b.id=c.book`
const sessionJobProjection = jobProjection.replace(
  "'error',json_extract(j.progress,'$.error'),",
  "'error',json_extract(j.progress,'$.error'),'errorDetail',substr(json_extract(j.progress,'$.errorDetail'),1,600),",
).replace(
  ' FROM jobs j ',
  ", (SELECT id FROM chapters WHERE book=c.book AND ordinal>c.ordinal ORDER BY ordinal LIMIT 1) nextId FROM jobs j ",
)
const jobsOrder = `ORDER BY CASE j.state WHEN 'running' THEN 0 WHEN 'paused' THEN 1 WHEN 'queued' THEN 2 ELSE 3 END,
  CASE WHEN j.state='queued' THEN j.priority END DESC,
  CASE WHEN j.state='queued' THEN j.created END, CASE WHEN j.state='queued' THEN j.rowid END,
  j.created DESC,j.rowid DESC`
const header = `SELECT c.id,c.book,c.rev,c.title,c.playback,c.playback_rev playbackRev,c.accepted_plan_sig acceptedPlanSig,c.accepted_job_id acceptedJobId,c.voice_dirty voiceDirty,b.roles_rev rolesRev,b.voice_rule voiceRule,b.title bookTitle,
  b.default_engine bookDefaultEngine,b.editorial_provider bookEditorialProvider,b.reading_voices readingVoices,
  EXISTS(SELECT 1 FROM chat_readings WHERE book=b.id) isSnippet,
  json_extract(c.editorial,'$.resultJob') editorialResultJob,
  (SELECT id FROM chapters WHERE book=c.book AND ordinal>c.ordinal ORDER BY ordinal LIMIT 1) nextId
  FROM chapters c JOIN books b ON b.id=c.book`

async function backupBeforeMigrate(root) {
  const dbPath = join(root, 'library.sqlite')
  if (!existsSync(dbPath)) return null
  const inspect = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const version = inspect.prepare('PRAGMA user_version').get().user_version
    if (version > 25) throw new Error('LIBRARY_VERSION_UNSUPPORTED')
    if (!version || version === 25) return null
    const stamp = new Date().toISOString().replace(/[-:]/gu, '').replace(/\.\d+Z$/u, 'Z')
    const dir = join(root, 'backups', 'pre-migrate', 'v' + version + '-to-v25-' + stamp + '-' + randomUUID())
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const dest = join(dir, 'library.sqlite')
    await backup(inspect, dest)
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(dest)) hash.update(chunk)
    const manifest = {
      from: version, to: 25, created: stamp,
      bytes: (await stat(dest)).size, sha256: hash.digest('hex'),
    }
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
    return dir
  } finally { inspect.close() }
}

const PERSISTENT_LIBRARY_ERRORS = /SQLITE_CORRUPT|SQLITE_NOTADB|SQLITE_FULL|SQLITE_READONLY|SQLITE_PERM|EACCES|EPERM|ENOSPC|LIBRARY_VERSION_UNSUPPORTED|not a database|file is not a database|disk image is malformed/
const REOPEN_DELAYS = [500, 2000, 5000]

export async function openLibrary(root, { audioLimit: initialAudioLimit = AUDIO_LIMIT } = {}) {
  await mkdir(root, { recursive: true, mode: 0o700 })
  await backupBeforeMigrate(root)
  let audioLimit = initialAudioLimit
  let worker
  let pending = new Map()
  let sequence = 0
  let failure
  let generation = 0
  let closing = false
  let closePromise = null
  let reopenPromise = null
  let recoveredHandler = null
  const sqlitePath = join(root, 'library.sqlite')

  function spawnWorker() {
    return new Worker(new URL('./database-worker.mjs', import.meta.url), {
      workerData: sqlitePath,
      env: {},
      resourceLimits: { maxYoungGenerationSizeMb: 16 },
    })
  }

  function rejectPending(error) {
    for (const item of pending.values()) item.reject(error)
    pending.clear()
  }

  function normalizeLibraryError(error) {
    const raw = error instanceof Error ? error : new Error(String(error?.message ?? error))
    const blob = `${raw.code ?? ''} ${raw.message ?? ''}`
    const hit = blob.match(/SQLITE_CORRUPT|SQLITE_NOTADB|SQLITE_FULL|SQLITE_READONLY|SQLITE_PERM|EACCES|EPERM|ENOSPC|LIBRARY_VERSION_UNSUPPORTED/)
    if (hit) return Object.assign(new Error(hit[0]), { cause: raw })
    if (/not a database|file is not a database/i.test(blob)) return Object.assign(new Error('SQLITE_NOTADB'), { cause: raw })
    if (/malformed|disk image/i.test(blob)) return Object.assign(new Error('SQLITE_CORRUPT'), { cause: raw })
    return raw
  }

  function rememberFailure(error) {
    if (!failure) failure = normalizeLibraryError(error)
    rejectPending(failure)
  }

  async function waitReady(target) {
    await new Promise((resolve, reject) => {
      let settled = false
      const finish = (error, value) => {
        if (settled) return
        settled = true
        if (error) reject(error)
        else resolve(value)
      }
      target.once('error', finish)
      target.once('message', message => finish(message?.error ? new Error(message.error) : null, message))
      target.once('exit', () => finish(new Error('LIBRARY_CLOSED')))
    })
  }

  function attach(target, gen) {
    target.on('message', ({ id, value, error, details }) => {
      if (gen !== generation) return
      const item = pending.get(id)
      pending.delete(id)
      if (error) item?.reject(Object.assign(new Error(error), { details }))
      else item?.resolve(value)
    })
    target.on('error', error => {
      if (gen !== generation) return
      rememberFailure(error instanceof Error ? error : new Error(String(error?.message ?? error)))
      void recover()
    })
    target.on('exit', () => {
      if (gen !== generation) return
      if (!failure) rememberFailure(new Error('LIBRARY_CLOSED'))
      else rejectPending(failure)
      void recover()
    })
  }

  async function recover() {
    if (closing || reopenPromise) return reopenPromise
    const reason = failure?.message ?? ''
    if (PERSISTENT_LIBRARY_ERRORS.test(reason) || reason === 'LIBRARY_CLOSED' && closing) return
    if (PERSISTENT_LIBRARY_ERRORS.test(reason)) return
    reopenPromise = (async () => {
      for (const delay of REOPEN_DELAYS) {
        if (closing) return
        await new Promise(resolve => setTimeout(resolve, delay))
        if (closing) return
        try {
          try { await worker?.terminate() } catch { /* already gone */ }
          const next = spawnWorker()
          try { await waitReady(next) } catch (error) {
            await next.terminate().catch(() => {})
            throw error
          }
          if (closing) {
            await next.terminate().catch(() => {})
            return
          }
          generation += 1
          worker = next
          pending = new Map()
          failure = undefined
          attach(next, generation)
          await execute([], false, false, { command: 'configureAudioLimit', args: { bytes: audioLimit } })
          if (typeof recoveredHandler === 'function') {
            try { await recoveredHandler() }
            catch { /* 隔离恢复回调异常，避免破坏已健康的新 Worker */ }
          }
          return
        } catch (error) {
          failure = undefined
          rememberFailure(error instanceof Error ? error : new Error(String(error?.message ?? error)))
          if (PERSISTENT_LIBRARY_ERRORS.test(failure?.message ?? '')) return
        }
      }
    })().finally(() => { reopenPromise = null })
    return reopenPromise
  }

  worker = spawnWorker()
  try { await waitReady(worker) } catch (error) {
    await worker.terminate().catch(() => {})
    throw normalizeLibraryError(error)
  }
  attach(worker, generation)

  function execute(statements, transaction = false, close = false, extra = {}) {
    if (closing && !close) return Promise.reject(new Error('LIBRARY_CLOSED'))
    if (failure) return Promise.reject(failure)
    return new Promise((resolve, reject) => {
      const id = sequence++
      pending.set(id, { resolve, reject })
      worker.postMessage({ id, statements, transaction, close, ...extra })
    })
  }
  const query = async (mode, text, args) => (await execute([sql(text, args, mode)]))[0]
  const get = (text, ...args) => query('get', text, args)
  const all = (text, ...args) => query('all', text, args)
  const run = (text, ...args) => query('run', text, args)
  const tx = commands => execute(commands, true)
  const command = (command, args, transaction = false, receipt) => execute([], transaction, false, { command, args, receipt })

  await execute([], false, false, { command: 'configureAudioLimit', args: { bytes: audioLimit } })

  return {
    close: () => {
      closing = true
      closePromise ??= execute([], false, true).catch(() => { /* already closed */ })
      return closePromise
    },
    health: () => ({ ok: !failure, error: failure?.message ?? null, generation }),
    setRecoveredHandler: handler => { recoveredHandler = typeof handler === 'function' ? handler : null },
    simulateWorkerExit: () => worker.terminate(),
    books: (offset = 0, q = '') => all(`SELECT b.id,b.title,b.default_engine defaultEngine,b.editorial_provider editorialProvider,b.reading_voices readingVoices,
      (SELECT count(*) FROM chapters WHERE book=b.id) chapters,
      (SELECT coalesce(sum(a.bytes),0) FROM audio a JOIN chapters c ON c.id=a.chapter WHERE c.book=b.id) audioBytes
      FROM books b WHERE NOT EXISTS(SELECT 1 FROM chat_readings WHERE book=b.id)
      AND b.title LIKE ? ESCAPE '\\' ORDER BY created DESC,id LIMIT 40 OFFSET ?`, titlePattern(q), offset).then(rows => rows.map(r => ({ ...r, readingVoices: parse(r.readingVoices) }))),
    chapters: async (book, offset = 0, q = '', { mode = null, engine = null } = {}) => {
      const filterMode = mode === 'reading' || mode === 'multi' ? mode : null
      const rawFilterEngine = typeof engine === 'string' && engine.trim() ? engine.trim() : null
      let filterEngine = rawFilterEngine
      if (filterMode === 'reading' && rawFilterEngine) {
        const bookRow = await get('SELECT reading_voices AS readingVoices FROM books WHERE id=?', book)
        const parsedReading = parse(bookRow?.readingVoices)
        const overrideEngine = typeof parsedReading?.override?.engine === 'string' && parsedReading.override.engine.trim()
          ? parsedReading.override.engine.trim()
          : null
        if (overrideEngine) filterEngine = overrideEngine
      }
      const clearedAtExpr = "json_extract(chapters.playback,'$.audioClearedAt')"
      const anyBaselineWhere = buildCompleteBaselineWhere('j', { chapterExpr: 'chapters.id', modeExpr: null, clearedAtExpr, allowVoiceUpdateOnly: true })
      const modeBaselineWhere = buildCompleteBaselineWhere('j', { chapterExpr: 'chapters.id', modeExpr: '?', clearedAtExpr, allowVoiceUpdateOnly: true })
      const activeBaselineOrder = `CASE
        WHEN (coalesce(json_extract(chapters.playback,'$.pinMode'), '')='explicit'
              OR coalesce(json_extract(chapters.playback,'$.pinnedAt'), 0) > 0)
             AND j.id = coalesce(json_extract(chapters.playback,'$.pinnedJob'), json_extract(chapters.playback,'$.job'))
        THEN 0
        WHEN coalesce(json_extract(chapters.playback,'$.modeSwitchedAt'), 0) > 0
             AND j.id = json_extract(chapters.playback,'$.job')
        THEN 1
        ELSE 2
      END, ${completeJobOrder}`
      const rows = await all(`SELECT id,ordinal,title,rev,characters,
      voice_dirty voiceDirty, accepted_plan_sig acceptedPlanSig, accepted_job_id acceptedJobId,
      EXISTS(SELECT 1 FROM audio WHERE chapter=chapters.id) hasAudio,
      EXISTS(SELECT 1 FROM jobs j WHERE ${anyBaselineWhere} AND j.rev=chapters.rev) hasCurrentComplete,
      EXISTS(SELECT 1 FROM jobs j WHERE ${anyBaselineWhere}) hasAnyComplete,
      ${filterMode ? `EXISTS(SELECT 1 FROM jobs j WHERE ${modeBaselineWhere}) hasModeBaseline,
      EXISTS(SELECT 1 FROM jobs j WHERE ${modeBaselineWhere} AND j.rev=chapters.rev
        ${filterEngine ? "AND json_extract(j.spec,'$.engine')=?" : ''}) hasTargetComplete,
      (SELECT f.dirty FROM chapter_mode_freshness f WHERE f.chapter=chapters.id AND f.mode=?) modeDirty,
      (SELECT f.target_engine FROM chapter_mode_freshness f WHERE f.chapter=chapters.id AND f.mode=?) modeTargetEngine,
      (SELECT f.accepted_plan_sig FROM chapter_mode_freshness f WHERE f.chapter=chapters.id AND f.mode=?) modeAcceptedSig,` : `(SELECT json_extract(j.spec,'$.mode') FROM jobs j WHERE ${anyBaselineWhere} ORDER BY ${activeBaselineOrder} LIMIT 1) activeBaselineMode,
      (SELECT j.rev=chapters.rev FROM jobs j WHERE ${anyBaselineWhere} ORDER BY ${activeBaselineOrder} LIMIT 1) activeBaselineCurrent,
      (SELECT f.dirty FROM chapter_mode_freshness f WHERE f.chapter=chapters.id AND f.mode='reading') readingDirty,
      (SELECT f.dirty FROM chapter_mode_freshness f WHERE f.chapter=chapters.id AND f.mode='multi') multiDirty,
      (SELECT f.accepted_plan_sig FROM chapter_mode_freshness f WHERE f.chapter=chapters.id AND f.mode='reading') readingAcceptedSig,
      (SELECT f.accepted_plan_sig FROM chapter_mode_freshness f WHERE f.chapter=chapters.id AND f.mode='multi') multiAcceptedSig,`}
      (SELECT j.state FROM jobs j WHERE j.chapter=chapters.id AND j.rev=chapters.rev
        ORDER BY CASE j.state WHEN 'running' THEN 0 WHEN 'queued' THEN 1 WHEN 'paused' THEN 2 ELSE 3 END,
          CASE WHEN j.state='queued' THEN j.priority END DESC, j.created DESC,j.rowid DESC LIMIT 1) jobState,
      (SELECT json_extract(j.progress,'$.error') FROM jobs j WHERE j.chapter=chapters.id AND j.rev=chapters.rev
        ORDER BY CASE j.state WHEN 'running' THEN 0 WHEN 'queued' THEN 1 WHEN 'paused' THEN 2 ELSE 3 END,
          CASE WHEN j.state='queued' THEN j.priority END DESC, j.created DESC,j.rowid DESC LIMIT 1) jobError,
      (SELECT json_extract(j.progress,'$.laivoxPause') FROM jobs j WHERE j.chapter=chapters.id AND j.rev=chapters.rev
        ORDER BY CASE j.state WHEN 'running' THEN 0 WHEN 'queued' THEN 1 WHEN 'paused' THEN 2 ELSE 3 END,
          CASE WHEN j.state='queued' THEN j.priority END DESC, j.created DESC,j.rowid DESC LIMIT 1) jobPause,
      (SELECT json_extract(j.progress,'$.autoResume') FROM jobs j WHERE j.chapter=chapters.id AND j.rev=chapters.rev
        ORDER BY CASE j.state WHEN 'running' THEN 0 WHEN 'queued' THEN 1 WHEN 'paused' THEN 2 ELSE 3 END,
          CASE WHEN j.state='queued' THEN j.priority END DESC, j.created DESC,j.rowid DESC LIMIT 1) jobAutoResume
      FROM chapters WHERE book=? AND title LIKE ? ESCAPE '\\' ORDER BY ordinal LIMIT 80 OFFSET ?`,
      ...(filterMode ? [filterMode, filterMode, ...(filterEngine ? [filterEngine] : []), filterMode, filterMode, filterMode] : []),
      book, titlePattern(q), offset)
      return rows.map(row => {
        const hasCompleteBaseline = Boolean(filterMode ? row.hasModeBaseline : row.hasAnyComplete)
        let audioStatus
        let effectiveVoiceDirty
        if (filterMode) {
          const engineMismatch = Boolean(filterEngine && row.modeTargetEngine && row.modeTargetEngine !== filterEngine)
          const targetDirty = row.modeDirty == null ? Boolean(row.voiceDirty) : Boolean(row.modeDirty)
          const targetAccepted = row.modeAcceptedSig ?? null
          const hasTargetReady = Boolean(row.hasTargetComplete || (filterMode === 'reading' && row.hasModeBaseline && row.modeDirty === 0))
          effectiveVoiceDirty = targetDirty
          audioStatus = !row.hasAudio
            ? 'none'
            : !hasCompleteBaseline
              ? 'partial'
              : (hasTargetReady && !targetDirty && !engineMismatch)
                ? 'ready'
                : (targetAccepted && !engineMismatch)
                  ? 'accepted'
                  : 'stale'
        } else {
          const activeMode = normalizeBaselineMode(row.activeBaselineMode)
          const rawModeDirty = activeMode === 'reading'
            ? row.readingDirty
            : (activeMode === 'multi' ? row.multiDirty : null)
          const rawModeAccepted = activeMode === 'reading'
            ? row.readingAcceptedSig
            : (activeMode === 'multi' ? row.multiAcceptedSig : null)
          const targetDirty = rawModeDirty == null ? Boolean(row.voiceDirty) : Boolean(rawModeDirty)
          const targetAccepted = rawModeAccepted ?? (activeMode ? null : row.acceptedPlanSig)
          const activeReady = Boolean(
            row.activeBaselineCurrent
            || (activeMode === 'reading' && rawModeDirty === 0)
            || (!activeMode && row.hasCurrentComplete),
          )
          effectiveVoiceDirty = targetDirty
          audioStatus = !row.hasAudio
            ? 'none'
            : !hasCompleteBaseline
              ? 'partial'
              : (activeReady && !targetDirty)
                ? 'ready'
                : targetAccepted
                  ? 'accepted'
                  : 'stale'
        }
        return {
          ...row,
          hasCompleteBaseline,
          voiceDirty: effectiveVoiceDirty,
          audioStatus,
        }
      })
    },
    async chapterIds(book) {
      if (typeof book !== 'string' || !book) throw new Error('INVALID_INPUT')
      const [rows, total] = await execute([
        sql('SELECT id FROM chapters WHERE book=? ORDER BY ordinal LIMIT 500', [book], 'all'),
        sql('SELECT count(*) total FROM chapters WHERE book=?', [book], 'get'),
      ], 'read')
      return { ids: rows.map(row => row.id), total: total?.total ?? 0 }
    },
    async bulkIds({ book, chapter, states, ids } = {}) {
      const allowed = new Set(['queued', 'paused', 'running'])
      if (!Array.isArray(states) || !states.length || states.some(state => !allowed.has(state))) throw new Error('INVALID_INPUT')
      if (chapter != null && (typeof chapter !== 'string' || !chapter)) throw new Error('INVALID_INPUT')
      if (book != null && (typeof book !== 'string' || !book)) throw new Error('INVALID_INPUT')
      const scope = ['state IN (' + states.map(() => '?').join(',') + ')']
      const args = [...states]
      if (chapter) { scope.push('chapter=?'); args.push(chapter) }
      if (book) { scope.push('chapter IN (SELECT id FROM chapters WHERE book=?)'); args.push(book) }
      if (ids) {
        if (!ids.length) return []
        scope.push('id IN (' + ids.map(() => '?').join(',') + ')')
        args.push(...ids)
      }
      return (await all(`SELECT id FROM jobs WHERE ${scope.join(' AND ')} ORDER BY created,rowid LIMIT 1000`, ...args))
        .map(row => row.id)
    },
    async bulkJobFacts(ids) {
      if (!Array.isArray(ids) || !ids.length) return []
      const list = ids.filter(id => typeof id === 'string' && id).slice(0, 1000)
      if (!list.length) return []
      return all(`SELECT id, chapter, json_extract(spec,'$.engine') engine, json_extract(spec,'$.mode') mode,
        json_extract(spec,'$.purpose') purpose FROM jobs WHERE id IN (${list.map(() => '?').join(',')})`, ...list)
    },
    chapterHeader: async id => {
      const row = await get(header + ' WHERE c.id=?', id)
      return row ? { ...row, readingVoices: parse(row.readingVoices) } : undefined
    },
    operation: (id, receipt) => command('operation', receipt ?? { id }),
    operationGrant: id => command('operationGrant', { id }),
    jobGrants: jobId => command('jobGrants', { jobId }),
    recordGrant: grant => command('recordGrant', grant, true),
    updateOperationState: args => command('updateOperationState', args, true),
    listPendingOperations: args => command('listPendingOperations', args ?? {}, 'read'),
    settings: () => command('settings'),
    libraryId: () => command('libraryId', {}, true),
    saveSettings: async function (expected, changes) {
      const saved = await command('saveSettings', { expected, changes }, true)
      if (Object.hasOwn(changes ?? {}, 'audioLimit')) await this.configureAudioLimit(changes.audioLimit)
      return saved
    },
    registerCredentialSlot: args => command('registerCredentialSlot', args, true),
    activateCredentialSlot: args => command('activateCredentialSlot', args, true),
    retireCredentialSlot: args => command('retireCredentialSlot', args, true),
    listCredentialSlots: args => command('listCredentialSlots', args ?? {}, 'read'),
    acquireCredentialLease: args => command('acquireCredentialLease', args, true),
    releaseCredentialLease: args => command('releaseCredentialLease', args, true),
    listCredentialLeases: args => command('listCredentialLeases', args ?? {}, 'read'),
    dropForeignCredentialLeases: args => command('dropForeignCredentialLeases', args, true),
    markCredentialSlotDeleting: args => command('markCredentialSlotDeleting', args, true),
    scheduleCredentialSlotRetry: args => command('scheduleCredentialSlotRetry', args, true),
    deleteCredentialSlot: args => command('deleteCredentialSlot', args, true),
    prepareBatch: (ids, input) => command('prepareBatch', { ids, input }, 'read'),
    estimateGroup: (ids, input, windows) => command('estimateGroup', {
      ids, input, cleanWindow: windows.cleanWindow, castWindow: windows.castWindow,
      ...(Number.isSafeInteger(windows.version) ? { version: windows.version } : {}),
      extract: windows.extract === true, extractChars: windows.extractChars,
    }, 'read'),
    async saveProduction(args) {
      const result = await command('saveProduction', args, true, args.receipt)
      return args.receipt ? result.result : result
    },
    revision: async id => (await get('SELECT rev FROM chapters WHERE id=?', id))?.rev,
    async chapter(id) {
      const row = await get(`SELECT c.*,b.title bookTitle,b.roles_rev rolesRev,b.voice_rule voiceRule,c.playback_rev playbackRev,
        b.default_engine bookDefaultEngine,b.editorial_provider bookEditorialProvider,b.reading_voices readingVoices,
        EXISTS(SELECT 1 FROM chat_readings WHERE book=b.id) isSnippet FROM chapters c JOIN books b ON b.id=c.book WHERE c.id=?`, id)
      if (!row) throw new Error('CHAPTER_NOT_FOUND')
      return { ...row, editorial: parse(row.editorial), playback: parse(row.playback), readingVoices: parse(row.readingVoices) }
    },
    async chapterDetail(id) {
      const [row, roles] = await execute([
        sql(`SELECT c.*,b.title bookTitle,b.roles_rev rolesRev,b.voice_rule voiceRule,c.playback_rev playbackRev,
          b.default_engine bookDefaultEngine,b.editorial_provider bookEditorialProvider,b.reading_voices readingVoices,
          EXISTS(SELECT 1 FROM chat_readings WHERE book=b.id) isSnippet,
          (SELECT id FROM chapters WHERE book=c.book AND ordinal<c.ordinal ORDER BY ordinal DESC LIMIT 1) previousId,
          (SELECT id FROM chapters WHERE book=c.book AND ordinal>c.ordinal ORDER BY ordinal LIMIT 1) nextId
          FROM chapters c JOIN books b ON b.id=c.book WHERE c.id=?`, [id], 'get'),
        sql('SELECT id,name,gender,age,voices,meta FROM roles WHERE book=(SELECT book FROM chapters WHERE id=?) ORDER BY rowid', [id], 'all'),
      ], 'read')
      if (!row) throw new Error('CHAPTER_NOT_FOUND')
      return { ...row, editorial: parse(row.editorial), playback: parse(row.playback), readingVoices: parse(row.readingVoices),
        roles: roles.map(role => ({ ...role, voices: parse(role.voices), meta: parse(role.meta) })) }
    },
    async manual(title, text, bookId) {
      const id = randomUUID()
      const book = bookId ?? randomUUID()
      if (bookId && !await get('SELECT id FROM books WHERE id=?', bookId)) throw new Error('BOOK_NOT_FOUND')
      if (bookId && await get('SELECT 1 FROM chat_readings WHERE book=?', bookId)) throw new Error('INVALID_INPUT')
      if (bookId && (await get('SELECT count(*) total FROM chapters WHERE book=?', bookId))?.total >= 5000) throw new Error('IMPORT_TOO_MANY_CHAPTERS')
      if (bookId) await run('INSERT INTO chapters(id,book,ordinal,title,text,characters) VALUES(?,?,coalesce((SELECT max(ordinal) FROM chapters WHERE book=?),0)+1,?,?,length(?))', id, book, book, title, text, text)
      else {
        const currentSettings = (await command('settings'))?.values ?? null
        const defaultEngine = typeof currentSettings?.engine === 'string' && currentSettings.engine.trim() ? currentSettings.engine.trim() : 'edge'
        await tx([newBook(book, title, null, VOICE_RULE_LATEST, defaultEngine), newChapter(id, book, 1, title, text)])
      }
      return this.chapter(id)
    },
    async saveChapter(id, expected, { title, text, editorial, baseEditorialResultJob }) {
      const current = await get('SELECT text FROM chapters WHERE id=?', id)
      const textChanged = Boolean(current && current.text !== text)
      const guard = baseEditorialResultJob === undefined ? '' : " AND json_extract(editorial,'$.resultJob') IS ?"
      const args = [title, text, text, json(editorial), id, expected]
      if (guard) args.push(baseEditorialResultJob)
      const stmts = [sql('UPDATE chapters SET rev=rev+1,title=?,text=?,characters=length(?),editorial=? WHERE id=? AND rev=?' + guard, args, 'run', 1)]
      if (textChanged) {
        stmts.push(sql('DELETE FROM chapter_script_versions WHERE chapter=?', [id]))
        stmts.push(sql(`INSERT INTO chapter_mode_freshness(chapter, mode, dirty, dirty_rev, accepted_plan_sig, accepted_job_id)
          VALUES(?, 'reading', 1, 1, NULL, NULL)
          ON CONFLICT(chapter, mode) DO UPDATE SET dirty=1, dirty_rev=chapter_mode_freshness.dirty_rev+1, desired_plan_sig=NULL, accepted_plan_sig=NULL, accepted_job_id=NULL`, [id]))
      }
      await tx(stmts)
      return this.chapter(id)
    },
    async publishEditorial(id, rev, editorial, { bumpRev = false, job = null } = {}) {
      if (!bumpRev) {
        const { changes } = await run('UPDATE chapters SET editorial=? WHERE id=? AND rev=?', json(editorial), id, rev)
        if (!changes) throw new Error('VERSION_CONFLICT')
        return
      }
      // The chapter moves forward so older audio is stale. This job moves with it,
      // otherwise the open chapter stops seeing the task that just published.
      const commands = [
        sql('UPDATE chapters SET rev=rev+1, editorial=? WHERE id=? AND rev=?', [json(editorial), id, rev], 'run', 1),
        sql(`INSERT INTO chapter_mode_freshness(chapter, mode, dirty, dirty_rev, accepted_plan_sig, accepted_job_id)
          VALUES(?, 'reading', 1, 1, NULL, NULL)
          ON CONFLICT(chapter, mode) DO UPDATE SET dirty=1, dirty_rev=chapter_mode_freshness.dirty_rev+1, desired_plan_sig=NULL, accepted_plan_sig=NULL, accepted_job_id=NULL`, [id]),
      ]
      if (typeof job === 'string') commands.push(sql('UPDATE jobs SET rev=rev+1 WHERE id=? AND chapter=? AND rev=?', [job, id, rev], 'run', 1))
      await tx(commands)
    },
    async roles(book) {
      return (await all('SELECT id,name,gender,age,voices,meta FROM roles WHERE book=? ORDER BY rowid', book)).map(role => ({ ...role, voices: parse(role.voices), meta: parse(role.meta) }))
    },
    // The voice rule the book was created with (see domain/voice-assignment.mjs).
    async voiceRule(book) {
      const row = await get('SELECT voice_rule FROM books WHERE id=?', book)
      if (!row) throw new Error('BOOK_NOT_FOUND')
      return row.voice_rule
    },
    // Moves a book to the latest rule (only ever up). Refused while the book has
    // work in progress, so one job never mixes old and new voices.
    setVoiceRule: (book, rule, baseRolesRev) => command('setVoiceRule', { book, rule, baseRolesRev }, true),
    setBookPreferences: args => command('setBookPreferences', args, true),
    async addRoles(book, roles) {
      if (!roles.length) return
      await command('addRoles', { book, roles }, true)
    },
    mergeCloudRoles: (book, characters) => command('mergeCloudRoles', { book, characters }, true),
    mergeRolesPair: (book, sourceId, targetId) => command('mergeRolesPair', { book, sourceId, targetId }, true),
    saveScriptVersionCandidate: args => command('saveScriptVersionCandidate', args, true),
    getScriptVersionSlot: args => command('getScriptVersionSlot', args, 'read'),
    deleteScriptVersionSlot: args => command('deleteScriptVersionSlot', args, true),
    adoptScriptVersionCandidate: args => command('adoptScriptVersionCandidate', args, true),
    restorePreviousScriptVersion: args => command('restorePreviousScriptVersion', args, true),
    pinChapterPlayback: args => command('pinChapterPlayback', args, true),
    async saveRoleBook(args) {
      const result = await command('saveRoleBook', args, true, args.receipt)
      return args.receipt ? result.result : result
    },
    async saveReadingVoice(args) {
      const result = await command('saveReadingVoice', args, true, args.receipt)
      return args.receipt ? result.result : result
    },
    bookReadingVoices: async book => (await get('SELECT reading_voices FROM books WHERE id=?', book))?.reading_voices ? parse((await get('SELECT reading_voices FROM books WHERE id=?', book)).reading_voices) : null,
    chapterModeFreshness: async (chapter, mode = null) => command('chapterModeFreshness', { chapter, mode }, 'read'),
    setChapterModeFreshness: args => command('setChapterModeFreshness', args, true),
    clearModeDirtyIfCurrent: args => command('clearModeDirtyIfCurrent', args, true),
    initBatchBudget: args => command('initBatchBudget', args, true),
    reserveBatchBudget: args => command('reserveBatchBudget', args, true),
    settleBatchBudget: args => command('settleBatchBudget', args, true),
    releaseBatchBudget: args => command('releaseBatchBudget', args, true),
    markBatchBudgetUncertain: args => command('markBatchBudgetUncertain', args, true),
    recoverBatchBudgetLedger: args => command('recoverBatchBudgetLedger', args, true),
    async job(id) { return unpack(await get('SELECT * FROM jobs WHERE id=?', id)) },
    async jobs(session) {
      return (session ? await all(jobProjection + ' WHERE session=? ORDER BY j.created DESC LIMIT 60', session)
        : await all(jobProjection + ' ' + jobsOrder + ' LIMIT 100')).map(unpack)
    },
    async sessionBoard(session) {
      const [jobs, count, latest] = await execute([
        sql(sessionJobProjection + " WHERE j.session=? AND j.state IN ('queued','running','paused') ORDER BY CASE j.state WHEN 'running' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, j.created DESC LIMIT 12", [session], 'all'),
        sql("SELECT count(*) total FROM jobs WHERE session=? AND state IN ('queued','running','paused')", [session], 'get'),
        sql(sessionJobProjection + " WHERE j.session=? AND j.state IN ('completed','cancelled') ORDER BY j.created DESC, j.rowid DESC LIMIT 1", [session], 'get'),
      ], 'read')
      const total = count?.total ?? 0
      return { jobs: jobs.map(unpack), overflow: Math.max(0, total - jobs.length), latest: unpack(latest) }
    },
    async chapterResume(id) {
      if (typeof id !== 'string' || !id) return null
      const row = await get(`SELECT c.id,c.title,b.title bookTitle,c.playback,
        EXISTS(SELECT 1 FROM chat_readings WHERE book=b.id) isSnippet,
        (SELECT id FROM chapters WHERE book=c.book AND ordinal>c.ordinal ORDER BY ordinal LIMIT 1) nextId
        FROM chapters c JOIN books b ON b.id=c.book WHERE c.id=?`, id)
      if (!row) return null
      const playback = parse(row.playback)
      return {
        id: row.id, title: row.title, bookTitle: row.bookTitle, isSnippet: Boolean(row.isSnippet), nextId: row.nextId ?? null,
        n: Number.isInteger(playback?.n) && playback.n >= 0 ? playback.n : null,
        offset: Number.isFinite(playback?.offset) && playback.offset >= 0 ? playback.offset : null,
        job: typeof playback?.job === 'string' ? playback.job : null,
      }
    },
    async jobsPage({ book, chapter, state, offset = 0, limit = 30, checkChapters = null }) {
      const scope = [book && 'c.book=?', chapter && 'c.id=?'].filter(Boolean)
      const values = [book, chapter].filter(Boolean)
      const where = list => list.length ? ' WHERE ' + list.join(' AND ') : ''
      const filtered = where(state ? [...scope, 'j.state=?'] : scope)
      const safeCheckChapters = Array.isArray(checkChapters)
        ? [...new Set(checkChapters.filter(id => typeof id === 'string' && id.trim()))].slice(0, 200)
        : []
      const statements = [
        sql(jobProjection + filtered + ' ' + jobsOrder + ' LIMIT ? OFFSET ?',
          [...values, ...(state ? [state] : []), limit, offset], 'all'),
        sql('SELECT j.state,count(*) count FROM jobs j JOIN chapters c ON c.id=j.chapter' + where(scope) + ' GROUP BY j.state', values, 'all'),
      ]
      if (limit === 0) {
        statements.push(
          sql("SELECT DISTINCT c.book AS book FROM jobs j JOIN chapters c ON c.id=j.chapter WHERE j.state IN ('queued','running','paused') LIMIT 200", [], 'all'),
          sql("SELECT DISTINCT c.id AS chapter FROM jobs j JOIN chapters c ON c.id=j.chapter WHERE j.state IN ('queued','running','paused') LIMIT 201", [], 'all'),
        )
        if (safeCheckChapters.length) {
          statements.push(sql(
            `SELECT DISTINCT j.chapter AS chapter FROM jobs j WHERE j.state IN ('queued','running','paused') AND j.chapter IN (${safeCheckChapters.map(() => '?').join(',')})`,
            safeCheckChapters, 'all',
          ))
        }
      }
      const results = await execute(statements, 'read')
      const [rows, counts] = results
      const breakdown = Object.fromEntries(counts.map(row => [row.state, row.count]))
      const page = { jobs: rows.map(unpack), counts: breakdown, total: state ? breakdown[state] ?? 0 : counts.reduce((n, row) => n + row.count, 0) }
      if (limit === 0) {
        const activeBookRows = results[2] ?? []
        const activeChapterRows = results[3] ?? []
        const activeChaptersTruncated = activeChapterRows.length > 200
        page.activeBooks = activeBookRows.map(r => r.book)
        page.activeChapters = activeChapterRows.slice(0, 200).map(r => r.chapter)
        page.activeChaptersTruncated = activeChaptersTruncated
        if (safeCheckChapters.length) {
          page.activeMatchedChapters = (results[4] ?? []).map(r => r.chapter)
        }
      }
      return page
    },
    async historicalAudioJob(chapter) {
      const chRow = await get('SELECT playback FROM chapters WHERE id=?', chapter)
      const clearedAt = resolveAudioClearedAt(parse(chRow?.playback))
      const clearGuard = clearedAt > 0 ? 'AND j.created > ? AND coalesce(j.completed_at, j.created) > ?' : ''
      const clearArgs = clearedAt > 0 ? [clearedAt, clearedAt] : []
      return unpack(await get(`SELECT j.* FROM jobs j WHERE j.chapter=? AND json_extract(j.spec,'$.purpose')='generate'
        AND EXISTS (SELECT 1 FROM audio WHERE chapter=j.chapter)
        AND EXISTS (SELECT 1 FROM json_each(j.progress,'$.parts') p
          JOIN audio a ON a.chapter=j.chapter AND a.key=json_extract(p.value,'$.key'))
        ${clearGuard}
        ORDER BY coalesce(j.completed_at, j.created) DESC,j.created DESC,j.rowid DESC LIMIT 1`, chapter, ...clearArgs))
    },
    listCompleteAudioJobs: async (chapter, limit = 5) => (await command('listCompleteAudioJobs', { chapter, limit }, 'read')).map(unpack),
    // Newest generate job whose plan is finished and whose every part has audio,
    // at any revision. Ordered so the first match is the one to keep playing.
    async latestCompleteAudioJob(chapter) {
      return unpack(await get(latestCompleteAudioJobSQL, chapter))
    },
    async completeBaselineJob(chapter, mode, preferredJobId = null) {
      const targetMode = normalizeBaselineMode(mode)
      if (typeof chapter !== 'string' || !chapter || !targetMode) {
        return { hasCompleteBaseline: false, baselineJobId: null, job: null }
      }
      const pref = typeof preferredJobId === 'string' && preferredJobId ? preferredJobId : null
      const baselineWhere = buildCompleteBaselineWhere('j', {
        chapterExpr: 'c.id',
        modeExpr: '?',
        clearedAtExpr: "json_extract(c.playback,'$.audioClearedAt')",
      })
      const row = await get(
        `SELECT j.* FROM jobs j JOIN chapters c ON c.id=j.chapter
         WHERE ${baselineWhere} AND j.chapter=?
         ORDER BY CASE WHEN ? IS NOT NULL AND j.id=? THEN 0 ELSE 1 END, ${completeJobOrder}
         LIMIT 1`,
        targetMode, chapter, pref, pref,
      )
      const job = unpack(row)
      return {
        hasCompleteBaseline: Boolean(job),
        baselineJobId: job?.id ?? null,
        job,
      }
    },
    // Parts the gateway already accepted for this chapter, oldest job first so a
    // newer acceptance wins. Parts that have used up their resubmits are left
    // out: a new job must be able to start those again.
    async acceptedParts(chapter, exclude = '') {
      const rows = await all(`SELECT progress FROM jobs WHERE chapter=? AND id<>?
        AND json_extract(spec,'$.engine')='laivox' ORDER BY created DESC,rowid DESC LIMIT 12`, chapter, exclude)
      const parts = []
      for (const row of rows.reverse()) {
        for (const part of parse(row.progress)?.parts ?? []) {
          if (!part?.requestId && !part?.taskId) continue
          if (Number.isInteger(part.resubmits) && part.resubmits >= MAX_RESUBMITS) continue
          parts.push(part)
        }
      }
      return parts
    },
    async chapterJobs(chapter, rev) {
      return (await all(`SELECT * FROM jobs j WHERE j.chapter=? AND j.rev=? ORDER BY ${completeJobOrder} LIMIT 12`, chapter, rev)).map(unpack)
    },
    async chapterProgressJobs(chapter, rev) {
      return (await all(`SELECT * FROM jobs j WHERE j.chapter=? AND j.rev=? ORDER BY ${completeJobOrder} LIMIT 12`, chapter, rev)).map(row => {
        const job = unpack(row)
        if (!job?.progress || typeof job.progress !== 'object') return job
        const parts = Array.isArray(job.progress.parts)
          ? job.progress.parts.map(({ text, source, ...part }) => part)
          : job.progress.parts
        return { ...job, progress: { ...job.progress, parts } }
      })
    },
    async chapterOperation(chapter, rev) {
      return unpack(await get(`SELECT * FROM jobs WHERE chapter=? AND rev=?
        ORDER BY CASE state WHEN 'running' THEN 0 WHEN 'queued' THEN 1 WHEN 'paused' THEN 2 ELSE 3 END,
          CASE WHEN state='queued' THEN priority END DESC, created DESC,rowid DESC LIMIT 1`, chapter, rev))
    },
    reserveJobPriority: async () => (await get('UPDATE job_priorities SET value=value+1 RETURNING value')).value,
    async enqueue(entries, priority = 0, receipt = null, claim = null, grant = null, batchParentId = null) {
      if (!entries.length) return []
      const created = Date.now()
      const commands = entries.map(entry => sql(
        "INSERT INTO jobs(id,chapter,rev,session,state,spec,created,priority) SELECT ?,id,rev,?,'queued',?,MAX(?, coalesce(json_extract(chapters.playback,'$.audioClearedAt'),0)+1),? FROM chapters WHERE id=? AND rev=? AND NOT EXISTS (SELECT 1 FROM jobs WHERE chapter=? AND rev=? AND session IS ? AND spec=? AND state IN ('queued','running','paused'))",
        [entry.id, entry.session, json(entry.spec), created, priority, entry.chapter, entry.rev, entry.chapter, entry.rev, entry.session, json(entry.spec)]))
      const guards = entries.map(entry => {
        const hasWholeModeDirtyRev = entry.spec?.purpose === 'generate'
          && entry.spec?.retake !== true
          && Number.isSafeInteger(entry.spec?.modeDirtyRev)
        const entryMode = entry.spec?.mode === 'reading' ? 'reading' : 'multi'
        if (entry.rolesRev === undefined) {
          return hasWholeModeDirtyRev
            ? sql(`UPDATE chapters SET rev=rev WHERE id=? AND rev=?
                AND coalesce((SELECT dirty_rev FROM chapter_mode_freshness WHERE chapter=chapters.id AND mode=?), 0)=?`,
              [entry.chapter, entry.rev, entryMode, entry.spec.modeDirtyRev], 'run', 1)
            : sql('UPDATE chapters SET rev=rev WHERE id=? AND rev=?', [entry.chapter, entry.rev], 'run', 1)
        }
        return hasWholeModeDirtyRev
          ? sql(`UPDATE chapters SET rev=rev WHERE id=? AND rev=? AND json_extract(editorial,'$.resultJob') IS ?
              AND (SELECT roles_rev FROM books WHERE id=chapters.book)=?
              AND coalesce((SELECT dirty_rev FROM chapter_mode_freshness WHERE chapter=chapters.id AND mode=?), 0)=?`,
            [entry.chapter, entry.rev, entry.editorialResultJob, entry.rolesRev, entryMode, entry.spec.modeDirtyRev], 'run', 1)
          : sql(`UPDATE chapters SET rev=rev WHERE id=? AND rev=? AND json_extract(editorial,'$.resultJob') IS ?
              AND (SELECT roles_rev FROM books WHERE id=chapters.book)=?`,
            [entry.chapter, entry.rev, entry.editorialResultJob, entry.rolesRev], 'run', 1)
      })
      const targetUpdates = []
      for (const entry of entries) {
        const isWholeGenerate = entry.spec?.purpose === 'generate'
          && entry.spec?.retake !== true
          && (entry.spec?.voiceUpdateOnly === true
            || (!entry.spec?.only
              && !(Array.isArray(entry.spec?.ranges) && entry.spec.ranges.length > 0)
              && !(Array.isArray(entry.spec?.partIds) && entry.spec.partIds.length > 0)))
        const targetEngine = typeof entry.spec?.engine === 'string' && entry.spec.engine.trim() ? entry.spec.engine.trim() : null
        if (!isWholeGenerate || !targetEngine) continue
        const entryMode = entry.spec?.mode === 'reading' ? 'reading' : 'multi'
        targetUpdates.push(sql(
          `INSERT INTO chapter_mode_freshness(chapter, mode, target_engine, desired_plan_sig, dirty, dirty_rev)
           VALUES(?, ?,
             CASE WHEN ?='reading'
               THEN coalesce(
                 nullif(trim(coalesce((SELECT json_extract(b.reading_voices, '$.override.engine') FROM chapters c JOIN books b ON b.id=c.book WHERE c.id=?), '')), ''),
                 ?
               )
               ELSE ?
             END,
             NULL, 0, 0)
           ON CONFLICT(chapter, mode) DO UPDATE SET
             target_engine=excluded.target_engine,
             desired_plan_sig=CASE
               WHEN chapter_mode_freshness.target_engine IS NOT excluded.target_engine
                 OR chapter_mode_freshness.desired_plan_sig LIKE 'parts:force-refresh:%'
               THEN NULL
               ELSE chapter_mode_freshness.desired_plan_sig
             END`,
          [entry.chapter, entryMode, entryMode, entry.chapter, targetEngine, targetEngine],
          'run',
        ))
      }
      const reads = entries.map(entry => sql("SELECT * FROM jobs WHERE chapter=? AND rev=? AND session IS ? AND spec=? AND state IN ('queued','running','paused') ORDER BY rowid DESC LIMIT 1",
        [entry.chapter, entry.rev, entry.session, json(entry.spec)], 'get'))
      const statements = [
        ...(claim ? [sql("UPDATE proposals SET state='accepted',payload=? WHERE id=? AND session=? AND state='pending'",
          [json(claim.payload), claim.id, claim.session], 'run', 1)] : []),
        ...guards, ...targetUpdates, ...commands, ...reads,
      ]
      const result = receipt ? await execute(statements, true, false, { receipt, args: { count: reads.length, grant, batchParentId } }) : await tx(statements)
      if (result.replay) {
        const jobs = await Promise.all(result.result.map(id => this.job(id)))
        if (jobs.some(job => !job)) throw new Error('JOB_NOT_FOUND')
        return { replay: true, jobs }
      }
      const jobs = (receipt ? result.value : result).slice(-reads.length).map(row => {
        if (!row) throw new Error('VERSION_CONFLICT')
        return unpack(row)
      })
      return receipt ? { replay: false, jobs } : jobs
    },
    async createChatJob({ proposal, session, title, text, spec, priority, grant }) {
      const book = randomUUID(), chapter = randomUUID(), id = randomUUID()
      const result = await tx([
        // The accepted proposal remembers its job so the tool card can open it.
        // Only the summary stays (the text is now the chapter), plus the job so the
        // tool card and the reply line can open it.
        ...(proposal ? [sql("UPDATE proposals SET state='accepted',payload=? WHERE id=? AND session=? AND state='pending'",
          [json({ ...proposalSummary(proposal.payload), job: id, chapter }), proposal.id, session], 'run', 1)] : []),
        newBook(book, '对话朗读', null),
        sql('INSERT INTO chat_readings(book,session,touched) VALUES(?,?,?)', [book, session, Date.now()]),
        newChapter(chapter, book, 1, title, text),
        ...(grant ? [
          sql('INSERT INTO operations VALUES(?,?,?,?,?)', [grant.operationId, 'chat', grant.planDigest, json({ job: id }), Date.now()]),
          sql('INSERT INTO operation_grants VALUES(?,?,?,?,?,?,?,?)', [grant.operationId, grant.ownerId, grant.scopeSubject, grant.purpose, grant.planDigest, json(grant.scope), grant.termsVersion, Date.now()]),
          sql('INSERT INTO operation_state VALUES(?,?,?,?,?)', [grant.operationId, 'accepted', 1, '{}', Date.now()]),
          sql('INSERT INTO job_grants VALUES(?,?,?,?,?)', [id, 1, grant.operationId, json(grant.scope), Date.now()]),
        ] : []),
        sql("INSERT INTO jobs(id,chapter,rev,session,state,spec,created,priority) VALUES(?,?,1,?,'queued',?,?,?) RETURNING *",
          [id, chapter, session, json(spec), Date.now(), priority], 'get'),
      ])
      return unpack(result.at(-1))
    },
    async next(skip = {}) {
      const books = Array.isArray(skip.books) ? skip.books.filter(id => typeof id === 'string' && id) : []
      const chapters = Array.isArray(skip.chapters) ? skip.chapters.filter(id => typeof id === 'string' && id) : []
      const blocked = []
      const args = []
      if (chapters.length) {
        blocked.push(`chapter NOT IN (${chapters.map(() => '?').join(',')})`)
        args.push(...chapters)
      }
      if (books.length) {
        blocked.push(`chapter NOT IN (SELECT id FROM chapters WHERE book IN (${books.map(() => '?').join(',')}))`)
        args.push(...books)
      }
      const extra = blocked.length ? ' AND ' + blocked.join(' AND ') : ''
      return unpack(await get(`
        UPDATE jobs SET state='running'
        WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE state='running') AND id=(
          SELECT id FROM jobs WHERE state='queued'${extra} ORDER BY priority DESC,created,rowid LIMIT 1
        ) RETURNING *`, ...args))
    },
    async peekNextQueued(skip = {}) {
      const books = Array.isArray(skip.books) ? skip.books.filter(id => typeof id === 'string' && id) : []
      const chapters = Array.isArray(skip.chapters) ? skip.chapters.filter(id => typeof id === 'string' && id) : []
      const blocked = []
      const args = []
      if (chapters.length) {
        blocked.push(`chapter NOT IN (${chapters.map(() => '?').join(',')})`)
        args.push(...chapters)
      }
      if (books.length) {
        blocked.push(`chapter NOT IN (SELECT id FROM chapters WHERE book IN (${books.map(() => '?').join(',')}))`)
        args.push(...books)
      }
      const extra = blocked.length ? ' AND ' + blocked.join(' AND ') : ''
      return unpack(await get(
        `SELECT * FROM jobs WHERE state='queued'${extra} ORDER BY priority DESC,created,rowid LIMIT 1`,
        ...args,
      ))
    },
    async hasHigherQueued(priority, skip = {}) {
      const books = Array.isArray(skip?.books) ? skip.books.filter(id => typeof id === 'string' && id) : []
      const chapters = Array.isArray(skip?.chapters) ? skip.chapters.filter(id => typeof id === 'string' && id) : []
      const blocked = []
      const args = ['queued', priority]
      if (chapters.length) {
        blocked.push(`chapter NOT IN (${chapters.map(() => '?').join(',')})`)
        args.push(...chapters)
      }
      if (books.length) {
        blocked.push(`chapter NOT IN (SELECT id FROM chapters WHERE book IN (${books.map(() => '?').join(',')}))`)
        args.push(...books)
      }
      const extra = blocked.length ? ' AND ' + blocked.join(' AND ') : ''
      return Boolean(await get(`SELECT 1 AS hit FROM jobs WHERE state=? AND priority>?${extra} LIMIT 1`, ...args))
    },
    async previousCast(book, ordinal) {
      if (typeof book !== 'string' || !Number.isInteger(ordinal)) return null
      const rows = await all('SELECT id,ordinal,rev,editorial FROM chapters WHERE book=? AND ordinal<? ORDER BY ordinal DESC LIMIT 8', book, ordinal)
      for (const row of rows) {
        const editorial = parse(row.editorial)
        if (!editorial?.cast) continue
        if (editorial.version === 3 && Array.isArray(editorial.lines)) {
          return { id: row.id, ordinal: row.ordinal, rev: row.rev, annotations: editorial.annotations ?? {}, lines: editorial.lines }
        }
        if (!editorial.annotations) continue
        return { id: row.id, ordinal: row.ordinal, rev: row.rev, annotations: editorial.annotations }
      }
      return null
    },
    // A job still marked running at start-up was cut off by a restart or crash;
    // clear any scheduled auto-resume timer or stale yield-wait marker too.
    async requeueInterrupted() {
      await run(`UPDATE jobs
        SET state=CASE WHEN state='running' THEN 'paused' ELSE state END,
            progress=CASE
              WHEN state='running' THEN json_remove(json_set(progress,'$.pauseReason','restart'),'$.autoResume','$.yieldWait')
              ELSE json_remove(progress,'$.autoResume','$.yieldWait')
            END
        WHERE state='running'
           OR (state IN ('paused','queued','partial') AND (
             json_extract(progress,'$.autoResume') IS NOT NULL
             OR json_extract(progress,'$.yieldWait') IS NOT NULL
           ))`)
    },
    async checkpoint(id, state, progress, { retake = false } = {}) {
      const completedAt = state === 'completed' ? Date.now() : null
      const update = 'UPDATE jobs SET state=?,progress=?,completed_at=coalesce(completed_at,?) WHERE id=?'
      const params = [state, json(progress), completedAt, id]
      if (state === 'paused' && progress.error === 'AUDIO_LIMIT' && !retake) {
        await tx([sql(update, params),
          sql("UPDATE jobs SET state='paused',progress=json_set(progress,'$.error',?) WHERE state='queued' AND json_extract(spec,'$.purpose')='generate'", [progress.error])])
      } else if (state === 'completed') {
        return command('completeJob', { id, progress, completedAt }, true)
      } else await run(update, ...params)
    },
    // Writes progress only while the job is still in the state the caller read.
    // A claim that landed in between leaves the row untouched.
    async checkpointIf(id, state, progress) {
      const result = await run('UPDATE jobs SET progress=? WHERE id=? AND state=?', json(progress), id, state)
      return result.changes === 1
    },
    // The user chose to finish a paused or partial job with Edge voices.
    async markFill(id, fill) {
      const job = await get("UPDATE jobs SET progress=json_set(progress,'$.fill',json(?)) WHERE id=? AND state IN ('paused','partial') RETURNING *", json(fill), id)
      if (!job) throw new Error('JOB_STATE_CHANGED')
      return unpack(job)
    },
    async transition(id, from, to, priority = null, expectedJob = null) {
      const guard = expectedJob ? ' AND chapter=? AND rev=? AND json(spec)=json(?) AND json(progress)=json(?)' : ''
      const args = expectedJob ? [expectedJob.chapter, expectedJob.rev, json(expectedJob.spec), json(expectedJob.progress)] : []
      const completedAt = to === 'completed' ? Date.now() : null
      const job = await get("UPDATE jobs SET state=?,priority=coalesce(?,priority),completed_at=CASE WHEN ?='completed' THEN coalesce(completed_at, MAX(?, coalesce((SELECT json_extract(c.playback,'$.audioClearedAt') FROM chapters c WHERE c.id=jobs.chapter), 0) + 1)) ELSE completed_at END WHERE id=? AND state=?" + guard + " RETURNING *",
        to, priority, to, completedAt, id, from, ...args)
      if (!job) throw new Error('JOB_STATE_CHANGED')
      return unpack(job)
    },
    segmentAudio: (jobId, partIndex, expectedKeyHash = null) => command('segmentAudio', { jobId, partIndex, expectedKeyHash }, 'read'),
    audio: (chapter, key) => get('SELECT rate,channels,bytes,pcm,codec,frames,trim_start AS trimStart,write_id AS writeId,engine FROM audio WHERE chapter=? AND key=?', chapter, key),
    deleteAudio: (chapter, key) => run('DELETE FROM audio WHERE chapter=? AND key=?', chapter, key),
    audioInfo: (chapter, key) => get('SELECT rate,channels,bytes,codec,frames,write_id AS writeId,engine FROM audio WHERE chapter=? AND key=?', chapter, key),
    audioKeys: chapter => all('SELECT key,rate,channels,bytes,codec,frames,engine FROM audio WHERE chapter=?', chapter),
    async audioKeysForChapters(ids) {
      const list = Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && id) : []
      const out = new Map()
      for (let offset = 0; offset < list.length; offset += 400) {
        const slice = list.slice(offset, offset + 400)
        const rows = await all(`SELECT chapter,key,rate,channels,bytes,codec,frames,engine FROM audio WHERE chapter IN (${slice.map(() => '?').join(',')})`, ...slice)
        for (const row of rows) {
          const bucket = out.get(row.chapter) ?? []
          bucket.push(row)
          out.set(row.chapter, bucket)
        }
      }
      return out
    },
    takeAudio: (chapter, takeId) => get('SELECT id,rate,channels,bytes,pcm,codec,frames,trim_start AS trimStart,write_id AS writeId,engine FROM audio_takes WHERE chapter=? AND id=?', chapter, takeId),
    listTakes: ({ chapter, key }) => command('listTakes', { chapter, key }, 'read'),
    takeCounts: chapter => command('takeCounts', { chapter }, 'read'),
    listPartAudioHistory: ({ chapter, partId, currentKey = null }) => command('listPartAudioHistory', { chapter, partId, currentKey }, 'read'),
    setChapterVoiceDirty: args => command('setChapterVoiceDirty', args, true),
    markRoleRefreshDirty: args => command('markRoleRefreshDirty', args, true),
    acceptChapterAudio: args => command('acceptChapterAudio', args, true),
    applyCachedCompletedJob: args => command('applyCachedCompletedJob', args, true),
    syncLaivoxVoiceRevisions: args => command('syncLaivoxVoiceRevisions', args, true),
    archiveAndPutAudio: (chapter, rev, key, audio, { writeId = null, maxArchive = 3, partMeta = null } = {}) => command('archiveAndPutAudio', { chapter, rev, key, audio, writeId, maxArchive, partMeta }, true),
    activateTake: ({ chapter, key, takeId, expectedRev }) => command('activateTake', { chapter, key, takeId, expectedRev }, true),
    deleteTake: ({ chapter, key, takeId }) => command('deleteTake', { chapter, key, takeId }, true),
    listQuickTakes: (args = {}) => command('listQuickTakes', args, 'read'),
    quickTake: async id => {
      const row = await get('SELECT id,text,engine,voice_id AS voiceId,emotion,intensity,instruct,rate,channels,bytes,codec,frames,duration,pinned,created FROM quick_takes WHERE id=?', id)
      return row ? { ...row, pinned: Boolean(row.pinned) } : null
    },
    quickTakeAudio: id => get('SELECT id,text,engine,voice_id AS voiceId,emotion,intensity,instruct,rate,channels,bytes,pcm,codec,frames,duration,pinned,created FROM quick_takes WHERE id=?', id),
    saveQuickTake: (entry, options) => command('saveQuickTake', { entry, options }, true),
    pinQuickTake: ({ id, pinned }) => command('pinQuickTake', { id, pinned }, true),
    deleteQuickTake: id => command('deleteQuickTake', { id }, true),
    promoteQuickTake: args => command('promoteQuickTake', args, true),
    listReviewMarks: chapter => command('listReviewMarks', { chapter }, 'read'),
    toggleReviewMark: args => command('toggleReviewMark', args, true),
    listLexicon: (scope = 'global') => command('listLexicon', { scope }, 'read'),
    listEffectiveLexicon: bookId => command('listEffectiveLexicon', { bookId }, 'read'),
    upsertLexicon: entry => command('upsertLexicon', entry, true),
    deleteLexicon: id => command('deleteLexicon', { id }, true),
    consumeProposalAndApplyScriptPatch: args => command('consumeProposalAndApplyScriptPatch', args, true),
    consumeProposalAndApplyLexicon: ({ id, session }) => command('consumeProposalAndApplyLexicon', { id, session }, true),
    consumeProposalAndAppendChapters: ({ id, session }) => command('consumeProposalAndAppendChapters', { id, session }, true),
    consumeProposalAndAddNote: ({ id, session }) => command('consumeProposalAndAddNote', { id, session }, true),
    listPresets: () => command('listPresets', {}, 'read'),
    getPreset: id => command('getPreset', { id }, 'read'),
    upsertPreset: entry => command('upsertPreset', entry, true),
    deletePreset: id => command('deletePreset', { id }, true),
    setDefaultPreset: id => command('setDefaultPreset', { id }, true),
    extractPresetFromBook: args => command('extractPresetFromBook', args, true),
    applyPresetToBook: args => command('applyPresetToBook', args, true),
    applyPresetRolesForActiveJob: args => command('applyPresetRolesForActiveJob', args, true),
    createBatchRun: args => command('createBatchRun', args, true),
    getBatchRun: id => command('getBatchRun', { id }, 'read'),
    listBatchRuns: (args = {}) => command('listBatchRuns', args, 'read'),
    updateBatchRunState: args => command('updateBatchRunState', args, true),
    importArchiveAtomic: args => command('importArchiveAtomic', args, true),
    marks: async (chapter, key) => {
      const row = await get('SELECT marks FROM audio_marks WHERE chapter=? AND key=?', chapter, key)
      return row ? parse(row.marks) : null
    },
    // replace: a retake of a part that already has audio (same key). The old row is
    // removed only when the new one fits the budget and the chapter is unchanged,
    // in the same transaction, so a refused retake keeps the audio the user had.
    // The usage triggers only count inserts and deletes, hence delete + insert.
    async putAudio(chapter, rev, key, audio, { replace = false, writeId = null, partMeta = null } = {}) {
      const codec = audio.codec === 'mp3' || audio.codec === 'wav' ? audio.codec : 'pcm'
      const payload = codec === 'pcm' ? audio.data : (audio.payload ?? audio.data)
      if (!payload?.length || !Number.isInteger(audio.rate) || !Number.isInteger(audio.channels)) throw new Error('INVALID_INPUT')
      const frames = Number.isInteger(audio.frames) ? audio.frames : null
      const trimStart = Number.isInteger(audio.trimStart) ? audio.trimStart : null
      const engine = typeof audio.engine === 'string' && audio.engine ? audio.engine : null
      const statements = []
      if (replace) statements.push(sql(`DELETE FROM audio WHERE chapter=? AND key=? AND EXISTS (SELECT 1 FROM chapters WHERE id=? AND rev=?)
        AND (SELECT used FROM audio_usage) - bytes + ? <= ?`, [chapter, key, chapter, rev, payload.length, audioLimit]))
      statements.push(sql(`INSERT INTO audio(chapter,key,rate,channels,bytes,pcm,codec,frames,trim_start,write_id,engine)
        SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM chapters WHERE id=? AND rev=?) AND (SELECT used FROM audio_usage)+? <= ? ON CONFLICT DO NOTHING`,
        [chapter, key, audio.rate, audio.channels, payload.length, payload, codec, frames, trimStart, writeId, engine, chapter, rev, payload.length, audioLimit]))
      // changes() is the audio INSERT immediately above, not the usage trigger. A refused
      // write leaves the previous recording, so it must not gain this take's timings.
      if (Array.isArray(audio.marks) && audio.marks.length) statements.push(sql('INSERT OR IGNORE INTO audio_marks SELECT ?,?,? WHERE changes() > 0',
        [chapter, key, JSON.stringify(audio.marks)]))
      const results = statements.length > 1 ? await tx(statements) : await execute(statements)
      const { changes } = results[replace ? 1 : 0]
      if (replace && !changes) {
        if ((await this.chapter(chapter)).rev !== rev) throw new Error('VERSION_CONFLICT')
        throw new Error('AUDIO_LIMIT')
      }
      if (!changes && !(await this.audioInfo(chapter, key))) {
        if ((await this.chapter(chapter)).rev !== rev) throw new Error('VERSION_CONFLICT')
        throw new Error('AUDIO_LIMIT')
      }
      if (partMeta && typeof partMeta === 'object') {
        await command('writePartAudioIndex', { chapter, key, partMeta, engine }, true).catch(() => {})
      }
    },
    async space() { return command('space') },
    async configureAudioLimit(bytes) {
      if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error('INVALID_INPUT')
      audioLimit = bytes
      return command('configureAudioLimit', { bytes })
    },
    activeJobsForBook: book => command('activeJobsForBook', { book }),
    async activeJobCount() {
      return (await get("SELECT count(*) total FROM jobs WHERE state IN ('running','queued','paused')"))?.total ?? 0
    },
    deleteBook: book => command('deleteBook', { book }, true),
    deleteSnippet: (book, now) => command('deleteSnippet', { book, now }, true),
    renameBook: (book, title) => command('renameBook', { book, title }, true),
    async compact() {
      return command('compactIfIdle')
    },
    keyMeta: () => command('keyMeta'),
    setKeyMeta: account => command('setKeyMeta', { account }, true),
    clearKeyMeta: () => command('clearKeyMeta', {}, true),
    clearAudio: args => command('clearAudioScope', args ?? {}, true),
    inspectChapterAudioScope: chapter => command('inspectChapterAudioScope', { chapter }, 'read'),
    inspectChapterGuardBlocking: chapter => command('inspectChapterGuardBlocking', { chapter }, 'read'),
    async replaceChapterAudio(args) {
      const res = await command('replaceChapterAudio', args, true, args?.receipt)
      if (args?.receipt) {
        const payload = res?.result ?? res
        const liveJob = payload?.jobId ? (await this.job(payload.jobId).catch(() => null)) : null
        return {
          ...payload,
          ...(liveJob ? { job: liveJob } : {}),
          replay: Boolean(res?.replay),
        }
      }
      return { ...res, replay: false }
    },
    async playback(id, value, expected) {
      const hasPosition = Boolean(value && typeof value === 'object' && (Object.hasOwn(value, 'n') || Object.hasOwn(value, 'job')))
      const body = value && typeof value === 'object' && hasPosition && !Object.hasOwn(value, 'start') ? { ...value, start: null } : value
      if (expected === undefined) return run("UPDATE chapters SET playback=json_patch(coalesce(playback,'{}'),?),playback_rev=playback_rev+1 WHERE id=?", json(body), id)
      const row = await get(`UPDATE chapters SET playback=json_patch(coalesce(playback,'{}'),?),playback_rev=playback_rev+1
        WHERE id=? AND playback_rev=? RETURNING playback_rev revision`, json(body), id, expected)
      if (!row) throw new Error('PLAYBACK_CONFLICT')
      return row
    },
    async importReview(source) {
      const row = await get('SELECT rev,state FROM import_reviews WHERE source=?', source)
      return row && { rev: row.rev, state: parse(row.state) }
    },
    async relatedImportReview(lineage, source) {
      const row = await get('SELECT state FROM import_reviews WHERE lineage=? AND source<>? ORDER BY updated DESC LIMIT 1', lineage, source)
      return row && parse(row.state)
    },
    async saveImportReview(source, lineage, expected, state) {
      const { changes } = await run('INSERT INTO import_reviews VALUES(?,?,1,?,?) ON CONFLICT(source) DO UPDATE SET rev=rev+1,updated=excluded.updated,state=excluded.state WHERE rev=? AND ?>0',
        source, lineage, Date.now(), json(state), expected, expected)
      if (!changes) throw new Error('VERSION_CONFLICT')
      return expected + 1
    },
    async saveImport(id, session, payload) {
      const { changes } = await run('INSERT INTO imports VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload WHERE imports.session IS excluded.session', id, session, json(payload), Date.now())
      if (!changes) throw new Error('IMPORT_NOT_FOUND')
    },
    async import(id) {
      const row = await get('SELECT * FROM imports WHERE id=?', id)
      return row && { ...row, payload: parse(row.payload) }
    },
    imports: (session = null) => all("SELECT id,json_extract(payload,'$.title') title FROM imports WHERE session IS ? ORDER BY created DESC LIMIT 20", session),
    async publishedImport(id, session) {
      const row = await get('SELECT id FROM published_imports WHERE id=? AND session IS ?', id, session)
      if (!row) return null
      const mapped = await get("SELECT json_extract(result,'$.book') book FROM operations WHERE id=? AND kind='import-append'", 'import-target:' + id)
      return { id: row.id, book: mapped?.book || row.id }
    },
    findRelatedBook: args => command('findRelatedBook', args, 'read'),
    mergeBookChapters: args => command('mergeBookChapters', args, true),
    listNotes: args => command('listNotes', args, 'read'),
    saveNote: args => command('saveNote', args, true),
    deleteNote: args => command('deleteNote', args, true),
    discardImport: id => run('DELETE FROM imports WHERE id=?', id),
    async publishImport(id, session, data, ordinals, duplicate) {
      if (await get('SELECT id FROM books WHERE id=?', id)) return { id }
      const previous = await get('SELECT id FROM books WHERE fingerprint=? ORDER BY created LIMIT 1', data.fingerprint)
      if (previous && !duplicate) return { duplicate: previous.id }
      await tx([
        sql('DELETE FROM imports WHERE id=?', [id], 'run', 1),
        newBook(id, data.title, data.fingerprint),
        sql('INSERT INTO published_imports VALUES(?,?)', [id, session]),
        ...ordinals.map((index, n) => newChapter(randomUUID(), id, n + 1, data.chapters[index].title, data.chapters[index].text)),
      ])
      return { id }
    },
    // ── AI library tools ─────────────────────────────────────────────
    // A shelf book (not a conversation reading), or null.
    shelfBook: id => get('SELECT id,title FROM books b WHERE id=? AND NOT EXISTS(SELECT 1 FROM chat_readings WHERE book=b.id)', id),
    async toolBooks(offset = 0, q = '') {
      const [books, total] = await execute([
        sql(`SELECT b.id,b.title,(SELECT count(*) FROM chapters WHERE book=b.id) chapters,
          (SELECT count(DISTINCT a.chapter) FROM audio a JOIN chapters c ON c.id=a.chapter WHERE c.book=b.id) withAudio,
          (SELECT coalesce(sum(characters),0) FROM chapters WHERE book=b.id) totalChars,
          (SELECT c.id FROM chapters c WHERE c.book=b.id AND c.playback IS NOT NULL
            ORDER BY coalesce(json_extract(c.playback,'$.at'),0) DESC, c.ordinal DESC LIMIT 1) currentChapterId,
          (SELECT c.title FROM chapters c WHERE c.book=b.id AND c.playback IS NOT NULL
            ORDER BY coalesce(json_extract(c.playback,'$.at'),0) DESC, c.ordinal DESC LIMIT 1) currentChapterTitle,
          (SELECT c.ordinal FROM chapters c WHERE c.book=b.id AND c.playback IS NOT NULL
            ORDER BY coalesce(json_extract(c.playback,'$.at'),0) DESC, c.ordinal DESC LIMIT 1) currentOrdinal
          FROM books b WHERE NOT EXISTS(SELECT 1 FROM chat_readings WHERE book=b.id)
          AND b.title LIKE ? ESCAPE '\\' ORDER BY created DESC,id LIMIT 30 OFFSET ?`, [titlePattern(q), offset], 'all'),
        sql(`SELECT count(*) total FROM books b WHERE NOT EXISTS(SELECT 1 FROM chat_readings WHERE book=b.id) AND b.title LIKE ? ESCAPE '\\'`, [titlePattern(q)], 'get'),
      ], 'read')
      for (const row of books) {
        if (row.currentOrdinal && row.chapters > 0) {
          const prior = await get('SELECT coalesce(sum(characters),0) chars FROM chapters WHERE book=? AND ordinal<?', row.id, row.currentOrdinal)
          row.percent = row.totalChars > 0 ? Math.min(100, Math.round(((prior?.chars ?? 0) / row.totalChars) * 100)) : Math.round(((row.currentOrdinal - 1) / row.chapters) * 100)
        } else {
          row.percent = 0
        }
        row.currentChapterId = row.currentChapterId ?? null
        row.currentChapterTitle = row.currentChapterTitle ?? null
        row.currentOrdinal = row.currentOrdinal ?? null
        delete row.totalChars
      }
      return { books, total: total?.total ?? 0 }
    },
    recentListeningBook: () => command('recentListeningBook', {}, 'read'),
    chapterReadingContext: args => command('chapterReadingContext', args, 'read'),
    searchBookContent: args => command('searchBookContent', args, 'read'),
    locateChapterPosition: args => command('locateChapterPosition', args, 'read'),
    // Chapters of one book with their audio: complete = a finished generate job
    // for the current text; partial = some audio; none.
    async toolChapters(book, offset = 0, q = '') {
      const [chapters, total] = await execute([
        sql(`SELECT c.id,c.ordinal,c.title,c.characters,
          CASE WHEN EXISTS(SELECT 1 FROM jobs j WHERE j.chapter=c.id AND j.rev=c.rev AND j.state='completed' AND json_extract(j.spec,'$.purpose')='generate') THEN 'complete'
            WHEN EXISTS(SELECT 1 FROM audio WHERE chapter=c.id) THEN 'partial' ELSE 'none' END audio,
          (SELECT j.state FROM jobs j WHERE j.chapter=c.id AND j.state IN ('running','queued','paused')
            ORDER BY CASE j.state WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END LIMIT 1) job
          FROM chapters c WHERE c.book=? AND c.title LIKE ? ESCAPE '\\' ORDER BY c.ordinal LIMIT 30 OFFSET ?`, [book, titlePattern(q), offset], 'all'),
        sql(`SELECT count(*) total FROM chapters WHERE book=? AND title LIKE ? ESCAPE '\\'`, [book, titlePattern(q)], 'get'),
      ], 'read')
      return { chapters: chapters.map(row => ({ ...row, job: row.job ?? null })), total: total?.total ?? 0 }
    },
    // Chapters a make proposal covers when the AI names none: the first 500 in
    // order that are not queued or being made already, and without complete
    // audio when missingOnly.
    async makeCandidates(book, missingOnly = true) {
      const filter = missingOnly ? `AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.chapter=c.id AND j.rev=c.rev AND j.state='completed' AND json_extract(j.spec,'$.purpose')='generate')` : ''
      return (await all(`SELECT c.id FROM chapters c WHERE c.book=? ${filter}
        AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.chapter=c.id AND j.state IN ('queued','running','paused'))
        ORDER BY c.ordinal LIMIT 500`, book)).map(row => row.id)
    },
    // Which of these chapter ids belong to the book.
    async chaptersInBook(book, ids) {
      const rows = await all(`SELECT id FROM chapters WHERE book=? AND id IN (${ids.map(() => '?').join(',')})`, book, ...ids)
      return new Set(rows.map(row => row.id))
    },
    appendChapters: input => command('appendChapters', input, true),
    // A confirmed make proposal keeps only its summary; a second confirmation
    // (another window) finds it handled.
    acceptProposal: (id, session, payload) => run("UPDATE proposals SET state='accepted',payload=? WHERE id=? AND session=? AND state='pending'", json(payload), id, session),
    async proposal(id, session) {
      const row = await get("SELECT * FROM proposals WHERE id=? AND session=? AND state='pending'", id, session)
      return row && { ...row, payload: parse(row.payload) }
    },
    // Any state, for the tool card that created it (same session only).
    async proposalState(id, session) {
      const row = await get('SELECT id,state,payload FROM proposals WHERE id=? AND session=?', id, session)
      return row && { ...row, payload: parse(row.payload) }
    },
    propose: (id, session, value) => command('propose', { id, session, value }, true),
    async proposals(session) {
      return (await all("SELECT id,payload FROM proposals WHERE session=? AND state='pending' ORDER BY created DESC LIMIT 10", session))
        .map(row => ({ id: row.id, ...parse(row.payload) }))
    },
    // Conversation readings ("对话音频"): one chapter in its own hidden book.
    async snippets({ offset = 0 } = {}) {
      const [rows, totals] = await execute([
        sql(`WITH listed AS (
          SELECT b.id book, cr.session, cr.touched, b.created, c.id chapter, c.title, c.characters,
            (SELECT coalesce(sum(a.bytes),0) FROM audio a WHERE a.chapter=c.id) audioBytes,
            EXISTS(SELECT 1 FROM jobs j WHERE j.chapter=c.id AND j.state IN ('queued','running','paused')) active
          FROM chat_readings cr JOIN books b ON b.id=cr.book JOIN chapters c ON c.book=b.id
          ORDER BY cr.touched DESC, b.created DESC, b.id LIMIT 30 OFFSET ?
        ), ranked AS (
          SELECT j.chapter, j.id, count(a.key)=count(*) complete,
            sum(coalesce(a.frames, a.bytes * 1.0 / (a.channels * 2)) / a.rate) seconds,
            row_number() OVER (PARTITION BY j.chapter ORDER BY count(a.key)=count(*) DESC, j.created DESC, j.rowid DESC) rank
          FROM listed l JOIN jobs j ON j.chapter=l.chapter
          JOIN json_each(j.progress,'$.parts') part
          LEFT JOIN audio a ON a.chapter=j.chapter AND a.key=json_extract(part.value,'$.key')
          WHERE l.audioBytes>0 AND json_extract(j.spec,'$.purpose')='generate'
            AND json_extract(j.progress,'$.partsOpen') IS NOT 1
          GROUP BY j.id HAVING count(a.key)>0
        )
        SELECT l.*, r.id job, coalesce(r.seconds,0) seconds, coalesce(r.complete,0) exportable
        FROM listed l LEFT JOIN ranked r ON r.chapter=l.chapter AND r.rank=1
        ORDER BY l.touched DESC, l.created DESC, l.book`, [offset], 'all'),
        sql(`SELECT count(*) total, coalesce(sum((SELECT coalesce(sum(a.bytes),0) FROM audio a JOIN chapters c ON c.id=a.chapter WHERE c.book=cr.book)),0) audioBytes
          FROM chat_readings cr`, [], 'get'),
      ], 'read')
      return { items: rows.map(row => ({ ...row, active: Boolean(row.active), exportable: Boolean(row.exportable) })),
        total: totals?.total ?? 0, audioBytes: totals?.audioBytes ?? 0 }
    },
    // Listening keeps a reading alive: the retention counts from the last listen.
    touchSnippet: (chapter, now = Date.now()) => run('UPDATE chat_readings SET touched=? WHERE book=(SELECT book FROM chapters WHERE id=?)', now, chapter),
    async renameSnippet(book, title) {
      const { changes } = await run('UPDATE chapters SET title=? WHERE book=? AND EXISTS(SELECT 1 FROM chat_readings WHERE book=?)', title, book, book)
      if (!changes) throw new Error('SNIPPET_NOT_FOUND')
      return { book, title }
    },
    // "Save to the shelf": the reading becomes an ordinary book with its audio,
    // roles and playback as they are.
    async adoptSnippet(book, title) {
      await tx([
        sql('DELETE FROM chat_readings WHERE book=?', [book], 'run', 1),
        sql('UPDATE books SET title=? WHERE id=?', [title, book], 'run', 1),
      ])
      return { book, title }
    },
    // Readings not listened to since `before` and not being made right now.
    expiredSnippets: before => all(`SELECT cr.book FROM chat_readings cr WHERE cr.touched<?
      AND NOT EXISTS(SELECT 1 FROM jobs j JOIN chapters c ON c.id=j.chapter WHERE c.book=cr.book AND j.state IN ('queued','running','paused'))`, before),
    async expiringSnippets(before) {
      const row = await get(`SELECT count(*) count, coalesce(sum((SELECT coalesce(sum(a.bytes),0) FROM audio a JOIN chapters c ON c.id=a.chapter WHERE c.book=cr.book)),0) audioBytes
        FROM chat_readings cr WHERE cr.touched<?
        AND NOT EXISTS(SELECT 1 FROM jobs j JOIN chapters c ON c.id=j.chapter WHERE c.book=cr.book AND j.state IN ('queued','running','paused'))`, before)
      return { count: row?.count ?? 0, audioBytes: row?.audioBytes ?? 0 }
    },
    allSnippets: () => all('SELECT book FROM chat_readings'),
    isSnippet: async book => Boolean(await get('SELECT 1 one FROM chat_readings WHERE book=?', book)),
    // Import drafts left neither published nor discarded.
    staleImports: before => all('SELECT id FROM imports WHERE created<?', before),
    staleAudio: (apply = false, skipBooks = [], options = {}) => command('staleAudio', { apply, skipBooks, ...options }, apply),
    cachedModeJobs: id => command('cachedModeJobs', { id }, 'read'),
    switchPlaybackMode: (id, mode, options = {}) => command('switchPlaybackMode', { id, mode, ...options }, true),
    // A dismissed proposal keeps its summary only: the user did not want the text kept.
    async dismissProposal(id, session) {
      const row = await get("SELECT payload FROM proposals WHERE id=? AND session=? AND state='pending'", id, session)
      if (!row) return { changes: 0 }
      return run("UPDATE proposals SET state='dismissed',payload=? WHERE id=? AND session=? AND state='pending'", json(proposalSummary(parse(row.payload))), id, session)
    },
    migrated: id => get('SELECT id FROM migrations WHERE id=?', id),
    sampleSeedState: () => command('sampleSeedState'),
    seedSamples: args => command('seedSamples', args, true),
    async publishLegacy(old, parts) {
      const id = old.id
      const book = 'legacy-' + id
      const progress = { parts: parts.map(({ pcm, ...part }) => part), stage: 'synthesizing', account: old.account }
      await tx([
        sql('INSERT INTO migrations VALUES(?)', [id]),
        newBook(book, '旧版作品', null, 1), newChapter(id, book, 1, '旧版章节', old.text),
        sql('INSERT INTO jobs(id,chapter,rev,session,state,spec,progress,created) VALUES(?,?,1,NULL,?,?,?,?)', [id, id, old.stage === 'completed' && parts.length && parts.every(part => part.pcm) ? 'completed' : 'paused',
          json({ engine: old.engine, clean: false, cast: false, purpose: 'generate' }), json(progress), Date.now()]),
        ...parts.filter(part => part.pcm).map(part => sql('INSERT INTO audio(chapter,key,rate,channels,bytes,pcm,codec) VALUES(?,?,?,?,?,?,?)',
          [id, part.key, part.pcm.rate, part.pcm.channels, part.pcm.data.length, part.pcm.data, 'pcm'])),
      ])
    },
  }
}
