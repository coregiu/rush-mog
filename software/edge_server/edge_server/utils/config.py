"""配置加载：支持 ``extends`` 继承，避免仿真/部署复制整份 YAML。"""

from __future__ import annotations

import copy
import os
from typing import Any, Dict, Mapping, Optional

import yaml
from ament_index_python.packages import get_package_share_directory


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
            get_package_share_directory("edge_server"), "config", "config.yaml"
        )
    return path


def load_config(node) -> Dict[str, Any]:
    """读取配置；支持 ``edge_server.extends: robot.yaml`` 形式的继承。

    继承规则：
    - 相对路径按当前 YAML 所在目录解析；
    - 字典递归深合并，列表/标量由子配置整体覆盖；
    - ``extends`` 本身不会出现在最终配置里。
    """
    path = resolve_config_path(node)
    cfg = load_config_file(path)
    node.get_logger().info(f"Loaded edge_server config: {path}")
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
