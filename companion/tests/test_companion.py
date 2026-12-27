"""Fully offline unit tests for the Companion API (mocked DB cursors)."""

from __future__ import annotations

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
