import { injectMentorIsland } from './islandHost'
import { extractHackerRankContext, extractRunOutput as extractHackerRankRunOutput } from '../adapters/hackerrank'
import { extractLeetCodeContext, extractLeetCodeRunOutput } from '../adapters/leetcode'
import type { ProblemContext } from '../adapters/types'
import {
  EDITOR_MESSAGE_SOURCE,
  type EditorChangedMessage,
  type EditorSnapshot,
} from './editorMessages'

type RequestMessage = { type: 'EXTRACT_CONTEXT' } | { type: 'PING' }

const RUN_WATCH_DEBOUNCE_MS = 700
const RUN_WATCH_MAX_WAIT_MS = 2500

const state = window as unknown as { __cmContentReady?: boolean }

function isLeetCodePage(): boolean {
  return /leetcode\.com$/i.test(location.hostname)
}

async function extractContext(): Promise<ProblemContext> {
  const ctx = await (isLeetCodePage() ? extractLeetCodeContext() : extractHackerRankContext())
  runWatch.see(ctx.run_output)
  ctx.run_at = runWatch.at
  return ctx
}

function extractRunOutput(): string | null {
  return isLeetCodePage() ? extractLeetCodeRunOutput() : extractHackerRankRunOutput()
}

/**
 * Decides when the results panel shows a *new* result. Different text always is.
 * The same text is new only if Run or Submit was pressed and the panel cleared in
 * between: a second failure on the same input reads exactly like the first, but
 * so does switching to another tab of the panel and back.
 */
const runWatch = {
  last: null as string | null,
  at: null as number | null,
  requested: false,
  cleared: false,
  see(output: string | null) {
    if (!output) {
      this.cleared = this.requested
      return
    }
    if (output === this.last && !(this.requested && this.cleared)) return
    this.last = output
    this.at = Date.now()
    this.requested = this.cleared = false
  },
}

function watchRunButtons() {
  const requested = () => {
    runWatch.requested = true
    runWatch.cleared = false
  }
  document.addEventListener(
    'click',
    (e) => {
      const label = (e.target as Element | null)?.closest?.('button')?.textContent?.trim() ?? ''
      if (/^(run|submit)( code)?$/i.test(label)) requested()
    },
    true,
  )
  // LeetCode: Ctrl/Cmd + ' runs, Ctrl/Cmd + Enter submits.
  document.addEventListener(
    'keydown',
    (e) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === 'Enter' || e.key === "'")) requested()
    },
    true,
  )
}

if (!state.__cmContentReady) {
  state.__cmContentReady = true

  chrome.runtime.onMessage.addListener((message: RequestMessage, _sender, sendResponse) => {
    if (message?.type === 'PING') {
      sendResponse({ ok: true, url: location.href })
      return false
    }
    if (message?.type === 'EXTRACT_CONTEXT') {
      extractContext()
        .then((context: ProblemContext) => sendResponse({ ok: true, context }))
        .catch((err: unknown) =>
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }),
        )
      return true
    }
    return false
  })

  window.addEventListener('message', (event: MessageEvent<EditorSnapshot>) => {
    const data = event.data
    if (event.source !== window || data?.source !== EDITOR_MESSAGE_SOURCE) return
    const msg: EditorChangedMessage = {
      type: 'EDITOR_CHANGED',
      code: data.code,
      language: data.language,
      pageUrl: location.href,
    }
    chrome.runtime.sendMessage(msg).catch(() => undefined)
  })

  // Whatever is on the page before we start is old news.
  runWatch.last = extractRunOutput()
  watchRunButtons()
  let sentRunAt: number | null = null
  let debounceTimer: number | null = null
  let firstPending: number | null = null

  const checkRunOutput = () => {
    debounceTimer = null
    firstPending = null
    runWatch.see(extractRunOutput())
    if (runWatch.at === sentRunAt) return
    sentRunAt = runWatch.at
    chrome.runtime.sendMessage({ type: 'RUN_OUTPUT_CHANGED' }).catch(() => undefined)
  }

  injectMentorIsland()

  new MutationObserver((mutations) => {
    const relevant = mutations.some((m) => {
      const el = m.target instanceof Element ? m.target : m.target.parentElement
      return !el?.closest('.monaco-editor')
    })
    if (!relevant) return
    const now = Date.now()
    firstPending ??= now
    if (debounceTimer != null) window.clearTimeout(debounceTimer)
    const wait = Math.min(RUN_WATCH_DEBOUNCE_MS, firstPending + RUN_WATCH_MAX_WAIT_MS - now)
    debounceTimer = window.setTimeout(checkRunOutput, Math.max(0, wait))
  }).observe(document.body, { childList: true, subtree: true, characterData: true })
}
