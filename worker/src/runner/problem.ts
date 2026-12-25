/** Turns what the extension read from the page into something the sandbox can run. */

import type { ProblemContext } from '../models'
import type { FunctionMeta, RunnerJob, RunnerLanguage, TestInput } from './container'

export interface TestCase {
  input: TestInput
  expected: string
}

export interface Problem {
  language: RunnerLanguage
  meta: (FunctionMeta & { paramNames: string[] }) | null
  /** HackerRank code that runs before and after the student's. */
  head: string
  tail: string
  /** The statement's own examples. */
  examples: TestCase[]
  /** "Return the answer in any order." */
  anyOrder: boolean
  /** More than one answer is right, so a mismatch proves nothing. */
  manyAnswers: boolean
}

export function runnerLanguage(ctx: ProblemContext): RunnerLanguage | null {
  const lang = (ctx.language ?? '').toLowerCase().replaceAll('++', 'pp').replace(/[^a-z0-9]/g, '')
  if (/^(python|pypy)3/.test(lang)) return 'python'
  if (lang === 'python') {
    // On LeetCode "Python" means Python 2, but Monaco also calls Python 3 "python".
    // Only Python 3 stubs have type hints.
    if (ctx.platform !== 'leetcode') return 'python'
    return /def \w+\(self[^)]*:/.test(ctx.starter_code || ctx.current_code || '') ? 'python' : null
  }
  if (['javascript', 'javascriptnodejs', 'js', 'nodejs'].includes(lang)) return 'javascript'
  if (/^java\d*$/.test(lang)) return 'java'
  if (/^cpp\d*$/.test(lang)) return 'cpp'
  return null
}

const BASE_TYPES = new Set(['integer', 'long', 'double', 'boolean', 'string', 'character', 'ListNode', 'TreeNode'])

function typeSupported(type: string): boolean {
  if (type.endsWith('[]')) return typeSupported(type.slice(0, -2))
  const inner = /^list<(.+)>$/.exec(type)
  return inner ? typeSupported(inner[1]!) : BASE_TYPES.has(type)
}

/** LeetCode's metaData JSON. Null for design problems and ones with a custom judge. */
export function parseMeta(raw: string | null): Problem['meta'] {
  let m: Record<string, unknown>
  try {
    m = JSON.parse(raw ?? '') as Record<string, unknown>
  } catch {
    return null
  }
  const params = m?.params as Array<{ name?: unknown; type?: unknown }> | undefined
  const returns = (m?.return as { type?: unknown } | undefined)?.type
  if (m?.manual || typeof m?.name !== 'string' || !/^[A-Za-z_]\w*$/.test(m.name)) return null
  if (!Array.isArray(params) || !params.length || typeof returns !== 'string') return null
  const types = params.map((p) => String(p?.type))
  if (!types.every(typeSupported) || !(returns === 'void' || typeSupported(returns))) return null
  const output = (m.output as { paramindex?: unknown } | undefined)?.paramindex
  const index = typeof output === 'number' && output >= 0 && output < types.length ? output : 0
  return { name: m.name, params: types, returns, output_param: index, paramNames: params.map((p) => String(p?.name)) }
}

/** JSON.parse, but refusing integers JavaScript would silently round. */
function parseJson(text: string): unknown {
  if (/\d{16,}/.test(text.replace(/"(?:[^"\\]|\\.)*"/g, ''))) throw new Error('number too large')
  return JSON.parse(text)
}

/** `nums = [2,7], target = 9`, or the same with each part on its own line. */
export function parseArgs(text: string, names: string[]): unknown[] | null {
  const marks: Array<{ from: number; to: number }> = []
  let at = 0
  for (const name of names) {
    const re = new RegExp(`(?:^|[\\s,])${name.replace(/[^\w]/g, '\\$&')}\\s*=\\s*`, 'g')
    re.lastIndex = at
    const m = re.exec(text)
    if (!m) return null
    marks.push({ from: m.index, to: re.lastIndex })
    at = re.lastIndex
  }
  try {
    return marks.map((m, i) => parseJson(text.slice(m.to, marks[i + 1]?.from).trim().replace(/,$/, '')))
  } catch {
    return null
  }
}

/** A JSON answer in one canonical form, or null if the text isn't plain JSON. */
export function parseAnswer(text: string): string | null {
  try {
    return JSON.stringify(parseJson(text.trim()))
  } catch {
    return null
  }
}

function leetcodeExamples(ctx: ProblemContext, names: string[]): TestCase[] {
  const read = (text: string): TestCase[] => {
    const out: TestCase[] = []
    const re = /Input:?\s*([\s\S]*?)\s*Output:?[ \t]*\n?[ \t]*([^\n]*)/g
    for (const m of text.matchAll(re)) {
      const input = parseArgs(m[1]!, names)
      const expected = parseAnswer(m[2]!)
      if (input && expected !== null) out.push({ input, expected })
    }
    return out
  }
  const own = read(ctx.examples.join('\n\n'))
  return own.length ? own : read(ctx.description_text ?? '')
}

function hackerrankExamples(ctx: ProblemContext): TestCase[] {
  const part = (label: string) => ctx.examples.find((e) => e.startsWith(label))?.slice(label.length)
  const input = part('Sample Input:\n')
  const expected = part('Sample Output:\n')
  return input !== undefined && expected !== undefined ? [{ input: `${input}\n`, expected }] : []
}

function harness(ctx: ProblemContext): { head: string; tail: string } {
  const raw = ctx.harness_code ?? ''
  const before = /\[Runs BEFORE the student's code\]\n([\s\S]*?)(?=\n\n\[Runs AFTER the student's code\]\n|$)/.exec(raw)
  const after = /\[Runs AFTER the student's code\]\n([\s\S]*)$/.exec(raw)
  return { head: before?.[1] ?? '', tail: after?.[1] ?? '' }
}

/** Null when Hackable can't run this one: other languages, design problems, no usable example. */
export function toProblem(ctx: ProblemContext | null): Problem | null {
  if (!ctx) return null
  const language = runnerLanguage(ctx)
  if (!language) return null
  let meta: Problem['meta'] = null
  let examples: TestCase[]
  let parts = { head: '', tail: '' }
  if (ctx.platform === 'leetcode') {
    meta = parseMeta(ctx.meta_data)
    if (!meta) return null
    examples = leetcodeExamples(ctx, meta.paramNames)
  } else if (ctx.platform === 'hackerrank') {
    examples = hackerrankExamples(ctx)
    parts = harness(ctx)
  } else {
    return null
  }
  if (!examples.length) return null
  const text = ctx.description_text ?? ''
  return {
    language,
    meta,
    ...parts,
    examples,
    anyOrder: /\bany order\b/i.test(text),
    manyAnswers: /\bany (one )?of them\b|\bany (valid|such|correct|possible)\b|\bmultiple (valid |correct |possible )?(answers|solutions)\b/i.test(text),
  }
}

/** Student code plus HackerRank's glue, unless the editor already shows the glue. */
export function assemble(p: Problem, code: string): { code: string; lineOffset: number } {
  const squash = (s: string) => s.replace(/\s+/g, ' ').trim()
  const has = (glue: string) => !glue.trim() || squash(code).includes(squash(glue))
  const head = has(p.head) ? '' : `${p.head}\n`
  const tail = has(p.tail) ? '' : `\n${p.tail}\n`
  return { code: head + code + tail, lineOffset: head.split('\n').length - 1 }
}

const CPP_TYPES: Record<string, string> = {
  integer: 'int',
  long: 'long long',
  double: 'double',
  boolean: 'bool',
  string: 'std::string',
  character: 'char',
  ListNode: 'ListNode*',
  TreeNode: 'TreeNode*',
}

function cppType(type: string): string {
  const inner = type.endsWith('[]') ? type.slice(0, -2) : /^list<(.+)>$/.exec(type)?.[1]
  return inner ? `std::vector<${cppType(inner)}>` : CPP_TYPES[type]!
}

/** C++ can't look a method up by name, so its caller is written per problem. */
export function cppMain(meta: FunctionMeta): string {
  const args = meta.params.map((_, i) => `a${i}`)
  const call = `Solution().${meta.name}(${args.join(', ')})`
  return [
    '#include "leetcode.h"',
    'using namespace std;',
    '#include "solution.cpp"',
    'int main() {',
    '  hk::Json args = hk::read_args();',
    ...meta.params.map((p, i) => `  ${cppType(p)} a${i} = hk::from_json<${cppType(p)}>(args.items.at(${i}));`),
    ...(meta.returns === 'void' ? [`  ${call};`, `  hk::write_result(a${meta.output_param});`] : [`  auto r = ${call};`, '  hk::write_result(r);']),
    '}',
    '',
  ].join('\n')
}

export function toJob(p: Problem, code: string, tests: TestInput[]): RunnerJob {
  const { paramNames: _names, ...meta } = p.meta ?? { paramNames: [] }
  return {
    language: p.language,
    mode: p.meta ? 'function' : 'stdio',
    code,
    meta: p.meta ? (meta as FunctionMeta) : null,
    main: p.meta && p.language === 'cpp' ? cppMain(p.meta) : null,
    tests,
  }
}

const close = (a: number, b: number) => a === b || Math.abs(a - b) <= 1e-5 * Math.max(1, Math.abs(a), Math.abs(b))

function sameJson(a: unknown, b: unknown, floats: boolean): boolean {
  if (typeof a === 'number' && typeof b === 'number') return floats ? close(a, b) : a === b
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => sameJson(x, b[i], floats))
  return a === b
}

function sorted(v: unknown): unknown {
  if (!Array.isArray(v)) return v
  const key = (x: unknown) => JSON.stringify(x)
  return v.map(sorted).sort((x, y) => (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : 0))
}

export function sameAnswer(p: Problem, expected: string, got: string): boolean {
  if (p.meta) {
    try {
      const [a, b] = [JSON.parse(expected) as unknown, JSON.parse(got) as unknown]
      const type = p.meta.returns === 'void' ? p.meta.params[p.meta.output_param]! : p.meta.returns
      return p.anyOrder ? sameJson(sorted(a), sorted(b), type.includes('double')) : sameJson(a, b, type.includes('double'))
    } catch {
      return false
    }
  }
  const lines = (s: string) => s.replace(/\r/g, '').trimEnd().split('\n').map((l) => l.trimEnd())
  let [a, b] = [lines(expected), lines(got)]
  if (p.anyOrder) [a, b] = [a.sort(), b.sort()]
  if (a.length !== b.length) return false
  return a.every((line, i) => {
    if (line === b[i]) return true
    const [x, y] = [line.trim().split(/\s+/), b[i]!.trim().split(/\s+/)]
    const float = /^-?\d*\.\d+(e-?\d+)?$/i
    return x.length === y.length && x.every((t, j) => t === y[j] || (float.test(t) && float.test(y[j]!) && close(Number(t), Number(y[j]))))
  })
}

/** How a test reads to a person: `nums = [2,7], target = 9`, or raw stdin. */
export function showInput(p: Problem, input: TestInput): string {
  if (typeof input === 'string') return input.trimEnd()
  return input.map((v, i) => `${p.meta?.paramNames[i] ?? `arg${i + 1}`} = ${JSON.stringify(v)}`).join(', ')
}
