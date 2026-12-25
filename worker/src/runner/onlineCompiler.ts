/**
 * Runs jobs on OnlineCompiler.io instead of the Cloudflare sandbox, so Hackable
 * can be tested on Cloudflare's free plan. Same job in, same result out.
 *
 * One request carries a whole batch (POST /api/run-tests/). Their service insists
 * on an expected output per test; we send an empty one, ignore their verdict on
 * the answer, and compare here. Answers come back as a file, not stdout, so the
 * student's own prints can't mix with them.
 *
 * They keep code and input for 365 days: https://onlinecompiler.io/privacy
 */

import type { RunnerJob, RunnerLanguage, RunnerResult, TestRun } from './container'
import { DRIVERS } from './drivers'

const URL_RUN_TESTS = 'https://api.onlinecompiler.io/api/run-tests/'
const COMPILERS: Record<RunnerLanguage, string> = {
  python: 'python-3.14',
  javascript: 'nodejs-24',
  java: 'openjdk-25',
  cpp: 'g++-15-cpp20',
}
const TIME_LIMIT_S: Record<RunnerLanguage, number> = { python: 2, javascript: 2, java: 5, cpp: 2 }
const REQUEST_TIMEOUT_MS = 75_000
const MAX_TRIES = 5
const MAX_WAIT_S = 15
const ANSWER = 'answer.txt'

// LeetCode imports these for the student. Same line, so line numbers hold.
const JAVA_IMPORTS = 'import java.util.*; import java.util.function.*; import java.util.stream.*; import java.math.*; '

/** HackerRank's code writes to the file named by OUTPUT_PATH, which we can't set here. */
const OUTPUT_PATH: Record<RunnerLanguage, [RegExp, string]> = {
  python: [
    /os\.environ\[\s*(['"])OUTPUT_PATH\1\s*\]|os\.(?:getenv|environ\.get)\(\s*(['"])OUTPUT_PATH\2\s*\)/g,
    `(os.environ['OUTPUT_DIR'] + '/${ANSWER}')`,
  ],
  javascript: [/process\.env(?:\.OUTPUT_PATH\b|\[\s*(['"])OUTPUT_PATH\1\s*\])/g, `(process.env.OUTPUT_DIR + '/${ANSWER}')`],
  java: [/System\.getenv\(\s*"OUTPUT_PATH"\s*\)/g, `(System.getenv("OUTPUT_DIR") + "/${ANSWER}")`],
  cpp: [/(?:std::)?getenv\(\s*"OUTPUT_PATH"\s*\)/g, `(std::string(getenv("OUTPUT_DIR")) + "/${ANSWER}").c_str()`],
}

interface Program {
  code: string
  files: Array<{ name: string; content: string }>
  /** The program should leave its answer in ANSWER. */
  writesAnswer: boolean
}

export function toProgram(job: RunnerJob): Program {
  if (job.mode === 'stdio') {
    const [pattern, replacement] = OUTPUT_PATH[job.language]
    const code = job.code.replace(pattern, () => replacement)
    return { code, files: [], writesAnswer: code !== job.code }
  }
  const file = (name: string, content: string) => ({ name, content })
  const meta = file('meta.json', JSON.stringify(job.meta))
  switch (job.language) {
    case 'python':
      return { code: DRIVERS['driver.py'], files: [meta, file('solution.py', job.code)], writesAnswer: true }
    case 'javascript':
      return { code: DRIVERS['driver.js'], files: [meta, file('solution.js', job.code)], writesAnswer: true }
    case 'java':
      return {
        code: DRIVERS['Driver.java'],
        files: [
          meta,
          file('Solution.java', JAVA_IMPORTS + job.code),
          file('ListNode.java', DRIVERS['ListNode.java']),
          file('TreeNode.java', DRIVERS['TreeNode.java']),
        ],
        writesAnswer: true,
      }
    case 'cpp':
      return {
        // Out-of-range reads then crash with a message instead of returning junk.
        code: `#define _GLIBCXX_ASSERTIONS 1\n${job.main}`,
        files: [file('leetcode.h', DRIVERS['leetcode.h']), file('solution.cpp', job.code)],
        writesAnswer: true,
      }
  }
}

interface ApiTest {
  verdict: string
  time?: string | number | null
  exit_code?: number | null
  signal?: number | null
  output?: string
  error?: string
  truncated?: boolean
  files?: Array<{ name: string; content_base64: string }>
  files_truncated?: boolean
}

interface ApiResponse {
  verdict: string
  compile_error?: string | null
  tests: ApiTest[]
}

const NOTES: Record<string, string> = {
  memory_limit_exceeded: 'It ran out of memory (512 MB).',
  output_limit_exceeded: 'It printed far too much output.',
}

/** Their program is called code.py, code.cc, …; reports talk about solution.*. */
function rename(text: string, job: RunnerJob): string {
  return job.mode === 'stdio' ? text.replace(/[^\s"'(]*\b(?:code|Main)\.(py|js|java|cc)\b/g, 'solution.$1') : text
}

function decode(base64: string): string {
  return new TextDecoder().decode(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)))
}

export function readResponse(job: RunnerJob, program: Program, res: ApiResponse): RunnerResult {
  if (!Array.isArray(res.tests) || res.tests.length !== job.tests.length) throw new Error('OnlineCompiler.io sent an unexpected reply')
  if (res.compile_error || res.verdict === 'compilation_error') {
    return { compile_error: rename(res.compile_error || 'Compile error', job), results: [] }
  }
  let answers = 0
  let finished = 0
  const results = res.tests.map((t): TestRun => {
    if (t.verdict === 'internal_error') throw new Error('OnlineCompiler.io had an internal error')
    const run = { output: '', stdout: '', stderr: rename((t.error ?? '').trim(), job), ms: Math.round(Number(t.time ?? 0) * 1000) || 0 }
    if (t.verdict === 'skipped') return { ...run, status: 'not_run' }
    const file = t.files?.find((f) => f.name === ANSWER)
    const stdout = t.output ?? ''
    if (t.verdict === 'time_limit_exceeded') return { ...run, status: 'timeout', stdout }
    if (t.verdict !== 'accepted' && t.verdict !== 'wrong_answer') {
      const note = NOTES[t.verdict] ?? (t.signal ? `Killed by signal ${t.signal}` : '')
      return { ...run, status: 'error', stdout, stderr: `${run.stderr}\n${note}`.trim() }
    }
    finished++
    if (file) {
      answers++
      return { ...run, status: 'ok', output: decode(file.content_base64), stdout }
    }
    // Without a file the answer is stdout, and a cut-off answer can't be compared.
    if (t.files_truncated || (!program.writesAnswer && t.truncated)) return { ...run, status: 'not_run' }
    return program.writesAnswer && job.mode === 'function'
      ? { ...run, status: 'ok', stdout }
      : { ...run, status: 'ok', output: stdout }
  })
  // One missing answer can be the student's doing (an early exit). None at all means we can't read the results.
  if (program.writesAnswer && finished > 0 && answers === 0) throw new Error('OnlineCompiler.io returned no answer files')
  return { compile_error: null, results }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function runOnline(apiKey: string, job: RunnerJob): Promise<RunnerResult> {
  const program = toProgram(job)
  const body = JSON.stringify({
    compiler: COMPILERS[job.language],
    code: program.code,
    files: program.files,
    tests: job.tests.map((t) => ({ input: typeof t === 'string' ? t : JSON.stringify(t), expected_output: '' })),
    time_limit: TIME_LIMIT_S[job.language],
    // Every answer looks wrong to them, and by default they stop at the first one.
    stop_on_failure: false,
  })
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(URL_RUN_TESTS, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: apiKey },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (res.ok) return readResponse(job, program, (await res.json()) as ApiResponse)
    const why = (await res.text()).slice(0, 300)
    // The free plan runs 4 tests at once for the whole account and refuses the rest.
    // No Retry-After means waiting won't help: the month's runs are used up.
    const wait = Number(res.headers.get('retry-after'))
    const busy = (res.status === 429 || res.status === 503) && wait > 0
    if (!busy || attempt === MAX_TRIES || wait > MAX_WAIT_S) throw new Error(`OnlineCompiler.io refused the run: ${res.status} ${why}`)
    await sleep(wait * 1000 + Math.random() * 500)
  }
}
