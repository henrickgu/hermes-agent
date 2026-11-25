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
  type TranscriptTailScope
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
 *  - each session is attempted once per window (a failed warm is not retried
 *    in a loop — a real open still fetches it);
 *  - skipped when the tail is already cached, and for the session on screen.
 */

const MAX_CONCURRENT = 1
const START_GAP_MS = 150

interface WarmJob {
  id: string
  scope: TranscriptTailScope | undefined
}

const attempted = new Set<string>()
const queue: WarmJob[] = []
let inFlight = 0
let timer: number | undefined

/** Forget what was attempted (profile switch re-homes the cache). */
export function forgetWarmedTranscripts(): void {
  attempted.clear()
}

/** Test-only: drop queued work and timers between cases. */
export function resetTranscriptTailWarm(): void {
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

  void getLatestSessionMessages(job.id, job.scope, { passive: true })
    .then(page => {
      // The open path is already authoritative once the user is on it.
      if ($selectedStoredSessionId.get() === job.id) {
        return
      }

      saveTranscriptTail(job.id, toChatMessages(page.messages), job.scope)
    })
    .catch(() => undefined)
    .finally(() => {
      inFlight -= 1
      timer = window.setTimeout(() => {
        timer = undefined
        pump()
      }, START_GAP_MS)
    })
}

function enqueue(id: string, scope: TranscriptTailScope | undefined, attemptKey: string): void {
  if (!id || attempted.has(attemptKey)) {
    return
  }

  attempted.add(attemptKey)

  if (loadTranscriptTail(id, scope)) {
    return
  }

  queue.push({ id, scope })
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
    enqueue(row.id, scope, `${row.profile ?? ''}::${row.connection_id ?? ''}::${row.id}`)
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
