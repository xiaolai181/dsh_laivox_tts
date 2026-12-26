// One preview at a time for the whole workbench. The player only keeps a single
// stop callback, so a script line, a voice, a role card and a settings sample
// all go through here instead of registering their own.
export function bindPreviewChannel(player) {
  let token = 0
  let current = null
  let flight = null
  let restoreSession = null
  let userEpoch = 0
  let pausingByPreview = false
  let lastSnapshot = null
  const listeners = new Set()
  const emit = () => { for (const listener of listeners) listener() }
  const snapshotOf = () => {
    try { return player?.getSnapshot?.() ?? null } catch { return null }
  }
  const samePlayback = (a, b) => Boolean(
    a && b
    && a.chapter === b.chapter
    && a.job === b.job
    && a.n === b.n
    && a.offset === b.offset
    && a.sleep === b.sleep,
  )
  const resetSession = () => {
    restoreSession = null
  }
  const consumeRestore = () => {
    const session = restoreSession
    restoreSession = null
    if (!session || session.epoch !== userEpoch) return
    const now = snapshotOf()
    if (now?.phase === 'paused' && samePlayback(now, session.paused)) {
      player?.play?.()
    }
  }
  function stop({ preserveSession = false } = {}) {
    token++
    flight?.controller.abort()
    flight = null
    const item = current
    current = null
    if (item) {
      const done = item.done
      item.done = null
      item.audio.onended = null
      item.audio.onerror = null
      item.audio.pause()
      URL.revokeObjectURL(item.url)
      done?.()
    }
    if (!preserveSession) resetSession()
    emit()
  }
  player?.registerPreviewStop?.(() => stop({ preserveSession: false }))
  player?.subscribe?.(() => {
    const snap = snapshotOf()
    if (current && snap) current.audio.volume = snap.volume ?? 1
    if (restoreSession && !pausingByPreview && snap) {
      const moved = !samePlayback(snap, restoreSession.paused)
      const phaseChangedByUser = snap.phase !== 'paused' && snap.phase !== lastSnapshot?.phase
      if (moved || phaseChangedByUser) {
        userEpoch++
        resetSession()
      }
    }
    lastSnapshot = snap
  })
  const api = {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    currentKey: () => current?.key ?? null,
    stop() { stop({ preserveSession: false }) },
    cancel(key) {
      if (flight?.key !== key) return
      const shouldRestore = Boolean(flight.restoreEnabled)
      stop({ preserveSession: shouldRestore })
      if (shouldRestore) consumeRestore()
    },
    cancelPrefix(prefix) {
      const matchedFlight = typeof flight?.key === 'string' && flight.key.startsWith(prefix)
      const matchedCurrent = typeof current?.key === 'string' && current.key.startsWith(prefix)
      if (!matchedFlight && !matchedCurrent) return
      const shouldRestore = Boolean(matchedFlight && flight.restoreEnabled)
      stop({ preserveSession: shouldRestore })
      if (shouldRestore) consumeRestore()
    },
    // Plays blobs from `loads` in order. Each loader receives an abort signal.
    // A newer play, stop, or the player's own preview stop cancels this one.
    async play(key, loads, { restorePlayback = false } = {}) {
      stop({ preserveSession: restorePlayback })
      const before = snapshotOf()
      const wasPlaying = restorePlayback && ['playing', 'buffering'].includes(before?.phase)
      try { speechStop?.() } catch { /* instant speech may already be idle */ }
      pausingByPreview = true
      try {
        try { player?.pause?.() } catch { /* the novel may already be idle */ }
        try {
          player?.yieldMediaSession?.()
          if (!player?.yieldMediaSession && globalThis.navigator?.mediaSession) globalThis.navigator.mediaSession.playbackState = 'none'
        } catch { /* host may block mediaSession updates */ }
        const afterPause = snapshotOf()
        lastSnapshot = afterPause
        if (wasPlaying && afterPause?.phase === 'paused' && !restoreSession) {
          restoreSession = { paused: { ...afterPause }, epoch: userEpoch }
        } else if (restorePlayback && restoreSession && !samePlayback(afterPause, restoreSession.paused)) {
          userEpoch++
          resetSession()
        }
      } finally {
        pausingByPreview = false
      }
      const mine = token
      const controller = new AbortController()
      flight = { key, controller, restoreEnabled: restorePlayback }
      const list = Array.isArray(loads) ? loads : [loads]
      try {
        for (const load of list) {
          if (mine !== token) return
          const blob = await load(controller.signal)
          if (mine !== token || !blob) return
          const url = URL.createObjectURL(blob)
          const audio = new Audio(url)
          audio.volume = snapshotOf()?.volume ?? 1
          await new Promise((resolve, reject) => {
            current = { key, audio, url, done: resolve }
            emit()
            audio.onended = resolve
            audio.onerror = () => reject(new Error('AUDIO_PLAYBACK_FAILED'))
            audio.play().catch(reject)
          })
          if (mine !== token) return
          audio.onended = audio.onerror = null
          URL.revokeObjectURL(url)
          current = null
          emit()
        }
      } catch (error) {
        if (mine === token && error?.name !== 'AbortError') throw error
      } finally {
        if (mine === token) {
          const shouldRestore = Boolean(restorePlayback)
          stop({ preserveSession: shouldRestore })
          if (shouldRestore) consumeRestore()
        }
      }
    },
  }
  bound = api
  return api
}

let bound = null
let speechStop = null
export function bindSpeechStop(stop) { speechStop = stop }
export function previewChannel() { return bound }
