import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useRouteTranscriptPaint } from '@/app/chat/route-transcript-paint'
import { useTranscriptTailPersist } from '@/app/chat/transcript-tail-persist'
import { sessionRoute } from '@/app/routes'
import { getLatestSessionMessages, getOlderSessionMessages, type SessionInfo } from '@/hermes'
import { type ChatMessage, toChatMessages } from '@/lib/chat-messages'
import { createClientSessionState } from '@/lib/chat-runtime'
import { ensureGatewayProfile } from '@/store/profile'
import {
  $messages, _resetSessionOwnerHintsForTests, setActiveSessionId, setConnection, setMessages,
  setSelectedStoredSessionId, setSessions
} from '@/store/session'
import { clearAllSessionStates } from '@/store/session-states'
import { clearTranscriptTails, loadTranscriptTail, saveTranscriptTail, transcriptTailRevision } from '@/store/transcript-tail-cache'
import type { SessionMessagesResponse } from '@/types/hermes'

import { deferred } from '../../../test/deferred'

import { useSessionActions } from './use-session-actions'
import * as sessionActionUtils from './use-session-actions/utils'
import { useSessionStateCache } from './use-session-state-cache'

const { routedRequest } = vi.hoisted(() => ({ routedRequest: vi.fn() }))
vi.mock('@/store/gateway', async original => ({
  ...(await original<Record<string, unknown>>()),
  requestGatewayForProfile: (_profile: string, ...args: unknown[]) => routedRequest(...args)
}))
vi.mock('react-router', async original => ({
  ...(await original<Record<string, unknown>>()),
  useLocation: () => ({ pathname: sessionRoute('painted-session') })
}))
vi.mock('@/hermes', async original => ({
  ...(await original<Record<string, unknown>>()),
  getLatestSessionMessages: vi.fn(), getOlderSessionMessages: vi.fn()
}))
vi.mock('@/store/profile', async original => ({
  ...(await original<Record<string, unknown>>()), ensureGatewayProfile: vi.fn()
}))

const row = {
  id: 'painted-session', profile: 'default', source: 'desktop', title: 'synthetic',
  message_count: 120, started_at: 1, last_active: 1
} as SessionInfo

const page = (from: number, count: number): SessionMessagesResponse => ({
  session_id: row.id,
  messages: Array.from({ length: count }, (_, index) => ({
    id: from + index, role: (from + index) % 2 ? 'user' : 'assistant',
    content: `synthetic row ${from + index}`, timestamp: from + index
  }))
}) as SessionMessagesResponse

const resumed = {
  session_id: 'runtime-painted', resumed: row.id, session_key: row.id,
  messages: [], messages_omitted: true, message_count: 120, running: false, info: {}
}

function useHarness(routePaint: boolean, requestGateway: Parameters<typeof useSessionActions>[0]['requestGateway']) {
  routedRequest.mockImplementation(requestGateway)
  const busyRef = useRef(false)

  const cache = useSessionStateCache({
    activeSessionId: null, busyRef, selectedStoredSessionId: null,
    setAwaitingResponse: vi.fn(), setBusy: vi.fn(), setMessages
  })

  const actions = useSessionActions({
    ...cache, activeSessionId: null, busyRef, creatingSessionRef: useRef(false),
    getRouteToken: () => `${sessionRoute(row.id)}::`,
    getRoutedStoredSessionId: () => row.id, navigate: vi.fn(),
    requestGateway, routedSessionId: row.id, selectedStoredSessionId: null
  })

  useRouteTranscriptPaint({ enabled: routePaint, routedSessionId: row.id, transcriptEmpty: true })

  return { ...actions, seedWarm: (state: ReturnType<typeof createClientSessionState>) => {
    cache.updateSessionState('runtime-warm', () => state, row.id)
  } }
}

beforeEach(() => {
  _resetSessionOwnerHintsForTests()
  clearAllSessionStates()
  clearTranscriptTails()
  setConnection(null)
  setActiveSessionId(null)
  setSelectedStoredSessionId(null)
  setMessages([])
  setSessions([row])
  vi.mocked(ensureGatewayProfile).mockReset().mockResolvedValue(undefined)
  vi.mocked(getLatestSessionMessages).mockReset()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  clearAllSessionStates()
  clearTranscriptTails()
  setSelectedStoredSessionId(null)
  setActiveSessionId(null)
  setMessages([])
  setSessions([])
})

describe('opening transcript authority', () => {
  it.each(['durable', 'warm'] as const)('replaces grouped provisional failures from %s before gateway attach without certifying them as fresh', async source => {
    const resolvedRow = { ...row, profile: 'resolved-owner', last_active: 2, message_count: 3 }

    const failures: ChatMessage[] = ['foreign-f1', 'foreign-f2'].map(id => ({
      id, role: 'assistant', parts: [], error: 'Synthetic failure',
      errorSurface: { layer: 'provider', code: 'rate_limit', retryable: true, provider: 'synthetic', model: 'synthetic' }
    }))

    const owned: ChatMessage[] = [{ id: 'b-cache', role: 'assistant', parts: [{ type: 'text', text: 'RESOLVED OWNER' }] }]
    saveTranscriptTail(row.id, failures, 'default', { revision: 'old-a' })
    saveTranscriptTail(row.id, owned, resolvedRow.profile, { revision: 'old-b' })
    vi.spyOn(sessionActionUtils, 'resolveStoredSession').mockImplementationOnce(async () => {
      setSessions([resolvedRow])

      return resolvedRow
    })
    const gateway = deferred<void>()
    vi.mocked(ensureGatewayProfile).mockReturnValue(gateway.promise)
    vi.mocked(getLatestSessionMessages).mockResolvedValue(page(1, 3))
    const requestGateway = vi.fn().mockResolvedValue(resumed)

    const { result, unmount } = renderHook(() => {
      const actions = useHarness(false, requestGateway)
      useTranscriptTailPersist()

      return actions
    })

    if (source === 'warm') {
      act(() => result.current.seedWarm({
        ...createClientSessionState(row.id, failures),
        transcriptProvenance: {
          connectionId: '', coverage: 'latest-page', lineageRootId: null,
          profile: 'default', source: 'persisted-display', storedSessionId: row.id
        }
      }))
    }

    let pending!: Promise<unknown>
    act(() => { pending = result.current.resumeSession(row.id, true) })
    await waitFor(() => expect(ensureGatewayProfile).toHaveBeenCalled())
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 2700)) })
    const whileAttaching = $messages.get().map(message => message.id)
    const oldRevisionSurvived = loadTranscriptTail(row.id, resolvedRow.profile, 'old-b')?.[0].id === 'b-cache'
    const provisionalWasNotCertified = loadTranscriptTail(row.id, resolvedRow.profile, transcriptTailRevision(resolvedRow)) === null
    await act(async () => { gateway.resolve(); await pending })
    unmount()

    expect(whileAttaching).toEqual(['b-cache'])
    expect(oldRevisionSurvived).toBe(true)
    expect(provisionalWasNotCertified).toBe(true)
    expect(JSON.stringify($messages.get())).not.toContain('foreign-f')
  })

  it('keeps the route REST paint continuously visible when the cold resume reaches its own read', async () => {
    const gateway = deferred<void>()
    const routeRead = deferred<SessionMessagesResponse>()
    const resumeRead = deferred<SessionMessagesResponse>()
    const attach = deferred<typeof resumed>()
    vi.mocked(ensureGatewayProfile).mockReturnValue(gateway.promise)
    vi.mocked(getLatestSessionMessages).mockReturnValueOnce(routeRead.promise).mockReturnValue(resumeRead.promise)
    const requestGateway = vi.fn().mockReturnValue(attach.promise)
    const { result } = renderHook(() => useHarness(true, requestGateway))
    let pending!: Promise<unknown>
    act(() => { pending = result.current.resumeSession(row.id, true) })
    await waitFor(() => expect(ensureGatewayProfile).toHaveBeenCalled())
    await act(async () => { routeRead.resolve(page(1, 3)); await routeRead.promise })
    await waitFor(() => expect($messages.get()).toHaveLength(3))
    const lengths: number[] = []
    const stop = $messages.listen(messages => lengths.push(messages.length))
    await act(async () => { gateway.resolve(); await gateway.promise })
    await waitFor(() => expect(requestGateway).toHaveBeenCalled())
    stop()
    const emptied = lengths.includes(0)
    expect(getLatestSessionMessages).toHaveBeenCalledTimes(1)
    await act(async () => { attach.resolve({ ...resumed, message_count: 4 }) })
    await waitFor(() => expect(getLatestSessionMessages).toHaveBeenCalledTimes(2))
    await act(async () => { resumeRead.resolve(page(1, 4)); await pending })
    expect(emptied).toBe(false)
    expect(JSON.stringify($messages.get())).toContain('synthetic row 4')
  })

  it('paints a warm reopen latest page without waiting for missing older overlap', async () => {
    const older = deferred<SessionMessagesResponse>()
    vi.mocked(getOlderSessionMessages).mockReturnValue(older.promise)
    const latest = page(501, 120)
    latest.pagination = { limit: 120, offset: 0, order: 'latest', returned: 120 }
    vi.mocked(getLatestSessionMessages).mockResolvedValue(latest)
    const requestGateway = vi.fn().mockResolvedValue({ ...resumed, session_id: 'runtime-warm' })
    const { result } = renderHook(() => useHarness(false, requestGateway))
    const state = createClientSessionState(row.id)
    state.messages = toChatMessages(page(1, 3).messages)
    state.transcriptProvenance = {
      connectionId: '', coverage: 'latest-page', lineageRootId: null,
      profile: 'default', source: 'persisted-display', storedSessionId: row.id
    }
    act(() => result.current.seedWarm(state))
    let pending!: Promise<unknown>
    act(() => { pending = result.current.resumeSession(row.id, true) })
    await waitFor(() => expect(getLatestSessionMessages).toHaveBeenCalled())
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    const latestAlreadyVisible = JSON.stringify($messages.get()).includes('synthetic row 620')
    await act(async () => { older.resolve(page(1, 0)); await pending })
    expect(latestAlreadyVisible).toBe(true)
    expect(getOlderSessionMessages).not.toHaveBeenCalled()
  })

  it('never paints a warm transcript whose explicit provenance belongs to another profile', async () => {
    const gateway = deferred<void>()
    vi.mocked(ensureGatewayProfile).mockReturnValue(gateway.promise)
    vi.mocked(getLatestSessionMessages).mockResolvedValue(page(1, 3))
    const requestGateway = vi.fn().mockResolvedValue(resumed)
    const { result } = renderHook(() => useHarness(false, requestGateway))
    const state = createClientSessionState(row.id)
    state.messages = [{ id: 'foreign-private', role: 'assistant', parts: [{ type: 'text', text: 'OTHER-PROFILE' }] }]
    state.transcriptProvenance = {
      connectionId: '', coverage: 'latest-page', lineageRootId: null,
      profile: 'another-profile', source: 'persisted-display', storedSessionId: row.id
    }
    act(() => result.current.seedWarm(state))
    let pending!: Promise<unknown>
    act(() => { pending = result.current.resumeSession(row.id, true) })
    const leaked = JSON.stringify($messages.get()).includes('OTHER-PROFILE')
    await act(async () => { gateway.resolve(); await pending })
    expect(leaked).toBe(false)
    expect(JSON.stringify($messages.get())).not.toContain('OTHER-PROFILE')
  })

  it('never restores rows removed by rewind merely because half of a provisional cache overlaps', async () => {
    saveTranscriptTail(row.id, toChatMessages(page(101, 40).messages), 'default')
    const read = deferred<SessionMessagesResponse>()
    vi.mocked(getLatestSessionMessages).mockReturnValue(read.promise)
    const requestGateway = vi.fn().mockResolvedValue(resumed)
    const { result } = renderHook(() => useHarness(false, requestGateway))
    let pending!: Promise<unknown>
    act(() => { pending = result.current.resumeSession(row.id, true) })
    await waitFor(() => expect($messages.get().at(-1)?.rowId).toBe(140))
    const authoritative = page(101, 21)
    // A newly exposed opening row precedes the 20 retained rows. The same
    // display indices make exactly half the cached ids overlap, while the
    // authoritative tail ends at 121 after rewind.
    authoritative.messages[0] = page(1, 1).messages[0]
    await act(async () => { read.resolve(authoritative); await pending })
    expect($messages.get().at(-1)?.rowId).toBe(121)
    expect($messages.get().some(message => (message.rowId ?? 0) > 121)).toBe(false)
  })
})
