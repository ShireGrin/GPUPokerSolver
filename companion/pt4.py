"""PT4 queries, card decoding, Smart Hand Participation classification."""

from __future__ import annotations

from typing import Any

RANKS = "23456789TJQKA"
SUITS = "cdhs"


def decode_card(card: int) -> str:
    """Decode a PT4 1-based card int using src/ui/pt4importdialog.cpp:222.

    Mapping: ranks = '23456789TJQKA', suits = 'cdhs',
    rank = (c - 1) % 13, suit = (c - 1) // 13.
    """
    if not isinstance(card, int) or card <= 0:
        return ""
    idx = card - 1
    rank = idx % 13
    suit = idx // 13
    if 0 <= rank < len(RANKS) and 0 <= suit < len(SUITS):
        return RANKS[rank] + SUITS[suit]
    return ""


def decode_board(cards: list[int], street: str = "flop") -> str:
    """Decode and truncate board cards to the solvable street."""
    count = {"flop": 3, "turn": 4, "river": 5}.get(street, 3)
    return ",".join(decode_card(c) for c in cards[:count] if decode_card(c))


def _stack_unsolvable(eff_stack: float | None) -> bool:
    """True when an explicit effective stack is present and non-positive (zero-stack/all-in)."""
    if eff_stack is None:
        return False
    try:
        return float(eff_stack) <= 0
    except (TypeError, ValueError):
        return False


def classify_smart_participation(
    flg_f_saw: bool,
    flg_t_saw: bool,
    flg_r_saw: bool,
    cnt_players_f: int | None,
    cnt_players_t: int | None,
    cnt_players_r: int | None,
    *,
    eff_stack_f: float | None = None,
    eff_stack_t: float | None = None,
    eff_stack_r: float | None = None,
) -> dict[str, Any] | None:
    """Classify a hand into Smart Hand Participation buckets.

    Returns dict with solvable_street and label, or None when multiway/unsolvable.
    - 2-way Flop: flg_f_saw and cnt_players_f == 2
    - HU-narrowed Turn: flg_t_saw and cnt_players_f > 2 and cnt_players_t == 2
    - HU-narrowed River: flg_r_saw and cnt_players_t > 2 and cnt_players_r == 2

    Optional effective-stack arguments exclude zero-stack / all-in streets: when
    an argument is provided and <= 0 that street is treated as unsolvable. When
    an argument is None the legacy (stack-agnostic) behaviour is preserved.
    """
    cf = cnt_players_f or 0
    ct = cnt_players_t or 0
    cr = cnt_players_r or 0

    if (
        flg_r_saw
        and ct > 2
        and cr == 2
        and not _stack_unsolvable(eff_stack_r)
    ):
        return {"solvable_street": "river", "label": "HU-narrowed River"}
    if (
        flg_t_saw
        and cf > 2
        and ct == 2
        and not _stack_unsolvable(eff_stack_t)
    ):
        return {"solvable_street": "turn", "label": "HU-narrowed Turn"}
    if flg_f_saw and cf == 2 and not _stack_unsolvable(eff_stack_f):
        return {"solvable_street": "flop", "label": "2-way Flop"}
    return None


# SQL fragments reused by endpoints.
SMART_PARTICIPATION_SQL = """
(
    (ps.flg_f_saw = true AND s.cnt_players_f = 2
        AND COALESCE(ps.amt_f_effective_stack, 0) > 0)
    OR (ps.flg_t_saw = true AND s.cnt_players_f > 2 AND s.cnt_players_t = 2
        AND COALESCE(ps.amt_t_effective_stack, 0) > 0)
    OR (ps.flg_r_saw = true AND s.cnt_players_t > 2 AND s.cnt_players_r = 2
        AND COALESCE(ps.amt_r_effective_stack, 0) > 0)
)
"""


def _player_filter(player: str | None, default_players: list[str]) -> list[str]:
    if player:
        return [p.strip() for p in player.split(",") if p.strip()]
    return default_players


def _placeholders(values: list[Any]) -> str:
    return ",".join(["%s"] * len(values))


def _fetch_dicts(cursor) -> list[dict[str, Any]]:
    cols = [c[0] for c in (cursor.description or [])]
    return [dict(zip(cols, row)) for row in cursor.fetchall()]


def fetch_tourneys(
    pt4_conn,
    player: str | None = None,
    default_players: list[str] | None = None,
    limit: int = 30,
    offset: int = 0,
    max_buyin: float | None = None,
    min_buyin: float | None = None,
) -> list[dict[str, Any]]:
    players = _player_filter(player, default_players or [])
    if not players:
        return []

    clauses = [f"p.player_name IN ({_placeholders(players)})"]
    params: list[Any] = list(players)
    if min_buyin is not None:
        clauses.append("t.amt_buyin >= %s")
        params.append(min_buyin)
    if max_buyin is not None:
        clauses.append("t.amt_buyin <= %s")
        params.append(max_buyin)
    params.extend([limit, offset])

    sql = f"""
        SELECT
            t.id_tourney,
            t.tourney_no,
            t.date_start,
            t.amt_buyin AS buyin,
            t.amt_fee AS fee,
            t.cnt_players,
            MIN(tr.val_finish) AS finish,
            COALESCE(MAX(tr.amt_won), 0) AS amt_won,
            COUNT(DISTINCT s.id_hand) AS total_hands,
            COUNT(DISTINCT CASE WHEN {SMART_PARTICIPATION_SQL} THEN s.id_hand END) AS smart_solvable_hands
        FROM tourney_summary t
        JOIN tourney_hand_summary s ON s.id_tourney = t.id_tourney
        JOIN tourney_hand_player_statistics ps ON ps.id_hand = s.id_hand
        JOIN player p ON p.id_player = ps.id_player
        LEFT JOIN tourney_results tr ON tr.id_tourney = t.id_tourney AND tr.id_player = p.id_player
        WHERE {' AND '.join(clauses)}
        GROUP BY t.id_tourney, t.tourney_no, t.date_start, t.amt_buyin, t.amt_fee, t.cnt_players
        ORDER BY t.date_start DESC NULLS LAST, t.id_tourney DESC
        LIMIT %s OFFSET %s
    """

    with pt4_conn.cursor() as cur:
        cur.execute(sql, params)
        rows = _fetch_dicts(cur)

    for row in rows:
        row["total_ev_loss"] = 0.0
        row["reviewed_decisions"] = 0
    return rows


def fetch_hands(
    pt4_conn,
    id_tourney: int,
    player: str | None = None,
    default_players: list[str] | None = None,
    mode: str = "smart",
    limit: int = 100,
    offset: int = 0,
) -> list[dict[str, Any]]:
    players = _player_filter(player, default_players or [])
    if not players:
        return []

    clauses = [
        "s.id_tourney = %s",
        f"p.player_name IN ({_placeholders(players)})",
    ]
    params: list[Any] = [id_tourney, *players]

    if mode == "smart":
        clauses.append(SMART_PARTICIPATION_SQL)
    elif mode == "flop_hu":
        clauses.append("ps.flg_f_saw = true AND s.cnt_players_f = 2")
    # mode == "all" -> no participation filter

    params.extend([limit, offset])
    sql = f"""
        SELECT
            s.id_hand,
            s.id_tourney,
            s.date_played,
            s.hand_no,
            s.cnt_players,
            s.cnt_players_f,
            s.cnt_players_t,
            s.cnt_players_r,
            s.amt_pot_f,
            s.amt_pot_t,
            s.amt_pot_r,
            ps.amt_f_effective_stack,
            ps.amt_t_effective_stack,
            ps.amt_r_effective_stack,
            s.card_1, s.card_2, s.card_3, s.card_4, s.card_5,
            ps.flg_f_saw, ps.flg_t_saw, ps.flg_r_saw,
            ps.flg_f_has_position, ps.flg_t_has_position, ps.flg_r_has_position,
            ps.holecard_1, ps.holecard_2,
            ps.id_holecard,
            lhc.hole_cards AS hole_cards_class,
            ps.position,
            p.player_name,
            b.amt_bb
        FROM tourney_hand_summary s
        JOIN tourney_hand_player_statistics ps ON ps.id_hand = s.id_hand
        JOIN player p ON p.id_player = ps.id_player
        LEFT JOIN tourney_blinds b ON s.id_blinds = b.id_blinds
        LEFT JOIN lookup_hole_cards lhc ON lhc.id_holecard = ps.id_holecard AND lhc.id_gametype = s.id_gametype
        WHERE {' AND '.join(clauses)}
        ORDER BY s.date_played DESC NULLS LAST, s.id_hand DESC
        LIMIT %s OFFSET %s
    """
    with pt4_conn.cursor() as cur:
        cur.execute(sql, params)
        rows = _fetch_dicts(cur)

    result = []
    for row in rows:
        cls = classify_smart_participation(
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
        row["smart_classification"] = cls
        result.append(row)
    return result


def fetch_hand_detail(pt4_conn, id_hand: int, player: str | None = None) -> dict[str, Any] | None:
    clauses = ["s.id_hand = %s"]
    params: list[Any] = [id_hand]
    if player:
        clauses.append("p.player_name = %s")
        params.append(player)

    sql = f"""
        SELECT
            s.id_hand, s.id_tourney, s.date_played, s.hand_no,
            s.cnt_players, s.cnt_players_f, s.cnt_players_t, s.cnt_players_r,
            s.amt_pot_f, s.amt_pot_t, s.amt_pot_r,
            ps.amt_f_effective_stack, ps.amt_t_effective_stack, ps.amt_r_effective_stack,
            s.card_1, s.card_2, s.card_3, s.card_4, s.card_5,
            ps.flg_f_saw, ps.flg_t_saw, ps.flg_r_saw,
            ps.flg_f_has_position, ps.flg_t_has_position, ps.flg_r_has_position,
            ps.holecard_1, ps.holecard_2, ps.id_holecard,
            lhc.hole_cards AS hole_cards_class, ps.position,
            p.player_name, b.amt_bb
        FROM tourney_hand_summary s
        JOIN tourney_hand_player_statistics ps ON ps.id_hand = s.id_hand
        JOIN player p ON p.id_player = ps.id_player
        LEFT JOIN tourney_blinds b ON s.id_blinds = b.id_blinds
        LEFT JOIN lookup_hole_cards lhc ON lhc.id_holecard = ps.id_holecard AND lhc.id_gametype = s.id_gametype
        WHERE {' AND '.join(clauses)}
        LIMIT 1
    """
    with pt4_conn.cursor() as cur:
        cur.execute(sql, params)
        rows = _fetch_dicts(cur)
    return rows[0] if rows else None


def fetch_villain_name(pt4_conn, id_hand: int, hero_name: str, solvable_street: str) -> str | None:
    flag_col = {"flop": "flg_f_saw", "turn": "flg_t_saw", "river": "flg_r_saw"}.get(solvable_street, "flg_f_saw")
    sql = f"""
        SELECT p.player_name
        FROM tourney_hand_player_statistics ps
        JOIN player p ON p.id_player = ps.id_player
        WHERE ps.id_hand = %s AND ps.{flag_col} = true AND p.player_name <> %s
        LIMIT 1
    """
    with pt4_conn.cursor() as cur:
        cur.execute(sql, (id_hand, hero_name))
        row = cur.fetchone()
    return row[0] if row else None


def fetch_history_text(pt4_conn, id_hand: int) -> str | None:
    try:
        with pt4_conn.cursor() as cur:
            cur.execute("SELECT history FROM tourney_hand_histories WHERE id_hand = %s LIMIT 1", (id_hand,))
            row = cur.fetchone()
        return row[0] if row else None
    except Exception:  # noqa: BLE001 - history table optional
        return None


def fetch_player_profile(solver_conn, player_name: str) -> dict[str, Any] | None:
    sql = """
        SELECT
            p.player_name,
            pp.vpip, pp.pfr, pp.threebet, pp.af, pp.wtsd, pp.cnt_hands,
            c.cluster_name
        FROM players p
        JOIN player_profiles pp ON pp.id_player = p.id_player
        LEFT JOIN profile_clusters c ON c.id_cluster = pp.id_cluster
        WHERE p.player_name = %s
        ORDER BY pp.cnt_hands DESC NULLS LAST
        LIMIT 1
    """
    with solver_conn.cursor() as cur:
        cur.execute(sql, (player_name,))
        rows = _fetch_dicts(cur)
    return rows[0] if rows else None


def fetch_hand_decisions(solver_conn, id_hand: int) -> list[dict[str, Any]]:
    sql = """
        SELECT id_decision, id_hand, id_player, street, action_sequence,
               action_taken, gto_action, ev_action, ev_gto, ev_loss
        FROM player_gto_decisions
        WHERE id_hand = %s
        ORDER BY ev_loss DESC NULLS LAST
    """
    with solver_conn.cursor() as cur:
        cur.execute(sql, (id_hand,))
        return _fetch_dicts(cur)


def fetch_tourney_leaks(solver_conn, id_tourney: int) -> list[dict[str, Any]]:
    sql = """
        SELECT d.id_decision, d.id_hand, d.street, d.action_sequence,
               d.action_taken, d.gto_action, d.ev_action, d.ev_gto, d.ev_loss,
               p.player_name
        FROM player_gto_decisions d
        JOIN hands h ON h.id_hand = d.id_hand
        LEFT JOIN players p ON p.id_player = d.id_player
        WHERE h.id_tourney = %s
        ORDER BY d.ev_loss DESC NULLS LAST
    """
    with solver_conn.cursor() as cur:
        cur.execute(sql, (id_tourney,))
        return _fetch_dicts(cur)
