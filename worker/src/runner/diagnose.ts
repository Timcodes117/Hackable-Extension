/** Runs a student's failing code and writes the TEST_REPORT the coach speaks from. */

import type { RunnerJob, RunnerResult, TestRun } from './container'
import { assemble, sameAnswer, showInput, toJob, type Problem, type TestCase } from './problem'
import type { Reference } from './reference'

const clip = (s: string, max = 400) => (s.length > max ? `${s.slice(0, max)}…` : s)

/** Error text with line numbers as the student sees them, without HackerRank's glue. */
export function studentLines(text: string, offset: number, lines: number): string {
  return text.replace(/\/tmp\/(src|build|run)-\w+\//g, '').replace(/(solution\.\w+"?(?:, line |:))(\d+)/gi, (all, before: string, n: string) => {
    const line = Number(n) - offset
    if (!offset && line <= lines) return all
    return line >= 1 && line <= lines ? before + line : `${before}(the site's own code)`
  })
}

type Source = 'site' | 'example' | 'edge'
const SOURCES: Record<Source, string> = {
  site: 'the case the site showed',
  example: "one of the statement's examples",
  edge: "Hackable's own edge case, answer from the verified solution",
}

export async function diagnose(
  p: Problem,
  code: string,
  site: { verdict: string | null; test: TestCase | null },
  ref: Reference | null,
  run: (job: RunnerJob) => Promise<RunnerResult>,
): Promise<string> {
  const tests: Array<TestCase & { source: Source }> = []
  const seen = new Set<string>()
  const add = (source: Source, list: TestCase[]) => {
    for (const t of list) {
      const id = JSON.stringify(t.input).replace(/(\\n)+"$/, '"')
      if (!seen.has(id)) tests.push({ ...t, source })
      seen.add(id)
    }
  }
  add('site', site.test ? [site.test] : [])
  add('example', p.examples)
  add('edge', ref?.tests ?? [])

  const full = assemble(p, code)
  const result = await run(toJob(p, full.code, tests.map((t) => t.input)))
  const lineCount = code.split('\n').length
  const tidy = (s: string) => clip(studentLines(s, full.lineOffset, lineCount), 1500)
  const verdict = site.verdict ?? 'failed'
  const out = [`[TEST_REPORT — Hackable ran the student's code in its own sandbox. The site said: ${verdict}.]`]

  if (result.compile_error) {
    out.push(`It does not compile:\n${tidy(result.compile_error)}`)
    if (!/compil/i.test(verdict)) {
      out.push(
        'The site did compile it, so this may only be a version difference. Do not call it a mistake; coach from RUN_OUTPUT.',
      )
    }
    return finish(out)
  }

  let passed = 0
  let unclear = 0
  let notRun = 0
  let first: { test: (typeof tests)[number]; run: TestRun } | null = null
  tests.forEach((test, i) => {
    const r = result.results[i]
    if (!r || r.status === 'not_run') notRun++
    else if (r.status === 'ok' && sameAnswer(p, test.expected, r.output)) passed++
    // Several answers may be right, so a different one is not a failure.
    else if (r.status === 'ok' && p.manyAnswers) unclear++
    else first ??= { test, run: r }
  })
  out.push(
    `${passed} of ${tests.length} tests passed.` +
      (unclear ? ` ${unclear} gave a different answer, which may also be valid.` : '') +
      (notRun ? ` ${notRun} were not run after a time-out.` : ''),
  )

  const failure = first as { test: (typeof tests)[number]; run: TestRun } | null
  if (failure) {
    const { test, run: r } = failure
    out.push(`First failing input (${SOURCES[test.source]}):\n${clip(showInput(p, test.input))}`)
    out.push(`Expected:\n${clip(test.expected)}`)
    if (r.status === 'ok') out.push(`Their code gave:\n${clip(r.output) || '(nothing)'}`)
    else if (r.status === 'timeout') out.push('Their code did not finish in time on this input. On a small input that usually means a loop that never ends.')
    else out.push(`Their code crashed:\n${tidy(r.stderr) || '(no message)'}`)
    if (r.stdout.trim()) out.push(`They printed:\n${clip(r.stdout.trim())}`)
  } else if (/time/i.test(verdict)) {
    out.push(
      'Nothing fails on small inputs, so the answers look right and the speed is the problem.' +
        (ref ? ` The verified solution is ${ref.complexity}.` : ''),
    )
  } else {
    out.push('Nothing failed here, so the site is failing on a case Hackable does not have. Say that honestly and do not name a cause.')
  }
  return finish(out)
}

function finish(parts: string[]): string {
  parts.push(
    'Speak now: one or two sentences, ending in one question. Use the failing input, not the fix. ' +
      'Mention a line only if the report names it. Never state the algorithm or say what to change.',
  )
  return parts.join('\n\n')
}

export const DIAGNOSIS_UNAVAILABLE =
  '[TEST_REPORT unavailable — Hackable could not run the code this time. Do not claim it was tested. ' +
  'Coach from RUN_OUTPUT and CURRENT_CODE: one short sentence toward the cause, then one question.]'
