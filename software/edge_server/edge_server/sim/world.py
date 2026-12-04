"""仿真世界：2D 线段地图、射线测距、目标可见性。

不依赖 ROS；供 ``body_sim`` 之外的 ``sim_sensors_node`` 使用。
世界坐标固定为 ``map`` 系，房间 8m x 6m，含隔断和几个家具。
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Iterable, List, Optional, Sequence, Tuple

from ..core.pose_utils import Pose2D, wrap_angle


@dataclass(frozen=True)
class Segment:
    x1: float
    y1: float
    x2: float
    y2: float


@dataclass(frozen=True)
class Landmark:
    name: str
    label: str
    x: float
    y: float
    radius: float = 0.08
    height: float = 0.12
    moving: bool = False


@dataclass(frozen=True)
class PersonMotion:
    center_x: float
    center_y: float
    radius: float
    speed_rad_s: float


@dataclass(frozen=True)
class Visibility:
    x: float
    y: float
    bearing_rad: float
    distance_m: float


def _rect_segments(
    cx: float, cy: float, width: float, height: float
) -> List[Segment]:
    x0, x1 = cx - width / 2.0, cx + width / 2.0
    y0, y1 = cy - height / 2.0, cy + height / 2.0
    return [
        Segment(x0, y0, x1, y0),
        Segment(x1, y0, x1, y1),
        Segment(x1, y1, x0, y1),
        Segment(x0, y1, x0, y0),
    ]


class World:
    def __init__(
        self,
        segments: Sequence[Segment],
        landmarks: Sequence[Landmark],
        person_motion: Optional[PersonMotion] = None,
        range_min: float = 0.05,
        range_max: float = 8.0,
    ):
        self.segments = list(segments)
        self.landmarks = list(landmarks)
        self.person_motion = person_motion
        self.range_min = float(range_min)
        self.range_max = float(range_max)

    # ------------------------------------------------------------------ scan
    def raycast(
        self, x: float, y: float, angle: float, max_range: Optional[float] = None
    ) -> float:
        limit = self.range_max if max_range is None else float(max_range)
        dx, dy = math.cos(angle), math.sin(angle)
        best = limit
        for segment in self.segments:
            hit = _ray_segment(x, y, dx, dy, segment)
            if hit is not None and 0.0 < hit < best:
                best = hit
        return max(self.range_min, min(limit, best))

    def scan(
        self,
        pose: Pose2D,
        count: int = 360,
        angle_min: float = -math.pi,
        angle_max: float = math.pi,
        max_range: Optional[float] = None,
    ) -> List[float]:
        count = max(1, int(count))
        span = float(angle_max) - float(angle_min)
        step = span / count
        values: List[float] = []
        for index in range(count):
            angle = pose.yaw + float(angle_min) + index * step
            values.append(self.raycast(pose.x, pose.y, angle, max_range))
        return values

    # --------------------------------------------------------------- targets
    def landmark_position(
        self, landmark: Landmark, now: float = 0.0
    ) -> Tuple[float, float]:
        if landmark.moving and self.person_motion is not None:
            angle = self.person_motion.speed_rad_s * float(now)
            return (
                self.person_motion.center_x
                + self.person_motion.radius * math.cos(angle),
                self.person_motion.center_y
                + self.person_motion.radius * math.sin(angle),
            )
        return landmark.x, landmark.y

    def visibility(
        self,
        pose: Pose2D,
        landmark: Landmark,
        now: float = 0.0,
        fov_deg: float = 80.0,
        max_range: Optional[float] = None,
        omni: bool = False,
    ) -> Optional[Visibility]:
        tx, ty = self.landmark_position(landmark, now)
        dx, dy = tx - pose.x, ty - pose.y
        distance = math.hypot(dx, dy)
        limit = self.range_max if max_range is None else float(max_range)
        if distance < self.range_min or distance > limit:
            return None
        bearing = wrap_angle(math.atan2(dy, dx) - pose.yaw)
        if not omni and abs(bearing) > math.radians(max(1.0, float(fov_deg))) / 2.0:
            return None
        # 被墙/家具遮挡时不可见；留 5cm 容差避免目标贴着障碍物时抖动。
        if not omni:
            hit = self.raycast(pose.x, pose.y, pose.yaw + bearing, limit)
            if hit < distance - 0.05:
                return None
        return Visibility(tx, ty, bearing, distance)

    def visible_targets(
        self,
        pose: Pose2D,
        now: float = 0.0,
        fov_deg: float = 80.0,
        max_range: Optional[float] = None,
        omni_names: Iterable[str] = (),
    ) -> List[Tuple[Landmark, Visibility]]:
        omni = {str(name) for name in omni_names}
        result = []
        for landmark in self.landmarks:
            visibility = self.visibility(
                pose,
                landmark,
                now,
                fov_deg,
                max_range,
                omni=landmark.name in omni,
            )
            if visibility is not None:
                result.append((landmark, visibility))
        return result


def _ray_segment(
    px: float, py: float, dx: float, dy: float, segment: Segment
) -> Optional[float]:
    """射线 p + t*d 与线段求交；返回 t（米），无交点返回 None。"""
    sx, sy = segment.x2 - segment.x1, segment.y2 - segment.y1
    denom = dx * sy - dy * sx
    if abs(denom) < 1e-12:
        return None
    qx, qy = segment.x1 - px, segment.y1 - py
    t = (qx * sy - qy * sx) / denom
    u = (qx * dy - qy * dx) / denom
    if t < 0.0 or u < 0.0 or u > 1.0:
        return None
    return t


def build_room_world() -> World:
    """8m x 6m 房间：外牆 + 中间隔断 + 两个家具 + 四个目标。"""
    x0, x1, y0, y1 = -4.0, 4.0, -3.0, 3.0
    segments = [
        Segment(x0, y0, x1, y0),
        Segment(x1, y0, x1, y1),
        Segment(x1, y1, x0, y1),
        Segment(x0, y1, x0, y0),
        # 中间隔断，留 2.4m 的通道；拖鞋藏在左侧。
        Segment(-0.4, y0, -0.4, -1.2),
        Segment(-0.4, 1.2, -0.4, y1),
        # 两个家具/柱子
        *_rect_segments(2.2, 1.0, 0.6, 0.6),
        *_rect_segments(0.0, 1.9, 0.5, 0.5),
        # 左侧矮墙/柜子：把拖鞋挡在后面，逼出探索/建图路径。
        Segment(-3.0, 1.8, -1.0, 1.8),
    ]
    landmarks = [
        Landmark("cup", "cup", 1.4, 0.6, radius=0.06, height=0.12),
        Landmark("bottle", "bottle", 2.6, -1.2, radius=0.07, height=0.22),
        Landmark("slipper", "slipper", -2.0, 2.4, radius=0.10, height=0.08),
        Landmark(
            "person",
            "person",
            1.8,
            -1.2,
            radius=0.22,
            height=1.65,
            moving=True,
        ),
    ]
    person = PersonMotion(
        center_x=1.2, center_y=-1.2, radius=0.6, speed_rad_s=0.12
    )
    return World(segments, landmarks, person_motion=person)
