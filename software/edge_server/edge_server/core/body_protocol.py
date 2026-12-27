"""STM32 Body Control ASCII 协议的唯一编码实现。

方向 + PWM 命令（例如 ``15`` = 前进 5 档、``95`` = 左转 5 档）此前在
``edge_control``（网页按钮/摇杆）和 ``body_drive``（ROS Twist 量化）
各自拼装；现在统一收敛到 :class:`BodyProtocol` / ``CommandCodec``，
避免两套方向/档位映射漂移。
"""

from __future__ import annotations

import math
from typing import Optional


class BodyProtocol:
    """Body Control 方向/PWM 协议编码与校验。"""

    STOP = "0"

    _BUTTON_DOWN = {
        "up": "1",
        "down": "2",
        "left": "3",
        "right": "4",
        "triangle": "E",
        "cross": "F",
        "square": "G",
        "circle": "H",
        "l1": "9",
        "r1": "A",
        "l2": "B",
        "r2": "C",
        "start": "D",
        # 实车习惯：select 键就是 stop；下发 0 而不是原来的菜单键 J。
        "select": "0",
        "stop": "0",
    }

    _STICK_DIRECTIONS = {
        "up": "1",
        "down": "2",
        "left": "3",
        "right": "4",
        "uple": "5",
        "uprt": "6",
        "dnle": "7",
        "dnrt": "8",
    }

    # ------------------------------------------------------------------ encode
    @classmethod
    def encode(
        cls,
        direction: Optional[str],
        level: Optional[int] = None,
    ) -> str:
        """把方向码与 PWM 档位编码成 STM32 ASCII 命令。"""
        code = str(direction or "").strip()
        if not code or code == cls.STOP:
            return cls.STOP
        if level is None:
            return code
        step = max(1, min(9, int(level)))
        return f"{code}{step}"

    @classmethod
    def button_command(cls, key: str, event_type: str) -> str:
        """按钮事件 -> STM32 命令；空字符串表示不发送。"""
        name = str(key or "").strip().lower()
        event = str(event_type or "").strip().lower()
        if name == "stop":
            return cls.STOP
        if event == "up":
            if name in {"triangle", "cross", "select", "start"}:
                return ""
            if name in {"square", "circle"}:
                return "I"
            return cls.STOP
        return cls._BUTTON_DOWN.get(name, "")

    @classmethod
    def stick_command(cls, stick_id: str, direct: str, step_value: str) -> str:
        """左摇杆事件 -> 方向+PWM 命令；非法输入返回空字符串。"""
        if str(stick_id or "").strip() != "left-analog":
            return ""
        step = str(step_value or "").strip()
        direction = str(direct or "").strip()
        if len(step) != 1 or not step.isdigit():
            return ""
        if direction == "stop" or step == "0":
            return cls.STOP
        prefix = cls._STICK_DIRECTIONS.get(direction)
        if not prefix:
            return ""
        return cls.encode(prefix, int(step))

    # -------------------------------------------------------------- validation
    @staticmethod
    def is_sustained_motion_command(command: str) -> bool:
        """按下后需要一直保持到松开/停止的命令。"""
        cmd = str(command or "")
        if len(cmd) == 1:
            return ("1" <= cmd <= "9") or cmd in {"A", "B", "C"}
        if len(cmd) == 2:
            return "1" <= cmd[0] <= "8" and "0" <= cmd[1] <= "9"
        return False

    @staticmethod
    def is_valid_raw_motion_command(command: str) -> bool:
        """ROS/API ``raw:`` 命令校验：方向 0-9/A-C，可选一档 PWM 0-9。"""
        cmd = str(command or "")
        if not 1 <= len(cmd) <= 2:
            return False
        first = cmd[0]
        if not (("0" <= first <= "9") or first in {"A", "B", "C"}):
            return False
        if len(cmd) == 2:
            if first == "0":
                return False
            return "0" <= cmd[1] <= "9"
        return True

    # -------------------------------------------------------------- quantization
    @staticmethod
    def quantize_level(value: float, maximum: float, max_level: int = 9) -> int:
        max_level = max(1, int(max_level))
        ratio = min(1.0, abs(float(value)) / max(1e-6, float(maximum)))
        return max(1, min(max_level, int(round(ratio * max_level))))

    @classmethod
    def translation_command(
        cls,
        vx: float,
        vy: float,
        *,
        max_linear: float,
        deadband_linear: float,
        max_level: int = 9,
    ) -> str:
        speed = math.hypot(float(vx), float(vy))
        if speed <= float(deadband_linear):
            return cls.STOP

        angle = math.degrees(math.atan2(float(vy), float(vx)))
        if -22.5 <= angle < 22.5:
            direction = "1"
        elif 22.5 <= angle < 67.5:
            direction = "5"
        elif 67.5 <= angle < 112.5:
            direction = "3"
        elif 112.5 <= angle < 157.5:
            direction = "7"
        elif angle >= 157.5 or angle < -157.5:
            direction = "2"
        elif -157.5 <= angle < -112.5:
            direction = "8"
        elif -112.5 <= angle < -67.5:
            direction = "4"
        else:
            direction = "6"
        level = cls.quantize_level(speed, max_linear, max_level)
        return cls.encode(direction, level)

    @classmethod
    def rotation_command(
        cls,
        wz: float,
        *,
        max_angular: float,
        deadband_angular: float,
        max_level: int = 9,
    ) -> str:
        if abs(float(wz)) <= float(deadband_angular):
            return cls.STOP
        direction = "9" if float(wz) > 0.0 else "A"
        level = cls.quantize_level(abs(float(wz)), max_angular, max_level)
        return cls.encode(direction, level)


# 需求中提到的 CommandCodec 命名；与 BodyProtocol 为同一实现。
CommandCodec = BodyProtocol
