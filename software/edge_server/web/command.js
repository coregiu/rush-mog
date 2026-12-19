// ==================== 统一指令输入 ====================
// index.html 的指令输入框与 dashboard 使用同一条命令接口：
//   POST /api/command  {"text": "<指令>", "source": "text"}
// 由 Edge Server 的 CommandParser/CommandRouter 统一解析成 atomic/scenario
// 两层命令（前进/停止/按键/找物/跟随/导航等），页面不再维护本地指令表，
// 也不再分别直连 /cmd 或旧的场景/语音适配接口。
//
// 命令框下方只在 command-status 中展示最新一次执行结果；
// 任务执行期间才轮询 /api/scenario 与 /api/events 获取最新过程/播报，
// 任务结束或没有任务时立即停止 events 轮询。

const commandForm = document.getElementById('command-form');
const commandInput = document.getElementById('command-input');
const commandStatus = document.getElementById('command-status');

const COMMAND_API = '/api/command';
const SCENARIO_STATUS_API = '/api/scenario';
const EVENTS_API = '/api/events?limit=10';

const ACTIVE_SCENARIO_STATES = new Set([
    'waiting_map', 'exploring', 'confirming', 'approaching',
    'searching', 'following', 'lost', 'at_object',
    'picking', 'returning', 'placing',
]);

let commandBusy = false;
let commandAbort = null;
let taskPollTimer = null;
let taskPollBusy = false;
let taskPollCount = 0;
let taskRequestId = '';
let taskSeenActive = false;
let taskEndChecks = 0;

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
const SPEECH_EVENT_RE = /(语音播报|语音播放失败|播报被拒绝)/;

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
        stopTaskMonitoring();
        const message = resultMessage(payload) || '指令未执行';
        if (hasScenarioCommand(payload) && scenarioOnline === false) {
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
        stopTaskMonitoring();
        setCommandStatus(`⏹ ${text}`);
        return;
    }
    if (hasScenarioCommand(payload)) {
        if (scenarioOnline === false) {
            stopTaskMonitoring();
            setCommandStatus('场景节点未在线');
            pushStatus('⚠️ 场景节点未在线');
        } else {
            const message = resultMessage(payload) || '已转交场景节点';
            setCommandStatus(`▶ ${text} · ${message}`);
            startTaskMonitoring(payload.request_id || '');
        }
        return;
    }
    stopTaskMonitoring();
    const message = resultMessage(payload);
    setCommandStatus(`已执行：${text}${message ? ` · ${message}` : ''}`);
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

// ==================== 任务状态与最新事件 ====================
function scenarioIsActive(scenario) {
    if (!scenario) return false;
    if (scenario.active === true) return true;
    return ACTIVE_SCENARIO_STATES.has(String(scenario.state || ''));
}

function isSpeechEvent(event) {
    const kind = String((event && event.kind) || '').toLowerCase();
    const raw = String((event && event.text) || '').trim();
    return kind === 'speaker' && SPEECH_EVENT_RE.test(raw);
}

function formatLatestEvent(event) {
    const kind = String((event && event.kind) || '').toLowerCase();
    const raw = String((event && event.text) || '').trim();
    if (!raw) return '';
    if (isSpeechEvent(event)) {
        const cleaned = raw
            .replace(/^(?:ROS\s*)?语音播报(?:已排队)?[:：]\s*/, '')
            .trim();
        return `🔊 ${cleaned || raw}`;
    }
    if (kind === 'command') {
        const source = String((event && event.source) || '').toLowerCase();
        // ROS /cmd_vel 速度指令是导航内部遥测，不作为命令执行结果展示；
        // 否则场景结束后残留的速度/停车指令会覆盖“找到人 + 距离”的播报。
        if (source === 'ros') return '';
        return `▶ ${raw.replace(/^命令[:：]\s*/, '') || raw}`;
    }
    if (kind === 'voice' || kind === 'scenario') {
        return `🔎 ${raw}`;
    }
    return '';
}

async function fetchLatestEventResult() {
    try {
        const response = await fetch(EVENTS_API, { cache: 'no-store' });
        if (!response.ok) return '';
        const payload = await response.json();
        const events = Array.isArray(payload && payload.events) ? payload.events : [];
        const candidates = [];
        events.forEach((event, index) => {
            const text = formatLatestEvent(event);
            if (!text) return;
            candidates.push({
                event,
                index,
                text,
                ts: Number(event && event.ts_ms) || 0,
            });
        });
        if (!candidates.length) return '';
        candidates.sort((a, b) => (
            (b.ts - a.ts) || (a.index - b.index)
        ));
        const newest = candidates[0];
        const newestKind = String((newest.event && newest.event.kind) || '').toLowerCase();
        // 场景状态事件（如 succeeded/failed）可能比最后一句播报晚几百毫秒到达；
        // 此时优先展示紧邻的语音播报，保留“找到人 + 距离”的完整结果。
        const speech = candidates.find((item) => isSpeechEvent(item.event));
        if (
            speech
            && (newestKind === 'voice' || newestKind === 'scenario')
            && Math.abs(newest.ts - speech.ts) <= 3000
        ) {
            return speech.text;
        }
        return newest.text;
    } catch (error) {
        // 网络抖动时保留当前 command-status
    }
    return '';
}

function scenarioStateText(scenario) {
    if (!scenario) return '';
    const display = scenario.display_name || scenario.target_label || '东西';
    const state = String(scenario.state || '');
    const detail = String(scenario.detail || '');
    if (state === 'searching') return `🔎 正在找${display}…`;
    if (state === 'following') return '👣 正在跟着你…';
    if (state === 'lost') return '🔎 跟丢了，正在找你…';
    if (state === 'at_object') return `✅ 找到${display}了`;
    if (state === 'picking' || state === 'returning' || state === 'placing') {
        return `🤖 正在处理${display}…`;
    }
    if (state === 'succeeded') return `✅ 已完成 · ${display}`;
    if (state === 'failed') {
        return detail.includes('arm.pick unavailable')
            ? `已找到${display}，但机械臂还没接入`
            : `❌ 没找到${display}`;
    }
    if (state === 'canceled') return '⏹ 已停止当前场景';
    return '';
}

function stopTaskMonitoring() {
    if (taskPollTimer) {
        clearTimeout(taskPollTimer);
        taskPollTimer = null;
    }
    taskPollBusy = false;
    taskPollCount = 0;
    taskRequestId = '';
    taskSeenActive = false;
    taskEndChecks = 0;
}

function scheduleTaskPoll(delay) {
    if (taskPollTimer) {
        clearTimeout(taskPollTimer);
    }
    taskPollTimer = setTimeout(pollTaskStatus, delay);
}

async function pollTaskStatus() {
    if (taskPollBusy) return;
    taskPollBusy = true;
    taskPollCount += 1;
    if (taskPollCount > 240) { // 最长约 6 分钟
        taskPollBusy = false;
        stopTaskMonitoring();
        return;
    }
    try {
        const response = await fetch(SCENARIO_STATUS_API, { cache: 'no-store' });
        if (!response.ok) {
            scheduleTaskPoll(2000);
            return;
        }
        const payload = await response.json();
        const scenario = payload && payload.scenario;
        if (!scenario) {
            scheduleTaskPoll(2000);
            return;
        }
        const active = scenarioIsActive(scenario);
        const sameRequest = !taskRequestId
            || !scenario.last_request_id
            || scenario.last_request_id === taskRequestId;
        if (!sameRequest && !active && !taskSeenActive) {
            // 新指令刚转发，场景状态还没切换到新 request_id；再等几次。
            if (taskPollCount < 6) {
                scheduleTaskPoll(1000);
            } else {
                stopTaskMonitoring();
            }
            return;
        }
        if (active) {
            taskSeenActive = true;
            taskEndChecks = 0;
            const latest = await fetchLatestEventResult();
            if (latest) {
                setCommandStatus(latest);
            } else {
                const text = scenarioStateText(scenario);
                if (text) setCommandStatus(text);
            }
            scheduleTaskPoll(1500);
        } else {
            // 任务已结束/取消：再等一小段时间补抓最后一句播报（如“找到人了，
            // 就在前面大约 0.7 米”），抓到后立即停止 events 轮询。
            const latest = await fetchLatestEventResult();
            const fallback = scenarioStateText(scenario);
            if (latest) {
                setCommandStatus(latest);
            } else if (fallback) {
                setCommandStatus(fallback);
            }
            taskEndChecks += 1;
            if (taskEndChecks < 2) {
                scheduleTaskPoll(700);
            } else {
                stopTaskMonitoring();
            }
        }
    } catch (error) {
        if (taskPollCount < 20) {
            scheduleTaskPoll(2000);
        } else {
            stopTaskMonitoring();
        }
    } finally {
        taskPollBusy = false;
    }
}

function startTaskMonitoring(requestId = '') {
    stopTaskMonitoring();
    taskRequestId = String(requestId || '');
    taskPollCount = 0;
    taskSeenActive = false;
    taskEndChecks = 0;
    scheduleTaskPoll(600);
}

// 页面 Stop 键（index.html 的全局 stop）也会取消正在轮询的任务，
// 避免界面还显示“正在找…”而服务端已经停止。
window.addEventListener('rush-stop', () => {
    stopTaskMonitoring();
    if (commandAbort) {
        try { commandAbort.abort(); } catch (error) { /* ignore */ }
        commandAbort = null;
    }
    setCommandStatus('⏹ 已停止全部指令');
});

// 页面打开时仅检查一次场景状态；已有任务在执行才启动轮询，空闲时不调用 events。
(async function resumeActiveTask() {
    try {
        const response = await fetch(SCENARIO_STATUS_API, { cache: 'no-store' });
        if (!response.ok) return;
        const payload = await response.json();
        const scenario = payload && payload.scenario;
        if (scenarioIsActive(scenario)) {
            startTaskMonitoring(scenario.last_request_id || '');
        }
    } catch (error) {
        // 空闲/离线时保持初始提示，不轮询
    }
})();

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
