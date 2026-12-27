"""Baseline GTO OOP/IP ranges and villain cluster range lookup."""

from __future__ import annotations

import logging
from typing import Any

logger = logging.getLogger(__name__)

RANKS = "23456789TJQKA"

# Realistic tournament SRP baseline ranges (~40% BB defend vs ~45% BTN open)
# instead of 100% any-two-cards (1326 combos), keeping flop trees compact and fast.
BASELINE_OOP_RANGE = (
    "AA:0.35,KK:0.35,QQ:0.5,JJ:0.75,TT:1,99:1,88:1,77:1,66:1,55:1,44:1,33:1,22:1,"
    "AKs:0.4,AQs:0.5,AJs:0.75,ATs:1,A9s:1,A8s:1,A7s:1,A6s:1,A5s:1,A4s:1,A3s:1,A2s:1,"
    "KQs:0.75,KJs:1,KTs:1,K9s:1,K8s:1,K7s:1,K6s:1,K5s:1,K4s:1,K3s:1,K2s:1,"
    "QJs:1,QTs:1,Q9s:1,Q8s:1,Q7s:1,Q6s:1,Q5s:1,Q4s:0.5,"
    "JTs:1,J9s:1,J8s:1,J7s:1,J6s:0.5,"
    "T9s:1,T8s:1,T7s:1,98s:1,97s:1,87s:1,86s:1,76s:1,75s:1,65s:1,54s:1,"
    "AKo:0.4,AQo:0.75,AJo:1,ATo:1,A9o:1,A8o:1,A7o:1,A6o:0.5,A5o:0.75,"
    "KQo:1,KJo:1,KTo:1,K9o:1,K8o:0.5,"
    "QJo:1,QTo:1,Q9o:0.75,JTo:1,J9o:0.75,T9o:0.75"
)

BASELINE_IP_RANGE = (
    "AA:1,KK:1,QQ:1,JJ:1,TT:1,99:1,88:1,77:1,66:1,55:1,44:1,33:1,22:1,"
    "AKs:1,AQs:1,AJs:1,ATs:1,A9s:1,A8s:1,A7s:1,A6s:1,A5s:1,A4s:1,A3s:1,A2s:1,"
    "KQs:1,KJs:1,KTs:1,K9s:1,K8s:1,K7s:1,K6s:1,K5s:1,K4s:1,K3s:1,K2s:1,"
    "QJs:1,QTs:1,Q9s:1,Q8s:1,Q7s:1,Q6s:1,Q5s:1,"
    "JTs:1,J9s:1,J8s:1,J7s:1,"
    "T9s:1,T8s:1,T7s:1,98s:1,97s:1,87s:1,86s:1,76s:1,65s:1,54s:1,"
    "AKo:1,AQo:1,AJo:1,ATo:1,A9o:1,A8o:1,A7o:1,A6o:1,A5o:1,A4o:1,A3o:1,A2o:1,"
    "KQo:1,KJo:1,KTo:1,K9o:1,K8o:1,K7o:0.5,"
    "QJo:1,QTo:1,Q9o:1,JTo:1,J9o:1,T9o:1"
)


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
