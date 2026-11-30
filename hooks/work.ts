// The "Mes travaux" view, pure part: MRs and tickets read from GitLab and Jira, grouped and sorted.

import { remoteHost, sameStatus, ticketKeys } from './config'
import { text } from './text'
import type { Json } from './text'
import type { WorkItem, WorkMr } from '../types'

export type JiraTicket = NonNullable<WorkItem['ticket']>

export type Transition = { id: string; name: string; to: string; toCategory: string }

export const DRAFT_PREFIX = /^\s*(\[draft\]|\(draft\)|draft:|draft\s+-|wip:)\s*/i

export function workMr(raw: Json, isReview: boolean): WorkMr | null {
  const url = text(raw.web_url)
  const full = text((raw.references as Json | undefined)?.full)
  const host = remoteHost(url)
  const iid = Number(raw.iid)
  if (url === '' || full === '' || host === '' || !Number.isFinite(iid)) return null
  return {
    ref: `${host}/${full}`,
    iid,
    title: text(raw.title).replace(DRAFT_PREFIX, ''),
    state: text(raw.state),
    isDraft: raw.draft === true,
    hasConflicts: raw.has_conflicts === true,
    isReview,
    url,
  }
}

// The MR's own ticket: in its branch, else its title, else the first key of its description
// (the changelog line « [#ABC-1] » first: later keys there are tickets cited in passing).
export function ownTicketKey(raw: Json): string | undefined {
  const description = text(raw.description)
  const changelog = /\[#([A-Z][A-Z0-9]*-\d+)\]/.exec(description)?.[1] ?? ''
  return (
    ticketKeys(text(raw.source_branch))[0] ??
    ticketKeys(text(raw.title))[0] ??
    ticketKeys(changelog)[0] ??
    ticketKeys(description)[0]
  )
}

function groupOf(item: WorkItem): WorkItem['group'] {
  const hasOpen = item.mrs.some(one => one.state === 'opened')
  const hasMerged = item.mrs.some(one => one.state === 'merged')
  if (!hasOpen && hasMerged && item.ticket?.statusCategory !== 'done') return 'close'
  if (!hasOpen && item.ticket?.statusCategory === 'new') return 'start'
  return 'progress'
}

// One item per ticket (with its MRs), one per MR without a ticket; tickets first, in the order received.
// Without Jira, a merged MR with a key stays (to tidy up); with Jira, only if its ticket is assigned.
// A ticket in the last state of the close path (`finalStatus`) is closed: left out with its MRs.
export function groupWork(
  mrs: Array<{ mr: WorkMr; key: string | undefined }>,
  tickets: JiraTicket[],
  isJiraOn: boolean,
  finalStatus: string,
): WorkItem[] {
  const items = new Map<string, WorkItem>()
  const closed = new Set(tickets.filter(one => sameStatus(one.status, finalStatus)).map(one => one.key))
  for (const ticket of tickets) {
    if (closed.has(ticket.key)) continue
    items.set(ticket.key, { id: ticket.key, group: 'progress', ticket, mrs: [] })
  }
  for (const { mr, key } of mrs) {
    if (key === undefined && mr.state === 'merged') continue
    if (key !== undefined && closed.has(key)) continue
    const id = key ?? mr.ref
    const item = items.get(id) ?? { id, group: 'progress' as const, ticket: null, mrs: [] }
    item.mrs.push(mr)
    items.set(id, item)
  }
  const sorted: WorkItem[] = []
  for (const item of items.values()) {
    item.group = groupOf(item)
    const isUnassignedDone = item.ticket === null && !item.mrs.some(one => one.state === 'opened')
    if (isUnassignedDone && isJiraOn) continue
    sorted.push(item)
  }
  return sorted
}

export function groupCounts(items: WorkItem[]): Record<WorkItem['group'], number> {
  const counts = { start: 0, progress: 0, close: 0 }
  for (const item of items) counts[item.group] += 1
  return counts
}

// A step of a path or the start state: by target state first, else by transition name.
export function matchTransition(list: Transition[], step: string): Transition | undefined {
  return list.find(one => sameStatus(one.to, step)) ?? list.find(one => sameStatus(one.name, step))
}

// The start state option, else the first transition to an "in progress" state.
export function pickStartTransition(list: Transition[], startStatus: string): Transition | undefined {
  if (startStatus !== '') return matchTransition(list, startStatus)
  return list.find(one => one.toCategory === 'indeterminate')
}

// The steps after the last one the ticket is already in: a new press resumes where a failure stopped.
export function remainingSteps(path: string[], currentStatus: string): string[] {
  const reached = path.findLastIndex(step => sameStatus(currentStatus, step))
  return path.slice(reached + 1)
}

// ✔ Clôturer's confirm: the steps left, else the state already reached (the work only leaves the context).
export function closeQuestion(key: string, steps: string[], status: string): string {
  if (steps.length === 0) return `${key} est déjà à « ${status} » : retirer du contexte ?`
  return `Passer ${key} : ${steps.join(' → ')} ?`
}

// 🤖 The request handed to Claude (fixed copy): the ticket (with its summary to prepare), else the MR.
export function claudeRequest(kind: 'prepare' | 'tidy', item: WorkItem): string {
  const what = item.ticket ? `${item.ticket.key} (« ${item.ticket.summary} »)` : `la MR !${item.mrs[0]?.iid ?? ''}`
  if (kind === 'prepare') {
    return `Démarre le travail sur ${what} : lis le ticket, prépare la branche et l'espace de travail selon les règles du projet, puis propose un plan. Ne commite et ne pousse rien.`
  }
  if (!item.ticket) return `Le travail sur ${what} est mergé. ${TIDY}`
  const mrs = item.mrs.map(one => `!${one.iid}`).join(', ')
  const merged = mrs === '' ? '' : ` (MR ${mrs})`
  return `Le travail sur ${item.ticket.key}${merged} est mergé. ${TIDY}`
}

const TIDY = 'Supprime sa branche locale et son espace de travail (worktree) selon les règles du projet, sans rien pousser ni modifier côté GitLab ou Jira.'
