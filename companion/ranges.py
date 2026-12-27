"""Baseline GTO OOP/IP ranges and villain cluster range lookup."""

from __future__ import annotations

import logging
from typing import Any

logger = logging.getLogger(__name__)

RANKS = "23456789TJQKA"

# Compact, solver-friendly baseline ranges (percent-weighted string format).
BASELINE_OOP_RANGE = (
    "AA:1,KK:1,QQ:1,JJ:1,TT:1,99:1,88:1,77:1,66:1,55:1,44:1,33:1,22:1,"
    "AKs:1,AQs:1,AJs:1,ATs:1,A9s:1,A8s:1,A7s:1,A6s:1,A5s:1,A4s:1,A3s:1,A2s:1,"
    "KQs:1,KJs:1,KTs:1,K9s:1,K8s:1,K7s:1,K6s:1,K5s:1,K4s:1,K3s:1,K2s:1,"
    "QJs:1,QTs:1,Q9s:1,Q8s:1,Q7s:1,Q6s:1,Q5s:1,Q4s:1,Q3s:1,Q2s:1,"
    "JTs:1,J9s:1,J8s:1,J7s:1,J6s:1,J5s:1,J4s:1,J3s:1,J2s:1,"
    "T9s:1,T8s:1,T7s:1,T6s:1,T5s:1,T4s:1,T3s:1,T2s:1,"
    "98s:1,97s:1,96s:1,95s:1,94s:1,93s:1,92s:1,87s:1,86s:1,85s:1,84s:1,83s:1,82s:1,"
    "76s:1,75s:1,74s:1,73s:1,72s:1,65s:1,64s:1,63s:1,62s:1,54s:1,53s:1,52s:1,43s:1,42s:1,32s:1,"
    "AKo:1,AQo:1,AJo:1,ATo:1,A9o:1,A8o:1,A7o:1,A6o:1,A5o:1,A4o:1,A3o:1,A2o:1,"
    "KQo:1,KJo:1,KTo:1,K9o:1,K8o:1,K7o:1,K6o:1,K5o:1,K4o:1,K3o:1,K2o:1,"
    "QJo:1,QTo:1,Q9o:1,Q8o:1,Q7o:1,Q6o:1,Q5o:1,Q4o:1,Q3o:1,Q2o:1,"
    "JTo:1,J9o:1,J8o:1,J7o:1,J6o:1,J5o:1,J4o:1,J3o:1,J2o:1,"
    "T9o:1,T8o:1,T7o:1,T6o:1,T5o:1,T4o:1,T3o:1,T2o:1,"
    "98o:1,97o:1,96o:1,95o:1,94o:1,93o:1,92o:1,87o:1,86o:1,85o:1,84o:1,83o:1,82o:1,"
    "76o:1,75o:1,74o:1,73o:1,72o:1,65o:1,64o:1,63o:1,62o:1,54o:1,53o:1,52o:1,43o:1,42o:1,32o:1"
)

BASELINE_IP_RANGE = BASELINE_OOP_RANGE


def baseline_gto_ranges() -> tuple[str, str]:
    """Return (range_oop, range_ip) baseline GTO strings."""
    return BASELINE_OOP_RANGE, BASELINE_IP_RANGE


def _normalise_range_text(text: str | None) -> str:
    if not text:
        return ""
    text = text.strip()
    if not text:
        return ""
    # range_counts format is "AA:123.0,KK:98.0,..." -> keep as-is if already weighted.
    return text


def lookup_cluster_range(
    solver_cursor,
    cluster_name: str | None,
    position_name: str = "BTN",
    scenario_name: str = "SRP_call",
    stack_bb: float | None = None,
) -> str | None:
    """Best-effort lookup of a villain cluster range from texassolver_db.cluster_ranges.

    Returns None when the cluster/table/column is unavailable so callers can fall
    back cleanly to baseline GTO ranges.
    """
    if not cluster_name or solver_cursor is None:
        return None

    # Prefer the clean weighted range_text; fall back to range_counts if needed.
    queries = [
        (
            (
                "SELECT cr.range_text "
                "FROM cluster_ranges cr "
                "JOIN profile_clusters c ON cr.id_cluster = c.id_cluster "
                "WHERE c.cluster_name = %s "
                "ORDER BY cr.id LIMIT 1"
            ),
            (cluster_name,),
        ),
        (
            (
                "SELECT cr.range_counts "
                "FROM cluster_ranges cr "
                "JOIN profile_clusters c ON cr.id_cluster = c.id_cluster "
                "JOIN action_scenarios s ON cr.id_scenario = s.id_scenario "
                "WHERE c.cluster_name = %s AND s.name = %s "
                "ORDER BY cr.id LIMIT 1"
            ),
            (cluster_name, scenario_name),
        ),
    ]

    for sql, params in queries:
        try:
            solver_cursor.execute(sql, params)
            row = solver_cursor.fetchone()
        except Exception:  # noqa: BLE001 - schema may differ or DB offline
            try:
                solver_cursor.connection.rollback()
            except Exception:  # noqa: BLE001
                logger.debug("ignoring rollback error")
            continue
        if row and row[0]:
            value = _normalise_range_text(str(row[0]))
            if value:
                return value
    return None


def build_solver_payload(
    board: str,
    pot: float,
    effective_stack: float,
    range_oop: str,
    range_ip: str,
    street: str = "flop",
) -> dict[str, Any]:
    """Build a POST /tree/build-compatible payload with tournament bet sizes."""
    return {
        "board": board,
        "range_oop": range_oop,
        "range_ip": range_ip,
        "pot": float(pot),
        "effective_stack": float(effective_stack),
        "street": street,
        "bet_sizes": {
            "flop": [33, 75],
            "turn": [50, 100],
            "river": [50, 100],
        },
    }
