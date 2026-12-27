"""EdgeEventHub 单元测试：多客户端、重连回放、慢客户端、终态顺序。"""

from edge_server.core.event_hub import EdgeEventHub


def _drain(subscription):
    items = []
    while len(subscription):
        item = subscription.get(timeout=0)
        if item is not None:
            items.append(item)
    return items


def test_multi_client_fanout():
    hub = EdgeEventHub()
    sub_a, _ = hub.subscribe()
    sub_b, _ = hub.subscribe()
    try:
        event = hub.publish("event", {"text": "hello"})
        for sub in (sub_a, sub_b):
            received = sub.get(timeout=1.0)
            assert received is not None
            assert received.id == event.id
            assert received.type == "event"
            assert received.data == {"text": "hello"}
        assert hub.subscriber_count == 2
    finally:
        hub.unsubscribe(sub_a)
        hub.unsubscribe(sub_b)
    assert hub.subscriber_count == 0


def test_slow_client_drops_old_but_keeps_critical_terminal():
    hub = EdgeEventHub(queue_size=3)
    slow, _ = hub.subscribe()
    try:
        hub.publish("event", {"text": "announcement"})
        for index in range(10):
            hub.publish("event", {"text": f"normal-{index}"})
        terminal = hub.publish(
            "scenario", {"scenario": {"state": "succeeded"}}, critical=True
        )
        items = _drain(slow)
        assert len(items) == 3
        assert items[-1].id == terminal.id
        assert items[-1].critical is True
        assert items[-1].type == "scenario"
        # 旧普通事件被淘汰，保留的是较新的普通事件 + 关键终态。
        texts = [item.data.get("text") for item in items[:-1]]
        assert "normal-0" not in texts
        assert slow.dropped >= 8
        assert slow.dropped_critical == 0
    finally:
        hub.unsubscribe(slow)


def test_terminal_announcement_order_preserved():
    hub = EdgeEventHub(queue_size=8)
    sub, _ = hub.subscribe()
    try:
        announcement = hub.publish(
            "event",
            {"kind": "speaker", "text": "语音播报: 找到人了，就在前面大约 0.7 米"},
            critical=True,
        )
        terminal = hub.publish(
            "scenario", {"scenario": {"state": "succeeded"}}, critical=True
        )
        first = sub.get(timeout=1.0)
        second = sub.get(timeout=1.0)
        assert first.id == announcement.id
        assert second.id == terminal.id
        assert first.type == "event"
        assert second.type == "scenario"
    finally:
        hub.unsubscribe(sub)


def test_reconnect_replays_missed_events():
    hub = EdgeEventHub(history_size=16)
    first, _ = hub.subscribe()
    try:
        seen = hub.publish("event", {"n": 1})
        second = hub.publish("event", {"n": 2})
        assert first.get(timeout=1.0).id == seen.id
        assert first.get(timeout=1.0).id == second.id
        hub.unsubscribe(first)
        last_seen_id = second.id

        missed = hub.publish("event", {"n": 3})
        terminal = hub.publish("scenario", {"state": "failed"}, critical=True)

        reconnected, replay = hub.subscribe(last_event_id=last_seen_id)
        try:
            assert [item.id for item in replay] == [missed.id, terminal.id]
            # 重连后的新事件继续实时推送，不与回放重复。
            live = hub.publish("event", {"n": 4})
            received = reconnected.get(timeout=1.0)
            assert received is not None
            assert received.id == live.id
        finally:
            hub.unsubscribe(reconnected)
    finally:
        hub.unsubscribe(first)


def test_ordinary_events_do_not_evict_critical_events():
    hub = EdgeEventHub(queue_size=2)
    sub, _ = hub.subscribe()
    try:
        first = hub.publish("scenario", {"state": "succeeded"}, critical=True)
        second = hub.publish("scenario", {"state": "failed"}, critical=True)
        hub.publish("event", {"text": "ordinary"})
        items = _drain(sub)
        assert [item.id for item in items] == [first.id, second.id]
        assert all(item.critical for item in items)
        assert sub.dropped == 1
        assert sub.dropped_critical == 0
    finally:
        hub.unsubscribe(sub)
