import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { get, post } from '../api.mjs'
import { selectVisible } from '../../domain/announcements.mjs'

const POLL_INTERVAL_MS = 10 * 60_000
const MAX_BOUNDARY_WAIT_MS = 3600_000
const EMPTY_STATE = { fetchedAt: null, skewMs: 0, version: '0.0.0', items: [], dismissed: {} }

function mergeDismissed(previous, incoming) {
  const next = incoming && typeof incoming === 'object' ? { ...incoming } : {}
  if (!previous || typeof previous !== 'object') return next
  for (const [id, entry] of Object.entries(previous)) {
    if (!entry) continue
    const remote = next[id]
    if (!remote || (typeof entry.at === 'number' && (typeof remote.at !== 'number' || entry.at > remote.at))) {
      next[id] = entry
    }
  }
  return next
}

export function useAnnouncements({ enabled = false, outageSignal = 0 } = {}) {
  const [state, setState] = useState(EMPTY_STATE)
  const [tick, setTick] = useState(0)
  const prevOutageRef = useRef(outageSignal)
  const mountedRef = useRef(true)

  const applyPayload = useCallback(payload => {
    if (!mountedRef.current || !payload || !payload.enabled) return
    setState(previous => {
      const nextAt = typeof payload.fetchedAt === 'number' ? payload.fetchedAt : null
      if (previous.fetchedAt !== null && nextAt !== null && nextAt < previous.fetchedAt) return previous
      return {
        fetchedAt: nextAt ?? previous.fetchedAt,
        skewMs: typeof payload.skewMs === 'number' ? payload.skewMs : previous.skewMs,
        version: typeof payload.version === 'string' && payload.version ? payload.version : previous.version,
        items: Array.isArray(payload.items) ? payload.items : [],
        dismissed: mergeDismissed(previous.dismissed, payload.dismissed),
      }
    })
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    if (!enabled) {
      setState(EMPTY_STATE)
      return
    }
    let alive = true
    const loadNow = (force = false) => {
      void get('announcements', force ? { force: 1 } : undefined)
        .then(payload => { if (alive) applyPayload(payload) })
        .catch(() => {})
    }
    loadNow(false)

    const refreshIfVisible = () => {
      if (typeof document !== 'undefined' && document.hidden) return
      loadNow(false)
    }
    const timer = setInterval(refreshIfVisible, POLL_INTERVAL_MS)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', refreshIfVisible)
    return () => {
      alive = false
      clearInterval(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', refreshIfVisible)
    }
  }, [enabled, applyPayload])

  useEffect(() => {
    const previous = prevOutageRef.current
    prevOutageRef.current = outageSignal
    if (!enabled || outageSignal <= previous) return
    void get('announcements', { force: 1 })
      .then(applyPayload)
      .catch(() => {})
  }, [enabled, outageSignal, applyPayload])

  const { visible, nextBoundary, now } = useMemo(() => {
    const current = Date.now() + state.skewMs
    if (!enabled) return { visible: [], nextBoundary: null, now: current }
    const result = selectVisible(state.items, { now: current, audienceMode: 'online', version: state.version, dismissed: state.dismissed })
    return { ...result, now: current }
  }, [enabled, state.items, state.version, state.dismissed, state.skewMs, tick])

  useEffect(() => {
    if (!enabled || nextBoundary === null) return
    const wait = Math.min(Math.max(nextBoundary - (Date.now() + state.skewMs), 0) + 1000, MAX_BOUNDARY_WAIT_MS)
    const timer = setTimeout(() => setTick(n => n + 1), wait)
    return () => clearTimeout(timer)
  }, [enabled, nextBoundary, state.skewMs, tick])

  const dismiss = useCallback(entry => {
    if (!entry || entry.level === 'critical') return
    const id = entry.item.id
    const key = entry.dismissKey
    const at = Date.now()
    setState(previous => ({
      ...previous,
      dismissed: { ...previous.dismissed, [id]: { key, at } },
    }))
    void post('announcements/dismiss', { id, key }).catch(() => {})
  }, [])

  return { enabled, visible, now, dismiss }
}
