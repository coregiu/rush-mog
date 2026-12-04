"""跟随场景纯逻辑测试：搜索 -> 锁定 -> 导航保持距离 -> 跟丢重搜。"""

from edge_server.core.scenarios import (
    FollowConfig,
    FollowPersonScenario,
    Intent,
    ScenarioContext,
    ScenarioEvent,
)
from edge_server.core.skills import SkillCatalog


def make_scenario(**overrides):
    cfg = FollowConfig(**overrides)
    scenario = FollowPersonScenario(cfg, "你")
    ctx = ScenarioContext(skills=SkillCatalog())
    intent = Intent(
        "follow",
        raw_text="跟着我",
        target_label="person",
        display_name="你",
    )
    return scenario, intent, ctx


def target(x, y, now_track="trk_1"):
    return ScenarioEvent(
        "targets",
        {
            "observations": [
                {
                    "label": "person",
                    "track_id": now_track,
                    "confidence": 0.9,
                    "x": x,
                    "y": y,
                    "frame_id": "map",
                }
            ]
        },
    )


def pose(x, y):
    return ScenarioEvent(
        "pose", {"pose": {"x": x, "y": y, "yaw": 0.0, "frame_id": "map"}}
    )


def test_follow_start_search_and_confirm_target():
    scenario, intent, ctx = make_scenario()
    effects = scenario.start(intent, now=100.0, ctx=ctx)
    assert [effect.kind for effect in effects] == ["speak", "call"]
    assert effects[0].text == "好的，我来跟着你。"
    assert effects[1].skill == "search.object"
    assert effects[1].params["target_label"] == "person"
    assert scenario.active

    effects = scenario.handle_event(
        ScenarioEvent("search.status", {"state": "approaching"}), now=101.0
    )
    assert [effect.text for effect in effects] == ["看到你了，我马上跟过来。"]
    assert scenario.handle_event(
        ScenarioEvent("search.status", {"state": "approaching"}), now=101.5
    ) == []

    # base_link 观测只能证明“看见”，不能直接当 map 目标。
    scenario.handle_event(
        ScenarioEvent(
            "targets",
            {
                "observations": [
                    {
                        "label": "person",
                        "track_id": "trk_1",
                        "confidence": 0.9,
                        "x": 0.5,
                        "y": 0.0,
                        "frame_id": "base_link",
                    }
                ]
            },
        ),
        now=102.0,
    )
    assert scenario.state.value == "searching"

    assert scenario.handle_event(target(2.0, 0.0), now=102.5) == []
    effects = scenario.handle_event(target(2.0, 0.0), now=103.0)
    assert effects[0].kind == "cancel"
    assert effects[0].skill == "search.object"
    assert [effect.text for effect in effects if effect.text] == [
        "看到你了，跟上了。"
    ]
    assert scenario.state.value == "following"


def test_follow_nav_goal_hold_and_replan():
    scenario, intent, ctx = make_scenario()
    scenario.start(intent, now=100.0, ctx=ctx)
    scenario.handle_event(target(2.0, 0.0), now=101.0)
    scenario.handle_event(target(2.0, 0.0), now=101.5)
    scenario.handle_event(pose(0.0, 0.0), now=101.6)
    assert scenario.state.value == "following"

    effects = scenario.tick(101.7)
    assert len(effects) == 1 and effects[0].skill == "navigation.navigate_to"
    assert effects[0].params["x"] == 0.8
    assert effects[0].params["y"] == 0.0
    assert scenario.status(101.7)["nav_active"] is True

    # 导航在进行中，重复 tick 不应重复发目标。
    assert scenario.tick(102.0) == []

    assert scenario.handle_event(
        ScenarioEvent("nav.result", {"success": True, "info": "reached"}),
        now=103.0,
    ) == []
    # 到达 standoff 且人没明显移动：保持距离，不反复发 goal。
    assert scenario.tick(103.5) == []

    # 人走到 (3.5, 1.0)，目标点变化超过 replan_distance -> 重新导航。
    scenario.handle_event(target(3.5, 1.0), now=104.0)
    effects = scenario.tick(104.1)
    assert len(effects) == 1 and effects[0].skill == "navigation.navigate_to"
    assert effects[0].params["x"] > 2.0


def test_follow_lost_reacquire_and_cancel():
    scenario, intent, ctx = make_scenario(lost_timeout_sec=3.0)
    scenario.start(intent, now=100.0, ctx=ctx)
    scenario.handle_event(target(2.0, 0.0), now=101.0)
    scenario.handle_event(target(2.0, 0.0), now=101.5)
    scenario.handle_event(pose(0.0, 0.0), now=101.6)
    scenario.tick(101.7)

    effects = scenario.tick(106.0)
    assert scenario.state.value == "lost"
    assert effects[0].skill == "navigation.navigate_to"
    assert effects[0].kind == "cancel"
    assert effects[-1].text == "跟丢了，我正在找你。"
    assert any(effect.skill == "search.object" for effect in effects)

    effects = scenario.handle_event(
        ScenarioEvent(
            "search.result",
            {
                "found": True,
                "confidence": 0.8,
                "target_pose": {"x": 2.5, "y": 0.0, "yaw": 0.0, "frame_id": "map"},
            },
        ),
        now=107.0,
    )
    assert [effect.text for effect in effects] == ["找到你了，继续跟着。"]
    assert scenario.state.value == "following"

    effects = scenario.cancel("canceled by user", now=108.0)
    assert scenario.state.value == "canceled"
    assert [effect.text for effect in effects if effect.text] == ["好的，不跟了。"]
    assert scenario.cancel("again", now=109.0) == []


def test_follow_close_distance_and_timeout():
    scenario, intent, ctx = make_scenario(stop_distance=0.8)
    scenario.start(intent, now=100.0, ctx=ctx)
    scenario.handle_event(target(0.5, 0.0), now=101.0)
    scenario.handle_event(target(0.5, 0.0), now=101.5)
    scenario.handle_event(pose(0.0, 0.0), now=101.6)
    assert scenario.tick(101.7) == []
    assert scenario.status(101.7)["detail"].startswith("close enough")

    effects = scenario.tick(100.0 + 1800.0 + 1.0)
    assert scenario.state.value == "failed"
    assert [effect.text for effect in effects if effect.text] == [
        "跟随时间到了，先停下。"
    ]


def test_follow_ignores_stale_search_and_nav_results():
    scenario, intent, ctx = make_scenario()
    scenario.start(intent, now=100.0, ctx=ctx)
    scenario.handle_event(target(2.0, 0.0), now=101.0)
    scenario.handle_event(target(2.0, 0.0), now=101.5)
    scenario.handle_event(pose(0.0, 0.0), now=101.6)
    effects = scenario.tick(101.7)
    assert effects[0].params["goal_id"] == "follow_nav_1"

    # 人移动 -> 先取消旧 goal，等服务端结果再发新 goal。
    scenario.handle_event(target(4.0, 2.0), now=102.0)
    effects = scenario.tick(102.1)
    assert [effect.kind for effect in effects] == ["cancel"]

    effects = scenario.handle_event(
        ScenarioEvent(
            "nav.result",
            {"success": False, "info": "canceled", "goal_id": "follow_nav_1"},
        ),
        now=102.5,
    )
    assert len(effects) == 1
    assert effects[0].skill == "navigation.navigate_to"
    assert effects[0].params["goal_id"] == "follow_nav_2"

    # 旧 goal 的迟到成功结果不能清掉新 goal。
    assert scenario.handle_event(
        ScenarioEvent("nav.result", {"success": True, "goal_id": "follow_nav_1"}),
        now=103.0,
    ) == []
    assert scenario.status(103.0)["nav_active"] is True

    # 跟丢后重新搜索：旧搜索的失败结果不能结束新搜索。
    scenario.handle_event(
        ScenarioEvent(
            "search.result", {"found": False, "task_id": "follow_search_1"}
        ),
        now=110.0,
    )
    assert scenario.state.value == "following"
    effects = scenario.tick(120.0)
    assert scenario.state.value == "lost"
    assert any(effect.skill == "search.object" for effect in effects)

    assert scenario.handle_event(
        ScenarioEvent(
            "search.result", {"found": False, "task_id": "follow_search_1"}
        ),
        now=121.0,
    ) == []
    assert scenario.state.value == "lost"

    effects = scenario.handle_event(
        ScenarioEvent(
            "search.result",
            {
                "found": True,
                "task_id": "follow_search_2",
                "target_pose": {"x": 1.0, "y": 1.0, "yaw": 0.0, "frame_id": "map"},
            },
        ),
        now=122.0,
    )
    assert [effect.text for effect in effects] == ["找到你了，继续跟着。"]
    assert scenario.state.value == "following"
