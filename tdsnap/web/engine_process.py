"""The built-in suggestion engine, in a process of its own (roadmap D2, D3).

llama.cpp is native code. When it goes wrong it does not raise, it ends the
process: a build that uses processor instructions this computer does not have
is stopped by the operating system, and running out of memory aborts. Inside
the editor's own process either one closed the whole app and lost whatever had
not been saved. It also cannot be interrupted, so a request the browser had
given up on kept the engine busy and the next request timed out behind it.

So the engine lives in a child process. The child can die, or be ended because
its time is up or a newer request replaced it, and the editor carries on.

Only two things cross the pipe: a request (a dict) going in, and one of these
coming back:

    ("done", text, finished)   *finished* is False when time ran out first
    ("failed", reason)         the engine raised; it is still running
"""

import contextlib
import multiprocessing
import os
import sys
import threading
import time
from typing import NamedTuple, Optional

# How long the child is given, past its own deadline, to notice it. It checks
# between pieces of the answer, and reading a long prompt is a single step.
GRACE_SECONDS = 5.0
_POLL_SECONDS = 0.1
# STATUS_ILLEGAL_INSTRUCTION on Windows and SIGILL elsewhere.
_ILLEGAL_WINDOWS = 0xC000001D
_ILLEGAL_POSIX = -4


class Answer(NamedTuple):
    text: str
    finished: bool


class EngineError(Exception):
    """The engine produced no answer."""


class EngineFailed(EngineError):
    """The engine reported an error and is still running."""


class EngineTimeout(EngineError):
    """No answer inside the time allowed."""


class EngineSuperseded(EngineError):
    """A newer request took the engine."""


class EngineCrashed(EngineError):
    """The engine's process ended."""

    def __init__(self, exit_code: Optional[int]):
        super().__init__(f"The suggestion engine stopped (exit code {exit_code}).")
        self.exit_code = exit_code
        self.unsupported_processor = exit_code is not None and (
            exit_code == _ILLEGAL_POSIX
            or (exit_code & 0xFFFFFFFF) == _ILLEGAL_WINDOWS
        )


# ---------- inside the child ----------


def llama_options(path: str) -> dict:
    # Both stages need a cap: the binding otherwise processes prompts with
    # every logical CPU, even when generation is capped.
    threads = max(1, min(6, (os.cpu_count() or 4) // 2))
    return {
        "model_path": path,
        # Room for the whole request plus the whole answer. 2048 was not: a
        # grounded prompt (reference facts, the page's own labels, style
        # samples, rejections) plus forty phrases coming back overran it, and
        # what overran was silently cut off.
        "n_ctx": 8192,
        "n_threads": threads,
        "n_threads_batch": threads,
        "verbose": False,
    }


class Worker:
    """Holds the loaded model and answers one request at a time."""

    def __init__(self):
        self._llm = None
        self._path = None

    def _load(self, path: str):
        if self._llm is None or self._path != path:
            from llama_cpp import Llama

            self._llm = None  # let go of the old model before loading another
            self._llm = Llama(**llama_options(path))
            self._path = path
        return self._llm

    def answer(self, request: dict) -> tuple:
        if request.get("probe"):
            exercise_engine()
            return "done", "", True
        deadline = time.monotonic() + request["seconds"]
        llm = self._load(request["path"])
        pieces = []
        for chunk in llm.create_chat_completion(
            messages=request["messages"],
            response_format={"type": "json_object", "schema": request["schema"]},
            max_tokens=request["max_tokens"],
            temperature=request["temperature"],
            stream=True,
        ):
            choice = chunk["choices"][0]
            pieces.append(choice["delta"].get("content") or "")
            if choice.get("finish_reason"):
                return "done", "".join(pieces), choice["finish_reason"] == "stop"
            if time.monotonic() >= deadline:
                break
        return "done", "".join(pieces), False


def exercise_engine() -> None:
    """Load the native library and run one of its vectorised loops.

    That loop is compiled with whatever instructions the build assumes, so a
    build this processor cannot run fails here, in a second, rather than after
    a model of several gigabytes has been loaded.
    """
    import ctypes
    import glob

    import llama_cpp

    llama_cpp.llama_backend_init()
    folder = os.path.join(os.path.dirname(llama_cpp.__file__), "lib")
    found = [path for pattern in ("ggml-cpu.dll", "libggml-cpu.so", "libggml-cpu.dylib")
             for path in glob.glob(os.path.join(folder, pattern))]
    if not found:
        return
    convert = getattr(ctypes.CDLL(found[0]), "ggml_cpu_fp32_to_fp16", None)
    if convert is None:
        return
    convert.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int64]
    convert.restype = None
    count = 64
    convert((ctypes.c_float * count)(*([1.5] * count)), (ctypes.c_uint16 * count)(), count)


def _leave_with_parent() -> None:
    """End this process when the editor's ends, even in the middle of an answer."""
    parent = multiprocessing.parent_process()
    if parent is None:
        return

    def watch():
        parent.join()
        os._exit(0)

    threading.Thread(target=watch, daemon=True).start()


def serve(conn) -> None:
    """The child's whole life: answer requests until the editor goes away."""
    # A windowed build has no console; native logging to a None stream fails.
    # The handles back the process's own streams, so they are never closed.
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w")  # noqa: SIM115
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w")  # noqa: SIM115
    _leave_with_parent()
    worker = Worker()
    while True:
        try:
            request = conn.recv()
        except (EOFError, OSError):
            return
        try:
            reply = worker.answer(request)
        except Exception as exc:
            reply = ("failed", f"{type(exc).__name__}: {exc}")
        try:
            conn.send(reply)
        except OSError:
            return


# ---------- inside the editor ----------


class Engine:
    """One engine process, started when it is first needed."""

    def __init__(self, target=serve):
        self._target = target
        self._context = multiprocessing.get_context("spawn")
        self._turn = threading.Lock()  # held by the request using the child
        self._ticket_lock = threading.Lock()
        self._ticket = 0
        self._process = None
        self._conn = None
        self._path = None

    @property
    def busy(self) -> bool:
        return self._turn.locked()

    @property
    def loaded_path(self) -> Optional[str]:
        """The model the child holds in memory, if there is one."""
        process = self._process
        return self._path if process is not None and process.is_alive() else None

    def has_loaded(self, path: str) -> bool:
        return self.loaded_path == path

    def complete(self, request: dict, seconds: float, *, yielding: bool = False) -> Answer:
        """Answer *request* within about *seconds*, or raise an EngineError.

        Starting a request ends one that is still running: the browser shows
        only the newest answer, so an older one is work nobody will see. A
        *yielding* request does not: it gives up if the engine is in use.
        """
        deadline = time.monotonic() + seconds
        with self._ticket_lock:
            if yielding and self.busy:
                raise EngineSuperseded("The engine is in use.")
            self._ticket += 1
            ticket = self._ticket
        if not self._turn.acquire(timeout=max(0.1, seconds)):
            raise EngineTimeout("The suggestion engine did not become free.")
        try:
            return self._exchange(request, ticket, deadline)
        finally:
            self._turn.release()

    def _exchange(self, request: dict, ticket: int, deadline: float) -> Answer:
        if ticket != self._ticket:
            raise EngineSuperseded("A newer request took over.")
        if self._process is None or not self._process.is_alive():
            self._start()
        left = max(0.1, deadline - time.monotonic())
        # The child stops itself a little early and hands back what it has.
        own_limit = left - GRACE_SECONDS if left > 2 * GRACE_SECONDS else left
        try:
            self._conn.send({**request, "seconds": own_limit})
            while not self._conn.poll(_POLL_SECONDS):
                if ticket != self._ticket:
                    self._end_child()
                    raise EngineSuperseded("A newer request took over.")
                if time.monotonic() >= deadline:
                    self._end_child()
                    raise EngineTimeout("The suggestion engine ran out of time.")
            reply = self._conn.recv()
        except (EOFError, OSError) as exc:
            raise EngineCrashed(self._end_child()) from exc
        if reply[0] == "failed":
            raise EngineFailed(reply[1])
        self._path = request.get("path")
        return Answer(reply[1], reply[2])

    def _start(self) -> None:
        self._end_child()
        ours, theirs = self._context.Pipe()
        process = self._context.Process(
            target=self._target, args=(theirs,), name="aac-suggestions", daemon=True,
        )
        try:
            process.start()
        except OSError as exc:  # refused, for example by security software
            ours.close()
            theirs.close()
            raise EngineFailed(f"The engine process could not start: {exc}") from exc
        theirs.close()  # so the pipe reports the child's end of it closing
        self._process, self._conn = process, ours

    def _end_child(self) -> Optional[int]:
        """Make sure the child is gone. Returns the exit code it ended with."""
        process, conn = self._process, self._conn
        self._process = self._conn = self._path = None
        if conn is not None:
            with contextlib.suppress(OSError):
                conn.close()
        if process is None:
            return None
        process.join(1)  # a crashed child is already on its way out
        if process.is_alive():
            process.kill()
            process.join(5)
        return process.exitcode

    def stop(self) -> None:
        """End the child, for example when the app closes."""
        with self._ticket_lock:
            self._ticket += 1
        with self._turn:
            self._end_child()
