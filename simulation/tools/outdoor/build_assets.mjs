// Outdoor asset library, modelled with Sculta (https://github.com/wrong-nebula/sculta).
//
//   cd tools/outdoor && npm install && node build_assets.mjs
//
// Every asset is a small parametric Sculta-Pipe program; variants come from a seeded RNG, so the
// library is reproducible.  Output (committed, the hub and the renderers only read these):
//   hub/web/assets/outdoor.glb            all assets, one mesh node per piece "<asset>__<piece>",
//                                         each at its own origin (base on the ground, y up, metres)
//   hub/web/assets/outdoor_manifest.json  per asset: label, physics (static / dynamic mass), and per
//                                         colliding piece its convex hull points (dynamic assets) or its
//                                         triangles (static assets: the hub merges them into one mesh)
//   tools/outdoor/assets.sculta           the generated Sculta-Pipe source (for reading / editing)
//   tools/outdoor/preview_*.png           contact sheets of the library (Sculta studio renders)
//
// Sculta works z-up; its glTF export turns that into y-up (x stays, z -> y, y -> -z).
import { loadSculta } from 'sculta-3d';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, '..', '..', 'hub', 'web', 'assets');

function rng(seed) { let s = seed >>> 0 || 1; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
const f = (x) => (+x).toFixed(3);
const v3 = (a) => `(${a.map(f).join(',')})`;
const col = (c) => `color=(${c.map(f).join(',')})`;

// ------------------------------------------------------------------ asset programs
// Each returns { pieces: [{ piece, code, collide }], label?, density? (kg/m3 -> dynamic body) }

function rock(r, seed, { size = 1.2, height = 0.55, cuts = 7, tone = 0.5 } = {}) {
  const R = rng(seed);
  const j = () => 0.85 + R() * 0.3;
  const hx = size / 2, hy = size * 0.45;
  const corners = [];
  for (let k = 0; k < 8; k++) corners.push([(k & 1 ? hx : -hx) * j(), (k & 2 ? hy : -hy) * j(), (k & 4 ? height * 0.6 : -height * 0.4) * j()]);
  let c = `sphere(${f(size / 2)}) | deform("lattice", corners=[${corners.map(v3).join(',')}])`;
  for (let k = 0; k < cuts; k++) {
    const a = R() * 2 * Math.PI, e = (R() - 0.25) * 1.2;
    c += ` | bisect(normal=${v3([Math.cos(a) * Math.cos(e), Math.sin(a) * Math.cos(e), Math.sin(e)])}, offset=${f(size * (0.3 + R() * 0.12))})`;
  }
  c += ` | bisect(normal=(0,0,-1), offset=${f(height * 0.25)}) | decimate(ratio=0.03) | align_z0(0) | flat()`;
  const t = tone + (R() - 0.5) * 0.1;
  c += ` | mat("rock_${seed}", ${col([t, t * 0.98, t * 0.92])}, roughness=0.95)`;
  return { pieces: [{ piece: 'body', code: c, collide: true }] };
}

function pine(seed) {
  const R = rng(seed);
  const h = 2.6 + R() * 1.6, rr = 0.55 + R() * 0.35, trunk = 0.08 + R() * 0.05;
  const tiers = 3 + (R() < 0.5 ? 1 : 0);
  let canopy = '';
  for (let k = 0; k < tiers; k++) {
    const z0 = h * (0.25 + 0.6 * k / tiers), rk = rr * (1 - 0.22 * k), hk = h * 0.42 * (1 - 0.1 * k);
    canopy += (k ? ` | add(cone(${f(rk)}, 0.0, ${f(hk)}, z0=${f(z0)}))` : `cone(${f(rk)}, 0.0, ${f(hk)}, z0=${f(z0)})`);
  }
  const g = 0.28 + R() * 0.08;
  return {
    pieces: [
      { piece: 'trunk', collide: true, code: `cone(${f(trunk * 1.3)}, ${f(trunk)}, ${f(h * 0.5)}, z0=0) | decimate(ratio=0.4) | mat("bark", color=(0.36,0.25,0.16), roughness=0.9)` },
      { piece: 'canopy', collide: false, code: `${canopy} | decimate(ratio=0.5) | flat() | mat("needles_${seed}", ${col([0.14, g, 0.18])}, roughness=0.85)` },
    ],
  };
}

function broadleaf(seed) {
  const R = rng(seed);
  const h = 2.4 + R() * 1.4, trunk = 0.1 + R() * 0.05, cr = 0.9 + R() * 0.5;
  const blobs = [];
  for (let k = 0; k < 5; k++) {
    const a = R() * 2 * Math.PI, d = cr * 0.45 * R();
    blobs.push([Math.cos(a) * d, Math.sin(a) * d, h - cr * 0.6 + (R() - 0.5) * cr * 0.5, cr * (0.55 + R() * 0.3)]);
  }
  let canopy = blobs.map((b, k) => k ? ` | add(sphere(${f(b[3])}) | move(${f(b[0])},${f(b[1])},${f(b[2])}))` : `sphere(${f(b[3])}) | move(${f(b[0])},${f(b[1])},${f(b[2])})`).join('');
  const g = 0.35 + R() * 0.12;
  return {
    pieces: [
      { piece: 'trunk', collide: true, code: `cone(${f(trunk * 1.4)}, ${f(trunk * 0.8)}, ${f(h - cr * 0.3)}, z0=0) | decimate(ratio=0.4) | mat("bark2", color=(0.33,0.24,0.17), roughness=0.9)` },
      { piece: 'canopy', collide: false, code: `${canopy} | decimate(ratio=0.04) | flat() | mat("leaves_${seed}", ${col([0.2, g, 0.16])}, roughness=0.85)` },
    ],
  };
}

function bush(seed) {
  const R = rng(seed);
  const s = 0.5 + R() * 0.4;
  let c = '';
  for (let k = 0; k < 4; k++) {
    const a = R() * 2 * Math.PI, d = s * 0.4 * R(), r = s * (0.45 + R() * 0.25);
    c += (k ? ' | add(' : '(') + `sphere(${f(r)}) | move(${f(Math.cos(a) * d)},${f(Math.sin(a) * d)},${f(r * 0.7)}))`;
  }
  return { pieces: [{ piece: 'body', collide: true, code: `${c} | bisect(normal=(0,0,-1), offset=0.0) | decimate(ratio=0.05) | flat() | mat("bush_${seed}", ${col([0.22, 0.4 + R() * 0.1, 0.18])}, roughness=0.9)` }] };
}

function log(seed, { len = 1.9, r = 0.13 } = {}) {
  const R = rng(seed);
  len *= 0.85 + R() * 0.3; r *= 0.85 + R() * 0.3;
  // 50-100 kg: the 2 kg car cannot move it, so it is a fixed obstacle (cheaper to simulate)
  return {
    pieces: [{ piece: 'body', collide: true, code: `cyl(${f(r)}, ${f(len)}, segs=10, axis=x) | bevel(all, ${f(r * 0.15)}) | align_z0(0) | mat("log", color=(0.42,0.3,0.2), roughness=0.9)` }],
  };
}

function branch(seed) {
  const R = rng(seed);
  const len = 0.9 + R() * 0.4, r = 0.025 + R() * 0.012;
  return {
    density: 600,
    pieces: [{ piece: 'body', collide: true, code: `cyl(${f(r)}, ${f(len)}, segs=6, axis=x) | align_z0(0) | mat("branch", color=(0.45,0.34,0.22), roughness=0.9)` }],
  };
}

function stump(seed) {
  const R = rng(seed);
  const r = 0.2 + R() * 0.1, h = 0.25 + R() * 0.2;
  return {
    pieces: [{ piece: 'body', collide: true, code: `cone(${f(r * 1.25)}, ${f(r)}, ${f(h)}, z0=0) | decimate(ratio=0.4) | add(cyl(${f(r * 0.85)}, 0.02, segs=16, z0=${f(h - 0.015)}) | mat("rings", color=(0.75,0.62,0.42))) | mat("bark3", color=(0.35,0.26,0.18), roughness=0.9)` }],
  };
}

function fence() {
  // one 2 m segment along x: a post at x = 0 and two rails to the next post (car passes under the low rail)
  return {
    pieces: [
      { piece: 'post', collide: true, code: `box(0.09, 0.09, 0.95, z0=0) | bevel(top_rim, 0.02) | mat("fence", color=(0.55,0.42,0.28), roughness=0.85)` },
      { piece: 'rail_low', collide: true, code: `box(2.0, 0.04, 0.09, z0=0.38) | move(1.0, 0, 0) | mat("fence", color=(0.55,0.42,0.28), roughness=0.85)` },
      { piece: 'rail_high', collide: true, code: `box(2.0, 0.04, 0.09, z0=0.76) | move(1.0, 0, 0) | mat("fence", color=(0.55,0.42,0.28), roughness=0.85)` },
    ],
  };
}

function bench() {
  // park bench, 1.6 m; cast-iron end frames, the car fits under the seat between them
  const wood = 'mat("bench_wood", color=(0.62,0.4,0.22), roughness=0.7)', iron = 'mat("iron", color=(0.12,0.13,0.14), metallic=0.6, roughness=0.5)';
  const slats = [0, 1, 2, 3].map(k => `box(1.6, 0.09, 0.035, at=(0, ${f(-0.2 + k * 0.11)}, 0.44))`);
  const back = [0, 1].map(k => `box(1.6, 0.03, 0.09, at=(0, 0.22, ${f(0.62 + k * 0.13)}))`);
  return {
    label: 'bench',
    pieces: [
      { piece: 'seat', collide: true, code: `${slats[0]} | add(${slats[1]}) | add(${slats[2]}) | add(${slats[3]}) | ${wood}` },
      { piece: 'back', collide: true, code: `${back[0]} | add(${back[1]}) | ${wood}` },
      { piece: 'leg_l', collide: true, code: `extrude2d([(-0.25,0),(-0.2,0),(0.0,0.42),(0.2,0),(0.25,0),(0.27,0.85),(0.22,0.85),(0.05,0.45),(-0.25,0.45)], -0.03, 0.03) | rot(90, 0, 90) | move(-0.68, 0, 0) | ${iron}` },
      { piece: 'leg_r', collide: true, code: `extrude2d([(-0.25,0),(-0.2,0),(0.0,0.42),(0.2,0),(0.25,0),(0.27,0.85),(0.22,0.85),(0.05,0.45),(-0.25,0.45)], -0.03, 0.03) | rot(90, 0, 90) | move(0.68, 0, 0) | ${iron}` },
    ],
  };
}

function hydrant() {
  return {
    label: 'fire hydrant',
    pieces: [{
      piece: 'body', collide: true,
      code: `revolve([(0.0,0),(0.16,0),(0.16,0.06),(0.12,0.08),(0.12,0.5),(0.14,0.52),(0.14,0.56),(0.1,0.6),(0.05,0.68),(0.02,0.72),(0.0,0.72)], segs=16)` +
        ` | add(cyl(0.05, 0.36, segs=12, axis=y, at=(0,0,0.38))) | add(cyl(0.065, 0.12, segs=12, axis=x, at=(0.15,0,0.36)))` +
        ` | mat("hydrant", color=(0.85,0.12,0.08), roughness=0.5)`,
    }],
  };
}

function signPost() {
  return { pieces: [{ piece: 'post', collide: true, code: `cyl(0.03, 2.1, segs=8, z0=0) | mat("steel", color=(0.6,0.62,0.65), metallic=0.8, roughness=0.4)` }] };
}

function stopSign() {
  // the plate only (on top of a sign_post): a detector's "stop sign" box is the plate
  return {
    label: 'stop sign',
    pieces: [
      { piece: 'plate', collide: false, code: `cyl(0.38, 0.02, segs=8, axis=x) | rot(22.5, 0, 0) | move(0.04, 0, 1.85) | mat("stop_red", color=(0.8,0.06,0.06), roughness=0.4)` },
      { piece: 'text', collide: false, code: `text3d("STOP", height=0.17, depth=0.01) | rot(90, 0, 90) | move(0.055, 0, 1.78) | mat("stop_white", color=(0.97,0.97,0.97))` },
    ],
  };
}

function trashBin() {
  return {
    pieces: [{ piece: 'body', collide: true, code: `cyl(0.24, 0.85, segs=16, z0=0) | shell(0.015, open_top=true) | add(cyl(0.255, 0.04, segs=16, z0=0.83) | cut(cyl(0.2, 0.2, segs=16, z0=0.75))) | mat("bin", color=(0.15,0.38,0.25), roughness=0.6)` }],
  };
}

function ramp() {
  // wooden test ramp: 1.5 m long, 0.2 m high (7.6 deg), 0.8 m wide, up towards +x
  return {
    pieces: [{ piece: 'body', collide: true, code: `extrude2d([(-0.75,0),(0.75,0),(0.75,0.2),(0.6,0.2)], -0.4, 0.4) | rot(90, 0, 0) | mat("ramp", color=(0.66,0.5,0.32), roughness=0.75)` }],
  };
}

function bridge() {
  // footbridge across the ditch, 4 m along x, deck 1.1 m wide; deck top 0.12 m above its ends
  const wood = 'mat("bridge_wood", color=(0.5,0.36,0.22), roughness=0.8)';
  return {
    pieces: [
      { piece: 'deck', collide: true, code: `extrude2d([(-2.0,0),(-1.4,0.12),(1.4,0.12),(2.0,0),(2.0,-0.12),(-2.0,-0.12)], -0.55, 0.55) | rot(90, 0, 0) | ${wood}` },
      { piece: 'rail_n', collide: true, code: `box(2.8, 0.06, 0.06, at=(0, 0.52, 0.75)) | add(box(0.08,0.08,0.65, at=[(-1.35,0.52,0.42),(0,0.52,0.42),(1.35,0.52,0.42)])) | ${wood}` },
      { piece: 'rail_s', collide: true, code: `box(2.8, 0.06, 0.06, at=(0, -0.52, 0.75)) | add(box(0.08,0.08,0.65, at=[(-1.35,-0.52,0.42),(0,-0.52,0.42),(1.35,-0.52,0.42)])) | ${wood}` },
    ],
  };
}

function picnicTable() {
  const wood = 'mat("picnic", color=(0.58,0.42,0.26), roughness=0.75)';
  return {
    label: 'dining table',
    pieces: [
      { piece: 'top', collide: true, code: `box(1.8, 0.75, 0.04, z0=0.72) | ${wood}` },
      { piece: 'bench_n', collide: true, code: `box(1.8, 0.25, 0.04, at=(0, 0.6, 0.43)) | ${wood}` },
      { piece: 'bench_s', collide: true, code: `box(1.8, 0.25, 0.04, at=(0, -0.6, 0.43)) | ${wood}` },
      { piece: 'frame_l', collide: true, code: `box(0.08, 1.45, 0.06, at=(-0.7, 0, 0.38)) | add(box(0.07, 0.07, 0.74, at=[(-0.7, 0.2, 0.37), (-0.7, -0.2, 0.37)])) | ${wood}` },
      { piece: 'frame_r', collide: true, code: `box(0.08, 1.45, 0.06, at=(0.7, 0, 0.38)) | add(box(0.07, 0.07, 0.74, at=[(0.7, 0.2, 0.37), (0.7, -0.2, 0.37)])) | ${wood}` },
    ],
  };
}

function bird(seed) {
  const R = rng(seed);
  const c = [0.35 + R() * 0.3, 0.3 + R() * 0.2, 0.25 + R() * 0.15];
  return {
    label: 'bird',
    pieces: [{
      piece: 'body', collide: true,
      code: `sphere(0.07) | scale(1.6, 1, 1) | move(0, 0, 0.09) | add(sphere(0.045) | move(0.1, 0, 0.16)) | add(cone(0.018, 0.0, 0.05, axis=x) | rot(0, 90, 0) | move(0.17, 0, 0.16))` +
        ` | add(box(0.13, 0.03, 0.012, at=(-0.13, 0, 0.11)) | rot(0, -15, 0)) | add(cyl(0.006, 0.05, segs=6, at=[(0.01, 0.025, 0.025), (0.01, -0.025, 0.025)])) | decimate(ratio=0.15) | flat()` +
        ` | mat("bird_${seed}", ${col(c)}, roughness=0.8)`,
    }],
  };
}

const LIBRARY = {
  rock_big_a: rock(0, 11, { size: 1.3, height: 0.7 }),
  rock_big_b: rock(0, 23, { size: 1.6, height: 0.6, tone: 0.45 }),
  rock_big_c: rock(0, 37, { size: 1.1, height: 0.8, tone: 0.55 }),
  rock_small_a: rock(0, 41, { size: 0.35, height: 0.2, cuts: 6 }),
  rock_small_b: rock(0, 53, { size: 0.28, height: 0.18, cuts: 6, tone: 0.42 }),
  rock_small_c: rock(0, 67, { size: 0.45, height: 0.25, cuts: 6, tone: 0.58 }),
  pine_a: pine(3), pine_b: pine(5), pine_c: pine(9),
  oak_a: broadleaf(4), oak_b: broadleaf(8), oak_c: broadleaf(15),
  bush_a: bush(2), bush_b: bush(6),
  log_a: log(1), log_b: log(2, { len: 2.4, r: 0.16 }),
  branch_a: branch(3), branch_b: branch(4),
  stump_a: stump(1), stump_b: stump(2),
  fence: fence(),
  bench: bench(),
  hydrant: hydrant(),
  sign_post: signPost(),
  stop_sign: stopSign(),
  trash_bin: trashBin(),
  ramp: ramp(),
  bridge: bridge(),
  picnic_table: picnicTable(),
  bird_a: bird(1), bird_b: bird(2),
};

// ------------------------------------------------------------------ glTF reading (positions per node)
function rotq([x, y, z, w], v) {
  const ix = w * v[0] + y * v[2] - z * v[1], iy = w * v[1] + z * v[0] - x * v[2], iz = w * v[2] + x * v[1] - y * v[0], iw = -x * v[0] - y * v[1] - z * v[2];
  return [ix * w + iw * -x + iy * -z - iz * -y, iy * w + iw * -y + iz * -x - ix * -z, iz * w + iw * -z + ix * -y - iy * -x];
}
function readGlb(buf) {
  const jsonLen = buf.readUInt32LE(12);
  const json = JSON.parse(buf.slice(20, 20 + jsonLen).toString('utf8'));
  const binStart = 20 + jsonLen + 8;
  const nodes = {};
  for (const n of json.nodes) {
    if (n.mesh === undefined) continue;
    const pts = [], tris = [];
    for (const prim of json.meshes[n.mesh].primitives) {
      const base = pts.length;
      if (prim.indices !== undefined) {
        const ia = json.accessors[prim.indices], ib = json.bufferViews[ia.bufferView];
        const io = binStart + (ib.byteOffset || 0) + (ia.byteOffset || 0);
        const rd = ia.componentType === 5125 ? (k) => buf.readUInt32LE(io + k * 4) : ia.componentType === 5123 ? (k) => buf.readUInt16LE(io + k * 2) : (k) => buf.readUInt8(io + k);
        for (let k = 0; k < ia.count; k++) tris.push(base + rd(k));
      }
      const acc = json.accessors[prim.attributes.POSITION];
      const bv = json.bufferViews[acc.bufferView];
      const off = binStart + (bv.byteOffset || 0) + (acc.byteOffset || 0);
      const stride = bv.byteStride || 12;
      // Sculta shares one mesh between similar pieces and puts the difference in the node's
      // translation / rotation / scale: apply it
      const S = n.scale || [1, 1, 1], T = n.translation || [0, 0, 0], q = n.rotation || [0, 0, 0, 1];
      for (let i = 0; i < acc.count; i++) {
        const v = [0, 4, 8].map((o, k) => buf.readFloatLE(off + i * stride + o) * S[k]);
        pts.push(rotq(q, v).map((x, k) => x + T[k]));
      }
    }
    nodes[n.name] = { pts, tris };
  }
  return nodes;
}
const r3 = (x) => Math.round(x * 1000) / 1000;
// the piece's triangles with shared vertices merged (static scenery is one triangle mesh in the hub)
function weld(pts, tris) {
  const map = new Map(), v = [], idx = [];
  const id = (p) => { const k = p.map(x => Math.round(x * 1000)).join(','); if (!map.has(k)) { map.set(k, v.length / 3); v.push(...p.map(r3)); } return map.get(k); };
  for (let k = 0; k < tris.length; k += 3) {
    const a = id(pts[tris[k]]), b = id(pts[tris[k + 1]]), c = id(pts[tris[k + 2]]);
    if (a !== b && b !== c && a !== c) idx.push(a, b, c);
  }
  return { v, i: idx };
}
function hullPoints(pts) {
  // distinct vertices on a 5 mm grid; Rapier builds the hull from them
  const seen = new Map();
  for (const p of pts) { const k = p.map(x => Math.round(x * 200)).join(','); if (!seen.has(k)) seen.set(k, p.map(r3)); }
  return [...seen.values()];
}

// ------------------------------------------------------------------ build
const engine = await loadSculta();
const t0 = Date.now();
const src = [];
const lib = engine.createSession();
const manifest = { generator: 'tools/outdoor/build_assets.mjs (Sculta ' + (JSON.parse(fs.readFileSync(path.join(HERE, 'node_modules', 'sculta-3d', 'package.json'))).version) + ')', assets: {} };
for (const [name, a] of Object.entries(LIBRARY)) {
  const code = a.pieces.map(p => `${name}__${p.piece} = ${p.code}`).join('\n');
  const o = lib.eval(code, { strict: true });
  if (!o.ok) throw new Error(`${name}: ${o.text || JSON.stringify(o).slice(0, 400)}`);
  src.push(`# ---- ${name}\n${code}\n`);
  let vol = 0, tris = 0;
  for (const p of a.pieces) { const inv = lib.invariants(`${name}__${p.piece}`); vol += inv.volume; tris += inv.tris; if (!inv.watertight) throw new Error(`${name}__${p.piece} not watertight`); }
  manifest.assets[name] = { label: a.label || null, volume: +vol.toFixed(5), tris, mass: a.density ? +(vol * a.density).toFixed(2) : 0, pieces: a.pieces.map(p => ({ name: p.piece, collide: p.collide })) };
}
const glb = Buffer.from(lib.exportSceneBytes('glb'));
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'outdoor.glb'), glb);
const nodes = readGlb(glb);
for (const [name, m] of Object.entries(manifest.assets)) {
  let lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
  for (const p of m.pieces) {
    const node = nodes[`${name}__${p.name}`];
    if (!node) throw new Error('missing node ' + name + '__' + p.name);
    const pts = node.pts;
    for (const q of pts) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], q[k]); hi[k] = Math.max(hi[k], q[k]); }
    // dynamic assets collide as convex hulls, static ones as their triangles (merged into one mesh)
    if (p.collide && m.mass > 0) p.hull = hullPoints(pts);
    if (p.collide && !(m.mass > 0)) p.mesh = weld(pts, node.tris);
  }
  m.bbox = [lo.map(r3), hi.map(r3)];
}
fs.writeFileSync(path.join(OUT, 'outdoor_manifest.json'), JSON.stringify(manifest));
fs.writeFileSync(path.join(HERE, 'assets.sculta'), `# generated by build_assets.mjs - edit the generator, not this file\n\n${src.join('\n')}`);

// contact sheets (Sculta studio renders): the same programs, each moved to a grid cell
const GROUPS = { rocks: /^rock|^stump|^bush|^log|^branch/, trees: /^pine|^oak/, props: /^fence|^bench|^hydrant|^sign|^stop|^trash|^ramp|^bridge|^picnic|^bird/ };
for (const [g, re] of Object.entries(GROUPS)) {
  const sheet = engine.createSession();
  const names = Object.keys(LIBRARY).filter(n => re.test(n)), cols = Math.ceil(Math.sqrt(names.length)), cell = g === 'trees' ? 3 : 2.6;
  names.forEach((name, i) => {
    const dx = (i % cols) * cell, dy = -Math.floor(i / cols) * cell;
    sheet.eval(LIBRARY[name].pieces.map(p => `${name}__${p.piece} = ${p.code} | move(${f(dx)}, ${f(dy)}, 0)`).join('\n'), { strict: true });
  });
  fs.writeFileSync(path.join(HERE, `preview_${g}.png`), Buffer.from(sheet.exportScenePngBytes(900, 'iso')));
}
const names = Object.keys(LIBRARY);

const tot = Object.values(manifest.assets).reduce((s, m) => s + m.tris, 0);
console.log(`${names.length} assets, ${tot} triangles, glb ${(glb.length / 1024).toFixed(0)} KB, manifest ${(fs.statSync(path.join(OUT, 'outdoor_manifest.json')).size / 1024).toFixed(0)} KB, ${Date.now() - t0} ms`);
for (const [n, m] of Object.entries(manifest.assets)) console.log(n.padEnd(14), String(m.tris).padStart(5), 'tris', m.bbox[1].map((x, k) => (x - m.bbox[0][k]).toFixed(2)).join('x'), m.mass ? m.mass + ' kg' : 'static', m.label || '');
