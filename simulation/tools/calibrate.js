#!/usr/bin/env node
'use strict';
// Calibrate the open-loop motion model the agent uses on a car without odometry
// (agent/car_io.js DEFAULT_MODEL: speed per PWM level, spin rate per level, strafe / diagonal
// factors, coast after stop).  Drives the car through the ESP32 /cmd, exactly like the agent.
//
//   node tools/calibrate.js --esp http://192.168.4.1 --measure manual [--write]     real car, tape measure
//   node tools/calibrate.js --measure sim [--sim http://127.0.0.1:8000] [--write]   simulator (ground truth)
//
// Options: --levels 2,4,6,9 (measured; the others are interpolated)  --quick (fewer runs)
//          --write: merge the result into agent/config.json "model"   --out <file>: where to save the raw data
//
// Method: every motion is run twice, for t1 and t2 seconds.  With the agent's open-loop rule
// (run for d/v - coast seconds, then stop), distance = v * (t + coast), so two runs give
//   v = (d2 - d1) / (t2 - t1),   coast = d1 / v - t1
// which folds the start-up lag and the roll-out after the stop into one number.  Same for spins.
//
// Manual mode, before you start: a flat floor with 2 m free in front of and beside the car, a tape
// measure, a mark (tape) under the centre of the car and a line along its heading.  After each
// run type the distance (cm) or angle (deg) it moved; the car then drives back on its own.
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { CarIO, sleep, wrapDeg, DEFAULT_MODEL } = require('../agent/car_io');

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 && i + 1 < args.length ? args[i + 1] : d; };
const flag = (n) => args.includes(n);
const MEASURE = opt('--measure', 'sim');
const SIM = opt('--sim', process.env.SIM_URL || 'http://127.0.0.1:8000');
const ESP = opt('--esp', process.env.ESP_URL || 'http://127.0.0.1:8001');
const QUICK = flag('--quick');
const LEVELS = opt('--levels', QUICK ? '3,6,9' : '2,4,6,9').split(',').map(Number);
const ROOT = path.resolve(__dirname, '..');

const io = new CarIO({ espUrl: ESP, simUrl: null, odometry: 'none' });

// ------------------------------------------------------------------ measuring
let rl = null;
const ask = (q) => new Promise((r) => { rl = rl || readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, r); });
const simPose = async () => { const o = await (await fetch(SIM + '/api/odom')).json(); return { x: o.x, z: o.z, yaw: o.yaw }; };

// track the heading while a spin runs (yaw wraps at ±180°)
function yawTracker() {
  let total = 0, prev = null, stop = false;
  const done = (async () => {
    while (!stop) {
      const p = await simPose();
      if (prev != null) total += wrapDeg(p.yaw - prev);
      prev = p.yaw;
      await sleep(15);
    }
  })();
  return { async end() { await sleep(700); stop = true; await done; const p = await simPose(); total += wrapDeg(p.yaw - prev); return total; } };
}

async function measureMove(dirName, vec, run) {
  if (MEASURE === 'sim') {
    const p0 = await simPose();
    await run();
    await sleep(700);
    const p1 = await simPose();
    const y = p0.yaw * Math.PI / 180, dx = p1.x - p0.x, dz = p1.z - p0.z;
    const fwd = dx * Math.cos(y) - dz * Math.sin(y), right = dx * Math.sin(y) + dz * Math.cos(y);
    return fwd * vec[0] + right * vec[1]; // along the commanded direction
  }
  await ask(`  ready: the car will move ${dirName}. Enter to start `);
  await run();
  await sleep(700);
  const cm = parseFloat(await ask(`  how far did it move ${dirName} (cm)? `));
  return cm / 100;
}
async function measureSpin(run) {
  if (MEASURE === 'sim') { const t = yawTracker(); await run(); return Math.abs(await t.end()); }
  await ask('  ready: the car will spin left (counter-clockwise). Enter to start ');
  await run();
  await sleep(700);
  return Math.abs(parseFloat(await ask('  how many degrees did it turn? ')));
}

// ------------------------------------------------------------------ runs
const STICK = { forward: 'up', backward: 'down', right: 'right', left: 'left', forward_right: 'uprt', backward_left: 'dnle' };
async function drive(dir, level, sec) { await io.cmd(`stick:left-analog:${STICK[dir]}:${level}`); await sleep(sec * 1000); await io.cmd('stick:left-analog:stop:0'); }
async function spin(level, sec) { await io.setLevel(level); await io.cmd('button:r2:down'); await sleep(sec * 1000); await io.cmd('stick:left-analog:stop:0'); }

// two runs out (t1, t2), each followed by the same run back so the car stays where it was
async function linear(dir, back, vec, level, t1, t2) {
  const d = [];
  for (const t of [t1, t2]) {
    d.push(await measureMove(dir, vec, () => drive(dir, level, t)));
    await drive(back, level, t); await sleep(500);
  }
  const v = (d[1] - d[0]) / (t2 - t1);
  return { level, t: [t1, t2], d: d.map(x => +x.toFixed(3)), v: +Math.max(0, v).toFixed(3), coast: v > 0.02 ? +(d[0] / v - t1).toFixed(3) : null };
}
async function rotary(level, t1, t2) {
  const a = [];
  for (const t of [t1, t2]) {
    a.push(await measureSpin(() => spin(level, t)));
    await sleep(300);
  }
  const w = (a[1] - a[0]) / (t2 - t1);
  return { level, t: [t1, t2], deg: a.map(x => +x.toFixed(1)), rate: +Math.max(0, w).toFixed(1), coast: w > 5 ? +(a[0] / w - t1).toFixed(3) : null };
}

// fill levels 1..9 from the measured ones (linear in level, 0 at level 0, clamped >= 0)
function interp(meas, key) {
  const pts = [[0, 0], ...meas.map(m => [m.level, m[key]])].sort((a, b) => a[0] - b[0]);
  const out = [0];
  for (let l = 1; l <= 9; l++) {
    let i = pts.findIndex(p => p[0] >= l);
    if (i < 0) i = pts.length - 1;
    if (i === 0) i = 1;
    const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
    out.push(+Math.max(0, y0 + (y1 - y0) * (l - x0) / ((x1 - x0) || 1)).toFixed(3));
  }
  return out;
}
// levels that do not move the car at all (motor dead band: friction > torque at low PWM)
function deadband(meas) { return meas.filter(m => m.v < 0.03).map(m => m.level); }

async function main() {
  console.log(`calibrating through ${ESP}/cmd, measuring: ${MEASURE === 'sim' ? 'simulator ground truth ' + SIM : 'by hand (tape measure)'}`);
  if (MEASURE === 'sim') {
    // a clear floor: the test track, car in its middle
    const cur = (await (await fetch(SIM + '/api/scene')).json()).scene.name;
    if (cur !== 'test_track') await fetch(SIM + '/api/scene', { method: 'POST', body: JSON.stringify({ name: 'test_track' }) });
    await fetch(SIM + '/api/reset', { method: 'POST', body: JSON.stringify({ x: -1.5, z: -1.5, yawDeg: 0 }) });
    await sleep(300);
  }
  await io.cmd('button:select:down'); // firmware reset of queue + PWM state
  await sleep(200);
  const t0 = Date.now();
  const fwd = [], strafe = [], spins = [];
  for (const l of LEVELS) {
    const t2 = Math.min(1.4, Math.max(0.8, 1.2 / ((DEFAULT_MODEL.speed[l] || 0.3))));
    const r = await linear('forward', 'backward', [1, 0], l, t2 / 2, t2);
    fwd.push(r); console.log(`forward  level ${l}: ${JSON.stringify(r)}`);
  }
  const back = await linear('backward', 'forward', [-1, 0], LEVELS[LEVELS.length - 1], 0.5, 1.0);
  console.log(`backward level ${back.level}: ${JSON.stringify(back)}`);
  for (const l of QUICK ? [LEVELS[LEVELS.length - 1]] : LEVELS.slice(-2)) {
    const r = await linear('right', 'left', [0, 1], l, 0.5, 1.0);
    strafe.push(r); console.log(`strafe   level ${l}: ${JSON.stringify(r)}`);
  }
  const diag = await linear('forward_right', 'backward_left', [Math.SQRT1_2, Math.SQRT1_2], LEVELS[LEVELS.length - 1], 0.5, 1.0);
  console.log(`diagonal level ${diag.level}: ${JSON.stringify(diag)}`);
  for (const l of LEVELS) {
    const t2 = Math.min(1.0, Math.max(0.4, 300 / (DEFAULT_MODEL.spin[l] || 100)));
    const r = await rotary(l, t2 / 2, t2);
    spins.push(r); console.log(`spin     level ${l}: ${JSON.stringify(r)}`);
  }
  await io.stop().catch(() => {});

  const vAt = (l) => (fwd.find(m => m.level === l) || {}).v;
  const ratio = (arr) => { const r = arr.filter(m => vAt(m.level) > 0.05).map(m => m.v / vAt(m.level)); return r.length ? +(r.reduce((a, b) => a + b, 0) / r.length).toFixed(3) : 1; };
  const coastsLin = fwd.filter(m => m.coast != null);
  const coastByLevel = interp(coastsLin.map(m => ({ level: m.level, c: Math.max(0.02, Math.min(0.4, m.coast)) })), 'c').map((c, i) => i === 0 ? 0.1 : Math.max(0.02, c));
  const angCoasts = spins.filter(m => m.coast != null).map(m => Math.max(0.02, Math.min(0.3, m.coast)));
  const model = {
    speed: interp(fwd, 'v'),
    spin: interp(spins, 'rate').map(v => +v.toFixed(1)),
    strafeScale: ratio(strafe),
    diagScale: diag.v && vAt(diag.level) ? +(diag.v / vAt(diag.level)).toFixed(3) : 1,
    backwardScale: back.v && vAt(back.level) ? +(back.v / vAt(back.level)).toFixed(3) : 1,
    coastLinByLevel: coastByLevel,
    coastLin: coastByLevel[9],
    spinCoast: Object.fromEntries(spins.filter(m => m.coast != null).map(m => [m.level, Math.max(0.02, Math.min(0.3, m.coast))])),
    coastAng: angCoasts.length ? +(angCoasts.reduce((a, b) => a + b, 0) / angCoasts.length).toFixed(3) : DEFAULT_MODEL.coastAng,
    deadLevels: deadband(fwd),
    calibratedAt: new Date().toISOString(),
    calibratedBy: MEASURE === 'sim' ? 'simulator' : 'tape measure',
  };
  const raw = { at: model.calibratedAt, esp: ESP, measure: MEASURE, seconds: Math.round((Date.now() - t0) / 1000), forward: fwd, backward: back, strafe, diagonal: diag, spin: spins, model };
  const out = opt('--out', path.join(ROOT, 'calibration', `calibration-${model.calibratedAt.replace(/[:.]/g, '-')}.json`));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(raw, null, 1));
  console.log('\nmodel:', JSON.stringify(model));
  console.log(`saved ${path.relative(process.cwd(), out)}`);
  if (flag('--write')) {
    const cf = path.join(ROOT, 'agent', 'config.json');
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(cf, 'utf8')); } catch { cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'agent', 'config.example.json'), 'utf8')); }
    cfg.model = { ...(cfg.model || {}), ...model };
    fs.writeFileSync(cf, JSON.stringify(cfg, null, 2));
    console.log('written to agent/config.json "model" (restart the agent to use it)');
  }
  if (rl) rl.close();
  io.close();
  return raw;
}

if (require.main === module) main().catch((e) => { console.error(e); process.exitCode = 1; io.stop().catch(() => {}); });
module.exports = { interp };
