"""scenario_node：L3 场景编排的 ROS 适配节点（通用，不再写死单个场景）。

输入（L4 -> L3）：
- ``/edge/scenario_command`` JSON ``{text, source, request_id}`` 或纯文本；
- ``/edge/voice_command`` 兼容旧语音入口。

输出（L3 -> L1/L2，由 :class:`RosSkillExecutor` 执行）：
- ``/body/say``、``/center/search_object``、``/center/navigate_to``、
  ``/center/explore``、``/center/map_control``、``/center/mission_request``；
- ``/center/scenario_status`` 统一 JSON 状态。

事件回灌：
- ``/center/pose``、``/center/target_detections``、``/center/safety_state``、
  Action feedback/result。

本节点不写业务判断：状态机在 ``edge_server/core/scenarios/``。
"""

from __future__ import annotations

import json
import math
import threading
import time
from typing import Any, Dict, List, Mapping, Optional

import rclpy
from geometry_msgs.msg import PoseWithCovarianceStamped
from rclpy.callback_groups import ReentrantCallbackGroup
from rclpy.executors import ExternalShutdownException, MultiThreadedExecutor
from rclpy.node import Node
from rclpy.qos import DurabilityPolicy, QoSProfile, ReliabilityPolicy
from std_msgs.msg import String

from edge_server.core.command import (
    DEFAULT_COMMAND_TOPIC,
    DEFAULT_RESULT_TOPIC,
    CommandRequest,
    intent_from_command,
    new_request_id,
)
from edge_server.core.instruction_parser import InstructionParser
from edge_server.core.pose_utils import Pose2D, pose_from_msg
from edge_server.core.scenarios import (
    FetchConfig,
    FetchObjectScenario,
    FindObjectConfig,
    FindObjectScenario,
    FollowConfig,
    FollowPersonScenario,
    IntentRouter,
    ScenarioEvent,
    ScenarioRuntime,
    VoiceIntentResolver,
    call_skill,
)
from edge_server.core.skills import SkillCatalog
from edge_server.utils.config import load_config
from ros_nodes.skill_executor import RosSkillExecutor
from custom_msgs.msg import SafetyState, TargetList


class ScenarioNode(Node):
    def __init__(self) -> None:
        super().__init__("scenario_node")
        self.cfg = load_config(self)
        scenario_cfg = dict(self.cfg.get("scenario") or {})
        follow_raw = dict(scenario_cfg.get("follow") or {})
        fetch_raw = dict(scenario_cfg.get("fetch") or {})

        self.voice_topic = str(
            scenario_cfg.get("voice_topic", "/edge/voice_command")
        )
        self.command_topic = str(
            scenario_cfg.get("command_topic", "/edge/scenario_command")
        )
        self.status_topic = str(
            scenario_cfg.get("status_topic", "/center/scenario_status")
        )
        self.pose_topic = str(scenario_cfg.get("pose_topic", "/center/pose"))
        self.targets_topic = str(
            scenario_cfg.get("targets_topic", "/center/target_detections")
        )
        self.safety_topic = str(
            scenario_cfg.get("safety_topic", "/center/safety_state")
        )
        self.status_rate = max(0.2, float(scenario_cfg.get("status_rate_hz", 1.0)))
        self.tick_rate = max(
            self.status_rate, float(scenario_cfg.get("tick_rate_hz", 5.0))
        )
        # 统一命令层（L4 -> L3）：Edge 把 atomic/scenario 命令都发到这里。
        self.unified_command_topic = str(
            scenario_cfg.get("unified_command_topic", DEFAULT_COMMAND_TOPIC)
        )
        self.command_result_topic = str(
            scenario_cfg.get("command_result_topic", DEFAULT_RESULT_TOPIC)
        )

        parser = InstructionParser(self.cfg.get("instruction") or {})
        self.parser = parser
        resolver = VoiceIntentResolver(parser)
        router = IntentRouter(parser, resolver)
        self.catalog = SkillCatalog(config=self.cfg.get("skills") or {})

        find_cfg = FindObjectConfig(
            max_duration_sec=float(scenario_cfg.get("max_duration_sec", 300.0)),
            min_confidence=float(scenario_cfg.get("min_confidence", 0.5)),
            standoff_distance=float(scenario_cfg.get("standoff_distance", 0.6)),
            explore_if_not_found=bool(
                scenario_cfg.get("explore_if_not_found", True)
            ),
            save_map=bool(scenario_cfg.get("save_map", False)),
            announce_start=bool(scenario_cfg.get("announce_start", True)),
            announce_milestones=bool(
                scenario_cfg.get("announce_milestones", True)
            ),
            announce_progress_sec=max(
                0.0, float(scenario_cfg.get("announce_progress_sec", 30.0))
            ),
        )
        follow_cfg = FollowConfig(
            target_label=str(follow_raw.get("target_label", "person")),
            display_name=str(follow_raw.get("display_name", "你")),
            standoff_distance=_num(follow_raw, "standoff_distance", 1.2),
            stop_distance=_num(follow_raw, "stop_distance", 0.8),
            lost_timeout_sec=_num(follow_raw, "lost_timeout_sec", 3.0),
            nav_restart_distance=_num(
                follow_raw, "nav_restart_distance", 1.0
            ),
            nav_max_age_sec=_num(follow_raw, "nav_max_age_sec", 8.0),
            nav_timeout_sec=_num(follow_raw, "nav_timeout_sec", 8.0),
            replan_interval_sec=_num(
                follow_raw, "replan_interval_sec", 1.0
            ),
            replan_distance=_num(follow_raw, "replan_distance", 0.5),
            retry_after_sec=_num(follow_raw, "retry_after_sec", 2.0),
            cancel_grace_sec=_num(follow_raw, "cancel_grace_sec", 3.0),
            search_timeout_sec=_num(follow_raw, "search_timeout_sec", 60.0),
            max_duration_sec=_num(follow_raw, "max_duration_sec", 1800.0),
            min_confidence=_num(follow_raw, "min_confidence", 0.5),
            confirm_hits=int(_num(follow_raw, "confirm_hits", 2)),
            goal_tolerance_xy=_num(follow_raw, "goal_tolerance_xy", 0.30),
            goal_tolerance_yaw=_num(follow_raw, "goal_tolerance_yaw", 0.50),
            announce_start=_flag(follow_raw, "announce_start", True),
            announce_milestones=_flag(follow_raw, "announce_milestones", True),
            announce_progress_sec=_num(
                follow_raw, "announce_progress_sec", 30.0
            ),
        )
        fetch_cfg = FetchConfig(
            standoff_distance=_num(fetch_raw, "standoff_distance", 0.6),
            max_duration_sec=_num(fetch_raw, "max_duration_sec", 300.0),
            search_timeout_sec=_num(fetch_raw, "search_timeout_sec", 120.0),
            min_confidence=_num(fetch_raw, "min_confidence", 0.5),
            action_timeout_sec=_num(fetch_raw, "action_timeout_sec", 30.0),
            arm_pick_skill=str(fetch_raw.get("arm_pick_skill", "arm.pick")),
            arm_place_skill=str(fetch_raw.get("arm_place_skill", "arm.place")),
            announce_start=_flag(fetch_raw, "announce_start", True),
            announce_milestones=_flag(fetch_raw, "announce_milestones", True),
        )
        delivery_pose = _delivery_pose(fetch_raw.get("delivery_pose"), parser)

        scenarios = [
            FindObjectScenario(find_cfg, resolver),
            FollowPersonScenario(follow_cfg, follow_cfg.display_name),
            FetchObjectScenario(fetch_cfg, delivery_pose),
        ]
        enabled = scenario_cfg.get("enabled")
        if isinstance(enabled, str):
            enabled = [item.strip() for item in enabled.split(",") if item.strip()]
        self.runtime = ScenarioRuntime(
            scenarios,
            router,
            self.catalog,
            enabled=enabled,
        )

        self._lock = threading.RLock()
        self._pose: Optional[Pose2D] = None
        self._pose_at = 0.0
        self._emergency = False
        self._last_status_at = 0.0
        self._last_state = ""
        self._shutdown = threading.Event()
        self._cb_group = ReentrantCallbackGroup()

        status_qos = QoSProfile(
            depth=1,
            reliability=ReliabilityPolicy.RELIABLE,
            durability=DurabilityPolicy.TRANSIENT_LOCAL,
        )
        # 传感器/安全事件用 VOLATILE：兼容 TRANSIENT_LOCAL 的安全发布者，
        # 也兼容 fake/第三方 VOLATILE 发布者。
        event_qos = QoSProfile(
            depth=1,
            reliability=ReliabilityPolicy.RELIABLE,
            durability=DurabilityPolicy.VOLATILE,
        )
        self.pub_status = self.create_publisher(
            String, self.status_topic, status_qos
        )
        self.pub_command_result = self.create_publisher(
            String, self.command_result_topic, 10
        )
        executor_cfg = dict(scenario_cfg)
        for skill, key, fallback in (
            ("speech.say", "say_topic", "/body/say"),
            ("task.mission", "mission_request_topic", "/center/mission_request"),
            ("search.object", "search_action", "/center/search_object"),
            ("search.explore", "explore_action", "/center/explore"),
            ("navigation.navigate_to", "navigate_action", "/center/navigate_to"),
            ("mapping.control", "map_service", "/center/map_control"),
        ):
            descriptor = self.catalog.get(skill)
            endpoint = descriptor.endpoint if descriptor is not None else ""
            configured = str(executor_cfg.get(key) or "")
            # 兼容优先级：scenario.* 显式配置 > skills.* endpoint > 默认值。
            executor_cfg[key] = configured or endpoint or fallback
        self.skill_executor = RosSkillExecutor(
            self, self._on_skill_event, executor_cfg
        )

        self.create_subscription(
            String, self.voice_topic, self.on_voice_command, 10
        )
        self.create_subscription(
            String, self.command_topic, self.on_scenario_command, 10
        )
        self.create_subscription(
            String, self.unified_command_topic, self.on_unified_command, 10
        )
        self.create_subscription(
            PoseWithCovarianceStamped,
            self.pose_topic,
            self.on_pose,
            event_qos,
            callback_group=self._cb_group,
        )
        self.create_subscription(
            TargetList,
            self.targets_topic,
            self.on_targets,
            event_qos,
            callback_group=self._cb_group,
        )
        self.create_subscription(
            SafetyState,
            self.safety_topic,
            self.on_safety,
            event_qos,
            callback_group=self._cb_group,
        )
        self.create_timer(1.0 / self.tick_rate, self.on_tick_timer)
        self.create_timer(1.0 / self.status_rate, self.on_status_timer)
        self.get_logger().info(
            "scenario_node started "
            f"(command={self.command_topic}, voice={self.voice_topic}, "
            f"status={self.status_topic}, scenarios={sorted(self.runtime.enabled)})"
        )

    # ------------------------------------------------------------- callbacks
    def on_voice_command(self, msg: String) -> None:
        self._handle_text(str(msg.data or "").strip(), "voice")

    def on_scenario_command(self, msg: String) -> None:
        raw = str(msg.data or "").strip()
        if not raw:
            return
        text = raw
        source = "text"
        request_id = ""
        if raw.startswith("{"):
            try:
                payload = json.loads(raw)
            except (TypeError, ValueError):
                payload = None
            if isinstance(payload, dict):
                text = str(payload.get("text") or "").strip()
                source = str(payload.get("source") or "text").strip().lower()
                request_id = str(payload.get("request_id") or "")
        if source not in {"text", "voice"}:
            source = "text"
        self._handle_text(text, source, request_id)

    def _handle_text(
        self, text: str, source: str = "text", request_id: str = ""
    ) -> None:
        text = str(text or "").strip()
        if not text:
            return
        with self._lock:
            effects = self.runtime.handle_text(
                text, source, request_id, time.monotonic()
            )
        self.skill_executor.execute(effects)
        self._publish_status(force=True)

    # ------------------------------------------------- unified command (L4 -> L3)
    def on_unified_command(self, msg: String) -> None:
        """统一命令入口：``/edge/command`` JSON ``{requests:[{command,args,...}]}``。"""
        raw = str(msg.data or "").strip()
        if not raw.startswith("{"):
            return
        try:
            payload = json.loads(raw)
        except (TypeError, ValueError):
            return
        requests = payload.get("requests") if isinstance(payload, dict) else None
        if not isinstance(requests, list):
            self.get_logger().warn("unified command: 缺少 requests 数组")
            return
        for item in requests:
            if not isinstance(item, Mapping):
                continue
            command = str(item.get("command") or "").strip()
            request_id = str(item.get("request_id") or new_request_id("scn"))
            source = str(item.get("source") or "api")
            text = str(item.get("text") or "")
            args = item.get("args")
            args = dict(args) if isinstance(args, Mapping) else {}
            try:
                result = self._run_unified_command(
                    command, args, source, request_id, text
                )
            except Exception as exc:  # noqa: BLE001 - 单条失败不影响后续命令
                self.get_logger().warn(f"unified command {command!r} failed: {exc}")
                result = self._command_result(
                    request_id, command, False, "failed", f"执行失败: {exc}"
                )
            self.pub_command_result.publish(
                String(data=json.dumps(result, ensure_ascii=False))
            )

    def _run_unified_command(
        self,
        command: str,
        args: Mapping[str, Any],
        source: str,
        request_id: str,
        text: str,
    ) -> Dict[str, Any]:
        if command == "scenario.status":
            with self._lock:
                status = self.runtime.status(time.monotonic())
            return self._command_result(
                request_id, command, True, "ok", "场景状态", status
            )
        if command == "scenario.text":
            utterance = str(args.get("text") or text or "").strip()
            if not utterance:
                return self._command_result(
                    request_id, command, False, "rejected", "文本为空"
                )
            self._handle_text(utterance, source, request_id)
            with self._lock:
                status = self.runtime.status(time.monotonic())
            return self._command_result(
                request_id, command, True, "accepted", "已交给场景运行时", {"scenario": status}
            )
        if command == "scenario.cancel":
            # 全局 stop：取消活动场景 + 所有在跑的技能调用（搜索/导航/建图），
            # 并通知 task_manager 取消长任务；不依赖“是否有活动场景”的状态回灌。
            request = CommandRequest(
                command=command,
                args=dict(args),
                source=source,
                request_id=request_id,
                text=text or "停止",
            )
            intent = intent_from_command(request, self.parser)
            with self._lock:
                effects = self.runtime.handle_intent(
                    intent,
                    raw_text=request.text,
                    source=source,
                    request_id=request_id,
                    now=time.monotonic(),
                )
            self.skill_executor.execute(effects)
            self.skill_executor.cancel_all()
            self.skill_executor.cancel_mission()
            with self._lock:
                status = self.runtime.status(time.monotonic())
            self._publish_status(force=True)
            return self._command_result(
                request_id,
                command,
                True,
                "ok",
                "已停止所有场景/导航/任务",
                {"scenario": status, "calls": self.skill_executor.active_calls()},
            )
        if command == "nav.goto":
            params: Dict[str, Any] = {
                "x": float(args.get("x") or 0.0),
                "y": float(args.get("y") or 0.0),
                "yaw": float(args.get("yaw") or 0.0),
            }
            if float(args.get("timeout_sec") or 0.0) > 0:
                params["timeout_sec"] = float(args["timeout_sec"])
            self.skill_executor.execute(
                [call_skill("navigation.navigate_to", **params)]
            )
            self._publish_status(force=True)
            return self._command_result(
                request_id, command, True, "accepted", "导航指令已下发", params
            )
        if command == "nav.cancel":
            self.skill_executor.cancel_skill("navigation.navigate_to", "command cancel")
            return self._command_result(
                request_id, command, True, "ok", "已取消导航"
            )
        if command == "map.control":
            action = str(args.get("action") or "start")
            params = {
                "command": action,
                "map_name": str(args.get("map_name") or ""),
            }
            self.skill_executor.execute([call_skill("mapping.control", **params)])
            self._publish_status(force=True)
            return self._command_result(
                request_id, command, True, "accepted", f"建图指令已下发: {action}", params
            )
        if command.startswith("arm."):
            missing = self.catalog.missing([command])
            if missing:
                return self._command_result(
                    request_id,
                    command,
                    False,
                    "unavailable",
                    f"机械臂能力不可用: {command}（未接入）",
                    {"missing": missing},
                )
            self.skill_executor.execute(
                [call_skill(command, target_label=str(args.get("target_label") or ""))]
            )
            return self._command_result(
                request_id, command, True, "accepted", "机械臂指令已下发"
            )

        request = CommandRequest(
            command=command,
            args=dict(args),
            source=source,
            request_id=request_id,
            text=text,
        )
        intent = intent_from_command(request, self.parser)
        if intent is None:
            return self._command_result(
                request_id,
                command,
                False,
                "unsupported",
                f"场景节点不支持命令: {command}",
            )
        with self._lock:
            effects = self.runtime.handle_intent(
                intent,
                raw_text=text,
                source=source,
                request_id=request_id,
                now=time.monotonic(),
            )
            status = self.runtime.status(time.monotonic())
        self.skill_executor.execute(effects)
        self._publish_status(force=True)
        dispatch = str(status.get("last_dispatch") or "")
        ok = dispatch not in {"ignored", "unavailable", "disabled", "unknown_scenario"}
        message = f"场景指令: {dispatch or 'accepted'}"
        return self._command_result(
            request_id,
            command,
            ok,
            "accepted" if ok else "rejected",
            message,
            {"dispatch": dispatch, "scenario": status},
        )

    @staticmethod
    def _command_result(
        request_id: str,
        command: str,
        ok: bool,
        status: str,
        message: str,
        data: Optional[Mapping[str, Any]] = None,
    ) -> Dict[str, Any]:
        return {
            "request_id": str(request_id),
            "command": str(command),
            "ok": bool(ok),
            "status": str(status),
            "message": str(message),
            "data": dict(data or {}),
            "ts_ms": int(time.time() * 1000),
        }

    def on_pose(self, msg: PoseWithCovarianceStamped) -> None:
        try:
            pose = pose_from_msg(msg)
        except Exception:  # noqa: BLE001
            return
        with self._lock:
            self._pose = pose
            self._pose_at = time.monotonic()
        self._dispatch_event(
            ScenarioEvent(
                "pose",
                {
                    "pose": {
                        "x": float(pose.x),
                        "y": float(pose.y),
                        "yaw": float(pose.yaw),
                        "frame_id": str(pose.frame_id or "map"),
                    }
                },
            )
        )

    def on_targets(self, msg: TargetList) -> None:
        observations: List[Dict[str, Any]] = []
        for det in msg.detections:
            if not det.position_frame:
                continue
            observations.append(
                {
                    "label": str(det.label or ""),
                    "track_id": str(det.track_id or ""),
                    "confidence": float(det.confidence),
                    "x": float(det.position.x),
                    "y": float(det.position.y),
                    "frame_id": str(det.position_frame),
                }
            )
        if not observations:
            return
        self._dispatch_event(
            ScenarioEvent("targets", {"observations": observations})
        )

    def on_safety(self, msg: SafetyState) -> None:
        emergency = bool(msg.emergency_stop)
        with self._lock:
            was_emergency = self._emergency
            self._emergency = emergency
        self._dispatch_event(
            ScenarioEvent(
                "safety",
                {
                    "emergency_stop": emergency,
                    "reason": str(getattr(msg, "reason", "") or ""),
                },
            )
        )
        if emergency and not was_emergency:
            # 场景层已经发出 cancel 效果；这里再做一次兜底，防止漏取消。
            self.skill_executor.cancel_all()
        self._publish_status(force=True)

    def _on_skill_event(self, event: ScenarioEvent) -> None:
        if self._shutdown.is_set():
            return
        if event.name == "mission.dispatched":
            online = bool(event.data.get("online"))
            text = str(event.data.get("text") or "")
            source = str(event.data.get("source") or "text")
            self.runtime.note_dispatch("mission" if online else "mission_offline")
            message = (
                f"好的，执行：{text}"
                if online
                else "任务管理未在线，暂时不能执行。"
            )
            self.skill_executor.speak(message)
            self._publish_status(force=True)
            return

        if event.name == "search.result":
            event = self._with_search_distance(event)
        with self._lock:
            effects = self.runtime.handle_event(event, time.monotonic())
        self.skill_executor.execute(effects)
        self._publish_status()

    def on_tick_timer(self) -> None:
        if self._shutdown.is_set():
            return
        with self._lock:
            effects = self.runtime.tick(time.monotonic())
        if effects:
            self.skill_executor.execute(effects)
        self._publish_status()

    def on_status_timer(self) -> None:
        self._publish_status()

    # --------------------------------------------------------------- helpers
    def _with_search_distance(self, event: ScenarioEvent) -> ScenarioEvent:
        data = dict(event.data or {})
        if "distance_m" in data:
            return event
        target = data.get("target_pose")
        if not isinstance(target, Mapping):
            return event
        with self._lock:
            pose = self._pose
            pose_at = self._pose_at
        if pose is None or time.monotonic() - pose_at > 3.0:
            return event
        frame = str(target.get("frame_id") or "map")
        if frame not in ("", "map", pose.frame_id):
            return event
        try:
            distance = math.hypot(
                float(target.get("x", 0.0)) - pose.x,
                float(target.get("y", 0.0)) - pose.y,
            )
        except (TypeError, ValueError):
            return event
        if math.isfinite(distance) and distance <= 20.0:
            data["distance_m"] = distance
        return ScenarioEvent(event.name, data)

    def _dispatch_event(self, event: ScenarioEvent) -> None:
        with self._lock:
            effects = self.runtime.handle_event(event, time.monotonic())
        if effects:
            self.skill_executor.execute(effects)
        self._publish_status()

    def _publish_status(self, force: bool = False) -> None:
        now = time.monotonic()
        with self._lock:
            if not force and now - self._last_status_at < 0.9 / self.status_rate:
                return
            self._last_status_at = now
            payload = self.runtime.status(now)
            emergency = self._emergency
        payload["ok"] = True
        payload["emergency_stop"] = bool(emergency)
        payload.setdefault("search_active", False)
        if not payload.get("search_active"):
            payload["search_active"] = self.skill_executor.has_active("search.object")
        payload["calls"] = self.skill_executor.active_calls()
        payload["available_skills"] = self.catalog.available_skills()
        payload["updated_ms"] = int(time.time() * 1000)
        state = str(payload.get("state") or "")
        if state and state != self._last_state:
            self._last_state = state
            self.get_logger().info(
                f"scenario {payload.get('scenario')} state={state} "
                f"detail={payload.get('detail')}"
            )
        try:
            self.pub_status.publish(
                String(data=json.dumps(payload, ensure_ascii=False))
            )
        except Exception as exc:  # noqa: BLE001
            self.get_logger().warn(f"publish scenario status failed: {exc}")

    def shutdown(self) -> None:
        self._shutdown.set()
        self.skill_executor.shutdown()


def _num(cfg: Mapping[str, Any], key: str, default: float) -> float:
    try:
        return float(cfg.get(key, default))
    except (TypeError, ValueError):
        return float(default)


def _flag(cfg: Mapping[str, Any], key: str, default: bool) -> bool:
    value = cfg.get(key, default)
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in {"1", "true", "yes", "on"}


def _delivery_pose(raw: Any, parser: InstructionParser) -> Pose2D:
    if isinstance(raw, Mapping):
        return Pose2D(
            float(raw.get("x", 0.0)),
            float(raw.get("y", 0.0)),
            float(raw.get("yaw", 0.0)),
            str(raw.get("frame_id") or "map"),
        )
    if isinstance(raw, (list, tuple)) and len(raw) >= 2:
        return Pose2D(float(raw[0]), float(raw[1]), float(raw[2]) if len(raw) > 2 else 0.0)
    home = parser.home_pose
    return Pose2D(float(home[0]), float(home[1]), float(home[2]), "map")


def main(args=None):
    rclpy.init(args=args)
    node = ScenarioNode()
    executor = MultiThreadedExecutor(num_threads=5)
    executor.add_node(node)
    try:
        executor.spin()
    except (KeyboardInterrupt, ExternalShutdownException):
        pass
    finally:
        node.shutdown()
        node.destroy_node()
        executor.shutdown()
        if rclpy.ok():
            rclpy.shutdown()


if __name__ == "__main__":
    main()
