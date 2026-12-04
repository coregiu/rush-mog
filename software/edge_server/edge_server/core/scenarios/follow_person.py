"""“跟着我”场景状态机（纯逻辑，不依赖 ROS）。

它只组合现有能力：

- ``search.object``：把人找出来（探索/确认/接近由能力层完成）；
- ``perception.targets``：持续收到人的 map 系观测；
- ``navigation.navigate_to``：每次把“人前方 standoff 米”作为导航目标；
- ``speech.say``：开始/跟丢/恢复/取消时播报。

真正的速度仲裁、避障、急停仍在 L1/L2（safety_manager / velocity_mux /
navigation_node）；本模块不发布 ``/cmd_vel``。
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from enum import Enum
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

from ..pose_utils import Pose2D
from ..target_localizer import approach_pose
from .framework import (
    Intent,
    ScenarioContext,
    ScenarioEffect,
    ScenarioEvent,
    cancel_skill,
    call_skill,
    finite_xy,
    pose_from_data,
    speak,
)


class FollowState(str, Enum):
    IDLE = "idle"
    SEARCHING = "searching"
    FOLLOWING = "following"
    LOST = "lost"
    FAILED = "failed"
    CANCELED = "canceled"

    @property
    def active(self) -> bool:
        return self in (
            FollowState.SEARCHING,
            FollowState.FOLLOWING,
            FollowState.LOST,
        )


@dataclass
class FollowConfig:
    target_label: str = "person"
    display_name: str = "你"
    standoff_distance: float = 1.2
    stop_distance: float = 0.8
    lost_timeout_sec: float = 3.0
    nav_restart_distance: float = 1.0
    nav_max_age_sec: float = 8.0
    nav_timeout_sec: float = 8.0
    replan_interval_sec: float = 1.0
    replan_distance: float = 0.5
    retry_after_sec: float = 2.0
    cancel_grace_sec: float = 3.0
    search_timeout_sec: float = 60.0
    max_duration_sec: float = 1800.0
    min_confidence: float = 0.5
    confirm_hits: int = 2
    goal_tolerance_xy: float = 0.30
    goal_tolerance_yaw: float = 0.50
    announce_start: bool = True
    announce_milestones: bool = True
    announce_progress_sec: float = 30.0


class FollowPersonScenario:
    name = "follow_person"
    required_skills = ("search.object", "navigation.navigate_to")
    optional_skills = ()
    emergency_speech = "已急停，停止跟随。"

    def __init__(
        self,
        cfg: Optional[FollowConfig] = None,
        display_name: Optional[str] = None,
    ):
        self.cfg = cfg or FollowConfig()
        self.display_name = str(display_name or self.cfg.display_name or "你")
        self.state = FollowState.IDLE
        self.detail = "idle"
        self.search_state = ""
        self.confidence = 0.0
        self.target: Optional[Tuple[float, float]] = None
        self.track_id = ""
        self.last_utterance = ""
        self.started_at = 0.0
        self.finished_at = 0.0
        self.updated_at = 0.0
        self.last_seen = 0.0
        self.last_progress_at = 0.0
        self._pose: Optional[Pose2D] = None
        self._streak = 0
        self._streak_track = ""
        self._search_active = False
        self._search_started_at = 0.0
        self._search_counter = 0
        self._search_id = ""
        self._nav_counter = 0
        self._nav_id = ""
        self._nav_active = False
        self._nav_goal: Optional[Pose2D] = None
        self._nav_started_at = 0.0
        self._last_nav_issued = 0.0
        self._last_nav_failure = -1.0e9
        self._pending_goal: Optional[Pose2D] = None
        self._nav_canceled_at = 0.0
        self._lost_since = 0.0
        self._milestones: set[str] = set()

    # ------------------------------------------------------------------ state
    @property
    def active(self) -> bool:
        return self.state.active

    def status(self, now: float = 0.0) -> Dict[str, Any]:
        now = float(now)
        end = self.finished_at if self.finished_at > 0.0 else now
        elapsed = max(0.0, end - self.started_at) if self.started_at > 0.0 else 0.0
        distance = self._target_distance()
        return {
            "scenario": self.name,
            "state": self.state.value,
            "active": self.active,
            "target_label": self.cfg.target_label,
            "display_name": self.display_name,
            "detail": self.detail,
            "search_state": self.search_state,
            "elapsed_sec": elapsed,
            "confidence": float(self.confidence),
            "target": list(self.target) if self.target is not None else None,
            "distance_m": distance,
            "nav_active": bool(self._nav_active),
            "search_active": bool(self._search_active),
            "last_utterance": self.last_utterance,
        }

    # ------------------------------------------------------------------ input
    def start(
        self, intent: Intent, now: float = 0.0, ctx: Optional[ScenarioContext] = None
    ) -> List[ScenarioEffect]:
        del ctx  # required_skills 已由运行时校验
        now = float(now)
        effects: List[ScenarioEffect] = []
        if self.active:
            effects.extend(self._cancel_calls())
        self._reset(now)
        self.last_utterance = str(intent.raw_text or "跟着我")
        self.state = FollowState.SEARCHING
        self.detail = "searching for person"
        self.search_state = "starting"
        self._start_search(now)
        if self.cfg.announce_start:
            effects.append(speak("好的，我来跟着你。"))
        effects.append(self._search_call())
        return effects

    def handle_event(
        self, event: ScenarioEvent, now: float = 0.0
    ) -> List[ScenarioEffect]:
        now = float(now)
        data: Dict[str, Any] = dict(event.data or {})
        if event.name == "search.status":
            if self.state not in (FollowState.SEARCHING, FollowState.LOST):
                return []
            if not self._is_current_search(data):
                return []
            self.search_state = str(data.get("state") or "")
            if data.get("detail"):
                self.detail = str(data.get("detail"))
            return self._on_search_feedback(now)
        if event.name == "search.result":
            return self._on_search_result(data, now)
        if event.name == "search.start_failed":
            if self.state != FollowState.SEARCHING:
                return []
            if not self._is_current_search(data):
                return []
            self._search_active = False
            self.state = FollowState.FAILED
            self.detail = f"search unavailable: {data.get('reason') or ''}"
            self.finished_at = now
            self.updated_at = now
            return [speak("跟随功能还没准备好，请检查目标检测和导航。")]
        if event.name == "targets":
            return self._on_targets(data.get("observations") or [], now)
        if event.name == "pose":
            pose = pose_from_data(data)
            if pose is not None:
                self._pose = pose
            return []
        if event.name == "nav.result":
            return self._on_nav_result(data, now)
        if event.name == "search.started":
            self.search_state = "starting"
            return []
        return []

    def tick(self, now: float = 0.0) -> List[ScenarioEffect]:
        now = float(now)
        if not self.active:
            return []
        if (
            self.cfg.max_duration_sec > 0.0
            and now - self.started_at > self.cfg.max_duration_sec
        ):
            return self._fail("follow timeout", now, "跟随时间到了，先停下。")

        if self.state == FollowState.SEARCHING:
            if now - self._search_started_at > self.cfg.search_timeout_sec + 3.0:
                return self._fail("person search timeout", now, "没找到你，先停下了。")
            return []

        if self.state == FollowState.LOST:
            if now - self._lost_since > self.cfg.search_timeout_sec:
                return self._fail(
                    "person lost search timeout", now, "找不到你了，先停下了。"
                )
            return []

        if self.state != FollowState.FOLLOWING:
            return []

        if self.last_seen > 0.0 and now - self.last_seen > self.cfg.lost_timeout_sec:
            return self._enter_lost(now)

        if self.target is None:
            return []
        if self._pose is None:
            self.detail = "waiting for robot pose"
            return []

        distance = self._target_distance()
        if distance is not None and distance <= self.cfg.stop_distance:
            self.detail = f"close enough ({distance:.2f} m)"
            if self._nav_active:
                self._pending_goal = None
                self._nav_canceled_at = now
                self._nav_active = False
                self._nav_goal = None
                return [cancel_skill("navigation.navigate_to", "close enough")]
            return []

        goal = approach_pose(self.target, self._pose, self.cfg.standoff_distance)
        effects = self._control_navigation(goal, now)
        if not effects and self._should_announce_progress(now):
            effects.append(speak("我还在跟着你。"))
        return effects

    def cancel(
        self, reason: str, now: float = 0.0, speech: str = ""
    ) -> List[ScenarioEffect]:
        if not self.active:
            return []
        effects = self._cancel_calls()
        self.state = FollowState.CANCELED
        self.detail = f"canceled: {reason}"
        self.finished_at = float(now)
        self.updated_at = float(now)
        effects.append(speak(speech or "好的，不跟了。"))
        return effects

    # --------------------------------------------------------------- internal
    def _reset(self, now: float) -> None:
        self.state = FollowState.IDLE
        self.detail = "idle"
        self.search_state = ""
        self.confidence = 0.0
        self.target = None
        self.track_id = ""
        self.started_at = float(now)
        self.finished_at = 0.0
        self.updated_at = float(now)
        self.last_seen = 0.0
        self.last_progress_at = float(now)
        self._streak = 0
        self._streak_track = ""
        self._search_active = False
        self._search_started_at = 0.0
        self._search_id = ""
        self._nav_active = False
        self._nav_goal = None
        self._nav_id = ""
        self._nav_started_at = 0.0
        self._last_nav_issued = 0.0
        self._last_nav_failure = -1.0e9
        self._pending_goal = None
        self._nav_canceled_at = 0.0
        self._lost_since = 0.0
        self._milestones.clear()

    def _cancel_calls(self) -> List[ScenarioEffect]:
        effects: List[ScenarioEffect] = []
        if self._search_active:
            effects.append(cancel_skill("search.object", "follow canceled"))
        if self._nav_active:
            effects.append(cancel_skill("navigation.navigate_to", "follow canceled"))
        self._search_active = False
        self._nav_active = False
        self._nav_goal = None
        self._pending_goal = None
        return effects

    def _start_search(self, now: float) -> None:
        self._search_counter += 1
        self._search_id = f"follow_search_{self._search_counter}"
        self._search_active = True
        self._search_started_at = float(now)

    def _search_call(self) -> ScenarioEffect:
        return call_skill(
            "search.object",
            target_label=self.cfg.target_label,
            min_confidence=self.cfg.min_confidence,
            max_duration=self.cfg.search_timeout_sec,
            standoff_distance=self.cfg.standoff_distance,
            explore_if_not_found=True,
            save_map=False,
            task_id=self._search_id,
        )

    def _on_search_feedback(self, now: float) -> List[ScenarioEffect]:
        del now
        if self.state != FollowState.SEARCHING:
            return []
        if (
            self.cfg.announce_milestones
            and self.search_state in ("confirming", "approaching")
            and "search_seen" not in self._milestones
        ):
            self._milestones.add("search_seen")
            return [speak("看到你了，我马上跟过来。")]
        return []

    def _on_search_result(
        self, data: Mapping[str, Any], now: float
    ) -> List[ScenarioEffect]:
        if self.state not in (FollowState.SEARCHING, FollowState.LOST):
            return []
        if data.get("canceled") or not self._is_current_search(data):
            return []
        self._search_active = False
        if not self.active:
            return []
        found = bool(data.get("found"))
        if not found:
            return self._fail(
                str(data.get("info") or "search failed"),
                now,
                "没找到你，先停下了。",
            )
        was_lost = self.state == FollowState.LOST
        self.state = FollowState.FOLLOWING
        self.detail = "person found, starting follow"
        self.confidence = float(data.get("confidence") or self.confidence or 0.0)
        self.last_seen = now
        target = pose_from_data(data, "target_pose")
        if target is not None and target.frame_id in ("", "map"):
            self.target = target.xy
        if was_lost:
            return [speak("找到你了，继续跟着。")]
        if "found" not in self._milestones:
            self._milestones.add("found")
            return [speak("找到你了，跟上了。")]
        return []

    def _on_targets(
        self, observations: Sequence[Mapping[str, Any]], now: float
    ) -> List[ScenarioEffect]:
        if not self.active:
            return []
        best: Optional[Mapping[str, Any]] = None
        best_score = -1.0
        for item in observations:
            if not isinstance(item, Mapping):
                continue
            if str(item.get("label") or "") != self.cfg.target_label:
                continue
            confidence = float(item.get("confidence") or 0.0)
            if confidence < self.cfg.min_confidence:
                continue
            frame = str(item.get("frame_id") or "map")
            if frame not in ("", "map"):
                # 没有 map 系位置就无法安全跟随；宁可跟丢后重搜。
                continue
            if not finite_xy(item.get("x"), item.get("y")):
                continue
            if confidence > best_score:
                best_score = confidence
                best = item

        if best is None:
            return []
        self.last_seen = now

        track_id = str(best.get("track_id") or "")
        if track_id and track_id == self._streak_track:
            self._streak += 1
        else:
            self._streak_track = track_id
            self._streak = 1
        self.target = (float(best.get("x")), float(best.get("y")))
        self.track_id = track_id
        self.confidence = float(best.get("confidence") or 0.0)
        self.updated_at = now

        if self.state == FollowState.SEARCHING:
            if self._streak < max(1, int(self.cfg.confirm_hits)):
                return []
            self.state = FollowState.FOLLOWING
            self.detail = "person seen, follow started"
            self._search_active = False
            effects = [cancel_skill("search.object", "person seen")]
            if self.cfg.announce_milestones and "seen" not in self._milestones:
                self._milestones.add("seen")
                effects.append(speak("看到你了，跟上了。"))
            return effects
        if self.state == FollowState.LOST:
            self.state = FollowState.FOLLOWING
            self.detail = "person found again"
            self._lost_since = 0.0
            self._search_active = False
            return [
                cancel_skill("search.object", "person seen again"),
                speak("找到你了，继续跟着。"),
            ]
        return []

    def _on_nav_result(
        self, data: Mapping[str, Any], now: float
    ) -> List[ScenarioEffect]:
        goal_id = str(data.get("goal_id") or "")
        if goal_id and self._nav_id and goal_id != self._nav_id:
            # 旧 goal 的迟到结果：不能影响当前跟随决策。
            return []
        if not self._nav_active:
            # 迟到的结果（例如取消后的旧 goal）不改变当前决策。
            return []
        last_goal = self._nav_goal
        self._nav_active = False
        success = bool(data.get("success"))
        if success:
            # 保留已到达的 goal：目标没明显移动时不要反复发同一个小目标。
            self._nav_goal = last_goal
            self.detail = "caught up"
        else:
            self._nav_goal = None
            info = str(data.get("info") or "")
            canceled = bool(data.get("canceled")) or info == "canceled"
            if canceled:
                # 主动取消（重规划/停止）不是能力失败，应立即发新目标。
                self.detail = "navigation canceled, replanning"
            else:
                self._last_nav_failure = now
                self.detail = f"navigation failed: {info or 'unknown'}"
        pending = self._pending_goal
        self._pending_goal = None
        if (
            pending is not None
            and self.state == FollowState.FOLLOWING
            and self.last_seen > 0.0
            and now - self.last_seen <= self.cfg.lost_timeout_sec
            and now - self._last_nav_failure >= self.cfg.retry_after_sec
        ):
            self._issue_nav(pending, now)
            return [self._nav_call(pending)]
        return []

    def _control_navigation(
        self, goal: Pose2D, now: float
    ) -> List[ScenarioEffect]:
        if self._nav_active:
            if self._pending_goal is not None:
                # 等服务端确认取消；超时则强制发新目标（旧目标大概率已结束）。
                if now - self._nav_canceled_at > self.cfg.cancel_grace_sec:
                    self._nav_active = False
                    self._pending_goal = None
                else:
                    return []
            if self._nav_goal is not None:
                moved = math.hypot(
                    goal.x - self._nav_goal.x, goal.y - self._nav_goal.y
                )
                if (
                    moved > self.cfg.nav_restart_distance
                    or now - self._nav_started_at > self.cfg.nav_max_age_sec
                ):
                    return self._request_replan(goal, now)
            return []

        if now - self._last_nav_failure < self.cfg.retry_after_sec:
            return []
        if (
            self._last_nav_issued > 0.0
            and now - self._last_nav_issued < self.cfg.replan_interval_sec
        ):
            return []
        if self._nav_goal is not None and math.hypot(
            goal.x - self._nav_goal.x, goal.y - self._nav_goal.y
        ) < self.cfg.replan_distance:
            # 已经站在上一次的目标附近，且人没有明显移动：保持距离，不反复发 goal。
            return []
        self._issue_nav(goal, now)
        return [self._nav_call(goal)]

    def _request_replan(self, goal: Pose2D, now: float) -> List[ScenarioEffect]:
        self._pending_goal = goal
        self._nav_canceled_at = now
        self.detail = "replanning follow goal"
        return [cancel_skill("navigation.navigate_to", "follow replan")]

    def _issue_nav(self, goal: Pose2D, now: float) -> None:
        self._nav_counter += 1
        self._nav_id = f"follow_nav_{self._nav_counter}"
        self._nav_active = True
        self._nav_goal = goal
        self._nav_started_at = now
        self._last_nav_issued = now
        self._pending_goal = None
        self.detail = f"following to ({goal.x:.2f}, {goal.y:.2f})"

    def _nav_call(self, goal: Pose2D) -> ScenarioEffect:
        return call_skill(
            "navigation.navigate_to",
            x=goal.x,
            y=goal.y,
            yaw=goal.yaw,
            frame_id="map",
            tolerance_xy=self.cfg.goal_tolerance_xy,
            tolerance_yaw=self.cfg.goal_tolerance_yaw,
            timeout_sec=self.cfg.nav_timeout_sec,
            avoid_obstacles=True,
            goal_id=self._nav_id,
        )

    def _enter_lost(self, now: float) -> List[ScenarioEffect]:
        self.state = FollowState.LOST
        self._lost_since = now
        self.detail = "person lost, searching"
        self._start_search(now)
        effects: List[ScenarioEffect] = []
        if self._nav_active:
            self._pending_goal = None
            self._nav_active = False
            self._nav_goal = None
            effects.append(cancel_skill("navigation.navigate_to", "person lost"))
        effects.append(self._search_call())
        effects.append(speak("跟丢了，我正在找你。"))
        return effects

    def _fail(
        self, reason: str, now: float, speech: str
    ) -> List[ScenarioEffect]:
        effects = self._cancel_calls()
        self.state = FollowState.FAILED
        self.detail = str(reason or "failed")
        self.finished_at = float(now)
        self.updated_at = float(now)
        effects.append(speak(speech))
        return effects

    def _is_current_search(self, data: Mapping[str, Any]) -> bool:
        task_id = str(data.get("task_id") or "")
        return not task_id or not self._search_id or task_id == self._search_id

    def _should_announce_progress(self, now: float) -> bool:
        if self.cfg.announce_progress_sec <= 0.0:
            return False
        if now - self.last_progress_at < self.cfg.announce_progress_sec:
            return False
        self.last_progress_at = now
        return True

    def _target_distance(self) -> Optional[float]:
        if self.target is None or self._pose is None:
            return None
        return math.hypot(
            self.target[0] - self._pose.x, self.target[1] - self._pose.y
        )
