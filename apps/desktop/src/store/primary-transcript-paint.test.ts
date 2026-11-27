import { beforeEach, describe, expect, it } from 'vitest'

import type { ChatMessage } from '@/lib/chat-messages'
import { $messages, setMessages, setSelectedStoredSessionId } from '@/store/session'

import { adoptPrimaryTranscriptPaint, paintPrimaryTranscript, primaryTranscriptPaintFor } from './primary-transcript-paint'

const messages = (): ChatMessage[] => [{ id: 'synthetic', role: 'assistant', parts: [{ type: 'text', text: 'fixture' }] }]
beforeEach(() => {
  setSelectedStoredSessionId(null)
  setMessages([])
  setSelectedStoredSessionId('A')
})

describe('primary transcript paint ownership', () => {
  it.each(['cache', 'page'] as const)('keeps %s evidence when the message writer groups failure cards', source => {
    const failures: ChatMessage[] = ['first', 'last'].map(id => ({
      id, role: 'assistant', parts: [], error: 'synthetic failure',
      errorSurface: { layer: 'provider', code: 'rate_limit', retryable: true, provider: 'synthetic', model: 'synthetic' }
    }))

    const page = source === 'page' ? { session_id: 'A', messages: [] } : undefined

    const published = paintPrimaryTranscript('A', 'default', failures, page)

    expect($messages.get()).toHaveLength(1)
    expect($messages.get()[0].failureCardCount).toBe(2)
    expect(published).toBe($messages.get())
    expect(primaryTranscriptPaintFor('A', 'default')?.source).toBe(source)
  })

  it('keeps page evidence under the exact current owner', () => {
    const page = { messages: [], session_id: 'A' }
    paintPrimaryTranscript('A', 'default', messages(), page)
    expect(primaryTranscriptPaintFor('A', { connectionId: '', profile: 'default' })?.page).toBe(page)
    expect(primaryTranscriptPaintFor('A', 'other')).toBeUndefined()
    expect(primaryTranscriptPaintFor('A', { connectionId: 'remote', profile: 'default' })).toBeUndefined()
  })
  it('does not publish into a different selected session', () => {
    const original = $messages.get()
    expect(paintPrimaryTranscript('B', 'default', messages())).toBeNull()
    expect($messages.get()).toBe(original)
  })
  it('revokes evidence across A-to-B-to-A even if an old array is reused', () => {
    const previous = messages()
    paintPrimaryTranscript('A', 'default', previous)
    setSelectedStoredSessionId('B')
    setSelectedStoredSessionId('A')
    setMessages(previous)
    expect(primaryTranscriptPaintFor('A', 'default')).toBeUndefined()
  })
  it('never aliases unknown ownership to an explicit local default', () => {
    paintPrimaryTranscript('A', undefined, messages())
    expect(primaryTranscriptPaintFor('A', 'default')).toBeUndefined()
  })
  it('adopts only the matching owner and releases display-only status without clearing rows', () => {
    const previous = messages()
    paintPrimaryTranscript('A', 'default', previous)
    adoptPrimaryTranscriptPaint('A', 'other')
    expect(primaryTranscriptPaintFor('A', 'default')?.source).toBe('cache')
    adoptPrimaryTranscriptPaint('A', 'default')
    expect(primaryTranscriptPaintFor('A', 'default')).toBeUndefined()
    expect($messages.get()).toBe(previous)
  })
})
