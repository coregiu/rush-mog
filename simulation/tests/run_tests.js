#!/usr/bin/env node
// Automated end-to-end tests for the Rush-MOG simulator.
// Everything goes through the same paths a user uses: HTTP to the ESP32
// firmware (/cmd) -> UART -> STM32 firmware -> pins -> physics.
//
//   node tests/run_tests.js            run all tests (starts the simulator if it is not running)
//   node tests/run_tests.js motion     run tests whose name contains "motion"
//   node tests/run_tests.js --soak 30  additionally run a 30 minute soak test
// Results: printed + tests/results.json
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
// same V8 heap cap as start_sim.cmd (keeps hub memory flat under the 1 kHz loop)
const HUB_NODE_FLAGS = ['--max-old-space-size=128', '--max-semi-space-size=4'];
const H = process.env.SIM_URL || 'http://127.0.0.1:8000';
const ESP = process.env.ESP_URL || 'http://127.0.0.1:8001';
const STREAM = process.env.STREAM_URL || 'http://127.0.0.1:8080';
const args = process.argv.slice(2);
const soakIdx = args.indexOf('--soak');
const soakMin = soakIdx >= 0 ? +args[soakIdx + 1] : 0;
const filter = args.filter((a, i) => !a.startsWith('--') && !(soakIdx >= 0 && i === soakIdx + 1))[0] || '';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function get(p) { const r = await fetch(H + p); return r.json(); }
async function post(p, b) {
  const r = await fetch(H + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) });
  return r.json();
}
const cmd = (msg) => post('/api/esp/cmd', { msg });
const state = () => get('/api/state');
async function reset(x, z, yawDeg, scene = 'test_track') {
  const cur = await get('/api/scene');
  if (cur.scene.name !== scene) await post('/api/scene', { name: scene });
  await cmd('button:stop:down');
  await cmd('button:select:down'); // 'J': firmware reset of queue + PWM state
  await sleep(150);
  await post('/api/reset', { x, z, yawDeg, scene: true });
  await sleep(250);
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
const deg = (r) => r * 180 / Math.PI;
function wrap(a) { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; }
// displacement of the car expressed in its start frame (+fwd, +right), yaw change (+ = left/CCW)
function motion(s0, s1) {
  const y = s0.car.yaw;
  const dx = s1.car.pos[0] - s0.car.pos[0], dz = s1.car.pos[2] - s0.car.pos[2];
  return { fwd: dx * Math.cos(y) - dz * Math.sin(y), right: dx * Math.sin(y) + dz * Math.cos(y), dyaw: deg(wrap(s1.car.yaw - s0.car.yaw)) };
}
const fmt = (m) => `fwd ${m.fwd.toFixed(2)} m, right ${m.right.toFixed(2)} m, yaw ${m.dyaw.toFixed(0)}°`;
async function hold(msgDown, msgUp, ms) {
  await cmd(msgDown);
  await sleep(ms);
  const during = await state();
  await cmd(msgUp);
  return during;
}

// ----------------------------------------------------------------- tests
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('health: firmware processes, links, clock, camera renderer', async () => {
  const h = await get('/api/health');
  assert(h.ok, 'links not up: ' + JSON.stringify(h.links));
  for (const p of ['clock', 'stm32', 'esp32', 'camera']) assert(h.procs[p]?.running, `${p} not running`);
  assert(h.clock, '1 ms clock not ticking');
  assert(h.renderer, 'camera renderer not connected');
  const s0 = await state();
  await sleep(600);
  const s = await state();
  assert(s.firmware.stm32.tick > s0.firmware.stm32.tick + 200, `FreeRTOS tick not advancing (${s0.firmware.stm32.tick} -> ${s.firmware.stm32.tick})`);
  assert(s.firmware.stm32.heap > 0, 'no heap report');
  return `STM32 tick ${s.firmware.stm32.tick}, free heap ${s.firmware.stm32.heap} B, link RTT ${h.links.stm32RttUs}/${h.links.esp32RttUs} µs`;
});

test('esp32: original web page, /status, LittleFS + SD card files', async () => {
  const page = await (await fetch(ESP + '/')).text();
  assert(page.includes('RUSH-MOG') || page.includes('rush'), 'index.html not served');
  const st = await fetch(ESP + '/status');
  assert(st.status === 200, '/status ' + st.status);
  const js = await fetch(ESP + '/ps2.js');
  assert(js.status === 200, 'ps2.js ' + js.status);
  const model = await fetch(ESP + '/sdcard/models/coco-ssd/model.json');
  assert(model.status === 200, 'sdcard model.json ' + model.status);
  return `index ${page.length} B, /status ${(await st.text()).slice(0, 60)}`;
});

// expected pins from VEHICLE_STATE_LIST (motor_direct_executor.c), IN1..IN8 -> bit0..7
const PINS = (arr) => arr.reduce((a, v, i) => a | (v << i), 0);
const MOTIONS = [
  { name: 'up (1) forward', down: 'button:up:down', up: 'button:up:up', pins: [1, 0, 1, 0, 1, 0, 1, 0], check: m => m.fwd > 0.6 && Math.abs(m.right) < 0.1 && Math.abs(m.dyaw) < 8 },
  { name: 'down (2) back', down: 'button:down:down', up: 'button:down:up', pins: [0, 1, 0, 1, 0, 1, 0, 1], check: m => m.fwd < -0.6 && Math.abs(m.right) < 0.1 && Math.abs(m.dyaw) < 8 },
  { name: 'left (3) strafe left', down: 'button:left:down', up: 'button:left:up', pins: [0, 1, 1, 0, 1, 0, 0, 1], check: m => m.right < -0.3 && Math.abs(m.fwd) < 0.3 * Math.abs(m.right) && Math.abs(m.dyaw) < 15 },
  { name: 'right (4) strafe right', down: 'button:right:down', up: 'button:right:up', pins: [1, 0, 0, 1, 0, 1, 1, 0], check: m => m.right > 0.3 && Math.abs(m.fwd) < 0.3 * Math.abs(m.right) && Math.abs(m.dyaw) < 15 },
  { name: 'stick up-left (5) diagonal', down: 'stick:left-analog:uple:9', up: 'stick:left-analog:stop:0', pins: [0, 0, 1, 0, 1, 0, 0, 0], check: m => m.fwd > 0.15 && m.right < -0.15 },
  { name: 'stick up-right (6) diagonal', down: 'stick:left-analog:uprt:9', up: 'stick:left-analog:stop:0', pins: [1, 0, 0, 0, 0, 0, 1, 0], check: m => m.fwd > 0.15 && m.right > 0.15 },
  { name: 'stick down-left (7) diagonal', down: 'stick:left-analog:dnle:9', up: 'stick:left-analog:stop:0', pins: [0, 1, 0, 0, 0, 0, 0, 1], check: m => m.fwd < -0.15 && m.right < -0.15 },
  { name: 'stick down-right (8) diagonal', down: 'stick:left-analog:dnrt:9', up: 'stick:left-analog:stop:0', pins: [0, 0, 0, 1, 0, 1, 0, 0], check: m => m.fwd < -0.15 && m.right > 0.15 },
  // turns are fast (a full-speed spin is ~1 rev/s), so they are held only 300 ms
  { name: 'L1 (9) left turn', down: 'button:l1:down', up: 'button:l1:up', ms: 300, pins: [0, 0, 0, 0, 1, 0, 1, 0], check: m => m.dyaw > 30 && m.dyaw < 170 },
  { name: 'R1 (A) right turn', down: 'button:r1:down', up: 'button:r1:up', ms: 300, pins: [1, 0, 1, 0, 0, 0, 0, 0], check: m => m.dyaw < -30 && m.dyaw > -170 },
  { name: 'L2 (B) spin clockwise', down: 'button:l2:down', up: 'button:l2:up', ms: 300, pins: [1, 0, 1, 0, 0, 1, 0, 1], check: m => m.dyaw < -40 && m.dyaw > -170 && Math.hypot(m.fwd, m.right) < 0.1 },
  { name: 'R2 (C) spin counter-clockwise', down: 'button:r2:down', up: 'button:r2:up', ms: 300, pins: [0, 1, 0, 1, 1, 0, 1, 0], check: m => m.dyaw > 40 && m.dyaw < 170 && Math.hypot(m.fwd, m.right) < 0.1 },
];
for (const mv of MOTIONS) {
  test(`motion: ${mv.name}`, async () => {
    await reset(0, 0, 0);
    const s0 = await state();
    const during = await hold(mv.down, mv.up, mv.ms || 1000);
    assert(during.io.inBits === PINS(mv.pins), `pins ${during.io.inBits.toString(2).padStart(8, '0')} != expected ${PINS(mv.pins).toString(2).padStart(8, '0')} (IN8..IN1)`);
    await sleep(500);
    const s1 = await state();
    const m = motion(s0, s1);
    assert(mv.check(m), 'unexpected motion: ' + fmt(m));
    assert(s1.car.speed < 0.05 && Math.abs(s1.car.yawRate) < 0.1, `car still moving 0.5 s after release (speed ${s1.car.speed.toFixed(2)})`);
    assert(s1.io.inBits === 0, 'pins not cleared after release');
    return fmt(m);
  });
}

test('speed: stick step 3/6/9 -> PWM step/9 and increasing speed', async () => {
  const out = [];
  let lastV = 0;
  for (const step of [3, 6, 9]) {
    await reset(-3, 0, 0);
    await cmd(`stick:left-analog:up:${step}`);
    await sleep(1500);
    const s = await state();
    await cmd('stick:left-analog:stop:0');
    const want = step === 9 ? 1 : step / 9;
    assert(Math.abs(s.io.dutyLeft - want) < 0.02 && Math.abs(s.io.dutyRight - want) < 0.02, `step ${step}: duty ${s.io.dutyLeft.toFixed(3)} != ${want.toFixed(3)}`);
    const v = s.car.velCar.forward;
    assert(v > lastV + 0.1, `step ${step}: speed ${v.toFixed(2)} not above previous ${lastV.toFixed(2)}`);
    lastV = v;
    out.push(`${step}: ${(s.io.dutyLeft * 100).toFixed(0)}% ${v.toFixed(2)} m/s`);
  }
  return out.join(', ');
});

test('speed: triangle (E) faster / cross (F) slower', async () => {
  await reset(-3, 0, 0);
  await cmd('stick:left-analog:up:5');
  await sleep(400);
  const a = (await state()).io.dutyLeft;
  await cmd('button:triangle:down'); await sleep(300); await cmd('button:triangle:up'); await sleep(400);
  const b = (await state()).io.dutyLeft;
  await cmd('button:cross:down'); await sleep(300); await cmd('button:cross:up'); await sleep(400);
  const c = (await state()).io.dutyLeft;
  await cmd('stick:left-analog:stop:0');
  assert(Math.abs(a - 5 / 9) < 0.02, `stick 5 duty ${a}`);
  assert(Math.abs(b - 6 / 9) < 0.02, `after E duty ${b}`);
  assert(Math.abs(c - 5 / 9) < 0.02, `after F duty ${c}`);
  return `duty ${(a * 100).toFixed(1)}% -> E ${(b * 100).toFixed(1)}% -> F ${(c * 100).toFixed(1)}% (kept by keepalive)`;
});

test('trim: square (G) slows left side -> curves left; release (I) restores', async () => {
  await reset(-3, 0, 0);
  const s0 = await state();
  await cmd('button:up:down');
  await sleep(200);
  await cmd('button:square:down');
  await sleep(1500);
  const s = await state();
  await cmd('button:square:up');
  await sleep(300);
  const r = await state();
  await cmd('button:up:up');
  await sleep(500);
  const m = motion(s0, await state());
  assert(s.io.dutyLeft < s.io.dutyRight - 0.05, `left duty ${s.io.dutyLeft} not below right ${s.io.dutyRight}`);
  assert(m.dyaw > 2, 'car did not curve left: ' + fmt(m));
  assert(Math.abs(r.io.dutyLeft - r.io.dutyRight) < 0.01, 'duty not restored after release');
  return `L ${(s.io.dutyLeft * 100).toFixed(1)}% / R ${(s.io.dutyRight * 100).toFixed(1)}%, ${fmt(m)}`;
});

test('esp32 /stop endpoint stops a moving car', async () => {
  await reset(-3, 0, 0);
  await cmd('button:up:down');
  await sleep(600);
  await post('/api/esp/stop');
  await sleep(500);
  const s = await state();
  assert(s.car.speed < 0.05 && s.io.inBits === 0, `still moving: speed ${s.car.speed}`);
  await sleep(600); // keepalive must not restart it
  const s2 = await state();
  assert(s2.io.inBits === 0, 'keepalive restarted motion after /stop');
  return 'stopped, keepalive cleared';
});

test('collision: driving into a wall -> car stops, wheels spin, "blocked" flag', async () => {
  await reset(1.2, 0, 0); // block_wall face at x = 1.95
  await cmd('button:up:down');
  await sleep(2500);
  const s = await state();
  await cmd('button:up:up');
  const front = s.car.pos[0] + 0.15;
  assert(front < 1.97, `car went through the wall: front at x=${front.toFixed(3)}`);
  assert(s.car.blocked, 'blocked flag not set while pushing the wall');
  assert(s.car.contacts.includes('block_wall'), 'no contact with block_wall: ' + s.car.contacts.join(','));
  const spinning = s.car.wheels.filter(w => Math.abs(w.surfaceSpeed) > 0.1).length;
  assert(spinning >= 2, 'wheels not turning against the wall');
  return `front x=${front.toFixed(3)} m, speed ${s.car.speed.toFixed(3)} m/s, wheel surface ${s.car.wheels.map(w => w.surfaceSpeed.toFixed(2)).join('/')} m/s`;
});

test('collision: light box gets pushed, heavy crate does not move', async () => {
  // box_light at (0, 2.0): car at (0, 1.0) facing +z (yaw -90)
  await reset(0, 1.0, -90);
  let s = await state();
  const b0 = s.objects.box_light.pos;
  await hold('button:up:down', 'button:up:up', 1500);
  await sleep(600);
  s = await state();
  const b1 = s.objects.box_light.pos;
  const pushed = Math.hypot(b1[0] - b0[0], b1[2] - b0[2]);
  assert(pushed > 0.3, `light box moved only ${pushed.toFixed(3)} m`);
  // box_heavy (18 kg) at (0, -2.0): car at (0, -1.0) facing -z (yaw +90)
  await reset(0, -1.0, 90);
  s = await state();
  const h0 = s.objects.box_heavy.pos;
  const during = await hold('button:up:down', 'button:up:up', 2000);
  await sleep(300);
  s = await state();
  const h1 = s.objects.box_heavy.pos;
  const moved = Math.hypot(h1[0] - h0[0], h1[2] - h0[2]);
  assert(moved < 0.05, `heavy crate moved ${moved.toFixed(3)} m`);
  assert(during.car.blocked, 'blocked flag not set against the crate');
  return `light box pushed ${pushed.toFixed(2)} m; heavy crate moved ${(moved * 1000).toFixed(0)} mm, car blocked`;
});

test('latency: button -> STM32 pins < 20 ms (p95)', async () => {
  await reset(-3, 0, 0);
  for (let i = 0; i < 10; i++) { await cmd('button:up:down'); await sleep(120); await cmd('button:up:up'); await sleep(120); }
  const m = await get('/api/metrics');
  assert(m.uartToGpioMs && m.uartToGpioMs.p95 < 20, 'UART->GPIO ' + JSON.stringify(m.uartToGpioMs));
  assert(m.cmdToGpioMs && m.cmdToGpioMs.p95 < 30, 'HTTP->GPIO ' + JSON.stringify(m.cmdToGpioMs));
  return `UART->pins p50 ${m.uartToGpioMs.p50} / p95 ${m.uartToGpioMs.p95} ms; HTTP->pins p50 ${m.cmdToGpioMs.p50} / p95 ${m.cmdToGpioMs.p95} ms; physics step ${m.physStepUs} µs`;
});

function jpegSize(buf) {
  for (let i = 2; i < buf.length - 9;) {
    if (buf[i] !== 0xFF) { i++; continue; }
    const mk = buf[i + 1];
    if (mk >= 0xC0 && mk <= 0xC2) return [buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5)];
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
}
async function readStream(ms) {
  const ctl = new AbortController();
  const r = await fetch(STREAM + '/stream', { signal: ctl.signal });
  const reader = r.body.getReader();
  const chunks = [];
  const t0 = Date.now();
  try {
    while (Date.now() - t0 < ms) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
  } finally { ctl.abort(); }
  const all = Buffer.concat(chunks);
  const frames = [];
  let i = 0;
  while ((i = all.indexOf('Content-Length: ', i)) >= 0) {
    const len = parseInt(all.slice(i + 16, i + 26).toString(), 10);
    const st = all.indexOf('\r\n\r\n', i) + 4;
    if (st + len <= all.length) frames.push(all.slice(st, st + len));
    i = st;
  }
  return frames;
}

test('camera: ESP32 MJPEG stream carries rendered frames (QVGA, >=15 fps, changes when moving)', async () => {
  await reset(-2, 0, 0);
  const frames = await readStream(3000);
  assert(frames.length >= 45, `only ${frames.length} frames in 3 s`);
  const size = jpegSize(frames[frames.length - 1]);
  assert(size && size[0] === 320 && size[1] === 240, 'frame size ' + size);
  const a = await (await fetch(H + '/api/camera.jpg')).arrayBuffer();
  await hold('button:l1:down', 'button:l1:up', 800);
  await sleep(300);
  const b = await (await fetch(H + '/api/camera.jpg')).arrayBuffer();
  assert(Buffer.compare(Buffer.from(a), Buffer.from(b)) !== 0, 'camera image did not change after turning');
  const m = await get('/api/metrics');
  return `${(frames.length / 3).toFixed(1)} fps over HTTP, ${size[0]}x${size[1]}, ~${Math.round(frames[0].length / 1024)} KB/frame, render ${m.camRenderFps} fps, pose->fb_get latency p50 ${m.camFrameLatencyMs?.p50} ms`;
});

test('camera: frozen-camera fault -> fb_get times out like the real driver', async () => {
  await post('/api/fault', { cameraFrozen: true });
  try {
    const frames = await readStream(5500);
    assert(frames.length <= 3, `stream kept delivering ${frames.length} frames while frozen`);
  } finally { await post('/api/fault', { cameraFrozen: false }); }
  await sleep(500);
  const frames = await readStream(1500);
  assert(frames.length >= 15, 'stream did not recover: ' + frames.length);
  return 'stream stalls while frozen, recovers after';
});

test('vision: coco-ssd (model from the SD card) finds the chair in the camera image', async () => {
  // chair1 at (0.6, -0.55); look at it from 1.6 m away
  await reset(-1.0, -0.55, 0, 'living_room');
  const d = await get('/api/detect?minScore=0.35');
  assert(!d.error, d.error);
  const gt = d.groundTruth.find(g => g.id === 'chair1');
  assert(gt, 'chair1 not in view (ground truth)');
  const hit = d.detections.find(x => x.class === 'chair');
  assert(hit, 'no chair detected: ' + JSON.stringify(d.detections));
  return `chair ${Math.round(hit.score * 100)}% at [${hit.bbox}], ground truth bbox [${gt.bbox}], ${d.ms} ms`;
});

test('audio: motion command plays JQ6500 track 1 (firmware behaviour)', async () => {
  await reset(-3, 0, 0);
  const before = (await state()).audio.frames;
  await hold('button:up:down', 'button:up:up', 300);
  await sleep(300);
  const a = (await state()).audio;
  assert(a.frames > before, 'no JQ6500 frame after a motion command');
  assert(a.track === 1, 'track ' + a.track);
  return `JQ6500 frames +${a.frames - before}, track ${a.track}, volume ${a.volume}`;
});

test('fault: one lost "\\n" on the UART merges "1"+"1" into "11" -> 11 % speed (firmware has no resync)', async () => {
  await reset(-3, 0, 0);
  await post('/api/fault', { uartDropNextNewline: true });
  await cmd('button:up:down');
  await sleep(900); // keepalive resends "1\n" every 200 ms
  const s = await state();
  await cmd('button:up:up');
  await post('/api/fault', { uartDropNextNewline: false });
  await sleep(300);
  assert(Math.abs(s.io.dutyLeft - 1 / 9) < 0.02, `expected duty 11.1 %, got ${(s.io.dutyLeft * 100).toFixed(1)} %`);
  return `duty after the lost byte: ${(s.io.dutyLeft * 100).toFixed(1)} % (should be 100 %) - reproduces the bug`;
});

test('record / replay: same UART input reproduces the trajectory', async () => {
  await reset(-2.5, 0, 0);
  await post('/api/record/start', { note: 'test' });
  await hold('button:up:down', 'button:up:up', 800);
  await sleep(200);
  await hold('button:l1:down', 'button:l1:up', 600);
  await sleep(200);
  await hold('button:right:down', 'button:right:up', 500);
  await sleep(600);
  const rec = await post('/api/record/stop');
  assert(rec.id, 'no recording id');
  const r = await post('/api/replay', { id: rec.id });
  assert(r.ok, 'replay did not start');
  for (let i = 0; i < 60; i++) { await sleep(250); const g = await get('/api/replay'); if (!g.running && g.last) break; }
  const g = await get('/api/replay');
  assert(g.last, 'no replay result');
  assert(g.last.maxPositionErrorM < 0.05, `trajectory deviation ${g.last.maxPositionErrorM} m`);
  return `${rec.uartCount} UART writes, ${rec.duration.toFixed(1)} s, max deviation ${(g.last.maxPositionErrorM * 100).toFixed(1)} cm`;
});

test('ui: viewer page + clicking the original page "up" button inside it drives the car', async () => {
  let puppeteer;
  try { puppeteer = require(path.join(ROOT, 'hub', 'node_modules', 'puppeteer-core')); } catch { return 'SKIP (puppeteer-core not installed)'; }
  const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  if (!fs.existsSync(edge)) return 'SKIP (Edge not found)';
  await reset(-2.5, 0, 0);
  const b = await puppeteer.launch({ executablePath: edge, headless: 'new', args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-first-run'] });
  try {
    const p = await b.newPage();
    await p.setViewport({ width: 1400, height: 860 });
    const errors = [];
    p.on('pageerror', e => errors.push(e.message));
    await p.goto(H + '/', { waitUntil: 'load' });
    await p.waitForFunction(() => document.querySelector('#car')?.textContent.includes('位置'), { timeout: 10000 });
    const frame = await (await p.$('#ps2')).contentFrame();
    await frame.waitForSelector('#up', { timeout: 10000 }).catch(() => {});
    const up = await frame.$('#up') || await frame.$('[data-key="up"]');
    assert(up, 'up button not found in the PS2 page');
    const s0 = await state();
    const box = await up.boundingBox();
    await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await p.mouse.down();
    await sleep(1000);
    await p.mouse.up();
    await sleep(600);
    const m = motion(s0, await state());
    assert(m.fwd > 0.5, 'car did not drive forward from the UI click: ' + fmt(m));
    const hud = await p.$eval('#car', e => e.textContent);
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    return `${fmt(m)}; HUD shows "${hud.slice(0, 40)}…"`;
  } finally { await b.close(); }
});

// ------------------------------------------------------------- agent loop
// Local closed-loop skills + LLM orchestration (agent/), driven through /api/agent exactly as the
// page does.  The LLM tests use tests/mock_llm.js (OpenAI-compatible, scripted, 300 ms to first
// token, 25 ms per token) so they need no key and are deterministic.
const agentRun = (instruction, profile) => post('/api/agent/run', { instruction, profile, wait: true });
const agentSkill = (name, a) => post('/api/agent/skill', { name, args: a });
const pose = async () => { const o = await get('/api/odom'); return o; };
const yawErr = (a, b) => { let d = ((a - b) % 360 + 540) % 360 - 180; return Math.abs(d); };

test('agent: closed-loop turn / move / go_to accuracy', async () => {
  await reset(0, 0, 0);
  await post('/api/agent/profile', { name: 'rules' });
  const out = [];
  for (const deg of [90, -135, 180, 30]) {
    const p0 = await pose();
    const r = await agentSkill('turn', { degrees: deg });
    const p1 = await pose();
    const e = yawErr(p1.yaw, p0.yaw + deg);
    assert(r.ok && e <= 4, `turn ${deg}: error ${e.toFixed(1)}° (${r.text})`);
    out.push(`turn ${deg}° err ${e.toFixed(1)}° ${r.ms} ms`);
  }
  await agentSkill('turn_to', { heading: 0 });
  for (const [dir, d] of [['forward', 1], ['left', 0.5], ['backward', 0.6]]) {
    const r = await agentSkill('move', { direction: dir, distance: d });
    assert(r.ok && Math.abs(r.data.moved - d) <= 0.06, `move ${dir} ${d}: ${r.text}`);
    out.push(`${dir} ${d} m -> ${r.data.moved} m ${r.ms} ms`);
  }
  const r = await agentSkill('go_to', { x: 1.2, z: 0.8, heading: -90 });
  const p = await pose();
  const e = Math.hypot(p.x - 1.2, p.z - 0.8);
  assert(r.ok && e <= 0.12 && yawErr(p.yaw, -90) <= 5, `go_to: ${r.text}`);
  out.push(`go_to err ${e.toFixed(2)} m ${r.ms} ms`);
  return out.join('; ');
});

test('agent: rule fast path "前进1米然后左转90度" starts moving without an LLM', async () => {
  await reset(0, 0, 0);
  const p0 = await pose();
  const r = await agentRun('前进1米然后左转90度', 'rules');
  const p1 = await pose();
  assert(r.ok && r.stats.llmCalls === 0, JSON.stringify(r));
  assert(r.stats.firstActionMs < 30, `first action after ${r.stats.firstActionMs} ms`);
  // the turn is relative to the heading after the drive (motors differ by ±3%, so the drive drifts a few degrees)
  const turnErr = Math.abs(+((r.steps[1].text.match(/error (-?[\d.]+)/) || [])[1]));
  assert(Math.abs(p1.x - p0.x - 1) < 0.08 && turnErr <= 4 && yawErr(p1.yaw, 90) < 12, `ended at x=${p1.x.toFixed(2)} yaw=${p1.yaw.toFixed(0)}, turn: ${r.steps[1].text}`);
  return `first action ${r.stats.firstActionMs} ms, total ${r.stats.totalMs} ms, x +${(p1.x - p0.x).toFixed(2)} m, heading ${p1.yaw.toFixed(0)}°`;
});

test('agent: find + approach the ball (living room), reflex keeps the gap', async () => {
  await reset(-2.2, 0, 0, 'living_room');
  await post('/api/reset', { x: -2.2, z: 0, yawDeg: 120, scene: true }); // ball starts out of view
  await sleep(300);
  const r = await agentRun('去球那里', 'rules');
  const s = await state();
  const ball = s.objects.ball.pos, c = s.car.pos;
  const d = Math.hypot(ball[0] - c[0], ball[2] - c[2]);
  assert(r.ok, JSON.stringify(r.steps));
  assert(d < 0.6 && s.sensors.tofFront != null && s.sensors.tofFront > 0.05, `car-ball centre distance ${d.toFixed(2)} m, tof ${s.sensors.tofFront}`);
  return `${(r.stats.totalMs / 1000).toFixed(2)} s, car-ball centre ${d.toFixed(2)} m, front gap ${s.sensors.tofFront.toFixed(2)} m`;
});

test('vision: detector + monocular ranging scored against ground truth (simcam, yolox)', async () => {
  // ground truth is used here only to score what the car's perception reports
  const { evaluate } = require('./vision_eval');
  const sc = await evaluate({ backend: 'simcam', n: 30, log: () => {} });
  assert(sc.recall >= 0.5 && sc.precision >= 0.85, `simcam recall ${sc.recall} precision ${sc.precision}`);
  assert(sc.rangeRelErrP50 <= 0.18 && sc.bearingErrP50 <= 3, `simcam range p50 ${sc.rangeRelErrP50}, bearing p50 ${sc.bearingErrP50}°`);
  const modelOk = fs.existsSync(require('../agent/vision/detector').Detector.defaultModel());
  if (!modelOk) return `SKIP yolox part (no model: node agent/vision/get_model.js); simcam: recall ${sc.recall} precision ${sc.precision} range p50 ${(sc.rangeRelErrP50 * 100).toFixed(0)}%`;
  const yx = await evaluate({ backend: 'yolox', n: 20, log: () => {} });
  const chair = yx.classes.find(c => c.label === 'chair');
  assert(chair && chair.tp > 0, 'YOLOX found no chair in 20 frames');
  assert(yx.rangeRelErrP50 <= 0.2, `yolox range p50 ${yx.rangeRelErrP50}`);
  return `simcam: recall ${sc.recall} precision ${sc.precision} range p50 ${(sc.rangeRelErrP50 * 100).toFixed(0)}% bearing ${sc.bearingErrP50}°; ` +
    `${yx.model}: recall ${yx.recall} precision ${yx.precision} range p50 ${(yx.rangeRelErrP50 * 100).toFixed(0)}% ${yx.inferMsP50} ms/frame (rendered objects are toy-like: low recall)`;
});

test('agent: YOLOX on the camera stream finds and faces the chair', async () => {
  if (!fs.existsSync(require('../agent/vision/detector').Detector.defaultModel())) return 'SKIP no detector model (node agent/vision/get_model.js)';
  await reset(-2.2, 0, -70, 'living_room');
  await post('/api/agent/perception', { backend: 'yolox' });
  try {
    const r = await agentRun('找椅子', 'rules');
    assert(r.ok, JSON.stringify(r.steps));
    const gt = (await get('/api/detect?model=none')).groundTruth.filter(o => o.label === 'chair' && o.visible > 0.3);
    const facing = gt.find(o => Math.abs(o.bearingDeg) < 10);
    assert(facing, `not facing a chair: ${JSON.stringify(gt.map(o => [o.id, o.bearingDeg]))}; ${r.steps[0].text}`);
    return `${r.steps[0].text}; truth: ${facing.id} at ${facing.distance} m, bearing ${facing.bearingDeg}°`;
  } finally { await post('/api/agent/perception', { backend: 'simcam' }); }
});

async function withMockLLM(fn) {
  const mock = await require('./mock_llm').start(18555, 300, 25);
  try {
    await post('/api/agent/profile', { name: 'mock', define: { provider: 'openai', title: 'mock (tests)', baseUrl: 'http://127.0.0.1:18555/v1', model: 'mock' } });
    return await fn(mock);
  } finally { mock.close(); await post('/api/agent/profile', { name: 'rules' }); }
}

test('agent: LLM plan is executed while it is still streaming', async () => withMockLLM(async () => {
  await reset(0, 0, 0);
  const r = await agentRun('走一个边长半米的正方形');
  assert(r.ok && r.stats.llmCalls === 1 && r.steps.length === 8, JSON.stringify(r).slice(0, 400));
  const llmMs = r.stats.llmMs[0];
  assert(r.stats.firstActionMs < llmMs - 1000, `first action ${r.stats.firstActionMs} ms vs model finished after ${llmMs} ms: no streaming overlap`);
  const p = await pose();
  assert(Math.hypot(p.x, p.z) < 0.15, `square did not close: ended ${p.x.toFixed(2)}, ${p.z.toFixed(2)}`);
  return `first action ${r.stats.firstActionMs} ms (TTFT ${r.stats.ttftMs[0]} ms), model done ${llmMs} ms, task ${r.stats.totalMs} ms, closure error ${Math.hypot(p.x, p.z).toFixed(2)} m`;
}));

test('agent: reflex stop cancels the plan and the LLM replans', async () => withMockLLM(async () => {
  await reset(0, 0, 0);
  const r = await agentRun('向前冲到墙');
  assert(r.ok && r.stats.llmCalls === 2, JSON.stringify(r).slice(0, 500));
  assert(!r.steps[0].ok && /REFLEX/.test(r.steps[0].text) && r.steps[1].name === 'move' && r.steps[1].ok, JSON.stringify(r.steps));
  const s = await state();
  assert(s.car.contacts.length === 0, 'car is touching ' + s.car.contacts.join(','));
  return `${r.steps.map(x => `${x.name}:${x.ok ? 'ok' : 'stop'}`).join(' → ')}, ${r.stats.totalMs} ms: ${r.summary}`;
}));

test('agent: claude-cli provider (Claude Code CLI, subscription) speaks stream-json and its plan runs', async () => {
  // a stand-in CLI checks the flags (own system prompt, no tools / settings / MCP) and streams a plan
  await post('/api/agent/profile', { name: 'cli-test', define: { provider: 'claude-cli', title: 'fake claude (tests)', bin: process.execPath, binArgs: [path.join(__dirname, 'fake_claude.js')] } });
  try {
    await reset(0, 0, 0);
    const r = await agentRun('前后各走一段，看看能不能回到原处');
    assert(r.ok && r.stats.llmCalls === 2 && r.steps.length === 2 && r.steps.every(s => s.ok), JSON.stringify(r).slice(0, 500));
    const p = await pose();
    assert(Math.hypot(p.x, p.z) < 0.08, `ended ${p.x.toFixed(2)}, ${p.z.toFixed(2)}`);
    return `2 CLI calls (TTFT ${r.stats.ttftMs.join(' / ')} ms, ${r.stats.llmMs.join(' / ')} ms incl. process start), ${r.steps.map(s => s.name).join(' → ')}: ${r.summary}`;
  } finally { await post('/api/agent/profile', { name: 'rules' }); }
});

test('agent: stop aborts a running task within 100 ms and cuts the motors', async () => {
  await reset(0, 0, 0);
  const job = agentRun('前进3米', 'rules');
  await sleep(600);
  const t0 = Date.now();
  await post('/api/agent/stop');
  const r = await job;
  const abortMs = Date.now() - t0;
  const s1 = await state();
  await sleep(500); // motors are off; the car coasts ~0.25 m from full speed
  const s = await state();
  assert(!r.ok && abortMs < 100, `abort took ${abortMs} ms; ${JSON.stringify(r).slice(0, 200)}`);
  assert(s1.car.wheels.every(w => w.mode !== 'fwd' && w.mode !== 'rev'), 'motors still driven after stop: ' + s1.car.wheels.map(w => w.mode).join(','));
  assert(s.car.speed < 0.05, `still moving ${s.car.speed.toFixed(2)} m/s 0.5 s after stop`);
  return `aborted in ${abortMs} ms, motors off, at rest after 0.5 s (${s.car.speed.toFixed(3)} m/s)`;
});

// ------------------------------------------------- outdoor park (Sculta assets, height-field terrain)
async function driveFor(ms, msg = 'stick:left-analog:up:9') {
  await cmd(msg); await sleep(ms); await cmd('stick:left-analog:stop:0'); await sleep(400);
  return state();
}
const flat = (a, b) => Math.hypot(b.car.pos[0] - a.car.pos[0], b.car.pos[2] - a.car.pos[2]);

test('outdoor: Sculta park loads (terrain + assets), physics stays in budget, the camera sees it', async () => {
  await reset(-2, 1, 0, 'outdoor_park');
  const sc = (await get('/api/scene')).scene;
  const assets = sc.objects.filter(o => o.asset).length;
  assert(sc.terrain && sc.terrain.heights.length === (sc.terrain.n + 1) ** 2 && assets > 300, `scene: terrain ${!!sc.terrain}, ${assets} asset objects`);
  await sleep(2500);
  const m = await get('/api/metrics');
  assert(m.clockOk && m.physStepUs < 950, `physics step ${m.physStepUs} us, clock ok ${m.clockOk}`);
  const cap = await get('/api/capture');
  const seen = (cap.groundTruth || []).map(g => g.label);
  assert(seen.includes('stop sign') && seen.includes('sports ball'), 'camera ground truth from the plaza: ' + seen.join(', '));
  const s = await state();
  assert(s.car.ground && s.car.ground.every(g => g === 'gravel'), 'ground under the wheels: ' + s.car.ground);
  return `${sc.objects.length} objects (${assets} Sculta), terrain ${sc.terrain.n + 1}² samples; physics step ${m.physStepUs} µs; camera sees ${seen.join(', ')}`;
});

test('outdoor: terrain physics - grip by ground, hill climb, steep mound, ditch, a stopped car creeps on a slope', async () => {
  const out = [];
  // same 2 s full-speed run on the gravel plaza and across the sand pit
  await reset(-2, 1, 0, 'outdoor_park');
  let a = await state(), b = await driveFor(2000);
  const gravel = flat(a, b);
  await reset(-15.8, -14, 0, 'outdoor_park');
  a = await state(); b = await driveFor(2000);
  const sand = flat(a, b);
  assert(sand < gravel * 0.94, `sand ${sand.toFixed(2)} m vs gravel ${gravel.toFixed(2)} m in 2 s`);
  out.push(`2 s run: gravel ${gravel.toFixed(2)} m, sand ${sand.toFixed(2)} m`);
  // the hill (~12 deg): climbs
  await reset(22, -8, 90, 'outdoor_park');
  a = await state(); b = await driveFor(7000);
  const climb = b.car.pos[1] - a.car.pos[1];
  assert(climb > 1.0, `hill: climbed only ${climb.toFixed(2)} m`);
  out.push(`hill +${climb.toFixed(2)} m in 7 s`);
  // the mound (~25-30 deg): does not get over it
  await reset(-21, 25, 90, 'outdoor_park');
  a = await state(); b = await driveFor(5000);
  assert(b.car.pos[2] > 17 || b.car.pos[1] - a.car.pos[1] < 1.0, `mound: got to z=${b.car.pos[2].toFixed(1)}, +${(b.car.pos[1] - a.car.pos[1]).toFixed(2)} m`);
  out.push(`mound: +${(b.car.pos[1] - a.car.pos[1]).toFixed(2)} m, deflected to x=${b.car.pos[0].toFixed(1)}`);
  // the ditch away from the bridge: the car drops in and does not get out on the far side
  const L = (await get('/api/scene')).scene.landmarks;
  await reset(9, 8, 0, 'outdoor_park');
  b = await driveFor(4000);
  assert(b.car.pos[0] < L.bridge[0] + 2.5, `ditch: the car got across to x=${b.car.pos[0].toFixed(1)}`);
  out.push(`ditch: stuck at x=${b.car.pos[0].toFixed(1)} on ${b.car.ground.filter(Boolean).join('/')}`);
  // stopped on a 12 deg slope: "stop" only shorts the motors through the L298N (no holding torque),
  // the car creeps downhill
  await reset(22, -12.5, 90, 'outdoor_park');
  a = await state(); await sleep(3000); b = await state();
  const roll = flat(a, b);
  assert(roll > 0.1, `stopped on the slope: moved ${roll.toFixed(2)} m`);
  out.push(`stopped on the slope: crept ${roll.toFixed(2)} m in 3 s`);
  // driving into a fence post: the contact names the object (fixed objects share one collider)
  // (from close by: over a longer run the spread of the motors can steer the car past the post)
  await reset(-3, -8.9, 90, 'outdoor_park');
  await cmd('stick:left-analog:up:5'); await sleep(2000);
  b = await state(); await cmd('stick:left-analog:stop:0');
  assert(b.car.contacts.includes('fence1') || b.car.blocked, `fence post: contacts ${b.car.contacts}, blocked ${b.car.blocked}`);
  out.push(`fence post: contacts ${b.car.contacts.join(',')}${b.car.blocked ? ', blocked' : ''}`);
  return out.join('; ');
});

test('outdoor: agent holds its heading across the footbridge, finds the stop sign and stops in front of it', async () => {
  try {
    await reset(8, 0, 0, 'outdoor_park');
    await post('/api/agent/profile', { name: 'rules' });
    const L = (await get('/api/scene')).scene.landmarks;
    const r = await agentSkill('move', { direction: 'forward', distance: 8 });
    const s = await state();
    const across = s.car.pos[0] > L.bridge[0] + 2.2 && s.car.pos[1] > -0.15;
    assert(across, `bridge: ${r.text}; car at x=${s.car.pos[0].toFixed(2)} y=${s.car.pos[1].toFixed(2)} z=${s.car.pos[2].toFixed(2)} (bridge at x=${L.bridge[0].toFixed(1)})`);
    await reset(0, 0, 180, 'outdoor_park');
    const f = await agentSkill('find', { label: 'stop sign' });
    assert(f.ok, 'find stop sign: ' + f.text);
    // the plate (1.85 m up) leaves the 16 cm camera's view ~5 m out: approach must finish on the
    // tracked position and stop in front of the sign, not drive on past it (towards the ditch)
    const sign = (await get('/api/scene')).scene.objects.find(o => o.label === 'stop sign');
    const ends = [];
    for (const [x, z, yaw] of [[0, 0, 0], [1, 3, -20]]) {
      await reset(x, z, yaw, 'outdoor_park');
      const a = await agentSkill('approach', { label: 'stop sign', gap: 1 });
      const c = (await state()).car.pos, d = Math.hypot(c[0] - sign.pos[0], c[2] - sign.pos[2]);
      assert(d > 0.3 && d < 2.6 && c[0] < sign.pos[0], `approach from (${x}, ${z}): ${a.text.slice(0, 120)}; car ${d.toFixed(2)} m from the sign at x=${c[0].toFixed(2)}`);
      ends.push(d.toFixed(2));
    }
    return `bridge: ${r.text.slice(0, 70)}… ended x=${s.car.pos[0].toFixed(2)} z=${s.car.pos[2].toFixed(2)}; ${f.text.slice(0, 60)}…; approach (gap 1 m) stopped ${ends.join(' / ')} m from the sign`;
  } finally { await post('/api/scene', { name: 'test_track' }); }
});

// ------------------------------------------------- sim-to-real: randomization, faults, logs, calibration
// Everything here prepares for the real car without one: the agent must hold up on cars that
// differ from the simulator's nominal one (domain randomization), on a bad link / sensors
// (fault injection), and the tools that will bring real data back (drive logs, calibration,
// detector fine-tuning) are checked end to end against the simulator's ground truth.
const fault = (f) => post('/api/fault', f);
const clearAll = async () => { await fault({ clear: true }); await post('/api/randomize', { reset: true }); };

// ------------------------------------------------------- realistic maps
const REAL = ['apartment', 'office', 'warehouse', 'supermarket', 'city_block'];
test('maps: layout check (nothing inside anything else, start and views free, every room reachable), also after random layouts', async () => {
  const { check } = require('./check_scenes'), { getScene } = require('../hub/lib/scenes'), { randomLayout } = require('../hub/lib/randomize');
  const out = [];
  for (const name of REAL) {
    const s = getScene(name), r = check(s);
    assert(!r.err.length, `${name}: ${r.err.join('; ')}`);
    const d = randomLayout(s, 5, { keepClear: [{ x: s.car.start[0], z: s.car.start[1], r: 0.35 }] }), e = check({ ...d, views: [] }).err;
    assert(!e.length && JSON.stringify(d.objects) !== JSON.stringify(s.objects), `${name}, layout 5: ${e.join('; ') || 'nothing moved'}`);
    out.push(`${name} ${s.objects.length} objects, ${r.area} m² drivable`);
  }
  return out.join('; ');
});

for (const name of REAL) test(`maps: ${name} loads, physics in budget, camera >= 15 fps, labelled things in view`, async () => {
  const { getScene } = require('../hub/lib/scenes'), sc = getScene(name), [x, z, yaw] = sc.car.start;
  await reset(x, z, deg(yaw), name);
  const seen = new Set();
  for (const [vx, vz, vy] of [sc.car.start, ...sc.views]) {
    await post('/api/reset', { x: vx, z: vz, yawDeg: deg(vy) }); await sleep(200);
    for (const g of (await get('/api/capture')).groundTruth || []) if (g.visible > 0.3) seen.add(g.label);
  }
  await post('/api/reset', { x, z, yawDeg: deg(yaw) });
  const t0 = Date.now(); let m;
  while (Date.now() - t0 < 3500) { await (await fetch(H + '/api/camera.jpg')).arrayBuffer(); m = await get('/api/metrics'); }
  const s = await state();
  assert(!s.car.tilted && s.car.ground?.length, 'car not standing: ' + JSON.stringify(s.car.ground));
  assert(m.clockOk && m.physStepUs < 700, `physics step ${m.physStepUs} us, clock ok ${m.clockOk}`);
  assert(m.camRenderFps >= 15, `camera ${m.camRenderFps} fps`);
  assert(seen.size >= 2, 'labels in view: ' + [...seen]);
  return `${m.camRenderFps} fps, physics step ${m.physStepUs} µs, ground ${s.car.ground[0]}; camera sees ${[...seen].sort().join(', ')}`;
});

test('maps: kerb stops the car, its ramp does not; the sofa is hit and named', async () => {
  const go = async (scene, x, z, yaw, ms) => { await reset(x, z, yaw, scene); await hold('stick:left-analog:up:6', 'stick:left-analog:stop:0', ms); await sleep(300); return state(); };
  const kerb = await go('city_block', 8, 2.4, -90, 2500);
  assert(kerb.car.pos[2] < 3.6 && kerb.car.pos[1] < 0.06 && !kerb.car.tilted, `kerb: ended at ${kerb.car.pos.map(v => v.toFixed(2))}`);
  const ramp = await go('city_block', 5.4, 1.8, -90, 5000);
  assert(ramp.car.pos[2] > 3.6 && ramp.car.pos[1] > 0.1 && ramp.car.ground[0] === 'pavement', `ramp: ended at ${ramp.car.pos.map(v => v.toFixed(2))} on ${ramp.car.ground}`);
  const { getScene } = require('../hub/lib/scenes'), sofa = getScene('apartment').objects.find(o => o.id === 'sofa');
  const hit = await go('apartment', sofa.pos[0], sofa.pos[2] - 1.6, -90, 3500);
  assert(hit.car.contacts.includes('sofa') || hit.collisions.some(c => JSON.stringify(c).includes('sofa')), 'contacts ' + hit.car.contacts + ' ' + JSON.stringify(hit.collisions.slice(-3)));
  return `kerb: z ${kerb.car.pos[2].toFixed(2)}; ramp: up on the ${ramp.car.ground[0]} at y ${ramp.car.pos[1].toFixed(2)}; drove into the ${hit.car.contacts.join() || 'sofa'}`;
});

// ------------------------------------------------------- old-car mode
test('old car: no pose, speed, "blocked" or distance reaches the agent; move / turn / go_to run on the model', async () => {
  await reset(-2.5, -1.5, 0);
  try {
    const sw = await post('/api/agent/car_mode', { mode: 'legacy' });
    assert(sw.carMode === 'legacy' && sw.perception.startsWith('yolox'), JSON.stringify(sw));
    assert((await post('/api/agent/perception', { backend: 'simcam' })).error, 'simcam (reads the renderer) was accepted');
    assert((await post('/api/agent/perception', { backend: 'auto' })).backend === 'yolox', '"auto" went back to simcam');
    const st = await get('/api/agent/status');
    assert(st.pose.estimated && st.pose.x === 0 && st.pose.tof === null && !st.perception.backends.includes('simcam'), JSON.stringify(st.pose));
    assert(/unknown/.test((await agentSkill('state', {})).text), 'state must say that the distance ahead is unknown');
    const s0 = await state();
    const mv = await agentSkill('move', { direction: 'forward', distance: 1 }); await sleep(300);
    const s1 = await state(), m = motion(s0, s1);
    const tn = await agentSkill('turn', { degrees: 90 }); await sleep(300);
    const s2 = await state(), t = deg(wrap(s2.car.yaw - s1.car.yaw));
    assert(mv.ok && tn.ok && Math.abs(m.fwd - 1) < 0.15 && Math.abs(t - 90) < 15, `${fmt(m)}, turned ${t.toFixed(0)}°`);
    const est = (await get('/api/agent/status')).pose;
    assert(Math.abs(est.x - m.fwd) < 0.12 && Math.abs(est.yaw - t) < 15, `the model's own pose after 1 m + 90°: ${est.x.toFixed(2)}, ${est.yaw.toFixed(0)}°`);
    const g = await agentSkill('go_to', { x: 0, z: 0 }); await sleep(300);
    const s3 = await state(), back = flat(s0, s3);
    assert(g.ok && back < 0.35, `go_to 0,0 ended ${back.toFixed(2)} m from the start: ${g.text}`);
    return `1 m -> ${m.fwd.toFixed(2)} m, 90° -> ${t.toFixed(0)}°, back at the start within ${(back * 100).toFixed(0)} cm`;
  } finally {
    const b = await post('/api/agent/car_mode', { mode: 'full' });
    assert(b.carMode === 'full' && b.perception === 'simcam', 'not back to normal: ' + JSON.stringify(b));
  }
});

test('old car: without a detector model the switch is refused and nothing changes', async () => {
  try {
    assert((await post('/api/agent/perception', { backend: 'yolox', model: 'no_such_model' })).error, 'a missing model was accepted');
    const sw = await post('/api/agent/car_mode', { mode: 'legacy' }), st = await get('/api/agent/status');
    assert(sw.error && st.carMode === 'full' && st.perception.backend === 'simcam', `${JSON.stringify(sw)}; now ${st.carMode} + ${st.perception.backend}`);
    return 'refused, still full + simcam';
  } finally { await post('/api/agent/perception', { backend: 'simcam', model: '' }); await post('/api/agent/car_mode', { mode: 'full' }); }
});

test('old car: finds the ball with the camera alone and drives up to it', async () => {
  if (!fs.existsSync(path.join(ROOT, 'agent', 'models', 'yolox_tiny_sim.onnx'))) return 'SKIP no fine-tuned model';
  await reset(-2.2, 0, 0, 'living_room');
  await post('/api/reset', { x: -2.2, z: 0, yawDeg: 60, scene: true }); await sleep(300);
  try {
    await post('/api/agent/car_mode', { mode: 'legacy' });
    await post('/api/agent/perception', { backend: 'yolox', model: 'yolox_tiny_sim' });
    const r = await agentRun('去球那里', 'rules'); await sleep(300);
    const s = await state(), d = Math.hypot(s.objects.ball.pos[0] - s.car.pos[0], s.objects.ball.pos[2] - s.car.pos[2]);
    assert(r.ok && d < 0.8, `car-ball ${d.toFixed(2)} m: ${JSON.stringify(r.steps).slice(0, 300)}`);
    return `${(r.stats.totalMs / 1000).toFixed(1)} s, car-ball centre ${d.toFixed(2)} m, no odometry, no distance sensor`;
  } finally { await post('/api/agent/perception', { backend: 'yolox', model: '' }); await post('/api/agent/car_mode', { mode: 'full' }); }
});

test('randomize: seeded domain randomization (physics, network, appearance, layout) is reproducible', async () => {
  await reset(0, 0, 0, 'living_room');
  try {
    const a = await post('/api/randomize', { seed: 42 });
    const sa = (await get('/api/scene')).scene;
    const b = await post('/api/randomize', { seed: 42 });
    const sb = (await get('/api/scene')).scene;
    assert(JSON.stringify(a.physics) === JSON.stringify(b.physics) && JSON.stringify(sa.objects) === JSON.stringify(sb.objects), 'same seed gave a different draw');
    const c = await post('/api/randomize', { seed: 43 });
    assert(JSON.stringify(a.physics) !== JSON.stringify(c.physics), 'different seeds gave the same physics');
    const ball = sa.objects.find(o => o.id === 'ball');
    assert(ball.pos[0] !== -0.4 || ball.pos[2] !== -0.2, 'layout did not move the ball');
    const cfg = await get('/api/config');
    assert(Math.abs(cfg.car.mu - c.physics.mu) < 1e-6, 'physics not applied');
    const f = await get('/api/fault');
    assert(f.wifi.latencyMs === c.network.latencyMs, 'network not applied');
    await post('/api/randomize', { reset: true });
    const d = await get('/api/config');
    assert(d.car.mu === 0.55 && d.car.supplyVoltage === 12 && d.noise.motorSpread === 0.03, 'reset did not restore the nominal car: ' + JSON.stringify(d.car).slice(0, 200));
    return `seed 42: mu ${a.physics.mu}, ${a.physics.supplyVoltage} V, spread ±${(a.physics.motorSpread * 100).toFixed(1)}%, Wi-Fi ${a.network.latencyMs}+${a.network.jitterMs} ms; reset restores nominal`;
  } finally { await clearAll(); }
});

test('robustness: closed-loop skills hold their accuracy on 6 randomized cars', async () => {
  await post('/api/agent/profile', { name: 'rules' });
  const rows = [];
  let worst = { turn: 0, move: 0, goto: 0 };
  try {
    for (let seed = 1; seed <= 6; seed++) {
      await reset(-1.5, -1.0, 0);
      const r = await post('/api/randomize', { seed, physics: true, network: true });
      await sleep(200);
      const p0 = await pose();
      const t = await agentSkill('turn', { degrees: 90 });
      const p1 = await pose();
      const eT = yawErr(p1.yaw, p0.yaw + 90);
      await agentSkill('turn_to', { heading: 0 });
      const m = await agentSkill('move', { direction: 'forward', distance: 1 });
      const eM = Math.abs(m.data.moved - 1);
      const g = await agentSkill('go_to', { x: -0.5, z: 0.3 });
      const p2 = await pose();
      const eG = Math.hypot(p2.x + 0.5, p2.z - 0.3);
      worst = { turn: Math.max(worst.turn, eT), move: Math.max(worst.move, eM), goto: Math.max(worst.goto, eG) };
      rows.push(`#${seed} ${r.physics.supplyVoltage.toFixed(1)}V mu${r.physics.mu.toFixed(2)}: ${eT.toFixed(1)}°/${(eM * 100).toFixed(0)}/${(eG * 100).toFixed(0)}cm`);
      assert(t.ok && m.ok && g.ok, `seed ${seed}: ${t.text} | ${m.text} | ${g.text}`);
    }
  } finally { await clearAll(); }
  // turn: 3° tolerance, 6° when the (randomized) link is slow enough for the skills' slow-link mode
  assert(worst.turn <= 6 && worst.move <= 0.08 && worst.goto <= 0.15, `worst: turn ${worst.turn.toFixed(1)}°, move ${worst.move.toFixed(2)} m, go_to ${worst.goto.toFixed(2)} m; ${rows.join('; ')}`);
  return `worst turn ${worst.turn.toFixed(1)}°, move ${(worst.move * 100).toFixed(1)} cm, go_to ${(worst.goto * 100).toFixed(1)} cm (turn°/move/go_to): ${rows.join('; ')}`;
});

test('fault: poor Wi-Fi (60±40 ms, 2% retries) - skills still finish accurately', async () => {
  await reset(-1.5, 0, 0);
  try {
    await fault({ wifi: { latencyMs: 60, jitterMs: 40, lossProb: 0.02 } });
    await sleep(4500); // the agent's link heartbeat (every 2 s) measures the link
    const p0 = await pose();
    const t = await agentSkill('turn', { degrees: -90 });
    const p1 = await pose();
    const m = await agentSkill('move', { direction: 'forward', distance: 0.8 });
    const eT = yawErr(p1.yaw, p0.yaw - 90);
    assert(t.ok && eT <= 6, `turn: ${t.text}`);
    assert(m.ok && Math.abs(m.data.moved - 0.8) <= 0.1, `move: ${m.text}`);
    const lat = (await get('/api/agent/status')).cmdLatencyMs;
    return `turn error ${eT.toFixed(1)}° in ${t.ms} ms, move ${m.data.moved} m in ${m.ms} ms, command latency p50 ${lat.p50} / max ${lat.max} ms`;
  } finally { await clearAll(); }
});

test('fault: Wi-Fi drops while driving - agent reports it, stop gets through as soon as the link is back', async () => {
  await reset(-3.4, 0, 0);
  try {
    const job = agentSkill('move', { direction: 'forward', distance: 1.0 });
    await sleep(350);
    await fault({ wifi: { down: true } });
    await sleep(1500);
    const sDown = await state();
    await fault({ wifi: { down: false } });
    const tUp = Date.now();
    let stoppedAfter = null;
    for (let i = 0; i < 40; i++) { const s = await state(); if (s.io.inBits === 0) { stoppedAfter = Date.now() - tUp; break; } await sleep(25); }
    const r = await job;
    await sleep(600);
    const s = await state();
    assert(!r.ok && /not delivered|timeout|ESP/i.test(r.text), 'skill did not report the link loss: ' + r.text);
    assert(stoppedAfter != null && stoppedAfter < 600, `motors not stopped ${stoppedAfter} ms after the link came back`);
    assert(s.car.speed < 0.05, 'car still moving');
    return `while the link was down the car drove on (${sDown.car.speed.toFixed(2)} m/s, firmware keep-alive, no failsafe); ` +
      `motors off ${stoppedAfter} ms after the link returned; agent: "${r.text.slice(0, 90)}…"; car ended at x=${s.car.pos[0].toFixed(2)} (asked to stop at -2.4)`;
  } finally { await clearAll(); }
});

test('fault: odometry stream dies mid-move - reflex stops the car', async () => {
  await reset(-3, 0, 0);
  try {
    const job = agentSkill('move', { direction: 'forward', distance: 2 });
    await sleep(400);
    await fault({ odomDropout: true });
    const r = await job;
    await sleep(500);
    const s = await state();
    assert(!r.ok && /odometry lost/.test(r.text), r.text);
    assert(s.car.speed < 0.05 && s.io.inBits === 0, 'car still moving');
    return `${r.text.slice(0, 80)}…, stopped at x=${s.car.pos[0].toFixed(2)} after ${r.ms} ms`;
  } finally { await clearAll(); }
});

test('fault: dead front ToF - driving into the wall is caught by the "blocked" reflex', async () => {
  await reset(0.8, 0, 0); // block_wall face at x = 1.95
  try {
    await fault({ tof: 'dead' });
    const r = await agentSkill('move', { direction: 'forward', distance: 2.5 });
    await sleep(300);
    const s = await state();
    assert(!r.ok && /blocked/.test(r.text), r.text);
    assert(s.io.inBits === 0, 'motors still on');
    return `${r.text.slice(0, 90)}… (with a working ToF it stops ${0.18} m before the wall)`;
  } finally { await clearAll(); }
});

test('fault: weak battery (9.6 V, 0.3 Ω sag) - closed loop still lands on the distance, just slower', async () => {
  const out = [];
  try {
    for (const bt of [null, { voltage: 9.6, rInt: 0.3 }]) {
      await reset(-2.5, 0, 0);
      await fault({ battery: bt });
      const m = await agentSkill('move', { direction: 'forward', distance: 1.2 });
      const s = await state();
      assert(m.ok && Math.abs(m.data.moved - 1.2) <= 0.07, `${bt ? 'weak' : 'full'} battery: ${m.text}`);
      out.push(`${bt ? '9.6 V sagging' : '12 V'}: ${m.data.moved} m in ${m.ms} ms${s.battery ? ` (terminal ${s.battery.terminalV} V)` : ''}`);
    }
  } finally { await clearAll(); }
  return out.join('; ');
});

test('fault: camera 250 ms late + 30% frames lost - still finds and reaches the ball', async () => {
  await reset(-2.2, 0, 0, 'living_room');
  await post('/api/reset', { x: -2.2, z: 0, yawDeg: 120, scene: true });
  await sleep(300);
  try {
    await fault({ cameraDelayMs: 250, cameraDropProb: 0.3 });
    const r = await agentRun('去球那里', 'rules');
    const s = await state();
    const d = Math.hypot(s.objects.ball.pos[0] - s.car.pos[0], s.objects.ball.pos[2] - s.car.pos[2]);
    assert(r.ok && d < 0.6, `car-ball ${d.toFixed(2)} m: ${JSON.stringify(r.steps).slice(0, 300)}`);
    await fault({ cameraFrozen: true });
    const f = await agentSkill('find', { label: 'cup' });
    assert(!f.ok && /no frames/.test(f.text), 'frozen camera: ' + f.text);
    return `ball reached in ${(r.stats.totalMs / 1000).toFixed(1)} s (car-ball ${d.toFixed(2)} m); frozen camera: "${f.text.slice(0, 60)}…" after ${f.ms} ms`;
  } finally { await clearAll(); }
});

test('drive log: sim recording replays within 5 cm; a different car shows up; fit recovers its battery voltage', async () => {
  const { execFileSync } = require('child_process');
  const DL = require('../agent/drive_log');
  const node = (args) => execFileSync(process.execPath, [path.join(ROOT, 'tools', 'drive_log.js'), ...args], { encoding: 'utf8', timeout: 120000 });
  const file = path.join(ROOT, 'recordings', 'test-drivelog.json');
  try {
    // the "real" car: 10.4 V battery (the simulator's nominal car has 12 V)
    await post('/api/config', { supplyVoltage: 10.4 });
    node(['run', '--script', 'square', '--measure', 'sim', '--out', file]);
    const log = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert(log.commands.length >= 10 && log.track.length > 50, 'empty log');
    const same = DL.compare(log, await DL.replayInSim(log, { sim: H, esp: ESP }));
    await post('/api/config', { supplyVoltage: 12 });
    const nominal = DL.compare(log, await DL.replayInSim(log, { sim: H, esp: ESP }));
    const fit = await DL.fit(log, { params: { supplyVoltage: [9.5, 12.6] }, iters: 2, sim: H, esp: ESP, base: { supplyVoltage: 12 } });
    assert(same.ateRmsM < 0.05, `replay of the same car: ATE ${same.ateRmsM} m`);
    assert(nominal.ateRmsM > same.ateRmsM * 2 && nominal.pathLenRatio > 1.05, `nominal car not distinguishable: ${JSON.stringify(nominal)}`);
    assert(Math.abs(fit.params.supplyVoltage - 10.4) < 0.6 && fit.ateRmsM < nominal.ateRmsM / 2, `fit: ${JSON.stringify(fit)}`);
    return `same car ATE ${(same.ateRmsM * 100).toFixed(1)} cm; nominal 12 V car ATE ${(nominal.ateRmsM * 100).toFixed(1)} cm (path ${nominal.pathLenRatio}x); ` +
      `fit: ${fit.params.supplyVoltage} V (true 10.4) -> ATE ${(fit.ateRmsM * 100).toFixed(1)} cm`;
  } finally { await post('/api/config', { supplyVoltage: 12 }); await clearAll(); }
});

// a second agent process in real-car mode: no simulator odometry, open loop on a motion model
async function withRealModeAgent(modelFile, fn) {
  const port = 8012;
  const args = [path.join(ROOT, 'agent', 'server.js'), '--port', String(port), '--esp', ESP, '--no-sim'];
  if (modelFile) args.push('--model', modelFile);
  const child = spawn(process.execPath, args, { stdio: 'ignore', windowsHide: true });
  const A = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 50; i++) { try { await fetch(A + '/status'); break; } catch { await sleep(200); } }
    const skill = (name, a) => fetch(A + '/skill', { method: 'POST', body: JSON.stringify({ name, args: a }) }).then(r => r.json());
    return await fn(skill, A);
  } finally { child.kill(); await sleep(200); }
}

test('calibrate: on a different car the calibrated open-loop model beats the default one (real-car mode, no odometry)', async () => {
  const { execFileSync } = require('child_process');
  const calFile = path.join(ROOT, 'calibration', 'test-calibration.json');
  // the "real" car: weaker drive (10 V, 2.6 V bridge drop) than the nominal simulated one
  const car = { supplyVoltage: 10.0, l298nDrop: 2.6 };
  const trial = async (skill) => {
    await reset(-2.5, -1.5, 0);
    const s0 = await state();
    const m = await skill('move', { direction: 'forward', distance: 1 });
    await sleep(400);
    const s1 = await state();
    const mv = motion(s0, s1);
    const t = await skill('turn', { degrees: 90 });
    await sleep(400);
    const s2 = await state();
    const tv = deg(wrap(s2.car.yaw - s1.car.yaw));
    return { moveErr: Math.abs(mv.fwd - 1), turnErr: Math.abs(tv - 90), moved: mv.fwd, turned: tv, ok: m.ok && t.ok, text: m.text };
  };
  try {
    await post('/api/config', car);
    execFileSync(process.execPath, [path.join(ROOT, 'tools', 'calibrate.js'), '--measure', 'sim', '--quick', '--out', calFile], { encoding: 'utf8', timeout: 240000 });
    const cal = JSON.parse(fs.readFileSync(calFile, 'utf8'));
    const def = await withRealModeAgent(null, trial);
    const calR = await withRealModeAgent(calFile, trial);
    assert(calR.moveErr < 0.1 && calR.turnErr < 12, `calibrated: moved ${calR.moved.toFixed(2)} m, turned ${calR.turned.toFixed(0)}° (${calR.text})`);
    assert(calR.moveErr < def.moveErr && calR.turnErr <= def.turnErr + 2, `calibrated not better: default ${JSON.stringify(def)} vs ${JSON.stringify(calR)}`);
    return `model: v9 ${cal.model.speed[9]} m/s (nominal 1.34), spin9 ${cal.model.spin[9]}°/s, strafe x${cal.model.strafeScale}, ${cal.seconds} s to calibrate; ` +
      `1 m + 90° open loop: default model ${def.moved.toFixed(2)} m / ${def.turned.toFixed(0)}°, calibrated ${calR.moved.toFixed(2)} m / ${calR.turned.toFixed(0)}°`;
  } finally { await post('/api/config', { supplyVoltage: 12, l298nDrop: 2 }); await clearAll(); }
});

test('vision: YOLOX fine-tuned on auto-labelled sim images vs the stock model (held-out living room)', async () => {
  const sim = path.join(ROOT, 'agent', 'models', 'yolox_tiny_sim.onnx');
  if (!fs.existsSync(sim)) return 'SKIP no fine-tuned model (node tools/dataset/gen.js; python tools/dataset/finetune.py)';
  const { evaluate } = require('./vision_eval');
  const base = await evaluate({ backend: 'yolox', n: 30, log: () => {} });
  const ft = await evaluate({ backend: 'yolox', model: sim, n: 30, log: () => {} });
  assert(ft.recall >= base.recall + 0.2 && ft.precision >= 0.6, `fine-tuned recall ${ft.recall} precision ${ft.precision} vs stock ${base.recall}/${base.precision}`);
  return `stock ${base.model}: recall ${base.recall} precision ${base.precision}; fine-tuned: recall ${ft.recall} precision ${ft.precision}, range p50 ${(ft.rangeRelErrP50 * 100).toFixed(0)}%, ${ft.inferMsP50} ms/frame`;
});

test('agent: fine-tuned YOLOX on the camera stream finds and reaches the ball', async () => {
  const sim = path.join(ROOT, 'agent', 'models', 'yolox_tiny_sim.onnx');
  if (!fs.existsSync(sim)) return 'SKIP no fine-tuned model';
  await reset(-2.2, 0, 0, 'living_room');
  await post('/api/reset', { x: -2.2, z: 0, yawDeg: 120, scene: true });
  await sleep(300);
  await post('/api/agent/perception', { backend: 'yolox', model: 'yolox_tiny_sim' });
  try {
    const r = await agentRun('去球那里', 'rules');
    const s = await state();
    const d = Math.hypot(s.objects.ball.pos[0] - s.car.pos[0], s.objects.ball.pos[2] - s.car.pos[2]);
    assert(r.ok && d < 0.6, `car-ball ${d.toFixed(2)} m: ${JSON.stringify(r.steps).slice(0, 300)}`);
    return `${(r.stats.totalMs / 1000).toFixed(1)} s, car-ball centre ${d.toFixed(2)} m (stock YOLOX does not recognise the ball)`;
  } finally { await post('/api/agent/perception', { backend: 'simcam', model: '' }); }
});

// ------------------------------------------------------------- soak test
async function soak(minutes) {
  const t0 = Date.now();
  const s0 = await state();
  const h0 = await get('/api/health');
  const moves = ['button:up', 'button:down', 'button:left', 'button:right', 'button:l1', 'button:r1', 'button:l2', 'button:r2'];
  let n = 0, rss = [], heap = [];
  await reset(0, 0, 0);
  while (Date.now() - t0 < minutes * 60000) {
    const mv = moves[Math.floor(Math.random() * moves.length)];
    await cmd(mv + ':down');
    await sleep(200 + Math.random() * 600);
    await cmd(mv + ':up');
    await sleep(100 + Math.random() * 300);
    n++;
    if (n % 50 === 0) {
      const s = await state();
      rss.push(s.metrics.rssMB); heap.push(s.metrics.heapMB);
      if (s.car.tilted) await post('/api/reset', {});
      if (Math.abs(s.car.pos[0]) > 3.4 || Math.abs(s.car.pos[2]) > 3.4) await post('/api/reset', {});
      process.stdout.write(`\r  soak ${((Date.now() - t0) / 60000).toFixed(1)} min, ${n} commands, rss ${s.metrics.rssMB} MB (wasm ${s.metrics.wasmMB}, js heap ${s.metrics.heapMB}, ext ${s.metrics.externalMB}), STM32 heap ${s.firmware.stm32.heap} B   ` + (n % 500 === 0 ? '\n' : ''));
    }
  }
  process.stdout.write('\n');
  const s1 = await state();
  const h1 = await get('/api/health');
  const restarts = Object.keys(h1.procs).map(k => h1.procs[k].restarts - (h0.procs[k]?.restarts || 0)).reduce((a, b) => a + b, 0);
  assert(restarts === 0, `${restarts} process restarts during soak`);
  assert(s1.firmware.stm32.heap === s0.firmware.stm32.heap || Math.abs(s1.firmware.stm32.heap - s0.firmware.stm32.heap) < 256, `STM32 heap changed ${s0.firmware.stm32.heap} -> ${s1.firmware.stm32.heap}`);
  const grow = rss.length > 2 ? rss[rss.length - 1] - rss[1] : 0;
  assert(grow < 80, `hub memory grew ${grow} MB`);
  return `${n} commands in ${minutes} min, 0 restarts, STM32 heap ${s0.firmware.stm32.heap} -> ${s1.firmware.stm32.heap} B, hub RSS ${rss[0]} -> ${rss[rss.length - 1]} MB, UART->pins p95 ${s1.metrics.uartToGpioMs?.p95} ms`;
}

// ------------------------------------------------------------------ main
async function up() { try { const r = await fetch(H + '/api/health', { signal: AbortSignal.timeout(1000) }); return r.ok; } catch { return false; } }
async function main() {
  let child = null;
  if (!(await up())) {
    console.log('simulator not running, starting it ...');
    child = spawn(process.execPath, [...HUB_NODE_FLAGS, path.join(ROOT, 'hub', 'hub.js'), '--quiet'], { stdio: 'ignore', windowsHide: true });
    for (let i = 0; i < 100 && !(await up()); i++) await sleep(200);
  }
  // wait for the firmware + camera to be ready
  for (let i = 0; i < 60; i++) { const h = await get('/api/health'); if (h.ok && h.renderer) break; await sleep(500); }
  await sleep(1000);
  const results = [];
  const list = tests.filter(t => filter.split('|').some(f => t.name.includes(f))); // "a|b": either
  for (const t of list) {
    const t0 = Date.now();
    let r;
    try {
      const info = await t.fn();
      r = { name: t.name, ok: true, skipped: /^SKIP/.test(info || ''), info, ms: Date.now() - t0 };
    } catch (e) {
      r = { name: t.name, ok: false, error: e.message, ms: Date.now() - t0 };
      await cmd('button:stop:down').catch(() => {});
      await post('/api/fault', { clear: true }).catch(() => {});
      await post('/api/randomize', { reset: true }).catch(() => {});
    }
    results.push(r);
    console.log(`${r.ok ? (r.skipped ? 'SKIP' : 'PASS') : 'FAIL'}  ${r.name}  (${(r.ms / 1000).toFixed(1)} s)\n      ${r.ok ? r.info : r.error}`);
  }
  if (soakMin > 0) {
    const t0 = Date.now();
    let r;
    try { r = { name: `soak ${soakMin} min`, ok: true, info: await soak(soakMin) }; } catch (e) { r = { name: `soak ${soakMin} min`, ok: false, error: e.message }; }
    r.ms = Date.now() - t0;
    results.push(r);
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}\n      ${r.ok ? r.info : r.error}`);
  }
  await reset(-2.2, 0, 0, 'living_room').catch(() => {});
  const pass = results.filter(r => r.ok).length;
  console.log(`\n${pass}/${results.length} passed`);
  fs.writeFileSync(path.join(__dirname, filter || soakMin ? `results-${(filter || 'soak').replace(/\W+/g, '_')}.json` : 'results.json'),
    JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
  if (child) { await post('/api/shutdown').catch(() => {}); }
  process.exitCode = pass === results.length ? 0 : 1;
}
main();
