"""统一 Action Goal 构造与默认参数。

``skill_executor``、``task_manager_node``、``object_search_node`` 此前各自
复制 SearchObject / Explore / NavigateTo 的字段组装和默认值；这里集中为
一个 Goal 工厂和 ``ActionGoalDefaults`` 参数模型。
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Any, Mapping, Optional

from .pose_utils import Pose2D, make_pose_stamped

DEFAULT_SEARCH_MIN_CONFIDENCE = 0.5
DEFAULT_SEARCH_MAX_DURATION = 300.0
DEFAULT_SEARCH_STANDOFF_DISTANCE = 0.6
DEFAULT_EXPLORE_MAX_DURATION = 300.0
DEFAULT_EXPLORE_TARGET_COVERAGE = 0.9
DEFAULT_NAV_TOLERANCE_XY = 0.20
DEFAULT_NAV_TOLERANCE_YAW = 0.35
DEFAULT_NAV_TIMEOUT_SEC = 60.0


@dataclass(frozen=True)
class ActionGoalDefaults:
    """三类 Action 的统一默认参数（可由配置覆盖）。"""

    search_min_confidence: float = DEFAULT_SEARCH_MIN_CONFIDENCE
    search_max_duration: float = DEFAULT_SEARCH_MAX_DURATION
    search_standoff_distance: float = DEFAULT_SEARCH_STANDOFF_DISTANCE
    search_explore_if_not_found: bool = True
    search_save_map: bool = False
    search_stop_on_target: bool = False
    explore_max_duration: float = DEFAULT_EXPLORE_MAX_DURATION
    explore_target_coverage: float = DEFAULT_EXPLORE_TARGET_COVERAGE
    nav_tolerance_xy: float = DEFAULT_NAV_TOLERANCE_XY
    nav_tolerance_yaw: float = DEFAULT_NAV_TOLERANCE_YAW
    nav_timeout_sec: float = DEFAULT_NAV_TIMEOUT_SEC
    nav_avoid_obstacles: bool = True


def _now_ms() -> int:
    return int(time.time() * 1000)


def build_search_object_goal(
    *,
    task_id: str = "",
    target_label: str = "",
    min_confidence: float = DEFAULT_SEARCH_MIN_CONFIDENCE,
    max_duration: float = DEFAULT_SEARCH_MAX_DURATION,
    standoff_distance: float = DEFAULT_SEARCH_STANDOFF_DISTANCE,
    explore_if_not_found: bool = True,
    save_map: bool = False,
    stop_on_target: bool = False,
):
    from custom_msgs.action import SearchObject

    goal = SearchObject.Goal()
    goal.task_id = str(task_id or f"search_{_now_ms()}")
    goal.target_label = str(target_label or "")
    goal.min_confidence = float(min_confidence)
    goal.max_duration = float(max_duration)
    goal.standoff_distance = float(standoff_distance)
    goal.explore_if_not_found = bool(explore_if_not_found)
    goal.save_map = bool(save_map)
    goal.stop_on_target = bool(stop_on_target)
    return goal


def build_explore_goal(
    *,
    mission_id: str = "",
    max_duration: float = DEFAULT_EXPLORE_MAX_DURATION,
    target_coverage: float = DEFAULT_EXPLORE_TARGET_COVERAGE,
):
    from custom_msgs.action import Explore

    goal = Explore.Goal()
    goal.mission_id = str(mission_id or f"explore_{_now_ms()}")
    goal.max_duration = float(max_duration)
    goal.target_coverage = float(target_coverage)
    return goal


def build_navigate_goal(
    *,
    target_pose: Pose2D,
    goal_id: str = "",
    stamp=None,
    tolerance_xy: float = DEFAULT_NAV_TOLERANCE_XY,
    tolerance_yaw: float = DEFAULT_NAV_TOLERANCE_YAW,
    timeout_sec: float = DEFAULT_NAV_TIMEOUT_SEC,
    avoid_obstacles: bool = True,
):
    from custom_msgs.action import NavigateTo

    goal = NavigateTo.Goal()
    goal.target_pose = make_pose_stamped(
        target_pose.frame_id or "map", target_pose, stamp
    )
    goal.tolerance_xy = float(tolerance_xy)
    goal.tolerance_yaw = float(tolerance_yaw)
    goal.timeout_sec = float(timeout_sec)
    goal.goal_id = str(goal_id or f"nav_{_now_ms()}")
    goal.avoid_obstacles = bool(avoid_obstacles)
    return goal


def build_action_goal(
    skill: str,
    params: Mapping[str, Any],
    *,
    stamp=None,
    defaults: Optional[ActionGoalDefaults] = None,
) -> Any:
    """按 skill 名称统一构造 Action Goal（供 RosSkillExecutor 使用）。"""
    cfg = defaults or ActionGoalDefaults()
    data = dict(params or {})
    if skill == "search.object":
        return build_search_object_goal(
            task_id=str(
                data.get("task_id") or f"scenario_search_{_now_ms()}"
            ),
            target_label=str(data.get("target_label") or ""),
            min_confidence=float(
                data.get("min_confidence", cfg.search_min_confidence)
            ),
            max_duration=float(
                data.get("max_duration", cfg.search_max_duration)
            ),
            standoff_distance=float(
                data.get("standoff_distance", cfg.search_standoff_distance)
            ),
            explore_if_not_found=bool(
                data.get(
                    "explore_if_not_found",
                    cfg.search_explore_if_not_found,
                )
            ),
            save_map=bool(data.get("save_map", cfg.search_save_map)),
            stop_on_target=bool(
                data.get("stop_on_target", cfg.search_stop_on_target)
            ),
        )
    if skill == "search.explore":
        return build_explore_goal(
            mission_id=str(
                data.get("mission_id") or f"scenario_explore_{_now_ms()}"
            ),
            max_duration=float(
                data.get("max_duration", cfg.explore_max_duration)
            ),
            target_coverage=float(
                data.get("target_coverage", cfg.explore_target_coverage)
            ),
        )
    if skill == "navigation.navigate_to":
        frame_id = str(data.get("frame_id") or "map")
        pose = Pose2D(
            float(data.get("x", 0.0)),
            float(data.get("y", 0.0)),
            float(data.get("yaw", 0.0)),
            frame_id,
        )
        return build_navigate_goal(
            target_pose=pose,
            goal_id=str(data.get("goal_id") or f"scenario_nav_{_now_ms()}"),
            stamp=stamp,
            tolerance_xy=float(
                data.get("tolerance_xy", cfg.nav_tolerance_xy)
            ),
            tolerance_yaw=float(
                data.get("tolerance_yaw", cfg.nav_tolerance_yaw)
            ),
            timeout_sec=float(data.get("timeout_sec", cfg.nav_timeout_sec)),
            avoid_obstacles=bool(
                data.get("avoid_obstacles", cfg.nav_avoid_obstacles)
            ),
        )
    raise ValueError(f"unsupported action skill: {skill}")


__all__ = [
    "ActionGoalDefaults",
    "DEFAULT_EXPLORE_MAX_DURATION",
    "DEFAULT_EXPLORE_TARGET_COVERAGE",
    "DEFAULT_NAV_TIMEOUT_SEC",
    "DEFAULT_NAV_TOLERANCE_XY",
    "DEFAULT_NAV_TOLERANCE_YAW",
    "DEFAULT_SEARCH_MAX_DURATION",
    "DEFAULT_SEARCH_MIN_CONFIDENCE",
    "DEFAULT_SEARCH_STANDOFF_DISTANCE",
    "build_action_goal",
    "build_explore_goal",
    "build_navigate_goal",
    "build_search_object_goal",
]
