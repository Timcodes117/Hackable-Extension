/** Picks where code runs, from CODE_RUNNER_PROVIDER in wrangler.toml. */

import type { Env } from '../env'
import type { RunnerJob, RunnerResult } from './container'
import { runOnline } from './onlineCompiler'

export type Exec = (sandbox: 'reference' | 'student', job: RunnerJob) => Promise<RunnerResult>

/** Null means no runner: the coach works without one and never claims to have run code. */
export function pickRunner(env: Env, sessionId: string): Exec | null {
  const provider = (env.CODE_RUNNER_PROVIDER ?? '').trim().toLowerCase()
  if (provider === 'onlinecompiler') {
    const key = env.ONLINECOMPILER_API_KEY?.trim()
    if (key) return (_sandbox, job) => runOnline(key, job)
    console.warn('Code runner is off: add the ONLINECOMPILER_API_KEY secret')
    return null
  }
  if (provider === 'cloudflare') {
    const runners = env.CODE_RUNNER
    if (runners) return (sandbox, job) => runners.getByName(`${sandbox}:${sessionId}`).run(job)
    console.warn('Code runner is off: uncomment the sandbox block in wrangler.toml')
    return null
  }
  if (provider && provider !== 'off') console.warn(`Code runner is off: unknown CODE_RUNNER_PROVIDER "${provider}"`)
  return null
}
