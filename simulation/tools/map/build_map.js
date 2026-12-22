'use strict';
// Builds hub/web/map.html: an interactive 3D map of every scene (self-contained, the scene
// data is embedded).  Open it as a file, or from the hub at http://127.0.0.1:8000/map.html; with a
// hub reachable it also shows the car live and can place it.
//
//   node tools/map/build_map.js
//
// Asset footprints: the convex hull of each GLB asset's vertices projected on the ground (all pieces
// = what you see from above, collide pieces = what the car hits), in the asset's local frame.
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const { getScene, listScenes } = require(path.join(ROOT, 'hub', 'lib', 'scenes'));
const real = require(path.join(ROOT, 'hub', 'lib', 'realassets')).load();

function hull(pts) {
  pts = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (pts.length < 3) return pts;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const p of pts) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
  for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
  return lo.slice(0, -1).concat(up.slice(0, -1)).map(([x, z]) => [+x.toFixed(3), +z.toFixed(3)]);
}

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'hub', 'web', 'assets', 'outdoor_manifest.json'), 'utf8')).assets;
const assets = {};
for (const [name, a] of Object.entries(manifest)) {
  const all = [], col = [];
  let top = 0;
  let bare = false;
  for (const pc of a.pieces) {
    // a collide piece carries a mesh or a convex hull; visual-only pieces (canopies, sign plates)
    // carry no geometry in the manifest -> the asset's bbox stands in for them below
    const v = pc.mesh ? pc.mesh.v : pc.hull ? pc.hull.flat() : null;
    if (!v) { bare = true; continue; }
    for (let i = 0; i < v.length; i += 3) {
      all.push([v[i], v[i + 2]]);
      if (pc.collide) col.push([v[i], v[i + 2]]);
      top = Math.max(top, v[i + 1]);
    }
  }
  if (bare && a.bbox) {
    // an ellipse inside the footprint of the bbox (a canopy is round from above)
    const [[x0, y0, z0], [x1, y1, z1]] = a.bbox;
    for (let k = 0; k < 20; k++) { const t = k / 20 * 2 * Math.PI; all.push([(x0 + x1) / 2 + Math.cos(t) * (x1 - x0) / 2, (z0 + z1) / 2 + Math.sin(t) * (z1 - z0) / 2]); }
    top = Math.max(top, y1);
  }
  assets[name] = { label: a.label, mass: a.mass, height: +top.toFixed(2), outline: hull(all), collide: col.length ? hull(col) : [] };
}

// The realistic models (hub/web/assets/real) are not embedded: served by the hub the 3D view loads them,
// from a file it shows boxes of their size (o.box).  `low` = the boxes a car can hit.
const LOW = 0.25, r3 = (v) => +v.toFixed(3);
const corners = (b) => [[b[0], b[2]], [b[3], b[2]], [b[3], b[5]], [b[0], b[5]]];
const lowOf = (boxes) => boxes.filter(b => b[1] < LOW).map(b => [b[0], b[2], b[3], b[5]].map(r3));
const scenes = listScenes().map(({ name, title }) => {
  const s = getScene(name);
  delete s.fn;
  for (const o of s.objects) {
    if (o.asset && o.asset.startsWith('real/')) {
      const a = real[o.asset], [lo, hi] = a.bbox, k = o.scale || 1;
      o.box = [0, 1, 2].map(i => r3((hi[i] - lo[i]) * k));
      if (assets[o.asset]) continue;
      const boxes = a.boxes.length ? a.boxes : a.tree ? [] : [[...lo, ...hi]], bb = [...lo, ...hi];
      const round = [...Array(20).keys()].map(i => i / 10 * Math.PI).map(t => [(lo[0] + hi[0]) / 2 + Math.cos(t) * (hi[0] - lo[0]) / 2, (lo[2] + hi[2]) / 2 + Math.sin(t) * (hi[2] - lo[2]) / 2]);
      const low = lowOf(boxes);
      assets[o.asset] = { label: a.label, mass: a.mass, height: +hi[1].toFixed(2), tree: a.tree, outline: hull(a.tree ? round : boxes.length ? boxes.flatMap(corners) : corners(bb)),
        collide: low.length ? hull(low.flatMap(([x0, z0, x1, z1]) => [[x0, z0], [x1, z0], [x1, z1], [x0, z1]])) : [], low };
    } else if (o.parts) {
      const low = lowOf(o.parts.filter(p => !p[7]));
      o.outline = hull(o.parts.flatMap(corners)); o.low = o.ground ? [] : low;
      o.height = r3(Math.max(...o.parts.map(p => p[4])));
    }
  }
  return { ...s, name, title };
});

// car footprint: the chassis, as the car model gives it
const src = fs.readFileSync(path.join(ROOT, 'hub', 'lib', 'car_model.js'), 'utf8');
const m = src.match(/chassis:\s*\{\s*length:\s*([\d.]+),\s*width:\s*([\d.]+)/);
const data = { built: new Date().toISOString().slice(0, 10), scenes, assets, car: { length: m ? +m[1] : 0.3, width: m ? +m[2] : 0.19 } };

const tpl = fs.readFileSync(path.join(__dirname, 'map_template.html'), 'utf8');
// Bundle the shared renderer and GLB so file:// needs neither a server nor a CDN.
const hub = require('module').createRequire(path.join(ROOT, 'hub', 'package.json'));
const glb = fs.readFileSync(path.join(ROOT, 'hub/web/assets/outdoor.glb'), 'base64');
const bundle = hub('esbuild').buildSync({
  entryPoints: [path.join(__dirname, 'drive.js')],
  bundle: true, write: false, nodePaths: [path.join(ROOT, 'hub', 'node_modules')], minify: true, supported: { 'template-literal': false }, format: 'iife',
  define: { OUTDOOR_URL: JSON.stringify('data:model/gltf-binary;base64,' + glb) },
}).outputFiles[0].text;
const html = tpl.replace('/*__DATA__*/null', () => JSON.stringify(data))
  .replace('/*__DRIVE__*/', () => bundle);
for (const s of scenes) if (!fs.existsSync(path.join(ROOT, 'hub/web/assets/map', s.name + '.webp'))) console.log(`no picture of ${s.name} from above: node tools/realistic/shoot.mjs hub/web/assets/map ${s.name} high photo`);
const out = path.join(ROOT, 'hub', 'web', 'map.html');
fs.writeFileSync(out, html);
console.log(`wrote ${path.relative(ROOT, out)}  ${(html.length / 1024).toFixed(0)} KB, scenes: ${scenes.map(s => `${s.name}(${s.objects.length})`).join(', ')}`);
