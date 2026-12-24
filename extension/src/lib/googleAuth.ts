import {
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithCredential,
  signOut,
  type User,
} from 'firebase/auth/web-extension'
import { IS_LOCAL_SERVER, isFirebaseConfigured, isGoogleOauthConfigured } from './appConfig'
import { getFirebaseAuth } from './firebaseApp'

const AUTH_CACHE = 'googleAuth'
// Only a cap: this settles as soon as Firebase has read its saved user.
const FIREBASE_WAIT_MS = 3000
const OFFLINE_MESSAGE = 'Could not reach Google to check your sign-in. Check your connection and try again.'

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

function isNetworkError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'auth/network-request-failed')
}

async function firebaseUserFromGoogleToken(accessToken: string): Promise<User> {
  try {
    const cred = GoogleAuthProvider.credential(null, accessToken)
    return (await signInWithCredential(getFirebaseAuth(), cred)).user
  } catch (err) {
    console.warn('[hackableai] Firebase Auth rejected the Chrome Google token', err)
    if (isNetworkError(err)) throw new Error(OFFLINE_MESSAGE)
    // Chrome keeps handing out a dead token until it is removed from its cache.
    await chrome.identity.removeCachedAuthToken({ token: accessToken }).catch(() => undefined)
    throw new Error('Google sign-in could not be confirmed. Try again.')
  }
}

/**
 * Minutes are counted per Firebase account, so when Firebase is configured a
 * Google id must never stand in for the uid.
 */
async function sessionFromGoogleToken(accessToken: string): Promise<GoogleSession> {
  if (isFirebaseConfigured()) {
    return sessionFromFirebase(await firebaseUserFromGoogleToken(accessToken), accessToken)
  }
  if (memory?.uid) return { ...memory, accessToken }
  const profile = await googleUserInfo(accessToken)
  return { ...profile, accessToken }
}

async function peekSignedInGoogleNow(): Promise<GoogleSession | null> {
  const cached = await readCachedGoogle()

  if (isFirebaseConfigured()) {
    const user = await currentFirebaseUser().catch(() => null)
    if (user) {
      try {
        const session = await sessionFromFirebase(user)
        await rememberSession(session)
        return session
      } catch (err) {
        // Offline is still signed in; a revoked or disabled account is not.
        if (isNetworkError(err)) return { uid: user.uid, email: user.email || '', name: user.displayName || '' }
      }
    }
  }

  const accessToken = await silentAccessToken()
  if (accessToken) {
    try {
      const session = await sessionFromGoogleToken(accessToken)
      await rememberSession(session)
      return session
    } catch {
      /* token cached but sign-in or profile read failed */
    }
  }

  // A remembered name without a token can't start a session.
  return isFirebaseConfigured() && isGoogleOauthConfigured() ? null : cached
}

/** Cached Chrome / Firebase session without opening a popup. */
export function peekSignedInGoogle(): Promise<GoogleSession | null> {
  if (peekInflight) return peekInflight
  peekInflight = peekSignedInGoogleNow().finally(() => {
    peekInflight = null
  })
  return peekInflight
}

/**
 * Interactive Google sign-in for setup. Reuses a live session unless `fresh`,
 * which is for when the server has just refused that session.
 */
export async function signInWithGoogle({ fresh = false } = {}): Promise<GoogleSession> {
  if (fresh) {
    // Drop the refused tokens; signing in below replaces the Firebase user.
    await clearCachedSession()
    await chrome.identity.clearAllCachedAuthTokens()
  } else {
    const existing = await peekSignedInGoogle()
    if (existing?.uid) return existing
  }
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

export type MentorAuth = { googleAccessToken?: string; idToken?: string }

/** No usable sign-in. The student has to sign in again before a session can start. */
export class SignInRequiredError extends Error {
  constructor() {
    super('Sign-in needed. Tap the mic to sign in with Google again.')
  }
}

let mentorAuthInflight: Promise<MentorAuth> | null = null

async function firebaseIdToken(): Promise<string> {
  let user = await currentFirebaseUser()
  if (!user) {
    const accessToken = await silentAccessToken()
    if (!accessToken) throw new SignInRequiredError()
    user = await firebaseUserFromGoogleToken(accessToken)
  }
  try {
    return await user.getIdToken()
  } catch (err) {
    if (isNetworkError(err)) throw new Error(OFFLINE_MESSAGE)
    throw new SignInRequiredError()
  }
}

async function getMentorAuthNow(): Promise<MentorAuth> {
  if (isFirebaseConfigured() && isGoogleOauthConfigured() && !IS_LOCAL_SERVER) {
    return { idToken: await firebaseIdToken() }
  }
  // Local development: the FastAPI server may not be able to check Firebase
  // tokens, so send whatever is available and let it decide.
  const [idToken, googleAccessToken] = await Promise.all([
    isFirebaseConfigured() ? firebaseIdToken().catch(() => undefined) : undefined,
    silentAccessToken(),
  ])
  return { googleAccessToken: googleAccessToken || undefined, idToken }
}

/** Silent tokens for session.start. Never opens a popup; throws when sign-in is needed. */
export function getMentorAuth(): Promise<MentorAuth> {
  // Only calls that overlap share a result: Firebase caches its own token, and
  // a failed or empty result must not outlive a fresh sign-in.
  mentorAuthInflight ??= getMentorAuthNow().finally(() => {
    mentorAuthInflight = null
  })
  return mentorAuthInflight
}
