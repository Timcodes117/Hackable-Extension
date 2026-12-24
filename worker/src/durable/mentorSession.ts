/**
 * One Durable Object per mentor socket. Port of backend/app/routers/mentor_ws.py
 * plus the new server-side timer.
 *
 * It holds the student's WebSocket and the outbound Gemini Live socket (inside
 * MentorBrain), checks sign-in and plan on session.start, pushes a countdown
 * every second, writes minutes to D1 about every 60 s, and ends the session
 * when the allowance runs out. A BYOK key lives only in memory here.
 *
 * The client socket is accepted normally (not hibernated): the object must
 * stay awake to relay audio, and the live audio keeps it from being evicted.
 */

import { DurableObject } from 'cloudflare:workers'
import { AuthError, authenticate } from '../auth'
import { limits, type Env } from '../env'
import {
  addUsage,
  computeAllowance,
  limitMessage,
  loadUser,
  monthKey,
  monthSecondsUsed,
  openSessionRow,
} from '../metering'
import { MentorBrain } from '../mentor/session'
import { generateJson } from '../gemini/text'
import { RunnerSession } from '../runner/session'
import { ValidationError, parseClientMessage, type ClientMessage, type LimitReason, type PlanKind, type ServerMessage } from '../models'

const TICK_MS = 1_000
const CHECKPOINT_S = 60

export const CLOSE_AUTH = 4401
export const CLOSE_LIMIT = 4402
export const CLOSE_REPLACED = 4000

interface Meter {
  uid: string
  plan: PlanKind
  limitS: number
  /** Why the session ends when limitS runs out. */
  limitReason: LimitReason
  /** Set when the mentor first becomes usable; time before that is free. */
  startedAt: number | null
  flushedS: number
  ended: boolean
}

export class MentorSession extends DurableObject<Env> {
  private client: WebSocket | null = null
  private brain: MentorBrain | null = null
  private inbox: Promise<void> = Promise.resolve()
  private meter: Meter | null = null
  private ticker: ReturnType<typeof setInterval> | null = null
  private closing = false

  private get sessionId(): string {
    return this.ctx.id.toString()
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket', { status: 426 })
    }
    if (this.client) return new Response('Session already has a socket', { status: 409 })
    const pair = new WebSocketPair()
    const [clientEnd, server] = [pair[0], pair[1]]
    server.accept()
    this.client = server
    server.addEventListener('message', (ev) => {
      const data = ev.data
      // Audio skips the queue's JSON parsing but keeps its place in line.
      this.inbox = this.inbox
        .then(() => (typeof data === 'string' ? this.onText(data) : this.onAudio(data as ArrayBuffer)))
        .catch((err) => console.error('Message handler failed', err))
    })
    const onGone = () => void this.cleanup('closed')
    server.addEventListener('close', onGone)
    server.addEventListener('error', onGone)
    return new Response(null, { status: 101, webSocket: clientEnd })
  }

  /** Called by UserSlot when the same user opens a session elsewhere. */
  async kick(): Promise<void> {
    if (!this.client) return
    this.send({ type: 'session.status', text: 'Session moved to another tab' })
    await this.cleanup('replaced', CLOSE_REPLACED)
  }

  // ---------------------------------------------------------------- inbound

  private onAudio(buf: ArrayBuffer): void {
    if (this.meter && !this.meter.ended) this.brain?.sendAudio(new Uint8Array(buf))
  }

  private async onText(raw: string): Promise<void> {
    let msg: ClientMessage
    try {
      msg = parseClientMessage(raw)
    } catch (err) {
      const why = err instanceof ValidationError ? err.message : 'bad message'
      this.send({ type: 'session.error', error: `Invalid message: ${why}` })
      return
    }
    if (msg.type === 'ping') return this.send({ type: 'pong' })
    if (msg.type === 'session.start') return this.onSessionStart(msg)
    const brain = this.brain
    if (!brain || !this.meter || this.meter.ended) {
      this.send({ type: 'session.error', error: 'session.start required before other messages' })
      return
    }
    switch (msg.type) {
      case 'context.update':
        if (msg.context) brain.updateContext(msg.context)
        break
      case 'user.message':
        if (msg.text) await brain.handleUserText(msg.text)
        break
      case 'user.screenshot':
        if (msg.image_base64) await brain.handleUserScreenshot(msg.image_base64, msg.mime_type || 'image/jpeg', msg.text)
        break
      case 'audio.end':
        brain.endAudio()
        break
      case 'editor.result':
        brain.resolveEdit(msg.data)
        break
    }
  }

  private async onSessionStart(msg: ClientMessage): Promise<void> {
    // A second session.start on an open socket switches problems: fresh mentor,
    // same sign-in and same clock.
    if (this.meter && this.brain) {
      this.startBrain(msg)
      return
    }
    const env = this.env
    let principal
    try {
      principal = await authenticate(env, {
        gatewayToken: msg.gateway_token,
        idToken: msg.id_token,
        googleAccessToken: msg.google_access_token,
      })
    } catch (err) {
      const error = err instanceof AuthError ? err.message : 'Sign-in check failed — try again'
      if (!(err instanceof AuthError)) console.error('session.start auth failed', err)
      this.send({ type: 'session.error', error, code: 'auth' })
      await this.cleanup('auth_failed', CLOSE_AUTH)
      return
    }

    const hasOwnKey = Boolean(msg.api_key?.trim())
    try {
      const first = await loadUser(env.DB, principal.uid, principal.email, principal.source === 'google')
      // Kick any other tab first, so its minutes are in D1 before we read them.
      await env.USER_SLOT.get(env.USER_SLOT.idFromName(first.uid)).claim(this.sessionId)
      const user = await loadUser(env.DB, first.uid, principal.email, false)
      const now = Date.now()
      const used = await monthSecondsUsed(env.DB, user.uid, monthKey(now))
      const lim = limits(env)
      const allowance = computeAllowance({ limits: lim, hasOwnKey, user, monthSecondsUsed: used, nowMs: now })
      if (!allowance.ok) {
        const text = limitMessage(allowance.reason)
        this.send({ type: 'session.limit', data: { reason: allowance.reason, plan: allowance.plan }, text })
        // Older builds only know session.error.
        this.send({ type: 'session.error', error: text, code: allowance.reason })
        await env.USER_SLOT.get(env.USER_SLOT.idFromName(user.uid)).release(this.sessionId)
        await this.cleanup('denied', CLOSE_LIMIT)
        return
      }
      await openSessionRow(env.DB, this.sessionId, user.uid, allowance.plan, now)
      this.meter = {
        uid: user.uid,
        plan: allowance.plan,
        limitS: allowance.limitSeconds,
        limitReason:
          allowance.limitSeconds >= lim.sessionMaxSeconds
            ? 'session_max'
            : allowance.plan === 'pro'
              ? 'pro_minutes_used'
              : 'trial_used',
        startedAt: null,
        flushedS: 0,
        ended: false,
      }
    } catch (err) {
      console.error('Plan check failed', err)
      this.send({ type: 'session.error', error: 'Could not check your plan — try again' })
      await this.cleanup('plan_check_failed', 1011)
      return
    }

    // BYOK key: memory only, for this socket. Never stored or logged.
    const apiKey = msg.api_key?.trim() || env.GEMINI_API_KEY || null
    this.brain = new MentorBrain(
      { apiKey, liveModel: env.GEMINI_LIVE_MODEL, textModel: env.GEMINI_MODEL, liveApiVersion: env.GEMINI_LIVE_API_VERSION || 'v1alpha' },
      (out) => this.send(out),
      (stub) => this.onMentorReady(stub),
      this.runnerFor(this.meter.uid, apiKey),
    )
    this.startBrain(msg)
  }

  private runnerFor(uid: string, apiKey: string | null): RunnerSession | null {
    const { CODE_RUNNER: runners, DB, GEMINI_MODEL } = this.env
    if (!runners) return null
    return new RunnerSession({
      db: DB,
      sessionId: this.sessionId,
      uid,
      exec: (sandbox, job) => runners.getByName(`${sandbox}:${this.sessionId}`).run(job),
      generateJson: apiKey ? (prompt, schema) => generateJson(apiKey, GEMINI_MODEL, prompt, schema) : null,
    })
  }

  private startBrain(msg: ClientMessage): void {
    this.brain!.start({
      context: msg.context,
      history: msg.history,
      card: msg.card,
      learner: msg.learner,
      handoff: msg.handoff,
    })
  }

  // ---------------------------------------------------------------- metering

  private onMentorReady(stub: boolean): void {
    const m = this.meter
    if (!m || m.ended) return
    this.send({ type: 'session.ready', data: { stub, model: this.env.GEMINI_LIVE_MODEL, plan: m.plan } })
    if (m.startedAt === null) {
      m.startedAt = Date.now()
      this.ticker = setInterval(() => void this.tick(), TICK_MS)
      this.tick()
    }
  }

  private elapsedS(): number {
    const m = this.meter
    if (!m || m.startedAt === null) return 0
    return Math.min(m.limitS, Math.floor((Date.now() - m.startedAt) / 1000))
  }

  private tick(): void {
    const m = this.meter
    if (!m || m.ended || m.startedAt === null) return
    const elapsed = this.elapsedS()
    const remaining = Math.max(0, m.limitS - elapsed)
    this.send({ type: 'session.timer', data: { plan: m.plan, remaining_s: remaining, elapsed_s: elapsed, limit_s: m.limitS } })
    if (remaining <= 0) {
      const reason = m.limitReason
      this.send({ type: 'session.limit', data: { reason, plan: m.plan }, text: limitMessage(reason) })
      void this.cleanup(reason, CLOSE_LIMIT)
      return
    }
    if (elapsed - m.flushedS >= CHECKPOINT_S) void this.flush()
  }

  /** Write unflushed seconds to D1. With endReason, also closes the session row. */
  private async flush(endReason?: string): Promise<void> {
    const m = this.meter
    if (!m) return
    const elapsed = this.elapsedS()
    const delta = Math.max(0, elapsed - m.flushedS)
    m.flushedS = elapsed
    try {
      await addUsage(this.env.DB, { sessionId: this.sessionId, uid: m.uid, plan: m.plan, seconds: delta, nowMs: Date.now(), endReason })
    } catch (err) {
      // Put the seconds back so the next checkpoint retries them.
      m.flushedS -= delta
      console.error('Usage checkpoint failed', err)
    }
  }

  // ---------------------------------------------------------------- outbound

  private send(msg: ServerMessage | Uint8Array): void {
    const ws = this.client
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(msg instanceof Uint8Array ? msg : JSON.stringify(msg))
    } catch {
      /* socket is going away */
    }
  }

  private async cleanup(reason: string, code = 1000): Promise<void> {
    if (this.closing) return
    this.closing = true
    if (this.ticker) clearInterval(this.ticker)
    this.ticker = null
    this.brain?.stop()
    const m = this.meter
    if (m && !m.ended) {
      m.ended = true
      await this.flush(reason)
      try {
        await this.env.USER_SLOT.get(this.env.USER_SLOT.idFromName(m.uid)).release(this.sessionId)
      } catch {
        /* slot will be overwritten by the next claim */
      }
    }
    try {
      this.client?.close(code, reason.slice(0, 120))
    } catch {
      /* already closed */
    }
    this.client = null
    console.log('Mentor session ended:', reason)
  }
}
