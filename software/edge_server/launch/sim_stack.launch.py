"""无硬件仿真全栈：body_sim + sim_sensors + edge_server + slam_toolbox。

用法::

    ros2 launch edge_server sim_stack.launch.py

    # 不建图（只用 /odom 调试网页/场景）
    ros2 launch edge_server sim_stack.launch.py start_slam:=false

    # 指定配置/PTY
    ros2 launch edge_server sim_stack.launch.py config_file:=.../sim.yaml

打开：

    http://localhost:8081/                 # PS2 手柄
    http://localhost:8081/dashboard.html   # 数字孪生
    http://localhost:8081/api/scenario     # 场景状态

注意：本 launch 与真车 systemd（80/8080/8090）使用不同端口；不要同时启动
真车的 `edge_server_node`，否则 DDS 节点名/话题会冲突。
"""

from __future__ import annotations

import sys

from launch import LaunchDescription
from launch.actions import (
    DeclareLaunchArgument,
    ExecuteProcess,
    IncludeLaunchDescription,
    SetEnvironmentVariable,
)
from launch.conditions import IfCondition
from launch.launch_description_sources import PythonLaunchDescriptionSource
from launch.substitutions import LaunchConfiguration, PathJoinSubstitution
from launch_ros.actions import Node
from launch_ros.substitutions import FindPackageShare


def generate_launch_description() -> LaunchDescription:
    config_file = LaunchConfiguration("config_file")
    link = LaunchConfiguration("link")
    start_slam = LaunchConfiguration("start_slam")
    start_sensors = LaunchConfiguration("start_sensors")
    start_perception = LaunchConfiguration("start_perception")

    params = [{"config_file": config_file}]

    # 仿真固定用 8081/8082/8091，避免与真车 systemd（80/8080/8090）冲突。
    # 显式写进环境变量，保证机器上即使有生产 /etc/rush-mog-center/rush-mog.env，
    # 仿真也不会被 EDGE_SERVER_* 的生产端口覆盖。
    sim_env = [
        SetEnvironmentVariable("EDGE_SERVER_HTTP_PORT", "8081"),
        SetEnvironmentVariable("EDGE_SERVER_STREAM_PORT", "8082"),
        SetEnvironmentVariable("EDGE_SERVER_HEALTH_PORT", "8091"),
        SetEnvironmentVariable(
            "EDGE_SERVER_DISCOVERY_URL", "http://127.0.0.1:8081/api/center"
        ),
        SetEnvironmentVariable(
            "EDGE_SERVER_HEALTH_URL", "http://127.0.0.1:8091/ros/health"
        ),
        SetEnvironmentVariable(
            "EDGE_SERVER_PARAMS_URL", "http://127.0.0.1:8091/ros/params"
        ),
        SetEnvironmentVariable("RUSH_MOG_PROFILE", "sim"),
    ]

    body_sim = ExecuteProcess(
        cmd=[
            sys.executable,
            "-m",
            "edge_server.sim.body_sim",
            "--link",
            link,
            "--rate",
            "20",
        ],
        output="screen",
    )

    sim_sensors = Node(
        package="edge_server",
        executable="sim_sensors_node",
        name="sim_sensors_node",
        output="screen",
        parameters=params,
        condition=IfCondition(start_sensors),
    )

    edge = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(
            PathJoinSubstitution(
                [FindPackageShare("edge_server"), "launch", "edge_server.launch.py"]
            )
        ),
        launch_arguments={
            "config_file": config_file,
            # edge_server_node 走 PTY；imu_node 由 sim_sensors 替代
            "start_base_bridge": "true",
            "base_transport": "edge_serial",
            "start_perception": start_perception,
            "start_imu": "false",
        }.items(),
    )

    slam = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(
            PathJoinSubstitution(
                [FindPackageShare("edge_server"), "launch", "slam_stack.launch.py"]
            )
        ),
        launch_arguments={
            "slam_params_file": PathJoinSubstitution(
                [
                    FindPackageShare("edge_server"),
                    "config",
                    "slam_toolbox.yaml",
                ]
            ),
            "use_sim_time": "false",
        }.items(),
        condition=IfCondition(start_slam),
    )

    return LaunchDescription(
        [
            DeclareLaunchArgument(
                "config_file",
                default_value=PathJoinSubstitution(
                    [FindPackageShare("edge_server"), "config", "sim.yaml"]
                ),
                description="仿真配置（默认 share/edge_server/config/sim.yaml）",
            ),
            DeclareLaunchArgument(
                "link",
                default_value="/tmp/rush-mog-body",
                description="body_sim 创建的 PTY 软链接；需与 sim.yaml base.port 一致",
            ),
            DeclareLaunchArgument(
                "start_slam",
                default_value="true",
                description="启动 slam_toolbox 在线建图",
            ),
            DeclareLaunchArgument(
                "start_sensors",
                default_value="true",
                description="启动 sim_sensors_node（scan/camera/imu/targets）",
            ),
            DeclareLaunchArgument(
                "start_perception",
                default_value="false",
                description=(
                    "启动 target_detector_node；验证真实检测器时把 sim.publish_targets 设为 false"
                ),
            ),
            *sim_env,
            body_sim,
            sim_sensors,
            edge,
            slam,
        ]
    )
