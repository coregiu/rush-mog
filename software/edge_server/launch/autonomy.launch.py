"""autonomy profile：systemd / 手动自主栈（业务节点 + 可选 slam/ekf/nav2/depth_scan）。

不包含 ``edge_server_node``（80/8080 由 deploy/edge_server.service 占用）、
``health_monitor_node``、相机/雷达/IMU 驱动（由独立 service 或组件 launch 提供）。

    ros2 launch edge_server autonomy.launch.py \
        config_file:=/opt/edge_server/config/deploy.yaml

可选组件：
- ``start_slam``（默认 true）：slam_toolbox
- ``start_ekf``（默认 false）：robot_localization EKF
- ``start_nav2``（默认 false）：Nav2 + /nav/cmd_vel remap，需配合 ``map:=``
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


def _component(name: str):
    return PathJoinSubstitution(
        [FindPackageShare("edge_server"), "launch", name]
    )


def generate_launch_description():
    config_file = LaunchConfiguration("config_file")
    slam_params = LaunchConfiguration("slam_params_file")
    ekf_params = LaunchConfiguration("ekf_params_file")
    nav2_params = LaunchConfiguration("nav2_params_file")
    map_yaml = LaunchConfiguration("map")
    start_slam = LaunchConfiguration("start_slam")
    start_ekf = LaunchConfiguration("start_ekf")
    start_nav2 = LaunchConfiguration("start_nav2")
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
        PythonLaunchDescriptionSource(_component("slam.launch.py")),
        launch_arguments={"slam_params_file": slam_params}.items(),
        condition=IfCondition(start_slam),
    )
    ekf = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(_component("ekf.launch.py")),
        launch_arguments={"params_file": ekf_params}.items(),
        condition=IfCondition(start_ekf),
    )
    nav2 = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(_component("nav2.launch.py")),
        launch_arguments={
            "params_file": nav2_params,
            "map": map_yaml,
        }.items(),
        condition=IfCondition(start_nav2),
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
            DeclareLaunchArgument(
                "ekf_params_file",
                default_value=PathJoinSubstitution(
                    [FindPackageShare("edge_server"), "config", "robot.yaml"]
                ),
                description="EKF 参数（robot.yaml 的 ekf_filter_node 段）",
            ),
            DeclareLaunchArgument(
                "nav2_params_file",
                default_value=PathJoinSubstitution(
                    [FindPackageShare("edge_server"), "config", "robot.yaml"]
                ),
                description="Nav2 参数（robot.yaml 顶层 Nav2 节点块）",
            ),
            DeclareLaunchArgument("map", default_value="", description="Nav2 地图 YAML"),
            DeclareLaunchArgument("start_slam", default_value="true"),
            DeclareLaunchArgument("start_ekf", default_value="false"),
            DeclareLaunchArgument("start_nav2", default_value="false"),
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
            ekf,
            nav2,
            *business,
        ]
    )
