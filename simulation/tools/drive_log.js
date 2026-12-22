#!/usr/bin/env node
'use strict';
// Record a drive on a car (real or simulated), replay it in the simulator, compare, fit.
// Format and library: agent/drive_log.js.
//
//   node tools/drive_log.js run --script square|mecanum|speeds|<file.json> [--esp http://192.168.4.1]
//                               [--measure sim|manual|none] [--out recordings/real-square.json]
//        drives a fixed command script through the ESP32 /cmd and records it.  --measure manual asks
//        for the final pose (tape measure, start frame: x forward, z right in cm, yaw CCW in deg);
//        sim records the ground-truth track.
//   node tools/drive_log.js mark <log.json> --x 102 --z -4 --yaw 87 [--t 6.5]   add a measured pose (cm, deg)
//   node tools/drive_log.js replay <log.json> [--set supplyVoltage=11,mu=0.5] [--scene test_track]
//        replays the commands in the simulator from the same start and reports the trajectory error
//   node tools/drive_log.js fit <log.json> [--params supplyVoltage:9.5:12.6,mu:0.35:0.8] [--iters 2] [--apply]
//        searches simulator parameters so the replay matches the log (each step = one replay)
//
// Agent drives can be recorded too: POST /api/agent/record/start, then .../record/stop.
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const DL = require('../agent/drive_log');
const { sleep } = require('../agent/car_io');

const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d; };
const SIM = opt('--sim', process.env.SIM_URL || 'http://127.0.0.1:8000');
const ESP = opt('--esp', process.env.ESP_URL || 'http://127.0.0.1:8001');
const ROOT = path.resolve(__dirname, '..');
const ask = (q) => new Promise((r) => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, (a) => { rl.close(); r(a); }); });
const parseKV = (s) => Object.fromEntries((s || '').split(',').filter(Boolean).map(kv => { const [k, v] = kv.split('='); return [k, +v]; }));

async function run() {
  const name = opt('--script', 'square');
  const script = DL.SCRIPTS[name] || JSON.parse(fs.readFileSync(name, 'utf8'));
  const measure = opt('--measure', ESP.includes('127.0.0.1') ? 'sim' : 'manual');
  let latest = { x: 0, z: 0, yaw: 0, estimated: true };
  let polling = false;
  const meta = { note: opt('--note', `script ${path.basename(String(name))}`), source: measure === 'sim' ? 'sim' : 'real', esp: ESP, script: name };
  if (measure === 'sim') {
    const st = { x: +opt('--x', -1.5), z: +opt('--z', 0), yawDeg: +opt('--yaw', 0) };
    const scene = opt('--scene', 'test_track');
    const cur = (await (await fetch(SIM + '/api/scene')).json()).scene.name;
    if (cur !== scene) await fetch(SIM + '/api/scene', { method: 'POST', body: JSON.stringify({ name: scene }) });
    await fetch(SIM + '/api/reset', { method: 'POST', body: JSON.stringify(st) });
    await sleep(400);
    const cfg = await (await fetch(SIM + '/api/config')).json();
    meta.sim = { scene, start: st, car: cfg.car, noise: cfg.noise };
    polling = true;
    (async () => { while (polling) { latest = await (await fetch(SIM + '/api/odom')).json(); await sleep(20); } })();
    await sleep(100);
  } else {
    await ask(`Put the car on its start mark, ${script[script.length - 1][0] + 1} s of free floor around it. Enter to drive `);
  }
  const rec = new DL.DriveRecorder(() => latest);
  rec.start(meta);
  const t0 = performance.now();
  for (const [t, msg] of script) {
    const wait = t * 1000 - (performance.now() - t0);
    if (wait > 0) await sleep(wait);
    rec.command('/cmd', msg);
    fetch(ESP + '/cmd', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: msg }).catch((e) => console.log('ESP: ' + e.message));
  }
  await sleep(800);
  const log = rec.stop();
  polling = false;
  if (measure !== 'sim') log.track = []; // no sensors: nothing trusted except the marks below
  if (measure === 'manual') {
    const x = parseFloat(await ask('final position, forward of the start mark (cm, back = negative): '));
    const z = parseFloat(await ask('final position, right of the start line (cm, left = negative): '));
    const yaw = parseFloat(await ask('final heading change (deg, counter-clockwise = positive): '));
    log.marks.push({ t: log.duration, x: x / 100, z: z / 100, yaw, note: 'measured by hand' });
  }
  const f = opt('--out') ? path.resolve(opt('--out')) : DL.save(log, path.join(ROOT, 'recordings'));
  if (opt('--out')) fs.writeFileSync(f, JSON.stringify(log));
  const last = DL.reference(log).slice(-1)[0];
  console.log(`saved ${path.relative(process.cwd(), f)}: ${log.commands.length} commands, ${log.duration} s${last ? `, end x=${last.x.toFixed(2)} z=${last.z.toFixed(2)} yaw=${last.yaw.toFixed(0)}°` : ''}`);
  return f;
}

async function mark() {
  const f = argv[1];
  const log = JSON.parse(fs.readFileSync(f, 'utf8'));
  log.marks = log.marks || [];
  log.marks.push({ t: opt('--t') ? +opt('--t') : log.duration, x: +opt('--x') / 100, z: +opt('--z') / 100, yaw: +opt('--yaw', 0), note: opt('--note', 'measured by hand') });
  fs.writeFileSync(f, JSON.stringify(log));
  console.log(`${log.marks.length} mark(s) in ${f}`);
}

function report(c) {
  if (c.error) return c.error;
  return `ATE ${(c.ateRmsM * 100).toFixed(1)} cm rms (max ${(c.maxErrM * 100).toFixed(1)}), end ${(c.finalErrM * 100).toFixed(1)} cm / ${c.finalYawErrDeg}°, ` +
    `path length sim/real ${c.pathLenRatio ?? '-'} over ${c.points} reference poses`;
}

async function replay() {
  const log = JSON.parse(fs.readFileSync(argv[1], 'utf8'));
  const config = parseKV(opt('--set'));
  const tr = await DL.replayInSim(log, { sim: SIM, esp: ESP, config: Object.keys(config).length ? config : null, scene: opt('--scene') });
  const c = DL.compare(log, tr);
  console.log(report(c));
  if (c.pathLenRatio && Math.abs(c.pathLenRatio - 1) > 0.08) console.log(`hint: the simulated car travels ${c.pathLenRatio > 1 ? 'farther' : 'less'} than the recorded one: try "fit" (supplyVoltage, mu) or tools/calibrate.js on the car`);
  if (argv.includes('--json')) console.log(JSON.stringify({ compare: c, track: tr }));
  return c;
}

async function fitCmd() {
  const log = JSON.parse(fs.readFileSync(argv[1], 'utf8'));
  const params = Object.fromEntries(opt('--params', 'supplyVoltage:9.5:12.6').split(',').map(s => { const [k, lo, hi] = s.split(':'); return [k, [+lo, +hi]]; }));
  const cfg = await (await fetch(SIM + '/api/config')).json();
  const base = Object.fromEntries(Object.keys(params).map(k => [k, cfg.car[k] ?? cfg.noise[k]]));
  const r = await DL.fit(log, { params, iters: +opt('--iters', 2), sim: SIM, esp: ESP, base, onStep: (s) => console.log(`  ${JSON.stringify(s.config)} -> ${report(s)}`) });
  console.log(`best ${JSON.stringify(r.params)}: ATE ${(r.ateRmsM * 100).toFixed(1)} cm`);
  if (!argv.includes('--apply')) await fetch(SIM + '/api/config', { method: 'POST', body: JSON.stringify(base) });
  else console.log('applied to the simulator (POST /api/config)');
  return r;
}

const CMDS = { run, mark, replay, fit: fitCmd };
if (!CMDS[cmd]) { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 18).map(l => l.replace(/^\/\/ ?/, '')).join('\n')); process.exit(1); }
CMDS[cmd]().catch((e) => { console.error(e); process.exitCode = 1; });
