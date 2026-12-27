"""统一 SSE 业务事件中心（EdgeEventHub）。

设计约束（见 需求1）：

- 多个 SSE 客户端各自拥有独立订阅和**有界队列**，互不阻塞；
- 慢客户端队列满时丢弃最旧的普通事件，保留新事件；
- 终态/关键事件（``critical=True``）优先保留，不会被普通事件挤掉；
- 保留短历史，支持 ``Last-Event-ID`` 重连补发；
- 发布/订阅全部线程安全，可在 ROS 回调线程与 HTTP 线程之间共享。
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from typing import Any, Deque, Dict, List, Optional, Tuple

import threading
import time

DEFAULT_QUEUE_SIZE = 64
DEFAULT_HISTORY_SIZE = 256


@dataclass(frozen=True)
class EventHubEvent:
    """一条已发布事件；``id`` 单调递增，用于 SSE ``id:`` / 重连回放。"""

    id: int
    type: str
    data: Dict[str, Any]
    ts_ms: int
    critical: bool = False


class EventSubscription:
    """单个 SSE 客户端的订阅句柄。"""

    def __init__(self, max_queue: int = DEFAULT_QUEUE_SIZE) -> None:
        self.max_queue = max(1, int(max_queue))
        self._queue: Deque[EventHubEvent] = deque()
        self._cond = threading.Condition()
        self._closed = False
        self.dropped = 0
        self.dropped_critical = 0

    def push(self, event: EventHubEvent) -> None:
        with self._cond:
            if self._closed:
                return
            if len(self._queue) >= self.max_queue:
                # 慢客户端：先淘汰最旧的普通事件；终态/关键事件不丢。
                dropped = False
                for index, queued in enumerate(self._queue):
                    if not queued.critical:
                        del self._queue[index]
                        self.dropped += 1
                        dropped = True
                        break
                if not dropped:
                    if not event.critical:
                        # 队列全是关键事件时，普通事件直接丢弃，保关键事件。
                        self.dropped += 1
                        return
                    # 关键事件超过队列上限：只保留最新关键事件。
                    self._queue.popleft()
                    self.dropped += 1
                    self.dropped_critical += 1
            self._queue.append(event)
            self._cond.notify()

    def get(self, timeout: Optional[float] = None) -> Optional[EventHubEvent]:
        with self._cond:
            if not self._queue and not self._closed:
                self._cond.wait(timeout=timeout)
            if self._queue:
                return self._queue.popleft()
            return None

    def close(self) -> None:
        with self._cond:
            self._closed = True
            self._queue.clear()
            self._cond.notify_all()

    @property
    def closed(self) -> bool:
        with self._cond:
            return self._closed

    def __len__(self) -> int:
        with self._cond:
            return len(self._queue)


class EdgeEventHub:
    """线程安全的事件发布/订阅中心。"""

    def __init__(
        self,
        *,
        queue_size: int = DEFAULT_QUEUE_SIZE,
        history_size: int = DEFAULT_HISTORY_SIZE,
        clock: Any = None,
    ) -> None:
        self.queue_size = max(1, int(queue_size))
        self.history_size = max(1, int(history_size))
        self._clock = clock if clock is not None else (lambda: time.time() * 1000.0)
        self._lock = threading.Lock()
        self._seq = 0
        self._history: Deque[EventHubEvent] = deque(maxlen=self.history_size)
        self._subscribers: List[EventSubscription] = []

    def publish(
        self,
        event_type: str,
        data: Dict[str, Any],
        *,
        critical: bool = False,
    ) -> EventHubEvent:
        """发布事件；返回带全局 id 的事件对象。"""
        kind = str(event_type or "event").strip()[:32] or "event"
        payload = dict(data) if isinstance(data, dict) else {"value": data}
        with self._lock:
            self._seq += 1
            event = EventHubEvent(
                id=int(self._seq),
                type=kind,
                data=payload,
                ts_ms=int(self._clock()),
                critical=bool(critical),
            )
            self._history.append(event)
            subscribers = list(self._subscribers)
        for sub in subscribers:
            sub.push(event)
        return event

    def subscribe(
        self,
        *,
        last_event_id: Optional[int] = None,
    ) -> Tuple[EventSubscription, List[EventHubEvent]]:
        """创建订阅；若给出 ``last_event_id`` 则同时返回历史中遗漏的事件。"""
        sub = EventSubscription(self.queue_size)
        with self._lock:
            self._subscribers.append(sub)
            replay: List[EventHubEvent] = []
            if last_event_id is not None:
                try:
                    last_id = int(last_event_id)
                except (TypeError, ValueError):
                    last_id = 0
                if last_id > 0:
                    replay = [item for item in self._history if item.id > last_id]
        return sub, replay

    def unsubscribe(self, subscription: EventSubscription) -> None:
        subscription.close()
        with self._lock:
            try:
                self._subscribers.remove(subscription)
            except ValueError:
                pass

    @property
    def subscriber_count(self) -> int:
        with self._lock:
            return len(self._subscribers)

    @property
    def last_event_id(self) -> int:
        with self._lock:
            return int(self._seq)

    def history(self, limit: Optional[int] = None) -> List[EventHubEvent]:
        with self._lock:
            items = list(self._history)
        if limit is not None:
            count = max(0, int(limit))
            return items[-count:] if count else []
        return items

    def close(self) -> None:
        """断开全部订阅（进程退出/测试清理）。"""
        with self._lock:
            subscribers = list(self._subscribers)
            self._subscribers.clear()
        for sub in subscribers:
            sub.close()
