"""Edit the open TD Snap page set through Windows UI Automation.

The word model decides what to add; this module only performs the repeatable
TD Snap workflow.  It intentionally uses TD Snap's accessibility controls
before adding a vision model: those controls are faster, smaller, and expose
the current page, buttons, edit fields, and navigation directly.

Four kinds of edit share one spine (``apply_page_edits``): adding buttons to
empty cells, changing an existing button's label or spoken message, moving one
to another cell, and removing one. ``undo_last_edit`` is a fifth entry point
into that same spine rather than a mechanism of its own — it hands the write
path a plan that happens to point backwards.

Change, move, and remove are destructive in a way adding never was, so they
carry two extra obligations, both enforced here rather than in the UI:

1. **Only a plain speaking button is ever rewritten.** Navigation, actions,
   and anything whose stored command sequence this app does not recognize stay
   locked. The accessibility tree cannot tell these apart — a page-link button
   and a speaking button look identical — so eligibility is read from the page
   set's own database (see the prior-content section below).
2. **Prior content is captured before anything is touched, and the edit is
   refused outright when it cannot be read.** Rollback for an additive edit
   could restore prior *shape*; a destructive one has to restore prior
   *content*, and it cannot do that from a snapshot it never took.
"""

import argparse
import copy
import ctypes
import glob
import hashlib
import json
import os
import re
import sqlite3
import statistics
import sys
import time
from collections import deque
from contextlib import closing, suppress
from ctypes import wintypes
from dataclasses import dataclass

from . import colors, errors, pageset, selectors, templates, uia
from .builder import MAX_LABEL_LENGTH, MAX_MESSAGE_LENGTH, _normalize_items
from .errors import PagesetError
from .sqliteuri import sqlite_ro_uri
from .web import oplog

DEFAULT_PARENT = "Topics Menu Page"
TD_SNAP_APP = r"shell:AppsFolder\TobiiDynavox.Snap_626b2w651dr5w!App"
_EXCLUDED_GROUPS = {"Message Bar", "Tool Bar"}

# Why a button is not eligible for a change or a removal, in the words the
# preview shows on hover and focus. Only a button whose whole job is to speak
# its own message is ever rewritten: navigation, actions, and anything whose
# command sequence this app does not recognize stay locked, because getting
# them wrong breaks how someone moves around their own vocabulary.
LOCK_REASONS = {
    "navigate": "This button opens another page, so AAC Editor leaves it alone.",
    "action": "This button runs a TD Snap action, so AAC Editor leaves it alone.",
    "unknown": "AAC Editor doesn't recognize what this button does, so it leaves it alone.",
    "unreadable": "AAC Editor couldn't read what this button holds today.",
}


@dataclass(frozen=True)
class Grid:
    xs: tuple
    ys: tuple
    cell_width: int
    cell_height: int


@dataclass(frozen=True)
class Cell:
    x: int
    y: int
    width: int
    height: int


# Reads of TD Snap's page set that failed during the current edit (REL-019).
_DB_PROBLEMS: list = []


def _db_fallback(exc: BaseException) -> None:
    """Note that a read of TD Snap's page set failed and a fallback was taken.

    Logged as a code, never the message. The read itself already waited on a
    lock (SQLite's busy timeout); a failure here means the file was locked
    for longer than that, or could not be read at all, which is different
    from "this page is not in the file".
    """
    text = str(exc).lower()
    code = "DB_LOCKED" if "locked" in text or "busy" in text else "DB_UNREADABLE"
    _DB_PROBLEMS.append(code)
    oplog.fallback(code)


def _require_readable_pageset() -> None:
    """Refuse an edit whose page measurement had to guess (REL-019, roadmap C4).

    When TD Snap's page set cannot be read, the grid is guessed from visible
    button positions, hidden cells are no longer reserved and names are not
    resolved to labels. That is acceptable for a preview, not for a write.
    """
    if not _DB_PROBLEMS:
        return
    locked = "DB_LOCKED" in _DB_PROBLEMS
    raise PagesetError(
        ("TD Snap was busy saving its page set" if locked else
         "AAC Editor could not read TD Snap's page set")
        + ", so it could not check this page's hidden cells and labels. Nothing was "
        "changed. Wait a moment, then try again.",
        code="DB_LOCKED" if locked else "DB_UNREADABLE",
    )


def _desktop_unlocked() -> bool:
    if sys.platform != "win32":
        return False
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.OpenInputDesktop.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    user32.OpenInputDesktop.restype = wintypes.HANDLE
    user32.GetUserObjectInformationW.argtypes = [
        wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD),
    ]
    user32.GetUserObjectInformationW.restype = wintypes.BOOL
    user32.CloseDesktop.argtypes = [wintypes.HANDLE]
    user32.CloseDesktop.restype = wintypes.BOOL
    desktop = user32.OpenInputDesktop(0, False, 0x0100)
    if not desktop:
        return False
    try:
        needed = ctypes.c_ulong()
        buffer = ctypes.create_unicode_buffer(256)
        if not user32.GetUserObjectInformationW(
            desktop, 2, buffer, ctypes.sizeof(buffer), ctypes.byref(needed)
        ):
            return False
        if buffer.value.casefold() != "default":
            return False
    finally:
        user32.CloseDesktop(desktop)

    user32.GetForegroundWindow.restype = wintypes.HWND
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user32.GetWindowThreadProcessId.restype = wintypes.DWORD
    foreground = user32.GetForegroundWindow()
    if not foreground:
        return True
    process_id = wintypes.DWORD()
    user32.GetWindowThreadProcessId(foreground, ctypes.byref(process_id))
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.QueryFullProcessImageNameW.argtypes = [
        wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)
    ]
    kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    process = kernel32.OpenProcess(0x1000, False, process_id.value)
    if not process:
        return True
    try:
        path = ctypes.create_unicode_buffer(32768)
        length = wintypes.DWORD(len(path))
        if not kernel32.QueryFullProcessImageNameW(process, 0, path, ctypes.byref(length)):
            return True
        return os.path.basename(path.value).casefold() not in {"lockapp.exe", "logonui.exe"}
    finally:
        kernel32.CloseHandle(process)


def _automation():
    return uia.automation(
        "Direct TD Snap editing is available on Windows only.",
        "Windows automation is not installed. Reinstall the app or run "
        "'pip install uiautomation'.",
    )


# See tdsnap/uia.py's module docstring for why each of these shares its
# implementation with grid3.py's helper of the same name, and why the
# retry/tolerance/depth chosen there is correct for TD Snap too.
_walk = uia.walk
_clusters = uia.clusters
_wait_for = uia.wait_for


def _activate(control):
    return uia.activate(
        control,
        missing_message="TD Snap changed while the edit was running.",
        busy_message="TD Snap stayed busy while activating a control.",
    )


def _matches(control, *, name=None, automation_id=None, control_type=None):
    return (
        (name is None or (control.Name or "").casefold() == name.casefold())
        and (automation_id is None or control.AutomationId == automation_id)
        and (control_type is None or control.ControlTypeName == control_type)
    )


def _find(root, **criteria):
    for control, _ in _walk(root):
        if _matches(control, **criteria):
            return control
    return None


def _grid_button(container, label, message=None, resolved=None):
    """Find a grid button by the *label* a review named it with.

    TD Snap publishes a button's spoken message as its accessibility name
    whenever one is set, so ``_find(name=label)`` misses exactly the buttons
    this app is most often asked to edit — and misses them *silently*, as a
    ``None`` that reads identically to "this button is gone".

    *message* is the spoken message the caller already knows the button holds
    (a destructive edit has it from the page set's own prior content, so this
    needs no file read at all). *resolved* is a live-name → saved-label map
    for callers that do not; see ``_accessible_labels``. Callers that supply
    neither still match on the label, which is correct for every button that
    speaks its own label.
    """
    wanted = (label or "").strip().casefold()
    if not wanted:
        return None
    names = {wanted}
    if message and message.strip():
        names.add(message.strip().casefold())
    for control, _ in _walk(container):
        if control.ControlTypeName != "ButtonControl":
            continue
        name = (control.Name or "").strip()
        if not name:
            continue
        key = name.casefold()
        if key in names or (resolved or {}).get(key, "").strip().casefold() == wanted:
            return control
    return None


def _find_text(root, text):
    wanted = text.casefold()
    matches = []
    for control, _ in _walk(root):
        rect = control.BoundingRectangle
        if (
            wanted in (control.Name or "").casefold()
            and rect.right > rect.left
            and rect.bottom > rect.top
        ):
            matches.append(control)
    interactive = {"ButtonControl", "ListItemControl", "EditControl"}
    return next((c for c in matches if c.ControlTypeName in interactive), None) or (
        matches[0] if matches else None
    )


def _window(auto):
    window = auto.WindowControl(searchDepth=1, Name=selectors.WINDOW_NAME)
    if not window.Exists(1):
        raise PagesetError("Open TD Snap before using direct editing.")
    _verify_process(window)
    return window


_process_app_id = uia.process_app_user_model_id


def _verify_process(window):
    expected = TD_SNAP_APP.removeprefix("shell:AppsFolder\\")
    actual = _process_app_id(getattr(window, "ProcessId", 0))
    if not actual:
        raise PagesetError("AAC Editor could not verify the TD Snap application process.")
    if actual.casefold() != expected.casefold():
        raise PagesetError("The detected window is not the installed TD Snap application.")


def launch():
    """Ask Windows to open TD Snap; do nothing when it is already ready."""
    if sys.platform != "win32":
        raise PagesetError("TD Snap can only be opened automatically on Windows.")
    if status(False).get("running"):
        return {"launched": False}
    try:
        os.startfile(TD_SNAP_APP)  # noqa: S606 - launches the fixed TD Snap package AppUserModelId
    except OSError as exc:
        raise PagesetError(
            "TD Snap could not be opened automatically. Open it from Start, then try again."
        ) from exc
    return {"launched": True}


def _require_foreground(window):
    """Before every raw click, drag or key press (REL-005, roadmap C1)."""
    uia.require_foreground(window, "TD Snap")


def _focus_window(window):
    """Keep raw grid clicks from landing on a window covering TD Snap."""
    try:
        window.SetFocus()
    except (AttributeError, OSError) as exc:
        raise PagesetError("TD Snap could not be brought to the foreground.") from exc
    time.sleep(0.2)


def _page_group(window):
    candidates = []
    for control, _ in _walk(window, 5):
        rect = control.BoundingRectangle
        if (
            control.ControlTypeName == "GroupControl"
            and control.Name not in _EXCLUDED_GROUPS
            and rect.right - rect.left > 400
        ):
            candidates.append(control)
    if not candidates:
        raise PagesetError("TD Snap's current page could not be identified.")
    return max(candidates, key=lambda c: c.BoundingRectangle.right - c.BoundingRectangle.left)


def _page_name(window, group=None):
    """Return the user-facing current page title shown above the grid."""
    group = group or _page_group(window)
    page_rect = group.BoundingRectangle
    titles = []
    for control, _ in _walk(window, 4):
        rect = control.BoundingRectangle
        name = (control.Name or "").strip()
        if (
            control.ControlTypeName == "TextControl"
            and name
            and rect.right > rect.left
            and rect.bottom > rect.top
            and rect.bottom <= page_rect.top
            and rect.left >= page_rect.left
            and rect.right <= page_rect.right
        ):
            titles.append(control)
    # Toolbar badges (notably the sync "!") can sit a few pixels above the
    # heading. Prefer the visible heading that identifies the grid itself.
    matching = [title for title in titles if title.Name.strip() == group.Name.strip()]
    if matching:
        return matching[0].Name.strip()
    return min(
        titles,
        key=lambda control: control.BoundingRectangle.top,
        default=group,
    ).Name


def _has_column(conn, table, column) -> bool:
    """True when *table* carries *column* in this page set's schema revision.

    Page sets written by older TD Snap builds are missing columns newer ones
    have, and a query naming one that does not exist fails the whole read —
    which, on this path, would silently rule out a page set rather than
    report anything. See ``_column`` for the row-level counterpart.
    """
    try:
        quoted = '"' + str(table).replace('"', '""') + '"'
        return any(
            row[1] == column
            for row in conn.execute(f"PRAGMA table_info({quoted})")
        )
    except sqlite3.Error as exc:
        _db_fallback(exc)
        return False


def _pageset_matches_visible_page(path, page, labels):
    try:
        with closing(sqlite3.connect(
            sqlite_ro_uri(path), uri=True, timeout=1
        )) as conn:
            rows = conn.execute(
                "SELECT Id FROM Page WHERE PageType = 1 AND Title = ? COLLATE NOCASE",
                (page,),
            ).fetchall()
            if len(rows) != 1:
                return False
            if not labels:
                return True
            # Either column can be the name a caller measured off the live
            # control tree: TD Snap publishes a button's spoken message as its
            # accessibility name when it has one, and its label otherwise. A
            # page set is only ruled out when a name matches neither.
            # Two fixed queries rather than one built from a column list:
            # ``Message`` is absent from page sets older TD Snap builds wrote,
            # and naming a column that does not exist fails the whole read.
            both = (
                "SELECT Button.Label, Button.Message FROM Button "
                "JOIN ElementReference ON ElementReference.Id = Button.ElementReferenceId "
                "WHERE ElementReference.PageId = ?"
            )
            label_only = (
                "SELECT Button.Label FROM Button "
                "JOIN ElementReference ON ElementReference.Id = Button.ElementReferenceId "
                "WHERE ElementReference.PageId = ?"
            )
            query = both if _has_column(conn, "Button", "Message") else label_only
            visible = set()
            for row in conn.execute(query, (rows[0][0],)):
                visible.update(
                    value.strip().casefold() for value in row if value and value.strip()
                )
        return {label.strip().casefold() for label in labels if label.strip()} <= visible
    except (OSError, sqlite3.Error) as exc:
        _db_fallback(exc)
        return False


def _pageset_candidates():
    """The page set each TD Snap user on this computer has selected."""
    local = os.environ.get("LOCALAPPDATA")
    if not local:
        return []
    settings_files = glob.glob(os.path.join(
        local, "Packages", "TobiiDynavox.Snap_*", "LocalState",
        "Users", "*", "Settings.ssf",
    ))
    candidates = []
    for settings_path in settings_files:
        try:
            with closing(sqlite3.connect(
                sqlite_ro_uri(settings_path), uri=True, timeout=1
            )) as conn:
                row = conn.execute(
                    "SELECT PageSetGuid FROM UserSettings LIMIT 1"
                ).fetchone()
            if not row or not row[0]:
                continue
            pageset_path = os.path.join(
                os.path.dirname(settings_path), f"{row[0]}.sps"
            )
            if os.path.isfile(pageset_path):
                candidates.append(pageset_path)
        except (OSError, sqlite3.Error) as exc:
            _db_fallback(exc)
            continue
    return list(dict.fromkeys(os.path.realpath(path) for path in candidates))


def _active_pageset_path(visible_page=None, visible_labels=()):
    """Return the page-set database selected in TD Snap's user settings."""
    candidates = _pageset_candidates()
    if len(candidates) == 1:
        return candidates[0]
    if not visible_page:
        return None
    matches = [
        path for path in candidates
        if _pageset_matches_visible_page(path, visible_page, visible_labels)
    ]
    return matches[0] if len(matches) == 1 else None


def _possible_pageset_paths(page, visible_labels=()):
    """Every page set the open page could belong to.

    Two TD Snap users often start from the same page set, so their pages can
    look the same and the open one cannot always be told apart. Whatever has
    to be left alone in any of them is then left alone.
    """
    path = _active_pageset_path(page, visible_labels)
    if path:
        return [path]
    candidates = _pageset_candidates()
    return [
        candidate for candidate in candidates
        if _pageset_matches_visible_page(candidate, page, visible_labels)
    ] or candidates


def _active_pageset_pages(visible_page=None, visible_labels=()):
    """Read every vocabulary-page title from the page set open in TD Snap."""
    pageset_path = _active_pageset_path(visible_page, visible_labels)
    if not pageset_path:
        return []
    try:
        with closing(sqlite3.connect(
            sqlite_ro_uri(pageset_path), uri=True, timeout=1
        )) as conn:
            rows = conn.execute(
                "SELECT COALESCE(NULLIF(Title, ''), 'Page ' || Id) "
                "FROM Page WHERE PageType = 1 ORDER BY Title COLLATE NOCASE"
            ).fetchall()
        return list(dict.fromkeys(row[0] for row in rows))
    except (OSError, sqlite3.Error) as exc:
        _db_fallback(exc)
        return []


def _page_route(start, target, visible_labels=()):
    """Find button presses from *start* to *target* in the active page set."""
    pageset_path = _active_pageset_path(start, visible_labels)
    if not pageset_path:
        return None
    try:
        with closing(sqlite3.connect(
            sqlite_ro_uri(pageset_path), uri=True, timeout=1
        )) as conn:
            rows = conn.execute(
                "SELECT source.Title, source.PageType, button.Label, target.Title "
                "FROM ButtonPageLink link "
                "JOIN Button button ON button.Id = link.ButtonId "
                "JOIN ElementReference ref ON ref.Id = button.ElementReferenceId "
                "JOIN Page source ON source.Id = ref.PageId "
                "JOIN Page target ON target.UniqueId = link.PageUniqueId "
                "WHERE target.PageType = 1 AND source.Title IS NOT NULL "
                "AND button.Label IS NOT NULL AND target.Title IS NOT NULL"
            ).fetchall()
    except (OSError, sqlite3.Error) as exc:
        _db_fallback(exc)
        return None

    graph = {}
    toolbar = []
    for source, page_type, button, destination in rows:
        edge = (button, destination, page_type != 1)
        (toolbar if page_type != 1 else graph.setdefault(source.casefold(), [])).append(edge)
    queue = deque([(start, [])])
    seen = {start.casefold()}
    while queue:
        page, route = queue.popleft()
        if page.casefold() == target.casefold():
            return route
        for edge in graph.get(page.casefold(), []) + toolbar:
            destination = edge[1]
            if destination.casefold() not in seen:
                seen.add(destination.casefold())
                queue.append((destination, [*route, edge]))
    return []


def _stored_sparse_grid(group, buttons, width, height):
    """Use saved placements when visible buttons do not expose the whole grid."""
    title = (getattr(group, "Name", "") or "").strip()
    pageset_path = _active_pageset_path(title, _visible_names(group))
    if not pageset_path or not title:
        return None
    try:
        # Read-only like every other read of TD Snap's own file: this only ever
        # selects, and a person's real page set must never be opened for writing.
        with closing(sqlite3.connect(
            sqlite_ro_uri(pageset_path), uri=True, timeout=1
        )) as connection:
            layouts = connection.execute(
                """
                SELECT pl.Id, COALESCE(p.GridDimension, pl.PageLayoutSetting)
                FROM Page p JOIN PageLayout pl ON pl.PageId = p.Id
                WHERE p.Title = ? ORDER BY pl.Id
                """,
                (title,),
            ).fetchall()
            candidates = []
            for layout_id, setting in layouts:
                cols, rows = (int(value) for value in setting.split(",")[:2])
                placement_rows = connection.execute(
                    """
                    SELECT b.Label, b.Message, ep.GridPosition
                    FROM Button b
                    JOIN ElementReference er ON er.Id = b.ElementReferenceId
                    JOIN ElementPlacement ep ON ep.ElementReferenceId = er.Id
                    WHERE ep.PageLayoutId = ? AND ep.Visible = 1
                    """,
                    (layout_id,),
                ).fetchall()
                placements = {}
                for label, message, position in placement_rows:
                    name = (message or label or "").strip().casefold()
                    placements[name] = position if name not in placements else None
                observed = []
                for button in buttons:
                    position = placements.get((button.Name or "").casefold())
                    if not position:
                        continue
                    column, row = (int(value) for value in position.split(",")[:2])
                    rect = button.BoundingRectangle
                    observed.append(((rect.left + rect.right) // 2,
                                     (rect.top + rect.bottom) // 2, column, row))
                if observed:
                    candidates.append((cols, rows, observed))
    except (OSError, sqlite3.Error, TypeError, ValueError) as exc:
        _db_fallback(exc)
        return None

    if not candidates:
        return None

    def fit(candidate):
        _, _, observed = candidate

        def measured_step(center_index, position_index):
            values = []
            for index, first in enumerate(observed):
                for second in observed[index + 1:]:
                    difference = second[position_index] - first[position_index]
                    if difference:
                        values.append(abs(
                            (second[center_index] - first[center_index]) / difference
                        ))
            return statistics.median(values) if values else None

        x_step = measured_step(0, 2) or width + 13
        y_step = measured_step(1, 3) or height + (x_step - width)
        first_x = statistics.median([x - column * x_step for x, _, column, _ in observed])
        first_y = statistics.median([y - row * y_step for _, y, _, row in observed])
        error = sum(
            abs(x - (first_x + column * x_step))
            + abs(y - (first_y + row * y_step))
            for x, y, column, row in observed
        )
        return len(buttons) - len(observed), error, x_step, y_step, first_x, first_y

    cols, rows, observed = min(candidates, key=lambda candidate: fit(candidate)[:2])
    _, _, x_step, y_step, first_x, first_y = fit((cols, rows, observed))
    return Grid(
        tuple(round(first_x + index * x_step) for index in range(cols)),
        tuple(round(first_y + index * y_step) for index in range(rows)),
        width,
        height,
    )


def _logical_bounds(group):
    """The page area's bounds in the space TD Snap's buttons report.

    TD Snap reports its page group in physical pixels but its buttons in
    client-relative logical ones, and every grid point is later scaled by
    ``_physical_point``. Buttons need that; the group must first be brought
    into their space or, above 100% display scaling, it is scaled twice and
    clicks on an empty page land off the cells.
    """
    bounds = group.BoundingRectangle
    getter = getattr(group, "GetTopLevelControl", None)
    window = getter() if getter else None
    origin = _client_origin(window) if window else None
    if origin is None:
        return bounds.left, bounds.top, bounds.right, bounds.bottom
    scale = _window_dpi(window) / 96
    return (
        origin[0] + (bounds.left - origin[0]) / scale,
        origin[1] + (bounds.top - origin[1]) / scale,
        origin[0] + (bounds.right - origin[0]) / scale,
        origin[1] + (bounds.bottom - origin[1]) / scale,
    )


def _stored_empty_grid(group):
    """Infer clickable cell centers for a new page with no UIA buttons yet."""
    title = (getattr(group, "Name", "") or "").strip()
    if not title:
        return None
    dimensions = set()
    try:
        for pageset_path in _possible_pageset_paths(title, _visible_names(group)):
            with closing(sqlite3.connect(
                sqlite_ro_uri(pageset_path), uri=True, timeout=1
            )) as connection:
                settings = connection.execute(
                    """
                    SELECT COALESCE(p.GridDimension, pl.PageLayoutSetting)
                    FROM Page p JOIN PageLayout pl ON pl.PageId = p.Id
                    WHERE p.Title = ?
                    """,
                    (title,),
                ).fetchall()
            dimensions.update(
                tuple(int(value) for value in setting.split(",")[:2])
                for setting, in settings if setting
            )
    except (OSError, sqlite3.Error, TypeError, ValueError) as exc:
        _db_fallback(exc)
        return None
    if len(dimensions) != 1:
        return None
    cols, rows = dimensions.pop()
    if cols < 1 or rows < 1:
        return None
    left, top, right, bottom = _logical_bounds(group)
    x_step = (right - left) / cols
    y_step = (bottom - top) / rows
    return Grid(
        tuple(round(left + (index + 0.5) * x_step) for index in range(cols)),
        tuple(round(top + (index + 0.5) * y_step) for index in range(rows)),
        round(x_step),
        round(y_step),
    )


def _grid(group):
    buttons = [
        child for child in group.GetChildren()
        if child.ControlTypeName == "ButtonControl"
        and child.BoundingRectangle.right > child.BoundingRectangle.left
    ]
    if not buttons:
        stored = _stored_empty_grid(group)
        if stored:
            return stored
        raise PagesetError("TD Snap's button grid could not be measured.")
    rects = [button.BoundingRectangle for button in buttons]
    widths = [rect.right - rect.left for rect in rects]
    heights = [rect.bottom - rect.top for rect in rects]
    width = round(statistics.median(widths))
    height = round(statistics.median(heights))
    stored = _stored_sparse_grid(group, buttons, width, height)
    if stored:
        return stored
    xs = _clusters([
        (rect.left + rect.right) // 2
        for rect in rects if rect.right - rect.left <= width * 1.5
    ])
    ys = _clusters([
        (rect.top + rect.bottom) // 2
        for rect in rects if rect.bottom - rect.top <= height * 1.5
    ])
    x_step = (
        statistics.median([b - a for a, b in zip(xs, xs[1:])])
        if len(xs) > 1 else None
    )
    y_step = (
        statistics.median([b - a for a, b in zip(ys, ys[1:])])
        if len(ys) > 1 else None
    )
    if x_step is None:
        x_step = y_step * width / height if y_step else width * 1.1
    if y_step is None:
        y_step = x_step * height / width if x_step else height * 1.1

    def fill_gaps(centers, step):
        filled = []
        for center in centers:
            if filled:
                missing = round((center - filled[-1]) / step) - 1
                if missing > 0:
                    previous = filled[-1]
                    filled.extend(
                        round(previous + step * index)
                        for index in range(1, missing + 1)
                    )
            filled.append(center)
        return tuple(filled)

    xs = fill_gaps(xs, x_step)
    ys = fill_gaps(ys, y_step)

    def complete_axis(centers, start, size, cell_size, step):
        if len(centers) > 1:
            return centers
        gap = max(0, step - cell_size)
        count = max(2, round((size + gap) / step))
        span = (count - 1) * step + cell_size
        first = start + (size - span) / 2 + cell_size / 2
        if centers:
            nearest = round((centers[0] - first) / step)
            first += centers[0] - (first + nearest * step)
        return tuple(round(first + index * step) for index in range(count))

    bounds = group.BoundingRectangle
    xs = complete_axis(xs, bounds.left, bounds.right - bounds.left, width, x_step)
    ys = complete_axis(ys, bounds.top, bounds.bottom - bounds.top, height, y_step)
    return Grid(xs, ys, width, height)


def _fingerprint(group):
    return tuple(
        sorted(
            (child.Name, child.BoundingRectangle.left, child.BoundingRectangle.top)
            for child in group.GetChildren()
            if child.ControlTypeName == "ButtonControl"
        )
    )


def _slot_fingerprint(group):
    """Which button is in which grid slot: the page's content and layout,
    independent of where the window is on screen (REL-018)."""
    grid = _grid(group)
    return tuple(sorted(
        (
            (-1 if slot is None else slot), child.Name or "",
        )
        for child in group.GetChildren()
        if child.ControlTypeName == "ButtonControl"
        for slot in [_control_slot(grid, child)]
    ))


def _digest(value) -> str:
    payload = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:32]


def _fingerprint_token(group):
    """Stable, opaque token used to reject edits against a changed page.

    REL-018: the token used to hash every button's absolute screen position,
    so moving or resizing TD Snap, a display-scaling change, or the editing
    panel opening between review and apply refused the edit as "page changed
    after preview". It is now ``s:<slots>.p:<pixels>``: the slot part (which
    button is in which cell) decides; the pixel part is kept for one release
    so a disagreement between the two is logged (FINGERPRINT_MOVED) before
    the old check is removed (roadmap C3).
    """
    return f"s:{_digest(_slot_fingerprint(group))}.p:{_digest(_fingerprint(group))}"


def _token_parts(token):
    if isinstance(token, str) and token.startswith("s:") and ".p:" in token:
        slots, pixels = token[2:].split(".p:", 1)
        return slots, pixels
    return None, None


def _same_page(current, reviewed) -> bool:
    """Whether the page now is the page that was reviewed."""
    if current == reviewed:
        return True
    current_slots, current_pixels = _token_parts(current)
    reviewed_slots, reviewed_pixels = _token_parts(reviewed)
    if current_slots is None or current_slots != reviewed_slots:
        return False
    if current_pixels != reviewed_pixels:
        oplog.fallback("FINGERPRINT_MOVED")
    return True


def _page_layout(group, grid):
    """Return visible buttons mapped to zero-based grid slots."""
    buttons = []
    labels = _accessible_labels(group)
    for child in group.GetChildren():
        rect = child.BoundingRectangle
        name = (child.Name or "").strip()
        label = labels.get(name.casefold(), name)
        if (
            child.ControlTypeName != "ButtonControl"
            or not label
            or rect.right <= rect.left
            or rect.bottom <= rect.top
        ):
            continue
        center_x = (rect.left + rect.right) // 2
        center_y = (rect.top + rect.bottom) // 2
        column = min(range(len(grid.xs)), key=lambda i: abs(grid.xs[i] - center_x))
        row = min(range(len(grid.ys)), key=lambda i: abs(grid.ys[i] - center_y))
        if abs(grid.xs[column] - center_x) > grid.cell_width or abs(grid.ys[row] - center_y) > grid.cell_height:
            continue
        buttons.append({
            "slot": row * len(grid.xs) + column,
            "label": label,
        })
    occupied = {button["slot"] for button in buttons}
    for hidden in _hidden_page_buttons(
        getattr(group, "Name", ""), grid, _visible_names(group)
    ):
        if hidden["slot"] not in occupied:
            buttons.append(hidden)
            occupied.add(hidden["slot"])
    return sorted(buttons, key=lambda item: item["slot"])


def _hidden_page_buttons(page, grid, visible_names=()):
    """Reserve stored hidden cells, which TD Snap omits outside edit mode.

    Same-size layouts can differ with toolbar settings. Reserve their union:
    an uncertain hidden cell is never an invitation to overwrite vocabulary.
    """
    if not page:
        return []
    hidden = {}
    for path in _possible_pageset_paths(page, visible_names):
        for button in _hidden_buttons_in(path, page, grid):
            hidden.setdefault(button["slot"], button)
    return list(hidden.values())


def _hidden_buttons_in(path, page, grid):
    cols, rows = len(grid.xs), len(grid.ys)
    try:
        with closing(sqlite3.connect(sqlite_ro_uri(path), uri=True, timeout=2)) as conn:
            records = conn.execute(
                "SELECT b.Label, ep.GridPosition, ep.GridSpan, pl.PageLayoutSetting "
                "FROM Page p JOIN PageLayout pl ON pl.PageId = p.Id "
                "JOIN ElementPlacement ep ON ep.PageLayoutId = pl.Id "
                "JOIN ElementReference er ON er.Id = ep.ElementReferenceId "
                "JOIN Button b ON b.ElementReferenceId = er.Id "
                "WHERE p.Title = ? COLLATE NOCASE AND ep.Visible = 0", (page,),
            ).fetchall()
        hidden = []
        for label, position, span, setting in records:
            if tuple(int(n) for n in setting.split(",")[:2]) != (cols, rows):
                continue
            x, y = (int(n) for n in position.split(",")[:2])
            width, height = (int(n) for n in (span or "1,1").split(",")[:2])
            for row in range(max(0, y), min(rows, y + height)):
                for col in range(max(0, x), min(cols, x + width)):
                    hidden.append({"slot": row * cols + col,
                                   "label": label or "Hidden button", "hidden": True})
        return hidden
    except (OSError, sqlite3.Error, TypeError, ValueError) as exc:
        _db_fallback(exc)
        return []


def _accessible_labels(group):
    """Resolve TD Snap's spoken accessibility names to saved display labels."""
    title = (getattr(group, "Name", "") or "").strip()
    content = _stored_page_content(title, _visible_names(group)) if title else None
    labels = {}
    ambiguous = set()
    for entry in (content or {}).values():
        name = (entry["message"] or entry["label"]).strip().casefold()
        if name in labels:
            ambiguous.add(name)
        labels[name] = entry["label"]
    return {name: label for name, label in labels.items() if name not in ambiguous}


def _visible_names(group):
    """Accessibility names of the grid buttons *group* is showing right now.

    Deliberately unresolved: these are what TD Snap actually published, which
    is what identifies the page set they came from. Resolving them first would
    need the very page set this is used to find.
    """
    names = []
    try:
        children = group.GetChildren()
    except Exception:  # a group that repainted mid-read names nothing
        return ()
    for child in children:
        name = (getattr(child, "Name", "") or "").strip()
        if getattr(child, "ControlTypeName", None) == "ButtonControl" and name:
            names.append(name)
    return tuple(names)


def _named_page_buttons(group):
    """Return unique visible grid-button names in reading order."""
    buttons = []
    seen = set()
    labels = _accessible_labels(group)
    for child in group.GetChildren():
        rect = child.BoundingRectangle
        name = (child.Name or "").strip()
        name = labels.get(name.casefold(), name)
        if (
            child.ControlTypeName != "ButtonControl"
            or not name
            or len(name) > 80
            or rect.right <= rect.left
            or rect.bottom <= rect.top
            or name.casefold() in seen
        ):
            continue
        seen.add(name.casefold())
        buttons.append((rect.top, rect.left, name))
    return [name for _, _, name in sorted(buttons)]


# ---------------------------------------------------------------------------
# Prior content: what a button holds before a destructive edit
#
# Every operation before change and remove was additive, so a rollback could
# mean "undo until the page matches its pre-edit fingerprint" — the fingerprint
# carries each button's name and position, and only an add could move either.
# Rewriting a spoken message changes neither, so that same rollback would stop
# on its first check and report the page restored while the message stayed
# wrong. Destructive edits therefore capture prior *content* first, and refuse
# to run at all when that capture fails.
#
# The page set's own database is where this is readable. The alternative —
# opening TD Snap's button editor on every cell in turn before the edit starts
# — is slower, and would have to touch the very buttons it is trying to leave
# alone. It is also the only place the command sequence behind a button is
# visible: the accessibility tree shows a page-link button and a speaking
# button identically.

_SPEAK_COMMAND_TYPE = "3"


def _column(row, name, default=None):
    """Read an optional column, tolerating older page-set schema revisions."""
    return row[name] if name in row.keys() else default  # noqa: SIM118 - sqlite3.Row


def _command_kind(commands, command_flags, page_links):
    """Classify one stored button. Only ``'speak'`` may ever be rewritten."""
    if page_links or command_flags == templates.COMMAND_FLAGS_NAVIGATE:
        return "navigate"
    try:
        parsed = json.loads(commands or "")
    except (TypeError, ValueError, RecursionError):
        return "unknown"
    values = parsed.get("$values") if isinstance(parsed, dict) else None
    if not isinstance(values, list) or len(values) != 1 or not isinstance(values[0], dict):
        return "action"
    if str(values[0].get("$type")) != _SPEAK_COMMAND_TYPE:
        return "action"
    return "speak" if command_flags == templates.COMMAND_FLAGS_SPEAK else "action"


def _stored_page_content(page, visible_names=()):
    """Prior label, message, border, and command kind for the buttons on *page*.

    Keyed by casefolded display label. TD Snap's accessibility name uses the
    spoken message when present, so callers resolve it separately through
    ``_accessible_labels``. A repeated label is dropped rather than guessed
    at, keeping ambiguous buttons out of destructive editing.

    *visible_names* are the accessibility names the caller has just measured
    off the live page. They are what tells two page sets apart on a machine
    that has more than one — a TD Snap user per client is ordinary for an SLP,
    and page titles alone do not distinguish them, because every page set
    built from the same TD Snap template carries the same ones. Without them
    this returns ``None`` on such a machine, which locks every button out of
    editing and leaves every spoken name unresolved.

    Returns ``None`` when the page set or the page cannot be identified, which
    makes the caller refuse a destructive edit rather than run one it could
    not undo.
    """
    title = str(page or "").strip()
    path = _active_pageset_path(title, visible_names)
    if not path or not title:
        return None
    try:
        with closing(sqlite3.connect(
            sqlite_ro_uri(path), uri=True, timeout=2
        )) as conn:
            conn.row_factory = sqlite3.Row
            pages = conn.execute(
                "SELECT Id FROM Page WHERE PageType = 1 AND Title = ? COLLATE NOCASE",
                (title,),
            ).fetchall()
            if len(pages) != 1:
                return None
            rows = conn.execute(
                "SELECT button.*, commands.SerializedCommands AS SerializedCommands, "
                "(SELECT COUNT(*) FROM ButtonPageLink link "
                " WHERE link.ButtonId = button.Id) AS PageLinks "
                "FROM Button button "
                "JOIN ElementReference ref ON ref.Id = button.ElementReferenceId "
                "LEFT JOIN CommandSequence commands ON commands.ButtonId = button.Id "
                "WHERE ref.PageId = ?",
                (pages[0]["Id"],),
            ).fetchall()
    except (OSError, sqlite3.Error) as exc:
        _db_fallback(exc)
        return None

    content = {}
    ambiguous = set()
    for row in rows:
        label = (_column(row, "Label") or "").strip()
        if not label:
            continue
        key = label.casefold()
        if key in content:
            ambiguous.add(key)
            continue
        border = _column(row, "BorderColor")
        message = (_column(row, "Message") or "").strip()
        content[key] = {
            "label": label,
            "message": message or None,
            "border_color": border,
            "function": _function_for_border(border),
            "symbol": bool(
                _column(row, "LibrarySymbolId") or _column(row, "PageSetImageId")
            ),
            "kind": _command_kind(
                _column(row, "SerializedCommands"),
                _column(row, "CommandFlags"),
                _column(row, "PageLinks", 0),
            ),
        }
    for key in ambiguous:
        content.pop(key, None)
    return content


def _named_list(labels):
    """Quote and join button labels for a sentence, so a warning can name them.

    Labels are quoted because a bare one disappears into the prose around it:
    a button labelled *more please* reads as part of the sentence, not as the
    thing the sentence is about.
    """
    quoted = [f'"{label}"' for label in labels]
    if len(quoted) <= 1:
        return "".join(quoted)
    return f"{', '.join(quoted[:-1])} and {quoted[-1]}"


def _function_for_border(border_color):
    """Name the communicative function a stored border color stands for."""
    if border_color is None:
        return None
    stored = colors.hex_from_argb(border_color).casefold()
    for name, value in colors.FUNCTION_BORDER_COLORS.items():
        if value.casefold() == stored:
            return name
    return None


def _describe_buttons(page, buttons, visible_names=()):
    """Annotate visible buttons with what each holds and whether it is editable.

    A page whose stored content cannot be read still lists every button; they
    are simply all locked, so adding buttons keeps working exactly as before
    on a page set AAC Editor cannot fully identify.
    """
    content = _stored_page_content(
        page, visible_names or [button["label"] for button in buttons]
    )
    described = []
    for button in buttons:
        stored = (content or {}).get(button["label"].strip().casefold())
        kind = stored["kind"] if stored else "unreadable"
        described.append({
            **button,
            "message": stored["message"] if stored else None,
            "function": stored["function"] if stored else None,
            "symbol": stored["symbol"] if stored else False,
            "editable": kind == "speak" and not button.get("hidden"),
            "locked_reason": "Hidden in TD Snap — kept unchanged" if button.get("hidden")
            else None if kind == "speak" else LOCK_REASONS[kind],
        })
    return described, content is not None


def _first_empty(grid, rectangles):
    for y in grid.ys:
        for x in grid.xs:
            if not any(
                rect.left <= x <= rect.right and rect.top <= y <= rect.bottom
                for rect in rectangles
            ):
                return Cell(x, y, grid.cell_width, grid.cell_height)
    return None


def _cell_at(grid, slot):
    """Translate a zero-based preview slot into TD Snap grid coordinates."""
    try:
        slot = int(slot)
    except (TypeError, ValueError):
        return None
    total = len(grid.xs) * len(grid.ys)
    if slot < 0 or slot >= total:
        return None
    row, column = divmod(slot, len(grid.xs))
    return Cell(
        grid.xs[column], grid.ys[row], grid.cell_width, grid.cell_height
    )


def _anchored_grid(template, button, slot):
    """Place a known grid shape around the first button on a sparse page."""
    row, column = divmod(int(slot), len(template.xs))
    rect = button.BoundingRectangle
    center_x = (rect.left + rect.right) // 2
    center_y = (rect.top + rect.bottom) // 2
    x_step = statistics.median([
        right - left for left, right in zip(template.xs, template.xs[1:])
    ])
    y_step = statistics.median([
        bottom - top for top, bottom in zip(template.ys, template.ys[1:])
    ])
    first_x = center_x - column * x_step
    first_y = center_y - row * y_step
    return Grid(
        tuple(round(first_x + index * x_step) for index in range(len(template.xs))),
        tuple(round(first_y + index * y_step) for index in range(len(template.ys))),
        rect.right - rect.left,
        rect.bottom - rect.top,
    )


def _empty_cell(window, grid, allow_scroll=True):
    seen = set()
    while True:
        group = _page_group(window)
        fingerprint = _fingerprint(group)
        if fingerprint in seen:
            raise PagesetError("TD Snap's page grid looped without finding an empty cell.")
        seen.add(fingerprint)
        buttons = [
            child for child in group.GetChildren()
            if child.ControlTypeName == "ButtonControl"
        ]
        occupied = {button["slot"] for button in _page_layout(group, grid)}
        empty = next((_cell_at(grid, slot) for slot in range(len(grid.xs) * len(grid.ys))
                      if slot not in occupied), None)
        if empty:
            return empty
        if not allow_scroll:
            raise PagesetError("The new TD Snap page has no empty cells.")
        down = [
            button for button in buttons
            if not button.Name
            and (button.BoundingRectangle.top + button.BoundingRectangle.bottom) // 2
            >= max(grid.ys) - 8
        ]
        if not down:
            raise PagesetError("The parent page is full; no link button will fit.")
        before = fingerprint
        _activate(max(down, key=lambda c: c.BoundingRectangle.left))
        _wait_for(
            # Bound now, not on call: _wait_for consumes this within the same
            # iteration today, but binding keeps it correct if that changes.
            lambda before=before: _fingerprint(_page_group(window)) != before,
            "TD Snap did not move to the next grid screen.",
        )


def _editor_toggle(window, group):
    window_rect = window.BoundingRectangle
    group_rect = group.BoundingRectangle
    candidates = []
    for control, _ in _walk(window, 5):
        rect = control.BoundingRectangle
        if (
            control.ControlTypeName == "ButtonControl"
            and not control.AutomationId
            and 35 <= rect.right - rect.left <= 75
            and 35 <= rect.bottom - rect.top <= 75
            and rect.left <= window_rect.left + 140
            and abs((rect.top + rect.bottom) // 2 - group_rect.bottom) <= 65
        ):
            candidates.append(control)
    if not candidates:
        raise PagesetError("TD Snap's editing panel toggle could not be found.")
    return min(candidates, key=lambda c: c.BoundingRectangle.left)


def _collapse_editor(window):
    group = _page_group(window)
    window_rect = window.BoundingRectangle
    group_rect = group.BoundingRectangle
    if group_rect.bottom >= window_rect.bottom - 100:
        return
    old_bottom = group_rect.bottom
    _activate(_editor_toggle(window, group))
    _wait_for(
        lambda: _page_group(window).BoundingRectangle.bottom > old_bottom + 100,
        "TD Snap's editing panel did not collapse.",
    )


def _expand_editor(window):
    group = _page_group(window)
    window_rect = window.BoundingRectangle
    group_rect = group.BoundingRectangle
    if group_rect.bottom < window_rect.bottom - 100:
        return
    old_bottom = group_rect.bottom
    _activate(_editor_toggle(window, group))
    _wait_for(
        lambda: _page_group(window).BoundingRectangle.bottom < old_bottom - 100,
        "TD Snap's editing panel did not open.",
    )


def _exit_edit_mode(window):
    done = _find(window, automation_id=selectors.DONE_BUTTON, control_type="ButtonControl")
    if done:
        _activate(done)
        _wait_for(
            lambda: _find(window, automation_id=selectors.SETTINGS_BUTTON, control_type="ButtonControl"),
            "TD Snap did not leave edit mode.",
        )


def _enter_edit_mode(window):
    if _find(window, automation_id=selectors.DONE_BUTTON, control_type="ButtonControl"):
        return
    _activate(_find(window, automation_id=selectors.SETTINGS_BUTTON, control_type="ButtonControl"))
    _wait_for(
        lambda: _find(window, automation_id=selectors.DONE_BUTTON, control_type="ButtonControl"),
        "TD Snap did not enter edit mode.",
    )


def _open_page_button(window, button, page_name):
    """Open a page link using TD Snap's accessibility action."""
    before = _page_name(window)
    _activate(button)
    return _wait_for(
        lambda: (
            _page_name(window)
            if _page_name(window).casefold() != before.casefold() else None
        ),
        f"TD Snap did not open {page_name!r} after activating its button.",
        timeout=10,
    )


def _navigate_to_parent(window, parent):
    """Open *parent*. Callers check first that TD Snap is not in edit mode:
    pressing Done here would commit somebody's half-finished edit for them."""
    current = _page_name(window)
    if current.casefold() == parent.casefold():
        return parent
    route = _page_route(current, parent, _named_page_buttons(_page_group(window)))
    if not route:
        raise PagesetError(
            f"TD Snap has no page-link route from {current!r} to {parent!r}. "
            "Open that page in TD Snap and the live preview will follow it."
        )
    toolbar = _find(window, name="Tool Bar", control_type="GroupControl")
    for button_name, destination, from_toolbar in route:
        container = toolbar if from_toolbar else _page_group(window)
        button = _grid_button(
            container, button_name, resolved=_accessible_labels(container)
        )
        if button is None:
            raise PagesetError(
                f"TD Snap's route to {parent!r} uses {button_name!r}, but that "
                "button is not visible on the current grid."
            )
        if from_toolbar:
            _activate(button)
        else:
            _open_page_button(window, button, destination)
        _wait_for(
            lambda destination=destination: _page_name(window).casefold()
            == destination.casefold(),
            f"TD Snap did not open {destination!r} while navigating to {parent!r}.",
            timeout=10,
        )
    return parent


# ---------------------------------------------------------------------------
# Counting what an edit wrote (REL-002, roadmap B6)
#
# Rollback presses TD Snap's Undo. TD Snap's undo history is not limited to
# this app's edit, so pressing it more often than this edit wrote could undo
# somebody's earlier work. Every UI write below is counted here, and rollback
# never presses Undo more times than the count. Each action (add, change, move,
# remove) is counted by ``apply_page_edits`` as it starts, so a failure after
# that point is never mistaken for "nothing written"; the helpers count the
# further field writes an action makes (label, message, symbol, border). The
# assumption that one field write is one undo step is checked by session T3-1; if TD Snap records fewer,
# rollback stops early at the baseline; if it records more, rollback stops at
# the cap and reports the page as partly restored rather than guessing.

_WRITES = 0

# How long TD Snap is given to repaint before a read is trusted for a
# decision that cannot be taken back: "the edit failed, roll it back" or "the
# page is restored". REL-017: a read straight after a click can still show
# the previous state. The single-fault sweep (tests/test_live_sweep.py) found
# that a stale read could make a rollback report "restored" while the edit
# was still on the page. Session T3-1 measures the real repaint time.
SETTLE_SECONDS = 0.4


def _settled_verify(verify) -> None:
    """Run *verify*; if it fails, give TD Snap time to repaint and verify once
    more before treating the edit as failed."""
    try:
        verify()
    except PagesetError:
        time.sleep(SETTLE_SECONDS)
        verify()


def _reset_writes() -> None:
    global _WRITES
    _WRITES = 0


def _note_write(kind: str) -> None:
    global _WRITES
    _WRITES += 1
    oplog.count(kind)


def _writes() -> int:
    return _WRITES


# ---------------------------------------------------------------------------
# Dirty state (REL-002, roadmap B5)
#
# UWP's ContentDialog exposes its buttons with these automation IDs, which is
# how TD Snap's own prompts appear to UI Automation. Their presence means a
# dialog is open, and keys or clicks would go to it.
# CloseButton is left out on purpose: a control with that ID is common outside
# dialogs, and a false "dialog open" would refuse every edit.
_DIALOG_BUTTON_IDS = (selectors.DIALOG_PRIMARY, selectors.DIALOG_SECONDARY)


def _in_edit_mode(window) -> bool:
    return _find(window, automation_id=selectors.DONE_BUTTON, control_type="ButtonControl") is not None


def _open_dialog(window):
    """A button of an open TD Snap dialog, or None when no dialog is open."""
    for control, _ in _walk(window, 12):
        if (control.AutomationId or "") in _DIALOG_BUTTON_IDS \
                and control.ControlTypeName == "ButtonControl":
            rect = control.BoundingRectangle
            if rect.right > rect.left and rect.bottom > rect.top:
                return control
    return None


def _require_clean_state(window) -> None:
    """Refuse, before anything is pressed, to start inside somebody else's work.

    An edit used to start on top of an edit session the user had open in TD
    Snap: navigation pressed Done for them, committing whatever they had
    half-made, and a rollback could then undo their changes along with ours.
    It also refuses when TD Snap runs elevated and this app does not
    (REL-023): Windows would drop every input silently.
    """
    uia.require_not_more_elevated(window, "TD Snap")
    if _open_dialog(window) is not None:
        raise PagesetError(
            "TD Snap has a message or dialog open. Answer or close it in TD Snap, "
            "check the page, then try again. Nothing was changed.",
            code="DIALOG_OPEN",
        )
    if _in_edit_mode(window):
        raise PagesetError(
            "TD Snap is already in edit mode. Finish or cancel that edit in TD Snap "
            "(press Done), check the page, then try again. Nothing was changed.",
            code="EDIT_MODE_BUSY",
        )


def _window_dpi(window):
    if sys.platform != "win32":
        return 96
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    getter = getattr(user32, "GetDpiForWindow", None)
    handle = getattr(window, "NativeWindowHandle", 0)
    if not getter or not handle:
        return 96
    getter.argtypes = [wintypes.HWND]
    getter.restype = wintypes.UINT
    return getter(handle) or 96


def _client_origin(window):
    if sys.platform != "win32" or not getattr(window, "NativeWindowHandle", 0):
        return None
    point = wintypes.POINT()
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    if not user32.ClientToScreen(window.NativeWindowHandle, ctypes.byref(point)):
        return None
    return point.x, point.y


def _physical_point(window, x, y):
    """Map TD Snap's client-relative logical grid point to screen pixels."""
    origin = _client_origin(window)
    if origin is None:
        return round(x), round(y)
    scale = _window_dpi(window) / 96
    return (
        round(origin[0] + (x - origin[0]) * scale),
        round(origin[1] + (y - origin[1]) * scale),
    )


def _click_empty_icon(auto, window, cell, x_offset, y_offset, expected_text):
    before = _fingerprint(_page_group(window))
    x, y = _physical_point(
        window,
        cell.x + cell.width * x_offset,
        cell.y + cell.height * y_offset,
    )
    _require_foreground(window)
    auto.Click(x, y, waitTime=0.2)
    try:
        return _wait_for(
            lambda: _find_text(window, expected_text),
            f"TD Snap did not show {expected_text!r}.",
            timeout=2,
        )
    except PagesetError as exc:
        # If the click did change the page, the caller's rollback puts it back
        # and checks the result. An Undo from here was checked by nobody.
        if _fingerprint(_page_group(window)) == before:
            _require_foreground(window)
            auto.SendKeys("{Esc}", waitTime=0.1)
        raise PagesetError(
            "TD Snap's empty-cell action could not be selected."
        ) from exc


def _set_value(control, value):
    candidates = [control] + [
        child for child, _ in _walk(control, 3)
        if child is not control and child.ControlTypeName == "EditControl"
    ]
    for candidate in candidates:
        pattern = candidate.GetValuePattern()
        if pattern:
            pattern.SetValue(value)
            return
    raise PagesetError("TD Snap's text field is not editable through accessibility.")


def _value(control):
    getter = getattr(control, "GetValuePattern", None)
    pattern = getter() if getter else None
    return pattern.Value if pattern else None


def _control_slot(grid, control):
    rect = control.BoundingRectangle
    center_x = (rect.left + rect.right) // 2
    center_y = (rect.top + rect.bottom) // 2
    column = min(range(len(grid.xs)), key=lambda index: abs(grid.xs[index] - center_x))
    row = min(range(len(grid.ys)), key=lambda index: abs(grid.ys[index] - center_y))
    if (
        abs(grid.xs[column] - center_x) > grid.cell_width
        or abs(grid.ys[row] - center_y) > grid.cell_height
    ):
        return None
    return row * len(grid.xs) + column


def _named_slots(window):
    """Map every named grid button to its slot, re-measuring the live grid."""
    group = _page_group(window)
    grid = _grid(group)
    return {
        _control_slot(grid, control): control
        for control in group.GetChildren()
        if control.ControlTypeName == "ButtonControl"
        and (control.Name or "").strip()
    }


def _spoken_message(window, control):
    """Read one button's spoken message out of TD Snap's own editor."""
    _open_button_editor(window, control)
    message_box = _find(window, automation_id=selectors.MESSAGE_BOX, control_type="EditControl")
    value = None if message_box is None else _value(message_box)
    _collapse_editor(window)
    return message_box is not None, value


def _open_button_editor(window, control):
    # Clicking an already-selected button deselects it. Check the resulting
    # editor and select again when necessary before reading either field.
    for _ in range(2):
        _collapse_editor(window)
        rect = control.BoundingRectangle
        x, y = _physical_point(window, (rect.left + rect.right) / 2,
                               (rect.top + rect.bottom) / 2)
        _require_foreground(window)
        _automation().Click(x, y, waitTime=0.2)
        _expand_editor(window)
        if any(c.ControlTypeName == "EditControl" and c.AutomationId == selectors.LABEL_TEXT_BOX
               and c.IsEnabled for c, _ in _walk(window, 12)):
            return
    raise PagesetError("TD Snap did not expose the selected button's label field.")


def _has_label(window, control, label):
    if control is None:
        return False
    if (control.Name or "").strip() == label:
        return True
    # A custom message replaces Name, but the button editor still exposes
    # the actual label. Read it live rather than trusting unsaved disk data.
    # REL-017: straight after the click the editor can still show the
    # previously selected button, so the label is given a moment to arrive
    # before it is judged wrong.
    _open_button_editor(window, control)
    try:
        return _wait_for(
            lambda: _filled_label_field(window, label) is not None,
            "label not shown", timeout=1.0, min_polls=2,
        )
    except PagesetError:
        return False
    finally:
        _collapse_editor(window)


def _verify_page_state(window, expected=(), removed=(), untouched=None):
    """Verify every reviewed cell, and that nothing else on the page moved.

    *expected* is the ``{slot, label, message}`` each added or changed button
    must now carry, *removed* the slots that must now be empty, and
    *untouched* the label every other cell held before the edit and must
    still hold. That last check is what makes a destructive edit reviewable:
    "these three cells changed" is only a promise if the other cells are
    checked too.
    """
    _collapse_editor(window)
    by_slot = _named_slots(window)
    for item in expected:
        control = by_slot.get(item["slot"])
        if not _has_label(window, control, item["label"]):
            raise PagesetError(
                f"TD Snap did not verify {item['label']!r} in its reviewed cell."
            )
        # `None` means "no message was requested"; "" means "clear it and go
        # back to speaking the label", which is a real request and is checked
        # like any other.
        if item["message"] is not None:
            found, value = _spoken_message(window, control)
            if not found or (value or "") != item["message"]:
                raise PagesetError(
                    f"TD Snap did not verify the spoken message for {item['label']!r}."
                )
    for slot in removed:
        control = by_slot.get(slot)
        if control is not None:
            # Name the button the way the review named it. TD Snap publishes a
            # button's spoken message as its accessibility name, so this used
            # to quote a phrase the user never typed as a label. Resolving
            # costs a read of the page set, so it happens only here, on the
            # way to raising — and never at the cost of the error itself: a
            # control tree repainting mid-failure must not replace "the
            # removal did not happen" with whatever went missing.
            name = (control.Name or "").strip()
            label = name
            with suppress(Exception):
                label = _accessible_labels(_page_group(window)).get(
                    name.casefold(), name
                )
            raise PagesetError(
                f"TD Snap did not verify the removal of "
                f"{label!r}; it is still on the page."
            )
    for slot, label in (untouched or {}).items():
        control = by_slot.get(slot)
        if not _has_label(window, control, label):
            raise PagesetError(
                f"TD Snap changed {label!r}, which this edit was not meant to touch. "
                "Inspect the page before making another edit."
            )


def _content_restored(window, content):
    """True when every touched cell holds the content it held before the edit.

    False means a difference was read. Not being able to read is raised
    instead: checking a cell opens its editor, which fails when another window
    comes to the front, and treating that as "not restored yet" pressed Undo
    into the person's own earlier work.
    """
    if not content:
        return True
    by_slot = _named_slots(window)
    for slot, prior in content.items():
        control = by_slot.get(slot)
        if not _has_label(window, control, prior["label"]):
            return False
        found, value = _spoken_message(window, control)
        if not found:
            raise PagesetError(
                f"TD Snap did not show the spoken message of {prior['label']!r}."
            )
        if (value or None) != prior["message"]:
            return False
    return True


def _restore_page_state(window, baseline, content=None, maximum=0):
    """Undo until the page matches its reviewed shape *and* its prior content.

    Shape alone was a complete check while every operation was additive (see
    the prior-content section above for why it stopped being one). *content*
    maps a slot to the ``{label, message}`` it held before the edit and is
    read back through TD Snap's own editor rather than the page-set file, so
    a restoration is confirmed against what TD Snap is showing right now.
    Returns how many times Undo was pressed.
    """
    _enter_edit_mode(window)

    def read():
        _collapse_editor(window)
        return (
            _fingerprint(_page_group(window)) == baseline
            and _content_restored(window, content)
        )

    # Never more Undo presses than this edit wrote (see "Counting what an edit
    # wrote"), and never one that was not decided by a difference somebody
    # read. A page that is only repainting is given one more chance.
    def restored():
        try:
            return read()
        except PagesetError:
            time.sleep(SETTLE_SECONDS)
        try:
            return read()
        except PagesetError as exc:
            raise PagesetError(
                "AAC Editor could not read the page while putting it back, so it "
                "stopped. Check this page in TD Snap before doing anything else.",
                code=errors.code_of(exc), outcome=errors.UNKNOWN, page_touched=True,
            ) from exc

    def confirmed():
        # "Restored" is trusted only if it still holds after a repaint.
        if not restored():
            return False
        time.sleep(SETTLE_SECONDS)
        return restored()

    presses = 0
    while not confirmed():
        if presses >= maximum:
            break
        undo = _find(window, automation_id=selectors.UNDO_BUTTON, control_type="ButtonControl")
        if undo is None or not getattr(undo, "IsEnabled", False):
            break
        before = _fingerprint(_page_group(window))
        _activate(undo)
        presses += 1
        oplog.note_undo()
        _settle_after_undo(window, before)
    else:
        return presses
    if not confirmed():
        raise PagesetError(
            "TD Snap could not verify restoration of the reviewed page. "
            "Inspect the page before making another edit.",
            code="ROLLBACK_INCOMPLETE", outcome=errors.PARTIAL, page_touched=True,
        )
    return presses


def _settle_after_undo(window, before) -> None:
    """Wait for TD Snap to repaint after an Undo instead of a fixed 0.12 s.

    An Undo of a label or message change may not change the page's shape, so
    "nothing changed within the wait" is allowed; what this removes is the
    old fixed sleep that read a page TD Snap had not finished repainting and
    pressed Undo again because of it (REL-002).
    """
    with suppress(PagesetError):
        _wait_for(
            lambda: _fingerprint(_page_group(window)) != before,
            "TD Snap did not repaint after Undo.",
            timeout=1.5,
        )
    time.sleep(0.05)


def _restore_page_fingerprint(window, baseline, maximum):
    """Undo an additive edit, where prior shape is the whole of prior state."""
    return _restore_page_state(window, baseline, None, maximum)


def _rollback_new_page(auto, window, parent, parent_baseline, page_baseline, maximum):
    """Restore both a provisional child page and its parent link.

    *maximum* covers the two together: it is what the whole edit wrote.
    """
    with suppress(AttributeError, OSError):
        _require_foreground(window)
        auto.SendKeys("{Esc}", waitTime=0.05)
    current = _page_name(window)
    if current.casefold() != parent.casefold():
        if page_baseline is not None:
            maximum -= _restore_page_fingerprint(window, page_baseline, maximum)
        _exit_edit_mode(window)
        back = _find(window, automation_id=selectors.BACK_BUTTON, control_type="ButtonControl")
        if back is None:
            raise PagesetError(
                "TD Snap could not return to the parent while restoring the new page. "
                "Inspect the page set before making another edit."
            )
        _activate(back)
        _wait_for(
            lambda: _page_name(window).casefold() == parent.casefold(),
            "TD Snap could not return to the parent while restoring the new page.",
            timeout=10,
        )
    _restore_page_fingerprint(window, parent_baseline, maximum)


def _finish_page_link(window, title, parent):
    """Give the parent's link a symbol and open the new page again.

    Returns ``(symbol_source, warning)``. The page and its buttons are already
    verified, so nothing here is a reason to take them back.
    """
    symbol = None
    try:
        back = _find(window, automation_id=selectors.BACK_BUTTON, control_type="ButtonControl")
        if back is None:
            raise PagesetError("TD Snap's Back button was unavailable.")
        _activate(back)
        _wait_for(
            lambda: _page_name(window).casefold() == parent.casefold(),
            "TD Snap did not return to the parent page.",
        )

        def link():
            found = _find(_page_group(window), name=title, control_type="ButtonControl")
            if found is None:
                raise PagesetError("The new page's link was not visible.")
            return found

        link()
        try:
            _enter_edit_mode(window)
            _activate(link())
            _expand_editor(window)
            symbol = _choose_symbol(window, title)
        except PagesetError:
            oplog.fallback("EXTRA_SKIPPED")
        finally:
            _exit_edit_mode(window)
        _open_page_button(window, link(), title)
    except Exception:
        warning = PagesetError(
            f"The page {title!r} was created and checked, but AAC Editor could not open "
            f"it again from {parent!r}. Check the link on that page in TD Snap."
        )
        _leave_edit_mode_after(window, warning)
        return symbol, str(warning)
    return symbol, None


def _create_page_link(auto, window, title, cell):
    parent_page = _page_name(window)
    choice = _click_empty_icon(
        auto, window, cell,
        float(os.environ.get("TDSNAP_LINK_ICON_X", "0.39")),
        float(os.environ.get("TDSNAP_LINK_ICON_Y", "-0.33")),
        "Link to new page",
    )
    _activate(choice)
    create = _wait_for(
        lambda: _find(window, name="Create", control_type="ButtonControl"),
        "TD Snap did not open the New Page dialog.",
    )
    edits = [
        control for control, _ in _walk(window)
        if control.ControlTypeName == "EditControl"
        and control.BoundingRectangle.right > control.BoundingRectangle.left
    ]
    if not edits:
        raise PagesetError("TD Snap's New Page name field was not found.")
    named = [e for e in edits if "name" in (e.Name + e.AutomationId).casefold()]
    _set_value((named or edits)[0], title)
    _activate(create)
    _wait_for(
        lambda: (
            True if _page_name(window).casefold() != parent_page.casefold() else
            _find(_page_group(window), name=title, control_type="ButtonControl")
        ),
        "TD Snap did not create the new page link.",
        timeout=10,
    )
    if _page_name(window).casefold() == parent_page.casefold():
        _exit_edit_mode(window)
        link = _find(_page_group(window), name=title, control_type="ButtonControl")
        _open_page_button(window, link, title)
        _enter_edit_mode(window)
    _wait_for(
        lambda: _page_name(window).casefold() != parent_page.casefold(),
        "TD Snap did not open the newly created page.",
        timeout=10,
    )


def _search_results(window, web=False):
    result_type = "MyTdxWebImage" if web else "SymbolLibrarySearchResult"
    return [
        control for control, _ in _walk(window, 8)
        if control.ControlTypeName == "ListItemControl"
        and result_type in (control.Name or "")
        and control.BoundingRectangle.right > control.BoundingRectangle.left
    ]


def _choose_symbol(window, label):
    """Choose the first relevant TD Snap symbol, falling back to web search.

    Returns which library the symbol came from — ``'library'`` for TD Snap's
    own symbol set, ``'web'`` for its web-image fallback — or ``None`` when
    nothing matched. Naming the source per button is the difference between
    "some symbols are missing" and "*Snacks* and *outside* were added without
    one, and *thirsty* used a web image": the first is a shrug, the second
    tells a clinician exactly which buttons to look at.

    *label* is the search text, which is the button's label unless the user
    gave the button its own symbol search words.
    """
    try:
        content = _find(window, name="Content", control_type="ListItemControl")
        if content:
            _require_foreground(window)
            content.Click(simulateMove=False)
        opener = _find(
            window, automation_id=selectors.SYMBOL_SEARCH_BUTTON,
            control_type="ButtonControl",
        )
        _activate(opener)
        search = _wait_for(
            lambda: next((
                control for control, _ in _walk(window, 8)
                if control.ControlTypeName == "EditControl"
                and control.BoundingRectangle.right > control.BoundingRectangle.left
                and "search" in (control.Name or "").casefold()
            ), None),
            "TD Snap did not open symbol search.",
        )
        _set_value(search, label)
        query = _find(window, automation_id=selectors.SYMBOL_QUERY_BUTTON, control_type="ButtonControl")
        _activate(query)
        source = "library"
        try:
            results = _wait_for(
                lambda: _search_results(window),
                "No built-in symbols matched.", timeout=4,
            )
        except PagesetError:
            web = _find(window, name="Web", control_type="ListItemControl")
            if web:
                _activate(web)
                _activate(query)
            results = _wait_for(
                lambda: _search_results(window, web=True),
                "No symbol or web image matched.", timeout=6,
            )
            source = "web"
        _activate(results[0])
        done = _find(window, automation_id=selectors.DIALOG_PRIMARY, control_type="ButtonControl")
        _activate(done)
        _wait_for(
            lambda: _find(window, automation_id=selectors.DIALOG_PRIMARY,
                          control_type="ButtonControl") is None,
            "TD Snap did not close symbol search.", timeout=60,
        )
        return source
    except PagesetError:
        cancel = _find(
            window, automation_id=selectors.DIALOG_SECONDARY, control_type="ButtonControl"
        )
        if cancel:
            _activate(cancel)
        return None


def _closest_color_item(window, border_color):
    target = border_color & 0xFFFFFF
    target_rgb = ((target >> 16) & 255, (target >> 8) & 255, target & 255)
    choices = []
    for control, _ in _walk(window, 12):
        name = (control.Name or "").strip()
        if control.ControlTypeName != "ListItemControl" or not name.startswith("argb: #"):
            continue
        try:
            rgb = int(name[-6:], 16)
        except ValueError:
            continue
        channels = ((rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255)
        distance = sum((a - b) ** 2 for a, b in zip(target_rgb, channels))
        choices.append((distance, control))
    return min(choices, key=lambda choice: choice[0])[1] if choices else None


def _apply_border(window, border_color):
    """Apply the nearest TD Snap palette color and a medium topic border."""
    if border_color is None:
        return False
    try:
        style = _find(window, name="Style", control_type="ListItemControl")
        _require_foreground(window)
        style.Click(simulateMove=False)
        border_heading = _wait_for(
            lambda: _find(window, name="Button Border", control_type="TextControl"),
            "TD Snap did not open button style.",
        )
        color_labels = [
            control for control, _ in _walk(window, 9)
            if control.ControlTypeName == "TextControl"
            and control.Name == "Color"
            and control.BoundingRectangle.top > border_heading.BoundingRectangle.top
        ]
        color_row = min(color_labels, key=lambda c: c.BoundingRectangle.top)
        _activate(color_row.GetParentControl())
        choice = _wait_for(
            lambda: _closest_color_item(window, border_color),
            "TD Snap's border colors were unavailable.",
        )
        scroll = getattr(choice, "GetScrollItemPattern", lambda: None)()
        if scroll:
            scroll.ScrollIntoView()
        _activate(choice)
        if _find(window, name="Border Color", control_type="TextControl"):
            _activate(_find(window, automation_id=selectors.PART_BACK_BUTTON,
                            control_type="ButtonControl"))

        thickness = _find(window, name="Thickness", control_type="TextControl")
        _activate(thickness.GetParentControl())
        medium = _wait_for(
            lambda: _find(window, automation_id=selectors.MEDIUM_ITEM,
                          control_type="ListItemControl"),
            "TD Snap's border thickness choices were unavailable.",
        )
        _activate(medium)
        if _find(window, name="Border Thickness", control_type="TextControl"):
            _activate(_find(window, automation_id=selectors.PART_BACK_BUTTON,
                            control_type="ButtonControl"))
        return True
    except (PagesetError, AttributeError):
        back = _find(window, automation_id=selectors.PART_BACK_BUTTON,
                     control_type="ButtonControl")
        if back:
            _activate(back)
        return False


def _empty_label_field(window):
    """The button-editor label box when it is open and not yet filled.

    Clicking an empty cell either creates a new button (truly-empty grid) or
    selects a pre-placed blank button (template pages fill every cell with a
    blank placeholder). Both open TD Snap's label field *empty*. Requiring the
    field to be empty also skips the field still showing the previous button's
    label between adds, so we never relabel the button we just made.
    """
    for control, _ in _walk(window, 12):
        if (
            control.ControlTypeName == "EditControl"
            and control.AutomationId == selectors.LABEL_TEXT_BOX
            and control.IsEnabled
        ):
            getter = getattr(control, "GetValuePattern", None)
            pattern = getter() if getter else None
            if pattern is None or not (pattern.Value or "").strip():
                return control
    return None


def _filled_label_field(window, expected):
    """The button-editor label box when it already holds *expected*.

    This is how a change or a removal proves it is acting on the button it
    reviewed. Clicking a cell selects whatever is actually there, and the
    button fingerprint is unchanged by a mere selection, so the field's own
    value is the only evidence available that the right cell opened — the
    same reasoning as ``_empty_label_field``, from the other direction.
    """
    wanted = expected.strip().casefold()
    for control, _ in _walk(window, 12):
        if (
            control.ControlTypeName == "EditControl"
            and control.AutomationId == selectors.LABEL_TEXT_BOX
            and control.IsEnabled
            and (_value(control) or "").strip().casefold() == wanted
        ):
            return control
    return None


def _select_button(auto, window, cell, label):
    """Open TD Snap's button editor on the existing button in *cell*."""
    x, y = _physical_point(window, cell.x, cell.y)
    _require_foreground(window)
    auto.Click(x, y, waitTime=0.2)
    return _wait_for(
        lambda: _filled_label_field(window, label),
        f"TD Snap did not open its button editor on {label!r}.",
        timeout=6,
    )


def _change_button(auto, window, cell, current, label=None, message=None):
    """Rewrite the label and/or spoken message of one existing button.

    ``label``/``message`` of ``None`` mean "leave this as it is"; an empty
    message means "go back to speaking the label".
    """
    field = _select_button(auto, window, cell, current)
    if label and label != current:
        _set_value(field, label)
        _wait_for(
            lambda: _filled_label_field(window, label),
            f"TD Snap did not save the new label {label!r}.",
        )
    if message is None:
        return
    name = label or current
    _expand_editor(window)
    message_box = _find(window, automation_id=selectors.MESSAGE_BOX, control_type="EditControl")
    if message_box is None:
        raise PagesetError(f"TD Snap did not expose the spoken-message field for {name!r}.")
    _note_write("change")
    _set_value(message_box, message)
    _wait_for(
        lambda: (_value(message_box) or "") == message,
        f"TD Snap did not save the spoken message for {name!r}.",
    )
    _collapse_editor(window)


# TD Snap's editing panel is the surface most likely to be renamed by a product
# update, so the delete action is discovered rather than pinned to one id: by
# automation id first, then by the names the action is known to carry. A wrong
# guess must never silently do nothing, so failing to find it refuses the
# removal by name instead of continuing — the same line this project holds for
# Grid 3, where a feature stops at whatever the app does not expose.
_DELETE_AUTOMATION_IDS = ("DeleteButton", "DeleteElementButton", "RemoveButton")
_DELETE_NAMES = {"delete", "delete button", "remove", "remove button", "delete cell"}
_ACTIONABLE = {"ButtonControl", "ListItemControl", "MenuItemControl"}


def _delete_action(window):
    """TD Snap's delete-the-selected-button control, however it exposes it."""
    controls = [control for control, _ in _walk(window, 12) if control.IsEnabled]
    for control in controls:
        if (control.AutomationId or "") in _DELETE_AUTOMATION_IDS:
            return control
    for control in controls:
        rect = control.BoundingRectangle
        if (
            control.ControlTypeName in _ACTIONABLE
            and (control.Name or "").strip().casefold() in _DELETE_NAMES
            and rect.right > rect.left
            and rect.bottom > rect.top
        ):
            return control
    return None


def _removal_settled(window, label, message=None):
    """"gone" once the button has left the page, "dialog" once TD Snap is
    asking a question, else None. One condition, polled as one (REL-004)."""
    if _grid_button(_page_group(window), label, message) is None:
        return "gone"
    if _open_dialog(window) is not None:
        return "dialog"
    return None


def _confirm_removal(window, label, message=None):
    """Answer TD Snap's confirmation prompt, if it shows one, then wait for the
    button to go.

    REL-004: this used to look once for "still on the page" and, if so,
    activate the first enabled control named Delete, Remove, Yes or OK. When
    TD Snap had simply not repainted yet, that could be the editor's own
    delete button, deleting whatever was selected next; and a dialog that
    appeared late was left open for the next step to click into.

    Now it waits for one combined condition, "the button is gone" or "a
    dialog is open", and only ever activates a control that belongs to a
    dialog (UWP ContentDialog's PrimaryButton).
    """
    state = _wait_for(
        lambda: _removal_settled(window, label, message),
        f"TD Snap did not remove the {label!r} button.",
    )
    if state == "gone":
        return
    confirm = _find(window, automation_id=selectors.DIALOG_PRIMARY, control_type="ButtonControl")
    if confirm is None:
        raise PagesetError(
            f"TD Snap asked a question while removing {label!r} that AAC Editor does "
            "not recognise, so it pressed nothing. Answer it in TD Snap and check the page.",
            code="DIALOG_OPEN", outcome=errors.UNKNOWN, page_touched=True,
        )
    _activate(confirm)
    _wait_for(
        lambda: _grid_button(_page_group(window), label, message) is None,
        f"TD Snap did not remove the {label!r} button.",
    )


def _remove_button(auto, window, cell, label, message=None):
    """Delete one existing button through TD Snap's own editing controls."""
    _select_button(auto, window, cell, label)
    _expand_editor(window)
    action = _delete_action(window)
    if action is None:
        raise PagesetError(
            f"TD Snap did not expose a way to delete {label!r} through its "
            "accessibility controls, so the button was left alone."
        )
    _activate(action)
    _confirm_removal(window, label, message)


# TD Snap's accessibility tree exposes no "put this button in that cell"
# command; the only move its editing panel offers is the drag a person would
# do. So a move is a real drag between two measured cell centers, and it is
# only ever aimed at a cell that is **empty**. What TD Snap does when a button
# is dropped onto an occupied one — swap, replace, refuse — is not something
# this project is willing to guess at on somebody's vocabulary, so swapping is
# built out of the empty-cell primitive instead (see ``_move_order``).


def _move_order(moves, occupied, capacity):
    """Sequence the drags that realise *moves* without ever dropping onto a
    button.

    *moves* is ``[{slot, to, label}]``, *occupied* the slots holding a button
    when the moves are about to run (after removals), and *capacity* the number
    of cells on the page. Returns ``[(from_slot, to_slot, label)]`` in
    execution order — the label travels with the drag because it is what the
    drag verifies itself against, and a parked button is dragged twice under
    the same label.

    A straight move into an empty cell is one drag. Two buttons trading places
    have no empty cell between them, so one of them is parked in a spare cell
    first and collected afterwards — three drags, each of them the one move
    TD Snap is known to perform. That needs a spare cell, and a page with none
    says so rather than attempting a drop this module cannot predict.
    """
    pending = {move["slot"]: (move["to"], move["label"]) for move in moves}
    filled = set(occupied)
    steps = []
    while pending:
        ready = sorted(
            source for source, (target, _) in pending.items() if target not in filled
        )
        if ready:
            for source in ready:
                target, label = pending.pop(source)
                steps.append((source, target, label))
                filled.discard(source)
                filled.add(target)
            continue
        # Every remaining move wants a cell that is still occupied, so what is
        # left is one or more closed cycles (A→B→A, or longer). Park the first
        # button of one cycle in a spare cell, which frees the cell the rest of
        # that cycle is waiting on.
        waiting = {target for target, _ in pending.values()}
        spare = next(
            (
                slot for slot in range(capacity)
                if slot not in filled and slot not in waiting
            ),
            None,
        )
        if spare is None:
            raise PagesetError(
                "This page has no empty cell to move a button through, so its "
                "buttons can't trade places. Free one cell on the page, or move "
                "the buttons one at a time."
            )
        source = min(pending)
        target, label = pending.pop(source)
        steps.append((source, spare, label))
        filled.discard(source)
        filled.add(spare)
        pending[spare] = (target, label)
    return steps


def _moved_into(window, slot, label, vacated):
    """True once *label* is the button in *slot* and *vacated* no longer holds it."""
    by_slot = _named_slots(window)
    control = by_slot.get(slot)
    if not _has_label(window, control, label):
        return False
    left = by_slot.get(vacated)
    return left is None or not _has_label(window, left, label)


def _move_button(auto, window, grid, source_slot, target_slot, label):
    """Drag the existing button *label* from *source_slot* into empty *target_slot*."""
    drag = getattr(auto, "DragDrop", None)
    source = _cell_at(grid, source_slot)
    target = _cell_at(grid, target_slot)
    if drag is None or source is None or target is None:
        raise PagesetError(
            f"TD Snap did not expose a way to move {label!r} to the cell you "
            "chose, so the button was left where it is."
        )
    x1, y1 = _physical_point(window, source.x, source.y)
    x2, y2 = _physical_point(window, target.x, target.y)
    _require_foreground(window)
    drag(x1, y1, x2, y2, moveSpeed=0.5, waitTime=0.3)
    _wait_for(
        lambda: _moved_into(window, target_slot, label, source_slot),
        f"TD Snap did not move the {label!r} button to the cell you chose.",
    )


def _add_button(auto, window, cell, label, message=None,
                border_color=None, use_symbol=False, symbol_query=None):
    x, y = _physical_point(
        window,
        cell.x + cell.width * float(os.environ.get("TDSNAP_ADD_ICON_X", "0")),
        cell.y + cell.height * float(os.environ.get("TDSNAP_ADD_ICON_Y", "0")),
    )
    _require_foreground(window)
    auto.Click(x, y, waitTime=0.2)
    # An empty label field appearing — not a change in the button
    # fingerprint — is the signal the cell is ready. Clicking a blank
    # placeholder button on a template page opens the editor without adding
    # a button, so the old fingerprint check wrongly reported failure and
    # left the cell blank.
    textbox = _wait_for(
        lambda: _empty_label_field(window),
        "TD Snap did not open a button in the empty cell.",
        timeout=6,
    )
    _note_write("add")
    _set_value(textbox, label)
    _wait_for(
        lambda: _find(_page_group(window), name=label, control_type="ButtonControl"),
        f"TD Snap did not save the {label!r} button.",
    )
    symbol_source = None
    border_applied = border_color is None
    if message:
        _expand_editor(window)
        message_box = _find(
            window, automation_id=selectors.MESSAGE_BOX, control_type="EditControl"
        )
        if message_box is None:
            raise PagesetError(
                f"TD Snap did not expose the spoken-message field for {label!r}."
            )
        _note_write("add")
        _set_value(message_box, message)
        _wait_for(
            lambda: _value(message_box) == message,
            f"TD Snap did not save the spoken message for {label!r}.",
        )
    if border_color is not None or use_symbol:
        try:
            _expand_editor(window)
            if use_symbol:
                _note_write("symbol")
                symbol_source = _choose_symbol(window, symbol_query or label)
            if border_color is not None:
                _note_write("border")
            border_applied = _apply_border(window, border_color)
        except PagesetError:
            # Symbols and borders are extras: the edit goes on without
            # them and reports them unverified (verified_with_gaps).
            oplog.fallback("EXTRA_SKIPPED")
    return {
        "symbol": symbol_source is not None,
        "symbol_source": symbol_source,
        "border": border_applied,
    }


_PACKAGE_VERSION = re.compile(r"TobiiDynavox\.Snap_(\d+(?:\.\d+){1,3})_", re.IGNORECASE)


def tdsnap_version(window):
    """TD Snap's package version, read from its install folder name
    (WindowsApps\\TobiiDynavox.Snap_<version>_...), or None (roadmap C10)."""
    path = uia.process_image_path(getattr(window, "ProcessId", 0)) or ""
    match = _PACKAGE_VERSION.search(path)
    return match.group(1) if match else None


def _version_facts(window) -> dict:
    version = None
    with suppress(Exception):
        version = tdsnap_version(window)
    facts = {"version": version}
    with suppress(Exception):
        op = oplog.current()
        if op is not None and version:
            op.extra["version"] = version
    if version and version not in selectors.TESTED_TDSNAP_VERSIONS:
        facts["compatibility_warning"] = (
            f"TD Snap {version} has not been tested with AAC Editor on real hardware yet. "
            "Edits are checked and refused when anything looks unexpected, but take a "
            "backup in TD Snap before editing a client's page set."
        )
    return facts


def status(include_pages=True):
    result = {
        "available": sys.platform == "win32",
        "running": False,
        "unlocked": _desktop_unlocked(),
        "page": None,
        "grid": None,
    }
    if not result["available"]:
        return result
    try:
        auto = _automation()
        window = _window(auto)
        group = _page_group(window)
        grid = _grid(group)
    except PagesetError as exc:
        result["error"] = str(exc)
        return result
    result.update(
        running=True,
        page=_page_name(window, group),
        grid={"cols": len(grid.xs), "rows": len(grid.ys)},
        **_version_facts(window),
    )
    if include_pages:
        pages = _active_pageset_pages(result["page"], _named_page_buttons(group))
        if not pages:
            detected = _named_page_buttons(group) if group.Name == DEFAULT_PARENT else []
            pages = [DEFAULT_PARENT, *detected]
        result["pages"] = list(dict.fromkeys([result["page"], *pages]))
    return result


def vocabulary(visible_page=None, visible_labels=()):
    """Every label in the open page set, and which pages carry it.

    Read once per connection and answered in the browser afterwards, so the
    advisory "already on Core Words" costs nothing per keystroke. Unavailable
    rather than fatal when the page set cannot be identified — this only ever
    tells a user something useful, and never stops an edit.
    """
    path = _active_pageset_path(visible_page, visible_labels)
    if not path:
        return {"available": False, "labels": {}, "samples": []}
    try:
        with closing(sqlite3.connect(sqlite_ro_uri(path), uri=True, timeout=2)) as conn:
            conn.row_factory = sqlite3.Row
            # `samples` rides along on the same read: a spread of labels with
            # their real capitalization, which the AI panel passes to a local
            # model as style context. See pageset.label_samples.
            return {
                "available": True,
                "labels": pageset.labels_by_page(conn),
                "samples": pageset.label_samples(conn),
            }
    except (OSError, sqlite3.Error) as exc:
        _db_fallback(exc)
        return {"available": False, "labels": {}, "samples": []}


def inspect_page(page=None):
    """Inspect a visible/detected page without entering Edit mode."""
    if not _desktop_unlocked():
        raise PagesetError("Unlock Windows before inspecting TD Snap.")
    auto = _automation()
    window = _window(auto)
    requested = str(page or "").strip()
    if requested and _page_name(window).casefold() != requested.casefold():
        _require_clean_state(window)
        _navigate_to_parent(window, requested)
    group = _page_group(window)
    grid = _grid(group)
    buttons = _page_layout(group, grid)
    page_name = _page_name(window, group)
    described, content_readable = _describe_buttons(
        page_name, buttons, _visible_names(group)
    )
    return {
        "page": page_name,
        "grid": {"cols": len(grid.xs), "rows": len(grid.ys)},
        "buttons": described,
        "content_readable": content_readable,
        "free_slots": [
            slot for slot in range(len(grid.xs) * len(grid.ys))
            if slot not in {button["slot"] for button in buttons}
        ],
        "fingerprint": _fingerprint_token(group),
    }


def _normalize_changes(changes):
    """Bound and shape ``[{slot, label?, message?}]`` change requests.

    ``label`` or ``message`` of ``None`` means "leave that as it is"; an empty
    message means "go back to speaking the label". A change that asks for
    neither is rejected rather than quietly doing nothing, because a review
    step that names a change which never happens is worse than an error.
    """
    normalized = []
    seen = set()
    for change in changes or ():
        if not isinstance(change, dict):
            raise PagesetError("Each change must be a {slot, label, message} object.")
        slot = change.get("slot")
        if isinstance(slot, bool) or not isinstance(slot, int) or slot < 0:
            raise PagesetError("Each changed button needs a non-negative cell number.")
        if slot in seen:
            raise PagesetError("The same button cannot be changed twice in one edit.")
        seen.add(slot)
        label = change.get("label")
        if label is not None:
            if not isinstance(label, str):
                raise PagesetError("Each changed button label must be text.")
            label = label.strip()
            if not label:
                raise PagesetError("A changed button still needs a label.")
            if len(label) > MAX_LABEL_LENGTH:
                raise PagesetError(
                    f"Button label {label!r} is too long "
                    f"(maximum {MAX_LABEL_LENGTH} characters)."
                )
        message = change.get("message")
        if message is not None:
            if not isinstance(message, str):
                raise PagesetError("Each changed spoken message must be text.")
            message = message.strip()
            if len(message) > MAX_MESSAGE_LENGTH:
                raise PagesetError(
                    "A changed spoken message is too long "
                    f"(maximum {MAX_MESSAGE_LENGTH} characters)."
                )
        if label is None and message is None:
            raise PagesetError("A change must set a new label or a new spoken message.")
        normalized.append({"slot": slot, "label": label, "message": message})
    return normalized


def _normalize_removals(removals):
    """Bound and de-duplicate the slots a removal request names."""
    slots = []
    for slot in removals or ():
        if isinstance(slot, bool) or not isinstance(slot, int) or slot < 0:
            raise PagesetError("Each removed button needs a non-negative cell number.")
        if slot not in slots:
            slots.append(slot)
    return sorted(slots)


def _normalize_moves(moves):
    """Bound and shape ``[{slot, to}]`` move requests.

    Two buttons trading places is two moves pointing at each other, which is
    why a target being another move's source is allowed while two moves
    sharing one target is not.
    """
    normalized = []
    sources = set()
    targets = set()
    for move in moves or ():
        if not isinstance(move, dict):
            raise PagesetError("Each move must be a {slot, to} object.")
        slot = move.get("slot")
        target = move.get("to")
        for value in (slot, target):
            if isinstance(value, bool) or not isinstance(value, int) or value < 0:
                raise PagesetError("Each moved button needs a non-negative cell number.")
        if slot == target:
            raise PagesetError("A moved button needs a different cell to move to.")
        if slot in sources:
            raise PagesetError("The same button cannot be moved twice in one edit.")
        if target in targets:
            raise PagesetError("Two buttons cannot be moved into the same cell.")
        sources.add(slot)
        targets.add(target)
        normalized.append({"slot": slot, "to": target})
    return sorted(normalized, key=lambda move: move["slot"])


def _sentence(text):
    """End *text* so the sentence that follows it does not run into it.

    Several of these errors are built by appending "The original page was
    restored." to whatever failed, and the failures that name a button end on
    the button's own label. Without this the most common failure message on
    this path reads "...in their reviewed cells: juice The original page was
    restored.", which looks like the app truncated something.
    """
    text = str(text).strip()
    if not text or text[-1] in ".!?:":
        return text
    return text + "."


def _prior_content(page, changes, removals, moves, by_slot, known=None,
                   visible_names=()):
    """Capture what every cell this edit will damage holds today.

    Refusing the whole edit when this cannot be read is the single most
    important rule on this path: without it, a failure part-way through a
    change, a removal, or a move has nothing to restore from.

    *known* is the snapshot an undo carries of the edit it is reversing (see
    ``_LAST_EDIT``). It is consulted only for a cell the stored page set has
    nothing to say about, and only when the label there still matches what the
    snapshot recorded — TD Snap may not have written a button this app created
    moments ago back to the page-set file yet, and refusing to retire a button
    *because this app just made it* would break the most ordinary undo there
    is. It is an internal argument: nothing reaches it from an HTTP request.
    """
    touched = sorted({
        *removals,
        *(change["slot"] for change in changes),
        *(move["slot"] for move in moves),
    })
    if not touched:
        return {}
    # The *raw* accessibility names when the caller has them: a label a page
    # shares with its neighbour identifies nothing, while the message spoken
    # alongside it usually does. Resolved labels are the fallback, which is
    # all a caller that never saw the live tree can offer.
    content = _stored_page_content(page, visible_names or list(by_slot.values()))
    known = known or {}
    if content is None and not all(slot in known for slot in touched):
        raise PagesetError(
            "AAC Editor couldn't read this page set's saved button content, so it "
            "won't change or remove anything here. Adding buttons still works."
        )
    prior = {}
    for slot in touched:
        label = by_slot.get(slot)
        if label is None:
            raise PagesetError(
                "One or more buttons in this edit are no longer where they were "
                "reviewed. Refresh the page layout and review the edit again."
            )
        stored = (content or {}).get(label.strip().casefold())
        if stored is None:
            remembered = known.get(slot)
            if remembered and remembered["label"].strip().casefold() == label.strip().casefold():
                stored = remembered
        if stored is None:
            raise PagesetError(
                f"AAC Editor couldn't read what {label!r} holds today, so it won't "
                "be changed or removed."
            )
        if stored["kind"] != "speak":
            raise PagesetError(f"{label!r} can't be edited. {LOCK_REASONS[stored['kind']]}")
        prior[slot] = stored
    return prior


def _accepted_names(expected) -> dict:
    """Every accessibility name each reviewed cell may legitimately carry.

    TD Snap names a button after its spoken message when it has one, and the
    page set on disk has not necessarily caught up with an edit made seconds
    ago, so a just-written message cannot be resolved back to its label. A
    cell is right if its name is its label, its message, or a message it
    carried with it on a move.
    """
    return {
        item["slot"]: {
            name.strip().casefold()
            for name in (item["label"], item.get("message"), item.get("carried_message"))
            if name and name.strip()
        }
        for item in expected
    }


def _verify_final_layout(window, expected, emptied=()):
    """Re-read the page after Done and check every reviewed cell (REL-016).

    One function for ``apply_page_edits`` and ``add_topic_page``: the new-page
    path used to compare the accessibility name with the label only, so a
    correctly created button that speaks a phrase failed verification and the
    whole new page was rolled back. Returns the final page group.
    """
    final_group = _page_group(window)
    final_grid = _grid(final_group)
    final_slots = {
        button["slot"]: button["label"] for button in _page_layout(final_group, final_grid)
    }
    accepted = _accepted_names(expected)
    missing = [
        item["label"] for item in expected
        if (final_slots.get(item["slot"]) or "").strip().casefold() not in accepted[item["slot"]]
    ]
    if missing:
        # The page set on disk may still tie a button's phrase to its old
        # label, which made a correct rename look wrong. Its label was checked
        # in TD Snap's editor before Done; here the phrase TD Snap publishes
        # right now is enough.
        published = {
            _control_slot(final_grid, control): (control.Name or "").strip().casefold()
            for control in final_group.GetChildren()
            if control.ControlTypeName == "ButtonControl"
        }
        missing = [
            item["label"] for item in expected
            if item["label"] in missing
            and published.get(item["slot"], "") not in accepted[item["slot"]]
        ]
    if missing:
        raise PagesetError(
            "TD Snap did not verify the edited button(s) in their reviewed cells: "
            + ", ".join(missing),
            code="VERIFY_MISMATCH",
        )
    left_behind = [final_slots[slot] for slot in emptied if slot in final_slots]
    if left_behind:
        raise PagesetError(
            "TD Snap did not verify the removal of: " + ", ".join(left_behind),
            code="VERIFY_MISMATCH",
        )
    return final_group


def _failed_edit(exc: BaseException, restore, window=None) -> PagesetError:
    """The one error an edit that failed after entering edit mode raises.

    REL-003: the old ``except``/``finally`` pair let a failure to leave edit
    mode replace the real error, and with it the "page was touched" marker
    that tells a batch to stop. Here the outcome is decided once, from what
    actually happened, and carried as a field (doc 04):

    - nothing was written yet: ``refused``, nothing to undo;
    - restoration verified: ``rolled_back``;
    - restoration ran but the page still differs: ``partial``;
    - the page could not be read during restoration: ``unknown``.

    The primary error's code is kept (an unexpected exception is
    ``AUTOMATION_FAILED``); the rollback's own error is added to the message,
    never substituted for it.
    """
    code = errors.code_of(exc)
    if code in ("REFUSED", "UNEXPECTED"):
        code = "AUTOMATION_FAILED" if _writes() else "REFUSED"
    if not _writes():
        return PagesetError(
            f"{_sentence(exc)} Nothing on the page was changed.",
            code=code, outcome=errors.REFUSED, page_touched=False,
        )
    # L12: with a dialog open, Undo would go to the dialog. Stop and press
    # nothing; the same when the failure itself already said "unknown".
    dialog = False
    with suppress(Exception):
        dialog = window is not None and _open_dialog(window) is not None
    if dialog or getattr(exc, "outcome", None) == errors.UNKNOWN:
        return PagesetError(
            f"{_sentence(exc)} AAC Editor stopped without pressing anything more. "
            "Check this page in TD Snap before doing anything else.",
            code="DIALOG_OPEN" if dialog else code, outcome=errors.UNKNOWN,
            page_touched=True,
        )
    try:
        restore()
    except PagesetError as rollback_error:
        outcome = getattr(rollback_error, "outcome", None) or errors.UNKNOWN
        if outcome not in (errors.PARTIAL, errors.UNKNOWN):
            outcome = errors.UNKNOWN
        return PagesetError(
            f"{_sentence(exc)} {rollback_error}", code=code, outcome=outcome,
            page_touched=True,
        )
    except Exception:
        # A failed read during restoration: stop, press nothing more, and say
        # the state is not known rather than guess.
        return PagesetError(
            f"{_sentence(exc)} AAC Editor could not read the page while putting it "
            "back, so it stopped. Check this page in TD Snap before doing anything else.",
            code=code, outcome=errors.UNKNOWN, page_touched=True,
        )
    return PagesetError(
        f"{_sentence(exc)} The original page was restored.",
        code=code, outcome=errors.ROLLED_BACK, page_touched=True,
    )


def _leave_edit_mode_after(window, failure: PagesetError) -> None:
    """Leave edit mode after a failure, without ever replacing *failure* (L10).

    Done is pressed only when the page is known to be as it was. On a page
    nobody can vouch for it would commit what is on screen, and TD Snap's own
    Undo is the person's best way back, so edit mode is left open for them. If
    TD Snap will not leave edit mode, the message says that too.
    """
    unsure = getattr(failure, "outcome", None) in (errors.PARTIAL, errors.UNKNOWN)
    try:
        if not unsure:
            _exit_edit_mode(window)
            return
        if not _in_edit_mode(window):
            return
    except Exception:  # noqa: S110 - reported below, never in place of *failure*
        pass
    failure.still_in_edit_mode = True
    advice = (
        "TD Snap may still be in edit mode: check the page, use Undo there if you need it, "
        "then press Done." if unsure else
        "TD Snap is still in edit mode: press Done in TD Snap and check the page."
    )
    failure.args = (f"{failure.args[0] if failure.args else ''} {advice}".strip(),)


def _classified(function):
    """Make every failure of a live write path a PagesetError with an outcome.

    Found by the single-fault sweep (tests/test_live_sweep.py): a raw error
    from UI Automation while the page was still only being read (a COM error,
    an element that vanished) escaped unclassified, and read as "unknown"
    although nothing had been written. Before the first write it is now a
    refusal; after it, ``_failed_edit`` has already classified it.
    """
    import functools

    @functools.wraps(function)
    def wrapper(*args, **kwargs):
        _reset_writes()
        _DB_PROBLEMS.clear()
        try:
            return function(*args, **kwargs)
        except PagesetError:
            raise
        except Exception as exc:
            if _writes() == 0:
                raise PagesetError(
                    "AAC Editor could not read the page in TD Snap, so it changed "
                    "nothing. Check that TD Snap is open and responding, then try again.",
                    code="AUTOMATION_FAILED", outcome=errors.REFUSED,
                ) from exc
            raise PagesetError(
                "AAC Editor lost track of TD Snap during the edit. Check this page "
                "in TD Snap before doing anything else.",
                code="AUTOMATION_FAILED", outcome=errors.UNKNOWN, page_touched=True,
            ) from exc
    return wrapper


@_classified
def apply_page_edits(page, items=(), changes=(), removals=(), moves=(),
                     fingerprint=None, *, _known_content=None, _undoing=False):
    """Add, change, move, and remove reviewed buttons on one existing TD Snap page.

    One spine for all four so that a single review, fingerprint guard,
    edit-mode session, and rollback covers the whole edit rather than four
    partly-overlapping ones. Removals run first (they free the cells a move or
    an addition may be aimed at), then moves (while every button still carries
    the label the review named), then changes, then additions.

    Every slot in the request is the cell as the user reviewed it: a change to
    a button that is also moving names where that button is now, not where it
    is going. ``_known_content`` and ``_undoing`` are internal — see
    ``undo_last_edit``; nothing reaches them from an HTTP request.
    """
    normalized = _normalize_items(list(items or []))
    changes = _normalize_changes(changes)
    removals = _normalize_removals(removals)
    moves = _normalize_moves(moves)
    moved = {move["slot"]: move["to"] for move in moves}
    changed_slots = {change["slot"] for change in changes}
    if set(removals) & changed_slots:
        raise PagesetError("A button can't be changed and removed in the same edit.")
    if set(removals) & set(moved):
        raise PagesetError("A button can't be moved and removed in the same edit.")
    if not (normalized or changes or removals or moves):
        raise PagesetError("Add at least one word or phrase.")
    if not _desktop_unlocked():
        raise PagesetError("Unlock Windows before editing TD Snap directly.", code="REFUSED")

    auto = _automation()
    window = _window(auto)
    _focus_window(window)
    _require_clean_state(window)
    requested = str(page or "").strip()
    if not requested:
        raise PagesetError("Choose an existing TD Snap page.")
    if not fingerprint:
        raise PagesetError(
            "The TD Snap review fingerprint is required. Refresh the layout and review again."
        )
    if _page_name(window).casefold() != requested.casefold():
        _navigate_to_parent(window, requested)
    group = _page_group(window)
    if not _same_page(_fingerprint_token(group), fingerprint):
        raise PagesetError(
            "The target page changed after preview. Refresh the layout and review the edit again.",
            code="FINGERPRINT_CHANGED",
        )
    baseline = _fingerprint(group)
    grid = _grid(group)
    existing = _page_layout(group, grid)
    by_slot = {button["slot"]: button["label"] for button in existing}
    # Reserved cells, not vocabulary: a hidden button may have no label at all
    # (it is then listed as "Hidden button"), or belong to another layout.
    hidden = {button["slot"] for button in existing if button.get("hidden")}
    prior = _prior_content(
        requested, changes, removals, moves, by_slot, _known_content,
        _visible_names(group),
    )
    capacity = len(grid.xs) * len(grid.ys)

    # A move may land on a cell a removal freed, a cell nothing was in, or a
    # cell whose own button is moving out of it — two buttons trading places.
    # Anything else would be a drop onto a button that is staying put, which is
    # the one thing this module refuses to guess at (see ``_move_order``).
    staying = set(by_slot) - set(removals) - set(moved)
    blocked = sorted(by_slot[target] for target in moved.values() if target in staying)
    if blocked:
        raise PagesetError(
            "These buttons are in the way of a move and are not moving themselves: "
            + ", ".join(blocked)
            + ". Refresh the page layout and review the edit again."
        )
    if any(_cell_at(grid, target) is None for target in moved.values()):
        raise PagesetError(
            "One or more buttons would be moved off this page. Refresh the page layout."
        )

    def placed(slot):
        """Where the button reviewed in *slot* ends up once this edit has run."""
        return moved.get(slot, slot)

    # What the page will read as once this edit lands, used to catch a rename
    # or an addition that would leave two buttons sharing one label. Moves are
    # absent on purpose: they carry a label from one cell to another without
    # ever creating or retiring one.
    remaining = {
        slot: label for slot, label in by_slot.items()
        if slot not in removals and slot not in hidden
    }
    for change in changes:
        if change["label"]:
            remaining[change["slot"]] = change["label"]
    labels = [
        label.strip().casefold() for label in remaining.values() if label.strip()
    ]
    # Only a repeat this edit would create. One that is already there is the
    # page's own business, and refusing it refused every edit on the page.
    renamed = {change["label"].strip().casefold() for change in changes if change["label"]}
    repeated = sorted(label for label in renamed if labels.count(label) > 1)
    if repeated:
        raise PagesetError(
            "Two buttons on this page would end up with the same label: "
            + ", ".join(repeated) + "."
        )
    duplicates = [item["label"] for item in normalized if item["label"].casefold() in labels]
    if duplicates:
        raise PagesetError(
            "Already on this page: " + ", ".join(duplicates) + ". Remove or rename duplicates before submitting."
        )
    occupied = (set(by_slot) - set(removals) - set(moved)) | set(moved.values())
    requested_slots = [item.get("slot") for item in normalized]
    if any(slot is None for slot in requested_slots):
        raise PagesetError("Review and place every new button in an empty cell before submitting.")
    if len(set(requested_slots)) != len(requested_slots):
        raise PagesetError("Two new buttons cannot use the same cell.")
    if any(not isinstance(slot, int) or slot in occupied or _cell_at(grid, slot) is None for slot in requested_slots):
        raise PagesetError("One or more selected cells are no longer empty. Refresh the page layout.")

    expected = [
        {"slot": item["slot"], "label": item["label"], "message": item["message"]}
        for item in normalized
    ] + [
        {
            "slot": placed(change["slot"]),
            "label": change["label"] or prior[change["slot"]]["label"],
            "message": (
                prior[change["slot"]]["message"]
                if change["message"] is None else change["message"]
            ),
        }
        for change in changes
    ] + [
        # A button that is moving *and* being changed is already named above,
        # at the same cell and with its new label. ``message`` stays None —
        # a move sets no message, and ``_verify_page_state`` reads None as
        # "none was requested" — so the message the button keeps carrying is
        # recorded as a *name* instead, below.
        {
            "slot": move["to"],
            "label": prior[move["slot"]]["label"],
            "message": None,
            "carried_message": prior[move["slot"]]["message"],
        }
        for move in moves
        if move["slot"] not in changed_slots
    ]
    touched = (
        set(requested_slots) | set(removals) | set(moved) | set(moved.values())
        | changed_slots
    )
    untouched = {
        slot: label for slot, label in by_slot.items()
        if slot not in touched and slot not in hidden
    }
    # A cell an addition or a move then fills is verified by that addition or
    # move, not by "this cell is empty" — removing a typo and typing the
    # correction into the same space is the most ordinary use of this feature.
    filled = {item["slot"] for item in expected}
    emptied = [
        slot for slot in sorted(set(removals) | set(moved)) if slot not in filled
    ]
    restore_content = {
        slot: {"label": entry["label"], "message": entry["message"]}
        for slot, entry in prior.items()
    }
    # Planned before edit mode is entered so a page with no spare cell to move
    # a button through is refused while nothing has been touched.
    move_steps = _move_order(
        [
            {"slot": move["slot"], "to": move["to"], "label": prior[move["slot"]]["label"]}
            for move in moves
        ],
        set(by_slot) - set(removals),
        capacity,
    )

    _require_readable_pageset()
    _reset_writes()
    _enter_edit_mode(window)
    symbol_results = []
    styled = 0
    try:
        _collapse_editor(window)
        baseline = _fingerprint(_page_group(window))
        for slot in removals:
            _collapse_editor(window)
            edit_grid = _grid(_page_group(window))
            _note_write("remove")
            _remove_button(
                auto, window, _cell_at(edit_grid, slot),
                prior[slot]["label"], prior[slot]["message"],
            )
        for source, target, label in move_steps:
            _collapse_editor(window)
            edit_grid = _grid(_page_group(window))
            _note_write("move")
            _move_button(auto, window, edit_grid, source, target, label)
        for change in changes:
            _collapse_editor(window)
            edit_grid = _grid(_page_group(window))
            _note_write("change")
            _change_button(
                auto, window, _cell_at(edit_grid, placed(change["slot"])),
                prior[change["slot"]]["label"], change["label"], change["message"],
            )
        for item in normalized:
            _collapse_editor(window)
            edit_grid = _grid(_page_group(window))
            _note_write("add")
            result = _add_button(
                auto, window, _cell_at(edit_grid, item["slot"]), item["label"],
                item["message"], item["border_color"], item.get("symbol", True),
                item.get("symbol_query"),
            )
            symbol_results.append({
                "label": item["label"],
                "requested": bool(item.get("symbol", True)),
                "applied": bool(result["symbol"]),
                "source": result.get("symbol_source"),
                "query": item.get("symbol_query") or item["label"],
            })
            styled += int(result["border"] and item["border_color"] is not None)
        # Verified before Done (REL-002: whether Undo still works after Done
        # is unknown), then re-read after Done.
        _settled_verify(lambda: _verify_page_state(window, expected, emptied, untouched))
        _exit_edit_mode(window)
        final_group = None

        def final():
            nonlocal final_group
            final_group = _verify_final_layout(window, expected, emptied)

        _settled_verify(final)
        settled = _fingerprint_token(final_group)
    except Exception as exc:
        failure = _failed_edit(
            exc, lambda: _restore_page_state(window, baseline, restore_content, _writes()),
            window,
        )
        _leave_edit_mode_after(window, failure)
        raise failure from exc

    expected_symbols = sum(entry["requested"] for entry in symbol_results)
    symbols = sum(entry["applied"] for entry in symbol_results)
    expected_styles = sum(item["border_color"] is not None for item in normalized)
    checks = {
        "td_snap_edit": "pass",
        "target_page": "pass",
        "content": "pass",
        "positions": "pass",
        "symbols": "pass" if symbols == expected_symbols else "partial",
        "topic_format": "pass" if styled == expected_styles else "partial",
    }
    if changes:
        checks["changed_content"] = "pass"
    if removals:
        checks["removed_buttons"] = "pass"
    if moves:
        checks["moved_buttons"] = "pass"
    if changes or removals or moves:
        checks["untouched_buttons"] = "pass"
    if _undoing:
        checks["undone"] = "pass"
    # REL-014: symbols and topic borders are extras that are not read back,
    # so an edit whose extras did not all apply is verified with gaps.
    gaps = [name for name in ("symbols", "topic_format") if checks[name] != "pass"]
    unmatched = [
        entry["label"] for entry in symbol_results
        if entry["requested"] and not entry["applied"]
    ]
    web_images = [entry["label"] for entry in symbol_results if entry["source"] == "web"]
    report = {
        "outcome": errors.VERIFIED_WITH_GAPS if gaps else errors.VERIFIED,
        "unverified": gaps,
        "page": _page_name(window, final_group),
        "buttons": len(normalized),
        "changed": len(changes),
        "removed": len(removals),
        "moved": len(moves),
        "undone": _undoing,
        "checks": checks,
        "symbols": symbol_results,
        "warnings": [warning for warning in [
            f"TD Snap found no symbol for {_named_list(unmatched)}. "
            f"{'It was' if len(unmatched) == 1 else 'They were'} added without one — "
            "add one in TD Snap, or try different symbol search words."
            if unmatched else None,
            f"TD Snap used a web image rather than one of its own symbols for "
            f"{_named_list(web_images)}."
            if web_images else None,
            "Some topic border colors could not be applied automatically."
            if styled < expected_styles else None,
        ] if warning],
    }
    if _undoing:
        forget_last_edit()
    else:
        _record_last_edit(
            requested, grid, prior, normalized, changes, removals, moves,
            symbol_results, settled,
        )
    return report


def add_to_existing_page(page, items, fingerprint=None):
    """Add reviewed buttons to empty cells on an existing TD Snap page."""
    return apply_page_edits(page, items, fingerprint=fingerprint)


# ---------------------------------------------------------------------------
# Multi-page batch
#
# A caseload session is rarely one page. Queueing several pages and applying
# them in one go is the difference between "sit with the app for twenty
# minutes" and "set it going". What makes that safe is that a batch is not a
# new write path: it is ``apply_page_edits`` called once per page, each with
# its own fingerprint guard, its own edit-mode session, and its own rollback.
# Nothing here reaches past one page.
#
# What a batch adds is sequencing and an honest account of it. Every queued
# page comes back with what actually happened to it, including the ones never
# attempted — a run that stops after page two must not report as if pages
# three and four were fine.


MAX_BATCH_PAGES = 10


def _batch_stop(error):
    """Should a batch stop after this failure, or carry on to the next page?

    A refusal is understood and local: this page's fingerprint moved, or its
    cells filled up. Nothing was written, the next page is unaffected, and
    stopping would strand work the user queued for no reason.

    Anything else stops it (doc 04: only ``refused`` and ``verified`` let a
    batch continue). A page that was written to, whether restored, partly
    restored or unknown, means something on screen was not what the
    automation expected, and the next thing it would do is drive a
    *different* page in that state. An exception that is not a
    ``PagesetError`` at all (a raw COM error, say) is ``unknown`` by
    definition, so it stops too.
    """
    return errors.outcome_of(error) not in errors.CLEAN_OUTCOMES


def apply_batch(entries):
    """Apply reviewed edits to several pages in order, one page at a time.

    *entries* is a list of ``{page, items, changes, removals, moves,
    fingerprint}`` dicts — each exactly what a single-page edit submits.

    Returns ``{"results": [...], "applied": n, "undo_page": name|None}``. Every
    entry appears in ``results`` with a ``status``:

    ``applied``  the page's edit landed and verified; carries its full report.
    ``refused``  nothing was written to this page, and why.
    ``failed``   this page was edited, and its ``outcome`` says whether it was
                 put back (``rolled_back``), partly (``partial``) or whether
                 its state is ``unknown``; the batch stopped here.
    ``skipped``  never attempted, because an earlier page failed.

    REL-003: any exception, not only ``PagesetError``, ends the run at that
    page, and the results for the pages before it are still returned.

    Single-level undo is unchanged and therefore covers the *last page
    applied* only, which ``undo_page`` names so the caller can say so rather
    than implying the whole batch can be taken back.
    """
    queued = list(entries or [])
    if not queued:
        raise PagesetError("Queue at least one page before applying.")
    if len(queued) > MAX_BATCH_PAGES:
        raise PagesetError(
            f"No more than {MAX_BATCH_PAGES} pages can be applied in one go."
        )
    names = [str(entry.get("page") or "").strip().casefold() for entry in queued]
    repeated = sorted({name for name in names if names.count(name) > 1})
    if repeated:
        # The second entry's fingerprint was captured before the first one
        # landed, so it is stale by construction and would be refused anyway —
        # better to say so now than halfway through.
        raise PagesetError(
            "The same page is queued more than once: "
            + _named_list(repeated)
            + ". Combine those edits into one before applying."
        )

    results = []
    stopped = False
    for entry in queued:
        page = str(entry.get("page") or "").strip()
        if stopped:
            results.append({"page": page, "status": "skipped"})
            continue
        uia.restart_deadline()
        try:
            report = apply_page_edits(
                page,
                entry.get("items", ()),
                entry.get("changes", ()),
                entry.get("removals", ()),
                entry.get("moves", ()),
                entry.get("fingerprint"),
            )
        except Exception as error:
            stopped = _batch_stop(error)
            message = str(error) if isinstance(error, PagesetError) else (
                "AAC Editor lost track of TD Snap while editing this page. "
                "Check this page in TD Snap before doing anything else."
            )
            results.append({
                "page": page,
                "status": "failed" if stopped else "refused",
                "outcome": errors.outcome_of(error),
                "code": errors.code_of(error),
                "error": message,
            })
            continue
        results.append({
            "page": report["page"], "status": "applied",
            "outcome": report.get("outcome", errors.VERIFIED), "report": report,
        })

    applied = [result for result in results if result["status"] == "applied"]
    return {
        "results": results,
        "applied": len(applied),
        "outcome": _batch_outcome(results),
        "undo_page": applied[-1]["page"] if applied else None,
    }


# Worst first: the outcome a whole batch reports is the worst of its pages.
_SEVERITY = (
    errors.UNKNOWN, errors.PARTIAL, errors.ROLLED_BACK, errors.VERIFIED_WITH_GAPS,
    errors.REFUSED, errors.VERIFIED,
)


def _batch_outcome(results) -> str:
    seen = {result.get("outcome") for result in results if result.get("outcome")}
    return next((outcome for outcome in _SEVERITY if outcome in seen), errors.REFUSED)


# ---------------------------------------------------------------------------
# Undo my last change
#
# Until now the only rollback was the failure path: an edit that broke midway
# put the page back, and an edit that succeeded was final. That left the one
# mistake this app is most likely to help somebody make — a confident, verified
# edit to the wrong button — with no way back except doing it again by hand.
#
# So the edit that would reverse the last applied one is retained, together
# with the content it would restore, and offered as a single-level undo that
# goes through exactly the same review, fingerprint guard, edit-mode session,
# verification, and rollback as any other edit. It is not a second mechanism:
# it is the ordinary write path, handed a plan that happens to point backwards.
#
# Three deliberate limits, each stated in the UI rather than hidden here:
#
# 1. **This process, this session.** The snapshot is never written to disk. An
#    undo is only safe while the page is still the page this app left behind,
#    and a snapshot that outlived a restart could not know whether TD Snap had
#    synced, been edited by hand, or opened a different page set since.
# 2. **One level.** Undoing does not itself become undoable. "Undo my last
#    change" that re-applies the word somebody just retired is a trap, however
#    accurately it is named.
# 3. **A re-created button is a new button.** Restoring a removed button means
#    making one again with the same label and message; its symbol comes from a
#    fresh TD Snap search, and a border color outside the five clinical
#    function colors cannot be written back at all. Both are reported up front,
#    at review time, not discovered afterwards.

_LAST_EDIT = None


def _restored_item(slot, entry, warnings):
    """One button an undo will re-create, and what it cannot bring back."""
    border = entry.get("border_color")
    if border is not None and not colors.is_allowed_border_color(border):
        border = None
        warnings.append(
            f"{entry['label']!r} had a border color AAC Editor doesn't write, so "
            "undo restores the button without it."
        )
    if entry.get("symbol"):
        warnings.append(
            f"{entry['label']!r} is re-created with a fresh TD Snap symbol search, "
            "which may not find the symbol it had."
        )
    return {
        "label": entry["label"],
        "message": entry["message"] or None,
        "border_color": border,
        "slot": slot,
        "symbol": bool(entry.get("symbol")),
        "symbol_query": entry["label"],
    }


def _record_last_edit(page, grid, prior, items, changes, removals, moves,
                      symbol_results, fingerprint):
    """Retain the edit that would put this page back, plus what it would restore.

    *fingerprint* is the page's token *after* the edit, so replaying the
    reverse plan is refused by the ordinary fingerprint guard the moment
    anything else touches the page — including a TD Snap sync that pulls the
    page set out from under it.
    """
    global _LAST_EDIT
    moved = {move["slot"]: move["to"] for move in moves}
    applied = {entry["label"]: entry for entry in symbol_results}

    def placed(slot):
        return moved.get(slot, slot)

    warnings = []
    restore = [_restored_item(slot, prior[slot], warnings) for slot in removals]

    # What each cell the undo will touch holds *now*, so the undo has a content
    # snapshot even for a button TD Snap has not yet written back to the page
    # set file — which is every button this app just created.
    content = {}
    for move in moves:
        content[move["to"]] = dict(prior[move["slot"]])
    for change in changes:
        entry = prior[change["slot"]]
        content[placed(change["slot"])] = {
            **entry,
            "label": change["label"] or entry["label"],
            "message": entry["message"] if change["message"] is None else (
                change["message"] or None
            ),
        }
    for item in items:
        content[item["slot"]] = {
            "label": item["label"],
            "message": item["message"],
            "border_color": item["border_color"],
            "function": _function_for_border(item["border_color"]),
            "symbol": bool(applied.get(item["label"], {}).get("applied")),
            "kind": "speak",
        }

    _LAST_EDIT = {
        "page": page,
        "grid": {"cols": len(grid.xs), "rows": len(grid.ys)},
        "fingerprint": fingerprint,
        "content": content,
        "plan": {
            "items": restore,
            "changes": [
                {
                    "slot": placed(change["slot"]),
                    "label": prior[change["slot"]]["label"],
                    # "" is a request — "speak the label again" — and is how the
                    # original message is restored when there wasn't one.
                    "message": prior[change["slot"]]["message"] or "",
                }
                for change in changes
            ],
            "removals": [item["slot"] for item in items],
            "moves": [{"slot": move["to"], "to": move["slot"]} for move in moves],
        },
        # The same shapes the review screen already knows how to render, so an
        # undo is reviewed by the same lists as the edit that caused it.
        "restores": {
            "adds": [
                {"label": entry["label"], "message": entry["message"]}
                for entry in restore
            ],
            "changes": [
                {
                    "label": prior[change["slot"]]["label"],
                    "message": prior[change["slot"]]["message"] or "",
                    "from": {
                        "label": content[placed(change["slot"])]["label"],
                        "message": content[placed(change["slot"])]["message"] or "",
                    },
                }
                for change in changes
            ],
            "removals": [
                {"label": item["label"], "message": item["message"]}
                for item in items
            ],
            "moves": [
                {
                    "label": prior[move["slot"]]["label"],
                    "slot": move["to"],
                    "to": move["slot"],
                }
                for move in moves
            ],
        },
        "warnings": warnings,
    }


def forget_last_edit():
    """Drop the retained edit, so nothing offers to undo it."""
    global _LAST_EDIT
    _LAST_EDIT = None


def last_edit():
    """What an undo would do right now, or ``None`` when there is nothing to undo."""
    if _LAST_EDIT is None:
        return None
    return copy.deepcopy({
        "page": _LAST_EDIT["page"],
        "grid": _LAST_EDIT["grid"],
        "restores": _LAST_EDIT["restores"],
        "warnings": _LAST_EDIT["warnings"],
    })


def undo_last_edit():
    """Reverse the last edit this session applied, through the ordinary write path."""
    snapshot = _LAST_EDIT
    if snapshot is None:
        raise PagesetError(
            "There is no change left to undo. AAC Editor can only undo an edit it "
            "made while this window has been open, and only before anything else "
            "changes the page."
        )
    plan = snapshot["plan"]
    return apply_page_edits(
        snapshot["page"],
        plan["items"], plan["changes"], plan["removals"], plan["moves"],
        snapshot["fingerprint"],
        _known_content=snapshot["content"],
        _undoing=True,
    )


@_classified
def add_topic_page(title, items, parent=DEFAULT_PARENT):
    title = str(title or "").strip()
    normalized = _normalize_items(items)
    if not title:
        raise PagesetError("Give the new page a title.")
    if not normalized:
        raise PagesetError("Add at least one word or phrase.")
    if not _desktop_unlocked():
        raise PagesetError("Unlock Windows before editing TD Snap directly.", code="REFUSED")

    auto = _automation()
    window = _window(auto)
    _focus_window(window)
    _require_clean_state(window)
    parent = str(parent or DEFAULT_PARENT).strip()
    actual_parent = _navigate_to_parent(window, parent)
    parent_group = _page_group(window)
    known_pages = _active_pageset_pages(
        actual_parent, _named_page_buttons(parent_group)
    )
    if title.casefold() in {page.casefold() for page in known_pages} or _find(
        parent_group, name=title, control_type="ButtonControl"
    ):
        raise PagesetError(
            f"A TD Snap page or parent link named {title!r} already exists."
        )

    # Find parent capacity before opening any creation dialog. This may move to
    # another grid screen; the rollback baseline is captured after that move.
    _empty_cell(window, _grid(parent_group))
    parent_group = _page_group(window)
    parent_baseline = _fingerprint(parent_group)
    page_baseline = None
    symbol_results = []
    styled = 0
    placed = []
    _require_readable_pageset()
    _reset_writes()
    try:
        _enter_edit_mode(window)
        _collapse_editor(window)
        parent_baseline = _fingerprint(_page_group(window))
        parent_cell = _empty_cell(window, _grid(_page_group(window)))
        _note_write("page")
        _create_page_link(auto, window, title, parent_cell)

        _collapse_editor(window)
        child_group = _page_group(window)
        page_baseline = _fingerprint(child_group)
        new_grid = _grid(child_group)
        occupied = {
            button["slot"] for button in _page_layout(child_group, new_grid)
        }
        available = [
            slot for slot in range(len(new_grid.xs) * len(new_grid.ys))
            if slot not in occupied
        ]
        if len(normalized) > len(available):
            raise PagesetError("The words do not fit in the new TD Snap page's empty cells.")

        unused = set(available)
        for item in normalized:
            requested = item.get("slot")
            slot = requested if isinstance(requested, int) and requested in unused else min(unused)
            unused.remove(slot)
            placed_item = dict(item, slot=slot)
            placed.append(placed_item)
            _collapse_editor(window)
            active_grid = _grid(_page_group(window))
            _note_write("add")
            result = _add_button(
                auto, window, _cell_at(active_grid, slot), item["label"],
                item["message"], item["border_color"], item.get("symbol", True),
                item.get("symbol_query"),
            )
            symbol_results.append({
                "label": item["label"],
                "requested": bool(item.get("symbol", True)),
                "applied": bool(result["symbol"]),
                "source": result.get("symbol_source"),
                "query": item.get("symbol_query") or item["label"],
            })
            styled += int(result["border"] and item["border_color"] is not None)

        _settled_verify(lambda: _verify_page_state(window, placed))
        _exit_edit_mode(window)
        _settled_verify(lambda: _verify_final_layout(window, placed))
    except Exception as exc:
        failure = _failed_edit(
            exc,
            lambda: _rollback_new_page(
                auto, window, actual_parent, parent_baseline, page_baseline,
                # A new page and its link take several undo steps of their own.
                _writes() + 4,
            ),
            window,
        )
        if failure.outcome == errors.ROLLED_BACK:
            failure.args = (
                f"{_sentence(exc)} The provisional page and parent link were restored.",
            )
        _leave_edit_mode_after(window, failure)
        raise failure from exc

    link_symbol, reopen_problem = _finish_page_link(window, title, actual_parent)

    symbol_results.append({
        "label": title,
        "requested": True,
        "applied": link_symbol is not None,
        "source": link_symbol,
        "query": title,
    })
    total_symbols = sum(entry["applied"] for entry in symbol_results)
    expected_symbols = sum(entry["requested"] for entry in symbol_results)
    expected_styles = sum(item["border_color"] is not None for item in normalized)
    unmatched = [
        entry["label"] for entry in symbol_results
        if entry["requested"] and not entry["applied"]
    ]
    checks = {
        "td_snap_edit": "pass",
        "navigation": "partial" if reopen_problem else "pass",
        "content": "pass",
        "symbols": "pass" if total_symbols == expected_symbols else "partial",
        "topic_format": "pass" if styled == expected_styles else "partial",
    }
    gaps = [name for name in ("navigation", "symbols", "topic_format")
            if checks[name] != "pass"]
    return {
        "outcome": errors.VERIFIED_WITH_GAPS if gaps else errors.VERIFIED,
        "unverified": gaps,
        "page": title,
        "parent": parent,
        "buttons": len(normalized),
        "symbols": symbol_results,
        "checks": checks,
        "warnings": [warning for warning in [
            reopen_problem,
            f"TD Snap found no symbol for {_named_list(unmatched)}. "
            f"{'It was' if len(unmatched) == 1 else 'They were'} added without one — "
            "add one in TD Snap, or try different symbol search words."
            if unmatched else None,
            "Some topic border colors could not be applied automatically."
            if styled < expected_styles else None,
        ] if warning],
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description="Edit the open TD Snap page set locally.")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("status")
    add = commands.add_parser("add")
    add.add_argument("--title", required=True)
    add.add_argument("--item", action="append", required=True)
    add.add_argument("--parent", default=DEFAULT_PARENT)
    add.add_argument("--yes", action="store_true", help="confirm the live TD Snap edit")
    args = parser.parse_args(argv)
    if args.command == "status":
        output = status()
    else:
        if not args.yes:
            parser.error("add changes the open TD Snap page set; pass --yes to confirm")
        output = add_topic_page(args.title, args.item, args.parent)
    print(json.dumps(output, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())


# ---------------------------------------------------------------------------
# Public interface for grid3.py and the web server (roadmap E5)
#
# These used to be imported by their private names, so a change to a "private"
# helper here could silently break Grid 3 editing.

def desktop_unlocked() -> bool:
    return _desktop_unlocked()


def focus_window(window):
    return _focus_window(window)


def active_pageset_path(visible_page=None):
    return _active_pageset_path(visible_page)
