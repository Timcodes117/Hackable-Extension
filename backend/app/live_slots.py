"""One Gemini Live session per signed-in user."""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from typing import Any

logger = logging.getLogger(__name__)


@dataclass
class _Held:
    websocket: Any
    session: Any


class LiveSlots:
    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._held: dict[str, _Held] = {}

    async def claim(self, uid: str, websocket: Any, session: Any) -> None:
        async with self._lock:
            prev = self._held.get(uid)
            if prev is not None and prev.websocket is websocket:
                return
            self._held[uid] = _Held(websocket, session)
        if prev is None:
            return
        logger.info("Replacing live session for %s", uid)
        try:
            await prev.websocket.send_json(
                {"type": "session.status", "text": "Session moved to another tab"}
            )
        except Exception:
            pass
        try:
            await prev.session.close()
        except Exception:
            logger.exception("Failed to close replaced mentor session")
        try:
            await prev.websocket.close(code=4000)
        except Exception:
            pass

    async def release(self, uid: str, websocket: Any) -> None:
        async with self._lock:
            held = self._held.get(uid)
            if held is not None and held.websocket is websocket:
                self._held.pop(uid, None)


live_slots = LiveSlots()
