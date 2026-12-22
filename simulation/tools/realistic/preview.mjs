// Contact sheets of the models: node preview.mjs <out dir> [name|name]     (red arrow = +x, blue = +z)
import fs from 'node:fs';
import path from 'node:path';
import { open, IMPORTS, ROOT } from './browser.mjs';
const out = process.argv[2], only = process.argv[3]?.split('|');
const man = JSON.parse(fs.readFileSync(path.join(ROOT, 'hub/web/assets/real/manifest.json')));
const names = Object.keys(man.models).filter(n => !only || only.includes(n)), W = 8, H = 5, C = 200;
const b = await open({ width: W * C, height: H * C, pages: { '/p': `<body style="margin:0">${IMPORTS}<div id=l style="position:absolute;inset:0;font:12px sans-serif"></div><script type=module>
import * as THREE from 'three'; import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
const r = new THREE.WebGLRenderer({ preserveDrawingBuffer: true, antialias: true }); r.setSize(${W * C}, ${H * C}); document.body.prepend(r.domElement); r.setScissorTest(true); r.toneMapping = THREE.ACESFilmicToneMapping;
window.sheet = async (list) => { l.innerHTML = ''; r.setScissorTest(false); r.clear(); r.setScissorTest(true);
 await Promise.all(list.map(async ([n, info], i) => { const g = await new GLTFLoader().loadAsync('/assets/real/models/' + n + '.glb'); const s = new THREE.Scene(); s.background = new THREE.Color('#c9d2da'); s.add(g.scene, new THREE.HemisphereLight('#fff', '#998', 2.2)); const d = new THREE.DirectionalLight('#fff', 2.5); d.position.set(2, 4, 3); s.add(d);
  const bb = new THREE.Box3().setFromObject(g.scene), c = bb.getCenter(new THREE.Vector3()), R = bb.getSize(new THREE.Vector3()).length() / 2;
  s.add(new THREE.ArrowHelper(new THREE.Vector3(1,0,0), new THREE.Vector3(0,.01,0), R * 1.2, 'red', R*.2, R*.1), new THREE.ArrowHelper(new THREE.Vector3(0,0,1), new THREE.Vector3(0,.01,0), R * 1.2, 'blue', R*.2, R*.1));
  const cam = new THREE.PerspectiveCamera(30, 1, R / 50, R * 20); cam.position.copy(c).add(new THREE.Vector3(.75, .55, .9).normalize().multiplyScalar(R * 4.1)); cam.lookAt(c);
  const x = i % ${W}, y = Math.floor(i / ${W}); r.setViewport(x * ${C}, (${H} - 1 - y) * ${C}, ${C}, ${C}); r.setScissor(x * ${C}, (${H} - 1 - y) * ${C}, ${C}, ${C}); r.render(s, cam);
  l.insertAdjacentHTML('beforeend', '<span style="position:absolute;left:' + (x * ${C} + 4) + 'px;top:' + (y * ${C} + 2) + 'px;background:#fffb">' + n + ' ' + info + '</span>'); })); return 1; };
window.ok = 1;</script>` } });
await b.page.goto(b.url + '/p'); await b.page.waitForFunction('window.ok');
fs.mkdirSync(out, { recursive: true });
for (let k = 0; k * W * H < names.length; k++) {
  await b.page.evaluate(l => window.sheet(l), names.slice(k * W * H, (k + 1) * W * H).map(n => { const m = man.models[n]; return [n, m.bbox[1].map((v, i) => (v - m.bbox[0][i]).toFixed(2)).join('x')]; }));
  await b.page.screenshot({ path: path.join(out, `sheet${k}.png`) });
}
await b.close();
