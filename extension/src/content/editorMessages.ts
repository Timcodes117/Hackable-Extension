/** Shared between the MAIN-world editor watcher and the isolated content script. */
export const EDITOR_MESSAGE_SOURCE = 'hackableai-editor'

export type EditorSnapshot = {
  source: typeof EDITOR_MESSAGE_SOURCE
  type: 'EDITOR_CHANGED'
  code: string
  language: string | null
}

/** Runtime message the content script relays to the side panel. */
export type EditorChangedMessage = {
  type: 'EDITOR_CHANGED'
  code: string
  language: string | null
  pageUrl?: string
}
