"""Native-window mode: the same local web UI inside a real OS window.

pywebview hosts the frontend in the system webview (WebView2 on Windows),
so the packaged app behaves like a desktop application:

- it has its own window and taskbar entry instead of a browser tab;
- closing the window stops the local server — no lingering process;
- launching it again raises the existing window instead of opening a
  second copy or hitting a port conflict;
- opening and saving page sets uses the OS file dialogs directly on files
  on disk, replacing the browser upload/download flow.

If pywebview isn't installed or the OS webview runtime is missing, this
falls back to the classic browser mode so the app still works.
"""

import contextlib
import ctypes
import json
import os
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.request
import zipfile
import zlib
from ctypes import wintypes
from typing import Optional

from ..errors import PagesetError
from . import instance, localhttp, server

WINDOW_TITLE = "AAC Editor"
# What a damaged or hostile file raises while being read (doc 02, minor).
_DAMAGED = (sqlite3.Error, zipfile.BadZipFile, zlib.error, ValueError, KeyError)

FILE_TYPES = (
    "Page sets and grid sets (*.sps;*.spb;*.gridset)", "All files (*.*)",
)


class NativeApi:
    """Exposed to the frontend as ``window.pywebview.api``.

    Methods return ``{"ok": ...}`` payloads instead of raising so the
    frontend handles errors the same way as HTTP responses.
    """

    def __init__(self, port):
        # Private on purpose: pywebview exposes every public attribute of the
        # js_api object by walking it, and walking into the Window reaches its
        # .NET controls from a background thread, which hangs the whole app.
        self._window = None  # set once the window exists
        self._allow_close = lambda: None  # set with it; see _guard_closing
        self.port = port

    def open_pageset(self):
        """Native open dialog → load the chosen file into a new session."""
        import webview

        try:
            chosen = self._window.create_file_dialog(
                webview.OPEN_DIALOG, allow_multiple=False, file_types=FILE_TYPES
            )
            if not chosen:
                return {"ok": True, "cancelled": True}
            path = chosen[0] if isinstance(chosen, (list, tuple)) else chosen
            return server.open_path(path)
        except (PagesetError, OSError) as exc:
            return {"ok": False, "error": str(exc)}
        except _DAMAGED as exc:
            # A corrupt file used to raise straight through to the window.
            return {"ok": False, "code": "FILE_INVALID", "error": (
                "This file could not be read as a page set; it may be damaged "
                f"({type(exc).__name__}). Nothing was changed."
            )}

    def save_pageset(self, session_id):
        """Native save dialog → write the edited copy where the user picks."""
        import webview

        try:
            suggested = server.edited_filename(session_id)
            chosen = self._window.create_file_dialog(
                webview.SAVE_DIALOG,
                directory=os.path.expanduser("~"),
                save_filename=suggested,
            )
            if not chosen:
                return {"ok": True, "cancelled": True}
            path = chosen[0] if isinstance(chosen, (list, tuple)) else chosen
            server.save_current_as(session_id, path)
            return {"ok": True, "path": path}
        except PagesetError as exc:
            return {"ok": False, "code": getattr(exc, "code", None), "error": str(exc)}
        except OSError as exc:
            return {"ok": False, "error": str(exc)}
        except _DAMAGED as exc:
            return {"ok": False, "code": "SAVE_INVALID", "error": (
                f"The edited copy could not be saved ({type(exc).__name__}). "
                "The working copy is unchanged."
            )}

    def restart_elevated_for_grid3(self):
        """Request UAC elevation, leaving this instance intact on cancel."""
        if sys.platform != "win32":
            return {"ok": False, "error": "Grid 3 editing is available on Windows only."}
        try:
            if getattr(sys, "frozen", False):
                executable = sys.executable
                arguments = ["--replace-instance", "--grid3", "--port", str(self.port)]
            else:
                executable = sys.executable
                arguments = [
                    "-m", "tdsnap.web", "--window", "--replace-instance",
                    "--grid3", "--port", str(self.port),
                ]
            execute = ctypes.windll.shell32.ShellExecuteW
            execute.argtypes = [
                wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR,
                wintypes.LPCWSTR, wintypes.LPCWSTR, ctypes.c_int,
            ]
            execute.restype = wintypes.HINSTANCE
            result = execute(
                None, "runas", executable, subprocess.list2cmdline(arguments),
                os.getcwd(), 1,
            )
            if result <= 32:
                return {
                    "ok": False,
                    "error": "Administrator restart was cancelled or Windows denied it.",
                }
            # The elevated child waits for this server to release the normal
            # port. Destroying the window follows the same clean shutdown path
            # as the user closing it. The user has just agreed to this one, so
            # it is not asked about again.
            self._allow_close()
            threading.Timer(0.25, self._window.destroy).start()
            return {"ok": True, "restarting": True}
        except (AttributeError, OSError) as exc:
            return {"ok": False, "error": f"Could not request administrator access: {exc}"}


def _focus_running(port: int) -> None:
    """A copy is already running: raise its window, or open a tab to it."""
    url = f"http://127.0.0.1:{port}"
    focused = localhttp.loopback_json(
        urllib.request.Request(f"{url}/api/focus", method="POST"), timeout=2  # noqa: S310
    ).get("focused", False)
    if not focused:
        # The running copy is in browser mode; point a tab at it.
        server._open_browser(url)


def _lock_down_webview(webview) -> None:
    """Keep every external link out of the app's own window.

    This window carries the native bridge (file dialogs, the administrator
    restart), which a web page must never be able to reach. With this on, a link
    that leaves the app opens in the system browser instead of loading here. It is
    pywebview's default; stating it keeps a future change of that default from
    quietly putting somebody else's page in this window.
    """
    with contextlib.suppress(Exception):
        webview.settings["OPEN_EXTERNAL_LINKS_IN_BROWSER"] = True


def _bring_to_front(window) -> None:
    """Best-effort raise/unminimize across pywebview backends."""
    with contextlib.suppress(Exception):
        window.restore()
    with contextlib.suppress(Exception):
        window.show()
    try:
        window.on_top = True
        window.on_top = False
    except Exception:  # noqa: S110 - best-effort window cleanup during shutdown
        pass


# A second press of the close button this long after the first is a decision,
# not a double-click, and closes the window even if the page never answered.
CLOSE_AGAIN_SECONDS = 2


class _CloseGuard:
    """Decides whether the window may close (REL-007).

    Closing the window stops the server and its daemon automation thread, so
    closing mid-edit used to abandon TD Snap or Grid 3 wherever the sequence
    had got to. While an edit runs the close is cancelled and the page says
    why; it can be closed as soon as the edit finishes. Otherwise the page is
    asked first, because the buttons somebody has planned live only there.

    pywebview calls this on the window's own thread, and running a script waits
    for that same thread. Talking to the page from here therefore froze the
    whole app, so it is always done from another thread, after the close has
    been cancelled.
    """

    def __init__(self, window):
        self._window = window
        self._allowed = False
        self._asked_at = None

    def allow(self) -> None:
        """Let the next close through without asking the page."""
        self._allowed = True

    def __call__(self) -> bool:
        reason = server.busy_reason()
        if reason is not None:
            self._elsewhere(lambda: self._window.evaluate_js(
                "window.aacCloseBlocked && window.aacCloseBlocked(" + json.dumps(reason) + ")"
            ))
            return False
        now = time.monotonic()
        if self._allowed:
            return True
        if self._asked_at is None:
            self._asked_at = now
            self._elsewhere(self._ask_page)
            return False
        return now - self._asked_at >= CLOSE_AGAIN_SECONDS

    def _ask_page(self) -> None:
        answer = None
        # A page that cannot be asked must not keep the window open for ever.
        with contextlib.suppress(Exception):
            answer = self._window.evaluate_js("!window.aacMayClose || window.aacMayClose()")
        self._asked_at = None
        if answer is False:
            return
        self.allow()
        self._window.destroy()

    @staticmethod
    def _elsewhere(action) -> None:
        def run():
            with contextlib.suppress(Exception):
                action()
        threading.Thread(target=run, daemon=True).start()


def _guard_closing(window):
    """Install the close guard; returns what lets the next close through."""
    guard = _CloseGuard(window)
    closing = getattr(getattr(window, "events", None), "closing", None)
    if closing is not None:
        with contextlib.suppress(Exception):
            # pywebview counts a handler's parameters, so it gets a plain function.
            closing += lambda: guard()
    return guard.allow


def run_desktop(
    port: int = server.DEFAULT_PORT,
    *,
    replace_instance: bool = False,
    initial_provider: Optional[str] = None,
) -> None:
    """Open the app in a native window; fall back to browser mode if needed."""
    try:
        import webview
    except ImportError:
        server.run(port=port)
        return

    # REL-010: one copy per user, decided by a lock taken before anything
    # else. A copy restarting itself (administrator restart for Grid 3) waits
    # for the old one to let go.
    if not instance.acquire(wait=20 if replace_instance else 0):
        _focus_running(instance.running_port() or port)
        return
    try:
        _run_desktop_holding_lock(webview, port, initial_provider)
    finally:
        instance.release()


def _run_desktop_holding_lock(webview, port, initial_provider) -> None:
    if server.instance_running(port):
        # An older version without the lock is still serving this port.
        _focus_running(port)
        return

    port = server.pick_port(port)
    url = f"http://127.0.0.1:{port}"
    if initial_provider == "grid3":
        url += "/?provider=grid3"
    server.set_native(True)
    flask_server = server.make_server(port)
    instance.record_port(port)
    server.record_start(port, "native")

    serve_thread = threading.Thread(target=flask_server.serve_forever, daemon=True)
    serve_thread.start()

    api = NativeApi(port)
    try:
        window = webview.create_window(
            WINDOW_TITLE,
            url,
            js_api=api,
            width=1100,
            height=800,
            min_size=(760, 560),
        )
        api._window = window
        server.set_focus_handler(lambda: _bring_to_front(window))
        api._allow_close = _guard_closing(window)
        _lock_down_webview(webview)
        # private_mode keeps the embedded browser from leaving anything behind: no
        # cookies, no local storage, no cache. Its profile is deleted when the window
        # closes. It is pywebview's default; stating it keeps a future change of that
        # default from quietly turning persistence on.
        webview.start(private_mode=True)
    except Exception:
        # No usable webview runtime — behave like browser mode with the
        # already-running server; the Quit button in the UI stops it.
        server.set_native(False)
        server.set_focus_handler(None)
        server._open_browser(url)
        serve_thread.join()
    else:
        # Window closed: stop the server and exit.
        flask_server.shutdown()
    server.cleanup_sessions()
    flask_server.server_close()
