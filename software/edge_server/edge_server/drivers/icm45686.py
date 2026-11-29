"""ICM-45686 6 轴 IMU 寄存器级驱动（I2C，轮询）。

ICM-45686 只包含 3 轴陀螺 + 3 轴加速度，**没有磁力计**；本驱动不访问
AK09916。寄存器与 ICM-20948 完全不同：

- WHO_AM_I：0x72，ICM-45686 固定 0xE9；
- 数据：加速度 0x00..0x05，陀螺 0x06..0x0B，温度 0x0C/0x0D；
- 配置：PWR_MGMT0=0x10，ACCEL_CONFIG0=0x1B，GYRO_CONFIG0=0x1C。

输出单位：加速度 m/s^2，角速度 rad/s，温度 degC。
"""

from __future__ import annotations

import math
import time
from dataclasses import dataclass
from typing import Optional, Tuple

# ---------------------------------------------------------------- register map
REG_WHO_AM_I = 0x72
REG_MISC2 = 0x7F
REG_PWR_MGMT0 = 0x10
REG_ACCEL_CONFIG0 = 0x1B
REG_GYRO_CONFIG0 = 0x1C

REG_TEMP_DATA = 0x0C
REG_ACCEL_DATA_X1 = 0x00  # 0x00..0x05 accel x/y/z
REG_GYRO_DATA_X1 = 0x06   # 0x06..0x0B gyro x/y/z

WHO_AM_I_VALUE = 0xE9

# FS 枚举值（ICM-45686）与灵敏度
ACCEL_FS = {0: 32.0, 1: 16.0, 2: 8.0, 3: 4.0, 4: 2.0}  # g
ACCEL_LSB_PER_G = {
    0: 1024.0,
    1: 2048.0,
    2: 4096.0,
    3: 8192.0,
    4: 16384.0,
}
GYRO_FS = {
    0: 4000.0,
    1: 2000.0,
    2: 1000.0,
    3: 500.0,
    4: 250.0,
    5: 125.0,
    6: 62.5,
    7: 31.25,
    8: 15.625,
}  # dps
GYRO_LSB_PER_DPS = {
    0: 8.192,
    1: 16.384,
    2: 32.768,
    3: 65.536,
    4: 131.072,
    5: 262.144,
    6: 524.288,
    7: 1048.576,
    8: 2097.152,
}

# ODR：100Hz 在 45686 上是编码 9（100Hz low-noise）
ODR_CODE = {
    6400.0: 3,
    3200.0: 4,
    1600.0: 5,
    800.0: 6,
    400.0: 7,
    200.0: 8,
    100.0: 9,
    50.0: 10,
    25.0: 11,
    12.5: 12,
    6.25: 13,
    3.125: 14,
    1.5625: 15,
}

GRAVITY = 9.80665
DEG_TO_RAD = math.pi / 180.0


@dataclass
class ImuReading:
    accel: Tuple[float, float, float] = (0.0, 0.0, 0.0)  # m/s^2
    gyro: Tuple[float, float, float] = (0.0, 0.0, 0.0)  # rad/s
    temp_c: float = 0.0
    timestamp: float = 0.0


@dataclass
class Calibration:
    accel_bias: Tuple[float, float, float] = (0.0, 0.0, 0.0)
    gyro_bias: Tuple[float, float, float] = (0.0, 0.0, 0.0)

    @classmethod
    def from_config(cls, cfg: Optional[dict]) -> "Calibration":
        cfg = cfg or {}

        def vec(key, default):
            value = cfg.get(key, default)
            if not isinstance(value, (list, tuple)) or len(value) != 3:
                return tuple(default)
            return tuple(float(v) for v in value)

        return cls(
            accel_bias=vec("accel_bias", (0.0, 0.0, 0.0)),
            gyro_bias=vec("gyro_bias", (0.0, 0.0, 0.0)),
        )


class ICM45686:
    def __init__(
        self,
        bus,
        address: int = 0x68,
        accel_fs: int = 3,       # ±4g
        gyro_fs: int = 2,        # ±1000dps
        sample_rate_hz: float = 100.0,
        calibration: Optional[Calibration] = None,
    ):
        self.bus = bus
        self.address = int(address)
        self.accel_fs = int(accel_fs) if int(accel_fs) in ACCEL_FS else 3
        self.gyro_fs = int(gyro_fs) if int(gyro_fs) in GYRO_FS else 2
        self.sample_rate_hz = max(1.0, float(sample_rate_hz))
        self.calibration = calibration or Calibration()
        self._odr = self._odr_code(self.sample_rate_hz)

    @staticmethod
    def _odr_code(rate_hz: float) -> int:
        best = min(ODR_CODE, key=lambda hz: abs(hz - rate_hz))
        return ODR_CODE[best]

    # -------------------------------------------------------------- low level
    def _write(self, reg: int, value: int):
        self.bus.write_byte_data(self.address, int(reg), int(value) & 0xFF)

    def _read_u8(self, reg: int) -> int:
        return int(self.bus.read_byte_data(self.address, int(reg)))

    def _read_block(self, reg: int, length: int) -> bytes:
        return bytes(bytearray(self.bus.read_i2c_block_data(self.address, int(reg), int(length))))

    # ------------------------------------------------------------------- setup
    def begin(self) -> bool:
        who = self._read_u8(REG_WHO_AM_I)
        if who != WHO_AM_I_VALUE:
            raise RuntimeError(
                f"ICM-45686 WHO_AM_I=0x{who:02X}, expected 0x{WHO_AM_I_VALUE:02X}"
            )
        # 软复位，等待内部寄存器恢复
        self._write(REG_MISC2, 0x02)
        time.sleep(0.02)
        if self._read_u8(REG_WHO_AM_I) != WHO_AM_I_VALUE:
            raise RuntimeError("ICM-45686 reset did not return expected WHO_AM_I")
        # 陀螺 + 加速度低噪声模式
        self._write(REG_PWR_MGMT0, 0x0F)
        # FS[6:4] + ODR[3:0]
        self._write(REG_GYRO_CONFIG0, (self.gyro_fs << 4) | self._odr)
        self._write(REG_ACCEL_CONFIG0, (self.accel_fs << 4) | self._odr)
        time.sleep(0.05)
        return True

    # -------------------------------------------------------------------- read
    def read_sample(self) -> ImuReading:
        data = self._read_block(REG_ACCEL_DATA_X1, 12)
        ax, ay, az = _s16(data[0], data[1]), _s16(data[2], data[3]), _s16(data[4], data[5])
        gx, gy, gz = _s16(data[6], data[7]), _s16(data[8], data[9]), _s16(data[10], data[11])
        temp = _s16(*self._read_block(REG_TEMP_DATA, 2))

        accel_lsb = ACCEL_LSB_PER_G[self.accel_fs]
        gyro_lsb = GYRO_LSB_PER_DPS[self.gyro_fs]
        bias = self.calibration
        accel = (
            ax / accel_lsb * GRAVITY - bias.accel_bias[0],
            ay / accel_lsb * GRAVITY - bias.accel_bias[1],
            az / accel_lsb * GRAVITY - bias.accel_bias[2],
        )
        gyro = (
            gx / gyro_lsb * DEG_TO_RAD - bias.gyro_bias[0],
            gy / gyro_lsb * DEG_TO_RAD - bias.gyro_bias[1],
            gz / gyro_lsb * DEG_TO_RAD - bias.gyro_bias[2],
        )
        return ImuReading(
            accel=accel,
            gyro=gyro,
            temp_c=temp / 128.0 + 25.0,
            timestamp=time.monotonic(),
        )

    def close(self):
        try:
            self.bus.close()
        except Exception:  # noqa: BLE001
            pass


def _s16(low: int, high: int) -> int:
    """ICM-45686 数据寄存器为 little-endian。"""
    value = int(low) | (int(high) << 8)
    return value - 65536 if value & 0x8000 else value
