import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { $selectedStoredSessionId, setMessages } from '@/store/session'
import { loadTranscriptTail } from '@/store/transcript-tail-cache'

import { useTranscriptTailPersist } from './transcript-tail-persist'

const message = (id: string) =>
  ({ id, parts: [{ text: 'hello', type: 'text' }], role: 'assistant' }) as never

const hasCachedTail = (storedSessionId: string): boolean =>
  Boolean(loadTranscriptTail(storedSessionId)) || Boolean(loadTranscriptTail(storedSessionId, 'default'))

beforeEach(() => {
  window.localStorage.clear()
  $selectedStoredSessionId.set(null)
  setMessages([])
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  window.localStorage.clear()
})

describe('useTranscriptTailPersist', () => {
  it('persists the live transcript after the debounce', () => {
    $selectedStoredSessionId.set('sess-live')

    renderHook(() => useTranscriptTailPersist())

    act(() => {
      setMessages([message('m1'), message('m2')])
    })

    expect(hasCachedTail('sess-live')).toBe(false)

    act(() => {
      vi.advanceTimersByTime(3000)
    })

    expect(hasCachedTail('sess-live')).toBe(true)
  })

  it('flushes the frame on screen when the session changes', () => {
    $selectedStoredSessionId.set('sess-away')

    renderHook(() => useTranscriptTailPersist())

    act(() => {
      setMessages([message('m1')])
    })

    // Leave before the debounce fires: the painted frame must still persist.
    act(() => {
      $selectedStoredSessionId.set('sess-next')
      setMessages([])
    })

    expect(hasCachedTail('sess-away')).toBe(true)
  })

  it('never writes a transcript for a session that is no longer selected', () => {
    $selectedStoredSessionId.set('sess-old')

    const { unmount } = renderHook(() => useTranscriptTailPersist())

    act(() => {
      setMessages([message('m1')])
    })

    act(() => {
      $selectedStoredSessionId.set('sess-new')
    })

    act(() => {
      vi.advanceTimersByTime(5000)
    })

    // The pending timer belonged to sess-old and was flushed on the switch;
    // what it must NOT do is attribute these messages to sess-new.
    expect(loadTranscriptTail('sess-new')).toBeNull()
    expect(loadTranscriptTail('sess-new', 'default')).toBeNull()

    unmount()
  })
})
