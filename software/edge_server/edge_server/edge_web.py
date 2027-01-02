"""Edge Server HTTP/API 与 MJPEG 服务（stdlib，不直接依赖 ROS）。

迁移自早期网页/API 实现，保留原接口契约：

- 静态页面、手柄底层 ``/cmd``、``/status``；
- 统一命令 ``/api/command``（含 catalog / 历史查询）与场景状态 ``/api/scenario``；
- ``/api/body``、``/api/modules``、``/api/modules/report``、
  ``/api/modules/{id}/health|params``；
- 80 端口 ``/stream`` 302 到 8080 MJPEG。

运行时（ROS 节点/测试 fake）通过 ``runtime`` 注入，HTTP 线程只读快照，
不直接调用 rclpy。接口契约见 ``software/api.yaml`` 和
``software/edge_server/README.md``。
"""

from __future__ import annotations

import copy
import ipaddress
import json
import logging
import mimetypes
import os
import posixpath
import re
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple

from edge_server.core.event_hub import EdgeEventHub, EventHubEvent, EventSubscription
from edge_server.utils.coerce import int_or

LOGGER = logging.getLogger("edge_server.edge_web")

_MODULE_ID = re.compile(r"^[A-Za-z0-9_-]{1,16}$")
_MODULE_STALE_SEC = 15.0
_MAX_FORM_BYTES = 8192
_MAX_PARAM_BYTES = 65536

# 静态页面/脚本/图片/模型都是只读资源：浏览器缓存 30 天，减少 Pi 的 Wi-Fi 流量。
# 实时数据（/api/*、/status、SSE、MJPEG）走 no-store，dashboard 不受影响。
# 注意：页面/JS 改动后，浏览器要 Ctrl-F5 强制刷新（或改文件名/加 ?v=）。
_STATIC_CACHE = "public, max-age=2592000"

# 干净的页面地址 -> 静态文件；/yolo 是 YOLO 识别页的入口。
_STATIC_ALIASES = {
    "/yolo": "/yolo.html",
    "/yolo/": "/yolo.html",
}

# dashboard 底盘面板走 SSE 推送：STM32 每 50ms 一帧，10Hz 足够面板刷新，
# 也避免 Wi-Fi 丢包时 20Hz 小包重传把 edge_server 线程拖满。
_BODY_STREAM_INTERVAL_SEC = 0.1
_BODY_STREAM_RETRY_MS = 1000
_BODY_STREAM_WRITE_TIMEOUT_SEC = 10.0

# ESP32 机械臂 HTTP 长连接（NDJSON 命令流）与遥测 POST。
_ARM_STREAM_WRITE_TIMEOUT_SEC = 5.0
_ARM_STREAM_POLL_SEC = 1.0
_ARM_TELEMETRY_MAX_BYTES = 4096

# 统一业务/事件流：SSE 心跳 + 重连补发 + 慢客户端有界队列。
_EVENT_STREAM_RETRY_MS = 2000
_EVENT_STREAM_HEARTBEAT_SEC = 15.0
_EVENT_STREAM_WRITE_TIMEOUT_SEC = 10.0
_EVENT_STREAM_POLL_SEC = 1.0

# YOLO 检测结果流：每次推送都调用 detections() 续租，关闭页面后自动停推理。
_YOLO_STREAM_INTERVAL_SEC = 0.25
_YOLO_STREAM_RETRY_MS = 1000
_YOLO_STREAM_WRITE_TIMEOUT_SEC = 10.0

# dashboard 的雷达/模块健康流（替代 2s/5s 轮询）。
_RADAR_STREAM_INTERVAL_SEC = 1.0
_RADAR_STREAM_RETRY_MS = 2000
_MODULES_STREAM_INTERVAL_SEC = 2.0
_MODULES_STREAM_RETRY_MS = 2000
_PERIODIC_STREAM_WRITE_TIMEOUT_SEC = 10.0

# 浏览器/手机掉线后，死连接会一直占着 ThreadingHTTPServer 的 handler 线程
# （实测一次 dashboard 反复刷新能留下 40+ 条 ESTAB，SSE 线程还在 20Hz 空转，
# edge_server 因此吃掉 0.7 个核，相机也随 CPU 竞争掉到 3Hz）。
# 统一设 TCP keepalive + user timeout：20s 内没被 ACK 的连接由内核直接 reset。
_TCP_KEEPALIVE_IDLE_SEC = 30
_TCP_KEEPALIVE_INTVL_SEC = 10
_TCP_KEEPALIVE_CNT = 3
_TCP_USER_TIMEOUT_MS = 20000


def _harden_connection(conn: Any, *, timeout: float) -> None:
    """限制单条 HTTP 连接的读超时与 TCP 重传寿命，避免死连接长期占线程。"""
    try:
        conn.settimeout(float(timeout))
    except OSError:
        pass
    try:
        conn.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
        if hasattr(socket, "TCP_KEEPIDLE"):
            conn.setsockopt(
                socket.IPPROTO_TCP, socket.TCP_KEEPIDLE, _TCP_KEEPALIVE_IDLE_SEC
            )
            conn.setsockopt(
                socket.IPPROTO_TCP, socket.TCP_KEEPINTVL, _TCP_KEEPALIVE_INTVL_SEC
            )
            conn.setsockopt(
                socket.IPPROTO_TCP, socket.TCP_KEEPCNT, _TCP_KEEPALIVE_CNT
            )
        if hasattr(socket, "TCP_USER_TIMEOUT"):
            conn.setsockopt(
                socket.IPPROTO_TCP, socket.TCP_USER_TIMEOUT, _TCP_USER_TIMEOUT_MS
            )
    except OSError:
        pass


_body_payload_lock = threading.Lock()
_body_payload_cache: Dict[str, Any] = {"app_id": 0, "at": 0.0, "data": b""}


def _cached_body_payload(app: Any) -> bytes:
    """多个 dashboard 连接共享同一帧遥测 JSON，避免每个 SSE 线程各序列化一次。"""
    now = time.monotonic()
    app_id = id(app)
    with _body_payload_lock:
        if (
            _body_payload_cache["app_id"] == app_id
            and _body_payload_cache["data"]
            and (now - float(_body_payload_cache["at"]))
            < _BODY_STREAM_INTERVAL_SEC * 0.8
        ):
            return _body_payload_cache["data"]
    data = _json_bytes(app.body_payload())
    with _body_payload_lock:
        _body_payload_cache["app_id"] = app_id
        _body_payload_cache["at"] = now
        _body_payload_cache["data"] = data
    return data


_CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".wasm": "application/wasm",
    ".woff2": "font/woff2",
    ".onnx": "application/octet-stream",
    ".bin": "application/octet-stream",
}


def _json_bytes(payload: Mapping[str, Any]) -> bytes:
    return json.dumps(dict(payload), ensure_ascii=False, separators=(",", ":")).encode(
        "utf-8"
    )


def _json_quote(value: Any) -> str:
    return json.dumps(str(value or ""), ensure_ascii=False)


def _sse_bytes(event_type: str, data: Mapping[str, Any], event_id: Optional[int] = None) -> bytes:
    kind = re.sub(r"[^A-Za-z0-9_-]", "", str(event_type or "event")) or "event"
    lines = []
    if event_id is not None:
        lines.append(f"id: {int(event_id)}")
    lines.append(f"event: {kind}")
    lines.append(
        "data: "
        + json.dumps(dict(data), ensure_ascii=False, separators=(",", ":"))
    )
    return ("\n".join(lines) + "\n\n").encode("utf-8")


def _sse_hub_event(event: EventHubEvent) -> bytes:
    return _sse_bytes(event.type, event.data, event.id)


def _sse_data_bytes(payload: Mapping[str, Any]) -> bytes:
    return b"data: " + _json_bytes(payload) + b"\n\n"


def _now_ms() -> int:
    return int(time.monotonic() * 1000.0)


def _is_private_host(host: str) -> bool:
    name = str(host or "").strip().lower().strip("[]")
    if not name:
        return False
    if name in {"localhost", "localhost.localdomain"}:
        return True
    try:
        address = ipaddress.ip_address(name)
    except ValueError:
        return False
    return bool(
        address.is_loopback
        or address.is_private
        or address.is_link_local
        or address.is_unspecified
    )


def _valid_module_url(url: str) -> Optional[str]:
    """只允许 http(s) 且指向本机/内网模块，避免页面代理成 SSRF。"""
    text = str(url or "").strip()
    if not text or len(text) > 512:
        return None
    parsed = urllib.parse.urlsplit(text)
    if parsed.scheme not in {"http", "https"}:
        return None
    if not parsed.hostname or not _is_private_host(parsed.hostname):
        return None
    path = parsed.path or "/"
    if ".." in path or len(path) > 120:
        return None
    return text


@dataclass
class ModuleRecord:
    id: str
    name: str
    version: str
    status: str
    summary: str
    params_json: str
    health_url: str
    params_url: str
    # 外部模块（CENTER）握手时记录的地址；ROS 侧据此发现推理服务
    ip: str = ""
    port: int = 0
    scheme: str = "http"
    infer_url: str = ""
    meta_json: str = "{}"
    handshake: str = ""
    updated_at: float = field(default_factory=time.monotonic)

    def base_url(self) -> str:
        if not self.ip or not self.port:
            return ""
        return f"{self.scheme}://{_url_host(self.ip)}:{self.port}"

    def to_dict(self, now: Optional[float] = None, include_params: bool = True) -> dict:
        moment = time.monotonic() if now is None else float(now)
        age = max(0.0, moment - self.updated_at)
        payload = {
            "id": self.id,
            "name": self.name,
            "version": self.version,
            "status": self.status,
            "summary": self.summary,
            "ip": self.ip,
            "port": self.port,
            "scheme": self.scheme,
            "base_url": self.base_url(),
            "health_url": self.health_url,
            "params_url": self.params_url,
            "infer_url": self.infer_url,
            "meta": _parse_json_object(self.meta_json),
            "handshake": self.handshake,
            "updated_ms": int(self.updated_at * 1000.0),
            "age_ms": int(age * 1000.0),
            "stale": age > _MODULE_STALE_SEC,
        }
        if include_params:
            payload["params"] = _parse_json_object(self.params_json)
        return payload


def _url_host(host: str) -> str:
    text = str(host or "").strip()
    if ":" in text and not text.startswith("["):
        return f"[{text}]"
    return text


def _parse_json_object(text: str) -> dict:
    raw = str(text or "").strip()
    if len(raw) < 2 or raw[0] != "{":
        return {}
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


class EdgeHttpApp:
    """HTTP 路由/模块注册表；数据由 ``runtime`` 提供。"""

    def __init__(
        self,
        runtime: Any,
        *,
        static_root: str = "",
        model_root: str = "",
        stream_port: int = 8080,
        proxy_timeout_sec: float = 2.5,
    ) -> None:
        self.runtime = runtime
        self.static_root = str(static_root or "")
        self.model_root = str(model_root or "") or _default_model_root()
        self.stream_port = int(stream_port)
        self.proxy_timeout_sec = max(0.2, float(proxy_timeout_sec))
        self._modules: Dict[str, ModuleRecord] = {}
        self._modules_lock = threading.Lock()

    # ------------------------------------------------------------- helpers
    @staticmethod
    def error_payload(code: str, message: str) -> dict:
        return {"ok": False, "error": {"code": str(code), "message": str(message)}}

    def server_time_ms(self) -> int:
        started = getattr(self.runtime, "started_monotonic", None)
        if started is None:
            return _now_ms()
        return int(max(0.0, time.monotonic() - float(started)) * 1000.0)

    def body_payload(self) -> dict:
        """``/api/body`` 与 SSE 推送共用同一份快照结构。"""
        payload = {"ok": True, "body": self.runtime.body()}
        motion = getattr(self.runtime, "motion_snapshot", None)
        if motion is not None:
            payload["motion"] = motion()
        arm = getattr(self.runtime, "arm_snapshot", None)
        if arm is not None:
            try:
                payload["arm"] = arm()
            except Exception:  # noqa: BLE001 - 机械臂状态失败不影响底盘遥测
                pass
        return payload

    def arm_payload(self) -> dict:
        """``GET /api/arm``：机械臂遥测、角度与底盘互锁状态。"""
        handler = getattr(self.runtime, "arm_snapshot", None)
        if handler is None:
            raise RuntimeError("机械臂接口未启用")
        return {"ok": True, "arm": handler()}

    def arm_telemetry(self, payload: Mapping[str, Any]) -> dict:
        """``POST /api/arm/telemetry``：ESP32 机械臂状态上报。"""
        handler = getattr(self.runtime, "arm_on_telemetry", None)
        if handler is None:
            raise RuntimeError("机械臂遥测接口未启用")
        return handler(payload)

    def arm_stream_open(self, remote_ip: str = "") -> Tuple[Any, Dict[str, Any]]:
        handler = getattr(self.runtime, "arm_stream_open", None)
        if handler is None:
            raise RuntimeError("机械臂长连接接口未启用")
        return handler(remote_ip)

    def arm_stream_poll(self, token: Any, timeout: float = 1.0) -> Optional[list]:
        handler = getattr(self.runtime, "arm_stream_poll", None)
        if handler is None:
            return None
        return handler(token, timeout)

    def arm_stream_close(self, token: Any) -> None:
        handler = getattr(self.runtime, "arm_stream_close", None)
        if handler is not None:
            handler(token)

    # ------------------------------------------------------------- registry
    def report_module(self, fields: Mapping[str, Any], remote_ip: str) -> dict:
        module_id = str(fields.get("module", "")).strip()
        if not _MODULE_ID.match(module_id) or module_id in {"edge", "ros"}:
            raise ValueError("module 非法或为保留值 edge/ros")
        name = str(fields.get("name", "") or module_id).strip()[:48]
        version = str(fields.get("version", "") or "").strip()[:24]
        status = str(fields.get("status", "") or "unknown").strip()[:16] or "unknown"
        summary = str(fields.get("summary", "") or "").strip()[:240]
        params_json = str(fields.get("params_json", "") or "{}")
        if len(params_json) > 2048:
            params_json = "{}"
        params_json = json.dumps(_parse_json_object(params_json), ensure_ascii=False)
        meta_json = str(fields.get("meta_json", "") or "{}")
        if len(meta_json) > 2048:
            meta_json = "{}"
        meta_json = json.dumps(_parse_json_object(meta_json), ensure_ascii=False)
        handshake = str(fields.get("handshake", "") or "").strip()[:16]
        scheme = str(fields.get("scheme", "") or "http").strip().lower()
        if scheme not in {"http", "https"}:
            raise ValueError("scheme 只能是 http/https")
        health_port = int_or(fields.get("health_port"), 0)
        params_port = int_or(fields.get("params_port"), 0)
        infer_port = int_or(fields.get("infer_port"), 0)
        if health_port <= 0:
            health_port = 8000 if module_id == "center" else 8090
        if params_port <= 0:
            params_port = health_port
        if infer_port <= 0 and module_id == "center":
            infer_port = health_port
        for port in (health_port, params_port):
            if not 1 <= port <= 65535:
                raise ValueError("端口必须在 1..65535")
        if infer_port < 0 or infer_port > 65535:
            raise ValueError("infer_port 必须在 1..65535")
        health_path = str(fields.get("health_path", "") or "").strip()
        params_path = str(fields.get("params_path", "") or "").strip()
        infer_path = str(fields.get("infer_path", "") or "").strip()
        if not health_path:
            health_path = "/v1/health" if module_id == "center" else "/ros/health"
        if not params_path:
            params_path = "/v1/params" if module_id == "center" else "/ros/params"
        if not infer_path and module_id == "center":
            infer_path = "/v1/infer"
        for path in (health_path, params_path, infer_path):
            if not path:
                continue
            if not path.startswith("/") or ".." in path or len(path) > 80:
                raise ValueError("health/params/infer path 非法")

        host = str(remote_ip or "").strip()
        if not host or host == "0.0.0.0":
            raise ValueError("无法获取模块 IP")
        url_host = _url_host(host)
        health_url = _valid_module_url(
            f"{scheme}://{url_host}:{health_port}{health_path}"
        )
        params_url = _valid_module_url(
            f"{scheme}://{url_host}:{params_port}{params_path}"
        )
        infer_url = ""
        if infer_port > 0 and infer_path:
            infer_url = _valid_module_url(
                f"{scheme}://{url_host}:{infer_port}{infer_path}"
            ) or ""
        if health_url is None or params_url is None:
            raise ValueError("模块地址必须是本机/内网地址")
        if infer_path and not infer_url:
            raise ValueError("推理地址必须是本机/内网地址")

        record = ModuleRecord(
            id=module_id,
            name=name,
            version=version,
            status=status,
            summary=summary,
            params_json=params_json,
            health_url=health_url,
            params_url=params_url,
            ip=host,
            port=infer_port or health_port,
            scheme=scheme,
            infer_url=infer_url,
            meta_json=meta_json,
            handshake=handshake,
        )
        with self._modules_lock:
            if len(self._modules) >= 8 and module_id not in self._modules:
                raise RuntimeError("模块注册表已满")
            self._modules[module_id] = record
        return {
            "ok": True,
            "module": module_id,
            "ip": host,
            "port": record.port,
            "scheme": scheme,
            "health_url": health_url,
            "params_url": params_url,
            "infer_url": infer_url,
            "handshake": handshake,
        }

    def center_endpoint(self) -> Optional[dict]:
        """``GET /api/center``：最近一次握手记录的 CENTER 地址与能力。

        返回 ``None`` 表示尚未握手；调用方（VLA 节点/dashboard）应等待
        Center Server 启动后的首次 ``startup`` 握手或下次 heartbeat。
        """

        with self._modules_lock:
            record = self._modules.get("center")
        if record is None:
            return None
        payload = record.to_dict(include_params=False)
        payload.update(
            {
                "ok": True,
                "reported": True,
                "module": "center",
                "message": "CENTER 已握手",
            }
        )
        return payload

    def local_modules(self) -> List[dict]:
        provider = getattr(self.runtime, "local_modules", None)
        if provider is None:
            return []
        try:
            modules = provider()
        except Exception as exc:  # noqa: BLE001
            LOGGER.warning("local module provider failed: %s", exc)
            return []
        result = []
        for item in modules or []:
            if isinstance(item, dict) and item.get("id"):
                result.append(copy.deepcopy(item))
        return result

    def find_module(self, module_id: str) -> Optional[dict]:
        for module in self.local_modules():
            if str(module.get("id")) == module_id:
                return module
        with self._modules_lock:
            record = self._modules.get(module_id)
            if record is None:
                return None
            return record.to_dict(include_params=True)

    def modules_payload(self) -> dict:
        return {
            "ok": True,
            "server_time_ms": self.server_time_ms(),
            "edge": self.runtime.edge_module(),
            "modules": self.local_modules(),
            "count": len(self.local_modules()),
        }

    def modules_payload_with_reported(self) -> dict:
        """``/api/modules``：本地 ROS 子系统 + 外部上报模块（CENTER）。"""
        local = self.local_modules()
        with self._modules_lock:
            reported = [
                record.to_dict(include_params=True)
                for record in self._modules.values()
            ]
        modules = reported + local
        return {
            "ok": True,
            "server_time_ms": self.server_time_ms(),
            "edge": self.runtime.edge_module(),
            "modules": modules,
            "count": len(modules),
        }

    def modules_stream_payload(self) -> dict:
        """``/api/modules/stream``：模块注册表 + 各模块 health 合并快照。"""
        modules = self.modules_payload_with_reported()
        health: Dict[str, Any] = {}
        errors: Dict[str, str] = {}
        for module in modules.get("modules", []):
            module_id = str(module.get("id") or "")
            if not module_id:
                continue
            try:
                status, payload = self.proxy_module(module_id, "health")
            except Exception as exc:  # noqa: BLE001
                health[module_id] = None
                errors[module_id] = str(exc)
                continue
            if status == 200 and isinstance(payload, dict):
                health[module_id] = payload
                continue
            health[module_id] = None
            message = ""
            if isinstance(payload, dict):
                error = payload.get("error")
                if isinstance(error, dict):
                    message = str(error.get("message") or "")
                elif error:
                    message = str(error)
            errors[module_id] = message or f"HTTP {status}"
        return {
            "ok": True,
            "server_time_ms": int(time.time() * 1000.0),
            "modules": modules,
            "health": health,
            "health_errors": errors,
        }

    # ------------------------------------------------------------- params
    def edge_params_payload(self) -> dict:
        return self.runtime.edge_params()

    def update_edge_params(self, updates: Mapping[str, Any]) -> dict:
        return self.runtime.update_params(updates)

    # ------------------------------------------------------------- proxy
    def proxy_module(
        self,
        module_id: str,
        kind: str,
        *,
        method: str = "GET",
        body: bytes = b"",
        content_type: str = "",
    ) -> Tuple[int, dict]:
        module = self.find_module(module_id)
        if module is None:
            return 404, self.error_payload(
                "module_not_reported", f"模块尚未上报: {module_id}"
            )
        url = module.get("health_url") if kind == "health" else module.get("params_url")
        valid_url = _valid_module_url(str(url or ""))
        if valid_url is None:
            return 400, self.error_payload(
                "invalid_module_url", "模块接口地址缺失或不在内网"
            )
        headers = {"Accept": "application/json"}
        data = None
        if method == "POST":
            if not body:
                return 400, self.error_payload("empty_body", "缺少参数请求体")
            data = bytes(body)
            headers["Content-Type"] = content_type or "application/json"
        request = urllib.request.Request(
            valid_url, data=data, headers=headers, method=method
        )
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(request, timeout=self.proxy_timeout_sec) as response:
                payload = response.read(1024 * 1024)
                status = int(response.status)
        except urllib.error.HTTPError as exc:
            payload = exc.read(1024 * 1024)
            status = int(exc.code)
        except Exception as exc:  # noqa: BLE001
            return 502, self.error_payload(
                "module_unreachable", f"模块未响应: {module_id} ({exc})"
            )
        try:
            parsed = json.loads(payload.decode("utf-8")) if payload else {}
        except (UnicodeDecodeError, ValueError):
            return 502, self.error_payload(
                "invalid_module_response", f"模块返回非 JSON: {module_id}"
            )
        return status, parsed if isinstance(parsed, dict) else {"ok": True}

    # ------------------------------------------------------------- control
    def control(self, message: str) -> Tuple[int, str]:
        text = str(message or "").strip()
        if not text:
            return 400, "empty command"
        if len(text) > 32:
            return 400, "command too long"
        handler = getattr(self.runtime, "handle_command", None)
        if handler is None:
            return 503, "control unavailable"
        try:
            command = handler(text)
        except Exception as exc:  # noqa: BLE001
            LOGGER.exception("control command failed")
            return 500, f"control failed: {exc}"
        if not command:
            return 200, "ignored"
        return 200, "ok"

    # ------------------------------------------------------------- speaker
    def speaker_payload(self) -> dict:
        handler = getattr(self.runtime, "speaker_status", None)
        if handler is None:
            raise RuntimeError("音箱功能未启用")
        return handler()

    def speaker_action(self, action: str, fields: Mapping[str, Any]) -> dict:
        handler = getattr(self.runtime, "handle_speaker", None)
        if handler is None:
            raise RuntimeError("音箱功能未启用")
        return handler(str(action or ""), fields)

    # ------------------------------------------------------------- microphone
    def microphone_payload(self) -> dict:
        handler = getattr(self.runtime, "microphone_status", None)
        if handler is None:
            raise RuntimeError("麦克风功能未启用")
        return handler()

    def microphone_action(self, action: str, fields: Mapping[str, Any]) -> dict:
        handler = getattr(self.runtime, "handle_microphone", None)
        if handler is None:
            raise RuntimeError("麦克风功能未启用")
        return handler(str(action or ""), fields)

    def microphone_recordings(self) -> dict:
        handler = getattr(self.runtime, "handle_microphone", None)
        if handler is None:
            raise RuntimeError("麦克风功能未启用")
        return handler("list", {})

    def microphone_recording(self, name: str) -> str:
        handler = getattr(self.runtime, "microphone_recording", None)
        if handler is None:
            raise RuntimeError("麦克风功能未启用")
        return str(handler(str(name or "")))

    # ------------------------------------------------------------ scenario
    def scenario_payload(self) -> dict:
        """``GET /api/scenario``：当前场景状态与场景节点在线状态。"""
        handler = getattr(self.runtime, "scenario_status", None)
        if handler is None:
            raise RuntimeError("场景状态接口未启用")
        return handler()

    @property
    def event_hub(self) -> Optional[EdgeEventHub]:
        """运行时的统一事件中心（无则 SSE 不可用）。"""
        hub = getattr(self.runtime, "event_hub", None)
        return hub if hub is not None else None

    def task_state_payload(self, limit: int = 40) -> dict:
        """``GET /api/task-state``：场景状态 + 事件快照合并接口。"""
        payload: Dict[str, Any] = {
            "ok": True,
            "server_time_ms": int(time.time() * 1000.0),
        }
        try:
            payload["scenario"] = self.scenario_payload()
        except Exception as exc:  # noqa: BLE001
            payload["scenario"] = None
            payload["scenario_error"] = str(exc)
        events_handler = getattr(self.runtime, "events", None)
        events_payload: Dict[str, Any] = {"ok": True, "count": 0, "events": []}
        if events_handler is not None:
            try:
                raw = events_handler(int(limit))
                if isinstance(raw, dict):
                    events_payload = raw
            except Exception as exc:  # noqa: BLE001
                events_payload = {
                    "ok": False,
                    "count": 0,
                    "events": [],
                    "error": {"code": "events_failed", "message": str(exc)},
                }
        payload["events"] = events_payload
        return payload

    def stream_snapshot_events(
        self, allowed: Optional[set] = None
    ) -> List[Tuple[str, Dict[str, Any]]]:
        """SSE 建连/重连时的当前状态快照（不占用事件 id）。"""
        kinds = allowed if allowed is not None else {"scenario", "event", "device", "health"}
        snapshots: List[Tuple[str, Dict[str, Any]]] = []
        if "scenario" in kinds:
            try:
                snapshots.append(("scenario", self.scenario_payload()))
            except Exception:  # noqa: BLE001
                pass
        if "device" in kinds:
            device: Dict[str, Any] = {}
            for key, method_name in (
                ("arm", "arm_snapshot"),
                ("speaker", "speaker_status"),
                ("microphone", "microphone_status"),
                ("power", "power_status"),
            ):
                method = getattr(self.runtime, method_name, None)
                if method is None:
                    continue
                try:
                    device[key] = method()
                except Exception:  # noqa: BLE001
                    continue
            if device:
                snapshots.append(("device", device))
        if "health" in kinds:
            method = getattr(self.runtime, "health_snapshot", None)
            health: Optional[Dict[str, Any]] = None
            if callable(method):
                try:
                    health = dict(method())
                except Exception:  # noqa: BLE001
                    health = None
            if health is None:
                try:
                    modules = self.local_modules()
                except Exception:  # noqa: BLE001
                    modules = []
                ros = next(
                    (item for item in modules if item.get("id") == "ros"), None
                )
                health = {"ok": True, "ros": ros}
            snapshots.append(("health", health))
        return snapshots

    # ------------------------------------------------------------- power
    def power_payload(self) -> dict:
        handler = getattr(self.runtime, "power_status", None)
        if handler is None:
            raise RuntimeError("电源监控不可用")
        return handler()

    # -------------------------------------------------------------- yolo
    def yolo_payload(self) -> dict:
        """``GET /api/yolo``：识别开关、模型信息与最近一次统计。"""
        handler = getattr(self.runtime, "yolo_status", None)
        if handler is None:
            raise RuntimeError("YOLO 识别未启用")
        return handler()

    def yolo_detections(self) -> dict:
        """``GET /api/yolo/detections``：最新检测框（网页轮询即续租）。"""
        handler = getattr(self.runtime, "yolo_detections", None)
        if handler is None:
            raise RuntimeError("YOLO 识别未启用")
        return handler()

    def yolo_update(self, fields: Mapping[str, Any]) -> dict:
        """``POST /api/yolo``：开关/置信度/IoU/抽帧频率。"""
        handler = getattr(self.runtime, "yolo_update", None)
        if handler is None:
            raise RuntimeError("YOLO 识别未启用")
        return handler(fields)

    # ------------------------------------------------------------- command
    def command_dispatch(self, payload: Mapping[str, Any]) -> dict:
        """``POST /api/command``：两层统一命令入口（结构化或文本）。"""
        handler = getattr(self.runtime, "command_dispatch", None)
        if handler is None:
            raise RuntimeError("统一命令接口未启用")
        return handler(payload)

    def command_catalog(self) -> dict:
        """``GET /api/command/catalog``：两层命令目录。"""
        handler = getattr(self.runtime, "command_catalog", None)
        if handler is None:
            raise RuntimeError("统一命令接口未启用")
        return handler()

    def command_result(self, request_id: str) -> dict:
        """``GET /api/command/{id}``：单条命令状态。"""
        handler = getattr(self.runtime, "command_result", None)
        if handler is None:
            raise RuntimeError("统一命令接口未启用")
        return handler(str(request_id or ""))

    def command_recent(self, limit: int = 20) -> dict:
        """``GET /api/command``：最近命令。"""
        handler = getattr(self.runtime, "command_recent", None)
        if handler is None:
            raise RuntimeError("统一命令接口未启用")
        return handler(int(limit))

    # ------------------------------------------------------------- radar
    def radar_payload(self) -> dict:
        handler = getattr(self.runtime, "radar_status", None)
        if handler is None:
            raise RuntimeError("雷达地图未启用")
        return handler()

    # ------------------------------------------------------------- static
    def _safe_path(self, root: str, request_path: str) -> Optional[str]:
        if not root:
            return None
        cleaned = posixpath.normpath("/" + request_path.lstrip("/"))
        if cleaned.startswith("/..") or cleaned == "/..":
            return None
        relative = cleaned.lstrip("/")
        root_abs = os.path.abspath(root)
        candidate = os.path.abspath(os.path.join(root_abs, relative))
        try:
            if os.path.commonpath([candidate, root_abs]) != root_abs:
                return None
        except ValueError:
            return None
        # 保留符号链接：colcon --symlink-install 会把 share/.../web 下的
        # 文件指向源码树，realpath 会跑到 root 之外；词法路径已在 root 内。
        return candidate

    def static_file(self, request_path: str) -> Optional[Tuple[str, str]]:
        path = _STATIC_ALIASES.get(request_path)
        if path is None:
            path = "/index.html" if request_path in {"", "/"} else request_path
        candidate = self._safe_path(self.static_root, path)
        if candidate and os.path.isfile(candidate):
            return candidate, _content_type(candidate)
        # /model/*：模型目录（yolov8n.onnx/labels.txt）只读下载，同样 30 天缓存。
        if request_path.startswith("/model/"):
            candidate = self._safe_path(self.model_root, request_path[len("/model/") :])
            if candidate and os.path.isfile(candidate):
                return candidate, _content_type(candidate)
        return None

    def stream_redirect(self, host_header: str) -> str:
        host = str(host_header or "").split(":", 1)[0].strip()
        if not host:
            host = str(getattr(self.runtime, "ip_address", "") or "127.0.0.1")
        return f"http://{host}:{self.stream_port}/stream"


def _default_model_root() -> str:
    """``share/edge_server/model``；源码树运行时回退到 ``<pkg>/model``。"""
    try:
        from ament_index_python.packages import get_package_share_directory

        return os.path.join(get_package_share_directory("edge_server"), "model")
    except Exception:  # noqa: BLE001 - 无 ROS 环境/源码运行
        return os.path.abspath(
            os.path.join(os.path.dirname(__file__), os.pardir, "model")
        )


def _content_type(path: str) -> str:
    suffix = os.path.splitext(path)[1].lower()
    return _CONTENT_TYPES.get(
        suffix, mimetypes.guess_type(path)[0] or "application/octet-stream"
    )


class EdgeHttpServer:
    """把 ``EdgeHttpApp`` 暴露到 TCP 端口。"""

    def __init__(self, host: str, port: int, app: EdgeHttpApp) -> None:
        self.host = str(host or "0.0.0.0")
        self.port = int(port)
        self.app = app
        self._server: Optional[_EdgeHTTPServer] = None
        self._thread: Optional[threading.Thread] = None
        self._bound_port = 0
        self._error = ""
        # SSE 长连接在 stop() 时退出循环，避免测试/重启后残留 handler 线程。
        self._stop_event = threading.Event()

    def start(self) -> bool:
        if self._server is not None:
            return True
        server = None
        try:
            self._stop_event.clear()
            server = _EdgeHTTPServer((self.host, self.port), _EdgeRequestHandler)
            server.edge_app = self.app
            server.stop_event = self._stop_event
            self._server = server
            self._bound_port = int(server.server_address[1])
            self._thread = threading.Thread(
                target=server.serve_forever,
                kwargs={"poll_interval": 0.2},
                name="edge-http",
                daemon=True,
            )
            self._thread.start()
            LOGGER.info("edge HTTP listening on http://%s:%s", self.host, self._bound_port)
            return True
        except Exception as exc:  # noqa: BLE001
            self._error = f"{type(exc).__name__}: {exc}"
            self._server = None
            if server is not None:
                try:
                    server.server_close()
                except Exception:  # noqa: BLE001
                    pass
            LOGGER.error("edge HTTP bind failed on %s:%s: %s", self.host, self.port, exc)
            return False

    def stop(self) -> None:
        self._stop_event.set()
        server = self._server
        self._server = None
        if server is not None:
            try:
                server.shutdown()
            except Exception:  # noqa: BLE001
                pass
            try:
                server.server_close()
            except Exception:  # noqa: BLE001
                pass
        thread = self._thread
        self._thread = None
        if thread is not None and thread.is_alive():
            thread.join(timeout=1.0)

    def info(self) -> dict:
        return {
            "enabled": True,
            "host": self.host,
            "port": self._bound_port or self.port,
            "configured_port": self.port,
            "bound": self._server is not None,
            "error": self._error,
        }


class _EdgeHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    # dashboard 一次会开 SSE + 多个轮询连接，浏览器重连时是突发 SYN。
    # 默认 backlog=5 会丢 SYN，表现为"页面偶尔转圈/打不开"。
    request_queue_size = 128
    edge_app: EdgeHttpApp
    stop_event: threading.Event


class _EdgeRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "RushMogEdge/1.0"

    def setup(self) -> None:
        super().setup()
        # keep-alive 空闲连接 30s 后自动关闭，别让浏览器残留连接堆在 Pi 上。
        _harden_connection(self.connection, timeout=30.0)

    # ------------------------------------------------------------- verbs
    def do_OPTIONS(self) -> None:  # noqa: N802
        self._send(204, b"", "text/plain; charset=utf-8")

    def do_HEAD(self) -> None:  # noqa: N802
        self._handle_get(head_only=True)

    def do_GET(self) -> None:  # noqa: N802
        self._handle_get(head_only=False)

    def do_POST(self) -> None:  # noqa: N802
        app = self._app()
        path = self._path()
        if path == "/cmd":
            body = self._read_body()
            if body is None:
                return
            status, message = app.control(self._command_text(body))
            self._send_text(status, message)
            return

        if path == "/api/arm/telemetry":
            body = self._read_body(_ARM_TELEMETRY_MAX_BYTES)
            if body is None:
                return
            try:
                payload = json.loads(body.decode("utf-8")) if body else {}
            except (UnicodeDecodeError, ValueError):
                self._send_json(
                    400,
                    app.error_payload("invalid_body", "JSON 解析失败"),
                )
                return
            if not isinstance(payload, dict):
                self._send_json(
                    400,
                    app.error_payload("invalid_body", "机械臂遥测必须是 JSON 对象"),
                )
                return
            try:
                result = app.arm_telemetry(payload)
            except ValueError as exc:
                self._send_json(
                    400,
                    app.error_payload("invalid_arm_telemetry", str(exc)),
                )
                return
            except RuntimeError as exc:
                self._send_json(
                    503,
                    app.error_payload("arm_unavailable", str(exc)),
                )
                return
            except Exception as exc:  # noqa: BLE001
                LOGGER.exception("arm telemetry failed")
                self._send_json(
                    500,
                    app.error_payload("arm_failed", f"机械臂遥测处理失败: {exc}"),
                )
                return
            self._send_json(200, result)
            return

        if path.startswith("/api/speaker"):
            action = path[len("/api/speaker") :].strip("/")
            if action not in {"connect", "model", "prepare", "say", "play", "volume", "stop"}:
                self._send_json(
                    404,
                    app.error_payload("not_found", "未知音箱操作"),
                )
                return
            body = self._read_body()
            if body is None:
                return
            fields = self._parse_fields(body)
            if action == "say" and not fields.get("text"):
                raw_text = body.decode("utf-8", "replace").strip()
                if raw_text and not raw_text.startswith("{") and "=" not in raw_text:
                    fields["text"] = raw_text
            try:
                payload = app.speaker_action(action, fields)
            except ValueError as exc:
                self._send_json(
                    400, app.error_payload("invalid_speaker_request", str(exc))
                )
                return
            except RuntimeError as exc:
                self._send_json(
                    503, app.error_payload("speaker_unavailable", str(exc))
                )
                return
            except Exception as exc:  # noqa: BLE001
                LOGGER.exception("speaker action failed")
                self._send_json(
                    500, app.error_payload("speaker_failed", f"音箱操作失败: {exc}")
                )
                return
            self._send_json(200, payload)
            return

        if path.startswith("/api/microphone"):
            action = path[len("/api/microphone") :].strip("/")
            if action not in {"start", "stop", "play", "volume", "gain", "list"}:
                self._send_json(
                    404,
                    app.error_payload("not_found", "未知麦克风操作"),
                )
                return
            body = self._read_body()
            if body is None:
                return
            fields = self._parse_fields(body)
            try:
                payload = app.microphone_action(action, fields)
            except ValueError as exc:
                self._send_json(
                    400, app.error_payload("invalid_microphone_request", str(exc))
                )
                return
            except RuntimeError as exc:
                self._send_json(
                    503, app.error_payload("microphone_unavailable", str(exc))
                )
                return
            except Exception as exc:  # noqa: BLE001
                LOGGER.exception("microphone action failed")
                self._send_json(
                    500, app.error_payload("microphone_failed", f"麦克风操作失败: {exc}")
                )
                return
            self._send_json(200, payload)
            return

        if path == "/api/yolo":
            body = self._read_body(_MAX_PARAM_BYTES)
            if body is None:
                return
            updates = self._parse_updates(body)
            if updates is None:
                return
            try:
                payload = app.yolo_update(updates)
            except ValueError as exc:
                self._send_json(400, app.error_payload("invalid_yolo_request", str(exc)))
                return
            except RuntimeError as exc:
                self._send_json(503, app.error_payload("yolo_unavailable", str(exc)))
                return
            except Exception as exc:  # noqa: BLE001
                LOGGER.exception("yolo update failed")
                self._send_json(
                    500, app.error_payload("yolo_failed", f"YOLO 设置失败: {exc}")
                )
                return
            self._send_json(200, payload)
            return

        if path == "/api/command":
            body = self._read_body(_MAX_PARAM_BYTES)
            if body is None:
                return
            payload = self._parse_command_body(body)
            if payload is None:
                return
            try:
                result = app.command_dispatch(payload)
            except ValueError as exc:
                code = getattr(exc, "code", "invalid_command_request")
                self._send_json(400, app.error_payload(code, str(exc)))
                return
            except RuntimeError as exc:
                self._send_json(503, app.error_payload("command_unavailable", str(exc)))
                return
            except Exception as exc:  # noqa: BLE001
                LOGGER.exception("command dispatch failed")
                self._send_json(
                    500, app.error_payload("command_failed", f"命令执行失败: {exc}")
                )
                return
            self._send_json(200, result)
            return

        if path == "/api/center/handshake":
            body = self._read_body()
            if body is None:
                return
            fields = self._parse_fields(body)
            fields["module"] = "center"
            remote = self.client_address[0] if self.client_address else ""
            try:
                payload = app.report_module(fields, remote)
            except ValueError as exc:
                self._send_json(400, app.error_payload("invalid_handshake", str(exc)))
                return
            except RuntimeError as exc:
                self._send_json(507, app.error_payload("registry_full", str(exc)))
                return
            payload["message"] = "CENTER 握手成功，地址已记录"
            self._send_json(200, payload)
            return

        if path == "/api/modules/report":
            body = self._read_body()
            if body is None:
                return
            fields = self._parse_fields(body)
            remote = self.client_address[0] if self.client_address else ""
            try:
                payload = app.report_module(fields, remote)
            except ValueError as exc:
                self._send_json(400, app.error_payload("invalid_module", str(exc)))
                return
            except RuntimeError as exc:
                self._send_json(507, app.error_payload("registry_full", str(exc)))
                return
            self._send_json(200, payload)
            return

        if path == "/api/modules/edge/params":
            body = self._read_body()
            if body is None:
                return
            updates = self._parse_updates(body)
            if updates is None:
                return
            try:
                result = app.update_edge_params(updates)
            except ValueError as exc:
                self._send_json(400, app.error_payload("invalid_param", str(exc)))
                return
            self._send_json(200, result)
            return

        if path.startswith("/api/modules/") and path.endswith("/params"):
            module_id = path[len("/api/modules/") : -len("/params")]
            body = self._read_body(_MAX_PARAM_BYTES)
            if body is None:
                return
            status, payload = app.proxy_module(
                module_id,
                "params",
                method="POST",
                body=body,
                content_type=str(self.headers.get("Content-Type", "") or ""),
            )
            self._send_json(status, payload)
            return

        self.close_connection = True
        self._send_json(
            405, app.error_payload("method_not_allowed", "不支持的 POST 路径")
        )

    # ------------------------------------------------------------- GET
    def _handle_get(self, *, head_only: bool) -> None:
        app = self._app()
        path = self._path()
        parsed = urllib.parse.urlsplit(self.path or "/")

        if path == "/status":
            self._send_json(200, app.runtime.status(), head_only=head_only)
            return

        if path == "/api/body":
            self._send_json(200, app.body_payload(), head_only=head_only)
            return

        if path == "/api/arm":
            try:
                payload = app.arm_payload()
            except RuntimeError as exc:
                self._send_json(
                    503,
                    app.error_payload("arm_unavailable", str(exc)),
                    head_only=head_only,
                )
                return
            except Exception as exc:  # noqa: BLE001
                LOGGER.exception("arm status failed")
                self._send_json(
                    500,
                    app.error_payload("arm_failed", f"机械臂状态不可用: {exc}"),
                    head_only=head_only,
                )
                return
            self._send_json(200, payload, head_only=head_only)
            return

        if path == "/api/arm/stream":
            self._stream_arm_commands(head_only=head_only)
            return

        if path == "/api/body/stream":
            self._stream_body(head_only=head_only)
            return

        if path in {"/api/stream", "/api/task/stream", "/api/system/stream"}:
            allowed = None
            if path == "/api/task/stream":
                allowed = {"scenario", "event"}
            elif path == "/api/system/stream":
                allowed = {"device", "health"}
            self._stream_events(head_only=head_only, allowed=allowed)
            return

        if path == "/api/task-state":
            query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
            raw_limit = (query.get("limit") or ["40"])[-1]
            try:
                limit = max(1, min(120, int(raw_limit)))
            except (TypeError, ValueError):
                limit = 40
            self._send_json(200, app.task_state_payload(limit), head_only=head_only)
            return

        if path == "/api/radar/stream":
            self._stream_periodic_json(
                app.radar_payload,
                interval=_RADAR_STREAM_INTERVAL_SEC,
                retry_ms=_RADAR_STREAM_RETRY_MS,
                error_code="radar",
                error_label="雷达地图不可用",
                head_only=head_only,
            )
            return

        if path == "/api/radar":
            try:
                payload = app.radar_payload()
            except RuntimeError as exc:
                self._send_json(
                    503,
                    app.error_payload("radar_unavailable", str(exc)),
                    head_only=head_only,
                )
                return
            except Exception as exc:  # noqa: BLE001
                LOGGER.exception("radar status failed")
                self._send_json(
                    500,
                    app.error_payload("radar_failed", f"雷达地图不可用: {exc}"),
                    head_only=head_only,
                )
                return
            self._send_json(200, payload, head_only=head_only)
            return

        if path == "/api/events":
            handler = getattr(app.runtime, "events", None)
            if handler is None:
                self._send_json(
                    404, app.error_payload("not_found", "事件记录不可用"), head_only
                )
                return
            query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
            raw_limit = (query.get("limit") or ["40"])[-1]
            try:
                limit = int(raw_limit)
            except (TypeError, ValueError):
                limit = 40
            self._send_json(200, handler(limit), head_only=head_only)
            return

        if path == "/api/speaker":
            try:
                payload = app.speaker_payload()
            except RuntimeError as exc:
                self._send_json(
                    503,
                    app.error_payload("speaker_unavailable", str(exc)),
                    head_only=head_only,
                )
                return
            except Exception as exc:  # noqa: BLE001
                LOGGER.exception("speaker status failed")
                self._send_json(
                    500,
                    app.error_payload("speaker_failed", f"音箱状态不可用: {exc}"),
                    head_only=head_only,
                )
                return
            self._send_json(200, payload, head_only=head_only)
            return

        if path == "/api/microphone":
            try:
                payload = app.microphone_payload()
            except RuntimeError as exc:
                self._send_json(
                    503,
                    app.error_payload("microphone_unavailable", str(exc)),
                    head_only=head_only,
                )
                return
            except Exception as exc:  # noqa: BLE001
                LOGGER.exception("microphone status failed")
                self._send_json(
                    500,
                    app.error_payload(
                        "microphone_failed", f"麦克风状态不可用: {exc}"
                    ),
                    head_only=head_only,
                )
                return
            self._send_json(200, payload, head_only=head_only)
            return

        if path == "/api/microphone/recordings":
            try:
                payload = app.microphone_recordings()
            except RuntimeError as exc:
                self._send_json(
                    503,
                    app.error_payload("microphone_unavailable", str(exc)),
                    head_only=head_only,
                )
                return
            self._send_json(200, payload, head_only=head_only)
            return

        if path.startswith("/api/microphone/recordings/"):
            name = urllib.parse.unquote(path[len("/api/microphone/recordings/") :])
            try:
                filename = app.microphone_recording(name)
            except ValueError as exc:
                self._send_json(
                    404,
                    app.error_payload("recording_not_found", str(exc)),
                    head_only=head_only,
                )
                return
            except RuntimeError as exc:
                self._send_json(
                    503,
                    app.error_payload("microphone_unavailable", str(exc)),
                    head_only=head_only,
                )
                return
            self._send_file(
                filename,
                "audio/wav",
                filename=os.path.basename(filename),
                head_only=head_only,
            )
            return

        if path == "/api/scenario":
            try:
                payload = app.scenario_payload()
            except RuntimeError as exc:
                self._send_json(
                    503,
                    app.error_payload("scenario_unavailable", str(exc)),
                    head_only=head_only,
                )
                return
            except Exception as exc:  # noqa: BLE001
                LOGGER.exception("scenario status failed")
                self._send_json(
                    500,
                    app.error_payload("scenario_failed", f"场景状态不可用: {exc}"),
                    head_only=head_only,
                )
                return
            self._send_json(200, payload, head_only=head_only)
            return

        if path == "/api/power":
            try:
                payload = app.power_payload()
            except RuntimeError as exc:
                self._send_json(
                    503,
                    app.error_payload("power_unavailable", str(exc)),
                    head_only=head_only,
                )
                return
            except Exception as exc:  # noqa: BLE001
                LOGGER.exception("power status failed")
                self._send_json(
                    500,
                    app.error_payload("power_failed", f"电源状态不可用: {exc}"),
                    head_only=head_only,
                )
                return
            self._send_json(200, payload, head_only=head_only)
            return

        if path in {"/api/yolo/detections/stream", "/api/yolo/stream"}:
            self._stream_yolo_detections(head_only=head_only)
            return

        if path in {"/api/yolo", "/api/yolo/detections"}:
            try:
                if path == "/api/yolo/detections":
                    payload = app.yolo_detections()
                else:
                    payload = app.yolo_payload()
            except RuntimeError as exc:
                self._send_json(
                    503,
                    app.error_payload("yolo_unavailable", str(exc)),
                    head_only=head_only,
                )
                return
            except Exception as exc:  # noqa: BLE001
                LOGGER.exception("yolo status failed")
                self._send_json(
                    500,
                    app.error_payload("yolo_failed", f"YOLO 状态不可用: {exc}"),
                    head_only=head_only,
                )
                return
            self._send_json(200, payload, head_only=head_only)
            return

        if path == "/api/command/catalog":
            try:
                payload = app.command_catalog()
            except RuntimeError as exc:
                self._send_json(
                    503, app.error_payload("command_unavailable", str(exc)), head_only
                )
                return
            self._send_json(200, payload, head_only=head_only)
            return

        if path == "/api/command":
            query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
            raw_limit = (query.get("limit") or ["20"])[-1]
            try:
                limit = max(1, min(100, int(raw_limit)))
            except (TypeError, ValueError):
                limit = 20
            try:
                payload = app.command_recent(limit)
            except RuntimeError as exc:
                self._send_json(
                    503, app.error_payload("command_unavailable", str(exc)), head_only
                )
                return
            self._send_json(200, payload, head_only=head_only)
            return

        if path.startswith("/api/command/"):
            request_id = urllib.parse.unquote(path[len("/api/command/") :])
            try:
                payload = app.command_result(request_id)
            except RuntimeError as exc:
                self._send_json(
                    503, app.error_payload("command_unavailable", str(exc)), head_only
                )
                return
            if not payload.get("result"):
                self._send_json(
                    404,
                    app.error_payload("command_not_found", f"命令不存在: {request_id}"),
                    head_only=head_only,
                )
                return
            self._send_json(200, payload, head_only=head_only)
            return

        if path == "/api/modules/stream":
            self._stream_periodic_json(
                app.modules_stream_payload,
                interval=_MODULES_STREAM_INTERVAL_SEC,
                retry_ms=_MODULES_STREAM_RETRY_MS,
                error_code="modules",
                error_label="模块状态不可用",
                head_only=head_only,
            )
            return

        if path == "/api/modules":
            self._send_json(200, app.modules_payload_with_reported(), head_only=head_only)
            return

        if path == "/api/center":
            center = app.center_endpoint()
            if center is None:
                self._send_json(
                    404,
                    app.error_payload(
                        "center_not_reported",
                        "CENTER 尚未握手；等待 Center Server 启动上报",
                    ),
                    head_only=head_only,
                )
                return
            self._send_json(200, center, head_only=head_only)
            return

        if path == "/api/modules/edge/health":
            self._send_json(200, app.runtime.edge_module(), head_only=head_only)
            return

        if path == "/api/modules/edge/params":
            self._send_json(200, app.edge_params_payload(), head_only=head_only)
            return

        if path.startswith("/api/modules/"):
            rest = path[len("/api/modules/") :]
            module_id = rest
            kind = ""
            if rest.endswith("/health"):
                module_id = rest[: -len("/health")]
                kind = "health"
            elif rest.endswith("/params"):
                module_id = rest[: -len("/params")]
                kind = "params"
            if not _MODULE_ID.match(module_id):
                self._send_json(
                    404, app.error_payload("unknown_module", "未知模块"), head_only
                )
                return
            if kind:
                status, payload = app.proxy_module(module_id, kind)
                self._send_json(status, payload, head_only=head_only)
                return
            module = app.find_module(module_id)
            if module is None:
                self._send_json(
                    404,
                    app.error_payload(
                        "module_not_reported", f"模块尚未上报: {module_id}"
                    ),
                    head_only,
                )
                return
            self._send_json(200, module, head_only=head_only)
            return

        if path == "/stream":
            location = app.stream_redirect(
                str(self.headers.get("Host", "") or "")
            )
            self.send_response(302)
            self.send_header("Location", location)
            self.send_header("Content-Length", "0")
            # 图传地址是实时资源，不能进静态缓存。
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            return

        if path.startswith("/api/"):
            self._send_json(
                404, app.error_payload("not_found", "未知 API 路径"), head_only
            )
            return

        found = app.static_file(path)
        if found is None:
            self._send_text(404, "File Not Found", head_only=head_only)
            return
        filename, content_type = found
        try:
            with open(filename, "rb") as handle:
                data = handle.read()
        except OSError:
            self._send_text(500, "Failed to open file", head_only=head_only)
            return
        # 页面/脚本/图片/模型统一缓存 30 天；实时数据走 /api/*、SSE、MJPEG 的 no-store。
        # 更新页面后用 Ctrl-F5（或改文件名/加 ?v=）绕开浏览器缓存。
        self._send_bytes(
            200,
            data,
            content_type,
            head_only=head_only,
            cache=_STATIC_CACHE,
        )

    # ------------------------------------------------------------- request
    def _read_body(self, max_bytes: int = _MAX_FORM_BYTES) -> Optional[bytes]:
        try:
            length = int(self.headers.get("Content-Length", "0") or 0)
        except ValueError:
            length = 0
        if length < 0 or length > int(max_bytes):
            self.close_connection = True
            self._send_json(
                413, self._app().error_payload("payload_too_large", "请求体过大")
            )
            return None
        return self.rfile.read(length) if length > 0 else b""

    def _parse_fields(self, body: bytes) -> Dict[str, str]:
        content_type = str(self.headers.get("Content-Type", "") or "").lower()
        query = urllib.parse.parse_qs(
            urllib.parse.urlsplit(self.path or "/").query, keep_blank_values=True
        )
        fields = {
            key: values[-1] if values else ""
            for key, values in query.items()
        }
        if "application/json" in content_type:
            try:
                payload = json.loads(body.decode("utf-8")) if body else {}
            except (UnicodeDecodeError, ValueError):
                payload = {}
            if isinstance(payload, dict):
                fields.update({str(k): str(v) for k, v in payload.items()})
            return fields
        if body:
            form = urllib.parse.parse_qs(
                body.decode("utf-8", "replace"), keep_blank_values=True
            )
            for key, values in form.items():
                fields[str(key)] = values[-1] if values else ""
        return fields

    def _parse_command_body(self, body: bytes) -> Optional[Dict[str, Any]]:
        """``/api/command`` 请求体：JSON / 表单 / 纯文本（自然语言）。"""
        content_type = str(self.headers.get("Content-Type", "") or "").lower()
        text = body.decode("utf-8", "replace").strip()
        if not text:
            self._send_json(
                400, self._app().error_payload("empty_command", "缺少命令内容")
            )
            return None
        if "application/json" in content_type or text.startswith("{"):
            try:
                payload = json.loads(text)
            except (UnicodeDecodeError, ValueError):
                self._send_json(
                    400, self._app().error_payload("invalid_body", "JSON 解析失败")
                )
                return None
            if not isinstance(payload, dict):
                self._send_json(
                    400,
                    self._app().error_payload("invalid_body", "请求体必须是 JSON 对象"),
                )
                return None
            return payload
        if "application/x-www-form-urlencoded" in content_type or (
            "=" in text and "&" in text
        ):
            payload: Dict[str, Any] = dict(self._parse_fields(body))
            args = payload.get("args")
            if isinstance(args, str) and args.strip().startswith("{"):
                try:
                    payload["args"] = json.loads(args)
                except ValueError:
                    self._send_json(
                        400, self._app().error_payload("invalid_args", "args 不是合法 JSON")
                    )
                    return None
            return payload
        # 纯文本：按自然语言命令处理。
        return {"text": text}

    def _parse_updates(self, body: bytes) -> Optional[Dict[str, Any]]:
        content_type = str(self.headers.get("Content-Type", "") or "").lower()
        if "application/json" in content_type or not content_type:
            try:
                payload = json.loads(body.decode("utf-8")) if body else {}
            except (UnicodeDecodeError, ValueError):
                self._send_json(
                    400,
                    self._app().error_payload("invalid_body", "JSON 解析失败"),
                )
                return None
            candidate = payload.get("updates", payload) if isinstance(payload, dict) else None
            if not isinstance(candidate, dict):
                self._send_json(
                    400,
                    self._app().error_payload("invalid_body", "updates 必须是对象"),
                )
                return None
            return candidate
        fields = self._parse_fields(body)
        return fields or None

    @staticmethod
    def _command_text(body: bytes) -> str:
        text = body.decode("utf-8", "replace").strip()
        if not text:
            return ""
        if "=" in text and ":" not in text:
            form = urllib.parse.parse_qs(text, keep_blank_values=True)
            if len(form) == 1:
                key = next(iter(form))
                return urllib.parse.unquote_plus(key).strip()
        return text

    def _path(self) -> str:
        path = urllib.parse.urlsplit(self.path or "/").path or "/"
        if len(path) > 1:
            path = path.rstrip("/")
        return path

    def _app(self) -> EdgeHttpApp:
        return self.server.edge_app  # type: ignore[attr-defined]

    # ------------------------------------------------------------- SSE
    def _stream_periodic_json(
        self,
        getter: Callable[[], Mapping[str, Any]],
        *,
        interval: float,
        retry_ms: int,
        error_code: str,
        error_label: str,
        head_only: bool,
    ) -> None:
        """通用 SSE：按固定间隔推送 JSON 快照（radar 等）。"""
        app = self._app()
        try:
            payload = getter()
        except RuntimeError as exc:
            self._send_json(
                503,
                app.error_payload(f"{error_code}_unavailable", str(exc)),
                head_only=head_only,
            )
            return
        except Exception as exc:  # noqa: BLE001
            LOGGER.exception("%s stream failed", error_code)
            self._send_json(
                500,
                app.error_payload(f"{error_code}_failed", f"{error_label}: {exc}"),
                head_only=head_only,
            )
            return
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        if head_only:
            return
        try:
            self.connection.settimeout(_PERIODIC_STREAM_WRITE_TIMEOUT_SEC)
            self.wfile.write(f"retry: {int(retry_ms)}\n\n".encode("ascii"))
            self.wfile.write(_sse_data_bytes(payload))
            self.wfile.flush()
            stop_event = getattr(self.server, "stop_event", None)
            while stop_event is None or not stop_event.is_set():
                if stop_event is not None:
                    if stop_event.wait(interval):
                        break
                else:
                    time.sleep(interval)
                payload = getter()
                self.wfile.write(_sse_data_bytes(payload))
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError):
            return
        except Exception:  # noqa: BLE001
            LOGGER.exception("%s stream failed", error_code)

    def _stream_yolo_detections(self, *, head_only: bool) -> None:
        """``GET /api/yolo/detections/stream``：YOLO 检测结果 SSE 流。"""
        app = self._app()
        try:
            payload = app.yolo_detections()
        except RuntimeError as exc:
            self._send_json(
                503,
                app.error_payload("yolo_unavailable", str(exc)),
                head_only=head_only,
            )
            return
        except Exception as exc:  # noqa: BLE001
            LOGGER.exception("yolo stream failed")
            self._send_json(
                500,
                app.error_payload("yolo_failed", f"YOLO 状态不可用: {exc}"),
                head_only=head_only,
            )
            return
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        if head_only:
            return
        try:
            self.connection.settimeout(_YOLO_STREAM_WRITE_TIMEOUT_SEC)
            self.wfile.write(f"retry: {_YOLO_STREAM_RETRY_MS}\n\n".encode("ascii"))
            self.wfile.write(_sse_data_bytes(payload))
            self.wfile.flush()
            stop_event = getattr(self.server, "stop_event", None)
            while stop_event is None or not stop_event.is_set():
                if stop_event is not None:
                    if stop_event.wait(_YOLO_STREAM_INTERVAL_SEC):
                        break
                else:
                    time.sleep(_YOLO_STREAM_INTERVAL_SEC)
                payload = app.yolo_detections()
                self.wfile.write(_sse_data_bytes(payload))
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError):
            return
        except Exception:  # noqa: BLE001
            LOGGER.exception("yolo stream failed")

    def _stream_arm_commands(self, *, head_only: bool) -> None:
        """ESP32 机械臂命令 HTTP 长连接：逐行 NDJSON（hello/command/ping）。"""
        app = self._app()
        runtime = app.runtime
        if not all(
            callable(getattr(runtime, name, None))
            for name in ("arm_stream_open", "arm_stream_poll", "arm_stream_close")
        ):
            self._send_json(
                503,
                app.error_payload("arm_unavailable", "机械臂长连接接口未启用"),
                head_only=head_only,
            )
            return
        remote_ip = self.client_address[0] if self.client_address else ""
        try:
            token, hello = app.arm_stream_open(remote_ip)
        except RuntimeError as exc:
            self._send_json(
                503,
                app.error_payload("arm_unavailable", str(exc)),
                head_only=head_only,
            )
            return
        except Exception as exc:  # noqa: BLE001
            LOGGER.exception("arm stream open failed")
            self._send_json(
                500,
                app.error_payload("arm_failed", f"机械臂长连接建立失败: {exc}"),
                head_only=head_only,
            )
            return
        # 流式响应无 Content-Length，由连接关闭界定。
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        if head_only:
            app.arm_stream_close(token)
            return
        try:
            self.connection.settimeout(_ARM_STREAM_WRITE_TIMEOUT_SEC)
            self.wfile.write(
                (json.dumps(hello, ensure_ascii=False) + "\n").encode("utf-8")
            )
            self.wfile.flush()
            stop_event = getattr(self.server, "stop_event", None)
            while stop_event is None or not stop_event.is_set():
                lines = app.arm_stream_poll(token, _ARM_STREAM_POLL_SEC)
                if lines is None:
                    break
                for line in lines:
                    self.wfile.write((str(line) + "\n").encode("utf-8"))
                if lines:
                    self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError):
            pass
        except Exception:  # noqa: BLE001
            LOGGER.exception("arm command stream failed")
        finally:
            try:
                app.arm_stream_close(token)
            except Exception:  # noqa: BLE001
                pass

    def _stream_body(self, *, head_only: bool) -> None:
        """SSE 推送 STM32 遥测；前端 EventSource 直接按帧刷新底盘面板。"""
        app = self._app()
        # SSE 无 Content-Length，响应由连接关闭界定。
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        if head_only:
            return
        try:
            self.connection.settimeout(_BODY_STREAM_WRITE_TIMEOUT_SEC)
            self.wfile.write(
                f"retry: {_BODY_STREAM_RETRY_MS}\n\n".encode("ascii")
            )
            self.wfile.flush()
            stop_event = getattr(self.server, "stop_event", None)
            while stop_event is None or not stop_event.is_set():
                self.wfile.write(b"data: " + _cached_body_payload(app) + b"\n\n")
                self.wfile.flush()
                time.sleep(_BODY_STREAM_INTERVAL_SEC)
        except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError):
            # 浏览器关闭页面/切换 Wi-Fi 时立即退出，不占用 Pi 的 handler 线程。
            return
        except Exception:  # noqa: BLE001
            LOGGER.exception("body stream failed")

    def _stream_events(
        self, *, head_only: bool, allowed: Optional[set] = None
    ) -> None:
        """``GET /api/stream``：统一业务/事件 SSE（快照 + 心跳 + 断线回放）。"""
        app = self._app()
        hub = app.event_hub
        if hub is None:
            self._send_json(
                404,
                app.error_payload("stream_unavailable", "事件流不可用"),
                head_only=head_only,
            )
            return
        parsed = urllib.parse.urlsplit(self.path or "/")
        query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
        raw_last = (
            str(self.headers.get("Last-Event-ID", "") or "").strip()
            or str((query.get("last_event_id") or [""])[-1]).strip()
        )
        last_event_id: Optional[int] = None
        if raw_last:
            try:
                last_event_id = int(raw_last)
            except (TypeError, ValueError):
                last_event_id = None
        subscription, replay = hub.subscribe(last_event_id=last_event_id)
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        if head_only:
            hub.unsubscribe(subscription)
            return
        try:
            self.connection.settimeout(_EVENT_STREAM_WRITE_TIMEOUT_SEC)
            self.wfile.write(f"retry: {_EVENT_STREAM_RETRY_MS}\n\n".encode("ascii"))
            self.wfile.flush()
            # 先补发断线期间遗漏的事件，再发送当前快照，保证客户端拿到最新状态。
            for item in replay:
                if allowed is None or item.type in allowed:
                    self.wfile.write(_sse_hub_event(item))
            for kind, payload in app.stream_snapshot_events(allowed):
                self.wfile.write(_sse_bytes(kind, payload))
            self.wfile.flush()
            last_write = time.monotonic()
            stop_event = getattr(self.server, "stop_event", None)
            while stop_event is None or not stop_event.is_set():
                event = subscription.get(timeout=_EVENT_STREAM_POLL_SEC)
                if event is not None:
                    if allowed is None or event.type in allowed:
                        self.wfile.write(_sse_hub_event(event))
                        self.wfile.flush()
                        last_write = time.monotonic()
                    continue
                now = time.monotonic()
                if now - last_write >= _EVENT_STREAM_HEARTBEAT_SEC:
                    self.wfile.write(b": heartbeat\n\n")
                    self.wfile.flush()
                    last_write = now
        except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError):
            return
        except Exception:  # noqa: BLE001
            LOGGER.exception("event stream failed")
        finally:
            hub.unsubscribe(subscription)

    # ------------------------------------------------------------- response
    def _send_json(
        self, status: int, payload: Mapping[str, Any], head_only: bool = False
    ) -> None:
        self._send_bytes(
            status,
            _json_bytes(payload),
            "application/json; charset=utf-8",
            head_only=head_only,
            cache="no-store",
        )

    def _send_text(
        self, status: int, text: str, head_only: bool = False
    ) -> None:
        self._send_bytes(
            status,
            str(text).encode("utf-8"),
            "text/plain; charset=utf-8",
            head_only=head_only,
            cache="no-store",
        )

    def _send(
        self, status: int, body: bytes, content_type: str
    ) -> None:
        self._send_bytes(status, body, content_type)

    def _send_file(
        self,
        path: str,
        content_type: str,
        *,
        filename: str = "",
        head_only: bool = False,
    ) -> None:
        try:
            with open(path, "rb") as handle:
                body = handle.read()
        except OSError:
            self._send_text(500, "Failed to open file", head_only=head_only)
            return
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Access-Control-Allow-Origin", "*")
        if filename:
            quoted = urllib.parse.quote(filename)
            self.send_header(
                "Content-Disposition",
                f"attachment; filename={quoted}; filename*=UTF-8''{quoted}",
            )
        self.end_headers()
        if body and not head_only:
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def _send_bytes(
        self,
        status: int,
        body: bytes,
        content_type: str,
        *,
        head_only: bool = False,
        cache: str = "no-store",
    ) -> None:
        self.send_response(int(status))
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET,HEAD,POST,OPTIONS")
        self.send_header(
            "Access-Control-Allow-Headers",
            "Content-Type,Authorization,X-API-Key,X-Request-ID",
        )
        self.end_headers()
        if body and not head_only:
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def log_message(self, fmt: str, *args: Any) -> None:
        LOGGER.debug("%s - %s", self.address_string(), fmt % args)

    def log_error(self, fmt: str, *args: Any) -> None:
        # keep-alive 空闲超时是预期行为，不要刷错误日志。
        LOGGER.debug("%s - %s", self.address_string(), fmt % args)


class MjpegServer:
    """把最新 ROS 相机 JPEG 帧暴露为 ``multipart/x-mixed-replace``。"""

    def __init__(
        self,
        host: str,
        port: int,
        snapshot_provider: Callable[[], Tuple[int, Optional[bytes]]],
        fps_provider: Callable[[], int],
        available_provider: Callable[[], bool],
    ) -> None:
        self.host = str(host or "0.0.0.0")
        self.port = int(port)
        self._snapshot = snapshot_provider
        self._fps = fps_provider
        self._available = available_provider
        self._server: Optional[_MjpegHTTPServer] = None
        self._thread: Optional[threading.Thread] = None
        self._bound_port = 0
        self._error = ""

    def start(self) -> bool:
        if self._server is not None:
            return True
        server = None
        try:
            server = _MjpegHTTPServer((self.host, self.port), _MjpegRequestHandler)
            server.mjpeg_app = self
            self._server = server
            self._bound_port = int(server.server_address[1])
            self._thread = threading.Thread(
                target=server.serve_forever,
                kwargs={"poll_interval": 0.2},
                name="edge-mjpeg",
                daemon=True,
            )
            self._thread.start()
            LOGGER.info(
                "edge MJPEG listening on http://%s:%s/stream",
                self.host,
                self._bound_port,
            )
            return True
        except Exception as exc:  # noqa: BLE001
            self._error = f"{type(exc).__name__}: {exc}"
            self._server = None
            if server is not None:
                try:
                    server.server_close()
                except Exception:  # noqa: BLE001
                    pass
            LOGGER.error(
                "edge MJPEG bind failed on %s:%s: %s", self.host, self.port, exc
            )
            return False

    def stop(self) -> None:
        server = self._server
        self._server = None
        if server is not None:
            try:
                server.shutdown()
            except Exception:  # noqa: BLE001
                pass
            try:
                server.server_close()
            except Exception:  # noqa: BLE001
                pass
        thread = self._thread
        self._thread = None
        if thread is not None and thread.is_alive():
            thread.join(timeout=1.0)

    def info(self) -> dict:
        return {
            "enabled": True,
            "host": self.host,
            "port": self._bound_port or self.port,
            "configured_port": self.port,
            "bound": self._server is not None,
            "error": self._error,
        }

    def snapshot(self) -> Tuple[int, Optional[bytes]]:
        return self._snapshot()

    def available(self) -> bool:
        return bool(self._available())

    def fps(self) -> int:
        try:
            return max(1, min(30, int(self._fps())))
        except Exception:  # noqa: BLE001
            return 10


class _MjpegHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    # 多客户端同时拉图传时默认 backlog=5 同样会丢 SYN。
    request_queue_size = 128
    mjpeg_app: MjpegServer


class _MjpegRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "RushMogEdgeMjpeg/1.0"
    # 关掉 Nagle：MJPEG 每帧是"头+JPEG+CRLF"的小包序列，等着 ACK 会白白
    # 增加 40–200 ms 延迟；图传对延迟敏感。
    disable_nagle_algorithm = True

    def setup(self) -> None:
        super().setup()
        _harden_connection(self.connection, timeout=10.0)

    def do_GET(self) -> None:  # noqa: N802
        app = self.server.mjpeg_app  # type: ignore[attr-defined]
        path = urllib.parse.urlsplit(self.path or "/").path or "/"
        if path != "/stream":
            self._simple(404, "Not Found")
            return
        if not app.available():
            self.send_response(503)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", "0")
            self.send_header("Connection", "close")
            self.end_headers()
            return

        seq, frame = app.snapshot()
        if not frame:
            self.send_response(503)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", "0")
            self.send_header("Connection", "close")
            self.end_headers()
            return

        self.send_response(200)
        self.send_header(
            "Content-Type", "multipart/x-mixed-replace; boundary=frame"
        )
        self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        last_seq = -1
        try:
            while True:
                seq, frame = app.snapshot()
                if not frame:
                    break
                if seq != last_seq:
                    # 头+JPEG 一次 write，配合 TCP_NODELAY 避免拆包等待。
                    part = (
                        b"--frame\r\n"
                        b"Content-Type: image/jpeg\r\n"
                        + f"Content-Length: {len(frame)}\r\n\r\n".encode("ascii")
                        + frame
                        + b"\r\n"
                    )
                    self.wfile.write(part)
                    self.wfile.flush()
                    last_seq = seq
                # 50 ms 轮询：只发新帧，新帧到达后最多 50 ms 就推给浏览器。
                time.sleep(min(0.05, 1.0 / max(1, app.fps())))
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        self.close_connection = True

    def _simple(self, status: int, text: str) -> None:
        body = text.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, fmt: str, *args: Any) -> None:
        LOGGER.debug("%s - %s", self.address_string(), fmt % args)
