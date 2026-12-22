"""Local web UI backend, served only on 127.0.0.1.

Page-set content, button labels, and local AI requests stay on the machine.
The sole optional network feature is Wikipedia grounding: it is off by
default and sends only the current page title after the user explicitly opts
in for that suggestion request.

Session model: each uploaded page set gets a directory under the system temp
dir holding ``original`` (the untouched upload) and ``current`` (the state
after zero or more edits). Every edit opens a scratch working copy of
``current``, builds and validates the page there, and only replaces
``current`` when every check passes — so a failed edit can't leave the
session corrupted, and the download endpoint always serves the last good
state.
"""

import atexit
import contextlib
import hashlib
import io
import json
import os
import re
import secrets
import shutil
import socket
import sqlite3
import stat
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import zipfile
from typing import Optional

from flask import Flask, g, jsonify, request, send_file, send_from_directory
from werkzeug.exceptions import HTTPException

from .. import (
    __version__,
    builder,
    errors,
    formats,
    grid3,
    gridset,
    live,
    obf,
    pageset,
    schema,
    uia,
    validate,
)
from ..atomic import atomic_copy, atomic_write, replace_durably
from ..errors import PagesetError
from ..pageset import Pageset, is_sqlite_file
from ..sqliteuri import sqlite_ro_uri
from . import (
    diagnostics,
    engines,
    grounding,
    instance,
    localai,
    localhttp,
    ollama,
    oplog,
    prompts,
    settings,
)

APP_ID = "aac-editor"
DEFAULT_PORT = 8765
MAX_UPLOAD_BYTES = 512 * 1024 * 1024  # page sets with media can be large
SESSION_MAX_AGE = 24 * 60 * 60  # leftover session dirs older than this are removed
# A working copy with edits that were never saved is kept across exit and
# offered at the next start (REL-007), for at most this long.
UNSAVED_MAX_AGE = 7 * 24 * 60 * 60
MAX_ACTIVE_SESSIONS = 4
# How slow a first suggestion round may be and still earn a second one. The
# browser gives a generation 150 seconds; two rounds have to fit inside that.
RETRY_BUDGET_SECONDS = 45
# Inside the browser's 150 s for a suggestion request (state.js).
AI_REQUEST_DEADLINE_SECONDS = 130
MAX_SESSION_STORAGE_BYTES = 2 * 1024 * 1024 * 1024
MAX_ITEMS = 200
MAX_TITLE_CHARS = 60
MAX_PAGE_NAME_CHARS = 120
MAX_AI_REQUEST_CHARS = 500
MAX_LABEL_CHARS = 60
MAX_MESSAGE_CHARS = 200
# An .obz carries its pictures, so it can be far larger than the boards in it;
# obf.read only ever reads the JSON, within its own bounds.
MAX_BOARD_FILE_BYTES = 256 * 1024 * 1024

app = Flask(__name__, static_folder="static", static_url_path="/static")
app.config["MAX_CONTENT_LENGTH"] = MAX_UPLOAD_BYTES

API_TOKEN = secrets.token_urlsafe(32)
# ponytail: TD Snap exposes one UI; one lock prevents concurrent automation.
_LIVE_LOCK = threading.Lock()
# Every call that drives TD Snap or Grid 3 runs on this one thread, which owns
# the COM setup UI Automation needs — see uia.AutomationThread.
_AUTOMATION = uia.AutomationThread()


def _drive(call):
    """Run one TD Snap or Grid 3 automation call, alone, on the automation thread.

    The request's operation (see oplog) is bound on the automation thread too,
    so live.py and grid3.py can note fallbacks, steps and Undo presses on it.
    """
    op = _current_op()
    writing = _is_live_write()
    journaled = op is not None and writing
    if writing and _live_lock_state["op"] is not None:
        raise PagesetError(
            "The last edit stopped part-way because the AAC app stopped responding "
            f"(reference {_live_lock_state['op']}). Check that page in the AAC app, then "
            "choose Reconnect before making another edit.",
            code="LIVE_LOCKED",
        )
    deadline = WRITE_DEADLINE_SECONDS if writing else READ_DEADLINE_SECONDS

    def bound_call():
        with oplog.bound(op):
            return call()

    with _LIVE_LOCK:
        if journaled:
            oplog.journal_begin(op.id, op.app, op.kind)
        outcome = errors.UNKNOWN
        try:
            result = _AUTOMATION.run(bound_call, deadline=deadline)
            if isinstance(result, dict):
                outcome = result.get("outcome") or "ok"
            return result
        except PagesetError as exc:
            outcome = errors.outcome_of(exc)
            if writing and getattr(exc, "code", None) == "AUTOMATION_DEADLINE" \
                    and not isinstance(exc, uia.Cancelled):
                # REL-011: a write past its deadline leaves the page in an
                # unknown state; live editing stays locked until the person
                # has checked it and reconnected.
                _live_lock_state["op"] = op.id if op is not None else "?"
                outcome = errors.UNKNOWN
                raise PagesetError(
                    "The AAC app stopped responding during the edit, so AAC Editor "
                    "stopped. Check this page in the AAC app before doing anything else, "
                    "then choose Reconnect.",
                    code="AUTOMATION_DEADLINE", outcome=errors.UNKNOWN, page_touched=True,
                ) from exc
            raise
        except BaseException as exc:
            outcome = errors.outcome_of(exc)
            raise
        finally:
            if journaled:
                oplog.journal_end(op.id, outcome)


# REL-011: automation calls used to have no deadline, so one hung call into an
# unresponsive app held the live lock for ever. Reads give up just before the
# browser does; a write gets this long for each page it edits.
READ_DEADLINE_SECONDS = 55
WRITE_DEADLINE_SECONDS = 600
# Set when a write passed its deadline: live writes are refused until the
# person reconnects (POST /api/live/reconnect).
_live_lock_state = {"op": None}


# Requests that send input to TD Snap or Grid 3 and so are written to the
# intent journal (doc 04 L15).
_LIVE_WRITES = {
    "/api/tdsnap/edit-plan", "/api/tdsnap/batch", "/api/tdsnap/undo", "/api/tdsnap/page",
    "/api/grid3/edit-plan", "/api/grid3/undo", "/api/grid3/probe",
}


def _is_live_write() -> bool:
    try:
        rule = request.url_rule.rule if request.url_rule is not None else ""
    except RuntimeError:
        return False
    return rule in _LIVE_WRITES


def _current_op():
    try:
        return g.get("op")
    except RuntimeError:  # outside a request
        return None

def _session_root_name() -> str:
    """One folder per user, so two people on one computer never share a folder.

    Windows already gives each user a private temp directory, so the name stays
    what it always was there.
    """
    getuid = getattr(os, "getuid", None)
    return f"tdsnap-editor-{getuid()}" if getuid else "tdsnap-editor"


_SESSION_ROOT = os.path.join(tempfile.gettempdir(), _session_root_name())
_sessions = {}
_sessions_lock = threading.Lock()
# A session id is made by secrets.token_urlsafe, so it is a single path component
# with no dots. Anything else came from somebody typing a URL by hand.
_SESSION_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")


def _checked_session_id(session_id) -> str:
    if not isinstance(session_id, str) or not _SESSION_ID.fullmatch(session_id):
        raise PagesetError("Unknown or expired session; re-upload the file.")
    return session_id


def _private_dir(path: str) -> None:
    """Create *path* so that only this user can read it, or refuse to use it.

    Working copies of a page set hold a person's whole vocabulary. On a shared
    POSIX temp directory the default permissions would let other accounts list
    and read them, and a folder somebody else created first (or a symlink) could
    point them anywhere. Windows keeps %TEMP% private to the user already.
    """
    os.makedirs(path, mode=0o700, exist_ok=True)
    if os.name == "nt":
        return
    # lstat does not follow a symlink, so a link in this place is not a directory here.
    info = os.lstat(path)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        raise PagesetError(
            "AAC Editor's temporary folder is not safe to use because it is not owned by "
            "this account. Remove it and try again."
        )
    if stat.S_IMODE(info.st_mode) & 0o077:
        os.chmod(path, 0o700)

# Set by the host process so endpoints can stop the server or raise the
# native window.
_runtime = {"native": False, "focus": None, "shutdown": None}


def set_native(native: bool) -> None:
    """Tell the frontend whether it is running in the native window."""
    _runtime["native"] = native


def set_focus_handler(handler) -> None:
    """Called by POST /api/focus to bring the native window to the front."""
    _runtime["focus"] = handler


def _json_payload() -> dict:
    payload = request.get_json(force=True, silent=True)
    if payload is None:
        return {}
    if not isinstance(payload, dict):
        raise PagesetError("The request body must be a JSON object.")
    return payload


def _bounded_text(value, name: str, limit: int, *, required: bool = False) -> str:
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise PagesetError(f"'{name}' must be text.")
    value = value.strip()
    if required and not value:
        raise PagesetError(f"'{name}' is required.")
    if len(value) > limit:
        raise PagesetError(f"'{name}' must be {limit} characters or fewer.")
    return value


def _bounded_int(value, name: str, minimum: int, maximum: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise PagesetError(f"'{name}' must be a whole number.")
    if not minimum <= value <= maximum:
        raise PagesetError(f"'{name}' must be between {minimum} and {maximum}.")
    return value


def _validated_items(value) -> list:
    if not isinstance(value, list):
        raise PagesetError("'items' must be a list of words.")
    if len(value) > MAX_ITEMS:
        raise PagesetError(f"No more than {MAX_ITEMS} buttons can be added at once.")
    for item in value:
        if isinstance(item, str):
            _bounded_text(item, "label", MAX_LABEL_CHARS, required=True)
            continue
        if not isinstance(item, dict):
            raise PagesetError("Each item must be text or a button object.")
        _bounded_text(item.get("label"), "label", MAX_LABEL_CHARS, required=True)
        _bounded_text(item.get("message"), "message", MAX_MESSAGE_CHARS)
        slot = item.get("slot")
        if slot is not None and (isinstance(slot, bool) or not isinstance(slot, int)
                                 or slot < 0):
            raise PagesetError("Each button slot must be a non-negative integer.")
    return value


def _validated_changes(value) -> list:
    """Bound ``[{slot, label?, message?}]`` before it reaches the write path.

    ``label``/``message`` absent means "leave that as it is"; an empty message
    means "go back to speaking the label", so ``None`` and ``""`` are kept
    distinct here rather than collapsed the way ``_validated_items`` does.
    """
    if not isinstance(value, list):
        raise PagesetError("'changes' must be a list of button changes.")
    if len(value) > MAX_ITEMS:
        raise PagesetError(f"No more than {MAX_ITEMS} buttons can be changed at once.")
    changes = []
    for change in value:
        if not isinstance(change, dict):
            raise PagesetError("Each change must be a {slot, label, message} object.")
        slot = change.get("slot")
        if isinstance(slot, bool) or not isinstance(slot, int) or slot < 0:
            raise PagesetError("Each changed button slot must be a non-negative integer.")
        entry = {"slot": slot}
        if change.get("label") is not None:
            entry["label"] = _bounded_text(
                change.get("label"), "label", MAX_LABEL_CHARS, required=True
            )
        if change.get("message") is not None:
            entry["message"] = _bounded_text(
                change.get("message"), "message", MAX_MESSAGE_CHARS
            )
        changes.append(entry)
    return changes


def _validated_removals(value) -> list:
    if not isinstance(value, list):
        raise PagesetError("'removals' must be a list of button slots.")
    if len(value) > MAX_ITEMS:
        raise PagesetError(f"No more than {MAX_ITEMS} buttons can be removed at once.")
    for slot in value:
        if isinstance(slot, bool) or not isinstance(slot, int) or slot < 0:
            raise PagesetError("Each removed button slot must be a non-negative integer.")
    return value


def _validated_moves(value) -> list:
    """Bound ``[{slot, to}]`` before it reaches the write path."""
    if not isinstance(value, list):
        raise PagesetError("'moves' must be a list of button moves.")
    if len(value) > MAX_ITEMS:
        raise PagesetError(f"No more than {MAX_ITEMS} buttons can be moved at once.")
    moves = []
    for move in value:
        if not isinstance(move, dict):
            raise PagesetError("Each move must be a {slot, to} object.")
        for key in ("slot", "to"):
            slot = move.get(key)
            if isinstance(slot, bool) or not isinstance(slot, int) or slot < 0:
                raise PagesetError(
                    "Each moved button needs a non-negative 'slot' and 'to' cell."
                )
        moves.append({"slot": move["slot"], "to": move["to"]})
    return moves


def _validated_existing(value) -> list:
    if not isinstance(value, list):
        raise PagesetError("'existing' must be a list of button labels.")
    if len(value) > 100:
        raise PagesetError("No more than 100 existing button labels are allowed.")
    return [
        _bounded_text(label, "existing label", 80, required=True)
        for label in value
    ]


def _validated_labels(value, name: str, limit: int) -> list:
    """A bounded list of short label-shaped strings, for the AI steering lists.

    Rejected suggestions, kept ones, and style samples are all user text headed
    for a prompt, so each gets the same length and count bound rather than
    being trusted because it came from this app's own UI.
    """
    if value is None:
        return []
    if not isinstance(value, list):
        raise PagesetError(f"'{name}' must be a list of button labels.")
    if len(value) > limit:
        raise PagesetError(f"No more than {limit} '{name}' labels are allowed.")
    labels = [_bounded_text(label, f"{name} label", 120) for label in value]
    return [label for label in labels if label]


# Communicative functions a draft or topic-page item may carry; mirrors
# FUNCTIONS in static/state.js. "" means "no function" (a plain word button).
_DRAFT_FUNCTIONS = {"", "question", "comment", "positive", "negative", "personal"}

# Known preference keys the frontend remembers, and how each is validated.
# Unknown keys are dropped rather than rejected, so an older server tolerates
# a newer frontend's preferences file without failing the whole save.
_PREFERENCE_SCHEMA = {
    "provider": {"choices": {"tdsnap", "grid3", "file"}, "max_len": 20},
    "ai_engine": {"choices": {"auto", "ollama", "local"}, "max_len": 20},
    "ollama_host": {"max_len": 200},
    "ollama_model": {"max_len": 120},
    # The Wikipedia lookup is deliberately not remembered: it is the one setting
    # that sends anything off this computer, so it starts unticked every launch.
    "ai_style": {"bool": True},
    # Off until the person turns it on: the unfinished page is their own vocabulary,
    # and it is only ever written to disk if they asked for that.
    "draft_autosave": {"bool": True},
    "ai_model": {"max_len": 20},
    # How much guidance the person asked for on the welcome screen. It shapes
    # hints and which optional panels start open; it never hides a control.
    "experience": {"choices": {"new", "some", "expert"}, "max_len": 10},
    "tips_seen": {"bool": True},
}


def _validated_preferences(value) -> dict:
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise PagesetError("'preferences' must be an object.")
    result = {}
    for key, raw in value.items():
        spec = _PREFERENCE_SCHEMA.get(key)
        if spec is None:
            continue
        if spec.get("bool"):
            if isinstance(raw, bool):
                result[key] = raw
            continue
        if not isinstance(raw, str):
            continue
        text = raw.strip()[: spec.get("max_len", 200)]
        if "choices" in spec and text not in spec["choices"]:
            continue
        result[key] = text
    return result


def _validated_draft_items(value) -> list:
    if not isinstance(value, list):
        raise PagesetError("'draft.items' must be a list.")
    if len(value) > MAX_ITEMS:
        raise PagesetError(f"A draft can hold no more than {MAX_ITEMS} buttons.")
    items = []
    for item in value:
        if not isinstance(item, dict):
            raise PagesetError("Each draft item must be an object.")
        label = _bounded_text(item.get("label"), "draft item label", MAX_LABEL_CHARS, required=True)
        message = _bounded_text(item.get("message"), "draft item message", MAX_MESSAGE_CHARS)
        fn = item.get("fn") or ""
        if fn not in _DRAFT_FUNCTIONS:
            raise PagesetError("Each draft item's function is invalid.")
        slot = item.get("slot")
        if slot is not None and (
            isinstance(slot, bool) or not isinstance(slot, int) or slot < 0
        ):
            raise PagesetError("Each draft item's slot must be a non-negative integer.")
        query = _bounded_text(item.get("symbol_query"), "draft symbol query", MAX_LABEL_CHARS)
        items.append(
            {
                "label": label,
                "message": message or None,
                "fn": fn,
                "slot": slot,
                "symbol": bool(item.get("symbol", True)),
                "symbol_query": query or None,
            }
        )
    return items


# A saved template is the one thing in the settings file that is deliberate,
# reusable work rather than a convenience, so it is bounded on its own terms:
# enough for a real caseload, far short of anything that could bloat the file.
MAX_TEMPLATES = 50
MAX_TEMPLATE_NAME_CHARS = 60


def _validated_templates(value) -> Optional[list]:
    """Bound ``[{name, page_style, items}]``, or ``None`` to leave them alone.

    Absent means "unchanged": the draft autosave PUTs every few seconds and
    says nothing about templates, and it must not be able to wipe them. An
    explicit empty list is how they are cleared.
    """
    if value is None:
        return None
    if not isinstance(value, list):
        raise PagesetError("'templates' must be a list of saved templates.")
    if len(value) > MAX_TEMPLATES:
        raise PagesetError(f"No more than {MAX_TEMPLATES} templates can be saved.")
    templates = []
    names = set()
    for template in value:
        if not isinstance(template, dict):
            raise PagesetError("Each template must be an object.")
        name = _bounded_text(
            template.get("name"), "template name", MAX_TEMPLATE_NAME_CHARS, required=True
        )
        folded = name.casefold()
        if folded in names:
            raise PagesetError(f"Two templates cannot both be called {name!r}.")
        names.add(folded)
        style = template.get("page_style")
        if style not in {"words", "topic"}:
            raise PagesetError("Each template's page style must be 'words' or 'topic'.")
        saved_at = template.get("saved_at")
        if saved_at is not None:
            saved_at = _bounded_int(saved_at, "template saved_at", 0, 2**63 - 1)
        items = _validated_draft_items(template.get("items", []))
        if not items:
            raise PagesetError(f"Template {name!r} has no buttons to save.")
        templates.append({
            "name": name,
            "page_style": style,
            "saved_at": saved_at,
            "items": items,
        })
    return templates


def _validated_draft(value) -> Optional[dict]:
    """Bound and shape a draft, or drop it entirely if there's nothing in it.

    A draft with no items isn't worth resuming, so it collapses to ``None``
    rather than being stored and offered back to the user as empty.
    """
    if value is None:
        return None
    if not isinstance(value, dict):
        raise PagesetError("'draft' must be an object or null.")
    items = _validated_draft_items(value.get("items", []))
    if not items:
        return None
    provider = value.get("provider")
    if provider not in {"tdsnap", "grid3", "file", None}:
        raise PagesetError("'draft.provider' is invalid.")
    operation = value.get("operation")
    if operation not in {"existing", "new", None}:
        raise PagesetError("'draft.operation' is invalid.")
    page_style = value.get("page_style")
    if page_style not in {"words", "topic", None}:
        raise PagesetError("'draft.page_style' is invalid.")
    active_fn = value.get("active_fn") or ""
    if active_fn not in _DRAFT_FUNCTIONS:
        raise PagesetError("'draft.active_fn' is invalid.")
    return {
        "provider": provider,
        "operation": operation,
        "page_style": page_style,
        "active_fn": active_fn,
        "target_page": _bounded_text(
            value.get("target_page"), "draft.target_page", MAX_PAGE_NAME_CHARS
        ),
        "title": _bounded_text(value.get("title"), "draft.title", MAX_TITLE_CHARS),
        "items": items,
        "saved_at": time.time(),
    }


def _session_storage_bytes(exclude: str = "") -> int:
    """Bytes held by this process's open sessions.

    REL-021: this used to count every folder on disk, including ones left by
    crashes or by another copy of the app, so after a few crashes with large
    page sets every open was refused as "would exceed the storage limit".
    Leftovers are offered back or swept separately; they do not block work.
    """
    total = 0
    with _sessions_lock:
        live = {os.path.realpath(session["dir"]) for session in _sessions.values()}
    try:
        entries = os.scandir(_SESSION_ROOT)
    except OSError:
        return 0
    with entries:
        for entry in entries:
            if not entry.is_dir(follow_symlinks=False) or entry.path == exclude:
                continue
            if os.path.realpath(entry.path) not in live:
                continue
            for root, _, files in os.walk(entry.path):
                for name in files:
                    with contextlib.suppress(OSError):
                        total += os.path.getsize(os.path.join(root, name))
    return total


def release_session(session_id: str) -> None:
    with _sessions_lock:
        session = _sessions.pop(session_id, None)
    if session is not None:
        shutil.rmtree(session["dir"], ignore_errors=True)


def _has_unsaved_edits(session: dict) -> bool:
    return session.get("edits", 0) > session.get("saved_edits", 0)


def _max_age(session: dict) -> int:
    """How long an idle session is kept: unsaved edits are the only copy there is."""
    return UNSAVED_MAX_AGE if _has_unsaved_edits(session) else SESSION_MAX_AGE


def _mark_saved(session: dict, edits: Optional[int] = None) -> None:
    """Record that everything so far (or the first *edits* edits) was saved, on
    disk as well as in memory, so a rebuilt session does not claim unsaved
    changes (REL-021)."""
    session["saved_edits"] = session.get("edits", 0) if edits is None else edits
    with contextlib.suppress(OSError, KeyError):
        atomic_write(
            os.path.join(session["dir"], "saved.json"),
            json.dumps({"saved_edits": session["saved_edits"]}), prefix=".saved-",
        )


def _saved_edits_on_disk(session_dir: str) -> int:
    try:
        with open(os.path.join(session_dir, "saved.json"), encoding="utf-8") as handle:
            value = json.load(handle).get("saved_edits", 0)
        return value if isinstance(value, int) and value >= 0 else 0
    except (OSError, ValueError, AttributeError):
        return 0


def _make_room_for_a_session() -> None:
    """Close the least recently used sessions that have nothing left to save.

    Reloading the browser, or choosing a file again, starts a new session
    without the old one ever being closed. With a hard cap and no eviction,
    the fifth file opened in one run of the app was refused until a restart —
    even though every earlier session was an untouched copy nobody could get
    back to. A session holding edits that were never saved is kept.
    """
    with _sessions_lock:
        spare = sorted(
            (
                (session.get("last_access", 0), session_id)
                for session_id, session in _sessions.items()
                if not _has_unsaved_edits(session)
            ),
        )
        excess = len(_sessions) - MAX_ACTIVE_SESSIONS + 1
    for _, session_id in spare[:max(excess, 0)]:
        release_session(session_id)


def cleanup_sessions(*, keep_unsaved: bool = True) -> int:
    """Remove this process's temporary copies at exit; return how many were kept.

    REL-007: every working copy used to be deleted at exit, including ones
    holding edits that were never saved. Those are now kept on disk and
    offered at the next start (see ``recoverable_sessions``); everything
    else is removed as before.
    """
    with _sessions_lock:
        sessions = list(_sessions.values())
        _sessions.clear()
    kept = 0
    for session in sessions:
        if keep_unsaved and _has_unsaved_edits(session):
            kept += 1
            continue
        shutil.rmtree(session["dir"], ignore_errors=True)
    return kept


def unsaved_sessions() -> list:
    """Open sessions with edits that have not been saved."""
    with _sessions_lock:
        return [
            {"session_id": session_id, "filename": session.get("filename", ""),
             "edits": session.get("edits", 0)}
            for session_id, session in _sessions.items() if _has_unsaved_edits(session)
        ]


def recoverable_sessions() -> list:
    """Working copies on disk, not open in this process, with unsaved edits.

    What a previous run (closed, crashed or relaunched) left behind that is
    worth offering back. Read-only: nothing is opened or changed.
    """
    with _sessions_lock:
        live = {os.path.realpath(session["dir"]) for session in _sessions.values()}
    try:
        names = os.listdir(_SESSION_ROOT)
    except OSError:
        return []
    found = []
    for name in names:
        path = os.path.join(_SESSION_ROOT, name)
        if (
            not _SESSION_ID.fullmatch(name) or os.path.islink(path)
            or not os.path.isdir(path) or os.path.realpath(path) in live
        ):
            continue
        try:
            with open(os.path.join(path, "meta.json"), encoding="utf-8") as handle:
                meta = json.load(handle)
            edits = int(meta.get("edits", 0))
            filename = meta["filename"]
            modified = os.path.getmtime(os.path.join(path, "current"))
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            continue
        if edits > _saved_edits_on_disk(path) and isinstance(filename, str):
            found.append({"session_id": name, "filename": filename, "edits": edits,
                          "modified": modified})
    return sorted(found, key=lambda item: -item["modified"])


def clear_leftover_sessions() -> tuple[int, int]:
    """Delete working copies no open page set is using; return ``(removed, in_use)``.

    A closed page set removes its own copy, and so does quitting the app. What is
    left is whatever an app that was killed, or that crashed, could not clean up.
    This is what "Clear all saved data" reaches for. A copy that an open page set
    is editing right now is left alone, and counted, so the person can be told.
    """
    with _sessions_lock:
        in_use = {os.path.realpath(session["dir"]) for session in _sessions.values()}
    try:
        names = os.listdir(_SESSION_ROOT)
    except OSError:
        return 0, len(in_use)
    removed = 0
    for name in names:
        path = os.path.join(_SESSION_ROOT, name)
        if (
            not _SESSION_ID.fullmatch(name)
            or os.path.islink(path)
            or not os.path.isdir(path)
            or os.path.realpath(path) in in_use
        ):
            continue
        shutil.rmtree(path, ignore_errors=True)
        removed += 1
    return removed, len(in_use)


def _write_session_meta(session_dir: str, filename: str, baseline_warnings: list, edits: int) -> None:
    """Persist the bit of session state that isn't already in the sqlite copy.

    ``original``/``current`` on disk survive a server restart on their own;
    only the filename, baseline warnings, and edit count need a home. Written
    best-effort — a failure here degrades a restart back to today's "re-upload
    the file" rather than breaking the edit that triggered it.
    """
    payload = {"filename": filename, "baseline_warnings": baseline_warnings, "edits": edits}
    with contextlib.suppress(OSError):
        atomic_write(
            os.path.join(session_dir, "meta.json"), json.dumps(payload), prefix=".meta-"
        )


def _rehydrate_session(session_id: str):
    """Reconstruct an in-memory session record from its on-disk directory.

    ``_sessions`` lives in process memory, so a Flask restart — a crash, a
    port conflict, or a launcher killing a stale instance — used to turn
    every open file-mode session into "Unknown or expired session" even
    though the edited copy was sitting right there on disk. Returns ``None``
    (and lets the caller raise the usual error) when the directory, the
    edited copy, or its metadata is missing.
    """
    if not isinstance(session_id, str) or not _SESSION_ID.fullmatch(session_id):
        return None
    session_dir = os.path.join(_SESSION_ROOT, session_id)
    # Belt and braces behind the pattern above: the folder must be a direct child
    # of the session root, whatever a symlink or an odd platform path says.
    if os.path.dirname(os.path.realpath(session_dir)) != os.path.realpath(_SESSION_ROOT):
        return None
    current = os.path.join(session_dir, "current")
    meta_path = os.path.join(session_dir, "meta.json")
    if not os.path.isfile(current) or not os.path.isfile(meta_path):
        return None
    try:
        with open(meta_path, encoding="utf-8") as handle:
            meta = json.load(handle)
        filename = meta["filename"]
        baseline_warnings = meta.get("baseline_warnings", [])
        edits = int(meta.get("edits", 0))
        saved_edits = _saved_edits_on_disk(session_dir)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
        return None
    # A hand-edited or truncated meta file must read as "no session", not as a
    # record that fails later in a handler with a TypeError.
    if (
        not isinstance(filename, str)
        or not filename
        or not isinstance(baseline_warnings, list)
        or edits < 0
    ):
        return None
    session = {
        "dir": session_dir,
        "filename": filename,
        "baseline_warnings": baseline_warnings,
        "edits": edits,
        "saved_edits": min(saved_edits, edits),
        "last_access": time.time(),
        "lock": threading.Lock(),
    }
    with _sessions_lock:
        return _sessions.setdefault(session_id, session)


def _session_record(session_id: str) -> dict:
    """The live session record, rehydrated from disk when the process forgot it.

    Callers that need the record take it from here rather than indexing
    ``_sessions`` after ``_session_dir``: another request can close or expire
    the session between the two lookups, and the second one then raised a bare
    ``KeyError`` that surfaced as a 500 instead of the usual "expired" message.
    """
    _checked_session_id(session_id)
    with _sessions_lock:
        session = _sessions.get(session_id)
    if session is None:
        session = _rehydrate_session(session_id)
    if session is None:
        raise PagesetError("Unknown or expired session; re-upload the file.")
    if time.time() - session.get("last_access", 0) > _max_age(session):
        release_session(session_id)
        raise PagesetError("Unknown or expired session; re-upload the file.")
    session["last_access"] = time.time()
    with contextlib.suppress(OSError):
        os.utime(session["dir"], None)
    return session


def _session_dir(session_id: str) -> str:
    return _session_record(session_id)["dir"]


def _current_path(session_id: str) -> str:
    return os.path.join(_session_dir(session_id), "current")


def _read_current(session_id: str, read):
    """Run *read(current)* holding the session lock (REL-020, roadmap C8).

    The vocabulary and layout reads run in the background while the person
    works. On Windows, replacing a file that any handle has open fails, so a
    read that overlapped an edit's replace made the edit fail with "another
    program is using the file". Reads and replaces of one session's working
    copy now take turns.
    """
    session = _session_record(session_id)
    current = os.path.join(session["dir"], "current")
    with session["lock"]:
        return read(current)


def _ro_uri(path: str) -> str:
    """A read-only SQLite URI for *path* that survives '#', '%', '?' and spaces
    in folder names (REL-013)."""
    return sqlite_ro_uri(path)


def _is_gridset(path: str) -> bool:
    """True when a session's copy is a Grid 3 grid set rather than a TD Snap page set."""
    return not is_sqlite_file(path) and gridset.is_gridset_file(path)


def _list_pages(path: str):
    if _is_gridset(path):
        with gridset.GridsetFile(path) as source:
            return source.pages()
    conn = sqlite3.connect(_ro_uri(path), uri=True)
    conn.row_factory = sqlite3.Row
    try:
        return [
            {"id": row["Id"], "title": row["DisplayName"]}
            for row in conn.execute(
                "SELECT Id, COALESCE(NULLIF(Title, ''), 'Page ' || Id) AS "
                "DisplayName FROM Page WHERE PageType = 1 "
                "ORDER BY DisplayName COLLATE NOCASE"
            )
        ]
    finally:
        conn.close()


def _home_page_id(path: str) -> Optional[int]:
    """The page the page set opens on, when it names one and it is a vocabulary page.

    An exported file used to open on whichever page sorted first — in the
    Motor Plan set, "Accessories" — so a new topic page was offered a link from
    there. The home page is where somebody expects to start.
    """
    if _is_gridset(path):
        with gridset.GridsetFile(path) as source:
            return source.home_page_id()
    try:
        with contextlib.closing(sqlite3.connect(_ro_uri(path), uri=True)) as conn:
            row = conn.execute(
                "SELECT p.Id FROM Page p JOIN PageSetProperties s "
                "ON p.UniqueId = s.DefaultHomePageUniqueId WHERE p.PageType = 1 LIMIT 1"
            ).fetchone()
    except sqlite3.Error:
        return None
    return row[0] if row else None


def _page_state(path: str, page_id: int, include_buttons: bool = True) -> dict:
    """The grid, buttons, empty cells, and fingerprint of one page in a file session.

    This is the exported-file counterpart of ``live.inspect_page`` and answers
    the same questions the preview asks of TD Snap: how big is the grid, what is
    already on it, which cells are free, and has any of that changed since the
    review. The layout is chosen by ``builder.layout_for_page`` rather than a
    second copy of that rule, so the capacity the picker shows and the cells the
    writer fills can never disagree.

    Every existing button is reported locked. Changing and removing on the file
    path would need their own prior-content snapshot and rollback; until that
    exists, saying so plainly beats offering a control that does something else.

    *include_buttons* is off for the parent picker, which only needs a count and
    must keep working on a page set whose button tables this app cannot read.

    A Grid 3 grid set answers the same questions from its XML, and can say
    what every cell holds, so its plain speaking cells are editable.
    """
    if _is_gridset(path):
        with gridset.GridsetFile(path) as source:
            return source.page_state(page_id, include_buttons=include_buttons)
    with contextlib.closing(sqlite3.connect(_ro_uri(path), uri=True)) as conn:
        conn.row_factory = sqlite3.Row
        layout = builder.layout_for_page(conn, page_id, pageset.grid_dimension(conn))
        cols, rows = schema.parse_grid(layout["PageLayoutSetting"])
        state = {
            "grid": {"cols": cols, "rows": rows},
            "free_slots": builder.free_slots(conn, layout),
        }
        if not include_buttons:
            return state
        page = conn.execute(
            "SELECT Id, Title FROM Page WHERE Id = ? AND PageType = 1", (page_id,)
        ).fetchone()
        if page is None:
            raise PagesetError("That page is not in this page set.")
        buttons: list[dict] = []
        for row in conn.execute(
            "SELECT button.Label AS Label, button.Message AS Message, "
            "placement.GridPosition AS GridPosition "
            "FROM ElementPlacement placement "
            "JOIN ElementReference ref ON ref.Id = placement.ElementReferenceId "
            "JOIN Button button ON button.ElementReferenceId = ref.Id "
            "WHERE placement.PageLayoutId = ? AND placement.Visible = 1",
            (layout["Id"],),
        ):
            label = (row["Label"] or "").strip()
            if not label:
                continue
            col, grid_row = schema.parse_grid_position(row["GridPosition"])
            buttons.append({
                "slot": grid_row * cols + col,
                "label": label,
                "message": (row["Message"] or "").strip() or None,
                "function": None,
                "symbol": False,
                "editable": False,
                "locked_reason": "AAC Editor only adds buttons in exported files.",
            })
        buttons.sort(key=lambda button: button["slot"])
    payload = json.dumps(
        [[button["slot"], button["label"]] for button in buttons],
        ensure_ascii=False, separators=(",", ":"),
    )
    return {
        **state,
        "page": page["Title"] or f"Page {page_id}",
        "buttons": buttons,
        "content_readable": False,
        "fingerprint": hashlib.sha256(payload.encode("utf-8")).hexdigest(),
    }


def _free_cells(path: str, page_id: int) -> int:
    """How many empty grid cells *page_id* has (for the parent picker)."""
    try:
        return len(_page_state(path, page_id, include_buttons=False)["free_slots"])
    except PagesetError:
        return 0


def _new_session_dir() -> tuple[str, str]:
    _private_dir(_SESSION_ROOT)
    cleanup_stale_sessions()
    _make_room_for_a_session()
    with _sessions_lock:
        if len(_sessions) >= MAX_ACTIVE_SESSIONS:
            raise PagesetError(
                f"{MAX_ACTIVE_SESSIONS} page sets are open with edits that have not been "
                "saved yet. Save the edited copies you want to keep, then restart AAC "
                "Editor to open another."
            )
    session_id = secrets.token_urlsafe(16)
    session_dir = os.path.join(_SESSION_ROOT, session_id)
    os.makedirs(session_dir, mode=0o700, exist_ok=True)
    return session_id, session_dir


def _register_session(session_id: str, session_dir: str, filename: str) -> dict:
    """Validate the uploaded/opened file and activate the session.

    Any failure removes the session directory so rejected files don't pile up
    in the temp dir until the 24-hour cleanup.
    """
    original = os.path.join(session_dir, "original")
    try:
        expected_bytes = os.path.getsize(original) * 2
        if (_session_storage_bytes(exclude=session_dir) + expected_bytes
                > MAX_SESSION_STORAGE_BYTES):
            raise PagesetError(
                "Opening this page set would exceed the temporary storage limit."
            )
        kind = formats.require_supported(original, filename)
        if kind == formats.GRIDSET:
            return _register_gridset(session_id, session_dir, filename)
        probe = Pageset(original, working_copy=os.path.join(session_dir, "probe"))
        try:
            schema_version = probe.schema_version
            cols, rows = probe.grid_dimension()
            baseline = validate.validate_pageset(probe.conn)
        finally:
            probe.close()
        os.replace(
            os.path.join(session_dir, "probe"), os.path.join(session_dir, "current")
        )
    except Exception:
        shutil.rmtree(session_dir, ignore_errors=True)
        raise

    with _sessions_lock:
        _sessions[session_id] = {
            "dir": session_dir,
            "filename": filename,
            "baseline_warnings": baseline["warnings"],
            "edits": 0,
            "last_access": time.time(),
            "lock": threading.Lock(),  # one edit at a time per session
        }
    _write_session_meta(session_dir, filename, baseline["warnings"], 0)
    return {
        "ok": True,
        "session_id": session_id,
        "filename": filename,
        "format": formats.SPS,
        "schema_version": schema_version,
        "grid": {"cols": cols, "rows": rows},
        "pages": _list_pages(os.path.join(session_dir, "current")),
        "home_page_id": _home_page_id(os.path.join(session_dir, "current")),
        "baseline_problems": baseline["problems"],
    }


def _register_gridset(session_id: str, session_dir: str, filename: str) -> dict:
    """The Grid 3 half of ``_register_session``: read it once, then activate it."""
    original = os.path.join(session_dir, "original")
    current = os.path.join(session_dir, "current")
    summary = gridset.describe(original)
    shutil.copyfile(original, current)
    with _sessions_lock:
        _sessions[session_id] = {
            "dir": session_dir,
            "filename": filename,
            "baseline_warnings": [],
            "edits": 0,
            "last_access": time.time(),
            "lock": threading.Lock(),
        }
    _write_session_meta(session_dir, filename, [], 0)
    return {
        "ok": True,
        "session_id": session_id,
        "filename": filename,
        "schema_version": None,
        **summary,
        "baseline_problems": [],
        "limits": gridset.limits(),
    }


def open_path(path: str) -> dict:
    """Open a page-set file from disk into a fresh session."""
    if not os.path.isfile(path):
        raise PagesetError(f"{path!r} does not exist or is not a file.")
    session_id, session_dir = _new_session_dir()
    try:
        shutil.copyfile(path, os.path.join(session_dir, "original"))
        # Where it was opened from, so a save can refuse to write over it
        # (REL-006). Kept beside the working copy, never logged.
        atomic_write(
            os.path.join(session_dir, "source.json"),
            json.dumps({"path": os.path.realpath(path)}), prefix=".source-",
        )
        return _register_session(session_id, session_dir, os.path.basename(path))
    except Exception:
        shutil.rmtree(session_dir, ignore_errors=True)
        raise


def edited_filename(session_id: str) -> str:
    """Suggested name for the edited copy."""
    session = _session_record(session_id)  # raises, and rehydrates from disk, as needed
    base, ext = os.path.splitext(session["filename"])
    return f"{base}.edited{ext or _default_extension(session_id)}"


def _default_extension(session_id: str) -> str:
    return ".gridset" if _is_gridset(_current_path(session_id)) else ".sps"


def _source_path(session_id: str) -> Optional[str]:
    """The file a natively opened session came from, if it was recorded."""
    try:
        with open(os.path.join(_session_dir(session_id), "source.json"), encoding="utf-8") as h:
            path = json.load(h).get("path")
    except (OSError, ValueError, AttributeError, PagesetError):
        return None
    return path if isinstance(path, str) and path else None


def _same_file(first: str, second: str) -> bool:
    """The guard Pageset.save_as uses: samefile, else normalised real paths."""
    try:
        return os.path.samefile(first, second)
    except OSError:
        return (
            os.path.normcase(os.path.realpath(first))
            == os.path.normcase(os.path.realpath(second))
        )


def _file_digest(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _check_saved_copy(saved: str, current: str) -> None:
    """Re-open the saved copy and check it before "saved" is shown (F10).

    It must be byte-for-byte the working copy, and must open as what it is:
    a sound SQLite database for a TD Snap page set, a readable zip for a grid
    set.
    """
    if _file_digest(saved) != _file_digest(current):
        raise PagesetError(
            "The saved copy does not match the edited working copy. Save again; "
            "the working copy is unchanged.", code="SAVE_INVALID",
        )
    try:
        if is_sqlite_file(saved):
            with contextlib.closing(sqlite3.connect(_ro_uri(saved), uri=True)) as conn:
                result = conn.execute("PRAGMA quick_check").fetchone()
                if not result or result[0] != "ok":
                    raise PagesetError("quick_check failed")
        else:
            with zipfile.ZipFile(saved) as archive:
                if archive.testzip() is not None:
                    raise PagesetError("zip entry failed")
    except (sqlite3.Error, zipfile.BadZipFile, OSError, PagesetError) as exc:
        raise PagesetError(
            "The saved copy could not be re-opened cleanly. Save again to a different "
            "place; the working copy is unchanged.", code="SAVE_INVALID",
        ) from exc


def save_current_as(session_id: str, dest_path: str) -> None:
    """Write the current session copy to *dest_path*, then check it.

    REL-006: this used to copy over whatever path the native dialog returned,
    including the file the session was opened from, despite the promise in
    docs/IMPORT_SAFETY.md that only a separate file is ever written. The
    source is now refused, and the saved copy is re-opened and checked
    before success is reported.
    """
    current = _current_path(session_id)
    if not os.path.exists(current):
        raise PagesetError("Nothing to save yet; re-upload the file.", code="SESSION_EXPIRED")
    source = _source_path(session_id)
    if source and os.path.exists(dest_path) and _same_file(source, dest_path):
        raise PagesetError(
            "That is the original file. AAC Editor never saves over it, so the "
            "original stays as it was. Choose a different name, such as the "
            f"suggested {os.path.basename(edited_filename(session_id))!r}.",
            code="SAVE_SAME_AS_SOURCE",
        )
    try:
        atomic_copy(current, dest_path, prefix=".aac-editor-")
    except PermissionError as exc:
        raise PagesetError(
            "The file could not be saved there: it is open in another program or the "
            "folder is read-only. Close it or choose another folder; the working copy "
            "is unchanged.", code="SAVE_LOCKED",
        ) from exc
    _check_saved_copy(dest_path, current)
    session = _sessions.get(session_id)
    if session is not None:
        _mark_saved(session)


def _error_fields(exc) -> dict:
    """Code, outcome and operation ID for an error reply.

    The code and outcome come from the exception (errors.code_of and
    errors.outcome_of), never from its message, so the browser can choose a
    message and the user can quote the reference.
    """
    op = _current_op()
    if op is not None:
        op.fail(exc)
    return {
        "code": errors.code_of(exc),
        "outcome": errors.outcome_of(exc),
        "op": op.id if op is not None else None,
    }


@app.errorhandler(PagesetError)
def _pageset_error(exc):
    return jsonify({"ok": False, "error": str(exc), **_error_fields(exc)}), 400


@app.errorhandler(HTTPException)
def _http_error(exc):
    if not request.path.startswith("/api/"):
        return exc
    op = _current_op()
    return jsonify({"ok": False, "error": exc.description, "code": "REFUSED",
                    "outcome": errors.REFUSED, "op": op.id if op else None}), exc.code


@app.errorhandler(Exception)
def _unexpected_error(exc):
    """Anything nobody anticipated — a COM error from Windows automation, say.

    Flask's default is an HTML error page, which the browser can only report as
    "Unexpected response from the app (500)". Say what kind of failure it was,
    in a sentence the user can act on, and keep the full traceback in the log.
    """
    app.logger.exception("Unhandled error in %s", request.path)
    # E1: the raw exception text used to be shown ("Something unexpected went
    # wrong (...). Try again."). It can name a file or a button and tells the
    # person nothing they can act on; its class and code go to the log and
    # the support report, and the browser builds the rest of the message
    # (what changed, is it safe, what next) from the outcome.
    return jsonify({
        "ok": False,
        "error": "AAC Editor ran into a problem it does not recognise.",
        **_error_fields(exc),
    }), 500


# Browser features this app never uses, switched off so nothing on the page can
# ask for them.
_DENIED_FEATURES = (
    "camera", "microphone", "geolocation", "payment", "usb", "serial", "bluetooth",
    "hid", "midi", "magnetometer", "gyroscope", "accelerometer", "display-capture",
)


@app.after_request
def _security_headers(response):
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
        "img-src 'self' data:; connect-src 'self'; object-src 'none'; "
        "base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
    )
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["Cross-Origin-Opener-Policy"] = "same-origin"
    response.headers["Cross-Origin-Resource-Policy"] = "same-origin"
    response.headers["X-Permitted-Cross-Domain-Policies"] = "none"
    response.headers["Permissions-Policy"] = ", ".join(f"{name}=()" for name in _DENIED_FEATURES)
    if request.path.startswith("/api/"):
        # Everything the API returns is somebody's vocabulary, a draft or a saved
        # template. no-store keeps the browser, or the embedded browser, from
        # writing any of it to its own cache on disk.
        response.headers["Cache-Control"] = "no-store"
    return response


# Loopback names a request to this local server may legitimately carry. A
# request with any other Host reached us through DNS rebinding (a hostile
# domain resolving to 127.0.0.1), which would make the attacker's page
# same-origin with this server and able to read the API token.
_ALLOWED_HOSTNAMES = {"127.0.0.1", "localhost", "::1"}


@app.before_request
def _require_loopback_host():
    try:
        hostname = urllib.parse.urlsplit(f"//{request.host}").hostname or ""
    except ValueError:
        hostname = ""
    if hostname.lower() not in _ALLOWED_HOSTNAMES:
        return jsonify(
            {"ok": False,
             "error": "This local app only answers to 127.0.0.1/localhost."}
        ), 403
    return None


# Everything under these prefixes talks to another app's window, so every request
# to it needs the per-run token, reads included. Reading a TD Snap page can
# navigate TD Snap to it, so a web page that only makes the browser fetch one of
# these URLs (an <img>, a no-cors fetch) could otherwise move somebody's AAC app
# to another page. A request that must carry the token cannot be forged that
# way: a page on another origin can neither read the token nor send the header.
_AUTOMATION_PREFIXES = ("/api/tdsnap/", "/api/grid3/")

# Requests that cannot carry the token, and why that is safe:
# * /api/focus is how a second launch asks the running copy to raise its window.
#   It has no input and no effect beyond bringing a window forward.
# * the live .obz export is a plain browser download, which cannot carry a header.
#   It only reads, and the page that triggers a download cannot read what arrives.
_TOKEN_FREE = {"/api/focus", "/api/tdsnap/export.obz"}
# Reads that need the token even though they are GETs. /api/diagnostics probes
# both AAC apps; without a token any web page could trigger it with an <img>
# and stall live editing (REL-024). The diagnostic-mode state is the user's.
_TOKEN_READS = {"/api/diagnostics", "/api/diagnostic-mode"}


def _needs_token() -> bool:
    path = request.path
    if request.method == "OPTIONS" or path in _TOKEN_FREE:
        return False
    if request.method in ("POST", "PUT", "DELETE") or path.startswith("/api/ai/"):
        return True
    if path in _TOKEN_READS:
        return True
    return path.startswith(_AUTOMATION_PREFIXES)


@app.before_request
def _require_api_token():
    if not _needs_token():
        return None
    supplied = request.headers.get("X-TDSnap-Token", "")
    if not secrets.compare_digest(supplied.encode("utf-8"), API_TOKEN.encode("utf-8")):
        oplog.record(kind="request.token", outcome=errors.REFUSED, code="TOKEN_STALE")
        return jsonify(
            {"ok": False, "error": "Missing or invalid API token; reload the page.",
             "code": "TOKEN_STALE", "outcome": errors.REFUSED}
        ), 403
    return None


# Requests recorded as operations in the local log (REL-025). Every write is
# one, and so are the reads a person waits on. Background polls and the
# settings autosave are not: they would bury the operations that matter.
_LOGGED_READS = {
    "/api/tdsnap/page-layout", "/api/grid3/page-layout", "/api/tdsnap/vocabulary",
    "/api/pageset/<session_id>/vocabulary", "/api/pageset/<session_id>/download",
    "/api/grid3/status",
}
_UNLOGGED_WRITES = {"/api/settings", "/api/focus", "/api/diagnostic-mode"}


def _operation_kind(rule: str) -> str:
    """"post:pageset.x.page.x.buttons" from a route template: no IDs, no names."""
    shape = re.sub(r"<[^>]+>", "x", rule).strip("/").replace("/", ".")
    if shape.startswith("api."):
        shape = shape[4:]
    return f"{request.method.lower()}:{shape}"[:64]


def _operation_app(rule: str) -> Optional[str]:
    for app_name in ("tdsnap", "grid3", "pageset", "obf", "ai"):
        if rule.startswith(f"/api/{app_name}"):
            return app_name
    return None


@app.before_request
def _begin_operation():
    rule = request.url_rule.rule if request.url_rule is not None else ""
    if not rule.startswith("/api/"):
        return None
    logged = (
        (request.method in ("POST", "PUT", "DELETE") and rule not in _UNLOGGED_WRITES)
        or rule in _LOGGED_READS
        # A status read the person asked for (connect), not the live poll.
        or (rule == "/api/tdsnap/status" and not request.headers.get("X-TDSnap-Brief"))
    )
    if logged:
        g.op = oplog.Operation(_operation_kind(rule), _operation_app(rule))
        request_id = request.headers.get("X-AAC-Request", "")
        if _REQUEST_ID.fullmatch(request_id):
            g.request_id = request_id
            _remember_result(request_id, {"done": False, "op": g.op.id})
    return None


# H-14 / roadmap C9: a write whose response is lost (the connection dropped,
# the browser gave up) used to leave the person with "isn't responding, try
# again", although the edit may have landed. The browser names each write
# with a random request ID; its outcome is kept here, briefly, so the browser
# can ask what happened instead of guessing or retrying.
_REQUEST_ID = re.compile(r"[A-Za-z0-9-]{8,64}")
_RESULTS_KEPT = 50
_results: dict = {}
_results_lock = threading.Lock()


def _remember_result(request_id: str, result: dict) -> None:
    with _results_lock:
        _results[request_id] = result
        while len(_results) > _RESULTS_KEPT:
            _results.pop(next(iter(_results)))


@app.get("/api/operation-result/<request_id>")
def operation_result(request_id):
    """What became of a write whose response never arrived."""
    if not _REQUEST_ID.fullmatch(request_id or ""):
        raise PagesetError("Unknown request.")
    with _results_lock:
        result = _results.get(request_id)
    if result is None:
        return jsonify({"ok": True, "known": False})
    return jsonify({"ok": True, "known": True, **result})


@app.after_request
def _end_operation(response):
    op = _current_op()
    if op is None:
        return response
    response.headers["X-AAC-Op"] = op.id
    outcome = op.outcome
    if outcome is None and response.is_json and response.status_code < 400:
        body = response.get_json(silent=True) or {}
        reported = body.get("outcome") if isinstance(body, dict) else None
        outcome = reported if reported in errors.OUTCOMES else None
    if outcome is None:
        outcome = "ok" if response.status_code < 400 else errors.REFUSED
    op.finish(outcome, status=response.status_code)
    request_id = g.get("request_id")
    if request_id:
        _remember_result(request_id, {
            "done": True, "op": op.id, "outcome": outcome, "code": op.code,
            "succeeded": response.status_code < 400,
        })
    return response


@app.get("/api/health")
def health():
    return jsonify({"ok": True, "app": APP_ID, "version": __version__})


@app.get("/api/config")
def config():
    return jsonify(
        {"ok": True, "token": API_TOKEN, "native": _runtime["native"],
         "elevated": grid3.is_elevated(), "version": __version__}
    )


@app.get("/api/diagnostics")
def diagnostics_report():
    """Environment facts and recent operation records for a bug report —
    never page-set content.

    REL-024: this used to run the whole report, model hashing and the Ollama
    probe included, on the automation thread under the live lock, without a
    token. Now it needs the token; the app and AI facts are gathered on this
    request thread; and TD Snap and Grid 3 are only probed if the automation
    thread is free within a moment, so a report never stalls a live edit and a
    hung edit never stops a report being made.
    """
    native = _runtime["native"]
    if _LIVE_LOCK.acquire(timeout=2):
        try:
            live_facts = _AUTOMATION.run(diagnostics.live_report, deadline=READ_DEADLINE_SECONDS)
        except Exception as exc:  # the report must still be produced
            live_facts = {"tdsnap": {"probe_failed": type(exc).__name__},
                          "grid3": {"probe_failed": type(exc).__name__}}
        finally:
            _LIVE_LOCK.release()
    else:
        busy = {"probe_skipped": "busy"}
        live_facts = {"tdsnap": busy, "grid3": busy}
    data = diagnostics.report(native, live_facts=live_facts)
    return jsonify({"ok": True, "report": data, "text": diagnostics.as_text(data)})


@app.get("/api/diagnostic-mode")
def get_diagnostic_mode():
    return jsonify({"ok": True, **oplog.diagnostic_status()})


@app.put("/api/diagnostic-mode")
def put_diagnostic_mode():
    """Switch diagnostic mode (step records in the log) on for 24 hours, or off."""
    enabled = _json_payload().get("enabled")
    if not isinstance(enabled, bool):
        raise PagesetError("'enabled' must be true or false.")
    return jsonify({"ok": True, **oplog.set_diagnostic(enabled)})


@app.get("/api/settings")
def get_settings():
    """Remembered preferences and any recoverable draft, never page-set content.

    Preferences go back through the same filter they are saved with, so a key
    this version does not know (one an older version wrote, say) is never shown.
    A draft left by an older version is still returned once, so the person can
    resume or discard it rather than losing it unseen.
    """
    try:
        data = settings.load()
    except OSError as exc:
        # The file exists but cannot be read (locked by a sync client, or its
        # permissions changed). Saying so beats a generic error, and nothing
        # treats the saved work as empty (doc 02 minor finding).
        raise PagesetError(
            "AAC Editor could not read its saved settings just now. They have not "
            "been changed. Close anything that might have the file open, then reload.",
            code="REFUSED",
        ) from exc
    return jsonify({
        "ok": True,
        "preferences": _validated_preferences(data["preferences"]),
        "draft": data["draft"],
        "templates": data["templates"],
        # Where the files are, so the "What AAC Editor saves" panel can say so and
        # a person can open the folder and look for themselves.
        "folder": os.path.dirname(settings.settings_path()),
        "working_copies_folder": _SESSION_ROOT,
    })


@app.put("/api/settings")
def put_settings():
    """Save preferences and/or a draft. Only reached when the user changes a
    preference or is composing something worth recovering — a fresh install
    never calls this, so it never creates the file."""
    payload = _json_payload()
    preferences = _validated_preferences(payload.get("preferences"))
    draft = _validated_draft(payload.get("draft"))
    templates = _validated_templates(payload.get("templates"))
    if not preferences.get("draft_autosave", False):
        # An unfinished page is the person's own vocabulary. It is written to disk
        # only when they have turned that on, whatever the browser sends, so a
        # bug in the page can never quietly start keeping it.
        draft = None
    settings.save(preferences, draft, templates)
    return jsonify({"ok": True})


@app.delete("/api/settings")
def delete_settings():
    """Clear all saved data: the disclosure panel's "Clear all" control.

    That is the settings file *and* any temporary working copy of a page set that
    a closed or crashed session left behind. A page set that is open right now is
    in use, so it stays until it is closed; the reply says how many.
    """
    settings.clear()
    oplog.clear()
    grid3.clear_backups()
    removed, in_use = clear_leftover_sessions()
    return jsonify({"ok": True, "working_copies_removed": removed, "working_copies_open": in_use})


def busy_reason() -> Optional[str]:
    """Why quitting now would abandon work in progress, or None."""
    if _LIVE_LOCK.locked():
        return "An edit to the AAC app is running. Wait for it to finish, then quit."
    return None


@app.post("/api/quit")
def quit_app():
    """Stop the app, unless that would abandon work (REL-007).

    The automation thread is a daemon: quitting mid-edit used to stop the
    sequence wherever it was, leaving TD Snap or Grid 3 in edit mode with
    part of the edit applied and no rollback. Quit is refused while an edit
    runs. With unsaved file edits it asks first (``force``), and those
    working copies are kept and offered at the next start.
    """
    shutdown = _runtime.get("shutdown")
    if shutdown is None:
        raise PagesetError("The app wasn't started in a stoppable mode.")
    busy = busy_reason()
    if busy:
        return jsonify({"ok": False, "error": busy, "code": "BUSY",
                        "outcome": errors.REFUSED}), 409
    payload = request.get_json(silent=True) or {}
    unsaved = unsaved_sessions()
    if unsaved and payload.get("force") is not True:
        return jsonify({
            "ok": False, "code": "UNSAVED", "outcome": errors.REFUSED,
            "unsaved": [{"filename": item["filename"], "edits": item["edits"]}
                        for item in unsaved],
            "error": "There are edits to an exported file that have not been saved. "
                     "They will be kept and offered the next time AAC Editor starts.",
        }), 409
    threading.Timer(0.3, shutdown).start()
    return jsonify({"ok": True, "kept": len(unsaved)})


@app.post("/api/live/reconnect")
def live_reconnect():
    """The person has checked the page after a stopped edit; allow edits again."""
    if _AUTOMATION.busy_with_abandoned_job():
        raise PagesetError(
            "The AAC app is still not responding. Close it, open it again, then reconnect.",
            code="AUTOMATION_DEADLINE",
        )
    _live_lock_state["op"] = None
    return jsonify({"ok": True})


@app.get("/api/interrupted")
def list_interrupted():
    """Live edits an earlier run started and never finished (doc 04 L15)."""
    return jsonify({"ok": True, "edits": oplog.interrupted()})


@app.post("/api/interrupted/ack")
def acknowledge_interrupted():
    oplog.acknowledge_interrupted()
    return jsonify({"ok": True})


@app.get("/api/pageset/recoverable")
def list_recoverable():
    """Edited copies a previous run left unsaved, newest first."""
    return jsonify({"ok": True, "sessions": recoverable_sessions()})


@app.post("/api/focus")
def focus():
    handler = _runtime.get("focus")
    if handler is not None:
        handler()
    return jsonify({"ok": True, "focused": handler is not None})


@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


@app.get("/api/tdsnap/status")
def live_status():
    if request.headers.get("X-TDSnap-Brief") == "1":
        # The brief status is the browser's background poll. It must never
        # queue behind an edit or a page read the user is waiting on: every
        # poll that waited would hold the next user request up in turn, until
        # one ran past the browser's deadline and the app looked broken. When
        # TD Snap is already being driven, say so and let the next poll ask.
        if not _LIVE_LOCK.acquire(blocking=False):
            return jsonify({"ok": True, "busy": True})
        try:
            status = _AUTOMATION.run(
                lambda: live.status(False), deadline=READ_DEADLINE_SECONDS)
        finally:
            _LIVE_LOCK.release()
        return jsonify({"ok": True, **status})
    status = _drive(live.status)
    return jsonify({"ok": True, **status})


@app.post("/api/tdsnap/launch")
def live_launch():
    return jsonify({"ok": True, **_drive(live.launch)})


@app.get("/api/tdsnap/page-layout")
def live_page_layout():
    page = request.args.get("page")
    if page is not None:
        page = _bounded_text(page, "page", MAX_PAGE_NAME_CHARS, required=True)
    return jsonify({"ok": True, **_drive(lambda: live.inspect_page(page))})


@app.post("/api/tdsnap/edit-plan")
def live_execute_plan():
    if request.headers.get("X-TDSnap-Editor") != "1":
        raise PagesetError("Direct TD Snap edits must start in this app.")
    payload = _json_payload()
    # "edit_page" carries additions, changes, moves, and removals together, so
    # one review and one rollback cover the whole edit. The older add-only name
    # stays accepted and behaves identically.
    if payload.get("operation") not in {"add_to_existing_page", "edit_page"}:
        raise PagesetError("This edit operation is not supported yet.")
    items = _validated_items(payload.get("items", []))
    changes = _validated_changes(payload.get("changes", []))
    removals = _validated_removals(payload.get("removals", []))
    moves = _validated_moves(payload.get("moves", []))
    page = _bounded_text(
        payload.get("page"), "page", MAX_PAGE_NAME_CHARS, required=True
    )
    fingerprint = _bounded_text(payload.get("fingerprint"), "fingerprint", 256)
    def edit():
        report = live.apply_page_edits(
            page, items, changes, removals, moves, fingerprint or None
        )
        report["undo"] = live.last_edit()
        return report

    report = _drive(edit)
    return jsonify({"ok": True, **report})


@app.post("/api/tdsnap/batch")
def live_execute_batch():
    """Apply several reviewed page edits in one run, one page at a time.

    Each queued entry is validated exactly as a single-page edit is — the
    batch adds no new way to describe an edit, only a way to sequence several.
    """
    if request.headers.get("X-TDSnap-Editor") != "1":
        raise PagesetError("Direct TD Snap edits must start in this app.")
    payload = _json_payload()
    entries = payload.get("entries")
    if not isinstance(entries, list):
        raise PagesetError("'entries' must be a list of queued page edits.")
    if len(entries) > live.MAX_BATCH_PAGES:
        raise PagesetError(
            f"No more than {live.MAX_BATCH_PAGES} pages can be applied in one go."
        )
    queued = []
    for entry in entries:
        if not isinstance(entry, dict):
            raise PagesetError("Each queued page must be an object.")
        queued.append({
            "page": _bounded_text(
                entry.get("page"), "page", MAX_PAGE_NAME_CHARS, required=True
            ),
            "items": _validated_items(entry.get("items", [])),
            "changes": _validated_changes(entry.get("changes", [])),
            "removals": _validated_removals(entry.get("removals", [])),
            "moves": _validated_moves(entry.get("moves", [])),
            "fingerprint": _bounded_text(entry.get("fingerprint"), "fingerprint", 256)
            or None,
        })
    def batch():
        report = live.apply_batch(queued)
        report["undo"] = live.last_edit()
        return report

    report = _drive(batch)
    return jsonify({"ok": True, **report})


@app.get("/api/tdsnap/vocabulary")
def live_vocabulary():
    """Every label in the open page set, for advisory duplicate checking.

    Read once per connection; the browser answers "where else does this word
    live?" from it. Advisory only — a page set this cannot read reports
    ``available: false`` and nothing downstream is blocked by it.
    """
    return jsonify({"ok": True, **_drive(live.vocabulary)})


@app.get("/api/tdsnap/last-edit")
def live_last_edit():
    """What "Undo my last change" would do, or ``null`` when there is nothing.

    The retained edit lives in the server process, so this survives a browser
    reload while — deliberately — not surviving a restart of the app itself.
    """
    return jsonify({"ok": True, "undo": _drive(live.last_edit)})


@app.delete("/api/tdsnap/last-edit")
def live_forget_last_edit():
    """Stop offering the undo — used when a session is torn down."""
    _drive(live.forget_last_edit)
    return jsonify({"ok": True})


@app.post("/api/tdsnap/undo")
def live_undo():
    # Same custom header as every other TD Snap mutation: it forces a
    # cross-origin preflight so no other page can drive this one.
    if request.headers.get("X-TDSnap-Editor") != "1":
        raise PagesetError("Direct TD Snap edits must start in this app.")
    def undo():
        report = live.undo_last_edit()
        report["undo"] = live.last_edit()
        return report

    report = _drive(undo)
    return jsonify({"ok": True, **report})


@app.post("/api/tdsnap/page")
def live_add_page():
    # Custom header forces a cross-origin preflight, preventing arbitrary web
    # pages from driving this localhost-only mutation endpoint.
    if request.headers.get("X-TDSnap-Editor") != "1":
        raise PagesetError("Direct TD Snap edits must start in this app.")
    payload = _json_payload()
    items = _validated_items(payload.get("items", []))
    title = _bounded_text(
        payload.get("title"), "title", MAX_TITLE_CHARS, required=True
    )
    parent = _bounded_text(
        payload.get("parent", live.DEFAULT_PARENT),
        "parent", MAX_PAGE_NAME_CHARS, required=True,
    )
    report = _drive(lambda: live.add_topic_page(title, items, parent))
    report["warnings"] = [warning for warning in report["warnings"] if warning]
    return jsonify({"ok": True, **report})


@app.get("/api/grid3/status")
def grid3_status():
    """Grid 3's capability facts, plus what to say about them.

    ``guidance`` is the decision: one state, one sentence, the single next
    thing the user can do, and the standing limits of live Grid 3 editing.
    The browser renders that rather than assembling its own sentence out of
    five booleans — see grid3.explain.
    """
    include_layout = request.args.get("layout") == "1"
    result = _drive(lambda: grid3.status(include_layout=include_layout))
    return jsonify({"ok": True, **result, "guidance": grid3.explain(result)})


@app.get("/api/grid3/page-layout")
def grid3_page_layout():
    result = _drive(grid3.inspect_page)
    return jsonify({"ok": True, **result})


@app.post("/api/grid3/probe")
def grid3_probe():
    if request.headers.get("X-AAC-Editor") != "grid3":
        raise PagesetError("The Grid 3 compatibility check must start in this app.")
    result = _drive(grid3.probe_accessibility)
    return jsonify({"ok": True, **result})


@app.post("/api/grid3/edit-plan")
def grid3_execute_plan():
    # The token middleware authenticates this elevated mutation. This custom
    # header additionally forces a browser cross-origin preflight.
    if request.headers.get("X-AAC-Editor") != "grid3":
        raise PagesetError("Direct Grid 3 edits must start in this app.")
    payload = _json_payload()
    operation = payload.get("operation")
    # The same three operations TD Snap accepts, carrying the same payloads.
    if operation not in {"add_to_existing_page", "edit_page", "create_page"}:
        raise PagesetError(
            "AAC Editor can add, change, move and remove speaking cells on the open "
            "Grid 3 grid, undo that, and create a linked grid. Nothing else is "
            "supported for Grid 3 yet."
        )
    items = _validated_items(payload.get("items", []))
    fingerprint = _bounded_text(payload.get("fingerprint"), "fingerprint", 256)
    if operation == "create_page":
        title = _bounded_text(payload.get("title"), "title", MAX_TITLE_CHARS, required=True)
        report = _drive(
            lambda: grid3.add_topic_page(title, items, fingerprint=fingerprint or None)
        )
        return jsonify({"ok": True, **report})
    changes = _validated_changes(payload.get("changes", []))
    removals = _validated_removals(payload.get("removals", []))
    moves = _validated_moves(payload.get("moves", []))
    def edit():
        report = grid3.edit_page(items, changes, removals, moves, fingerprint or None)
        report["undo"] = grid3.last_edit()
        return report

    report = _drive(edit)
    return jsonify({"ok": True, **report})


@app.post("/api/grid3/undo")
def grid3_undo():
    if request.headers.get("X-AAC-Editor") != "grid3":
        raise PagesetError("Direct Grid 3 edits must start in this app.")
    def undo():
        report = grid3.undo_last_edit()
        report["undo"] = grid3.last_edit()
        return report

    report = _drive(undo)
    return jsonify({"ok": True, **report})


@app.delete("/api/grid3/last-edit")
def grid3_forget_last_edit():
    _drive(grid3.forget_last_edit)
    return jsonify({"ok": True})


@app.post("/api/pageset")
def upload_pageset():
    upload = request.files.get("file")
    if upload is None or not upload.filename:
        raise PagesetError("No file was uploaded.")

    filename = os.path.basename(upload.filename.replace("\\", "/"))
    filename = _bounded_text(filename, "filename", 255, required=True)
    session_id, session_dir = _new_session_dir()
    try:
        upload.save(os.path.join(session_dir, "original"))
        return jsonify(_register_session(session_id, session_dir, filename))
    except Exception:
        shutil.rmtree(session_dir, ignore_errors=True)
        raise


@app.get("/api/pageset/<session_id>")
def pageset_summary(session_id):
    """Everything the browser needs to pick an open session back up.

    A reload used to strand the session: the edited copy was still here, but
    the page had forgotten which session was its own, so the only way on was
    to open the original file again — without the edits already made.
    """
    session = _session_record(session_id)  # raises, and rehydrates from disk, as needed
    current = os.path.join(session["dir"], "current")
    if _is_gridset(current):
        with gridset.GridsetFile(current) as source:
            cols, rows = source.grid_dimension()
        kind = formats.GRIDSET
    else:
        with contextlib.closing(
            sqlite3.connect(_ro_uri(current), uri=True)
        ) as conn:
            conn.row_factory = sqlite3.Row
            cols, rows = pageset.grid_dimension(conn)
        kind = formats.SPS
    return jsonify({
        "ok": True,
        "session_id": session_id,
        "filename": session["filename"],
        "format": kind,
        "grid": {"cols": cols, "rows": rows},
        "pages": _list_pages(current),
        "home_page_id": _home_page_id(current),
        "edits": session.get("edits", 0),
        "unsaved": _has_unsaved_edits(session),
    })


@app.get("/api/pageset/<session_id>/pages")
def pages(session_id):
    return jsonify({"ok": True, "pages": _read_current(session_id, _list_pages)})


@app.get("/api/pageset/<session_id>/page/<int:page_id>/capacity")
def capacity(session_id, page_id):
    free = _read_current(session_id, lambda current: _free_cells(current, page_id))
    return jsonify({"ok": True, "free_cells": free})


@app.get("/api/pageset/<session_id>/vocabulary")
def pageset_vocabulary(session_id):
    """The exported-file counterpart of ``/api/tdsnap/vocabulary``."""
    return _read_current(session_id, _vocabulary_of)


def _vocabulary_of(current):
    if _is_gridset(current):
        with gridset.GridsetFile(current) as source:
            return jsonify({"ok": True, "available": True,
                            "labels": source.labels_by_page(),
                            "samples": source.label_samples()})
    try:
        with contextlib.closing(
            sqlite3.connect(_ro_uri(current), uri=True)
        ) as conn:
            conn.row_factory = sqlite3.Row
            labels = pageset.labels_by_page(conn)
            samples = pageset.label_samples(conn)
    except sqlite3.Error:
        return jsonify({"ok": True, "available": False, "labels": {}, "samples": []})
    return jsonify(
        {"ok": True, "available": True, "labels": labels, "samples": samples}
    )


@app.get("/api/pageset/<session_id>/page/<int:page_id>/layout")
def page_layout(session_id, page_id):
    """The exported-file counterpart of ``/api/tdsnap/page-layout``."""
    return jsonify({"ok": True, **_read_current(
        session_id, lambda current: _page_state(current, page_id))})


def _validated_file_edit(session, build, specific, fingerprint_check=None):
    """One validate, snapshot, edit, check, save cycle for a TD Snap file (E3).

    There were three near-identical copies of this block (add buttons, add a
    page, import boards). *build(ps)* makes the edit and returns its report;
    *specific(conn, report)* returns the edit's own problems. Nothing reaches
    ``current`` unless every check passes, and ``current`` is replaced
    atomically. *fingerprint_check* runs inside the session lock, so two
    identical submissions cannot both pass it (doc 02 minor finding).

    Returns ``(report, problems, checks)``; *problems* empty means saved.
    """
    current = os.path.join(session["dir"], "current")
    scratch = os.path.join(session["dir"], "scratch")
    # One edit at a time per session: concurrent requests would share the
    # same scratch working copy and corrupt each other.
    with session["lock"]:
        if fingerprint_check is not None:
            fingerprint_check()
        with Pageset(current, working_copy=scratch, cleanup=True) as ps:
            baseline = validate.validate_pageset(ps.conn)
            before = validate.table_snapshot(ps.conn)
            report = build(ps)
            after = validate.table_snapshot(ps.conn)
            result = validate.validate_pageset(ps.conn)
            roundtrip = validate.check_roundtrip(before, after)
            problems = (
                roundtrip + specific(ps.conn, report) + result["problems"]
                + validate.new_warnings(baseline, result)
            )
            checks = {
                "sqlite_integrity": "pass",
                "linkage_chains": "pass" if not problems else "fail",
                "roundtrip_diff": "pass" if not roundtrip else "fail",
            }
            if problems:
                return report, problems, checks
            ps.save_as(current, allow_source_overwrite=True)
            session["edits"] += 1
            _write_session_meta(
                session["dir"], session["filename"], session["baseline_warnings"],
                session["edits"],
            )
    return report, [], checks


def _validation_failed(problems, checks):
    return jsonify(
        {"ok": False, "error": "Validation failed; nothing was saved.",
         "problems": problems, "checks": checks, "code": "REFUSED",
         "outcome": errors.REFUSED}
    ), 422


@app.post("/api/pageset/<session_id>/page/<int:page_id>/buttons")
def add_buttons(session_id, page_id):
    """Add reviewed buttons to a page that already exists in an exported file.

    The same shape as ``add_page``: validate the whole file before and after,
    refuse to save anything that fails a check, and only then replace the
    session's ``current`` state.
    """
    payload = _json_payload()
    items = _validated_items(payload.get("items", []))
    fingerprint = _bounded_text(payload.get("fingerprint"), "fingerprint", 256)

    current = _current_path(session_id)  # raises, and rehydrates from disk, as needed
    if not fingerprint:
        raise PagesetError(
            "The review fingerprint is required. Reload the page and review again."
        )
    if _is_gridset(current):
        return _gridset_edit(session_id, page_id, items, (), (), (), fingerprint)
    session = _session_record(session_id)

    def unchanged_since_review():
        if _page_state(current, page_id)["fingerprint"] != fingerprint:
            raise PagesetError(
                "This page changed after the preview. Reload the page and review the "
                "edit again.", code="FINGERPRINT_CHANGED",
            )

    report, problems, checks = _validated_file_edit(
        session,
        lambda ps: builder.add_buttons_to_page(ps, page_id, items),
        validate.validate_added_buttons,
        unchanged_since_review,
    )
    if problems:
        return _validation_failed(problems, checks)
    checks["target_page"] = "pass"
    checks["positions"] = "pass"
    return jsonify(
        {
            "ok": True,
            "page_id": report["page_id"],
            "buttons": len(report["button_ids"]),
            "grid": {"cols": report["grid"][0], "rows": report["grid"][1]},
            "checks": checks,
            "edits": session["edits"],
        }
    )


@app.post("/api/pageset/<session_id>/page")
def add_page(session_id):
    payload = _json_payload()
    title = _bounded_text(
        payload.get("title"), "title", MAX_TITLE_CHARS, required=True
    )
    items = _validated_items(payload.get("items", []))
    parent_page_id = payload.get("parent_page_id")
    if parent_page_id is None:
        raise PagesetError("'parent_page_id' is required.")
    parent_page_id = _bounded_int(parent_page_id, "parent_page_id", 1, 2**63 - 1)

    session = _session_record(session_id)  # raises, and rehydrates from disk, as needed
    current = os.path.join(session["dir"], "current")
    if _is_gridset(current):
        report, failure = _gridset_write(session_id, lambda source, dest: gridset.add_grid(
            source, dest, title, items, parent_page_id))
        if failure:
            return failure
        return jsonify({
            "ok": True, "page_id": report["page_id"], "page_unique_id": report["page"],
            "buttons": report["buttons"], "nav_button_id": report["nav_button_id"],
            "grid": report["grid"], "checks": report["checks"],
            "warnings": report["warnings"], "edits": session["edits"],
        })

    report, problems, checks = _validated_file_edit(
        session,
        lambda ps: builder.add_category_page(ps, title, items, parent_page_id),
        validate.validate_new_page,
    )
    if problems:
        return _validation_failed(problems, checks)
    return jsonify(
        {
            "ok": True,
            "page_id": report["page_id"],
            "page_unique_id": report["page_unique_id"],
            "buttons": len(report["button_ids"]),
            "nav_button_id": report["nav_button_id"],
            "grid": {"cols": report["grid"][0], "rows": report["grid"][1]},
            "checks": checks,
            "edits": session["edits"],
        }
    )


def _gridset_write(session_id: str, write):
    """Run one gridset write into a scratch copy and keep it only if it verified.

    *write(source, dest)* does the edit and its own read-back verification
    (``gridset``); a failure there leaves ``current`` exactly as it was and
    answers with the same 422 shape a failed page-set validation does.
    """
    session = _session_record(session_id)
    current = os.path.join(session["dir"], "current")
    scratch = os.path.join(session["dir"], "scratch")
    with session["lock"]:
        try:
            report = write(current, scratch)
        except gridset.GridsetVerificationError as exc:
            with contextlib.suppress(OSError):
                os.remove(scratch)
            return None, (jsonify({
                "ok": False, "error": str(exc), "problems": exc.problems,
                "checks": {"package_verify": "fail"},
            }), 422)
        except (OSError, zipfile.BadZipFile) as exc:
            # a full disk or an unreadable source: ``current`` is untouched
            app.logger.warning("grid set edit could not be written: %s", exc)
            with contextlib.suppress(OSError):
                os.remove(scratch)
            return None, (jsonify({
                "ok": False,
                "error": "The grid set could not be written, so nothing was changed. "
                         "Check that there is free disk space and try again.",
                "checks": {"package_verify": "fail"},
            }), 500)
        try:
            replace_durably(scratch, current)
        except OSError as exc:
            # on Windows another program (antivirus, Grid 3) can hold the file open
            app.logger.warning("grid set edit could not be committed: %s", exc)
            with contextlib.suppress(OSError):
                os.remove(scratch)
            return None, (jsonify({
                "ok": False,
                "error": "The edit could not be saved because another program is using "
                         "the file. Close it and try again; nothing was changed.",
                "checks": {"package_verify": "fail"},
            }), 409)
        session["edits"] += 1
        _write_session_meta(
            session["dir"], session["filename"], session["baseline_warnings"], session["edits"]
        )
    return report, None


def _gridset_edit(session_id, page_id, items, changes, removals, moves, fingerprint):
    session = _session_record(session_id)
    report, failure = _gridset_write(session_id, lambda source, dest: gridset.edit_grid(
        source, dest, page_id, items, changes, removals, moves, fingerprint))
    if failure:
        return failure
    return jsonify({
        "ok": True, "page_id": page_id, "page": report["page"],
        "buttons": report["buttons"], "changed": report["changed"],
        "moved": report["moved"], "removed": report["removed"],
        "grid": report["grid"], "checks": report["checks"],
        "warnings": report["warnings"], "edits": session["edits"],
    })


@app.post("/api/pageset/<session_id>/page/<int:page_id>/edit")
def edit_cells(session_id, page_id):
    """Add, change, move, and remove cells on one grid of a Grid 3 grid-set file.

    Only grid sets: an exported TD Snap file can add buttons but keeps its
    existing ones locked, because changing them there would need its own
    prior-content snapshot and rollback (see ``_page_state``).
    """
    payload = _json_payload()
    current = _current_path(session_id)
    if not _is_gridset(current):
        raise PagesetError(
            "Changing, moving, and removing existing buttons is not available for "
            "exported TD Snap files."
        )
    fingerprint = _bounded_text(payload.get("fingerprint"), "fingerprint", 256)
    if not fingerprint:
        raise PagesetError("The review fingerprint is required. Reload the grid and review again.")
    return _gridset_edit(
        session_id, page_id,
        _validated_items(payload.get("items", [])),
        _validated_changes(payload.get("changes", [])),
        _validated_removals(payload.get("removals", [])),
        _validated_moves(payload.get("moves", [])),
        fingerprint,
    )


@app.post("/api/pageset/<session_id>/close")
def close_pageset(session_id):
    """Close a session, or discard a copy a previous run left unsaved."""
    _checked_session_id(session_id)
    with _sessions_lock:
        open_now = session_id in _sessions
    if not open_now:
        # Not open in this process: a recovered copy being discarded. Only a
        # direct child of the session root is ever removed.
        path = os.path.join(_SESSION_ROOT, session_id)
        if (
            os.path.isdir(path) and not os.path.islink(path)
            and os.path.dirname(os.path.realpath(path)) == os.path.realpath(_SESSION_ROOT)
        ):
            shutil.rmtree(path, ignore_errors=True)
        return jsonify({"ok": True})
    release_session(session_id)
    return jsonify({"ok": True})


@app.get("/api/pageset/<session_id>/download")
def download(session_id):
    current = _current_path(session_id)  # raises, and rehydrates from disk, as needed
    if not os.path.exists(current):
        raise PagesetError("Nothing to download; re-upload the file.")
    session = _session_record(session_id)
    edits = session.get("edits", 0)
    base, ext = os.path.splitext(session["filename"])
    response = send_file(
        current,
        as_attachment=True,
        download_name=f"{base}.edited{ext or _default_extension(session_id)}",
        mimetype="application/octet-stream",
        # Always the whole file: a partial answer could not count as a save.
        conditional=False,
    )
    # Saved means sent. Counting it as saved before the first byte left meant a
    # cancelled download let the edited copy be deleted as finished with.
    response.direct_passthrough = False
    response.response = _sent_in_full(
        response.response, lambda: _mark_saved(session, edits))
    return response


def _sent_in_full(chunks, done):
    """*chunks*, then *done()*, unless the reader went away first."""
    try:
        yield from chunks
    finally:
        close = getattr(chunks, "close", None)
        if close is not None:
            close()
    done()


# ---------------------------------------------------------------------------
# Open Board Format (.obf / .obz)


def _board_upload():
    """The uploaded board file as a board set, read without touching disk."""
    upload = request.files.get("file")
    if upload is None or not upload.filename:
        raise PagesetError("No file was uploaded.")
    if request.content_length and request.content_length > MAX_BOARD_FILE_BYTES:
        raise PagesetError("That board file is larger than AAC Editor will open.")
    filename = os.path.basename(upload.filename.replace("\\", "/"))
    _bounded_text(filename, "filename", 255, required=True)
    # Copied into a real temporary file rather than read from the upload
    # stream: werkzeug hands over a SpooledTemporaryFile, which only gained
    # seekable() in Python 3.11, and zipfile needs it.
    with tempfile.TemporaryFile() as stream:
        shutil.copyfileobj(upload.stream, stream)
        stream.seek(0)
        return filename, obf.read(stream)


@app.post("/api/obf/read")
def read_boards():
    """Read an .obf or .obz and hand back its boards, for the word-list import.

    Writes nothing and remembers nothing: the browser maps a board's speaking
    buttons into the ordinary word list, and from there they go through the same
    review and confirm as anything typed.
    """
    filename, boardset = _board_upload()
    return jsonify({"ok": True, "filename": filename, "boardset": boardset})


def _import_stash(session_dir: str) -> str:
    return os.path.join(session_dir, "board-import.json")


def _import_plan(current: str, boardset: dict, parent_page_id: int) -> tuple[dict, str]:
    """Plan *boardset* against the session's current copy, with its fingerprint.

    The fingerprint covers the plan itself and the parent page it links from, so
    an apply that would land anywhere other than where the review said — a page
    renamed, the parent's free cell taken, a new page with a clashing title — is
    refused rather than quietly adjusted.
    """
    if _is_gridset(current):
        plan = gridset.plan_import(current, boardset, parent_page_id)
    else:
        with contextlib.closing(
            sqlite3.connect(_ro_uri(current), uri=True)
        ) as conn:
            conn.row_factory = sqlite3.Row
            grid = pageset.grid_dimension(conn)
        titles = [page["title"] for page in _list_pages(current)]
        plan = obf.plan_import(boardset, grid=grid, existing_titles=titles)
    parent = _page_state(current, parent_page_id)
    if not parent["free_slots"]:
        raise PagesetError(
            f"\u201c{parent['page']}\u201d has no empty space for the link to the imported "
            "pages. Choose another page, or free a cell on it first."
        )
    plan["parent"] = {"id": parent_page_id, "title": parent["page"]}
    digest = hashlib.sha256(json.dumps(
        [plan, parent["fingerprint"], parent["free_slots"][0]],
        sort_keys=True, ensure_ascii=False,
    ).encode("utf-8")).hexdigest()
    return plan, digest


@app.post("/api/pageset/<session_id>/boards")
def plan_board_import(session_id):
    """Read an .obf/.obz and plan it as new, linked pages — the review half.

    The board set is kept in the session directory until it is applied or
    replaced, so the confirm step re-plans from exactly what was reviewed rather
    than from a second upload the user never saw.
    """
    current = _current_path(session_id)  # raises, and rehydrates from disk, as needed
    try:
        parent_page_id = int(request.form.get("parent_page_id", ""))
    except ValueError as exc:
        raise PagesetError("Choose the page the imported pages should open from.") from exc
    parent_page_id = _bounded_int(parent_page_id, "parent_page_id", 1, 2**63 - 1)
    filename, boardset = _board_upload()
    plan, fingerprint = _import_plan(current, boardset, parent_page_id)
    session = _session_record(session_id)
    stash = {"filename": filename, "parent_page_id": parent_page_id, "boardset": boardset}
    with session["lock"]:
        atomic_write(
            _import_stash(session["dir"]), json.dumps(stash, ensure_ascii=False),
            prefix=".import-",
        )
    return jsonify({"ok": True, "filename": filename, "plan": plan, "fingerprint": fingerprint})


@app.post("/api/pageset/<session_id>/boards/apply")
def apply_board_import(session_id):
    """Write the reviewed import: every board a page, every link a page link.

    The same shape as ``add_page``: a scratch copy, whole-file validation before
    and after, a table-snapshot diff, the import's own checks — and nothing
    replaces the session's ``current`` copy unless every one of them passes.
    """
    payload = _json_payload()
    fingerprint = _bounded_text(payload.get("fingerprint"), "fingerprint", 256)
    if not fingerprint:
        raise PagesetError("The review fingerprint is required. Review the import again.")
    session = _session_record(session_id)
    current = os.path.join(session["dir"], "current")
    try:
        with open(_import_stash(session["dir"]), encoding="utf-8") as handle:
            stash = json.load(handle)
        if not isinstance(stash, dict) or not {"boardset", "parent_page_id"} <= stash.keys():
            raise ValueError("incomplete import stash")
    except (OSError, ValueError, RecursionError) as exc:
        raise PagesetError(
            "There is no reviewed import waiting. Choose the board file again."
        ) from exc
    plan, expected = _import_plan(current, stash["boardset"], stash["parent_page_id"])
    if expected != fingerprint:
        raise PagesetError(
            "The page set changed after the import was reviewed. Review the import again.",
            code="FINGERPRINT_CHANGED",
        )
    if _is_gridset(current):
        report, failure = _gridset_write(session_id, lambda source, dest: gridset.import_boards(
            source, dest, plan, stash["parent_page_id"]))
        if failure:
            return failure
        with contextlib.suppress(OSError):
            os.remove(_import_stash(session["dir"]))
        first = plan["pages"][0]["title"]
        return jsonify({
            "ok": True, "pages": report["pages"], "buttons": report["buttons"],
            "links": report["links"],
            "root": {"id": gridset.page_id(first), "title": first},
            "parent": plan["parent"], "checks": report["checks"],
            "edits": session["edits"],
        })
    def unchanged_since_review():
        # Again inside the lock: a second identical submission must find the
        # page set already changed by the first.
        if _import_plan(current, stash["boardset"], stash["parent_page_id"])[1] != fingerprint:
            raise PagesetError(
                "The page set changed after the import was reviewed. Review the import again.",
                code="FINGERPRINT_CHANGED",
            )

    report, problems, checks = _validated_file_edit(
        session,
        lambda ps: builder.add_linked_pages(ps, plan, stash["parent_page_id"]),
        validate.validate_imported_pages,
        unchanged_since_review,
    )
    if problems:
        return _validation_failed(problems, checks)
    with contextlib.suppress(OSError):
        os.remove(_import_stash(session["dir"]))
    checks.update({"positions": "pass", "board_links": "pass", "navigation": "pass"})
    pages = report["pages"]
    return jsonify({
        "ok": True,
        "pages": len(pages),
        "buttons": sum(len(page["button_ids"]) for page in pages),
        "links": sum(1 for page in pages for spec in page["buttons"]
                     if spec["link_unique_id"]),
        "root": {"id": pages[0]["page_id"], "title": pages[0]["title"]},
        "parent": plan["parent"],
        "checks": checks,
        "edits": session["edits"],
    })


def _exported_boards(path: str) -> dict:
    if _is_gridset(path):
        return gridset.to_boardset(path)
    with contextlib.closing(sqlite3.connect(_ro_uri(path), uri=True, timeout=2)) as conn:
        conn.row_factory = sqlite3.Row
        return obf.export_pageset(conn)


def _obz_response(boardset: dict, name: str):
    base = os.path.splitext(name)[0] or "page-set"
    return send_file(
        io.BytesIO(obf.to_obz_bytes(boardset)),
        as_attachment=True,
        download_name=f"{base}.obz",
        mimetype="application/zip",
    )


def _live_pageset_path() -> str:
    path = live.active_pageset_path(request.args.get("page") or None)
    if not path:
        raise PagesetError(
            "AAC Editor could not tell which page set TD Snap has open, so there is "
            "nothing to export. Open the page set in TD Snap and connect again."
        )
    return path


@app.get("/api/pageset/<session_id>/export")
def export_summary(session_id):
    """What an Open Board export of this file would carry, and what it would not."""
    current = _current_path(session_id)
    return jsonify({"ok": True, **obf.export_summary(_exported_boards(current))})


@app.get("/api/pageset/<session_id>/export.obz")
def export_obz(session_id):
    session = _session_record(session_id)
    current = os.path.join(session["dir"], "current")
    return _obz_response(_exported_boards(current), session["filename"])


@app.get("/api/tdsnap/export")
def live_export_summary():
    """The live counterpart: read the page set TD Snap has open, read-only."""
    try:
        summary = obf.export_summary(_exported_boards(_live_pageset_path()))
    except sqlite3.Error as exc:
        raise PagesetError(f"TD Snap's page set could not be read: {exc}") from exc
    return jsonify({"ok": True, **summary})


@app.get("/api/tdsnap/export.obz")
def live_export_obz():
    path = _live_pageset_path()
    try:
        boardset = _exported_boards(path)
    except sqlite3.Error as exc:
        raise PagesetError(f"TD Snap's page set could not be read: {exc}") from exc
    return _obz_response(boardset, "TD Snap page set")


@app.get("/api/ai/status")
def ai_status():
    """Which suggestion engines are usable right now.

    ``local`` also describes every built-in model this build will download, so
    the panel can offer a bigger one on a machine measured to have the memory
    for it — and say plainly why it is not offering one otherwise.

    ``ai`` is the decision itself: one state, one sentence, and the single
    next thing the user can do. The browser renders that rather than working
    out for a second time which of two engines is usable — see engines.py.
    """
    try:
        host = ollama.normalize_host(request.args.get("host", ollama.DEFAULT_HOST))
    except ValueError as exc:
        raise PagesetError(str(exc)) from exc
    preferred = _bounded_text(request.args.get("model_key"), "model_key", 20) or None
    engine = _validated_engine(request.args.get("engine"))
    named = _bounded_text(request.args.get("model"), "model", 120)
    # Ollama is only probed when somebody chose it (REL-028): the built-in
    # model is the default, and an absent Ollama costs a 5 s probe and shows
    # an error to people who never asked for it.
    ollama_state = ollama.status(host) if engines.wants_ollama(engine) else engines.NOT_CHECKED
    local_state = localai.status(preferred)
    return jsonify({
        "ok": True,
        "ollama": ollama_state,
        "local": local_state,
        "ai": engines.readiness(
            ollama_state, local_state, engine, named, localai.launch_mode()
        ),
    })


@app.post("/api/ai/download")
def ai_download():
    """One-time download of a built-in model (user-initiated)."""
    if not localai.engine_available():
        return jsonify(
            {"ok": False,
             "error": "This copy of AAC Editor doesn't include the built-in "
                      "suggestion engine. Use the installed app, or start "
                      "launch.bat again once the AI extra can install."}
        ), 400
    payload = _json_payload()
    key = _bounded_text(payload.get("model_key"), "model_key", 20) or None
    return jsonify({"ok": True, "download": localai.start_download(key)})


@app.get("/api/ai/download")
def ai_download_state():
    return jsonify({"ok": True, "download": localai.download_state()})


def _validated_engine(value) -> Optional[str]:
    """Which engine the user asked for, or None for "whichever is ready"."""
    if value in (None, "", engines.AUTO):
        return None
    if value not in engines.ENGINES:
        raise PagesetError("'engine' must be 'auto', 'ollama', or 'local'.")
    return value


def _labels_of(words) -> list:
    """The spoken text of each suggestion, whichever shape it came back in."""
    return [
        str(word.get("label", "") if isinstance(word, dict) else word)
        for word in words
    ]


@app.post("/api/ai/words")
def ai_words():
    """Generate suggestions with whichever engine is ready.

    The built-in model unless the user chose Ollama; a chosen Ollama that
    cannot run is stood in for by the built-in model (see engines.choose).
    """
    request_started = time.monotonic()
    payload = _json_payload()
    existing = _validated_existing(payload.get("existing", []))
    category = _bounded_text(
        payload.get("category"), "category", MAX_PAGE_NAME_CHARS, required=True
    )
    count = _bounded_int(payload.get("count", 10), "count", 1, 60)
    kind = payload.get("kind", "words")
    if kind not in {"words", "phrases"}:
        raise PagesetError("'kind' must be 'words' or 'phrases'.")
    function = payload.get("function")
    if function is not None and function not in prompts.PHRASE_FUNCTIONS:
        raise PagesetError("'function' is not a supported phrase type.")
    grounding_requested = payload.get("grounding", False)
    if not isinstance(grounding_requested, bool):
        raise PagesetError("'grounding' must be true or false.")
    # Steering: what the user rejected, what they kept and want more of, and
    # how their page set already words its buttons. All three only ever reach a
    # local model — see the grounding call below, which they never touch.
    avoid = _validated_labels(payload.get("avoid"), "avoid", 60)
    like = _validated_labels(payload.get("like"), "like", 20)
    style = _validated_labels(payload.get("style"), "style", 40)
    # Candidates already waiting in the tray. Not rejected and not on the page
    # — only used up, which is a third thing to tell a model (see prompts.py).
    already = _validated_labels(payload.get("already"), "already", 60)
    # A sentence or two describing what the user wants. Local model only.
    user_request = _bounded_text(payload.get("request"), "request", MAX_AI_REQUEST_CHARS)
    grounding_title = _bounded_text(
        payload.get("grounding_title"), "grounding_title", MAX_PAGE_NAME_CHARS
    )
    reference_page = _bounded_text(payload.get("reference_page"), "reference_page", 2048)
    reference_text = _bounded_text(payload.get("reference_text"), "reference_text", 30_000)
    if reference_page:
        try:
            grounding_title = grounding.wikipedia_title(reference_page)
        except ValueError as exc:
            raise PagesetError(str(exc)) from exc
    grounding_exclude = _validated_labels(
        payload.get("grounding_exclude"), "grounding_exclude", 20
    )
    args = {
        "category": category,
        "count": count,
        "kind": kind,
        "function": function,
        "existing": existing,
        "avoid": avoid,
        "like": like,
        "style": style,
        "already": already,
        "request": user_request or None,
    }
    try:
        host = ollama.normalize_host(payload.get("host", ollama.DEFAULT_HOST))
    except ValueError as exc:
        raise PagesetError(str(exc)) from exc
    model = _bounded_text(
        payload.get("model", ollama.DEFAULT_MODEL), "model", 120, required=True
    )
    model_key = _bounded_text(payload.get("model_key"), "model_key", 20) or None
    preferred = _validated_engine(payload.get("engine"))
    ollama_state = (
        ollama.status(host) if engines.wants_ollama(preferred) else engines.NOT_CHECKED
    )
    local_state = localai.status(model_key)
    # An Ollama server with no models can't generate anything; engines.choose
    # falls through to the built-in engine instead of failing with "model not
    # found", and says so when it had to.
    engine, note = engines.choose(ollama_state, local_state, preferred)
    if engine is None:
        return jsonify(
            {"ok": False, "words": [],
             "error": engines.readiness(
                 ollama_state, local_state, preferred, "", localai.launch_mode()
             )["summary"]}
        ), 400

    if engine == engines.LOCAL:
        model_key, memory_note = localai.runnable_key(model_key)
        note = " ".join(filter(None, [note, memory_note]))

    def generate(extra=None):
        # Only the time this request has left: the browser stops waiting at a
        # fixed moment, however long the reference lookup took.
        left = AI_REQUEST_DEADLINE_SECONDS - (time.monotonic() - request_started)
        call = {**args, **(extra or {}), "timeout": max(5.0, left)}
        if engine == engines.OLLAMA:
            return ollama.generate_words(host=host, model=model, **call)
        return localai.generate_words(model_key=model_key, **call)
    # Only look up reference facts once we know a model will actually run. Real
    # facts about the title stop a small model naming the wrong thing (e.g.
    # cartoon characters for "Roblox characters"). Best-effort: unused if
    # offline.
    #
    # The page title is the only thing that goes out, and this call is written
    # so that nothing else *can*: `category` is the page title, and the
    # remaining arguments are Wikipedia article titles this server named in an
    # earlier answer. The user's own words — `existing`, `avoid`, `like`,
    # `style` — are not in scope of this call by construction, and a test pins
    # that they never reach it.
    if reference_text:
        source = {
            "used": True, "text": reference_text, "title": "Pasted reference text",
            "url": "", "alternatives": [],
        }
    else:
        source = grounding.lookup(
            category,
            max_chars=grounding.MAX_ARTICLE_CHARS,
            requested=grounding_requested or bool(reference_page),
            title=grounding_title or None,
            exclude=grounding_exclude,
        )
    if (reference_page or reference_text) and not source["used"]:
        return jsonify({"ok": False, "words": [], "error":
                        "That reference article could not be read. Check the article link, "
                        "or paste its text in the reference field."}), 400
    if source["used"]:
        if not reference_page and not grounding_title and not reference_text:
            source = grounding.choose_reference(source, user_request)
        source["text"] = grounding.select_passages(
            source["text"], f"{category} {user_request} {' '.join(like)}"
        )
        if not source["text"]:
            return jsonify({"ok": False, "words": [], "error":
                            "That reference has no usable passages. Paste a relevant "
                            "section or choose another article."}), 400
    elif grounding_requested:
        note = " ".join(filter(None, [note,
            "No usable reference article was found; these suggestions use the model's "
            "own knowledge. You can provide an exact article or paste reference text."]))
    args["reference"] = source["text"]
    # Ask for more than the user wants: cleaning drops repeats, the page title
    # echoed back, and anything already on the page, so a request for exactly
    # ten reliably delivers fewer than ten.
    args["count"] = prompts.overask(count)
    started = time.monotonic()
    words, error = generate()
    elapsed = time.monotonic() - started
    reported = {key: source[key] for key in ("used", "title", "url", "alternatives")}
    if error:
        return jsonify({"ok": False, "error": error, "words": [],
                        "engine": engine, "grounding": reported}), 502

    def usable(candidates):
        """The last gate before a suggestion becomes a planned button.

        The engines clean their own replies, and this cleans again: it is the
        one place both of them pass through, so the promise that nothing
        already on the page — and nothing the user rejected — comes back as a
        suggestion holds whichever engine ran, and holds for the merged
        answer of two rounds as well as for one.
        """
        return prompts.clean_items(
            candidates, count, kind=kind, category=category,
            exclude=[*existing, *avoid, *already],
            reference=source["text"], function=function,
        )

    words = usable(words)
    # One retry, and only for the answer that is otherwise a dead end: fewer
    # than half of what was asked for. A second call costs the user real
    # seconds on a laptop model, which is worth spending to turn "Added 1"
    # into a usable set and not worth spending to turn 9 into 10 — and never
    # worth spending when the first call was slow enough that a second would
    # push the whole request past the browser's deadline. A thin answer is
    # still an answer; a request that times out is nothing at all.
    retried = False
    # REL-022: the retry budget used to look at the first call only, so a
    # slow reference lookup plus two rounds could pass the browser's 150 s.
    # A second round is only started if one more round as long as the first
    # still finishes inside AI_REQUEST_DEADLINE_SECONDS of the request.
    spent = time.monotonic() - request_started
    if (len(words) < max(1, count // 2) and elapsed <= RETRY_BUDGET_SECONDS
            and spent + elapsed <= AI_REQUEST_DEADLINE_SECONDS):
        retried = True
        more, retry_error = generate({"already": [*already, *_labels_of(words)]})
        if not retry_error:
            words = usable([*words, *more])
    return jsonify({
        "ok": True, "words": words, "engine": engine, "grounding": reported,
        # What the user asked for versus what survived, so the panel can say
        # "6 of the 10" rather than silently handing back fewer.
        "requested": count, "returned": len(words), "retried": retried,
        "note": note,
    })


def instance_running(port: int) -> bool:
    health = localhttp.loopback_json(
        urllib.request.Request(f"http://127.0.0.1:{port}/api/health"), timeout=1
    )
    return health.get("app") == APP_ID


def pick_port(preferred: int = DEFAULT_PORT) -> int:
    with socket.socket() as probe:
        # The server itself binds with SO_REUSEADDR, so a port whose last
        # connections are still closing (TIME_WAIT, for a minute or so after a
        # quit) is free to it. Without the same option this probe called that
        # port taken, and a quick restart moved the app to a random port that
        # nothing — a bookmark, the launcher — knew about. Windows lets a
        # TIME_WAIT port be bound anyway, and its SO_REUSEADDR means something
        # else entirely, so the option is only set elsewhere.
        if os.name != "nt":
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            probe.bind(("127.0.0.1", preferred))
            return probe.getsockname()[1]
        except OSError:
            pass
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def cleanup_stale_sessions(max_age: int = SESSION_MAX_AGE) -> None:
    try:
        entries = os.listdir(_SESSION_ROOT)
    except OSError:
        return
    cutoff = time.time() - max_age
    unsaved_cutoff = time.time() - UNSAVED_MAX_AGE
    recoverable = {item["session_id"] for item in recoverable_sessions()}
    for name in entries:
        path = os.path.join(_SESSION_ROOT, name)
        try:
            age_limit = unsaved_cutoff if name in recoverable else cutoff
            if os.path.getmtime(path) < age_limit:
                with _sessions_lock:
                    expired = [
                        session_id for session_id, session in _sessions.items()
                        if session.get("dir") == path
                    ]
                    # An open copy is not "recoverable", so its own age limit
                    # applies: opening a second file used to delete the edits
                    # in the first one after a day.
                    if any(
                        time.time() - os.path.getmtime(path) < _max_age(_sessions[session_id])
                        for session_id in expired
                    ):
                        continue
                    for session_id in expired:
                        _sessions.pop(session_id, None)
                shutil.rmtree(path, ignore_errors=True)
        except OSError:
            pass


_cleanup_registered = False


def make_server(port: int):
    global _cleanup_registered
    from werkzeug.serving import make_server as _make_server

    _private_dir(_SESSION_ROOT)
    cleanup_stale_sessions()
    if not _cleanup_registered:
        # Ctrl+C and closing the window already clean up. This also covers the
        # other ways a Python process ends in an orderly fashion, such as an
        # unhandled error or sys.exit, so a working copy of somebody's page set
        # is not left in the temp folder just because the app stopped oddly.
        atexit.register(cleanup_sessions)
        _cleanup_registered = True
    if os.environ.get("AAC_QUIET_HTTP_LOG") == "1":
        # The browser suite makes thousands of requests; one access-log line
        # each buried the test failures in CI logs. Warnings and errors,
        # including tracebacks, still print.
        import logging

        logging.getLogger("werkzeug").setLevel(logging.WARNING)
    server = _make_server("127.0.0.1", port, app, threaded=True)
    _runtime["shutdown"] = server.shutdown
    return server


def _open_browser(url: str) -> bool:
    """Open a system browser without PyInstaller's private DLL search path."""
    import webbrowser

    if sys.platform != "win32" or not getattr(sys, "frozen", False):
        return webbrowser.open(url)
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.SetDllDirectoryW.argtypes = [wintypes.LPCWSTR]
    kernel32.SetDllDirectoryW.restype = wintypes.BOOL
    kernel32.SetDllDirectoryW(None)
    try:
        return webbrowser.open(url)
    finally:
        kernel32.SetDllDirectoryW(getattr(sys, "_MEIPASS", None))


def _exit_cleanly_on_signals() -> None:
    """Make "the terminal was closed" and "the process was told to stop" a normal exit.

    Python's default for those signals is to die on the spot, without running any
    cleanup, which would leave a working copy of somebody's page set in the temp
    folder. Raising SystemExit instead lets the ``finally`` in :func:`run` remove
    the copies first. A forced kill cannot be caught by any program; that case is
    what the sweep at the next start, and Clear all saved data, are for.
    """
    import signal

    def stop(_signum, _frame):
        raise SystemExit(0)

    for name in ("SIGTERM", "SIGHUP", "SIGBREAK"):
        number = getattr(signal, name, None)
        if number is None:
            continue
        # Only the main thread may set a handler, and not every platform has every one.
        with contextlib.suppress(ValueError, OSError):
            signal.signal(number, stop)


def record_start(port: int, window: str) -> None:
    """One log record per start: which copy, on which port, in which mode."""
    import platform

    oplog.set_port(port)
    localai.cleanup_at_startup(instance.is_held())
    oplog.record(
        kind="app.start", version=__version__, window=window,
        launch=localai.launch_mode(), packaged=bool(getattr(sys, "frozen", False)),
        python=platform.python_version(), platform=platform.system() + "-" + platform.release(),
        elevated=bool(grid3.is_elevated()),
    )


def hand_over_to_running_copy(port: int, open_browser: bool = True) -> None:
    """Another copy holds the single-instance lock: show it, never start a second.

    The running copy may be busy (a long automation call, a model check), so
    its focus endpoint is given a few tries rather than the one-second probe
    that used to decide a second server was needed (REL-010).
    """
    target = instance.running_port() or port
    url = f"http://127.0.0.1:{target}"
    for _ in range(10):
        reply = localhttp.loopback_json(
            urllib.request.Request(f"{url}/api/focus", method="POST"),  # noqa: S310
            timeout=2,
        )
        if reply.get("ok"):
            if reply.get("focused"):
                print("Already running — brought its window to the front.")
            elif open_browser:
                _open_browser(url)
                print(f"Already running at {url} — opened it in your browser.")
            else:
                print(f"Already running at {url}.")
            return
        time.sleep(1)
    print(
        "AAC Editor is already running but is not answering. Wait a moment and try "
        "again, or close it from the taskbar first."
    )


def run(port: int = DEFAULT_PORT, open_browser: bool = True) -> None:
    if not instance.acquire():
        hand_over_to_running_copy(port, open_browser)
        return
    try:
        _run_holding_lock(port, open_browser)
    finally:
        instance.release()


def _run_holding_lock(port: int, open_browser: bool) -> None:
    if instance_running(port):
        url = f"http://127.0.0.1:{port}"
        focused = localhttp.loopback_json(
            urllib.request.Request(f"{url}/api/focus", method="POST"),  # noqa: S310
            timeout=2,
        ).get("focused", False)
        if focused:
            print("Already running — brought its window to the front.")
        elif open_browser:
            _open_browser(url)
            print(f"Already running at {url} — opened it in your browser.")
        else:
            print(f"Already running at {url}.")
        return

    port = pick_port(port)
    server = make_server(port)
    instance.record_port(port)
    record_start(port, "browser")
    url = f"http://127.0.0.1:{port}"
    if open_browser:
        threading.Timer(1.0, lambda: _open_browser(url)).start()
    print(f"AAC Editor running at {url} (press Ctrl+C to stop)")
    _exit_cleanly_on_signals()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        cleanup_sessions()
        server.server_close()
    print("AAC Editor stopped.")


if __name__ == "__main__":  # pragma: no cover
    run()
