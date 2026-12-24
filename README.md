# hackableai

Socratic mentor for coding practice (HackerRank first), from tryhackable. Chrome extension reads the problem from the page; FastAPI backend calls Gemini so guidance stays Socratic.

## Monorepo

```text
extension/   # Chrome MV3 floating island + HackerRank and LeetCode adapters
backend/     # FastAPI WebSocket mentor gateway
```

## Quick start

### 1. Backend

```bash
cd backend
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
copy .env.example .env
# put GEMINI_API_KEY in .env (never in .env.example)
uvicorn app.main:app --reload --host 127.0.0.1 --port 8000
```

### 2. Extension

```bash
cd extension
npm install
npm run build:local   # talks to the local backend at ws://127.0.0.1:8000
```

For a store build against the Cloudflare Worker, copy
`extension/.env.production.local.example` to `extension/.env.production.local`,
put the Worker's `wss://` URL in it, and run `npm run build`. The build fails
without a `wss://` URL, so it can't ship pointing at localhost.

Load `extension/dist` as an unpacked extension in Chrome, open a HackerRank challenge, click **Try Hackable**, then tap the mic to start the mentor.

## Architecture (MVP)

- Extension adapters → `ProblemContext`
- WebSocket `ws://127.0.0.1:8000/ws/mentor`
- **Text:** `generate_content` · **Voice:** Gemini Live (PCM 16 kHz in / 24 kHz out)

### Context sync (business logic)

The FE does **not** attach problem+code to every audio chunk.

| When | What is sent |
|------|----------------|
| `session.start` | Full `ProblemContext` once |
| Before each **Send** / **Talk** | Fresh extract → `context.update` |
| Each `user.message` / voice turn | Backend uses **last stored** context |

Backend keeps the latest context in memory and injects it into text prompts / Live updates. Editor changes are picked up on the next turn, not continuously.

Practice / prep only — not for proctored employer assessments.

## Auth (local)

1. Copy `backend/.env.example` → `backend/.env`. Set `HACKABLEAI_TOKEN` to the same value as `GATEWAY_TOKEN` in `extension/src/lib/appConfig.ts`.
2. Bind is `127.0.0.1` so the mentor is not an open LAN proxy.
3. **Get started with Google:** create a Chrome-app OAuth client in Google Cloud, put the client id in `extension/public/manifest.json` (`oauth2.client_id`) and `GOOGLE_OAUTH_CLIENT_ID` in `appConfig.ts`. Until you do, setup continues as `dev-local` (DEBUG only).
4. Optional: `FIREBASE_PROJECT_ID` + a service account so `session.start` can send a Firebase ID token later.
5. `GET /health` and `GET /metrics/presence` (header `X-Hackableai-Token`) report DAU and concurrent sockets.
