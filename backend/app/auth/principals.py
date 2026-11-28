"""Who may use the mentor gateway.

A matching HACKABLEAI_TOKEN is required when that env var is set.
Identity is a Firebase ID token (preferred) or a Google access token
from chrome.identity (openid email).
"""

from __future__ import annotations

import hashlib
import logging
import time
from dataclasses import dataclass

import httpx

from app.config import get_settings

logger = logging.getLogger(__name__)

# firebase-admin needs a service account / ADC. Local Chrome tokens work
# without that — skip Admin after the first ADC miss.
_firebase_needs_adc = False

_AUTH_TTL_S = 8 * 60
_auth_cache: dict[str, tuple[float, Principal]] = {}
_http: httpx.AsyncClient | None = None


def _token_cache_key(
    gateway_token: str | None, id_token: str | None, google_access_token: str | None
) -> str:
    raw = f"{gateway_token or ''}\0{id_token or ''}\0{google_access_token or ''}"
    return hashlib.sha256(raw.encode()).hexdigest()


def _cached_principal(key: str) -> Principal | None:
    hit = _auth_cache.get(key)
    if hit is None:
        return None
    at, principal = hit
    if time.monotonic() - at > _AUTH_TTL_S:
        _auth_cache.pop(key, None)
        return None
    return principal


def _remember_principal(key: str, principal: Principal) -> Principal:
    _auth_cache[key] = (time.monotonic(), principal)
    if len(_auth_cache) > 256:
        oldest = min(_auth_cache, key=lambda k: _auth_cache[k][0])
        _auth_cache.pop(oldest, None)
    return principal


def _userinfo_client() -> httpx.AsyncClient:
    global _http
    if _http is None or _http.is_closed:
        _http = httpx.AsyncClient(timeout=8.0)
    return _http


class AuthError(Exception):
    def __init__(self, message: str, status: int = 401) -> None:
        super().__init__(message)
        self.status = status


@dataclass(frozen=True)
class Principal:
    uid: str
    email: str | None
    source: str


def _check_gateway(gateway_token: str | None) -> None:
    settings = get_settings()
    expected = (settings.hackableai_token or "").strip()
    if not expected:
        if settings.debug:
            return
        raise AuthError("HACKABLEAI_TOKEN is not configured")
    if (gateway_token or "").strip() != expected:
        raise AuthError("Invalid or missing gateway token")


def _verify_firebase(id_token: str) -> Principal:
    settings = get_settings()
    try:
        import firebase_admin
        from firebase_admin import auth as firebase_auth
    except ImportError as exc:
        raise AuthError("firebase-admin is not installed") from exc

    if not firebase_admin._apps:
        opts = {"projectId": settings.firebase_project_id} if settings.firebase_project_id else None
        firebase_admin.initialize_app(options=opts)

    try:
        info = firebase_auth.verify_id_token(id_token, clock_skew_seconds=60)
    except Exception as exc:
        global _firebase_needs_adc
        err = str(exc)
        if "default credentials" in err.lower() or "application default" in err.lower():
            _firebase_needs_adc = True
            logger.info("Firebase Admin has no ADC; using Google access tokens")
        else:
            logger.warning("Firebase verify_id_token failed: %s", exc)
        raise AuthError("Invalid Firebase ID token") from exc
    uid = str(info.get("uid") or info.get("sub") or "")
    if not uid:
        raise AuthError("Firebase token missing uid")
    email = info.get("email")
    return Principal(uid=uid, email=str(email) if email else None, source="firebase")


async def _verify_google_access(access_token: str) -> Principal:
    try:
        res = await _userinfo_client().get(
            "https://www.googleapis.com/oauth2/v3/userinfo",
            headers={"Authorization": f"Bearer {access_token}"},
        )
    except httpx.HTTPError as exc:
        logger.warning("Google userinfo failed: %s", exc)
        raise AuthError("Could not reach Google to verify sign-in — try again") from exc
    if res.status_code != 200:
        raise AuthError("Google sign-in expired — open setup and sign in again")
    data = res.json()
    uid = str(data.get("sub") or "")
    if not uid:
        raise AuthError("Google profile missing subject")
    email = data.get("email")
    return Principal(uid=uid, email=str(email) if email else None, source="google")


async def authenticate(
    *,
    gateway_token: str | None = None,
    id_token: str | None = None,
    google_access_token: str | None = None,
) -> Principal:
    """Gateway lock first, then Google / Firebase identity."""
    _check_gateway(gateway_token)
    cache_key = _token_cache_key(gateway_token, id_token, google_access_token)
    cached = _cached_principal(cache_key)
    if cached is not None:
        return cached
    settings = get_settings()
    google = (google_access_token or "").strip() or None
    firebase = (id_token or "").strip() or None
    if firebase:
        if settings.firebase_project_id and not _firebase_needs_adc:
            try:
                return _remember_principal(cache_key, _verify_firebase(firebase))
            except AuthError as exc:
                # Chrome always sends a Google access token too. Use it when the
                # Firebase JWT is missing, stale, or from a different audience.
                if google:
                    logger.warning("%s; falling back to Google access token", exc)
                    return _remember_principal(cache_key, await _verify_google_access(google))
                raise
        if not google:
            raise AuthError("FIREBASE_PROJECT_ID is not configured")
    if google:
        return _remember_principal(cache_key, await _verify_google_access(google))
    if settings.debug and (settings.hackableai_token or "").strip() and gateway_token:
        return Principal(uid="dev-local", email=None, source="gateway_dev")
    raise AuthError("Sign in with Google required")
