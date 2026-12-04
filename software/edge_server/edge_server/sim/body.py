"""Body Control（STM32）协议级仿真模型。

它不模拟 GPIO/PWM/FreeRTOS 内部，而是模拟固件**对外可见的行为**：

- 接收 USART3 ASCII 命令（``0``/``1``…``C``/``E``/``F``/``G``/``H``/``I``/``J``）；
- 维护方向、PWM 档位、左右微调、停车/复位状态；
- 用麦克纳姆轮运动学积分位姿，生成四轮编码器速度；
- 按固件格式输出 ``$B,...`` 遥测（20 Hz，mm/s、累计里程、悬崖掩码）。

纯逻辑、不依赖 ROS/串口，可直接 pytest；PTY 适配在
:mod:`edge_server.sim.body_sim`。
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Optional, Tuple

from ..core.odometry import MecanumGeometry, WheelOdometry

# 与 body_control/src/inc/command.h 保持一致
COMMAND_STOP = "0"
COMMAND_RUN = "1"
COMMAND_BACK = "2"
COMMAND_LEFT_RUN = "3"
COMMAND_RIGHT_RUN = "4"
COMMAND_LEFT_FRONT = "5"
COMMAND_RIGHT_FRONT = "6"
COMMAND_LEFT_BACK = "7"
COMMAND_RIGHT_BACK = "8"
COMMAND_LEFT_TURN = "9"
COMMAND_RIGHT_TURN = "A"
COMMAND_TURN_OUT_L = "B"
COMMAND_TURN_OUT_R = "C"
COMMAND_TEST = "D"
COMMAND_FAST = "E"
COMMAND_SLOW = "F"
COMMAND_LEFT_MICRO = "G"
COMMAND_RIGHT_MICRO = "H"
COMMAND_DIRECT = "I"
COMMAND_RESET = "J"

MOTION_COMMANDS = {
    COMMAND_RUN,
    COMMAND_BACK,
    COMMAND_LEFT_RUN,
    COMMAND_RIGHT_RUN,
    COMMAND_LEFT_FRONT,
    COMMAND_RIGHT_FRONT,
    COMMAND_LEFT_BACK,
    COMMAND_RIGHT_BACK,
    COMMAND_LEFT_TURN,
    COMMAND_RIGHT_TURN,
    COMMAND_TURN_OUT_L,
    COMMAND_TURN_OUT_R,
}

DEFAULT_GEOMETRY = MecanumGeometry(
    wheel_radius=0.0625,
    wheelbase_x=0.20,
    track_y=0.18,
    encoder_cpr=1320.0,
    sign_fl=-1.0,
    sign_fr=1.0,
    sign_rl=-1.0,
    sign_rr=1.0,
)


@dataclass
class BodySimConfig:
    geometry: MecanumGeometry = field(default_factory=lambda: DEFAULT_GEOMETRY)
    max_linear: float = 0.35
    max_angular: float = 1.0
    inertia_sec: float = 0.25
    default_pwm: int = 9
    trim_step: float = 0.10
    min_trim: float = 0.20
    battery_full_v: float = 12.6
    battery_empty_v: float = 10.0
    # 调试悬崖：位姿 x 超过该值时 cliff_mask=3；None 表示永不触发。
    cliff_x: Optional[float] = None
    # 强制悬崖掩码（0~3）；None 表示按 cliff_x 计算。
    cliff_mask: Optional[int] = None


class BodySim:
    """STM32 Body Control 的可执行行为模型。"""

    def __init__(self, cfg: Optional[BodySimConfig] = None):
        self.cfg = cfg or BodySimConfig()
        self.odom = WheelOdometry(geometry=self.cfg.geometry)
        self.direction = COMMAND_STOP
        self.pwm = max(0, min(9, int(self.cfg.default_pwm)))
        self.left_trim = 1.0
        self.right_trim = 1.0
        self.wheel_speeds = {
            "front_left": 0.0,
            "front_right": 0.0,
            "rear_left": 0.0,
            "rear_right": 0.0,
        }
        self.target_wheel_speeds = {name: 0.0 for name in self.wheel_speeds}
        self.distance_mm = 0.0
        self.uptime_sec = 0.0
        self.sequence = 0
        self.last_event = "init"
        self._cliff_override: Optional[int] = None

    # ------------------------------------------------------------------ input
    def apply_line(self, line: str) -> bool:
        """处理一条 ASCII 命令；返回是否被识别。"""
        text = str(line or "").strip()
        if not text or text.startswith("$"):
            return False
        command = text[0].upper()
        level = None
        if len(text) >= 2 and text[1].isdigit():
            level = int(text[1])

        if command in MOTION_COMMANDS:
            if level is not None:
                self.pwm = max(0, min(9, level))
            self.direction = command
            self._update_targets()
            self.last_event = f"motion {command} pwm={self.pwm}"
            return True
        if command == COMMAND_STOP:
            self.direction = COMMAND_STOP
            self._update_targets()
            self.last_event = "stop"
            return True
        if command == COMMAND_FAST:
            self.pwm = min(9, self.pwm + 1)
            self._update_targets()
            self.last_event = f"pwm+ {self.pwm}"
            return True
        if command == COMMAND_SLOW:
            self.pwm = max(1, self.pwm - 1)
            self._update_targets()
            self.last_event = f"pwm- {self.pwm}"
            return True
        if command == COMMAND_LEFT_MICRO:
            self.left_trim = max(
                self.cfg.min_trim, self.left_trim - self.cfg.trim_step
            )
            self._update_targets()
            self.last_event = f"trim left {self.left_trim:.2f}"
            return True
        if command == COMMAND_RIGHT_MICRO:
            self.right_trim = max(
                self.cfg.min_trim, self.right_trim - self.cfg.trim_step
            )
            self._update_targets()
            self.last_event = f"trim right {self.right_trim:.2f}"
            return True
        if command == COMMAND_DIRECT:
            self.left_trim = 1.0
            self.right_trim = 1.0
            self._update_targets()
            self.last_event = "trim reset"
            return True
        if command == COMMAND_RESET:
            self.direction = COMMAND_STOP
            self.pwm = max(0, min(9, int(self.cfg.default_pwm)))
            self.left_trim = 1.0
            self.right_trim = 1.0
            self.target_wheel_speeds = {name: 0.0 for name in self.wheel_speeds}
            self._update_targets()
            self.last_event = "reset"
            return True
        if command == COMMAND_TEST:
            # 固件的 D 是测试序列；仿真只记录，不阻塞主循环。
            self.last_event = "test sequence ignored in sim"
            return True
        return False

    def set_cliff_mask(self, mask: Optional[int]) -> None:
        """设置强制悬崖掩码（0~3）或恢复自动模式（None）。"""
        if mask is None:
            self._cliff_override = None
        else:
            self._cliff_override = max(0, min(3, int(mask)))

    # ------------------------------------------------------------------ state
    @property
    def cliff_mask(self) -> int:
        if self._cliff_override is not None:
            return self._cliff_override
        if self.cfg.cliff_mask is not None:
            return max(0, min(3, int(self.cfg.cliff_mask)))
        if self.cfg.cliff_x is not None and self.odom.x > float(self.cfg.cliff_x):
            return 0x03
        return 0

    @property
    def battery_voltage(self) -> float:
        # 每 50 m 掉 1V，仅用于仿真显示。
        used = min(1.0, self.distance_mm / 50000.0)
        return (
            self.cfg.battery_full_v
            - (self.cfg.battery_full_v - self.cfg.battery_empty_v) * used
        )

    @property
    def pose(self):
        return self.odom.pose

    @property
    def twist(self) -> Tuple[float, float, float]:
        return self.odom.twist

    def snapshot(self) -> dict:
        return {
            "x": self.odom.x,
            "y": self.odom.y,
            "yaw": self.odom.yaw,
            "vx": self.odom.linear_x,
            "vy": self.odom.linear_y,
            "wz": self.odom.angular_z,
            "wheel_mm_s": self.wheel_mm_s(),
            "distance_mm": int(round(self.distance_mm)),
            "cliff_mask": self.cliff_mask,
            "battery_v": round(self.battery_voltage, 3),
            "direction": self.direction,
            "pwm": self.pwm,
            "uptime_sec": self.uptime_sec,
        }

    # ---------------------------------------------------------------- physics
    def step(self, dt: float) -> None:
        dt = max(0.0, min(float(dt), 0.5))
        if dt <= 0.0:
            return
        self.uptime_sec += dt
        tau = max(0.0, float(self.cfg.inertia_sec))
        if tau <= 1e-6:
            alpha = 1.0
        else:
            alpha = 1.0 - math.exp(-dt / tau)
        for name, target in self.target_wheel_speeds.items():
            current = self.wheel_speeds[name]
            self.wheel_speeds[name] = current + (target - current) * alpha

        self.odom.update_from_wheel_speeds(self.wheel_speeds, dt)
        mean_abs_speed = sum(abs(v) for v in self.wheel_speeds.values()) / 4.0
        self.distance_mm += mean_abs_speed * dt * 1000.0

    def telemetry_line(self) -> str:
        speeds = self.wheel_mm_s()
        self.sequence += 1
        uptime_ms = int(round(self.uptime_sec * 1000.0))
        return (
            f"$B,{self.sequence},{uptime_ms},"
            f"{speeds[0]},{speeds[1]},{speeds[2]},{speeds[3]},"
            f"{int(round(self.distance_mm))},{self.cliff_mask}\n"
        )

    def wheel_mm_s(self) -> list:
        return [
            int(round(self.wheel_speeds["front_left"] * 1000.0)),
            int(round(self.wheel_speeds["front_right"] * 1000.0)),
            int(round(self.wheel_speeds["rear_left"] * 1000.0)),
            int(round(self.wheel_speeds["rear_right"] * 1000.0)),
        ]

    # --------------------------------------------------------------- internal
    def _update_targets(self) -> None:
        vx, vy, wz = self._body_twist()
        raw = self.cfg.geometry.twist_to_wheel_speeds(vx, vy, wz)
        raw["front_left"] *= self.left_trim
        raw["rear_left"] *= self.left_trim
        raw["front_right"] *= self.right_trim
        raw["rear_right"] *= self.right_trim
        limit = 5.0  # 与 edge_server 的 MAX_WHEEL_MM_S 对应，防止异常值
        self.target_wheel_speeds = {
            name: max(-limit, min(limit, value)) for name, value in raw.items()
        }

    def _body_twist(self) -> Tuple[float, float, float]:
        level = max(0, min(9, int(self.pwm))) / 9.0
        linear = self.cfg.max_linear * level
        angular = self.cfg.max_angular * level
        command = self.direction
        if command == COMMAND_STOP:
            return 0.0, 0.0, 0.0
        if command == COMMAND_RUN:
            return linear, 0.0, 0.0
        if command == COMMAND_BACK:
            return -linear, 0.0, 0.0
        if command == COMMAND_LEFT_RUN:
            return 0.0, linear, 0.0
        if command == COMMAND_RIGHT_RUN:
            return 0.0, -linear, 0.0
        diagonal = linear / math.sqrt(2.0)
        if command == COMMAND_LEFT_FRONT:
            return diagonal, diagonal, 0.0
        if command == COMMAND_RIGHT_FRONT:
            return diagonal, -diagonal, 0.0
        if command == COMMAND_LEFT_BACK:
            return -diagonal, diagonal, 0.0
        if command == COMMAND_RIGHT_BACK:
            return -diagonal, -diagonal, 0.0
        if command == COMMAND_LEFT_TURN:
            return 0.0, 0.0, angular
        if command == COMMAND_RIGHT_TURN:
            return 0.0, 0.0, -angular
        if command == COMMAND_TURN_OUT_L:
            return 0.0, 0.0, angular * 0.7
        if command == COMMAND_TURN_OUT_R:
            return 0.0, 0.0, -angular * 0.7
        return 0.0, 0.0, 0.0
