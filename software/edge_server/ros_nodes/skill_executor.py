"""把 L3 场景效果翻译成 L1/L2 ROS 调用（唯一一处 ROS 适配）。

场景层只产生 :class:`ScenarioEffect`；本执行器负责：

- ``speak``        -> ``/body/say``
- ``call``         -> Action/Service/Topic（search / navigate / explore / map）
- ``cancel``       -> 取消对应 Action goal（按 skill 粒度）
- ``mission``      -> ``/center/mission_request``（长任务转交 task_manager）

它不决定“什么时候找、找什么、失败说什么”，这些都在纯逻辑场景里。
"""

from __future__ import annotations

import threading
import time
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Mapping, Optional

from action_msgs.msg import GoalStatus
from rclpy.action import ActionClient
from rclpy.callback_groups import ReentrantCallbackGroup
from std_msgs.msg import String

from edge_server.core.pose_utils import Pose2D, make_pose_stamped, pose_from_msg
from edge_server.core.scenarios import ScenarioEffect, ScenarioEvent
from custom_msgs.action import Explore, NavigateTo, SearchObject
from custom_msgs.msg import TaskRequest
from custom_msgs.srv import MapControl


EventCallback = Callable[[ScenarioEvent], None]


@dataclass
class ActiveCall:
    call_id: str
    skill: str
    params: Dict[str, Any]
    started_at: float
    state: str = "starting"
    goal_handle: Any = None
    canceled: bool = False


class RosSkillExecutor:
    """技能执行器。线程安全的入口是 :meth:`execute` / :meth:`cancel_skill`。"""

    def __init__(
        self,
        node,
        on_event: EventCallback,
        config: Optional[Mapping[str, Any]] = None,
    ):
        self.node = node
        self.on_event = on_event
        cfg = dict(config or {})
        self.say_topic = str(cfg.get("say_topic", "/body/say"))
        self.mission_topic = str(
            cfg.get("mission_request_topic", "/center/mission_request")
        )
        self.search_action = str(cfg.get("search_action", "/center/search_object"))
        self.explore_action = str(cfg.get("explore_action", "/center/explore"))
        self.navigate_action = str(cfg.get("navigate_action", "/center/navigate_to"))
        self.map_service = str(cfg.get("map_service", "/center/map_control"))
        self.server_wait_sec = max(0.0, float(cfg.get("server_wait_sec", 2.0)))
        self.default_min_confidence = float(cfg.get("min_confidence", 0.5))
        self.default_max_duration = float(cfg.get("max_duration_sec", 300.0))
        self.default_standoff = float(cfg.get("standoff_distance", 0.6))
        self.default_explore_if_not_found = bool(
            cfg.get("explore_if_not_found", True)
        )
        self.default_save_map = bool(cfg.get("save_map", False))

        self._lock = threading.RLock()
        self._calls: Dict[str, ActiveCall] = {}
        self._handlers: Dict[str, Callable[[Dict[str, Any]], None]] = {}
        self._counter = 0
        self._cb_group = ReentrantCallbackGroup()

        self.pub_say = node.create_publisher(String, self.say_topic, 10)
        self.pub_mission = node.create_publisher(
            TaskRequest, self.mission_topic, 10
        )
        self.search_client = ActionClient(
            node,
            SearchObject,
            self.search_action,
            callback_group=self._cb_group,
        )
        self.explore_client = ActionClient(
            node,
            Explore,
            self.explore_action,
            callback_group=self._cb_group,
        )
        self.navigate_client = ActionClient(
            node,
            NavigateTo,
            self.navigate_action,
            callback_group=self._cb_group,
        )
        self.map_client = node.create_client(
            MapControl, self.map_service, callback_group=self._cb_group
        )

    # ------------------------------------------------------------------ public
    def register_handler(
        self, skill: str, handler: Callable[[Dict[str, Any]], None]
    ) -> None:
        """注册自定义 skill 适配器（例如机械臂 Action），不改场景代码。"""
        self._handlers[str(skill)] = handler

    def execute(self, effects: List[ScenarioEffect]) -> None:
        for effect in effects:
            try:
                self._execute_one(effect)
            except Exception as exc:  # noqa: BLE001 - 单个效果失败不能拖垮场景
                self.node.get_logger().warn(
                    f"execute effect {effect.kind!r} failed: {exc}"
                )

    def cancel_skill(self, skill: str, reason: str = "") -> None:
        skill = str(skill or "")
        with self._lock:
            calls = [
                call
                for call in self._calls.values()
                if call.skill == skill and not call.canceled
            ]
        for call in calls:
            call.canceled = True
            handle = call.goal_handle
            if handle is not None:
                try:
                    handle.cancel_goal_async()
                except Exception:  # noqa: BLE001
                    pass
            else:
                # goal 还没发出去：直接结束这次调用，避免场景等一个不存在的回调。
                if self._pop(call.call_id) is not None:
                    self._emit_canceled(call)
        if reason:
            self.node.get_logger().info(f"cancel {skill}: {reason}")

    def cancel_mission(self) -> None:
        """通知 task_manager 取消当前长任务（mission/explore/navigate）。"""
        try:
            msg = TaskRequest()
            msg.task_id = f"mission_cancel_{int(time.time() * 1000)}"
            msg.task_type = "cancel"
            msg.language_instruction = "stop"
            msg.voice_instruction = ""
            msg.priority = 0
            msg.enable_reverse = False
            self.pub_mission.publish(msg)
            self.node.get_logger().info("mission cancel requested")
        except Exception as exc:  # noqa: BLE001 - 取消失败不能阻塞 stop
            self.node.get_logger().warn(f"cancel mission failed: {exc}")

    def cancel_all(self) -> None:
        with self._lock:
            skills = {call.skill for call in self._calls.values()}
        for skill in skills:
            self.cancel_skill(skill, "shutdown/emergency")

    def active_calls(self) -> List[Dict[str, Any]]:
        now = time.monotonic()
        with self._lock:
            return [
                {
                    "call_id": call.call_id,
                    "skill": call.skill,
                    "state": call.state,
                    "age_sec": max(0.0, now - call.started_at),
                    "canceled": bool(call.canceled),
                }
                for call in self._calls.values()
            ]

    def has_active(self, skill: str) -> bool:
        with self._lock:
            return any(
                call.skill == skill and not call.canceled
                for call in self._calls.values()
            )

    def shutdown(self) -> None:
        self.cancel_all()

    # --------------------------------------------------------------- dispatch
    def _execute_one(self, effect: ScenarioEffect) -> None:
        if effect.kind == "speak":
            self.speak(effect.text)
        elif effect.kind == "start_search":
            params = dict(effect.params or {})
            params.setdefault("target_label", effect.target_label)
            self._start_call("search.object", params)
        elif effect.kind == "cancel_search":
            self.cancel_skill("search.object", effect.reason or "legacy cancel")
        elif effect.kind == "call":
            self._start_call(effect.skill, dict(effect.params or {}))
        elif effect.kind == "cancel":
            self.cancel_skill(effect.skill, effect.reason or "scenario cancel")
        elif effect.kind == "mission":
            self._publish_mission(dict(effect.params or {}))
        else:
            self.node.get_logger().warn(f"unknown scenario effect: {effect.kind}")

    def speak(self, text: str) -> None:
        message = str(text or "").strip()
        if not message:
            return
        self.pub_say.publish(String(data=message))
        self.node.get_logger().info(f"say: {message}")

    def _start_call(self, skill: str, params: Dict[str, Any]) -> None:
        if skill == "speech.say":
            self.speak(str(params.get("text") or ""))
            return
        handler = self._handlers.get(skill)
        if handler is not None:
            try:
                handler(params)
            except Exception as exc:  # noqa: BLE001
                self._emit_failure(skill, f"skill handler failed: {exc}")
            return
        if skill in ("arm.pick", "arm.place"):
            # 能力目录默认关闭；这里兜底返回失败，绝不伪造抓取成功。
            self._emit_failure(skill, "skill not available (arm not connected)")
            return
        if skill == "mapping.control":
            self._call_map(params)
            return
        if skill in ("search.object", "search.explore", "navigation.navigate_to"):
            call = self._new_call(skill, params)
            threading.Thread(
                target=self._send_goal_thread,
                args=(call,),
                name=f"skill-{call.call_id}",
                daemon=True,
            ).start()
            return
        self._emit_failure(skill, f"unsupported skill: {skill}")

    # ---------------------------------------------------------------- actions
    def _new_call(self, skill: str, params: Dict[str, Any]) -> ActiveCall:
        with self._lock:
            self._counter += 1
            call_id = f"{skill.replace('.', '_')}_{self._counter}"
            call = ActiveCall(
                call_id=call_id,
                skill=skill,
                params=dict(params),
                started_at=time.monotonic(),
            )
            self._calls[call_id] = call
        return call

    def _pop(self, call_id: str) -> Optional[ActiveCall]:
        with self._lock:
            return self._calls.pop(str(call_id), None)

    def _get(self, call_id: str) -> Optional[ActiveCall]:
        with self._lock:
            return self._calls.get(str(call_id))

    def _client_for(self, skill: str):
        if skill == "search.object":
            return self.search_client
        if skill == "search.explore":
            return self.explore_client
        if skill == "navigation.navigate_to":
            return self.navigate_client
        return None

    def _send_goal_thread(self, call: ActiveCall) -> None:
        client = self._client_for(call.skill)
        if client is None:
            self._pop(call.call_id)
            self._emit_failure(call.skill, "no action client")
            return
        if not client.wait_for_server(timeout_sec=self.server_wait_sec):
            self._pop(call.call_id)
            self._emit_start_failure(call, "action server unavailable")
            return
        if self._get(call.call_id) is None:
            return
        if call.canceled:
            self._pop(call.call_id)
            self._emit_canceled(call)
            return
        try:
            goal = self._build_goal(call.skill, call.params)
            future = client.send_goal_async(
                goal,
                feedback_callback=lambda msg: self._on_feedback(call.call_id, msg),
            )
            future.add_done_callback(
                lambda done: self._on_goal_response(call.call_id, done)
            )
        except Exception as exc:  # noqa: BLE001
            self._pop(call.call_id)
            self._emit_start_failure(call, str(exc))

    def _build_goal(self, skill: str, params: Mapping[str, Any]):
        if skill == "search.object":
            goal = SearchObject.Goal()
            goal.task_id = str(
                params.get("task_id") or f"scenario_search_{int(time.time() * 1000)}"
            )
            goal.target_label = str(params.get("target_label") or "")
            goal.min_confidence = float(
                params.get("min_confidence", self.default_min_confidence)
            )
            goal.max_duration = float(
                params.get("max_duration", self.default_max_duration)
            )
            goal.standoff_distance = float(
                params.get("standoff_distance", self.default_standoff)
            )
            goal.explore_if_not_found = bool(
                params.get(
                    "explore_if_not_found", self.default_explore_if_not_found
                )
            )
            goal.save_map = bool(params.get("save_map", self.default_save_map))
            return goal
        if skill == "search.explore":
            goal = Explore.Goal()
            goal.mission_id = str(
                params.get("mission_id") or f"scenario_explore_{int(time.time() * 1000)}"
            )
            goal.max_duration = float(
                params.get("max_duration", self.default_max_duration)
            )
            goal.target_coverage = float(params.get("target_coverage", 0.9))
            return goal
        if skill == "navigation.navigate_to":
            goal = NavigateTo.Goal()
            frame_id = str(params.get("frame_id") or "map")
            pose = Pose2D(
                float(params.get("x", 0.0)),
                float(params.get("y", 0.0)),
                float(params.get("yaw", 0.0)),
                frame_id,
            )
            goal.target_pose = make_pose_stamped(
                frame_id, pose, self.node.get_clock().now().to_msg()
            )
            goal.tolerance_xy = float(params.get("tolerance_xy", 0.30))
            goal.tolerance_yaw = float(params.get("tolerance_yaw", 0.50))
            goal.timeout_sec = float(params.get("timeout_sec", 60.0))
            goal.goal_id = str(
                params.get("goal_id") or f"scenario_nav_{int(time.time() * 1000)}"
            )
            goal.avoid_obstacles = bool(params.get("avoid_obstacles", True))
            return goal
        raise ValueError(f"unsupported action skill: {skill}")

    def _on_goal_response(self, call_id: str, future) -> None:
        call = self._get(call_id)
        if call is None:
            return
        try:
            goal_handle = future.result()
        except Exception as exc:  # noqa: BLE001
            self._pop(call_id)
            self._emit_start_failure(call, str(exc))
            return
        if goal_handle is None or not getattr(goal_handle, "accepted", False):
            self._pop(call_id)
            self._emit_start_failure(call, "goal rejected")
            return
        call.goal_handle = goal_handle
        call.state = "active"
        result_future = goal_handle.get_result_async()
        result_future.add_done_callback(
            lambda done: self._on_result(call_id, done)
        )
        if call.canceled:
            try:
                goal_handle.cancel_goal_async()
            except Exception:  # noqa: BLE001
                pass
        self.on_event(
            ScenarioEvent(
                "skill.started",
                {"skill": call.skill, "call_id": call.call_id},
            )
        )
        if call.skill == "search.object":
            self.on_event(
                ScenarioEvent(
                    "search.started",
                    {
                        "target_label": call.params.get("target_label", ""),
                        "call_id": call.call_id,
                    },
                )
            )

    def _on_feedback(self, call_id: str, feedback_msg) -> None:
        call = self._get(call_id)
        if call is None or call.skill != "search.object":
            return
        fb = feedback_msg.feedback
        self.on_event(
            ScenarioEvent(
                "search.status",
                {
                    "state": str(getattr(fb, "state", "") or ""),
                    "target_label": str(
                        getattr(fb, "target_label", "")
                        or call.params.get("target_label", "")
                    ),
                    "detail": str(getattr(fb, "detail", "") or ""),
                    "explored_ratio": float(
                        getattr(fb, "explored_ratio", 0.0) or 0.0
                    ),
                    "best_confidence": float(
                        getattr(fb, "best_confidence", 0.0) or 0.0
                    ),
                    "task_id": str(call.params.get("task_id") or ""),
                    "call_id": call.call_id,
                },
            )
        )

    def _on_result(self, call_id: str, future) -> None:
        call = self._pop(call_id)
        if call is None:
            return
        try:
            wrapped = future.result()
            result = wrapped.result
            status = int(wrapped.status)
        except Exception as exc:  # noqa: BLE001
            self._emit_failure(call.skill, f"result failed: {exc}")
            return
        success = status == GoalStatus.STATUS_SUCCEEDED
        if call.skill == "search.object":
            self.on_event(
                ScenarioEvent(
                    "search.result",
                    {
                        "found": bool(getattr(result, "found", False)),
                        "info": str(getattr(result, "info", "") or ""),
                        "confidence": float(
                            getattr(result, "confidence", 0.0) or 0.0
                        ),
                        "target_pose": self._pose_dict(
                            getattr(result, "target_pose", None)
                        ),
                        "approach_pose": self._pose_dict(
                            getattr(result, "approach_pose", None)
                        ),
                        "elapsed_sec": float(
                            getattr(result, "elapsed_sec", 0.0) or 0.0
                        ),
                        "call_id": call.call_id,
                        "task_id": str(call.params.get("task_id") or ""),
                        "canceled": bool(call.canceled),
                    },
                )
            )
            return
        if call.skill == "navigation.navigate_to":
            self.on_event(
                ScenarioEvent(
                    "nav.result",
                    {
                        "success": bool(getattr(result, "success", False)),
                        "info": str(getattr(result, "info", "") or ""),
                        "final_pose": self._pose_dict(
                            getattr(result, "final_pose", None)
                        ),
                        "elapsed_sec": float(
                            getattr(result, "elapsed_sec", 0.0) or 0.0
                        ),
                        "call_id": call.call_id,
                        "goal_id": str(call.params.get("goal_id") or ""),
                        "canceled": bool(call.canceled),
                    },
                )
            )
            return
        self.on_event(
            ScenarioEvent(
                "skill.result",
                {
                    "skill": call.skill,
                    "ok": bool(success),
                    "detail": str(getattr(result, "info", "") or ""),
                    "call_id": call.call_id,
                },
            )
        )

    # ------------------------------------------------------------------ misc
    def _call_map(self, params: Dict[str, Any]) -> None:
        call = self._new_call("mapping.control", params)
        threading.Thread(
            target=self._call_map_thread,
            args=(call,),
            name=f"skill-{call.call_id}",
            daemon=True,
        ).start()

    def _call_map_thread(self, call: ActiveCall) -> None:
        if not self.map_client.wait_for_service(timeout_sec=self.server_wait_sec):
            self._pop(call.call_id)
            self._emit_failure(call.skill, "map service unavailable")
            return
        if self._get(call.call_id) is None:
            return
        request = MapControl.Request()
        request.command = str(call.params.get("command") or "start")
        request.map_name = str(call.params.get("map_name") or "")
        request.reset_pose = bool(call.params.get("reset_pose", False))
        try:
            future = self.map_client.call_async(request)
            future.add_done_callback(
                lambda done: self._on_map_response(call.call_id, done)
            )
        except Exception as exc:  # noqa: BLE001
            self._pop(call.call_id)
            self._emit_failure(call.skill, str(exc))

    def _on_map_response(self, call_id: str, future) -> None:
        call = self._pop(call_id)
        if call is None:
            return
        try:
            response = future.result()
        except Exception as exc:  # noqa: BLE001
            self.on_event(
                ScenarioEvent(
                    "skill.result",
                    {
                        "skill": call.skill,
                        "ok": False,
                        "detail": str(exc),
                        "call_id": call.call_id,
                    },
                )
            )
            return
        self.on_event(
            ScenarioEvent(
                "skill.result",
                {
                    "skill": call.skill,
                    "ok": bool(getattr(response, "success", False)),
                    "detail": str(getattr(response, "msg", "") or ""),
                    "map_file": str(getattr(response, "map_file", "") or ""),
                    "call_id": call.call_id,
                },
            )
        )

    def _publish_mission(self, params: Mapping[str, Any]) -> None:
        msg = TaskRequest()
        text = str(params.get("text") or "")
        msg.task_id = str(
            params.get("task_id") or f"scenario_mission_{int(time.time() * 1000)}"
        )
        msg.language_instruction = text
        source = str(params.get("source") or "text")
        msg.voice_instruction = text if source == "voice" else ""
        msg.priority = 0
        msg.enable_reverse = True
        msg.task_type = str(params.get("mission_type") or "")
        msg.target_label = str(params.get("target_label") or "")
        msg.target_x = float(params.get("x", 0.0) or 0.0)
        msg.target_y = float(params.get("y", 0.0) or 0.0)
        msg.target_yaw = float(params.get("yaw", 0.0) or 0.0)
        msg.max_duration = float(params.get("max_duration", 0.0) or 0.0)
        msg.save_map = bool(params.get("save_map", False))
        msg.target_coverage = float(params.get("target_coverage", 0.0) or 0.0)
        online = int(self.pub_mission.get_subscription_count()) > 0
        try:
            self.pub_mission.publish(msg)
        except Exception as exc:  # noqa: BLE001
            self.node.get_logger().warn(f"publish mission failed: {exc}")
            online = False
        self.on_event(
            ScenarioEvent(
                "mission.dispatched",
                {"online": online, "text": text, "source": source},
            )
        )

    def _pose_dict(self, msg) -> Optional[Dict[str, Any]]:
        if msg is None:
            return None
        try:
            pose = pose_from_msg(msg)
        except Exception:  # noqa: BLE001
            return None
        return {
            "x": float(pose.x),
            "y": float(pose.y),
            "yaw": float(pose.yaw),
            "frame_id": str(pose.frame_id or ""),
        }

    def _emit_start_failure(self, call: ActiveCall, reason: str) -> None:
        if call.skill == "search.object":
            self.on_event(
                ScenarioEvent(
                    "search.start_failed",
                    {
                        "reason": str(reason),
                        "target_label": call.params.get("target_label", ""),
                        "task_id": str(call.params.get("task_id") or ""),
                        "call_id": call.call_id,
                    },
                )
            )
            return
        if call.skill == "navigation.navigate_to":
            self.on_event(
                ScenarioEvent(
                    "nav.result",
                    {
                        "success": False,
                        "info": str(reason),
                        "goal_id": str(call.params.get("goal_id") or ""),
                        "call_id": call.call_id,
                    },
                )
            )
            return
        self._emit_failure(call.skill, reason)

    def _emit_failure(self, skill: str, reason: str) -> None:
        self.on_event(
            ScenarioEvent(
                "skill.result",
                {
                    "skill": str(skill),
                    "ok": False,
                    "detail": str(reason),
                },
            )
        )

    def _emit_canceled(self, call: ActiveCall) -> None:
        if call.skill == "search.object":
            self.on_event(
                ScenarioEvent(
                    "search.result",
                    {
                        "found": False,
                        "info": "canceled",
                        "confidence": 0.0,
                        "task_id": str(call.params.get("task_id") or ""),
                        "canceled": True,
                    },
                )
            )
            return
        if call.skill == "navigation.navigate_to":
            self.on_event(
                ScenarioEvent(
                    "nav.result",
                    {
                        "success": False,
                        "info": "canceled",
                        "goal_id": str(call.params.get("goal_id") or ""),
                        "canceled": True,
                    },
                )
            )
            return
        self._emit_failure(call.skill, "canceled")
