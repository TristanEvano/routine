// The tools the session finished, read from new transcript rows (pure: no $, tested on its own).
import type { SessionMessage } from 'claude-code'

// A finished tool's output read for MRs and tickets, at most.
export const TOOL_OUTPUT_MAX = 100_000

export type Called = { tool: string; input: Record<string, unknown> }
export type FinishedTool = Called & { id: string; output: string }

// What a finished tool printed: a shell command's stdout and stderr, any other tool's text as the model read it.
export function toolOutput(tool: string, result: unknown, text: string | undefined): string {
  const shell = (result ?? {}) as { stdout?: unknown; stderr?: unknown }
  const isShell = tool === 'Bash' && typeof shell.stdout === 'string' && typeof shell.stderr === 'string'
  const output = isShell ? `${shell.stdout}${shell.stderr}` : (text ?? '')
  return output.slice(0, TOOL_OUTPUT_MAX)
}

function isAnswered(use: { result?: unknown; text?: string }): boolean {
  return use.text !== undefined || use.result !== undefined
}

// The tools answered in `rows`, oldest first; a call still in flight waits in `pending` for its result row.
export function finishedTools(
  rows: readonly SessionMessage[],
  pending: ReadonlyMap<string, Called>,
): { finished: FinishedTool[]; pending: Map<string, Called> } {
  const waiting = new Map(pending)
  const finished: FinishedTool[] = []
  for (const row of rows) {
    for (const use of row.toolUses) {
      const called = { tool: use.tool, input: use.input ?? {} }
      if (!isAnswered(use)) waiting.set(use.tool_use_id, called)
      else finished.push({ ...called, id: use.tool_use_id, output: toolOutput(use.tool, use.result, use.text) })
    }
    for (const answer of row.toolResults ?? []) {
      const called = waiting.get(answer.tool_use_id)
      if (called === undefined) continue
      waiting.delete(answer.tool_use_id)
      finished.push({ ...called, id: answer.tool_use_id, output: toolOutput(called.tool, answer.result, answer.text) })
    }
  }
  return { finished, pending: waiting }
}
