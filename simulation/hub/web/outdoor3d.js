// Outdoor scene rendering (hub/lib/outdoor.js): the height-field terrain and the Sculta assets
// (hub/web/assets/outdoor.glb, built by tools/outdoor/build_assets.mjs).
//
// Kept cheap for the software-rendered onboard camera: the terrain is cut into 10 m chunks (frustum
// culling), fixed unlabelled objects are drawn as instanced meshes per 20 m tile, fog hides the far
// end.  Labelled or movable objects get their own Object3D (the ground truth and the pose updates
// address them by id).
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

let libPromise = null;
// asset name -> [{ geometry, material }] with the glTF node transform baked into the geometry
export function loadAssetLibrary() {
  if (!libPromise) {
    libPromise = new GLTFLoader().loadAsync('/assets/outdoor.glb').then((gltf) => {
      const lib = new Map();
      gltf.scene.updateMatrixWorld(true);
      gltf.scene.traverse((m) => {
        if (!m.isMesh) return;
        const name = (m.name || m.parent?.name || '').split('__')[0];
        const geometry = m.geometry.clone().applyMatrix4(m.matrixWorld);
        geometry.computeBoundingSphere();
        const material = m.material;
        material.flatShading = true;
        material.needsUpdate = true;
        if (!lib.has(name)) lib.set(name, []);
        lib.get(name).push({ geometry, material });
      });
      return lib;
    });
  }
  return libPromise;
}

function rnd(seed) { let s = seed >>> 0 || 1; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

// a little high-frequency variation so the ground is not flat paint (multiplied with vertex colours)
let detailTex = null;
function groundDetail() {
  if (detailTex) return detailTex;
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  const r = rnd(5);
  g.fillStyle = '#d8d8d8'; g.fillRect(0, 0, 128, 128);
  for (let i = 0; i < 2600; i++) {
    const v = 170 + Math.floor(r() * 85);
    g.fillStyle = `rgb(${v},${v},${v})`;
    g.fillRect(Math.floor(r() * 128), Math.floor(r() * 128), 1 + Math.floor(r() * 2), 1 + Math.floor(r() * 3));
  }
  detailTex = new THREE.CanvasTexture(c);
  detailTex.wrapS = detailTex.wrapT = THREE.RepeatWrapping;
  detailTex.colorSpace = THREE.SRGBColorSpace;
  return detailTex;
}

// terrain chunks (10 m), vertex-coloured by ground material
export function heightAt(t, x, z) {
  const fx = (x + t.size / 2) / t.step, fz = (z + t.size / 2) / t.step, ix = Math.max(0, Math.min(t.n - 1, Math.floor(fx))), iz = Math.max(0, Math.min(t.n - 1, Math.floor(fz)));
  const u = fx - ix, v = fz - iz, H = (a, b) => t.heights[b + a * (t.n + 1)];
  return H(ix, iz) * (1 - u) * (1 - v) + H(ix + 1, iz) * u * (1 - v) + H(ix, iz + 1) * (1 - u) * v + H(ix + 1, iz + 1) * u * v;
}
export function codeAt(t, x, z) {
  const M = t.size / t.cell, k = (v) => Math.min(M - 1, Math.max(0, Math.floor((v + t.size / 2) / t.cell)));
  return t.materials[k(z) * M + k(x)];
}
// with `splat` (real3d.terrainMaterial) the vertices carry the weight of each ground surface
export function buildTerrain(t, tint, splat) {
  const group = new THREE.Group();
  const N = t.n, step = t.step, half = t.size / 2;
  const H = (ix, iz) => t.heights[iz + ix * (N + 1)];
  const M = t.size / t.cell;
  const matAt = (x, z) => {
    const ix = Math.min(M - 1, Math.max(0, Math.floor((x + half) / t.cell))), iz = Math.min(M - 1, Math.max(0, Math.floor((z + half) / t.cell)));
    return t.materialTable[t.materials[iz * M + ix]] || t.materialTable.g;
  };
  const r = rnd(11);
  const colAt = new Map();
  const tintC = new THREE.Color(tint || '#ffffff');
  const vColor = (ix, iz) => {
    const k = ix * (N + 1) + iz;
    if (!colAt.has(k)) {
      const x = -half + ix * step, z = -half + iz * step;
      // average the 4 cells around the vertex: soft borders between materials
      const c = new THREE.Color(0, 0, 0);
      for (const [dx, dz] of [[-0.3, -0.3], [0.3, -0.3], [-0.3, 0.3], [0.3, 0.3]]) c.add(new THREE.Color(matAt(x + dx, z + dz).color).multiplyScalar(0.25));
      c.multiplyScalar(0.9 + r() * 0.2).multiply(tintC);
      colAt.set(k, c);
    }
    return colAt.get(k);
  };
  const CH = 20; // cells per chunk
  const material = splat || new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0, map: groundDetail() });
  for (let cx = 0; cx < N; cx += CH) for (let cz = 0; cz < N; cz += CH) {
    const nx = Math.min(CH, N - cx), nz = Math.min(CH, N - cz);
    const pos = [], col = [], uv = [], idx = [], wa = [], wb = [];
    for (let i = 0; i <= nx; i++) for (let j = 0; j <= nz; j++) {
      const ix = cx + i, iz = cz + j;
      const x = -half + ix * step, z = -half + iz * step;
      pos.push(x, H(ix, iz), z);
      const c = vColor(ix, iz);
      col.push(c.r, c.g, c.b);
      uv.push(x / 0.7, z / 0.7);
      if (splat) {
        const w = [0, 0, 0, 0, 0];
        for (const [dx, dz] of [[-0.3, -0.3], [0.3, -0.3], [-0.3, 0.3], [0.3, 0.3]]) w['gdrms'.indexOf(codeAt(t, x + dx, z + dz))] += 0.25;
        wa.push(w[0], w[1], w[2], w[3]); wb.push(w[4]);
      }
    }
    const at = (i, j) => i * (nz + 1) + j;
    // the same diagonal as Rapier's height field triangles
    for (let i = 0; i < nx; i++) for (let j = 0; j < nz; j++) idx.push(at(i, j), at(i, j + 1), at(i + 1, j), at(i + 1, j), at(i, j + 1), at(i + 1, j + 1));
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    if (splat) { g.setAttribute('wa', new THREE.Float32BufferAttribute(wa, 4)); g.setAttribute('wb', new THREE.Float32BufferAttribute(wb, 1)); }
    g.setIndex(idx);
    g.computeVertexNormals();
    g.computeBoundingSphere();
    const m = new THREE.Mesh(g, material);
    m.receiveShadow = true;
    m.userData.terrain = true;
    group.add(m);
  }
  return group;
}

const _m4 = new THREE.Matrix4(), _q = new THREE.Quaternion(), _s = new THREE.Vector3(), _p = new THREE.Vector3(), _up = new THREE.Vector3(0, 1, 0);

// one Object3D for one placed asset (labelled / movable objects)
export function buildAssetObject(lib, o) {
  const g = new THREE.Group();
  for (const part of lib.get(o.asset) || []) {
    const m = new THREE.Mesh(part.geometry, part.material);
    m.castShadow = true; m.receiveShadow = true;
    g.add(m);
  }
  const s = o.scale || 1;
  g.scale.set(s, s, s);
  g.position.set(o.pos[0], o.pos[1], o.pos[2]);
  g.rotation.y = o.yaw || 0;
  g.userData.id = o.id;
  return g;
}

// fixed unlabelled assets: InstancedMesh per (asset piece, 20 m tile)
export function buildInstanced(lib, objects) {
  const group = new THREE.Group();
  const buckets = new Map();
  for (const o of objects) {
    const tile = `${Math.floor(o.pos[0] / 20)},${Math.floor(o.pos[2] / 20)}`;
    const key = `${o.asset}|${tile}`;
    if (!buckets.has(key)) buckets.set(key, { asset: o.asset, list: [] });
    buckets.get(key).list.push(o);
  }
  for (const { asset, list } of buckets.values()) {
    (lib.get(asset) || []).forEach((part) => {
      const im = new THREE.InstancedMesh(part.geometry, part.material, list.length);
      list.forEach((o, i) => {
        const s = o.scale || 1;
        _q.setFromAxisAngle(_up, o.yaw || 0);
        _m4.compose(_p.set(o.pos[0], o.pos[1], o.pos[2]), _q, _s.set(s, s, s));
        im.setMatrixAt(i, _m4);
      });
      im.instanceMatrix.needsUpdate = true;
      im.computeBoundingSphere();
      im.castShadow = true; im.receiveShadow = true;
      group.add(im);
    });
  }
  return group;
}
