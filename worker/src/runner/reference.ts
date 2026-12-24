/**
 * One checked solution per problem and language, made once and shared.
 *
 * The text model writes a solution, a separate slow-but-simple checker, and
 * edge-case inputs. Both programs run on the statement's examples; an edge case
 * is kept only if both give the same answer. The checker also rejects inputs
 * that break the constraints, so students are never failed on an illegal input.
 */

import type { ProblemContext } from '../models'
import type { RunnerJob, RunnerResult } from './container'
import { assemble, sameAnswer, showInput, toJob, type Problem, type TestCase } from './problem'

export interface Reference {
  /** Stays on the server. Never sent to the voice model or the extension. */
  code: string
  approach: string
  complexity: string
  edgeCases: string[]
  tests: TestCase[]
}

interface Draft {
  approach: string
  complexity: string
  edge_cases: string[]
  solution: string
  checker: string
  tests: string[]
}

export const DRAFT_SCHEMA = {
  type: 'OBJECT',
  properties: {
    approach: { type: 'STRING' },
    complexity: { type: 'STRING' },
    edge_cases: { type: 'ARRAY', items: { type: 'STRING' } },
    solution: { type: 'STRING' },
    checker: { type: 'STRING' },
    tests: { type: 'ARRAY', items: { type: 'STRING' } },
  },
  required: ['approach', 'complexity', 'edge_cases', 'solution', 'checker', 'tests'],
}

export interface SolveDeps {
  /** Ask the text model for JSON in DRAFT_SCHEMA's shape. Throws if it can't answer. */
  generate: (prompt: string) => Promise<unknown>
  /** Run in the sandbox. Throws if the sandbox itself fails or the run limit is reached. */
  run: (job: RunnerJob) => Promise<RunnerResult>
}

const MAX_TRIES = 3
const MAX_TESTS = 10
/** Bump to redo every stored solution after changing the prompt or drivers. */
const VERSION = 1
const RETRY_FAILED_AFTER_S = 7 * 24 * 3600

const LANGUAGE_NAMES = { python: 'Python 3.12', javascript: 'JavaScript (Node 22)', java: 'Java 21', cpp: 'C++20' }

export async function referenceKey(p: Problem, ctx: ProblemContext): Promise<string> {
  const text = JSON.stringify([
    VERSION, ctx.platform, ctx.problem_id, p.language, p.meta, p.head, p.tail, p.examples,
    ctx.description_text, ctx.constraints, ctx.starter_code,
  ]).replace(/(\\n|\s)+/g, ' ')
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** undefined = nothing stored; null = tried recently and failed. */
export async function loadReference(db: D1Database, key: string): Promise<Reference | null | undefined> {
  const row = await db
    .prepare("SELECT data FROM reference_solutions WHERE key = ? AND (status = 'verified' OR created_at > unixepoch() - ?)")
    .bind(key, RETRY_FAILED_AFTER_S)
    .first<{ data: string | null }>()
  if (!row) return undefined
  return row.data ? (JSON.parse(row.data) as Reference) : null
}

export async function saveReference(db: D1Database, key: string, p: Problem, ctx: ProblemContext, ref: Reference | null): Promise<void> {
  await db
    .prepare(
      `INSERT INTO reference_solutions (key, platform, problem_id, language, status, data) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET status = excluded.status, data = excluded.data, created_at = unixepoch()
       WHERE reference_solutions.status = 'failed'`,
    )
    .bind(key, ctx.platform, ctx.problem_id, p.language, ref ? 'verified' : 'failed', ref && JSON.stringify(ref))
    .run()
}

export function draftPrompt(p: Problem, ctx: ProblemContext, feedback: string | null): string {
  const shape = p.meta
    ? `Write LeetCode-style code with the method \`${p.meta.name}\`, exactly as in the starter code. No main program.\n` +
      `Each entry of "tests" is a JSON array of the arguments in order (${p.meta.paramNames.join(', ')}), written as a string.`
    : 'Write the part the student writes. ' +
      (p.head || p.tail
        ? 'The site adds the BEFORE and AFTER code below around it; do not repeat that code.\n'
        : 'It is a whole program that reads stdin and prints to stdout.\n') +
      'Each entry of "tests" is the exact stdin text.'
  return [
    `Solve this ${ctx.platform} problem in ${LANGUAGE_NAMES[p.language]}. Your code will be executed.`,
    shape,
    `"solution": correct and efficient enough for the largest allowed input.
"checker": a second, independent program with the same interface. Use the simplest brute force, not the same idea. ` +
      `It must first check every stated constraint on the input and crash (raise, throw or exit non-zero) if one is broken.
"tests": 8 to ${MAX_TESTS} small inputs that commonly break wrong solutions: the smallest allowed size, duplicates, negatives, ties, ` +
      `already-sorted, boundary values. Obey every constraint. Keep each under 300 characters. Inputs only, no answers.
"approach": one or two plain sentences on the idea. No code.
"complexity": time and space, like "O(n) time, O(n) space".
"edge_cases": 2 to 5 short phrases naming what tends to be missed. No code.`,
    `TITLE: ${ctx.title ?? 'unknown'}\n\nSTATEMENT:\n${ctx.description_text ?? ''}\n\nCONSTRAINTS:\n${ctx.constraints.join('\n')}`,
    `EXAMPLES:\n${p.examples.map((t) => `Input: ${showInput(p, t.input)}\nOutput: ${t.expected}`).join('\n\n')}`,
    ctx.starter_code ? `STARTER CODE:\n${ctx.starter_code}` : '',
    p.head ? `BEFORE:\n${p.head}` : '',
    p.tail ? `AFTER:\n${p.tail}` : '',
    feedback ? `YOUR LAST TRY FAILED. Fix it:\n${feedback}` : '',
  ]
    .filter(Boolean)
    .join('\n\n')
}

function parseDraft(p: Problem, raw: unknown): (Omit<Draft, 'tests'> & { tests: TestCase['input'][] }) | null {
  const d = raw as Partial<Draft> | null
  if (!d || typeof d.solution !== 'string' || typeof d.checker !== 'string') return null
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  const unfence = (s: string) => s.replace(/^\s*```\w*\n/, '').replace(/\n```\s*$/, '')
  const tests: TestCase['input'][] = []
  for (const t of strings(d.tests).slice(0, MAX_TESTS)) {
    if (!p.meta) {
      tests.push(t.endsWith('\n') ? t : `${t}\n`)
      continue
    }
    try {
      const args = JSON.parse(t) as unknown
      if (Array.isArray(args) && args.length === p.meta.params.length) tests.push(args)
    } catch {
      /* not a usable test */
    }
  }
  return {
    approach: String(d.approach ?? '').slice(0, 600),
    complexity: String(d.complexity ?? '').slice(0, 120),
    edge_cases: strings(d.edge_cases).slice(0, 5).map((s) => s.slice(0, 160)),
    solution: unfence(d.solution),
    checker: unfence(d.checker),
    tests,
  }
}

/** What went wrong on the statement's own examples, or null if all pass. */
function exampleFailure(p: Problem, name: string, r: RunnerResult): string | null {
  if (r.compile_error) return `The ${name} did not compile:\n${r.compile_error}`
  for (const [i, ex] of p.examples.entries()) {
    const got = r.results[i]
    if (got?.status === 'ok' && sameAnswer(p, ex.expected, got.output)) continue
    const what = got?.status === 'ok' ? `returned ${got.output.slice(0, 500)}` : `${got?.status}: ${got?.stderr.slice(-1500)}`
    return `The ${name} failed on ${showInput(p, ex.input)}\nExpected ${ex.expected}\nIt ${what}`
  }
  return null
}

/** Null when no solution passed the examples in MAX_TRIES tries. */
export async function solve(p: Problem, ctx: ProblemContext, deps: SolveDeps): Promise<Reference | null> {
  let feedback: string | null = null
  let best: Reference | null = null
  for (let i = 0; i < MAX_TRIES; i++) {
    const draft = parseDraft(p, await deps.generate(draftPrompt(p, ctx, feedback)))
    if (!draft) {
      feedback = 'The reply was not in the requested JSON shape.'
      continue
    }
    const inputs = [...p.examples.map((e) => e.input), ...draft.tests]
    const run = (code: string) => deps.run(toJob(p, assemble(p, code).code, inputs))
    const solution = await run(draft.solution)
    feedback = exampleFailure(p, 'solution', solution)
    if (feedback) continue
    best = {
      code: draft.solution,
      approach: draft.approach,
      complexity: draft.complexity,
      edgeCases: draft.edge_cases,
      tests: [],
    }
    const checker = await run(draft.checker)
    feedback = exampleFailure(p, 'checker', checker)
    if (feedback) continue
    const first = p.examples.length
    draft.tests.forEach((input, t) => {
      const [a, b] = [solution.results[first + t], checker.results[first + t]]
      if (a?.status === 'ok' && b?.status === 'ok' && sameAnswer(p, a.output, b.output)) {
        best!.tests.push({ input, expected: a.output })
      }
    })
    return best
  }
  return best
}
