'use strict';
// Rush-MOG simulator hub.
//
//   browser (PS2 page) --HTTP--> esp32_sim.exe --UART1 bytes--> hub --> stm32_sim.exe (USART3)
//   stm32_sim.exe --pins/PWM--> hub physics (Rapier, 1 kHz) --pose--> renderers (browser)
//   camera renderer --JPEG--> hub --> esp32_sim.exe (esp_camera_fb_get) --> MJPEG :8080
//
// Also: process supervisor, sim API (/api/*), logs, metrics, record/replay.
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');
const W = require('./lib/world');
const { World, initRapier, DT } = W;
const { getScene, listScenes } = require('./lib/scenes');
const { JQ6500 } = require('./lib/jq6500');
const { startWifiWorker } = require('./lib/wifi');
const DR = require('./lib/randomize');

// ------------------------------------------------------------------ options
const SIM_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(SIM_ROOT, '..');
// the 1 kHz physics loop must not wait for the camera renderer (Edge runs it above normal)
try { os.setPriority(os.constants.priority.PRIORITY_ABOVE_NORMAL); } catch { /* not allowed: runs at normal */ }
const argv = process.argv.slice(2);
const arg = (name, def) => { const i = argv.indexOf(name); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def; };
const flag = (name) => argv.includes(name);
const OPT = {
  httpPort: +arg('--port', 8000),
  espHttpPort: +arg('--esp-port', 8001),
  streamPort: +arg('--stream-port', 8080),
  // the ESP32 firmware listens here; the public ports above are the Wi-Fi link model (lib/wifi.js,
  // ~2.5 ms per request).  --no-wifi-model: the firmware takes the public ports itself (no Wi-Fi faults)
  noWifiModel: flag('--no-wifi-model'),
  espInternalPort: flag('--no-wifi-model') ? +arg('--esp-port', 8001) : +arg('--esp-internal-port', +arg('--esp-port', 8001) + 1000),
  streamInternalPort: flag('--no-wifi-model') ? +arg('--stream-port', 8080) : +arg('--stream-internal-port', +arg('--stream-port', 8080) + 1000),
  stm32LinkPort: +arg('--stm32-link', 7101),
  espLinkPort: +arg('--esp-link', 7102),
  lan: flag('--lan'),
  scene: arg('--scene', 'living_room'),
  binDir: path.resolve(arg('--bin', path.join(SIM_ROOT, 'dist', 'bin'))),
  noProcs: flag('--no-procs'),
  noRenderer: flag('--no-renderer'),
  noAgent: flag('--no-agent'),
  agentPort: +arg('--agent-port', 8002),
  edge: arg('--edge', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'),
  quiet: flag('--quiet'),
  open: flag('--open'),
};
const BIND = OPT.lan ? '0.0.0.0' : '127.0.0.1';
const PUBLIC_HOST = OPT.lan ? (Object.values(os.networkInterfaces()).flat().find(i => i && i.family === 'IPv4' && !i.internal) || {}).address || '127.0.0.1' : '127.0.0.1';

// --------------------------------------------------------------------- time
const T0 = process.hrtime.bigint();
const nowUs = () => Number(process.hrtime.bigint() - T0) / 1000;

// --------------------------------------------------------------------- logs
const LOG_MAX = 5000;
const logs = [];
let logSeq = 0;
function log(src, msg, level = 'info') {
  const e = { seq: ++logSeq, t: Math.round(nowUs() / 1000), wall: Date.now(), src, level, msg }; // t: ms since hub start
  logs.push(e);
  if (logs.length > LOG_MAX) logs.shift();
  if (!OPT.quiet && (level !== 'debug')) console.log(`[${(e.t / 1000).toFixed(3)}] ${src}: ${msg}`);
  broadcastViewers({ type: 'log', entries: [e] });
  return e;
}

// ------------------------------------------------------------------ metrics
class Stat {
  constructor(n = 200) { this.n = n; this.v = []; }
  add(x) { this.v.push(x); if (this.v.length > this.n) this.v.shift(); }
  summary() {
    if (!this.v.length) return null;
    const s = [...this.v].sort((a, b) => a - b);
    const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
    return { n: s.length, min: +s[0].toFixed(2), p50: +q(0.5).toFixed(2), p95: +q(0.95).toFixed(2), max: +s[s.length - 1].toFixed(2), last: +this.v[this.v.length - 1].toFixed(2) };
  }
}
const M = {
  uartToGpioMs: new Stat(), espHttpMs: new Stat(), cmdToGpioMs: new Stat(),
  camFrameLatencyMs: new Stat(), camRenderFps: 0, camFrames: 0, camFramesWindow: [],
  fbGetTimes: [], physLagMs: new Stat(500), tickGapMs: new Stat(1000), physStepUs: 0,
  physOverruns: 0, wsViewers: 0, startT: Date.now(),
};

// ---------------------------------------------------------------- physics
let world;
let physT = 0;          // hub-time (us) up to which physics has been integrated
let paused = false;
const ioEvents = [];    // pending pin/PWM changes from the STM32: {t (hub us), io}
const PHYS_LAG_US = 3000; // integrate 3 ms behind wall clock so time-stamped inputs land exactly
let lastIO = { inBits: 0, dutyLeft: 0, dutyRight: 0, led: 1, ccrL: 0, ccrR: 0, arr: 0, pwmHz: 0, t: 0 };

function physicsTick() {
  const now = nowUs();
  const target = now - PHYS_LAG_US;
  if (paused) { physT = target; return; }
  if (target - physT > 250000) { // fell behind > 250 ms (debugger, GC, sleep): skip ahead
    M.physOverruns++;
    log('hub', `physics fell behind by ${((target - physT) / 1000).toFixed(0)} ms, skipping`, 'warn');
    physT = target - 1000;
  }
  let steps = 0;
  while (physT + 1000 <= target) {
    while (ioEvents.length && ioEvents[0].t <= physT + 1000) world.setIO(ioEvents.shift().io);
    world.step();
    physT += 1000;
    steps++;
  }
  if (steps) M.physLagMs.add((now - physT) / 1000);
  M.physStepUs = world.stepCost * 1000;
  record.onPhysics();
}

// ------------------------------------------------------------ child links
class LineLink {
  constructor(name, port, onLine) {
    this.name = name;
    this.sock = null;
    this.offset = 0;     // hub_us - child_us
    this.bestRtt = Infinity;
    this.connectedAt = 0;
    this.server = net.createServer((s) => this.accept(s, onLine));
    this.server.listen(port, '127.0.0.1');
  }
  accept(s, onLine) {
    if (this.sock) this.sock.destroy();
    this.sock = s;
    this.bestRtt = Infinity;
    this.connectedAt = Date.now();
    s.setNoDelay(true);
    let buf = Buffer.alloc(0);
    s.on('data', (d) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      let i;
      while ((i = buf.indexOf(10)) >= 0) {
        const line = buf.subarray(0, i).toString('utf8').replace(/\r$/, '');
        buf = buf.subarray(i + 1);
        if (line.startsWith('HELLO ')) {
          const parts = line.split(' ');
          this.offset = nowUs() - Number(parts[3]);
          log('hub', `${this.name} connected (pid ${parts[2]})`);
        } else if (line.startsWith('PONG ')) {
          const [, sent, childT] = line.split(' ');
          const rtt = nowUs() - Number(sent);
          if (rtt < this.bestRtt * 1.5 || rtt < 300) { // keep the tightest round trips
            this.bestRtt = Math.min(this.bestRtt, rtt);
            this.offset = Number(sent) + rtt / 2 - Number(childT);
          }
        }
        try { onLine(line); } catch (e) { log('hub', `${this.name} line error: ${e.stack}`, 'error'); }
      }
    });
    s.on('close', () => { if (this.sock === s) { this.sock = null; log('hub', `${this.name} disconnected`, 'warn'); } });
    s.on('error', () => {});
  }
  toHub(childUs) { return Number(childUs) + this.offset; }
  send(str) { if (this.sock) this.sock.write(str); }
  sendBuf(b) { if (this.sock) this.sock.write(b); }
  ping() { this.send(`PING ${nowUs().toFixed(0)}\n`); }
  get up() { return !!this.sock; }
}

const jq = new JQ6500((ev) => {
  log('audio', `JQ6500 ${ev.cmd}${ev.data.length ? ' ' + ev.data.join(',') : ''} -> track ${ev.state.track} vol ${ev.state.volume} ${ev.state.playing ? 'playing' : 'stopped'}`);
  broadcastViewers({ type: 'audio', ev });
});

const fw = { stm32: { heap: null, minHeap: null, tick: 0, overruns: 0, sysclk: 0, asserts: [], execs: 0, lastExec: null, mallocFail: 0 },
  esp32: { camera: null, camcfg: null, wifi: null, http: 0, uartBaud: {} } };
let pendingTx = null; // last ESP->STM32 UART write, for latency accounting

const stm32 = new LineLink('stm32', OPT.stm32LinkPort, (line) => {
  const p = line.split(' ');
  switch (p[0]) {
    case 'IO': {
      const t = stm32.toHub(p[1]);
      const io = { inBits: +p[2], led: +p[3], dutyLeft: +p[4], dutyRight: +p[5], ccrL: +p[6], ccrR: +p[7], arr: +p[8], pwmHz: +p[9], t };
      ioEvents.push({ t, io });
      ioEvents.sort((a, b) => a.t - b.t);
      if (pendingTx && t >= pendingTx.t && t - pendingTx.t < 100000 && (io.inBits !== lastIO.inBits || io.dutyLeft !== lastIO.dutyLeft || io.dutyRight !== lastIO.dutyRight)) {
        M.uartToGpioMs.add((t - pendingTx.t) / 1000);
        if (pendingTx.httpT) M.cmdToGpioMs.add((t - pendingTx.httpT) / 1000);
        pendingTx = null;
      }
      lastIO = io;
      record.onIO(io);
      log('stm32', `pins IN1-8=${io.inBits.toString(2).padStart(8, '0').split('').reverse().join('')} PWM L=${(io.dutyLeft * 100).toFixed(1)}% R=${(io.dutyRight * 100).toFixed(1)}% LED=${io.led ? 'off' : 'on'}`, 'debug');
      break;
    }
    case 'TX': { // USART TX byte from the firmware
      const usart = +p[2], byte = parseInt(p[3], 16);
      if (usart === 2) jq.feed(byte, stm32.toHub(p[1]));
      else if (usart === 3) esp.send(`RXU 1 ${p[3]}\n`);
      break;
    }
    case 'RXD': if (+p[4] & 1) log('stm32', `USART${p[2]} overrun: byte 0x${p[3]} lost`, 'warn'); if (+p[4] & 2) log('stm32', `USART${p[2]} baud mismatch`, 'warn'); break;
    case 'ENQ': log('stm32', `ISR queued command '${String.fromCharCode(parseInt(p[2], 16))}'${p[3] !== '00' ? " arg '" + String.fromCharCode(parseInt(p[3], 16)) + "'" : ''}${p[5] === '1' ? ' (front)' : ''}`, 'debug'); break;
    case 'EXEC': {
      fw.stm32.execs++;
      const c = String.fromCharCode(parseInt(p[2], 16));
      const a = p[3] !== '00' ? String.fromCharCode(parseInt(p[3], 16)) : '';
      fw.stm32.lastExec = { t: Date.now(), cmd: c + a, module: String.fromCharCode(+p[5]), pwmRate: +p[6] };
      log('stm32', `exec '${c}${a}' module=${String.fromCharCode(+p[5])} pwm_rate=${p[6]}`);
      break;
    }
    case 'HB': Object.assign(fw.stm32, { tick: +p[2], heap: +p[3], minHeap: +p[4], overruns: +p[5], sysclk: +p[6], dropped: +p[7] }); break;
    case 'NOTE': if (p[2] === '1') log('stm32', 'RCC: PLL config write ignored while PLL is running (same as silicon)', 'debug'); break;
    case 'ASSERT': fw.stm32.asserts.push(line); log('stm32', `configASSERT failed (${p[2]}) - firmware halted`, 'error'); break;
    case 'MALLOCFAIL': fw.stm32.mallocFail++; log('stm32', 'FreeRTOS heap exhausted (pvPortMalloc returned NULL)', 'error'); break;
    default: break;
  }
});

const esp = new LineLink('esp32', OPT.espLinkPort, (line) => {
  const sp = line.indexOf(' ');
  const kind = sp > 0 ? line.slice(0, sp) : line;
  const rest = sp > 0 ? line.slice(sp + 1) : '';
  switch (kind) {
    case 'TX': { // TX <t> <uart> <baud> <hex>
      let [t, uart, baud, hex] = rest.split(' ');
      if (uart === '1') {
        const ht = esp.toHub(t);
        const lastHttp = recentCmdHttp;
        pendingTx = { t: ht, httpT: lastHttp && ht - lastHttp < 50000 ? lastHttp : null };
        if (uartFault.drop > 0 && Math.random() < uartFault.drop) { log('uart', `fault injection: dropped ${hex}`, 'warn'); break; }
        if (uartFault.dropByte > 0 || uartFault.dropNextNewline) {
          // byte-level loss (noise on the wire / RX overrun)
          const kept = [];
          for (const x of Buffer.from(hex, 'hex')) {
            if (uartFault.dropNextNewline && x === 0x0a) { uartFault.dropNextNewline = false; log('uart', 'fault injection: dropped one "\\n" byte', 'warn'); continue; }
            if (uartFault.dropByte > 0 && Math.random() < uartFault.dropByte) { log('uart', `fault injection: dropped byte 0x${x.toString(16)}`, 'warn'); continue; }
            kept.push(x);
          }
          if (!kept.length) break;
          hex = Buffer.from(kept).toString('hex');
        }
        stm32.send(`RX 3 ${baud} ${hex}\n`);
        record.onUart(3, baud, hex, ht);
        log('uart', `ESP32 -> STM32 "${Buffer.from(hex, 'hex').toString('latin1').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`, 'debug');
      }
      break;
    }
    case 'LOG': log('esp32', rest.slice(rest.indexOf(' ') + 1)); break;
    case 'SIMLOG': log('esp32', '[sim] ' + rest.slice(rest.indexOf(' ') + 1), 'debug'); break;
    case 'HTTP': { // HTTP <t> <method> <uri> <code> <dur_us>
      const [t, method, uri, code, dur, waitUs] = rest.split(' ');
      fw.esp32.http++;
      M.espHttpMs.add(+dur / 1000);
      const idle = +waitUs > 20000 ? `, connection idle ${(+waitUs / 1000).toFixed(0)} ms before the request` : '';
      log('http', `${method} ${uri} -> ${code} (${(+dur / 1000).toFixed(1)} ms${idle})`, uri === '/cmd' || uri === '/stop' ? 'info' : 'debug');
      break;
    }
    case 'CAMINIT': fw.esp32.camera = rest; break;
    case 'CAMCFG': {
      const [w, h, q, b, n] = rest.split(' ').map(Number);
      fw.esp32.camcfg = { w, h, quality: q, brightness: b, fbCount: n };
      broadcast({ type: 'camcfg', cfg: fw.esp32.camcfg }, 'camera');
      break;
    }
    case 'FBWANT': cameraDemand(); break;
    case 'FBGET': {
      const [t, seq, len] = rest.split(' ').map(Number);
      const ht = esp.toHub(t);
      const f = camFrameTimes.get(seq);
      if (f) M.camFrameLatencyMs.add((ht - f) / 1000);
      M.fbGetTimes.push(Date.now());
      if (M.fbGetTimes.length > 100) M.fbGetTimes.shift();
      lastFb = { seq, len };
      break;
    }
    case 'UARTCFG': { const [u, b] = rest.split(' '); fw.esp32.uartBaud[u] = +b; break; }
    case 'WIFI': fw.esp32.wifi = rest; break;
    default: break;
  }
});
let lastFb = null;
let recentCmdHttp = 0;
const uartFault = { drop: 0, dropByte: 0, dropNextNewline: false };

// --------------------------------------------------------- camera frames
let camSeq = 0;
const camFrameTimes = new Map(); // seq -> pose time (hub us)
let latestJpeg = null;
let latestJpegMeta = null;
function onCameraFrame(buf) {
  // [f64 pose time hub-us][JPEG...]
  const poseT = buf.readDoubleLE(0);
  const jpeg = buf.subarray(8);
  const seq = ++camSeq;
  camFrameTimes.set(seq, poseT);
  if (camFrameTimes.size > 200) camFrameTimes.delete(seq - 200);
  latestJpeg = jpeg;
  latestJpegMeta = { seq, poseT, receivedT: nowUs(), bytes: jpeg.length };
  for (let i = frameWaiters.length - 1; i >= 0; i--) if (poseT > frameWaiters[i].afterUs) { frameWaiters[i].resolve(); frameWaiters.splice(i, 1); }
  M.camFrames++;
  M.camFramesWindow.push(Date.now());
  if (M.camFramesWindow.length > 120) M.camFramesWindow.shift();
  if (!camFault.frozen && !(camFault.dropProb > 0 && Math.random() < camFault.dropProb)) {
    const msg = Buffer.concat([Buffer.from(`FRAME ${jpeg.length} ${seq} ${Math.round(poseT - esp.offset)}\n`), jpeg]);
    // extra capture-to-ESP delay (slow sensor readout / busy bus): the frame keeps its capture time
    if (camFault.delayMs > 0) setTimeout(() => esp.sendBuf(msg), camFault.delayMs);
    else esp.sendBuf(msg);
  }
}
const camFault = { frozen: false, dropProb: 0, delayMs: 0 };
// The renderer runs at full rate only while frames are consumed (ESP stream,
// /api/camera.jpg, /api/detect); otherwise ~2 fps to keep the host CPU free.
let camDemandUntil = 0, camActive = null;
function cameraDemand(ms = 2000) {
  camDemandUntil = Math.max(camDemandUntil, Date.now() + ms);
  if (camActive !== true) updateCamDemand();
}
function updateCamDemand() {
  const active = Date.now() < camDemandUntil;
  if (active === camActive) return;
  camActive = active;
  broadcast({ type: 'demand', active }, 'camera');
}
setInterval(updateCamDemand, 250);
const frameWaiters = [];
function waitFreshFrame(afterUs, timeoutMs) {
  if (latestJpegMeta && latestJpegMeta.poseT > afterUs) return Promise.resolve();
  return new Promise((resolve) => {
    const w = { afterUs, resolve };
    frameWaiters.push(w);
    setTimeout(() => { const i = frameWaiters.indexOf(w); if (i >= 0) frameWaiters.splice(i, 1); resolve(); }, timeoutMs);
  });
}
let detectSeq = 0;
const detectWait = new Map(); // /api/detect requests waiting for the renderer
function fpsOf(times) {
  const now = Date.now();
  const recent = times.filter(t => now - t < 2000);
  return recent.length / 2;
}

// ------------------------------------------------------ process supervisor
const procs = {};
function procSpec(name) {
  const bin = OPT.binDir;
  if (name === 'stm32') return { exe: path.join(bin, 'stm32_sim.exe'), args: ['--hub', `127.0.0.1:${OPT.stm32LinkPort}`] };
  if (name === 'esp32') return {
    exe: path.join(bin, 'esp32_sim.exe'),
    args: ['--hub', `127.0.0.1:${OPT.espLinkPort}`, '--http-port', String(OPT.espInternalPort), '--stream-port', String(OPT.streamInternalPort),
      '--bind', OPT.noWifiModel ? BIND : '127.0.0.1', '--public-host', PUBLIC_HOST,
      '--littlefs', path.join(REPO_ROOT, 'software', 'edge_server', 'data'),
      '--sdcard', path.join(REPO_ROOT, 'software', 'edge_server', 'sdcard'),
      ...(espExtraArgs)],
  };
  if (name === 'clock') return { exe: path.join(bin, 'simclock.exe'), args: [] };
  if (name === 'agent') return { exe: process.execPath, args: [path.join(SIM_ROOT, 'agent', 'server.js'), '--port', String(OPT.agentPort),
    '--sim', `http://127.0.0.1:${OPT.httpPort}`, '--esp', `http://127.0.0.1:${OPT.espHttpPort}`] };
  if (name === 'camera') {
    const prof = path.join(os.tmpdir(), 'rushmog-sim-camera-profile');
    return {
      exe: OPT.edge,
      args: ['--headless=new', `--user-data-dir=${prof}`, '--no-first-run', '--no-default-browser-check', '--mute-audio',
        '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--disable-extensions',
        '--window-size=640,480', `http://127.0.0.1:${OPT.httpPort}/camera.html`],
    };
  }
  return null;
}
let espExtraArgs = [];
function startProc(name) {
  const spec = procSpec(name);
  if (!spec || !fs.existsSync(spec.exe)) { log('hub', `cannot start ${name}: ${spec ? spec.exe : '?'} not found`, 'error'); return; }
  const p = procs[name] || { restarts: 0 };
  procs[name] = p;
  p.wanted = true;
  p.child = spawn(spec.exe, spec.args, { stdio: name === 'clock' ? ['ignore', 'pipe', 'ignore'] : ['ignore', 'pipe', 'pipe'], windowsHide: true });
  p.startedAt = Date.now();
  p.pid = p.child.pid;
  if (name === 'clock') {
    p.child.stdout.on('data', onClockTick);
  } else if (name === 'stm32' || name === 'esp32' || name === 'agent') {
    let tail = '';
    const onOut = (d) => { tail = (tail + d.toString('utf8')).slice(-4000); };
    p.child.stdout.on('data', onOut);
    p.child.stderr.on('data', (d) => { onOut(d); log(name, `stderr: ${d.toString('utf8').trim()}`, 'warn'); });
    if (name === 'agent') p.child.stdout.on('data', (d) => { for (const l of d.toString('utf8').split('\n')) if (l.trim()) log('agent', l.trim()); });
    p.tail = () => tail;
  } else {
    p.child.stdout.on('data', () => {});
    p.child.stderr.on('data', () => {});
  }
  p.child.on('exit', (code, sig) => {
    p.lastExit = { code, sig, at: Date.now() };
    if (name !== 'clock') log('hub', `${name} exited (code ${code}${sig ? ' ' + sig : ''})`, p.wanted ? 'warn' : 'info');
    p.child = null;
    if (p.wanted) {
      p.restarts++;
      setTimeout(() => { if (p.wanted && !p.child) startProc(name); }, Math.min(5000, 300 * p.restarts));
    }
  });
  if (name !== 'clock') log('hub', `started ${name} (pid ${p.pid})`);
}
function stopProc(name) {
  const p = procs[name];
  if (!p) return Promise.resolve();
  p.wanted = false;
  if (!p.child) return Promise.resolve();
  return new Promise((res) => { p.child.once('exit', () => res()); p.child.kill(); setTimeout(res, 2000); });
}
async function restartProc(name) {
  await stopProc(name);
  if (name === 'stm32') { // power loss: pins float, motors coast
    ioEvents.length = 0;
    world.setIO({ inBits: 0, dutyLeft: 0, dutyRight: 0 });
  }
  startProc(name);
}

// ------------------------------------------------------------- clock / loop
let lastTick = 0;
let lastPose = 0, lastHud = 0, lastPing = 0, lastOdom = 0;
function onClockTick() {
  const now = nowUs();
  if (lastTick) M.tickGapMs.add((now - lastTick) / 1000);
  lastTick = now;
  loopOnce(now);
}
function loopOnce(now) {
  if (!world) return;
  physicsTick();
  if (now - lastPose >= 16000) { lastPose = now; broadcastPose(); }
  if (now - lastHud >= 100000) { lastHud = now; broadcastHud(); }
  if (now - lastOdom >= 10000) { lastOdom = now; broadcastOdom(); }
  if (now - lastPing >= 1000000) { lastPing = now; stm32.ping(); esp.ping(); }
  replay.tick(now);
}
// fallback when simclock.exe is unavailable (coarse, ~15 ms on Windows)
setInterval(() => { if (nowUs() - lastTick > 20000) loopOnce(nowUs()); }, 5);

// -------------------------------------------------------------- broadcast
const clients = new Set();
function broadcast(msg, role) {
  const s = JSON.stringify(msg);
  for (const c of clients) if ((!role || c.role === role) && c.readyState === 1) c.send(s);
}
function broadcastViewers(msg) {
  const s = JSON.stringify(msg);
  for (const c of clients) if (c.role === 'viewer' && c.readyState === 1 && c.bufferedAmount < 1e6) c.send(s);
}
function posePayload() {
  const pose = world.carPose();
  return { type: 'pose', t: physT, simTime: world.time, car: { p: pose.pos, q: pose.quat, wa: world.wheels.angle }, o: world.objectPoses() };
}
function broadcastPose() {
  if (!clients.size) return;
  const s = JSON.stringify(posePayload());
  for (const c of clients) if (c.readyState === 1 && c.bufferedAmount < 2e5) c.send(s);
}
// compact odometry for agent clients (ws ?role=agent), 100 Hz: the sim's stand-in for
// wheel odometry + IMU + front ToF on a real car
// sensor faults on what the agent receives (the /api/state ground truth is never altered)
const odomFault = { dropout: false, gyroBiasDegS: 0, yawOffset: 0, lastT: 0, tof: 'ok', tofNoiseM: 0 };
function odomPayload(faulty = false) {
  const b = world.carBody, p = b.translation(), q = b.rotation(), v = b.linvel(), av = b.angvel();
  let yaw = W.yawOf(q);
  if (faulty) {
    // heading from an integrating gyro with a bias drifts linearly with time
    if (odomFault.lastT) odomFault.yawOffset += odomFault.gyroBiasDegS * (physT - odomFault.lastT) / 1e6 * Math.PI / 180;
    odomFault.lastT = physT;
    yaw = Math.atan2(Math.sin(yaw + odomFault.yawOffset), Math.cos(yaw + odomFault.yawOffset));
  }
  const c = Math.cos(yaw), s = Math.sin(yaw);
  const sen = world.sensors();
  const cs = world.carState();
  let tof = sen.tofFront;
  if (faulty && odomFault.tof === 'dead') tof = null;                       // no echo: reads "nothing ahead"
  else if (faulty && odomFault.tof === 'stuck') tof = odomFault.tofStuckAt ?? (odomFault.tofStuckAt = tof);
  else if (faulty && odomFault.tofNoiseM > 0 && tof != null) tof = Math.max(0.01, tof + gauss() * odomFault.tofNoiseM);
  return { type: 'odom', t: physT, wall: Date.now(), x: p.x, z: p.z, yaw: yaw * 180 / Math.PI, yawRate: (av.y * 180 / Math.PI) + (faulty ? odomFault.gyroBiasDegS : 0),
    vf: v.x * c - v.z * s, vr: v.x * s + v.z * c, speed: Math.hypot(v.x, v.z), blocked: cs.blocked, tilted: cs.tilted,
    tof, contacts: sen.bumper, odometer: world.odometer };
}
function gauss() { const u = Math.max(1e-9, Math.random()), v = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }
function broadcastOdom() {
  if (odomFault.dropout) return;
  let s = null;
  for (const c of clients) {
    if (c.role !== 'agent' || c.readyState !== 1 || c.bufferedAmount > 1e5) continue;
    s = s || JSON.stringify(odomPayload(true));
    c.send(s);
  }
}
function hudPayload() {
  return { type: 'hud', state: stateSnapshot(false) };
}
function broadcastHud() { if (clients.size) broadcastViewers(hudPayload()); }

function stateSnapshot(full = true) {
  const car = world.carState();
  const out = {
    simTime: +world.time.toFixed(3), paused, scene: world.scene.name,
    car,
    io: lastIO,
    audio: jq.state,
    firmware: { stm32: { ...fw.stm32, asserts: fw.stm32.asserts.slice(-3), up: stm32.up }, esp32: { ...fw.esp32, up: esp.up, lastFb } },
    collisions: world.collisionLog.slice(-10),
    metrics: metricsSnapshot(),
  };
  if (full) {
    out.objects = world.objectPoses();
    out.sensors = world.sensors();
    out.noise = world.noise;
    out.battery = world.battery ? { ...world.battery, terminalV: +world.car.supplyVoltage.toFixed(2), amps: +(world.batteryAmps || 0).toFixed(2) } : null;
    out.faults = faultState();
    out.randomization = randomization;
  }
  return out;
}

function metricsSnapshot() {
  return {
    uartToGpioMs: M.uartToGpioMs.summary(),
    cmdToGpioMs: M.cmdToGpioMs.summary(),
    espHttpMs: M.espHttpMs.summary(),
    camRenderFps: fpsOf(M.camFramesWindow),
    camStreamFps: fpsOf(M.fbGetTimes),
    camFrameLatencyMs: M.camFrameLatencyMs.summary(),
    physLagMs: M.physLagMs.summary(),
    physStepUs: +M.physStepUs.toFixed(1),
    physOverruns: M.physOverruns,
    tickGapMs: M.tickGapMs.summary(),
    clockOk: nowUs() - lastTick < 20000,
    rendererConnected: [...clients].some(c => c.role === 'camera'),
    viewers: [...clients].filter(c => c.role === 'viewer').length,
    uptimeS: Math.round((Date.now() - M.startT) / 1000),
    ...(() => { const m = process.memoryUsage(); return { rssMB: Math.round(m.rss / 1e6), wasmMB: W.wasmMB(), heapMB: Math.round(m.heapUsed / 1e6), externalMB: Math.round(m.external / 1e6), arrayBuffersMB: Math.round(m.arrayBuffers / 1e6) }; })(),
  };
}

// ------------------------------------------------------------ record/replay
const record = {
  active: null,
  start(note) {
    this.active = { note: note || '', startedAt: new Date().toISOString(), t0: nowUs(), scene: world.scene.name, sceneDef: JSON.parse(JSON.stringify(sceneDef)),
      carStart: world.carPose(), noise: { ...world.noise }, car: JSON.parse(JSON.stringify(world.car)), uart: [], io: [], track: [], lastTrack: 0 };
    log('hub', 'recording started');
  },
  stop() {
    const r = this.active;
    this.active = null;
    if (!r) return null;
    delete r.lastTrack;
    r.duration = (nowUs() - r.t0) / 1e6;
    const id = 'rec-' + new Date().toISOString().replace(/[:.]/g, '-');
    const dir = path.join(SIM_ROOT, 'recordings');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify(r));
    log('hub', `recording saved: recordings/${id}.json (${r.uart.length} UART writes, ${r.duration.toFixed(1)} s)`);
    return { id, ...r, uartCount: r.uart.length };
  },
  onUart(usart, baud, hex, t) { if (this.active) this.active.uart.push({ dt: (t - this.active.t0) / 1e6, usart, baud: +baud, hex }); },
  onIO(io) { if (this.active) this.active.io.push({ dt: (io.t - this.active.t0) / 1e6, inBits: io.inBits, dutyLeft: io.dutyLeft, dutyRight: io.dutyRight }); },
  onPhysics() {
    const r = this.active;
    if (!r || world.time - r.lastTrack < 0.05) return;
    r.lastTrack = world.time;
    const p = world.carPose();
    r.track.push({ dt: +((physT - r.t0) / 1e6).toFixed(3), x: +p.pos[0].toFixed(4), z: +p.pos[2].toFixed(4), yaw: +p.yaw.toFixed(4) });
  },
};

const replay = {
  run: null,
  start(rec) {
    setScene(rec.sceneDef || getScene(rec.scene) || getScene(OPT.scene));
    world.noise = { ...world.noise, ...rec.noise };
    world.applyNoise();
    const p = rec.carStart;
    world.resetCar([p.pos[0], p.pos[2], p.yaw]);
    this.run = { rec, t0: nowUs() + 200000, i: 0, track: [], lastTrack: 0 };
    log('hub', `replay started: ${rec.uart.length} UART writes over ${rec.duration.toFixed(1)} s`);
  },
  tick(now) {
    const r = this.run;
    if (!r) return;
    const dt = (now - r.t0) / 1e6;
    while (r.i < r.rec.uart.length && r.rec.uart[r.i].dt <= dt) {
      const u = r.rec.uart[r.i++];
      stm32.send(`RX ${u.usart} ${u.baud} ${u.hex}\n`);
    }
    if (dt >= 0 && world.time - r.lastTrack >= 0.05) {
      r.lastTrack = world.time;
      const p = world.carPose();
      r.track.push({ dt: +dt.toFixed(3), x: p.pos[0], z: p.pos[2], yaw: p.yaw });
    }
    if (dt > r.rec.duration + 0.5) {
      this.run = null;
      // compare trajectories at matching times
      let maxErr = 0;
      for (const a of r.rec.track) {
        const b = r.track.reduce((best, x) => Math.abs(x.dt - a.dt) < Math.abs(best.dt - a.dt) ? x : best, r.track[0] || a);
        maxErr = Math.max(maxErr, Math.hypot(a.x - b.x, a.z - b.z));
      }
      this.lastResult = { finishedAt: new Date().toISOString(), uartReplayed: r.i, maxPositionErrorM: +maxErr.toFixed(4),
        finalOriginal: r.rec.track[r.rec.track.length - 1], finalReplay: r.track[r.track.length - 1] };
      log('hub', `replay finished, max trajectory deviation ${(maxErr * 100).toFixed(1)} cm`);
    }
  },
};

// ------------------------------------------------------- scenes / faults
let sceneDef = null;       // scene as loaded now (possibly randomized); reset {scene:true} goes back to it
let baseSceneDef = null;   // the catalogue scene it was made from
let randomization = null;  // last /api/randomize result
function setScene(def, keepBase = false) {
  sceneDef = JSON.parse(JSON.stringify(def));
  if (!keepBase) baseSceneDef = JSON.parse(JSON.stringify(getScene(def.name) || def));
  world.load(JSON.parse(JSON.stringify(sceneDef)));
  broadcast({ type: 'scene', scene: world.scene, car: world.car });
}
function resetRandomization(quiet) {
  DR.applyPhysics(world, {});
  for (const l of wifiLinks()) l.set({ latencyMs: 0, jitterMs: 0, lossProb: 0 });
  randomization = null;
  if (!quiet) { setScene(baseSceneDef || getScene(OPT.scene), true); log('hub', 'domain randomization cleared'); }
}
const wifi = {};
const wifiLinks = () => Object.values(wifi);
function setBattery(bt) {
  // the voltage before the fault (nominal or randomized) comes back when it is cleared
  if (!bt) { if (world.battery) world.car.supplyVoltage = world.battery.prevV; world.battery = null; return; }
  world.battery = { voc: +(bt.voltage ?? bt.voc ?? 12), rInt: +(bt.rInt ?? 0.25), prevV: world.battery ? world.battery.prevV : world.car.supplyVoltage };
  world.car.supplyVoltage = world.battery.voc;
}
function clearFaults() {
  Object.assign(uartFault, { drop: 0, dropByte: 0, dropNextNewline: false });
  Object.assign(camFault, { frozen: false, dropProb: 0, delayMs: 0 });
  for (const l of wifiLinks()) l.set({ latencyMs: 0, jitterMs: 0, lossProb: 0, down: false });
  setBattery(null);
  Object.assign(odomFault, { dropout: false, gyroBiasDegS: 0, yawOffset: 0, lastT: 0, tof: 'ok', tofNoiseM: 0, tofStuckAt: undefined });
}
function faultState() {
  return { uartDrop: uartFault.drop, uartDropByte: uartFault.dropByte, uartDropNextNewline: uartFault.dropNextNewline,
    cameraFrozen: camFault.frozen, cameraDropProb: camFault.dropProb, cameraDelayMs: camFault.delayMs,
    wifi: wifi.http ? { ...wifi.http.fault } : null, wifiStats: Object.fromEntries(Object.entries(wifi).map(([k, l]) => [k, l.stats])),
    battery: world.battery, odomDropout: odomFault.dropout, gyroBiasDegS: odomFault.gyroBiasDegS, tof: odomFault.tof, tofNoiseM: odomFault.tofNoiseM };
}

// ------------------------------------------------------------------- HTTP
const WEB = path.join(__dirname, 'web');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.mp3': 'audio/mpeg', '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.glb': 'model/gltf-binary',
  '.webp': 'image/webp', '.hdr': 'application/octet-stream' };
const STATIC = [
  ['/vendor/three.module.js', path.join(__dirname, 'node_modules', 'three', 'build', 'three.module.js')],
  ['/vendor/jsm/', path.join(__dirname, 'node_modules', 'three', 'examples', 'jsm')],
  ['/audio/', path.join(REPO_ROOT, 'hardware', 'audio')],
  ['/sdcard/', path.join(REPO_ROOT, 'software', 'edge_server', 'sdcard')], // tf.js + coco-ssd for /api/detect
  ['/', WEB],
];
function serveStatic(req, res, urlPath) {
  for (const [prefix, target] of STATIC) {
    if (!urlPath.startsWith(prefix)) continue;
    let file = target;
    if (prefix.endsWith('/')) {
      const rel = decodeURIComponent(urlPath.slice(prefix.length)) || 'index.html';
      if (rel.includes('..')) break;
      file = path.join(target, rel);
    } else if (urlPath !== prefix) continue;
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      fs.createReadStream(file).pipe(res);
      return true;
    }
  }
  return false;
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (d) => { b += d; if (b.length > 5e6) req.destroy(); });
    req.on('end', () => resolve(b));
  });
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(obj, null, 1));
}

function espRequest(method, p, body) {
  return new Promise((resolve) => {
    const t0 = nowUs();
    // the hub is the bench, not a Wi-Fi client: straight to the firmware's own port, so
    // /api/esp/* and the HTTP->pins latency measure the firmware, not the link model
    const r = http.request({ host: '127.0.0.1', port: OPT.espInternalPort, path: p, method, headers: { 'Content-Type': 'text/plain;charset=UTF-8', 'Content-Length': Buffer.byteLength(body || '') } }, (res) => {
      let d = '';
      res.on('data', (c) => d += c);
      res.on('end', () => resolve({ status: res.statusCode, body: d, ms: (nowUs() - t0) / 1000 }));
    });
    r.on('error', (e) => resolve({ status: 0, error: e.message }));
    r.setTimeout(3000, () => r.destroy(new Error('timeout')));
    if (body) r.write(body);
    r.end();
  });
}

const API_DOC = {
  'GET /api/health': 'processes, links, renderer, clock',
  'GET /api/state': 'full simulator state (car ground truth, wheels, pins, audio, firmware, metrics)',
  'GET /api/metrics': 'latency / fps / physics metrics',
  'GET /api/logs?since=<seq>&src=<stm32|esp32|uart|http|audio|hub>&level=<debug|info|warn|error>': 'log entries',
  'GET /api/camera.jpg': 'latest rendered camera frame (what the OV2640 "sees")',
  'GET /api/detect[?minScore=0.4][&model=none]': 'coco-ssd detections on the current camera frame (same model as the PS2 page) + ground-truth objects in view; model=none skips coco-ssd (fast)',
  'GET /api/odom': 'compact pose/odometry (also pushed at 100 Hz on ws /ws?role=agent)',
  '/api/agent/*': 'agent loop (LLM orchestrating local skills), proxied to agent/server.js: GET /api/agent for its API',
  'GET /api/scenes': 'scene list', 'GET /api/scene': 'current scene JSON',
  'POST /api/scene {name}': 'load scene: living_room, test_track, outdoor_park (80 x 80 m terrain), apartment, office, warehouse, supermarket, city_block. GET /api/state car.ground = floor under each wheel; POST /api/randomize {seed, layout:true} moves things (regenerates the park)', 'POST /api/reset {x,z,yawDeg}': 'reset car (default: scene start)',
  'POST /api/esp/cmd {msg}': 'send a control message through the ESP32 firmware (same path as the page), e.g. "button:up:down"',
  'POST /api/esp/stop': 'POST /stop on the ESP32 firmware',
  'POST /api/uart {data, usart=3}': 'inject raw bytes into an STM32 USART (bypasses the ESP32); usart 2 = ASR-PRO voice module line',
  'POST /api/pause | /api/resume': 'freeze / resume physics',
  'POST /api/config {motorSpread, seed, mu, supplyVoltage}': 'physics / noise parameters',
  'POST /api/fault {...}': 'fault injection (GET: current). uartDrop / uartDropByte (prob), uartDropNextNewline; cameraFrozen, cameraDropProb, cameraDelayMs; wifi {latencyMs, jitterMs, lossProb, down}, wifiReset; battery {voltage, rInt} | null; odomDropout, gyroBiasDegS, tof "ok|dead|stuck", tofNoiseM; stm32Reset; clear',
  'POST /api/randomize {seed, strength, physics, network, appearance, layout} | {reset:true}': 'domain randomization (all four when none is named); GET: current',
  'GET /api/capture': 'one rendered camera frame (base64 JPEG) + labelled objects of that same frame, for detector datasets',
  'POST /api/proc/restart {name: stm32|esp32|camera|agent}': 'restart (power-cycle) a component',
  'POST /api/record/start {note} | /api/record/stop': 'record UART input + trajectory to recordings/',
  'POST /api/replay {id} | GET /api/replay': 'replay a recording into the STM32 and compare trajectories',
  'POST /api/object {id, x, y, z}': 'move a dynamic object',
  'POST /api/shutdown': 'stop the simulator (hub + all child processes)',
};

async function handleApi(req, res, u) {
  const p = u.pathname;
  const body = req.method === 'POST' ? await readBody(req) : '';
  let b = {};
  if (body) { try { b = JSON.parse(body); } catch { b = { raw: body }; } }
  if (p === '/api' || p === '/api/') return json(res, 200, API_DOC);
  if (p === '/api/health') {
    const pr = {};
    for (const [k, v] of Object.entries(procs)) pr[k] = { running: !!v.child, pid: v.child ? v.pid : null, restarts: v.restarts, lastExit: v.lastExit || null };
    return json(res, 200, { ok: stm32.up && esp.up, links: { stm32: stm32.up, esp32: esp.up, stm32RttUs: stm32.bestRtt, esp32RttUs: esp.bestRtt }, procs: pr,
      renderer: [...clients].some(c => c.role === 'camera'), clock: nowUs() - lastTick < 20000,
      urls: { simulator: `http://${PUBLIC_HOST}:${OPT.httpPort}/`, ps2Page: `http://${PUBLIC_HOST}:${OPT.espHttpPort}/`, stream: `http://${PUBLIC_HOST}:${OPT.streamPort}/stream` } });
  }
  if (p === '/api/state') return json(res, 200, stateSnapshot(true));
  if (p === '/api/odom') return json(res, 200, odomPayload());
  if (p === '/api/metrics') return json(res, 200, metricsSnapshot());
  if (p === '/api/logs') {
    const since = +(u.searchParams.get('since') || 0);
    const src = u.searchParams.get('src');
    const lv = u.searchParams.get('level');
    const order = { debug: 0, info: 1, warn: 2, error: 3 };
    const limit = +(u.searchParams.get('limit') || 500);
    let out = logs.filter(e => e.seq > since && (!src || e.src === src) && (!lv || order[e.level] >= order[lv]));
    if (out.length > limit) out = out.slice(-limit);
    return json(res, 200, { last: logSeq, entries: out });
  }
  if (p === '/api/camera.jpg') {
    // a frame rendered from a pose at or after this request (max 1 s wait)
    const reqT = physT;
    cameraDemand();
    await waitFreshFrame(reqT, 1000);
    if (!latestJpeg) return json(res, 503, { error: 'no frame yet (renderer not connected?)' });
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache', 'X-Frame-Seq': String(latestJpegMeta.seq) });
    return res.end(latestJpeg);
  }
  if (p === '/api/detect') {
    const cam = [...clients].find(c => c.role === 'camera' && c.readyState === 1);
    if (!cam) return json(res, 503, { error: 'camera renderer not connected' });
    cameraDemand(5000);
    const id = ++detectSeq;
    const minScore = +(u.searchParams.get('minScore') || 0.4);
    const model = u.searchParams.get('model') || 'coco'; // 'none': ground truth only (fast, ~1 frame)
    // the camera faults apply to this path too (the agent's simcam detector reads it)
    if (camFault.frozen) { await new Promise(r => setTimeout(r, 1000)); return json(res, 504, { error: 'camera frozen: no frame' }); }
    if (camFault.dropProb > 0 && Math.random() < camFault.dropProb) { await new Promise(r => setTimeout(r, 50)); return json(res, 504, { error: 'frame dropped' }); }
    const tRender = Date.now();
    const r = await new Promise((resolve) => {
      const to = setTimeout(() => { detectWait.delete(id); resolve({ error: 'detector timeout (first call loads the model, ~10-30 s)' }); }, 60000);
      detectWait.set(id, (m) => { clearTimeout(to); resolve(m); });
      cam.send(JSON.stringify({ type: 'detect', id, minScore, model }));
    });
    if (camFault.delayMs > 0) await new Promise(rr => setTimeout(rr, camFault.delayMs));
    r.ageMs = Date.now() - tRender; // how old the frame is when the answer leaves (capture timestamp for the client)
    return json(res, r.error ? 504 : 200, r);
  }
  if (p === '/api/scenes') return json(res, 200, listScenes());
  if (p === '/api/scene' && req.method === 'GET') return json(res, 200, { scene: world.scene, car: world.car });
  if (p === '/api/scene' && req.method === 'POST') {
    const s = getScene(b.name);
    if (!s) return json(res, 404, { error: 'unknown scene', scenes: listScenes() });
    if (randomization) randomization = { ...randomization, layout: false, appearance: undefined }; // physics / network stay
    setScene(s);
    log('hub', `scene loaded: ${b.name}`);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/reset') {
    const start = world.scene.car.start;
    const pose = [b.x ?? start[0], b.z ?? start[1], b.yawDeg !== undefined ? b.yawDeg * Math.PI / 180 : start[2]];
    if (b.scene) world.load(JSON.parse(JSON.stringify(sceneDef)));
    world.resetCar(pose);
    odomFault.yawOffset = 0;
    if (b.scene) broadcast({ type: 'scene', scene: world.scene, car: world.car });
    log('hub', `car reset to x=${pose[0].toFixed(2)} z=${pose[1].toFixed(2)} yaw=${(pose[2] * 180 / Math.PI).toFixed(0)}deg${b.scene ? ' (scene reset)' : ''}`);
    return json(res, 200, { ok: true, pose });
  }
  if (p === '/api/esp/cmd') {
    const msg = b.msg || b.raw || '';
    recentCmdHttp = nowUs();
    const r = await espRequest('POST', '/cmd', msg);
    return json(res, r.status === 200 ? 200 : 502, r);
  }
  if (p === '/api/esp/stop') return json(res, 200, await espRequest('POST', '/stop', ''));
  if (p === '/api/uart') {
    const usart = b.usart || 3;
    const data = b.hex ? b.hex : Buffer.from(String(b.data ?? ''), 'latin1').toString('hex');
    stm32.send(`RX ${usart} ${b.baud || 9600} ${data}\n`);
    record.onUart(usart, b.baud || 9600, data, nowUs());
    pendingTx = { t: nowUs(), httpT: null };
    log('uart', `API -> STM32 USART${usart} "${Buffer.from(data, 'hex').toString('latin1').replace(/\n/g, '\\n')}"`);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/shutdown' && req.method === 'POST') { json(res, 200, { ok: true }); setTimeout(shutdown, 50); return; }
  if (p === '/api/pause') { paused = true; log('hub', 'physics paused'); return json(res, 200, { paused }); }
  if (p === '/api/resume') { paused = false; log('hub', 'physics resumed'); return json(res, 200, { paused }); }
  if (p === '/api/config') {
    if (req.method === 'POST') {
      if (b.motorSpread !== undefined || b.seed !== undefined) {
        world.noise.motorSpread = b.motorSpread ?? world.noise.motorSpread;
        world.noise.seed = b.seed ?? world.noise.seed;
        world.applyNoise();
      }
      for (const k of ['mu', 'supplyVoltage', 'l298nDrop', 'rollerResistance']) if (b[k] !== undefined) world.car[k] = +b[k];
      log('hub', `config updated ${JSON.stringify(b)}`);
    }
    return json(res, 200, { noise: world.noise, car: world.car });
  }
  if (p === '/api/fault') {
    if (req.method === 'POST') {
      if (b.clear) clearFaults();
      if (b.uartDrop !== undefined) uartFault.drop = +b.uartDrop;
      if (b.uartDropByte !== undefined) uartFault.dropByte = +b.uartDropByte;
      if (b.uartDropNextNewline !== undefined) uartFault.dropNextNewline = !!b.uartDropNextNewline;
      if (b.cameraFrozen !== undefined) camFault.frozen = !!b.cameraFrozen;
      if (b.cameraDropProb !== undefined) camFault.dropProb = +b.cameraDropProb;
      if (b.cameraDelayMs !== undefined) camFault.delayMs = +b.cameraDelayMs;
      if (b.wifi) for (const l of wifiLinks()) l.set(b.wifi);
      if (b.wifiReset) for (const l of wifiLinks()) l.resetAll();
      if (b.battery !== undefined) setBattery(b.battery);
      if (b.odomDropout !== undefined) odomFault.dropout = !!b.odomDropout;
      if (b.gyroBiasDegS !== undefined) { odomFault.gyroBiasDegS = +b.gyroBiasDegS; odomFault.lastT = 0; }
      if (b.tof !== undefined) { odomFault.tof = b.tof || 'ok'; odomFault.tofStuckAt = undefined; }
      if (b.tofNoiseM !== undefined) odomFault.tofNoiseM = +b.tofNoiseM;
      if (b.stm32Reset) await restartProc('stm32'); // brown-out: the MCU reboots, pins float meanwhile
      log('hub', `faults: ${JSON.stringify(faultState())}`, 'warn');
    }
    return json(res, 200, faultState());
  }
  if (p === '/api/randomize') {
    // {seed, physics, network, appearance, layout: true|false, strength: 0..1} or {reset: true}
    if (req.method === 'GET') return json(res, 200, randomization || { none: true });
    if (b.reset) { resetRandomization(); return json(res, 200, { ok: true, reset: true }); }
    const seed = (b.seed ?? Math.floor(Math.random() * 1e6)) >>> 0, k = b.strength ?? 1;
    const all = b.physics === undefined && b.network === undefined && b.appearance === undefined && b.layout === undefined;
    const want = (x) => all || !!b[x];
    // only the parts asked for change; the others keep their earlier draw
    const out = { seed, strength: k };
    if (want('physics')) {
      out.physics = DR.randomPhysics(seed, k); out.car = DR.applyPhysics(world, out.physics);
      const cp = world.carPose(); world.resetCar([cp.pos[0], cp.pos[2], cp.yaw]); // mass is set when the body is built
    }
    if (want('network')) { out.network = DR.randomNetwork(seed, k); for (const l of wifiLinks()) l.set(out.network); }
    if (want('layout') || want('appearance')) {
      let def = JSON.parse(JSON.stringify(baseSceneDef));
      const start = def.car.start;
      if (want('layout')) def = DR.randomLayout(def, seed, { strength: k, keepClear: [{ x: start[0], z: start[1], r: 0.35 }] });
      if (want('appearance')) { out.appearance = DR.randomAppearance(seed, k); DR.recolor(def, out.appearance); }
      out.layout = want('layout');
      setScene(def, true);
    }
    randomization = { ...(randomization || {}), ...out };
    log('hub', `domain randomization seed ${seed}: ${Object.keys(out).filter(x => !['seed', 'strength', 'car'].includes(x)).join(', ')}`);
    return json(res, 200, out);
  }
  if (p === '/api/capture') {
    // one rendered frame + the labels of that same frame (for building detector datasets)
    const cam = [...clients].find(c => c.role === 'camera' && c.readyState === 1);
    if (!cam) return json(res, 503, { error: 'camera renderer not connected' });
    const id = ++detectSeq;
    const r = await new Promise((resolve) => {
      const to = setTimeout(() => { detectWait.delete(id); resolve({ error: 'capture timeout' }); }, 10000);
      detectWait.set(id, (m) => { clearTimeout(to); resolve(m); });
      cam.send(JSON.stringify({ type: 'detect', id, model: 'capture', quality: +(u.searchParams.get('quality') || 0) }));
    });
    return json(res, r.error ? 504 : 200, r);
  }
  if (p === '/api/proc/restart') {
    const name = b.name;
    if (!['stm32', 'esp32', 'camera', 'agent'].includes(name)) return json(res, 400, { error: 'name must be stm32|esp32|camera|agent' });
    await restartProc(name);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/record/start') { record.start(b.note); return json(res, 200, { ok: true }); }
  if (p === '/api/record/stop') { const r = record.stop(); return json(res, r ? 200 : 400, r ? { id: r.id, uartCount: r.uartCount, duration: r.duration } : { error: 'not recording' }); }
  if (p === '/api/replay' && req.method === 'GET') return json(res, 200, { running: !!replay.run, last: replay.lastResult || null });
  if (p === '/api/replay') {
    let rec = b.recording;
    if (!rec && b.id) {
      const f = path.join(SIM_ROOT, 'recordings', b.id + '.json');
      if (!fs.existsSync(f)) return json(res, 404, { error: 'recording not found' });
      rec = JSON.parse(fs.readFileSync(f, 'utf8'));
    }
    if (!rec) return json(res, 400, { error: 'id or recording required' });
    replay.start(rec);
    return json(res, 200, { ok: true, duration: rec.duration });
  }
  if (p === '/api/object') {
    const body2 = world.bodies.get(b.id);
    if (!body2) return json(res, 404, { error: 'no such dynamic object' });
    body2.setTranslation({ x: b.x, y: b.y ?? body2.translation().y, z: b.z }, true);
    body2.setLinvel({ x: 0, y: 0, z: 0 }, true);
    body2.setAngvel({ x: 0, y: 0, z: 0 }, true);
    return json(res, 200, { ok: true });
  }
  return json(res, 404, { error: 'unknown endpoint', see: '/api' });
}

// /api/agent/* -> agent/server.js (streams, so SSE events pass through)
function proxyAgent(req, res, u) {
  const r = http.request({ host: '127.0.0.1', port: OPT.agentPort, method: req.method, path: (u.pathname.slice('/api/agent'.length) || '/') + u.search,
    headers: { 'Content-Type': req.headers['content-type'] || 'application/json' } }, (pr) => {
    res.writeHead(pr.statusCode, pr.headers);
    pr.pipe(res);
  });
  r.on('error', (e) => { if (!res.headersSent) json(res, 502, { error: 'agent not running: ' + e.message }); else res.end(); });
  req.pipe(r);
  res.on('close', () => r.destroy());
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (u.pathname === '/api/agent' || u.pathname.startsWith('/api/agent/')) return proxyAgent(req, res, u);
    if (u.pathname.startsWith('/api')) return await handleApi(req, res, u);
    if (u.pathname === '/config.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript', 'Cache-Control': 'no-cache' });
      return res.end(`window.SIM_CONFIG=${JSON.stringify({ espPort: OPT.espHttpPort, streamPort: OPT.streamPort })};`);
    }
    if (serveStatic(req, res, u.pathname === '/' ? '/index.html' : u.pathname)) return;
    res.writeHead(404); res.end('not found');
  } catch (e) {
    log('hub', `HTTP ${req.url} failed: ${e.stack}`, 'error');
    if (!res.headersSent) json(res, 500, { error: e.message });
  }
});

const wss = new WebSocketServer({ server, path: '/ws', perMessageDeflate: false });
wss.on('connection', (ws, req) => {
  const role = new URL(req.url, 'http://x').searchParams.get('role') || 'viewer';
  ws.role = role;
  clients.add(ws);
  ws.send(JSON.stringify({ type: 'hello', scene: world.scene, car: world.car, camcfg: fw.esp32.camcfg, demand: Date.now() < camDemandUntil }));
  ws.send(JSON.stringify(posePayload()));
  if (role === 'viewer') ws.send(JSON.stringify({ type: 'log', entries: logs.slice(-200) }));
  if (role === 'camera') log('hub', 'camera renderer connected');
  ws.on('message', (data, isBinary) => {
    if (isBinary && role === 'camera') return onCameraFrame(Buffer.from(data));
    if (!isBinary && role === 'camera') {
      let m; try { m = JSON.parse(data.toString()); } catch { return; }
      if (m.type === 'detections' && detectWait.has(m.id)) { const cb = detectWait.get(m.id); detectWait.delete(m.id); delete m.type; cb(m); }
    }
  });
  ws.on('close', () => { clients.delete(ws); if (role === 'camera') log('hub', 'camera renderer disconnected', 'warn'); });
  ws.on('error', () => {});
});

// ------------------------------------------------------------------- main
async function main() {
  await initRapier();
  const scene = getScene(OPT.scene) || getScene('living_room');
  world = new World({ scene });
  sceneDef = JSON.parse(JSON.stringify(scene)); baseSceneDef = JSON.parse(JSON.stringify(scene));
  if (!OPT.noWifiModel) Object.assign(wifi, startWifiWorker([
    { name: 'http', listenPort: OPT.espHttpPort, bind: BIND, targetPort: OPT.espInternalPort },
    { name: 'stream', listenPort: OPT.streamPort, bind: BIND, targetPort: OPT.streamInternalPort },
  ], (m, l) => log('hub', m, l)));
  log('hub', `scene ${scene.name} loaded, physics ${1 / DT} Hz`);
  server.listen(OPT.httpPort, BIND, () => log('hub', `simulator UI: http://${PUBLIC_HOST}:${OPT.httpPort}/  (API: /api)`));
  if (OPT.open) {
    // open the browser once firmware links are up (max 15 s)
    const t0 = Date.now();
    const iv = setInterval(() => {
      if ((stm32.up && esp.up) || Date.now() - t0 > 15000) {
        clearInterval(iv);
        spawn('cmd', ['/c', 'start', '', `http://${PUBLIC_HOST}:${OPT.httpPort}/`], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      }
    }, 300);
  }
  physT = nowUs() - PHYS_LAG_US;
  if (!OPT.noProcs) {
    startProc('clock');
    startProc('stm32');
    startProc('esp32');
  } else if (fs.existsSync(path.join(OPT.binDir, 'simclock.exe'))) {
    startProc('clock');
  }
  if (!OPT.noAgent) startProc('agent');
  if (!OPT.noRenderer) {
    setTimeout(() => startProc('camera'), 500);
    // watchdog: renderer must stay connected
    setInterval(() => {
      const p = procs.camera;
      const connected = [...clients].some(c => c.role === 'camera');
      if (p && p.child && !connected && Date.now() - p.startedAt > 15000) {
        log('hub', 'camera renderer not connected for 15 s, restarting it', 'warn');
        restartProc('camera');
      }
    }, 5000);
  }
}

async function shutdown() {
  log('hub', 'shutting down');
  await Promise.all(Object.keys(procs).map(stopProc));
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown); // console window closed
process.on('exit', () => {
  // last resort: never leave firmware / browser processes behind
  for (const p of Object.values(procs)) {
    if (p.child && p.child.exitCode === null) {
      try { require('child_process').spawnSync('taskkill', ['/PID', String(p.child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* ignore */ }
    }
  }
});
process.on('uncaughtException', (e) => log('hub', `uncaught: ${e.stack}`, 'error'));

main();
