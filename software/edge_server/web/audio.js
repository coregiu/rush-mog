// ==================== 语音识别控制功能 ====================
const voiceBtn = document.getElementById('voice-btn');
let recognition = null;
let voiceEnabled = false;
let voiceStopTimer = null;
let voiceScenarioPollTimer = null;

function stopVoiceMotion() {
    if (voiceStopTimer) {
        clearTimeout(voiceStopTimer);
        voiceStopTimer = null;
    }
}

// ==================== 语音找东西（场景编排） ====================
// 语音识别仍然在浏览器完成；识别出的文本 POST /api/voice，
// 由树莓派上的 scenario_node 解析并编排“找物/跟随/取物 -> 能力调用 -> 播报”。
const FIND_UTTERANCE_RE = /(找|寻找|搜索|look\s*for|find|where\s+is|在哪)/i;
const SCENARIO_CANCEL_RE = /(别找|不要找|不用找|不找|停止寻找|停止搜索|取消寻找|取消搜索|stop\s+looking|cancel\s+search)/i;
// 非找物场景：建图/探索/导航/回家等，交给通用场景执行接口。
const MISSION_UTTERANCE_RE = /(建图|建立地图|探索|巡检|去|前往|导航|回家|返回|厨房|客厅|充电桩|kitchen|living\s*room|charging)/i;

function isFindUtterance(text) {
    return FIND_UTTERANCE_RE.test(String(text || ''));
}

function isScenarioCancel(text) {
    return SCENARIO_CANCEL_RE.test(String(text || ''));
}

function setVoiceScenarioStatus(text) {
    if (typeof yoloStatusText !== 'undefined' && yoloStatusText) {
        yoloStatusText.textContent = text;
    }
}

// ==================== 浏览器语音播报（HTTP 下可用的兜底） ====================
// 机器人蓝牙音箱离线时，手机/PC 的 speechSynthesis 仍能在 http:// 页面朗读。
// 只在场景状态变化时播一次，避免每 2s 轮询重复念。
let voiceAnnounceKey = '';

function speakAloud(text) {
    const message = String(text || '').trim();
    if (!message || !window.speechSynthesis || typeof SpeechSynthesisUtterance === 'undefined') {
        return;
    }
    try {
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(message);
        utterance.lang = 'zh-CN';
        utterance.rate = 1.0;
        window.speechSynthesis.speak(utterance);
    } catch (error) {
        console.debug('speechSynthesis failed:', error);
    }
}

function announceOnce(key, text) {
    if (!key || key === voiceAnnounceKey) {
        return;
    }
    voiceAnnounceKey = key;
    speakAloud(text);
}

// ==================== 语音输入（HTTP 降级） ====================
// 浏览器只在“安全上下文”（HTTPS 或 localhost）里开放 Web Speech / getUserMedia。
// 用 http://<局域网IP> 打开页面时，网页拿不到麦克风；这里自动降级成文字面板：
// 点输入框后用手机键盘自带的 🎤 系统听写，同样不需要 HTTPS。
let voicePanel = null;

const VOICE_PANEL_NOTES = {
    insecure: '当前页面是 HTTP，浏览器规定网页直接调用麦克风必须使用 HTTPS，' +
        '所以页面按钮收不到音。\n\n' +
        '用语音的办法：点下面的输入框，再按手机键盘上的 🎤（系统语音输入）说话；' +
        '也可以直接打字。',
    unsupported: '这个浏览器不支持网页语音识别（Web Speech API）。\n\n' +
        '可以点下面的输入框，用键盘/系统的 🎤 听写，或直接输入文字。',
    denied: '麦克风权限被拒绝。\n\n' +
        '请在浏览器/系统设置里允许麦克风后重试；也可以点下面输入框，' +
        '用键盘 🎤 听写或直接输入文字。',
};

// 语音文本 -> 动作/场景：浏览器识别与文字面板共用同一条链路。
function handleVoiceText(plainText, confidence) {
    const text = String(plainText || '').trim();
    if (!text) return false;
    if (typeof confidence === 'number' && confidence <= 0.6) return false;

    const isStopWord = /^(停|停下|停止|stop)$/i.test(text);
    if (isScenarioCancel(text) || (isStopWord && voiceScenarioPollTimer)) {
        stopVoiceMotion();
        sendButtonCommand('stop', 'down');
        sendVoiceScenario(text);
        setVoiceScenarioStatus(`🎙️ ${text}`);
        return true;
    }
    if (isFindUtterance(text)) {
        stopVoiceMotion();
        sendButtonCommand('stop', 'down');
        sendVoiceScenario(text);
        return true;
    }
    if (MISSION_UTTERANCE_RE.test(text)) {
        stopVoiceMotion();
        sendButtonCommand('stop', 'down');
        sendVoiceScenario(text);
        return true;
    }
    if (executeVoiceCommand(text)) {
        setVoiceScenarioStatus(`"${text}"`);
        return true;
    }
    setVoiceScenarioStatus(`未识别: "${text}"`);
    return false;
}

function openVoiceInputPanel(reason) {
    if (!voicePanel) {
        voicePanel = buildVoicePanel();
    }
    voicePanel.note.textContent = VOICE_PANEL_NOTES[reason] || VOICE_PANEL_NOTES.unsupported;
    voicePanel.overlay.classList.add('open');
    window.setTimeout(() => {
        voicePanel.input.focus();
    }, 30);
}

function closeVoiceInputPanel() {
    if (voicePanel) {
        voicePanel.overlay.classList.remove('open');
    }
}

function buildVoicePanel() {
    const style = document.createElement('style');
    style.textContent = [
        '.rm-voice-overlay{position:fixed;inset:0;z-index:9999;display:none;align-items:center;',
        'justify-content:center;padding:16px;background:rgba(0,0,0,.62);backdrop-filter:blur(2px);}',
        '.rm-voice-overlay.open{display:flex;}',
        '.rm-voice-panel{width:min(440px,100%);background:#1c1c1e;color:#fff;border:1px solid #3a3a3c;',
        'border-radius:16px;box-shadow:0 24px 64px rgba(0,0,0,.6);padding:16px;box-sizing:border-box;',
        'font-family:inherit;}',
        '.rm-voice-head{display:flex;align-items:center;gap:8px;margin-bottom:10px;}',
        '.rm-voice-head h3{flex:1;margin:0;font-size:16px;font-weight:700;color:#fff;}',
        '.rm-voice-close{appearance:none;border:0;background:transparent;color:#8e8e93;font-size:22px;',
        'line-height:1;padding:2px 6px;cursor:pointer;border-radius:8px;}',
        '.rm-voice-close:hover{color:#fff;background:#2c2c2e;}',
        '.rm-voice-note{margin:0 0 12px;font-size:13px;line-height:1.65;color:#c7c7cc;white-space:pre-line;}',
        '.rm-voice-form{display:flex;gap:8px;}',
        '.rm-voice-input{flex:1;min-width:0;font:inherit;font-size:16px;padding:11px 12px;',
        'user-select:text;-webkit-user-select:text;',
        'border-radius:10px;border:1px solid #3a3a3c;background:#0f0f10;color:#fff;outline:none;}',
        '.rm-voice-input:focus{border-color:#32CD32;}',
        '.rm-voice-send{flex:none;padding:0 18px;border:0;border-radius:10px;background:#32CD32;',
        'color:#06210a;font:inherit;font-weight:700;font-size:14px;cursor:pointer;}',
        '.rm-voice-send:active{transform:translateY(1px);}',
        '.rm-voice-foot{margin-top:10px;font-size:11px;line-height:1.5;color:#8e8e93;}',
    ].join('');
    document.head.appendChild(style);

    const overlay = document.createElement('div');
    overlay.className = 'rm-voice-overlay';
    overlay.innerHTML = [
        '<div class="rm-voice-panel" role="dialog" aria-modal="true" aria-label="语音指令">',
        '  <div class="rm-voice-head">',
        '    <span aria-hidden="true">🎙️</span><h3>语音指令</h3>',
        '    <button class="rm-voice-close" type="button" aria-label="关闭">×</button>',
        '  </div>',
        '  <p class="rm-voice-note"></p>',
        '  <form class="rm-voice-form">',
        '    <input class="rm-voice-input" type="text" maxlength="200" autocomplete="off"',
        '      enterkeyhint="send" placeholder="例如：前进 / 停止 / 帮我找一下拖鞋">',
        '    <button class="rm-voice-send" type="submit">发送</button>',
        '  </form>',
        '  <div class="rm-voice-foot">支持：前进 / 后退 / 左转 / 右转 / 停止，以及“帮我找…/去…”场景指令。</div>',
        '</div>',
    ].join('');
    document.body.appendChild(overlay);

    const note = overlay.querySelector('.rm-voice-note');
    const input = overlay.querySelector('.rm-voice-input');
    const form = overlay.querySelector('.rm-voice-form');

    overlay.addEventListener('click', (event) => {
        if (event.target === overlay) {
            closeVoiceInputPanel();
        }
    });
    overlay.querySelector('.rm-voice-close').addEventListener('click', closeVoiceInputPanel);
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            closeVoiceInputPanel();
        }
    });
    form.addEventListener('submit', (event) => {
        event.preventDefault();
        const text = String(input.value || '').trim();
        if (!text) {
            return;
        }
        input.value = '';
        closeVoiceInputPanel();
        handleVoiceText(text);
    });

    return { overlay, note, input };
}


// stop 时中止在途的场景 POST，避免“stop 已下发，随后旧请求才到达”又启动场景。
let voiceScenarioAbort = null;

async function sendVoiceScenario(text) {
    if (voiceScenarioAbort) {
        try { voiceScenarioAbort.abort(); } catch (e) { /* ignore */ }
        voiceScenarioAbort = null;
    }
    const controller = new AbortController();
    voiceScenarioAbort = controller;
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
        updateStatus(`🔎 ${text}`);
        if (payload.scenario_online === false) {
            setVoiceScenarioStatus('场景节点未在线');
            updateStatus('⚠️ 场景节点未在线');
        } else {
            setVoiceScenarioStatus(`🔎 ${text}`);
            startVoiceScenarioPolling();
        }
        return true;
    } catch (error) {
        if (error && error.name === 'AbortError') {
            return false;
        }
        console.error('语音场景指令失败:', error);
        updateStatus('⚠️ 语音场景不可用');
        setVoiceScenarioStatus('语音场景不可用');
        return false;
    } finally {
        if (voiceScenarioAbort === controller) {
            voiceScenarioAbort = null;
        }
    }
}

function stopVoiceScenarioPolling() {
    if (voiceScenarioPollTimer) {
        clearInterval(voiceScenarioPollTimer);
        voiceScenarioPollTimer = null;
    }
}

// 页面 Stop 键（index.html 的全局 stop）也会取消正在轮询的语音场景，
// 避免界面还显示“正在找…”而服务端已经停止。
window.addEventListener('rush-stop', () => {
    stopVoiceMotion();
    stopVoiceScenarioPolling();
    if (voiceScenarioAbort) {
        try { voiceScenarioAbort.abort(); } catch (e) { /* ignore */ }
        voiceScenarioAbort = null;
    }
    voiceAnnounceKey = '';
    setVoiceScenarioStatus('⏹ 已停止全部指令');
});

function startVoiceScenarioPolling() {
    stopVoiceScenarioPolling();
    voiceAnnounceKey = '';
    let polls = 0;
    voiceScenarioPollTimer = setInterval(async () => {
        polls += 1;
        if (polls > 150) { // 最长约 5 分钟
            stopVoiceScenarioPolling();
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
                setVoiceScenarioStatus(`🔎 正在找${display}…`);
            } else if (state === 'following') {
                setVoiceScenarioStatus(`👣 正在跟着你…`);
            } else if (state === 'lost') {
                setVoiceScenarioStatus(`🔎 跟丢了，正在找你…`);
            } else if (state === 'at_object') {
                setVoiceScenarioStatus(`✅ 找到${display}了`);
                announceOnce(`at_object:${display}`, `找到${display}了`);
            } else if (state === 'picking' || state === 'returning' || state === 'placing') {
                setVoiceScenarioStatus(`🤖 正在处理${display}…`);
            } else if (state === 'succeeded') {
                updateStatus(`✅ ${scenarioName === 'fetch_object' ? '已送达' : '找到'}${display}`);
                setVoiceScenarioStatus(`✅ 已完成 · ${display}`);
                announceOnce(
                    `succeeded:${display}`,
                    scenarioName === 'fetch_object' ? `${display}已送达` : `找到${display}了`
                );
                stopVoiceScenarioPolling();
            } else if (state === 'failed') {
                const armMissing = detail.includes('arm.pick unavailable');
                const text = armMissing
                    ? `已找到${display}，但机械臂还没接入`
                    : `❌ 没找到${display}`;
                updateStatus(text);
                setVoiceScenarioStatus(text);
                announceOnce(`failed:${display}`, text);
                stopVoiceScenarioPolling();
            } else if (state === 'canceled') {
                updateStatus('⏹ 已停止当前场景');
                setVoiceScenarioStatus('⏹ 已停止当前场景');
                stopVoiceScenarioPolling();
            }
        } catch (error) {
            // 网络抖动时继续轮询，不打断寻找
        }
    }, 2000);
}

// 语音命令映射表（支持中英文）
const voiceCommands = {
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

// 执行语音命令
function executeVoiceCommand(command) {
    const cmd = command.toLowerCase().trim();
    let matched = null;
    
    // 查找匹配的命令
    for (const [keyword, action] of Object.entries(voiceCommands)) {
        if (cmd.includes(keyword.toLowerCase())) {
            matched = action;
            break;
        }
    }
    
    if (matched) {
        if (matched.type === 'stop') {
            // 停止所有动作（服务端已支持 button:stop:down）
            stopVoiceMotion();
            sendButtonCommand('stop', 'down');
            updateStatus('🎙️ 停止');
        } else if (matched.type === 'press') {
            // 瞬时按键（按下后立即松开）
            sendButtonCommand(matched.key, 'down');
            setTimeout(() => {
                sendButtonCommand(matched.key, 'up');
            }, 200);
            updateStatus(`🎙️ ${matched.key.toUpperCase()}`);
        } else {
            // 方向键只在按下时发一条；STM32 会保持该状态，
            // 2 秒后由定时器发停止，期间不再发 HTTP 心跳
            stopVoiceMotion();
            sendButtonCommand(matched.key, matched.type);
            voiceStopTimer = setTimeout(() => {
                stopVoiceMotion();
                sendButtonCommand('stop', 'down');
            }, 2000);
            updateStatus(`🎙️ ${matched.key.toUpperCase()}`);
        }
        return true;
    }
    
    return false;
}

// 发送按钮命令（通过 80 端口 POST /cmd）
function sendCommandButton(key, type) {
    sendButtonCommand(key, type);
}

// 发送方向命令（通过 80 端口 POST /cmd）
function sendCommand(cmd) {
    sendButtonCommand((cmd === '0' || cmd === 'stop') ? 'stop' : cmd, 'down');
}

// 初始化语音识别
function initVoiceRecognition() {
    // 检查浏览器支持
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;

    // HTTP 页面（非安全上下文）里浏览器不会给网页麦克风权限，直接降级到文字/键盘语音面板。
    if (!window.isSecureContext) {
        openVoiceInputPanel('insecure');
        return false;
    }

    if (!SpeechRecognition) {
        openVoiceInputPanel('unsupported');
        return false;
    }
    
    recognition = new SpeechRecognition();
    recognition.continuous = true; // 持续识别
    recognition.interimResults = false; // 只要最终结果
    recognition.lang = 'zh-CN'; // 默认中文
    
    // 识别结果处理
    recognition.onresult = (event) => {
        const lastResult = event.results[event.results.length - 1];
        const transcript = lastResult[0].transcript;
        const confidence = lastResult[0].confidence;
        
        console.log(`语音识别: "${transcript}" (置信度: ${Math.round(confidence * 100)}%)`);
        // 置信度过滤 + 动作/场景路由都在 handleVoiceText 里，与 HTTP 文字面板共用。
        handleVoiceText(transcript, confidence);
    };
    
    recognition.onerror = (event) => {
        console.error('语音识别错误:', event.error);
        if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
            // 权限/安全上下文问题：关掉识别，改用文字/键盘语音面板。
            voiceEnabled = false;
            voiceBtn.classList.remove('is-active');
            voiceBtn.classList.remove('animate-pulse');
            openVoiceInputPanel('denied');
        } else if (event.error === 'no-speech') {
            // 没有检测到语音，忽略
        } else {
            updateStatus('🎙️ Error: ' + event.error);
        }
    };
    
    recognition.onend = () => {
        if (voiceEnabled) {
            // 如果语音控制仍然启用，重新启动识别
            try {
                recognition.start();
            } catch (e) {
                console.log('语音识别重启失败:', e);
            }
        }
    };
    
    recognition.onstart = () => {
        updateStatus('🎙️ Listening...');
    };
    
    return true;
}

// 切换语音控制
function toggleVoiceControl() {
    if (!voiceEnabled) {
        // 开启语音控制
        if (!recognition) {
            const initialized = initVoiceRecognition();
            if (!initialized) return;
        }
        
        try {
            recognition.start();
            voiceEnabled = true;
            voiceBtn.classList.add('is-active'); // 激活态由 ps2.css 控制
            voiceBtn.classList.add('animate-pulse');
            updateStatus('🎙️ Voice ON');
        } catch (e) {
            console.error('启动语音识别失败:', e);
        }
    } else {
        // 关闭语音控制
        voiceEnabled = false;
        if (recognition) {
            recognition.stop();
        }
        stopVoiceMotion();
        // 关闭语音时兜底停车，避免上一条方向命令一直生效
        sendButtonCommand('stop', 'down');
        voiceBtn.classList.remove('is-active');
        voiceBtn.classList.remove('animate-pulse');
        updateStatus('🎙️ Voice OFF');
    }
}

// 语音按钮事件
voiceBtn.addEventListener('mousedown', () => {
    voiceBtn.classList.add('button-press');
    toggleVoiceControl();
});
voiceBtn.addEventListener('mouseup', () => {
    voiceBtn.classList.remove('button-press');
});
voiceBtn.addEventListener('mouseleave', () => {
    voiceBtn.classList.remove('button-press');
});

// 触摸事件
voiceBtn.addEventListener('touchstart', (e) => {
    e.preventDefault();
    voiceBtn.classList.add('button-press');
    toggleVoiceControl();
});
voiceBtn.addEventListener('touchend', (e) => {
    e.preventDefault();
    voiceBtn.classList.remove('button-press');
});