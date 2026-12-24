import { unsupportedReason } from './adapters/problemUrl'
import { SHOW_ISLAND } from './content/islandMessages'
import { ensureContentScripts, ensureContentScriptsOnOpenTabs } from './lib/injectContent'
import { rebindOrClearClosedTab } from './lib/sessionTab'
import { isSetupComplete } from './lib/userProfile'

/**
 * Toolbar icon: the island on a problem page, setup anywhere else. The click
 * also gives the extension activeTab, which Share tab needs.
 */
chrome.action.onClicked.addListener((tab) => {
  void (async () => {
    if (tab.id != null && !unsupportedReason(tab.url)) {
      await ensureContentScripts(tab.id, tab.url)
      await chrome.tabs.sendMessage(tab.id, { type: SHOW_ISLAND })
      return
    }
    await chrome.tabs.create({ url: chrome.runtime.getURL('setup.html') })
  })().catch((err) => console.warn('[hackableai] toolbar click', err))
})

async function openSetupIfNeeded() {
  if (await isSetupComplete()) return
  const url = chrome.runtime.getURL('setup.html')
  await chrome.tabs.create({ url })
}

chrome.runtime.onInstalled.addListener(() => {
  console.info('[hackableai] installed')
  void openSetupIfNeeded()
  void ensureContentScriptsOnOpenTabs()
})

chrome.runtime.onStartup.addListener(() => {
  void openSetupIfNeeded()
  void ensureContentScriptsOnOpenTabs()
})

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === 'complete' || info.url) {
    void ensureContentScripts(tabId, tab.url)
  }
})

chrome.tabs.onRemoved.addListener((tabId) => {
  void rebindOrClearClosedTab(tabId)
})
