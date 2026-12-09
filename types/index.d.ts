export type Thread = {
  id: string
  author: string
  createdAt: number
  path: string | null
  line: number | null
  excerpt: string
  url: string
  replies: number
  lastReplyAuthor: string | null
  lastReplyAt: number | null
}

export type Comment = {
  author: string
  createdAt: number
  excerpt: string
  url: string
  // 'resolved' for a note of a resolved thread, 'general' otherwise.
  context: 'general' | 'resolved'
  location: string | null
}

export type JobCounts = {
  success: number
  failed: number
  // Failed jobs marked allow_failure: they do not fail the pipeline.
  tolerated: number
  running: number
  pending: number
  skipped: number
  canceled: number
  manual: number
}

export type Pipeline = {
  id: number
  source: string
  status: string
  startedAt: number | null
  finishedAt: number | null
  durationSeconds: number | null
  url: string
  counts: JobCounts
  total: number
  failedJobs: string[]
  toleratedJobs: string[]
  runningJobs: string[]
}

export type JiraTransition = {
  id: string
  name: string
  to: string
}

export type SentryIssue = {
  url: string
  shortId: string
  title: string
  status: string
  substatus: string
  occurrences: number
  users: number
  lastSeen: number | null
  error: string | null
}

export type JiraIssue = {
  key: string
  url: string
  summary: string | null
  status: string | null
  statusCategory: string | null
  type: string | null
  assignee: string | null
  description: string | null
  transitions: JiraTransition[]
  timeSpent: string | null
  sentry: SentryIssue[]
  // Whether the connector answered: the actions (state, imputation) only show then.
  isReachable: boolean
  error: string | null
}

export type DiffStats = {
  files: number
  additions: number
  deletions: number
  // Some files came back without their diff (too large or collapsed): the counts are a floor.
  isPartial: boolean
}

export type MergeRequest = {
  iid: number
  projectId: string
  title: string
  url: string
  sourceBranch: string
  targetBranch: string
  author: string | null
  assignees: string[]
  reviewers: string[]
  // Each reviewer's state (unreviewed, reviewed, requested_changes, approved, unapproved), approvers included.
  reviews: Array<{ username: string; state: string }>
  isApproved: boolean
  state: string
  mergedAt: number | null
  closedAt: number | null
  behindBy: number | null
  diff: DiffStats | null
  rebaseInProgress: boolean
  mergeError: string | null
  isDraft: boolean
  mergeStatus: string
  hasConflicts: boolean
  pipeline: Pipeline | null
  threads: Thread[]
  comments: Comment[]
  commentCount: number
  jiraKey: string | null
}

export type MrSnapshot = {
  branch: string
  // The branch checked out in the session's folder: the app's diff pane shows that one.
  checkedOut: string
  isPinned: boolean
  checkedAt: number
  mr: MergeRequest | null
  jira: JiraIssue | null
  error: string | null
}

// What the session is linked to, kept per session id in $.store so it outlives restarts.
// Lists are newest first; null active = follow the checked-out branch (MR) or the MR's ticket.
export type SessionLink = {
  mrs: string[]
  tickets: string[]
  activeMr: string | null
  activeTicket: string | null
  labels: Record<string, string>
  updatedAt: number
}

// The overview of the person's work (spike).
export type WorkMr = {
  // Project-qualified reference: host/group/project!iid.
  ref: string
  iid: number
  title: string
  state: string
  isDraft: boolean
  hasConflicts: boolean
  isReview: boolean
  url: string
}

export type WorkItem = {
  id: string
  group: 'start' | 'progress' | 'close'
  ticket: { key: string; summary: string; status: string; statusCategory: string; url: string } | null
  mrs: WorkMr[]
}

export type WorkSnapshot = {
  checkedAt: number
  items: WorkItem[]
  // One line per source in error (a GitLab list, Jira); the items are then the last valid ones.
  errors: string[]
}

// Today's time estimate of one ticket (hooks/timer.ts).
export type TimerEntry = {
  ms: number
  // Last counted activity (epoch ms), or the time of a resume, a reset or a logging; null when paused or not started.
  lastAt: number | null
  isPaused: boolean
}

// What routine adds to `$` for other mods: open or close its pane.
export type Routine = {
  // Opens the pane (or brings it forward), or closes it when shown; resolves whether it is now open.
  togglePane: () => Promise<boolean>
  // Whether the pane is the one the surface shows.
  isPaneShown: () => Promise<boolean>
}

declare module 'claude-code' {
  interface EngineInterface {
    routine: Routine
  }

  interface PluginState {
    'routine': {
      snapshot: Shaped<MrSnapshot | null>
      isLoading: boolean
      isJiraOpen: boolean
      isThreadsOpen: Shaped<boolean>
      isCommentsOpen: Shaped<boolean>
      link: Shaped<SessionLink | null>
      view: 'session' | 'work'
      work: Shaped<WorkSnapshot | null>
      isWorkLoading: boolean
      // The work item an action runs on, and a Clôturer waiting for its confirm or its pick.
      workBusy: string | null
      closing: { id: string; path: string[]; choices: Array<{ id: string; label: string }> } | null
      // Per ticket key: the path steps a stopped Clôturer got through, and the state it reached.
      closeProgress: Record<string, { done: number; reached: string }>
      workOpen: Shaped<{ start: boolean; progress: boolean; close: boolean }>
      rerun: 'idle' | 'confirm' | 'running'
      rebase: 'idle' | 'confirm' | 'running'
      isTogglingDraft: boolean
      isLoggingWork: boolean
      // An action waiting for Confirmer / Annuler, with the item it acts on.
      // Today's estimate for the ticket shown in the session, and its day (2026-11-27).
      timer: Shaped<{ key: string; day: string; entry: TimerEntry } | null>
      pending: { kind: 'worklog' | 'sentry'; value: string; target: string; url: string } | null
      isMovingJira: boolean
      movingSentry: string | null
      // The newest transcript row read for finished tools.
      seen: string | null
      drawnAt: number
      egg: { text: string; until: number } | null
    }
  }
}
