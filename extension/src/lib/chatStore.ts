import type { ProblemContext } from '../adapters/types'

export type StoredChatItem = {
  id: string
  role: 'mentor' | 'you' | 'system'
  text: string
}

export type HistoryTurn = { role: 'mentor' | 'student'; text: string }

const MAX_STORED = 80
// Compact card: a handful of real turns, not a transcript dump.
const HISTORY_TURNS = 6
const HISTORY_TURN_CHARS = 280

function storageKey(problemKey: string) {
  return `chat:${problemKey}`
}

/** One chat per problem: "hackerrank:find-a-string", "leetcode:two-sum". */
export function problemKeyFromContext(ctx: ProblemContext | null): string | null {
  if (!ctx?.problem_id) return null
  return `${ctx.platform}:${ctx.problem_id}`
}

export async function loadChat(problemKey: string): Promise<StoredChatItem[]> {
  const key = storageKey(problemKey)
  // Chats saved before keys were namespaced used the bare slug.
  const legacy = storageKey(problemKey.replace(/^[a-z]+:/, ''))
  const data = await chrome.storage.local.get([key, legacy])
  const raw = data[key] ?? data[legacy]
  return Array.isArray(raw) ? (raw as StoredChatItem[]) : []
}

export async function saveChat(problemKey: string, messages: StoredChatItem[]): Promise<void> {
  await chrome.storage.local.set({ [storageKey(problemKey)]: messages.slice(-MAX_STORED) })
}

export async function clearChat(problemKey: string): Promise<void> {
  cancelPendingSave(problemKey)
  const legacy = storageKey(problemKey.replace(/^[a-z]+:/, ''))
  await chrome.storage.local.remove([storageKey(problemKey), legacy])
}

const SAVE_DEBOUNCE_MS = 1000
// Per problem, so switching problems never cancels the previous one's save.
const saveTimers = new Map<string, number>()

function cancelPendingSave(problemKey: string) {
  const timer = saveTimers.get(problemKey)
  if (timer != null) window.clearTimeout(timer)
  saveTimers.delete(problemKey)
}

/** Mentor replies stream token by token; batch those into one storage write. */
export function saveChatSoon(problemKey: string, messages: StoredChatItem[]): void {
  cancelPendingSave(problemKey)
  saveTimers.set(
    problemKey,
    window.setTimeout(() => {
      saveTimers.delete(problemKey)
      void saveChat(problemKey, messages)
    }, SAVE_DEBOUNCE_MS),
  )
}

/** Recent mentor/student turns for the backend; system notices are dropped. */
export function historyForMentor(messages: StoredChatItem[]): HistoryTurn[] {
  return messages
    .filter((m) => m.role !== 'system' && m.text.trim())
    .slice(-HISTORY_TURNS)
    .map((m) => ({
      role: m.role === 'you' ? 'student' : 'mentor',
      text: m.text.length > HISTORY_TURN_CHARS ? `${m.text.slice(0, HISTORY_TURN_CHARS)}…` : m.text,
    }))
}
