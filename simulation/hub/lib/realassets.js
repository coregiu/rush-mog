'use strict';
// The realistic assets (tools/realistic -> hub/web/assets/real/) in the form world.js and the map use,
// named real/<name>:  { label, mass, volume, bbox, pieces: [{ collide, mesh:{v,i} } | { collide, hull }] }
const fs = require('fs');
const path = require('path');
const DIR = path.join(__dirname, '..', 'web', 'assets', 'real');

const FACES = [0, 1, 2, 2, 1, 3, 4, 6, 5, 5, 6, 7, 0, 4, 1, 1, 4, 5, 2, 3, 6, 6, 3, 7, 0, 2, 4, 4, 2, 6, 1, 5, 3, 3, 5, 7];
function boxesMesh(boxes) { // [[x0,y0,z0,x1,y1,z1], ...] -> triangles
  const v = [], i = [];
  for (const b of boxes) {
    const base = v.length / 3;
    for (let k = 0; k < 8; k++) v.push(b[k & 1 ? 3 : 0], b[k & 2 ? 4 : 1], b[k & 4 ? 5 : 2]);
    for (const f of FACES) i.push(base + f);
  }
  return { v, i };
}
// wedge: rises from y = 0 at x = -len/2 to h at x = +len/2
function wedgeMesh([len, h, w]) {
  const a = len / 2, b = w / 2;
  return { v: [-a, 0, -b, -a, 0, b, a, 0, -b, a, 0, b, a, h, -b, a, h, b], i: [0, 1, 4, 1, 5, 4, 2, 4, 3, 3, 4, 5, 0, 4, 2, 1, 3, 5, 0, 2, 1, 1, 2, 3] };
}

function load() {
  const out = {};
  const man = JSON.parse(fs.readFileSync(path.join(DIR, 'manifest.json'), 'utf8'));
  for (const [name, m] of Object.entries(man.models)) {
    let pieces = null;
    out['real/' + name] = {
      label: m.label, mass: m.mass, volume: m.volume, bbox: m.bbox, real: true, boxes: m.boxes,
      hull: m.hull || m.points,
      get pieces() { return pieces || (pieces = [m.boxes.length ? { collide: true, mesh: boxesMesh(m.boxes), hull: m.hull || m.points } : { collide: true, hull: m.hull || m.points }]); },
    };
  }
  const trees = JSON.parse(fs.readFileSync(path.join(DIR, 'trees.json'), 'utf8'));
  for (const [name, t] of Object.entries(trees)) {
    const r = t.trunk, w = t.width / 2, boxes = r ? [[-r, 0, -r, r, 0.4, r]] : [];
    out['real/' + name] = { mass: 0, volume: 1, bbox: [[-w, 0, -w], [w, t.height, w]], real: true, tree: true, boxes, pieces: r ? [{ collide: true, mesh: boxesMesh(boxes) }] : [] };
  }
  return out;
}

module.exports = { load, boxesMesh, wedgeMesh };
