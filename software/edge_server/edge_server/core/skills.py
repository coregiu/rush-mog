"""能力/技能目录（L1/L2 契约）。

场景层只依赖 ``skill id`` 与参数，不关心底层是 Action、Service 还是 Topic。
本模块不 import rclpy，可在 pytest 中直接使用。

skill id 约定
-------------
``<domain>.<verb>``，例如 ``search.object``、``navigation.navigate_to``。
- ``atomic``：单个传感器/执行器能力；
- ``composite``：由多个原子能力组合而成、但语义仍然通用的能力。

能力是否可用由配置决定（``edge_server.skills.<id>.enabled``）。缺失的能力
不伪造成功：场景可以在启动前检查 ``SkillCatalog.missing()``，或者在运行中
收到 ``skill.result(ok=false)`` 后降级。
"""

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import Any, Dict, Iterable, List, Mapping, Optional


@dataclass(frozen=True)
class SkillDescriptor:
    """一个能力的静态描述。"""

    skill: str
    layer: str  # atomic / composite
    transport: str  # action / service / topic / stream
    endpoint: str
    description: str = ""
    enabled: bool = True
    timeout_sec: float = 30.0

    @property
    def available(self) -> bool:
        return bool(self.enabled and self.endpoint)

    def as_dict(self) -> Dict[str, Any]:
        return {
            "skill": self.skill,
            "layer": self.layer,
            "transport": self.transport,
            "endpoint": self.endpoint,
            "description": self.description,
            "enabled": bool(self.enabled),
            "available": self.available,
            "timeout_sec": float(self.timeout_sec),
        }


DEFAULT_SKILLS: Dict[str, SkillDescriptor] = {
    item.skill: item
    for item in (
        SkillDescriptor(
            "speech.say",
            "atomic",
            "topic",
            "/body/say",
            "文本转语音播报（TTS/蓝牙音箱）",
        ),
        SkillDescriptor(
            "perception.targets",
            "atomic",
            "topic",
            "/center/target_detections",
            "目标检测/测距/跟踪列表（map 或 base_link 系）",
        ),
        SkillDescriptor(
            "localization.pose",
            "atomic",
            "topic",
            "/center/pose",
            "map 系机器人位姿（定位健康度门控）",
        ),
        SkillDescriptor(
            "map.info",
            "atomic",
            "topic",
            "/center/map_info",
            "地图摘要与前沿列表",
        ),
        SkillDescriptor(
            "mapping.control",
            "atomic",
            "service",
            "/center/map_control",
            "建图控制 start/stop/save/load/reset",
            timeout_sec=15.0,
        ),
        SkillDescriptor(
            "search.object",
            "composite",
            "action",
            "/center/search_object",
            "探索 + 目标确认 + 接近：搜索某个 label",
            timeout_sec=300.0,
        ),
        SkillDescriptor(
            "search.explore",
            "composite",
            "action",
            "/center/explore",
            "前沿探索到覆盖率阈值",
            timeout_sec=300.0,
        ),
        SkillDescriptor(
            "navigation.navigate_to",
            "composite",
            "action",
            "/center/navigate_to",
            "导航到 map 系目标位姿（Nav2 或内置直航）",
            timeout_sec=300.0,
        ),
        SkillDescriptor(
            "task.mission",
            "atomic",
            "topic",
            "/center/mission_request",
            "长任务请求（map/explore/search/navigate/return_home）",
        ),
        SkillDescriptor(
            "safety.emergency_stop",
            "atomic",
            "service",
            "/center/emergency_stop",
            "急停/解除（最高优先级，始终独立）",
        ),
        # 机械臂尚未接入：保留契约，场景启动时据此降级，而不是假装会抓。
        SkillDescriptor(
            "arm.pick",
            "composite",
            "action",
            "",
            "抓取目标（机械臂 IK/夹爪未接入）",
            enabled=False,
        ),
        SkillDescriptor(
            "arm.place",
            "composite",
            "action",
            "",
            "放置/递物（机械臂 IK/夹爪未接入）",
            enabled=False,
        ),
    )
}


class SkillCatalog:
    """能力注册表 + 配置覆盖。

    配置示例::

        skills:
          arm.pick: {enabled: false, endpoint: ""}
          search.object: {timeout_sec: 180}
    """

    def __init__(
        self,
        descriptors: Optional[Mapping[str, SkillDescriptor]] = None,
        config: Optional[Mapping[str, Any]] = None,
    ):
        self._skills: Dict[str, SkillDescriptor] = dict(DEFAULT_SKILLS)
        if descriptors:
            self._skills.update(descriptors)
        for skill, overrides in (config or {}).items():
            if not isinstance(overrides, Mapping):
                continue
            base = self._skills.get(str(skill))
            if base is None:
                base = SkillDescriptor(str(skill), "custom", "action", "")
            kwargs: Dict[str, Any] = {}
            for key in (
                "layer",
                "transport",
                "endpoint",
                "description",
                "enabled",
                "timeout_sec",
            ):
                if key not in overrides:
                    continue
                value = overrides[key]
                if key == "enabled":
                    kwargs[key] = _as_bool(value)
                elif key == "timeout_sec":
                    kwargs[key] = float(value)
                else:
                    kwargs[key] = str(value)
            self._skills[str(skill)] = replace(base, **kwargs)

    # ------------------------------------------------------------------ query
    def get(self, skill: str) -> Optional[SkillDescriptor]:
        return self._skills.get(str(skill))

    def has(self, skill: str) -> bool:
        item = self.get(skill)
        return bool(item is not None and item.available)

    def missing(self, required: Iterable[str]) -> List[str]:
        return [str(skill) for skill in required if not self.has(str(skill))]

    def available_skills(self) -> List[str]:
        return [name for name, item in self._skills.items() if item.available]

    def as_dict(self, only_available: bool = False) -> Dict[str, Dict[str, Any]]:
        return {
            name: item.as_dict()
            for name, item in self._skills.items()
            if not only_available or item.available
        }

    def add(self, descriptor: SkillDescriptor) -> None:
        self._skills[descriptor.skill] = descriptor


def _as_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    text = str(value or "").strip().lower()
    return text in {"1", "true", "yes", "on", "enabled"}
