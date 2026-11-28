import { initializeApp, getApps, type FirebaseApp } from 'firebase/app'
import { getAuth, initializeAuth, indexedDBLocalPersistence, type Auth } from 'firebase/auth/web-extension'
import { firebaseConfig } from './appConfig'

let app: FirebaseApp | null = null
let auth: Auth | null = null

export function getFirebaseApp(): FirebaseApp {
  if (!app) {
    app = getApps()[0] ?? initializeApp(firebaseConfig)
  }
  return app
}

export function getFirebaseAuth(): Auth {
  if (!auth) {
    const firebaseApp = getFirebaseApp()
    try {
      auth = initializeAuth(firebaseApp, { persistence: indexedDBLocalPersistence })
    } catch {
      auth = getAuth(firebaseApp)
    }
  }
  return auth
}
