/* index / dashboard 共用的“命令执行过程 + 语音播报”信息栏。
 *
 * 数据源：GET /api/events（Edge Server 内存事件环形缓冲）
 * - command/voice/scenario 事件 → 命令执行过程
 * - speaker 事件中的语音播报文本 → 语音播报
 * 页面本地也可通过 window.CommandFeed.push({type, text, status}) 追加即时记录。
 */
(function (global) {
    'use strict';

    const POLL_MS = 1500;
    const MAX_ITEMS = 30;
    const SPEECH_RE = /(语音播报|语音播放失败|播报被拒绝|播报已排队)/;
    const TYPE_META = {
        command: { label: '命令', icon: '▶' },
        process: { label: '过程', icon: '🔎' },
        speech: { label: '播报', icon: '🔊' },
    };

    const feeds = [];
    const localEntries = [];
    let remoteEvents = [];
    let localSeq = 0;
    let polling = false;
    let started = false;
    let active = false;
    let timer = null;

    function escapeHtml(value) {
        return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
        }[ch]));
    }

    function pad2(value) {
        return String(value).padStart(2, '0');
    }

    function fmtTime(ts) {
        if (!ts) return '--:--:--';
        const date = new Date(ts);
        if (Number.isNaN(date.getTime())) return '--:--:--';
        return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
    }

    function parseEvent(event) {
        const kind = String((event && event.kind) || '').toLowerCase();
        const rawText = String((event && event.text) || '').trim();
        if (!rawText) return null;
        const status = String((event && event.status) || 'info');
        const ts = Number(event && event.ts_ms) || 0;
        if (kind === 'speaker' && SPEECH_RE.test(rawText)) {
            const cleaned = rawText
                .replace(/^(?:ROS\s*)?语音播报(?:已排队)?[:：]\s*/, '')
                .trim();
            return {
                type: 'speech',
                text: cleaned || rawText,
                status,
                ts_ms: ts,
            };
        }
        if (kind === 'command') {
            let text = rawText.replace(/^命令[:：]\s*/, '') || rawText;
            const rawCommand = String((event && event.command) || '').trim();
            if (rawCommand && !text.includes(rawCommand)) {
                text += `（${rawCommand}）`;
            }
            return {
                type: 'command',
                text,
                status,
                ts_ms: ts,
            };
        }
        if (kind === 'voice' || kind === 'scenario') {
            return {
                type: 'process',
                text: rawText,
                status,
                ts_ms: ts,
            };
        }
        return null;
    }

    function buildItems() {
        const items = [];
        for (const event of remoteEvents) {
            const parsed = parseEvent(event);
            if (parsed) items.push(parsed);
        }
        for (const entry of localEntries) {
            items.push(entry);
        }
        items.sort((a, b) => (
            (Number(a.ts_ms) || 0) - (Number(b.ts_ms) || 0)
            || (Number(a.seq) || 0) - (Number(b.seq) || 0)
        ));
        return items.slice(-MAX_ITEMS);
    }

    function render() {
        const items = buildItems();
        for (const feed of feeds) {
            if (feed.count) {
                feed.count.textContent = `${items.length} 条`;
            }
            if (!feed.list) continue;
            if (!items.length) {
                feed.list.innerHTML = '<li class="command-feed-empty">暂无命令过程或语音播报</li>';
                continue;
            }
            feed.list.innerHTML = items.map((item) => {
                const meta = TYPE_META[item.type] || TYPE_META.process;
                const status = ['ok', 'warn', 'error', 'info'].includes(item.status)
                    ? item.status
                    : 'info';
                return `<li class="command-feed-item command-feed-${escapeHtml(item.type)}" data-status="${status}">
                    <span class="command-feed-time">${fmtTime(item.ts_ms)}</span>
                    <span class="command-feed-badge">${meta.icon} ${meta.label}</span>
                    <span class="command-feed-text">${escapeHtml(item.text)}</span>
                </li>`;
            }).join('');
            feed.list.scrollTop = feed.list.scrollHeight;
        }
    }

    async function poll() {
        if (polling) return;
        polling = true;
        try {
            const response = await fetch('/api/events?limit=60', { cache: 'no-store' });
            if (!response.ok) return;
            const payload = await response.json();
            remoteEvents = Array.isArray(payload && payload.events) ? payload.events : [];
            render();
        } catch (error) {
            // 网络抖动/旧服务没有 /api/events 时保留已有记录
        } finally {
            polling = false;
        }
    }

    function push(entry) {
        const data = entry || {};
        const type = TYPE_META[data.type] ? data.type : 'process';
        localSeq += 1;
        localEntries.push({
            type,
            text: String(data.text || '').trim(),
            status: String(data.status || 'info'),
            ts_ms: Number(data.ts_ms) || Date.now(),
            seq: localSeq,
        });
        if (localEntries.length > 12) {
            localEntries.shift();
        }
        render();
    }

    function mountAll() {
        document.querySelectorAll('[data-command-feed]').forEach((root) => {
            if (root.__commandFeedMounted) return;
            root.__commandFeedMounted = true;
            feeds.push({
                root,
                list: root.querySelector('[data-command-feed-list]'),
                count: root.querySelector('[data-command-feed-count]'),
            });
        });
    }

    function setActive(next) {
        const value = Boolean(next);
        if (value === active) return;
        active = value;
        if (active) {
            if (!started) start();
            poll();
            if (!timer) {
                timer = window.setInterval(() => {
                    if (active && !document.hidden) poll();
                }, POLL_MS);
            }
        } else {
            if (timer) {
                window.clearInterval(timer);
                timer = null;
            }
            // 任务结束时只补拉一次最终结果，之后不再轮询 /api/events。
            poll();
        }
    }

    function start() {
        if (started) return;
        started = true;
        mountAll();
        render();
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden && active) poll();
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start);
    } else {
        start();
    }

    global.CommandFeed = {
        push,
        refresh: poll,
        render,
        setActive,
    };
})(window);
