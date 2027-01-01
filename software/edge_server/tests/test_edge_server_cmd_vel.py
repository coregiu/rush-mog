"""regression test: 空闲时 /cmd_vel 的零速帧不能无限转发给 STM32。"""

from __future__ import annotations

import sys
import threading
import types

import pytest
from geometry_msgs.msg import Twist

from edge_server.core.body_drive import BodyDriveConfig
from edge_server.edge_control import MotionState


def _load_edge_node_module():
    """纯 Python 环境没有编译 custom_msgs 时，给节点模块提供最小占位。"""
    try:
        import custom_msgs.msg  # noqa: F401
    except Exception:  # noqa: BLE001
        pkg = types.ModuleType("custom_msgs")
        msg = types.ModuleType("custom_msgs.msg")
        for name in ("AudioData", "NavStatus", "SafetyState"):
            setattr(msg, name, type(name, (), {}))
        sys.modules.setdefault("custom_msgs", pkg)
        sys.modules["custom_msgs.msg"] = msg
    import ros_nodes.edge_server_node as module

    return module


edge_node = _load_edge_node_module()


class FakeSerial:
    def __init__(self) -> None:
        self.writes = []

    def write(self, text: str) -> bool:
        self.writes.append(text)
        return True


def _make_node() -> tuple[object, FakeSerial]:
    node = object.__new__(edge_node.EdgeServerNode)
    serial = FakeSerial()
    node.serial = serial
    node.motion = MotionState(keepalive_ms=200, raw_lease_sec=1.0, resend_manual=False)
    node.drive_cfg = BodyDriveConfig(max_linear=0.35, max_angular=1.0)
    node.cmd_watchdog = 0.5
    node._estop = False
    node._state_lock = threading.Lock()
    node._ros_command_at = 0.0
    node._last_ros_command = ""
    node._last_command = ""
    node._last_command_at = 0.0
    node._last_ros_event_command = ""
    node._serial_connected = True
    node._record_command_event = lambda *args, **kwargs: None
    return node, serial


def _publish(node, clock, now, vx=0.0, vy=0.0, wz=0.0):
    clock["now"] = now
    twist = Twist()
    twist.linear.x = vx
    twist.linear.y = vy
    twist.angular.z = wz
    node.on_cmd_vel(twist)


def test_idle_zero_cmd_vel_is_not_forwarded(monkeypatch):
    node, serial = _make_node()
    clock = {"now": 0.0}
    monkeypatch.setattr(edge_node.time, "monotonic", lambda: clock["now"])

    for index in range(10):
        _publish(node, clock, 0.1 + index * 0.05)

    assert serial.writes == []


def test_zero_cmd_vel_stops_flooding_after_motion(monkeypatch):
    node, serial = _make_node()
    clock = {"now": 0.0}
    monkeypatch.setattr(edge_node.time, "monotonic", lambda: clock["now"])

    _publish(node, clock, 1.0, vx=0.2)
    assert serial.writes == ["15"]

    # velocity_mux 以 20 Hz 持续发布零速（空闲时一直如此），持续 3 秒。
    for index in range(60):
        _publish(node, clock, 1.05 + index * 0.05)

    assert node._ros_command_at == pytest.approx(1.0)
    stop_writes = serial.writes[1:]
    assert 1 <= len(stop_writes) <= 5
    assert set(stop_writes) == {"0"}
    # watchdog 窗口过后不再重复往 STM32 写 "0"。
    assert len(serial.writes) == len(stop_writes) + 1
