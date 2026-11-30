// Text helpers: anything from GitLab or Jira goes through clean() or text() before it is shown.

export type Json = Record<string, unknown>

// Control, bidi and invisible format characters (not the joiners U+200C/U+200D emoji sequences need). A Text holding a control character is refused and
// the whole pane goes blank; a bidi override can disguise a line. Tab and newline stay.
const UNSAFE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g

export function clean(value: string): string {
  return value.replace(UNSAFE, '')
}

export function text(value: unknown): string {
  return typeof value === 'string' ? clean(value) : ''
}

export function firstLine(value: string, max = 160): string {
  const flat = clean(value).replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}
