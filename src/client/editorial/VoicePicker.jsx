import { deferText, translate as t } from '../i18n/locale.mjs'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { explain, get } from '../api.mjs'
import { Overlay } from '../components/Overlay.jsx'
import { VoicePickerContent } from './VoicePickerContent.jsx'

export { VoicePickerContent }

export function useVoiceDirectory(engine) {
  const [loaded, setLoaded] = useState({ engine, voices: null, meta: null, problem: '' })
  const [retry, setRetry] = useState({ n: 0, fresh: false })
  useEffect(() => {
    const abort = new AbortController()
    setLoaded({ engine, voices: null, meta: null, problem: '' })
    get('voices', { engine, detailed: 1, ...(retry.fresh ? { refresh: 1 } : {}) }, abort.signal).then(result => {
      if (abort.signal.aborted) return
      if (Array.isArray(result)) {
        setLoaded({ engine, voices: result, meta: null, problem: '' })
      } else {
        setLoaded({
          engine,
          voices: Array.isArray(result?.voices) ? result.voices : [],
          meta: result?.meta ?? null,
          problem: '',
        })
      }
    }).catch(error => {
      if (!abort.signal.aborted) setLoaded({ engine, voices: null, meta: null, problem: deferText(() => explain(error)) })
    })
    return () => abort.abort()
  }, [engine, retry])

  const isCurrent = loaded.engine === engine
  const voices = isCurrent ? loaded.voices : null
  const problem = isCurrent ? loaded.problem : ''
  return {
    voices,
    meta: isCurrent ? loaded.meta : null,
    loading: voices === null && !problem,
    problem,
    reload: () => setRetry(value => ({ n: value.n + 1, fresh: false })),
    refresh: () => setRetry(value => ({ n: value.n + 1, fresh: true })),
  }
}

export function useEngineDirectories(engineIds = [], skipEngines = []) {
  const skipSet = useMemo(() => new Set((skipEngines ?? []).filter(Boolean)), [Array.isArray(skipEngines) ? skipEngines.join('|') : ''])
  const normalizedIds = useMemo(() => {
    const unique = []
    for (const id of engineIds ?? []) {
      if (typeof id !== 'string' || !id || skipSet.has(id) || unique.includes(id)) continue
      unique.push(id)
    }
    return unique
  }, [Array.isArray(engineIds) ? engineIds.join('|') : '', skipSet])

  const [dirs, setDirs] = useState({})
  const [refreshSeq, setRefreshSeq] = useState(0)
  const inFlightRef = useRef(new Set())
  const cacheRef = useRef({})

  useEffect(() => {
    cacheRef.current = dirs
  }, [dirs])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onRefreshed = event => {
      const targetEngine = event?.detail?.engine || 'laivox'
      if (!normalizedIds.includes(targetEngine)) return
      const nextCache = { ...cacheRef.current }
      delete nextCache[targetEngine]
      cacheRef.current = nextCache
      setDirs(prev => {
        if (!Object.hasOwn(prev, targetEngine)) return prev
        const next = { ...prev }
        delete next[targetEngine]
        return next
      })
      setRefreshSeq(n => n + 1)
    }
    window.addEventListener('laivox-voices-refreshed', onRefreshed)
    return () => window.removeEventListener('laivox-voices-refreshed', onRefreshed)
  }, [normalizedIds.join('|')])

  useEffect(() => {
    const controllers = []
    for (const id of normalizedIds) {
      const existing = cacheRef.current[id]
      if (existing?.status === 'ready' || inFlightRef.current.has(id)) continue
      const abort = new AbortController()
      controllers.push(abort)
      inFlightRef.current.add(id)
      setDirs(prev => ({
        ...prev,
        [id]: { status: 'loading', voices: null, meta: null, problem: '' },
      }))
      get('voices', { engine: id, detailed: 1 }, abort.signal).then(result => {
        if (abort.signal.aborted) return
        const voices = Array.isArray(result) ? result : (Array.isArray(result?.voices) ? result.voices : [])
        const meta = Array.isArray(result) ? null : (result?.meta ?? null)
        setDirs(prev => ({ ...prev, [id]: { status: 'ready', voices, meta, problem: '' } }))
      }).catch(error => {
        if (abort.signal.aborted) {
          setDirs(prev => prev[id]?.status === 'loading' ? { ...prev, [id]: { status: 'idle', voices: null, meta: null, problem: '' } } : prev)
          return
        }
        setDirs(prev => ({
          ...prev,
          [id]: { status: 'error', voices: null, meta: null, problem: deferText(() => explain(error)) },
        }))
      }).finally(() => {
        inFlightRef.current.delete(id)
      })
    }
    return () => {
      for (const abort of controllers) abort.abort()
    }
  }, [normalizedIds.join('|'), refreshSeq])

  return dirs
}

export function isRoleVoiceRevisionOutdated(chapter, roleId, eff) {
  if (!chapter || !roleId || eff?.engine !== 'laivox') return false
  const pause = chapter.operation?.laivoxPause
  if (pause?.voiceChanged && (!pause.roleId || pause.roleId === roleId)) return true
  const faults = chapter.operation?.channelFaults
  if (Array.isArray(faults) && faults.some(f => f?.engine === 'laivox'
    && (f.code === 'LAIVOX_VOICE_CHANGED' || f.laivoxPause?.voiceChanged)
    && (!Array.isArray(f.affectedRoleIds) || !f.affectedRoleIds.length || f.affectedRoleIds.includes(roleId)))) {
    return true
  }
  if (chapter.voiceDirty && Array.isArray(chapter.audioDiff?.affectedRoleIds)
    && chapter.audioDiff.affectedRoleIds.includes(roleId)) {
    return true
  }
  return false
}

// 编导台原有模态选音弹窗壳，保持 Overlay showModal 语义不变。
export function VoicePicker(props) {
  const [suspended, setSuspended] = useState(false)
  if (suspended) {
    return <VoicePickerContent {...props} onSuspendChange={setSuspended} />
  }
  return <Overlay title={t("选择音色")} close={props.close}>
    <VoicePickerContent {...props} onSuspendChange={setSuspended} />
  </Overlay>
}
