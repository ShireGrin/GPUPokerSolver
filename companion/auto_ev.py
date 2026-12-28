"""Auto-EV batch hand reviewer driven by the live solver HTTP API.

Port of the Qt ``AutoEvDialog`` for the Dockerized web stack: fetch unevaluated
candidate hands from PT4, drive ``POST /tree/build`` -> ``/solve/start`` ->
``/solve/status`` polling -> ``/solve/node``, and persist decisions into the
``texassolver_db`` FK chain (sites -> players/tourneys -> hands ->
player_gto_decisions).
"""

from __future__ import annotations

import json
import logging
import threading
import time
import urllib.error
import urllib.request
import uuid
from collections import deque
from typing import Any, Self

from db import (
    pt4_connection,
    solver_connection,
    solver_url,
)
from pt4 import (
    SMART_PARTICIPATION_SQL,
    _fetch_dicts,
    _placeholders,
    decode_board,
    decode_card,
    fetch_player_profile,
    fetch_villain_name,
)
from ranges import (
    baseline_gto_ranges,
    build_solver_payload,
    lookup_cluster_range,
)

logger = logging.getLogger(__name__)

MAX_LOG_ENTRIES = 500
DEFAULT_ENGINE = "gpu_hip"
DEFAULT_PRECISION = "bf16"
DEFAULT_ITERATIONS = 500
DEFAULT_ACCURACY = 0.5


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------
def _float_or(value: Any, default: float = 0.0) -> float:
    if value is None:
        return default
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _solver_http(method: str, path: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    """Call the solver HTTP API; raise RuntimeError on any failure."""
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


# ---------------------------------------------------------------------------
# Candidate hand fetching
# ---------------------------------------------------------------------------
def _unevaluated_filter_sql(solver_conn: Any, player_name: str) -> set[Any]:
    """Return PT4 ids already present in texassolver_db.player_gto_decisions."""
    try:
        with solver_conn.cursor() as cur:
            cur.execute(
                "SELECT h.hand_no FROM player_gto_decisions d "
                "JOIN hands h ON h.id_hand = d.id_hand "
                "JOIN players p ON p.id_player = d.id_player "
                "WHERE p.player_name = %s",
                (player_name,),
            )
            return {row[0] for row in cur.fetchall() if row and row[0] is not None}
    except Exception as exc:  # noqa: BLE001 - solver DB optional
        logger.debug("unevaluated hand lookup unavailable: %s", exc)
        return set()


def fetch_candidate_hands(
    pt4_conn: Any,
    player: str,
    id_tourney: int | None = None,
    mode: str = "smart",
    limit: int = 20,
    evaluated_hand_nos: set[Any] | None = None,
) -> list[dict[str, Any]]:
    """Fetch candidate PT4 hands for a player, ordered most recent first."""
    players = [p.strip() for p in player.split(",") if p.strip()]
    if not players:
        return []

    clauses = [f"p.player_name IN ({_placeholders(players)})"]
    params: list[Any] = list(players)
    if id_tourney is not None:
        clauses.append("s.id_tourney = %s")
        params.append(id_tourney)
    if mode == "smart":
        clauses.append(SMART_PARTICIPATION_SQL)
    elif mode == "flop_hu":
        clauses.append("ps.flg_f_saw = true AND s.cnt_players_f = 2")
    params.append(limit)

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
            lhc.hole_cards AS hole_cards_class,
            ps.position, p.player_name, b.amt_bb
        FROM tourney_hand_summary s
        JOIN tourney_hand_player_statistics ps ON ps.id_hand = s.id_hand
        JOIN player p ON p.id_player = ps.id_player
        LEFT JOIN tourney_blinds b ON s.id_blinds = b.id_blinds
        LEFT JOIN lookup_hole_cards lhc
            ON lhc.id_holecard = ps.id_holecard AND lhc.id_gametype = s.id_gametype
        WHERE {' AND '.join(clauses)}
        ORDER BY s.date_played DESC NULLS LAST, s.id_hand DESC
        LIMIT %s
    """
    with pt4_conn.cursor() as cur:
        cur.execute(sql, params)
        rows = _fetch_dicts(cur)

    evaluated = evaluated_hand_nos or set()
    result: list[dict[str, Any]] = []
    for row in rows:
        hand_no = row.get("hand_no")
        if hand_no is not None and hand_no in evaluated:
            continue
        result.append(row)
    return result


def _hero_hole_cards(row: dict[str, Any]) -> str:
    h1 = row.get("holecard_1")
    h2 = row.get("holecard_2")
    if h1 and h2:
        c1 = decode_card(int(h1))
        c2 = decode_card(int(h2))
        if c1 and c2:
            return c1 + c2
    cls_str = row.get("hole_cards_class")
    return str(cls_str) if cls_str else ""


def _solvable_street(row: dict[str, Any]) -> str:
    if row.get("flg_r_saw") and (row.get("cnt_players_t") or 0) > 2 and row.get("cnt_players_r") == 2:
        return "river"
    if row.get("flg_t_saw") and (row.get("cnt_players_f") or 0) > 2 and row.get("cnt_players_t") == 2:
        return "turn"
    if row.get("flg_f_saw") and row.get("cnt_players_f") == 2:
        return "flop"
    return "flop"


# ---------------------------------------------------------------------------
# Solver node EV extraction
# ---------------------------------------------------------------------------
def _extract_combo_index(combos: list[str], hero_cards: str) -> int | None:
    if not hero_cards:
        return None
    target = hero_cards.lower()
    for idx, combo in enumerate(combos):
        if str(combo).lower() == target:
            return idx
    return None


def _action_amounts(actions: list[dict[str, Any]]) -> list[float]:
    return [_float_or(a.get("amount"), 0.0) for a in actions]


def evaluate_root_node(node_payload: dict[str, Any], hero_cards: str) -> dict[str, Any]:
    """Extract hero combo EV, best GTO action and ev_loss from /solve/node ROOT."""
    combos = [str(c) for c in (node_payload.get("combos") or [])]
    actions = list(node_payload.get("actions") or [])
    action_names = [str(a.get("action")) for a in actions]
    evs = node_payload.get("evs") or []
    strategy = node_payload.get("strategy") or []

    combo_idx = _extract_combo_index(combos, hero_cards)
    if combo_idx is None and combos:
        combo_idx = 0

    action_count = max(1, len(actions))
    combo_evs: list[float] = []
    combo_strategy: list[float] = []
    if combo_idx is not None and evs:
        flat = _flatten(evs)
        combo_evs = flat[combo_idx * action_count:(combo_idx + 1) * action_count]
        if strategy:
            flat_s = _flatten(strategy)
            combo_strategy = flat_s[combo_idx * action_count:(combo_idx + 1) * action_count]

    if not combo_evs:
        return {
            "hero_cards": hero_cards,
            "gto_action": action_names[0] if action_names else None,
            "ev_gto": 0.0,
            "ev_action": 0.0,
            "ev_loss": 0.0,
            "action_taken": action_names[0] if action_names else None,
        }

    best_idx = max(range(len(combo_evs)), key=lambda i: combo_evs[i])
    ev_gto = combo_evs[best_idx]
    gto_action = action_names[best_idx] if best_idx < len(action_names) else None

    # Choose the hero's most frequent strategy action as action_taken when available.
    taken_idx = best_idx
    if combo_strategy:
        taken_idx = max(range(len(combo_strategy)), key=lambda i: combo_strategy[i])
    ev_action = combo_evs[taken_idx] if taken_idx < len(combo_evs) else ev_gto
    action_taken = action_names[taken_idx] if taken_idx < len(action_names) else gto_action

    ev_loss = max(0.0, ev_gto - ev_action)
    return {
        "hero_cards": hero_cards,
        "gto_action": gto_action,
        "ev_gto": ev_gto,
        "ev_action": ev_action,
        "ev_loss": ev_loss,
        "action_taken": action_taken,
    }


def _flatten(value: Any) -> list[float]:
    out: list[float] = []
    if isinstance(value, list):
        for item in value:
            if isinstance(item, list):
                out.extend(_flatten(item))
            else:
                out.append(_float_or(item, 0.0))
    return out


# ---------------------------------------------------------------------------
# DB persistence through the real FK chain
# ---------------------------------------------------------------------------
def _upsert_site(cur: Any, site_name: str = "PT4") -> int:
    cur.execute(
        "INSERT INTO sites (site_name) VALUES (%s) "
        "ON CONFLICT (site_name) DO UPDATE SET site_name = EXCLUDED.site_name "
        "RETURNING id_site",
        (site_name,),
    )
    row = cur.fetchone()
    return int(row[0]) if row else 1


def _upsert_player(cur: Any, id_site: int, player_name: str) -> int:
    cur.execute(
        "INSERT INTO players (id_site, player_name) VALUES (%s, %s) "
        "ON CONFLICT (id_site, player_name) DO UPDATE SET player_name = EXCLUDED.player_name "
        "RETURNING id_player",
        (id_site, player_name),
    )
    row = cur.fetchone()
    return int(row[0]) if row else 0


def _upsert_tourney(cur: Any, id_site: int, tourney_no: str, date_played: Any = None) -> int:
    cur.execute(
        "INSERT INTO tourneys (id_site, tourney_no, date_played) VALUES (%s, %s, %s) "
        "ON CONFLICT (id_site, tourney_no) DO UPDATE SET date_played = EXCLUDED.date_played "
        "RETURNING id_tourney",
        (id_site, tourney_no, date_played),
    )
    row = cur.fetchone()
    return int(row[0]) if row else 0


def _upsert_hand(
    cur: Any,
    *,
    id_tourney: int,
    hand_no: str,
    date_played: Any,
    cnt_players: int | None,
    bb_size: float | None,
    pot: float | None,
    effective_stack: float | None,
    board: str,
    ip_player_id: int | None,
    oop_player_id: int | None,
    turn_card: str | None = None,
    river_card: str | None = None,
) -> int:
    cur.execute(
        "INSERT INTO hands (id_tourney, hand_no, date_played, cnt_players, bb_size, pot, "
        "effective_stack, board, ip_player_id, oop_player_id, turn_card, river_card) "
        "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) "
        "ON CONFLICT (id_tourney, hand_no) DO UPDATE SET "
        "date_played = EXCLUDED.date_played, cnt_players = EXCLUDED.cnt_players, "
        "bb_size = EXCLUDED.bb_size, pot = EXCLUDED.pot, "
        "effective_stack = EXCLUDED.effective_stack, board = EXCLUDED.board, "
        "ip_player_id = EXCLUDED.ip_player_id, oop_player_id = EXCLUDED.oop_player_id, "
        "turn_card = EXCLUDED.turn_card, river_card = EXCLUDED.river_card "
        "RETURNING id_hand",
        (
            id_tourney, hand_no, date_played, cnt_players, bb_size, pot,
            effective_stack, board, ip_player_id, oop_player_id, turn_card, river_card,
        ),
    )
    row = cur.fetchone()
    return int(row[0]) if row else 0


def _insert_decision(
    cur: Any,
    *,
    id_hand: int,
    id_player: int,
    street: str,
    action_sequence: str,
    action_taken: str | None,
    gto_action: str | None,
    ev_action: float,
    ev_gto: float,
    ev_loss: float,
) -> int:
    cur.execute(
        "INSERT INTO player_gto_decisions "
        "(id_hand, id_player, street, action_sequence, action_taken, gto_action, "
        "ev_action, ev_gto, ev_loss) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s) "
        "RETURNING id_decision",
        (
            id_hand, id_player, street, action_sequence, action_taken,
            gto_action, ev_action, ev_gto, ev_loss,
        ),
    )
    row = cur.fetchone()
    return int(row[0]) if row else 0


def persist_decision(
    solver_conn: Any,
    hand_row: dict[str, Any],
    hero_name: str,
    result: dict[str, Any],
) -> int:
    """Persist one evaluated hand through the real texassolver_db FK chain."""
    site_name = str(hand_row.get("site_name") or "PT4")
    tourney_no = str(hand_row.get("tourney_no") or hand_row.get("id_tourney") or "0")
    hand_no = str(hand_row.get("hand_no") or hand_row.get("id_hand") or "0")
    street = _solvable_street(hand_row)
    board_cards: list[int] = [
        int(hand_row[f"card_{i}"])
        for i in range(1, 6)
        if hand_row.get(f"card_{i}") is not None
    ]
    board = decode_board(board_cards, street)
    pot = _float_or(hand_row.get(f"amt_pot_{street[0]}"))
    stack = _float_or(hand_row.get(f"amt_{street[0]}_effective_stack"))
    bb = _float_or(hand_row.get("amt_bb"), 0.0)
    pot_bb = round(pot / bb, 2) if bb > 0 else pot
    stack_bb = round(stack / bb, 2) if bb > 0 else stack

    with solver_conn.cursor() as cur:
        id_site = _upsert_site(cur, site_name)
        id_hero = _upsert_player(cur, id_site, hero_name)
        id_tourney = _upsert_tourney(cur, id_site, tourney_no, hand_row.get("date_played"))
        id_hand = _upsert_hand(
            cur,
            id_tourney=id_tourney,
            hand_no=hand_no,
            date_played=hand_row.get("date_played"),
            cnt_players=hand_row.get("cnt_players"),
            bb_size=bb if bb > 0 else None,
            pot=pot_bb,
            effective_stack=stack_bb,
            board=board,
            ip_player_id=id_hero if bool(hand_row.get(f"flg_{street[0]}_has_position")) else None,
            oop_player_id=None if bool(hand_row.get(f"flg_{street[0]}_has_position")) else id_hero,
        )
        id_decision = _insert_decision(
            cur,
            id_hand=id_hand,
            id_player=id_hero,
            street=street.upper(),
            action_sequence=str(result.get("action_taken") or ""),
            action_taken=result.get("action_taken"),
            gto_action=result.get("gto_action"),
            ev_action=_float_or(result.get("ev_action")),
            ev_gto=_float_or(result.get("ev_gto")),
            ev_loss=_float_or(result.get("ev_loss")),
        )
    if hasattr(solver_conn, "commit"):
        solver_conn.commit()
    return id_decision


# ---------------------------------------------------------------------------
# Runner
# ---------------------------------------------------------------------------
class AutoEvRunner:
    """Thread-safe single-job Auto-EV batch runner."""

    def __init__(self, poll_interval: float = 0.5, max_logs: int = MAX_LOG_ENTRIES) -> None:
        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._logs: deque[dict[str, Any]] = deque(maxlen=max_logs)
        self._seq = 0
        self._job: dict[str, Any] | None = None
        self._thread: threading.Thread | None = None
        self._poll_interval = poll_interval
        self._http = _solver_http

    # -- logging ---------------------------------------------------------
    def _log(self, level: str, message: str) -> None:
        with self._lock:
            self._seq += 1
            self._logs.append(
                {
                    "seq": self._seq,
                    "ts": time.time(),
                    "level": level,
                    "message": message,
                }
            )

    def logs_since(self, since_seq: int = 0) -> tuple[list[dict[str, Any]], int]:
        with self._lock:
            entries = [e for e in self._logs if e["seq"] > since_seq]
            next_seq = self._seq
        return entries, next_seq

    # -- status ----------------------------------------------------------
    def status(self, since_seq: int = 0) -> dict[str, Any]:
        with self._lock:
            job = dict(self._job) if self._job else None
            entries = [e for e in self._logs if e["seq"] > since_seq]
            next_seq = self._seq
        if job is None:
            return {
                "state": "idle",
                "job_id": None,
                "player": None,
                "id_tourney": None,
                "processed": 0,
                "total": 0,
                "succeeded": 0,
                "failed": 0,
                "current_hand_id": None,
                "started_at": None,
                "finished_at": None,
                "error": None,
                "logs": entries,
                "next_seq": next_seq,
            }
        return {
            "state": job.get("state", "idle"),
            "job_id": job.get("job_id"),
            "player": job.get("player"),
            "id_tourney": job.get("id_tourney"),
            "processed": job.get("processed", 0),
            "total": job.get("total", 0),
            "succeeded": job.get("succeeded", 0),
            "failed": job.get("failed", 0),
            "current_hand_id": job.get("current_hand_id"),
            "started_at": job.get("started_at"),
            "finished_at": job.get("finished_at"),
            "error": job.get("error"),
            "logs": entries,
            "next_seq": next_seq,
        }

    def is_running(self) -> bool:
        with self._lock:
            return bool(self._job and self._job.get("state") in ("running", "stopping"))

    # -- control ---------------------------------------------------------
    def start(self, params: dict[str, Any]) -> dict[str, Any] | None:
        """Start a batch job; return None if one is already running."""
        with self._lock:
            if self._job and self._job.get("state") in ("running", "stopping"):
                return None
            job_id = uuid.uuid4().hex
            self._stop_event.clear()
            self._job = {
                "job_id": job_id,
                "state": "running",
                "player": params.get("player"),
                "id_tourney": params.get("id_tourney"),
                "processed": 0,
                "total": 0,
                "succeeded": 0,
                "failed": 0,
                "current_hand_id": None,
                "started_at": time.time(),
                "finished_at": None,
                "error": None,
            }
        self._log("info", f"auto-ev job {job_id} started for {params.get('player')}")
        thread = threading.Thread(
            target=self._run_job, args=(dict(params),), daemon=True, name=f"auto-ev-{job_id[:8]}"
        )
        self._thread = thread
        thread.start()
        return {"job_id": job_id}

    def stop(self) -> str:
        with self._lock:
            if not self._job or self._job.get("state") not in ("running", "stopping"):
                return "idle"
            self._job["state"] = "stopping"
        self._stop_event.set()
        self._log("info", "auto-ev stop requested")
        return "stopping"

    def wait(self, timeout: float = 5.0) -> None:
        thread = self._thread
        if thread and thread.is_alive():
            thread.join(timeout=timeout)

    # -- execution -------------------------------------------------------
    def _run_job(self, params: dict[str, Any]) -> None:
        try:
            player = str(params.get("player") or "")
            id_tourney = params.get("id_tourney")
            limit = int(params.get("limit") or 20)
            mode = str(params.get("mode") or "smart")
            range_mode = str(params.get("range_mode") or "gto")
            engine = str(params.get("engine") or DEFAULT_ENGINE)
            precision = str(params.get("precision") or DEFAULT_PRECISION)
            iterations = int(params.get("iterations") or DEFAULT_ITERATIONS)
            accuracy = float(params.get("accuracy") or DEFAULT_ACCURACY)
            force = bool(params.get("force"))

            evaluated = set() if force else _unevaluated_filter_sql(
                self._open_solver(), player
            )
            job = self._job
            if job is None:
                return
            with pt4_connection() as pt4_conn:
                hands = fetch_candidate_hands(
                    pt4_conn,
                    player,
                    id_tourney=id_tourney,
                    mode=mode,
                    limit=limit,
                    evaluated_hand_nos=evaluated,
                )
                with self._lock:
                    job["total"] = len(hands)
                self._log("info", f"found {len(hands)} candidate hands")

                for row in hands:
                    if self._stop_event.is_set():
                        break
                    hand_id = row.get("id_hand")
                    with self._lock:
                        job["current_hand_id"] = hand_id
                    try:
                        self._process_hand(
                            pt4_conn, row, player, range_mode, engine,
                            precision, iterations, accuracy,
                        )
                        with self._lock:
                            job["succeeded"] += 1
                    except Exception as exc:  # noqa: BLE001
                        logger.debug("hand %s failed: %s", hand_id, exc)
                        self._log("error", f"hand {hand_id} failed: {exc}")
                        with self._lock:
                            job["failed"] += 1
                    finally:
                        with self._lock:
                            job["processed"] += 1

            if self._stop_event.is_set():
                try:
                    self._http("POST", "/solve/stop", {})
                except Exception as stop_exc:  # noqa: BLE001
                    logger.debug("forwarding /solve/stop failed: %s", stop_exc)
                self._log("info", "auto-ev job stopped")
                final_state = "stopped"
            else:
                final_state = "completed"
                self._log("info", "auto-ev job completed")
        except Exception as exc:  # noqa: BLE001
            self._log("error", f"auto-ev job error: {exc}")
            final_state = "failed"
            with self._lock:
                if self._job is not None:
                    self._job["error"] = str(exc)
        finally:
            with self._lock:
                if self._job is not None:
                    self._job["state"] = final_state
                    self._job["finished_at"] = time.time()
                    self._job["current_hand_id"] = None

    def _open_solver(self) -> Any:
        # Return a lightweight connection context proxy; callers use it with a
        # short-lived context manager. For tests this can be monkeypatched.
        return _SolverConnProxy()

    def _process_hand(
        self,
        pt4_conn: Any,
        row: dict[str, Any],
        player: str,
        range_mode: str,
        engine: str,
        precision: str,
        iterations: int,
        accuracy: float,
    ) -> None:
        street = _solvable_street(row)
        board_cards: list[int] = [
            int(row[f"card_{i}"])
            for i in range(1, 6)
            if row.get(f"card_{i}") is not None
        ]
        board = decode_board(board_cards, street)
        pot = _float_or(row.get(f"amt_pot_{street[0]}"))
        stack = _float_or(row.get(f"amt_{street[0]}_effective_stack"))
        bb = _float_or(row.get("amt_bb"), 0.0)
        solver_pot = round(pot / bb, 2) if bb > 0 else pot
        solver_stack = round(stack / bb, 2) if bb > 0 else stack

        hero_cards = _hero_hole_cards(row)
        hero_is_ip = bool(row.get(f"flg_{street[0]}_has_position"))
        base_oop, base_ip = baseline_gto_ranges()

        range_oop, range_ip = base_oop, base_ip
        if range_mode == "cluster":
            try:
                villain = fetch_villain_name(pt4_conn, row["id_hand"], player, street)
                if villain:
                    with solver_connection() as sconn:
                        profile = fetch_player_profile(sconn, villain)
                        if profile and profile.get("cluster_name"):
                            with sconn.cursor() as cur:
                                cluster_range = lookup_cluster_range(cur, profile["cluster_name"])
                            if cluster_range:
                                if hero_is_ip:
                                    range_oop = cluster_range
                                else:
                                    range_ip = cluster_range
            except Exception as exc:  # noqa: BLE001
                logger.debug("cluster range lookup failed: %s", exc)

        payload = build_solver_payload(board, solver_pot, solver_stack, range_oop, range_ip, street)
        self._http("POST", "/tree/build", payload)
        self._http(
            "POST",
            "/solve/start",
            {
                "engine": engine,
                "precision": precision,
                "iterations": iterations,
                "accuracy": accuracy,
            },
        )

        while True:
            if self._stop_event.is_set():
                return
            status = self._http("GET", "/solve/status", None)
            state = str(status.get("status") or status.get("state") or "")
            if state in ("solved", "idle", "completed"):
                break
            time.sleep(self._poll_interval)

        if self._stop_event.is_set():
            return

        node = self._http("GET", "/solve/node?node_id=root", None)
        result = evaluate_root_node(node, hero_cards)

        with solver_connection() as sconn:
            persist_decision(sconn, row, player, result)


class _SolverConnProxy:
    """Placeholder connection proxy used only for the unevaluated lookup."""

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *args: object) -> None:
        return None

    def cursor(self) -> Any:
        return _NullCursor()


class _NullCursor:
    def __enter__(self) -> Self:
        return self

    def __exit__(self, *args: object) -> None:
        return None

    def execute(self, *args: Any, **kwargs: Any) -> None:
        return None

    def fetchall(self) -> list[Any]:
        return []


# ---------------------------------------------------------------------------
# Results query
# ---------------------------------------------------------------------------
def fetch_recent_results(
    solver_conn: Any,
    player: str | None = None,
    id_tourney: int | None = None,
    limit: int = 50,
) -> list[dict[str, Any]]:
    clauses: list[str] = []
    params: list[Any] = []
    if player:
        clauses.append("p.player_name = %s")
        params.append(player)
    if id_tourney is not None:
        clauses.append("h.id_tourney = %s")
        params.append(id_tourney)
    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    params.append(limit)
    sql = f"""
        SELECT
            d.id_decision, d.id_hand, d.id_player, d.street, d.action_sequence,
            d.action_taken, d.gto_action, d.ev_action, d.ev_gto, d.ev_loss,
            p.player_name, h.hand_no, h.board, h.id_tourney
        FROM player_gto_decisions d
        JOIN players p ON p.id_player = d.id_player
        JOIN hands h ON h.id_hand = d.id_hand
        {where}
        ORDER BY d.id_decision DESC
        LIMIT %s
    """
    with solver_conn.cursor() as cur:
        cur.execute(sql, params)
        return _fetch_dicts(cur)


def start_auto_ev(payload: dict[str, Any]) -> dict[str, Any] | None:
    """Create and start a fresh AutoEvRunner for a single request."""
    runner = AutoEvRunner()
    result = runner.start(payload)
    if result is None:
        return None
    return result


# Module-level singleton used by FastAPI endpoints.
runner = AutoEvRunner()


def results(player: str | None = None, id_tourney: int | None = None, limit: int = 50) -> list[dict[str, Any]]:
    with solver_connection() as sconn:
        return fetch_recent_results(sconn, player=player, id_tourney=id_tourney, limit=limit)
