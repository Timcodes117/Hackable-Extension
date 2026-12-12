/** Prompts and transcript filters from backend/app/services/gemini.py. */

export const GREETING_PROMPT =
  'This is a NEW problem. Use SITE and LEARNER. If they have a first name, ' +
  'say it once. Name the site once (LeetCode or HackerRank). Pitch to their ' +
  'skill level. Then, in English, calmly state the goal in plain words, then ' +
  'one everyday scenario or analogy that matches THIS statement (not a ' +
  'data-structure lecture). You may ask one short check question in the ' +
  'middle or at the end (e.g. walk the sample in words). No algorithm, no ' +
  'hint ladder, no tools, no stdlib lecture yet. About 30–45 seconds of ' +
  'speech unless you pause for their answer.'

export const RESUME_GREETING_PROMPT =
  'They are back on the SAME problem. Use SITE and LEARNER. First name once ' +
  'if you have it; name the site only if it helps. Skip the new-problem ' +
  'explanation. Name one specific thing already in the latest CURRENT_CODE. ' +
  'Ask ONE question about the next unfinished part (hint ladder rung 2–3). ' +
  'Do not ask them to start or initialize anything that is already written.'

export const RECONNECT_NOTE =
  '[Silent context update: do not reply to this message.] The voice ' +
  'connection was restored. Continue the session; do not greet again.'

const FAIL_TOKENS = ['wrong answer', 'time limit', 'runtime error', 'compile error', 'memory limit', 'output limit']

const DEAD_SESSION = /1011|1008|not found|expired|internal error/i

const BAD_KEY = /api key not valid|api_key_invalid|permission denied|permission_denied/i

export function isBadKeyError(message: string): boolean {
  return BAD_KEY.test(message)
}

export function isDeadSessionError(message: string): boolean {
  return DEAD_SESSION.test(message)
}

const META_ASIDE = /(no response needed|do not speak|this only refreshes|the user has successfully|editor_revision)/i
// Gemini Live's output ASR tags silence / gaps. Not spoken words.
const LIVE_ASR_MARK = /<\s*(?:no\s*speech|noise|inaudible|unk)\s*>|\{+\s*pause\s*\}+|\[\s*pause\s*\]/gi

/** Drop Live asides and ASR control tokens that leak onto the island. */
export function studentFacingText(text: string): string | null {
  const stripped = text.replace(LIVE_ASR_MARK, ' ').replace(/\s+/g, ' ').trim()
  if (!stripped) return null
  if (META_ASIDE.test(stripped) && ((stripped.startsWith('(') && stripped.endsWith(')')) || stripped.length < 180)) {
    return null
  }
  return stripped
}

/** Match extension looksSolved() so LeetCode Accepted celebrates too. */
export function runLooksSolved(runOutput: string | null | undefined): boolean {
  const text = (runOutput ?? '').toLowerCase()
  if (!text.trim()) return false
  if (text.includes('congratulat') || text.includes('you have earned')) return true
  return text.includes('accepted') && !FAIL_TOKENS.some((t) => text.includes(t))
}
