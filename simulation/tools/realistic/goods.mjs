// Supermarket shelves: 12 strips (1.2 m x 0.36 m) of goods in rows, photographed from the real models
// -> hub/web/assets/real/goods.webp (2 columns x 6 rows).  Behind a shelf edge seen from 16 cm above
// the floor they look like the ~40 models per metre they replace.      node goods.mjs
import path from 'node:path';
import sharp from 'sharp';
import { open, IMPORTS, ROOT } from './browser.mjs';
const PX = [768, 230];
const ROWS = [['can_food'], ['food_box'], ['cleaner_a', 'cleaner_a', 'cleaner_b'], ['cleaner_c'], ['cleaner_d', 'cleaner_b'], ['tin', 'oil_tin'], ['wine'],
  ['food_box', 'can_food'], ['cleaner_b'], ['oil_tin', 'cleaner_d'], ['tin'], ['cleaner_c', 'cleaner_a']];
const b = await open({ width: PX[0], height: PX[1], pages: { '/p': `${IMPORTS}<script type=module>
import * as THREE from 'three'; import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
const r = new THREE.WebGLRenderer({ alpha: true, antialias: true, preserveDrawingBuffer: true }); r.setSize(${PX}); r.setClearColor(0, 0);
const lib = {}; let sd = 3; const rnd = () => (sd = (sd * 1664525 + 1013904223) >>> 0) / 4294967296;
window.strip = async (names) => { const s = new THREE.Scene(); s.add(new THREE.HemisphereLight('#fff', '#b0a890', 3)); const d = new THREE.DirectionalLight('#fff', 1.6); d.position.set(.4, 2, 3); s.add(d);
  for (const n of names) lib[n] ||= (await new GLTFLoader().loadAsync('/assets/real/models/' + n + '.glb')).scene;
  for (let row = 0; row < 3; row++) for (let x = -0.6, k = 0; x < 0.6;) { const n = names[Math.floor(k / 4) % names.length], g = lib[n].clone(), bb = new THREE.Box3().setFromObject(lib[n]), w = bb.max.x - bb.min.x;
    g.position.set(x + w / 2, 0, -row * 0.11); g.rotation.y = (rnd() - .5) * .25; g.scale.setScalar(Math.min(1, .33 / bb.max.y)); if (rnd() < .95) s.add(g); x += w * 1.04 + .004; k++; }
  const c = new THREE.PerspectiveCamera(20, ${PX[0] / PX[1]}, .1, 10); c.position.set(0, .2, 1.02); c.lookAt(0, .18, 0); r.render(s, c); return r.domElement.toDataURL('image/png').split(',')[1]; }; window.ok = 1;</script>` } });
await b.page.goto(b.url + '/p'); await b.page.waitForFunction('window.ok');
const imgs = []; for (const r of ROWS) imgs.push(Buffer.from(await b.page.evaluate(l => window.strip(l), r), 'base64'));
await b.close();
await sharp({ create: { width: PX[0] * 2, height: PX[1] * 6, channels: 4, background: { r: 60, g: 55, b: 50, alpha: 0 } } }).composite(imgs.map((input, i) => ({ input, left: (i % 2) * PX[0], top: Math.floor(i / 2) * PX[1] }))).webp({ quality: 80 }).toFile(path.join(ROOT, 'hub/web/assets/real/goods.webp'));
