"""统一网络环境变量：解析、优先级、Center 配置映射。"""

from __future__ import annotations

import os

import pytest

from center_server.config import ConfigError, load_config
from center_server.network_env import parse_env_file
from center_server import network_env

_ENV_KEYS = (
    "EDGE_SERVER_IP",
    "EDGE_SERVER_HTTP_PORT",
    "EDGE_SERVER_URL",
    "CENTER_SERVER_IP",
    "CENTER_SERVER_PORT",
    "CENTER_SERVER_EDGE_URL",
    "CENTER_SERVER_PUBLIC_HOST",
)


@pytest.fixture(autouse=True)
def _restore_env():
    """load_env_file 会直接写 os.environ，测试结束要还原，避免污染其他用例。"""

    saved = {name: os.environ.get(name) for name in _ENV_KEYS}
    yield
    for name, value in saved.items():
        if value is None:
            os.environ.pop(name, None)
        else:
            os.environ[name] = value


def _write_env(tmp_path, text: str) -> str:
    path = tmp_path / "rush-mog.env"
    path.write_text(text, encoding="utf-8")
    return str(path)


def test_parse_env_file_expands_previous_values(tmp_path):
    path = _write_env(
        tmp_path,
        """
# comment
export EDGE_SERVER_IP = '10.1.2.3'
EDGE_SERVER_HTTP_PORT=8080
EDGE_SERVER_URL="http://${EDGE_SERVER_IP}:${EDGE_SERVER_HTTP_PORT}"
""",
    )
    values = parse_env_file(path)
    assert values["EDGE_SERVER_IP"] == "10.1.2.3"
    assert values["EDGE_SERVER_HTTP_PORT"] == "8080"
    assert values["EDGE_SERVER_URL"] == "http://10.1.2.3:8080"


def test_center_config_builds_edge_url_from_env(tmp_path, monkeypatch):
    path = _write_env(
        tmp_path,
        "EDGE_SERVER_IP=10.1.2.3\n"
        "EDGE_SERVER_HTTP_PORT=8080\n"
        "CENTER_SERVER_IP=10.1.2.4\n"
        "CENTER_SERVER_PORT=9000\n",
    )
    monkeypatch.setenv(network_env.ENV_FILE_VAR, path)
    for name in (
        "CENTER_SERVER_EDGE_URL",
        "CENTER_SERVER_PUBLIC_HOST",
        "EDGE_SERVER_URL",
    ):
        monkeypatch.delenv(name, raising=False)

    cfg = load_config(None)
    assert cfg["handshake"]["edge_url"] == "http://10.1.2.3:8080"
    assert cfg["handshake"]["public_host"] == "10.1.2.4"


def test_process_env_wins_over_env_file(tmp_path, monkeypatch):
    path = _write_env(
        tmp_path,
        "EDGE_SERVER_IP=10.1.2.3\nCENTER_SERVER_IP=10.1.2.4\n",
    )
    monkeypatch.setenv(network_env.ENV_FILE_VAR, path)
    monkeypatch.setenv("EDGE_SERVER_IP", "10.9.9.9")
    for name in ("CENTER_SERVER_EDGE_URL", "EDGE_SERVER_URL"):
        monkeypatch.delenv(name, raising=False)

    cfg = load_config(None)
    assert cfg["handshake"]["edge_url"].startswith("http://10.9.9.9")


def test_explicit_edge_url_still_wins(tmp_path, monkeypatch):
    path = _write_env(
        tmp_path,
        "EDGE_SERVER_IP=10.1.2.3\nCENTER_SERVER_IP=10.1.2.4\n",
    )
    monkeypatch.setenv(network_env.ENV_FILE_VAR, path)
    monkeypatch.setenv("CENTER_SERVER_EDGE_URL", "http://10.8.8.8:81")

    cfg = load_config(None)
    assert cfg["handshake"]["edge_url"] == "http://10.8.8.8:81"


def test_missing_explicit_env_file_is_an_error(tmp_path, monkeypatch):
    monkeypatch.setenv(network_env.ENV_FILE_VAR, str(tmp_path / "missing.env"))
    monkeypatch.delenv("EDGE_SERVER_IP", raising=False)
    with pytest.raises(ConfigError):
        load_config(None)
