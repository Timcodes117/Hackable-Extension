import { unsupportedReason } from '../adapters/problemUrl'
import type { ProblemContext } from '../adapters/types'
import { injectContentScripts } from './injectContent'
import { bindSessionTab, problemKeyFromTabUrl, readSession, tabIfOpen } from './sessionTab'

export {
  isHackerRankUrl,
  isLeetCodeUrl,
  isSupportedProblemUrl,
  platformFromUrl,
  problemIdFromUrl,
  unsupportedReason,
} from '../adapters/problemUrl'

export async function getActiveTab(): Promise<chrome.tabs.Tab | null> {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
  return tabs[0] ?? null
}

export type ProblemTabOpts = {
  /** Prefer a tab of this problem when the focused tab is not a problem page. */
  problemKey?: string | null
  /**
   * When true (default), a focused problem tab wins — that is how the session
   * follows you across duplicate tabs. When false, stay on the bound tab so
   * edits and screenshots do not jump to a different problem.
   */
  followActive?: boolean
}

/**
 * Mentored tab for reads / edits / shots.
 * Focused problem tab wins (same session can live in more than one tab).
 * If the side panel stole focus, fall back to the tab bound to this problem.
 */
export async function getProblemTabId(opts: ProblemTabOpts = {}): Promise<number | null> {
  const followActive = opts.followActive !== false
  const want = opts.problemKey ?? null

  if (followActive) {
    const active = await getActiveTab()
    if (active?.id != null && !unsupportedReason(active.url)) {
      const key = problemKeyFromTabUrl(active.url)
      if (key) void bindSessionTab(key, active.id)
      return active.id
    }
  }

  const bound = await readSession()
  if (bound && (!want || bound.problemKey === want)) {
    const tab = await tabIfOpen(bound.tabId)
    if (tab?.id != null && !unsupportedReason(tab.url)) {
      if (!want || problemKeyFromTabUrl(tab.url) === want) return tab.id
    }
  }

  const tabs = await chrome.tabs.query({ currentWindow: true })
  if (want) {
    const match = tabs.find((tab) => tab.id != null && problemKeyFromTabUrl(tab.url) === want)
    if (match?.id != null) {
      void bindSessionTab(want, match.id)
      return match.id
    }
  }

  // Asked for a specific problem and it isn't open: say so rather than send
  // the mentor's code or a screenshot to some other problem.
  if (want) return null

  const hit = tabs.find((tab) => tab.id != null && !unsupportedReason(tab.url))
  if (hit?.id != null) {
    const key = problemKeyFromTabUrl(hit.url)
    if (key) void bindSessionTab(key, hit.id)
  }
  return hit?.id ?? null
}

/** @deprecated use getProblemTabId */
export const getHackerRankTabId = getProblemTabId

type MainWorldEditor = { code: string | null; language: string | null }

/** Read Monaco from the page MAIN world (isolated content scripts cannot see it). */
export async function readEditorMainWorld(tabId: number): Promise<MainWorldEditor> {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: (): MainWorldEditor => {
        type Model = {
          uri?: { toString(): string }
          getValue(): string
          getLanguageId?(): string
        }
        type CodeEditor = {
          getModel(): Model | null
          getDomNode?(): HTMLElement | null
        }
        const monaco = (
          window as unknown as {
            monaco?: {
              editor?: {
                getModels?: () => Model[]
                getEditors?: () => CodeEditor[]
                getFocusedEditor?: () => CodeEditor | null
              }
            }
          }
        ).monaco
        if (!monaco?.editor?.getModels) return { code: null, language: null }
        const root = '.hr-monaco-base-editor, #editor, [data-track-load="code_editor"]'
        const isSolutionWidget = (node: HTMLElement | null | undefined) =>
          Boolean(node && node.offsetHeight >= 24 && node.closest(root))
        const focused = monaco.editor.getFocusedEditor?.()
        const visible =
          (focused && isSolutionWidget(focused.getDomNode?.() ?? null) ? focused.getModel() : null) ??
          monaco.editor.getEditors?.().find((e) => isSolutionWidget(e.getDomNode?.() ?? null))?.getModel() ??
          null
        const uri = document.querySelector(`${root} .monaco-editor[data-uri]`)?.getAttribute('data-uri')
        const models = monaco.editor.getModels() ?? []
        const model =
          visible ??
          models.find((m) => uri && m.uri?.toString() === uri) ??
          models.find((m) => /solution/i.test(m.uri?.toString() ?? '')) ??
          models[0]
        const value = model?.getValue()
        return value?.trim()
          ? { code: value, language: model?.getLanguageId?.() ?? null }
          : { code: null, language: null }
      },
    })
    return results[0]?.result ?? { code: null, language: null }
  } catch {
    return { code: null, language: null }
  }
}

async function requestContext(tabId: number): Promise<ProblemContext> {
  const response = await chrome.tabs.sendMessage(tabId, { type: 'EXTRACT_CONTEXT' })
  if (!response?.ok || !response.context) {
    throw new Error(response?.error || 'Failed to extract problem context')
  }
  return response.context as ProblemContext
}

async function extractOnce(tabId: number): Promise<ProblemContext> {
  let ctx: ProblemContext
  try {
    ctx = await requestContext(tabId)
  } catch {
    await injectContentScripts(tabId)
    ctx = await requestContext(tabId)
  }
  const editor = await readEditorMainWorld(tabId)
  if (editor.code) ctx.current_code = editor.code
  if (!ctx.language && editor.language) ctx.language = editor.language
  return ctx
}

function looksLoaded(ctx: ProblemContext): boolean {
  const desc = (ctx.description_text || '').trim()
  return Boolean(ctx.title?.trim()) && (desc.length >= 40 || ctx.examples.length > 0)
}

/**
 * Read the problem from the active HackerRank or LeetCode tab. With
 * `waitForContent`, retry while the SPA is still hydrating.
 */
export async function extractContext(
  options: {
    waitForContent?: boolean
    attempts?: number
    delayMs?: number
    problemKey?: string | null
    followActive?: boolean
  } = {},
): Promise<ProblemContext> {
  const tabId = await getProblemTabId({
    problemKey: options.problemKey,
    followActive: options.followActive,
  })
  if (tabId == null) {
    const active = await getActiveTab()
    throw new Error(unsupportedReason(active?.url) || 'Open a problem page first')
  }

  const attempts = options.waitForContent ? (options.attempts ?? 8) : 1
  const delayMs = options.delayMs ?? 450
  let last: ProblemContext | null = null
  let lastErr: unknown = null
  for (let i = 0; i < attempts; i++) {
    try {
      last = await extractOnce(tabId)
      if (looksLoaded(last)) return last
    } catch (err) {
      lastErr = err
    }
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, delayMs))
  }
  if (last) return last
  throw lastErr instanceof Error ? lastErr : new Error('Could not read problem from the page')
}
