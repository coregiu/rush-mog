// 手柄页的 YOLO 快捷开关：推理在树莓派 Edge Server 上（/api/yolo），
// 页面通过 SSE /api/yolo/detections/stream 接收检测框并叠框；旧服务/断线
// 时回退到 /api/yolo/detections 轮询。详细参数/大画面见 /yolo。
// 执行找东西指令时，command.js 会通过 window.RushYolo.enable() 自动打开识别，
// 取消寻找或找到目标后通过 disable() 自动关闭。
//
// 相机画面左下角的 YOLO 状态文本（command.js 的文字指令状态显示在输入框下方，
// 不再复用这个元素）。
const yoloStatusText = document.getElementById('yolo-status-text');

(function () {
    'use strict';

    const Yolo = window.Yolo;
    const btn = document.getElementById('yolo-btn');
    const canvas = document.getElementById('detection-canvas');
    const camera = document.getElementById('camera');
    const dot = document.getElementById('yolo-status-dot');
    const badge = document.getElementById('yolo-status');

    if (!Yolo || !btn || !canvas || !dot || !yoloStatusText) {
        window.RushYolo = {
            enable: () => Promise.resolve(false),
            disable: () => Promise.resolve(false),
            toggle: () => Promise.resolve(false),
            isEnabled: () => false,
        };
        return;
    }

    const POLL_MS = 400;
    const STREAM_URL = (Yolo.api && Yolo.api.detectionsStream)
        || '/api/yolo/detections/stream';
    let enabled = false;
    let busy = false;
    let pendingTarget = null;
    let eventSource = null;
    let streamReady = false;
    let fallbackTimer = null;
    let fallbackBusy = false;

    function setDot(kind) {
        const map = {
            off: 'bg-gray-500',
            ok: 'bg-green-500',
            wait: 'bg-yellow-500 animate-pulse',
            bad: 'bg-red-500',
        };
        dot.className = `w-2 h-2 rounded-full ${map[kind] || map.off}`;
    }

    function clearOverlay() {
        try {
            Yolo.clear(canvas);
        } catch (error) {
            // 画布不可用（极老浏览器/特殊渲染环境）时只丢叠框，不影响识别开关。
        }
    }

    function drawOverlay(detections) {
        try {
            Yolo.drawDetections(canvas, camera, detections);
        } catch (error) {
            clearOverlay();
        }
    }

    function apply(payload) {
        const wasEnabled = enabled;
        enabled = Boolean(payload && payload.enabled);
        btn.style.backgroundColor = enabled ? '#FF6B6B' : '';

        if (payload && (payload.error || payload.state === 'error')) {
            setDot('bad');
            yoloStatusText.textContent = 'YOLO 错误';
        } else if (payload && payload.state === 'loading') {
            setDot('wait');
            yoloStatusText.textContent = '模型加载中…';
        } else if (payload && payload.paused) {
            setDot('wait');
            yoloStatusText.textContent = 'YOLO 暂停';
        } else if (enabled) {
            const detections = Array.isArray(payload.detections) ? payload.detections : [];
            const count = detections.length;
            const names = [...new Set(detections.map((item) => item.label))];
            setDot('ok');
            yoloStatusText.textContent = count
                ? `YOLO ${count} · ${names.slice(0, 2).join(', ')}`
                : 'YOLO On · 无目标';
            if (count) {
                drawOverlay(detections);
            } else {
                clearOverlay();
            }
        } else {
            setDot('off');
            yoloStatusText.textContent = 'YOLO Off';
            clearOverlay();
        }

        if (enabled) {
            if (!eventSource && !fallbackTimer) {
                startDetectionStream();
            }
        } else {
            stopDetectionStream();
        }
        if (enabled && !wasEnabled) {
            setDot('wait');
            yoloStatusText.textContent = 'YOLO 连接中…';
        }
    }

    function clearFallback() {
        if (fallbackTimer) {
            window.clearTimeout(fallbackTimer);
            fallbackTimer = null;
        }
    }

    function scheduleFallback(delay) {
        clearFallback();
        if (!enabled) return;
        fallbackTimer = window.setTimeout(() => {
            fallbackTimer = null;
            pollFallback();
        }, delay);
    }

    async function pollFallback() {
        if (!enabled || streamReady || fallbackBusy) return;
        fallbackBusy = true;
        try {
            const payload = await Yolo.api.detections();
            apply(payload);
        } catch (error) {
            setDot('bad');
            yoloStatusText.textContent = 'YOLO 连接失败';
            console.warn('YOLO 轮询失败:', error);
        } finally {
            fallbackBusy = false;
        }
        if (enabled && !streamReady) {
            scheduleFallback(POLL_MS);
        }
    }

    function stopDetectionStream() {
        const source = eventSource;
        eventSource = null;
        streamReady = false;
        clearFallback();
        if (source) {
            try { source.close(); } catch (error) { /* ignore */ }
        }
    }

    function startDetectionStream() {
        if (eventSource) return;
        if (typeof window.EventSource !== 'function') {
            scheduleFallback(0);
            return;
        }
        let source = null;
        try {
            source = new window.EventSource(STREAM_URL);
        } catch (error) {
            scheduleFallback(0);
            return;
        }
        eventSource = source;
        source.onopen = () => {
            if (eventSource !== source) return;
            streamReady = true;
            clearFallback();
        };
        source.onmessage = (event) => {
            if (eventSource !== source) return;
            let payload = null;
            try {
                payload = JSON.parse(String(event.data || ''));
            } catch (error) {
                return;
            }
            if (payload) apply(payload);
        };
        source.onerror = () => {
            if (eventSource !== source) return;
            if (!enabled) return;
            // EventSource 默认自动重连；断线期间用 REST 快照轮询兜底。
            streamReady = false;
            setDot('wait');
            yoloStatusText.textContent = 'YOLO 重连中…';
            scheduleFallback(POLL_MS);
        };
    }

    async function setEnabled(next) {
        const target = Boolean(next);
        if (busy) {
            // 场景可能在模型加载/切换中立刻结束：记录最后一次目标，完成后补发。
            pendingTarget = target;
            return enabled;
        }
        if (target === enabled) {
            return enabled;
        }
        busy = true;
        try {
            if (target && typeof startCameraStream === 'function') {
                if (typeof isStreaming === 'undefined' || !isStreaming) {
                    startCameraStream();
                }
            }
            const payload = await Yolo.api.update({ enabled: target });
            apply(payload);
            if (enabled) {
                startDetectionStream();
            } else {
                stopDetectionStream();
            }
            if (typeof updateStatus === 'function') {
                updateStatus(enabled ? '🦞 YOLO ON' : '🦞 YOLO OFF');
            }
        } catch (error) {
            setDot('bad');
            yoloStatusText.textContent = 'YOLO 不可用';
            console.warn('YOLO 切换失败:', error);
        } finally {
            busy = false;
            const queued = pendingTarget;
            pendingTarget = null;
            if (queued !== null && queued !== enabled) {
                setEnabled(queued).catch(() => {});
            }
        }
        return enabled;
    }

    function toggle() {
        return setEnabled(!enabled);
    }

    // 供 command.js 自动开启识别；与 🦞 按钮共用同一套状态/轮询/图传逻辑。
    window.RushYolo = {
        enable: () => setEnabled(true),
        disable: () => setEnabled(false),
        toggle,
        isEnabled: () => enabled,
    };

    btn.addEventListener('click', toggle);
    btn.addEventListener('touchstart', (event) => {
        event.preventDefault();
        toggle();
    });

    // 状态徽标点击打开完整识别页（参数、检测列表、模型信息）。
    if (badge) {
        badge.style.cursor = 'pointer';
        badge.title = '打开 YOLO 识别页';
        badge.addEventListener('click', () => {
            window.open('/yolo', '_blank', 'noopener');
        });
    }

    // 画面停掉时顺手关识别，避免看不见画面还在烧 CPU。
    const originalStopCameraStream = stopCameraStream;
    stopCameraStream = function () {
        originalStopCameraStream();
        stopDetectionStream();
        if (enabled) {
            enabled = false;
            Yolo.api.update({ enabled: false }).catch(() => {});
        }
        btn.style.backgroundColor = '';
        setDot('off');
        yoloStatusText.textContent = 'YOLO Off';
        clearOverlay();
    };
})();
