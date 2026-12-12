"""``/api/command`` HTTP 契约测试（假 runtime，不依赖 ROS）。"""

import json
import urllib.error
import urllib.request

import pytest

from edge_server.core.command import CommandError
from edge_server.edge_web import EdgeHttpApp, EdgeHttpServer


class FakeCommandRuntime:
    started_monotonic = 1.0
    ip_address = "127.0.0.1"

    def __init__(self, with_command=True):
        self.with_command = with_command
        self.payloads = []
        self.limits = []
        self.results = {
            "r1": {
                "request_id": "r1",
                "command": "move.stop",
                "ok": True,
                "status": "ok",
                "message": "已停车",
            }
        }
        if not with_command:
            for name in (
                "command_dispatch",
                "command_catalog",
                "command_result",
                "command_recent",
            ):
                setattr(self, name, None)

    def command_dispatch(self, payload):
        self.payloads.append(dict(payload))
        if payload.get("command") == "bad":
            raise CommandError("invalid_args", "bad args")
        return {
            "ok": True,
            "accepted": True,
            "request_id": "r1",
            "results": [
                {
                    "request_id": "r1",
                    "command": str(payload.get("command") or payload.get("text")),
                    "ok": True,
                    "status": "ok",
                }
            ],
            "commands": [],
        }

    def command_catalog(self):
        return {"ok": True, "count": 2, "layers": []}

    def command_result(self, request_id):
        return {"ok": True, "result": self.results.get(request_id)}

    def command_recent(self, limit):
        self.limits.append(limit)
        return {"ok": True, "count": 1, "results": list(self.results.values())}

    def edge_module(self):
        return {"id": "edge", "name": "Edge Server"}


def started_server(tmp_path, runtime):
    app = EdgeHttpApp(runtime, static_root=str(tmp_path), stream_port=19091)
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
def command_server(tmp_path):
    runtime = FakeCommandRuntime()
    server = started_server(tmp_path, runtime)
    try:
        yield server.info()["port"], runtime
    finally:
        server.stop()


def test_post_command_json(command_server):
    port, runtime = command_server
    status, _, body = request(
        port,
        "/api/command",
        method="POST",
        data=json.dumps({"command": "move.stop", "source": "web"}),
        headers={"Content-Type": "application/json"},
    )
    assert status == 200
    assert json.loads(body)["accepted"] is True
    assert runtime.payloads[-1] == {"command": "move.stop", "source": "web"}


def test_post_command_plain_text_is_natural_language(command_server):
    port, runtime = command_server
    status, _, body = request(
        port,
        "/api/command",
        method="POST",
        data="前进",
        headers={"Content-Type": "text/plain; charset=utf-8"},
    )
    assert status == 200
    assert runtime.payloads[-1] == {"text": "前进"}


def test_post_command_form_args_json(command_server):
    port, runtime = command_server
    status, _, _ = request(
        port,
        "/api/command",
        method="POST",
        data='command=move.forward&args={"level":3}',
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert status == 200
    assert runtime.payloads[-1]["command"] == "move.forward"
    assert runtime.payloads[-1]["args"] == {"level": 3}


def test_post_command_invalid_json(command_server):
    port, _ = command_server
    status, _, body = request(
        port,
        "/api/command",
        method="POST",
        data="{bad json",
        headers={"Content-Type": "application/json"},
    )
    assert status == 400
    assert json.loads(body)["error"]["code"] == "invalid_body"


def test_post_command_validation_error(command_server):
    port, _ = command_server
    status, _, body = request(
        port,
        "/api/command",
        method="POST",
        data=json.dumps({"command": "bad"}),
        headers={"Content-Type": "application/json"},
    )
    assert status == 400
    assert json.loads(body)["error"]["code"] == "invalid_args"


def test_get_catalog_and_recent(command_server):
    port, runtime = command_server
    status, _, body = request(port, "/api/command/catalog")
    assert status == 200
    assert json.loads(body)["count"] == 2

    status, _, body = request(port, "/api/command?limit=5")
    assert status == 200
    assert runtime.limits[-1] == 5

    status, _, body = request(port, "/api/command?limit=bad")
    assert status == 200
    assert runtime.limits[-1] == 20


def test_get_command_result(command_server):
    port, _ = command_server
    status, _, body = request(port, "/api/command/r1")
    assert status == 200
    assert json.loads(body)["result"]["command"] == "move.stop"

    status, _, body = request(port, "/api/command/missing")
    assert status == 404
    assert json.loads(body)["error"]["code"] == "command_not_found"


def test_command_unavailable_without_runtime(tmp_path):
    runtime = FakeCommandRuntime(with_command=False)
    server = started_server(tmp_path, runtime)
    try:
        port = server.info()["port"]
        status, _, body = request(port, "/api/command/catalog")
        assert status == 503
        assert json.loads(body)["error"]["code"] == "command_unavailable"
        status, _, _ = request(
            port,
            "/api/command",
            method="POST",
            data=json.dumps({"command": "move.stop"}),
            headers={"Content-Type": "application/json"},
        )
        assert status == 503
    finally:
        server.stop()
