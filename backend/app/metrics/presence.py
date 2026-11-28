"""In-memory DAU and concurrent mentor sockets."""

from __future__ import annotations

from collections import defaultdict
from datetime import date, datetime, timezone
from threading import Lock


class Presence:
    def __init__(self) -> None:
        self._lock = Lock()
        self._sockets: dict[str, int] = defaultdict(int)
        self._dau: dict[str, set[str]] = {}

    def connect(self, uid: str) -> None:
        day = date.today().isoformat()
        with self._lock:
            self._sockets[uid] += 1
            self._dau.setdefault(day, set()).add(uid)

    def disconnect(self, uid: str) -> None:
        with self._lock:
            n = self._sockets.get(uid, 0) - 1
            if n <= 0:
                self._sockets.pop(uid, None)
            else:
                self._sockets[uid] = n

    def snapshot(self) -> dict:
        today = date.today().isoformat()
        with self._lock:
            sockets = sum(self._sockets.values())
            unique = len(self._sockets)
            dau = len(self._dau.get(today, set()))
        return {
            "as_of": datetime.now(timezone.utc).isoformat(),
            "day": today,
            "dau": dau,
            "concurrent_sockets": sockets,
            "concurrent_users": unique,
        }


presence = Presence()
