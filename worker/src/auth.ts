/**
 * Who may use the mentor gateway. Port of backend/app/auth/principals.py.
 *
 * Identity is a Firebase ID token (preferred, verified locally with jose
 * against Google's public keys) or a Google access token from chrome.identity
 * (checked against Google's userinfo endpoint). The optional gateway token is
 * shipped inside the extension, so it only keeps out casual callers.
 */

import { createRemoteJWKSet, jwtVerify } from 'jose'
import { isDebug, type Env } from './env'

const FIREBASE_JWKS = createRemoteJWKSet(
  new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'),
)
const USERINFO_URL = 'https://www.googleapis.com/oauth2/v3/userinfo'
const AUTH_TTL_MS = 8 * 60 * 1000

export interface Principal {
  uid: string
  email: string | null
  source: 'firebase' | 'google' | 'gateway_dev'
}

export class AuthError extends Error {}

export interface AuthInput {
  gatewayToken: string | null
  idToken: string | null
  googleAccessToken: string | null
}

// Per-isolate cache, same idea as the Python one.
const cache = new Map<string, { at: number; principal: Principal }>()

async function cacheKey(input: AuthInput): Promise<string> {
  const raw = `${input.gatewayToken ?? ''}\0${input.idToken ?? ''}\0${input.googleAccessToken ?? ''}`
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function remember(key: string, principal: Principal): Principal {
  cache.set(key, { at: Date.now(), principal })
  if (cache.size > 256) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  return principal
}

function checkGateway(env: Env, token: string | null): void {
  const expected = (env.HACKABLEAI_TOKEN ?? '').trim()
  if (!expected) return
  if ((token ?? '').trim() !== expected) throw new AuthError('Invalid or missing gateway token')
}

export async function verifyFirebase(env: Env, idToken: string): Promise<Principal> {
  const projectId = env.FIREBASE_PROJECT_ID
  try {
    const { payload } = await jwtVerify(idToken, FIREBASE_JWKS, {
      issuer: `https://securetoken.google.com/${projectId}`,
      audience: projectId,
      algorithms: ['RS256'],
      clockTolerance: 60,
    })
    const uid = String(payload.sub ?? '')
    if (!uid) throw new AuthError('Firebase token missing uid')
    const authTime = Number(payload.auth_time ?? 0)
    if (authTime && authTime > Date.now() / 1000 + 60) throw new AuthError('Firebase token auth_time is in the future')
    const email = typeof payload.email === 'string' ? payload.email : null
    return { uid, email, source: 'firebase' }
  } catch (err) {
    if (err instanceof AuthError) throw err
    console.warn('Firebase verify failed:', (err as Error).message)
    throw new AuthError('Invalid Firebase ID token')
  }
}

async function verifyGoogleAccess(accessToken: string): Promise<Principal> {
  let res: Response
  try {
    res = await fetch(USERINFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(8000),
    })
  } catch {
    throw new AuthError('Could not reach Google to verify sign-in — try again')
  }
  if (res.status !== 200) throw new AuthError('Google sign-in expired — open setup and sign in again')
  const data = (await res.json()) as { sub?: string; email?: string }
  const uid = String(data.sub ?? '')
  if (!uid) throw new AuthError('Google profile missing subject')
  return { uid, email: data.email ?? null, source: 'google' }
}

/**
 * Gateway lock first, then Firebase / Google identity.
 *
 * Note: Firebase uids and Google `sub` ids are different strings for the same
 * person. Usage is keyed by whichever one signed in, so the extension should
 * send a Firebase ID token whenever it can (it already does).
 */
export async function authenticate(env: Env, input: AuthInput): Promise<Principal> {
  checkGateway(env, input.gatewayToken)
  const key = await cacheKey(input)
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < AUTH_TTL_MS) return hit.principal

  const google = input.googleAccessToken?.trim() || null
  const firebase = input.idToken?.trim() || null
  if (firebase && env.FIREBASE_PROJECT_ID) {
    try {
      return remember(key, await verifyFirebase(env, firebase))
    } catch (err) {
      if (!google) throw err
      console.warn(`${(err as Error).message}; falling back to Google access token`)
    }
  }
  if (google) return remember(key, await verifyGoogleAccess(google))
  if (isDebug(env) && (env.HACKABLEAI_TOKEN ?? '').trim() && input.gatewayToken) {
    return { uid: 'dev-local', email: null, source: 'gateway_dev' }
  }
  throw new AuthError('Sign in with Google required')
}
