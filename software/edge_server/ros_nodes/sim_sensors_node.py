"""仿真传感器节点：用 2D 世界生成 /scan、/camera、/imu、目标检测。

它替代真车上的激光/相机/IMU 驱动与目标检测器，便于无硬件调试：

- ``/scan``：对 ``World`` 的线段地图做 360° 射线投射（10 Hz）；
- ``/camera/color/image_raw``：按目标方位画简单色块，供 MJPEG/dashboard；
- ``/camera/depth/image_raw``：同一世界按像素射线投射的 16UC1 深度图（10 Hz）；
- ``/imu/data``：由位姿 yaw 生成姿态，静止时带 +g 重力分量（100 Hz）；
- ``/center/target_detections``：map 系目标真值，带 FOV/遮挡判断（5 Hz）；
- 静态 TF：``base_link -> laser_link/camera_link/imu_link``。

位姿优先取 ``/center/pose``（map 系），超时回退 ``/odom``。本节点不发布
``odom->base_link``：那由 ``edge_server_node``（``base.publish_tf=true``）发布。
"""

from __future__ import annotations

import math
import time
from typing import Optional

import numpy as np
import rclpy
from cv_bridge import CvBridge
from geometry_msgs.msg import PoseWithCovarianceStamped, TransformStamped
from nav_msgs.msg import Odometry
from rclpy.executors import ExternalShutdownException
from rclpy.node import Node
from rclpy.qos import qos_profile_sensor_data
from sensor_msgs.msg import BatteryState, CameraInfo, Image, Imu, LaserScan
from std_msgs.msg import Header
from tf2_ros import StaticTransformBroadcaster

from edge_server.core.pose_utils import (
    Pose2D,
    pose_from_msg,
    quaternion_from_yaw,
    wrap_angle,
)
from edge_server.sim.world import Landmark, World, build_room_world
from edge_server.utils.config import load_config
from custom_msgs.msg import TargetDetection, TargetList


_COLORS = {
    "cup": (0, 140, 255),      # BGR orange
    "bottle": (0, 200, 0),
    "slipper": (200, 0, 200),
    "person": (255, 160, 0),
}
_LABELS = {
    "cup": "cup",
    "bottle": "bottle",
    "slipper": "slipper",
    "person": "person",
}


class SimSensorsNode(Node):
    def __init__(self) -> None:
        super().__init__("sim_sensors_node")
        self.cfg = load_config(self)
        sim_cfg = dict(self.cfg.get("sim") or {})
        self.publish_scan = _flag(sim_cfg, "publish_scan", True)
        self.publish_camera = _flag(sim_cfg, "publish_camera", True)
        # 深度图与彩色图同源；默认跟随 publish_camera。
        self.publish_depth = _flag(sim_cfg, "publish_depth", self.publish_camera)
        self.publish_imu = _flag(sim_cfg, "publish_imu", True)
        self.publish_targets = _flag(sim_cfg, "publish_targets", True)
        self.publish_battery = _flag(sim_cfg, "publish_battery", True)
        self.target_fov_deg = _num(sim_cfg, "target_fov_deg", 80.0)
        self.target_max_range = _num(sim_cfg, "target_max_range", 5.0)
        self.scan_range = _num(sim_cfg, "scan_range", 8.0)
        self.scan_count = int(_num(sim_cfg, "scan_count", 360))
        self.depth_min_m = _num(sim_cfg, "depth_min_m", 0.15)
        self.depth_max_m = _num(sim_cfg, "depth_max_m", 8.0)
        self.use_person_motion = _flag(sim_cfg, "person_motion", True)
        self.person_omni = _flag(sim_cfg, "person_omni", False)

        self.world: World = build_room_world()
        self.bridge = CvBridge()
        self.pose = Pose2D(0.0, 0.0, 0.0, "map")
        self.pose_at = 0.0
        self.odom_twist = (0.0, 0.0, 0.0)
        self.started = time.monotonic()
        self._camera_warned = False

        self.pub_scan = self.create_publisher(
            LaserScan, "/scan", qos_profile_sensor_data
        )
        self.pub_camera = self.create_publisher(
            Image, "/camera/color/image_raw", 10
        )
        self.pub_camera_info = self.create_publisher(
            CameraInfo, "/camera/color/camera_info", 10
        )
        self.pub_depth = self.create_publisher(
            Image, "/camera/depth/image_raw", 10
        )
        self.pub_imu = self.create_publisher(
            Imu, "/imu/data", qos_profile_sensor_data
        )
        self.pub_targets = self.create_publisher(
            TargetList, "/center/target_detections", 10
        )
        self.pub_battery = self.create_publisher(
            BatteryState, "/battery_state", 10
        )
        self.create_subscription(
            Odometry, "/odom", self.on_odom, 10
        )
        self.create_subscription(
            PoseWithCovarianceStamped,
            "/center/pose",
            self.on_pose,
            10,
        )
        self.tf_static = StaticTransformBroadcaster(self)
        self._publish_static_tf()

        if self.publish_scan:
            self.create_timer(0.1, self.on_scan_timer)
        if self.publish_camera:
            self.create_timer(0.1, self.on_camera_timer)
        if self.publish_depth:
            self.create_timer(0.1, self.on_depth_timer)
        if self.publish_imu:
            self.create_timer(0.01, self.on_imu_timer)
        if self.publish_targets:
            self.create_timer(0.2, self.on_targets_timer)
        if self.publish_battery:
            self.create_timer(1.0, self.on_battery_timer)
        self.get_logger().info(
            "sim_sensors_node started "
            f"(scan={self.publish_scan}, camera={self.publish_camera}, "
            f"depth={self.publish_depth}, imu={self.publish_imu}, "
            f"targets={self.publish_targets})"
        )

    # ------------------------------------------------------------- callbacks
    def on_pose(self, msg) -> None:
        try:
            pose = pose_from_msg(msg)
        except Exception:  # noqa: BLE001
            return
        self.pose = Pose2D(pose.x, pose.y, pose.yaw, "map")
        self.pose_at = time.monotonic()

    def on_odom(self, msg: Odometry) -> None:
        twist = msg.twist.twist
        self.odom_twist = (
            float(twist.linear.x),
            float(twist.linear.y),
            float(twist.angular.z),
        )
        # /center/pose 超时（localization 尚未起来）时，用 odom 当世界位姿。
        if time.monotonic() - self.pose_at > 1.0:
            try:
                pose = pose_from_msg(msg)
            except Exception:  # noqa: BLE001
                return
            self.pose = Pose2D(pose.x, pose.y, pose.yaw, "map")

    def on_scan_timer(self) -> None:
        stamp = self.get_clock().now().to_msg()
        msg = LaserScan()
        msg.header = Header(stamp=stamp, frame_id="laser_link")
        msg.angle_min = -math.pi
        msg.angle_increment = 2.0 * math.pi / max(1, self.scan_count)
        msg.angle_max = msg.angle_min + (self.scan_count - 1) * msg.angle_increment
        msg.range_min = 0.05
        msg.range_max = float(self.scan_range)
        msg.scan_time = 0.1
        msg.time_increment = 0.0
        ranges = self.world.scan(
            self.pose,
            count=self.scan_count,
            angle_min=-math.pi,
            angle_max=math.pi,
            max_range=self.scan_range,
        )
        msg.ranges = [max(0.05, min(self.scan_range, value)) for value in ranges]
        self.pub_scan.publish(msg)

    def on_camera_timer(self) -> None:
        try:
            import cv2
        except Exception:  # noqa: BLE001
            if not self._camera_warned:
                self._camera_warned = True
                self.get_logger().warn("cv2 unavailable; camera simulation disabled")
            return
        width, height = 320, 240
        image = np.zeros((height, width, 3), dtype=np.uint8)
        image[:, :] = (28, 32, 38)
        # 地面/墙面的简单渐变，便于 MJPEG 看起来不是纯黑。
        for row in range(height):
            shade = int(20 + 40 * row / height)
            image[row, :] = (shade, shade + 4, shade + 8)
        now = self._world_time()
        fx = fy = 320.0
        cx, cy = width / 2.0, height / 2.0
        for landmark, visibility in self.world.visible_targets(
            self.pose,
            now=now,
            fov_deg=self.target_fov_deg,
            max_range=self.target_max_range,
        ):
            screen_x = int(cx + math.tan(visibility.bearing_rad) * fx)
            if screen_x < 0 or screen_x >= width:
                continue
            size = max(
                4,
                min(
                    100,
                    int(fy * landmark.height / max(0.3, visibility.distance_m)),
                ),
            )
            color = _COLORS.get(landmark.label, (200, 200, 200))
            cv2.circle(
                image,
                (screen_x, int(cy)),
                max(3, size // 2),
                color,
                thickness=-1,
            )
            cv2.putText(
                image,
                landmark.label,
                (max(0, screen_x - 20), max(15, int(cy) - size // 2 - 6)),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.45,
                color,
                1,
                cv2.LINE_AA,
            )
        try:
            msg = self.bridge.cv2_to_imgmsg(image, encoding="bgr8")
        except Exception as exc:  # noqa: BLE001
            self.get_logger().warn(f"camera encode failed: {exc}")
            return
        msg.header = Header(stamp=self.get_clock().now().to_msg(), frame_id="camera_link")
        self.pub_camera.publish(msg)

        info = CameraInfo()
        info.header = msg.header
        info.width = width
        info.height = height
        info.distortion_model = "plumb_bob"
        info.d = [0.0, 0.0, 0.0, 0.0, 0.0]
        info.k = [fx, 0.0, cx, 0.0, fy, cy, 0.0, 0.0, 1.0]
        info.r = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0]
        self.pub_camera_info.publish(info)

    def on_depth_timer(self) -> None:
        width, height = 320, 240
        fx = fy = 320.0
        cx, cy = width / 2.0, height / 2.0
        # 和彩色图共用针孔模型：每列反投影成世界射线，取墙面距离。
        columns = np.arange(width, dtype=np.float64) + 0.5
        angles = np.arctan((columns - cx) / fx)
        ranges = [
            self.world.raycast(
                self.pose.x,
                self.pose.y,
                self.pose.yaw + float(angle),
                self.depth_max_m,
            )
            for angle in angles
        ]
        depth_mm = np.clip(
            np.asarray(ranges, dtype=np.float64) * 1000.0,
            self.depth_min_m * 1000.0,
            self.depth_max_m * 1000.0,
        ).astype(np.uint16)
        depth = np.repeat(depth_mm[None, :], height, axis=0)

        # 目标画成和彩色图一致的近距色块，避免 RGB / 深度互相矛盾。
        now = self._world_time()
        yy, xx = np.ogrid[:height, :width]
        for landmark, visibility in self.world.visible_targets(
            self.pose,
            now=now,
            fov_deg=self.target_fov_deg,
            max_range=self.target_max_range,
        ):
            screen_x = int(cx + math.tan(visibility.bearing_rad) * fx)
            if screen_x < 0 or screen_x >= width:
                continue
            size = max(
                4,
                min(
                    100,
                    int(fy * landmark.height / max(0.3, visibility.distance_m)),
                ),
            )
            radius = max(3, size // 2)
            mask = (xx - screen_x) ** 2 + (yy - cy) ** 2 <= radius * radius
            target_mm = np.uint16(
                min(
                    self.depth_max_m * 1000.0,
                    max(
                        self.depth_min_m * 1000.0,
                        visibility.distance_m * 1000.0,
                    ),
                )
            )
            depth[mask] = target_mm

        try:
            msg = self.bridge.cv2_to_imgmsg(depth, encoding="16UC1")
        except Exception as exc:  # noqa: BLE001
            self.get_logger().warn(f"depth encode failed: {exc}")
            return
        msg.header = Header(
            stamp=self.get_clock().now().to_msg(), frame_id="camera_link"
        )
        self.pub_depth.publish(msg)

    def on_imu_timer(self) -> None:
        msg = Imu()
        msg.header = Header(
            stamp=self.get_clock().now().to_msg(), frame_id="imu_link"
        )
        qx, qy, qz, qw = quaternion_from_yaw(self.pose.yaw)
        msg.orientation.x = qx
        msg.orientation.y = qy
        msg.orientation.z = qz
        msg.orientation.w = qw
        msg.orientation_covariance[0] = 0.01
        msg.orientation_covariance[4] = 0.01
        msg.orientation_covariance[8] = 0.02
        msg.angular_velocity.z = float(self.odom_twist[2])
        msg.angular_velocity_covariance[8] = 0.005
        # 静止时加速度计仍会测到重力；全零样本会被健康检查判成无效数据。
        msg.linear_acceleration.z = 9.80665
        msg.linear_acceleration_covariance[0] = 0.05
        msg.linear_acceleration_covariance[4] = 0.05
        msg.linear_acceleration_covariance[8] = 0.05
        self.pub_imu.publish(msg)

    def on_targets_timer(self) -> None:
        now = self._world_time()
        stamp = self.get_clock().now().to_msg()
        msg = TargetList()
        msg.header = Header(stamp=stamp, frame_id="map")
        msg.task_id = "sim"
        for landmark, visibility in self.world.visible_targets(
            self.pose,
            now=now,
            fov_deg=self.target_fov_deg,
            max_range=self.target_max_range,
            omni_names=("person",) if self.person_omni else (),
        ):
            item = TargetDetection()
            item.header = msg.header
            item.task_id = "sim"
            item.label = str(landmark.label)
            item.track_id = f"sim_{landmark.name}"
            item.confidence = 0.92
            half_w = max(
                0.02,
                min(
                    0.45,
                    landmark.radius
                    / max(0.3, visibility.distance_m)
                    * 0.8,
                ),
            )
            half_h = max(
                0.03,
                min(
                    0.45,
                    landmark.height
                    / max(0.3, visibility.distance_m)
                    * 0.8,
                ),
            )
            center_x = min(
                0.95, max(0.05, 0.5 + math.tan(visibility.bearing_rad) * 0.5)
            )
            center_y = 0.5
            item.x_min = max(0.0, center_x - half_w)
            item.x_max = min(1.0, center_x + half_w)
            item.y_min = max(0.0, center_y - half_h)
            item.y_max = min(1.0, center_y + half_h)
            item.bearing_rad = float(visibility.bearing_rad)
            item.distance_m = float(visibility.distance_m)
            item.position.x = float(visibility.x)
            item.position.y = float(visibility.y)
            item.position_frame = "map"
            item.position_variance.x = 0.0025
            item.position_variance.y = 0.0025
            item.distance_source = "lidar"
            msg.detections.append(item)
        self.pub_targets.publish(msg)

    def on_battery_timer(self) -> None:
        msg = BatteryState()
        msg.header = Header(
            stamp=self.get_clock().now().to_msg(), frame_id="base_link"
        )
        msg.voltage = 12.0
        msg.percentage = 0.82
        msg.present = True
        msg.power_supply_status = BatteryState.POWER_SUPPLY_STATUS_DISCHARGING
        self.pub_battery.publish(msg)

    # --------------------------------------------------------------- helpers
    def _world_time(self) -> float:
        if self.use_person_motion:
            return time.monotonic() - self.started
        return 0.0

    def _publish_static_tf(self) -> None:
        stamp = self.get_clock().now().to_msg()
        transforms = []
        for child, x, z in (
            ("laser_link", 0.0, 0.15),
            ("camera_link", 0.08, 0.20),
            ("imu_link", 0.0, 0.05),
        ):
            transform = TransformStamped()
            transform.header.stamp = stamp
            transform.header.frame_id = "base_link"
            transform.child_frame_id = child
            transform.transform.translation.x = x
            transform.transform.translation.y = 0.0
            transform.transform.translation.z = z
            transform.transform.rotation.w = 1.0
            transforms.append(transform)
        self.tf_static.sendTransform(transforms)


def _num(cfg, key: str, default: float) -> float:
    try:
        return float(cfg.get(key, default))
    except (TypeError, ValueError):
        return float(default)


def _flag(cfg, key: str, default: bool) -> bool:
    value = cfg.get(key, default)
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in {"1", "true", "yes", "on"}


def main(args=None):
    rclpy.init(args=args)
    node = SimSensorsNode()
    try:
        rclpy.spin(node)
    except (KeyboardInterrupt, ExternalShutdownException):
        pass
    finally:
        node.destroy_node()
        if rclpy.ok():
            rclpy.shutdown()


if __name__ == "__main__":
    main()
