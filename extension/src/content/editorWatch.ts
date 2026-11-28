/**
 * Runs in the page's MAIN world (see manifest) so it can reach window.monaco.
 * Posts the solution code to the isolated content script whenever it changes.
 *
 * Re-injects after an extension reload: MAIN-world globals survive reload, so a
 * boolean flag would skip attach while the old interval is already dead.
 */
import { pickSolutionModel } from '../lib/monacoSolution'
import { EDITOR_MESSAGE_SOURCE, type EditorSnapshot } from './editorMessages'

type Disposable = { dispose(): void }
type Model = {
  uri?: { toString(): string }
  getValue(): string
  getLanguageId?(): string
  onDidChangeContent(cb: () => void): Disposable
  onWillDispose?(cb: () => void): Disposable
}
type CodeEditor = {
  getModel(): Model | null
  getDomNode?(): HTMLElement | null
}
type Monaco = {
  editor?: {
    getModels(): Model[]
    getEditors?(): CodeEditor[]
    getFocusedEditor?(): CodeEditor | null
    onDidCreateModel?(cb: (m: Model) => void): Disposable
  }
}

const CHANGE_DEBOUNCE_MS = 200
const MONACO_POLL_MS = 400

type WatchState = {
  gen: number
  timer: number | null
  lastSent: string | null
  poll: number | null
  disposables: Disposable[]
}

const root = window as unknown as {
  monaco?: Monaco
  __cmEditorWatch?: WatchState | boolean
}

const prev = root.__cmEditorWatch
if (prev && typeof prev === 'object') {
  if (prev.timer != null) window.clearTimeout(prev.timer)
  if (prev.poll != null) window.clearInterval(prev.poll)
  prev.disposables?.forEach((d) => {
    try {
      d.dispose()
    } catch {
      /* old world */
    }
  })
}

const state: WatchState = {
  gen: (typeof prev === 'object' && prev?.gen != null ? prev.gen : 0) + 1,
  timer: null,
  lastSent: null,
  poll: null,
  disposables: [],
}
root.__cmEditorWatch = state

function emit(monaco: Monaco) {
  state.timer = null
  const model = pickSolutionModel(monaco)
  if (!model) return
  const snapshot: EditorSnapshot = {
    source: EDITOR_MESSAGE_SOURCE,
    type: 'EDITOR_CHANGED',
    code: model.getValue(),
    language: model.getLanguageId?.() ?? null,
  }
  const key = `${snapshot.language}\n${snapshot.code}`
  if (key === state.lastSent) return
  state.lastSent = key
  window.postMessage(snapshot, window.location.origin)
}

function schedule(monaco: Monaco) {
  if (state.timer != null) window.clearTimeout(state.timer)
  state.timer = window.setTimeout(() => emit(monaco), CHANGE_DEBOUNCE_MS)
}

function watch(monaco: Monaco, model: Model) {
  state.disposables.push(model.onDidChangeContent(() => schedule(monaco)))
  if (model.onWillDispose) state.disposables.push(model.onWillDispose(() => schedule(monaco)))
}

function attach(monaco: Monaco) {
  const editor = monaco.editor!
  editor.getModels().forEach((m) => watch(monaco, m))
  if (editor.onDidCreateModel) {
    state.disposables.push(
      editor.onDidCreateModel((m) => {
        watch(monaco, m)
        schedule(monaco)
      }),
    )
  }
  emit(monaco)
}

function tryAttach() {
  if (root.__cmEditorWatch !== state) {
    if (state.poll != null) window.clearInterval(state.poll)
    return true
  }
  if (!root.monaco?.editor?.getModels) return false
  if (state.poll != null) window.clearInterval(state.poll)
  state.poll = null
  attach(root.monaco)
  return true
}

if (!tryAttach()) {
  state.poll = window.setInterval(() => {
    tryAttach()
  }, MONACO_POLL_MS)
}
