#!/usr/bin/env python3
"""对已启动的 sim_stack 做 HTTP 级冒烟检查（不需要 ROS CLI）。

用法::

    # 终端 1
    ros2 launch edge_server sim_stack.launch.py

    # 终端 2
    python3 tests/sim_http_check.py
    # 或指定地址
    python3 tests/sim_http_check.py --base http://127.0.0.1:8081

覆盖：/api/body 遥测、MJPEG、找物、跟随/取消、取物降级。
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.request


def _get(url: str, timeout: float = 3.0) -> bytes:
    with urllib.request.urlopen(url, timeout=timeout) as response:
        return response.read()


def get_json(url: str) -> dict:
    return json.loads(_get(url).decode("utf-8"))


def post_json(url: str, payload: dict) -> dict:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=5.0) as response:
        return json.loads(response.read().decode("utf-8"))


def scenario(base: str) -> dict:
    payload = get_json(f"{base}/api/scenario")
    return dict(payload.get("scenario") or {})


def wait_state(base: str, states, timeout: float = 20.0) -> dict:
    deadline = time.monotonic() + timeout
    last = {}
    while time.monotonic() < deadline:
        try:
            last = scenario(base)
        except Exception:  # noqa: BLE001
            time.sleep(0.3)
            continue
        if str(last.get("state") or "") in states:
            return last
        time.sleep(0.3)
    return last


def main(argv=None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", default="http://127.0.0.1:8081")
    parser.add_argument(
        "--stream", default="http://127.0.0.1:8082/stream", help="MJPEG 地址"
    )
    parser.add_argument("--timeout", type=float, default=25.0)
    options = parser.parse_args(argv)
    base = options.base.rstrip("/")
    results = []

    def check(name, ok, detail=""):
        results.append((name, bool(ok)))
        suffix = f" ({detail})" if detail else ""
        print(f"CHECK {name}: {'PASS' if ok else 'FAIL'}{suffix}", flush=True)

    # 1) Edge 在线 + 串口遥测有效
    try:
        status = get_json(f"{base}/status")
        check("edge http", bool(status.get("ok", True)))
    except Exception as exc:  # noqa: BLE001
        check("edge http", False, str(exc))
        print("RESULT: 0/1 passed", flush=True)
        return 1
    body = get_json(f"{base}/api/body")
    telemetry = body.get("body") or {}
    check("body telemetry", bool(telemetry.get("valid")), str(telemetry.get("seq")))

    # 2) 场景节点在线
    scenario_state = scenario(base)
    check("scenario online", bool(get_json(f"{base}/api/scenario").get("scenario_online")))

    # 3) MJPEG 有帧
    try:
        with urllib.request.urlopen(options.stream, timeout=5.0) as response:
            code = response.status
            chunk = response.read(2048)
        check("camera stream", len(chunk) > 0 and code == 200)
    except Exception as exc:  # noqa: BLE001
        check("camera stream", False, str(exc))

    # 4) 找物
    post_json(f"{base}/api/scenario/execute", {"text": "帮我找一下杯子", "source": "text"})
    found = wait_state(base, {"succeeded"}, options.timeout)
    check("find cup", found.get("state") == "succeeded", str(found.get("detail")))

    # 5) 取物：机械臂未接入应诚实失败（先做，避免跟随后贴障碍触发安全停车）
    post_json(f"{base}/api/scenario/execute", {"text": "给我拿一下杯子", "source": "text"})
    fetched = wait_state(base, {"failed"}, options.timeout)
    check(
        "fetch degraded",
        fetched.get("state") == "failed"
        and "arm.pick unavailable" in str(fetched.get("detail")),
        str(fetched.get("detail")),
    )

    # 6) 跟随 -> 取消
    post_json(f"{base}/api/scenario/execute", {"text": "跟着我", "source": "text"})
    following = wait_state(base, {"following"}, options.timeout)
    check("follow", following.get("state") == "following", str(following.get("detail")))
    post_json(f"{base}/api/scenario/execute", {"text": "别跟了", "source": "text"})
    canceled = wait_state(base, {"canceled"}, 8.0)
    check("cancel follow", canceled.get("state") == "canceled")

    passed = sum(1 for _, ok in results if ok)
    print(f"RESULT: {passed}/{len(results)} passed", flush=True)
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
