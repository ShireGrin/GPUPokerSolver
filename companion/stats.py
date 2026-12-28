"""PT4 stats and range analytics queries for the Companion API.

All SQL is parameterized psycopg2-style and mirrors the join conventions used in
``companion/pt4.py`` (tourney_hand_player_statistics <-> tourney_hand_summary,
lookup_positions, tourney_blinds and tourney_summary for buyin/date fields).

texassolver_db access (``player_gto_decisions``) degrades gracefully: when the
solver DB or table is unavailable the stats payload still returns with zeroed
GTO fields instead of failing the request.
"""

from __future__ import annotations

import logging
from typing import Any

from cache import cache_get, cache_set, get_cache_hand_bucket, is_cache_enabled, make_cache_key
from db import pt4_connection, solver_connection

logger = logging.getLogger(__name__)

POSITIONS: tuple[str, ...] = ("EP", "MP", "CO", "BTN", "SB", "BB")

STACK_BUCKETS: tuple[tuple[str, float | None, float | None], ...] = (
    ("0-8bb", None, 8.0),
    ("8-20bb", 8.0, 20.0),
    ("20-35bb", 20.0, 35.0),
    ("35-60bb", 35.0, 60.0),
    ("60+bb", 60.0, None),
)

RANGE_ACTIONS: tuple[str, ...] = ("all", "vpip", "pfr", "rfi", "call", "limp")

_RANK_ORDER = "23456789TJQKA"


class StatsError(RuntimeError):
    """Raised when the PT4 database cannot be reached or a query fails."""


# ---------------------------------------------------------------------------
# Hand normalization (169 hand classes)
# ---------------------------------------------------------------------------
def normalize_hole_cards(raw: str | None) -> str | None:
    """Normalize a PT4 ``hole_cards`` string to a 169-class code (AA, AKs, AKo)."""
    if not raw:
        return None
    compact = raw.strip()
    upper = compact.upper()
    ranks = "".join(ch for ch in upper if ch in _RANK_ORDER)
    if len(ranks) < 2:
        return None
    a, b = ranks[0], ranks[1]
    if a == b:
        return a + b
    hi, lo = (a, b) if _RANK_ORDER.index(a) >= _RANK_ORDER.index(b) else (b, a)
    # 3-char lookup_hole_cards format: e.g. 'AKs', 'AKo'
    if len(compact) == 3 and compact[2].lower() in ("s", "o"):
        return hi + lo + compact[2].lower()
    # 4-char concrete combo format: e.g. 'AhKd', 'KhAh'
    suited = len(compact) == 4 and compact[1].lower() == compact[3].lower()
    return hi + lo + ("s" if suited else "o")


_POS_CASE = (
    "CASE "
    "WHEN pos.flg_sb THEN 'SB' "
    "WHEN pos.flg_bb THEN 'BB' "
    "WHEN pos.flg_btn THEN 'BTN' "
    "WHEN pos.flg_co THEN 'CO' "
    "WHEN pos.flg_mp THEN 'MP' "
    "WHEN pos.flg_ep THEN 'EP' "
    "ELSE 'OTHER' END"
)


_STACK_BB_EXPR = "COALESCE(thps.amt_p_effective_stack, 0) / NULLIF(bl.amt_bb, 0)"


_STACK_BUCKET_CASE = (
    f"CASE "
    f"WHEN {_STACK_BB_EXPR} < 8 THEN '0-8bb' "
    f"WHEN {_STACK_BB_EXPR} < 20 THEN '8-20bb' "
    f"WHEN {_STACK_BB_EXPR} < 35 THEN '20-35bb' "
    f"WHEN {_STACK_BB_EXPR} < 60 THEN '35-60bb' "
    f"ELSE '60+bb' END"
)


def _split_players(player: str | None) -> list[str]:
    if not player:
        return []
    return [p.strip().lower() for p in player.split(",") if p.strip()]


# ---------------------------------------------------------------------------
# Filter building
# ---------------------------------------------------------------------------
def _build_where(filters: dict[str, Any]) -> tuple[str, list[Any]]:
    """Build a parameterized WHERE clause from user filters."""
    clauses: list[str] = []
    params: list[Any] = []

    players = _split_players(filters.get("player"))
    if players:
        clauses.append("lower(p.player_name) = ANY(%s)")
        params.append(players)

    position = filters.get("position")
    if position:
        pos = position.upper()
        if pos not in POSITIONS:
            raise StatsError(f"Unknown position: {position}")
        clauses.append(f"({_POS_CASE}) = %s")
        params.append(pos)

    min_stack = filters.get("min_stack_bb")
    if min_stack is not None:
        clauses.append(f"{_STACK_BB_EXPR} >= %s")
        params.append(float(min_stack))

    max_stack = filters.get("max_stack_bb")
    if max_stack is not None:
        clauses.append(f"{_STACK_BB_EXPR} <= %s")
        params.append(float(max_stack))

    min_buyin = filters.get("min_buyin")
    if min_buyin is not None:
        clauses.append("COALESCE(ts.amt_buyin, 0) >= %s")
        params.append(float(min_buyin))

    max_buyin = filters.get("max_buyin")
    if max_buyin is not None:
        clauses.append("COALESCE(ts.amt_buyin, 0) <= %s")
        params.append(float(max_buyin))

    date_from = filters.get("date_from")
    if date_from:
        clauses.append("ths.date_played >= %s")
        params.append(date_from)

    date_to = filters.get("date_to")
    if date_to:
        date_to_str = str(date_to).strip()
        # Treat plain YYYY-MM-DD dates as inclusive of the entire end day.
        if len(date_to_str) == 10 and date_to_str[4] == "-" and date_to_str[7] == "-":
            clauses.append("ths.date_played < (%s::date + INTERVAL '1 day')")
        else:
            clauses.append("ths.date_played <= %s")
        params.append(date_to_str)

    tourney_id = filters.get("tourney_id")
    if tourney_id is not None:
        clauses.append("ths.id_tourney = %s")
        params.append(tourney_id)

    where = " AND ".join(clauses) if clauses else "TRUE"
    return where, params


_BASE_FROM = """
FROM tourney_hand_player_statistics thps
JOIN tourney_hand_summary ths ON ths.id_hand = thps.id_hand
JOIN player p ON p.id_player = thps.id_player
JOIN tourney_blinds bl ON bl.id_blinds = thps.id_blinds
LEFT JOIN tourney_summary ts ON ts.id_tourney = ths.id_tourney
JOIN lookup_positions pos
  ON pos.position = thps.position
 AND pos.cnt_players = COALESCE(thps.cnt_players_lookup_position, thps.cnt_players)
"""


_POSITION_ORDER = "pos_label"


_BB_COL = "NULLIF(bl.amt_bb, 0)"


_SUMMARY_AGG = f"""
SELECT
    COUNT(*) AS hands,
    SUM(CASE WHEN thps.flg_vpip THEN 1 ELSE 0 END) AS vpip_hands,
    SUM(CASE WHEN thps.cnt_p_raise > 0 THEN 1 ELSE 0 END) AS pfr_hands,
    SUM(CASE WHEN thps.flg_p_3bet THEN 1 ELSE 0 END) AS threebet_hands,
    SUM(COALESCE(thps.amt_won, 0) / {_BB_COL}) AS net_bb,
    SUM(COALESCE(thps.amt_expected_won, 0) / {_BB_COL}) AS ev_bb,
    SUM(CASE WHEN thps.flg_p_3bet_opp THEN 1 ELSE 0 END) AS threebet_opp
"""


# ---------------------------------------------------------------------------
# GTO decisions (texassolver_db, graceful degradation)
# ---------------------------------------------------------------------------
def _gto_metrics(hands: int, player: str | None) -> tuple[int, float]:
    """Return (gto_decisions, total_ev_loss) or (0, 0.0) if solver DB unavailable."""
    _ = hands
    players = _split_players(player)
    try:
        with solver_connection() as conn:
            cur = conn.cursor()
            if players:
                cur.execute(
                    "SELECT COUNT(*), COALESCE(SUM(d.ev_loss), 0) "
                    "FROM player_gto_decisions d "
                    "JOIN players pl ON pl.id_player = d.id_player "
                    "WHERE lower(pl.player_name) = ANY(%s)",
                    (players,),
                )
            else:
                cur.execute(
                    "SELECT COUNT(*), COALESCE(SUM(ev_loss), 0) FROM player_gto_decisions"
                )
            row = cur.fetchone()
        if not row:
            return 0, 0.0
        return int(row[0] or 0), float(row[1] or 0.0)
    except Exception as exc:  # noqa: BLE001 - graceful degradation by design
        logger.debug("solver DB unavailable for GTO metrics: %s", exc)
        return 0, 0.0


def _pt4_hand_bucket(db: str | None) -> int | None:
    """Return ``MAX(id_hand) // bucket`` (~0.1ms index-only scan) so the cache
    automatically busts every N newly imported PT4 hands without thrashing on
    every single hand."""
    bucket_size = get_cache_hand_bucket()
    if bucket_size <= 0 or not is_cache_enabled():
        return None
    try:
        with pt4_connection(db) as conn:
            cur = conn.cursor()
            cur.execute("SELECT COALESCE(MAX(id_hand), 0) FROM tourney_hand_summary")
            row = cur.fetchone()
        max_id = int(row[0] or 0) if row else 0
        return max_id // bucket_size
    except Exception as exc:  # noqa: BLE001 - fail open
        logger.debug("PT4 hand bucket lookup failed: %s", exc)
        return None


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------
def get_stats_summary(
    player: str | None = None,
    db: str | None = None,
    position: str | None = None,
    min_stack_bb: float | None = None,
    max_stack_bb: float | None = None,
    min_buyin: float | None = None,
    max_buyin: float | None = None,
    date_from: str | None = None,
    date_to: str | None = None,
    tourney_id: int | None = None,
    refresh: bool = False,
) -> dict[str, Any]:
    """Return overall stats, per-position breakdown and per-stack breakdown."""
    filters = {
        "player": player,
        "position": position,
        "min_stack_bb": min_stack_bb,
        "max_stack_bb": max_stack_bb,
        "min_buyin": min_buyin,
        "max_buyin": max_buyin,
        "date_from": date_from,
        "date_to": date_to,
        "tourney_id": tourney_id,
    }
    where, params = _build_where(filters)

    hand_bucket = _pt4_hand_bucket(db)
    cache_key = make_cache_key("summary", {"db": db, "hand_bucket": hand_bucket, **filters})
    if not refresh:
        cached = cache_get(cache_key)
        if cached is not None:
            return {**cached, "cached": True}

    try:
        with pt4_connection(db) as conn:
            cur = conn.cursor()

            # Overall summary
            cur.execute(
                _SUMMARY_AGG + _BASE_FROM + f"WHERE {where}",
                params,
            )
            row = cur.fetchone() or (0, 0, 0, 0, 0, 0, 0)
            hands = int(row[0] or 0)
            vpip_hands = int(row[1] or 0)
            pfr_hands = int(row[2] or 0)
            threebet_hands = int(row[3] or 0)
            net_bb = float(row[4] or 0.0)
            ev_bb = float(row[5] or 0.0)
            threebet_opp = int(row[6] or 0) if len(row) > 6 else hands

            # By position
            cur.execute(
                f"SELECT ({_POS_CASE}) AS pos_label, COUNT(*), "
                f"SUM(CASE WHEN thps.flg_vpip THEN 1 ELSE 0 END), "
                f"SUM(CASE WHEN thps.cnt_p_raise > 0 THEN 1 ELSE 0 END), "
                f"SUM(COALESCE(thps.amt_won, 0) / {_BB_COL}), "
                f"SUM(COALESCE(thps.amt_expected_won, 0) / {_BB_COL}) "
                + _BASE_FROM
                + f"WHERE {where} GROUP BY pos_label ORDER BY {_POSITION_ORDER}",
                params,
            )
            pos_rows = {r[0]: r for r in cur.fetchall()}

            # By stack bucket (grouped in SQL so large PT4 DBs return at most 5 rows)
            cur.execute(
                f"SELECT ({_STACK_BUCKET_CASE}) AS stack_bucket, "
                f"COUNT(*), "
                f"SUM(CASE WHEN thps.flg_vpip THEN 1 ELSE 0 END), "
                f"SUM(CASE WHEN thps.cnt_p_raise > 0 THEN 1 ELSE 0 END), "
                f"SUM(COALESCE(thps.amt_won, 0) / {_BB_COL}), "
                f"SUM(COALESCE(thps.amt_expected_won, 0) / {_BB_COL}) "
                + _BASE_FROM
                + f"WHERE {where} GROUP BY stack_bucket",
                params,
            )
            stack_rows = cur.fetchall()
    except StatsError:
        raise
    except Exception as exc:
        raise StatsError(f"PT4 database unreachable or query failed: {exc}") from exc

    def _pct(num: int, den: int) -> float:
        return round((num / den) * 100.0, 2) if den else 0.0

    def _per100(value: float, count: int) -> float:
        return round((value / count) * 100.0, 2) if count else 0.0

    gto_decisions, total_ev_loss = _gto_metrics(hands, player)

    overall = {
        "hands": hands,
        "vpip_pct": _pct(vpip_hands, hands),
        "pfr_pct": _pct(pfr_hands, hands),
        "threebet_pct": _pct(threebet_hands, threebet_opp),
        "net_bb": round(net_bb, 2),
        "ev_bb": round(ev_bb, 2),
        "bb_per_100": _per100(net_bb, hands),
        "ev_bb_per_100": _per100(ev_bb, hands),
        "gto_decisions": gto_decisions,
        "total_ev_loss": round(total_ev_loss, 2),
    }

    by_position: list[dict[str, Any]] = []
    for label in POSITIONS:
        r = pos_rows.get(label)
        cnt = int(r[1] or 0) if r else 0
        by_position.append(
            {
                "position": label,
                "hands": cnt,
                "vpip_pct": _pct(int(r[2] or 0), cnt) if r else 0.0,
                "pfr_pct": _pct(int(r[3] or 0), cnt) if r else 0.0,
                "net_bb": round(float(r[4] or 0.0), 2) if r else 0.0,
                "ev_bb": round(float(r[5] or 0.0), 2) if r else 0.0,
            }
        )

    by_stack: list[dict[str, Any]] = []
    bucket_map: dict[str, tuple[int, int, int, float, float]] = {}
    for sr in stack_rows:
        skey = sr[0]
        if skey is None:
            continue
        if isinstance(skey, str) and skey in {b[0] for b in STACK_BUCKETS}:
            bname = skey
        else:
            sval = float(skey)
            bname = STACK_BUCKETS[-1][0]
            for label, low, high in STACK_BUCKETS:
                if (low is None or sval >= low) and (high is None or sval < high):
                    bname = label
                    break
        prev = bucket_map.get(bname, (0, 0, 0, 0.0, 0.0))
        bucket_map[bname] = (
            prev[0] + int(sr[1] or 0),
            prev[1] + int(sr[2] or 0),
            prev[2] + int(sr[3] or 0),
            prev[3] + float(sr[4] or 0.0),
            prev[4] + float(sr[5] or 0.0),
        )
    for label, _low, _high in STACK_BUCKETS:
        cnt, vpip_h, pfr_h, n_bb, e_bb = bucket_map.get(label, (0, 0, 0, 0.0, 0.0))
        by_stack.append(
            {
                "bucket": label,
                "hands": cnt,
                "vpip_pct": _pct(vpip_h, cnt),
                "pfr_pct": _pct(pfr_h, cnt),
                "net_bb": round(n_bb, 2),
                "ev_bb": round(e_bb, 2),
            }
        )

    result = {
        "overall": overall,
        "by_position": by_position,
        "by_stack": by_stack,
    }
    cache_set(cache_key, result)
    return {**result, "cached": False}


def _action_condition(action: str) -> str:
    if action == "vpip":
        return "thps.flg_vpip"
    if action == "pfr":
        return "thps.cnt_p_raise > 0"
    if action == "rfi":
        return "thps.flg_p_first_raise AND thps.flg_p_open_opp"
    if action == "call":
        return "thps.flg_p_limp OR thps.cnt_p_call > 0"
    if action == "limp":
        return "thps.flg_p_limp"
    return "TRUE"


def get_stats_ranges(
    player: str | None = None,
    db: str | None = None,
    position: str | None = None,
    min_stack_bb: float | None = None,
    max_stack_bb: float | None = None,
    min_buyin: float | None = None,
    max_buyin: float | None = None,
    date_from: str | None = None,
    date_to: str | None = None,
    tourney_id: int | None = None,
    action: str = "all",
    refresh: bool = False,
) -> dict[str, Any]:
    """Return per-hand-class frequency stats and a TexasSolver range_text."""
    if action not in RANGE_ACTIONS:
        raise StatsError(f"Unknown action: {action}")

    filters = {
        "player": player,
        "position": position,
        "min_stack_bb": min_stack_bb,
        "max_stack_bb": max_stack_bb,
        "min_buyin": min_buyin,
        "max_buyin": max_buyin,
        "date_from": date_from,
        "date_to": date_to,
        "tourney_id": tourney_id,
    }
    where, params = _build_where(filters)
    act_cond = _action_condition(action)

    hand_bucket = _pt4_hand_bucket(db)
    cache_key = make_cache_key(
        "ranges", {"db": db, "action": action, "hand_bucket": hand_bucket, **filters}
    )
    if not refresh:
        cached = cache_get(cache_key)
        if cached is not None:
            return {**cached, "cached": True}

    if action == "all":
        net_expr = f"SUM(COALESCE(thps.amt_won, 0) / {_BB_COL})"
        ev_expr = f"SUM(COALESCE(thps.amt_expected_won, 0) / {_BB_COL})"
    else:
        # Scope Net/EV BB to hands where Hero actually took the selected action
        # (so folded-ante hands like unplayed 96o don't pollute VPIP/PFR/RFI EV).
        net_expr = (
            f"SUM(CASE WHEN {act_cond} THEN COALESCE(thps.amt_won, 0) / {_BB_COL} ELSE 0 END)"
        )
        ev_expr = (
            f"SUM(CASE WHEN {act_cond} THEN COALESCE(thps.amt_expected_won, 0) / {_BB_COL} ELSE 0 END)"
        )

    try:
        with pt4_connection(db) as conn:
            cur = conn.cursor()
            cur.execute(
                f"SELECT hc.hole_cards, "
                f"COUNT(*), "
                f"SUM(CASE WHEN {act_cond} THEN 1 ELSE 0 END), "
                f"{net_expr}, "
                f"{ev_expr} "
                + _BASE_FROM
                + "JOIN lookup_hole_cards hc "
                + "ON hc.id_holecard = thps.id_holecard AND hc.id_gametype = thps.id_gametype "
                + f"WHERE {where} AND hc.hole_cards IS NOT NULL "
                f"GROUP BY hc.hole_cards",
                params,
            )
            rows = cur.fetchall()
    except StatsError:
        raise
    except Exception as exc:
        raise StatsError(f"PT4 database unreachable or query failed: {exc}") from exc

    agg: dict[str, dict[str, float]] = {}
    for raw_cards, dealt, played, net, ev in rows:
        code = normalize_hole_cards(raw_cards)
        if not code:
            continue
        slot = agg.setdefault(code, {"dealt": 0.0, "played": 0.0, "net_bb": 0.0, "ev_bb": 0.0})
        slot["dealt"] += float(dealt or 0)
        slot["played"] += float(played or 0)
        slot["net_bb"] += float(net or 0.0)
        slot["ev_bb"] += float(ev or 0.0)

    total_dealt = int(sum(v["dealt"] for v in agg.values()))
    total_played = int(sum(v["played"] for v in agg.values()))

    hands: dict[str, dict[str, Any]] = {}
    for code, v in agg.items():
        dealt = int(v["dealt"])
        played = int(v["played"])
        freq = round(played / dealt, 4) if dealt else 0.0
        net_bb = v["net_bb"]
        ev_bb = v["ev_bb"]
        denom = dealt if action == "all" else played
        hands[code] = {
            "dealt": dealt,
            "played": played,
            "freq": freq,
            "net_bb": round(net_bb, 2),
            "ev_bb": round(ev_bb, 2),
            "bb_per_100": round((net_bb / denom) * 100.0, 2) if denom else 0.0,
            "ev_bb_per_100": round((ev_bb / denom) * 100.0, 2) if denom else 0.0,
        }

    range_parts = [
        f"{code}:{v['freq']:.2f}" for code, v in hands.items() if v["freq"] > 0
    ]
    range_text = ",".join(range_parts)

    result = {
        "hands": hands,
        "total_dealt": total_dealt,
        "total_played": total_played,
        "vpip_pct": round((total_played / total_dealt) * 100.0, 2) if total_dealt else 0.0,
        "range_text": range_text,
    }
    cache_set(cache_key, result)
    return {**result, "cached": False}
