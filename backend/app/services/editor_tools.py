"""Editor tools the mentor can call, plus server-side guardrails.

The extension applies the edits inside the page's Monaco editor. Comment and
pseudocode text arrives as plain prose; the extension wraps every line in the
language's comment marker with a "Mentor:" tag, so those tools cannot inject
runnable code. Only `write_code` inserts real code, and it is gated on the
student explicitly asking for it (plus an Apply/Decline prompt in the panel).
"""

from __future__ import annotations

import difflib
import re
import time
from collections import deque
from typing import Any

MAX_COMMENT_LINES = 8
MAX_PSEUDO_STEPS = 12
MAX_LINE_CHARS = 160
MAX_CODE_LINES = 60

TOOL_DECLARATIONS: list[dict[str, Any]] = [
    {
        "name": "insert_comment",
        "description": (
            "Insert a short explanatory or corrective comment directly below a "
            "specific line of the student's code. Use it to point at a bug, explain "
            "what a line does, or ask a guiding question in-place. Write plain prose "
            "only — no code and no comment markers; the extension formats it."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "after_line": {
                    "type": "integer",
                    "description": "1-based line number from CURRENT_CODE to comment under.",
                },
                "anchor_text": {
                    "type": "string",
                    "description": "Exact text of that line, used to re-find it if the code shifted.",
                },
                "kind": {
                    "type": "string",
                    "enum": ["hint", "fix", "explain"],
                },
                "text": {
                    "type": "string",
                    "description": f"The comment. At most {MAX_COMMENT_LINES} short lines.",
                },
            },
            "required": ["after_line", "anchor_text", "text"],
        },
    },
    {
        "name": "insert_pseudocode",
        "description": (
            "Insert an outline of the approach as numbered pseudocode steps (as "
            "comments) below a line. Use when the student needs structure, not code. "
            "Steps are plain English, not real syntax."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "after_line": {"type": "integer"},
                "anchor_text": {"type": "string"},
                "steps": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": f"At most {MAX_PSEUDO_STEPS} steps.",
                },
            },
            "required": ["after_line", "anchor_text", "steps"],
        },
    },
    {
        "name": "write_code",
        "description": (
            "Insert a small piece of real code. ONLY when the student explicitly "
            "asked you to write code (e.g. 'write the loop', 'show me that line'). "
            "Never paste a complete Accepted solution unless they asked for the "
            "full/complete answer. Otherwise the call is rejected."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "after_line": {
                    "type": "integer",
                    "description": "Insert below this line (0 = top of file).",
                },
                "anchor_text": {"type": "string"},
                "replace_start_line": {"type": "integer"},
                "replace_end_line": {"type": "integer"},
                "code": {
                    "type": "string",
                    "description": (
                        "Code indented relative to column 0; the extension adds the "
                        "surrounding indentation of the target line."
                    ),
                },
                "summary": {
                    "type": "string",
                    "description": "One sentence shown to the student before they approve.",
                },
            },
            "required": ["code", "summary"],
        },
    },
    {
        "name": "clear_mentor_comments",
        "description": "Remove every comment line the mentor previously inserted.",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "name": "request_screenshot",
        "description": (
            "Ask to see the visible problem tab when CURRENT_CODE and RUN_OUTPUT "
            "are not enough (UI, diagrams, highlights, a panel the scraper missed). "
            "NEVER call this to read the editor or their code — CURRENT_CODE is "
            "the file. The student must tap Allow or Share tab. If they decline "
            "or it fails, tell them out loud to tap Share tab in the panel. Do "
            "not call this every turn or after they already shared the same view."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "reason": {
                    "type": "string",
                    "description": "One short sentence shown to the student: why you need to see the page.",
                },
            },
            "required": ["reason"],
        },
    },
]

# "Let me see the editor" — CURRENT_CODE is the file; a screenshot is not.
_EDITOR_PEEK = re.compile(
    r"\b("
    r"(see|look(?:ing)? at|read|check|inspect|review|show|get|capture|grab|watch)\b"
    r".{0,40}\b(code|editor|file|listing|monaco|implementation|what they (wrote|typed))"
    r"|current[ _-]?code"
    r"|their (code|file|editor)"
    r"|what('s| is) in (the )?(editor|file)"
    r")",
    re.IGNORECASE,
)
_EDITOR_PEEK_REJECT = (
    "Rejected: CURRENT_CODE is the editor. Do not screenshot to read code. "
    "Call request_screenshot only for UI, diagrams, highlights, or a panel "
    "that is not in CURRENT_CODE or RUN_OUTPUT."
)

_CODE_REQUEST = re.compile(
    r"\b("
    r"(write|type|put|add|insert|fill in|implement)\b.{0,40}\b"
    r"(code|solution|it|this|that|function|loop|line|hash|part|piece|snippet|helper)"
    r"|show me (the )?(code|solution|answer)"
    r"|give me (the )?(code|solution|answer)"
    r"|just (write|do|solve) it"
    r"|do it for me"
    r")",
    re.IGNORECASE,
)

_FULL_SOLUTION_ASK = re.compile(
    r"\b("
    r"(full|complete|whole|entire) (solution|answer|code|file)"
    r"|solve (the )?(whole |entire )?(problem|question|challenge) for me"
    r"|just solve it"
    r")",
    re.IGNORECASE,
)

_FULL_DUMP_SUMMARY = re.compile(
    r"\b("
    r"(full|complete|whole|entire|correct).{0,40}(solution|answer|implementation|file)"
    r"|reset the file"
    r"|only the correct"
    r"|leave only"
    r")",
    re.IGNORECASE,
)
_FULL_DUMP_REJECT = (
    "Rejected: that is a complete solution dump. The student asked for a piece "
    "of code, not the full answer. Insert only the next few lines, or use "
    "insert_pseudocode / insert_comment. write_code for an entire Accepted "
    "file is allowed only if they said they want the full/complete solution."
)


class UserUtterances:
    """Rolling window of what the student recently said or typed."""

    def __init__(self, window_s: float = 120.0) -> None:
        self._window_s = window_s
        self._items: deque[tuple[float, str]] = deque(maxlen=40)

    def add(self, text: str) -> None:
        text = (text or "").strip()
        if text:
            self._items.append((time.monotonic(), text))

    def recent_text(self) -> str:
        cutoff = time.monotonic() - self._window_s
        return " ".join(t for ts, t in self._items if ts >= cutoff)

    def asked_for_code(self) -> bool:
        return bool(_CODE_REQUEST.search(self.recent_text()) or self.asked_for_full_solution())

    def asked_for_full_solution(self) -> bool:
        return bool(_FULL_SOLUTION_ASK.search(self.recent_text()))


def _clean_line(line: str) -> str:
    line = line.strip().strip("`")
    line = re.sub(r"^(#|//|--)\s*", "", line)
    return line[:MAX_LINE_CHARS]


def _looks_full_file_replace(args: dict[str, Any], current_code: str | None) -> bool:
    start = int(args.get("replace_start_line") or 0)
    end = int(args.get("replace_end_line") or 0)
    if start > 1 or end < 1:
        return False
    file_lines = len((current_code or "").splitlines())
    if file_lines and end >= max(file_lines - 1, 1):
        return True
    return end >= 8


def validate_call(
    name: str,
    args: dict[str, Any],
    utterances: UserUtterances,
    current_code: str | None = None,
) -> tuple[dict[str, Any] | None, str | None]:
    """Return (edit payload for the extension, None) or (None, rejection reason)."""
    if name == "clear_mentor_comments":
        return {"action": "clear_mentor_comments"}, None

    if name == "request_screenshot":
        reason = _clean_line(str(args.get("reason") or ""))
        if not reason:
            return None, "Say why you need to see the page."
        if _EDITOR_PEEK.search(reason):
            return None, _EDITOR_PEEK_REJECT
        return {"action": "request_screenshot", "reason": reason}, None

    if name == "insert_comment":
        lines = [_clean_line(l) for l in str(args.get("text", "")).splitlines()]
        lines = [l for l in lines if l][:MAX_COMMENT_LINES]
        if not lines:
            return None, "Empty comment."
        return {
            "action": "insert_comment",
            "after_line": int(args.get("after_line") or 0),
            "anchor_text": str(args.get("anchor_text") or ""),
            "kind": str(args.get("kind") or "hint"),
            "lines": lines,
        }, None

    if name == "insert_pseudocode":
        steps = [_clean_line(str(s)) for s in (args.get("steps") or [])]
        steps = [s for s in steps if s][:MAX_PSEUDO_STEPS]
        if not steps:
            return None, "No pseudocode steps."
        return {
            "action": "insert_pseudocode",
            "after_line": int(args.get("after_line") or 0),
            "anchor_text": str(args.get("anchor_text") or ""),
            "lines": [f"{i}. {s}" for i, s in enumerate(steps, start=1)],
        }, None

    if name == "write_code":
        if not utterances.asked_for_code():
            return None, (
                "Rejected: the student has not explicitly asked you to write code. "
                "Give a hint, a comment, or pseudocode instead, or ask whether they "
                "want you to write it."
            )
        summary = str(args.get("summary") or "")
        if not utterances.asked_for_full_solution() and (
            _FULL_DUMP_SUMMARY.search(summary) or _looks_full_file_replace(args, current_code)
        ):
            return None, _FULL_DUMP_REJECT
        code = str(args.get("code") or "").strip("\n")
        code = re.sub(r"^```[\w+-]*\n|\n```$", "", code)
        if not code.strip():
            return None, "Empty code."
        if len(code.splitlines()) > MAX_CODE_LINES:
            return None, f"Too long; keep inserts under {MAX_CODE_LINES} lines."
        payload: dict[str, Any] = {
            "action": "write_code",
            "after_line": int(args.get("after_line") or 0),
            "anchor_text": str(args.get("anchor_text") or ""),
            "code": code,
            "summary": str(args.get("summary") or "Insert code"),
        }
        start, end = args.get("replace_start_line"), args.get("replace_end_line")
        if start and end and int(end) >= int(start):
            payload["replace_start_line"] = int(start)
            payload["replace_end_line"] = int(end)
        return payload, None

    return None, f"Unknown tool {name}."


def number_lines(code: str) -> str:
    lines = code.splitlines() or [""]
    width = len(str(len(lines)))
    return "\n".join(f"{i:>{width}}| {l}" for i, l in enumerate(lines, start=1))


MAX_DELTA_LINES = 36


def changed_hunks(old: str, new: str) -> list[str] | None:
    """Compact line hunks, or None if a full snapshot is cheaper."""
    if old == new:
        return []
    old_lines = old.splitlines()
    new_lines = new.splitlines()
    matcher = difflib.SequenceMatcher(a=old_lines, b=new_lines, autojunk=False)
    hunks: list[str] = []
    changed = 0
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            continue
        block = new_lines[j1:j2]
        changed += max(i2 - i1, j2 - j1, 1)
        if changed > MAX_DELTA_LINES:
            return None
        if tag == "delete":
            hunks.append(f"{j1 + 1}: (deleted {i2 - i1} line(s) that were here)")
            continue
        start = j1 + 1
        end = j1 + len(block)
        numbered = "\n".join(f"{j1 + k + 1}| {line}" for k, line in enumerate(block))
        hunks.append(f"{start}-{end}:\n{numbered}")
    return hunks
