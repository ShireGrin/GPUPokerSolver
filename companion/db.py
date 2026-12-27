"""Graceful PostgreSQL connection helpers for PT4 and texassolver_db.

Connections are opened lazily and never raise at import/startup time so the
Companion API can still serve /health and /config when a database is offline.
"""

from __future__ import annotations

import logging
import os
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

try:
    from dotenv import load_dotenv  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - optional dependency for offline tests
    def load_dotenv(*args: Any, **kwargs: Any) -> bool:
        return False

logger = logging.getLogger(__name__)

# Load the repo-root .env exactly once on import.
_REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
load_dotenv(os.path.join(_REPO_ROOT, ".env"))


def _env(name: str, default: str = "") -> str:
    value = os.environ.get(name)
    if value is None or value == "":
        return default
    return value


def _env_int(name: str, default: int) -> int:
    try:
        return int(_env(name, str(default)))
    except (TypeError, ValueError):
        return default


def default_players() -> list[str]:
    raw = _env("DEFAULT_PLAYERS", "")
    return [p.strip() for p in raw.split(",") if p.strip()]


def pt4_databases() -> list[str]:
    raw = _env("PT4_IMPORT_DATABASES", "")
    dbs = [d.strip() for d in raw.split(",") if d.strip()]
    primary = _env("DB_PT4", "")
    if primary and primary not in dbs:
        dbs.insert(0, primary)
    return dbs


def solver_url() -> str:
    return _env("SOLVER_API_URL", "http://127.0.0.1:8765").rstrip("/")


def pt4_conn_kwargs(db: str | None = None) -> dict[str, Any]:
    database = db or _env("DB_PT4", "PT4 DB")
    return {
        "host": _env("DB_PT4_HOST", "localhost"),
        "port": _env_int("DB_PT4_PORT", 5432),
        "database": database,
        "user": _env("DB_PT4_USER", "postgres"),
        "password": _env("DB_PT4_PASSWORD", ""),
        "connect_timeout": 3,
    }


def solver_conn_kwargs() -> dict[str, Any]:
    return {
        "host": _env("DB_SOLVER_HOST", "localhost"),
        "port": _env_int("DB_SOLVER_PORT", 5432),
        "database": _env("DB_SOLVER", "texassolver_db"),
        "user": _env("DB_SOLVER_USER", "postgres"),
        "password": _env("DB_SOLVER_PASSWORD", ""),
        "connect_timeout": 3,
    }


def _connect(kwargs: dict[str, Any]):
    import psycopg2  # type: ignore[import-untyped]  # lazy import so tests can mock

    return psycopg2.connect(**kwargs)


def probe(kwargs: dict[str, Any]) -> tuple[bool, str | None]:
    """Return (connected, error_message) without raising."""
    try:
        conn = _connect(kwargs)
        conn.close()
        return True, None
    except Exception as exc:  # noqa: BLE001 - graceful degradation by design
        return False, str(exc)


def probe_pt4(db: str | None = None) -> tuple[bool, str | None]:
    return probe(pt4_conn_kwargs(db))


def probe_solver() -> tuple[bool, str | None]:
    return probe(solver_conn_kwargs())


@contextmanager
def pt4_connection(db: str | None = None) -> Iterator[Any]:
    conn = _connect(pt4_conn_kwargs(db))
    try:
        yield conn
    finally:
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            logger.debug("ignoring close error on pt4 connection")


@contextmanager
def solver_connection() -> Iterator[Any]:
    conn = _connect(solver_conn_kwargs())
    try:
        yield conn
    finally:
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            logger.debug("ignoring close error on solver connection")


def rows_as_dicts(cursor) -> list[dict[str, Any]]:
    columns = [col[0] for col in (cursor.description or [])]
    return [dict(zip(columns, row)) for row in cursor.fetchall()]


def get_config_snapshot() -> dict[str, Any]:
    pt4_ok, pt4_err = probe_pt4()
    solver_ok, solver_err = probe_solver()
    return {
        "pt4_connected": pt4_ok,
        "solver_db_connected": solver_ok,
        "pt4_error": pt4_err,
        "solver_db_error": solver_err,
        "default_players": default_players(),
        "pt4_databases": pt4_databases(),
        "solver_url": solver_url(),
    }
