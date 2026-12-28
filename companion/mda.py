"""MDA Profile Cluster Explorer queries ported from src/ui/profileclusterexplorer.cpp."""

from __future__ import annotations

from decimal import Decimal
from typing import Any


def _as_float(value: Any) -> float | None:
    """Coerce Postgres Decimal/numeric values to float while preserving None."""
    if value is None:
        return None
    if isinstance(value, bool):
        return float(value)
    if isinstance(value, (int, float, Decimal)):
        return float(value)
    return float(value)


def _parse_pairs(text: str | None) -> list[tuple[str, float]]:
    pairs: list[tuple[str, float]] = []
    if not text:
        return pairs
    for part in str(text).split(","):
        kv = part.split(":")
        if len(kv) >= 2:
            try:
                pairs.append((kv[0].strip(), float(kv[1])))
            except (TypeError, ValueError):
                continue
    return pairs


def fetch_mda_filters(conn: Any) -> dict[str, Any]:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT id_cluster, cluster_name, vpip_mean, pfr_mean, "
            "threebet_mean, af_mean, wtsd_mean "
            "FROM profile_clusters ORDER BY id_cluster"
        )
        clusters = [
            {
                "id_cluster": r[0],
                "cluster_name": r[1],
                "vpip_mean": _as_float(r[2]),
                "pfr_mean": _as_float(r[3]),
                "threebet_mean": _as_float(r[4]),
                "af_mean": _as_float(r[5]),
                "wtsd_mean": _as_float(r[6]),
            }
            for r in cur.fetchall()
        ]

        cur.execute(
            "SELECT id_scenario, name, description, frequency, typical_pot_bb, "
            "parent_scenario_id FROM action_scenarios ORDER BY id_scenario"
        )
        scenarios = [
            {
                "id_scenario": r[0],
                "name": r[1],
                "description": r[2],
                "frequency": _as_float(r[3]),
                "typical_pot_bb": _as_float(r[4]),
                "parent_scenario_id": r[5],
            }
            for r in cur.fetchall()
        ]

        cur.execute("SELECT id_position, name, seat_order FROM positions ORDER BY seat_order")
        positions = [
            {"id_position": r[0], "name": r[1], "seat_order": r[2]}
            for r in cur.fetchall()
        ]

        cur.execute(
            "SELECT id_stack_cluster, cluster_name, bb_min, bb_max "
            "FROM stack_clusters ORDER BY bb_min"
        )
        stack_clusters = [
            {
                "id_stack_cluster": r[0],
                "cluster_name": r[1],
                "bb_min": _as_float(r[2]),
                "bb_max": _as_float(r[3]),
            }
            for r in cur.fetchall()
        ]

    return {
        "clusters": clusters,
        "scenarios": scenarios,
        "positions": positions,
        "stack_clusters": stack_clusters,
    }


def _aggregate_range(rows: list[tuple[Any, Any, Any]], clean: bool) -> dict[str, Any]:
    sum_count: dict[str, float] = {}
    num_rows = 0
    for row in rows:
        range_text, range_true, range_counts = row[0], row[1], row[2]
        # C++ sums prob map as well, but only counts drive the clean/raw math.
        _ = range_text, range_true
        for hand, c in _parse_pairs(range_counts):
            sum_count[hand] = sum_count.get(hand, 0.0) + c
        num_rows += 1

    if num_rows == 0 or not sum_count:
        return {
            "range_text": "",
            "hands": {},
            "total_hands": 0,
            "rows_matched": num_rows,
            "editable": False,
        }

    max_count = max(sum_count.values())
    sorted_counts = sorted(sum_count.values(), reverse=True)
    ceiling_items = min(5, len(sorted_counts))
    ceiling_count = sum(sorted_counts[:ceiling_items]) / ceiling_items if ceiling_items > 0 else 0.0
    ceiling_count = max(ceiling_count, 1.0)

    hands: dict[str, dict[str, float]] = {}
    new_parts: list[str] = []
    total_count = 0.0
    for hand, sum_c in sum_count.items():
        total_count += sum_c
        if clean:
            if sum_c / ceiling_count < 0.20:
                continue
            final_prob = min(1.0, sum_c / ceiling_count)
        else:
            final_prob = min(1.0, sum_c / max_count) if max_count > 0.001 else 0.0
        hands[hand] = {"weight": final_prob, "count": sum_c}
        new_parts.append(f"{hand}:{final_prob:.2f}:{sum_c:.1f}")

    return {
        "range_text": ",".join(new_parts),
        "hands": hands,
        "total_hands": round(total_count),
        "rows_matched": num_rows,
        "editable": False,
    }


def _exact_range(row: tuple[Any, Any, Any], clean: bool) -> dict[str, Any]:
    range_text, range_true, range_counts = row[0], row[1], row[2]
    prob_txt = range_text if clean else range_true
    count_map = {hand: c for hand, c in _parse_pairs(range_counts)}
    total_count = sum(count_map.values())

    hands: dict[str, dict[str, float]] = {}
    new_parts: list[str] = []
    for hand, prob in _parse_pairs(prob_txt):
        c = count_map.get(hand, 0.0)
        hands[hand] = {"weight": prob, "count": c}
        new_parts.append(f"{hand}:{prob:.2f}:{c:.1f}")

    return {
        "range_text": ",".join(new_parts),
        "hands": hands,
        "total_hands": round(total_count),
        "rows_matched": 1,
        "editable": True,
    }


def load_mda_range(
    conn: Any,
    cluster_id: int = 0,
    scenario_id: int = 0,
    position_id: int = 0,
    stack_id: int = 0,
    clean: bool = True,
) -> dict[str, Any]:
    sql = "SELECT range_text, range_true, range_counts FROM cluster_ranges WHERE 1=1"
    params: list[Any] = []
    if cluster_id != 0:
        sql += " AND id_cluster = %s"
        params.append(cluster_id)
    if scenario_id != 0:
        sql += " AND id_scenario = %s"
        params.append(scenario_id)
    if position_id != 0:
        sql += " AND id_position = %s"
        params.append(position_id)
    if stack_id != 0:
        sql += " AND id_stack_cluster = %s"
        params.append(stack_id)

    with conn.cursor() as cur:
        cur.execute(sql, tuple(params))
        rows = list(cur.fetchall())

    is_aggregate = cluster_id == 0 or scenario_id == 0 or position_id == 0 or stack_id == 0
    if is_aggregate:
        return _aggregate_range(rows, clean)
    if not rows:
        return {
            "range_text": "",
            "hands": {},
            "total_hands": 0,
            "rows_matched": 0,
            "editable": True,
        }
    return _exact_range(rows[0], clean)


def save_mda_range(
    conn: Any,
    cluster_id: int,
    scenario_id: int,
    position_id: int,
    stack_id: int,
    range_text: str,
) -> dict[str, Any]:
    if cluster_id == 0 or scenario_id == 0 or position_id == 0 or stack_id == 0:
        raise ValueError(
            "Cannot save to an aggregate range; select specific cluster, "
            "scenario, position, and stack."
        )
    with conn.cursor() as cur:
        cur.execute(
            "INSERT INTO cluster_ranges "
            "(id_cluster, id_position, id_scenario, id_stack_cluster, range_text) "
            "VALUES (%s, %s, %s, %s, %s) "
            "ON CONFLICT (id_cluster, id_position, id_scenario, id_stack_cluster) "
            "DO UPDATE SET range_text = EXCLUDED.range_text",
            (cluster_id, position_id, scenario_id, stack_id, range_text),
        )
    if hasattr(conn, "commit"):
        conn.commit()
    return {
        "status": "ok",
        "cluster_id": cluster_id,
        "scenario_id": scenario_id,
        "position_id": position_id,
        "stack_id": stack_id,
        "range_text": range_text,
    }
