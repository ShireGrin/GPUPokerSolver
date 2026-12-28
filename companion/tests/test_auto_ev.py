"""Offline unit tests for the Auto-EV batch runner and endpoints."""

from __future__ import annotations

import os
import sys
from contextlib import contextmanager
from decimal import Decimal

import pytest
from fastapi.testclient import TestClient

COMPANION_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if COMPANION_DIR not in sys.path:
    sys.path.insert(0, COMPANION_DIR)

import app as companion_app
import auto_ev as companion_auto_ev
import mda as companion_mda


class FakeCursor:
    def __init__(self, responses=None):
        self._responses = list(responses or [])
        self.description = None
        self._rows = []
        self.executed = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, sql, params=None):
        self.executed.append((sql, params))
        item = self._responses.pop(0) if self._responses else []
        if isinstance(item, tuple):
            self.description, self._rows = item
        else:
            self.description = [(f"c{i}",) for i in range(len(item[0]))] if item and isinstance(item[0], (list, tuple)) else []
            self._rows = item

    def fetchall(self):
        return list(self._rows)

    def fetchone(self):
        return self._rows[0] if self._rows else None

    def close(self):
        pass


class FakeConnection:
    def __init__(self, cursor):
        self._cursor = cursor
        self.committed = False

    def cursor(self):
        return self._cursor

    def commit(self):
        self.committed = True

    def close(self):
        pass


class RecordingCursor(FakeCursor):
    def execute(self, sql, params=None):
        self.executed.append((sql, params))
        item = self._responses.pop(0) if self._responses else []
        if isinstance(item, tuple):
            self.description, self._rows = item
        else:
            self.description = []
            self._rows = item


@pytest.fixture(autouse=True)
def _reset_runner(monkeypatch):
    fresh = companion_auto_ev.AutoEvRunner(poll_interval=0.0)
    monkeypatch.setattr(companion_auto_ev, "runner", fresh)
    monkeypatch.setattr(companion_app.companion_auto_ev, "runner", fresh)
    yield fresh


def test_auto_ev_start_status_stop(monkeypatch, _reset_runner):
    monkeypatch.setattr(companion_auto_ev, "pt4_connection", _empty_ctx)
    client = TestClient(companion_app.app)

    resp = client.post("/auto-ev/start", json={"player": "Hero", "limit": 5})
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "started"
    assert body["job_id"]

    _reset_runner.wait(2.0)
    status = client.get("/auto-ev/status", params={"since_seq": 0})
    assert status.status_code == 200
    payload = status.json()
    assert payload["player"] == "Hero"
    assert payload["state"] in ("completed", "failed", "stopped")
    assert "logs" in payload and "next_seq" in payload


def test_auto_ev_start_409_when_running(monkeypatch, _reset_runner):
    import threading

    gate = threading.Event()

    def slow_run(params):
        gate.wait(2.0)

    monkeypatch.setattr(_reset_runner, "_run_job", slow_run)
    client = TestClient(companion_app.app)

    first = client.post("/auto-ev/start", json={"player": "Hero"})
    assert first.status_code == 200
    second = client.post("/auto-ev/start", json={"player": "Hero"})
    assert second.status_code == 409
    gate.set()
    _reset_runner.wait(2.0)


def test_auto_ev_stop_idle_and_stopping(_reset_runner):
    client = TestClient(companion_app.app)
    idle = client.post("/auto-ev/stop")
    assert idle.status_code == 200
    assert idle.json()["status"] == "idle"

    # Simulate an active job without launching a thread.
    _reset_runner._job = {"job_id": "x", "state": "running", "player": "Hero"}
    stopping = client.post("/auto-ev/stop")
    assert stopping.json()["status"] == "stopping"
    assert _reset_runner._stop_event.is_set()


def test_evaluate_root_node_extracts_combo_ev():
    node = {
        "combos": ["AsAh", "KdKh"],
        "actions": [
            {"action": "CHECK", "amount": 0.0},
            {"action": "BET 50%", "amount": 2.0},
        ],
        "evs": [[1.0, 2.5], [0.5, 0.6]],
        "strategy": [[0.2, 0.8], [0.9, 0.1]],
    }
    result = companion_auto_ev.evaluate_root_node(node, "AsAh")
    assert result["gto_action"] == "BET 50%"
    assert result["ev_gto"] == pytest.approx(2.5)
    assert result["ev_loss"] == pytest.approx(0.0)

    # Strategy leans toward CHECK => ev_loss = 2.5 - 1.0
    node["strategy"] = [[0.9, 0.1], [0.9, 0.1]]
    result2 = companion_auto_ev.evaluate_root_node(node, "AsAh")
    assert result2["action_taken"] == "CHECK"
    assert result2["ev_loss"] == pytest.approx(1.5)


def test_persist_decision_fk_chain():
    cur = RecordingCursor(
        [
            [(1,)],  # sites id
            [(2,)],  # players id
            [(3,)],  # tourneys id
            [(4,)],  # hands id
            [(5,)],  # decision id
        ]
    )
    conn = FakeConnection(cur)
    hand_row = {
        "id_hand": 99,
        "id_tourney": 42,
        "hand_no": "H1",
        "date_played": None,
        "cnt_players": 2,
        "card_1": 1,
        "card_2": 2,
        "card_3": 3,
        "card_4": 4,
        "card_5": 5,
        "amt_pot_f": 20.0,
        "amt_f_effective_stack": 100.0,
        "amt_bb": 2.0,
        "flg_f_saw": True,
        "flg_f_has_position": True,
        "cnt_players_f": 2,
        "holecard_1": 52,
        "holecard_2": 51,
    }
    result = {
        "gto_action": "BET 50%",
        "action_taken": "CHECK",
        "ev_action": 1.0,
        "ev_gto": 2.5,
        "ev_loss": 1.5,
    }
    decision_id = companion_auto_ev.persist_decision(conn, hand_row, "Hero", result)
    assert decision_id == 5
    assert conn.committed
    sqls = [sql for sql, _ in cur.executed]
    assert "INSERT INTO sites" in sqls[0]
    assert "INSERT INTO players" in sqls[1]
    assert "INSERT INTO tourneys" in sqls[2]
    assert "INSERT INTO hands" in sqls[3]
    assert "INSERT INTO player_gto_decisions" in sqls[4]
    assert cur.executed[4][1][1] == 2  # id_player
    assert cur.executed[4][1][0] == 4  # id_hand


def test_auto_ev_results_endpoint(monkeypatch):
    @contextmanager
    def _solver_ctx(*args, **kwargs):
        cur = FakeCursor(
            [
                (
                    [
                        ("id_decision",), ("id_hand",), ("id_player",), ("street",),
                        ("action_sequence",), ("action_taken",), ("gto_action",),
                        ("ev_action",), ("ev_gto",), ("ev_loss",), ("player_name",),
                        ("hand_no",), ("board",), ("id_tourney",),
                    ],
                    [(1, 4, 2, "FLOP", "CHECK", "CHECK", "BET", Decimal("1.0"), Decimal("2.5"), Decimal("1.5"), "Hero", "H1", "2c,3c,4c", 42)],
                )
            ]
        )
        yield FakeConnection(cur)

    monkeypatch.setattr(companion_auto_ev, "solver_connection", _solver_ctx)
    client = TestClient(companion_app.app)
    resp = client.get("/auto-ev/results", params={"player": "Hero"})
    assert resp.status_code == 200
    rows = resp.json()["results"]
    assert rows[0]["ev_loss"] == pytest.approx(1.5)


def test_fetch_mda_filters_casts_decimals_to_floats_and_preserves_none():
    """fetch_mda_filters must return Python floats (not Decimal/strings) with Nones intact."""
    cur = FakeCursor(
        [
            [(1, "Nit", Decimal("15.50"), Decimal("10.20"), Decimal("3.00"), Decimal("2.10"), None)],
            [(1, "Open", "desc", Decimal("0.42"), Decimal("12.5"), None)],
            [(1, "BTN", 1)],
            [(1, "Short", Decimal("0.0"), None)],
        ]
    )
    conn = FakeConnection(cur)
    filters = companion_mda.fetch_mda_filters(conn)
    cluster = filters["clusters"][0]
    assert cluster["cluster_name"] == "Nit"
    for key in ("vpip_mean", "pfr_mean", "threebet_mean", "af_mean"):
        assert isinstance(cluster[key], float)
        assert not isinstance(cluster[key], Decimal)
    assert cluster["vpip_mean"] == pytest.approx(15.5)
    assert cluster["pfr_mean"] == pytest.approx(10.2)
    assert cluster["threebet_mean"] == pytest.approx(3.0)
    assert cluster["af_mean"] == pytest.approx(2.1)
    assert cluster["wtsd_mean"] is None
    scenario = filters["scenarios"][0]
    assert isinstance(scenario["frequency"], float)
    assert isinstance(scenario["typical_pot_bb"], float)
    assert scenario["frequency"] == pytest.approx(0.42)
    assert scenario["typical_pot_bb"] == pytest.approx(12.5)
    stack = filters["stack_clusters"][0]
    assert isinstance(stack["bb_min"], float)
    assert stack["bb_min"] == pytest.approx(0.0)
    assert stack["bb_max"] is None
    # Float values must be JSON-serialisable via the API serialiser path.
    assert companion_app._serialise(cluster["vpip_mean"]) == pytest.approx(15.5)


@contextmanager
def _empty_ctx(*args, **kwargs):
    yield FakeConnection(FakeCursor([]))
