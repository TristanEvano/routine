import { expect, test } from 'claude-code/testing'

import { DEFAULTS, isJiraOn, jiraServerFrom, jiraSiteFrom, withJira, withRepository } from '../hooks/config'

test('the Atlassian server is the first one listing getJiraIssue', () => {
  expect(
    jiraServerFrom(['Bash', 'mcp__other__getJiraIssues', 'mcp__atlassian-example__searchJiraIssuesUsingJql', 'mcp__atlassian-example__getJiraIssue', 'mcp__second__getJiraIssue']),
  ).toBe('atlassian-example')
  expect(jiraServerFrom(['mcp__claude_ai_Atlassian__getJiraIssue'])).toBe('claude_ai_Atlassian')
  expect(jiraServerFrom(['Bash', 'mcp__atlassian-example__getConfluencePage', 'getJiraIssue', 'mcp____getJiraIssue'])).toBeNull()
  expect(jiraServerFrom([])).toBeNull()
})

// A getAccessibleAtlassianResources answer as the remote Atlassian connector gives it.
const RESOURCES = JSON.stringify({
  data: {
    resources: [
      { cloudId: '00000000-0000-0000-0000-000000000001', url: 'https://wiki-only.atlassian.net', products: [{ id: 'confluence', access: 'read-write' }] },
      { cloudId: '00000000-0000-0000-0000-000000000002', url: 'https://Example.atlassian.net', products: [{ id: 'jira', access: 'read-write' }] },
      { cloudId: '00000000-0000-0000-0000-000000000003', url: 'https://second.atlassian.net', products: [{ id: 'jira', access: 'read-write' }] },
    ],
  },
})

test('the Jira site is the host of the first resource with Jira', () => {
  expect(jiraSiteFrom(RESOURCES)).toBe('example.atlassian.net')
  // The older shape: a bare list with scopes.
  expect(jiraSiteFrom(JSON.stringify([{ id: 'x', url: 'https://example.atlassian.net', scopes: ['read:jira-work'] }]))).toBe('example.atlassian.net')
  expect(jiraSiteFrom(JSON.stringify([{ id: 'x', url: 'https://example.atlassian.net' }]))).toBe('example.atlassian.net')
})

test('no usable resource gives no site', () => {
  expect(jiraSiteFrom('not json')).toBeNull()
  expect(jiraSiteFrom('{}')).toBeNull()
  expect(jiraSiteFrom(JSON.stringify({ data: { resources: [] } }))).toBeNull()
  expect(jiraSiteFrom(JSON.stringify([{ url: 'http://example.atlassian.net' }, { url: 'https://bad host' }, null]))).toBeNull()
  expect(jiraSiteFrom(JSON.stringify([{ url: 'https://wiki-only.atlassian.net', products: [{ id: 'confluence' }] }]))).toBeNull()
})

test('detected values fill only what the options leave empty, and only both at once', () => {
  const detected = withJira(DEFAULTS, 'atlassian-example', 'example.atlassian.net')
  expect([detected.atlassianServer, detected.jiraSite, isJiraOn(detected)]).toEqual(['atlassian-example', 'example.atlassian.net', true])
  const set = { ...DEFAULTS, atlassianServer: 'chosen', jiraSite: 'chosen.atlassian.net' }
  expect(withJira(set, 'atlassian-example', 'example.atlassian.net')).toEqual(set)
  const half = withJira({ ...DEFAULTS, atlassianServer: 'chosen' }, 'chosen', 'example.atlassian.net')
  expect([half.atlassianServer, half.jiraSite]).toEqual(['chosen', 'example.atlassian.net'])
  expect(withJira(DEFAULTS, 'atlassian-example', '')).toEqual(DEFAULTS)
  expect(isJiraOn(withJira(DEFAULTS, '', 'example.atlassian.net'))).toBe(false)
})

test("a repository's file replaces only the known options it gives as text", () => {
  const global = { gitlabHost: 'gitlab.example.com', sentryServer: 'sentry' }
  expect(withRepository(global, '{"sentryServer": "", "gitlabHost": 3, "other": "x"}')).toEqual({ gitlabHost: 'gitlab.example.com', sentryServer: '' })
  expect(withRepository(global, null)).toBe(global)
  expect(withRepository(global, 'not json')).toBe(global)
  expect(withRepository(global, '["sentryServer"]')).toBe(global)
})
