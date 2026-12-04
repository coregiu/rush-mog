"""L3 场景框架纯逻辑测试：技能目录、意图路由、运行时生命周期。"""

from edge_server.core.instruction_parser import InstructionParser
from edge_server.core.scenarios import (
    FindObjectConfig,
    FindObjectScenario,
    FollowConfig,
    FollowPersonScenario,
    FetchConfig,
    FetchObjectScenario,
    IntentRouter,
    ScenarioEvent,
    ScenarioRuntime,
    VoiceIntentResolver,
)
from edge_server.core.skills import SkillCatalog


def make_parser():
    return InstructionParser(
        {
            "object_labels": {
                "cup": ["杯子", "水杯", "cup", "mug"],
                "bottle": ["瓶子", "水瓶", "矿泉水", "bottle", "water bottle"],
                "slipper": ["拖鞋", "鞋子", "slipper", "slippers"],
                "person": ["人", "人员", "person"],
            },
            "waypoints": {
                "kitchen": {"x": 1.2, "y": 0.8, "yaw": 0.0, "aliases": ["厨房"]}
            },
            "home_pose": [0.0, 0.0, 0.0],
        }
    )


def make_runtime(catalog=None, enabled=None):
    parser = make_parser()
    router = IntentRouter(parser, VoiceIntentResolver(parser))
    scenario_cfg = FindObjectConfig(max_duration_sec=300.0)
    scenarios = [
        FindObjectScenario(scenario_cfg, router.resolver),
        FollowPersonScenario(FollowConfig(), "你"),
        FetchObjectScenario(FetchConfig()),
    ]
    return ScenarioRuntime(
        scenarios,
        router,
        catalog or SkillCatalog(),
        enabled=enabled,
    ), router, parser


# ------------------------------------------------------------------ skills
def test_skill_catalog_defaults_and_overrides():
    catalog = SkillCatalog()
    assert catalog.has("search.object")
    assert catalog.has("navigation.navigate_to")
    assert not catalog.has("arm.pick")
    assert catalog.missing(["search.object", "arm.pick"]) == ["arm.pick"]

    enabled = SkillCatalog(
        config={
            "arm.pick": {"enabled": True, "endpoint": "/arm/pick"},
            "navigation.navigate_to": {"enabled": False},
        }
    )
    assert enabled.has("arm.pick")
    assert not enabled.has("navigation.navigate_to")
    snapshot = enabled.as_dict()
    assert snapshot["arm.pick"]["available"] is True
    assert snapshot["navigation.navigate_to"]["available"] is False


# ------------------------------------------------------------------ router
def test_intent_router_find_follow_fetch_cancel_mission():
    router = IntentRouter(make_parser())

    intent = router.resolve("帮我找一下拖鞋")
    assert intent.kind == "find"
    assert intent.target_label == "slipper"
    assert intent.display_name == "拖鞋"

    intent = router.resolve("跟着我")
    assert intent.kind == "follow"
    assert intent.target_label == "person"

    assert router.resolve("别跟了").kind == "cancel"
    assert router.resolve("别找了").kind == "cancel"
    assert router.resolve("停下").kind == "cancel"

    intent = router.resolve("给我拿一下杯子")
    assert intent.kind == "fetch"
    assert intent.target_label == "cup"
    assert intent.display_name == "杯子"

    intent = router.resolve("把桌上的矿泉水拿给我")
    assert intent.kind == "fetch"
    assert intent.target_label == "bottle"

    intent = router.resolve("bring me my slippers")
    assert intent.kind == "fetch"
    assert intent.target_label == "slipper"

    intent = router.resolve("建图")
    assert intent.kind == "map"
    assert intent.spec is not None and intent.spec.mission_type == "map"

    intent = router.resolve("去厨房")
    assert intent.kind == "navigate"
    assert intent.spec is not None and intent.spec.waypoint == "kitchen"

    assert router.resolve("前进").kind == "ignore"


# ----------------------------------------------------------------- runtime
def test_runtime_find_flow_and_status():
    runtime, _, _ = make_runtime()

    effects = runtime.handle_text("帮我找一下拖鞋", now=10.0)
    assert [effect.kind for effect in effects] == ["speak", "start_search"]
    assert runtime.status(10.0)["scenario"] == "find_object"
    assert runtime.status(10.0)["state"] == "searching"
    assert runtime.status(10.0)["active"] is True

    effects = runtime.handle_event(
        ScenarioEvent(
            "search.status",
            {
                "state": "confirming",
                "target_label": "slipper",
                "detail": "candidate",
                "explored_ratio": 0.2,
                "best_confidence": 0.7,
            },
        ),
        now=11.0,
    )
    assert [effect.text for effect in effects] == ["好像看到拖鞋了，我确认一下。"]

    effects = runtime.handle_event(
        ScenarioEvent(
            "search.result",
            {
                "found": True,
                "info": "target reached",
                "confidence": 0.9,
                "distance_m": 0.62,
            },
        ),
        now=12.0,
    )
    assert [effect.text for effect in effects] == ["找到拖鞋了，就在前面大约60厘米。"]
    status = runtime.status(13.0)
    assert status["state"] == "succeeded"
    assert status["active"] is False
    assert status["last_dispatch"] == "find"

    # 终态后的迟到结果不能改变状态，也不能播报。
    assert runtime.handle_event(
        ScenarioEvent("search.result", {"found": False, "info": "late"}),
        now=14.0,
    ) == []


def test_runtime_cancel_supersede_and_emergency():
    runtime, _, _ = make_runtime()
    runtime.handle_text("帮我找拖鞋", now=1.0)

    effects = runtime.handle_text("跟着我", now=2.0)
    kinds = [effect.kind for effect in effects]
    assert "cancel_search" in kinds
    assert kinds[-2:] == ["speak", "call"]
    assert runtime.status(2.0)["scenario"] == "follow_person"

    effects = runtime.handle_event(
        ScenarioEvent("safety", {"emergency_stop": True}), now=3.0
    )
    texts = [effect.text for effect in effects if effect.text]
    assert texts == ["已急停，停止跟随。"]
    status = runtime.status(3.0)
    assert status["state"] == "canceled"
    assert status["active"] is False
    assert status["last_dispatch"] == "emergency"

    effects = runtime.handle_text("跟着我", now=4.0)
    assert [effect.text for effect in effects] == ["急停中，暂时不能执行场景指令。"]


def test_runtime_cancel_without_active_and_mission():
    runtime, _, _ = make_runtime()
    assert runtime.handle_text("别找了", now=1.0) == []

    effects = runtime.handle_text("建图", now=2.0)
    assert len(effects) == 1
    assert effects[0].kind == "mission"
    assert effects[0].params["mission_type"] == "map"
    assert runtime.status(2.0)["last_dispatch"] == "mission"


def test_runtime_ignore_hint_and_disabled_scenario():
    runtime, _, _ = make_runtime(enabled=["find_object"])
    effects = runtime.handle_text("前进", source="text", now=1.0)
    assert [effect.text for effect in effects] == [
        "这条指令不是场景任务，请换一种说法。"
    ]
    assert runtime.handle_text("前进", source="voice", now=2.0) == []

    effects = runtime.handle_text("跟着我", now=3.0)
    assert effects[0].kind == "speak"
    assert "没有启用" in effects[0].text
    assert runtime.status(3.0)["last_dispatch"] == "disabled"


def test_runtime_missing_required_skill():
    runtime, _, _ = make_runtime(
        catalog=SkillCatalog(config={"search.object": {"enabled": False}})
    )
    effects = runtime.handle_text("帮我找拖鞋", now=1.0)
    assert effects[0].kind == "speak"
    assert "缺少能力" in effects[0].text
    assert runtime.status(1.0)["active"] is False
    assert runtime.status(1.0)["last_dispatch"] == "unavailable"


def test_runtime_empty_enabled_list_disables_all():
    runtime, _, _ = make_runtime(enabled=[])
    effects = runtime.handle_text("帮我找拖鞋", now=1.0)
    assert effects[0].kind == "speak"
    assert "没有启用" in effects[0].text
