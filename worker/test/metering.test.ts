import { describe, expect, it } from 'vitest'
import { computeAllowance, monthKey, type UserRow } from '../src/metering'

const limits = { trialSeconds: 300, proMonthlySeconds: 18_000, sessionMaxSeconds: 1_200 }
const now = Date.parse('2026-12-12T12:00:00Z')
const free = (used = 0): UserRow => ({ uid: 'u', email: null, plan: 'free', pro_until: null, trial_seconds_used: used })

describe('computeAllowance', () => {
  it('gives a new user the 5-minute trial', () => {
    expect(computeAllowance({ limits, hasOwnKey: false, user: free(), monthSecondsUsed: 0, nowMs: now })).toEqual({
      ok: true,
      plan: 'trial',
      limitSeconds: 300,
    })
  })

  it('gives only what is left of the trial, then refuses', () => {
    expect(computeAllowance({ limits, hasOwnKey: false, user: free(250), monthSecondsUsed: 0, nowMs: now })).toMatchObject({ limitSeconds: 50 })
    expect(computeAllowance({ limits, hasOwnKey: false, user: free(300), monthSecondsUsed: 0, nowMs: now })).toEqual({
      ok: false,
      plan: 'trial',
      reason: 'trial_used',
    })
  })

  it('caps BYOK at the session max and ignores used minutes', () => {
    expect(computeAllowance({ limits, hasOwnKey: true, user: free(300), monthSecondsUsed: 0, nowMs: now })).toEqual({
      ok: true,
      plan: 'byok',
      limitSeconds: 1_200,
    })
  })

  it('uses the Pro monthly pool and expires Pro', () => {
    const pro: UserRow = { ...free(300), plan: 'pro', pro_until: now / 1000 + 3600 }
    expect(computeAllowance({ limits, hasOwnKey: false, user: pro, monthSecondsUsed: 17_500, nowMs: now })).toMatchObject({ plan: 'pro', limitSeconds: 500 })
    expect(computeAllowance({ limits, hasOwnKey: false, user: pro, monthSecondsUsed: 18_000, nowMs: now })).toMatchObject({ ok: false, reason: 'pro_minutes_used' })
    const lapsed: UserRow = { ...pro, pro_until: now / 1000 - 1 }
    expect(computeAllowance({ limits, hasOwnKey: false, user: lapsed, monthSecondsUsed: 0, nowMs: now })).toMatchObject({ ok: false, plan: 'trial' })
  })

  it('keys months in UTC', () => {
    expect(monthKey(Date.parse('2026-12-31T23:30:00Z'))).toBe('2026-12')
  })
})
