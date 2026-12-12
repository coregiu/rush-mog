"""统一网络环境变量：Edge Server 从部署前配置的 env/env 文件加载拓扑。

仓库里的运行时代码/ YAML **不再写死现场 IP**。部署前先把拓扑写进系统级
env 文件（或直接导出环境变量），Edge 启动时统一读取：

- Linux：``/etc/rush-mog-center/rush-mog.env``（systemd ``EnvironmentFile``）
- Windows：``C:\\ProgramData\\rush-mog-center\\rush-mog.env``
- 自定义：``RUSH_MOG_ENV_FILE=/path/to/file``

优先级：**进程环境变量 > env 文件 > YAML > 代码默认值**。

核心变量（完整模板见 ``software/tools/rush-mog.env.example``）：

==========================  ==========================================
``EDGE_SERVER_IP``          Edge Server 固定 IP（安装前分配，必填）
``EDGE_SERVER_HTTP_PORT``   Edge 网页/API 端口（默认 80）
``EDGE_SERVER_STREAM_PORT`` Edge MJPEG 端口（默认 8080）
``EDGE_SERVER_HEALTH_PORT`` Edge ROS 健康网关端口（默认 8090）
``CENTER_SERVER_IP``        Center Server 固定 IP（安装前分配，必填）
``CENTER_SERVER_PORT``      Center HTTP 端口（默认 8000）
==========================  ==========================================
"""

from __future__ import annotations

import logging
import os
import re
from pathlib import Path
from typing import Any, Dict, Mapping, MutableMapping, Optional

LOGGER = logging.getLogger("edge_server.network_env")

ENV_FILE_VAR = "RUSH_MOG_ENV_FILE"
LINUX_ENV_FILE = "/etc/rush-mog-center/rush-mog.env"
WINDOWS_ENV_FILE = r"C:\ProgramData\rush-mog-center\rush-mog.env"

_VAR_PATTERN = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)")
_LOADED_FILES: set[str] = set()


def default_env_path() -> Path:
    """返回当前平台的默认 env 文件路径（不保证存在）。"""

    explicit = os.environ.get(ENV_FILE_VAR, "").strip()
    if explicit:
        return Path(explicit).expanduser()
    if os.name == "nt":
        program_data = os.environ.get("ProgramData", r"C:\ProgramData")
        return Path(program_data) / "rush-mog-center" / "rush-mog.env"
    return Path(LINUX_ENV_FILE)


def _expand(value: str, values: Mapping[str, str]) -> str:
    def _replace(match: "re.Match[str]") -> str:
        name = match.group(1) or match.group(2)
        return str(values.get(name, os.environ.get(name, "")))

    return _VAR_PATTERN.sub(_replace, value)


def parse_env_file(path: str | os.PathLike[str]) -> Dict[str, str]:
    """解析 ``KEY=VALUE`` 文件（兼容 ``export``、引号、``${VAR}`` 展开）。"""

    parsed: Dict[str, str] = {}
    for raw_line in Path(path).read_text(encoding="utf-8-sig").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export ") :].lstrip()
        if "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        if not key or not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", key):
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
            value = value[1:-1]
        values: Mapping[str, str] = {**parsed, **os.environ}
        parsed[key] = _expand(value, values)
    return parsed


def load_env_file(
    path: str | os.PathLike[str] | None = None,
    *,
    override: bool = False,
) -> Optional[Path]:
    """加载 env 文件到 ``os.environ``（进程环境优先）。

    systemd 以 root 读取 ``chmod 600`` 文件后，以 ``ubuntu`` 运行的进程
    可能无读权限；此时若 systemd 已注入拓扑则跳过，不阻塞启动。
    """

    explicit = bool(os.environ.get(ENV_FILE_VAR, "").strip())
    selected = Path(path).expanduser() if path else default_env_path()
    key = str(selected)
    if key in _LOADED_FILES:
        return selected
    if not selected.is_file():
        if path is not None or explicit:
            raise FileNotFoundError(f"环境变量文件不存在: {selected}")
        return None

    try:
        values = parse_env_file(selected)
    except PermissionError:
        if path is not None or explicit:
            raise
        LOGGER.debug("env 文件不可读（由 systemd 注入环境即可）: %s", selected)
        return None
    for name, value in values.items():
        if override or name not in os.environ:
            os.environ[name] = value
    _LOADED_FILES.add(key)
    return selected


def env_str(name: str, default: str = "") -> str:
    return str(os.environ.get(name, default) or "").strip()


def env_int(name: str, default: int) -> int:
    try:
        return int(str(os.environ.get(name, "")).strip())
    except (TypeError, ValueError):
        return int(default)


def edge_ip() -> str:
    return env_str("EDGE_SERVER_IP")


def edge_http_port() -> int:
    return env_int("EDGE_SERVER_HTTP_PORT", 80)


def edge_stream_port() -> int:
    return env_int("EDGE_SERVER_STREAM_PORT", 8080)


def edge_health_port() -> int:
    return env_int("EDGE_SERVER_HEALTH_PORT", 8090)


def center_ip() -> str:
    return env_str("CENTER_SERVER_IP")


def center_port() -> int:
    return env_int("CENTER_SERVER_PORT", 8000)


def edge_base_url() -> str:
    """Edge Server 基地址：``EDGE_SERVER_URL`` 优先，否则由 IP/端口拼装。"""

    explicit = env_str("EDGE_SERVER_URL")
    if explicit:
        return explicit.rstrip("/")
    host = edge_ip()
    if not host:
        return ""
    return f"http://{host}:{edge_http_port()}"


def edge_discovery_url() -> str:
    explicit = env_str("EDGE_SERVER_DISCOVERY_URL")
    if explicit:
        return explicit.rstrip("/")
    base = edge_base_url()
    return f"{base}/api/center" if base else ""


def edge_health_url() -> str:
    explicit = env_str("EDGE_SERVER_HEALTH_URL")
    if explicit:
        return explicit
    host = env_str("EDGE_SERVER_HEALTH_HOST", "127.0.0.1") or "127.0.0.1"
    return f"http://{host}:{edge_health_port()}/ros/health"


def edge_params_url() -> str:
    explicit = env_str("EDGE_SERVER_PARAMS_URL")
    if explicit:
        return explicit
    host = env_str("EDGE_SERVER_HEALTH_HOST", "127.0.0.1") or "127.0.0.1"
    return f"http://{host}:{edge_health_port()}/ros/params"


def center_base_url() -> str:
    explicit = env_str("CENTER_SERVER_URL")
    if explicit:
        return explicit.rstrip("/")
    host = center_ip()
    if not host:
        return ""
    return f"http://{host}:{center_port()}"


def subnet(default_prefix: int = 24) -> str:
    explicit = env_str("RUSH_MOG_SUBNET")
    if explicit:
        return explicit
    host = edge_ip()
    if not host:
        return ""
    parts = host.split(".")
    if len(parts) != 4:
        return host
    return ".".join(parts[:3] + ["0"]) + f"/{int(default_prefix)}"


def _set(cfg: MutableMapping[str, Any], path: tuple[str, ...], value: Any) -> None:
    node: MutableMapping[str, Any] = cfg
    for key in path[:-1]:
        child = node.get(key)
        if not isinstance(child, MutableMapping):
            child = {}
            node[key] = child
        node = child
    node[path[-1]] = value


def apply_network_env(cfg: Dict[str, Any]) -> Dict[str, Any]:
    """把 env 中的拓扑写入 Edge YAML 配置（显式 env 优先于 YAML）。

    只在对应环境变量存在时覆盖，避免本地仿真/单测被生产 env 文件误伤。
    仿真启动文件会显式设置 ``EDGE_SERVER_*`` 覆盖生产值。
    """

    # ---- Edge 自身监听地址/端口 ----
    if env_str("EDGE_SERVER_BIND_HOST"):
        _set(cfg, ("edge", "web", "host"), env_str("EDGE_SERVER_BIND_HOST"))
    if "EDGE_SERVER_HTTP_PORT" in os.environ:
        _set(cfg, ("edge", "web", "port"), edge_http_port())
    if "EDGE_SERVER_STREAM_PORT" in os.environ:
        _set(cfg, ("edge", "web", "stream_port"), edge_stream_port())

    # ---- ROS 健康网关（同机）----
    if env_str("EDGE_SERVER_HEALTH_BIND_HOST"):
        _set(cfg, ("health", "http", "host"), env_str("EDGE_SERVER_HEALTH_BIND_HOST"))
    if "EDGE_SERVER_HEALTH_PORT" in os.environ:
        _set(cfg, ("health", "http", "port"), edge_health_port())
    if (
        env_str("EDGE_SERVER_HEALTH_URL")
        or env_str("EDGE_SERVER_HEALTH_PORT")
        or env_str("EDGE_SERVER_HEALTH_HOST")
    ):
        _set(cfg, ("edge", "ros_health_url"), edge_health_url())
        _set(cfg, ("edge", "ros_params_url"), edge_params_url())

    # ---- Center 发现/直连地址 ----
    discovery = edge_discovery_url()
    if discovery:
        _set(cfg, ("vla_engine", "remote", "discovery_url"), discovery)
    if env_str("CENTER_SERVER_IP"):
        _set(cfg, ("vla_engine", "remote", "host"), center_ip())
    if "CENTER_SERVER_PORT" in os.environ:
        _set(cfg, ("vla_engine", "remote", "port"), center_port())

    # ---- legacy ESP32 HTTP 桥 ----
    if env_str("ESP32_HOST"):
        _set(cfg, ("base", "esp32", "host"), env_str("ESP32_HOST"))

    # ---- 供节点/状态接口展示的拓扑快照 ----
    web = (cfg.get("edge") or {}).get("web") or {}
    health_http = (cfg.get("health") or {}).get("http") or {}
    remote = (cfg.get("vla_engine") or {}).get("remote") or {}
    _set(
        cfg,
        ("network",),
        {
            "edge_ip": edge_ip(),
            "edge_http_port": int(web.get("port") or edge_http_port()),
            "edge_stream_port": int(web.get("stream_port") or edge_stream_port()),
            "edge_health_port": int(health_http.get("port") or edge_health_port()),
            "center_ip": center_ip() or str(remote.get("host") or ""),
            "center_port": int(remote.get("port") or center_port()),
            "center_base_url": center_base_url(),
        },
    )
    return cfg


__all__ = [
    "ENV_FILE_VAR",
    "LINUX_ENV_FILE",
    "WINDOWS_ENV_FILE",
    "apply_network_env",
    "center_base_url",
    "center_ip",
    "center_port",
    "default_env_path",
    "edge_base_url",
    "edge_discovery_url",
    "edge_health_port",
    "edge_health_url",
    "edge_http_port",
    "edge_ip",
    "edge_params_url",
    "edge_stream_port",
    "env_int",
    "env_str",
    "load_env_file",
    "parse_env_file",
    "subnet",
]
