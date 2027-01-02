"""统一命令层单元测试：目录/参数校验/文本解析/路由（不依赖 ROS）。"""


import pytest

from edge_server.core.command import (
    CATALOG,
    LAYER_ATOMIC,
    LAYER_SCENARIO,
    CommandBatch,
    CommandError,
    CommandParser,
    CommandRequest,
    CommandRouter,
    catalog_payload,
    coerce_args,
    intent_from_command,
    legacy_request,
    parse_payload,
)
from edge_server.core.instruction_parser import InstructionParser


def make_parser():
    return CommandParser(
        {
            "object_labels": {
                "cup": ["杯子"],
                "slipper": ["拖鞋"],
                "person": ["人"],
            },
            "waypoints": {
                "kitchen": {"x": 1.2, "y": 0.8, "yaw": 0.0, "aliases": ["厨房"]}
            },
            "home_pose": [0.0, 0.0, 0.0],
        }
    )


# ------------------------------------------------------------------ catalog
def test_catalog_has_two_layers():
    atomic = [item for item in CATALOG.values() if item.layer == LAYER_ATOMIC]
    scenario = [item for item in CATALOG.values() if item.layer == LAYER_SCENARIO]
    assert len(atomic) >= 20
    assert len(scenario) == 7
    assert all(item.command.split(".")[0] in {
        "move", "vision", "camera", "nav", "map", "arm", "speech", "system"
    } for item in atomic)
    payload = catalog_payload()
    assert payload["count"] == len(CATALOG)
    layers = {item["layer"]: item for item in payload["layers"]}
    assert len(layers[LAYER_ATOMIC]["commands"]) == len(atomic)
    assert len(layers[LAYER_SCENARIO]["commands"]) == len(scenario)


def test_catalog_availability_override():
    payload = catalog_payload({"vision.detect.start": False})
    for layer in payload["layers"]:
        for item in layer["commands"]:
            if item["command"] == "vision.detect.start":
                assert item["available"] is False
    arm = next(
        item
        for layer in payload["layers"]
        for item in layer["commands"]
        if item["command"] == "arm.pick"
    )
    assert arm["available"] is False


# ------------------------------------------------------------------- args
def test_coerce_args_defaults_and_ranges():
    spec = CATALOG["move.forward"]
    assert coerce_args(spec, {}) == {"level": 0, "duration_ms": 0}
    assert coerce_args(spec, {"level": "3", "duration_ms": 2000}) == {
        "level": 3,
        "duration_ms": 2000,
    }
    with pytest.raises(CommandError) as exc:
        coerce_args(spec, {"level": 99})
    assert exc.value.code == "invalid_args"
    with pytest.raises(CommandError):
        coerce_args(spec, {"unknown": 1})


def test_coerce_args_omits_optional_none_defaults():
    # vision.detect.start 不传参数时不应把运行中的阈值重置成默认值
    assert coerce_args(CATALOG["vision.detect.start"], {}) == {}
    assert coerce_args(CATALOG["vision.detect.start"], {"conf": 0.4}) == {"conf": 0.4}


def test_coerce_args_required_enum_bool():
    with pytest.raises(CommandError):
        coerce_args(CATALOG["nav.goto"], {"x": 1.0})
    with pytest.raises(CommandError):
        coerce_args(CATALOG["scenario.mission"], {"mission_type": "fly"})
    args = coerce_args(CATALOG["scenario.mission"], {"save_map": "true"})
    assert args["save_map"] is True
    args = coerce_args(CATALOG["move.raw"], {"value": "19"})
    assert args["value"] == "19"


# ------------------------------------------------------------- payload parse
def test_parse_payload_single_and_batch():
    batch = parse_payload({"command": "move.stop", "source": "web"})
    assert len(batch.requests) == 1
    assert batch.requests[0].command == "move.stop"
    assert batch.requests[0].source == "web"
    assert batch.request_id
    assert batch.requests[0].request_id == batch.request_id

    batch = parse_payload(
        {
            "commands": [
                {"command": "move.stop"},
                {"command": "scenario.cancel"},
            ],
            "source": "api",
        }
    )
    assert [item.command for item in batch.requests] == ["move.stop", "scenario.cancel"]
    assert len({item.request_id for item in batch.requests}) == 2


def test_parse_payload_text_uses_parser():
    parser = make_parser()
    batch = parse_payload({"text": "帮我找一下拖鞋", "source": "voice"}, parser=parser)
    assert batch.text == "帮我找一下拖鞋"
    assert batch.parsed == "scenario.find"
    assert batch.requests[0].args["target"] == "slipper"


def test_parse_payload_rejects_unknown_and_empty():
    with pytest.raises(CommandError) as exc:
        parse_payload({"command": "no.such"})
    assert exc.value.code == "unknown_command"
    with pytest.raises(CommandError) as exc:
        parse_payload({})
    assert exc.value.code == "empty_command"
    with pytest.raises(CommandError):
        parse_payload({"command": "move.forward", "args": {"level": "x"}})


# ------------------------------------------------------------------ parser
def test_arm_commands_are_local_and_parse_text():
    for name in (
        "arm.home",
        "arm.joint",
        "arm.pose",
        "arm.gripper",
        "arm.stop",
        "arm.relax",
        "arm.status",
    ):
        assert CATALOG[name].target == "local"
        assert CATALOG[name].available is True
    # 自动抓取/放置仍未接入，保持诚实降级
    assert CATALOG["arm.pick"].available is False
    assert CATALOG["arm.place"].available is False

    parser = make_parser()
    assert parser.parse_text("机械臂回零").requests[0].command == "arm.home"
    assert parser.parse_text("夹爪张开").requests[0].args == {"action": "open"}
    assert parser.parse_text("夹爪闭合").requests[0].args == {"action": "close"}
    assert parser.parse_text("机械臂停止").requests[0].command == "arm.stop"
    assert parser.parse_text("松开机械臂").requests[0].command == "arm.relax"
    batch = parser.parse_text("机械臂 j1 到 90 度")
    assert batch.requests[0].command == "arm.joint"
    assert batch.requests[0].args == {"joint": "j1", "angle": 90}
    batch = parser.parse_text("机械臂夹爪 120")
    assert batch.requests[0].args == {"joint": "gripper", "angle": 120}

    # arm.pose 只保留调用方传入的关节，未传关节不覆盖
    assert coerce_args(CATALOG["arm.pose"], {"j1": 90, "gripper": 120}) == {
        "j1": 90.0,
        "gripper": 120.0,
    }


def test_parser_motion_and_stop():
    parser = make_parser()
    batch = parser.parse_text("前进")
    assert batch.requests[0].command == "move.forward"
    assert batch.requests[0].args["duration_ms"] == 2000
    assert parser.parse_text("左转").requests[0].command == "move.turn_left"
    assert parser.parse_text("向右平移").requests[0].command == "move.strafe_right"
    assert parser.parse_text("快一点").requests[0].command == "move.speed"


def test_parser_stop_is_global():
    parser = make_parser()
    # stop 一律是全局停止：底盘 + 导航 + 场景/搜索，不依赖活动场景状态回灌。
    for text in ("停", "停止", "全部停止", "stop", "stop all"):
        batch = parser.parse_text(text)
        assert [item.command for item in batch.requests] == [
            "move.stop",
            "nav.cancel",
            "scenario.cancel",
        ], text
    assert [item.command for item in parser.parse_text("停", has_active_scenario=True).requests] == [
        "move.stop",
        "nav.cancel",
        "scenario.cancel",
    ]


def test_parser_select_is_global_stop():
    parser = make_parser()
    # 实车习惯：select 键是 stop；语音“选择/select”同样走全局停止批。
    for text in ("选择", "select"):
        batch = parser.parse_text(text)
        assert [item.command for item in batch.requests] == [
            "move.stop",
            "nav.cancel",
            "scenario.cancel",
        ], text


def test_parser_cancel_phrases():
    parser = make_parser()
    for text in ("别找了", "停止跟随", "取消寻找"):
        batch = parser.parse_text(text)
        assert [item.command for item in batch.requests] == [
            "move.stop",
            "nav.cancel",
            "scenario.cancel",
        ]


def test_parser_button_words():
    parser = make_parser()
    batch = parser.parse_text("三角")
    assert batch.requests[0].command == "move.button"
    assert batch.requests[0].args == {"key": "triangle", "event": "press"}


def test_parser_scenarios():
    parser = make_parser()
    cases = {
        "帮我找一下拖鞋": ("scenario.find", "slipper"),
        "把杯子拿给我": ("scenario.fetch", "cup"),
        "跟着我": ("scenario.follow", "person"),
    }
    for text, (command, target) in cases.items():
        batch = parser.parse_text(text)
        assert batch.requests[0].command == command
        assert batch.requests[0].args["target"] == target


def test_parser_mission_and_unknown_place():
    parser = make_parser()
    batch = parser.parse_text("去厨房")
    assert batch.requests[0].command == "scenario.mission"
    assert batch.requests[0].args["mission_type"] == "navigate"
    assert batch.requests[0].args["waypoint"] == "kitchen"
    batch = parser.parse_text("去火星")
    assert batch.requests[0].command == "scenario.text"


def test_parser_text_fallback():
    parser = make_parser()
    batch = parser.parse_text("今天天气怎么样")
    assert batch.requests[0].command == "scenario.text"
    assert batch.requests[0].args["text"] == "今天天气怎么样"


def test_parser_rejects_empty_and_too_long():
    parser = make_parser()
    with pytest.raises(CommandError):
        parser.parse_text("   ")
    with pytest.raises(CommandError):
        parser.parse_text("找" * 201)


# ------------------------------------------------------------------ intent
def test_intent_from_command_find():
    parser = InstructionParser({"object_labels": {"slipper": ["拖鞋"]}})
    request = CommandRequest(
        "scenario.find", {"target": "slipper", "display_name": "拖鞋"}, request_id="r1"
    )
    intent = intent_from_command(request, parser)
    assert intent.kind == "find"
    assert intent.target_label == "slipper"
    assert intent.display_name == "拖鞋"


def test_intent_from_command_mission_and_cancel():
    parser = InstructionParser({"home_pose": [1.0, 2.0, 0.5]})
    mission = intent_from_command(
        CommandRequest(
            "scenario.mission",
            {"mission_type": "navigate", "x": 3.0, "y": 4.0, "yaw": 0.1},
        ),
        parser,
    )
    assert mission.kind == "navigate"
    assert mission.spec is not None
    assert (mission.spec.x, mission.spec.y) == (3.0, 4.0)

    home = intent_from_command(
        CommandRequest("scenario.mission", {"mission_type": "return_home"}), parser
    )
    assert (home.spec.x, home.spec.y, home.spec.yaw) == (1.0, 2.0, 0.5)

    cancel = intent_from_command(CommandRequest("scenario.cancel", {}), parser)
    assert cancel.kind == "cancel"


# ------------------------------------------------------------------ router
def _local_handler(request):
    if request.command == "move.stop":
        return {"message": "已停车", "data": {"body_command": "0"}}
    raise CommandError("invalid_args", "bad")


def _raise_handler(request):
    raise RuntimeError("boom")


def test_router_local_success_and_error():
    router = CommandRouter({"move.stop": _local_handler, "speech.say": _raise_handler})
    batch = CommandBatch(
        requests=[
            CommandRequest("move.stop", {}, "web", "r1"),
            CommandRequest("speech.say", {"text": "hi"}, "web", "r2"),
        ],
        request_id="batch-1",
        source="web",
    )
    payload = router.dispatch(batch)
    assert payload["status"] == "partial"
    assert payload["accepted"] is True
    assert payload["ok"] is False
    first, second = payload["results"]
    assert first["ok"] is True and first["data"]["body_command"] == "0"
    assert second["ok"] is False and second["error"]["code"] == "failed"
    assert router.get("r1")["status"] == "ok"
    assert len(router.recent(5)) == 2


def test_router_remote_forward_and_offline():
    forwarded = []

    def forward(requests):
        forwarded.extend(item.command for item in requests)
        return True

    router = CommandRouter({}, forward=forward)
    batch = CommandBatch(
        requests=[
            CommandRequest("scenario.find", {"target": "cup"}, "voice", "r1"),
            CommandRequest("move.stop", {}, "voice", "r2"),
        ],
        request_id="batch",
        source="voice",
    )
    payload = router.dispatch(batch)
    # scenario.find 没有本地 handler；move.stop 也没 handler -> not_configured
    assert forwarded == ["scenario.find"]
    assert payload["results"][0]["status"] == "forwarded"
    assert payload["results"][1]["error"]["code"] == "not_configured"
    assert payload["scenario_online"] is True

    # 场景离线：cancel 幂等跳过，find 明确 unavailable
    router = CommandRouter({}, forward=lambda requests: False)
    batch = CommandBatch(
        requests=[
            CommandRequest("scenario.find", {"target": "cup"}, "voice", "r3"),
            CommandRequest("scenario.cancel", {}, "voice", "r4"),
        ],
        request_id="batch-2",
    )
    payload = router.dispatch(batch)
    assert payload["results"][0]["status"] == "unavailable"
    assert payload["results"][0]["ok"] is False
    assert payload["results"][1]["status"] == "skipped"
    assert payload["results"][1]["ok"] is True
    assert payload["scenario_online"] is False


def test_router_note_result_updates_history():
    router = CommandRouter({}, forward=lambda requests: True)
    batch = CommandBatch(
        requests=[CommandRequest("scenario.find", {"target": "cup"}, "voice", "r1")],
        request_id="r1",
    )
    router.dispatch(batch)
    assert router.get("r1")["status"] == "forwarded"
    assert router.note_result(
        {"request_id": "r1", "ok": False, "status": "failed", "message": "没找到"}
    )
    item = router.get("r1")
    assert item["ok"] is False
    assert item["status"] == "failed"
    assert item["message"] == "没找到"
    assert router.get("missing") is None


def test_router_unknown_command():
    router = CommandRouter({})
    batch = CommandBatch(
        requests=[CommandRequest("no.such", {}, "api", "r1")], request_id="r1"
    )
    payload = router.dispatch(batch)
    assert payload["results"][0]["error"]["code"] == "unknown_command"


# ------------------------------------------------------------------ legacy
def test_legacy_request_mapping():
    request = legacy_request("button:up:down")
    assert request is not None
    assert request.command == "move.button"
    assert request.args == {"key": "up", "event": "down"}

    request = legacy_request("stick:left-analog:up:5")
    assert request.command == "move.stick"
    assert request.args["step"] == 5

    request = legacy_request("raw:19")
    assert request.command == "move.raw"
    assert request.args["value"] == "19"

    assert legacy_request("button:up") is None
    assert legacy_request("nonsense") is None
    assert legacy_request("raw:xyz") is None
