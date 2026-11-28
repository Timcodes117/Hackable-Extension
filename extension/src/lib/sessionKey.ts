const SESSION_GEMINI = 'sessionGeminiKey'

export async function loadSessionGeminiKey(): Promise<string | null> {
  const data = await chrome.storage.session.get(SESSION_GEMINI)
  const raw = data[SESSION_GEMINI]
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null
}

export async function saveSessionGeminiKey(key: string | null): Promise<void> {
  if (!key?.trim()) {
    await chrome.storage.session.remove(SESSION_GEMINI)
    return
  }
  await chrome.storage.session.set({ [SESSION_GEMINI]: key.trim() })
}
