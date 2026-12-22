import ctypes
import os
import time
import zipfile
from types import SimpleNamespace

import pytest

from tdsnap import grid3
from tdsnap.errors import PagesetError

SETTINGS = """<Settings><GridSetFileFormatVersion>{version}</GridSetFileFormatVersion></Settings>"""
STYLES = """<StyleData><Styles>
  <Style Key="Default"><BorderColour>#112233FF</BorderColour><FontColour>#223344FF</FontColour></Style>
  <Style Key="Blank"><BackColour>#AABBCCFF</BackColour><BorderColour>#010203FF</BorderColour><FontColour>#102030FF</FontColour></Style>
  <Style Key="Other"><BackColour>#DDEEFFAA</BackColour></Style>
</Styles></StyleData>"""
GRID = """<Grid>
  <ColumnDefinitions>
    <ColumnDefinition Width="Small"/><ColumnDefinition/><ColumnDefinition Width="Large"/><ColumnDefinition/>
  </ColumnDefinitions>
  <RowDefinitions><RowDefinition/><RowDefinition Height="Large"/><RowDefinition/></RowDefinitions>
  <Cells>
    <Cell X="0" Y="0"><Content><Commands><Command ID="Action.InsertText"><Parameter Key="text"><p><s><r>hello</r></s><s><r> </r></s></p></Parameter></Command></Commands><CaptionAndImage><Caption><p><s><r>hello</r></s></p></Caption></CaptionAndImage><Style><BasedOnStyle>Default</BasedOnStyle></Style></Content></Cell>
    <Cell X="1" Y="0"><Content><CaptionAndImage/><Style><BasedOnStyle>Blank</BasedOnStyle></Style></Content></Cell>
    <Cell X="2" Y="0" ColumnSpan="2"><Content><Style><BasedOnStyle>Other</BasedOnStyle></Style></Content></Cell>
    <Cell X="0" Y="1"><Content><ContentType>AutoContent</ContentType><ContentSubType>Prediction</ContentSubType><Style><BasedOnStyle>Blank</BasedOnStyle></Style></Content></Cell>
    <Cell X="1" Y="1"><Content><ContentType>Workspace</ContentType><ContentSubType>Chat</ContentSubType><Style><BasedOnStyle>Blank</BasedOnStyle></Style></Content></Cell>
    <Cell X="2" Y="1"><Content><ContentType>LiveCell</ContentType><Style><BasedOnStyle>Blank</BasedOnStyle></Style></Content></Cell>
    <Cell X="3" Y="1"><Content><Commands><Command ID="Jump.To"/></Commands><Style><BasedOnStyle>Blank</BasedOnStyle></Style></Content></Cell>
    <Cell X="0" Y="2"><Content><CaptionAndImage xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:nil="true"/><Style><BasedOnStyle>Blank</BasedOnStyle></Style></Content></Cell>
    <Cell X="1" Y="2"><Content><Commands><Command ID="Prediction.PredictThis"><Parameter Key="wordlist"><WordList><Items><Item>one</Item></Items></WordList></Parameter></Command></Commands><Style><BasedOnStyle>Blank</BasedOnStyle></Style></Content></Cell>
    <Cell X="2" Y="2"><Content><CaptionAndImage><AudioDescription>hidden cue</AudioDescription></CaptionAndImage><Style><BasedOnStyle>Blank</BasedOnStyle></Style></Content></Cell>
    <Cell X="3" Y="2"><Content><Style><BasedOnStyle>Blank</BasedOnStyle><TileColour>#ABCDEF80</TileColour></Style></Content></Cell>
  </Cells>
</Grid>"""


def make_gridset(tmp_path, *, user="Alice", name="Test Set", version="1", grid_xml=GRID, protected=False):
    folder = tmp_path / "Users" / user / "Grid Sets"
    folder.mkdir(parents=True, exist_ok=True)
    suffix = ".gridsetx" if protected else ".gridset"
    path = folder / f"{name}{suffix}"
    with zipfile.ZipFile(path, "w") as package:
        package.writestr("Settings0/settings.xml", SETTINGS.format(version=version))
        package.writestr("Settings0/Styles/styles.xml", STYLES)
        package.writestr("Grids/Home/grid.xml", grid_xml)
    return path


@pytest.fixture
def grid_root(tmp_path, monkeypatch):
    monkeypatch.setattr(grid3, "GRID3_ROOT", str(tmp_path))
    return tmp_path


def test_parses_variable_grid_rich_text_styles_and_safe_blanks(grid_root):
    path = make_gridset(grid_root)
    with grid3.Grid3Package(str(path)) as package:
        model = package.grid("home")

    assert (model.cols, model.rows) == (4, 3)
    assert model.column_sizes == ("Small", "Normal", "Large", "Normal")
    assert model.row_sizes == ("Normal", "Large", "Normal")
    hello = model.cell_at(0, 0)
    assert hello.label == "hello"
    assert hello.message == "hello"
    assert hello.commands == ("Action.InsertText",)
    assert hello.safe_blank is False

    safe = {(cell.x, cell.y) for cell in model.cells if cell.safe_blank}
    assert safe == {(1, 0), (0, 2), (3, 2)}
    assert model.cell_at(1, 0).style.background == "#AABBCC"
    assert model.cell_at(3, 2).style.background == "#ABCDEF"


def test_locks_merged_special_command_wordlist_and_audio_cells(grid_root):
    path = make_gridset(grid_root)
    with grid3.Grid3Package(str(path)) as package:
        model = package.grid("Home")

    for position in ((2, 0), (0, 1), (1, 1), (2, 1), (3, 1), (1, 2), (2, 2)):
        assert model.cell_at(*position).safe_blank is False
    assert model.cell_at(2, 0).column_span == 2


def test_semantic_snapshot_includes_every_parsed_layout_field(grid_root):
    path = make_gridset(grid_root)
    with grid3.Grid3Package(str(path)) as package:
        model = package.grid("Home")

    snapshot = grid3._semantic(model)

    assert snapshot["grid"] == (
        "Home",
        4,
        3,
        ("Small", "Normal", "Large", "Normal"),
        ("Normal", "Large", "Normal"),
        None,
    )
    merged = snapshot["cells"][(2, 0)]
    assert merged[:2] == (2, 1)
    assert merged[3] is None
    assert merged[-1] is False


@pytest.mark.parametrize("version", ["2", "", "future"])
def test_rejects_unknown_gridset_formats(grid_root, version):
    path = make_gridset(grid_root, version=version)
    with pytest.raises(PagesetError, match="format"):
        grid3.Grid3Package(str(path))


def test_rejects_protected_malformed_and_outside_packages(grid_root, tmp_path):
    protected = make_gridset(grid_root, protected=True)
    with pytest.raises(PagesetError, match=r"protected .gridsetx"):
        grid3.Grid3Package(str(protected))

    malformed = grid_root / "Users" / "Alice" / "Grid Sets" / "Broken.gridset"
    malformed.write_bytes(b"not a zip")
    with pytest.raises(PagesetError, match="readable"):
        grid3.Grid3Package(str(malformed))

    outside = tmp_path / "outside.gridset"
    outside.write_bytes(b"anything")
    with pytest.raises(PagesetError, match="local Grid user"):
        grid3.Grid3Package(str(outside))


def test_active_title_resolves_gridset_user_dirty_state_and_ambiguity(grid_root):
    make_gridset(grid_root, user="Alice", name="Test Set")
    active = grid3._active_from_title("Grid 3 - Test Set - Home *")
    assert active.user == "Alice"
    assert active.grid_name == "Home"
    assert active.dirty is True

    make_gridset(grid_root, user="Bob", name="Test Set")
    with pytest.raises(PagesetError, match="more than one local Grid user"):
        grid3._active_from_title("Grid 3 - Test Set - Home")


def test_fingerprint_changes_when_active_grid_package_changes(grid_root):
    path = make_gridset(grid_root)
    active = grid3._active_from_title("Grid 3 - Test Set - Home")
    before = grid3._fingerprint(active)
    changed = GRID.replace("hidden cue", "different cue")
    make_gridset(grid_root, grid_xml=changed)
    os.utime(path, None)
    after = grid3._fingerprint(active)
    assert before != after


def test_activate_delegates_to_uia_with_grid3_messages(monkeypatch):
    """The retry/fallback logic itself is pinned in tests/test_uia.py; this
    only proves Grid 3's wrapper wires the shared helper up correctly."""
    class BusyError(Exception):
        hresult = -2147220992

    class Pattern:
        calls = 0

        def Invoke(self):
            self.calls += 1
            if self.calls == 1:
                raise BusyError

    pattern = Pattern()
    control = SimpleNamespace(GetInvokePattern=lambda: pattern)
    monkeypatch.setattr(grid3.uia.time, "sleep", lambda _seconds: None)

    grid3._activate(control)

    assert pattern.calls == 2

    with pytest.raises(PagesetError, match="Grid 3's editor controls changed during the edit"):
        grid3._activate(None)


def test_wait_for_ignores_transient_package_errors(monkeypatch):
    """grid3.py's _wait_for swallows OSError/BadZipFile/KeyError; uia.py's
    shared wait_for does not by default (see tests/test_uia.py) — this pins
    that Grid 3-specific ignore list stays wired up."""
    monkeypatch.setattr(grid3.uia.time, "sleep", lambda _seconds: None)
    calls = iter([KeyError("mid-write"), "ready"])

    def flaky():
        value = next(calls)
        if isinstance(value, Exception):
            raise value
        return value

    assert grid3._wait_for(flaky, "never") == "ready"


def test_ui_access_token_allows_grid3_without_administrator(monkeypatch):
    closed = []

    def open_token(_process, _access, token):
        token._obj.value = 7
        return True

    def token_info(_token, token_class, value, _length, returned):
        assert token_class == 26
        value._obj.value = 1
        returned._obj.value = ctypes.sizeof(ctypes.c_ulong)
        return True

    windll = SimpleNamespace(
        shell32=SimpleNamespace(IsUserAnAdmin=lambda: False),
        kernel32=SimpleNamespace(
            GetCurrentProcess=lambda: 1,
            CloseHandle=lambda token: closed.append(token.value),
        ),
        advapi32=SimpleNamespace(
            OpenProcessToken=open_token,
            GetTokenInformation=token_info,
        ),
    )
    monkeypatch.setattr(grid3.sys, "platform", "win32")
    monkeypatch.setattr(grid3.ctypes, "windll", windll, raising=False)

    assert grid3.has_ui_access() is True
    assert closed == [7]


def test_grid3_window_prefers_native_hwnd(monkeypatch):
    control = SimpleNamespace(Name="Grid 3 - Test Set - Home")
    auto = SimpleNamespace(
        ControlFromHandle=lambda handle: control if handle == 42 else None,
        GetRootControl=lambda: pytest.fail("UIA root fallback should not be used"),
    )
    monkeypatch.setattr(grid3, "_native_windows", lambda _prefix: [42])

    assert grid3._window(auto) is control


def _node(kind, name, automation_id="", bounds=(0, 0, 10, 10), children=()):
    rect = SimpleNamespace(left=bounds[0], top=bounds[1], right=bounds[2], bottom=bounds[3])
    return SimpleNamespace(
        ControlTypeName=kind, Name=name, AutomationId=automation_id,
        BoundingRectangle=rect, GetChildren=lambda: list(children),
    )


def test_live_cells_map_grid3_cell_ids_in_viewer_and_edit_mode():
    viewer = _node("WindowControl", "", children=[_node("GroupControl", "", children=[
        _node("DataItemControl", "hello", "Cell (0,0)", (0, 0, 10, 10)),
        _node("DataItemControl", "", "Cell (1,0)", (10, 0, 20, 10)),
        _node("TextControl", "Menu"),
    ])])
    mapped = grid3._live_cells(viewer, {(0, 0), (1, 0)})
    assert mapped[(1, 0)].rect.left == 10 and mapped[(0, 0)].control.Name == "hello"

    editor = _node("WindowControl", "", children=[_node("ListControl", "", "GridItems", children=[
        _node("ListItemControl", "Cell (0,0)", "Cell_0_0", (0, 0, 10, 10)),
        _node("ListItemControl", "Cell (1,0)", "Cell_1_0", (10, 0, 20, 10)),
    ])])
    edit = grid3._live_cells(editor, {(0, 0), (1, 0)}, editing=True)
    assert edit[(1, 0)].control.AutomationId == "Cell_1_0"

    # A cell the XML declares but the window does not expose fails closed;
    # nothing is ever located by screen position.
    with pytest.raises(PagesetError, match="1 of 3 missing in Edit Mode"):
        grid3._live_cells(editor, {(0, 0), (1, 0), (2, 0)}, editing=True)
    with pytest.raises(PagesetError, match="unverified screen coordinates"):
        grid3._live_cells(viewer, {(0, 0), (5, 5)})


def test_cell_kinds_lock_everything_but_plain_write_cells(grid_root):
    make_gridset(grid_root)
    grid = grid3._fresh_grid(grid3._active_from_title("Grid 3 - Test Set - Home"))
    kinds = {(cell.x, cell.y): grid3._cell_kind(cell) for cell in grid.cells}
    assert kinds[(0, 0)] == "speak"
    assert kinds[(1, 0)] == "blank"
    assert kinds[(2, 0)] == "span"
    assert kinds[(0, 1)] == "content"
    assert kinds[(3, 1)] == "jump"
    assert kinds[(1, 2)] == "action"
    described = grid3._describe_cell(grid.cell_at(0, 0), 0)
    assert described["editable"] and described["message"] == "hello"
    locked = grid3._describe_cell(grid.cell_at(3, 1), 7)
    assert not locked["editable"] and "opens another grid" in locked["locked_reason"]
    # Only cells AAC Editor could act on must be exposed as controls; Grid 3
    # draws workspaces and word lists as other things (Super Core's chat bar).
    assert grid3._positions(grid) == {(0, 0), (1, 0), (0, 2), (3, 2)}


def test_duplicate_and_invalid_target_validation_happens_before_automation(grid_root, monkeypatch):
    make_gridset(grid_root)
    active = grid3._active_from_title("Grid 3 - Test Set - Home")
    monkeypatch.setattr(grid3, "is_elevated", lambda: True)
    monkeypatch.setattr(grid3, "_desktop_unlocked", lambda: True)
    monkeypatch.setattr(
        grid3, "_active_context",
        lambda: (object(), object(), active, grid3._fresh_grid(active)),
    )
    fingerprint = grid3._fingerprint(active)

    with pytest.raises(PagesetError, match="Already on this grid"):
        grid3.add_to_existing_page([{"label": "hello", "slot": 1}], fingerprint)
    with pytest.raises(PagesetError, match="safe empty"):
        grid3.add_to_existing_page([{"label": "new", "slot": 0}], fingerprint)
    with pytest.raises(PagesetError, match="duplicate labels"):
        grid3.add_to_existing_page([
            {"label": "new", "slot": 1}, {"label": "NEW", "slot": 8},
        ], fingerprint)


@pytest.mark.skipif(
    os.environ.get("GRID3_LIVE_E2E") != "1",
    reason="set GRID3_LIVE_E2E=1 with a disposable Grid 3 copy open",
)
def test_live_grid3_edit_mode_probe_is_reversible():
    current = _disposable_grid3()
    before = grid3.inspect_page()["fingerprint"]
    result = grid3.probe_accessibility()
    after = grid3.inspect_page()["fingerprint"]
    assert result["checks"]["undo_without_save"] == "pass"
    assert after == before
    assert current["page"] == grid3.status()["page"]


def _disposable_grid3():
    current = grid3.status()
    assert current["elevated"], "run the test process as administrator"
    assert current["running"] and not current["dirty"]
    assert any(marker in current["grid_set"].casefold() for marker in ("copy", "test", "(2)")), (
        "refusing to edit a grid set that is not clearly a disposable copy"
    )
    return current


@pytest.mark.skipif(
    os.environ.get("GRID3_LIVE_E2E") != "1",
    reason="set GRID3_LIVE_E2E=1 with a disposable Grid 3 copy open",
)
def test_live_grid3_edit_matrix_and_undo_restore_the_grid_exactly():
    """Add, change, move, remove and undo on the open grid, verified from the file.

    Keep the keyboard and mouse alone while it runs: every step types into
    Grid 3, and the write path refuses to type into anything else.
    """
    _disposable_grid3()
    layout = grid3.inspect_page()
    free = layout["free_slots"]
    assert len(free) >= 3, "open a grid with at least three empty single cells"
    first, second, third = free[:3]
    original = grid3._semantic(grid3._fresh_grid(grid3._active_from_title(
        grid3._window(grid3._automation()).Name)))

    added = grid3.edit_page(
        items=[{"label": "aac editor one", "slot": first},
               {"label": "aac editor two", "message": "aac editor two please", "slot": second}],
        fingerprint=layout["fingerprint"],
    )
    assert added["checks"]["content"] == "pass"
    grid = grid3._fresh_grid(grid3._active_from_title(grid3._window(grid3._automation()).Name))
    assert grid.cell_for_slot(second).message == "aac editor two please"

    edited = grid3.edit_page(
        changes=[{"slot": first, "label": "aac editor uno"}],
        moves=[{"slot": second, "to": third}],
        fingerprint=grid3.inspect_page()["fingerprint"],
    )
    assert edited["checks"]["changed_content"] == "pass"
    assert edited["checks"]["moved_buttons"] == "pass"
    grid = grid3._fresh_grid(grid3._active_from_title(grid3._window(grid3._automation()).Name))
    assert grid.cell_for_slot(first).label == "aac editor uno"
    assert grid.cell_for_slot(third).message == "aac editor two please"
    assert grid.cell_for_slot(second).safe_blank

    undone = grid3.undo_last_edit()
    assert undone["checks"]["undone"] == "pass"
    grid = grid3._fresh_grid(grid3._active_from_title(grid3._window(grid3._automation()).Name))
    assert grid.cell_for_slot(first).label == "aac editor one"
    assert grid.cell_for_slot(second).message == "aac editor two please"

    removed = grid3.edit_page(removals=[first, second], fingerprint=grid3.inspect_page()["fingerprint"])
    assert removed["checks"]["removed_buttons"] == "pass"
    restored = grid3._semantic(grid3._fresh_grid(grid3._active_from_title(
        grid3._window(grid3._automation()).Name)))
    # Everything but the two cells that were written and cleared is exactly as it was.
    touched = {(slot % grid.cols, slot // grid.cols) for slot in (first, second)}
    assert {k: v for k, v in restored["cells"].items() if k not in touched} == {
        k: v for k, v in original["cells"].items() if k not in touched
    }


@pytest.mark.skipif(
    os.environ.get("GRID3_LIVE_E2E") != "1",
    reason="set GRID3_LIVE_E2E=1 with a disposable Grid 3 copy open",
)
def test_live_grid3_creates_and_links_a_grid():
    _disposable_grid3()
    layout = grid3.inspect_page()
    assert layout["free_slots"], "open a grid with an empty single cell for the link"
    # A fresh name each run: the grid stays in the disposable copy afterwards.
    title = f"AAC Editor live test {int(time.time())}"
    active = grid3._active_from_title(grid3._window(grid3._automation()).Name)
    cols = layout["grid"]["cols"]
    report = grid3.add_topic_page(
        title, [{"label": "apple", "slot": 1}, {"label": "juice", "slot": cols + 1}],
        fingerprint=layout["fingerprint"],
    )
    assert report["checks"]["created_grid"] == "pass"
    assert report["checks"]["linked_grid"] == "pass"
    created = grid3._fresh_grid(active, title)
    assert (created.cols, created.rows) == (layout["grid"]["cols"], layout["grid"]["rows"])
    assert "Jump.Back" in created.cell_at(0, 0).commands
    assert created.cell_at(1, 0).label == "apple" and created.cell_at(1, 1).label == "juice"
    parent = grid3._fresh_grid(active, layout["page"])
    link = parent.cell_for_slot(layout["free_slots"][0])
    assert "Jump.To" in link.commands and link.label == title
    # Grid 3 is left showing the new grid.
    assert grid3.status()["page"] == title


# ---------------------------------------------------------------------------
# A stand-in for Grid 3's Edit Mode: records what the write path asks of the
# ribbon, and on "save" rewrites the grid-set package the way Grid 3 would.
# Every verification and rollback decision then runs against real XML.

CELL_TEMPLATE = (
    '<Cell X="{x}" Y="{y}"><Content>{commands}{caption}'
    "<Style><BasedOnStyle>{style}</BasedOnStyle></Style></Content></Cell>"
)
BACK_CELL = (
    '<Cell X="0" Y="0"><Content><Commands><Command ID="Jump.Back"/></Commands>'
    "<CaptionAndImage><Caption>Back</Caption></CaptionAndImage>"
    "<Style><BasedOnStyle>Navigation category style</BasedOnStyle></Style></Content></Cell>"
)


def _cell_xml(x, y, label, message=None, style="Vocab cell", jump=None):
    if jump:
        commands = ('<Commands><Command ID="Jump.To"><Parameter Key="grid">'
                    f"{jump}</Parameter></Command></Commands>")
    elif label:
        commands = ('<Commands><Command ID="Action.InsertText"><Parameter Key="text">'
                    f"<p><s><r>{message or label}</r></s></p></Parameter></Command></Commands>")
    else:
        commands = ""
    caption = f"<CaptionAndImage><Caption>{label}</Caption></CaptionAndImage>" if label else ""
    return CELL_TEMPLATE.format(x=x, y=y, commands=commands, caption=caption, style=style)


def _grid_xml(cols, rows, cells):
    columns = "".join("<ColumnDefinition/>" for _ in range(cols))
    row_defs = "".join("<RowDefinition/>" for _ in range(rows))
    body = "".join(
        cells.get((x, y)) or _cell_xml(x, y, "", style="Default")
        for y in range(rows) for x in range(cols)
    )
    return (f"<Grid><ColumnDefinitions>{columns}</ColumnDefinitions>"
            f"<RowDefinitions>{row_defs}</RowDefinitions><Cells>{body}</Cells></Grid>")


def _name_field():
    field = SimpleNamespace(value=None)
    field.GetValuePattern = lambda: SimpleNamespace(
        SetValue=lambda value: setattr(field, "value", value))
    return field


class FakeGrid3:
    """Simulates Grid 3 for one grid set: a 3x2 Home grid with 'hello' at (0,0)."""

    def __init__(self, monkeypatch, root, *, faithful=True):
        self.cols, self.rows = 3, 2
        self.cells = {(0, 0): ("hello", "hi there")}   # position -> (label, message)
        self.grids = {}                                  # created grids: name -> cells
        self.links = {}                                  # position -> grid name
        self.faithful = faithful
        self.actions = []
        self.rollbacks = []
        self.dirty = False
        self.saved = 0
        self.selected = None
        self.current_grid = "Home"
        self.dialog = "dialog"
        self.dialog_page = None
        self.name_field = _name_field()
        self.path = make_gridset(root, grid_xml=self.render("Home"))
        self.active = grid3._active_from_title("Grid 3 - Test Set - Home")
        m = monkeypatch
        m.setattr(grid3, "is_elevated", lambda: True)
        m.setattr(grid3, "_desktop_unlocked", lambda: True)
        m.setattr(grid3, "_active_context", lambda require_clean=True: (
            object(), object(), self.active, grid3._fresh_grid(self.active)))
        m.setattr(grid3, "_live_cells", lambda window, positions, editing=False: {
            position: grid3._LiveCell(SimpleNamespace(position=position), None)
            for position in positions})
        m.setattr(grid3, "_enter_edit_mode", lambda auto, window, active: "editor")
        m.setattr(grid3, "_leave_edit_mode", lambda auto: self.actions.append("leave"))
        m.setattr(grid3, "_select_cell", lambda editor, position: self.select(position))
        m.setattr(grid3, "_ribbon_button", lambda editor, name: name)
        m.setattr(grid3, "_activate", self.press)
        m.setattr(grid3, "_label_cell", lambda auto, editor, label: self.label(label))
        m.setattr(grid3, "_set_message", lambda auto, editor, message, label: self.message(message))
        m.setattr(grid3, "_write_cell", self.write)
        m.setattr(grid3, "_save", lambda auto: self.save())
        m.setattr(grid3, "_dirty", lambda auto: self.dirty)
        m.setattr(grid3, "_restore_unsaved",
                  lambda auto, maximum: self.rollbacks.append("unsaved"))
        m.setattr(grid3, "_rollback_saved",
                  lambda auto, restored, maximum: self.rollbacks.append("saved"))
        m.setattr(grid3, "_wait_for", self.wait_for)
        m.setattr(grid3, "_dialog", lambda auto, title: self.dialog)
        m.setattr(grid3, "_find_id", self.find_id)
        m.setattr(grid3, "_button_by_text", lambda root, text, depth=12: text)
        m.setattr(grid3, "_field_after", lambda root, label: self.name_field)
        m.setattr(grid3, "_find_named", lambda root, name, kind=None: name)
        m.setattr(grid3, "_title_of", lambda auto: f"Grid 3 - Test Set - {self.current_grid}")
        m.setattr(grid3, "_window", lambda auto: "editor")
        grid3.forget_last_edit()

    @staticmethod
    def wait_for(callback, message, timeout=8):
        value = callback()
        if value is None or value is False:
            raise PagesetError(message)
        return value

    # -- what the write path drives ------------------------------------------
    def select(self, position):
        self.selected = position
        self.actions.append(("select", position))

    def press(self, control, **_kwargs):
        self.actions.append(("press", control))
        if control == "Delete":
            self.cells.pop(self.selected, None)
        elif control == "Copy":
            self.clipboard = self.cells.get(self.selected)
        elif control == "Paste":
            self.cells[self.selected] = self.clipboard
        elif control == "New Grid":
            self.dialog_page = "new"
        elif control == "OKButton" and self.dialog_page == "new":
            self.grids[self.name_field.value] = {}
            self.links[self.selected] = self.name_field.value
            self.dialog = None
        elif control == "FollowJump_ButtonCommandParameter":
            self.current_grid = self.links[self.selected]
        self.dirty = True

    def label(self, label):
        self.actions.append(("label", label))
        # Grid 3's text mirrors the label only while the two are the same.
        was = self.cells.get(self.selected)
        spoken = was[1] if was and was[0] != was[1] else label
        self.cells[self.selected] = (label, spoken)
        self.dirty = True

    def message(self, message):
        self.actions.append(("message", message))
        self.cells[self.selected] = (self.cells[self.selected][0], message)
        return 1

    def write(self, auto, editor, item, steps):
        self.actions.append(("write", item["label"]))
        target = self.grids[self.current_grid] if self.current_grid != "Home" else self.cells
        target[self.selected] = (item["label"], item["message"] or item["label"])
        self.dirty = True
        steps.land(2)
        return 1

    def find_id(self, root, automation_id, depth=12):
        if automation_id == "FollowJump_ButtonCommandParameter" and not self.links:
            return None
        return automation_id

    # -- what Grid 3 does on save ---------------------------------------------
    def render(self, name):
        if name == "Home":
            cells = {position: _cell_xml(*position, label, message)
                     for position, (label, message) in self.cells.items()}
            for position, target in self.links.items():
                cells[position] = _cell_xml(
                    *position, target, style="Navigation category style", jump=target)
        else:
            cells = {(0, 0): BACK_CELL}
            for position, (label, message) in self.grids[name].items():
                cells[position] = _cell_xml(*position, label, message)
        return _grid_xml(self.cols, self.rows, cells)

    def save(self):
        self.saved += 1
        if not self.faithful and self.saved == 1:
            # Grid 3 "loses" the last cell written; the verification must notice.
            target = self.grids[self.current_grid] if self.current_grid != "Home" else self.cells
            target.pop(max(target))
        with zipfile.ZipFile(self.path, "w") as package:
            package.writestr("Settings0/settings.xml", SETTINGS.format(version="1"))
            package.writestr("Settings0/Styles/styles.xml", STYLES)
            package.writestr("Grids/Home/grid.xml", self.render("Home"))
            for name in self.grids:
                package.writestr(f"Grids/{name}/grid.xml", self.render(name))
        self.dirty = False


def test_edit_page_removes_changes_and_adds_in_one_verified_save(grid_root, monkeypatch):
    fake = FakeGrid3(monkeypatch, grid_root)
    fake.cells[(1, 0)] = ("bye", "bye")
    fake.save()
    fingerprint = grid3._fingerprint(fake.active)

    report = grid3.edit_page(
        items=[{"label": "new", "message": "brand new", "slot": 5}],
        changes=[{"slot": 0, "label": "hey"}],
        removals=[1],
        fingerprint=fingerprint,
    )

    assert report["checks"]["removed_buttons"] == "pass"
    assert report["checks"]["changed_content"] == "pass"
    assert (report["buttons"], report["removed"], report["changed"]) == (1, 1, 1)
    assert fake.rollbacks == [] and fake.saved == 2
    # Removals first, then changes, then additions.
    driven = [action for action in fake.actions if action[0] in ("select", "press", "label", "write")]
    assert driven[:5] == [
        ("select", (1, 0)), ("press", "Delete"), ("select", (0, 0)), ("label", "hey"),
        ("select", (2, 1)),
    ]
    grid = grid3._fresh_grid(fake.active)
    assert grid.cell_at(1, 0).safe_blank and grid.cell_at(0, 0).label == "hey"
    assert grid.cell_at(2, 1).message == "brand new"
    # The inverse is remembered for undo.
    undo = grid3.last_edit()
    assert undo["page"] == "Home"
    assert undo["restores"] == {
        "adds": [{"label": "bye", "message": "bye"}],
        "changes": [{"label": "hello", "message": "hi there", "from": {"label": "hey", "message": "hi there"}}],
        "removals": [{"label": "new", "message": "brand new"}],
        "moves": [],
    }


def test_edit_page_moves_a_cell_by_copy_paste_delete(grid_root, monkeypatch):
    fake = FakeGrid3(monkeypatch, grid_root)
    fingerprint = grid3._fingerprint(fake.active)
    report = grid3.edit_page(moves=[{"slot": 0, "to": 4}], fingerprint=fingerprint)
    assert report["checks"]["moved_buttons"] == "pass"
    assert [action for action in fake.actions if action[0] == "press"][:3] == [
        ("press", "Copy"), ("press", "Paste"), ("press", "Delete"),
    ]
    grid = grid3._fresh_grid(fake.active)
    assert grid.cell_at(0, 0).safe_blank
    assert grid.cell_at(1, 1).label == "hello" and grid.cell_at(1, 1).message == "hi there"


@pytest.mark.parametrize("moves, expected", [
    ([(0, 1), (1, 0)], {(0, 0): "bye", (1, 0): "hello", (2, 0): "more"}),
    ([(0, 1), (1, 2), (2, 0)], {(0, 0): "more", (1, 0): "hello", (2, 0): "bye"}),
    ([(0, 1), (1, 4)], {(1, 0): "hello", (1, 1): "bye", (2, 0): "more"}),
])
def test_edit_page_swaps_cells_without_losing_any(grid_root, monkeypatch, moves, expected):
    """Moves ran one after another, so the first landed on top of the second."""
    fake = FakeGrid3(monkeypatch, grid_root)
    fake.cells.update({(1, 0): ("bye", "bye"), (2, 0): ("more", "more please")})
    fake.save()
    spoken = dict(fake.cells.values())
    grid3.edit_page(moves=[{"slot": a, "to": b} for a, b in moves],
                    fingerprint=grid3._fingerprint(fake.active))
    assert {position: label for position, (label, _) in fake.cells.items()} == expected
    assert dict(fake.cells.values()) == spoken
    assert fake.rollbacks == []
    grid3.undo_last_edit()
    assert dict(fake.cells) == {(0, 0): ("hello", "hi there"), (1, 0): ("bye", "bye"),
                                (2, 0): ("more", "more please")}


def test_a_swap_on_a_full_grid_is_refused_before_anything_is_touched(grid_root, monkeypatch):
    fake = FakeGrid3(monkeypatch, grid_root)
    fake.cells.update({(x, y): (f"w{x}{y}", f"w{x}{y}") for x in range(3) for y in range(2)})
    fake.save()
    fake.actions.clear()
    with pytest.raises(PagesetError, match="no empty cell"):
        grid3.edit_page(moves=[{"slot": 0, "to": 1}, {"slot": 1, "to": 0}],
                        fingerprint=grid3._fingerprint(fake.active))
    assert fake.actions == []


def test_a_new_word_can_take_the_place_of_a_removed_or_moved_one(grid_root, monkeypatch):
    """The check insisted that a removed or moved cell stays empty, so every
    replacement was undone."""
    fake = FakeGrid3(monkeypatch, grid_root)
    fake.cells[(1, 0)] = ("bye", "bye")
    fake.save()
    grid3.edit_page(items=[{"label": "one", "slot": 0}, {"label": "two", "slot": 1}],
                    removals=[0], moves=[{"slot": 1, "to": 5}],
                    fingerprint=grid3._fingerprint(fake.active))
    assert fake.rollbacks == []
    assert {position: label for position, (label, _) in fake.cells.items()} == {
        (0, 0): "one", (1, 0): "two", (2, 1): "bye"}


def test_a_new_label_leaves_separate_spoken_text_alone(grid_root, monkeypatch):
    """Rewriting it loses the symbols and formatting Grid 3 keeps in it."""
    fake = FakeGrid3(monkeypatch, grid_root)
    grid3.edit_page(changes=[{"slot": 0, "label": "hey"}],
                    fingerprint=grid3._fingerprint(fake.active))
    grid3.undo_last_edit()
    assert [action for action in fake.actions if action[0] == "message"] == []
    assert fake.cells[(0, 0)] == ("hello", "hi there")


def test_undoing_a_rename_restores_speech_the_new_label_happened_to_match(grid_root, monkeypatch):
    fake = FakeGrid3(monkeypatch, grid_root)
    grid3.edit_page(changes=[{"slot": 0, "label": "hi there"}],
                    fingerprint=grid3._fingerprint(fake.active))
    grid3.undo_last_edit()
    assert fake.cells[(0, 0)] == ("hello", "hi there")


def test_only_steps_that_changed_something_are_counted_for_undo(monkeypatch):
    """A saved rollback presses Undo exactly as often as the edit counted. A
    step that did nothing would undo the person's own last change instead."""
    toggle = SimpleNamespace(ToggleState=1, Toggle=lambda: None)
    field = _name_field()
    controls = {
        "CheckBoxCommandParameter": SimpleNamespace(GetTogglePattern=lambda: toggle),
        "CommandParameterEditor": field,
    }
    monkeypatch.setattr(grid3, "_find_id", lambda _root, name: controls.get(name))
    assert grid3._set_message(None, None, "hello", "hello") == 0
    assert grid3._set_message(None, None, "hi there", "hello") == 1
    assert field.value == "hi there"


def test_undo_is_offered_only_where_it_can_run(grid_root, monkeypatch):
    """It was offered on every grid, and refused on all but the edited one."""
    fake = FakeGrid3(monkeypatch, grid_root)
    monkeypatch.setattr(grid3, "_find_cells", lambda _window: {
        (0, 0): grid3._LiveCell(None, SimpleNamespace(left=0, top=0, right=1, bottom=1))})
    grid3.edit_page(items=[{"label": "new", "slot": 1}],
                    fingerprint=grid3._fingerprint(fake.active))
    assert grid3.inspect_page()["undo"]["page"] == "Home"
    fake.cells[(2, 0)] = ("typed in Grid 3", "typed in Grid 3")
    fake.save()
    assert grid3.inspect_page()["undo"] is None


def test_edit_page_rolls_back_a_save_that_does_not_match_the_review(grid_root, monkeypatch):
    fake = FakeGrid3(monkeypatch, grid_root, faithful=False)
    fingerprint = grid3._fingerprint(fake.active)
    with pytest.raises(PagesetError, match=r"restored: cell \(2, 0\) says nothing \(the cell is empty\), not “two”"):
        grid3.edit_page(items=[{"label": "one", "slot": 1}, {"label": "two", "slot": 2}],
                        fingerprint=fingerprint)
    assert fake.rollbacks == ["saved"]
    assert fake.actions[-1] == "leave"
    assert grid3.last_edit() is None


def test_edit_page_refuses_locked_cells_and_conflicting_plans_before_automation(grid_root, monkeypatch):
    make_gridset(grid_root)
    active = grid3._active_from_title("Grid 3 - Test Set - Home")
    monkeypatch.setattr(grid3, "is_elevated", lambda: True)
    monkeypatch.setattr(grid3, "_desktop_unlocked", lambda: True)
    monkeypatch.setattr(grid3, "_active_context",
                        lambda: (object(), object(), active, grid3._fresh_grid(active)))
    monkeypatch.setattr(grid3, "_enter_edit_mode",
                        lambda *args: (_ for _ in ()).throw(AssertionError("automation ran")))
    fingerprint = grid3._fingerprint(active)
    with pytest.raises(PagesetError, match="opens another grid"):
        grid3.edit_page(changes=[{"slot": 7, "label": "x"}], fingerprint=fingerprint)
    with pytest.raises(PagesetError, match="covers more than one square"):
        grid3.edit_page(removals=[2], fingerprint=fingerprint)
    with pytest.raises(PagesetError, match="changed and removed"):
        grid3.edit_page(changes=[{"slot": 0, "label": "x"}], removals=[0], fingerprint=fingerprint)
    with pytest.raises(PagesetError, match="is empty in Grid 3"):
        grid3.edit_page(removals=[1], fingerprint=fingerprint)
    with pytest.raises(PagesetError, match="safe empty"):
        grid3.edit_page(moves=[{"slot": 0, "to": 4}], fingerprint=fingerprint)
    with pytest.raises(PagesetError, match="changed after preview"):
        grid3.edit_page(removals=[0], fingerprint="stale")


def test_undo_reverses_the_last_edit_through_the_same_write_path(grid_root, monkeypatch):
    fake = FakeGrid3(monkeypatch, grid_root)
    fingerprint = grid3._fingerprint(fake.active)
    grid3.edit_page(items=[{"label": "new", "slot": 1}], changes=[{"slot": 0, "label": "hey"}],
                    fingerprint=fingerprint)
    report = grid3.undo_last_edit()
    assert report["checks"]["undone"] == "pass"
    grid = grid3._fresh_grid(fake.active)
    assert grid.cell_at(1, 0).safe_blank
    assert grid.cell_at(0, 0).label == "hello" and grid.cell_at(0, 0).message == "hi there"
    assert grid3.last_edit() is None
    with pytest.raises(PagesetError, match="no change left to undo"):
        grid3.undo_last_edit()


def test_add_topic_page_creates_links_populates_and_verifies(grid_root, monkeypatch):
    fake = FakeGrid3(monkeypatch, grid_root)
    fingerprint = grid3._fingerprint(fake.active)
    report = grid3.add_topic_page(
        "Snacks",
        [{"label": "apple", "slot": 1}, {"label": "crisps", "message": "crisps please", "slot": 4}],
        fingerprint=fingerprint,
    )
    assert report["page"] == "Snacks" and report["parent"] == "Home"
    assert report["checks"]["created_grid"] == "pass"
    assert report["checks"]["linked_grid"] == "pass"
    assert fake.name_field.value == "Snacks"
    # The link went into the first safe blank of the open grid.
    assert fake.links == {(1, 0): "Snacks"}
    parent = grid3._fresh_grid(fake.active)
    assert parent.cell_at(1, 0).label == "Snacks" and "Jump.To" in parent.cell_at(1, 0).commands
    created = grid3._fresh_grid(fake.active, "Snacks")
    assert (created.cols, created.rows) == (3, 2)
    assert "Jump.Back" in created.cell_at(0, 0).commands
    assert created.cell_at(1, 0).label == "apple"
    assert created.cell_at(1, 1).message == "crisps please"
    assert fake.rollbacks == [] and fake.actions[-1] == "leave"
    assert grid3.last_edit() is None


def test_add_topic_page_validates_name_slots_and_link_before_automation(grid_root, monkeypatch):
    make_gridset(grid_root)
    active = grid3._active_from_title("Grid 3 - Test Set - Home")
    monkeypatch.setattr(grid3, "is_elevated", lambda: True)
    monkeypatch.setattr(grid3, "_desktop_unlocked", lambda: True)
    monkeypatch.setattr(grid3, "_active_context",
                        lambda: (object(), object(), active, grid3._fresh_grid(active)))
    monkeypatch.setattr(grid3, "_enter_edit_mode",
                        lambda *args: (_ for _ in ()).throw(AssertionError("automation ran")))
    fingerprint = grid3._fingerprint(active)
    with pytest.raises(PagesetError, match="already exists"):
        grid3.add_topic_page("home", [{"label": "a", "slot": 1}], fingerprint=fingerprint)
    with pytest.raises(PagesetError, match="top-left"):
        grid3.add_topic_page("Snacks", [{"label": "a", "slot": 0}], fingerprint=fingerprint)
    with pytest.raises(PagesetError, match="top-left"):
        grid3.add_topic_page("Snacks", [{"label": "a", "slot": 99}], fingerprint=fingerprint)
    with pytest.raises(PagesetError, match="hold the link"):
        grid3.add_topic_page("Snacks", [{"label": "a", "slot": 1}], link_slot=0,
                             fingerprint=fingerprint)
    with pytest.raises(PagesetError, match="Give the new grid a name"):
        grid3.add_topic_page("  ", [{"label": "a", "slot": 1}], fingerprint=fingerprint)


def test_add_topic_page_rolls_back_when_the_new_grid_does_not_verify(grid_root, monkeypatch):
    fake = FakeGrid3(monkeypatch, grid_root, faithful=False)
    fingerprint = grid3._fingerprint(fake.active)
    with pytest.raises(PagesetError, match=r"cell \(2, 0\) of “Snacks” says nothing"):
        grid3.add_topic_page("Snacks", [{"label": "apple", "slot": 1}, {"label": "pear", "slot": 2}],
                             fingerprint=fingerprint)
    assert fake.rollbacks == ["saved"] and fake.actions[-1] == "leave"




# ---------- what the connect screen is told, and when ----------

def _explained(**status):
    """A Grid 3 status that has cleared every gate before the named one."""
    base = {
        "available": True, "installed": True, "running": True,
        "unlocked": True, "needs_elevation": False, "dirty": False,
        "page": "Home",
    }
    return grid3.explain({**base, **status})


def test_every_gate_names_itself_and_the_next_step():
    """A user stopped by Grid 3 gets the specific gate, not a generic refusal."""
    cases = {
        "unsupported-platform": {"available": False},
        "not-installed": {"installed": False},
        "needs-elevation": {"needs_elevation": True},
        "not-running": {"running": False},
        "unsaved-changes": {"dirty": True},
        "locked": {"unlocked": False},
        "ready": {},
    }
    for expected, status in cases.items():
        report = _explained(**status)
        assert report["state"] == expected, status
        assert report["summary"], expected
        assert report["ready"] is (expected == "ready")


def test_gates_are_reported_in_the_order_the_app_actually_checks_them():
    """A machine with no Grid 3 installed is told that, and nothing about
    elevation: describing a gate the app never reached is how a user ends up
    chasing the wrong problem."""
    nothing_works = _explained(
        available=True, installed=False, needs_elevation=True,
        running=False, dirty=True, unlocked=False,
    )
    assert nothing_works["state"] == "not-installed"

    # Elevation outranks everything the app cannot see until it is elevated.
    assert _explained(needs_elevation=True, running=False, dirty=True)["state"] \
        == "needs-elevation"


def test_the_elevation_gate_explains_itself_rather_than_just_refusing():
    """The single most common place Grid 3 stops, and the one a clinician can
    do least about without being told why."""
    report = _explained(needs_elevation=True)
    detail = report["detail"]
    assert "not code-signed" in detail
    # It happens every launch, not once, and saying "once" would be a lie the
    # user discovers tomorrow.
    assert "each time" in detail
    # Somebody who is not a local administrator needs to know that up front.
    assert "administrator on this computer" in detail
    # ... and that the rest of the app is unaffected.
    assert "TD Snap editing and exported files need none of this" in detail
    assert report["action"] == "elevate"


def test_the_limits_ride_with_every_answer():
    """The boundaries are the same whatever gate was hit, and the connect
    screen shows them before the user commits rather than after."""
    for status in ({"available": False}, {"needs_elevation": True}, {}):
        limits = _explained(**status)["limits"]
        assert limits["can"] and limits["cannot"]
    can = " ".join(_explained()["limits"]["can"]).lower()
    for supported in ("empty single cells", "change, move, or remove", "create a new grid"):
        assert supported in can
    cannot = " ".join(_explained()["limits"]["cannot"]).lower()
    for unsupported in ("jumps to another grid", "gridsetx", "merged cell"):
        assert unsupported in cannot


def test_a_ready_grid_is_named_and_a_compatibility_warning_survives():
    assert "Home" in _explained()["summary"]
    warned = _explained(compatibility_warning="Grid 3 9.9 has not been certified.")
    assert warned["state"] == "ready"
    assert "not been certified" in warned["detail"]


def test_explain_survives_a_status_it_cannot_read():
    report = grid3.explain({})
    assert report["state"] == "unsupported-platform"
    assert report["ready"] is False
    assert grid3.explain(None)["summary"]


def test_edit_page_leaves_edit_mode_even_when_the_rollback_fails(grid_root, monkeypatch):
    fake = FakeGrid3(monkeypatch, grid_root, faithful=False)

    def failing_rollback(auto, restored, maximum):
        raise PagesetError("Grid 3 could not restore the verified pre-edit content.")

    monkeypatch.setattr(grid3, "_rollback_saved", failing_rollback)
    fingerprint = grid3._fingerprint(fake.active)
    with pytest.raises(PagesetError, match="could not restore"):
        grid3.edit_page(items=[{"label": "one", "slot": 1}, {"label": "two", "slot": 2}],
                        fingerprint=fingerprint)
    assert fake.actions[-1] == "leave"


# ---------------------------------------------------------------------------
# Bounded rollback, outcomes and backups (REL-001, REL-015, roadmap B7)


class _Grid3Rollback:
    """Records every Undo and save; *readable* and *restored* script the check."""

    def __init__(self, monkeypatch, *, restored=True, readable=True, dirty=False):
        self.events = []
        self.restored_value = restored
        self.readable = readable
        monkeypatch.setattr(grid3, "_undo_once", lambda _auto: self.events.append("undo"))
        monkeypatch.setattr(grid3, "_save", lambda _auto: self.events.append("save"))
        monkeypatch.setattr(grid3, "_dirty", lambda _auto: dirty)
        monkeypatch.setattr(grid3, "_leave_edit_mode",
                            lambda _auto: self.events.append("leave"))

    def restored(self):
        self.events.append("read")
        if not self.readable:
            raise zipfile.BadZipFile("still being written")
        return self.restored_value


def test_rollback_undoes_exactly_the_edit_and_saves_once(monkeypatch):
    """REL-001: it used to undo-save-read up to max(steps, n*4)+8 times, and
    treat an unreadable file as "keep undoing", reaching into earlier work."""
    fake = _Grid3Rollback(monkeypatch)
    grid3._rollback_saved(object(), fake.restored, 3)
    assert fake.events == ["undo", "undo", "undo", "save", "read"]


def test_an_unreadable_file_after_rollback_is_unknown_and_undoes_nothing_more(monkeypatch):
    fake = _Grid3Rollback(monkeypatch, readable=False)
    with pytest.raises(PagesetError) as caught:
        grid3._rollback_saved(object(), fake.restored, 2)
    assert caught.value.outcome == "unknown"
    assert caught.value.code == "VERIFY_UNREADABLE"
    assert fake.events.count("undo") == 2 and fake.events.count("save") == 1


def test_a_rollback_that_does_not_restore_is_partial_after_one_attempt(monkeypatch):
    fake = _Grid3Rollback(monkeypatch, restored=False)
    with pytest.raises(PagesetError) as caught:
        grid3._rollback_saved(object(), fake.restored, 2)
    assert caught.value.outcome == "partial"
    assert fake.events.count("undo") == 2


def test_unsaved_restore_is_bounded_by_the_steps_performed(monkeypatch):
    fake = _Grid3Rollback(monkeypatch, dirty=True)
    with pytest.raises(PagesetError) as caught:
        grid3._restore_unsaved(object(), 2)
    assert fake.events.count("undo") == 2
    assert caught.value.outcome == "partial"


def test_a_failed_edit_rolls_back_once_and_always_leaves_edit_mode(monkeypatch):
    fake = _Grid3Rollback(monkeypatch, restored=False)

    def leave(_auto):
        fake.events.append("leave")
        raise PagesetError("Grid 3 stayed in Edit Mode.")

    monkeypatch.setattr(grid3, "_leave_edit_mode", leave)
    original = PagesetError("Grid 3 did not save the requested cells.")
    failure = grid3._failed_grid3_edit(object(), original, fake.restored, 3, False)
    assert "did not save the requested cells" in str(failure)
    assert failure.outcome == "partial" and failure.page_touched is True
    assert fake.events.count("undo") == 3
    assert fake.events[-1] == "leave"

    # A rollback already attempted is not attempted again.
    fake.events.clear()
    again = grid3._failed_grid3_edit(
        object(), PagesetError("x", outcome="partial"), fake.restored, 3, True)
    assert "undo" not in fake.events and again.outcome == "partial"


_REAL_WRITE_CELL = grid3._write_cell
_REAL_RESTORE_UNSAVED = grid3._restore_unsaved


def _half_written(monkeypatch, grid_root):
    """Grid 3 with the real cell writing and the real unsaved restore."""
    fake = FakeGrid3(monkeypatch, grid_root)
    before = dict(fake.cells)

    def create(_auto, _editor, _kind):
        fake.cells[fake.selected] = ("", "")
        fake.dirty, fake.dialog = True, None

    def undo(_auto):
        fake.rollbacks.append("undo")
        fake.cells = dict(before)
        fake.dirty = False

    monkeypatch.setattr(grid3, "_write_cell", _REAL_WRITE_CELL)
    monkeypatch.setattr(grid3, "_restore_unsaved", _REAL_RESTORE_UNSAVED)
    monkeypatch.setattr(grid3, "_create_cell", create)
    monkeypatch.setattr(grid3, "_undo_once", undo)
    return fake, before


def _fails(message, before=lambda: None):
    def fail(*_args):
        before()
        raise PagesetError(message)
    return fail


def test_a_word_that_fails_halfway_is_taken_back_not_called_unchanged(grid_root, monkeypatch):
    """The cell had been made, but its steps were counted only once all of them
    worked: "nothing was changed", with the new cell still in the grid."""
    fake, before = _half_written(monkeypatch, grid_root)
    monkeypatch.setattr(grid3, "_label_cell", _fails("label editor did not take focus"))
    with pytest.raises(PagesetError, match="did not take focus") as caught:
        grid3.edit_page(items=[{"label": "new", "slot": 1}],
                        fingerprint=grid3._fingerprint(fake.active))
    assert fake.rollbacks == ["undo"] and fake.cells == before
    assert caught.value.outcome == "rolled_back" and caught.value.page_touched is True


def test_a_change_that_fails_halfway_is_taken_back(grid_root, monkeypatch):
    fake, before = _half_written(monkeypatch, grid_root)
    monkeypatch.setattr(grid3, "_label_cell", _fails(
        "Grid 3 stopped answering", lambda: fake.label("he")))
    with pytest.raises(PagesetError) as caught:
        grid3.edit_page(changes=[{"slot": 0, "label": "hey"}],
                        fingerprint=grid3._fingerprint(fake.active))
    assert fake.rollbacks == ["undo"] and fake.cells == before
    assert caught.value.outcome == "rolled_back"


def test_a_first_step_that_did_nothing_is_still_a_refusal(grid_root, monkeypatch):
    fake, before = _half_written(monkeypatch, grid_root)
    monkeypatch.setattr(grid3, "_create_cell", _fails("Create Cell was not accessible"))
    with pytest.raises(PagesetError) as caught:
        grid3.edit_page(items=[{"label": "new", "slot": 1}],
                        fingerprint=grid3._fingerprint(fake.active))
    assert fake.rollbacks == [] and fake.cells == before
    assert caught.value.outcome == "refused" and caught.value.page_touched is False


def test_text_grid3_only_kept_on_leaving_is_not_called_unchanged(grid_root, monkeypatch):
    """Text still in an open editor does not mark the grid as edited yet."""
    fake, _before = _half_written(monkeypatch, grid_root)
    monkeypatch.setattr(grid3, "_label_cell", _fails("Grid 3 stopped answering"))

    def leave(_auto):
        fake.cells[(0, 0)] = ("he", "hi there")
        fake.save()

    monkeypatch.setattr(grid3, "_leave_edit_mode", leave)
    with pytest.raises(PagesetError) as caught:
        grid3.edit_page(changes=[{"slot": 0, "label": "hey"}],
                        fingerprint=grid3._fingerprint(fake.active))
    assert caught.value.outcome == "unknown" and caught.value.page_touched is True


def test_a_failure_before_any_step_is_a_refusal(monkeypatch):
    fake = _Grid3Rollback(monkeypatch)
    failure = grid3._failed_grid3_edit(object(), PagesetError("no cell"), fake.restored, 0, False)
    assert failure.outcome == "refused" and failure.page_touched is False
    assert "undo" not in fake.events and "leave" in fake.events


def test_a_raw_exception_becomes_a_described_unknown(monkeypatch):
    fake = _Grid3Rollback(monkeypatch, readable=False)
    failure = grid3._failed_grid3_edit(object(), OSError("COM"), fake.restored, 2, False)
    assert isinstance(failure, PagesetError)
    assert failure.outcome == "unknown"


def test_rel015_probe_leaves_edit_mode_even_when_its_restore_fails(monkeypatch):
    """REL-015: the probe's except block called _restore_unsaved unprotected;
    if that raised, Grid 3 was left in Edit Mode and the real error lost."""
    left = []
    grid = SimpleNamespace(cells=[SimpleNamespace(safe_blank=True, x=0, y=0)], cols=1, rows=1)
    monkeypatch.setattr(grid3, "_desktop_unlocked", lambda: True)
    monkeypatch.setattr(grid3, "is_elevated", lambda: True)
    monkeypatch.setattr(grid3, "_active_context", lambda: (object(), object(), object(), grid))
    monkeypatch.setattr(grid3, "_semantic", lambda _g: {})
    monkeypatch.setattr(grid3, "_fingerprint", lambda _a: "f")
    monkeypatch.setattr(grid3, "_positions", lambda _g: [])
    monkeypatch.setattr(grid3, "_live_cells", lambda *_a, **_k: [])
    monkeypatch.setattr(grid3, "_enter_edit_mode", lambda *_a: object())

    def select(*_args):
        raise PagesetError("Grid 3 did not select the empty cell.")

    def restore(*_args):
        raise PagesetError("Grid 3 could not restore the clean pre-edit state.")

    monkeypatch.setattr(grid3, "_select_cell", select)
    monkeypatch.setattr(grid3, "_restore_unsaved", restore)
    monkeypatch.setattr(grid3, "_leave_edit_mode", lambda _auto: left.append(True))
    with pytest.raises(PagesetError, match="did not select the empty cell"):
        grid3.probe_accessibility()
    assert left == [True]


def test_a_backup_is_taken_and_old_backups_are_pruned(tmp_path, monkeypatch):
    source = tmp_path / "Client grid.gridset"
    source.write_bytes(b"PK grid")
    monkeypatch.setattr(grid3, "MAX_BACKUPS", 3)
    made = [grid3.backup_gridset(str(source)) for _ in range(5)]
    assert all(os.path.basename(path).startswith("Client grid.") for path in made)
    remaining = sorted(os.listdir(grid3._backup_dir()))
    assert len(remaining) == 3
    assert open(made[-1], "rb").read() == b"PK grid"


def test_an_edit_is_refused_when_no_backup_can_be_made(monkeypatch):
    def fail(_path):
        raise OSError("disk full")

    monkeypatch.setattr(grid3, "backup_gridset", fail)
    with pytest.raises(PagesetError, match="could not make a backup") as caught:
        grid3._take_backup("x.gridset")
    assert caught.value.page_touched is False
