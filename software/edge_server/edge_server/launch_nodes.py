"""launch 公共节点清单。

两层 launch 共用同一份节点名，避免 profile 之间各写一份导致漏加或重复：

- 组件 launch：astra / lidar / imu / slam / nav2 / ekf
- profile launch：deploy / autonomy / robot / sim / desktop

节点名必须与 ``setup.py`` 的 console_scripts 或 ROS executable 名一致。
"""

from __future__ import annotations

from typing import Iterable, Mapping, Optional

from launch.condition import Condition
from launch_ros.actions import Node

# 部署 profile：只提供网页/图传/串口 + 健康网关
DEPLOY_NODES = ("edge_server_node", "health_monitor_node")

# 底盘节点（robot 按 base_transport 二选一）
EDGE_SERVER_NODE = "edge_server_node"
BASE_BRIDGE_NODE = "base_bridge_node"
IMU_NODE = "imu_node"
LIDAR_NODE = "lidar_node"
DEPTH_SCAN_NODE = "depth_scan_node"

# 健康检查节点（deploy 与业务栈都会用到）
HEALTH_NODE = "health_monitor_node"

# VLA 单步链路（robot / sim / desktop 共用）
VLA_NODES = (
    "center_bridge_node",
    "vla_inference_node",
    "action_generator_node",
    "reverse_operation_node",
)

# 安全 / 任务状态（autonomy 按开关启动，robot/sim/desktop 默认开启）
SAFETY_NODE = "safety_manager_node"
TASK_NODE = "task_manager_node"

# 自主业务节点（autonomy 核心；robot/sim/desktop 也复用）
AUTONOMY_NODES = (
    "velocity_mux_node",
    "localization_node",
    "map_manager_node",
    "navigation_node",
    "target_detector_node",
    "object_search_node",
    "scenario_node",
)

# 桌面全量核心集合（desktop 默认；保证节点名只维护一份）
CORE_NODES = VLA_NODES + (SAFETY_NODE, TASK_NODE, HEALTH_NODE)

# 供文档/检查用：edge_server 包所有可能被 launch 拉起的节点
ALL_NODE_NAMES = tuple(
    dict.fromkeys(
        DEPLOY_NODES
        + (
            BASE_BRIDGE_NODE,
            IMU_NODE,
            LIDAR_NODE,
            DEPTH_SCAN_NODE,
        )
        + CORE_NODES
        + AUTONOMY_NODES
    )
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
