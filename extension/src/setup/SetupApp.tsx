import { useEffect, useState } from 'react'
import { ArrowLeft, ArrowRight, Info, Key, User } from 'react-feather'
import {
  peekSignedInGoogle,
  readCachedGoogle,
  signInWithGoogle,
  signOutGoogle,
  type GoogleSession,
} from '../lib/googleAuth'
import { loadSessionGeminiKey, saveSessionGeminiKey } from '../lib/sessionKey'
import {
  API_KEY_VIDEO_URL,
  MAX_SKILLS,
  MAX_SPOKEN_LANGUAGES,
  SKILL_GROUPS,
  SKILL_LEVELS,
  SPOKEN_LANGUAGES,
  loadProfile,
  saveProfile,
  type SkillLevel,
  type SpokenLangId,
} from '../lib/userProfile'

type StepId =
  | 'welcome'
  | 'name'
  | 'languages'
  | 'level'
  | 'skills'
  | 'apikey'
  | 'permissions'
  | 'ready'

const STEPS: StepId[] = [
  'welcome',
  'name',
  'languages',
  'level',
  'skills',
  'apikey',
  'permissions',
  'ready',
]
const QUESTION_STEPS = STEPS.filter((s) => s !== 'welcome')
const HERO_IMAGE = '/setup-hero.png'
const GOOGLE_MARK = '/google.png'
/** Opened by the island after the server refused the saved sign-in. */
const SIGN_IN_AGAIN = new URLSearchParams(location.search).has('signin')

function Chip({
  label,
  selected,
  disabled,
  onClick,
}: {
  label: string
  selected: boolean
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className={`chip${selected ? ' on' : ''}`}
      aria-pressed={selected}
      disabled={disabled && !selected}
      onClick={onClick}
    >
      {label}
    </button>
  )
}

function SetupApp() {
  const [step, setStep] = useState<StepId>('welcome')
  const [name, setName] = useState('')
  const [spoken, setSpoken] = useState<SpokenLangId[]>([])
  const [level, setLevel] = useState<SkillLevel | null>(null)
  const [skills, setSkills] = useState<string[]>([])
  const [apiKey, setApiKey] = useState('')
  const [googleUid, setGoogleUid] = useState('')
  const [googleEmail, setGoogleEmail] = useState('')
  const [micOk, setMicOk] = useState(false)
  const [micError, setMicError] = useState<string | null>(null)
  const [googleError, setGoogleError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [authReady, setAuthReady] = useState(false)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const [p, cached, sessionKey] = await Promise.all([
        loadProfile(),
        readCachedGoogle(),
        loadSessionGeminiKey(),
      ])
      if (cancelled) return
      if (sessionKey) setApiKey(sessionKey)
      if (p) {
        if (p.name) setName(p.name)
        setSpoken(p.spokenLanguages)
        setLevel(p.skillLevel)
        setSkills(p.skills)
        if (p.micGranted) setMicOk(true)
      }
      if (SIGN_IN_AGAIN) {
        setAuthReady(true)
        return
      }
      const cachedUid = cached?.uid || p?.googleUid || ''
      if (cachedUid) {
        setGoogleUid(cachedUid)
        const email = cached?.email || p?.googleEmail || ''
        if (email) setGoogleEmail(email)
        if (cached?.name && !(p?.name || '').trim()) setName(cached.name)
        setStep(p?.setupComplete ? 'ready' : 'name')
        setAuthReady(true)
      }
      const live = await peekSignedInGoogle()
      if (cancelled) return
      if (live) {
        setGoogleUid(live.uid)
        if (live.email) setGoogleEmail(live.email)
        if (live.name && !(p?.name || '').trim()) setName(live.name)
        setStep((prev) => (prev === 'welcome' ? (p?.setupComplete ? 'ready' : 'name') : prev))
        if (!p?.googleUid || p.googleUid !== live.uid || (live.email && p.googleEmail !== live.email)) {
          await saveProfile({
            name: (p?.name || live.name || '').trim(),
            setupComplete: p?.setupComplete ?? false,
            micGranted: p?.micGranted ?? false,
            completedAt: p?.completedAt,
            spokenLanguages: p?.spokenLanguages ?? [],
            skillLevel: p?.skillLevel ?? null,
            skills: p?.skills ?? [],
            googleUid: live.uid,
            googleEmail: live.email || p?.googleEmail,
          })
        }
      } else {
        // The remembered account has no working sign-in behind it any more.
        setGoogleUid('')
        setGoogleEmail('')
        setStep('welcome')
      }
      setAuthReady(true)
    })()
    return () => {
      cancelled = true
    }
  }, [])

  function toggleSpoken(id: SpokenLangId) {
    setSpoken((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id)
      if (prev.length >= MAX_SPOKEN_LANGUAGES) return prev
      return [...prev, id]
    })
  }

  function toggleSkill(name: string) {
    setSkills((prev) => {
      if (prev.includes(name)) return prev.filter((x) => x !== name)
      if (prev.length >= MAX_SKILLS) return prev
      return [...prev, name]
    })
  }

  async function requestMic() {
    setMicError(null)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      stream.getTracks().forEach((t) => t.stop())
      setMicOk(true)
    } catch (err) {
      setMicOk(false)
      setMicError(err instanceof Error ? err.message : String(err))
    }
  }

  async function finish() {
    const trimmed = name.trim()
    if (!trimmed) {
      setStep('name')
      return
    }
    if (!googleUid) {
      setStep('welcome')
      return
    }
    setSaving(true)
    try {
      await saveSessionGeminiKey(apiKey.trim() || null)
      await saveProfile({
        name: trimmed,
        setupComplete: true,
        micGranted: micOk,
        completedAt: new Date().toISOString(),
        spokenLanguages: spoken,
        skillLevel: level,
        skills,
        googleUid: googleUid || undefined,
        googleEmail: googleEmail || undefined,
      })
      void chrome.tabs.create({
        url: 'https://www.hackerrank.com/domains/python',
      })
      window.close()
    } finally {
      setSaving(false)
    }
  }

  /** Returns whether setup was already finished. */
  async function rememberOnProfile(session: GoogleSession): Promise<boolean> {
    const p = await loadProfile()
    setGoogleUid(session.uid)
    if (session.email) setGoogleEmail(session.email)
    if (session.name && !name.trim()) setName(session.name)
    await saveProfile({
      name: (p?.name || session.name || name).trim(),
      setupComplete: p?.setupComplete ?? false,
      micGranted: p?.micGranted ?? micOk,
      completedAt: p?.completedAt,
      spokenLanguages: p?.spokenLanguages ?? spoken,
      skillLevel: p?.skillLevel ?? level,
      skills: p?.skills ?? skills,
      googleUid: session.uid,
      googleEmail: session.email || p?.googleEmail,
    })
    return p?.setupComplete ?? false
  }

  async function startWithGoogle() {
    if (googleUid) {
      setStep('name')
      return
    }
    setGoogleError(null)
    setSaving(true)
    try {
      const session = await signInWithGoogle({ fresh: SIGN_IN_AGAIN })
      const alreadySetUp = await rememberOnProfile(session)
      if (SIGN_IN_AGAIN && alreadySetUp) {
        // Back to the problem they came from.
        window.close()
        return
      }
      setStep('name')
    } catch (err) {
      setGoogleError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  function goNext() {
    const i = STEPS.indexOf(step)
    if (step === 'welcome') {
      if (!authReady || googleUid) {
        if (googleUid) setStep('name')
        return
      }
      void startWithGoogle()
      return
    }
    if (step === 'name' && !name.trim()) return
    if (step === 'level' && !level) return
    if (step === 'ready') {
      void finish()
      return
    }
    setStep(STEPS[i + 1]!)
  }

  async function logOut() {
    setSaving(true)
    setGoogleError(null)
    try {
      await signOutGoogle()
      const p = await loadProfile()
      if (p) {
        await saveProfile({ ...p, googleUid: undefined, googleEmail: undefined, setupComplete: false })
      }
      setGoogleUid('')
      setGoogleEmail('')
      setStep('welcome')
    } catch (err) {
      setGoogleError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  function goBack() {
    if (step === 'name' && googleUid) return
    const i = STEPS.indexOf(step)
    if (i > 0) setStep(STEPS[i - 1]!)
  }

  const questionIndex = step === 'welcome' ? 0 : QUESTION_STEPS.indexOf(step) + 1
  const compact = step !== 'welcome' && step !== 'ready'

  const headline =
    step === 'welcome'
      ? 'Meet your\npractice mentor'
      : step === 'name'
        ? 'What should we\ncall you?'
        : step === 'languages'
          ? 'Languages you\nmight switch to'
          : step === 'level'
            ? 'How experienced\nare you?'
            : step === 'skills'
              ? 'What do you\nalready know?'
              : step === 'apikey'
                ? 'Your Gemini\nAPI key'
                : step === 'permissions'
                  ? 'Enable what the\nmentor needs'
                  : name.trim()
                    ? `You're set, ${name.trim()}`
                    : "You're set"

  const sub =
    step === 'welcome'
      ? 'A Socratic coach on HackerRank and LeetCode. Sign in with Google so we know who is practicing — then we never dump full solutions.'
      : step === 'name'
        ? googleEmail
          ? `Signed in as ${googleEmail}. The mentor uses this name when it greets you.`
          : 'The mentor uses this when it greets you.'
        : step === 'languages'
          ? 'English is always on. Pick up to two others you might speak — Gemini Live supports these.'
          : step === 'level'
            ? 'This sets how much the mentor explains before a hint.'
            : step === 'skills'
              ? 'Optional. Pick up to six so analogies match what you already know.'
              : step === 'apikey'
                ? 'Optional. Kept only until you quit Chrome. Free-tier AI Studio is enough. Skip to use the local server key.'
                : step === 'permissions'
                  ? 'HackerRank and LeetCode access is ready. The microphone is optional for Auto listen.'
                  : 'Open a challenge, start the mentor, and keep Auto listen on.'

  const continueLabel =
    step === 'welcome'
      ? !authReady
        ? 'Checking sign-in…'
        : saving
          ? 'Opening Google…'
          : 'Get started with Google'
      : step === 'ready'
        ? saving
          ? 'Saving…'
          : 'Open a problem'
        : step === 'apikey' && !apiKey.trim()
          ? 'Skip for now'
          : step === 'permissions' && !micOk
            ? 'Continue without mic'
            : 'Continue'

  const videoReady = /^https:\/\//i.test(API_KEY_VIDEO_URL)

  return (
    <div className="page">
      <header className="nav">
        <div className="brand">
          <img className="wordmark" src="/hackable-text-logo-black.svg" alt="hackable" />
        </div>
        {googleUid ? (
          <button type="button" className="btn ghost nav-cta" disabled={saving} onClick={() => void logOut()}>
            Log out
          </button>
        ) : step === 'welcome' ? (
          <button
            type="button"
            className="btn google nav-cta"
            disabled={!authReady || saving}
            onClick={goNext}
          >
            <img className="g-mark" src={GOOGLE_MARK} alt="" />
            {!authReady ? 'Checking sign-in…' : saving ? 'Opening Google…' : 'Get started with Google'}
          </button>
        ) : null}
      </header>

      <main className={`content${compact ? ' compact' : ''}`} key={step}>
        <p className="eyebrow">
          Setup
          {step !== 'welcome' ? (
            <>
              <span className="eyebrow-dot" aria-hidden />
              Step {questionIndex}/{QUESTION_STEPS.length}
            </>
          ) : null}
        </p>
        <h1>{headline}</h1>
        <p className="sub">{sub}</p>

        <div className="form">
          {step === 'name' && (
            <label className="line-field">
              <User strokeWidth={1.75} aria-hidden />
              <input
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Your name"
                aria-label="Your name"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && name.trim()) goNext()
                }}
              />
            </label>
          )}

          {step === 'languages' && (
            <div className="chip-board" role="group" aria-label="Spoken languages">
              <div className="chips">
                {SPOKEN_LANGUAGES.map((lang) => (
                  <Chip
                    key={lang.id}
                    label={lang.label}
                    selected={spoken.includes(lang.id)}
                    disabled={spoken.length >= MAX_SPOKEN_LANGUAGES && !spoken.includes(lang.id)}
                    onClick={() => toggleSpoken(lang.id)}
                  />
                ))}
              </div>
              <p className="hint">
                {spoken.length}/{MAX_SPOKEN_LANGUAGES} selected
              </p>
            </div>
          )}

          {step === 'level' && (
            <div className="chip-board" role="radiogroup" aria-label="Experience">
              {SKILL_LEVELS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={level === item.id}
                  className={`level-tile${level === item.id ? ' on' : ''}`}
                  onClick={() => setLevel(item.id)}
                >
                  <strong>{item.label}</strong>
                  <span>{item.hint}</span>
                </button>
              ))}
            </div>
          )}

          {step === 'skills' && (
            <div className="chip-board">
              {SKILL_GROUPS.map((group) => (
                <div key={group.label} className="chip-group">
                  <p className="chip-label">{group.label}</p>
                  <div className="chips">
                    {group.options.map((opt) => (
                      <Chip
                        key={opt}
                        label={opt}
                        selected={skills.includes(opt)}
                        disabled={skills.length >= MAX_SKILLS && !skills.includes(opt)}
                        onClick={() => toggleSkill(opt)}
                      />
                    ))}
                  </div>
                </div>
              ))}
              <p className="hint">
                {skills.length}/{MAX_SKILLS} selected
              </p>
            </div>
          )}

          {step === 'apikey' && (
            <div className="key-board">
              <label className="line-field">
                <Key strokeWidth={1.75} aria-hidden />
                <input
                  autoFocus
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="AIza… (optional)"
                  aria-label="Gemini API key"
                  aria-describedby="key-security"
                />
              </label>
              <p className="key-info" id="key-security">
                <Info size={12} strokeWidth={2} aria-hidden />
                <span>
                  Stored only in this Chrome session — gone when you quit the browser. Never uploaded
                  to disk as plaintext. Don’t paste a key into screenshots.
                </span>
              </p>
              {videoReady ? (
                <iframe
                  className="video-frame"
                  src={API_KEY_VIDEO_URL}
                  title="How to get a Gemini API key"
                  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                  allowFullScreen
                />
              ) : (
                <div className="video-frame poster" role="img" aria-label="How to get a Gemini API key">
                  <span className="video-play" aria-hidden />
                  <span className="video-caption">How to get a Gemini API key</span>
                </div>
              )}
            </div>
          )}

          {step === 'permissions' && (
            <ul className="perms">
              <li>
                <div>
                  <strong>HackerRank & LeetCode</strong>
                  <p>Read the problem and your editor</p>
                </div>
                <span className="tag">On</span>
              </li>
              <li>
                <div>
                  <strong>Microphone</strong>
                  <p>Voice mentoring with Auto listen</p>
                </div>
                <button type="button" className="mini" onClick={() => void requestMic()}>
                  {micOk ? 'Allowed' : 'Allow'}
                </button>
              </li>
              <li>
                <div>
                  <strong>Share tab</strong>
                  <p>Optional, each session. The mentor will ask when it needs to see the page.</p>
                </div>
                <span className="tag">Ask later</span>
              </li>
            </ul>
          )}

          {micError && step === 'permissions' ? <p className="err">{micError}</p> : null}
          {googleError && step === 'welcome' ? <p className="err">{googleError}</p> : null}

          <div className={`actions ${step === 'welcome' ? 'start' : ''}`}>
            {step !== 'welcome' && !(step === 'name' && googleUid) ? (
              <button type="button" className="btn ghost" onClick={goBack}>
                <ArrowLeft size={14} strokeWidth={2} />
                Back
              </button>
            ) : null}
            <button
              type="button"
              className={step === 'welcome' ? 'btn google' : 'btn solid'}
              disabled={
                (step === 'welcome' && !authReady) ||
                (step === 'name' && !name.trim()) ||
                (step === 'level' && !level) ||
                saving
              }
              onClick={goNext}
            >
              {step === 'welcome' ? (
                <img className="g-mark" src={GOOGLE_MARK} alt="" />
              ) : null}
              {continueLabel}
              {step === 'welcome' ? null : <ArrowRight size={14} strokeWidth={2} />}
            </button>
          </div>
        </div>
      </main>

      <img className="hero-shot" src={HERO_IMAGE} alt="" aria-hidden />
    </div>
  )
}

export default SetupApp
