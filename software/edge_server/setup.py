import os
from glob import glob

from setuptools import find_packages, setup

package_name = "edge_server"

setup(
    name=package_name,
    version="0.2.0",
    packages=find_packages(exclude=("tests", "tests.*")),
    data_files=[
        ("share/ament_index/resource_index/packages", ["resource/" + package_name]),
        ("share/" + package_name, ["package.xml"]),
        (os.path.join("share", package_name, "launch"), glob("launch/*.launch.py")),
        (os.path.join("share", package_name, "config"), glob("edge_server/config/*.yaml")),
        (os.path.join("share", package_name, "web"), glob("web/*")),
        # YOLO 模型/类别名随包装到 share/edge_server/model（/yolo 页面与目标检测用）。
        (os.path.join("share", package_name, "model"), glob("model/*")),
    ],
    install_requires=["setuptools"],
    zip_safe=True,
    maintainer="coregiu",
    maintainer_email="xxx@xxx.com",
    description="Rush-MoG edge_server: Pi Edge Server (web/body) + ROS2 VLA/SLAM/navigation",
    license="Apache-2.0",
    tests_require=["pytest"],
    entry_points={
        "console_scripts": [
            # 兼容 v1 的节点名
            "center_bridge_node = ros_nodes.bridge_node:main",
            "bridge_node = ros_nodes.bridge_node:main",
            "vla_inference_node = ros_nodes.vla_inference_node:main",
            "action_generator_node = ros_nodes.action_generator_node:main",
            "reverse_operation_node = ros_nodes.reverse_operation_node:main",
            "safety_manager_node = ros_nodes.safety_manager_node:main",
            "task_manager_node = ros_nodes.task_manager_node:main",
            # v2：SLAM / 导航 / 定位 / 目标搜索
            "velocity_mux_node = ros_nodes.velocity_mux_node:main",
            "localization_node = ros_nodes.localization_node:main",
            "map_manager_node = ros_nodes.map_manager_node:main",
            "navigation_node = ros_nodes.navigation_node:main",
            "target_detector_node = ros_nodes.target_detector_node:main",
            "object_search_node = ros_nodes.object_search_node:main",
            # v3/v4：场景编排层（找物、跟随、取物）
            "scenario_node = ros_nodes.scenario_node:main",
            # 兼容 v3 的可执行名/launch/部署脚本
            "voice_scenario_node = ros_nodes.scenario_node:main",
            # v2：底盘/IMU 适配（实车启用）
            "base_bridge_node = ros_nodes.base_bridge_node:main",
            "edge_server_node = ros_nodes.edge_server_node:main",
            "lidar_node = ros_nodes.lidar_node:main",
            # 无雷达时的降级扫描源（深度图 -> /scan）
            "depth_scan_node = ros_nodes.depth_scan_node:main",
            "imu_node = ros_nodes.imu_node:main",
            # 健康检查：ROS 话题/服务 + 供同机 Edge Server 调用的 HTTP 网关
            "health_monitor_node = ros_nodes.health_monitor_node:main",
            # 无硬件仿真：PTY 版 STM32 + 仿真传感器
            "body_sim = edge_server.sim.body_sim:main",
            "sim_sensors_node = ros_nodes.sim_sensors_node:main",
        ],
    },
)
