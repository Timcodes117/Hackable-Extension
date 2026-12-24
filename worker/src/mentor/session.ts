/**
 * The mentor brain for one socket: Gemini Live voice + text, text API as a
 * fallback. Port of backend/app/services/gemini.py (GeminiLiveSession).
 *
 * Transport-free: it talks to the student through `emit` and never touches
 * the client WebSocket, so the Durable Object owns sockets, auth and metering.
 */

import { LiveConnection, base64ToBytes, type FunctionCall, type LiveServerMessage, type LiveSetup } from '../gemini/live'
import { TextFallback } from '../gemini/text'
import { TOOL_DECLARATIONS, UserUtterances, changedHunks, numberLines, validateCall, type EditPayload } from '../editorTools'
import {
  staticContextJson,
  type HistoryTurn,
  type LearnerProfile,
  type ProblemContext,
  type ServerMessage,
  type SessionCard,
  type SessionHandoff,
} from '../models'
import {
  RUNNER_PROMPT,
  SOCRATIC_SYSTEM_PROMPT,
  buildContextMessage,
  buildHistoryMessage,
  buildLearnerMessage,
  buildSessionCardMessage,
  buildSiteMessage,
  buildVerifiedMessage,
} from '../prompts'
import { DIAGNOSIS_UNAVAILABLE } from '../runner/diagnose'
import type { RunnerSession } from '../runner/session'
import {
  GREETING_PROMPT,
  RECONNECT_NOTE,
  RESUME_GREETING_PROMPT,
  isBadKeyError,
  isDeadSessionError,
  runLooksSolved,
  studentFacingText,
} from './text'

const EDIT_TIMEOUT_MS = 12_000
// write_code waits for the student to press Apply/Decline in the panel.
const WRITE_CODE_TIMEOUT_MS = 90_000
const MAX_LIVE_RETRIES = 3
const LIVE_RETRY_DELAY_MS = 1_000
// A connect that dies sooner than this is a failed start, not a later drop.
const LIVE_MIN_HEALTHY_MS = 20_000
const INPUT_MIME = 'audio/pcm;rate=16000'
const SCREENSHOT_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp'])
const SCREENSHOT_MAX_BYTES = 1_200_000
const CODE_IDLE_MS = 1_150
const LANG_BCP47: Record<string, string> = {
  en: 'en-US',
  es: 'es-US',
  hi: 'hi-IN',
  pt: 'pt-BR',
  fr: 'fr-FR',
  zh: 'zh-CN',
  ja: 'ja-JP',
  ko: 'ko-KR',
}

export interface MentorConfig {
  apiKey: string | null
  liveModel: string
  textModel: string
  liveApiVersion: string
}

export interface StartArgs {
  context: ProblemContext | null
  history: HistoryTurn[]
  card: SessionCard | null
  learner: LearnerProfile | null
  handoff: SessionHandoff | null
}

export type Emit = (msg: ServerMessage | Uint8Array) => void

type Fingerprint = [title: string | null, language: string | null, code: string, run: string | null]

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export class MentorBrain {
  private ctx: ProblemContext | null = null
  private history: HistoryTurn[] = []
  private card: SessionCard | null = null
  private learner: LearnerProfile | null = null
  private handoff: SessionHandoff | null = null

  private live: LiveConnection | null = null
  /** Bumped on every start/stop so stale loops stop on their own. */
  private generation = 0
  private stopped = true
  private gaveUp = false
  private greeted = false
  private resumeHandle: string | null = null
  private mentorSpeaking = false
  private announcedReady = false
  private liveWaiters: Array<(c: LiveConnection | null) => void> = []

  private utterances = new UserUtterances()
  private pendingEdits = new Map<string, { resolve: (r: Record<string, unknown>) => void; timer: ReturnType<typeof setTimeout> }>()
  private lastRunOutput: string | null = null
  private lastRunAt: number | null = null
  /** Bumped per site result, so a slow diagnosis can't answer for an older one. */
  private diagnosisId = 0
  private diagnosing = false
  private verifiedNote: string | null = null
  /** Runner messages waiting for the mentor to stop talking. */
  private notes: Array<{ text: string; speak: boolean }> = []
  private lastPushed: Fingerprint | null = null
  private needRunReact = false
  private codeRevision = 0
  private pushTimer: ReturnType<typeof setTimeout> | null = null
  private text: TextFallback | null = null

  constructor(
    private readonly cfg: MentorConfig,
    private readonly emit: Emit,
    /** Called once per start, when the mentor is usable (Live up, or text-only). */
    private readonly onReady: (stub: boolean) => void,
    private readonly runner: RunnerSession | null = null,
  ) {}

  // ------------------------------------------------------------------ public

  /** Start (or restart on a new problem). Each call is a clean mentor. */
  start(args: StartArgs): void {
    this.stop()
    this.generation++
    this.stopped = false
    this.ctx = args.context
    this.card = args.card
    this.history = args.card?.turns.length ? [...args.card.turns] : [...args.history]
    this.learner = args.learner
    this.handoff = args.handoff
    this.lastRunOutput = args.context?.run_output?.trim() || null
    this.lastRunAt = args.context?.run_at ?? null
    this.lastPushed = null
    this.needRunReact = false
    this.codeRevision = 0
    this.utterances = new UserUtterances()
    this.gaveUp = false
    this.greeted = false
    this.resumeHandle = null
    this.announcedReady = false
    this.mentorSpeaking = false
    this.text = this.cfg.apiKey ? new TextFallback(this.cfg.apiKey, this.cfg.textModel) : null

    if (!this.cfg.apiKey) {
      console.warn('No Gemini key — stub replies only')
      const title = args.context?.title || 'this problem'
      this.announceReady(true)
      this.emitText(`I can see ${title}. Before coding, what are the inputs and the exact output you need?`)
      return
    }
    this.prepareRunner()
    void this.runLiveLoop(this.generation)
  }

  stop(): void {
    this.stopped = true
    this.generation++
    this.diagnosisId++
    this.diagnosing = false
    this.verifiedNote = null
    this.notes = []
    this.runner?.prepare(null, () => undefined)
    this.cancelEditorSync()
    for (const [, p] of this.pendingEdits) {
      clearTimeout(p.timer)
      p.resolve({ ok: false, error: 'Session closed.' })
    }
    this.pendingEdits.clear()
    const live = this.live
    this.live = null
    this.mentorSpeaking = false
    live?.close()
    this.flushWaiters(null)
  }

  updateContext(context: ProblemContext): void {
    this.ctx = context
    if (this.cfg.apiKey) this.prepareRunner()
    const live = this.live
    if (!live) {
      // Text-only mode still diagnoses; a reconnecting voice session catches up on its own.
      if (this.gaveUp && this.isNewRun(context)) {
        this.lastRunOutput = context.run_output?.trim() || null
        this.lastRunAt = context.run_at
        this.startDiagnosis(context)
      }
      return
    }
    if (this.isNewRun(context)) {
      this.cancelEditorSync()
      this.pushContext(live)
      return
    }
    const prev = this.lastPushed
    if (prev && (context.title !== prev[0] || context.language !== prev[1])) {
      this.cancelEditorSync()
      this.pushContext(live)
      return
    }
    this.scheduleEditorSync()
  }

  async handleUserText(raw: string): Promise<void> {
    const text = (raw ?? '').trim()
    if (!text) return
    this.utterances.add(text)
    const live = await this.awaitLive()
    if (live) {
      try {
        // Same pipe as editor dumps; clientContent here starves later updates once the mic is open.
        this.pushContext(live)
        live.sendRealtimeText(text)
        return
      } catch (err) {
        console.error('Live text send failed; falling back to text API', err)
      }
    }
    this.emitText(await this.generate(this.textWithEditor(text)))
  }

  async handleUserScreenshot(imageBase64: string, mimeType: string, caption: string | null): Promise<void> {
    const mime = (mimeType || 'image/jpeg').split(';')[0]!.trim().toLowerCase()
    if (!SCREENSHOT_MIMES.has(mime)) return this.emitError('Screenshot must be JPEG, PNG, or WebP')
    let bytes: Uint8Array
    try {
      bytes = base64ToBytes(imageBase64)
    } catch {
      return this.emitError('Screenshot was not valid base64')
    }
    if (!bytes.length || bytes.length > SCREENSHOT_MAX_BYTES) return this.emitError('Screenshot is empty or too large')
    const note = (caption ?? '').trim()
    const text =
      '[SCREENSHOT of the visible problem page. This is NOT the editor. ' +
      'Do not transcribe or quote code from the image — CURRENT_CODE ' +
      '(just refreshed) is the file. Use the image only for UI, diagrams, ' +
      'highlights, or panels that are not in CURRENT_CODE or RUN_OUTPUT.]\n' +
      (note || 'They sent this picture without a note.')
    this.utterances.add(note || 'screenshot')
    const live = await this.awaitLive()
    if (live) {
      try {
        this.pushContext(live)
        live.sendImage(bytes, mime)
        live.sendRealtimeText(text)
        return
      } catch (err) {
        console.error('Live screenshot send failed; falling back to text API', err)
      }
    }
    this.emitText(await this.generate(text, { bytes, mimeType: mime }))
  }

  sendAudio(pcm: Uint8Array): void {
    const live = this.live
    // Audio from before Live is up (or after it gave up) is useless; drop it.
    if (!pcm.length || !live) return
    try {
      // Never dump CURRENT_CODE while the mentor is talking — a realtime text
      // frame is treated as barge-in and 1011s the session.
      if (!this.mentorSpeaking) {
        this.pushContext(live)
        if (this.live !== live) return
      }
      live.sendAudio(pcm, INPUT_MIME)
    } catch (err) {
      if (this.live === live) {
        this.dropLive(live)
        console.warn('Dropping mic audio, Live session closed:', (err as Error).message)
      }
    }
  }

  endAudio(): void {
    try {
      this.live?.audioStreamEnd()
    } catch {
      /* not accepted */
    }
  }

  resolveEdit(data: Record<string, unknown> | null): void {
    const d = data ?? {}
    const id = String(d.call_id ?? '')
    const pending = this.pendingEdits.get(id)
    if (!pending) return
    const { call_id: _drop, ...rest } = d
    pending.resolve(rest)
  }

  // ---------------------------------------------------------------- context

  private systemInstruction(): string {
    return (
      SOCRATIC_SYSTEM_PROMPT +
      '\n\n' +
      this.siteBlock() +
      buildContextMessage(staticContextJson(this.ctx)) +
      this.runnerBlock() +
      this.learnerBlock() +
      this.memoryBlock()
    )
  }

  private runnerBlock(): string {
    if (!this.runner?.ready) return ''
    return `\n\n${RUNNER_PROMPT.trim()}` + (this.verifiedNote ? `\n\n${this.verifiedNote}` : '')
  }

  private siteBlock(): string {
    if (!this.ctx) return ''
    return buildSiteMessage(this.ctx.platform, this.ctx.language) + '\n\n'
  }

  private learnerBlock(): string {
    const l = this.learner
    if (!l) return ''
    return '\n\n' + buildLearnerMessage(l.skill_level, l.skills, l.spoken_languages, l.name)
  }

  private transcriptionLangs(): string[] {
    const codes = ['en-US']
    for (const lang of this.learner?.spoken_languages ?? []) {
      const tag = LANG_BCP47[lang]
      if (tag && !codes.includes(tag)) codes.push(tag)
    }
    return codes
  }

  private hasPriorMemory(): boolean {
    const c = this.card
    if (c && (c.solved || c.last_coach || c.last_run || c.turns.length)) return true
    return this.history.length > 0
  }

  private memoryBlock(): string {
    const c = this.card
    if (c && (c.solved || c.last_coach || c.last_run || c.turns.length || c.current_code)) {
      return (
        '\n\n' +
        buildSessionCardMessage({
          solved: c.solved,
          lastRun: c.last_run,
          lastCoach: c.last_coach,
          language: c.language,
          currentCode: c.current_code,
          turns: c.turns.map((t) => [t.role, t.text]),
        })
      )
    }
    if (!this.history.length) return ''
    return '\n\n' + buildHistoryMessage(this.history.map((t) => [t.role, t.text]))
  }

  /** Attach CURRENT_CODE only for the text-API fallback (Live already has it). */
  private textWithEditor(text: string): string {
    const code = this.ctx?.current_code
    if (!code || !code.trim()) return text
    return (
      `${text}\n\n[EDITOR_REVISION ${this.codeRevision} — this is the ` +
      'entire file right now; ignore any older listing.]\n' +
      '```\n' + numberLines(code) + '\n```'
    )
  }

  private announceReady(stub: boolean): void {
    if (this.announcedReady) return
    this.announcedReady = true
    this.onReady(stub)
  }

  private publishLive(live: LiveConnection): void {
    this.live = live
    this.flushWaiters(live)
  }

  private dropLive(live?: LiveConnection): void {
    if (live && this.live !== live) return
    this.live = null
    this.mentorSpeaking = false
  }

  private flushWaiters(value: LiveConnection | null): void {
    const waiters = this.liveWaiters
    this.liveWaiters = []
    for (const w of waiters) w(value)
  }

  /** Wait out connect / reconnect so chat is not dumped on the text API. */
  private awaitLive(timeoutMs = 10_000): Promise<LiveConnection | null> {
    if (this.live) return Promise.resolve(this.live)
    if (this.gaveUp || this.stopped || !this.cfg.apiKey) return Promise.resolve(null)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.liveWaiters = this.liveWaiters.filter((w) => w !== done)
        resolve(null)
      }, timeoutMs)
      const done = (c: LiveConnection | null) => {
        clearTimeout(timer)
        resolve(c)
      }
      this.liveWaiters.push(done)
    })
  }

  private greetingPrompt(): string {
    // Only "welcome back" when we actually have prior chat.
    if (this.hasPriorMemory()) return RESUME_GREETING_PROMPT
    let extra = ''
    const h = this.handoff
    if (h?.switched_problem) {
      if (h.previous_solved) {
        const prev = h.previous_title || 'the last problem'
        extra =
          `They just SOLVED '${prev}' and opened this new challenge. ` +
          "One short well-done, then this page only — do not mention " +
          "that problem's code or approach. "
      } else {
        extra = "They switched challenges. Forget the previous problem's code and hints. This page is a new task. "
      }
    }
    return extra + GREETING_PROMPT
  }

  private cancelEditorSync(): void {
    if (this.pushTimer) clearTimeout(this.pushTimer)
    this.pushTimer = null
  }

  private scheduleEditorSync(): void {
    this.cancelEditorSync()
    const live = this.live
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null
      const now = this.live
      if (!now || now !== live || this.mentorSpeaking) return
      this.pushContext(now, { preferDelta: true })
    }, CODE_IDLE_MS)
  }

  // ----------------------------------------------------------- code runner

  /** Find or make the verified solution for this problem, in the background. */
  private prepareRunner(): void {
    this.runner?.prepare(this.ctx, (ref) => {
      this.verifiedNote = buildVerifiedMessage(ref)
      this.queueNote(this.verifiedNote, false)
    })
  }

  private isNewRun(ctx: ProblemContext): boolean {
    const run = ctx.run_output?.trim() || null
    if (run === null) return false
    // run_at is null for results that were on the page before we started watching.
    return run !== this.lastRunOutput || (ctx.run_at !== null && ctx.run_at !== this.lastRunAt)
  }

  /** The site said their code failed: run it to find out on what, then coach from that. */
  private startDiagnosis(ctx: ProblemContext): void {
    const id = ++this.diagnosisId
    this.diagnosing = Boolean(this.runner?.shouldDiagnose(ctx))
    // A report on the previous attempt would only confuse.
    this.notes = this.notes.filter((n) => !n.speak)
    if (!this.diagnosing) return
    this.emit({ type: 'session.status', text: 'Running your code to find what breaks…' })
    void this.runner!
      .diagnose(ctx)
      .catch((err) => {
        console.error('Diagnosis failed', (err as Error).message)
        return DIAGNOSIS_UNAVAILABLE
      })
      .then((report) => {
        if (id !== this.diagnosisId) return
        this.diagnosing = false
        this.queueNote(report, true)
      })
  }

  private queueNote(text: string, speak: boolean): void {
    this.notes.push({ text, speak })
    if (this.gaveUp) void this.answerNotesAsText()
    else this.flushNotes()
  }

  /** Text sent while the mentor talks counts as an interruption, so wait for the turn to end. */
  private flushNotes(): void {
    const live = this.live
    if (!live || this.mentorSpeaking) return
    try {
      while (this.notes.length) {
        live.sendRealtimeText(this.notes[0]!.text)
        this.notes.shift()
      }
    } catch (err) {
      console.error('Could not send runner note', err)
    }
  }

  /** Voice is down: the verified note is in the system prompt, so only reports need a reply. */
  private async answerNotesAsText(): Promise<void> {
    const reports = this.notes.filter((n) => n.speak)
    this.notes = []
    for (const n of reports) this.emitText(await this.generate(this.textWithEditor(n.text)))
  }

  private runCoachPrompt(runOutput: string | null): string {
    const ctx = this.ctx
    if (this.diagnosing) {
      return (
        'The site says it failed. Hackable is now running their code to find ' +
        'out where, and a TEST_REPORT follows in a few seconds. Say one short ' +
        'friendly line that you are checking what broke. Do not guess the cause yet.'
      )
    }
    if (runLooksSolved(runOutput)) {
      const nxt = ctx?.next_url || ''
      const nxtTitle = (ctx?.next_title || '').trim()
      let offer = ''
      if (nxt) {
        const named = nxtTitle ? ` “${nxtTitle}”` : ''
        offer =
          ` If they want another, the next problem is${named} at ${nxt}. ` +
          'One short mention is enough — do not start teaching it.'
      }
      return (
        'Accepted — speak to the student like a coach, one short warm ' +
        'sentence (e.g. "Nice — Two Sum is done.").' +
        `${offer} Stay on this problem until they open a different URL. ` +
        'Never say "no response needed", "the user", or narrate instructions.'
      )
    }
    return (
      'They just ran the code. One short coach sentence: if it failed, ' +
      'nudge toward the cause; if it passed, acknowledge. Never say ' +
      '"no response needed" or talk about the user in the third person.'
    )
  }

  /** Run results only. Do not resend CURRENT_CODE — that is what 1011'd Live. */
  private formatRunUpdate(): string {
    const run = this.ctx?.run_output?.trim() || '(no run yet)'
    return (
      '[RUN_OUTPUT changed. CURRENT_CODE is unchanged; do not expect a new file.]\n' +
      '```\n' + run + '\n```\n\n' +
      this.runCoachPrompt(run)
    )
  }

  private formatEditorSnapshot(speak: boolean): string {
    const ctx = this.ctx
    const code = ctx?.current_code || ''
    const run = ctx?.run_output?.trim() || null
    const codeBlock = code.trim() ? numberLines(code) : '(editor empty or unreadable)'
    let header =
      `[EDITOR_REVISION ${this.codeRevision} — full file, one numbered line ` +
      'per physical line. Any lower revision is void.]'
    if (!speak) header += ' Do not speak; this only refreshes what you can see.'
    let text =
      `${header}\n\n` +
      `TITLE: ${ctx?.title ?? 'unknown'}\n` +
      `LANGUAGE: ${ctx?.language ?? 'unknown'}\n` +
      'CURRENT_CODE:\n```\n' + codeBlock + '\n```\n' +
      'RUN_OUTPUT:\n```\n' + (run || '(no run yet)') + '\n```'
    if (speak) text += '\n\n' + this.runCoachPrompt(run)
    return text
  }

  private formatEditorDelta(hunks: string[]): string {
    return (
      `[EDITOR_DELTA rev=${this.codeRevision} — only these lines changed. ` +
      'Every other line of the previous revision still stands. Do not speak.]\n\n' +
      hunks.join('\n\n')
    )
  }

  /** Send the latest editor + run output to Live if they changed since the last push. */
  private pushContext(live: LiveConnection, opts: { force?: boolean; preferDelta?: boolean } = {}): void {
    const { force = false, preferDelta = false } = opts
    const ctx = this.ctx
    if (!ctx) return
    if (this.mentorSpeaking && preferDelta && !force) return
    const code = ctx.current_code || ''
    const run = ctx.run_output?.trim() || null
    const newRun = this.isNewRun(ctx)
    const fp: Fingerprint = [ctx.title, ctx.language, code, run]
    const prev = this.lastPushed
    const same = prev !== null && prev.every((v, i) => v === fp[i])
    if (!force && !newRun && same) return
    const prevCode = prev ? prev[2] : null
    const speak = newRun || (force && this.needRunReact)
    const codeChanged = force || code !== prevCode
    const useDelta = preferDelta && !force && !speak && prevCode !== null && code !== prevCode
    const hunks = useDelta ? changedHunks(prevCode ?? '', code) : null
    if (useDelta && hunks !== null && hunks.length === 0) {
      this.lastPushed = fp
      return
    }
    if (force || code !== prevCode) this.codeRevision++
    this.lastPushed = fp
    this.lastRunOutput = run
    this.lastRunAt = ctx.run_at
    if (newRun) this.startDiagnosis(ctx)
    if (speak) this.needRunReact = true
    let text: string
    if (useDelta && hunks?.length) text = this.formatEditorDelta(hunks)
    else if (speak && !codeChanged) text = this.formatRunUpdate()
    else text = this.formatEditorSnapshot(speak)
    // After audio has started, code MUST go on the realtime pipe. Mixing
    // clientContent with mic audio makes Live ignore later editor dumps.
    try {
      if (this.live === live) live.sendRealtimeText(text)
      else live.sendClientText(text, newRun)
    } catch (err) {
      this.lastPushed = null
      console.error('Failed to push context to Live session', err)
    }
  }

  // ------------------------------------------------------------------- live

  private liveSetup(): LiveSetup {
    // The system prompt below already carries the verified note.
    this.notes = this.notes.filter((n) => n.speak)
    return {
      model: `models/${this.cfg.liveModel}`,
      generationConfig: {
        responseModalities: ['AUDIO'],
        // Pin English so noisy mic audio is not transcribed as another language.
        speechConfig: { languageCode: 'en-US' },
      },
      systemInstruction: { parts: [{ text: this.systemInstruction() }] },
      inputAudioTranscription: { languageCodes: this.transcriptionLangs() },
      outputAudioTranscription: { languageCodes: ['en-US'] },
      // Live defaults to HIGH start-of-speech; speaker echo then cuts the
      // mentor off. Low + padding ignores brief playback bleed.
      realtimeInputConfig: {
        automaticActivityDetection: {
          startOfSpeechSensitivity: 'START_SENSITIVITY_LOW',
          prefixPaddingMs: 400,
          silenceDurationMs: 800,
        },
      },
      // Every edit is re-sent, so long sessions would hit the context limit.
      contextWindowCompression: { slidingWindow: {} },
      sessionResumption: this.resumeHandle ? { handle: this.resumeHandle } : {},
      tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
    }
  }

  private async runLiveLoop(gen: number): Promise<void> {
    let failures = 0
    while (!this.stopped && gen === this.generation) {
      const started = Date.now()
      const { connected, goAway, badKey } = await this.runLiveConnection(gen)
      const lived = Date.now() - started
      if (this.stopped || gen !== this.generation) break
      if (badKey) {
        // Retrying a rejected key only burns time. Tell them straight away.
        this.gaveUp = true
        this.flushWaiters(null)
        this.text = null
        this.announceReady(true)
        this.emitError('Gemini rejected this API key. Check it in setup, or remove it to use your Hackable minutes.')
        break
      }
      if (goAway || (connected && lived >= LIVE_MIN_HEALTHY_MS)) {
        failures = 0
      } else {
        failures++
        this.resumeHandle = null
      }
      if (failures >= MAX_LIVE_RETRIES) {
        this.gaveUp = true
        this.flushWaiters(null)
        this.announceReady(true)
        this.emitError('Voice session keeps failing to start. Text chat still works. Check GEMINI_LIVE_MODEL / API access.')
        if (!this.greeted) {
          this.greeted = true
          this.emitText(await this.generate(this.greetingPrompt()))
        }
        void this.answerNotesAsText()
        break
      }
      // A planned GoAway reconnect is quick and silent; only report real drops.
      if (!goAway) {
        this.emit({ type: 'session.status', text: 'Voice connection dropped — reconnecting…' })
        await sleep(LIVE_RETRY_DELAY_MS * (failures + 1))
      }
    }
  }

  /** One Live connection until it closes. GoAway ends it early so we can resume on a fresh one. */
  private async runLiveConnection(gen: number): Promise<{ connected: boolean; goAway: boolean; badKey: boolean }> {
    let goAway = false
    let badKey = false
    let conn: LiveConnection | null = null
    let connected = false
    try {
      conn = new LiveConnection(this.cfg.apiKey!, this.cfg.liveApiVersion, (msg) => {
        if (msg.goAway) {
          // Connections last about 10 minutes. Gemini warns first; reconnect
          // now with the resume handle instead of waiting to be cut off.
          goAway = true
          console.log('Live GoAway, timeLeft', msg.goAway.timeLeft)
          conn?.close()
          return
        }
        this.handleLiveMessage(conn!, msg)
      })
      await conn.connect(this.liveSetup())
      connected = true
      if (this.stopped || gen !== this.generation) {
        conn.close()
        return { connected, goAway, badKey }
      }
      console.log('Gemini Live connected', this.cfg.liveModel, this.resumeHandle ? '(resumed)' : '')
      const resumed = Boolean(this.resumeHandle)
      this.lastPushed = null
      this.pushContext(conn, { force: true })
      if (!this.greeted) {
        this.greeted = true
        conn.sendClientText(this.greetingPrompt(), true)
      } else if (!resumed) {
        conn.sendClientText(RECONNECT_NOTE, false)
      }
      // Publish only after setup so audio/context don't race the greeting.
      this.publishLive(conn)
      this.announceReady(false)
      // Catch edits that arrived while the connection was being set up.
      this.pushContext(conn)
      this.flushNotes()
      const closed = await conn.closed
      if (!this.stopped && gen === this.generation && !goAway) {
        console.error('Gemini Live connection ended:', closed.message)
        if (isDeadSessionError(closed.message)) this.resumeHandle = null
        badKey = isBadKeyError(closed.message)
      }
    } catch (err) {
      if (!this.stopped && gen === this.generation) {
        const message = (err as Error).message
        console.error('Gemini Live connection failed:', message)
        if (isDeadSessionError(message)) this.resumeHandle = null
        badKey = isBadKeyError(message)
      }
      conn?.close()
    } finally {
      if (conn) this.dropLive(conn)
    }
    return { connected, goAway, badKey }
  }

  private handleLiveMessage(conn: LiveConnection, msg: LiveServerMessage): void {
    for (const fc of msg.toolCall?.functionCalls ?? []) {
      // Don't block the receive loop while the extension applies the edit.
      void this.runToolCall(conn, fc)
    }
    for (const id of msg.toolCallCancellation?.ids ?? []) {
      this.pendingEdits.get(String(id))?.resolve({ ok: false, error: 'Cancelled by interruption.' })
    }
    const upd = msg.sessionResumptionUpdate
    if (upd?.resumable && upd.newHandle) this.resumeHandle = upd.newHandle

    const sc = msg.serverContent
    if (!sc) return
    // With AUDIO output, text parts are the model's thoughts; spoken words
    // arrive via outputTranscription instead.
    for (const part of sc.modelTurn?.parts ?? []) {
      const data = part.inlineData?.data
      if (data) {
        this.mentorSpeaking = true
        this.emit(base64ToBytes(data))
      }
    }
    if (sc.interrupted) {
      this.mentorSpeaking = false
      this.emit({ type: 'audio.interrupted' })
    }
    const heard = sc.inputTranscription?.text
    if (heard) {
      this.utterances.add(heard)
      this.emit({ type: 'transcript.partial', text: heard })
    }
    const said = sc.outputTranscription?.text
    if (said) {
      this.needRunReact = false
      this.emitText(said)
    }
    if (sc.turnComplete) {
      this.needRunReact = false
      this.mentorSpeaking = false
      this.emit({ type: 'audio.end' })
      if (this.live === conn) {
        this.pushContext(conn, { preferDelta: true })
        this.flushNotes()
      }
    }
  }

  private async runToolCall(conn: LiveConnection, fc: FunctionCall): Promise<void> {
    const name = fc.name ?? ''
    const args = fc.args ?? {}
    const callId = fc.id || crypto.randomUUID().replaceAll('-', '')
    const [payload, rejection] = validateCall(name, args, this.utterances, this.ctx?.current_code ?? null)
    const result: Record<string, unknown> = rejection ? { ok: false, error: rejection } : await this.requestEdit(callId, payload!)
    if (result.error === 'Cancelled by interruption.') return
    const live = this.live
    if (!live) return
    try {
      live.sendToolResponse([{ id: fc.id || callId, name, response: result }])
    } catch (err) {
      console.error('sendToolResponse failed', err)
    }
    void conn
  }

  private requestEdit(callId: string, payload: EditPayload): Promise<Record<string, unknown>> {
    const slow = payload.action === 'write_code' || payload.action === 'request_screenshot'
    return new Promise((resolve) => {
      const finish = (r: Record<string, unknown>) => {
        const p = this.pendingEdits.get(callId)
        if (p) clearTimeout(p.timer)
        this.pendingEdits.delete(callId)
        resolve(r)
      }
      const timer = setTimeout(
        () => {
          finish(
            payload.action === 'request_screenshot'
              ? {
                  ok: false,
                  error:
                    'They did not share the tab in time. Tell them you cannot see ' +
                    'that part of the page unless they tap Share tab in the panel.',
                }
              : { ok: false, error: 'The editor did not respond in time.' },
          )
        },
        slow ? WRITE_CODE_TIMEOUT_MS : EDIT_TIMEOUT_MS,
      )
      this.pendingEdits.set(callId, { resolve: finish, timer })
      this.emit({ type: 'editor.edit', data: { call_id: callId, ...payload } })
    })
  }

  // ------------------------------------------------------------ text / misc

  private async generate(userText: string, image?: { bytes: Uint8Array; mimeType: string }): Promise<string> {
    if (!this.text) {
      return image ? 'I got the screenshot. What on the page should we look at first?' : 'Good — what edge case would break your approach?'
    }
    const prompt = userText + '\n\n[Current problem context JSON]\n' + (this.ctx ? JSON.stringify(this.ctx) : '{}')
    try {
      const reply = await this.text.generate(SOCRATIC_SYSTEM_PROMPT + this.runnerBlock() + this.memoryBlock(), prompt, image)
      if (reply) return reply
      if (reply === '') return image ? 'I can see the screenshot — what should we look at first?' : "I'm here — restate the problem in your own words."
    } catch (err) {
      console.error('Text API failed', err)
    }
    return image
      ? 'I received the screenshot but could not read it. Describe what you want me to look at.'
      : 'API error — check your key/model, then try again.'
  }

  private emitText(text: string): void {
    const visible = studentFacingText(text)
    if (visible) this.emit({ type: 'mentor.text', text: visible })
  }

  private emitError(error: string): void {
    this.emit({ type: 'session.error', error })
  }
}
