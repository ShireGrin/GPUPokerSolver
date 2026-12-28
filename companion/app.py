"""FastAPI Companion API for PT4 + texassolver_db tourney review."""

from __future__ import annotations

import base64
import json
import logging
import urllib.error
import urllib.request
from decimal import Decimal
from typing import Any

from fastapi import FastAPI, HTTPException, Query
from pydantic import BaseModel

import auto_ev as companion_auto_ev
from db import (
    default_players,
    get_config_snapshot,
    pt4_connection,
    pt4_databases,
    solver_connection,
    solver_url,
)
from mda import fetch_mda_filters, load_mda_range, save_mda_range
from pt4 import (
    classify_smart_participation,
    decode_board,
    decode_card,
    fetch_hand_decisions,
    fetch_hand_detail,
    fetch_hands,
    fetch_history_text,
    fetch_player_profile,
    fetch_tourney_leaks,
    fetch_tourneys,
    fetch_villain_name,
)
from ranges import baseline_gto_ranges, build_solver_payload, lookup_cluster_range
from stats import StatsError, get_stats_ranges, get_stats_summary

logger = logging.getLogger(__name__)

app = FastAPI(title="GPUPokerSolver Companion API", version="1.0.0")


def _player_list(player: str | None) -> list[str]:
    if player:
        return [p.strip() for p in player.split(",") if p.strip()]
    return default_players()


def _float_or(value: Any, fallback: float = 0.0) -> float:
    try:
        if value is None:
            return fallback
        return float(value)
    except (TypeError, ValueError):
        return fallback


def _serialise(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, Decimal):
        return float(value)
    return str(value)


def _serialise_row(row: dict[str, Any]) -> dict[str, Any]:
    return {k: _serialise(v) for k, v in row.items()}


@app.get("/health")
def health() -> dict[str, Any]:
    snapshot = get_config_snapshot()
    snapshot["status"] = "ok"
    return snapshot


@app.get("/config")
def config() -> dict[str, Any]:
    snapshot = get_config_snapshot()
    snapshot["default_players"] = default_players()
    snapshot["pt4_databases"] = pt4_databases()
    snapshot["solver_url"] = solver_url()
    return snapshot


@app.get("/tourneys")
def tourneys(
    player: str | None = Query(default=None),
    limit: int = Query(default=30, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    max_buyin: float | None = Query(default=None),
    min_buyin: float | None = Query(default=None),
    db: str | None = Query(default=None),
) -> dict[str, Any]:
    try:
        with pt4_connection(db) as conn:
            rows = fetch_tourneys(
                conn,
                player=player,
                default_players=default_players(),
                limit=limit,
                offset=offset,
                max_buyin=max_buyin,
                min_buyin=min_buyin,
            )
    except Exception as exc:  # noqa: BLE001 - graceful degradation
        return {"tourneys": [], "error": str(exc), "count": 0}

    try:
        with solver_connection() as sconn, sconn.cursor() as cur:
            cur.execute(
                "SELECT h.id_tourney, COUNT(d.id_decision), COALESCE(SUM(d.ev_loss), 0) "
                "FROM player_gto_decisions d JOIN hands h ON h.id_hand = d.id_hand "
                "GROUP BY h.id_tourney"
            )
            summary = {row[0]: (row[1], row[2]) for row in cur.fetchall()}
        for row in rows:
            reviewed, ev_loss = summary.get(row.get("id_tourney"), (0, 0.0))
            row["reviewed_decisions"] = int(reviewed or 0)
            row["total_ev_loss"] = _float_or(ev_loss, 0.0)
    except Exception as exc:  # noqa: BLE001 - solver DB optional
        logger.debug("solver summary unavailable: %s", exc)

    cleaned = [_serialise_row(r) for r in rows]
    return {"tourneys": cleaned, "count": len(cleaned)}


def _smart_info(row: dict[str, Any]) -> dict[str, Any] | None:
    return classify_smart_participation(
        bool(row.get("flg_f_saw")),
        bool(row.get("flg_t_saw")),
        bool(row.get("flg_r_saw")),
        row.get("cnt_players_f"),
        row.get("cnt_players_t"),
        row.get("cnt_players_r"),
        eff_stack_f=row.get("amt_f_effective_stack"),
        eff_stack_t=row.get("amt_t_effective_stack"),
        eff_stack_r=row.get("amt_r_effective_stack"),
    )


def _board_cards(row: dict[str, Any]) -> list[Any]:
    return [row.get(f"card_{i}") for i in range(1, 6)]


def _decode_hero_hole_cards(row: dict[str, Any]) -> str:
    h1 = row.get("holecard_1")
    h2 = row.get("holecard_2")
    if h1 and h2:
        c1 = decode_card(int(h1))
        c2 = decode_card(int(h2))
        if c1 and c2:
            return c1 + c2
    cls_str = row.get("hole_cards_class")
    if cls_str:
        return str(cls_str)
    return ""


def _attach_villain_profile(item: dict[str, Any], sconn=None) -> None:
    villain = item.get("villain_name")
    if not villain:
        return
    try:
        if sconn is not None:
            profile = fetch_player_profile(sconn, villain)
        else:
            with solver_connection() as conn:
                profile = fetch_player_profile(conn, villain)
        if profile:
            item["villain_profile"] = _serialise_row(profile)
    except Exception as exc:  # noqa: BLE001
        logger.debug("villain profile unavailable: %s", exc)


@app.get("/tourneys/{id_tourney}/hands")
def tourney_hands(
    id_tourney: int,
    player: str | None = Query(default=None),
    mode: str = Query(default="smart"),
    limit: int = Query(default=100, ge=1, le=1000),
    offset: int = Query(default=0, ge=0),
    db: str | None = Query(default=None),
) -> dict[str, Any]:
    if mode not in {"smart", "flop_hu", "all"}:
        raise HTTPException(status_code=400, detail="mode must be smart, flop_hu, or all")

    try:
        with pt4_connection(db) as conn:
            rows = fetch_hands(
                conn,
                id_tourney,
                player=player,
                default_players=default_players(),
                mode=mode,
                limit=limit,
                offset=offset,
            )
            hands: list[dict[str, Any]] = []
            for row in rows:
                cls = _smart_info(row)
                item = _serialise_row(row)
                item["smart_classification"] = cls
                if cls:
                    street = cls["solvable_street"]
                    item["solvable_street"] = street
                    item["board"] = decode_board(_board_cards(row), street)
                    item["pot"] = _float_or(row.get(f"amt_pot_{street[0]}"))
                    item["effective_stack"] = _float_or(row.get(f"amt_{street[0]}_effective_stack"))
                else:
                    item["solvable_street"] = None
                    item["board"] = decode_board(_board_cards(row), "river")
                    item["pot"] = _float_or(row.get("amt_pot_r"))
                    item["effective_stack"] = _float_or(row.get("amt_r_effective_stack"))

                hero = str(row.get("player_name") or "")
                bb = _float_or(row.get("amt_bb"), 0.0)
                item["hero_cards"] = _decode_hero_hole_cards(row)
                item["hero_hole_cards"] = item["hero_cards"]
                item["pot_bb"] = round(item["pot"] / bb, 2) if bb > 0 else None
                item["effective_stack_bb"] = round(item["effective_stack"] / bb, 2) if bb > 0 else None
                pos_key = f"flg_{cls['solvable_street'][0]}_has_position" if cls else "flg_f_has_position"
                item["hero_is_ip"] = bool(row.get(pos_key))
                if cls:
                    villain = fetch_villain_name(conn, row["id_hand"], hero, cls["solvable_street"])
                    item["villain_name"] = villain

                hands.append(item)

            # Attach villain profiles + existing solver decisions on one shared connection.
            try:
                with solver_connection() as sconn:
                    profile_cache: dict[str, dict[str, Any] | None] = {}
                    for item in hands:
                        villain = item.get("villain_name")
                        if villain:
                            if villain not in profile_cache:
                                try:
                                    prof = fetch_player_profile(sconn, villain)
                                    profile_cache[villain] = _serialise_row(prof) if prof else None
                                except Exception:  # noqa: BLE001
                                    profile_cache[villain] = None
                            if profile_cache[villain]:
                                item["villain_profile"] = profile_cache[villain]
                        try:
                            decisions = fetch_hand_decisions(sconn, item["id_hand"])
                        except Exception:  # noqa: BLE001
                            decisions = []
                        if decisions:
                            best = decisions[0]
                            item["ev_loss"] = _float_or(best.get("ev_loss"), 0.0)
                            item["gto_action"] = best.get("gto_action")
                            item["action_taken"] = best.get("action_taken")
                        else:
                            item["ev_loss"] = None
                            item["gto_action"] = None
                            item["action_taken"] = None
            except Exception:  # noqa: BLE001
                for item in hands:
                    item.setdefault("ev_loss", None)
                    item.setdefault("gto_action", None)
                    item.setdefault("action_taken", None)

            return {"hands": hands, "count": len(hands), "id_tourney": id_tourney}
    except Exception as exc:  # noqa: BLE001
        return {"hands": [], "count": 0, "id_tourney": id_tourney, "error": str(exc)}


@app.get("/hands/{id_hand}")
def hand_detail(
    id_hand: int,
    player: str | None = Query(default=None),
    db: str | None = Query(default=None),
) -> dict[str, Any]:
    with pt4_connection(db) as conn:
        row = fetch_hand_detail(conn, id_hand, player=player)
        if not row:
            raise HTTPException(status_code=404, detail="hand not found")
        cls = _smart_info(row)
        hero = str(row.get("player_name") or "")
        villain = None
        if cls:
            villain = fetch_villain_name(conn, id_hand, hero, cls["solvable_street"])
        history = fetch_history_text(conn, id_hand)

    street = cls["solvable_street"] if cls else "flop"
    board = decode_board(_board_cards(row), street)
    preselected_turn = decode_card(int(row.get("card_4") or 0)) if street == "flop" else ""
    preselected_river = decode_card(int(row.get("card_5") or 0)) if street in ("flop", "turn") else ""
    pot = _float_or(row.get(f"amt_pot_{street[0]}"))
    stack = _float_or(row.get(f"amt_{street[0]}_effective_stack"))

    hole_cards = _decode_hero_hole_cards(row)
    bb = _float_or(row.get("amt_bb"), 0.0)
    hero_is_ip = bool(row.get(f"flg_{street[0]}_has_position"))

    villain_profile = None
    cluster_range = None
    if villain:
        try:
            with solver_connection() as sconn:
                villain_profile = fetch_player_profile(sconn, villain)
                if villain_profile and villain_profile.get("cluster_name"):
                    with sconn.cursor() as cur:
                        cluster_range = lookup_cluster_range(cur, villain_profile.get("cluster_name"))
        except Exception as exc:  # noqa: BLE001
            logger.debug("villain cluster range unavailable: %s", exc)

    # Match Qt's PT4ImportDialog (src/ui/pt4importdialog.cpp): normalize solver
    # pot/stack into Big Blinds when amt_bb is known so MTT chip scales (e.g.
    # 19,200 / 8,702) display cleanly in BB and stay well inside FP16/FP8 range.
    solver_pot = round(pot / bb, 2) if bb > 0 else pot
    solver_stack = round(stack / bb, 2) if bb > 0 else stack

    base_oop, base_ip = baseline_gto_ranges()
    gto_payload = build_solver_payload(board, solver_pot, solver_stack, base_oop, base_ip, street)
    gto_payload["preselected_turn"] = preselected_turn
    gto_payload["preselected_river"] = preselected_river

    if cluster_range:
        # Apply villain's cluster range only to villain's side (OOP if hero is IP, IP if hero is OOP).
        villain_oop = cluster_range if hero_is_ip else base_oop
        villain_ip = base_ip if hero_is_ip else cluster_range
        villain_source = "cluster"
    else:
        villain_oop, villain_ip = base_oop, base_ip
        villain_source = "fallback"
    villain_payload = build_solver_payload(board, solver_pot, solver_stack, villain_oop, villain_ip, street)
    villain_payload["preselected_turn"] = preselected_turn
    villain_payload["preselected_river"] = preselected_river

    detail = _serialise_row(row)
    detail.update(
        {
            "smart_classification": cls,
            "solvable_street": cls["solvable_street"] if cls else None,
            "board": board,
            "preselected_turn": preselected_turn,
            "preselected_river": preselected_river,
            "pot": pot,
            "effective_stack": stack,
            "pot_bb": round(pot / bb, 2) if bb > 0 else None,
            "effective_stack_bb": round(stack / bb, 2) if bb > 0 else None,
            "hero_is_ip": hero_is_ip,
            "hero_name": hero,
            "hero_cards": hole_cards,
            "hero_hole_cards": hole_cards,
            "villain_name": villain,
            "villain_profile": _serialise_row(villain_profile) if villain_profile else None,
            "villain_range_source": villain_source,
            "history": history,
            "gto_solver_payload": gto_payload,
            "villain_solver_payload": villain_payload,
        }
    )
    return detail


@app.get("/players/{player_name}/profile")
def player_profile(player_name: str) -> dict[str, Any]:
    try:
        with solver_connection() as sconn:
            profile = fetch_player_profile(sconn, player_name)
    except Exception as exc:  # noqa: BLE001
        return {"player_name": player_name, "profile": None, "error": str(exc)}
    if not profile:
        raise HTTPException(status_code=404, detail="player profile not found")
    return {"player_name": player_name, "profile": _serialise_row(profile)}


@app.get("/tourneys/{id_tourney}/leaks")
def tourney_leaks(id_tourney: int) -> dict[str, Any]:
    try:
        with solver_connection() as sconn:
            leaks = fetch_tourney_leaks(sconn, id_tourney)
    except Exception as exc:  # noqa: BLE001
        return {"id_tourney": id_tourney, "leaks": [], "total_ev_loss": 0.0, "error": str(exc)}
    cleaned = [_serialise_row(r) for r in leaks]
    total = sum(_float_or(r.get("ev_loss"), 0.0) for r in leaks)
    return {"id_tourney": id_tourney, "leaks": cleaned, "total_ev_loss": total}


# ---------------------------------------------------------------------------
# Saved Solves (Qt-compatible solves + solve_chunks PostgreSQL tables)
# ---------------------------------------------------------------------------

# Matches src/tools/dbmanager.cpp: 10 MB chunks stored in solve_chunks.chunk_data.
SOLVE_CHUNK_SIZE = 10 * 1024 * 1024


def _solver_request(method: str, path: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    """Call the local C++ solver HTTP API, raising RuntimeError on failure."""
    url = solver_url() + path
    data = None
    headers = {"Accept": "application/json"}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=600) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace") if exc.fp else str(exc)
        raise RuntimeError(f"solver {method} {path} failed: HTTP {exc.code}: {detail}") from exc
    except Exception as exc:
        raise RuntimeError(f"solver {method} {path} failed: {exc}") from exc
    try:
        return json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError) as exc:
        raise RuntimeError(f"solver {method} {path} returned invalid JSON") from exc


def _solve_board_from_config(config_text: Any) -> str:
    """Extract the board from either Qt CLI-style or Web JSON config text."""
    if not config_text:
        return ""
    text = str(config_text)
    stripped = text.strip()
    if stripped.startswith("{"):
        try:
            cfg = json.loads(stripped)
        except ValueError:
            cfg = None
        if isinstance(cfg, dict):
            board = cfg.get("board")
            if isinstance(board, (list, tuple)):
                return ",".join(str(c) for c in board)
            if board:
                return str(board)
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("set_board"):
            rest = line[len("set_board"):].strip().strip("[]")
            parts = rest.replace(",", " ").split()
            if parts:
                return ",".join(parts)
    return ""


def _solve_pot_stack_from_config(config_text: Any) -> tuple[float | None, float | None]:
    if not config_text:
        return None, None
    text = str(config_text)
    stripped = text.strip()
    if stripped.startswith("{"):
        try:
            cfg = json.loads(stripped)
        except ValueError:
            cfg = None
        if isinstance(cfg, dict):
            return (
                _float_or(cfg.get("pot"), 0.0) if cfg.get("pot") is not None else None,
                _float_or(cfg.get("effective_stack"), 0.0)
                if cfg.get("effective_stack") is not None
                else None,
            )
    pot = None
    stack = None
    for line in text.splitlines():
        line = line.strip()
        parts = line.split()
        if len(parts) >= 2 and parts[0] == "set_pot":
            pot = _float_or(parts[1], 0.0)
        elif len(parts) >= 2 and parts[0] == "set_effective_stack":
            stack = _float_or(parts[1], 0.0)
    return pot, stack


@app.get("/solves")
def list_solves(limit: int = Query(default=50, ge=1, le=500)) -> dict[str, Any]:
    try:
        with solver_connection() as sconn, sconn.cursor() as cur:
            cur.execute(
                "SELECT id_solve, id_hand, config_text, exploitability, is_node_locked, "
                "parent_id_solve, size_bytes, solve_date FROM solves "
                "ORDER BY solve_date DESC NULLS LAST, id_solve DESC LIMIT %s",
                (limit,),
            )
            columns = [col[0] for col in (cur.description or [])]
            rows = [dict(zip(columns, row)) for row in cur.fetchall()]
    except Exception as exc:  # noqa: BLE001 - graceful degradation
        return {"solves": [], "count": 0, "error": str(exc)}

    solves: list[dict[str, Any]] = []
    for row in rows:
        pot, stack = _solve_pot_stack_from_config(row.get("config_text"))
        solves.append(
            {
                "id_solve": row.get("id_solve"),
                "id_hand": row.get("id_hand"),
                "board": _solve_board_from_config(row.get("config_text")),
                "pot": pot,
                "effective_stack": stack,
                "exploitability": _float_or(row.get("exploitability"), 0.0),
                "is_node_locked": bool(row.get("is_node_locked")),
                "parent_id_solve": row.get("parent_id_solve"),
                "size_bytes": int(row.get("size_bytes") or 0),
                "created_at": _serialise(row.get("solve_date")),
            }
        )
    return {"solves": solves, "count": len(solves)}


@app.post("/solves/save")
def save_solve(payload: dict[str, Any] | None = None) -> dict[str, Any]:
    body = payload or {}
    id_hand = body.get("id_hand")
    parent_id_solve = body.get("parent_id_solve")

    try:
        exported = _solver_request("POST", "/solve/export", {})
    except RuntimeError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    blob_b64 = exported.get("blob_b64")
    if not blob_b64:
        raise HTTPException(status_code=502, detail="solver export returned no blob")
    try:
        blob = base64.b64decode(blob_b64)
    except Exception as exc:
        raise HTTPException(status_code=502, detail="solver export returned invalid blob") from exc

    config_text = exported.get("config_text") or ""
    exploitability = _float_or(exported.get("exploitability"), 0.0)
    is_node_locked = bool(exported.get("is_node_locked"))
    size_bytes = int(exported.get("size_bytes") or len(blob))
    parent = parent_id_solve if isinstance(parent_id_solve, int) and parent_id_solve >= 0 else None

    try:
        with solver_connection() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO solves (id_hand, config_text, exploitability, is_node_locked, "
                    "parent_id_solve, size_bytes) VALUES (%s, %s, %s, %s, %s, %s) RETURNING id_solve",
                    (id_hand, config_text, exploitability, is_node_locked, parent, size_bytes),
                )
                row = cur.fetchone()
                if not row:
                    raise RuntimeError("insert into solves returned no id_solve")
                id_solve = int(row[0])
                for idx, start in enumerate(range(0, len(blob), SOLVE_CHUNK_SIZE)):
                    chunk = blob[start:start + SOLVE_CHUNK_SIZE]
                    cur.execute(
                        "INSERT INTO solve_chunks (id_solve, chunk_idx, chunk_data) "
                        "VALUES (%s, %s, %s)",
                        (id_solve, idx, chunk),
                    )
            if hasattr(conn, "commit"):
                conn.commit()
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"failed to save solve: {exc}") from exc

    return {
        "status": "ok",
        "id_solve": id_solve,
        "size_bytes": size_bytes,
        "exploitability": exploitability,
    }


@app.post("/solves/{id_solve}/load")
def load_solve(id_solve: int) -> dict[str, Any]:
    try:
        with solver_connection() as sconn, sconn.cursor() as cur:
            cur.execute(
                "SELECT config_text, exploitability FROM solves WHERE id_solve = %s",
                (id_solve,),
            )
            meta = cur.fetchone()
            if not meta:
                raise HTTPException(status_code=404, detail="solve not found")
            config_text, exploitability = meta[0], _float_or(meta[1], 0.0)
            cur.execute(
                "SELECT chunk_data FROM solve_chunks WHERE id_solve = %s ORDER BY chunk_idx ASC",
                (id_solve,),
            )
            chunks = cur.fetchall()
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"failed to load solve: {exc}") from exc

    blob = b"".join(bytes(c[0]) for c in chunks if c and c[0] is not None)
    if not blob:
        raise HTTPException(status_code=404, detail="solve has no binary chunks")

    try:
        imported = _solver_request(
            "POST",
            "/solve/import",
            {"blob_b64": base64.b64encode(blob).decode("ascii"), "config_text": config_text or ""},
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    return {
        "status": "ok",
        "id_solve": id_solve,
        "board": imported.get("board"),
        "round": imported.get("round"),
        "exploitability": _float_or(imported.get("exploitability"), exploitability),
    }


@app.delete("/solves/{id_solve}")
def delete_solve(id_solve: int) -> dict[str, Any]:
    try:
        with solver_connection() as conn:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM solve_chunks WHERE id_solve = %s", (id_solve,))
                cur.execute("DELETE FROM solves WHERE id_solve = %s", (id_solve,))
                deleted = getattr(cur, "rowcount", None)
            if hasattr(conn, "commit"):
                conn.commit()
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"failed to delete solve: {exc}") from exc
    if deleted == 0:
        raise HTTPException(status_code=404, detail="solve not found")
    return {"status": "ok", "id_solve": id_solve}


class MdaRangeSaveRequest(BaseModel):
    cluster_id: int
    scenario_id: int
    position_id: int
    stack_id: int
    range_text: str


@app.get("/mda/filters")
def mda_filters() -> dict[str, Any]:
    try:
        with solver_connection() as conn:
            return fetch_mda_filters(conn)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"failed to load MDA filters: {exc}") from exc


@app.get("/mda/range")
def mda_range(
    cluster_id: int = Query(default=0),
    scenario_id: int = Query(default=0),
    position_id: int = Query(default=0),
    stack_id: int = Query(default=0),
    clean: bool = Query(default=True),
) -> dict[str, Any]:
    try:
        with solver_connection() as conn:
            return load_mda_range(
                conn,
                cluster_id=cluster_id,
                scenario_id=scenario_id,
                position_id=position_id,
                stack_id=stack_id,
                clean=clean,
            )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"failed to load MDA range: {exc}") from exc


@app.put("/mda/range")
def mda_range_save(payload: MdaRangeSaveRequest) -> dict[str, Any]:
    if (
        payload.cluster_id == 0
        or payload.scenario_id == 0
        or payload.position_id == 0
        or payload.stack_id == 0
    ):
        raise HTTPException(
            status_code=400,
            detail=(
                "Cannot save to an aggregate range; select specific cluster, "
                "scenario, position, and stack."
            ),
        )
    try:
        with solver_connection() as conn:
            return save_mda_range(
                conn,
                cluster_id=payload.cluster_id,
                scenario_id=payload.scenario_id,
                position_id=payload.position_id,
                stack_id=payload.stack_id,
                range_text=payload.range_text,
            )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"failed to save MDA range: {exc}") from exc


# ---------------------------------------------------------------------------
# PT4 stats + range analytics
# ---------------------------------------------------------------------------
@app.get("/stats/summary")
def stats_summary(
    player: str | None = Query(default=None),
    db: str | None = Query(default=None),
    position: str | None = Query(default=None),
    min_stack_bb: float | None = Query(default=None),
    max_stack_bb: float | None = Query(default=None),
    min_buyin: float | None = Query(default=None),
    max_buyin: float | None = Query(default=None),
    date_from: str | None = Query(default=None),
    date_to: str | None = Query(default=None),
    tourney_id: int | None = Query(default=None),
    refresh: bool = Query(default=False),
) -> dict[str, Any]:
    try:
        return get_stats_summary(
            player=player,
            db=db,
            position=position,
            min_stack_bb=min_stack_bb,
            max_stack_bb=max_stack_bb,
            min_buyin=min_buyin,
            max_buyin=max_buyin,
            date_from=date_from,
            date_to=date_to,
            tourney_id=tourney_id,
            refresh=refresh,
        )
    except StatsError as exc:
        detail = str(exc)
        status = 400 if detail.startswith("Unknown ") else 503
        raise HTTPException(status_code=status, detail=detail) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=503, detail=f"failed to load stats summary: {exc}"
        ) from exc


@app.get("/stats/ranges")
def stats_ranges(
    player: str | None = Query(default=None),
    db: str | None = Query(default=None),
    position: str | None = Query(default=None),
    min_stack_bb: float | None = Query(default=None),
    max_stack_bb: float | None = Query(default=None),
    min_buyin: float | None = Query(default=None),
    max_buyin: float | None = Query(default=None),
    date_from: str | None = Query(default=None),
    date_to: str | None = Query(default=None),
    tourney_id: int | None = Query(default=None),
    action: str = Query(default="vpip"),
    refresh: bool = Query(default=False),
) -> dict[str, Any]:
    try:
        return get_stats_ranges(
            player=player,
            db=db,
            position=position,
            min_stack_bb=min_stack_bb,
            max_stack_bb=max_stack_bb,
            min_buyin=min_buyin,
            max_buyin=max_buyin,
            date_from=date_from,
            date_to=date_to,
            tourney_id=tourney_id,
            action=action,
            refresh=refresh,
        )
    except StatsError as exc:
        detail = str(exc)
        status = 400 if detail.startswith("Unknown ") else 503
        raise HTTPException(status_code=status, detail=detail) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=503, detail=f"failed to load stats ranges: {exc}"
        ) from exc


# ---------------------------------------------------------------------------
# Auto-EV batch hand reviewer
# ---------------------------------------------------------------------------
class AutoEvStartRequest(BaseModel):
    player: str
    id_tourney: int | None = None
    limit: int = 20
    mode: str = "smart"
    range_mode: str = "gto"
    engine: str = "gpu_hip"
    precision: str = "bf16"
    iterations: int = 500
    accuracy: float = 0.5
    force: bool = False


@app.post("/auto-ev/start")
def auto_ev_start(payload: AutoEvStartRequest) -> dict[str, Any]:
    if not payload.player or not payload.player.strip():
        raise HTTPException(status_code=400, detail="player is required")
    if payload.limit < 1 or payload.limit > 500:
        raise HTTPException(status_code=400, detail="limit must be between 1 and 500")
    started = companion_auto_ev.runner.start(payload.model_dump())
    if started is None:
        raise HTTPException(status_code=409, detail="auto-ev job already running")
    return {"status": "started", "job_id": started["job_id"]}


@app.get("/auto-ev/status")
def auto_ev_status(since_seq: int = 0) -> dict[str, Any]:
    return companion_auto_ev.runner.status(since_seq=since_seq)


@app.post("/auto-ev/stop")
def auto_ev_stop() -> dict[str, Any]:
    return {"status": companion_auto_ev.runner.stop()}


@app.get("/auto-ev/results")
def auto_ev_results(
    player: str | None = None,
    id_tourney: int | None = None,
    limit: int = Query(50, ge=1, le=500),
) -> dict[str, Any]:
    try:
        rows = companion_auto_ev.results(
            player=player, id_tourney=id_tourney, limit=limit
        )
    except Exception as exc:
        raise HTTPException(
            status_code=503, detail=f"failed to load auto-ev results: {exc}"
        ) from exc
    return {"results": [_serialise_row(row) for row in rows]}
