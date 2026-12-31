"""launch 公共节点清单。

当前只保留两条启动链路：

- systemd：deploy.launch.py（edge_server_node + health_monitor_node）、
  autonomy.launch.py（业务节点 + slam/depth_scan）、astra.launch.py、lidar.launch.py
- 仿真：sim.launch.py（body_sim + sim_sensors + 基础节点 + autonomy 业务 + slam）

节点名必须与 ``setup.py`` 的 console_scripts 或 ROS executable 名一致。
"""

from __future__ import annotations

from typing import Iterable, Mapping, Optional

from launch.condition import Condition
from launch_ros.actions import Node

# 部署 profile：只提供网页/图传/串口 + 健康网关
DEPLOY_NODES = ("edge_server_node", "health_monitor_node")

# 底盘/驱动节点
EDGE_SERVER_NODE = "edge_server_node"
IMU_NODE = "imu_node"
LIDAR_NODE = "lidar_node"
DEPTH_SCAN_NODE = "depth_scan_node"

# 健康检查节点
HEALTH_NODE = "health_monitor_node"

# VLA 单步链路（sim 与 systemd 自主栈按需复用）
VLA_NODES = (
    "center_bridge_node",
    "vla_inference_node",
    "action_generator_node",
    "reverse_operation_node",
)

# 安全 / 任务状态（autonomy 按开关启动）
SAFETY_NODE = "safety_manager_node"
TASK_NODE = "task_manager_node"

# 自主业务节点（autonomy 核心；sim 复用）
AUTONOMY_NODES = (
    "velocity_mux_node",
    "localization_node",
    "map_manager_node",
    "navigation_node",
    "target_detector_node",
    "object_search_node",
    "scenario_node",
)


def edge_node(
    executable: str,
    params: Iterable[Mapping[str, object]],
    *,
    condition: Optional[Condition] = None,
) -> Node:
    """创建一个 edge_server 节点 action；不覆盖节点自身代码里的 ROS 节点名。"""

    kwargs = {
        "package": "edge_server",
        "executable": executable,
        "output": "screen",
        "parameters": list(params),
    }
    if condition is not None:
        kwargs["condition"] = condition
    return Node(**kwargs)
