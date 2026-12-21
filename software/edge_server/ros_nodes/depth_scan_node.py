"""depth_scan_node：深度相机 -> 2D LaserScan（无雷达时的降级扫描源）。

用途：D6/LD19 雷达故障/未接线时，用 Astra 深度图的中间一条横带生成前向
LaserScan（约 60° FOV），喂给 slam_toolbox / navigation / safety，让建图、
导航、找人链路仍可低速运行。

局限（务必注意）：
- 只有前向 ~60° 视场，没有 360° 覆盖；侧后方没有障碍数据；
- 深度相机在阳光/黑色/反光表面会缺失，扫描会有空洞；
- 必须停掉 ``rush-mog-lidar`` 再启动本节点（两者都发 ``/scan`` 会冲突）；
- 只适合低速演示，不能替代真实雷达做高速/复杂环境导航。

参数（``edge_server.depth_scan``）：

- ``depth_topic`` / ``camera_info_topic``：已配准深度的图像与彩色内参；
- ``scan_topic``：默认 ``/scan``；
- ``row_ratio`` / ``row_band_px``：取哪一条横带（默认图像高度 50%、24 px）；
- ``range_min_m`` / ``range_max_m``；
- ``publish_rate``；
- ``angle_limit_deg``：额外裁剪半视场（默认 32°，0=不裁剪）。
"""

from __future__ import annotations

import math
import time

import cv_bridge
import numpy as np
import rclpy
from rclpy.executors import ExternalShutdownException
from rclpy.node import Node
from rclpy.qos import qos_profile_sensor_data
from sensor_msgs.msg import CameraInfo, Image, LaserScan

from edge_server.utils.config import load_config


class DepthScanNode(Node):
    def __init__(self) -> None:
        super().__init__("depth_scan_node")
        self.cfg = load_config(self)
        cfg = dict(self.cfg.get("depth_scan") or {})
        self.depth_topic = str(
            cfg.get("depth_topic", "/camera/depth/image_raw") or ""
        )
        self.info_topic = str(
            cfg.get("camera_info_topic", "/camera/color/camera_info") or ""
        )
        self.scan_topic = str(cfg.get("scan_topic", "/scan") or "/scan")
        # LaserScan 的角度在帧的 x-y 平面解释：必须是水平帧（base_link），
        # 不能用相机光学帧（其 x-y 是竖直平面）。相机 tf_yaw=0 时只需换帧。
        self.scan_frame = str(cfg.get("scan_frame", "base_link") or "base_link")
        self.row_ratio = max(0.05, min(0.95, float(cfg.get("row_ratio", 0.5))))
        self.row_band = max(3, int(cfg.get("row_band_px", 24)))
        self.range_min = max(0.05, float(cfg.get("range_min_m", 0.15)))
        self.range_max = max(self.range_min + 0.1, float(cfg.get("range_max_m", 6.0)))
        self.publish_rate = max(1.0, min(30.0, float(cfg.get("publish_rate", 10.0))))
        self.angle_limit = abs(float(cfg.get("angle_limit_deg", 32.0))) * math.pi / 180.0
        self._period = 1.0 / self.publish_rate
        self._last_pub = 0.0

        self._fx = self._fy = self._cx = self._cy = 0.0
        self._width = self._height = 0
        self._info_logged = False
        self._depth_logged = False
        self._bridge = cv_bridge.CvBridge()

        # 传感器流用 BEST_EFFORT，和 lidar_node / SLAM / nav / safety 的
        # sensor_data QoS 完全一致，避免 Reliable->BestEffort 匹配问题。
        self.pub_scan = self.create_publisher(
            LaserScan, self.scan_topic, qos_profile_sensor_data
        )
        self.create_subscription(CameraInfo, self.info_topic, self.on_info, 10)
        self.create_subscription(
            Image, self.depth_topic, self.on_depth, qos_profile_sensor_data
        )
        self.get_logger().info(
            "depth_scan_node started: %s -> %s (band=%dpx, range=%.2f..%.1fm, %.1fHz)"
            % (
                self.depth_topic,
                self.scan_topic,
                self.row_band,
                self.range_min,
                self.range_max,
                self.publish_rate,
            )
        )

    def on_info(self, msg: CameraInfo) -> None:
        try:
            k = list(msg.k)
            if k[0] > 1.0 and k[4] > 1.0:
                self._fx, self._fy = float(k[0]), float(k[4])
                self._cx, self._cy = float(k[2]), float(k[5])
                self._width, self._height = int(msg.width), int(msg.height)
                if not self._info_logged:
                    self._info_logged = True
                    self.get_logger().info(
                        f"depth_scan camera_info: {self._width}x{self._height} "
                        f"fx={self._fx:.1f} cx={self._cx:.1f}"
                    )
        except Exception:  # noqa: BLE001
            return

    def on_depth(self, msg: Image) -> None:
        now = time.monotonic()
        if (now - self._last_pub) < self._period:
            return
        if self._width <= 0 or self._height <= 0 or self._fx <= 1.0:
            if not self._depth_logged:
                self._depth_logged = True
                self.get_logger().warn(
                    "depth_scan: depth frame received but no camera_info yet"
                )
            return
        try:
            image = self._bridge.imgmsg_to_cv2(msg, desired_encoding="passthrough")
        except Exception as exc:  # noqa: BLE001
            self.get_logger().warn(f"depth conversion failed: {exc}")
            return
        depth = np.asarray(image)
        if depth.ndim != 2 or depth.size == 0:
            return
        # 16UC1 通常毫米；32FC1 是米。
        scale = 0.001 if depth.dtype.kind in {"u", "i"} else 1.0
        height, width = depth.shape[:2]
        center = max(1, min(height - 2, int(round(height * self.row_ratio))))
        half = max(1, self.row_band // 2)
        top = max(0, center - half)
        bottom = min(height, center + half + 1)
        band = depth[top:bottom, :].astype(np.float32) * float(scale)
        if band.shape[1] != self._width:
            # 内参与图像宽度不一致时，用实际宽度重新计算主点缩放
            self._width = int(band.shape[1])

        valid = np.isfinite(band) & (band >= self.range_min) & (band <= self.range_max)
        band = np.where(valid, band, np.nan)
        # 逐列取 20% 分位（偏近障碍物）。ARM 上 np.nanpercentile 单帧约 500ms，
        # 会把 5Hz 伪激光拖到 <1Hz 并拖垮导航；24 行直接 sort 后取下标 <1ms，
        # NaN 会排在末尾，不影响有效值下标。
        counts = np.sum(np.isfinite(band), axis=0)
        order = np.argsort(band, axis=0)
        sorted_band = np.take_along_axis(band, order, axis=0)
        idx = np.floor(np.maximum(counts - 1, 0) * 0.2).astype(np.int32)
        cols = np.arange(band.shape[1], dtype=np.int32)
        has_values = counts > 0
        ranges = np.full(band.shape[1], np.inf, dtype=np.float32)
        ranges[has_values] = sorted_band[idx[has_values], cols[has_values]]

        # 像素 u 的方位角：atan2(cx-u, fx)；u 增大 -> 角度变小（右负左正）
        angles = np.arctan2(self._cx - np.arange(self._width, dtype=np.float32), self._fx)
        if self.angle_limit > 0.0:
            keep = np.abs(angles) <= self.angle_limit
            if not np.any(keep):
                return
            angles = angles[keep]
            ranges = ranges[keep]
        # LaserScan 要求 ranges 按 angle_min -> angle_max 递增；像素序是递减，反转一次。
        angles = angles[::-1]
        ranges = ranges[::-1]
        if angles.size < 2:
            return

        scan = LaserScan()
        scan.header.stamp = msg.header.stamp
        scan.header.frame_id = self.scan_frame
        scan.angle_min = float(angles[0])
        scan.angle_max = float(angles[-1])
        scan.angle_increment = float((angles[-1] - angles[0]) / (angles.size - 1))
        scan.time_increment = 0.0
        scan.scan_time = float(self._period)
        scan.range_min = float(self.range_min)
        scan.range_max = float(self.range_max)
        scan.ranges = [float(value) if np.isfinite(value) else float("inf") for value in ranges]
        self.pub_scan.publish(scan)
        self._last_pub = now


def main(args=None) -> None:
    rclpy.init(args=args)
    node = DepthScanNode()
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
