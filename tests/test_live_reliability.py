"""Edits that failed, or undid the wrong thing, in ordinary use.

Each of these was a refusal of, or damage to, a perfectly good edit: a renamed
button that still answers to its spoken phrase, a page with unlabelled hidden
cells, a second TD Snap user on the same computer.
"""

import sqlite3
from types import SimpleNamespace

import pytest

from tdsnap import errors, live, uia
from tdsnap.errors import PagesetError
from tests.test_live import _stub_live_page

SPEAK = {"kind": "speak"}


def test_a_renamed_button_is_right_when_td_snap_still_names_it_by_its_phrase(monkeypatch):
    """TD Snap publishes "I want a pear"; its page set on disk still says that
    phrase belongs to "pear" for a while after the button became "pears"."""
    grid = _stub_live_page(
        monkeypatch,
        layouts=[[{"slot": 0, "label": "pear"}], [{"slot": 0, "label": "pear"}]],
        content={"pear": {"label": "pear", "message": "I want a pear", **SPEAK}},
    )
    group = SimpleNamespace(GetChildren=lambda: [SimpleNamespace(
        Name="I want a pear", ControlTypeName="ButtonControl",
        BoundingRectangle=SimpleNamespace(
            left=grid.xs[0] - 4, right=grid.xs[0] + 4,
            top=grid.ys[0] - 4, bottom=grid.ys[0] + 4),
    )])
    monkeypatch.setattr(live, "_page_group", lambda _window: group)
    monkeypatch.setattr(live, "_change_button", lambda *_args: None)
    undone = []
    monkeypatch.setattr(live, "_restore_page_state", lambda *a, **k: undone.append(a))

    report = live.apply_page_edits(
        "Eating", [], [{"slot": 0, "label": "pears"}], [], [], "v1")

    assert report["outcome"] == errors.VERIFIED
    assert undone == []


def test_hidden_buttons_do_not_block_or_fail_an_edit(monkeypatch):
    """Two unlabelled hidden cells were two buttons called "Hidden button":
    every edit on the page was refused. One of them was then looked for by
    that made-up name after the edit, and never found."""
    hidden = [{"slot": 2, "label": "Hidden button", "hidden": True},
              {"slot": 3, "label": "Hidden button", "hidden": True}]
    _stub_live_page(
        monkeypatch,
        layouts=[[{"slot": 0, "label": "milk"}, *hidden],
                 [{"slot": 0, "label": "milk"}, {"slot": 1, "label": "juice"}, *hidden]],
        content={},
    )
    checked = {}
    monkeypatch.setattr(
        live, "_verify_page_state",
        lambda _w, _expected, _removed, untouched: checked.update(untouched))
    monkeypatch.setattr(
        live, "_add_button", lambda *_a, **_k: {"symbol": False, "border": True})

    report = live.apply_page_edits(
        "Eating", [{"label": "juice", "slot": 1, "symbol": False}], [], [], [], "v1")
    assert report["outcome"] == errors.VERIFIED
    assert checked == {0: "milk"}

    with pytest.raises(PagesetError, match="no longer empty"):
        live.apply_page_edits(
            "Eating", [{"label": "tea", "slot": 2, "symbol": False}], [], [], [], "v1")


def test_a_repeated_label_already_on_the_page_does_not_block_other_edits(monkeypatch):
    page = [{"slot": 0, "label": "more"}, {"slot": 1, "label": "more"},
            {"slot": 2, "label": "milk"}]
    _stub_live_page(
        monkeypatch, layouts=[page, [*page, {"slot": 3, "label": "juice"}]], content={})
    monkeypatch.setattr(
        live, "_add_button", lambda *_a, **_k: {"symbol": False, "border": True})
    report = live.apply_page_edits(
        "Eating", [{"label": "juice", "slot": 3, "symbol": False}], [], [], [], "v1")
    assert report["outcome"] == errors.VERIFIED


def _two_users(monkeypatch, tmp_path, seeded_source, hide):
    """Two TD Snap users with the same page set; *hide* marks whose cell is hidden."""
    paths = []
    for user in ("one", "two"):
        path = tmp_path / f"{user}.sps"
        path.write_bytes(open(seeded_source, "rb").read())
        if user in hide:
            with sqlite3.connect(path) as conn:
                conn.execute(
                    "UPDATE ElementPlacement SET Visible = 0 WHERE GridPosition = '0,0'")
        paths.append(str(path))
    monkeypatch.setattr(live, "_pageset_candidates", lambda: paths)


def test_a_cell_hidden_for_either_of_two_users_is_never_offered_as_empty(
    monkeypatch, tmp_path, seeded_source,
):
    """Which of two identical page sets is open cannot always be told. The
    hidden cells were then not reserved at all, so an edit could overwrite one."""
    _two_users(monkeypatch, tmp_path, seeded_source, hide={"two"})
    grid = live.Grid((10, 30, 50, 70), (10, 30, 50), 18, 18)
    group = SimpleNamespace(Name="Home Page", GetChildren=lambda: [])
    assert [b["slot"] for b in live._page_layout(group, grid) if b.get("hidden")] == [0]


def test_the_names_on_screen_decide_whose_hidden_cells_count(
    monkeypatch, tmp_path, seeded_source,
):
    _two_users(monkeypatch, tmp_path, seeded_source, hide={"two"})
    with sqlite3.connect(tmp_path / "one.sps") as conn:
        conn.execute("UPDATE Button SET Label = 'only one has this' WHERE Id = "
                     "(SELECT MIN(Id) FROM Button)")
    grid = live.Grid((10, 30, 50, 70), (10, 30, 50), 18, 18)
    assert live._hidden_page_buttons("Home Page", grid, ["only one has this"]) == []


def test_looking_at_another_page_never_presses_done(monkeypatch):
    monkeypatch.setattr(live, "_desktop_unlocked", lambda: True)
    monkeypatch.setattr(live, "_automation", lambda: None)
    monkeypatch.setattr(live, "_window", lambda _auto: object())
    monkeypatch.setattr(live, "_page_name", lambda *_a: "Eating")
    monkeypatch.setattr(live, "_open_dialog", lambda _w: None)
    monkeypatch.setattr(live, "_in_edit_mode", lambda _w: True)
    monkeypatch.setattr(live.uia, "require_not_more_elevated", lambda *_a: None)
    pressed = []
    monkeypatch.setattr(live, "_exit_edit_mode", lambda _w: pressed.append("done"))
    with pytest.raises(PagesetError) as caught:
        live.inspect_page("Games")
    assert caught.value.code == "EDIT_MODE_BUSY"
    assert pressed == []


def test_an_unfinished_empty_cell_click_is_left_for_the_rollback(monkeypatch):
    """The helper pressed Undo itself and then un-counted the write, so the
    failure could claim nothing had changed without anybody checking."""
    prints = iter([("before",), ("after",), ("after",)])
    pressed = []
    monkeypatch.setattr(live, "_page_group", lambda _w: object())
    monkeypatch.setattr(live, "_fingerprint", lambda _g: next(prints, ("after",)))
    monkeypatch.setattr(live, "_physical_point", lambda *_a: (1, 2))
    monkeypatch.setattr(live, "_require_foreground", lambda _w: None)
    monkeypatch.setattr(live, "_find_text", lambda *_a: None)
    monkeypatch.setattr(live, "_find", lambda *_a, **_k: SimpleNamespace(IsEnabled=True))
    monkeypatch.setattr(live, "_activate", pressed.append)
    monkeypatch.setattr(live, "_wait_for", _never)
    auto = SimpleNamespace(Click=lambda *_a, **_k: None, SendKeys=lambda *_a, **_k: None)
    live._reset_writes()
    live._note_write("page")
    with pytest.raises(PagesetError, match="empty-cell action"):
        live._click_empty_icon(auto, object(), live.Cell(1, 1, 1, 1), 0, 0, "Link")
    assert pressed == []
    assert live._writes() == 1


def _never(_callback, message, **_kwargs):
    raise PagesetError(message)


# ---------- a new page ----------


def _new_page(monkeypatch, **overrides):
    state = {"page": "Topics", "done": 0}
    child, parent = object(), object()
    stubs = {
        "_desktop_unlocked": lambda: True,
        "_automation": lambda: SimpleNamespace(SendKeys=lambda *_a, **_k: None),
        "_window": lambda _auto: object(),
        "_focus_window": lambda _w: None,
        "_require_clean_state": lambda _w: None,
        "_require_foreground": lambda _w: None,
        "_open_dialog": lambda _w: None,
        "_navigate_to_parent": lambda *_a: "Topics",
        "_active_pageset_pages": lambda *_a: [],
        "_named_page_buttons": lambda _g: [],
        "_page_name": lambda *_a: state["page"],
        "_page_group": lambda _w: parent if state["page"] == "Topics" else child,
        "_grid": lambda _g: live.Grid((10, 20), (30,), 8, 8),
        "_empty_cell": lambda *_a: live.Cell(10, 30, 8, 8),
        "_fingerprint": lambda g: ("child",) if g is child else ("parent",),
        "_enter_edit_mode": lambda _w: None,
        "_exit_edit_mode": lambda _w: None,
        "_collapse_editor": lambda _w: None,
        "_expand_editor": lambda _w: None,
        "_create_page_link": lambda *_a: state.update(page="Snacks"),
        "_page_layout": lambda *_a: [],
        "_add_button": lambda *_a, **_k: {"symbol": True, "border": True},
        "_verify_page_state": lambda *_a, **_k: None,
        "_verify_final_layout": lambda *_a, **_k: None,
        "_choose_symbol": lambda *_a: "library",
        "_find": lambda *_a, **k: (
            None if k.get("name") == "Snacks" and state["page"] == "Topics"
            and not state.get("linked") else SimpleNamespace(IsEnabled=True)),
        "_activate": lambda _c: state.update(page="Topics", linked=True),
        "_open_page_button": lambda *_a: state.update(page="Snacks"),
        "_wait_for": lambda callback, message, **_k: callback() or _never(None, message),
    }
    stubs.update(overrides)
    for name, stub in stubs.items():
        monkeypatch.setattr(live, name, stub)
    monkeypatch.setattr(live.time, "sleep", lambda _s: None)
    return state


def test_a_finished_page_is_kept_when_only_reopening_it_fails(monkeypatch):
    """Every button was checked on the new page. Failing to walk back to it
    then undid the whole page."""
    def cannot_open(*_a):
        raise PagesetError("TD Snap did not open 'Snacks'.")

    rolled_back = []
    _new_page(monkeypatch, _open_page_button=cannot_open,
              _rollback_new_page=lambda *a: rolled_back.append(a))
    report = live.add_topic_page("Snacks", [{"label": "chips"}], "Topics")
    assert rolled_back == []
    assert report["outcome"] == errors.VERIFIED_WITH_GAPS
    assert report["checks"]["navigation"] == "partial"
    assert any("Snacks" in warning and "Topics" in warning for warning in report["warnings"])


def test_a_new_page_rollback_shares_one_undo_limit(monkeypatch):
    """The limit was applied to the page and then again to its parent, so
    together they could press Undo twice as often as the edit wrote."""
    state = _new_page(monkeypatch)
    state["page"] = "Snacks"
    asked = []

    def restore(_w, baseline, _content=None, maximum=0):
        asked.append((baseline, maximum))
        return 3

    monkeypatch.setattr(live, "_restore_page_state", restore)
    live._rollback_new_page(
        SimpleNamespace(SendKeys=lambda *_a, **_k: None), object(), "Topics",
        ("parent",), ("child",), 5)
    assert asked == [(("child",), 5), (("parent",), 2)]


# ---------- deadlines ----------


def test_each_page_of_a_batch_gets_its_own_time():
    """Ten healthy pages can take longer than one stuck one."""
    import time

    worker = uia.AutomationThread(initialize=lambda: None)

    def batch():
        for _ in range(4):
            uia.restart_deadline()
            time.sleep(0.15)
        return "done"

    assert worker.run(batch, deadline=0.3) == "done"
    with pytest.raises(PagesetError) as caught:
        worker.run(lambda: time.sleep(0.6), deadline=0.2)
    assert caught.value.code == "AUTOMATION_DEADLINE"


def test_a_batch_restarts_the_time_for_every_page(monkeypatch):
    restarts = []
    monkeypatch.setattr(live.uia, "restart_deadline", lambda: restarts.append(True))
    monkeypatch.setattr(live, "apply_page_edits", lambda page, *_a: {"page": page})
    live.apply_batch([{"page": "A"}, {"page": "B"}, {"page": "C"}])
    assert len(restarts) == 3


def test_a_stuck_app_does_not_hold_the_status_poll_or_the_support_report(monkeypatch):
    """Both waited for ever while holding the one lock every edit needs."""
    from tdsnap.web import server

    given = []

    def run(_call, deadline=None):
        given.append(deadline)
        raise PagesetError("stuck", code="AUTOMATION_DEADLINE")

    monkeypatch.setattr(server._AUTOMATION, "run", run)
    client = server.app.test_client()
    headers = {"X-TDSnap-Token": server.API_TOKEN}
    client.get("/api/tdsnap/status", headers={**headers, "X-TDSnap-Brief": "1"})
    assert client.get("/api/diagnostics", headers=headers).status_code == 200
    assert given == [server.READ_DEADLINE_SECONDS] * 2
    assert not server._LIVE_LOCK.locked()
