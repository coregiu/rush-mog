"""配置加载：支持 ``extends`` 继承，避免仿真/部署复制整份 YAML。

运行前先加载系统级网络 env 文件（``/etc/rush-mog-center/rush-mog.env`` 等），
再用 ``apply_network_env`` 把 ``EDGE_SERVER_IP`` / ``CENTER_SERVER_IP`` 等
拓扑变量写入配置。现场 IP 不再出现在 YAML 里。
"""

from __future__ import annotations

import copy
import os
from typing import Any, Dict, Mapping, Optional

import yaml
from ament_index_python.packages import get_package_share_directory

from .network_env import apply_network_env, load_env_file, subnet


def resolve_config_path(node) -> str:
    """配置优先级：ROS 参数 config_file > 环境变量 > 安装目录默认配置。"""
    if not node.has_parameter("config_file"):
        node.declare_parameter("config_file", "")
    path = node.get_parameter("config_file").get_parameter_value().string_value
    if not path:
        path = os.environ.get("EDGE_SERVER_CONFIG", "") or os.environ.get(
            "CENTER_SERVER_CONFIG", ""
        )
    if not path:
        path = os.path.join(
            get_package_share_directory("edge_server"), "config", "debug.yaml"
        )
    return path


def load_config(node) -> Dict[str, Any]:
    """读取配置；支持 ``edge_server.extends: robot.yaml`` 形式的继承。

    继承规则：
    - 相对路径按当前 YAML 所在目录解析；
    - 字典递归深合并，列表/标量由子配置整体覆盖；
    - ``extends`` 本身不会出现在最终配置里；
    - ``edge_server.ros__parameters`` 与旧的直接 ``edge_server`` 写法都支持。

    加载顺序：env 文件 -> YAML（含 extends）-> env 拓扑覆盖。
    """
    try:
        load_env_file()
    except FileNotFoundError as exc:
        node.get_logger().error(str(exc))
        raise

    path = resolve_config_path(node)
    cfg = load_config_file(path)
    cfg = apply_network_env(cfg)
    node.get_logger().info(f"Loaded edge_server config: {path}")
    if cfg.get("network"):
        network = cfg["network"]
        node.get_logger().info(
            "network env: edge=%s:%s center=%s:%s subnet=%s"
            % (
                network.get("edge_ip") or "<auto>",
                network.get("edge_http_port"),
                network.get("center_ip") or "<unset>",
                network.get("center_port"),
                subnet() or "<unset>",
            )
        )
        if not network.get("edge_ip"):
            node.get_logger().warn(
                "EDGE_SERVER_IP 未配置：将回退主机名解析；"
                "请在 /etc/rush-mog-center/rush-mog.env 中预先分配（模板 software/tools/rush-mog.env.example）"
            )
        remote = (cfg.get("vla_engine") or {}).get("remote") or {}
        if remote.get("enabled", True) and not (
            remote.get("discovery_url") or remote.get("host")
        ):
            node.get_logger().warn(
                "CENTER_SERVER_IP/EDGE_SERVER_IP 均未配置：VLA 无法发现中心推理服务，"
                "将回退规则桩"
            )
    return cfg


def load_config_file(
    path: str,
    _seen: Optional[set[str]] = None,
) -> Dict[str, Any]:
    """加载单个 YAML（纯函数，不依赖 ROS，便于单测）。"""
    path = os.path.abspath(os.path.expanduser(str(path)))
    seen = set() if _seen is None else set(_seen)
    if path in seen:
        raise ValueError(f"config extends cycle: {path}")
    seen.add(path)

    with open(path, "r", encoding="utf-8") as handle:
        root = yaml.safe_load(handle) or {}
    if not isinstance(root, Mapping):
        raise ValueError(f"config root must be a mapping: {path}")

    raw = root.get("edge_server", root.get("center_server", root))
    if not isinstance(raw, Mapping):
        raise ValueError(f"edge_server config must be a mapping: {path}")
    # robot.yaml 同时是合法 ROS 2 --params-file：自有参数放在
    # edge_server.ros__parameters 下；调试/部署薄覆盖也统一用该格式。
    # 兼容旧的 edge_server: {...} 直接写法。
    ros_params = raw.get("ros__parameters")
    if isinstance(ros_params, Mapping):
        raw = ros_params
    cfg: Dict[str, Any] = copy.deepcopy(dict(raw))

    extends = cfg.pop("extends", None)
    if extends:
        base_path = os.path.expanduser(str(extends))
        if not os.path.isabs(base_path):
            base_path = os.path.join(os.path.dirname(path), base_path)
        base = load_config_file(base_path, seen)
        cfg = deep_merge(base, cfg)
    return cfg


def deep_merge(base: Mapping[str, Any], overlay: Mapping[str, Any]) -> Dict[str, Any]:
    """递归深合并；overlay 优先，列表整体替换。"""
    result: Dict[str, Any] = copy.deepcopy(dict(base))
    for key, value in overlay.items():
        current = result.get(key)
        if isinstance(current, Mapping) and isinstance(value, Mapping):
            result[key] = deep_merge(current, value)
        else:
            result[key] = copy.deepcopy(value)
    return result
