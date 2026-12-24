import {
  absHref,
  applyNextProblem,
  firstNextFromLabeledLinks,
  hrefOf,
  type NextProblem,
} from './nextProblem'
import { emptyContext, type ProblemContext, type SiteAdapter } from './types'

/**
 * Problem pages:
 *   /problems/{slug}
 *   /problems/{slug}/description | editorial | solutions | submissions
 *   /problems/{slug}/submissions/{id}
 * Contest copies use /contest/{name}/problems/{slug} — those are blocked in tabContext.
 */
export function parseLeetCodeProblemUrl(url: string): { slug: string } | null {
  let path: string
  try {
    path = new URL(url).pathname
  } catch {
    return null
  }
  const m = path.match(/^\/problems\/([^/]+)/i)
  if (!m) return null
  const slug = m[1]!.toLowerCase()
  if (!slug || slug === 'all') return null
  return { slug }
}

export function problemIdFromLeetCodeUrl(url: string): string | null {
  return parseLeetCodeProblemUrl(url)?.slug ?? null
}

export function isLeetCodeContestUrl(url: string): boolean {
  try {
    return /^\/contest\//i.test(new URL(url).pathname)
  } catch {
    return false
  }
}

type LcTag = { name?: string; slug?: string }
type LcSnippet = { lang?: string; langSlug?: string; code?: string }
type LcQuestion = {
  title?: string
  titleSlug?: string
  questionFrontendId?: string
  difficulty?: string
  content?: string
  topicTags?: LcTag[]
  codeSnippets?: LcSnippet[]
  exampleTestcaseList?: string[]
  metaData?: string
}

const apiCache = new Map<string, LcQuestion | null>()

const RUN_OUTPUT_MAX_CHARS = 4000

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n…(truncated)` : text
}

function isVisible(el: Element): boolean {
  const r = (el as HTMLElement).getBoundingClientRect?.()
  return Boolean(r && r.width > 0 && r.height > 0)
}

function textOf(el: Element | null | undefined): string | null {
  if (!el) return null
  const clone = el.cloneNode(true) as Element
  clone.querySelectorAll('script, style, svg').forEach((n) => n.remove())
  const t = (clone.textContent || '').replace(/\s+/g, ' ').trim()
  return t || null
}

function readableMarks(root: Element) {
  root.querySelectorAll('sup').forEach((el) => {
    el.replaceWith(document.createTextNode(`^${el.textContent || ''}`))
  })
  root.querySelectorAll('sub').forEach((el) => {
    el.replaceWith(document.createTextNode(`_${el.textContent || ''}`))
  })
}

function htmlToStructured(html: string): {
  description: string | null
  examples: string[]
  constraints: string[]
} {
  const root = document.createElement('div')
  root.innerHTML = html
  readableMarks(root)
  const examples: string[] = []
  root.querySelectorAll('pre').forEach((pre) => {
    const t = (pre.textContent || '').replace(/\s+$/g, '').replace(/^\n+/, '')
    if (t) examples.push(t)
  })
  const constraints: string[] = []
  const headings = Array.from(root.querySelectorAll('p, strong'))
  for (const h of headings) {
    if (!/^\s*constraints:?\s*$/i.test(h.textContent || '')) continue
    let sib: Element | null = h.closest('p')?.nextElementSibling ?? h.parentElement?.nextElementSibling ?? null
    while (sib && constraints.length === 0) {
      if (sib.matches('ul, ol')) {
        sib.querySelectorAll('li').forEach((li) => {
          const t = textOf(li)
          if (t) constraints.push(t)
        })
        break
      }
      sib = sib.nextElementSibling
    }
  }
  root.querySelectorAll('script, style, svg').forEach((n) => n.remove())
  root.querySelectorAll('pre').forEach((pre) => {
    pre.replaceWith(document.createTextNode(`\n${pre.textContent || ''}\n`))
  })
  const description = (root.textContent || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  return { description: description || null, examples, constraints }
}

type NextQuery = {
  queryKey?: unknown
  state?: { data?: { question?: LcQuestion } }
}

function slugFromQueryKey(key: unknown): string | undefined {
  if (!Array.isArray(key) || key[0] !== 'questionDetail') return undefined
  const vars = key[1]
  if (!vars || typeof vars !== 'object') return undefined
  const slug = (vars as { titleSlug?: unknown }).titleSlug
  return typeof slug === 'string' ? slug.toLowerCase() : undefined
}

function questionFromNextData(slug: string): LcQuestion | null {
  const raw = document.getElementById('__NEXT_DATA__')?.textContent
  if (!raw) return null
  try {
    const data = JSON.parse(raw) as {
      props?: { pageProps?: { dehydratedState?: { queries?: NextQuery[] } } }
    }
    const queries = data.props?.pageProps?.dehydratedState?.queries
    if (!Array.isArray(queries)) return null
    for (const q of queries) {
      const question = q?.state?.data?.question
      if (!question) continue
      const keySlug = slugFromQueryKey(q.queryKey)
      if (question.titleSlug === slug || keySlug === slug) return question
    }
  } catch {
    /* SPA or partial hydrate */
  }
  return null
}

function csrfToken(): string | null {
  const m = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/)
  return m ? decodeURIComponent(m[1]!) : null
}

async function fetchQuestion(slug: string): Promise<LcQuestion | null> {
  if (apiCache.has(slug)) return apiCache.get(slug) ?? null
  try {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      referer: location.href,
    }
    const csrf = csrfToken()
    if (csrf) headers['x-csrftoken'] = csrf
    const res = await fetch('/graphql/', {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify({
        query: `query questionDetail($titleSlug: String!) {
          question(titleSlug: $titleSlug) {
            title
            titleSlug
            questionFrontendId
            difficulty
            content
            topicTags { name slug }
            codeSnippets { lang langSlug code }
            exampleTestcaseList
            metaData
          }
        }`,
        variables: { titleSlug: slug },
      }),
    })
    const json = (await res.json()) as { data?: { question?: LcQuestion } }
    const question = res.ok ? (json.data?.question ?? null) : null
    apiCache.set(slug, question)
    return question
  } catch {
    apiCache.set(slug, null)
    return null
  }
}

function extractTitle(slug: string): string | null {
  const heading = textOf(
    document.querySelector(
      '.text-title-large a[href*="/problems/"], a.no-underline[href*="/problems/"]',
    ),
  )
  if (heading) return heading.replace(/^\d+\.\s*/, '').trim() || heading
  return slug
}

function extractDifficulty(): string | null {
  const pill = document.querySelector(
    '[class*="text-difficulty-easy"], [class*="text-difficulty-medium"], [class*="text-difficulty-hard"]',
  )
  const t = textOf(pill)
  if (t && /easy|medium|hard/i.test(t)) return t
  return null
}

const LANG_FROM_MODE: Record<string, string> = {
  cpp: 'C++',
  c: 'C',
  csharp: 'C#',
  java: 'Java',
  python: 'Python',
  python3: 'Python3',
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  golang: 'Go',
  kotlin: 'Kotlin',
  swift: 'Swift',
  rust: 'Rust',
  ruby: 'Ruby',
  php: 'PHP',
  dart: 'Dart',
  scala: 'Scala',
}

function extractLanguage(): string | null {
  // Language picker is the dialog button in the editor toolbar ("C++"), not "Auto".
  const picker = document.querySelector('#editor button[aria-haspopup="dialog"]')
  const label = textOf(picker)
  if (label && label.length < 24 && !/^auto$/i.test(label)) return label
  const mode = document
    .querySelector('#editor .monaco-editor[data-mode-id], [data-track-load="code_editor"] [data-mode-id]')
    ?.getAttribute('data-mode-id')
  if (!mode) return null
  return LANG_FROM_MODE[mode.toLowerCase()] ?? mode
}

function extractTags(): string[] {
  const tags = Array.from(document.querySelectorAll('a[href^="/tag/"]'))
    .map((a) => textOf(a))
    .filter((t): t is string => Boolean(t && t.length < 40))
  return [...new Set(tags)]
}

function snippetFor(question: LcQuestion | null, language: string | null): string | null {
  const snippets = question?.codeSnippets
  if (!snippets?.length) return null
  if (!language) return snippets[0]?.code ?? null
  const norm = language.toLowerCase().replace(/\+\+/g, 'pp').replace(/#/g, 'sharp').replace(/[^a-z0-9]/g, '')
  const hit = snippets.find((s) => {
    const slug = (s.langSlug || '').toLowerCase()
    const lang = (s.lang || '').toLowerCase().replace(/\+\+/g, 'pp').replace(/#/g, 'sharp').replace(/[^a-z0-9]/g, '')
    return slug === norm || lang === norm || norm.startsWith(slug) || slug.startsWith(norm)
  })
  return hit?.code ?? null
}

function applyQuestion(ctx: ProblemContext, question: LcQuestion) {
  if (question.title) ctx.title = question.title
  if (question.difficulty) ctx.difficulty = question.difficulty
  if (question.topicTags?.length) {
    ctx.tags = question.topicTags.map((t) => t.name).filter((n): n is string => Boolean(n))
  }
  if (question.content) {
    const parsed = htmlToStructured(question.content)
    if (parsed.description) ctx.description_text = parsed.description
    if (parsed.examples.length) ctx.examples = parsed.examples
    if (parsed.constraints.length) ctx.constraints = parsed.constraints
  }
  if (!ctx.examples.length && question.exampleTestcaseList?.length) {
    ctx.examples = question.exampleTestcaseList.map((t, i) => `Example ${i + 1}:\n${t}`)
  }
  ctx.starter_code = snippetFor(question, ctx.language)
  if (question.metaData) ctx.meta_data = question.metaData
}

function extractFromDom(): ProblemContext {
  const ctx = emptyContext('leetcode')
  ctx.url = location.href
  ctx.problem_id = problemIdFromLeetCodeUrl(location.href)
  ctx.title = extractTitle(ctx.problem_id || '')
  ctx.difficulty = extractDifficulty()
  ctx.language = extractLanguage()
  ctx.tags = extractTags()
  ctx.run_output = extractLeetCodeRunOutput()

  const desc = document.querySelector(
    '[data-track-load="description_content"], [data-qd-rendered-description]',
  )
  if (desc) {
    const parsed = htmlToStructured(desc.innerHTML)
    ctx.description_text = parsed.description
    ctx.examples = parsed.examples
    ctx.constraints = parsed.constraints
  }

  const slug = ctx.problem_id
  if (slug) {
    const cached = questionFromNextData(slug)
    if (cached) applyQuestion(ctx, cached)
  }
  applyNextProblem(ctx, extractLeetCodeNext(ctx.url || location.href, ctx.problem_id))
  return ctx
}

function resolveLeetCodeNext(href: string | null, pageUrl: string, currentId: string | null): string | null {
  const absolute = absHref(href, pageUrl)
  if (!absolute || isLeetCodeContestUrl(absolute)) return null
  const slug = parseLeetCodeProblemUrl(absolute)?.slug ?? null
  if (!slug || slug === currentId) return null
  return absolute
}

function extractLeetCodeNext(pageUrl: string, currentId: string | null): NextProblem | null {
  const resolve = (href: string | null) => resolveLeetCodeNext(href, pageUrl, currentId)
  const selectors = [
    'a[aria-label="Next Question"]',
    'a[aria-label="Next"]',
    'a[data-e2e-locator="next-question"]',
    '[data-e2e-locator="next-question"] a',
    'a[aria-label*="Next Question"]',
  ]
  for (const sel of selectors) {
    const url = resolve(hrefOf(document.querySelector(sel)))
    if (url) return { url, title: null }
  }
  return firstNextFromLabeledLinks(resolve)
}

const RESULT_STATUS =
  /\b(accepted|wrong answer|runtime error|compile error|time limit exceeded|memory limit exceeded|output limit exceeded|internal error)\b/i

function preText(el: Element | null | undefined): string | null {
  if (!el) return null
  const t = ((el as HTMLElement).innerText || el.textContent || '')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return t || null
}

function closestPane(el: Element | null | undefined): HTMLElement | null {
  return (el?.closest('.flexlayout__tab') as HTMLElement | null) ?? null
}

function isSubmissionUrl(url = location.href): boolean {
  try {
    return /\/problems\/[^/]+\/submissions(\/|$)/i.test(new URL(url).pathname)
  } catch {
    return false
  }
}

function isSubmissionSelected(): boolean {
  return Boolean(document.getElementById('submission-detail_tab')?.closest('.flexlayout__tab_button--selected'))
}

function isSubmissionPane(pane: HTMLElement): boolean {
  const text = pane.innerText || ''
  return /all submissions|last executed input|\d+\s*\/\s*\d+\s*testcases?\s+passed/i.test(text)
}

function isRunPane(pane: HTMLElement): boolean {
  const text = pane.innerText || ''
  return /contribute a testcase|case \d+/i.test(text) && !isSubmissionPane(pane)
}

function visiblePanes(): HTMLElement[] {
  return Array.from(document.querySelectorAll('.flexlayout__tab')).filter(
    (el): el is HTMLElement => el instanceof HTMLElement && isVisible(el) && el.offsetHeight > 8,
  )
}

function findSubmissionPane(): HTMLElement | null {
  for (const result of Array.from(document.querySelectorAll('[data-e2e-locator="console-result"]'))) {
    const pane = closestPane(result)
    if (pane && isVisible(pane) && isSubmissionPane(pane)) return pane
  }
  return visiblePanes().find(isSubmissionPane) ?? null
}

function findRunPane(): HTMLElement | null {
  const tab = document.getElementById('result_tab')
  const byPath = tab
    ?.closest('.flexlayout__tabset')
    ?.parentElement?.querySelector('.flexlayout__tab[data-layout-path*="ts1"][data-layout-path$="t1"]')
  if (byPath instanceof HTMLElement && isVisible(byPath) && byPath.offsetHeight > 8) return byPath
  for (const result of Array.from(document.querySelectorAll('[data-e2e-locator="console-result"]'))) {
    const pane = closestPane(result)
    if (pane && isVisible(pane) && isRunPane(pane)) return pane
  }
  return visiblePanes().find(isRunPane) ?? null
}

function labeledCards(root: Element): string[] {
  const lines: string[] = []
  for (const label of Array.from(root.querySelectorAll('div'))) {
    const name = (label.textContent || '').replace(/\s+/g, ' ').trim()
    if (!/^[\w.]+\s*=$/.test(name)) continue
    const card = label.closest('.group') ?? label.parentElement
    const value = preText(card?.querySelector('.font-menlo') ?? label.nextElementSibling)
    if (value && !lines.some((l) => l.startsWith(name))) lines.push(`${name} ${value}`)
  }
  return lines
}

function headingBlock(pane: HTMLElement, heading: RegExp): Element | null {
  for (const el of Array.from(pane.querySelectorAll('div, span'))) {
    const t = (el.textContent || '').replace(/\s+/g, ' ').trim()
    if (t.length < 32 && heading.test(t)) return el
  }
  return null
}

function sectionValue(pane: HTMLElement, heading: RegExp): string | null {
  const h = headingBlock(pane, heading)
  if (!h) return null
  const scope =
    h.closest('.flex.flex-col, .space-y-2, .space-y-4') ?? h.parentElement?.parentElement ?? h.parentElement
  if (!scope) return null
  const cards = labeledCards(scope)
  if (cards.length) return cards.join('\n')
  return preText(scope.querySelector('.font-menlo'))
}

function extractErrorBlock(pane: HTMLElement): string | null {
  const blocks = pane.querySelectorAll(
    '.whitespace-pre-wrap.font-menlo, .font-menlo[class*="text-red"], [class*="text-red-60"]',
  )
  for (const el of Array.from(blocks)) {
    const t = preText(el)
    if (t && t.length > 6 && /error|exception|line \d+|traceback|failed/i.test(t)) return t
  }
  return null
}

/** Submission-detail tab: verdict, hidden-test count, traceback, last input. */
function extractSubmissionOutput(): string | null {
  const pane = findSubmissionPane()
  if (!pane) {
    const label = textOf(document.querySelector('#submission-detail_tab .medium, #submission-detail_tab'))
    return label && RESULT_STATUS.test(label) ? label : null
  }
  const status = textOf(pane.querySelector('[data-e2e-locator="console-result"], [data-e2e-locator="submission-result"]'))
  if (!status || !RESULT_STATUS.test(status)) return null

  const parts: string[] = []
  const passed = (pane.innerText || '').match(/(\d+\s*\/\s*\d+)\s*testcases?\s+passed/i)
  parts.push(passed ? `${status} (${passed[1]!.replace(/\s+/g, ' ')} testcases passed)` : status)

  const error = extractErrorBlock(pane)
  if (error) parts.push(error)

  const lastInput = sectionValue(pane, /^last executed input$/i)
  const input = lastInput || sectionValue(pane, /^input$/i) || labeledCards(pane).join('\n')
  if (input) parts.push(`${lastInput ? 'Last Executed Input' : 'Input'}:\n${input}`)

  const output = sectionValue(pane, /^output$/i)
  const expected = sectionValue(pane, /^expected$/i)
  if (output) parts.push(`Output:\n${output}`)
  if (expected) parts.push(`Expected:\n${expected}`)

  return clip(parts.join('\n\n'), RUN_OUTPUT_MAX_CHARS)
}

function extractTestResultOutput(): string | null {
  const pane = findRunPane()
  if (pane) {
    const text = pane.innerText?.trim()
    if (text && RESULT_STATUS.test(text)) return clip(text, RUN_OUTPUT_MAX_CHARS)
  }
  for (const el of Array.from(document.querySelectorAll('[data-e2e-locator="console-result"]'))) {
    if (!isVisible(el)) continue
    const paneOf = closestPane(el)
    if (paneOf && isSubmissionPane(paneOf)) continue
    const text = (el as HTMLElement).innerText?.trim()
    if (text && RESULT_STATUS.test(text)) return clip(text, RUN_OUTPUT_MAX_CHARS)
  }
  return null
}

/**
 * Prefer the Submit / submission-detail card over the local Run panel.
 * Both stay on screen after a submit; Run may still say Accepted.
 */
export function extractLeetCodeRunOutput(): string | null {
  const submission = extractSubmissionOutput()
  const run = extractTestResultOutput()
  if (submission) {
    const failed = !/^\s*accepted\b/i.test(submission)
    if (isSubmissionUrl() || isSubmissionSelected() || failed || !run) return submission
  }
  return run ?? submission
}

export const leetcodeAdapter: SiteAdapter = {
  match(url: string) {
    return /leetcode\.com/i.test(url)
  },
  extract: extractFromDom,
}

export async function extractLeetCodeContext(): Promise<ProblemContext> {
  const ctx = extractFromDom()
  const slug = ctx.problem_id
  if (!slug) return ctx
  const fromNext = questionFromNextData(slug)
  if (fromNext) {
    applyQuestion(ctx, fromNext)
    // The page's own data often leaves metaData out, and the code runner needs it.
    if (!ctx.meta_data) ctx.meta_data = (await fetchQuestion(slug))?.metaData ?? null
    return ctx
  }
  const remote = await fetchQuestion(slug)
  if (remote) applyQuestion(ctx, remote)
  return ctx
}
