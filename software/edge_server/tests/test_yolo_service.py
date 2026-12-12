"""YoloService 线程/租约/参数测试（用假检测器，不需要 onnxruntime）。"""

import time

import numpy as np
import pytest

from edge_server.yolo_service import YoloService


class FakeDetector:
    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.loaded = False
        self.calls = 0

    def load(self):
        self.loaded = True
        return self

    def info(self):
        return {
            "path": self.kwargs.get("model_path", ""),
            "name": "fake.onnx",
            "exists": True,
            "size_bytes": 1,
            "input": [320, 320],
            "classes": ["person"],
            "labels_path": "",
            "loaded": self.loaded,
            "end2end": False,
            "backend": "onnxruntime",
            "ort_version": "test",
            "threads": self.kwargs.get("threads", 2),
        }

    def detect(self, frame, conf=None, iou=None, max_det=None):
        self.calls += 1
        height, width = frame.shape[:2]
        return [
            {
                "label": "person",
                "class_id": 0,
                "score": 0.9,
                "box": [10.0, 20.0, 100.0, 160.0],
                "norm": [10.0 / width, 20.0 / height, 100.0 / width, 160.0 / height],
            }
        ]


@pytest.fixture()
def fake_factory():
    created = []

    def factory(**kwargs):
        detector = FakeDetector(**kwargs)
        created.append(detector)
        return detector

    factory.created = created
    return factory


def wait_until(predicate, timeout=3.0, interval=0.02):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval)
    return False


def make_service(fake_factory, **options):
    cfg = {"fps": 20, "idle_timeout_ms": 5000, "model": "fake.onnx"}
    cfg.update(options)
    return YoloService(cfg, detector_factory=fake_factory)


def test_service_disabled_by_default_and_drops_frames(fake_factory):
    service = make_service(fake_factory)
    try:
        frame = np.zeros((480, 640, 3), dtype=np.uint8)
        assert service.submit_frame(frame) is False
        payload = service.status()
        assert payload["enabled"] is False
        assert payload["detections"] == []
        assert payload["state"] == "idle"
    finally:
        service.stop()


def test_service_runs_inference_when_enabled(fake_factory):
    service = make_service(fake_factory)
    try:
        frame = np.zeros((480, 640, 3), dtype=np.uint8)
        service.set_enabled(True)
        assert wait_until(lambda: service.state == "ready")
        assert service.submit_frame(frame) is True
        assert wait_until(lambda: service.status()["stats"]["seq"] >= 1)
        payload = service.detections()
        assert payload["enabled"] is True
        assert payload["active"] is True
        assert payload["stats"]["count"] == 1
        assert payload["frame"] == {"width": 640, "height": 480}
        assert payload["counts"] == {"person": 1}
        assert payload["detections"][0]["label"] == "person"
        assert payload["params"]["fps"] == 20
        assert fake_factory.created[0].calls >= 1
    finally:
        service.stop()


def test_service_update_params_and_validation(fake_factory):
    service = make_service(fake_factory)
    try:
        payload = service.update({"conf": 0.5, "iou": 0.6, "fps": 4, "max_det": 5})
        assert payload["params"]["conf"] == 0.5
        assert payload["params"]["iou"] == 0.6
        assert payload["params"]["fps"] == 4
        assert payload["params"]["max_det"] == 5
        with pytest.raises(ValueError):
            service.update({"conf": "not-a-number"})
        with pytest.raises(ValueError):
            service.update({"enabled": "maybe"})
        assert service.status()["enabled"] is False
    finally:
        service.stop()


def test_service_lease_expires_and_is_renewed(fake_factory):
    service = make_service(fake_factory)
    try:
        service._idle_timeout = 0.3
        service.set_enabled(True)
        assert service.status()["active"] is True
        time.sleep(0.4)
        paused = service.status()
        assert paused["active"] is False
        assert paused["paused"] is True
        # 轮询会续租，恢复推理。
        resumed = service.detections()
        assert resumed["active"] is True
        assert resumed["paused"] is False
    finally:
        service.stop()


def test_service_disable_stops_accepting_frames(fake_factory):
    service = make_service(fake_factory)
    try:
        frame = np.zeros((120, 160, 3), dtype=np.uint8)
        service.set_enabled(True)
        assert wait_until(lambda: service.state == "ready")
        assert service.submit_frame(frame) is True
        service.update({"enabled": False})
        assert service.status()["enabled"] is False
        assert service.submit_frame(frame) is False
    finally:
        service.stop()


def test_service_reports_load_failure():
    def broken_factory(**kwargs):
        raise RuntimeError("onnxruntime 未安装")

    service = YoloService(
        {"fps": 10, "idle_timeout_ms": 5000},
        detector_factory=broken_factory,
    )
    try:
        service.set_enabled(True)
        assert wait_until(lambda: service.state == "error")
        payload = service.status()
        assert payload["enabled"] is False
        assert "onnxruntime" in payload["error"]
        assert payload["hint"]
    finally:
        service.stop()
