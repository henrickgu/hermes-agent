import { useEffect } from 'react'

import { ambientOwnerConnectionId } from '@/api/client'
import { transcriptRestScope } from '@/app/session/hooks/use-session-actions/provisional-transcript'
import { cachedSessionRow } from '@/app/session/hooks/use-session-actions/utils'
import type { ChatMessage } from '@/lib/chat-messages'
import { primaryTranscriptPaintFor } from '@/store/primary-transcript-paint'
import { isReadOnlyRuntimeId } from '@/store/read-only-transcript'
import { $sessionStates, knownOwnerForSession } from '@/store/session-states'
import {
  invalidateTranscriptTailWrite, saveTranscriptTail, transcriptTailRevision,
  type TranscriptTailScope, transcriptTailWriteGeneration
} from '@/store/transcript-tail-cache'

import { useSessionView } from './session-view'

// A fixed checkpoint deadline, not a trailing debounce. Continuous streaming
// must not postpone saving settled rows indefinitely.
const SAVE_CHECKPOINT_MS = 2500

interface Snapshot {
  id: string
  messages: ChatMessage[]
  scope: TranscriptTailScope | undefined
  revision: string | undefined
  expectedGeneration: number
}

/** Persist the SessionView's own settled portrait, never a mutable global
 * mirror read later under a different stored id. Identity atoms can publish in
 * either order during a switch; only a matching runtime slice proves ownership. */
export function useTranscriptTailPersist(): void {
  const view = useSessionView()

  useEffect(() => {
    let timer: number | undefined
    let pending: Snapshot | null = null
    let selected = view.$storedId.get()
    let blockedMessages: ChatMessage[] | undefined

    const flush = () => {
      if (timer !== undefined) {
        window.clearTimeout(timer)
        timer = undefined
      }

      const snapshot = pending
      pending = null

      if (snapshot) {
        saveTranscriptTail(snapshot.id, snapshot.messages, snapshot.scope, {
          revision: snapshot.revision, expectedGeneration: snapshot.expectedGeneration
        })
      }
    }

    const capture = () => {
      const id = view.$storedId.get()
      const list = view.$messages.get()
      const runtimeId = view.$runtimeId.get()
      const state = runtimeId ? $sessionStates.get()[runtimeId] : undefined

      if (!id || list === blockedMessages) {
        return
      }

      // A selected id is presentation, not evidence that an independently
      // publishing runtime's rows belong to it. Fail closed through the gap.
      if (runtimeId && (!state || state.storedSessionId !== id || state.messages !== list)) {
        return
      }

      const row = cachedSessionRow(id)
      const owner = knownOwnerForSession(runtimeId ?? id)

      const scope = transcriptRestScope(
        typeof owner === 'object' && owner ? owner : undefined,
        typeof owner === 'string' ? { ...row, id, profile: owner } as typeof row : row,
        ambientOwnerConnectionId() ?? ''
      )

      // A provisional portrait is not a new transcript observation. In
      // particular it cannot certify a newer sidebar revision as cached.
      if (view.kind === 'primary' && primaryTranscriptPaintFor(id, scope)?.source === 'cache') {
        return
      }

      // A tile's temporary display runtime can still contain only the durable
      // cache. Wait for its REST provenance before treating that copy as new
      // evidence, otherwise an old tail certifies the newest sidebar revision.
      if (view.kind === 'tile' && isReadOnlyRuntimeId(runtimeId) && !state?.transcriptProvenance) {
        return
      }

      const messages = list.filter(message => !message.pending)

      if (messages.length === 0) {
        return
      }

      // Capture both freshness and write ownership now, not when the timer
      // fires after a newer page or a newer sidebar observation has arrived.
      invalidateTranscriptTailWrite(id, scope)
      pending = {
        id,
        messages,
        scope,
        revision: !view.$busy.get() && list.every(message => !message.pending && !message.interim)
          ? transcriptTailRevision(row) : undefined,
        expectedGeneration: transcriptTailWriteGeneration(id, scope)
      }

      if (timer === undefined) {
        timer = window.setTimeout(flush, SAVE_CHECKPOINT_MS)
      }
    }

    const stopMessages = view.$messages.subscribe(capture)

    const stopSelection = view.$storedId.subscribe(next => {
      if (selected === next) {
        return
      }

      // Flush the already captured old frame, NOT whatever array the newly
      // active runtime may have published before this selection notification.
      flush()
      selected = next
      blockedMessages = view.$messages.get()
      // A matched runtime slice is safe even when it changed before selection.
      const runtimeId = view.$runtimeId.get()
      const state = runtimeId ? $sessionStates.get()[runtimeId] : undefined

      if (state?.storedSessionId === next && state.messages === blockedMessages) {
        blockedMessages = undefined
        capture()
      }
    })

    return () => {
      stopMessages()
      stopSelection()
      flush()
    }
  }, [view])
}
