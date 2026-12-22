#!/usr/bin/env node
// Layout check of the realistic maps without starting the simulator:  node tests/check_scenes.js
//   - fixed things do not stand inside each other, movable ones not inside fixed ones
//   - start pose and views are free; every named room can be reached by the car (0.36 m wide path)
'use strict';
const { getScene, listScenes } = require('../hub/lib/scenes');
const { solids, hit } = require('../hub/lib/layout');
const box = (qs) => { const f = qs.flat(); return [Math.min(...f.map(p => p[0])), Math.min(...f.map(p => p[1])), Math.max(...f.map(p => p[0])), Math.max(...f.map(p => p[1]))]; };
function check(scene) {
  const err = [], list = scene.objects.map(o => ({ o, q: solids(o) })).filter(e => e.q.length).map(e => ({ ...e, b: box(e.q) }));
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const A = list[i], B = list[j];
    if (A.b[0] > B.b[2] || B.b[0] > A.b[2] || A.b[1] > B.b[3] || B.b[1] > A.b[3]) continue;
    if (A.o.visual === 'wall' && B.o.visual === 'wall') continue;
    if ((A.o.pos[1] > 0.13) !== (B.o.pos[1] > 0.13) || /post$|post2$/.test(A.o.id)) continue; // stacked on purpose
    let d = 0; for (const p of A.q) for (const q of B.q) d = Math.max(d, hit(p, q));
    if (d > 0.015) err.push(`${A.o.id} / ${B.o.id} overlap ${(d * 100).toFixed(0)} cm`);
  }
  const quads = list.filter(e => !(e.o.mass > 0) && e.o.id !== 'dog');
  const all = list, R = 0.18, free = (x, z, r, set) => Math.abs(x) < scene.room.w / 2 - r && Math.abs(z) < scene.room.d / 2 - r && set.every(({ b, q }) => {
    if (x < b[0] - r || x > b[2] + r || z < b[1] - r || z > b[3] + r) return true;
    return q.every(p => !hit(p, [[x - r, z - r], [x + r, z - r], [x + r, z + r], [x - r, z + r]]));
  });
  for (const [i, v] of [scene.car.start, ...(scene.views || [])].entries()) if (!free(v[0], v[1], 0.15, all)) err.push(`${i ? 'view ' + i : 'start'} (${v}) is not free`);
  // flood fill, 10 cm grid; kerbs only count as passable at a ramp
  const step = scene.room.w > 30 ? 0.2 : 0.1, key = (i, k) => i * 10000 + k, seen = new Set(), up = (x, z) => (scene.slabs || []).some(s => Math.abs(x - s.x) < s.w / 2 && Math.abs(z - s.z) < s.d / 2);
  const ramps = scene.objects.filter(o => o.wedge && o.wedge[1] > 0.05);
  const near = (x, z) => ramps.some(r => { const c = Math.cos(r.yaw), n = Math.sin(r.yaw), u = (x - r.pos[0]) * c - (z - r.pos[2]) * n, w = (x - r.pos[0]) * n + (z - r.pos[2]) * c; return u > 0 && u < r.wedge[0] / 2 + 0.3 && Math.abs(w) < r.wedge[2] / 2 - 0.2; });
  const q = [[Math.round(scene.car.start[0] / step), Math.round(scene.car.start[1] / step)]]; seen.add(key(...q[0]));
  while (q.length) {
    const [i, k] = q.pop();
    for (const [a, c] of [[i + 1, k], [i - 1, k], [i, k + 1], [i, k - 1]]) {
      const x = a * step, z = c * step; if (seen.has(key(a, c)) || !free(x, z, R, quads)) continue;
      if (up(x, z) !== up(i * step, k * step) && !near(x, z) && !near(i * step, k * step)) continue;
      seen.add(key(a, c)); q.push([a, c]);
    }
  }
  const cells = [...seen].map(v => { const k = ((v % 10000) + 15000) % 10000 - 5000; return [(v - k) / 10000 * step, k * step]; });
  for (const r of scene.rooms || []) if (!cells.some(([x, z]) => Math.hypot(x - r.x, z - r.z) < 1.2)) err.push(`${r.name} cannot be reached`);
  return { err, area: +(seen.size * step * step).toFixed(0) };
}
module.exports = { check };
if (require.main === module) {
  let bad = 0;
  for (const { name } of listScenes()) {
    const s = getScene(name); if (!s.realistic) continue;
    const r = check(s); bad += r.err.length;
    console.log(`${name}: ${s.objects.length} objects, ${(s.decor || []).length} decor, ${r.area} m² drivable, JSON ${(JSON.stringify(s).length / 1024).toFixed(0)} KB${r.err.length ? '\n  ' + r.err.join('\n  ') : ' - ok'}`);
  }
  process.exit(bad ? 1 : 0);
}
