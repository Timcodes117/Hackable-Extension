/**
 * Editor tools the mentor can call, plus server-side guardrails.
 * Port of backend/app/services/editor_tools.py.
 *
 * The extension applies the edits inside the page's Monaco editor. Comment and
 * pseudocode text arrives as plain prose; the extension wraps every line in the
 * language's comment marker with a "Mentor:" tag, so those tools cannot inject
 * runnable code. Only `write_code` inserts real code, and it is gated on the
 * student explicitly asking for it (plus an Apply/Decline prompt in the panel).
 */

import { diffArrays } from 'diff'

export const MAX_COMMENT_LINES = 8
export const MAX_PSEUDO_STEPS = 12
export const MAX_LINE_CHARS = 160
export const MAX_CODE_LINES = 60
export const MAX_DELTA_LINES = 36

export const TOOL_DECLARATIONS = [
  {
    name: 'insert_comment',
    description:
      'Insert a short explanatory or corrective comment directly below a ' +
      "specific line of the student's code. Use it to point at a bug, explain " +
      'what a line does, or ask a guiding question in-place. Write plain prose ' +
      'only — no code and no comment markers; the extension formats it.',
    parameters: {
      type: 'object',
      properties: {
        after_line: { type: 'integer', description: '1-based line number from CURRENT_CODE to comment under.' },
        anchor_text: { type: 'string', description: 'Exact text of that line, used to re-find it if the code shifted.' },
        kind: { type: 'string', enum: ['hint', 'fix', 'explain'] },
        text: { type: 'string', description: `The comment. At most ${MAX_COMMENT_LINES} short lines.` },
      },
      required: ['after_line', 'anchor_text', 'text'],
    },
  },
  {
    name: 'insert_pseudocode',
    description:
      'Insert an outline of the approach as numbered pseudocode steps (as ' +
      'comments) below a line. Use when the student needs structure, not code. ' +
      'Steps are plain English, not real syntax.',
    parameters: {
      type: 'object',
      properties: {
        after_line: { type: 'integer' },
        anchor_text: { type: 'string' },
        steps: { type: 'array', items: { type: 'string' }, description: `At most ${MAX_PSEUDO_STEPS} steps.` },
      },
      required: ['after_line', 'anchor_text', 'steps'],
    },
  },
  {
    name: 'write_code',
    description:
      'Insert a small piece of real code. ONLY when the student explicitly ' +
      "asked you to write code (e.g. 'write the loop', 'show me that line'). " +
      'Never paste a complete Accepted solution unless they asked for the ' +
      'full/complete answer. Otherwise the call is rejected.',
    parameters: {
      type: 'object',
      properties: {
        after_line: { type: 'integer', description: 'Insert below this line (0 = top of file).' },
        anchor_text: { type: 'string' },
        replace_start_line: { type: 'integer' },
        replace_end_line: { type: 'integer' },
        code: {
          type: 'string',
          description:
            'Code indented relative to column 0; the extension adds the ' +
            'surrounding indentation of the target line.',
        },
        summary: { type: 'string', description: 'One sentence shown to the student before they approve.' },
      },
      required: ['code', 'summary'],
    },
  },
  {
    name: 'clear_mentor_comments',
    description: 'Remove every comment line the mentor previously inserted.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'request_screenshot',
    description:
      'Ask to see the visible problem tab when CURRENT_CODE and RUN_OUTPUT ' +
      'are not enough (UI, diagrams, highlights, a panel the scraper missed). ' +
      'NEVER call this to read the editor or their code — CURRENT_CODE is ' +
      'the file. The student must tap Allow or Share tab. If they decline ' +
      'or it fails, tell them out loud to tap Share tab in the panel. Do ' +
      'not call this every turn or after they already shared the same view.',
    parameters: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'One short sentence shown to the student: why you need to see the page.',
        },
      },
      required: ['reason'],
    },
  },
] as const

// "Let me see the editor" — CURRENT_CODE is the file; a screenshot is not.
const EDITOR_PEEK = new RegExp(
  '\\b(' +
    '(see|look(?:ing)? at|read|check|inspect|review|show|get|capture|grab|watch)\\b' +
    '.{0,40}\\b(code|editor|file|listing|monaco|implementation|what they (wrote|typed))' +
    '|current[ _-]?code' +
    '|their (code|file|editor)' +
    "|what('s| is) in (the )?(editor|file)" +
    ')',
  'i',
)
const EDITOR_PEEK_REJECT =
  'Rejected: CURRENT_CODE is the editor. Do not screenshot to read code. ' +
  'Call request_screenshot only for UI, diagrams, highlights, or a panel ' +
  'that is not in CURRENT_CODE or RUN_OUTPUT.'

const CODE_REQUEST = new RegExp(
  '\\b(' +
    '(write|type|put|add|insert|fill in|implement)\\b.{0,40}\\b' +
    '(code|solution|it|this|that|function|loop|line|hash|part|piece|snippet|helper)' +
    '|show me (the )?(code|solution|answer)' +
    '|give me (the )?(code|solution|answer)' +
    '|just (write|do|solve) it' +
    '|do it for me' +
    ')',
  'i',
)

const FULL_SOLUTION_ASK = new RegExp(
  '\\b(' +
    '(full|complete|whole|entire) (solution|answer|code|file)' +
    '|solve (the )?(whole |entire )?(problem|question|challenge) for me' +
    '|just solve it' +
    ')',
  'i',
)

const FULL_DUMP_SUMMARY = new RegExp(
  '\\b(' +
    '(full|complete|whole|entire|correct).{0,40}(solution|answer|implementation|file)' +
    '|reset the file' +
    '|only the correct' +
    '|leave only' +
    ')',
  'i',
)
const FULL_DUMP_REJECT =
  'Rejected: that is a complete solution dump. The student asked for a piece ' +
  'of code, not the full answer. Insert only the next few lines, or use ' +
  'insert_pseudocode / insert_comment. write_code for an entire Accepted ' +
  'file is allowed only if they said they want the full/complete solution.'

/** Python's str.splitlines() for the common line endings (no trailing empty line). */
export function splitLines(text: string): string[] {
  if (!text) return []
  const lines = text.split(/\r\n|\r|\n/)
  if (lines.length && lines[lines.length - 1] === '' && /(\r\n|\r|\n)$/.test(text)) lines.pop()
  return lines
}

/** Rolling window of what the student recently said or typed. */
export class UserUtterances {
  private items: Array<[number, string]> = []

  constructor(
    private readonly windowMs = 120_000,
    private readonly now: () => number = Date.now,
  ) {}

  add(text: string): void {
    const t = (text ?? '').trim()
    if (!t) return
    this.items.push([this.now(), t])
    if (this.items.length > 40) this.items.shift()
  }

  recentText(): string {
    const cutoff = this.now() - this.windowMs
    return this.items
      .filter(([ts]) => ts >= cutoff)
      .map(([, t]) => t)
      .join(' ')
  }

  askedForCode(): boolean {
    return CODE_REQUEST.test(this.recentText()) || this.askedForFullSolution()
  }

  askedForFullSolution(): boolean {
    return FULL_SOLUTION_ASK.test(this.recentText())
  }
}

function cleanLine(line: string): string {
  let l = line.trim().replace(/^`+|`+$/g, '')
  l = l.replace(/^(#|\/\/|--)\s*/, '')
  return l.slice(0, MAX_LINE_CHARS)
}

function int(v: unknown): number {
  const n = typeof v === 'number' ? v : Number.parseInt(String(v ?? ''), 10)
  return Number.isFinite(n) ? Math.trunc(n) : 0
}

function looksFullFileReplace(args: Record<string, unknown>, currentCode: string | null): boolean {
  const start = int(args.replace_start_line)
  const end = int(args.replace_end_line)
  if (start > 1 || end < 1) return false
  const fileLines = splitLines(currentCode ?? '').length
  if (fileLines && end >= Math.max(fileLines - 1, 1)) return true
  return end >= 8
}

export type EditPayload = Record<string, unknown> & { action: string }

/** Returns [payload for the extension, null] or [null, rejection reason]. */
export function validateCall(
  name: string,
  args: Record<string, unknown>,
  utterances: UserUtterances,
  currentCode: string | null = null,
): [EditPayload, null] | [null, string] {
  if (name === 'clear_mentor_comments') return [{ action: 'clear_mentor_comments' }, null]

  if (name === 'request_screenshot') {
    const reason = cleanLine(String(args.reason ?? ''))
    if (!reason) return [null, 'Say why you need to see the page.']
    if (EDITOR_PEEK.test(reason)) return [null, EDITOR_PEEK_REJECT]
    return [{ action: 'request_screenshot', reason }, null]
  }

  if (name === 'insert_comment') {
    const lines = splitLines(String(args.text ?? ''))
      .map(cleanLine)
      .filter(Boolean)
      .slice(0, MAX_COMMENT_LINES)
    if (!lines.length) return [null, 'Empty comment.']
    return [
      {
        action: 'insert_comment',
        after_line: int(args.after_line),
        anchor_text: String(args.anchor_text ?? ''),
        kind: String(args.kind || 'hint'),
        lines,
      },
      null,
    ]
  }

  if (name === 'insert_pseudocode') {
    const raw = Array.isArray(args.steps) ? args.steps : []
    const steps = raw
      .map((s) => cleanLine(String(s)))
      .filter(Boolean)
      .slice(0, MAX_PSEUDO_STEPS)
    if (!steps.length) return [null, 'No pseudocode steps.']
    return [
      {
        action: 'insert_pseudocode',
        after_line: int(args.after_line),
        anchor_text: String(args.anchor_text ?? ''),
        lines: steps.map((s, i) => `${i + 1}. ${s}`),
      },
      null,
    ]
  }

  if (name === 'write_code') {
    if (!utterances.askedForCode()) {
      return [
        null,
        'Rejected: the student has not explicitly asked you to write code. ' +
          'Give a hint, a comment, or pseudocode instead, or ask whether they ' +
          'want you to write it.',
      ]
    }
    const summary = String(args.summary ?? '')
    if (
      !utterances.askedForFullSolution() &&
      (FULL_DUMP_SUMMARY.test(summary) || looksFullFileReplace(args, currentCode))
    ) {
      return [null, FULL_DUMP_REJECT]
    }
    let code = String(args.code ?? '').replace(/^\n+|\n+$/g, '')
    code = code.replace(/^```[\w+-]*\n|\n```$/g, '')
    if (!code.trim()) return [null, 'Empty code.']
    if (splitLines(code).length > MAX_CODE_LINES) return [null, `Too long; keep inserts under ${MAX_CODE_LINES} lines.`]
    const payload: EditPayload = {
      action: 'write_code',
      after_line: int(args.after_line),
      anchor_text: String(args.anchor_text ?? ''),
      code,
      summary: String(args.summary || 'Insert code'),
    }
    const start = int(args.replace_start_line)
    const end = int(args.replace_end_line)
    if (start && end && end >= start) {
      payload.replace_start_line = start
      payload.replace_end_line = end
    }
    return [payload, null]
  }

  return [null, `Unknown tool ${name}.`]
}

export function numberLines(code: string): string {
  const lines = splitLines(code)
  if (!lines.length) lines.push('')
  const width = String(lines.length).length
  return lines.map((l, i) => `${String(i + 1).padStart(width)}| ${l}`).join('\n')
}

/** Compact line hunks, or null if a full snapshot is cheaper. */
export function changedHunks(oldText: string, newText: string): string[] | null {
  if (oldText === newText) return []
  const parts = diffArrays(splitLines(oldText), splitLines(newText))
  const hunks: string[] = []
  let changed = 0
  let j = 0 // index into the new file
  let k = 0
  while (k < parts.length) {
    const part = parts[k]!
    if (!part.added && !part.removed) {
      j += part.count ?? part.value.length
      k++
      continue
    }
    // Merge a removed run with the added run that follows it (a "replace").
    let removed = 0
    let added: string[] = []
    while (k < parts.length && (parts[k]!.added || parts[k]!.removed)) {
      const p = parts[k]!
      if (p.removed) removed += p.count ?? p.value.length
      else added = added.concat(p.value)
      k++
    }
    changed += Math.max(removed, added.length, 1)
    if (changed > MAX_DELTA_LINES) return null
    if (!added.length) {
      hunks.push(`${j + 1}: (deleted ${removed} line(s) that were here)`)
      continue
    }
    const start = j + 1
    const end = j + added.length
    const numbered = added.map((line, i) => `${j + i + 1}| ${line}`).join('\n')
    hunks.push(`${start}-${end}:\n${numbered}`)
    j += added.length
  }
  return hunks
}
