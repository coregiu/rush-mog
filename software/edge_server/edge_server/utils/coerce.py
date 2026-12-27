"""配置/请求参数统一转换工具。

集中维护 ``int_or`` / ``num`` / ``flag`` / ``as_bool`` / ``clamp_*``，
避免各节点、HTTP 层和视觉服务各自复制一套解析逻辑。
"""

from __future__ import annotations

from typing import Any, Mapping


def int_or(value: Any, default: int) -> int:
    """宽松整数解析：失败返回 ``default``。"""
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return default


def num(cfg: Mapping[str, Any], key: str, default: float) -> float:
    """读取浮点配置：缺失/非法返回 ``default``。"""
    try:
        return float(cfg.get(key, default))
    except (TypeError, ValueError):
        return float(default)


def flag(cfg: Mapping[str, Any], key: str, default: bool) -> bool:
    """读取布尔配置：兼容 bool / 1/true/yes/on 字符串。"""
    value = cfg.get(key, default)
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in {"1", "true", "yes", "on"}


def as_bool(value: Any, *, strict: bool = False) -> bool:
    """解析布尔值；``strict=True`` 时未知值抛 ``ValueError``。"""
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    text = str(value or "").strip().lower()
    if text in {"1", "true", "on", "yes", "y", "enabled"}:
        return True
    if text in {"0", "false", "off", "no", "n", ""}:
        return False
    if strict:
        raise ValueError(f"无法解析布尔值: {value!r}")
    return False


def clamp_float(
    value: Any, default: float, low: float, high: float, name: str
) -> float:
    """浮点参数解析并夹到 [low, high]。"""
    if value is None or str(value).strip() == "":
        return float(default)
    try:
        number = float(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{name} 必须是数字") from exc
    return max(low, min(high, number))


def clamp_int(
    value: Any, default: int, low: int, high: int, name: str
) -> int:
    """整数参数解析并夹到 [low, high]。"""
    if value is None or str(value).strip() == "":
        return int(default)
    try:
        number = int(float(value))
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{name} 必须是整数") from exc
    return max(low, min(high, number))
