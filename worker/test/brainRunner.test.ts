import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ServerMessage } from '../src/models'
import type { RunnerResult } from '../src/runner/container'
import { leetcode } from './fixtures'

type Handler = (msg: Record<string, unknown>) => void
const live = vi.hoisted(() => ({ sent: [] as string[], setups: [] as string[], onMessage: null as Handler | null }))

vi.mock('../src/gemini/live', async (original) => ({
  ...(await original<object>()),
  LiveConnection: class {
    closed = new Promise(() => undefined)
    constructor(_key: string, _version: string, onMessage: Handler) {
      live.onMessage = onMessage
    }
    async connect(setup: unknown) {
      live.setups.push(JSON.stringify(setup))
    }
    sendRealtimeText(text: string) {
      live.sent.push(text)
    }
    sendClientText(text: string) {
      live.sent.push(text)
    }
    close() {}
  },
}))

const { MentorBrain } = await import('../src/mentor/session')
const { RunnerSession } = await import('../src/runner/session')

const REFERENCE = { code: 'SECRET_SOLUTION', approach: 'remember what you have seen', complexity: 'O(n)', edgeCases: ['duplicates'], tests: [] }
const FAILED = 'Wrong Answer\n\nInput:\nnums = [3,3]\ntarget = 6\n\nOutput:\n[]\n\nExpected:\n[0,1]'

/** Just enough D1: a stored reference and a run counter. */
function db() {
  const statement = { bind: () => statement, first: async () => ({ data: JSON.stringify(REFERENCE) }), run: async () => ({}) }
  return { prepare: () => statement, batch: async () => [{ results: [] }, { results: [{ n: 1 }] }] } as unknown as D1Database
}

let emitted: ServerMessage[]
let finishRun: (r: RunnerResult) => void
const exec = vi.fn(() => new Promise<RunnerResult>((r) => (finishRun = r)))
const settle = () => vi.advanceTimersByTimeAsync(10)
const count = (what: string) => live.sent.filter((t) => t.startsWith(what)).length

async function start() {
  const runner = new RunnerSession({ db: db(), sessionId: 's', uid: 'u', exec, generateJson: null })
  const brain = new MentorBrain(
    { apiKey: 'k', liveModel: 'm', textModel: 't', liveApiVersion: 'v' },
    (m) => void (m instanceof Uint8Array || emitted.push(m)),
    () => undefined,
    runner,
  )
  brain.start({ context: leetcode(), history: [], card: null, learner: null, handoff: null })
  await vi.waitFor(() => expect(live.sent.join() + live.setups.join()).toContain('remember what you have seen'))
  return brain
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  live.sent = []
  live.setups = []
  emitted = []
  exec.mockClear()
})
afterEach(() => vi.useRealTimers())

it('waits for the run, then coaches from the report once the mentor stops talking', async () => {
  const brain = await start()
  brain.updateContext(leetcode({ run_output: FAILED, run_at: 1 }))
  expect(live.sent.at(-1)).toMatch(/you are checking what broke/)
  await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(1))

  live.onMessage!({ serverContent: { modelTurn: { parts: [{ inlineData: { data: 'AAAA' } }] } } })
  finishRun({ compile_error: null, results: [{ status: 'ok', output: '[]', stdout: '', stderr: '', ms: 1 }] })
  await settle()
  expect(count('[TEST_REPORT')).toBe(0)
  live.onMessage!({ serverContent: { turnComplete: true } })
  expect(count('[TEST_REPORT')).toBe(1)
  expect(live.sent.at(-1)).toContain('nums = [3,3], target = 6')
  expect(live.sent.join() + live.setups.join() + JSON.stringify(emitted)).not.toContain('SECRET_SOLUTION')
  brain.stop()
})

it('runs nothing while they type or when the site says accepted', async () => {
  const brain = await start()
  brain.updateContext(leetcode({ current_code: 'x = 1' }))
  brain.updateContext(leetcode({ run_output: 'Accepted\nRuntime: 0 ms', run_at: 1 }))
  await settle()
  expect(exec).not.toHaveBeenCalled()
  brain.stop()
})

it('runs again for a second identical failure, but not for the same one twice', async () => {
  const brain = await start()
  brain.updateContext(leetcode({ run_output: FAILED, run_at: 1 }))
  await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(1))
  brain.updateContext(leetcode({ run_output: FAILED, run_at: 1, current_code: 'edited' }))
  await settle()
  expect(exec).toHaveBeenCalledTimes(1)
  brain.updateContext(leetcode({ run_output: FAILED, run_at: 2 }))
  await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(2))
  brain.stop()
})

it('falls back to the site result when the sandbox fails', async () => {
  exec.mockRejectedValueOnce(new Error('sandbox down'))
  const brain = await start()
  brain.updateContext(leetcode({ run_output: FAILED, run_at: 1 }))
  await vi.waitFor(() => expect(count('[TEST_REPORT unavailable')).toBe(1))
  brain.stop()
})
