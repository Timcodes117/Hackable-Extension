from fastapi import APIRouter

from app.config import get_settings
from app.metrics import presence

router = APIRouter(tags=["health"])


@router.get("/health")
def health() -> dict:
    settings = get_settings()
    snap = presence.snapshot()
    return {
        "status": "ok",
        "gemini_configured": bool(settings.gemini_api_key),
        "model": settings.gemini_model,
        "live_model": settings.gemini_live_model,
        "auth_required": bool(settings.hackableai_token) or not settings.debug,
        "dau": snap["dau"],
        "concurrent_users": snap["concurrent_users"],
    }
