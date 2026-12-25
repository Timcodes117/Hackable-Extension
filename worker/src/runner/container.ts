/**
 * The sandbox: a Durable Object that owns one container and runs jobs in it.
 * The container starts for a run and stops about 15 s after the last one.
 * It has no network, and runner/runner.py inside it applies the limits.
 */

import { DurableObject } from 'cloudflare:workers'
import type { Env } from '../env'

export type RunnerLanguage = 'python' | 'javascript' | 'java' | 'cpp'

export interface FunctionMeta {
  name: string
  params: string[]
  returns: string
  /** Void methods: which argument holds the answer. */
  output_param: number
}

export type TestInput = string | unknown[]

export interface RunnerJob {
  language: RunnerLanguage
  mode: 'stdio' | 'function'
  code: string
  meta: FunctionMeta | null
  /** C++ function mode only: the main() that calls the method. */
  main: string | null
  tests: TestInput[]
}

export interface TestRun {
  status: 'ok' | 'error' | 'timeout' | 'not_run'
  output: string
  stdout: string
  stderr: string
  ms: number
}

export interface RunnerResult {
  compile_error: string | null
  results: TestRun[]
}

const SLEEP_AFTER_MS = 15_000
// runner.py stops itself after about 60 s of tests plus a compile.
const HARD_STOP_MS = 120_000

export class CodeRunner extends DurableObject<Env> {
  private queue: Promise<unknown> = Promise.resolve()
  private waiting = 0
  private stopping = false

  /** Run one job. Jobs in the same sandbox take turns. */
  run(job: RunnerJob): Promise<RunnerResult> {
    this.waiting++
    const done = this.queue.then(() => this.execute(job)).finally(() => this.waiting--)
    this.queue = done.catch(() => undefined)
    return done
  }

  async alarm(): Promise<void> {
    // A run in progress sets its own alarm when it ends.
    if (this.waiting) return
    await (this.queue = this.stop())
  }

  private async stop(): Promise<void> {
    if (!this.ctx.container?.running) return
    this.stopping = true
    await this.ctx.container.destroy()
  }

  private async execute(job: RunnerJob): Promise<RunnerResult> {
    const container = this.ctx.container
    if (!container) throw new Error('The container binding is not configured')
    if (!container.running) {
      container.start({
        image: container.images.runner!,
        instance: 'basic',
        enableInternet: false,
        entrypoint: ['sleep', 'infinity'],
      })
      this.stopping = false
      container.monitor().catch((err) => {
        if (!this.stopping) console.error('Sandbox stopped by itself', (err as Error)?.message)
      })
    }
    try {
      // Backstop in case this object is evicted before its alarm.
      await container.setInactivityTimeout(SLEEP_AFTER_MS)
      const process = await container.exec(['python3', '/opt/runner/runner.py'], {
        stdin: new Response(JSON.stringify(job)).body!,
        signal: AbortSignal.timeout(HARD_STOP_MS),
      })
      const out = await process.output()
      const decoder = new TextDecoder()
      if (out.exitCode !== 0) {
        throw new Error(`runner.py exited with ${out.exitCode}: ${decoder.decode(out.stderr).slice(-500)}`)
      }
      return JSON.parse(decoder.decode(out.stdout)) as RunnerResult
    } catch (err) {
      // Don't reuse a sandbox in an unknown state.
      await this.stop().catch(() => undefined)
      throw err
    } finally {
      await this.ctx.storage.setAlarm(Date.now() + SLEEP_AFTER_MS)
    }
  }
}
