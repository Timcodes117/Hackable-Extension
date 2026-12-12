/**
 * One live mentor session per user. Port of backend/app/live_slots.py.
 * Named by uid; remembers which MentorSession holds the slot and kicks the
 * old one (another tab) when a new one claims it.
 */

import { DurableObject } from 'cloudflare:workers'
import type { Env } from '../env'

const KICK_TIMEOUT_MS = 5_000

export class UserSlot extends DurableObject<Env> {
  /** Take the slot. Resolves after the previous session has flushed its minutes. */
  async claim(sessionId: string): Promise<void> {
    const prev = await this.ctx.storage.get<string>('current')
    await this.ctx.storage.put('current', sessionId)
    if (!prev || prev === sessionId) return
    try {
      const stub = this.env.MENTOR_SESSION.get(this.env.MENTOR_SESSION.idFromString(prev))
      await Promise.race([stub.kick(), new Promise((r) => setTimeout(r, KICK_TIMEOUT_MS))])
    } catch (err) {
      console.warn('Could not kick previous session', (err as Error).message)
    }
  }

  async release(sessionId: string): Promise<void> {
    if ((await this.ctx.storage.get<string>('current')) === sessionId) {
      await this.ctx.storage.delete('current')
    }
  }
}
