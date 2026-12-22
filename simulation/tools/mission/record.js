#!/usr/bin/env node
'use strict';
// Record an agent mission for the first-person video (render.js turns it into a .webm).
//
//   node tools/mission/record.js --task tools/mission/tasks/park_patrol.json [--profile claude-cli] [--out recordings/mission_x]
//
// While the task runs this only listens (cheap, so the 1 kHz simulation is not disturbed):
//   hub ws (?role=viewer)   scene, car + object poses (~60 Hz, kept at 30 Hz), HUD state (10 Hz)
//   agent SSE /events       every planning call (prompt, streamed answer, timing, tokens), skill start / end
//   ESP32 MJPEG :8080       the camera frames the car really sends (what a phone or the agent gets)
//   /api/metrics (2 Hz)     physics step, clock, latencies, camera fps
// The video itself is rendered afterwards from these poses (render.js), at full resolution.
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..', '..');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const HUB = arg('--hub', 'http://127.0.0.1:8000');
const ESP_STREAM = arg('--stream', 'http://127.0.0.1:8080/stream');
const task = JSON.parse(fs.readFileSync(arg('--task', path.join(__dirname, 'tasks', 'park_patrol.json')), 'utf8'));
const profile = arg('--profile', task.profile || 'claude-cli');
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const OUT = path.resolve(arg('--out', path.join(ROOT, 'recordings', `mission_${stamp}`)));
fs.mkdirSync(path.join(OUT, 'sensor'), { recursive: true });

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const api = async (p, body) => {
  const r = await fetch(HUB + p, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  return r.json();
};

const T0 = Date.now();
const now = () => Date.now() - T0;
const rec = { format: 'rushmog-mission/1', task, profile, startedAt: new Date(T0).toISOString(), scene: null, car: null,
  poses: [], huds: [], events: [], metrics: [], sensor: [], result: null };

// ------------------------------------------------------------------ hub viewer socket
function listenHub() {
  const ws = new WebSocket(HUB.replace(/^http/, 'ws') + '/ws?role=viewer');
  let lastPose = -1e9;
  const lastObj = {};
  ws.onmessage = (ev) => {
    if (typeof ev.data !== 'string') return;
    const m = JSON.parse(ev.data);
    const t = now();
    if (m.type === 'hello' || m.type === 'scene') { rec.scene = m.scene; rec.car = m.car || rec.car; }
    else if (m.type === 'pose') {
      if (t - lastPose < 33) return;
      lastPose = t;
      // objects only when they moved (most sleep for the whole mission)
      const o = {};
      for (const [id, p] of Object.entries(m.o || {})) {
        const k = p.pos.map(v => v.toFixed(3)).join(',') + p.quat.map(v => v.toFixed(3)).join(',');
        if (lastObj[id] !== k) { lastObj[id] = k; o[id] = { pos: p.pos.map(v => +v.toFixed(4)), quat: p.quat.map(v => +v.toFixed(4)) }; }
      }
      rec.poses.push({ t, simTime: +m.simTime.toFixed(3), car: { p: m.car.p.map(v => +v.toFixed(4)), q: m.car.q.map(v => +v.toFixed(5)), wa: m.car.wa.map(v => +v.toFixed(3)) }, o });
    } else if (m.type === 'hud') {
      const s = m.state, c = s.car;
      rec.huds.push({ t, simTime: s.simTime ?? s.time, car: { pos: c.pos, yaw: c.yaw, speed: c.speed, velCar: c.velCar, yawRate: c.yawRate, blocked: c.blocked, contacts: c.contacts,
        ground: c.ground, pitchDeg: c.pitchDeg, rollDeg: c.rollDeg, odometer: c.odometer, wheels: (c.wheels || []).map(w => ({ rpm: w.rpm, duty: w.duty, mode: w.mode, slip: w.slip })) },
        io: s.io, battery: s.battery });
    }
  };
  return ws;
}

// ------------------------------------------------------------------ agent events (SSE)
function listenAgent() {
  const ctl = new AbortController();
  (async () => {
    const r = await fetch(HUB + '/api/agent/events', { signal: ctl.signal });
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const data = block.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n');
        if (!data) continue;
        try { const e = JSON.parse(data); rec.events.push({ ...e, taskT: e.t, t: now() }); } catch { /* keep-alive */ }
      }
    }
  })().catch(() => {});
  return ctl;
}

// ------------------------------------------------------------------ ESP32 MJPEG stream
function listenStream() {
  let stop = false, req = null, n = 0;
  const go = () => {
    if (stop) return;
    req = http.get(ESP_STREAM, (res) => {
      let buf = Buffer.alloc(0);
      res.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        for (;;) {
          const a = buf.indexOf(Buffer.from([0xff, 0xd8])), b = a >= 0 ? buf.indexOf(Buffer.from([0xff, 0xd9]), a + 2) : -1;
          if (a < 0 || b < 0) break;
          const jpg = buf.subarray(a, b + 2);
          const file = `sensor/${String(n++).padStart(5, '0')}.jpg`;
          fs.writeFileSync(path.join(OUT, file), jpg);
          rec.sensor.push({ t: now(), file });
          buf = buf.subarray(b + 2);
        }
      });
      res.on('end', () => setTimeout(go, 300));
    });
    req.on('error', () => setTimeout(go, 500));
  };
  go();
  return { close: () => { stop = true; if (req) req.destroy(); } };
}

(async () => {
  // set the stage
  if (task.scene) {
    const cur = await api('/api/scene');
    if (cur.scene.name !== task.scene) await api('/api/scene', { name: task.scene });
  }
  await api('/api/randomize', { reset: true }).catch(() => {});
  await api('/api/reset', { x: task.start[0], z: task.start[1], yawDeg: task.start[2], scene: true });
  await api('/api/agent/profile', { name: profile });
  if (task.perception) await api('/api/agent/perception', task.perception);
  await sleep(1500);

  const ws = listenHub();
  const sse = listenAgent();
  const cam = listenStream();
  const mt = setInterval(async () => { try { const m = await api('/api/metrics'); rec.metrics.push({ t: now(), ...m }); } catch { /* hub busy */ } }, 500);
  await sleep(2000); // lead-in
  rec.taskStartT = now();
  console.log(`mission: "${task.title}" with ${profile}; recording to ${OUT}`);
  const result = await api('/api/agent/run', { instruction: task.instruction, profile, maxRounds: task.maxRounds || 10, wait: true });
  rec.taskEndT = now();
  rec.result = result;
  console.log(`${result.ok ? 'DONE' : 'NOT DONE'} in ${(result.stats.totalMs / 1000).toFixed(1)} s, ${result.stats.llmCalls} model calls, ${result.steps.length} skills: ${result.summary}`);
  await sleep(2500); // tail
  clearInterval(mt); cam.close(); sse.abort(); ws.close();
  rec.endT = now();
  fs.writeFileSync(path.join(OUT, 'mission.json'), JSON.stringify(rec));
  console.log(`${rec.poses.length} poses, ${rec.huds.length} HUD states, ${rec.events.length} agent events, ${rec.sensor.length} camera frames -> ${path.join(OUT, 'mission.json')}`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
