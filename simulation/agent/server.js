#!/usr/bin/env node
'use strict';
// Agent service.  The hub starts it automatically (port 8002, proxied as /api/agent/*); it can
// also run on its own next to a real car:
//
//   node agent/server.js [--port 8002] [--esp http://192.168.4.1] [--sim http://127.0.0.1:8000 | --no-sim]
//                        [--odometry sim|none|ws://car/odom] [--car-mode full|legacy]
//
// Real car: node agent/server.js --esp http://<car ip> --no-sim  (open loop on the calibrated model
// from tools/calibrate.js; add --odometry ws://... once the car has an IMU / encoder board that
// streams pose samples, see agent/car_io.js).
//
// Endpoints (JSON):
//   POST /run     {instruction, profile?, wait?}  natural-language task (preempts a running one)
//   POST /stop                                     abort + stop motors
//   POST /plan    {steps:[{do:"turn",degrees:90},...], wait?}  run a plan written by an outside
//                 planner (e.g. Claude Code through tools/mcp_server.js)
//   POST /skill   {name, args}                     run one skill, return its result
//   POST /car_mode {mode}                        legacy = the car as sold (camera + speed model only) | full
//   POST /profile {name}                           choose the LLM profile
//   GET  /status, /skills, /events (Server-Sent Events: every step as it happens)
const http = require('http');
const os = require('os');
const { CarIO } = require('./car_io');
const { Agent } = require('./agent');
const { SKILLS, runSkill, catalog, loadLearned, saveLearned } = require('./skills');
loadLearned();
const { loadConfig } = require('./llm');

// the 100 Hz control loops must not wait for the camera renderer (Edge runs it above normal)
try { os.setPriority(os.constants.priority.PRIORITY_ABOVE_NORMAL); } catch { /* not allowed: runs at normal */ }
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d; };
const PORT = +arg('--port', process.env.AGENT_PORT || 8002);
const cfg = loadConfig();
// --model <file.json>: open-loop motion model (e.g. a calibration result) instead of config.json's
if (arg('--model')) { const m = JSON.parse(require('fs').readFileSync(arg('--model'), 'utf8')); cfg.model = { ...(cfg.model || {}), ...(m.model || m) }; }
const io = new CarIO({ espUrl: arg('--esp', cfg.espUrl), simUrl: argv.includes('--no-sim') ? null : arg('--sim'), model: cfg.model,
  odometry: arg('--odometry', cfg.odometry), cmdTimeoutMs: cfg.cmdTimeoutMs, carMode: arg('--car-mode', cfg.carMode) });
const agent = new Agent(io, { profile: arg('--profile') });
// onboard perception: 'auto' = simcam in the simulator, yolox on a real car
const { Perception } = require('./vision/perception');
io.perception = new Perception(io, { backend: arg('--perception', cfg.perception || 'auto'), model: cfg.detectorModel, camera: cfg.camera });

const sse = new Set();
const recent = [];
agent.on('event', (e) => {
  recent.push(e); if (recent.length > 300) recent.shift();
  const s = `data: ${JSON.stringify(e)}\n\n`;
  for (const r of sse) r.write(s);
  if (e.type === 'start') console.log(`task "${e.instruction}" (${e.profile})`);
  if (e.type === 'step_end') console.log(`  ${e.ok ? 'ok ' : 'ERR'} ${e.name}: ${e.text}`);
  if (e.type === 'done') saveLearned();
  if (e.type === 'done') console.log(`  => ${e.ok ? 'done' : 'failed'}: ${e.summary} [first action ${e.stats.firstActionMs ?? '-'} ms, total ${e.stats.totalMs} ms, llm calls ${e.stats.llmCalls}]`);
});

function json(res, code, o) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(o));
}
function body(req) {
  return new Promise((r) => { let b = ''; req.on('data', d => { b += d; }); req.on('end', () => { try { r(b ? JSON.parse(b) : {}); } catch { r({ raw: b }); } }); });
}
function profiles() {
  return Object.entries(agent.profiles()).map(([k, p]) => ({ name: k, title: p.title || k, provider: p.provider, model: p.model,
    ready: p.provider === 'rules' || p.provider === 'anthropic' || !p.apiKeyEnv || !!process.env[p.apiKeyEnv] }));
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname.replace(/\/+$/, '') || '/';
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type' }); return res.end(); }
    if (p === '/') return json(res, 200, { endpoints: ['POST /record/start {note}', 'POST /record/stop (drive log -> recordings/)', 'POST /run {instruction, profile?, wait?}', 'POST /stop', 'POST /plan {steps, wait?}', 'POST /skill {name,args}', 'POST /profile {name}', 'POST /car_mode {mode: legacy|full}', 'POST /perception {backend: simcam|yolox}', 'GET /status', 'GET /skills', 'GET /events (SSE)'] });
    if (p === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'Access-Control-Allow-Origin': '*' });
      res.write(': hello\n\n');
      sse.add(res);
      const ka = setInterval(() => res.write(': ka\n\n'), 15000);
      req.on('close', () => { sse.delete(res); clearInterval(ka); });
      return;
    }
    if (p === '/status') {
      return json(res, 200, { busy: agent.busy, instruction: agent.current && agent.current.instruction, profile: agent.profileName, profiles: profiles(),
        carMode: io.carMode, carModes: io.odometryKind === 'none' ? ['legacy'] : ['full', 'legacy'],
        odometry: io.hasPose ? `${io.odo.name} (closed loop)` : 'none: open-loop model', backend: io.backendInfo(), model: io.model, pose: io.pose(), cmdLatencyMs: io.cmdLatency(),
        perception: { backend: io.perception.backendName, model: io.perception.backend && io.perception.backend.name, last: io.perception.last,
          backends: io.sim && io.carMode === 'full' ? ['simcam', 'yolox'] : ['yolox'] },
        memory: agent.memoryList(), recent: recent.slice(-50) });
    }
    if (p === '/skills') return json(res, 200, { catalog: catalog(), skills: Object.keys(SKILLS) });
    if (req.method !== 'POST') return json(res, 404, { error: 'unknown' });
    const b = await body(req);
    if (p === '/stop') { await agent.stop(); return json(res, 200, { ok: true }); }
    if (p === '/record/start') {
      // drive log (agent/drive_log.js): every command to the ESP32 + the pose track, for replay in the simulator
      const DL = require('./drive_log');
      io.recorder = new DL.DriveRecorder(() => io.pose());
      io.recorder.start({ note: b.note || '', source: io.sim ? 'sim' : 'real', esp: io.esp.origin, odometry: io.backendInfo().odometry });
      return json(res, 200, { ok: true });
    }
    if (p === '/record/stop') {
      if (!io.recorder || !io.recorder.active) return json(res, 400, { error: 'not recording' });
      const DL = require('./drive_log');
      const log = io.recorder.stop();
      io.recorder = null;
      if (io.sim) { try { const c = await (await fetch(io.sim + '/api/config')).json(); log.sim = { scene: (await (await fetch(io.sim + '/api/scene')).json()).scene.name, car: c.car, noise: c.noise }; } catch { /* sim gone */ } }
      const f = DL.save(log, require('path').join(__dirname, '..', 'recordings'));
      return json(res, 200, { ok: true, file: f, commands: log.commands.length, duration: log.duration });
    }
    if (p === '/car_mode') { await agent.setCarMode(b.mode); return json(res, 200, { ok: true, carMode: io.carMode, perception: io.perception.backendName }); }
    if (p === '/perception') {
      if (b.backend === 'simcam' && io.carMode === 'legacy') return json(res, 400, { error: 'simcam reads the renderer; in legacy mode only yolox (camera pictures) is allowed' });
      // {backend: simcam|yolox, model?: "yolox_tiny_sim" (agent/models/<name>.onnx) or a path; "" = default}
      if (b.model !== undefined) io.perception.opt.model = !b.model ? cfg.detectorModel : /[\\/]|\.onnx$/.test(b.model) ? b.model : require('path').join(__dirname, 'models', b.model + '.onnx');
      const name = await io.perception.setBackend(b.backend);
      return json(res, 200, { ok: true, backend: io.perception.backendName, model: name });
    }
    if (p === '/profile') { agent.setProfile(b.name, b.define); return json(res, 200, { ok: true, profile: agent.profileName }); }
    if (p === '/run' || p === '/plan') {
      let job;
      if (p === '/run') {
        if (!b.instruction) return json(res, 400, { error: 'instruction required' });
        job = agent.run(b.instruction, { profile: b.profile, maxRounds: b.maxRounds });
      } else {
        if (!Array.isArray(b.steps) || !b.steps.length) return json(res, 400, { error: 'steps required' });
        job = agent.runPlan(b.steps, b.note);
      }
      if (b.wait) return json(res, 200, await job);
      job.catch(() => {});
      return json(res, 202, { ok: true, started: true });
    }
    if (p === '/skill') {
      if (!SKILLS[b.name]) return json(res, 400, { error: 'unknown skill' });
      if (agent.busy) await agent.stop();
      const ctl = new AbortController();
      const r = await runSkill({ io, signal: ctl.signal, cfg: agent.cfg, emit() {} }, b.name, b.args || {});
      const pose = io.pose();
      if (r.data && r.data.objects) agent.remember(r.data.objects, pose);
      if (r.data && r.data.object) agent.remember([r.data.object], pose);
      return json(res, 200, r);
    }
    return json(res, 404, { error: 'unknown' });
  } catch (e) {
    json(res, 500, { error: e.message });
  }
});

(async () => {
  const ok = await io.connect();
  try { console.log(`agent: perception ${await io.perception.setBackend(io.carMode === 'legacy' ? 'yolox' : io.perception.opt.backend)}`); } catch (e) { console.log('agent: perception not ready: ' + e.message); }
  io.act.startProbe();
  io.act.events = (e) => { console.log(`agent: ${e.type === 'link' ? `Wi-Fi link to the car ${e.up ? `back after ${e.afterMs} ms` : 'DOWN (commands time out)'}` : 'pending stop delivered'}`); agent.emit('event', { type: 'link', ...e }); };
  console.log(`agent: odometry ${ok ? 'from ' + io.odo.name : 'not available, open-loop'}; LLM profile "${agent.profileName}"`);
  server.listen(PORT, '127.0.0.1', () => console.log(`agent: http://127.0.0.1:${PORT}/`));
})();
process.on('SIGTERM', async () => { await io.stop().catch(() => {}); process.exit(0); });
process.on('SIGINT', async () => { await io.stop().catch(() => {}); process.exit(0); });
