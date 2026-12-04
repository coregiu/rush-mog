#!/usr/bin/env python3
"""PTY 版 Body Control 仿真：把 STM32 ASCII 协议映射到 /tmp 伪串口。

用法::

    ros2 run edge_server body_sim --link /tmp/rush-mog-body
    # 或
    python3 -m edge_server.sim.body_sim --link /tmp/rush-mog-body

另一个终端把 edge_server 的 ``base.port`` 指到 ``/tmp/rush-mog-body``，即可
像真车一样通过网页/ROS 控制，并收到 ``$B,...`` 编码器遥测。
"""

from __future__ import annotations

import argparse
import errno
import os
import pty
import select
import signal
import sys
import time
import tty
from typing import Optional

from ..core.odometry import MecanumGeometry
from .body import BodySim, BodySimConfig


def _build_model(options) -> BodySim:
    geometry = MecanumGeometry(
        wheel_radius=float(options.wheel_radius),
        wheelbase_x=float(options.wheelbase),
        track_y=float(options.track),
        encoder_cpr=float(options.encoder_cpr),
        sign_fl=float(options.sign_fl),
        sign_fr=float(options.sign_fr),
        sign_rl=float(options.sign_rl),
        sign_rr=float(options.sign_rr),
    )
    cfg = BodySimConfig(
        geometry=geometry,
        max_linear=float(options.max_linear),
        max_angular=float(options.max_angular),
        inertia_sec=float(options.inertia),
        cliff_x=options.cliff_x,
        cliff_mask=options.cliff_mask,
    )
    return BodySim(cfg)


def _cleanup_link(link: str) -> None:
    try:
        if os.path.islink(link) or os.path.exists(link):
            os.unlink(link)
    except OSError:
        pass


def run(link: str, options) -> int:
    model = _build_model(options)
    master_fd, slave_fd = pty.openpty()
    try:
        tty.setraw(slave_fd)
    except Exception:
        pass
    slave_name = os.ttyname(slave_fd)
    _cleanup_link(link)
    parent = os.path.dirname(os.path.abspath(link))
    if parent:
        os.makedirs(parent, exist_ok=True)
    os.symlink(slave_name, link)
    os.set_blocking(master_fd, False)

    stdin_buffer = b""
    stop = False

    def _signal_handler(signum, frame):  # noqa: ARG001
        nonlocal stop
        stop = True

    signal.signal(signal.SIGINT, _signal_handler)
    signal.signal(signal.SIGTERM, _signal_handler)

    print(
        f"body_sim ready link={link} slave={slave_name} "
        f"rate={options.rate:g}Hz max_linear={options.max_linear:g}m/s",
        flush=True,
    )
    period = 1.0 / max(1.0, float(options.rate))
    last = time.monotonic()
    next_tick = last
    last_print = last
    try:
        while not stop:
            now = time.monotonic()
            timeout = max(0.0, next_tick - now)
            try:
                readable, _, _ = select.select([master_fd], [], [], timeout)
            except InterruptedError:
                continue
            if readable:
                try:
                    chunk = os.read(master_fd, 4096)
                except BlockingIOError:
                    chunk = b""
                except OSError as exc:
                    if exc.errno == errno.EIO:
                        # 对端关闭：继续保留 pty，等待下一次连接/重连。
                        chunk = b""
                    else:
                        raise
                if chunk:
                    stdin_buffer += chunk
                    while b"\n" in stdin_buffer or b"\r" in stdin_buffer:
                        indexes = [
                            index
                            for index in (
                                stdin_buffer.find(b"\n"),
                                stdin_buffer.find(b"\r"),
                            )
                            if index >= 0
                        ]
                        cut = min(indexes)
                        raw, stdin_buffer = (
                            stdin_buffer[:cut],
                            stdin_buffer[cut + 1 :],
                        )
                        line = raw.decode("ascii", "replace").strip()
                        if line:
                            changed = model.apply_line(line)
                            if options.verbose:
                                print(
                                    f"CMD {line!r} -> {model.last_event} "
                                    f"({'ok' if changed else 'ignored'})",
                                    flush=True,
                                )
            now = time.monotonic()
            dt = now - last
            last = now
            model.step(dt)
            if now >= next_tick:
                next_tick = now + period
                try:
                    os.write(master_fd, model.telemetry_line().encode("ascii"))
                except (BlockingIOError, OSError):
                    pass
            if options.verbose and now - last_print >= 1.0:
                last_print = now
                snap = model.snapshot()
                print(
                    f"SIM pose=({snap['x']:.2f},{snap['y']:.2f},"
                    f"{snap['yaw']:.2f}) v=({snap['vx']:.2f},{snap['vy']:.2f},"
                    f"{snap['wz']:.2f}) pwm={snap['pwm']} "
                    f"wheels={snap['wheel_mm_s']} dist={snap['distance_mm']}mm",
                    flush=True,
                )
    finally:
        try:
            os.close(master_fd)
        except OSError:
            pass
        try:
            os.close(slave_fd)
        except OSError:
            pass
        _cleanup_link(link)
        print("body_sim stopped", flush=True)
    return 0


def main(argv: Optional[list] = None) -> int:
    parser = argparse.ArgumentParser(description="Body Control PTY simulator")
    parser.add_argument("--link", default="/tmp/rush-mog-body")
    parser.add_argument("--rate", type=float, default=20.0)
    parser.add_argument("--max-linear", type=float, default=0.35)
    parser.add_argument("--max-angular", type=float, default=1.0)
    parser.add_argument("--inertia", type=float, default=0.25)
    parser.add_argument("--wheel-radius", type=float, default=0.0625)
    parser.add_argument("--wheelbase", type=float, default=0.20)
    parser.add_argument("--track", type=float, default=0.18)
    parser.add_argument("--encoder-cpr", type=float, default=1320.0)
    parser.add_argument("--sign-fl", type=float, default=-1.0)
    parser.add_argument("--sign-fr", type=float, default=1.0)
    parser.add_argument("--sign-rl", type=float, default=-1.0)
    parser.add_argument("--sign-rr", type=float, default=1.0)
    parser.add_argument("--cliff-x", type=float, default=None)
    parser.add_argument("--cliff-mask", type=int, default=None)
    parser.add_argument("--verbose", "-v", action="store_true")
    options = parser.parse_args(argv)
    return run(options.link, options)


if __name__ == "__main__":
    sys.exit(main())
