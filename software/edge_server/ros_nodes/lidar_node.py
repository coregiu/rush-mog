"""lidar_node：D6/LD19（LD06 兼容）2D 激光雷达串口驱动。

- 主通道 USB-TTL（默认 `/dev/rush_lidar_usb`，CH340 udev 持久化），
  备用通道 UART4（`/dev/rush_lidar`，GPIO8/9）；
- 支持 COIN-D6/CSPC（AA55 变长帧、230400、启动指令 `AA 55 F0 0F`）
  与 LD19/LD06（47 字节帧、230400/921600）；
- 当前通道无设备/无有效数据时自动切换下一通道并周期重试；
- 解析结果累积为固定 bin 的 360° `LaserScan` 发布到 `/scan`
  （默认 frame_id `laser_link`），可选发布 `base_link -> laser_link` 静态 TF；
- 1 Hz 发布 `/lidar/status` JSON 便于排障。

协议解析与分箱在 `edge_server/core/lidar.py`，可纯逻辑单测。
"""

from __future__ import annotations

import json
import math
import os
import threading
import time
from typing import List, Optional

import rclpy
from geometry_msgs.msg import TransformStamped
from rclpy.executors import ExternalShutdownException
from rclpy.node import Node
from rclpy.qos import qos_profile_sensor_data
from sensor_msgs.msg import LaserScan
from std_msgs.msg import String
from tf2_ros import StaticTransformBroadcaster

from edge_server.core.lidar import (
    PROTOCOL_CSPC,
    LidarStreamParser,
    ScanAccumulator,
    normalize_protocol,
)
from edge_server.utils.config import load_config


class LidarNode(Node):
    def __init__(self) -> None:
        super().__init__("lidar_node")
        self.cfg = load_config(self)
        lidar_cfg = dict(self.cfg.get("lidar") or {})
        self.enabled = bool(lidar_cfg.get("enabled", True))

        primary_port = str(
            lidar_cfg.get("port", "/dev/rush_lidar_usb") or "/dev/rush_lidar_usb"
        ).strip()
        fallback_port = str(lidar_cfg.get("fallback_port", "") or "").strip()
        self.ports: List[str] = []
        configured_ports = lidar_cfg.get("ports")
        if isinstance(configured_ports, (list, tuple)):
            for item in configured_ports:
                text = str(item or "").strip()
                if text and text not in self.ports:
                    self.ports.append(text)
        if primary_port and primary_port not in self.ports:
            self.ports.append(primary_port)
        if fallback_port and fallback_port not in self.ports:
            self.ports.append(fallback_port)
        if not self.ports:
            self.ports = ["/dev/rush_lidar"]
        self.port = self.ports[0]
        self._port_index = 0
        self._active_port = ""

        self.baud = int(lidar_cfg.get("baud", 230400))
        self.topic = str(lidar_cfg.get("topic", "/scan") or "/scan")
        self.status_topic = str(
            lidar_cfg.get("status_topic", "/lidar/status") or "/lidar/status"
        )
        self.frame_id = str(lidar_cfg.get("frame_id", "laser_link") or "laser_link")
        self.protocol = str(
            lidar_cfg.get("protocol", "coin_d6") or "coin_d6"
        ).strip().lower()
        self.protocol_normalized = normalize_protocol(self.protocol) or ""
        self.range_min = float(lidar_cfg.get("range_min", 0.05))
        self.range_max = float(lidar_cfg.get("range_max", 12.0))
        self.bins = int(lidar_cfg.get("bins", 360))
        self.angle_min_deg = float(lidar_cfg.get("angle_min_deg", -180.0))
        self.angle_max_deg = float(lidar_cfg.get("angle_max_deg", 180.0))
        self.min_points = int(lidar_cfg.get("min_points", 30))
        self.reconnect_sec = max(0.2, float(lidar_cfg.get("reconnect_sec", 2.0)))
        self.status_rate_hz = max(
            0.1, float(lidar_cfg.get("status_rate_hz", 1.0))
        )
        # 串口已打开但一直没收到数据时用于诊断/切换通道
        self.no_data_timeout_sec = max(
            0.5, float(lidar_cfg.get("no_data_timeout_sec", 2.0))
        )
        self.fallback_probe_sec = max(
            0.5,
            float(lidar_cfg.get("fallback_probe_sec", self.no_data_timeout_sec)),
        )
        default_start = "aa55f00f" if self.protocol_normalized == PROTOCOL_CSPC else ""
        raw_start = lidar_cfg.get("start_command_hex", default_start)
        self.start_command_hex = str(
            raw_start if raw_start not in (None, "") else default_start
        ).strip()
        self.start_command_retry_sec = max(
            0.2, float(lidar_cfg.get("start_command_retry_sec", 1.0))
        )
        # COIN-D6 原始角度顺时针增大；ROS LaserScan 约定逆时针为正。
        self.reverse_angle = bool(
            lidar_cfg.get(
                "reverse_angle", self.protocol_normalized == PROTOCOL_CSPC
            )
        )
        # 安装朝向相对车头的角度补偿（在角度镜像之后叠加）。
        self.angle_offset_deg = float(lidar_cfg.get("angle_offset_deg", 0.0))
        self._start_command = b""
        self._start_command_invalid = False
        if self.start_command_hex:
            text = (
                self.start_command_hex.replace(" ", "").replace("0x", "")
            )
            try:
                self._start_command = bytes.fromhex(text)
            except ValueError:
                self._start_command_invalid = True

        self.publish_tf = bool(lidar_cfg.get("publish_tf", True))
        self.tf_parent = str(lidar_cfg.get("tf_parent", "base_link") or "base_link")
        self.tf_x = float(lidar_cfg.get("tf_x", 0.0))
        self.tf_y = float(lidar_cfg.get("tf_y", 0.0))
        self.tf_z = float(lidar_cfg.get("tf_z", 0.18))
        self.tf_yaw_deg = float(lidar_cfg.get("tf_yaw_deg", 0.0))

        self._lock = threading.Lock()
        self._closing = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._serial = None
        self._connected = False
        self._state = "disabled" if not self.enabled else "starting"
        self._rx_bytes = 0
        self._packets = 0
        self._scans = 0
        self._crc_errors = 0
        self._header_errors = 0
        self._last_error = ""
        self._last_error_log_at = 0.0
        self._last_packet_at = 0.0
        self._last_scan_at = 0.0
        self._last_scan_points = 0
        self._last_speed_dps = 0
        self._started_monotonic = time.monotonic()

        self._parser = LidarStreamParser(
            self.protocol_normalized or "ld19"
        )
        self.accumulator = ScanAccumulator(
            bins=self.bins,
            angle_min_deg=self.angle_min_deg,
            angle_max_deg=self.angle_max_deg,
            range_min_m=self.range_min,
            range_max_m=self.range_max,
            min_points=self.min_points,
            reverse_angle=self.reverse_angle,
            angle_offset_deg=self.angle_offset_deg,
        )
        self.pub_scan = self.create_publisher(LaserScan, self.topic, qos_profile_sensor_data)
        self.pub_status = self.create_publisher(String, self.status_topic, 10)
        self.create_timer(1.0 / self.status_rate_hz, self.on_status_timer)

        if self.publish_tf:
            self._publish_static_tf()
        if not self.protocol_normalized:
            self._set_error(f"不支持的协议: {self.protocol}")
            self.enabled = False
        elif self._start_command_invalid:
            self._set_error(f"start_command_hex 非法: {self.start_command_hex}")
            self.enabled = False
        if self.enabled:
            self._thread = threading.Thread(
                target=self._read_loop, name="lidar-serial", daemon=True
            )
            self._thread.start()
        self.get_logger().info(
            f"lidar_node started: enabled={self.enabled}, ports={self.ports}, "
            f"baud={self.baud}, protocol={self.protocol}->{self.protocol_normalized}, "
            f"reverse_angle={self.reverse_angle}, angle_offset_deg={self.angle_offset_deg}, "
            f"topic={self.topic}, frame={self.frame_id}"
        )

    # ------------------------------------------------------------- TF/status
    def _publish_static_tf(self) -> None:
        broadcaster = StaticTransformBroadcaster(self)
        transform = TransformStamped()
        transform.header.stamp = self.get_clock().now().to_msg()
        transform.header.frame_id = self.tf_parent
        transform.child_frame_id = self.frame_id
        transform.transform.translation.x = self.tf_x
        transform.transform.translation.y = self.tf_y
        transform.transform.translation.z = self.tf_z
        yaw = math.radians(self.tf_yaw_deg)
        transform.transform.rotation.z = math.sin(yaw / 2.0)
        transform.transform.rotation.w = math.cos(yaw / 2.0)
        broadcaster.sendTransform(transform)
        self._tf_broadcaster = broadcaster

    def on_status_timer(self) -> None:
        now = time.monotonic()
        warning = ""
        with self._lock:
            age_ms = (
                int(max(0.0, now - self._last_packet_at) * 1000.0)
                if self._last_packet_at > 0
                else -1
            )
            if (
                self._connected
                and self._state == "receiving"
                and (age_ms < 0 or age_ms > int(self.no_data_timeout_sec * 1000.0))
            ):
                self._state = "no_data"
                if not self._last_error:
                    if self._rx_bytes > 0 or self._crc_errors or self._header_errors:
                        self._last_error = (
                            f"收到 {self._rx_bytes} 字节但无有效 {self.protocol} 帧"
                            f"（crc={self._crc_errors}, header={self._header_errors}）："
                            "检查 lidar.baud / lidar.protocol"
                        )
                    else:
                        self._last_error = (
                            "串口已打开但未收到数据：检查雷达 5V 供电、"
                            "TX/RX 交叉、波特率与协议设置；"
                            "可用 tools/lidar_probe.py 诊断"
                        )
                warning = self._last_error
            payload = {
                "ok": True,
                "enabled": bool(self.enabled),
                "state": str(self._state),
                "connected": bool(self._connected),
                "port": str(self._active_port or self.port),
                "active_port": str(self._active_port),
                "ports": list(self.ports),
                "baud": int(self.baud),
                "protocol": self.protocol,
                "protocol_normalized": self.protocol_normalized,
                "reverse_angle": bool(self.reverse_angle),
                "angle_offset_deg": float(self.angle_offset_deg),
                "topic": self.topic,
                "frame_id": self.frame_id,
                "rx_bytes": int(self._rx_bytes),
                "packets": int(self._packets),
                "scans": int(self._scans),
                "crc_errors": int(self._crc_errors),
                "header_errors": int(self._header_errors),
                "last_scan_points": int(self._last_scan_points),
                "last_speed_dps": int(self._last_speed_dps),
                "packet_age_ms": age_ms,
                "scan_age_ms": (
                    int(max(0.0, now - self._last_scan_at) * 1000.0)
                    if self._last_scan_at > 0
                    else -1
                ),
                "last_error": str(self._last_error),
                "no_data_timeout_sec": float(self.no_data_timeout_sec),
                "fallback_probe_sec": float(self.fallback_probe_sec),
                "uptime_ms": int((now - self._started_monotonic) * 1000.0),
            }
        if warning:
            self.get_logger().warn(f"lidar: {warning}")
        self.pub_status.publish(String(data=json.dumps(payload, ensure_ascii=False)))

    # ------------------------------------------------------------- serial loop
    def _read_loop(self) -> None:
        try:
            import serial  # type: ignore
        except Exception as exc:  # noqa: BLE001
            self._set_error(f"pyserial 不可用: {exc}")
            return
        self._set_state("connecting")
        while not self._closing.is_set():
            for _ in range(max(1, len(self.ports))):
                if self._closing.is_set():
                    break
                port = self.ports[self._port_index % len(self.ports)]
                self._port_index = (self._port_index + 1) % len(self.ports)
                if not os.path.exists(port):
                    with self._lock:
                        self._active_port = ""
                    self._set_error(
                        f"雷达通道不存在: {port}（已配置 {', '.join(self.ports)}）"
                    )
                    continue
                serial_port = None
                try:
                    self._set_state("connecting")
                    serial_port = serial.Serial(
                        port,
                        self.baud,
                        timeout=0.05,
                        write_timeout=0.05,
                    )
                    with self._lock:
                        self._serial = serial_port
                        self._connected = True
                        self._active_port = port
                        self._state = "connecting"
                        self._last_error = ""
                    self._parser.reset_buffer()
                    self.get_logger().info(
                        f"lidar serial connected: {port}@{self.baud} "
                        f"({self.protocol})"
                    )
                    self._send_start_command(serial_port)
                    self._read_serial(serial_port, port)
                except Exception as exc:  # noqa: BLE001
                    self._set_error(f"{port}: {type(exc).__name__}: {exc}")
                finally:
                    with self._lock:
                        if self._serial is serial_port:
                            self._serial = None
                        self._connected = False
                        self._active_port = ""
                    if serial_port is not None:
                        try:
                            serial_port.close()
                        except Exception:  # noqa: BLE001
                            pass
                if self._closing.is_set():
                    break
            if not self._closing.is_set():
                self._closing.wait(self.reconnect_sec)
        self._set_state("disabled")

    def _send_start_command(self, serial_port) -> None:
        """发送雷达启动命令（COIN-D6 需要 AA 55 F0 0F，LD19 默认不发送）。"""

        if self._start_command_invalid:
            self._set_error(f"start_command_hex 非法: {self.start_command_hex}")
            return
        if not self._start_command:
            return
        try:
            serial_port.write(self._start_command)
            serial_port.flush()
            self.get_logger().info(
                f"lidar start command sent: {self._start_command.hex(' ')}"
            )
        except Exception as exc:  # noqa: BLE001
            self._set_error(f"发送启动命令失败: {exc}")

    def _read_serial(self, serial_port, port: str) -> None:
        opened_at = time.monotonic()
        last_packet_at = 0.0
        next_start_at = opened_at + self.start_command_retry_sec
        while not self._closing.is_set():
            chunk = serial_port.read(4096)
            now = time.monotonic()
            if chunk:
                with self._lock:
                    self._rx_bytes += len(chunk)
                packets = self._parser.feed(chunk)
                if packets:
                    with self._lock:
                        self._packets += len(packets)
                        self._last_packet_at = now
                        self._header_errors = self._parser.header_errors
                        self._crc_errors = self._parser.crc_errors
                        self._state = "receiving"
                        self._last_error = ""
                        for packet in packets:
                            if packet.speed_dps > 0:
                                self._last_speed_dps = int(packet.speed_dps)
                    last_packet_at = now
                    for packet in packets:
                        scan = self.accumulator.add_packet(packet)
                        if scan is not None:
                            self._publish_scan(scan)
                else:
                    with self._lock:
                        self._header_errors = self._parser.header_errors
                        self._crc_errors = self._parser.crc_errors
            elif (
                self._start_command
                and last_packet_at <= 0.0
                and now >= next_start_at
            ):
                self._send_start_command(serial_port)
                next_start_at = now + self.start_command_retry_sec

            if last_packet_at > 0.0:
                if now - last_packet_at > self.no_data_timeout_sec:
                    self._set_no_data(
                        f"{port} 超过 {self.no_data_timeout_sec:.1f}s 无有效数据，切换下一通道"
                    )
                    return
            elif now - opened_at > self.fallback_probe_sec:
                self._set_no_data(
                    f"{port} {self.fallback_probe_sec:.1f}s 内未收到有效 "
                    f"{self.protocol} 数据，切换下一通道"
                )
                return

    def _publish_scan(self, scan) -> None:
        now_mono = time.monotonic()
        with self._lock:
            previous = self._last_scan_at
        scan_time = 0.1
        if previous > 0.0:
            scan_time = max(0.02, min(0.5, now_mono - previous))
        message = LaserScan()
        message.header.stamp = self.get_clock().now().to_msg()
        message.header.frame_id = self.frame_id
        message.angle_min = float(scan.angle_min)
        message.angle_max = float(scan.angle_max)
        message.angle_increment = float(scan.angle_increment)
        message.time_increment = float(scan_time / max(1, self.bins))
        message.scan_time = float(scan_time)
        message.range_min = float(self.range_min)
        message.range_max = float(self.range_max)
        message.ranges = list(scan.ranges)
        message.intensities = list(scan.intensities)
        self.pub_scan.publish(message)
        with self._lock:
            self._scans += 1
            self._last_scan_at = now_mono
            self._last_scan_points = int(scan.points)

    # ------------------------------------------------------------- state
    def _set_state(self, state: str) -> None:
        with self._lock:
            self._state = str(state)

    def _set_error(self, message: str) -> None:
        text = str(message)[:240]
        now = time.monotonic()
        with self._lock:
            changed = text != self._last_error
            self._state = "error"
            self._last_error = text
            should_log = changed or (now - self._last_error_log_at) > 10.0
            if should_log:
                self._last_error_log_at = now
        if should_log:
            self.get_logger().warn(f"lidar: {text}")

    def _set_no_data(self, message: str) -> None:
        text = str(message)[:240]
        now = time.monotonic()
        with self._lock:
            changed = text != self._last_error
            self._state = "no_data"
            self._last_error = text
            should_log = changed or (now - self._last_error_log_at) > 10.0
            if should_log:
                self._last_error_log_at = now
        if should_log:
            self.get_logger().warn(f"lidar: {text}")

    def destroy_node(self) -> None:
        self._closing.set()
        thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=2.0)
        serial_port = self._serial
        if serial_port is not None:
            try:
                serial_port.close()
            except Exception:  # noqa: BLE001
                pass
        super().destroy_node()


def main(args=None) -> None:
    rclpy.init(args=args)
    node = LidarNode()
    try:
        rclpy.spin(node)
    except (KeyboardInterrupt, ExternalShutdownException):
        pass
    finally:
        node.destroy_node()
        if rclpy.ok():
            rclpy.shutdown()


if __name__ == "__main__":
    main()
