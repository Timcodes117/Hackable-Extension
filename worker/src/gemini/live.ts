/**
 * Thin client for the Gemini Live WebSocket API (BidiGenerateContent),
 * written against the raw JSON protocol because the Python SDK does not run
 * on Workers. Reference: https://ai.google.dev/api/live
 */

export interface LiveSetup {
  model: string
  generationConfig?: Record<string, unknown>
  systemInstruction?: { parts: Array<{ text: string }> }
  tools?: unknown[]
  realtimeInputConfig?: Record<string, unknown>
  inputAudioTranscription?: Record<string, unknown>
  outputAudioTranscription?: Record<string, unknown>
  contextWindowCompression?: Record<string, unknown>
  sessionResumption?: { handle?: string }
}

export interface FunctionCall {
  id?: string
  name?: string
  args?: Record<string, unknown>
}

export interface LiveServerMessage {
  setupComplete?: Record<string, never>
  serverContent?: {
    modelTurn?: { parts?: Array<{ text?: string; inlineData?: { data?: string; mimeType?: string } }> }
    turnComplete?: boolean
    generationComplete?: boolean
    interrupted?: boolean
    inputTranscription?: { text?: string }
    outputTranscription?: { text?: string }
  }
  toolCall?: { functionCalls?: FunctionCall[] }
  toolCallCancellation?: { ids?: string[] }
  goAway?: { timeLeft?: string }
  sessionResumptionUpdate?: { newHandle?: string; resumable?: boolean }
  usageMetadata?: Record<string, unknown>
}

export class LiveClosedError extends Error {
  constructor(
    readonly code: number,
    readonly reason: string,
  ) {
    super(`Live closed ${code}${reason ? `: ${reason}` : ''}`)
  }
}

const decoder = new TextDecoder()

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step))
  }
  return btoa(bin)
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export class LiveConnection {
  private ws: WebSocket | null = null
  private closedResolve!: (err: LiveClosedError) => void
  /** Resolves when the connection ends, for any reason. */
  readonly closed: Promise<LiveClosedError>
  private isClosed = false

  constructor(
    private readonly apiKey: string,
    private readonly apiVersion: string,
    private readonly onMessage: (msg: LiveServerMessage) => void,
  ) {
    this.closed = new Promise((resolve) => (this.closedResolve = resolve))
  }

  get open(): boolean {
    return !this.isClosed && this.ws !== null
  }

  /** Open the socket, send setup, and wait for setupComplete. */
  async connect(setup: LiveSetup, timeoutMs = 15_000): Promise<void> {
    const url =
      'https://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.' +
      `${this.apiVersion}.GenerativeService.BidiGenerateContent`
    // The key goes in a header, not the URL, so it never shows up in logs.
    const res = await fetch(url, { headers: { Upgrade: 'websocket', 'x-goog-api-key': this.apiKey } })
    const ws = res.webSocket
    if (!ws) {
      const body = await res.text().catch(() => '')
      throw new LiveClosedError(res.status, body.slice(0, 300) || 'upgrade refused')
    }
    ws.accept()
    this.ws = ws

    let ready!: () => void
    let fail!: (e: Error) => void
    const setupDone = new Promise<void>((res2, rej) => {
      ready = res2
      fail = rej
    })

    ws.addEventListener('message', (ev) => {
      const raw = typeof ev.data === 'string' ? ev.data : decoder.decode(ev.data as ArrayBuffer)
      let msg: LiveServerMessage
      try {
        msg = JSON.parse(raw) as LiveServerMessage
      } catch {
        console.warn('Live sent non-JSON frame')
        return
      }
      if (msg.setupComplete) {
        ready()
        return
      }
      this.onMessage(msg)
    })
    ws.addEventListener('close', (ev) => this.finish(ev.code, ev.reason))
    ws.addEventListener('error', () => this.finish(1006, 'socket error'))
    void this.closed.then((err) => fail(err))

    this.send({ setup })
    const timer = setTimeout(() => fail(new LiveClosedError(1006, 'setup timed out')), timeoutMs)
    try {
      await setupDone
    } finally {
      clearTimeout(timer)
    }
  }

  private finish(code: number, reason: string): void {
    if (this.isClosed) return
    this.isClosed = true
    this.closedResolve(new LiveClosedError(code, reason))
  }

  private send(obj: unknown): void {
    if (!this.ws || this.isClosed) throw new LiveClosedError(1006, 'not open')
    this.ws.send(JSON.stringify(obj))
  }

  sendAudio(pcm: Uint8Array, mimeType: string): void {
    this.send({ realtimeInput: { audio: { data: bytesToBase64(pcm), mimeType } } })
  }

  sendRealtimeText(text: string): void {
    this.send({ realtimeInput: { text } })
  }

  sendImage(bytes: Uint8Array, mimeType: string): void {
    this.send({ realtimeInput: { video: { data: bytesToBase64(bytes), mimeType } } })
  }

  audioStreamEnd(): void {
    this.send({ realtimeInput: { audioStreamEnd: true } })
  }

  sendClientText(text: string, turnComplete: boolean): void {
    this.send({ clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete } })
  }

  sendToolResponse(responses: Array<{ id: string; name: string; response: Record<string, unknown> }>): void {
    this.send({ toolResponse: { functionResponses: responses } })
  }

  close(): void {
    try {
      this.ws?.close(1000, 'done')
    } catch {
      /* already closed */
    }
    this.finish(1000, 'closed by us')
  }
}
