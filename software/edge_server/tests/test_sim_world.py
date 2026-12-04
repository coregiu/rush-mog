"""仿真世界测试：射线、遮挡、目标可见性、人的运动。"""

import math

from edge_server.core.pose_utils import Pose2D
from edge_server.sim.world import build_room_world


def test_raycast_room_and_obstacle():
    world = build_room_world()
    pose = Pose2D(0.0, 0.0, 0.0)
    # 正前方 4m 是外墙
    assert 3.8 < world.raycast(pose.x, pose.y, 0.0) <= 4.0
    # 正左方先碰到 (0,1.9) 的家具
    assert 1.4 < world.raycast(pose.x, pose.y, math.pi / 2.0) < 1.8
    # 正后方 4m 是外墙
    assert 3.8 < world.raycast(pose.x, pose.y, math.pi) <= 4.0


def test_visible_cup_and_hidden_slipper():
    world = build_room_world()
    pose = Pose2D(0.0, 0.0, 0.0)
    cup = next(item for item in world.landmarks if item.label == "cup")
    visible = world.visibility(pose, cup, fov_deg=80.0)
    assert visible is not None
    assert visible.distance_m > 1.0
    assert abs(visible.bearing_rad) < math.radians(40.0)

    slipper = next(item for item in world.landmarks if item.label == "slipper")
    # 从原点朝拖鞋方向看，也会被左侧矮墙挡住；FOV 放大后仍不可见。
    target_angle = math.atan2(slipper.y - pose.y, slipper.x - pose.x)
    looking = Pose2D(pose.x, pose.y, target_angle)
    assert world.visibility(looking, slipper, fov_deg=360.0) is None


def test_person_motion_and_visibility():
    world = build_room_world()
    person = next(item for item in world.landmarks if item.label == "person")
    p0 = world.landmark_position(person, now=0.0)
    p1 = world.landmark_position(person, now=10.0)
    assert p0 != p1

    pose = Pose2D(0.0, 0.0, 0.0)
    visible = world.visibility(pose, person, now=0.0, fov_deg=80.0)
    assert visible is not None
    assert visible.distance_m < 3.0


def test_visible_targets_contains_front_objects():
    world = build_room_world()
    pose = Pose2D(0.0, 0.0, 0.0)
    labels = {
        landmark.label
        for landmark, _ in world.visible_targets(pose, now=0.0, fov_deg=80.0)
    }
    assert "cup" in labels
    assert "person" in labels
    assert "slipper" not in labels
