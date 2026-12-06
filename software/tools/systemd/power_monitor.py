#!/usr/bin/env python3
"""RUSH-MOG 电源/欠压记录器。

为什么需要
----------
`vcgencmd get_throttled` 的历史欠压位（bit16）只活在**当前这次启动**里：Pi 一
掉电复位，`/api/power` 立刻回到 `ok`，上一次到底是不是被电机浪涌拖垮的，事后
完全查不到。2026-12-06 的实车故障就是这样——dashboard 打不开，SSH 进去只看到
"uptime 10 分钟"，没有任何"刚刚欠压过"的证据。

这个进程做的事
--------------
每 `POWER_MONITOR_INTERVAL`（默认 5 s）读一次：

- `vcgencmd get_throttled`：欠压/降频/温度限制位；
- `/sys/class/hwmon/*/in0_lcrit_alarm`：`rpi_volt` 当前低压告警；
- `vcgencmd measure_temp`：SoC 温度。

然后：

1. **状态文件** `/var/lib/edge_server/power_state.json`：每次采样原子写入。
   文件里的 `updated_at` 就是"最后活着的时刻"，时间戳明显早于 journal 最后
   一条，基本可以判定是掉电而不是软件崩溃。
2. **事件日志** `/var/log/edge_server/power.log`：只在状态变化时追加一行，另
   外每次启动写一条 `boot` 事件，并把**上一次运行最后的状态**一起写进去——
   这样复位之后的第一次启动就能看到"上次是不是欠压、最后心跳是什么时候"。
3. 日志超过 2 MB 自动切到 `power.log.1`，只留一份，不会撑爆 SD 卡。

依赖：只有 python3 标准库 + `vcgencmd`（`ubuntu` 用户在 `video` 组即可读）。
"""

from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import sys
import time
from datetime import datetime
from typing import Any, Dict, Optional

INTERVAL = float(os.environ.get("POWER_MONITOR_INTERVAL", "5"))
LOG_PATH = os.environ.get("POWER_MONITOR_LOG", "/var/log/edge_server/power.log")
STATE_PATH = os.environ.get(
    "POWER_MONITOR_STATE", "/var/lib/edge_server/power_state.json"
)
MAX_LOG_BYTES = 2 * 1024 * 1024

# vcgencmd get_throttled 位定义（与 edge_server/core/power.py 保持一致）
UV_NOW = 1 << 0
FREQ_CAPPED_NOW = 1 << 1
THROTTLED_NOW = 1 << 2
SOFT_TEMP_LIMIT_NOW = 1 << 3
UV_OCCURRED = 1 << 16
FREQ_CAPPED_OCCURRED = 1 << 17
THROTTLED_OCCURRED = 1 << 18
SOFT_TEMP_LIMIT_OCCURRED = 1 << 19

_THROTTLED_RE = re.compile(r"throttled=(0x[0-9a-fA-F]+)")
_TEMP_RE = re.compile(r"temp=([0-9.]+)")

_stop = False


def _handle_signal(signum, _frame):  # noqa: ANN001
    global _stop
    _stop = True
    print(f"power_monitor: signal {signum}, exiting", file=sys.stderr)


def _run(cmd: list) -> str:
    try:
        out = subprocess.run(
            cmd, capture_output=True, text=True, timeout=5, check=False
        )
        return out.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def read_mask() -> Optional[int]:
    text = _run(["vcgencmd", "get_throttled"])
    match = _THROTTLED_RE.search(text)
    if not match:
        return None
    try:
        return int(match.group(1), 16)
    except ValueError:
        return None


def read_alarm() -> Optional[int]:
    """/sys/class/hwmon/*/in0_lcrit_alarm：1 = 当前低压。"""
    import glob

    for path in glob.glob("/sys/class/hwmon/hwmon*/in0_lcrit_alarm"):
        try:
            with open(path, "r", encoding="ascii") as handle:
                return int(handle.read().strip() or 0)
        except (OSError, ValueError):
            continue
    return None


def read_temp() -> Optional[float]:
    text = _run(["vcgencmd", "measure_temp"])
    match = _TEMP_RE.search(text)
    if not match:
        return None
    try:
        return float(match.group(1))
    except ValueError:
        return None


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def boot_id() -> str:
    try:
        with open("/proc/sys/kernel/random/boot_id", "r", encoding="ascii") as handle:
            return handle.read().strip()
    except OSError:
        return ""


def uptime_sec() -> float:
    try:
        with open("/proc/uptime", "r", encoding="ascii") as handle:
            return float(handle.read().split()[0])
    except (OSError, ValueError):
        return 0.0


def rotate_if_needed() -> None:
    try:
        if os.path.getsize(LOG_PATH) < MAX_LOG_BYTES:
            return
        backup = LOG_PATH + ".1"
        if os.path.exists(backup):
            os.remove(backup)
        os.replace(LOG_PATH, backup)
    except OSError:
        pass


def append_log(line: str) -> None:
    rotate_if_needed()
    try:
        with open(LOG_PATH, "a", encoding="utf-8") as handle:
            handle.write(line.rstrip("\n") + "\n")
    except OSError as exc:
        print(f"power_monitor: cannot write {LOG_PATH}: {exc}", file=sys.stderr)


def load_state() -> Optional[Dict[str, Any]]:
    try:
        with open(STATE_PATH, "r", encoding="utf-8") as handle:
            data = json.load(handle)
            return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def write_state(payload: Dict[str, Any]) -> None:
    tmp = STATE_PATH + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=1)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, STATE_PATH)
    except OSError as exc:
        print(f"power_monitor: cannot write {STATE_PATH}: {exc}", file=sys.stderr)


def describe(mask: int) -> str:
    flags = []
    if mask & UV_NOW:
        flags.append("undervoltage")
    if mask & FREQ_CAPPED_NOW:
        flags.append("freq-capped")
    if mask & THROTTLED_NOW:
        flags.append("throttled")
    if mask & SOFT_TEMP_LIMIT_NOW:
        flags.append("soft-temp-limit")
    if mask & UV_OCCURRED:
        flags.append("uv-occurred")
    if mask & THROTTLED_OCCURRED:
        flags.append("throttled-occurred")
    return ",".join(flags) if flags else "ok"


def main() -> int:
    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    previous = load_state()
    this_boot = boot_id()

    # 上一次运行的最后状态：复位后第一次启动时，这是唯一能看到的"案发现场"
    if previous:
        append_log(
            "{ts} boot previous_updated_at={prev} previous_mask={mask} "
            "previous_undervoltage={uv}".format(
                ts=now_iso(),
                prev=previous.get("updated_at", "?"),
                mask=previous.get("throttled_raw", "?"),
                uv=previous.get("undervoltage_occurred", "?"),
            )
        )
    else:
        append_log(f"{now_iso()} boot first_run (no previous state)")

    last_mask: Optional[int] = None
    last_alarm: Optional[int] = None
    uv_count = int((previous or {}).get("undervoltage_events", 0) or 0)
    last_uv_at = (previous or {}).get("last_undervoltage_at", "") or ""

    while not _stop:
        mask = read_mask()
        alarm = read_alarm()
        temp = read_temp()

        if mask is not None and mask != last_mask:
            append_log(
                f"{now_iso()} mask {('0x%x' % mask)} ({describe(mask)}) alarm={alarm}"
            )
            if mask & UV_NOW and not ((last_mask or 0) & UV_NOW):
                uv_count += 1
                last_uv_at = now_iso()
            last_mask = mask
        if alarm is not None and alarm != last_alarm:
            append_log(f"{now_iso()} lcrit_alarm {alarm}")
            last_alarm = alarm

        state = {
            "updated_at": now_iso(),
            "boot_id": this_boot,
            "uptime_sec": round(uptime_sec(), 1),
            "throttled_raw": f"0x{mask:x}" if mask is not None else "",
            "mask": mask,
            "undervoltage": bool(mask is not None and mask & UV_NOW)
            or alarm == 1,
            "undervoltage_occurred": bool(mask is not None and mask & UV_OCCURRED),
            "throttled_occurred": bool(mask is not None and mask & THROTTLED_OCCURRED),
            "lcrit_alarm": alarm,
            "temperature_c": temp,
            "undervoltage_events": uv_count,
            "last_undervoltage_at": last_uv_at,
        }
        write_state(state)

        # 可被 SIGTERM 立刻打断的 sleep
        deadline = time.monotonic() + INTERVAL
        while not _stop and time.monotonic() < deadline:
            time.sleep(min(0.5, deadline - time.monotonic()))

    append_log(f"{now_iso()} exit (SIGTERM)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
