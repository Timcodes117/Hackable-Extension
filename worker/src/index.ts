/**
 * Worker entry. Port of backend/app/main.py and its routers.
 *   GET /health            config check
 *   GET /metrics/presence  DAU + live sessions (X-Hackableai-Token)
 *   GET /ws/mentor         WebSocket, handed to a fresh MentorSession Durable Object
 */

import { isDebug, type Env } from './env'

export { MentorSession } from './durable/mentorSession'
export { UserSlot } from './durable/userSlot'
export { CodeRunner } from './runner/container'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

export function originAllowed(env: Env, origin: string | null): boolean {
  const list = (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean)
  if (list.length) return origin !== null && list.includes(origin)
  if (origin?.startsWith('chrome-extension://')) return true
  return isDebug(env)
}

async function presence(env: Env): Promise<Record<string, unknown>> {
  const now = Date.now()
  const nowS = Math.floor(now / 1000)
  const day = new Date(now).toISOString().slice(0, 10)
  const dayStart = Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000)
  const maxS = Number(env.SESSION_MAX_MINUTES || 20) * 60 + 300
  const [dau, live] = await env.DB.batch<{ n: number }>([
    env.DB.prepare('SELECT COUNT(DISTINCT uid) AS n FROM sessions WHERE started_at >= ?').bind(dayStart),
    env.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE ended_at IS NULL AND started_at >= ?').bind(nowS - maxS),
  ])
  return {
    as_of: new Date(now).toISOString(),
    day,
    dau: dau?.results[0]?.n ?? 0,
    concurrent_sessions: live?.results[0]?.n ?? 0,
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname === '/health') {
      return json({
        status: 'ok',
        gemini_configured: Boolean(env.GEMINI_API_KEY),
        model: env.GEMINI_MODEL,
        live_model: env.GEMINI_LIVE_MODEL,
        auth_required: true,
      })
    }

    if (url.pathname === '/metrics/presence') {
      const expected = (env.HACKABLEAI_TOKEN ?? '').trim()
      if (!expected || (request.headers.get('X-Hackableai-Token') ?? '').trim() !== expected) {
        return json({ detail: 'Invalid gateway token' }, 401)
      }
      return json(await presence(env))
    }

    if (url.pathname === '/ws/mentor') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket', { status: 426 })
      }
      if (!originAllowed(env, request.headers.get('Origin'))) {
        return new Response('Origin not allowed', { status: 403 })
      }
      // One object per socket. Sign-in arrives in session.start, so the
      // per-user slot is claimed from inside the object.
      const stub = env.MENTOR_SESSION.get(env.MENTOR_SESSION.newUniqueId())
      return stub.fetch(request)
    }

    return new Response('Not found', { status: 404 })
  },
} satisfies ExportedHandler<Env>
