import { useEffect } from 'react'

import { ambientOwnerConnectionId } from '@/api/client'
import { transcriptRestScope } from '@/app/session/hooks/use-session-actions/provisional-transcript'
import { cachedSessionRow } from '@/app/session/hooks/use-session-actions/utils'
import { $messages, $selectedStoredSessionId } from '@/store/session'
import { saveTranscriptTail } from '@/store/transcript-tail-cache'

/**
 * Keep the durable transcript-tail cache CURRENT for the conversation on
 * screen, not just for conversations that were re-opened.
 *
 * The resume path writes the tail, which is why a re-open was instant but a
 * conversation you had just been using was not: nothing wrote it while it was
 * live. After a restart the very session the user was in — often the biggest,
 * busiest one — was the one missing from the cache.
 *
 * Debounced on purpose: a streaming turn republishes messages many times a
 * second, and serializing a 40-message tail per delta would cost more than it
 * saves. The debounce only has to be shorter than "close the window", and a
 * flush runs on leaving the session anyway.
 */

const SAVE_DEBOUNCE_MS = 2500

function persist(storedSessionId: string): void {
  // Settled rows only: the streaming placeholder carries an id the stored
  // transcript will never repeat, and one such row was enough to make the open
  // replace the whole painted tail (the flash on a chat that had just answered).
  const messages = $messages.get().filter(message => !message.pending)

  if (!storedSessionId || messages.length === 0) {
    return
  }

  saveTranscriptTail(
    storedSessionId,
    messages,
    transcriptRestScope(undefined, cachedSessionRow(storedSessionId), ambientOwnerConnectionId() ?? '')
  )
}

export function useTranscriptTailPersist(): void {
  useEffect(() => {
    let timer: number | undefined
    let pending: null | string = null

    const flush = () => {
      timer = undefined
      const id = pending
      pending = null

      // Only the session still on screen is evidence of anything.
      if (!id || $selectedStoredSessionId.get() !== id) {
        return
      }

      persist(id)
    }

    const schedule = (storedSessionId: string) => {
      pending = storedSessionId

      if (timer !== undefined) {
        window.clearTimeout(timer)
      }

      timer = window.setTimeout(flush, SAVE_DEBOUNCE_MS)
    }

    const stopMessages = $messages.subscribe(list => {
      const id = $selectedStoredSessionId.get()

      if (!id || list.length === 0) {
        return
      }

      schedule(id)
    })

    // Switching away (or unmounting the chat) persists the frame that was on
    // screen — exactly the portrait the next click should paint. The selection
    // has ALREADY changed by the time this runs, so the guard the debounced
    // path uses would refuse the write; the messages in the store still belong
    // to the session being left.
    const stopSelection = $selectedStoredSessionId.subscribe(next => {
      if (!pending || pending === next) {
        return
      }

      const leaving = pending
      pending = null

      if (timer !== undefined) {
        window.clearTimeout(timer)
        timer = undefined
      }

      persist(leaving)
    })

    return () => {
      stopMessages()
      stopSelection()

      if (timer !== undefined) {
        window.clearTimeout(timer)
        timer = undefined
      }

      flush()
    }
  }, [])
}
