import { ambientOwnerConnectionId } from '@/api/client'
import { getLatestSessionMessages } from '@/api/sessions'
import { transcriptRestScope } from '@/app/session/hooks/use-session-actions/provisional-transcript'
import { cachedSessionRow } from '@/app/session/hooks/use-session-actions/utils'
import type { SessionInfo } from '@/hermes'
import { toChatMessages } from '@/lib/chat-messages'
import { $activeSessionId, $selectedStoredSessionId } from '@/store/session'
import {
  loadTranscriptTail,
  saveTranscriptTail,
  transcriptTailRevision,
  type TranscriptTailScope,
  transcriptTailWriteGeneration
} from '@/store/transcript-tail-cache'

/**
 * Warm the durable transcript-tail cache BEFORE the click.
 *
 * The cache already makes a re-open instant, but it only ever had entries for
 * sessions that were opened at least once — so the first click on any other
 * conversation paid the whole REST round trip while the user watched a blank
 * thread. The sidebar knows which conversations are on screen; this module
 * fetches their tails in the background (one at a time, only while the window
 * is idle) and writes them to the same cache the open path reads. By the time
 * the row is clicked its transcript is already local.
 *
 * Bounded on purpose:
 *  - one request at a time, spaced out, so the user's own reads keep priority;
 *  - each scope/session/revision is attempted once (including failures);
 *  - newer revisions coalesce while queued; there is no polling or TTL;
 *  - cache existence only suppresses a read when its revision also matches.
 */

const MAX_CONCURRENT = 1
const START_GAP_MS = 150

interface WarmJob {
  id: string
  key: string
  revision?: string
  scope: TranscriptTailScope | undefined
}

const attempted = new Map<string, string | undefined>()
const queue: WarmJob[] = []
let inFlight = 0
let timer: number | undefined
let epoch = 0

/** Forget what was attempted (profile switch re-homes the cache). */
export function forgetWarmedTranscripts(): void {
  resetTranscriptTailWarm()
}

/** Test-only: drop queued work and timers between cases. */
export function resetTranscriptTailWarm(): void {
  epoch += 1
  attempted.clear()
  queue.length = 0
  inFlight = 0

  if (timer !== undefined) {
    window.clearTimeout(timer)
    timer = undefined
  }
}

function pump(): void {
  if (inFlight >= MAX_CONCURRENT || timer !== undefined) {
    return
  }

  const job = queue.shift()

  if (!job) {
    return
  }

  inFlight += 1
  const requestEpoch = epoch
  const generation = transcriptTailWriteGeneration(job.id, job.scope)

  void getLatestSessionMessages(job.id, job.scope, { passive: true })
    .then(page => {
      // The open path is already authoritative once the user is on it.
      if (requestEpoch !== epoch || $selectedStoredSessionId.get() === job.id || attempted.get(job.key) !== job.revision) {
        return
      }

      saveTranscriptTail(job.id, toChatMessages(page.messages), job.scope, {
        expectedGeneration: generation,
        revision: job.revision
      })
    })
    .catch(() => undefined)
    .finally(() => {
      if (requestEpoch !== epoch) {
        return
      }

      inFlight -= 1
      timer = window.setTimeout(() => {
        timer = undefined
        pump()
      }, START_GAP_MS)
    })
}

function enqueue(id: string, scope: TranscriptTailScope | undefined, key: string, revision?: string): void {
  if (!id || (attempted.has(key) && attempted.get(key) === revision)) {
    return
  }

  attempted.set(key, revision)

  // Only the newest observed revision is worth fetching when this slot opens.
  const queuedIndex = queue.findIndex(job => job.key === key)

  if (queuedIndex >= 0) {
    queue.splice(queuedIndex, 1)
  }

  if (loadTranscriptTail(id, scope, revision)) {
    return
  }

  queue.push({ id, key, revision, scope })
  pump()
}

/** Queue one conversation's tail for a background read (no-op if known). */
export function warmTranscriptTail(row: SessionInfo | undefined): void {
  try {
    if (!row?.id) {
      return
    }

    if (row.id === $selectedStoredSessionId.get() || row.id === $activeSessionId.get()) {
      return
    }

    const scope = transcriptRestScope(undefined, row, ambientOwnerConnectionId() ?? '')
    const revision = transcriptTailRevision(row)
    enqueue(row.id, scope, JSON.stringify([scope, row.id]), revision)
  } catch {
    // Warming is best effort — never let it break a row render.
  }
}

/** Same, from a stored id (hover handlers that only carry the id). */
export function warmTranscriptTailById(storedSessionId: string): void {
  try {
    if (!storedSessionId || storedSessionId === $selectedStoredSessionId.get()) {
      return
    }

    const row = cachedSessionRow(storedSessionId)

    if (row) {
      warmTranscriptTail(row)

      return
    }

    // No sidebar row (project tree / picker): still worth a read with the
    // ambient scope, which is what the open path would use.
    enqueue(storedSessionId, transcriptRestScope(undefined, undefined, ambientOwnerConnectionId() ?? ''), storedSessionId)
  } catch {
    // best effort
  }
}
