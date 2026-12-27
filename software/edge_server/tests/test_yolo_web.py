"""``/yolo`` 页面与 ``/api/yolo`` 路由测试（假 runtime，不依赖 ROS/onnxruntime）。"""

import http.client
import json
import time
import urllib.error
import urllib.request

import pytest

from edge_server.edge_web import EdgeHttpApp, EdgeHttpServer


class FakeYoloRuntime:
    started_monotonic = 1.0
    ip_address = "127.0.0.1"

    def __init__(self, with_yolo=True):
        self.with_yolo = with_yolo
        self.updates = []
        self.detection_reads = 0
        self.enabled = False
        if not with_yolo:
            for name in ("yolo_status", "yolo_detections", "yolo_update"):
                setattr(self, name, None)

    def _payload(self):
        return {
            "ok": True,
            "enabled": self.enabled,
            "active": self.enabled,
            "paused": False,
            "state": "ready" if self.enabled else "idle",
            "error": "",
            "hint": "",
            "model": {
                "path": "/opt/edge_server/share/edge_server/model/yolov8n.onnx",
                "name": "yolov8n.onnx",
                "exists": True,
                "input": [320, 320],
                "classes": ["person"] * 80,
                "threads": 2,
                "runtime_available": True,
                "ort_version": "1.19.2",
                "backend": "onnxruntime",
                "loaded": self.enabled,
            },
            "params": {"conf": 0.25, "iou": 0.45, "fps": 2.0, "max_det": 20},
            "lease": {"timeout_ms": 15000, "remaining_ms": 14000},
            "stats": {"seq": 3, "infer_ms": 302.4, "fps": 2.0, "count": 1, "age_ms": 120},
            "frame": {"width": 640, "height": 480},
            "counts": {"person": 1},
            "detections": [
                {
                    "label": "person",
                    "class_id": 0,
                    "score": 0.91,
                    "box": [10.0, 20.0, 100.0, 160.0],
                    "norm": [0.0156, 0.0417, 0.1563, 0.3333],
                }
            ],
        }

    def yolo_status(self):
        return self._payload()

    def yolo_detections(self):
        self.detection_reads += 1
        return self._payload()

    def yolo_update(self, fields):
        self.updates.append(dict(fields))
        if "conf" in fields and not isinstance(fields["conf"], (int, float)):
            raise ValueError("conf 必须是数字")
        if "enabled" in fields:
            self.enabled = bool(fields["enabled"])
        return self._payload()

    # 其它路由用不到的方法
    def edge_module(self):
        return {"id": "edge", "name": "Edge Server"}


def started_server(tmp_path, runtime, files=None):
    for name, content in (files or {}).items():
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
    app = EdgeHttpApp(runtime, static_root=str(tmp_path), stream_port=19090)
    server = EdgeHttpServer("127.0.0.1", 0, app)
    assert server.start(), server.info()
    return server


def request(port, path, method="GET", data=None, headers=None):
    url = f"http://127.0.0.1:{port}{path}"
    body = data.encode("utf-8") if isinstance(data, str) else data
    req = urllib.request.Request(url, data=body, method=method)
    for key, value in (headers or {}).items():
        req.add_header(key, value)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=3.0) as response:
            return response.status, dict(response.headers), response.read()
    except urllib.error.HTTPError as exc:
        return exc.code, dict(exc.headers), exc.read()


@pytest.fixture()
def yolo_server(tmp_path):
    runtime = FakeYoloRuntime()
    server = started_server(
        tmp_path,
        runtime,
        {"index.html": "<html>edge</html>", "yolo.html": "<html>yolo</html>"},
    )
    try:
        yield server.info()["port"], runtime
    finally:
        server.stop()


def test_yolo_alias_serves_page_with_static_cache(yolo_server):
    port, _ = yolo_server
    status, headers, body = request(port, "/yolo")
    assert status == 200
    assert body == b"<html>yolo</html>"
    # 静态页面统一 30 天缓存（实时数据才 no-store）
    assert headers["Cache-Control"] == "public, max-age=2592000"
    assert "text/html" in headers["Content-Type"]


def test_get_yolo_status(yolo_server):
    port, _ = yolo_server
    status, _, body = request(port, "/api/yolo")
    assert status == 200
    payload = json.loads(body)
    assert payload["enabled"] is False
    assert payload["model"]["input"] == [320, 320]
    assert payload["params"]["fps"] == 2.0


def test_get_yolo_detections_renews_lease(yolo_server):
    port, runtime = yolo_server
    status, _, body = request(port, "/api/yolo/detections")
    assert status == 200
    payload = json.loads(body)
    assert payload["detections"][0]["label"] == "person"
    assert runtime.detection_reads == 1


@pytest.mark.parametrize(
    "path", ["/api/yolo/detections/stream", "/api/yolo/stream"]
)
def test_yolo_detections_sse_stream_renews_lease(yolo_server, path):
    port, runtime = yolo_server
    runtime.enabled = True
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
    try:
        conn.request(
            "GET",
            path,
            headers={"Accept": "text/event-stream"},
        )
        response = conn.getresponse()
        assert response.status == 200
        assert response.getheader("Content-Type", "").startswith("text/event-stream")
        assert response.getheader("Cache-Control") == "no-store"
        payloads = []
        deadline = time.time() + 3.0
        while len(payloads) < 2 and time.time() < deadline:
            line = response.readline()
            if not line:
                break
            text = line.decode("utf-8").strip()
            if text.startswith("data:"):
                payloads.append(json.loads(text[len("data:"):].strip()))
        assert len(payloads) >= 2
        assert payloads[0]["detections"][0]["label"] == "person"
        assert payloads[0]["enabled"] is True
        assert runtime.detection_reads >= 2
    finally:
        conn.close()


def test_post_yolo_updates_and_returns_status(yolo_server):
    port, runtime = yolo_server
    status, _, body = request(
        port,
        "/api/yolo",
        method="POST",
        data=json.dumps({"enabled": True, "conf": 0.4}),
        headers={"Content-Type": "application/json"},
    )
    assert status == 200
    assert runtime.updates == [{"enabled": True, "conf": 0.4}]
    assert json.loads(body)["enabled"] is True


def test_post_yolo_invalid_value_returns_400(yolo_server):
    port, _ = yolo_server
    status, _, body = request(
        port,
        "/api/yolo",
        method="POST",
        data=json.dumps({"conf": "abc"}),
        headers={"Content-Type": "application/json"},
    )
    assert status == 400
    payload = json.loads(body)
    assert payload["error"]["code"] == "invalid_yolo_request"


def test_post_yolo_form_fields(yolo_server):
    port, runtime = yolo_server
    status, _, _ = request(
        port,
        "/api/yolo",
        method="POST",
        data="enabled=1&fps=3",
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert status == 200
    assert runtime.updates == [{"enabled": "1", "fps": "3"}]


def test_yolo_unavailable_without_runtime(tmp_path):
    runtime = FakeYoloRuntime(with_yolo=False)
    server = started_server(tmp_path, runtime, {"yolo.html": "<html>yolo</html>"})
    try:
        port = server.info()["port"]
        status, _, body = request(port, "/api/yolo")
        assert status == 503
        assert json.loads(body)["error"]["code"] == "yolo_unavailable"
        status, _, _ = request(port, "/api/yolo/detections")
        assert status == 503
        status, _, body = request(port, "/api/yolo/detections/stream")
        assert status == 503
        assert json.loads(body)["error"]["code"] == "yolo_unavailable"
        status, _, _ = request(
            port,
            "/api/yolo",
            method="POST",
            data=json.dumps({"enabled": True}),
            headers={"Content-Type": "application/json"},
        )
        assert status == 503
    finally:
        server.stop()
