"""2D 激光雷达协议解析与扫描累积（不依赖 ROS）。

支持两类协议：

1. **COIN-D6 / CSPC M1CT_TOF（``coin_d6``）**，230400 8N1：

   ```text
   0xAA 0x55 | M&T | LSN | FSA(2) | LSA(2) | CS(2)
             | LSN × (S_L, S_2nd, S_H)
   ```

   距离 ``mm = S_H * 64 + (S_2nd >> 2)``；
   强度 ``= (S_2nd & 0x03) * 64 + (S_L >> 2)``；
   角度 ``deg = (raw >> 1) / 64``，首尾角度线性插值。
   ``M&T`` bit0 为 1 表示新一圈的起始包（LSN=1），
   bit1..7 为转速 M（扫描频率 = M / 10 Hz）。
   上电默认停止扫描，需要发送启动指令 ``AA 55 F0 0F``。

2. **LD19 / LD06（``ld19``）**，47 字节帧：

   ```text
   0x54 | 0x2C | speed(2) | start_angle(2) | 12 × (distance(2) + confidence(1))
        | end_angle(2) | timestamp(2) | crc8(1)
   ```

   角度单位 0.01°，距离单位 mm，CRC-8 多项式 0x4D（覆盖前 46 字节）。

本模块只做纯解析/分箱，串口读取和 ROS `LaserScan` 发布在
``ros_nodes/lidar_node.py``。
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import List, Optional

# ---------------------------------------------------------------- LD19/LD06
PACKET_SIZE = 47
PACKET_HEADER = 0x54
PACKET_LENGTH = 0x2C
POINTS_PER_PACKET = 12
CRC_POLY = 0x4D

# ---------------------------------------------------------------- COIN-D6/CSPC
CSPC_HEADER = b"\xaa\x55"
CSPC_HEADER_SIZE = 10
CSPC_SAMPLE_SIZE = 3
CSPC_MAX_SAMPLES = 64
CSPC_START_COMMAND = bytes.fromhex("aa55f00f")

PROTOCOL_LD19 = "ld19"
PROTOCOL_CSPC = "cspc"
_PROTOCOL_ALIASES = {
    "ld19": PROTOCOL_LD19,
    "ld06": PROTOCOL_LD19,
    "d6": PROTOCOL_LD19,
    "coin_d6": PROTOCOL_CSPC,
    "coin-d6": PROTOCOL_CSPC,
    "cspc": PROTOCOL_CSPC,
    "m1ct_tof": PROTOCOL_CSPC,
}


def normalize_protocol(name: str) -> Optional[str]:
    """把配置里的协议别名归一化为 ``ld19`` 或 ``cspc``。"""
    return _PROTOCOL_ALIASES.get(str(name or "").strip().lower())


def crc8(data: bytes) -> int:
    """LD19 CRC-8：多项式 0x4D，初值 0。"""
    crc = 0
    for byte in data:
        crc ^= byte
        for _ in range(8):
            if crc & 0x80:
                crc = ((crc << 1) ^ CRC_POLY) & 0xFF
            else:
                crc = (crc << 1) & 0xFF
    return crc


@dataclass
class LidarPoint:
    angle_deg: float
    distance_m: float
    confidence: int


@dataclass
class LidarPacket:
    speed_dps: int
    start_angle_deg: float
    end_angle_deg: float
    timestamp_ms: int
    points: List[LidarPoint] = field(default_factory=list)


@dataclass
class ScanFrame:
    angle_min: float
    angle_max: float
    angle_increment: float
    ranges: List[float]
    intensities: List[float]
    points: int


def parse_packet(data: bytes) -> Optional[LidarPacket]:
    """解析一个完整 LD19 47 字节帧；长度/头/CRC 非法返回 None。"""
    if len(data) < PACKET_SIZE:
        return None
    frame = bytes(data[:PACKET_SIZE])
    if frame[0] != PACKET_HEADER or frame[1] != PACKET_LENGTH:
        return None
    if crc8(frame[: PACKET_SIZE - 1]) != frame[-1]:
        return None
    speed = int.from_bytes(frame[2:4], "little")
    start = int.from_bytes(frame[4:6], "little") * 0.01
    end = int.from_bytes(frame[42:44], "little") * 0.01
    timestamp = int.from_bytes(frame[44:46], "little")
    end_unwrapped = end if end >= start else end + 360.0
    points: List[LidarPoint] = []
    for index in range(POINTS_PER_PACKET):
        offset = 6 + index * 3
        distance_mm = int.from_bytes(frame[offset : offset + 2], "little")
        confidence = int(frame[offset + 2])
        angle = start + (end_unwrapped - start) * index / (POINTS_PER_PACKET - 1)
        points.append(
            LidarPoint(
                angle_deg=angle % 360.0,
                distance_m=float(distance_mm) / 1000.0,
                confidence=confidence,
            )
        )
    return LidarPacket(
        speed_dps=speed,
        start_angle_deg=start,
        end_angle_deg=end,
        timestamp_ms=timestamp,
        points=points,
    )


def parse_packet_cspc(data: bytes) -> Optional[LidarPacket]:
    """解析一个完整 COIN-D6/CSPC 变长帧；头/长度/字段非法返回 None。

    返回点角度保持雷达原始约定（顺时针增大，0..360）；是否镜像成 ROS
    逆时针约定由 :class:`ScanAccumulator` 的 ``reverse_angle`` 决定。
    """
    if len(data) < CSPC_HEADER_SIZE:
        return None
    if data[0] != 0xAA or data[1] != 0x55:
        return None
    mt = int(data[2])
    lsn = int(data[3])
    if lsn < 1 or lsn > CSPC_MAX_SAMPLES:
        return None
    total = CSPC_HEADER_SIZE + lsn * CSPC_SAMPLE_SIZE
    if len(data) < total:
        return None
    frame = bytes(data[:total])
    fsa_raw = int.from_bytes(frame[4:6], "little")
    lsa_raw = int.from_bytes(frame[6:8], "little")
    start = (fsa_raw >> 1) / 64.0
    end = (lsa_raw >> 1) / 64.0
    # 角度字段本身是 0..360；允许边界值，超出则视为坏帧。
    if start < 0.0 or start > 360.5 or end < 0.0 or end > 360.5:
        return None
    end_unwrapped = end if lsn == 1 or end >= start else end + 360.0
    step = 0.0 if lsn <= 1 else (end_unwrapped - start) / (lsn - 1)
    points: List[LidarPoint] = []
    for index in range(lsn):
        offset = CSPC_HEADER_SIZE + index * CSPC_SAMPLE_SIZE
        s_l = frame[offset]
        s_2nd = frame[offset + 1]
        s_h = frame[offset + 2]
        distance_mm = s_h * 64 + (s_2nd >> 2)
        intensity = (s_2nd & 0x03) * 64 + (s_l >> 2)
        angle = start + step * index
        points.append(
            LidarPoint(
                angle_deg=angle % 360.0,
                distance_m=float(distance_mm) / 1000.0,
                confidence=int(intensity),
            )
        )
    # M = (M&T)>>1，单位 0.1 Hz；换算成 deg/s。
    scan_freq_tenths_hz = (mt & 0xFE) >> 1
    speed_dps = int(scan_freq_tenths_hz * 36)
    return LidarPacket(
        speed_dps=speed_dps,
        start_angle_deg=start,
        end_angle_deg=end,
        timestamp_ms=0,
        points=points,
    )


class LidarStreamParser:
    """从串口字节流里切出完整协议帧，支持分片/粘包/丢字节重同步。"""

    def __init__(self, protocol: str = PROTOCOL_LD19) -> None:
        normalized = normalize_protocol(protocol)
        if normalized is None:
            raise ValueError(f"unsupported lidar protocol: {protocol}")
        self.protocol = normalized
        self._buffer = bytearray()
        self.header_errors = 0
        self.crc_errors = 0

    def reset_buffer(self) -> None:
        self._buffer.clear()

    def feed(self, data: bytes) -> List[LidarPacket]:
        self._buffer.extend(data)
        if self.protocol == PROTOCOL_CSPC:
            return self._feed_cspc()
        return self._feed_ld19()

    def _feed_ld19(self) -> List[LidarPacket]:
        packets: List[LidarPacket] = []
        buffer = self._buffer
        header = bytes([PACKET_HEADER])
        while len(buffer) >= PACKET_SIZE:
            index = buffer.find(header)
            if index < 0:
                buffer.clear()
                self.header_errors += 1
                break
            if index > 0:
                del buffer[:index]
            if len(buffer) < PACKET_SIZE:
                break
            if buffer[1] != PACKET_LENGTH:
                self.header_errors += 1
                del buffer[0]
                continue
            packet = parse_packet(bytes(buffer[:PACKET_SIZE]))
            if packet is None:
                self.crc_errors += 1
                del buffer[0]
                continue
            del buffer[:PACKET_SIZE]
            packets.append(packet)
        return packets

    def _feed_cspc(self) -> List[LidarPacket]:
        packets: List[LidarPacket] = []
        buffer = self._buffer
        while True:
            index = buffer.find(CSPC_HEADER)
            if index < 0:
                # 保留末尾可能被拆开的 0xAA，其余（如启动 ACK A5 5A…）直接丢弃。
                if buffer and buffer[-1] == 0xAA:
                    del buffer[:-1]
                else:
                    buffer.clear()
                break
            if index > 0:
                del buffer[:index]
            if len(buffer) < 4:
                break
            lsn = int(buffer[3])
            if lsn < 1 or lsn > CSPC_MAX_SAMPLES:
                self.header_errors += 1
                del buffer[0]
                continue
            expected = CSPC_HEADER_SIZE + lsn * CSPC_SAMPLE_SIZE
            if len(buffer) < expected:
                break
            packet = parse_packet_cspc(bytes(buffer[:expected]))
            if packet is None:
                self.crc_errors += 1
                del buffer[0]
                continue
            del buffer[:expected]
            packets.append(packet)
        return packets


class ScanAccumulator:
    """把连续角度点累积成固定 bin 的 360° 扫描。"""

    def __init__(
        self,
        *,
        bins: int = 360,
        angle_min_deg: float = -180.0,
        angle_max_deg: float = 180.0,
        range_min_m: float = 0.02,
        range_max_m: float = 12.0,
        min_points: int = 30,
        reverse_angle: bool = False,
        angle_offset_deg: float = 0.0,
    ) -> None:
        self.bins = max(36, int(bins))
        self.angle_min_deg = float(angle_min_deg)
        self.angle_max_deg = float(angle_max_deg)
        self.range_min_m = float(range_min_m)
        self.range_max_m = float(range_max_m)
        self.min_points = max(1, int(min_points))
        self.reverse_angle = bool(reverse_angle)
        self.angle_offset_deg = float(angle_offset_deg)
        self.angle_increment_rad = math.radians(360.0 / self.bins)
        self._ranges = [math.inf] * self.bins
        self._intensities = [0.0] * self.bins
        self._count = 0
        self._last_angle: Optional[float] = None

    def add_packet(self, packet: LidarPacket) -> Optional[ScanFrame]:
        """加入一帧；检测到角度回绕且点数足够时返回上一圈扫描。

        回绕检测始终基于协议原始角度（递增序）；``reverse_angle=True`` 只
        影响落桶方向（把顺时针雷达角镜像成 ROS 逆时针约定）。
        """
        completed: Optional[ScanFrame] = None
        for point in packet.points:
            angle = float(point.angle_deg) % 360.0
            if (
                self._last_angle is not None
                and angle < (self._last_angle - 180.0)
                and self._count >= self.min_points
            ):
                if completed is None:
                    completed = self._finalize()
            self._add_point(angle, point)
            self._last_angle = angle
        return completed

    def _add_point(self, angle: float, point: LidarPoint) -> None:
        self._count += 1
        distance = float(point.distance_m)
        if not math.isfinite(distance) or distance <= 0.0:
            return
        if distance < self.range_min_m or distance > self.range_max_m:
            return
        bin_angle = (-angle) % 360.0 if self.reverse_angle else angle
        bin_angle = (bin_angle + self.angle_offset_deg) % 360.0
        relative = (bin_angle - self.angle_min_deg) % 360.0
        index = int(relative / (360.0 / self.bins)) % self.bins
        if distance < self._ranges[index]:
            self._ranges[index] = distance
            self._intensities[index] = max(
                0.0, min(1.0, float(point.confidence) / 255.0)
            )

    def _finalize(self) -> ScanFrame:
        frame = ScanFrame(
            angle_min=math.radians(self.angle_min_deg),
            angle_max=math.radians(self.angle_max_deg),
            angle_increment=self.angle_increment_rad,
            ranges=list(self._ranges),
            intensities=list(self._intensities),
            points=self._count,
        )
        self._ranges = [math.inf] * self.bins
        self._intensities = [0.0] * self.bins
        self._count = 0
        self._last_angle = None
        return frame
