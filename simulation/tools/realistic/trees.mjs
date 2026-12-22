// Trees and bushes of assets.mjs -> hub/web/assets/real/trees/<name>.webp : VIEWS side views of the full
// model next to each other (transparent background), drawn by world3d as crossed planes.
//   node trees.mjs [name|name]
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { open, IMPORTS, ROOT } from './browser.mjs';
import { TREES } from './assets.mjs';
const VIEWS = 3, PX = 640;
const only = process.argv[2]?.split('|');
const OUT = path.join(ROOT, 'hub', 'web', 'assets', 'real');
fs.mkdirSync(path.join(OUT, 'trees'), { recursive: true });
const b = await open({ mounts: { cache: path.join(import.meta.dirname, 'cache') }, pages: { '/p': `${IMPORTS}<script type=module>
import * as THREE from 'three'; import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
window.shoot = async (slug, pick, views, px) => {
  const r = new THREE.WebGLRenderer({ alpha: true, antialias: true, preserveDrawingBuffer: true }); r.setSize(px, px); r.setClearColor(0, 0);
  const g = (await new GLTFLoader().loadAsync('/cache/models/' + slug + '/' + slug + '.gltf')).scene, s = new THREE.Scene(), re = pick && new RegExp(pick);
  if (re) for (const c of [...g.children]) if (!re.test(c.name)) g.remove(c); else c.position.set(0, 0, 0);
  g.traverse(m => { if (m.isMesh) { const k = m.material; k.transparent = false; k.alphaTest = 0.35; k.side = THREE.DoubleSide; k.metalness = 0; } });
  s.add(g, new THREE.HemisphereLight('#ffffff', '#9a9a80', 2.6)); const d = new THREE.DirectionalLight('#fff6e8', 2.2); s.add(d); s.add(d.target);
  g.updateMatrixWorld(true); const bb = new THREE.Box3().setFromObject(g), h = bb.max.y, w = 2 * Math.max(-bb.min.x, bb.max.x, -bb.min.z, bb.max.z);
  const cam = new THREE.OrthographicCamera(-w / 2, w / 2, h, 0, 0.01, 100), out = [];
  for (let i = 0; i < views; i++) { const a = i * Math.PI / views; cam.position.set(Math.sin(a) * 40, 0, Math.cos(a) * 40); cam.lookAt(0, 0, 0); d.position.set(Math.sin(a + .5) * 5, 7, Math.cos(a + .5) * 5); r.render(s, cam); out.push(r.domElement.toDataURL('image/png').split(',')[1]); }
  r.dispose(); r.forceContextLoss(); return { w, h, out, tris: r.info.render.triangles };
}; window.ok = 1;</script>` } });
await b.page.goto(b.url + '/p'); await b.page.waitForFunction('window.ok');
const mf = path.join(OUT, 'trees.json'), man = fs.existsSync(mf) ? JSON.parse(fs.readFileSync(mf)) : {};
for (const [name, t] of Object.entries(TREES)) {
  if (only && !only.includes(name)) continue;
  const r = await b.page.evaluate((...a) => window.shoot(...a), t.slug, t.pick || '', VIEWS, PX);
  const cells = [];
  for (const png of r.out) {
    // transparent pixels take the colour of the leaves around them, or every leaf gets a dark rim
    const img = await sharp(Buffer.from(png, 'base64')).ensureAlpha().raw().toBuffer(), n = PX * PX, pm = Buffer.alloc(n * 4);
    for (let i = 0; i < n; i++) { const a = img[i * 4 + 3]; for (let k = 0; k < 3; k++) pm[i * 4 + k] = img[i * 4 + k] * a / 255; pm[i * 4 + 3] = 255; }
    const al = Buffer.alloc(n); for (let i = 0; i < n; i++) al[i] = img[i * 4 + 3];
    const blur = await sharp(pm, { raw: { width: PX, height: PX, channels: 4 } }).blur(6).raw().toBuffer(), ab = await sharp(al, { raw: { width: PX, height: PX, channels: 1 } }).blur(6).extractChannel(0).raw().toBuffer();
    for (let i = 0; i < n; i++) if (img[i * 4 + 3] < 128) for (let k = 0; k < 3; k++) img[i * 4 + k] = ab[i] > 2 ? Math.min(255, blur[i * 4 + k] * 255 / ab[i]) : 60;
    cells.push(await sharp(img, { raw: { width: PX, height: PX, channels: 4 } }).png().toBuffer());
  }
  const f = path.join(OUT, 'trees', name + '.webp');
  await sharp({ create: { width: PX * VIEWS, height: PX, channels: 4, background: { r: 60, g: 70, b: 40, alpha: 0 } } }).composite(cells.map((input, i) => ({ input, left: i * PX, top: 0 }))).webp({ quality: 80, alphaQuality: 90, exact: true }).toFile(f);
  man[name] = { views: VIEWS, height: t.height, width: +(r.w * t.height / r.h).toFixed(3), trunk: t.trunk, source: t.slug };
  console.log(name, 'original', r.w.toFixed(2), 'x', r.h.toFixed(2), 'm ->', man[name].width, 'x', t.height, Math.round(fs.statSync(f).size / 1024) + ' KB');
}
fs.writeFileSync(mf, JSON.stringify(man));
await b.close();
