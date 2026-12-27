"""场景状态机公共基类与统一状态模型。

find_object / follow_person / fetch_object 共用生命周期时间戳、搜索/导航
调用账本、取消/失败/超时样板与 ``ScenarioStatus`` 字典结构；具体业务
转移仍留在各自场景文件中。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Mapping, Optional

from .framework import ScenarioEffect, cancel_skill, speak


@dataclass(frozen=True)
class ScenarioStatus:
    """所有场景统一的 ``status()`` 快照结构。"""

    scenario: str
    state: str
    active: bool
    target_label: str = ""
    display_name: str = ""
    detail: str = ""
    search_state: str = ""
    elapsed_sec: float = 0.0
    confidence: float = 0.0
    last_utterance: str = ""
    extra: Mapping[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "scenario": self.scenario,
            "state": self.state,
            "active": bool(self.active),
            "target_label": self.target_label,
            "display_name": self.display_name,
            "detail": self.detail,
            "search_state": self.search_state,
            "elapsed_sec": float(self.elapsed_sec),
            "confidence": float(self.confidence),
            "last_utterance": self.last_utterance,
        }
        payload.update(dict(self.extra or {}))
        return payload


class ScenarioBase:
    """三个文本场景的公共生命周期与调用账本。"""

    name = ""
    emergency_speech = ""
    cancel_default_speech = "好的，已停止。"
    cancel_search_state = ""

    def __init__(self) -> None:
        self.state: Any = None
        self.detail = "idle"
        self.search_state = ""
        self.confidence = 0.0
        self.last_utterance = ""
        self.started_at = 0.0
        self.finished_at = 0.0
        self.updated_at = 0.0
        self.last_progress_at = 0.0
        self._milestones: set[str] = set()
        self._search_counter = 0
        self._search_id = ""
        self._search_active = False
        self._search_started_at = 0.0
        self._nav_counter = 0
        self._nav_id = ""
        self._nav_active = False
        self._nav_started_at = 0.0
        self._arm_started_at = 0.0

    # ------------------------------------------------------------------ state
    @property
    def active(self) -> bool:
        return bool(getattr(self.state, "active", False))

    def _state_named(self, name: str) -> Any:
        enum_cls = type(self.state)
        try:
            return enum_cls[name]
        except (KeyError, TypeError):
            return self.state

    def _elapsed(self, now: float) -> float:
        now = float(now)
        end = self.finished_at if self.finished_at > 0.0 else now
        return max(0.0, end - self.started_at) if self.started_at > 0.0 else 0.0

    def _status_dict(self, now: float, **extra: Any) -> Dict[str, Any]:
        return ScenarioStatus(
            scenario=self.name,
            state=getattr(self.state, "value", str(self.state)),
            active=bool(self.active),
            target_label=str(getattr(self, "target_label", "")),
            display_name=str(getattr(self, "display_name", "")),
            detail=self.detail,
            search_state=self.search_state,
            elapsed_sec=self._elapsed(now),
            confidence=float(self.confidence),
            last_utterance=self.last_utterance,
            extra=extra,
        ).to_dict()

    # -------------------------------------------------------------- lifecycle
    def _begin_run(self, now: float) -> None:
        self.started_at = float(now)
        self.finished_at = 0.0
        self.updated_at = float(now)
        self.last_progress_at = float(now)
        self._milestones.clear()

    def _reset_lifecycle(self, now: float) -> None:
        self.state = self._state_named("IDLE")
        self.detail = "idle"
        self.search_state = ""
        self.confidence = 0.0
        self._begin_run(now)
        self._search_id = ""
        self._search_active = False
        self._search_started_at = 0.0
        self._nav_id = ""
        self._nav_active = False
        self._nav_started_at = 0.0
        self._arm_started_at = 0.0

    def _mark_succeeded(self, now: float, detail: str = "") -> None:
        if detail:
            self.detail = str(detail)
        self.state = self._state_named("SUCCEEDED")
        self.finished_at = float(now)
        self.updated_at = float(now)

    def _mark_failed(self, reason: str, now: float) -> None:
        self.state = self._state_named("FAILED")
        self.detail = str(reason or "failed")
        self.finished_at = float(now)
        self.updated_at = float(now)

    # ---------------------------------------------------------- call ledgers
    def _begin_search(self, now: float, prefix: str) -> str:
        self._search_counter += 1
        self._search_id = f"{prefix}_search_{self._search_counter}"
        self._search_active = True
        self._search_started_at = float(now)
        return self._search_id

    def _begin_nav(self, now: float, prefix: str) -> str:
        self._nav_counter += 1
        self._nav_id = f"{prefix}_nav_{self._nav_counter}"
        self._nav_active = True
        self._nav_started_at = float(now)
        return self._nav_id

    def _is_current_search(self, data: Mapping[str, Any]) -> bool:
        task_id = str(data.get("task_id") or "")
        return not task_id or not self._search_id or task_id == self._search_id

    def _is_current_nav(self, data: Mapping[str, Any]) -> bool:
        goal_id = str(data.get("goal_id") or "")
        return not goal_id or not self._nav_id or goal_id == self._nav_id

    def _cancel_search_effect(self, reason: str) -> ScenarioEffect:
        return cancel_skill("search.object", reason)

    def _cancel_calls(self, reason: str) -> List[ScenarioEffect]:
        effects: List[ScenarioEffect] = []
        if self._search_active:
            effects.append(self._cancel_search_effect(reason))
        if self._nav_active:
            effects.append(cancel_skill("navigation.navigate_to", reason))
        self._search_active = False
        self._nav_active = False
        return effects

    # -------------------------------------------------------------- terminal
    def _fail(
        self, reason: str, now: float, speech: str
    ) -> List[ScenarioEffect]:
        effects = self._cancel_calls(f"{self.name} failed")
        self._mark_failed(reason, now)
        effects.append(speak(speech))
        return effects

    def cancel(
        self,
        reason: str = "canceled",
        now: float = 0.0,
        speech: str = "",
    ) -> List[ScenarioEffect]:
        if not self.active:
            return []
        effects = self._cancel_calls(str(reason) or "canceled")
        self.state = self._state_named("CANCELED")
        self.detail = f"canceled: {reason}"
        if self.cancel_search_state:
            self.search_state = self.cancel_search_state
        self.finished_at = float(now)
        self.updated_at = float(now)
        effects.append(speak(speech or self.cancel_default_speech))
        return effects

    # --------------------------------------------------------------- helpers
    def _milestone(self, key: str) -> bool:
        if key in self._milestones:
            return False
        self._milestones.add(key)
        return True

    def _max_duration_expired(self, now: float) -> bool:
        limit = float(getattr(getattr(self, "cfg", None), "max_duration_sec", 0.0) or 0.0)
        return limit > 0.0 and float(now) - self.started_at > limit

    def _search_timeout_expired(self, now: float, grace: float) -> bool:
        if not self._search_active:
            return False
        limit = float(
            getattr(getattr(self, "cfg", None), "search_timeout_sec", 0.0) or 0.0
        )
        return float(now) - self._search_started_at > limit + float(grace)
