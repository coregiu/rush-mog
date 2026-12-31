"""实车自主栈：SLAM + 场景编排 + 目标搜索 + 感知 + 导航。

给已经在跑 ``edge_server.service``（网页/图传/STM32 串口）的机器人补上
"找东西/找人"所需的 ROS 节点。**不包含** ``edge_server_node``（80/8080 已被
systemd 占用）、``health_monitor_node``、相机/雷达驱动（已有独立 service）。

    ros2 launch edge_server autonomy.launch.py \
        config_file:=/opt/edge_server/config/deploy.yaml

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
from launch_ros.actions import Node
from launch_ros.substitutions import FindPackageShare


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

    def node(executable: str, condition) -> Node:
        return Node(
            package="edge_server",
            executable=executable,
            output="screen",
            parameters=params,
            condition=IfCondition(condition),
        )

    slam = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(
            PathJoinSubstitution(
                [FindPackageShare("edge_server"), "launch", "slam_stack.launch.py"]
            )
        ),
        launch_arguments={"slam_params_file": slam_params}.items(),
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
            node("velocity_mux_node", start_mux),
            node("localization_node", start_localization),
            node("map_manager_node", start_map),
            node("navigation_node", start_navigation),
            node("target_detector_node", start_perception),
            node("object_search_node", start_search),
            node("scenario_node", start_scenario),
            node("safety_manager_node", start_safety),
            node("depth_scan_node", start_depth_scan),
            node("task_manager_node", start_task),
        ]
    )
