import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { ProblemContext } from '../adapters/types'
import type { EditorChangedMessage } from '../content/editorMessages'
import { Mic, PcmPlayer } from '../lib/audio'
import { platformFromUrl, problemIdFromUrl } from '../adapters/problemUrl'
import {
  clearChat,
  loadChat,
  problemKeyFromContext,
  saveChat,
  saveChatSoon,
} from '../lib/chatStore'
import {
  buildSessionCard,
  cardForMentor,
  cardHasMemory,
  clearCard,
  loadCard,
  saveCard,
  saveCardSoon,
} from '../lib/sessionCard'
import { applyEditorEdit, type EditResult, type EditorEdit } from '../lib/editorOps'
import { looksSolved } from '../lib/runStatus'
import { GATEWAY_TOKEN, WS_URL, formatTimeLeft } from '../lib/appConfig'
import { captureProblemTab } from '../lib/captureTab'
import {
  bindSessionTab,
  claimLiveSession,
  problemKeyFromTabUrl,
  releaseLiveSession,
  SESSION_YIELD,
  type SessionYieldMessage,
} from '../lib/sessionTab'
import { SignInRequiredError, getMentorAuth } from '../lib/googleAuth'
import {
  CLOSE_AUTH,
  CLOSE_LIMIT,
  CLOSE_REPLACED,
  MentorSocket,
  learnerToWire,
  type SessionHandoff,
} from '../lib/mentorSocket'
import { loadSessionGeminiKey } from '../lib/sessionKey'
import {
  extractContext,
  getProblemTabId,
  isSupportedProblemUrl,
  readEditorMainWorld,
} from '../lib/tabContext'
import { learnerFromProfile, loadProfile, type LearnerProfile } from '../lib/userProfile'
import { IslandChrome } from './IslandChrome'

type ChatItem = {
  id: string
  role: 'mentor' | 'you' | 'system'
  text: string
  image?: string
}

type PageMessage = EditorChangedMessage | { type: 'RUN_OUTPUT_CHANGED' }

/** Live ASR often sends word pieces with no leading space. */
const MAX_RECONNECTS = 3

function joinMentorText(prev: string, next: string): string {
  if (!next) return prev
  if (!prev) return spaceSpoken(next)
  if (next.startsWith(prev)) return spaceSpoken(next)
  if (prev.endsWith(next)) return spaceSpoken(prev)
  const left = prev.slice(-1)
  const right = next[0]
  const glued =
    Boolean(left && right) &&
    !/\s/.test(left) &&
    !/\s/.test(right) &&
    !/[.,!?;:)\]}'"]/.test(right) &&
    !/[-($["'/]/.test(left)
  return spaceSpoken(glued ? `${prev} ${next}` : prev + next)
}

function spaceSpoken(text: string): string {
  return text.replace(/([,.;:!?])(?=[A-Za-z])/g, '$1 ')
}

// A pause this long in streamed mentor text ends the current chat bubble.
const TURN_IDLE_MS = 1600
/** Input ASR went quiet — user stopped talking. */
const HEAR_IDLE_MS = 1400
// Tab navigation fires several onUpdated events; reload the problem once.
const TAB_RELOAD_DEBOUNCE_MS = 400

/**
 * Context flow:
 * - the problem is read when the island opens and whenever the active tab
 *   switches or navigates; a different problem swaps in its own saved chat and
 *   restarts the backend mentor (see switchProblem);
 * - the same problem in another tab keeps this chat and Live session; the
 *   bound tab follows focus (or the tab you type in) so edits and shots land
 *   there. A second Start takes over Live instead of opening another session;
 * - the editor watcher in the page reports every code change, which is merged
 *   into the current context and pushed to the backend;
 * - the content script reports new Run Code / Submit results, which triggers a
 *   full re-read. Audio chunks never carry context.
 */
function App() {
  const [status, setStatus] = useState('Idle')
  const [connected, setConnected] = useState(false)
  const [context, setContext] = useState<ProblemContext | null>(null)
  const [messages, setMessages] = useState<ChatItem[]>([])
  /** Something the student must see now; shown in place of the mentor's last line. */
  const [notice, setNotice] = useState<string | null>(null)
  const [micBlocked, setMicBlocked] = useState(false)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [listening, setListening] = useState(false)
  const [hearing, setHearing] = useState(false)
  const [autoListen, setAutoListen] = useState(true)
  const [userName, setUserName] = useState<string | null>(null)
  const [modelName, setModelName] = useState<string | null>(null)
  const [timeLeft, setTimeLeft] = useState<string | null>(null)
  const [pendingCode, setPendingCode] = useState<Extract<EditorEdit, { action: 'write_code' }> | null>(null)
  const [pendingShot, setPendingShot] = useState<{ call_id: string; reason: string } | null>(null)
  /** ask = approve each mentor request; session = mentor may capture until Stop. */
  const [shotPolicy, setShotPolicy] = useState<'ask' | 'session'>('ask')
  const [allowShotsOnStart, setAllowShotsOnStart] = useState(false)
  const shotPolicyRef = useRef<'ask' | 'session'>('ask')

  const socketRef = useRef<MentorSocket | null>(null)
  const contextRef = useRef<ProblemContext | null>(null)
  const micRef = useRef(new Mic())
  const playerRef = useRef(new PcmPlayer(24000))
  const autoListenRef = useRef(true)
  const mentorStreamingRef = useRef(false)
  const streamIdleTimerRef = useRef<number | null>(null)
  const hearingTimerRef = useRef<number | null>(null)
  // Problem the shown chat belongs to, and a mirror of it for async handlers.
  const chatKeyRef = useRef<string | null>(null)
  const messagesRef = useRef<ChatItem[]>([])
  // Don't persist until this problem's stored chat has been loaded — otherwise a
  // "Welcome back" greeting can overwrite the real history on remount.
  const chatHydratedRef = useRef(false)
  const monacoLangRef = useRef<string | null>(null)
  const learnerRef = useRef<LearnerProfile | null>(null)
  const startingRef = useRef(false)
  // Counts session.start attempts, so a slow one never lands after a newer one.
  const startSeqRef = useRef(0)
  /** Sign-in failed: the next Start opens the sign-in page instead. */
  const needsSignInRef = useRef(false)
  // Auto-reconnect after a network drop (not after the server ends the session).
  const reconnectRef = useRef<{ attempts: number; timer: number | null }>({ attempts: 0, timer: null })
  const startSessionRef = useRef<(() => Promise<void>) | null>(null)
  const ownerIdRef = useRef(
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `owner-${Date.now()}-${Math.random()}`,
  )

  const clearStreamIdleTimer = useCallback(() => {
    if (streamIdleTimerRef.current != null) {
      window.clearTimeout(streamIdleTimerRef.current)
      streamIdleTimerRef.current = null
    }
  }, [])

  const clearHearing = useCallback(() => {
    if (hearingTimerRef.current != null) {
      window.clearTimeout(hearingTimerRef.current)
      hearingTimerRef.current = null
    }
    setHearing(false)
  }, [])

  const markHearing = useCallback(() => {
    setHearing(true)
    if (hearingTimerRef.current != null) window.clearTimeout(hearingTimerRef.current)
    hearingTimerRef.current = window.setTimeout(() => {
      hearingTimerRef.current = null
      setHearing(false)
    }, HEAR_IDLE_MS)
  }, [])

  const endMentorStream = useCallback(() => {
    mentorStreamingRef.current = false
    clearStreamIdleTimer()
  }, [clearStreamIdleTimer])

  const push = useCallback(
    (role: ChatItem['role'], text: string) => {
      endMentorStream()
      setMessages((prev) => [...prev, { id: `${Date.now()}-${Math.random()}`, role, text }])
    },
    [endMentorStream],
  )

  /** System line in the chat that the island also shows right away. */
  const notify = useCallback(
    (text: string) => {
      push('system', text)
      setNotice(text)
      setStatus(text)
    },
    [push],
  )

  /** Typewriter into the open mentor bubble; idle/end opens a new one next time. */
  const appendMentor = useCallback(
    (text: string) => {
      if (!text) return
      setNotice(null)
      setMessages((prev) => {
        const last = prev[prev.length - 1]
        if (last?.role === 'mentor' && mentorStreamingRef.current) {
          const next = [...prev]
          next[next.length - 1] = { ...last, text: joinMentorText(last.text, text) }
          return next
        }
        mentorStreamingRef.current = true
        return [...prev, { id: `${Date.now()}-${Math.random()}`, role: 'mentor', text: joinMentorText('', text) }]
      })
      setBusy(false)
      clearStreamIdleTimer()
      streamIdleTimerRef.current = window.setTimeout(() => {
        mentorStreamingRef.current = false
        streamIdleTimerRef.current = null
      }, TURN_IDLE_MS)
    },
    [clearStreamIdleTimer],
  )

  /** Same-problem update: state, ref, and the backend's live context. */
  const publishContext = useCallback((ctx: ProblemContext) => {
    contextRef.current = ctx
    setContext(ctx)
    socketRef.current?.send({ type: 'context.update', context: ctx })
    const key = chatKeyRef.current
    if (chatHydratedRef.current && key) {
      saveCardSoon(
        key,
        ctx,
        messagesRef.current.map(({ image: _image, ...item }) => item),
      )
    }
  }, [])

  const flushEditor = useCallback(async () => {
    const tabId = await getProblemTabId({ problemKey: chatKeyRef.current, followActive: false })
    if (tabId == null) return
    const editor = await readEditorMainWorld(tabId)
    const current = contextRef.current
    if (!editor.code || !current) return
    if (editor.code === current.current_code) return
    publishContext({
      ...current,
      current_code: editor.code,
      language: current.language || editor.language,
    })
  }, [publishContext])

  /** A start that failed on our side: say why and leave Start usable. */
  const failSession = useCallback(
    (err: unknown) => {
      startingRef.current = false
      void releaseLiveSession(ownerIdRef.current)
      micRef.current.stop()
      playerRef.current.stop()
      socketRef.current?.close()
      socketRef.current = null
      setConnected(false)
      setListening(false)
      clearHearing()
      setTimeLeft(null)
      setBusy(false)
      if (err instanceof SignInRequiredError) needsSignInRef.current = true
      notify(err instanceof Error ? err.message : String(err))
    },
    [clearHearing, notify],
  )

  /** (Re)start the backend mentor for the current problem, optionally with its past chat. */
  const startMentorFor = useCallback((ctx: ProblemContext, prior: ChatItem[], handoff?: SessionHandoff) => {
    const socket = socketRef.current
    if (!socket?.connected) return
    playerRef.current.flush()
    // Editor changes made from here on belong to the new start, not the old mentor.
    socket.holdContext()
    const seq = ++startSeqRef.current
    const start = async () => {
      const [auth, apiKey] = await Promise.all([getMentorAuth(), loadSessionGeminiKey()])
      let card = buildSessionCard(ctx, prior)
      const key = problemKeyFromContext(ctx)
      if (!cardHasMemory(card) && key) {
        const stored = await loadCard(key)
        if (stored) card = stored
      }
      card = cardForMentor(card, ctx.current_code)
      if (seq !== startSeqRef.current) return
      socket.send({
        type: 'session.start',
        context: ctx,
        history: card.turns,
        card,
        learner: learnerToWire(learnerRef.current),
        handoff,
        api_key: apiKey ?? undefined,
        gateway_token: GATEWAY_TOKEN,
        id_token: auth.idToken,
        google_access_token: auth.googleAccessToken,
      })
    }
    start().catch((err) => {
      if (seq === startSeqRef.current && socketRef.current === socket) failSession(err)
    })
  }, [failSession])

  /**
   * A different problem gets its own chat and a fresh mentor session, so the
   * old problem's code and conversation never leak into the new one. Its saved
   * chat (if any) is shown and handed to the mentor as memory.
   */
  const switchProblem = useCallback(
    async (ctx: ProblemContext) => {
      const nextKey = problemKeyFromContext(ctx)
      if (!nextKey) {
        contextRef.current = ctx
        setContext(ctx)
        return
      }
      const prevKey = chatKeyRef.current
      const prev = contextRef.current
      if (prevKey) {
        if (messagesRef.current.length) void saveChat(prevKey, messagesRef.current)
        void saveCard(prevKey, buildSessionCard(prev, messagesRef.current))
      }
      const handoff: SessionHandoff | undefined = prevKey
        ? {
            switched_problem: true,
            previous_solved: looksSolved(prev?.run_output),
            previous_title: prev?.title ?? null,
          }
        : undefined
      contextRef.current = ctx
      monacoLangRef.current = null
      const prior = nextKey ? await loadChat(nextKey) : []
      // Commit chat + context together so the save effect never pairs the old
      // problem's messages with the new key.
      chatKeyRef.current = nextKey
      chatHydratedRef.current = true
      endMentorStream()
      setMessages(prior)
      setContext(ctx)
      setPendingCode(null)
      setPendingShot(null)
      const tabId = await getProblemTabId({ problemKey: nextKey, followActive: true })
      if (tabId != null) void bindSessionTab(nextKey, tabId)
      if (prevKey && socketRef.current?.connected) {
        startMentorFor(ctx, prior, handoff)
        setStatus(
          handoff?.previous_solved
            ? `Solved the last one · now ${ctx.title || ctx.problem_id}`
            : `New problem: ${ctx.title || ctx.problem_id} — fresh mentor session`,
        )
      }
    },
    [endMentorStream, startMentorFor],
  )

  const syncContext = useCallback(
    async (opts?: { waitForContent?: boolean }) => {
      let ctx = await extractContext(opts)
      const current = contextRef.current
      if (problemKeyFromContext(ctx) !== chatKeyRef.current) {
        await switchProblem(ctx)
        return ctx
      }
      // Submissions / editorial tabs have no editor; keep the last code seen.
      if (!ctx.current_code && current?.current_code) {
        ctx = { ...ctx, current_code: current.current_code }
      }
      publishContext(ctx)
      return ctx
    },
    [publishContext, switchProblem],
  )

  const loadProblem = useCallback(async () => {
    setStatus('Reading page…')
    try {
      const ctx = await syncContext({ waitForContent: true })
      setStatus(`Loaded: ${ctx.title || ctx.problem_id || 'problem'}`)
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err))
    }
  }, [syncContext])

  useEffect(() => {
    void loadProfile().then((p) => {
      if (p?.name) setUserName(p.name)
      learnerRef.current = learnerFromProfile(p)
    })
  }, [])

  useEffect(() => {
    autoListenRef.current = autoListen
  }, [autoListen])

  // Read the problem as soon as the island opens, and again whenever the active
  // tab changes or navigates (these sites are SPAs, so the URL changes in place).
  useEffect(() => {
    void loadProblem()
    let timer: number | null = null
    const reloadSoon = () => {
      if (timer != null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = null
        void loadProblem()
      }, TAB_RELOAD_DEBOUNCE_MS)
    }
    const onActivated = () => reloadSoon()
    const onUpdated = (_id: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => {
      if (!tab.active || !isSupportedProblemUrl(tab.url)) return
      if (info.url || info.status === 'complete') reloadSoon()
    }
    chrome.tabs.onActivated.addListener(onActivated)
    chrome.tabs.onUpdated.addListener(onUpdated)
    return () => {
      if (timer != null) window.clearTimeout(timer)
      chrome.tabs.onActivated.removeListener(onActivated)
      chrome.tabs.onUpdated.removeListener(onUpdated)
    }
  }, [loadProblem])

  // Live updates from the problem tab: code edits and new run results.
  useEffect(() => {
    const onMessage = (msg: PageMessage, sender: chrome.runtime.MessageSender) => {
      const url =
        msg?.type === 'EDITOR_CHANGED' ? (msg.pageUrl || sender.tab?.url) : sender.tab?.url
      if (url && !isSupportedProblemUrl(url)) return
      const current = contextRef.current
      const senderProblem = url ? problemIdFromUrl(url) : null
      const senderPlatform = url ? platformFromUrl(url) : null
      if (
        current?.problem_id &&
        senderProblem &&
        (senderProblem !== current.problem_id || senderPlatform !== current.platform)
      ) {
        return
      }
      const senderKey = url ? problemKeyFromTabUrl(url) : null
      if (senderKey && sender.tab?.id != null) void bindSessionTab(senderKey, sender.tab.id)
      if (msg?.type === 'EDITOR_CHANGED') {
        // Switching language swaps the Monaco model; re-read for the new
        // language name and its hidden driver code.
        const languageChanged =
          monacoLangRef.current != null && msg.language !== monacoLangRef.current
        monacoLangRef.current = msg.language
        if (!current || languageChanged) {
          void syncContext().catch(() => undefined)
          return
        }
        publishContext({
          ...current,
          current_code: msg.code,
          language: current.language || msg.language,
        })
      } else if (msg?.type === 'RUN_OUTPUT_CHANGED') {
        setStatus('Saw new run output')
        void syncContext().catch(() => undefined)
      }
    }
    chrome.runtime.onMessage.addListener(onMessage)
    return () => chrome.runtime.onMessage.removeListener(onMessage)
  }, [publishContext, syncContext])

  useEffect(() => {
    messagesRef.current = messages
    const key = chatKeyRef.current
    if (chatHydratedRef.current && key && messages.length) {
      const stored = messages.map(({ image: _image, ...item }) => item)
      saveChatSoon(key, stored)
      saveCardSoon(key, contextRef.current, stored)
    }
  }, [messages])

  useEffect(() => {
    const player = playerRef.current
    const mic = micRef.current
    const ownerId = ownerIdRef.current
    return () => {
      void releaseLiveSession(ownerId)
      clearStreamIdleTimer()
      if (hearingTimerRef.current != null) window.clearTimeout(hearingTimerRef.current)
      mic.stop()
      player.stop()
      socketRef.current?.close()
    }
  }, [clearStreamIdleTimer])

  function sendEditResult(callId: string, result: EditResult) {
    socketRef.current?.send({ type: 'editor.result', data: { call_id: callId, ...result } })
  }

  function shotToolResult(result: EditResult): EditResult {
    if (result.ok) return result
    return {
      ...result,
      error: `${result.error || 'Share tab failed'}. Tell them you cannot see that part of the page unless they tap Share tab.`,
    }
  }

  // The editor watcher reports the resulting code, so no re-sync is needed here.
  async function applyEdit(edit: EditorEdit): Promise<EditResult> {
    const tabId = await getProblemTabId({ problemKey: chatKeyRef.current, followActive: false })
    if (tabId == null) return { ok: false, error: 'Problem tab is not active.' }
    return applyEditorEdit(tabId, edit, contextRef.current?.language)
  }

  function describeEdit(edit: EditorEdit, result: EditResult): string {
    if (!result.ok) return `Couldn't edit the code: ${result.error}`
    switch (edit.action) {
      case 'insert_comment':
        return `Mentor left a note at line ${result.inserted_at_line}`
      case 'insert_pseudocode':
        return `Mentor added pseudocode at line ${result.inserted_at_line}`
      case 'write_code':
        return `Mentor wrote ${result.lines_inserted} line(s) at line ${result.inserted_at_line}`
      case 'clear_mentor_comments':
        return `Removed ${result.removed_lines ?? 0} mentor note line(s)`
      case 'request_screenshot':
        return result.ok ? 'Mentor saw this tab' : `Tab share skipped: ${result.error}`
    }
  }

  async function captureAndSend(note?: string): Promise<EditResult> {
    const socket = socketRef.current
    if (!socket?.connected) return { ok: false, error: 'Start a mentor session first' }
    try {
      const shot = await captureProblemTab(chatKeyRef.current)
      const label = note?.trim() || 'Shared this tab'
      endMentorStream()
      setMessages((prev) => [
        ...prev,
        { id: `${Date.now()}-${Math.random()}`, role: 'you', text: label, image: shot.dataUrl },
      ])
      await flushEditor()
      socket.send({
        type: 'user.screenshot',
        image_base64: shot.base64,
        mime_type: shot.mimeType,
        text: note?.trim() || undefined,
      })
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async function onEditorEdit(edit: EditorEdit) {
    if (edit.action === 'write_code') {
      setPendingCode(edit)
      return
    }
    if (edit.action === 'request_screenshot') {
      if (shotPolicyRef.current === 'session') {
        const result = await captureAndSend(edit.reason)
        sendEditResult(edit.call_id, shotToolResult(result))
        push('system', describeEdit(edit, result))
        setStatus(result.ok ? 'Shared tab — mentor looking…' : result.error || 'Share tab failed')
        return
      }
      setPendingShot({ call_id: edit.call_id, reason: edit.reason })
      setStatus('Mentor wants to see the page')
      return
    }
    const result = await applyEdit(edit)
    sendEditResult(edit.call_id, result)
    push('system', describeEdit(edit, result))
    void flushEditor()
  }

  async function resolvePendingCode(approve: boolean) {
    const edit = pendingCode
    if (!edit) return
    setPendingCode(null)
    const result: EditResult = approve
      ? await applyEdit(edit)
      : { ok: false, error: 'The student declined; keep guiding with hints instead.' }
    sendEditResult(edit.call_id, result)
    push('system', approve ? describeEdit(edit, result) : 'Declined the mentor’s code')
    if (approve) void flushEditor()
  }

  async function resolvePendingShot(choice: 'once' | 'session' | 'decline') {
    const pending = pendingShot
    if (!pending) return
    setPendingShot(null)
    if (choice === 'decline') {
      const result: EditResult = {
        ok: false,
        error:
          'The student declined sharing the tab. Say out loud that you cannot see that part of the page unless they tap Share tab, then keep guiding from CURRENT_CODE and RUN_OUTPUT.',
      }
      sendEditResult(pending.call_id, result)
      push('system', 'Declined sharing the tab')
      return
    }
    if (choice === 'session') {
      shotPolicyRef.current = 'session'
      setShotPolicy('session')
    }
    const result = await captureAndSend(pending.reason)
    sendEditResult(pending.call_id, shotToolResult(result))
    push('system', result.ok ? 'Mentor saw this tab' : `Tab share skipped: ${result.error}`)
    setStatus(result.ok ? 'Shared tab — mentor looking…' : result.error || 'Share tab failed')
  }

  function setShotPolicyTo(next: 'ask' | 'session') {
    shotPolicyRef.current = next
    setShotPolicy(next)
  }

  async function clearMentorNotes() {
    const edit: EditorEdit = { action: 'clear_mentor_comments', call_id: 'local' }
    push('system', describeEdit(edit, await applyEdit(edit)))
    void flushEditor()
  }

  async function beginListening(): Promise<boolean> {
    if (!socketRef.current?.connected) {
      notify('Start a mentor session first')
      return false
    }
    playerRef.current.resume()
    try {
      const open = await micRef.current.start((pcm) => {
        // Speakers → mic is treated as barge-in and flushes the rest of the line.
        if (playerRef.current.playing) return
        socketRef.current?.sendAudio(pcm)
      })
      // Muted or stopped while Chrome was still opening the mic.
      if (!open) return false
      setMicBlocked(false)
      setListening(true)
      setStatus('Auto listen on — just speak')
      return true
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const denied = /permission|notallowed|dismissed/i.test(msg)
      setMicBlocked(denied)
      notify(
        denied
          ? 'Mic blocked. Open the menu, choose “Allow microphone”, then tap the mic again.'
          : `Mic error: ${msg}`,
      )
      return false
    }
  }

  function stopListening() {
    micRef.current.stop()
    socketRef.current?.send({ type: 'audio.end' })
    setListening(false)
    clearHearing()
    setStatus('Mic muted')
  }

  async function toggleAutoListen() {
    if (listening) {
      setAutoListen(false)
      stopListening()
      return
    }
    setAutoListen(true)
    await beginListening()
  }

  async function startSession() {
    if (socketRef.current?.connected || startingRef.current) return
    if (!WS_URL) {
      notify('This build has no mentor server URL (VITE_WS_URL). Rebuild the extension.')
      return
    }
    if (reconnectRef.current.timer != null) window.clearTimeout(reconnectRef.current.timer)
    reconnectRef.current.timer = null
    if (needsSignInRef.current) {
      needsSignInRef.current = false
      void chrome.tabs.create({ url: chrome.runtime.getURL('setup.html?signin=1') })
      return
    }
    startingRef.current = true
    setNotice(null)
    setBusy(true)
    try {
      setShotPolicyTo(allowShotsOnStart ? 'session' : 'ask')
      setPendingShot(null)
      setStatus('Waiting for problem to load…')
      // Warm up; startMentorFor reports any failure.
      void getMentorAuth().catch(() => undefined)
      void loadSessionGeminiKey()
      const ctx = contextRef.current ?? (await syncContext({ waitForContent: true }))

      const socket = new MentorSocket(WS_URL, {
        onReady: (msg) => {
          reconnectRef.current.attempts = 0
          setBusy(false)
          setNotice(null)
          setModelName(msg.data?.stub ? 'Mentor' : String(msg.data?.model || 'gemini'))
          setStatus(
            msg.data?.stub
              ? 'Session ready (stub — no API key on server)'
              : `Ready · ${String(msg.data?.model || 'gemini')}`,
          )
          if (autoListenRef.current) void beginListening()
        },
        onStatus: (text) => {
          if (text) setStatus(text)
        },
        onTimer: (t) => setTimeLeft(formatTimeLeft(t.remaining_s)),
        onLimit: (limit) => {
          setTimeLeft(null)
          notify(limit.text)
        },
        onMentorText: (text) => appendMentor(text),
        onTranscript: (text) => {
          markHearing()
          endMentorStream()
          setStatus(`Heard: ${text.slice(0, 80)}`)
        },
        onAudioChunk: (pcm) => {
          clearHearing()
          playerRef.current.enqueue(pcm)
        },
        onAudioInterrupted: () => {
          playerRef.current.flush()
          endMentorStream()
        },
        onAudioEnd: () => {
          endMentorStream()
          if (micRef.current.active) setStatus('Auto listen on — just speak')
        },
        onEditorEdit: (edit) => void onEditorEdit(edit),
        onError: (error) => {
          endMentorStream()
          clearHearing()
          notify(error)
          setBusy(false)
        },
        onClose: (code) => {
          // The server (or the network) ended it. Reset so Start works again.
          startingRef.current = false
          if (socketRef.current === socket) socketRef.current = null
          playerRef.current.stop()
          endMentorStream()
          clearHearing()
          setConnected(false)
          setListening(false)
          setBusy(false)
          setTimeLeft(null)
          micRef.current.stop()
          if (code === CLOSE_AUTH) {
            needsSignInRef.current = true
            notify(new SignInRequiredError().message)
            return
          }
          if (code === CLOSE_LIMIT) {
            // onLimit already showed the message; keep it as the status.
            return
          }
          if (code === CLOSE_REPLACED) {
            notify('Session moved to another tab')
            return
          }
          if (code === 1000) {
            setStatus('Session ended')
            return
          }
          const retry = reconnectRef.current
          if (retry.attempts < MAX_RECONNECTS) {
            retry.attempts += 1
            const delay = 1000 * 2 ** (retry.attempts - 1)
            const text = `Connection lost — reconnecting (${retry.attempts}/${MAX_RECONNECTS})…`
            setStatus(text)
            setNotice(text)
            retry.timer = window.setTimeout(() => {
              retry.timer = null
              void startSessionRef.current?.()
            }, delay)
            return
          }
          retry.attempts = 0
          notify('Lost the connection to the mentor. Tap the mic to try again.')
        },
      })
      socketRef.current = socket

      setStatus('Connecting…')
      const latest = contextRef.current ?? ctx
      const key = problemKeyFromContext(latest)
      const connectP = socket.connect()
      const tabP = getProblemTabId({ problemKey: key, followActive: true })
      const chatP = key ? loadChat(key) : Promise.resolve([])
      await connectP
      setConnected(true)
      mentorStreamingRef.current = false
      const tabId = await tabP
      if (key && tabId != null) {
        const { tookOver } = await claimLiveSession(key, tabId, ownerIdRef.current)
        if (tookOver) push('system', 'Moved the mentor session to this tab')
      }
      let prior = messagesRef.current
      if (key) {
        chatHydratedRef.current = true
        const stored = await chatP
        if (stored.length) {
          prior = stored
          messagesRef.current = stored
          setMessages(stored)
        }
      }
      startMentorFor(latest, prior)
      startingRef.current = false
      setStatus('Waiting for mentor…')
    } catch (err) {
      failSession(err)
    }
  }

  startSessionRef.current = startSession

  const stopSession = useCallback(() => {
    startingRef.current = false
    if (reconnectRef.current.timer != null) window.clearTimeout(reconnectRef.current.timer)
    reconnectRef.current = { attempts: 0, timer: null }
    void releaseLiveSession(ownerIdRef.current)
    const key = chatKeyRef.current
    if (key) {
      if (messagesRef.current.length) void saveChat(key, messagesRef.current)
      void saveCard(key, buildSessionCard(contextRef.current, messagesRef.current))
    }
    setAutoListen(false)
    endMentorStream()
    micRef.current.stop()
    setListening(false)
    clearHearing()
    playerRef.current.stop()
    socketRef.current?.close()
    socketRef.current = null
    setConnected(false)
    setBusy(false)
    setModelName(null)
    setTimeLeft(null)
    setPendingShot(null)
    setShotPolicyTo('ask')
    setNotice(null)
    setStatus('Stopped')
  }, [clearHearing, endMentorStream])

  useEffect(() => {
    const ownerId = ownerIdRef.current
    const onYield = (msg: SessionYieldMessage) => {
      if (msg?.type !== SESSION_YIELD || msg.ownerId !== ownerId) return
      stopSession()
      notify('Session moved to another tab')
    }
    chrome.runtime.onMessage.addListener(onYield)
    return () => chrome.runtime.onMessage.removeListener(onYield)
  }, [notify, stopSession])

  /** Forget this problem's chat; a running mentor restarts without memory. */
  async function newChat() {
    const key = chatKeyRef.current
    if (key) {
      await clearChat(key)
      await clearCard(key)
    }
    endMentorStream()
    chatHydratedRef.current = true
    setMessages([])
    setNotice(null)
    setPendingCode(null)
    setPendingShot(null)
    const ctx = contextRef.current
    if (ctx && socketRef.current?.connected) {
      startMentorFor(ctx, [])
      setStatus('Fresh chat — mentor restarted')
    }
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    const text = draft.trim()
    const socket = socketRef.current
    if (!text || !socket?.connected) return
    push('you', text)
    setDraft('')
    setBusy(true)
    await flushEditor()
    socket.send({ type: 'user.message', text })
    setStatus('Mentor thinking…')
  }

  async function goNextProblem() {
    const url = contextRef.current?.next_url
    if (!url) {
      setStatus('No next problem on this page')
      return
    }
    const tabId = await getProblemTabId({ problemKey: chatKeyRef.current, followActive: true })
    if (tabId == null) {
      setStatus('Open the problem tab first')
      return
    }
    await chrome.tabs.update(tabId, { url })
    setStatus('Opening the next problem…')
  }

  async function sendScreenshot() {
    if (!socketRef.current?.connected) {
      notify('Start a mentor session first')
      return
    }
    const note = draft.trim()
    setBusy(true)
    const result = await captureAndSend(note || undefined)
    if (result.ok && note) setDraft('')
    if (result.ok) {
      setStatus('Shared tab — mentor looking…')
    } else {
      notify(result.error || 'Share tab failed')
    }
    setBusy(false)
  }

  function openMicPermissionPage() {
    void chrome.tabs.create({ url: chrome.runtime.getURL('mic-permission.html') })
  }

  const platformName =
    context?.platform === 'leetcode' ? 'LeetCode' : context?.platform === 'hackerrank' ? 'HackerRank' : 'Problem'
  const problemLabel = context
    ? [platformName, context.title].filter(Boolean).join(' – ')
    : status
  const latestText = notice
    ?? [...messages]
    .reverse()
    .find((m) => m.role === 'mentor' && m.text.trim())?.text
    ?? messages[messages.length - 1]?.text
    ?? ''

  return (
    <IslandChrome
      userName={userName}
      problemLabel={problemLabel}
      modelName={modelName}
      timeLeft={timeLeft}
      listening={listening}
      hearing={hearing}
      connected={connected}
      busy={busy}
      latestText={latestText}
      draft={draft}
      onDraft={setDraft}
      onSubmit={(e) => void onSubmit(e)}
      onToggleListen={() => void toggleAutoListen()}
      onStart={() => void startSession()}
      onStop={stopSession}
      onShareTab={() => void sendScreenshot()}
      nextLabel={
        looksSolved(context?.run_output) && context?.next_url
          ? context.next_title || 'problem'
          : null
      }
      onNextProblem={() => void goNextProblem()}
      onNewChat={messages.length ? () => void newChat() : undefined}
      onClearNotes={() => void clearMentorNotes()}
      onAllowMic={micBlocked ? openMicPermissionPage : undefined}
      onAskBeforeSharing={connected && shotPolicy === 'session' ? () => setShotPolicyTo('ask') : undefined}
      allowShotsOnStart={allowShotsOnStart}
      onAllowShotsOnStart={setAllowShotsOnStart}
      banner={
        pendingShot ? (
          <section className="island-banner" aria-live="polite">
            <p className="label">Mentor wants to see this tab</p>
            <p>{pendingShot.reason}</p>
            <div className="island-banner-actions">
              <button type="button" className="primary" onClick={() => void resolvePendingShot('once')}>
                Allow once
              </button>
              <button type="button" onClick={() => void resolvePendingShot('session')}>
                Allow this session
              </button>
              <button type="button" onClick={() => void resolvePendingShot('decline')}>
                Decline
              </button>
            </div>
          </section>
        ) : pendingCode ? (
          <section className="island-banner" aria-live="polite">
            <p className="label">Mentor wants to write code</p>
            <p>{pendingCode.summary}</p>
            <pre>{pendingCode.code}</pre>
            <div className="island-banner-actions">
              <button type="button" className="primary" onClick={() => void resolvePendingCode(true)}>
                Apply
              </button>
              <button type="button" onClick={() => void resolvePendingCode(false)}>
                Decline
              </button>
            </div>
          </section>
        ) : null
      }
    />
  )
}

export default App
