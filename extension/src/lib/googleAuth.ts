import {
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithCredential,
  signOut,
  type User,
} from 'firebase/auth/web-extension'
import { isFirebaseConfigured, isGoogleOauthConfigured } from './appConfig'
import { getFirebaseAuth } from './firebaseApp'

const AUTH_CACHE = 'googleAuth'
const FIREBASE_WAIT_MS = 400

export type GoogleSession = {
  uid: string
  email: string
  name: string
  accessToken?: string
  idToken?: string
}

type CachedGoogle = { uid: string; email: string; name: string }

let memory: GoogleSession | null = null
let peekInflight: Promise<GoogleSession | null> | null = null

if (isFirebaseConfigured()) {
  try {
    getFirebaseAuth()
  } catch {
    /* Firebase restore starts on first getAuth */
  }
}

function tokenFrom(result: unknown): string {
  if (typeof result === 'string' && result) return result
  if (result && typeof result === 'object' && 'token' in result) {
    const token = (result as { token?: string }).token
    if (token) return token
  }
  return ''
}

function asCached(raw: unknown): CachedGoogle | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Partial<CachedGoogle>
  if (typeof o.uid !== 'string' || !o.uid) return null
  return { uid: o.uid, email: typeof o.email === 'string' ? o.email : '', name: typeof o.name === 'string' ? o.name : '' }
}

export async function readCachedGoogle(): Promise<GoogleSession | null> {
  if (memory?.uid) return memory
  const data = await chrome.storage.local.get(AUTH_CACHE)
  const cached = asCached(data[AUTH_CACHE])
  if (!cached) return null
  memory = cached
  return memory
}

async function rememberSession(session: GoogleSession): Promise<void> {
  memory = session
  await chrome.storage.local.set({
    [AUTH_CACHE]: { uid: session.uid, email: session.email, name: session.name },
  })
}

async function clearCachedSession(): Promise<void> {
  memory = null
  await chrome.storage.local.remove(AUTH_CACHE)
}

async function googleUserInfo(accessToken: string): Promise<{ uid: string; email: string; name: string }> {
  const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!res.ok) throw new Error('Could not read your Google profile')
  const data = (await res.json()) as { sub?: string; email?: string; name?: string; given_name?: string }
  const uid = data.sub || ''
  if (!uid) throw new Error('Google profile missing id')
  return {
    uid,
    email: data.email || '',
    name: (data.name || data.given_name || '').trim(),
  }
}

function currentFirebaseUser(timeoutMs = FIREBASE_WAIT_MS): Promise<User | null> {
  const auth = getFirebaseAuth()
  if (auth.currentUser) return Promise.resolve(auth.currentUser)
  return new Promise((resolve) => {
    let settled = false
    let unsub = () => {}
    const finish = (user: User | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unsub()
      resolve(user)
    }
    const timer = setTimeout(() => finish(auth.currentUser), timeoutMs)
    unsub = onAuthStateChanged(auth, (user) => finish(user))
  })
}

async function sessionFromFirebase(user: User, accessToken?: string): Promise<GoogleSession> {
  return {
    uid: user.uid,
    email: user.email || '',
    name: (user.displayName || '').trim(),
    accessToken,
    idToken: await user.getIdToken(),
  }
}

async function silentAccessToken(): Promise<string> {
  if (!isGoogleOauthConfigured()) return ''
  try {
    return tokenFrom(await chrome.identity.getAuthToken({ interactive: false }))
  } catch {
    return ''
  }
}

async function sessionFromGoogleToken(accessToken: string): Promise<GoogleSession> {
  if (isFirebaseConfigured()) {
    const existing = getFirebaseAuth().currentUser
    if (existing) return sessionFromFirebase(existing, accessToken)
    try {
      const cred = GoogleAuthProvider.credential(null, accessToken)
      const result = await signInWithCredential(getFirebaseAuth(), cred)
      return sessionFromFirebase(result.user, accessToken)
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : ''
      console.warn('[hackableai] Firebase Auth rejected the Chrome Google token', code || err)
    }
  }
  if (memory?.uid) return { ...memory, accessToken }
  const profile = await googleUserInfo(accessToken)
  return { ...profile, accessToken }
}

async function peekSignedInGoogleNow(): Promise<GoogleSession | null> {
  const cached = await readCachedGoogle()

  if (isFirebaseConfigured()) {
    try {
      const user = await currentFirebaseUser()
      if (user) {
        const session = await sessionFromFirebase(user)
        await rememberSession(session)
        return session
      }
    } catch {
      /* no persisted Firebase user yet */
    }
  }

  const accessToken = await silentAccessToken()
  if (accessToken) {
    try {
      const session = await sessionFromGoogleToken(accessToken)
      await rememberSession(session)
      return session
    } catch {
      /* token cached but profile read failed */
    }
  }

  return cached
}

/** Cached Chrome / Firebase session without opening a popup. */
export function peekSignedInGoogle(): Promise<GoogleSession | null> {
  if (peekInflight) return peekInflight
  peekInflight = peekSignedInGoogleNow().finally(() => {
    peekInflight = null
  })
  return peekInflight
}

/** Interactive Google sign-in for setup. Reuses a live session — never prompts twice. */
export async function signInWithGoogle(): Promise<GoogleSession> {
  const existing = await peekSignedInGoogle()
  if (existing?.uid) return existing
  if (!isGoogleOauthConfigured()) {
    const dev = { uid: 'dev-local', email: '', name: '' }
    await rememberSession(dev)
    return dev
  }
  const accessToken = tokenFrom(await chrome.identity.getAuthToken({ interactive: true }))
  if (!accessToken) throw new Error('Google sign-in was cancelled')
  const session = await sessionFromGoogleToken(accessToken)
  await rememberSession(session)
  return session
}

export async function signOutGoogle(): Promise<void> {
  await clearCachedSession()
  try {
    const accessToken = await silentAccessToken()
    if (accessToken) {
      await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(accessToken)}`, {
        method: 'POST',
      }).catch(() => undefined)
      await chrome.identity.removeCachedAuthToken({ token: accessToken })
    }
  } catch {
    /* already signed out of Chrome identity */
  }
  try {
    await chrome.identity.clearAllCachedAuthTokens()
  } catch {
    /* older Chrome */
  }
  if (isFirebaseConfigured()) {
    try {
      await signOut(getFirebaseAuth())
    } catch {
      /* no Firebase user */
    }
  }
}

const AUTH_MEMO_MS = 30_000
let mentorAuthInflight: Promise<{ googleAccessToken?: string; idToken?: string }> | null = null
let mentorAuthAt = 0

async function firebaseIdToken(): Promise<string | undefined> {
  if (!isFirebaseConfigured()) return undefined
  try {
    const user = getFirebaseAuth().currentUser ?? (await currentFirebaseUser())
    if (user) return user.getIdToken()
  } catch {
    /* Firebase restore missed this tick */
  }
  return undefined
}

async function getMentorAuthNow(): Promise<{
  googleAccessToken?: string
  idToken?: string
}> {
  const [idToken, googleAccessToken] = await Promise.all([firebaseIdToken(), silentAccessToken()])
  return { googleAccessToken: googleAccessToken || undefined, idToken }
}

/** Silent tokens for session.start. Never opens a popup. */
export function getMentorAuth(): Promise<{
  googleAccessToken?: string
  idToken?: string
}> {
  if (mentorAuthInflight && Date.now() - mentorAuthAt < AUTH_MEMO_MS) return mentorAuthInflight
  mentorAuthAt = Date.now()
  mentorAuthInflight = getMentorAuthNow().catch((err) => {
    mentorAuthInflight = null
    throw err
  })
  return mentorAuthInflight
}
