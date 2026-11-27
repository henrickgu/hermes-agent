import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { ChatMessage } from '@/lib/chat-messages'
import { $messages, setMessages, setSelectedStoredSessionId } from '@/store/session'
import { clearTranscriptTails, saveTranscriptTail, type TranscriptTailScope } from '@/store/transcript-tail-cache'

import { provisionalTranscriptPaint } from './provisional-transcript'

const storedId = 'synthetic-owner-paint'
const firstScope = { connectionId: 'synthetic-connection', profile: 'profile-a' }
const text = (id: string): ChatMessage => ({ id, role: 'user', parts: [{ type: 'text', text: id }] })

const failure = (id: string): ChatMessage => ({
  id,
  role: 'assistant',
  parts: [],
  error: 'Synthetic failure',
  errorSurface: { layer: 'provider', code: 'rate_limit', retryable: true, provider: 'synthetic', model: 'synthetic' }
})

beforeEach(() => {
  clearTranscriptTails()
  setSelectedStoredSessionId(storedId)
  setMessages([])
})
afterEach(() => {
  clearTranscriptTails()
  setMessages([])
  setSelectedStoredSessionId(null)
})

describe('provisional transcript paint ownership after message normalization', () => {
  for (const kind of ['plain', 'grouped failures'] as const) {
    it.each([
      ['profile', { connectionId: firstScope.connectionId, profile: 'profile-b' }],
      ['connection', { connectionId: 'synthetic-other-connection', profile: firstScope.profile }]
    ] as const)(`replaces ${kind} when the resolved %s changes`, (_label, nextScope) => {
      const initial = kind === 'plain' ? [text('a1'), text('a2')] : [failure('f1'), failure('f2')]
      saveTranscriptTail(storedId, initial, firstScope)
      saveTranscriptTail(storedId, [text('b1')], nextScope)
      const provisional = provisionalTranscriptPaint(storedId, () => true)
      provisional.paint(firstScope)
      const ownedThePublishedArray = provisional.messages === $messages.get()
      provisional.paint(nextScope)

      expect($messages.get().map(message => message.id)).toEqual(['b1'])
      expect(provisional.messages).toBe($messages.get())
      expect(ownedThePublishedArray).toBe(true)
    })
  }

  it('clears a grouped prior-owner portrait if the resolved owner becomes unknown', () => {
    saveTranscriptTail(storedId, [failure('f1'), failure('f2')], firstScope)
    const provisional = provisionalTranscriptPaint(storedId, () => true)
    provisional.paint(firstScope)
    provisional.paint(undefined)

    expect($messages.get()).toEqual([])
    expect(provisional.messages).toBeNull()
  })

  it('never clears newer live rows when the prior provisional owner changes', () => {
    const nextScope: TranscriptTailScope = { ...firstScope, profile: 'profile-b' }
    saveTranscriptTail(storedId, [failure('f1'), failure('f2')], firstScope)
    saveTranscriptTail(storedId, [text('b-cache')], nextScope)
    const provisional = provisionalTranscriptPaint(storedId, () => true)
    provisional.paint(firstScope)
    const live = [text('newer-live-row')]
    setMessages(live)
    provisional.paint(nextScope)

    expect($messages.get()).toBe(live)
    expect(provisional.messages).toBeNull()
  })
})
