// ==================== 统一指令输入 ====================
// index.html 的指令输入框与 dashboard 使用同一条命令接口：
//   POST /api/command  {"text": "<指令>", "source": "text"}
// 由 Edge Server 的 CommandParser/CommandRouter 统一解析成 atomic/scenario
// 两层命令（前进/停止/按键/找物/跟随/导航等），页面不再维护本地指令表，
// 也不再分别直连 /cmd 或旧的场景/语音适配接口。

const commandForm = document.getElementById('command-form');
const commandInput = document.getElementById('command-input');
const commandStatus = document.getElementById('command-status');

const COMMAND_API = '/api/command';
const SCENARIO_STATUS_API = '/api/scenario';

let commandBusy = false;
let commandAbort = null;
let scenarioPollTimer = null;

function setCommandStatus(text) {
    if (commandStatus) {
        commandStatus.textContent = String(text || '');
    }
}

function pushStatus(text) {
    if (typeof updateStatus === 'function') {
        updateStatus(text);
    }
}

// 执行“找东西”命令时自动打开页面视频监控和 YOLO 识别；
// 找人/跟随走机器人自身检测链路，不在这里抢 Edge 的 YOLO 算力。
const FIND_UTTERANCE_RE = /(找|寻找|搜索|look\s*for|find|where\s+is|在哪)/i;
const PERSON_OR_FOLLOW_RE = /(人|person|follow|跟)/i;

function isFindUtterance(text) {
    return FIND_UTTERANCE_RE.test(String(text || ''));
}

function shouldAutoEnableYolo(text) {
    return isFindUtterance(text) && !PERSON_OR_FOLLOW_RE.test(String(text || ''));
}

function ensureYoloEnabled() {
    const controller = window.RushYolo;
    if (controller && typeof controller.enable === 'function') {
        try {
            const result = controller.enable();
            if (result && typeof result.catch === 'function') {
                result.catch(() => {});
            }
        } catch (error) {
            console.warn('自动开启 YOLO 失败:', error);
        }
        return;
    }
    fetch('/api/yolo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
        cache: 'no-store'
    }).catch(() => {});
}

// ==================== 统一命令响应处理 ====================
function resultMessage(payload) {
    const results = Array.isArray(payload && payload.results) ? payload.results : [];
    const failed = results.find((item) => item && item.ok === false);
    if (failed) {
        return failed.message
            || (failed.error && failed.error.message)
            || '';
    }
    const ok = results.find((item) => item && item.message);
    return ok ? ok.message : '';
}

function hasScenarioCommand(payload) {
    const parsed = String((payload && payload.parsed) || '');
    if (parsed.startsWith('scenario.')) return true;
    const commands = Array.isArray(payload && payload.commands) ? payload.commands : [];
    return commands.some((item) => item && String(item.command || '').startsWith('scenario.'));
}

function applyCommandPayload(text, payload) {
    const parsed = String((payload && payload.parsed) || '');
    const scenarioOnline = payload ? payload.scenario_online : undefined;
    const accepted = Boolean(payload && payload.accepted !== false);

    if (!accepted) {
        const message = resultMessage(payload) || '指令未执行';
        if (hasScenarioCommand(payload) && scenarioOnline === false) {
            stopScenarioPolling();
            setCommandStatus('场景节点未在线');
            pushStatus('⚠️ 场景节点未在线');
        } else {
            setCommandStatus(`未执行：${message}`);
            pushStatus(`⚠️ ${message}`);
        }
        return;
    }

    pushStatus(`⌨️ ${text}`);
    if (parsed === 'stop' || parsed === 'cancel') {
        stopScenarioPolling();
        setCommandStatus(`⏹ ${text}`);
        return;
    }
    if (hasScenarioCommand(payload)) {
        if (scenarioOnline === false) {
            stopScenarioPolling();
            setCommandStatus('场景节点未在线');
            pushStatus('⚠️ 场景节点未在线');
        } else {
            setCommandStatus(`🔎 ${text}`);
            startScenarioPolling(payload.request_id || '');
        }
        return;
    }
    setCommandStatus(`已执行：${text}`);
}

async function executeCommand(plainText) {
    const text = String(plainText || '').trim();
    if (!text || commandBusy) return false;

    if (shouldAutoEnableYolo(text)) {
        ensureYoloEnabled();
    }

    commandBusy = true;
    const controller = new AbortController();
    commandAbort = controller;
    setCommandStatus(`⏳ ${text}`);
    try {
        const response = await fetch(COMMAND_API, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text, source: 'text' }),
            cache: 'no-store',
            signal: controller.signal
        });
        let payload = {};
        try { payload = await response.json(); } catch (error) { payload = {}; }
        if (!response.ok) {
            const message = (payload.error && payload.error.message)
                || `HTTP ${response.status}`;
            throw new Error(message);
        }
        applyCommandPayload(text, payload);
        return true;
    } catch (error) {
        if (error && error.name === 'AbortError') {
            return false;
        }
        console.error('指令执行失败:', error);
        pushStatus('⚠️ 指令不可用');
        setCommandStatus(`执行失败：${error.message || text}`);
        return false;
    } finally {
        if (commandAbort === controller) {
            commandAbort = null;
        }
        commandBusy = false;
    }
}

// 兼容原输入处理函数名。
function handleCommandText(plainText) {
    return executeCommand(plainText);
}

// ==================== 场景状态轮询 ====================
function stopScenarioPolling() {
    if (scenarioPollTimer) {
        clearInterval(scenarioPollTimer);
        scenarioPollTimer = null;
    }
}

// 页面 Stop 键（index.html 的全局 stop）也会取消正在轮询的场景，
// 避免界面还显示“正在找…”而服务端已经停止。
window.addEventListener('rush-stop', () => {
    stopScenarioPolling();
    if (commandAbort) {
        try { commandAbort.abort(); } catch (error) { /* ignore */ }
        commandAbort = null;
    }
    setCommandStatus('⏹ 已停止全部指令');
});

function startScenarioPolling(requestId = '') {
    stopScenarioPolling();
    let polls = 0;
    let matchedRequest = !requestId;
    scenarioPollTimer = setInterval(async () => {
        polls += 1;
        if (polls > 150) { // 最长约 5 分钟
            stopScenarioPolling();
            return;
        }
        try {
            const response = await fetch(SCENARIO_STATUS_API, { cache: 'no-store' });
            if (!response.ok) return;
            const payload = await response.json();
            const scenario = payload.scenario;
            if (!scenario) return;
            if (!matchedRequest) {
                if (scenario.last_request_id === requestId) {
                    matchedRequest = true;
                } else if (scenario.last_request_id) {
                    return;
                }
            }
            const display = scenario.display_name || scenario.target_label || '东西';
            const state = scenario.state;
            const scenarioName = scenario.scenario || '';
            const detail = scenario.detail || '';
            if (state === 'searching') {
                setCommandStatus(`🔎 正在找${display}…`);
            } else if (state === 'following') {
                setCommandStatus('👣 正在跟着你…');
            } else if (state === 'lost') {
                setCommandStatus('🔎 跟丢了，正在找你…');
            } else if (state === 'at_object') {
                setCommandStatus(`✅ 找到${display}了`);
            } else if (state === 'picking' || state === 'returning' || state === 'placing') {
                setCommandStatus(`🤖 正在处理${display}…`);
            } else if (state === 'succeeded') {
                pushStatus(`✅ ${scenarioName === 'fetch_object' ? '已送达' : '找到'}${display}`);
                setCommandStatus(`✅ 已完成 · ${display}`);
                stopScenarioPolling();
            } else if (state === 'failed') {
                const armMissing = detail.includes('arm.pick unavailable');
                const text = armMissing
                    ? `已找到${display}，但机械臂还没接入`
                    : `❌ 没找到${display}`;
                pushStatus(text);
                setCommandStatus(text);
                stopScenarioPolling();
            } else if (state === 'canceled') {
                pushStatus('⏹ 已停止当前场景');
                setCommandStatus('⏹ 已停止当前场景');
                stopScenarioPolling();
            }
        } catch (error) {
            // 网络抖动时继续轮询，不打断场景
        }
    }, 2000);
}

// ==================== 输入框事件 ====================
function submitCommandInput() {
    if (!commandInput) return;
    const text = String(commandInput.value || '').trim();
    if (!text) return;
    commandInput.value = '';
    commandInput.focus();
    handleCommandText(text);
}

if (commandForm) {
    commandForm.addEventListener('submit', (event) => {
        event.preventDefault();
        submitCommandInput();
    });
}

if (commandInput) {
    commandInput.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            commandInput.value = '';
        }
    });
}
