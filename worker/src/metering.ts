/**
 * Plans and minute metering.
 *
 * - Trial: TRIAL_MINUTES for the lifetime of a Firebase account.
 * - Pro: PRO_MONTHLY_MINUTES per calendar month (UTC).
 * - BYOK: the student's own Gemini key. Not counted against any pool.
 * Every session is also capped at SESSION_MAX_MINUTES.
 *
 * The session Durable Object owns the live count. D1 gets a checkpoint about
 * every 60 s and a final write when the session ends.
 */

import type { Limits } from './env'
import type { LimitReason, PlanKind } from './models'

export interface UserRow {
  uid: string
  email: string | null
  plan: 'free' | 'pro'
  pro_until: number | null
  trial_seconds_used: number
}

export type Allowance =
  | { ok: true; plan: PlanKind; limitSeconds: number }
  | { ok: false; plan: PlanKind; reason: LimitReason }

export function monthKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 7)
}

export function isPro(user: UserRow, nowMs: number): boolean {
  return user.plan === 'pro' && (user.pro_until === null || user.pro_until * 1000 > nowMs)
}

/** How long this session may run. Pure, so it is easy to test. */
export function computeAllowance(args: {
  limits: Limits
  hasOwnKey: boolean
  user: UserRow
  monthSecondsUsed: number
  nowMs: number
}): Allowance {
  const { limits, hasOwnKey, user, monthSecondsUsed, nowMs } = args
  if (hasOwnKey) return { ok: true, plan: 'byok', limitSeconds: limits.sessionMaxSeconds }
  if (isPro(user, nowMs)) {
    const left = limits.proMonthlySeconds - monthSecondsUsed
    if (left <= 0) return { ok: false, plan: 'pro', reason: 'pro_minutes_used' }
    return { ok: true, plan: 'pro', limitSeconds: Math.min(limits.sessionMaxSeconds, left) }
  }
  const left = limits.trialSeconds - user.trial_seconds_used
  if (left <= 0) return { ok: false, plan: 'trial', reason: 'trial_used' }
  return { ok: true, plan: 'trial', limitSeconds: Math.min(limits.sessionMaxSeconds, left) }
}

export function limitMessage(reason: LimitReason): string {
  switch (reason) {
    case 'trial_used':
      return 'Your free minutes are used up. Upgrade to Pro or add your own Gemini key to keep going.'
    case 'pro_minutes_used':
      return 'You have used this month’s Pro minutes. Add your own Gemini key to keep going, or wait for next month.'
    case 'session_max':
      return 'This session hit its time limit. Start a new session to keep going.'
  }
}

/**
 * Find or create the user. A Google-access-token sign-in (no Firebase token)
 * has a different uid, so it is matched to an existing account by email to
 * stop it from getting a second free trial.
 */
export async function loadUser(db: D1Database, uid: string, email: string | null, viaGoogle: boolean): Promise<UserRow> {
  const cols = 'uid, email, plan, pro_until, trial_seconds_used'
  const byUid = await db.prepare(`SELECT ${cols} FROM users WHERE uid = ?`).bind(uid).first<UserRow>()
  if (byUid) return byUid
  if (viaGoogle && email) {
    const byEmail = await db
      .prepare(`SELECT ${cols} FROM users WHERE email = ? ORDER BY created_at LIMIT 1`)
      .bind(email)
      .first<UserRow>()
    if (byEmail) return byEmail
  }
  await db.prepare('INSERT OR IGNORE INTO users (uid, email) VALUES (?, ?)').bind(uid, email).run()
  return { uid, email, plan: 'free', pro_until: null, trial_seconds_used: 0 }
}

export async function monthSecondsUsed(db: D1Database, uid: string, month: string): Promise<number> {
  const row = await db
    .prepare('SELECT seconds_used FROM monthly_usage WHERE uid = ? AND month = ?')
    .bind(uid, month)
    .first<{ seconds_used: number }>()
  return row?.seconds_used ?? 0
}

export async function openSessionRow(db: D1Database, id: string, uid: string, plan: PlanKind, nowMs: number): Promise<void> {
  await db
    .prepare('INSERT OR IGNORE INTO sessions (id, uid, plan, started_at) VALUES (?, ?, ?, ?)')
    .bind(id, uid, plan, Math.floor(nowMs / 1000))
    .run()
}

/** Add seconds to the right pool and to the session row. */
export async function addUsage(
  db: D1Database,
  args: { sessionId: string; uid: string; plan: PlanKind; seconds: number; nowMs: number; endReason?: string },
): Promise<void> {
  const { sessionId, uid, plan, seconds, nowMs, endReason } = args
  const stmts: D1PreparedStatement[] = []
  if (seconds > 0 && plan === 'trial') {
    stmts.push(
      db
        .prepare('UPDATE users SET trial_seconds_used = trial_seconds_used + ?, updated_at = unixepoch() WHERE uid = ?')
        .bind(seconds, uid),
    )
  } else if (seconds > 0 && plan === 'pro') {
    stmts.push(
      db
        .prepare(
          'INSERT INTO monthly_usage (uid, month, seconds_used) VALUES (?, ?, ?) ' +
            'ON CONFLICT (uid, month) DO UPDATE SET seconds_used = seconds_used + excluded.seconds_used',
        )
        .bind(uid, monthKey(nowMs), seconds),
    )
  }
  if (endReason !== undefined) {
    stmts.push(
      db
        .prepare('UPDATE sessions SET seconds = seconds + ?, ended_at = ?, end_reason = ? WHERE id = ?')
        .bind(seconds, Math.floor(nowMs / 1000), endReason, sessionId),
    )
  } else if (seconds > 0) {
    stmts.push(db.prepare('UPDATE sessions SET seconds = seconds + ? WHERE id = ?').bind(seconds, sessionId))
  }
  if (stmts.length) await db.batch(stmts)
}
