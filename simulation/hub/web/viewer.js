// Viewer page: original ESP32 remote page (iframe) + 3D world + HUD + logs.
import { World3D, THREE, clearDistance } from '/world3d.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const $ = (id) => document.getElementById(id);
const CFG = window.SIM_CONFIG || { espPort: 8001, streamPort: 8080 };
const host = location.hostname;

// ------------------------------------------------------------ ESP32 page
const ps2 = $('ps2');
ps2.src = `http://${host}:${CFG.espPort}/`;
function fitPs2() {
  const wrap = $('ps2wrap');
  const h = wrap.clientHeight;
  const s = Math.min(1, h / 860);
  ps2.style.transform = `scale(${s})`;
  wrap.style.width = `${Math.round(420 * s)}px`;
}
addEventListener('resize', fitPs2);
fitPs2();

// ------------------------------------------------------------------ 3D
const world = new World3D({ shadows: true });
const view = $('view');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(2, devicePixelRatio));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
view.prepend(renderer.domElement);
const cam = new THREE.PerspectiveCamera(55, 1, 0.02, 200);
cam.position.set(-3.5, 2.2, 1.8);
const orbit = new OrbitControls(cam, renderer.domElement);
orbit.enableDamping = true;
orbit.target.set(0, 0, 0);
let mode = 'chase';
function resize() {
  const w = view.clientWidth, h = view.clientHeight;
  renderer.setSize(w, h, false);
  cam.aspect = w / h; cam.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(view);

for (const b of document.querySelectorAll('#views button[data-v]')) {
  b.onclick = () => {
    mode = b.dataset.v;
    document.querySelectorAll('#views button[data-v]').forEach(x => x.classList.toggle('on', x === b));
    orbit.enabled = mode === 'orbit';
    if (mode === 'orbit' && world.car) orbit.target.copy(world.car.position);
  };
}
orbit.enabled = false;

const tmpV = new THREE.Vector3(), tmpQ = new THREE.Quaternion();
const chasePos = new THREE.Vector3(-3, 2, 0);
const GROUND_ZH = { laminate: '木地板', tile: '瓷砖', carpet: '地毯', concrete: '水泥地', asphalt: '沥青', pavement: '人行道', grass: '草地', dirt: '土路', gravel: '碎石', mud: '泥地', sand: '沙地', wood: '木板' };
function updateCamera(dt) {
  const car = world.car;
  if (!car) return;
  // the outdoor fog is for the car's eye; looking down from 26 m it would hide everything
  const fog = world.scene.fog, fd = world.def?.fog;
  if (fog && fd) { fog.near = mode === 'top' ? 80 : fd.near; fog.far = mode === 'top' ? 160 : fd.far; }
  world.setOverhead(mode === 'chase' || mode === 'onboard');
  if (mode === 'chase') {
    // behind and above the car, smoothed
    const fwd = tmpV.set(1, 0, 0).applyQuaternion(car.quaternion); fwd.y = 0; fwd.normalize();
    const want = car.position.clone().addScaledVector(fwd, -0.95).add(new THREE.Vector3(0, 0.55, 0));
    chasePos.lerp(want, 1 - Math.exp(-dt * 4));
    // indoors: stay on the car's side of a wall or a shelf
    if (world.real && world.def.interior) {
      const eye = car.position.clone(); eye.y += 0.25;
      const k = clearDistance(world, eye, chasePos) / Math.max(0.01, eye.distanceTo(chasePos));
      if (k < 1) chasePos.lerpVectors(eye, chasePos, k);
    }
    cam.position.copy(chasePos);
    cam.lookAt(car.position.x + fwd.x * 0.6, car.position.y + 0.12, car.position.z + fwd.z * 0.6);
    cam.fov = 55;
  } else if (mode === 'top' && Math.max(world.def?.room.w, world.def?.room.d) > 30) {
    // outdoors: 24 m around the car (the whole 80 m park would make the car a dot)
    const span = 24 / Math.min(1, cam.aspect);
    cam.position.set(car.position.x, car.position.y + span / (2 * Math.tan(25 * Math.PI / 180)), car.position.z + 0.001);
    cam.up.set(0, 0, -1);
    cam.lookAt(car.position.x, car.position.y, car.position.z);
    cam.up.set(0, 1, 0);
    cam.fov = 50;
  } else if (mode === 'top') {
    const r = world.def?.room || { w: 6, d: 5 };
    const span = Math.max(r.w, r.d / cam.aspect);
    cam.position.set(0, span / (2 * Math.tan(25 * Math.PI / 180)) + 0.6, 0.001);
    cam.up.set(0, 0, -1);
    cam.lookAt(0, 0, 0);
    cam.up.set(0, 1, 0);
    cam.fov = 50;
  } else if (mode === 'onboard') {
    const c = world.camera;
    c.getWorldPosition(cam.position);
    c.getWorldQuaternion(tmpQ);
    cam.quaternion.copy(tmpQ);
    cam.fov = world.carDef.camera.vfovDeg;
  } else {
    orbit.update();
    world.placeGrass(orbit.target);
    cam.fov = 55;
  }
  cam.updateProjectionMatrix();
}

let lastFrame = performance.now();
function animate() {
  const now = performance.now();
  const dt = Math.min(0.1, (now - lastFrame) / 1000);
  lastFrame = now;
  updateCamera(dt);
  renderer.render(world.scene, cam);
  requestAnimationFrame(animate);
}
requestAnimationFrame(animate);

// ESP32 stream picture-in-picture (what the firmware actually streams)
$('pipBtn').onclick = () => {
  const on = $('pip').style.display !== 'block';
  $('pip').style.display = on ? 'block' : 'none';
  $('pipBtn').classList.toggle('on', on);
  $('pipImg').src = on ? `http://${host}:${CFG.streamPort}/stream?viewer=${Date.now()}` : '';
};

// ------------------------------------------------------------- websocket
let ws, state = null;
function connect() {
  ws = new WebSocket(`ws://${location.host}/ws?role=viewer`);
  ws.onopen = () => { $('conn').textContent = '已连接'; };
  ws.onclose = () => { $('conn').textContent = '与仿真器断开，重连中…'; setTimeout(connect, 1000); };
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    switch (m.type) {
      case 'hello':
        world.load(m.scene, m.car);
        $('scene').value = m.scene.name;
        break;
      case 'scene':
        world.load(m.scene, m.car || world.carDef);
        $('scene').value = m.scene.name;
        break;
      case 'pose': world.applyPose(m); break;
      case 'hud': state = m.state; renderHud(); break;
      case 'log': addLogs(m.entries); break;
      case 'audio': onAudio(m.ev); break;
      default: break;
    }
  };
}
connect();

// ------------------------------------------------------------------ HUD
const f = (x, d = 2) => (x === null || x === undefined || Number.isNaN(x) ? '–' : (+x).toFixed(d));
const kv = (el, rows) => { el.innerHTML = rows.map(([k, v]) => `<span>${k}</span><span>${v}</span>`).join(''); };
const MODE = { fwd: '前进', rev: '后退', brake: '刹车', coast: '滑行' };
const pinsEl = $('pins');
pinsEl.innerHTML = Array.from({ length: 8 }, (_, i) => `<span class="pin" id="in${i}">IN${i + 1}</span>`).join('');
const sum = (s) => (s ? `${f(s.p50, 1)} / ${f(s.p95, 1)}` : '–');

function renderHud() {
  const s = state;
  if (!s) return;
  const c = s.car;
  const yawDeg = c.yaw * 180 / Math.PI;
  kv($('car'), [
    ['位置', `x ${f(c.pos[0])}  z ${f(c.pos[2])} m`],
    ['朝向', `${f(yawDeg, 0)}°`],
    ['速度', `${f(c.speed)} m/s（前 ${f(c.velCar.forward)} 右 ${f(c.velCar.right)}）`],
    ['转速', `${f(c.yawRate * 180 / Math.PI, 0)} °/s`],
    ['里程', `${f(c.odometer)} m`],
    ...(c.ground ? [['地面', `${[...new Set(c.ground.filter(Boolean))].map(g => GROUND_ZH[g] || g).join('/') || '悬空'}，俯仰 ${c.pitchDeg}° 横滚 ${c.rollDeg}°，海拔 ${f(c.pos[1])} m`]] : []),
    ['状态', c.blocked ? '<b style="color:var(--bad)">被挡住</b>' : c.tilted ? '<b style="color:var(--warn)">倾斜/翻车</b>' : s.paused ? '暂停' : '正常'],
    ['仿真时间', `${f(s.simTime, 1)} s`],
  ]);
  $('banner').style.display = c.blocked ? 'block' : 'none';
  $('wheels').tBodies[0].innerHTML = c.wheels.map(w =>
    `<tr><td>${w.name}</td><td>${MODE[w.mode] || w.mode}</td><td>${f(w.duty * 100, 0)}%</td><td>${f(w.rpm, 0)}</td><td>${f(w.slip, 2)}</td></tr>`).join('');
  const io = s.io;
  for (let i = 0; i < 8; i++) $('in' + i).classList.toggle('hi', !!(io.inBits >> i & 1));
  kv($('pwm'), [
    ['PWM 左/右', `${f(io.dutyLeft * 100, 1)}% / ${f(io.dutyRight * 100, 1)}%  @${f(io.pwmHz, 0)} Hz`],
    ['LED (PC13)', io.led ? '灭' : '<b style="color:var(--ok)">亮</b>'],
  ]);
  const a = s.audio;
  kv($('audio'), [['曲目', a.track ? `${String(a.track).padStart(3, '0')}.mp3 ${a.playing ? '▶' : '■'}` : '–'], ['音量', a.volume], ['帧数', `${a.frames}（错误 ${a.errors}）`]]);
  kv($('coll'), [
    ['当前接触', c.contacts.length ? c.contacts.join(', ') : '无'],
    ...s.collisions.slice(-4).reverse().map(e => [`${f(e.t, 1)}s`, `${e.part} ↔ ${e.with}`]),
  ]);
  const m = s.metrics, st = s.firmware.stm32, es = s.firmware.esp32;
  const dot = (ok) => `<i class="dot ${ok ? 'ok' : ''}"></i>`;
  kv($('sys'), [
    ['STM32', `${dot(st.up)}tick ${st.tick} 堆 ${st.heap ?? '–'}B`],
    ['ESP32', `${dot(es.up)}${es.camcfg ? `${es.camcfg.w}x${es.camcfg.h} q${es.camcfg.quality}` : '摄像头未初始化'}`],
    ['摄像头渲染', `${dot(m.rendererConnected)}${f(m.camRenderFps, 0)} fps，延迟 ${sum(m.camFrameLatencyMs)} ms`],
    ['ESP 推流', `${f(m.camStreamFps, 0)} fps`],
    ['UART→引脚', `${sum(m.uartToGpioMs)} ms`],
    ['按键→引脚', `${sum(m.cmdToGpioMs)} ms`],
    ['ESP HTTP', `${sum(m.espHttpMs)} ms`],
    ['物理步', `${f(m.physStepUs, 0)} µs @1 kHz`],
    ['时钟', `${dot(m.clockOk)}${m.clockOk ? '1 ms' : '降级'}`],
    ['内存', `${m.rssMB} MB，运行 ${m.uptimeS} s`],
  ]);
  $('overlay').textContent = `x ${f(c.pos[0])}  z ${f(c.pos[2])}  ${f(yawDeg, 0)}°   ${f(c.speed)} m/s   PWM ${f(io.dutyLeft * 100, 0)}%`;
  $('pause').textContent = s.paused ? '继续' : '暂停';
  $('pause').classList.toggle('on', s.paused);
}

// ------------------------------------------------------------------ logs
const logList = $('loglist');
const logEntries = [];
function logVisible(e) {
  if (e.level === 'debug' && !$('dbg').checked) return false;
  const cb = document.querySelector(`#logbar input[data-src="${e.src}"]`);
  return !cb || cb.checked;
}
function logLine(e) {
  const d = document.createElement('div');
  d.className = `l-${e.level}`;
  const t = new Date(e.wall || Date.now()).toLocaleTimeString('zh-CN', { hour12: false });
  d.innerHTML = `<span style="color:#6c7684">${t}</span> <span class="s-${e.src}">${e.src}</span> `;
  d.appendChild(document.createTextNode(e.msg));
  return d;
}
function addLogs(entries) {
  const stick = logList.scrollTop + logList.clientHeight >= logList.scrollHeight - 20;
  for (const e of entries) {
    logEntries.push(e);
    if (logVisible(e)) logList.appendChild(logLine(e));
  }
  while (logEntries.length > 2000) logEntries.shift();
  while (logList.childElementCount > 600) logList.firstChild.remove();
  if (stick) logList.scrollTop = logList.scrollHeight;
}
function rerenderLogs() {
  logList.innerHTML = '';
  for (const e of logEntries.slice(-600)) if (logVisible(e)) logList.appendChild(logLine(e));
  logList.scrollTop = logList.scrollHeight;
}
document.querySelectorAll('#logbar input').forEach(i => { i.onchange = rerenderLogs; });
$('clearLog').onclick = () => { logEntries.length = 0; logList.innerHTML = ''; };

// ----------------------------------------------------------------- audio
let audioEl = null;
function onAudio(ev) {
  if (!$('playAudio').checked) return;
  if (ev.cmd === 'play_index' || ev.cmd === 'next' || ev.cmd === 'prev' || ev.cmd === 'play') {
    const n = ev.state.track;
    if (!n) return;
    if (audioEl) audioEl.pause();
    audioEl = new Audio(`/audio/${String(n).padStart(3, '0')}.mp3`);
    audioEl.volume = Math.min(1, ev.state.volume / 30);
    audioEl.play().catch(() => {});
  } else if ((ev.cmd === 'stop' || ev.cmd === 'pause') && audioEl) audioEl.pause();
}

// -------------------------------------------------------------- controls
const api = (p, body) => fetch('/api/' + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }).then(r => r.json());
fetch('/api/scenes').then(r => r.json()).then(j => {
  $('scene').innerHTML = (j.scenes || j).map(s => `<option value="${s.name}">${s.title}</option>`).join('');
  if (world.def) $('scene').value = world.def.name;
});
$('scene').onchange = () => api('scene', { name: $('scene').value });
$('resetCar').onclick = () => api('reset');
$('resetScene').onclick = () => api('reset', { scene: true });
$('pause').onclick = () => api(state?.paused ? 'resume' : 'pause');
let recording = false;
$('rec').onclick = async () => {
  if (!recording) { await api('record/start', { note: 'from viewer' }); recording = true; }
  else {
    const r = await api('record/stop');
    recording = false;
    if (r.id) addLogs([{ wall: Date.now(), src: 'hub', level: 'info', msg: `录制完成 ${r.id}，回放：POST /api/replay {"id":"${r.id}"}` }]);
  }
  $('rec').classList.toggle('on', recording);
  $('rec').textContent = recording ? '■ 停止录制' : '● 录制';
};
