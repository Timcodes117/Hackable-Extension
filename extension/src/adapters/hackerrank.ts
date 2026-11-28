import {
  absHref,
  applyNextProblem,
  firstNextFromLabeledLinks,
  hrefOf,
  type NextProblem,
} from './nextProblem'
import { emptyContext, type ProblemContext, type SiteAdapter } from './types'

/**
 * Readable text from HackerRank statements. MathJax renders variables as SVG
 * paths with no text; the TeX source sits in a sibling <script type="math/tex">
 * when HackerRank keeps it, so use that and mark anything unrecoverable.
 */
function textOf(el: Element | null | undefined): string | null {
  if (!el) return null
  const clone = el.cloneNode(true) as Element
  clone.querySelectorAll('script[type^="math/tex"]').forEach((s) => {
    s.replaceWith(document.createTextNode(`$${s.textContent ?? ''}$`))
  })
  clone.querySelectorAll('.MathJax_SVG, .MathJax').forEach((n) => {
    n.replaceWith(document.createTextNode('[math]'))
  })
  clone.querySelectorAll('svg, style, script').forEach((n) => n.remove())
  const t = (clone.textContent || '').replace(/\s+/g, ' ').trim()
  return t || null
}

function first(selectors: string[]): Element | null {
  for (const sel of selectors) {
    const el = document.querySelector(sel)
    if (el) return el
  }
  return null
}

function sectionText(rootSelector: string, bodySelector?: string): string | null {
  const root = document.querySelector(rootSelector)
  if (!root) return null
  const body = bodySelector ? root.querySelector(bodySelector) : root
  return textOf(body || root)
}

function extractLanguage(): string | null {
  // react-select's value node has a hashed class; it's the first text-only
  // child of the control, so match structurally as well.
  const single = textOf(
    document.querySelector(
      '.select-language [class*="-singleValue"], .select-language .css-ki0glp',
    ),
  )
  if (single && single.length < 40) return single

  const mode = document
    .querySelector('.hr-monaco-base-editor[data-mode-id]')
    ?.getAttribute('data-mode-id')
  return mode || null
}

/**
 * Challenge pages come in several shapes that all mean the same problem:
 *   /challenges/{slug}/problem[?isFullScreen=true&h_l=interview&playlist_slugs[]=…]
 *   /challenges/{slug}/submissions | /leaderboard | /forum | /editorial
 *   /contests/{contest}/challenges/{slug}[/problem]
 * The query string and trailing tab never change which problem it is.
 */
export function parseChallengeUrl(url: string): { contest: string; slug: string } | null {
  let path: string
  try {
    path = new URL(url).pathname
  } catch {
    return null
  }
  const m = path.match(/^\/(?:contests\/([^/]+)\/)?challenges\/([^/]+)/i)
  if (!m) return null
  return { contest: (m[1] || 'master').toLowerCase(), slug: m[2]!.toLowerCase() }
}

/** Stable id per problem; contest copies of a challenge get their own. */
export function problemIdFromUrl(url: string): string | null {
  const parsed = parseChallengeUrl(url)
  if (!parsed) return null
  return parsed.contest === 'master' ? parsed.slug : `${parsed.contest}/${parsed.slug}`
}

function extractTitle(fallbackId: string | null): string | null {
  // Full-screen / challenge header title (e.g. "Lists")
  const specific = textOf(
    first([
      '.challenge-page-label-wrapper h1.page-label',
      'h1.ui-icon-label.page-label',
      '.page-label-wrapper h1.page-label',
      'h1.challenge-title',
    ]),
  )
  if (specific) return specific

  // Breadcrumb last crumb often mirrors the title
  const crumbs = document.querySelectorAll(
    'ol.community-breadcrumb .breadcrumb-item-text',
  )
  if (crumbs.length) {
    const last = textOf(crumbs[crumbs.length - 1])
    if (last) return last
  }

  return fallbackId
}

function buildDescription(): string | null {
  // Prefer the statement container used in fullscreen problem view
  const statement = first([
    '.challenge-body-html',
    '.challenge_problem_statement',
    '#fullScreenLeftPane .problem-statement-container',
    '.hr_tour-problem-statement',
    '.problem-statement',
  ])

  const parts: string[] = []
  const main = textOf(
    statement?.querySelector('.challenge_problem_statement') || statement,
  )
  if (main) parts.push(main)

  const inputFmt = sectionText(
    '.challenge_input_format',
    '.challenge_input_format_body',
  )
  if (inputFmt) parts.push(`Input Format\n${inputFmt}`)

  const constraints = sectionText(
    '.challenge_constraints',
    '.challenge_constraints_body',
  )
  if (constraints) parts.push(`Constraints\n${constraints}`)

  const outputFmt = sectionText(
    '.challenge_output_format',
    '.challenge_output_format_body',
  )
  if (outputFmt) parts.push(`Output Format\n${outputFmt}`)

  if (parts.length) return parts.join('\n\n')

  // Fallback: whole left pane text
  return textOf(first(['#fullScreenLeftPane', '.left-pane-content', '.challenge-body']))
}

/** Sample blocks are <pre>; keep their line breaks and column alignment. */
function preText(bodySelector: string): string | null {
  const body = document.querySelector(bodySelector)
  const pre = body?.querySelector('pre') ?? body
  const t = pre?.textContent?.replace(/\s+$/g, '').replace(/^\n+/, '')
  return t || null
}

function extractExamples(): string[] {
  const examples: string[] = []
  const sampleIn = preText('.challenge_sample_input_body')
  const sampleOut = preText('.challenge_sample_output_body')
  if (sampleIn) examples.push(`Sample Input:\n${sampleIn}`)
  if (sampleOut) examples.push(`Sample Output:\n${sampleOut}`)
  return examples
}

function extractConstraints(): string[] {
  const c = sectionText('.challenge_constraints', '.challenge_constraints_body')
  return c ? [c] : []
}

function extractTags(): string[] {
  const tags: string[] = []
  // Breadcrumb domain crumbs: Prepare / Python / Basic Data Types / Lists
  const crumbs = document.querySelectorAll(
    'ol.community-breadcrumb .breadcrumb-item-text',
  )
  crumbs.forEach((el, i) => {
    const t = textOf(el)
    if (t && i < crumbs.length - 1 && t.toLowerCase() !== 'prepare') tags.push(t)
  })
  return tags
}


const RUN_OUTPUT_MAX_CHARS = 4000
const FIELD_MAX_CHARS = 1200

function isVisible(el: Element): boolean {
  const r = (el as HTMLElement).getBoundingClientRect?.()
  return Boolean(r && r.width > 0 && r.height > 0)
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n…(truncated)` : text
}

function ownText(el: Element | null): string {
  if (!el) return ''
  return Array.from(el.childNodes)
    .filter((n) => n.nodeType === Node.TEXT_NODE)
    .map((n) => n.textContent ?? '')
    .join('')
    .trim()
}

/**
 * One field of the visible test case, e.g. "Compiler Message", "Input (stdin)",
 * "Your Output (stdout)", "Expected Output". Values are line lists or a <pre>.
 */
function readResultField(block: Element): string | null {
  const label = ownText(block.querySelector('.compile-field-label'))
  if (!label) return null
  const lines = Array.from(block.querySelectorAll('.lines-container__content')).map(
    (l) => l.textContent ?? '',
  )
  let value = lines.length
    ? lines.join('\n')
    : (block.querySelector('.compiler-message__value, pre')?.textContent ??
      block.querySelector('.compile-output-message')?.textContent ??
      '')
  value = value.replace(/\s+$/g, '')
  return `${label}:\n${value ? clip(value, FIELD_MAX_CHARS) : '(empty)'}`
}

function readTestCases(root: Element): { summary: string | null; active: string | null } {
  const items = Array.from(root.querySelectorAll('.testcase-item'))
  if (!items.length) return { summary: null, active: null }
  let active: string | null = null
  const parts = items.map((item) => {
    const label = item.querySelector('.tab-item-label')?.textContent?.trim() || 'Test case'
    const status =
      item.querySelector('.tab-item__status-icon')?.getAttribute('aria-label') ||
      (item.className.includes('success') ? 'Passed' : 'Failed')
    const hidden = item.querySelector('[aria-label="Hidden test case"]') ? ' (hidden)' : ''
    if (item.closest('.tab-item')?.classList.contains('active')) active = label
    return `${label}: ${status}${hidden}`
  })
  return { summary: parts.join('; '), active }
}

/** Structured read of HackerRank's results panel under the editor. */
function readResultsPanel(): string | null {
  const root = Array.from(
    document.querySelectorAll('#output-area, .challenge-response .output-area'),
  ).find(isVisible)
  if (!root) return null

  const out: string[] = []
  const action = root.querySelector('.testcase-item[data-attr1]')?.getAttribute('data-attr1')
  if (action) out.push(`Result of: ${action === 'SubmitCode' ? 'Submit Code' : 'Run Code'}`)

  const congrats = root.querySelector('.congrats-heading')?.textContent?.trim()
  const points = root.querySelector('.earned-points')?.textContent?.trim()
  if (congrats) out.push([congrats, points].filter(Boolean).join(' — '))

  const { summary, active } = readTestCases(root)
  if (summary) out.push(`Test cases: ${summary}`)

  const fields = Array.from(root.querySelectorAll('.run-time-message'))
    .filter(isVisible)
    .map(readResultField)
    .filter((f): f is string => Boolean(f))
  if (fields.length) {
    out.push(active ? `Details shown for ${active}:` : 'Details:')
    out.push(...fields)
  }

  if (!summary && !fields.length) {
    // Unknown layout (e.g. a compile error banner): fall back to its text.
    const text = (root as HTMLElement).innerText?.trim()
    if (text) out.push(text)
  }
  return out.length ? clip(out.join('\n'), RUN_OUTPUT_MAX_CHARS) : null
}

export function extractRunOutput(): string | null {
  return readResultsPanel()
}

type ChallengeApiModel = {
  name?: string
  difficulty_name?: string
  problem_statement?: string
  input_format?: string
  output_format?: string
  constraints?: string
  track?: { name?: string; track_name?: string } | null
  [key: string]: unknown
}

const apiCache = new Map<string, ChallengeApiModel | null>()

/** Same-origin REST call the challenge page itself uses; keeps math as $tex$. */
async function fetchChallenge(contest: string, slug: string): Promise<ChallengeApiModel | null> {
  const key = `${contest}/${slug}`
  if (apiCache.has(key)) return apiCache.get(key) ?? null
  try {
    const res = await fetch(`/rest/contests/${contest}/challenges/${slug}`, {
      credentials: 'include',
    })
    const model = res.ok ? ((await res.json())?.model as ChallengeApiModel) : null
    apiCache.set(key, model ?? null)
    return model ?? null
  } catch {
    return null
  }
}

/**
 * Older challenges keep everything inside problem_statement and leave the
 * section fields as " " or "-".
 */
function apiText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const t = value.trim()
  return t && !/^[-–—.\s]*$/.test(t) ? t : null
}

function markdownSection(title: string, body: unknown): string | null {
  const t = apiText(body)
  return t ? `${title}\n${t}` : null
}

/** "Python 3" → "python3", "C++14" → "cpp14", "C#" → "csharp". */
function languageKey(language: string): string {
  return language.toLowerCase().replace(/\+\+/g, 'pp').replace(/#/g, 'sharp').replace(/[^a-z0-9]/g, '')
}

/**
 * Code HackerRank runs around the student's editor (imports above it, the
 * stdin/stdout driver below it), stored per language as {lang}_template_head /
 * {lang}_template_tail. Tells the mentor whether to return or print.
 */
function harnessFor(model: ChallengeApiModel, language: string | null): string | null {
  if (!language) return null
  const norm = languageKey(language)
  const langs = Object.keys(model)
    .filter((k) => k.endsWith('_template_tail') || k.endsWith('_template_head'))
    .map((k) => k.replace(/_template_(head|tail)$/, ''))
  // Longest key that prefixes the display name: "javascriptnodejs" → "javascript".
  const lang = [...new Set(langs)]
    .filter((k) => norm === k || norm.startsWith(k))
    .sort((a, b) => b.length - a.length)[0]
  if (!lang) return null
  const head = apiText(model[`${lang}_template_head`])
  const tail = apiText(model[`${lang}_template_tail`])
  const parts = [
    head && `[Runs BEFORE the student's code]\n${head}`,
    tail && `[Runs AFTER the student's code]\n${tail}`,
  ].filter(Boolean)
  return parts.length ? parts.join('\n\n') : null
}

async function enrichFromApi(ctx: ProblemContext): Promise<void> {
  const parsed = parseChallengeUrl(location.href)
  if (!parsed) return
  const model = await fetchChallenge(parsed.contest, parsed.slug)
  if (!model) return
  const description = [
    apiText(model.problem_statement),
    markdownSection('Input Format', model.input_format),
    markdownSection('Output Format', model.output_format),
  ].filter(Boolean)
  if (description.length) ctx.description_text = description.join('\n\n')
  const constraints = apiText(model.constraints)
  if (constraints) ctx.constraints = [constraints]
  if (model.difficulty_name) ctx.difficulty = model.difficulty_name
  if (model.name) ctx.title = model.name
  ctx.harness_code = harnessFor(model, ctx.language)
}

function extractFromDom(): ProblemContext {
  const ctx = emptyContext('hackerrank')
  ctx.url = location.href
  ctx.problem_id = problemIdFromUrl(location.href)
  ctx.title = extractTitle(ctx.problem_id)
  ctx.description_text = buildDescription()
  ctx.examples = extractExamples()
  ctx.constraints = extractConstraints()
  ctx.tags = extractTags()
  ctx.language = extractLanguage()
  // current_code is read from Monaco in the page's MAIN world (tabContext.ts);
  // this isolated script can't reach window.monaco.
  ctx.run_output = extractRunOutput()
  applyNextProblem(ctx, extractHackerRankNext(ctx.url || location.href, ctx.problem_id))
  return ctx
}

function resolveHackerRankNext(href: string | null, pageUrl: string, currentId: string | null): string | null {
  const absolute = absHref(href, pageUrl)
  if (!absolute) return null
  const parsed = parseChallengeUrl(absolute)
  if (!parsed || parsed.contest !== 'master') return null
  if (problemIdFromUrl(absolute) === currentId) return null
  return absolute
}

function extractHackerRankNext(pageUrl: string, currentId: string | null): NextProblem | null {
  const resolve = (href: string | null) => resolveHackerRankNext(href, pageUrl, currentId)
  const selectors = [
    'a[data-analytics="ChallengeNext"]',
    'a[data-attr1="Next Challenge"]',
    'a[data-attr2="Next Challenge"]',
    'a[data-attr3="Next Challenge"]',
  ]
  for (const sel of selectors) {
    const url = resolve(hrefOf(document.querySelector(sel)))
    if (url) return { url, title: null }
  }
  return firstNextFromLabeledLinks(resolve)
}

export const hackerrankAdapter: SiteAdapter = {
  match(url: string) {
    return /hackerrank\.com/i.test(url)
  },
  extract: extractFromDom,
}

export async function extractHackerRankContext(): Promise<ProblemContext> {
  const ctx = extractFromDom()
  await enrichFromApi(ctx)
  return ctx
}
