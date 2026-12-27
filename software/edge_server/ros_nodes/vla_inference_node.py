"""vla_inference_node：多模态推理并发布动作意图。

输入：/center/synced_data /center/robot_state /task/request
输出：/center/action_intent /center/inference_result
"""

import threading
from concurrent.futures import ThreadPoolExecutor

import cv_bridge
import rclpy
from rclpy.executors import ExternalShutdownException
from rclpy.node import Node
from rclpy.qos import qos_profile_sensor_data

from edge_server.core.data_preprocessor import MultiModalPreprocessor
from edge_server.core.pose_utils import yaw_from_quaternion
from edge_server.core.vla_engine import ActionIntentDTO, VLAEngine
from edge_server.utils.clock import create_steady_clock
from edge_server.utils.config import load_config
from custom_msgs.msg import (
    ActionIntent,
    InferenceResult,
    RobotState,
    SafetyState,
    SyncedSensorData,
    SystemStatus,
    TaskRequest,
)


class VLAInferenceNode(Node):
    def __init__(self):
        super().__init__("vla_inference_node")
        self.cfg = load_config(self)
        vla_cfg = self.cfg.get("vla_engine", {})

        self.confidence_threshold = float(
            vla_cfg.get("confidence_threshold", 0.6)
        )
        self.preprocessor = MultiModalPreprocessor()
        # 任务关键词/航点配置在 instruction 段；VLA 规则桩也需要它来识别长任务
        vla_cfg = dict(vla_cfg)
        vla_cfg.setdefault("instruction", self.cfg.get("instruction", {}))
        self.vla = VLAEngine(vla_cfg)
        self.cv_bridge = cv_bridge.CvBridge()

        self.pub_intent = self.create_publisher(
            ActionIntent, "/center/action_intent", 10
        )
        self.pub_result = self.create_publisher(
            InferenceResult, "/center/inference_result", 10
        )

        self.create_subscription(
            SyncedSensorData,
            "/center/synced_data",
            self.on_synced,
            qos_profile_sensor_data,
        )
        self.create_subscription(
            RobotState, "/center/robot_state", self.on_robot_state, 10
        )
        self.create_subscription(TaskRequest, "/task/request", self.on_task, 10)
        self.create_subscription(SystemStatus, "/center/status", self.on_status, 10)
        self.create_subscription(
            SafetyState, "/center/safety_state", self.on_safety, 10
        )

        self.latest_data = None
        self.latest_robot_state = None
        self.latest_task = None
        self.mode = "auto"
        self.task_state = "IDLE"
        self.emergency_stop = False
        self.data_ok = True
        self._last_gate = None

        rate = max(1.0, float(vla_cfg.get("inference_rate", 10)))
        self._infer_executor = None
        self._infer_busy = False
        self._infer_lock = threading.Lock()
        center_status = self.vla.center_status()
        if center_status["remote_enabled"]:
            # 远程推理可能 >100 ms：单线程执行 + 只保留最新帧，避免阻塞
            # ROS 定时器/订阅回调；推理慢时自然丢帧，而不是排队。
            remote_cfg = dict(vla_cfg.get("remote") or {})
            max_rate = max(1.0, float(remote_cfg.get("max_rate_hz", 5.0)))
            rate = min(rate, max_rate)
            self._infer_executor = ThreadPoolExecutor(
                max_workers=1, thread_name_prefix="vla-center"
            )
        self._steady_clock = create_steady_clock()
        self.timer = self.create_timer(
            1.0 / rate, self.on_timer, clock=self._steady_clock
        )
        self.get_logger().info(
            f"vla_inference_node started ({rate:.1f} Hz), center={center_status}"
        )

    # ------------------------------------------------------------- callbacks
    def on_synced(self, msg: SyncedSensorData):
        self.latest_data = msg

    def on_robot_state(self, msg: RobotState):
        self.latest_robot_state = msg

    def on_task(self, msg: TaskRequest):
        self.latest_task = msg
        self.get_logger().info(
            f"task received: id={msg.task_id!r}, "
            f"instruction={msg.language_instruction!r}"
        )

    def on_status(self, msg: SystemStatus):
        self.mode = msg.mode
        self.task_state = msg.state
        self.emergency_stop = bool(msg.emergency_stop)

    def on_safety(self, msg: SafetyState):
        self.emergency_stop = bool(msg.emergency_stop)
        self.data_ok = bool(msg.data_ok)

    def _gate_reason(self):
        if self.emergency_stop:
            return "emergency_stop"
        if self.mode != "auto":
            return f"mode={self.mode}"
        if not self.data_ok:
            return "sensor_data_timeout"
        if self.task_state not in ("RECEIVING_DATA", "INFERENCING", "EXECUTING"):
            return f"task_state={self.task_state}"
        if self.latest_task is None:
            return "waiting_for_task"
        return None

    def _publish(self, intent_dto: ActionIntentDTO, status: str, description: str):
        intent = ActionIntent()
        intent.task_id = intent_dto.task_id
        intent.target = intent_dto.target
        intent.intent = intent_dto.intent
        intent.value = float(intent_dto.value)
        intent.confidence = float(intent_dto.confidence)
        intent.reverse_request = bool(intent_dto.reverse_request)
        intent.task_type = intent_dto.task_type
        intent.object_label = intent_dto.object_label
        intent.goal_x = float(intent_dto.goal_x)
        intent.goal_y = float(intent_dto.goal_y)
        intent.goal_yaw = float(intent_dto.goal_yaw)
        intent.waypoint = intent_dto.waypoint
        intent.arm_joint_names = list(intent_dto.arm_joint_names)
        intent.arm_positions = [float(value) for value in intent_dto.arm_positions]
        self.pub_intent.publish(intent)

        result = InferenceResult()
        result.task_id = intent_dto.task_id
        result.action_type = intent_dto.intent
        result.confidence = float(intent_dto.confidence)
        result.status = status
        result.description = description
        self.pub_result.publish(result)

    # ---------------------------------------------------------------- main loop
    def on_timer(self):
        reason = self._gate_reason()
        if reason is not None:
            if reason != self._last_gate:
                self._last_gate = reason
                self.get_logger().info(f"inference paused: {reason}")
                self._publish(
                    ActionIntentDTO(
                        task_id=self.latest_task.task_id if self.latest_task else "",
                        intent="stop",
                        confidence=0.0,
                    ),
                    "paused",
                    reason,
                )
            return
        if self._last_gate is not None:
            self.get_logger().info("inference resumed")
            self._last_gate = None

        # 远程推理在后台执行：只保留最新帧，进行中的请求不排队
        if self._infer_executor is not None and self._infer_busy:
            return

        # 定时器与传感器频率可能交错触发，没有新帧时直接等待，不应视为故障
        if self.latest_data is None:
            return

        msg = self.latest_data
        # 只处理新帧，避免同一帧被重复推理
        self.latest_data = None
        if msg is None:
            return

        try:
            cv_image = self.cv_bridge.imgmsg_to_cv2(
                msg.image, desired_encoding="bgr8"
            )
            image = self.preprocessor.process_image(cv_image)
            laser = self.preprocessor.process_laser(msg.laser.ranges)
            audio = self.preprocessor.process_audio(
                msg.audio.data, sample_rate=msg.audio.sample_rate
            )
        except Exception as exc:  # noqa: BLE001 - 单帧异常不应导致节点退出
            self.get_logger().error(f"failed to preprocess sensor data: {exc}")
            self._publish(
                ActionIntentDTO(
                    task_id=self.latest_task.task_id, intent="stop", confidence=0.0
                ),
                "error",
                f"preprocess_error: {exc}",
            )
            return

        odom = msg.odom
        orientation = odom.pose.pose.orientation
        odom_data = {
            "x": odom.pose.pose.position.x,
            "y": odom.pose.pose.position.y,
            "yaw": yaw_from_quaternion(
                orientation.x,
                orientation.y,
                orientation.z,
                orientation.w,
            ),
        }
        joint_state = msg.joint_state
        if not joint_state.name and self.latest_robot_state is not None:
            joint_state = self.latest_robot_state.joint_state
        joint_data = dict(zip(joint_state.name, joint_state.position))
        task = self.latest_task
        instruction = (
            task.language_instruction.strip()
            or task.voice_instruction.strip()
            or ""
        )

        dto = self.preprocessor.pack(
            image,
            laser,
            audio,
            odom_data,
            joint_data,
            task_id=task.task_id,
            instruction=instruction,
        )
        # Center/SmolVLA 需要原始分辨率相机帧，而不是 224x224 预处理图
        dto.image_raw = cv_image

        if self._infer_executor is not None:
            with self._infer_lock:
                if self._infer_busy:
                    return
                self._infer_busy = True
            try:
                self._infer_executor.submit(self._infer_remote, dto, instruction)
            except RuntimeError as exc:  # executor 已关闭（节点退出中）
                with self._infer_lock:
                    self._infer_busy = False
                self.get_logger().warn(f"submit VLA inference failed: {exc}")
            return

        self._handle_intent(self.vla.predict(dto), instruction)

    def _infer_remote(self, dto, instruction: str) -> None:
        """后台线程：调用 Center Server 并把结果发布到动作意图话题。"""

        intent_dto = None
        try:
            intent_dto = self.vla.predict(dto)
        except Exception as exc:  # noqa: BLE001 - 远程异常不能拖垮节点
            self.get_logger().error(f"remote VLA inference failed: {exc}")
            self._publish(
                ActionIntentDTO(
                    task_id=getattr(dto, "task_id", ""),
                    intent="stop",
                    confidence=0.0,
                    source="center",
                ),
                "error",
                f"inference_error: {exc}",
            )
        else:
            # 推理期间可能急停/切模式/换任务，结果过期就不再执行
            if self._gate_reason() is None:
                self._handle_intent(intent_dto, instruction)
        finally:
            with self._infer_lock:
                self._infer_busy = False

    def _handle_intent(self, intent_dto: ActionIntentDTO, instruction: str) -> None:
        if intent_dto.confidence < self.confidence_threshold:
            # DESIGN.md 11：置信度低时停止执行并请求确认
            stop_dto = ActionIntentDTO(
                task_id=intent_dto.task_id,
                target=intent_dto.target,
                intent="stop",
                value=0.0,
                confidence=intent_dto.confidence,
            )
            self._publish(
                stop_dto,
                "needs_confirmation",
                f"low confidence {intent_dto.confidence:.2f} for "
                f"instruction {instruction!r}",
            )
            return

        self._publish(
            intent_dto,
            "running",
            f"source={intent_dto.source} intent={intent_dto.intent} "
            f"instruction={instruction!r}",
        )
        self.get_logger().debug(
            f"source={intent_dto.source} intent={intent_dto.intent} "
            f"value={intent_dto.value:.2f} "
            f"confidence={intent_dto.confidence:.2f}"
        )

    def close(self) -> None:
        executor = self._infer_executor
        self._infer_executor = None
        if executor is not None:
            # 等待在途请求结束（受 remote.timeout_sec 限制），避免 destroy_node
            # 之后工作线程还 publish。
            executor.shutdown(wait=True, cancel_futures=True)


def main(args=None):
    rclpy.init(args=args)
    node = VLAInferenceNode()
    try:
        rclpy.spin(node)
    except (KeyboardInterrupt, ExternalShutdownException):
        pass
    finally:
        node.close()
        node.vla.unload()
        node.destroy_node()
        if rclpy.ok():
            rclpy.shutdown()


if __name__ == "__main__":
    main()
