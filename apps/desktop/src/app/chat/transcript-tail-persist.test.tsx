import { act, renderHook } from '@testing-library/react'
import { atom } from 'nanostores'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SessionInfo } from '@/hermes'
import type { ChatMessage } from '@/lib/chat-messages'
import { createClientSessionState } from '@/lib/chat-runtime'
import { paintPrimaryTranscript } from '@/store/primary-transcript-paint'
import { readOnlyRuntimeIdFor } from '@/store/read-only-transcript'
import { $activeSessionId, $selectedStoredSessionId, _resetSessionOwnerHintsForTests, setMessages, setSessionOwnerHint, setSessions } from '@/store/session'
import { $sessionStates } from '@/store/session-states'
import { loadTranscriptTail, saveTranscriptTail, transcriptTailRevision } from '@/store/transcript-tail-cache'

import { createPersistedDisplayTranscriptProvenance } from '../session/hooks/use-session-actions/transcript-provenance'

import { PRIMARY_SESSION_VIEW, SessionViewProvider } from './session-view'
import { useTranscriptTailPersist } from './transcript-tail-persist'

const message = (id: string): ChatMessage =>
  ({ id, parts: [{ text: 'hello', type: 'text' }], role: 'assistant' })

const hasCachedTail = (storedSessionId: string): boolean =>
  Boolean(loadTranscriptTail(storedSessionId)) || Boolean(loadTranscriptTail(storedSessionId, 'default'))

beforeEach(() => {
  window.localStorage.clear()
  $activeSessionId.set(null)
  $sessionStates.set({})
  setSessions([])
  _resetSessionOwnerHintsForTests()
  $selectedStoredSessionId.set(null)
  setMessages([])
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  window.localStorage.clear()
})

describe('useTranscriptTailPersist', () => {
  it('does not overwrite a newer foreground save with an older queued checkpoint', () => {
    $selectedStoredSessionId.set('checkpoint-race')
    renderHook(() => useTranscriptTailPersist())
    act(() => {
      setMessages([message('OLD-checkpoint')])
      saveTranscriptTail('checkpoint-race', [message('NEW-page')])
      vi.advanceTimersByTime(3000)
    })
    expect(loadTranscriptTail('checkpoint-race')?.[0].id).toBe('NEW-page')
  })

  it('certifies only the captured complete revision, not a streaming checkpoint or a later sidebar row', () => {
    const row = { id: 'revision', profile: 'default', last_active: 1, message_count: 1 } as SessionInfo
    setSessions([row])
    $selectedStoredSessionId.set('revision')
    renderHook(() => useTranscriptTailPersist())
    act(() => {
      setMessages([message('settled')])
      setSessions([{ ...row, last_active: 2, message_count: 2 }])
      vi.advanceTimersByTime(3000)
    })
    expect(loadTranscriptTail('revision', 'default', transcriptTailRevision(row))?.[0].id).toBe('settled')

    const newerRow = { ...row, last_active: 2, message_count: 2 }
    act(() => {
      setMessages([message('settled'), { ...message('stream'), pending: true }])
      vi.advanceTimersByTime(3000)
    })
    expect(loadTranscriptTail('revision', 'default')?.map(item => item.id)).toEqual(['settled'])
    expect(loadTranscriptTail('revision', 'default', transcriptTailRevision(newerRow))).toBeNull()
  })

  it('captures the session owner scope instead of the ambient or descriptive row profile', () => {
    $selectedStoredSessionId.set('owned')
    setSessions([{ id: 'owned', profile: 'descriptive', last_active: 2, message_count: 2 } as never])
    setSessionOwnerHint('owned', { connectionId: 'synthetic-remote', profile: 'desktop-name', targetProfile: 'backend-name' })
    renderHook(() => useTranscriptTailPersist())
    act(() => {
      setMessages([message('owned-answer')])
      vi.advanceTimersByTime(3000)
    })

    expect(loadTranscriptTail('owned', { connectionId: 'synthetic-remote', profile: 'backend-name' })?.[0].id).toBe('owned-answer')
    expect(loadTranscriptTail('owned', 'descriptive')).toBeNull()
  })

  it('does not promote a provisional cache paint to fresh persisted evidence', () => {
    $selectedStoredSessionId.set('display')
    setSessions([{ id: 'display', profile: 'default', message_count: 2, last_active: 2 } as never])
    saveTranscriptTail('display', [message('old')], 'default', { revision: 'old-revision' })
    paintPrimaryTranscript('display', 'default', [message('old')])
    const { unmount } = renderHook(() => useTranscriptTailPersist())
    act(() => { vi.advanceTimersByTime(3000) })
    unmount()

    expect(loadTranscriptTail('display', 'default', 'old-revision')?.[0].id).toBe('old')
  })

  it.each([false, true])('certifies a tile-opening revision only with REST provenance: %s', persisted => {
    const id = 'tile-opening-cache'
    const runtimeId = readOnlyRuntimeIdFor('tile-opening-test')
    const messages = [message('old-tile-tail')]
    const row = { id, profile: 'default', message_count: 2, last_active: 2 } as SessionInfo
    setSessions([row])
    setSessionOwnerHint(id, { connectionId: '', profile: 'default' })
    saveTranscriptTail(id, messages, 'default', { revision: 'old-revision' })
    $sessionStates.set({ [runtimeId]: {
      ...createClientSessionState(id, messages),
      ...(persisted ? { transcriptProvenance: createPersistedDisplayTranscriptProvenance({
        storedSessionId: id, lineageRootId: null, scope: 'default'
      }) } : {})
    } })

    const view = {
      ...PRIMARY_SESSION_VIEW,
      kind: 'tile' as const,
      $runtimeId: atom<string | null>(runtimeId),
      $storedId: atom<string | null>(id),
      $messages: atom(messages),
      $busy: atom(false)
    }

    const wrapper = ({ children }: { children: ReactNode }) => (
      <SessionViewProvider value={view}>{children}</SessionViewProvider>
    )

    const { unmount } = renderHook(() => useTranscriptTailPersist(), { wrapper })
    act(() => { vi.advanceTimersByTime(3000) })
    unmount()

    if (persisted) {
      expect(loadTranscriptTail(id, 'default', transcriptTailRevision(row))?.[0].id).toBe('old-tile-tail')
    } else {
      expect(loadTranscriptTail(id, 'default', 'old-revision')?.[0].id).toBe('old-tile-tail')
      expect(loadTranscriptTail(id, 'default', transcriptTailRevision(row))).toBeNull()
    }
  })

  it('does not label a still-publishing previous runtime with the newly selected stored id', () => {
    const old = createClientSessionState('old', [message('old-answer')])
    $sessionStates.set({ runtimeA: old })
    $activeSessionId.set('runtimeA')
    $selectedStoredSessionId.set('old')
    renderHook(() => useTranscriptTailPersist())

    act(() => {
      $selectedStoredSessionId.set('new')
      $sessionStates.set({ runtimeA: { ...old, messages: [message('old-later')] } })
      vi.advanceTimersByTime(3000)
    })

    expect(hasCachedTail('new')).toBe(false)
    expect((loadTranscriptTail('old', 'default') ?? loadTranscriptTail('old'))?.[0].id).toBe('old-answer')
  })

  it('flushes the captured old snapshot when the runtime changes before selection', () => {
    $sessionStates.set({
      runtimeA: createClientSessionState('old', [message('old-answer')]),
      runtimeB: createClientSessionState('new', [message('new-answer')])
    })
    $activeSessionId.set('runtimeA')
    $selectedStoredSessionId.set('old')
    renderHook(() => useTranscriptTailPersist())

    act(() => {
      $activeSessionId.set('runtimeB')
      $selectedStoredSessionId.set('new')
      vi.advanceTimersByTime(3000)
    })

    expect((loadTranscriptTail('old', 'default') ?? loadTranscriptTail('old'))?.[0].id).toBe('old-answer')
    expect((loadTranscriptTail('new', 'default') ?? loadTranscriptTail('new'))?.[0].id).toBe('new-answer')
  })

  it('persists a tile from its own SessionView, never the primary mirror', () => {
    $selectedStoredSessionId.set('main')
    setMessages([message('main-answer')])
    const $tileMessages = atom([message('tile-old')])

    const view = {
      ...PRIMARY_SESSION_VIEW,
      kind: 'tile' as const,
      $runtimeId: atom<string | null>(null),
      $storedId: atom<string | null>('tile'),
      $messages: $tileMessages
    }

    const wrapper = ({ children }: { children: ReactNode }) => (
      <SessionViewProvider value={view}>{children}</SessionViewProvider>
    )

    renderHook(() => useTranscriptTailPersist(), { wrapper })
    act(() => {
      $tileMessages.set([message('tile-new')])
      vi.advanceTimersByTime(3000)
    })
    const saved = loadTranscriptTail('tile', 'default') ?? loadTranscriptTail('tile')
    expect(saved?.[0].id).toBe('tile-new')
    expect(hasCachedTail('main')).toBe(false)
  })

  it('checkpoints settled rows within a maximum interval during continuous deltas', () => {
    $selectedStoredSessionId.set('streaming')
    renderHook(() => useTranscriptTailPersist())

    act(() => {
      setMessages([message('settled')])

      for (let delta = 0; delta < 12; delta += 1) {
        vi.advanceTimersByTime(500)
        setMessages([message('settled'), { ...message(`delta-${delta}`), pending: true }])
      }
    })

    const saved = loadTranscriptTail('streaming', 'default') ?? loadTranscriptTail('streaming')
    expect(saved?.map(item => item.id)).toEqual(['settled'])
  })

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
