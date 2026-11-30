import { expect, test } from 'claude-code/testing'

import { clean } from '../hooks/text'
import { claudeRequest, closeQuestion, groupCounts, groupWork, matchTransition, ownTicketKey, pickStartTransition, remainingSteps, workMr } from '../hooks/work'
import type { JiraTicket, Transition } from '../hooks/work'
import type { WorkMr } from '../types'

let next = 0
function mr(state: string, isReview = false): WorkMr {
  next += 1
  return {
    ref: `gitlab.example.com/acme/app!${next}`,
    iid: next,
    title: `MR ${next}`,
    state,
    isDraft: false,
    hasConflicts: false,
    isReview,
    url: `https://gitlab.example.com/acme/app/-/merge_requests/${next}`,
  }
}

function ticket(key: string, statusCategory: string): JiraTicket {
  return { key, summary: key, status: statusCategory, statusCategory, url: `https://example.atlassian.net/browse/${key}` }
}

function shape(items: ReturnType<typeof groupWork>) {
  return items.map(item => ({ id: item.id, group: item.group, mrs: item.mrs.length, hasTicket: item.ticket !== null }))
}

test('ownTicketKey: branch, then title, then the changelog key, then the first key of the description', () => {
  expect(ownTicketKey({ source_branch: 'feature/PROJ-1-a', title: 'PROJ-2', description: '' })).toBe('PROJ-1')
  expect(ownTicketKey({ source_branch: 'x', title: 'y', description: 'Reprise : PROJ-9.\n- ✨[#PROJ-4](u) - [MR #1](u)' })).toBe('PROJ-4')
  expect(ownTicketKey({ source_branch: 'x', title: 'UTF-8 fix', description: 'voir PROJ-5' })).toBe('PROJ-5')
  expect(ownTicketKey({ source_branch: 'x', title: 'y', description: '' })).toBeUndefined()
})

test('workMr: project-qualified ref, clean title, unusable entries dropped', () => {
  const raw = { iid: 12, title: 'Draft: Fix \u001b[31m it', state: 'opened', draft: true, has_conflicts: false,
    web_url: 'https://gitlab.example.com/acme/app/-/merge_requests/12', references: { full: 'acme/app!12' } }
  expect(workMr(raw, false)).toMatchObject({ ref: 'gitlab.example.com/acme/app!12', iid: 12, title: 'Fix [31m it', isDraft: true, isReview: false })
  expect(workMr({ iid: 1 }, false)).toBeNull()
})

test('groupWork: one line per ticket with its MRs; MR alone; merged MR without ticket dropped', () => {
  const first = mr('opened')
  const second = mr('opened')
  const alone = mr('opened')
  const mergedAlone = mr('merged')
  const items = groupWork(
    [
      { mr: first, key: 'PROJ-1' },
      { mr: second, key: 'PROJ-1' },
      { mr: alone, key: undefined },
      { mr: mergedAlone, key: undefined },
    ],
    [ticket('PROJ-1', 'indeterminate')],
    true,
    '',
  )
  expect(shape(items)).toEqual([
    { id: 'PROJ-1', group: 'progress', mrs: 2, hasTicket: true },
    { id: alone.ref, group: 'progress', mrs: 1, hasTicket: false },
  ])
})

test('groupWork: classification — start, progress, close, and the edge cases of §6', () => {
  const review = mr('opened', true)
  const items = groupWork(
    [
      { mr: mr('opened'), key: 'PROJ-2' },
      { mr: mr('merged'), key: 'PROJ-3' },
      { mr: mr('merged'), key: 'PROJ-4' },
      { mr: mr('opened'), key: 'PROJ-4' },
      { mr: review, key: undefined },
      { mr: mr('merged'), key: 'OTHER-1' },
    ],
    [
      ticket('PROJ-1', 'new'),
      ticket('PROJ-2', 'new'),
      ticket('PROJ-3', 'indeterminate'),
      ticket('PROJ-4', 'indeterminate'),
      ticket('PROJ-5', 'indeterminate'),
    ],
    true,
    '',
  )
  expect(shape(items)).toEqual([
    { id: 'PROJ-1', group: 'start', mrs: 0, hasTicket: true },
    { id: 'PROJ-2', group: 'progress', mrs: 1, hasTicket: true },
    { id: 'PROJ-3', group: 'close', mrs: 1, hasTicket: true },
    { id: 'PROJ-4', group: 'progress', mrs: 2, hasTicket: true },
    { id: 'PROJ-5', group: 'progress', mrs: 0, hasTicket: true },
    { id: review.ref, group: 'progress', mrs: 1, hasTicket: false },
  ])
  expect(groupCounts(items)).toEqual({ start: 1, progress: 4, close: 1 })
})

test('groupWork without Jira: a merged MR with a key stays to tidy up, one without a key is dropped', () => {
  const open = mr('opened')
  const items = groupWork(
    [
      { mr: mr('merged'), key: 'PROJ-7' },
      { mr: mr('merged'), key: undefined },
      { mr: open, key: undefined },
    ],
    [],
    false,
    '',
  )
  expect(shape(items)).toEqual([
    { id: 'PROJ-7', group: 'close', mrs: 1, hasTicket: false },
    { id: open.ref, group: 'progress', mrs: 1, hasTicket: false },
  ])
})

test('groupWork: a ticket in the last state of the close path is closed, out of every group', () => {
  const merged = mr('merged')
  const items = groupWork(
    [
      { mr: merged, key: 'PROJ-8' },
      { mr: mr('merged'), key: 'PROJ-9' },
    ],
    [
      { ...ticket('PROJ-8', 'indeterminate'), status: 'A recetter🔍' },
      { ...ticket('PROJ-9', 'indeterminate'), status: 'MR validée' },
    ],
    true,
    'A recetter',
  )
  expect(shape(items)).toEqual([{ id: 'PROJ-9', group: 'close', mrs: 1, hasTicket: true }])
  const kept = groupWork([{ mr: merged, key: 'PROJ-8' }], [{ ...ticket('PROJ-8', 'indeterminate'), status: 'A recetter' }], true, '')
  expect(shape(kept)).toEqual([{ id: 'PROJ-8', group: 'close', mrs: 1, hasTicket: true }])
})

test('closeQuestion: the steps left to confirm, else the state already reached', () => {
  expect(closeQuestion('PROJ-3', ['MR validée', 'A recetter'], 'En relecture')).toBe('Passer PROJ-3 : MR validée → A recetter ?')
  expect(closeQuestion('PROJ-3', [], 'A recetter 🧪')).toBe('PROJ-3 est déjà à « A recetter 🧪 » : retirer du contexte ?')
})

test('clean: control, bidi and invisible format characters are removed, joiners kept', () => {
  expect(clean('a\u202Eb\u200Bc\uFEFFd\u0007e')).toBe('abcde')
  expect(clean('x\u200Dy\tz\n')).toBe('x\u200Dy\tz\n')
})

function move(id: string, name: string, to: string, toCategory: string): Transition {
  return { id, name, to, toCategory }
}

test('pickStartTransition: the option by state or transition name, else the first "in progress" one', () => {
  const list = [move('11', 'Analyser', 'Analyse', 'indeterminate'), move('13', 'Démarrer', 'En cours 🏃', 'indeterminate'), move('3', 'Fermer', 'Fermé', 'done')]
  expect(pickStartTransition(list, 'En cours')?.id).toBe('13')
  expect(pickStartTransition(list, 'démarrer')?.id).toBe('13')
  expect(pickStartTransition(list, '')?.id).toBe('11')
  expect(pickStartTransition([move('3', 'Fermer', 'Fermé', 'done')], '')).toBeUndefined()
  expect(pickStartTransition(list, 'Bloqué')).toBeUndefined()
})

test('remainingSteps: the steps after the one the ticket is already in, the whole path otherwise', () => {
  const path = ['MR validée', 'A recetter']
  expect(remainingSteps(path, 'Résolu')).toEqual(['MR validée', 'A recetter'])
  expect(remainingSteps(path, 'MR validée')).toEqual(['A recetter'])
  expect(remainingSteps(path, 'A recetter 🧪')).toEqual([])
})

test('matchTransition: a step is found by target state or transition name, never another one', () => {
  const closed = move('3', 'Fermé', 'Fermé 🏁', 'done')
  const toTest = move('51', 'En attente de validation fonctionnelle', 'A recetter', 'indeterminate')
  expect(matchTransition([closed, toTest], 'A recetter')?.id).toBe('51')
  expect(matchTransition([closed], 'A recetter')).toBeUndefined()
  expect(matchTransition([closed, move('41', 'MR validée', 'Résolu', 'done')], 'MR validée')?.id).toBe('41')
})

test('claudeRequest: the exact texts sent to Claude, the MR named when there is no ticket', () => {
  const first = mr('merged')
  const second = mr('merged')
  const withTicket = { id: 'PROJ-7', group: 'close' as const, ticket: { ...ticket('PROJ-7', 'indeterminate'), summary: 'Sept' }, mrs: [first, second] }
  const withoutTicket = { id: first.ref, group: 'progress' as const, ticket: null, mrs: [first] }
  expect(claudeRequest('prepare', withTicket)).toBe(
    'Démarre le travail sur PROJ-7 (« Sept ») : lis le ticket, prépare la branche et l\'espace de travail selon les règles du projet, puis propose un plan. Ne commite et ne pousse rien.',
  )
  expect(claudeRequest('tidy', withTicket)).toBe(
    `Le travail sur PROJ-7 (MR !${first.iid}, !${second.iid}) est mergé. Supprime sa branche locale et son espace de travail (worktree) selon les règles du projet, sans rien pousser ni modifier côté GitLab ou Jira.`,
  )
  expect(claudeRequest('prepare', withoutTicket)).toBe(
    `Démarre le travail sur la MR !${first.iid} : lis le ticket, prépare la branche et l'espace de travail selon les règles du projet, puis propose un plan. Ne commite et ne pousse rien.`,
  )
  expect(claudeRequest('tidy', withoutTicket)).toBe(
    `Le travail sur la MR !${first.iid} est mergé. Supprime sa branche locale et son espace de travail (worktree) selon les règles du projet, sans rien pousser ni modifier côté GitLab ou Jira.`,
  )
})
