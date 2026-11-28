from fastapi import APIRouter, Header, HTTPException

from app.config import get_settings
from app.metrics import presence

router = APIRouter(prefix="/metrics", tags=["metrics"])


@router.get("/presence")
def presence_snapshot(x_hackableai_token: str | None = Header(default=None, alias="X-Hackableai-Token")) -> dict:
    expected = (get_settings().hackableai_token or "").strip()
    if expected and (x_hackableai_token or "").strip() != expected:
        raise HTTPException(status_code=401, detail="Invalid gateway token")
    return presence.snapshot()
