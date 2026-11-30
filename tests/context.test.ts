import { expect, test } from 'claude-code/testing'

import { DEFAULTS, detectPrefix, prefixFor, remoteHost } from '../hooks/config'
import { apply, emptyLink, forget, fromBash, fromJiraTool, fromPrompt } from '../hooks/context'

const CONFIG = { ...DEFAULTS, atlassianServer: 'atlassian', jiraSite: 'example.atlassian.net', ticketPrefix: 'PROJ' }
const JIRA_SERVER = CONFIG.atlassianServer

const JIRA = (name: string) => `mcp__${JIRA_SERVER}__${name}`

test('a prompt names MRs (URL or !number) and tickets, all strong', () => {
  expect(fromPrompt('voir https://gitlab.example.com/x/-/merge_requests/2645 et !2643, puis PROJ-1480', CONFIG)).toEqual({
    mrs: [{ ref: '2645', isStrong: true }, { ref: '2643', isStrong: true }],
    tickets: [{ ref: 'PROJ-1480', isStrong: true }],
  })
  expect(fromPrompt('rien ici, pas même !12', CONFIG)).toEqual({ mrs: [], tickets: [] })
})

test('shell commands: create and act are strong, view is weak, a commit names its ticket', () => {
  expect(fromBash('glab mr create --title x', 'https://gitlab.example.com/p/-/merge_requests/2650\n', CONFIG).mrs).toEqual([
    { ref: '2650', isStrong: true },
  ])
  expect(fromBash('glab mr view 2643 -F json', '', CONFIG).mrs).toEqual([{ ref: '2643', isStrong: false }])
  expect(fromBash('glab mr note !2645 -m ok', '', CONFIG).mrs).toEqual([{ ref: '2645', isStrong: true }])
  expect(fromBash('glab api -X PUT projects/p/merge_requests/2641 -f description=x', '', CONFIG).mrs).toEqual([
    { ref: '2641', isStrong: true },
  ])
  expect(fromBash('glab api projects/p/merge_requests/2641', '', CONFIG).mrs).toEqual([])
  expect(fromBash("git commit -m 'PROJ-1475 : [File] x'", '', CONFIG).tickets).toEqual([{ ref: 'PROJ-1475', isStrong: true }])
  expect(fromBash('git log --grep PROJ-1475', '', CONFIG)).toEqual({ mrs: [], tickets: [] })
})

test('Jira calls: writes are strong, reads weak, other servers and tools ignored', () => {
  expect(fromJiraTool(JIRA('transitionJiraIssue'), { issueIdOrKey: 'PROJ-1480' }, '', CONFIG).tickets).toEqual([
    { ref: 'PROJ-1480', isStrong: true },
  ])
  expect(fromJiraTool(JIRA('getJiraIssue'), { issueIdOrKey: 'PROJ-1466' }, '', CONFIG).tickets).toEqual([
    { ref: 'PROJ-1466', isStrong: false },
  ])
  expect(fromJiraTool(JIRA('createJiraIssue'), {}, '{"issues":{"nodes":[{"key":"PROJ-1481"}]}}', CONFIG).tickets).toEqual([
    { ref: 'PROJ-1481', isStrong: true },
  ])
  expect(fromJiraTool(JIRA('executeWrite'), { inputs: { issueIdOrKey: 'PROJ-1482' } }, '', CONFIG).tickets).toEqual([
    { ref: 'PROJ-1482', isStrong: true },
  ])
  expect(fromJiraTool('mcp__other__transitionJiraIssue', { issueIdOrKey: 'PROJ-1' }, '', CONFIG).tickets).toEqual([])
  expect(fromJiraTool(JIRA('searchJiraIssuesUsingJql'), { jql: 'key = PROJ-1' }, '', CONFIG).tickets).toEqual([])
})

test('apply: newest first, strong becomes active, a new MR resets the ticket, nothing new keeps the object', () => {
  const start = emptyLink(0)
  const one = apply(start, { mrs: [{ ref: '2643', isStrong: false }], tickets: [{ ref: 'PROJ-1', isStrong: true }] }, 1)
  expect(one).toMatchObject({ mrs: ['2643'], tickets: ['PROJ-1'], activeMr: null, activeTicket: 'PROJ-1', updatedAt: 1 })
  const two = apply(one, { mrs: [{ ref: '2645', isStrong: true }], tickets: [] }, 2)
  expect(two).toMatchObject({ mrs: ['2645', '2643'], activeMr: '2645', activeTicket: null })
  expect(apply(two, { mrs: [{ ref: '2645', isStrong: true }], tickets: [] }, 3)).toBe(two)
  const chosen = apply(two, { mrs: [], tickets: [{ ref: 'PROJ-9', isStrong: true }] }, 3)
  expect(apply(chosen, { mrs: [{ ref: '2645', isStrong: true }], tickets: [] }, 4).activeTicket).toBe('PROJ-9')
  const many = Array.from({ length: 12 }, (_, n) => ({ ref: String(3000 + n), isStrong: false }))
  expect(apply(two, { mrs: many, tickets: [] }, 4).mrs).toHaveLength(8)
  expect(forget(two, '2645', 5)).toMatchObject({ mrs: ['2643'], activeMr: null })
})

test('another project prefix and an empty Atlassian server are honoured', () => {
  const other = { ...CONFIG, ticketPrefix: 'ABC', atlassianServer: '' }
  expect(fromPrompt('voir ABC-12 et PROJ-1', other).tickets).toEqual([{ ref: 'ABC-12', isStrong: true }])
  expect(fromJiraTool(JIRA('transitionJiraIssue'), { issueIdOrKey: 'ABC-12' }, '', other).tickets).toEqual([])
})

test('the prefix comes from the options per repository, else from the history', () => {
  expect(prefixFor('app=PROJ, other=ABC', 'other')).toBe('ABC')
  expect(prefixFor('app=PROJ, XYZ', 'unknown')).toBe('XYZ')
  expect(prefixFor('app=PROJ', 'unknown')).toBe('')
  expect(prefixFor('app=bad prefix!', 'app')).toBe('')
  expect(detectPrefix('PROJ-1 : a\nPROJ-2 : b\nfix UTF-8 UTF-8 UTF-8 UTF-8\nfeature/PROJ-3-x\nABC-9')).toBe('PROJ')
  expect(detectPrefix('PROJ-1 once\nABC-2 once')).toBe('')
})

test('no prefix known: no ticket is read anywhere', () => {
  const none = { ...CONFIG, ticketPrefix: '' }
  expect(fromPrompt('voir PROJ-12', none).tickets).toEqual([])
  expect(fromBash("git commit -m 'PROJ-1 : x'", '', none).tickets).toEqual([])
})

test('remote hosts are read from ssh, scp-like and https URLs', () => {
  expect(remoteHost('git@gitlab.example.com:acme/app.git')).toBe('gitlab.example.com')
  expect(remoteHost('ssh://git@gitlab.example.com:22/acme/app.git')).toBe('gitlab.example.com')
  expect(remoteHost('https://oauth2:x@gitlab.example.com/acme/app.git')).toBe('gitlab.example.com')
})
