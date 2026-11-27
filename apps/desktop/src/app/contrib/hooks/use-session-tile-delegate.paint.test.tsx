import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as HermesModule from '@/hermes'
import { chatMessageText } from '@/lib/chat-messages'
import { readOnlyRuntimeIdFor } from '@/store/read-only-transcript'
import { $activeSessionId, $messages, setSessions } from '@/store/session'
import { SessionOwnerResolutionError } from '@/store/session-owner-resolution'
import { $sessionStates, $sessionTiles, clearAllSessionStates, sessionTileDelegate } from '@/store/session-states'
import { saveTranscriptTail } from '@/store/transcript-tail-cache'
import type { SessionInfo } from '@/types/hermes'

import { clearSingleFlightSessionResumeState } from '../../session/hooks/use-prompt-actions/single-flight-resume'
import { createPersistedDisplayTranscriptProvenance } from '../../session/hooks/use-session-actions/transcript-provenance'
import { useSessionStateCache } from '../../session/hooks/use-session-state-cache'

import { useSessionTileDelegate } from './use-session-tile-delegate'

vi.mock('@/hermes', async importActual => ({
  ...(await importActual<typeof HermesModule>()),
  getLatestSessionMessages: vi.fn(),
  getOlderSessionMessages: vi.fn()
}))
vi.mock('@/store/gateway', async importActual => ({
  ...(await importActual<Record<string, unknown>>()),
  requestGatewayForAgent: vi.fn(),
  requestGatewayForProfile: vi.fn()
}))

const { getLatestSessionMessages, getOlderSessionMessages } = await import('@/hermes')
const { requestGatewayForAgent } = await import('@/store/gateway')

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => (resolve = done))

  return { promise, resolve }
}

const owner = { connectionId: 'synthetic-remote', profile: 'synthetic-profile', targetProfile: 'synthetic-backend' }
const page = (text: string) => ({ session_id: 'paint-session', messages: [{ row_id: 1, role: 'user', content: text }] })

function mountDelegate() {
  const actions = {
    archiveSession: vi.fn(),
    branchLoadedSession: vi.fn(),
    branchStoredSession: vi.fn(),
    executeSlashCommand: vi.fn(),
    removeSession: vi.fn(),
    requestGateway: vi.fn()
  }

  const busyRef = { current: false }
  const setAwaitingResponse = vi.fn()
  const setBusy = vi.fn()
  const setMessages = vi.fn()

  return renderHook(() => {
    const cache = useSessionStateCache({
      activeSessionId: 'foreground-runtime',
      busyRef,
      selectedStoredSessionId: 'foreground-session',
      setAwaitingResponse,
      setBusy,
      setMessages
    })

    useSessionTileDelegate({ ...actions, ...cache })

    return cache
  })
}

function paintedMessages() {
  const runtimeId = $sessionTiles.get().find(tile => tile.storedSessionId === 'paint-session')?.runtimeId

  return runtimeId ? $sessionStates.get()[runtimeId]?.messages ?? [] : []
}

describe('tile transcript paint before runtime attachment', () => {
  beforeEach(() => {
    clearSingleFlightSessionResumeState()
    clearAllSessionStates()
    vi.mocked(getLatestSessionMessages).mockReset()
    vi.mocked(requestGatewayForAgent).mockReset()
    setSessions([{ id: 'paint-session', profile: owner.profile, connection_id: owner.connectionId }] as SessionInfo[])
    $sessionTiles.set([{ storedSessionId: 'paint-session', ownerRoute: owner }] as never)
    $activeSessionId.set('foreground-runtime')
    $messages.set([])
    window.localStorage.clear()
  })

  afterEach(() => {
    act(() => {
      $sessionTiles.set([])
      clearAllSessionStates()
    })
    clearSingleFlightSessionResumeState()
    $activeSessionId.set(null)
    setSessions([])
  })

  it('isolates read-only recovery from an older foreign-owner runtime with the same stored id', async () => {
    const foreignRuntimeId = readOnlyRuntimeIdFor('paint-session')
    const hook = mountDelegate()
    act(() => hook.result.current.updateSessionState(foreignRuntimeId, state => ({
      ...state,
      messages: [{ id: 'foreign', role: 'user', parts: [{ type: 'text', text: 'FOREIGN READ ONLY' }] }],
      transcriptProvenance: createPersistedDisplayTranscriptProvenance({
        storedSessionId: 'paint-session', lineageRootId: null,
        scope: { connectionId: 'foreign-connection', profile: 'foreign-profile' }
      })
    }), 'paint-session'))
    vi.mocked(getLatestSessionMessages).mockResolvedValue(page('OWN READ ONLY') as never)
    vi.mocked(requestGatewayForAgent).mockRejectedValueOnce(
      new SessionOwnerResolutionError('paint-session', 'session.resume')
    )

    let runtimeId: string | undefined
    await act(async () => {
      runtimeId = await sessionTileDelegate()!.resumeTile('paint-session')
    })

    expect(paintedMessages().map(chatMessageText)).toEqual(['OWN READ ONLY'])
    expect(runtimeId).not.toBe(foreignRuntimeId)
    expect($sessionStates.get()[foreignRuntimeId].messages.map(chatMessageText)).toEqual(['FOREIGN READ ONLY'])
  })

  it('publishes resolved REST into the correct pane while session.resume remains pending', async () => {
    const attach = deferred<unknown>()
    const rest = deferred<unknown>()
    vi.mocked(requestGatewayForAgent).mockReturnValueOnce(attach.promise as never)
    vi.mocked(getLatestSessionMessages).mockReturnValueOnce(rest.promise as never)
    const hook = mountDelegate()
    let settled = false
    const opening = sessionTileDelegate()!.resumeTile('paint-session').finally(() => (settled = true))
    await vi.waitFor(() => expect(requestGatewayForAgent).toHaveBeenCalledTimes(1))
    await act(async () => rest.resolve(page('available before attach')))

    expect(settled).toBe(false)
    expect(paintedMessages().map(chatMessageText)).toEqual(['available before attach'])
    expect($activeSessionId.get()).toBe('foreground-runtime')
    expect($messages.get()).toEqual([])
    expect($sessionTiles.get()[0].ownerRoute).toEqual(owner)

    await act(async () => {
      attach.resolve({ session_id: 'attached-runtime', messages: [], running: false })
      await opening
    })
    expect($sessionTiles.get()[0].runtimeId).toBe('attached-runtime')
    expect(hook.result.current.sessionStateByRuntimeIdRef.current.get('attached-runtime')?.messages.map(chatMessageText))
      .toEqual(['available before attach'])
  })

  it('paints the exact durable owner cache without promoting its unconfirmed prefix to REST history', async () => {
    const attach = deferred<unknown>()
    const rest = deferred<unknown>()
    vi.mocked(requestGatewayForAgent).mockReturnValueOnce(attach.promise as never)
    vi.mocked(getLatestSessionMessages).mockReturnValueOnce(rest.promise as never)
    saveTranscriptTail('paint-session', [
      { id: 'obsolete', rowId: 0, role: 'user', parts: [{ type: 'text', text: 'obsolete cached prefix' }] },
      { id: 'shared-a', rowId: 1, role: 'user', parts: [{ type: 'text', text: 'cached prompt' }] },
      { id: 'shared-b', rowId: 2, role: 'assistant', parts: [{ type: 'text', text: 'cached answer' }] }
    ], { connectionId: owner.connectionId, profile: owner.targetProfile })
    mountDelegate()
    const opening = sessionTileDelegate()!.resumeTile('paint-session')
    await act(async () => { await Promise.resolve() })

    expect(paintedMessages().map(chatMessageText)).toEqual([
      'obsolete cached prefix', 'cached prompt', 'cached answer'
    ])
    const displayId = $sessionTiles.get()[0].runtimeId!
    expect($sessionStates.get()[displayId]?.transcriptProvenance).toBeUndefined()

    await act(async () => rest.resolve({
      session_id: 'paint-session',
      messages: [
        { row_id: 1, role: 'user', content: 'current prompt' },
        { row_id: 2, role: 'assistant', content: 'current answer' }
      ]
    }))
    expect(paintedMessages().map(chatMessageText)).toEqual(['current prompt', 'current answer'])
    await act(async () => {
      attach.resolve({ session_id: 'attached-runtime', messages: [], running: false })
      await opening
    })
    expect(paintedMessages().map(chatMessageText)).toEqual(['current prompt', 'current answer'])
  })

  it('drops old REST and attach callbacks after the pane switches owner scope', async () => {
    const oldAttach = deferred<unknown>()
    const oldRest = deferred<unknown>()
    const newAttach = deferred<unknown>()
    const newRest = deferred<unknown>()
    vi.mocked(requestGatewayForAgent).mockReturnValueOnce(oldAttach.promise as never)
      .mockReturnValueOnce(newAttach.promise as never)
    vi.mocked(getLatestSessionMessages).mockReturnValueOnce(oldRest.promise as never)
      .mockReturnValueOnce(newRest.promise as never)
    const hook = mountDelegate()
    const oldOpening = sessionTileDelegate()!.resumeTile('paint-session').catch(() => undefined)
    await vi.waitFor(() => expect(requestGatewayForAgent).toHaveBeenCalledTimes(1))
    const newOwner = { connectionId: 'other-connection', profile: 'other-profile' }
    await act(async () => {
      $sessionTiles.set([{ storedSessionId: 'paint-session', ownerRoute: newOwner }] as never)
    })
    const newOpening = sessionTileDelegate()!.resumeTile('paint-session')
    await vi.waitFor(() => expect(requestGatewayForAgent).toHaveBeenCalledTimes(2))
    await act(async () => newRest.resolve(page('new scope page')))
    const currentTile = $sessionTiles.get()[0]
    await act(async () => oldRest.resolve(page('OLD WRONG SCOPE')))
    expect(paintedMessages().map(chatMessageText)).toEqual(['new scope page'])
    expect($sessionTiles.get()[0]).toEqual(currentTile)
    await act(async () => {
      oldAttach.resolve({ session_id: 'old-runtime', messages: [], running: false })
      await oldOpening
    })
    expect(hook.result.current.sessionStateByRuntimeIdRef.current.has('old-runtime')).toBe(false)
    await act(async () => {
      newAttach.resolve({ session_id: 'new-runtime', messages: [], running: false })
      await newOpening
    })
    expect($sessionTiles.get()[0].runtimeId).toBe('new-runtime')
    expect(paintedMessages().map(chatMessageText)).toEqual(['new scope page'])
  })

  it('revalidates default warm reopens with one shared REST request and no runtime attach', async () => {
    const rest = deferred<unknown>()
    vi.mocked(getLatestSessionMessages).mockReturnValueOnce(rest.promise as never)
    const hook = mountDelegate()
    act(() => {
      hook.result.current.updateSessionState('warm-runtime', state => ({
        ...state,
        messages: [{ id: 'm1', rowId: 1, role: 'user', parts: [{ type: 'text', text: 'old' }] }]
      }), 'paint-session')
      $sessionTiles.set([{ storedSessionId: 'paint-session', runtimeId: 'warm-runtime', ownerRoute: owner }] as never)
    })
    const first = sessionTileDelegate()!.resumeTile('paint-session')
    const second = sessionTileDelegate()!.resumeTile('paint-session')
    await act(async () => { await Promise.resolve() })
    expect(getLatestSessionMessages).toHaveBeenCalledTimes(1)
    expect(paintedMessages().map(chatMessageText)).toEqual(['old'])
    await act(async () => {
      rest.resolve(page('fresh persisted delivery'))
      await Promise.all([first, second])
    })
    expect(paintedMessages().map(chatMessageText)).toEqual(['fresh persisted delivery'])
    expect(requestGatewayForAgent).not.toHaveBeenCalled()
  })

  it('paints the newest warm page before a slow overlap read and preserves live and queued rows', async () => {
    const older = deferred<unknown>()
    vi.mocked(getOlderSessionMessages).mockReturnValueOnce(older.promise as never)
    const hook = mountDelegate()

    const local = [
      { id: 'user-running', role: 'user' as const, pending: true, parts: [{ type: 'text' as const, text: 'live prompt' }] },
      { id: 'assistant-stream-live', role: 'assistant' as const, pending: true, parts: [{ type: 'text' as const, text: 'live stream' }] },
      { id: 'user-queued', role: 'user' as const, pending: true, queued: true, parts: [{ type: 'text' as const, text: 'queued prompt' }] }
    ]

    act(() => {
      hook.result.current.updateSessionState('warm-runtime', state => ({
        ...state, busy: true, awaitingResponse: true, streamId: 'assistant-stream-live', turnLive: true,
        messages: [{ id: 'old', rowId: 1, role: 'user', parts: [{ type: 'text', text: 'old history' }] }, ...local]
      }), 'paint-session')
      $sessionTiles.set([{ storedSessionId: 'paint-session', runtimeId: 'warm-runtime', ownerRoute: owner }] as never)
    })
    vi.mocked(getLatestSessionMessages).mockResolvedValueOnce({
      session_id: 'paint-session',
      messages: [{ row_id: 100, role: 'system', content: 'current newest page' }],
      pagination: { limit: 1, offset: 0, returned: 1, total: 100, order: 'latest', has_more: true }
    } as never)
    const opening = sessionTileDelegate()!.resumeTile('paint-session', { refreshTranscript: true })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(paintedMessages().map(chatMessageText)).toContain('current newest page')
    expect(paintedMessages()).toEqual(expect.arrayContaining(local))
    await act(async () => {
      older.resolve({ session_id: 'paint-session', messages: [{ row_id: 1, role: 'user', content: 'old history' }] })
      await opening
    })
    expect(paintedMessages()).toEqual(expect.arrayContaining(local))
    expect($sessionStates.get()['warm-runtime']).toMatchObject({ busy: true, awaitingResponse: true, streamId: 'assistant-stream-live' })
  })

  it('merges cold REST with stream, queued and pending state received during slow attach', async () => {
    const attach = deferred<unknown>()
    vi.mocked(requestGatewayForAgent).mockReturnValueOnce(attach.promise as never)
    vi.mocked(getLatestSessionMessages).mockResolvedValueOnce(page('persisted history') as never)
    const hook = mountDelegate()
    const opening = sessionTileDelegate()!.resumeTile('paint-session')
    await act(async () => { await Promise.resolve(); await Promise.resolve() })

    const local = [
      { id: 'user-running', role: 'user' as const, pending: true, parts: [{ type: 'text' as const, text: 'live prompt' }] },
      { id: 'assistant-stream-live', role: 'assistant' as const, pending: true, parts: [{ type: 'text' as const, text: 'live stream' }] },
      { id: 'user-queued', role: 'user' as const, pending: true, queued: true, parts: [{ type: 'text' as const, text: 'queued prompt' }] }
    ]

    act(() => hook.result.current.updateSessionState('attached-runtime', state => ({
      ...state, busy: true, turnLive: true, awaitingResponse: true, streamId: 'assistant-stream-live', messages: local
    })))
    await act(async () => {
      attach.resolve({ session_id: 'attached-runtime', messages: [], running: false })
      await opening
    })
    expect(paintedMessages().map(chatMessageText)).toContain('persisted history')
    expect(paintedMessages()).toEqual(expect.arrayContaining(local))
    expect($sessionStates.get()['attached-runtime']).toMatchObject({ busy: true, streamId: 'assistant-stream-live', turnLive: true })
  })

  it('never paints a durable cache belonging to another profile or connection', async () => {
    const attach = deferred<unknown>()
    const rest = deferred<unknown>()
    vi.mocked(requestGatewayForAgent).mockReturnValueOnce(attach.promise as never)
    vi.mocked(getLatestSessionMessages).mockReturnValueOnce(rest.promise as never)
    const foreign = [{ id: 'foreign', role: 'user' as const, parts: [{ type: 'text' as const, text: 'FOREIGN CACHE' }] }]
    saveTranscriptTail('paint-session', foreign, { connectionId: owner.connectionId, profile: 'foreign-profile' })
    saveTranscriptTail('paint-session', foreign, { connectionId: 'foreign-connection', profile: owner.targetProfile })
    saveTranscriptTail('paint-session', foreign)
    mountDelegate()
    const opening = sessionTileDelegate()!.resumeTile('paint-session')
    await act(async () => { await Promise.resolve() })
    expect(paintedMessages()).toEqual([])
    expect(getLatestSessionMessages).toHaveBeenCalledWith('paint-session', {
      connectionId: owner.connectionId, profile: owner.targetProfile
    })
    await act(async () => {
      rest.resolve(page('OWN SCOPE'))
      attach.resolve({ session_id: 'attached-runtime', messages: [], running: false })
      await opening
    })
    expect(paintedMessages().map(chatMessageText)).toEqual(['OWN SCOPE'])
  })

  it('replaces a provisional durable cache with a current empty REST page before attach', async () => {
    const attach = deferred<unknown>()
    const rest = deferred<unknown>()
    vi.mocked(requestGatewayForAgent).mockReturnValueOnce(attach.promise as never)
    vi.mocked(getLatestSessionMessages).mockReturnValueOnce(rest.promise as never)
    saveTranscriptTail('paint-session', [{ id: 'old', role: 'user', parts: [{ type: 'text', text: 'obsolete' }] }], {
      connectionId: owner.connectionId, profile: owner.targetProfile
    })
    mountDelegate()
    const opening = sessionTileDelegate()!.resumeTile('paint-session')
    await act(async () => { await Promise.resolve() })
    expect(paintedMessages().map(chatMessageText)).toEqual(['obsolete'])
    await act(async () => rest.resolve({ session_id: 'paint-session', messages: [] }))
    expect(paintedMessages()).toEqual([])
    await act(async () => {
      attach.resolve({ session_id: 'attached-runtime', messages: [], running: false })
      await opening
    })
  })

  it('paints a retained warm runtime before its reopen revalidation resolves', async () => {
    const rest = deferred<unknown>()
    vi.mocked(getLatestSessionMessages).mockReturnValueOnce(rest.promise as never)
    const hook = mountDelegate()
    act(() => hook.result.current.updateSessionState('warm-runtime', state => ({
      ...state, messages: [{ id: 'warm', role: 'user', parts: [{ type: 'text', text: 'warm retained paint' }] }]
    }), 'paint-session'))
    const opening = sessionTileDelegate()!.resumeTile('paint-session')
    await act(async () => { await Promise.resolve() })
    expect(paintedMessages().map(chatMessageText)).toEqual(['warm retained paint'])
    await act(async () => {
      rest.resolve(page('revalidated paint'))
      await opening
    })
    expect(paintedMessages().map(chatMessageText)).toEqual(['revalidated paint'])
  })

  it('does not overwrite a newer same-owner runtime binding with an old first-page callback', async () => {
    const attach = deferred<unknown>()
    const rest = deferred<unknown>()
    vi.mocked(requestGatewayForAgent).mockReturnValueOnce(attach.promise as never)
    vi.mocked(getLatestSessionMessages).mockReturnValueOnce(rest.promise as never)
    const hook = mountDelegate()
    const opening = sessionTileDelegate()!.resumeTile('paint-session')
    await vi.waitFor(() => expect(requestGatewayForAgent).toHaveBeenCalledTimes(1))
    act(() => {
      hook.result.current.updateSessionState('newer-runtime', state => ({
        ...state, messages: [{ id: 'new', role: 'user', parts: [{ type: 'text', text: 'newer runtime paint' }] }]
      }), 'paint-session')
      $sessionTiles.set([{ storedSessionId: 'paint-session', ownerRoute: owner, runtimeId: 'newer-runtime' }] as never)
    })
    await act(async () => rest.resolve(page('OLD CALLBACK')))
    expect($sessionTiles.get()[0].runtimeId).toBe('newer-runtime')
    expect(paintedMessages().map(chatMessageText)).toEqual(['newer runtime paint'])
    await act(async () => {
      attach.resolve({ session_id: 'older-runtime', messages: [], running: false })
      await opening
    })
    expect(hook.result.current.sessionStateByRuntimeIdRef.current.has('older-runtime')).toBe(false)
  })

  it('releases the display binding on attach failure so the pane can retry a real resume', async () => {
    const attach = deferred<unknown>()
    vi.mocked(requestGatewayForAgent).mockReturnValueOnce(attach.promise as never)
    vi.mocked(getLatestSessionMessages).mockResolvedValueOnce(page('display before failed attach') as never)
    mountDelegate()
    const opening = sessionTileDelegate()!.resumeTile('paint-session').catch(error => error)
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(paintedMessages().map(chatMessageText)).toEqual(['display before failed attach'])
    await act(async () => {
      // Resolve with an invalid attach response to exercise a real failure.
      attach.resolve({ messages: [] })
      await opening
    })
    expect($sessionTiles.get()[0].runtimeId).toBeUndefined()
    expect(Object.keys($sessionStates.get()).filter(id => id.startsWith('read-only:'))).toEqual([])
  })

  it.each([
    { description: 'another profile', scope: { connectionId: owner.connectionId, profile: 'foreign-profile' } },
    { description: 'another connection', scope: { connectionId: 'foreign-connection', profile: owner.targetProfile } },
    { description: 'another lineage', scope: { connectionId: owner.connectionId, profile: owner.targetProfile }, lineageRootId: 'foreign-root' },
    { description: 'another profile with refresh disabled', scope: { connectionId: owner.connectionId, profile: 'foreign-profile' }, refreshTranscript: false }
  ])('does not reuse a warm transcript whose provenance belongs to $description', async ({ scope, lineageRootId, refreshTranscript }) => {
    const attach = deferred<unknown>()
    const rest = deferred<unknown>()
    vi.mocked(requestGatewayForAgent).mockReturnValueOnce(attach.promise as never)
    vi.mocked(getLatestSessionMessages).mockReturnValueOnce(rest.promise as never)
    const hook = mountDelegate()
    act(() => hook.result.current.updateSessionState('foreign-runtime', state => ({
      ...state,
      busy: true,
      turnLive: true,
      streamId: 'foreign-stream',
      messages: [
        { id: 'foreign-prefix', rowId: 0, role: 'user', parts: [{ type: 'text', text: 'FOREIGN WARM PREFIX' }] },
        { id: 'foreign', rowId: 1, role: 'user', parts: [{ type: 'text', text: 'FOREIGN WARM STATE' }] }
      ],
      transcriptProvenance: createPersistedDisplayTranscriptProvenance({
        storedSessionId: 'paint-session', lineageRootId: lineageRootId ?? null, scope
      })
    }), 'paint-session'))
    const foreignState = hook.result.current.sessionStateByRuntimeIdRef.current.get('foreign-runtime')
    const opening = sessionTileDelegate()!.resumeTile('paint-session', { refreshTranscript })
    await act(async () => { await Promise.resolve() })
    expect(paintedMessages()).toEqual([])
    await act(async () => rest.resolve(page('OWN PROFILE PAGE')))
    expect(paintedMessages().map(chatMessageText)).toEqual(['OWN PROFILE PAGE'])
    await act(async () => {
      attach.resolve({ session_id: 'own-runtime', messages: [], running: false })
      await opening
    })
    expect(paintedMessages().map(chatMessageText)).toEqual(['OWN PROFILE PAGE'])
    expect($sessionStates.get()['own-runtime'].transcriptProvenance).toMatchObject({
      connectionId: owner.connectionId, profile: owner.targetProfile, storedSessionId: 'paint-session'
    })
    expect(hook.result.current.sessionStateByRuntimeIdRef.current.get('foreign-runtime')).toBe(foreignState)
    expect($sessionStates.get()['foreign-runtime']).toBe(foreignState)
    expect(hook.result.current.runtimeIdByStoredSessionIdRef.current.get('paint-session')).toBe('own-runtime')
  })

  it('does not overwrite a foreign live runtime when attach returns its bare id', async () => {
    const attach = deferred<unknown>()
    vi.mocked(requestGatewayForAgent).mockReturnValueOnce(attach.promise as never)
    vi.mocked(getLatestSessionMessages).mockResolvedValueOnce(page('OWN SCOPE') as never)
    const hook = mountDelegate()
    act(() => {
      hook.result.current.updateSessionState('shared-runtime', state => ({
        ...state,
        busy: true,
        turnLive: true,
        messages: [{ id: 'foreign', role: 'user', parts: [{ type: 'text', text: 'FOREIGN LIVE TURN' }] }],
        transcriptProvenance: createPersistedDisplayTranscriptProvenance({
          storedSessionId: 'paint-session', lineageRootId: null,
          scope: { connectionId: 'foreign-connection', profile: owner.targetProfile }
        })
      }), 'paint-session')
      $sessionTiles.set([{ storedSessionId: 'paint-session', runtimeId: 'shared-runtime', ownerRoute: owner }] as never)
    })
    const foreign = hook.result.current.sessionStateByRuntimeIdRef.current.get('shared-runtime')
    const opening = sessionTileDelegate()!.resumeTile('paint-session').catch(error => error)
    await vi.waitFor(() => expect(paintedMessages().map(chatMessageText)).toEqual(['OWN SCOPE']))
    await act(async () => attach.resolve({ session_id: 'shared-runtime', messages: [], running: false }))
    expect(await opening).toMatchObject({ message: 'resume returned a runtime owned by another transcript scope' })
    expect(hook.result.current.sessionStateByRuntimeIdRef.current.get('shared-runtime')).toBe(foreign)
    expect($sessionStates.get()['shared-runtime']).toBe(foreign)
    expect(hook.result.current.runtimeIdByStoredSessionIdRef.current.has('paint-session')).toBe(false)
    expect($sessionTiles.get()[0].runtimeId).toBeUndefined()
  })

  it('uses the exact owner row for lineage when another connection lists the same stored id', async () => {
    const rest = deferred<unknown>()
    vi.mocked(getLatestSessionMessages).mockReturnValueOnce(rest.promise as never)
    setSessions([
      { id: 'paint-session', connection_id: 'foreign-connection', profile: owner.profile, _lineage_root_id: 'foreign-root' },
      { id: 'paint-session', connection_id: owner.connectionId, profile: owner.profile, _lineage_root_id: 'own-root' }
    ] as SessionInfo[])
    const hook = mountDelegate()
    act(() => hook.result.current.updateSessionState('own-runtime', state => ({
      ...state,
      messages: [{ id: 'own', rowId: 1, role: 'user', parts: [{ type: 'text', text: 'OWN WARM PAGE' }] }],
      transcriptProvenance: createPersistedDisplayTranscriptProvenance({
        storedSessionId: 'paint-session', lineageRootId: 'own-root',
        scope: { connectionId: owner.connectionId, profile: owner.targetProfile }
      })
    }), 'paint-session'))
    const opening = sessionTileDelegate()!.resumeTile('paint-session')
    await act(async () => { await Promise.resolve() })
    expect(paintedMessages().map(chatMessageText)).toEqual(['OWN WARM PAGE'])
    await act(async () => {
      rest.resolve(page('OWN REVALIDATED PAGE'))
      await opening
    })
    expect(requestGatewayForAgent).not.toHaveBeenCalled()
    expect($sessionStates.get()['own-runtime'].transcriptProvenance?.lineageRootId).toBe('own-root')
  })

  it('never promotes a provisional display runtime into the warm resume baseline', async () => {
    const attach = deferred<unknown>()
    vi.mocked(requestGatewayForAgent).mockReturnValueOnce(attach.promise as never)
    vi.mocked(getLatestSessionMessages).mockResolvedValueOnce(page('CURRENT OWN PAGE') as never)
    const hook = mountDelegate()
    act(() => hook.result.current.updateSessionState('read-only:provisional-display', state => ({
      ...state,
      messages: [
        { id: 'obsolete', rowId: 0, role: 'user', parts: [{ type: 'text', text: 'UNCONFIRMED PREFIX' }] },
        { id: 'overlap', rowId: 1, role: 'user', parts: [{ type: 'text', text: 'UNCONFIRMED PAGE' }] }
      ]
    }), 'paint-session'))
    const opening = sessionTileDelegate()!.resumeTile('paint-session')
    await vi.waitFor(() => expect(paintedMessages().map(chatMessageText)).toEqual(['CURRENT OWN PAGE']))
    await act(async () => {
      attach.resolve({ session_id: 'own-runtime', messages: [], running: false })
      await opening
    })
    expect(paintedMessages().map(chatMessageText)).toEqual(['CURRENT OWN PAGE'])
    expect($sessionTiles.get()[0].runtimeId).toBe('own-runtime')
  })
})
