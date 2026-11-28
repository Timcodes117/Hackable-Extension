# Backend (FastAPI)

Socratic voice mentor gateway. The Chrome extension streams problem context + mic audio over WebSocket; this service will proxy to Gemini Live (stubbed for local plumbing today).

## Setup

```bash
cd backend
python -m venv .venv

# Windows
.venv\Scripts\activate

# macOS / Linux
# source .venv/bin/activate

pip install -r requirements.txt
copy .env.example .env   # or: cp .env.example .env
```

Put your key in `.env` as `GEMINI_API_KEY=...` when you are ready for Live. Without it, sessions still work in stub mode.

## Run

```bash
uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
```

- Health: `GET http://localhost:8000/health`
- Mentor socket: `ws://localhost:8000/ws/mentor`

## WebSocket protocol

Text frames are JSON control messages. Binary frames are raw PCM audio
(s16le mono): 16 kHz mic audio from the client, 24 kHz mentor audio from the server.

**Client → server**

| type | payload |
|------|---------|
| `session.start` | optional `context` (`ProblemContext`) |
| `context.update` | `context` |
| `user.message` | `text` |
| `audio.end` | — |
| `editor.result` | `data` (`call_id` + edit result) |
| `ping` | — |

**Server → client**

| type | payload |
|------|---------|
| `session.ready` | `data.stub`, `data.model` |
| `session.error` | `error` |
| `mentor.text` | `text` (streamed transcript of the mentor) |
| `transcript.partial` | `text` (what the student said) |
| `audio.end` | — (mentor turn finished) |
| `audio.interrupted` | — (student barged in; drop queued audio) |
| `editor.edit` | `data` (edit for the extension to apply) |
| `pong` | — |

## Layout

```text
app/
  main.py      # FastAPI app + /health
  config.py    # settings from .env
  models.py    # ProblemContext + WS messages
  prompts.py   # Socratic system prompt
  gemini.py    # Live session stub → real proxy next
  ws.py        # /ws/mentor
```
