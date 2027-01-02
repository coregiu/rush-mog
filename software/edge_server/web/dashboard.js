/* RUSH-MOG digital twin dashboard
 * 数据源：
 *   GET  /api/modules/stream                SSE：模块注册表 + ROS/CENTER 健康状态
 *   GET  /api/body/stream                   SSE：STM32 编码器遥测实时推送（约 20Hz）
 *   GET  /api/stream                        SSE：scenario/event/device/health 统一业务事件流
 *   GET  /api/radar/stream                  SSE：/map + /scan + /center/pose 雷达地图
 *   GET  /api/modules                       模块注册表快照（SSE 不可用时的兜底）
 *   GET  /api/task-state                    场景状态 + 事件合并快照（SSE 不可用时的轮询兜底）
 *   GET  /api/body                          遥测快照（SSE 不可用时的 250ms/1s 兜底）
 *   GET  /api/radar                         雷达地图快照（SSE 不可用时的兜底）
 *   GET  /stream                            MJPEG 相机流（302 -> :8080/stream）
 *   GET  /api/modules/{id}/health           Edge Server 代理 ROS/Center 健康接口
 *   GET  /api/modules/{id}/params           Edge Server 代理/本地参数描述
 *   POST /api/modules/{id}/params           参数修改
 * 页面只访问 Edge Server，避免手机跨域/AP 客户端隔离问题。
 */
'use strict';

const API = {
  modules: '/api/modules',
  modulesStream: '/api/modules/stream',
  edge: '/api/modules/edge',
  edgeHealth: '/api/modules/edge/health',
  edgeParams: '/api/modules/edge/params',
  body: '/api/body',
  bodyStream: '/api/body/stream',
  arm: '/api/arm',
  eventStream: '/api/stream',
  taskState: '/api/task-state',
  radar: '/api/radar',
  radarStream: '/api/radar/stream',
  // 所有控制入口统一走 command（text 会被解析成 two-layer command）
  scenario: '/api/command',
  scenarioStatus: '/api/scenario',
  speaker: '/api/speaker',
  speakerAction: (action) => `/api/speaker/${encodeURIComponent(action)}`,
  microphone: '/api/microphone',
  microphoneAction: (action) => `/api/microphone/${encodeURIComponent(action)}`,
  power: '/api/power',
  module: (id) => `/api/modules/${encodeURIComponent(id)}`,
  health: (id) => `/api/modules/${encodeURIComponent(id)}/health`,
  params: (id) => `/api/modules/${encodeURIComponent(id)}/params`,
};

const MODULE_META = {
  edge: { name: 'EDGE + ROS 2', subtitle: 'Raspberry Pi 4B · 网页/底盘 + 感知/导航/健康', glyph: 'E', order: 0 },
  ros: { name: 'ROS 2', subtitle: 'Edge 内 · 感知 / 导航 / 健康', glyph: 'R', order: 1 },
  center: { name: 'CENTER SERVER', subtitle: 'SmolVLA · 推理中心', glyph: 'C', order: 2 },
};

// hardware/README.md 的 BOM 清单（按功能合并展示；音箱/麦克风为 NewMine / AM510 可选）
const HARDWARE_MODULES = [
  { id: 'pi', name: '板载计算机', model: 'Raspberry Pi 4B', glyph: 'PI' },
  { id: 'stm32', name: 'STM 控制板', model: 'STM32F103C8T6', glyph: 'MCU' },
  { id: 'lidar', name: '激光雷达', model: 'D6 / LD19', glyph: 'LID' },
  { id: 'camera', name: '深度相机', model: 'Astra Pro · RGB-D', glyph: 'CAM' },
  { id: 'imu', name: '陀螺仪', model: 'ICM-45686', glyph: 'IMU' },
  { id: 'cliff', name: '悬崖传感器', model: 'TCRT5000 ×2', glyph: 'CLF' },
  { id: 'chassis', name: '电机驱动+编码器', model: 'JGB37-520 ×4 · L298N', glyph: 'CHS' },
  { id: 'arm', name: '车载机械臂', model: ' 3D 打印 · ESP32 总线舵机', short: 'ESP32 · 总线舵机', glyph: 'ARM' },
  { id: 'power', name: '电源及转换板', model: '12V → 5V / 3.3V', glyph: 'PWR' },
  { id: 'mic', name: '麦克风', model: 'NewMine / AM510 · HFP', glyph: 'MIC' },
  { id: 'speaker', name: '音箱', model: 'NewMine / AM510 · A2DP', glyph: 'SPK' },
];

const COMMAND_LABELS = {
  '0': '停止', '1': '前进', '2': '后退', '3': '左移', '4': '右移',
  '5': '左前', '6': '右前', '7': '左后', '8': '右后',
  '9': '左转', 'A': '右转', 'B': '左大转', 'C': '右大转',
  'D': '自检', 'E': '加速', 'F': '减速', 'G': '左微调', 'H': '右微调',
  'I': '直行', 'J': '复位', 'K': '下一曲', 'L': '上一曲',
  'M': '音量+', 'N': '音量-', 'O': '停止播放', 'P': '播放',
  'Q': '机械臂回零', 'R': '机械臂卸力', 'S': '机械臂保持',
  'T': '夹爪张开', 'U': '夹爪闭合', 'W': '机械臂关节',
};

const SOURCE_LABELS = {
  web: '网页手柄',
  ros: 'ROS /cmd_vel',
  api: 'API raw',
  system: '系统',
  safety: '安全',
  serial: '串口',
  idle: '空闲',
};

const EVENT_KIND_LABELS = {
  command: 'CMD',
  system: 'SYS',
  serial: 'LINK',
  safety: 'SAFE',
  cliff: 'CLIFF',
  error: 'ERR',
  voice: 'VOICE',
  scenario: 'SCEN',
  arm: 'ARM',
};

const BODY_MOTORS = [
  { id: 'fl', name: '左前 FL' },
  { id: 'fr', name: '右前 FR' },
  { id: 'rl', name: '左后 RL' },
  { id: 'rr', name: '右后 RR' },
];

const BODY_LIMITS = {
  maxSpeed: 1.4,
  maxWheel: 1.2,
  wheelRadius: 0.048,
  rotationRadius: 0.19,
  history: 60,
};

const STATUS_LABEL = {
  ok: '正常',
  degraded: '降级',
  error: '故障',
  starting: '启动中',
  unknown: '未知',
  disabled: '禁用',
  offline: '离线',
};

const STATUS_RANK = { ok: 0, disabled: 1, unknown: 2, starting: 3, degraded: 4, error: 5, offline: 6 };

const state = {
  registry: null,
  edge: null,
  modules: {},
  health: {},
  params: {},
  activeModule: null,
  activeTab: 'params',
  lastSync: 0,
  lastError: '',
  polling: false,
  pollTimer: null,
  clockTimer: null,
  modulesStream: null,
  modulesStreamReady: false,
  modulesStreamFailures: 0,
  radarStream: null,
  radarStreamReady: false,
  radarStreamFailures: 0,
  bodyPolling: false,
  bodyPollTimer: null,
  bodyFastPollTimer: null,
  bodyStream: null,
  bodyStreamReady: false,
  bodyStreamFailures: 0,
  bodyFailures: 0,
  bodyTelemetry: null,
  twinRenderAt: 0,
  motion: null,
  arm: null,
  armSending: false,
  events: [],
  eventTotal: 0,
  lastEventId: 0,
  eventsPolling: false,
  eventStream: null,
  eventStreamReady: false,
  eventStreamFailures: 0,
  speaker: null,
  speakerPolling: false,
  speakerTimer: null,
  speakerVolumeEditing: false,
  speakerError: '',
  microphone: null,
  microphonePolling: false,
  microphoneTimer: null,
  microphoneError: '',
  radar: null,
  radarError: '',
  radarPolling: false,
  radarTimer: null,
  scenario: null,
  scenarioError: '',
  scenarioSending: false,
  scenarioPolling: false,
  scenarioTimer: null,
  scenarioWasActive: false,
  videoReady: false,
  power: null,
  powerPolling: false,
  powerTimer: null,
  powerError: '',
  body: {
    lastOdom: null,
    sessionDistance: 0,
    history: [],
    historySync: 0,
    historyKey: '',
    historyAt: 0,
    latest: null,
  },
};

function $(selector, root = document) { return root.querySelector(selector); }
function $$(selector, root = document) { return Array.from(root.querySelectorAll(selector)); }

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function fmtNumber(value, digits = 1) {
  const n = numberOrNull(value);
  if (n === null) return '--';
  if (Math.abs(n) >= 1000) return n.toFixed(0);
  return n.toFixed(digits).replace(/\.0+$/, '');
}

function fmtBytes(value) {
  const n = numberOrNull(value);
  if (n === null || n < 0) return '--';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

function fmtDuration(seconds) {
  const n = numberOrNull(seconds);
  if (n === null || n < 0) return '--';
  if (n < 60) return `${Math.floor(n)}s`;
  const m = Math.floor(n / 60);
  const s = Math.floor(n % 60);
  if (m < 60) return `${m}m ${String(s).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, '0')}m`;
}

function fmtAge(ms) {
  const n = numberOrNull(ms);
  if (n === null || n < 0) return '--';
  if (n < 1000) return `${Math.floor(n)}ms`;
  return `${Math.floor(n / 1000)}s`;
}

function fmtTime(date = new Date()) {
  return date.toLocaleTimeString('zh-CN', { hour12: false });
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function wrapPi(rad) {
  return Math.atan2(Math.sin(rad), Math.cos(rad));
}

function normalizeDegrees(deg) {
  const value = deg % 360;
  return value < 0 ? value + 360 : value;
}

function fmtDistance(meters) {
  const n = numberOrNull(meters);
  if (n === null) return { value: '--', unit: 'm' };
  if (n >= 1000) return { value: (n / 1000).toFixed(2), unit: 'km' };
  if (n >= 100) return { value: n.toFixed(1), unit: 'm' };
  return { value: n.toFixed(2), unit: 'm' };
}

function statusLabel(status) { return STATUS_LABEL[status] || status || '未知'; }
function statusRank(status) { return STATUS_RANK[status] == null ? STATUS_RANK.unknown : STATUS_RANK[status]; }

function worstStatus(statuses) {
  let worst = 'ok';
  for (const status of statuses) {
    if (statusRank(status) > statusRank(worst)) worst = status;
  }
  return worst;
}

async function fetchJson(url, options = {}, timeoutMs = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, cache: 'no-store', signal: controller.signal });
    const text = await response.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = { raw: text }; }
    }
    if (!response.ok) {
      const message = data && data.error && data.error.message
        ? data.error.message
        : `HTTP ${response.status}`;
      const error = new Error(message);
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function moduleHealth(id) {
  if (id === 'edge') return state.edge;
  return state.health[id] || null;
}

function moduleRegistry(id) {
  if (id === 'edge') return state.edge;
  return state.modules[id] || null;
}

// EDGE 与 ROS 2 同机：合并成一张卡/一个节点显示，状态取两者中最差的。
function edgeCombinedInfo() {
  const edge = state.edge;
  const ros = state.health.ros;
  if (!edge && !ros) return null;
  const status = worstStatus([
    edge ? (edge.status || 'unknown') : 'unknown',
    ros ? (ros.status || 'unknown') : 'unknown',
  ]);
  const rosSummary = (ros && ros.summary) || {};
  const bits = [];
  if (edge && edge.summary) bits.push(edge.summary);
  if (ros) bits.push(`ROS 设备 ${rosSummary.ok || 0}/${rosSummary.total || 0}`);
  return {
    id: 'edge',
    status,
    rawStatus: status,
    stale: false,
    name: MODULE_META.edge.name,
    version: (edge && edge.version) || (ros && ros.version) || '',
    ip: (edge && edge.ip) || '',
    summary: bits.join(' · ') || '等待 EDGE / ROS 数据',
    uptimeSec: edge && edge.params && edge.params.uptime_ms
      ? edge.params.uptime_ms / 1000
      : (ros ? ros.uptime_sec : null),
    health: ros,
    registry: edge,
    edge,
    ros,
  };
}

function moduleInfo(id) {
  if (id === 'edge') return edgeCombinedInfo();
  const health = moduleHealth(id);
  const registry = moduleRegistry(id);
  if (!health && !registry) return null;
  const status = (health && health.status) || (registry && registry.status) || 'unknown';
  const stale = Boolean(registry && registry.stale && !health);
  return {
    id,
    status: stale ? 'unknown' : status,
    rawStatus: status,
    stale,
    name: (registry && registry.name) || MODULE_META[id].name,
    version: (health && health.version) || (registry && registry.version) || '',
    ip: (registry && registry.ip) || '',
    summary: (health && health.reason) || (registry && registry.summary) || '',
    uptimeSec: health ? health.uptime_sec : null,
    health,
    registry,
  };
}

function moduleIds() { return ['edge', 'center']; }

function overallStatus() {
  // CENTER 是可选模块：未上报时不应把整机状态拉成“未知/降级”。
  const statuses = moduleIds()
    .map((id) => moduleInfo(id))
    .filter(Boolean)
    .map((info) => info.status);
  if (statuses.length === 0) return 'unknown';
  if (statuses.includes('error')) return 'error';
  if (statuses.includes('degraded')) return 'degraded';
  if (statuses.includes('starting')) return 'starting';
  if (statuses.includes('unknown') || statuses.includes('offline')) return 'unknown';
  if (statuses.every((s) => s === 'disabled')) return 'disabled';
  return 'ok';
}

async function loadRegistry() {
  const data = await fetchJson(API.modules);
  state.registry = data;
  state.edge = data.edge || null;
  state.modules = {};
  for (const module of data.modules || []) {
    if (module && module.id) state.modules[module.id] = module;
  }
  state.lastError = '';
}

async function fallbackRegistry() {
  const status = await fetchJson('/status');
  state.edge = {
    id: 'edge',
    name: 'Edge Server',
    version: 'legacy',
    ip: location.hostname,
    status: status.camera ? 'ok' : 'degraded',
    summary: `camera=${status.camera ? 'on' : 'off'}`,
    stale: false,
    params: status,
  };
  state.modules = {};
  state.registry = { ok: true, edge: state.edge, modules: [], legacy: true };
}

async function fetchModuleJson(id, kind) {
  const primary = kind === 'health' ? API.health(id) : API.params(id);
  try {
    return await fetchJson(primary);
  } catch (primaryError) {
    const registry = state.modules[id];
    const direct = registry && (kind === 'health' ? registry.health_url : registry.params_url);
    if (direct) {
      try {
        return await fetchJson(direct);
      } catch (directError) {
        primaryError.directError = directError;
      }
    }
    throw primaryError;
  }
}

function applyModulesStreamPayload(payload) {
  if (!payload || typeof payload !== 'object') return;
  const modulesPayload = payload.modules;
  if (modulesPayload && typeof modulesPayload === 'object') {
    state.registry = modulesPayload;
    state.edge = modulesPayload.edge || null;
    state.modules = {};
    for (const module of modulesPayload.modules || []) {
      if (module && module.id) state.modules[module.id] = module;
    }
  }
  const health = payload.health;
  if (health && typeof health === 'object') {
    for (const id of ['ros', 'center']) {
      if (Object.prototype.hasOwnProperty.call(health, id)) {
        state.health[id] = health[id] || null;
      }
    }
  }
  const errors = payload.health_errors || {};
  const firstErrorId = Object.keys(errors)[0];
  state.lastError = firstErrorId
    ? `${firstErrorId}: ${errors[firstErrorId]}`
    : '';
  state.lastSync = Date.now();
  renderAll();
}

function stopModulesStream() {
  const source = state.modulesStream;
  state.modulesStream = null;
  state.modulesStreamReady = false;
  if (source) {
    try {
      source.close();
    } catch (error) {
      // EventSource 已经关闭时忽略。
    }
  }
}

function startModulesStream() {
  stopModulesStream();
  state.modulesStreamFailures = 0;
  if (typeof window.EventSource !== 'function') return;
  let source = null;
  try {
    source = new window.EventSource(API.modulesStream);
  } catch (error) {
    return;
  }
  state.modulesStream = source;
  source.onopen = () => {
    if (state.modulesStream !== source) return;
    state.modulesStreamReady = true;
    state.modulesStreamFailures = 0;
  };
  source.onmessage = (event) => {
    if (state.modulesStream !== source) return;
    const payload = parseSseData(event);
    if (payload) applyModulesStreamPayload(payload);
  };
  source.onerror = () => {
    if (state.modulesStream !== source) return;
    // EventSource 自动重连；断线/旧服务期间恢复 REST 轮询兜底。
    state.modulesStreamReady = false;
    state.modulesStreamFailures += 1;
    if (state.modulesStreamFailures === 1) poll();
  };
}

function ensureModulesStream() {
  if (state.modulesStream) return;
  state.modulesStreamFailures = 0;
  startModulesStream();
}

async function poll() {
  if (state.polling) return;
  state.polling = true;
  setSyncText('同步中…');
  try {
    try {
      await loadRegistry();
    } catch (error) {
      if (error.status === 404) {
        await fallbackRegistry();
      } else {
        throw error;
      }
    }

    await Promise.all(['ros', 'center'].map(async (id) => {
      if (!state.modules[id]) {
        state.health[id] = null;
        return;
      }
      try {
        state.health[id] = await fetchModuleJson(id, 'health');
      } catch (error) {
        state.health[id] = null;
        state.lastError = `${id}: ${error.message}`;
      }
    }));

    state.lastSync = Date.now();
    renderAll();
  } catch (error) {
    state.lastError = error.message || String(error);
    renderConnectionError();
  } finally {
    state.polling = false;
    updateSyncText();
  }
}

function setSyncText(text) {
  const el = $('#sync-state');
  if (el) el.textContent = text;
}

function updateSyncText() {
  const el = $('#sync-state');
  if (!el) return;
  if (!state.lastSync) {
    el.textContent = state.lastError ? `连接失败：${state.lastError}` : '等待数据';
    return;
  }
  const age = Math.max(0, Date.now() - state.lastSync);
  const count = Object.keys(state.modules).length + (state.edge ? 1 : 0);
  el.textContent = `${count} 个模块 · ${fmtAge(age)}前同步${state.lastError ? ' · ' + state.lastError : ''}`;
}

function mecanumWheelSpeeds(vx, vy, wz) {
  const k = BODY_LIMITS.rotationRadius * wz;
  return [vx - vy - k, vx + vy + k, vx + vy - k, vx - vy + k];
}

function mecanumTwistFromWheels(speeds) {
  const fl = speeds[0];
  const fr = speeds[1];
  const rl = speeds[2];
  const rr = speeds[3];
  return {
    vx: (fl + fr + rl + rr) / 4,
    vy: (-fl + fr + rl - rr) / 4,
    wz: (-fl + fr - rl + rr) / (4 * BODY_LIMITS.rotationRadius),
  };
}

function bodyMotionLabel(data) {
  if (!data.hasOdom || data.speed === null) return '待上报';
  const vx = data.vx == null ? 0 : data.vx;
  const vy = data.vy == null ? 0 : data.vy;
  const wz = data.wz == null ? 0 : data.wz;
  if (Math.abs(wz) > 0.2 && Math.abs(vx) < 0.05 && Math.abs(vy) < 0.05) return '原地转向';
  if (Math.abs(vy) > 0.05 && Math.abs(vx) < 0.05) return '横移';
  if (vx > 0.03) return '前进';
  if (vx < -0.03) return '后退';
  if (data.speed > 0.03) return '移动';
  return '停止';
}

function collectBodyTelemetry(now = Date.now()) {
  const ros = state.health.ros || {};
  const devices = Array.isArray(ros.devices) ? ros.devices : [];
  const byId = {};
  for (const device of devices) {
    if (device && device.id) byId[device.id] = device;
  }
  const odom = byId.odom || null;
  const base = byId.base || null;
  const battery = byId.battery || null;
  const om = (odom && odom.metrics) || {};
  const bm = (base && base.metrics) || {};
  const bat = (battery && battery.metrics) || {};

  // Edge Server 缓存了 STM32 编码器遥测；优先用较新的那份（SSE / 快速轮询 / 完整轮询）。
  const fastBody = state.bodyTelemetry;
  const edgeBody = state.edge && state.edge.body ? state.edge.body : null;
  let espBody = fastBody;
  if (edgeBody) {
    const fastAge = fastBody ? numberOrNull(fastBody.age_ms) : null;
    const edgeAge = numberOrNull(edgeBody.age_ms);
    if (!fastBody || (edgeAge !== null && (fastAge === null || edgeAge < fastAge))) {
      espBody = edgeBody;
    }
  }
  const bodyWheels = espBody && Array.isArray(espBody.wheel_mm_s) ? espBody.wheel_mm_s : null;
  const bodyLive = Boolean(
    espBody
    && espBody.valid === true
    && espBody.stale !== true
    && bodyWheels
    && bodyWheels.length >= 4
    && bodyWheels.slice(0, 4).every((value) => numberOrNull(value) !== null)
  );
  const bodyWheelSpeeds = bodyLive ? bodyWheels.slice(0, 4).map((value) => Number(value) / 1000) : null;
  const bodyDistanceMm = espBody ? numberOrNull(espBody.distance_mm) : null;

  const x = numberOrNull(om.x);
  const y = numberOrNull(om.y);
  const yaw = numberOrNull(om.yaw);
  let vx = numberOrNull(om.vx);
  let vy = numberOrNull(om.vy);
  let wz = numberOrNull(om.wz);
  let twistSource = 'none';
  if (vx !== null && vy !== null && wz !== null) twistSource = 'telemetry';

  const sampleTime = state.lastSync || now;
  let derivedSpeed = null;
  let derivedVx = null;
  let derivedVy = null;
  let derivedWz = null;

  if (x !== null && y !== null) {
    const last = state.body.lastOdom;
    if (last && sampleTime > last.t) {
      const dt = (sampleTime - last.t) / 1000;
      if (dt >= 0.2 && dt <= 120) {
        const dx = x - last.x;
        const dy = y - last.y;
        const step = Math.hypot(dx, dy);
        if (step < 5) {
          if (numberOrNull(om.distance) === null) {
            state.body.sessionDistance += step;
          }
          const midYaw = yaw === null ? (last.yaw || 0) : yaw;
          const c = Math.cos(midYaw);
          const s = Math.sin(midYaw);
          derivedVx = (dx * c + dy * s) / dt;
          derivedVy = (-dx * s + dy * c) / dt;
          derivedWz = yaw !== null && last.yaw !== null ? wrapPi(yaw - last.yaw) / dt : 0;
          derivedSpeed = Math.hypot(derivedVx, derivedVy);
        }
      }
    }
    state.body.lastOdom = { x, y, yaw, t: sampleTime };
  }

  const telemetrySpeed = numberOrNull(om.speed);
  let speed = telemetrySpeed;
  if (speed === null && vx !== null && vy !== null) speed = Math.hypot(vx, vy);
  if (speed === null) speed = derivedSpeed;
  if (twistSource === 'none' && derivedVx !== null) {
    vx = derivedVx;
    vy = derivedVy;
    wz = derivedWz;
    twistSource = 'derived';
  }

  if (bodyLive) {
    const bodyTwist = mecanumTwistFromWheels(bodyWheelSpeeds);
    vx = bodyTwist.vx;
    vy = bodyTwist.vy;
    wz = bodyTwist.wz;
    speed = Math.hypot(vx, vy);
    twistSource = 'stm32';
  }

  const telemetryDistance = numberOrNull(om.distance);
  let distance = telemetryDistance === null ? state.body.sessionDistance : telemetryDistance;
  let distanceSource = telemetryDistance === null ? 'session' : 'ros';
  if (bodyLive && bodyDistanceMm !== null && bodyDistanceMm >= 0) {
    distance = bodyDistanceMm / 1000;
    distanceSource = 'stm32';
  }

  let wheelSpeeds = null;
  let wheelSource = 'none';
  if (bodyLive) {
    wheelSpeeds = bodyWheelSpeeds;
    wheelSource = 'stm32';
  } else {
    const baseWheels = Array.isArray(bm.wheel_speeds) ? bm.wheel_speeds : null;
    if (baseWheels && baseWheels.length >= 4 && baseWheels.slice(0, 4).every((value) => numberOrNull(value) !== null)) {
      wheelSpeeds = baseWheels.slice(0, 4).map(Number);
      wheelSource = 'base';
    } else if (vx !== null && vy !== null && wz !== null) {
      wheelSpeeds = mecanumWheelSpeeds(vx, vy, wz);
      wheelSource = 'odom';
    }
  }

  const voltage = numberOrNull(bat.voltage) !== null
    ? numberOrNull(bat.voltage)
    : (numberOrNull(bm.battery_mv) !== null ? numberOrNull(bm.battery_mv) / 1000 : null);
  let percent = numberOrNull(bat.percentage);
  if (percent !== null && percent < 0) percent = null;
  const current = numberOrNull(bm.current_ma) === null ? null : numberOrNull(bm.current_ma) / 1000;
  const encoderOk = typeof bm.encoder_ok === 'boolean' ? bm.encoder_ok : null;
  const imuOk = typeof bm.imu_ok === 'boolean' ? bm.imu_ok : null;
  const estop = typeof bm.estop === 'boolean'
    ? bm.estop
    : (ros.emergency_stop == null ? null : Boolean(ros.emergency_stop));

  const hasOdom = Boolean(bodyLive || (odom && (x !== null || y !== null || speed !== null)));
  return {
    odom,
    base,
    battery,
    body: espBody,
    bodyLive,
    bodyDistanceMm,
    status: bodyLive ? 'ok' : (odom ? (odom.status || 'unknown') : 'unknown'),
    hasOdom,
    speed,
    vx,
    vy,
    wz,
    twistSource,
    distance,
    distanceSource,
    wheelSpeeds,
    wheelSource,
    yaw,
    rate: bodyLive ? (numberOrNull(espBody.rate_hz) || 10) : (odom ? numberOrNull(odom.rate_hz) : null),
    voltage,
    percent,
    current,
    encoderOk,
    imuOk,
    estop,
    baseOnline: Boolean(base),
    sampleTime,
  };
}

function initGauge() {
  const ticks = $('#body-gauge-ticks');
  if (!ticks || ticks.childElementCount) return;
  const ns = 'http://www.w3.org/2000/svg';
  for (let i = 0; i <= 6; i += 1) {
    const angle = Math.PI - (i / 6) * Math.PI;
    const inner = i % 2 === 0 ? 84 : 88;
    const line = document.createElementNS(ns, 'line');
    line.setAttribute('x1', (120 + Math.cos(angle) * 92).toFixed(2));
    line.setAttribute('y1', (112 - Math.sin(angle) * 92).toFixed(2));
    line.setAttribute('x2', (120 + Math.cos(angle) * inner).toFixed(2));
    line.setAttribute('y2', (112 - Math.sin(angle) * inner).toFixed(2));
    ticks.appendChild(line);
  }
}

function initMotorCards() {
  const grid = $('#motor-grid');
  if (!grid || grid.childElementCount) return;
  grid.innerHTML = BODY_MOTORS.map((motor) => `
    <article class="motor-card" data-motor="${motor.id}" data-dir="idle">
      <div class="motor-top">
        <span class="motor-name">${escapeHtml(motor.name)}</span>
        <span class="motor-dir" data-motor-dir>--</span>
      </div>
      <div class="motor-body">
        <svg class="motor-wheel" viewBox="0 0 48 48" aria-hidden="true">
          <circle class="mw-tire" cx="24" cy="24" r="20"/>
          <g class="mw-spin">
            <circle class="mw-rim" cx="24" cy="24" r="11"/>
            <g class="mw-spokes"><path d="M24 7 V41 M7 24 H41 M12 12 L36 36 M12 36 L36 12"/></g>
            <circle class="mw-hub" cx="24" cy="24" r="3"/>
          </g>
        </svg>
        <div class="motor-read">
          <div><strong data-motor-rpm>--</strong><span>RPM</span></div>
          <div><strong data-motor-ms>--</strong><span>m/s</span></div>
        </div>
      </div>
      <div class="motor-bar"><i data-motor-bar></i></div>
    </article>`).join('');
}

function setFlag(element, stateClass, label) {
  if (!element) return;
  element.classList.remove('is-on', 'is-ok', 'is-fault');
  if (stateClass) element.classList.add(stateClass);
  if (label) element.textContent = label;
}

function renderSpeedSpark(data) {
  const line = $('#speed-spark-line');
  const area = $('#speed-spark-area');
  const note = $('#body-hint');
  if (note) {
    if (data.bodyLive) note.textContent = '轮速/里程来自 STM32 编码器 · 经 Edge Server 上报';
    else if (!data.hasOdom) note.textContent = '等待 STM32 编码器或 ROS /odom 上报';
    else if (data.wheelSource === 'base') note.textContent = '轮速来自 /base/status · 速度/里程来自 /odom';
    else if (data.twistSource === 'telemetry') note.textContent = '速度/轮速来自 /odom 实时 twist · 里程累计自 ROS';
    else note.textContent = '速度/里程由 /odom 位姿推算';
  }
  if (!line || !area) return;
  const values = state.body.history;
  if (values.length < 2) {
    line.setAttribute('points', '');
    area.setAttribute('d', '');
    return;
  }
  const width = 600;
  const height = 56;
  const pad = 4;
  const max = Math.max(0.4, ...values) * 1.12;
  const points = values.map((value, index) => {
    const x = (index / (values.length - 1)) * width;
    const y = height - pad - clamp(value / max, 0, 1) * (height - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  line.setAttribute('points', points.join(' '));
  area.setAttribute('d', `M 0 ${height} L ${points.join(' L ')} L ${width} ${height} Z`);
}

function renderBody() {
  initGauge();
  initMotorCards();
  const data = collectBodyTelemetry();
  state.body.latest = data;

  const panel = $('#body-panel');
  if (panel) panel.classList.toggle('is-empty', !data.hasOdom);

  const led = $('#body-led');
  if (led) led.className = `led status-${data.hasOdom ? data.status : 'unknown'}`;

  const source = $('#body-source');
  if (source) {
    if (data.bodyLive) {
      const transport = state.bodyStreamReady ? 'SSE' : (state.bodyFastPollTimer ? '250ms' : '1s');
      source.textContent = `STM32 实时 · ${transport}`;
    } else if (data.hasOdom) {
      source.textContent = data.twistSource === 'telemetry' ? 'ODOM 实时' : 'ODOM 推算';
    } else {
      source.textContent = '等待 /odom';
    }
    source.className = `status-chip status-${data.hasOdom ? data.status : 'unknown'}`;
  }

  const speed = data.hasOdom ? data.speed : null;
  const speedEl = $('#body-speed');
  if (speedEl) speedEl.textContent = speed === null ? '--' : speed.toFixed(2);
  const kmhEl = $('#body-speed-kmh');
  if (kmhEl) kmhEl.textContent = speed === null ? '--' : (speed * 3.6).toFixed(2);
  const motionEl = $('#body-motion');
  if (motionEl) motionEl.textContent = bodyMotionLabel(data);

  const pct = speed === null ? 0 : clamp(speed / BODY_LIMITS.maxSpeed, 0, 1);
  const fill = $('#body-gauge-fill');
  if (fill) fill.setAttribute('stroke-dasharray', `${(pct * 100).toFixed(1)} 100`);
  const needle = $('#body-needle');
  if (needle) needle.setAttribute('transform', `rotate(${(pct * 180).toFixed(1)} 120 112)`);

  const rateLabel = $('#body-rate-label');
  if (rateLabel) rateLabel.textContent = data.bodyLive ? 'BODY' : 'ODOM';
  const rateEl = $('#body-odom-rate');
  if (rateEl) rateEl.textContent = data.rate === null ? '--' : `${fmtNumber(data.rate)}Hz`;

  const odo = data.hasOdom ? fmtDistance(data.distance) : { value: '--', unit: 'm' };
  const odoEl = $('#body-odo');
  if (odoEl) odoEl.textContent = odo.value;
  const odoUnit = $('#body-odo-unit');
  if (odoUnit) odoUnit.textContent = odo.unit;
  const odoNote = $('#body-odo-note');
  if (odoNote) {
    if (!data.hasOdom) {
      odoNote.textContent = '等待里程计';
    } else if (data.distanceSource === 'stm32') {
      odoNote.textContent = 'STM32 编码器累计';
    } else if (data.distanceSource === 'ros') {
      odoNote.textContent = 'ROS 启动后累计';
    } else {
      odoNote.textContent = '本次监控累计';
    }
  }

  const headingEl = $('#body-heading');
  if (headingEl) {
    headingEl.textContent = data.yaw === null ? '--' : `${normalizeDegrees(data.yaw * 180 / Math.PI).toFixed(1)}°`;
  }

  const batteryEl = $('#body-battery');
  if (batteryEl) {
    if (data.voltage === null && data.percent === null) {
      batteryEl.textContent = '--';
    } else {
      const volts = data.voltage === null ? '--' : `${data.voltage.toFixed(2)}V`;
      const percentText = data.percent === null ? '--' : `${data.percent.toFixed(0)}%`;
      batteryEl.textContent = `${volts} · ${percentText}`;
    }
  }
  const currentEl = $('#body-current');
  if (currentEl) currentEl.textContent = data.current === null ? '--' : `${data.current.toFixed(2)}A`;
  const encoderEl = $('#body-encoder');
  if (encoderEl) {
    if (data.encoderOk !== null) encoderEl.textContent = data.encoderOk ? 'OK' : 'FAULT';
    else encoderEl.textContent = data.bodyLive ? 'OK' : '--';
  }

  setFlag($('#body-estop'), data.estop === null ? '' : (data.estop ? 'is-on' : 'is-ok'), 'E-STOP');
  setFlag($('#body-imu'), data.imuOk === null ? '' : (data.imuOk ? 'is-ok' : 'is-fault'), 'IMU');
  setFlag($('#body-link'), data.baseOnline ? 'is-ok' : '', '/BASE');

  const wheelSpeeds = data.hasOdom ? data.wheelSpeeds : null;
  BODY_MOTORS.forEach((motor, index) => {
    const card = $(`.motor-card[data-motor="${motor.id}"]`);
    if (!card) return;
    const rpmEl = $('[data-motor-rpm]', card);
    const msEl = $('[data-motor-ms]', card);
    const dirEl = $('[data-motor-dir]', card);
    const barEl = $('[data-motor-bar]', card);
    const raw = wheelSpeeds && wheelSpeeds[index] !== undefined ? numberOrNull(wheelSpeeds[index]) : null;
    if (raw === null) {
      card.dataset.dir = 'idle';
      card.classList.remove('is-spinning');
      if (rpmEl) rpmEl.textContent = '--';
      if (msEl) msEl.textContent = '--';
      if (dirEl) dirEl.textContent = '--';
      if (barEl) barEl.style.width = '0%';
      return;
    }
    const rpm = Math.abs(raw) / (2 * Math.PI * BODY_LIMITS.wheelRadius) * 60;
    const direction = raw > 0.02 ? 'fwd' : (raw < -0.02 ? 'rev' : 'idle');
    card.dataset.dir = direction;
    if (rpmEl) rpmEl.textContent = rpm >= 100 ? rpm.toFixed(0) : rpm.toFixed(1);
    if (msEl) msEl.textContent = raw.toFixed(2);
    if (dirEl) dirEl.textContent = direction === 'fwd' ? '正转' : (direction === 'rev' ? '反转' : '停');
    if (barEl) barEl.style.width = `${clamp(Math.abs(raw) / BODY_LIMITS.maxWheel * 100, 0, 100).toFixed(1)}%`;
    const spinning = Math.abs(raw) > 0.02;
    card.classList.toggle('is-spinning', spinning);
    if (spinning) {
      const period = clamp(0.3 / Math.abs(raw), 0.25, 2.4);
      card.style.setProperty('--spin', `${period.toFixed(2)}s`);
    }
  });

  const historyKey = data.bodyLive && data.body
    ? `b:${data.body.seq}`
    : (state.lastSync ? `o:${state.lastSync}` : '');
  if (historyKey && state.body.historyKey !== historyKey) {
    state.body.historyKey = historyKey;
    // 20Hz 推送下按 2Hz 采样，60 个点仍覆盖约 30s，曲线不会变成 3 秒噪声。
    const nowMs = Date.now();
    if (speed !== null && (!state.body.historyAt || nowMs - state.body.historyAt >= 500)) {
      state.body.historyAt = nowMs;
      state.body.history.push(speed);
      if (state.body.history.length > BODY_LIMITS.history) state.body.history.shift();
    }
  }
  renderSpeedSpark(data);
}

function armPanelStatus(arm) {
  if (!arm) return { status: 'unknown', label: '等待遥测' };
  if (arm.enabled === false) return { status: 'disabled', label: '禁用' };
  const interlock = arm.interlock || {};
  if (!arm.transport_connected) return { status: 'unknown', label: 'ESP32 未连接' };
  if (!arm.valid || arm.stale) return { status: 'unknown', label: '遥测超时' };
  if (!arm.ready) return { status: 'error', label: '未就绪' };
  if (interlock.arm_block_reason) return { status: 'degraded', label: '已锁定' };
  if (arm.busy) return { status: 'starting', label: '动作中' };
  if (arm.relaxed) return { status: 'degraded', label: '已卸力' };
  if (interlock.drive_blocked) return { status: 'degraded', label: '锁定底盘' };
  return { status: 'ok', label: '就绪' };
}

function renderArm() {
  const panel = $('#arm-panel');
  if (!panel) return;
  const arm = state.arm;
  const info = armPanelStatus(arm);
  panel.dataset.status = info.status;

  const stateChip = $('#arm-state');
  if (stateChip) {
    stateChip.textContent = info.label;
    stateChip.className = `status-chip status-${info.status}`;
  }
  const led = $('#arm-led');
  if (led) led.className = `led status-${info.status}`;

  const interlock = (arm && arm.interlock) || {};
  const blockedReason = String(interlock.arm_block_reason || '').trim();
  const operable = Boolean(arm && arm.enabled !== false && arm.online && !blockedReason);

  const banner = $('#arm-interlock');
  if (banner) {
    let text = '等待 ESP32 机械臂 HTTP 长连接与遥测…';
    let cls = '';
    if (!arm) {
      text = '等待 ESP32 机械臂 HTTP 长连接与遥测；请确认 ESP32 已上电联网并连接 /api/arm/stream';
      cls = 'is-locked';
    } else if (arm.enabled === false) {
      text = '机械臂在配置中未启用（arm.enabled=false）';
      cls = 'is-error';
    } else if (!arm.transport_connected) {
      text = 'ESP32 机械臂控制器未连接：等待 ESP32 建立 HTTP 长连接（GET /api/arm/stream）';
      cls = 'is-locked';
    } else if (!arm.valid || arm.stale) {
      text = '等待 ESP32 机械臂 HTTP 长连接与遥测；请确认 ESP32 已上电联网并连接 /api/arm/stream';
      cls = 'is-locked';
    } else if (!arm.ready) {
      text = 'ESP32 机械臂未就绪：检查 ESP32 与总线舵机的 UART/供电及总线转接板（ZL-IS2）';
      cls = 'is-error';
    } else if (blockedReason) {
      text = `🔒 机械臂已锁定：${blockedReason}`;
      cls = 'is-locked';
    } else if (arm.relaxed) {
      text = '机械臂已卸力：底盘行驶已锁定，点击“保持/停止”“回零”或设置关节重新上力';
      cls = 'is-locked';
    } else if (arm.busy || interlock.drive_blocked) {
      text = `机械臂动作中：${interlock.drive_block_reason || '完成后自动解锁底盘'}`;
      cls = 'is-locked';
    } else {
      text = '机械臂就绪 · 与底盘分离操作；小车行驶时自动锁定';
      cls = 'is-ready';
    }
    banner.textContent = text;
    banner.className = `arm-banner${cls ? ` ${cls}` : ''}`;
  }

  const angles = (arm && arm.servo_angles) || {};
  const limits = (arm && arm.joint_limits_deg) || {};
  for (const slider of $$('[data-joint-slider]')) {
    const joint = slider.dataset.joint;
    const bounds = limits[joint];
    if (Array.isArray(bounds) && bounds.length >= 2) {
      slider.min = String(bounds[0]);
      slider.max = String(bounds[1]);
    }
    const serverValue = angles[joint] != null ? Math.round(Number(angles[joint])) : null;
    const focused = document.activeElement === slider;
    if (serverValue !== null && !focused) {
      slider.value = String(serverValue);
    }
    const valueEl = $(`[data-joint-value="${joint}"]`);
    if (valueEl) {
      valueEl.textContent = `${Math.round(Number(slider.value))}°`;
    }
    slider.disabled = !operable;
    const row = slider.closest('.arm-joint');
    if (row) row.classList.toggle('is-disabled', !operable);
  }
  for (const button of $$('#arm-panel [data-arm-action]')) {
    button.disabled = !operable;
  }

  const hint = $('#arm-hint');
  if (hint) {
    const reject = arm && arm.last_reject ? String(arm.last_reject) : '';
    hint.textContent = reject
      ? `最近一次拒绝：${reject}`
      : '拖动滑块后在松手时下发目标角度；机械臂动作完成后才能行驶，行驶中无法操作机械臂。';
  }
}

async function sendArmCommand(command, args = {}) {
  const payload = await fetchJson(API.scenario, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ command, args, source: 'web' }),
  }, 5000);
  const results = Array.isArray(payload && payload.results) ? payload.results : [];
  const failed = results.find((item) => item && item.ok === false);
  if (failed) {
    throw new Error(failed.message || (failed.error && failed.error.message) || '机械臂指令被拒绝');
  }
  const okResult = results.find((item) => item && item.ok && item.data && item.data.arm);
  if (okResult) {
    state.arm = okResult.data.arm;
    renderArm();
  }
  const message = results.find((item) => item && item.message);
  return message ? message.message : '机械臂指令已下发';
}

function bindArmEvents() {
  const joints = $('#arm-joints');
  if (joints) {
    joints.addEventListener('input', (event) => {
      const slider = event.target.closest('[data-joint-slider]');
      if (!slider) return;
      const joint = slider.dataset.joint;
      const valueEl = $(`[data-joint-value="${joint}"]`);
      if (valueEl) valueEl.textContent = `${Math.round(Number(slider.value))}°`;
    });
    joints.addEventListener('change', async (event) => {
      const slider = event.target.closest('[data-joint-slider]');
      if (!slider) return;
      const joint = slider.dataset.joint;
      const angle = Number(slider.value);
      if (!Number.isFinite(angle)) return;
      try {
        const message = await sendArmCommand('arm.joint', { joint, angle });
        toast(message, 'ok');
      } catch (error) {
        toast(`机械臂指令失败：${error && error.message ? error.message : error}`, 'error');
      } finally {
        renderArm();
      }
    });
  }
  const panel = $('#arm-panel');
  if (!panel) return;
  panel.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-arm-action]');
    if (!button) return;
    const action = button.dataset.armAction;
    const map = {
      home: ['arm.home', {}],
      'gripper-open': ['arm.gripper', { action: 'open' }],
      'gripper-close': ['arm.gripper', { action: 'close' }],
      stop: ['arm.stop', {}],
      relax: ['arm.relax', {}],
    };
    const entry = map[action];
    if (!entry) return;
    button.disabled = true;
    try {
      const message = await sendArmCommand(entry[0], entry[1]);
      toast(message, 'ok');
    } catch (error) {
      toast(`机械臂指令失败：${error && error.message ? error.message : error}`, 'error');
    } finally {
      renderArm();
    }
  });
}

function renderAll() {
  renderOverall();
  renderModules();
  renderBody();
  renderArm();
  renderTwin();
  renderHardware();
  renderTelemetry();
  renderOpsCurrent();
  renderOpsEvents();
  renderScenarioStatus();
  renderRadar();
  updateSyncText();
}

function renderConnectionError() {
  const pill = $('#overall-pill');
  if (pill) {
    pill.className = 'status-pill status-error';
    $('#overall-text').textContent = '边缘 API 不可达';
  }
  const stage = $('#twin-stage');
  if (stage) stage.dataset.overall = 'error';
  const bodySource = $('#body-source');
  if (bodySource) {
    bodySource.textContent = 'EDGE API 不可达';
    bodySource.className = 'status-chip status-error';
  }
  const bodyLed = $('#body-led');
  if (bodyLed) bodyLed.className = 'led status-error';
  const footer = $('#footer-status');
  if (footer) footer.textContent = 'LINK LOST';
  updateSyncText();
}

function renderOverall() {
  const status = overallStatus();
  const pill = $('#overall-pill');
  const text = $('#overall-text');
  if (pill) pill.className = `status-pill status-${status}`;
  if (text) {
    if (status === 'ok') text.textContent = '系统正常';
    else if (status === 'degraded') text.textContent = '系统降级';
    else if (status === 'error') text.textContent = '系统故障';
    else if (status === 'starting') text.textContent = '系统启动中';
    else if (status === 'disabled') text.textContent = '监控关闭';
    else text.textContent = '部分模块未连接';
  }
  const stage = $('#twin-stage');
  if (stage) stage.dataset.overall = status;
  const led = $('#twin-led');
  if (led) led.className = `led status-${status}`;
  const footer = $('#footer-status');
  if (footer) footer.textContent = `LINK ${status.toUpperCase()}`;
}



function moduleMetrics(id, info) {
  const chips = [];
  if (id === 'edge') {
    const p = (state.edge && state.edge.params) || {};
    const health = info.health || state.health.ros;
    const summary = (health && health.summary) || {};
    chips.push(`SERIAL ${p.serial_connected ? 'OK' : 'DOWN'}`);
    chips.push(`ROS ${p.ros_ready ? 'READY' : String(p.ros_status || '--').toUpperCase()}`);
    chips.push(`DEV ${summary.ok || 0}/${summary.total || 0}`);
    chips.push(`MEM ${fmtBytes(p.free_heap)}`);
    chips.push(`CAM ${p.camera ? 'ON' : 'OFF'}`);
  } else if (id === 'ros') {
    const health = info.health;
    const summary = (health && health.summary) || {};
    chips.push(`DEV ${summary.ok || 0}/${summary.total || 0} OK`);
    const ros = (health && health.ros) || {};
    chips.push(`NODES ${ros.node_count == null ? '--' : ros.node_count}`);
    if (ros.missing_nodes && ros.missing_nodes.length) chips.push(`MISS ${ros.missing_nodes.length}`);
    if (health && health.emergency_stop) chips.push('E-STOP');
    if (health && health.ready != null) chips.push(health.ready ? 'READY' : 'NOT READY');
  } else if (id === 'center') {
    const health = info.health;
    const model = (health && health.model) || {};
    chips.push(`MODEL ${model.loaded ? 'LOADED' : 'IDLE'}`);
    if (model.backend) chips.push(String(model.backend).toUpperCase());
    if (model.device) chips.push(String(model.device).toUpperCase());
    if (health && health.ready != null) chips.push(health.ready ? 'READY' : 'NOT READY');
  }
  return chips;
}

function renderModules() {
  const list = $('#module-list');
  if (!list) return;
  let count = 0;
  const cards = moduleIds().map((id) => {
    const meta = MODULE_META[id];
    const info = moduleInfo(id);
    if (!info) {
      const emptyHint = id === 'center'
        ? 'CENTER 为可选推理节点；未上报时不影响 Edge / 底盘 / 网页。'
        : '等待模块连接 RUSH-MOG Wi-Fi 并向 Edge Server 上报。';
      return `
        <article class="module-card" data-module="${id}" data-status="unknown">
          <div class="module-top">
            <div class="module-icon">${escapeHtml(meta.glyph)}</div>
            <div class="module-title">
              <h3>${escapeHtml(meta.name)}</h3>
              <p>${escapeHtml(meta.subtitle)}</p>
            </div>
            <span class="status-chip status-unknown">${statusLabel('unknown')}</span>
          </div>
          <p class="module-summary">${escapeHtml(emptyHint)}</p>
          <div class="module-actions">
            <button class="btn btn-ghost" type="button" data-action="params" data-module="${id}" disabled>参数</button>
            <button class="btn btn-ghost" type="button" data-action="raw" data-module="${id}" disabled>详情</button>
          </div>
        </article>`;
    }
    count += 1;
    const chips = moduleMetrics(id, info).slice(0, 5).map((chip) => `<span class="metric-chip">${escapeHtml(chip)}</span>`).join('');
    const stale = info.stale ? '<span class="module-stale">缓存</span>' : '';
    const version = info.version ? `v${escapeHtml(info.version)}` : '';
    const ip = info.ip ? escapeHtml(info.ip) : '';
    const actions = id === 'edge'
      ? `<button class="btn" type="button" data-action="params" data-module="edge">Edge 参数</button>
         <button class="btn btn-ghost" type="button" data-action="raw" data-module="ros">ROS 健康</button>`
      : `<button class="btn" type="button" data-action="params" data-module="${id}">参数</button>
         <button class="btn btn-ghost" type="button" data-action="raw" data-module="${id}">详情</button>`;
    return `
      <article class="module-card" data-module="${id}" data-status="${escapeHtml(info.status)}">
        <div class="module-top">
          <div class="module-icon">${escapeHtml(meta.glyph)}</div>
          <div class="module-title">
            <h3>${escapeHtml(meta.name)} ${stale}</h3>
            <p>${escapeHtml(meta.subtitle)}${version ? ' · ' + version : ''}${ip ? ' · ' + ip : ''}</p>
          </div>
          <span class="status-chip status-${escapeHtml(info.status)}">${escapeHtml(statusLabel(info.status))}</span>
        </div>
        <p class="module-summary">${escapeHtml(info.summary || '无摘要')}</p>
        <div class="module-metrics">${chips}</div>
        <div class="module-actions">${actions}</div>
      </article>`;
  }).join('');

  list.innerHTML = cards || '<div class="empty-state">暂无模块上报</div>';
  const countEl = $('#module-count');
  if (countEl) countEl.textContent = `${count} / ${moduleIds().length}`;
}

function rosDevice(id) {
  const health = state.health.ros;
  const devices = (health && health.devices) || [];
  return devices.find((device) => device && device.id === id) || null;
}

// 麦克风与音箱是同一台蓝牙设备，优先显示实际连接名。
function speakerDeviceLabel() {
  const speaker = state.speaker;
  const device = (speaker && speaker.device) || {};
  const models = (speaker && speaker.models) || [];
  const current = models.find((item) => item.id === (speaker && speaker.model));
  return String(device.name || '').trim()
    || String((current && current.label) || 'NewMine');
}

function deviceMetricChips(device) {
  const chips = [];
  if (!device) return chips;
  if (device.rate_hz != null && device.rate_hz >= 0) chips.push(`${fmtNumber(device.rate_hz)}Hz`);
  const metrics = device.metrics || {};
  if (metrics.width && metrics.height) chips.push(`${metrics.width}x${metrics.height}`);
  if (metrics.percentage != null && metrics.percentage >= 0) chips.push(`${fmtNumber(metrics.percentage)}%`);
  if (metrics.ranges != null) chips.push(`${metrics.ranges} rays`);
  if (metrics.sample_rate) chips.push(`${metrics.sample_rate}Hz`);
  if (device.age_sec != null && device.age_sec >= 0) chips.push(`AGE ${fmtNumber(device.age_sec)}s`);
  return chips;
}

function deviceDetail(device, fallback) {
  if (!device) return fallback;
  const detail = String(device.detail || '').trim();
  if (!detail) return fallback;
  if (detail.includes('optional device not present')) return '未接入（可选设备）';
  const stale = detail.match(/stale\s+([\d.]+)s/);
  if (stale) return `数据超时 ${fmtNumber(stale[1])}s`;
  return detail;
}

// hardware/README.md 的 11 个 BOM 模块（底盘+电机驱动已合并）-> 状态 / 描述 / 指标
function hardwareState(id) {
  const p = (state.edge && state.edge.params) || {};
  const body = state.body.latest || {};
  const ros = state.health.ros || {};
  const summary = ros.summary || {};

  switch (id) {
    case 'pi': {
      const combined = edgeCombinedInfo();
      const edgeStatus = state.edge ? (state.edge.status || 'unknown') : 'unknown';
      return {
        // 硬件层面只要 Edge API/进程在跑就算正常；ROS 设备缺失在 EDGE+ROS 卡和明细里体现
        status: edgeStatus === 'error' ? 'error' : (state.edge ? 'ok' : 'unknown'),
        detail: 'Web :80 · MJPEG :8080 · ROS :8090',
        chips: [
          `MEM ${fmtBytes(p.free_heap)}`,
          `DEV ${summary.ok || 0}/${summary.total || 0}`,
          `ROS ${statusLabel(combined ? combined.status : 'unknown')}`,
        ],
      };
    }
    case 'stm32': {
      const serial = Boolean(p.serial_connected);
      const live = Boolean(body.bodyLive);
      const staleAge = body.body && body.body.age_ms != null
        ? Number(body.body.age_ms)
        : -1;
      let detail = 'USART3 未连接';
      if (serial && live) {
        detail = `${p.serial_port || '--'} @ ${p.serial_baud || '--'} · USART3`;
      } else if (serial) {
        detail = staleAge >= 0
          ? `USART3 已打开但遥测中断 ${fmtAge(staleAge)} · 检查 STM32 供电/UART 线`
          : 'USART3 已打开，等待 STM32 遥测';
      }
      return {
        status: serial ? (live ? 'ok' : 'degraded') : 'error',
        detail,
        chips: [
          `UART3 ${p.serial_baud || '--'}`,
          `BODY ${live ? 'LIVE' : '--'}`,
          `ENC ${live ? 'LIVE' : '--'}`,
        ],
      };
    }
    case 'lidar': {
      const device = rosDevice('lidar');
      return {
        status: device ? device.status : 'unknown',
        detail: deviceDetail(device, '未接入 · 等待 /scan'),
        chips: deviceMetricChips(device),
      };
    }
    case 'camera': {
      // Astra Pro 的 RGB 与 Depth 是同一个物理模块，合并为一张「深度相机」卡片。
      const rgb = rosDevice('camera');
      const depth = rosDevice('depth_camera');
      const streaming = Boolean(p.camera);
      const statuses = [rgb, depth]
        .map((device) => (device ? device.status : ''))
        .filter((status) => status && status !== 'unknown' && status !== 'disabled');
      const okCount = statuses.filter((status) => status === 'ok').length;
      let status = 'unknown';
      if (rgb && depth && rgb.status === 'ok' && depth.status === 'ok') {
        status = 'ok';
      } else if (statuses.length === 0) {
        status = streaming ? 'degraded' : 'unknown';
      } else if (statuses.length > 0 && statuses.every((value) => value === 'error')) {
        status = 'error';
      } else if (okCount > 0) {
        status = 'degraded';
      } else if (statuses.length > 0) {
        status = 'degraded';
      }

      const streamChip = (label, device) => {
        if (!device) return `${label} --`;
        if (device.status === 'ok' && device.rate_hz != null) {
          return `${label} ${fmtNumber(device.rate_hz)}Hz`;
        }
        return `${label} ${statusLabel(device.status)}`;
      };
      const chips = [
        streamChip('RGB', rgb),
        streamChip('DEP', depth),
        streaming ? 'MJPEG OK' : 'RGB-D',
      ];
      let detail = 'Astra Pro RGB-D · 640×480@10Hz · /camera/color + /camera/depth';
      if (!rgb && !depth) {
        detail = '未接入 · 等待 /camera/color/image_raw + /camera/depth/image_raw';
      } else if (!rgb) {
        detail = '深度已接入，彩色缺失 · 等待 /camera/color/image_raw';
      } else if (!depth) {
        detail = '彩色已接入，深度缺失 · 等待 /camera/depth/image_raw';
      } else if (status === 'ok') {
        detail = 'Astra Pro RGB + Depth · 640×480@10Hz · 深度对齐彩色';
      } else {
        detail = 'Astra Pro RGB-D · 至少一路异常，见 ROS health';
      }
      return { status, detail, chips };
    }
    case 'imu': {
      const device = rosDevice('imu');
      const chips = deviceMetricChips(device);
      const metrics = (device && device.metrics) || {};
      if (metrics.accel_norm != null) chips.push(`ACC ${fmtNumber(metrics.accel_norm, 2)}`);
      if (metrics.gyro_norm != null) chips.push(`GYRO ${fmtNumber(metrics.gyro_norm, 2)}`);
      if (metrics.has_mag === true) chips.push('MAG OK');
      else if (device) chips.push('MAG N/A');
      return {
        status: device ? device.status : 'unknown',
        detail: device
          ? `${deviceDetail(device, 'ok')} · I2C1 0x68 · /imu/data`
          : '未接入 · 等待 /imu/data（I2C1 0x68/0x69）',
        chips,
      };
    }
    case 'cliff': {
      const cliff = (body && body.cliff) || {};
      const device = rosDevice('cliff');
      const available = cliff.available === true;
      const triggered = cliff.triggered === true;
      const stale = Boolean(body && body.stale);
      let status = 'unknown';
      if (triggered) status = 'error';
      else if (available) status = stale ? 'degraded' : 'ok';
      else if (device && device.status === 'ok') status = 'ok';
      else if (device && (device.status === 'error' || device.status === 'degraded')) status = 'degraded';
      const left = cliff.left === true;
      const right = cliff.right === true;
      const side = [left ? '左' : '', right ? '右' : ''].filter(Boolean).join('+');
      const detail = available
        ? (triggered
          ? `悬崖触发：${side || '未知'} · 已封锁前进/横移，仅允许 STOP/BACK`
          : `TCRT5000 ×2 · PB3/PB4 · 左右均未触发${stale ? ' · 数据超时' : ''}`)
        : 'TCRT5000 ×2 · PB3/PB4 · 无悬崖遥测（需刷入带 cliff_mask 的 STM32 固件）';
      return {
        status,
        detail,
        chips: available
          ? [
            `LEFT ${left ? 'CLIFF' : 'CLEAR'}`,
            `RIGHT ${right ? 'CLIFF' : 'CLEAR'}`,
            `MASK ${Number.isFinite(Number(cliff.mask)) ? Number(cliff.mask) : 0}`,
          ]
          : ['2 路', 'STOP/BACK', '无遥测'],
      };
    }
    case 'chassis': {
      const live = Boolean(body.bodyLive);
      const serial = Boolean(p.serial_connected);
      const wheels = Array.isArray(body.wheelSpeeds)
        ? body.wheelSpeeds.map((value) => fmtNumber(value, 2)).join(' / ')
        : '--';
      return {
        status: live ? 'ok' : (state.edge ? (serial ? 'degraded' : 'error') : 'unknown'),
        detail: 'JGB37-520 ×4 · L298N 四驱 · 编码器 PA0~PA7',
        chips: [
          `ENC ${body.encoderOk ? 'OK' : (live ? 'LIVE' : '--')}`,
          'L298N',
          wheels !== '--' ? `WHEEL ${wheels}` : `DIST ${fmtNumber(body.distance)} m`,
        ],
      };
    }
    case 'power': {
      const power = state.power;
      if (power) {
        let status = 'unknown';
        if (power.enabled === false) status = 'disabled';
        else if (power.status === 'ok') status = 'ok';
        else if (power.status === 'degraded') status = 'degraded';
        else if (power.status === 'error') status = 'error';
        let detail = '树莓派电源监控不可用';
        if (power.status === 'ok') {
          detail = power.warning
            ? '树莓派电源正常 · 历史欠压已恢复'
            : '树莓派电源正常 · 5V/3.3V 输出正常';
        } else if (power.status === 'error') {
          detail = `电源异常 · ${power.error || '当前欠压/降频'} (${power.throttled_raw || '--'})`;
        } else if (power.status === 'degraded') {
          detail = `电源降级 · ${power.throttled_raw || '--'}`;
        } else if (power.enabled === false) {
          detail = '树莓派电源监控未启用';
        }
        if (power.model) detail += ` · ${power.model}`;
        return {
          status,
          detail,
          chips: [
            `THR ${power.throttled_raw || '--'}`,
            power.core_voltage_v != null
              ? `CORE ${fmtNumber(power.core_voltage_v, 2)}V`
              : 'CORE --',
            power.temperature_c != null
              ? `TEMP ${fmtNumber(power.temperature_c, 1)}°C`
              : 'TEMP --',
          ],
        };
      }
      const percent = numberOrNull(body.percent);
      const voltage = numberOrNull(body.voltage);
      const device = rosDevice('battery');
      return {
        status: percent != null
          ? (percent < 20 ? 'degraded' : 'ok')
          : (device ? device.status : 'unknown'),
        detail: state.powerError
          ? `树莓派电源监控不可用：${state.powerError}`
          : '12V → 5V / 3.3V · 等待树莓派电源监控',
        chips: [
          voltage != null ? `VOLT ${fmtNumber(voltage, 2)}V` : 'VOLT --',
          percent != null ? `BAT ${fmtNumber(percent)}%` : 'BAT --',
          '12V',
        ],
      };
    }
    case 'mic': {
      const mic = state.microphone;
      if (mic) {
        const status = mic.enabled === false
          ? 'disabled'
          : (mic.recording || mic.available
            ? 'ok'
            : (mic.error ? 'error' : 'degraded'));
        const detail = mic.enabled === false
          ? '当前配置未启用 · 蓝牙音箱 HFP 麦克风（仿真默认关闭）'
          : (mic.recording
            ? `HFP 录音中 · ${fmtDuration((mic.duration_ms || 0) / 1000)}`
            : (mic.available
              ? `${speakerDeviceLabel()} HFP 麦克风就绪（录音时自动切 HFP）`
              : (mic.error || '音箱未连接或不支持 HFP 麦克风')));
        return {
          status,
          detail,
          chips: [
            mic.recording ? 'REC' : (mic.available ? 'HFP READY' : 'HFP --'),
            `${mic.sample_rate || '--'} Hz`,
            mic.last_file_name ? `FILE ${mic.last_file_name}` : '无录音',
          ],
        };
      }
      const device = rosDevice('microphone');
      return {
        status: device ? device.status : 'unknown',
        detail: deviceDetail(device, `未接入 · ${speakerDeviceLabel()} HFP 麦克风`),
        chips: deviceMetricChips(device),
      };
    }
    case 'speaker': {
      const device = rosDevice('speaker');
      const speaker = state.speaker;
      if (speaker && speaker.enabled === false) {
        return {
          status: 'disabled',
          detail: '当前配置未启用 · 蓝牙音箱 A2DP（仿真默认关闭）',
          chips: [
            String(speaker.state || 'disabled').toUpperCase(),
            'A2DP --',
            '未启用',
          ],
        };
      }
      if (speaker && !speaker.connected) {
        const reason = String(speaker.last_error || '').trim();
        return {
          status: speaker.status === 'error' ? 'error' : 'degraded',
          detail: reason || '音箱未连接，后台每 20s 自动重试',
          chips: [
            String(speaker.state || 'offline').toUpperCase(),
            'A2DP --',
            'RETRY 20s',
          ],
        };
      }
      return {
        status: device ? device.status : 'unknown',
        detail: deviceDetail(device, '未接入 · 蓝牙音箱'),
        chips: deviceMetricChips(device),
      };
    }
    case 'arm': {
      const arm = state.arm;
      const device = rosDevice('arm');
      const angles = (arm && arm.servo_angles) || {};
      const interlock = (arm && arm.interlock) || {};
      let status = 'unknown';
      let detail = '等待 ESP32 机械臂长连接/遥测（/api/arm/stream + /api/arm/telemetry）';
      if (!arm) {
        if (device) {
          status = device.status || 'unknown';
          detail = deviceDetail(device, '等待机械臂遥测');
        }
      } else if (arm.enabled === false) {
        status = 'disabled';
        detail = '配置中未启用（arm.enabled=false）';
      } else if (!arm.online) {
        status = arm.valid && arm.ready === false ? 'error' : (arm.stale ? 'degraded' : 'unknown');
        detail = arm.valid && arm.ready === false
          ? 'ESP32 机械臂未就绪：检查 ESP32 与总线舵机的 UART/供电及总线转接板（ZL-IS2）'
          : (arm.stale ? 'ESP32 机械臂遥测超时' : '等待 ESP32 机械臂 HTTP 长连接与遥测');
      } else if (interlock.arm_block_reason) {
        status = 'degraded';
        detail = `已锁定：${interlock.arm_block_reason}`;
      } else if (arm.relaxed) {
        status = 'degraded';
        detail = '机械臂已卸力：底盘行驶已锁定';
      } else {
        status = 'ok';
        detail = arm.busy
          ? '机械臂动作中 · 底盘暂时锁定'
          : ' 3D 打印机械臂 · ESP32 总线舵机 · HTTP 长连接 · 与底盘互锁';
      }
      return {
        status,
        detail,
        chips: [
          `J1 ${angles.j1 != null ? `${angles.j1}°` : '--'}`,
          `J2 ${angles.j2 != null ? `${angles.j2}°` : '--'}`,
          `夹爪 ${angles.gripper != null ? `${angles.gripper}°` : '--'}`,
        ],
      };
    }
    default:
      return { status: 'unknown', detail: '--', chips: [] };
  }
}

function hardwareInfo(id) {
  const meta = HARDWARE_MODULES.find((item) => item.id === id)
    || { id, name: id, model: '', glyph: '?' };
  return { ...meta, ...hardwareState(id) };
}

function hardwareStatusMap() {
  const map = {};
  for (const module of HARDWARE_MODULES) {
    map[module.id] = hardwareInfo(module.id).status;
  }
  return map;
}

function renderTwin() {
  const statuses = {};
  for (const id of moduleIds()) {
    const info = moduleInfo(id);
    statuses[id] = info ? info.status : 'unknown';
  }
  for (const node of $$('.module-node')) {
    const id = node.dataset.module;
    node.dataset.status = statuses[id] || 'unknown';
  }
  for (const link of $$('.data-link')) {
    link.dataset.status = statuses[link.dataset.link] || 'unknown';
  }

  const devices = hardwareStatusMap();
  for (const hotspot of $$('.hotspot')) {
    const id = hotspot.dataset.device;
    const info = hardwareInfo(id);
    hotspot.dataset.status = devices[id] || 'unknown';
    const title = hotspot.querySelector('title');
    if (title) title.textContent = `${info.name} · ${statusLabel(info.status)} · ${info.detail}`;
  }

  for (const node of $$('.hw-node')) {
    const id = node.dataset.hw;
    const info = hardwareInfo(id);
    node.dataset.status = info.status;
    const state = node.querySelector('.hw-state');
    if (state) state.textContent = statusLabel(info.status);
    // 名称/型号统一取自 HARDWARE_MODULES，避免孪生图与硬件矩阵文案漂移
    const name = node.querySelector('.hw-name');
    if (name) name.textContent = info.name;
    const sub = node.querySelector('.hw-sub');
    if (sub) sub.textContent = info.short || info.model;
    const title = node.querySelector('title');
    if (title) {
      title.textContent = `${info.name} · ${statusLabel(info.status)} · ${info.detail}`;
    }
    for (const link of $$(`.hw-link[data-hw="${id}"]`)) {
      link.dataset.status = info.status;
    }
  }

  const vehicle = $('.twin-vehicle');
  if (vehicle) {
    const body = state.body.latest;
    const speed = body && body.hasOdom && body.speed !== null ? Math.abs(body.speed) : 0;
    const moving = speed > 0.02;
    vehicle.classList.toggle('is-moving', moving);
    if (moving) {
      vehicle.style.setProperty('--wheel-spin', `${clamp(0.3 / speed, 0.25, 2.4).toFixed(2)}s`);
    }
  }

}

function renderHardware() {
  const grid = $('#device-grid');
  if (!grid) return;
  let okCount = 0;
  let disabledCount = 0;
  const cards = HARDWARE_MODULES.map((module) => {
    const info = hardwareInfo(module.id);
    if (info.status === 'ok') okCount += 1;
    else if (info.status === 'disabled') disabledCount += 1;
    const chips = (info.chips || []).slice(0, 3)
      .map((chip) => `<span class="metric-chip">${escapeHtml(chip)}</span>`)
      .join('');
    return `
      <article class="device-card" data-status="${escapeHtml(info.status)}" data-hardware-id="${module.id}">
        <div class="device-head">
          <div class="device-glyph">${escapeHtml(module.glyph)}</div>
          <div class="device-name">
            <strong>${escapeHtml(module.name)}</strong>
            <span>${escapeHtml(module.model)}</span>
          </div>
          <span class="status-chip status-${escapeHtml(info.status)}">${escapeHtml(statusLabel(info.status))}</span>
        </div>
        <p class="device-detail">${escapeHtml(info.detail || statusLabel(info.status))}</p>
        <div class="device-metrics">${chips}</div>
      </article>`;
  }).join('');
  grid.innerHTML = cards;
  const count = $('#device-count');
  if (count) {
    count.textContent = disabledCount
      ? `${okCount} / ${HARDWARE_MODULES.length} 正常 · ${disabledCount} 未启用`
      : `${okCount} / ${HARDWARE_MODULES.length} 正常`;
  }
}

function commandParts(command) {
  const text = String(command || '');
  const base = text ? text[0] : '0';
  const level = text.length > 1 && /\d/.test(text[1]) ? text[1] : '';
  return {
    text: text || '0',
    base,
    level,
    label: COMMAND_LABELS[base] || '未知',
  };
}

function renderOpsCurrent() {
  const panel = $('#ops-panel');
  if (!panel) return;
  const motion = state.motion || {};
  const body = state.body.latest || {};
  const params = (state.edge && state.edge.params) || {};
  const active = Boolean(motion.active && motion.command);
  const parts = commandParts(active ? motion.command : '0');
  const source = active ? (motion.source || (motion.manual ? 'web' : 'ros')) : 'idle';
  const sourceLabel = SOURCE_LABELS[source] || source;

  panel.dataset.source = source;
  const code = $('#ops-code');
  if (code) code.textContent = parts.text;
  const label = $('#ops-label');
  if (label) label.textContent = parts.label;
  const sub = $('#ops-sub');
  if (sub) {
    sub.textContent = active
      ? `${sourceLabel}${parts.level ? ` · PWM ${parts.level}/9` : ' · 保持 PWM'}`
      : '等待指令';
  }
  const sourceChip = $('#ops-source');
  if (sourceChip) {
    sourceChip.textContent = active ? sourceLabel : '空闲';
    sourceChip.className = `status-chip status-${active ? 'ok' : 'unknown'}`;
  }
  const led = $('#ops-led');
  if (led) led.className = `led status-${active ? 'ok' : 'unknown'}`;

  const factSource = $('#ops-fact-source');
  if (factSource) factSource.textContent = sourceLabel;
  const factPwm = $('#ops-fact-pwm');
  if (factPwm) factPwm.textContent = parts.level ? `${parts.level}/9` : (active ? '默认' : '--');
  const factAge = $('#ops-fact-age');
  if (factAge) {
    factAge.textContent = active && motion.age_ms != null && motion.age_ms >= 0
      ? fmtAge(motion.age_ms)
      : '--';
  }
  const factSerial = $('#ops-fact-serial');
  if (factSerial) factSerial.textContent = params.serial_connected ? '在线' : '断开';

  const wheels = $('#ops-wheels');
  if (wheels) {
    wheels.textContent = Array.isArray(body.wheelSpeeds)
      ? `${body.wheelSpeeds.map((value) => fmtNumber(value, 2)).join(' / ')} m/s`
      : '--';
  }
  const distance = $('#ops-dist');
  if (distance) distance.textContent = body.distance != null ? `${fmtNumber(body.distance, 2)} m` : '--';
  const bodyState = $('#ops-body');
  if (bodyState) {
    bodyState.textContent = body.bodyLive ? '实时' : (body.hasOdom ? '推算' : '等待');
  }
}

function renderOpsEvents() {
  const list = $('#ops-events');
  const count = $('#ops-event-count');
  const events = state.events || [];
  if (count) count.textContent = `${state.eventTotal || events.length} 条`;
  if (!list) return;
  if (!events.length) {
    list.innerHTML = '<li class="ops-empty">暂无运行记录</li>';
    return;
  }
  list.innerHTML = events.map((event) => {
    const time = event.ts_ms ? fmtTime(new Date(event.ts_ms)) : '--';
    const kind = EVENT_KIND_LABELS[event.kind]
      || String(event.kind || 'EVT').toUpperCase().slice(0, 4);
    const source = SOURCE_LABELS[event.source] || event.source || '';
    const code = event.command ? commandParts(event.command) : null;
    const codeText = code ? `${code.label} (${event.command})` : '';
    return `<li class="ops-event" data-status="${escapeHtml(event.status || 'info')}">
      <span class="ops-event-time">${escapeHtml(time)}</span>
      <span class="ops-event-badge">${escapeHtml(kind)}</span>
      <span class="ops-event-text">${escapeHtml(event.text || '')}${source ? ` · ${escapeHtml(source)}` : ''}</span>
      <span class="ops-event-code">${escapeHtml(codeText)}</span>
    </li>`;
  }).join('');
}


/* ------------------------------------------------------------ radar map */
const radarView = { mapKey: '', mapCanvas: null };

function decodeRadarCells(encoded) {
  try {
    const binary = atob(String(encoded || ''));
    const cells = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) cells[i] = binary.charCodeAt(i);
    return cells;
  } catch (error) {
    return null;
  }
}

function radarMapBitmap(map) {
  if (radarView.mapKey === map.data && radarView.mapCanvas) return radarView.mapCanvas;
  const cells = decodeRadarCells(map.data);
  if (!cells || cells.length < map.width * map.height) return null;
  const canvas = document.createElement('canvas');
  canvas.width = map.width;
  canvas.height = map.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const image = ctx.createImageData(map.width, map.height);
  for (let y = 0; y < map.height; y += 1) {
    const source = y * map.width;
    const target = (map.height - 1 - y) * map.width;
    for (let x = 0; x < map.width; x += 1) {
      const value = cells[source + x];
      if (!value) continue;
      const index = (target + x) * 4;
      if (value === 2) {
        image.data[index] = 148;
        image.data[index + 1] = 163;
        image.data[index + 2] = 184;
        image.data[index + 3] = 235;
      } else {
        image.data[index] = 34;
        image.data[index + 1] = 211;
        image.data[index + 2] = 238;
        image.data[index + 3] = 26;
      }
    }
  }
  ctx.putImageData(image, 0, 0);
  radarView.mapKey = map.data;
  radarView.mapCanvas = canvas;
  return canvas;
}

function radarMapView(map, width, height) {
  const resolution = Number(map.resolution) || 0.05;
  const mapW = Math.max(0.01, Number(map.width) * resolution);
  const mapH = Math.max(0.01, Number(map.height) * resolution);
  const pad = 10;
  const scale = Math.min((width - pad * 2) / mapW, (height - pad * 2) / mapH);
  return {
    kind: 'map',
    scale,
    ox: (width - mapW * scale) / 2,
    oy: (height - mapH * scale) / 2,
    minX: Number(map.origin && map.origin.x) || 0,
    maxY: (Number(map.origin && map.origin.y) || 0) + mapH,
    mapW,
    mapH,
  };
}

function radarScanView(scan, width, height) {
  const values = (scan.ranges || []).filter((value) => value != null);
  const maxRange = values.length ? Math.max.apply(null, values) : 0;
  const rangeMax = Math.max(1, Math.min(Number(scan.range_max) || 12, maxRange * 1.15 || 6));
  const pad = 14;
  const scale = Math.max(4, (Math.min(width, height) / 2 - pad) / rangeMax);
  return { kind: 'scan', cx: width / 2, cy: height / 2, scale, rangeMax };
}

function drawRadarPolar(ctx, view) {
  ctx.strokeStyle = 'rgba(125, 211, 252, 0.12)';
  ctx.lineWidth = 1;
  const step = view.rangeMax > 8 ? 2 : 1;
  for (let r = step; r <= view.rangeMax; r += step) {
    ctx.beginPath();
    ctx.arc(view.cx, view.cy, r * view.scale, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.moveTo(view.cx - 8, view.cy);
  ctx.lineTo(view.cx + 8, view.cy);
  ctx.moveTo(view.cx, view.cy - 8);
  ctx.lineTo(view.cx, view.cy + 8);
  ctx.stroke();
}

function drawRadarScan(ctx, scan, mapMode, pose, view) {
  const ranges = scan.ranges || [];
  const angleMin = Number(scan.angle_min) || 0;
  const increment = Number(scan.angle_increment) || 0;
  ctx.fillStyle = 'rgba(34, 211, 238, 0.9)';
  ctx.beginPath();
  for (let i = 0; i < ranges.length; i += 1) {
    const range = Number(ranges[i]);
    if (!Number.isFinite(range) || range <= 0) continue;
    const angle = angleMin + i * increment;
    let px;
    let py;
    if (mapMode && pose) {
      const wx = Number(pose.x) + Math.cos(Number(pose.yaw) + angle) * range;
      const wy = Number(pose.y) + Math.sin(Number(pose.yaw) + angle) * range;
      px = view.ox + (wx - view.minX) * view.scale;
      py = view.oy + (view.maxY - wy) * view.scale;
    } else {
      // ROS 极坐标：0=车头（画布上方），+angle=逆时针/左侧（画布左侧）。
      px = view.cx - Math.sin(angle) * range * view.scale;
      py = view.cy - Math.cos(angle) * range * view.scale;
    }
    ctx.moveTo(px, py);
    ctx.arc(px, py, 1.5, 0, Math.PI * 2);
  }
  ctx.fill();
}

function drawRadarRobot(ctx, pose, view, mapMode) {
  let x;
  let y;
  let yaw = 0;
  if (mapMode) {
    if (!pose) return;
    x = view.ox + (Number(pose.x) - view.minX) * view.scale;
    y = view.oy + (view.maxY - Number(pose.y)) * view.scale;
    yaw = Number(pose.yaw) || 0;
  } else {
    x = view.cx;
    y = view.cy;
  }
  ctx.save();
  ctx.translate(x, y);
  if (mapMode) {
    ctx.rotate(-yaw);
    ctx.beginPath();
    ctx.moveTo(11, 0);
    ctx.lineTo(-7, 7);
    ctx.lineTo(-4, 0);
    ctx.lineTo(-7, -7);
  } else {
    ctx.beginPath();
    ctx.moveTo(0, -11);
    ctx.lineTo(7, 7);
    ctx.lineTo(0, 4);
    ctx.lineTo(-7, 7);
  }
  ctx.closePath();
  ctx.fillStyle = '#f59e0b';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();
}

function renderRadar() {
  const panel = $('#radar-panel');
  const canvas = $('#radar-canvas');
  if (!panel || !canvas) return;
  const empty = $('#radar-empty');
  const stateEl = $('#radar-state');
  const meta = $('#radar-meta');
  const data = state.radar;
  const map = data && data.map && data.map.available ? data.map : null;
  const scan = data && data.scan && data.scan.available ? data.scan : null;
  const pose = data && data.pose && data.pose.available ? data.pose : null;
  const ready = Boolean(map || scan);
  let status = 'waiting';
  let label = '等待';
  if (state.radarError) {
    status = 'error';
    label = '离线';
  } else if (map && scan) {
    status = 'live';
    label = 'LIVE';
  } else if (map) {
    status = 'live';
    label = 'MAP';
  } else if (scan) {
    status = 'live';
    label = 'SCAN';
  }
  panel.dataset.state = status;
  if (stateEl) stateEl.textContent = label;
  if (empty) empty.hidden = ready;
  if (meta) {
    const bits = [];
    if (map) bits.push(`MAP ${map.width}×${map.height} @ ${Number(map.resolution).toFixed(2)}m`);
    if (scan) bits.push(`SCAN ${scan.count || (scan.ranges || []).length}pts`);
    if (pose) bits.push(`POSE ${Number(pose.x).toFixed(2)},${Number(pose.y).toFixed(2)}`);
    meta.textContent = bits.length ? bits.join(' · ') : '--';
  }
  if (!ready) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 20 || rect.height < 20) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const pixelW = Math.max(1, Math.round(rect.width * dpr));
  const pixelH = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== pixelW || canvas.height !== pixelH) {
    canvas.width = pixelW;
    canvas.height = pixelH;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const width = rect.width;
  const height = rect.height;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#03070d';
  ctx.fillRect(0, 0, width, height);
  const view = map ? radarMapView(map, width, height) : radarScanView(scan, width, height);
  if (map) {
    const bitmap = radarMapBitmap(map);
    if (bitmap) {
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(bitmap, view.ox, view.oy, view.mapW * view.scale, view.mapH * view.scale);
    }
  } else {
    drawRadarPolar(ctx, view);
  }
  if (scan && (!map || pose)) drawRadarScan(ctx, scan, Boolean(map), pose, view);
  drawRadarRobot(ctx, pose, view, Boolean(map));
}

async function pollRadar() {
  if (state.radarPolling) return;
  state.radarPolling = true;
  try {
    state.radar = await fetchJson(API.radar, {}, 3500);
    state.radarError = '';
  } catch (error) {
    state.radar = null;
    state.radarError = error && error.message ? error.message : String(error);
  } finally {
    state.radarPolling = false;
    renderRadar();
  }
}

function applyRadarStreamPayload(payload) {
  if (!payload || typeof payload !== 'object') return;
  state.radar = payload;
  state.radarError = '';
  renderRadar();
}

function stopRadarStream() {
  const source = state.radarStream;
  state.radarStream = null;
  state.radarStreamReady = false;
  if (source) {
    try {
      source.close();
    } catch (error) {
      // EventSource 已经关闭时忽略。
    }
  }
}

function startRadarStream() {
  stopRadarStream();
  state.radarStreamFailures = 0;
  if (typeof window.EventSource !== 'function') return;
  let source = null;
  try {
    source = new window.EventSource(API.radarStream);
  } catch (error) {
    return;
  }
  state.radarStream = source;
  source.onopen = () => {
    if (state.radarStream !== source) return;
    state.radarStreamReady = true;
    state.radarStreamFailures = 0;
  };
  source.onmessage = (event) => {
    if (state.radarStream !== source) return;
    const payload = parseSseData(event);
    if (payload) applyRadarStreamPayload(payload);
  };
  source.onerror = () => {
    if (state.radarStream !== source) return;
    state.radarStreamReady = false;
    state.radarStreamFailures += 1;
    if (state.radarStreamFailures === 1) pollRadar();
  };
}

function ensureRadarStream() {
  if (state.radarStream) return;
  state.radarStreamFailures = 0;
  startRadarStream();
}

/* --------------------------------------------------------------- video */
const videoState = { img: null, empty: null, panel: null, label: null, retryTimer: null };

function setVideoState(label, kind) {
  if (videoState.label) videoState.label.textContent = label;
  if (videoState.panel) videoState.panel.dataset.state = kind;
}

function connectVideo() {
  const img = videoState.img;
  if (!img) return;
  setVideoState('连接中', 'waiting');
  if (videoState.empty) videoState.empty.hidden = false;
  img.classList.remove('is-live');
  img.removeAttribute('src');
  img.src = `/stream?t=${Date.now()}`;
}

function scheduleVideoRetry() {
  if (videoState.retryTimer) return;
  videoState.retryTimer = window.setTimeout(() => {
    videoState.retryTimer = null;
    connectVideo();
  }, 8000);
}

function initVideo() {
  videoState.img = $('#video-stream');
  videoState.empty = $('#video-empty');
  videoState.panel = $('#video-panel');
  videoState.label = $('#video-state');
  const img = videoState.img;
  if (!img) return;
  img.addEventListener('load', () => {
    img.classList.add('is-live');
    if (videoState.empty) videoState.empty.hidden = true;
    setVideoState('LIVE', 'live');
  });
  img.addEventListener('error', () => {
    img.classList.remove('is-live');
    if (videoState.empty) videoState.empty.hidden = false;
    setVideoState('等待相机', 'waiting');
    scheduleVideoRetry();
  });
  window.setInterval(() => {
    if (!videoState.img || videoState.img.classList.contains('is-live')) return;
    if (videoState.img.naturalWidth > 0) {
      videoState.img.classList.add('is-live');
      if (videoState.empty) videoState.empty.hidden = true;
      setVideoState('LIVE', 'live');
    }
  }, 2000);
  connectVideo();
}

function initRadarCanvas() {
  const canvas = $('#radar-canvas');
  if (!canvas) return;
  if (window.ResizeObserver) {
    const observer = new ResizeObserver(() => renderRadar());
    observer.observe(canvas.parentElement || canvas);
  } else {
    window.addEventListener('resize', () => renderRadar());
  }
}


/* --------------------------------------------------------- scenario exec */
function setScenarioResult(text, kind = '') {
  const el = $('#scenario-result');
  if (!el) return;
  el.textContent = text;
  el.className = `monitor-tag${kind ? ` is-${kind}` : ''}`;
}

function renderScenarioStatus() {
  const payload = state.scenario;
  if (state.scenarioSending) return;
  if (state.scenarioError) {
    setScenarioResult('离线', 'error');
    return;
  }
  if (!payload) {
    setScenarioResult('待执行');
    return;
  }
  const online = payload.scenario_online !== false;
  const scenario = payload.scenario || {};
  const stateName = String(scenario.state || '');
  const scenarioName = String(scenario.scenario || '');
  const detail = String(scenario.detail || '');
  const target = scenario.display_name || scenario.target_label || '';
  const targetText = target ? ` · ${target}` : '';
  const isFind = scenarioName === 'find_object' || (!scenarioName && stateName === 'searching');
  const dispatch = String(scenario.last_dispatch || '');
  const result = $('#scenario-result');
  if (!online) {
    setScenarioResult('节点离线', 'warn');
  } else if (stateName === 'searching') {
    setScenarioResult(`搜索中${targetText}`, 'ok');
  } else if (stateName === 'following') {
    setScenarioResult(`跟随中${targetText}`, 'ok');
  } else if (stateName === 'lost') {
    setScenarioResult(`跟丢，正在找${targetText}`, 'warn');
  } else if (stateName === 'at_object') {
    setScenarioResult(`已找到${targetText}`, 'ok');
  } else if (stateName === 'picking') {
    setScenarioResult(`抓取中${targetText}`, 'ok');
  } else if (stateName === 'returning') {
    setScenarioResult(`返回中${targetText}`, 'ok');
  } else if (stateName === 'placing') {
    setScenarioResult(`放置中${targetText}`, 'ok');
  } else if (stateName === 'succeeded') {
    setScenarioResult(`${isFind ? '已找到' : '已完成'}${targetText}`, 'ok');
  } else if (stateName === 'failed') {
    if (detail.includes('arm.pick unavailable')) {
      setScenarioResult(`已找到${targetText} · 机械臂未接入`, 'warn');
    } else {
      setScenarioResult(isFind ? '未找到' : '未完成', 'warn');
    }
  } else if (dispatch === 'mission') {
    setScenarioResult('任务已下发', 'ok');
  } else if (dispatch === 'mission_offline') {
    setScenarioResult('任务管理未在线', 'warn');
  } else if (dispatch === 'emergency') {
    setScenarioResult('急停中', 'error');
  } else if (dispatch === 'ignored') {
    setScenarioResult('不支持', 'warn');
  } else if (stateName === 'canceled') {
    setScenarioResult('已取消', 'warn');
  } else {
    setScenarioResult('待执行');
  }
  if (result) {
    const command = scenario.last_command || payload.last_text || '';
    const source = scenario.last_source || '';
    result.title = command ? `${command}${source ? ` · ${source}` : ''}` : '';
  }
}

function scenarioTaskIsActive(payload) {
  const scenario = payload && payload.scenario;
  if (!scenario) return false;
  if (scenario.active === true) return true;
  return [
    'waiting_map', 'exploring', 'confirming', 'approaching',
    'searching', 'following', 'lost', 'at_object',
    'picking', 'returning', 'placing',
  ].includes(String(scenario.state || ''));
}

const SPEECH_EVENT_RE = /(语音播报|语音播放失败|播报被拒绝)/;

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
  candidates.sort((a, b) => ((b.ts - a.ts) || (a.index - b.index)));
  const newest = candidates[0];
  const newestKind = String((newest.event && newest.event.kind) || '').toLowerCase();
  // 场景状态事件可能比最后一句播报晚几百毫秒到达，
  // 优先显示紧邻的语音播报，保留“找到人 + 距离”的完整结果。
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

function setScenarioLatest(text) {
  const el = $('#scenario-latest');
  if (!el) return;
  el.textContent = String(text || '暂无命令过程或语音播报');
}

function renderScenarioLatest(events) {
  const text = latestEventResult(events);
  if (text) setScenarioLatest(text);
}

async function pollScenarioStatus() {
  if (state.scenarioPolling) return;
  state.scenarioPolling = true;
  try {
    state.scenario = await fetchJson(API.scenarioStatus, {}, 3500);
    state.scenarioError = '';
  } catch (error) {
    state.scenario = null;
    state.scenarioError = error && error.message ? error.message : String(error);
  } finally {
    state.scenarioPolling = false;
    renderScenarioStatus();
    const active = scenarioTaskIsActive(state.scenario);
    const wasActive = Boolean(state.scenarioWasActive);
    state.scenarioWasActive = active;
    if (!state.eventStreamReady) {
      if (active) {
        pollEvents();
      } else if (wasActive) {
        // 任务结束时补抓最后一句播报，随后不再轮询 /api/events。
        pollEvents();
        window.setTimeout(() => {
          if (!scenarioTaskIsActive(state.scenario)) pollEvents();
        }, 700);
      }
    }
  }
}

function scenarioResultMessage(payload) {
  const results = Array.isArray(payload && payload.results) ? payload.results : [];
  const ok = results.find((item) => item && item.ok);
  return (ok && ok.message) || (payload && payload.message) || '';
}

async function executeScenario(text) {
  const command = String(text || '').trim();
  if (!command || state.scenarioSending) return;
  const input = $('#scenario-text');
  if (input) input.value = command;
  state.scenarioSending = true;
  setScenarioResult('执行中…', 'warn');
  setScenarioLatest(`⏳ ${command}`);
  try {
    const payload = await fetchJson(API.scenario, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: command, source: 'text' }),
    }, 6000);
    const parsed = String((payload && payload.parsed) || '');
    const detail = scenarioResultMessage(payload);
    if (payload && (payload.scenario_online === false || payload.accepted === false)) {
      setScenarioResult('节点未在线', 'warn');
      setScenarioLatest(`⚠️ ${detail || '场景节点未在线'}`);
    } else {
      setScenarioResult('已发送', 'ok');
      toast(`场景指令已发送：${command}`, 'ok');
      setScenarioLatest(`▶ ${command} · ${detail || parsed || '已发送'}`);
    }
    if (!state.eventStreamReady) {
      pollEvents();
      window.setTimeout(() => { pollScenarioStatus(); }, 700);
    }
  } catch (error) {
    setScenarioResult('执行失败', 'error');
    const message = (error && error.message) || '场景指令失败';
    setScenarioLatest(`执行失败：${message}`);
    toast(message, 'error');
  } finally {
    state.scenarioSending = false;
  }
}

function bindScenarioEvents() {
  const form = $('#scenario-form');
  if (form) {
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      executeScenario($('#scenario-text') ? $('#scenario-text').value : '');
    });
  }
  const quick = $('#scenario-quick');
  if (quick) {
    quick.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-text]');
      if (!button) return;
      executeScenario(button.dataset.text);
    });
  }
}

function telemetryCard(label, value, sub) {
  return `<div class="telemetry">
    <span class="t-label">${escapeHtml(label)}</span>
    <span class="t-value">${escapeHtml(value)}</span>
    <span class="t-sub">${escapeHtml(sub || '')}</span>
  </div>`;
}

function renderTelemetry() {
  const row = $('#telemetry-row');
  if (!row) return;
  const edge = state.edge || {};
  const edgeParams = edge.params || {};
  const ros = state.health.ros || {};
  const rosSummary = ros.summary || {};
  const rosRuntime = ros.ros || {};
  const center = state.health.center || {};
  const model = center.model || {};
  const hardwareOk = HARDWARE_MODULES.filter((module) => hardwareInfo(module.id).status === 'ok').length;
  const cards = [
    telemetryCard('EDGE + ROS 2', `DEV ${rosSummary.ok || 0}/${rosSummary.total || 0}`,
      `serial ${edgeParams.serial_connected ? 'on' : 'off'} · mem ${fmtBytes(edgeParams.free_heap)}`),
    telemetryCard('HARDWARE BOM', `${hardwareOk}/${HARDWARE_MODULES.length}`,
      rosRuntime.missing_nodes && rosRuntime.missing_nodes.length ? `missing ${rosRuntime.missing_nodes.length} nodes` : 'hardware/README.md'),
    telemetryCard('SAFETY', ros.emergency_stop ? 'E-STOP' : (ros.status ? 'ARMED' : '--'), ros.safety && ros.safety.reason ? ros.safety.reason : 'no safety state'),
    telemetryCard('CENTER MODEL', model.loaded ? 'LOADED' : (center.status ? 'IDLE' : '--'), `${model.backend || '--'} · ${model.device || '--'}`),
    telemetryCard('STM32 SERIAL', edgeParams.serial_connected ? 'ONLINE' : 'OFFLINE', `${edgeParams.serial_port || '--'} @ ${edgeParams.serial_baud || '--'} bps`),
    telemetryCard('LAST SYNC', state.lastSync ? fmtTime(new Date(state.lastSync)) : '--', state.lastError || 'edge API'),
  ];
  row.innerHTML = cards.join('');
}

function drawerStatus(status) {
  return `<span class="status-chip status-${escapeHtml(status)}">${escapeHtml(statusLabel(status))}</span>`;
}

function openDrawer(id, tab = 'params') {
  state.activeModule = id;
  state.activeTab = tab;
  const drawer = $('#drawer');
  const scrim = $('#scrim');
  if (!drawer || !scrim) return;
  drawer.classList.add('is-open');
  drawer.setAttribute('aria-hidden', 'false');
  scrim.hidden = false;
  requestAnimationFrame(() => scrim.classList.add('is-open'));
  updateDrawerHeader();
  switchDrawerTab(tab);
  loadDrawer(id);
}

function closeDrawer() {
  const drawer = $('#drawer');
  const scrim = $('#scrim');
  if (!drawer || !scrim) return;
  drawer.classList.remove('is-open');
  drawer.setAttribute('aria-hidden', 'true');
  scrim.classList.remove('is-open');
  setTimeout(() => { scrim.hidden = true; }, 220);
  state.activeModule = null;
}

function updateDrawerHeader() {
  const id = state.activeModule;
  const meta = id ? MODULE_META[id] : null;
  const info = id ? moduleInfo(id) : null;
  const title = $('#drawer-title');
  const subtitle = $('#drawer-subtitle');
  if (title) {
    title.innerHTML = meta ? `${escapeHtml(meta.name)} ${info ? drawerStatus(info.status) : ''}` : '模块参数';
  }
  if (subtitle) {
    subtitle.textContent = meta ? `${meta.subtitle}${info && info.ip ? ' · ' + info.ip : ''}` : '--';
  }
}

function switchDrawerTab(tab) {
  state.activeTab = tab;
  for (const button of $$('.drawer-tabs .tab')) {
    const active = button.dataset.tab === tab;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-selected', active ? 'true' : 'false');
  }
  renderDrawer();
}

async function loadDrawer(id) {
  const body = $('#drawer-body');
  if (!body) return;
  body.innerHTML = '<div class="empty-state">正在读取模块参数…</div>';
  const saveButton = $('#save-params');
  if (saveButton) saveButton.disabled = true;

  let params = null;
  let health = null;
  try {
    if (id === 'edge') {
      params = await fetchJson(API.edgeParams);
      health = state.edge;
    } else {
      const results = await Promise.allSettled([
        fetchModuleJson(id, 'params'),
        fetchModuleJson(id, 'health'),
      ]);
      if (results[0].status === 'fulfilled') params = results[0].value;
      if (results[1].status === 'fulfilled') {
        health = results[1].value;
        state.health[id] = health;
      }
    }
  } catch (error) {
    state.lastError = error.message;
  }

  if (params) state.params[id] = params;
  if (health) state.health[id] = health;
  state.drawerError = params ? '' : '参数接口不可达';
  updateDrawerHeader();
  renderDrawer();
}

function normalizeParams(data, id) {
  if (!data) return [];
  if (Array.isArray(data.params)) return data.params;
  if (data.params && typeof data.params === 'object') {
    return Object.entries(data.params).map(([key, value]) => ({
      key,
      label: key,
      value,
      type: typeof value === 'boolean' ? 'bool' : (typeof value === 'number' ? 'float' : 'string'),
      group: '缓存参数',
      editable: false,
    }));
  }
  if (id === 'edge' && data.motion_keepalive_ms != null) {
    return Object.entries(data).map(([key, value]) => ({
      key, label: key, value,
      type: typeof value === 'boolean' ? 'bool' : (typeof value === 'number' ? 'float' : 'string'),
      group: '缓存参数', editable: false,
    }));
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const entries = Object.entries(data).filter(([, value]) => value == null || ['string', 'number', 'boolean'].includes(typeof value));
    if (entries.length) {
      return entries.map(([key, value]) => ({
        key, label: key, value,
        type: typeof value === 'boolean' ? 'bool' : (typeof value === 'number' ? 'float' : 'string'),
        group: '缓存参数', editable: false,
      }));
    }
  }
  return [];
}

function renderDrawer() {
  const body = $('#drawer-body');
  if (!body) return;
  const id = state.activeModule;
  if (!id) return;
  const cachedParams = id === 'edge'
    ? (state.edge && state.edge.params)
    : (state.modules[id] && state.modules[id].params);
  const paramsData = state.params[id] || cachedParams;
  const editable = Boolean(paramsData && paramsData.editable);
  const saveButton = $('#save-params');
  if (saveButton) {
    saveButton.disabled = !editable || state.activeTab !== 'params';
    saveButton.style.display = state.activeTab === 'params' ? '' : 'none';
  }
  const hint = $('#drawer-hint');
  if (hint) {
    hint.textContent = state.drawerError
      ? state.drawerError
      : (editable ? '修改后立即生效；标注“重启”的参数需重启模块。' : '参数只读或模块未上报。');
  }

  if (state.activeTab === 'raw') {
    const health = state.health[id] || (id === 'edge' ? state.edge : null);
    const registry = id === 'edge' ? state.edge : state.modules[id];
    body.innerHTML = `
      <div class="raw-block"><h4>HEALTH</h4><pre>${escapeHtml(JSON.stringify(health || {}, null, 2))}</pre></div>
      <div class="raw-block"><h4>REGISTRY</h4><pre>${escapeHtml(JSON.stringify(registry || {}, null, 2))}</pre></div>
      <div class="raw-block"><h4>PARAMS</h4><pre>${escapeHtml(JSON.stringify(paramsData || {}, null, 2))}</pre></div>`;
    return;
  }

  const params = normalizeParams(paramsData, id);
  if (!params.length) {
    body.innerHTML = `<div class="empty-state">${escapeHtml(state.drawerError || '模块尚未上报参数。')}</div>`;
    return;
  }

  const groups = new Map();
  for (const param of params) {
    const group = param.group || '参数';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(param);
  }

  const html = [];
  for (const [group, items] of groups) {
    html.push(`<section class="param-group"><h3 class="param-group-title">${escapeHtml(group)}</h3>`);
    for (const param of items) html.push(renderParamRow(param));
    html.push('</section>');
  }
  body.innerHTML = html.join('');
}

function renderParamRow(param) {
  const key = String(param.key || '');
  const type = String(param.type || (typeof param.value === 'boolean' ? 'bool' : (typeof param.value === 'number' ? 'float' : 'string')));
  const editable = Boolean(param.editable);
  const disabled = editable ? '' : 'disabled';
  const label = param.label || key;
  const unit = param.unit ? `<span class="param-unit">${escapeHtml(param.unit)}</span>` : '';
  const badge = param.requires_restart ? '<span class="param-badge">重启</span>' : '';
  const help = param.help ? `<p class="param-help">${escapeHtml(param.help)}</p>` : '';
  let control = '';

  if (type === 'bool') {
    control = `
      <label class="param-toggle">
        <input type="checkbox" data-param-key="${escapeHtml(key)}" data-param-type="bool" ${param.value ? 'checked' : ''} ${disabled}>
        <span class="toggle-track"><span class="toggle-thumb"></span></span>
      </label>`;
  } else if (type === 'enum' || (Array.isArray(param.options) && param.options.length)) {
    const options = (param.options || []).map((option) => {
      const value = typeof option === 'object' && option !== null ? option.value : option;
      const text = typeof option === 'object' && option !== null ? (option.label || option.value) : option;
      return `<option value="${escapeHtml(value)}" ${String(option) === String(param.value) || (option && option.value === param.value) ? 'selected' : ''}>${escapeHtml(text)}</option>`;
    }).join('');
    control = `<select data-param-key="${escapeHtml(key)}" data-param-type="enum" ${disabled}>${options}</select>`;
  } else {
    const inputType = type === 'string' ? 'text' : 'number';
    const step = param.step != null ? param.step : (type === 'int' ? 1 : 'any');
    const min = param.min != null ? `min="${escapeHtml(param.min)}"` : '';
    const max = param.max != null ? `max="${escapeHtml(param.max)}"` : '';
    control = `<input type="${inputType}" data-param-key="${escapeHtml(key)}" data-param-type="${escapeHtml(type)}" value="${escapeHtml(param.value == null ? '' : param.value)}" step="${escapeHtml(step)}" ${min} ${max} ${disabled}>`;
  }

  return `
    <div class="param-row">
      <div class="param-label">
        <strong>${escapeHtml(label)}${badge}</strong>
        <small>${escapeHtml(key)}</small>
      </div>
      <div class="param-control">${control}${unit}</div>
      ${help}
    </div>`;
}

function collectUpdates() {
  const updates = {};
  for (const input of $$('#drawer-body [data-param-key]')) {
    if (input.disabled) continue;
    const key = input.dataset.paramKey;
    const type = input.dataset.paramType;
    if (type === 'bool') {
      updates[key] = input.checked;
    } else if (type === 'int' || type === 'float') {
      const value = Number(input.value);
      if (!Number.isFinite(value)) throw new Error(`${key} 不是有效数字`);
      updates[key] = type === 'int' ? Math.round(value) : value;
    } else {
      updates[key] = input.value;
    }
  }
  return updates;
}

async function saveParams() {
  const id = state.activeModule;
  if (!id) return;
  let updates;
  try {
    updates = collectUpdates();
  } catch (error) {
    toast(error.message, 'error');
    return;
  }
  if (!Object.keys(updates).length) {
    toast('没有可保存的修改', 'error');
    return;
  }

  const button = $('#save-params');
  if (button) {
    button.disabled = true;
    button.textContent = '保存中…';
  }
  try {
    let result;
    if (id === 'edge') {
      const body = new URLSearchParams();
      for (const [key, value] of Object.entries(updates)) body.append(key, String(value));
      result = await fetchJson(API.edgeParams, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: body.toString(),
      });
    } else {
      const payload = JSON.stringify({ updates });
      const directUrl = state.modules[id] && state.modules[id].params_url;
      try {
        result = await fetchJson(API.params(id), {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
          body: payload,
        });
      } catch (proxyError) {
        if (!directUrl) throw proxyError;
        result = await fetchJson(directUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
        });
      }
    }
    toast(result && result.message ? result.message : '参数已保存', 'ok');
    await loadDrawer(id);
    await poll();
  } catch (error) {
    toast(`保存失败：${error.message}`, 'error');
  } finally {
    if (button) {
      button.textContent = '保存修改';
      button.disabled = false;
    }
  }
}

function toast(message, kind = '') {
  const element = $('#toast');
  if (!element) return;
  element.textContent = message;
  element.className = `toast is-visible${kind ? ' is-' + kind : ''}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    element.classList.remove('is-visible');
  }, 3600);
}

function applyBodySnapshot(data, fromStream = false) {
  if (!data) return;
  if (data.motion) state.motion = data.motion;
  if (data.arm) state.arm = data.arm;
  if (!data.body) {
    renderArm();
    renderOpsCurrent();
    return;
  }
  state.bodyTelemetry = data.body;
  state.bodyFailures = 0;
  renderBody();
  // 孪生图/指令面板不需要 20Hz 重绘；限制到 4Hz 降低手机与 Pi 的负担。
  const now = Date.now();
  if (!fromStream || !state.twinRenderAt || now - state.twinRenderAt >= 250) {
    state.twinRenderAt = now;
    renderArm();
    renderTwin();
    renderOpsCurrent();
  } else if (data.arm) {
    // 互锁状态变化需要尽快反映到机械臂面板，不必等下一轮 4Hz。
    const operable = Boolean(state.arm && state.arm.online && !(state.arm.interlock || {}).arm_block_reason);
    if (operable !== state.armLastOperable) {
      state.armLastOperable = operable;
      renderArm();
    }
  }
}

async function pollBody() {
  if (state.bodyPolling) return;
  state.bodyPolling = true;
  try {
    const data = await fetchJson(API.body, {}, 2500);
    applyBodySnapshot(data, false);
  } catch (error) {
    // 旧固件没有 /api/body 时退化为完整轮询里的 edge.body。
    state.bodyFailures += 1;
    if (state.bodyTelemetry) {
      state.bodyTelemetry = { ...state.bodyTelemetry, stale: true };
    }
    if (state.bodyFailures >= 3 && state.bodyPollTimer) {
      clearInterval(state.bodyPollTimer);
      state.bodyPollTimer = null;
    }
  } finally {
    state.bodyPolling = false;
  }
}

function stopFastBodyPolling() {
  if (state.bodyFastPollTimer) clearInterval(state.bodyFastPollTimer);
  state.bodyFastPollTimer = null;
}

function startFastBodyPolling() {
  if (state.bodyFastPollTimer) return;
  state.bodyFastPollTimer = setInterval(() => {
    if (!document.hidden) pollBody();
  }, 250);
}

function stopBodyStream() {
  const source = state.bodyStream;
  state.bodyStream = null;
  state.bodyStreamReady = false;
  if (source) {
    try {
      source.close();
    } catch (error) {
      // EventSource 已经关闭时忽略。
    }
  }
}

function startBodyStream() {
  stopBodyStream();
  stopFastBodyPolling();
  state.bodyStreamFailures = 0;
  if (typeof window.EventSource !== 'function') {
    startFastBodyPolling();
    return;
  }
  let source = null;
  try {
    source = new window.EventSource(API.bodyStream);
  } catch (error) {
    startFastBodyPolling();
    return;
  }
  state.bodyStream = source;
  source.onopen = () => {
    state.bodyStreamReady = true;
    state.bodyStreamFailures = 0;
    stopFastBodyPolling();
  };
  source.onmessage = (event) => {
    let payload = null;
    try {
      payload = JSON.parse(event.data);
    } catch (error) {
      return;
    }
    if (!payload || !payload.body) return;
    if (!state.bodyStreamReady) {
      state.bodyStreamReady = true;
      stopFastBodyPolling();
    }
    applyBodySnapshot(payload, true);
  };
  source.onerror = () => {
    // EventSource 默认会自动重连；重连期间用 250ms 轮询保证页面不卡在 1s。
    const hadOpen = state.bodyStreamReady;
    state.bodyStreamReady = false;
    state.bodyStreamFailures += 1;
    startFastBodyPolling();
    if (!hadOpen && state.bodyStreamFailures >= 3) {
      // 旧 Edge Server 没有该 SSE 端点：关闭长连接，持续走快速轮询。
      stopBodyStream();
    }
  };
}

function ensureBodyStream() {
  if (state.bodyStream) return;
  state.bodyStreamFailures = 0;
  startBodyStream();
}

async function pollEvents() {
  if (state.eventsPolling) return;
  state.eventsPolling = true;
  try {
    const data = await fetchJson('/api/events?limit=40', {}, 2500);
    state.events = (data && Array.isArray(data.events)) ? data.events : [];
    state.eventTotal = data && data.count != null ? Number(data.count) : state.events.length;
    state.lastEventId = state.events.reduce(
      (max, event) => Math.max(max, Number(event && event.id) || 0),
      state.lastEventId,
    );
    renderOpsEvents();
    renderScenarioLatest(state.events);
  } catch (error) {
    // 旧版服务没有 /api/events：保留已有记录，不影响其他面板。
  } finally {
    state.eventsPolling = false;
  }
}

function parseSseData(event) {
  try {
    return JSON.parse(String((event && event.data) || ''));
  } catch (error) {
    return null;
  }
}

function applyScenarioSnapshot(payload) {
  state.scenario = payload;
  state.scenarioError = '';
  state.scenarioWasActive = scenarioTaskIsActive(payload);
  renderScenarioStatus();
}

function applyEventUpdate(event) {
  if (!event || typeof event !== 'object') return;
  const eventId = Number(event.id) || 0;
  if (eventId && state.events.some((item) => Number(item && item.id) === eventId)) {
    return;
  }
  state.events.unshift(event);
  if (state.events.length > 40) state.events.length = 40;
  if (eventId > state.lastEventId) {
    state.eventTotal += 1;
    state.lastEventId = eventId;
  }
  renderOpsEvents();
  renderScenarioLatest(state.events);
}

function applyDeviceUpdate(payload) {
  if (!payload || typeof payload !== 'object') return;
  let hardwareChanged = false;
  if (payload.arm) {
    state.arm = payload.arm;
    renderArm();
    hardwareChanged = true;
  }
  if (payload.speaker) {
    state.speaker = payload.speaker;
    state.speakerError = '';
    renderSpeaker();
    hardwareChanged = true;
  }
  if (payload.microphone) {
    state.microphone = payload.microphone;
    state.microphoneError = '';
    renderMicrophone();
    hardwareChanged = true;
  }
  if (payload.power) {
    state.power = payload.power;
    state.powerError = '';
    hardwareChanged = true;
  }
  if (hardwareChanged) renderHardware();
}

function stopEventStream() {
  const source = state.eventStream;
  state.eventStream = null;
  state.eventStreamReady = false;
  if (source) {
    try {
      source.close();
    } catch (error) {
      // EventSource 已经关闭时忽略。
    }
  }
}

function startEventStream() {
  stopEventStream();
  state.eventStreamFailures = 0;
  if (typeof window.EventSource !== 'function') return;
  let source = null;
  try {
    source = new window.EventSource(API.eventStream);
  } catch (error) {
    return;
  }
  state.eventStream = source;
  source.onopen = () => {
    if (state.eventStream !== source) return;
    state.eventStreamReady = true;
    state.eventStreamFailures = 0;
  };
  source.addEventListener('scenario', (event) => {
    if (state.eventStream !== source) return;
    const payload = parseSseData(event);
    if (payload) applyScenarioSnapshot(payload);
  });
  source.addEventListener('event', (event) => {
    if (state.eventStream !== source) return;
    const payload = parseSseData(event);
    if (payload) applyEventUpdate(payload);
  });
  source.addEventListener('device', (event) => {
    if (state.eventStream !== source) return;
    const payload = parseSseData(event);
    if (payload) applyDeviceUpdate(payload);
  });
  source.addEventListener('health', (event) => {
    if (state.eventStream !== source) return;
    const payload = parseSseData(event);
    if (payload && payload.ros) {
      state.health.ros = payload.ros;
      renderAll();
    }
  });
  source.onerror = () => {
    if (state.eventStream !== source) return;
    // EventSource 默认自动重连；未连上期间恢复 REST 轮询兜底。
    state.eventStreamReady = false;
    state.eventStreamFailures += 1;
  };
}

function ensureEventStream() {
  if (state.eventStream) return;
  startEventStream();
}

function speakerPanelStatus(speaker) {
  if (!speaker || speaker.enabled === false) return 'disabled';
  const raw = String(speaker.status || '');
  if (raw === 'ok') return 'ok';
  if (raw === 'degraded') return 'degraded';
  if (raw === 'error') return 'error';
  if (raw === 'starting') return 'starting';
  if (raw === 'disabled') return 'disabled';
  if (speaker.connected) return speaker.audio_ready ? 'ok' : 'degraded';
  if (speaker.state === 'error') return 'error';
  if (speaker.state === 'scanning' || speaker.state === 'connecting') return 'starting';
  return 'unknown';
}

function speakerStateLabel(speaker, status) {
  if (!speaker) return '未知';
  if (speaker.enabled === false) return '禁用';
  if (speaker.connected && speaker.audio_ready) return '已连接';
  if (speaker.connected) return '已连接 · 音频未就绪';
  switch (speaker.state) {
    case 'scanning': return '搜索中';
    case 'connecting': return '连接中';
    case 'disconnected': return '已断开';
    case 'error': return '连接失败';
    case 'starting': return '启动中';
    default: return STATUS_LABEL[status] || '未知';
  }
}

function renderSpeaker() {
  const panel = $('#speaker-panel');
  if (!panel) return;
  const speaker = state.speaker;
  const status = speakerPanelStatus(speaker);
  panel.dataset.status = status;

  const stateChip = $('#speaker-state');
  if (stateChip) {
    stateChip.textContent = speakerStateLabel(speaker, status);
    stateChip.className = `status-chip status-${status}`;
  }
  const led = $('#speaker-led');
  if (led) led.className = `led status-${status}`;

  const device = (speaker && speaker.device) || {};
  const sink = (speaker && speaker.sink) || {};
  const playback = (speaker && speaker.playback) || {};
  const tts = (speaker && speaker.tts) || {};

  const setText = (selector, value) => {
    const el = $(selector);
    if (el) el.textContent = value == null || value === '' ? '--' : String(value);
  };
  setText('#speaker-device', device.name || '蓝牙音箱');
  setText('#speaker-name', device.name || '--');
  setText('#speaker-mac', device.mac || '--');
  setText('#speaker-sink', sink.ready ? (sink.name || 'ready') : (sink.name || '未就绪'));
  setText(
    '#speaker-playing',
    playback.playing ? '播放中' : (playback.last_text ? `空闲 · ${playback.last_text}` : '空闲')
  );

  const connectBtn = $('#speaker-connect');
  if (connectBtn) {
    connectBtn.disabled = !speaker || speaker.enabled === false;
    connectBtn.textContent = speaker && speaker.connected ? '重新连接' : '连接音箱';
  }
  const stopBtn = $('#speaker-stop');
  if (stopBtn) stopBtn.disabled = !speaker || speaker.enabled === false;

  const modelSelect = $('#speaker-model');
  if (modelSelect) {
    const models = speaker && Array.isArray(speaker.models) ? speaker.models : [];
    const signature = models.map((item) => `${item.id}:${item.label}`).join('|');
    if (models.length && modelSelect.dataset.signature !== signature) {
      modelSelect.innerHTML = models.map((item) =>
        `<option value="${escapeHtml(item.id)}">${escapeHtml(item.label || item.id)}</option>`
      ).join('');
      modelSelect.dataset.signature = signature;
    }
    if (speaker && speaker.model) modelSelect.value = speaker.model;
    modelSelect.disabled = !speaker || speaker.enabled === false;
  }

  const volume = $('#speaker-volume');
  if (volume && !state.speakerVolumeEditing) {
    const value = numberOrNull(sink.volume);
    if (value != null) volume.value = String(clamp(Math.round(value), 0, 100));
  }
  const volumeLabel = $('#speaker-volume-label');
  if (volumeLabel && volume) volumeLabel.textContent = `${volume.value}%`;

  const hint = $('#speaker-hint');
  if (hint) {
    if (!speaker) {
      hint.textContent = state.speakerError
        ? `音箱接口不可用：${state.speakerError}`
        : '等待音箱状态…';
    } else if (speaker.enabled === false) {
      hint.textContent = '音箱功能未启用（edge.speaker.enabled=false）';
    } else {
      const bits = [];
      if (speaker.last_error) bits.push(speaker.last_error);
      if (playback.last_error) bits.push(`播放：${playback.last_error}`);
      if (tts.backend) bits.push(`TTS ${tts.backend} / ${tts.voice || '--'}`);
      if (playback.queue) bits.push(`队列 ${playback.queue}`);
      hint.textContent = bits.join(' · ') || '音箱已就绪，可输入文字播报。';
    }
  }
}

async function pollSpeaker() {
  if (state.speakerPolling) return;
  state.speakerPolling = true;
  try {
    state.speaker = await fetchJson(API.speaker, {}, 3000);
    state.speakerError = '';
  } catch (error) {
    state.speaker = null;
    state.speakerError = error && error.message ? error.message : String(error);
  } finally {
    state.speakerPolling = false;
    renderSpeaker();
  }
}

async function speakerAction(action, payload = {}) {
  const data = await fetchJson(
    API.speakerAction(action),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    8000
  );
  if (data && data.speaker) {
    state.speaker = data.speaker;
    state.speakerError = '';
    renderSpeaker();
  }
  toast((data && data.message) || '操作成功', 'ok');
  return data;
}

async function speakText(text) {
  const value = String(text || '').trim();
  if (!value) {
    toast('请输入播报内容', 'error');
    return;
  }
  try {
    await speakerAction('say', { text: value });
  } catch (error) {
    toast(`语音播报失败：${error.message}`, 'error');
  }
}

function bindSpeakerEvents() {
  const form = $('#speaker-form');
  if (form) {
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const input = $('#speaker-text');
      speakText(input ? input.value : '');
    });
  }

  // 输入停顿后提前合成，点击“语音播报”时直接命中缓存。
  const textInput = $('#speaker-text');
  if (textInput) {
    let prepareTimer = null;
    textInput.addEventListener('input', () => {
      clearTimeout(prepareTimer);
      const value = textInput.value.trim();
      if (!value) return;
      prepareTimer = setTimeout(() => {
        fetchJson(API.speakerAction('prepare'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: value }),
        }, 8000).catch(() => {});
      }, 450);
    });
  }

  const quick = $('#speaker-quick');
  if (quick) {
    quick.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-text]');
      if (!button) return;
      const input = $('#speaker-text');
      if (input) input.value = button.dataset.text || '';
      speakText(button.dataset.text || '');
    });
  }

  const connect = $('#speaker-connect');
  if (connect) {
    connect.addEventListener('click', async () => {
      try {
        await speakerAction('connect');
      } catch (error) {
        toast(`连接音箱失败：${error.message}`, 'error');
      }
    });
  }

  const stop = $('#speaker-stop');
  if (stop) {
    stop.addEventListener('click', async () => {
      try {
        await speakerAction('stop');
      } catch (error) {
        toast(`停止播放失败：${error.message}`, 'error');
      }
    });
  }

  const model = $('#speaker-model');
  if (model) {
    model.addEventListener('change', async () => {
      const target = model.value;
      model.disabled = true;
      try {
        await speakerAction('model', { model: target });
      } catch (error) {
        toast(`切换音箱型号失败：${error.message}`, 'error');
        if (state.speaker && state.speaker.model) model.value = state.speaker.model;
      } finally {
        model.disabled = false;
      }
    });
  }

  const volume = $('#speaker-volume');
  if (volume) {
    volume.addEventListener('input', () => {
      state.speakerVolumeEditing = true;
      const label = $('#speaker-volume-label');
      if (label) label.textContent = `${volume.value}%`;
    });
    volume.addEventListener('change', async () => {
      state.speakerVolumeEditing = false;
      try {
        await speakerAction('volume', { volume: Number(volume.value) });
      } catch (error) {
        toast(`设置音量失败：${error.message}`, 'error');
      }
    });
  }
}

function microphonePanelStatus(mic) {
  if (!mic) return 'unknown';
  if (mic.enabled === false) return 'disabled';
  if (mic.recording) return 'ok';
  if (mic.available) return 'ok';
  if (mic.error) return 'error';
  return 'degraded';
}

function renderMicrophone() {
  const block = $('#mic-block');
  if (!block) return;
  const mic = state.microphone;
  const status = microphonePanelStatus(mic);
  block.dataset.status = status;

  const chip = $('#mic-state');
  let label = '未知';
  if (!mic) label = '未知';
  else if (mic.enabled === false) label = '禁用';
  else if (mic.recording) label = '录音中';
  else if (mic.available) label = '就绪';
  else if (mic.error) label = '不可用';
  else label = '未就绪';
  if (chip) {
    chip.textContent = label;
    chip.className = `status-chip status-${status}`;
  }

  const duration = mic ? Number(mic.duration_ms || 0) : 0;
  const durationEl = $('#mic-duration');
  if (durationEl) durationEl.textContent = fmtDuration(duration / 1000);
  const maxEl = $('#mic-hint');

  const start = $('#mic-start');
  if (start) start.disabled = !mic || mic.enabled === false || !mic.available || Boolean(mic.recording);
  const stop = $('#mic-stop');
  if (stop) stop.disabled = !mic || !mic.recording;

  const play = $('#mic-play');
  if (play) play.disabled = !mic || !mic.last_file_name || Boolean(mic.recording);
  const download = $('#mic-download');
  if (download) {
    if (mic && mic.last_file_name) {
      download.hidden = false;
      download.href = `${API.microphone}/recordings/${encodeURIComponent(mic.last_file_name)}`;
      download.setAttribute('download', mic.last_file_name);
      download.textContent = `下载 ${mic.last_file_name}`;
    } else {
      download.hidden = true;
      download.removeAttribute('href');
    }
  }

  if (maxEl) {
    if (!mic) {
      maxEl.textContent = state.microphoneError
        ? `麦克风接口不可用：${state.microphoneError}`
        : '等待麦克风状态…';
    } else if (mic.enabled === false) {
      maxEl.textContent = '麦克风功能未启用（edge.speaker.microphone.enabled=false）';
    } else if (mic.recording) {
      maxEl.textContent = `HFP 录音中 · ${mic.source || '--'} · 最长 ${fmtNumber(mic.max_duration_sec, 0)}s · 停止后自动恢复 A2DP`;
    } else if (mic.available) {
      maxEl.textContent = `${speakerDeviceLabel()} HFP 麦克风就绪 · ${mic.sample_rate || '--'} Hz / ${mic.channels || 1}ch`
        + (mic.last_file_name ? ` · 最近 ${mic.last_file_name}` : '');
    } else {
      maxEl.textContent = mic.error || '音箱未连接或不支持 HFP 麦克风';
    }
  }
}

async function pollMicrophone() {
  if (state.microphonePolling) return;
  state.microphonePolling = true;
  try {
    state.microphone = await fetchJson(API.microphone, {}, 3000);
    state.microphoneError = '';
  } catch (error) {
    state.microphone = null;
    state.microphoneError = error && error.message ? error.message : String(error);
  } finally {
    state.microphonePolling = false;
    renderMicrophone();
    renderHardware();
  }
}

async function microphoneAction(action, payload = {}) {
  const data = await fetchJson(
    API.microphoneAction(action),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    15000
  );
  if (data && data.microphone) {
    state.microphone = data.microphone;
    state.microphoneError = '';
    renderMicrophone();
    renderHardware();
  }
  toast((data && data.message) || '操作成功', 'ok');
  await pollMicrophone();
  return data;
}

function bindMicrophoneEvents() {
  const start = $('#mic-start');
  if (start) {
    start.addEventListener('click', async () => {
      try {
        await microphoneAction('start');
      } catch (error) {
        toast(`开始录音失败：${error.message}`, 'error');
      }
    });
  }
  const stop = $('#mic-stop');
  if (stop) {
    stop.addEventListener('click', async () => {
      try {
        await microphoneAction('stop');
      } catch (error) {
        toast(`停止录音失败：${error.message}`, 'error');
      }
    });
  }
  const play = $('#mic-play');
  if (play) {
    play.addEventListener('click', async () => {
      const name = state.microphone && state.microphone.last_file_name;
      if (!name) return;
      try {
        await microphoneAction('play', { file: name });
      } catch (error) {
        toast(`播放录音失败：${error.message}`, 'error');
      }
    });
  }
}

async function pollPower() {
  if (state.powerPolling) return;
  state.powerPolling = true;
  try {
    state.power = await fetchJson(API.power, {}, 3000);
    state.powerError = '';
  } catch (error) {
    state.power = null;
    state.powerError = error && error.message ? error.message : String(error);
  } finally {
    state.powerPolling = false;
    renderHardware();
  }
}

function startPolling() {
  stopPolling();
  state.bodyFailures = 0;
  // 所有实时面板优先走 SSE；这些定时器只在对应流不可用时兜底。
  state.pollTimer = setInterval(() => {
    if (!document.hidden && !state.modulesStreamReady) poll();
  }, 5000);
  state.bodyPollTimer = setInterval(() => {
    if (!document.hidden && !state.bodyStreamReady) pollBody();
  }, 1000);
  state.speakerTimer = setInterval(() => {
    if (!document.hidden && !state.eventStreamReady) pollSpeaker();
  }, 3000);
  state.microphoneTimer = setInterval(() => {
    if (!document.hidden && !state.eventStreamReady) pollMicrophone();
  }, 3000);
  state.powerTimer = setInterval(() => {
    if (!document.hidden && !state.eventStreamReady) pollPower();
  }, 3000);
  state.radarTimer = setInterval(() => {
    if (!document.hidden && !state.radarStreamReady) pollRadar();
  }, 2000);
  state.scenarioTimer = setInterval(() => {
    if (!document.hidden && !state.eventStreamReady) pollScenarioStatus();
  }, 3000);
  pollEvents();
  startBodyStream();
  startEventStream();
  startRadarStream();
  startModulesStream();
  if (typeof window.EventSource !== 'function') {
    pollBody();
    pollSpeaker();
    pollMicrophone();
    pollPower();
    pollRadar();
    pollScenarioStatus();
    poll();
  }
}

function refreshDashboard(reconnectVideo = false) {
  ensureBodyStream();
  ensureEventStream();
  ensureModulesStream();
  ensureRadarStream();
  if (!state.bodyStreamReady) pollBody();
  if (!state.eventStreamReady) {
    pollSpeaker();
    pollMicrophone();
    pollPower();
    pollScenarioStatus();
  }
  pollEvents();
  if (!state.radarStreamReady) pollRadar();
  if (!state.modulesStreamReady) poll();
  if (reconnectVideo) connectVideo();
}

function stopPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
  if (state.bodyPollTimer) clearInterval(state.bodyPollTimer);
  state.bodyPollTimer = null;
  if (state.speakerTimer) clearInterval(state.speakerTimer);
  state.speakerTimer = null;
  if (state.microphoneTimer) clearInterval(state.microphoneTimer);
  state.microphoneTimer = null;
  if (state.powerTimer) clearInterval(state.powerTimer);
  state.powerTimer = null;
  if (state.radarTimer) clearInterval(state.radarTimer);
  state.radarTimer = null;
  if (state.scenarioTimer) clearInterval(state.scenarioTimer);
  state.scenarioTimer = null;
  stopBodyStream();
  stopFastBodyPolling();
  stopEventStream();
  stopModulesStream();
  stopRadarStream();
}

function bindEvents() {
  const refresh = $('#refresh-btn');
  if (refresh) refresh.addEventListener('click', () => refreshDashboard(true));
  bindSpeakerEvents();
  bindMicrophoneEvents();
  bindScenarioEvents();
  bindArmEvents();

  const auto = $('#auto-refresh');
  if (auto) {
    auto.addEventListener('change', () => {
      if (auto.checked) startPolling();
      else stopPolling();
    });
  }

  const list = $('#module-list');
  if (list) {
    list.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-action]');
      if (!button) return;
      const id = button.dataset.module;
      const tab = button.dataset.action === 'raw' ? 'raw' : 'params';
      openDrawer(id, tab);
    });
  }

  const close = $('#drawer-close');
  if (close) close.addEventListener('click', closeDrawer);
  const scrim = $('#scrim');
  if (scrim) scrim.addEventListener('click', closeDrawer);

  for (const tab of $$('.drawer-tabs .tab')) {
    tab.addEventListener('click', () => switchDrawerTab(tab.dataset.tab));
  }

  const save = $('#save-params');
  if (save) save.addEventListener('click', saveParams);

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeDrawer();
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshDashboard(false);
  });

  window.addEventListener('online', () => refreshDashboard(true));
}

function init() {
  bindEvents();
  initGauge();
  initMotorCards();
  initVideo();
  initRadarCanvas();
  state.clockTimer = setInterval(updateSyncText, 1000);
  startPolling();
}

document.addEventListener('DOMContentLoaded', init);
