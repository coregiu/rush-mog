'use strict';
// Car I/O for the agent: the only place that talks to the car.
//
//   actuation  -> ESP32 firmware HTTP (/cmd, /stop): same path as the phone page, so
//                 pointing ESP_URL at a real car drives the real car.
//   sensing    -> a pose/odometry source.  In the simulator the hub pushes ground truth
//                 (pose, yaw rate, front ToF, blocked, contacts) at 100 Hz over
//                 ws://SIM/ws?role=agent.  On a real car without encoders/IMU there is no
//                 source yet: skills then fall back to the calibrated open-loop model
//                 (dead reckoning from the commands sent), see DeadReckoning below.
//   perception -> sim: /api/detect?model=none (renderer ground truth, ~1 frame) or coco-ssd;
//                 real car: a JPEG from the MJPEG stream for a VLM.
const http = require('http');

const STICK = { forward: 'up', backward: 'down', left: 'left', right: 'right',
  forward_left: 'uple', forward_right: 'uprt', backward_left: 'dnle', backward_right: 'dnrt' };
// unit vector of each stick direction in the car frame (x forward, z right)
const DIR_VEC = { forward: [1, 0], backward: [-1, 0], left: [0, -1], right: [0, 1],
  forward_left: [Math.SQRT1_2, -Math.SQRT1_2], forward_right: [Math.SQRT1_2, Math.SQRT1_2],
  backward_left: [-Math.SQRT1_2, -Math.SQRT1_2], backward_right: [-Math.SQRT1_2, Math.SQRT1_2] };

// Open-loop model measured in the simulator (smooth floor, 12 V).  speed[level] m/s,
// spin[level] deg/s.  Real car: re-measure and put the numbers in agent/config.json.
const DEFAULT_MODEL = {
  speed: [0, 0.14, 0.28, 0.43, 0.58, 0.73, 0.88, 1.03, 1.19, 1.34],
  spin: [0, 37, 75, 113, 150, 193, 230, 270, 310, 354],
  coastLin: 0.19,   // s: distance travelled after "stop" ~= v * coastLin
  coastLinByLevel: [0.1, 0.1, 0.1, 0.11, 0.12, 0.13, 0.135, 0.15, 0.165, 0.183], // measured, all directions
  coastAng: 0.085,  // s: angle turned after "stop" ~= yawRate * coastAng
};

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const wrapDeg = (d) => { d = ((d + 180) % 360 + 360) % 360 - 180; return d === -180 ? 180 : d; };

class CarIO {
  constructor(opt = {}) {
    this.esp = new URL(opt.espUrl || process.env.ESP_URL || 'http://127.0.0.1:8001');
    this.sim = opt.simUrl === null ? null : (opt.simUrl || process.env.SIM_URL || 'http://127.0.0.1:8000');
    this.streamUrl = opt.streamUrl || process.env.STREAM_URL || 'http://127.0.0.1:8080';
    this.model = { ...DEFAULT_MODEL, ...(opt.model || {}) };
    this.agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
    this.odom = null;           // latest pose sample {t, x, z, yaw (deg), yawRate (deg/s), vf, vr, speed, blocked, tof, contacts}
    this.odomListeners = new Set();
    this.level = null;          // last PWM level the firmware was given (spin speed follows it)
    this.motion = 'stop';       // what the car is doing now, for logging / dead reckoning
    this.cmdLog = [];           // [{t, msg, ms}] last commands, for latency stats
    this.dr = new DeadReckoning(this.model);
    this.ws = null;
    this.closed = false;
  }

  // ------------------------------------------------------------ sensing
  async connect() {
    if (!this.sim) return false;
    const url = this.sim.replace(/^http/, 'ws') + '/ws?role=agent';
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
      let ws;
      try { ws = new WebSocket(url); } catch { return finish(false); }
      this.ws = ws;
      const to = setTimeout(() => finish(false), 3000);
      ws.onmessage = (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.type !== 'odom') return;
        m.rx = performance.now();
        this.odom = m;
        for (const f of this.odomListeners) f(m);
        clearTimeout(to);
        finish(true);
      };
      ws.onerror = () => finish(false);
      ws.onclose = () => {
        this.ws = null;
        if (!this.closed) setTimeout(() => this.connect(), 1000); // hub restarted: reconnect
        finish(false);
      };
    });
  }
  get hasPose() { return !!(this.odom && this.ws && Date.now() - this.odom.wall < 500); }
  // current pose: latest sample extrapolated with its velocities to "now" (samples can arrive
  // late or in bursts when the host is loaded), otherwise dead reckoning
  pose() {
    if (!this.hasPose) return this.dr.pose();
    const o = this.odom;
    const dt = Math.min(0.3, (performance.now() - o.rx) / 1000);
    if (dt < 0.002) return o;
    const y = o.yaw * Math.PI / 180;
    return { ...o, x: o.x + dt * (o.vf * Math.cos(y) + o.vr * Math.sin(y)), z: o.z + dt * (-o.vf * Math.sin(y) + o.vr * Math.cos(y)),
      yaw: wrapDeg(o.yaw + o.yawRate * dt), extrapolatedMs: Math.round(dt * 1000) };
  }
  // control tick: the next odometry sample or `ms`, whichever comes first
  nextSample(ms = 10) {
    if (!this.hasPose) return sleep(ms);
    return new Promise((r) => {
      const f = () => { this.odomListeners.delete(f); clearTimeout(t); r(); };
      const t = setTimeout(f, ms);
      this.odomListeners.add(f);
    });
  }
  close() { this.closed = true; try { this.ws && this.ws.close(); } catch { /* ignore */ } this.agent.destroy(); }

  // ------------------------------------------------------------ actuation
  espPost(p, body) {
    return new Promise((resolve, reject) => {
      const t0 = performance.now();
      const r = http.request({ host: this.esp.hostname, port: this.esp.port || 80, path: p, method: 'POST', agent: this.agent,
        headers: { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
        res.resume();
        res.on('end', () => {
          const ms = performance.now() - t0;
          this.cmdLog.push({ t: Date.now(), msg: body || p, ms });
          if (this.cmdLog.length > 200) this.cmdLog.shift();
          res.statusCode === 200 ? resolve(ms) : reject(new Error(`ESP ${p} -> ${res.statusCode}`));
        });
      });
      r.on('error', reject);
      r.setTimeout(2000, () => r.destroy(new Error('ESP timeout')));
      r.end(body);
    });
  }
  cmd(msg) { return this.espPost('/cmd', msg); }

  async drive(dir, level) {
    level = Math.max(1, Math.min(9, Math.round(level)));
    await this.cmd(`stick:left-analog:${STICK[dir]}:${level}`);
    this.level = level;
    this.motion = dir;
    this.dr.command({ kind: 'drive', dir, level });
  }
  // spin on the spot; dir 'left' = counter-clockwise (heading increases)
  async spin(dir, level) {
    level = Math.max(1, Math.min(9, Math.round(level)));
    if (this.level !== level) {
      // the spin keys use the firmware's current PWM level, which only a stick command sets;
      // the stick command is overridden ~10 ms later by the spin key (a few mm of creep).
      await this.cmd(`stick:left-analog:up:${level}`);
      this.level = level;
    }
    await this.cmd(`button:${dir === 'left' ? 'r2' : 'l2'}:down`);
    this.motion = 'spin_' + dir;
    this.dr.command({ kind: 'spin', dir, level });
  }
  // firmware micro-trim (PS2 square/circle): 'left' slows the left side, 'right' the right side,
  // 'none' restores.  A new drive command also clears it.
  async trim(side) {
    await this.cmd(side === 'left' ? 'button:square:down' : side === 'right' ? 'button:circle:down' : 'button:square:up');
  }
  async stop() {
    this.motion = 'stop';
    this.dr.command({ kind: 'stop' });
    try { await this.cmd('stick:left-analog:stop:0'); } catch { await this.espPost('/stop', ''); }
  }
  async hardStop() { this.motion = 'stop'; this.dr.command({ kind: 'stop' }); await this.espPost('/stop', ''); }
  cmdLatency() {
    const v = this.cmdLog.slice(-50).map(c => c.ms).sort((a, b) => a - b);
    return v.length ? { n: v.length, p50: +v[v.length >> 1].toFixed(1), max: +v[v.length - 1].toFixed(1) } : null;
  }

  // ------------------------------------------------------------ perception
  // objects in view: [{label, id, distance (m), bearingDeg (+ = left)}]
  async look(opt = {}) {
    if (!this.sim) return { objects: [], note: 'no detector on the real car: use snapshot' };
    const q = opt.coco ? `minScore=${opt.minScore ?? 0.4}` : 'model=none';
    const r = await fetch(`${this.sim}/api/detect?${q}`);
    const d = await r.json();
    if (d.error) throw new Error(d.error);
    // bearing + = left of the camera axis (same sense as heading)
    const objects = (d.groundTruth || []).map(o => ({ id: o.id, label: o.label, distance: +o.distance.toFixed(2), bearingDeg: +o.bearingDeg.toFixed(1) }));
    return { objects, detections: d.detections || [], ms: d.ms };
  }
  async snapshot() {
    if (this.sim) {
      const r = await fetch(`${this.sim}/api/camera.jpg`);
      if (r.ok) return Buffer.from(await r.arrayBuffer());
    }
    return grabMjpegFrame(this.streamUrl + '/stream');
  }
  async simReset(b) {
    if (!this.sim) throw new Error('not a simulator');
    const r = await fetch(`${this.sim}/api/reset`, { method: 'POST', body: JSON.stringify(b || {}) });
    this.dr.reset();
    return r.json();
  }
}

// Open-loop pose estimate from the commands sent (no sensors on the stock car).
class DeadReckoning {
  constructor(model) { this.model = model; this.reset(); }
  reset() { this.x = 0; this.z = 0; this.yaw = 0; this.cur = { kind: 'stop' }; this.t = performance.now(); }
  integrate() {
    const now = performance.now(), dt = (now - this.t) / 1000;
    this.t = now;
    const c = this.cur;
    if (c.kind === 'drive') {
      const v = this.model.speed[c.level], [fx, fz] = DIR_VEC[c.dir], y = this.yaw * Math.PI / 180;
      // world: x forward at yaw 0, z right; yaw counter-clockwise seen from above (rotation about +y):
      // car forward = (cos y, -sin y), car right = (sin y, cos y) in (x, z)
      this.x += v * dt * (fx * Math.cos(y) + fz * Math.sin(y));
      this.z += v * dt * (-fx * Math.sin(y) + fz * Math.cos(y));
    } else if (c.kind === 'spin') {
      this.yaw = wrapDeg(this.yaw + (c.dir === 'left' ? 1 : -1) * this.model.spin[c.level] * dt);
    }
  }
  command(c) { this.integrate(); this.cur = c; }
  pose() {
    this.integrate();
    const c = this.cur;
    const yawRate = c.kind === 'spin' ? (c.dir === 'left' ? 1 : -1) * this.model.spin[c.level] : 0;
    const v = c.kind === 'drive' ? this.model.speed[c.level] : 0;
    return { t: this.t, x: this.x, z: this.z, yaw: this.yaw, yawRate, vf: c.kind === 'drive' ? v * DIR_VEC[c.dir][0] : 0,
      vr: c.kind === 'drive' ? v * DIR_VEC[c.dir][1] : 0, speed: v, blocked: false, tof: null, contacts: [], estimated: true };
  }
}

async function grabMjpegFrame(url) {
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetch(url, { signal: ctl.signal });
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

module.exports = { CarIO, STICK, DIR_VEC, DEFAULT_MODEL, wrapDeg, sleep, grabMjpegFrame };
