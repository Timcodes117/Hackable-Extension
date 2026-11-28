from typing import Any, Literal

from pydantic import BaseModel, Field


class ProblemContext(BaseModel):
    """Normalized problem + editor state from a site adapter."""

    platform: Literal["hackerrank", "leetcode", "unknown"] = "unknown"
    problem_id: str | None = None
    title: str | None = None
    difficulty: str | None = None
    tags: list[str] = Field(default_factory=list)
    description_text: str | None = None
    examples: list[str] = Field(default_factory=list)
    constraints: list[str] = Field(default_factory=list)
    language: str | None = None
    starter_code: str | None = None
    current_code: str | None = None
    # Text of the Run Code / test results panel ("terminal") if visible.
    run_output: str | None = None
    # Hidden code the platform runs around the editor (imports, stdin driver).
    harness_code: str | None = None
    url: str | None = None
    next_url: str | None = Field(default=None, max_length=500)
    next_title: str | None = Field(default=None, max_length=200)


class HistoryTurn(BaseModel):
    """One turn of an earlier chat on the same problem."""

    role: Literal["mentor", "student"]
    text: str = Field(max_length=2000)


class SessionCard(BaseModel):
    """Compact memory for a problem. Not the live editor — CURRENT_CODE is."""

    solved: bool = False
    last_run: str | None = Field(default=None, max_length=400)
    last_coach: str | None = Field(default=None, max_length=400)
    language: str | None = Field(default=None, max_length=40)
    current_code: str | None = Field(default=None, max_length=12_000)
    turns: list[HistoryTurn] = Field(default_factory=list, max_length=6)


class SessionHandoff(BaseModel):
    """Set when the student moves from one challenge to another on an open socket."""

    switched_problem: bool = False
    previous_solved: bool = False
    previous_title: str | None = None


class LearnerProfile(BaseModel):
    """Setup answers. Never includes an API key."""

    name: str | None = Field(default=None, max_length=40)
    spoken_languages: list[Literal["en", "es", "hi", "pt", "fr", "zh", "ja", "ko"]] = Field(
        default_factory=list, max_length=2
    )
    skill_level: Literal["beginner", "intermediate", "advanced"] | None = None
    skills: list[str] = Field(default_factory=list, max_length=8)


ClientMessageType = Literal[
    "session.start",
    "context.update",
    "user.message",
    "user.screenshot",
    "audio.end",
    "editor.result",
    "ping",
]


class ClientMessage(BaseModel):
    """JSON control frame from the panel. Mic audio arrives as binary frames."""

    type: ClientMessageType
    context: ProblemContext | None = None
    # session.start: earlier chat on this problem, oldest first.
    history: list[HistoryTurn] = Field(default_factory=list, max_length=40)
    card: SessionCard | None = None
    learner: LearnerProfile | None = None
    handoff: SessionHandoff | None = None
    # session.start — never logged
    api_key: str | None = Field(default=None, max_length=256)
    gateway_token: str | None = Field(default=None, max_length=256)
    id_token: str | None = Field(default=None, max_length=16384)
    google_access_token: str | None = Field(default=None, max_length=16384)
    # user.message caption, or user.screenshot note
    text: str | None = None
    # user.screenshot — JPEG/PNG/WebP, no data: prefix
    image_base64: str | None = Field(default=None, max_length=2_000_000)
    mime_type: str | None = Field(default=None, max_length=64)
    # editor.result
    data: dict[str, Any] | None = None
