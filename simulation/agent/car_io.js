'use strict';
// Car I/O for the agent: the only place that talks to the car.  Three parts, each with a
// simulator and a real-car implementation behind the same interface, so the skills do not know
// which car they drive:
//
//   actuator    EspHttpActuator: ESP32 firmware HTTP (/cmd, /stop), the same path as the phone
//               page; pointing espUrl at a real car drives the real car.  A failed stop is retried
//               in the background until it gets through (the stock firmware keeps the last motion
//               command alive, so after a Wi-Fi drop the car would otherwise drive on).
//   odometry    WsOdometry: a WebSocket that pushes pose samples (schema below).  The simulator
//               serves it at ws://SIM/ws?role=agent (100 Hz); a real car with an IMU / wheel
//               encoders provides the same schema at its own URL (config "odometry").
//               Without one: DeadReckoning from the commands sent + the calibrated speed model
//               (tools/calibrate.js), i.e. open loop.
//   camera      FrameSource on the ESP32 MJPEG /stream (both); perception in vision/perception.js.
//
// Odometry sample schema (one JSON object per message, type "odom"):
//   { type:'odom', wall: ms epoch, x, z (m, world), yaw (deg, CCW +), yawRate (deg/s), vf, vr (m/s, car
//     frame forward / right), speed, blocked?, tilted?, tof? (m to the obstacle ahead, null = none), contacts? [] }
const http = require('http');

const STICK = { forward: 'up', backward: 'down', left: 'left', right: 'right',
  forward_left: 'uple', forward_right: 'uprt', backward_left: 'dnle', backward_right: 'dnrt' };
// unit vector of each stick direction in the car frame (x forward, z right)
const DIR_VEC = { forward: [1, 0], backward: [-1, 0], left: [0, -1], right: [0, 1],
  forward_left: [Math.SQRT1_2, -Math.SQRT1_2], forward_right: [Math.SQRT1_2, Math.SQRT1_2],
  backward_left: [-Math.SQRT1_2, -Math.SQRT1_2], backward_right: [-Math.SQRT1_2, Math.SQRT1_2] };

// Open-loop model measured in the simulator (smooth floor, 12 V).  speed[level] m/s (driving
// forward), spin[level] deg/s.  Real car: run tools/calibrate.js, it writes agent/config.json.
const DEFAULT_MODEL = {
  speed: [0, 0.14, 0.28, 0.43, 0.58, 0.73, 0.88, 1.03, 1.19, 1.34],
  spin: [0, 37, 75, 113, 150, 193, 230, 270, 310, 354],
  strafeScale: 1,   // sideways speed / forward speed at the same level (mecanum rollers lose some)
  diagScale: 1,     // diagonal speed / forward speed
  coastLin: 0.19,   // s: distance travelled after "stop" ~= v * coastLin
  coastLinByLevel: [0.1, 0.1, 0.1, 0.11, 0.12, 0.13, 0.135, 0.15, 0.165, 0.183], // measured, all directions
  coastAng: 0.085,  // s: angle turned after "stop" ~= yawRate * coastAng
};
// The same car as tools/calibrate.js measures it, for driving without odometry: here "coast" is the
// distance gained after the stop minus the distance lost while speeding up, so it is close to 0
// (with the constants above a 1 m move would end 0.2 m short).
const OPEN_LOOP_MODEL = {
  speed: [0, 0.136, 0.272, 0.423, 0.574, 0.742, 0.909, 1.065, 1.22, 1.376],
  spin: [0, 36.4, 72.7, 112.8, 153, 192.8, 232.6, 277.9, 323.1, 368.4],
  strafeScale: 0.96, diagScale: 0.71, backwardScale: 0.975,
  coastLin: 0.02, coastLinByLevel: [0.1, 0.05, 0.1, 0.083, 0.065, 0.043, 0.02, 0.02, 0.02, 0.02],
  coastAng: 0.036, spinCoast: { 2: 0.052, 4: 0.037, 6: 0.037, 9: 0.02 },
};
// model speed for a stick direction
function speedFor(model, dir, level) {
  const v = model.speed[level] || 0;
  if (dir === 'left' || dir === 'right') return v * (model.strafeScale ?? 1);
  if (dir !== 'forward' && dir !== 'backward') return v * (model.diagScale ?? 1);
  return dir === 'backward' ? v * (model.backwardScale ?? 1) : v;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const wrapDeg = (d) => { d = ((d + 180) % 360 + 360) % 360 - 180; return d === -180 ? 180 : d; };

// ------------------------------------------------------------------ actuator
class EspHttpActuator {
  constructor(url, { timeoutMs = 900 } = {}) {
    this.url = new URL(url);
    this.timeoutMs = timeoutMs;
    this.agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
    this.log = [];              // [{t, msg, ms}] last commands, for latency stats
    this.failures = 0;          // consecutive failed requests
    this.lastOk = Date.now();
    this.stopPending = false;   // a stop that has not reached the car yet
    this.events = null;         // optional callback(ev) for link events
  }
  post(p, body) {
    return new Promise((resolve, reject) => {
      const t0 = performance.now();
      const r = http.request({ host: this.url.hostname, port: this.url.port || 80, path: p, method: 'POST', agent: this.agent,
        headers: { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
        res.resume();
        res.on('end', () => {
          const ms = performance.now() - t0;
          this.log.push({ t: Date.now(), msg: body || p, ms });
          if (this.log.length > 200) this.log.shift();
          if (res.statusCode === 200) { this.ok(); resolve(ms); } else { this.fail(); reject(new Error(`ESP ${p} -> ${res.statusCode}`)); }
        });
      });
      r.on('error', (e) => { this.fail(); reject(e); });
      r.setTimeout(this.timeoutMs, () => r.destroy(new Error(`ESP ${p} timeout (${this.timeoutMs} ms): Wi-Fi link down?`)));
      r.end(body);
    });
  }
  ok() { if (this.failures >= 2 && this.events) this.events({ type: 'link', up: true, afterMs: Date.now() - this.lastOk }); this.failures = 0; this.lastOk = Date.now(); }
  fail() { this.failures++; if (this.failures === 2 && this.events) this.events({ type: 'link', up: false }); }
  get linkUp() { return this.failures < 2; }
  // keep sending stop until one gets through (background); resolves when it did
  latchStop() {
    if (this.stopPending) return this.stopPending;
    this.stopPending = (async () => {
      for (let i = 0; ; i++) {
        try { await this.post('/stop', ''); break; } catch { await sleep(Math.min(300, 50 * (i + 1))); }
      }
      // requests sent during the outage are still in flight (TCP retransmits them when the link
      // returns) and may reach the ESP32 after this stop, restarting the motors: stop once more
      for (const ms of [300, 600]) { await sleep(ms); try { await this.post('/stop', ''); } catch { /* next */ } }
      this.stopPending = false;
      if (this.events) this.events({ type: 'stop_delivered' });
    })();
    return this.stopPending;
  }
  // link heartbeat: GET /status every 2 s, so link quality (round trips) and outages are known
  // before a skill starts, not discovered by its first late stop
  startProbe(ms = 2000) {
    if (this.probe) return;
    this.probe = setInterval(() => {
      if (this.log.length && Date.now() - this.log[this.log.length - 1].t < ms / 2) return; // traffic is measuring it already
      const t0 = performance.now();
      // its own short connection: the ESP32 web server serves one client at a time, an idle
      // keep-alive connection left open by the probe would make other clients wait
      const r = http.get({ host: this.url.hostname, port: this.url.port || 80, path: '/status', agent: false, headers: { Connection: 'close' } }, (res) => {
        res.resume();
        res.on('end', () => { this.log.push({ t: Date.now(), msg: 'probe', ms: performance.now() - t0 }); if (this.log.length > 200) this.log.shift(); this.ok(); });
      });
      r.on('error', () => this.fail());
      r.setTimeout(this.timeoutMs, () => r.destroy(new Error('probe timeout')));
    }, ms);
    this.probe.unref();
  }
  latency() {
    const v = this.log.slice(-50).map(c => c.ms).sort((a, b) => a - b);
    return v.length ? { n: v.length, p50: +v[v.length >> 1].toFixed(1), max: +v[v.length - 1].toFixed(1) } : null;
  }
  close() { clearInterval(this.probe); this.agent.destroy(); }
}

// ------------------------------------------------------------------ odometry
class WsOdometry {
  constructor(url, name) {
    this.url = url;
    this.name = name || url;
    this.odom = null;           // latest sample (+ rx: performance.now() at receipt)
    this.hist = [];             // recent samples, for poseAt()
    this.listeners = new Set();
    this.ws = null;
    this.closed = false;
  }
  connect() {
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
      let ws;
      try { ws = new WebSocket(this.url); } catch { return finish(false); }
      this.ws = ws;
      const to = setTimeout(() => finish(false), 3000);
      ws.onmessage = (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.type !== 'odom') return;
        m.rx = performance.now();
        this.odom = m;
        this.hist.push(m); if (this.hist.length > 300) this.hist.shift(); // ~3 s at 100 Hz
        for (const f of this.listeners) f(m);
        clearTimeout(to);
        finish(true);
      };
      ws.onerror = () => finish(false);
      ws.onclose = () => {
        this.ws = null;
        if (!this.closed) setTimeout(() => this.connect(), 1000); // source restarted: reconnect
        finish(false);
      };
    });
  }
  // fresh = a sample in the last 500 ms (a stalled stream is not a pose)
  get fresh() { return !!(this.odom && this.ws && performance.now() - this.odom.rx < 500); }
  close() { this.closed = true; try { this.ws && this.ws.close(); } catch { /* ignore */ } }
}

class CarIO {
  // opt: espUrl, simUrl (null = no simulator), streamUrl, odometry ('sim' | 'none' | ws://... URL),
  //      model (open-loop speed model), cmdTimeoutMs
  constructor(opt = {}) {
    this.sim = opt.simUrl === null ? null : (opt.simUrl || process.env.SIM_URL || 'http://127.0.0.1:8000');
    this.streamUrl = opt.streamUrl || process.env.STREAM_URL || (opt.espUrl ? `${new URL(opt.espUrl).protocol}//${new URL(opt.espUrl).hostname}:8080` : 'http://127.0.0.1:8080');
    this.act = new EspHttpActuator(opt.espUrl || process.env.ESP_URL || 'http://127.0.0.1:8001', { timeoutMs: opt.cmdTimeoutMs || 900 });
    this.esp = this.act.url;
    this.odometryKind = opt.odometry || (this.sim ? 'sim' : 'none');
    // 'full': use the odometry source; 'legacy' = the car as sold: it reports nothing back (no pose,
    // no speed, no "blocked", no distance sensor), so there is only the camera and the speed model
    this.carMode = opt.carMode === 'legacy' || this.odometryKind === 'none' ? 'legacy' : 'full';
    this.ownModel = opt.model || {}; // the calibration of this car goes before the built-in numbers
    this.model = this.makeModel();
    this.odo = this.makeOdometry();
    this.level = null;          // last PWM level the firmware was given (spin speed follows it)
    this.motion = 'stop';       // what the car is doing now, for logging / dead reckoning
    this.dr = new DeadReckoning(this.model);
    this.frames = new FrameSource(this.streamUrl + '/stream', opt.camLatencyMs ?? 60);
    this.perception = null;     // set by the owner (vision/perception.js)
    this.recorder = null;       // drive log recorder (tools/drive_log.js), optional
  }
  makeModel() { return { ...DEFAULT_MODEL, ...(this.carMode === 'legacy' ? OPEN_LOOP_MODEL : {}), ...this.ownModel }; }
  makeOdometry() {
    const od = this.odometryKind;
    return this.carMode === 'legacy' || od === 'none' ? null : new WsOdometry(od === 'sim' ? this.sim.replace(/^http/, 'ws') + '/ws?role=agent' : od, od === 'sim' ? 'simulator' : od);
  }
  // switch while running; the open-loop pose starts again at 0, 0, heading 0
  async setCarMode(mode) {
    if (mode !== 'legacy' && mode !== 'full') throw new Error('mode must be legacy or full');
    if (mode === 'full' && this.odometryKind === 'none') throw new Error('no odometry source configured: this car can only run in legacy mode');
    if (this.odo) this.odo.close();
    this.carMode = mode;
    this.odo = this.makeOdometry();
    this.model = this.dr.model = this.makeModel();
    this.dr.reset();
    await this.connect();
    return this.carMode;
  }
  get cmdLog() { return this.act.log; }
  backendInfo() {
    return { actuator: `ESP32 HTTP ${this.act.url.origin}`, odometry: this.odo ? `${this.odo.name}${this.hasPose ? '' : ' (no samples)'}` : 'none: open-loop model',
      camera: this.streamUrl + '/stream', simulator: this.sim || null, link: this.act.linkUp ? 'up' : 'DOWN', stopPending: !!this.act.stopPending };
  }

  // ------------------------------------------------------------ sensing
  async connect() { return this.odo ? this.odo.connect() : false; }
  get hasPose() { return !!(this.odo && this.odo.fresh); }
  // current pose: latest sample extrapolated with its velocities to "now" (samples can arrive
  // late or in bursts when the host is loaded), otherwise dead reckoning
  pose() {
    if (!this.hasPose) return this.dr.pose();
    const o = this.odo.odom;
    // keep dead reckoning on the last measured pose, so it carries on from there if the stream stops
    this.dr.x = o.x; this.dr.z = o.z; this.dr.yaw = o.yaw; this.dr.t = o.rx;
    const dt = Math.min(0.3, (performance.now() - o.rx) / 1000);
    if (dt < 0.002) return o;
    const y = o.yaw * Math.PI / 180;
    return { ...o, x: o.x + dt * (o.vf * Math.cos(y) + o.vr * Math.sin(y)), z: o.z + dt * (-o.vf * Math.sin(y) + o.vr * Math.cos(y)),
      yaw: wrapDeg(o.yaw + o.yawRate * dt), extrapolatedMs: Math.round(dt * 1000) };
  }
  // pose at an earlier moment (performance.now() time base), e.g. when a camera frame was taken
  poseAt(t) {
    if (!this.hasPose || !this.odo.hist.length) return this.dr.poseAt(t);
    const hist = this.odo.hist;
    let best = hist[hist.length - 1];
    if (t >= best.rx) return this.pose();
    for (let i = hist.length - 1; i >= 0; i--) { if (hist[i].rx <= t) { best = hist[i]; break; } best = hist[i]; }
    return best;
  }
  // control tick: the next odometry sample or `ms`, whichever comes first
  nextSample(ms = 10) {
    if (!this.hasPose) return sleep(ms);
    return new Promise((r) => {
      const f = () => { this.odo.listeners.delete(f); clearTimeout(t); r(); };
      const t = setTimeout(f, ms);
      this.odo.listeners.add(f);
    });
  }
  close() { this.frames.close(); if (this.odo) this.odo.close(); this.act.close(); }

  // ------------------------------------------------------------ actuation
  espPost(p, body) { if (this.recorder) this.recorder.command(p, body); return this.act.post(p, body); }
  async cmd(msg) { const ms = await this.espPost('/cmd', msg); this.cmdAt = Date.now(); return ms; }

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
    await this.setLevel(level);
    await this.cmd(`button:${dir === 'left' ? 'r2' : 'l2'}:down`);
    this.motion = 'spin_' + dir;
    this.dr.command({ kind: 'spin', dir, level });
  }
  // The spin keys use the firmware's current PWM level.  Change it with the speed keys
  // (triangle = E = +1, cross = F = -1, clamped 1..9): they never move the car.  (Setting it with a
  // stick command would start a forward drive that the spin key only overrides ~10 ms later; if
  // that second command is late or lost the car drives off.)
  //
  // The firmware level is shared state: the phone page, a firmware reset ('J', select key) or
  // another program (tools/calibrate.js) change it without telling us.  So a level we set is only
  // trusted while we keep talking to the car; after 3 s of silence it is unknown and re-homed
  // (8 x cross reaches level 1 from anywhere, the firmware clamps there).
  async setLevel(level) {
    if (this.level != null && Date.now() - (this.cmdAt || 0) > 3000) this.level = null;
    if (this.level === level) return;
    if (this.level == null) { for (let i = 0; i < 8; i++) await this.cmd('button:cross:down'); this.level = 1; } // unknown: go to 1
    while (this.level < level) { await this.cmd('button:triangle:down'); this.level++; }
    while (this.level > level) { await this.cmd('button:cross:down'); this.level--; }
  }
  // firmware micro-trim (PS2 square/circle): 'left' slows the left side, 'right' the right side,
  // 'none' restores.  A new drive command also clears it.
  async trim(side) {
    await this.cmd(side === 'left' ? 'button:square:down' : side === 'right' ? 'button:circle:down' : 'button:square:up');
  }
  // stop; if the link is down, keep retrying /stop in the background and throw so the caller
  // knows the car may still be moving
  async stop() {
    this.motion = 'stop';
    this.dr.command({ kind: 'stop' });
    try { await this.cmd('stick:left-analog:stop:0'); } catch (e) {
      try { await this.espPost('/stop', ''); } catch { this.act.latchStop(); throw new Error('stop not delivered (' + e.message + '), retrying in the background'); }
      // the second try got through, but at least one timeout later: the car kept going meanwhile
      throw new Error('stop delivered late (' + e.message + '), the car may have overshot');
    }
  }
  async hardStop() { this.motion = 'stop'; this.dr.command({ kind: 'stop' }); try { await this.espPost('/stop', ''); } catch (e) { this.act.latchStop(); throw e; } }
  cmdLatency() { return this.act.latency(); }
  // highest PWM level that is safe for the link: a stop that arrives 0.3 s late at full speed
  // overshoots by 0.4 m / 100°, so on a slow or retrying link the skills drive slower
  // (p90 of the recent command round trips)
  maxLevelForLink() {
    const v = this.act.log.filter(c => Date.now() - c.t < 15000).slice(-20).map(c => c.ms).sort((a, b) => a - b);
    if (v.length < 2) return 9;
    const p90 = v[Math.floor(v.length * 0.9)];
    return p90 > 150 ? 4 : p90 > 70 ? 6 : 9;
  }
    // extra one-way command delay over a good link (s): a stop sent now takes effect this much later,
  // so the skills stop earlier by it (median of the last round trips; ~8 ms RTT is the baseline the
  // coast constants were measured with)
  extraLagS() {
    const v = this.act.log.slice(-12).map(c => c.ms).sort((a, b) => a - b);
    return v.length ? Math.min(0.4, Math.max(0, (v[v.length >> 1] - 8) / 2000)) : 0;
  }
  speedFor(dir, level) { return speedFor(this.model, dir, level); }
  // the lowest PWM level >= `level` that moves the car (calibration finds the motor dead band)
  liveLevel(level) { const dead = this.model.deadLevels || []; while (dead.includes(level) && level < 9) level++; return level; }

  // ------------------------------------------------------------ perception
  // objects in view, from the onboard perception (detector + monocular range), never ground truth:
  // [{id, label, distance (m, camera -> near face), bearingDeg (+ = left), score, confirmed}]
  async look() {
    if (!this.perception) throw new Error('no perception');
    const r = await this.perception.observe();
    return { objects: r.objects, frame: r.frame };
  }
  async snapshot() {
    try { return (await this.frames.next(1500)).jpg; } catch { return grabMjpegFrame(this.streamUrl + '/stream'); }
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
  reset() { this.hist = []; this.x = 0; this.z = 0; this.yaw = 0; this.cur = { kind: 'stop' }; this.t = performance.now(); }
  integrate() {
    const now = performance.now(), dt = (now - this.t) / 1000;
    this.t = now;
    const c = this.cur;
    if (c.kind === 'drive') {
      const v = speedFor(this.model, c.dir, c.level), [fx, fz] = DIR_VEC[c.dir], y = this.yaw * Math.PI / 180;
      // world: x forward at yaw 0, z right; yaw counter-clockwise seen from above (rotation about +y):
      // car forward = (cos y, -sin y), car right = (sin y, cos y) in (x, z)
      this.x += v * dt * (fx * Math.cos(y) + fz * Math.sin(y));
      this.z += v * dt * (-fx * Math.sin(y) + fz * Math.cos(y));
    } else if (c.kind === 'spin') {
      this.yaw = wrapDeg(this.yaw + (c.dir === 'left' ? 1 : -1) * this.model.spin[c.level] * dt);
    }
    if (c.kind !== 'stop' || !this.hist.length || now - this.hist[this.hist.length - 1].t > 100) {
      this.hist.push({ t: now, x: this.x, z: this.z, yaw: this.yaw });
      if (this.hist.length > 400) this.hist.shift();
    }
  }
  // where the car was at an earlier moment (a camera frame arrives late)
  poseAt(t) {
    const p = this.pose();
    for (let i = this.hist.length - 1; i >= 0; i--) if (this.hist[i].t <= t) return { ...p, x: this.hist[i].x, z: this.hist[i].z, yaw: this.hist[i].yaw };
    return p;
  }
  command(c) {
    this.integrate();
    const was = this.cur;
    this.cur = c;
    if (c.kind !== 'stop' || was.kind === 'stop') return;
    // the car rolls on a little after "stop": the same coast the skills allow for when they stop early
    const m = this.model;
    if (was.kind === 'spin') this.yaw = wrapDeg(this.yaw + (was.dir === 'left' ? 1 : -1) * m.spin[was.level] * (m.spinCoast?.[was.level] ?? m.coastAng));
    else {
      const s = speedFor(m, was.dir, was.level) * (m.coastLinByLevel?.[was.level] ?? m.coastLin), [fx, fz] = DIR_VEC[was.dir], y = this.yaw * Math.PI / 180;
      this.x += s * (fx * Math.cos(y) + fz * Math.sin(y));
      this.z += s * (-fx * Math.sin(y) + fz * Math.cos(y));
    }
  }
  pose() {
    this.integrate();
    const c = this.cur;
    const yawRate = c.kind === 'spin' ? (c.dir === 'left' ? 1 : -1) * this.model.spin[c.level] : 0;
    const v = c.kind === 'drive' ? speedFor(this.model, c.dir, c.level) : 0;
    return { t: this.t, x: this.x, z: this.z, yaw: this.yaw, yawRate, vf: c.kind === 'drive' ? v * DIR_VEC[c.dir][0] : 0,
      vr: c.kind === 'drive' ? v * DIR_VEC[c.dir][1] : 0, speed: v, blocked: false, tof: null, contacts: [], estimated: true };
  }
}

// Persistent MJPEG reader (the ESP32 /stream, same as the phone page): keeps the latest frame.
// Connects on first use, disconnects after 15 s without use (the camera then idles).
class FrameSource {
  constructor(url, latencyMs) { this.url = url; this.latencyMs = latencyMs; this.latest = null; this.seq = 0; this.waiters = []; this.ctl = null; this.lastUse = 0; }
  ensure() {
    this.lastUse = Date.now();
    if (this.ctl) return;
    const ctl = new AbortController();
    this.ctl = ctl;
    (async () => {
      try {
        const r = await fetch(this.url, { signal: ctl.signal });
        let buf = Buffer.alloc(0);
        for await (const chunk of r.body) {
          buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
          for (;;) {
            const h = buf.indexOf('Content-Length:');
            if (h < 0) { if (buf.length > 1e6) buf = Buffer.alloc(0); break; }
            const st = buf.indexOf('\r\n\r\n', h);
            if (st < 0) break;
            const len = parseInt(buf.slice(h + 15, st).toString(), 10);
            if (buf.length < st + 4 + len) break;
            const jpg = Buffer.from(buf.slice(st + 4, st + 4 + len));
            buf = buf.slice(st + 4 + len);
            const rx = performance.now();
            this.latest = { jpg, seq: ++this.seq, rx, tCapture: rx - this.latencyMs };
            for (const w of this.waiters.splice(0)) w(this.latest);
          }
          if (Date.now() - this.lastUse > 15000) { ctl.abort(); break; }
        }
      } catch { /* aborted / stream error */ }
      if (this.ctl === ctl) this.ctl = null;
    })();
  }
  // the first frame received after now
  next(timeoutMs = 1000) {
    this.ensure();
    return new Promise((resolve, reject) => {
      const to = setTimeout(() => { this.waiters = this.waiters.filter(w => w !== ok); reject(new Error('no camera frame')); }, timeoutMs);
      const ok = (f) => { clearTimeout(to); resolve(f); };
      this.waiters.push(ok);
    });
  }
  close() { if (this.ctl) this.ctl.abort(); this.ctl = null; }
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

module.exports = { CarIO, EspHttpActuator, WsOdometry, DeadReckoning, STICK, DIR_VEC, DEFAULT_MODEL, speedFor, wrapDeg, sleep, grabMjpegFrame };
