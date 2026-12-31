"""desktop profile：桌面假数据联调（配合 tests/fake_edge_publisher.py）。

默认读取 debug.yaml（extends robot.yaml），话题用 `/edge/*`、`/robot/*`，
不打开真实相机/雷达/串口/IMU 驱动。需要网页/串口时可用 start_base_bridge:=true。

用法：
    ros2 launch edge_server desktop.launch.py
    ros2 launch edge_server desktop.launch.py config_file:=/path/to/debug.yaml
    ros2 launch edge_server desktop.launch.py \
        config_file:=tests/config_test.yaml \
        start_perception:=false start_localization:=false
"""

from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument, IncludeLaunchDescription
from launch.conditions import IfCondition
from launch.launch_description_sources import PythonLaunchDescriptionSource
from launch.substitutions import LaunchConfiguration, PathJoinSubstitution, PythonExpression
from launch_ros.parameter_descriptions import ParameterValue
from launch_ros.substitutions import FindPackageShare

from edge_server.launch_nodes import (
    AUTONOMY_NODES,
    CORE_NODES,
    EDGE_SERVER_NODE,
    BASE_BRIDGE_NODE,
    edge_node,
)


def generate_launch_description():
    config_file = LaunchConfiguration("config_file")
    use_sim_time = LaunchConfiguration("use_sim_time")
    start_base = LaunchConfiguration("start_base_bridge")
    base_transport = LaunchConfiguration("base_transport")
    start_imu = LaunchConfiguration("start_imu")

    params = [
        {"config_file": config_file},
        {"use_sim_time": ParameterValue(use_sim_time, value_type=bool)},
    ]

    nodes = [edge_node(name, params) for name in CORE_NODES]

    switches = {
        "velocity_mux_node": "start_velocity_mux",
        "localization_node": "start_localization",
        "map_manager_node": "start_map_manager",
        "navigation_node": "start_navigation",
        "target_detector_node": "start_perception",
        "object_search_node": "start_object_search",
        "scenario_node": "start_voice_scenario",
    }
    for name in AUTONOMY_NODES:
        nodes.append(
            edge_node(name, params, condition=IfCondition(LaunchConfiguration(switches[name])))
        )

    nodes += [
        edge_node(
            EDGE_SERVER_NODE,
            params,
            condition=IfCondition(
                PythonExpression([
                    "'", start_base, "' == 'true' and '",
                    base_transport, "' in ('edge', 'edge_serial')"
                ])
            ),
        ),
        edge_node(
            BASE_BRIDGE_NODE,
            params,
            condition=IfCondition(
                PythonExpression([
                    "'", start_base, "' == 'true' and '",
                    base_transport, "' in ('serial', 'serial_binary')"
                ])
            ),
        ),
    ]
    imu = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(
            PathJoinSubstitution(
                [FindPackageShare("edge_server"), "launch", "imu.launch.py"]
            )
        ),
        launch_arguments={
            "config_file": config_file,
            "use_sim_time": use_sim_time,
        }.items(),
        condition=IfCondition(start_imu),
    )

    return LaunchDescription(
        [
            DeclareLaunchArgument(
                "config_file",
                default_value="",
                description="Path to YAML config (empty = installed debug.yaml)",
            ),
            DeclareLaunchArgument(
                "use_sim_time", default_value="false", description="Use /clock"
            ),
            DeclareLaunchArgument(
                "start_velocity_mux",
                default_value="true",
                description="Start velocity arbitration node",
            ),
            DeclareLaunchArgument(
                "start_localization",
                default_value="true",
                description="Start localization health node",
            ),
            DeclareLaunchArgument(
                "start_map_manager",
                default_value="true",
                description="Start map/frontier manager",
            ),
            DeclareLaunchArgument(
                "start_navigation",
                default_value="true",
                description="Start navigate_to action server",
            ),
            DeclareLaunchArgument(
                "start_perception",
                default_value="true",
                description="Start target detector",
            ),
            DeclareLaunchArgument(
                "start_object_search",
                default_value="true",
                description="Start explore/search action servers",
            ),
            DeclareLaunchArgument(
                "start_voice_scenario",
                default_value="true",
                description="Start scenario node (L3: find/follow/fetch orchestration)",
            ),
            DeclareLaunchArgument(
                "start_base_bridge",
                default_value="false",
                description="Start edge_server_node / legacy base_bridge_node",
            ),
            DeclareLaunchArgument(
                "base_transport",
                default_value="edge_serial",
                description=(
                    "edge_serial = Pi Edge Server direct STM32 UART (default); "
                    "serial_binary = legacy binary protocol"
                ),
            ),
            DeclareLaunchArgument(
                "start_imu",
                default_value="false",
                description="Start ICM-45686 I2C node on the companion computer",
            ),
            *nodes,
            imu,
        ]
    )
