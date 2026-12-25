import type { MentorSession } from './durable/mentorSession'
import type { CodeRunner } from './runner/container'
import type { UserSlot } from './durable/userSlot'

export interface Env {
  MENTOR_SESSION: DurableObjectNamespace<MentorSession>
  USER_SLOT: DurableObjectNamespace<UserSlot>
  /** Where code runs: 'onlinecompiler', 'cloudflare' or 'off'. */
  CODE_RUNNER_PROVIDER?: string
  /** Secret, for 'onlinecompiler'. */
  ONLINECOMPILER_API_KEY?: string
  /** Only bound when the sandbox block in wrangler.toml is on, for 'cloudflare'. */
  CODE_RUNNER?: DurableObjectNamespace<CodeRunner>
  DB: D1Database
  PLAN_CACHE?: KVNamespace

  GEMINI_API_KEY?: string
  GEMINI_MODEL: string
  GEMINI_LIVE_MODEL: string
  GEMINI_LIVE_API_VERSION: string
  FIREBASE_PROJECT_ID: string
  HACKABLEAI_TOKEN?: string
  TRIAL_MINUTES: string
  PRO_MONTHLY_MINUTES: string
  SESSION_MAX_MINUTES: string
  ALLOWED_ORIGINS: string
  DEBUG: string
}

export interface Limits {
  trialSeconds: number
  proMonthlySeconds: number
  sessionMaxSeconds: number
}

function minutes(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return Math.round((Number.isFinite(n) && n >= 0 ? n : fallback) * 60)
}

export function limits(env: Env): Limits {
  return {
    trialSeconds: minutes(env.TRIAL_MINUTES, 5),
    proMonthlySeconds: minutes(env.PRO_MONTHLY_MINUTES, 300),
    sessionMaxSeconds: minutes(env.SESSION_MAX_MINUTES, 20),
  }
}

export function isDebug(env: Env): boolean {
  return env.DEBUG === 'true' || env.DEBUG === '1'
}
