'use strict';
// Footprints of scene objects at the height of the car, for layout checks and random layouts.
const OUT = require('./outdoor');

// solid boxes of an object below the car's height, in world coordinates (4 corners each)
function solids(o) {
  const s = o.scale || 1, c = Math.cos(o.yaw || 0), n = Math.sin(o.yaw || 0);
  let b = [];
  if (o.ground) return [];
  if (o.shape === 'box') { const [w, h, d] = o.size.map(v => v / 2); b = o.pos[1] - h < 0.25 ? [[-w, 0, -d, w, 0, d]] : []; }
  else if (o.shape !== 'mesh') { const r = o.size[0]; b = [[-r, 0, -r, r, 0, r]]; }
  else if (o.parts) b = o.parts.filter(p => p[1] < 0.22 + 0.12 && !p[7]);
  else { const a = OUT.assets()[o.asset]; b = a.boxes ? a.boxes.length ? a.boxes.filter(p => p[1] * s < 0.22) : a.mass || o.mass ? [[...a.bbox[0], ...a.bbox[1]]] : [] : [[...a.bbox[0].map(v => v * 0.8), ...a.bbox[1].map(v => v * 0.8)]]; }
  return b.map(p => [[p[0], p[2]], [p[3], p[2]], [p[3], p[5]], [p[0], p[5]]].map(([x, z]) => [o.pos[0] + (x * c + z * n) * s, o.pos[2] + (-x * n + z * c) * s]));
}
function hit(p, q) { // separating axis, two convex quads
  let depth = Infinity;
  for (const r of [p, q]) for (let i = 0; i < 2; i++) {
    const nx = r[i + 1][1] - r[i][1], nz = r[i][0] - r[i + 1][0], l = Math.hypot(nx, nz) || 1;
    const pr = (k) => k.map(([x, z]) => (x * nx + z * nz) / l), a = pr(p), b = pr(q);
    const d = Math.min(Math.max(...a), Math.max(...b)) - Math.max(Math.min(...a), Math.min(...b));
    if (d <= 0) return 0; depth = Math.min(depth, d);
  }
  return depth;
}
module.exports = { solids, hit };
