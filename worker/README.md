# Mentor gateway on Cloudflare Workers

TypeScript port of `backend/` (FastAPI) to Workers + Durable Objects, plus the
server-side timer and minute metering. The WebSocket protocol is unchanged, so
the extension only needs a new `WS_URL`. Two new server messages were added:
`session.timer` and `session.limit`.

## How it fits together

```
extension ──wss──▶ Worker /ws/mentor ──▶ MentorSession DO (one per socket)
                                          ├─ outbound wss ──▶ Gemini Live
                                          ├─ UserSlot DO (one per user: one live tab)
                                          └─ D1: users, monthly_usage, sessions
```

| Python | TypeScript |
|---|---|
| `main.py`, `routers/health.py`, `routers/metrics.py` | `src/index.ts` |
| `routers/mentor_ws.py` | `src/durable/mentorSession.ts` |
| `services/gemini.py` | `src/mentor/session.ts`, `src/mentor/text.ts`, `src/gemini/live.ts`, `src/gemini/text.ts` |
| `services/prompts.py` | `src/prompts.ts` (checked to give identical text) |
| `services/editor_tools.py` | `src/editorTools.ts` (`difflib` → `diff`) |
| `auth/principals.py` | `src/auth.ts` (`firebase-admin` → `jose`) |
| `live_slots.py` | `src/durable/userSlot.ts` |
| `metrics/presence.py` | D1 queries in `src/index.ts` |
| `models.py`, `config.py` | `src/models.ts`, `src/env.ts`, `wrangler.toml` |
| (new) | `src/metering.ts`, `migrations/0001_init.sql` |

## Plans and the clock

- **Trial:** `TRIAL_MINUTES` (5) for the lifetime of the account. A Google-only
  sign-in is matched to an existing account by email, so it can't reset the trial.
- **Pro:** `PRO_MONTHLY_MINUTES` per UTC month (300 is a placeholder until the
  real cost per minute is known). Set `users.plan = 'pro'` and `pro_until`.
- **BYOK:** the student's key arrives in `session.start`, is kept in memory for
  that socket only, and is never stored or logged. Not counted against minutes.
- Every session is capped at `SESSION_MAX_MINUTES` (20).

The clock starts when the mentor is ready (Live connected, or text-only mode),
not while connecting. The Durable Object sends `session.timer` every second,
writes to D1 every 60 s and at the end, and at zero sends `session.limit` and
closes the socket with code 4402. Other close codes: 4401 sign-in failed,
4000 replaced by another tab.

## Gemini Live

Raw JSON over WebSocket (the Python SDK doesn't run on Workers). The key goes
in the `x-goog-api-key` header, never the URL. A Live connection lasts about 10
minutes: on `goAway` the object reconnects at once with the resume handle, so a
20-minute session survives it. A rejected key fails fast instead of retrying.

## Run locally

```bash
cd worker
npm install
cp .dev.vars.example .dev.vars        # add GEMINI_API_KEY
npm run db:migrate:local
npm run dev                           # ws://localhost:8787/ws/mentor
```

Build the extension against it by setting `VITE_WS_URL=ws://localhost:8787/ws/mentor` in `extension/.env.localdev` and running `npm run build:local`.

## Deploy

```bash
npx wrangler d1 create hackable       # paste database_id into wrangler.toml
npm run db:migrate:remote
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put HACKABLEAI_TOKEN   # optional; must match the extension
npm run deploy
```

Then set `ALLOWED_ORIGINS=chrome-extension://<your extension id>` in
`wrangler.toml` once the Web Store id is fixed.

## Checks

`npm run typecheck` and `npm test` (unit tests for the guardrails, diffing and
plan maths).
