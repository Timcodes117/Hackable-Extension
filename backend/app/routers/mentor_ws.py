import asyncio
import logging

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from app.auth import AuthError, authenticate
from app.config import get_settings
from app.live_slots import live_slots
from app.metrics import presence
from app.models import ClientMessage
from app.services.gemini import GeminiLiveSession

logger = logging.getLogger(__name__)

router = APIRouter(tags=["mentor"])


@router.websocket("/ws/mentor")
async def mentor_socket(websocket: WebSocket) -> None:
    """JSON control frames; binary frames are 16 kHz mic / 24 kHz mentor PCM."""
    await websocket.accept()
    settings = get_settings()
    session = GeminiLiveSession(settings)
    uid: str | None = None
    ready = False

    async def pump_model_events() -> None:
        try:
            async for event in session.receive():
                if isinstance(event, bytes):
                    await websocket.send_bytes(event)
                else:
                    await websocket.send_json(event)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Model event pump failed")

    pump_task = asyncio.create_task(pump_model_events())
    try:
        while True:
            frame = await websocket.receive()
            if frame["type"] == "websocket.disconnect":
                break
            audio = frame.get("bytes")
            if audio is not None:
                if ready:
                    await session.send_audio(audio)
                continue
            try:
                message = ClientMessage.model_validate_json(frame.get("text") or "")
            except Exception as exc:
                await websocket.send_json({"type": "session.error", "error": f"Invalid message: {exc}"})
                continue

            if message.type == "ping":
                await websocket.send_json({"type": "pong"})
                continue

            if message.type == "session.start":
                # Live handshake (~5s) overlaps Google userinfo (~3s).
                await session.start(
                    message.context,
                    message.history,
                    card=message.card,
                    learner=message.learner,
                    handoff=message.handoff,
                    api_key=message.api_key,
                )
                try:
                    principal = await authenticate(
                        gateway_token=message.gateway_token,
                        id_token=message.id_token,
                        google_access_token=message.google_access_token,
                    )
                except AuthError as exc:
                    await session.close()
                    await websocket.send_json({"type": "session.error", "error": str(exc)})
                    await websocket.close(code=4401)
                    break
                except Exception:
                    await session.close()
                    logger.exception("session.start auth failed")
                    await websocket.send_json(
                        {"type": "session.error", "error": "Sign-in check failed — try again"}
                    )
                    await websocket.close(code=4401)
                    break
                if uid is None:
                    uid = principal.uid
                    presence.connect(uid)
                await live_slots.claim(principal.uid, websocket, session)
                session.mark_authenticated()
                ready = True
                # session.ready is emitted once Live is actually up (or stub/give-up).
                continue

            if not ready:
                await websocket.send_json(
                    {"type": "session.error", "error": "session.start required before other messages"}
                )
                continue

            if message.type == "context.update":
                if message.context is not None:
                    await session.update_context(message.context)
            elif message.type == "user.message":
                if message.text:
                    await session.handle_user_text(message.text)
            elif message.type == "user.screenshot":
                if message.image_base64:
                    await session.handle_user_screenshot(
                        message.image_base64,
                        message.mime_type or "image/jpeg",
                        message.text,
                    )
            elif message.type == "audio.end":
                await session.end_audio()
            elif message.type == "editor.result":
                session.resolve_edit(message.data)
    except WebSocketDisconnect:
        pass
    finally:
        if uid:
            await live_slots.release(uid, websocket)
            presence.disconnect(uid)
        logger.info("Mentor WebSocket disconnected")
        await session.close()
        pump_task.cancel()
        try:
            await pump_task
        except asyncio.CancelledError:
            pass
