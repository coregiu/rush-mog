"""“把东西拿给我”场景状态机（纯逻辑）。

组合关系（能力层可替换/降级）::

    search.object(目标)     找到并接近目标
        -> arm.pick         抓取（当前机械臂未接入 => 场景降级为“只找到”）
        -> navigation.navigate_to(delivery_pose)   回到主人/投放点
        -> arm.place        放下/递出
        -> speech.say       结果播报

机械臂能力在 :mod:`edge_server.core.skills` 里默认 ``enabled=false``，因此
当前实车会走“找到但还不会拿”的诚实降级路径；等机械臂节点接入后，只需把
``skills.arm.pick/arm.place.enabled`` 打开，场景编排不用改。
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum
from typing import Any, Dict, List, Mapping, Optional

from ..pose_utils import Pose2D
from .base import ScenarioBase
from .framework import (
    Intent,
    ScenarioContext,
    ScenarioEffect,
    ScenarioEvent,
    cancel_skill,
    call_skill,
    pose_from_data,
    speak,
)


class FetchState(str, Enum):
    IDLE = "idle"
    SEARCHING = "searching"
    AT_OBJECT = "at_object"
    PICKING = "picking"
    RETURNING = "returning"
    PLACING = "placing"
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    CANCELED = "canceled"

    @property
    def active(self) -> bool:
        return self in (
            FetchState.SEARCHING,
            FetchState.AT_OBJECT,
            FetchState.PICKING,
            FetchState.RETURNING,
            FetchState.PLACING,
        )


@dataclass
class FetchConfig:
    standoff_distance: float = 0.6
    max_duration_sec: float = 300.0
    search_timeout_sec: float = 120.0
    min_confidence: float = 0.5
    action_timeout_sec: float = 30.0
    arm_pick_skill: str = "arm.pick"
    arm_place_skill: str = "arm.place"
    announce_start: bool = True
    announce_milestones: bool = True


class FetchObjectScenario(ScenarioBase):
    name = "fetch_object"
    required_skills = ("search.object", "navigation.navigate_to")
    optional_skills = ("arm.pick", "arm.place")
    emergency_speech = "已急停，停止取物。"
    cancel_default_speech = "好的，不拿了。"

    def __init__(
        self,
        cfg: Optional[FetchConfig] = None,
        delivery_pose: Optional[Pose2D] = None,
    ):
        super().__init__()
        self.cfg = cfg or FetchConfig()
        self.delivery_pose = delivery_pose
        self.state = FetchState.IDLE
        self.target_label = ""
        self.display_name = ""
        self.target_pose: Optional[Pose2D] = None
        self.approach_pose: Optional[Pose2D] = None
        self._arm_available = False

    # ------------------------------------------------------------------ state
    def status(self, now: float = 0.0) -> Dict[str, Any]:
        target = self.target_pose
        return self._status_dict(
            now,
            target=[target.x, target.y] if target is not None else None,
            nav_active=bool(self._nav_active),
            search_active=bool(self._search_active),
            arm_available=bool(self._arm_available),
        )

    # ------------------------------------------------------------------ input
    def start(
        self, intent: Intent, now: float = 0.0, ctx: Optional[ScenarioContext] = None
    ) -> List[ScenarioEffect]:
        now = float(now)
        label = str(intent.target_label or "").strip()
        if not label:
            if self.active:
                self.detail = "missing target; current fetch continues"
                return [speak("你要我拿什么？当前取物任务继续。")]
            self.state = FetchState.IDLE
            self.detail = "missing target"
            return [speak("你要我拿什么东西？请说，把某某拿给我。")]

        effects: List[ScenarioEffect] = []
        if self.active:
            effects.extend(self._cancel_calls("fetch canceled"))
        self._reset(now)
        self.target_label = label
        self.display_name = str(intent.display_name or label)
        self.last_utterance = str(intent.raw_text or f"拿{label}")
        self._arm_available = bool(
            ctx is not None
            and ctx.skills is not None
            and ctx.skills.has(self.cfg.arm_pick_skill)
            and ctx.skills.has(self.cfg.arm_place_skill)
        )
        self.state = FetchState.SEARCHING
        self.detail = "searching for object"
        self.search_state = "starting"
        self._begin_search(now, "fetch")
        if self.cfg.announce_start:
            effects.append(speak(f"好的，我去把{self.display_name}拿过来。"))
        effects.append(
            call_skill(
                "search.object",
                target_label=self.target_label,
                min_confidence=self.cfg.min_confidence,
                max_duration=self.cfg.search_timeout_sec,
                standoff_distance=self.cfg.standoff_distance,
                explore_if_not_found=True,
                save_map=False,
                task_id=self._search_id,
            )
        )
        return effects

    def handle_event(
        self, event: ScenarioEvent, now: float = 0.0
    ) -> List[ScenarioEffect]:
        now = float(now)
        data: Dict[str, Any] = dict(event.data or {})
        if event.name == "search.status":
            if self.state != FetchState.SEARCHING:
                return []
            if not self._is_current_search(data):
                return []
            self.search_state = str(data.get("state") or "")
            if data.get("detail"):
                self.detail = str(data.get("detail"))
            return self._on_search_feedback()
        if event.name == "search.result":
            return self._on_search_result(data, now)
        if event.name == "search.start_failed":
            if self.state != FetchState.SEARCHING:
                return []
            if not self._is_current_search(data):
                return []
            return self._fail(
                f"search unavailable: {data.get('reason') or ''}",
                now,
                "取物功能还没准备好，请检查目标检测和导航。",
            )
        if event.name == "skill.result":
            return self._on_skill_result(data, now)
        if event.name == "nav.result":
            return self._on_nav_result(data, now)
        if event.name == "pose":
            pose = pose_from_data(data)
            if pose is not None:
                self.updated_at = now
            return []
        return []

    def tick(self, now: float = 0.0) -> List[ScenarioEffect]:
        now = float(now)
        if not self.active:
            return []
        if self._max_duration_expired(now):
            return self._fail("fetch timeout", now, "取物时间到了，先停下了。")
        if self.state == FetchState.SEARCHING:
            if self._search_timeout_expired(now, 5.0):
                return self._fail(
                    "object search timeout",
                    now,
                    f"没找到{self.display_name}，先停下了。",
                )
            return []
        if self.state in (FetchState.PICKING, FetchState.PLACING):
            if (
                self._arm_started_at > 0.0
                and now - self._arm_started_at > self.cfg.action_timeout_sec
            ):
                return self._fail(
                    "arm action timeout", now, "机械臂没有响应，先停下了。"
                )
        return []

    # --------------------------------------------------------------- internal
    def _reset(self, now: float) -> None:
        super()._reset_lifecycle(now)
        self.target_pose = None
        self.approach_pose = None

    def _cancel_calls(self, reason: str = "fetch canceled") -> List[ScenarioEffect]:
        effects = super()._cancel_calls(reason)
        if self.state == FetchState.PICKING:
            effects.append(cancel_skill(self.cfg.arm_pick_skill, reason))
        if self.state == FetchState.PLACING:
            effects.append(cancel_skill(self.cfg.arm_place_skill, reason))
        return effects

    def _on_search_feedback(self) -> List[ScenarioEffect]:
        if not self.cfg.announce_milestones:
            return []
        if self.search_state == "confirming" and self._milestone("confirming"):
            return [speak(f"好像看到{self.display_name}了，我确认一下。")]
        if self.search_state == "approaching" and self._milestone("approaching"):
            return [speak(f"确认是{self.display_name}，正在靠近。")]
        return []

    def _on_search_result(
        self, data: Mapping[str, Any], now: float
    ) -> List[ScenarioEffect]:
        if self.state != FetchState.SEARCHING:
            return []
        if data.get("canceled") or not self._is_current_search(data):
            return []
        self._search_active = False
        if not bool(data.get("found")):
            return self._fail(
                str(data.get("info") or "search failed"),
                now,
                f"没找到{self.display_name}。",
            )

        self.confidence = float(data.get("confidence") or 0.0)
        self.target_pose = pose_from_data(data, "target_pose")
        self.approach_pose = pose_from_data(data, "approach_pose")
        self.state = FetchState.AT_OBJECT
        self.detail = "object found"

        if not self._arm_available:
            # 诚实降级：不能假装抓取成功。
            return self._fail(
                "arm.pick unavailable",
                now,
                f"找到{self.display_name}了，但机械臂还没接入，我先停在它旁边。",
            )

        self.state = FetchState.PICKING
        self.detail = f"picking {self.target_label}"
        self._arm_started_at = now
        params: Dict[str, Any] = {"target_label": self.target_label}
        if self.target_pose is not None:
            params.update(
                {
                    "x": self.target_pose.x,
                    "y": self.target_pose.y,
                    "yaw": self.target_pose.yaw,
                    "frame_id": self.target_pose.frame_id,
                }
            )
        return [call_skill(self.cfg.arm_pick_skill, **params)]

    def _on_skill_result(
        self, data: Mapping[str, Any], now: float
    ) -> List[ScenarioEffect]:
        skill = str(data.get("skill") or "")
        ok = bool(data.get("ok"))
        if skill == self.cfg.arm_pick_skill:
            if self.state != FetchState.PICKING:
                return []
            self._arm_started_at = 0.0
            if not ok:
                return self._fail(
                    str(data.get("detail") or "arm pick failed"),
                    now,
                    f"没抓到{self.display_name}，先停下了。",
                )
            if self.delivery_pose is None:
                return self._fail(
                    "delivery pose not configured",
                    now,
                    f"拿到{self.display_name}了，但不知道要送到哪，请先配置回家点。",
                )
            self.state = FetchState.RETURNING
            self.detail = "returning to owner"
            self._begin_nav(now, "fetch")
            return [
                speak(f"拿到{self.display_name}了，给你送过去。"),
                call_skill(
                    "navigation.navigate_to",
                    x=self.delivery_pose.x,
                    y=self.delivery_pose.y,
                    yaw=self.delivery_pose.yaw,
                    frame_id=self.delivery_pose.frame_id or "map",
                    tolerance_xy=0.30,
                    tolerance_yaw=0.60,
                    timeout_sec=120.0,
                    avoid_obstacles=True,
                    goal_id=self._nav_id,
                ),
            ]
        if skill == self.cfg.arm_place_skill:
            if self.state != FetchState.PLACING:
                return []
            self._arm_started_at = 0.0
            if not ok:
                return self._fail(
                    str(data.get("detail") or "arm place failed"),
                    now,
                    f"东西没放稳，请过来拿一下{self.display_name}。",
                )
            self._mark_succeeded(now, "delivered")
            return [speak(f"{self.display_name}拿来了。")]
        return []

    def _on_nav_result(
        self, data: Mapping[str, Any], now: float
    ) -> List[ScenarioEffect]:
        if self.state != FetchState.RETURNING or not self._nav_active:
            return []
        if not self._is_current_nav(data):
            return []
        self._nav_active = False
        if not bool(data.get("success")):
            return self._fail(
                str(data.get("info") or "return navigation failed"),
                now,
                "回来的路上过不去，先停下了。",
            )
        self.state = FetchState.PLACING
        self.detail = "placing object"
        self._arm_started_at = now
        return [
            call_skill(
                self.cfg.arm_place_skill,
                target_label=self.target_label,
                display_name=self.display_name,
            )
        ]
