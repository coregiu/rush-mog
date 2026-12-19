"""target_detector_node：相机目标检测 -> 方位/距离 -> map 系目标列表。

- 默认颜色块检测（HSV），无模型依赖；可切换 YOLO（需 ultralytics）；
- 距离优先取目标方位附近的 2D 雷达距离，其次用类别先验高度 + bbox 高度；
- 用轻量 IoU 跟踪器给稳定 track_id，并投影到 map 系（依赖 /center/pose）；
- 发布 /center/target_detections（custom_msgs/TargetList）。
"""

from __future__ import annotations

import time

import numpy as np
import rclpy
import cv_bridge
from geometry_msgs.msg import PoseWithCovarianceStamped
from rclpy.callback_groups import MutuallyExclusiveCallbackGroup
from rclpy.executors import ExternalShutdownException, MultiThreadedExecutor
from rclpy.node import Node
from rclpy.qos import qos_profile_sensor_data
from sensor_msgs.msg import CameraInfo, Image, LaserScan

from edge_server.core.object_detector import make_detector
from edge_server.core.pose_utils import pose_from_msg
from edge_server.core.target_localizer import TargetLocalizer
from edge_server.core.target_tracker import DetectionInput, TargetTracker
from edge_server.utils.clock import create_steady_clock
from edge_server.utils.config import load_config
from custom_msgs.msg import SearchStatus, TargetDetection, TargetList, TaskRequest


class TargetDetectorNode(Node):
    def __init__(self):
        super().__init__("target_detector_node")
        self.cfg = load_config(self)
        self.perception_cfg = self.cfg.get("perception", {})
        self.enabled = bool(self.perception_cfg.get("enabled", True))
        self.frame_id = str(self.perception_cfg.get("position_frame", "map"))
        self.publish_rate = max(1.0, float(self.perception_cfg.get("publish_rate", 10.0)))
        self.min_confidence = float(self.perception_cfg.get("min_confidence", 0.5))
        # 树莓派上 YOLO 一帧 ~300-500ms；抽帧到 detect_fps，别让检测占满控制/图传。
        self.detect_period = 1.0 / max(
            0.2, float(self.perception_cfg.get("detect_fps", 2.0))
        )
        self._last_detect_at = 0.0
        # 空闲时不做推理：Pi 4B 上 YOLO 一帧 ~0.5s，常驻会吃掉半个核，把相机
        # 彩色流拖到 5Hz 以下（health 判 degraded）。仅在 /center/search_status
        # 或 /task/request 活跃的窗口内推理；两者都没有时保持空闲。
        self.gate_on_search = bool(
            self.perception_cfg.get("gate_on_search", False)
        )
        self.search_idle_timeout = max(
            2.0, float(self.perception_cfg.get("search_idle_timeout_sec", 15.0))
        )
        self.search_status_topic = str(
            self.perception_cfg.get("search_status_topic", "/center/search_status")
        )
        self._search_active_at = 0.0
        self.depth_topic = str(
            self.perception_cfg.get("depth_topic", "/camera/depth/image_raw") or ""
        )
        self.camera_info_topic = str(
            self.perception_cfg.get("camera_info_topic", "/camera/color/camera_info")
            or ""
        )
        self.depth_timeout_sec = float(
            self.perception_cfg.get("depth_timeout_sec", 1.0)
        )
        self.depth_scale = float(self.perception_cfg.get("depth_scale", 0.001))

        self.pub_targets = self.create_publisher(
            TargetList, "/center/target_detections", 10
        )
        self.detector = None
        self.localizer = None
        self.tracker = TargetTracker(
            iou_threshold=float(self.perception_cfg.get("iou_threshold", 0.25)),
            max_age_sec=float(self.perception_cfg.get("track_max_age_sec", 1.0)),
        )
        self.latest_scan: LaserScan | None = None
        # 深度图不在这里逐帧转换：Astra 30Hz 640x480 的 cv_bridge + 拷贝会吃掉
        # 半个 CPU，把相机/雷达流都拖慢。只存 msg，检测时（1Hz）再转一次。
        self.latest_depth_msg = None
        self.latest_depth_msg_time = 0.0
        self.latest_depth_scale = self.depth_scale
        self.latest_pose = None
        self.latest_pose_time = 0.0
        self.latest_task_id = ""
        self._latest_tracks = []
        self._last_stamp = None
        self._last_log = 0.0

        if not self.enabled:
            self.get_logger().warn("target_detector_node disabled by config")
            return

        self.detector = make_detector(self.perception_cfg, self.get_logger())
        if self.detector is None:
            self.get_logger().warn("no detector configured; target detection idle")
            return
        self.localizer = TargetLocalizer(
            camera_cfg=self.perception_cfg.get("camera", {}),
            targets_cfg=self.perception_cfg.get("targets", {}),
            lidar_window_deg=float(self.perception_cfg.get("lidar_window_deg", 6.0)),
            prefer_lidar=bool(self.perception_cfg.get("prefer_lidar", True)),
            prefer_depth=bool(self.perception_cfg.get("prefer_depth", True)),
            depth_scale=self.depth_scale,
            depth_roi_ratio=float(self.perception_cfg.get("depth_roi_ratio", 0.6)),
            depth_min_m=float(self.perception_cfg.get("depth_min_m", 0.15)),
            depth_max_m=float(self.perception_cfg.get("depth_max_m", 8.0)),
            depth_min_pixels=int(self.perception_cfg.get("depth_min_pixels", 5)),
        )
        self.cv_bridge = cv_bridge.CvBridge()
        # 图像 YOLO 推理耗时长，单独放一个回调组；否则单线程 executor 里
        # 相机回调会持续饿死 /center/pose、搜索门控等轻量回调，导致目标只能
        # 以 base_link 输出、搜索节点无法使用。
        self._image_cb_group = MutuallyExclusiveCallbackGroup()

        image_topic = str(self.perception_cfg.get("image_topic", "/camera/image_raw"))
        self.create_subscription(
            Image,
            image_topic,
            self.on_image,
            qos_profile_sensor_data,
            callback_group=self._image_cb_group,
        )
        if self.depth_topic:
            self.create_subscription(
                Image, self.depth_topic, self.on_depth, qos_profile_sensor_data
            )
        if self.camera_info_topic:
            self.create_subscription(
                CameraInfo,
                self.camera_info_topic,
                self.on_camera_info,
                10,
            )
        self.create_subscription(
            LaserScan, "/scan", self.on_scan, qos_profile_sensor_data
        )
        self.create_subscription(
            LaserScan, "/edge/radar", self.on_scan, qos_profile_sensor_data
        )
        self.create_subscription(
            PoseWithCovarianceStamped, "/center/pose", self.on_pose, 10
        )
        self.create_subscription(TaskRequest, "/task/request", self.on_task, 10)
        if self.gate_on_search:
            self.create_subscription(
                SearchStatus, self.search_status_topic, self.on_search_status, 10
            )
        self._steady_clock = create_steady_clock()
        self.create_timer(1.0 / self.publish_rate, self.on_timer, clock=self._steady_clock)
        self.get_logger().info(
            f"target_detector_node started (image={image_topic}, "
            f"depth={self.depth_topic or 'off'}, "
            f"detector={self.perception_cfg.get('detector', 'color')}, "
            f"gate_on_search={self.gate_on_search})"
        )

    # ------------------------------------------------------------- callbacks
    def on_scan(self, msg: LaserScan):
        self.latest_scan = msg

    def on_depth(self, msg: Image):
        self.latest_depth_msg = msg
        self.latest_depth_msg_time = time.monotonic()
        # 16UC1 通常是毫米；32FC1 是米。按 encoding 判断，兼容 mono16。
        encoding = str(getattr(msg, "encoding", "") or "").lower()
        self.latest_depth_scale = (
            0.001 if encoding in {"16uc1", "mono16", "16sc1"} else 1.0
        )

    def on_camera_info(self, msg: CameraInfo):
        if self.localizer is None:
            return
        self.localizer.set_camera_info(
            int(msg.width),
            int(msg.height),
            float(msg.k[0]),
            float(msg.k[4]),
            float(msg.k[2]),
            float(msg.k[5]),
        )

    def on_pose(self, msg: PoseWithCovarianceStamped):
        self.latest_pose = pose_from_msg(msg)
        self.latest_pose_time = time.monotonic()

    def on_task(self, msg: TaskRequest):
        self.latest_task_id = msg.task_id
        self._search_active_at = time.monotonic()

    def on_search_status(self, msg: SearchStatus):
        # search_status 只在搜索 action 执行期间发布；收到任一状态就重置空闲计时。
        _ = msg
        self._search_active_at = time.monotonic()

    def _search_is_active(self, now: float) -> bool:
        if not self.gate_on_search:
            return True
        return (now - self._search_active_at) <= self.search_idle_timeout

    def on_image(self, msg: Image):
        if self.detector is None or self.localizer is None:
            return
        now = time.monotonic()
        if not self._search_is_active(now):
            # 空闲：清一次历史 track，避免 on_timer 继续发布过期的目标。
            if self._latest_tracks:
                self._latest_tracks = []
                self.tracker.reset()
                self._last_stamp = None
            return
        if (now - self._last_detect_at) < self.detect_period:
            return
        self._last_detect_at = now
        try:
            image = self.cv_bridge.imgmsg_to_cv2(msg, desired_encoding="bgr8")
        except Exception as exc:  # noqa: BLE001
            self.get_logger().warn(f"image conversion failed: {exc}")
            return
        try:
            detections = self.detector.detect(image)
        except Exception as exc:  # noqa: BLE001
            self.get_logger().warn(f"detector failed: {exc}")
            return

        # 每次检测只转换一帧最新深度（用于 bbox 中心测距；没有就用 /scan）。
        depth = None
        depth_msg = self.latest_depth_msg
        if (
            depth_msg is not None
            and (time.monotonic() - self.latest_depth_msg_time)
            <= self.depth_timeout_sec
        ):
            try:
                depth = self.cv_bridge.imgmsg_to_cv2(
                    depth_msg, desired_encoding="passthrough"
                )
            except Exception as exc:  # noqa: BLE001
                self.get_logger().warn(f"depth conversion failed: {exc}")
                depth = None

        scan = None
        if self.latest_scan is not None:
            scan = {
                "ranges": self.latest_scan.ranges,
                "angle_min": self.latest_scan.angle_min,
                "angle_increment": self.latest_scan.angle_increment,
                "range_min": self.latest_scan.range_min,
                "range_max": self.latest_scan.range_max,
            }
        pose = (
            self.latest_pose
            if (time.monotonic() - self.latest_pose_time) <= 1.0
            else None
        )

        inputs = []
        for det in detections:
            if det.confidence < self.min_confidence:
                continue
            est = self.localizer.estimate(
                det.label,
                det.confidence,
                det.bbox,
                scan=scan,
                robot_pose=pose,
                depth=depth,
                depth_scale=self.latest_depth_scale,
            )
            inputs.append(
                DetectionInput(
                    label=det.label,
                    confidence=est.confidence,
                    bbox=det.bbox,
                    position=(est.x, est.y) if est.has_position else None,
                    position_frame=est.position_frame,
                    distance_m=est.distance_m,
                    bearing_rad=est.bearing_rad,
                    distance_source=est.distance_source,
                )
            )
        self._latest_tracks = self.tracker.update(inputs, time.monotonic())
        self._last_stamp = msg.header.stamp
        if inputs and time.monotonic() - self._last_log > 2.0:
            self._last_log = time.monotonic()
            best = max(inputs, key=lambda d: d.confidence)
            self.get_logger().info(
                f"target {best.label} conf={best.confidence:.2f} "
                f"d={best.distance_m:.2f}m ({best.distance_source}) "
                f"frame={best.position_frame}"
            )

    # ---------------------------------------------------------------- publish
    def on_timer(self):
        if self.detector is None:
            return
        msg = TargetList()
        msg.header.stamp = (
            self._last_stamp if self._last_stamp is not None else self.get_clock().now().to_msg()
        )
        msg.header.frame_id = self.frame_id
        msg.task_id = self.latest_task_id
        for track in self._latest_tracks:
            if track.confidence < self.min_confidence:
                continue
            item = TargetDetection()
            item.header = msg.header
            item.task_id = self.latest_task_id
            item.label = track.label
            item.track_id = track.track_id
            item.confidence = float(track.confidence)
            item.x_min, item.y_min, item.x_max, item.y_max = (float(v) for v in track.bbox)
            item.bearing_rad = float(track.bearing_rad)
            item.distance_m = float(track.distance_m)
            item.distance_source = track.distance_source
            if track.position is not None:
                item.position.x = float(track.position[0])
                item.position.y = float(track.position[1])
                item.position_frame = track.position_frame or self.frame_id
                var = 0.05 ** 2 if track.distance_source == "lidar" else 0.20 ** 2
                item.position_variance.x = var
                item.position_variance.y = var
            else:
                item.position_frame = ""
            msg.detections.append(item)
        self.pub_targets.publish(msg)


def main(args=None):
    rclpy.init(args=args)
    node = TargetDetectorNode()
    executor = MultiThreadedExecutor(num_threads=3)
    executor.add_node(node)
    try:
        executor.spin()
    except (KeyboardInterrupt, ExternalShutdownException):
        pass
    finally:
        node.destroy_node()
        executor.shutdown()
        if rclpy.ok():
            rclpy.shutdown()


if __name__ == "__main__":
    main()
