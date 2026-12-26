const VERSION = 1
const generations = new Map()

function storage() {
  try { return globalThis.sessionStorage ?? null } catch { return null }
}

export function draftWindowId() {
  const store = storage()
  if (!store) return null
  try {
    const key = 'lv-window-id'
    let id = store.getItem(key)
    if (!id) {
      id = globalThis.crypto?.randomUUID?.() ?? ('w' + Date.now().toString(36))
      store.setItem(key, id)
    }
    return id
  } catch {
    return null
  }
}

export function draftKey({ profile = 'local', windowId = '', book = '', chapter = '', base = '' } = {}) {
  if (!windowId) return null
  return ['lv-draft', profile, windowId, book, chapter, base].join(':')
}

function encodeRoles(roles) {
  if (!roles || typeof roles !== 'object') return null
  const baseline = roles.baseline instanceof Map ? [...roles.baseline.entries()] : Array.isArray(roles.baseline) ? roles.baseline : []
  const patches = roles.patches instanceof Map ? [...roles.patches.entries()] : Array.isArray(roles.patches) ? roles.patches : []
  return { baseline, patches }
}

function decodeRoles(value) {
  if (!value || typeof value !== 'object') return null
  return {
    baseline: new Map(Array.isArray(value.baseline) ? value.baseline : []),
    patches: new Map(Array.isArray(value.patches) ? value.patches : []),
  }
}

function bump(key) {
  const next = (generations.get(key) ?? 0) + 1
  generations.set(key, next)
  return next
}

export function draftGeneration(key) {
  return generations.get(key) ?? 0
}

export function saveDraft(key, snapshot, generation = null) {
  const store = storage()
  if (!store || typeof key !== 'string' || !key) return false
  if (generation != null && generation !== (generations.get(key) ?? 0)) return false
  try {
    store.setItem(key, JSON.stringify({
      v: VERSION,
      at: Date.now(),
      gen: generation ?? generations.get(key) ?? 0,
      body: snapshot?.body ?? null,
      script: snapshot?.script ?? null,
      roles: encodeRoles(snapshot?.roles),
      ...(snapshot?.pendingSave ? { pendingSave: true } : {}),
      ...(snapshot?.pendingRoleBook ? { pendingRoleBook: true } : {}),
    }))
    return true
  } catch {
    return false
  }
}

export function loadDraft(key) {
  const store = storage()
  if (!store || typeof key !== 'string' || !key) return null
  try {
    const parsed = JSON.parse(store.getItem(key) || 'null')
    if (!parsed || parsed.v !== VERSION) return null
    return {
      body: parsed.body ?? null,
      script: parsed.script ?? null,
      roles: decodeRoles(parsed.roles),
      pendingSave: Boolean(parsed.pendingSave),
      pendingRoleBook: Boolean(parsed.pendingRoleBook),
      at: parsed.at ?? 0,
    }
  } catch {
    return null
  }
}

export function clearDraft(key) {
  const store = storage()
  if (!store || typeof key !== 'string' || !key) return
  bump(key)
  try { store.removeItem(key) } catch { /* session storage may be blocked */ }
}

function collectBookDraftKeys(store, bookId, profile, windowId) {
  if (!store || !bookId || !windowId) return []
  const prefix = ['lv-draft', profile, windowId, bookId, ''].join(':')
  const matched = []
  try {
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i)
      if (typeof k === 'string' && k.startsWith(prefix)) matched.push(k)
    }
  } catch { /* session storage may be blocked */ }
  return matched
}

export function clearBookRoleDrafts(bookId, { profile = 'local', windowId = draftWindowId() } = {}) {
  const store = storage()
  const keys = collectBookDraftKeys(store, bookId, profile, windowId)
  for (const k of keys) {
    try {
      const parsed = JSON.parse(store.getItem(k) || 'null')
      if (!parsed || (!parsed.body && !parsed.script)) {
        clearDraft(k)
      } else if (parsed.roles != null) {
        const nextGen = bump(k)
        store.setItem(k, JSON.stringify({ ...parsed, gen: nextGen, roles: null }))
      }
    } catch {
      clearDraft(k)
    }
  }
}

export function clearBookDrafts(bookId, { profile = 'local', windowId = draftWindowId() } = {}) {
  const store = storage()
  const keys = collectBookDraftKeys(store, bookId, profile, windowId)
  for (const k of keys) clearDraft(k)
}
