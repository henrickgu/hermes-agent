import type { ChatMessage } from '@/lib/chat-messages'
import { groupFailureCards } from '@/lib/chat-messages/group-failure-cards'
import { $messages, $selectedStoredSessionId, setMessages } from '@/store/session'
import type { TranscriptTailScope } from '@/store/transcript-tail-cache'
import type { SessionMessagesResponse } from '@/types/hermes'

interface PrimaryTranscriptPaint {
  generation: number
  storedSessionId: string
  scopeKey: string
  source: 'cache' | 'page'
  page?: SessionMessagesResponse
}

// Display evidence belongs to one selection, not to the array's mere presence.
// Weak keys disappear with the paint; they never become runtime/history state.
const paints = new WeakMap<ChatMessage[], PrimaryTranscriptPaint>()
let generation = 0
$selectedStoredSessionId.listen(() => { generation += 1 })

function ownerKey(scope: TranscriptTailScope | undefined): string {
  if (!scope) {
    return 'unknown'
  }

  return JSON.stringify([
    typeof scope === 'string' ? '' : (scope.connectionId ?? '').trim(),
    (typeof scope === 'string' ? scope : scope.profile)?.trim() || 'default'
  ])
}

export function paintPrimaryTranscript(
  storedSessionId: string,
  scope: TranscriptTailScope | undefined,
  messages: ChatMessage[],
  page?: SessionMessagesResponse
): ChatMessage[] | null {
  if ($selectedStoredSessionId.get() !== storedSessionId) {
    return null
  }

  // The message writer groups failure cards. Register its idempotently
  // normalized array before publication, so synchronous persist subscribers
  // still recognize this portrait as provisional rather than fresh evidence.
  messages = groupFailureCards(messages)
  paints.set(messages, {
    generation,
    storedSessionId,
    scopeKey: ownerKey(scope),
    source: page ? 'page' : 'cache',
    page
  })
  setMessages(messages)

  return messages
}

export function primaryTranscriptPaintFor(storedSessionId: string, scope: TranscriptTailScope | undefined) {
  const paint = paints.get($messages.get())

  return paint &&
    paint.generation === generation &&
    paint.storedSessionId === storedSessionId &&
    paint.scopeKey === ownerKey(scope)
    ? paint
    : undefined
}

/** The current resume accepted its page; subsequent live changes are normal
 *  view state, no longer an initial display-only portrait. */
export function adoptPrimaryTranscriptPaint(storedSessionId: string, scope: TranscriptTailScope | undefined): void {
  if (primaryTranscriptPaintFor(storedSessionId, scope)) {
    paints.delete($messages.get())
  }
}
