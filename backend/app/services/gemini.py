"""Mentor session: voice + text via Gemini Live, text API as a fallback."""

from __future__ import annotations

import asyncio
import base64
import logging
import re
import time
import uuid
from typing import Any, AsyncIterator

from app.config import Settings
from app.services.editor_tools import (
    TOOL_DECLARATIONS,
    UserUtterances,
    changed_hunks,
    number_lines,
    validate_call,
)
from app.models import HistoryTurn, LearnerProfile, ProblemContext, SessionCard, SessionHandoff
from app.services.prompts import (
    SOCRATIC_SYSTEM_PROMPT,
    build_context_message,
    build_history_message,
    build_learner_message,
    build_session_card_message,
    build_site_message,
)

logger = logging.getLogger(__name__)

_genai_mod: Any = None
_types_mod: Any = None


def _sdk() -> tuple[Any, Any]:
    """Import the Gemini SDK once — send_audio hits this every mic chunk."""
    global _genai_mod, _types_mod
    if _genai_mod is None:
        from google import genai
        from google.genai import types

        _genai_mod = genai
        _types_mod = types
    return _genai_mod, _types_mod


EDIT_TIMEOUT_S = 12.0
# write_code waits for the student to press Apply/Decline in the panel.
WRITE_CODE_TIMEOUT_S = 90.0
MAX_LIVE_RETRIES = 3
LIVE_RETRY_DELAY_S = 1.0
# A connect that dies sooner than this is a failed start, not a later drop.
LIVE_MIN_HEALTHY_S = 20.0
INPUT_MIME = "audio/pcm;rate=16000"
_SCREENSHOT_MIMES = {"image/jpeg", "image/png", "image/webp"}
_SCREENSHOT_MAX_BYTES = 1_200_000
_LANG_BCP47 = {
    "en": "en-US",
    "es": "es-US",
    "hi": "hi-IN",
    "pt": "pt-BR",
    "fr": "fr-FR",
    "zh": "zh-CN",
    "ja": "ja-JP",
    "ko": "ko-KR",
}

# Latest editor lives on the session object. Live gets idle deltas + a
# full file on connect / run / student turn — not a dump on every keystroke.
_VOLATILE_FIELDS = {"current_code", "starter_code", "run_output"}
CODE_IDLE_S = 1.15

GREETING_PROMPT = (
    "This is a NEW problem. Use SITE and LEARNER. If they have a first name, "
    "say it once. Name the site once (LeetCode or HackerRank). Pitch to their "
    "skill level. Then, in English, calmly state the goal in plain words, then "
    "one everyday scenario or analogy that matches THIS statement (not a "
    "data-structure lecture). You may ask one short check question in the "
    "middle or at the end (e.g. walk the sample in words). No algorithm, no "
    "hint ladder, no tools, no stdlib lecture yet. About 30–45 seconds of "
    "speech unless you pause for their answer."
)
RESUME_GREETING_PROMPT = (
    "They are back on the SAME problem. Use SITE and LEARNER. First name once "
    "if you have it; name the site only if it helps. Skip the new-problem "
    "explanation. Name one specific thing already in the latest CURRENT_CODE. "
    "Ask ONE question about the next unfinished part (hint ladder rung 2–3). "
    "Do not ask them to start or initialize anything that is already written."
)
RECONNECT_NOTE = (
    "[Silent context update: do not reply to this message.] The voice "
    "connection was restored. Continue the session; do not greet again."
)
_FAIL_TOKENS = (
    "wrong answer",
    "time limit",
    "runtime error",
    "compile error",
    "memory limit",
    "output limit",
)


_DEAD_SESSION = re.compile(
    r"1011|1008|not found|expired|internal error",
    re.I,
)


def _live_session_is_dead(exc: BaseException) -> bool:
    return bool(_DEAD_SESSION.search(str(exc)))


_META_ASIDE = re.compile(
    r"(no response needed|do not speak|this only refreshes|"
    r"the user has successfully|editor_revision)",
    re.I,
)
# Gemini Live's output ASR tags silence / gaps. Not spoken words.
_LIVE_ASR_MARK = re.compile(
    r"<\s*(?:no\s*speech|noise|inaudible|unk)\s*>"
    r"|\{+\s*pause\s*\}+"
    r"|\[\s*pause\s*\]",
    re.I,
)


def _student_facing_text(text: str) -> str | None:
    """Drop Live asides and ASR control tokens that leak onto the island."""
    stripped = _LIVE_ASR_MARK.sub(" ", text)
    stripped = re.sub(r"\s+", " ", stripped).strip()
    if not stripped:
        return None
    if _META_ASIDE.search(stripped) and (
        (stripped.startswith("(") and stripped.endswith(")")) or len(stripped) < 180
    ):
        return None
    return stripped


def _run_looks_solved(run_output: str | None) -> bool:
    """Match extension looksSolved() so LeetCode Accepted celebrates too."""
    text = (run_output or "").lower()
    if not text.strip():
        return False
    if "congratulat" in text or "you have earned" in text:
        return True
    return "accepted" in text and not any(token in text for token in _FAIL_TOKENS)


class GeminiLiveSession:
    """One mentor session per WebSocket.

    Events for the panel go through ``receive()``: dicts are JSON messages, bytes
    are raw 24 kHz PCM audio from the mentor.
    """

    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._context: ProblemContext | None = None
        self._queue: asyncio.Queue[dict[str, Any] | bytes | None] = asyncio.Queue()
        self._text_client: Any = None
        self._interaction_id: str | None = None
        self._live_session: Any = None
        self._live_task: asyncio.Task | None = None
        self._live_closed = asyncio.Event()
        self._live_gave_up = False
        self._greeted = False
        self._resume_handle: str | None = None
        self._pending_edits: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._utterances = UserUtterances()
        self._last_run_output: str | None = None
        self._last_pushed_context: tuple[Any, ...] | None = None
        self._need_run_react = False
        self._history: list[HistoryTurn] = []
        self._card: SessionCard | None = None
        self._learner: LearnerProfile | None = None
        self._handoff: SessionHandoff | None = None
        self._code_revision = 0
        self._push_gen = 0
        self._push_delay_task: asyncio.Task[None] | None = None
        self._tool_tasks: set[asyncio.Task[None]] = set()
        self._announced_ready = False
        self._mentor_speaking = False
        self._auth_ok = asyncio.Event()
        self._live_ready = asyncio.Event()
        self._api_key = settings.gemini_api_key
        self._client: Any = None

    # ------------------------------------------------------------------ public

    async def start(
        self,
        context: ProblemContext | None = None,
        history: list[HistoryTurn] | None = None,
        card: SessionCard | None = None,
        learner: LearnerProfile | None = None,
        handoff: SessionHandoff | None = None,
        api_key: str | None = None,
    ) -> None:
        """Start (or restart, e.g. on a new problem) without blocking the WebSocket.

        Each call is a clean mentor: a new Live connection with no carried-over
        turns, edits, or resume handle. ``card`` (or ``history``) is memory
        for this problem.
        """
        await self._stop_live()
        self._drain_stale_events()
        self._context = context
        self._card = card
        self._history = list(card.turns if card and card.turns else (history or []))
        self._learner = learner
        self._handoff = handoff
        self._last_run_output = (context.run_output or "").strip() or None if context else None
        self._last_pushed_context = None
        self._need_run_react = False
        self._code_revision = 0
        self._push_gen += 1
        self._pending_edits.clear()
        self._utterances = UserUtterances()
        self._interaction_id = None
        self._live_closed.clear()
        self._live_gave_up = False
        self._greeted = False
        self._resume_handle = None
        self._announced_ready = False
        self._mentor_speaking = False
        self._auth_ok = asyncio.Event()
        self._client = None
        key = (api_key or "").strip() or self._settings.gemini_api_key
        self._api_key = key
        self._text_client = None

        if not self._api_key:
            logger.warning("No Gemini key (user session or GEMINI_API_KEY) — stub replies only")
            title = (context.title if context else None) or "this problem"

            async def stub_ready() -> None:
                await self._announce_ready(stub=True)
                await self._emit_text(
                    f"I can see {title}. Before coding, what are the inputs and the "
                    "exact output you need?"
                )

            self._live_task = asyncio.create_task(stub_ready())
            return
        self._live_task = asyncio.create_task(self._run_live_loop())

    def mark_authenticated(self) -> None:
        """Allow session.ready after Live is up — start() overlaps the auth call."""
        self._auth_ok.set()

    async def update_context(self, context: ProblemContext) -> None:
        """Keep the latest file. Idle deltas keep Live warm; runs flush now."""
        self._context = context
        session = self._live_session
        if session is None:
            return
        run = (context.run_output or "").strip() or None
        if run is not None and run != self._last_run_output:
            self._cancel_editor_sync()
            await self._push_context(session)
            return
        prev = self._last_pushed_context
        if prev is not None and (context.title, context.language) != (prev[0], prev[1]):
            self._cancel_editor_sync()
            await self._push_context(session)
            return
        self._schedule_editor_sync()

    async def handle_user_text(self, text: str) -> None:
        text = (text or "").strip()
        if not text:
            return
        self._utterances.add(text)
        session = await self._await_live()
        if session is not None:
            try:
                # Same pipe as editor dumps. send_client_content here starves
                # later CURRENT_CODE updates once the mic is open.
                await self._push_context(session)
                await session.send_realtime_input(text=text)
                return
            except Exception:
                logger.exception("Live text send failed; falling back to text API")
        await self._emit_text(await self._generate(self._text_with_editor(text)))

    async def handle_user_screenshot(
        self,
        image_base64: str,
        mime_type: str,
        caption: str | None,
    ) -> None:
        """Student sent a still of the problem page — show it to the model."""
        mime = (mime_type or "image/jpeg").split(";")[0].strip().lower()
        if mime not in _SCREENSHOT_MIMES:
            await self._emit_error("Screenshot must be JPEG, PNG, or WebP")
            return
        try:
            raw = base64.b64decode(image_base64, validate=True)
        except Exception:
            await self._emit_error("Screenshot was not valid base64")
            return
        if not raw or len(raw) > _SCREENSHOT_MAX_BYTES:
            await self._emit_error("Screenshot is empty or too large")
            return
        note = (caption or "").strip()
        text = (
            "[SCREENSHOT of the visible problem page. This is NOT the editor. "
            "Do not transcribe or quote code from the image — CURRENT_CODE "
            "(just refreshed) is the file. Use the image only for UI, diagrams, "
            "highlights, or panels that are not in CURRENT_CODE or RUN_OUTPUT.]\n"
            + (note if note else "They sent this picture without a note.")
        )
        self._utterances.add(note or "screenshot")
        session = await self._await_live()
        if session is not None:
            try:
                _, types = _sdk()

                await self._push_context(session)
                # Same pipe as editor dumps so mic audio is not starved.
                await session.send_realtime_input(
                    media=types.Blob(data=raw, mime_type=mime)
                )
                await session.send_realtime_input(text=text)
                logger.info("Screenshot pushed (%s bytes, %s)", len(raw), mime)
                return
            except Exception:
                logger.exception("Live screenshot send failed; falling back to text API")
        await self._emit_text(await self._generate_with_image(text, raw, mime))

    async def send_audio(self, pcm_bytes: bytes) -> None:
        session = self._live_session
        # Audio captured before Live is up (or after it gave up) is useless to the
        # model; drop it rather than stalling the WebSocket loop waiting.
        if not pcm_bytes or session is None:
            return
        try:
            # Never dump CURRENT_CODE on the mic path while the mentor is
            # talking — a realtime text frame is treated as barge-in and
            # 1011s the session. Flush the file between turns only.
            if not self._mentor_speaking:
                await self._push_context(session)
                if self._live_session is not session:
                    return
            _, types = _sdk()

            await session.send_realtime_input(
                audio=types.Blob(data=pcm_bytes, mime_type=INPUT_MIME)
            )
        except Exception as exc:
            if self._live_session is session:
                self._drop_live(session)
                logger.warning("Dropping mic audio, Live session closed: %s", exc)

    async def end_audio(self) -> None:
        session = self._live_session
        if session is None:
            return
        try:
            await session.send_realtime_input(audio_stream_end=True)
        except Exception:
            logger.debug("audio_stream_end not accepted", exc_info=True)

    def resolve_edit(self, data: dict[str, Any] | None) -> None:
        data = data or {}
        future = self._pending_edits.get(str(data.get("call_id") or ""))
        if future is not None and not future.done():
            future.set_result({k: v for k, v in data.items() if k != "call_id"})

    async def receive(self) -> AsyncIterator[dict[str, Any] | bytes]:
        while True:
            event = await self._queue.get()
            if event is None:
                break
            yield event

    async def close(self) -> None:
        await self._stop_live()
        await self._queue.put(None)
        logger.info("Mentor session closed")

    # ---------------------------------------------------------------- context

    def _system_instruction(self) -> str:
        static = (
            self._context.model_dump_json(exclude=_VOLATILE_FIELDS)
            if self._context
            else "{}"
        )
        return (
            SOCRATIC_SYSTEM_PROMPT
            + "\n\n"
            + self._site_block()
            + build_context_message(static)
            + self._learner_block()
            + self._memory_block()
        )

    def _site_block(self) -> str:
        ctx = self._context
        if ctx is None:
            return ""
        return build_site_message(ctx.platform, ctx.language) + "\n\n"

    def _learner_block(self) -> str:
        if self._learner is None:
            return ""
        return "\n\n" + build_learner_message(
            self._learner.skill_level,
            list(self._learner.skills),
            list(self._learner.spoken_languages),
            self._learner.name,
        )

    def _transcription_langs(self) -> list[str]:
        codes = ["en-US"]
        if self._learner:
            for lang in self._learner.spoken_languages:
                tag = _LANG_BCP47.get(lang)
                if tag and tag not in codes:
                    codes.append(tag)
        return codes

    def _has_prior_memory(self) -> bool:
        card = self._card
        if card is not None and (
            card.solved or card.last_coach or card.last_run or card.turns
        ):
            return True
        return bool(self._history)

    def _memory_block(self) -> str:
        card = self._card
        if card is not None and (
            card.solved or card.last_coach or card.last_run or card.turns or card.current_code
        ):
            return "\n\n" + build_session_card_message(
                solved=card.solved,
                last_run=card.last_run,
                last_coach=card.last_coach,
                language=card.language,
                current_code=card.current_code,
                turns=[(turn.role, turn.text) for turn in card.turns],
            )
        if not self._history:
            return ""
        return "\n\n" + build_history_message(
            [(turn.role, turn.text) for turn in self._history]
        )

    def _history_block(self) -> str:
        return self._memory_block()

    def _text_with_editor(self, text: str) -> str:
        """Attach CURRENT_CODE only for the text-API fallback (Live already has it)."""
        code = self._context.current_code if self._context else None
        if not code or not code.strip():
            return text
        return (
            f"{text}\n\n[EDITOR_REVISION {self._code_revision} — this is the "
            "entire file right now; ignore any older listing.]\n"
            f"```\n{number_lines(code)}\n```"
        )

    async def _announce_ready(self, *, stub: bool) -> None:
        if self._announced_ready:
            return
        try:
            await asyncio.wait_for(self._auth_ok.wait(), timeout=20.0)
        except asyncio.TimeoutError:
            logger.warning("session.ready held back — sign-in did not finish")
            return
        if self._announced_ready:
            return
        self._announced_ready = True
        await self._queue.put(
            {
                "type": "session.ready",
                "data": {
                    "stub": stub,
                    "model": self._settings.gemini_live_model,
                },
            }
        )

    def _publish_live(self, session: Any) -> None:
        self._live_session = session
        self._live_ready.set()

    def _drop_live(self, session: Any | None = None) -> None:
        if session is not None and self._live_session is not session:
            return
        self._live_session = None
        self._mentor_speaking = False
        self._live_ready.clear()

    async def _await_live(self, timeout: float = 10.0) -> Any:
        """Wait out connect / reconnect so chat is not dumped on the text API."""
        if self._live_session is not None:
            return self._live_session
        if self._live_gave_up or self._live_task is None or self._live_closed.is_set():
            return None
        try:
            await asyncio.wait_for(self._live_ready.wait(), timeout=timeout)
        except asyncio.TimeoutError:
            return None
        return self._live_session

    def _greeting_prompt(self) -> str:
        # Only "welcome back" when we actually have prior chat. A long starter
        # file (Text Alignment, etc.) is still a NEW problem if memory is empty.
        if self._has_prior_memory():
            return RESUME_GREETING_PROMPT
        extra = ""
        h = self._handoff
        if h and h.switched_problem:
            if h.previous_solved:
                prev = h.previous_title or "the last problem"
                extra = (
                    f"They just SOLVED '{prev}' and opened this new challenge. "
                    "One short well-done, then this page only — do not mention "
                    "that problem's code or approach. "
                )
            else:
                extra = (
                    "They switched challenges. Forget the previous problem's "
                    "code and hints. This page is a new task. "
                )
        return extra + GREETING_PROMPT

    def _cancel_editor_sync(self) -> None:
        self._push_gen += 1
        task, self._push_delay_task = self._push_delay_task, None
        if task and not task.done():
            task.cancel()

    def _schedule_editor_sync(self) -> None:
        self._cancel_editor_sync()
        gen = self._push_gen
        session = self._live_session

        async def later() -> None:
            try:
                await asyncio.sleep(CODE_IDLE_S)
            except asyncio.CancelledError:
                return
            if gen != self._push_gen:
                return
            live = self._live_session
            if live is None or live is not session or self._mentor_speaking:
                return
            await self._push_context(live, prefer_delta=True)

        self._push_delay_task = asyncio.create_task(later())

    def _run_coach_prompt(self, run_output: str | None) -> str:
        ctx = self._context
        if _run_looks_solved(run_output):
            nxt = (ctx.next_url if ctx else None) or ""
            nxt_title = ((ctx.next_title if ctx else None) or "").strip()
            offer = ""
            if nxt:
                named = f' “{nxt_title}”' if nxt_title else ""
                offer = (
                    f" If they want another, the next problem is{named} at {nxt}. "
                    "One short mention is enough — do not start teaching it."
                )
            return (
                "Accepted — speak to the student like a coach, one short warm "
                "sentence (e.g. \"Nice — Two Sum is done.\")."
                f"{offer} Stay on this problem until they open a different URL. "
                "Never say \"no response needed\", \"the user\", or narrate instructions."
            )
        return (
            "They just ran the code. One short coach sentence: if it failed, "
            "nudge toward the cause; if it passed, acknowledge. Never say "
            "\"no response needed\" or talk about the user in the third person."
        )

    def _format_run_update(self) -> str:
        """Run results only. Do not resend CURRENT_CODE — that is what 1011'd Live."""
        ctx = self._context
        run_output = ((ctx.run_output if ctx else None) or "").strip() or "(no run yet)"
        return (
            "[RUN_OUTPUT changed. CURRENT_CODE is unchanged; do not expect a new file.]\n"
            f"```\n{run_output}\n```\n\n"
            + self._run_coach_prompt(run_output)
        )

    def _format_editor_snapshot(self, *, speak: bool) -> str:
        ctx = self._context
        code = (ctx.current_code if ctx else None) or ""
        run_output = ((ctx.run_output if ctx else None) or "").strip() or None
        code_block = number_lines(code) if code.strip() else "(editor empty or unreadable)"
        header = (
            f"[EDITOR_REVISION {self._code_revision} — full file, one numbered line "
            "per physical line. Any lower revision is void.]"
        )
        if not speak:
            header += " Do not speak; this only refreshes what you can see."
        text = (
            f"{header}\n\n"
            f"TITLE: {ctx.title if ctx else 'unknown'}\n"
            f"LANGUAGE: {ctx.language if ctx else 'unknown'}\n"
            f"CURRENT_CODE:\n```\n{code_block}\n```\n"
            f"RUN_OUTPUT:\n```\n{run_output or '(no run yet)'}\n```"
        )
        if speak:
            text += "\n\n" + self._run_coach_prompt(run_output)
        return text

    def _format_editor_delta(self, hunks: list[str]) -> str:
        return (
            f"[EDITOR_DELTA rev={self._code_revision} — only these lines changed. "
            "Every other line of the previous revision still stands. Do not speak.]\n\n"
            + "\n\n".join(hunks)
        )

    async def _push_context(
        self, session: Any, *, force: bool = False, prefer_delta: bool = False
    ) -> None:
        """Send the latest editor + run output to Live if they changed since last push."""
        ctx = self._context
        if ctx is None:
            return
        if self._mentor_speaking and prefer_delta and not force:
            return
        code = ctx.current_code or ""
        run_output = (ctx.run_output or "").strip() or None
        new_run = run_output is not None and run_output != self._last_run_output
        fingerprint = (ctx.title, ctx.language, code, run_output)
        if not force and not new_run and fingerprint == self._last_pushed_context:
            return
        prev_code = self._last_pushed_context[2] if self._last_pushed_context else None
        speak = new_run or (force and self._need_run_react)
        code_changed = force or code != prev_code
        use_delta = (
            prefer_delta
            and not force
            and not speak
            and prev_code is not None
            and code != prev_code
        )
        hunks = changed_hunks(prev_code or "", code) if use_delta else None
        if use_delta and hunks is not None and not hunks:
            self._last_pushed_context = fingerprint
            return
        if force or code != prev_code:
            self._code_revision += 1
        self._last_pushed_context = fingerprint
        self._last_run_output = run_output
        if speak:
            self._need_run_react = True
        if use_delta and hunks:
            text = self._format_editor_delta(hunks)
            kind = " DELTA"
        elif speak and not code_changed:
            text = self._format_run_update()
            kind = " NEW RUN"
        else:
            text = self._format_editor_snapshot(speak=speak)
            kind = " NEW RUN" if speak else ""
        logger.info(
            "Context pushed: %s rev=%s (code_len=%s, run_output=%s%s)",
            ctx.title or ctx.problem_id,
            self._code_revision,
            len(code),
            len(run_output or ""),
            kind,
        )
        # After audio has started, code MUST go on the realtime pipe. Mixing
        # send_client_content with mic audio makes Live ignore later editor dumps.
        on_realtime = self._live_session is session
        try:
            if on_realtime:
                await session.send_realtime_input(text=text)
            else:
                await session.send_client_content(
                    turns={"role": "user", "parts": [{"text": text}]},
                    turn_complete=new_run,
                )
        except Exception:
            self._last_pushed_context = None
            logger.exception("Failed to push context to Live session")

    # ------------------------------------------------------------------- live

    def _live_config(self) -> Any:
        _, types = _sdk()

        return types.LiveConnectConfig(
            response_modalities=["AUDIO"],
            system_instruction=self._system_instruction(),
            # Pin English so noisy mic audio is not transcribed as another language.
            speech_config=types.SpeechConfig(language_code="en-US"),
            input_audio_transcription=types.AudioTranscriptionConfig(
                language_codes=self._transcription_langs()
            ),
            output_audio_transcription=types.AudioTranscriptionConfig(
                language_codes=["en-US"]
            ),
            # Live defaults to HIGH start-of-speech; speaker echo then cuts
            # the mentor off. Low + padding ignores brief playback bleed.
            realtime_input_config=types.RealtimeInputConfig(
                automatic_activity_detection=types.AutomaticActivityDetection(
                    start_of_speech_sensitivity=types.StartSensitivity.START_SENSITIVITY_LOW,
                    prefix_padding_ms=400,
                    silence_duration_ms=800,
                )
            ),
            # Every edit is re-sent as a message, so long sessions would otherwise
            # hit the context limit; compression trims the oldest turns.
            context_window_compression=types.ContextWindowCompressionConfig(
                sliding_window=types.SlidingWindow()
            ),
            session_resumption=types.SessionResumptionConfig(
                handle=self._resume_handle or None
            ),
            tools=[
                types.Tool(
                    function_declarations=[
                        types.FunctionDeclaration(**decl) for decl in TOOL_DECLARATIONS
                    ]
                )
            ],
        )

    async def _run_live_loop(self) -> None:
        failures = 0
        while not self._live_closed.is_set():
            started = time.monotonic()
            connected = await self._run_live_connection()
            lived = time.monotonic() - started
            if self._live_closed.is_set():
                break
            if connected and lived >= LIVE_MIN_HEALTHY_S:
                failures = 0
            else:
                failures += 1
                self._resume_handle = None
            if failures >= MAX_LIVE_RETRIES:
                self._live_gave_up = True
                await self._announce_ready(stub=True)
                await self._emit_error(
                    "Voice session keeps failing to start. Text chat still works. "
                    "Check GEMINI_LIVE_MODEL / API access."
                )
                if not self._greeted:
                    self._greeted = True
                    await self._emit_text(await self._generate(self._greeting_prompt()))
                break
            await self._queue.put(
                {"type": "session.status", "text": "Voice connection dropped — reconnecting…"}
            )
            await asyncio.sleep(LIVE_RETRY_DELAY_S * (failures + 1))

    async def _run_live_connection(self) -> bool:
        """Run one Live connection until it closes. Returns True if it connected."""
        connected = False
        try:
            client = self._live_client()
            async with client.aio.live.connect(
                model=self._settings.gemini_live_model, config=self._live_config()
            ) as session:
                connected = True
                logger.info("Gemini Live connected (%s)", self._settings.gemini_live_model)
                self._last_pushed_context = None
                await self._push_context(session, force=True)
                if not self._greeted:
                    self._greeted = True
                    await session.send_client_content(
                        turns={"role": "user", "parts": [{"text": self._greeting_prompt()}]},
                        turn_complete=True,
                    )
                elif not self._resume_handle:
                    await session.send_client_content(
                        turns={"role": "user", "parts": [{"text": RECONNECT_NOTE}]},
                        turn_complete=False,
                    )
                # Publish only after setup so audio/context don't race the greeting.
                self._publish_live(session)
                await self._announce_ready(stub=False)
                # Catch edits that arrived while the connection was being set up.
                await self._push_context(session)
                while not self._live_closed.is_set():
                    async for response in session.receive():
                        await self._handle_live_response(response)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            if not self._live_closed.is_set():
                # receive() raises once the server closes the socket; the session
                # is dead at that point, so reconnect instead of retrying it.
                logger.error("Gemini Live connection ended: %s", exc)
                if _live_session_is_dead(exc):
                    self._resume_handle = None
        finally:
            self._drop_live()
        return connected

    async def _handle_live_response(self, response: Any) -> None:
        tool_call = response.tool_call
        if tool_call is not None:
            for fc in tool_call.function_calls or []:
                # Don't block the receive loop while the extension applies the edit.
                task = asyncio.create_task(self._run_tool_call(fc))
                self._tool_tasks.add(task)
                task.add_done_callback(self._tool_tasks.discard)

        cancelled = response.tool_call_cancellation
        if cancelled is not None:
            for call_id in cancelled.ids or []:
                future = self._pending_edits.get(str(call_id))
                if future is not None and not future.done():
                    future.set_result({"ok": False, "error": "Cancelled by interruption."})

        update = response.session_resumption_update
        if update is not None and update.resumable and update.new_handle:
            self._resume_handle = update.new_handle

        sc = response.server_content
        if sc is None:
            return
        if sc.model_turn is not None:
            # With AUDIO output, text parts are the model's thoughts; the spoken
            # words arrive via output_transcription instead.
            for part in sc.model_turn.parts or []:
                blob = part.inline_data
                if blob is not None and blob.data:
                    self._mentor_speaking = True
                    await self._queue.put(bytes(blob.data))
        if sc.interrupted:
            self._mentor_speaking = False
            await self._queue.put({"type": "audio.interrupted"})
        if sc.input_transcription is not None and sc.input_transcription.text:
            self._utterances.add(sc.input_transcription.text)
            await self._queue.put(
                {"type": "transcript.partial", "text": sc.input_transcription.text}
            )
        if sc.output_transcription is not None and sc.output_transcription.text:
            self._need_run_react = False
            await self._emit_text(sc.output_transcription.text)
        if sc.turn_complete:
            self._need_run_react = False
            self._mentor_speaking = False
            await self._queue.put({"type": "audio.end"})
            live = self._live_session
            if live is not None:
                await self._push_context(live, prefer_delta=True)

    async def _run_tool_call(self, fc: Any) -> None:
        name = fc.name or ""
        args = dict(fc.args or {})
        call_id = fc.id or uuid.uuid4().hex
        logger.info("Tool call %s %s", name, {k: v for k, v in args.items() if k != "code"})

        code = self._context.current_code if self._context else None
        payload, rejection = validate_call(name, args, self._utterances, current_code=code)
        if rejection:
            result: dict[str, Any] = {"ok": False, "error": rejection}
        else:
            assert payload is not None
            result = await self._request_edit(call_id, payload)
        if result.get("error") == "Cancelled by interruption.":
            return

        session = self._live_session
        if session is None:
            return
        try:
            _, types = _sdk()

            await session.send_tool_response(
                function_responses=[
                    types.FunctionResponse(id=fc.id or call_id, name=name, response=result)
                ]
            )
        except Exception:
            logger.exception("send_tool_response failed")

    async def _request_edit(self, call_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending_edits[call_id] = future
        await self._queue.put({"type": "editor.edit", "data": {"call_id": call_id, **payload}})
        timeout = (
            WRITE_CODE_TIMEOUT_S
            if payload["action"] in {"write_code", "request_screenshot"}
            else EDIT_TIMEOUT_S
        )
        try:
            return await asyncio.wait_for(future, timeout=timeout)
        except asyncio.TimeoutError:
            if payload["action"] == "request_screenshot":
                return {
                    "ok": False,
                    "error": (
                        "They did not share the tab in time. Tell them you cannot see "
                        "that part of the page unless they tap Share tab in the panel."
                    ),
                }
            return {"ok": False, "error": "The editor did not respond in time."}
        finally:
            self._pending_edits.pop(call_id, None)

    def _drain_stale_events(self) -> None:
        """Drop queued audio/text from a previous problem's session."""
        while not self._queue.empty():
            event = self._queue.get_nowait()
            if event is None:
                # close() already ran; keep the sentinel so receive() still ends.
                self._queue.put_nowait(None)
                break

    async def _stop_live(self) -> None:
        self._cancel_editor_sync()
        self._live_closed.set()
        self._live_ready.clear()
        self._live_session = None
        for future in self._pending_edits.values():
            if not future.done():
                future.set_result({"ok": False, "error": "Session closed."})
        for tool_task in list(self._tool_tasks):
            tool_task.cancel()
        self._tool_tasks.clear()
        task, self._live_task = self._live_task, None
        if task and not task.done():
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

    # ------------------------------------------------------------ text / misc

    def _live_client(self) -> Any:
        if self._client is None:
            genai, _ = _sdk()
            self._client = genai.Client(
                api_key=self._api_key,
                http_options={"api_version": "v1alpha"},
            )
        return self._client

    async def _generate(self, user_text: str) -> str:
        """Text-only fallback when Live is unavailable."""
        if not self._api_key:
            return "Good — what edge case would break your approach?"
        if self._text_client is None:
            genai, _ = _sdk()
            self._text_client = genai.Client(api_key=self._api_key)
        prompt = (
            user_text
            + "\n\n[Current problem context JSON]\n"
            + (self._context.model_dump_json() if self._context else "{}")
        )
        try:
            kwargs: dict[str, Any] = {
                "model": self._settings.gemini_model,
                "input": prompt,
                "system_instruction": SOCRATIC_SYSTEM_PROMPT + self._history_block(),
            }
            if self._interaction_id:
                kwargs["previous_interaction_id"] = self._interaction_id
            interaction = await self._text_client.aio.interactions.create(**kwargs)
            self._interaction_id = getattr(interaction, "id", None) or self._interaction_id
            reply = (getattr(interaction, "output_text", None) or "").strip()
            return reply or "I'm here — restate the problem in your own words."
        except Exception:
            logger.exception("interactions.create failed")
            return "API error — check your key/model, then try again."

    async def _generate_with_image(self, user_text: str, image: bytes, mime_type: str) -> str:
        if not self._api_key:
            return "I got the screenshot. What on the page should we look at first?"
        if self._text_client is None:
            genai, _ = _sdk()
            self._text_client = genai.Client(api_key=self._api_key)
        try:
            _, types = _sdk()

            response = await self._text_client.aio.models.generate_content(
                model=self._settings.gemini_model,
                contents=[
                    types.Content(
                        role="user",
                        parts=[
                            types.Part.from_bytes(data=image, mime_type=mime_type),
                            types.Part.from_text(
                                text=user_text
                                + "\n\n[Current problem context JSON]\n"
                                + (self._context.model_dump_json() if self._context else "{}")
                            ),
                        ],
                    )
                ],
                config=types.GenerateContentConfig(
                    system_instruction=SOCRATIC_SYSTEM_PROMPT + self._history_block(),
                ),
            )
            reply = (getattr(response, "text", None) or "").strip()
            return reply or "I can see the screenshot — what should we look at first?"
        except Exception:
            logger.exception("generate_content with screenshot failed")
            return "I received the screenshot but could not read it. Describe what you want me to look at."

    async def _emit_text(self, text: str) -> None:
        visible = _student_facing_text(text)
        if not visible:
            return
        await self._queue.put({"type": "mentor.text", "text": visible})

    async def _emit_error(self, error: str) -> None:
        await self._queue.put({"type": "session.error", "error": error})
