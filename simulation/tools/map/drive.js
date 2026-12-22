// Bundled into map.html. S, $ and the footprint helpers belong to map_template.html.
import { World3D, THREE } from '../../hub/web/world3d.js';
import { DEFAULT_CAR } from '../../hub/lib/car_model.js';

THREE.DefaultLoadingManager.setURLModifier(url => url === '/assets/outdoor.glb' ? OUTDOOR_URL : url);
const canvas = $('road'), mini = $('mini').getContext('2d');
const camera = new THREE.PerspectiveCamera(65, 1, 0.012, 100);
const world = new World3D({ shadows: false });
const overview = document.createElement('canvas');
overview.width = overview.height = 512;
const keys = new Set();
let renderer, mode, watching = false, dirty = true, drag;
let x, z, yaw, pan, pitch, speed, distance, obstacles, surfaces;
const clamp = THREE.MathUtils.clamp;

function ground(a, b) {
  let y = S.scene.terrain ? heightAt(S.scene.terrain, a, b) : 0;
  for (const s of S.scene.slabs || [])
    if (Math.abs(a - s.x) <= s.w/2 && Math.abs(b - s.z) <= s.d/2) y = Math.max(y, s.h);
  for (const { asset, pos, wedge, yaw = 0 } of surfaces) {
    const dx = a - pos[0], dz = Math.abs(b - pos[2]);
    if (wedge) { // rises along its own x axis
      const c = Math.cos(yaw), n = Math.sin(yaw), e = b - pos[2], u = dx*c - e*n, w = dx*n + e*c;
      if (Math.abs(u) <= wedge[0]/2 && Math.abs(w) <= wedge[2]/2) y = Math.max(y, pos[1] + (u/wedge[0] + .5)*wedge[1]);
    }
    if (asset === 'bridge' && Math.abs(dx) <= 2 && dz <= .55)
      y = Math.max(y, pos[1] + Math.min(.12, (2 - Math.abs(dx)) * .2));
    if (asset === 'ramp' && Math.abs(dx) <= .75 && dz <= .4)
      y = Math.max(y, pos[1] + (dx + .75) * .2 / 1.5);
  }
  return y;
}

const far = ({ box: q }, a, b, r) => a < q[0] - r || a > q[2] + r || b < q[1] - r || b > q[3] + r;
const bounds = pts => [0, 1].map(i => Math.min(...pts.map(p => p[i]))).concat([0, 1].map(i => Math.max(...pts.map(p => p[i]))));
// what the car hits: the low boxes of a model (it drives under a table), else its outline
function shapes({ o, cf }) {
  const low = o.low || DATA.assets[o.asset]?.low;
  if (!low) return cf ? [cf] : [];
  const k = o.scale || 1;
  return low.map(([x0, z0, x1, z1]) => ({ kind: 'poly', pts: [[x0,z0],[x1,z0],[x1,z1],[x0,z1]].map(([u, v]) => {
    const [p, q] = rot(u*k, v*k, o.yaw || 0); return [o.pos[0] + p, o.pos[2] + q]; }) }));
}

// Sweep a circular footprint in short steps. Use trunks, not tree canopies.
function blocked(a, b) {
  const r = .15, { w, d } = S.scene.room;
  if (Math.abs(a) > w / 2 - r || Math.abs(b) > d / 2 - r) return true;
  for (const { cf, o } of obstacles) {
    if (cf.kind === 'circle') {
      if (Math.hypot(a - cf.x, b - cf.z) < r + cf.r) return true;
      continue;
    }
    if (far(cf, a, b, r)) continue;
    if (inPoly(a, b, cf.pts)) return true;
    let [u, v] = cf.pts.at(-1);
    for (const [i, j] of cf.pts) {
      const dx = i - u, dz = j - v;
      const t = clamp(((a-u)*dx + (b-v)*dz) / (dx*dx + dz*dz || 1), 0, 1);
      if ((a-u-t*dx)**2 + (b-v-t*dz)**2 < r*r) return true;
      u = i; v = j;
    }
  }
  return false;
}

function stop() { keys.clear(); speed = 0; drag = null; dirty = true; }
function center() { pan = 0; pitch = -.08; dirty = true; }
function reset() {
  stop(); center();
  [x, z, yaw] = S.scene.car.start;
  distance = 0;
}
function load() {
  watching = false;
  reset();
  surfaces = S.scene.objects.filter(o => ['bridge', 'ramp'].includes(o.asset) || o.wedge);
  obstacles = S.polys.filter(({ o }) => !surfaces.includes(o) && !o.ground &&
    o.visual !== 'tabletop' && !o.asset?.startsWith('bird')).flatMap(p => shapes(p).map(cf => ({ o: p.o, cf })));
  for (const o of surfaces.filter(o => o.asset === 'bridge')) {
    for (const side of [-1, 1]) {
      const rail = { shape: 'box', size: [2.8, .75, .06], pos: [o.pos[0], 0, o.pos[2]+side*.52] };
      obstacles.push({ o: rail, cf: footprint(rail) });
    }
  }
  for (const { cf } of obstacles) if (cf.kind !== 'circle') cf.box = bounds(cf.pts);
  buildOverview();
  world.load(S.scene, DEFAULT_CAR);
  world.ready.then(() => { dirty = true; $('looks').textContent = world.real ? '' : '（从文件打开：3D 只有简单形体；经仿真器打开 map.html 可看写实模型）'; }).catch(fallback);
}

function advance(dt) {
  const down = (k, arrow) => Number(keys.has(k) || keys.has(arrow));
  const turn = down('KeyA','ArrowLeft') - down('KeyD','ArrowRight');
  const throttle = down('KeyW','ArrowUp') - down('KeyS','ArrowDown');
  yaw += turn * dt * 1.85;
  speed = throttle * (keys.has('ShiftLeft') || keys.has('ShiftRight') ? 4 : 1.35);
  const steps = Math.ceil(Math.abs(speed * dt) / .045);
  for (let i = 0; i < steps; i++) {
    const ds = speed * dt / steps;
    const a = x + Math.cos(yaw)*ds, b = z - Math.sin(yaw)*ds;
    // a kerb is a wall unless there is a ramp
    if (blocked(a, b) || !S.scene.terrain && Math.abs(ground(a, b) - ground(x, z)) > .04) { speed = 0; break; }
    x = a; z = b; distance += ds;
  }
  const h = ground(x,z);
  const slope = (a,b) => Math.atan2(ground(x+a,z+b)-ground(x-a,z-b), .3);
  const dx = .15*Math.cos(yaw), dz = -.15*Math.sin(yaw);
  world.car.position.set(x,h,z);
  world.car.rotation.set(-slope(-dz,dx), yaw, slope(dx,dz), 'YZX');
  for (const wheel of world.car.userData.wheels) wheel.rotation.z = -distance / DEFAULT_CAR.wheelRadius;
}

function render() {
  const car = world.car;
  car.visible = mode === 'follow';
  const head = new THREE.Vector3(0, DEFAULT_CAR.camera.height, 0).applyQuaternion(car.quaternion).add(car.position);
  const dir = new THREE.Vector3(Math.cos(pan)*Math.cos(pitch), Math.sin(pitch), -Math.sin(pan)*Math.cos(pitch))
    .applyQuaternion(car.quaternion);
  camera.position.copy(head);
  if (car.visible) {
    camera.position.addScaledVector(dir, -.85);
    camera.position.y += .42;
    camera.position.y = Math.max(camera.position.y, ground(camera.position.x,camera.position.z)+.1);
    camera.lookAt(head.addScaledVector(dir, .45));
  } else {
    camera.position.addScaledVector(dir, .11);
    camera.lookAt(head.add(dir));
  }
  world.placeGrass(camera.position);
  renderer.render(world.scene, camera);
  $('hud').textContent = (watching ? '实时跟随' : '自由驾驶') + '   ' + speed.toFixed(1) +
    ' m/s   X ' + x.toFixed(2) + '   Z ' + z.toFixed(2);
  const scale = 500 / Math.max(S.scene.room.w, S.scene.room.d);
  mini.drawImage(overview,0,0);
  mini.save();
  mini.translate(256,256);
  mini.translate(x*scale,z*scale); mini.rotate(-yaw);
  mini.beginPath(); mini.moveTo(20,0); mini.lineTo(-13,14); mini.lineTo(-8,0); mini.lineTo(-13,-14); mini.closePath();
  mini.strokeStyle = 'white'; mini.lineWidth = 6; mini.stroke();
  mini.fillStyle = '#e6410a'; mini.fill(); mini.restore();
}

function buildOverview() {
  const ctx = overview.getContext('2d');
  // Square north-up inset, independent of the pan/zoom of the plan view.
  const { w,d } = S.scene.room, scale = 500 / Math.max(w,d);
  ctx.save();
  ctx.fillStyle = '#e4e7e9'; ctx.fillRect(0,0,512,512);
  ctx.translate(256,256);
  if (S.photo) { ctx.drawImage(S.photo,-w*scale/2,-d*scale/2,w*scale,d*scale); ctx.restore(); return; }
  if (S.terrainImg) ctx.drawImage(S.terrainImg,-w*scale/2,-d*scale/2,w*scale,d*scale);
  ctx.fillStyle = '#23374296';
  for (const { fp } of S.polys) {
    ctx.beginPath();
    if (fp.kind === 'circle') ctx.arc(fp.x*scale,fp.z*scale,fp.r*scale,0,Math.PI*2);
    else for (const [a,b] of fp.pts) ctx.lineTo(a*scale,b*scale);
    ctx.fill();
  }
  ctx.restore();
}

window.placeCar = (a, b, c) => { stop(); [x, z, yaw] = [a, b, c]; dirty = true; }; // for tests and the console
let last = 0, previous;
function frame(now) {
  const dt = Math.min(.1, (now-last)/1000);
  last = now;
  if (mode === 'flat') return;
  const live = S.live;
  $('watch').disabled = !(live.on && !live.err && live.car && live.scene === S.scene.name);
  if (watching && $('watch').disabled) load();
  $('watch').textContent = watching ? '退出跟随' : '跟随仿真小车';
  if (!dirty && !keys.size && (!watching || previous === live.car)) return;
  if (watching) {
    previous = live.car;
    [x,,z] = previous.pos; yaw = previous.yaw; speed = previous.speed || 0;
    world.applyPose({ car: { p: previous.pos, q: previous.quat, wa: previous.wheels?.map(w => w.angle) }, o: live.objects });
  } else advance(dt);
  render();
  dirty = false;
}

function resizeRoad() {
  if (!canvas.clientWidth || !canvas.clientHeight) return;
  camera.aspect = canvas.clientWidth / canvas.clientHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
  dirty = true;
}
function switchView(next) {
  stop(); center(); hideCtx();
  mode = next;
  document.body.classList.toggle('driving', mode !== 'flat');
  for (const b of $('views').children) b.classList.toggle('on', b.dataset.mode === mode);
  if (mode === 'flat') draw();
  else resizeRoad();
}
function fallback(err) {
  console.warn(err);
  switchView('flat');
  for (const b of $('views').children) if (b.dataset.mode !== 'flat') b.disabled = true;
  $('sceneTitle').after('3D 加载失败，请检查 WebGL 2 支持。');
}
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias:true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
  new ResizeObserver(resizeRoad).observe(canvas);
  addEventListener('mapscene', load);
  addEventListener('mapphoto', () => { buildOverview(); dirty = true; });
  load();
  switchView('driver');
  renderer.setAnimationLoop(frame);
} catch (err) { fallback(err); }

for (const b of $('views').children) b.onclick = () => switchView(b.dataset.mode);
$('watch').onclick = () => { if (watching) load(); else { stop(); watching = true; } };
$('restart').onclick = () => watching ? load() : reset();
canvas.ondblclick = center;
canvas.onpointerdown = e => {
  canvas.setPointerCapture(e.pointerId);
  drag = [e.clientX, e.clientY, pan, pitch];
};
canvas.onlostpointercapture = () => drag = null;
canvas.onpointermove = e => {
  if (!drag) return;
  pan = drag[2] - (e.clientX-drag[0])*.005;
  pitch = clamp(drag[3] - (e.clientY-drag[1])*.005, -1.1, 1.1);
  dirty = true;
};
addEventListener('keydown', e => {
  if (mode === 'flat' || e.target.tagName === 'INPUT' || e.ctrlKey || e.altKey || e.metaKey) return;
  if (!e.repeat && e.code === 'KeyV') switchView(mode === 'driver' ? 'follow' : 'driver');
  if (!e.repeat && e.code === 'KeyR') $('restart').click();
  if (!watching && /^(Key[WASD]|Arrow(Up|Down|Left|Right)|Shift(Left|Right))$/.test(e.code)) {
    e.preventDefault(); keys.add(e.code);
  }
});
addEventListener('keyup', e => { if (keys.delete(e.code)) dirty = true; });
addEventListener('blur', stop);
document.addEventListener('visibilitychange', stop);
