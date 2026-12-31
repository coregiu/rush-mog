"""配置继承测试（不依赖 ROS 运行时）。"""

import pytest

from edge_server.utils.config import deep_merge, load_config_file


def write_yaml(path, body):
    path.write_text(body, encoding="utf-8")
    return path


def test_basic_extends_and_deep_merge(tmp_path):
    base = write_yaml(
        tmp_path / "base.yaml",
        """
edge_server:
  base:
    port: /dev/ttyUSB0
    baud: 115200
    geometry:
      wheel_radius: 0.0625
      signs: [-1, 1, -1, 1]
  health:
    expected_nodes: [a, b, c]
    devices:
      lidar: {topic: /scan, required: true}
""",
    )
    child = write_yaml(
        tmp_path / "sim.yaml",
        """
edge_server:
  extends: base.yaml
  base:
    port: /tmp/rush-mog-body
    geometry:
      wheel_radius: 0.07
  health:
    expected_nodes: [a, c]
    devices:
      lidar: {topic: /sim_scan}
""",
    )

    cfg = load_config_file(str(child))
    assert cfg["base"]["port"] == "/tmp/rush-mog-body"
    assert cfg["base"]["baud"] == 115200
    assert cfg["base"]["geometry"]["wheel_radius"] == 0.07
    # 未覆盖的列表保留 base 值
    assert cfg["base"]["geometry"]["signs"] == [-1, 1, -1, 1]
    assert cfg["health"]["expected_nodes"] == ["a", "c"]
    assert cfg["health"]["devices"]["lidar"]["topic"] == "/sim_scan"
    assert cfg["health"]["devices"]["lidar"]["required"] is True
    assert "extends" not in cfg
    assert base.exists()


def test_extends_cycle_raises(tmp_path):
    a = write_yaml(
        tmp_path / "a.yaml",
        "edge_server:\n  extends: b.yaml\n  value: a\n",
    )
    write_yaml(
        tmp_path / "b.yaml",
        "edge_server:\n  extends: a.yaml\n  value: b\n",
    )
    with pytest.raises(ValueError, match="cycle"):
        load_config_file(str(a))


def test_repo_debug_and_sim_extend_robot():
    from pathlib import Path

    config_dir = Path(__file__).resolve().parents[1] / "edge_server" / "config"
    robot = load_config_file(str(config_dir / "robot.yaml"))
    debug = load_config_file(str(config_dir / "debug.yaml"))
    sim = load_config_file(str(config_dir / "sim.yaml"))

    assert debug["sensor_topics"]["image"] == "/edge/video"
    assert debug["sensor_topics"]["laser"] == "/edge/radar"
    assert debug["sensor_topics"]["odom"] == "/robot/odometry"
    assert debug["sensor_topics"]["joint_states"] == "/robot/joint_states"
    assert debug["base"]["enabled"] is False
    assert debug["base"]["port"] == robot["base"]["port"]
    assert debug["health"]["devices"]["camera"]["topic"] == "/edge/video"

    assert sim["base"]["port"] == "/tmp/rush-mog-body"
    assert sim["vla_engine"]["backend"] == "stub"
    assert "extends" not in debug
    assert "extends" not in sim


def test_robot_yaml_contains_external_ros_param_blocks():
    import yaml
    from pathlib import Path

    config_path = (
        Path(__file__).resolve().parents[1] / "edge_server" / "config" / "robot.yaml"
    )
    raw = yaml.safe_load(config_path.read_text(encoding="utf-8"))
    for node in (
        "edge_server",
        "ekf_filter_node",
        "slam_toolbox",
        "amcl",
        "bt_navigator",
        "controller_server",
        "planner_server",
        "velocity_smoother",
    ):
        assert "ros__parameters" in raw[node], node
    assert raw["ekf_filter_node"]["ros__parameters"]["two_d_mode"] is True
    assert raw["slam_toolbox"]["ros__parameters"]["scan_topic"] == "/scan"
    assert raw["amcl"]["ros__parameters"]["base_frame_id"] == "base_link"
    assert raw["edge_server"]["ros__parameters"]["base"]["enabled"] is True


def test_deep_merge_does_not_mutate_inputs():
    base = {"a": {"x": 1, "lst": [1, 2]}, "b": 2}
    overlay = {"a": {"x": 3}, "c": 4}
    merged = deep_merge(base, overlay)
    assert merged == {"a": {"x": 3, "lst": [1, 2]}, "b": 2, "c": 4}
    assert base == {"a": {"x": 1, "lst": [1, 2]}, "b": 2}
    assert overlay == {"a": {"x": 3}, "c": 4}
