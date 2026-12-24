import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ThinkingOrb, type OrbState } from 'thinking-orbs'
import { ChevronDown, Mic, MicOff, X } from 'react-feather'

export type IslandDock = 'top' | 'bottom'

function prettyModelName(raw: string | null | undefined): string {
  if (!raw?.trim()) return 'Gemini'
  if (/^mentor$/i.test(raw.trim())) return 'Mentor'
  const id = raw.replace(/^models\//, '').split('/').pop() || raw
  const keep = id.split(/[-_]/).filter((t) => /^(gemini|\d+\.\d+|flash|pro|lite|live|ultra)$/i.test(t))
  if (!keep.length) return 'Gemini'
  return keep
    .map((t) =>
      t.toLowerCase() === 'gemini'
        ? 'Gemini'
        : /^\d/.test(t)
          ? t
          : t[0].toUpperCase() + t.slice(1).toLowerCase(),
    )
    .join(' ')
}

function Transcript({ text, connected }: { text: string; connected: boolean }) {
  const ref = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    const el = ref.current
    if (el) el.scrollTop = el.scrollHeight
  }, [text])
  return (
    <p ref={ref} className="island-msg">
      {text ||
        (connected
          ? 'Listening — tap the keyboard to type, or just speak.'
          : 'Start the mentor from the menu, then type or speak.')}
    </p>
  )
}

type Props = {
  userName: string | null
  problemLabel: string
  modelName?: string | null
  /** Server countdown, already formatted ("4:05"). */
  timeLeft?: string | null
  listening: boolean
  hearing: boolean
  connected: boolean
  busy: boolean
  latestText: string
  draft: string
  onDraft: (value: string) => void
  onSubmit: (e: FormEvent) => void
  onToggleListen: () => void
  onStart: () => void
  onStop: () => void
  onShareTab: () => void
  nextLabel?: string | null
  onNextProblem?: () => void
  /** Menu actions; left out when they don't apply. */
  onNewChat?: () => void
  onClearNotes: () => void
  onAllowMic?: () => void
  onAskBeforeSharing?: () => void
  allowShotsOnStart: boolean
  onAllowShotsOnStart: (value: boolean) => void
  banner?: ReactNode
}

function startDock(): IslandDock {
  return new URLSearchParams(location.search).get('dock') === 'top' ? 'top' : 'bottom'
}

function postHide() {
  window.parent.postMessage({ type: 'hackableai-island', hide: true }, '*')
}

function orbState(hearing: boolean, connected: boolean, busy: boolean): OrbState {
  if (hearing) return 'listening'
  if (busy && !connected) return 'connecting'
  if (busy) return 'solving'
  if (connected) return 'breathing'
  return 'breathing'
}

function liveCaption(
  connected: boolean,
  busy: boolean,
  hearing: boolean,
  modelName: string | null | undefined,
  timeLeft?: string | null,
): { text: string; status: boolean } {
  if (!connected && !busy) return { text: 'Tap the mic to start', status: true }
  if (!connected || (busy && !modelName)) return { text: 'Starting…', status: true }
  if (hearing) return { text: 'Listening', status: true }
  if (busy) return { text: 'Thinking…', status: true }
  const model = prettyModelName(modelName)
  return { text: timeLeft ? `${model} · ${timeLeft} left` : model, status: false }
}

function KeyboardIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden>
      <rect x="2.5" y="6.5" width="19" height="11" rx="2" stroke="currentColor" strokeWidth="1.7" />
      <path
        d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  )
}

function MicButton({
  listening,
  connected,
  busy,
  onClick,
}: {
  listening: boolean
  connected: boolean
  busy: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className={`island-btn ${listening ? 'mic-on' : connected ? 'mic-muted' : ''}`}
      title={listening ? 'Mute' : connected ? 'Auto listen' : 'Start mentor'}
      disabled={busy}
      onClick={onClick}
    >
      {listening || !connected ? <Mic size={13} /> : <MicOff size={13} />}
    </button>
  )
}

export function IslandChrome({
  userName,
  problemLabel,
  modelName,
  timeLeft,
  listening,
  hearing,
  connected,
  busy,
  latestText,
  draft,
  onDraft,
  onSubmit,
  onToggleListen,
  onStart,
  onStop,
  onShareTab,
  nextLabel,
  onNextProblem,
  onNewChat,
  onClearNotes,
  onAllowMic,
  onAskBeforeSharing,
  allowShotsOnStart,
  onAllowShotsOnStart,
  banner,
}: Props) {
  const [open, setOpen] = useState(false)
  const [dock, setDock] = useState<IslandDock>(startDock)
  const [menu, setMenu] = useState(false)
  const frameRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const state = orbState(hearing, connected, busy)
  const caption = liveCaption(connected, busy, hearing, modelName, timeLeft)

  useEffect(() => {
    document.documentElement.dataset.dock = dock
    document.body.dataset.dock = dock
  }, [dock])

  useEffect(() => {
    const el = frameRef.current
    if (!el) return
    let raf = 0
    const publish = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        const r = el.getBoundingClientRect()
        window.parent.postMessage(
          {
            type: 'hackableai-island',
            open,
            dock,
            width: Math.max(1, Math.ceil(r.width)),
            height: Math.max(1, Math.ceil(r.height)),
          },
          '*',
        )
      })
    }
    publish()
    const ro = new ResizeObserver(publish)
    ro.observe(el)
    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
    }
  }, [open, dock, menu, latestText])

  useEffect(() => {
    if (banner) setOpen(true)
  }, [banner])

  useEffect(() => {
    if (open) inputRef.current?.focus()
  }, [open])

  useEffect(() => {
    const onMsg = (event: MessageEvent<{ type?: string; stop?: boolean; closeMenu?: boolean }>) => {
      if (event.source !== window.parent || event.data?.type !== 'hackableai-island') return
      if (event.data.stop) onStop()
      if (event.data.closeMenu) setMenu(false)
    }
    window.addEventListener('message', onMsg)
    return () => window.removeEventListener('message', onMsg)
  }, [onStop])

  const dismiss = () => {
    setMenu(false)
    onStop()
    postHide()
  }

  useEffect(() => {
    if (!menu) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(false)
    }
    const onDown = (e: MouseEvent) => {
      const t = e.target
      if (!(t instanceof Element)) return
      if (t.closest('.island-menu-list, .island-menu')) return
      setMenu(false)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onDown)
    }
  }, [menu])

  const hello = userName ? `Hello ${userName},` : 'Hello,'

  function onMic() {
    if (!connected) onStart()
    else onToggleListen()
  }

  function toggleType() {
    setMenu(false)
    setOpen((v) => !v)
  }

  return (
    <div ref={frameRef} className={`island-frame ${menu ? 'menu-open' : ''} ${dock}`}>
      <div
        data-theme="dark"
        className={`island-shell ${open ? 'open' : ''} ${listening ? 'live' : ''} ${dock}`}
      >
        <div className="island-head">
          <div className="island-brand">
            <img className="island-wordmark" src="/hackable-text-logo-white.svg" alt="hackable" />
            <button
              type="button"
              className="island-close"
              title={open ? 'Collapse' : 'Hide'}
              onClick={() => {
                if (open) {
                  setMenu(false)
                  setOpen(false)
                  return
                }
                dismiss()
              }}
            >
              <X size={9} strokeWidth={2.6} />
            </button>
          </div>
          <div className="island-copy">
            <p className="island-hello">{hello}</p>
            <p className="island-sub">{problemLabel}</p>
          </div>
        </div>

        <div className="island-compact-wrap">
          <div className="island-compact">
            <Transcript text={latestText} connected={connected} />
            <div className="island-compact-bar">
              <div className="island-live-left">
                <ThinkingOrb
                  state={state}
                  size={20}
                  theme="dark"
                  aria-label={caption.text}
                />
                <p className={`island-model${caption.status ? ' is-status' : ''}`}>{caption.text}</p>
              </div>
              <div className="island-tools">
                <button
                  type="button"
                  className="island-btn"
                  title="Type a prompt"
                  onClick={toggleType}
                >
                  <KeyboardIcon />
                </button>
                <MicButton listening={listening} connected={connected} busy={busy} onClick={onMic} />
                <Overflow setMenu={setMenu} />
              </div>
            </div>
          </div>
        </div>

        <div className="island-expanded-wrap">
          <div className="island-expanded">
            <Transcript text={latestText} connected={connected} />
            {banner}
            <form className="island-foot" onSubmit={onSubmit}>
              <label className="island-prompt">
                <KeyboardIcon />
                <input
                  ref={inputRef}
                  value={draft}
                  onChange={(e) => onDraft(e.target.value)}
                  placeholder="Enter a prompt"
                  disabled={!connected || busy}
                />
              </label>
              <button
                type="button"
                className="island-btn mic-on"
                title="Back to island"
                onClick={toggleType}
              >
                <KeyboardIcon />
              </button>
              <MicButton listening={listening} connected={connected} busy={busy} onClick={onMic} />
              <Overflow setMenu={setMenu} />
            </form>
          </div>
        </div>
      </div>
      {menu ? (
        <MenuList
          dock={dock}
          setDock={setDock}
          setMenu={setMenu}
          connected={connected}
          busy={busy}
          allowShotsOnStart={allowShotsOnStart}
          onAllowShotsOnStart={onAllowShotsOnStart}
          onShareTab={onShareTab}
          nextLabel={nextLabel}
          onNextProblem={onNextProblem}
          onNewChat={onNewChat}
          onClearNotes={onClearNotes}
          onAllowMic={onAllowMic}
          onAskBeforeSharing={onAskBeforeSharing}
          onStart={onStart}
          onStop={onStop}
          onHide={dismiss}
        />
      ) : null}
    </div>
  )
}

function Overflow({ setMenu }: { setMenu: (fn: (v: boolean) => boolean) => void }) {
  return (
    <div className="island-menu">
      <button type="button" className="island-btn" title="More" onClick={() => setMenu((v) => !v)}>
        <ChevronDown size={13} />
      </button>
    </div>
  )
}

function MenuList({
  dock,
  setDock,
  setMenu,
  connected,
  busy,
  allowShotsOnStart,
  onAllowShotsOnStart,
  onShareTab,
  nextLabel,
  onNextProblem,
  onNewChat,
  onClearNotes,
  onAllowMic,
  onAskBeforeSharing,
  onStart,
  onStop,
  onHide,
}: {
  dock: IslandDock
  setDock: (fn: (d: IslandDock) => IslandDock) => void
  setMenu: (fn: (v: boolean) => boolean) => void
  connected: boolean
  busy: boolean
  allowShotsOnStart: boolean
  onAllowShotsOnStart: (value: boolean) => void
  onShareTab: () => void
  nextLabel?: string | null
  onNextProblem?: () => void
  onNewChat?: () => void
  onClearNotes: () => void
  onAllowMic?: () => void
  onAskBeforeSharing?: () => void
  onStart: () => void
  onStop: () => void
  onHide: () => void
}) {
  return (
    <div className="island-menu-list">
      <button
        type="button"
        onClick={() => {
          setMenu(() => false)
          onHide()
        }}
      >
        Hide
      </button>
      <button
        type="button"
        onClick={() => {
          setDock((d) => (d === 'top' ? 'bottom' : 'top'))
          setMenu(() => false)
        }}
      >
        Move to {dock === 'top' ? 'bottom' : 'top'}
      </button>
      <button
        type="button"
        disabled={!connected || busy}
        onClick={() => {
          setMenu(() => false)
          onShareTab()
        }}
      >
        Share tab
      </button>
      {nextLabel && onNextProblem ? (
        <button
          type="button"
          onClick={() => {
            setMenu(() => false)
            onNextProblem()
          }}
        >
          Next: {nextLabel}
        </button>
      ) : null}
      {(
        [
          ['Allow microphone', onAllowMic],
          ['Ask before sharing tab', onAskBeforeSharing],
          ['Clear mentor notes', onClearNotes],
          ['New chat', onNewChat],
        ] as const
      ).map(([label, action]) =>
        action ? (
          <button
            key={label}
            type="button"
            onClick={() => {
              setMenu(() => false)
              action()
            }}
          >
            {label}
          </button>
        ) : null,
      )}
      {connected ? (
        <button
          type="button"
          onClick={() => {
            setMenu(() => false)
            onStop()
          }}
        >
          Stop mentor
        </button>
      ) : (
        <>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setMenu(() => false)
              onStart()
            }}
          >
            Start mentor
          </button>
          <label className="island-menu-check">
            <input
              type="checkbox"
              checked={allowShotsOnStart}
              onChange={(e) => onAllowShotsOnStart(e.target.checked)}
            />
            Allow sharing this tab
          </label>
        </>
      )}
    </div>
  )
}
