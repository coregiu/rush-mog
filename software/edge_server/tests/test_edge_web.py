"""Edge HTTP/API 与 MJPEG 测试（stdlib fake runtime，不依赖 ROS）。"""

import http.client
import json
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from edge_server.core.event_hub import EdgeEventHub
from edge_server.edge_web import EdgeHttpApp, EdgeHttpServer, MjpegServer


class FakeRuntime:
    started_monotonic = time.monotonic()
    ip_address = "127.0.0.1"

    def __init__(self):
        self.commands = []
        self.params = {"stream_fps": 10, "motion_keepalive_ms": 200}
        self.event_hub = EdgeEventHub()
        self.speaker_actions = []
        self.speaker_payload = {
            "ok": True,
            "enabled": True,
            "state": "connected",
            "status": "ok",
            "connected": True,
            "audio_ready": True,
            "device": {
                "name": "newmine",
                "mac": "73:DB:39:F2:15:4B",
                "paired": True,
                "trusted": True,
            },
            "sink": {
                "name": "bluez_output.73_DB_39_F2_15_4B.1",
                "id": 42,
                "ready": True,
                "volume": 70,
            },
            "tts": {"backend": "espeak-ng", "voice": "cmn", "speed": 150},
            "playback": {
                "playing": False,
                "queue": 0,
                "last_text": "",
                "last_error": "",
                "last_played_ms": 0,
            },
            "last_error": "",
        }
        self.microphone_actions = []
        self.microphone_payload = {
            "ok": True,
            "enabled": True,
            "supported": True,
            "available": True,
            "online": True,
            "recording": False,
            "source": "bluez_input.73_DB_39_F2_15_4B.headset-head-unit",
            "sample_rate": 8000,
            "channels": 1,
            "duration_ms": 0,
            "file": "",
            "file_name": "",
            "last_file": "",
            "last_file_name": "",
            "last_duration_ms": 1200,
            "volume": 100,
            "error": "",
        }
        self.mic_file = ""
        self.scenario_status_payload = {
            "ok": True,
            "scenario_online": True,
            "last_text": "帮我找拖鞋",
            "age_ms": 120,
            "scenario": {
                "state": "searching",
                "target_label": "slipper",
                "display_name": "拖鞋",
                "detail": "explore frontier",
                "elapsed_sec": 3.2,
            },
        }
        self.power_payload = {
            "ok": True,
            "enabled": True,
            "available": True,
            "source": "rpi",
            "model": "Raspberry Pi 4 Model B Rev 1.4",
            "status": "ok",
            "healthy": True,
            "online": True,
            "undervoltage": False,
            "throttled_raw": "0x50000",
            "undervoltage_occurred": True,
            "warning": True,
            "core_voltage_v": 0.85,
            "temperature_c": 39.4,
        }
        self.body_payload = {
            "valid": True,
            "stale": False,
            "seq": 3,
            "uptime_ms": 1000,
            "age_ms": 20,
            "wheel_mm_s": [10, 20, 30, 40],
            "distance_mm": 500,
        }

    def status(self):
        return {
            "uptime_ms": 12345,
            "free_heap": 1000,
            "free_psram": 0,
            "camera": True,
            "motion_active": False,
            "serial_connected": True,
            "ros_status": "ok",
        }

    def edge_module(self):
        return {
            "id": "edge",
            "name": "Edge Server",
            "version": "0.3.0",
            "ip": self.ip_address,
            "status": "ok",
            "summary": "serial=on, ros=ok",
            "params": dict(self.params, camera=True),
            "body": self.body_payload,
        }

    def body(self):
        return self.body_payload

    def radar_status(self):
        return {
            "ok": True,
            "enabled": True,
            "map": {"available": False},
            "scan": {"available": False},
            "pose": {"available": False},
        }

    def motion_snapshot(self):
        return {
            "active": False,
            "command": "",
            "manual": False,
            "source": "idle",
            "age_ms": -1,
            "keepalive_ms": 200,
        }

    def events(self, limit=40):
        return {
            "ok": True,
            "count": 1,
            "events": [
                {
                    "id": 1,
                    "ts_ms": 1700000000000,
                    "kind": "command",
                    "text": "指令已下发",
                    "command": "1",
                    "source": "web",
                    "status": "ok",
                }
            ],
            "server_time_ms": 1700000000001,
        }

    def edge_params(self):
        return {
            "ok": True,
            "module": "edge",
            "name": "Edge Server",
            "params": [
                {
                    "key": "stream_fps",
                    "label": "视频流帧率",
                    "value": self.params["stream_fps"],
                    "type": "int",
                    "group": "视频",
                    "editable": True,
                }
            ],
        }

    def update_params(self, updates):
        updated = {}
        for key, value in updates.items():
            if key not in {"stream_fps", "motion_keepalive_ms"}:
                raise ValueError(f"参数不可修改: {key}")
            self.params[key] = int(value)
            updated[key] = self.params[key]
        if not updated:
            raise ValueError("没有可更新的参数")
        return {"ok": True, "updated": updated, "message": "边缘参数已保存"}

    def handle_command(self, message):
        self.commands.append(message)
        if message.startswith("button:stop") or message == "raw:0":
            return "0"
        return "1"

    def scenario_status(self):
        return dict(self.scenario_status_payload, interface="scenario")

    def speaker_status(self):
        return dict(self.speaker_payload)

    def handle_speaker(self, action, fields):
        self.speaker_actions.append((action, dict(fields)))
        if action == "say":
            if not str(fields.get("text", "")).strip():
                raise ValueError("播报文本为空")
            return {
                "ok": True,
                "message": "语音已加入播放队列",
                "speaker": self.speaker_payload,
            }
        if action == "volume":
            value = int(str(fields.get("volume", "")))
            if value < 0 or value > 100:
                raise ValueError("volume 必须在 0..100")
            self.speaker_payload["sink"]["volume"] = value
            return {
                "ok": True,
                "message": "音量已更新",
                "speaker": self.speaker_payload,
            }
        return {
            "ok": True,
            "message": f"{action} ok",
            "speaker": self.speaker_payload,
        }

    def power_status(self):
        return dict(self.power_payload)

    def microphone_status(self):
        return dict(self.microphone_payload)

    def handle_microphone(self, action, fields):
        self.microphone_actions.append((action, dict(fields)))
        if action == "start":
            self.microphone_payload["recording"] = True
            return {
                "ok": True,
                "message": "录音已开始",
                "microphone": self.microphone_payload,
            }
        if action == "stop":
            self.microphone_payload["recording"] = False
            return {
                "ok": True,
                "message": "录音已停止",
                "microphone": self.microphone_payload,
            }
        if action == "list":
            return {
                "ok": True,
                "count": 1,
                "recordings": [
                    {
                        "name": "mic-test.wav",
                        "size": 4,
                        "duration_ms": 1200,
                        "modified_ms": 1700000000000,
                    }
                ],
            }
        if action == "volume":
            value = int(str(fields.get("volume", "")))
            if value < 0 or value > 100:
                raise ValueError("volume 必须在 0..100")
            self.microphone_payload["volume"] = value
            return {
                "ok": True,
                "message": "麦克风音量已更新",
                "microphone": self.microphone_payload,
            }
        return {
            "ok": True,
            "message": f"{action} ok",
            "microphone": self.microphone_payload,
        }

    def microphone_recording(self, name):
        if name != "mic-test.wav" or not self.mic_file:
            raise ValueError("录音文件不存在")
        return self.mic_file

    def local_modules(self):
        return [
            {
                "id": "ros",
                "name": "ROS 2 (Edge)",
                "version": "0.2.0",
                "status": "ok",
                "summary": "all devices ok",
                "health_url": "http://127.0.0.1:8090/ros/health",
                "params_url": "http://127.0.0.1:8090/ros/params",
                "updated_ms": 1,
                "age_ms": 0,
                "stale": False,
                "params": {},
            }
        ]


class FakeModuleHandler(BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802
        self._send({"ok": True, "module": "center", "path": self.path})

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length", "0") or 0)
        body = self.rfile.read(length).decode("utf-8") if length else ""
        self._send({"ok": True, "module": "center", "path": self.path, "body": body})

    def _send(self, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):  # noqa: A003
        pass


def start_fake_module():
    server = ThreadingHTTPServer(("127.0.0.1", 0), FakeModuleHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server


def request(port, path, method="GET", data=None, headers=None):
    url = f"http://127.0.0.1:{port}{path}"
    body = data
    if isinstance(body, str):
        body = body.encode("utf-8")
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
def web_server(tmp_path):
    (tmp_path / "index.html").write_text("<html>edge</html>", encoding="utf-8")
    (tmp_path / "dashboard.js").write_text("console.log(1);", encoding="utf-8")
    (tmp_path / "sub").mkdir()
    (tmp_path / "sub" / "app.css").write_text("body{}", encoding="utf-8")
    model_dir = tmp_path / "model"
    model_dir.mkdir()
    (model_dir / "yolov8n.onnx").write_bytes(b"ONNX")
    runtime = FakeRuntime()
    app = EdgeHttpApp(
        runtime,
        static_root=str(tmp_path),
        model_root=str(model_dir),
        stream_port=18080,
    )
    server = EdgeHttpServer("127.0.0.1", 0, app)
    assert server.start(), server.info()
    try:
        yield server.info()["port"], runtime
    finally:
        server.stop()


def test_static_and_status(web_server):
    port, _ = web_server
    status, headers, body = request(port, "/")
    assert status == 200
    assert body == b"<html>edge</html>"
    assert "text/html" in headers["Content-Type"]
    # 静态页面（含 HTML）缓存 30 天
    assert headers["Cache-Control"] == "public, max-age=2592000"

    status, headers, body = request(port, "/dashboard.js")
    assert status == 200
    assert headers["Cache-Control"] == "public, max-age=2592000"

    # 模型文件同样长缓存，且按二进制返回
    status, headers, body = request(port, "/model/yolov8n.onnx")
    assert status == 200
    assert body == b"ONNX"
    assert headers["Cache-Control"] == "public, max-age=2592000"
    assert headers["Content-Type"] == "application/octet-stream"

    status, _, body = request(port, "/sub/app.css")
    assert status == 200
    assert body == b"body{}"

    status, _, body = request(port, "/missing.html")
    assert status == 404

    status, headers, body = request(port, "/status")
    payload = json.loads(body)
    assert status == 200
    assert payload["uptime_ms"] == 12345
    assert payload["serial_connected"] is True
    # 实时状态不能进缓存（dashboard 的轮询数据）
    assert headers["Cache-Control"] == "no-store"


def test_body_and_modules(web_server):
    port, _ = web_server
    status, _, body = request(port, "/api/body")
    assert status == 200
    payload = json.loads(body)
    assert payload["body"]["wheel_mm_s"] == [10, 20, 30, 40]
    assert payload["motion"]["source"] == "idle"

    status, _, body = request(port, "/api/radar")
    assert status == 200
    radar = json.loads(body)
    assert radar["ok"] is True
    assert radar["map"]["available"] is False

    status, _, body = request(port, "/api/events?limit=5")
    assert status == 200
    events_payload = json.loads(body)
    assert events_payload["count"] == 1
    assert events_payload["events"][0]["source"] == "web"

    status, _, body = request(port, "/api/modules")
    payload = json.loads(body)
    assert status == 200
    assert payload["edge"]["id"] == "edge"
    assert [item["id"] for item in payload["modules"]] == ["ros"]

    status, _, body = request(port, "/api/modules/edge/health")
    assert status == 200
    assert json.loads(body)["status"] == "ok"

    status, _, _ = request(port, "/api/modules/edge")
    assert status == 404

    status, _, body = request(port, "/api/modules/edge/params")
    assert status == 200
    assert json.loads(body)["params"][0]["key"] == "stream_fps"


def read_sse_until(response, predicate, timeout=3.0):
    """读取 SSE 文本流直到 predicate(event) 为真，返回解析出的事件列表。"""
    events = []
    event_id = None
    event_type = None
    data_lines = []
    deadline = time.time() + timeout
    while time.time() < deadline:
        raw = response.readline()
        if not raw:
            break
        line = raw.decode("utf-8").rstrip("\r\n")
        if not line:
            if event_type is not None or data_lines:
                data_text = "\n".join(data_lines)
                try:
                    data = json.loads(data_text) if data_text else None
                except ValueError:
                    data = data_text
                event = {"id": event_id, "event": event_type, "data": data}
                events.append(event)
                event_id = None
                event_type = None
                data_lines = []
                if predicate(event):
                    return events
            continue
        if line.startswith(":"):
            continue
        field, _, value = line.partition(":")
        value = value[1:] if value.startswith(" ") else value
        if field == "id":
            event_id = int(value)
        elif field == "event":
            event_type = value
        elif field == "data":
            data_lines.append(value)
    return events


def test_task_state_api(web_server):
    port, _ = web_server
    status, _, body = request(port, "/api/task-state?limit=5")
    assert status == 200
    payload = json.loads(body)
    assert payload["ok"] is True
    assert payload["scenario"]["interface"] == "scenario"
    assert payload["scenario"]["scenario"]["display_name"] == "拖鞋"
    assert payload["events"]["events"][0]["source"] == "web"


def test_event_stream_sse_multi_client_and_reconnect(web_server):
    port, runtime = web_server
    connections = []
    try:
        responses = []
        for _ in range(2):
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
            connections.append(conn)
            conn.request(
                "GET", "/api/stream", headers={"Accept": "text/event-stream"}
            )
            response = conn.getresponse()
            assert response.status == 200
            assert response.getheader("Content-Type", "").startswith(
                "text/event-stream"
            )
            snapshots = read_sse_until(
                response, lambda item: item["event"] == "health"
            )
            types = {item["event"] for item in snapshots}
            assert {"scenario", "device", "health"} <= types
            responses.append(response)

        announcement = runtime.event_hub.publish(
            "event",
            {"id": 1, "kind": "speaker", "text": "语音播报: 找到人了"},
            critical=True,
        )
        terminal = runtime.event_hub.publish(
            "scenario",
            {"scenario": {"state": "succeeded"}},
            critical=True,
        )
        for response in responses:
            live = read_sse_until(
                response, lambda item: item["id"] == terminal.id
            )
            ids = [item["id"] for item in live if item["id"] is not None]
            assert ids == [announcement.id, terminal.id]
            assert live[-1]["event"] == "scenario"
            assert live[-1]["data"]["scenario"]["state"] == "succeeded"

        # 断线重连：携带 Last-Event-ID 只补发遗漏事件，不重复旧事件。
        connections[0].close()
        missed = runtime.event_hub.publish(
            "event",
            {"id": 2, "kind": "speaker", "text": "迟到的播报"},
            critical=True,
        )
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
        connections.append(conn)
        conn.request(
            "GET",
            "/api/stream",
            headers={
                "Accept": "text/event-stream",
                "Last-Event-ID": str(terminal.id),
            },
        )
        response = conn.getresponse()
        assert response.status == 200
        replayed = read_sse_until(
            response, lambda item: item["id"] == missed.id
        )
        replay_ids = [
            item["id"] for item in replayed if item["id"] is not None
        ]
        assert missed.id in replay_ids
        assert all(event_id > terminal.id for event_id in replay_ids)
    finally:
        for conn in connections:
            conn.close()


def test_radar_and_modules_stream_sse(web_server):
    port, _ = web_server
    for path, expected in (
        ("/api/radar/stream", "enabled"),
        ("/api/modules/stream", "modules"),
    ):
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
        try:
            conn.request(
                "GET", path, headers={"Accept": "text/event-stream"}
            )
            response = conn.getresponse()
            assert response.status == 200
            assert response.getheader("Content-Type", "").startswith(
                "text/event-stream"
            )
            events = read_sse_until(
                response,
                lambda item, key=expected: isinstance(item["data"], dict)
                and key in item["data"],
            )
            assert events
            payload = events[-1]["data"]
            assert payload["ok"] is True
            if path == "/api/radar/stream":
                assert payload["enabled"] is True
                assert payload["map"]["available"] is False
            else:
                assert payload["modules"]["edge"]["id"] == "edge"
                assert isinstance(payload["health"], dict)
        finally:
            conn.close()


def test_body_stream_sse(web_server):
    port, _ = web_server
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
    try:
        conn.request("GET", "/api/body/stream", headers={"Accept": "text/event-stream"})
        response = conn.getresponse()
        assert response.status == 200
        assert response.getheader("Content-Type", "").startswith("text/event-stream")
        lines = []
        deadline = time.time() + 3.0
        while time.time() < deadline:
            line = response.readline()
            if not line:
                break
            text = line.decode("utf-8").strip()
            if text:
                lines.append(text)
            if text.startswith("data:") and any(
                item.startswith("retry:") for item in lines
            ):
                break
        data = [
            line[len("data:"):].strip()
            for line in lines
            if line.startswith("data:")
        ]
        assert data, lines
        payload = json.loads(data[0])
        assert payload["body"]["wheel_mm_s"] == [10, 20, 30, 40]
        assert payload["motion"]["source"] == "idle"
    finally:
        conn.close()


def test_commands_and_stop(web_server):
    port, runtime = web_server
    status, _, _ = request(
        port,
        "/cmd",
        method="POST",
        data="button:up:down",
        headers={"Content-Type": "text/plain"},
    )
    assert status == 200
    assert runtime.commands[-1] == "button:up:down"

    status, _, _ = request(
        port,
        "/cmd",
        method="POST",
        data="stick:left-analog:up:5",
        headers={"Content-Type": "text/plain"},
    )
    assert status == 200
    assert runtime.commands[-1] == "stick:left-analog:up:5"

    # 旧重复控制接口已删除：/cmd-button、/cmd-stick、/stop
    for path in ("/cmd-button", "/cmd-stick", "/stop"):
        status, _, _ = request(
            port, path, method="POST", data="key=up&type=up"
        )
        assert status == 405
        status, _, _ = request(port, path)
        assert status == 404


def test_edge_params_update(web_server):
    port, runtime = web_server
    status, _, body = request(
        port,
        "/api/modules/edge/params",
        method="POST",
        data=json.dumps({"updates": {"stream_fps": 12}}),
        headers={"Content-Type": "application/json"},
    )
    assert status == 200
    assert json.loads(body)["updated"]["stream_fps"] == 12
    assert runtime.params["stream_fps"] == 12

    status, _, body = request(
        port,
        "/api/modules/edge/params",
        method="POST",
        data=json.dumps({"updates": {"unknown": 1}}),
        headers={"Content-Type": "application/json"},
    )
    assert status == 400
    assert json.loads(body)["error"]["code"] == "invalid_param"


def test_report_and_proxy(web_server):
    port, _ = web_server
    fake = start_fake_module()
    try:
        fake_port = fake.server_address[1]
        form = urllib.parse.urlencode(
            {
                "module": "center",
                "name": "CENTER",
                "version": "0.1.0",
                "status": "ok",
                "summary": "inference ready",
                "health_port": fake_port,
                "health_path": "/v1/health",
                "params_port": fake_port,
                "params_path": "/v1/params",
                "params_json": '{"model":"smolvla"}',
            }
        )
        status, _, body = request(
            port,
            "/api/modules/report",
            method="POST",
            data=form,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )
        assert status == 200
        assert json.loads(body)["module"] == "center"

        status, _, body = request(port, "/api/modules")
        payload = json.loads(body)
        ids = [item["id"] for item in payload["modules"]]
        assert "center" in ids and "ros" in ids

        status, _, body = request(port, "/api/modules/center/health")
        assert status == 200
        assert json.loads(body)["module"] == "center"

        status, _, body = request(port, "/api/modules/center/params")
        assert status == 200
        assert json.loads(body)["path"] == "/v1/params"
    finally:
        fake.shutdown()
        fake.server_close()


def test_report_rejects_reserved_module(web_server):
    port, _ = web_server
    form = urllib.parse.urlencode({"module": "ros", "status": "ok"})
    status, _, body = request(
        port,
        "/api/modules/report",
        method="POST",
        data=form,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert status == 400
    assert json.loads(body)["ok"] is False


def test_stream_redirect(web_server):
    port, _ = web_server
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
    try:
        connection.request("GET", "/stream")
        response = connection.getresponse()
        assert response.status == 302
        assert response.getheader("Location") == "http://127.0.0.1:18080/stream"
    finally:
        connection.close()


def test_power_api(web_server):
    port, _ = web_server
    status, _, body = request(port, "/api/power")
    payload = json.loads(body)
    assert status == 200
    assert payload["status"] == "ok"
    assert payload["model"].startswith("Raspberry Pi 4")
    assert payload["warning"] is True


def test_scenario_status_api(web_server):
    port, _ = web_server

    status, _, body = request(port, "/api/scenario")
    assert status == 200
    payload = json.loads(body)
    assert payload["interface"] == "scenario"
    assert payload["scenario"]["display_name"] == "拖鞋"

    # 场景命令统一走 /api/command；旧 /api/voice 与 /api/scenario/execute 已删除
    status, _, _ = request(port, "/api/voice")
    assert status == 404
    status, _, _ = request(port, "/api/scenario/execute")
    assert status == 404
    for path in ("/api/voice", "/api/scenario/execute", "/api/scenario"):
        status, _, _ = request(
            port,
            path,
            method="POST",
            data=json.dumps({"text": "找拖鞋"}),
            headers={"Content-Type": "application/json"},
        )
        assert status == 405


def test_microphone_api(web_server, tmp_path):
    port, runtime = web_server
    status, _, body = request(port, "/api/microphone")
    payload = json.loads(body)
    assert status == 200
    assert payload["sample_rate"] == 8000
    assert payload["available"] is True

    status, _, body = request(
        port,
        "/api/microphone/start",
        method="POST",
        data=json.dumps({"duration": 5}),
        headers={"Content-Type": "application/json"},
    )
    assert status == 200
    assert json.loads(body)["microphone"]["recording"] is True
    assert runtime.microphone_actions[-1] == ("start", {"duration": "5"})

    status, _, body = request(port, "/api/microphone/stop", method="POST")
    assert status == 200
    assert json.loads(body)["microphone"]["recording"] is False

    status, _, body = request(
        port,
        "/api/microphone/volume",
        method="POST",
        data=json.dumps({"volume": 80}),
        headers={"Content-Type": "application/json"},
    )
    assert status == 200
    assert json.loads(body)["microphone"]["volume"] == 80

    status, _, body = request(port, "/api/microphone/recordings")
    payload = json.loads(body)
    assert status == 200
    assert payload["recordings"][0]["name"] == "mic-test.wav"

    recording = tmp_path / "mic-test.wav"
    recording.write_bytes(b"RIFFtest")
    runtime.mic_file = str(recording)
    status, headers, body = request(
        port, "/api/microphone/recordings/mic-test.wav"
    )
    assert status == 200
    assert body == b"RIFFtest"
    assert "audio/wav" in headers["Content-Type"]
    assert "attachment" in headers["Content-Disposition"]

    status, _, _ = request(port, "/api/microphone/recordings/missing.wav")
    assert status == 404

    status, _, _ = request(port, "/api/microphone/unknown", method="POST")
    assert status == 404


def test_speaker_api(web_server):
    port, runtime = web_server
    status, _, body = request(port, "/api/speaker")
    payload = json.loads(body)
    assert status == 200
    assert payload["state"] == "connected"
    assert payload["device"]["name"] == "newmine"
    assert payload["sink"]["ready"] is True

    status, _, body = request(
        port,
        "/api/speaker/say",
        method="POST",
        data=json.dumps({"text": "机器人已启动"}),
        headers={"Content-Type": "application/json"},
    )
    assert status == 200
    assert json.loads(body)["message"] == "语音已加入播放队列"
    assert runtime.speaker_actions[-1] == ("say", {"text": "机器人已启动"})

    # 也接受 text/plain，方便 curl
    status, _, _ = request(
        port,
        "/api/speaker/say",
        method="POST",
        data="请注意避让",
        headers={"Content-Type": "text/plain"},
    )
    assert status == 200
    assert runtime.speaker_actions[-1][1]["text"] == "请注意避让"

    status, _, body = request(
        port,
        "/api/speaker/volume",
        method="POST",
        data=json.dumps({"volume": 55}),
        headers={"Content-Type": "application/json"},
    )
    assert status == 200
    assert json.loads(body)["speaker"]["sink"]["volume"] == 55

    status, _, body = request(
        port,
        "/api/speaker/model",
        method="POST",
        data=json.dumps({"model": "am510"}),
        headers={"Content-Type": "application/json"},
    )
    assert status == 200
    assert runtime.speaker_actions[-1] == ("model", {"model": "am510"})

    status, _, body = request(
        port,
        "/api/speaker/say",
        method="POST",
        data=json.dumps({"text": ""}),
        headers={"Content-Type": "application/json"},
    )
    assert status == 400
    assert json.loads(body)["error"]["code"] == "invalid_speaker_request"

    status, _, _ = request(port, "/api/speaker/unknown", method="POST")
    assert status == 404


def test_speaker_api_unavailable():
    runtime = type(
        "NoSpeakerRuntime",
        (),
        {
            "started_monotonic": time.monotonic(),
            "ip_address": "127.0.0.1",
            "status": lambda self: {},
            "edge_module": lambda self: {},
            "body": lambda self: {},
            "local_modules": lambda self: [],
        },
    )()
    app = EdgeHttpApp(runtime, static_root="", stream_port=18080)
    server = EdgeHttpServer("127.0.0.1", 0, app)
    assert server.start(), server.info()
    try:
        port = server.info()["port"]
        status, _, body = request(port, "/api/speaker")
        assert status == 503
        assert json.loads(body)["error"]["code"] == "speaker_unavailable"
    finally:
        server.stop()


def test_mjpeg_available_and_unavailable():
    frame = b"\xff\xd8fakejpeg\xff\xd9"
    state = {"available": True, "seq": 1}
    server = MjpegServer(
        "127.0.0.1",
        0,
        lambda: (state["seq"], frame if state["available"] else None),
        lambda: 20,
        lambda: state["available"],
    )
    assert server.start(), server.info()
    port = server.info()["port"]
    try:
        # available=False -> 503
        state["available"] = False
        status, headers, _ = request(port, "/stream")
        assert status == 503

        state["available"] = True
        req = urllib.request.Request(f"http://127.0.0.1:{port}/stream")
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=2.0) as response:
            assert response.status == 200
            assert "multipart/x-mixed-replace" in response.headers["Content-Type"]
            chunk = response.read(64)
            assert b"--frame" in chunk
    finally:
        server.stop()


def test_static_paths_cannot_escape_roots(tmp_path):
    app = EdgeHttpApp(
        None,
        static_root=str(tmp_path),
        model_root=str(tmp_path / "model"),
    )
    assert app.static_file("/model/../../etc/passwd") is None
    assert app.static_file("/../edge_web.py") is None
    assert app.static_file("/model/") is None
