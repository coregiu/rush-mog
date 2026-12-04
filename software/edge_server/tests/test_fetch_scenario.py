"""取物场景纯逻辑测试：搜索 -> 抓取 -> 返航 -> 放置，以及机械臂缺失时降级。"""

from edge_server.core.pose_utils import Pose2D
from edge_server.core.scenarios import (
    FetchConfig,
    FetchObjectScenario,
    Intent,
    ScenarioContext,
    ScenarioEvent,
)
from edge_server.core.skills import SkillCatalog


def make_scenario(arm=False, delivery=Pose2D(0.0, 0.0, 0.0, "map")):
    cfg = FetchConfig()
    scenario = FetchObjectScenario(cfg, delivery_pose=delivery)
    catalog = SkillCatalog()
    if arm:
        catalog = SkillCatalog(
            config={
                "arm.pick": {"enabled": True, "endpoint": "/arm/pick"},
                "arm.place": {"enabled": True, "endpoint": "/arm/place"},
            }
        )
    ctx = ScenarioContext(skills=catalog)
    intent = Intent(
        "fetch",
        raw_text="给我拿一下杯子",
        target_label="cup",
        display_name="杯子",
    )
    return scenario, intent, ctx


def search_found(x=1.0, y=0.0):
    return ScenarioEvent(
        "search.result",
        {
            "found": True,
            "confidence": 0.9,
            "target_pose": {"x": x, "y": y, "yaw": 0.0, "frame_id": "map"},
            "approach_pose": {"x": x - 0.6, "y": y, "yaw": 0.0, "frame_id": "map"},
        },
    )


def test_fetch_without_arm_degrades_honestly():
    scenario, intent, ctx = make_scenario(arm=False)
    effects = scenario.start(intent, now=100.0, ctx=ctx)
    assert [effect.kind for effect in effects] == ["speak", "call"]
    assert effects[1].skill == "search.object"
    assert "杯子" in effects[0].text

    effects = scenario.handle_event(search_found(), now=101.0)
    texts = [effect.text for effect in effects if effect.text]
    assert texts == ["找到杯子了，但机械臂还没接入，我先停在它旁边。"]
    status = scenario.status(101.0)
    assert status["state"] == "failed"
    assert status["detail"] == "arm.pick unavailable"
    assert status["active"] is False


def test_fetch_full_flow_with_arm():
    scenario, intent, ctx = make_scenario(arm=True)
    scenario.start(intent, now=100.0, ctx=ctx)
    effects = scenario.handle_event(search_found(), now=101.0)
    assert [effect.skill for effect in effects] == ["arm.pick"]
    assert scenario.state.value == "picking"

    effects = scenario.handle_event(
        ScenarioEvent("skill.result", {"skill": "arm.pick", "ok": True}),
        now=102.0,
    )
    assert [effect.kind for effect in effects] == ["speak", "call"]
    assert effects[0].text == "拿到杯子了，给你送过去。"
    assert effects[1].skill == "navigation.navigate_to"
    assert effects[1].params["x"] == 0.0
    assert scenario.state.value == "returning"

    effects = scenario.handle_event(
        ScenarioEvent("nav.result", {"success": True}), now=103.0
    )
    assert [effect.skill for effect in effects] == ["arm.place"]
    assert scenario.state.value == "placing"

    effects = scenario.handle_event(
        ScenarioEvent("skill.result", {"skill": "arm.place", "ok": True}),
        now=104.0,
    )
    assert [effect.text for effect in effects] == ["杯子拿来了。"]
    status = scenario.status(105.0)
    assert status["state"] == "succeeded"
    assert status["active"] is False


def test_fetch_missing_target_and_no_delivery_pose():
    scenario, intent, ctx = make_scenario()
    intent = Intent("fetch", raw_text="给我拿一下", target_label="", display_name="")
    effects = scenario.start(intent, now=1.0, ctx=ctx)
    assert [effect.text for effect in effects] == [
        "你要我拿什么东西？请说，把某某拿给我。"
    ]
    assert scenario.active is False

    scenario, intent, ctx = make_scenario(arm=True, delivery=None)
    scenario.start(intent, now=10.0, ctx=ctx)
    scenario.handle_event(search_found(), now=11.0)
    effects = scenario.handle_event(
        ScenarioEvent("skill.result", {"skill": "arm.pick", "ok": True}),
        now=12.0,
    )
    assert "不知道要送到哪" in [effect.text for effect in effects if effect.text][0]
    assert scenario.state.value == "failed"


def test_fetch_cancel_and_failure():
    scenario, intent, ctx = make_scenario()
    scenario.start(intent, now=1.0, ctx=ctx)
    effects = scenario.cancel("canceled by user", now=2.0)
    assert scenario.state.value == "canceled"
    assert [effect.text for effect in effects if effect.text] == ["好的，不拿了。"]
    assert scenario.cancel("again", now=3.0) == []

    scenario, intent, ctx = make_scenario()
    scenario.start(intent, now=10.0, ctx=ctx)
    effects = scenario.handle_event(
        ScenarioEvent("search.result", {"found": False, "info": "search timeout"}),
        now=11.0,
    )
    assert [effect.text for effect in effects] == ["没找到杯子。"]
    assert scenario.state.value == "failed"


def test_fetch_missing_target_does_not_drop_active_task():
    scenario, intent, ctx = make_scenario()
    scenario.start(intent, now=1.0, ctx=ctx)
    assert scenario.active is True
    effects = scenario.start(
        Intent("fetch", raw_text="给我拿一下", target_label="", display_name=""),
        now=2.0,
        ctx=ctx,
    )
    assert scenario.active is True
    assert scenario.state.value == "searching"
    assert [effect.text for effect in effects] == ["你要我拿什么？当前取物任务继续。"]
