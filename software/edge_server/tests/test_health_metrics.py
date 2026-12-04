"""健康检查指标提取的回归测试。

这些用例依赖 ROS 消息定义（sensor_msgs / custom_msgs），在纯 Python 环境下
自动跳过；在 ROS 环境下覆盖“标准 IMU 没有磁力计字段”这类真实消息契约。
"""

import types

import pytest

pytest.importorskip("rclpy")
pytest.importorskip("custom_msgs")

from sensor_msgs.msg import Imu  # noqa: E402

from edge_server.core.health_monitor import DeviceSpec  # noqa: E402
from ros_nodes.health_monitor_node import HealthMonitorNode  # noqa: E402


class ImuWithMag(Imu):
    """模拟带磁力计的自定义 IMU 消息（标准 sensor_msgs/Imu 没有该字段）。"""


def imu_spec() -> DeviceSpec:
    return DeviceSpec(
        id="imu",
        kind="imu",
        topic="/imu/data",
        message_type="sensor_msgs/msg/Imu",
        expected_rate_hz=100.0,
        timeout_sec=0.5,
        required=True,
    )


def extract(msg) -> tuple:
    """不启动 ROS 节点，直接调用消息提取逻辑。"""
    fake_self = types.SimpleNamespace()
    fake_self._json_safe = types.MethodType(
        HealthMonitorNode._json_safe, fake_self
    )
    return HealthMonitorNode._extract_metrics(fake_self, imu_spec(), msg)


def test_standard_imu_without_magnetic_field_is_valid():
    """sensor_msgs/Imu 没有 magnetic_field，不能因此判 IMU 故障。"""
    msg = Imu()
    msg.linear_acceleration.z = 9.80665
    msg.angular_velocity.z = 0.2

    metrics, invalid, error = extract(msg)

    assert invalid is False
    assert error == ""
    assert metrics["accel_norm"] == pytest.approx(9.807)
    assert metrics["gyro_norm"] == pytest.approx(0.2)
    assert metrics["mag_norm"] == 0.0
    assert metrics["has_mag"] is False


def test_zero_imu_sample_is_invalid():
    """全零 IMU 仍应判无效：仿真必须像真机一样带重力分量。"""
    msg = Imu()

    _, invalid, error = extract(msg)

    assert invalid is True
    assert "all-zero" in error


def test_imu_with_magnetic_field_reports_mag():
    """带磁力计的消息仍能读出模长。"""
    msg = ImuWithMag()
    msg.linear_acceleration.z = 9.80665
    msg.magnetic_field = types.SimpleNamespace(x=0.0, y=0.0, z=48.0)

    metrics, invalid, error = extract(msg)

    assert invalid is False
    assert error == ""
    assert metrics["mag_norm"] == pytest.approx(48.0)
    assert metrics["has_mag"] is True
