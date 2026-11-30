// Which merge requests and Jira tickets the session works on, read from what happens in it.
// Pure functions: no $, so they are tested on their own.
import type { SessionLink } from '../types'

import { ticketPattern } from './config'
import type { Config } from './config'

const KEEP = 8
const MR_URL = /\/merge_requests\/(\d+)\b/g
const MR_BANG = /(?:^|[\s(])!(\d{3,6})\b/g

// A strong mention is work on that item: it becomes the active one. A weak one (a read) is only listed.
export type Mention = { ref: string; isStrong: boolean }
export type Detected = { mrs: Mention[]; tickets: Mention[] }

const NONE: Detected = { mrs: [], tickets: [] }

// activeMr of a ticket linked without MR: no branch is followed. Never a valid reference.
export const NO_MR = '-'

export function emptyLink(now: number): SessionLink {
  return { mrs: [], tickets: [], activeMr: null, activeTicket: null, labels: {}, updatedAt: now }
}

export function isSessionLink(value: unknown): value is SessionLink {
  const link = value as SessionLink | null
  return (
    typeof link === 'object' &&
    link !== null &&
    Array.isArray(link.mrs) &&
    Array.isArray(link.tickets) &&
    typeof link.labels === 'object' &&
    typeof link.updatedAt === 'number'
  )
}

function all(pattern: RegExp, value: string, group = 0): string[] {
  return [...value.matchAll(pattern)].map(match => match[group] ?? '').filter(found => found !== '')
}

// What the person typed: everything named is what they want to work on.
export function fromPrompt(value: string, config: Config): Detected {
  return {
    mrs: [...all(MR_URL, value, 1), ...all(MR_BANG, value, 1)].map(ref => ({ ref, isStrong: true })),
    tickets: all(ticketPattern(config, 'g'), value).map(ref => ({ ref, isStrong: true })),
  }
}

// A shell command and its output.
export function fromBash(command: string, output: string, config: Config): Detected {
  const mrs: Mention[] = []
  const tickets: Mention[] = []

  if (/\bglab\s+mr\s+create\b/.test(command)) {
    mrs.push(...all(MR_URL, output, 1).map(ref => ({ ref, isStrong: true })))
  }
  const acted = /\bglab\s+mr\s+(checkout|update|note|merge|approve|revoke|close|reopen|rebase|view|diff)\s+!?(\d+)\b/.exec(command)
  if (acted?.[2]) {
    mrs.push({ ref: acted[2], isStrong: acted[1] !== 'view' && acted[1] !== 'diff' })
  }
  if (/\bglab\s+api\b/.test(command) && /-X\s*(POST|PUT)\b/.test(command)) {
    mrs.push(...all(/merge_requests\/(\d+)/g, command, 1).map(ref => ({ ref, isStrong: true })))
  }
  if (/\bgit\b[^\n|;&]*\bcommit\b/.test(command)) {
    tickets.push(...all(ticketPattern(config, 'g'), command).map(ref => ({ ref, isStrong: true })))
  }

  return { mrs, tickets }
}

const JIRA_WRITES = [
  'createJiraIssue',
  'editJiraIssue',
  'transitionJiraIssue',
  'addOrEditJiraIssueComment',
  'executeWrite',
]
const JIRA_READS = ['getJiraIssue', 'listJiraIssueComments', 'executeRead']

// A call on the Atlassian connector, its input and the text it returned.
export function fromJiraTool(tool: string, input: Record<string, unknown>, output: string, config: Config): Detected {
  const prefix = `mcp__${config.atlassianServer}__`
  if (config.atlassianServer === '' || !tool.startsWith(prefix)) {
    return NONE
  }
  const name = tool.slice(prefix.length)
  const isWrite = JIRA_WRITES.includes(name)
  if (!isWrite && !JIRA_READS.includes(name)) {
    return NONE
  }
  const inputs = (input.inputs as Record<string, unknown> | undefined) ?? {}
  const named = [input.issueIdOrKey, inputs.issueIdOrKey].filter(
    (value): value is string => typeof value === 'string',
  )
  const keys =
    name === 'createJiraIssue'
      ? all(/"key"\s*:\s*"([A-Z][A-Z0-9]*-\d+)"/g, output, 1)
          .filter(key => ticketPattern(config).test(key))
          .slice(0, 1)
      : named.flatMap(value => all(ticketPattern(config, 'g'), value))

  return { mrs: [], tickets: keys.map(ref => ({ ref, isStrong: isWrite })) }
}

export function merge(...found: Detected[]): Detected {
  return { mrs: found.flatMap(one => one.mrs), tickets: found.flatMap(one => one.tickets) }
}

function front(list: string[], ref: string): string[] {
  return [ref, ...list.filter(one => one !== ref)].slice(0, KEEP)
}

// The link once the mentions are added; the same object when nothing changes.
export function apply(link: SessionLink, found: Detected, now: number): SessionLink {
  if (found.mrs.length === 0 && found.tickets.length === 0) {
    return link
  }
  let next = { ...link }
  for (const mention of found.mrs) {
    next.mrs = front(next.mrs, mention.ref)
    if (mention.isStrong && next.activeMr !== mention.ref) {
      next.activeMr = mention.ref
      // Another MR: its own ticket, unless this same event names one.
      next.activeTicket = null
    }
  }
  for (const mention of found.tickets) {
    next.tickets = front(next.tickets, mention.ref)
    if (mention.isStrong) {
      next.activeTicket = mention.ref
    }
  }
  const isSame =
    next.activeMr === link.activeMr &&
    next.activeTicket === link.activeTicket &&
    next.mrs.join() === link.mrs.join() &&
    next.tickets.join() === link.tickets.join()
  if (isSame) {
    return link
  }
  next = { ...next, updatedAt: now }

  return next
}

// Drops one MR or ticket from the session; the active one falls back to following.
export function forget(link: SessionLink, ref: string, now: number): SessionLink {
  return {
    ...link,
    mrs: link.mrs.filter(one => one !== ref),
    tickets: link.tickets.filter(one => one !== ref),
    activeMr: link.activeMr === ref ? null : link.activeMr,
    activeTicket: link.activeTicket === ref ? null : link.activeTicket,
    updatedAt: now,
  }
}
