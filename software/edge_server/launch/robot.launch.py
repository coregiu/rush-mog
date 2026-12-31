"""robot profile：实车手动全栈（基础节点 + 驱动组件 + autonomy 业务）。

默认由 ``edge_server_node`` 直连 STM32 USART3（115200 ASCII），同时提供
80 端口网页/API 和 8080 MJPEG；VLA/场景/导航/感知业务来自 autonomy.launch.py。

启动前请确认：
- 树莓派/Orin 已装 ROS2 Humble；
- STM32 已烧录 body_control 固件，串口 115200 8N1，建议 udev 固定为 /dev/rush_base；
- 激光雷达默认启动（``start_lidar:=true``，``lidar.enabled=true``），UART4 接 D6/LD19；
- 80 端口需要 root 或 CAP_NET_BIND_SERVICE（systemd 示例见 docs/DEPLOY.md）；
- 与 systemd 的 deploy.service 二选一，否则 80 端口冲突。

    ros2 launch edge_server robot.launch.py
    ros2 launch edge_server robot.launch.py start_imu:=false
    ros2 launch edge_server robot.launch.py start_camera:=true start_slam:=true
"""

from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument, IncludeLaunchDescription
from launch.conditions import IfCondition
from launch.launch_description_sources import PythonLaunchDescriptionSource
from launch.substitutions import LaunchConfiguration, PathJoinSubstitution, PythonExpression
from launch_ros.substitutions import FindPackageShare

from edge_server.launch_nodes import (
    BASE_BRIDGE_NODE,
    EDGE_SERVER_NODE,
    HEALTH_NODE,
    VLA_NODES,
    edge_node,
)


def _component(name: str):
    return PathJoinSubstitution([FindPackageShare("edge_server"), "launch", name])


def generate_launch_description():
    config_file = LaunchConfiguration("config_file")
    start_imu = LaunchConfiguration("start_imu")
    start_lidar = LaunchConfiguration("start_lidar")
    start_camera = LaunchConfiguration("start_camera")
    base_transport = LaunchConfiguration("base_transport")
    start_slam = LaunchConfiguration("start_slam")
    start_ekf = LaunchConfiguration("start_ekf")
    start_nav2 = LaunchConfiguration("start_nav2")
    slam_params = LaunchConfiguration("slam_params_file")
    ekf_params = LaunchConfiguration("ekf_params_file")
    nav2_params = LaunchConfiguration("nav2_params_file")
    map_yaml = LaunchConfiguration("map")

    params = [{"config_file": config_file}]
    base_nodes = [
        edge_node(
            EDGE_SERVER_NODE,
            params,
            condition=IfCondition(
                PythonExpression([
                    "'", base_transport, "' in ('edge', 'edge_serial')"
                ])
            ),
        ),
        edge_node(
            BASE_BRIDGE_NODE,
            params,
            condition=IfCondition(
                PythonExpression([
                    "'", base_transport, "' in ('serial', 'serial_binary')"
                ])
            ),
        ),
        edge_node(HEALTH_NODE, params),
        *[edge_node(name, params) for name in VLA_NODES],
    ]

    lidar = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(_component("lidar.launch.py")),
        launch_arguments={"config_file": config_file}.items(),
        condition=IfCondition(start_lidar),
    )
    imu = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(_component("imu.launch.py")),
        launch_arguments={"config_file": config_file}.items(),
        condition=IfCondition(start_imu),
    )
    camera = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(_component("astra.launch.py")),
        condition=IfCondition(start_camera),
    )
    autonomy = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(_component("autonomy.launch.py")),
        launch_arguments={
            "config_file": config_file,
            "start_task_manager": "true",
            "start_slam": start_slam,
            "start_ekf": start_ekf,
            "start_nav2": start_nav2,
            "slam_params_file": slam_params,
            "ekf_params_file": ekf_params,
            "nav2_params_file": nav2_params,
            "map": map_yaml,
        }.items(),
    )

    return LaunchDescription(
        [
            DeclareLaunchArgument(
                "config_file",
                default_value=PathJoinSubstitution(
                    [FindPackageShare("edge_server"), "config", "robot.yaml"]
                ),
                description="Robot config (robot.yaml)",
            ),
            DeclareLaunchArgument(
                "start_imu",
                default_value="true",
                description="true if ICM-45686 is wired to the companion computer I2C",
            ),
            DeclareLaunchArgument(
                "start_lidar",
                default_value="true",
                description="start the LD19/D6 /scan driver (lidar.enabled must also be true)",
            ),
            DeclareLaunchArgument(
                "start_camera",
                default_value="false",
                description="start the Astra Pro color/depth driver (legacy astra_camera for 2bc5:0403, or orbbec_camera for newer models)",
            ),
            DeclareLaunchArgument(
                "base_transport",
                default_value="edge_serial",
                description=(
                    "edge_serial = Pi Edge Server direct STM32 UART; "
                    "serial_binary = legacy binary"
                ),
            ),
            DeclareLaunchArgument(
                "start_slam",
                default_value="false",
                description="同时启动 slam_toolbox（单独跑 slam.launch.py 时保持 false）",
            ),
            DeclareLaunchArgument("start_ekf", default_value="false"),
            DeclareLaunchArgument("start_nav2", default_value="false"),
            DeclareLaunchArgument(
                "slam_params_file",
                default_value=PathJoinSubstitution(
                    [FindPackageShare("edge_server"), "config", "robot.yaml"]
                ),
            ),
            DeclareLaunchArgument(
                "ekf_params_file",
                default_value=PathJoinSubstitution(
                    [FindPackageShare("edge_server"), "config", "robot.yaml"]
                ),
            ),
            DeclareLaunchArgument(
                "nav2_params_file",
                default_value=PathJoinSubstitution(
                    [FindPackageShare("edge_server"), "config", "robot.yaml"]
                ),
            ),
            DeclareLaunchArgument("map", default_value="", description="Nav2 地图 YAML"),
            *base_nodes,
            lidar,
            imu,
            camera,
            autonomy,
        ]
    )
