#!/usr/bin/env python3
"""场景编排无硬件联调检查（找物 / 跟随 / 急停 / 取物降级 / mission 转交）。

它在一个进程里同时启动：

- ``ScenarioNode``（真实 L3 节点，使用 ``edge_server/config/robot.yaml``）；
- 假 ``SearchObject`` / ``NavigateTo`` Action server（L2 替身）；
- 假 ``/center/pose``、``/center/target_detections``、``/center/safety_state`` 发布器。

因此不需要真车、相机、雷达或 Nav2。注意不要与正在运行的完整栈同时启动
（节点名/话题会冲突）；联调时可设置独立的 ``ROS_DOMAIN_ID``。

用法::

    cd software/edge_server
    source /opt/ros/humble/setup.bash
    source <ros2_ws>/install/setup.bash      # 需要 custom_msgs
    PYTHONPATH=.:$PYTHONPATH python3 tests/scenario_chain_check.py

    # 指定配置
    PYTHONPATH=.:$PYTHONPATH python3 tests/scenario_chain_check.py \
        --config edge_server/config/config.yaml
"""

import argparse
import json
import threading
import time

import rclpy
from geometry_msgs.msg import PoseWithCovarianceStamped
from rclpy.action import ActionServer, CancelResponse, GoalResponse
from rclpy.callback_groups import ReentrantCallbackGroup
from rclpy.executors import MultiThreadedExecutor
from rclpy.node import Node
from std_msgs.msg import String

from custom_msgs.action import NavigateTo, SearchObject
from custom_msgs.msg import SafetyState, TargetDetection, TargetList
from edge_server.core.pose_utils import Pose2D, make_pose_stamped, quaternion_from_yaw
from ros_nodes.scenario_node import ScenarioNode


class FakeSkills(Node):
    """L2 能力替身：搜索立即成功、导航立即成功、传感器周期发布。"""

    def __init__(self, person_visible: bool = False):
        super().__init__("scenario_chain_fake_skills")
        self.cb_group = ReentrantCallbackGroup()
        self.says = []
        self.nav_goals = []
        self.search_goals = []
        self.person_visible = person_visible
        self.emergency = False

        self.create_subscription(String, "/body/say", self.on_say, 10)
        self.pub_cmd = self.create_publisher(String, "/edge/scenario_command", 10)
        self.pub_pose = self.create_publisher(
            PoseWithCovarianceStamped, "/center/pose", 10
        )
        self.pub_targets = self.create_publisher(
            TargetList, "/center/target_detections", 10
        )
        self.pub_safety = self.create_publisher(
            SafetyState, "/center/safety_state", 10
        )
        self.search_server = ActionServer(
            self,
            SearchObject,
            "/center/search_object",
            execute_callback=self.execute_search,
            goal_callback=lambda goal: GoalResponse.ACCEPT,
            cancel_callback=lambda goal: CancelResponse.ACCEPT,
            callback_group=self.cb_group,
        )
        self.nav_server = ActionServer(
            self,
            NavigateTo,
            "/center/navigate_to",
            execute_callback=self.execute_nav,
            goal_callback=lambda goal: GoalResponse.ACCEPT,
            cancel_callback=lambda goal: CancelResponse.ACCEPT,
            callback_group=self.cb_group,
        )
        self.create_timer(0.2, self.publish_pose)
        self.create_timer(0.2, self.publish_targets)
        self.create_timer(0.2, self.publish_safety)

    # ------------------------------------------------------------- callbacks
    def on_say(self, msg):
        text = str(msg.data or "")
        self.says.append(text)
        print(f"SAY: {text}", flush=True)

    def publish_pose(self):
        msg = PoseWithCovarianceStamped()
        msg.header.frame_id = "map"
        msg.header.stamp = self.get_clock().now().to_msg()
        msg.pose.pose.position.x = 0.0
        msg.pose.pose.position.y = 0.0
        qx, qy, qz, qw = quaternion_from_yaw(0.0)
        msg.pose.pose.orientation.x = qx
        msg.pose.pose.orientation.y = qy
        msg.pose.pose.orientation.z = qz
        msg.pose.pose.orientation.w = qw
        self.pub_pose.publish(msg)

    def publish_targets(self):
        if not self.person_visible:
            return
        msg = TargetList()
        msg.header.frame_id = "map"
        msg.header.stamp = self.get_clock().now().to_msg()
        det = TargetDetection()
        det.header = msg.header
        det.label = "person"
        det.track_id = "trk_1"
        det.confidence = 0.9
        det.position.x = 2.0
        det.position.y = 0.0
        det.position_frame = "map"
        msg.detections.append(det)
        self.pub_targets.publish(msg)

    def publish_safety(self):
        msg = SafetyState()
        msg.emergency_stop = bool(self.emergency)
        msg.data_ok = True
        msg.localization_ok = True
        msg.battery_ok = True
        self.pub_safety.publish(msg)

    def execute_search(self, goal_handle):
        label = str(goal_handle.request.target_label or "")
        self.search_goals.append(label)
        print(f"SEARCH GOAL: {label}", flush=True)
        time.sleep(0.2)
        feedback = SearchObject.Feedback()
        feedback.state = "confirming"
        feedback.target_label = label
        feedback.detail = "candidate"
        goal_handle.publish_feedback(feedback)
        time.sleep(0.2)
        result = SearchObject.Result()
        result.found = True
        result.info = "found"
        result.confidence = 0.9
        stamp = self.get_clock().now().to_msg()
        result.target_pose = make_pose_stamped(
            "map", Pose2D(2.0, 0.0, 0.0, "map"), stamp
        )
        result.approach_pose = make_pose_stamped(
            "map", Pose2D(1.4, 0.0, 0.0, "map"), stamp
        )
        goal_handle.succeed()
        return result

    def execute_nav(self, goal_handle):
        self.nav_goals.append(str(goal_handle.request.goal_id or ""))
        print(f"NAV GOAL: {self.nav_goals[-1]}", flush=True)
        time.sleep(0.2)
        result = NavigateTo.Result()
        result.success = True
        result.info = "reached"
        goal_handle.succeed()
        return result

    # --------------------------------------------------------------- helpers
    def send(self, text: str):
        payload = {
            "text": text,
            "source": "text",
            "request_id": f"check_{int(time.time() * 1000)}",
        }
        self.pub_cmd.publish(String(data=json.dumps(payload, ensure_ascii=False)))
        print(f"CMD: {text}", flush=True)


def wait_for(predicate, timeout: float = 8.0) -> bool:
    deadline = time.monotonic() + float(timeout)
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.05)
    return False


def main(args=None):
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--config",
        default="edge_server/config/robot.yaml",
        help="scenario_node 使用的 YAML 配置",
    )
    parser.add_argument("--timeout", type=float, default=10.0)
    options, ros_args = parser.parse_known_args(args)

    rclpy.init(
        args=[
            "--ros-args",
            "-p",
            f"config_file:={options.config}",
        ]
    )
    scenario = ScenarioNode()
    fake = FakeSkills()
    executor = MultiThreadedExecutor(num_threads=6)
    executor.add_node(scenario)
    executor.add_node(fake)
    spinner = threading.Thread(target=executor.spin, daemon=True)
    spinner.start()

    results = []

    def check(name, ok):
        results.append((name, bool(ok)))
        print(f"CHECK {name}: {'PASS' if ok else 'FAIL'}", flush=True)

    try:
        time.sleep(1.0)

        # 1) 找物：语音/文本 -> search.object -> 播报结果
        fake.send("帮我找一下拖鞋")
        check(
            "find+announce",
            wait_for(
                lambda: any("找到拖鞋了" in say for say in fake.says),
                options.timeout,
            ),
        )
        check("find search goal", "slipper" in fake.search_goals)

        # 2) 跟随：search person -> 目标观测 -> navigate -> 急停取消
        fake.send("跟着我")
        check(
            "follow announce",
            wait_for(lambda: any("我来跟着你" in say for say in fake.says)),
        )
        fake.person_visible = True
        check(
            "follow nav goal",
            wait_for(lambda: len(fake.nav_goals) > 0, options.timeout),
        )
        fake.emergency = True
        check(
            "follow emergency cancel",
            wait_for(
                lambda: any("已急停，停止跟随" in say for say in fake.says),
                options.timeout,
            ),
        )
        fake.emergency = False
        time.sleep(0.3)

        # 3) 取物：机械臂未接入 -> 找到后诚实降级
        fake.send("给我拿一下杯子")
        check(
            "fetch degraded honestly",
            wait_for(
                lambda: any("机械臂还没接入" in say for say in fake.says),
                options.timeout + 2.0,
            ),
        )
        check("fetch search goal", "cup" in fake.search_goals)

        # 4) mission 转交：没有 task_manager 时应提示离线，而不是静默忽略
        fake.send("建图")
        check(
            "mission forwarded",
            wait_for(
                lambda: any(
                    "任务管理未在线" in say or "好的，执行" in say
                    for say in fake.says
                ),
                options.timeout,
            ),
        )
    finally:
        passed = sum(1 for _, ok in results if ok)
        print(f"RESULT: {passed}/{len(results)} passed", flush=True)
        scenario.shutdown()
        executor.shutdown()
        scenario.destroy_node()
        fake.destroy_node()
        if rclpy.ok():
            rclpy.shutdown()

    raise SystemExit(0 if passed == len(results) else 1)


if __name__ == "__main__":
    main()
