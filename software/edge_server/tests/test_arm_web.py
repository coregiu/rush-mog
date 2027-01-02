"""ESP32 机械臂 HTTP 接口契约测试：/api/arm、长连接命令流与遥测 POST。"""

import http.client
import json
import time

from edge_server.edge_web import EdgeHttpApp, EdgeHttpServer


class ArmRuntime:
    started_monotonic = time.monotonic()
    ip_address = "127.0.0.1"

    def __init__(self):
        self.token = None
        self.closed = False
        self.queue = []
        self.telemetry_payload = None
        self.open_ips = []

    def body(self):
        return {"valid": True, "wheel_mm_s": [0, 0, 0, 0]}

    def motion_snapshot(self):
        return {"active": False, "command": "", "source": "idle"}

    def arm_snapshot(self):
        return {
            "enabled": True,
            "controller": "esp32",
            "online": self.telemetry_payload is not None,
            "transport_connected": self.token is not None,
            "ready": self.telemetry_payload is not None,
            "busy": False,
            "relaxed": False,
            "servo_angles": {"j1": 90, "gripper": 179},
            "interlock": {"arm_operable": True, "drive_blocked": False},
        }

    def arm_stream_open(self, remote_ip=""):
        token = object()
        self.token = token
        self.closed = False
        self.open_ips.append(remote_ip)
        return token, {"type": "hello", "protocol": 1, "controller": "esp32"}

    def arm_stream_poll(self, token, timeout=1.0):
        if self.token is not token:
            return None
        if self.queue:
            lines = list(self.queue)
            self.queue.clear()
            return lines
        time.sleep(min(0.02, max(0.0, float(timeout))))
        return []

    def arm_stream_close(self, token):
        if self.token is token:
            self.token = None
            self.closed = True

    def arm_on_telemetry(self, payload):
        if "angles" not in payload:
            raise ValueError("angles 缺失")
        self.telemetry_payload = dict(payload)
        return {"ok": True, "ts_ms": 123456}


def started_server(tmp_path, runtime):
    app = EdgeHttpApp(runtime, static_root=str(tmp_path), stream_port=19094)
    server = EdgeHttpServer("127.0.0.1", 0, app)
    assert server.start(), server.info()
    return server


def test_arm_snapshot_endpoint_and_body(tmp_path):
    runtime = ArmRuntime()
    runtime.token = object()
    server = started_server(tmp_path, runtime)
    try:
        port = server.info()["port"]
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
        conn.request("GET", "/api/arm")
        resp = conn.getresponse()
        payload = json.loads(resp.read())
        assert resp.status == 200
        assert payload["ok"] is True
        assert payload["arm"]["controller"] == "esp32"
        assert payload["arm"]["servo_angles"]["j1"] == 90
        assert payload["arm"]["transport_connected"] is True

        conn.request("GET", "/api/body")
        resp = conn.getresponse()
        body = json.loads(resp.read())
        assert resp.status == 200
        assert body["arm"]["enabled"] is True
        assert body["body"]["wheel_mm_s"] == [0, 0, 0, 0]
        conn.close()
    finally:
        server.stop()


def test_arm_command_stream_long_connection(tmp_path):
    runtime = ArmRuntime()
    server = started_server(tmp_path, runtime)
    try:
        port = server.info()["port"]
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
        conn.request("GET", "/api/arm/stream", headers={"Accept": "application/x-ndjson"})
        resp = conn.getresponse()
        assert resp.status == 200
        assert resp.getheader("Content-Type", "").startswith("application/x-ndjson")
        hello = json.loads(resp.readline())
        assert hello["type"] == "hello"
        assert runtime.token is not None
        assert runtime.open_ips == ["127.0.0.1"]

        runtime.queue.append(
            json.dumps({"type": "cmd", "seq": 1, "cmd": "W1,90", "ts_ms": 1})
        )
        line = json.loads(resp.readline())
        assert line["type"] == "cmd"
        assert line["cmd"] == "W1,90"
        conn.close()
    finally:
        server.stop()


def test_arm_telemetry_post_keepalive_and_validation(tmp_path):
    runtime = ArmRuntime()
    server = started_server(tmp_path, runtime)
    try:
        port = server.info()["port"]
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
        payload = {
            "seq": 1,
            "uptime_ms": 1000,
            "ready": True,
            "busy": False,
            "relaxed": False,
            "angles": [90, 90, 90, 90, 90, 179],
            "rejected": 0,
        }
        body = json.dumps(payload)
        conn.request(
            "POST",
            "/api/arm/telemetry",
            body=body,
            headers={"Content-Type": "application/json", "Connection": "keep-alive"},
        )
        resp = conn.getresponse()
        result = json.loads(resp.read())
        assert resp.status == 200
        assert result["ok"] is True
        assert runtime.telemetry_payload["angles"] == payload["angles"]

        # 同一连接复用（HTTP keep-alive）
        conn.request(
            "POST",
            "/api/arm/telemetry",
            body=json.dumps(payload),
            headers={"Content-Type": "application/json", "Connection": "keep-alive"},
        )
        resp = conn.getresponse()
        assert resp.status == 200
        resp.read()

        # 非法 JSON / 非法字段
        conn.request(
            "POST",
            "/api/arm/telemetry",
            body="{bad",
            headers={"Content-Type": "application/json"},
        )
        resp = conn.getresponse()
        assert resp.status == 400
        assert json.loads(resp.read())["error"]["code"] == "invalid_body"

        conn.request(
            "POST",
            "/api/arm/telemetry",
            body=json.dumps({"ready": True}),
            headers={"Content-Type": "application/json"},
        )
        resp = conn.getresponse()
        assert resp.status == 400
        assert json.loads(resp.read())["error"]["code"] == "invalid_arm_telemetry"
        conn.close()
    finally:
        server.stop()
