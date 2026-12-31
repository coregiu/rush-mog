"""autonomy profile：systemd 自主栈（业务节点 + 可选 slam / depth_scan）。

不包含 ``edge_server_node``（80/8080 由 deploy/edge_server.service 占用）、
``health_monitor_node``、相机/雷达/IMU 驱动（由独立 service 提供）。

    ros2 launch edge_server autonomy.launch.py \
        config_file:=/opt/edge_server/config/deploy.yaml

可选：
- ``start_slam``（默认 true）：slam_toolbox，参数在 robot.yaml 的 slam_toolbox 段
- ``start_depth_scan``（默认 false）：深度图降级生成 /scan

启动后链路：

    /api/command (scenario.find)
      -> scenario_node -> /center/search_object (object_search_node)
      -> /center/navigate_to (navigation_node) -> /nav/cmd_vel -> velocity_mux
      -> /cmd_vel -> edge_server_node -> STM32
    目标：/camera/color/image_raw -> target_detector_node -> /center/target_detections
    地图：/scan + TF -> slam_toolbox -> /map -> map_manager -> /center/map_info
"""

from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument, IncludeLaunchDescription
from launch.conditions import IfCondition
from launch.launch_description_sources import PythonLaunchDescriptionSource
from launch.substitutions import LaunchConfiguration, PathJoinSubstitution
from launch_ros.substitutions import FindPackageShare

from edge_server.launch_nodes import (
    AUTONOMY_NODES,
    DEPTH_SCAN_NODE,
    SAFETY_NODE,
    TASK_NODE,
    edge_node,
)


def generate_launch_description():
    config_file = LaunchConfiguration("config_file")
    slam_params = LaunchConfiguration("slam_params_file")
    start_slam = LaunchConfiguration("start_slam")
    start_scenario = LaunchConfiguration("start_scenario")
    start_search = LaunchConfiguration("start_object_search")
    start_perception = LaunchConfiguration("start_perception")
    start_navigation = LaunchConfiguration("start_navigation")
    start_localization = LaunchConfiguration("start_localization")
    start_map = LaunchConfiguration("start_map_manager")
    start_mux = LaunchConfiguration("start_velocity_mux")
    start_safety = LaunchConfiguration("start_safety")
    start_depth_scan = LaunchConfiguration("start_depth_scan")
    start_task = LaunchConfiguration("start_task_manager")

    params = [{"config_file": config_file}]

    switches = {
        "velocity_mux_node": start_mux,
        "localization_node": start_localization,
        "map_manager_node": start_map,
        "navigation_node": start_navigation,
        "target_detector_node": start_perception,
        "object_search_node": start_search,
        "scenario_node": start_scenario,
        "safety_manager_node": start_safety,
        "depth_scan_node": start_depth_scan,
        "task_manager_node": start_task,
    }
    business = [
        edge_node(name, params, condition=IfCondition(switches[name]))
        for name in AUTONOMY_NODES + (SAFETY_NODE, DEPTH_SCAN_NODE, TASK_NODE)
    ]

    slam = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(
            PathJoinSubstitution(
                [
                    FindPackageShare("slam_toolbox"),
                    "launch",
                    "online_async_launch.py",
                ]
            )
        ),
        launch_arguments={
            "slam_params_file": slam_params,
            "use_sim_time": "false",
        }.items(),
        condition=IfCondition(start_slam),
    )

    return LaunchDescription(
        [
            DeclareLaunchArgument(
                "config_file",
                default_value=PathJoinSubstitution(
                    [FindPackageShare("edge_server"), "config", "robot.yaml"]
                ),
                description="运行配置（实车建议 /opt/edge_server/config/deploy.yaml）",
            ),
            DeclareLaunchArgument(
                "slam_params_file",
                default_value=PathJoinSubstitution(
                    [FindPackageShare("edge_server"), "config", "robot.yaml"]
                ),
                description="slam_toolbox 参数（robot.yaml 的 slam_toolbox 段）",
            ),
            DeclareLaunchArgument("start_slam", default_value="true"),
            DeclareLaunchArgument("start_scenario", default_value="true"),
            DeclareLaunchArgument("start_object_search", default_value="true"),
            DeclareLaunchArgument("start_perception", default_value="true"),
            DeclareLaunchArgument("start_navigation", default_value="true"),
            DeclareLaunchArgument("start_localization", default_value="true"),
            DeclareLaunchArgument("start_map_manager", default_value="true"),
            DeclareLaunchArgument("start_velocity_mux", default_value="true"),
            DeclareLaunchArgument("start_safety", default_value="true"),
            # 雷达故障时的降级：停掉 rush-mog-lidar，改用深度图生成 /scan
            DeclareLaunchArgument("start_depth_scan", default_value="false"),
            # 找人/找物不需要 task_manager；默认关掉，省 Pi 4 的 CPU。
            DeclareLaunchArgument("start_task_manager", default_value="false"),
            slam,
            *business,
        ]
    )
