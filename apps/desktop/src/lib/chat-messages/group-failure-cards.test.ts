import { expect, it } from 'vitest'

import type { ErrorSurface } from '@/lib/error-surface'

import { groupFailureCards } from './group-failure-cards'

import { type ChatMessage, textPart } from './index'

const surface = (extra: Partial<ErrorSurface> = {}): ErrorSurface => ({
  layer: 'provider',
  code: 'rate_limit',
  retryable: true,
  provider: 'openai-codex',
  model: 'gpt-6.1-sol-900k',
  ...extra
})

const failed = (id: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  role: 'assistant',
  parts: [],
  error: 'HTTP 429: The usage limit has been reached',
  errorSurface: surface(),
  ...extra
})

const notice = (id: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  role: 'system',
  parts: [textPart(`Subagent Task Failed: ${id}`)],
  machineNotice: true,
  ...extra
})

const human = (id: string): ChatMessage => ({ id, role: 'user', parts: [textPart('continua')] })

it('folds consecutive failures of the same surface into one card, across machine notices', () => {
  const messages = [
    failed('a'),
    notice('n1'),
    failed('b'),
    notice('n2'),
    failed('c'),
    human('u1')
  ]

  const result = groupFailureCards(messages, 0)

  // The notices stay where they were; only the duplicate cards disappear.
  expect(result.map(message => message.id)).toEqual(['n1', 'n2', 'c', 'u1'])
  expect(result[2].failureCardCount).toBe(3)
})

it('never folds across a real message', () => {
  const result = groupFailureCards([failed('a'), human('u1'), failed('b')], 0)

  expect(result.map(message => message.id)).toEqual(['a', 'u1', 'b'])
  expect(result[0].failureCardCount).toBeUndefined()
  expect(result[2].failureCardCount).toBeUndefined()
})

it('keeps different codes and different models as separate cards', () => {
  const otherCode = failed('b', { errorSurface: surface({ code: 'overloaded' }) })
  const otherModel = failed('d', { errorSurface: surface({ model: 'gpt-6.1-terra' }) })

  expect(groupFailureCards([failed('a'), otherCode], 0).map(message => message.id)).toEqual(['a', 'b'])
  expect(groupFailureCards([failed('a'), otherModel], 0).map(message => message.id)).toEqual(['a', 'd'])
})

it('is idempotent: folding a folded list changes nothing', () => {
  const once = groupFailureCards([failed('a'), notice('n1'), failed('b')], 0)
  const twice = groupFailureCards(once, 0)

  expect(twice).toEqual(once)
  expect(twice[1].failureCardCount).toBe(2)
})

it('keeps the last member identity and sums the backend rows it absorbs', () => {
  const result = groupFailureCards(
    [failed('a', { rowId: 10, serverRowSpan: 2 }), notice('n1'), failed('b', { rowId: 11 })],
    0
  )

  const card = result[result.length - 1]

  expect(card.id).toBe('b')
  expect(card.rowId).toBe(11)
  // 2 rows from the first member + 1 from the second; the notice keeps its own row.
  expect(card.serverRowSpan).toBe(3)
})

it('counts down to the newest known future reset, not just the newest member', () => {
  const future = 1_900_000_000

  const result = groupFailureCards(
    [failed('a', { errorSurface: surface({ resetsAt: future }) }), notice('n1'), failed('b')],
    Date.UTC(2026, 10, 27)
  )

  expect(result[result.length - 1].errorSurface?.resetsAt).toBe(future)
})
