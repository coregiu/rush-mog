/* /yolo 页面逻辑：MJPEG 图传 + 服务端 YOLO 结果轮询 + 画框。 */
(function () {
    'use strict';

    const Yolo = window.Yolo;
    const $ = (id) => document.getElementById(id);

    const refs = {
        camera: $('camera'),
        overlay: $('overlay'),
        viewport: $('viewport'),
        placeholder: $('placeholder'),
        placeholderText: $('placeholder-text'),
        streamPill: $('stream-pill'),
        detectPill: $('detect-pill'),
        toggleBtn: $('toggle-btn'),
        streamBtn: $('stream-btn'),
        statusLine: $('status-line'),
        hudFps: $('hud-fps'),
        hudLatency: $('hud-latency'),
        hudCount: $('hud-count'),
        conf: $('conf'),
        confValue: $('conf-value'),
        iou: $('iou'),
        iouValue: $('iou-value'),
        fps: $('fps'),
        fpsValue: $('fps-value'),
        maxDet: $('max-det'),
        resetBtn: $('reset-btn'),
        detCount: $('det-count'),
        detList: $('det-list'),
        miName: $('mi-name'),
        miInput: $('mi-input'),
        miClasses: $('mi-classes'),
        miBackend: $('mi-backend'),
        miThreads: $('mi-threads'),
        miPath: $('mi-path'),
        errorBox: $('error-box'),
        errorTitle: $('error-title'),
        errorText: $('error-text'),
        edgeHost: $('edge-host'),
    };

    const STREAM_URL = `http://${location.hostname}:8080/stream`;
    const AUTO_ENABLE = new URLSearchParams(location.search).get('auto') !== '0';
    const MAX_ROWS = 12;

    const state = {
        enabled: false,
        active: false,
        paused: false,
        phase: 'idle',
        streaming: false,
        busy: false,
        pollTimer: 0,
        failCount: 0,
        streamRetries: 0,
        lastSeq: -1,
        lastCount: -1,
        lastPayload: null,
    };

    // ------------------------------------------------------------- helpers
    function setPill(element, kind, text) {
        if (!element) {
            return;
        }
        element.className = `pill pill-${kind}`;
        element.innerHTML = '<i></i>';
        element.appendChild(document.createTextNode(text));
    }

    function setStatus(text, tone) {
        refs.statusLine.textContent = text;
        refs.statusLine.style.color = tone === 'bad'
            ? '#ffb4b4'
            : tone === 'warn'
                ? '#ffe2a3'
                : '';
    }

    function showError(title, message) {
        refs.errorTitle.textContent = title;
        refs.errorText.textContent = message || '';
        refs.errorBox.hidden = false;
    }

    function hideError() {
        refs.errorBox.hidden = true;
    }

    function formatParams(params) {
        if (!params) {
            return;
        }
        if (document.activeElement !== refs.conf) {
            refs.conf.value = params.conf;
        }
        refs.confValue.textContent = Number(refs.conf.value).toFixed(2);
        if (document.activeElement !== refs.iou) {
            refs.iou.value = params.iou;
        }
        refs.iouValue.textContent = Number(refs.iou.value).toFixed(2);
        if (document.activeElement !== refs.fps) {
            refs.fps.value = params.fps;
        }
        refs.fpsValue.textContent = Number(refs.fps.value).toFixed(1);
        if (document.activeElement !== refs.maxDet) {
            refs.maxDet.value = params.max_det;
        }
    }

    function updateButtons() {
        if (!refs.toggleBtn) {
            return;
        }
        const label = state.enabled ? '停止识别' : '开始识别';
        refs.toggleBtn.textContent = state.busy ? '处理中…' : label;
        refs.toggleBtn.classList.toggle('is-on', state.enabled);
        refs.toggleBtn.disabled = state.busy;
        refs.streamBtn.disabled = state.busy;
    }

    function updateHud(stats) {
        const fps = stats ? Number(stats.fps) || 0 : 0;
        const infer = stats ? Number(stats.infer_ms) || 0 : 0;
        const count = stats ? Number(stats.count) || 0 : 0;
        refs.hudFps.textContent = state.enabled ? `${fps.toFixed(1)} fps` : '-- fps';
        refs.hudLatency.textContent = state.enabled && infer > 0 ? `${infer.toFixed(0)} ms` : '-- ms';
        refs.hudCount.textContent = `${count} 目标`;
    }

    function updateDetections(detections, stats) {
        const items = Array.isArray(detections) ? detections : [];
        const seq = stats ? Number(stats.seq) || 0 : 0;
        if (seq === state.lastSeq && items.length === state.lastCount) {
            return;
        }
        state.lastSeq = seq;
        state.lastCount = items.length;
        refs.detCount.textContent = String(items.length);
        refs.detList.innerHTML = '';

        if (!items.length) {
            const empty = document.createElement('li');
            empty.className = 'det-empty';
            empty.textContent = state.enabled ? '还没有识别到目标' : '识别已关闭';
            refs.detList.appendChild(empty);
            return;
        }
        items.slice(0, MAX_ROWS).forEach((item) => {
            const row = document.createElement('li');
            row.className = 'det-row';

            const dot = document.createElement('span');
            dot.className = 'det-dot';
            dot.style.color = Yolo.colorFor(item.label);
            dot.style.background = 'currentColor';

            const name = document.createElement('span');
            name.className = 'det-name';
            name.textContent = item.label;

            const score = document.createElement('span');
            score.className = 'det-score';
            score.textContent = `${Math.round((Number(item.score) || 0) * 100)}%`;

            row.append(dot, name, score);
            refs.detList.appendChild(row);
        });
        if (items.length > MAX_ROWS) {
            const more = document.createElement('li');
            more.className = 'det-more';
            more.textContent = `还有 ${items.length - MAX_ROWS} 个目标未显示`;
            refs.detList.appendChild(more);
        }
    }

    function updateModel(model) {
        if (!model) {
            return;
        }
        const classes = Array.isArray(model.classes) ? model.classes : [];
        const input = Array.isArray(model.input) ? model.input : [];
        const inputText = input.length === 2 && input[0] > 0 ? `${input[0]}×${input[1]}` : '加载后显示';
        refs.miName.textContent = model.name ? `${model.name}${model.exists ? '' : '（缺失）'}` : '-';
        refs.miInput.textContent = inputText;
        refs.miClasses.textContent = `${classes.length} 类`;
        refs.miThreads.textContent = String(model.threads || '-');
        if (!model.runtime_available) {
            refs.miBackend.textContent = 'onnxruntime 未安装';
        } else {
            refs.miBackend.textContent = model.ort_version
                ? `onnxruntime ${model.ort_version}`
                : 'onnxruntime';
        }
        refs.miPath.textContent = model.path || '-';
    }

    function describePhase(payload) {
        if (payload.state === 'error') {
            return ['bad', '识别异常'];
        }
        if (!payload.enabled) {
            return ['idle', '识别关闭'];
        }
        if (payload.state === 'loading') {
            return ['warn', '加载模型…'];
        }
        if (payload.paused) {
            return ['warn', '已暂停'];
        }
        if (payload.active) {
            return ['ok', '识别中'];
        }
        return ['idle', '已连接'];
    }

    function applyPayload(payload) {
        state.lastPayload = payload;
        state.enabled = Boolean(payload.enabled);
        state.active = Boolean(payload.active);
        state.paused = Boolean(payload.paused);
        state.phase = payload.state || 'idle';

        formatParams(payload.params);
        updateButtons();
        updateHud(payload.stats);
        updateModel(payload.model);
        updateDetections(payload.detections, payload.stats);

        const [kind, text] = describePhase(payload);
        setPill(refs.detectPill, kind, text);

        if (payload.error) {
            setStatus(payload.error, 'bad');
            showError('识别不可用', payload.hint || payload.error);
        } else if (!payload.model || !payload.model.exists) {
            setStatus('模型文件缺失，识别不可用', 'bad');
            showError('模型文件缺失', payload.hint || (payload.model && payload.model.path) || '');
        } else if (!payload.model.runtime_available) {
            showError('缺少 onnxruntime', payload.hint || '');
        } else if (payload.state === 'loading') {
            setStatus('正在加载 YOLO 模型…', 'warn');
            hideError();
        } else if (!payload.enabled) {
            setStatus('识别已关闭 · 点「开始识别」启用；页面关闭后推理会自动停止。');
            hideError();
        } else if (payload.paused) {
            setStatus('页面空闲，推理已暂停（恢复轮询后自动继续）。', 'warn');
            hideError();
        } else if (payload.active) {
            const count = payload.stats ? payload.stats.count : 0;
            const fps = payload.stats ? payload.stats.fps : 0;
            setStatus(`识别中 · ${count} 个目标 · ${Number(fps || 0).toFixed(1)} fps`);
            hideError();
        } else {
            setStatus('等待画面…');
            hideError();
        }

        drawOverlay(payload.detections);
    }

    function drawOverlay(detections) {
        try {
            if (detections && detections.length) {
                Yolo.drawDetections(refs.overlay, refs.camera, detections);
            } else {
                Yolo.clear(refs.overlay);
            }
        } catch (error) {
            // 画布不可用时只影响叠框，状态/参数照常更新。
        }
    }

    // ------------------------------------------------------------- polling
    function schedulePoll(delay) {
        window.clearTimeout(state.pollTimer);
        if (document.hidden) {
            return;
        }
        state.pollTimer = window.setTimeout(poll, delay);
    }

    async function poll() {
        if (document.hidden) {
            return;
        }
        let delay = state.enabled ? 250 : 1000;
        try {
            const payload = await Yolo.api.detections();
            state.failCount = 0;
            applyPayload(payload);
            delay = payload.enabled ? 250 : 1000;
        } catch (error) {
            state.failCount += 1;
            setStatus(`无法获取识别结果：${error.message}`, 'bad');
            setPill(refs.detectPill, 'bad', '连接失败');
            if (state.failCount >= 5) {
                showError('无法连接 Edge Server', error.message);
            }
            delay = 1500;
        } finally {
            schedulePoll(delay);
        }
    }

    async function setEnabled(enabled) {
        state.busy = true;
        updateButtons();
        try {
            const payload = await Yolo.api.update({ enabled });
            applyPayload(payload);
            schedulePoll(0);
        } catch (error) {
            setStatus(`切换识别失败：${error.message}`, 'bad');
            showError('切换识别失败', error.message);
        } finally {
            state.busy = false;
            updateButtons();
        }
    }

    async function postParams(fields) {
        try {
            const payload = await Yolo.api.update(fields);
            applyPayload(payload);
        } catch (error) {
            setStatus(`参数更新失败：${error.message}`, 'bad');
        }
    }

    // --------------------------------------------------------------- stream
    function showPlaceholder(text) {
        refs.placeholderText.textContent = text;
        refs.placeholder.classList.remove('hidden');
    }

    function hidePlaceholder() {
        refs.placeholder.classList.add('hidden');
    }

    function startStream() {
        if (state.streaming) {
            return;
        }
        state.streaming = true;
        state.streamRetries = 0;
        refs.streamBtn.textContent = '暂停画面';
        showPlaceholder('正在连接图传…');
        setPill(refs.streamPill, 'warn', '图传连接中…');
        refs.camera.src = `${STREAM_URL}?t=${Date.now()}`;
    }

    function stopStream() {
        if (!state.streaming) {
            return;
        }
        state.streaming = false;
        state.streamRetries = 0;
        refs.camera.removeAttribute('src');
        refs.streamBtn.textContent = '开始画面';
        showPlaceholder('画面已暂停');
        setPill(refs.streamPill, 'idle', '图传未连接');
        drawOverlay(null);
    }

    refs.camera.addEventListener('load', () => {
        if (!state.streaming) {
            return;
        }
        state.streamRetries = 0;
        hidePlaceholder();
        setPill(refs.streamPill, 'ok', '图传已连接');
    });

    refs.camera.addEventListener('error', () => {
        if (!state.streaming) {
            return;
        }
        state.streamRetries += 1;
        showPlaceholder('图传断开，正在重连…');
        setPill(refs.streamPill, 'bad', '图传断开');
        const delay = Math.min(8000, 1000 * state.streamRetries);
        window.setTimeout(() => {
            if (state.streaming) {
                refs.camera.src = `${STREAM_URL}?t=${Date.now()}`;
            }
        }, delay);
    });

    refs.streamBtn.addEventListener('click', () => {
        if (state.streaming) {
            stopStream();
        } else {
            startStream();
        }
    });

    // -------------------------------------------------------------- controls
    refs.toggleBtn.addEventListener('click', () => {
        setEnabled(!state.enabled);
    });

    refs.resetBtn.addEventListener('click', () => {
        postParams({ reset: true });
        state.lastSeq = -1;
        state.lastCount = -1;
    });

    function bindRange(input, output, digits, field) {
        input.addEventListener('input', () => {
            output.textContent = Number(input.value).toFixed(digits);
        });
        input.addEventListener('change', () => {
            postParams({ [field]: Number(input.value) });
        });
    }

    bindRange(refs.conf, refs.confValue, 2, 'conf');
    bindRange(refs.iou, refs.iouValue, 2, 'iou');
    bindRange(refs.fps, refs.fpsValue, 1, 'fps');

    refs.maxDet.addEventListener('change', () => {
        const value = Math.max(1, Math.min(100, Number(refs.maxDet.value) || 20));
        refs.maxDet.value = value;
        postParams({ max_det: value });
    });

    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            window.clearTimeout(state.pollTimer);
        } else {
            schedulePoll(0);
        }
    });

    // ------------------------------------------------------------------ boot
    refs.edgeHost.textContent = location.host;
    updateButtons();
    startStream();

    (async function boot() {
        try {
            const payload = await Yolo.api.status();
            applyPayload(payload);
            if (AUTO_ENABLE && !payload.enabled) {
                await setEnabled(true);
            } else {
                schedulePoll(250);
            }
        } catch (error) {
            setStatus(`无法连接 Edge Server：${error.message}`, 'bad');
            setPill(refs.detectPill, 'bad', '连接失败');
            showError('无法连接 Edge Server', error.message);
            schedulePoll(3000);
        }
    })();
})();
