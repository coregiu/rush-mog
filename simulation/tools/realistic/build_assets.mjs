// Poly Haven sources (cache/, see fetch.mjs) -> hub/web/assets/real/
//   models/<name>.glb   simplified mesh, WebP textures; origin = centre of the footprint on the ground
//   tex/<name>_*.webp   ground / wall surfaces
//   sky/<name>.hdr|webp image-based light and background pictures
//   manifest.json       size, collision mesh, coarse ray proxy, silhouette points of every model
//
//   node fetch.mjs && node build_all.mjs && python skies.py     (or one model: node build_assets.mjs name|name)
//
// What you see is what the car hits: the collision mesh is the model itself, voxelised (2-5 cm) up to
// 0.35 m (the car is 0.2 m high) and merged into boxes, so table legs, shelf posts and the gap under
// a sofa are all there.
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTTextureWebP } from '@gltf-transform/extensions';
import { MeshoptSimplifier } from 'meshoptimizer';
import { MODELS, TEXTURES, SKIES } from './assets.mjs';

const HERE = import.meta.dirname, CACHE = path.join(HERE, 'cache');
const OUT = path.join(HERE, '..', '..', 'hub', 'web', 'assets', 'real');
for (const d of ['models', 'tex', 'sky']) fs.mkdirSync(path.join(OUT, d), { recursive: true });
const only = process.argv[2] && new Set(process.argv[2].split('|'));
await MeshoptSimplifier.ready;
MeshoptSimplifier.useExperimentalFeatures = true;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
const rng = (s) => () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
const r3 = (v) => Math.round(v * 1000) / 1000;

function mulPoint(m, p) { return [m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]]; }
// (uniform scale is enough for these files: normals only need the rotation part)
function mulDir(m, p) { const v = [m[0] * p[0] + m[4] * p[1] + m[8] * p[2], m[1] * p[0] + m[5] * p[1] + m[9] * p[2], m[2] * p[0] + m[6] * p[1] + m[10] * p[2]], l = Math.hypot(...v) || 1; return v.map(x => x / l); }

// every triangle of the file, grouped by material, in world coordinates
function collect(doc, pick, scale = 1) {
  const by = new Map();
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh(); if (!mesh || (pick && !pick.test(node.getName()))) continue;
    const m = node.getWorldMatrix();
    for (const prim of mesh.listPrimitives()) {
      const mat = prim.getMaterial(), P = prim.getAttribute('POSITION'), N = prim.getAttribute('NORMAL'), T = prim.getAttribute('TEXCOORD_0'), I = prim.getIndices();
      if (!by.has(mat)) by.set(mat, { pos: [], nor: [], uv: [], idx: [], n: 0 });
      const g = by.get(mat), base = g.n, e = [];
      for (let i = 0; i < P.getCount(); i++) {
        for (const v of mulPoint(m, P.getElement(i, e))) g.pos.push(v * scale);
        for (const v of N ? mulDir(m, N.getElement(i, e)) : [0, 1, 0]) g.nor.push(v);
        const t = T ? T.getElement(i, e) : [0, 0]; g.uv.push(t[0], t[1]);
      }
      g.n += P.getCount();
      const c = I ? I.getCount() : P.getCount();
      for (let i = 0; i < c; i++) g.idx.push(base + (I ? I.getScalar(i) : i));
    }
  }
  return by;
}

// islands = connected pieces (leaves).  Returns the root of each vertex, seams joined by position.
function islands(g) {
  const par = new Int32Array(g.n).map((_, i) => i);
  const find = (a) => { while (par[a] !== a) a = par[a] = par[par[a]]; return a; };
  const at = new Map();
  for (let i = 0; i < g.n; i++) {
    const k = `${Math.round(g.pos[i * 3] * 1e5)},${Math.round(g.pos[i * 3 + 1] * 1e5)},${Math.round(g.pos[i * 3 + 2] * 1e5)}`;
    const j = at.get(k); if (j === undefined) at.set(k, i); else par[find(i)] = find(j);
  }
  for (let i = 0; i < g.idx.length; i += 3) { const a = find(g.idx[i]); par[find(g.idx[i + 1])] = a; par[find(g.idx[i + 2])] = find(a); }
  return Array.from({ length: g.n }, (_, i) => find(i));
}
// foliage: keep a random share of the leaves, make them bigger so that the crown stays as dense
function thin(g, budget) {
  const root = islands(g), tri = new Map();
  for (let i = 0; i < g.idx.length; i += 3) tri.set(root[g.idx[i]], (tri.get(root[g.idx[i]]) || 0) + 1);
  const total = g.idx.length / 3;
  if (tri.size < 60 || total / tri.size > 400 || total <= budget) return false;
  // leaves of many triangles are first simplified one by one by the caller (minTri per leaf)
  const perLeaf = total / tri.size, leafBudget = Math.min(perLeaf, 6), keep = Math.min(1, budget / (tri.size * leafBudget));
  const r = rng(7), kept = new Set([...tri.keys()].filter(() => r() < keep)), k = Math.min(3, Math.sqrt(1 / keep));
  const c = new Map();
  for (let i = 0; i < g.n; i++) if (kept.has(root[i])) { const s = c.get(root[i]) || [0, 0, 0, 0]; for (let a = 0; a < 3; a++) s[a] += g.pos[i * 3 + a]; s[3]++; c.set(root[i], s); }
  for (let i = 0; i < g.n; i++) { const s = c.get(root[i]); if (s) for (let a = 0; a < 3; a++) { const m = s[a] / s[3]; g.pos[i * 3 + a] = m + (g.pos[i * 3 + a] - m) * k; } }
  const idx = []; for (let i = 0; i < g.idx.length; i += 3) if (kept.has(root[g.idx[i]])) idx.push(g.idx[i], g.idx[i + 1], g.idx[i + 2]);
  g.idx = idx;
  return true;
}
function simplify(g, budget) {
  let idx = new Uint32Array(g.idx);
  const pos = new Float32Array(g.pos), attr = new Float32Array(g.n * 5);
  for (let i = 0; i < g.n; i++) attr.set([g.nor[i * 3], g.nor[i * 3 + 1], g.nor[i * 3 + 2], g.uv[i * 2], g.uv[i * 2 + 1]], i * 5);
  const target = Math.max(3, Math.floor(budget) * 3);
  if (idx.length > target) {
    [idx] = MeshoptSimplifier.simplifyWithAttributes(idx, pos, 3, attr, 5, [0.3, 0.3, 0.3, 0.4, 0.4], null, target, 0.05, []);
    if (idx.length > target * 1.5) [idx] = MeshoptSimplifier.simplify(idx, pos, 3, target, 0.2, ['Prune']);
    if (idx.length > target * 2) [idx] = MeshoptSimplifier.simplify(idx, pos, 3, target, 1, ['Prune']);
  }
  const map = new Map(), out = { pos: [], nor: [], uv: [], idx: [], n: 0 };
  for (const i of idx) {
    if (!map.has(i)) { map.set(i, out.n++); out.pos.push(...pos.subarray(i * 3, i * 3 + 3)); out.nor.push(g.nor[i * 3], g.nor[i * 3 + 1], g.nor[i * 3 + 2]); out.uv.push(g.uv[i * 2], g.uv[i * 2 + 1]); }
    out.idx.push(map.get(i));
  }
  // second index list on the same vertices for the onboard camera (320 x 240, drawn by the CPU)
  const op = new Float32Array(out.pos);
  let lod = new Uint32Array(out.idx);
  if (lod.length > 300) [lod] = MeshoptSimplifier.simplify(lod, op, 3, Math.floor(lod.length * 0.3 / 3) * 3, 0.012 / Math.max(0.4, ...[0, 1, 2].map(a => { let l = 1e9, h = -1e9; for (let i = a; i < op.length; i += 3) { l = Math.min(l, op[i]); h = Math.max(h, op[i]); } return h - l; })), ['Prune']);
  out.lod = [...lod];
  return out;
}

// surface voxels of the parts below yMax, merged greedily into boxes: [x0,y0,z0,x1,y1,z1]
function voxelBoxes(parts, lo, hi, cell, yMax) {
  const n = [0, 1, 2].map(a => Math.max(1, Math.ceil(((a === 1 ? Math.min(hi[1], yMax) : hi[a]) - lo[a]) / cell - 1e-6)));
  const occ = new Uint8Array(n[0] * n[1] * n[2]), at = (x, y, z) => (y * n[2] + z) * n[0] + x;
  for (const g of parts) for (let t = 0; t < g.idx.length; t += 3) {
    const [a, b, c] = [0, 1, 2].map(k => g.pos.slice(g.idx[t + k] * 3, g.idx[t + k] * 3 + 3));
    if (Math.min(a[1], b[1], c[1]) > yMax) continue;
    const len = Math.max(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]), Math.hypot(c[0] - a[0], c[1] - a[1], c[2] - a[2]), Math.hypot(c[0] - b[0], c[1] - b[1], c[2] - b[2]));
    const s = Math.max(1, Math.ceil(len / (cell * 0.45)));
    for (let i = 0; i <= s; i++) for (let j = 0; j <= s - i; j++) {
      const u = i / s, v = j / s, p = [0, 1, 2].map(k => a[k] + (b[k] - a[k]) * u + (c[k] - a[k]) * v);
      const q = p.map((w, k) => Math.min(Math.floor((w - lo[k]) / cell), k === 1 ? 1e9 : n[k] - 1));
      if (q[1] < n[1] && q.every(w => w >= 0)) occ[at(...q)] = 1;
    }
  }
  const boxes = [];
  for (let y = 0; y < n[1]; y++) for (let z = 0; z < n[2]; z++) for (let x = 0; x < n[0]; x++) {
    if (occ[at(x, y, z)] !== 1) continue;
    let x1 = x, z1 = z, y1 = y;
    const full = (X, Y, Z) => { for (let b = y; b <= Y; b++) for (let c = z; c <= Z; c++) for (let a = x; a <= X; a++) if (occ[at(a, b, c)] !== 1) return false; return true; };
    while (x1 + 1 < n[0] && full(x1 + 1, y, z)) x1++;
    while (z1 + 1 < n[2] && full(x1, y, z1 + 1)) z1++;
    while (y1 + 1 < n[1] && full(x1, y1 + 1, z1)) y1++;
    for (let b = y; b <= y1; b++) for (let c = z; c <= z1; c++) for (let a = x; a <= x1; a++) occ[at(a, b, c)] = 2;
    boxes.push([lo[0] + x * cell, lo[1] + y * cell, lo[2] + z * cell, Math.min(hi[0], lo[0] + (x1 + 1) * cell), Math.min(hi[1], lo[1] + (y1 + 1) * cell), Math.min(hi[2], lo[2] + (z1 + 1) * cell)].map(r3));
  }
  return boxes;
}
// points that carry the silhouette from any side (extreme vertices along many directions)
function extremes(parts, count) {
  const keep = new Map();
  for (let i = 0; i < count; i++) {
    const y = 1 - 2 * (i + 0.5) / count, r = Math.sqrt(1 - y * y), t = i * 2.399963;
    const d = [r * Math.cos(t), y, r * Math.sin(t)];
    let best = -Infinity, p = null;
    for (const g of parts) for (let k = 0; k < g.pos.length; k += 3) { const v = d[0] * g.pos[k] + d[1] * g.pos[k + 1] + d[2] * g.pos[k + 2]; if (v > best) { best = v; p = [g.pos[k], g.pos[k + 1], g.pos[k + 2]]; } }
    p = p.map(r3); keep.set(p.join(), p);
  }
  return [...keep.values()];
}

async function buildModel(name, def) {
  const dir = path.join(CACHE, 'models', def.slug);
  const doc = await io.read(path.join(dir, def.slug + '.gltf'));
  const groups = [...collect(doc, def.pick, def.scale)];
  const total = groups.reduce((s, [, g]) => s + g.idx.length / 3, 0);
  const done = [];
  for (const [mat, g] of groups) {
    let budget = Math.max(12, def.tris * g.idx.length / 3 / total);
    if (groups.length > 1 && /leav|foliage|leaf/i.test(mat?.getName() || '')) budget = Math.max(budget, def.tris * 0.6);
    else if (total > 1e5 && groups.length > 1) budget = Math.max(budget, def.tris * 0.2);
    thin(g, budget);
    done.push([mat, simplify(g, budget)]);
  }
  const parts = done.map(d => d[1]).filter(g => g.idx.length);
  // origin: centre of the footprint, on the ground (trees: the trunk)
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const g of parts) for (let i = 0; i < g.pos.length; i++) { lo[i % 3] = Math.min(lo[i % 3], g.pos[i]); hi[i % 3] = Math.max(hi[i % 3], g.pos[i]); }
  const tree = /^tree_|^shrub|^fern/.test(name), off = [tree ? 0 : (lo[0] + hi[0]) / 2, lo[1], tree ? 0 : (lo[2] + hi[2]) / 2];
  for (const g of parts) for (let i = 0; i < g.pos.length; i++) g.pos[i] -= off[i % 3];
  for (let a = 0; a < 3; a++) { lo[a] -= off[a]; hi[a] -= off[a]; }

  // write: one mesh per material, textures as WebP
  const out = new (doc.constructor)(), buf = out.createBuffer(), scene = out.createScene(name);
  out.createExtension(EXTTextureWebP).setRequired(true);
  const tex = def.tex || 512, texDone = new Map();
  const conv = async (t, size, kind) => {
    if (!t || !t.getImage()) return null;
    const key = t.getURI() + size; if (texDone.has(key)) return texDone.get(key);
    let s = sharp(t.getImage()).resize(size, size, { fit: 'fill' });
    const n = out.createTexture(kind).setMimeType('image/webp').setImage(new Uint8Array(await s.webp({ quality: kind === 'nor' ? 78 : 76, alphaQuality: 90 }).toBuffer()));
    texDone.set(key, n); return n;
  };
  for (const [mat, g] of done) {
    if (!g.idx.length) continue;
    const m = out.createMaterial(mat?.getName() || name);
    if (mat) {
      m.setBaseColorFactor(mat.getBaseColorFactor()).setRoughnessFactor(mat.getRoughnessFactor()).setMetallicFactor(mat.getMetallicFactor())
        .setAlphaMode(mat.getAlphaMode() === 'BLEND' && mat.getBaseColorTexture() ? 'MASK' : mat.getAlphaMode()).setAlphaCutoff(0.4).setDoubleSided(mat.getDoubleSided() || /lea[fv]/i.test(mat.getName()));
      const arm = await conv(mat.getMetallicRoughnessTexture(), tex / 2, 'arm');
      m.setBaseColorTexture(await conv(mat.getBaseColorTexture(), tex, 'diff')).setNormalTexture(await conv(mat.getNormalTexture(), tex, 'nor')).setMetallicRoughnessTexture(arm);
    }
    const acc = (type, arr) => out.createAccessor().setType(type).setArray(arr).setBuffer(buf);
    const nor = new Int8Array(g.n * 3).map((_, i) => Math.round(g.nor[i] * 127));
    const prim = out.createPrimitive().setMaterial(m).setIndices(acc('SCALAR', g.n > 65535 ? new Uint32Array(g.idx) : new Uint16Array(g.idx)))
      .setAttribute('POSITION', acc('VEC3', new Float32Array(g.pos))).setAttribute('TEXCOORD_0', acc('VEC2', new Float32Array(g.uv)));
    prim.setAttribute('NORMAL', acc('VEC3', Float32Array.from(nor, v => v / 127)));
    scene.addChild(out.createNode(name).setMesh(out.createMesh(name).addPrimitive(prim)));
    const lod = prim.clone().setIndices(acc('SCALAR', g.n > 65535 ? new Uint32Array(g.lod) : new Uint16Array(g.lod)));
    scene.addChild(out.createNode('lod_' + name).setMesh(out.createMesh('lod_' + name).addPrimitive(lod)));
  }
  const file = path.join(OUT, 'models', name + '.glb');
  await io.write(file, out);

  const big = Math.max(hi[0] - lo[0], hi[2] - lo[2]), cell = big > 2.6 ? 0.05 : big > 1.5 ? 0.03 : 0.02;
  // foliage neither stops the car nor the detector's line of sight test much: trunks and pots do
  const solid = done.filter(([mat, g]) => g.idx.length && !(done.length > 1 && /leav|foliage|leaf/i.test(mat?.getName() || ''))).map(d => d[1]);
  const ray = Math.max(0.03, Math.max(big, hi[1]) / 14);
  const pts = extremes(parts, 160);
  return { label: def.label, mass: def.mass || 0, bbox: [lo.map(r3), hi.map(r3)], volume: +((hi[0] - lo[0]) * (hi[1] - lo[1]) * (hi[2] - lo[2])).toFixed(5),
    boxes: def.mass ? [] : voxelBoxes(solid, lo, hi, cell, 0.35), proxy: voxelBoxes(parts, lo, hi, ray, 1e9), points: pts,
    hull: def.mass ? extremes(parts, 40) : undefined, tris: parts.reduce((s, g) => s + g.idx.length / 3, 0), lite: parts.reduce((s, g) => s + g.lod.length / 3, 0), kb: Math.round(fs.statSync(file).size / 1024), source: def.slug };
}

// build_all.mjs runs several of these side by side: each writes its own part (MANIFEST_PART)
const part = process.env.MANIFEST_PART;
const mf = part ? path.join(CACHE, `manifest_${part}.json`) : path.join(OUT, 'manifest.json');
const manifest = !part && fs.existsSync(mf) ? JSON.parse(fs.readFileSync(mf, 'utf8')) : { source: 'https://polyhaven.com (CC0)', models: {}, textures: {}, skies: {} };
let fail = 0;
for (const [name, def] of Object.entries(MODELS)) {
  if (only && !only.has(name)) continue;
  try {
    const m = manifest.models[name] = await buildModel(name, def);
    console.log(`${name.padEnd(18)} ${m.bbox[1].map((v, i) => (v - m.bbox[0][i]).toFixed(2)).join(' x ')} m  ${m.tris} / ${m.lite} tris  ${m.boxes.length}+${m.proxy.length} boxes  ${m.kb} KB`);
  } catch (e) { fail++; console.log('FAIL', name, e.message); }
}
if (!only || only.has('tex')) for (const [name, def] of Object.entries(TEXTURES)) {
  for (const [n, q] of [['diff', 78], ['nor', 76], ['rough', 70]]) {
    const src = path.join(CACHE, 'textures', def.slug, n + '.jpg'); if (!fs.existsSync(src)) continue;
    let img = sharp(src).resize(n === 'rough' ? 512 : 1024);
    if (n === 'diff' && def.gain) img = img.linear(Array.isArray(def.gain) ? def.gain : Array(3).fill(def.gain), [0, 0, 0]);
    await img.webp({ quality: q }).toFile(path.join(OUT, 'tex', `${name}_${n}.webp`));
  }
  const st = await sharp(path.join(OUT, 'tex', `${name}_diff.webp`)).stats();
  manifest.textures[name] = { size: def.size, color: '#' + st.channels.slice(0, 3).map(c => Math.round(c.mean).toString(16).padStart(2, '0')).join(''), source: def.slug };
}
if (!only || only.has('sky')) for (const [name, def] of Object.entries(SKIES)) {
  manifest.skies[name] = { background: !!def.background, source: def.slug };
  if (def.background) await sharp(path.join(CACHE, 'skies', def.slug, 'sky.jpg')).resize(3072, 1536, { fit: 'fill' }).webp({ quality: 80 }).toFile(path.join(OUT, 'sky', name + '.webp'));
}
if (!part) for (const k of Object.keys(manifest.models)) if (!MODELS[k]) delete manifest.models[k];
fs.writeFileSync(mf, JSON.stringify(manifest));
console.log(`manifest ${(fs.statSync(mf).size / 1024).toFixed(0)} KB, ${Object.keys(manifest.models).length} models, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
