'use strict';
// Outdoor park: an 80 x 80 m natural scene, generated from a seed.
//
//   terrain   height field (0.5 m grid) with rolling grass, a gravel plaza at the origin, dirt paths,
//             a hill that the car can climb (~14 deg), a mound it cannot (~30 deg), a ditch with a
//             footbridge and mud along it, a sand pit, and a berm around the edge
//   ground    material per 1 m cell (grass / dirt / gravel / mud / sand): grip and rolling resistance
//             for the wheel model (world.js)
//   objects   the Sculta asset library (tools/outdoor/build_assets.mjs -> hub/web/assets/), scattered
//             with a seeded RNG: forest in the north-west, scattered trees, rocks, bushes, logs and
//             branches you can push, props around the plaza (benches, picnic table, fire hydrant, stop
//             sign, birds, a ball, a dog)
//
// The scene is plain JSON like the indoor ones: { terrain: {size, n, heights[], cell, materials}, objects }.
// The renderers draw the same heights the physics uses, objects with `asset` are drawn from the GLB.
const fs = require('fs');
const path = require('path');

const MANIFEST = path.join(__dirname, '..', 'web', 'assets', 'outdoor_manifest.json');
let manifest = null;
function assets() {
  if (!manifest) manifest = { ...JSON.parse(fs.readFileSync(MANIFEST, 'utf8')).assets, ...require('./realassets').load() };
  return manifest;
}

// ground materials: grip relative to the indoor floor the wheel model is tuned for (mu 0.55),
// rolling resistance (fraction of the wheel load, soft ground sinks in) and extra roller drag
const MATERIALS = {
  // (rolling resistance of a 97 mm wheel: ~0.03 on hard ground, 0.2-0.3 in loose sand or mud)
  g: { name: 'grass', grip: 0.82, roll: 0.07, roller: 0.05, color: '#5d8a3e' },
  d: { name: 'dirt', grip: 0.95, roll: 0.035, roller: 0.02, color: '#8a6d4b' },
  r: { name: 'gravel', grip: 1.05, roll: 0.04, roller: 0.03, color: '#a09a8e' },
  m: { name: 'mud', grip: 0.5, roll: 0.28, roller: 0.1, color: '#5a4632' },
  s: { name: 'sand', grip: 0.72, roll: 0.24, roller: 0.12, color: '#d8c59a' },
};

function rng(seed) { let s = (seed >>> 0) || 1; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

// value noise, smooth, seeded
function noise2(seed) {
  const hash = (i, j) => {
    let h = (i * 374761393 + j * 668265263 + seed * 2147483647) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  };
  const sm = (t) => t * t * (3 - 2 * t);
  return (x, z) => {
    const i = Math.floor(x), j = Math.floor(z), fx = sm(x - i), fz = sm(z - j);
    const a = hash(i, j), b = hash(i + 1, j), c = hash(i, j + 1), d = hash(i + 1, j + 1);
    return (a + (b - a) * fx + (c - a) * fz + (a - b - c + d) * fx * fz) * 2 - 1;
  };
}
const smooth = (e0, e1, x) => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };
const gauss = (dx, dz, s) => Math.exp(-(dx * dx + dz * dz) / (2 * s * s));

const SIZE = 80, STEP = 0.5, N = SIZE / STEP; // N cells -> N + 1 samples per side
const HILL = { x: 22, z: -18, h: 2.4, s: 5.5 };    // climbable
const MOUND = { x: -21, z: 19, h: 1.8, s: 1.9 };   // too steep
const SANDPIT = { x: -14, z: -14, r: 4.5 };
const DITCH_X = (z) => 13 + 1.5 * Math.sin(z / 7);  // ditch centre line (runs north-south)
const PATH_R = 18;                                  // ring path radius

function makeTerrain(seed) {
  const n1 = noise2(seed * 7 + 1), n2 = noise2(seed * 7 + 2), n3 = noise2(seed * 7 + 3);
  const h = (x, z) => {
    const r = Math.hypot(x, z);
    let y = n1(x / 16, z / 16) * 1.1 + n2(x / 6, z / 6) * 0.22 + n3(x / 2.2, z / 2.2) * 0.04;
    // flat plaza at the origin, and a flat corridor east to the bridge
    const flat = Math.max(1 - smooth(7, 11, r), (1 - smooth(1.8, 4, Math.abs(z))) * (1 - smooth(26, 30, x)) * smooth(-2, 2, x));
    y *= 1 - flat;
    y += HILL.h * gauss(x - HILL.x, z - HILL.z, HILL.s);
    y += MOUND.h * gauss(x - MOUND.x, z - MOUND.z, MOUND.s);
    // ditch: 0.45 m deep, ~2.4 m wide
    const dx = x - DITCH_X(z);
    y -= 0.45 * Math.exp(-(dx * dx) / (2 * 0.55 * 0.55));
    // sand pit: a shallow bowl
    const rs = Math.hypot(x - SANDPIT.x, z - SANDPIT.z);
    y -= 0.15 * (1 - smooth(0, SANDPIT.r, rs));
    // berm around the edge keeps the car in
    const e = Math.max(Math.abs(x), Math.abs(z));
    y += 1.6 * smooth(SIZE / 2 - 3, SIZE / 2 - 0.5, e);
    return y;
  };
  const heights = new Array((N + 1) * (N + 1));
  // layout: heights[iz + ix * (N + 1)], ix along x, iz along z, from -SIZE/2 (Rapier's height field order)
  for (let ix = 0; ix <= N; ix++) for (let iz = 0; iz <= N; iz++) {
    heights[iz + ix * (N + 1)] = Math.round(h(-SIZE / 2 + ix * STEP, -SIZE / 2 + iz * STEP) * 1000) / 1000;
  }
  // ground material per 1 m cell, row-major over z then x: materials[iz * M + ix]
  const M = SIZE;
  let mats = '';
  for (let iz = 0; iz < M; iz++) for (let ix = 0; ix < M; ix++) {
    const x = -SIZE / 2 + ix + 0.5, z = -SIZE / 2 + iz + 0.5;
    const r = Math.hypot(x, z);
    let m = 'g';
    if (Math.abs(r - PATH_R) < 0.9 || (Math.abs(z) < 0.9 && x > 6 && x < 34)) m = 'd';
    if (r < 7.5) m = 'r';
    if (Math.abs(x - DITCH_X(z)) < 1.4) m = 'm';
    if (Math.hypot(x - SANDPIT.x, z - SANDPIT.z) < SANDPIT.r) m = 's';
    mats += m;
  }
  return { size: SIZE, n: N, step: STEP, heights, cell: 1, materials: mats, materialTable: MATERIALS, fn: h };
}

// bilinear height from the grid (what Rapier's triangles give, within a few mm)
function heightAt(t, x, z) {
  const fx = (x + t.size / 2) / t.step, fz = (z + t.size / 2) / t.step;
  const ix = Math.max(0, Math.min(t.n - 1, Math.floor(fx))), iz = Math.max(0, Math.min(t.n - 1, Math.floor(fz)));
  const u = Math.min(1, Math.max(0, fx - ix)), v = Math.min(1, Math.max(0, fz - iz));
  const H = (a, b) => t.heights[b + a * (t.n + 1)];
  return H(ix, iz) * (1 - u) * (1 - v) + H(ix + 1, iz) * u * (1 - v) + H(ix, iz + 1) * (1 - u) * v + H(ix + 1, iz + 1) * u * v;
}
function materialAt(t, x, z) {
  const M = t.size / t.cell;
  const ix = Math.floor((x + t.size / 2) / t.cell), iz = Math.floor((z + t.size / 2) / t.cell);
  if (ix < 0 || iz < 0 || ix >= M || iz >= M) return t.materialTable.g;
  return t.materialTable[t.materials[iz * M + ix]] || t.materialTable.g;
}

function generate({ seed = 1, density = 1 } = {}) {
  const A = assets();
  const R = rng(seed * 2654435761);
  const T = makeTerrain(seed);
  const objects = [];
  const taken = []; // {x, z, r}
  const free = (x, z, r) => taken.every(c => Math.hypot(c.x - x, c.z - z) > c.r + r);
  const radius = (name, s = 1) => { const b = A[name].bbox; return Math.max(b[1][0] - b[0][0], b[1][2] - b[0][2]) / 2 * s; };
  // the lowest ground under the footprint, so nothing floats on a slope
  const groundUnder = (x, z, r) => Math.min(...[[0, 0], [r, 0], [-r, 0], [0, r], [0, -r]].map(([a, b]) => heightAt(T, x + a, z + b)));
  let k = 0;
  const put = (name, x, z, { yaw = R() * 2 * Math.PI, scale = 1, sink = 0.03, id, label, dynamic, y: yAt } = {}) => {
    const a = A[name];
    const r = radius(name, scale);
    const isDyn = dynamic ?? a.mass > 0;
    // movable things rest on the ground (they start asleep in the physics), fixed ones sink in a little
    const y = yAt !== undefined ? yAt : isDyn ? groundUnder(x, z, Math.min(r, 0.6)) + 0.003 : groundUnder(x, z, Math.min(r, 0.6)) - sink * scale;
    const o = { id: id || `${name}_${k++}`, shape: 'mesh', asset: name, pos: [+x.toFixed(3), +y.toFixed(3), +z.toFixed(3)], yaw: +yaw.toFixed(3), scale: +scale.toFixed(3),
      mass: isDyn ? +(a.mass * scale ** 3).toFixed(2) : 0, friction: 0.6, restitution: 0.05, visual: 'asset' };
    const lab = label ?? a.label;
    if (lab) o.label = lab;
    objects.push(o);
    taken.push({ x, z, r });
    return o;
  };
  const scatter = (names, count, { where = () => true, scale = [0.85, 1.2], gap = 0.6 } = {}) => {
    let placed = 0;
    for (let i = 0; i < count * 30 && placed < count; i++) {
      const x = (R() - 0.5) * (SIZE - 8), z = (R() - 0.5) * (SIZE - 8);
      const name = names[Math.floor(R() * names.length)];
      const s = scale[0] + R() * (scale[1] - scale[0]);
      const r = radius(name, s) + gap;
      if (!where(x, z) || !free(x, z, r)) continue;
      put(name, x, z, { scale: s });
      placed++;
    }
    return placed;
  };
  // keep clear: plaza, paths, ditch, sand pit, the bridge corridor, the hill top track
  const onPath = (x, z, w = 1.6) => Math.abs(Math.hypot(x, z) - PATH_R) < w || (Math.abs(z) < w + 0.4 && x > 6 && x < 34);
  const open = (x, z) => Math.hypot(x, z) > 11 && !onPath(x, z) && Math.abs(x - DITCH_X(z)) > 2.2 && Math.hypot(x - SANDPIT.x, z - SANDPIT.z) > SANDPIT.r + 1;
  const n = (c) => Math.round(c * density);

  // ---- props around the plaza (fixed, so tests can rely on them)
  put('bench', -4.5, -5.2, { yaw: 0.3, id: 'bench1', sink: 0 });
  put('bench', 5.0, -4.6, { yaw: -0.4, id: 'bench2', sink: 0 });
  put('picnic_table', -5.5, 3.8, { yaw: 1.2, id: 'picnic', sink: 0 });
  put('hydrant', 3.2, 4.6, { yaw: 0, id: 'hydrant', sink: 0 });
  // at the start of the east path, facing the plaza; the plate is the labelled object (a detector's
  // "stop sign" box is the plate, not the pole)
  put('sign_post', 7.6, 1.6, { yaw: Math.PI, id: 'stop_sign_post', sink: 0 });
  put('stop_sign', 7.6, 1.6, { yaw: Math.PI, id: 'stop_sign', sink: 0, y: heightAt(T, 7.6, 1.6) });
  put('trash_bin', -6.4, -2.4, { yaw: 0, id: 'bin', sink: 0 });
  put('ramp', 0, -6, { yaw: 0, id: 'ramp', sink: 0 });                       // climbs towards +x
  put('bird_a', -2.8, 5.6, { yaw: 2.1, id: 'bird1', sink: 0 });
  put('bird_b', -3.4, 6.1, { yaw: -0.8, id: 'bird2', sink: 0 });
  put('bird_a', 6.2, -7.0, { yaw: 0.9, id: 'bird3', sink: 0 });
  // the footbridge spans the ditch where the east path crosses it
  const bx = DITCH_X(0);
  // (its ends rest on the banks: deck ends are at its origin height, the middle 0.12 m higher)
  put('bridge', bx, 0, { yaw: 0, id: 'bridge', y: Math.min(heightAt(T, bx - 2, 0), heightAt(T, bx + 2, 0)) - 0.01 });
  // fence along the north edge of the plaza
  for (let i = 0; i < 5; i++) put('fence', -5 + i * 2, -9.5, { yaw: 0, id: `fence${i}`, sink: 0.1 });
  taken.push({ x: 0, z: -9.5, r: 5.5 });
  // primitive objects shared with the indoor scenes (the existing visuals)
  const yb = heightAt(T, 2.5, 2.0);
  objects.push({ id: 'ball', shape: 'sphere', size: [0.11], pos: [2.5, +(yb + 0.11).toFixed(3), 2.0], mass: 0.42, friction: 0.6, restitution: 0.55, visual: 'soccer', color: '#ffffff', label: 'sports ball' });
  taken.push({ x: 2.5, z: 2.0, r: 0.4 });
  const yd = heightAt(T, -1.5, -3.5);
  objects.push({ id: 'dog', shape: 'box', size: [0.6, 0.5, 0.22], pos: [-1.5, +(yd + 0.25).toFixed(3), -3.5], yaw: 0.7, mass: 0, visual: 'dog', color: '#c69c6d', label: 'dog' });
  taken.push({ x: -1.5, z: -3.5, r: 0.5 });
  const yc = heightAt(T, 3.0, -1.5);
  objects.push({ id: 'box_light', shape: 'box', size: [0.25, 0.2, 0.25], pos: [3.0, +(yc + 0.1).toFixed(3), -1.5], mass: 0.35, friction: 0.45, visual: 'cardboard', color: '#c8a26b', label: 'cardboard box (light)' });
  taken.push({ x: 3.0, z: -1.5, r: 0.3 });

  // ---- nature
  const forest = (x, z) => x < -6 && z < -6;   // north-west (z < 0 is north on the map)
  scatter(['pine_a', 'pine_b', 'pine_c'], n(90), { where: (x, z) => open(x, z) && forest(x, z), gap: 0.8 });
  scatter(['oak_a', 'oak_b', 'oak_c', 'pine_a'], n(45), { where: (x, z) => open(x, z) && !forest(x, z), gap: 2.0 });
  scatter(['rock_big_a', 'rock_big_b', 'rock_big_c'], n(36), { where: open, scale: [0.7, 1.4], gap: 0.6 });
  scatter(['bush_a', 'bush_b'], n(55), { where: open, gap: 0.4 });
  scatter(['stump_a', 'stump_b'], n(14), { where: open, gap: 0.5 });
  scatter(['log_a', 'log_b'], n(10), { where: open, scale: [0.9, 1.1], gap: 0.5 });
  // small things also on the grass near the paths (things the car really meets)
  scatter(['rock_small_a', 'rock_small_b', 'rock_small_c'], n(90), { where: (x, z) => Math.hypot(x, z) > 9 && Math.hypot(x - SANDPIT.x, z - SANDPIT.z) > SANDPIT.r, scale: [0.8, 1.3], gap: 0.3 });
  scatter(['branch_a', 'branch_b'], n(24), { where: (x, z) => Math.hypot(x, z) > 9, gap: 0.3 });

  return {
    title: '户外公园（80×80 m 自然地形）',
    generator: { name: 'outdoor', seed, density },
    room: { w: SIZE, d: SIZE },                 // extent (the indoor code reads it for the floor size)
    floor: { friction: 0.55, visual: 'terrain' },
    terrain: { size: T.size, n: T.n, step: T.step, heights: T.heights, cell: T.cell, materials: T.materials, materialTable: T.materialTable },
    sky: '#a9c7e8', fog: { color: '#c3d4e6', near: 14, far: 42 },
    car: { start: [-2.0, 1.0, 0] },
    views: [[-1, 0, 2.4], [3, -3.4, 0.5], [16.5, 3, 2.2], [-9.5, -9.5, 2.4], [10, 9, -0.6], [0, 7, -2.6]],
    landmarks: { plaza: [0, 0], bridge: [bx, 0], hill: [HILL.x, HILL.z], mound: [MOUND.x, MOUND.z], sandpit: [SANDPIT.x, SANDPIT.z], ramp: [0, -6], ditch: 'x = 13 + 1.5 sin(z / 7)', pathRadius: PATH_R },
    objects,
  };
}

module.exports = { generate, heightAt, materialAt, MATERIALS, assets };
