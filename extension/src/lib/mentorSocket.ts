import type { ProblemContext } from '../adapters/types'
import type { HistoryTurn } from './chatStore'
import type { EditResult, EditorEdit } from './editorOps'
import type { SessionCard } from './sessionCard'
import type { LearnerProfile } from './userProfile'

export type WireLearner = {
  name?: string
  spoken_languages: LearnerProfile['spokenLanguages']
  skill_level: LearnerProfile['skillLevel']
  skills: string[]
}

export function learnerToWire(learner: LearnerProfile | null): WireLearner | undefined {
  if (!learner) return undefined
  return {
    name: learner.name || undefined,
    spoken_languages: learner.spokenLanguages,
    skill_level: learner.skillLevel,
    skills: learner.skills,
  }
}

export type SessionHandoff = {
  switched_problem: boolean
  previous_solved: boolean
  previous_title: string | null
}

/** JSON control frames. Mic audio goes out as binary frames via sendAudio(). */
export type ClientMsg =
  /** Also sent on an open socket to switch problems: the backend starts fresh. */
  | {
      type: 'session.start'
      context?: ProblemContext
      history?: HistoryTurn[]
      card?: SessionCard
      learner?: WireLearner
      handoff?: SessionHandoff
      api_key?: string
      gateway_token?: string
      id_token?: string
      google_access_token?: string
    }
  | { type: 'context.update'; context: ProblemContext }
  | { type: 'user.message'; text: string }
  | {
      type: 'user.screenshot'
      image_base64: string
      mime_type: 'image/jpeg' | 'image/png' | 'image/webp'
      text?: string
    }
  | { type: 'audio.end' }
  | { type: 'ping' }
  | { type: 'editor.result'; data: EditResult & { call_id: string } }

export type ServerMsg = {
  type:
    | 'session.ready'
    | 'session.error'
    | 'session.status'
    | 'session.timer'
    | 'session.limit'
    | 'mentor.text'
    | 'transcript.partial'
    | 'audio.end'
    | 'audio.interrupted'
    | 'editor.edit'
    | 'pong'
  text?: string
  error?: string
  /** On session.error: a machine-readable reason, e.g. 'auth' or a limit reason. */
  code?: string
  data?: Record<string, unknown>
}

/** Close codes the Worker uses to say why it ended a session. */
export const CLOSE_AUTH = 4401
export const CLOSE_LIMIT = 4402
export const CLOSE_REPLACED = 4000

const LIMIT_REASONS = new Set(['trial_used', 'pro_minutes_used', 'session_max'])

/** Server-side countdown. The server owns the clock; the island only shows it. */
export type SessionTimer = {
  plan: 'trial' | 'pro' | 'byok'
  remaining_s: number
  elapsed_s: number
  limit_s: number
}

export type SessionLimit = {
  reason: 'trial_used' | 'pro_minutes_used' | 'session_max'
  plan: 'trial' | 'pro' | 'byok'
  text: string
}

export type MentorSocketHandlers = {
  onReady?: (msg: ServerMsg) => void
  onStatus?: (text: string) => void
  onTimer?: (timer: SessionTimer) => void
  /** The session ran out of time or minutes; the server closes the socket next. */
  onLimit?: (limit: SessionLimit) => void
  onMentorText?: (text: string) => void
  onTranscript?: (text: string) => void
  /** 24 kHz s16le mono PCM from the mentor. */
  onAudioChunk?: (pcm: ArrayBuffer) => void
  onAudioEnd?: () => void
  onAudioInterrupted?: () => void
  onEditorEdit?: (edit: EditorEdit) => void
  onError?: (error: string) => void
  /** Only for drops we did not ask for. `code` says why (see CLOSE_*). */
  onClose?: (code: number, reason: string) => void
}

// While the mic is muted nothing else is sent, and idle sockets get dropped.
const PING_INTERVAL_MS = 30_000

export class MentorSocket {
  private ws: WebSocket | null = null
  private pingTimer: number | null = null
  /** True until session.start is sent: the server rejects context before it. */
  private holding = true
  private heldContext: Extract<ClientMsg, { type: 'context.update' }> | null = null
  private readonly url: string
  private readonly handlers: MentorSocketHandlers

  constructor(url: string, handlers: MentorSocketHandlers = {}) {
    this.url = url
    this.handlers = handlers
  }

  get connected() {
    return this.ws?.readyState === WebSocket.OPEN
  }

  connect(): Promise<void> {
    if (this.connected) return Promise.resolve()

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url)
      ws.binaryType = 'arraybuffer'
      this.ws = ws

      ws.onopen = () => {
        this.stopPing()
        this.pingTimer = window.setInterval(() => this.send({ type: 'ping' }), PING_INTERVAL_MS)
        resolve()
      }
      ws.onerror = () => reject(new Error('WebSocket connection failed'))
      ws.onclose = (ev) => {
        // close() clears this.ws first, so only unexpected drops reach onClose.
        if (this.ws !== ws) return
        this.ws = null
        this.stopPing()
        this.handlers.onClose?.(ev.code, ev.reason)
      }
      ws.onmessage = (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          this.handlers.onAudioChunk?.(ev.data)
          return
        }
        let msg: ServerMsg
        try {
          msg = JSON.parse(String(ev.data)) as ServerMsg
        } catch {
          this.handlers.onError?.('Invalid server message')
          return
        }
        switch (msg.type) {
          case 'session.ready':
            this.handlers.onReady?.(msg)
            break
          case 'session.status':
            this.handlers.onStatus?.(msg.text || msg.error || '')
            break
          case 'session.timer':
            if (msg.data) this.handlers.onTimer?.(msg.data as unknown as SessionTimer)
            break
          case 'session.limit':
            this.handlers.onLimit?.({
              ...(msg.data as unknown as Omit<SessionLimit, 'text'>),
              text: msg.text || 'Session limit reached',
            })
            break
          case 'mentor.text':
            if (msg.text) this.handlers.onMentorText?.(msg.text)
            break
          case 'transcript.partial':
            if (msg.text) this.handlers.onTranscript?.(msg.text)
            break
          case 'audio.end':
            this.handlers.onAudioEnd?.()
            break
          case 'audio.interrupted':
            this.handlers.onAudioInterrupted?.()
            break
          case 'editor.edit':
            if (msg.data) this.handlers.onEditorEdit?.(msg.data as unknown as EditorEdit)
            break
          case 'session.error':
            // The Worker also sends session.limit with the same text; show it once.
            if (msg.code && LIMIT_REASONS.has(msg.code)) break
            this.handlers.onError?.(msg.error || 'Unknown session error')
            break
        }
      }
    })
  }

  /** Returns false instead of throwing when the socket is not open. */
  send(msg: ClientMsg): boolean {
    if (!this.connected) return false
    if (msg.type === 'context.update' && this.holding) {
      this.heldContext = msg
      return true
    }
    this.ws!.send(JSON.stringify(msg))
    if (msg.type === 'session.start') {
      const held = this.heldContext
      this.holding = false
      this.heldContext = null
      if (held) this.ws!.send(JSON.stringify(held))
    }
    return true
  }

  /** Keep context updates (only the newest) until the next session.start goes out. */
  holdContext() {
    this.holding = true
  }

  private stopPing() {
    if (this.pingTimer != null) window.clearInterval(this.pingTimer)
    this.pingTimer = null
  }

  sendAudio(pcm: ArrayBuffer): void {
    if (this.connected) this.ws!.send(pcm)
  }

  close() {
    const ws = this.ws
    this.ws = null
    this.stopPing()
    ws?.close()
  }
}
