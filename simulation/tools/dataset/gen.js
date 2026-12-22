#!/usr/bin/env node
'use strict';
// Auto-labelled detector dataset from the simulator: the renderer knows every object's
// silhouette, so each camera frame comes with exact boxes for free.
//
//   node tools/dataset/gen.js [--out datasets/sim] [--train 2400] [--val 300] [--per-layout 8] [--seed 1000]
//                             [--scenes living_room:7,apartment:4,office:3,city_block:3,warehouse:1,supermarket:1,outdoor_park:1]
//
// The scenes share the frames by their weights.  Every --per-layout frames the room is re-drawn with /api/randomize (layout + appearance: light,
// exposure, sensor noise, colours); the car is put at a random pose, mostly looking at some
// object from 0.4-3.5 m.  The default (un-randomized) living room is never used, so
// tests/vision_eval.js stays a held-out test.
//
// Output (YOLO-style, one JSON per split):
//   <out>/images/<split>/000123.jpg
//   <out>/<split>.json  [{file, w, h, boxes: [[cocoId, x, y, w, h]], ignore: [[x, y, w, h]]}]
// boxes = labelled COCO objects at least 40% unoccluded and not tiny; ignore = the rest of the
// labelled objects (partly hidden / tiny), which training neither rewards nor punishes.
const fs = require('fs');
const path = require('path');
const { COCO } = require('../../agent/vision/detector');

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const H = process.env.SIM_URL || 'http://127.0.0.1:8000';
const OUT = path.resolve(opt('--out', path.join(__dirname, '..', '..', 'datasets', 'sim')));
const PER = +opt('--per-layout', 8);
const SPLITS = [['train', +opt('--train', 2400), +opt('--seed', 1000)], ['val', +opt('--val', 300), +opt('--seed', 1000) + 50000]];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const post = (p, b) => fetch(H + p, { method: 'POST', body: JSON.stringify(b || {}) }).then(r => r.json());
const get = (p) => fetch(H + p).then(r => r.json());

let s = 1;
const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
const SCENES = opt('--scenes', 'living_room:7,apartment:4,office:3,city_block:3,warehouse:1,supermarket:1,outdoor_park:1').split(',').map(v => v.split(':')).map(([name, w]) => ({ name, w: +(w || 1) }));
const { solids } = require('../../hub/lib/layout');
const COCO_ID = Object.fromEntries(COCO.map((c, i) => [c, i]));

function freeAt(scene, x, z) {
  const { w, d } = scene.room;
  if (Math.abs(x) > w / 2 - 0.25 || Math.abs(z) > d / 2 - 0.25) return false;
  for (const o of scene.objects) {
    if (o.visual === 'wall' || /_top$/.test(o.id)) continue; // the car fits under the table top
    if (o.shape === 'mesh') { // real footprint, 0.2 m clear of every low part
      if (Math.hypot(o.pos[0] - x, o.pos[2] - z) > 40) continue;
      if (solids(o).some(q => { const xs = q.map(p => p[0]), zs = q.map(p => p[1]); return x > Math.min(...xs) - 0.2 && x < Math.max(...xs) + 0.2 && z > Math.min(...zs) - 0.2 && z < Math.max(...zs) + 0.2; })) return false;
      continue;
    }
    const r = o.shape === 'box' ? Math.hypot(o.size[0], o.size[2]) / 2 : o.size[0];
    if (Math.hypot(o.pos[0] - x, o.pos[2] - z) < r + 0.22) return false;
  }
  return true;
}
function pickPose(scene) {
  const { w, d } = scene.room;
  const targets = scene.objects.filter(o => o.label && COCO_ID[o.label] !== undefined);
  for (let k = 0; k < 400; k++) {
    if (rnd() < 0.75 && targets.length) {
      const t = targets[Math.floor(rnd() * targets.length)];
      const dist = 0.4 + rnd() * 3.1, a = rnd() * 2 * Math.PI;
      const x = t.pos[0] + dist * Math.cos(a), z = t.pos[2] + dist * Math.sin(a);
      if (!freeAt(scene, x, z)) continue;
      // yaw so that the camera looks at the target (yaw CCW from +x, z right), +-25° off-centre
      const yaw = Math.atan2(-(t.pos[2] - z), t.pos[0] - x) * 180 / Math.PI + (rnd() - 0.5) * 50;
      return { x, z, yawDeg: yaw };
    }
    const x = (rnd() - 0.5) * w, z = (rnd() - 0.5) * d;
    if (freeAt(scene, x, z)) return { x, z, yawDeg: rnd() * 360 - 180 };
  }
  return { x: scene.car.start[0], z: scene.car.start[1], yawDeg: 0 };
}

async function main() {
  s = +opt('--seed', 1000);
  const t0 = Date.now();
  await post('/api/pause'); // frozen physics: nothing rolls away between pose and frame
  const stats = {};
  try {
    for (const [split, n, seed0] of SPLITS) {
      if (!n) continue;
      fs.mkdirSync(path.join(OUT, 'images', split), { recursive: true });
      const index = [];
      let scene = null, cur = '';
      const total = SCENES.reduce((a, v) => a + v.w, 0);
      for (let i = 0; i < n; i++) {
        if (i % PER === 0) {
          let q = i / n * total; const name = (SCENES.find(v => (q -= v.w) < 0) || SCENES[0]).name;
          if (name !== cur) { await post('/api/scene', { name }); cur = name; await post('/api/pause'); }
          await post('/api/randomize', { seed: seed0 + i / PER, layout: true, appearance: true });
          scene = (await get('/api/scene')).scene;
          await sleep(250); // renderer rebuilds the scene
        }
        const pose = pickPose(scene);
        await post('/api/reset', pose);
        await sleep(60); // pose broadcast reaches the renderer (every 16 ms)
        const c = await get('/api/capture');
        if (c.error) { console.log('capture failed: ' + c.error); await sleep(500); i--; continue; }
        const boxes = [], ignore = [];
        for (const g of c.groundTruth) {
          const b = g.bboxTight;
          if (!b || COCO_ID[g.label] === undefined) continue;
          if (g.visible >= 0.4 && b[2] >= 4 && b[3] >= 4 && b[2] * b[3] >= 60) { boxes.push([COCO_ID[g.label], ...b]); stats[g.label] = (stats[g.label] || 0) + 1; }
          else ignore.push(b);
        }
        const file = `images/${split}/${String(i).padStart(6, '0')}.jpg`;
        fs.writeFileSync(path.join(OUT, file), Buffer.from(c.jpeg, 'base64'));
        index.push({ file, w: c.size[0], h: c.size[1], boxes, ignore, layout: seed0 + Math.floor(i / PER) });
        if ((i + 1) % 100 === 0) process.stdout.write(`\r${split} ${i + 1}/${n}  ${((Date.now() - t0) / 1000).toFixed(0)} s   `);
      }
      fs.writeFileSync(path.join(OUT, `${split}.json`), JSON.stringify(index));
      console.log(`\n${split}: ${index.length} images, ${index.reduce((a, x) => a + x.boxes.length, 0)} boxes`);
    }
  } finally {
    await post('/api/randomize', { reset: true });
    await post('/api/resume');
    await post('/api/reset', { scene: true });
  }
  fs.writeFileSync(path.join(OUT, 'meta.json'), JSON.stringify({ at: new Date().toISOString(), classes: stats, perLayout: PER, source: 'rush-mog simulator /api/capture' }, null, 1));
  console.log('boxes per class:', JSON.stringify(stats));
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
