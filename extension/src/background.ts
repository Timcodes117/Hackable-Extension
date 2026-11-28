import { ensureContentScripts, ensureContentScriptsOnOpenTabs } from './lib/injectContent'
import { rebindOrClearClosedTab } from './lib/sessionTab'
import { isSetupComplete } from './lib/userProfile'

chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((err) => console.warn('sidePanel behavior', err))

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
