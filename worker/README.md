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
                                          ├─ CodeRunner DO ──▶ sandbox container (no network)
                                          └─ D1: users, monthly_usage, sessions, reference_solutions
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

## Code runner

Python 3, JavaScript, Java and C++ (`runner/`, one image). The code is in
`src/runner/`; `RunnerSession` ties it to the coach.

1. **Solve once.** When a problem opens, the text model writes a solution, an
   independent brute-force checker and edge cases. Both run on the statement's
   examples, and an edge case is kept only if they agree. The result is stored in
   `reference_solutions` for every student. The key is a hash of the problem
   text, so a tampered page can't change what others get. The coach receives the
   approach as a private `[VERIFIED` note, never the code. After three failed
   tries the problem is marked failed for 7 days and the coach works as before.
2. **Coach without running.** While the student types, nothing runs.
3. **Diagnose a failure.** The site's own Run/Submit result is read first. Only if
   it failed does the student's code run, on the site's failing case, the examples
   and the stored edge cases. The coach speaks from the `[TEST_REPORT`.

Not supported yet: design problems (LRU Cache), problems with a custom judge,
other languages, Python 2. There the coach works as before and claims nothing.

| Limit | Value |
|---|---|
| Per test | 2 s of CPU (Java 5 s), up to 4x that on the clock because `basic` has a quarter core; 256 MB |
| Per batch | about 60 s, and it stops after the first time-out |
| Runs | 10 a minute, 30 a session, 200 a user a day; never taken from voice minutes |
| Sandbox | no network, unprivileged user, stops 15 s after the last run |

Student code and solutions being checked use separate sandboxes, and expected
answers never enter either one.

Containers need the **Workers Paid** plan. To deploy without the runner, remove
the `CODE_RUNNER` binding and the `[[containers]]` block from `wrangler.toml`.

## Run locally

```bash
cd worker
npm install
cp .dev.vars.example .dev.vars        # add GEMINI_API_KEY
npm run db:migrate:local
npm run dev                           # ws://localhost:8787/ws/mentor
```

The code runner needs Docker running. Without it, add
`enable_containers = false` under `[dev]` in `wrangler.toml`.

Build the extension against it by setting `VITE_WS_URL=ws://localhost:8787/ws/mentor` in `extension/.env.localdev` and running `npm run build:local`.

## Deploy

```bash
npx wrangler d1 create hackable       # paste database_id into wrangler.toml
npm run db:migrate:remote
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put HACKABLEAI_TOKEN   # optional; must match the extension
npm run deploy                        # builds the runner image, so Docker must be running
```

Then set `ALLOWED_ORIGINS=chrome-extension://<your extension id>` in
`wrangler.toml` once the Web Store id is fixed.

## Checks

`npm run typecheck` and `npm test`. The runner image has its own tests, run at the
production size:

```bash
cd runner && docker build -t hk-runner .
docker run --rm --cpus 0.25 --memory 1g --network none -v "$PWD/test:/test:ro" hk-runner \
  python3 -B -m unittest discover -s /test
```
