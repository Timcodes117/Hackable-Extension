import type { ProblemContext } from '../adapters/types'
import {
  historyForMentor,
  type HistoryTurn,
  type StoredChatItem,
} from './chatStore'
import { looksSolved } from './runStatus'

export type SessionCard = {
  solved: boolean
  last_run: string | null
  last_coach: string | null
  language: string | null
  /** Last file we saw. Omitted on the wire when the live editor already has code. */
  current_code?: string | null
  turns: HistoryTurn[]
}

const CARD_RUN_CHARS = 400
const CARD_COACH_CHARS = 400
const CARD_CODE_CHARS = 12_000

function storageKey(problemKey: string) {
  return `state:${problemKey}`
}

function clip(text: string, max: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  return `${trimmed.slice(0, max)}…`
}

/** Compact per-problem memory. Key is `state:leetcode:two-sum`. */
export function buildSessionCard(
  ctx: ProblemContext | null,
  messages: StoredChatItem[],
): SessionCard {
  const spoken = messages.filter((m) => m.role !== 'system' && m.text.trim())
  const lastCoach = [...spoken].reverse().find((m) => m.role === 'mentor')
  const run = (ctx?.run_output || '').trim()
  const code = (ctx?.current_code || '').trim()
  return {
    solved: looksSolved(run),
    last_run: run ? clip(run, CARD_RUN_CHARS) : null,
    last_coach: lastCoach ? clip(lastCoach.text, CARD_COACH_CHARS) : null,
    language: ctx?.language ?? null,
    current_code: code ? clip(code, CARD_CODE_CHARS) : null,
    turns: historyForMentor(messages),
  }
}

/** Drop the stored file when the live editor already has one — one copy only. */
export function cardForMentor(card: SessionCard, liveCode: string | null | undefined): SessionCard {
  if (!(liveCode || '').trim()) return card
  return {
    solved: card.solved,
    last_run: card.last_run,
    last_coach: card.last_coach,
    language: card.language,
    turns: card.turns,
  }
}

export function cardHasMemory(card: SessionCard | null | undefined): boolean {
  if (!card) return false
  return Boolean(card.solved || card.last_coach || card.last_run || card.turns.length)
}

export async function loadCard(problemKey: string): Promise<SessionCard | null> {
  const key = storageKey(problemKey)
  const data = await chrome.storage.local.get(key)
  const raw = data[key]
  if (!raw || typeof raw !== 'object') return null
  return raw as SessionCard
}

export async function saveCard(problemKey: string, card: SessionCard): Promise<void> {
  await chrome.storage.local.set({ [storageKey(problemKey)]: card })
}

export async function clearCard(problemKey: string): Promise<void> {
  cancelPendingSave(problemKey)
  await chrome.storage.local.remove(storageKey(problemKey))
}

const SAVE_DEBOUNCE_MS = 1000
const saveTimers = new Map<string, number>()

function cancelPendingSave(problemKey: string) {
  const timer = saveTimers.get(problemKey)
  if (timer != null) window.clearTimeout(timer)
  saveTimers.delete(problemKey)
}

export function saveCardSoon(
  problemKey: string,
  ctx: ProblemContext | null,
  messages: StoredChatItem[],
): void {
  cancelPendingSave(problemKey)
  saveTimers.set(
    problemKey,
    window.setTimeout(() => {
      saveTimers.delete(problemKey)
      void saveCard(problemKey, buildSessionCard(ctx, messages))
    }, SAVE_DEBOUNCE_MS),
  )
}
