"""LD19/D6 协议解析与扫描累积测试（不依赖串口/ROS）。"""

import math

from edge_server.core.lidar import (
    PACKET_SIZE,
    LidarPacket,
    LidarPoint,
    LidarStreamParser,
    ScanAccumulator,
    crc8,
    normalize_protocol,
    parse_packet,
    parse_packet_cspc,
)

CSPC_START_HEX = "aa 55 c9 01 09 00 09 00 98 56 84 7f 02"
CSPC_DATA_HEX = (
    "aa 55 00 19 7d 00 3b 0b 1f 45 "
    "88 87 02 7c 8b 02 84 93 02 84 97 02 80 97 02 74 97 02 70 9f 02 6c 9f 02 "
    "68 a3 02 6c b3 02 6c bb 02 64 bf 02 64 cb 02 6c d3 02 58 d7 02 4c df 02 "
    "4c e7 02 40 f3 02 3c ff 02 48 0f 03 34 13 03 30 23 03 2c 2f 03 24 3b 03 "
    "00 47 03"
)
CSPC_ACK_HEX = "a5 5a 50 07 00 00 00 00 00 00 00 a8"

SAMPLE_HEX = (
    "54 2C 68 08 AB 7E E0 00 E4 DC 00 E2 D9 00 E5 D5 00 E3 D3 00 E4 D0 00 "
    "E9 CD 00 E4 CA 00 E2 C7 00 E9 C5 00 E5 C2 00 E5 C0 00 E5 BE 82 3A 1A 50"
)


def make_packet(start_deg, end_deg, distances=None, confidence=200):
    distances = list(distances or [1000 + index * 10 for index in range(12)])
    frame = bytearray(PACKET_SIZE)
    frame[0] = 0x54
    frame[1] = 0x2C
    frame[2:4] = (3000).to_bytes(2, "little")
    frame[4:6] = int(round(start_deg * 100)).to_bytes(2, "little")
    for index in range(12):
        offset = 6 + index * 3
        frame[offset : offset + 2] = int(distances[index]).to_bytes(2, "little")
        frame[offset + 2] = int(confidence)
    frame[42:44] = int(round(end_deg * 100)).to_bytes(2, "little")
    frame[44:46] = (1234).to_bytes(2, "little")
    frame[46] = crc8(bytes(frame[:46]))
    return bytes(frame)


def test_parse_sample_packet():
    data = bytes.fromhex(SAMPLE_HEX)
    assert len(data) == PACKET_SIZE
    assert crc8(data[:46]) == data[46]
    packet = parse_packet(data)
    assert packet is not None
    assert packet.speed_dps == 0x0868
    assert abs(packet.start_angle_deg - 324.27) < 0.01
    assert abs(packet.end_angle_deg - 334.70) < 0.01
    assert len(packet.points) == 12
    assert abs(packet.points[0].distance_m - 0.224) < 1e-6
    assert packet.points[0].confidence == 0xE4
    assert abs(packet.points[0].angle_deg - 324.27) < 0.01


def test_parse_rejects_bad_crc_and_header():
    data = bytearray.fromhex(SAMPLE_HEX)
    data[-1] ^= 0x01
    assert parse_packet(bytes(data)) is None
    assert parse_packet(b"") is None
    data = bytearray.fromhex(SAMPLE_HEX)
    data[0] = 0x55
    assert parse_packet(bytes(data)) is None


def test_accumulator_wrap_and_binning():
    accumulator = ScanAccumulator(bins=360, min_points=12, range_max_m=12.0)
    assert accumulator.add_packet(parse_packet(make_packet(0, 30))) is None
    assert accumulator.add_packet(parse_packet(make_packet(30, 60))) is None
    assert accumulator.add_packet(parse_packet(make_packet(330, 359))) is None
    scan = accumulator.add_packet(parse_packet(make_packet(0, 30)))
    assert scan is not None
    assert scan.points == 36
    assert len(scan.ranges) == 360
    assert len(scan.intensities) == 360
    assert math.isclose(scan.angle_increment, math.radians(1.0), rel_tol=1e-6)
    # angle=0 在 -180..180 的 bin 180；距离 1.0m，置信度 200。
    assert math.isclose(scan.ranges[180], 1.0, rel_tol=1e-6)
    assert math.isclose(scan.intensities[180], 200.0 / 255.0, rel_tol=1e-6)


def test_accumulator_filters_out_of_range():
    accumulator = ScanAccumulator(
        bins=360, min_points=12, range_min_m=0.10, range_max_m=5.0
    )
    accumulator.add_packet(parse_packet(make_packet(0, 30, [10] * 12)))
    accumulator.add_packet(parse_packet(make_packet(30, 60, [9000] * 12)))
    accumulator.add_packet(parse_packet(make_packet(330, 359, [0] * 12)))
    scan = accumulator.add_packet(parse_packet(make_packet(0, 30, [0] * 12)))
    assert scan is not None
    assert all(math.isinf(value) for value in scan.ranges)


# ---------------------------------------------------------------- COIN-D6 / CSPC
def test_normalize_protocol_aliases():
    assert normalize_protocol("coin_d6") == "cspc"
    assert normalize_protocol("CSPC") == "cspc"
    assert normalize_protocol("ld19") == "ld19"
    assert normalize_protocol("d6") == "ld19"
    assert normalize_protocol("unknown") is None


def test_parse_cspc_start_and_data_packets():
    start = parse_packet_cspc(bytes.fromhex(CSPC_START_HEX))
    assert start is not None
    assert start.speed_dps == 3600  # M=100 -> 10Hz
    assert len(start.points) == 1
    assert abs(start.start_angle_deg - 0.0625) < 1e-6
    assert abs(start.points[0].angle_deg - 0.0625) < 1e-6
    assert abs(start.points[0].distance_m - 0.159) < 1e-6
    assert start.points[0].confidence == 225

    data = parse_packet_cspc(bytes.fromhex(CSPC_DATA_HEX))
    assert data is not None
    assert len(data.points) == 25
    assert abs(data.start_angle_deg - 0.96875) < 1e-6
    assert abs(data.end_angle_deg - 22.453125) < 1e-6
    assert abs(data.points[0].angle_deg - 0.96875) < 1e-6
    assert abs(data.points[0].distance_m - 0.161) < 1e-6
    assert data.points[0].confidence == 226
    assert abs(data.points[-1].angle_deg - 22.453125) < 1e-6
    assert abs(data.points[-1].distance_m - 0.209) < 1e-6

    assert parse_packet_cspc(b"") is None
    bad = bytearray.fromhex(CSPC_DATA_HEX)
    bad[0] = 0x00
    assert parse_packet_cspc(bytes(bad)) is None
    bad_lsn = bytearray.fromhex(CSPC_START_HEX)
    bad_lsn[3] = 0
    assert parse_packet_cspc(bytes(bad_lsn)) is None


def test_cspc_stream_parser_handles_ack_fragmentation_and_resync():
    parser = LidarStreamParser("coin_d6")
    stream = (
        bytes.fromhex(CSPC_ACK_HEX)
        + bytes.fromhex(CSPC_START_HEX)
        + bytes.fromhex(CSPC_DATA_HEX)
    )
    packets = []
    for offset in range(0, len(stream), 7):
        packets.extend(parser.feed(stream[offset : offset + 7]))
    assert len(packets) == 2
    assert abs(packets[0].start_angle_deg - 0.0625) < 1e-6
    assert abs(packets[1].start_angle_deg - 0.96875) < 1e-6
    assert parser.header_errors == 0

    # 坏 LSN 帧后应能重新同步到下一帧。
    bad = b"\xaa\x55\x00\x00"
    packets = parser.feed(bad + bytes.fromhex(CSPC_START_HEX))
    assert parser.header_errors >= 1
    assert len(packets) == 1
    assert abs(packets[0].start_angle_deg - 0.0625) < 1e-6


def test_accumulator_reverse_angle_for_clockwise_coin_d6():
    def packet(points) -> LidarPacket:
        return LidarPacket(
            speed_dps=3600,
            start_angle_deg=0.0,
            end_angle_deg=0.0,
            timestamp_ms=0,
            points=points,
        )

    scan_packet = packet(
        [
            LidarPoint(angle_deg=90.0, distance_m=1.0, confidence=200),
            LidarPoint(angle_deg=270.0, distance_m=2.0, confidence=200),
        ]
    )
    wrap_packet = packet(
        [LidarPoint(angle_deg=0.0, distance_m=3.0, confidence=200)]
    )

    forward = ScanAccumulator(bins=360, min_points=1, reverse_angle=False)
    forward.add_packet(scan_packet)
    scan = forward.add_packet(wrap_packet)
    assert scan is not None
    assert math.isclose(scan.ranges[270], 1.0, rel_tol=1e-6)
    assert math.isclose(scan.ranges[90], 2.0, rel_tol=1e-6)

    # COIN-D6 原始角度顺时针：90° 是右侧，镜像后应落在 ROS -90°（bin 90）。
    reverse = ScanAccumulator(bins=360, min_points=1, reverse_angle=True)
    reverse.add_packet(scan_packet)
    scan = reverse.add_packet(wrap_packet)
    assert scan is not None
    assert math.isclose(scan.ranges[90], 1.0, rel_tol=1e-6)
    assert math.isclose(scan.ranges[270], 2.0, rel_tol=1e-6)


def test_d6_connector_right_maps_to_90_degree_offset():
    """D6 的 0° 指向单个安装耳（与接线口相反）。

    接线口在车右侧 => 单个安装耳/0° 指向车左侧（逆时针 +90°）。
    reverse_angle=True 后 scan = angle_offset - raw，因此 offset=90°：
      raw=90°（车头方向）-> ROS 0°（bin 180）
      raw=180°（车右侧）-> ROS -90°（bin 90）
    """
    def packet(angle: float, distance: float) -> LidarPacket:
        return LidarPacket(
            speed_dps=3600,
            start_angle_deg=angle,
            end_angle_deg=angle,
            timestamp_ms=0,
            points=[
                LidarPoint(
                    angle_deg=angle,
                    distance_m=distance,
                    confidence=200,
                )
            ],
        )

    acc = ScanAccumulator(
        bins=360,
        min_points=1,
        reverse_angle=True,
        angle_offset_deg=90.0,
    )
    acc.add_packet(packet(0.0, 3.0))
    acc.add_packet(packet(90.0, 1.0))
    acc.add_packet(packet(180.0, 2.0))
    acc.add_packet(packet(270.0, 4.0))
    # 270° -> 5° 角度回绕，触发上一圈 finalize。
    scan = acc.add_packet(packet(5.0, 5.0))
    assert scan is not None
    assert math.isclose(scan.ranges[180], 1.0, rel_tol=1e-6)  # raw 90° -> 车头 0°
    assert math.isclose(scan.ranges[90], 2.0, rel_tol=1e-6)   # raw 180° -> 车右侧 -90°
    assert math.isclose(scan.ranges[270], 3.0, rel_tol=1e-6)  # raw 0° -> 车左侧 +90°
    assert math.isclose(scan.ranges[0], 4.0, rel_tol=1e-6)    # raw 270° -> 车尾 180°


def test_accumulator_angle_offset_aligns_mount_yaw():
    packet = LidarPacket(
        speed_dps=3600,
        start_angle_deg=0.0,
        end_angle_deg=0.0,
        timestamp_ms=0,
        points=[LidarPoint(angle_deg=0.0, distance_m=1.0, confidence=200)],
    )
    wrap = LidarPacket(
        speed_dps=3600,
        start_angle_deg=270.0,
        end_angle_deg=270.0,
        timestamp_ms=0,
        points=[LidarPoint(angle_deg=270.0, distance_m=2.0, confidence=200)],
    )
    # 原始 0° 叠加 180° 安装补偿后应落在 ROS 180°（bin 0）。
    acc = ScanAccumulator(
        bins=360,
        min_points=1,
        reverse_angle=False,
        angle_offset_deg=180.0,
    )
    acc.add_packet(packet)
    acc.add_packet(wrap)
    scan = acc.add_packet(packet)
    assert scan is not None
    assert math.isclose(scan.ranges[0], 1.0, rel_tol=1e-6)
