import { platformFromUrl, problemIdFromUrl, unsupportedReason } from '../adapters/problemUrl'

const STORAGE_KEY = 'mentorSession'

export const SESSION_YIELD = 'SESSION_YIELD'

export type SessionState = {
  problemKey: string
  tabId: number
  ownerId: string | null
  live: boolean
}

export type SessionYieldMessage = {
  type: typeof SESSION_YIELD
  ownerId: string
  problemKey: string
}

export function problemKeyFromTabUrl(url: string | undefined): string | null {
  if (!url || unsupportedReason(url)) return null
  const id = problemIdFromUrl(url)
  if (!id) return null
  return `${platformFromUrl(url)}:${id}`
}

export async function readSession(): Promise<SessionState | null> {
  const data = await chrome.storage.session.get(STORAGE_KEY)
  const raw = data[STORAGE_KEY] as SessionState | undefined
  return raw?.problemKey && typeof raw.tabId === 'number' ? raw : null
}

async function writeSession(state: SessionState | null): Promise<void> {
  if (!state) await chrome.storage.session.remove(STORAGE_KEY)
  else await chrome.storage.session.set({ [STORAGE_KEY]: state })
}

export async function tabIfOpen(tabId: number): Promise<chrome.tabs.Tab | null> {
  try {
    return await chrome.tabs.get(tabId)
  } catch {
    return null
  }
}

/** Remember which tab this problem's editor / shots should use. Keeps a live owner. */
export async function bindSessionTab(problemKey: string, tabId: number): Promise<void> {
  const cur = await readSession()
  if (cur?.problemKey === problemKey && cur.tabId === tabId) return
  await writeSession({
    problemKey,
    tabId,
    ownerId: cur?.problemKey === problemKey ? cur.ownerId : null,
    live: cur?.problemKey === problemKey ? cur.live : false,
  })
}

/** One Live connection at a time. A second Start takes over and tells the old UI to stop. */
export async function claimLiveSession(
  problemKey: string,
  tabId: number,
  ownerId: string,
): Promise<{ tookOver: boolean }> {
  const cur = await readSession()
  const tookOver = Boolean(cur?.live && cur.ownerId && cur.ownerId !== ownerId)
  if (tookOver && cur?.ownerId) {
    const msg: SessionYieldMessage = {
      type: SESSION_YIELD,
      ownerId: cur.ownerId,
      problemKey: cur.problemKey,
    }
    void chrome.runtime.sendMessage(msg).catch(() => undefined)
  }
  await writeSession({ problemKey, tabId, ownerId, live: true })
  return { tookOver }
}

export async function releaseLiveSession(ownerId: string): Promise<void> {
  const cur = await readSession()
  if (!cur || cur.ownerId !== ownerId) return
  await writeSession({ ...cur, ownerId: null, live: false })
}

/** If the bound tab closed, follow another tab of the same problem or drop the lock. */
export async function rebindOrClearClosedTab(tabId: number): Promise<void> {
  const cur = await readSession()
  if (cur?.tabId !== tabId) return
  const tabs = await chrome.tabs.query({})
  const next = tabs.find((tab) => tab.id != null && problemKeyFromTabUrl(tab.url) === cur.problemKey)
  if (next?.id != null) {
    await writeSession({ ...cur, tabId: next.id })
    return
  }
  await writeSession(null)
}
