// Shared three.js rendering of the simulated world: used by the viewer
// (index.html) and by the onboard camera renderer (camera.html).
// Geometry follows the physics scene JSON from the hub (hub/lib/scenes.js).
// Drawn first with the simple procedural shapes below (couch, tv, bottle, cup, dog, ...), then
// dressed with real models, surfaces and light (real3d.js) when those files can be loaded; a page
// without a server (map.html opened as a file) keeps the simple shapes.
import * as THREE from 'three';
import { loadAssetLibrary, buildTerrain, buildAssetObject, buildInstanced, codeAt, heightAt } from './outdoor3d.js';
import { loadReal, dress, realOf, boxesGeometry, terrainMaterial, grassTufts, cull } from './real3d.js';

// ------------------------------------------------------------------ textures
function canvasTex(w, h, draw, repeat) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  draw(c.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  if (repeat) { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(repeat[0], repeat[1]); }
  return t;
}
function rnd(seed) { let s = seed >>> 0 || 1; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

const TEX = {};
function woodFloorTex() {
  return TEX.floor ||= canvasTex(512, 512, (g, w, h) => {
    const r = rnd(7);
    const pw = h / 8;
    for (let i = 0; i < 8; i++) {
      const off = r() * w;
      for (let k = -1; k < 2; k++) {
        const base = 150 + r() * 40;
        g.fillStyle = `rgb(${base + 30},${base - 20},${base - 70})`;
        g.fillRect(off + k * w * 0.62, i * pw, w * 0.62, pw);
        g.strokeStyle = 'rgba(60,35,15,0.55)';
        g.lineWidth = 2;
        g.strokeRect(off + k * w * 0.62, i * pw, w * 0.62, pw);
      }
      for (let j = 0; j < 40; j++) {
        g.strokeStyle = `rgba(90,55,25,${0.08 + r() * 0.1})`;
        g.beginPath();
        const y = i * pw + r() * pw;
        g.moveTo(0, y); g.bezierCurveTo(w * 0.3, y + r() * 4 - 2, w * 0.6, y + r() * 4 - 2, w, y);
        g.stroke();
      }
    }
  });
}
function gridFloorTex() {
  return TEX.grid ||= canvasTex(256, 256, (g, w, h) => {
    g.fillStyle = '#9a9c98'; g.fillRect(0, 0, w, h);
    g.strokeStyle = '#7d807b'; g.lineWidth = 1;
    for (let i = 0; i <= 10; i++) { g.beginPath(); g.moveTo(i * w / 10, 0); g.lineTo(i * w / 10, h); g.moveTo(0, i * h / 10); g.lineTo(w, i * h / 10); g.stroke(); }
    g.strokeStyle = '#3d3f3c'; g.lineWidth = 4; g.strokeRect(0, 0, w, h);
  });
}
function wallTex(color) {
  return canvasTex(256, 128, (g, w, h) => {
    g.fillStyle = color; g.fillRect(0, 0, w, h);
    const r = rnd(3);
    for (let i = 0; i < 600; i++) { g.fillStyle = `rgba(0,0,0,${r() * 0.03})`; g.fillRect(r() * w, r() * h, 2, 2); }
    g.fillStyle = '#f7f5f0'; g.fillRect(0, h - 14, w, 14); // skirting board
    g.fillStyle = 'rgba(0,0,0,0.15)'; g.fillRect(0, h - 15, w, 1);
  });
}
function cardboardTex() {
  return TEX.card ||= canvasTex(128, 128, (g, w, h) => {
    g.fillStyle = '#c8a26b'; g.fillRect(0, 0, w, h);
    g.fillStyle = 'rgba(110,80,40,0.25)';
    for (let i = 0; i < w; i += 6) g.fillRect(i, 0, 2, h);
    g.fillStyle = '#d9c9a3'; g.fillRect(w / 2 - 10, 0, 20, h); // tape
    g.fillStyle = '#333'; g.font = 'bold 18px sans-serif'; g.fillText('↑↑', 8, 30);
  });
}
function crateTex() {
  return TEX.crate ||= canvasTex(128, 128, (g, w, h) => {
    g.fillStyle = '#9b7b4f'; g.fillRect(0, 0, w, h);
    g.strokeStyle = '#5c4527'; g.lineWidth = 3;
    for (let i = 0; i <= 4; i++) { g.beginPath(); g.moveTo(0, i * h / 4); g.lineTo(w, i * h / 4); g.stroke(); }
    g.fillStyle = '#7d6038';
    g.fillRect(0, 0, 14, h); g.fillRect(w - 14, 0, 14, h); g.fillRect(0, 0, w, 14); g.fillRect(0, h - 14, w, 14);
    g.save(); g.translate(w / 2, h / 2); g.rotate(Math.PI / 4); g.fillRect(-90, -7, 180, 14); g.restore();
  });
}
function soccerTex() {
  return TEX.soccer ||= canvasTex(512, 256, (g, w, h) => {
    g.fillStyle = '#fafafa'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#151515';
    const pent = (cx, cy, r) => {
      g.beginPath();
      for (let i = 0; i < 5; i++) { const a = -Math.PI / 2 + i * 2 * Math.PI / 5; g.lineTo(cx + r * Math.cos(a), cy + r * Math.sin(a) * 1.0); }
      g.closePath(); g.fill();
    };
    for (let row = 0; row < 3; row++) for (let i = 0; i < 5; i++) {
      pent((i + (row % 2) * 0.5) * w / 5 + 20, 40 + row * 88, 24);
    }
    g.strokeStyle = '#222'; g.lineWidth = 2;
    for (let i = 0; i < 12; i++) { g.beginPath(); g.moveTo(i * w / 12, 0); g.lineTo(i * w / 12 + 30, h); g.stroke(); }
  });
}
function tvTex() {
  return TEX.tv ||= canvasTex(256, 160, (g, w, h) => {
    const grd = g.createLinearGradient(0, 0, 0, h);
    grd.addColorStop(0, '#2f7fd8'); grd.addColorStop(0.6, '#8fd1ff'); grd.addColorStop(0.61, '#3f9a3a'); grd.addColorStop(1, '#2b6b26');
    g.fillStyle = grd; g.fillRect(0, 0, w, h);
    g.fillStyle = '#fff4b0'; g.beginPath(); g.arc(w * 0.78, h * 0.22, 16, 0, 7); g.fill();
    g.fillStyle = '#ffffff'; for (const [x, y] of [[40, 30], [70, 26], [100, 34]]) { g.beginPath(); g.ellipse(x, y, 22, 9, 0, 0, 7); g.fill(); }
    g.fillStyle = '#d04040'; g.fillRect(150, 70, 30, 26); g.fillStyle = '#7a2b2b'; g.beginPath(); g.moveTo(145, 72); g.lineTo(165, 54); g.lineTo(185, 72); g.fill();
  });
}
function furTex(color) {
  return canvasTex(128, 128, (g, w, h) => {
    g.fillStyle = color; g.fillRect(0, 0, w, h);
    const r = rnd(11);
    for (let i = 0; i < 1500; i++) {
      g.strokeStyle = `rgba(${r() < 0.5 ? '255,255,255' : '0,0,0'},${0.05 + r() * 0.08})`;
      const x = r() * w, y = r() * h;
      g.beginPath(); g.moveTo(x, y); g.lineTo(x + r() * 3 - 1.5, y + 4); g.stroke();
    }
  }, [2, 2]);
}
function fabricTex(color) {
  return canvasTex(128, 128, (g, w, h) => {
    g.fillStyle = color; g.fillRect(0, 0, w, h);
    g.strokeStyle = 'rgba(255,255,255,0.06)';
    for (let i = 0; i < w; i += 3) { g.beginPath(); g.moveTo(i, 0); g.lineTo(i, h); g.stroke(); }
    g.strokeStyle = 'rgba(0,0,0,0.06)';
    for (let i = 0; i < h; i += 3) { g.beginPath(); g.moveTo(0, i); g.lineTo(w, i); g.stroke(); }
  }, [3, 3]);
}
function mecanumTex(dir) {
  // tyre surface: dark rollers at +/-45 deg
  return canvasTex(256, 64, (g, w, h) => {
    g.fillStyle = '#1b1b1b'; g.fillRect(0, 0, w, h);
    g.strokeStyle = '#4a4a4a'; g.lineWidth = 9;
    for (let i = -4; i < 20; i++) { g.beginPath(); g.moveTo(i * 18, 0); g.lineTo(i * 18 + dir * h, h); g.stroke(); }
  });
}

// ----------------------------------------------------------------- materials
const mat = (o) => new THREE.MeshStandardMaterial({ roughness: 0.75, metalness: 0.0, ...o });

function shadow(o) { o.traverse(m => { if (m.isMesh) { m.castShadow = true; m.receiveShadow = true; } }); return o; }

// ---------------------------------------------------------- object visuals
// Every builder returns an Object3D whose origin is the collider centre.
function boxMesh(size, material) { return new THREE.Mesh(new THREE.BoxGeometry(size[0], size[1], size[2]), material); }
function at(m, x, y, z) { m.position.set(x, y, z); return m; }

const BUILDERS = {
  wall(o) {
    const m = boxMesh(o.size, mat({ map: wallTex(o.color || '#e9e4da') }));
    return m;
  },
  tabletop(o) { return boxMesh(o.size, mat({ color: o.color, roughness: 0.5 })); },
  wood(o) { return boxMesh(o.size, mat({ color: o.color, roughness: 0.6 })); },
  cabinet(o) {
    const g = new THREE.Group();
    const [w, h, d] = o.size;
    g.add(boxMesh(o.size, mat({ color: o.color, roughness: 0.4 })));
    for (const s of [-1, 1]) {
      g.add(at(boxMesh([w / 2 - 0.03, h - 0.08, 0.005], mat({ color: '#4a4a4a', roughness: 0.35 })), s * w / 4, 0, d / 2 + 0.003));
      g.add(at(boxMesh([0.08, 0.015, 0.02], mat({ color: '#bbb', metalness: 0.8, roughness: 0.3 })), s * 0.06, 0.05, d / 2 + 0.012));
    }
    return g;
  },
  tv(o) {
    const g = new THREE.Group();
    const [w, h, d] = o.size;
    g.add(boxMesh(o.size, mat({ color: '#0d0d0d', roughness: 0.3 })));
    const scr = new THREE.Mesh(new THREE.PlaneGeometry(w - 0.05, h - 0.05), new THREE.MeshBasicMaterial({ map: tvTex() }));
    // the tv faces the room (+z side when placed on the north wall)
    scr.position.set(0, 0, d / 2 + 0.001);
    g.add(scr);
    g.add(at(boxMesh([0.3, 0.02, 0.18], mat({ color: '#111' })), 0, -h / 2 - 0.02, 0));
    g.add(at(boxMesh([0.05, 0.04, 0.03], mat({ color: '#111' })), 0, -h / 2 - 0.005, 0));
    return g;
  },
  chair(o) {
    const g = new THREE.Group();
    const [w, h, d] = o.size;
    const wood = mat({ color: o.color, roughness: 0.55 });
    const seatY = -h / 2 + 0.46;
    g.add(at(boxMesh([w, 0.04, d], wood), 0, seatY, 0));
    g.add(at(boxMesh([w * 0.95, 0.04, d * 0.9], mat({ map: fabricTex('#a33b2b') })), 0, seatY + 0.03, 0));
    for (const [sx, sz] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      g.add(at(boxMesh([0.04, 0.46, 0.04], wood), sx * (w / 2 - 0.03), -h / 2 + 0.23, sz * (d / 2 - 0.03)));
    }
    // backrest on the local -x side (chair faces +x)
    for (const sz of [-1, 1]) g.add(at(boxMesh([0.04, h - 0.46, 0.04], wood), -w / 2 + 0.02, seatY + (h - 0.46) / 2, sz * (d / 2 - 0.03)));
    for (let i = 0; i < 3; i++) g.add(at(boxMesh([0.03, 0.06, d - 0.06], wood), -w / 2 + 0.02, seatY + 0.15 + i * 0.12, 0));
    return g;
  },
  couch(o) {
    const g = new THREE.Group();
    const [w, h, d] = o.size;
    const fab = mat({ map: fabricTex(o.color || '#5b6f8f'), roughness: 0.95 });
    const fabDark = mat({ map: fabricTex('#4a5a75'), roughness: 0.95 });
    // couch faces -z (into the room when placed at the south wall)
    g.add(at(boxMesh([w, 0.25, d], fabDark), 0, -h / 2 + 0.17, 0));
    g.add(at(boxMesh([w, h - 0.05, 0.22], fab), 0, 0.025, d / 2 - 0.11));
    for (const s of [-1, 1]) g.add(at(boxMesh([0.18, 0.55, d], fab), s * (w / 2 - 0.09), -h / 2 + 0.3, 0));
    for (const s of [-1, 1]) {
      const c = at(boxMesh([w / 2 - 0.2, 0.14, d - 0.26], fab), s * (w / 4 - 0.05), -h / 2 + 0.36, -0.1);
      g.add(c);
      g.add(at(boxMesh([w / 2 - 0.25, 0.3, 0.12], fab), s * (w / 4 - 0.05), -h / 2 + 0.58, d / 2 - 0.27));
    }
    for (const [sx, sz] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) g.add(at(boxMesh([0.05, 0.05, 0.05], mat({ color: '#222' })), sx * (w / 2 - 0.08), -h / 2 + 0.025, sz * (d / 2 - 0.08)));
    return g;
  },
  cardboard(o) {
    const m = mat({ map: cardboardTex() });
    return boxMesh(o.size, m);
  },
  crate(o) { return boxMesh(o.size, mat({ map: crateTex(), roughness: 0.85 })); },
  soccer(o) {
    return new THREE.Mesh(new THREE.SphereGeometry(o.size[0], 32, 20), mat({ map: soccerTex(), roughness: 0.5 }));
  },
  bottle(o) {
    const [r, h] = o.size;
    const g = new THREE.Group();
    const glass = new THREE.MeshPhysicalMaterial({ color: o.color || '#2e8b57', roughness: 0.15, transmission: 0, transparent: true, opacity: 0.85, metalness: 0 });
    const pts = [
      [0, 0], [r, 0], [r, h * 0.62], [r * 0.95, h * 0.68], [r * 0.45, h * 0.82], [r * 0.38, h * 0.95], [0, h * 0.95],
    ].map(([x, y]) => new THREE.Vector2(x, y - h / 2));
    g.add(new THREE.Mesh(new THREE.LatheGeometry(pts, 24), glass));
    g.add(at(new THREE.Mesh(new THREE.CylinderGeometry(r * 0.42, r * 0.42, h * 0.06, 16), mat({ color: '#e0e0e0' })), 0, h / 2 - 0.015, 0));
    const label = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.01, r * 1.01, h * 0.25, 24, 1, true), mat({ color: '#f2f2f2' }));
    label.position.y = -h * 0.12;
    g.add(label);
    return g;
  },
  cup(o) {
    const [r, h] = o.size;
    const g = new THREE.Group();
    const ceramic = mat({ color: o.color || '#e8e8e8', roughness: 0.3, side: THREE.DoubleSide });
    g.add(new THREE.Mesh(new THREE.CylinderGeometry(r, r * 0.85, h, 24, 1, true), ceramic));
    g.add(at(new THREE.Mesh(new THREE.CircleGeometry(r * 0.85, 24).rotateX(-Math.PI / 2), ceramic), 0, -h / 2 + 0.003, 0));
    g.add(at(new THREE.Mesh(new THREE.CircleGeometry(r * 0.95, 24).rotateX(-Math.PI / 2), mat({ color: '#4b2a12', roughness: 0.2 })), 0, h / 2 - 0.015, 0));
    const handle = new THREE.Mesh(new THREE.TorusGeometry(h * 0.28, r * 0.15, 8, 16, Math.PI), ceramic);
    handle.rotation.z = -Math.PI / 2;
    handle.position.set(r, 0, 0);
    g.add(handle);
    return g;
  },
  plant(o) {
    const [r, h] = o.size;
    const g = new THREE.Group();
    g.add(new THREE.Mesh(new THREE.CylinderGeometry(r, r * 0.75, h, 20), mat({ color: o.color || '#b5651d', roughness: 0.8 })));
    g.add(at(new THREE.Mesh(new THREE.CylinderGeometry(r * 0.95, r * 0.95, 0.02, 20), mat({ color: '#3b2613' })), 0, h / 2 - 0.01, 0));
    const leaf = mat({ color: '#2f7d32', roughness: 0.7, side: THREE.DoubleSide });
    const r2 = rnd(5);
    for (let i = 0; i < 22; i++) {
      const l = new THREE.Mesh(new THREE.SphereGeometry(0.06, 8, 6), leaf);
      l.scale.set(0.5, 2.2, 1.2);
      const a = r2() * Math.PI * 2, tilt = 0.25 + r2() * 0.7, len = 0.25 + r2() * 0.3;
      l.position.set(Math.cos(a) * Math.sin(tilt) * len * 0.6, h / 2 + Math.cos(tilt) * len * 0.8 + 0.05, Math.sin(a) * Math.sin(tilt) * len * 0.6);
      l.rotation.set(Math.sin(a) * tilt, 0, -Math.cos(a) * tilt);
      g.add(l);
    }
    return g;
  },
  teddy(o) {
    const g = new THREE.Group();
    const [w, h, d] = o.size; // faces local +z? -> we model facing +x after yaw
    const fur = mat({ map: furTex(o.color || '#a0703c'), roughness: 1 });
    const light = mat({ color: '#d9b48a', roughness: 1 });
    const dark = mat({ color: '#111', roughness: 0.3 });
    const s = h / 0.4;
    const sph = (rad, m, x, y, z, sx = 1, sy = 1, sz = 1) => { const k = new THREE.Mesh(new THREE.SphereGeometry(rad * s, 20, 14), m); k.position.set(x * s, y * s, z * s); k.scale.set(sx, sy, sz); g.add(k); return k; };
    sph(0.085, fur, 0, -0.07, 0, 1, 1.15, 0.95);           // body
    sph(0.05, light, 0.05, -0.08, 0, 0.6, 0.9, 0.8);        // belly
    sph(0.07, fur, 0, 0.08, 0);                             // head
    sph(0.03, light, 0.06, 0.07, 0, 1, 0.8, 1);             // snout
    sph(0.01, dark, 0.09, 0.08, 0);                         // nose
    sph(0.008, dark, 0.055, 0.11, -0.025); sph(0.008, dark, 0.055, 0.11, 0.025); // eyes
    sph(0.025, fur, -0.005, 0.145, -0.05); sph(0.025, fur, -0.005, 0.145, 0.05); // ears
    sph(0.03, fur, 0.02, -0.04, -0.09, 1, 1.6, 1); sph(0.03, fur, 0.02, -0.04, 0.09, 1, 1.6, 1); // arms
    sph(0.035, fur, 0.05, -0.16, -0.055, 1.4, 0.9, 1); sph(0.035, fur, 0.05, -0.16, 0.055, 1.4, 0.9, 1); // legs
    void w; void d;
    g.rotation.y = -Math.PI / 2; // model built facing +x; the teddy faces its local +z
    const outer = new THREE.Group(); outer.add(g);
    return outer;
  },
  toilet(o) { // back to the wall (local -z), bowl towards +z
    const g = new THREE.Group(), [w, h, d] = o.size, y = -h / 2, china = mat({ color: o.color || '#f7f7f5', roughness: 0.15 });
    g.add(at(boxMesh([w, h * 0.45, d * 0.25], china), 0, y + h * 0.77, -d * 0.37));
    const foot = new THREE.Mesh(new THREE.CylinderGeometry(w * 0.3, w * 0.36, h * 0.5, 24), china); foot.scale.z = 1.35; g.add(at(foot, 0, y + h * 0.25, d * 0.05));
    const bowl = new THREE.Mesh(new THREE.CylinderGeometry(w * 0.5, w * 0.34, h * 0.2, 28), china); bowl.scale.z = 1.3; g.add(at(bowl, 0, y + h * 0.42, d * 0.13));
    const lid = new THREE.Mesh(new THREE.CylinderGeometry(w * 0.5, w * 0.5, 0.03, 28), china); lid.scale.z = 1.3; g.add(at(lid, 0, y + h * 0.54, d * 0.13));
    return g;
  },
  dog(o) {
    // medium-size dog (labrador-like), built facing +x
    const g = new THREE.Group();
    const H = o.size[1];
    const coat = mat({ map: furTex(o.color || '#c69c6d'), roughness: 1 });
    const darker = mat({ map: furTex('#8a5a32'), roughness: 1 });
    const black = mat({ color: '#141414', roughness: 0.35 });
    const white = mat({ color: '#f4f0e8', roughness: 0.4 });
    const legH = 0.2;
    const bodyY = -H / 2 + legH + 0.06;
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.1, 0.3, 8, 16), coat);
    body.rotation.z = Math.PI / 2; body.position.set(-0.02, bodyY, 0); body.scale.set(1, 1, 0.85);
    g.add(body);
    const chest = new THREE.Mesh(new THREE.SphereGeometry(0.105, 16, 12), coat);
    chest.position.set(0.14, bodyY + 0.01, 0); chest.scale.set(1, 1.05, 0.85);
    g.add(chest);
    for (const [x, z] of [[0.15, 0.055], [0.15, -0.055], [-0.18, 0.055], [-0.18, -0.055]]) {
      const leg = new THREE.Mesh(new THREE.CapsuleGeometry(0.028, legH - 0.03, 4, 10), coat);
      leg.position.set(x, -H / 2 + legH / 2 + 0.01, z);
      g.add(leg);
      const paw = new THREE.Mesh(new THREE.SphereGeometry(0.032, 10, 8), coat);
      paw.scale.set(1.4, 0.6, 1); paw.position.set(x + 0.015, -H / 2 + 0.018, z);
      g.add(paw);
    }
    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.075, 0.14, 14), coat);
    neck.position.set(0.22, bodyY + 0.09, 0); neck.rotation.z = -0.7;
    g.add(neck);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.075, 20, 16), coat);
    head.position.set(0.29, bodyY + 0.16, 0); head.scale.set(1.1, 1, 0.92);
    g.add(head);
    const snout = new THREE.Mesh(new THREE.CapsuleGeometry(0.035, 0.06, 6, 12), coat);
    snout.rotation.z = Math.PI / 2; snout.position.set(0.37, bodyY + 0.135, 0);
    g.add(snout);
    g.add(at(new THREE.Mesh(new THREE.SphereGeometry(0.02, 12, 10), black), 0.42, bodyY + 0.145, 0)); // nose
    for (const z of [-0.032, 0.032]) {
      g.add(at(new THREE.Mesh(new THREE.SphereGeometry(0.014, 10, 8), white), 0.345, bodyY + 0.185, z));
      g.add(at(new THREE.Mesh(new THREE.SphereGeometry(0.009, 8, 6), black), 0.356, bodyY + 0.186, z * 1.05));
    }
    for (const z of [-1, 1]) { // floppy ears
      const ear = new THREE.Mesh(new THREE.SphereGeometry(0.04, 12, 10), darker);
      ear.scale.set(0.55, 1.5, 0.3); ear.position.set(0.27, bodyY + 0.14, z * 0.072); ear.rotation.x = z * 0.25;
      g.add(ear);
    }
    const tail = new THREE.Mesh(new THREE.CapsuleGeometry(0.016, 0.16, 4, 8), coat);
    tail.position.set(-0.3, bodyY + 0.08, 0); tail.rotation.z = 0.8;
    g.add(tail);
    const collar = new THREE.Mesh(new THREE.TorusGeometry(0.062, 0.01, 8, 20), mat({ color: '#c0392b' }));
    collar.position.set(0.22, bodyY + 0.09, 0); collar.rotation.y = Math.PI / 2; collar.rotation.x = 0.7;
    g.add(collar);
    return g;
  },
};

// UVs in metres from the dominant direction of each face (Sculta geometry has none)
function metreUV(geometry) {
  const g = geometry.index ? geometry.toNonIndexed() : geometry.clone(); g.computeVertexNormals();
  const p = g.attributes.position, n = g.attributes.normal, uv = new Float32Array(p.count * 2);
  for (let i = 0; i < p.count; i++) {
    const a = [Math.abs(n.getX(i)), Math.abs(n.getY(i)), Math.abs(n.getZ(i))], k = a.indexOf(Math.max(...a));
    uv.set(k === 0 ? [p.getZ(i), p.getY(i)] : k === 1 ? [p.getX(i), p.getZ(i)] : [p.getX(i), p.getY(i)], i * 2);
  }
  for (let i = 0; i < uv.length; i++) uv[i] /= 1.5;
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2)); g.deleteAttribute('color');
  return g;
}

function fallbackVisual(o) {
  const m = mat({ color: o.color || '#888' });
  if (o.shape === 'box') return boxMesh(o.size, m);
  if (o.shape === 'cylinder') return new THREE.Mesh(new THREE.CylinderGeometry(o.size[0], o.size[0], o.size[1], 24), m);
  return new THREE.Mesh(new THREE.SphereGeometry(o.size[0], 24, 16), m);
}

export function buildObject(o) {
  if (o.shape === 'mesh') { // an asset or something made of boxes: filled in when the models are loaded
    const g = new THREE.Group();
    g.position.set(...o.pos); g.rotation.y = o.yaw || 0; g.scale.setScalar(o.scale || 1); g.userData.id = o.id;
    return g;
  }
  const b = BUILDERS[o.visual];
  const v = shadow(b ? b(o) : fallbackVisual(o));
  v.position.set(o.pos[0], o.pos[1], o.pos[2]);
  v.rotation.y = o.yaw || 0;
  v.userData.id = o.id;
  return v;
}

// --------------------------------------------------------------------- car
// Unimog-style truck body on a mecanum chassis.  Origin = rigid body origin
// (ground level under the chassis centre), +x forward.
export function buildCar(car) {
  const g = new THREE.Group();
  const ch = car.chassis, sh = car.body;
  const white = mat({ color: '#f1efe8', roughness: 0.45 });
  const orange = mat({ color: '#e5761f', roughness: 0.5 });
  const black = mat({ color: '#1d1d1d', roughness: 0.6 });
  const glass = mat({ color: '#2a3c4c', roughness: 0.1, metalness: 0.3 });
  // chassis plate
  g.add(at(boxMesh([ch.length, ch.height, ch.width], black), 0, ch.bottom + ch.height / 2, 0));
  const top = ch.bottom + ch.height;
  // cab (front 40%)
  const cabL = sh.length * 0.38, cabH = sh.height, bedL = sh.length - cabL - 0.01;
  const cabX = sh.length / 2 - cabL / 2 - 0.005;
  const cab = at(boxMesh([cabL, cabH, sh.width], white), cabX, top + cabH / 2, 0);
  g.add(cab);
  g.add(at(boxMesh([0.004, cabH * 0.4, sh.width * 0.86], glass), cabX + cabL / 2 + 0.001, top + cabH * 0.68, 0));
  for (const s of [-1, 1]) g.add(at(boxMesh([cabL * 0.6, cabH * 0.35, 0.004], glass), cabX + 0.005, top + cabH * 0.68, s * (sh.width / 2 + 0.001)));
  g.add(at(boxMesh([0.02, cabH * 0.35, sh.width * 1.02], orange), cabX + cabL / 2 + 0.008, top + cabH * 0.2, 0)); // bumper / grille
  for (const s of [-1, 1]) g.add(at(new THREE.Mesh(new THREE.CylinderGeometry(0.011, 0.011, 0.006, 14).rotateZ(Math.PI / 2), new THREE.MeshBasicMaterial({ color: '#fff7cc' })), cabX + cabL / 2 + 0.019, top + cabH * 0.25, s * sh.width * 0.36));
  g.add(at(boxMesh([cabL * 0.6, 0.012, sh.width * 0.5], orange), cabX, top + cabH + 0.006, 0)); // roof beacon bar
  // flat bed with low sides
  const bedX = -sh.length / 2 + bedL / 2;
  g.add(at(boxMesh([bedL, 0.012, sh.width], orange), bedX, top + 0.03, 0));
  for (const s of [-1, 1]) g.add(at(boxMesh([bedL, 0.05, 0.008], orange), bedX, top + 0.06, s * (sh.width / 2 - 0.004)));
  g.add(at(boxMesh([0.008, 0.05, sh.width], orange), bedX - bedL / 2 + 0.004, top + 0.06, 0));
  // boards on the bed (ESP32-CAM, STM32, battery)
  g.add(at(boxMesh([0.07, 0.025, 0.05], mat({ color: '#1f6f3a' })), bedX + 0.02, top + 0.05, -0.04));
  g.add(at(boxMesh([0.06, 0.03, 0.06], mat({ color: '#2b4d9b' })), bedX - 0.04, top + 0.05, 0.04));
  // camera module on the cab roof front
  const cam = at(boxMesh([0.02, 0.02, 0.025], black), car.camera.forward - 0.01, car.camera.height, 0);
  g.add(cam);
  g.add(at(new THREE.Mesh(new THREE.CylinderGeometry(0.006, 0.006, 0.004, 12).rotateZ(Math.PI / 2), glass), car.camera.forward + 0.001, car.camera.height, 0));
  // wheels
  const wheels = [];
  const names = ['FL', 'FR', 'RL', 'RR'];
  const rollerDir = { FL: 1, FR: -1, RL: -1, RR: 1 };
  names.forEach((n, i) => {
    const x = (i < 2 ? 1 : -1) * car.wheelBase / 2;
    const z = (i % 2 === 0 ? -1 : 1) * car.track / 2;
    const hub = new THREE.Group();
    hub.position.set(x, car.wheelRadius, z);
    const spin = new THREE.Group();
    const tyre = new THREE.Mesh(new THREE.CylinderGeometry(car.wheelRadius, car.wheelRadius, car.wheelWidth, 28, 1, true).rotateX(Math.PI / 2),
      mat({ map: mecanumTex(rollerDir[n] * (z < 0 ? 1 : -1)), roughness: 0.9 }));
    spin.add(tyre);
    for (const s of [-1, 1]) {
      const cap = new THREE.Mesh(new THREE.CircleGeometry(car.wheelRadius * 0.92, 24), mat({ color: '#9aa0a6', metalness: 0.6, roughness: 0.35, side: THREE.DoubleSide }));
      cap.position.z = s * car.wheelWidth / 2;
      spin.add(cap);
      const spoke = boxMesh([car.wheelRadius * 1.6, 0.01, 0.003], mat({ color: '#444' }));
      spoke.position.z = s * (car.wheelWidth / 2 + 0.002);
      spin.add(spoke);
    }
    hub.add(spin);
    g.add(hub);
    wheels.push(spin);
  });
  shadow(g);
  g.userData.wheels = wheels;
  // onboard camera (OV2640 on the cab), looking along +x
  const vcam = new THREE.PerspectiveCamera(car.camera.vfovDeg, 4 / 3, 0.03, 30);
  vcam.rotation.order = 'YXZ';
  vcam.rotation.set(car.camera.pitchDeg * Math.PI / 180, -Math.PI / 2, 0);
  vcam.position.set(car.camera.forward + 0.004, car.camera.height, 0);
  g.add(vcam);
  g.userData.camera = vcam;
  return g;
}

// no models: boxes in place of the assets (o.box = [w, h, d], added by tools/map), plain colours
function plainVisual(o, obj) {
  const add = (g, color) => { const m = new THREE.Mesh(g, mat({ color })); m.castShadow = m.receiveShadow = true; obj.add(m); };
  if (o.box) add(new THREE.BoxGeometry(...o.box).translate(0, o.box[1] / 2, 0), o.color || '#a8a29a');
  const by = {};
  for (const p of o.parts || []) if (p[6] !== 'none') (by[p[6][0] === '#' ? p[6].split('|')[0] : '#a59c8f'] ||= []).push(p);
  for (const [c, b] of Object.entries(by)) add(boxesGeometry(b), c);
}

// ------------------------------------------------------------------- world
export class World3D {
  // quality: 'high' for people, 'lite' for the CPU-rendered onboard camera (real3d.js)
  constructor({ shadows = true, quality = 'high' } = {}) {
    this.quality = quality;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#cfd8e3');
    this.shadows = shadows;
    this.objects = new Map();
    this.visuals = new Map();
    this.root = new THREE.Group();
    this.scene.add(this.root);
    const hemi = new THREE.HemisphereLight('#ffffff', '#8a7560', 1.2);
    this.scene.add(hemi);
    this.hemi = hemi;
    const sun = new THREE.DirectionalLight('#fff6e8', 1.6);
    sun.position.set(-2, 5, 2.5);
    if (shadows) {
      sun.castShadow = true;
      sun.shadow.mapSize.set(2048, 2048);
      const c = sun.shadow.camera;
      c.left = -5; c.right = 5; c.top = 5; c.bottom = -5; c.near = 0.5; c.far = 15;
      sun.shadow.bias = -0.0005;
    }
    this.scene.add(sun);
    this.sun = sun;
    this.car = null;
  }

  load(sceneDef, carDef) {
    this.scene.remove(this.root);
    this.root.traverse(o => { if (o.geometry) o.geometry.dispose(); });
    const root = this.root = new THREE.Group();
    this.scene.add(root);
    this.objects.clear();
    this.visuals.clear();
    this.def = sceneDef;
    this.real = null; this.grass = null; this.occluders = null;
    this.applyAppearance(sceneDef.appearance);
    const { w, d } = sceneDef.room, terrain = sceneDef.terrain;
    this.follow = !!terrain || Math.max(w, d) > 10; // the shadow box travels with the car
    if (this.shadows) {
      const c = this.sun.shadow.camera, half = this.follow ? 6 : Math.max(5, Math.max(w, d) * 0.72);
      c.left = c.bottom = -half; c.right = c.top = half; c.far = 22; c.updateProjectionMatrix();
    }
    this.sun.target.position.set(0, 0, 0); this.sun.target.updateMatrixWorld();
    this.scene.fog = null;
    const f = sceneDef.fog || (terrain && { color: '#c3d4e6', near: 14, far: 42 });
    if (f) this.scene.fog = new THREE.Fog(f.color, f.near, f.far);
    const simple = new THREE.Group(); root.add(simple); // replaced when the scene is dressed
    if (terrain) simple.add(buildTerrain(terrain, sceneDef.appearance?.floorTint));
    else {
      const grid = sceneDef.floor?.visual === 'grid', flat = sceneDef.floor?.visual === 'real';
      const tex = (grid ? gridFloorTex() : woodFloorTex()).clone();
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
      tex.repeat.set(grid ? w : w / 1.6, grid ? d : d / 1.6);
      tex.needsUpdate = true;
      const floor = new THREE.Mesh(new THREE.PlaneGeometry(w + 0.4, d + 0.4).rotateX(-Math.PI / 2), flat ? mat({ color: { asphalt: '#77797c', concrete: '#a8a8a4', tile: '#d8d3c8', carpet: '#a9a69e' }[sceneDef.floor.mat] || '#c9b08a' }) : mat({ map: tex, roughness: 0.6, color: sceneDef.appearance?.floorTint || '#ffffff' }));
      floor.receiveShadow = true;
      simple.add(floor);
    }
    for (const o of sceneDef.objects) {
      const v = buildObject(o);
      root.add(v);
      this.visuals.set(o.id, { def: o, obj: v });
      if (o.mass > 0) this.objects.set(o.id, v);
    }
    root.updateMatrixWorld(true);
    if (carDef) this.setCar(carDef);
    this.ready = this.finish(sceneDef, root, simple);
  }

  // models, surfaces, light: loaded after the simple shapes stand
  async finish(def, root, simple) {
    const outdoor = def.objects.some(o => o.asset && !o.asset.startsWith('real/')) ? await loadAssetLibrary() : null;
    let real = null;
    const group = new THREE.Group();
    const lib = await loadReal().catch(() => null);
    if (this.root !== root) return; // another scene was loaded meanwhile
    if (lib) {
      try { real = await dress(this, def, group); } catch (e) { console.error('realistic scene: ' + (e.stack || e)); }
      if (this.root !== root) return;
    }
    // Sculta assets without a stand-in (birds, signs, bridge, ramp, fence), or all of them
    const batched = [];
    for (const { def: o, obj } of this.visuals.values()) {
      if (!o.asset || o.asset.startsWith('real/') || (real && realOf(lib, o))) continue;
      if (!o.label && !(o.mass > 0) && !real) { batched.push(o); continue; }
      const built = buildAssetObject(outdoor, o), wood = real && /^(bridge|ramp|fence|sign_post)$/.test(o.asset);
      for (const c of [...built.children]) {
        if (wood) { c.geometry = metreUV(c.geometry); c.material = real.wood; }
        obj.add(c);
      }
    }
    if (batched.length) root.add(buildInstanced(outdoor, batched));
    if (!real) { for (const { def: o, obj } of this.visuals.values()) if (o.shape === 'mesh') plainVisual(o, obj); return; }
    if (def.terrain) {
      const ground = buildTerrain(def.terrain, '#ffffff', await terrainMaterial(lib, def.appearance?.floorTint));
      this.grass = grassTufts(def.terrain, (x, z) => heightAt(def.terrain, x, z), (x, z) => codeAt(def.terrain, x, z), this.quality === 'lite');
      if (this.root !== root) return;
      group.add(ground, this.grass);
    }
    root.remove(simple); root.add(group);
    this.real = real;
    real.overhead.visible = this.overhead !== false;
    this.applyAppearance(def.appearance);
    this.placeGrass(); this.sun.shadow.needsUpdate = true;
  }

  // call before drawing with `camera` (lite: only what it sees is handed to the renderer)
  beforeRender(camera) {
    if (!this.real?.culled.length) return;
    const sh = this.sun.shadow;
    cull(this.real.culled, camera, this.shadows && (sh.autoUpdate || sh.needsUpdate) ? this.car?.position : null);
  }

  // ceilings and the upper part of the walls: hidden when the view is from above
  setOverhead(on) {
    this.overhead = on;
    if (!this.real || this.real.overhead.visible === on) return;
    this.real.overhead.visible = on;
    // looking down, a panorama would show the ground of the place it was taken
    if (this.real.bg) this.scene.background = on ? this.real.bg : new THREE.Color('#cfd8e3');
  }

  // grass is drawn near the car only (or near `from`)
  placeGrass(from) {
    if (!this.grass || !(from || this.car)) return;
    const p = from || this.car.position, R = this.grass.userData.reach;
    for (const m of this.grass.children) m.visible = Math.hypot(m.userData.at[0] - p.x, m.userData.at[1] - p.z) < R + 5;
  }

  // domain randomization (hub/lib/randomize.js): light, background; floor tint + object colours
  // come with the scene definition
  applyAppearance(a) {
    a = a || {};
    this.appearance = a;
    this.hemi.intensity = a.hemi ?? 1.2;
    this.hemi.color.set(a.hemiSky || '#ffffff');
    this.hemi.groundColor.set(a.hemiGround || '#8a7560');
    this.sun.intensity = a.sun ?? 1.6;
    this.sun.color.set(a.sunColor || '#fff6e8');
    const sp = a.sunPos || [-2, 5, 2.5];
    this.sun.position.set(sp[0], sp[1], sp[2]);
    // outdoors the sky stays a sky (a randomized room background would be a wall colour)
    this.scene.background = new THREE.Color(this.def?.sky || a.background || '#cfd8e3');
    this.scene.environment = null;
    if (this.probe) { this.scene.remove(this.probe); this.probe = null; }
    if (!this.real) return;
    // dressed scene: most of the light comes from the environment picture, the sun adds direction
    const open = !this.def.interior, hemi = this.hemi.intensity / 1.2;
    const env = hemi * (this.def.light?.env ?? (open ? 0.75 : 0.8));
    this.probe = this.real.probe;
    if (this.probe) { this.probe.intensity = env; this.scene.add(this.probe); } else { this.scene.environment = this.real.hdr; this.scene.environmentIntensity = env; }
    this.hemi.intensity = hemi * (this.def.light?.hemi ?? (open ? 0.35 : 0.75));
    this.sun.intensity *= this.def.light?.sun ?? (open ? 1.6 : 0.8);
    if (this.real.bg) { this.real.bg.mapping = THREE.EquirectangularReflectionMapping; this.scene.background = this.real.overhead.visible ? this.real.bg : new THREE.Color('#cfd8e3'); }
  }

  setCar(carDef) {
    if (this.car) this.scene.remove(this.car);
    this.carDef = carDef;
    this.car = buildCar(carDef);
    this.scene.add(this.car);
    this.camera = this.car.userData.camera;
    this.camera.far = this.def?.fog ? this.def.fog.far + 3 : this.def?.interior?.far || 30;
    this.camera.updateProjectionMatrix();
  }

  applyPose(msg) {
    if (this.car && msg.car) {
      this.car.position.set(msg.car.p[0], msg.car.p[1], msg.car.p[2]);
      this.car.quaternion.set(msg.car.q[0], msg.car.q[1], msg.car.q[2], msg.car.q[3]);
      const wa = msg.car.wa || [];
      this.car.userData.wheels.forEach((w, i) => { w.rotation.z = -(wa[i] || 0); });
      if (this.follow) {
        // the shadow box travels with the car, in steps of 0.5 m (its edges stay out of sight)
        const p = msg.car.p.map(v => Math.round(v * 2) / 2), sp = this.appearance?.sunPos || [-2, 5, 2.5];
        this.sun.position.set(p[0] + sp[0], p[1] + sp[1], p[2] + sp[2]);
        this.sun.target.position.set(p[0], p[1], p[2]);
        this.sun.target.updateMatrixWorld();
      }
      this.placeGrass();
    }
    if (msg.o) {
      for (const [id, p] of Object.entries(msg.o)) {
        const v = this.objects.get(id);
        if (!v) continue;
        v.position.set(p.pos[0], p.pos[1], p.pos[2]);
        v.quaternion.set(p.quat[0], p.quat[1], p.quat[2], p.quat[3]);
      }
    }
    if (this.quality === 'lite' && this.shadows) {
      // the shadow map costs as much as the picture: redrawn at ~5 Hz, and only while things move
      const sh = this.sun.shadow, now = performance.now(), key = JSON.stringify([msg.car?.p.map(v => v.toFixed(2)), msg.car?.q.map(v => v.toFixed(2)), msg.o && Object.values(msg.o).map(o => o.pos.map(v => v.toFixed(2)))]);
      sh.autoUpdate = false;
      if (key !== this.shadowKey && now - (this.shadowT || 0) > 180) { this.shadowKey = key; this.shadowT = now; sh.needsUpdate = true; }
    }
  }
}

// Ground truth: labelled scene objects whose bounding box is (at least partly)
// inside the onboard camera frustum, with `visible`: the fraction of 5 rays from the camera
// (to the centre and 4 inner points of the box) that reach the object before anything else.
// Used to score the onboard detector, not to drive the car.
const _box = new THREE.Box3(), _v = new THREE.Vector3(), _cp = new THREE.Vector3();
const _ray = new THREE.Raycaster();
// what can hide an object: simple boxes for the models (their thousands of triangles would make a
// ray cost milliseconds), the drawn meshes for everything else, and the terrain
const _pm = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
function occluders(world) {
  const e = world.real?.entries;
  if (!world.occluders || world.occluders.real !== world.real) {
    const list = [];
    for (const [id, { def, obj }] of world.visuals) {
      const en = e?.get(id);
      if (def.ground) continue;
      if (!en) { obj.traverse(m => { if (m.isMesh) list.push({ id, mesh: m }); }); continue; }
      if (!en.proxy.length) continue;
      const m = new THREE.Mesh(boxesGeometry(en.proxy), _pm);
      m.matrixAutoUpdate = false; m.matrixWorldAutoUpdate = false;
      list.push({ id, mesh: m, obj, local: en.matrix });
    }
    world.root.traverse(m => { if (m.userData.terrain) list.push({ id: 'ground', mesh: m }); });
    world.occluders = Object.assign(list, { real: world.real });
    for (const o of list) if (o.obj) { o.obj.updateMatrixWorld(true); o.mesh.matrixWorld.multiplyMatrices(o.obj.matrixWorld, o.local); }
  }
  for (const o of world.occluders) if (o.obj && world.objects.has(o.id)) { o.obj.updateMatrixWorld(true); o.mesh.matrixWorld.multiplyMatrices(o.obj.matrixWorld, o.local); }
  return world.occluders;
}
function firstHit(world, from, dir, far) {
  _ray.set(from, dir); _ray.far = far;
  let best = null;
  for (const o of occluders(world)) {
    const h = _ray.intersectObject(o.mesh, false)[0];
    if (h && (!best || h.distance < best.distance)) best = { id: o.id, distance: h.distance };
  }
  return best;
}
// how far a camera behind the car can be moved from `from` towards `to` before something is in between
export function clearDistance(world, from, to) {
  const d = to.clone().sub(from), len = d.length(), h = firstHit(world, from, d.normalize(), len + 0.1);
  return h && h.id !== 'ground' ? Math.max(0.15, h.distance - 0.12) : len;
}
function visibleFraction(world, id, box) {
  const c = box.getCenter(new THREE.Vector3()), sz = box.getSize(new THREE.Vector3()).multiplyScalar(0.3);
  const pts = [c, c.clone().add(new THREE.Vector3(sz.x, sz.y, 0)), c.clone().add(new THREE.Vector3(-sz.x, sz.y, 0)),
    c.clone().add(new THREE.Vector3(0, -sz.y, sz.z)), c.clone().add(new THREE.Vector3(0, -sz.y, -sz.z))];
  const group = world.visuals.get(id).def.group; // a table is its top and its legs
  let vis = 0;
  for (const pt of pts) {
    const dir = pt.clone().sub(_cp), len = dir.length(), hit = firstHit(world, _cp, dir.normalize(), len + 0.5);
    if (hit && (hit.id === id || (group && world.visuals.get(hit.id)?.def.group === group))) vis++;
  }
  return vis / pts.length;
}
// silhouette points of a model in world coordinates (real3d.js), or null
function modelPoints(world, v) {
  const e = world.real?.entries.get(v.def.id); if (!e?.points) return null;
  v.obj.updateMatrixWorld(true);
  const M = v.obj.matrixWorld.clone().multiply(e.matrix);
  return e.points.map(p => new THREE.Vector3(...p).applyMatrix4(M));
}
// tight screen box of an object: project every mesh vertex in front of the camera
const _m = new THREE.Vector3(), _l = new THREE.Vector3();
function tightBox(world, cam, vs, w, h) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const add = () => {
    _l.copy(_m); cam.worldToLocal(_l);
    if (_l.z > -cam.near) return; // behind the camera
    _m.project(cam);
    x0 = Math.min(x0, _m.x); x1 = Math.max(x1, _m.x); y0 = Math.min(y0, _m.y); y1 = Math.max(y1, _m.y);
  };
  for (const v of vs) {
    const pts = modelPoints(world, v);
    if (pts) { for (const p of pts) { _m.copy(p); add(); } continue; }
    v.obj.updateMatrixWorld(true);
    v.obj.traverse((m) => {
      if (!m.isMesh || !m.visible || !m.geometry || !m.geometry.attributes.position) return;
      const pos = m.geometry.attributes.position;
      for (let i = 0; i < pos.count; i++) { _m.fromBufferAttribute(pos, i).applyMatrix4(m.matrixWorld); add(); }
    });
  }
  if (x1 < -1 || x0 > 1 || y1 < -1 || y0 > 1 || !isFinite(x0)) return null;
  const px = (v) => Math.round((Math.max(-1, Math.min(1, v)) + 1) / 2 * w);
  const py = (v) => Math.round((1 - Math.max(-1, Math.min(1, v))) / 2 * h);
  const b = [px(x0), py(y1), px(x1) - px(x0), py(y0) - py(y1)];
  return b[2] > 0 && b[3] > 0 ? b : null;
}

export function objectsInView(world, w, h) {
  const cam = world.camera;
  if (!cam) return [];
  cam.updateMatrixWorld();
  cam.getWorldPosition(_cp);
  const out = [];
  const far = world.def?.fog ? world.def.fog.far : Infinity;
  for (const [id, { def, obj }] of world.visuals) {
    if (!def.label) continue;
    if (far < Infinity && Math.hypot(def.pos[0] - _cp.x, def.pos[2] - _cp.z) > far + 2 && !(def.mass > 0)) continue;
    const pts = modelPoints(world, { def, obj });
    if (pts) _box.setFromPoints(pts); else _box.setFromObject(obj);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, front = 0;
    for (let i = 0; i < 8; i++) {
      _v.set(i & 1 ? _box.max.x : _box.min.x, i & 2 ? _box.max.y : _box.min.y, i & 4 ? _box.max.z : _box.min.z);
      _v.project(cam);
      if (_v.z > 1 || _v.z < -1) continue;
      front++;
      x0 = Math.min(x0, _v.x); x1 = Math.max(x1, _v.x); y0 = Math.min(y0, _v.y); y1 = Math.max(y1, _v.y);
    }
    if (!front || x1 < -1 || x0 > 1 || y1 < -1 || y0 > 1) continue;
    const c = _box.getCenter(new THREE.Vector3());
    const local = cam.worldToLocal(c.clone());
    const px = (v) => Math.round((Math.max(-1, Math.min(1, v)) + 1) / 2 * w);
    const py = (v) => Math.round((1 - Math.max(-1, Math.min(1, v))) / 2 * h);
    out.push({
      id, label: def.label,
      distance: +Math.hypot(c.x - _cp.x, c.z - _cp.z).toFixed(3),
      bearingDeg: +(Math.atan2(-local.x, -local.z) * 180 / Math.PI).toFixed(1), // + = left of image centre
      bbox: [px(x0), py(y1), px(x1) - px(x0), py(y0) - py(y1)],      // projected 3-D box (loose)
      // silhouette extent; parts of the same piece of furniture (table top + legs) count as one
      bboxTight: tightBox(world, cam, def.group ? [...world.visuals.values()].filter(v => v.def.group === def.group) : [{ def, obj }], w, h),
      visible: visibleFraction(world, id, _box.clone()),
    });
  }
  return out.sort((a, b) => a.distance - b.distance);
}

export { THREE };
