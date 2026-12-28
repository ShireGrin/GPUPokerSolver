"""Fully offline unit tests for the Companion API (mocked DB cursors)."""

from __future__ import annotations

import base64
import json
import os
import sys
from contextlib import contextmanager

import pytest
from fastapi.testclient import TestClient

COMPANION_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if COMPANION_DIR not in sys.path:
    sys.path.insert(0, COMPANION_DIR)

import app as companion_app
import db as companion_db
import pt4 as companion_pt4
import stats as companion_stats


class FakeCursor:
    def __init__(self, responses):
        self._responses = list(responses)
        self.description = None
        self._rows = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, sql, params=None):
        item = self._responses.pop(0) if self._responses else ([], [])
        if isinstance(item, tuple):
            self.description, self._rows = item
        else:
            self.description, self._rows = [], item

    def fetchall(self):
        return list(self._rows)

    def fetchone(self):
        return self._rows[0] if self._rows else None

    def close(self):
        pass


class FakeConnection:
    def __init__(self, cursor):
        self._cursor = cursor

    def cursor(self):
        return self._cursor

    def close(self):
        pass


def _make_conn(monkeypatch, responses):
    cur = FakeCursor(responses)
    conn = FakeConnection(cur)

    @contextmanager
    def _ctx(*args, **kwargs):
        yield conn

    monkeypatch.setattr(companion_app, "pt4_connection", _ctx)
    monkeypatch.setattr(companion_app, "solver_connection", _ctx)
    return conn, cur


def test_decode_card_mapping():
    assert companion_pt4.decode_card(1) == "2c"
    assert companion_pt4.decode_card(52) == "As"
    assert companion_pt4.decode_card(0) == ""
    assert companion_pt4.decode_card(53) == ""


def test_decode_board_truncates_to_street():
    cards = [1, 2, 3, 4, 5]
    assert companion_pt4.decode_board(cards, "flop") == "2c,3c,4c"
    assert len(companion_pt4.decode_board(cards, "turn").split(",")) == 4
    assert len(companion_pt4.decode_board(cards, "river").split(",")) == 5


def test_smart_participation_2way_flop():
    cls = companion_pt4.classify_smart_participation(True, True, True, 2, 2, 2)
    assert cls == {"solvable_street": "flop", "label": "2-way Flop"}


def test_smart_participation_hu_narrowed_turn():
    cls = companion_pt4.classify_smart_participation(True, True, False, 3, 2, 0)
    assert cls == {"solvable_street": "turn", "label": "HU-narrowed Turn"}


def test_smart_participation_hu_narrowed_river():
    cls = companion_pt4.classify_smart_participation(True, True, True, 4, 3, 2)
    assert cls == {"solvable_street": "river", "label": "HU-narrowed River"}


def test_smart_participation_multiway_excluded():
    assert companion_pt4.classify_smart_participation(True, True, True, 3, 3, 3) is None
    assert companion_pt4.classify_smart_participation(False, False, False, 0, 0, 0) is None


def test_smart_participation_zero_stack_excluded():
    # Explicit zero-stack/all-in streets are treated as unsolvable.
    assert companion_pt4.classify_smart_participation(
        True, True, True, 2, 2, 2,
        eff_stack_f=0.0, eff_stack_t=0.0, eff_stack_r=0.0,
    ) is None
    assert companion_pt4.classify_smart_participation(
        True, True, False, 3, 2, 0, eff_stack_t=0.0,
    ) is None
    assert companion_pt4.classify_smart_participation(
        True, True, True, 4, 3, 2, eff_stack_r=0.0,
    ) is None
    # Positive stacks still classify, and None preserves legacy behaviour.
    assert companion_pt4.classify_smart_participation(
        True, True, True, 2, 2, 2,
        eff_stack_f=10.0, eff_stack_t=9.0, eff_stack_r=8.0,
    ) == {"solvable_street": "flop", "label": "2-way Flop"}
    assert companion_pt4.classify_smart_participation(
        True, True, True, 2, 2, 2,
    ) == {"solvable_street": "flop", "label": "2-way Flop"}
    # Zero stack on a later street falls through to an earlier solvable street.
    assert companion_pt4.classify_smart_participation(
        True, True, True, 2, 2, 2, eff_stack_f=10.0, eff_stack_t=0.0, eff_stack_r=0.0,
    ) == {"solvable_street": "flop", "label": "2-way Flop"}


def test_smart_participation_sql_excludes_zero_stack():
    sql = companion_pt4.SMART_PARTICIPATION_SQL
    assert "COALESCE(ps.amt_f_effective_stack, 0) > 0" in sql
    assert "COALESCE(ps.amt_t_effective_stack, 0) > 0" in sql
    assert "COALESCE(ps.amt_r_effective_stack, 0) > 0" in sql


def test_health_graceful_degradation(monkeypatch):
    monkeypatch.setattr(companion_db, "probe_pt4", lambda db=None: (False, "pt4 down"))
    monkeypatch.setattr(companion_db, "probe_solver", lambda: (False, "solver down"))
    client = TestClient(companion_app.app)
    resp = client.get("/health")
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert body["pt4_connected"] is False
    assert body["solver_db_connected"] is False
    assert body["pt4_error"] == "pt4 down"
    assert body["solver_db_error"] == "solver down"


def test_tourneys_endpoint(monkeypatch):
    tourney_cols = [
        ("id_tourney",), ("tourney_no",), ("date_start",), ("buyin",),
        ("fee",), ("cnt_players",), ("finish",), ("amt_won",),
        ("total_hands",), ("smart_solvable_hands",),
    ]
    tourney_rows = [(
        42, "T42", "2026-12-01", 0.5, 0.06, 9, 3, 2.35, 20, 7,
    )]
    summary_cols = [("id_tourney",), ("cnt",), ("ev",)]
    summary_rows = [(42, 5, 0.42)]
    _make_conn(
        monkeypatch,
        [(tourney_cols, tourney_rows), (summary_cols, summary_rows)],
    )
    client = TestClient(companion_app.app)
    resp = client.get("/tourneys", params={"player": "Hero"})
    assert resp.status_code == 200
    body = resp.json()
    assert body["count"] == 1
    row = body["tourneys"][0]
    assert row["id_tourney"] == 42
    assert row["smart_solvable_hands"] == 7
    assert row["reviewed_decisions"] == 5
    assert row["total_ev_loss"] == pytest.approx(0.42)


def test_hand_detail_dual_payloads(monkeypatch):
    hand_cols = [
        ("id_hand",), ("id_tourney",), ("date_played",), ("hand_no",),
        ("cnt_players",), ("cnt_players_f",), ("cnt_players_t",), ("cnt_players_r",),
        ("amt_pot_f",), ("amt_pot_t",), ("amt_pot_r",),
        ("amt_f_effective_stack",), ("amt_t_effective_stack",), ("amt_r_effective_stack",),
        ("card_1",), ("card_2",), ("card_3",), ("card_4",), ("card_5",),
        ("flg_f_saw",), ("flg_t_saw",), ("flg_r_saw",),
        ("flg_f_has_position",), ("id_holecard",), ("position",),
        ("player_name",), ("amt_bb",),
    ]
    hand_row = (
        7, 42, "2026-12-01", "H7", 2, 2, 2, 2, 5.0, 8.0, 12.0,
        10.0, 9.0, 8.0, 1, 2, 3, 4, 5,
        True, True, True, True, 1, "BTN", "Hero", 0.5,
    )
    villain_row = ("Villain",)
    history_row = ("hand history text",)
    profile_cols = [
        ("player_name",), ("vpip",), ("pfr",), ("threebet",),
        ("af",), ("wtsd",), ("cnt_hands",), ("cluster_name",),
    ]
    profile_row = ("Villain", 24.0, 18.0, 7.0, 2.1, 28.0, 500, "TAG")
    cluster_row = ("AA:1,KK:1",)
    _make_conn(
        monkeypatch,
        [
            (hand_cols, [hand_row]),
            ([], [villain_row]),
            ([], [history_row]),
            (profile_cols, [profile_row]),
            ([], [cluster_row]),
        ],
    )
    client = TestClient(companion_app.app)
    resp = client.get("/hands/7", params={"player": "Hero"})
    assert resp.status_code == 200
    body = resp.json()
    assert body["solvable_street"] == "flop"
    assert body["board"] == "2c,3c,4c"
    assert body["villain_name"] == "Villain"
    assert body["villain_range_source"] == "cluster"
    assert body["history"] == "hand history text"
    assert "gto_solver_payload" in body and "villain_solver_payload" in body
    # Pot/stack in solver payloads are normalized to Big Blinds (5.0 / 0.5 = 10 BB, 10.0 / 0.5 = 20 BB)
    assert body["gto_solver_payload"]["pot"] == pytest.approx(10.0)
    assert body["gto_solver_payload"]["effective_stack"] == pytest.approx(20.0)
    assert body["villain_solver_payload"]["pot"] == pytest.approx(10.0)
    assert body["villain_solver_payload"]["effective_stack"] == pytest.approx(20.0)
    # Preselected Turn/River cards decoded from card_4/card_5 while the 2-way
    # Flop board stays 3 cards.
    assert body["preselected_turn"] == "5c"
    assert body["preselected_river"] == "6c"
    assert body["gto_solver_payload"]["board"] == "2c,3c,4c"
    assert body["gto_solver_payload"]["preselected_turn"] == "5c"
    assert body["gto_solver_payload"]["preselected_river"] == "6c"
    assert body["villain_solver_payload"]["board"] == "2c,3c,4c"
    assert body["villain_solver_payload"]["preselected_turn"] == "5c"
    assert body["villain_solver_payload"]["preselected_river"] == "6c"


def test_hand_detail_preselected_empty_when_undealt(monkeypatch):
    hand_cols = [
        ("id_hand",), ("id_tourney",), ("date_played",), ("hand_no",),
        ("cnt_players",), ("cnt_players_f",), ("cnt_players_t",), ("cnt_players_r",),
        ("amt_pot_f",), ("amt_pot_t",), ("amt_pot_r",),
        ("amt_f_effective_stack",), ("amt_t_effective_stack",), ("amt_r_effective_stack",),
        ("card_1",), ("card_2",), ("card_3",), ("card_4",), ("card_5",),
        ("flg_f_saw",), ("flg_t_saw",), ("flg_r_saw",),
        ("flg_f_has_position",), ("id_holecard",), ("position",),
        ("player_name",), ("amt_bb",),
    ]
    hand_row = (
        8, 42, "2026-12-01", "H8", 2, 2, 0, 0, 5.0, 0.0, 0.0,
        10.0, 0.0, 0.0, 1, 2, 3, 0, 0,
        True, False, False, True, 1, "BTN", "Hero", 0.5,
    )
    _make_conn(
        monkeypatch,
        [
            (hand_cols, [hand_row]),
            ([], [("Villain",)]),
            ([], []),
        ],
    )
    client = TestClient(companion_app.app)
    resp = client.get("/hands/8", params={"player": "Hero"})
    assert resp.status_code == 200
    body = resp.json()
    assert body["preselected_turn"] == ""
    assert body["preselected_river"] == ""
    assert body["gto_solver_payload"]["preselected_turn"] == ""
    assert body["gto_solver_payload"]["preselected_river"] == ""
    assert body["villain_solver_payload"]["preselected_turn"] == ""
    assert body["villain_solver_payload"]["preselected_river"] == ""


def test_hand_detail_turn_street_only_preselects_river(monkeypatch):
    hand_cols = [
        ("id_hand",), ("id_tourney",), ("date_played",), ("hand_no",),
        ("cnt_players",), ("cnt_players_f",), ("cnt_players_t",), ("cnt_players_r",),
        ("amt_pot_f",), ("amt_pot_t",), ("amt_pot_r",),
        ("amt_f_effective_stack",), ("amt_t_effective_stack",), ("amt_r_effective_stack",),
        ("card_1",), ("card_2",), ("card_3",), ("card_4",), ("card_5",),
        ("flg_f_saw",), ("flg_t_saw",), ("flg_r_saw",),
        ("flg_t_has_position",), ("id_holecard",), ("position",),
        ("player_name",), ("amt_bb",),
    ]
    hand_row = (
        9, 42, "2026-12-01", "H9", 7, 3, 2, 2, 6.0, 19.0, 30.0,
        12.0, 5.8, 0.0, 1, 2, 3, 4, 5,
        True, True, True, True, 1, "BTN", "Hero", 1.0,
    )
    _make_conn(
        monkeypatch,
        [
            (hand_cols, [hand_row]),
            ([], [("Villain",)]),
            ([], []),
        ],
    )
    client = TestClient(companion_app.app)
    resp = client.get("/hands/9", params={"player": "Hero"})
    assert resp.status_code == 200
    body = resp.json()
    assert body["solvable_street"] == "turn"
    assert body["board"] == "2c,3c,4c,5c"
    assert body["preselected_turn"] == ""
    assert body["preselected_river"] == "6c"
    assert body["gto_solver_payload"]["preselected_turn"] == ""
    assert body["gto_solver_payload"]["preselected_river"] == "6c"


def test_tourney_leaks_endpoint(monkeypatch):
    leak_cols = [
        ("id_decision",), ("id_hand",), ("street",), ("action_sequence",),
        ("action_taken",), ("gto_action",), ("ev_action",), ("ev_gto",),
        ("ev_loss",), ("player_name",),
    ]
    leak_rows = [
        (1, 7, "FLOP", "seq1", "CALL", "FOLD", -0.1, 0.0, 0.35, "Hero"),
        (2, 8, "TURN", "seq2", "BET", "CHECK", -0.2, 0.0, 0.10, "Hero"),
    ]
    _make_conn(monkeypatch, [(leak_cols, leak_rows)])
    client = TestClient(companion_app.app)
    resp = client.get("/tourneys/42/leaks")
    assert resp.status_code == 200
    body = resp.json()
    assert len(body["leaks"]) == 2
    assert body["total_ev_loss"] == pytest.approx(0.45)


def _solver_exporter(monkeypatch, responses):
    """Patch companion_app._solver_request with a queue of canned responses."""
    calls = []
    queue = list(responses)

    def _fake(method, path, payload=None):
        calls.append((method, path, payload))
        if not queue:
            raise RuntimeError("unexpected solver call")
        item = queue.pop(0)
        if isinstance(item, Exception):
            raise item
        return item

    monkeypatch.setattr(companion_app, "_solver_request", _fake)
    return calls


def test_list_solves_endpoint(monkeypatch):
    cols = [
        ("id_solve",), ("id_hand",), ("config_text",), ("exploitability",),
        ("is_node_locked",), ("parent_id_solve",), ("size_bytes",), ("solve_date",),
    ]
    rows = [
        (101, 7, "set_board 2c 3c 4c\nset_pot 10\nset_effective_stack 20", 0.0123,
         True, None, 2048, "2026-12-20T10:00:00"),
        (102, 8, json.dumps({"board": ["As", "Ks", "Qs"], "pot": 6.5, "effective_stack": 50}),
         0.0045, False, 101, 4096, "2026-12-21T11:00:00"),
    ]
    _make_conn(monkeypatch, [(cols, rows)])
    client = TestClient(companion_app.app)
    resp = client.get("/solves", params={"limit": 50})
    assert resp.status_code == 200
    body = resp.json()
    assert body["count"] == 2
    first, second = body["solves"]
    assert first["id_solve"] == 101
    assert first["board"] == "2c,3c,4c"
    assert first["pot"] == pytest.approx(10.0)
    assert first["effective_stack"] == pytest.approx(20.0)
    assert first["is_node_locked"] is True
    assert first["parent_id_solve"] is None
    assert first["size_bytes"] == 2048
    assert first["created_at"] == "2026-12-20T10:00:00"
    assert "chunk_data" not in first
    assert second["board"] == "As,Ks,Qs"
    assert second["pot"] == pytest.approx(6.5)
    assert second["effective_stack"] == pytest.approx(50.0)
    assert second["parent_id_solve"] == 101


def test_save_solve_endpoint(monkeypatch):
    blob = b"\x00" * (companion_app.SOLVE_CHUNK_SIZE + 5)
    exported = {
        "status": "ok",
        "exploitability": 0.015,
        "is_node_locked": False,
        "size_bytes": len(blob),
        "config_text": "set_board 2c 3c 4c\nset_pot 10",
        "blob_b64": base64.b64encode(blob).decode("ascii"),
    }
    calls = _solver_exporter(monkeypatch, [exported])

    executed = []

    class RecordingCursor(FakeCursor):
        def execute(self, sql, params=None):
            executed.append((sql, params))
            return super().execute(sql, params)

    cur = RecordingCursor([([("id_solve",)], [(777,)])])
    conn = FakeConnection(cur)

    @contextmanager
    def _ctx(*args, **kwargs):
        yield conn

    monkeypatch.setattr(companion_app, "solver_connection", _ctx)
    client = TestClient(companion_app.app)
    resp = client.post("/solves/save", json={"id_hand": 7, "parent_id_solve": None})
    assert resp.status_code == 200
    body = resp.json()
    assert body == {
        "status": "ok",
        "id_solve": 777,
        "size_bytes": len(blob),
        "exploitability": pytest.approx(0.015),
    }
    assert calls and calls[0][0] == "POST" and calls[0][1] == "/solve/export"
    insert_solves = [e for e in executed if "INSERT INTO solves" in e[0]]
    assert len(insert_solves) == 1
    assert insert_solves[0][1][0] == 7
    assert insert_solves[0][1][1] == exported["config_text"]
    chunk_inserts = [e for e in executed if "INSERT INTO solve_chunks" in e[0]]
    assert [e[1][1] for e in chunk_inserts] == [0, 1]
    assert len(chunk_inserts[0][1][2]) == companion_app.SOLVE_CHUNK_SIZE
    assert len(chunk_inserts[1][1][2]) == 5


def test_load_solve_endpoint(monkeypatch):
    blob = b"abc123"
    meta_cols = [("config_text",), ("exploitability",)]
    meta_rows = [("set_board 2c 3c 4c\nset_pot 10", 0.01)]
    chunk_cols = [("chunk_data",)]
    chunk_rows = [(blob[:2],), (blob[2:],)]
    _make_conn(monkeypatch, [(meta_cols, meta_rows), (chunk_cols, chunk_rows)])
    calls = _solver_exporter(
        monkeypatch,
        [{"status": "ok", "board": "2c,3c,4c", "round": "flop", "exploitability": 0.01}],
    )
    client = TestClient(companion_app.app)
    resp = client.post("/solves/101/load")
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert body["id_solve"] == 101
    assert body["board"] == "2c,3c,4c"
    assert body["round"] == "flop"
    assert body["exploitability"] == pytest.approx(0.01)
    assert len(calls) == 1
    method, path, payload = calls[0]
    assert method == "POST" and path == "/solve/import"
    assert base64.b64decode(payload["blob_b64"]) == blob
    assert payload["config_text"] == "set_board 2c 3c 4c\nset_pot 10"


def test_load_solve_missing_returns_404(monkeypatch):
    _make_conn(monkeypatch, [([("config_text",), ("exploitability",)], [])])
    _solver_exporter(monkeypatch, [])
    client = TestClient(companion_app.app)
    resp = client.post("/solves/999/load")
    assert resp.status_code == 404


def test_delete_solve_endpoint(monkeypatch):
    executed = []

    class DeleteCursor(FakeCursor):
        rowcount = 1

        def execute(self, sql, params=None):
            executed.append((sql, params))
            return super().execute(sql, params)

    cur = DeleteCursor([])
    conn = FakeConnection(cur)

    @contextmanager
    def _ctx(*args, **kwargs):
        yield conn

    monkeypatch.setattr(companion_app, "solver_connection", _ctx)
    client = TestClient(companion_app.app)
    resp = client.delete("/solves/101")
    assert resp.status_code == 200
    assert resp.json() == {"status": "ok", "id_solve": 101}
    sqls = [e[0] for e in executed]
    assert any("DELETE FROM solve_chunks" in s for s in sqls)
    assert any("DELETE FROM solves" in s for s in sqls)


def test_delete_solve_missing_returns_404(monkeypatch):
    class MissingCursor(FakeCursor):
        rowcount = 0

    cur = MissingCursor([])
    conn = FakeConnection(cur)

    @contextmanager
    def _ctx(*args, **kwargs):
        yield conn

    monkeypatch.setattr(companion_app, "solver_connection", _ctx)
    client = TestClient(companion_app.app)
    resp = client.delete("/solves/404")
    assert resp.status_code == 404


def test_mda_filters_endpoint(monkeypatch):
    cluster_cols = [
        ("id_cluster",), ("cluster_name",), ("vpip_mean",), ("pfr_mean",),
        ("threebet_mean",), ("af_mean",), ("wtsd_mean",),
    ]
    scenario_cols = [
        ("id_scenario",), ("name",), ("description",), ("frequency",),
        ("typical_pot_bb",), ("parent_scenario_id",),
    ]
    position_cols = [("id_position",), ("name",), ("seat_order",)]
    stack_cols = [("id_stack_cluster",), ("cluster_name",), ("bb_min",), ("bb_max",)]
    _make_conn(
        monkeypatch,
        [
            (cluster_cols, [(1, "TAG", 22.5, 18.0, 7.0, 2.1, 28.0)]),
            (scenario_cols, [(3, "BTN Open", "desc", 0.5, 2.5, None)]),
            (position_cols, [(2, "BTN", 4)]),
            (stack_cols, [(1, "Mid", 20.0, 35.0)]),
        ],
    )
    client = TestClient(companion_app.app)
    resp = client.get("/mda/filters")
    assert resp.status_code == 200
    body = resp.json()
    assert body["clusters"][0]["cluster_name"] == "TAG"
    assert body["scenarios"][0]["id_scenario"] == 3
    assert body["positions"][0]["name"] == "BTN"
    assert body["stack_clusters"][0]["bb_min"] == 20.0


def test_mda_range_exact_clean_and_raw(monkeypatch):
    cols = [("range_text",), ("range_true",), ("range_counts",)]
    row = ("AA:1.00,KK:0.50", "AA:0.80,KK:0.40", "AA:10.0,KK:5.0")
    _make_conn(monkeypatch, [(cols, [row])])
    client = TestClient(companion_app.app)

    clean = client.get(
        "/mda/range",
        params={"cluster_id": 1, "scenario_id": 2, "position_id": 3, "stack_id": 4},
    )
    assert clean.status_code == 200
    cbody = clean.json()
    assert cbody["editable"] is True
    assert cbody["rows_matched"] == 1
    assert cbody["total_hands"] == 15
    assert cbody["hands"]["AA"] == {"weight": 1.0, "count": 10.0}
    assert cbody["range_text"] == "AA:1.00:10.0,KK:0.50:5.0"

    _make_conn(monkeypatch, [(cols, [row])])
    raw = client.get(
        "/mda/range",
        params={
            "cluster_id": 1, "scenario_id": 2, "position_id": 3, "stack_id": 4,
            "clean": False,
        },
    )
    assert raw.status_code == 200
    rbody = raw.json()
    assert rbody["hands"]["AA"]["weight"] == pytest.approx(0.80)
    assert rbody["hands"]["KK"]["weight"] == pytest.approx(0.40)


def test_mda_range_wildcard_aggregate_clean_and_raw(monkeypatch):
    cols = [("range_text",), ("range_true",), ("range_counts",)]
    rows = [
        ("AA:1.0,KK:1.0", "AA:1.0,KK:1.0", "AA:10.0,KK:8.0,QQ:1.0"),
        ("AA:1.0,KK:1.0", "AA:1.0,KK:1.0", "AA:10.0,KK:8.0,QQ:1.0"),
    ]
    _make_conn(monkeypatch, [(cols, rows)])
    client = TestClient(companion_app.app)

    # Clean Solver Mode: ceiling = mean of top 5 (AA=20, KK=16, QQ=2) = 12.67
    # QQ ratio 2/12.67 = 0.158 < 0.20 -> dropped.
    clean = client.get("/mda/range", params={"cluster_id": 1})
    assert clean.status_code == 200
    cbody = clean.json()
    assert cbody["editable"] is False
    assert cbody["rows_matched"] == 2
    assert set(cbody["hands"]) == {"AA", "KK"}
    assert cbody["hands"]["AA"]["count"] == pytest.approx(20.0)
    assert cbody["hands"]["AA"]["weight"] == pytest.approx(1.0)
    assert cbody["hands"]["KK"]["weight"] == pytest.approx(1.0)
    assert cbody["hands"]["KK"]["count"] == pytest.approx(16.0)

    # Raw mode: normalize by max_count (20), keep all hands.
    _make_conn(monkeypatch, [(cols, rows)])
    raw = client.get("/mda/range", params={"cluster_id": 1, "clean": False})
    assert raw.status_code == 200
    rbody = raw.json()
    assert set(rbody["hands"]) == {"AA", "KK", "QQ"}
    assert rbody["hands"]["QQ"]["weight"] == pytest.approx(2.0 / 20.0)
    assert rbody["total_hands"] == 38


def test_mda_range_put_success(monkeypatch):
    executed = []

    class SaveCursor(FakeCursor):
        def execute(self, sql, params=None):
            executed.append((sql, params))
            return super().execute(sql, params)

    cur = SaveCursor([])
    conn = FakeConnection(cur)

    @contextmanager
    def _ctx(*args, **kwargs):
        yield conn

    monkeypatch.setattr(companion_app, "solver_connection", _ctx)
    client = TestClient(companion_app.app)
    resp = client.put(
        "/mda/range",
        json={
            "cluster_id": 1,
            "scenario_id": 2,
            "position_id": 3,
            "stack_id": 4,
            "range_text": "AA:1.00,KK:0.50",
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert body["cluster_id"] == 1
    assert len(executed) == 1
    sql, params = executed[0]
    assert "ON CONFLICT (id_cluster, id_position, id_scenario, id_stack_cluster)" in sql
    assert params == (1, 3, 2, 4, "AA:1.00,KK:0.50")


def test_mda_range_put_rejects_wildcard():
    client = TestClient(companion_app.app)
    resp = client.put(
        "/mda/range",
        json={
            "cluster_id": 0,
            "scenario_id": 2,
            "position_id": 3,
            "stack_id": 4,
            "range_text": "AA:1.00",
        },
    )
    assert resp.status_code == 400
    assert "aggregate range" in resp.json()["detail"]


def _make_stats_conn(monkeypatch, pt4_responses, solver_responses=None):
    """Patch pt4_connection and solver_connection inside companion.stats."""
    pt4_cur = FakeCursor(pt4_responses)
    pt4_conn = FakeConnection(pt4_cur)
    solver_cur = FakeCursor(solver_responses or [])
    solver_conn = FakeConnection(solver_cur)

    @contextmanager
    def _pt4_ctx(*args, **kwargs):
        yield pt4_conn

    @contextmanager
    def _solver_ctx(*args, **kwargs):
        yield solver_conn

    monkeypatch.setattr(companion_stats, "pt4_connection", _pt4_ctx)
    monkeypatch.setattr(companion_stats, "solver_connection", _solver_ctx)
    return pt4_cur, solver_cur


def test_normalize_hole_cards_169_classes():
    assert companion_stats.normalize_hole_cards("AsAh") == "AA"
    assert companion_stats.normalize_hole_cards("AhKd") == "AKo"
    assert companion_stats.normalize_hole_cards("KhAh") == "AKs"
    assert companion_stats.normalize_hole_cards("2d7c") == "72o"
    assert companion_stats.normalize_hole_cards("7s2s") == "72s"
    # Real PT4 lookup_hole_cards 3-char codes
    assert companion_stats.normalize_hole_cards("AA") == "AA"
    assert companion_stats.normalize_hole_cards("AKs") == "AKs"
    assert companion_stats.normalize_hole_cards("AKo") == "AKo"
    assert companion_stats.normalize_hole_cards("72s") == "72s"
    assert companion_stats.normalize_hole_cards(None) is None
    assert companion_stats.normalize_hole_cards("") is None


def test_stats_summary_endpoint(monkeypatch):
    _make_stats_conn(
        monkeypatch,
        [
            # overall summary row: hands, vpip, pfr, 3bet, net_bb, ev_bb, 3bet_opp
            [(120, 36, 24, 6, 15.5, 8.25, 60)],
            # by position rows: label, count, vpip, pfr, net, ev
            [("BTN", 60, 30, 24, 10.0, 6.0), ("BB", 60, 6, 0, 5.5, 2.25)],
            # by stack bucket rows: stack_bucket, count, vpip, pfr, net, ev
            [("8-20bb", 50, 20, 12, 7.0, 4.0), ("20-35bb", 70, 16, 12, 8.5, 4.25)],
        ],
        solver_responses=[[(3, 0.42)]],
    )
    client = TestClient(companion_app.app)
    resp = client.get(
        "/stats/summary",
        params={
            "player": "Hero",
            "position": "BTN",
            "min_stack_bb": 10,
            "max_stack_bb": 40,
            "min_buyin": 1,
            "max_buyin": 100,
            "date_from": "2026-01-01",
            "date_to": "2026-12-31",
            "tourney_id": 42,
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    overall = body["overall"]
    assert overall["hands"] == 120
    assert overall["vpip_pct"] == pytest.approx(30.0)
    assert overall["pfr_pct"] == pytest.approx(20.0)
    assert overall["threebet_pct"] == pytest.approx(10.0)
    assert overall["net_bb"] == pytest.approx(15.5)
    assert overall["ev_bb"] == pytest.approx(8.25)
    assert overall["gto_decisions"] == 3
    assert overall["total_ev_loss"] == pytest.approx(0.42)
    by_pos = {p["position"]: p for p in body["by_position"]}
    assert by_pos["BTN"]["hands"] == 60
    assert by_pos["BTN"]["vpip_pct"] == pytest.approx(50.0)
    assert by_pos["BB"]["pfr_pct"] == pytest.approx(0.0)
    by_stack = {s["bucket"]: s for s in body["by_stack"]}
    assert by_stack["0-8bb"]["hands"] == 0
    assert by_stack["8-20bb"]["hands"] == 50
    assert by_stack["20-35bb"]["hands"] == 70


def test_stats_summary_texassolver_degradation(monkeypatch):
    _make_stats_conn(
        monkeypatch,
        [
            [(10, 4, 2, 0, 1.0, 0.5)],
            [],
            [],
        ],
        solver_responses=[RuntimeError("solver DB down")],
    )
    client = TestClient(companion_app.app)
    resp = client.get("/stats/summary")
    assert resp.status_code == 200
    overall = resp.json()["overall"]
    assert overall["gto_decisions"] == 0
    assert overall["total_ev_loss"] == pytest.approx(0.0)


def test_stats_summary_db_unreachable_returns_503(monkeypatch):
    @contextmanager
    def _boom(*args, **kwargs):
        raise RuntimeError("pt4 unreachable")
        yield  # pragma: no cover

    monkeypatch.setattr(companion_stats, "pt4_connection", _boom)
    client = TestClient(companion_app.app)
    resp = client.get("/stats/summary")
    assert resp.status_code == 503
    assert "unreachable" in resp.json()["detail"].lower()


def test_stats_ranges_endpoint(monkeypatch):
    executed = []

    class RecordingStatsCursor(FakeCursor):
        def execute(self, sql, params=None):
            executed.append((sql, params))
            return super().execute(sql, params)

    cur = RecordingStatsCursor(
        [
            [
                ("AsAh", 20, 20, 10.0, 8.0),
                ("AhKd", 40, 20, 5.0, 2.0),
                ("KhQh", 20, 10, 4.0, 1.0),
            ]
        ]
    )
    conn = FakeConnection(cur)

    @contextmanager
    def _ctx(*args, **kwargs):
        yield conn

    monkeypatch.setattr(companion_stats, "pt4_connection", _ctx)
    client = TestClient(companion_app.app)
    resp = client.get(
        "/stats/ranges",
        params={"player": "Hero", "position": "BTN", "action": "vpip"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["total_dealt"] == 80
    assert body["total_played"] == 50
    assert body["hands"]["AA"]["freq"] == pytest.approx(1.0)
    assert body["hands"]["AKo"]["freq"] == pytest.approx(0.5)
    assert body["hands"]["KQs"]["freq"] == pytest.approx(0.5)
    # EV bb/100 is normalized over all dealt hands (accounting for played + folded hands):
    # AKo: dealt=40, ev_bb=2.0 -> 5.0 bb/100 (not 10.0 from dividing by played=20)
    assert body["hands"]["AKo"]["ev_bb_per_100"] == pytest.approx(5.0)
    assert body["hands"]["AA"]["ev_bb_per_100"] == pytest.approx(40.0)
    range_parts = dict(p.split(":") for p in body["range_text"].split(","))
    assert float(range_parts["AA"]) == pytest.approx(1.0)
    assert float(range_parts["AKo"]) == pytest.approx(0.5)
    assert float(range_parts["KQs"]) == pytest.approx(0.5)
    # filters must be parameterized, not interpolated into the SQL
    sql, params = executed[0]
    assert "Hero" not in sql
    assert "lookup_hole_cards" in sql
    assert "p.player_name" in sql
    assert params == [["hero"], "BTN"]


def test_stats_ranges_default_action_and_invalid_action(monkeypatch):
    _cur, _ = _make_stats_conn(monkeypatch, [[]])
    client = TestClient(companion_app.app)
    resp = client.get("/stats/ranges")
    assert resp.status_code == 200
    assert resp.json()["range_text"] == ""

    bad = client.get("/stats/ranges", params={"action": "bogus"})
    assert bad.status_code == 400


def test_stats_ranges_db_unreachable_returns_503(monkeypatch):
    @contextmanager
    def _boom(*args, **kwargs):
        raise RuntimeError("pt4 unreachable")
        yield  # pragma: no cover

    monkeypatch.setattr(companion_stats, "pt4_connection", _boom)
    client = TestClient(companion_app.app)
    resp = client.get("/stats/ranges")
    assert resp.status_code == 503

