"""场景编排层（L3）：把基础能力组合成用户可用的场景。

- :mod:`framework`：Intent / ScenarioEvent / ScenarioEffect / ScenarioRuntime，
  通用生命周期与效果协议（不依赖 ROS）；
- :mod:`voice_intent`：文本 -> find/cancel/ignore（v3 兼容）；
- :mod:`find_object`：FindObjectScenario（找东西）；
- :mod:`follow_person`：FollowPersonScenario（跟着我）；
- :mod:`fetch_object`：FetchObjectScenario（拿给我）。

这里不 import rclpy，所有模块都可以直接单测。ROS 适配在
``ros_nodes/scenario_node.py``。
"""

from .base import ScenarioBase, ScenarioStatus
from .framework import (
    EFFECT_CALL,
    EFFECT_CANCEL,
    EFFECT_LEGACY_CANCEL_SEARCH,
    EFFECT_LEGACY_SEARCH,
    EFFECT_MISSION,
    EFFECT_SPEAK,
    Intent,
    IntentRouter,
    Scenario,
    ScenarioContext,
    ScenarioEffect,
    ScenarioEvent,
    ScenarioRuntime,
    call_skill,
    cancel_skill,
    forward_mission,
    speak,
)
from .voice_intent import VoiceCommand, VoiceIntentResolver
from .find_object import (
    FindObjectConfig,
    FindObjectScenario,
    ScenarioState,
    format_failure_text,
    format_found_text,
)
from .follow_person import FollowConfig, FollowPersonScenario, FollowState
from .fetch_object import FetchConfig, FetchObjectScenario, FetchState

__all__ = [
    "EFFECT_CALL",
    "EFFECT_CANCEL",
    "EFFECT_LEGACY_CANCEL_SEARCH",
    "EFFECT_LEGACY_SEARCH",
    "EFFECT_MISSION",
    "EFFECT_SPEAK",
    "FetchConfig",
    "FetchObjectScenario",
    "FetchState",
    "FindObjectConfig",
    "FindObjectScenario",
    "FollowConfig",
    "FollowPersonScenario",
    "FollowState",
    "Intent",
    "IntentRouter",
    "Scenario",
    "ScenarioBase",
    "ScenarioContext",
    "ScenarioStatus",
    "ScenarioEffect",
    "ScenarioEvent",
    "ScenarioRuntime",
    "ScenarioState",
    "VoiceCommand",
    "VoiceIntentResolver",
    "call_skill",
    "cancel_skill",
    "format_failure_text",
    "format_found_text",
    "forward_mission",
    "speak",
]
