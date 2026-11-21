/**
 * A reader who takes over the viewport while a session is still settling.
 *
 * `cancelRestore` (first wheel / scroll / pointer during the load) used to
 * write `restoreFromBottomRef` — the same slot a "Show earlier" prepend parks
 * its anchor in. Nothing consumes that value for a takeover: every later commit
 * (a streamed row, a render-budget step, a page) re-applied
 * `scrollTop = scrollHeight - fromBottom`, moving the reader who had just
 * scrolled up, and `restorePending` stayed set — one of the gates that switches
 * automatic "show earlier" off for the rest of the session.
 */
import { AssistantRuntimeProvider, type ThreadMessage, useExternalStoreRuntime } from '@assistant-ui/react'
import { act, render } from '@testing-library/react'
import { type ReactNode } from 'react'
import { beforeEach, describe, expect, it } from 'vitest'

import { PaneLifecycleContext, PaneVisibleContext } from '@/components/pane-shell/pane-visibility'
import { saveThreadScrollPosition, threadScrollStorageKey } from '@/store/thread-scroll'

import { stubThreadEnvironment, stubThreadViewportSize } from '../test-utils'

import { TranscriptWindowProvider } from './transcript-window'

import { Thread } from '.'

stubThreadEnvironment()
stubThreadViewportSize()

const CLIENT_H = 600
const TURN_PX = 180
const GROUP_ROOT = '[data-slot="aui_message-group"]'

let extraHeight = 0
// Layout churn: the transcript keeps changing height for the first reads of
// every frame, which is what keeps the settle loop from declaring the load
// stable long enough for the reader to take over mid-restore (a heavy session
// behaves this way for hundreds of ms).
let churnReads = 0

const groupCount = () => globalThis.document.querySelectorAll(GROUP_ROOT).length

function measuredHeight() {
  if (churnReads > 0) {
    churnReads -= 1

    return CLIENT_H + 200 + churnReads * 40 + groupCount() * TURN_PX + extraHeight
  }

  return Math.max(CLIENT_H + 1, groupCount() * TURN_PX + extraHeight)
}

Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
  configurable: true,
  get() {
    return measuredHeight()
  }
})
Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
  configurable: true,
  get() {
    return CLIENT_H
  }
})

beforeEach(() => {
  extraHeight = 0
  churnReads = 0
  window.localStorage.clear()
})

const createdAt = new Date('2026-08-01T00:00:00.000Z')

function turns(startIndex: number, count: number): ThreadMessage[] {
  return Array.from({ length: count }, (_, offset) => {
    const index = startIndex + offset

    return [
      {
        id: `u-${index}`,
        role: 'user',
        content: [{ type: 'text', text: `pergunta ${index}` }],
        attachments: [],
        createdAt,
        metadata: { custom: { rowId: index * 2 } }
      } as ThreadMessage,
      {
        id: `a-${index}`,
        role: 'assistant',
        content: [{ type: 'text', text: `resposta ${index}` }],
        status: { type: 'complete', reason: 'stop' },
        createdAt,
        metadata: {
          unstable_state: null,
          unstable_annotations: [],
          unstable_data: [],
          steps: [],
          custom: { rowId: index * 2 + 1 }
        }
      } as ThreadMessage
    ]
  }).flat()
}

const settle = (ticks = 6) =>
  act(async () => {
    for (let tick = 0; tick < ticks; tick += 1) {
      await new Promise<void>(resolve => window.setTimeout(resolve, 0))
    }
  })

function Frame({ children }: { children: ReactNode }) {
  return (
    <PaneLifecycleContext.Provider value="visible">
      <PaneVisibleContext.Provider value={true}>{children}</PaneVisibleContext.Provider>
    </PaneLifecycleContext.Provider>
  )
}

function Harness({ messages }: { messages: ThreadMessage[] }) {
  const runtime = useExternalStoreRuntime<ThreadMessage>({ isRunning: false, messages, onNew: async () => {} })

  return (
    <Frame>
      <AssistantRuntimeProvider runtime={runtime}>
        <TranscriptWindowProvider value={{ olderAvailable: true, expandWindow: () => {} }}>
          <Thread clampToComposer={false} scrollProfile="default" sessionId="takeover" sessionKey="takeover" />
        </TranscriptWindowProvider>
      </AssistantRuntimeProvider>
    </Frame>
  )
}

describe('list session takeover', () => {
  it('leaves the reader where they took over when content commits later', { timeout: 120000 }, async () => {
    // The session was left parked away from the bottom, so the switch restore
    // loop runs when it opens.
    saveThreadScrollPosition('takeover', { fromBottom: 300, kind: 'offset' }, threadScrollStorageKey('default'))

    churnReads = 40

    const base = turns(0, 12)
    const { container, rerender } = render(<Harness messages={base} />)
    const viewport = container.querySelector('[data-slot="aui_thread-viewport"]') as HTMLElement

    await settle(2)

    // The reader takes over while the transcript is still settling.
    await act(async () => {
      viewport.scrollTop = 1200
      viewport.dispatchEvent(new Event('scroll', { bubbles: false }))
      viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -240, bubbles: true }))
    })

    const tookOver = viewport.scrollTop

    expect(tookOver).toBe(1200)

    // The load finishes and another commit lands (a streamed row and taller
    // content): nothing may re-position the reader who already took over.
    await settle(10)
    churnReads = 0
    extraHeight += 900

    const streamed = {
      id: 'stream-live',
      role: 'user',
      content: [{ type: 'text', text: 'nova mensagem' }],
      attachments: [],
      createdAt,
      metadata: { custom: {} }
    } as ThreadMessage

    act(() => rerender(<Harness messages={[...base, streamed]} />))
    await settle(10)

    expect(viewport.scrollHeight).toBeGreaterThan(0)
    expect(viewport.scrollTop).toBe(tookOver)
  })
})
