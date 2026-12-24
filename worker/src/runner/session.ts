/** The code runner for one mentor session: background solving, diagnosis runs, and limits. */

import type { ProblemContext } from '../models'
import type { RunnerJob, RunnerResult } from './container'
import { diagnose } from './diagnose'
import { toProblem, type Problem } from './problem'
import { DRAFT_SCHEMA, loadReference, referenceKey, saveReference, solve, type Reference } from './reference'
import { readSiteResult, siteTestCase } from './siteResult'

const RUNS_PER_SESSION = 30
const RUNS_PER_MINUTE = 10
const RUNS_PER_USER_DAY = 200

export interface RunnerDeps {
  db: D1Database
  sessionId: string
  uid: string
  /** `reference` and `student` are separate sandboxes, so student code never shares one with a solution being checked. */
  exec: (sandbox: 'reference' | 'student', job: RunnerJob) => Promise<RunnerResult>
  /** Null without a model key: nothing new is solved, stored solutions still work. */
  generateJson: ((prompt: string, schema: unknown) => Promise<unknown>) | null
}

export class RunnerSession {
  private signature: string | null = null
  private problem: Problem | null = null
  private reference: Reference | null = null
  private runs = 0
  private recent: number[] = []

  constructor(private readonly deps: RunnerDeps) {}

  get ready(): boolean {
    return this.problem !== null
  }

  /**
   * Call on every context change. When the problem or language is new, finds or
   * makes its verified solution and reports it: null means there won't be one.
   */
  prepare(ctx: ProblemContext | null, onDone: (ref: Reference | null) => void): void {
    const signature = ctx
      ? JSON.stringify([ctx.platform, ctx.problem_id, ctx.language, Boolean(ctx.meta_data), Boolean(ctx.description_text), ctx.examples.length])
      : null
    if (signature === this.signature) return
    this.signature = signature
    this.reference = null
    this.problem = toProblem(ctx)
    const problem = this.problem
    if (!problem || !ctx) return
    this.findOrSolve(problem, ctx)
      .catch((err) => {
        console.error('Could not prepare a verified solution', (err as Error).message)
        return null
      })
      .then((ref) => {
        // They may have moved on while this ran.
        if (this.signature !== signature) return
        this.reference = ref
        onDone(ref)
      })
  }

  private async findOrSolve(p: Problem, ctx: ProblemContext): Promise<Reference | null> {
    const { db, generateJson } = this.deps
    const key = await referenceKey(p, ctx)
    const stored = await loadReference(db, key)
    if (stored !== undefined) return stored
    if (!generateJson) return null
    const ref = await solve(p, ctx, {
      generate: (prompt) => generateJson(prompt, DRAFT_SCHEMA),
      run: (job) => this.run('reference', job),
    })
    // Only reached when the model and sandbox worked, so a null here is a real failure to solve.
    await saveReference(db, key, p, ctx, ref)
    return ref
  }

  /** True when the site just reported a failure that a run could explain. */
  shouldDiagnose(ctx: ProblemContext): boolean {
    return this.problem !== null && Boolean(ctx.current_code?.trim()) && readSiteResult(ctx).outcome === 'failed'
  }

  async diagnose(ctx: ProblemContext): Promise<string> {
    const p = this.problem
    if (!p) throw new Error('This problem cannot be run')
    const site = { verdict: readSiteResult(ctx).verdict, test: siteTestCase(p, ctx) }
    return diagnose(p, ctx.current_code ?? '', site, this.reference, (job) => this.run('student', job))
  }

  /** Runs are counted to stop abuse, and never against the student's minutes. */
  private async run(sandbox: 'reference' | 'student', job: RunnerJob): Promise<RunnerResult> {
    const { db, sessionId, uid } = this.deps
    const now = Date.now()
    this.recent = this.recent.filter((t) => t > now - 60_000)
    if (this.runs >= RUNS_PER_SESSION || this.recent.length >= RUNS_PER_MINUTE) throw new Error('Run limit reached')
    this.runs++
    this.recent.push(now)
    const [, today] = await db.batch<{ n: number }>([
      db.prepare('UPDATE sessions SET code_runs = code_runs + 1 WHERE id = ?').bind(sessionId),
      db
        .prepare('SELECT COALESCE(SUM(code_runs), 0) AS n FROM sessions WHERE uid = ? AND started_at > ?')
        .bind(uid, Math.floor(now / 1000) - 24 * 3600),
    ])
    if ((today?.results[0]?.n ?? 0) > RUNS_PER_USER_DAY) throw new Error('Daily run limit reached')
    return this.deps.exec(sandbox, job)
  }
}
