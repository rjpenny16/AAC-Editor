"""The suggestion engine runs in a process of its own (roadmap D2, D3).

These use real child processes with stand-in engines, because what is being
promised is about processes: one that dies, hangs, or is no longer wanted must
never take the editor, or the next request, with it.
"""

import os
import signal
import sys
import threading
import time
from types import SimpleNamespace
from typing import ClassVar

import pytest

from tdsnap.web import engine_process as ep


def _reply(conn, request):
    conn.send(("done", f"{request['messages'][0]['content']}@{os.getpid()}", True))


def echo_engine(conn):
    while True:
        _reply(conn, conn.recv())


def moody_engine(conn):
    """Does whatever the request's text says."""
    while True:
        request = conn.recv()
        word = request["messages"][0]["content"]
        if word == "crash":
            os._exit(3)
        if word == "illegal":
            # 0xC000001D as the signed number Windows takes.
            os.kill(os.getpid(), signal.SIGILL) if os.name != "nt" else os._exit(-1073741795)
        if word == "hang":
            time.sleep(600)
        if word == "refuse":
            conn.send(("failed", "ValueError: bad model"))
            continue
        _reply(conn, request)


@pytest.fixture()
def engine():
    made = ep.Engine(target=moody_engine)
    yield made
    made.stop()


def ask(engine, word, seconds=20.0):
    return engine.complete({"path": "m", "messages": [{"content": word}]}, seconds)


def test_the_engine_answers_from_another_process_and_stays_loaded(engine):
    first, second = ask(engine, "a").text, ask(engine, "b").text
    assert first.startswith("a@") and second.startswith("b@")
    child = first.split("@")[1]
    assert child == second.split("@")[1]  # the model is not loaded twice
    assert int(child) != os.getpid()


def test_an_engine_that_dies_is_reported_and_the_next_request_works(engine):
    with pytest.raises(ep.EngineCrashed) as crash:
        ask(engine, "crash")
    assert crash.value.unsupported_processor is False
    assert ask(engine, "after").text.startswith("after@")


def test_a_processor_the_engine_cannot_run_on_is_recognised(engine):
    with pytest.raises(ep.EngineCrashed) as crash:
        ask(engine, "illegal")
    assert crash.value.unsupported_processor is True


@pytest.mark.parametrize("code", [0xC000001D, -1073741795])
def test_windows_illegal_instruction_codes_are_recognised(code):
    assert ep.EngineCrashed(code).unsupported_processor is True


def test_a_request_past_its_deadline_is_stopped_and_frees_the_engine(engine):
    started = time.monotonic()
    with pytest.raises(ep.EngineTimeout):
        ask(engine, "hang", seconds=1.0)
    assert time.monotonic() - started < 8
    assert ask(engine, "after").text.startswith("after@")


def test_a_newer_request_replaces_one_still_running(engine):
    seen = []

    def older():
        try:
            ask(engine, "hang", seconds=60)
        except ep.EngineError as exc:
            seen.append(type(exc))

    thread = threading.Thread(target=older)
    thread.start()
    deadline = time.monotonic() + 15
    while not engine.busy and time.monotonic() < deadline:
        time.sleep(0.01)
    started = time.monotonic()
    assert ask(engine, "newer").text.startswith("newer@")
    assert time.monotonic() - started < 10
    thread.join(10)
    assert seen == [ep.EngineSuperseded]


def test_an_error_the_engine_reports_leaves_it_running(engine):
    pid = ask(engine, "a").text.split("@")[1]
    with pytest.raises(ep.EngineFailed, match="bad model"):
        ask(engine, "refuse")
    assert ask(engine, "b").text.endswith(f"@{pid}")


# ---------- what runs inside the child ----------


class _FakeLlama:
    made: ClassVar[list] = []

    def __init__(self, **options):
        self.options = options
        _FakeLlama.made.append(self)

    def create_chat_completion(self, **call):
        assert call["stream"] is True
        for piece in ['{"items": ', '["a", ', '"b"', "]}"]:
            yield {"choices": [{"delta": {"content": piece}, "finish_reason": None}]}
        yield {"choices": [{"delta": {}, "finish_reason": "stop"}]}


@pytest.fixture()
def fake_llama(monkeypatch):
    _FakeLlama.made = []
    monkeypatch.setitem(sys.modules, "llama_cpp", SimpleNamespace(Llama=_FakeLlama))


@pytest.mark.parametrize("cores, threads", [(1, 1), (4, 2), (12, 6), (128, 6), (None, 2)])
def test_prompt_processing_and_generation_are_both_capped(monkeypatch, cores, threads):
    monkeypatch.setattr(ep.os, "cpu_count", lambda: cores)
    options = ep.llama_options("model.gguf")
    assert options["n_threads"] == options["n_threads_batch"] == threads
    assert options["n_ctx"] == 8192


def _request(path="m", seconds=60.0):
    return {"path": path, "messages": [], "schema": {}, "max_tokens": 9,
            "temperature": 0.4, "seconds": seconds}


def test_the_worker_loads_a_model_once_and_joins_its_answer(fake_llama):
    worker = ep.Worker()
    assert worker.answer(_request()) == ("done", '{"items": ["a", "b"]}', True)
    worker.answer(_request())
    assert len(_FakeLlama.made) == 1
    worker.answer(_request(path="other"))
    assert len(_FakeLlama.made) == 2


def test_the_worker_hands_back_what_it_has_when_time_runs_out(fake_llama, monkeypatch):
    """A slow computer gets the words that were ready, not an error."""
    clock = iter([0.0, 1.0, 2.0, 99.0])
    monkeypatch.setattr(ep.time, "monotonic", lambda: next(clock, 99.0))
    kind, text, finished = ep.Worker().answer(_request(seconds=10.0))
    assert (kind, finished) == ("done", False)
    assert text.startswith('{"items": ')
    assert not text.endswith("}")


def test_an_engine_that_cannot_be_started_is_reported(engine, monkeypatch):
    """Security software can refuse the new process outright."""
    def refuse(self):
        raise OSError("blocked")

    monkeypatch.setattr(engine._context.Process, "start", refuse)
    with pytest.raises(ep.EngineFailed, match="blocked"):
        ask(engine, "a")
    monkeypatch.undo()
    assert ask(engine, "b").text.startswith("b@")
