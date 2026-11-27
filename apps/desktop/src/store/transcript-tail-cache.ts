import type { ChatMessage } from '@/lib/chat-messages'
import { withUniqueToolCallIdsWithinMessage } from '@/lib/chat-messages'

// ── Durable transcript-tail cache (#89206 "feels instant" layer) ────────────
// The in-memory warm cache (sessionStateByRuntimeIdRef) makes same-window
// re-opens instant, but dies with the window — so every app launch, backend
// reap, or profile respawn pays a full network round-trip before ANYTHING
// paints, and on a cold multi-profile boot that round-trip sits behind a
// backend spawn. This cache persists a bounded tail of each stored session's
// transcript in localStorage: a wake paints the cached tail at ~0ms, the
// paint-first hydration completes immediately, and the REST prefetch /
// runtime resume reconcile the authoritative transcript when they land
// (the existing reconcilers already treat painted content as "previous").
//
// Scope and bounds:
//   - TAIL ONLY (last TAIL_MESSAGES), size-capped per entry; oversized
//     messages evict the entry rather than truncating a message mid-parts.
//   - LRU across MAX_ENTRIES sessions; corrupt entries self-evict.
//   - Same trust domain as state.db on the same disk — no new exposure.
//   - Keyed by stored session id (durable identity), never runtime id,
//     SCOPED by the owning {connectionId, profile} (#94828). Stored ids are
//     only unique WITHIN one profile's state.db, and localStorage survives
//     profile switches in the same window: an unscoped key let profile A's
//     tail be painted against profile B's backend, which then retried a
//     session id that does not exist there ("session not found") on every
//     wake. The scope is the REQUEST scope the resume path passes (always a
//     named profile); the in-memory twin (transcript-tail.ts) keys by the
//     resolved owner instead and the two are never cross-read. Entries
//     persisted before scoping shipped (v1,
//     bare-id keys) carry no owner and are unreachable by construction —
//     they are swept once per window so a stale tail can never paint again.

const PREFIX = 'hermes.transcript-tail.v2:'
const LEGACY_ROOT = 'hermes.transcript-tail.v1'
const INDEX_KEY = 'hermes.transcript-tail.v2-index'
const TAIL_MESSAGES = 40
// Budget per entry. The paint only needs the shape of the conversation — the
// REST page replaces it tens of ms later — so a wide-but-shallow cache (many
// chats, fewer messages each) beats a deep one that covers a handful. 64 KB
// holds a normal 40-message tail; a tool-heavy one falls back to a shorter
// slice instead of costing the whole entry.
const MAX_ENTRY_BYTES = 64 * 1024
const FALLBACK_TAILS = [16, 8, 4]
// Last resort: a session whose rows are individually huge (a few tool results
// carrying a whole file or a 100 KB skill dump). Trimming the bodies keeps the
// conversation paintable instead of losing the entry entirely; the REST page
// replaces this display-only copy moments later.
const SLIM_TAILS = [8, 4]
const SLIM_TEXT_CHARS = 2_000
const SLIM_RESULT_CHARS = 300
const MAX_ENTRIES = 120

/** Owning scope of an entry — same shape the REST layer threads through
 *  `getLatestSessionMessages(id, scope)` and the in-memory twin stores in
 *  each TranscriptTailState. */
export type TranscriptTailScope =
  | null
  | string
  | {
      connectionId?: null | string
      profile?: null | string
    }

interface CacheEntry {
  messages: ChatMessage[]
  revision?: string
  savedAt: number
}

export interface TranscriptTailWriteOptions {
  /** Revision of the authoritative session row used for this snapshot. */
  revision?: string
  /** Compare-and-write token captured BEFORE starting a background read. */
  expectedGeneration?: number
}

let writeSequence = 0
let clearGeneration = 0
const writeGenerations = new Map<string, number>()

export function transcriptTailWriteGeneration(id: string, scope?: TranscriptTailScope): number {
  return writeGenerations.get(entrySuffix(id.trim(), scope)) ?? clearGeneration
}

/** Invalidate a background read as soon as newer foreground evidence exists. */
export function invalidateTranscriptTailWrite(id: string, scope?: TranscriptTailScope): void {
  writeGenerations.set(entrySuffix(id.trim(), scope), ++writeSequence)
}

/** A row revision, not a wall-clock TTL: idle renders must not poll REST. */
export function transcriptTailRevision(row: {
  last_active?: number | null
  message_count?: number | null
  ended_at?: number | null
} | undefined): string | undefined {
  if (row?.last_active == null && row?.message_count == null && row?.ended_at == null) {
    return undefined
  }

  return JSON.stringify([row?.last_active ?? null, row?.message_count ?? null, row?.ended_at ?? null])
}

let legacyPurged = false

/** One-time sweep of pre-scoping v1 entries (#94828): a bare-id key cannot
 *  be attributed to a profile, so it must never paint again. Best effort —
 *  worst case a stale entry lingers unread until quota eviction. */
function purgeLegacyV1(store: Storage): void {
  if (legacyPurged) {
    return
  }

  try {
    const doomed: string[] = []

    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index)

      if (key && key.startsWith(LEGACY_ROOT)) {
        doomed.push(key)
      }
    }

    for (const key of doomed) {
      store.removeItem(key)
    }

    // Only latch on a completed sweep: a mid-sweep throw retries on the next
    // storage() touch instead of leaving a partial purge latched for the
    // window's lifetime.
    legacyPurged = true
  } catch {
    // best effort
  }
}

function storage(): Storage | null {
  try {
    const store = window.localStorage

    purgeLegacyV1(store)

    return store
  } catch {
    return null
  }
}

function normalizedScope(scope?: TranscriptTailScope): { connectionId: string; profile: string } | null {
  if (typeof scope === 'string') {
    return { connectionId: '', profile: scope.trim() || 'default' }
  }

  if (!scope) {
    return null
  }

  return {
    connectionId: String(scope.connectionId ?? '').trim(),
    profile: String(scope.profile ?? '').trim() || 'default'
  }
}

/** Index identity of an entry: the bare stored id (legacy/unscoped callers)
 *  or the JSON [connectionId, profile, storedId] composite. */
function entrySuffix(storedSessionId: string, scope?: TranscriptTailScope): string {
  const scoped = normalizedScope(scope)

  return scoped ? JSON.stringify([scoped.connectionId, scoped.profile, storedSessionId]) : storedSessionId
}

function readIndex(store: Storage): string[] {
  try {
    const raw = store.getItem(INDEX_KEY)
    const parsed = raw ? JSON.parse(raw) : []

    return Array.isArray(parsed) ? parsed.filter(id => typeof id === 'string') : []
  } catch {
    return []
  }
}

function writeIndex(store: Storage, ids: string[]): void {
  try {
    store.setItem(INDEX_KEY, JSON.stringify(ids))
  } catch {
    // Quota — drop the index; entries become orphaned and are rewritten lazily.
  }
}

function touchIndex(store: Storage, suffix: string): void {
  const ids = readIndex(store).filter(id => id !== suffix)
  ids.push(suffix)

  while (ids.length > MAX_ENTRIES) {
    const evicted = ids.shift()

    if (evicted) {
      try {
        store.removeItem(PREFIX + evicted)
      } catch {
        // best effort
      }
    }
  }

  writeIndex(store, ids)
}

/** Drop the `count` coldest entries (the index head). Quota recovery: one
 *  oversized write must not cost every other chat its instant paint. */
function evictOldestEntries(store: Storage, count: number): void {
  const ids = readIndex(store)
  const doomed = ids.slice(0, Math.max(1, count))

  for (const id of doomed) {
    try {
      store.removeItem(PREFIX + id)
    } catch {
      // best effort
    }
  }

  if (doomed.length > 0) {
    writeIndex(store, ids.slice(doomed.length))
  }
}

/** Trim the bodies that make a row huge (text and tool results) so an entry
 *  still fits. Ids, roles and part types are untouched: the row renders with
 *  its real shape and the REST page replaces the text right after. */
function slimMessages(messages: ChatMessage[], tail: number): ChatMessage[] {
  return messages.slice(-tail).map(message => ({
    ...message,
    parts: message.parts.map(part => {
      const source = part as unknown as Record<string, unknown>
      const next: Record<string, unknown> = { ...source }

      if (typeof next.text === 'string' && next.text.length > SLIM_TEXT_CHARS) {
        next.text = `${next.text.slice(0, SLIM_TEXT_CHARS)}…`
      }

      if (typeof next.result === 'string' && next.result.length > SLIM_RESULT_CHARS) {
        next.result = `${next.result.slice(0, SLIM_RESULT_CHARS)}…`
      }

      return next as unknown as ChatMessage['parts'][number]
    })
  }))
}

/** Persist the tail of a session's transcript. No-op on empty/oversized.
 *  Pass the session's owning scope ({connectionId, profile}, or just the
 *  profile name) so the entry can only ever be read against that backend. */
export function saveTranscriptTail(
  storedSessionId: string,
  messages: ChatMessage[],
  scope?: TranscriptTailScope,
  options: TranscriptTailWriteOptions = {}
): void {
  const id = (storedSessionId ?? '').trim()
  const store = storage()

  if (!store || !id || !Array.isArray(messages) || messages.length === 0) {
    return
  }

  if (options.expectedGeneration !== undefined && options.expectedGeneration !== transcriptTailWriteGeneration(id, scope)) {
    return
  }

  invalidateTranscriptTailWrite(id, scope)

  const entry: CacheEntry = { messages: messages.slice(-TAIL_MESSAGES), revision: options.revision, savedAt: Date.now() }

  // Shrink rather than drop: a session dominated by a few huge tool results
  // still caches its recent turns, so the next open has something to paint.
  let serialized: string | null = null

  for (const tail of [TAIL_MESSAGES, ...FALLBACK_TAILS]) {
    try {
      serialized = JSON.stringify({ ...entry, messages: entry.messages.slice(-tail) })
    } catch {
      return // non-serializable parts (live handles) — skip, never throw
    }

    if (serialized.length <= MAX_ENTRY_BYTES) {
      break
    }

    serialized = null
  }

  if (!serialized) {
    for (const tail of SLIM_TAILS) {
      try {
        serialized = JSON.stringify({ ...entry, messages: slimMessages(messages, tail) })
      } catch {
        return
      }

      if (serialized.length <= MAX_ENTRY_BYTES) {
        break
      }

      serialized = null
    }
  }

  if (!serialized) {
    return
  }

  const suffix = entrySuffix(id, scope)

  try {
    store.setItem(PREFIX + suffix, serialized)
    touchIndex(store, suffix)
  } catch {
    // Quota exceeded. Drop the coldest quarter and retry once: clearing every
    // entry would cost every other chat its instant paint to save this one.
    try {
      evictOldestEntries(store, Math.ceil(readIndex(store).length / 4))
      store.setItem(PREFIX + suffix, serialized)
      touchIndex(store, suffix)
    } catch {
      // Give up on this write, not on every other conversation's cached tail.
      // Other localStorage consumers may own the quota we cannot recover.
    }
  }
}

/** Cached tail for a stored session, or null. Corrupt entries self-evict.
 *  Only entries saved under the SAME owning scope are returned (#94828). */
export function loadTranscriptTail(
  storedSessionId: string,
  scope?: TranscriptTailScope,
  revision?: string
): ChatMessage[] | null {
  const id = (storedSessionId ?? '').trim()
  const store = storage()

  if (!store || !id) {
    return null
  }

  let raw: null | string = null

  try {
    raw = store.getItem(PREFIX + entrySuffix(id, scope))
  } catch {
    return null
  }

  if (!raw) {
    return null
  }

  try {
    const parsed = JSON.parse(raw) as CacheEntry

    if (!parsed || !Array.isArray(parsed.messages) || parsed.messages.length === 0) {
      throw new Error('empty')
    }

    // An older entry may still paint provisionally, but cannot suppress a
    // refresh for a newer session revision. Legacy entries have no revision.
    if (revision !== undefined && parsed.revision !== revision) {
      return null
    }

    // Repair, don't just trust: a tail persisted by an older build (or by a
    // producer bug) can carry two `tool-call` parts with one `toolCallId`
    // inside a single message. This path paints DIRECTLY into the view, and a
    // poisoned entry is re-read identically on every launch — the "one pane
    // permanently broken" shape of #87857. Renaming at read keeps already-
    // affected installs from crash-looping forever on upgraded builds.
    return parsed.messages.map(withUniqueToolCallIdsWithinMessage)
  } catch {
    try {
      store.removeItem(PREFIX + entrySuffix(id, scope))
    } catch {
      // best effort
    }

    return null
  }
}

/** Drop one session's cached tail (session deleted / cache poisoned). With a
 *  scope, only that scope's entry is dropped — other backends' tails for the
 *  same stored id stay intact. */
export function dropTranscriptTail(storedSessionId: string, scope?: TranscriptTailScope): void {
  const id = (storedSessionId ?? '').trim()
  invalidateTranscriptTailWrite(id, scope)
  const store = storage()

  if (!store || !id) {
    return
  }

  try {
    const suffix = entrySuffix(id, scope)

    store.removeItem(PREFIX + suffix)
    writeIndex(
      store,
      readIndex(store).filter(entry => entry !== suffix)
    )
  } catch {
    // best effort
  }
}

/** Drop EVERY scope's entry for a stored id. Delete-path only: the save-path
 *  scope (ownerRoute) and the delete-path scope (the removed row's
 *  connection_id) are derived from different sources, so a shape drift
 *  between them would orphan the entry until LRU eviction (#94914 review,
 *  defect 1). A DELETED stored id cannot be legitimately reused, so sweeping
 *  all scopes is safe there — but never on the failed-resume path, where a
 *  same-id twin in another profile must keep its own tail. */
export function dropTranscriptTailEverywhere(storedSessionId: string): void {
  const id = (storedSessionId ?? '').trim()
  const store = storage()

  if (!store || !id) {
    return
  }

  try {
    const namesId = (entry: string): boolean => {
      if (entry === id) {
        return true
      }

      if (!entry.startsWith('[')) {
        return false
      }

      try {
        const parsed = JSON.parse(entry)

        return Array.isArray(parsed) && parsed[2] === id
      } catch {
        return false
      }
    }

    const index = readIndex(store)

    for (const entry of index.filter(namesId)) {
      store.removeItem(PREFIX + entry)
    }

    writeIndex(
      store,
      index.filter(entry => !namesId(entry))
    )
  } catch {
    // best effort
  }
}

/** Re-key every cached tail owned by `oldProfile` under `newProfile` (profile
 *  rename; the sessions still exist, only their owner's name changed). Entries
 *  stay unreachable under the old name by construction, so without this a
 *  rename costs a cold paint for every open chat. Local connection only. Best effort. */
export function migrateTranscriptTailsForProfile(oldProfile: string, newProfile: string): void {
  const store = storage()
  const from = oldProfile.trim() || 'default'
  const to = newProfile.trim() || 'default'

  if (!store || from === to) {
    return
  }

  const ids = readIndex(store)

  for (const [position, suffix] of ids.entries()) {
    let parsed: unknown

    try {
      parsed = JSON.parse(suffix)
    } catch {
      continue // bare-id legacy suffix: carries no owner
    }

    if (!Array.isArray(parsed) || parsed.length !== 3 || parsed[1] !== from) {
      continue
    }

    const [connectionId, , storedId] = parsed as [string, string, string]

    // Local-connection state only (same rule as migrateTilesForProfile): a same-named
    // profile on a remote connection was not renamed.
    if ((String(connectionId ?? '').trim() || 'local') !== 'local') {
      continue
    }

    const next = JSON.stringify([connectionId, to, storedId])

    try {
      const raw = store.getItem(PREFIX + suffix)

      if (raw !== null) {
        store.setItem(PREFIX + next, raw)
      }

      store.removeItem(PREFIX + suffix)
      ids[position] = next
    } catch {
      // best effort
    }
  }

  writeIndex(store, ids)
}

/** Wipe the whole cache (connection/mode re-home, quota recovery). */
export function clearTranscriptTails(): void {
  clearGeneration = ++writeSequence
  writeGenerations.clear()
  const store = storage()

  if (!store) {
    return
  }

  for (const id of readIndex(store)) {
    try {
      store.removeItem(PREFIX + id)
    } catch {
      // best effort
    }
  }

  try {
    store.removeItem(INDEX_KEY)
  } catch {
    // best effort
  }
}
