"""FastAPI Companion API for PT4 + texassolver_db tourney review."""
# ruff: noqa: I001

from __future__ import annotations

import logging
from decimal import Decimal
from typing import Any

from fastapi import FastAPI, HTTPException, Query

from db import (
    default_players,
    get_config_snapshot,
    pt4_connection,
    pt4_databases,
    solver_connection,
    solver_url,
)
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
    preselected_turn = decode_card(int(row.get("card_4") or 0))
    preselected_river = decode_card(int(row.get("card_5") or 0))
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
