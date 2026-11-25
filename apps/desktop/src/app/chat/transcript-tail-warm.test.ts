import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SessionInfo } from '@/hermes'
import { $activeSessionId, $selectedStoredSessionId } from '@/store/session'
import { loadTranscriptTail, saveTranscriptTail } from '@/store/transcript-tail-cache'

import { resetTranscriptTailWarm, warmTranscriptTail, warmTranscriptTailById } from './transcript-tail-warm'

const getLatestSessionMessages = vi.fn()

vi.mock('@/api/sessions', () => ({
  getLatestSessionMessages: (...args: unknown[]) => getLatestSessionMessages(...args)
}))

const message = (id: string) =>
  ({ id, parts: [{ text: 'hello', type: 'text' }], role: 'assistant' }) as never

const row = (id: string): SessionInfo => ({ id, profile: 'default', title: id }) as SessionInfo

beforeEach(() => {
  window.localStorage.clear()
  resetTranscriptTailWarm()
  getLatestSessionMessages.mockReset()
  getLatestSessionMessages.mockResolvedValue({ messages: [], session_id: 'runtime' })
  $selectedStoredSessionId.set(null)
  $activeSessionId.set(null)
})

afterEach(() => {
  resetTranscriptTailWarm()
  window.localStorage.clear()
})

describe('transcript tail warm-up', () => {
  it('reads a visible row once and caches its tail', async () => {
    getLatestSessionMessages.mockResolvedValue({
      messages: [{ id: 'row-1', content: 'hello', role: 'assistant' }],
      session_id: 'runtime'
    })

    warmTranscriptTail(row('sess-warm'))

    await vi.waitFor(() => expect(getLatestSessionMessages).toHaveBeenCalledTimes(1))

    expect(getLatestSessionMessages.mock.calls[0][0]).toBe('sess-warm')
    expect(getLatestSessionMessages.mock.calls[0][2]).toEqual({ passive: true })

    await vi.waitFor(() => expect(loadTranscriptTail('sess-warm', 'default')).not.toBeNull())
  })

  it('does not read again for the same row, nor for the session on screen', async () => {
    warmTranscriptTail(row('sess-a'))
    warmTranscriptTail(row('sess-a'))

    $selectedStoredSessionId.set('sess-current')
    warmTranscriptTail(row('sess-current'))

    await vi.waitFor(() => expect(getLatestSessionMessages).toHaveBeenCalledTimes(1))
    expect(getLatestSessionMessages.mock.calls[0][0]).toBe('sess-a')
  })

  it('skips a row whose tail is already cached', async () => {
    saveTranscriptTail('sess-cached', [message('m1')], 'default')

    warmTranscriptTail(row('sess-cached'))

    // Nothing queued: a cached row is exactly the case the cache exists for.
    await new Promise(resolve => window.setTimeout(resolve, 50))
    expect(getLatestSessionMessages).not.toHaveBeenCalled()
  })

  it('reads by id when the row is not in any sidebar slice', async () => {
    warmTranscriptTailById('sess-orphan')

    await vi.waitFor(() => expect(getLatestSessionMessages).toHaveBeenCalledTimes(1))
    expect(getLatestSessionMessages.mock.calls[0][0]).toBe('sess-orphan')
  })
})
