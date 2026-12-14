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
  const list = tests.filter(t => t.name.includes(filter));
  for (const t of list) {
    const t0 = Date.now();
    let r;
    try {
      const info = await t.fn();
      r = { name: t.name, ok: true, skipped: /^SKIP/.test(info || ''), info, ms: Date.now() - t0 };
    } catch (e) {
      r = { name: t.name, ok: false, error: e.message, ms: Date.now() - t0 };
      await cmd('button:stop:down').catch(() => {});
      await post('/api/fault', { uartDrop: 0, uartDropByte: 0, uartDropNextNewline: false, cameraFrozen: false }).catch(() => {});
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
