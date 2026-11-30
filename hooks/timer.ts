// Time spent today on a ticket, estimated from the session's activity (pure: no $).
// Each activity (a prompt, a tool call, the end of a turn) adds the time since the last one on that
// ticket, unless that gap is an absence (longer than IDLE_MS); a tool's run counts whole. The last activity is shared by every
// session through the store, so two sessions working on the same ticket count that time once.

export const IDLE_MS = 10 * 60_000
const QUARTER_MS = 15 * 60_000

import type { TimerEntry } from '../types'

export type { TimerEntry }

export function emptyEntry(): TimerEntry {
  return { ms: 0, lastAt: null, isPaused: false }
}

export function isTimerEntry(value: unknown): value is TimerEntry {
  const entry = value as TimerEntry | null
  return (
    typeof entry === 'object' &&
    entry !== null &&
    typeof entry.ms === 'number' &&
    (entry.lastAt === null || typeof entry.lastAt === 'number') &&
    typeof entry.isPaused === 'boolean'
  )
}

// One activity at `now`: the gap since the last one counts if it is no absence; paused counts nothing.
export function addActivity(entry: TimerEntry, now: number): TimerEntry {
  if (entry.isPaused) return entry
  if (entry.lastAt === null || now <= entry.lastAt) return { ...entry, lastAt: Math.max(now, entry.lastAt ?? now) }
  const gap = now - entry.lastAt
  return { ...entry, ms: entry.ms + (gap <= IDLE_MS ? gap : 0), lastAt: now }
}

// A span of work from `start` to `end` (a tool's run) counts whole, however long; the part
// already counted (before the last activity, maybe another session's) is not counted twice.
export function addSpan(entry: TimerEntry, start: number, end: number): TimerEntry {
  if (entry.isPaused) return entry
  const counted = end - Math.max(start, entry.lastAt ?? start)
  if (counted <= 0) return entry
  return { ...entry, ms: entry.ms + counted, lastAt: end }
}

export function pause(entry: TimerEntry): TimerEntry {
  return { ...entry, isPaused: true, lastAt: null }
}

// Resume, a reset or a logging at `now`: counting starts again from then, a span already under way included.
export function resume(entry: TimerEntry, now: number): TimerEntry {
  return { ...entry, isPaused: false, lastAt: now }
}

export function reset(now: number): TimerEntry {
  return { ms: 0, lastAt: now, isPaused: false }
}

// After logging `loggedMs` from the counter: what is left, never below zero.
export function afterLogging(entry: TimerEntry, loggedMs: number, now: number): TimerEntry {
  return { ...entry, ms: Math.max(0, entry.ms - loggedMs), lastAt: now }
}

// The local calendar day of `now`, as the store key's date: 2026-11-27.
export function dayOf(now: number): string {
  const date = new Date(now)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

// The start of the local calendar day of `now`.
export function midnightOf(now: number): number {
  const date = new Date(now)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

// The estimate rounded to the nearest quarter of an hour, as Jira writes durations (« 1h 30m »);
// null under half a quarter (nothing worth logging).
export function quarterDuration(ms: number): { text: string; ms: number } | null {
  const quarters = Math.round(ms / QUARTER_MS)
  if (quarters < 1) return null
  const minutes = quarters * 15
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  const text = [hours > 0 ? `${hours}h` : '', rest > 0 ? `${rest}m` : ''].filter(Boolean).join(' ')
  return { text, ms: minutes * 60_000 }
}

// A Jira duration this mod may log: the fixed choices, or quarters of an hour up to a day (« 1h 30m »).
export function isLoggableDuration(value: string): boolean {
  const match = /^(?:(\d{1,2})h)?(?: ?(15|30|45)m)?$/.exec(value)
  if (match === null || (match[1] === undefined && match[2] === undefined)) return ['1d'].includes(value)
  const minutes = Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0)
  return minutes > 0 && minutes <= 24 * 60
}

// A logged Jira duration in ms (« 1h 30m », « 1d » = 8 h, Jira's default working day); 0 if unreadable.
export function durationMs(value: string): number {
  if (value === '1d') return 8 * 60 * 60_000
  const match = /^(?:(\d{1,2})h)? ?(?:(\d{1,2})m)?$/.exec(value)
  if (match === null) return 0
  return (Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0)) * 60_000
}
