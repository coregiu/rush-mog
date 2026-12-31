"""deploy profile：Edge Server 最小部署栈（systemd 开机自启）。

只启动下面两个节点，不启动 VLA、感知、定位、导航、速度仲裁，保证 80/8080/8090
三个端口只被这一个实例占用：

    edge_server_node    -> Web :80、MJPEG :8080、STM32 串口、/status
    health_monitor_node -> ROS 健康检查 + HTTP 网关 127.0.0.1:8090

用法：
    ros2 launch edge_server deploy.launch.py
    ros2 launch edge_server deploy.launch.py \
        config_file:=/opt/edge_server/config/deploy.yaml

配置优先级（未显式传 `config_file` 时）：
    环境变量 EDGE_SERVER_CONFIG > <install>/share/edge_server/config/debug.yaml
"""

import os

from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument
from launch.substitutions import LaunchConfiguration

from edge_server.launch_nodes import DEPLOY_NODES, edge_node


def generate_launch_description() -> LaunchDescription:
    config_file = LaunchConfiguration("config_file")
    params = [{"config_file": config_file}]

    return LaunchDescription(
        [
            DeclareLaunchArgument(
                "config_file",
                default_value=os.environ.get("EDGE_SERVER_CONFIG", ""),
                description="运行配置路径；留空则用 EDGE_SERVER_CONFIG 或安装目录默认配置",
            ),
            *[edge_node(name, params) for name in DEPLOY_NODES],
        ]
    )
