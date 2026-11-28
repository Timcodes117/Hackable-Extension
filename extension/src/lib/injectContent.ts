import { unsupportedReason } from '../adapters/problemUrl'

export async function injectContentScripts(tabId: number): Promise<void> {
  await Promise.all([
    chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] }),
    chrome.scripting.executeScript({ target: { tabId }, files: ['editorWatch.js'], world: 'MAIN' }),
  ])
}

/** Put the Mentor trigger on a problem tab without opening the side panel. */
export async function ensureContentScripts(tabId: number, url?: string): Promise<void> {
  if (!url || unsupportedReason(url)) return
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'PING' })
  } catch {
    await injectContentScripts(tabId)
  }
}

export async function ensureContentScriptsOnOpenTabs(): Promise<void> {
  const tabs = await chrome.tabs.query({
    url: [
      'https://leetcode.com/*',
      'https://www.leetcode.com/*',
      'https://www.hackerrank.com/*',
      'https://hackerrank.com/*',
    ],
  })
  await Promise.all(tabs.map((tab) => (tab.id != null ? ensureContentScripts(tab.id, tab.url) : undefined)))
}
