"""需求3（冗余清理/统一实现）回归测试。"""

import pytest

from edge_server.core.body_drive import BodyDriveConfig, twist_to_body_command
from edge_server.core.body_protocol import BodyProtocol, CommandCodec
from edge_server.core.skills import SkillCatalog
from edge_server.core.scenarios import ScenarioBase, ScenarioStatus
from edge_server.edge_control import button_command, stick_command
from edge_server.utils.coerce import (
    as_bool,
    clamp_float,
    clamp_int,
    flag,
    int_or,
    num,
)


def test_coerce_helpers():
    assert int_or("42", 0) == 42
    assert int_or("bad", 7) == 7
    assert num({"x": "1.5"}, "x", 0.0) == 1.5
    assert num({}, "x", 2.0) == 2.0
    assert flag({"x": "yes"}, "x", False) is True
    assert flag({"x": "off"}, "x", True) is False
    assert as_bool(1) is True
    assert as_bool("maybe") is False
    with pytest.raises(ValueError):
        as_bool("maybe", strict=True)
    assert clamp_float("2.5", 0.0, 0.0, 2.0, "x") == 2.0
    assert clamp_int("2.9", 0, 0, 10, "x") == 2
    with pytest.raises(ValueError):
        clamp_int("bad", 0, 0, 10, "x")


def test_body_protocol_is_single_codec():
    assert CommandCodec is BodyProtocol
    assert button_command("up", "down") == BodyProtocol.button_command("up", "down")
    assert stick_command("left-analog", "up", "5") == BodyProtocol.stick_command(
        "left-analog", "up", "5"
    )
    cfg = BodyDriveConfig()
    assert twist_to_body_command(0.2, 0.0, 0.0, cfg) == BodyProtocol.translation_command(
        0.2,
        0.0,
        max_linear=cfg.max_linear,
        deadband_linear=cfg.deadband_linear,
        max_level=cfg.max_level,
    )
    assert BodyProtocol.encode("1", 5) == "15"
    assert BodyProtocol.encode("0", 5) == "0"


def test_default_skill_catalog_only_declares_executable_skills():
    catalog = SkillCatalog()
    assert set(catalog.available_skills()) == {
        "speech.say",
        "mapping.control",
        "search.object",
        "search.explore",
        "navigation.navigate_to",
        "task.mission",
    }
    # 未实现的传感器 topic/机械臂/急停不再伪装成可执行 skill 契约。
    for missing in (
        "arm.pick",
        "arm.place",
        "perception.targets",
        "localization.pose",
        "map.info",
        "safety.emergency_stop",
    ):
        assert not catalog.has(missing)


def test_scenario_status_model_and_base_cancel():
    class Demo(ScenarioBase):
        name = "demo"
        cancel_default_speech = "停止"

    demo = Demo()
    payload = ScenarioStatus(
        "find_object",
        "searching",
        True,
        target_label="slipper",
        extra={"explored_ratio": 0.2},
    ).to_dict()
    assert payload["scenario"] == "find_object"
    assert payload["state"] == "searching"
    assert payload["explored_ratio"] == 0.2

    # 非 active 场景取消不产生副作用。
    assert demo.cancel("user", now=1.0) == []


def test_action_goal_factory_fields():
    pytest.importorskip("custom_msgs")
    from edge_server.core.action_goals import (
        ActionGoalDefaults,
        build_action_goal,
        build_explore_goal,
        build_navigate_goal,
        build_search_object_goal,
    )
    from edge_server.core.pose_utils import Pose2D

    defaults = ActionGoalDefaults()
    search = build_search_object_goal(
        task_id="t1",
        target_label="cup",
        min_confidence=defaults.search_min_confidence,
        max_duration=defaults.search_max_duration,
        standoff_distance=defaults.search_standoff_distance,
        stop_on_target=True,
    )
    assert search.task_id == "t1"
    assert search.target_label == "cup"
    assert search.min_confidence == 0.5
    assert search.standoff_distance == 0.6
    assert search.stop_on_target is True

    explore = build_explore_goal(mission_id="m1")
    assert explore.mission_id == "m1"
    assert explore.target_coverage == 0.9

    nav = build_navigate_goal(
        target_pose=Pose2D(1.0, 2.0, 0.3, "map"), goal_id="g1"
    )
    assert nav.goal_id == "g1"
    assert nav.tolerance_xy == 0.20
    assert nav.tolerance_yaw == 0.35
    assert nav.target_pose.pose.position.x == 1.0

    built = build_action_goal(
        "search.object",
        {"task_id": "t2", "target_label": "bottle", "stop_on_target": True},
        defaults=defaults,
    )
    assert built.task_id == "t2"
    assert built.target_label == "bottle"
    assert built.stop_on_target is True
    with pytest.raises(ValueError):
        build_action_goal("unknown.skill", {})
