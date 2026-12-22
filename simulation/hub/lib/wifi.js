'use strict';
// Wi-Fi link model between the clients (phone page, agent, tests) and the ESP32.
//
// The ESP32 firmware listens on internal ports; this forwards the public ports to them byte for
// byte, so a fault can be put "on the air" without touching the firmware:
//   latencyMs / jitterMs   one-way delay added to every chunk, per direction (order is kept, as TCP does)
//   lossProb               probability that a chunk hits a lost frame: TCP retransmits, so it arrives
//                          late (200-400 ms extra, like an 802.11 retry + TCP RTO), never corrupted
//   down                   the radio link is gone: nothing gets through in either direction (data is
//                          held, new connections wait); when it comes back, held data is delivered
//                          to the connections the client has not given up on
//   resetAll()             drop every open connection (AP reboot / roaming)
const net = require('net');

class WifiLink {
  constructor(name, { listenPort, bind, targetPort, log }) {
    this.name = name;
    this.targetPort = targetPort;
    this.log = log || (() => {});
    this.fault = { latencyMs: 0, jitterMs: 0, lossProb: 0, down: false };
    this.conns = new Set();
    this.stats = { conns: 0, bytesUp: 0, bytesDown: 0, delayedChunks: 0, heldChunks: 0 };
    this.server = net.createServer({ allowHalfOpen: true }, (c) => this.accept(c));
    this.server.on('error', (e) => this.log(`${name} proxy error: ${e.message}`, 'error'));
    this.server.listen(listenPort, bind);
  }

  set(f) {
    const was = this.fault.down;
    for (const k of ['latencyMs', 'jitterMs', 'lossProb']) if (f[k] !== undefined) this.fault[k] = Math.max(0, +f[k] || 0);
    if (f.down !== undefined) this.fault.down = !!f.down;
    // (a connection whose client has not sent anything yet has no upstream side to flush)
    if (was && !this.fault.down) for (const c of this.conns) if (c.up) { c.up.flush(); c.down.flush(); }
  }
  get faulty() { const f = this.fault; return f.down || f.latencyMs > 0 || f.jitterMs > 0 || f.lossProb > 0; }

  resetAll() { for (const c of [...this.conns]) c.destroy(); }

  accept(client) {
    client.setNoDelay(true);
    this.stats.conns++;
    // connect to the ESP32 only when the client's first bytes are here: its web server polls an
    // accepted connection with 1 ms sleeps, so a connection that is open before the request
    // arrives costs an extra sleep (a phone connects and sends at once, like this)
    const early = [];
    let clientEnded = false;
    const conn = { destroy: () => { client.destroy(); if (conn.server) conn.server.destroy(); this.conns.delete(conn); } };
    this.conns.add(conn);
    const kill = () => conn.destroy();
    client.on('error', kill);
    const open = () => {
      if (conn.server) return;
      const server = net.connect({ port: this.targetPort, host: '127.0.0.1', allowHalfOpen: true });
      server.setNoDelay(true);
      conn.server = server;
      conn.up = new Pipe(this, client, server, 'bytesUp');
      conn.down = new Pipe(this, server, client, 'bytesDown');
      client.removeListener('data', onEarly);
      for (const d of early) conn.up.push(d);
      if (clientEnded) { conn.up.ending = true; conn.up.maybeEnd(); }
      server.on('error', kill);
      let closed = 0;
      const onClose = () => { if (++closed === 2) this.conns.delete(conn); };
      client.on('close', onClose); server.on('close', onClose);
    };
    const onEarly = (d) => { early.push(d); open(); };
    client.on('data', onEarly);
    client.once('end', () => { clientEnded = true; if (!conn.server) client.end(); });
  }
}

// one direction of one connection: delays chunks without reordering them
class Pipe {
  constructor(link, from, to, stat) {
    this.link = link; this.to = to; this.stat = stat;
    this.held = [];        // chunks waiting while the link is down
    this.lastAt = 0;       // delivery time of the previous chunk (keeps order)
    this.pending = 0;
    this.ending = false;
    from.on('data', (d) => this.push(d));
    from.on('end', () => { this.ending = true; this.maybeEnd(); });
  }
  maybeEnd() { if (this.ending && !this.pending && !this.held.length && !this.to.destroyed) this.to.end(); }
  push(d) {
    const f = this.link.fault;
    this.link.stats[this.stat] += d.length;
    if (f.down) { this.held.push(d); this.link.stats.heldChunks++; return; }
    this.schedule(d);
  }
  schedule(d) {
    const f = this.link.fault;
    if (!f.latencyMs && !f.jitterMs && !f.lossProb && !this.pending) { this.write(d); return; }
    let delay = f.latencyMs + Math.random() * f.jitterMs;
    if (f.lossProb && Math.random() < f.lossProb) { delay += 200 + Math.random() * 200; this.link.stats.delayedChunks++; }
    const now = Date.now();
    const at = Math.max(now + delay, this.lastAt);
    this.lastAt = at;
    this.pending = (this.pending || 0) + 1;
    setTimeout(() => { this.pending--; this.write(d); this.maybeEnd(); }, at - now);
  }
  flush() { const h = this.held; this.held = []; for (const d of h) this.schedule(d); this.maybeEnd(); }
  write(d) { if (!this.to.destroyed) this.to.write(d); }
}

module.exports = { WifiLink };

// ------------------------------------------------------------------ worker thread
// The hub runs the links in a worker thread: on the hub's own event loop (busy with the 1 kHz
// physics and the broadcasts) every forwarded chunk waited for its turn, adding ~4 ms to each
// HTTP request (p95 +25 ms).  Control messages: {cmd:'set', name, fault} / {cmd:'reset', name}.
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

if (!isMainThread && workerData && workerData.wifiLinks) {
  const links = {};
  for (const l of workerData.wifiLinks) {
    links[l.name] = new WifiLink(l.name, { ...l, log: (m, level) => parentPort.postMessage({ type: 'log', msg: m, level }) });
  }
  parentPort.on('message', (m) => {
    const l = links[m.name];
    if (!l) return;
    if (m.cmd === 'set') l.set(m.fault);
    if (m.cmd === 'reset') l.resetAll();
  });
  setInterval(() => parentPort.postMessage({ type: 'stats', stats: Object.fromEntries(Object.entries(links).map(([k, l]) => [k, l.stats])) }), 1000).unref();
}

// main-thread handle: same set() / resetAll() / fault / stats as a WifiLink
function startWifiWorker(specs, log) {
  let worker;
  const handles = {};
  for (const s of specs) {
    handles[s.name] = {
      name: s.name,
      fault: { latencyMs: 0, jitterMs: 0, lossProb: 0, down: false },
      stats: {},
      set(f) {
        for (const k of ['latencyMs', 'jitterMs', 'lossProb']) if (f[k] !== undefined) this.fault[k] = Math.max(0, +f[k] || 0);
        if (f.down !== undefined) this.fault.down = !!f.down;
        worker.postMessage({ cmd: 'set', name: s.name, fault: f });
      },
      resetAll() { worker.postMessage({ cmd: 'reset', name: s.name }); },
    };
  }
  const start = () => {
    worker = new Worker(__filename, { workerData: { wifiLinks: specs }, resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 4 } });
    worker.on('message', (m) => {
      if (m.type === 'stats') for (const [k, v] of Object.entries(m.stats)) if (handles[k]) handles[k].stats = v;
      if (m.type === 'log' && log) log(m.msg, m.level);
    });
    worker.on('error', (e) => log && log('wifi worker: ' + (e.stack || e.message), 'error'));
    // the public ports must not disappear: restart it, with the faults that were set
    worker.on('exit', (code) => {
      log && log(`wifi worker exited (${code}), restarting`, 'error');
      setTimeout(() => { start(); for (const h of Object.values(handles)) worker.postMessage({ cmd: 'set', name: h.name, fault: h.fault }); }, 200);
    });
  };
  start();
  return handles;
}

module.exports.startWifiWorker = startWifiWorker;
