// Realistic look of the scenes: scanned models and PBR surfaces (assets/real, Poly Haven CC0, built by
// tools/realistic), image-based light, contact shadows, walls to the ceiling.  Drawing only: the
// physics comes from the same scene JSON (hub/lib/world.js).
//
// Two tiers.  'high' for people (viewer).  'lite' for the onboard camera, which a CPU renders at
// 320 x 240: no normal / roughness maps on objects, far instances dropped, shadow map not redrawn
// every frame.  Everything static is merged per material or instanced per tile.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const BASE = '/assets/real/';
const UP = new THREE.Vector3(0, 1, 0);

// ------------------------------------------------------------------- library
let libPromise = null;
// the manifests; rejects when the page has no server behind it (map.html opened as a file)
export function loadReal() {
  return libPromise ||= Promise.all([BASE + 'manifest.json', BASE + 'trees.json', '/assets/outdoor_manifest.json'].map(async (u) => {
    if (location.protocol === 'file:') throw new Error('no assets without a server');
    const r = await fetch(u); if (!r.ok) throw new Error(`${u} ${r.status}`); return r.json();
  })).then(([man, trees, sculta]) => ({ models: man.models, textures: man.textures, skies: man.skies, trees, sculta: sculta.assets }));
}

const texLoader = new THREE.TextureLoader();
const texCache = new Map();
function texture(url, srgb = true, repeat = true) {
  const k = url + srgb;
  if (!texCache.has(k)) {
    texCache.set(k, texLoader.loadAsync(url).then((t) => {
      if (srgb) t.colorSpace = THREE.SRGBColorSpace;
      if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.anisotropy = 4;
      return t;
    }));
  }
  return texCache.get(k);
}
const canvasCache = new Map();
function canvasTexture(key, w, h, draw, repeat = true) {
  if (!canvasCache.has(key)) {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    draw(c.getContext('2d'), w, h);
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
    if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
    canvasCache.set(key, t);
  }
  return canvasCache.get(key);
}
const rng = (s) => () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
const std = (o) => new THREE.MeshStandardMaterial({ roughness: 0.75, metalness: 0, ...o });
// lite: diffuse only; its ambient light is the environment as 9 numbers (skyProbe) instead of map lookups
function plain({ roughness, metalness, roughnessMap, normalMap, ...o }) { return new THREE.MeshLambertMaterial(o); }

// a surface: UVs are in metres / repeat size
const surfCache = new Map();
export async function surface(lib, name, lite, { tint = '#ffffff', normals = !lite } = {}) {
  const k = [name, lite, tint, normals].join();
  if (!surfCache.has(k)) {
    surfCache.set(k, (async () => {
      const u = `${BASE}tex/${name}_`;
      const [map, normalMap, roughnessMap] = await Promise.all([texture(u + 'diff.webp'), normals ? texture(u + 'nor.webp', false) : null, lite ? null : texture(u + 'rough.webp', false)]);
      return lite ? plain({ map, color: tint }) : std({ map, normalMap, roughnessMap, roughness: 1, color: tint });
    })());
  }
  return surfCache.get(k);
}

// a model -> [{ geometry, material }] in model coordinates
const modelCache = new Map();
function model(lib, name, lite) {
  const k = name + lite;
  if (!modelCache.has(k)) modelCache.set(k, lib.trees[name] ? treeModel(lib.trees[name], name, lite) : new GLTFLoader().loadAsync(`${BASE}models/${name}.glb`).then((g) => {
    const out = [];
    g.scene.updateMatrixWorld(true);
    g.scene.traverse((m) => {
      // every part comes twice: full, and 'lod_' with fewer triangles on the same vertices
      if (!m.isMesh || /^lod_/.test(m.name) !== lite) return;
      const a = m.material, material = lite ? plain({ map: a.map, color: a.color.clone(), alphaTest: a.alphaTest, side: a.side }) : a;
      if (a.transparent) { material.transparent = false; material.color.multiplyScalar(0.35); if (!lite) material.roughness = 0.1; } // glass: dark and shiny is enough
      out.push({ geometry: m.geometry.clone().applyMatrix4(m.matrixWorld), material });
    });
    return out;
  }));
  return modelCache.get(k);
}
// leaves and grass on planes: both sides lit alike (three.js turns the normal of a back face round,
// which would paint half of the planes black)
function leafy(m) {
  m.onBeforeCompile = (s) => { s.fragmentShader = s.fragmentShader.replace('#include <normal_fragment_begin>', 'vec3 normal = normalize( vNormal ); vec3 nonPerturbedNormal = normal;'); };
  return m;
}
// side views of the full tree on crossed planes, plus a solid trunk for close-ups
async function treeModel(t, name, lite) {
  const map = await texture(`${BASE}trees/${name}.webp`, true, false), gs = [];
  for (let i = 0; i < t.views; i++) {
    const g = new THREE.PlaneGeometry(t.width, t.height).translate(0, t.height / 2, 0).rotateY(i * Math.PI / t.views);
    const uv = g.attributes.uv; for (let k = 0; k < uv.count; k++) uv.setX(k, (i + uv.getX(k)) / t.views);
    const n = g.attributes.normal; for (let k = 0; k < n.count; k++) n.setXYZ(k, 0, 1, 0); // lit as a whole, not per plane
    gs.push(g);
  }
  return [{ geometry: mergeGeometries(gs), material: leafy((lite ? plain : std)({ map, alphaTest: 0.45, side: THREE.DoubleSide, roughness: 1 })), tree: true }];
}

// ------------------------------------------------- what stands in for the older visuals
const HALF = Math.PI / 2;
// drawn into the collider box of the object: size, yaw of the model inside it
const PRIMS = {
  couch: ['sofa_c', Math.PI], chair: ['chair_dining', HALF], cabinet: ['cabinet_modern', 0], cardboard: ['carton', HALF],
  plant: ['plant_b', 0, 'free'],
};
// Sculta park assets -> models, fitted to their bounding box ('tree': by height)
const SCULTA = {
  pine_a: ['tree_fir', 0, 1.35], pine_b: ['tree_fir', 1, 1.5], pine_c: ['tree_fir', 2, 1.2], oak_a: ['tree_broad', 0, 1.4], oak_b: ['tree_jacaranda', 0, 1.6], oak_c: ['tree_broad', 2, 1.6],
  bush_a: ['bush_a', 0, 1.35], bush_b: ['bush_a', 2, 1.15], rock_big_a: ['boulder', 0], rock_big_b: ['boulder', HALF], rock_big_c: ['boulder', Math.PI], rock_small_a: ['rock_b', 0], rock_small_b: ['rock_b', HALF], rock_small_c: ['boulder', 0],
  stump_a: ['stump', 0], stump_b: ['stump', HALF], log_a: ['log', 0], log_b: ['log', Math.PI], branch_a: ['log', 0], branch_b: ['log', Math.PI],
  bench: ['seating_street', 0], hydrant: ['hydrant', -HALF], picnic_table: ['picnic_table', HALF], trash_bin: ['trash_metal', 0],
};
const SCULTA_WOOD = /^(bridge|ramp|fence|sign_post)$/;

function fitMatrix(bbox, yaw, target) { // model bbox -> target box { min, max }
  const R = new THREE.Matrix4().makeRotationY(yaw), b = new THREE.Box3(new THREE.Vector3(...bbox[0]), new THREE.Vector3(...bbox[1])).applyMatrix4(R);
  const s = b.getSize(new THREE.Vector3()), t = target.getSize(new THREE.Vector3()), c = b.getCenter(new THREE.Vector3()), k = target.getCenter(new THREE.Vector3());
  const sc = new THREE.Vector3(t.x / s.x, t.y / s.y, t.z / s.z);
  return new THREE.Matrix4().makeTranslation(k.x, k.y, k.z).multiply(new THREE.Matrix4().makeScale(sc.x, sc.y, sc.z)).multiply(new THREE.Matrix4().makeTranslation(-c.x, -c.y, -c.z)).multiply(R);
}
// { name, matrix (object -> model placement) } for a scene object, or null: keep its own drawing
export function realOf(lib, o) {
  if (o.asset?.startsWith('real/')) return { name: o.asset.slice(5), matrix: new THREE.Matrix4() };
  if (o.asset) {
    const m = SCULTA[o.asset], a = lib.sculta[o.asset]; if (!m || !a) return null;
    const box = new THREE.Box3(new THREE.Vector3(...a.bbox[0]), new THREE.Vector3(...a.bbox[1]));
    const t = lib.trees[m[0]];
    if (t) { const s = a.bbox[1][1] * m[2] / t.height; return { name: m[0], matrix: new THREE.Matrix4().makeRotationY(m[1]).scale(new THREE.Vector3(s, s, s)) }; }
    return { name: m[0], matrix: fitMatrix(lib.models[m[0]].bbox, m[1], box) };
  }
  const p = PRIMS[o.visual]; if (!p) return null;
  const [w, h, d] = o.shape === 'box' ? o.size : o.shape === 'sphere' ? [o.size[0] * 2, o.size[0] * 2, o.size[0] * 2] : [o.size[0] * 2, o.size[1], o.size[0] * 2];
  if (p[2]) return { name: p[0], matrix: new THREE.Matrix4().makeTranslation(0, -h / 2, 0) }; // own size, on the ground
  return { name: p[0], matrix: fitMatrix(lib.models[p[0]].bbox, p[1], new THREE.Box3(new THREE.Vector3(-w / 2, -h / 2, -d / 2), new THREE.Vector3(w / 2, h / 2, d / 2))) };
}

// ----------------------------------------------------------------- geometry
// boxes [x0,y0,z0,x1,y1,z1] -> geometry with UVs in metres (divided by `size`); bottoms on the ground left out
const SIDES = [[0, 1], [0, -1], [1, 1], [1, -1], [2, 1], [2, -1]];
export function boxesGeometry(boxes, size = 1, matrix = null) {
  const pos = [], nor = [], uv = [], idx = [];
  for (const b of boxes) for (const [a, s] of SIDES) {
    if (a === 1 && s < 0 && b[1] < 0.02) continue;
    const u = (a + 1) % 3, v = (a + 2) % 3, base = pos.length / 3;
    for (const [p, q] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
      const c = [0, 0, 0]; c[a] = s > 0 ? b[a + 3] : b[a]; c[u] = p ? b[u + 3] : b[u]; c[v] = q ? b[v + 3] : b[v];
      pos.push(...c); const n = [0, 0, 0]; n[a] = s; nor.push(...n);
      // texture "up" is world up on the sides; on top it runs along the longer side
      const [tu, tv] = a === 0 ? [c[2], c[1]] : a === 2 ? [c[0], c[1]] : (b[3] - b[0] >= b[5] - b[2] ? [c[0], c[2]] : [c[2], c[0]]);
      uv.push(tu / size, tv / size);
    }
    idx.push(...(s > 0 ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2]).map(i => base + i));
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3)); g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2)); g.setIndex(idx);
  return matrix ? g.applyMatrix4(matrix) : g;
}
function wedgeGeometry([len, h, w], size, matrix) {
  const a = len / 2, b = w / 2, L = Math.hypot(len, h);
  const quad = (p, uv) => { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(p.flat(), 3)); g.setAttribute('uv', new THREE.Float32BufferAttribute(uv.flat().map(v => v / size), 2)); g.setIndex(p.length === 4 ? [0, 1, 2, 0, 2, 3] : [0, 1, 2]); g.computeVertexNormals(); return g; };
  return mergeGeometries([quad([[-a, 0, b], [a, h, b], [a, h, -b], [-a, 0, -b]], [[0, 0], [L, 0], [L, w], [0, w]]), quad([[-a, 0, b], [a, 0, b], [a, h, b]], [[0, 0], [len, 0], [len, h]]),
    quad([[a, 0, -b], [-a, 0, -b], [a, h, -b]], [[0, 0], [len, 0], [0, h]]), quad([[a, 0, b], [a, 0, -b], [a, h, -b], [a, h, b]], [[0, 0], [w, 0], [w, h], [0, h]])]).applyMatrix4(matrix);
}
const placeM = (pos, yaw = 0, s = 1) => new THREE.Matrix4().compose(new THREE.Vector3(...pos), new THREE.Quaternion().setFromAxisAngle(UP, yaw), new THREE.Vector3(s, s, s));
function flat(x, z, w, d, y, size = 1, yaw = 0) { // floor rectangle, UVs in metres from the world origin
  const g = new THREE.PlaneGeometry(w, d).rotateX(-HALF).rotateY(yaw).translate(x, y, z), p = g.attributes.position, uv = g.attributes.uv;
  for (let i = 0; i < p.count; i++) uv.setXY(i, p.getX(i) / size, -p.getZ(i) / size);
  return g;
}
function upright(d, w, h, y, off = 0.01) { // vertical rectangle facing yaw, UV 0..1
  return new THREE.PlaneGeometry(w, h).translate(0, y + h / 2, off).applyMatrix4(placeM([d.x, 0, d.z], d.yaw || 0));
}

// ------------------------------------------------------------ painted textures
const PAINT = {
  price: () => canvasTexture('price', 512, 32, (g, w, h) => { g.fillStyle = '#d8dadd'; g.fillRect(0, 0, w, h); const r = rng(3); for (let i = 0; i < 6; i++) { const x = i * w / 6 + 10 + r() * 20; g.fillStyle = r() < 0.3 ? '#ffd94a' : '#ffffff'; g.fillRect(x, 3, 52, 26); g.fillStyle = '#c0271f'; g.font = 'bold 18px sans-serif'; g.fillText((r() * 30 + 1).toFixed(1), x + 8, 23); } }),
  panel: () => canvasTexture('panel', 256, 256, (g, w, h) => { g.fillStyle = '#e9eaea'; g.fillRect(0, 0, w, h); g.strokeStyle = '#bfc2c4'; g.lineWidth = 3; g.strokeRect(0, 0, w, h); g.strokeRect(0, 0, w / 2, h); g.strokeRect(0, 0, w, h / 2); g.fillStyle = '#ffffff'; g.fillRect(8, 8, w / 2 - 16, h / 2 - 16); }),
  hazard: () => canvasTexture('hazard', 128, 32, (g, w, h) => { g.fillStyle = '#e8c21a'; g.fillRect(0, 0, w, h); g.fillStyle = '#1b1b1b'; for (let i = -1; i < 3; i++) { g.beginPath(); g.moveTo(i * 64, h); g.lineTo(i * 64 + 32, h); g.lineTo(i * 64 + 64, 0); g.lineTo(i * 64 + 32, 0); g.fill(); } }),
  view: () => canvasTexture('view', 256, 256, (g, w, h) => { const s = g.createLinearGradient(0, 0, 0, h); s.addColorStop(0, '#cfe4f7'); s.addColorStop(0.6, '#f3f7f8'); s.addColorStop(0.62, '#8aa07a'); s.addColorStop(1, '#5f7a50'); g.fillStyle = s; g.fillRect(0, 0, w, h);
    const r = rng(8); for (let i = 0; i < 9; i++) { g.fillStyle = ['#a7adb5', '#b9b2a8', '#98a3ad'][i % 3]; const x = r() * w, bw = 18 + r() * 34, bh = 30 + r() * 70; g.fillRect(x, h * 0.62 - bh, bw, bh); } for (let i = 0; i < 40; i++) { g.fillStyle = `rgba(${60 + r() * 40},${95 + r() * 40},55,.85)`; g.beginPath(); g.arc(r() * w, h * (0.62 + r() * 0.06), 7 + r() * 12, 0, 7); g.fill(); } }, false),
  // one bay of a street front, 3 x 3.2 m: 0 shop window, 1 shop door, 2 house door, 3 cafe window
  bay: (k) => canvasTexture('bay' + k, 384, 410, (g, w, h) => {
    const r = rng(k * 7 + 2), names = ['便利店', '咖啡', '书店', '花店', '面包房', '五金'];
    g.fillStyle = '#6d6a66'; g.fillRect(0, 0, w, h);
    const hue = ['#2f5d50', '#7a2e2a', '#33475f', '#80602c'][k % 4];
    g.fillStyle = hue; g.fillRect(0, 0, w, 74); g.fillStyle = '#f6f1e6'; g.font = 'bold 44px "Microsoft YaHei", sans-serif'; g.textAlign = 'center'; g.fillText(names[k % 6], w / 2, 54);
    const pane = (x, y, a, b) => { const s = g.createLinearGradient(x, y, x + a, y + b); s.addColorStop(0, '#5d6f7a'); s.addColorStop(0.5, '#28343c'); s.addColorStop(1, '#46545c'); g.fillStyle = s; g.fillRect(x, y, a, b);
      for (let i = 0; i < 9; i++) { g.fillStyle = `hsla(${r() * 360},45%,${45 + r() * 25}%,.75)`; g.fillRect(x + r() * (a - 30), y + b - 20 - r() * 60, 12 + r() * 22, 18 + r() * 40); } g.fillStyle = 'rgba(255,240,200,.55)'; for (let i = 0; i < 3; i++) g.fillRect(x + a * (0.15 + i * 0.3), y + 12, 26, 7);
      g.strokeStyle = hue; g.lineWidth = 9; g.strokeRect(x, y, a, b); };
    if (k === 2) { pane(20, 100, 140, 200); g.fillStyle = '#5a3d25'; g.fillRect(215, 92, 130, h - 92); g.strokeStyle = '#3a2616'; g.lineWidth = 5; g.strokeRect(232, 112, 96, 110); g.strokeRect(232, 240, 96, 140); g.fillStyle = '#d9b65a'; g.beginPath(); g.arc(228, 262, 7, 0, 7); g.fill(); }
    else if (k === 1) { pane(16, 92, 200, 250); pane(240, 92, 122, h - 98); g.fillStyle = '#d5d8da'; g.fillRect(252, 230, 8, 70); } else pane(16, 92, w - 32, 250);
    g.fillStyle = '#77736c'; g.fillRect(0, h - 58, k === 1 ? 228 : k === 2 ? 205 : w, 58);
  }, false),
  windows: () => canvasTexture('windows', 256, 256, (g, w, h) => { g.clearRect(0, 0, w, h); for (const x of [30, 150]) { g.fillStyle = '#d9d5cb'; g.fillRect(x - 8, 46, 92, 158); const s = g.createLinearGradient(x, 50, x + 70, 190); s.addColorStop(0, '#8fa9bb'); s.addColorStop(1, '#2f3c46'); g.fillStyle = s; g.fillRect(x, 54, 76, 136); g.fillStyle = '#e8e5dd'; g.fillRect(x + 35, 54, 6, 136); g.fillRect(x, 112, 76, 6); } }),
  sign: (text) => canvasTexture('sign' + text, 256, 96, (g, w, h) => { g.fillStyle = '#c0271f'; g.fillRect(0, 0, w, h); g.fillStyle = '#fff'; g.font = 'bold 60px "Microsoft YaHei", sans-serif'; g.textAlign = 'center'; g.fillText(text, w / 2, 70); }, false),
  grass: () => canvasTexture('grass', 256, 128, (g, w, h) => { const r = rng(4); for (let i = 0; i < 90; i++) { const x = 20 + r() * (w - 40), t = h * (0.35 + r() * 0.6), b = (r() - 0.5) * 60; g.fillStyle = `hsl(${62 + r() * 28},${24 + r() * 16}%,${26 + r() * 20}%)`; g.beginPath(); g.moveTo(x - 2.5, h); g.quadraticCurveTo(x + b * 0.3, h - t * 0.6, x + b, h - t); g.quadraticCurveTo(x + b * 0.3 + 3, h - t * 0.5, x + 2.5, h); g.fill(); } }, false),
};

// ------------------------------------------------------------------- dressing
// Builds the realistic scene into `group`.  Returns { overhead, entries, tick }:
//   overhead   what hangs above 0.45 m on walls, and the ceiling (hidden when looking from above)
//   entries    id -> { proxy: boxes, points } for the ground truth (world3d objectsInView)
export async function dress(world, def, group) {
  const lite = world.quality === 'lite', lib = await loadReal();
  const app = def.appearance || {}, big = Math.max(def.room.w, def.room.d) > 12, TILE = big ? 6 : 20;
  const over = new THREE.Group(); group.add(over); group.userData.overhead = over;
  const buckets = new Map();     // material key -> { material promise, geometries by tile }
  const addTo = (into, key, make, geometry, cast = true) => {
    const p = geometry.attributes.position, tile = `${Math.floor(p.getX(0) / TILE)},${Math.floor(p.getZ(0) / TILE)}`, k = `${into === over}|${key}|${tile}|${cast}`;
    if (!buckets.has(k)) buckets.set(k, { into, make, cast, gs: [] });
    buckets.get(k).gs.push(geometry.index ? geometry : geometry);
  };
  const size = (t) => lib.textures[t].size;
  const matOf = (m) => m === 'price' ? async () => std({ map: PAINT.price(), roughness: 0.5 }) : m.startsWith('tex:') ? () => surface(lib, m.slice(4), lite)
    : async () => { const [c, metal] = m.split('|'); return std({ color: c, roughness: metal ? 0.35 : 0.6, metalness: metal && !lite ? 0.75 : 0 }); };

  // ---- instances of the models
  const inst = new Map(), entries = new Map();
  const place = (name, matrix, tint, hung) => {
    const x = matrix.elements[12], z = matrix.elements[14], k = `${name}|${!!hung}|${Math.floor(x / TILE)},${Math.floor(z / TILE)}`;
    if (!inst.has(k)) inst.set(k, { name, hung, list: [] });
    inst.get(k).list.push({ matrix, tint });
  };
  const own = []; // things that move: their own objects
  const tintOf = (o) => app.colorJitter && o.color ? new THREE.Color('#ffffff').lerp(new THREE.Color(o.color), 0.45) : null;
  for (const o of def.objects) {
    const v = world.visuals.get(o.id), r = realOf(lib, o);
    if (r) {
      const info = lib.models[r.name] || lib.trees[r.name], t = lib.trees[r.name];
      const trunk = t && t.trunk ? t.trunk : t ? 0 : null;
      entries.set(o.id, { matrix: r.matrix, proxy: t ? (trunk ? [[-trunk, 0, -trunk, trunk, t.height * 0.35, trunk]] : []) : info.proxy, points: t ? null : info.points });
      if (o.mass > 0 || world.objects.has(o.id)) own.push([v, r, tintOf(o)]);
      else { v.obj.updateMatrix(); place(r.name, v.obj.matrix.clone().multiply(r.matrix), tintOf(o)); v.obj.clear(); if (v.obj.isMesh) v.obj.visible = false; }
    } else if (o.parts || o.wedge) {
      const M = placeM(o.pos, o.yaw);
      if (o.wedge) { addTo(group, 'tex:' + o.tex, matOf('tex:' + o.tex), wedgeGeometry(o.wedge, size(o.tex), M)); continue; }
      const by = {};
      for (const p of o.parts) if (p[6] !== 'none' && !(lite && p[1] > 0.8 && Math.min(p[3] - p[0], p[4] - p[1], p[5] - p[2]) < 0.035)) (by[p[6]] ||= []).push(p);
      for (const [m, bs] of Object.entries(by)) addTo(group, m, matOf(m), boxesGeometry(bs, m.startsWith('tex:') ? size(m.slice(4)) : m === 'price' ? 0.6 : 1, M));
      entries.set(o.id, { matrix: new THREE.Matrix4(), proxy: o.ground ? [] : o.parts.length < 60 ? o.parts : o.parts.filter(p => Math.min(p[3] - p[0], p[4] - p[1], p[5] - p[2]) > 0.06 && p[1] < 2.5), points: null });
      if (o.goods || o.goodsZ) for (const g of goodsGeometry(o, M)) addTo(group, 'goods', async () => std({ map: await texture(BASE + 'goods.webp', true, false), alphaTest: 0.4, roughness: 0.6, side: THREE.DoubleSide }), g, false);
    }
  }

  // ---- floor
  const tint = app.floorTint || '#ffffff';
  const floorTex = def.floor.tex || (def.floor.visual === 'grid' ? 'concrete_floor' : 'laminate');
  if (!def.terrain) {
    const f = new THREE.Mesh(flat(0, 0, def.room.w + 0.4, def.room.d + 0.4, 0, size(floorTex)), await surface(lib, floorTex, lite, { tint}));
    f.receiveShadow = true; group.add(f);
    if (def.floor.visual === 'grid') { // metre marks painted on the concrete
      const gs = []; const { w, d } = def.room;
      for (let x = -Math.floor(w / 2); x <= w / 2; x++) gs.push(flat(x, 0, x ? 0.012 : 0.03, d, 0.002));
      for (let z = -Math.floor(d / 2); z <= d / 2; z++) gs.push(flat(0, z, w, z ? 0.012 : 0.03, 0.002));
      const m = new THREE.Mesh(mergeGeometries(gs), std({ color: '#3f5f8f', roughness: 0.6 })); m.receiveShadow = true; group.add(m);
    }
  }
  for (const [i, z] of (def.zones || []).entries()) {
    const y = z.y ?? (z.rug ? 0.004 : 0.0015) + i * 0.0002;
    const m = new THREE.Mesh(flat(z.x, z.z, z.w, z.d, y, size(z.tex), z.yaw), await surface(lib, z.tex, lite, { tint: z.tint || tint}));
    m.receiveShadow = true; group.add(m);
  }

  // ---- walls
  const inside = def.interior;
  if (inside) {
    const wallT = inside.wall || 'plaster', H = inside.height, tintW = app.wallColor || '#ffffff', keyW = 'wall' + tintW, mk = () => surface(lib, wallT, lite, { tint: tintW }), sz = size(wallT);
    for (const o of def.objects) {
      if (o.visual !== 'wall') continue;
      const v = world.visuals.get(o.id); v.obj.visible = false;
      const [w, h, d] = o.size.map(q => q / 2), M = placeM([o.pos[0], 0, o.pos[2]], o.yaw), tall = /^wall_/.test(o.id) || !/^block/.test(o.id), top = tall ? H : o.size[1];
      addTo(group, keyW, mk, boxesGeometry([[-w, 0, -d, w, h * 2, d]], sz, M), !tall);
      if (tall) {
        addTo(over, keyW, mk, boxesGeometry([[-w, h * 2, -d, w, H, d]], sz, M), false);
        if (inside.skirting !== false) addTo(group, '#f1efe9', matOf('#f1efe9'), boxesGeometry([[-w - 0.012, 0, -d - 0.012, w + 0.012, 0.08, d + 0.012]], 1, M), false);
      }
      entries.set(o.id, { matrix: new THREE.Matrix4().makeTranslation(0, -o.pos[1], 0), proxy: [[-w, 0, -d, w, top, d]], points: null, wall: true });
    }
    if (inside.ceiling) {
      const g = flat(0, 0, def.room.w, def.room.d, 0, 2.4).rotateX(Math.PI).translate(0, H, 0);
      const m = inside.ceiling === 'panel' ? new THREE.MeshBasicMaterial({ map: PAINT.panel(), color: '#d8d8d8' }) : inside.ceiling === 'roof' ? (await surface(lib, 'corrugated', lite, { tint: '#8d9196' })) : std({ color: '#f4f2ee', roughness: 1 });
      over.add(new THREE.Mesh(g, m));
      if (inside.ceiling === 'roof') { const gs = []; for (let x = -def.room.w / 2 + 3; x < def.room.w / 2; x += 4.5) gs.push(new THREE.BoxGeometry(0.25, 0.08, def.room.d * 0.8).translate(x, H - 0.4, 0)); over.add(new THREE.Mesh(mergeGeometries(gs), new THREE.MeshBasicMaterial({ color: '#ffffff' }))); }
    }
  }

  // ---- decoration
  for (const d of def.decor || []) {
    if (d.kind === 'model') { place(d.asset.slice(5), placeM(d.pos, d.yaw, d.scale), null, /picture|clock_wall/.test(d.asset)); continue; } // hung on the wall: hidden with it
    if (d.kind === 'line') { addTo(group, 'line' + d.color, async () => std({ color: d.color, roughness: 0.7, polygonOffset: true, polygonOffsetFactor: -1 }), flat(d.x, d.z, d.w, d.d, d.y ?? 0.004), false); continue; }
    if (d.kind === 'hazard') { const g = flat(d.x, d.z, d.w, d.d, d.y || 0.004, 0.5); addTo(group, 'hazard', async () => std({ map: PAINT.hazard() }), g, false); continue; }
    if (d.kind === 'cable') { addTo(group, '#1c1c1c', matOf('#1c1c1c'), new THREE.TubeGeometry(new THREE.CatmullRomCurve3(d.pts.map(([x, z]) => new THREE.Vector3(x, 0.005, z))), 24, 0.004, 5), false); continue; }
    const M = placeM([d.x, 0, d.z], d.yaw || 0), H = inside?.height || 3;
    if (d.kind === 'doorframe') {
      const a = d.w / 2, t = d.t / 2 + 0.015, w = d.t / 2;
      addTo(group, '#efece5', matOf('#efece5'), boxesGeometry([[-a - 0.05, 0, -t, -a + 0.01, 2.06, t], [a - 0.01, 0, -t, a + 0.05, 2.06, t]], 1, M), false);
      addTo(over, '#efece5', matOf('#efece5'), boxesGeometry([[-a - 0.05, 2.02, -t, a + 0.05, 2.09, t]], 1, M), false);
      addTo(over, 'wall' + (app.wallColor || '#ffffff'), () => surface(lib, inside.wall, lite, { tint: app.wallColor || '#ffffff' }), boxesGeometry([[-a, 2.09, -w, a, H, w]], size(inside.wall), M), false);
    } else if (d.kind === 'window') {
      addTo(over, 'view', async () => new THREE.MeshBasicMaterial({ map: PAINT.view(), color: '#f2f2f2' }), upright(d, d.w, d.h, d.y, 0.012), false);
      const a = d.w / 2, f = [[-a - 0.05, d.y - 0.05, 0, a + 0.05, d.y, 0.05], [-a - 0.05, d.y + d.h, 0, a + 0.05, d.y + d.h + 0.05, 0.04], [-a - 0.05, d.y, 0, -a, d.y + d.h, 0.04], [a, d.y, 0, a + 0.05, d.y + d.h, 0.04], [-0.02, d.y, 0.012, 0.02, d.y + d.h, 0.03], [-a - 0.09, d.y - 0.09, 0, a + 0.09, d.y - 0.05, 0.12]];
      addTo(over, '#f4f3ef', matOf('#f4f3ef'), boxesGeometry(f, 1, M), false);
      if (inside?.env === 'home') for (const s of [-1, 1]) {
        const g = new THREE.PlaneGeometry(0.42, H - 0.2, 26, 1), p = g.attributes.position; for (let i = 0; i < p.count; i++) p.setZ(i, 0.07 + Math.sin(p.getX(i) * 75) * 0.022);
        g.translate(s * (a + 0.16), (H - 0.2) / 2 + 0.03, 0).applyMatrix4(M); const uv = g.attributes.uv; for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i), uv.getY(i) * 4); g.computeVertexNormals();
        addTo(over, 'curtain', () => surface(lib, 'fabric', lite, { tint: app.colorJitter ? tint : '#d8cfc0' }).then((m) => { const c = m.clone(); c.side = THREE.DoubleSide; return c; }), g, false);
      }
    } else if (d.kind === 'shutter') {
      const g = upright(d, d.w, d.h, d.y, 0.02), uv = g.attributes.uv; for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * d.w / 2, uv.getY(i) * d.h / 2);
      addTo(group, 'tex:shutter', matOf('tex:shutter'), g, false);
    } else if (d.kind === 'sign') {
      for (const s of [0, Math.PI]) addTo(over, 'sign' + d.text, async () => new THREE.MeshBasicMaterial({ map: PAINT.sign(d.text), color: '#e8e8e8' }), upright({ ...d, yaw: (d.yaw || 0) + s }, 1.2, 0.45, d.y, 0.02), false);
    } else if (d.kind === 'facade') {
      const n = Math.max(1, Math.floor(d.w / 3)), w = d.w / n, r = rng(d.seed + 1);
      for (let i = 0; i < n; i++) {
        const k = Math.floor(r() * 4), g = new THREE.PlaneGeometry(w * 0.94, 3.15).translate((i + 0.5) * w - d.w / 2, d.y + 1.575, 0.02).applyMatrix4(M);
        addTo(group, 'bay' + k, async () => std({ map: PAINT.bay(k), roughness: 0.35 }), g, false);
      }
      const h = Math.floor((d.h - 3.6) / 3) * 3, g = new THREE.PlaneGeometry(n * w, h).translate(0, d.y + 3.5 + h / 2, 0.01).applyMatrix4(M), uv = g.attributes.uv;
      for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * n, uv.getY(i) * h / 3);
      addTo(group, 'windows', async () => std({ map: PAINT.windows(), alphaTest: 0.5, roughness: 0.3 }), g, false);
    }
  }

  // ---- everything collected: meshes
  await Promise.all([...buckets.values()].map(async (b) => {
    let material = await b.make();
    if (lite && material.isMeshStandardMaterial) material = plain({ map: material.map, color: material.color, alphaTest: material.alphaTest, side: material.side });
    const m = new THREE.Mesh(mergeGeometries(b.gs.map(g => { for (const a of Object.keys(g.attributes)) if (!['position', 'normal', 'uv'].includes(a)) g.deleteAttribute(a); return g; })), material);
    m.castShadow = b.cast; m.receiveShadow = true; b.into.add(m);
  }));
  // lite: one mesh per model part, refilled before every picture with the instances in view (cull);
  // the CPU renderer pays for every triangle it is handed
  const culled = [];
  if (lite) {
    const by = new Map();
    for (const { name, list } of inst.values()) by.set(name, [...(by.get(name) || []), ...list]);
    inst.clear();
    await Promise.all([...by].map(async ([name, list]) => {
      const meshes = [], sphere = new THREE.Sphere();
      for (const part of await model(lib, name, lite)) {
        const im = new THREE.InstancedMesh(part.geometry, part.material, list.length);
        im.frustumCulled = false; im.castShadow = !/picture|clock_wall/.test(name); im.receiveShadow = !part.tree; im.count = 0; group.add(im); meshes.push(im);
        part.geometry.computeBoundingSphere(); if (meshes.length === 1) sphere.copy(part.geometry.boundingSphere); else sphere.union(part.geometry.boundingSphere);
      }
      const tinted = list.some(l => l.tint), white = new THREE.Color('#ffffff');
      if (tinted) for (const im of meshes) im.setColorAt(0, white);
      culled.push({ meshes, tinted, list: list.map(l => ({ m: l.matrix.elements, tint: l.tint || white, s: sphere.clone().applyMatrix4(l.matrix) })) });
    }));
  }
  await Promise.all([...inst.values()].map(async ({ name, list, hung }) => {
    const tall = hung || Math.max(...list.map(l => l.matrix.elements[13])) > 2.2;
    for (const part of await model(lib, name, lite)) {
      const im = new THREE.InstancedMesh(part.geometry, part.material, list.length);
      list.forEach((l, i) => { im.setMatrixAt(i, l.matrix); if (list.some(q => q.tint)) im.setColorAt(i, l.tint || new THREE.Color('#ffffff')); });
      im.computeBoundingSphere(); im.castShadow = !tall; im.receiveShadow = !part.tree; (hung ? over : group).add(im);
    }
  }));
  await Promise.all(own.map(async ([v, r, t]) => {
    const parts = await model(lib, r.name, lite), g = new THREE.Group(); g.matrixAutoUpdate = false; g.matrix.copy(r.matrix);
    for (const p of parts) { const m = new THREE.Mesh(p.geometry, t ? Object.assign(p.material.clone(), { color: p.material.color.clone().multiply(t) }) : p.material); m.castShadow = m.receiveShadow = true; g.add(m); }
    v.pending = g;
  }));
  for (const [v] of own) { v.obj.clear(); if (v.obj.isMesh) { v.obj.geometry = new THREE.BufferGeometry(); } v.obj.add(v.pending); delete v.pending; }

  // ---- wood for the table, the crate, the bridge ...
  const wood = await surface(lib, 'wood_table', lite), rough = await surface(lib, 'wood_rough', lite);
  for (const { def: o, obj } of world.visuals.values()) {
    if ((o.visual === 'tabletop' || o.visual === 'wood') && obj.isMesh) { obj.geometry = boxesGeometry([[...o.size.map(s => -s / 2), ...o.size.map(s => s / 2)]], size('wood_table')); obj.material = app.colorJitter ? Object.assign(wood.clone(), { color: tintOf(o) }) : wood; }
    if (o.visual === 'crate') { const g = crateGeometry(o.size, size('wood_rough')); obj.geometry = g; obj.material = rough; }
  }

  // ---- contact shadows: the footprints of everything fixed, blurred, on the ground
  if (!def.terrain) {
    const levels = [[0, 0.0045, null], ...(def.slabs || []).map(s => [s.h, s.h + 0.009, s])];
    const map = footprintTexture(def, lib, entries, world);
    for (const [, y, s] of levels) {
      const r = s || { x: 0, z: 0, w: def.room.w, d: def.room.d }, g = new THREE.PlaneGeometry(r.w, r.d).rotateX(-HALF).translate(r.x, y, r.z), p = g.attributes.position, uv = g.attributes.uv;
      for (let i = 0; i < p.count; i++) uv.setXY(i, p.getX(i) / def.room.w + 0.5, 0.5 - p.getZ(i) / def.room.d);
      const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ map, transparent: true, depthWrite: false, toneMapped: false })); m.renderOrder = 1; group.add(m);
    }
  }

  // ---- light
  const env = inside?.env || def.env || 'park', sky = lib.skies[env] ? env : 'park';
  const [hdr, bg] = await Promise.all([environment(sky), lib.skies[sky].background ? texture(`${BASE}sky/${sky}.webp`, true, false) : null]);
  return { lib, entries, hdr, bg, probe: lite ? skyProbe(hdr) : null, culled, overhead: over, wood: rough };
}

const hdrCache = new Map();
function environment(name) {
  if (!hdrCache.has(name)) hdrCache.set(name, new RGBELoader().loadAsync(`${BASE}sky/${name}.hdr`).then((t) => { t.mapping = THREE.EquirectangularReflectionMapping; return t; }));
  return hdrCache.get(name);
}

// the environment picture as a light probe (spherical harmonics, bands 0-2)
function skyProbe(t) {
  const { width: W, height: H, data } = t.image, sh = new THREE.SphericalHarmonics3(), b = new Array(9), dir = new THREE.Vector3(), half = t.type === THREE.HalfFloatType;
  const f = (v) => half ? THREE.DataUtils.fromHalfFloat(v) : v;
  let sum = 0;
  for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2) {
    const th = (y + 0.5) / H * Math.PI, ph = ((x + 0.5) / W - 0.5) * 2 * Math.PI, w = Math.sin(th), i = (y * W + x) * 4;
    dir.set(Math.cos(ph) * w, Math.cos(th), Math.sin(ph) * w); // three's equirect convention
    THREE.SphericalHarmonics3.getBasisAt(dir, b); sum += w;
    for (let k = 0; k < 9; k++) { sh.coefficients[k].x += Math.min(30, f(data[i])) * b[k] * w; sh.coefficients[k].y += Math.min(30, f(data[i + 1])) * b[k] * w; sh.coefficients[k].z += Math.min(30, f(data[i + 2])) * b[k] * w; }
  }
  for (const c of sh.coefficients) c.multiplyScalar(4 * Math.PI / sum);
  return new THREE.LightProbe(sh);
}

const _fr = new THREE.Frustum(), _pv = new THREE.Matrix4(), _c = new THREE.Vector3();
// lite: hand only the models in view (and, when the shadow map is redrawn, those that can cast into it)
export function cull(culled, camera, shadowAt) {
  camera.updateWorldMatrix(true, false); _pv.copy(camera.matrixWorld).invert().premultiply(camera.projectionMatrix); _fr.setFromProjectionMatrix(_pv); _c.setFromMatrixPosition(camera.matrixWorld);
  for (const { meshes, list, tinted } of culled) {
    let n = 0; const a = meshes[0].instanceMatrix.array;
    for (const it of list) {
      const d = it.s.center.distanceTo(_c), seen = it.s.radius * 100 > d && _fr.intersectsSphere(it.s); // smaller than ~6 pixels: not worth it
      if (!seen && !(shadowAt && it.s.center.distanceTo(shadowAt) < 5 && it.s.center.y < 2)) continue;
      a.set(it.m, n * 16); if (tinted) for (const im of meshes) im.setColorAt(n, it.tint);
      n++;
    }
    for (const im of meshes) {
      if (im !== meshes[0]) im.instanceMatrix.array.set(a.subarray(0, n * 16));
      im.count = n; im.visible = n > 0; im.instanceMatrix.needsUpdate = true; if (tinted) im.instanceColor.needsUpdate = true;
    }
  }
}

function crateGeometry([w, h, d], s) { // planks with battens
  const a = w / 2, b = h / 2, c = d / 2, t = 0.012, bs = [[-a + t, -b + t, -c + t, a - t, b - t, c - t]], e = Math.min(w, h, d) * 0.16;
  for (const x of [-a, a - e]) for (const z of [-c, c - e]) bs.push([x, -b, z, x + e, b, z + e]);
  for (const y of [-b, b - e]) bs.push([-a, y, -c, a, y + e, -c + e], [-a, y, c - e, a, y + e, c], [-a, y, -c, -a + e, y + e, c], [a - e, y, -c, a, y + e, c]);
  return boxesGeometry(bs, s);
}

function goodsGeometry(o, M) { // strips of 1.2 m from the 2 x 6 atlas
  const out = [], n = Math.max(1, Math.round(o.len / 1.2)), w = o.len / n;
  const strip = (k, local) => {
    const g = new THREE.PlaneGeometry(w, 0.36).translate(0, 0.18, 0), uv = g.attributes.uv, c = k % 2, r = Math.floor(k / 2);
    for (let i = 0; i < uv.count; i++) uv.setXY(i, (c + 0.004 + uv.getX(i) * 0.992) / 2, 1 - (r + 1 - uv.getY(i) * 0.985) / 6);
    out.push(g.applyMatrix4(local).applyMatrix4(M));
  };
  for (const [x, y, s, k] of o.goods || []) for (let i = 0; i < n; i++) strip((k + i * 5) % 12, new THREE.Matrix4().makeTranslation(x, y, -o.len / 2 + (i + 0.5) * w).multiply(new THREE.Matrix4().makeRotationY(s * HALF)));
  for (const [z, y, k] of o.goodsZ || []) for (let i = 0; i < n; i++) strip((k + i * 7) % 12, new THREE.Matrix4().makeTranslation(-o.len / 2 + (i + 0.5) * w, y, z));
  return out;
}

function footprintTexture(def, lib, entries, world) {
  const { w, d } = def.room, k = Math.min(48, 2048 / Math.max(w, d)), shape = document.createElement('canvas');
  shape.width = Math.round(w * k); shape.height = Math.round(d * k);
  const g = shape.getContext('2d'); g.fillStyle = '#000';
  const v = new THREE.Vector3();
  for (const [id, e] of entries) {
    const { def: o, obj } = world.visuals.get(id) || {}; if (!o || o.mass > 0) continue;
    obj.updateMatrixWorld(true);
    const M = obj.matrixWorld.clone().multiply(e.matrix);
    const boxes = o.asset && realOf(lib, o) ? lib.models[realOf(lib, o).name]?.boxes || e.proxy : e.proxy;
    for (const b of boxes) {
      if (b[1] > 0.3) continue;
      g.globalAlpha = Math.max(0.15, 1 - b[1] / 0.3);
      g.beginPath();
      for (const [x, z] of [[b[0], b[2]], [b[3], b[2]], [b[3], b[5]], [b[0], b[5]]]) { v.set(x, 0, z).applyMatrix4(M); g.lineTo((v.x + w / 2) * k, (v.z + d / 2) * k); }
      g.fill();
    }
  }
  const c = document.createElement('canvas'); c.width = shape.width; c.height = shape.height;
  const q = c.getContext('2d');
  q.globalAlpha = 0.55; q.filter = `blur(${(0.03 * k).toFixed(1)}px)`; q.drawImage(shape, 0, 0);
  q.globalAlpha = 0.5; q.filter = `blur(${(0.12 * k).toFixed(1)}px)`; q.drawImage(shape, 0, 0);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}

// ------------------------------------------------------------------- terrain
// ground of the park: five surfaces blended by vertex weights (one or two samples per pixel)
export async function terrainMaterial(lib, tint, lite) {
  const names = ['grass', 'dirt', 'gravel', 'mud', 'sand'];
  const maps = await Promise.all(names.map(n => texture(`${BASE}tex/${n}_diff.webp`)));
  const m = (lite ? plain : std)({ roughness: 0.95, color: tint || '#ffffff' });
  m.onBeforeCompile = (s) => {
    maps.forEach((t, i) => { s.uniforms['t' + i] = { value: t }; });
    s.vertexShader = 'attribute vec4 wa; attribute float wb; varying vec4 vWa; varying float vWb; varying vec2 vG;\n' + s.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\n vWa = wa; vWb = wb; vG = position.xz;');
    s.fragmentShader = names.map((_, i) => `uniform sampler2D t${i};`).join('') + 'varying vec4 vWa; varying float vWb; varying vec2 vG;\n' + s.fragmentShader.replace('#include <map_fragment>', `
      vec2 gx = dFdx(vG), gy = dFdy(vG); vec3 gc = vec3(0.0); float gw = 0.0;
      ${names.map((n, i) => { const w = i < 4 ? 'vWa.' + 'xyzw'[i] : 'vWb', z = lib.textures[n].size.toFixed(2); return `if (${w} > 0.02) { gc += ${w} * textureGrad(t${i}, vG / ${z}, gx / ${z}, gy / ${z}).rgb; gw += ${w}; }`; }).join('\n')}
      // broad light and dark patches, so that the repeat does not show
      float gp = sin(vG.x * 0.31 + sin(vG.y * 0.23) * 1.7) * sin(vG.y * 0.27 + sin(vG.x * 0.19) * 2.1);
      diffuseColor.rgb *= gc / max(gw, 0.01) * (1.0 + 0.16 * gp);`);
  };
  return m;
}
export function grassTufts(t, heightAt, codeAt, lite) {
  const group = new THREE.Group(), r = rng(21), T = 8, tiles = new Map();
  const a = new THREE.PlaneGeometry(0.34, 0.15).translate(0, 0.07, 0), geometry = mergeGeometries([a, a.clone().rotateY(1.05), a.clone().rotateY(2.1)]);
  const n = geometry.attributes.normal; for (let i = 0; i < n.count; i++) n.setXYZ(i, 0, 1, 0);
  const material = leafy((lite ? plain : std)({ map: PAINT.grass(), alphaTest: 0.4, side: THREE.DoubleSide, roughness: 1, color: '#b9bd98' }));
  for (let i = 0; i < (lite ? 6500 : 11000); i++) {
    const x = (r() - 0.5) * (t.size - 2), z = (r() - 0.5) * (t.size - 2), s = 0.6 + r() * 0.8, q = r() * 3;
    if (codeAt(x, z) !== 'g') continue;
    const k = `${Math.floor(x / T)},${Math.floor(z / T)}`; if (!tiles.has(k)) tiles.set(k, []);
    tiles.get(k).push(new THREE.Matrix4().compose(new THREE.Vector3(x, heightAt(x, z), z), new THREE.Quaternion().setFromAxisAngle(UP, q), new THREE.Vector3(s, s, s)));
  }
  for (const [k, list] of tiles) {
    const im = new THREE.InstancedMesh(geometry, material, list.length); list.forEach((m, i) => im.setMatrixAt(i, m)); im.computeBoundingSphere(); im.receiveShadow = true;
    const [i, j] = k.split(',').map(Number); im.userData.at = [(i + 0.5) * T, (j + 0.5) * T]; group.add(im);
  }
  group.userData.reach = lite ? 11 : 30;
  return group;
}
