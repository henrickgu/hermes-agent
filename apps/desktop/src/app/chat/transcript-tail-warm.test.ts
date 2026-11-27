import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SessionInfo } from '@/hermes'
import { $activeSessionId, $selectedStoredSessionId } from '@/store/session'
import { loadTranscriptTail, saveTranscriptTail } from '@/store/transcript-tail-cache'

import { forgetWarmedTranscripts, resetTranscriptTailWarm, warmTranscriptTail, warmTranscriptTailById } from './transcript-tail-warm'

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
  it('refreshes once per changed session revision instead of treating existence as freshness', async () => {
    vi.useFakeTimers()
    getLatestSessionMessages.mockResolvedValue({
      messages: [{ id: 'row-new', content: 'new answer', role: 'assistant' }]
    })
    saveTranscriptTail('revised', [message('old')], 'default')
    const revision = (n: number) => ({ ...row('revised'), last_active: n, message_count: n })

    try {
      warmTranscriptTail(revision(1))
      await vi.advanceTimersByTimeAsync(500)
      expect(getLatestSessionMessages).toHaveBeenCalledTimes(1)
      expect(loadTranscriptTail('revised', 'default')?.[0].parts).toEqual([{ type: 'text', text: 'new answer' }])

      warmTranscriptTail(revision(1))
      await vi.advanceTimersByTimeAsync(500)
      expect(getLatestSessionMessages).toHaveBeenCalledTimes(1)

      warmTranscriptTail(revision(2))
      warmTranscriptTail(revision(2))
      await vi.advanceTimersByTimeAsync(500)
      expect(getLatestSessionMessages).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects a late warm after a foreground write even after navigating away again', async () => {
    let resolve!: (page: unknown) => void
    getLatestSessionMessages.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    warmTranscriptTail(row('race'))
    expect(getLatestSessionMessages).toHaveBeenCalledTimes(1)

    $selectedStoredSessionId.set('race')
    saveTranscriptTail('race', [message('NEW-final')], 'default')
    $selectedStoredSessionId.set('other')
    resolve({ messages: [{ id: 'old', content: 'OLD-tail', role: 'assistant' }] })

    await vi.waitFor(() => expect(loadTranscriptTail('race', 'default')?.[0].id).toBe('NEW-final'))
    await new Promise(done => window.setTimeout(done, 20))
    expect(loadTranscriptTail('race', 'default')?.[0].id).toBe('NEW-final')
  })

  it('coalesces newer queued revisions and discards the superseded in-flight snapshot', async () => {
    vi.useFakeTimers()
    let resolve!: (page: unknown) => void
    getLatestSessionMessages.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    getLatestSessionMessages.mockResolvedValue({ messages: [{ content: 'LATEST', role: 'assistant' }] })
    const revision = (n: number) => ({ ...row('coalesced'), last_active: n, message_count: n })

    try {
      warmTranscriptTail(revision(1))
      warmTranscriptTail(revision(2))
      warmTranscriptTail(revision(3))
      warmTranscriptTail(revision(3))
      resolve({ messages: [{ content: 'SUPERSEDED', role: 'assistant' }] })
      await vi.advanceTimersByTimeAsync(0)
      expect(loadTranscriptTail('coalesced', 'default')).toBeNull()
      await vi.advanceTimersByTimeAsync(1000)
      expect(getLatestSessionMessages).toHaveBeenCalledTimes(2)
      expect(JSON.stringify(loadTranscriptTail('coalesced', 'default'))).toContain('LATEST')
    } finally {
      vi.useRealTimers()
    }
  })

  it('forgets queued and in-flight work without repopulating a re-homed cache', async () => {
    vi.useFakeTimers()
    let resolve!: (page: unknown) => void
    getLatestSessionMessages.mockImplementationOnce(() => new Promise(done => { resolve = done }))

    try {
      warmTranscriptTail(row('forgotten'))
      warmTranscriptTail(row('queued-forgotten'))
      forgetWarmedTranscripts()
      resolve({ messages: [{ content: 'OLD-OWNER', role: 'assistant' }] })
      await vi.advanceTimersByTimeAsync(1000)
      expect(loadTranscriptTail('forgotten', 'default')).toBeNull()
      expect(getLatestSessionMessages).toHaveBeenCalledTimes(1)

      warmTranscriptTail(row('fresh-owner'))
      await vi.advanceTimersByTimeAsync(1000)
      expect(getLatestSessionMessages).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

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
