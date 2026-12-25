import { afterEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error plain build script without types
import { bundle } from '../runner/bundle-drivers.mjs'
import type { Env } from '../src/env'
import driversSource from '../src/runner/drivers.ts?raw'
import { runOnline, toProgram } from '../src/runner/onlineCompiler'
import { pickRunner } from '../src/runner/provider'
import { toJob, toProblem } from '../src/runner/problem'
import type { RunnerJob } from '../src/runner/container'
import { leetcode } from './fixtures'

const job = toJob(toProblem(leetcode())!, 'class Solution: pass', [[[2, 7], 9], [[3, 3], 6]])
const stdio = (language: RunnerJob['language'], code: string): RunnerJob => ({ language, mode: 'stdio', code, meta: null, main: null, tests: ['1 2\n'] })
const answer = (text: string) => ({ verdict: 'wrong_answer', time: '0.12', output: 'debug', error: '', files: [{ name: 'answer.txt', content_base64: btoa(text) }] })
const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers })

function api(...replies: Response[]) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => replies.shift()!)
  vi.stubGlobal('fetch', fetch)
  return fetch
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('OnlineCompiler.io', () => {
  it('sends one batch, without expected answers, and asks it not to stop early', async () => {
    const fetch = api(reply({ verdict: 'wrong_answer', compile_error: null, tests: [answer('[0,1]'), answer('[1,0]')] }))
    const out = await runOnline('KEY', job)
    expect(out.results.map((r) => [r.status, r.output, r.stdout, r.ms])).toEqual([['ok', '[0,1]', 'debug', 120], ['ok', '[1,0]', 'debug', 120]])
    const init = fetch.mock.calls[0]![1]
    expect((init.headers as Record<string, string>).Authorization).toBe('KEY')
    const body = JSON.parse(init.body as string) as Record<string, unknown>
    expect(body).toMatchObject({ compiler: 'python-3.14', stop_on_failure: false, tests: [{ input: '[[2,7],9]', expected_output: '' }, { input: '[[3,3],6]', expected_output: '' }] })
  })

  it('waits and retries when all slots are busy', async () => {
    vi.useFakeTimers()
    const fetch = api(reply({ error: 'busy' }, 429, { 'retry-after': '2' }), reply({ verdict: 'x', tests: [answer('1'), answer('2')] }))
    const out = runOnline('KEY', job)
    await vi.advanceTimersByTimeAsync(3000)
    expect((await out).results).toHaveLength(2)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('does not retry a used-up month or a bad key', async () => {
    const fetch = api(reply({ error: 'monthly' }, 429), reply({ error: 'key' }, 401))
    await expect(runOnline('KEY', job)).rejects.toThrow('429')
    await expect(runOnline('KEY', job)).rejects.toThrow('401')
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('maps verdicts, and never blames the student for a missing or cut-off answer', async () => {
    const one = (t: object, j = stdio('python', 'print(3)')) => {
      api(reply({ verdict: 'x', compile_error: null, tests: [t] }))
      return runOnline('KEY', j)
    }
    expect((await one({ verdict: 'accepted', output: '3\n' })).results[0]).toMatchObject({ status: 'ok', output: '3\n' })
    expect((await one({ verdict: 'wrong_answer', output: 'x', truncated: true })).results[0]!.status).toBe('not_run')
    expect((await one({ verdict: 'time_limit_exceeded' })).results[0]!.status).toBe('timeout')
    expect((await one({ verdict: 'runtime_error', error: 'File "/app/code.py", line 2' })).results[0]).toMatchObject({ status: 'error', stderr: 'File "solution.py", line 2' })
    expect((await one({ verdict: 'memory_limit_exceeded' })).results[0]!.stderr).toContain('512 MB')
    await expect(one({ verdict: 'internal_error' })).rejects.toThrow('internal error')
    await expect(one({ verdict: 'wrong_answer', output: '' }, { ...job, tests: [[[1], 1]] })).rejects.toThrow('no answer files')
    api(reply({ verdict: 'compilation_error', compile_error: 'code.java:3: error', tests: [{ verdict: 'compilation_error' }] }))
    expect(await runOnline('KEY', stdio('java', ''))).toEqual({ compile_error: 'solution.java:3: error', results: [] })
  })

  it.each([
    ['python', "fptr = open(os.environ['OUTPUT_PATH'], 'w')"],
    ['javascript', 'const ws = fs.createWriteStream(process.env.OUTPUT_PATH);'],
    ['java', 'new FileWriter(System.getenv("OUTPUT_PATH"))'],
    ['cpp', 'ofstream fout(getenv("OUTPUT_PATH"));'],
  ] as const)('points HackerRank %s code at the folder that comes back', (language, code) => {
    const p = toProgram(stdio(language, code))
    expect(p.writesAnswer).toBe(true)
    expect(p.code).not.toContain('OUTPUT_PATH')
    expect(p.code).toContain('OUTPUT_DIR')
    expect(toProgram(stdio(language, 'x')).writesAnswer).toBe(false)
  })

  it('has up-to-date drivers (run `npm run drivers` if this fails)', () => {
    expect(driversSource.replaceAll('\r\n', '\n')).toBe(bundle())
  })
})

describe('choosing a runner', () => {
  const pick = (env: Partial<Env>) => pickRunner(env as Env, 's')
  it('needs the setting and what it depends on', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(pick({ CODE_RUNNER_PROVIDER: 'onlinecompiler', ONLINECOMPILER_API_KEY: 'k' })).toBeTypeOf('function')
    expect(pick({ CODE_RUNNER_PROVIDER: 'onlinecompiler' })).toBeNull()
    expect(pick({ CODE_RUNNER_PROVIDER: 'cloudflare', ONLINECOMPILER_API_KEY: 'k' })).toBeNull()
    expect(pick({ CODE_RUNNER_PROVIDER: 'off', ONLINECOMPILER_API_KEY: 'k' })).toBeNull()
  })
  it('sends sandbox runs to the binding', async () => {
    const run = vi.fn(async () => ({ compile_error: null, results: [] }))
    const getByName = vi.fn(() => ({ run }))
    await pick({ CODE_RUNNER_PROVIDER: 'cloudflare', CODE_RUNNER: { getByName } as unknown as Env['CODE_RUNNER'] })!('student', job)
    expect(getByName).toHaveBeenCalledWith('student:s')
  })
})
