"""YOLOv8 / YOLO11 ONNX 检测器（onnxruntime 可选依赖，不依赖 torch/ultralytics）。

树莓派上没有（也不需要）PyTorch：把 ultralytics 导出的 ``.onnx`` 放进
``edge_server/model/``，装好 ``onnxruntime`` 就能推理。同一份解码代码给两处用：

* 网页 ``/yolo`` 的实时识别（``edge_server.yolo_service``）；
* ROS 目标搜索（``edge_server.core.object_detector.make_detector``）。

支持的输出布局（ultralytics 常见导出）：

1. ``[1, 4+nc, N]``：YOLOv8/v11 默认导出（sigmoid 已内置，无 NMS）；
2. ``[1, N, 4+nc]``：转置导出；
3. ``[1, N, 5+nc]``：YOLOv5 风格（第 5 列是 objectness）；
4. ``[1, M, 6]``：端到端导出（``nms=True``，列 = xyxy + score + class）。

坐标约定：:meth:`YoloOnnxDetector.detect` 返回 **输入图像像素坐标** 的
``box=[x, y, w, h]``，同时给出归一化 ``norm``；框已裁剪到图像范围内。

用法::

    det = YoloOnnxDetector("model/yolov8n.onnx")
    for item in det.detect(frame_bgr):
        print(item["label"], item["score"], item["box"])
"""

from __future__ import annotations

import ast
import json
import logging
import os
import threading
from typing import Any, Dict, List, Optional, Tuple

import numpy as np

LOGGER = logging.getLogger("edge_server.yolo")

DEFAULT_MODEL_NAME = "yolov8n.onnx"
DEFAULT_MODEL_CONF = 0.25
DEFAULT_MODEL_IOU = 0.45
DEFAULT_MAX_DET = 20

# 模型目录里可选的类别名文件（模型 metadata 里没有 names 时用）。
LABEL_FILES: Tuple[str, ...] = ("labels.txt", "labels.json")


class YoloUnavailable(RuntimeError):
    """onnxruntime 缺失、模型文件不存在或模型无法加载。"""


# --------------------------------------------------------------------- path
def package_model_dir() -> str:
    """``share/edge_server/model``；源码树运行时回退到 ``<pkg>/model``。"""
    try:
        from ament_index_python.packages import get_package_share_directory

        return os.path.join(get_package_share_directory("edge_server"), "model")
    except Exception:  # noqa: BLE001 - 无 ROS 环境/源码运行
        return os.path.abspath(
            os.path.join(os.path.dirname(__file__), os.pardir, os.pardir, "model")
        )


def resolve_model_path(value: str = "", *, model_dir: str = "") -> str:
    """把配置里的模型路径解析成绝对路径。

    * 绝对路径/相对当前目录的路径优先；
    * 只给文件名时，依次找 ``model_dir`` 与包的 ``model/`` 目录；
    * 空值时用 ``model_dir``/包目录里的 ``yolov8n.onnx``。

    返回第一个命中的文件；都不存在时返回首选候选路径，方便报错时显示预期位置。
    """
    text = str(value or "").strip()
    folder = str(model_dir or "").strip()
    candidates: List[str] = []
    if text:
        expanded = os.path.expanduser(text)
        candidates.append(expanded)
        if folder and not os.path.isabs(expanded):
            candidates.append(os.path.join(os.path.expanduser(folder), expanded))
    if not text or not os.path.isabs(os.path.expanduser(text)):
        candidates.append(os.path.join(package_model_dir(), text or DEFAULT_MODEL_NAME))
    if folder:
        candidates.append(os.path.join(os.path.expanduser(folder), text or DEFAULT_MODEL_NAME))
    for candidate in candidates:
        if os.path.isfile(candidate):
            return os.path.abspath(candidate)
    return os.path.abspath(candidates[0]) if candidates else DEFAULT_MODEL_NAME


def default_model_path() -> str:
    return resolve_model_path("")


# -------------------------------------------------------------------- labels
def _labels_from_metadata(metadata: Dict[str, Any]) -> List[str]:
    """读 ultralytics 写进 ONNX metadata 的 ``names``（形如 ``{0: 'person', ...}``）。"""
    raw = metadata.get("names") or metadata.get("classes") or metadata.get("labels")
    if not raw:
        return []
    data: Any = raw
    if not isinstance(raw, (dict, list, tuple)):
        text = str(raw).strip()
        for loader in (ast.literal_eval, json.loads):
            try:
                data = loader(text)
                break
            except (ValueError, SyntaxError):
                continue
        else:
            return []
    if isinstance(data, dict):
        def order(key: Any) -> Any:
            try:
                return int(key)
            except (TypeError, ValueError):
                return str(key)

        return [str(data[key]) for key in sorted(data, key=order)]
    if isinstance(data, (list, tuple)):
        return [str(item) for item in data]
    return []


def load_label_file(path: str) -> List[str]:
    """读 ``labels.txt``（每行一个）或 ``labels.json``（列表/下标字典）。"""
    text_path = str(path or "").strip()
    if not text_path or not os.path.isfile(text_path):
        return []
    if text_path.lower().endswith(".json"):
        try:
            with open(text_path, "r", encoding="utf-8-sig") as handle:
                data = json.load(handle)
        except (OSError, ValueError):
            return []
        if isinstance(data, dict):
            return _labels_from_metadata({"names": data})
        if isinstance(data, list):
            return [str(item) for item in data]
        return []
    try:
        with open(text_path, "r", encoding="utf-8-sig") as handle:
            return [line.strip() for line in handle if line.strip()]
    except OSError:
        return []


def _default_label_file(model_path: str) -> str:
    folder = os.path.dirname(os.path.abspath(str(model_path or "")))
    for name in LABEL_FILES:
        candidate = os.path.join(folder, name)
        if os.path.isfile(candidate):
            return candidate
    return ""


def _wants_end2end(metadata: Dict[str, Any]) -> bool:
    flag = str(metadata.get("end2end", "") or "").strip().lower()
    if flag in {"true", "1", "yes"}:
        return True
    args = metadata.get("args")
    if isinstance(args, str):
        try:
            args = ast.literal_eval(args)
        except (ValueError, SyntaxError):
            args = None
    return bool(isinstance(args, dict) and args.get("nms"))


# ---------------------------------------------------------------- geometry
def letterbox(
    image: np.ndarray,
    width: int,
    height: int,
    color: Tuple[int, int, int] = (114, 114, 114),
) -> Tuple[np.ndarray, float, int, int]:
    """等比缩放 + 居中灰边到 ``(width, height)``，返回缩放比与左上 padding。"""
    import cv2

    src_h, src_w = image.shape[:2]
    ratio = min(float(width) / float(src_w), float(height) / float(src_h))
    new_w = max(1, int(round(src_w * ratio)))
    new_h = max(1, int(round(src_h * ratio)))
    if (new_w, new_h) != (src_w, src_h):
        resized = cv2.resize(image, (new_w, new_h), interpolation=cv2.INTER_LINEAR)
    else:
        resized = image
    canvas = np.full((int(height), int(width), 3), color, dtype=np.uint8)
    pad_x = (int(width) - new_w) // 2
    pad_y = (int(height) - new_h) // 2
    canvas[pad_y : pad_y + new_h, pad_x : pad_x + new_w] = resized
    return canvas, ratio, pad_x, pad_y


def unletterbox_boxes(
    boxes: np.ndarray, ratio: float, pad_x: int, pad_y: int, width: int, height: int
) -> np.ndarray:
    """把 letterbox 坐标的 xyxy 映射回原图并裁剪到图像边界。"""
    if boxes.size == 0:
        return boxes.reshape(0, 4).astype(np.float32)
    out = np.array(boxes, dtype=np.float32, copy=True).reshape(-1, 4)
    out[:, [0, 2]] = (out[:, [0, 2]] - float(pad_x)) / max(1e-6, float(ratio))
    out[:, [1, 3]] = (out[:, [1, 3]] - float(pad_y)) / max(1e-6, float(ratio))
    out[:, [0, 2]] = np.clip(out[:, [0, 2]], 0.0, float(width))
    out[:, [1, 3]] = np.clip(out[:, [1, 3]], 0.0, float(height))
    return out


def nms(boxes: np.ndarray, scores: np.ndarray, iou_threshold: float = 0.45) -> np.ndarray:
    """单类别 NMS，返回保留下标（按分数降序）。纯 numpy，无 cv2 依赖。"""
    boxes = np.asarray(boxes, dtype=np.float32).reshape(-1, 4)
    scores = np.asarray(scores, dtype=np.float32).reshape(-1)
    if boxes.shape[0] == 0:
        return np.empty(0, dtype=np.int64)
    x1, y1, x2, y2 = boxes.T
    areas = np.maximum(0.0, x2 - x1) * np.maximum(0.0, y2 - y1)
    order = scores.argsort()[::-1]
    keep: List[int] = []
    while order.size > 0:
        current = int(order[0])
        keep.append(current)
        if order.size == 1:
            break
        rest = order[1:]
        xx1 = np.maximum(x1[current], x1[rest])
        yy1 = np.maximum(y1[current], y1[rest])
        xx2 = np.minimum(x2[current], x2[rest])
        yy2 = np.minimum(y2[current], y2[rest])
        inter = np.maximum(0.0, xx2 - xx1) * np.maximum(0.0, yy2 - yy1)
        union = areas[current] + areas[rest] - inter
        iou = inter / np.maximum(union, 1e-9)
        order = rest[iou <= float(iou_threshold)]
    return np.asarray(keep, dtype=np.int64)


# ---------------------------------------------------------------- decoding
def _empty_decode() -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    return (
        np.empty((0, 4), dtype=np.float32),
        np.empty((0,), dtype=np.float32),
        np.empty((0,), dtype=np.int64),
    )


def _filter_nms(
    boxes: np.ndarray,
    scores: np.ndarray,
    class_ids: np.ndarray,
    iou: float,
    max_det: int,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    if boxes.shape[0] == 0:
        return _empty_decode()
    keep: List[int] = []
    for class_id in np.unique(class_ids):
        indexes = np.flatnonzero(class_ids == class_id)
        selected = nms(boxes[indexes], scores[indexes], iou)
        keep.extend(int(indexes[index]) for index in selected)
    if not keep:
        return _empty_decode()
    kept = np.asarray(keep, dtype=np.int64)
    kept = kept[scores[kept].argsort()[::-1]][: max(1, int(max_det))]
    return boxes[kept], scores[kept], class_ids[kept]


def decode_outputs(
    output: Any,
    *,
    num_classes: int = 0,
    conf: float = DEFAULT_MODEL_CONF,
    iou: float = DEFAULT_MODEL_IOU,
    max_det: int = DEFAULT_MAX_DET,
    end2end: bool = False,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """把模型原始输出解成 ``(boxes_xyxy, scores, class_ids)``（输入图坐标）。

    ``num_classes=0`` 表示未知类别数（没有 labels/metadata），此时按 YOLOv8
    默认布局推断。返回的 boxes 仍是 letterbox 空间的像素坐标。
    """
    if output is None:
        return _empty_decode()
    pred = np.asarray(output, dtype=np.float32)
    if pred.ndim == 3:
        pred = pred[0]
    if pred.ndim != 2 or pred.size == 0:
        return _empty_decode()
    if not np.all(np.isfinite(pred)):
        pred = np.nan_to_num(pred, nan=0.0, posinf=0.0, neginf=0.0)

    if end2end:
        return _decode_end2end(pred, conf=conf, max_det=max_det)

    rows, cols = pred.shape
    expected = 4 + int(num_classes) if num_classes > 0 else 0
    if expected == 0 and (rows in (84, 85) or cols in (84, 85)):
        # 没有 labels/metadata 时，按 COCO 80 类猜布局（4+80 / 5+80）。
        expected = 84
    has_objectness = False
    if expected:
        if cols == expected:
            pass
        elif rows == expected:
            pred = pred.T
        elif cols == expected + 1:
            has_objectness = True
        elif rows == expected + 1:
            pred = pred.T
            has_objectness = True
        else:
            # 类别数对不上（自定义 head/旧导出）：按长边为检测数处理。
            if rows < cols:
                pred = pred.T
    elif rows < cols:
        pred = pred.T

    if pred.shape[1] < 5:
        return _empty_decode()

    boxes_xywh = pred[:, :4]
    if has_objectness:
        objectness = pred[:, 4]
        class_scores = pred[:, 5:]
    else:
        objectness = None
        class_scores = pred[:, 4:]
    if class_scores.shape[1] == 0:
        return _empty_decode()

    class_ids = class_scores.argmax(axis=1)
    if has_objectness:
        scores = objectness * class_scores[np.arange(class_scores.shape[0]), class_ids]
    else:
        scores = class_scores[np.arange(class_scores.shape[0]), class_ids]

    mask = scores >= float(conf)
    if not np.any(mask):
        return _empty_decode()
    boxes_xywh = boxes_xywh[mask]
    scores = scores[mask]
    class_ids = class_ids[mask].astype(np.int64)

    cx, cy, bw, bh = boxes_xywh.T
    valid = (bw > 0) & (bh > 0)
    if not np.any(valid):
        return _empty_decode()
    boxes = np.stack(
        [cx - bw / 2.0, cy - bh / 2.0, cx + bw / 2.0, cy + bh / 2.0], axis=1
    )[valid]
    return _filter_nms(boxes, scores[valid], class_ids[valid], iou, max_det)


def _decode_end2end(
    pred: np.ndarray, *, conf: float, max_det: int
) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """``nms=True`` 导出：``[N, 6] = x1, y1, x2, y2, score, class``（像素坐标）。"""
    if pred.shape[1] != 6 and pred.shape[0] == 6:
        pred = pred.T
    if pred.shape[1] != 6:
        return _empty_decode()
    keep = pred[:, 4] >= float(conf)
    if not np.any(keep):
        return _empty_decode()
    rows = pred[keep]
    boxes = rows[:, :4].astype(np.float32)
    scores = rows[:, 4].astype(np.float32)
    order = scores.argsort()[::-1][: max(1, int(max_det))]
    return boxes[order], scores[order], rows[order, 5].astype(np.int64)


# ---------------------------------------------------------------- detector
class YoloOnnxDetector:
    """线程内单例式 ONNX 检测器；``load()`` 幂等，``detect()`` 会自动加载。"""

    backend = "onnxruntime"

    def __init__(
        self,
        model_path: str,
        *,
        labels_path: str = "",
        conf: float = DEFAULT_MODEL_CONF,
        iou: float = DEFAULT_MODEL_IOU,
        max_det: int = DEFAULT_MAX_DET,
        threads: int = 2,
        input_size: int = 0,
        logger: Optional[logging.Logger] = None,
    ) -> None:
        self.model_path = os.path.abspath(str(model_path or ""))
        self.labels_path = str(labels_path or "").strip()
        self.conf = max(0.01, min(0.99, float(conf)))
        self.iou = max(0.01, min(0.99, float(iou)))
        self.max_det = max(1, int(max_det))
        self.threads = max(1, min(8, int(threads)))
        self.input_size = max(0, int(input_size))
        self._log = logger or LOGGER
        self._lock = threading.RLock()
        self._session: Any = None
        self._input_name = ""
        self._output_names: List[str] = []
        self._input_wh: Tuple[int, int] = (0, 0)
        self._classes: List[str] = []
        self._end2end = False
        self._ort_version = ""

    # ------------------------------------------------------------ properties
    @property
    def loaded(self) -> bool:
        return self._session is not None

    @property
    def classes(self) -> List[str]:
        return list(self._classes)

    @property
    def class_count(self) -> int:
        return len(self._classes)

    @property
    def input_wh(self) -> Tuple[int, int]:
        return self._input_wh

    @property
    def ort_version(self) -> str:
        return self._ort_version

    @property
    def end2end(self) -> bool:
        return self._end2end

    # ---------------------------------------------------------------- load
    def load(self) -> "YoloOnnxDetector":
        with self._lock:
            if self._session is not None:
                return self
            try:
                import onnxruntime as ort
            except ImportError as exc:  # pragma: no cover - 取决于部署环境
                raise YoloUnavailable(
                    "未安装 onnxruntime：sudo pip3 install onnxruntime "
                    "（离线机器可先下载 aarch64 wheel 再安装）"
                ) from exc
            if not os.path.isfile(self.model_path):
                raise YoloUnavailable(f"YOLO 模型不存在: {self.model_path}")

            options = ort.SessionOptions()
            options.intra_op_num_threads = self.threads
            options.inter_op_num_threads = 1
            options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
            # 不忙等自旋：树莓派上推理线程让出 CPU 给控制/图传。
            try:
                options.add_session_config_entry("session.intra_op.allow_spinning", "0")
            except Exception:  # noqa: BLE001 - 老版本 ORT 没有这个 key
                pass
            try:
                session = ort.InferenceSession(
                    self.model_path,
                    sess_options=options,
                    providers=["CPUExecutionProvider"],
                )
            except Exception as exc:  # noqa: BLE001
                raise YoloUnavailable(f"ONNX 模型加载失败: {exc}") from exc

            inputs = session.get_inputs()
            if not inputs:
                raise YoloUnavailable("ONNX 模型没有输入")
            input_meta = inputs[0]
            shape = list(input_meta.shape or [])
            height = shape[2] if len(shape) == 4 else 0
            width = shape[3] if len(shape) == 4 else 0
            static = isinstance(height, int) and isinstance(width, int)
            if static and height > 0 and width > 0:
                self._input_wh = (int(width), int(height))
            else:
                size = self.input_size or 640
                self._input_wh = (int(size), int(size))
                self._log.info(
                    "YOLO 模型输入是动态形状，使用 %dx%d", self._input_wh[0], self._input_wh[1]
                )
            if len(shape) != 4 or shape[1] not in (3, "channels"):
                self._log.warning("YOLO 模型输入不是 NCHW 3 通道: %s", shape)

            metadata = dict(getattr(session.get_modelmeta(), "custom_metadata_map", {}) or {})
            classes = _labels_from_metadata(metadata)
            if not classes:
                label_path = self.labels_path or _default_label_file(self.model_path)
                classes = load_label_file(label_path)
                if classes:
                    self.labels_path = label_path
            self._classes = classes
            self._end2end = _wants_end2end(metadata)
            self._input_name = str(input_meta.name)
            self._output_names = [str(item.name) for item in session.get_outputs()]
            self._session = session
            self._ort_version = str(getattr(ort, "__version__", ""))
            self._log.info(
                "YOLO 已加载: %s (input=%dx%d, classes=%d, end2end=%s, ort=%s)",
                self.model_path,
                self._input_wh[0],
                self._input_wh[1],
                len(self._classes),
                self._end2end,
                self._ort_version,
            )
            return self

    # -------------------------------------------------------------- detect
    def detect(
        self,
        image_bgr: Any,
        *,
        conf: Optional[float] = None,
        iou: Optional[float] = None,
        max_det: Optional[int] = None,
    ) -> List[Dict[str, Any]]:
        """对 BGR 图像做一次推理，返回按置信度降序的检测列表。"""
        if image_bgr is None:
            return []
        image = np.asarray(image_bgr)
        if image.ndim != 3 or image.shape[2] != 3 or image.size == 0:
            return []
        height, width = int(image.shape[0]), int(image.shape[1])
        if width < 2 or height < 2:
            return []

        self.load()
        target_w, target_h = self._input_wh
        conf_value = self.conf if conf is None else max(0.01, min(0.99, float(conf)))
        iou_value = self.iou if iou is None else max(0.01, min(0.99, float(iou)))
        max_value = self.max_det if max_det is None else max(1, int(max_det))

        padded, ratio, pad_x, pad_y = letterbox(image, target_w, target_h)
        blob = _to_blob(padded)
        with self._lock:
            outputs = self._session.run(self._output_names, {self._input_name: blob})
        boxes, scores, class_ids = decode_outputs(
            outputs[0] if outputs else None,
            num_classes=len(self._classes),
            conf=conf_value,
            iou=iou_value,
            max_det=max_value,
            end2end=self._end2end,
        )
        if boxes.size == 0:
            return []
        boxes = unletterbox_boxes(boxes, ratio, pad_x, pad_y, width, height)
        results: List[Dict[str, Any]] = []
        for box, score, class_id in zip(boxes, scores, class_ids):
            x1, y1, x2, y2 = (float(value) for value in box)
            box_width = x2 - x1
            box_height = y2 - y1
            if box_width < 1.0 or box_height < 1.0:
                continue
            class_index = int(class_id)
            if 0 <= class_index < len(self._classes):
                label = self._classes[class_index]
            else:
                label = str(class_index)
            results.append(
                {
                    "label": label,
                    "class_id": class_index,
                    "score": round(float(score), 4),
                    "box": [round(x1, 1), round(y1, 1), round(box_width, 1), round(box_height, 1)],
                    "norm": [
                        round(x1 / width, 4),
                        round(y1 / height, 4),
                        round(box_width / width, 4),
                        round(box_height / height, 4),
                    ],
                }
            )
        return results

    # --------------------------------------------------------------- utils
    def info(self) -> Dict[str, Any]:
        """给网页/日志用的模型信息（不触发加载）。"""
        properties = {
            "path": self.model_path,
            "name": os.path.basename(self.model_path),
            "exists": os.path.isfile(self.model_path),
            "size_bytes": os.path.getsize(self.model_path) if os.path.isfile(self.model_path) else 0,
            "input": [self._input_wh[0], self._input_wh[1]],
            "classes": list(self._classes),
            "labels_path": self.labels_path,
            "loaded": self.loaded,
            "end2end": self._end2end,
            "backend": self.backend,
            "ort_version": self._ort_version,
            "threads": self.threads,
        }
        return properties


def _to_blob(image: np.ndarray) -> np.ndarray:
    """HWC BGR uint8 -> NCHW RGB float32 / 255。"""
    rgb = image[:, :, ::-1]
    tensor = np.ascontiguousarray(rgb.transpose(2, 0, 1)[None], dtype=np.float32)
    tensor *= 1.0 / 255.0
    return tensor


def runtime_available() -> bool:
    """onnxruntime 是否可导入（不真正 import，避免拖慢服务启动）。"""
    import importlib.util

    return importlib.util.find_spec("onnxruntime") is not None


__all__ = [
    "DEFAULT_MAX_DET",
    "DEFAULT_MODEL_CONF",
    "DEFAULT_MODEL_IOU",
    "DEFAULT_MODEL_NAME",
    "YoloOnnxDetector",
    "YoloUnavailable",
    "decode_outputs",
    "default_model_path",
    "letterbox",
    "load_label_file",
    "nms",
    "package_model_dir",
    "resolve_model_path",
    "runtime_available",
    "unletterbox_boxes",
]
