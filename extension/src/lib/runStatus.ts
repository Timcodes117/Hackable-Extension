/** Best-effort: results panel after a successful submit. */
export function looksSolved(runOutput: string | null | undefined): boolean {
  const t = (runOutput || '').toLowerCase()
  if (!t.trim()) return false
  if (/congratulat|you have earned/.test(t)) return true
  if (t.includes('result of: submit') && t.includes('passed') && !/\bfailed\b/.test(t)) return true
  if (
    /\baccepted\b/.test(t) &&
    !/wrong answer|time limit|runtime error|compile error|memory limit|output limit/.test(t)
  ) {
    return true
  }
  return false
}
