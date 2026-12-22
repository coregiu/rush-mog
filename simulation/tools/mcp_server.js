#!/usr/bin/env node
// Minimal MCP server (stdio, JSON-RPC 2.0) exposing Rush-MOG "atomic skills"
// to an LLM agent.
//
// Motion and camera go through the car's own ESP32 HTTP interface (/cmd,
// /stop, MJPEG :8080/stream), exactly like the phone page does - so pointing
// ESP_URL / STREAM_URL at a real car drives the real car.  Tools prefixed
// sim_ use the simulator API (ground truth, reset, detector) and only work
// against the simulator.
//
//   claude mcp add rushmog -- node C:/path/to/simulation/tools/mcp_server.js
//   env: ESP_URL (http://127.0.0.1:8001)  STREAM_URL (http://127.0.0.1:8080)  SIM_URL (http://127.0.0.1:8000)
'use strict';
const ESP = process.env.ESP_URL || 'http://127.0.0.1:8001';
const STREAM = process.env.STREAM_URL || 'http://127.0.0.1:8080';
const SIM = process.env.SIM_URL || 'http://127.0.0.1:8000';
// agent service (agent/server.js): closed-loop local skills + plan executor.  The hub starts it
// on :8002; next to a real car run it yourself: node agent/server.js --esp http://<car> --no-sim
const AGENT = process.env.AGENT_URL || 'http://127.0.0.1:8002';
async function agentPost(p, b) {
  const r = await fetch(AGENT + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || `agent ${p} ${r.status}`);
  return j;
}
function resultText(r) {
  return `${r.ok ? 'DONE' : 'NOT DONE'}: ${r.summary}\n` + (r.steps || []).map((s, i) => `${i + 1}. ${s.name}(${JSON.stringify(s.args)}) ${s.ok ? 'ok' : 'FAILED'}: ${s.text}`).join('\n') +
    `\n[first motion after ${r.stats.firstActionMs ?? '-'} ms, total ${r.stats.totalMs} ms]`;
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function espCmd(msg) {
  const r = await fetch(ESP + '/cmd', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: msg });
  if (!r.ok) throw new Error(`ESP /cmd ${r.status}`);
}
async function simGet(p) { const r = await fetch(SIM + p); return r.json(); }
async function simPost(p, b) { const r = await fetch(SIM + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) }); return r.json(); }
async function simPose() { try { const s = await simGet('/api/state'); return s; } catch { return null; } }
function poseText(s) {
  if (!s) return '';
  const c = s.car;
  return ` Ground truth: x=${c.pos[0].toFixed(2)} m, z=${c.pos[2].toFixed(2)} m, heading=${(c.yaw * 180 / Math.PI).toFixed(0)}°` +
    `${c.blocked ? ', BLOCKED (wheels turning but the car does not move)' : ''}${c.contacts.length ? ', touching: ' + c.contacts.join(', ') : ''}.`;
}

// one JPEG from the MJPEG stream
async function grabFrame() {
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetch(STREAM + '/stream', { signal: ctl.signal });
    const reader = r.body.getReader();
    let buf = Buffer.alloc(0);
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf = Buffer.concat([buf, Buffer.from(value)]);
      const h = buf.indexOf('Content-Length: ');
      if (h >= 0) {
        const len = parseInt(buf.slice(h + 16, h + 26).toString(), 10);
        const st = buf.indexOf('\r\n\r\n', h);
        if (st > 0 && buf.length >= st + 4 + len) { ctl.abort(); return buf.slice(st + 4, st + 4 + len); }
      }
    }
    throw new Error('stream ended');
  } finally { clearTimeout(to); }
}

const STICK = { forward: 'up', backward: 'down', left: 'left', right: 'right', forward_left: 'uple', forward_right: 'uprt', backward_left: 'dnle', backward_right: 'dnrt' };

const SKILL_NAMES = ['move', 'turn', 'turn_to', 'go_to', 'find', 'approach', 'look', 'state', 'stop', 'wait', 'snapshot'];
const TOOLS = [
  {
    name: 'execute_plan',
    description: 'FASTEST way to drive: send a whole sequence of closed-loop skills in one call; they run on the car side at 100 Hz with reflexes (obstacle/blocked stop). A failing step cancels the rest and is reported. Skills (args): ' +
      'move(direction forward|backward|left|right|forward_left|forward_right|backward_left|backward_right, distance m | seconds, speed? 1-9) translate without turning; ' +
      'turn(degrees, + = left) ±3°; turn_to(heading deg, absolute, 0 = initial forward, + left); go_to(x, z, heading?) world metres, x = initial forward, z = initial right; ' +
      'find(label, direction?) rotate until the object is in view and face it; approach(label, gap? m) drive up to it; look() objects in view with distance/bearing; state(); stop(); wait(seconds). ' +
      'Example: [{"do":"approach","label":"ball","gap":0.1},{"do":"move","direction":"forward","distance":0.5,"ignoreObstacles":true}]',
    inputSchema: { type: 'object', properties: {
      steps: { type: 'array', minItems: 1, items: { type: 'object', properties: { do: { type: 'string', enum: SKILL_NAMES } }, required: ['do'] } },
    }, required: ['steps'] },
    async run(a) { return [{ type: 'text', text: resultText(await agentPost('/plan', { steps: a.steps, wait: true })) }]; },
  },
  {
    name: 'car_task',
    description: 'Give the car a natural-language task; its own agent (local or cloud LLM configured on the car side, or built-in rules for simple commands like "前进1米", "找球") plans and executes it.',
    inputSchema: { type: 'object', properties: { instruction: { type: 'string' }, profile: { type: 'string', description: 'LLM profile on the car side, e.g. rules, ollama, deepseek, claude' } }, required: ['instruction'] },
    async run(a) { return [{ type: 'text', text: resultText(await agentPost('/run', { instruction: a.instruction, profile: a.profile, wait: true })) }]; },
  },
  {
    name: 'move',
    description: 'Drive the car for a given time (the car has no wheel encoders: distance ~ speed x time; at speed 9 it covers ~1.4 m/s on a smooth floor, less on carpet or when blocked). Mecanum wheels: it can also strafe sideways and diagonally without turning. Returns when the move is finished.',
    inputSchema: { type: 'object', properties: {
      direction: { type: 'string', enum: Object.keys(STICK) },
      seconds: { type: 'number', minimum: 0.1, maximum: 10 },
      speed: { type: 'integer', minimum: 1, maximum: 9, default: 9, description: 'PWM level, duty = speed/9' },
    }, required: ['direction', 'seconds'] },
    async run(a) {
      const dir = STICK[a.direction];
      if (!dir) throw new Error('bad direction');
      const sec = Math.max(0.1, Math.min(10, +a.seconds));
      await espCmd(`stick:left-analog:${dir}:${a.speed || 9}`);
      await sleep(sec * 1000);
      await espCmd('stick:left-analog:stop:0');
      await sleep(300);
      return [{ type: 'text', text: `moved ${a.direction} for ${sec} s at speed ${a.speed || 9}.` + poseText(await simPose()) }];
    },
  },
  {
    name: 'turn',
    description: 'Rotate the car. mode "spin" turns on the spot (roughly 0.25-0.3 s per 90°, short pulses are imprecise because of motor spin-up and timing jitter); "pivot" turns around one side (~190°/s). Check the resulting heading (sim_state) or take a snapshot. Returns when finished.',
    inputSchema: { type: 'object', properties: {
      direction: { type: 'string', enum: ['left', 'right'] },
      seconds: { type: 'number', minimum: 0.05, maximum: 5 },
      mode: { type: 'string', enum: ['spin', 'pivot'], default: 'spin' },
    }, required: ['direction', 'seconds'] },
    async run(a) {
      const spin = (a.mode || 'spin') === 'spin';
      const key = spin ? (a.direction === 'left' ? 'r2' : 'l2') : (a.direction === 'left' ? 'l1' : 'r1');
      const sec = Math.max(0.05, Math.min(5, +a.seconds));
      await espCmd(`button:${key}:down`);
      await sleep(sec * 1000);
      await espCmd(`button:${key}:up`);
      await sleep(300);
      return [{ type: 'text', text: `turned ${a.direction} (${spin ? 'spin' : 'pivot'}) for ${sec} s.` + poseText(await simPose()) }];
    },
  },
  {
    name: 'stop',
    description: 'Stop all motors immediately.',
    inputSchema: { type: 'object', properties: {} },
    async run() { await fetch(ESP + '/stop', { method: 'POST' }); return [{ type: 'text', text: 'stopped.' }]; },
  },
  {
    name: 'snapshot',
    description: 'Take a photo with the car camera (OV2640, 320x240, mounted low at the front looking forward).',
    inputSchema: { type: 'object', properties: {} },
    async run() {
      const jpg = await grabFrame();
      return [{ type: 'image', data: jpg.toString('base64'), mimeType: 'image/jpeg' }];
    },
  },
  {
    name: 'sim_state',
    description: 'SIMULATOR ONLY: ground-truth pose, speed, whether the car is blocked/tilted, current contacts, distance to the obstacle straight ahead.',
    inputSchema: { type: 'object', properties: {} },
    async run() {
      const s = await simGet('/api/state');
      const c = s.car;
      return [{ type: 'text', text: JSON.stringify({
        x: +c.pos[0].toFixed(3), z: +c.pos[2].toFixed(3), headingDeg: +(c.yaw * 180 / Math.PI).toFixed(1),
        speed: +c.speed.toFixed(3), blocked: c.blocked, tilted: c.tilted, contacts: c.contacts,
        frontObstacleM: s.sensors.tofFront === null ? null : +s.sensors.tofFront.toFixed(3), odometerM: +c.odometer.toFixed(2),
      }) }];
    },
  },
  {
    name: 'sim_reset',
    description: 'SIMULATOR ONLY: put the car back (optionally at x, z in metres and heading in degrees) and optionally reset all objects.',
    inputSchema: { type: 'object', properties: { x: { type: 'number' }, z: { type: 'number' }, headingDeg: { type: 'number' }, resetObjects: { type: 'boolean' } } },
    async run(a) {
      await simPost('/api/reset', { x: a.x, z: a.z, yawDeg: a.headingDeg, scene: !!a.resetObjects });
      return [{ type: 'text', text: 'reset.' + poseText(await simPose()) }];
    },
  },
  {
    name: 'sim_detect',
    description: 'SIMULATOR ONLY: run the coco-ssd detector (same model as the car web page) on the current camera image, plus the ground-truth list of labelled objects in the field of view.',
    inputSchema: { type: 'object', properties: { minScore: { type: 'number', default: 0.4 } } },
    async run(a) { return [{ type: 'text', text: JSON.stringify(await simGet('/api/detect?minScore=' + (a.minScore ?? 0.4))) }]; },
  },
];

// ------------------------------------------------------------- JSON-RPC
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
async function handle(m) {
  if (m.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: m.id, result: {
      protocolVersion: m.params?.protocolVersion || '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'rushmog-car', version: '0.1.0' },
      instructions: 'Tools to drive the Rush-MOG mecanum car and look through its camera. Fast path: execute_plan with a whole sequence of skills (closed-loop on the car side), check the report, plan again only if needed. move/turn/stop/snapshot are the low-level open-loop controls. sim_* tools only exist in the simulator.',
    } });
  }
  if (m.method === 'tools/list') {
    return send({ jsonrpc: '2.0', id: m.id, result: { tools: TOOLS.map(({ run, ...t }) => t) } });
  }
  if (m.method === 'tools/call') {
    const t = TOOLS.find(x => x.name === m.params?.name);
    if (!t) return send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown tool' } });
    try {
      const content = await t.run(m.params.arguments || {});
      return send({ jsonrpc: '2.0', id: m.id, result: { content } });
    } catch (e) {
      return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'error: ' + e.message }], isError: true } });
    }
  }
  if (m.method === 'ping') return send({ jsonrpc: '2.0', id: m.id, result: {} });
  if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } });
}
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    handle(m);
  }
});
