"""组件 launch：只启动 ICM-45686 IMU 驱动（imu_node）。

    ros2 launch edge_server imu.launch.py
    ros2 launch edge_server imu.launch.py config_file:=/path/to/robot.yaml
"""

from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument
from launch.substitutions import LaunchConfiguration, PathJoinSubstitution
from launch_ros.actions import Node
from launch_ros.parameter_descriptions import ParameterValue
from launch_ros.substitutions import FindPackageShare


def generate_launch_description():
    config_file = LaunchConfiguration("config_file")
    use_sim_time = LaunchConfiguration("use_sim_time")
    return LaunchDescription(
        [
            DeclareLaunchArgument(
                "config_file",
                default_value=PathJoinSubstitution(
                    [FindPackageShare("edge_server"), "config", "robot.yaml"]
                ),
                description="Robot config (robot.yaml, imu.* section)",
            ),
            DeclareLaunchArgument("use_sim_time", default_value="false"),
            Node(
                package="edge_server",
                executable="imu_node",
                name="imu_node",
                output="screen",
                parameters=[
                    {"config_file": config_file},
                    {"use_sim_time": ParameterValue(use_sim_time, value_type=bool)},
                ],
            ),
        ]
    )
