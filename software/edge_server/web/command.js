// ==================== 文字指令输入 ====================
// index.html 的输入框：普通动作走 /cmd（与手柄按键同一条链路），
// “帮我找…/去…”等场景指令走 /api/voice，由树莓派上的 scenario_node 编排。
// 这里不做浏览器语音识别，也不做网页朗读。

const commandForm = document.getElementById('command-form');
const commandInput = document.getElementById('command-input');
const commandStatus = document.getElementById('command-status');

let commandStopTimer = null;
let scenarioPollTimer = null;
let scenarioAbort = null;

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

function stopTimedMotion() {
    if (commandStopTimer) {
        clearTimeout(commandStopTimer);
        commandStopTimer = null;
    }
}

// ==================== 场景编排（找物 / 导航 / 探索） ====================
const FIND_UTTERANCE_RE = /(找|寻找|搜索|look\s*for|find|where\s+is|在哪)/i;
const SCENARIO_CANCEL_RE = /(别找|不要找|不用找|不找|停止寻找|停止搜索|取消寻找|取消搜索|stop\s+looking|cancel\s+search)/i;
const FOLLOW_UTTERANCE_RE = /(跟着我|跟紧我|跟随我|跟住我|跟我走|follow\s*me)/i;
// 非找物场景：建图/探索/导航/回家等，交给通用场景执行接口。
const MISSION_UTTERANCE_RE = /(建图|建立地图|探索|巡检|去|前往|导航|回家|返回|厨房|客厅|充电桩|kitchen|living\s*room|charging)/i;

function isFindUtterance(text) {
    return FIND_UTTERANCE_RE.test(String(text || ''));
}

function isScenarioCancel(text) {
    return SCENARIO_CANCEL_RE.test(String(text || ''));
}

// 执行“找东西”命令时自动打开页面视频监控和 YOLO 识别；
// 找人/跟随走机器人自身检测链路，不在这里抢 Edge 的 YOLO 算力。
const PERSON_OR_FOLLOW_RE = /(人|person|follow|跟)/i;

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

// ==================== 文本 -> 动作/场景 ====================
function handleCommandText(plainText) {
    const text = String(plainText || '').trim();
    if (!text) return false;

    const isStopWord = /^(停|停下|停止|stop)$/i.test(text);
    if (isScenarioCancel(text) || (isStopWord && scenarioPollTimer)) {
        stopTimedMotion();
        sendButtonCommand('stop', 'down');
        sendScenarioCommand(text);
        setCommandStatus(`⏹ ${text}`);
        return true;
    }
    if (isFindUtterance(text)) {
        stopTimedMotion();
        sendButtonCommand('stop', 'down');
        if (shouldAutoEnableYolo(text)) {
            ensureYoloEnabled();
        }
        sendScenarioCommand(text);
        return true;
    }
    if (FOLLOW_UTTERANCE_RE.test(text)) {
        stopTimedMotion();
        sendButtonCommand('stop', 'down');
        sendScenarioCommand(text);
        return true;
    }
    if (MISSION_UTTERANCE_RE.test(text)) {
        stopTimedMotion();
        sendButtonCommand('stop', 'down');
        sendScenarioCommand(text);
        return true;
    }
    if (executeTextCommand(text)) {
        setCommandStatus(`已执行：${text}`);
        return true;
    }
    setCommandStatus(`未识别：${text}`);
    return false;
}

// ==================== 场景指令 HTTP 接口 ====================
async function sendScenarioCommand(text) {
    if (scenarioAbort) {
        try { scenarioAbort.abort(); } catch (e) { /* ignore */ }
        scenarioAbort = null;
    }
    const controller = new AbortController();
    scenarioAbort = controller;
    try {
        const response = await fetch('/api/voice', {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            body: text,
            signal: controller.signal
        });
        let payload = {};
        try { payload = await response.json(); } catch (e) { payload = {}; }
        if (!response.ok) {
            const message = (payload.error && payload.error.message) || `HTTP ${response.status}`;
            throw new Error(message);
        }
        pushStatus(`🔎 ${text}`);
        if (payload.scenario_online === false) {
            setCommandStatus('场景节点未在线');
            pushStatus('⚠️ 场景节点未在线');
        } else {
            setCommandStatus(`🔎 ${text}`);
            startScenarioPolling();
        }
        return true;
    } catch (error) {
        if (error && error.name === 'AbortError') {
            return false;
        }
        console.error('场景指令失败:', error);
        pushStatus('⚠️ 场景指令不可用');
        setCommandStatus('场景指令不可用');
        return false;
    } finally {
        if (scenarioAbort === controller) {
            scenarioAbort = null;
        }
    }
}

function stopScenarioPolling() {
    if (scenarioPollTimer) {
        clearInterval(scenarioPollTimer);
        scenarioPollTimer = null;
    }
}

// 页面 Stop 键（index.html 的全局 stop）也会取消正在轮询的场景，
// 避免界面还显示“正在找…”而服务端已经停止。
window.addEventListener('rush-stop', () => {
    stopTimedMotion();
    stopScenarioPolling();
    if (scenarioAbort) {
        try { scenarioAbort.abort(); } catch (e) { /* ignore */ }
        scenarioAbort = null;
    }
    setCommandStatus('⏹ 已停止全部指令');
});

function startScenarioPolling() {
    stopScenarioPolling();
    let polls = 0;
    scenarioPollTimer = setInterval(async () => {
        polls += 1;
        if (polls > 150) { // 最长约 5 分钟
            stopScenarioPolling();
            return;
        }
        try {
            const response = await fetch('/api/voice', { cache: 'no-store' });
            if (!response.ok) return;
            const payload = await response.json();
            const scenario = payload.scenario;
            if (!scenario) return;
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

// ==================== 指令映射（支持中英文） ====================
const textCommands = {
    // 方向命令
    '前进': { key: 'up', type: 'down' },
    'forward': { key: 'up', type: 'down' },
    'go': { key: 'up', type: 'down' },
    '后退': { key: 'down', type: 'down' },
    'backward': { key: 'down', type: 'down' },
    'back': { key: 'down', type: 'down' },
    '向左': { key: 'left', type: 'down' },
    'left': { key: 'left', type: 'down' },
    '向右': { key: 'right', type: 'down' },
    'right': { key: 'right', type: 'down' },

    // 停止命令
    '停止': { key: 'stop', type: 'stop' },
    '停下': { key: 'stop', type: 'stop' },
    'stop': { key: 'stop', type: 'stop' },
    '停': { key: 'stop', type: 'stop' },

    // 动作按钮
    '三角': { key: 'triangle', type: 'press' },
    'triangle': { key: 'triangle', type: 'press' },
    '方块': { key: 'square', type: 'press' },
    'square': { key: 'square', type: 'press' },
    '圆形': { key: 'circle', type: 'press' },
    'circle': { key: 'circle', type: 'press' },
    '叉': { key: 'cross', type: 'press' },
    'cross': { key: 'cross', type: 'press' },
    'x': { key: 'cross', type: 'press' },

    // 肩键
    'L1': { key: 'l1', type: 'press' },
    'R1': { key: 'r1', type: 'press' },
    'L2': { key: 'l2', type: 'press' },
    'R2': { key: 'r2', type: 'press' },

    // 功能键
    '开始': { key: 'start', type: 'press' },
    'start': { key: 'start', type: 'press' },
    '选择': { key: 'select', type: 'press' },
    'select': { key: 'select', type: 'press' },
};

// 精确匹配优先；中文允许包含（“请前进”），英文按单词边界（避免 "next" 命中 x）。
function matchTextCommand(text) {
    const raw = String(text || '').toLowerCase().trim();
    if (!raw) return null;
    const compact = raw.replace(/[\s，。！？、,.!?]/g, '');
    for (const [keyword, action] of Object.entries(textCommands)) {
        if (keyword.toLowerCase() === compact) return action;
    }
    for (const [keyword, action] of Object.entries(textCommands)) {
        const kw = keyword.toLowerCase();
        if (/[\u4e00-\u9fff]/.test(kw) && compact.includes(kw)) return action;
    }
    for (const [keyword, action] of Object.entries(textCommands)) {
        const kw = keyword.toLowerCase();
        if (/^[a-z0-9]+$/.test(kw) && new RegExp(`(^|[^a-z0-9])${kw}([^a-z0-9]|$)`, 'i').test(raw)) {
            return action;
        }
    }
    return null;
}

// 执行文本指令
function executeTextCommand(command) {
    const matched = matchTextCommand(command);
    if (!matched) return false;

    if (matched.type === 'stop') {
        stopTimedMotion();
        sendButtonCommand('stop', 'down');
        pushStatus('⏹ 停止');
    } else if (matched.type === 'press') {
        // 瞬时按键（按下后立即松开）
        sendButtonCommand(matched.key, 'down');
        setTimeout(() => {
            sendButtonCommand(matched.key, 'up');
        }, 200);
        pushStatus(`⌨️ ${matched.key.toUpperCase()}`);
    } else {
        // 方向键只在按下时发一条；STM32 会保持该状态，
        // 2 秒后由定时器发停止，期间不再发 HTTP 心跳
        stopTimedMotion();
        sendButtonCommand(matched.key, matched.type);
        commandStopTimer = setTimeout(() => {
            stopTimedMotion();
            sendButtonCommand('stop', 'down');
        }, 2000);
        pushStatus(`⌨️ ${matched.key.toUpperCase()}`);
    }
    return true;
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
