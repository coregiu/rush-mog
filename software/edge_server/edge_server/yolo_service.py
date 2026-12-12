"""YOLO 识别服务：帧调度、租约、状态快照（不依赖 ROS）。

网页 ``/yolo`` 每 250 ms 拉一次 ``/api/yolo/detections``，每次拉取续租
（``idle_timeout_ms``，默认 15 s）。页面关掉/切后台后租约过期，推理线程
自动空转停止——不会让一个忘关的标签页长期占用树莓派 CPU。

数据流::

    edge_server_node.on_image -> _encode_jpeg -> YoloService.submit_frame
                                                -> 后台线程（按 fps 抽帧）
                                                -> YoloOnnxDetector.detect
                                                -> latest_result
    GET /api/yolo/detections  -> 读 latest_result（并续租）

线程模型：一个后台线程负责推理，``submit_frame`` 只保留最新一帧（不排队），
HTTP 线程只读快照，不阻塞视频图传。
"""

from __future__ import annotations

import logging
import os
import threading
import time
from collections import deque
from typing import Any, Callable, Deque, Dict, Mapping, Optional

from edge_server.core.yolo_onnx import (
    DEFAULT_MAX_DET,
    DEFAULT_MODEL_CONF,
    DEFAULT_MODEL_IOU,
    YoloOnnxDetector,
    resolve_model_path,
    runtime_available,
)

LOGGER = logging.getLogger("edge_server.yolo_service")

DEFAULT_FPS = 1.0
DEFAULT_IDLE_TIMEOUT_MS = 15000
DEFAULT_THREADS = 2
_IDLE_POLL_SEC = 0.2


def _as_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    text = str(value or "").strip().lower()
    if text in {"1", "true", "on", "yes", "y"}:
        return True
    if text in {"0", "false", "off", "no", "n", ""}:
        return False
    raise ValueError(f"无法解析布尔值: {value!r}")


def _clamp_float(value: Any, default: float, low: float, high: float, name: str) -> float:
    if value is None or str(value).strip() == "":
        return float(default)
    try:
        number = float(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{name} 必须是数字") from exc
    return max(low, min(high, number))


def _clamp_int(value: Any, default: int, low: int, high: int, name: str) -> int:
    if value is None or str(value).strip() == "":
        return int(default)
    try:
        number = int(float(value))
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{name} 必须是整数") from exc
    return max(low, min(high, number))


class YoloService:
    """单模型、单推理线程的 YOLO 服务；参数可在线调整。"""

    def __init__(
        self,
        cfg: Optional[Mapping[str, Any]] = None,
        *,
        model_dir: str = "",
        logger: Optional[logging.Logger] = None,
        detector_factory: Optional[Callable[..., Any]] = None,
    ) -> None:
        options = dict(cfg or {})
        self._log = logger or LOGGER
        self._model_path = resolve_model_path(options.get("model", ""), model_dir=model_dir)
        self._labels_path = str(options.get("labels", "") or "").strip()
        self._conf = _clamp_float(
            options.get("conf"), DEFAULT_MODEL_CONF, 0.01, 0.99, "conf"
        )
        self._iou = _clamp_float(options.get("iou"), DEFAULT_MODEL_IOU, 0.01, 0.99, "iou")
        self._fps = _clamp_float(options.get("fps"), DEFAULT_FPS, 0.2, 30.0, "fps")
        self._max_det = _clamp_int(options.get("max_det"), DEFAULT_MAX_DET, 1, 100, "max_det")
        self._threads = _clamp_int(options.get("threads"), DEFAULT_THREADS, 1, 8, "threads")
        self._input_size = _clamp_int(options.get("input_size"), 0, 0, 1280, "input_size")
        self._idle_timeout = (
            _clamp_int(
                options.get("idle_timeout_ms"),
                DEFAULT_IDLE_TIMEOUT_MS,
                1000,
                600000,
                "idle_timeout_ms",
            )
            / 1000.0
        )
        self._factory = detector_factory or self._build_detector

        self._lock = threading.RLock()
        self._frame_lock = threading.Lock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._frame: Any = None
        self._detector: Any = None
        self._state = "idle"  # idle | loading | ready | error
        self._error = ""
        self._enabled = False
        self._lease_until = 0.0
        self._seq = 0
        self._result = self._empty_result()
        self._last_started = 0.0
        self._intervals: Deque[float] = deque(maxlen=12)

    # ------------------------------------------------------------ properties
    @property
    def model_path(self) -> str:
        return self._model_path

    @property
    def enabled(self) -> bool:
        with self._lock:
            return self._enabled

    @property
    def state(self) -> str:
        with self._lock:
            return self._state

    @property
    def error(self) -> str:
        with self._lock:
            return self._error

    # ---------------------------------------------------------------- config
    def _build_detector(self, **kwargs: Any) -> YoloOnnxDetector:
        return YoloOnnxDetector(
            kwargs["model_path"],
            labels_path=kwargs["labels_path"],
            conf=kwargs["conf"],
            iou=kwargs["iou"],
            max_det=kwargs["max_det"],
            threads=kwargs["threads"],
            input_size=kwargs["input_size"],
        )

    def update(self, fields: Mapping[str, Any]) -> Dict[str, Any]:
        """``POST /api/yolo``：`enabled/conf/iou/fps/max_det` 的增量更新。"""
        if not isinstance(fields, Mapping):
            raise ValueError("参数必须是 JSON 对象")
        if "enabled" in fields:
            self.set_enabled(_as_bool(fields.get("enabled")))
        if "conf" in fields:
            self._conf = _clamp_float(fields.get("conf"), self._conf, 0.01, 0.99, "conf")
        if "iou" in fields:
            self._iou = _clamp_float(fields.get("iou"), self._iou, 0.01, 0.99, "iou")
        if "fps" in fields:
            self._fps = _clamp_float(fields.get("fps"), self._fps, 0.2, 30.0, "fps")
        if "max_det" in fields:
            self._max_det = _clamp_int(
                fields.get("max_det"), self._max_det, 1, 100, "max_det"
            )
        if "reset" in fields and _as_bool(fields.get("reset")):
            self._reset_stats()
        return self.status()

    def set_enabled(self, value: bool) -> None:
        enabled = bool(value)
        now = time.monotonic()
        with self._lock:
            if enabled and not self._enabled:
                # 重新开启：清掉上次失败，允许重试加载。
                self._error = ""
                self._state = "idle" if self._detector is None else self._state
            self._enabled = enabled
            self._lease_until = (now + self._idle_timeout) if enabled else 0.0
            if not enabled:
                with self._frame_lock:
                    self._frame = None
        if enabled:
            self._ensure_worker()
            self._wake.set()

    # ------------------------------------------------------------------ data
    def submit_frame(self, frame_bgr: Any) -> bool:
        """喂入一帧 BGR；未启用/租约过期时直接丢弃（调用方不能改动该帧）。"""
        if frame_bgr is None or getattr(frame_bgr, "size", 0) == 0:
            return False
        now = time.monotonic()
        with self._lock:
            if not self._enabled or now > self._lease_until:
                return False
        with self._frame_lock:
            self._frame = frame_bgr
        self._wake.set()
        return True

    def _take_frame(self) -> Any:
        with self._frame_lock:
            frame = self._frame
            self._frame = None
        return frame

    def _touch(self, now: float) -> None:
        with self._lock:
            if self._enabled:
                self._lease_until = now + self._idle_timeout

    # ------------------------------------------------------------- snapshots
    def status(self) -> Dict[str, Any]:
        """``GET /api/yolo``：状态快照（不续租）。"""
        return self._payload(time.monotonic())

    def detections(self) -> Dict[str, Any]:
        """``GET /api/yolo/detections``：状态 + 最新检测框，并续租。"""
        now = time.monotonic()
        self._touch(now)
        return self._payload(now)

    def _payload(self, now: float) -> Dict[str, Any]:
        with self._lock:
            enabled = self._enabled
            active = bool(enabled and now <= self._lease_until and self._state != "error")
            paused = bool(enabled and not active)
            lease_remaining = (
                max(0.0, self._lease_until - now) if enabled else 0.0
            )
            result = dict(self._result)
            detector = self._detector
            state = self._state
            error = self._error
            params = {
                "conf": round(self._conf, 3),
                "iou": round(self._iou, 3),
                "fps": round(self._fps, 2),
                "max_det": self._max_det,
                "threads": self._threads,
                "input_size": self._input_size,
            }
            idle_timeout_ms = int(round(self._idle_timeout * 1000.0))
            seq = self._seq
            intervals = list(self._intervals)

        measured_mono = float(result.pop("measured_mono", 0.0) or 0.0)
        detections = list(result.get("detections") or [])
        measured_at_ms = int(result.get("measured_at_ms") or 0)
        infer_ms = float(result.get("infer_ms") or 0.0)
        age_ms = int(max(0.0, now - measured_mono) * 1000.0) if measured_mono else 0
        if intervals:
            average = sum(intervals) / len(intervals)
            det_fps = round(1.0 / average, 2) if average > 0 else 0.0
        else:
            det_fps = 0.0

        model = self._model_info(detector)
        hint = self._hint(state, error, model)
        return {
            "ok": True,
            "enabled": enabled,
            "active": active,
            "paused": paused,
            "state": state,
            "error": error,
            "hint": hint,
            "model": model,
            "params": params,
            "lease": {
                "timeout_ms": idle_timeout_ms,
                "remaining_ms": int(round(lease_remaining * 1000.0)),
            },
            "stats": {
                "seq": seq,
                "infer_ms": round(infer_ms, 1),
                "fps": det_fps,
                "count": len(detections),
                "age_ms": age_ms,
                "measured_at_ms": measured_at_ms,
            },
            "frame": dict(result.get("frame") or {"width": 0, "height": 0}),
            "counts": dict(result.get("counts") or {}),
            "detections": detections,
        }

    def _model_info(self, detector: Any) -> Dict[str, Any]:
        available = runtime_available()
        if detector is not None and hasattr(detector, "info"):
            info = dict(detector.info())
            info["runtime_available"] = available
            return info
        exists = os.path.isfile(self._model_path)
        return {
            "path": self._model_path,
            "name": os.path.basename(self._model_path),
            "exists": exists,
            "size_bytes": os.path.getsize(self._model_path) if exists else 0,
            "input": [0, 0],
            "classes": [],
            "labels_path": self._labels_path,
            "loaded": False,
            "end2end": False,
            "backend": "onnxruntime",
            "ort_version": "",
            "threads": self._threads,
            "runtime_available": available,
        }

    @staticmethod
    def _hint(state: str, error: str, model: Mapping[str, Any]) -> str:
        if error:
            return error
        if not model.get("runtime_available"):
            return (
                "未安装 onnxruntime：在有网的机器下载 aarch64 wheel 后 "
                "`sudo python3 -m pip install --no-deps onnxruntime-*.whl`"
            )
        if not model.get("exists"):
            return f"模型不存在：{model.get('path')}；请放到 edge_server/model/ 或修改 edge.web.yolo.model"
        if state == "loading":
            return "模型加载中…"
        return ""

    # --------------------------------------------------------------- worker
    def _ensure_worker(self) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop.clear()
            self._thread = threading.Thread(
                target=self._loop, name="edge-yolo", daemon=True
            )
            self._thread.start()

    def _loop(self) -> None:
        while not self._stop.is_set():
            self._wake.wait(_IDLE_POLL_SEC)
            self._wake.clear()
            if self._stop.is_set():
                break
            now = time.monotonic()
            with self._lock:
                active = self._enabled and now <= self._lease_until
                detector = self._detector
            if not active:
                continue
            if detector is None:
                self._prepare_detector()
                continue
            frame = self._take_frame()
            if frame is None:
                continue
            interval = 1.0 / max(0.2, self._fps)
            elapsed = time.monotonic() - self._last_started
            if elapsed < interval:
                # 抽帧：把这一帧放回去也没意义，等下一页更稳；直接丢弃。
                continue
            self._last_started = time.monotonic()
            started = time.monotonic()
            try:
                detections = detector.detect(
                    frame,
                    conf=self._conf,
                    iou=self._iou,
                    max_det=self._max_det,
                )
            except Exception as exc:  # noqa: BLE001
                self._fail(f"YOLO 推理失败: {exc}")
                continue
            self._publish(detections, frame, (time.monotonic() - started) * 1000.0)

    def _prepare_detector(self) -> None:
        with self._lock:
            if self._detector is not None:
                return
            self._state = "loading"
        try:
            detector = self._factory(
                model_path=self._model_path,
                labels_path=self._labels_path,
                conf=self._conf,
                iou=self._iou,
                max_det=self._max_det,
                threads=self._threads,
                input_size=self._input_size,
            )
            loader = getattr(detector, "load", None)
            if callable(loader):
                loader()
        except Exception as exc:  # noqa: BLE001
            self._fail(str(exc))
            return
        with self._lock:
            self._detector = detector
            self._state = "ready"
            self._error = ""
            self._last_started = 0.0
        info = getattr(detector, "info", None)
        details = info() if callable(info) else {}
        self._log.info(
            f"YOLO 就绪: {self._model_path} input={details.get('input')} "
            f"classes={len(details.get('classes') or [])} fps={self._fps}"
        )

    def _publish(self, detections: list, frame: Any, infer_ms: float) -> None:
        now = time.monotonic()
        shape = getattr(frame, "shape", (0, 0, 3))
        height = int(shape[0]) if len(shape) >= 2 else 0
        width = int(shape[1]) if len(shape) >= 2 else 0
        counts: Dict[str, int] = {}
        for item in detections:
            label = str(item.get("label", ""))
            counts[label] = counts.get(label, 0) + 1
        with self._lock:
            self._seq += 1
            previous = float(self._result.get("measured_mono") or 0.0)
            if previous > 0.0 and now > previous:
                self._intervals.append(now - previous)
            self._result = {
                "detections": detections,
                "frame": {"width": width, "height": height},
                "infer_ms": round(float(infer_ms), 1),
                "counts": counts,
                "seq": self._seq,
                "measured_at_ms": int(time.time() * 1000.0),
                "measured_mono": now,
            }

    def _fail(self, message: str) -> None:
        text = str(message or "YOLO 不可用").strip()
        with self._lock:
            self._state = "error"
            self._error = text
            self._enabled = False
            self._lease_until = 0.0
            self._detector = None
        self._log.warning(f"YOLO 已停止: {text}")

    def _reset_stats(self) -> None:
        with self._lock:
            self._seq = 0
            self._intervals.clear()
            self._result = self._empty_result()

    @staticmethod
    def _empty_result() -> Dict[str, Any]:
        return {
            "detections": [],
            "frame": {"width": 0, "height": 0},
            "infer_ms": 0.0,
            "counts": {},
            "seq": 0,
            "measured_at_ms": 0,
            "measured_mono": 0.0,
        }

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        with self._lock:
            thread = self._thread
            self._thread = None
            self._enabled = False
            self._lease_until = 0.0
        if thread is not None and thread.is_alive():
            thread.join(timeout=2.0)


__all__ = ["YoloService"]
