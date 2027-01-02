"""edge_server_node：树莓派上的 Edge Server（网页 + 底盘串口 + ROS 桥）。

本节点合并了网页/手柄服务与底盘串口桥，承担：

- HTTP 80：手柄页、数字孪生 dashboard、``/cmd``、``/status``、``/api/*``；
- HTTP 8080：ROS 相机 ``/camera/image_raw`` 的 MJPEG 图传；
- UART：树莓派直连 STM32 USART3（115200 8N1，ASCII 命令 + ``$B`` 遥测）；
- ROS：``/cmd_vel`` -> STM32，STM32 遥测 -> ``/odom``、``/joint_states``、
  ``/base/status``。

行为约定：
- 网页按钮/摇杆按下时下发一次，松开/停止时再下发一次；默认不周期性重发
  （``edge.motion.resend_manual=true`` 可恢复旧行为）；
- ROS/API ``raw:`` 命令保留 PWM 第二字节，按 ``keepalive_ms`` 刷新并带 1s 租约；
- 网页手动控制优先于 ROS ``/cmd_vel``，避免导航和手柄互相抢方向。
"""

from __future__ import annotations

import base64
import contextlib
import json
import math
import os
import platform
import socket
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Tuple

import rclpy
from geometry_msgs.msg import PoseWithCovarianceStamped, TransformStamped, Twist
from nav_msgs.msg import OccupancyGrid, Odometry
from rclpy.callback_groups import MutuallyExclusiveCallbackGroup
from rclpy.executors import ExternalShutdownException, MultiThreadedExecutor
from rclpy.node import Node
from rclpy.qos import (
    DurabilityPolicy,
    QoSProfile,
    ReliabilityPolicy,
    qos_profile_sensor_data,
)
from sensor_msgs.msg import Image, JointState, LaserScan
from std_msgs.msg import String
from tf2_ros import TransformBroadcaster
from trajectory_msgs.msg import JointTrajectory

from edge_server.core.arm_control import (
    ArmController,
    ArmProtocol,
)
from edge_server.core.body_drive import BodyDriveConfig, twist_to_body_command
from edge_server.core.event_hub import EdgeEventHub
from edge_server.core.command import (
    CATALOG,
    DEFAULT_COMMAND_TOPIC,
    DEFAULT_HISTORY_SIZE,
    DEFAULT_RESULT_TOPIC,
    SOURCE_API,
    CommandBatch,
    CommandError,
    CommandParser,
    CommandRequest,
    CommandRouter,
    catalog_payload,
    legacy_request,
    parse_payload,
)
from edge_server.core.microphone import MicrophoneManager
from edge_server.core.odometry import MecanumGeometry, WheelOdometry, wheel_names
from edge_server.core.pose_utils import yaw_from_quaternion
from edge_server.core.power import PowerMonitor
from edge_server.core.speaker import SpeakerError, SpeakerManager
from edge_server.edge_control import (
    BodyTelemetry,
    MotionState,
    button_command,
    parse_body_line,
    stick_command,
)
from edge_server.edge_web import EdgeHttpApp, EdgeHttpServer, MjpegServer
from edge_server.utils.clock import create_steady_clock
from edge_server.utils.coerce import int_or
from edge_server.utils.config import load_config
from edge_server.utils.network_env import (
    edge_health_url,
    edge_ip,
    edge_params_url,
)
from edge_server.yolo_service import YoloService
from custom_msgs.msg import AudioData, NavStatus, SafetyState

try:  # 相机/图传是可降级能力，缺失时网页仍可用
    import cv2  # type: ignore
    from cv_bridge import CvBridge  # type: ignore
except Exception:  # noqa: BLE001
    cv2 = None
    CvBridge = None


def _local_ip() -> str:
    """Edge 对外 IP：部署前分配的 EDGE_SERVER_IP 优先，缺失才回退主机名。"""

    configured = edge_ip()
    if configured:
        return configured
    try:
        return str(socket.gethostbyname(socket.gethostname()))
    except OSError:
        return "127.0.0.1"



def _free_memory_bytes() -> int:
    try:
        with open("/proc/meminfo", "r", encoding="ascii") as handle:
            for line in handle:
                if line.startswith("MemAvailable:"):
                    return int(line.split()[1]) * 1024
    except (OSError, ValueError, IndexError):
        pass
    return 0


class SerialLink:
    """STM32 串口读写线程；断线自动重连。"""

    def __init__(
        self,
        port: str,
        baud: int,
        on_line,
        on_state,
        *,
        reconnect_sec: float = 2.0,
    ) -> None:
        self.port = str(port)
        self.baud = int(baud)
        self.reconnect_sec = max(0.2, float(reconnect_sec))
        self._on_line = on_line
        self._on_state = on_state
        self._serial = None
        self._lock = threading.Lock()
        self._closing = threading.Event()
        self._thread = threading.Thread(
            target=self._loop, name="edge-serial", daemon=True
        )
        self._connected = False

    @property
    def connected(self) -> bool:
        with self._lock:
            return bool(self._connected)

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._closing.set()
        with self._lock:
            serial_port = self._serial
            self._serial = None
        if serial_port is not None:
            try:
                serial_port.close()
            except Exception:  # noqa: BLE001
                pass
        if self._thread.is_alive():
            self._thread.join(timeout=1.0)

    def write(self, command: str) -> bool:
        text = str(command or "").strip()
        if not text:
            return False
        with self._lock:
            serial_port = self._serial
            if serial_port is None:
                return False
            try:
                serial_port.write((text + "\n").encode("ascii"))
                serial_port.flush()
                return True
            except Exception:  # noqa: BLE001
                return False

    def _loop(self) -> None:
        while not self._closing.is_set():
            try:
                import serial  # type: ignore
            except Exception:  # noqa: BLE001
                self._set_state(False)
                self._closing.wait(2.0)
                continue
            serial_port = None
            try:
                serial_port = serial.Serial(
                    self.port,
                    self.baud,
                    timeout=0.05,
                    write_timeout=0.05,
                )
                with self._lock:
                    self._serial = serial_port
                self._set_state(True)
                while not self._closing.is_set():
                    line = serial_port.readline()
                    if not line:
                        continue
                    text = line.decode("utf-8", "replace").strip()
                    if text:
                        try:
                            self._on_line(text)
                        except Exception:  # noqa: BLE001
                            pass
            except Exception:  # noqa: BLE001
                self._set_state(False)
                self._closing.wait(self.reconnect_sec)
            finally:
                with self._lock:
                    if self._serial is serial_port:
                        self._serial = None
                if serial_port is not None:
                    try:
                        serial_port.close()
                    except Exception:  # noqa: BLE001
                        pass

    def _set_state(self, connected: bool) -> None:
        with self._lock:
            if self._connected == connected:
                return
            self._connected = connected
        try:
            self._on_state(connected)
        except Exception:  # noqa: BLE001
            pass


class EdgeServerNode(Node):
    def __init__(self) -> None:
        super().__init__("edge_server_node")
        self.cfg = load_config(self)
        base_cfg = dict(self.cfg.get("base") or {})
        edge_cfg = dict(self.cfg.get("edge") or {})
        web_cfg = dict(edge_cfg.get("web") or {})
        camera_cfg = dict(edge_cfg.get("camera") or {})
        # 命令层在 HTTP 启动后随时可能被调用；这些开关提前初始化，避免启动窗口竞态。
        self.camera_enabled = bool(camera_cfg.get("enabled", True))
        motion_cfg = dict(edge_cfg.get("motion") or {})
        speaker_cfg = dict(edge_cfg.get("speaker") or {})
        mic_cfg = dict(speaker_cfg.get("microphone") or {})
        power_cfg = dict(edge_cfg.get("power") or {})
        arm_cfg = dict(self.cfg.get("arm") or {})

        self.started_monotonic = time.monotonic()
        self.hostname = socket.gethostname()
        self.ip_address = _local_ip()
        # 对外网页端口来自 YAML/env（EDGE_SERVER_HTTP_PORT），用于拼接模块 URL。
        self.web_port = int(web_cfg.get("port", 80))
        self.platform_name = platform.platform()
        self._state_lock = threading.Lock()
        self._odom_lock = threading.Lock()
        self._health_lock = threading.Lock()
        self._jpeg_lock = threading.Lock()
        self._params_lock = threading.Lock()
        # 机械臂/底盘互斥锁：串行化“检查互锁 + 入队 ESP32 命令”，RLock 允许
        # 命令处理过程中再次读取机械臂快照。
        self._arm_lock = threading.RLock()
        self.arm = ArmController(arm_cfg)
        self._arm_targets: Dict[str, int] = {}
        self._arm_warn_at = 0.0
        # ESP32 机械臂 HTTP 长连接：命令流队列 + 单活动连接 token。
        self._arm_stream_cond = threading.Condition(threading.RLock())
        self._arm_stream_client: Any = None
        self._arm_stream_queue: deque = deque()
        self._arm_stream_seq = 0
        self._arm_stream_last_send = 0.0
        self._arm_stream_connected_at = 0.0
        self._arm_stream_heartbeat_sec = max(
            0.5, float(arm_cfg.get("stream_heartbeat_sec", 2.0))
        )
        self._arm_last_ready: Optional[bool] = None
        # 回调组隔离：控制/安全/命令/各设备定时器互不排队。未显式指定时
        # 所有订阅和 timer 都落在节点默认的 MutuallyExclusiveCallbackGroup，
        # 一次 vcgencmd/pactl 阻塞就会拖住 /cmd_vel 等安全路径。
        self._control_group = MutuallyExclusiveCallbackGroup()
        self._safety_group = MutuallyExclusiveCallbackGroup()
        self._command_group = MutuallyExclusiveCallbackGroup()
        self._odom_group = MutuallyExclusiveCallbackGroup()
        self._status_group = MutuallyExclusiveCallbackGroup()
        self._keepalive_group = MutuallyExclusiveCallbackGroup()
        self._speaker_group = MutuallyExclusiveCallbackGroup()
        self._power_group = MutuallyExclusiveCallbackGroup()
        self._health_group = MutuallyExclusiveCallbackGroup()
        self._radar_group = MutuallyExclusiveCallbackGroup()

        self.telemetry = BodyTelemetry()
        self._last_uptime_ms: Optional[int] = None
        self._last_cliff_mask: Optional[int] = None
        self._telemetry_mono = 0.0
        self._serial_connected = False
        self._estop = False
        self._last_command = ""
        self._last_command_at = 0.0
        self._last_ros_command = ""
        self._ros_command_at = 0.0
        self._health_cache: Optional[dict] = None
        self._health_cache_at = 0.0
        self._health_refresh_wakeup = threading.Event()
        self._health_stop_event = threading.Event()
        self._health_worker = threading.Thread(
            target=self._health_loop,
            name="edge-health-refresh",
            daemon=True,
        )
        self._health_worker.start()
        self._jpeg_seq = 0
        self._jpeg_bytes: Optional[bytes] = None
        self._jpeg_at = 0.0
        self._jpeg_warned = False
        # MJPEG 图传：ROS 回调只投递"最新一帧"，JPEG 编码放到独立线程，
        # 避免 1 Hz 的电源/音箱等阻塞回调把相机回调堵在 executor 里，
        # 也避免编码慢于取流时在 DDS 队列里堆积旧帧（延迟的主要来源）。
        self._jpeg_pending: Optional[Image] = None
        self._jpeg_pending_lock = threading.Lock()
        self._jpeg_wakeup = threading.Event()
        self._jpeg_worker: Optional[threading.Thread] = None
        self._jpeg_worker_stop = threading.Event()
        self._stream_width = 0
        self._stream_height = 0
        self._cam_rx = 0
        self._cam_enc = 0
        self._cam_enc_ms = 0.0
        self._cam_stat_at = time.monotonic()
        # 场景编排（L3）：网页/HTTP 文本统一走 /api/command -> /edge/command；
        # 场景节点把 /center/scenario_status 发回来供 GET /api/scenario 使用。
        scenario_cfg = dict(self.cfg.get("scenario") or {})
        self.scenario_command_topic = str(
            scenario_cfg.get("command_topic", "/edge/scenario_command")
        )
        self.scenario_status_topic = str(
            scenario_cfg.get("status_topic", "/center/scenario_status")
        )
        # 统一命令层：/edge/command <- Edge；/edge/command_result -> Edge。
        self.unified_command_topic = str(
            scenario_cfg.get("unified_command_topic", DEFAULT_COMMAND_TOPIC)
        )
        self.command_result_topic = str(
            scenario_cfg.get("command_result_topic", DEFAULT_RESULT_TOPIC)
        )
        nav_cfg = dict(self.cfg.get("navigation") or {})
        self.nav_status_topic = str(
            nav_cfg.get("status_topic", "/center/nav_status")
        )
        self._nav_status: Optional[dict] = None
        self._nav_status_at = 0.0
        self._voice_lock = threading.Lock()
        self._voice_status: Optional[dict] = None
        self._voice_status_mono = 0.0
        self._voice_last_text = ""
        self._voice_last_state = ""

        state_file = str(
            edge_cfg.get("state_file", "~/.config/rush-mog/edge_params.json")
        )
        self._state_file = os.path.expanduser(state_file)
        saved = self._load_state()
        self._stream_fps = max(
            1,
            min(
                30,
                int_or(
                    saved.get("stream_fps"),
                    int_or(camera_cfg.get("fps"), 10),
                ),
            ),
        )
        if "speaker_volume" in saved:
            speaker_cfg["volume"] = saved.get("speaker_volume")
        if "microphone_volume" in saved:
            mic_cfg["volume"] = saved.get("microphone_volume")
        if "microphone_gain" in saved:
            mic_cfg["gain"] = saved.get("microphone_gain")
        keepalive_ms = int_or(
            saved.get("motion_keepalive_ms"),
            int_or(motion_cfg.get("keepalive_ms"), 200),
        )
        self.motion = MotionState(
            keepalive_ms=keepalive_ms,
            raw_lease_sec=float(motion_cfg.get("raw_lease_sec", 1.0)),
            resend_manual=bool(motion_cfg.get("resend_manual", False)),
        )
        # 运行事件环形缓冲：最新在前，最多 120 条；服务重启后清空。
        self._events = deque(maxlen=120)
        self._events_lock = threading.Lock()
        self._event_seq = 0
        self._event_last_at = 0.0
        self._event_last_key = ""
        self._last_ros_event_command = ""
        # 统一业务/事件 SSE：有界队列、慢客户端丢旧保新、关键事件不丢。
        self.event_hub = EdgeEventHub()
        self._event_signatures: Dict[str, str] = {}
        self._event_signatures_lock = threading.Lock()

        # 蓝牙音箱：自动连接 + 语音播报；配置缺失/禁用时不影响底盘控制。
        try:
            self.speaker = SpeakerManager(
                speaker_cfg,
                on_event=self._on_speaker_event,
            )
        except Exception as exc:  # noqa: BLE001
            self.get_logger().error(f"初始化音箱服务失败，已禁用: {exc}")
            self.speaker = SpeakerManager({"enabled": False})
        self.create_subscription(
            String,
            self.speaker.say_topic,
            self.on_say,
            10,
            callback_group=self._command_group,
        )
        self.pub_audio_status = self.create_publisher(
            String,
            self.speaker.status_topic,
            10,
        )
        try:
            self.microphone = MicrophoneManager(
                mic_cfg,
                speaker=self.speaker,
                on_event=self._on_speaker_event,
                on_audio_chunk=self._on_mic_chunk,
            )
        except Exception as exc:  # noqa: BLE001
            self.get_logger().error(f"初始化麦克风服务失败，已禁用: {exc}")
            self.microphone = MicrophoneManager(
                {"enabled": False}, speaker=self.speaker
            )
        self.pub_microphone = self.create_publisher(
            AudioData,
            self.microphone.topic,
            qos_profile_sensor_data,
        )
        self.pub_mic_status = self.create_publisher(
            String,
            self.microphone.status_topic,
            10,
        )
        self.pub_scenario_command = self.create_publisher(
            String,
            self.scenario_command_topic,
            10,
        )
        self.pub_unified_command = self.create_publisher(
            String,
            self.unified_command_topic,
            10,
        )
        self.create_subscription(
            String,
            self.command_result_topic,
            self.on_command_result,
            10,
            callback_group=self._command_group,
        )
        self.create_subscription(
            NavStatus,
            self.nav_status_topic,
            self.on_nav_status,
            10,
            callback_group=self._command_group,
        )
        voice_status_qos = QoSProfile(
            depth=1,
            reliability=ReliabilityPolicy.RELIABLE,
            durability=DurabilityPolicy.TRANSIENT_LOCAL,
        )
        self.create_subscription(
            String,
            self.scenario_status_topic,
            self.on_scenario_status,
            voice_status_qos,
            callback_group=self._command_group,
        )
        # 电源采样默认后台线程执行，status() 只读缓存，不再阻塞 ROS/HTTP 线程。
        power_cfg.setdefault("async_refresh", True)
        self.power = PowerMonitor(power_cfg)
        self.power.start()
        self.power_status_topic = str(
            power_cfg.get("status_topic", "/body/power_status")
            or "/body/power_status"
        )
        self.power_status_rate_hz = max(
            0.1, float(power_cfg.get("status_rate_hz", 1.0))
        )
        self.pub_power_status = self.create_publisher(
            String,
            self.power_status_topic,
            10,
        )

        self.odom_frame = str(base_cfg.get("odom_frame", "odom"))
        self.base_frame = str(base_cfg.get("base_frame", "base_link"))
        self.wheel_joint_names = list(
            base_cfg.get(
                "wheel_joint_names",
                [
                    "wheel_front_left_joint",
                    "wheel_front_right_joint",
                    "wheel_rear_left_joint",
                    "wheel_rear_right_joint",
                ],
            )
        )
        self.wheel_radius = float(base_cfg.get("wheel_radius", 0.048))
        self.wheel_names = wheel_names()
        # 编码器方向修正在解析入库时做一次（左轮镜像安装常见 raw 前进为负），
        # 这样 dashboard 的 wheel_mm_s、/odom、/joint_states 用的是同一套符号。
        self._body_signs = (
            float(base_cfg.get("sign_fl", 1.0)),
            float(base_cfg.get("sign_fr", 1.0)),
            float(base_cfg.get("sign_rl", 1.0)),
            float(base_cfg.get("sign_rr", 1.0)),
        )
        self.geometry = MecanumGeometry(
            wheel_radius=self.wheel_radius,
            wheelbase_x=float(base_cfg.get("wheelbase_x", 0.20)),
            track_y=float(base_cfg.get("track_y", 0.18)),
            encoder_cpr=float(base_cfg.get("encoder_cpr", 1320.0)),
            # 方向已在 _body_signs 统一修正，geometry 不再重复取反。
            sign_fl=1.0,
            sign_fr=1.0,
            sign_rl=1.0,
            sign_rr=1.0,
        )
        self.odom_state = WheelOdometry(geometry=self.geometry, frame_id=self.odom_frame)
        self._wheel_positions = [0.0, 0.0, 0.0, 0.0]
        self._last_odom_mono = time.monotonic()
        self.publish_tf = bool(base_cfg.get("publish_tf", False))

        body_cfg = dict(base_cfg.get("body_command") or {})
        self.drive_cfg = BodyDriveConfig(
            max_linear=float(body_cfg.get("max_linear", 0.35)),
            max_angular=float(body_cfg.get("max_angular", 1.0)),
            deadband_linear=float(body_cfg.get("deadband_linear", 0.02)),
            deadband_angular=float(body_cfg.get("deadband_angular", 0.05)),
            max_level=int(body_cfg.get("max_level", 9)),
            twist_mode=str(body_cfg.get("twist_mode", "priority")),
            arc_period_sec=float(body_cfg.get("arc_period_sec", 0.5)),
        )
        self.cmd_watchdog = max(0.1, float(base_cfg.get("watchdog_sec", 0.5)))

        self.pub_odom = self.create_publisher(Odometry, "/odom", 20)
        self.pub_joint = self.create_publisher(JointState, "/joint_states", 20)
        self.pub_status = self.create_publisher(String, "/base/status", 10)
        self.pub_cliff = self.create_publisher(String, "/body/cliff_status", 10)
        self.pub_arm_joint = self.create_publisher(JointState, "/arm/joint_states", 10)
        self.create_subscription(
            Twist,
            "/cmd_vel",
            self.on_cmd_vel,
            10,
            callback_group=self._control_group,
        )
        self.create_subscription(
            JointTrajectory,
            "/arm/trajectory",
            self.on_arm_trajectory,
            10,
            callback_group=self._control_group,
        )
        self.create_subscription(
            SafetyState,
            "/center/safety_state",
            self.on_safety,
            10,
            callback_group=self._safety_group,
        )
        self.tf_broadcaster = TransformBroadcaster(self) if self.publish_tf else None

        # 串口：base.enabled + edge_serial/serial 时启动；仿真可只跑网页。
        self.serial_enabled = bool(base_cfg.get("enabled", True))
        self.serial = SerialLink(
            str(base_cfg.get("port", "/dev/ttyUSB0")),
            int(base_cfg.get("baud", 115200)),
            self._on_serial_line,
            self._on_serial_state,
            reconnect_sec=float((base_cfg.get("edge_serial") or {}).get("reconnect_sec", 2.0)),
        )
        self._record_event("system", "Edge Server 启动", source="system", status="ok")
        if self.serial_enabled:
            self.serial.start()

        # 网页/API
        self._web_root = self._resolve_web_root(web_cfg)
        # 统一命令层：所有入口（/cmd、/api/command、ROS）都变成命令。
        command_cfg = dict(self.cfg.get("command") or {})
        self.command_parser = CommandParser(dict(self.cfg.get("instruction") or {}))
        self.command_router = CommandRouter(
            self._command_handlers(),
            forward=self._forward_commands,
            history_size=int(
                command_cfg.get("history_size", DEFAULT_HISTORY_SIZE)
            ),
        )
        self._move_timer: Optional[threading.Timer] = None
        self._move_token = 0
        # 真正的 YoloService 在相机/MJPEG 之后创建；先占位，命令处理函数据此判空。
        self.yolo = None
        self.app = EdgeHttpApp(
            self,
            static_root=self._web_root,
            # /model/* 只读下载；空 = share/edge_server/model（30 天缓存）。
            model_root=str(web_cfg.get("model_root", "") or ""),
            stream_port=int(web_cfg.get("stream_port", 8080)),
        )
        self.http = EdgeHttpServer(
            str(web_cfg.get("host", "0.0.0.0")),
            int(web_cfg.get("port", 80)),
            self.app,
        )
        self.http.start()

        # MJPEG：来自 ROS 相机；无 cv_bridge/相机时 503
        self.camera_enabled = bool(camera_cfg.get("enabled", True))
        self.camera_topic = str(camera_cfg.get("topic", "/camera/image_raw"))
        self.jpeg_quality = max(10, min(95, int_or(camera_cfg.get("quality"), 70)))
        # 只缩图传，不动 /camera/color/image_raw，感知链路保持原分辨率。
        self._stream_width = max(0, min(1920, int_or(camera_cfg.get("stream_width"), 0)))
        self._stream_height = max(0, min(1080, int_or(camera_cfg.get("stream_height"), 0)))
        self.mjpeg = MjpegServer(
            str(web_cfg.get("host", "0.0.0.0")),
            int(web_cfg.get("stream_port", 8080)),
            self.camera_snapshot,
            lambda: self.stream_fps,
            self.camera_available,
        )
        self.mjpeg.start()
        # YOLO 识别（/yolo 页面 + /api/yolo）：模型在包内 model/，onnxruntime 可选。
        # 模型懒加载：网页第一次开启识别时才建 ONNX session，不影响开机时间。
        self.yolo: Optional[YoloService] = None
        yolo_cfg = dict(web_cfg.get("yolo") or {})
        if bool(yolo_cfg.get("enabled", True)):
            try:
                self.yolo = YoloService(yolo_cfg, logger=self.get_logger())
                self.get_logger().info(
                    f"yolo service: model={self.yolo.model_path} (lazy load)"
                )
            except Exception as exc:  # noqa: BLE001
                self.get_logger().warn(f"yolo service disabled: {exc}")
        else:
            self.get_logger().info("yolo service disabled by config")
        self._camera_sub = None
        self._cv_bridge = None
        if self.camera_enabled:
            if cv2 is None or CvBridge is None:
                self.get_logger().warn(
                    "cv_bridge/opencv 不可用，/stream 将返回 503；网页/控制不受影响"
                )
            else:
                self._cv_bridge = CvBridge()
                self._camera_group = MutuallyExclusiveCallbackGroup()
                self._camera_sub = self.create_subscription(
                    Image,
                    self.camera_topic,
                    self.on_image,
                    # depth=1：只保留最新帧，编码慢时直接丢旧帧而不是排队。
                    QoSProfile(
                        depth=1,
                        reliability=ReliabilityPolicy.BEST_EFFORT,
                    ),
                    callback_group=self._camera_group,
                )
                self._jpeg_worker = threading.Thread(
                    target=self._jpeg_loop,
                    name="edge-camera-jpeg",
                    daemon=True,
                )
                self._jpeg_worker.start()
                self.get_logger().info(
                    f"camera stream topic: {self.camera_topic} "
                    f"(fps={self.stream_fps}, quality={self.jpeg_quality}, "
                    f"stream_width={self._stream_width or 'native'})"
                )

        # 雷达地图：/map + /scan + /center/pose 聚合给 dashboard（可选，缺失不影响控制）
        radar_cfg = dict(edge_cfg.get("radar") or {})
        self.radar_enabled = bool(radar_cfg.get("enabled", True))
        self.radar_max_cells = max(64, min(400, int_or(radar_cfg.get("max_cells"), 240)))
        self._radar_lock = threading.Lock()
        self._radar_map: Optional[dict] = None
        self._radar_map_at = 0.0
        self._radar_scan: Optional[dict] = None
        self._radar_scan_at = 0.0
        self._radar_pose: Optional[dict] = None
        self._radar_pose_at = 0.0
        if self.radar_enabled:
            # 订阅用 VOLATILE，兼容 slam_toolbox（VOLATILE）与 map_server
            # （TRANSIENT_LOCAL）两种发布端。
            map_qos = QoSProfile(
                depth=1,
                reliability=ReliabilityPolicy.RELIABLE,
                durability=DurabilityPolicy.VOLATILE,
            )
            self.create_subscription(
                OccupancyGrid,
                str(radar_cfg.get("map_topic", "/map") or "/map"),
                self.on_radar_map,
                map_qos,
                callback_group=self._radar_group,
            )
            self.create_subscription(
                LaserScan,
                str(radar_cfg.get("scan_topic", "/scan") or "/scan"),
                self.on_radar_scan,
                qos_profile_sensor_data,
                callback_group=self._radar_group,
            )
            self.create_subscription(
                PoseWithCovarianceStamped,
                str(radar_cfg.get("pose_topic", "/center/pose") or "/center/pose"),
                self.on_radar_pose,
                10,
                callback_group=self._radar_group,
            )
            self.get_logger().info("radar map: /map + /scan -> /api/radar")

        self._steady_clock = create_steady_clock()
        self._odom_timer = self.create_timer(
            1.0 / max(5.0, float(base_cfg.get("odom_rate_hz", 20.0))),
            self.on_odom_timer,
            callback_group=self._odom_group,
            clock=self._steady_clock,
        )
        self._status_timer = self.create_timer(
            1.0,
            self.on_status_timer,
            callback_group=self._status_group,
            clock=self._steady_clock,
        )
        self._arm_timer = self.create_timer(
            0.1,
            self.on_arm_timer,
            callback_group=self._status_group,
            clock=self._steady_clock,
        )
        self._keepalive_timer = self.create_timer(
            0.1,
            self.on_keepalive_timer,
            callback_group=self._keepalive_group,
            clock=self._steady_clock,
        )
        self._speaker_timer = self.create_timer(
            1.0 / max(0.1, self.speaker.status_rate_hz),
            self.on_speaker_timer,
            callback_group=self._speaker_group,
            clock=self._steady_clock,
        )
        self._power_timer = self.create_timer(
            1.0 / self.power_status_rate_hz,
            self.on_power_timer,
            callback_group=self._power_group,
            clock=self._steady_clock,
        )
        self._cam_stat_timer = self.create_timer(
            5.0,
            self.on_camera_stats_timer,
            callback_group=self._status_group,
            clock=self._steady_clock,
        )
        self._health_stream_timer = self.create_timer(
            5.0,
            self.on_health_stream_timer,
            callback_group=self._health_group,
            clock=self._steady_clock,
        )
        self.speaker.start()

        self.get_logger().info(
            f"edge_server_node started: web={self.http.info()}, "
            f"mjpeg={self.mjpeg.info()}, serial={self.serial.port}@{self.serial.baud}"
        )
        self.get_logger().info(
            f"edge state: ip={self.ip_address}, web_root={self._web_root}, "
            f"stream_fps={self._stream_fps}"
        )
        if self.serial_enabled:
            self.serial.write("0")

    # ------------------------------------------------------------- config/state
    def _resolve_web_root(self, web_cfg: Mapping[str, Any]) -> str:
        configured = str(web_cfg.get("root", "") or "").strip()
        if configured:
            return os.path.expanduser(configured)
        try:
            from ament_index_python.packages import get_package_share_directory

            return os.path.join(get_package_share_directory("edge_server"), "web")
        except Exception:  # noqa: BLE001
            return os.path.join(os.path.dirname(__file__), "..", "web")

    def _load_state(self) -> dict:
        try:
            with open(self._state_file, "r", encoding="utf-8") as handle:
                payload = json.load(handle)
            return payload if isinstance(payload, dict) else {}
        except (OSError, ValueError):
            return {}

    def _save_state(self) -> None:
        payload = {
            "motion_keepalive_ms": self.motion.keepalive_ms,
            "stream_fps": self.stream_fps,
            "speaker_volume": self.speaker.volume,
            "microphone_volume": self.microphone.volume,
            "microphone_gain": self.microphone.gain,
        }
        try:
            directory = os.path.dirname(self._state_file)
            if directory:
                os.makedirs(directory, exist_ok=True)
            temporary = self._state_file + ".tmp"
            with open(temporary, "w", encoding="utf-8") as handle:
                json.dump(payload, handle, ensure_ascii=False, indent=2)
            os.replace(temporary, self._state_file)
        except OSError as exc:
            self.get_logger().warn(f"save edge params failed: {exc}")

    @property
    def stream_fps(self) -> int:
        with self._params_lock:
            return int(self._stream_fps)

    # ------------------------------------------------------------- events
    def _record_event(
        self,
        kind: str,
        text: str,
        *,
        command: str = "",
        source: str = "",
        status: str = "info",
        critical: Optional[bool] = None,
    ) -> None:
        """写入运行事件环形缓冲（最新在前）并推送到统一 SSE 事件流。"""
        event_kind = str(kind)[:16]
        event_status = str(status)[:16]
        with self._events_lock:
            self._event_seq += 1
            event = {
                "id": int(self._event_seq),
                "ts_ms": int(time.time() * 1000.0),
                "kind": event_kind,
                "text": str(text)[:160],
                "command": str(command)[:8],
                "source": str(source)[:16],
                "status": event_status,
            }
            self._events.appendleft(event)
        if critical is None:
            critical = event_kind in {"speaker", "safety", "error", "cliff"} or (
                event_status == "error"
            )
        try:
            self.event_hub.publish("event", event, critical=bool(critical))
        except Exception:  # noqa: BLE001 - 事件流失败不影响控制/记录
            pass

    @staticmethod
    def _volatile_stripped(value: Any) -> Any:
        if isinstance(value, Mapping):
            return {
                key: EdgeServerNode._volatile_stripped(item)
                for key, item in value.items()
                if key
                not in {
                    "age_ms",
                    "updated_ms",
                    "checked_ms",
                    "server_time_ms",
                    "uptime_sec",
                    "elapsed_sec",
                }
            }
        if isinstance(value, (list, tuple)):
            return [EdgeServerNode._volatile_stripped(item) for item in value]
        return value

    def _signature_changed(self, key: str, payload: Any) -> bool:
        try:
            signature = json.dumps(
                self._volatile_stripped(payload),
                sort_keys=True,
                ensure_ascii=False,
                default=str,
            )
        except Exception:  # noqa: BLE001
            signature = repr(payload)
        with self._event_signatures_lock:
            if self._event_signatures.get(key) == signature:
                return False
            self._event_signatures[key] = signature
        return True

    def _publish_device_event(self, key: str, payload: Mapping[str, Any]) -> None:
        data = dict(payload)
        if not self._signature_changed(f"device:{key}", data):
            return
        try:
            self.event_hub.publish("device", {key: data}, critical=False)
        except Exception:  # noqa: BLE001
            pass

    def _record_command_event(
        self, command: str, source: str, *, delivered: bool = True
    ) -> None:
        text = str(command or "").strip()
        if not text:
            return
        now = time.monotonic()
        key = f"{source}:{text}:{1 if delivered else 0}"
        if key == self._event_last_key and (now - self._event_last_at) < 0.8:
            return
        # 摇杆/ROS 高频连续指令限流；停车命令始终记录。
        if text != "0" and (now - self._event_last_at) < 0.2:
            return
        self._event_last_key = key
        self._event_last_at = now
        self._record_event(
            "command",
            "指令已下发" if delivered else "指令已接受，串口未连接",
            command=text,
            source=source,
            status="ok" if delivered else "warn",
        )

    def motion_snapshot(self) -> dict:
        snap = self.motion.snapshot()
        return {
            "active": bool(snap["active"]),
            "command": str(snap["command"]),
            "manual": bool(snap["manual"]),
            "source": str(snap["source"]),
            "age_ms": int(snap["age_ms"]),
            "keepalive_ms": int(snap["keepalive_ms"]),
        }

    def events(self, limit: int = 40) -> dict:
        try:
            count = int(limit)
        except (TypeError, ValueError):
            count = 40
        count = max(1, min(120, count))
        with self._events_lock:
            items = list(self._events)[:count]
            total = len(self._events)
        return {
            "ok": True,
            "count": total,
            "events": items,
            "server_time_ms": int(time.time() * 1000.0),
        }

    # ------------------------------------------------------------- speaker
    def _on_speaker_event(self, kind: str, text: str, status: str) -> None:
        self._record_event(
            str(kind or "speaker"),
            str(text),
            source="speaker",
            status=str(status or "info"),
        )

    def _on_mic_chunk(self, pcm: bytes, sample_rate: int, channels: int) -> None:
        """麦克风采集线程回调：发布 ``custom_msgs/AudioData``。"""
        try:
            msg = AudioData()
            msg.header.stamp = self.get_clock().now().to_msg()
            msg.format = "pcm_s16le"
            msg.sample_rate = int(sample_rate)
            msg.data = bytes(pcm)
            self.pub_microphone.publish(msg)
        except Exception as exc:  # noqa: BLE001
            self.get_logger().warn(f"publish microphone frame failed: {exc}")

    def on_say(self, msg: String) -> None:
        """ROS ``/body/say``：文本 -> TTS -> 蓝牙音箱。"""
        text = str(msg.data or "").strip()
        if not text:
            return
        try:
            self.speaker.say(text)
        except (SpeakerError, ValueError) as exc:
            self.get_logger().warn(f"say failed: {exc}")
            self._record_event(
                "speaker", f"语音播报被拒绝: {exc}", source="ros", status="warn"
            )
            return
        self._record_event(
            "speaker",
            f"ROS 语音播报: {text[:140]}",
            source="ros",
            status="ok",
        )

    # ------------------------------------------------------------ scenario
    def on_scenario_status(self, msg: String) -> None:
        """``/center/scenario_status``：缓存场景状态供 ``GET /api/scenario``。"""
        try:
            payload = json.loads(str(msg.data or "{}"))
        except (TypeError, ValueError):
            return
        if not isinstance(payload, dict):
            return
        state = str(payload.get("state", "") or "")
        with self._voice_lock:
            previous = self._voice_last_state
            self._voice_status = payload
            self._voice_status_mono = time.monotonic()
            self._voice_last_state = state
        if state and state != previous:
            display = str(
                payload.get("display_name")
                or payload.get("target_label")
                or ""
            )
            detail = str(payload.get("detail") or "")
            self._record_event(
                "voice",
                f"寻找场景 {state} {display} {detail}".strip(),
                source="scenario",
                status="info",
                critical=state in {"succeeded", "failed", "canceled"},
            )
        try:
            snapshot = self.scenario_status()
            if self._signature_changed("scenario", snapshot):
                self.event_hub.publish(
                    "scenario",
                    snapshot,
                    critical=state in {"succeeded", "failed", "canceled"},
                )
        except Exception:  # noqa: BLE001 - SSE 推送失败不影响场景缓存
            pass

    def scenario_status(self) -> dict:
        """``GET /api/scenario``：最近一次场景状态 + 最近命令文本。"""
        with self._voice_lock:
            payload = dict(self._voice_status) if self._voice_status else None
            last_text = self._voice_last_text
            status_age = (
                time.monotonic() - self._voice_status_mono
                if self._voice_status is not None
                else None
            )
        scenario_online = status_age is not None and status_age <= 5.0
        return {
            "ok": True,
            "interface": "scenario",
            "command_topic": self.scenario_command_topic,
            "status_topic": self.scenario_status_topic,
            "scenario_online": scenario_online,
            "last_text": last_text,
            "age_ms": int(status_age * 1000.0) if status_age is not None else -1,
            "scenario": payload,
        }

    def on_speaker_timer(self) -> None:
        # 未启用时不必伪造在线状态；health monitor 会报 unknown（可选设备）。
        if not self.speaker.enabled:
            return
        payload = self.speaker.status()
        if payload.get("connected") and not self.microphone.supported:
            # pactl list cards 放到后台线程，不在 ROS 定时器里阻塞。
            self.microphone.schedule_capability_refresh()
        mic_payload = self.microphone.status()
        payload["microphone"] = mic_payload
        self.pub_audio_status.publish(
            String(data=json.dumps(payload, ensure_ascii=False))
        )
        if self.microphone.enabled:
            self.pub_mic_status.publish(
                String(data=json.dumps(mic_payload, ensure_ascii=False))
            )
        self._publish_device_event("speaker", payload)
        if self.microphone.enabled:
            self._publish_device_event("microphone", mic_payload)

    def on_power_timer(self) -> None:
        if not self.power.enabled:
            return
        payload = self.power.status()
        self.pub_power_status.publish(
            String(data=json.dumps(payload, ensure_ascii=False))
        )
        self._publish_device_event("power", payload)

    def on_health_stream_timer(self) -> None:
        """低频健康摘要事件：仅内容变化时推送，避免空转。"""
        payload = self.health_snapshot()
        if payload.get("ros") is None:
            return
        if not self._signature_changed("health", payload):
            return
        try:
            self.event_hub.publish("health", payload, critical=False)
        except Exception:  # noqa: BLE001
            pass

    def on_camera_stats_timer(self) -> None:
        """每 5 s 打一次图传吞吐，定位到底是回调丢帧还是编码慢。"""
        now = time.monotonic()
        window = max(1e-3, now - self._cam_stat_at)
        rx = self._cam_rx
        enc = self._cam_enc
        encode_ms = self._cam_enc_ms
        self._cam_rx = 0
        self._cam_enc = 0
        self._cam_enc_ms = 0.0
        self._cam_stat_at = now
        if rx or enc:
            self.get_logger().debug(
                f"camera stats: rx={rx / window:.1f}/s enc={enc / window:.1f}/s "
                f"avg_encode={encode_ms / max(1, enc):.0f}ms"
            )

    def power_status(self) -> dict:
        return self.power.status()

    # ------------------------------------------------------------- command
    def _command_handlers(
        self,
    ) -> Dict[str, Callable[[CommandRequest], Mapping[str, Any]]]:
        handlers: Dict[str, Callable[[CommandRequest], Mapping[str, Any]]] = {}
        for name in (
            "move.forward",
            "move.backward",
            "move.strafe_left",
            "move.strafe_right",
            "move.turn_left",
            "move.turn_right",
            "move.diagonal",
            "move.speed",
            "move.velocity",
            "move.raw",
            "move.button",
            "move.stick",
            "move.stop",
        ):
            handlers[name] = self._command_move
        for name in (
            "vision.detect.start",
            "vision.detect.stop",
            "vision.detect.status",
            "vision.objects",
        ):
            handlers[name] = self._command_vision
        for name in ("camera.stream.status", "camera.snapshot"):
            handlers[name] = self._command_camera
        for name in (
            "arm.home",
            "arm.joint",
            "arm.pose",
            "arm.gripper",
            "arm.stop",
            "arm.relax",
            "arm.status",
        ):
            handlers[name] = self._command_arm
        handlers["speech.say"] = self._command_speech
        handlers["system.status"] = self._command_system
        handlers["nav.status"] = self._command_nav_status
        handlers["scenario.status"] = self._command_scenario_status
        return handlers

    # ----------------------------------------------------------- move handler
    _MOVE_BUTTONS = {
        "move.forward": "up",
        "move.backward": "down",
        "move.strafe_left": "left",
        "move.strafe_right": "right",
        "move.turn_left": "l1",
        "move.turn_right": "r1",
    }
    _DIAGONAL_PREFIX = {
        "forward_left": "5",
        "forward_right": "6",
        "backward_left": "7",
        "backward_right": "8",
    }

    def _arm_guard(self):
        """机械臂/底盘命令串行化；测试里用 object.__new__ 构造的极简节点无锁时跳过。"""
        lock = getattr(self, "_arm_lock", None)
        return lock if lock is not None else contextlib.nullcontext()

    def _command_move(self, request: CommandRequest) -> Mapping[str, Any]:
        with self._arm_guard():
            return self._command_move_locked(request)

    def _command_move_locked(self, request: CommandRequest) -> Mapping[str, Any]:
        if self._estop:
            raise CommandError("estop", "急停中，不能执行运动命令")
        now = time.monotonic()
        command = request.command
        args = request.args
        duration = int(args.get("duration_ms") or 0)
        source = request.source if request.source in {"web", "voice", "api"} else "api"

        # 机械臂与底盘分离：机械臂动作未结束/已卸力期间禁止新的运动命令；
        # 停车命令始终放行。互锁检查与下发在同一把 _arm_lock 内完成。
        if command != "move.stop":
            reason = self._arm_drive_block_reason_locked(now)
            if reason:
                arm = getattr(self, "arm", None)
                if arm is not None:
                    arm.note_reject(reason)
                raise CommandError("arm_interlock", reason)

        if command == "move.stop":
            self._cancel_auto_stop()
            cmd = button_command("stop", "down")
            self.motion.apply_manual(cmd, now, source=source)
            return self._send_and_report(cmd, request, message="已停车")

        if command == "move.speed":
            cmd = "E" if args.get("delta") == "faster" else "F"
            self.motion.apply_manual(cmd, now, source=source)
            return self._send_and_report(cmd, request, message="速度档位已调整")

        if command == "move.raw":
            value = str(args.get("value") or "").strip()
            cmd = self.motion.apply_raw(
                value, now, respect_manual=False, source=source
            )
            if not cmd:
                raise CommandError("invalid_args", f"非法 raw 运动命令: {value}")
            return self._send_and_report(cmd, request, duration_ms=duration)

        if command == "move.velocity":
            cmd = twist_to_body_command(
                float(args.get("linear_x") or 0.0),
                float(args.get("linear_y") or 0.0),
                float(args.get("angular_z") or 0.0),
                self.drive_cfg,
                now=now,
            )
            if not cmd:
                return {
                    "message": "速度在死区内，未下发",
                    "data": {"body_command": ""},
                }
            self.motion.apply_raw(cmd, now, respect_manual=False, source=source)
            return self._send_and_report(
                cmd,
                request,
                duration_ms=duration or 500,
                message="速度指令已下发",
            )

        if command == "move.button":
            key = str(args.get("key") or "")
            event = str(args.get("event") or "press")
            cmd = button_command(key, "down" if event == "press" else event)
            if not cmd:
                return {
                    "message": f"按键 {key} 无对应动作",
                    "data": {"body_command": ""},
                }
            self.motion.apply_manual(cmd, now, source=source)
            delivered = self._send_command(cmd, force=True)
            self._record_command_event(cmd, source, delivered=delivered)
            if event == "press":
                self._schedule_body_command(button_command(key, "up"), 0.2)
                return {
                    "message": f"按键 {key} 已触发",
                    "data": {"body_command": cmd, "serial": delivered},
                }
            return {
                "message": f"按键 {key} {event}",
                "data": {"body_command": cmd, "serial": delivered},
            }

        if command == "move.stick":
            # step=0 是合法值（停车），不能用 ``or`` 兜底吞掉。
            step = args.get("step")
            cmd = stick_command(
                str(args.get("stick") or ""),
                str(args.get("direct") or ""),
                str(step if step is not None else ""),
            )
            if not cmd:
                raise CommandError("invalid_args", "非法摇杆命令")
            self.motion.apply_manual(cmd, now, source=source)
            return self._send_and_report(cmd, request)

        if command == "move.diagonal":
            cmd = self._DIAGONAL_PREFIX[str(args.get("direction") or "forward_left")]
        else:
            key = self._MOVE_BUTTONS.get(command)
            if key is None:
                raise CommandError("unknown_command", f"不支持的运动命令: {command}")
            cmd = button_command(key, "down")
        if not cmd:
            raise CommandError("failed", f"无法生成 STM32 命令: {command}")
        level = int(args.get("level") or 0)
        if level and cmd[0] != "0":
            cmd = cmd[0] + str(level)
        self.motion.apply_manual(cmd, now, source=source)
        return self._send_and_report(
            cmd, request, duration_ms=duration, message=f"已下发 {command}"
        )

    # ----------------------------------------------------------- arm handler
    def _arm_motion_context(self):
        """采集机械臂互锁所需的底盘状态（越靠近调用时刻越准确）。"""
        now = time.monotonic()
        with self._state_lock:
            telemetry = self.telemetry
            telemetry_mono = self._telemetry_mono
            estop = bool(self._estop)
        fresh = bool(
            telemetry.valid
            and telemetry_mono > 0.0
            and (now - telemetry_mono) <= 2.0
        )
        wheel_mm_s = list(telemetry.wheel_mm_s) if fresh else []
        motion = self.motion.snapshot(now)
        motion_active = bool(
            motion.get("active")
            and str(motion.get("command") or "") not in ("", "0")
        )
        return now, motion_active, wheel_mm_s, estop

    def _arm_block_reason_locked(self, now: float) -> str:
        arm = getattr(self, "arm", None)
        if arm is None:
            return "机械臂未配置"
        _, motion_active, wheel_mm_s, estop = self._arm_motion_context()
        return arm.arm_block_reason(
            now,
            motion_active=motion_active,
            wheel_mm_s=wheel_mm_s,
            estop=estop,
            transport_connected=self.arm_stream_connected(),
        )

    def _arm_drive_block_reason_locked(self, now: float) -> str:
        arm = getattr(self, "arm", None)
        if arm is None:
            return ""
        return arm.drive_block_reason(now)

    def _arm_warn(self, message: str) -> None:
        now = time.monotonic()
        if (now - getattr(self, "_arm_warn_at", 0.0)) < 1.0:
            return
        self._arm_warn_at = now
        self.get_logger().warn(message)

    def arm_snapshot(self) -> dict:
        """机械臂状态快照（``GET /api/arm``、``/api/body``、dashboard 共用）。"""
        arm = getattr(self, "arm", None)
        if arm is None:
            return {"enabled": False, "online": False, "interlock": {}}
        with self._arm_guard():
            now, motion_active, wheel_mm_s, estop = self._arm_motion_context()
            return arm.snapshot(
                now,
                motion_active=motion_active,
                wheel_mm_s=wheel_mm_s,
                estop=estop,
                transport_connected=self.arm_stream_connected(),
            )

    # --------------------------------------------------- ESP32 HTTP long link
    def arm_stream_connected(self) -> bool:
        cond = getattr(self, "_arm_stream_cond", None)
        if cond is None:
            return False
        with cond:
            return self._arm_stream_client is not None

    def arm_stream_open(self, remote_ip: str = "") -> Tuple[Any, Dict[str, Any]]:
        """登记 ESP32 的 HTTP 长连接，返回 (连接 token, hello 消息)。"""
        cond = getattr(self, "_arm_stream_cond", None)
        if cond is None:
            raise RuntimeError("机械臂长连接未初始化")
        token = object()
        now = time.monotonic()
        with self._arm_guard():
            with cond:
                replaced = self._arm_stream_client is not None
                self._arm_stream_client = token
                self._arm_stream_queue.clear()
                self._arm_stream_last_send = now
                self._arm_stream_connected_at = now
                self._arm_targets.clear()
                cond.notify_all()
        arm = getattr(self, "arm", None)
        cfg = arm.cfg if arm is not None else None
        hello = {
            "type": "hello",
            "protocol": 1,
            "controller": "esp32",
            "model": cfg.model if cfg is not None else "",
            "heartbeat_ms": int(self._arm_stream_heartbeat_sec * 1000),
            "telemetry_interval_ms": int(cfg.telemetry_interval_ms) if cfg is not None else 200,
            "joint_names": list(cfg.joint_names) if cfg is not None else [],
            "limits_deg": cfg.joint_limits_deg() if cfg is not None else {},
            "ts_ms": int(time.time() * 1000),
        }
        source = f" {remote_ip}" if remote_ip else ""
        self._record_event(
            "arm",
            f"ESP32 机械臂 HTTP 长连接已接入{source}",
            source="arm",
            status="ok",
        )
        if replaced:
            self._arm_warn("ESP32 arm stream replaced by a new connection")
        return token, hello

    def arm_stream_poll(
        self, token: Any, timeout: float = 1.0
    ) -> Optional[List[str]]:
        """取待发命令/心跳；返回 None 表示该连接已被替换/关闭。"""
        cond = getattr(self, "_arm_stream_cond", None)
        if cond is None:
            return None
        deadline = time.monotonic() + max(0.0, float(timeout))
        with cond:
            while True:
                if self._arm_stream_client is not token:
                    return None
                if self._arm_stream_queue:
                    lines = list(self._arm_stream_queue)
                    self._arm_stream_queue.clear()
                    self._arm_stream_last_send = time.monotonic()
                    return lines
                now = time.monotonic()
                since_send = now - float(self._arm_stream_last_send or 0.0)
                if since_send >= self._arm_stream_heartbeat_sec:
                    self._arm_stream_last_send = now
                    return [
                        json.dumps(
                            {"type": "ping", "ts_ms": int(time.time() * 1000)},
                            ensure_ascii=False,
                        )
                    ]
                remaining = deadline - now
                if remaining <= 0.0:
                    return []
                wait_for = min(
                    remaining,
                    max(0.05, self._arm_stream_heartbeat_sec - since_send),
                    0.5,
                )
                cond.wait(timeout=wait_for)

    def arm_stream_close(self, token: Any) -> None:
        cond = getattr(self, "_arm_stream_cond", None)
        if cond is None:
            return
        closed = False
        with cond:
            if self._arm_stream_client is token:
                self._arm_stream_client = None
                self._arm_stream_queue.clear()
                self._arm_stream_last_send = 0.0
                closed = True
                cond.notify_all()
        if closed:
            self._record_event(
                "arm",
                "ESP32 机械臂 HTTP 长连接已断开",
                source="arm",
                status="warn",
            )

    def _arm_stream_enqueue(self, frames: Sequence[str]) -> bool:
        cond = getattr(self, "_arm_stream_cond", None)
        if cond is None:
            return False
        messages: List[str] = []
        with cond:
            if self._arm_stream_client is None:
                return False
            for frame in frames:
                self._arm_stream_seq += 1
                messages.append(
                    json.dumps(
                        {
                            "type": "cmd",
                            "seq": self._arm_stream_seq,
                            "cmd": str(frame),
                            "ts_ms": int(time.time() * 1000),
                        },
                        ensure_ascii=False,
                    )
                )
            self._arm_stream_queue.extend(messages)
            cond.notify_all()
        return True

    def arm_on_telemetry(self, payload: Mapping[str, Any]) -> Dict[str, Any]:
        """ESP32 ``POST /api/arm/telemetry``：更新机械臂状态。"""
        arm = getattr(self, "arm", None)
        if arm is None:
            raise RuntimeError("机械臂未配置")
        now = time.monotonic()
        telemetry = arm.update_from_payload(payload, now=now)
        if telemetry is None:
            raise ValueError("invalid arm telemetry payload")
        if telemetry.ready != getattr(self, "_arm_last_ready", None):
            self._arm_last_ready = telemetry.ready
            if telemetry.ready:
                self._record_event(
                    "arm", "ESP32 机械臂 PCA9685 就绪", source="arm", status="ok"
                )
            else:
                self._record_event(
                    "arm", "ESP32 机械臂 PCA9685 未就绪", source="arm", status="warn"
                )
        return {
            "ok": True,
            "ts_ms": int(time.time() * 1000),
            "heartbeat_ms": int(self._arm_stream_heartbeat_sec * 1000),
        }

    def _command_arm(self, request: CommandRequest) -> Mapping[str, Any]:
        command = request.command
        args = request.args
        arm = getattr(self, "arm", None)
        if arm is None:
            raise CommandError("unavailable", "机械臂未配置")
        if command == "arm.status":
            return {"message": "机械臂状态", "data": self.arm_snapshot()}
        if not arm.cfg.enabled:
            raise CommandError("unavailable", "机械臂未启用（arm.enabled=false）")
        now = time.monotonic()
        with self._arm_guard():
            if self._estop:
                raise CommandError("estop", "急停中，不能操作机械臂")
            reason = self._arm_block_reason_locked(now)
            if reason:
                arm.note_reject(reason)
                code = (
                    "arm_interlock"
                    if ("行驶" in reason or "车轮" in reason)
                    else "arm_unavailable"
                )
                raise CommandError(code, reason)

            frames: List[str] = []
            targets: Dict[str, int] = {}
            if command == "arm.home":
                frames = [ArmProtocol.HOME]
                label = "机械臂回零"
                for name in arm.cfg.joint_names:
                    joint = arm.cfg.joints[name]
                    targets[name] = arm.cfg.clamp_angle(name, joint.init_deg)
            elif command == "arm.joint":
                joint = str(args.get("joint") or "")
                if joint not in arm.cfg.joints:
                    raise CommandError("invalid_args", f"未知关节: {joint}")
                raw_angle = args.get("angle")
                angle_value = 90.0 if raw_angle is None else float(raw_angle)
                frame, angle = arm.encode_joint(joint, angle_value)
                frames = [frame]
                targets = {joint: angle}
                label = f"机械臂 {joint} 目标 {angle}°"
            elif command == "arm.pose":
                parts: List[str] = []
                for name in arm.cfg.joint_names:
                    if name not in args or args[name] is None:
                        continue
                    frame, angle = arm.encode_joint(name, float(args[name]))
                    frames.append(frame)
                    targets[name] = angle
                    parts.append(f"{name}={angle}°")
                if not frames:
                    raise CommandError("invalid_args", "arm.pose 至少需要指定一个关节角度")
                label = "机械臂姿态更新 " + " ".join(parts)
            elif command == "arm.gripper":
                action = str(args.get("action") or "open").strip().lower()
                if action not in {"open", "close"}:
                    raise CommandError("invalid_args", "action 只能是 open 或 close")
                frame, angle = arm.encode_gripper(action)
                frames = [frame]
                targets = {"gripper": angle}
                label = f"夹爪{'张开' if action == 'open' else '闭合'}（{angle}°）"
            elif command == "arm.stop":
                frames = [ArmProtocol.HOLD]
                label = "机械臂保持当前位置"
            elif command == "arm.relax":
                frames = [ArmProtocol.RELAX]
                label = "机械臂卸力"
            else:
                raise CommandError("unknown_command", f"未知机械臂命令: {command}")

            if not self._arm_stream_enqueue(frames):
                raise CommandError(
                    "arm_unavailable",
                    "ESP32 机械臂控制器未连接（HTTP 长连接未建立）",
                )
            arm.note_command(frames[-1], now)
            if command == "arm.relax":
                self._arm_targets.clear()
            elif targets:
                self._arm_targets.update(targets)
            self._record_event(
                "arm",
                f"{label} · 已下发",
                command=frames[0],
                source=request.source,
                status="ok",
            )
            return {
                "message": f"{label} · 已下发",
                "data": {
                    "arm_commands": list(frames),
                    "arm_command": frames[0] if len(frames) == 1 else list(frames),
                    "joint_targets": dict(targets),
                    "serial": True,
                    "arm": self.arm_snapshot(),
                },
            }

    def _send_and_report(
        self,
        cmd: str,
        request: CommandRequest,
        *,
        duration_ms: int = 0,
        message: str = "",
    ) -> Mapping[str, Any]:
        if not cmd:
            return {"message": message or "无动作", "data": {"body_command": ""}}
        delivered = self._send_command(cmd, force=True)
        self._record_command_event(cmd, request.source, delivered=delivered)
        if duration_ms > 0:
            self._schedule_auto_stop(int(duration_ms))
        note = message or f"已下发 {cmd}"
        if not delivered:
            note += "（串口未连接）"
        return {
            "message": note,
            "data": {
                "body_command": cmd,
                "serial": delivered,
                "motion": self.motion_snapshot(),
            },
        }

    def _schedule_body_command(self, command: str, delay_sec: float) -> None:
        command = str(command or "")
        if not command:
            return
        timer = threading.Timer(
            max(0.0, float(delay_sec)),
            lambda: self._send_command(command, force=True),
        )
        timer.daemon = True
        timer.start()

    def _schedule_auto_stop(self, duration_ms: int) -> None:
        self._cancel_auto_stop()
        self._move_token += 1
        token = self._move_token
        timer = threading.Timer(
            max(0.01, int(duration_ms) / 1000.0),
            self._auto_stop,
            args=(token,),
        )
        timer.daemon = True
        self._move_timer = timer
        timer.start()

    def _cancel_auto_stop(self) -> None:
        timer = self._move_timer
        self._move_timer = None
        self._move_token += 1
        if timer is not None:
            try:
                timer.cancel()
            except Exception:  # noqa: BLE001
                pass

    def _auto_stop(self, token: int) -> None:
        if token != self._move_token:
            return
        self._move_timer = None
        delivered = self._send_command("0", force=True)
        try:
            self.motion.clear(time.monotonic())
        except Exception:  # noqa: BLE001
            pass
        self._record_command_event("0", "system", delivered=delivered)

    # -------------------------------------------------------- other handlers
    def _command_vision(self, request: CommandRequest) -> Mapping[str, Any]:
        if self.yolo is None:
            raise CommandError("unavailable", "YOLO 识别未启用")
        command = request.command
        args = request.args
        if command == "vision.detect.start":
            params = {
                key: args[key]
                for key in ("conf", "iou", "fps", "max_det")
                if key in args
            }
            payload = self.yolo.update(dict(params, enabled=True))
            return {"message": "识别已开启", "data": payload}
        if command == "vision.detect.stop":
            payload = self.yolo.update({"enabled": False})
            return {"message": "识别已关闭", "data": payload}
        if command == "vision.detect.status":
            return {"message": "识别状态", "data": self.yolo.status()}
        payload = self.yolo.detections()
        limit = int(args.get("limit") or 20)
        detections = list(payload.get("detections") or [])
        payload["detections"] = detections[:limit]
        payload["returned"] = len(payload["detections"])
        return {"message": f"共 {len(detections)} 个目标", "data": payload}

    def _command_camera(self, request: CommandRequest) -> Mapping[str, Any]:
        if not self.camera_enabled:
            raise CommandError("unavailable", "相机未启用")
        seq, frame = self.camera_snapshot()
        if request.command == "camera.stream.status":
            mjpeg = getattr(self, "mjpeg", None)
            age_ms = (
                int(max(0.0, time.monotonic() - self._jpeg_at) * 1000.0)
                if self._jpeg_at > 0.0
                else -1
            )
            return {
                "message": "图传状态",
                "data": {
                    "available": self.camera_available(),
                    "camera_topic": self.camera_topic,
                    "stream_fps": self.stream_fps,
                    "jpeg_quality": self.jpeg_quality,
                    "stream_width": self._stream_width,
                    "frame_seq": seq,
                    "frame_bytes": len(frame or b""),
                    "frame_age_ms": age_ms,
                    "mjpeg": mjpeg.info() if mjpeg is not None else {},
                },
            }
        if not frame:
            raise CommandError("unavailable", "还没有收到相机帧")
        return {
            "message": "已抓取一帧",
            "data": {
                "seq": seq,
                "mime": "image/jpeg",
                "bytes": len(frame),
                "image_base64": base64.b64encode(frame).decode("ascii"),
            },
        }

    def _command_speech(self, request: CommandRequest) -> Mapping[str, Any]:
        text = str(request.args.get("text") or "").strip()
        if not text:
            raise CommandError("invalid_args", "播报文本为空")
        voice = str(request.args.get("voice") or "")
        try:
            payload = self.speaker.say(text, voice=voice)
        except SpeakerError as exc:
            raise CommandError("unavailable", str(exc)) from exc
        except ValueError as exc:
            raise CommandError("invalid_args", str(exc)) from exc
        self._record_event(
            "speaker",
            f"语音播报: {text[:140]}",
            source="api",
            status="ok",
        )
        return {"message": "已加入播报队列", "data": payload}

    def _command_system(self, request: CommandRequest) -> Mapping[str, Any]:
        payload = self.status()
        payload["nav"] = self._nav_payload()
        return {"message": "系统状态", "data": payload}

    def _command_nav_status(self, request: CommandRequest) -> Mapping[str, Any]:
        payload = self._nav_payload()
        if not payload.get("available"):
            return {"message": "暂无导航状态", "data": payload}
        return {"message": "导航状态", "data": payload}

    def _nav_payload(self) -> dict:
        status = self._nav_status
        if not status:
            return {"available": False}
        age_ms = int(max(0.0, time.monotonic() - self._nav_status_at) * 1000.0)
        return dict(status, available=True, age_ms=age_ms)

    def _command_scenario_status(self, request: CommandRequest) -> Mapping[str, Any]:
        return {"message": "场景状态", "data": self.scenario_status()}

    # ------------------------------------------------------- command plumbing
    def _command_online(self) -> bool:
        """场景节点在线判定：只看最近一次场景状态心跳，不看订阅者计数。"""
        with self._voice_lock:
            if self._voice_status is None:
                return False
            age = time.monotonic() - self._voice_status_mono
        return age <= 5.0

    def _forward_commands(self, requests: List[CommandRequest]) -> bool:
        """把 remote 命令发给场景节点；旧场景节点只认 text 时走兼容 topic。"""
        payload = {
            "requests": [item.as_dict() for item in requests],
            "ts_ms": int(time.time() * 1000),
        }
        try:
            if int(self.pub_unified_command.get_subscription_count()) > 0:
                self.pub_unified_command.publish(
                    String(data=json.dumps(payload, ensure_ascii=False))
                )
                return True
            if int(self.pub_scenario_command.get_subscription_count()) > 0 and all(
                item.command == "scenario.text" for item in requests
            ):
                for item in requests:
                    self.pub_scenario_command.publish(
                        String(data=str(item.args.get("text") or ""))
                    )
                return True
        except Exception as exc:  # noqa: BLE001
            self.get_logger().warn(f"forward command failed: {exc}")
        return False

    def on_command_result(self, msg: String) -> None:
        """``/edge/command_result``：场景节点回执，更新命令历史。"""
        try:
            payload = json.loads(str(msg.data or "{}"))
        except (TypeError, ValueError):
            return
        if not isinstance(payload, dict):
            return
        router = getattr(self, "command_router", None)
        if router is None:
            return
        if router.note_result(payload):
            self._record_event(
                "command",
                f"命令回执 {payload.get('command', '')}: {payload.get('status', '')}",
                source="scenario",
                status="ok" if payload.get("ok") else "warn",
            )

    def on_nav_status(self, msg: NavStatus) -> None:
        try:
            goal = msg.goal.pose.position
            payload = {
                "state": str(msg.state),
                "goal_id": str(msg.goal_id),
                "backend": str(msg.backend),
                "distance_remaining": float(msg.distance_remaining),
                "eta_sec": float(msg.eta_sec),
                "detail": str(msg.detail),
                "frame_id": str(msg.goal.header.frame_id),
                "goal": {"x": float(goal.x), "y": float(goal.y), "z": float(goal.z)},
            }
        except Exception:  # noqa: BLE001 - 不因单帧字段异常影响缓存
            return
        self._nav_status = payload
        self._nav_status_at = time.monotonic()

    # -------------------------------------------------------- command runtime
    def command_dispatch(self, payload: Any) -> dict:
        """``POST /api/command``：结构化命令或自然语言文本。"""
        batch = parse_payload(
            payload, parser=self.command_parser, default_source=SOURCE_API
        )
        result = self.command_router.dispatch(batch)
        result["scenario_online"] = self._command_online()
        result["interface"] = "command"
        if batch.text:
            with self._voice_lock:
                self._voice_last_text = batch.text
        primary = batch.parsed or (batch.requests[0].command if batch.requests else "")
        if batch.text:
            command_text = f"命令: {batch.text[:60]} → {primary}"
        else:
            command_text = f"命令: {primary}"
        self._record_event(
            "command",
            command_text,
            source="api",
            status="ok" if result.get("accepted") else "warn",
        )
        return result

    def command_catalog(self) -> dict:
        yolo_ok = self.yolo is not None
        speaker_ok = bool(getattr(self.speaker, "enabled", False))
        camera_ok = bool(self.camera_enabled)
        online = self._command_online()
        arm_cfg = getattr(getattr(self, "arm", None), "cfg", None)
        arm_ok = bool(arm_cfg is not None and arm_cfg.enabled)
        overrides: Dict[str, bool] = {}
        for name in (
            "vision.detect.start",
            "vision.detect.stop",
            "vision.detect.status",
            "vision.objects",
        ):
            overrides[name] = yolo_ok
        overrides["speech.say"] = speaker_ok
        for name in ("camera.stream.status", "camera.snapshot"):
            overrides[name] = camera_ok
        overrides["nav.status"] = self._nav_status is not None
        overrides["scenario.status"] = True
        for name in (
            "arm.home",
            "arm.joint",
            "arm.pose",
            "arm.gripper",
            "arm.stop",
            "arm.relax",
        ):
            overrides[name] = arm_ok
        overrides["arm.status"] = True
        for spec in CATALOG.values():
            if spec.target == "remote":
                overrides[spec.command] = bool(spec.available and online)
        payload = catalog_payload(overrides)
        payload["scenario_online"] = online
        return payload

    def command_result(self, request_id: str) -> dict:
        item = self.command_router.get(request_id)
        return {
            "ok": True,
            "result": item,
            "scenario_online": self._command_online(),
        }

    def command_recent(self, limit: int = 20) -> dict:
        items = self.command_router.recent(limit)
        return {
            "ok": True,
            "count": len(items),
            "results": items,
            "scenario_online": self._command_online(),
        }

    # ---------------------------------------------------------------- yolo
    def yolo_status(self) -> dict:
        """``GET /api/yolo``：识别开关/模型/统计快照。"""
        if self.yolo is None:
            raise RuntimeError("YOLO 未启用（edge.web.yolo.enabled=false 或初始化失败）")
        return self.yolo.status()

    def yolo_detections(self) -> dict:
        """``GET /api/yolo/detections``：最新检测框；网页轮询即续租。"""
        if self.yolo is None:
            raise RuntimeError("YOLO 未启用（edge.web.yolo.enabled=false 或初始化失败）")
        return self.yolo.detections()

    def yolo_update(self, fields: Mapping[str, Any]) -> dict:
        """``POST /api/yolo``：开关/阈值/抽帧频率。"""
        if self.yolo is None:
            raise RuntimeError("YOLO 未启用（edge.web.yolo.enabled=false 或初始化失败）")
        return self.yolo.update(fields)

    def speaker_status(self) -> dict:
        return self.speaker.status()

    def microphone_status(self) -> dict:
        return self.microphone.status()

    def microphone_recording(self, name: str) -> str:
        return self.microphone.recording_path(name)

    def handle_microphone(self, action: str, fields: Mapping[str, Any]) -> dict:
        """``/api/microphone/*`` 的动作分发。"""
        name = str(action or "").strip().lower()
        if name == "start":
            status = self.microphone.start(fields.get("duration", ""))
            self._record_event(
                "microphone",
                f"开始录音 {status.get('file_name', '')}",
                source="api",
                status="ok",
            )
            return {"ok": True, "message": "录音已开始", "microphone": status}
        if name == "stop":
            status = self.microphone.stop()
            self._record_event(
                "microphone", "停止录音", source="api", status="info"
            )
            return {"ok": True, "message": "录音已停止", "microphone": status}
        if name == "play":
            file_name = fields.get("file", fields.get("name", ""))
            status = self.microphone.play_recording(file_name)
            self._record_event(
                "microphone",
                f"回放录音: {str(file_name)[:60]}",
                source="api",
                status="ok",
            )
            return {"ok": True, "message": "录音已加入播放队列", "speaker": status}
        if name == "volume":
            value = fields.get("volume", fields.get("value", ""))
            status = self.microphone.set_volume(value)
            return {"ok": True, "message": "麦克风音量已更新", "microphone": status}
        if name == "gain":
            value = fields.get("gain", fields.get("value", ""))
            status = self.microphone.set_gain(value)
            self._save_state()
            return {"ok": True, "message": "麦克风增益已更新", "microphone": status}
        if name == "list":
            return self.microphone.recordings()
        raise ValueError(f"未知麦克风动作: {name}")

    def handle_speaker(self, action: str, fields: Mapping[str, Any]) -> dict:
        """``/api/speaker/*`` 的动作分发；异常由 HTTP 层转成 4xx/5xx。"""
        name = str(action or "").strip().lower()
        if name == "connect":
            self.speaker.reconnect()
            self._record_event(
                "speaker", "手动触发蓝牙音箱连接", source="api", status="info"
            )
            return {
                "ok": True,
                "message": "已触发音箱连接",
                "speaker": self.speaker.status(),
            }
        if name in {"model", "select"}:
            model = fields.get("model", fields.get("value", ""))
            status = self.speaker.select_model(model)
            self._record_event(
                "speaker",
                f"切换音箱型号: {str(model)[:32]}",
                source="api",
                status="info",
            )
            return {
                "ok": True,
                "message": f"已切换音箱型号: {str(model)[:32]}",
                "speaker": status,
            }
        if name in {"prepare", "warm"}:
            payload = self.speaker.prepare(
                fields.get("text", fields.get("message", "")),
                voice=str(fields.get("voice", "") or ""),
            )
            return payload
        if name == "say":
            text = fields.get("text", fields.get("message", ""))
            try:
                status = self.speaker.say(
                    text, voice=str(fields.get("voice", "") or "")
                )
            except SpeakerError:
                raise
            except ValueError as exc:
                raise ValueError(str(exc))
            self._record_event(
                "speaker",
                f"语音播报: {str(text)[:140]}",
                source="api",
                status="ok",
            )
            return {"ok": True, "message": "语音已加入播放队列", "speaker": status}
        if name == "play":
            status = self.speaker.play_file(fields.get("file", ""))
            self._record_event(
                "speaker",
                f"音频播放已排队: {str(fields.get('file', ''))[:60]}",
                source="api",
                status="ok",
            )
            return {"ok": True, "message": "音频已加入播放队列", "speaker": status}
        if name == "volume":
            value = fields.get("volume", fields.get("value", ""))
            status = self.speaker.set_volume(value)
            self._save_state()
            return {"ok": True, "message": "音量已更新", "speaker": status}
        if name == "stop":
            status = self.speaker.stop_playback()
            self._record_event(
                "speaker", "停止语音播放", source="api", status="info"
            )
            return {"ok": True, "message": "已停止播放", "speaker": status}
        raise ValueError(f"未知音箱动作: {name}")

    # ------------------------------------------------------------- serial
    def _on_serial_state(self, connected: bool) -> None:
        self._serial_connected = bool(connected)
        if connected:
            self.get_logger().info(
                f"STM32 serial connected: {self.serial.port}@{self.serial.baud}"
            )
            self._record_event(
                "serial",
                f"STM32 串口已连接 {self.serial.port}@{self.serial.baud}",
                source="serial",
                status="ok",
            )
            self.serial.write("0")
        else:
            self.get_logger().warn("STM32 serial disconnected")
            self._record_event(
                "serial",
                f"STM32 串口断开 {self.serial.port}",
                source="serial",
                status="error",
            )

    def _on_serial_line(self, line: str) -> None:
        telemetry = parse_body_line(line, signs=self._body_signs)
        if telemetry is None:
            return
        now = time.monotonic()
        with self._state_lock:
            previous_uptime = self._last_uptime_ms
            self.telemetry = telemetry
            self._last_uptime_ms = telemetry.uptime_ms
            self._telemetry_mono = now
        if telemetry.cliff_available:
            previous_mask = self._last_cliff_mask
            mask = int(telemetry.cliff_mask)
            if mask != previous_mask:
                if mask:
                    sides = []
                    if mask & 0x01:
                        sides.append("左前")
                    if mask & 0x02:
                        sides.append("右前")
                    self._record_event(
                        "cliff",
                        "悬崖触发：" + "+".join(sides) + "，已封锁前进/横移",
                        source="cliff",
                        status="error",
                    )
                elif previous_mask:
                    self._record_event(
                        "cliff",
                        "悬崖解除，恢复运动控制",
                        source="cliff",
                        status="ok",
                    )
                self._last_cliff_mask = mask
        dt = 0.0
        if previous_uptime is not None:
            delta_ms = int(telemetry.uptime_ms) - int(previous_uptime)
            if 0 < delta_ms < 1000:
                dt = delta_ms / 1000.0
        if dt <= 0.0:
            dt = min(0.5, max(0.0, now - self._last_odom_mono))
        self._update_odom(telemetry, now, dt)

    def _update_odom(self, telemetry: BodyTelemetry, now: float, dt: float) -> None:
        speeds = {
            name: telemetry.wheel_mm_s[index] / 1000.0
            for index, name in enumerate(self.wheel_names)
        }
        with self._odom_lock:
            if dt > 0.0:
                self.odom_state.update_from_wheel_speeds(speeds, dt)
                for index, name in enumerate(self.wheel_names):
                    self._wheel_positions[index] += (
                        speeds[name] * dt / max(1e-6, self.wheel_radius)
                    )
            self._last_odom_mono = now

    def _send_command(self, command: str, *, force: bool = False) -> bool:
        text = str(command or "").strip()
        if not text:
            return False
        now = time.monotonic()
        if (
            not force
            and text == self._last_command
            and (now - self._last_command_at) < 0.15
        ):
            return False
        self._last_command = text
        self._last_command_at = now
        return self.serial.write(text)

    # ------------------------------------------------------------- ROS callbacks
    def on_cmd_vel(self, msg: Twist) -> None:
        with self._arm_guard():
            self._on_cmd_vel_locked(msg)

    def _on_cmd_vel_locked(self, msg: Twist) -> None:
        now = time.monotonic()
        with self._state_lock:
            estop = self._estop
        if estop:
            return
        command = twist_to_body_command(
            msg.linear.x,
            msg.linear.y,
            msg.angular.z,
            self.drive_cfg,
            now=now,
        )
        # 机械臂动作中/卸力时不允许底盘运动；停车命令仍放行。
        if command != "0" and self._arm_drive_block_reason_locked(now):
            self._arm_warn("base /cmd_vel ignored: arm busy or relaxed")
            return
        if command == "0" and (
            self._ros_command_at <= 0.0
            or (now - self._ros_command_at) > self.cmd_watchdog
        ):
            return
        accepted = self.motion.apply_raw(command, now, source="ros")
        if not accepted:
            return
        # 只记录最近一次“非零”ROS 速度的时间：/cmd_vel 由 velocity_mux 以
        # 20 Hz 持续发布（空闲时全是 0）。若零速也刷新时间戳，停车命令会
        # 永远落在 watchdog 窗口内，导致每 150 ms 往 STM32 重复发一次 "0"，
        # STM32 每个命令翻转一次 LED，看起来就是“执行过一次任务后灯一直闪”。
        if command != "0":
            self._ros_command_at = now
        self._last_ros_command = command
        self._send_command(command)
        if command != self._last_ros_event_command:
            self._last_ros_event_command = command
            self._record_command_event(
                command, "ros", delivered=bool(self._serial_connected)
            )

    def on_arm_trajectory(self, msg: JointTrajectory) -> None:
        """ROS/Center 关节轨迹 -> ESP32 机械臂帧；行驶中或未停稳直接丢弃。"""
        arm = getattr(self, "arm", None)
        if arm is None or not arm.cfg.enabled:
            return
        names = [str(name) for name in (msg.joint_names or [])]
        points = list(msg.points or [])
        if not names or not points:
            return
        positions = list(points[0].positions)
        if len(positions) != len(names):
            self._arm_warn("arm trajectory ignored: joint/position length mismatch")
            return
        now = time.monotonic()
        with self._arm_guard():
            if self._estop:
                arm.note_reject("急停中，禁止操作机械臂")
                return
            reason = self._arm_block_reason_locked(now)
            if reason:
                arm.note_reject(reason)
                self._arm_warn(f"arm trajectory ignored: {reason}")
                return
            telemetry = arm.telemetry()
            relaxed = bool(arm.telemetry_fresh(now) and telemetry.relaxed)
            frames: List[str] = []
            targets: Dict[str, int] = {}
            for name, raw in zip(names, positions):
                if name not in arm.cfg.joints:
                    continue
                try:
                    value = float(raw)
                except (TypeError, ValueError):
                    continue
                if not math.isfinite(value):
                    continue
                frame, angle = arm.encode_joint_from_joint_value(name, value)
                if (
                    not relaxed
                    and self._arm_targets.get(name) == angle
                ):
                    continue
                frames.append(frame)
                targets[name] = angle
            if not frames:
                return
            if not self._arm_stream_enqueue(frames):
                self._arm_warn("arm trajectory dropped: ESP32 stream not connected")
                return
            arm.note_command(frames[-1], now)
            self._arm_targets.update(targets)

    def on_arm_timer(self) -> None:
        """把 STM32 的 $A 机械臂遥测转成 /arm/joint_states（健康检查/上层状态）。"""
        arm = getattr(self, "arm", None)
        if arm is None or not arm.cfg.enabled:
            return
        now = time.monotonic()
        if not self.arm_stream_connected() or not arm.is_online(now):
            return
        telemetry = arm.telemetry()
        message = JointState()
        message.header.stamp = self.get_clock().now().to_msg()
        names = list(arm.cfg.joint_names)
        message.name = names
        positions: List[float] = []
        for name in names:
            joint = arm.cfg.joints[name]
            index = max(0, min(len(telemetry.angles) - 1, joint.servo - 1))
            positions.append(
                float(arm.cfg.angle_to_joint_value(name, telemetry.angles[index]))
            )
        message.position = positions
        self.pub_arm_joint.publish(message)

    def on_safety(self, msg: SafetyState) -> None:
        with self._state_lock:
            previous = self._estop
            self._estop = bool(msg.emergency_stop)
        if self._estop != previous:
            if self._estop:
                self._record_event(
                    "safety", "急停触发", source="safety", status="error"
                )
            else:
                self._record_event(
                    "safety", "急停解除", source="safety", status="ok"
                )
        if self._estop:
            self.motion.clear()
            self._send_command("0", force=True)

    # ------------------------------------------------------------- timers
    def on_odom_timer(self) -> None:
        now = time.monotonic()
        with self._state_lock:
            fresh = bool(
                self.telemetry.valid
                and self._telemetry_mono > 0.0
                and (now - self._telemetry_mono) <= 2.0
            )
        with self._odom_lock:
            if not fresh:
                self.odom_state.update_twist(0.0, 0.0, 0.0, 0.0)
            pose = self.odom_state.pose
            vx, vy, wz = self.odom_state.twist
            positions = list(self._wheel_positions)
        with self._state_lock:
            wheel_mm_s = [int(value) for value in self.telemetry.wheel_mm_s]
        stamp = self.get_clock().now().to_msg()

        odom = Odometry()
        odom.header.stamp = stamp
        odom.header.frame_id = self.odom_frame
        odom.child_frame_id = self.base_frame
        odom.pose.pose.position.x = float(pose.x)
        odom.pose.pose.position.y = float(pose.y)
        odom.pose.pose.orientation.z = float(math.sin(pose.yaw / 2.0))
        odom.pose.pose.orientation.w = float(math.cos(pose.yaw / 2.0))
        odom.twist.twist.linear.x = float(vx)
        odom.twist.twist.linear.y = float(vy)
        odom.twist.twist.angular.z = float(wz)
        for index in (0, 7, 35):
            odom.pose.covariance[index] = 0.02 if index != 35 else 0.05
            odom.twist.covariance[index] = 0.02 if index != 35 else 0.05
        self.pub_odom.publish(odom)

        joint = JointState()
        joint.header.stamp = stamp
        joint.name = list(self.wheel_joint_names)
        joint.position = positions
        joint.velocity = [
            float(wheel_mm_s[i] / 1000.0) if fresh else 0.0 for i in range(4)
        ]
        self.pub_joint.publish(joint)

        if self.tf_broadcaster is not None:
            transform = TransformStamped()
            transform.header.stamp = stamp
            transform.header.frame_id = self.odom_frame
            transform.child_frame_id = self.base_frame
            transform.transform.translation.x = float(pose.x)
            transform.transform.translation.y = float(pose.y)
            transform.transform.rotation.z = float(math.sin(pose.yaw / 2.0))
            transform.transform.rotation.w = float(math.cos(pose.yaw / 2.0))
            self.tf_broadcaster.sendTransform(transform)

    def on_status_timer(self) -> None:
        now = time.monotonic()
        with self._state_lock:
            telemetry = self.telemetry
            fresh = bool(
                telemetry.valid
                and self._telemetry_mono > 0.0
                and (now - self._telemetry_mono) <= 2.0
            )
            age_ms = (
                int(max(0.0, now - self._telemetry_mono) * 1000.0)
                if self._telemetry_mono > 0.0
                else -1
            )
            body_payload = telemetry.to_dict(now)
            payload = {
                "source": "pi",
                "seq": int(telemetry.seq),
                "age_ms": age_ms,
                "encoder_ok": fresh,
                "estop": bool(self._estop),
                "distance_mm": int(telemetry.distance_mm) if fresh else -1,
                "wheel_mm_s": (
                    [int(value) for value in telemetry.wheel_mm_s]
                    if fresh
                    else [0, 0, 0, 0]
                ),
                "uptime_ms": int(telemetry.uptime_ms),
                "serial_connected": bool(self._serial_connected),
                "cliff": body_payload["cliff"],
            }
            cliff_payload = {
                "source": "stm32",
                "online": bool(fresh and body_payload["cliff"]["available"]),
                "available": bool(body_payload["cliff"]["available"]),
                "triggered": bool(body_payload["cliff"]["triggered"]),
                "left": bool(body_payload["cliff"]["left"]),
                "right": bool(body_payload["cliff"]["right"]),
                "mask": int(body_payload["cliff"]["mask"]),
                "state": str(body_payload["cliff"]["state"]),
                "seq": int(telemetry.seq),
                "age_ms": age_ms,
                "stale": bool(body_payload["stale"]),
            }
        self.pub_status.publish(String(data=json.dumps(payload, ensure_ascii=False)))
        self.pub_cliff.publish(
            String(data=json.dumps(cliff_payload, ensure_ascii=False))
        )

    def on_keepalive_timer(self) -> None:
        command = self.motion.tick()
        if command:
            self._send_command(command, force=True)
            if command == "0":
                self._record_event(
                    "safety",
                    "指令租约超时，自动停车",
                    command="0",
                    source="system",
                    status="warn",
                )

    # ------------------------------------------------------------- camera
    def on_image(self, msg: Image) -> None:
        """相机回调只保留最新帧（微秒级），编码交给 ``_jpeg_loop``。"""
        if cv2 is None or self._cv_bridge is None:
            return
        self._cam_rx += 1
        with self._jpeg_pending_lock:
            self._jpeg_pending = msg
        self._jpeg_wakeup.set()

    def _jpeg_loop(self) -> None:
        while not self._jpeg_worker_stop.is_set():
            self._jpeg_wakeup.wait(timeout=0.5)
            self._jpeg_wakeup.clear()
            if self._jpeg_worker_stop.is_set():
                break
            with self._jpeg_pending_lock:
                msg = self._jpeg_pending
                self._jpeg_pending = None
            if msg is None:
                continue
            # 按 stream_fps 平滑节奏。注意不能用"距上一帧不足 1/fps 就丢弃"的
            # 硬门限：相机帧间隔有抖动（实测 50–300 ms），硬门限会连带丢掉
            # 紧跟其后的正常帧，把 10 fps 的流压成 4–5 fps。这里改为等待到
            # 下个时隙，等待期间有更新帧就换最新的，绝不丢"最新一帧"。
            delay = (1.0 / max(1, self.stream_fps)) - (time.monotonic() - self._jpeg_at)
            if delay > 0:
                self._jpeg_worker_stop.wait(delay)
                if self._jpeg_worker_stop.is_set():
                    break
                with self._jpeg_pending_lock:
                    newer = self._jpeg_pending
                    self._jpeg_pending = None
                if newer is not None:
                    msg = newer
            self._encode_jpeg(msg)

    def _encode_jpeg(self, msg: Image) -> None:
        started = time.monotonic()
        try:
            frame = self._cv_bridge.imgmsg_to_cv2(msg, desired_encoding="bgr8")
            # 识别吃原始分辨率（图传会缩到 stream_width）；未开启时 submit 直接丢弃。
            if self.yolo is not None:
                try:
                    self.yolo.submit_frame(frame)
                except Exception:  # noqa: BLE001 - 识别异常不能影响图传
                    pass
            width = int(self._stream_width)
            if width > 0 and frame.shape[1] > width:
                height = int(self._stream_height)
                if height <= 0:
                    height = max(1, int(round(frame.shape[0] * (width / float(frame.shape[1])))))
                # 600 MHz 欠压降频时 INTER_AREA 要 ~47 ms、NEAREST 只要 ~3 ms；
                # 图传优先延迟，0.75x 缩放用 NEAREST 的画质损失可接受。
                frame = cv2.resize(frame, (width, height), interpolation=cv2.INTER_NEAREST)
            ok, encoded = cv2.imencode(
                ".jpg",
                frame,
                [int(cv2.IMWRITE_JPEG_QUALITY), int(self.jpeg_quality)],
            )
            if not ok:
                return
            data = encoded.tobytes()
        except Exception as exc:  # noqa: BLE001
            if not self._jpeg_warned:
                self.get_logger().warn(f"camera frame encode failed: {exc}")
                self._jpeg_warned = True
            return
        with self._jpeg_lock:
            self._jpeg_seq += 1
            self._jpeg_bytes = data
            # 记“开始编码”的时刻，节拍按帧起点算，避免编码耗时就多拖一个周期。
            self._jpeg_at = started
        self._cam_enc += 1
        self._cam_enc_ms += (time.monotonic() - started) * 1000.0
        self._jpeg_warned = False

    def camera_snapshot(self) -> Tuple[int, Optional[bytes]]:
        with self._jpeg_lock:
            return self._jpeg_seq, self._jpeg_bytes

    def camera_available(self) -> bool:
        with self._jpeg_lock:
            return bool(
                self._jpeg_bytes
                and self._jpeg_at > 0.0
                and (time.monotonic() - self._jpeg_at) <= 2.0
            )


    # ------------------------------------------------------------- radar
    def on_radar_map(self, msg: OccupancyGrid) -> None:
        """缓存 /map，降采样后供 ``/api/radar``（字节：0=未知，1=空闲，2=占据）。"""
        now = time.monotonic()
        if (now - self._radar_map_at) < 0.8:
            return
        try:
            width = int(msg.info.width)
            height = int(msg.info.height)
            if width <= 0 or height <= 0:
                return
            data = list(msg.data)
            if len(data) < width * height:
                return
            step = max(1, int(math.ceil(max(width, height) / float(self.radar_max_cells))))
            out_w = (width + step - 1) // step
            out_h = (height + step - 1) // step
            cells = bytearray(out_w * out_h)
            for oy in range(out_h):
                y0 = oy * step
                y1 = min(y0 + step, height)
                for ox in range(out_w):
                    x0 = ox * step
                    x1 = min(x0 + step, width)
                    occupied = False
                    free = 0
                    known = 0
                    for y in range(y0, y1):
                        base = y * width
                        for x in range(x0, x1):
                            value = data[base + x]
                            if value < 0:
                                continue
                            known += 1
                            if value >= 65:
                                occupied = True
                            elif value <= 50:
                                free += 1
                    if occupied:
                        cells[oy * out_w + ox] = 2
                    elif known and free * 2 >= known:
                        cells[oy * out_w + ox] = 1
            origin = msg.info.origin
            payload = {
                "available": True,
                "frame_id": str(msg.header.frame_id or "map"),
                "width": out_w,
                "height": out_h,
                "source_width": width,
                "source_height": height,
                "step": step,
                "resolution": float(msg.info.resolution) * step,
                "origin": {
                    "x": float(origin.position.x),
                    "y": float(origin.position.y),
                    "yaw": yaw_from_quaternion(
                        float(origin.orientation.x),
                        float(origin.orientation.y),
                        float(origin.orientation.z),
                        float(origin.orientation.w),
                    ),
                },
                "data": base64.b64encode(bytes(cells)).decode("ascii"),
            }
            with self._radar_lock:
                self._radar_map = payload
                self._radar_map_at = now
        except Exception as exc:  # noqa: BLE001
            self.get_logger().warn(f"radar map convert failed: {exc}")

    def on_radar_scan(self, msg: LaserScan) -> None:
        """缓存 /scan，限制点数后供 ``/api/radar``。"""
        try:
            values = list(msg.ranges)
            if not values:
                return
            step = max(1, int(math.ceil(len(values) / 720.0)))
            if step > 1:
                values = values[::step]
            ranges: List[Optional[float]] = []
            for value in values:
                distance = float(value)
                ranges.append(round(distance, 3) if math.isfinite(distance) and distance > 0.01 else None)
            payload = {
                "available": True,
                "frame_id": str(msg.header.frame_id or "laser_link"),
                "angle_min": float(msg.angle_min),
                "angle_increment": float(msg.angle_increment) * step,
                "range_min": float(msg.range_min),
                "range_max": float(msg.range_max),
                "count": len(ranges),
                "ranges": ranges,
            }
            with self._radar_lock:
                self._radar_scan = payload
                self._radar_scan_at = time.monotonic()
        except Exception as exc:  # noqa: BLE001
            self.get_logger().warn(f"radar scan convert failed: {exc}")

    def on_radar_pose(self, msg: PoseWithCovarianceStamped) -> None:
        """缓存 /center/pose，供地图上的机器人位姿叠加。"""
        pose = msg.pose.pose
        payload = {
            "x": float(pose.position.x),
            "y": float(pose.position.y),
            "yaw": yaw_from_quaternion(
                float(pose.orientation.x),
                float(pose.orientation.y),
                float(pose.orientation.z),
                float(pose.orientation.w),
            ),
            "frame_id": str(msg.header.frame_id or "map"),
        }
        with self._radar_lock:
            self._radar_pose = payload
            self._radar_pose_at = time.monotonic()

    def radar_status(self) -> dict:
        """``GET /api/radar`` 的快照：地图/扫描/位姿各自带新鲜度。"""
        now = time.monotonic()
        lock = getattr(self, "_radar_lock", None)
        if lock is None:
            return {
                "ok": True,
                "enabled": False,
                "server_time_ms": int(time.time() * 1000.0),
                "map": {"available": False},
                "scan": {"available": False},
                "pose": {"available": False},
            }
        with lock:
            map_payload = dict(self._radar_map) if self._radar_map else None
            map_at = self._radar_map_at
            scan_payload = dict(self._radar_scan) if self._radar_scan else None
            scan_at = self._radar_scan_at
            pose_payload = dict(self._radar_pose) if self._radar_pose else None
            pose_at = self._radar_pose_at

        def aged(payload: Optional[dict], stamp: float, limit: float) -> dict:
            if payload is None:
                return {"available": False}
            age = max(0.0, now - stamp)
            if age > limit:
                return {"available": False}
            out = dict(payload)
            out["available"] = True
            out["age_ms"] = int(age * 1000.0)
            return out

        return {
            "ok": True,
            "enabled": bool(self.radar_enabled),
            "server_time_ms": int(time.time() * 1000.0),
            "map": aged(map_payload, map_at, 600.0),
            "scan": aged(scan_payload, scan_at, 2.0),
            "pose": aged(pose_payload, pose_at, 5.0),
        }

    # ------------------------------------------------------------- runtime API
    def status(self) -> dict:
        now = time.monotonic()
        with self._state_lock:
            fresh = bool(
                self.telemetry.valid
                and self._telemetry_mono > 0.0
                and (now - self._telemetry_mono) <= 2.0
            )
        health = self._ros_health()
        speaker = self.speaker.status()
        microphone = self.microphone.status()
        power = self.power.status()
        return {
            "uptime_ms": int((now - self.started_monotonic) * 1000.0),
            "free_heap": int(_free_memory_bytes()),
            "free_psram": 0,
            "camera": 1 if self.camera_available() else 0,
            "motion_active": 1 if self.motion.snapshot(now)["active"] else 0,
            "motion": self.motion_snapshot(),
            "serial_connected": bool(self._serial_connected),
            "encoder_ok": bool(fresh),
            "ros_status": str((health or {}).get("status", "unknown")),
            "ros_ready": bool((health or {}).get("ready", False)),
            "speaker": speaker,
            "speaker_connected": bool(speaker["connected"]),
            "speaker_state": str(speaker["state"]),
            "speaker_device": str((speaker.get("device") or {}).get("name", "")),
            "audio_playing": bool((speaker.get("playback") or {}).get("playing", False)),
            "microphone": microphone,
            "mic_available": bool(microphone["available"]),
            "mic_recording": bool(microphone["recording"]),
            "mic_source": str(microphone["source"]),
            "arm": self.arm_snapshot(),
            "power": power,
            "power_status": str(power["status"]),
            "power_ok": bool(power["healthy"]),
            "undervoltage": bool(power["undervoltage"]),
            "core_voltage_v": power["core_voltage_v"],
            "temperature_c": power["temperature_c"],
            "ip": self.ip_address,
            "hostname": self.hostname,
        }

    def body(self) -> dict:
        with self._state_lock:
            telemetry = self.telemetry
        return telemetry.to_dict()

    def health_snapshot(self) -> dict:
        """SSE ``health`` 快照/变化事件共用的摘要结构。"""
        return {"ok": True, "ros": self._ros_health()}

    def _fetch_ros_health(self) -> Optional[dict]:
        url = str(
            (self.cfg.get("edge") or {}).get("ros_health_url") or ""
        ) or edge_health_url()
        parsed = None
        try:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(url, timeout=0.8) as response:
                payload = json.loads(response.read().decode("utf-8"))
            if isinstance(payload, dict):
                parsed = payload
        except Exception:  # noqa: BLE001
            parsed = None
        return parsed

    def _health_loop(self) -> None:
        """后台刷新 ROS health 缓存，HTTP/ROS 线程只读缓存不发起网络请求。"""
        while not self._health_stop_event.is_set():
            parsed = self._fetch_ros_health()
            now = time.monotonic()
            with self._health_lock:
                self._health_cache = parsed
                self._health_cache_at = now
            if self._health_stop_event.is_set():
                break
            self._health_refresh_wakeup.wait(timeout=1.5)
            self._health_refresh_wakeup.clear()

    def _ros_health(self) -> Optional[dict]:
        now = time.monotonic()
        with self._health_lock:
            cached = self._health_cache
            cache_at = self._health_cache_at
        if cached is None or (now - cache_at) >= 1.5:
            self._health_refresh_wakeup.set()
        return cached

    def local_modules(self) -> List[dict]:
        health = self._ros_health()
        now = time.monotonic()
        if health is None:
            module = {
                "id": "ros",
                "name": "ROS 2 (Edge)",
                "version": "",
                "status": "unknown",
                "summary": "ROS health 网关未响应（Edge 内 ROS 子系统）",
                "health_url": str(
                    (self.cfg.get("edge") or {}).get("ros_health_url") or ""
                ) or edge_health_url(),
                "params_url": str(
                    (self.cfg.get("edge") or {}).get("ros_params_url") or ""
                ) or edge_params_url(),
                "updated_ms": int(now * 1000.0),
                "age_ms": 0,
                "stale": True,
                "params": {},
            }
            return [module]
        summary = health.get("summary") or {}
        return [
            {
                "id": "ros",
                "name": "ROS 2 (Edge)",
                "version": str(health.get("version", "")),
                "status": str(health.get("status", "unknown")),
                "summary": str(health.get("reason", "")),
                "health_url": str(
                    (self.cfg.get("edge") or {}).get("ros_health_url") or ""
                ) or edge_health_url(),
                "params_url": str(
                    (self.cfg.get("edge") or {}).get("ros_params_url") or ""
                ) or edge_params_url(),
                "updated_ms": int(now * 1000.0),
                "age_ms": 0,
                "stale": False,
                "params": {
                    "devices_ok": int(summary.get("ok", 0)),
                    "devices_total": int(summary.get("total", 0)),
                    "ready": bool(health.get("ready", False)),
                },
            }
        ]

    def _edge_params_object(self) -> dict:
        now = time.monotonic()
        motion = self.motion.snapshot(now)
        health = self._ros_health() or {}
        speaker = self.speaker.status()
        microphone = self.microphone.status()
        power = self.power.status()
        body = self.body()
        cliff = body.get("cliff") or {}
        arm = self.arm_snapshot()
        interlock = arm.get("interlock") or {}
        return {
            "motion_keepalive_ms": int(motion["keepalive_ms"]),
            "stream_fps": self.stream_fps,
            "free_heap": int(_free_memory_bytes()),
            "free_psram": 0,
            "uptime_ms": int((now - self.started_monotonic) * 1000.0),
            "wifi_clients": 0,
            "camera": self.camera_available(),
            "motion_active": bool(motion["active"]),
            "ap_ssid": "",
            "ap_ip": self.ip_address,
            "ap_channel": 0,
            "max_clients": 0,
            "serial_connected": bool(self._serial_connected),
            "serial_port": self.serial.port,
            "serial_baud": self.serial.baud,
            "ros_status": str(health.get("status", "unknown")),
            "ros_ready": bool(health.get("ready", False)),
            "speaker_enabled": bool(speaker["enabled"]),
            "speaker_connected": bool(speaker["connected"]),
            "speaker_state": str(speaker["state"]),
            "speaker_device": str((speaker.get("device") or {}).get("name", "")),
            "speaker_volume": int((speaker.get("sink") or {}).get("volume", 0)),
            "speaker_sink": str((speaker.get("sink") or {}).get("name", "")),
            "audio_playing": bool((speaker.get("playback") or {}).get("playing", False)),
            "mic_enabled": bool(microphone["enabled"]),
            "mic_available": bool(microphone["available"]),
            "mic_recording": bool(microphone["recording"]),
            "mic_source": str(microphone["source"]),
            "mic_last_file": str(microphone["last_file_name"]),
            "mic_volume": int(microphone["volume"]),
            "mic_gain": float(microphone["gain"]),
            "power_status": str(power["status"]),
            "power_model": str(power["model"]),
            "power_throttled": str(power["throttled_raw"]),
            "power_undervoltage": bool(power["undervoltage"]),
            "power_history_warning": bool(power["warning"]),
            "power_core_voltage_v": power["core_voltage_v"],
            "power_temperature_c": power["temperature_c"],
            "cliff_available": bool(cliff.get("available", False)),
            "cliff_triggered": bool(cliff.get("triggered", False)),
            "cliff_left": bool(cliff.get("left", False)),
            "cliff_right": bool(cliff.get("right", False)),
            "cliff_mask": int(cliff.get("mask", 0)),
            "cliff_state": str(cliff.get("state", "unknown")),
            "arm_enabled": bool(arm.get("enabled", False)),
            "arm_online": bool(arm.get("online", False)),
            "arm_transport_connected": bool(arm.get("transport_connected", False)),
            "arm_ready": bool(arm.get("ready", False)),
            "arm_busy": bool(arm.get("busy", False)),
            "arm_relaxed": bool(arm.get("relaxed", False)),
            "arm_drive_blocked": bool(interlock.get("drive_blocked", False)),
            "arm_model": str(arm.get("model", "")),
            "hostname": self.hostname,
            "ip": self.ip_address,
            "platform": self.platform_name,
        }

    def edge_module(self) -> dict:
        params = self._edge_params_object()
        health = self._ros_health()
        ros_status = str((health or {}).get("status", "unknown"))
        serial_ok = bool(self._serial_connected)
        if health is None:
            status = "degraded"
        elif not serial_ok:
            status = "degraded"
        elif params["power_status"] == "error":
            status = "error"
        elif params["power_status"] == "degraded":
            status = "degraded"
        elif params["cliff_triggered"]:
            status = "degraded"
        elif ros_status == "ok":
            status = "ok"
        elif ros_status in {"degraded", "starting", "unknown"}:
            status = "degraded"
        else:
            status = "error"
        summary = (
            f"serial={'on' if serial_ok else 'off'}, "
            f"ros={ros_status}, "
            f"camera={'on' if params['camera'] else 'off'}, "
            f"base={'on' if params['motion_active'] else 'idle'}, "
            f"speaker={'on' if params['speaker_connected'] else params['speaker_state']}, "
            f"power={params['power_status']}, "
            f"cliff={params['cliff_state']}, "
            f"arm={'on' if params['arm_online'] else ('link' if params['arm_transport_connected'] else 'off')}"
        )
        return {
            "id": "edge",
            "name": "Edge Server",
            "version": "0.3.0",
            "ip": self.ip_address,
            "status": status,
            "summary": summary,
            "health_url": f"http://{self.ip_address}:{self.web_port}/status",
            "params_url": (
                f"http://{self.ip_address}:{self.web_port}/api/modules/edge/params"
            ),
            "updated_ms": params["uptime_ms"],
            "age_ms": 0,
            "stale": False,
            "params": params,
            "body": self.body(),
        }

    def edge_params(self) -> dict:
        values = self._edge_params_object()
        params = [
            _param("motion_keepalive_ms", "运动保活周期", values["motion_keepalive_ms"],
                   "int", "运动控制", True, "ms", "100", "600", "10"),
            _param("stream_fps", "视频流帧率", values["stream_fps"],
                   "int", "视频", True, "fps", "5", "20", "1"),
            _param("hostname", "主机名", json.dumps(values["hostname"]),
                   "string", "运行状态", False, "", "", "", ""),
            _param("ip", "IP 地址", json.dumps(values["ip"]),
                   "string", "网络", False, "", "", "", ""),
            _param("platform", "系统平台", json.dumps(values["platform"]),
                   "string", "运行状态", False, "", "", "", ""),
            _param("serial_port", "STM32 串口", json.dumps(values["serial_port"]),
                   "string", "底盘", False, "", "", "", ""),
            _param("serial_baud", "串口波特率", values["serial_baud"],
                   "int", "底盘", False, "bps", "", "", ""),
            _param("serial_connected", "串口连接", _bool_literal(values["serial_connected"]),
                   "bool", "底盘", False, "", "", "", ""),
            _param("ros_status", "ROS 状态", json.dumps(values["ros_status"]),
                   "string", "ROS", False, "", "", "", ""),
            _param("ros_ready", "ROS 就绪", _bool_literal(values["ros_ready"]),
                   "bool", "ROS", False, "", "", "", ""),
            _param("free_heap", "可用内存", values["free_heap"],
                   "int", "运行状态", False, "bytes", "", "", ""),
            _param("uptime_ms", "运行时长", values["uptime_ms"],
                   "int", "运行状态", False, "ms", "", "", ""),
            _param("camera", "摄像头", _bool_literal(values["camera"]),
                   "bool", "运行状态", False, "", "", "", ""),
            _param("motion_active", "运动保活中", _bool_literal(values["motion_active"]),
                   "bool", "运行状态", False, "", "", "", ""),
            _param("speaker_connected", "蓝牙音箱连接",
                   _bool_literal(values["speaker_connected"]),
                   "bool", "音频", False, "", "", "", ""),
            _param("speaker_state", "音箱状态", json.dumps(values["speaker_state"]),
                   "string", "音频", False, "", "", "", ""),
            _param("speaker_device", "音箱设备", json.dumps(values["speaker_device"]),
                   "string", "音频", False, "", "", "", ""),
            _param("speaker_sink", "音频输出", json.dumps(values["speaker_sink"]),
                   "string", "音频", False, "", "", "", ""),
            _param("speaker_volume", "音箱音量", values["speaker_volume"],
                   "int", "音频", True, "%", "0", "100", "5"),
            _param("audio_playing", "语音播放中", _bool_literal(values["audio_playing"]),
                   "bool", "音频", False, "", "", "", ""),
            _param("mic_enabled", "麦克风启用", _bool_literal(values["mic_enabled"]),
                   "bool", "音频", False, "", "", "", ""),
            _param("mic_available", "麦克风可用", _bool_literal(values["mic_available"]),
                   "bool", "音频", False, "", "", "", ""),
            _param("mic_recording", "录音中", _bool_literal(values["mic_recording"]),
                   "bool", "音频", False, "", "", "", ""),
            _param("mic_source", "麦克风输入", json.dumps(values["mic_source"]),
                   "string", "音频", False, "", "", "", ""),
            _param("mic_last_file", "最近录音", json.dumps(values["mic_last_file"]),
                   "string", "音频", False, "", "", "", ""),
            _param("mic_volume", "麦克风音量", values["mic_volume"],
                   "int", "音频", True, "%", "0", "100", "5"),
            _param("mic_gain", "麦克风增益", values["mic_gain"],
                   "float", "音频", True, "x", "1", "8", "1"),
            _param("power_status", "电源状态", json.dumps(values["power_status"]),
                   "string", "电源", False, "", "", "", ""),
            _param("power_model", "树莓派型号", json.dumps(values["power_model"]),
                   "string", "电源", False, "", "", "", ""),
            _param("power_throttled", "欠压/降频标志", json.dumps(values["power_throttled"]),
                   "string", "电源", False, "", "", "", ""),
            _param("power_undervoltage", "当前欠压",
                   _bool_literal(values["power_undervoltage"]),
                   "bool", "电源", False, "", "", "", ""),
            _param("power_history_warning", "历史欠压",
                   _bool_literal(values["power_history_warning"]),
                   "bool", "电源", False, "", "", "", ""),
            _param("power_core_voltage_v", "核心电压",
                   values["power_core_voltage_v"] if values["power_core_voltage_v"] is not None else "null",
                   "float", "电源", False, "V", "", "", ""),
            _param("power_temperature_c", "SoC 温度",
                   values["power_temperature_c"] if values["power_temperature_c"] is not None else "null",
                   "float", "电源", False, "°C", "", "", ""),
            _param("cliff_available", "悬崖遥测",
                   _bool_literal(values["cliff_available"]),
                   "bool", "安全", False, "", "", "", ""),
            _param("cliff_state", "悬崖状态", json.dumps(values["cliff_state"]),
                   "string", "安全", False, "", "", "", ""),
            _param("cliff_mask", "悬崖掩码", values["cliff_mask"],
                   "int", "安全", False, "", "", "", ""),
            _param("arm_enabled", "机械臂启用", _bool_literal(values["arm_enabled"]),
                   "bool", "机械臂", False, "", "", "", ""),
            _param("arm_online", "机械臂在线", _bool_literal(values["arm_online"]),
                   "bool", "机械臂", False, "", "", "", ""),
            _param("arm_transport_connected", "ESP32 长连接",
                   _bool_literal(values["arm_transport_connected"]),
                   "bool", "机械臂", False, "", "", "", ""),
            _param("arm_ready", "机械臂就绪", _bool_literal(values["arm_ready"]),
                   "bool", "机械臂", False, "", "", "", ""),
            _param("arm_busy", "机械臂动作中", _bool_literal(values["arm_busy"]),
                   "bool", "机械臂", False, "", "", "", ""),
            _param("arm_relaxed", "机械臂卸力", _bool_literal(values["arm_relaxed"]),
                   "bool", "机械臂", False, "", "", "", ""),
            _param("arm_drive_blocked", "机械臂锁定底盘",
                   _bool_literal(values["arm_drive_blocked"]),
                   "bool", "机械臂", False, "", "", "", ""),
            _param("arm_model", "机械臂型号", json.dumps(values["arm_model"]),
                   "string", "机械臂", False, "", "", "", ""),
        ]
        return {
            "ok": True,
            "module": "edge",
            "name": "Edge Server",
            "version": "0.3.0",
            "editable": True,
            "requires_restart": False,
            "params": params,
        }

    def update_params(self, updates: Mapping[str, Any]) -> dict:
        changed: Dict[str, Any] = {}
        for key, raw in updates.items():
            name = str(key).strip()
            if name == "motion_keepalive_ms":
                value = int_or(raw, -1)
                if value < 100 or value > 600:
                    raise ValueError("motion_keepalive_ms 必须在 100..600")
                self.motion.keepalive_ms = value
                changed[name] = value
            elif name == "stream_fps":
                value = int_or(raw, -1)
                if value < 5 or value > 20:
                    raise ValueError("stream_fps 必须在 5..20")
                with self._params_lock:
                    self._stream_fps = value
                changed[name] = value
            elif name == "speaker_volume":
                value = int_or(raw, -1)
                if value < 0 or value > 100:
                    raise ValueError("speaker_volume 必须在 0..100")
                try:
                    self.speaker.set_volume(value)
                except SpeakerError as exc:
                    raise ValueError(str(exc))
                changed[name] = value
            elif name == "mic_volume":
                value = int_or(raw, -1)
                if value < 0 or value > 100:
                    raise ValueError("mic_volume 必须在 0..100")
                self.microphone.set_volume(value)
                changed[name] = value
            elif name == "mic_gain":
                try:
                    gain = float(str(raw).strip())
                except (TypeError, ValueError):
                    raise ValueError("mic_gain 必须是 1.0..8.0")
                if gain < 1.0 or gain > 8.0:
                    raise ValueError("mic_gain 必须在 1.0..8.0")
                self.microphone.set_gain(gain)
                changed[name] = gain
            else:
                raise ValueError(f"参数不可修改: {name}")
        if not changed:
            raise ValueError("没有可更新的参数")
        self._save_state()
        return {
            "ok": True,
            "updated": changed,
            "message": "边缘参数已保存",
        }

    def handle_command(self, message: str) -> str:
        """旧 ``/cmd`` 协议（button:/stick:/raw:）-> 统一 command。

        **[DEPRECATED 兼容适配层｜计划 2027-06-30 删除]**
        仅服务仍在使用的网页手柄页；新入口统一走 ``/api/command``，本适配层
        不再扩展协议，迁移完成后连同 ``command.legacy_request()`` 一起删除。

        保留原返回契约：返回要下发的 STM32 命令（空字符串=忽略），HTTP 层
        仍回 ``ok``；真正的下发/记录/自动停车由 :meth:`_command_move` 完成。
        """
        with self._state_lock:
            if self._estop:
                return ""
        # 实车习惯：select 键就是 stop，走全局停止（底盘+导航+搜索+场景）。
        # 页面加载/隐藏用的 button:stop:down 仍只做普通停车，避免误取消场景。
        # 旧协议仍返回要下发的 STM32 命令（首条 move.stop）。
        if str(message or "").strip().lower() in (
            "button:select:down",
            "button:select:press",
        ):
            try:
                batch = self.command_parser.parse_text("停止", source="web")
                result = self.command_router.dispatch(batch)
            except Exception as exc:  # noqa: BLE001 - 旧接口失败保持静默
                self.get_logger().warn(f"global stop failed: {exc}")
                return ""
            results = result.get("results") or []
            data = results[0].get("data") if results else {}
            if not isinstance(data, Mapping):
                return ""
            return str(data.get("body_command") or "")
        request = legacy_request(message)
        if request is None:
            return ""
        batch = CommandBatch(
            requests=[request],
            request_id=request.request_id,
            source=request.source,
            text=str(message or ""),
            parsed=request.command,
        )
        try:
            result = self.command_router.dispatch(batch)
        except Exception as exc:  # noqa: BLE001 - 旧接口失败保持静默
            self.get_logger().warn(f"legacy command failed: {exc}")
            return ""
        results = result.get("results") or []
        data = results[0].get("data") if results else {}
        if not isinstance(data, Mapping):
            return ""
        return str(data.get("body_command") or "")

    # ------------------------------------------------------------- lifecycle
    def destroy_node(self) -> None:
        try:
            self._health_stop_event.set()
            self._health_refresh_wakeup.set()
            worker = self._health_worker
            if worker is not None and worker.is_alive():
                worker.join(timeout=1.0)
        except Exception:  # noqa: BLE001
            pass
        try:
            self.power.stop()
        except Exception:  # noqa: BLE001
            pass
        try:
            self._cancel_auto_stop()
        except Exception:  # noqa: BLE001
            pass
        try:
            self._send_command("0", force=True)
        except Exception:  # noqa: BLE001
            pass
        try:
            self.microphone.stop()
        except Exception:  # noqa: BLE001
            pass
        try:
            self.speaker.stop()
        except Exception:  # noqa: BLE001
            pass
        try:
            self._jpeg_worker_stop.set()
            self._jpeg_wakeup.set()
            worker = self._jpeg_worker
            if worker is not None and worker.is_alive():
                worker.join(timeout=1.0)
        except Exception:  # noqa: BLE001
            pass
        try:
            if self.yolo is not None:
                self.yolo.stop()
        except Exception:  # noqa: BLE001
            pass
        try:
            self.mjpeg.stop()
        except Exception:  # noqa: BLE001
            pass
        try:
            self.http.stop()
        except Exception:  # noqa: BLE001
            pass
        try:
            self.serial.stop()
        except Exception:  # noqa: BLE001
            pass
        super().destroy_node()


def _bool_literal(value: Any) -> str:
    return "true" if bool(value) else "false"


def _param(key, label, value_literal, value_type, group, editable, unit, minimum, maximum, step) -> dict:
    item = {
        "key": key,
        "label": label,
        "value": value_literal,
        "type": value_type,
        "group": group,
        "editable": bool(editable),
    }
    if unit:
        item["unit"] = unit
    if minimum != "":
        item["min"] = int(minimum)
    if maximum != "":
        item["max"] = int(maximum)
    if step != "":
        item["step"] = int(step)
    return item


def main(args=None) -> None:
    rclpy.init(args=args)
    node = EdgeServerNode()
    # 控制/安全/命令/相机/雷达/电源/音箱/健康各自独立 callback group；
    # 配合 6 线程 executor，任何单个慢回调都不会拖住 /cmd_vel 安全路径。
    executor = MultiThreadedExecutor(num_threads=6)
    executor.add_node(node)
    try:
        executor.spin()
    except (KeyboardInterrupt, ExternalShutdownException):
        pass
    finally:
        executor.shutdown()
        node.destroy_node()
        if rclpy.ok():
            rclpy.shutdown()


if __name__ == "__main__":
    main()
