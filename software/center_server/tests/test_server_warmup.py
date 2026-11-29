"""启动后自动预热（server._start_auto_warmup）的单元测试。"""

from __future__ import annotations

import threading

from center_server.errors import ApiError
from center_server.server import _auto_warmup_enabled, _start_auto_warmup


class FakeService:
    def __init__(self, failures: int = 0) -> None:
        self.calls = 0
        self.failures = failures
        self.done = threading.Event()

    def warmup(self):
        self.calls += 1
        if self.calls <= self.failures:
            raise ApiError("模拟加载失败", code="model_unavailable")
        self.done.set()
        return {"ok": True, "model_latency_ms": 1.0}

    def status(self):
        return {"model": {"device": "cuda", "dtype": "float16"}}


def _cfg(**model):
    return {"model": {"backend": "smolvla", **model}}


def test_auto_warmup_runs_once() -> None:
    service = FakeService()
    thread = _start_auto_warmup(service, _cfg(), retry_delay=0.0)
    assert thread is not None
    assert service.done.wait(2.0)
    thread.join(2.0)
    assert service.calls == 1


def test_auto_warmup_retries_until_loaded() -> None:
    service = FakeService(failures=2)
    thread = _start_auto_warmup(service, _cfg(), attempts=3, retry_delay=0.01)
    assert thread is not None
    assert service.done.wait(2.0)
    thread.join(2.0)
    assert service.calls == 3


def test_auto_warmup_gives_up_after_attempts() -> None:
    service = FakeService(failures=10)
    thread = _start_auto_warmup(service, _cfg(), attempts=2, retry_delay=0.01)
    assert thread is not None
    thread.join(2.0)
    assert service.calls == 2
    assert not service.done.is_set()


def test_auto_warmup_skipped_for_stub() -> None:
    assert _auto_warmup_enabled(_cfg(backend="stub")) is False
    service = FakeService()
    assert _start_auto_warmup(service, _cfg(backend="stub")) is None
    assert service.calls == 0


def test_auto_warmup_can_be_disabled() -> None:
    assert _auto_warmup_enabled(_cfg(warmup_on_start=False)) is False
    service = FakeService()
    assert _start_auto_warmup(service, _cfg(warmup_on_start=False)) is None
    assert service.calls == 0


def test_auto_warmup_default_on() -> None:
    assert _auto_warmup_enabled(_cfg()) is True
