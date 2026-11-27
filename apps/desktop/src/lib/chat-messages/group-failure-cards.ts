import type { ChatMessage } from './types'

/**
 * One failure card per episode.
 *
 * A failed turn closes with its own `failed_turn` boundary, so one provider
 * outage that kills several turns (a subagent batch dying on an exhausted
 * quota, each death waking a turn of its own) leaves N cards saying the same
 * thing. This folds consecutive cards that report the SAME failure into one,
 * keeping the machine notices that sit between them in place: they carry their
 * own result bodies and are one line, not a card.
 *
 * Pure and idempotent: the merged card is a single member on the next pass, so
 * feeding the output back in changes nothing (`chatMessageArraysEquivalent`
 * depends on that to stop repainting).
 */

/** Same failure = same layer, code, provider and model. A model switch in the
 *  middle starts a new episode: it is a different problem, even when the code
 *  repeats. */
function failureKey(message: ChatMessage): null | string {
  const surface = message.errorSurface

  if (!surface) {
    return null
  }

  return [surface.layer, surface.code, surface.provider ?? '', surface.model ?? ''].join('\u0000')
}

/** The reset a grouped card counts down to: the newest member's future reset,
 *  falling back to the newest one known. Windows differ inside one episode (a
 *  5-hour limit and a weekly one), and the newest member is not always the one
 *  that carries a reset. */
function groupedSurface(members: ChatMessage[], now: number): ChatMessage['errorSurface'] {
  const surfaces = members.map(member => member.errorSurface).filter(Boolean)

  if (!surfaces.length) {
    return undefined
  }

  const future = [...surfaces].reverse().find(surface => (surface?.resetsAt ?? 0) * 1000 > now)

  return future ?? surfaces[surfaces.length - 1]
}

export function groupFailureCards(messages: ChatMessage[], now = Date.now()): ChatMessage[] {
  if (messages.length < 2) {
    return messages
  }

  const drop = new Set<number>()
  const merged = new Map<number, ChatMessage>()

  let index = 0

  while (index < messages.length) {
    const key = failureKey(messages[index])

    if (!key) {
      index += 1

      continue
    }

    // Extend the episode across anything but user text, a model reply or a tool
    // part: machine notices (a finished process, a failed subagent) do not break
    // it, because they are exactly what the outage generates.
    let lastMember = index
    let cursor = index + 1

    while (cursor < messages.length) {
      if (failureKey(messages[cursor]) === key) {
        lastMember = cursor
        cursor += 1

        continue
      }

      if (messages[cursor].machineNotice) {
        cursor += 1

        continue
      }

      break
    }

    if (lastMember > index) {
      for (let absorbed = index; absorbed < lastMember; absorbed += 1) {
        if (failureKey(messages[absorbed]) === key) {
          drop.add(absorbed)
        }
      }

      const members = messages
        .slice(index, lastMember + 1)
        .filter(message => failureKey(message) === key)

      const count = members.reduce((total, message) => total + (message.failureCardCount ?? 1), 0)
      const span = members.reduce((total, message) => total + (message.serverRowSpan ?? 1), 0)

      merged.set(lastMember, {
        ...messages[lastMember],
        errorSurface: groupedSurface(members, now),
        failureCardCount: count,
        serverRowSpan: span
      })
    }

    index = lastMember + 1
  }

  if (!drop.size) {
    return messages
  }

  const result: ChatMessage[] = []

  messages.forEach((message, position) => {
    if (drop.has(position)) {
      return
    }

    result.push(merged.get(position) ?? message)
  })

  return result
}
