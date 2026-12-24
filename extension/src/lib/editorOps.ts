/** Apply mentor edits inside the page Monaco editor (MAIN world). */

export type EditorEdit =
  | {
      action: 'insert_comment' | 'insert_pseudocode'
      call_id: string
      after_line: number
      anchor_text: string
      lines: string[]
      kind?: string
    }
  | {
      action: 'write_code'
      call_id: string
      after_line: number
      anchor_text: string
      code: string
      summary: string
      replace_start_line?: number
      replace_end_line?: number
    }
  | { action: 'clear_mentor_comments'; call_id: string }
  | { action: 'request_screenshot'; call_id: string; reason: string }

export type EditResult = {
  ok: boolean
  error?: string
  inserted_at_line?: number
  lines_inserted?: number
  removed_lines?: number
}

/** Prefix used on every mentor-inserted comment so they can be removed later. */
export const MENTOR_TAG = 'Mentor:'

export function commentPrefix(language: string | null | undefined): string {
  const lang = (language || '').toLowerCase()
  if (/python|ruby|perl|bash|shell|\br\b|julia|elixir|powershell/.test(lang)) return '#'
  if (/sql|haskell|lua|ada/.test(lang)) return '--'
  return '//'
}

type PageEdit = {
  mode: 'insert' | 'clear'
  afterLine: number
  anchorText: string
  text: string
  replaceStart?: number
  replaceEnd?: number
  clearPattern?: string
}

/** Runs in the page. Must be self-contained (serialized by chrome.scripting). */
function applyInPage(edit: PageEdit): EditResult {
  type Model = {
    uri?: { toString(): string }
    getValue(): string
    getLineCount(): number
    getLineContent(n: number): string
    getLineMaxColumn(n: number): number
    pushEditOperations(a: unknown[], ops: unknown[], f: () => null): void
  }
  type Editor = {
    getModel(): Model | null
    getDomNode?(): HTMLElement | null
    executeEdits(src: string, ops: unknown[]): boolean
    pushUndoStop(): void
    revealLineInCenterIfOutsideViewport?(n: number): void
  }
  const monaco = (window as unknown as {
    monaco?: {
      Range: new (a: number, b: number, c: number, d: number) => unknown
      editor: {
        getModels(): Model[]
        getEditors?(): Editor[]
        getFocusedEditor?(): Editor | null
      }
    }
  }).monaco
  if (!monaco?.editor) return { ok: false, error: 'Editor not found on this page.' }

  const root = '.hr-monaco-base-editor, #editor, [data-track-load="code_editor"]'
  const isSolutionWidget = (node: HTMLElement | null | undefined) =>
    Boolean(node && node.offsetHeight >= 24 && node.closest(root))
  const focused = monaco.editor.getFocusedEditor?.()
  const visible =
    (focused && isSolutionWidget(focused.getDomNode?.() ?? null) ? focused.getModel() : null) ??
    monaco.editor.getEditors?.().find((e) => isSolutionWidget(e.getDomNode?.() ?? null))?.getModel() ??
    null
  const solutionUri = document.querySelector(`${root} .monaco-editor[data-uri]`)?.getAttribute('data-uri')
  const models = monaco.editor.getModels()
  const model =
    visible ??
    models.find((m) => solutionUri && m.uri?.toString() === solutionUri) ??
    models.find((m) => /solution/i.test(m.uri?.toString() ?? '')) ??
    models[0]
  if (!model) return { ok: false, error: 'Editor has no content model.' }
  const editor = monaco.editor.getEditors?.().find((e) => e.getModel() === model) ?? focused ?? null

  const apply = (ops: { range: unknown; text: string }[]) => {
    if (editor) {
      editor.pushUndoStop()
      editor.executeEdits('hackableai', ops)
      editor.pushUndoStop()
    } else {
      model.pushEditOperations([], ops, () => null)
    }
  }

  const total = model.getLineCount()
  const fullRange = () => new monaco.Range(1, 1, total, model.getLineMaxColumn(total))

  if (edit.mode === 'clear') {
    const re = new RegExp(edit.clearPattern || '$^')
    const lines = model.getValue().split('\n')
    const kept = lines.filter((l) => !re.test(l))
    const removed = lines.length - kept.length
    if (removed) apply([{ range: fullRange(), text: kept.join('\n') }])
    return { ok: true, removed_lines: removed }
  }

  const indentOf = (n: number) => (n >= 1 ? (model.getLineContent(n).match(/^\s*/)?.[0] ?? '') : '')
  const indentBody = (pad: string) =>
    edit.text
      .split('\n')
      .map((l) => (l ? pad + l : l))
      .join('\n')

  let line = Math.max(0, Math.min(edit.afterLine, total))
  const anchor = edit.anchorText.trim()
  if (anchor && (line < 1 || model.getLineContent(line).trim() !== anchor)) {
    let best = -1
    for (let n = 1; n <= total; n++) {
      if (model.getLineContent(n).trim() !== anchor) continue
      if (best < 0 || Math.abs(n - line) < Math.abs(best - line)) best = n
    }
    if (best > 0) line = best
  }

  if (edit.replaceStart && edit.replaceEnd) {
    const start = Math.max(1, Math.min(edit.replaceStart, total))
    const end = Math.max(start, Math.min(edit.replaceEnd, total))
    const body = indentBody(indentOf(start))
    apply([{ range: new monaco.Range(start, 1, end, model.getLineMaxColumn(end)), text: body }])
    editor?.revealLineInCenterIfOutsideViewport?.(start)
    return { ok: true, inserted_at_line: start, lines_inserted: body.split('\n').length }
  }

  const indent = indentOf(line)
  // Indent one level deeper after a block opener (":" or "{").
  const opener = line >= 1 && /[:{]\s*$/.test(model.getLineContent(line))
  const pad = opener ? indent + (indent.includes('\t') ? '\t' : '    ') : indent
  const body = indentBody(pad)

  let range: unknown
  let text: string
  if (line >= total && total >= 1) {
    const col = model.getLineMaxColumn(total)
    range = new monaco.Range(total, col, total, col)
    text = '\n' + body
  } else {
    range = new monaco.Range(line + 1, 1, line + 1, 1)
    text = body + '\n'
  }
  apply([{ range, text }])
  editor?.revealLineInCenterIfOutsideViewport?.(line + 1)
  return { ok: true, inserted_at_line: line + 1, lines_inserted: body.split('\n').length }
}

async function runInPage(tabId: number, edit: PageEdit): Promise<EditResult> {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: applyInPage,
      args: [edit],
    })
    return (res?.result as EditResult) ?? { ok: false, error: 'No result from page.' }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function escapeRegExp(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function mentorCommentPattern(): string {
  return `^\\s*(#|//|--)\\s*${escapeRegExp(MENTOR_TAG)}`
}

export async function applyEditorEdit(
  tabId: number,
  edit: EditorEdit,
  language: string | null | undefined,
): Promise<EditResult> {
  if (edit.action === 'request_screenshot') {
    return { ok: false, error: 'Screenshots are handled in the island.' }
  }

  if (edit.action === 'clear_mentor_comments') {
    return runInPage(tabId, {
      mode: 'clear',
      afterLine: 0,
      anchorText: '',
      text: '',
      clearPattern: mentorCommentPattern(),
    })
  }

  if (edit.action === 'write_code') {
    return runInPage(tabId, {
      mode: 'insert',
      afterLine: edit.after_line,
      anchorText: edit.anchor_text,
      text: edit.code,
      replaceStart: edit.replace_start_line,
      replaceEnd: edit.replace_end_line,
    })
  }

  const prefix = commentPrefix(language)
  const text = edit.lines.map((l) => `${prefix} ${MENTOR_TAG} ${l}`).join('\n')
  return runInPage(tabId, {
    mode: 'insert',
    afterLine: edit.after_line,
    anchorText: edit.anchor_text,
    text,
  })
}
