import { expect, test } from 'claude-code/testing'
import type { SessionMessage } from 'claude-code'

import { TOOL_OUTPUT_MAX, finishedTools, toolOutput } from '../hooks/observe'

function assistant(uses: SessionMessage['toolUses']): SessionMessage {
  return { role: 'assistant', text: '', toolUses: uses }
}

test('toolOutput: a shell command its stdout and stderr, another tool its text, cut at the maximum', () => {
  expect(toolOutput('Bash', { stdout: 'out\n', stderr: 'err' }, 'ignored')).toBe('out\nerr')
  expect(toolOutput('Bash', { stdout: 'out' }, 'as read')).toBe('as read')
  expect(toolOutput('mcp__atlassian__createJiraIssue', [{ type: 'text' }], '{"key":"PROJ-1"}')).toBe('{"key":"PROJ-1"}')
  expect(toolOutput('Read', undefined, undefined)).toBe('')
  expect(toolOutput('Bash', { stdout: 'x'.repeat(TOOL_OUTPUT_MAX + 5), stderr: '' }, '').length).toBe(TOOL_OUTPUT_MAX)
})

test('finishedTools: answered uses at once, a call in flight once its result row comes', () => {
  const first = finishedTools(
    [
      assistant([
        { tool_use_id: 'a', tool: 'Bash', input: { command: 'ls' }, result: { stdout: 'x', stderr: '' }, text: 'x' },
        { tool_use_id: 'b', tool: 'mcp__atlassian__getJiraIssue', input: { issueIdOrKey: 'PROJ-1' } },
      ]),
    ],
    new Map(),
  )
  expect(first.finished).toEqual([{ id: 'a', tool: 'Bash', input: { command: 'ls' }, output: 'x' }])
  expect([...first.pending.keys()]).toEqual(['b'])

  const second = finishedTools(
    [{ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'b', text: 'issue', isError: false }, { tool_use_id: 'z', text: '', isError: false }] }],
    first.pending,
  )
  expect(second.finished).toEqual([{ id: 'b', tool: 'mcp__atlassian__getJiraIssue', input: { issueIdOrKey: 'PROJ-1' }, output: 'issue' }])
  expect(second.pending.size).toBe(0)
  expect(first.pending.size).toBe(1)
})
