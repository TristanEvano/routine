// The mod's options (plugin.json userConfig), checked. Nothing is set by default: an empty host or
// server turns that service off (the Atlassian server and the Jira site are detected when left empty),
// an empty GitLab host means any GitLab glab knows, and the ticket prefix is found per repository
// unless the options name it.

export type Config = {
  gitlabHost: string
  atlassianServer: string
  jiraSite: string
  // Raw option: "repo=PREFIX, other-repo=ABC", or one PREFIX for every repository; empty: detected.
  ticketPrefixes: string
  sentryServer: string
  sentryHost: string
  // Jira state names: where Commencer leads, and the path Clôturer follows (« A > B », 3 steps at most).
  startStatus: string
  closeStatus: string
  // The prefix in force for the session's repository (set at session start), '' when none is known.
  ticketPrefix: string
}

export const DEFAULTS: Config = {
  gitlabHost: '',
  atlassianServer: '',
  jiraSite: '',
  ticketPrefixes: '',
  sentryServer: '',
  sentryHost: '',
  startStatus: '',
  closeStatus: '',
  ticketPrefix: '',
}

const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/
const SERVER = /^[\w .:-]{1,100}$/
export const PREFIX = /^[A-Z][A-Z0-9]{0,19}$/
const REPO = /^[\w.-]{1,100}$/

function pick(value: unknown, pattern: RegExp, normalize: (raw: string) => string): string {
  if (typeof value !== 'string') return ''
  const raw = normalize(value.trim())
  return pattern.test(raw) ? raw : ''
}

const OPTION_NAMES = ['gitlabHost', 'atlassianServer', 'jiraSite', 'ticketPrefixes', 'sentryServer', 'sentryHost', 'startStatus', 'closeStatus']

// The options of one repository: the global ones, each given as text by its .git/claude-mods/routine.json replaced.
// No file, unreadable, or not a JSON object: the global options alone.
export function withRepository(options: Readonly<Record<string, unknown>>, file: string | null): Readonly<Record<string, unknown>> {
  if (file === null) return options
  try {
    const parsed: unknown = JSON.parse(file)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return options
    const own = Object.entries(parsed).filter(([key, value]) => OPTION_NAMES.includes(key) && typeof value === 'string')
    return { ...options, ...Object.fromEntries(own) }
  } catch {
    return options
  }
}

export function readConfig(options: Readonly<Record<string, unknown>>): Config {
  const lower = (raw: string) => raw.toLowerCase()
  const same = (raw: string) => raw
  return {
    gitlabHost: pick(options.gitlabHost, HOST, lower),
    atlassianServer: pick(options.atlassianServer, SERVER, same),
    jiraSite: pick(options.jiraSite, HOST, lower),
    ticketPrefixes: typeof options.ticketPrefixes === 'string' ? options.ticketPrefixes.trim() : '',
    sentryServer: pick(options.sentryServer, SERVER, same),
    sentryHost: pick(options.sentryHost, HOST, lower),
    startStatus: statusNames(options.startStatus).slice(0, 1).join(''),
    closeStatus: statusNames(options.closeStatus).slice(0, 3).join(' > '),
    ticketPrefix: '',
  }
}

// The prefix the options give a repository (by its folder name), or one for all: '' when they say nothing.
export function prefixFor(raw: string, repository: string): string {
  let shared = ''
  for (const entry of raw.split(',').map(one => one.trim()).filter(Boolean)) {
    const [left = '', right = ''] = entry.includes('=') ? entry.split('=', 2).map(one => one.trim()) : ['', entry]
    const prefix = right.toUpperCase()
    if (!PREFIX.test(prefix)) continue
    if (left === '') shared = prefix
    else if (REPO.test(left) && left === repository) return prefix
  }
  return shared
}

// Words shaped like ticket keys that are not tickets.
const NOT_TICKETS = new Set(['UTF', 'ISO', 'SHA', 'RFC', 'CVE', 'PSR', 'HTTP', 'TLS', 'SSL', 'ECMA', 'IEC', 'MD', 'X', 'GPL', 'AES', 'RSA'])

// Every ticket key in a text, whatever its project prefix (the overview spans projects).
export function ticketKeys(value: string): string[] {
  return [...value.matchAll(/\b([A-Z][A-Z0-9]{1,9}-\d+)\b/g)]
    .map(match => match[1] ?? '')
    .filter(key => key !== '' && !NOT_TICKETS.has(key.split('-')[0] ?? ''))
}

// The most frequent ticket prefix among commit subjects and branch names; '' under three mentions.
export function detectPrefix(lines: string): string {
  const counts = new Map<string, number>()
  for (const match of lines.matchAll(/\b([A-Z][A-Z0-9]{1,9})-\d+\b/g)) {
    const prefix = match[1] ?? ''
    if (NOT_TICKETS.has(prefix)) continue
    counts.set(prefix, (counts.get(prefix) ?? 0) + 1)
  }
  let best = ''
  let most = 2
  for (const [prefix, count] of counts) {
    if (count > most) {
      best = prefix
      most = count
    }
  }
  return best
}

// State names from an option: « A > B > C », each a short plain label.
export function statusNames(value: unknown): string[] {
  if (typeof value !== 'string') return []
  return value
    .split('>')
    .map(one => one.replace(/[\u0000-\u001F\u007F]/g, '').trim())
    .filter(one => one !== '' && one.length <= 60)
}

// A Jira name compared loosely: case, accents, emojis and punctuation left out.
export function sameStatus(name: string, wanted: string): boolean {
  const plain = (value: string) =>
    value
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  const left = plain(name)
  const right = plain(wanted)
  return right !== '' && (left === right || left.startsWith(`${right} `))
}

export function isJiraOn(config: Config): boolean {
  return config.atlassianServer !== '' && config.jiraSite !== ''
}

// The server of the first tool named mcp__<server>__getJiraIssue among the session's tools, null if none.
export function jiraServerFrom(toolNames: readonly string[]): string | null {
  for (const name of toolNames) {
    const server = /^mcp__(.+)__getJiraIssue$/.exec(name)?.[1] ?? ''
    if (SERVER.test(server)) return server
  }
  return null
}

type Resource = { url?: unknown; products?: unknown; scopes?: unknown }

// Jira is among a resource's products (or scopes), or the resource lists neither.
function hasJira(resource: Resource): boolean {
  const products = Array.isArray(resource.products) ? resource.products : null
  const scopes = Array.isArray(resource.scopes) ? resource.scopes : null
  if (products === null && scopes === null) return true
  const named = [...(products ?? []).map(one => (one as { id?: unknown } | null)?.id), ...(scopes ?? [])]
  return named.some(one => typeof one === 'string' && one.includes('jira'))
}

// The site host of the first Jira resource in a getAccessibleAtlassianResources answer, null if none.
export function jiraSiteFrom(body: string): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return null
  }
  const wrapped = parsed as { data?: { resources?: unknown }; resources?: unknown } | null
  const list = Array.isArray(parsed) ? parsed : (wrapped?.data?.resources ?? wrapped?.resources)
  for (const resource of Array.isArray(list) ? (list as Resource[]) : []) {
    if (resource === null || typeof resource.url !== 'string' || !hasJira(resource)) continue
    const host = /^https:\/\/([^/]+)/i.exec(resource.url)?.[1]?.toLowerCase() ?? ''
    if (HOST.test(host)) return host
  }
  return null
}

// The config with a detected Atlassian server and Jira site, the options winning; unchanged unless both are known.
export function withJira(config: Config, server: string, site: string): Config {
  if (server === '' || site === '') return config
  return { ...config, atlassianServer: config.atlassianServer || server, jiraSite: config.jiraSite || site }
}

export function isSentryOn(config: Config): boolean {
  return config.sentryServer !== '' && config.sentryHost !== ''
}

function escaped(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// A ticket key of the repository's project: PREFIX-123. Matches nothing while no prefix is known.
export function ticketPattern(config: Config, flags = ''): RegExp {
  return config.ticketPrefix === ''
    ? new RegExp('(?!)', flags)
    : new RegExp(`\\b(${escaped(config.ticketPrefix)}-\\d+)\\b`, flags)
}

// A Sentry issue link on the configured host.
export function sentryLinkPattern(config: Config): RegExp {
  return new RegExp(`https://${escaped(config.sentryHost)}/organizations/[\\w-]+/issues/[\\w-]+/?`, 'g')
}

// The host of a git remote URL (git@host:path, ssh://git@host/path, https://host/path), '' if unreadable.
export function remoteHost(url: string): string {
  const scp = /^[\w.-]+@([\w.-]+):/.exec(url)
  if (scp?.[1]) return scp[1].toLowerCase()
  const full = /^[a-z+]+:\/\/(?:[^@/]+@)?([\w.-]+)/i.exec(url)
  return full?.[1]?.toLowerCase() ?? ''
}
