"""组件 launch：只启动 slam_toolbox 在线异步建图。

参数来自 robot.yaml 的 ``slam_toolbox.ros__parameters`` 段。
需要地图/位姿/scan 话题和 TF 由外部提供。

    ros2 launch edge_server slam.launch.py
    ros2 launch edge_server slam.launch.py slam_params_file:=/path/to/robot.yaml
"""

from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument, IncludeLaunchDescription
from launch.launch_description_sources import PythonLaunchDescriptionSource
from launch.substitutions import LaunchConfiguration, PathJoinSubstitution
from launch_ros.substitutions import FindPackageShare


def generate_launch_description():
    params_file = LaunchConfiguration("slam_params_file")
    use_sim_time = LaunchConfiguration("use_sim_time")
    return LaunchDescription(
        [
            DeclareLaunchArgument(
                "slam_params_file",
                default_value=PathJoinSubstitution(
                    [FindPackageShare("edge_server"), "config", "robot.yaml"]
                ),
            ),
            DeclareLaunchArgument("use_sim_time", default_value="false"),
            IncludeLaunchDescription(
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
                    "slam_params_file": params_file,
                    "use_sim_time": use_sim_time,
                }.items(),
            ),
        ]
    )
