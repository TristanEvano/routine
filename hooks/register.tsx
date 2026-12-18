import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { COFFEE_TEXT, VIBE_TEXT, isCoffeeTime, isVibeRoll } from './eggs'
import { DEFAULTS, detectPrefix, isJiraOn, isSentryOn, jiraServerFrom, jiraSiteFrom, prefixFor, readConfig, remoteHost, sameStatus, sentryLinkPattern, statusNames, ticketPattern, withJira, withRepository } from './config'
import type { Config } from './config'
import { NO_MR, apply, emptyLink, forget, fromBash, fromJiraTool, fromPrompt, isSessionLink } from './context'
import type { Detected } from './context'
import { finishedTools } from './observe'
import type { Called, FinishedTool } from './observe'
import { clean, firstLine, text } from './text'
import type { Json } from './text'
import { addActivity, addSpan, afterLogging, dayOf, durationMs, emptyEntry, isLoggableDuration, isTimerEntry, midnightOf, pause, quarterDuration, reset, resume } from './timer'
import type { TimerEntry } from './timer'
import { claudeRequest, closeQuestion, DRAFT_PREFIX, groupCounts, groupWork, matchTransition, ownTicketKey, pickStartTransition, remainingSteps, workMr } from './work'
import type { JiraTicket, Transition } from './work'
import type {
  Comment,
  DiffStats,
  JiraIssue,
  JobCounts,
  MergeRequest,
  MrSnapshot,
  Pipeline,
  SentryIssue,
  SessionLink,
  Thread,
  WorkItem,
  WorkMr,
  WorkSnapshot,
} from '../types'

const PANE = 'routine'
const TITLE = 'Routine'
const TICK_MS = 15_000
const IDLE_REFRESH_MS = 90_000
const RUNNING_REFRESH_MS = 20_000
const JIRA_TTL_MS = 5 * 60_000
const REFRESH_AFTER = /\b(git\b[^\n|;&]*\bpush|glab\s+(mr|api|ci))\b/
// Servers and hosts come from the options (config.ts). The Atlassian and Sentry servers are called by
// the exact name set there: a call from a mod asks no permission, so no look-alike name is ever tried.
// Left empty, the Atlassian server is the first one whose getJiraIssue tool the session lists.
const LINK_TTL_MS = 30 * 24 * 3600_000
const MAX_PAGES = 10
// The desktop app's own panes (diff, file), shown through its ccd_view MCP server.
const VIEW_SERVER = 'ccd_view'
// Sentry issues read from one ticket, at most.
const SENTRY_MAX = 3
// The options in force, set by register, with the Atlassian server and Jira site detected when left empty.
let config: Config = DEFAULTS
// The session's Jira detection, kept once it got an answer (null: not tried, or to try again).
let jiraDetection: Promise<void> | null = null
// Counts session starts: a detection begun before the last one writes nothing.
let jiraGeneration = 0
const COMMENTS_SHOWN = 5
// Width, in cells, of the label column in front of the pane's lists.
const FIELD_WIDTH = 12
// Every list of the pane draws at one width, cut by the box around it: a Select alone is as wide as its text.
const SELECT_WIDTH = 34
const CONTEXT_LABEL_MAX = 40
const JIRA_DESCRIPTION_MAX = 4_000

const snapshot = atom({ plugin: 'routine', key: 'snapshot' } as const, null, {
  shape: 'snapshot-18',
})
const isLoading = atom({ plugin: 'routine', key: 'isLoading' } as const, false)
const isJiraOpen = atom({ plugin: 'routine', key: 'isJiraOpen' } as const, false)
// Folded by default; the tag declines the open state an earlier version stored.
const isThreadsOpen = atom({ plugin: 'routine', key: 'isThreadsOpen' } as const, false, {
  shape: 'folded-1',
})
const isCommentsOpen = atom({ plugin: 'routine', key: 'isCommentsOpen' } as const, false, {
  shape: 'folded-1',
})
// The session's MRs and tickets; mirrored in $.store under the session id, so a restart keeps it.
const linkRef = atom({ plugin: 'routine', key: 'link' } as const, null, { shape: 'link-1' })
// The pipeline button: asking to confirm, or the rerun under way.
const rerun = atom({ plugin: 'routine', key: 'rerun' } as const, 'idle')
// The update button: asking to confirm, or the rebase request under way.
const rebase = atom({ plugin: 'routine', key: 'rebase' } as const, 'idle')
const isTogglingDraft = atom({ plugin: 'routine', key: 'isTogglingDraft' } as const, false)
const isLoggingWork = atom({ plugin: 'routine', key: 'isLoggingWork' } as const, false)
// Imputation and Sentry state changes wait for a confirm, naming what they act on.
// Spike: which view the pane shows, and the overview of the person's work.
const viewRef = atom({ plugin: 'routine', key: 'view' } as const, 'session')
const workRef = atom({ plugin: 'routine', key: 'work' } as const, null, { shape: 'work-2' })
const workOpen = atom({ plugin: 'routine', key: 'workOpen' } as const, { start: false, progress: true, close: false }, { shape: 'folds-1' })
const workBusy = atom({ plugin: 'routine', key: 'workBusy' } as const, null)
const closingRef = atom({ plugin: 'routine', key: 'closing' } as const, null)
// Where a stopped Clôturer left each ticket: the next press resumes there.
const closeProgress = atom({ plugin: 'routine', key: 'closeProgress' } as const, {})
const isWorkLoading = atom({ plugin: 'routine', key: 'isWorkLoading' } as const, false)
// Today's time estimate of the ticket shown (mirror of the store, for drawing).
const timerRef = atom({ plugin: 'routine', key: 'timer' } as const, null, { shape: 'timer-2' })
const pendingRef = atom({ plugin: 'routine', key: 'pending' } as const, null)
const isMovingJira = atom({ plugin: 'routine', key: 'isMovingJira' } as const, false)
// The Sentry issue whose state is being changed.
const movingSentry = atom({ plugin: 'routine', key: 'movingSentry' } as const, null)
// The newest transcript row read for finished tools (its uuid).
const seenRef = atom({ plugin: 'routine', key: 'seen' } as const, null)
// The time the pane draws with (ages, today's estimate): moved on by the tick once a minute. Reading the clock while
// drawing made the engine redraw the pane every second, and the pointer's hover flickered.
const drawnAtRef = atom({ plugin: 'routine', key: 'drawnAt' } as const, 0)
const DRAWN_AT_STEP_MS = 60_000
// An easter egg shown at the top of the pane (a toast alone may not be drawn), until ✕ or a minute has passed.
const eggRef = atom({ plugin: 'routine', key: 'egg' } as const, null)
const EGG_SHOWN_MS = 60_000

// Icons, one meaning each across the pane:
// ✅ done and fine · ❌ failed · ⚠️ tolerated failure or warning · 🔄 running (pipeline, job)
// ⏳ waiting (job, reviewer) · 🔁 retry · ⤴️ rebase · ❗ changes asked · 📈 occurrences · 🚀 ready.
// 🤖 asks Claude (the only actions that spend tokens) · ▶ start · ✔ close (not ✅ « done and fine »)
// 📋 my work · 🧭 session · ⏸ pause the estimate · ↺ reset it.
// An action under way is a dim line ending in « … », without an icon.
const PIPELINE: Record<string, { icon: string; label: string; color: string }> = {
  success: { icon: '✅', label: 'réussie', color: 'success' },
  failed: { icon: '❌', label: 'en échec', color: 'error' },
  running: { icon: '🔄', label: 'en cours', color: 'suggestion' },
  pending: { icon: '⏳', label: 'en attente', color: 'warning' },
  created: { icon: '⏳', label: 'créée', color: 'warning' },
  preparing: { icon: '⏳', label: 'en préparation', color: 'warning' },
  waiting_for_resource: { icon: '⏳', label: 'attend un runner', color: 'warning' },
  canceled: { icon: '⛔', label: 'annulée', color: 'inactive' },
  skipped: { icon: '⏭️', label: 'ignorée', color: 'inactive' },
  manual: { icon: '✋', label: 'manuelle', color: 'warning' },
}

const REVIEW_STATE: Record<string, { icon: string; label: string; color: string }> = {
  unreviewed: { icon: '⏳', label: 'en attente', color: 'inactive' },
  reviewed: { icon: '💬', label: 'relu, sans approbation', color: 'suggestion' },
  requested_changes: { icon: '❗', label: 'modifications demandées', color: 'warning' },
  approved: { icon: '✅', label: 'approuvé', color: 'success' },
  unapproved: { icon: '↩️', label: 'approbation retirée', color: 'warning' },
}

const MERGE_STATUS: Record<string, string> = {
  mergeable: '✅ fusionnable',
  can_be_merged: '✅ fusionnable',
  draft_status: '📝 draft',
  ci_must_pass: '🚦 attend la pipeline',
  ci_still_running: '🚦 pipeline en cours',
  discussions_not_resolved: '🧵 fils à résoudre',
  not_approved: '👀 approbation requise',
  conflict: '⚔️ conflits',
  need_rebase: '⤴️ rebase requis',
  checking: '🔎 vérification',
  unchecked: '🔎 non vérifiée',
}

// Jira issue types (French and English names), by lower-cased name.
const ISSUE_TYPE_ICON: Record<string, string> = {
  epic: '⚡',
  story: '📖',
  'tâche technique': '🔧',
  tâche: '☑️',
  'sous-tâche': '🧩',
  bug: '🐛',
  'analyse (spike)': '🔬',
  'qality test': '🧪',
  'retour recette': '🔁',
  'retour de recette': '🔁',
  'carnet de bob': '👷',
  'maj produit': '📦',
}

function issueTypeIcon(type: string): string {
  return ISSUE_TYPE_ICON[type.trim().toLowerCase()] ?? '🏷️'
}

// Markdown from Jira: a file: link would open a local file on a click.
function safeMarkdown(value: string): string {
  return value.replace(/\]\(\s*<?\s*file:[^)]*\)/gi, '](#)').replace(/<file:[^>]*>/gi, '')
}

function ago(now: number, at: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds < 60) return "à l'instant"
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `il y a ${minutes} min`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `il y a ${hours} h`
  return `il y a ${Math.round(hours / 24)} j`
}

function duration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const rest = total % 60
  if (hours > 0) return `${hours} h ${String(minutes).padStart(2, '0')} min`
  if (minutes > 0) return `${minutes} min ${String(rest).padStart(2, '0')} s`
  return `${rest} s`
}

// A day's estimate, to the minute: the seconds would only add noise.
function minutes(ms: number): string {
  const total = Math.floor(Math.max(0, ms) / 60_000)
  if (total === 0) return "moins d'1 min"
  const hours = Math.floor(total / 60)
  return hours > 0 ? `${hours} h ${String(total % 60).padStart(2, '0')} min` : `${total} min`
}

// Lenient readers for the secondary calls: an unreadable answer is ignored, not fatal to the pane.
function parseList(value: string): Json[] {
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? (parsed as Json[]) : []
  } catch {
    return []
  }
}

function parseObject(value: string): Json {
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Json) : {}
  } catch {
    return {}
  }
}

function usernames(value: unknown): string[] {
  return Array.isArray(value)
    ? (value as Json[]).map(person => text(person.username)).filter(name => name !== '')
    : []
}

// Finished jobs, whatever their outcome (tolerated failures included).
function finishedJobs(pipeline: Pipeline): number {
  const counts = pipeline.counts
  return counts.success + counts.failed + counts.tolerated + counts.skipped + counts.canceled
}

function splitPath(path: string): { dir: string; file: string } {
  const slash = path.lastIndexOf('/')
  return slash < 0 ? { dir: '', file: path } : { dir: path.slice(0, slash + 1), file: path.slice(slash + 1) }
}

function instant(value: unknown): number | null {
  const at = Date.parse(text(value))
  return Number.isNaN(at) ? null : at
}

// What to do when glab is missing or not signed in, read from its error; null for any other error.
function glabSetup(err: string): string | null {
  const host = config.gitlabHost || gitlabRemoteHost
  const login = host ? `glab auth login --hostname ${host}` : 'glab auth login'
  if (/ENOENT|executable file not found|command not found|cannot start|no such file/i.test(err)) {
    return `glab introuvable : installez-le (https://gitlab.com/gitlab-org/cli), puis ${login}`
  }
  if (/401|unauthori[sz]ed|not (logged|authenticated)|authentication required|token/i.test(err)) {
    return `glab n'est pas connecté${host ? ` à ${host}` : ''} : ${login}`
  }
  return null
}

// The host of the session's first remote, for the setup messages when no GitLab host is set.
let gitlabRemoteHost = ''

// The repository's folder name: a worktree under .claude/worktrees/ counts as the repository above it.
async function repositoryName($: EngineInterface, folder: string): Promise<string> {
  const marker = '/.claude/worktrees/'
  if (folder.includes(marker)) {
    return folder.slice(0, folder.indexOf(marker)).split('/').filter(Boolean).pop() ?? ''
  }
  const top = await $.process.run(['git', 'rev-parse', '--show-toplevel'], { cwd: folder, timeoutMs: 5_000 }).catch(() => null)
  return top?.exitCode === 0 ? (top.stdout.trim().split('/').filter(Boolean).pop() ?? '') : ''
}

// The text of the repository's .git/claude-mods/routine.json (shared by the clone and its worktrees), null when none.
async function repositoryFile($: EngineInterface, folder: string): Promise<string | null> {
  const common = await $.process
    .run(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: folder, timeoutMs: 5_000 })
    .catch(() => null)
  if (common?.exitCode !== 0 || common.stdout.trim() === '') return null
  const file = await $.fs.read(`${common.stdout.trim()}/claude-mods/routine.json`).catch(() => null)
  return typeof file === 'string' ? file : null
}

// The ticket prefix of the session's repository: the options first, else the commits and branches.
async function resolvePrefix($: EngineInterface, folder: string): Promise<string> {
  const named = prefixFor(config.ticketPrefixes, await repositoryName($, folder))
  if (named !== '') return named
  const history = await $.process
    .run(['git', 'log', '-200', '--format=%s'], { cwd: folder, timeoutMs: 5_000 })
    .catch(() => null)
  const branches = await $.process
    .run(['git', 'for-each-ref', '--count=200', '--format=%(refname:short)', 'refs/heads', 'refs/remotes'], {
      cwd: folder,
      timeoutMs: 5_000,
    })
    .catch(() => null)
  return detectPrefix(`${history?.stdout ?? ''}\n${branches?.stdout ?? ''}`)
}

async function glab(
  $: EngineInterface,
  cwd: string,
  args: string[],
): Promise<{ ok: boolean; out: string; err: string }> {
  const run = await $.process
    .run(['glab', ...args], { cwd, timeoutMs: 20_000 })
    .catch(error => ({ exitCode: 1, stdout: '', stderr: String(error) }))

  return { ok: run.exitCode === 0, out: run.stdout, err: clean(run.stderr).trim() }
}

// A GitLab list, page by page (100 a page, MAX_PAGES at most): one page would cut a long pipeline or MR.
async function glabList(
  $: EngineInterface,
  cwd: string,
  path: string,
): Promise<{ ok: boolean; items: Json[]; err: string }> {
  const items: Json[] = []
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const separator = path.includes('?') ? '&' : '?'
    const run = await glab($, cwd, ['api', `${path}${separator}per_page=100&page=${page}`])
    if (!run.ok) {
      return { ok: false, items, err: run.err }
    }
    let batch: Json[]
    try {
      const parsed: unknown = JSON.parse(run.out)
      if (!Array.isArray(parsed)) throw new Error('not a list')
      batch = parsed as Json[]
    } catch {
      return { ok: false, items, err: 'réponse illisible de GitLab' }
    }
    items.push(...batch)
    if (batch.length < 100) {
      break
    }
  }

  return { ok: true, items, err: '' }
}

// One page of a GitLab list (100 at most): the overview reads no further.
async function glabPage(
  $: EngineInterface,
  path: string,
): Promise<{ ok: boolean; items: Json[]; err: string }> {
  const separator = path.includes('?') ? '&' : '?'
  const run = await glab($, cwd, ['api', `${path}${separator}per_page=100&page=1`])
  if (!run.ok) return { ok: false, items: [], err: run.err }
  try {
    const parsed: unknown = JSON.parse(run.out)
    if (!Array.isArray(parsed)) throw new Error('not a list')
    return { ok: true, items: parsed as Json[], err: '' }
  } catch {
    return { ok: false, items: [], err: 'réponse illisible de GitLab' }
  }
}

// The diff's size, read again only when the MR's head commit changes.
let diffCache: { key: string; stats: DiffStats } | null = null

async function loadDiff(
  $: EngineInterface,
  cwd: string,
  project: string,
  iid: number,
  sha: string,
): Promise<DiffStats | null> {
  const key = `${project}/${iid}@${sha}`
  if (diffCache?.key === key) {
    return diffCache.stats
  }
  const listed = await glabList($, cwd, `projects/${project}/merge_requests/${iid}/diffs`)
  if (!listed.ok) {
    return null
  }
  const stats: DiffStats = { files: listed.items.length, additions: 0, deletions: 0, isPartial: false }
  for (const file of listed.items) {
    const diff = typeof file.diff === 'string' ? file.diff : ''
    if (file.too_large === true || file.collapsed === true || (diff === '' && file.deleted_file !== true)) {
      stats.isPartial = true
    }
    for (const line of diff.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) stats.additions += 1
      else if (line.startsWith('-') && !line.startsWith('---')) stats.deletions += 1
    }
  }
  diffCache = { key, stats }

  return stats
}

// Reviewers with their state (…/reviewers), and approvers who are not reviewers (…/approvals).
async function loadReviews(
  $: EngineInterface,
  cwd: string,
  project: string,
  iid: number,
  reviewers: string[],
): Promise<{ reviews: Array<{ username: string; state: string }>; isApproved: boolean }> {
  const reviews = reviewers.map(username => ({ username, state: 'unreviewed' }))
  const listed = await glab($, cwd, ['api', `projects/${project}/merge_requests/${iid}/reviewers`])
  if (listed.ok) {
    for (const one of parseList(listed.out)) {
      const username = text((one.user as Json | undefined)?.username)
      const state = text(one.state) || 'unreviewed'
      const known = reviews.find(review => review.username === username)
      if (known) known.state = state
      else if (username !== '') reviews.push({ username, state })
    }
  }
  let isApproved = false
  const approvals = await glab($, cwd, ['api', `projects/${project}/merge_requests/${iid}/approvals`])
  if (approvals.ok) {
    const data = parseObject(approvals.out)
    isApproved = data.approved === true
    for (const one of (data.approved_by as Json[] | undefined) ?? []) {
      const username = text((one.user as Json | undefined)?.username)
      const known = reviews.find(review => review.username === username)
      if (known) known.state = 'approved'
      else if (username !== '') reviews.push({ username, state: 'approved' })
    }
  }

  return { reviews, isApproved }
}

// What changes slowly (lag on the target, reviews, approvals): read again after SLOW_TTL_MS or a new commit.
const SLOW_TTL_MS = 60_000
let slowCache: {
  key: string
  at: number
  behindBy: number | null
  reviews: Array<{ username: string; state: string }>
  isApproved: boolean
} | null = null

async function loadSlow(
  $: EngineInterface,
  cwd: string,
  project: string,
  iid: number,
  state: string,
  sha: string,
  reviewers: string[],
  now: number,
): Promise<{ behindBy: number | null; reviews: Array<{ username: string; state: string }>; isApproved: boolean }> {
  const key = `${project}/${iid}@${sha}/${state}/${reviewers.join(',')}`
  if (slowCache?.key === key && now - slowCache.at < SLOW_TTL_MS) {
    return slowCache
  }
  // Commits the target has that the source lacks: GitLab counts them only when asked.
  let behindBy: number | null = null
  if (state === 'opened') {
    const counted = await glab($, cwd, ['api', `projects/${project}/merge_requests/${iid}?include_diverged_commits_count=true`])
    if (counted.ok) {
      const value = parseObject(counted.out).diverged_commits_count
      behindBy = typeof value === 'number' ? value : null
    }
  }
  const { reviews, isApproved } = await loadReviews($, cwd, project, iid, reviewers)
  slowCache = { key, at: now, behindBy, reviews, isApproved }

  return slowCache
}

async function loadPipeline(
  $: EngineInterface,
  cwd: string,
  project: string,
  head: Json,
): Promise<Pipeline> {
  const counts: JobCounts = {
    success: 0,
    failed: 0,
    tolerated: 0,
    running: 0,
    pending: 0,
    skipped: 0,
    canceled: 0,
    manual: 0,
  }
  const failedJobs: string[] = []
  const toleratedJobs: string[] = []
  const runningJobs: string[] = []
  const jobs = await glabList($, cwd, `projects/${project}/pipelines/${String(head.id)}/jobs`)
  if (jobs.ok) {
    for (const job of jobs.items) {
      const status = text(job.status)
      const name = text(job.name)
      if (status === 'success') counts.success += 1
      else if (status === 'failed' && job.allow_failure === true) {
        counts.tolerated += 1
        toleratedJobs.push(name)
      } else if (status === 'failed') {
        counts.failed += 1
        failedJobs.push(name)
      } else if (status === 'running') {
        counts.running += 1
        runningJobs.push(name)
      } else if (status === 'skipped') counts.skipped += 1
      else if (status === 'canceled') counts.canceled += 1
      else if (status === 'manual') counts.manual += 1
      else counts.pending += 1
    }
  }
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0)

  return {
    id: Number(head.id),
    source: text(head.source),
    status: text(head.status),
    startedAt: instant(head.started_at),
    finishedAt: instant(head.finished_at),
    durationSeconds: typeof head.duration === 'number' ? head.duration : null,
    url: text(head.web_url),
    counts,
    total,
    failedJobs,
    toleratedJobs,
    runningJobs,
  }
}

// Fills the Atlassian server and Jira site the options leave empty, from the first connector exposing
// getJiraIssue; nothing found leaves Jira off. Tried again until a connector is listed and answers.
async function ensureJira($: EngineInterface): Promise<void> {
  if (isJiraOn(config)) return
  jiraDetection ??= detectJira($)
  await jiraDetection
}

async function detectJira($: EngineInterface): Promise<void> {
  const generation = jiraGeneration
  const names = await $.tool
    .list()
    .then(tools => tools.map(tool => tool.name))
    .catch(() => [] as string[])
  const server = config.atlassianServer || jiraServerFrom(names) || ''
  const site = server === '' ? null : config.jiraSite || (await accessibleSite($, server))
  if (generation !== jiraGeneration) return
  if (site === null) {
    jiraDetection = null
    return
  }
  config = withJira(config, server, site)
}

// The Jira site the connector gives access to, '' when it answers none, null when the call failed.
async function accessibleSite($: EngineInterface, server: string): Promise<string | null> {
  const result = await $.mcp.call(server, 'getAccessibleAtlassianResources', {}).catch(() => null)
  if (result === null || result.isError) return null
  return jiraSiteFrom(result.content.map(block => (block.type === 'text' ? block.text : '')).join('')) ?? ''
}

// One call on the Atlassian connector.
async function atlassian(
  $: EngineInterface,
  tool: string,
  args: Record<string, unknown>,
): Promise<{ data: Json | null; error: string | null }> {
  const missing = `connecteur Atlassian « ${config.atlassianServer} » indisponible : connectez-le via /mcp, ou réglez son nom dans les options de routine (/config)`
  try {
    const result = await $.mcp.call(config.atlassianServer, tool, { cloudId: config.jiraSite, ...args })
    const body = result.content.map(block => (block.type === 'text' ? block.text : '')).join('')
    if (result.isError) {
      return { data: null, error: /unknown|not (found|connected)|no such|disconnected/i.test(body) ? missing : firstLine(body || 'erreur du connecteur Atlassian') }
    }
    const data = JSON.parse(body) as Json
    const failure = data.data as Json | undefined
    if (failure && typeof failure.error === 'string') {
      return { data: null, error: firstLine(text(failure.message) || failure.error) }
    }

    return { data, error: null }
  } catch (error) {
    return { data: null, error: /unknown|not (found|connected)|no such|disconnected|server/i.test(String(error)) ? missing : `connecteur Atlassian : ${firstLine(String(error))}` }
  }
}

// The Sentry issues a ticket links to (its description), read through the sentry MCP server.
async function loadSentry($: EngineInterface, description: string): Promise<SentryIssue[]> {
  if (!isSentryOn(config)) {
    return []
  }
  const urls = [...new Set(description.match(sentryLinkPattern(config)) ?? [])].slice(0, SENTRY_MAX)
  const issues: SentryIssue[] = []
  for (const url of urls) {
    const fallback: SentryIssue = {
      url,
      shortId: url.replace(/\/$/, '').split('/').pop() ?? url,
      title: '',
      status: '',
      substatus: '',
      occurrences: 0,
      users: 0,
      lastSeen: null,
      error: null,
    }
    try {
      const result = await $.mcp.call(config.sentryServer, 'get_issue_details', { issueUrl: url })
      const body = result.content.map(block => (block.type === 'text' ? block.text : '')).join('')
      if (result.isError) {
        issues.push({ ...fallback, error: firstLine(body || 'erreur du serveur Sentry') })
        continue
      }
      const issue = ((JSON.parse(body) as Json).issue ?? {}) as Json
      issues.push({
        url: text(issue.url).startsWith(`https://${config.sentryHost}/`) ? text(issue.url) : url,
        shortId: text(issue.shortId) || fallback.shortId,
        title: firstLine(text(issue.title), 140),
        status: text(issue.status),
        substatus: text(issue.substatus),
        occurrences: typeof issue.occurrences === 'number' ? issue.occurrences : 0,
        users: typeof issue.usersImpacted === 'number' ? issue.usersImpacted : 0,
        lastSeen: instant(issue.lastSeen),
        error: null,
      })
    } catch (error) {
      issues.push({
        ...fallback,
        error: /unknown|not (found|connected)|no such|disconnected|server/i.test(String(error))
          ? `serveur MCP « ${config.sentryServer} » indisponible : connectez-le via /mcp, ou réglez son nom dans les options de routine`
          : `Sentry : ${firstLine(String(error))}`,
      })
    }
  }

  return issues
}

async function loadJira($: EngineInterface, key: string): Promise<JiraIssue> {
  const url = `https://${config.jiraSite}/browse/${key}`
  const empty: JiraIssue = {
    key,
    url,
    summary: null,
    status: null,
    statusCategory: null,
    type: null,
    assignee: null,
    description: null,
    transitions: [],
    timeSpent: null,
    sentry: [],
    isReachable: false,
    error: null,
  }
  const fetched = await atlassian($, 'getJiraIssue', { issueIdOrKey: key, view: 'evidence' })
  const nodes = (fetched.data?.issues as Json | undefined)?.nodes as Json[] | undefined
  const issue = nodes?.[0]
  const fields = issue?.fields as Json | undefined
  if (!fields) {
    return { ...empty, error: fetched.error ?? 'ticket introuvable' }
  }
  const status = fields.status as Json | undefined
  const description = text(fields.description)

  const listed = await atlassian($, 'executeRead', {
    name: 'listJiraIssueTransitions',
    inputs: { issueIdOrKey: key },
  })
  const transitions = (
    ((listed.data?.data as Json | undefined)?.transitions as Json[] | undefined) ?? []
  )
    .filter(transition => transition.isAvailable !== false)
    .map(transition => ({
      id: text(transition.id),
      name: text(transition.name),
      to: text((transition.to as Json | undefined)?.name) || text(transition.name),
    }))

  return {
    ...empty,
    url: text(issue?.webUrl) || url,
    summary: text(fields.summary) || null,
    status: text(status?.name) || null,
    statusCategory: text((status?.statusCategory as Json | undefined)?.key) || null,
    type: text((fields.issuetype as Json | undefined)?.name) || null,
    assignee: text((fields.assignee as Json | undefined)?.displayName) || null,
    description:
      description.length > JIRA_DESCRIPTION_MAX
        ? safeMarkdown(`${description.slice(0, JIRA_DESCRIPTION_MAX)}\n\n…`)
        : safeMarkdown(description) || null,
    transitions,
    timeSpent: text((fields.timetracking as Json | undefined)?.timeSpent) || null,
    sentry: await loadSentry($, description),
    isReachable: true,
    error: listed.error ? `transitions : ${listed.error}` : null,
  }
}

async function jiraFor(
  $: EngineInterface,
  key: string | null,
  previous: MrSnapshot | null,
  checkedAt: number,
): Promise<JiraIssue | null> {
  if (key !== null) await ensureJira($)
  if (key === null || !isJiraOn(config)) {
    return null
  }
  const kept = previous?.jira
  if (kept?.key === key && kept.error === null && checkedAt - jiraFetchedAt < JIRA_TTL_MS) {
    return kept
  }
  jiraFetchedAt = checkedAt

  return loadJira($, key)
}

const NO_MR_LABEL = '🎫 ticket seul (aucune MR)'

async function load(
  $: EngineInterface,
  cwd: string,
  pinned: string | null,
  ticket: string | null,
  previous: MrSnapshot | null,
): Promise<MrSnapshot> {
  const checkedAt = await $.clock.now()
  const isPinned = pinned !== null
  const head = await $.process
    .run(['git', 'branch', '--show-current'], { cwd, timeoutMs: 5_000 })
    .catch(() => null)
  const checkedOut = head?.exitCode === 0 ? clean(head.stdout).trim() : ''
  if (pinned === NO_MR) {
    const jira = await jiraFor($, ticket, previous, checkedAt)
    return { branch: NO_MR_LABEL, checkedOut, isPinned, checkedAt, mr: null, jira, error: null }
  }
  const branch = pinned ?? checkedOut
  if (branch === '') {
    const jira = await jiraFor($, ticket, previous, checkedAt)
    return { branch: '(HEAD détachée)', checkedOut, isPinned, checkedAt, mr: null, jira, error: null }
  }

  // A project-qualified reference (host/group/project!iid) is read in its own project.
  const qualified = /^(.+)!(\d+)$/.exec(branch)
  const view = await glab(
    $,
    cwd,
    qualified ? ['mr', 'view', qualified[2] ?? '', '-R', qualified[1] ?? '', '-F', 'json'] : ['mr', 'view', branch, '-F', 'json'],
  )
  if (!view.ok) {
    const isMissing = /no open merge request/i.test(view.err)
    const setup = glabSetup(view.err)
    return {
      branch,
      checkedOut,
      isPinned,
      checkedAt,
      mr: null,
      jira: await jiraFor($, ticket, previous, checkedAt),
      error: isMissing ? null : (setup ?? firstLine(view.err)),
    }
  }

  const data = JSON.parse(view.out) as Json
  const project = String(data.project_id)
  const iid = Number(data.iid)
  const url = text(data.web_url)
  const sourceBranch = text(data.source_branch) || branch

  const state = text(data.state)
  const diff = await loadDiff($, cwd, project, iid, text(data.sha))
  const { behindBy, reviews, isApproved } = await loadSlow($, cwd, project, iid, state, text(data.sha), usernames(data.reviewers), checkedAt)

  const headPipeline = (data.head_pipeline ?? data.pipeline) as Json | null
  const pipeline = headPipeline ? await loadPipeline($, cwd, project, headPipeline) : null

  const threads: Thread[] = []
  const comments: Comment[] = []
  const discussions = await glabList($, cwd, `projects/${project}/merge_requests/${iid}/discussions`)
  if (discussions.ok) {
    for (const discussion of discussions.items) {
      const notes = ((discussion.notes as Json[] | undefined) ?? []).filter(note => note.system !== true)
      const first = notes[0]
      const isOpenThread = first !== undefined && first.resolvable === true && first.resolved !== true
      if (isOpenThread) {
        // An open thread is shown once, under Fils non résolus, with its reply count.
        const position = first.position as Json | null | undefined
        const path = text(position?.new_path) || text(position?.old_path)
        const line = position?.new_line ?? position?.old_line
        const last = notes.length > 1 ? notes[notes.length - 1] : undefined
        threads.push({
          id: String(first.id),
          author: text((first.author as Json | undefined)?.username),
          createdAt: Date.parse(text(first.created_at)) || 0,
          path: path === '' ? null : path,
          line: typeof line === 'number' ? line : null,
          excerpt: firstLine(text(first.body), 240),
          url: `${url}#note_${String(first.id)}`,
          replies: notes.length - 1,
          lastReplyAuthor: last ? text((last.author as Json | undefined)?.username) : null,
          lastReplyAt: last ? Date.parse(text(last.created_at)) || null : null,
        })
        continue
      }
      const isResolvedThread = first !== undefined && first.resolvable === true
      const where = first?.position as Json | null | undefined
      const wherePath = text(where?.new_path) || text(where?.old_path)
      const whereLine = where?.new_line ?? where?.old_line
      for (const note of notes) {
        comments.push({
          author: text((note.author as Json | undefined)?.username),
          createdAt: Date.parse(text(note.created_at)) || 0,
          excerpt: firstLine(text(note.body), 240),
          url: `${url}#note_${String(note.id)}`,
          context: isResolvedThread ? 'resolved' : 'general',
          location: wherePath === '' ? null : typeof whereLine === 'number' ? `${wherePath}:${whereLine}` : wherePath,
        })
      }
    }
  }
  comments.sort((a, b) => b.createdAt - a.createdAt)

  const title = text(data.title)
  const jiraKey =
    ticketPattern(config).exec(sourceBranch)?.[1] ??
    ticketPattern(config).exec(title)?.[1] ??
    // Not the description: anyone who edits it could point the state list at another ticket.
    null

  // The session's chosen ticket first, else the MR's own.
  const jira = await jiraFor($, ticket ?? jiraKey, previous, checkedAt)

  return {
    branch: sourceBranch,
    checkedOut,
    isPinned,
    checkedAt,
    error: discussions.ok ? null : `discussions : ${firstLine(discussions.err)}`,
    jira,
    mr: {
      iid,
      projectId: project,
      title,
      url,
      sourceBranch,
      targetBranch: text(data.target_branch),
      author: text((data.author as Json | undefined)?.username) || null,
      assignees: usernames(data.assignees),
      reviewers: usernames(data.reviewers),
      reviews,
      isApproved,
      state,
      mergedAt: instant(data.merged_at),
      closedAt: instant(data.closed_at),
      behindBy,
      diff,
      rebaseInProgress: data.rebase_in_progress === true,
      mergeError: text(data.merge_error) ? firstLine(text(data.merge_error), 200) : null,
      isDraft: data.draft === true,
      mergeStatus: text(data.detailed_merge_status) || text(data.merge_status),
      hasConflicts: data.has_conflicts === true,
      pipeline,
      threads,
      comments: comments.slice(0, COMMENTS_SHOWN),
      commentCount: comments.length,
      jiraKey,
    },
  }
}

let cwd = ''
// Whether the session's folder is a repository on the configured GitLab host: no polling elsewhere.
let isGitlabRepo = false
// When the Jira ticket was last read: it is read again after JIRA_TTL_MS.
let jiraFetchedAt = 0
// A refresh asked while one runs: done again once that one ends.
let isAskedAgain = false

async function refreshOnce($: EngineInterface): Promise<void> {
  await update($, isLoading, () => true)
  try {
    const previous = await read($, snapshot)
    const link = await read($, linkRef)
    const next = await load($, cwd, link?.activeMr ?? null, link?.activeTicket ?? null, previous)
    await update($, snapshot, () => next)
    await label($, next)
    await showTimer($).catch(() => undefined)
    // A confirm whose ticket or Sentry issue is no longer shown is dropped.
    await update($, pendingRef, asked =>
      asked === null ||
      (asked.kind === 'worklog' && asked.target === next.jira?.key) ||
      (asked.kind === 'sentry' && (next.jira?.sentry ?? []).some(issue => issue.url === asked.url))
        ? asked
        : null,
    )
  } catch (error) {
    const checkedAt = await $.clock.now()
    const isPinned = ((await read($, linkRef))?.activeMr ?? null) !== null
    await update($, snapshot, previous => ({
      branch: previous?.branch ?? '?',
      checkedOut: previous?.checkedOut ?? '',
      isPinned,
      checkedAt,
      mr: previous?.mr ?? null,
      jira: previous?.jira ?? null,
      error: firstLine(String(error)),
    }))
  } finally {
    await update($, isLoading, () => false)
  }
}

// The refresh under way: a caller arriving meanwhile asks for one more pass and waits for it.
let inFlight: Promise<void> | null = null

async function refresh($: EngineInterface): Promise<void> {
  if (cwd === '') {
    return
  }
  if (inFlight !== null) {
    isAskedAgain = true
    return inFlight
  }
  inFlight = (async () => {
    do {
      isAskedAgain = false
      await refreshOnce($)
    } while (isAskedAgain)
  })()
  try {
    await inFlight
  } finally {
    inFlight = null
  }
}

let sessionKey: string | null = null

async function currentLink($: EngineInterface): Promise<SessionLink> {
  return (await read($, linkRef)) ?? emptyLink(await $.clock.now())
}

async function saveLink($: EngineInterface, given: SessionLink): Promise<void> {
  // Titles of MRs and tickets no longer listed are dropped.
  const kept = new Set([...given.mrs, ...given.tickets])
  const link = { ...given, labels: Object.fromEntries(Object.entries(given.labels).filter(([ref]) => kept.has(ref))) }
  await update($, linkRef, () => link)
  if (sessionKey !== null) {
    await $.store.set(sessionKey, link).catch(() => undefined)
  }
}

// Adds what the session just named, at once (so the next event sees it); the pane reloads behind.
async function learn($: EngineInterface, found: Detected): Promise<void> {
  const link = await currentLink($)
  const next = apply(link, found, await $.clock.now())
  if (next !== link) {
    await saveLink($, next)
    void refresh($)
  }
}

async function choose($: EngineInterface, kind: 'mr' | 'ticket', ref: string | null): Promise<void> {
  const link = await currentLink($)
  const now = await $.clock.now()
  await saveLink(
    $,
    kind === 'mr'
      ? { ...link, activeMr: ref, activeTicket: null, updatedAt: now }
      : { ...link, activeTicket: ref, updatedAt: now },
  )
  await refresh($)
}

async function forgetRef($: EngineInterface, ref: string): Promise<void> {
  await saveLink($, forget(await currentLink($), ref, await $.clock.now()))
  await refresh($)
}

// Titles for the context lists, learned as the MRs and tickets load.
async function label($: EngineInterface, loaded: MrSnapshot): Promise<void> {
  const link = await read($, linkRef)
  if (link === null) {
    return
  }
  const labels = { ...link.labels }
  if (link.activeMr !== null && loaded.mr !== null) {
    labels[link.activeMr] = `!${loaded.mr.iid} ${loaded.mr.title}`
  }
  if (loaded.jira?.summary) {
    labels[loaded.jira.key] = `${loaded.jira.key} ${loaded.jira.summary}`
  }
  const isChanged = Object.keys(labels).some(key => labels[key] !== link.labels[key])
  if (isChanged) {
    await saveLink($, { ...link, labels })
  }
}

// Links older than LINK_TTL_MS are dropped from the store.
async function prune($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  for (const key of await $.store.keys()) {
    // Time estimates are kept for the day only.
    if (key.startsWith('time:') && !key.startsWith(`time:${dayOf(now)}:`)) {
      await $.store.delete(key)
      continue
    }
    if (!key.startsWith('link:') || key === sessionKey) continue
    const stored = await $.store.get(key)
    if (!isSessionLink(stored) || now - stored.updatedAt > LINK_TTL_MS) {
      await $.store.delete(key)
    }
  }
}

// ── Today's time estimate per ticket (timer.ts), kept in the store under « time:<day>:<ticket> » ──

function timerKey(key: string, now: number): string {
  return `time:${dayOf(now)}:${key}`
}

// The stored estimate (empty when there is none yet); null when the store cannot be read.
async function readTimer($: EngineInterface, key: string, now: number): Promise<TimerEntry | null> {
  try {
    const stored = await $.store.get(timerKey(key, now))
    return isTimerEntry(stored) ? stored : emptyEntry()
  } catch {
    return null
  }
}

// The session's own copy, when it is today's estimate of that ticket (a store that cannot be read).
// The exact estimate last counted: the shown one (timerRef) only moves by the minute.
let exactTimer: { key: string; day: string; entry: TimerEntry } | null = null

async function keptTimer($: EngineInterface, key: string, now: number): Promise<TimerEntry> {
  const kept = exactTimer ?? (await read($, timerRef))
  return kept?.key === key && kept.day === dayOf(now) ? kept.entry : emptyEntry()
}

async function changeTimer($: EngineInterface, key: string, change: (entry: TimerEntry, now: number) => TimerEntry): Promise<void> {
  const now = await $.clock.now()
  const kept = await keptTimer($, key, now)
  // Read again right before writing: another session may have counted meanwhile.
  const before = (await readTimer($, key, now)) ?? kept
  const after = change(before, now)
  if (after !== before) {
    await $.store.set(timerKey(key, now), after).catch(() => undefined)
  }
  await showEntry($, key, now, after)
}

// Writes the shown estimate only when what the pane draws from it changes (the ticket, the day, the minute, the pause):
// each write redraws the pane, and a write at every model request made buttons and lists flicker under the pointer.
async function showEntry($: EngineInterface, key: string, now: number, entry: TimerEntry): Promise<void> {
  const day = dayOf(now)
  exactTimer = { key, day, entry }
  await update($, timerRef, shown =>
    shown !== null &&
    shown.key === key &&
    shown.day === day &&
    shown.entry.isPaused === entry.isPaused &&
    Math.floor(shown.entry.ms / 60_000) === Math.floor(entry.ms / 60_000)
      ? shown
      : { key, day, entry },
  )
}

// The ticket the session counts for: the one shown, when Jira answers.
async function countedTicket($: EngineInterface): Promise<string | null> {
  const jira = (await read($, snapshot))?.jira
  return jira?.isReachable ? jira.key : null
}

// An activity of the session (a prompt, a model request, the end of a turn) counts for the ticket it shows.
async function countActivity($: EngineInterface): Promise<void> {
  const key = await countedTicket($)
  if (key === null) return
  const now = await $.clock.now()
  await changeTimer($, key, entry => addActivity(entry, now))
}

// A model request after tools finished: the time since the last activity counts whole, however long (a long command
// or subagent), from today's midnight at most. Otherwise an ordinary activity, where a gap over IDLE_MS is an absence.
async function countStep($: EngineInterface, isAfterTools: boolean): Promise<void> {
  if (!isAfterTools) return countActivity($)
  const key = await countedTicket($)
  if (key === null) return
  await changeTimer($, key, (entry, now) => {
    if (entry.lastAt === null) return addActivity(entry, now)
    const from = Math.max(entry.lastAt, midnightOf(now))
    return addSpan(addActivity(entry, from), from, now)
  })
}

// Tools in flight when last read, and the ones already handled (a re-read after a deny sees them again).
let pendingTools: ReadonlyMap<string, Called> = new Map()
const handledTools = new Set<string>()
const HANDLED_MAX = 500
// One step's reading at a time: the transcript cursor moves in order.
let following: Promise<void> = Promise.resolve()

function observeStep($: EngineInterface, isMain: boolean): Promise<void> {
  following = following.then(() => followStep($, isMain)).catch(() => undefined)
  return following
}

async function followStep($: EngineInterface, isMain: boolean): Promise<void> {
  const finished = isMain ? await newlyFinished($).catch(() => []) : []
  await countStep($, finished.length > 0).catch(() => undefined)
  for (const done of finished) {
    await learnFromTool($, done)
  }
}

// The tools answered in the transcript rows since the last read, each once.
async function newlyFinished($: EngineInterface): Promise<FinishedTool[]> {
  const seen = await read($, seenRef)
  const rows = await $.session.messages(seen === null ? { last: 4 } : { after: seen })
  if ('deny' in rows) {
    await update($, seenRef, () => null)
    return []
  }
  await update($, seenRef, () => rows.at(-1)?.uuid ?? seen)
  const found = finishedTools(rows, pendingTools)
  pendingTools = found.pending
  if (handledTools.size > HANDLED_MAX) handledTools.clear()
  const fresh = found.finished.filter(done => !handledTools.has(done.id))
  for (const done of fresh) handledTools.add(done.id)
  return fresh
}

async function learnFromTool($: EngineInterface, done: FinishedTool): Promise<void> {
  if (done.tool.startsWith('mcp__')) {
    await ensureJira($)
    await learn($, fromJiraTool(done.tool, done.input, done.output, config)).catch(() => undefined)
    return
  }
  const command = done.input.command
  if (done.tool !== 'Bash' || typeof command !== 'string') return
  await learn($, fromBash(command, done.output, config)).catch(() => undefined)
  if (REFRESH_AFTER.test(command)) void refresh($)
}

// The estimate of the ticket now shown, for drawing (after a load, or another session's counting).
async function showTimer($: EngineInterface): Promise<void> {
  const key = (await read($, snapshot))?.jira?.key
  if (!key) {
    await update($, timerRef, () => null)
    return
  }
  const now = await $.clock.now()
  const entry = (await readTimer($, key, now)) ?? (await keptTimer($, key, now))
  await showEntry($, key, now, entry)
}

const BUSY = ['running', 'pending', 'created', 'preparing', 'waiting_for_resource']
const RETRYABLE = ['failed', 'canceled']

// Failed or canceled: retry those jobs. Otherwise: a new pipeline for the MR (or the branch).
async function rerunPipeline($: EngineInterface): Promise<void> {
  const state = await read($, snapshot)
  const mr = state?.mr
  const pipeline = mr?.pipeline
  if (!mr || cwd === '') {
    await update($, rerun, () => 'idle')
    return
  }
  await update($, rerun, () => 'running')
  const isRetry = pipeline !== null && pipeline !== undefined && RETRYABLE.includes(pipeline.status)
  const endpoint = isRetry
    ? `projects/${mr.projectId}/pipelines/${pipeline.id}/retry`
    : pipeline && pipeline.source !== 'merge_request_event'
      ? `projects/${mr.projectId}/pipeline?ref=${encodeURIComponent(mr.sourceBranch)}`
      : `projects/${mr.projectId}/merge_requests/${mr.iid}/pipelines`
  const run = await glab($, cwd, ['api', '-X', 'POST', endpoint])
  await update($, rerun, () => 'idle')
  if (run.ok) {
    let created: Json = {}
    try {
      created = JSON.parse(run.out) as Json
    } catch {
      // The rerun went through; only its new id is missing.
    }
    $.ui.toast(
      isRetry
        ? `🔁 Jobs en échec relancés (pipeline #${String(created.id ?? pipeline?.id)})`
        : `▶️ Nouvelle pipeline #${String(created.id)} lancée`,
    )
  } else {
    $.ui.toast(`⚠️ Relance refusée : ${firstLine(run.err, 120)}`)
  }
  await refresh($)
}

// Moves the linked ticket through the transition picked, then reads it again.
async function moveJira($: EngineInterface, key: string, transitionId: string): Promise<void> {
  const state = await read($, snapshot)
  const jira = state?.jira
  const transition = jira?.transitions.find(one => one.id === transitionId)
  if (!jira || !transition) {
    return
  }
  if (jira.key !== key) {
    $.ui.toast(`⚠️ Le ticket affiché est devenu ${jira.key} : rien n'a été changé sur ${key}`)
    return
  }
  await update($, isMovingJira, () => true)
  const moved = await atlassian($, 'transitionJiraIssue', {
    issueIdOrKey: jira.key,
    transitionId,
  })
  await update($, isMovingJira, () => false)
  $.ui.toast(
    moved.error === null
      ? `🎫 ${jira.key} → ${transition.to}`
      : `⚠️ ${jira.key} : transition refusée (${moved.error})`,
  )
  jiraFetchedAt = 0
  await refresh($)
}

const SENTRY_STATES: Array<{ value: string; label: string }> = [
  { value: 'resolved', label: '→ ✅ Résolu' },
  { value: 'resolvedInNextRelease', label: '→ 🚀 Résolu à la prochaine release' },
  { value: 'ignored', label: "→ 🔕 Ignoré (jusqu'à escalade)" },
  { value: 'unresolved', label: '→ ❌ Rouvert (non résolu)' },
]

// Changes a linked Sentry issue's state, then reads the ticket (and its Sentry issues) again.
async function moveSentry($: EngineInterface, url: string, status: string): Promise<void> {
  await update($, pendingRef, () => null)
  const isShown = ((await read($, snapshot))?.jira?.sentry ?? []).some(issue => issue.url === url)
  if (!SENTRY_STATES.some(state => state.value === status) || !isShown) {
    return
  }
  await update($, movingSentry, () => url)
  let message: string
  try {
    const result = await $.mcp.call(config.sentryServer, 'update_issue', {
      issueUrl: url,
      status,
      ...(status === 'ignored' ? { ignoreMode: 'untilEscalating' } : {}),
    })
    const body = result.content.map(block => (block.type === 'text' ? block.text : '')).join('')
    message = result.isError ? `⚠️ Sentry : ${firstLine(body || 'refusé', 120)}` : `🐞 Sentry → ${status}`
  } catch (error) {
    message = `⚠️ Sentry : ${firstLine(String(error), 120)}`
  }
  await update($, movingSentry, () => null)
  $.ui.toast(message)
  jiraFetchedAt = 0
  await refresh($)
}

// Whether the MR can be brought up to date with its target by GitLab: open, behind, no conflict.
function canRebase(mr: MergeRequest): boolean {
  return (
    mr.state === 'opened' &&
    !mr.hasConflicts &&
    mr.mergeStatus !== 'conflict' &&
    !mr.rebaseInProgress &&
    ((mr.behindBy ?? 0) > 0 || mr.mergeStatus === 'need_rebase')
  )
}

// Rebases the source branch onto the target on GitLab's side (PUT .../rebase).
async function rebaseBranch($: EngineInterface): Promise<void> {
  const mr = (await read($, snapshot))?.mr
  if (!mr || cwd === '' || !canRebase(mr)) {
    await update($, rebase, () => 'idle')
    return
  }
  await update($, rebase, () => 'running')
  const run = await glab($, cwd, ['api', '-X', 'PUT', `projects/${mr.projectId}/merge_requests/${mr.iid}/rebase`])
  slowCache = null
  await update($, rebase, () => 'idle')
  $.ui.toast(
    run.ok
      ? `⤴️ Rebase de ${mr.sourceBranch} sur ${mr.targetBranch} lancé : une pipeline suivra`
      : `⚠️ Rebase refusé : ${firstLine(run.err, 120)}`,
  )
  await refresh($)
}

// Draft <-> ready, the way GitLab marks it: the "Draft: " prefix of the title.
async function toggleDraft($: EngineInterface): Promise<void> {
  const mr = (await read($, snapshot))?.mr
  if (!mr || cwd === '' || mr.state !== 'opened') {
    return
  }
  await update($, isTogglingDraft, () => true)
  const bare = mr.title.replace(DRAFT_PREFIX, '')
  const title = mr.isDraft ? bare : `Draft: ${bare}`
  const run = await glab($, cwd, [
    'api',
    '-X',
    'PUT',
    `projects/${mr.projectId}/merge_requests/${mr.iid}`,
    '-f',
    `title=${title}`,
  ])
  await update($, isTogglingDraft, () => false)
  slowCache = null
  $.ui.toast(
    run.ok
      ? mr.isDraft
        ? `🚀 !${mr.iid} marquée prête pour la relecture`
        : `📝 !${mr.iid} repassée en draft`
      : `⚠️ Changement refusé : ${firstLine(run.err, 120)}`,
  )
  await refresh($)
}

const WORK_DURATIONS = ['15m', '30m', '1h', '2h', '4h', '1d']

// Logs time on the shown ticket, as the person (addOrEditJiraIssueWorklog through executeWrite).
async function logWork($: EngineInterface, key: string, timeSpent: string): Promise<void> {
  await update($, pendingRef, () => null)
  const jira = (await read($, snapshot))?.jira
  if (!jira || !isLoggableDuration(timeSpent)) {
    return
  }
  if (jira.key !== key) {
    $.ui.toast(`⚠️ Le ticket affiché est devenu ${jira.key} : rien n'a été imputé sur ${key}`)
    return
  }
  await update($, isLoggingWork, () => true)
  const logged = await atlassian($, 'executeWrite', {
    name: 'addOrEditJiraIssueWorklog',
    inputs: { issueIdOrKey: jira.key, timeSpent },
  })
  await update($, isLoggingWork, () => false)
  $.ui.toast(
    logged.error === null
      ? `⏱️ ${timeSpent} imputé sur ${jira.key}`
      : `⚠️ ${jira.key} : imputation refusée (${logged.error})`,
  )
  // Logged time is no longer to log: it comes off today's estimate.
  if (logged.error === null) {
    await changeTimer($, jira.key, (entry, now) => afterLogging(entry, durationMs(timeSpent), now)).catch(() => undefined)
  }
  jiraFetchedAt = 0
  await refresh($)
}

// Opens the app's diff pane on a file, or its file pane at a line (ccd_view show_pane).
async function showInApp($: EngineInterface, pane: 'diff' | 'file', path: string, line: number | null): Promise<void> {
  try {
    const result = await $.mcp.call(VIEW_SERVER, 'show_pane', {
      pane,
      path,
      ...(pane === 'file' && line !== null ? { line } : {}),
    })
    if (result.isError) {
      const body = result.content.map(block => (block.type === 'text' ? block.text : '')).join('')
      $.ui.toast(`⚠️ ${firstLine(body || "l'app n'a pas pu ouvrir le panneau", 120)}`)
    }
  } catch (error) {
    $.ui.toast(`⚠️ Panneau de l'app indisponible : ${firstLine(String(error), 100)}`)
  }
}

const WORK_REFRESH_MS = 90_000
const MERGED_WINDOW_MS = 14 * 24 * 3600_000

// The person's work across projects: open MRs (theirs and those they review), MRs of theirs merged
// lately, and their Jira tickets not done; grouped by ticket, then sorted to start, in progress, to close.
async function loadWork($: EngineInterface): Promise<WorkSnapshot> {
  const checkedAt = await $.clock.now()
  const errors: string[] = []
  const fail = (message: string) => {
    if (!errors.includes(message)) errors.push(message)
  }
  const gitlabError = (err: string) => glabSetup(err) ?? `GitLab : ${firstLine(err)}`
  const user = await glab($, cwd, ['api', 'user'])
  if (!user.ok) fail(gitlabError(user.err))
  const me = text(parseObject(user.out).username)
  if (user.ok && me === '') fail('GitLab : réponse illisible')
  const since = new Date(checkedAt - MERGED_WINDOW_MS).toISOString()
  const sources: Array<[string, boolean]> = [
    ['merge_requests?scope=created_by_me&state=opened', false],
    ['merge_requests?scope=created_by_me&state=merged&updated_after=' + encodeURIComponent(since), false],
  ]
  if (me !== '') sources.push([`merge_requests?scope=all&state=opened&reviewer_username=${encodeURIComponent(me)}`, true])
  const mrs: Array<{ mr: WorkMr; key: string | undefined }> = []
  for (const [path, isReview] of sources) {
    const listed = await glabPage($, path)
    if (!listed.ok) {
      fail(gitlabError(listed.err))
      continue
    }
    for (const raw of listed.items) {
      const one = workMr(raw, isReview)
      if (one === null || mrs.some(known => known.mr.ref === one.ref)) continue
      mrs.push({ mr: one, key: ownTicketKey(raw) })
    }
  }

  const tickets: JiraTicket[] = []
  await ensureJira($)
  if (isJiraOn(config)) {
    const found = await atlassian($, 'searchJiraIssuesUsingJql', {
      jql: 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC',
      maxResults: 40,
      fields: ['summary', 'status'],
    })
    if (found.error !== null) fail(`Jira : ${found.error}`)
    const listed = (found.data?.issues as Json | undefined)?.nodes
    if (found.error === null && !Array.isArray(listed)) fail('Jira : réponse illisible')
    const nodes = Array.isArray(listed) ? (listed as Json[]) : []
    for (const node of nodes) {
      const fields = (node.fields as Json | undefined) ?? {}
      const status = fields.status as Json | undefined
      const key = text(node.key)
      if (key === '') continue
      tickets.push({
        key,
        summary: firstLine(text(fields.summary), 80),
        status: text(status?.name),
        statusCategory: text((status?.statusCategory as Json | undefined)?.key),
        url: text(node.webUrl) || `https://${config.jiraSite}/browse/${key}`,
      })
    }
  }

  const finalStatus = statusNames(config.closeStatus).at(-1) ?? ''
  return { checkedAt, items: groupWork(mrs, tickets, isJiraOn(config), finalStatus), errors }
}

async function refreshWork($: EngineInterface): Promise<void> {
  if (cwd === '' || (await read($, isWorkLoading))) return
  await update($, isWorkLoading, () => true)
  try {
    const next = await loadWork($)
    // A source in error: the last valid list stays, a partial one would split tickets from their MRs;
    // with none yet, what was loaded shows.
    await update($, workRef, previous => (next.errors.length === 0 ? next : { ...next, items: previous ? previous.items : next.items }))
  } catch (error) {
    const checkedAt = await $.clock.now()
    await update($, workRef, previous => ({ checkedAt, items: previous?.items ?? [], errors: [firstLine(String(error))] }))
  } finally {
    await update($, isWorkLoading, () => false)
  }
}

async function showView($: EngineInterface, view: 'session' | 'work'): Promise<void> {
  await update($, viewRef, () => view)
  if (view === 'work') await refreshWork($)
}

// A click in the overview: that work becomes the session's, shown in detail.
async function attachWork($: EngineInterface, id: string): Promise<void> {
  const item = (await read($, workRef))?.items.find(one => one.id === id)
  if (!item) return
  const mr = item.mrs.find(one => one.state === 'opened') ?? item.mrs[0] ?? null
  const link = await currentLink($)
  let next = apply(
    link,
    {
      mrs: mr ? [{ ref: mr.ref, isStrong: true }] : [],
      tickets: item.ticket ? [{ ref: item.ticket.key, isStrong: true }] : [],
    },
    await $.clock.now(),
  )
  if (mr === null) next = { ...next, activeMr: NO_MR }
  if (mr !== null) next = { ...next, labels: { ...next.labels, [mr.ref]: `!${mr.iid} ${mr.title}` } }
  if (item.ticket !== null) next = { ...next, labels: { ...next.labels, [item.ticket.key]: `${item.ticket.key} ${item.ticket.summary}` } }
  await saveLink($, next)
  await update($, viewRef, () => 'session')
  await update($, snapshot, () => null)
  await refresh($)
}

async function transitionsOf($: EngineInterface, key: string): Promise<{ list: Transition[]; error: string | null }> {
  const listed = await atlassian($, 'executeRead', { name: 'listJiraIssueTransitions', inputs: { issueIdOrKey: key } })
  const raw = ((listed.data?.data as Json | undefined)?.transitions as Json[] | undefined) ?? []
  return {
    error: listed.error,
    list: raw
      .filter(one => one.isAvailable !== false)
      .map(one => {
        const to = (one.to as Json | undefined) ?? {}
        return {
          id: text(one.id),
          name: text(one.name),
          to: text(to.name),
          toCategory: text((to.statusCategory as Json | undefined)?.key),
        }
      }),
  }
}

async function workItem($: EngineInterface, id: string): Promise<WorkItem | null> {
  return (await read($, workRef))?.items.find(one => one.id === id) ?? null
}

// ▶ Commencer: the ticket goes to the start state (option, else the first "in progress" one), then
// the work becomes the session's.
async function startWork($: EngineInterface, id: string): Promise<void> {
  const item = await workItem($, id)
  if (!item?.ticket) return
  const key = item.ticket.key
  await update($, workBusy, () => id)
  try {
    const { list, error } = await transitionsOf($, key)
    const chosen = pickStartTransition(list, config.startStatus)
    if (!chosen) {
      $.ui.toast(`⚠️ ${key} : aucune transition de démarrage${error ? ` (${error})` : ''}`)
      return
    }
    const moved = await atlassian($, 'transitionJiraIssue', { issueIdOrKey: key, transitionId: chosen.id })
    if (moved.error !== null) {
      $.ui.toast(`⚠️ ${key} : ${moved.error}`)
      return
    }
    $.ui.toast(`▶ ${key} → ${chosen.to || chosen.name}`)
  } finally {
    await update($, workBusy, () => null)
  }
  jiraFetchedAt = 0
  await refreshWork($)
  await attachWork($, id)
}

// 🤖 The project-specific part, handed to Claude in the session (the only actions that spend tokens).
async function askClaude($: EngineInterface, id: string, kind: 'prepare' | 'tidy'): Promise<void> {
  const item = await workItem($, id)
  if (!item) return
  const text = claudeRequest(kind, item)
  if (kind === 'prepare') await attachWork($, id)
  void $.prompt.submit({ text } as Parameters<EngineInterface['prompt']['submit']>[0])
  $.ui.toast(kind === 'prepare' ? '🤖 Demande de préparation envoyée à Claude' : '🤖 Demande de rangement envoyée à Claude')
}

// ✔ Clôturer, first press: the configured path's steps left to confirm (none: the work only leaves the
// context), else the transitions to pick from.
async function askClose($: EngineInterface, id: string): Promise<void> {
  const item = await workItem($, id)
  if (!item?.ticket) return
  if (statusNames(config.closeStatus).length > 0) {
    const { steps } = await stepsLeft($, item.ticket.key, item.ticket.status)
    await update($, closingRef, () => ({ id, path: steps, choices: [] }))
    return
  }
  await update($, workBusy, () => id)
  const { list, error } = await transitionsOf($, item.ticket.key)
  await update($, workBusy, () => null)
  if (list.length === 0) {
    $.ui.toast(`⚠️ ${item.ticket.key} : aucune transition${error ? ` (${error})` : ''}`)
    return
  }
  await update($, closingRef, () => ({ id, path: [], choices: list.map(one => ({ id: one.id, label: one.to || one.name })) }))
}

// The path's steps still to run, and how many are behind: from the stop remembered for this ticket while
// it is still in the state reached (a path may go through states it does not name), else by state name.
async function stepsLeft($: EngineInterface, key: string, status: string): Promise<{ steps: string[]; done: number }> {
  const path = statusNames(config.closeStatus)
  const kept = (await read($, closeProgress))[key]
  if (kept && sameStatus(status, kept.reached)) return { steps: path.slice(kept.done), done: kept.done }
  if (kept) await keepProgress($, key, null)
  const steps = remainingSteps(path, status)
  return { steps, done: path.length - steps.length }
}

async function keepProgress($: EngineInterface, key: string, progress: { done: number; reached: string } | null): Promise<void> {
  await update($, closeProgress, all => {
    const rest = Object.fromEntries(Object.entries(all).filter(([one]) => one !== key))
    return progress === null ? rest : { ...rest, [key]: progress }
  })
}

// ✔ Clôturer, along the path: each step left, transitions read again after each one; stopped after a
// step of this press, where it got is remembered for the next press; the message of the step that stopped it, or null.
async function followPath($: EngineInterface, key: string, status: string): Promise<string | null> {
  const { steps, done } = await stepsLeft($, key, status)
  let reached = status
  for (const [index, step] of steps.entries()) {
    const taken = await takeStep($, key, step)
    if (taken.error === null) {
      reached = taken.to
      continue
    }
    if (index > 0) await keepProgress($, key, { done: done + index, reached })
    return `⚠️ ${key} : étape « ${step} » ${taken.error} (atteint : ${reached})`
  }
  await keepProgress($, key, null)
  return null
}

async function takeStep($: EngineInterface, key: string, step: string): Promise<{ error: string | null; to: string }> {
  const chosen = matchTransition((await transitionsOf($, key)).list, step)
  if (!chosen) return { error: 'introuvable', to: '' }
  const moved = await atlassian($, 'transitionJiraIssue', { issueIdOrKey: key, transitionId: chosen.id })
  return { error: moved.error === null ? null : `en échec : ${moved.error}`, to: chosen.to || step }
}

async function movePicked($: EngineInterface, key: string, picked: string): Promise<string | null> {
  const moved = await atlassian($, 'transitionJiraIssue', { issueIdOrKey: key, transitionId: picked })
  return moved.error === null ? null : `⚠️ ${key} : ${moved.error}`
}

// ✔ Clôturer, confirmed: the path (from the ticket's known state) or the picked transition; done, the
// ticket and every MR of the work leave the session's context; stopped, the context stays.
// The list is reloaded either way, to show the real state.
async function closeWork($: EngineInterface, id: string, picked: string | null): Promise<void> {
  const closing = await read($, closingRef)
  await update($, closingRef, () => null)
  const item = await workItem($, id)
  if (!item?.ticket || closing?.id !== id) return
  const { key, status } = item.ticket
  await update($, workBusy, () => id)
  try {
    const failure = picked === null ? await followPath($, key, status) : await movePicked($, key, picked)
    if (failure === null) await forgetWork($, key, item.mrs)
    $.ui.toast(failure ?? `✔ ${key} clôturé`)
  } finally {
    await update($, workBusy, () => null)
  }
  jiraFetchedAt = 0
  await refreshWork($)
}

async function forgetWork($: EngineInterface, key: string, mrs: WorkMr[]): Promise<void> {
  let link = await currentLink($)
  const now = await $.clock.now()
  for (const ref of [key, ...mrs.map(one => one.ref)]) link = forget(link, ref, now)
  await saveLink($, link)
}

// An easter egg's toast, at most once a day across sessions: the store keeps the day it last showed.
async function egg($: EngineInterface, name: 'coffee' | 'vibe', text: string): Promise<void> {
  const day = dayOf(await $.clock.now())
  const key = `egg:${name}`
  if ((await $.store.get(key).catch(() => undefined)) === day) return
  await $.store.set(key, day).catch(() => undefined)
  $.ui.toast(text, { timeoutMs: 8_000 })
  const shownAt = await $.clock.now()
  await update($, eggRef, () => ({ text, until: shownAt + EGG_SHOWN_MS }))
}

// Opens the pane, or brings it forward from behind another pane's tab: an open of an open id only retitles it.
async function showPane($: EngineInterface): Promise<void> {
  const panes = await $.ui.panes().catch(() => [])
  if (panes.some(pane => pane.id === PANE && !pane.isShown)) await $.ui.close({ id: PANE })
  await $.ui.open({ id: PANE, title: TITLE })
}

async function tick($: EngineInterface): Promise<void> {
  const shownEgg = await read($, eggRef)
  if (shownEgg !== null && (await $.clock.now()) >= shownEgg.until) await update($, eggRef, () => null)
  if (isCoffeeTime(await $.clock.now())) await egg($, 'coffee', COFFEE_TEXT).catch(() => undefined)
  else if (isVibeRoll(Math.random())) await egg($, 'vibe', VIBE_TEXT).catch(() => undefined)
  const tickAt = await $.clock.now()
  if (tickAt - (await read($, drawnAtRef)) >= DRAWN_AT_STEP_MS) await update($, drawnAtRef, () => tickAt)
  // An action on a work is under way: it reloads the list itself when done.
  if ((await read($, workBusy)) !== null) return
  // Nothing to keep fresh while the pane is closed or hidden.
  const panes = await $.ui.panes()
  if (!panes.some(pane => pane.id === PANE && pane.isShown)) {
    return
  }
  if ((await read($, viewRef)) === 'work') {
    const work = await read($, workRef)
    if (work === null || (await $.clock.now()) - work.checkedAt >= WORK_REFRESH_MS) await refreshWork($)
    return
  }
  const state = await read($, snapshot)
  const now = await $.clock.now()
  const status = state?.mr?.pipeline?.status ?? ''
  const isBusy = BUSY.includes(status) || state?.mr?.rebaseInProgress === true
  const due = isBusy ? RUNNING_REFRESH_MS : IDLE_REFRESH_MS
  if (state === null || now - state.checkedAt >= due) {
    await refresh($)
  }
}

export const register: Register = (on, options) => {
  config = readConfig(options as Readonly<Record<string, unknown>>)

  // Lends other mods `$.routine.togglePane()`: a mod cannot open or close another one's pane.
  on('engine.create', async (_$, e, next) => {
    const beneath = await next(e)
    // Closes the pane when it is shown, else opens it or brings it forward; resolves whether it is now open.
    const togglePane = async (): Promise<boolean> => {
      const panes = await beneath.ui.panes()
      if (panes.some(pane => pane.id === PANE && pane.isShown)) {
        await beneath.ui.close({ id: PANE })
        return false
      }
      // Behind another pane's tab, as showPane: an open of an open id only retitles it.
      if (panes.some(pane => pane.id === PANE)) await beneath.ui.close({ id: PANE })
      await beneath.ui.open({ id: PANE, title: TITLE })
      return true
    }
    // Whether the pane is the one the surface shows.
    const isPaneShown = async (): Promise<boolean> => (await beneath.ui.panes()).some(pane => pane.id === PANE && pane.isShown)
    return { ...beneath, routine: { togglePane, isPaneShown } }
  })

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    cwd = e.cwd
    config = readConfig(withRepository(options as Readonly<Record<string, unknown>>, await repositoryFile($, cwd)))
    jiraDetection = null
    jiraGeneration += 1
    const remotes = await $.process
      .run(['git', 'remote', '-v'], { cwd, timeoutMs: 5_000 })
      .catch(() => null)
    const remoteLines = remotes?.exitCode === 0 ? remotes.stdout : ''
    gitlabRemoteHost = remoteHost(remoteLines.split(/\s+/)[1] ?? '')
    if (config.gitlabHost !== '') {
      isGitlabRepo = remoteLines.includes(config.gitlabHost)
    } else if (remoteLines !== '') {
      // No host set: a repository glab can read is a GitLab one (one call per session).
      const probe = await $.process.run(['glab', 'repo', 'view', '-F', 'json'], { cwd, timeoutMs: 15_000 }).catch(() => null)
      isGitlabRepo = probe?.exitCode === 0
    } else {
      isGitlabRepo = false
    }
    const ticketPrefix = isGitlabRepo ? await resolvePrefix($, cwd) : ''
    config = { ...config, ticketPrefix }
    await update($, isLoading, () => false)
    await update($, rerun, () => 'idle')
    await update($, rebase, () => 'idle')
    await update($, isTogglingDraft, () => false)
    await update($, isLoggingWork, () => false)
    await update($, pendingRef, () => null)
    await update($, isMovingJira, () => false)
    await update($, movingSentry, () => null)
    await update($, isWorkLoading, () => false)
    await update($, workBusy, () => null)
    await update($, closingRef, () => null)
    await update($, seenRef, () => null)
    pendingTools = new Map()
    try {
      sessionKey = `link:${await $.session.id()}`
      const stored = await $.store.get(sessionKey)
      if (isSessionLink(stored)) {
        await update($, linkRef, () => stored)
      }
      void prune($).catch(() => undefined)
    } catch {
      sessionKey = null
    }
    await $.command.register({
      name: 'mr',
      description: 'Link this session to a GitLab MR (number or branch) or a Jira ticket; alone, follow the branch',
    })
    if (!isGitlabRepo) {
      // Another project: /mr still works on demand, nothing runs by itself.
      return started
    }
    void refresh($)
    $.clock.every(TICK_MS, () => void tick($).catch(() => undefined))
    // The desktop app starts the session with no surface attached (null):
    // the open waits for it. The terminal gets the pane through /mr.
    if (e.surface !== 'terminal') {
      void $.ui.open({ id: PANE, title: TITLE }).then(opened => {
        if (!opened.isPlaced) $.ui.log(`routine: ${opened.reason}`, { to: 'debug' })
      })
    }

    return started
  })

  on('command.run', { command: 'mr' }, async ($, e) => {
    const asked = clean(e.args).trim()
    if (asked.startsWith('-')) {
      // glab would read it as an option.
      return { text: `/mr : « ${asked} » n'est ni une branche, ni un numéro de MR, ni un ticket.` }
    }
    await showPane($)
    if (asked === '') {
      await saveLink($, { ...(await currentLink($)), activeMr: null, activeTicket: null })
      await update($, snapshot, () => null)
      await refresh($)
      return { text: 'Routine : branche courante et son ticket.' }
    }
    // A ticket key typed by the person: any PREFIX-123, the repository's prefix or not.
    const isTicket = /^[A-Z][A-Z0-9]{0,19}-\d+$/i.test(asked)
    const ref = isTicket ? asked.toUpperCase() : asked.replace(/^!/, '')
    await update($, snapshot, () => null)
    await learn($, isTicket ? { mrs: [], tickets: [{ ref, isStrong: true }] } : { mrs: [{ ref, isStrong: true }], tickets: [] })
    await refresh($)

    return { text: `Session rattachée à ${isTicket ? ref : `la MR ${ref}`} (/mr seul pour suivre la branche).` }
  })

  // What the person names in a prompt joins the session's context.
  on('prompt.submit', async ($, e, next) => {
    if (isGitlabRepo) {
      await learn($, fromPrompt(e.text, config)).catch(() => undefined)
      await countActivity($).catch(() => undefined)
    }

    return next(e)
  }).catch(($, e, next) => next(e))

  // Before each model request (main loop or subagent): the time since the last activity counts, and on main
  // the tools finished since the last step are read from the transcript. Nothing slow before next(e).
  on('turn.step', async function* ($, e, next) {
    if (isGitlabRepo) void observeStep($, e.agentId === undefined)
    return yield* next(e)
  }).catch(async function* ($, e, next) {
    return yield* next(e)
  })

  // The end of a turn is an activity too.
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (isGitlabRepo) await countActivity($).catch(() => undefined)
    return done
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Link, Markdown, Progress, Select, Text } = $.ui.resolve(e)
    const state = await read($, snapshot)
    const loading = await read($, isLoading)
    const jiraOpen = await read($, isJiraOpen)
    const threadsOpen = await read($, isThreadsOpen)
    const commentsOpen = await read($, isCommentsOpen)
    const rerunState = await read($, rerun)
    const rebaseState = await read($, rebase)
    const togglingDraft = await read($, isTogglingDraft)
    const loggingWork = await read($, isLoggingWork)
    const pending = await read($, pendingRef)
    const movingJira = await read($, isMovingJira)
    const link = await read($, linkRef)
    const sentryMoving = await read($, movingSentry)
    const timer = await read($, timerRef)
    const view = await read($, viewRef)
    const work = await read($, workRef)
    const workLoading = await read($, isWorkLoading)
    const groupsOpen = await read($, workOpen)
    const busyWork = await read($, workBusy)
    const closing = await read($, closingRef)
    const shownEgg = await read($, eggRef)
    const now = Math.max(await read($, drawnAtRef), state?.checkedAt ?? 0, work?.checkedAt ?? 0, timer?.entry.lastAt ?? 0)

    // One framed group of information, its title on the first row.
    const section = (title: JSX.Element, body: JSX.Element | null) => (
      <Box borderStyle="round" borderDimColor paddingX={1} flexDirection="column" marginTop={1}>
        {title}
        {body}
      </Box>
    )
    // An action under way: one dim line, no icon.
    const busy = (what: string) => <Text dimColor>{what}…</Text>
    // A question before an action that is hard to undo.
    const confirm = (question: string, yes: string, onYes: () => unknown, no: string, onNo: () => unknown) => (
      <Box flexDirection="column">
        <Text>{question}</Text>
        <Box>
          <Button key={yes} label="Confirmer" onPress={onYes} />
          <Text> </Text>
          <Button key={no} label="Annuler" onPress={onNo} />
        </Box>
      </Box>
    )
    // A labelled control: labels in one fixed-width column, so the controls line up.
    const field = (label: string, control: JSX.Element, after?: JSX.Element) => (
      <Box>
        <Box width={FIELD_WIDTH} flexShrink={0}>
          <Text dimColor>{label}</Text>
        </Box>
        {control}
        {after}
      </Box>
    )
    // A list at the pane's one width (see SELECT_WIDTH).
    const sized = (control: JSX.Element) => (
      <Box width={SELECT_WIDTH} flexShrink={0} flexDirection="column" alignItems="stretch">
        {control}
      </Box>
    )
    // A section title that folds its body: « ▸ » button, then the title.
    const foldTitle = (key: string, isOpen: boolean, count: number, label: JSX.Element, onPress: () => unknown) => (
      <Box>
        {count > 0 && <Button key={key} label={isOpen ? '▾' : '▸'} onPress={onPress} />}
        {count > 0 && <Text> </Text>}
        {label}
      </Box>
    )

    const footer = (
      <Box marginTop={1}>
        <Text dimColor>{loading ? '🕑 Mise à jour… ' : state ? `🕑 Vérifié ${ago(now, state.checkedAt)} ` : ''}</Text>
        <Button key="refresh" label="Rafraîchir" onPress={() => refresh($)} />
      </Box>
    )

    const branchLine = (branch: string, target: string | null, isPinnedBranch: boolean) => (
      <Box flexDirection="column">
        <Text dimColor>
          {branch === NO_MR_LABEL ? branch : `🌿 ${branch}`}
          {target ? ` → ${target}` : ''}
          {isPinnedBranch ? ' · 📌 rattachée à la session' : ''}
        </Text>
      </Box>
    )

    // Minimized on the desktop app: a glance, clicks may not reach it.
    if (e.props.placement === 'widget' && view === 'work') {
      const counts = work ? groupCounts(work.items) : null
      return counts === null ? (
        busy('Chargement de vos travaux')
      ) : (
        <Text weight="semibold">
          📋 {counts.start} à commencer · {counts.progress} en cours · {counts.close} à clôturer
        </Text>
      )
    }
    if (e.props.placement === 'widget') {
      const small = state?.mr ?? null
      const run = small?.pipeline ?? null
      const runLook = PIPELINE[run?.status ?? '']
      const done = run ? finishedJobs(run) : 0
      return (
        <Box flexDirection="column">
          <Text weight="semibold">
            {small === null
              ? '🔀 aucune MR'
              : `🔀 !${small.iid} ${small.state === 'merged' ? '🟣' : small.state === 'closed' ? '⛔' : small.isDraft ? '📝' : '🚀'}`}
            {small?.hasConflicts ? ' ⚔️' : ''}
            {(small?.behindBy ?? 0) > 0 ? ` ⬇️${small?.behindBy}` : ''}
            {small?.isApproved ? ' 👍' : ''}
          </Text>
          {timer !== null && timer.key === state?.jira?.key && timer.day === dayOf(now) && timer.entry.ms > 0 && (
            <Text dimColor>
              ⏱️ {duration(timer.entry.ms / 1000)}
              {timer.entry.isPaused ? ' ⏸' : ''}
            </Text>
          )}
          {run !== null && (
            <Text color={runLook?.color ?? 'text'}>
              🚦 {runLook?.icon ?? '❔'} {run.total > 0 ? `${done}/${run.total}` : run.status}
            </Text>
          )}
          {small !== null && (
            <Text dimColor>
              🧵 {small.threads.length} · 🗨️ {small.commentCount}
            </Text>
          )}
          {state?.jira && (
            <Text dimColor>
              🎫 {state.jira.key} {state.jira.status ?? ''}
            </Text>
          )}
        </Box>
      )
    }

    // ── View switch: the session's work in detail, or all the person's work in brief ──
    const viewToggle = (
      <Box flexDirection="column">
      <Box>
        {view === 'session' ? (
          <Text weight="semibold">🧭 Session</Text>
        ) : (
          <Button key="view-session" label="🧭 Session" onPress={() => showView($, 'session')} />
        )}
        <Text dimColor>{'  │  '}</Text>
        {view === 'work' ? (
          <Text weight="semibold">📋 Mes travaux{work ? ` · ${work.items.length}` : ''}</Text>
        ) : (
          <Button key="view-work" label={`📋 Mes travaux${work ? ` · ${work.items.length}` : ''}`} onPress={() => showView($, 'work')} />
        )}
      </Box>
      {shownEgg !== null && (
        <Box marginTop={1} borderStyle="round" borderColor="claude" paddingX={1}>
          <Box flexGrow={1} flexShrink={1}>
            <Text weight="semibold">{shownEgg.text}</Text>
          </Box>
          <Button key="egg-close" plain dimColor label="✕" onPress={() => update($, eggRef, () => null)} />
        </Box>
      )}
      </Box>
    )

    if (view === 'work') {
      const GROUPS: Array<[WorkItem['group'], string]> = [
        ['start', 'À commencer'],
        ['progress', 'En cours'],
        ['close', 'À clôturer'],
      ]
      const mrBadge = (one: WorkMr) =>
        `!${one.iid} ${one.state === 'merged' ? '🟣' : one.isDraft ? '📝' : '🚀'}${one.hasConflicts ? '⚔️' : ''}${one.isReview ? ' 👀' : ''}`
      const shorten = (shown: string, max: number) => (shown.length > max ? `${shown.slice(0, max - 1)}…` : shown)
      // The buttons of a group, named once above its rows: the rows carry the icons alone.
      const legend = (group: WorkItem['group']) =>
        group === 'start' && isJiraOn(config)
          ? '▶ commencer · 🤖 préparer avec Claude'
          : group === 'close'
            ? isJiraOn(config)
              ? '✔ clôturer · 🤖 ranger avec Claude'
              : '🤖 ranger avec Claude'
            : null
      return (
        <Box flexDirection="column">
          {viewToggle}
          {work === null ? (
            <Box marginTop={1}>{busy('Chargement de vos travaux')}</Box>
          ) : (
            <Box flexDirection="column">
              {work.items.length === 0 && work.errors.length === 0 && (
                <Box marginTop={1}>
                  <Text dimColor>Aucun travail en cours trouvé.</Text>
                </Box>
              )}
              {GROUPS.map(([group, title]) => {
                const items = work.items.filter(item => item.group === group)
                const isOpen = groupsOpen[group]
                return items.length === 0
                  ? null
                  : section(
                      foldTitle(
                        `work-fold-${group}`,
                        isOpen,
                        items.length,
                        <Text weight="semibold" dimColor={group !== 'progress'}>
                          {title} · {items.length}
                        </Text>,
                        () => update($, workOpen, open => ({ ...open, [group]: !open[group] })),
                      ),
                      !isOpen ? null : <Box flexDirection="column">
                        {legend(group) !== null && (
                          <Box marginTop={1}>
                            <Text dimColor>{legend(group)}</Text>
                          </Box>
                        )}
                        {items.map((item, index) => {
                          const tip = (action: string) => `routine-tip-${group}-${index}-${action}`
                          const name = item.ticket ? `🎫 ${item.ticket.key}` : `🔀 !${item.mrs[0]?.iid ?? ''}`
                          const summary = item.ticket
                            ? shorten(item.ticket.summary, 30)
                            : shorten(item.mrs[0]?.title ?? item.id, 30)
                          const canStart = item.group === 'start' && item.ticket !== null && isJiraOn(config)
                          const canClose = item.group === 'close' && item.ticket !== null && isJiraOn(config)
                          return (
                            <Box flexDirection="column" marginTop={1}>
                              <Box>
                                <Box flexGrow={1} flexShrink={1}>
                                  <Button
                                    key={`work-${item.id}`}
                                    plain
                                    label={item.ticket ? `🎫 ${item.ticket.key} ${shorten(item.ticket.summary, 42)}` : `🔀 ${shorten(item.mrs[0]?.title ?? item.id, 46)}`}
                                    onPress={() => attachWork($, item.id)}
                                  >
                                    <Text weight="semibold">{name}</Text> {summary}{' '}
                                    <Text dimColor>
                                      {item.ticket ? item.ticket.status : 'sans ticket'}
                                      {item.mrs.length > 0 ? ` · ${item.mrs.map(mrBadge).join('  ')}` : ''}
                                    </Text>
                                  </Button>
                                </Box>
                                {busyWork !== item.id && closing?.id !== item.id && (
                                  <Box flexShrink={0}>
                                    {canStart && (
                                      <Box hover={{ scope: tip('start') }}>
<Button key={`start-${item.id}`} plain label="▶" onPress={() => startWork($, item.id)}>
                                        <Text color="success" weight="semibold">▶</Text>
                                      </Button>
</Box>
                                    )}
                                    {canStart && <Text> </Text>}
                                    {canStart && (
                                      <Box hover={{ scope: tip('prepare') }}>
<Button key={`prepare-${item.id}`} plain dimColor label="🤖" onPress={() => askClaude($, item.id, 'prepare')} />
</Box>
                                    )}
                                    {canClose && (
                                      <Box hover={{ scope: tip('close') }}>
<Button key={`close-${item.id}`} plain label="✔" onPress={() => askClose($, item.id)}>
                                        <Text color="success" weight="semibold">✔</Text>
                                      </Button>
</Box>
                                    )}
                                    {canClose && <Text> </Text>}
                                    {item.group === 'close' && (
                                      <Box hover={{ scope: tip('tidy') }}>
<Button key={`tidy-${item.id}`} plain dimColor label="🤖" onPress={() => askClaude($, item.id, 'tidy')} />
</Box>
                                    )}
                                  </Box>
                                )}
                              </Box>
                              {(
                                [
                                  ['start', '▶ Commencer : passe le ticket à l\'état de démarrage et rattache le travail à la session'],
                                  ['prepare', '🤖 Préparer avec Claude : rattache le travail à la session et demande à Claude de le préparer'],
                                  ['close', '✔ Clôturer : après confirmation, enchaîne le chemin de clôture puis retire le ticket et ses MR du contexte'],
                                  ['tidy', '🤖 Ranger avec Claude : demande à Claude de ranger le travail terminé (branches, worktree)'],
                                ] as const
                              ).map(([action, hint]) => (
                                <Box display="none" marginLeft={2} hover={{ scope: tip(action), display: 'flex' }}>
                                  <Text dimColor>{hint}</Text>
                                </Box>
                              ))}
                              {busyWork === item.id ? (
                                <Box marginLeft={2}>{busy('En cours')}</Box>
                              ) : closing?.id === item.id && item.ticket ? (
                                <Box marginLeft={2} flexDirection="column">
                                  {closing.choices.length === 0 ? (
                                    confirm(
                                      closeQuestion(item.ticket.key, closing.path, item.ticket.status),
                                      `close-confirm-${item.id}`,
                                      () => closeWork($, item.id, null),
                                      `close-cancel-${item.id}`,
                                      () => update($, closingRef, () => null),
                                    )
                                  ) : (
                                    <Box>
                                      <Select
                                        key={`close-pick-${item.id}`}
                                        value="none"
                                        options={[
                                          { value: 'none', label: `Clôturer ${item.ticket.key} vers…` },
                                          ...closing.choices.map(one => ({ value: one.id, label: `→ ${one.label}` })),
                                        ]}
                                        onSelect={value => {
                                          if (value !== 'none') void closeWork($, item.id, value)
                                        }}
                                      />
                                      <Box marginLeft={1}>
                                        <Button key={`close-cancel-${item.id}`} label="Annuler" onPress={() => update($, closingRef, () => null)} />
                                      </Box>
                                    </Box>
                                  )}
                                </Box>
                              ) : null}
                            </Box>
                          )
                        })}
                      </Box>,
                    )
              })}
              {work.errors.map(one => (
                <Text key={`work-error-${one}`} color="warning">
                  ⚠️ {one}
                </Text>
              ))}
            </Box>
          )}
          <Box marginTop={1}>
            <Text dimColor>
              {workLoading ? '🕑 Mise à jour… ' : work ? `🕑 Vérifié ${ago(now, work.checkedAt)} ` : ''}
            </Text>
            <Button key="work-refresh" label="Rafraîchir" onPress={() => refreshWork($)} />
          </Box>
        </Box>
      )
    }

    if (state === null) {
      return (
        <Box flexDirection="column">
          {viewToggle}
          {busy('Chargement')}
          {footer}
        </Box>
      )
    }

    const { mr, jira } = state

    // ── Jira ──
    const jiraSection =
      jira === null
        ? null
        : section(
            <Box>
              <Text weight="semibold">🎫 {jira.key} </Text>
              {jira.status && (
                <Text
                  color={jira.statusCategory === 'done' ? 'success' : jira.statusCategory === 'new' ? 'inactive' : 'warning'}
                >
                  {jira.status}{' '}
                </Text>
              )}
              <Link href={jira.url} label="Jira ↗" />
            </Box>,
            <Box flexDirection="column">
              {jira.summary && <Text>{jira.summary}</Text>}
              {(jira.type || jira.assignee) && (
                <Text dimColor>
                  {jira.type ? `${issueTypeIcon(jira.type)} ${jira.type}` : ''}
                  {jira.type && jira.assignee ? ' · ' : ''}
                  {jira.assignee ? `👤 ${jira.assignee}` : ''}
                </Text>
              )}
              {jira.description && (
                <Box marginTop={1} flexDirection="column">
                  <Button
                    key="jira-toggle"
                    label={jiraOpen ? '▾ Masquer le ticket' : '▸ Lire le ticket'}
                    onPress={() => update($, isJiraOpen, open => !open)}
                  />
                  {jiraOpen && (
                    <Box marginTop={1} flexDirection="column">
                      <Markdown text={jira.description} />
                    </Box>
                  )}
                </Box>
              )}
              {jira.isReachable && <Box marginTop={1} />}
              {jira.status && jira.transitions.length > 0 && (
                <Box>
                  {movingJira ? (
                    busy(`Changement d'état de ${jira.key}`)
                  ) : (
                    field(
                      '🚦 État',
                      sized(
<Select
                        key="jira-status"
                        value="current"
                        options={[
                          { value: 'current', label: jira.status },
                          ...jira.transitions.map(one => ({ value: one.id, label: `→ ${one.to}` })),
                        ]}
                        onSelect={value => {
                          if (value !== 'current') void moveJira($, jira.key, value)
                        }}
                      />),
                    )
                  )}
                </Box>
              )}
              {jira.isReachable && <Box>
                {loggingWork ? (
                  busy(`Imputation sur ${jira.key}`)
                ) : pending?.kind === 'worklog' && pending.target === jira.key ? (
                  confirm(
                    `Imputer ${pending.value} sur ${jira.key} ?`,
                    'worklog-confirm',
                    () => logWork($, pending.target, pending.value),
                    'worklog-cancel',
                    () => update($, pendingRef, () => null),
                  )
                ) : (
                  field(
                    '⏱️ Imputer',
                    sized(
<Select
                      key="jira-worklog"
                      value="none"
                      options={[
                        { value: 'none', label: jira.timeSpent ? `${jira.timeSpent} déjà passé` : 'choisir une durée' },
                        ...WORK_DURATIONS.map(one => ({ value: one, label: `+ ${one}` })),
                      ]}
                      onSelect={value => {
                        if (value !== 'none') {
                          void update($, pendingRef, () => ({ kind: 'worklog', value, target: jira.key, url: jira.url }))
                        }
                      }}
                    />),
                  )
                )}
              </Box>}
              {jira.isReachable && timer?.key === jira.key && timer.day === dayOf(now) && (timer.entry.ms > 0 || timer.entry.isPaused) && (() => {
                const toLog = quarterDuration(timer.entry.ms)
                const control = (key: string, label: string, onPress: () => unknown) => (
                  <Box marginRight={1}>
                    <Button key={key} label={label} onPress={onPress} />
                  </Box>
                )
                return (
                  <Box flexDirection="column">
                    {field(
                      '⏱️ Temps',
                      <Text>
                        {minutes(timer.entry.ms)} aujourd'hui (estimé){timer.entry.isPaused ? ' · en pause' : ''}
                      </Text>,
                    )}
                    <Box marginLeft={FIELD_WIDTH}>
                      {control('timer-toggle', timer.entry.isPaused ? 'Reprendre' : '⏸ Pause', () =>
                        changeTimer($, jira.key, (entry, at) => (timer.entry.isPaused ? resume(entry, at) : pause(entry))),
                      )}
                      {control('timer-reset', '↺', () => changeTimer($, jira.key, (_, at) => reset(at)))}
                      {toLog !== null && !loggingWork && pending === null &&
                        control('timer-log', `Imputer ${toLog.text}`, () =>
                          update($, pendingRef, () => ({ kind: 'worklog', value: toLog.text, target: jira.key, url: jira.url })),
                        )}
                    </Box>
                  </Box>
                )
              })()}
              {jira.error && <Text color="warning">⚠️ Jira : {jira.error}</Text>}
            </Box>,
          )

    // ── Sentry ──
    const SENTRY_LOOK: Record<string, { icon: string; label: string; color: string }> = {
      unresolved: { icon: '❌', label: 'non résolu', color: 'error' },
      resolved: { icon: '✅', label: 'résolu', color: 'success' },
      ignored: { icon: '🔕', label: 'ignoré', color: 'inactive' },
    }
    const sentryIssues = jira?.sentry ?? []
    const sentrySection =
      sentryIssues.length === 0
        ? null
        : section(
            <Text weight="semibold">🐞 Sentry · {sentryIssues.length}</Text>,
            <Box flexDirection="column">
              {sentryIssues.map(issue => {
                const look = SENTRY_LOOK[issue.status] ?? { icon: '❔', label: issue.status || 'inconnu', color: 'text' }
                const asked = pending?.kind === 'sentry' && pending.url === issue.url ? pending : null
                return (
                  <Box flexDirection="column" marginTop={1}>
                    <Box>
                      <Text weight="semibold">{issue.shortId} </Text>
                      <Text color={look.color}>
                        {look.icon} {look.label}
                        {issue.substatus && issue.status === 'unresolved' ? ` (${issue.substatus})` : ''}{' '}
                      </Text>
                      <Link href={issue.url} label="Sentry ↗" />
                    </Box>
                    {issue.title && <Text>{issue.title}</Text>}
                    {issue.error === null ? (
                      <Text dimColor>
                        📈 {issue.occurrences} occurrence{issue.occurrences > 1 ? 's' : ''} · 👥 {issue.users}
                        {issue.lastSeen !== null ? ` · vu ${ago(now, issue.lastSeen)}` : ''}
                      </Text>
                    ) : (
                      <Text color="warning">⚠️ {issue.error}</Text>
                    )}
                    {issue.error === null && (
                      <Box marginTop={1}>
                        {sentryMoving === issue.url ? (
                          busy(`Changement d'état de ${issue.shortId}`)
                        ) : asked !== null ? (
                          confirm(
                            `Passer ${issue.shortId} en « ${SENTRY_STATES.find(one => one.value === asked.value)?.label.replace(/^→ /, '') ?? asked.value} » dans Sentry (production) ?`,
                            `sentry-confirm-${issue.shortId}`,
                            () => moveSentry($, asked.url, asked.value),
                            `sentry-cancel-${issue.shortId}`,
                            () => update($, pendingRef, () => null),
                          )
                        ) : (
                          field(
                            '🚦 État',
                            sized(
<Select
                              key={`sentry-${issue.shortId}`}
                              value="current"
                              options={[
                                { value: 'current', label: `${look.icon} ${look.label}` },
                                ...SENTRY_STATES.filter(one => one.value !== issue.status),
                              ]}
                              onSelect={value => {
                                if (value !== 'current') {
                                  void update($, pendingRef, () => ({ kind: 'sentry', value, target: issue.shortId, url: issue.url }))
                                }
                              }}
                            />),
                          )
                        )}
                      </Box>
                    )}
                  </Box>
                )
              })}
            </Box>,
          )

    // ── Session context ──
    const shorten = (shown: string) =>
      shown.length > CONTEXT_LABEL_MAX ? `${shown.slice(0, CONTEXT_LABEL_MAX - 1)}…` : shown
    const mrLabel = (ref: string) => shorten(link?.labels[ref] ?? (/^\d+$/.test(ref) ? `!${ref}` : `🌿 ${ref}`))
    const ticketLabel = (ref: string) => shorten(link?.labels[ref] ?? ref)
    const contextSection =
      link !== null && (link.mrs.length > 0 || link.tickets.length > 0)
        ? section(
            <Text weight="semibold">🧭 Contexte de la session</Text>,
            <Box flexDirection="column">
              {link.mrs.length > 0 && (
                <Box marginTop={1}>
                  {field(
                    '🔀 MR',
                    <Box width={SELECT_WIDTH} flexShrink={0} flexDirection="column" alignItems="stretch">
                      <Select
                        key="ctx-mr"
                        value={link.activeMr ?? 'branch'}
                        options={[
                          { value: 'branch', label: '🌿 celle de la branche' },
                          ...(link.activeMr === NO_MR ? [{ value: NO_MR, label: NO_MR_LABEL }] : []),
                          ...link.mrs.map(ref => ({ value: ref, label: mrLabel(ref) })),
                        ]}
                        onSelect={value => void choose($, 'mr', value === 'branch' ? null : value)}
                      />
                    </Box>,
                    link.activeMr !== null && link.activeMr !== NO_MR ? (
                      <Box marginLeft={1}>
                        <Button key="ctx-mr-forget" label="✕" onPress={() => forgetRef($, link.activeMr ?? '')} />
                      </Box>
                    ) : undefined,
                  )}
                </Box>
              )}
              {link.tickets.length > 0 && (
                <Box marginTop={link.mrs.length > 0 ? 0 : 1}>
                  {field(
                    '🎫 Ticket',
                    <Box width={SELECT_WIDTH} flexShrink={0} flexDirection="column" alignItems="stretch">
                      <Select
                        key="ctx-ticket"
                        value={link.activeTicket ?? 'mr'}
                        options={[
                          { value: 'mr', label: '🔗 celui de la MR' },
                          ...link.tickets.map(ref => ({ value: ref, label: ticketLabel(ref) })),
                        ]}
                        onSelect={value => void choose($, 'ticket', value === 'mr' ? null : value)}
                      />
                    </Box>,
                    link.activeTicket !== null ? (
                      <Box marginLeft={1}>
                        <Button key="ctx-ticket-forget" label="✕" onPress={() => forgetRef($, link.activeTicket ?? '')} />
                      </Box>
                    ) : undefined,
                  )}
                </Box>
              )}
            </Box>,
          )
        : null

    if (mr === null) {
      return (
        <Box flexDirection="column">
          {viewToggle}
          {contextSection}
          {section(
            branchLine(state.branch, null, state.isPinned),
            state.error ? (
              <Text>⚠️ {state.error}</Text>
            ) : link?.activeMr === NO_MR ? null : (
              <Text>🫥 Aucune MR ouverte pour cette branche.</Text>
            ),
          )}
          {jiraSection}
          {sentrySection}
          {footer}
        </Box>
      )
    }

    // ── Merge request ──
    const isOpen = mr.state === 'opened'
    const mergeLabel = mr.hasConflicts ? MERGE_STATUS.conflict : (MERGE_STATUS[mr.mergeStatus] ?? `🔎 ${mr.mergeStatus}`)
    const stateLine =
      mr.state === 'merged' ? (
        <Text color="merged" weight="semibold">
          🟣 Mergée{mr.mergedAt !== null ? ` ${ago(now, mr.mergedAt)}` : ''} dans {mr.targetBranch}{' '}
        </Text>
      ) : mr.state === 'closed' ? (
        <Text color="inactive" weight="semibold">
          ⛔ Fermée sans merge{mr.closedAt !== null ? ` ${ago(now, mr.closedAt)}` : ''}{' '}
        </Text>
      ) : (
        <Text weight="semibold">
          {mr.isDraft ? '📝 Draft' : ''}
          {mr.isDraft && mr.mergeStatus === 'draft_status' && !mr.hasConflicts ? '' : `${mr.isDraft ? ' · ' : ''}${mergeLabel}`}{' '}
        </Text>
      )

    const mrSection = section(
      <Text weight="semibold">
        🔀 !{mr.iid} {mr.title}
      </Text>,
      <Box flexDirection="column">
        <Box>
          {stateLine}
          <Link href={mr.url} label="GitLab ↗" />
        </Box>
        {branchLine(mr.sourceBranch, mr.targetBranch, state.isPinned)}
        {isOpen && (
          <Box marginTop={1}>
            {togglingDraft ? (
              busy('Mise à jour du titre')
            ) : (
              <Button
                key="draft-toggle"
                label={mr.isDraft ? '🚀 Marquer prête' : '📝 Repasser en draft'}
                onPress={() => toggleDraft($)}
              />
            )}
          </Box>
        )}
        {/* Alerts */}
        {isOpen && (mr.hasConflicts || mr.mergeStatus === 'conflict') && (
          <Box marginTop={1}>
            <Text color="error" weight="semibold">
              ⚔️ Conflits avec {mr.targetBranch} : à résoudre
            </Text>
          </Box>
        )}
        {isOpen && (mr.behindBy ?? 0) > 0 && (
          <Text color="warning">
            ⬇️ {mr.behindBy} commit{(mr.behindBy ?? 0) > 1 ? 's' : ''} de retard sur {mr.targetBranch}
          </Text>
        )}
        {isOpen && mr.mergeStatus === 'need_rebase' && <Text color="warning">⤴️ GitLab exige un rebase avant le merge</Text>}
        {mr.rebaseInProgress && busy('Rebase en cours sur GitLab')}
        {mr.mergeError && <Text color="warning">⚠️ {mr.mergeError}</Text>}
        {canRebase(mr) && (
          <Box marginTop={1} flexDirection="column">
            {rebaseState === 'running'
              ? busy('Demande de rebase')
              : rebaseState === 'confirm'
                ? confirm(
                    `Rebaser ${mr.sourceBranch} sur ${mr.targetBranch} ? La branche est réécrite sur GitLab : une copie locale se resynchronise par git pull --rebase.`,
                    'rebase-confirm',
                    () => rebaseBranch($),
                    'rebase-cancel',
                    () => update($, rebase, () => 'idle'),
                  )
                : (
                    <Button
                      key="rebase"
                      label={`⤴️ Remettre à jour sur ${mr.targetBranch}`}
                      onPress={() => update($, rebase, () => 'confirm')}
                    />
                  )}
          </Box>
        )}
        {/* Size and people */}
        {mr.diff !== null && (
          <Box marginTop={1}>
            <Text weight="semibold">
              📄 {mr.diff.files} fichier{mr.diff.files > 1 ? 's' : ''}{'  '}
            </Text>
            <Text color="success" weight="semibold">
              {mr.diff.isPartial ? '≥ ' : ''}+{mr.diff.additions}{'  '}
            </Text>
            <Text color="error" weight="semibold">
              {mr.diff.isPartial ? '≥ ' : ''}−{mr.diff.deletions}
            </Text>
          </Box>
        )}
        <Box marginTop={1} flexDirection="column">
          {mr.author !== null &&
            field('✍️ Auteur', <Text>@{mr.author}{mr.assignees.length === 1 && mr.assignees[0] === mr.author ? ' (assigné)' : ''}</Text>)}
          {mr.assignees.length > 0 &&
            !(mr.assignees.length === 1 && mr.assignees[0] === mr.author) &&
            field('👤 Assigné', <Text>{mr.assignees.map(name => `@${name}`).join(', ')}</Text>)}
          {mr.reviews.map((review, index) => {
            const look = REVIEW_STATE[review.state] ?? { icon: '❔', label: review.state, color: 'text' }
            return field(
              index === 0 ? '👀 Relecture' : '',
              <Box>
                <Text>@{review.username} </Text>
                <Text color={look.color}>
                  {look.icon} {look.label}
                </Text>
              </Box>,
            )
          })}
        </Box>
      </Box>,
    )

    // ── Pipeline ──
    const pipeline = mr.pipeline
    const look = PIPELINE[pipeline?.status ?? ''] ?? { icon: '❔', label: pipeline?.status ?? '', color: 'text' }
    const finished = pipeline ? finishedJobs(pipeline) : 0
    const jobList = (title: string, jobs: string[], icon: string, color: string) =>
      jobs.length === 0 ? null : (
        <Box marginTop={1} flexDirection="column">
          <Text dimColor>{title}</Text>
          {jobs.map(job => (
            <Text color={color}>
              {'  '}
              {icon} {job}
            </Text>
          ))}
        </Box>
      )
    const pipelineSection =
      pipeline === null
        ? null
        : section(
            <Box>
              <Text weight="semibold">🚦 Pipeline </Text>
              <Text color={look.color} weight="semibold">
                {look.icon} {look.label}{' '}
              </Text>
              <Link href={pipeline.url} label="GitLab ↗" />
            </Box>,
            <Box flexDirection="column">
              {pipeline.finishedAt !== null && pipeline.durationSeconds !== null ? (
                <Text dimColor>
                  ⏱️ {duration(pipeline.durationSeconds)} · terminé {ago(now, pipeline.finishedAt)}
                </Text>
              ) : pipeline.startedAt !== null ? (
                <Text dimColor>⏱️ {duration((now - pipeline.startedAt) / 1000)} écoulées</Text>
              ) : BUSY.includes(pipeline.status) ? (
                <Text dimColor>⏱️ pas encore démarré</Text>
              ) : null}
              {pipeline.total > 0 && (
                <Box marginTop={1} flexDirection="column">
                  <Progress
                    label="Jobs terminés"
                    value={finished}
                    max={pipeline.total}
                    valueText={`${finished}/${pipeline.total}`}
                    color={look.color}
                  />
                  <Text dimColor>
                    {[
                      ['✅', pipeline.counts.success],
                      ['❌', pipeline.counts.failed],
                      ['⚠️', pipeline.counts.tolerated],
                      ['🔄', pipeline.counts.running],
                      ['⏳', pipeline.counts.pending],
                      ['✋', pipeline.counts.manual],
                      ['⏭️', pipeline.counts.skipped + pipeline.counts.canceled],
                    ]
                      .filter(([, count]) => (count as number) > 0)
                      .map(([icon, count]) => `${icon} ${count}`)
                      .join('  ')}
                  </Text>
                </Box>
              )}
              {jobList('Jobs en échec', pipeline.failedJobs, '❌', 'error')}
              {jobList('Jobs en cours', pipeline.runningJobs.slice(0, 4), '🔄', 'suggestion')}
              {isOpen && !BUSY.includes(pipeline.status) && (
                <Box marginTop={1}>
                  {rerunState === 'running'
                    ? busy('Relance de la pipeline')
                    : rerunState === 'confirm'
                      ? confirm(
                          RETRYABLE.includes(pipeline.status) ? 'Relancer les jobs en échec ?' : 'Lancer une nouvelle pipeline ?',
                          'rerun-confirm',
                          () => rerunPipeline($),
                          'rerun-cancel',
                          () => update($, rerun, () => 'idle'),
                        )
                      : (
                          <Button
                            key="rerun"
                            label={RETRYABLE.includes(pipeline.status) ? '🔁 Relancer les jobs en échec' : '🔁 Relancer la pipeline'}
                            onPress={() => update($, rerun, () => 'confirm')}
                          />
                        )}
                </Box>
              )}
            </Box>,
          )

    // ── Unresolved threads, by file ──
    const threadGroups: Array<{ path: string | null; threads: Thread[] }> = []
    for (const thread of mr.threads) {
      const group = threadGroups.find(one => one.path === thread.path)
      if (group) group.threads.push(thread)
      else threadGroups.push({ path: thread.path, threads: [thread] })
    }
    threadGroups.sort((a, b) => Number(a.path === null) - Number(b.path === null))
    // The app's diff and file panes show the session's folder: only useful on the MR's own branch.
    const isLocalBranch = state.checkedOut !== '' && state.checkedOut === mr.sourceBranch
    const threadsSection =
      mr.threads.length === 0
        ? null
        : section(
      foldTitle(
        'threads-toggle',
        threadsOpen,
        mr.threads.length,
        <Text weight="semibold" color="warning">
          🧵 Fils non résolus · {mr.threads.length}
        </Text>,
        () => update($, isThreadsOpen, open => !open),
      ),
      threadsOpen && mr.threads.length > 0 ? (
        <Box flexDirection="column">
          {e.surface === 'desktop' && !isLocalBranch && threadGroups.some(group => group.path !== null) && (
            <Text dimColor>ℹ️ La session est sur {state.checkedOut || 'une autre branche'} : les lignes s'ouvrent dans GitLab.</Text>
          )}
          {threadGroups.map(group => {
            const where = group.path === null ? null : splitPath(group.path)
            return (
              <Box flexDirection="column" marginTop={1}>
                <Text weight="semibold">
                  {where ? `📄 ${where.file}` : '💬 Discussion générale'}
                  {group.threads.length > 1 ? ` · ${group.threads.length}` : ''}
                </Text>
                {where !== null && where.dir !== '' && (
                  <Text dimColor wrap="truncate-middle">
                    {'   '}
                    {where.dir}
                  </Text>
                )}
                {group.threads.map(thread => (
                  <Box flexDirection="column" marginTop={1} marginLeft={2}>
                    <Box>
                      {thread.path !== null && isLocalBranch && e.surface === 'desktop' ? (
                        <Box>
                          <Button
                            key={`diff-${thread.id}`}
                            label={thread.line !== null ? `L${thread.line} · diff` : 'diff'}
                            onPress={() => showInApp($, 'diff', thread.path ?? '', thread.line)}
                          />
                          <Text> </Text>
                          <Button key={`file-${thread.id}`} label="fichier" onPress={() => showInApp($, 'file', thread.path ?? '', thread.line)} />
                          <Text dimColor> · </Text>
                        </Box>
                      ) : thread.path !== null ? (
                        <Box>
                          <Link href={thread.url} label={thread.line !== null ? `L${thread.line}` : 'voir'} />
                          <Text dimColor> · </Text>
                        </Box>
                      ) : null}
                      <Text dimColor>
                        @{thread.author} · {ago(now, thread.createdAt)}{' '}
                      </Text>
                      <Link href={thread.url} label="↗" />
                    </Box>
                    <Box marginLeft={2}>
                      <Text>{thread.excerpt}</Text>
                    </Box>
                    {thread.replies > 0 && (
                      <Box marginLeft={2}>
                        <Text dimColor>
                          ↳ {thread.replies} réponse{thread.replies > 1 ? 's' : ''}
                          {thread.lastReplyAuthor ? ` · dernière de @${thread.lastReplyAuthor}` : ''}
                          {thread.lastReplyAt !== null ? ` ${ago(now, thread.lastReplyAt)}` : ''}
                        </Text>
                      </Box>
                    )}
                  </Box>
                ))}
              </Box>
            )
          })}
        </Box>
      ) : null,
    )

    // ── Other comments ──
    const commentsSection =
      mr.comments.length === 0
        ? null
        : section(
      foldTitle(
        'comments-toggle',
        commentsOpen,
        mr.comments.length,
        <Text weight="semibold">
          🗨️ Autres commentaires · {mr.commentCount}
          {commentsOpen && mr.commentCount > mr.comments.length ? ` (les ${mr.comments.length} derniers)` : ''}
        </Text>,
        () => update($, isCommentsOpen, open => !open),
      ),
      commentsOpen && mr.comments.length > 0 ? (
        <Box flexDirection="column">
          {mr.comments.map(comment => (
            <Box flexDirection="column" marginTop={1}>
              <Box>
                <Text weight="semibold">@{comment.author}</Text>
                <Text dimColor>
                  {' · '}
                  {ago(now, comment.createdAt)}
                  {comment.context === 'resolved'
                    ? ` · ✅ fil résolu${comment.location ? ` (${splitPath(comment.location).file})` : ''}`
                    : ''}{' '}
                </Text>
                <Link href={comment.url} label="↗" />
              </Box>
              <Box marginLeft={2}>
                <Text>{comment.excerpt}</Text>
              </Box>
            </Box>
          ))}
        </Box>
      ) : null,
    )

    return (
      <Box flexDirection="column">
        {viewToggle}
        {contextSection}
        {mrSection}
        {pipelineSection}
        {jiraSection}
        {sentrySection}
        {threadsSection}
        {commentsSection}
        {state.error && <Text color="warning">⚠️ {state.error}</Text>}
        {footer}
      </Box>
    )
  })
}
