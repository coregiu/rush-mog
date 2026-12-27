"""L3 场景编排框架：意图、事件、效果、场景协议与通用运行时（纯逻辑）。

分层关系::

    L4 接入（HTTP/语音/dashboard）
        │ 文本
    L3 本模块：IntentRouter -> ScenarioRuntime -> Scenario（纯状态机）
        │ ScenarioEffect（speak / call skill / cancel / mission）
    L2/L1 能力（由 ros_nodes/scenario_node.py 的 SkillExecutor 翻译成 ROS 调用）

约束
----
- 本模块不 import rclpy，场景状态机可以在 pytest 里直接实例化；
- 场景只输出“效果”，不直接发 /cmd_vel、不解析串口、不调用 OpenCV；
- 新增场景 = 实现 :class:`Scenario` 协议 + 在 registry 注册，不改运行时。
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Mapping, Optional, Protocol, Sequence, runtime_checkable

from ..instruction_parser import InstructionParser, MissionSpec
from ..pose_utils import Pose2D
from ..skills import SkillCatalog
from .voice_intent import VoiceIntentResolver

# ---------------------------------------------------------------- effect kinds
EFFECT_SPEAK = "speak"
EFFECT_CALL = "call"
EFFECT_CANCEL = "cancel"
EFFECT_MISSION = "mission"
# [DEPRECATED 兼容字段｜计划 2027-06-30 删除]
# 旧场景（find_object）的效果名；由适配器翻译成技能调用。新场景统一用
# EFFECT_CALL / EFFECT_CANCEL + call_skill/cancel_skill，不再新增使用方。
EFFECT_LEGACY_SEARCH = "start_search"
EFFECT_LEGACY_CANCEL_SEARCH = "cancel_search"


@dataclass(frozen=True)
class ScenarioEffect:
    """场景输出的副作用。

    前五个字段保持 v3 ``find_object`` 的兼容顺序（兼容字段计划
    2027-06-30 删除）；新场景优先使用 :func:`call_skill` /
    :func:`cancel_skill` / :func:`speak` 构造。
    """

    kind: str
    text: str = ""
    target_label: str = ""
    display_name: str = ""
    reason: str = ""
    skill: str = ""
    params: Mapping[str, Any] = field(default_factory=dict)
    call_id: str = ""


def speak(text: str, **kwargs: Any) -> ScenarioEffect:
    return ScenarioEffect(EFFECT_SPEAK, text=str(text), **kwargs)


def call_skill(skill: str, **params: Any) -> ScenarioEffect:
    return ScenarioEffect(
        EFFECT_CALL,
        skill=str(skill),
        params=dict(params),
        target_label=str(params.get("target_label") or ""),
    )


def cancel_skill(skill: str, reason: str = "") -> ScenarioEffect:
    return ScenarioEffect(EFFECT_CANCEL, skill=str(skill), reason=str(reason))


def forward_mission(spec: MissionSpec, text: str, source: str = "text") -> ScenarioEffect:
    """把长任务交给 task_manager（map/explore/navigate/return_home）。"""
    params = {
        "text": str(text or ""),
        "source": str(source or "text"),
        "mission_type": spec.mission_type,
        "target_label": spec.target_label,
        "waypoint": spec.waypoint,
        "x": float(spec.x),
        "y": float(spec.y),
        "yaw": float(spec.yaw),
        "max_duration": float(spec.max_duration),
        "save_map": bool(spec.save_map),
        "target_coverage": float(spec.target_coverage),
    }
    return ScenarioEffect(EFFECT_MISSION, text=str(text or ""), params=params)


@dataclass(frozen=True)
class ScenarioEvent:
    """能力层/传感器回灌给场景的事件。"""

    name: str
    data: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class Intent:
    """用户指令归一化结果。"""

    kind: str  # find / follow / fetch / cancel / map / explore / navigate / return_home / ignore
    raw_text: str = ""
    target_label: str = ""
    display_name: str = ""
    reason: str = ""
    spec: Optional[MissionSpec] = None


@dataclass
class ScenarioContext:
    """场景启动时的只读上下文。"""

    skills: Optional[SkillCatalog] = None
    pose: Optional[Pose2D] = None
    source: str = "text"
    request_id: str = ""


@runtime_checkable
class Scenario(Protocol):
    """场景状态机协议。"""

    name: str
    required_skills: Sequence[str]
    optional_skills: Sequence[str]
    emergency_speech: str

    @property
    def active(self) -> bool: ...

    def start(
        self, intent: Intent, now: float, ctx: ScenarioContext
    ) -> List[ScenarioEffect]: ...

    def handle_event(
        self, event: ScenarioEvent, now: float
    ) -> List[ScenarioEffect]: ...

    def tick(self, now: float) -> List[ScenarioEffect]: ...

    def cancel(
        self, reason: str, now: float, speech: str = ""
    ) -> List[ScenarioEffect]: ...

    def status(self, now: float = 0.0) -> Dict[str, Any]: ...


# --------------------------------------------------------------------- router
_FOLLOW_PHRASES = (
    "跟着我",
    "跟紧我",
    "跟随我",
    "跟住我",
    "跟我走",
    "follow me",
)
_FETCH_PATTERNS = (
    re.compile(r"把(?P<target>.+?)(?:拿|取|递|送|带)(?:给|过来|来)"),
    re.compile(
        r"(?:帮我|给我|请|麻烦)?(?:拿|取|递|带)(?:一下|一个|一瓶|一杯)?"
        r"(?P<target>.+?)(?:过来|给我|来|回来)"
    ),
    re.compile(r"给我(?:拿|取|递|带)(?:一下|一个|一瓶|一杯)?(?P<target>.+)"),
    re.compile(
        r"(?:帮我|请|麻烦)?(?:拿|取|递|带)(?:一下|一个|一瓶|一杯)?"
        r"(?P<target>[^\s，。,.!?！？；;：:]+)"
    ),
    re.compile(
        r"(?:bring|fetch|get|grab)\s+(?:me\s+)?(?:the|my|a|an)?\s*(?P<target>.+)"
    ),
)
_FETCH_STOPWORDS = {
    "",
    "东西",
    "物品",
    "一下",
    "一个",
    "一瓶",
    "一杯",
    "过来",
    "起来",
    "给我",
    "来",
    "走",
}


class IntentRouter:
    """文本 -> Intent。只做语气/关键词归一化，不做业务状态推进。"""

    def __init__(
        self,
        parser: Optional[InstructionParser] = None,
        resolver: Optional[VoiceIntentResolver] = None,
    ):
        self.parser = parser or InstructionParser()
        self.resolver = resolver or VoiceIntentResolver(self.parser)

    def resolve(self, text: str) -> Intent:
        raw = str(text or "").strip()
        normalized = " ".join(raw.lower().split())
        if not normalized:
            return Intent("ignore", raw_text=raw, reason="empty")

        # 1) 取消/停止优先：任何场景都可以被“别找了/别跟了/停下”打断。
        if self.resolver.resolve(raw).is_cancel:
            return Intent("cancel", raw_text=raw, reason="cancel keyword")

        # 2) 跟随
        if any(phrase in normalized for phrase in _FOLLOW_PHRASES):
            return Intent(
                "follow",
                raw_text=raw,
                target_label="person",
                display_name="你",
                reason="follow keyword",
            )

        # 3) 取物（“拿/取/递/带” + 目标）；放在 find 之前，避免“拿杯子”被忽略。
        target = self._extract_fetch_target(normalized)
        if target:
            label = self.parser.extract_label(target) or target
            display = (
                target
                if re.search(r"[\u4e00-\u9fff]", target)
                else (self.parser.display_name(label) or target)
            )
            return Intent(
                "fetch",
                raw_text=raw,
                target_label=label,
                display_name=display,
                reason="fetch keyword",
            )

        # 4) 找东西（复用现有语音意图解析，含“帮我找一下拖鞋/拖鞋在哪”）
        command = self.resolver.resolve(raw)
        if command.is_find:
            return Intent(
                "find",
                raw_text=raw,
                target_label=command.target_label,
                display_name=command.display_name,
                reason=command.reason,
            )

        # 5) 建图/探索/导航/回家：交给 task_manager 的长任务。
        spec = self.parser.parse(raw)
        if spec.is_mission:
            return Intent(
                spec.mission_type,
                raw_text=raw,
                target_label=spec.target_label,
                display_name=self.parser.display_name(spec.target_label)
                if spec.target_label
                else "",
                reason=spec.reason,
                spec=spec,
            )

        return Intent("ignore", raw_text=raw, reason="not a scenario command")

    def _extract_fetch_target(self, text: str) -> str:
        for pattern in _FETCH_PATTERNS:
            match = pattern.search(text)
            if match is None:
                continue
            target = _clean_target(match.group("target"))
            if target and target not in _FETCH_STOPWORDS:
                return target
        return ""


def _clean_target(raw: str) -> str:
    """把“桌上的矿泉水/我的拖鞋/一下杯子”收敛成检测器可匹配的名词。"""
    text = str(raw or "").strip().strip("，。,.!?！？；;：:")
    text = re.sub(r"^(?:把|帮我|请|麻烦|给我)", "", text).strip()
    text = re.sub(
        r"(?:拿给我|递给我|送给我|拿过来|给我|过来|回来|来)$", "", text
    ).strip()
    text = re.sub(r"^(?:一下|一个|一瓶|一杯|一只|一双)", "", text).strip()
    # “桌上的矿泉水” -> “矿泉水”；只处理短的方位/所属前缀，避免误伤长名称。
    if "的" in text:
        head, tail = text.rsplit("的", 1)
        if tail and len(head) <= 8:
            text = tail.strip()
    return text[:32]


# -------------------------------------------------------------------- runtime
class ScenarioRuntime:
    """通用场景运行时：选场景、管生命周期、转发事件、统一紧急停止。

    它不执行 ROS 调用，只返回 ``ScenarioEffect``；ROS 适配器负责把效果
    翻译成 Action/Service/Topic，并把结果作为 ``ScenarioEvent`` 回灌。
    """

    def __init__(
        self,
        scenarios: Sequence[Scenario],
        router: IntentRouter,
        catalog: SkillCatalog,
        enabled: Optional[Sequence[str]] = None,
    ):
        self.scenarios: Dict[str, Scenario] = {
            str(item.name): item for item in scenarios
        }
        self.router = router
        self.catalog = catalog
        self.enabled = set(
            self.scenarios.keys() if enabled is None else enabled
        )
        self._active: Optional[Scenario] = None
        self._last: Optional[Scenario] = None
        self._emergency = False
        self._last_command = ""
        self._last_source = "text"
        self._last_request_id = ""
        self._last_dispatch = "idle"

    # ------------------------------------------------------------------ query
    @property
    def active(self) -> Optional[Scenario]:
        return self._active

    @property
    def emergency(self) -> bool:
        return self._emergency

    def status(self, now: float = 0.0) -> Dict[str, Any]:
        scenario = self._active or self._last
        payload: Dict[str, Any] = {}
        if scenario is not None:
            try:
                payload = dict(scenario.status(now))
            except Exception:  # noqa: BLE001 - 状态发布不能拖垮运行时
                payload = {}
        payload.setdefault("state", "idle")
        payload["scenario"] = scenario.name if scenario is not None else ""
        payload["active"] = bool(scenario is not None and scenario.active)
        payload["last_command"] = self._last_command
        payload["last_source"] = self._last_source
        payload["last_request_id"] = self._last_request_id
        payload["last_dispatch"] = self._last_dispatch
        payload.setdefault("last_utterance", self._last_command)
        return payload

    # ------------------------------------------------------------------ input
    def handle_text(
        self,
        text: str,
        source: str = "text",
        request_id: str = "",
        now: float = 0.0,
    ) -> List[ScenarioEffect]:
        raw = str(text or "").strip()
        if not raw:
            return []
        intent = self.router.resolve(raw)
        return self.handle_intent(
            intent, raw_text=raw, source=source, request_id=request_id, now=now
        )

    def handle_intent(
        self,
        intent: Intent,
        *,
        raw_text: str = "",
        source: str = "text",
        request_id: str = "",
        now: float = 0.0,
    ) -> List[ScenarioEffect]:
        """执行一个已归一化的意图（文本入口和结构化 command 入口共用）。

        ``command -> Intent`` 的翻译在 ``core/command.py``，本方法不解析文本；
        这样 L3 的取消/切换/急停语义只有一份。
        """
        raw = str(raw_text or getattr(intent, "raw_text", "") or "").strip()
        self._last_command = raw or str(getattr(intent, "kind", "") or "")
        self._last_source = str(source or "text")
        self._last_request_id = str(request_id or "")

        if self._emergency:
            self._last_dispatch = "emergency"
            return [speak("急停中，暂时不能执行场景指令。")]

        if intent.kind == "cancel":
            effects: List[ScenarioEffect] = []
            if self._active is not None:
                effects = self._active.cancel("canceled by user", now)
                self._last_dispatch = "cancel"
            else:
                self._last_dispatch = "cancel"
            self._refresh_active()
            return effects

        if intent.kind in {"find", "follow", "fetch"}:
            return self._start_scenario(intent, now, source, request_id)

        if intent.spec is not None and intent.kind != "ignore":
            effects = []
            if self._active is not None:
                effects.extend(
                    self._active.cancel(
                        "superseded by mission",
                        now,
                        speech="好的，切换任务。",
                    )
                )
                self._refresh_active()
            effects.append(forward_mission(intent.spec, raw or intent.kind, source))
            self._last_dispatch = "mission"
            return effects

        self._last_dispatch = "ignored"
        if self._last_source == "text":
            return [speak("这条指令不是场景任务，请换一种说法。")]
        return []

    def handle_event(
        self, event: ScenarioEvent, now: float = 0.0
    ) -> List[ScenarioEffect]:
        if event.name == "safety":
            emergency = bool(event.data.get("emergency_stop"))
            was_emergency = self._emergency
            self._emergency = emergency
            if emergency and not was_emergency and self._active is not None:
                speech = (
                    getattr(self._active, "emergency_speech", "")
                    or "已急停，停止当前场景。"
                )
                effects = self._active.cancel(
                    "emergency stop", now, speech=speech
                )
                self._last_dispatch = "emergency"
                self._refresh_active()
                return effects
            return []

        if self._active is None:
            return []
        effects = self._active.handle_event(event, now)
        self._refresh_active()
        return effects

    def tick(self, now: float = 0.0) -> List[ScenarioEffect]:
        if self._active is None:
            return []
        effects = self._active.tick(now)
        self._refresh_active()
        return effects

    def note_dispatch(self, value: str) -> None:
        self._last_dispatch = str(value or "")

    # ---------------------------------------------------------------- internal
    def _start_scenario(
        self,
        intent: Intent,
        now: float,
        source: str,
        request_id: str,
    ) -> List[ScenarioEffect]:
        name = {
            "find": "find_object",
            "follow": "follow_person",
            "fetch": "fetch_object",
        }.get(intent.kind, "")
        scenario = self.scenarios.get(name)
        if scenario is None:
            self._last_dispatch = "unknown_scenario"
            return [speak("这个场景还没有实现。")]
        if name not in self.enabled:
            self._last_dispatch = "disabled"
            return [speak("这个场景当前没有启用。")]

        missing = self.catalog.missing(scenario.required_skills)
        if missing:
            self._last_dispatch = "unavailable"
            return [speak(f"暂时不能执行这个场景，缺少能力：{', '.join(missing)}。")]

        effects: List[ScenarioEffect] = []
        if self._active is not None and self._active is not scenario:
            effects.extend(
                self._active.cancel(
                    "superseded by new scenario",
                    now,
                    speech="好的，切换任务。",
                )
            )
            self._refresh_active()

        same_scenario = self._active is scenario
        effects.extend(
            scenario.start(intent, now, self._context(source, request_id))
        )
        if not same_scenario:
            self._active = scenario if scenario.active else None
            if self._active is None:
                self._last = scenario
        self._last_dispatch = intent.kind
        self._refresh_active()
        return effects

    def _context(self, source: str, request_id: str) -> ScenarioContext:
        return ScenarioContext(
            skills=self.catalog,
            source=source,
            request_id=request_id,
        )

    def _refresh_active(self) -> None:
        if self._active is not None and not self._active.active:
            self._last = self._active
            self._active = None


# --------------------------------------------------------------- small utils
def finite_xy(x: Any, y: Any) -> bool:
    try:
        return math.isfinite(float(x)) and math.isfinite(float(y))
    except (TypeError, ValueError):
        return False


def pose_from_data(data: Mapping[str, Any], key: str = "pose") -> Optional[Pose2D]:
    """从事件字典里取 Pose2D；适配器统一传 ``{x,y,yaw,frame_id}``。"""
    raw = data.get(key)
    if isinstance(raw, Pose2D):
        return raw
    if not isinstance(raw, Mapping):
        return None
    try:
        return Pose2D(
            float(raw.get("x", 0.0)),
            float(raw.get("y", 0.0)),
            float(raw.get("yaw", 0.0)),
            str(raw.get("frame_id") or "map"),
        )
    except (TypeError, ValueError):
        return None
