import { extractHackerRankContext, extractRunOutput } from '../adapters/hackerrank'
import type { ProblemContext } from '../adapters/types'
import {
  EDITOR_MESSAGE_SOURCE,
  type EditorChangedMessage,
  type EditorSnapshot,
} from './editorMessages'

type RequestMessage = { type: 'EXTRACT_CONTEXT' } | { type: 'PING' }

const RUN_WATCH_DEBOUNCE_MS = 700
// Busy pages mutate constantly; don't let the debounce postpone a read forever.
const RUN_WATCH_MAX_WAIT_MS = 2500

// The extension may re-inject this script after an extension reload; set up once.
const state = window as unknown as { __cmContentReady?: boolean }

if (!state.__cmContentReady) {
  state.__cmContentReady = true

  chrome.runtime.onMessage.addListener((message: RequestMessage, _sender, sendResponse) => {
    if (message?.type === 'PING') {
      sendResponse({ ok: true, url: location.href })
      return false
    }
    if (message?.type === 'EXTRACT_CONTEXT') {
      extractHackerRankContext()
        .then((context: ProblemContext) => sendResponse({ ok: true, context }))
        .catch((err: unknown) =>
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }),
        )
      // Keep the channel open for the async response.
      return true
    }
    return false
  })

  // Relay editor snapshots from the MAIN-world watcher to the island.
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

  let lastRunOutput: string | null = extractRunOutput()
  let debounceTimer: number | null = null
  let firstPending: number | null = null

  const checkRunOutput = () => {
    debounceTimer = null
    firstPending = null
    const output = extractRunOutput()
    if (!output || output === lastRunOutput) return
    lastRunOutput = output
    chrome.runtime.sendMessage({ type: 'RUN_OUTPUT_CHANGED' }).catch(() => undefined)
  }

  new MutationObserver((mutations) => {
    // Typing in Monaco mutates the DOM constantly; the editor watcher covers it.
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
