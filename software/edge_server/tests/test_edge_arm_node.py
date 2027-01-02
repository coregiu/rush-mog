"""edge_server_node 机械臂命令/互锁/ESP32 HTTP 长连接回归测试。"""

from __future__ import annotations

import json
import sys
import threading
import types
from collections import deque

import pytest

from edge_server.core.arm_control import ArmController
from edge_server.core.body_drive import BodyDriveConfig
from edge_server.core.command import CommandError, CommandRequest
from edge_server.edge_control import BodyTelemetry, MotionState


def _load_edge_node_module():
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


def telemetry_payload(seq=1, ready=True, busy=False, relaxed=False,
                      angles=(90, 90, 90, 90, 90, 179)):
    return {
        "seq": seq,
        "uptime_ms": 1000,
        "ready": ready,
        "busy": busy,
        "relaxed": relaxed,
        "angles": list(angles),
        "rejected": 0,
        "firmware": "arm_esp32-1.0.0",
    }


def make_node(clock):
    node = object.__new__(edge_node.EdgeServerNode)
    node.serial = FakeSerial()
    node.motion = MotionState(keepalive_ms=200, raw_lease_sec=1.0)
    node.drive_cfg = BodyDriveConfig(max_linear=0.35, max_angular=1.0)
    node.cmd_watchdog = 0.5
    node._estop = False
    node._state_lock = threading.Lock()
    node._arm_lock = threading.RLock()
    node.arm = ArmController()
    node._arm_targets = {}
    node._arm_warn_at = 0.0
    node._serial_connected = True
    node.telemetry = BodyTelemetry(valid=True, wheel_mm_s=[0, 0, 0, 0])
    node._telemetry_mono = clock["now"]
    node._last_command = ""
    node._last_command_at = 0.0
    node._ros_command_at = 0.0
    node._last_ros_command = ""
    node._last_ros_event_command = ""
    node._record_event = lambda *args, **kwargs: None
    node._record_command_event = lambda *args, **kwargs: None
    node.get_logger = lambda: types.SimpleNamespace(
        warn=lambda *args, **kwargs: None,
        info=lambda *args, **kwargs: None,
        debug=lambda *args, **kwargs: None,
        error=lambda *args, **kwargs: None,
    )
    node._arm_stream_cond = threading.Condition(threading.RLock())
    node._arm_stream_client = None
    node._arm_stream_queue = deque()
    node._arm_stream_seq = 0
    node._arm_stream_last_send = 0.0
    node._arm_stream_connected_at = 0.0
    node._arm_stream_heartbeat_sec = 2.0
    node._arm_last_ready = None
    token, hello = node.arm_stream_open("127.0.0.1")
    node._test_token = token
    assert hello["type"] == "hello"
    return node


def feed_telemetry(node, clock, payload):
    clock["now"] += 0.05
    node._telemetry_mono = clock["now"]
    node.arm_on_telemetry(payload)


def poll_commands(node, token=None):
    lines = node.arm_stream_poll(token or node._test_token, timeout=0.01)
    assert lines is not None
    return [json.loads(line) for line in lines if '"type": "cmd"' in line or '"type":"cmd"' in line]


def test_arm_command_requires_stopped_vehicle_and_stream(monkeypatch):
    clock = {"now": 10.0}
    monkeypatch.setattr(edge_node.time, "monotonic", lambda: clock["now"])
    node = make_node(clock)
    feed_telemetry(node, clock, telemetry_payload(seq=1))
    now = clock["now"]

    # 小车有持续运动命令时拒绝机械臂操作
    node.motion.apply_manual("1", now, source="web")
    request = CommandRequest("arm.home", {}, source="api", request_id="r1")
    with pytest.raises(CommandError) as exc:
        node._command_arm(request)
    assert exc.value.code == "arm_interlock"
    assert "行驶" in str(exc.value)
    assert node.serial.writes == []

    # 小车车轮仍在转（遥测轮速）也拒绝
    node.motion.clear(now)
    node.telemetry = BodyTelemetry(valid=True, wheel_mm_s=[80, 0, 0, 0])
    node._telemetry_mono = now
    with pytest.raises(CommandError) as exc:
        node._command_arm(request)
    assert "车轮" in str(exc.value)

    # 停稳后放行：命令进入 ESP32 HTTP 长连接队列（不再走 STM32 串口）
    node.telemetry = BodyTelemetry(valid=True, wheel_mm_s=[0, 0, 0, 0])
    node._telemetry_mono = now
    result = node._command_arm(request)
    assert result["data"]["arm_commands"] == ["Q"]
    assert node.serial.writes == []
    commands = poll_commands(node)
    assert [item["cmd"] for item in commands] == ["Q"]

    # 长连接断开后拒绝操作
    node.arm_stream_close(node._test_token)
    with pytest.raises(CommandError) as exc:
        node._command_arm(request)
    assert exc.value.code == "arm_unavailable"
    assert "长连接" in str(exc.value)


def test_arm_commands_and_telemetry_snapshot(monkeypatch):
    clock = {"now": 20.0}
    monkeypatch.setattr(edge_node.time, "monotonic", lambda: clock["now"])
    node = make_node(clock)
    feed_telemetry(node, clock, telemetry_payload(seq=1))

    result = node._command_arm(
        CommandRequest("arm.joint", {"joint": "j2", "angle": 140}, source="api")
    )
    assert result["data"]["arm_commands"] == ["W2,140"]
    assert node._arm_targets["j2"] == 140
    assert [item["cmd"] for item in poll_commands(node)] == ["W2,140"]

    result = node._command_arm(
        CommandRequest("arm.gripper", {"action": "open"}, source="api")
    )
    assert result["data"]["arm_commands"] == ["W6,120"]
    assert [item["cmd"] for item in poll_commands(node)] == ["W6,120"]

    result = node._command_arm(CommandRequest("arm.pose", {"j1": 45, "j3": 100}, source="api"))
    assert result["data"]["arm_commands"] == ["W1,45", "W3,100"]
    assert [item["cmd"] for item in poll_commands(node)] == ["W1,45", "W3,100"]

    result = node._command_arm(CommandRequest("arm.relax", {}, source="api"))
    assert result["data"]["arm_commands"] == ["R"]
    assert node._arm_targets == {}

    status = node._command_arm(CommandRequest("arm.status", {}, source="api"))
    snap = status["data"]
    assert snap["online"] is True
    assert snap["ready"] is True
    assert snap["transport_connected"] is True
    assert snap["servo_angles"]["j1"] == 90
    assert snap["interlock"]["arm_operable"] is True

    # 非法遥测被拒绝
    with pytest.raises(ValueError):
        node.arm_on_telemetry({"ready": True, "angles": [1, 2, 3]})


def test_drive_blocked_while_arm_busy_and_relaxed(monkeypatch):
    clock = {"now": 30.0}
    monkeypatch.setattr(edge_node.time, "monotonic", lambda: clock["now"])
    node = make_node(clock)
    feed_telemetry(node, clock, telemetry_payload(seq=1, ready=True, busy=False))

    node._command_arm(CommandRequest("arm.joint", {"joint": "j1", "angle": 120}, source="api"))
    move = CommandRequest("move.forward", {"level": 0, "duration_ms": 0}, source="api")
    with pytest.raises(CommandError) as exc:
        node._command_move(move)
    assert exc.value.code == "arm_interlock"
    assert "动作中" in str(exc.value)

    # 超过 settle 时间且遥测 busy=false 后恢复
    clock["now"] += 2.0
    feed_telemetry(node, clock, telemetry_payload(seq=2, busy=False, relaxed=True))
    with pytest.raises(CommandError) as exc:
        node._command_move(move)
    assert "卸力" in str(exc.value)

    feed_telemetry(node, clock, telemetry_payload(seq=3, busy=False, relaxed=False))
    assert node._arm_drive_block_reason_locked(clock["now"]) == ""


def test_arm_trajectory_requires_stopped_base_and_enqueues(monkeypatch):
    clock = {"now": 40.0}
    monkeypatch.setattr(edge_node.time, "monotonic", lambda: clock["now"])
    node = make_node(clock)
    feed_telemetry(node, clock, telemetry_payload(seq=1))

    from trajectory_msgs.msg import JointTrajectory, JointTrajectoryPoint

    traj = JointTrajectory()
    traj.joint_names = ["j1", "gripper"]
    point = JointTrajectoryPoint()
    point.positions = [0.0, 1.0]
    traj.points.append(point)

    node.motion.apply_manual("1", clock["now"], source="web")
    node.on_arm_trajectory(traj)
    assert node._arm_stream_queue == deque()

    node.motion.clear(clock["now"])
    node.telemetry = BodyTelemetry(valid=True, wheel_mm_s=[0, 0, 0, 0])
    node._telemetry_mono = clock["now"]
    node.on_arm_trajectory(traj)
    assert [item["cmd"] for item in poll_commands(node)] == ["W1,90", "W6,120"]

    # 重复同一轨迹不重复入队
    node.on_arm_trajectory(traj)
    assert node._arm_stream_queue == deque()


def test_arm_stream_heartbeat_and_replace(monkeypatch):
    clock = {"now": 50.0}
    monkeypatch.setattr(edge_node.time, "monotonic", lambda: clock["now"])
    node = make_node(clock)
    token = node._test_token

    # 没有命令时按心跳间隔输出 ping（用已推进的 last_send 避免真实等待）
    node._arm_stream_last_send = 47.0
    lines = node.arm_stream_poll(token, timeout=0.01)
    assert lines and json.loads(lines[0])["type"] == "ping"

    # 新连接替换旧连接：旧 token 立即失效
    new_token, hello = node.arm_stream_open("127.0.0.1")
    assert hello["type"] == "hello"
    assert node.arm_stream_poll(token, timeout=0.01) is None
    assert node.arm_stream_connected() is True
    node.arm_stream_close(new_token)
    assert node.arm_stream_connected() is False
