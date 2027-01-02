"""统一命令层（纯逻辑）：两层命令目录 + 自然语言解析 + 路由。

设计要点
--------
- **所有控制入口都是 command**：网页手柄 ``/cmd``、``/api/command``、
  dashboard/index 文本 ``/api/command``、ROS ``/edge/command`` 都先归一化成
  :class:`CommandRequest`，再交给 :class:`CommandRouter`。
- **两层命令**：
  - ``atomic``：单个能力（底盘移动、机械臂、物体识别、导航、图像监控、播报）；
  - ``scenario``：场景编排（找物/取物/跟随/长任务/取消）。
- **语音/自然语言只是输入适配器**：:class:`CommandParser` 把文本解析成
  command，再走同一条路由；解析不出具体命令时退化为 ``scenario.text``。
- 本模块不 import rclpy / HTTP / onnxruntime，可在 pytest 里直接跑。

命令 id 约定 ``<domain>.<verb>[.<qualifier>]``，例如 ``move.forward``、
``vision.detect.start``、``scenario.find``。参数在 :data:`CATALOG` 里声明，
统一做类型/范围/枚举校验，避免各入口各写一套。
"""

from __future__ import annotations

import itertools
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Tuple

# --------------------------------------------------------------------- 常量
LAYER_ATOMIC = "atomic"
LAYER_SCENARIO = "scenario"

TARGET_LOCAL = "local"
TARGET_REMOTE = "remote"

SOURCE_WEB = "web"
SOURCE_VOICE = "voice"
SOURCE_TEXT = "text"
SOURCE_API = "api"
SOURCE_ROS = "ros"
SOURCE_SYSTEM = "system"
SOURCES: Tuple[str, ...] = (
    SOURCE_WEB,
    SOURCE_VOICE,
    SOURCE_TEXT,
    SOURCE_API,
    SOURCE_ROS,
    SOURCE_SYSTEM,
)

DEFAULT_COMMAND_TOPIC = "/edge/command"
DEFAULT_RESULT_TOPIC = "/edge/command_result"
DEFAULT_HISTORY_SIZE = 100
TEXT_MAX_CHARS = 200

# 场景节点不在线时无副作用的幂等命令：直接当成功跳过。
IDEMPOTENT_REMOTE_COMMANDS = frozenset({"scenario.cancel", "nav.cancel"})

_REQUEST_COUNTER = itertools.count(1)


class CommandError(ValueError):
    """命令参数/状态错误；``code`` 供 HTTP/日志使用。"""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(str(message))
        self.code = str(code or "invalid_command")


def new_request_id(prefix: str = "cmd") -> str:
    return f"{prefix}-{int(time.time() * 1000)}-{next(_REQUEST_COUNTER)}"


def normalize_source(value: Any, default: str = SOURCE_API) -> str:
    text = str(value or "").strip().lower()
    if text in SOURCES:
        return text
    return default if default in SOURCES else SOURCE_API


# ------------------------------------------------------------------ 参数声明
@dataclass(frozen=True)
class ArgSpec:
    """一个命令参数的静态描述（同时用于校验和 Web 文档）。"""

    type: str = "str"  # str / int / float / bool / enum
    default: Any = None
    minimum: Optional[float] = None
    maximum: Optional[float] = None
    choices: Tuple[Any, ...] = ()
    required: bool = False
    max_length: int = TEXT_MAX_CHARS
    description: str = ""

    def as_dict(self) -> Dict[str, Any]:
        payload = {
            "type": self.type,
            "required": bool(self.required),
            "default": self.default,
            "description": self.description,
        }
        if self.minimum is not None:
            payload["min"] = self.minimum
        if self.maximum is not None:
            payload["max"] = self.maximum
        if self.choices:
            payload["choices"] = list(self.choices)
        if self.type == "str" and self.max_length:
            payload["max_length"] = self.max_length
        return payload


def _int_arg(default: Any = 0, minimum: Optional[float] = None, maximum: Optional[float] = None,
             desc: str = "", required: bool = False) -> ArgSpec:
    return ArgSpec("int", default, minimum, maximum, (), required, TEXT_MAX_CHARS, desc)


def _float_arg(default: Any = 0.0, minimum: Optional[float] = None,
               maximum: Optional[float] = None, desc: str = "",
               required: bool = False) -> ArgSpec:
    return ArgSpec("float", default, minimum, maximum, (), required, TEXT_MAX_CHARS, desc)


def _str_arg(default: Any = "", desc: str = "", required: bool = False,
             max_length: int = TEXT_MAX_CHARS) -> ArgSpec:
    return ArgSpec("str", default, None, None, (), required, max_length, desc)


def _bool_arg(default: Any = False, desc: str = "") -> ArgSpec:
    return ArgSpec("bool", default, None, None, (), False, TEXT_MAX_CHARS, desc)


def _enum_arg(choices: Sequence[Any], default: Any, desc: str = "",
              required: bool = False) -> ArgSpec:
    return ArgSpec("enum", default, None, None, tuple(choices), required, TEXT_MAX_CHARS, desc)


_LEVEL = _int_arg(0, 0, 9, "PWM 档位：0=固件默认，1..9 约 11%..100%")
_DURATION = _int_arg(0, 0, 60000, "持续毫秒；0=保持到 stop")


@dataclass(frozen=True)
class CommandSpec:
    """一条命令的静态定义。"""

    command: str
    layer: str
    target: str
    summary: str
    args: Mapping[str, ArgSpec] = field(default_factory=dict)
    requires: Tuple[str, ...] = ()
    examples: Tuple[str, ...] = ()
    available: bool = True
    note: str = ""

    def as_dict(self, *, available: Optional[bool] = None) -> Dict[str, Any]:
        return {
            "command": self.command,
            "layer": self.layer,
            "target": self.target,
            "summary": self.summary,
            "requires": list(self.requires),
            "examples": list(self.examples),
            "available": bool(self.available if available is None else available),
            "note": self.note,
            "args": {name: spec.as_dict() for name, spec in self.args.items()},
        }


def _atomic(command: str, summary: str, args: Optional[Mapping[str, ArgSpec]] = None,
            **kwargs: Any) -> CommandSpec:
    return CommandSpec(command, LAYER_ATOMIC, kwargs.pop("target", TARGET_LOCAL),
                       summary, dict(args or {}), **kwargs)


def _scenario(command: str, summary: str, args: Optional[Mapping[str, ArgSpec]] = None,
              **kwargs: Any) -> CommandSpec:
    return CommandSpec(command, LAYER_SCENARIO, kwargs.pop("target", TARGET_REMOTE),
                       summary, dict(args or {}), **kwargs)


_MOVE_ARGS = {"level": _LEVEL, "duration_ms": _DURATION}
_DIAGONAL_DIRECTIONS = (
    "forward_left",
    "forward_right",
    "backward_left",
    "backward_right",
)
_BUTTON_KEYS = (
    "up", "down", "left", "right", "triangle", "cross", "square", "circle",
    "l1", "r1", "l2", "r2", "start", "select", "stop",
)
_STICK_DIRECTIONS = ("up", "down", "left", "right", "uple", "uprt", "dnle", "dnrt", "stop")
_MISSION_TYPES = ("map", "explore", "navigate", "return_home", "search")
_ARM_JOINTS = ("j1", "j2", "j3", "j4", "j5", "gripper")

_SPECS: Tuple[CommandSpec, ...] = (
    # ------------------------------------------------------------ 一层：底盘
    _atomic("move.forward", "前进（可带 PWM 档位/持续时间）", _MOVE_ARGS, examples=("前进",)),
    _atomic("move.backward", "后退", _MOVE_ARGS, examples=("后退",)),
    _atomic("move.strafe_left", "向左横移（麦轮）", _MOVE_ARGS, examples=("向左平移",)),
    _atomic("move.strafe_right", "向右横移（麦轮）", _MOVE_ARGS, examples=("向右平移",)),
    _atomic("move.turn_left", "原地左转", _MOVE_ARGS, examples=("左转",)),
    _atomic("move.turn_right", "原地右转", _MOVE_ARGS, examples=("右转",)),
    _atomic(
        "move.diagonal",
        "斜向移动（前左/前右/后左/后右）",
        {
            "direction": _enum_arg(_DIAGONAL_DIRECTIONS, "forward_left", "斜向"),
            "level": _LEVEL,
            "duration_ms": _DURATION,
        },
    ),
    _atomic(
        "move.speed",
        "速度档位 +/-（STM32 E/F 微调）",
        {"delta": _enum_arg(("faster", "slower"), "faster", "faster=加速，slower=减速")},
        examples=("快一点", "慢一点"),
    ),
    _atomic(
        "move.velocity",
        "按速度矢量运动（m/s、rad/s；内部转成 STM32 方向+PWM）",
        {
            "linear_x": _float_arg(0.0, -1.0, 1.0, "前后 m/s，正=前进"),
            "linear_y": _float_arg(0.0, -1.0, 1.0, "左右 m/s，正=左"),
            "angular_z": _float_arg(0.0, -2.0, 2.0, "角速度 rad/s，正=逆时针"),
            "duration_ms": _int_arg(500, 0, 5000, "持续时间；到点自动停车"),
        },
    ),
    _atomic(
        "move.raw",
        "原始 STM32 运动命令（0-9/A/B/C/D 可带 1 位 PWM）",
        {"value": _str_arg("", "例如 1 / 19 / 0", required=True, max_length=2)},
        examples=("1", "0"),
    ),
    _atomic(
        "move.button",
        "手柄按键事件（down/up/press=按下 200ms 后松开）",
        {
            "key": _enum_arg(_BUTTON_KEYS, "up", "按键"),
            "event": _enum_arg(("down", "up", "press"), "press", "事件"),
        },
        examples=("三角", "开始"),
    ),
    _atomic(
        "move.stick",
        "左摇杆方向+PWM（旧网页协议）",
        {
            "stick": _enum_arg(("left-analog",), "left-analog", "摇杆"),
            "direct": _enum_arg(_STICK_DIRECTIONS, "stop", "方向"),
            "step": _int_arg(0, 0, 9, "PWM 档位"),
        },
    ),
    _atomic("move.stop", "立即停车", examples=("停止", "停")),
    # ------------------------------------------------------------ 一层：视觉/相机
    _atomic(
        "vision.detect.start",
        "打开 YOLO 实时识别（可同时改阈值/帧率）",
        {
            # 不传 = 沿用 YoloService 当前参数，避免“打开识别”把网页调好的阈值冲掉。
            "conf": _float_arg(None, 0.01, 0.99, "置信度阈值；不传沿用当前值"),
            "iou": _float_arg(None, 0.01, 0.99, "NMS IoU；不传沿用当前值"),
            "fps": _float_arg(None, 0.2, 30.0, "推理抽帧频率；不传沿用当前值"),
            "max_det": _int_arg(None, 1, 100, "最多目标数；不传沿用当前值"),
        },
    ),
    _atomic("vision.detect.stop", "关闭 YOLO 识别"),
    _atomic("vision.detect.status", "YOLO 识别状态/模型信息"),
    _atomic(
        "vision.objects",
        "最近一次识别结果（会续租，避免自动暂停）",
        {"limit": _int_arg(20, 1, 100, "最多返回多少个目标")},
    ),
    _atomic("camera.stream.status", "图传状态（可用性/帧率/编码质量/端口）"),
    _atomic("camera.snapshot", "抓取最新一帧 JPEG（base64）"),
    # ------------------------------------------------------------ 一层：导航/地图/机械臂/语音/系统
    _atomic(
        "nav.goto",
        "导航到 map 系目标点（转交场景节点执行导航 Action）",
        {
            "x": _float_arg(0.0, -100.0, 100.0, "目标 x（m）", required=True),
            "y": _float_arg(0.0, -100.0, 100.0, "目标 y（m）", required=True),
            "yaw": _float_arg(0.0, -3.1416, 3.1416, "目标朝向（rad）"),
            "timeout_sec": _float_arg(0.0, 0.0, 3600.0, "0=用导航默认超时"),
        },
        target=TARGET_REMOTE,
        requires=("navigation.navigate_to",),
        examples=("去厨房",),
    ),
    _atomic("nav.cancel", "取消当前导航", target=TARGET_REMOTE,
            requires=("navigation.navigate_to",)),
    _atomic("nav.status", "最近一帧 /center/nav_status（本地缓存）"),
    _atomic(
        "map.control",
        "建图控制 start/stop/save/load/reset",
        {
            "action": _enum_arg(("start", "stop", "save", "load", "reset"), "start", "动作"),
            "map_name": _str_arg("", "地图名（save/load 可选）", max_length=64),
        },
        target=TARGET_REMOTE,
        requires=("mapping.control",),
    ),
    # ------------------------------------------------------------ 一层：机械臂（与底盘分离）
    _atomic("arm.home", "机械臂回零（所有舵机回初始位）", examples=("机械臂回零",)),
    _atomic(
        "arm.joint",
        "设置单个机械臂关节角度（舵机度 0~180）",
        {
            "joint": _enum_arg(_ARM_JOINTS, "j1", "关节/夹爪"),
            "angle": _float_arg(90.0, 0.0, 180.0, "目标舵机角度（度）"),
        },
    ),
    _atomic(
        "arm.pose",
        "同时设置多个机械臂关节角度（度）；未传关节保持当前位置",
        {
            name: _float_arg(None, 0.0, 180.0, f"{name} 目标舵机角度（度）")
            for name in _ARM_JOINTS
        },
    ),
    _atomic(
        "arm.gripper",
        "夹爪张开/闭合",
        {"action": _enum_arg(("open", "close"), "open", "open=张开，close=闭合")},
        examples=("夹爪张开", "夹爪闭合"),
    ),
    _atomic("arm.stop", "机械臂保持当前位置（停止当前动作）", examples=("机械臂停止",)),
    _atomic("arm.relax", "机械臂卸力（释放总线舵机扭力，卸力期间禁止底盘行驶）"),
    _atomic("arm.status", "机械臂状态（遥测/角度/互锁）"),
    _atomic(
        "arm.pick",
        "机械臂抓取（自动抓取轨迹尚未接入）",
        {"target_label": _str_arg("", "目标类别，可选", max_length=64)},
        target=TARGET_REMOTE, requires=("arm.pick",), available=False,
        note="自动抓取/放置 Action 尚未接入；手动机械臂控制请用 arm.home/joint/pose/gripper",
    ),
    _atomic(
        "arm.place",
        "机械臂放下/递出（自动放置轨迹尚未接入）",
        {"target_label": _str_arg("", "目标类别，可选", max_length=64)},
        target=TARGET_REMOTE, requires=("arm.place",), available=False,
        note="自动抓取/放置 Action 尚未接入；手动机械臂控制请用 arm.home/joint/pose/gripper",
    ),
    _atomic(
        "speech.say",
        "TTS 播报",
        {"text": _str_arg("", "播报文本", required=True), "voice": _str_arg("", "音色，可选", max_length=16)},
        examples=("播报：开始执行任务",),
    ),
    _atomic("system.status", "系统/运动/串口/相机状态快照"),
    # ------------------------------------------------------------ 二层：场景编排
    _scenario(
        "scenario.find",
        "找东西：探索 + 目标确认 + 接近",
        {
            "target": _str_arg("", "目标类别/别名，例如 拖鞋", max_length=64),
            "display_name": _str_arg("", "播报用的中文名", max_length=32),
        },
        requires=("search.object",),
        examples=("帮我找一下拖鞋", "拖鞋在哪"),
    ),
    _scenario(
        "scenario.fetch",
        "取物：找到 + 抓取 + 送回",
        {
            "target": _str_arg("", "目标类别", required=True, max_length=64),
            "display_name": _str_arg("", "播报用的中文名", max_length=32),
        },
        requires=("search.object", "arm.pick", "navigation.navigate_to"),
        examples=("把杯子拿给我",),
    ),
    _scenario(
        "scenario.follow",
        "跟随人/目标",
        {
            "target": _str_arg("person", "目标类别", max_length=64),
            "display_name": _str_arg("", "播报用的中文名", max_length=32),
        },
        requires=("search.object", "navigation.navigate_to"),
        examples=("跟着我",),
    ),
    _scenario(
        "scenario.mission",
        "长任务：建图/探索/导航/回家/搜索",
        {
            "mission_type": _enum_arg(_MISSION_TYPES, "explore", "任务类型"),
            "target": _str_arg("", "搜索目标（mission_type=search）", max_length=64),
            "x": _float_arg(0.0, -100.0, 100.0, "导航 x（m）"),
            "y": _float_arg(0.0, -100.0, 100.0, "导航 y（m）"),
            "yaw": _float_arg(0.0, -3.1416, 3.1416, "导航朝向（rad）"),
            "waypoint": _str_arg("", "命名航点", max_length=32),
            "max_duration": _float_arg(0.0, 0.0, 3600.0, "0=用配置默认"),
            "target_coverage": _float_arg(0.0, 0.0, 1.0, "探索覆盖率"),
            "save_map": _bool_arg(False, "建图结束是否保存"),
        },
        examples=("建图", "探索", "去厨房", "回家"),
    ),
    _scenario("scenario.cancel", "取消当前场景", examples=("别找了", "停止跟随")),
    _scenario("scenario.status", "场景状态快照（读 Edge 缓存）", target=TARGET_LOCAL),
    _scenario(
        "scenario.text",
        "自然语言兜底：原样交给场景节点解析",
        {"text": _str_arg("", "自然语言文本", required=True)},
    ),
)

CATALOG: Dict[str, CommandSpec] = {spec.command: spec for spec in _SPECS}


# ------------------------------------------------------------------ 参数校验
_MISSING = object()


def _coerce_arg(name: str, spec: ArgSpec, value: Any) -> Any:
    label = name
    if spec.type == "int":
        if isinstance(value, bool) or value is None:
            raise CommandError("invalid_args", f"{label} 必须是整数")
        try:
            number = int(float(str(value).strip()))
        except (TypeError, ValueError) as exc:
            raise CommandError("invalid_args", f"{label} 必须是整数") from exc
        if spec.minimum is not None and number < spec.minimum:
            raise CommandError("invalid_args", f"{label} 不能小于 {spec.minimum:g}")
        if spec.maximum is not None and number > spec.maximum:
            raise CommandError("invalid_args", f"{label} 不能大于 {spec.maximum:g}")
        return number
    if spec.type == "float":
        if isinstance(value, bool) or value is None:
            raise CommandError("invalid_args", f"{label} 必须是数字")
        try:
            number = float(str(value).strip())
        except (TypeError, ValueError) as exc:
            raise CommandError("invalid_args", f"{label} 必须是数字") from exc
        if spec.minimum is not None and number < spec.minimum:
            raise CommandError("invalid_args", f"{label} 不能小于 {spec.minimum:g}")
        if spec.maximum is not None and number > spec.maximum:
            raise CommandError("invalid_args", f"{label} 不能大于 {spec.maximum:g}")
        return number
    if spec.type == "bool":
        if isinstance(value, bool):
            return value
        if isinstance(value, (int, float)):
            return value != 0
        text = str(value or "").strip().lower()
        if text in {"1", "true", "on", "yes", "y"}:
            return True
        if text in {"0", "false", "off", "no", "n", ""}:
            return False
        raise CommandError("invalid_args", f"{label} 必须是布尔值")
    text = str(value if value is not None else "").strip()
    if spec.type == "enum":
        if text not in spec.choices:
            raise CommandError(
                "invalid_args",
                f"{label} 只能是 {', '.join(str(item) for item in spec.choices)}",
            )
        return text
    if spec.max_length and len(text) > int(spec.max_length):
        raise CommandError("invalid_args", f"{label} 过长（>{spec.max_length}）")
    return text


def coerce_args(spec: CommandSpec, raw: Mapping[str, Any]) -> Dict[str, Any]:
    """按 :class:`CommandSpec` 校验/补默认值；未知参数直接拒绝。"""
    values = dict(raw or {})
    unknown = set(values) - set(spec.args)
    if unknown:
        raise CommandError(
            "invalid_args",
            f"{spec.command} 不支持参数: {', '.join(sorted(str(item) for item in unknown))}",
        )
    result: Dict[str, Any] = {}
    for name, arg in spec.args.items():
        value = values.get(name, _MISSING)
        if value is _MISSING:
            if arg.required:
                raise CommandError("invalid_args", f"{spec.command} 缺少参数: {name}")
            if arg.default is None:
                # 没有默认值的可选参数：调用方不传就不出现，避免覆盖服务运行参数。
                continue
            value = arg.default
        result[name] = _coerce_arg(name, arg, value)
    return result


# ------------------------------------------------------------------ 请求模型
@dataclass(frozen=True)
class CommandRequest:
    command: str
    args: Mapping[str, Any] = field(default_factory=dict)
    source: str = SOURCE_API
    request_id: str = ""
    text: str = ""

    @property
    def spec(self) -> Optional[CommandSpec]:
        return CATALOG.get(self.command)

    @property
    def layer(self) -> str:
        spec = self.spec
        return spec.layer if spec is not None else ""

    def as_dict(self) -> Dict[str, Any]:
        return {
            "request_id": self.request_id,
            "command": self.command,
            "args": dict(self.args),
            "layer": self.layer,
            "source": self.source,
            # 原始文本（语音/自然语言）随命令转发，供 L3 记录/兜底。
            "text": self.text,
        }


@dataclass
class CommandBatch:
    requests: List[CommandRequest]
    request_id: str = ""
    source: str = SOURCE_API
    text: str = ""
    parsed: str = ""

    def as_dict(self) -> Dict[str, Any]:
        return {
            "request_id": self.request_id,
            "source": self.source,
            "text": self.text,
            "parsed": self.parsed,
            "commands": [item.as_dict() for item in self.requests],
        }


def _assign_ids(requests: List[Dict[str, Any]], batch_id: str) -> List[CommandRequest]:
    """把 ``{command,args}`` 列表变成带 request_id 的请求（单条沿用批次 id）。"""
    built: List[CommandRequest] = []
    for index, item in enumerate(requests):
        request_id = batch_id if len(requests) == 1 else f"{batch_id}-{index + 1}"
        built.append(
            CommandRequest(
                command=item["command"],
                args=item["args"],
                source=item.get("source", SOURCE_API),
                request_id=request_id,
                text=item.get("text", ""),
            )
        )
    return built


def _normalize_command_item(item: Any) -> Dict[str, Any]:
    if isinstance(item, str):
        return {"command": item.strip(), "args": {}}
    if not isinstance(item, Mapping):
        raise CommandError("invalid_request", "commands 里每一项必须是字符串或对象")
    command = str(item.get("command") or "").strip()
    args = item.get("args") if item.get("args") is not None else {}
    if not isinstance(args, Mapping):
        raise CommandError("invalid_args", "args 必须是对象")
    return {"command": command, "args": dict(args)}


def parse_payload(
    payload: Any,
    *,
    parser: Optional["CommandParser"] = None,
    default_source: str = SOURCE_API,
) -> CommandBatch:
    """把 HTTP/ROS 收到的 payload 归一化成 :class:`CommandBatch`。

    支持三种形态::

        {"command": "move.stop", "args": {}, "source": "web"}
        {"commands": [{"command": "move.stop"}, {"command": "scenario.cancel"}]}
        {"text": "前进", "source": "voice"}          # 自然语言 -> command
    """
    if isinstance(payload, str):
        if parser is None:
            raise CommandError("invalid_request", "文本命令需要 CommandParser")
        return parser.parse_text(payload, source=normalize_source(default_source, SOURCE_TEXT))

    if not isinstance(payload, Mapping):
        raise CommandError("invalid_request", "请求体必须是 JSON 对象")

    source = normalize_source(payload.get("source"), default_source)
    batch_id = str(payload.get("request_id") or "").strip() or new_request_id()
    text = str(payload.get("text") or "").strip()

    raw_commands: List[Any] = []
    if isinstance(payload.get("commands"), (list, tuple)):
        raw_commands = list(payload["commands"])
    elif payload.get("command"):
        raw_commands = [payload]

    if not raw_commands:
        if not text:
            raise CommandError("empty_command", "缺少 command / commands / text")
        if parser is None:
            raise CommandError("invalid_request", "文本命令需要 CommandParser")
        has_active = bool(payload.get("has_active_scenario"))
        batch = parser.parse_text(
            text, source=source, has_active_scenario=has_active
        )
        if payload.get("request_id"):
            batch.request_id = batch_id
            for index, item in enumerate(batch.requests):
                if len(batch.requests) > 1:
                    batch.requests[index] = CommandRequest(
                        item.command, item.args, item.source, f"{batch_id}-{index + 1}", item.text
                    )
                else:
                    batch.requests[index] = CommandRequest(
                        item.command, item.args, item.source, batch_id, item.text
                    )
        return batch

    if len(text) > TEXT_MAX_CHARS:
        raise CommandError("command_too_long", f"文本过长（>{TEXT_MAX_CHARS}）")

    built: List[Dict[str, Any]] = []
    for item in raw_commands:
        normalized = _normalize_command_item(item)
        command = normalized["command"]
        if not command:
            raise CommandError("invalid_request", "command 不能为空")
        spec = CATALOG.get(command)
        if spec is None:
            raise CommandError("unknown_command", f"未知命令: {command}")
        args = coerce_args(spec, normalized["args"])
        built.append(
            {"command": command, "args": args, "source": source, "text": text}
        )

    requests = _assign_ids(built, batch_id)
    return CommandBatch(
        requests=requests,
        request_id=batch_id,
        source=source,
        text=text,
        parsed=requests[0].command if requests else "",
    )


# --------------------------------------------------------------- 自然语言解析
def _compile(pattern: str):
    import re

    return re.compile(pattern, re.IGNORECASE)


_MOTION_RULES = (
    (_compile(r"(向前|前进|往前|直行|\bforward\b|\bgo\b|^走$)"), "move.forward"),
    (_compile(r"(向后|后退|退后|\bbackward\b|\bback\b)"), "move.backward"),
    (_compile(r"(左转|向左转|往左转|\bturn\s*left\b)"), "move.turn_left"),
    (_compile(r"(右转|向右转|往右转|\bturn\s*right\b)"), "move.turn_right"),
    (_compile(r"(左移|向左平移|往左移|\bstrafe\s*left\b)"), "move.strafe_left"),
    (_compile(r"(右移|向右平移|往右移|\bstrafe\s*right\b)"), "move.strafe_right"),
)
_STOP_WORDS = frozenset(
    {
        "停",
        "停下",
        "停止",
        "刹车",
        "stop",
        "急停",
        "全部停止",
        "停止全部",
        "停止所有",
        "所有都停",
        "都停下",
        "全都停下",
        "stop all",
        "halt",
    }
)
# 全局 stop：本地停车 + 取消导航/搜索 + 取消场景（顺序：先切断运动，再收尾）。
def stop_commands() -> list:
    return [
        {"command": "move.stop", "args": {}},
        {"command": "nav.cancel", "args": {}},
        {"command": "scenario.cancel", "args": {}},
    ]
_FASTER_RE = _compile(r"(加速|快一点|快些|\bfaster\b)")
_SLOWER_RE = _compile(r"(减速|慢一点|慢些|\bslower\b)")
_ARM_HOME_RE = _compile(r"(机械臂.{0,6}(回零|归位|复位|收起|回家)|(回零|归位).{0,6}机械臂|^arm\s*home$)")
_ARM_RELAX_RE = _compile(r"(机械臂.{0,6}(卸力|松开|释放|放松)|(卸力|松开|释放|放松).{0,6}机械臂|^arm\s*relax$)")
_ARM_STOP_RE = _compile(r"(机械臂.{0,6}(停止|停下|停|保持)|停止机械臂|^arm\s*stop$)")
_GRIPPER_OPEN_RE = _compile(r"((夹爪|机械手|爪子).{0,6}(张开|打开|松开|松)|(张开|打开).{0,4}(夹爪|机械手|爪子))")
_GRIPPER_CLOSE_RE = _compile(r"((夹爪|机械手|爪子).{0,6}(闭合|关闭|夹紧|夹住|抓)|(闭合|关闭|夹紧).{0,4}(夹爪|机械手|爪子))")
_ARM_JOINT_RE = _compile(
    r"机械臂\s*(?:关节\s*)?(j[1-5]|夹爪|gripper)\s*(?:到|设为|转到|调到)?\s*(\d{1,3})\s*度?"
)
_BUTTON_WORDS = {
    "三角": "triangle",
    "方块": "square",
    "圆形": "circle",
    "叉": "cross",
    "开始": "start",
    "选择": "select",
    "l1": "l1",
    "r1": "r1",
    "l2": "l2",
    "r2": "r2",
}


class CommandParser:
    """自然语言 -> CommandBatch（只做归一路由，不做业务状态推进）。"""

    def __init__(self, cfg: Optional[Mapping[str, Any]] = None) -> None:
        from edge_server.core.instruction_parser import InstructionParser
        from edge_server.core.scenarios.framework import IntentRouter
        from edge_server.core.scenarios.voice_intent import VoiceIntentResolver

        self.instructions = InstructionParser(dict(cfg or {}))
        self.resolver = VoiceIntentResolver(self.instructions)
        self.router = IntentRouter(self.instructions, self.resolver)

    def parse_text(
        self,
        text: str,
        *,
        source: str = SOURCE_VOICE,
        has_active_scenario: bool = False,
    ) -> CommandBatch:
        raw = str(text or "").strip()
        if not raw:
            raise CommandError("empty_command", "命令文本为空")
        if len(raw) > TEXT_MAX_CHARS:
            raise CommandError("command_too_long", f"文本过长（>{TEXT_MAX_CHARS}）")
        source = normalize_source(source, SOURCE_VOICE)
        normalized = " ".join(raw.lower().split())
        batch_id = new_request_id("text")

        # 1) 停车：安全优先。stop 是全局停止：底盘、导航、搜索、场景一起收尾，
        #    不再依赖 has_active_scenario（状态可能还没回灌，漏取消更危险）。
        if normalized in _STOP_WORDS:
            return self._batch(stop_commands(), raw, "stop", source, batch_id)

        # 1b) 实车习惯：select 键就是 stop；语音说“选择/select”也走全局停止，
        #     不再当成普通 move.button。
        if normalized in {"选择", "select"}:
            return self._batch(stop_commands(), raw, "stop", source, batch_id)

        # 2) 取消/停止寻找/停止跟随。
        if self.resolver.resolve(raw).is_cancel:
            return self._batch(stop_commands(), raw, "cancel", source, batch_id)

        # 3) 按键口令（三角/开始…）。
        if normalized in _BUTTON_WORDS:
            return self._batch(
                [{"command": "move.button", "args": {"key": _BUTTON_WORDS[normalized], "event": "press"}}],
                raw,
                "button",
                source,
                batch_id,
            )

        # 3b) 机械臂口令：与底盘运动分离，命中后只生成 arm.* 命令。
        if _ARM_HOME_RE.search(raw):
            return self._batch(
                [{"command": "arm.home", "args": {}}], raw, "arm.home", source, batch_id
            )
        if _ARM_RELAX_RE.search(raw):
            return self._batch(
                [{"command": "arm.relax", "args": {}}], raw, "arm.relax", source, batch_id
            )
        if _ARM_STOP_RE.search(raw):
            return self._batch(
                [{"command": "arm.stop", "args": {}}], raw, "arm.stop", source, batch_id
            )
        if _GRIPPER_OPEN_RE.search(raw):
            return self._batch(
                [{"command": "arm.gripper", "args": {"action": "open"}}],
                raw,
                "arm.gripper",
                source,
                batch_id,
            )
        if _GRIPPER_CLOSE_RE.search(raw):
            return self._batch(
                [{"command": "arm.gripper", "args": {"action": "close"}}],
                raw,
                "arm.gripper",
                source,
                batch_id,
            )
        arm_joint_match = _ARM_JOINT_RE.search(raw)
        if arm_joint_match:
            joint_token = arm_joint_match.group(1).lower()
            joint = joint_token if joint_token.startswith("j") else "gripper"
            angle = max(0, min(180, int(arm_joint_match.group(2))))
            return self._batch(
                [{"command": "arm.joint", "args": {"joint": joint, "angle": angle}}],
                raw,
                "arm.joint",
                source,
                batch_id,
            )

        # 4) 底盘方向：语音默认只走 2s，避免一句话让车一直跑。
        for pattern, command in _MOTION_RULES:
            if pattern.search(raw):
                return self._batch(
                    [{"command": command, "args": {"duration_ms": 2000}}],
                    raw,
                    command,
                    source,
                    batch_id,
                )

        # 5) 速度微调。
        if _FASTER_RE.search(raw):
            return self._batch(
                [{"command": "move.speed", "args": {"delta": "faster"}}], raw, "move.speed", source, batch_id
            )
        if _SLOWER_RE.search(raw):
            return self._batch(
                [{"command": "move.speed", "args": {"delta": "slower"}}], raw, "move.speed", source, batch_id
            )

        # 6) 场景意图（找物/取物/跟随/建图/导航/回家/取消）。
        intent = self.router.resolve(raw)
        if intent.kind in {"find", "fetch", "follow"}:
            args: Dict[str, Any] = {"target": intent.target_label}
            if intent.display_name:
                args["display_name"] = intent.display_name
            return self._batch(
                [{"command": f"scenario.{intent.kind}", "args": args}],
                raw,
                f"scenario.{intent.kind}",
                source,
                batch_id,
            )
        if intent.kind == "cancel":
            return self._batch(stop_commands(), raw, "cancel", source, batch_id)
        if intent.spec is not None and intent.kind != "ignore":
            spec = intent.spec
            # “去某个不认识的地方”解析出来是 (0,0) 导航点；不要执行，交回 L3 追问/拒绝。
            if (
                spec.mission_type == "navigate"
                and not spec.waypoint
                and abs(spec.x) < 1e-9
                and abs(spec.y) < 1e-9
            ):
                return self._batch(
                    [{"command": "scenario.text", "args": {"text": raw}}],
                    raw,
                    "text",
                    source,
                    batch_id,
                )
            args = {
                "mission_type": spec.mission_type,
                "target": spec.target_label,
                "x": float(spec.x),
                "y": float(spec.y),
                "yaw": float(spec.yaw),
                "waypoint": spec.waypoint,
                "max_duration": float(spec.max_duration),
                "target_coverage": float(spec.target_coverage),
                "save_map": bool(spec.save_map),
            }
            return self._batch(
                [{"command": "scenario.mission", "args": args}],
                raw,
                "scenario.mission",
                source,
                batch_id,
            )

        # 7) 兜底：把原文交给场景节点，由 L3 决定“不是场景任务”的回复。
        return self._batch(
            [{"command": "scenario.text", "args": {"text": raw}}], raw, "text", source, batch_id
        )

    def _batch(
        self,
        commands: List[Dict[str, Any]],
        text: str,
        parsed: str,
        source: str,
        batch_id: str,
    ) -> CommandBatch:
        built: List[Dict[str, Any]] = []
        for item in commands:
            spec = CATALOG.get(str(item["command"]))
            if spec is None:
                raise CommandError("unknown_command", f"未知命令: {item['command']}")
            built.append(
                {
                    "command": item["command"],
                    "args": coerce_args(spec, item.get("args") or {}),
                    "source": source,
                    "text": text,
                }
            )
        return CommandBatch(
            requests=_assign_ids(built, batch_id),
            request_id=batch_id,
            source=source,
            text=text,
            parsed=parsed,
        )


def intent_from_command(request: CommandRequest, parser: Any = None) -> Any:
    """把 ``scenario.*`` 命令翻译成 L3 的 :class:`Intent`（纯逻辑）。"""
    from edge_server.core.instruction_parser import InstructionParser
    from edge_server.core.scenarios.framework import Intent, MissionSpec

    parser = parser or InstructionParser()
    command = request.command
    args = dict(request.args or {})

    def _display(label: str) -> str:
        return parser.display_name(label) or label if label else ""

    if command == "scenario.find":
        label = str(args.get("target") or "").strip()
        return Intent(
            "find",
            raw_text=request.text,
            target_label=label,
            display_name=str(args.get("display_name") or _display(label)),
            reason="command scenario.find",
        )
    if command == "scenario.fetch":
        label = str(args.get("target") or "").strip()
        return Intent(
            "fetch",
            raw_text=request.text,
            target_label=label,
            display_name=str(args.get("display_name") or _display(label)),
            reason="command scenario.fetch",
        )
    if command == "scenario.follow":
        label = str(args.get("target") or "person").strip() or "person"
        return Intent(
            "follow",
            raw_text=request.text,
            target_label=label,
            display_name=_display(label) or "你",
            reason="command scenario.follow",
        )
    if command == "scenario.cancel":
        return Intent("cancel", raw_text=request.text or "取消场景", reason="command scenario.cancel")
    if command == "scenario.mission":
        mission_type = str(args.get("mission_type") or "explore")
        x = float(args.get("x") or 0.0)
        y = float(args.get("y") or 0.0)
        yaw = float(args.get("yaw") or 0.0)
        if mission_type == "return_home" and x == 0.0 and y == 0.0:
            x, y, yaw = parser.home_pose
        spec = MissionSpec(
            mission_type=mission_type,
            target_label=str(args.get("target") or ""),
            waypoint=str(args.get("waypoint") or ""),
            x=x,
            y=y,
            yaw=yaw,
            confidence=1.0,
            reason="command scenario.mission",
            max_duration=float(args.get("max_duration") or 0.0),
            save_map=bool(args.get("save_map")),
            target_coverage=float(args.get("target_coverage") or 0.0),
        )
        return Intent(
            mission_type,
            raw_text=request.text,
            target_label=spec.target_label,
            display_name=_display(spec.target_label),
            reason=spec.reason,
            spec=spec,
        )
    return None


# ------------------------------------------------------------------- 路由
class CommandRouter:
    """把 CommandBatch 路由到本地 handler / 场景节点，并保存最近结果。"""

    def __init__(
        self,
        handlers: Mapping[str, Callable[[CommandRequest], Mapping[str, Any]]],
        *,
        forward: Optional[Callable[[List[CommandRequest]], bool]] = None,
        history_size: int = DEFAULT_HISTORY_SIZE,
    ) -> None:
        self._handlers = dict(handlers)
        self._forward = forward
        self._history_size = max(10, int(history_size))
        self._history: "OrderedDict[str, Dict[str, Any]]" = OrderedDict()
        self._lock = threading.Lock()

    # ------------------------------------------------------------- dispatch
    def dispatch(self, batch: CommandBatch) -> Dict[str, Any]:
        now_ms = int(time.time() * 1000)
        results: List[Optional[Dict[str, Any]]] = [None] * len(batch.requests)
        remote: List[Tuple[int, CommandRequest]] = []

        for index, request in enumerate(batch.requests):
            spec = request.spec
            if spec is None:
                results[index] = self._error(
                    request, "unknown_command", f"未知命令: {request.command}", now_ms
                )
                continue
            if spec.target == TARGET_REMOTE:
                remote.append((index, request))
                continue
            handler = self._handlers.get(request.command)
            if handler is None:
                results[index] = self._error(
                    request, "not_configured", f"{request.command} 未配置执行器", now_ms
                )
                continue
            try:
                outcome = handler(request) or {}
                results[index] = self._ok(request, outcome, now_ms)
            except CommandError as exc:
                results[index] = self._error(request, exc.code, str(exc), now_ms)
            except Exception as exc:  # noqa: BLE001 - 单条命令失败不影响整批
                results[index] = self._error(
                    request, "failed", f"{request.command} 执行失败: {exc}", now_ms, status="failed"
                )

        online: Optional[bool] = None
        if remote:
            online = False
            try:
                if self._forward is not None:
                    online = bool(self._forward([item for _, item in remote]))
            except Exception as exc:  # noqa: BLE001
                online = False
                for index, request in remote:
                    results[index] = self._error(
                        request, "forward_failed", f"转发场景命令失败: {exc}", now_ms, status="failed"
                    )
                remote = []
            for index, request in remote:
                if online:
                    results[index] = self._ok(
                        request,
                        {"message": "已转交场景节点", "data": {"forwarded": True}},
                        now_ms,
                        status="forwarded",
                    )
                elif request.command in IDEMPOTENT_REMOTE_COMMANDS:
                    results[index] = self._ok(
                        request,
                        {"message": "场景节点未在线，已忽略（无副作用）", "data": {"forwarded": False}},
                        now_ms,
                        status="skipped",
                    )
                else:
                    results[index] = self._error(
                        request,
                        "unavailable",
                        "场景节点未在线，命令未执行",
                        now_ms,
                        status="unavailable",
                    )

        final = [item for item in results if item is not None]
        oks = [bool(item.get("ok")) for item in final]
        status = "ok" if all(oks) else ("partial" if any(oks) else "failed")
        for item in final:
            self._remember(item)
        return {
            "ok": bool(oks) and all(oks),
            "accepted": any(oks),
            "status": status,
            "request_id": batch.request_id,
            "source": batch.source,
            "text": batch.text,
            "parsed": batch.parsed,
            "commands": [item.as_dict() for item in batch.requests],
            "results": final,
            "scenario_online": online,
        }

    @staticmethod
    def _ok(
        request: CommandRequest,
        outcome: Mapping[str, Any],
        now_ms: int,
        *,
        status: str = "ok",
    ) -> Dict[str, Any]:
        data = outcome.get("data") or {}
        return {
            "request_id": request.request_id,
            "command": request.command,
            "layer": request.layer,
            "ok": True,
            "status": str(outcome.get("status") or status),
            "message": str(outcome.get("message") or "已执行"),
            "data": dict(data) if isinstance(data, Mapping) else data,
            "error": None,
            "created_at_ms": now_ms,
        }

    @staticmethod
    def _error(
        request: CommandRequest,
        code: str,
        message: str,
        now_ms: int,
        *,
        status: str = "rejected",
    ) -> Dict[str, Any]:
        return {
            "request_id": request.request_id,
            "command": request.command,
            "layer": request.layer,
            "ok": False,
            "status": status,
            "message": str(message),
            "data": {},
            "error": {"code": str(code), "message": str(message)},
            "created_at_ms": now_ms,
        }

    # -------------------------------------------------------------- history
    def _remember(self, result: Mapping[str, Any]) -> None:
        request_id = str(result.get("request_id") or "")
        if not request_id:
            return
        stored = dict(result)
        data = stored.get("data")
        if isinstance(data, Mapping) and data.get("image_base64"):
            # 抓帧只在当次响应返回 base64；历史里省略，避免 100 条命令吃光内存。
            compact = dict(data)
            compact["image_base64"] = ""
            compact["image_omitted"] = True
            stored["data"] = compact
        with self._lock:
            self._history[request_id] = stored
            self._history.move_to_end(request_id)
            while len(self._history) > self._history_size:
                self._history.popitem(last=False)

    def note_result(self, payload: Mapping[str, Any]) -> bool:
        """场景节点异步回执：按 request_id 更新状态。"""
        if not isinstance(payload, Mapping):
            return False
        request_id = str(payload.get("request_id") or "").strip()
        if not request_id:
            return False
        with self._lock:
            current = dict(self._history.get(request_id) or {"request_id": request_id})
            for key in ("ok", "status", "message", "data", "command"):
                if key in payload:
                    current[key] = payload[key]
            current["request_id"] = request_id
            current["updated_at_ms"] = int(time.time() * 1000)
            self._history[request_id] = current
            self._history.move_to_end(request_id)
            while len(self._history) > self._history_size:
                self._history.popitem(last=False)
        return True

    def get(self, request_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            item = self._history.get(str(request_id or ""))
            return dict(item) if item is not None else None

    def recent(self, limit: int = 20) -> List[Dict[str, Any]]:
        count = max(1, min(int(limit), self._history_size))
        with self._lock:
            items = list(self._history.values())[-count:]
        return [dict(item) for item in reversed(items)]


# ------------------------------------------------------------------- 目录
def catalog_payload(overrides: Optional[Mapping[str, bool]] = None) -> Dict[str, Any]:
    """两层命令目录（给 ``GET /api/command/catalog`` 和文档用）。"""
    available = dict(overrides or {})
    layers: Dict[str, List[Dict[str, Any]]] = {LAYER_ATOMIC: [], LAYER_SCENARIO: []}
    for spec in CATALOG.values():
        layers.setdefault(spec.layer, []).append(
            spec.as_dict(available=available.get(spec.command, spec.available))
        )
    return {
        "ok": True,
        "count": len(CATALOG),
        "layers": [
            {
                "layer": LAYER_ATOMIC,
                "title": "一层：原子能力",
                "commands": layers.get(LAYER_ATOMIC, []),
            },
            {
                "layer": LAYER_SCENARIO,
                "title": "二层：场景编排",
                "commands": layers.get(LAYER_SCENARIO, []),
            },
        ],
    }


def legacy_request(message: str) -> Optional[CommandRequest]:
    """旧 ``/cmd`` 协议 -> CommandRequest（网页手柄兼容层）。

    **[DEPRECATED 兼容适配层｜计划 2027-06-30 删除]**
    新入口统一走 ``/api/command``；本函数不再扩展协议，网页手柄迁移后
    与 ``EdgeServerNode.handle_command()`` 一并删除。
    """
    text = str(message or "").strip()
    if not text:
        return None
    command = ""
    args: Dict[str, Any] = {}
    source = SOURCE_WEB
    if text.startswith("raw:"):
        command = "move.raw"
        args = {"value": text[4:].strip()}
        source = SOURCE_API
    elif text.startswith("button:"):
        rest = text[7:]
        key, sep, event = rest.partition(":")
        if not sep:
            return None
        command = "move.button"
        args = {"key": key.strip().lower(), "event": event.strip().lower()}
    elif text.startswith("stick:"):
        parts = text.split(":", 3)
        if len(parts) != 4:
            return None
        command = "move.stick"
        args = {"stick": parts[1].strip(), "direct": parts[2].strip(), "step": parts[3].strip()}
    else:
        return None
    spec = CATALOG.get(command)
    if spec is None:
        return None
    try:
        coerced = coerce_args(spec, args)
    except CommandError:
        return None
    return CommandRequest(
        command=command,
        args=coerced,
        source=source,
        request_id=new_request_id("legacy"),
        text=text,
    )


__all__ = [
    "CATALOG",
    "DEFAULT_COMMAND_TOPIC",
    "DEFAULT_HISTORY_SIZE",
    "DEFAULT_RESULT_TOPIC",
    "IDEMPOTENT_REMOTE_COMMANDS",
    "LAYER_ATOMIC",
    "LAYER_SCENARIO",
    "SOURCES",
    "TARGET_LOCAL",
    "TARGET_REMOTE",
    "ArgSpec",
    "CommandBatch",
    "CommandError",
    "CommandParser",
    "CommandRequest",
    "CommandRouter",
    "CommandSpec",
    "catalog_payload",
    "coerce_args",
    "intent_from_command",
    "legacy_request",
    "new_request_id",
    "normalize_source",
    "parse_payload",
]
