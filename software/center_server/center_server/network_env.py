"""统一网络环境变量：部署前分配 IP，运行时从 env/env 文件加载。

仓库里的任何运行时代码都**不再写死现场 IP**。部署前先把拓扑写进系统级
env 文件（或直接导出环境变量），服务启动时统一读取：

- Linux：``/etc/rush-mog-center/rush-mog.env``（systemd ``EnvironmentFile``）
- Windows：``C:\\ProgramData\\rush-mog-center\\rush-mog.env``（安装/启动脚本读取）
- 自定义：``RUSH_MOG_ENV_FILE=/path/to/file``

优先级：**进程环境变量 > env 文件 > 代码默认值**。env 文件只做
``setdefault`` 注入，systemd ``EnvironmentFile`` 已注入的值不会被覆盖。

核心变量（完整模板见 ``software/tools/rush-mog.env.example``）：

==========================  ==========================================
``EDGE_SERVER_IP``          树莓派 Edge Server 固定 IP（安装前分配）
``EDGE_SERVER_HTTP_PORT``   Edge 网页/API 端口（默认 80）
``EDGE_SERVER_STREAM_PORT`` Edge MJPEG 端口（默认 8080）
``EDGE_SERVER_HEALTH_PORT`` Edge ROS 健康网关端口（默认 8090）
``CENTER_SERVER_IP``        Center Server 固定 IP（安装前分配）
``CENTER_SERVER_PORT``      Center HTTP 端口（默认 8000）
==========================  ==========================================
"""

from __future__ import annotations

import logging
import os
import re
from pathlib import Path
from typing import Dict, Mapping, Optional

LOGGER = logging.getLogger("center_server.network_env")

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

    values: Mapping[str, str] = {}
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
        # 同名后出现的值覆盖先出现的值；展开时可见文件内已定义的键。
        values = {**parsed, **os.environ}
        parsed[key] = _expand(value, values)
    return parsed


def load_env_file(
    path: str | os.PathLike[str] | None = None,
    *,
    override: bool = False,
) -> Optional[Path]:
    """加载 env 文件到 ``os.environ``。

    - 默认路径不存在时静默返回 ``None``（本地开发/测试无需 env 文件）；
    - 通过 ``RUSH_MOG_ENV_FILE`` 显式指定但文件不存在时抛 ``FileNotFoundError``；
    - ``override=False`` 时进程环境优先，不覆盖已有值；
    - systemd 已以 root 读取 ``chmod 600`` 文件时，本进程可能无读权限；
      此时若进程环境已注入拓扑则直接跳过，不阻塞服务启动。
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


def center_ip() -> str:
    return env_str("CENTER_SERVER_IP") or env_str("CENTER_SERVER_PUBLIC_HOST")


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
    return f"http://{host}:{env_int('EDGE_SERVER_HEALTH_PORT', 8090)}/ros/health"


def edge_params_url() -> str:
    explicit = env_str("EDGE_SERVER_PARAMS_URL")
    if explicit:
        return explicit
    host = env_str("EDGE_SERVER_HEALTH_HOST", "127.0.0.1") or "127.0.0.1"
    return f"http://{host}:{env_int('EDGE_SERVER_HEALTH_PORT', 8090)}/ros/params"


def center_base_url() -> str:
    """Center Server 基地址：``CENTER_SERVER_URL`` 优先，否则由 IP/端口拼装。"""

    explicit = env_str("CENTER_SERVER_URL")
    if explicit:
        return explicit.rstrip("/")
    host = center_ip()
    if not host:
        return ""
    return f"http://{host}:{center_port()}"


def subnet(default_prefix: int = 24) -> str:
    """现场子网（安装脚本做防火墙/AP 校验）；未配置时从 Edge IP 推导 /24。"""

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


__all__ = [
    "ENV_FILE_VAR",
    "LINUX_ENV_FILE",
    "WINDOWS_ENV_FILE",
    "center_base_url",
    "center_ip",
    "center_port",
    "default_env_path",
    "edge_base_url",
    "edge_discovery_url",
    "edge_health_url",
    "edge_http_port",
    "edge_ip",
    "edge_params_url",
    "env_int",
    "env_str",
    "load_env_file",
    "parse_env_file",
    "subnet",
]
