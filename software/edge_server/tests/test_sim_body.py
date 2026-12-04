"""Body Control 仿真模型测试（纯逻辑，不依赖 ROS/串口）。"""

import math

from edge_server.edge_control import parse_body_line
from edge_server.sim.body import BodySim, BodySimConfig


def step_for(sim: BodySim, seconds: float, dt: float = 0.02) -> None:
    count = max(1, int(round(seconds / dt)))
    for _ in range(count):
        sim.step(dt)


def test_forward_and_backward():
    sim = BodySim()
    assert sim.apply_line("19")
    step_for(sim, 1.0)
    assert sim.odom.x > 0.20
    assert abs(sim.odom.y) < 0.02
    assert abs(sim.odom.yaw) < 0.02
    wheels = sim.wheel_mm_s()
    # 左轮镜像安装：固件原始前进值为负；edge_server 用 sign_fl/rl=-1 修正。
    assert wheels[0] < 0 and wheels[1] > 0
    assert wheels[2] < 0 and wheels[3] > 0

    sim.apply_line("29")
    step_for(sim, 1.0)
    assert sim.odom.x < 0.20


def test_strafe_and_rotate():
    sim = BodySim()
    sim.apply_line("39")
    step_for(sim, 1.0)
    assert sim.odom.y > 0.20

    sim = BodySim()
    sim.apply_line("49")
    step_for(sim, 1.0)
    assert sim.odom.y < -0.20

    sim = BodySim()
    sim.apply_line("99")
    step_for(sim, 1.0)
    assert sim.odom.yaw > 0.3

    sim = BodySim()
    sim.apply_line("A9")
    step_for(sim, 1.0)
    assert sim.odom.yaw < -0.3


def test_pwm_level_and_stop():
    slow = BodySim()
    slow.apply_line("13")
    step_for(slow, 1.0)
    fast = BodySim()
    fast.apply_line("19")
    step_for(fast, 1.0)
    assert 0.0 < slow.odom.x < fast.odom.x

    fast.apply_line("0")
    step_for(fast, 2.0)
    assert abs(fast.odom.linear_x) < 0.02


def test_trim_fast_slow_and_reset():
    sim = BodySim()
    assert sim.apply_line("G")
    assert sim.left_trim < 1.0
    assert sim.apply_line("I")
    assert sim.left_trim == 1.0

    sim.apply_line("F")
    assert sim.pwm == 8
    sim.apply_line("E")
    assert sim.pwm == 9
    sim.apply_line("J")
    assert sim.direction == "0"
    assert sim.pwm == 9
    assert sim.left_trim == 1.0


def test_telemetry_format_and_parser():
    sim = BodySim()
    sim.apply_line("19")
    step_for(sim, 0.5)
    line = sim.telemetry_line().strip()
    parts = line.split(",")
    assert line.startswith("$B,")
    assert len(parts) == 9
    assert int(parts[1]) == 1
    assert int(parts[7]) >= 0
    assert int(parts[8]) == 0

    telemetry = parse_body_line(line, signs=(-1, 1, -1, 1))
    assert telemetry is not None
    assert telemetry.valid
    assert telemetry.wheel_mm_s[0] > 0
    assert telemetry.wheel_mm_s[1] > 0
    assert telemetry.distance_mm >= 0
    assert telemetry.cliff_available


def test_cliff_mask_and_override():
    sim = BodySim(BodySimConfig(cliff_x=0.10))
    sim.apply_line("19")
    step_for(sim, 1.5)
    assert sim.cliff_mask == 3
    sim.set_cliff_mask(0)
    assert sim.cliff_mask == 0
    sim.set_cliff_mask(None)
    assert sim.cliff_mask in (0, 3)


def test_diagonal_signs_and_distance():
    sim = BodySim()
    sim.apply_line("59")
    step_for(sim, 1.0)
    assert sim.odom.x > 0.1
    assert sim.odom.y > 0.1
    assert sim.distance_mm > 0
    assert math.isfinite(sim.odom.yaw)
