/** Must match backend HACKABLEAI_TOKEN. Not a Gemini key. */
export const GATEWAY_TOKEN = 'change-me-local'

export const WS_URL = 'ws://127.0.0.1:8000/ws/mentor'

/**
 * Chrome App OAuth client from Google Cloud (type: Chrome app, this extension id).
 * Also paste the same value into public/manifest.json → oauth2.client_id.
 * Item ID for this unpacked build: ajjbkdgggklpfnekfffklnicclcdejkn
 */
export const GOOGLE_OAUTH_CLIENT_ID =
  '84714981930-oqo15f15j86tif8k2i0deqmgi6028n3f.apps.googleusercontent.com'

export function isGoogleOauthConfigured(): boolean {
  return (
    GOOGLE_OAUTH_CLIENT_ID.includes('.apps.googleusercontent.com') &&
    !GOOGLE_OAUTH_CLIENT_ID.startsWith('YOUR_CLIENT_ID')
  )
}

/** Public Firebase web config (safe to ship; restrict the key in Google Cloud). */
export const firebaseConfig = {
  apiKey: 'AIzaSyDUC6ixmXB2zZnDd9fjSyplgK7IDS2n_3U',
  authDomain: 'hackable-ai.firebaseapp.com',
  projectId: 'hackable-ai',
  storageBucket: 'hackable-ai.firebasestorage.app',
  messagingSenderId: '799449367752',
  appId: '1:799449367752:web:81d8624336d6cfb51011fd',
}

export function isFirebaseConfigured(): boolean {
  return Boolean(firebaseConfig.projectId && firebaseConfig.apiKey)
}
