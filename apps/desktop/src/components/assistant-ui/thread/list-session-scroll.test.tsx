import { AssistantRuntimeProvider, type ThreadMessage, useExternalStoreRuntime } from '@assistant-ui/react'
import { act, render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { PaneLifecycleContext, PaneVisibleContext } from '@/components/pane-shell/pane-visibility'
import { rescopeConnectionScopedStores } from '@/lib/connection-scoped'
import { keybindAction } from '@/lib/keybinds/actions'
import { setActiveProfile } from '@/store/profile'
import {
  getThreadScrollPosition,
  notifyThreadEditClose,
  notifyThreadEditOpen,
  requestScrollToBottom,
  requestThreadPageScroll,
  saveThreadScrollPosition,
  threadScrollStorageKey
} from '@/store/thread-scroll'

import { stubThreadEnvironment, stubThreadViewportSize } from '../test-utils'

import { SESSION_SWITCHING_ATTRIBUTE } from './session-switching'
import { TIMELINE_REVEAL_EVENT } from './timeline-data'
import { TranscriptWindowProvider, type TranscriptWindowValue } from './transcript-window'

import { Thread } from '.'

// Keep jsdom's actual frame scheduler before the shared helper replaces it.
const realRequestAnimationFrame = window.requestAnimationFrame.bind(window)
const realCancelAnimationFrame = window.cancelAnimationFrame.bind(window)

stubThreadEnvironment()
stubThreadViewportSize()

const SCROLL_H = 5000
const CLIENT_H = 600
let scrollHeightValue = SCROLL_H

Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
  configurable: true,
  get() {
    return scrollHeightValue
  }
})
Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
  configurable: true,
  get() {
    return CLIENT_H
  }
})

beforeEach(() => {
  scrollHeightValue = SCROLL_H
  window.localStorage.clear()
  setActiveProfile('default')
  rescopeConnectionScopedStores(null)
})

const VIEWPORT_SLOT = 'aui_thread-viewport'

function viewportEl(container: HTMLElement): HTMLElement {
  const el = container.querySelector(`[data-slot="${VIEWPORT_SLOT}"]`) as HTMLElement | null
  expect(el).toBeTruthy()

  return el!
}

async function settleScroll(ticks = 3) {
  await act(async () => {
    for (let tick = 0; tick < ticks; tick += 1) {
      await new Promise<void>(resolve => window.setTimeout(resolve, 0))
    }
  })
}

function restoreRealAnimationFrames() {
  const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(realRequestAnimationFrame)
  const cancel = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(realCancelAnimationFrame)

  return () => {
    cancel.mockRestore()
    raf.mockRestore()
  }
}

async function animationFrames(count: number) {
  await act(async () => {
    for (let frame = 0; frame < count; frame += 1) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    }
  })
}

function readAtOffset(viewport: HTMLElement, fromBottom: number) {
  act(() => {
    viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -160, bubbles: true }))
    viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight - fromBottom
    viewport.dispatchEvent(new Event('scroll'))
  })
}

function continuityPane(props: ScrollHarnessProps, visible: boolean) {
  return (
    <PaneVisibleContext.Provider value={visible}>
      <PaneLifecycleContext.Provider value={visible ? 'visible' : 'hot-hidden'}>
        <ScrollHarness {...props} />
      </PaneLifecycleContext.Provider>
    </PaneVisibleContext.Provider>
  )
}

// Offset restoration is continuity in one mounted conversation, never opening
// a saved conversation. Choose a real reading position, then shrink the hidden
// layout before reveal so clamped/backfill cases still exercise their contract.
async function renderReadingContinuity(props: ScrollHarnessProps, fromBottom: number) {
  const revealHeight = scrollHeightValue
  scrollHeightValue = Math.max(revealHeight, fromBottom + CLIENT_H + 1000)
  const initial = { ...props, messages: sessionMessages(props.sessionKey ?? 'continuity') }
  const mounted = render(continuityPane(initial, true))
  await settleScroll(10)
  readAtOffset(viewportEl(mounted.container), fromBottom)
  await settleScroll(3)
  mounted.rerender(continuityPane(initial, false))
  scrollHeightValue = revealHeight
  mounted.rerender(continuityPane(props, true))

  return {
    ...mounted,
    rerenderProps(next: ScrollHarnessProps) {
      mounted.rerender(continuityPane(next, true))
    }
  }
}

function controlContentResizes() {
  const previousObserver = globalThis.ResizeObserver
  const observers = new Set<{ callback: ResizeObserverCallback; targets: Set<Element> }>()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      targets = new Set<Element>()
      constructor(public callback: ResizeObserverCallback) {
        observers.add(this)
      }
      observe(target: Element) {
        this.targets.add(target)
      }
      unobserve(target: Element) {
        this.targets.delete(target)
      }
      disconnect() {
        this.targets.clear()
      }
    }
  )

  return {
    deliver() {
      for (const observer of observers) {
        const targets = [...observer.targets].filter(el => el.getAttribute('data-slot') === 'aui_thread-content')

        if (targets.length) {
          observer.callback(
            targets.map(target => ({ target, contentRect: { height: scrollHeightValue } })) as ResizeObserverEntry[],
            observer as unknown as ResizeObserver
          )
        }
      }
    },
    restore() {
      vi.stubGlobal('ResizeObserver', previousObserver)
    }
  }
}

const createdAt = new Date('2026-08-01T00:00:00.000Z')

function sessionMessages(key: string, turns = 1): ThreadMessage[] {
  return Array.from({ length: turns }, (_, index) => [
    {
      id: `u-${key}-${index}`,
      role: 'user',
      content: [{ type: 'text', text: `message ${index} in ${key}` }],
      attachments: [],
      createdAt,
      metadata: { custom: {} }
    } as ThreadMessage,
    {
      id: `a-${key}-${index}`,
      role: 'assistant',
      content: [{ type: 'text', text: `response ${index} in ${key}` }],
      status: { type: 'complete', reason: 'stop' },
      createdAt,
      metadata: { unstable_state: null, unstable_annotations: [], unstable_data: [], steps: [], custom: {} }
    } as ThreadMessage
  ]).flat()
}

interface ScrollHarnessProps {
  isRunning?: boolean
  messages: ThreadMessage[]
  sessionKey: string | null
  scrollProfile?: string
  sessionId?: string | null
  clampToComposer?: boolean
  window?: TranscriptWindowValue
}

function ScrollHarness({
  isRunning = false,
  messages,
  sessionKey,
  scrollProfile,
  sessionId,
  window,
  clampToComposer
}: ScrollHarnessProps) {
  const runtime = useExternalStoreRuntime<ThreadMessage>({
    isRunning,
    messages,
    onNew: async () => {}
  })

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <TranscriptWindowProvider value={window ?? { olderAvailable: false, expandWindow: () => {} }}>
        <Thread
          clampToComposer={clampToComposer}
          scrollProfile={scrollProfile}
          sessionId={sessionId}
          sessionKey={sessionKey}
        />
      </TranscriptWindowProvider>
    </AssistantRuntimeProvider>
  )
}

describe('streaming input scroll ownership with real animation frames', () => {
  it.each(['control', 'wheel-down', 'wheel-no-op', 'pointerdown', 'keydown', 'page-down'] as const)(
    'keeps following after %s at bottom without a native scroll event', async input => {
      const restoreFrames = restoreRealAnimationFrames()
      const resize = controlContentResizes()
      const mounted = render(<ScrollHarness isRunning messages={sessionMessages('follow')} sessionKey="follow" />)

      try {
        await animationFrames(4)
        const vp = viewportEl(mounted.container)
        expect(vp.scrollTop).toBe(SCROLL_H - CLIENT_H)
        act(() => {
          if (input === 'wheel-down' || input === 'wheel-no-op') {
            vp.dispatchEvent(new WheelEvent('wheel', { deltaY: input === 'wheel-down' ? 120 : 0, bubbles: true }))
          } else if (input === 'pointerdown') {
            vp.dispatchEvent(new Event('pointerdown', { bubbles: true }))
          } else if (input === 'keydown') {
            vp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', bubbles: true }))
          } else if (input === 'page-down') {
            requestThreadPageScroll(1, 'follow')
          }
        })
        act(() => {
          scrollHeightValue += 1200
          resize.deliver()
        })
        // No native scroll is manufactured to rescue a lock escaped at bottom.
        const immediateTop = vp.scrollTop
        await animationFrames(24)
        expect(vp.scrollTop).toBe(scrollHeightValue - CLIENT_H)
        expect(immediateTop).toBe(scrollHeightValue - CLIENT_H)
        act(() => {
          scrollHeightValue += 800
          resize.deliver()
        })
        await animationFrames(4)
        expect(vp.scrollTop).toBe(scrollHeightValue - CLIENT_H)
      } finally {
        mounted.unmount()
        resize.restore()
        restoreFrames()
      }
    }
  )

  it.each(['wheel-down', 'pointerdown', 'keydown'] as const)(
    'honors %s takeover away from bottom before a native scroll event', async input => {
      const restoreFrames = restoreRealAnimationFrames()
      const resize = controlContentResizes()
      const mounted = render(<ScrollHarness isRunning messages={sessionMessages('reader')} sessionKey="reader" />)

      try {
        await animationFrames(4)
        const vp = viewportEl(mounted.container)
        expect(vp.scrollTop).toBe(SCROLL_H - CLIENT_H)
        const readingTop = SCROLL_H - CLIENT_H - 600
        act(() => {
          vp.scrollTop = readingTop

          if (input === 'wheel-down') {
            vp.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true }))
          } else if (input === 'pointerdown') {
            vp.dispatchEvent(new Event('pointerdown', { bubbles: true }))
          } else {
            vp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', bubbles: true }))
          }

          scrollHeightValue += 1200
          resize.deliver()
        })
        expect(vp.scrollTop).toBe(readingTop)
        await animationFrames(24)
        expect(vp.scrollTop).toBe(readingTop)
      } finally {
        mounted.unmount()
        resize.restore()
        restoreFrames()
      }
    }
  )
})

describe('list session-scroll restore', () => {
  it.each(['page-up', 'page-up-key', 'timeline', 'wheel', 'pointer', 'edit'] as const)(
    'honors explicit %s takeover before a scroll event can report reading', async input => {
      const resize = controlContentResizes()
      const mounted = render(<ScrollHarness messages={sessionMessages('intent')} sessionKey="intent" />)

      try {
        await settleScroll(10)
        const vp = viewportEl(mounted.container)
        const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(() => 0)

        try {
          act(() => {
            if (input === 'page-up') {
              requestThreadPageScroll(-1, 'intent')
            } else if (input === 'page-up-key') {
              vp.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }))
            } else if (input === 'timeline') {
              vp.dispatchEvent(new CustomEvent(TIMELINE_REVEAL_EVENT, {
                detail: { id: 'u-intent-0', signal: new AbortController().signal, complete: vi.fn() }
              }))
            } else if (input === 'edit') {
              notifyThreadEditOpen()
              notifyThreadEditClose()
            } else {
              if (input === 'pointer') {
                // A scrollbar/rail interaction already away from bottom is a
                // takeover; merely pressing a pointer at bottom is not.
                vp.scrollTop = SCROLL_H - CLIENT_H - 600
              }

              vp.dispatchEvent(input === 'wheel'
                ? new WheelEvent('wheel', { deltaY: -120, bubbles: true })
                : new Event('pointerdown'))
            }
          })
          const readingTop = vp.scrollTop

          if (input === 'pointer') {
            expect(readingTop).toBe(SCROLL_H - CLIENT_H - 600)
          }

          act(() => {
            scrollHeightValue += 1200
            resize.deliver()
          })
          expect(vp.scrollTop).toBe(readingTop)
        } finally {
          raf.mockRestore()
        }
      } finally {
        mounted.unmount()
        resize.restore()
      }
    }
  )

  it.each(['page-up', 'timeline'] as const)('honors %s during the first opening frame', async input => {
    const frames = new Map<number, FrameRequestCallback>()
    let frameId = 0

    const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => {
      frames.set(++frameId, callback)

      return frameId
    })

    const cancel = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id) })
    const resize = controlContentResizes()
    const mounted = render(<ScrollHarness messages={sessionMessages('opening')} sessionKey="opening" />)

    try {
      const vp = viewportEl(mounted.container)
      expect(vp.scrollTop).toBe(SCROLL_H - CLIENT_H)
      act(() => {
        if (input === 'page-up') {
          requestThreadPageScroll(-1, 'opening')
        } else {
          vp.dispatchEvent(new CustomEvent(TIMELINE_REVEAL_EVENT, {
            detail: { id: 'u-opening-0', signal: new AbortController().signal, complete: vi.fn() }
          }))
        }
      })
      const readingTop = vp.scrollTop
      act(() => {
        scrollHeightValue += 1200
        resize.deliver()
        // Execute the previously queued settle/follow work as a real next
        // frame. It must have been cancelled by the explicit input already.
        const queued = [...frames.values()]
        frames.clear()
        queued.forEach(callback => callback(performance.now()))
      })
      expect(vp.scrollTop).toBe(readingTop)
    } finally {
      mounted.unmount()
      resize.restore()
      cancel.mockRestore()
      raf.mockRestore()
    }
  })

  it('preserves PageUp across hide/show before the browser emits scroll', async () => {
    const props = { messages: sessionMessages('page-hide'), sessionKey: 'page-hide' }
    const mounted = render(continuityPane(props, true))
    await settleScroll(10)
    const vp = viewportEl(mounted.container)
    act(() => requestThreadPageScroll(-1, 'page-hide'))
    const readingTop = vp.scrollTop
    mounted.rerender(continuityPane(props, false))
    act(() => { vp.scrollTop = 100 })
    mounted.rerender(continuityPane(props, true))
    await settleScroll(10)
    expect(vp.scrollTop).toBe(readingTop)
  })

  it('relocks when the same revealed reader reaches bottom without the jump button', async () => {
    const resize = controlContentResizes()
    const mounted = await renderReadingContinuity({ messages: sessionMessages('relock'), sessionKey: 'relock' }, 800)

    try {
      await settleScroll(10)
      const vp = viewportEl(mounted.container)
      const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(() => 0)

      try {
        act(() => {
          vp.scrollTop = scrollHeightValue - CLIENT_H
          vp.dispatchEvent(new Event('scroll'))
          scrollHeightValue += 1000
          resize.deliver()
        })
        expect(vp.scrollTop).toBe(scrollHeightValue - CLIENT_H)
      } finally {
        raf.mockRestore()
      }
    } finally {
      mounted.unmount()
      resize.restore()
    }
  })

  it('relocks after an empty refresh when the same visible reader scrolls back to bottom', async () => {
    const resize = controlContentResizes()
    const props = { messages: sessionMessages('empty-refresh-relock'), sessionKey: 'empty-refresh-relock' }
    const mounted = render(<ScrollHarness {...props} />)

    try {
      await settleScroll(10)
      const vp = viewportEl(mounted.container)
      readAtOffset(vp, 600)
      mounted.rerender(<ScrollHarness {...props} messages={[]} />)
      await settleScroll(3)
      mounted.rerender(<ScrollHarness {...props} />)
      await settleScroll(10)
      expect(vp.scrollTop).toBe(SCROLL_H - CLIENT_H - 600)

      const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(() => 0)

      try {
        act(() => {
          vp.scrollTop = scrollHeightValue - CLIENT_H
          vp.dispatchEvent(new Event('scroll'))
          scrollHeightValue += 1000
          resize.deliver()
        })
        expect(vp.scrollTop).toBe(scrollHeightValue - CLIENT_H)
      } finally {
        raf.mockRestore()
      }
    } finally {
      mounted.unmount()
      resize.restore()
    }
  })

  it.each([false, true])('opens a delayed transcript at bottom (switch first: %s)', async switchFirst => {
    saveThreadScrollPosition('delayed', { kind: 'offset', fromBottom: 800 })

    const mounted = render(<ScrollHarness messages={switchFirst ? sessionMessages('a') : []}
      sessionKey={switchFirst ? 'a' : 'delayed'} />)

    await settleScroll(10)

    if (switchFirst) {
      mounted.rerender(<ScrollHarness messages={[]} sessionKey="delayed" />)
      await settleScroll(10)
    }

    mounted.rerender(<ScrollHarness messages={sessionMessages('delayed')} sessionKey="delayed" />)
    await settleScroll(10)
    expect(viewportEl(mounted.container).scrollTop).toBe(SCROLL_H - CLIENT_H)
  })

  it('opens a remounted conversation at the latest message, not its persisted reading offset', async () => {
    const first = render(<ScrollHarness messages={sessionMessages('reopen')} sessionKey="reopen" />)
    await settleScroll(10)
    const vp = viewportEl(first.container)
    act(() => {
      vp.dispatchEvent(new WheelEvent('wheel', { deltaY: -160, bubbles: true }))
      vp.scrollTop = SCROLL_H - CLIENT_H - 800
      vp.dispatchEvent(new Event('scroll'))
    })
    first.unmount()
    expect(getThreadScrollPosition('reopen')).toEqual({ kind: 'offset', fromBottom: 800 })

    const reopened = render(<ScrollHarness messages={sessionMessages('reopen')} sessionKey="reopen" />)
    await settleScroll(10)
    expect(viewportEl(reopened.container).scrollTop).toBe(SCROLL_H - CLIENT_H)
  })

  it('pins the current switched session through cache-to-REST resize after its run ends', async () => {
    const resize = controlContentResizes()
    const mounted = render(<ScrollHarness isRunning messages={sessionMessages('a')} sessionKey="a" />)

    try {
      await settleScroll(10)
      mounted.rerender(<ScrollHarness isRunning messages={sessionMessages('b')} sessionKey="b" />)
      await settleScroll(10)
      mounted.rerender(<ScrollHarness messages={sessionMessages('b')} sessionKey="b" />)
      await settleScroll(10)
      const vp = viewportEl(mounted.container)
      const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(() => 0)

      try {
        act(() => {
          scrollHeightValue += 2000
          resize.deliver()
        })
        expect(vp.scrollTop).toBe(scrollHeightValue - CLIENT_H)
      } finally {
        raf.mockRestore()
      }
    } finally {
      mounted.unmount()
      resize.restore()
    }
  })

  it('PageUp takes ownership before a native scroll event or a resize can arrive', async () => {
    const resize = controlContentResizes()
    const mounted = render(<ScrollHarness messages={sessionMessages('a')} sessionKey="a" />)

    try {
      await settleScroll(10)
      mounted.rerender(<ScrollHarness messages={sessionMessages('b')} sessionKey="b" />)
      await settleScroll(10)
      const vp = viewportEl(mounted.container)
      const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(() => 0)

      try {
        act(() => requestThreadPageScroll(-1, 'b'))
        const readingTop = vp.scrollTop
        expect(readingTop).toBe(SCROLL_H - CLIENT_H * 2)
        act(() => {
          scrollHeightValue += 2000
          resize.deliver()
        })
        expect(vp.scrollTop).toBe(readingTop)
      } finally {
        raf.mockRestore()
      }
    } finally {
      mounted.unmount()
      resize.restore()
    }
  })

  it('marks the chat surface data-session-switching while a switched transcript settles, then clears it', async () => {
    // The documented theme hook for chat-switch transitions: present from the
    // commit the new transcript lands until its scroll restore settles.
    const surface = (key: string) => (
      <div data-chat-surface="">
        <ScrollHarness messages={sessionMessages(key, 3)} sessionKey={key} />
      </div>
    )

    const { container, rerender } = render(surface('a'))
    const root = container.querySelector<HTMLElement>('[data-chat-surface]')!

    await settleScroll(10)
    expect(root.getAttribute(SESSION_SWITCHING_ATTRIBUTE)).toBeNull()

    rerender(surface('b'))
    expect(root.getAttribute(SESSION_SWITCHING_ATTRIBUTE)).toBe('true')

    await settleScroll(10)
    expect(root.getAttribute(SESSION_SWITCHING_ATTRIBUTE)).toBeNull()
  })

  it('keeps a bottom-pinned reader pinned while a running turn grows the content (#118482)', async () => {
    // use-stick-to-bottom follows a content resize on the next animation frame,
    // so streamed growth paints at the stale scrollTop and the viewport drifts
    // up before the re-pin. The transcript ResizeObserver closes that frame.
    const previousObserver = globalThis.ResizeObserver

    const observers = new Set<{
      callback: ResizeObserverCallback
      targets: Set<Element>
    }>()

    vi.stubGlobal(
      'ResizeObserver',
      class {
        targets = new Set<Element>()
        constructor(public callback: ResizeObserverCallback) {
          observers.add(this)
        }
        observe(target: Element) {
          this.targets.add(target)
        }
        unobserve(target: Element) {
          this.targets.delete(target)
        }
        disconnect() {
          this.targets.clear()
        }
      }
    )

    const messages = sessionMessages('stream')

    const { container, unmount } = render(<ScrollHarness isRunning messages={messages} sessionKey="stream" />)
    const vp = viewportEl(container)

    try {
      const deliverContentResize = () => {
        for (const observer of observers) {
          const targets = [...observer.targets].filter(el => el.getAttribute('data-slot') === 'aui_thread-content')

          if (targets.length) {
            observer.callback(
              targets.map(target => ({ target, contentRect: { height: scrollHeightValue } })) as ResizeObserverEntry[],
              observer as unknown as ResizeObserver
            )
          }
        }
      }

      await settleScroll(10)
      expect(vp.scrollTop).toBeGreaterThanOrEqual(scrollHeightValue - CLIENT_H - 1)

      // Hold the library's follow frame so the resize leg is the only writer.
      const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(() => 0)

      try {
        // Several streamed chunks land; the reader never leaves the bottom.
        for (const delta of [120, 240, 168, 300]) {
          scrollHeightValue += delta
          act(deliverContentResize)

          expect(vp.scrollTop).toBe(scrollHeightValue - CLIENT_H)
        }

        // An open inline edit holds the viewport: its growth is not followed.
        const editingTop = vp.scrollTop
        vp.setAttribute('data-editing', 'true')

        act(() => {
          scrollHeightValue += 200
          deliverContentResize()
        })

        expect(vp.scrollTop).toBe(editingTop)
        vp.removeAttribute('data-editing')

        // A reader who scrolled up is not yanked back by the same growth.
        const readingTop = scrollHeightValue - CLIENT_H - 900

        act(() => {
          vp.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -160 }))
          vp.scrollTop = readingTop
          vp.dispatchEvent(new Event('scroll'))
        })

        act(() => {
          scrollHeightValue += 400
          deliverContentResize()
        })

        expect(vp.scrollTop).toBe(readingTop)
      } finally {
        raf.mockRestore()
      }
    } finally {
      unmount()
      vi.stubGlobal('ResizeObserver', previousObserver)
    }
  })

  it('does not follow a composer-only resize while a turn is running (#118482)', async () => {
    // Typing in the composer grows the clearance spacer, not the transcript.
    // The follow is keyed on transcript height, so it must not pull the reader.
    const previousObserver = globalThis.ResizeObserver
    const observers = new Set<{ callback: ResizeObserverCallback; targets: Set<Element> }>()

    vi.stubGlobal(
      'ResizeObserver',
      class {
        targets = new Set<Element>()
        constructor(public callback: ResizeObserverCallback) {
          observers.add(this)
        }
        observe(target: Element) {
          this.targets.add(target)
        }
        unobserve(target: Element) {
          this.targets.delete(target)
        }
        disconnect() {
          this.targets.clear()
        }
      }
    )

    const { container, unmount } = render(
      <ScrollHarness clampToComposer isRunning messages={sessionMessages('clr')} sessionKey="clr" />
    )

    const vp = viewportEl(container)
    const clearance = vp.querySelector('[data-slot="aui_composer-clearance"]')

    // Only rendered when the transcript is clamped to the composer; without the
    // spacer there is no composer-only resize to distinguish from row growth.
    if (!clearance) {
      unmount()
      vi.stubGlobal('ResizeObserver', previousObserver)

      return
    }

    await settleScroll(10)
    const atBottom = vp.scrollTop

    // Composer-only growth: the spacer absorbs the whole scrollHeight delta.
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get() {
        return this.getAttribute?.('data-slot') === 'aui_composer-clearance' ? CLIENT_H + 168 : CLIENT_H
      }
    })
    scrollHeightValue += 168

    try {
      act(() => {
        for (const observer of [...observers]) {
          const targets = [...observer.targets].filter(el => el.getAttribute('data-slot') === 'aui_thread-content')

          if (targets.length) {
            observer.callback(
              targets.map(target => ({ target, contentRect: { height: scrollHeightValue } })) as ResizeObserverEntry[],
              observer as unknown as ResizeObserver
            )
          }
        }
      })

      expect(vp.scrollTop).toBe(atBottom)
    } finally {
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        get() {
          return CLIENT_H
        }
      })
      unmount()
      vi.stubGlobal('ResizeObserver', previousObserver)
    }
  })

  it('lets a reader escape bottom-follow when a running transcript grows during the scroll gesture', async () => {
    // #116273: a pending clarify keeps the turn running while the transcript
    // can still resize. If that resize lands in the same frame as scroll-up,
    // the reader's intent must win over bottom-follow.
    const previousObserver = globalThis.ResizeObserver
    const observers = new Set<{ callback: ResizeObserverCallback; targets: Set<Element> }>()

    vi.stubGlobal(
      'ResizeObserver',
      class {
        targets = new Set<Element>()
        constructor(public callback: ResizeObserverCallback) {
          observers.add(this)
        }
        observe(target: Element) {
          this.targets.add(target)
        }
        unobserve(target: Element) {
          this.targets.delete(target)
        }
        disconnect() {
          this.targets.clear()
        }
      }
    )

    const messages = sessionMessages('pending')
    const { container, unmount } = render(<ScrollHarness isRunning messages={messages} sessionKey="pending" />)

    try {
      const vp = viewportEl(container)
      await settleScroll(10)

      const deliverContentResize = (height: number) => {
        for (const observer of observers) {
          const targets = [...observer.targets].filter(el => el.getAttribute('data-slot') === 'aui_thread-content')

          if (targets.length) {
            observer.callback(
              targets.map(target => ({ target, contentRect: { height } })) as ResizeObserverEntry[],
              observer as unknown as ResizeObserver
            )
          }
        }
      }

      act(() => deliverContentResize(scrollHeightValue))
      await settleScroll(3)
      expect(vp.scrollTop).toBeGreaterThanOrEqual(scrollHeightValue - CLIENT_H - 1)

      const readingTop = scrollHeightValue - CLIENT_H - 900

      act(() => {
        vp.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -160 }))
        vp.scrollTop = readingTop
        vp.dispatchEvent(new Event('scroll'))
        scrollHeightValue += 120
        deliverContentResize(scrollHeightValue)
      })

      await settleScroll(10)

      expect(vp.scrollTop).toBeLessThan(scrollHeightValue - CLIENT_H - 100)
      expect(vp.scrollTop).toBeGreaterThanOrEqual(readingTop - 1)
    } finally {
      unmount()
      vi.stubGlobal('ResizeObserver', previousObserver)
    }
  })

  it('pages the requested conversation by exactly one viewport in either direction', async () => {
    expect(keybindAction('conversation.scrollPageUp')?.defaults).toEqual(['pageup'])
    expect(keybindAction('conversation.scrollPageDown')?.defaults).toEqual(['pagedown'])

    const { container } = render(<ScrollHarness messages={sessionMessages('a')} sessionKey="a" />)
    const vp = viewportEl(container)

    await settleScroll()
    expect(vp.scrollTop).toBe(SCROLL_H - CLIENT_H)

    act(() => requestThreadPageScroll(1, 'a'))
    expect(vp.scrollTop).toBe(SCROLL_H - CLIENT_H)
    expect(vp.dataset.following).toBe('true')

    act(() => requestThreadPageScroll(-1, 'other'))
    expect(vp.scrollTop).toBe(SCROLL_H - CLIENT_H)

    act(() => requestThreadPageScroll(-1, 'a'))
    expect(vp.scrollTop).toBe(SCROLL_H - CLIENT_H * 2)
    act(() => vp.dispatchEvent(new Event('scroll')))
    await settleScroll()
    expect(vp.dataset.following).toBe('false')

    act(() => requestThreadPageScroll(1, 'a'))
    expect(vp.scrollTop).toBe(SCROLL_H - CLIENT_H)
    act(() => vp.dispatchEvent(new Event('scroll')))
    await settleScroll()
    expect(vp.dataset.following).toBe('true')
  })

  it('preserves manual reading in the same session, but opens every switched conversation at bottom', async () => {
    saveThreadScrollPosition('a', { fromBottom: 800, kind: 'offset' })
    const messages = sessionMessages('a')
    const { container, rerender } = render(<ScrollHarness messages={messages} sessionKey="a" />)
    const vp = viewportEl(container)
    await settleScroll(10)
    expect(vp.scrollTop).toBe(SCROLL_H - CLIENT_H)
    readAtOffset(vp, 800)
    rerender(<ScrollHarness messages={messages} sessionId="runtime-a" sessionKey="a" />)
    await settleScroll(10)
    expect(vp.scrollTop).toBe(SCROLL_H - CLIENT_H - 800)

    for (const key of ['b', 'a']) {
      rerender(<ScrollHarness messages={sessionMessages(key)} sessionKey={key} />)
      await settleScroll(10)
      expect(vp.scrollTop).toBe(SCROLL_H - CLIENT_H)
    }

    // Globals switch before React commits the outgoing cleanup.
    for (const remote of [null, 'https://other.invalid']) {
      setActiveProfile('other')
      rescopeConnectionScopedStores(remote ? { mode: 'remote', baseUrl: remote, profile: 'other' } : null)
      rerender(<ScrollHarness key={remote ?? 'profile'} messages={sessionMessages('a')} sessionKey="a" />)
      await settleScroll()
      expect(viewportEl(container).scrollTop).toBe(SCROLL_H - CLIENT_H)
    }
  })

  it.each([0, 800])('restores a kept-alive pane after hidden layout drift (offset %i)', async offset => {
    const messages = sessionMessages('a')

    const pane = (visible: boolean) => (
      <PaneVisibleContext.Provider value={visible}>
        <PaneLifecycleContext.Provider value={visible ? 'visible' : 'hot-hidden'}>
          <ScrollHarness messages={messages} sessionKey="a" />
        </PaneLifecycleContext.Provider>
      </PaneVisibleContext.Provider>
    )

    const { container, rerender } = render(pane(true))
    await settleScroll()
    const vp = viewportEl(container)

    if (offset) {
      readAtOffset(vp, offset)
    }

    expect(vp.scrollTop).toBe(SCROLL_H - CLIENT_H - offset)
    rerender(pane(false))
    // A hidden pane's smaller render budget / background refresh changes its
    // layout. These browser scroll events are not a new reading position.
    act(() => {
      vp.scrollTop = 300
      vp.dispatchEvent(new Event('scroll'))
    })
    await settleScroll()
    rerender(pane(true))
    await settleScroll()
    expect(vp.scrollTop).toBe(SCROLL_H - CLIENT_H - offset)
  })

  it.each([0, 800])('preserves position through repeated reveals with late resize (offset %i)', async offset => {
    const previousObserver = globalThis.ResizeObserver
    const observers = new Set<{ callback: ResizeObserverCallback; targets: Set<Element> }>()
    vi.stubGlobal(
      'ResizeObserver',
      class {
        targets = new Set<Element>()
        constructor(public callback: ResizeObserverCallback) {
          observers.add(this)
        }
        observe(target: Element) {
          this.targets.add(target)
        }
        unobserve(target: Element) {
          this.targets.delete(target)
        }
        disconnect() {
          this.targets.clear()
        }
      }
    )

    const messages = sessionMessages('a')
    let runtimeId: string | null = null

    const pane = (visible: boolean) => (
      <PaneVisibleContext.Provider value={visible}>
        <PaneLifecycleContext.Provider value={visible ? 'visible' : 'hot-hidden'}>
          <ScrollHarness messages={messages} sessionId={runtimeId} sessionKey="a" />
        </PaneLifecycleContext.Provider>
      </PaneVisibleContext.Provider>
    )

    const { container, rerender, unmount } = render(pane(true))

    try {
      const vp = viewportEl(container)
      await settleScroll(10)

      if (offset) {
        readAtOffset(vp, offset)
        // Reveal is continuity and restores the chosen reading target through
        // deferred row layout, unlike opening from a persisted offset.
        rerender(pane(false))
        rerender(pane(true))
        await settleScroll(10)
      }

      for (let round = 0; round < 4; round++) {
        if (round === 2) {
          runtimeId = 'runtime-a'
          rerender(pane(true))
          await settleScroll(3)
        }

        // Deferred markdown finishes after the initial restore handed off.
        // Switch away in the same frame, before the library's queued follow.
        act(() => {
          scrollHeightValue += 1000

          for (const observer of observers) {
            const targets = [...observer.targets].filter(el => el.getAttribute('data-slot') === 'aui_thread-content')

            if (targets.length) {
              observer.callback(
                targets.map(target => ({
                  target,
                  contentRect: { height: scrollHeightValue }
                })) as ResizeObserverEntry[],
                observer as unknown as ResizeObserver
              )
            }
          }
        })
        rerender(pane(false))
        await settleScroll(10)
        rerender(pane(true))
        await settleScroll(10)
        expect(vp.scrollTop).toBeGreaterThanOrEqual(scrollHeightValue - CLIENT_H - offset - 1)
        expect(vp.scrollTop).toBeLessThanOrEqual(scrollHeightValue - CLIENT_H - offset)
      }

      // User input ends resize protection; a real reading position still wins.
      act(() => {
        vp.dispatchEvent(new Event('pointerdown'))
        vp.scrollTop -= 800
        vp.dispatchEvent(new Event('scroll'))
      })
      await settleScroll(10)
      const readingTop = vp.scrollTop
      rerender(pane(false))
      await settleScroll(10)
      rerender(pane(true))
      await settleScroll(10)
      expect(vp.scrollTop).toBe(readingTop)
      // Returning to the latest message must replace the old reading target,
      // including late resizes after the jump cancelled offset restoration.
      act(() => requestScrollToBottom(runtimeId))
      await settleScroll(10)
      expect(vp.scrollTop).toBeGreaterThanOrEqual(scrollHeightValue - CLIENT_H - 1)
      act(() => vp.dispatchEvent(new Event('scroll')))

      for (let round = 0; round < 3; round++) {
        act(() => {
          scrollHeightValue += 1000

          for (const observer of observers) {
            const targets = [...observer.targets].filter(el => el.getAttribute('data-slot') === 'aui_thread-content')

            if (targets.length) {
              observer.callback(
                targets.map(target => ({
                  target,
                  contentRect: { height: scrollHeightValue }
                })) as ResizeObserverEntry[],
                observer as unknown as ResizeObserver
              )
            }
          }
        })
        rerender(pane(false))
        await settleScroll(10)
        rerender(pane(true))
        await settleScroll(10)
        expect(vp.scrollTop).toBeGreaterThanOrEqual(scrollHeightValue - CLIENT_H - 1)
      }
    } finally {
      unmount()
      vi.stubGlobal('ResizeObserver', previousObserver)
    }
  })

  it.each([true, false])('keeps scroll ownership when profile switches before visibility: %s', async profileFirst => {
    const ownerKey = threadScrollStorageKey()
    const messages = sessionMessages('a')

    const pane = (visible: boolean) => (
      <PaneVisibleContext.Provider value={visible}>
        <PaneLifecycleContext.Provider value={visible ? 'visible' : 'hot-hidden'}>
          <ScrollHarness messages={messages} sessionKey="a" />
        </PaneLifecycleContext.Provider>
      </PaneVisibleContext.Provider>
    )

    const { container, rerender } = render(pane(true))
    await settleScroll(10)
    const vp = viewportEl(container)

    readAtOffset(vp, 800)

    if (profileFirst) {
      setActiveProfile('pr-bot')
    }

    rerender(pane(false))

    if (!profileFirst) {
      setActiveProfile('pr-bot')
    }

    const otherKey = threadScrollStorageKey()
    await settleScroll(10)
    // The selected global profile can still belong to the other Bot when the
    // default Bot's kept-alive pane reveals. Its transcript owner did not change.
    rerender(pane(true))
    await settleScroll(10)
    expect(vp.scrollTop).toBe(SCROLL_H - CLIENT_H - 800)
    act(() => requestScrollToBottom())
    await settleScroll(10)
    rerender(pane(false))
    await settleScroll(10)
    expect(getThreadScrollPosition('a', ownerKey)).toEqual({ kind: 'bottom' })
    expect(getThreadScrollPosition('a', otherKey)).toBeUndefined()
    act(() => window.dispatchEvent(new Event('beforeunload')))
    expect(getThreadScrollPosition('a', otherKey)).toBeUndefined()
    setActiveProfile('default')
    rerender(pane(true))
    await settleScroll(10)
    expect(vp.scrollTop).toBeGreaterThanOrEqual(SCROLL_H - CLIENT_H - 1)
  })

  it('opens remounted Bots at bottom and persists manual reading only to their explicit owner', async () => {
    const defaultKey = threadScrollStorageKey('default')
    const otherKey = threadScrollStorageKey('pr-bot')
    saveThreadScrollPosition('default-chat', { fromBottom: 800, kind: 'offset' }, defaultKey)
    setActiveProfile('pr-bot')

    const pane = (bot: string, epoch = 0) => (
      <ScrollHarness
        key={`${bot}:${epoch}`}
        messages={sessionMessages(bot)}
        scrollProfile={bot}
        sessionKey={`${bot}-chat`}
      />
    )

    const { container, rerender } = render(pane('default'))
    await settleScroll(10)
    expect(viewportEl(container).scrollTop).toBe(SCROLL_H - CLIENT_H)
    readAtOffset(viewportEl(container), 800)
    act(() => window.dispatchEvent(new Event('beforeunload')))
    expect(getThreadScrollPosition('default-chat', defaultKey)).toEqual({ kind: 'offset', fromBottom: 800 })
    expect(getThreadScrollPosition('default-chat', otherKey)).toBeUndefined()
    act(() => requestScrollToBottom())
    await settleScroll(10)
    act(() => window.dispatchEvent(new Event('beforeunload')))
    expect(getThreadScrollPosition('default-chat', defaultKey)).toEqual({ kind: 'bottom' })
    expect(getThreadScrollPosition('default-chat', otherKey)).toBeUndefined()

    for (let round = 0; round < 3; round++) {
      rerender(pane('pr-bot', round))
      await settleScroll(10)
      rerender(pane('default', round + 1))
      await settleScroll(10)
      expect(viewportEl(container).scrollTop).toBeGreaterThanOrEqual(SCROLL_H - CLIENT_H - 1)
    }

    expect(getThreadScrollPosition('default-chat', otherKey)).toBeUndefined()
  })

  it('keeps same-owner reading through runtime binding, but opens a resolved different owner at bottom', async () => {
    saveThreadScrollPosition('a', { fromBottom: 800, kind: 'offset' }, threadScrollStorageKey('default'))
    const messages = sessionMessages('a')
    const { container, rerender } = render(<ScrollHarness messages={messages} scrollProfile="default" sessionKey="a" />)
    await settleScroll(10)
    const vp = viewportEl(container)
    readAtOffset(vp, 800)
    rerender(<ScrollHarness messages={messages} scrollProfile="default" sessionId="runtime-a" sessionKey="a" />)
    await settleScroll(10)
    expect(vp.scrollTop).toBe(SCROLL_H - CLIENT_H - 800)
    rerender(<ScrollHarness messages={messages} scrollProfile="pr-bot" sessionKey="a" />)
    await settleScroll(10)
    expect(vp.scrollTop).toBe(SCROLL_H - CLIENT_H)
  })

  it('keeps bottom intent when content grows before a prepend and runtime binding', async () => {
    const messages = sessionMessages('a', 60).map(message => ({
      ...message,
      content: [{ type: 'text', text: 'x'.repeat(5000) }] as const
    }))

    const { container, rerender, getByText } = render(<ScrollHarness messages={messages} sessionKey="a" />)
    await settleScroll(20)
    const vp = viewportEl(container)
    expect(vp.scrollTop).toBeGreaterThanOrEqual(SCROLL_H - CLIENT_H - 1)
    // Layout grew before the library's next-frame bottom follow, matching a
    // delayed budget commit. A prepend must anchor the intended bottom.
    scrollHeightValue += 3700
    act(() => getByText('Show earlier messages').click())
    rerender(<ScrollHarness messages={messages} sessionId="runtime-a" sessionKey="a" />)
    await settleScroll(10)
    expect(vp.scrollTop).toBeGreaterThanOrEqual(scrollHeightValue - CLIENT_H - 1)
  })

  it('keeps a same-session reading offset parked through an empty refresh until rows cover it', async () => {
    const pendingHistory = { olderAvailable: true, expandWindow: () => new Promise<boolean>(() => {}) }
    scrollHeightValue = CLIENT_H

    const { container, rerenderProps } = await renderReadingContinuity(
      { messages: [], sessionKey: 'b', window: pendingHistory }, 800
    )

    const vp = viewportEl(container)

    await settleScroll()

    scrollHeightValue = 1000
    rerenderProps({ messages: sessionMessages('b'), sessionKey: 'b', window: pendingHistory })
    await settleScroll(20)

    expect(vp.scrollTop).toBe(0)

    rerenderProps({ messages: sessionMessages('b', 2), sessionKey: 'b', window: pendingHistory })
    await settleScroll()

    expect(vp.scrollTop).toBe(0)

    scrollHeightValue = 2000
    rerenderProps({ messages: sessionMessages('b', 3), sessionKey: 'b', window: pendingHistory })
    await settleScroll()

    expect(vp.scrollTop).toBe(2000 - CLIENT_H - 800)

    saveThreadScrollPosition('c', { fromBottom: 800, kind: 'offset' })
    scrollHeightValue = 1000
    rerenderProps({ messages: sessionMessages('c'), sessionKey: 'c', window: pendingHistory })
    await settleScroll(20)
    act(() => vp.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true })))
    scrollHeightValue = 2000
    rerenderProps({ messages: sessionMessages('c', 3), sessionKey: 'c', window: pendingHistory })
    await settleScroll()
    // jsdom has no native scroll anchoring; the browser probe checks the
    // resulting reader position. Here the abandoned target must not return.
    expect(vp.scrollTop).not.toBe(2000 - CLIENT_H - 800)
  })

  it('applies the load target in the commit that prepends rows, before another animation frame', async () => {
    const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(() => 0)

    try {
      const { container, rerender } = render(<ScrollHarness messages={sessionMessages('commit')} sessionKey="commit" />)
      const vp = viewportEl(container)
      expect(vp.scrollTop).toBe(SCROLL_H - CLIENT_H)
      scrollHeightValue += 2000
      rerender(<ScrollHarness messages={sessionMessages('commit', 2)} sessionKey="commit" />)
      // Runtime publication is timer-batched; animation frames remain frozen.
      await waitFor(() => expect(container.querySelectorAll('[data-slot="aui_message-group"]').length).toBe(2))
      expect(vp.scrollTop).toBe(scrollHeightValue - CLIENT_H)
    } finally {
      raf.mockRestore()
    }
  })

  it.each(['exhausted', 'failed'] as const)('releases an unreachable restore when history is %s', async outcome => {
    const expandWindow = vi.fn(async () => false)
    const history = { olderAvailable: outcome === 'failed', expandWindow }

    const { container, getByText } = await renderReadingContinuity(
      { messages: sessionMessages('lost'), sessionKey: 'lost', window: history }, 9000
    )

    // Separate acts let the stepped budget and parked-target effects commit.
    for (let step = 0; step < 5; step++) {
      await settleScroll(20)
    }

    act(() => window.dispatchEvent(new Event('beforeunload')))
    expect(getThreadScrollPosition('lost')).toEqual({ kind: 'offset', fromBottom: SCROLL_H - CLIENT_H })
    expect(viewportEl(container).scrollTop).toBe(0)

    if (outcome === 'failed') {
      expect(expandWindow).toHaveBeenCalledTimes(1)
      act(() => getByText('Show earlier messages').click())
      await settleScroll(10)
      expect(expandWindow).toHaveBeenCalledTimes(2)
    }
  })

  it('lets downward wheel intent cancel a clamped restore before delayed history arrives', async () => {
    const history = { olderAvailable: true, expandWindow: () => new Promise<boolean>(() => {}) }

    const { container, rerenderProps } = await renderReadingContinuity(
      { messages: sessionMessages('cancel'), sessionKey: 'cancel', window: history }, 9000
    )

    await settleScroll(20)
    const vp = viewportEl(container)
    act(() => vp.dispatchEvent(new WheelEvent('wheel', { deltaY: 200, bubbles: true })))
    scrollHeightValue = 12000
    rerenderProps({ messages: sessionMessages('cancel', 2), sessionKey: 'cancel', window: history })
    await settleScroll(10)
    expect(vp.scrollTop).not.toBe(12000 - CLIENT_H - 9000)
  })

  it('captures the current reader at async page arrival and ignores an outgoing page after switching', async () => {
    let finish!: (applied: boolean) => void
    let capture: (() => void) | undefined

    const expandWindow = vi.fn((before?: () => void) => {
      capture = before

      return new Promise<boolean>(resolve => {
        finish = resolve
      })
    })

    const history = { olderAvailable: true, expandWindow }

    const { container, rerender, getByText } = render(
      <ScrollHarness messages={sessionMessages('arrival')} sessionKey="arrival" window={history} />
    )

    await settleScroll(10)
    const vp = viewportEl(container)
    act(() => {
      vp.dispatchEvent(new Event('pointerdown'))
      vp.scrollTop = 300
      vp.dispatchEvent(new Event('scroll'))
      getByText('Show earlier messages').click()
    })
    await settleScroll(10)
    act(() => {
      vp.scrollTop = 800
      vp.dispatchEvent(new Event('scroll'))
      capture?.()
      scrollHeightValue += 2000
      rerender(<ScrollHarness messages={sessionMessages('arrival', 2)} sessionKey="arrival" window={history} />)
      finish(true)
    })
    await settleScroll(10)
    expect(vp.scrollTop).toBe(2800)
    act(() => getByText('Show earlier messages').click())
    rerender(<ScrollHarness messages={sessionMessages('next')} sessionKey="next" />)
    await settleScroll(10)
    const nextTop = vp.scrollTop
    act(() => {
      capture?.()
      finish(true)
    })
    await settleScroll(10)
    expect(vp.scrollTop).toBe(nextTop)
  })

  it('waits for a history page before requesting another or spending the restore budget', async () => {
    let finish!: (applied: boolean) => void
    let beforePrepend: (() => void) | undefined

    const expandWindow = vi.fn((capture?: () => void) => {
      beforePrepend = capture

      return new Promise<boolean>(resolve => {
        finish = resolve
      })
    })

    const window = { olderAvailable: true, expandWindow }

    const { container, rerenderProps } = await renderReadingContinuity(
      { messages: sessionMessages('async'), sessionKey: 'async', window }, 9000
    )

    await waitFor(() => expect(expandWindow).toHaveBeenCalled())
    expect(expandWindow).toHaveBeenCalledTimes(1)
    await settleScroll(120)
    expect(expandWindow).toHaveBeenCalledTimes(1)
    expect(viewportEl(container).scrollTop).toBe(0)
    act(() => {
      beforePrepend?.()
      finish(true)
    })
    // RPC completion can precede the runtime's batched publication.
    await settleScroll(20)
    expect(expandWindow).toHaveBeenCalledTimes(1)
    act(() => {
      scrollHeightValue = 12000
      rerenderProps({ messages: sessionMessages('async', 3), sessionKey: 'async', window })
      finish(true)
    })
    await settleScroll(20)
    expect(viewportEl(container).scrollTop).toBe(12000 - CLIENT_H - 9000)
    expect(expandWindow).toHaveBeenCalledTimes(1)
  })

  it('spends pages to regrow toward the same-session reading offset after hidden budget shrink', async () => {
    // Heavy turns so the transcript is windowed by the render budget; a saved
    // offset far below the mounted window must auto-spend pages (the same
    // Show-earlier path) instead of stranding at the clamped top.
    const heavy = 'x'.repeat(5000)

    const messages = Array.from({ length: 60 }, (_, i) => [
      {
        id: `u-${i}`,
        role: 'user',
        content: [{ type: 'text', text: heavy }],
        attachments: [],
        createdAt,
        metadata: { custom: {} }
      } as ThreadMessage,
      {
        id: `a-${i}`,
        role: 'assistant',
        content: [{ type: 'text', text: heavy }],
        status: { type: 'complete', reason: 'stop' },
        createdAt,
        metadata: { unstable_state: null, unstable_annotations: [], unstable_data: [], steps: [], custom: {} }
      } as ThreadMessage
    ]).flat()

    // Control: no saved offset — the default window stays capped.
    const ctl = render(<ScrollHarness messages={messages} sessionKey="ctl" />)

    const stableGroups = async (container: HTMLElement) => {
      let count = container.querySelectorAll('[data-slot="aui_message-group"]').length

      for (let round = 0; round < 25; round += 1) {
        await settleScroll(10)
        const next = container.querySelectorAll('[data-slot="aui_message-group"]').length

        if (next === count) {
          return count
        }

        count = next
      }

      return count
    }

    const ctlGroups = await stableGroups(ctl.container)
    ctl.unmount()

    // Deep manual reading — reveal regrows the same mounted conversation.
    const deep = await renderReadingContinuity({ messages, sessionKey: 'regrow' }, 999999)
    const deepGroups = await stableGroups(deep.container)

    expect(ctlGroups).toBeGreaterThan(0)
    expect(deepGroups).toBeGreaterThan(ctlGroups)
  })
})
