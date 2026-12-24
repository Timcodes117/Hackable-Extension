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
  /** Text of the Run / Submit results panel, if visible. */
  run_output: string | null
  /** Hidden code the platform runs around the editor (imports, stdin driver). */
  harness_code: string | null
  /** LeetCode's metaData JSON: method name and parameter types. */
  meta_data: string | null
  /** When the page last showed a new Run / Submit result (ms). Tells apart two identical results. */
  run_at: number | null
  url: string | null
  /** Site "next problem" control, if present. */
  next_url: string | null
  next_title: string | null
}

export interface SiteAdapter {
  match(url: string): boolean
  extract(): ProblemContext
}

export function emptyContext(platform: Platform = 'unknown'): ProblemContext {
  return {
    platform,
    problem_id: null,
    title: null,
    difficulty: null,
    tags: [],
    description_text: null,
    examples: [],
    constraints: [],
    language: null,
    starter_code: null,
    current_code: null,
    run_output: null,
    harness_code: null,
    meta_data: null,
    run_at: null,
    url: typeof location !== 'undefined' ? location.href : null,
    next_url: null,
    next_title: null,
  }
}
