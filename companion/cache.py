"""Optional Valkey/Redis JSON cache for expensive PT4 stats queries.

Activated when ``VALKEY_HOST`` is set in the environment (configured in
``docker-compose.yml`` for ``poker-companion`` on ``aicompany_default``).
All cache operations fail open so a temporarily unreachable Valkey instance
never breaks companion API endpoints.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
from typing import Any

logger = logging.getLogger(__name__)

_KEY_PREFIX = "poker:stats:v3"
_client: Any = None
_client_initialized = False


def get_cache_ttl() -> int:
    raw = os.environ.get("STATS_CACHE_TTL", "1800")
    try:
        return max(0, int(raw))
    except (TypeError, ValueError):
        return 1800


def get_cache_hand_bucket() -> int:
    """Return number of new PT4 hands per cache bucket (0 disables bucketing)."""
    raw = os.environ.get("STATS_CACHE_HAND_BUCKET", "25")
    try:
        return max(0, int(raw))
    except (TypeError, ValueError):
        return 25


def is_cache_enabled() -> bool:
    return _get_client() is not None


def _get_client() -> Any:
    global _client, _client_initialized
    host = os.environ.get("VALKEY_HOST", "").strip()
    if not host:
        return None
    if _client_initialized:
        return _client
    _client_initialized = True
    try:
        import redis  # type: ignore[import-untyped]
    except Exception as exc:  # noqa: BLE001
        logger.debug("redis package unavailable; Valkey stats cache disabled: %s", exc)
        _client = None
        return None
    try:
        port = int(os.environ.get("VALKEY_PORT", "6379"))
        db = int(os.environ.get("VALKEY_DB", "1"))
        password = os.environ.get("VALKEY_PASSWORD") or None
        _client = redis.Redis(
            host=host,
            port=port,
            db=db,
            password=password,
            socket_connect_timeout=1.0,
            socket_timeout=1.0,
            decode_responses=True,
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("Failed to initialize Valkey client (%s): %s", host, exc)
        _client = None
    return _client


def reset_cache_client() -> None:
    """Reset the cached Valkey client (useful in tests)."""
    global _client, _client_initialized
    _client = None
    _client_initialized = False


def make_cache_key(namespace: str, params: dict[str, Any]) -> str:
    canonical = json.dumps(params, sort_keys=True, default=str, separators=(",", ":"))
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:24]
    return f"{_KEY_PREFIX}:{namespace}:{digest}"


def cache_get(key: str) -> dict[str, Any] | None:
    client = _get_client()
    if client is None:
        return None
    try:
        raw = client.get(key)
        if not raw:
            return None
        data = json.loads(raw)
        return data if isinstance(data, dict) else None
    except Exception as exc:  # noqa: BLE001
        logger.debug("Valkey cache_get failed for %s: %s", key, exc)
        return None


def cache_set(key: str, value: dict[str, Any], ttl: int | None = None) -> bool:
    client = _get_client()
    if client is None:
        return False
    seconds = get_cache_ttl() if ttl is None else ttl
    if seconds <= 0:
        return False
    try:
        client.setex(key, seconds, json.dumps(value, default=str, separators=(",", ":")))
        return True
    except Exception as exc:  # noqa: BLE001
        logger.debug("Valkey cache_set failed for %s: %s", key, exc)
        return False
