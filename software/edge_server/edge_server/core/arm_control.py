"""车载机械臂（众灵科技 3D 打印 6 自由度机械臂）纯逻辑层。

硬件拓扑：

    树莓派 Edge Server  ◄── HTTP 长连接（命令流 + 遥测 POST）──►  独立 ESP32
                                                                    │ I2C
                                                                PCA9685
                                                                    │ 6 路 PWM
                                                             j1..j5 + 夹爪舵机

机械臂由独立 ESP32 控制，不在 STM32 body_control 内；ESP32 与树莓派之间使用
HTTP 长连接通信（ESP32 主动连接 Edge Server）：

- 命令长连接：``GET /api/arm/stream`` 返回逐行 NDJSON，Edge 把已通过互锁校验的
  机械臂帧（``Q/R/S/T/U/W<j>,<angle>``）实时推给 ESP32；
- 遥测回传：ESP32 通过 HTTP keep-alive ``POST /api/arm/telemetry`` 上报
  ``ready/busy/relaxed/angles`` 等 JSON 状态；
- 手动/ROS 控制仍统一走 Edge 的 ``arm.*`` 命令。

本模块不依赖 ROS / 串口 / HTTP，集中实现：

- ESP32 机械臂 ASCII 帧编码（``Q``/``R``/``S``/``T``/``U``/``W<servo>,<angle>``）；
- ESP32 机械臂遥测 JSON 的解析与快照；
- 与 Center/VLA 对齐的关节空间换算：j1..j5 用弧度（0 rad 对应舵机 90°），
  gripper 用 0=闭合、1=张开；
- **机械臂与底盘互锁**：小车行驶/车轮未停稳时禁止操作机械臂；机械臂动作
  未 settle 或已卸力时禁止底盘行驶。
"""

from __future__ import annotations

import json
import math
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

ARM_JOINT_NAMES: Tuple[str, ...] = ("j1", "j2", "j3", "j4", "j5", "gripper")
ARM_SERVO_CHANNELS: Tuple[int, ...] = (0, 3, 4, 7, 8, 11)
ARM_MODEL = "众灵科技 3D 打印机械臂（6 自由度 · ESP32 + PCA9685）"

# 与 software/arm_esp32/include/config.h 默认值保持一致。
_DEFAULT_JOINTS: Dict[str, Dict[str, Any]] = {
    "j1": {"servo": 1, "min_deg": 0.0, "max_deg": 180.0, "init_deg": 90.0, "center_deg": 90.0},
    "j2": {"servo": 2, "min_deg": 20.0, "max_deg": 160.0, "init_deg": 90.0, "center_deg": 90.0},
    "j3": {"servo": 3, "min_deg": 0.0, "max_deg": 180.0, "init_deg": 90.0, "center_deg": 90.0},
    "j4": {"servo": 4, "min_deg": 0.0, "max_deg": 180.0, "init_deg": 90.0, "center_deg": 90.0},
    "j5": {"servo": 5, "min_deg": 0.0, "max_deg": 180.0, "init_deg": 90.0, "center_deg": 90.0},
    "gripper": {"servo": 6, "min_deg": 120.0, "max_deg": 179.0, "init_deg": 179.0, "center_deg": 90.0},
}
_DEFAULT_INIT_ANGLES: Tuple[int, ...] = (90, 90, 90, 90, 90, 179)


def _clamp(value: float, lower: float, upper: float) -> float:
    return lower if value < lower else upper if value > upper else value


def _flag(value: Any, field_name: str, default: Optional[bool] = None) -> bool:
    if value is None and default is not None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)) and value in (0, 1):
        return bool(value)
    raise ValueError(f"invalid flag {field_name}")


def _non_negative_int(value: Any, field_name: str) -> int:
    if isinstance(value, bool) or value is None:
        raise ValueError(f"invalid int {field_name}")
    number = int(value)
    if number < 0:
        raise ValueError(f"negative int {field_name}")
    return number


@dataclass(frozen=True)
class ArmJointConfig:
    """单个机械臂关节/夹爪的配置（角度均为舵机度 0~180）。"""

    name: str
    servo: int
    min_deg: float
    max_deg: float
    init_deg: float
    center_deg: float = 90.0


@dataclass
class ArmConfig:
    """机械臂配置；可由 ``robot.yaml`` 的 ``arm`` 段覆盖。"""

    enabled: bool = True
    model: str = ARM_MODEL
    settle_sec: float = 0.8
    telemetry_timeout_sec: float = 2.0
    motion_speed_threshold_mm_s: float = 20.0
    stream_heartbeat_sec: float = 2.0
    telemetry_interval_ms: int = 200
    gripper_open_deg: float = 120.0
    gripper_close_deg: float = 179.0
    joints: Dict[str, ArmJointConfig] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if not self.joints:
            self.joints = {
                name: ArmJointConfig(name=name, **{k: v for k, v in values.items()})
                for name, values in _DEFAULT_JOINTS.items()
            }

    @classmethod
    def from_mapping(cls, raw: Optional[Mapping[str, Any]]) -> "ArmConfig":
        cfg = dict(raw or {})
        joints_raw = cfg.get("joints")
        if not isinstance(joints_raw, Mapping):
            joints_raw = {}
        gripper_raw = cfg.get("gripper")
        if not isinstance(gripper_raw, Mapping):
            gripper_raw = {}

        joints: Dict[str, ArmJointConfig] = {}
        for name in ARM_JOINT_NAMES:
            defaults = _DEFAULT_JOINTS[name]
            item = joints_raw.get(name)
            if not isinstance(item, Mapping):
                item = {}
            servo = int(item.get("servo", defaults["servo"]))
            if servo < 1 or servo > 6:
                servo = int(defaults["servo"])
            min_deg = float(item.get("min_deg", defaults["min_deg"]))
            max_deg = float(item.get("max_deg", defaults["max_deg"]))
            if max_deg < min_deg:
                min_deg, max_deg = max_deg, min_deg
            min_deg = _clamp(min_deg, 0.0, 180.0)
            max_deg = _clamp(max_deg, 0.0, 180.0)
            if max_deg < min_deg:
                min_deg, max_deg = max_deg, min_deg
            init_deg = _clamp(float(item.get("init_deg", defaults["init_deg"])), min_deg, max_deg)
            center_deg = float(item.get("center_deg", defaults["center_deg"]))
            joints[name] = ArmJointConfig(
                name=name,
                servo=servo,
                min_deg=min_deg,
                max_deg=max_deg,
                init_deg=init_deg,
                center_deg=center_deg,
            )

        gripper = joints["gripper"]
        open_deg = _clamp(
            float(gripper_raw.get("open_deg", gripper.min_deg)), gripper.min_deg, gripper.max_deg
        )
        close_deg = _clamp(
            float(gripper_raw.get("close_deg", gripper.max_deg)), gripper.min_deg, gripper.max_deg
        )
        if abs(close_deg - open_deg) < 1e-6:
            close_deg = gripper.max_deg
            open_deg = gripper.min_deg

        return cls(
            enabled=bool(cfg.get("enabled", True)),
            model=str(cfg.get("model") or ARM_MODEL),
            settle_sec=max(0.05, float(cfg.get("settle_sec", 0.8))),
            telemetry_timeout_sec=max(0.2, float(cfg.get("telemetry_timeout_sec", 2.0))),
            motion_speed_threshold_mm_s=max(0.0, float(cfg.get("motion_speed_threshold_mm_s", 20.0))),
            stream_heartbeat_sec=max(0.5, float(cfg.get("stream_heartbeat_sec", 2.0))),
            telemetry_interval_ms=max(50, int(cfg.get("telemetry_interval_ms", 200))),
            gripper_open_deg=open_deg,
            gripper_close_deg=close_deg,
            joints=joints,
        )

    @property
    def joint_names(self) -> List[str]:
        return [name for name in ARM_JOINT_NAMES if name in self.joints]

    def clamp_angle(self, name: str, angle_deg: float) -> int:
        joint = self.joints[name]
        return int(round(_clamp(float(angle_deg), joint.min_deg, joint.max_deg)))

    def gripper_angle(self, action: str) -> int:
        if str(action).strip().lower() == "close":
            return self.clamp_angle("gripper", self.gripper_close_deg)
        return self.clamp_angle("gripper", self.gripper_open_deg)

    def joint_value_to_angle(self, name: str, value: float) -> int:
        """ROS/Center 关节值 -> 舵机角度：j1..j5 为弧度，gripper 为 0(合)~1(开)。"""
        joint = self.joints[name]
        number = float(value)
        if not math.isfinite(number):
            number = joint.init_deg
        if name == "gripper":
            ratio = _clamp(number, 0.0, 1.0)
            angle = self.gripper_close_deg + ratio * (self.gripper_open_deg - self.gripper_close_deg)
        else:
            angle = joint.center_deg + math.degrees(number)
        return self.clamp_angle(name, angle)

    def angle_to_joint_value(self, name: str, angle_deg: float) -> float:
        """舵机角度 -> ROS/Center 关节值（与 :meth:`joint_value_to_angle` 互逆）。"""
        joint = self.joints[name]
        if name == "gripper":
            span = self.gripper_close_deg - self.gripper_open_deg
            if abs(span) < 1e-6:
                return 0.0
            return _clamp((self.gripper_close_deg - float(angle_deg)) / span, 0.0, 1.0)
        return round(math.radians(float(angle_deg) - joint.center_deg), 6)

    def joint_limits_deg(self) -> Dict[str, List[float]]:
        return {
            name: [self.joints[name].min_deg, self.joints[name].max_deg]
            for name in self.joint_names
        }


class ArmProtocol:
    """机械臂 ASCII 帧协议（Edge -> ESP32 命令流，与 arm_esp32 固件对应）。"""

    HOME = "Q"
    RELAX = "R"
    HOLD = "S"
    GRIPPER_OPEN = "T"
    GRIPPER_CLOSE = "U"

    @staticmethod
    def joint_command(servo: int, angle_deg: int) -> str:
        return f"W{int(servo)},{int(angle_deg)}"

    @staticmethod
    def gripper_command(action: str) -> str:
        return ArmProtocol.GRIPPER_CLOSE if str(action).strip().lower() == "close" else ArmProtocol.GRIPPER_OPEN


@dataclass
class ArmTelemetry:
    """ESP32 上报的机械臂状态。"""

    valid: bool = False
    seq: int = 0
    uptime_ms: int = 0
    ready: bool = False
    busy: bool = False
    relaxed: bool = False
    angles: Tuple[int, ...] = field(default_factory=lambda: _DEFAULT_INIT_ANGLES)
    rejected: int = 0
    firmware: str = ""
    received_at: float = 0.0

    def to_dict(self, now: Optional[float] = None) -> Dict[str, Any]:
        moment = time.monotonic() if now is None else float(now)
        age_ms = (
            int(max(0.0, moment - self.received_at) * 1000.0)
            if self.valid and self.received_at > 0.0
            else -1
        )
        return {
            "valid": bool(self.valid),
            "stale": (not self.valid) or age_ms > 2000,
            "source": "esp32",
            "seq": int(self.seq),
            "uptime_ms": int(self.uptime_ms),
            "age_ms": age_ms,
            "ready": bool(self.ready),
            "busy": bool(self.busy),
            "relaxed": bool(self.relaxed),
            "rejected": int(self.rejected),
            "firmware": str(self.firmware),
            "angles": [int(value) for value in self.angles],
        }


def parse_arm_telemetry(
    payload: Any,
    now: Optional[float] = None,
) -> Optional[ArmTelemetry]:
    """解析 ESP32 的 ``POST /api/arm/telemetry`` JSON；格式错误返回 None。"""
    data = payload
    if isinstance(data, (bytes, bytearray)):
        try:
            data = json.loads(bytes(data).decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return None
    elif isinstance(data, str):
        try:
            data = json.loads(data)
        except ValueError:
            return None
    if not isinstance(data, Mapping):
        return None
    raw_angles = data.get("angles")
    if not isinstance(raw_angles, (list, tuple)) or len(raw_angles) != len(ARM_JOINT_NAMES):
        return None
    angles: List[int] = []
    for raw in raw_angles:
        if isinstance(raw, bool) or not isinstance(raw, (int, float)):
            return None
        value = int(round(float(raw)))
        if value < 0 or value > 180:
            return None
        angles.append(value)
    try:
        seq = _non_negative_int(data.get("seq", 0), "seq")
        uptime_ms = _non_negative_int(data.get("uptime_ms", 0), "uptime_ms")
        ready = _flag(data.get("ready"), "ready", default=False)
        busy = _flag(data.get("busy", False), "busy", default=False)
        relaxed = _flag(data.get("relaxed", False), "relaxed", default=False)
        rejected = _non_negative_int(data.get("rejected", 0), "rejected")
    except (TypeError, ValueError):
        return None
    firmware = str(data.get("firmware") or data.get("fw") or "")[:48]
    return ArmTelemetry(
        valid=True,
        seq=seq,
        uptime_ms=uptime_ms,
        ready=ready,
        busy=busy,
        relaxed=relaxed,
        angles=tuple(angles),
        rejected=rejected,
        firmware=firmware,
        received_at=time.monotonic() if now is None else float(now),
    )


class ArmController:
    """机械臂状态机 + 互锁判定（线程安全，可在 pytest 中直接使用）。"""

    def __init__(self, cfg: Optional[ArmConfig | Mapping[str, Any]] = None) -> None:
        self.cfg = cfg if isinstance(cfg, ArmConfig) else ArmConfig.from_mapping(cfg or {})
        self._lock = threading.RLock()
        self._telemetry = ArmTelemetry(angles=_DEFAULT_INIT_ANGLES)
        self._telemetry_at = 0.0
        self._last_cmd_at = 0.0
        self._last_cmd = ""
        self._last_reject = ""

    # ------------------------------------------------------------- telemetry
    def on_telemetry(self, telemetry: Optional[ArmTelemetry], now: Optional[float] = None) -> None:
        if telemetry is None or not telemetry.valid:
            return
        moment = time.monotonic() if now is None else float(now)
        with self._lock:
            self._telemetry = telemetry
            if telemetry.received_at <= 0.0:
                telemetry.received_at = moment
            self._telemetry_at = moment

    def update_from_payload(self, payload: Any, now: Optional[float] = None) -> Optional[ArmTelemetry]:
        telemetry = parse_arm_telemetry(payload, now=now)
        if telemetry is not None:
            self.on_telemetry(telemetry, now=now)
        return telemetry

    def _fresh_locked(self, now: float) -> bool:
        return bool(
            self._telemetry.valid
            and self._telemetry_at > 0.0
            and (now - self._telemetry_at) <= self.cfg.telemetry_timeout_sec
        )

    def telemetry_fresh(self, now: Optional[float] = None) -> bool:
        moment = time.monotonic() if now is None else float(now)
        with self._lock:
            return self._fresh_locked(moment)

    def is_online(self, now: Optional[float] = None) -> bool:
        moment = time.monotonic() if now is None else float(now)
        with self._lock:
            return bool(self._fresh_locked(moment) and self._telemetry.ready)

    def telemetry(self) -> ArmTelemetry:
        with self._lock:
            return self._telemetry

    # ------------------------------------------------------------- commands
    def note_command(self, command: str, now: Optional[float] = None) -> None:
        moment = time.monotonic() if now is None else float(now)
        with self._lock:
            self._last_cmd_at = moment
            self._last_cmd = str(command or "")
            self._last_reject = ""

    def note_reject(self, reason: str) -> None:
        with self._lock:
            self._last_reject = str(reason or "")

    def encode_joint(self, name: str, angle_deg: float) -> Tuple[str, int]:
        if name not in self.cfg.joints:
            raise KeyError(name)
        angle = self.cfg.clamp_angle(name, angle_deg)
        servo = self.cfg.joints[name].servo
        return ArmProtocol.joint_command(servo, angle), angle

    def encode_gripper(self, action: str) -> Tuple[str, int]:
        # 用显式 W6,<angle> 下发，确保 YAML 的 open_deg/close_deg 与固件默认值
        # 不一致时仍按 Edge 配置执行；固件同时保留 T/U 便于串口调试。
        angle = self.cfg.gripper_angle(action)
        return ArmProtocol.joint_command(self.cfg.joints["gripper"].servo, angle), angle

    def encode_joint_from_joint_value(self, name: str, value: float) -> Tuple[str, int]:
        angle = self.cfg.joint_value_to_angle(name, value)
        servo = self.cfg.joints[name].servo
        return ArmProtocol.joint_command(servo, angle), angle

    # -------------------------------------------------------------- interlock
    def _relaxed_locked(self, now: float) -> bool:
        return bool(self._fresh_locked(now) and self._telemetry.relaxed)

    def _busy_locked(self, now: float) -> bool:
        tele_busy = bool(self._fresh_locked(now) and self._telemetry.busy)
        local_busy = bool(
            self._last_cmd_at > 0.0
            and (now - self._last_cmd_at) < self.cfg.settle_sec
        )
        return tele_busy or local_busy

    def arm_busy(self, now: Optional[float] = None) -> bool:
        moment = time.monotonic() if now is None else float(now)
        with self._lock:
            return self._busy_locked(moment)

    def arm_relaxed(self, now: Optional[float] = None) -> bool:
        moment = time.monotonic() if now is None else float(now)
        with self._lock:
            return self._relaxed_locked(moment)

    def drive_block_reason(self, now: Optional[float] = None) -> str:
        """底盘行驶是否因机械臂状态被锁定。"""
        if not self.cfg.enabled:
            return ""
        moment = time.monotonic() if now is None else float(now)
        with self._lock:
            if self._relaxed_locked(moment):
                return "机械臂已卸力，请先回零/保持或调整关节重新上力"
            if self._busy_locked(moment):
                return "机械臂动作中，请等待机械臂停止后再行驶"
        return ""

    def arm_block_reason(
        self,
        now: Optional[float] = None,
        *,
        motion_active: bool = False,
        wheel_mm_s: Sequence[float] = (),
        estop: bool = False,
        transport_connected: bool = False,
    ) -> str:
        """机械臂操作是否被拒绝；返回空字符串表示允许。"""
        if not self.cfg.enabled:
            return "机械臂未启用"
        if estop:
            return "急停中，禁止操作机械臂"
        if not transport_connected:
            return "ESP32 机械臂控制器未连接（HTTP 长连接未建立）"
        moment = time.monotonic() if now is None else float(now)
        with self._lock:
            if not self._fresh_locked(moment):
                return "等待 ESP32 机械臂遥测（POST /api/arm/telemetry）"
            if not self._telemetry.ready:
                return "ESP32 机械臂未就绪（PCA9685 未检测到或舵机驱动初始化失败）"
            if motion_active:
                return "小车行驶中，禁止操作机械臂"
        speeds = [abs(float(value)) for value in (wheel_mm_s or ()) if value is not None]
        max_speed = max(speeds) if speeds else 0.0
        if max_speed > self.cfg.motion_speed_threshold_mm_s:
            return f"车轮仍在转动（{max_speed:.0f} mm/s），停稳后再操作机械臂"
        return ""

    def snapshot(
        self,
        now: Optional[float] = None,
        *,
        motion_active: bool = False,
        wheel_mm_s: Sequence[float] = (),
        estop: bool = False,
        transport_connected: bool = False,
    ) -> Dict[str, Any]:
        moment = time.monotonic() if now is None else float(now)
        with self._lock:
            telemetry = self._telemetry
            telemetry_at = self._telemetry_at
            fresh = self._fresh_locked(moment)
            tele_valid = bool(telemetry.valid)
            age_ms = (
                int(max(0.0, moment - telemetry_at) * 1000.0)
                if tele_valid and telemetry_at > 0.0
                else -1
            )
            stale = (not tele_valid) or age_ms > int(self.cfg.telemetry_timeout_sec * 1000.0)
            hw_ready = bool(telemetry.ready)
            online = bool(fresh and hw_ready)
            busy = self._busy_locked(moment)
            relaxed = self._relaxed_locked(moment)
            last_cmd = self._last_cmd
            last_cmd_at = self._last_cmd_at
            last_reject = self._last_reject
            rejected = telemetry.rejected
            firmware = telemetry.firmware

        servo_angles: Dict[str, int] = {}
        joint_positions: Dict[str, float] = {}
        for name in self.cfg.joint_names:
            joint = self.cfg.joints[name]
            index = max(0, min(len(telemetry.angles) - 1, joint.servo - 1))
            angle = int(telemetry.angles[index])
            servo_angles[name] = angle
            joint_positions[name] = self.cfg.angle_to_joint_value(name, angle)

        arm_reason = self.arm_block_reason(
            moment,
            motion_active=motion_active,
            wheel_mm_s=wheel_mm_s,
            estop=estop,
            transport_connected=transport_connected,
        )
        drive_reason = self.drive_block_reason(moment)
        speeds = [abs(float(value)) for value in (wheel_mm_s or ()) if value is not None]
        max_speed = max(speeds) if speeds else 0.0
        return {
            "enabled": bool(self.cfg.enabled),
            "model": self.cfg.model,
            "controller": "esp32",
            "transport": "http_stream",
            "transport_connected": bool(transport_connected),
            "joint_names": list(self.cfg.joint_names),
            "servo_channels": list(ARM_SERVO_CHANNELS),
            "joint_limits_deg": self.cfg.joint_limits_deg(),
            "joint_center_deg": {name: self.cfg.joints[name].center_deg for name in self.cfg.joint_names},
            "valid": bool(tele_valid and fresh),
            "stale": bool(stale),
            "age_ms": age_ms,
            "source": "esp32",
            "ready": bool(fresh and hw_ready),
            "hw_ready": bool(hw_ready),
            "online": online,
            "busy": bool(busy),
            "relaxed": bool(relaxed),
            "rejected": int(rejected),
            "firmware": str(firmware),
            "servo_angles": servo_angles,
            "joint_positions": joint_positions,
            "gripper": {
                "open_deg": self.cfg.gripper_open_deg,
                "close_deg": self.cfg.gripper_close_deg,
            },
            "interlock": {
                "motion_active": bool(motion_active),
                "wheel_speed_mm_s": round(max_speed, 1),
                "wheels_moving": max_speed > self.cfg.motion_speed_threshold_mm_s,
                "estop": bool(estop),
                "transport_connected": bool(transport_connected),
                "arm_operable": arm_reason == "",
                "arm_block_reason": arm_reason,
                "drive_blocked": drive_reason != "",
                "drive_block_reason": drive_reason,
            },
            "last_command": last_cmd,
            "last_command_age_ms": (
                int(max(0.0, moment - last_cmd_at) * 1000.0) if last_cmd_at > 0.0 else -1
            ),
            "last_reject": last_reject,
        }


__all__ = [
    "ARM_JOINT_NAMES",
    "ARM_MODEL",
    "ARM_SERVO_CHANNELS",
    "ArmConfig",
    "ArmController",
    "ArmJointConfig",
    "ArmProtocol",
    "ArmTelemetry",
    "parse_arm_telemetry",
]
