import { expect, test } from 'claude-code/testing'

import { addActivity, addSpan, afterLogging, dayOf, durationMs, emptyEntry, IDLE_MS, isLoggableDuration, midnightOf, pause, quarterDuration, reset, resume } from '../hooks/timer'

const MIN = 60_000

test('activity adds the gaps, an absence counts nothing, pause stops counting', () => {
  let entry = addActivity(emptyEntry(), 0)
  expect(entry).toEqual({ ms: 0, lastAt: 0, isPaused: false })
  entry = addActivity(entry, 4 * MIN)
  entry = addActivity(entry, 9 * MIN)
  expect(entry.ms).toBe(9 * MIN)
  entry = addActivity(entry, 9 * MIN + IDLE_MS + 1)
  expect(entry.ms).toBe(9 * MIN)
  entry = pause(entry)
  expect(addActivity(entry, 40 * MIN)).toBe(entry)
  entry = addActivity(resume(entry, 50 * MIN), 50 * MIN)
  entry = addActivity(entry, 53 * MIN)
  expect(entry.ms).toBe(12 * MIN)
})

test('an activity older than the last one shared by another session adds nothing', () => {
  const entry = { ms: 5 * MIN, lastAt: 20 * MIN, isPaused: false }
  expect(addActivity(entry, 18 * MIN)).toEqual({ ms: 5 * MIN, lastAt: 20 * MIN, isPaused: false })
})

test('a span (a tool, a turn) counts whole, however long', () => {
  const entry = addSpan({ ms: 0, lastAt: 0, isPaused: false }, 0, 15 * MIN)
  expect(entry).toEqual({ ms: 15 * MIN, lastAt: 15 * MIN, isPaused: false })
  expect(addSpan(emptyEntry(), 2 * MIN, 17 * MIN)).toEqual({ ms: 15 * MIN, lastAt: 17 * MIN, isPaused: false })
})

test('a span overlapping the last activity of another session counts once', () => {
  const entry = { ms: 5 * MIN, lastAt: 10 * MIN, isPaused: false }
  expect(addSpan(entry, 4 * MIN, 16 * MIN)).toEqual({ ms: 11 * MIN, lastAt: 16 * MIN, isPaused: false })
  expect(addSpan(entry, 4 * MIN, 8 * MIN)).toEqual({ ms: 5 * MIN, lastAt: 10 * MIN, isPaused: false })
})

test('a span while paused counts nothing', () => {
  const entry = pause({ ms: 5 * MIN, lastAt: 1, isPaused: false })
  expect(addSpan(entry, 0, 15 * MIN)).toBe(entry)
})

test('resume and reset start counting at their own time, a span before them is not counted again', () => {
  const resumed = resume(pause({ ms: 5 * MIN, lastAt: 0, isPaused: false }), 10 * MIN)
  expect(resumed).toEqual({ ms: 5 * MIN, lastAt: 10 * MIN, isPaused: false })
  expect(addSpan(resumed, 0, 20 * MIN).ms).toBe(15 * MIN)
  expect(reset(10 * MIN)).toEqual({ ms: 0, lastAt: 10 * MIN, isPaused: false })
  expect(addSpan(reset(10 * MIN), 0, 20 * MIN).ms).toBe(10 * MIN)
})

test('midnight of the local day', () => {
  expect(midnightOf(new Date(2026, 10, 27, 0, 30).getTime())).toBe(new Date(2026, 10, 27).getTime())
})

test('quarter rounding, Jira wording, nothing under half a quarter', () => {
  expect(quarterDuration(7 * MIN)).toBeNull()
  expect(quarterDuration(8 * MIN)).toEqual({ text: '15m', ms: 15 * MIN })
  expect(quarterDuration(95 * MIN)).toEqual({ text: '1h 30m', ms: 90 * MIN })
  expect(quarterDuration(120 * MIN)).toEqual({ text: '2h', ms: 120 * MIN })
})

test('logging takes the logged time off; loggable durations', () => {
  expect(afterLogging({ ms: 95 * MIN, lastAt: 1, isPaused: false }, 90 * MIN, 7 * MIN)).toEqual({ ms: 5 * MIN, lastAt: 7 * MIN, isPaused: false })
  expect(afterLogging({ ms: 10 * MIN, lastAt: 1, isPaused: false }, 15 * MIN, 7 * MIN).ms).toBe(0)
  for (const ok of ['15m', '30m', '1h', '2h', '4h', '1d', '1h 30m', '3h 45m']) expect(isLoggableDuration(ok)).toBe(true)
  for (const bad of ['', '7m', '1h 10m', '25h', 'rm -rf', '1w']) expect(isLoggableDuration(bad)).toBe(false)
})

test('the day key is the local calendar date', () => {
  expect(dayOf(new Date(2026, 10, 27, 23, 59).getTime())).toBe('2026-11-27')
  expect(dayOf(new Date(2026, 10, 28, 0, 1).getTime())).toBe('2026-11-28')
})

test('logged durations in ms', () => {
  expect(durationMs('1h 30m')).toBe(90 * MIN)
  expect(durationMs('15m')).toBe(15 * MIN)
  expect(durationMs('1d')).toBe(480 * MIN)
  expect(durationMs('nope')).toBe(0)
})
