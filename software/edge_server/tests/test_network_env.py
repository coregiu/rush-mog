"""统一网络环境变量：Edge 配置映射。"""

from __future__ import annotations

import os

import pytest

from edge_server.utils.network_env import apply_network_env, load_env_file

_ENV_KEYS = (
    "EDGE_SERVER_IP",
    "EDGE_SERVER_HTTP_PORT",
    "EDGE_SERVER_STREAM_PORT",
    "EDGE_SERVER_HEALTH_PORT",
    "EDGE_SERVER_URL",
    "EDGE_SERVER_DISCOVERY_URL",
    "EDGE_SERVER_HEALTH_URL",
    "EDGE_SERVER_PARAMS_URL",
    "CENTER_SERVER_IP",
    "CENTER_SERVER_PORT",
)


@pytest.fixture(autouse=True)
def _restore_env():
    """load_env_file 会直接写 os.environ，测试结束要还原。"""

    saved = {name: os.environ.get(name) for name in _ENV_KEYS}
    yield
    for name, value in saved.items():
        if value is None:
            os.environ.pop(name, None)
        else:
            os.environ[name] = value


def _base_cfg() -> dict:
    return {
        "edge": {
            "web": {"host": "0.0.0.0", "port": 80, "stream_port": 8080},
            "ros_health_url": "",
            "ros_params_url": "",
        },
        "health": {"http": {"host": "127.0.0.1", "port": 8090}},
        "vla_engine": {"remote": {"discovery_url": "", "host": "", "port": 8000}},
        "base": {},
    }


def test_apply_network_env_overrides_ports_and_center(tmp_path, monkeypatch):
    path = tmp_path / "rush-mog.env"
    path.write_text(
        "EDGE_SERVER_IP=10.20.30.40\n"
        "EDGE_SERVER_HTTP_PORT=8080\n"
        "EDGE_SERVER_STREAM_PORT=8082\n"
        "EDGE_SERVER_HEALTH_PORT=8091\n"
        "CENTER_SERVER_IP=10.20.30.41\n"
        "CENTER_SERVER_PORT=9000\n",
        encoding="utf-8",
    )
    for name in (
        "EDGE_SERVER_BIND_HOST",
        "EDGE_SERVER_HEALTH_BIND_HOST",
        "EDGE_SERVER_DISCOVERY_URL",
        "EDGE_SERVER_HEALTH_URL",
        "EDGE_SERVER_PARAMS_URL",
    ):
        monkeypatch.delenv(name, raising=False)

    load_env_file(path)
    cfg = apply_network_env(_base_cfg())

    assert cfg["edge"]["web"]["port"] == 8080
    assert cfg["edge"]["web"]["stream_port"] == 8082
    assert cfg["health"]["http"]["port"] == 8091
    assert cfg["edge"]["ros_health_url"] == "http://127.0.0.1:8091/ros/health"
    assert cfg["edge"]["ros_params_url"] == "http://127.0.0.1:8091/ros/params"
    assert cfg["vla_engine"]["remote"]["discovery_url"] == (
        "http://10.20.30.40:8080/api/center"
    )
    assert cfg["vla_engine"]["remote"]["host"] == "10.20.30.41"
    assert cfg["vla_engine"]["remote"]["port"] == 9000
    assert cfg["network"]["edge_ip"] == "10.20.30.40"
    assert cfg["network"]["center_base_url"] == "http://10.20.30.41:9000"


def test_apply_network_env_keeps_yaml_when_env_absent(monkeypatch):
    for name in (
        "EDGE_SERVER_IP",
        "EDGE_SERVER_HTTP_PORT",
        "EDGE_SERVER_STREAM_PORT",
        "EDGE_SERVER_HEALTH_PORT",
        "CENTER_SERVER_IP",
        "CENTER_SERVER_PORT",
        "EDGE_SERVER_URL",
        "EDGE_SERVER_DISCOVERY_URL",
    ):
        monkeypatch.delenv(name, raising=False)

    cfg = apply_network_env(_base_cfg())
    assert cfg["edge"]["web"]["port"] == 80
    assert cfg["edge"]["web"]["stream_port"] == 8080
    assert cfg["health"]["http"]["port"] == 8090
    assert cfg["vla_engine"]["remote"]["discovery_url"] == ""
    assert cfg["vla_engine"]["remote"]["host"] == ""
