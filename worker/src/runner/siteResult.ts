/** Reads the verdict LeetCode or HackerRank already gave, from the extension's `run_output` text. */

import type { ProblemContext } from '../models'
import { runLooksSolved } from '../mentor/text'
import { parseAnswer, parseArgs, type Problem, type TestCase } from './problem'

export interface SiteResult {
  outcome: 'passed' | 'failed' | 'unknown'
  /** "Wrong Answer", "Time Limit Exceeded", … when the site names one. */
  verdict: string | null
}

const VERDICT =
  /\b(wrong answer|runtime error|compile error|compilation error|time limit exceeded|terminated due to timeout|memory limit exceeded|output limit exceeded|segmentation fault|abort called)\b/i

export function readSiteResult(ctx: ProblemContext): SiteResult {
  const text = ctx.run_output?.trim() ?? ''
  const verdict = VERDICT.exec(text)?.[1] ?? null
  if (ctx.platform === 'hackerrank') {
    const summary = /^Test cases: (.*)$/m.exec(text)?.[1]
    if (verdict || (summary && /: Failed\b/.test(summary))) return { outcome: 'failed', verdict }
    if (summary || runLooksSolved(text)) return { outcome: 'passed', verdict: null }
    return { outcome: 'unknown', verdict: null }
  }
  if (verdict) return { outcome: 'failed', verdict }
  return { outcome: /\baccepted\b/i.test(text) ? 'passed' : 'unknown', verdict: null }
}

const LABELS = '(?:Last Executed Input|Input(?: \\(stdin\\))?|Your Output(?: \\(stdout\\))?|Stdout|Output|Expected(?: Output)?|Compiler Message|Debug output|Diff|Contribute a testcase)'

function section(text: string, label: string): string | null {
  const m = new RegExp(`(?:^|\\n)${label}:?[ \\t]*\\n([\\s\\S]*?)(?=\\n+${LABELS}:?[ \\t]*(?:\\n|$)|$)`, 'i').exec(text)
  return m ? m[1]! : null
}

/** The case the site shows as failing, with the site's own expected answer. */
export function siteTestCase(p: Problem, ctx: ProblemContext): TestCase | null {
  const text = ctx.run_output ?? ''
  const input = section(text, 'Last Executed Input') ?? section(text, 'Input(?: \\(stdin\\))?')
  const expected = section(text, 'Expected(?: Output)?')
  if (input === null || expected === null || /…/.test(input + expected)) return null
  if (p.meta) {
    const args = parseArgs(input, p.meta.paramNames)
    const answer = parseAnswer(expected.split('\n\n')[0]!)
    return args && answer !== null ? { input: args, expected: answer } : null
  }
  const value = (s: string) => (s.trim() === '(empty)' ? '' : s)
  return { input: `${value(input)}\n`, expected: value(expected) }
}
