import { beforeEach, expect, test, vi } from 'vitest'

type FakeUser = { uid: string; email: string; displayName: string; getIdToken: () => Promise<string> }

const user: FakeUser = { uid: 'firebase-uid', email: 'a@b.c', displayName: 'Ada', getIdToken: async () => 'id-token' }
const auth: { currentUser: FakeUser | null } = { currentUser: null }
const signInWithCredential = vi.fn()

vi.mock('firebase/app', () => ({ getApps: () => [], initializeApp: () => ({}) }))
vi.mock('firebase/auth/web-extension', () => ({
  GoogleAuthProvider: { credential: () => ({}) },
  getAuth: () => auth,
  initializeAuth: () => auth,
  indexedDBLocalPersistence: {},
  onAuthStateChanged: (_auth: unknown, cb: (u: FakeUser | null) => void) => {
    queueMicrotask(() => cb(auth.currentUser))
    return () => undefined
  },
  signInWithCredential: (...args: unknown[]) => signInWithCredential(...args),
  signOut: async () => undefined,
}))

let chromeToken = ''
let stored: Record<string, unknown> = {}

beforeEach(() => {
  auth.currentUser = null
  chromeToken = ''
  stored = {}
  signInWithCredential.mockReset()
  vi.resetModules()
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.stubGlobal('chrome', {
    identity: {
      getAuthToken: async () => ({ token: chromeToken }),
      removeCachedAuthToken: async () => undefined,
      clearAllCachedAuthTokens: async () => undefined,
    },
    storage: {
      local: {
        get: async () => stored,
        set: async (v: Record<string, unknown>) => void Object.assign(stored, v),
        remove: async () => void (stored = {}),
      },
    },
  })
})

test('sends only the Firebase token', async () => {
  auth.currentUser = user
  chromeToken = 'google-token'
  const { getMentorAuth } = await import('../src/lib/googleAuth')
  expect(await getMentorAuth()).toEqual({ idToken: 'id-token' })
})

test('no sign-in asks for one, and works right after signing in', async () => {
  const { SignInRequiredError, getMentorAuth } = await import('../src/lib/googleAuth')
  await expect(getMentorAuth()).rejects.toBeInstanceOf(SignInRequiredError)
  auth.currentUser = user
  expect(await getMentorAuth()).toEqual({ idToken: 'id-token' })
})

test('a remembered profile without a token is not signed in', async () => {
  stored = { googleAuth: { uid: 'firebase-uid', email: 'a@b.c', name: 'Ada' } }
  const { peekSignedInGoogle } = await import('../src/lib/googleAuth')
  expect(await peekSignedInGoogle()).toBeNull()
})

test('never falls back to the Google id when Firebase rejects the token', async () => {
  chromeToken = 'google-token'
  signInWithCredential.mockRejectedValue({ code: 'auth/invalid-credential' })
  const { signInWithGoogle } = await import('../src/lib/googleAuth')
  await expect(signInWithGoogle()).rejects.toThrow('could not be confirmed')
  expect(stored).toEqual({})
})
