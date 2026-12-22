// Pictures of the scenes without the simulator, through the renderer the simulator uses:
//   node shoot.mjs <out dir> <scene[,scene]> [lite|high] [top|orbit|photo]     (orbit: from a corner, ceiling off;
// photo: to scale from straight above, the picture layer of the map: out dir hub/web/assets/map)
// lite/high: the onboard camera at the start pose and the scene's `views`, with ms per frame.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { open, IMPORTS, ROOT } from './browser.mjs';
const require = createRequire(import.meta.url), { getScene } = require('../../hub/lib/scenes'), { DEFAULT_CAR } = require('../../hub/lib/car_model');
const { World } = require('../../hub/lib/world');
const [out, names, q = 'lite', view = ''] = process.argv.slice(2), lite = q === 'lite', [W, H] = lite ? [320, 240] : view ? [1280, 960] : [960, 720];
fs.mkdirSync(out, { recursive: true });
const b = await open({ width: W, height: H, pages: { '/p': `<body style="margin:0">${IMPORTS}<script type=module>
import { World3D, THREE, objectsInView } from '/world3d.js';
const w = new World3D({ shadows: true, quality: '${q}' }), r = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
r.setSize(${W}, ${H}); r.shadowMap.enabled = true; r.shadowMap.type = ${lite} ? THREE.PCFShadowMap : THREE.PCFSoftShadowMap; w.sun.shadow.mapSize.set(${lite ? '1024, 1024' : '2048, 2048'}); r.toneMapping = THREE.ACESFilmicToneMapping; r.toneMappingExposure = 1.05; document.body.append(r.domElement);
const draw = () => { w.beforeRender(w.camera); r.render(w.scene, w.camera); }, grab = () => r.domElement.toDataURL('image/jpeg', .92).split(',')[1], px = new Uint8Array(4), flush = () => { const g = r.getContext(); g.readPixels(0, 0, 1, 1, g.RGBA, g.UNSIGNED_BYTE, px); };
window.load = async (def, car) => { const t = performance.now(); w.load(def, car); await w.ready; w.car.userData.camera.aspect = ${W / H}; w.camera.updateProjectionMatrix(); draw(); flush(); return [Math.round(performance.now() - t), !!w.real]; };
window.shot = (p, q) => { w.applyPose({ car: { p, q } }); w.sun.shadow.needsUpdate = true; draw(); flush(); const t0 = performance.now(); w.sun.shadow.autoUpdate = false; for (let i = 0; i < 6; i++) { draw(); flush(); } const ms = (performance.now() - t0) / 6;
  w.sun.shadow.needsUpdate = true; const t1 = performance.now(); draw(); flush(); const sh = performance.now() - t1; const t2 = performance.now(), seen = objectsInView(w, ${W}, ${H}); return { img: grab(), ms, sh, gt: performance.now() - t2, tris: r.info.render.triangles, calls: r.info.render.calls, seen: seen.filter(s => s.visible > .3).map(s => s.id) }; };
window.photo = (W, H, room) => { // straight down, to scale, without the parts above sill height
  r.setSize(W, H); w.setOverhead(false); w.scene.fog = null; const R = Math.max(room.w, room.d), c = new THREE.OrthographicCamera(-room.w / 2, room.w / 2, room.d / 2, -room.d / 2, 1, 120); c.position.set(0, 60, 0); c.up.set(0, 0, -1); c.lookAt(0, 0, 0);
  const s = w.sun.shadow; s.mapSize.set(4096, 4096); s.map?.dispose(); s.map = null; s.camera.left = s.camera.bottom = -R * .75; s.camera.right = s.camera.top = R * .75; s.camera.far = 200; s.camera.updateProjectionMatrix(); w.sun.position.multiplyScalar(R / 6 + 1); if (w.grass) w.grass.children.forEach(m => m.visible = true); w.car.visible = false; s.needsUpdate = true;
  w.beforeRender(c); r.render(w.scene, c); return r.domElement.toDataURL('image/webp', .86).split(',')[1]; };
window.above = (top, room) => { w.setOverhead(false); w.scene.fog = null; const c = new THREE.PerspectiveCamera(40, ${W / H}, .1, 300), R = Math.max(room.w, room.d * ${W / H}); if (top) { c.position.set(0, R * 1.05 + 2, .01); } else c.position.set(-R * .62, R * .62, R * .68); c.lookAt(0, 0, 0); w.sun.shadow.camera.left = w.sun.shadow.camera.bottom = -R * .75; w.sun.shadow.camera.right = w.sun.shadow.camera.top = R * .75; w.sun.shadow.camera.far = 200; w.sun.shadow.camera.updateProjectionMatrix(); w.sun.position.multiplyScalar(R / 6 + 1); if (w.grass) w.grass.children.forEach(m => m.visible = true); w.car.visible = false; w.sun.shadow.needsUpdate = true; w.beforeRender(c); r.render(w.scene, c); return grab(); };
window.ok = 1;</script>` } });
await b.page.goto(b.url + '/p'); await b.page.waitForFunction('window.ok');
for (const name of names.split(',')) {
  const s = getScene(name), [ms, real] = await b.page.evaluate((...a) => window.load(...a), s, DEFAULT_CAR);
  console.log(`${name}: loaded in ${ms} ms${real ? '' : '  NOT dressed'}`);
  if (view === 'photo') { const k = Math.min(110, 2400 / Math.max(s.room.w, s.room.d)); fs.writeFileSync(path.join(out, `${name}.webp`), Buffer.from(await b.page.evaluate((...a) => window.photo(...a), Math.round(s.room.w * k), Math.round(s.room.d * k), s.room), 'base64')); continue; }
  if (view) { fs.writeFileSync(path.join(out, `${name}_${view}.jpg`), Buffer.from(await b.page.evaluate((...a) => window.above(...a), view === 'top', s.room), 'base64')); continue; }
  const g = Object.assign(Object.create(World.prototype), { terrain: s.terrain, scene: s });
  for (const [i, [x, z, yaw]] of [s.car.start, ...(s.views || [])].entries()) {
    const r = await b.page.evaluate((...a) => window.shot(...a), [x, g.groundY(x, z), z], [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)]);
    fs.writeFileSync(path.join(out, `${name}_${i}.jpg`), Buffer.from(r.img, 'base64'));
    console.log(`  view ${i}: ${r.ms.toFixed(1)} ms, with shadow map ${r.sh.toFixed(1)} ms, ${r.tris} tris, ${r.calls} calls, labels ${r.gt.toFixed(1)} ms: ${r.seen.join(' ')}`);
  }
}
await b.close();
