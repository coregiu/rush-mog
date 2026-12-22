'use strict';
// Drive logs: what was sent to the car and where it went, in one format for the real car and the
// simulator, so a real drive can be replayed in the simulator and the two trajectories compared.
//
//   {
//     format: 'rushmog-drivelog/1', note, startedAt, source: 'sim' | 'real', esp,
//     commands: [{t, path, body}]            t = s since start; path '/cmd' or '/stop'; body = the /cmd message
//     track:    [{t, x, z, yaw, estimated?}]  pose in the START frame (x forward, z right, yaw deg CCW);
//                                           from odometry (sim: ground truth) or, on a car without
//                                           sensors, the open-loop estimate (estimated: true)
//     marks:    [{t, x, z, yaw, note}]        poses measured by hand (tape measure / floor grid), same frame
//     sim?:     {scene, car, randomization}   simulator conditions when recorded in the simulator
//   }
//
// The comparison only uses trusted poses: track points that are not estimated, and marks.
const fs = require('fs');
const path = require('path');
const { wrapDeg, sleep } = require('./car_io');

const FORMAT = 'rushmog-drivelog/1';

// pose -> start frame of p0 (x forward, z right of the start heading, yaw relative)
function toStartFrame(p0, p) {
  const y = p0.yaw * Math.PI / 180, dx = p.x - p0.x, dz = p.z - p0.z;
  return { x: +(dx * Math.cos(y) - dz * Math.sin(y)).toFixed(4), z: +(dx * Math.sin(y) + dz * Math.cos(y)).toFixed(4), yaw: +wrapDeg(p.yaw - p0.yaw).toFixed(2) };
}

class DriveRecorder {
  // poseFn() -> {x, z, yaw, estimated?}; rateHz: track sampling
  constructor(poseFn, { rateHz = 20 } = {}) { this.poseFn = poseFn; this.rateHz = rateHz; this.log = null; this.timer = null; }
  start(meta = {}) {
    const p0 = this.poseFn();
    this.t0 = performance.now();
    this.p0 = p0;
    this.log = { format: FORMAT, startedAt: new Date().toISOString(), ...meta, start: { x: +p0.x.toFixed(4), z: +p0.z.toFixed(4), yawDeg: +p0.yaw.toFixed(2), estimated: !!p0.estimated },
      commands: [], track: [], marks: [] };
    this.sample();
    this.timer = setInterval(() => this.sample(), 1000 / this.rateHz);
  }
  get active() { return !!this.log; }
  now() { return +((performance.now() - this.t0) / 1000).toFixed(3); }
  sample() {
    const p = this.poseFn();
    this.log.track.push({ t: this.now(), ...toStartFrame(this.p0, p), ...(p.estimated ? { estimated: true } : {}) });
  }
  command(p, body) { if (this.log) this.log.commands.push({ t: this.now(), path: p, body: body || '' }); }
  mark(pose, note) { if (this.log) this.log.marks.push({ t: this.now(), ...pose, note }); }
  stop() {
    if (!this.log) return null;
    clearInterval(this.timer);
    this.sample();
    const log = this.log;
    log.duration = this.now();
    this.log = null;
    return log;
  }
}

function save(log, dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, (name || `drive-${log.startedAt.replace(/[:.]/g, '-')}`) + '.json');
  fs.writeFileSync(f, JSON.stringify(log));
  return f;
}

// trusted reference poses of a log: [{t, x, z, yaw}]
function reference(log) {
  const pts = (log.track || []).filter(p => !p.estimated).concat(log.marks || []);
  return pts.sort((a, b) => a.t - b.t);
}

function poseAtT(track, t) {
  if (!track.length) return null;
  let i = 0;
  while (i < track.length - 1 && track[i + 1].t <= t) i++;
  const a = track[i], b = track[Math.min(i + 1, track.length - 1)];
  if (b === a || b.t <= a.t) return a;
  const k = Math.max(0, Math.min(1, (t - a.t) / (b.t - a.t)));
  return { t, x: a.x + (b.x - a.x) * k, z: a.z + (b.z - a.z) * k, yaw: a.yaw + wrapDeg(b.yaw - a.yaw) * k };
}
const pathLen = (tr) => tr.reduce((s, p, i) => i ? s + Math.hypot(p.x - tr[i - 1].x, p.z - tr[i - 1].z) : 0, 0);

// compare a replayed track with the log's trusted poses
function compare(log, replayTrack) {
  const ref = reference(log);
  if (!ref.length) return { error: 'the log has no trusted poses (track from odometry or hand-measured marks)' };
  const errs = ref.map(r => { const s = poseAtT(replayTrack, r.t); return { t: r.t, pos: Math.hypot(s.x - r.x, s.z - r.z), yaw: Math.abs(wrapDeg(s.yaw - r.yaw)) }; });
  const last = ref[ref.length - 1], sLast = poseAtT(replayTrack, last.t);
  const refLen = pathLen(ref), simLen = pathLen(replayTrack.filter(p => p.t <= last.t + 0.05));
  const rms = Math.sqrt(errs.reduce((s, e) => s + e.pos * e.pos, 0) / errs.length);
  return {
    points: ref.length,
    ateRmsM: +rms.toFixed(4),
    maxErrM: +Math.max(...errs.map(e => e.pos)).toFixed(4),
    finalErrM: +Math.hypot(sLast.x - last.x, sLast.z - last.z).toFixed(4),
    finalYawErrDeg: +Math.abs(wrapDeg(sLast.yaw - last.yaw)).toFixed(2),
    yawErrP50Deg: +errs.map(e => e.yaw).sort((a, b) => a - b)[errs.length >> 1].toFixed(2),
    pathLenRatio: refLen > 0.05 ? +(simLen / refLen).toFixed(3) : null, // > 1: the simulated car goes farther
    final: { ref: last, sim: sLast && { x: +sLast.x.toFixed(3), z: +sLast.z.toFixed(3), yaw: +sLast.yaw.toFixed(1) } },
  };
}

// --------------------------------------------------------------- simulator replay
// Replays the log's commands into the simulator's ESP32 (same HTTP path, same timing) from the
// same start pose; returns the simulated track in the start frame.
async function replayInSim(log, { sim = 'http://127.0.0.1:8000', esp = 'http://127.0.0.1:8001', config = null, start = null, scene = null } = {}) {
  const post = (p, b) => fetch(sim + p, { method: 'POST', body: JSON.stringify(b || {}) }).then(r => r.json());
  const odom = async () => (await fetch(sim + '/api/odom')).json();
  const sendEsp = (p, body) => fetch(esp + p, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: body || '' }).catch(() => {});
  await sendEsp('/cmd', 'stick:left-analog:stop:0');
  await sendEsp('/cmd', 'button:select:down');
  const sc = scene || (log.sim && log.sim.scene) || 'test_track';
  const cur = (await (await fetch(sim + '/api/scene')).json()).scene.name;
  if (cur !== sc) await post('/api/scene', { name: sc });
  if (config) await post('/api/config', config);
  // same start pose as the recording when it was made in the simulator; a real car's log starts
  // at its own origin, replayed in the middle of the test track
  const st = start || (log.sim && log.sim.start) || (log.source === 'sim' && log.start && !log.start.estimated ? log.start : null) || { x: -1.5, z: 0, yawDeg: 0 };
  await post('/api/reset', st);
  await sleep(400);
  const p0 = await odom();
  const track = [];
  let done = false;
  const sampler = (async () => {
    const t0 = performance.now();
    while (!done) {
      const o = await odom();
      track.push({ t: +((performance.now() - t0) / 1000).toFixed(3), ...toStartFrame(p0, o) });
      await sleep(25);
    }
  })();
  const t0 = performance.now();
  for (const c of log.commands) {
    const wait = c.t * 1000 - (performance.now() - t0);
    if (wait > 0) await sleep(wait);
    sendEsp(c.path, c.body); // not awaited: keep the timing even if a request is slow
  }
  const end = (log.duration || (log.commands.length ? log.commands[log.commands.length - 1].t : 0)) + 0.6;
  const rest = end * 1000 - (performance.now() - t0);
  if (rest > 0) await sleep(rest);
  done = true;
  await sampler;
  await sendEsp('/cmd', 'stick:left-analog:stop:0');
  return track;
}

// coordinate search over simulator parameters (POST /api/config keys) to make the replay match
// the log; each evaluation is one real-time replay
async function fit(log, { params = { supplyVoltage: [9.5, 12.6] }, iters = 3, sim, esp, onStep = () => {}, base = {} } = {}) {
  const names = Object.keys(params);
  const cur = Object.fromEntries(names.map(k => [k, base[k] ?? (params[k][0] + params[k][1]) / 2]));
  const evalAt = async (cfg) => { const tr = await replayInSim(log, { sim, esp, config: cfg }); const c = compare(log, tr); onStep({ config: { ...cfg }, ...c }); return c.ateRmsM; };
  let best = await evalAt(cur);
  for (let it = 0; it < iters; it++) {
    for (const k of names) {
      const [lo, hi] = params[k];
      const step = (hi - lo) / Math.pow(3, it + 1);
      for (const dir of [-1, 1]) {
        for (let tries = 0; tries < 4; tries++) {
          const v = Math.max(lo, Math.min(hi, cur[k] + dir * step));
          if (v === cur[k]) break;
          const e = await evalAt({ ...cur, [k]: v });
          if (e < best - 0.002) { best = e; cur[k] = +v.toFixed(4); } else break;
        }
      }
    }
  }
  return { params: cur, ateRmsM: best };
}

// scripted drives for collecting comparison data on the real car (all start with a firmware
// reset 'J'; times in s)
const SCRIPTS = {
  square: [[0, 'button:select:down'], [0.2, 'stick:left-analog:up:6'], [1.2, 'stick:left-analog:stop:0'], [1.7, 'button:r2:down'], [2.05, 'stick:left-analog:stop:0'],
    [2.6, 'stick:left-analog:up:6'], [3.6, 'stick:left-analog:stop:0'], [4.1, 'button:r2:down'], [4.45, 'stick:left-analog:stop:0'],
    [5.0, 'stick:left-analog:up:6'], [6.0, 'stick:left-analog:stop:0']],
  mecanum: [[0, 'button:select:down'], [0.2, 'stick:left-analog:up:5'], [1.0, 'stick:left-analog:right:5'], [1.8, 'stick:left-analog:uprt:7'],
    [2.6, 'stick:left-analog:down:5'], [3.4, 'stick:left-analog:left:7'], [4.2, 'stick:left-analog:stop:0']],
  speeds: [[0, 'button:select:down'], [0.2, 'stick:left-analog:up:3'], [1.2, 'stick:left-analog:up:6'], [2.0, 'stick:left-analog:up:9'], [2.6, 'stick:left-analog:stop:0'],
    [3.2, 'stick:left-analog:down:9'], [3.8, 'stick:left-analog:down:4'], [4.8, 'stick:left-analog:stop:0']],
};

module.exports = { FORMAT, DriveRecorder, save, reference, compare, replayInSim, fit, toStartFrame, poseAtT, SCRIPTS };
