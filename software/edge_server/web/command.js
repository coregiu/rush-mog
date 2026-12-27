// ==================== 统一指令输入 ====================
// index.html 的指令输入框与 dashboard 使用同一条命令接口：
//   POST /api/command  {"text": "<指令>", "source": "text"}
// 由 Edge Server 的 CommandParser/CommandRouter 统一解析成 atomic/scenario
// 两层命令（前进/停止/按键/找物/跟随/导航等），页面不再维护本地指令表，
// 也不再分别直连 /cmd 或旧的场景/语音适配接口。
//
// 命令框下方只在 command-status 中展示最新一次执行结果；
// 任务执行期间通过 GET /api/task/stream（SSE，scenario + event）实时接收状态；
// EventSource 不可用或断线时用 GET /api/task-state 轮询兜底。

const commandForm = document.getElementById('command-form');
const commandInput = document.getElementById('command-input');
const commandStatus = document.getElementById('command-status');

const COMMAND_API = '/api/command';
const TASK_STATE_API = '/api/task-state';
const EVENT_STREAM_API = '/api/task/stream';

const ACTIVE_SCENARIO_STATES = new Set([
    'waiting_map', 'exploring', 'confirming', 'approaching',
    'searching', 'following', 'lost', 'at_object',
    'picking', 'returning', 'placing',
]);

let commandBusy = false;
let commandAbort = null;

let taskRequestId = '';
let taskSeenActive = false;
let taskActive = false;
let taskEndedAt = 0;
let taskRecentEvents = [];
let taskFallbackTimer = null;
let taskFallbackBusy = false;
let taskStream = null;
let taskStreamReady = false;
let taskStreamFailures = 0;
let taskSnapshotChecked = false;
let taskYoloActive = false;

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

const SPEECH_EVENT_RE = /(语音播报|语音播放失败|播报被拒绝)/;

// 执行“找东西”场景时自动打开 YOLO 叠框；取消/完成/失败时关闭。
function enableTaskYolo() {
    taskYoloActive = true;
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

function disableTaskYolo() {
    if (!taskYoloActive) return;
    taskYoloActive = false;
    const controller = window.RushYolo;
    if (controller && typeof controller.disable === 'function') {
        try {
            const result = controller.disable();
            if (result && typeof result.catch === 'function') {
                result.catch(() => {});
            }
        } catch (error) {
            console.warn('自动关闭 YOLO 失败:', error);
        }
        return;
    }
    fetch('/api/yolo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
        cache: 'no-store'
    }).catch(() => {});
}

function payloadHasCommand(payload, name) {
    const parsed = String((payload && payload.parsed) || '');
    if (parsed === name || parsed.startsWith(`${name}.`)) return true;
    const commands = Array.isArray(payload && payload.commands) ? payload.commands : [];
    return commands.some((item) => {
        const command = String((item && item.command) || '');
        return command === name || command.startsWith(`${name}.`);
    });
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
        disableTaskYolo();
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
        disableTaskYolo();
        setCommandStatus(`⏹ ${text}`);
        return;
    }
    if (hasScenarioCommand(payload)) {
        if (scenarioOnline === false) {
            stopTaskMonitoring();
            disableTaskYolo();
            setCommandStatus('场景节点未在线');
            pushStatus('⚠️ 场景节点未在线');
        } else {
            if (payloadHasCommand(payload, 'scenario.find')) {
                enableTaskYolo();
            } else {
                disableTaskYolo();
            }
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

function latestEventResult(events) {
    const candidates = [];
    (Array.isArray(events) ? events : []).forEach((event, index) => {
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
}

function rememberTaskEvent(event) {
    if (!event || typeof event !== 'object') return;
    const eventId = Number(event.id) || 0;
    if (eventId && taskRecentEvents.some((item) => Number(item && item.id) === eventId)) {
        return;
    }
    taskRecentEvents.unshift(event);
    if (taskRecentEvents.length > 12) taskRecentEvents.length = 12;
}

function mergeTaskEvents(events) {
    const list = Array.isArray(events) ? events : [];
    // 接口返回最新在前；从旧到新插入，最终仍保持最新在前。
    for (let index = list.length - 1; index >= 0; index -= 1) {
        rememberTaskEvent(list[index]);
    }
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

function scenarioMismatch(scenario) {
    if (!taskRequestId) return false;
    const requestId = String((scenario && scenario.last_request_id) || '');
    return Boolean(requestId) && requestId !== taskRequestId;
}

function applyTaskScenario(payload) {
    const scenario = payload && payload.scenario;
    if (!scenario) return;
    if (scenarioMismatch(scenario)) return;
    const scenarioName = String(scenario.scenario || '');
    if (scenarioIsActive(scenario)) {
        const wasActive = taskActive;
        taskActive = true;
        taskSeenActive = true;
        taskEndedAt = 0;
        if (!wasActive && scenarioName === 'find_object') {
            enableTaskYolo();
        }
        const latest = latestEventResult(taskRecentEvents);
        const text = latest || scenarioStateText(scenario);
        if (text) setCommandStatus(text);
        return;
    }
    if (!taskActive && !taskSeenActive && !taskRequestId) return;
    if (
        taskYoloActive
        || (scenarioName === 'find_object' && (taskActive || taskSeenActive || taskRequestId))
    ) {
        disableTaskYolo();
    }
    const latest = latestEventResult(taskRecentEvents);
    const fallback = scenarioStateText(scenario);
    if (latest) {
        setCommandStatus(latest);
    } else if (fallback) {
        setCommandStatus(fallback);
    }
    taskActive = false;
    taskSeenActive = false;
    taskRequestId = '';
    taskEndedAt = Date.now();
    if (!taskStreamReady) scheduleTaskFallback(700);
}

function applyTaskEvent(event) {
    if (!event || typeof event !== 'object') return;
    rememberTaskEvent(event);
    if (!taskActive && !taskSeenActive && !taskRequestId) {
        // 任务终态后短暂窗口内继续接收最后一句语音播报。
        if (!taskEndedAt || Date.now() - taskEndedAt > 3000) return;
        const kind = String(event.kind || '').toLowerCase();
        if (!isSpeechEvent(event) && kind !== 'scenario' && kind !== 'voice') return;
    }
    const latest = latestEventResult(taskRecentEvents);
    if (latest) setCommandStatus(latest);
}

function clearTaskFallback() {
    if (taskFallbackTimer) {
        clearTimeout(taskFallbackTimer);
        taskFallbackTimer = null;
    }
    taskFallbackBusy = false;
}

function scheduleTaskFallback(delay) {
    if (taskFallbackTimer) {
        clearTimeout(taskFallbackTimer);
    }
    taskFallbackTimer = setTimeout(() => {
        taskFallbackTimer = null;
        pollTaskFallback().catch(() => {});
    }, delay);
}

async function fetchTaskSnapshot() {
    const response = await fetch(TASK_STATE_API, { cache: 'no-store' });
    if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
    }
    return response.json();
}

async function pollTaskFallback() {
    if (taskFallbackBusy) return;
    taskFallbackBusy = true;
    try {
        const payload = await fetchTaskSnapshot();
        const scenarioEnvelope = payload && payload.scenario;
        const eventsPayload = payload && payload.events;
        if (eventsPayload && Array.isArray(eventsPayload.events)) {
            mergeTaskEvents(eventsPayload.events);
        }
        if (scenarioEnvelope && scenarioEnvelope.scenario) {
            applyTaskScenario(scenarioEnvelope);
        }
    } catch (error) {
        // 网络抖动时保留当前 command-status，下一轮继续。
    } finally {
        taskFallbackBusy = false;
    }
    const keep = taskActive
        || Boolean(taskRequestId)
        || taskSeenActive
        || Boolean(taskEndedAt && Date.now() - taskEndedAt < 1800);
    if (keep) {
        scheduleTaskFallback(1200);
    }
}

function stopTaskMonitoring() {
    clearTaskFallback();
    taskRequestId = '';
    taskSeenActive = false;
    taskActive = false;
    taskEndedAt = 0;
    taskRecentEvents = [];
}

function startTaskMonitoring(requestId = '') {
    clearTaskFallback();
    taskRequestId = String(requestId || '');
    taskSeenActive = false;
    taskActive = false;
    taskEndedAt = 0;
    taskRecentEvents = [];
    if (!taskStreamReady) {
        scheduleTaskFallback(600);
    }
}

// ==================== EventSource 优先 / 轮询兜底 ====================
function stopTaskStream() {
    const source = taskStream;
    taskStream = null;
    taskStreamReady = false;
    if (source) {
        try { source.close(); } catch (error) { /* ignore */ }
    }
}

function startTaskStream() {
    stopTaskStream();
    taskStreamFailures = 0;
    if (typeof window.EventSource !== 'function') {
        resumeActiveTask();
        return;
    }
    let source = null;
    try {
        source = new window.EventSource(EVENT_STREAM_API);
    } catch (error) {
        resumeActiveTask();
        return;
    }
    taskStream = source;
    source.onopen = () => {
        if (taskStream !== source) return;
        taskStreamReady = true;
        taskStreamFailures = 0;
        taskSnapshotChecked = true;
        clearTaskFallback();
    };
    source.addEventListener('scenario', (event) => {
        if (taskStream !== source) return;
        let payload = null;
        try { payload = JSON.parse(String(event.data || '')); } catch (error) { return; }
        if (payload) applyTaskScenario(payload);
    });
    source.addEventListener('event', (event) => {
        if (taskStream !== source) return;
        let payload = null;
        try { payload = JSON.parse(String(event.data || '')); } catch (error) { return; }
        if (payload) applyTaskEvent(payload);
    });
    source.onerror = () => {
        if (taskStream !== source) return;
        // EventSource 默认会自动重连；断线期间用 /api/task-state 轮询兜底。
        taskStreamReady = false;
        taskStreamFailures += 1;
        if (!taskSnapshotChecked) {
            taskSnapshotChecked = true;
            resumeActiveTask();
        }
        if (
            taskActive
            || taskSeenActive
            || taskRequestId
            || (taskEndedAt && Date.now() - taskEndedAt < 3000)
        ) {
            scheduleTaskFallback(800);
        }
    };
}

// 页面 Stop 键（index.html 的全局 stop）也会取消正在轮询的任务，
// 避免界面还显示“正在找…”而服务端已经停止。
window.addEventListener('rush-stop', () => {
    stopTaskMonitoring();
    disableTaskYolo();
    if (commandAbort) {
        try { commandAbort.abort(); } catch (error) { /* ignore */ }
        commandAbort = null;
    }
    setCommandStatus('⏹ 已停止全部指令');
});

startTaskStream();

// EventSource 不可用/首次连接失败时的兜底：读取一次 /api/task-state 快照，
// 已有任务在执行才展示最新过程；空闲时不轮询。
async function resumeActiveTask() {
    try {
        const payload = await fetchTaskSnapshot();
        const scenarioEnvelope = payload && payload.scenario;
        const scenario = scenarioEnvelope && scenarioEnvelope.scenario;
        const eventsPayload = payload && payload.events;
        if (eventsPayload && Array.isArray(eventsPayload.events)) {
            mergeTaskEvents(eventsPayload.events);
        }
        if (scenario && scenarioIsActive(scenario)) {
            taskRequestId = String(scenario.last_request_id || '');
            taskActive = true;
            taskSeenActive = true;
            const latest = latestEventResult(taskRecentEvents);
            const text = latest || scenarioStateText(scenario);
            if (text) setCommandStatus(text);
            if (!taskStreamReady) scheduleTaskFallback(1200);
        }
    } catch (error) {
        // 空闲/离线时保持初始提示，不轮询。
    }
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
