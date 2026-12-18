import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock, Plugin } from 'claude-code/testing'
import type { CommandRunInput, On, ProcessRunResult, PromptSubmitInput, SessionMessage } from 'claude-code'

import { dayOf } from '../hooks/timer'

// Typed answers and inputs for the engine calls the tests stand in for.
function ran(stdout: string, exitCode = 0, stderr = ''): { value: ProcessRunResult } {
  return { value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } }
}

function mr(args: string): CommandRunInput {
  return { command: 'mr', args } as CommandRunInput
}



// The session's transcript as `$.session.messages` reads it, reset by world(); `reads` counts the reads.
let transcript: SessionMessage[] = []
let reads = 0
let testClock: MockClock | null = null
let rowCount = 0

function rowsFor(e: { last?: number; after?: string }): SessionMessage[] | { deny: string } {
  reads += 1
  if (e.after === undefined) return transcript.slice(-(e.last ?? 4096))
  const at = transcript.findIndex(row => row.uuid === e.after)
  return at < 0 ? { deny: `row ${e.after} is gone` } : transcript.slice(at + 1)
}

// A model request (main loop, or a subagent's with `agentId`), and what it set off run to its end.
async function step($: Engine, agentId?: string): Promise<void> {
  const stream = $.turn.step({ turnId: 't1', index: rowCount, model: 'test', messageCount: transcript.length, agentId })
  for await (const _ of stream) {
    // drained
  }
  await testClock?.settle()
}

// A tool answered in the session (an assistant row whose tool use holds its result), then the next model request.
type Done = { tool?: string; input?: Record<string, unknown>; result?: unknown; text?: string }

async function toolDone($: Engine, done: Done = {}): Promise<void> {
  rowCount += 1
  transcript.push({
    role: 'assistant',
    text: '',
    uuid: `row-${rowCount}`,
    toolUses: [
      {
        tool_use_id: `toolu_${rowCount}`,
        tool: done.tool ?? 'Bash',
        input: done.input ?? { command: 'ls' },
        result: done.result ?? { stdout: '', stderr: '', interrupted: false },
        text: done.text ?? '',
      },
    ],
  })
  await step($)
}

// Test settings: placeholder hosts and servers, the PROJ ticket prefix for every repository.
const OPTIONS = {
  gitlabHost: 'gitlab.example.com',
  atlassianServer: 'atlassian',
  jiraSite: 'example.atlassian.net',
  ticketPrefixes: 'PROJ',
  sentryServer: 'sentry',
  sentryHost: 'sentry.example.com',
}

const PANE = {
  plugin: 'routine',
  component: 'Pane',
  requestId: 'routine',
  props: {
    title: 'Routine',
    isFocused: false,
    bodyColumns: 70,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 60 },
    view: {},
  },
} as const

const MR = {
  iid: 2645,
  project_id: 42,
  source_branch: 'test/PROJ-1480-gitlab-mr-pane',
  target_branch: 'develop',
  title: 'test/PROJ-1480-gitlab-mr-pane [TEST] fixture',
  description: '',
  web_url: 'https://gitlab.example.com/acme/app/-/merge_requests/2645',
  state: 'opened',
  draft: true,
  detailed_merge_status: 'draft_status',
  has_conflicts: false,
  head_pipeline: { id: 7, status: 'running', web_url: 'https://gitlab.example.com/p/7' },
}

const JOBS = [
  { name: 'ecs', status: 'success' },
  { name: 'phpstan', status: 'success' },
  { name: 'psalm', status: 'failed' },
  { name: 'phpunit', status: 'running' },
  { name: 'deploy', status: 'created' },
]

const DISCUSSIONS = [
  { notes: [{ id: 1, system: false, resolvable: true, resolved: false, created_at: '2026-11-26T14:00:00Z', body: 'Renommer\nce champ', author: { username: 'alice' }, position: { new_path: 'src/A.php', new_line: 12 } }] },
  { notes: [{ id: 2, system: false, resolvable: true, resolved: true, created_at: '2026-11-26T13:00:00Z', body: 'ok', author: { username: 'bob' } }] },
  { notes: [{ id: 3, system: true, resolvable: false, created_at: '2026-11-26T15:00:00Z', body: 'added 1 commit', author: { username: 'bot' } }] },
  { notes: [{ id: 4, system: false, resolvable: false, created_at: '2026-11-26T14:30:00Z', body: 'Commentaire général', author: { username: 'carol' } }] },
]

const ISSUE = {
  issues: {
    nodes: [
      {
        key: 'PROJ-1480',
        webUrl: 'https://example.atlassian.net/browse/PROJ-1480',
        fields: {
          summary: '[TEST] Panneau MR',
          status: { name: 'Backlog', statusCategory: { key: 'new' } },
          issuetype: { name: 'Tâche' },
          assignee: null,
          description: '**Objectif**\nTester le panneau.',
        },
      },
    ],
  },
}

function answer(argv: readonly string[]): string {
  const line = argv.join(' ')
  if (line.startsWith('git branch')) return 'test/PROJ-1480-gitlab-mr-pane\n'
  if (line.startsWith('git remote')) return 'origin\tgit@gitlab.example.com:acme/app.git (fetch)\n'
  if (line.includes('mr view')) return JSON.stringify(MR)
  if (line.includes('include_diverged_commits_count')) return JSON.stringify({ diverged_commits_count: 0 })
  if (line.includes('/jobs')) return JSON.stringify(JOBS)
  if (line.includes('/discussions')) return JSON.stringify(DISCUSSIONS)
  if (line.includes('/reviewers')) return '[]'
  if (line.includes('/approvals')) return JSON.stringify({ approved: false, approved_by: [] })
  if (line.includes('/diffs')) return JSON.stringify([{ diff: '@@ -1,2 +1,3 @@\n-old\n+new\n+more\n ctx\n' }, { diff: '@@ -0,0 +1 @@\n+added\n' }])
  return ''
}

function world(on: On, jira = JSON.stringify(ISSUE), withProcess = true, withMcp = true): MockClock {
  const clock = mock.clock(on, { now: Date.parse('2026-11-26T15:00:00Z') })
  on('command.register', () => ({ value: { command: 'mr' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  transcript = []
  reads = 0
  testClock = clock
  on('session.messages', (_, e) => ({ value: rowsFor(e) }))
  // The model's answer to a request: nothing to say, no tool.
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: null }
  })
  if (withProcess) {
    on('process.run', (_, e) => (ran(answer(e.argv), 0, '')))
  }
  if (withMcp) {
    on('mcp.call', () => ({ value: { content: [{ type: 'text', text: jira }], isError: false } }))
  }
  return clock
}

test('the pane shows pipeline progress, Jira, threads and comments', { options: OPTIONS }, async ($, on) => {
  world(on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })

  expect((await ui.find({ type: 'Text', text: /^🔀/ }))?.text).toBe('🔀 !2645 test/PROJ-1480-gitlab-mr-pane [TEST] fixture')
  expect((await ui.find({ type: 'Text', text: /^Jobs terminés/ }))?.text).toBe('Jobs terminés 3/5')
  expect((await ui.find({ type: 'Text', text: /^📝/ }))?.text).toBe('📝 Draft ')
  expect((await ui.find({ type: 'Text', text: /psalm/ }))?.text).toContain('❌ psalm')
  expect((await ui.find({ type: 'Text', text: /^🎫/ }))?.text).toBe('🎫 PROJ-1480 ')
  expect((await ui.find({ type: 'Text', text: /Panneau MR/ }))?.text).toBe('[TEST] Panneau MR')
  expect((await ui.find({ type: 'Text', text: /Tâche/ }))?.text).toBe('☑️ Tâche')
  expect((await ui.find({ type: 'Text', text: /Fils non résolus/ }))?.text).toBe('🧵 Fils non résolus · 1')
  await ui.press({ key: 'threads-toggle' })
  await ui.press({ key: 'comments-toggle' })
  expect((await ui.find({ type: 'Text', text: /^📄 A/ }))?.text).toBe('📄 A.php')
  expect((await ui.find({ type: 'Text', text: /src\// }))?.text).toBe('   src/')
  expect((await ui.find({ type: 'Button', key: 'diff-1' }))?.props.label).toBe('L12 · diff')
  expect((await ui.find({ type: 'Text', text: /^@alice/ }))?.text).toBe('@alice · il y a 1 h ')
  // The open thread (alice) is not repeated among the comments: bob's resolved one and carol's remain.
  expect((await ui.find({ type: 'Text', text: /commentaires ·/ }))?.text).toBe('🗨️ Autres commentaires · 2')
  expect(await ui.find({ type: 'Text', text: /^@alice$/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^@carol$/ }))?.text).toBe('@carol')
  expect((await ui.find({ type: 'Text', text: /il y a 30 min/ }))?.text).toBe(' · il y a 30 min ')
  expect((await ui.find({ type: 'Text', text: /fil résolu/ }))?.text).toBe(' · il y a 2 h · ✅ fil résolu ')
  expect(await ui.find({ type: 'Markdown' })).toBeUndefined()
  await ui.unmount()
})

test('the Jira ticket folds open on press', { options: OPTIONS }, async ($, on) => {
  world(on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  await ui.press({ key: 'jira-toggle' })

  expect((await ui.find({ type: 'Markdown' }))?.props).toMatchObject({ text: '**Objectif**\nTester le panneau.' })
  await ui.unmount()
})

test('a Jira error is shown and the rest stays', { options: OPTIONS }, async ($, on) => {
  world(on, JSON.stringify({ data: { error: 'NOT_FOUND', message: 'Issue does not exist' } }))
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect((await ui.find({ type: 'Text', text: /Jira :/ }))?.text).toBe('⚠️ Jira : Issue does not exist')
  await ui.unmount()
})

test('a branch without merge request says so', { options: OPTIONS }, async ($, on) => {
  world(on, undefined, false)
  on('process.run', (_, e) =>
    e.argv[0] === 'git'
      ? ran('feature/y\n', 0, '')
      : ran('', 1, 'no open merge request available for "feature/y"'),
  )
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.command.run(mr(''))

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Aucune MR/ }))?.text).toBe('🫥 Aucune MR ouverte pour cette branche.')
  await ui.unmount()
})

test('/mr with an MR number pins it, a bare /mr comes back', { options: OPTIONS }, async ($, on) => {
  world(on, undefined, false)
  const asked: string[] = []
  on('process.run', (_, e) => {
    asked.push(e.argv.join(' '))
    return ran(answer(e.argv), 0, '')
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(' !2645 '))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /📌/ }))?.text).toContain('📌 rattachée à la session')
  expect(asked).toContain('glab mr view 2645 -F json')
  await ui.unmount()

  await $.command.run(mr(''))
  const back = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await back.find({ type: 'Text', text: /^🌿/ })
  expect(await back.find({ type: 'Text', text: /📌/ })).toBeUndefined()
  await back.unmount()
})

test('threads and comments start folded and unfold on press', { options: OPTIONS }, async ($, on) => {
  world(on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect(await ui.find({ type: 'Text', text: /A\.php/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /@carol/ })).toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'threads-toggle' }))?.props.label).toBe('▸')

  await ui.press({ key: 'threads-toggle' })
  await ui.press({ key: 'comments-toggle' })
  expect(await ui.find({ type: 'Text', text: /A\.php/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /@carol/ })).toBeDefined()

  await ui.press({ key: 'threads-toggle' })
  expect(await ui.find({ type: 'Text', text: /A\.php/ })).toBeUndefined()
  await ui.unmount()
})

test('an open state stored by an earlier version is declined: folded again', { options: OPTIONS }, async ($, on) => {
  world(on)
  on('state.get', (_, e, next) =>
    e.key === 'isThreadsOpen' ? { value: { value: true, version: 1 } } : next(e),
  )
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect(await ui.find({ type: 'Text', text: /A\.php/ })).toBeUndefined()
  await ui.unmount()
})

const KINDS: Array<[string, string]> = [
  ['Carnet de Bob', '👷 Carnet de Bob'],
  ['Bug', '🐛 Bug'],
  ['Sous-tâche', '🧩 Sous-tâche'],
  ['Inconnu', '🏷️ Inconnu'],
]

for (const [type, expected] of KINDS) {
  test(`the Jira issue type ${type} shows ${expected}`, { options: OPTIONS }, async ($, on) => {
    const issue = structuredClone(ISSUE)
    issue.issues.nodes[0]!.fields.issuetype.name = type
    world(on, JSON.stringify(issue))
    await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
    await $.command.run(mr(''))
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    await ui.find({ type: 'Text', text: /Fils non résolus/ })
    expect((await ui.find({ type: 'Text', text: new RegExp(`^\\S+ ${type}$`) }))?.text).toBe(expected)
    await ui.unmount()
  })
}

function rerunWorld(on: On, status: string, posted: string[]): void {
  world(on, undefined, false)
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    if (line.includes('-X POST')) {
      posted.push(line)
      return ran(JSON.stringify({ id: 99 }), 0, '')
    }
    const out =
      line.includes('mr view')
        ? JSON.stringify({ ...MR, head_pipeline: { ...MR.head_pipeline, status, source: 'merge_request_event' } })
        : answer(e.argv)
    return ran(out, 0, '')
  })
  on('ui.toast', () => ({ value: undefined }))
}

test('a finished pipeline is rerun as a new MR pipeline, after a confirm', { options: OPTIONS }, async ($, on) => {
  const posted: string[] = []
  rerunWorld(on, 'success', posted)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect((await ui.find({ type: 'Button', key: 'rerun' }))?.props.label).toBe('🔁 Relancer la pipeline')
  await ui.press({ key: 'rerun' })
  expect(posted).toEqual([])
  await ui.press({ key: 'rerun-confirm' })
  expect(posted).toEqual(['glab api -X POST projects/42/merge_requests/2645/pipelines'])
  await ui.unmount()
})

test('a failed pipeline retries its failed jobs; cancel posts nothing', { options: OPTIONS }, async ($, on) => {
  const posted: string[] = []
  rerunWorld(on, 'failed', posted)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect((await ui.find({ type: 'Button', key: 'rerun' }))?.props.label).toBe('🔁 Relancer les jobs en échec')
  await ui.press({ key: 'rerun' })
  await ui.press({ key: 'rerun-cancel' })
  expect(posted).toEqual([])
  await ui.press({ key: 'rerun' })
  await ui.press({ key: 'rerun-confirm' })
  expect(posted).toEqual(['glab api -X POST projects/42/pipelines/7/retry'])
  await ui.unmount()
})

test('a running pipeline has no rerun button', { options: OPTIONS }, async ($, on) => {
  world(on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect(await ui.find({ type: 'Button', key: 'rerun' })).toBeUndefined()
  await ui.unmount()
})

const TRANSITIONS = {
  data: {
    transitions: [
      { id: '13', name: 'En cours', to: { name: 'En cours 🏃‍♂️' }, isAvailable: true },
      { id: '3', name: 'Fermé', to: { name: 'Fermé 🏁' }, isAvailable: true },
      { id: '99', name: 'Cachée', to: { name: 'Cachée' }, isAvailable: false },
    ],
  },
}

test('the Jira state list offers the transitions and moves the ticket', { options: OPTIONS }, async ($, on) => {
  const calls: string[] = []
  world(on, undefined, true, false)
  on('mcp.call', (_, e) => {
    calls.push(`${e.tool} ${JSON.stringify(e.args)}`)
    const body =
      e.tool === 'executeRead'
        ? TRANSITIONS
        : e.tool === 'transitionJiraIssue'
          ? { issue: { key: 'PROJ-1480', status: 'En cours 🏃‍♂️' } }
          : ISSUE
    return { value: { content: [{ type: 'text', text: JSON.stringify(body) }], isError: false } }
  })
  on('ui.toast', () => ({ value: undefined }))
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  const select = await ui.find({ type: 'Select', key: 'jira-status' })
  expect((select?.props.options as Array<{ value: string; label?: string }>).map(one => ({ ...one, label: one.label?.replace(/\u2007+$/, '') }))).toEqual([
    { value: 'current', label: 'Backlog' },
    { value: '13', label: '→ En cours 🏃‍♂️' },
    { value: '3', label: '→ Fermé 🏁' },
  ])

  await ui.select({ key: 'jira-status', value: '13' })
  expect(calls.some(call => call.startsWith('transitionJiraIssue') && call.includes('"transitionId":"13"'))).toBe(true)
  await ui.unmount()
})

test('a finished pipeline shows its duration, a running one the time so far', { options: OPTIONS }, async ($, on) => {
  const finished = { ...MR.head_pipeline, status: 'success', started_at: '2026-11-26T14:40:00Z', finished_at: '2026-11-26T14:52:11Z', duration: 731 }
  const running = { ...MR.head_pipeline, status: 'running', started_at: '2026-11-26T14:56:40Z', finished_at: null, duration: null }
  let head: Record<string, unknown> = finished
  world(on, undefined, false)
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    const out = line.includes('mr view') ? JSON.stringify({ ...MR, head_pipeline: head }) : answer(e.argv)
    return ran(out, 0, '')
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect((await ui.find({ type: 'Text', text: /^⏱️/ }))?.text).toBe('⏱️ 12 min 11 s · terminé il y a 8 min')
  await ui.unmount()

  head = running
  await $.command.run(mr(''))
  const again = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await again.find({ type: 'Text', text: /Fils non résolus/ })
  expect((await again.find({ type: 'Text', text: /^⏱️/ }))?.text).toBe('⏱️ 3 min 20 s écoulées')
  await again.unmount()
})

test('control characters from GitLab and Jira are dropped and the pane still draws', { options: OPTIONS }, async ($, on) => {
  const evil = [{ notes: [{ id: 9, system: false, resolvable: true, resolved: false, created_at: '2026-11-26T14:00:00Z', body: 'rouge \u001b[31m alerte \u001b]52;c;ZXZpbA==\u0007 fin‮', author: { username: 'eve\u0000' } }] }]
  const issue = structuredClone(ISSUE)
  issue.issues.nodes[0]!.fields.summary = 'titre \u001b[2J piégé'
  issue.issues.nodes[0]!.fields.description = 'desc \u001b[2J [local](file:///etc/passwd) <file:///etc/hosts>'
  world(on, JSON.stringify(issue), false)
  on('process.run', (_, e) => {
    const out = e.argv.join(' ').includes('/discussions') ? JSON.stringify(evil) : answer(e.argv)
    return ran(out, 0, '')
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.find({ type: 'Text', text: /Fils non résolus/ })
    // The fold state is the session's: the second surface finds what the first left open.
    if ((await ui.find({ type: 'Button', key: 'threads-toggle' }))?.props.label === '▸') {
      await ui.press({ key: 'threads-toggle' })
    }
    if ((await ui.find({ type: 'Button', key: 'jira-toggle' }))?.props.label === '▸ Lire le ticket') {
      await ui.press({ key: 'jira-toggle' })
    }
    expect((await ui.find({ type: 'Text', text: /rouge/ }))?.text).toBe('rouge [31m alerte ]52;c;ZXZpbA== fin')
    expect((await ui.find({ type: 'Text', text: /piégé/ }))?.text).toBe('titre [2J piégé')
    expect((await ui.find({ type: 'Markdown' }))?.props.text).toBe('desc [2J [local](#) ')
    await ui.unmount()
  }
})

test('the Jira key is read from the branch or the title, never from the description', { options: OPTIONS }, async ($, on) => {
  const asked: string[] = []
  world(on, undefined, false, false)
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    const out = line.includes('mr view')
      ? JSON.stringify({ ...MR, source_branch: 'feature/no-key', title: 'no key', description: 'voir PROJ-9999' })
      : answer(e.argv)
    return ran(out, 0, '')
  })
  on('mcp.call', (_, e) => {
    asked.push(e.server)
    return { value: { content: [{ type: 'text', text: JSON.stringify(ISSUE) }], isError: false } }
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  // No ticket: no Jira block.
  expect(await ui.find({ type: 'Text', text: /^🎫/ })).toBeUndefined()
  expect(asked).toEqual([])
  await ui.unmount()
})

test('the connector is called by its exact id only, and its failure is shown', { options: OPTIONS }, async ($, on) => {
  const servers: string[] = []
  world(on, undefined, true, false)
  on('mcp.call', (_, e) => {
    servers.push(e.server)
    return { value: { content: [{ type: 'text', text: 'unknown server' }], isError: true } }
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect(new Set(servers)).toEqual(new Set(['atlassian']))
  expect((await ui.find({ type: 'Text', text: /Jira :/ }))?.text).toBe(
    '⚠️ Jira : connecteur Atlassian « atlassian » indisponible : connectez-le via /mcp, ou réglez son nom dans les options de routine (/config)',
  )
  // Without the connector, no action that could only fail.
  expect(await ui.find({ type: 'Select', key: 'jira-worklog' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^Actions sur/ })).toBeUndefined()
  await ui.unmount()
})

test('/mr with an option-like argument is refused and pins nothing', { options: OPTIONS }, async ($, on) => {
  const asked: string[] = []
  world(on, undefined, false)
  on('process.run', (_, e) => {
    asked.push(e.argv.join(' '))
    // Not a gitlab.example.com repository: nothing loads in the background while the test ends.
    return ran(e.argv[0] === 'git' ? '' : answer(e.argv), 0, '')
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  const reply = await $.command.run(mr('-R autre/projet'))
  expect(reply).toMatchObject({ text: "/mr : « -R autre/projet » n'est ni une branche, ni un numéro de MR, ni un ticket." })
  expect(asked.some(line => line.includes('-R'))).toBe(false)
})

test('long lists are read page by page', { options: OPTIONS }, async ($, on) => {
  const asked: string[] = []
  const many = Array.from({ length: 100 }, (_, n) => ({ name: `job${n}`, status: 'success' }))
  world(on, undefined, false)
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    asked.push(line)
    const page = /[?&]page=(\d+)/.exec(line)?.[1]
    const out = line.includes('/jobs')
      ? JSON.stringify(page === '1' ? many : [{ name: 'last', status: 'failed' }])
      : answer(e.argv)
    return ran(out, 0, '')
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect((await ui.find({ type: 'Text', text: /^Jobs terminés/ }))?.text).toBe('Jobs terminés 101/101')
  const pages = asked.filter(line => line.includes('/jobs')).map(line => /[?&]page=(\d+)/.exec(line)?.[1])
  expect(new Set(pages)).toEqual(new Set(['1', '2']))
  await ui.unmount()
})

test('outside a gitlab.example.com repository nothing runs by itself', { options: OPTIONS }, async ($, on) => {
  const asked: string[] = []
  const opened: string[] = []
  mock.clock(on, { now: 0 })
  on('command.register', () => ({ value: { command: 'mr' } }))
  on('ui.open', (_, e) => {
    opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_, e) => {
    asked.push(e.argv.join(' '))
    return ran('origin\tgit@github.com:me/x.git (fetch)\n', 0, '')
  })
  await $.session.start({ cwd: '/other', surface: null, isInteractive: true })
  expect(asked).toEqual(['git rev-parse --path-format=absolute --git-common-dir', 'git remote -v'])
  expect(opened).toEqual([])
})

function linked(on: On, store: Record<string, unknown> = {}, withProcess = true, withMcp = true): MockClock {
  const clock = world(on, undefined, withProcess, withMcp)
  mock.store(on, store)
  on('session.id', () => ({ value: 'sess-1' }))
  return clock
}

test('/mr links the session for good: a restart finds the same MR', { options: OPTIONS }, async ($, on) => {
  const kept: Record<string, unknown> = {}
  world(on)
  on('session.id', () => ({ value: 'sess-1' }))
  on('store.get', (_, e) => ({ value: kept[e.key] }))
  on('store.set', (_, e) => {
    kept[e.key] = e.value
    return { value: undefined }
  })
  on('store.keys', () => ({ value: Object.keys(kept) }))
  on('store.delete', (_, e) => {
    delete kept[e.key]
    return { value: undefined }
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr('2645'))
  expect(kept['link:sess-1']).toMatchObject({ mrs: ['2645'], activeMr: '2645' })
})

test('a stored link is used at start', { options: OPTIONS }, async ($, on) => {
  const asked: string[] = []
  linked(on, { 'link:sess-1': { mrs: ['2643'], tickets: [], activeMr: '2643', activeTicket: null, labels: { '2643': '!2643 Logos' }, updatedAt: Date.parse('2026-11-26T14:00:00Z') } }, false)
  on('process.run', (_, e) => {
    asked.push(e.argv.join(' '))
    return ran(answer(e.argv), 0, '')
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr('!2643'))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect(asked).toContain('glab mr view 2643 -F json')
  expect((await ui.find({ type: 'Text', text: /📌/ }))?.text).toContain('📌 rattachée à la session')
  expect((await ui.find({ type: 'Select', key: 'ctx-mr' }))?.props.value).toBe('2643')
  await ui.unmount()
})

test('a prompt naming a ticket and an MR switches the pane to them', { options: OPTIONS }, async ($, on) => {
  const jira: string[] = []
  const asked: string[] = []
  linked(on, {}, false, false)
  on('process.run', (_, e) => {
    asked.push(e.argv.join(' '))
    return ran(answer(e.argv), 0, '')
  })
  on('mcp.call', (_, e) => {
    jira.push(String(e.args.issueIdOrKey ?? ''))
    return { value: { content: [{ type: 'text', text: JSON.stringify(ISSUE) }], isError: false } }
  })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.prompt.submit({ text: 'Reprends !2643 pour PROJ-1475 stp' } as PromptSubmitInput)
  await $.command.run(mr('!2643'))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect(asked).toContain('glab mr view 2643 -F json')
  expect(jira).toContain('PROJ-1475')
  expect((await ui.find({ type: 'Select', key: 'ctx-ticket' }))?.props.value).toBe('PROJ-1475')
  await ui.unmount()
})

test('glab mr create in the session links the new MR', { options: OPTIONS }, async ($, on) => {
  const asked: string[] = []
  linked(on, {}, false)
  on('process.run', (_, e) => {
    asked.push(e.argv.join(' '))
    return ran(answer(e.argv), 0, '')
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await toolDone($, {
    input: { command: 'glab mr create --draft --yes' },
    result: { stdout: 'https://gitlab.example.com/p/-/merge_requests/2650\n', stderr: '', interrupted: false },
  })
  await $.command.run(mr('2650'))
  expect(asked).toContain('glab mr view 2650 -F json')
})

test('a git commit and a Jira call in the session link their tickets', { options: OPTIONS }, async ($, on) => {
  const kept: Record<string, unknown> = {}
  const clock = world(on)
  on('session.id', () => ({ value: 'sess-1' }))
  on('store.get', (_, e) => ({ value: kept[e.key] }))
  on('store.set', (_, e) => {
    kept[e.key] = e.value
    return { value: undefined }
  })
  on('store.keys', () => ({ value: Object.keys(kept) }))
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await toolDone($, { input: { command: "git commit -m 'PROJ-1475 : [File] x'" } })
  await toolDone($, { tool: 'mcp__atlassian__transitionJiraIssue', input: { issueIdOrKey: 'PROJ-1482' }, result: [], text: '{}' })
  expect((kept['link:sess-1'] as { tickets: string[] }).tickets).toEqual(['PROJ-1482', 'PROJ-1475'])
  // The pane reloads behind: let it end with the test.
  await clock.settle()
})

test('a push in the session reloads the pane', { options: OPTIONS }, async ($, on) => {
  const asked: string[] = []
  const clock = linked(on, {}, false)
  on('process.run', (_, e) => {
    asked.push(e.argv.join(' '))
    return ran(answer(e.argv), 0, '')
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await clock.settle()
  const before = asked.length
  await toolDone($, { input: { command: 'git push origin HEAD' } })
  await clock.settle()
  expect(asked.length).toBeGreaterThan(before)
})

test('several MRs and tickets: the lists switch, Oublier and the branch choice come back', { options: OPTIONS }, async ($, on) => {
  const asked: string[] = []
  linked(on, {}, false)
  on('process.run', (_, e) => {
    asked.push(e.argv.join(' '))
    return ran(answer(e.argv), 0, '')
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr('2643'))
  await $.command.run(mr('2645'))
  await $.command.run(mr('PROJ-1475'))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  const mrs = await ui.find({ type: 'Select', key: 'ctx-mr' })
  expect((mrs?.props.options as Array<{ value: string }>).map(one => one.value)).toEqual(['branch', '2645', '2643'])
  expect(mrs?.props.value).toBe('2645')
  expect((await ui.find({ type: 'Select', key: 'ctx-ticket' }))?.props.value).toBe('PROJ-1475')

  asked.length = 0
  await ui.select({ key: 'ctx-mr', value: '2643' })
  expect(asked).toContain('glab mr view 2643 -F json')
  expect((await ui.find({ type: 'Select', key: 'ctx-ticket' }))?.props.value).toBe('mr')

  await ui.press({ key: 'ctx-mr-forget' })
  expect((await ui.find({ type: 'Select', key: 'ctx-mr' }))?.props.value).toBe('branch')
  expect(((await ui.find({ type: 'Select', key: 'ctx-mr' }))?.props.options as unknown[]).length).toBe(2)
  await ui.unmount()
})

test('a linked ticket shows even when the branch has no MR', { options: OPTIONS }, async ($, on) => {
  linked(on, {}, false)
  on('process.run', (_, e) =>
    e.argv[0] === 'git'
      ? ran(e.argv[1] === 'remote' ? 'origin\tgit@gitlab.example.com:x.git (fetch)\n' : 'feature/y\n', 0, '')
      : ran('', 1, 'no open merge request available for "feature/y"'),
  )
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr('PROJ-1480'))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /Aucune MR/ }))?.text).toBe('🫥 Aucune MR ouverte pour cette branche.')
  expect((await ui.find({ type: 'Text', text: /^🎫 PROJ/ }))?.text).toBe('🎫 PROJ-1480 ')
  await ui.unmount()
})

const SENTRY_URL = 'https://sentry.example.com/organizations/acme/issues/16992/'

function sentryWorld(on: On, calls: string[], status = 'unresolved'): void {
  const issue = structuredClone(ISSUE)
  issue.issues.nodes[0]!.fields.description = `Sentry Issue: [PROJ-22K](${SENTRY_URL}?referrer=jira_integration)\n\nautre lien https://evil.example/organizations/x/issues/1/`
  world(on, undefined, true, false)
  on('mcp.call', (_, e) => {
    calls.push(`${e.server} ${e.tool} ${JSON.stringify(e.args)}`)
    const body =
      e.server === 'sentry' && e.tool === 'get_issue_details'
        ? { issue: { shortId: 'PROJ-22K', title: 'TableNotFoundException: ORA-00942', status, substatus: 'ongoing', occurrences: 12, usersImpacted: 0, lastSeen: '2026-11-09T21:45:47Z', url: 'https://sentry.example.com/organizations/acme/issues/PROJ-22K' } }
        : e.server === 'sentry'
          ? { ok: true }
          : e.tool === 'executeRead'
            ? { data: { transitions: [] } }
            : issue
    return { value: { content: [{ type: 'text', text: JSON.stringify(body) }], isError: false } }
  })
  on('ui.toast', () => ({ value: undefined }))
}

test('a Sentry link in the ticket shows the issue with its link and state', { options: OPTIONS }, async ($, on) => {
  const calls: string[] = []
  sentryWorld(on, calls)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect((await ui.find({ type: 'Text', text: /^🐞/ }))?.text).toBe('🐞 Sentry · 1')
  expect((await ui.find({ type: 'Text', text: /non résolu/ }))?.text).toBe('❌ non résolu (ongoing) ')
  expect((await ui.find({ type: 'Text', text: /occurrences/ }))?.text).toBe('📈 12 occurrences · 👥 0 · vu il y a 17 j')
  expect((await ui.find({ type: 'Link', text: /Sentry/ }))?.props.href).toBe('https://sentry.example.com/organizations/acme/issues/PROJ-22K')
  // Only sentry.example.com links are read, once each.
  expect(calls.filter(call => call.startsWith('sentry get_issue_details'))).toHaveLength(1)
  await ui.unmount()
})

test('the Sentry state list resolves the issue through update_issue', { options: OPTIONS }, async ($, on) => {
  const calls: string[] = []
  sentryWorld(on, calls)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  const select = await ui.find({ type: 'Select', key: 'sentry-PROJ-22K' })
  expect((select?.props.options as Array<{ value: string }>).map(one => one.value)).toEqual([
    'current',
    'resolved',
    'resolvedInNextRelease',
    'ignored',
  ])
  await ui.select({ key: 'sentry-PROJ-22K', value: 'ignored' })
  expect(calls.some(call => call.includes('update_issue'))).toBe(false)
  await ui.press({ key: 'sentry-confirm-PROJ-22K' })
  // The URL Sentry answered with, on its own host.
  expect(calls).toContain(`sentry update_issue ${JSON.stringify({ issueUrl: 'https://sentry.example.com/organizations/acme/issues/PROJ-22K', status: 'ignored', ignoreMode: 'untilEscalating' })}`)
  await ui.unmount()
})

test('no Sentry link, no Sentry frame and no Sentry call', { options: OPTIONS }, async ($, on) => {
  const calls: string[] = []
  world(on, undefined, true, false)
  on('mcp.call', (_, e) => {
    calls.push(e.server)
    return { value: { content: [{ type: 'text', text: JSON.stringify(ISSUE) }], isError: false } }
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect(await ui.find({ type: 'Text', text: /^🐞/ })).toBeUndefined()
  expect(calls).not.toContain('sentry')
  await ui.unmount()
})

function stateWorld(on: On, mr: Record<string, unknown>, behind: number): void {
  world(on, undefined, false)
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    const out = line.includes('mr view')
      ? JSON.stringify({ ...MR, ...mr })
      : line.includes('include_diverged_commits_count')
        ? JSON.stringify({ diverged_commits_count: behind })
        : answer(e.argv)
    return ran(out, 0, '')
  })
}

test('a merged MR says so, with no rerun button', { options: OPTIONS }, async ($, on) => {
  stateWorld(on, { state: 'merged', merged_at: '2026-11-26T13:00:00Z', head_pipeline: { ...MR.head_pipeline, status: 'success' } }, 0)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect((await ui.find({ type: 'Text', text: /Mergée/ }))?.text).toBe('🟣 Mergée il y a 2 h dans develop ')
  expect(await ui.find({ type: 'Button', key: 'rerun' })).toBeUndefined()
  await ui.unmount()
})

test('a closed MR says so', { options: OPTIONS }, async ($, on) => {
  stateWorld(on, { state: 'closed', closed_at: '2026-11-26T14:30:00Z' }, 0)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect((await ui.find({ type: 'Text', text: /Fermée/ }))?.text).toBe('⛔ Fermée sans merge il y a 30 min ')
  await ui.unmount()
})

test('an open MR shows its conflicts and how far it is behind its target', { options: OPTIONS }, async ($, on) => {
  stateWorld(on, { draft: false, has_conflicts: true, detailed_merge_status: 'conflict' }, 3)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect((await ui.find({ type: 'Text', text: /^⚔️ Conflits avec/ }))?.text).toBe('⚔️ Conflits avec develop : à résoudre')
  expect((await ui.find({ type: 'Text', text: /retard/ }))?.text).toBe('⬇️ 3 commits de retard sur develop')
  await ui.unmount()
})

test('an MR up to date with its target shows no lag line', { options: OPTIONS }, async ($, on) => {
  stateWorld(on, { draft: false, detailed_merge_status: 'mergeable' }, 0)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect(await ui.find({ type: 'Text', text: /retard/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^⚔️ Conflits avec/ })).toBeUndefined()
  await ui.unmount()
})

test('an MR behind its target without conflict offers the rebase, after a confirm', { options: OPTIONS }, async ($, on) => {
  const posted: string[] = []
  world(on, undefined, false)
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    if (line.includes('-X PUT')) {
      posted.push(line)
      return ran('{"rebase_in_progress":true}', 0, '')
    }
    const out = line.includes('mr view')
      ? JSON.stringify({ ...MR, draft: false, detailed_merge_status: 'mergeable' })
      : line.includes('include_diverged_commits_count')
        ? JSON.stringify({ diverged_commits_count: 2 })
        : answer(e.argv)
    return ran(out, 0, '')
  })
  on('ui.toast', () => ({ value: undefined }))
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect((await ui.find({ type: 'Button', key: 'rebase' }))?.props.label).toBe('⤴️ Remettre à jour sur develop')
  await ui.press({ key: 'rebase' })
  await ui.press({ key: 'rebase-cancel' })
  expect(posted).toEqual([])
  await ui.press({ key: 'rebase' })
  await ui.press({ key: 'rebase-confirm' })
  expect(posted).toEqual(['glab api -X PUT projects/42/merge_requests/2645/rebase'])
  await ui.unmount()
})

test('no rebase button with conflicts, nor when up to date, nor on a merged MR', { options: OPTIONS }, async ($, on) => {
  let shown: Record<string, unknown> = { draft: false, has_conflicts: true, detailed_merge_status: 'conflict' }
  let behind = 2
  world(on, undefined, false)
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    const out = line.includes('mr view')
      ? JSON.stringify({ ...MR, ...shown })
      : line.includes('include_diverged_commits_count')
        ? JSON.stringify({ diverged_commits_count: behind })
        : answer(e.argv)
    return ran(out, 0, '')
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  for (const [next, lag] of [
    [{ draft: false, has_conflicts: true, detailed_merge_status: 'conflict', sha: 'a1' }, 2],
    [{ draft: false, detailed_merge_status: 'mergeable', sha: 'a2' }, 0],
    [{ state: 'merged', merged_at: '2026-11-26T13:00:00Z', sha: 'a3' }, 2],
  ] as const) {
    shown = next
    behind = lag
    await $.command.run(mr(''))
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    await ui.find({ type: 'Text', text: /Fils non résolus/ })
    expect(await ui.find({ type: 'Button', key: 'rebase' })).toBeUndefined()
    await ui.unmount()
  }
})

test('an open thread shows its replies once, never among the comments', { options: OPTIONS }, async ($, on) => {
  const discussions = [
    { notes: [
      { id: 1, system: false, resolvable: true, resolved: false, created_at: '2026-11-26T14:00:00Z', body: 'IID ??', author: { username: 'bob' }, position: { new_path: '.gitlab-ci.test.yml', new_line: 251 } },
      { id: 2, system: false, resolvable: true, resolved: false, created_at: '2026-11-26T14:10:00Z', body: 'corrigé', author: { username: 'carol' } },
      { id: 3, system: false, resolvable: true, resolved: false, created_at: '2026-11-26T14:20:00Z', body: 'merci', author: { username: 'bob' } },
    ] },
  ]
  world(on, undefined, false)
  on('process.run', (_, e) => {
    const out = e.argv.join(' ').includes('/discussions') ? JSON.stringify(discussions) : answer(e.argv)
    return ran(out, 0, '')
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  await ui.press({ key: 'threads-toggle' })
  expect((await ui.find({ type: 'Text', text: /réponse/ }))?.text).toBe('↳ 2 réponses · dernière de @bob il y a 40 min')
  // No other comment: the block is not drawn at all.
  expect(await ui.find({ type: 'Text', text: /commentaires/ })).toBeUndefined()
  await ui.unmount()
})

test('the draft button marks the MR ready, and back to draft', { options: OPTIONS }, async ($, on) => {
  const posted: string[] = []
  let draft = true
  world(on, undefined, false)
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    if (line.includes('-X PUT')) {
      posted.push(e.argv.slice(-1)[0] ?? '')
      draft = !draft
      return ran('{}', 0, '')
    }
    const out = line.includes('mr view')
      ? JSON.stringify({ ...MR, draft, title: draft ? 'Draft: feature/x Fix' : 'feature/x Fix' })
      : answer(e.argv)
    return ran(out, 0, '')
  })
  on('ui.toast', () => ({ value: undefined }))
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect((await ui.find({ type: 'Button', key: 'draft-toggle' }))?.props.label).toBe('🚀 Marquer prête')
  await ui.press({ key: 'draft-toggle' })
  expect(posted).toEqual(['title=feature/x Fix'])
  expect((await ui.find({ type: 'Button', key: 'draft-toggle' }))?.props.label).toBe('📝 Repasser en draft')
  await ui.press({ key: 'draft-toggle' })
  expect(posted).toEqual(['title=feature/x Fix', 'title=Draft: feature/x Fix'])
  await ui.unmount()
})

test('minimized as a widget, the pane shows a glance', { options: OPTIONS }, async ($, on) => {
  world(on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, placement: 'widget' }, surface: 'desktop' })
  expect((await ui.findAll({ type: 'Text' })).map(one => one.text)).toEqual([
    '🔀 !2645 📝',
    '🚦 🔄 3/5',
    '🧵 1 · 🗨️ 2',
    '🎫 PROJ-1480 Backlog',
  ])
  expect(await ui.find({ type: 'Button' })).toBeUndefined()
  await ui.unmount()
})

test('the worklog list logs time on the ticket', { options: OPTIONS }, async ($, on) => {
  const calls: string[] = []
  world(on, undefined, true, false)
  on('mcp.call', (_, e) => {
    calls.push(`${e.tool} ${JSON.stringify(e.args)}`)
    const issue = structuredClone(ISSUE) as unknown as { issues: { nodes: Array<{ fields: Record<string, unknown> }> } }
    issue.issues.nodes[0]!.fields.timetracking = { timeSpent: '1h 30m' }
    const body = e.tool === 'executeWrite' ? { id: '1' } : e.tool === 'executeRead' ? { data: { transitions: [] } } : issue
    return { value: { content: [{ type: 'text', text: JSON.stringify(body) }], isError: false } }
  })
  on('ui.toast', () => ({ value: undefined }))
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  const select = await ui.find({ type: 'Select', key: 'jira-worklog' })
  expect((select?.props.options as Array<{ label: string }>)[0]?.label).toBe('1h 30m déjà passé')
  await ui.select({ key: 'jira-worklog', value: '30m' })
  expect(calls.some(call => call.startsWith('executeWrite'))).toBe(false)
  expect((await ui.find({ type: 'Text', text: /^Imputer/ }))?.text).toBe('Imputer 30m sur PROJ-1480 ?')
  await ui.press({ key: 'worklog-confirm' })
  expect(calls).toContain(
    `executeWrite ${JSON.stringify({ cloudId: 'example.atlassian.net', name: 'addOrEditJiraIssueWorklog', inputs: { issueIdOrKey: 'PROJ-1480', timeSpent: '30m' } })}`,
  )
  await ui.unmount()
})

test('the MR shows its diff size, read once per head commit', { options: OPTIONS }, async ($, on) => {
  const asked: string[] = []
  world(on, undefined, false)
  on('process.run', (_, e) => {
    asked.push(e.argv.join(' '))
    return ran(answer(e.argv), 0, '')
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect((await ui.find({ type: 'Text', text: /fichier/ }))?.text).toBe('📄 2 fichiers  ')
  expect((await ui.find({ type: 'Text', text: /^\+/ }))?.text).toBe('+3  ')
  expect((await ui.find({ type: 'Text', text: /^−/ }))?.text).toBe('−1')
  expect(asked.filter(line => line.includes('/diffs'))).toHaveLength(1)
  await ui.unmount()
})

test('the MR shows its author, assignees and reviewers', { options: OPTIONS }, async ($, on) => {
  world(on, undefined, false)
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    const out = line.includes('mr view')
      ? JSON.stringify({ ...MR, author: { username: 'carol' }, assignees: [{ username: 'carol' }], reviewers: [{ username: 'bob' }, { username: 'alice' }] })
      : line.includes('/reviewers')
        ? JSON.stringify([{ user: { username: 'bob' }, state: 'requested_changes' }, { user: { username: 'alice' }, state: 'unreviewed' }])
        : line.includes('/approvals')
          ? JSON.stringify({ approved: true, approved_by: [{ user: { username: 'dave' } }] })
          : answer(e.argv)
    return ran(out, 0, '')
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  // The author is also the assignee: one row; the approval shows once, beside the reviewer.
  expect((await ui.find({ type: 'Text', text: /^✍️/ }))?.text).toBe('✍️ Auteur')
  expect((await ui.find({ type: 'Text', text: /^@carol/ }))?.text).toBe('@carol (assigné)')
  expect(await ui.find({ type: 'Text', text: /Assigné/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^👀/ }))?.text).toBe('👀 Relecture')
  expect(await ui.find({ type: 'Text', text: /approuvée/ })).toBeUndefined()
  expect((await ui.findAll({ type: 'Text' })).map(one => one.text).filter(one => /^@(bob|alice|dave)|en attente|approuvé$|demandées/.test(one))).toEqual([
    '@bob ',
    '❗ modifications demandées',
    '@alice ',
    '⏳ en attente',
    '@dave ',
    '✅ approuvé',
  ])
  await ui.unmount()
})

test('nobody assigned or reviewing says so', { options: OPTIONS }, async ($, on) => {
  world(on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect(await ui.find({ type: 'Text', text: /^👀/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^✍️/ })).toBeUndefined()
  await ui.unmount()
})

test('on the MR branch, a thread line opens the app diff on its file, or the file at the line', { options: OPTIONS }, async ($, on) => {
  const shown: string[] = []
  world(on, undefined, true, false)
  on('mcp.call', (_, e) => {
    if (e.server === 'ccd_view') {
      shown.push(JSON.stringify(e.args))
      return { value: { content: [{ type: 'text', text: 'shown' }], isError: false } }
    }
    return { value: { content: [{ type: 'text', text: JSON.stringify(ISSUE) }], isError: false } }
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  await ui.press({ key: 'threads-toggle' })
  await ui.press({ key: 'diff-1' })
  await ui.press({ key: 'file-1' })
  expect(shown).toEqual([JSON.stringify({ pane: 'diff', path: 'src/A.php' }), JSON.stringify({ pane: 'file', path: 'src/A.php', line: 12 })])
  await ui.unmount()
})

test('on another branch, a thread line links to GitLab instead', { options: OPTIONS }, async ($, on) => {
  world(on, undefined, false)
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    const out = line.startsWith('git branch') ? 'feature/autre\n' : answer(e.argv)
    return ran(out, 0, '')
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr('2645'))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  await ui.press({ key: 'threads-toggle' })
  expect(await ui.find({ type: 'Button', key: 'diff-1' })).toBeUndefined()
  expect((await ui.find({ type: 'Link', text: /L12/ }))?.props.href).toBe('https://gitlab.example.com/acme/app/-/merge_requests/2645#note_1')
  expect((await ui.find({ type: 'Text', text: /^ℹ️/ }))?.text).toBe("ℹ️ La session est sur feature/autre : les lignes s'ouvrent dans GitLab.")
  await ui.unmount()
})

test('an unreadable reviewers or approvals answer leaves the pane drawn', { options: OPTIONS }, async ($, on) => {
  world(on, undefined, false)
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    const out = line.includes('/reviewers') || line.includes('/approvals') ? '<html>502</html>' : answer(e.argv)
    return ran(out, 0, '')
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^🔀/ }))?.text).toBe('🔀 !2645 test/PROJ-1480-gitlab-mr-pane [TEST] fixture')
  expect(await ui.find({ type: 'Text', text: /^👀/ })).toBeUndefined()
  await ui.unmount()
})

test('a confirm meant for one ticket does nothing once the pane shows another', { options: OPTIONS }, async ($, on) => {
  const calls: string[] = []
  let key = 'PROJ-1480'
  world(on, undefined, true, false)
  on('mcp.call', (_, e) => {
    calls.push(e.tool)
    const issue = structuredClone(ISSUE)
    issue.issues.nodes[0]!.key = key
    const body = e.tool === 'executeRead' ? { data: { transitions: [] } } : issue
    return { value: { content: [{ type: 'text', text: JSON.stringify(body) }], isError: false } }
  })
  on('ui.toast', () => ({ value: undefined }))
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  await ui.select({ key: 'jira-worklog', value: '1h' })
  await ui.unmount()
  // The session switches to another ticket before the confirm.
  key = 'PROJ-9999'
  await $.command.run(mr('PROJ-9999'))
  const again = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await again.find({ type: 'Text', text: /Fils non résolus/ })
  expect(await again.find({ type: 'Button', key: 'worklog-confirm' })).toBeUndefined()
  expect((await again.find({ type: 'Text', text: /^🎫 PROJ-9999/ }))?.text).toBe('🎫 PROJ-9999 ')
  expect(calls).not.toContain('executeWrite')
  await again.unmount()
})

test('allowed failures are shown apart, not as failures', { options: OPTIONS }, async ($, on) => {
  world(on, undefined, false)
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    const out = line.includes('/jobs')
      ? JSON.stringify([
          { name: 'phpunit', status: 'success' },
          { name: 'yarn-audit', status: 'failed', allow_failure: true },
          { name: 'psalm', status: 'failed', allow_failure: false },
        ])
      : answer(e.argv)
    return ran(out, 0, '')
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect((await ui.find({ type: 'Text', text: /psalm/ }))?.text).toBe('  ❌ psalm')
  expect((await ui.find({ type: 'Text', text: /^Jobs terminés/ }))?.text).toBe('Jobs terminés 3/3')
  await ui.unmount()
})

test('an unreadable diff list only hides the diff line', { options: OPTIONS }, async ($, on) => {
  world(on, undefined, false)
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    const out = line.includes('/diffs') || line.includes('include_diverged') ? '<html>502</html>' : answer(e.argv)
    return ran(out, 0, '')
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^🔀/ }))?.text).toBe('🔀 !2645 test/PROJ-1480-gitlab-mr-pane [TEST] fixture')
  expect(await ui.find({ type: 'Text', text: /fichier/ })).toBeUndefined()
  await ui.unmount()
})

test('blocks and lines with nothing to show are not drawn', { options: OPTIONS }, async ($, on) => {
  world(on, undefined, false, false)
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    const out = line.includes('mr view')
      ? JSON.stringify({ ...MR, source_branch: 'feature/no-key', title: 'no key', head_pipeline: null })
      : line.includes('/discussions')
        ? '[]'
        : answer(e.argv)
    return ran(out, 0, '')
  })
  on('mcp.call', () => ({ value: { content: [{ type: 'text', text: '{}' }], isError: false } }))
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /^🔀/ })
  const texts = (await ui.findAll({ type: 'Text' })).map(one => one.text)
  for (const absent of [/Pipeline/, /^🎫/, /Fils non résolus|Aucun fil/, /commentaires/, /Assigné/, /Relecture/, /Sentry/]) {
    expect(texts.some(one => absent.test(one))).toBe(false)
  }
  await ui.unmount()
})

for (const [err, expected] of [
  ['exec: "glab": executable file not found in $PATH', 'glab introuvable : installez-le (https://gitlab.com/gitlab-org/cli), puis glab auth login --hostname gitlab.example.com'],
  ['GET https://gitlab.example.com/api/v4/user: 401 Unauthorized', "glab n'est pas connecté à gitlab.example.com : glab auth login --hostname gitlab.example.com"],
] as const) {
  test(`glab trouble says what to do: ${expected.slice(0, 20)}`, { options: OPTIONS }, async ($, on) => {
    world(on, undefined, false)
    on('process.run', (_, e) =>
      e.argv[0] === 'glab'
        ? ran('', 1, err)
        : ran(answer(e.argv), 0, ''),
    )
    await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
    await $.command.run(mr(''))
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    expect((await ui.find({ type: 'Text', text: /^⚠️/ }))?.text).toBe(`⚠️ ${expected}`)
    await ui.unmount()
  })
}

test('empty Atlassian and Sentry servers turn Jira and Sentry off', { options: { ...OPTIONS, atlassianServer: '', sentryServer: '' } }, async ($, on) => {
  const calls: string[] = []
  world(on, undefined, true, false)
  on('mcp.call', (_, e) => {
    calls.push(e.server)
    return { value: { content: [{ type: 'text', text: JSON.stringify(ISSUE) }], isError: false } }
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect(await ui.find({ type: 'Text', text: /^🎫 PROJ/ })).toBeUndefined()
  expect(calls).toEqual([])
  await ui.unmount()
})

test('empty Atlassian options: the connector listing getJiraIssue and its first Jira site are used', { options: { ...OPTIONS, atlassianServer: '', jiraSite: '' } }, async ($, on) => {
  const calls: string[] = []
  world(on, undefined, true, false)
  on('tool.list', () => ({
    value: [
      { name: 'Bash', description: '', mcp: false },
      { name: 'mcp__atlassian-example__getJiraIssue', description: '', mcp: true },
    ],
  }))
  on('mcp.call', (_, e) => {
    calls.push(`${e.server} ${e.tool} ${String(e.args.cloudId ?? '')}`)
    const body =
      e.tool === 'getAccessibleAtlassianResources'
        ? { data: { resources: [{ cloudId: 'id-1', url: 'https://example.atlassian.net', products: [{ id: 'jira' }] }] } }
        : ISSUE
    return { value: { content: [{ type: 'text', text: JSON.stringify(body) }], isError: false } }
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect((await ui.find({ type: 'Text', text: /^🎫/ }))?.text).toBe('🎫 PROJ-1480 ')
  expect(calls.filter(call => call.includes('getAccessibleAtlassianResources'))).toEqual(['atlassian-example getAccessibleAtlassianResources '])
  expect(calls).toContain('atlassian-example getJiraIssue example.atlassian.net')
  await ui.unmount()
})

test('a failed resources call leaves Jira off, and the next need detects it', { options: { ...OPTIONS, atlassianServer: '', jiraSite: '' } }, async ($, on) => {
  let resourceCalls = 0
  let isSignedIn = false
  world(on, undefined, true, false)
  on('tool.list', () => ({ value: [{ name: 'mcp__atlassian-example__getJiraIssue', description: '', mcp: true }] }))
  on('mcp.call', (_, e) => {
    if (e.tool !== 'getAccessibleAtlassianResources') {
      return { value: { content: [{ type: 'text', text: JSON.stringify(ISSUE) }], isError: false } }
    }
    resourceCalls += 1
    const body = JSON.stringify({ data: { resources: [{ cloudId: 'id-1', url: 'https://example.atlassian.net', products: [{ id: 'jira' }] }] } })
    return { value: { content: [{ type: 'text', text: isSignedIn ? body : 'not authenticated' }], isError: !isSignedIn } }
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect(await ui.find({ type: 'Text', text: /^🎫 PROJ/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Jira :/ })).toBeUndefined()
  const failed = resourceCalls
  expect(failed).toBeGreaterThan(0)
  isSignedIn = true
  await $.command.run(mr(''))
  expect((await ui.find({ type: 'Text', text: /^🎫/ }))?.text).toBe('🎫 PROJ-1480 ')
  expect(resourceCalls).toBe(failed + 1)
  await ui.unmount()
})

test('Atlassian server set, Jira site empty: the site is asked of that server', { options: { ...OPTIONS, jiraSite: '' } }, async ($, on) => {
  const calls: string[] = []
  world(on, undefined, true, false)
  on('tool.list', () => ({ value: [{ name: 'mcp__other-example__getJiraIssue', description: '', mcp: true }] }))
  on('mcp.call', (_, e) => {
    calls.push(`${e.server} ${e.tool} ${String(e.args.cloudId ?? '')}`)
    const body =
      e.tool === 'getAccessibleAtlassianResources'
        ? { data: { resources: [{ cloudId: 'id-1', url: 'https://example.atlassian.net', products: [{ id: 'jira' }] }] } }
        : ISSUE
    return { value: { content: [{ type: 'text', text: JSON.stringify(body) }], isError: false } }
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect((await ui.find({ type: 'Text', text: /^🎫/ }))?.text).toBe('🎫 PROJ-1480 ')
  expect(calls).toContain('atlassian getAccessibleAtlassianResources ')
  expect(calls).toContain('atlassian getJiraIssue example.atlassian.net')
  expect(calls.some(call => call.startsWith('other-example'))).toBe(false)
  await ui.unmount()
})

test('empty Atlassian options and no connector listing getJiraIssue: Jira stays off, silently', { options: { ...OPTIONS, atlassianServer: '', jiraSite: '' } }, async ($, on) => {
  const calls: string[] = []
  world(on, undefined, true, false)
  on('tool.list', () => ({ value: [{ name: 'Bash', description: '', mcp: false }] }))
  on('mcp.call', (_, e) => {
    calls.push(e.server)
    return { value: { content: [{ type: 'text', text: JSON.stringify(ISSUE) }], isError: false } }
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect(await ui.find({ type: 'Text', text: /^🎫 PROJ/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Jira :/ })).toBeUndefined()
  expect(calls).toEqual([])
  await ui.unmount()
})

test('another ticket prefix is read from the branch', { options: { ...OPTIONS, ticketPrefixes: 'ABC' } }, async ($, on) => {
  const asked: string[] = []
  world(on, undefined, false, false)
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    const out = line.includes('mr view') ? JSON.stringify({ ...MR, source_branch: 'feature/ABC-42-x', title: 'PROJ-1 ignoré' }) : answer(e.argv)
    return ran(out, 0, '')
  })
  on('mcp.call', (_, e) => {
    asked.push(String(e.args.issueIdOrKey ?? ''))
    return { value: { content: [{ type: 'text', text: JSON.stringify(ISSUE) }], isError: false } }
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  expect(asked).toContain('ABC-42')
  expect(asked).not.toContain('PROJ-1')
})

test('outside the desktop app, thread lines link to GitLab instead of app panes', { options: OPTIONS }, async ($, on) => {
  world(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  await ui.press({ key: 'threads-toggle' })
  expect(await ui.find({ type: 'Button', key: 'diff-1' })).toBeUndefined()
  expect((await ui.find({ type: 'Link', text: /L12/ }))?.props.href).toContain('#note_1')
  await ui.unmount()
})

test('no GitLab host nor prefix set: glab tells a GitLab repository, the history gives the prefix', { options: { ...OPTIONS, gitlabHost: '', ticketPrefixes: '' } }, async ($, on) => {
  const asked: string[] = []
  const jira: string[] = []
  world(on, undefined, false, false)
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    asked.push(line)
    if (line.startsWith('git remote')) return ran('origin\tgit@git.example.org:acme/app.git (fetch)\n')
    if (line.startsWith('glab repo view')) return ran('{"id":1}')
    if (line.startsWith('git log')) return ran('XYZ-1 : a\nXYZ-2 : b\nmerge UTF-8 fix\nXYZ-3 : c\n')
    if (line.startsWith('git for-each-ref')) return ran('feature/XYZ-42-thing\n')
    if (line.includes('mr view')) return ran(JSON.stringify({ ...MR, source_branch: 'feature/XYZ-42-thing', title: 'thing' }))
    return ran(answer(e.argv))
  })
  on('mcp.call', (_, e) => {
    jira.push(String(e.args.issueIdOrKey ?? ''))
    return { value: { content: [{ type: 'text', text: JSON.stringify(ISSUE) }], isError: false } }
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  expect(asked).toContain('glab repo view -F json')
  expect(jira).toContain('XYZ-42')
})

test('glab setup message names the remote host when no GitLab host is set', { options: { ...OPTIONS, gitlabHost: '' } }, async ($, on) => {
  world(on, undefined, false)
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    if (line.startsWith('git remote')) return ran('origin\thttps://git.example.org/acme/app.git (fetch)\n')
    if (e.argv[0] === 'glab') return ran('', 1, 'GET https://git.example.org/api/v4/user: 401 Unauthorized')
    return ran(answer(e.argv))
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr('12'))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^⚠️/ }))?.text).toBe("⚠️ glab n'est pas connecté à git.example.org : glab auth login --hostname git.example.org")
  await ui.unmount()
})

// Spike: the overview of the person's work.
test('my work: grouped by ticket, sorted, and a click links it to the session', { options: OPTIONS }, async ($, on) => {
  const asked: string[] = []
  const mrJson = (iid: number, branch: string, state: string, project = 'acme/app', description = '') => ({
    description,
    iid,
    title: `Draft: ${branch} title`,
    state,
    draft: state === 'opened',
    has_conflicts: false,
    source_branch: branch,
    web_url: `https://gitlab.example.com/${project}/-/merge_requests/${iid}`,
    references: { full: `${project}!${iid}` },
  })
  world(on, undefined, false, false)
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    asked.push(line)
    if (line.includes('api user')) return ran('{"username":"me"}')
    if (line.includes('created_by_me&state=opened')) {
      return ran(
        JSON.stringify([
          mrJson(10, 'feature/PROJ-1-a', 'opened'),
          mrJson(11, 'chore/no-ticket', 'opened', 'acme/tools'),
          // Key only in the description: the changelog line first, a ticket cited in passing after.
          mrJson(12, 'feature/x', 'opened', 'acme/app', '- ✨[#PROJ-4](https://j/PROJ-4) - [MR #12](https://g/12)\n- Reprise : PROJ-1.'),
        ]),
      )
    }
    if (line.includes('state=merged')) return ran(JSON.stringify([mrJson(9, 'feature/PROJ-3-c', 'merged')]))
    if (line.includes('reviewer_username=me')) return ran('[]')
    return ran(answer(e.argv))
  })
  on('mcp.call', (_, e) => {
    const nodes = [
      { key: 'PROJ-1', fields: { summary: 'Un', status: { name: 'En cours', statusCategory: { key: 'indeterminate' } } } },
      { key: 'PROJ-2', fields: { summary: 'Deux', status: { name: 'Backlog', statusCategory: { key: 'new' } } } },
      { key: 'PROJ-3', fields: { summary: 'Trois', status: { name: 'En relecture', statusCategory: { key: 'indeterminate' } } } },
      { key: 'PROJ-4', fields: { summary: 'Quatre', status: { name: 'En cours', statusCategory: { key: 'indeterminate' } } } },
    ]
    const body = e.tool === 'searchJiraIssuesUsingJql' ? { issues: { nodes } } : ISSUE
    return { value: { content: [{ type: 'text', text: JSON.stringify(body) }], isError: false } }
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'view-work' })
  const texts = (await ui.findAll({ type: 'Text' })).map(one => one.text)
  expect(texts).toContain('À commencer · 1')
  expect(texts).toContain('En cours · 3')
  expect(texts).toContain('À clôturer · 1')
  // One line per work: the MR found through its description sits on its ticket's line, not on a line of its own.
  expect(await ui.find({ type: 'Button', key: 'work-gitlab.example.com/acme/app!12' })).toBeUndefined()
  expect((await ui.findAll({ type: 'Text' })).map(one => one.text)).toContain('En cours · !12 📝')
  // To start and to close start folded; in progress is open.
  expect(await ui.find({ type: 'Button', key: 'work-PROJ-2' })).toBeUndefined()
  await ui.press({ key: 'work-fold-start' })
  expect((await ui.find({ type: 'Button', key: 'work-PROJ-2' }))?.props.label).toBe('🎫 PROJ-2 Deux')
  expect((await ui.find({ type: 'Button', key: 'work-gitlab.example.com/acme/tools!11' }))?.props.label).toBe('🔀 chore/no-ticket title')

  // Clicking the ticket with an MR links both and shows the session view, MR read in its own project.
  asked.length = 0
  await ui.press({ key: 'work-PROJ-1' })
  expect(asked).toContain('glab mr view 10 -R gitlab.example.com/acme/app -F json')
  expect((await ui.findAll({ type: 'Text' })).map(one => one.text)).toContain('🧭 Session')
  await ui.unmount()
})

// Spike: Commencer, Clôturer and the requests to Claude.
test('Commencer moves the ticket and links it; Clôturer follows the path; 🤖 sends a request', { options: { ...OPTIONS, closeStatus: 'MR validée > A recetter' } }, async ($, on) => {
  const moves: string[] = []
  const prompts: string[] = []
  let status = 'Backlog'
  world(on, undefined, false, false)
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    if (line.includes('api user')) return ran('{"username":"me"}')
    if (line.includes('state=merged')) {
      return ran(JSON.stringify([{ iid: 9, title: 'x', state: 'merged', source_branch: 'feature/PROJ-3-c', web_url: 'https://gitlab.example.com/acme/app/-/merge_requests/9', references: { full: 'acme/app!9' } }]))
    }
    if (line.includes('merge_requests?')) return ran('[]')
    return ran(answer(e.argv))
  })
  const transitions: Record<string, Array<{ id: string; name: string; to: { name: string; statusCategory: { key: string } } }>> = {
    Backlog: [{ id: '13', name: 'En cours', to: { name: 'En cours 🏃', statusCategory: { key: 'indeterminate' } } }],
    'En relecture': [
      { id: '3', name: 'Fermé', to: { name: 'Fermé 🏁', statusCategory: { key: 'done' } } },
      { id: '41', name: 'MR validée', to: { name: 'Résolu', statusCategory: { key: 'done' } } },
    ],
    Résolu: [{ id: '51', name: 'En attente de validation fonctionnelle', to: { name: 'A recetter', statusCategory: { key: 'indeterminate' } } }],
  }
  on('mcp.call', (_, e) => {
    if (e.tool === 'searchJiraIssuesUsingJql') {
      const nodes = [
        { key: 'PROJ-2', fields: { summary: 'Deux', status: { name: 'Backlog', statusCategory: { key: 'new' } } } },
        { key: 'PROJ-3', fields: { summary: 'Trois', status: { name: 'En relecture', statusCategory: { key: 'indeterminate' } } } },
      ]
      return { value: { content: [{ type: 'text', text: JSON.stringify({ issues: { nodes } }) }], isError: false } }
    }
    if (e.tool === 'executeRead') {
      return { value: { content: [{ type: 'text', text: JSON.stringify({ data: { transitions: transitions[status] ?? [] } }) }], isError: false } }
    }
    if (e.tool === 'transitionJiraIssue') {
      moves.push(String(e.args.transitionId))
      status = { '13': 'En cours', '41': 'Résolu', '51': 'A recetter' }[String(e.args.transitionId)] ?? status
      return { value: { content: [{ type: 'text', text: '{}' }], isError: false } }
    }
    return { value: { content: [{ type: 'text', text: JSON.stringify(ISSUE) }], isError: false } }
  })
  on('prompt.submit', (_, e) => {
    prompts.push(e.text)
    return { text: e.text }
  })
  on('ui.toast', () => ({ value: undefined }))
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'view-work' })
  await ui.press({ key: 'work-fold-start' })
  await ui.press({ key: 'work-fold-close' })

  await ui.press({ key: 'prepare-PROJ-2' })
  expect(prompts[0]).toContain('Démarre le travail sur PROJ-2')

  await ui.press({ key: 'view-work' })
  await ui.press({ key: 'start-PROJ-2' })
  expect(moves).toEqual(['13'])

  status = 'En relecture'
  await ui.press({ key: 'view-work' })
  await ui.press({ key: 'close-PROJ-3' })
  expect((await ui.find({ type: 'Text', text: /^Passer PROJ-3/ }))?.text).toBe('Passer PROJ-3 : MR validée → A recetter ?')
  await ui.press({ key: 'close-confirm-PROJ-3' })
  // Never « Fermé »: each step is named.
  expect(moves).toEqual(['13', '41', '51'])

  await ui.press({ key: 'tidy-PROJ-3' }).catch(() => undefined)
  await ui.unmount()
})

// My work with PROJ-2 to start and PROJ-3 to close (two merged MRs, !8 and !9); the session's stored link
// names PROJ-3 and both MRs. Jira moves the ticket along `jira.status`, refuses the transitions in
// `jira.failing` and offers none from the states in `jira.stuck`; with `jira.isReal`, the steps lead to states
// the path does not name (« MR validée » → Résolu); every transition call and toast recorded.
type CloseJira = { status: string; failing: string[]; stuck: string[]; isReal?: boolean }
const CLOSE_LINK = { mrs: ['gitlab.example.com/acme/app!9', 'gitlab.example.com/acme/app!8'], tickets: ['PROJ-3'], activeMr: null, activeTicket: 'PROJ-3', labels: {}, updatedAt: 0 }

function closeWorld(on: On, jira: CloseJira, moves: string[], toasts: string[], kept: Record<string, unknown>): void {
  world(on, undefined, false, false)
  kept['link:sess-1'] = CLOSE_LINK
  on('session.id', () => ({ value: 'sess-1' }))
  on('store.get', (_, e) => ({ value: kept[e.key] }))
  on('store.set', (_, e) => {
    kept[e.key] = e.value
    return { value: undefined }
  })
  on('store.keys', () => ({ value: Object.keys(kept) }))
  const merged = (iid: number) => ({ iid, title: `MR ${iid}`, state: 'merged', source_branch: `feature/PROJ-3-${iid}`, web_url: `https://gitlab.example.com/acme/app/-/merge_requests/${iid}`, references: { full: `acme/app!${iid}` } })
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    if (line.includes('api user')) return ran('{"username":"me"}')
    if (line.includes('state=merged')) return ran(JSON.stringify([merged(9), merged(8)]))
    if (line.includes('merge_requests?')) return ran('[]')
    return ran(answer(e.argv))
  })
  const transitions: Record<string, Array<{ id: string; name: string; to: { name: string; statusCategory: { key: string } } }>> = {
    Backlog: [{ id: '13', name: 'En cours', to: { name: 'En cours 🏃', statusCategory: { key: 'indeterminate' } } }],
    'En relecture': [
      { id: '3', name: 'Fermé', to: { name: 'Fermé 🏁', statusCategory: { key: 'done' } } },
      { id: '41', name: 'MR validée', to: { name: 'MR validée', statusCategory: { key: 'indeterminate' } } },
    ],
    'MR validée': [{ id: '51', name: 'A recetter', to: { name: 'A recetter 🧪', statusCategory: { key: 'indeterminate' } } }],
  }
  const real: typeof transitions = {
    'En relecture': [
      { id: '3', name: 'Fermé', to: { name: 'Fermé 🏁', statusCategory: { key: 'done' } } },
      { id: '41', name: 'MR validée', to: { name: 'Résolu', statusCategory: { key: 'done' } } },
    ],
    Résolu: [{ id: '51', name: 'En attente de validation fonctionnelle', to: { name: 'A recetter', statusCategory: { key: 'indeterminate' } } }],
  }
  const reached: Record<string, string> = jira.isReal ? { '41': 'Résolu', '51': 'A recetter' } : { '41': 'MR validée', '51': 'A recetter 🧪' }
  const reply = (body: unknown, isError = false) => ({ value: { content: [{ type: 'text', text: typeof body === 'string' ? body : JSON.stringify(body) }], isError } })
  on('mcp.call', (_, e) => {
    if (e.tool === 'searchJiraIssuesUsingJql') {
      const nodes = [
        { key: 'PROJ-2', fields: { summary: 'Deux', status: { name: 'Backlog', statusCategory: { key: 'new' } } } },
        { key: 'PROJ-3', fields: { summary: 'Trois', status: { name: jira.status, statusCategory: { key: 'indeterminate' } } } },
      ]
      return reply({ issues: { nodes } })
    }
    if (e.tool === 'executeRead') {
      const status = (e.args.inputs as { issueIdOrKey?: string } | undefined)?.issueIdOrKey === 'PROJ-2' ? 'Backlog' : jira.status
      const offered = (status === 'Backlog' || !jira.isReal ? transitions : real)[status] ?? []
      return reply({ data: { transitions: jira.stuck.includes(status) ? [] : offered } })
    }
    if (e.tool === 'transitionJiraIssue') {
      const id = String(e.args.transitionId)
      moves.push(id)
      if (jira.failing.includes(id)) return reply('transition refusée', true)
      jira.status = reached[id] ?? jira.status
      return reply({})
    }
    return reply(ISSUE)
  })
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
}

async function closeOpen($: Engine) {
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'view-work' })
  await ui.press({ key: 'work-fold-start' })
  await ui.press({ key: 'work-fold-close' })
  return ui
}

async function pressClose(ui: Awaited<ReturnType<typeof closeOpen>>): Promise<void> {
  await ui.press({ key: 'close-PROJ-3' })
  await ui.press({ key: 'close-confirm-PROJ-3' })
}

test('Commencer names the state reached', { options: OPTIONS }, async ($, on) => {
  const toasts: string[] = []
  closeWorld(on, { status: 'En relecture', failing: [], stuck: [] }, [], toasts, {})
  const ui = await closeOpen($)
  await ui.press({ key: 'start-PROJ-2' })
  expect(toasts).toContain('▶ PROJ-2 → En cours 🏃')
  await ui.unmount()
})

test('Clôturer stops at the failing step and keeps the context', { options: { ...OPTIONS, closeStatus: 'MR validée > A recetter' } }, async ($, on) => {
  const moves: string[] = []
  const toasts: string[] = []
  const kept: Record<string, unknown> = {}
  closeWorld(on, { status: 'En relecture', failing: ['51'], stuck: [] }, moves, toasts, kept)
  const ui = await closeOpen($)
  await pressClose(ui)
  expect(moves).toEqual(['41', '51'])
  const warning = toasts.find(one => one.startsWith('⚠️ PROJ-3 : étape « A recetter »'))
  expect(warning).toBeDefined()
  expect(warning).toContain('(atteint : MR validée)')
  expect(kept['link:sess-1']).toMatchObject({ tickets: ['PROJ-3'] })
  expect((kept['link:sess-1'] as { mrs: string[] }).mrs).toContain('gitlab.example.com/acme/app!9')
  await ui.unmount()
})

test('a second Clôturer resumes after the step already done', { options: { ...OPTIONS, closeStatus: 'MR validée > A recetter' } }, async ($, on) => {
  const moves: string[] = []
  const jira = { status: 'En relecture', failing: [], stuck: ['MR validée'] }
  closeWorld(on, jira, moves, [], {})
  const ui = await closeOpen($)
  await pressClose(ui)
  expect(moves).toEqual(['41'])
  moves.length = 0
  jira.stuck = []
  await pressClose(ui)
  expect(moves).toEqual(['51'])
  await ui.unmount()
})

test('on the real path, a second Clôturer resumes at the failed step and names only the steps left', { options: { ...OPTIONS, closeStatus: 'MR validée > A recetter' } }, async ($, on) => {
  const moves: string[] = []
  const jira: CloseJira = { status: 'En relecture', failing: ['51'], stuck: [], isReal: true }
  closeWorld(on, jira, moves, [], {})
  const ui = await closeOpen($)
  await ui.press({ key: 'close-PROJ-3' })
  expect((await ui.find({ type: 'Text', text: /^Passer PROJ-3/ }))?.text).toBe('Passer PROJ-3 : MR validée → A recetter ?')
  await ui.press({ key: 'close-confirm-PROJ-3' })
  expect(moves).toEqual(['41', '51'])
  moves.length = 0
  jira.failing = []
  await ui.press({ key: 'close-PROJ-3' })
  expect((await ui.find({ type: 'Text', text: /^Passer PROJ-3/ }))?.text).toBe('Passer PROJ-3 : A recetter ?')
  await ui.press({ key: 'close-confirm-PROJ-3' })
  expect(moves).toEqual(['51'])
  await ui.unmount()
})

test('Clôturer removes every merged MR of the work', { options: { ...OPTIONS, closeStatus: 'MR validée > A recetter' } }, async ($, on) => {
  const kept: Record<string, unknown> = {}
  closeWorld(on, { status: 'En relecture', failing: [], stuck: [] }, [], [], kept)
  const ui = await closeOpen($)
  await pressClose(ui)
  const link = kept['link:sess-1'] as { mrs: string[]; tickets: string[] }
  expect(link.mrs).not.toContain('gitlab.example.com/acme/app!9')
  expect(link.mrs).not.toContain('gitlab.example.com/acme/app!8')
  expect(link.tickets).not.toContain('PROJ-3')
  await ui.unmount()
})

test('a ticket already in the last state of the path is closed: out of the view, no transition', { options: { ...OPTIONS, closeStatus: 'MR validée > A recetter' } }, async ($, on) => {
  const moves: string[] = []
  closeWorld(on, { status: 'A recetter 🔍', failing: [], stuck: [] }, moves, [], {})
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'view-work' })
  await ui.press({ key: 'work-fold-start' })
  expect(await ui.find({ type: 'Button', key: 'work-fold-close' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'work-PROJ-3' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'close-PROJ-3' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'work-PROJ-2' })).toBeDefined()
  expect(moves).toEqual([])
  await ui.unmount()
})

test('Commencer refused by Jira: the warning, the list stays and nothing is linked', { options: OPTIONS }, async ($, on) => {
  const moves: string[] = []
  const toasts: string[] = []
  const kept: Record<string, unknown> = {}
  closeWorld(on, { status: 'En relecture', failing: ['13'], stuck: [] }, moves, toasts, kept)
  const ui = await closeOpen($)
  await ui.press({ key: 'start-PROJ-2' })
  expect(moves).toEqual(['13'])
  expect(toasts.some(one => one.startsWith('⚠️ PROJ-2 : '))).toBe(true)
  expect((kept['link:sess-1'] as { tickets: string[] }).tickets).not.toContain('PROJ-2')
  expect(await ui.find({ type: 'Button', key: 'start-PROJ-2' })).toBeDefined()
  await ui.unmount()
})

// My work read from answers that are valid but say nothing: a user without name, a Jira search without issues.
function muteWorld(on: On, user: string, search: string): void {
  world(on, undefined, false, false)
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    if (line.includes('api user')) return ran(user)
    if (line.includes('merge_requests?')) return ran('[]')
    return ran(answer(e.argv))
  })
  on('mcp.call', () => ({ value: { content: [{ type: 'text', text: search }], isError: false } }))
}

test('a Jira search without issues is named in the banner', { options: OPTIONS }, async ($, on) => {
  muteWorld(on, '{"username":"me"}', '{}')
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'view-work' })
  const texts = (await ui.findAll({ type: 'Text' })).map(one => one.text)
  expect(texts.filter(one => one.startsWith('⚠️'))).toEqual(['⚠️ Jira : réponse illisible'])
  await ui.unmount()
})

test('a GitLab user without name is named in the banner', { options: OPTIONS }, async ($, on) => {
  muteWorld(on, '{}', JSON.stringify({ issues: { nodes: [] } }))
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'view-work' })
  const texts = (await ui.findAll({ type: 'Text' })).map(one => one.text)
  expect(texts.filter(one => one.startsWith('⚠️'))).toEqual(['⚠️ GitLab : réponse illisible'])
  await ui.unmount()
})

// My work with one ticket to start (PROJ-2, no MR) and one MR on the checked-out branch: every command
// recorded, the stored link kept, the ticket listed while `listed.isOn`.
function workWorld(on: On, asked: string[], kept: Record<string, unknown> = {}, listed = { isOn: true }): void {
  world(on, undefined, false, false)
  on('session.id', () => ({ value: 'sess-1' }))
  on('store.get', (_, e) => ({ value: kept[e.key] }))
  on('store.set', (_, e) => {
    kept[e.key] = e.value
    return { value: undefined }
  })
  on('store.keys', () => ({ value: Object.keys(kept) }))
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    asked.push(line)
    if (line.includes('api user')) return ran('{"username":"me"}')
    if (line.includes('merge_requests?')) return ran('[]')
    return ran(answer(e.argv))
  })
  on('mcp.call', (_, e) => {
    const nodes = [{ key: 'PROJ-2', fields: { summary: 'Deux', status: { name: 'Backlog', statusCategory: { key: 'new' } } } }]
    const body = e.tool === 'searchJiraIssuesUsingJql' ? { issues: { nodes: listed.isOn ? nodes : [] } } : { issues: { nodes } }
    return { value: { content: [{ type: 'text', text: JSON.stringify(body) }], isError: false } }
  })
}

test('attaching a ticket without MR shows the ticket only, never the branch MR', { options: OPTIONS }, async ($, on) => {
  const asked: string[] = []
  workWorld(on, asked)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'view-work' })
  await ui.press({ key: 'work-fold-start' })
  asked.length = 0
  await ui.press({ key: 'work-PROJ-2' })
  expect(asked.filter(line => line.includes('mr view'))).toEqual([])
  const texts = (await ui.findAll({ type: 'Text' })).map(one => one.text)
  expect(texts.some(one => one.startsWith('🎫 PROJ-2'))).toBe(true)
  expect(texts.some(one => one.startsWith('🔀 !'))).toBe(false)
  expect(texts).toContain('🎫 ticket seul (aucune MR) · 📌 rattachée à la session')
  await ui.unmount()
})

test('a bare /mr after a ticket-only attach follows the branch again', { options: OPTIONS }, async ($, on) => {
  const asked: string[] = []
  const kept: Record<string, unknown> = {}
  workWorld(on, asked, kept)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'view-work' })
  await ui.press({ key: 'work-fold-start' })
  await ui.press({ key: 'work-PROJ-2' })
  expect(kept['link:sess-1']).toMatchObject({ activeMr: '-', activeTicket: 'PROJ-2' })
  asked.length = 0
  await $.command.run(mr(''))
  expect(asked).toContain('glab mr view test/PROJ-1480-gitlab-mr-pane -F json')
  expect(kept['link:sess-1']).toMatchObject({ activeMr: null })
  await ui.unmount()
})

test('clicking a work that left the list does nothing', { options: OPTIONS }, async ($, on) => {
  const asked: string[] = []
  let isGone = false
  workWorld(on, asked)
  // Once gone, the plugin reads an empty list though the drawing still shows the ticket.
  on('state.get', async (_, e, next) => {
    const held = await next(e)
    if (!isGone || e.key !== 'work') return held
    const stored = (held as { value: { value: { shape: string; value: object }; version: number } }).value
    return { value: { ...stored, value: { ...stored.value, value: { ...stored.value.value, items: [] } } } }
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'view-work' })
  await ui.press({ key: 'work-fold-start' })
  expect(await ui.find({ type: 'Button', key: 'work-PROJ-2' })).toBeDefined()
  isGone = true
  asked.length = 0
  await ui.press({ key: 'work-PROJ-2' })
  expect(asked.filter(line => line.startsWith('glab'))).toEqual([])
  expect((await ui.findAll({ type: 'Text' })).some(one => one.text.startsWith('📋 Mes travaux'))).toBe(true)
  await ui.unmount()
})

test('a ticket linked without MR beside a known MR: the context names it, no forget, no "no open MR" line', { options: OPTIONS }, async ($, on) => {
  const asked: string[] = []
  workWorld(on, asked)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr('2645'))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'view-work' })
  await ui.press({ key: 'work-fold-start' })
  await ui.press({ key: 'work-PROJ-2' })
  const texts = (await ui.findAll({ type: 'Text' })).map(one => one.text)
  expect(texts.some(one => one.includes('Aucune MR ouverte'))).toBe(false)
  const select = await ui.find({ type: 'Select', key: 'ctx-mr' })
  expect(select?.props.value).toBe('-')
  expect((select?.props.options as Array<{ value: string; label?: string }>).map(one => ({ ...one, label: one.label?.replace(/\u2007+$/, '') }))).toContainEqual({ value: '-', label: '🎫 ticket seul (aucune MR)' })
  expect(await ui.find({ type: 'Button', key: 'ctx-mr-forget' })).toBeUndefined()
  await ui.unmount()
})

// My work with three lines (PROJ-1 with its MR, PROJ-2 to start, an MR without ticket): Jira answers
// with an error while `jira.isDown`, the transitions wait for `hold.gate`, every command recorded.
// `withClose` adds PROJ-3, in progress in Jira with its merged MR: a work to close.
function threeWorld(on: On, asked: string[], jira = { isDown: false }, hold = { gate: Promise.resolve() }, withClose = false): MockClock {
  const clock = world(on, undefined, false, false)
  const open = (iid: number, branch: string) => ({
    iid,
    title: `${branch} title`,
    state: 'opened',
    draft: false,
    has_conflicts: false,
    source_branch: branch,
    web_url: `https://gitlab.example.com/acme/app/-/merge_requests/${iid}`,
    references: { full: `acme/app!${iid}` },
  })
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    asked.push(line)
    if (line.includes('api user')) return ran('{"username":"me"}')
    if (line.includes('created_by_me&state=opened')) return ran(JSON.stringify([open(10, 'feature/PROJ-1-a'), open(11, 'chore/no-ticket')]))
    if (withClose && line.includes('state=merged')) return ran(JSON.stringify([{ ...open(12, 'feature/PROJ-3-c'), state: 'merged' }]))
    if (line.includes('merge_requests?')) return ran('[]')
    return ran(answer(e.argv))
  })
  on('mcp.call', async (_, e) => {
    if (e.tool === 'searchJiraIssuesUsingJql' && jira.isDown) {
      return { value: { content: [{ type: 'text', text: 'service unavailable' }], isError: true } }
    }
    const nodes = [
      { key: 'PROJ-1', fields: { summary: 'Un', status: { name: 'En cours', statusCategory: { key: 'indeterminate' } } } },
      { key: 'PROJ-2', fields: { summary: 'Deux', status: { name: 'Backlog', statusCategory: { key: 'new' } } } },
      ...(withClose ? [{ key: 'PROJ-3', fields: { summary: 'Trois', status: { name: 'En cours', statusCategory: { key: 'indeterminate' } } } }] : []),
    ]
    if (e.tool === 'searchJiraIssuesUsingJql') return { value: { content: [{ type: 'text', text: JSON.stringify({ issues: { nodes } }) }], isError: false } }
    if (e.tool === 'executeRead') {
      await hold.gate
      const transitions = [{ id: '13', name: 'En cours', to: { name: 'En cours', statusCategory: { key: 'indeterminate' } } }]
      return { value: { content: [{ type: 'text', text: JSON.stringify({ data: { transitions } }) }], isError: false } }
    }
    if (e.tool === 'transitionJiraIssue') return { value: { content: [{ type: 'text', text: '{}' }], isError: false } }
    return { value: { content: [{ type: 'text', text: JSON.stringify(ISSUE) }], isError: false } }
  })
  on('ui.toast', () => ({ value: undefined }))
  on('ui.panes', () => ({ value: [{ id: 'routine', title: 'Routine', isShown: true, isFocused: false, isPlaced: true }] }))
  return clock
}

test('a failing source keeps the last valid list and names the source', { options: OPTIONS }, async ($, on) => {
  const asked: string[] = []
  const jira = { isDown: false }
  threeWorld(on, asked, jira)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'view-work' })
  expect((await ui.findAll({ type: 'Text' })).map(one => one.text)).toContain('📋 Mes travaux · 3')
  jira.isDown = true
  await ui.press({ key: 'work-refresh' })
  const texts = (await ui.findAll({ type: 'Text' })).map(one => one.text)
  expect(texts).toContain('📋 Mes travaux · 3')
  expect(texts.some(one => one.startsWith('⚠️ Jira : '))).toBe(true)
  await ui.unmount()
})

test('glab not signed in: setup message in the banner, nothing breaks', { options: OPTIONS }, async ($, on) => {
  world(on, undefined, false)
  on('process.run', (_, e) => {
    if (e.argv[0] === 'glab') return ran('', 1, 'GET https://gitlab.example.com/api/v4/user: 401 Unauthorized')
    return ran(answer(e.argv))
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr('12'))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'view-work' })
  const texts = (await ui.findAll({ type: 'Text' })).map(one => one.text)
  expect(texts.filter(one => one.startsWith('⚠️'))).toEqual([
    "⚠️ glab n'est pas connecté à gitlab.example.com : glab auth login --hostname gitlab.example.com",
  ])
  await ui.unmount()
})

test('no automatic refresh while an action runs, reload right after', { options: OPTIONS }, async ($, on) => {
  const asked: string[] = []
  const hold = { gate: Promise.resolve() }
  const clock = threeWorld(on, asked, { isDown: false }, hold)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'view-work' })
  await ui.press({ key: 'work-fold-start' })
  const lists = () => asked.filter(line => line.includes('created_by_me&state=opened')).length
  let release = (): void => undefined
  hold.gate = new Promise<void>(resolve => {
    release = resolve
  })
  const pressed = ui.press({ key: 'start-PROJ-2' })
  await clock.settle()
  const before = lists()
  await clock.advance(120_000)
  expect(lists()).toBe(before)
  release()
  await pressed
  await clock.settle()
  expect(lists()).toBe(before + 1)
  await ui.unmount()
})

test('first load with Jira failing: the MRs show as lines of their own, with the banner', { options: OPTIONS }, async ($, on) => {
  const asked: string[] = []
  threeWorld(on, asked, { isDown: true })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'view-work' })
  const texts = (await ui.findAll({ type: 'Text' })).map(one => one.text)
  expect(texts).toContain('sans ticket · !10 🚀')
  expect(texts).toContain('sans ticket · !11 🚀')
  expect(texts.some(one => one.startsWith('⚠️ Jira : '))).toBe(true)
  await ui.unmount()
})

// My work without Jira: an open MR with a key and a merged one; the requests sent to Claude recorded.
function noJiraWorld(on: On, prompts: string[]): void {
  world(on, undefined, false, false)
  const json = (iid: number, branch: string, state: string) => ({
    iid,
    title: `${branch} title`,
    state,
    draft: false,
    has_conflicts: false,
    source_branch: branch,
    web_url: `https://gitlab.example.com/acme/app/-/merge_requests/${iid}`,
    references: { full: `acme/app!${iid}` },
  })
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    if (line.includes('api user')) return ran('{"username":"me"}')
    if (line.includes('created_by_me&state=opened')) return ran(JSON.stringify([json(10, 'feature/PROJ-1-a', 'opened')]))
    if (line.includes('state=merged')) return ran(JSON.stringify([json(9, 'feature/PROJ-3-c', 'merged')]))
    if (line.includes('merge_requests?')) return ran('[]')
    return ran(answer(e.argv))
  })
  on('prompt.submit', (_, e) => {
    prompts.push(e.text)
    return { text: e.text }
  })
  on('ui.toast', () => ({ value: undefined }))
}

test('Jira not set: MR lines only, no Commencer nor Clôturer', { options: { ...OPTIONS, atlassianServer: '' } }, async ($, on) => {
  const prompts: string[] = []
  noJiraWorld(on, prompts)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'view-work' })
  await ui.press({ key: 'work-fold-start' }).catch(() => undefined)
  await ui.press({ key: 'work-fold-close' })
  const keys = (await ui.findAll({ type: 'Button' })).map(one => String(one.key))
  expect(keys.some(one => one.startsWith('start-') || one.startsWith('close-'))).toBe(false)
  expect(keys).toContain('tidy-PROJ-3')
  expect((await ui.find({ type: 'Button', key: 'work-PROJ-3' }))?.props.label).toBe('🔀 feature/PROJ-3-c title')
  await ui.unmount()
})

test('🤖 sends exactly one prompt per press', { options: { ...OPTIONS, atlassianServer: '' } }, async ($, on) => {
  const prompts: string[] = []
  noJiraWorld(on, prompts)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'view-work' })
  await ui.press({ key: 'work-fold-close' })
  await ui.press({ key: 'tidy-PROJ-3' })
  expect(prompts).toEqual([
    'Le travail sur la MR !9 est mergé. Supprime sa branche locale et son espace de travail (worktree) selon les règles du projet, sans rien pousser ni modifier côté GitLab ou Jira.',
  ])
  await ui.press({ key: 'tidy-PROJ-3' })
  expect(prompts.length).toBe(2)
  await ui.unmount()
})

test('the widget shows the three counts in the work view', { options: OPTIONS }, async ($, on) => {
  const asked: string[] = []
  threeWorld(on, asked, { isDown: false }, { gate: Promise.resolve() }, true)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await pane.press({ key: 'view-work' })
  await pane.unmount()
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, placement: 'widget' }, surface: 'desktop' })
  expect((await ui.findAll({ type: 'Text' })).map(one => one.text)).toEqual(['📋 1 à commencer · 2 en cours · 1 à clôturer'])
  expect(await ui.find({ type: 'Button' })).toBeUndefined()
  await ui.unmount()
})

// Today's time estimate of the ticket shown in the session: `kept` is the store (null: no store),
// `isJiraDown` makes every Jira call fail.
type TimerOptions = { kept?: Record<string, unknown> | null; isJiraDown?: boolean; toasts?: string[] }

function timerWorld(on: On, calls: string[], options: TimerOptions = {}): MockClock {
  const clock = world(on, undefined, true, false)
  const kept = options.kept === undefined ? {} : options.kept
  if (kept !== null) {
    on('store.get', (_, e) => ({ value: kept[e.key] }))
    on('store.set', (_, e) => {
      kept[e.key] = e.value
      return { value: undefined }
    })
    on('store.keys', () => ({ value: Object.keys(kept) }))
    on('store.delete', (_, e) => {
      delete kept[e.key]
      return { value: undefined }
    })
  }
  on('session.id', () => ({ value: 'sess-timer' }))
  on('mcp.call', (_, e) => {
    calls.push(`${e.tool} ${JSON.stringify(e.args)}`)
    const body = e.tool === 'executeWrite' ? { id: '1' } : e.tool === 'executeRead' ? { data: { transitions: [] } } : ISSUE
    return { value: { content: [{ type: 'text', text: JSON.stringify(body) }], isError: options.isJiraDown === true } }
  })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('ui.toast', (_, e) => {
    options.toasts?.push(e.text)
    return { value: undefined }
  })
  // The refresh timer asks which panes are shown: none here, so it stays idle.
  on('ui.panes', () => ({ value: [] }))
  return clock
}

const MIN = 60_000

async function estimate($: Engine): Promise<string | undefined> {
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  const shown = (await ui.findAll({ type: 'Text' })).map(one => one.text).find(one => one.includes('(estimé)'))
  await ui.unmount()
  return shown
}

test('the estimate adds the short gaps and skips an absence', { options: OPTIONS }, async ($, on) => {
  const clock = timerWorld(on, [])
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  await $.prompt.submit({ text: 'go' } as PromptSubmitInput)
  await clock.advance(4 * MIN)
  await toolDone($)
  await clock.advance(6 * MIN)
  await toolDone($)
  await clock.advance(30 * MIN) // an absence: longer than 10 minutes, not counted
  await $.prompt.submit({ text: 'back' } as PromptSubmitInput)
  await clock.advance(3 * MIN)
  await toolDone($)
  expect(await estimate($)).toBe("13 min aujourd'hui (estimé)")
})

test('a long tool call counts whole', { options: OPTIONS }, async ($, on) => {
  const clock = timerWorld(on, [])
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  await $.prompt.submit({ text: 'go' } as PromptSubmitInput)
  await clock.advance(15 * MIN)
  await toolDone($, { input: { command: 'make test' } })
  expect(await estimate($)).toBe("15 min aujourd'hui (estimé)")
})

test('a wait before a tool result counts whole, a permission wait included (accepted estimate)', { options: OPTIONS }, async ($, on) => {
  const clock = timerWorld(on, [])
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  await $.prompt.submit({ text: 'go' } as PromptSubmitInput)
  // 40 min awaiting the permission, then a 5 min run: the transcript cannot tell them apart.
  await clock.advance(45 * MIN)
  await toolDone($, { input: { command: 'make deploy' } })
  expect(await estimate($)).toBe("45 min aujourd'hui (estimé)")
})

test('a model request without a new tool result is an ordinary activity: a long gap is an absence', { options: OPTIONS }, async ($, on) => {
  const clock = timerWorld(on, [])
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  await $.prompt.submit({ text: 'go' } as PromptSubmitInput)
  await clock.advance(15 * MIN)
  await step($)
  await clock.advance(4 * MIN)
  await step($)
  expect(await estimate($)).toBe("4 min aujourd'hui (estimé)")
})

test("a subagent's request is an activity, and the transcript is not read for it", { options: OPTIONS }, async ($, on) => {
  const clock = timerWorld(on, [])
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  await $.prompt.submit({ text: 'go' } as PromptSubmitInput)
  const before = reads
  for (let at = 0; at < 4; at += 1) {
    await clock.advance(8 * MIN)
    await step($, 'agent-1')
  }
  expect(reads).toBe(before)
  expect(await estimate($)).toBe("32 min aujourd'hui (estimé)")
})

test('each tool is read once, a call in flight once its result row comes, and a lost cursor starts again', { options: OPTIONS }, async ($, on) => {
  const kept: Record<string, unknown> = {}
  const clock = timerWorld(on, [], { kept })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  await toolDone($, { input: { command: "git commit -m 'PROJ-1475 : x'" } })
  await step($)
  // A call read while in flight, answered by a later result row.
  transcript.push({ role: 'assistant', text: '', uuid: 'row-flight', toolUses: [{ tool_use_id: 'toolu_flight', tool: 'Bash', input: { command: "git commit -m 'PROJ-1476 : y'" } }] })
  await step($)
  transcript.push({ role: 'user', text: '', uuid: 'row-answer', toolUses: [], toolResults: [{ tool_use_id: 'toolu_flight', text: '', isError: false }] })
  await step($)
  // The cursor's row is gone (a rewind): the next reads start again from the newest rows.
  transcript = transcript.filter(row => row.uuid !== 'row-answer')
  await step($)
  await toolDone($, { input: { command: "git commit -m 'PROJ-1477 : z'" } })
  await clock.settle()
  // Read again after the rewind, the first commit would come back before the last one.
  expect((kept['link:sess-timer'] as { tickets: string[] }).tickets).toEqual(['PROJ-1477', 'PROJ-1476', 'PROJ-1475'])
})

test('the end of a turn is an activity: a long wait for the answer is an absence', { options: OPTIONS }, async ($, on) => {
  const clock = timerWorld(on, [])
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  await $.prompt.submit({ text: 'go' } as PromptSubmitInput)
  await clock.advance(4 * MIN)
  await toolDone($)
  await clock.advance(14 * MIN)
  await $.turn.complete({ answer: '', durationMs: 18 * MIN, isAborted: false, turnId: 't1', reason: 'answer' })
  expect(await estimate($)).toBe("4 min aujourd'hui (estimé)")
})

test('Pause then Reprendre during a long tool: only the part after the resume counts', { options: OPTIONS }, async ($, on) => {
  const clock = timerWorld(on, [])
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  await $.prompt.submit({ text: 'go' } as PromptSubmitInput)
  await clock.advance(5 * MIN)
  await toolDone($)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  await clock.advance(5 * MIN)
  await ui.press({ key: 'timer-toggle' })
  await clock.advance(5 * MIN)
  await ui.press({ key: 'timer-toggle' })
  await clock.advance(10 * MIN)
  await toolDone($, { input: { command: 'make test' } })
  await ui.unmount()
  // 5 min before the tool, then the 10 min after the resume.
  expect(await estimate($)).toBe("15 min aujourd'hui (estimé)")
})

test('Imputer during a long tool: its end counts only from the logging', { options: OPTIONS }, async ($, on) => {
  const clock = timerWorld(on, [])
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  await $.prompt.submit({ text: 'go' } as PromptSubmitInput)
  await clock.advance(5 * MIN)
  await toolDone($)
  await clock.advance(5 * MIN)
  await toolDone($)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  await clock.advance(10 * MIN)
  // The 10 min counted before the tool are logged as 15m: nothing left, counting starts again now.
  await ui.press({ key: 'timer-log' })
  await ui.press({ key: 'worklog-confirm' })
  await clock.advance(10 * MIN)
  await toolDone($, { input: { command: 'make test' } })
  await ui.unmount()
  expect(await estimate($)).toBe("10 min aujourd'hui (estimé)")
})

test('the estimate of another day is not shown', { options: OPTIONS }, async ($, on) => {
  const clock = timerWorld(on, [])
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  await $.prompt.submit({ text: 'go' } as PromptSubmitInput)
  await clock.advance(5 * MIN)
  await toolDone($)
  await clock.set(Date.parse('2026-11-27T15:00:00Z'))
  // The pane's time moves on at the next tick.
  await clock.advance(15_000)
  expect(await estimate($)).toBeUndefined()
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, placement: 'widget' }, surface: 'desktop' })
  expect((await ui.findAll({ type: 'Text' })).some(one => one.text.includes('⏱️'))).toBe(false)
  await ui.unmount()
})

test('another session on the same ticket: its more recent activity is not counted twice', { options: OPTIONS }, async ($, on) => {
  const kept: Record<string, unknown> = {}
  const clock = timerWorld(on, [], { kept })
  const key = `time:${dayOf(clock.now())}:PROJ-1480`
  kept[key] = { ms: 30 * MIN, lastAt: clock.now() + 2 * MIN, isPaused: false }
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  await $.prompt.submit({ text: 'go' } as PromptSubmitInput)
  await clock.advance(5 * MIN)
  await toolDone($)
  expect(kept[key]).toEqual({ ms: 33 * MIN, lastAt: clock.now(), isPaused: false })
  expect(await estimate($)).toBe("33 min aujourd'hui (estimé)")
})

test('past midnight the estimate starts again from zero', { options: OPTIONS }, async ($, on) => {
  const clock = timerWorld(on, [])
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  await $.prompt.submit({ text: 'go' } as PromptSubmitInput)
  for (let step = 0; step < 19; step += 1) {
    await clock.advance(5 * MIN)
    await toolDone($)
  }
  await clock.set(Date.parse('2026-11-27T15:00:00Z'))
  await $.prompt.submit({ text: 'next day' } as PromptSubmitInput)
  await clock.advance(5 * MIN)
  await toolDone($)
  expect(await estimate($)).toBe("5 min aujourd'hui (estimé)")
})

test('without a store the estimate is kept between two refreshes', { options: OPTIONS }, async ($, on) => {
  const clock = timerWorld(on, [], { kept: null })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  await $.prompt.submit({ text: 'go' } as PromptSubmitInput)
  await clock.advance(5 * MIN)
  await toolDone($)
  expect(await estimate($)).toBe("5 min aujourd'hui (estimé)")
  await $.command.run(mr(''))
  expect(await estimate($)).toBe("5 min aujourd'hui (estimé)")
})

test('Jira unreachable: nothing is counted', { options: OPTIONS }, async ($, on) => {
  const kept: Record<string, unknown> = {}
  const clock = timerWorld(on, [], { kept, isJiraDown: true })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  await $.prompt.submit({ text: 'go' } as PromptSubmitInput)
  await clock.advance(5 * MIN)
  await toolDone($)
  expect(Object.keys(kept).filter(one => one.startsWith('time:'))).toEqual([])
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, placement: 'widget' }, surface: 'desktop' })
  expect((await ui.findAll({ type: 'Text' })).some(one => one.text.includes('⏱️'))).toBe(false)
  await ui.unmount()
})

test('prune drops the estimates of other days, one key per ticket and day', { options: OPTIONS }, async ($, on) => {
  const kept: Record<string, unknown> = {}
  const clock = timerWorld(on, [], { kept })
  const today = dayOf(clock.now())
  const entry = { ms: MIN, lastAt: null, isPaused: false }
  kept['time:2026-11-20:PROJ-1'] = entry
  kept[`time:${today}`] = { 'PROJ-1': entry }
  kept[`time:${today}:PROJ-9`] = entry
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await clock.settle()
  expect(Object.keys(kept).filter(one => one.startsWith('time:'))).toEqual([`time:${today}:PROJ-9`])
})

test('short gaps add up; pause, reset and Imputer, which takes the logged time off', { options: OPTIONS }, async ($, on) => {
  const calls: string[] = []
  const clock = timerWorld(on, calls)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  await $.prompt.submit({ text: 'go' } as PromptSubmitInput)
  for (let step = 0; step < 19; step += 1) {
    await clock.advance(5 * 60_000)
    await toolDone($)
  }
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.find({ type: 'Text', text: /Fils non résolus/ })
  expect((await ui.findAll({ type: 'Text' })).map(one => one.text)).toContain("1 h 35 min aujourd'hui (estimé)")
  expect((await ui.findAll({ type: 'Text' })).map(one => one.text)).toContain('⏱️ Temps')
  expect((await ui.find({ type: 'Button', key: 'timer-toggle' }))?.props.label).toBe('⏸ Pause')
  expect((await ui.find({ type: 'Button', key: 'timer-log' }))?.props.label).toBe('Imputer 1h 30m')

  await ui.press({ key: 'timer-toggle' })
  await clock.advance(5 * 60_000)
  await toolDone($)
  expect((await ui.findAll({ type: 'Text' })).map(one => one.text)).toContain("1 h 35 min aujourd'hui (estimé) · en pause")
  expect((await ui.find({ type: 'Button', key: 'timer-toggle' }))?.props.label).toBe('Reprendre')
  await ui.press({ key: 'timer-toggle' })

  await ui.press({ key: 'timer-log' })
  expect((await ui.find({ type: 'Text', text: /^Imputer/ }))?.text).toBe('Imputer 1h 30m sur PROJ-1480 ?')
  await ui.press({ key: 'worklog-confirm' })
  expect(calls.some(call => call.includes('"timeSpent":"1h 30m"'))).toBe(true)
  // 1 h 35 logged 1 h 30: 5 minutes are left.
  expect((await ui.findAll({ type: 'Text' })).map(one => one.text)).toContain("5 min aujourd'hui (estimé)")

  await ui.press({ key: 'timer-reset' })
  expect((await ui.findAll({ type: 'Text' })).map(one => one.text).some(one => one.includes('(estimé)'))).toBe(false)
  await ui.unmount()
})

test('at 10:30 the coffee toast shows once a day, whatever the sessions', { options: OPTIONS }, async ($, on) => {
  const kept: Record<string, unknown> = {}
  const toasts: string[] = []
  const clock = timerWorld(on, [], { kept, toasts })
  await clock.set(new Date(2026, 10, 27, 10, 29, 50).getTime())
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await clock.advance(15_000)
  await clock.advance(15_000)
  await clock.advance(15_000)
  expect(toasts.filter(one => one.includes('café'))).toEqual(["Ce serait pas l'heure d'un café ☕?"])
  expect(kept['egg:coffee']).toBe('2026-11-27')
})

test('an easter egg also shows at the top of the pane, until ✕', { options: OPTIONS }, async ($, on) => {
  const kept: Record<string, unknown> = {}
  const clock = timerWorld(on, [], { kept })
  await clock.set(new Date(2026, 10, 27, 10, 29, 50).getTime())
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.command.run(mr(''))
  await clock.advance(15_000)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /café/ }))?.text).toBe("Ce serait pas l'heure d'un café ☕?")
  await ui.press({ key: 'egg-close' })
  expect(await ui.find({ type: 'Text', text: /café/ })).toBeUndefined()
  await ui.unmount()
})


// Another mod calling the noun routine lends, as session-manager does.
const CALLER: Plugin = {
  name: 'caller',
  register: on => {
    // At its session start it opens routine's pane, then closes it.
    on('session.start', async ($, e, next) => {
      const started = await next(e)
      if ((await $.routine.togglePane()) && !(await $.routine.togglePane())) $.ui.log('toggled')
      return started
    })
  },
}

test('$.routine.togglePane opens the pane for another mod, then closes it once shown', { options: OPTIONS, plugins: [CALLER] }, async ($, on) => {
  mock.clock(on, { now: Date.parse('2026-11-26T15:00:00Z') })
  on('command.register', () => ({ value: { command: 'mr' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', () => ran('', 1, 'not a repository'))
  let shown = false
  const calls: string[] = []
  on('ui.open', (_, e) => {
    calls.push(`open ${e.id}`)
    shown = true
    return { value: { isPlaced: true } }
  })
  on('ui.close', (_, e) => {
    calls.push(`close ${e.id}`)
    shown = false
    return { value: undefined }
  })
  on('ui.panes', () => ({ value: shown ? [{ id: 'routine', title: 'Routine', isShown: true, isFocused: false, isPlaced: true }] : [] }))
  await $.session.start({ cwd: '/elsewhere', surface: 'terminal', isInteractive: true })
  expect(calls).toEqual(['open routine', 'close routine'])
})

test('$.routine.togglePane brings the pane forward from behind another tab', { options: OPTIONS, plugins: [CALLER] }, async ($, on) => {
  mock.clock(on, { now: Date.parse('2026-11-26T15:00:00Z') })
  on('command.register', () => ({ value: { command: 'mr' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', () => ran('', 1, 'not a repository'))
  let pane: 'none' | 'behind' | 'shown' = 'behind'
  const calls: string[] = []
  on('ui.open', (_, e) => {
    calls.push(`open ${e.id}`)
    pane = 'shown'
    return { value: { isPlaced: true } }
  })
  on('ui.close', (_, e) => {
    calls.push(`close ${e.id}`)
    pane = 'none'
    return { value: undefined }
  })
  on('ui.panes', () => ({ value: pane === 'none' ? [] : [{ id: 'routine', title: 'Routine', isShown: pane === 'shown', isFocused: false, isPlaced: true }] }))
  await $.session.start({ cwd: '/elsewhere', surface: 'terminal', isInteractive: true })
  // Behind a tab: brought forward (closed, reopened), then closed once shown.
  expect(calls).toEqual(['close routine', 'open routine', 'close routine'])
})

test("the repository's .git/claude-mods/routine.json replaces the options it gives", { options: OPTIONS }, async ($, on) => {
  const asked: string[] = []
  const read: string[] = []
  const opened: string[] = []
  mock.clock(on, { now: 0 })
  on('command.register', () => ({ value: { command: 'mr' } }))
  on('ui.open', (_, e) => {
    opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_, e) => {
    asked.push(e.argv.join(' '))
    if (e.argv.includes('--git-common-dir')) return ran('/repo/.git\n', 0, '')
    return ran('origin\tgit@gitlab.example.com:acme/app.git (fetch)\n', 0, '')
  })
  on('fs.read', (_, e) => {
    read.push(e.path)
    // Another GitLab host than the repository's: under the global options it would be followed.
    return { value: '{"gitlabHost": "gitlab.other.com"}' }
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  expect(read).toEqual(['/repo/.git/claude-mods/routine.json'])
  expect(asked).toEqual(['git rev-parse --path-format=absolute --git-common-dir', 'git remote -v'])
  expect(opened).toEqual([])
})
