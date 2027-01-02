"""车载机械臂纯逻辑测试：HTTP 遥测解析、关节换算、互锁与快照。"""

import math

from edge_server.core.arm_control import (
    ARM_JOINT_NAMES,
    ArmConfig,
    ArmController,
    ArmProtocol,
    parse_arm_telemetry,
)


def telemetry_payload(seq=1, ready=True, busy=False, relaxed=False,
                      angles=(90, 90, 90, 90, 90, 179), **extra):
    payload = {
        "seq": seq,
        "uptime_ms": 1000,
        "ready": ready,
        "busy": busy,
        "relaxed": relaxed,
        "angles": list(angles),
        "rejected": 0,
        "firmware": "arm_esp32-1.1.0-bus",
    }
    payload.update(extra)
    return payload


def test_parse_arm_telemetry_valid_and_invalid():
    telemetry = parse_arm_telemetry(
        telemetry_payload(
            seq=7, ready=True, busy=True, angles=(10, 20, 30, 40, 50, 60)
        ),
        now=10.0,
    )
    assert telemetry is not None
    assert telemetry.valid is True
    assert telemetry.seq == 7
    assert telemetry.ready is True
    assert telemetry.busy is True
    assert telemetry.relaxed is False
    assert telemetry.angles == (10, 20, 30, 40, 50, 60)
    assert telemetry.firmware == "arm_esp32-1.1.0-bus"

    # 也接受 JSON 字符串/字节
    import json
    assert parse_arm_telemetry(json.dumps(telemetry_payload())) is not None
    assert parse_arm_telemetry(json.dumps(telemetry_payload()).encode()) is not None

    bad_payloads = [
        None,
        [],
        {},
        telemetry_payload(angles=(90, 90, 90, 90, 90)),          # 少一个关节
        telemetry_payload(seq=-1),
        telemetry_payload(ready="yes"),
        telemetry_payload(angles=(90, 90, 90, 90, 90, 181)),
        telemetry_payload(angles=(90, 90, 90, 90, 90, "x")),
    ]
    for bad in bad_payloads:
        assert parse_arm_telemetry(bad) is None, bad
    assert parse_arm_telemetry("{bad json") is None


def test_joint_space_conversion_matches_center_convention():
    cfg = ArmConfig()
    assert cfg.joint_names == list(ARM_JOINT_NAMES)
    # j1..j5：0 rad = 舵机 90°，±pi/2 -> 180°/0°
    assert cfg.joint_value_to_angle("j1", 0.0) == 90
    assert cfg.joint_value_to_angle("j1", math.pi / 2.0) == 180
    assert cfg.joint_value_to_angle("j1", -math.pi / 2.0) == 0
    # j2 机械限位 20..160
    assert cfg.joint_value_to_angle("j2", 3.0) == 160
    assert cfg.joint_value_to_angle("j2", -3.0) == 20
    # gripper：0=闭合(179°)，1=张开(120°)
    assert cfg.joint_value_to_angle("gripper", 0.0) == 179
    assert cfg.joint_value_to_angle("gripper", 1.0) == 120
    assert abs(cfg.angle_to_joint_value("j1", 180) - math.pi / 2.0) < 1e-5
    assert cfg.angle_to_joint_value("gripper", 120) == 1.0
    assert cfg.angle_to_joint_value("gripper", 179) == 0.0


def test_config_from_mapping_clamps_and_customizes():
    cfg = ArmConfig.from_mapping(
        {
            "settle_sec": 0.5,
            "stream_heartbeat_sec": 1.5,
            "gripper": {"open_deg": 130, "close_deg": 170},
            "joints": {"j2": {"min_deg": 30, "max_deg": 150, "init_deg": 80}},
        }
    )
    assert cfg.settle_sec == 0.5
    assert cfg.stream_heartbeat_sec == 1.5
    assert cfg.gripper_angle("open") == 130
    assert cfg.gripper_angle("close") == 170
    assert cfg.clamp_angle("j2", 0) == 30
    assert cfg.clamp_angle("j2", 180) == 150
    assert cfg.joints["j2"].init_deg == 80


def test_controller_blocks_arm_while_base_moving_or_wheels_spinning():
    controller = ArmController()
    now = 100.0
    controller.on_telemetry(parse_arm_telemetry(telemetry_payload(), now=now), now=now)

    assert controller.arm_block_reason(
        now, motion_active=False, wheel_mm_s=[0, 0, 0, 0],
        transport_connected=True,
    ) == ""
    reason = controller.arm_block_reason(
        now, motion_active=True, wheel_mm_s=[0, 0, 0, 0],
        transport_connected=True,
    )
    assert "行驶" in reason
    reason = controller.arm_block_reason(
        now, motion_active=False, wheel_mm_s=[120, 0, 0, 0],
        transport_connected=True,
    )
    assert "车轮" in reason
    assert "长连接" in controller.arm_block_reason(
        now, transport_connected=False
    )
    assert "急停" in controller.arm_block_reason(
        now, estop=True, transport_connected=True
    )
    # 遥测超时
    assert "遥测" in controller.arm_block_reason(
        now + 5.0, transport_connected=True
    )
    # 总线舵机未就绪
    controller.on_telemetry(
        parse_arm_telemetry(telemetry_payload(ready=False), now=now + 6.0),
        now=now + 6.0,
    )
    assert "未就绪" in controller.arm_block_reason(
        now + 6.0, transport_connected=True
    )


def test_controller_blocks_drive_while_arm_busy_or_relaxed():
    controller = ArmController({"settle_sec": 0.8})
    now = 10.0
    controller.on_telemetry(parse_arm_telemetry(telemetry_payload(), now=now), now=now)
    assert controller.drive_block_reason(now) == ""

    # 刚下发机械臂命令（本地 settle 窗口内）锁底盘
    controller.note_command("W1,120", now=now)
    assert "动作中" in controller.drive_block_reason(now + 0.1)
    controller.on_telemetry(
        parse_arm_telemetry(telemetry_payload(busy=False), now=now + 1.0),
        now=now + 1.0,
    )
    assert controller.drive_block_reason(now + 1.0) == ""

    # ESP32 遥测 busy=1 也锁底盘
    controller.on_telemetry(
        parse_arm_telemetry(telemetry_payload(busy=True), now=now + 2.0),
        now=now + 2.0,
    )
    assert "动作中" in controller.drive_block_reason(now + 2.1)

    # 卸力期间持续锁底盘，直到恢复/回零遥测 relaxed=false
    controller.on_telemetry(
        parse_arm_telemetry(telemetry_payload(relaxed=True), now=now + 3.0),
        now=now + 3.0,
    )
    assert "卸力" in controller.drive_block_reason(now + 3.1)
    controller.on_telemetry(
        parse_arm_telemetry(telemetry_payload(relaxed=False), now=now + 4.0),
        now=now + 4.0,
    )
    assert controller.drive_block_reason(now + 4.0) == ""


def test_controller_snapshot_and_encoding():
    controller = ArmController()
    now = 50.0
    controller.on_telemetry(
        parse_arm_telemetry(
            telemetry_payload(angles=(10, 30, 50, 70, 90, 120)),
            now=now,
        ),
        now=now,
    )
    snapshot = controller.snapshot(
        now,
        motion_active=False,
        wheel_mm_s=[0, 0, 0, 0],
        transport_connected=True,
    )
    assert snapshot["online"] is True
    assert snapshot["ready"] is True
    assert snapshot["controller"] == "esp32"
    assert snapshot["transport_connected"] is True
    assert snapshot["servo_angles"]["j1"] == 10
    assert snapshot["servo_angles"]["gripper"] == 120
    assert snapshot["interlock"]["arm_operable"] is True
    assert snapshot["interlock"]["drive_blocked"] is False
    assert snapshot["joint_names"] == list(ARM_JOINT_NAMES)

    assert ArmProtocol.joint_command(3, 120) == "W3,120"
    frame, angle = controller.encode_joint("j2", 200)
    assert frame == "W2,160" and angle == 160
    frame, angle = controller.encode_gripper("open")
    assert frame == "W6,120" and angle == 120
    frame, angle = controller.encode_gripper("close")
    assert frame == "W6,179" and angle == 179
    frame, angle = controller.encode_joint_from_joint_value("j1", math.pi / 2.0)
    assert frame == "W1,180" and angle == 180
