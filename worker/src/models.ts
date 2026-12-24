/**
 * Wire shapes shared with the extension (extension/src/lib/mentorSocket.ts).
 * Port of backend/app/models.py. Validation keeps the same size limits as the
 * Pydantic models; unknown fields are dropped.
 */

export type Platform = 'hackerrank' | 'leetcode' | 'unknown'

export interface ProblemContext {
  platform: Platform
  problem_id: string | null
  title: string | null
  difficulty: string | null
  tags: string[]
  description_text: string | null
  examples: string[]
  constraints: string[]
  language: string | null
  starter_code: string | null
  current_code: string | null
  /** Text of the Run Code / test results panel if visible. */
  run_output: string | null
  /** Hidden code the platform runs around the editor. */
  harness_code: string | null
  /** LeetCode's metaData JSON: method name and parameter types. */
  meta_data: string | null
  /** When the page last showed a new Run/Submit result (ms). Tells apart two identical results. */
  run_at: number | null
  url: string | null
  next_url: string | null
  next_title: string | null
}

export interface HistoryTurn {
  role: 'mentor' | 'student'
  text: string
}

export interface SessionCard {
  solved: boolean
  last_run: string | null
  last_coach: string | null
  language: string | null
  current_code: string | null
  turns: HistoryTurn[]
}

export interface SessionHandoff {
  switched_problem: boolean
  previous_solved: boolean
  previous_title: string | null
}

export const SPOKEN = ['en', 'es', 'hi', 'pt', 'fr', 'zh', 'ja', 'ko'] as const
export type SpokenLanguage = (typeof SPOKEN)[number]

export interface LearnerProfile {
  name: string | null
  spoken_languages: SpokenLanguage[]
  skill_level: 'beginner' | 'intermediate' | 'advanced' | null
  skills: string[]
}

export type ClientMessageType =
  | 'session.start'
  | 'context.update'
  | 'user.message'
  | 'user.screenshot'
  | 'audio.end'
  | 'editor.result'
  | 'ping'

export interface ClientMessage {
  type: ClientMessageType
  context: ProblemContext | null
  history: HistoryTurn[]
  card: SessionCard | null
  learner: LearnerProfile | null
  handoff: SessionHandoff | null
  /** BYOK key. Held in memory for this session only. Never stored or logged. */
  api_key: string | null
  gateway_token: string | null
  id_token: string | null
  google_access_token: string | null
  text: string | null
  image_base64: string | null
  mime_type: string | null
  data: Record<string, unknown> | null
}

/** Messages the server sends. */
export type ServerMessage =
  | { type: 'session.ready'; data: { stub: boolean; model: string; plan: PlanKind } }
  | { type: 'session.error'; error: string; code?: string }
  | { type: 'session.status'; text: string }
  | { type: 'session.timer'; data: TimerData }
  | { type: 'session.limit'; data: { reason: LimitReason; plan: PlanKind }; text: string }
  | { type: 'mentor.text'; text: string }
  | { type: 'transcript.partial'; text: string }
  | { type: 'audio.end' }
  | { type: 'audio.interrupted' }
  | { type: 'editor.edit'; data: Record<string, unknown> }
  | { type: 'pong' }

export type PlanKind = 'trial' | 'pro' | 'byok'
export type LimitReason = 'trial_used' | 'pro_minutes_used' | 'session_max'

export interface TimerData {
  plan: PlanKind
  /** Seconds left before the server ends this session. */
  remaining_s: number
  elapsed_s: number
  /** Seconds this session was allowed when it started. */
  limit_s: number
}

export class ValidationError extends Error {}

const CLIENT_TYPES: ReadonlySet<string> = new Set([
  'session.start',
  'context.update',
  'user.message',
  'user.screenshot',
  'audio.end',
  'editor.result',
  'ping',
])

type Obj = Record<string, unknown>

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function str(v: unknown, field: string, max?: number): string | null {
  if (v === undefined || v === null) return null
  if (typeof v !== 'string') throw new ValidationError(`${field} must be a string`)
  if (max !== undefined && v.length > max) throw new ValidationError(`${field} is too long`)
  return v
}

function strList(v: unknown, field: string, maxItems?: number): string[] {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v)) throw new ValidationError(`${field} must be a list`)
  if (maxItems !== undefined && v.length > maxItems) throw new ValidationError(`${field} has too many items`)
  return v.map((x, i) => str(x, `${field}[${i}]`) ?? '')
}

function bool(v: unknown): boolean {
  return v === true
}

export function parseContext(v: unknown): ProblemContext | null {
  if (v === undefined || v === null) return null
  if (!isObj(v)) throw new ValidationError('context must be an object')
  const platform = v.platform
  return {
    platform: platform === 'hackerrank' || platform === 'leetcode' ? platform : 'unknown',
    problem_id: str(v.problem_id, 'problem_id'),
    title: str(v.title, 'title'),
    difficulty: str(v.difficulty, 'difficulty'),
    tags: strList(v.tags, 'tags'),
    description_text: str(v.description_text, 'description_text'),
    examples: strList(v.examples, 'examples'),
    constraints: strList(v.constraints, 'constraints'),
    language: str(v.language, 'language'),
    starter_code: str(v.starter_code, 'starter_code'),
    current_code: str(v.current_code, 'current_code'),
    run_output: str(v.run_output, 'run_output'),
    harness_code: str(v.harness_code, 'harness_code'),
    meta_data: str(v.meta_data, 'meta_data', 20_000),
    run_at: typeof v.run_at === 'number' ? v.run_at : null,
    url: str(v.url, 'url'),
    next_url: str(v.next_url, 'next_url', 500),
    next_title: str(v.next_title, 'next_title', 200),
  }
}

function parseTurns(v: unknown, field: string, maxItems: number): HistoryTurn[] {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v)) throw new ValidationError(`${field} must be a list`)
  if (v.length > maxItems) throw new ValidationError(`${field} has too many items`)
  return v.map((t, i) => {
    if (!isObj(t)) throw new ValidationError(`${field}[${i}] must be an object`)
    if (t.role !== 'mentor' && t.role !== 'student') throw new ValidationError(`${field}[${i}].role is invalid`)
    return { role: t.role, text: str(t.text, `${field}[${i}].text`, 2000) ?? '' }
  })
}

function parseCard(v: unknown): SessionCard | null {
  if (v === undefined || v === null) return null
  if (!isObj(v)) throw new ValidationError('card must be an object')
  return {
    solved: bool(v.solved),
    last_run: str(v.last_run, 'card.last_run', 400),
    last_coach: str(v.last_coach, 'card.last_coach', 400),
    language: str(v.language, 'card.language', 40),
    current_code: str(v.current_code, 'card.current_code', 12_000),
    turns: parseTurns(v.turns, 'card.turns', 6),
  }
}

function parseHandoff(v: unknown): SessionHandoff | null {
  if (v === undefined || v === null) return null
  if (!isObj(v)) throw new ValidationError('handoff must be an object')
  return {
    switched_problem: bool(v.switched_problem),
    previous_solved: bool(v.previous_solved),
    previous_title: str(v.previous_title, 'handoff.previous_title'),
  }
}

function parseLearner(v: unknown): LearnerProfile | null {
  if (v === undefined || v === null) return null
  if (!isObj(v)) throw new ValidationError('learner must be an object')
  const spoken = strList(v.spoken_languages, 'learner.spoken_languages', 2)
  for (const s of spoken) {
    if (!(SPOKEN as readonly string[]).includes(s)) throw new ValidationError('learner.spoken_languages is invalid')
  }
  const level = v.skill_level
  if (level !== undefined && level !== null && level !== 'beginner' && level !== 'intermediate' && level !== 'advanced') {
    throw new ValidationError('learner.skill_level is invalid')
  }
  return {
    name: str(v.name, 'learner.name', 40),
    spoken_languages: spoken as SpokenLanguage[],
    skill_level: (level as LearnerProfile['skill_level']) ?? null,
    skills: strList(v.skills, 'learner.skills', 8),
  }
}

export function parseClientMessage(raw: string): ClientMessage {
  let v: unknown
  try {
    v = JSON.parse(raw)
  } catch {
    throw new ValidationError('not JSON')
  }
  if (!isObj(v)) throw new ValidationError('message must be an object')
  if (typeof v.type !== 'string' || !CLIENT_TYPES.has(v.type)) throw new ValidationError('unknown type')
  const data = v.data
  if (data !== undefined && data !== null && !isObj(data)) throw new ValidationError('data must be an object')
  return {
    type: v.type as ClientMessageType,
    context: parseContext(v.context),
    history: parseTurns(v.history, 'history', 40),
    card: parseCard(v.card),
    learner: parseLearner(v.learner),
    handoff: parseHandoff(v.handoff),
    api_key: str(v.api_key, 'api_key', 256),
    gateway_token: str(v.gateway_token, 'gateway_token', 256),
    id_token: str(v.id_token, 'id_token', 16384),
    google_access_token: str(v.google_access_token, 'google_access_token', 16384),
    text: str(v.text, 'text'),
    image_base64: str(v.image_base64, 'image_base64', 2_000_000),
    mime_type: str(v.mime_type, 'mime_type', 64),
    data: (data as Obj | undefined) ?? null,
  }
}

const VOLATILE: ReadonlySet<keyof ProblemContext> = new Set([
  'current_code',
  'starter_code',
  'run_output',
  'meta_data',
  'run_at',
])

/** Same field order as Pydantic's model_dump_json, minus the editor fields. */
export function staticContextJson(ctx: ProblemContext | null): string {
  if (!ctx) return '{}'
  const out: Record<string, unknown> = {}
  for (const [k, val] of Object.entries(ctx)) {
    if (!VOLATILE.has(k as keyof ProblemContext)) out[k] = val
  }
  return JSON.stringify(out)
}
