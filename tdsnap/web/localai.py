"""Built-in AI backend: llama.cpp running a small open-source model.

Nothing here is required for the editor to work — it powers the optional
word/phrase suggestions without asking the user to install anything. No model
file is shipped in the download (the smallest is ~1 GB); the app offers a
one-time download on first use, stores it in the per-user data directory, and
runs it fully offline afterwards.

Recommended model: Qwen3-4B-Instruct-2507 (Apache-2.0), Q4_K_M GGUF.
Qwen2.5 1.5B remains the fallback for smaller machines. Setup recommends Qwen3
when measured memory supports it; download size is shown before setup.

**More than one model, chosen by measurement.** A machine with the memory to
spare can run something better at niche topics, so the registry below holds
several pinned choices and ``supported`` gates each one on *measured* installed
memory — never on a guess, and never on an assumption when the measurement
fails: a machine whose RAM cannot be read is offered the default and nothing
larger.

**Pin and verify, per choice.** Every registry entry carries an immutable URL,
an exact byte size, and a SHA-256, and every download is checked against all
three plus the GGUF magic before it is moved into place. An entry missing any
of those is not a choice the app will offer — see ``pinned`` and
``scripts/verify_model_pins.py``, which confirms a pin against the publisher.

Override with the TDSNAP_MODEL_URL / TDSNAP_MODEL_FILE environment variables
(useful for smaller models on weak machines, or for tests); an override
replaces the registry with the single model it names.
"""

import contextlib
import errno
import hashlib
import json
import os
import shutil
import sys
import threading
import urllib.error
import urllib.request
from collections.abc import Sequence
from typing import NamedTuple, Optional

from ..atomic import replace_durably
from . import engine_process, prompts
from .settings import ensure_private_dir

GIB = 1024**3


class ModelChoice(NamedTuple):
    """One downloadable model, pinned hard enough to verify what arrives.

    ``repo`` and ``revision`` are the publisher and the immutable commit the
    file is taken from; ``url`` is derived from them so a pin cannot name one
    revision and fetch another. ``url_override`` exists for the environment
    override and for tests, which point at a local file.
    """

    key: str
    name: str
    license: str
    file: str
    repo: str
    revision: str
    sha256: Optional[str]
    size: Optional[int]
    min_memory_bytes: int
    size_hint: str
    summary: str
    url_override: str = ""

    @property
    def url(self) -> str:
        if self.url_override:
            return self.url_override
        if not (self.repo and self.revision and self.file):
            return ""
        return f"https://huggingface.co/{self.repo}/resolve/{self.revision}/{self.file}"

    @property
    def pinned(self) -> bool:
        """True when this entry can be verified, and so is safe to offer."""
        return bool(self.url and self.file and self.sha256 and self.size)

    @property
    def required_free_bytes(self) -> int:
        """Disk the download needs: the file, plus room not to fill the disk."""
        return max(2 * GIB, (self.size or 0) + GIB)


SMALL = ModelChoice(
    key="small",
    name="Qwen2.5 1.5B Instruct",
    license="Apache-2.0",
    file="qwen2.5-1.5b-instruct-q4_k_m.gguf",
    repo="Qwen/Qwen2.5-1.5B-Instruct-GGUF",
    revision="91cad51170dc346986eccefdc2dd33a9da36ead9",
    sha256="6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e",
    size=1_117_320_736,
    min_memory_bytes=4 * GIB,
    size_hint="about 1 GB",
    summary="Runs on a clinic laptop. The right choice on a small machine.",
)

# Verified against the publisher's immutable LFS metadata. The memory gate
# keeps this optional upgrade available only to machines that can run it.
LARGE = ModelChoice(
    key="large",
    name="Qwen2.5 7B Instruct",
    license="Apache-2.0",
    file="Qwen2.5-7B-Instruct-Q4_K_M.gguf",
    repo="bartowski/Qwen2.5-7B-Instruct-GGUF",
    revision="8911e8a47f92bac19d6f5c64a2e2095bd2f7d031",
    sha256="65b8fcd92af6b4fefa935c625d1ac27ea29dcb6ee14589c55a8f115ceaaa1423",
    size=4_683_074_240,
    # Windows reports usable RAM: a nominal 16 GB laptop commonly reports
    # 15.x GiB after firmware/GPU reservations. Allow that ordinary headroom.
    min_memory_bytes=15 * GIB,
    size_hint="about 4.7 GB",
    summary="Larger model for detailed topics. Needs 16 GB of memory; slower on CPU.",
)

QWEN3 = ModelChoice(
    key="qwen3",
    name="Qwen3 4B Instruct 2507",
    license="Apache-2.0",
    file="Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
    repo="unsloth/Qwen3-4B-Instruct-2507-GGUF",
    revision="a06e946bb6b655725eafa393f4a9745d460374c9",
    sha256="3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597",
    size=2_497_281_120,
    # Tested peak resident usage was 5.53 GB. Leave room for Windows and the
    # editor: nominal 12 GB machines commonly report 11.x GiB of usable RAM.
    min_memory_bytes=11 * GIB,
    size_hint="about 2.5 GB",
    summary="Recommended for vocabulary. Faster than 7B in our tests; needs about 12 GB RAM.",
)

CHOICES = (SMALL, QWEN3, LARGE)


def _environment_override() -> Optional[ModelChoice]:
    """A single model named by the environment, replacing the registry.

    Whoever sets these has said exactly which file to fetch, so it is offered
    with whatever verification they supplied — the GGUF magic always, the size
    and hash when given — and never gated on memory.
    """
    url = os.environ.get("TDSNAP_MODEL_URL", "").strip()
    file = os.environ.get("TDSNAP_MODEL_FILE", "").strip()
    if not url and not file:
        return None
    size = os.environ.get("TDSNAP_MODEL_SIZE", "").strip()
    chosen_file = file or SMALL.file
    return ModelChoice(
        key="custom",
        # Named after the file, not after the variable that set it: this name
        # reaches the support report and the eval report, where "the model set
        # by an environment variable" says nothing about which model ran.
        name=f"Custom model ({chosen_file})",
        license="as supplied",
        file=chosen_file,
        repo="",
        revision="",
        url_override=url or SMALL.url,
        sha256=os.environ.get("TDSNAP_MODEL_SHA256") or None,
        size=int(size) if size.isdigit() else None,
        min_memory_bytes=0,
        size_hint="as supplied",
        summary="Set by this installation's environment.",
    )


def _registry() -> tuple[ModelChoice, ...]:
    override = _environment_override()
    if override is not None:
        return (override,)
    return tuple(choice for choice in CHOICES if choice.pinned)


# Read once: the environment does not change under a running app, and the smoke
# test reloads this module after setting it.
REGISTRY = _registry()
DEFAULT_KEY = REGISTRY[0].key

# Headroom the disk check falls back on when free space cannot be read. Each
# choice states its own requirement; this is only the floor, so a download can
# never fill the disk and fail (or break the user's machine) at 99%.
REQUIRED_FREE_BYTES = REGISTRY[0].required_free_bytes

_download = {
    "status": "idle", "done": 0, "total": 0, "error": None, "detail": None,
    "model": DEFAULT_KEY,
}
_download_lock = threading.Lock()
_ENGINE = engine_process.Engine()
# Why the engine cannot run on this computer, once that is known. Kept until
# the app is restarted: the processor will not change before then.
_engine_problem: Optional[str] = None
_probe_state = {"started": False, "running": False}
_probe_lock = threading.Lock()
_validations: dict = {}
_validation_lock = threading.Lock()


def choices() -> tuple[ModelChoice, ...]:
    """Every model this build is willing to download, default first."""
    return REGISTRY


def choice_for(key: Optional[str] = None) -> ModelChoice:
    """The registry entry for *key*, falling back to the default."""
    for choice in REGISTRY:
        if choice.key == key:
            return choice
    return REGISTRY[0]


def _models_dir(create: bool = False) -> str:
    """Per-user data dir: %LOCALAPPDATA% on Windows, XDG data home elsewhere.

    The folder is only created when a download is about to write into it
    (``create=True``), so asking whether a model is installed leaves nothing on
    disk. Opening the suggestions panel on a fresh install must not make a folder
    appear on a computer where the person has not asked for anything.
    """
    if os.name == "nt":
        base = os.environ.get("LOCALAPPDATA", os.path.expanduser("~"))
    else:
        base = os.environ.get(
            "XDG_DATA_HOME", os.path.join(os.path.expanduser("~"), ".local", "share")
        )
    root = os.path.join(base, "tdsnap-editor")
    path = os.path.join(root, "models")
    if create:
        ensure_private_dir(root)
        ensure_private_dir(path)
    return path


def model_path(key: Optional[str] = None) -> str:
    """Where *key*'s file lives. Each choice keeps its own file, so downloading
    a second model never destroys the one that already worked."""
    return os.path.join(_models_dir(), choice_for(key).file)


def total_memory_bytes() -> int:
    """Installed physical memory, or 0 when it cannot be measured.

    0 is not "assume plenty": every caller treats an unmeasured machine as one
    that gets the default model and nothing larger.
    """
    if os.name == "nt":
        return _windows_memory_bytes()
    try:
        return int(os.sysconf("SC_PAGE_SIZE")) * int(os.sysconf("SC_PHYS_PAGES"))
    except (AttributeError, ValueError, OSError):
        return 0


def _windows_memory_bytes() -> int:
    try:
        import ctypes

        class MemoryStatusEx(ctypes.Structure):
            _fields_ = [
                ("dwLength", ctypes.c_ulong),
                ("dwMemoryLoad", ctypes.c_ulong),
                ("ullTotalPhys", ctypes.c_ulonglong),
                ("ullAvailPhys", ctypes.c_ulonglong),
                ("ullTotalPageFile", ctypes.c_ulonglong),
                ("ullAvailPageFile", ctypes.c_ulonglong),
                ("ullTotalVirtual", ctypes.c_ulonglong),
                ("ullAvailVirtual", ctypes.c_ulonglong),
                ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
            ]

        status = MemoryStatusEx()
        status.dwLength = ctypes.sizeof(MemoryStatusEx)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            return int(status.ullTotalPhys)
    except Exception:
        return 0
    return 0


def available_memory_bytes() -> int:
    """Physical memory free right now, or 0 when it cannot be measured."""
    if os.name == "nt":
        try:
            import ctypes

            class MemoryStatusEx(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            status = MemoryStatusEx()
            status.dwLength = ctypes.sizeof(MemoryStatusEx)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
                return int(status.ullAvailPhys)
        except Exception:
            return 0
        return 0
    try:
        return int(os.sysconf("SC_PAGE_SIZE")) * int(os.sysconf("SC_AVPHYS_PAGES"))
    except (AttributeError, ValueError, OSError):
        return 0


# A loaded model needs roughly its file size plus working memory.
LOAD_HEADROOM = 1.3


def _available_for_a_model() -> int:
    """Free memory, counting what a loaded model gives back when replaced."""
    free = available_memory_bytes()
    loaded = _ENGINE.loaded_path
    if free > 0 and loaded:
        with contextlib.suppress(OSError):
            free += int(os.path.getsize(loaded) * LOAD_HEADROOM)
    return free


def _memory_refusal(path: str, available: Optional[int] = None) -> Optional[str]:
    """Why the model should not be loaded now, judged on *available* memory.

    REL-022: the memory gate used total RAM, so a machine with other programs
    open could pass it and then abort inside llama.cpp, which takes the whole
    editor down with it. Unmeasurable memory does not refuse (the size gate in
    ``supported`` still applies), and neither does a model already loaded.
    """
    if available is None and _ENGINE.has_loaded(path):
        return None
    try:
        needed = int(os.path.getsize(path) * LOAD_HEADROOM)
    except OSError:
        return None
    free = _available_for_a_model() if available is None else available
    if free <= 0 or free >= needed:
        return None
    return (
        f"There isn't enough free memory to start suggestions right now (they need "
        f"about {needed / GIB:.1f} GB free; {free / GIB:.1f} GB is free). Close other "
        "programs and try again. Editing is not affected."
    )


def runnable_key(preferred: Optional[str] = None) -> tuple[str, str]:
    """``(key, note)``: the model to run now, and why it is not the usual one.

    With other programs open there may be too little memory for the larger
    model but enough for a smaller one that is already downloaded. Smaller
    suggestions beat a refusal.
    """
    key = active_key(preferred)
    if _memory_refusal(model_path(key)) is None:
        return key, ""
    others = [other for other in downloaded_keys() if other != key]
    others.sort(key=lambda other: choice_for(other).size or 0, reverse=True)
    for other in others:
        if _memory_refusal(model_path(other)) is None:
            return other, (
                "Memory is short right now, so these came from the smaller model "
                f"({choice_for(other).name}). Close other programs to use "
                f"{choice_for(key).name}."
            )
    return key, ""


def supported(choice: ModelChoice, memory: Optional[int] = None) -> tuple[bool, str]:
    """``(ok, reason)`` for running *choice* on this machine.

    The default choice is always offered — refusing it would leave a user with
    no built-in suggestions at all, and it is the one sized for a weak machine.
    Anything larger has to clear a measured bar.
    """
    if choice.key == REGISTRY[0].key or choice.min_memory_bytes <= 0:
        return True, ""
    measured = total_memory_bytes() if memory is None else memory
    if measured <= 0:
        return False, (
            "This computer's memory couldn't be measured, so only the "
            "recommended model is offered."
        )
    if measured < choice.min_memory_bytes:
        return False, (
            f"This computer has about {measured / GIB:.0f} GB of memory; "
            f"{choice.name} needs about {choice.min_memory_bytes / GIB:.0f} GB."
        )
    return True, ""


def launch_mode() -> str:
    """"installed" in the packaged app (PyInstaller sets ``sys.frozen``),
    "source" when started from a checkout by launch.bat, launch.sh or
    ``python -m tdsnap.web``. The two can differ in whether the built-in
    engine is present (REL-028), so the panel names which one is running."""
    return "installed" if getattr(sys, "frozen", False) else "source"


def engine_available() -> bool:
    """True when llama-cpp-python is installed (bundled in the packaged app).

    This used to import llama_cpp to find out, which loads its native
    library and numpy. Once the first status check no longer waited on an
    Ollama probe (REL-028), that import ran at the moment the window opened
    and starved the server's other request threads; the packaged smoke
    test's /api/config then timed out. Finding the module is enough to know
    it is installed; it is imported when a model is actually loaded, where a
    broken install is reported as a load failure.
    """
    if "llama_cpp" in sys.modules:
        return True
    try:
        import importlib.util

        return importlib.util.find_spec("llama_cpp") is not None
    except (ImportError, ValueError):
        return False


# ---------- when the engine itself is the problem ----------

DEFAULT_TIMEOUT_SECONDS = 130.0
TOOK_TOO_LONG = (
    "Suggestions took too long on this computer. Try again, ask for fewer, or "
    "choose a smaller model under Suggestion settings."
)
CANNOT_START = (
    "The suggestion engine couldn't start on this computer. Editing is not affected."
)


def _unsupported_processor() -> str:
    message = (
        "This computer's processor can't run the suggestion engine in this copy "
        "of AAC Editor. Editing is not affected."
    )
    if launch_mode() == "source":
        message += (
            " Close AAC Editor and start it again with launch.bat or launch.sh, "
            "which installs the engine version that suits most computers."
        )
    return message


def _plain_engine_error(exc: engine_process.EngineError) -> str:
    """What to tell the person. A reason they cannot act on stays out of it."""
    global _engine_problem
    if isinstance(exc, engine_process.EngineSuperseded):
        return "A newer request for suggestions replaced this one."
    if isinstance(exc, engine_process.EngineTimeout):
        return TOOK_TOO_LONG
    if isinstance(exc, engine_process.EngineCrashed):
        if exc.unsupported_processor:
            _engine_problem = _unsupported_processor()
            return _engine_problem
        return (
            "The suggestion engine stopped unexpectedly, and nothing on your page was "
            "affected. Try again. If it keeps happening, close other programs or "
            "choose a smaller model under Suggestion settings."
        )
    return CANNOT_START


def _probe() -> None:
    """Start the engine once, without a model, and remember if it cannot run.

    Finding the module (``engine_available``) says it is installed, not that
    it works here: a missing system library or an unsupported processor used
    to show as "Ready" and then fail on the first request.
    """
    global _engine_problem
    try:
        _ENGINE.complete({"probe": True}, 60, yielding=True)
    except (engine_process.EngineCrashed, engine_process.EngineFailed) as exc:
        plain = _plain_engine_error(exc)
        _engine_problem = _engine_problem or (
            CANNOT_START if isinstance(exc, engine_process.EngineFailed) else plain)
    except engine_process.EngineError:
        return  # busy or replaced by a real request, which will find out itself


def _probe_in_background() -> None:
    with _probe_lock:
        if _probe_state["started"]:
            return
        _probe_state.update(started=True, running=True)

    def run():
        try:
            _probe()
        finally:
            _probe_state["running"] = False

    threading.Thread(target=run, name="probe-engine", daemon=True).start()


VERIFYING = "The suggestion model is being checked."
_verifying: set = set()


def _sidecar_path(path: str) -> str:
    return path + ".verified.json"


def _write_sidecar(path: str, sha256: Optional[str]) -> None:
    """Record that *path*, as it is now, passed its full check (REL-008)."""
    with contextlib.suppress(OSError):
        stat = os.stat(path)
        with open(_sidecar_path(path), "w", encoding="utf-8") as handle:
            json.dump({"size": stat.st_size, "mtime_ns": stat.st_mtime_ns,
                       "sha256": (sha256 or "").lower()}, handle)


def _sidecar_matches(path: str, stat, sha256: Optional[str]) -> bool:
    try:
        with open(_sidecar_path(path), encoding="utf-8") as handle:
            record = json.load(handle)
    except (OSError, ValueError):
        return False
    return (
        isinstance(record, dict)
        and record.get("size") == stat.st_size
        and record.get("mtime_ns") == stat.st_mtime_ns
        and record.get("sha256") == (sha256 or "").lower()
    )


def _full_check(path: str, choice) -> Optional[str]:
    digest = hashlib.sha256() if choice.sha256 else None
    try:
        with open(path, "rb") as handle:
            magic = handle.read(4)
            if magic != b"GGUF":
                return "The downloaded file is not a GGUF model."
            if digest:
                digest.update(magic)
                while chunk := handle.read(1024 * 1024):
                    digest.update(chunk)
    except OSError as exc:
        return f"The downloaded model could not be read: {exc}"
    if digest and digest.hexdigest().lower() != choice.sha256.lower():
        return "The downloaded model failed its integrity check."
    return None


def _validation_error(key: Optional[str] = None, *, wait: bool = False) -> Optional[str]:
    """Return why a model is unsafe to load, or None.

    REL-008: this hashed every installed model (gigabytes) on the status
    request path; from a cold disk the first check after launch could exceed
    the browser's 10 s and suggestions showed as unavailable until a reload.
    The full SHA-256 now runs at install, and its result is kept beside the
    model as a sidecar record of size, modification time and hash. A status
    check that finds a matching sidecar reads only the first four bytes. One
    that does not (a model installed by an older version, or changed on
    disk) starts the full check in the background and reports VERIFYING
    meanwhile; a caller that is about to load the model passes ``wait=True``
    and gets the full check inline.
    """
    choice = choice_for(key)
    path = model_path(choice.key)
    try:
        stat = os.stat(path)
    except OSError:
        return "The AI model hasn't been downloaded yet."
    signature = (path, stat.st_size, stat.st_mtime_ns, choice.sha256, choice.size)
    with _validation_lock:
        cached = _validations.get(choice.key)
        if cached and cached[0] == signature:
            return cached[1]
    if choice.size is not None and stat.st_size != choice.size:
        error = "The downloaded model has the wrong size."
    elif _sidecar_matches(path, stat, choice.sha256):
        try:
            with open(path, "rb") as handle:
                error = None if handle.read(4) == b"GGUF" else (
                    "The downloaded file is not a GGUF model.")
        except OSError as exc:
            error = f"The downloaded model could not be read: {exc}"
    elif not wait:
        _verify_in_background(choice)
        return VERIFYING
    else:
        error = _full_check(path, choice)
        if error is None:
            _write_sidecar(path, choice.sha256)
    with _validation_lock:
        _validations[choice.key] = (signature, error)
    return error


def _verify_in_background(choice) -> None:
    with _validation_lock:
        if choice.key in _verifying:
            return
        _verifying.add(choice.key)

    def run():
        try:
            _validation_error(choice.key, wait=True)
        finally:
            with _validation_lock:
                _verifying.discard(choice.key)

    threading.Thread(target=run, name=f"verify-{choice.key}", daemon=True).start()


def verifying() -> bool:
    """Whether a background model check is running now."""
    with _validation_lock:
        return bool(_verifying)


def is_downloaded(key: Optional[str] = None) -> bool:
    return _validation_error(key) is None


def downloaded_keys() -> list[str]:
    return [choice.key for choice in REGISTRY if is_downloaded(choice.key)]


def active_key(preferred: Optional[str] = None) -> str:
    """Which model a generation would actually use.

    A preference only counts when that model is on disk — otherwise picking the
    bigger one in Settings would break suggestions that were working, which is
    never what choosing a model is meant to do.
    """
    ready = downloaded_keys()
    if preferred and preferred in ready:
        return preferred
    if ready:
        recommended = recommended_key()
        return recommended if recommended in ready else ready[0]
    if any(c.key == preferred for c in REGISTRY):
        return preferred
    return recommended_key()


def recommended_key() -> str:
    """Prefer the measured efficiency winner when this machine supports it."""
    memory = total_memory_bytes()
    for choice in REGISTRY:
        if choice.key == QWEN3.key and supported(choice, memory)[0]:
            return choice.key
    return next((choice.key for choice in reversed(REGISTRY)
                 if supported(choice, memory)[0]), DEFAULT_KEY)


def download_state() -> dict:
    with _download_lock:
        return dict(_download)


def _free_disk_bytes() -> int:
    try:
        return shutil.disk_usage(_models_dir()).free
    except OSError:
        return REQUIRED_FREE_BYTES  # can't tell; let the download try


def plain_download_error(exc: BaseException) -> str:
    """One plain sentence and a next step for a failed download.

    Raw exception text can carry a local file path or a socket error number, so
    it goes to ``detail`` (for the support report), never to the screen. A
    ``ValueError`` is one of this module's own checks and is already plain.
    """
    if isinstance(exc, ValueError):
        return str(exc)
    if isinstance(exc, urllib.error.HTTPError):
        return (f"The model server answered with an error (HTTP {exc.code}). "
                "Try again in a little while.")
    if isinstance(exc, (urllib.error.URLError, TimeoutError, ConnectionError)):
        return ("Couldn't reach the model server. Check your internet "
                "connection and try again.")
    if isinstance(exc, OSError) and exc.errno in (errno.ENOSPC, errno.EDQUOT):
        return "The disk filled up during the download. Free some space and try again."
    if isinstance(exc, OSError):
        return ("Couldn't save the model file. Check that the folder is "
                "writable and try again.")
    return "The model download failed. Try again."


def _remove_stale_parts() -> None:
    """Delete ``.part`` files left by a download that was killed mid-transfer.

    A crash, power loss, or force-quit skips the cleanup in the download thread,
    and a ``.part`` file can be several gigabytes. It would otherwise sit there
    forever (a different model never overwrites it) and eat the free space the
    next download is checked against. Only called while no download is running.
    """
    directory = _models_dir()
    with contextlib.suppress(OSError):
        for name in os.listdir(directory):
            if name.endswith(".part"):
                with contextlib.suppress(OSError):
                    os.remove(os.path.join(directory, name))


def cleanup_at_startup(holds_single_instance_lock: bool) -> None:
    """Remove a killed download's ``.part`` files when the app starts (D6).

    They used to be removed only when the next download started, so a
    multi-gigabyte leftover could sit there for months. Startup is only safe
    for this while this process holds the single-instance lock: otherwise
    another copy could be in the middle of writing that very file (REL-010).
    """
    if not holds_single_instance_lock:
        return
    with _download_lock:
        if _download.get("status") == "downloading":
            return
    _remove_stale_parts()


def start_download(key: Optional[str] = None) -> dict:
    """Kick off the one-time model download in a background thread."""
    choice = choice_for(key)
    ok, reason = supported(choice)
    with _download_lock:
        if _download["status"] == "downloading" or \
                _validation_error(choice.key, wait=True) is None:
            return dict(_download)
        if not ok:
            _download.update(
                status="error", done=0, total=0, model=choice.key, error=reason
            )
            return dict(_download)
        _models_dir(create=True)  # a download is about to write here, and only now
        _remove_stale_parts()
        free = _free_disk_bytes()
        if free < choice.required_free_bytes:
            _download.update(
                status="error", done=0, total=0, model=choice.key,
                error=f"Not enough free disk space: {choice.name} needs about "
                      f"{choice.required_free_bytes / 1e9:.0f} GB free, but only "
                      f"{free / 1e9:.1f} GB is available. "
                      "Free some space and try again.",
            )
            return dict(_download)
        _download.update(
            status="downloading", done=0, total=0, error=None, detail=None,
            model=choice.key
        )

    def work():
        part = model_path(choice.key) + ".part"
        try:
            # pinned model URL; the download is size- and SHA-256-verified
            request = urllib.request.Request(  # noqa: S310
                choice.url, headers={"User-Agent": "tdsnap-editor"}
            )
            digest = hashlib.sha256()
            first_bytes = b""
            written = 0
            # pinned model URL; the download is size- and SHA-256-verified
            with urllib.request.urlopen(request, timeout=60) as response:  # noqa: S310
                total = int(response.headers.get("Content-Length") or 0)
                with _download_lock:
                    _download["total"] = total
                with open(part, "wb") as handle:
                    while True:
                        chunk = response.read(1024 * 512)
                        if not chunk:
                            break
                        handle.write(chunk)
                        digest.update(chunk)
                        written += len(chunk)
                        # A server that keeps sending past the pinned size must not
                        # fill the disk before the final size check can run.
                        if choice.size is not None and written > choice.size:
                            raise ValueError("The model download has the wrong size.")
                        if len(first_bytes) < 4:
                            first_bytes = (first_bytes + chunk)[:4]
                        with _download_lock:
                            _download["done"] += len(chunk)
                    handle.flush()
                    os.fsync(handle.fileno())  # durable before it replaces the model
            size = os.path.getsize(part)
            if first_bytes != b"GGUF":
                raise ValueError("The download is not a GGUF model.")
            if choice.size is not None and size != choice.size:
                raise ValueError("The model download has the wrong size.")
            if choice.sha256 and digest.hexdigest().lower() != choice.sha256.lower():
                raise ValueError("The model download failed its integrity check.")
            replace_durably(part, model_path(choice.key))
            # Checked in full just now; the sidecar lets every later status
            # check skip the hash (REL-008).
            _write_sidecar(model_path(choice.key), choice.sha256)
            with _validation_lock:
                _validations.pop(choice.key, None)
            with _download_lock:
                _download["status"] = "ready"
        except Exception as exc:  # network errors surface in the UI
            with contextlib.suppress(OSError):
                os.remove(part)
            with _download_lock:
                _download.update(
                    status="error", error=plain_download_error(exc), detail=str(exc)
                )

    threading.Thread(target=work, daemon=True).start()
    return download_state()


def status(preferred: Optional[str] = None) -> dict:
    """Everything the UI needs to describe the built-in engine, in one read."""
    memory = total_memory_bytes()
    selected = active_key(preferred)
    described = []
    for choice in REGISTRY:
        ok, reason = supported(choice, memory)
        described.append({
            "key": choice.key,
            "name": choice.name,
            "license": choice.license,
            "size": choice.size_hint,
            "summary": choice.summary,
            "downloaded": is_downloaded(choice.key),
            "supported": ok,
            "reason": reason,
        })
    active = choice_for(selected)
    available, downloaded = engine_available(), is_downloaded(selected)
    if available and downloaded:
        _probe_in_background()
    return {
        "engine_available": available,
        "engine_problem": _engine_problem,
        "probing": _probe_state["running"],
        "downloaded": downloaded,
        "verifying": verifying(),
        "download": download_state(),
        "selected": selected,
        "memory_bytes": memory,
        "memory_measured": memory > 0,
        "choices": described,
        # The one the rest of the UI talks about, kept flat because most of the
        # panel only ever names a single model.
        "model": {
            "key": active.key,
            "name": active.name,
            "license": active.license,
            "size": active.size_hint,
        },
    }


def generate_words(
    category: str,
    count: int = 10,
    kind: str = "words",
    function: Optional[str] = None,
    existing: Optional[Sequence[str]] = None,
    reference: Optional[str] = None,
    avoid: Optional[Sequence[str]] = None,
    like: Optional[Sequence[str]] = None,
    style: Optional[Sequence[str]] = None,
    already: Optional[Sequence[str]] = None,
    request: Optional[str] = None,
    model_key: Optional[str] = None,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
) -> tuple[list, Optional[str]]:
    """Return ``(words, error)`` from the built-in model.

    An answer cut off by *timeout* still counts for every complete item in
    it: on a slow computer some words are worth more than an apology.
    """
    if not engine_available():
        return [], "The built-in AI engine isn't available in this install."
    key = active_key(model_key)
    error = _validation_error(key, wait=True)
    if error:
        return [], error
    count = max(1, min(int(count), 60))
    messages = prompts.build_messages(
        category, count, kind, function, existing, reference,
        avoid=avoid, like=like, style=style, already=already, request=request,
    )
    path = model_path(key)
    refusal = _memory_refusal(path)
    if refusal:
        return [], refusal
    try:
        answer = _ENGINE.complete({
            "path": path,
            "messages": messages,
            "schema": prompts.response_schema(kind, function),
            "max_tokens": prompts.token_budget(count, kind),
            "temperature": 0.25 if reference else 0.4,
        }, timeout)
    except engine_process.EngineError as exc:
        return [], _plain_engine_error(exc)
    # What is already on the page, and what the user threw away, are dropped
    # here rather than in the browser: filtering after the fact is how a
    # request for ten suggestions quietly becomes four.
    words = prompts.parse_items(
        answer.text, count, kind, category,
        exclude=[*(existing or []), *(avoid or []), *(already or [])],
    )
    if not words and not answer.finished:
        return [], TOOK_TOO_LONG
    if words is None:
        return [], "The built-in model returned something that wasn't valid JSON."
    return words, None
