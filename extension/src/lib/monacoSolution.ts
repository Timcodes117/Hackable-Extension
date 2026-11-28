/**
 * Pick the Monaco model the student is looking at — not the longest buffer.
 * HackerRank keeps extra models (LSP, snippets) that are often larger than
 * the 5–20 line solution, so "largest model" silently tracks the wrong file.
 */
export function pickSolutionModel<
  M extends { uri?: { toString(): string }; getValue(): string },
>(monaco: {
  editor?: {
    getModels?: () => M[]
    getEditors?: () => { getModel(): M | null; getDomNode?: () => HTMLElement | null }[]
    getFocusedEditor?: () => { getModel(): M | null; getDomNode?: () => HTMLElement | null } | null
  }
}): M | undefined {
  const ed = monaco.editor
  if (!ed?.getModels) return undefined

  const isSolutionWidget = (node: HTMLElement | null | undefined) => {
    if (!node || node.offsetHeight < 24) return false
    return Boolean(
      node.closest('.hr-monaco-base-editor, #editor, [data-track-load="code_editor"]'),
    )
  }

  const focused = ed.getFocusedEditor?.()
  const focusedModel = focused?.getModel()
  if (focusedModel && isSolutionWidget(focused.getDomNode?.() ?? null)) return focusedModel

  for (const editor of ed.getEditors?.() ?? []) {
    const model = editor.getModel()
    if (model && isSolutionWidget(editor.getDomNode?.() ?? null)) return model
  }

  const models = ed.getModels() ?? []
  const uri = document
    .querySelector(
      '.hr-monaco-base-editor .monaco-editor[data-uri], #editor .monaco-editor[data-uri], [data-track-load="code_editor"] .monaco-editor[data-uri]',
    )
    ?.getAttribute('data-uri')
  const byUri = models.find((m) => uri && m.uri?.toString() === uri)
  if (byUri) return byUri

  return models.find((m) => /solution/i.test(m.uri?.toString() ?? '')) ?? models[0]
}
