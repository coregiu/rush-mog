'use strict';
// Domain randomization: draw a plausible "other car / other room / other light" from a seed.
//
//   physics     drivetrain and floor: traction, rolling resistance, battery voltage, H-bridge
//               drop, motor-to-motor spread, gearbox friction, motor strength, mass
//   network     Wi-Fi latency / jitter between the clients and the ESP32
//   appearance  light colour / intensity / direction, exposure, sensor noise, floor + wall tint,
//               object colours (what the camera sees)
//   layout      where the movable things and the small furniture stand
//
// Everything is deterministic for a seed, so a failing run can be reproduced exactly.
const { DEFAULT_CAR } = require('./car_model');

function rng(seed) {
  let s = (seed >>> 0) || 1;
  const next = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  return { next, u: (a, b) => a + (b - a) * next(), pick: (arr) => arr[Math.floor(next() * arr.length)] };
}

// ranges at strength 1; strength scales the distance from the nominal value
const PHYS = {
  mu: [0.55, 0.38, 0.8],
  rollerResistance: [0.04, 0.02, 0.08],
  supplyVoltage: [12.0, 10.2, 12.6],      // 3S Li-ion from flat to full
  l298nDrop: [2.0, 1.5, 2.8],
  motorSpread: [0.03, 0.0, 0.08],
  frictionScale: [1, 0.6, 1.8],           // gearbox friction
  strengthScale: [1, 0.85, 1.12],         // stall torque + no-load speed (motor batch, gearing wear)
  massScale: [1, 0.9, 1.2],               // extra load (arm, bigger battery)
};

function randomPhysics(seed, strength = 1) {
  const r = rng(seed * 7919 + 1);
  const out = {};
  for (const [k, [nom, lo, hi]] of Object.entries(PHYS)) {
    const v = r.u(lo, hi);
    out[k] = +(nom + (v - nom) * strength).toFixed(4);
  }
  out.motorSeed = Math.floor(r.next() * 1e6);
  return out;
}

// apply to a World (hub/lib/world.js); returns the effective car parameters
function applyPhysics(world, p) {
  const base = DEFAULT_CAR;
  const car = world.car;
  car.mu = p.mu ?? base.mu;
  car.rollerResistance = p.rollerResistance ?? base.rollerResistance;
  car.supplyVoltage = p.supplyVoltage ?? base.supplyVoltage;
  car.l298nDrop = p.l298nDrop ?? base.l298nDrop;
  car.motor.frictionTorque = base.motor.frictionTorque * (p.frictionScale ?? 1);
  car.motor.stallTorque = base.motor.stallTorque * (p.strengthScale ?? 1);
  car.motor.noLoadRpm = base.motor.noLoadRpm * Math.sqrt(p.strengthScale ?? 1);
  car.mass = base.mass * (p.massScale ?? 1);
  world.noise.motorSpread = p.motorSpread ?? 0.03;
  world.noise.seed = p.motorSeed ?? 7;
  world.applyNoise();
  return { mu: car.mu, rollerResistance: car.rollerResistance, supplyVoltage: car.supplyVoltage, l298nDrop: car.l298nDrop,
    frictionTorque: car.motor.frictionTorque, stallTorque: car.motor.stallTorque, noLoadRpm: car.motor.noLoadRpm, mass: car.mass,
    motorGain: car.motorGain.map(g => +g.toFixed(4)) };
}

function randomNetwork(seed, strength = 1) {
  const r = rng(seed * 104729 + 3);
  return { latencyMs: Math.round(r.u(1, 25) * strength), jitterMs: Math.round(r.u(0, 20) * strength), lossProb: +(r.u(0, 0.02) * strength).toFixed(3) };
}

const hsl = (h, s, l) => `hsl(${Math.round(h)}, ${Math.round(s)}%, ${Math.round(l)}%)`;
function randomAppearance(seed, strength = 1) {
  const r = rng(seed * 15485863 + 5);
  const warm = r.u(-1, 1); // -1 cool daylight .. +1 warm lamp
  const k = strength;
  return {
    hemi: +(1.2 * (1 + k * r.u(-0.55, 0.35))).toFixed(3),
    hemiSky: hsl(30 + 180 * (warm < 0 ? 0.6 : 0), 40 * Math.abs(warm) * k, 92),
    hemiGround: hsl(r.u(20, 45), r.u(10, 35), r.u(30, 50)),
    sun: +(1.6 * (1 + k * r.u(-0.7, 0.4))).toFixed(3),
    sunColor: hsl(warm > 0 ? 35 : 210, 55 * Math.abs(warm) * k, 90),
    sunPos: [r.u(-4, 4), r.u(2.5, 6), r.u(-4, 4)].map(v => +v.toFixed(2)),
    exposure: +(1 + k * r.u(-0.35, 0.3)).toFixed(3),
    noise: +(k * r.u(0, 0.06)).toFixed(3),          // sensor noise (std of 0..1 pixel value)
    floorTint: hsl(r.u(15, 45), r.u(0, 40) * k, r.u(65, 100)),
    wallColor: hsl(r.u(0, 360), r.u(0, 30) * k, r.u(72, 94)),
    background: hsl(r.u(190, 230), r.u(5, 30), r.u(70, 90)),
    colorJitter: +(0.5 * k).toFixed(2),
    seed,
  };
}

// colour jitter for an object colour (#rrggbb): hue +-, saturation / lightness scale
function jitterColor(hex, r, amount) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m || !amount) return hex;
  const n = parseInt(m[1], 16);
  let R = (n >> 16 & 255) / 255, G = (n >> 8 & 255) / 255, B = (n & 255) / 255;
  const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
  let h = 0, s = 0; const l = (mx + mn) / 2;
  if (mx !== mn) {
    const d = mx - mn;
    s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    h = mx === R ? (G - B) / d + (G < B ? 6 : 0) : mx === G ? (B - R) / d + 2 : (R - G) / d + 4;
    h *= 60;
  }
  h = (h + r.u(-40, 40) * amount + 360) % 360;
  s = Math.min(1, Math.max(0, s * (1 + r.u(-0.5, 0.5) * amount)));
  const l2 = Math.min(0.95, Math.max(0.05, l * (1 + r.u(-0.35, 0.35) * amount)));
  return hsl(h, s * 100, l2 * 100);
}

// objects that may be moved: everything dynamic plus small furniture.  Walls, table, sofa and TV
// stay (they define the room), but get a small shift.
const MOVABLE = (o) => o.label && !o.group && (o.mass > 0 || /plant|dog|teddy/.test(o.visual || ''));
function footprint(o) {
  if (o.shape === 'sphere') return o.size[0];
  if (o.shape === 'cylinder') return o.size[0];
  return Math.hypot(o.size[0], o.size[2]) / 2;
}

function randomLayout(scene, seed, { strength = 1, keepClear = [] } = {}) {
  // a generated scene (outdoor park): a new layout is the generator with another seed
  if (scene.generator && scene.generator.name === 'outdoor') {
    const g = require('./outdoor').generate({ ...scene.generator, seed: 1000 + seed, density: scene.generator.density });
    return { ...g, name: scene.name, appearance: scene.appearance };
  }
  const r = rng(seed * 32452843 + 7);
  const s = JSON.parse(JSON.stringify(scene));
  if (scene.realistic) return scatter(s, r, strength, keepClear);
  const { w, d } = s.room;
  const placed = []; // circles {x, z, r} already occupied
  const ok = (x, z, rad) => Math.abs(x) < w / 2 - rad - 0.05 && Math.abs(z) < d / 2 - rad - 0.05 &&
    placed.every(c => Math.hypot(c.x - x, c.z - z) > c.r + rad + 0.06) && keepClear.every(c => Math.hypot(c.x - x, c.z - z) > c.r + rad);
  // fixed furniture keeps its place (with a small shift for non-walls); table parts move together
  const groupShift = {};
  for (const o of s.objects) {
    if (MOVABLE(o)) continue;
    if (o.visual !== 'wall') {
      const key = o.group || o.id;
      const sh = groupShift[key] || (groupShift[key] = [r.u(-0.15, 0.15) * strength, r.u(-0.15, 0.15) * strength]);
      const nx = o.pos[0] + sh[0], nz = o.pos[2] + sh[1];
      const half = [o.size[0] / 2, o.size[2] / 2];
      if (Math.abs(nx) + half[0] < w / 2 && Math.abs(nz) + half[1] < d / 2) {
        // what stands on it goes along
        for (const e of s.decor || []) if (e.kind === 'model' && !e.moved && e.pos[1] > 0.1 && Math.abs(e.pos[0] - o.pos[0]) < half[0] && Math.abs(e.pos[2] - o.pos[2]) < half[1]) { e.pos[0] += nx - o.pos[0]; e.pos[2] += nz - o.pos[2]; e.moved = true; }
        o.pos[0] = +nx.toFixed(3); o.pos[2] = +nz.toFixed(3); }
      // the table top is high enough to drive under, but keep things off its legs
      placed.push({ x: o.pos[0], z: o.pos[2], r: o.group ? 0.05 : footprint(o) });
    }
  }
  if (groupShift.table) placed.push({ x: s.objects.find(o => o.id === 'table_top').pos[0], z: s.objects.find(o => o.id === 'table_top').pos[2], r: 0.6 });
  for (const o of s.objects) {
    if (!MOVABLE(o)) continue;
    const rad = footprint(o);
    for (let i = 0; i < 200; i++) {
      const x = r.u(-w / 2, w / 2), z = r.u(-d / 2, d / 2);
      if (!ok(x, z, rad)) continue;
      o.pos[0] = +x.toFixed(3); o.pos[2] = +z.toFixed(3);
      o.yaw = +(r.u(-Math.PI, Math.PI)).toFixed(3);
      break;
    }
    placed.push({ x: o.pos[0], z: o.pos[2], r: rad });
  }
  return s;
}

// realistic maps: the furniture makes the rooms and stays; what can be pushed lands somewhere else
// near its place, on the same floor level and not inside anything
function scatter(s, r, strength, keepClear) {
  const { solids, hit } = require('./layout');
  const level = (x, z) => Math.max(0, ...(s.slabs || []).filter(b => Math.abs(x - b.x) < b.w / 2 && Math.abs(z - b.z) < b.d / 2).map(b => b.h));
  const all = s.objects.map(o => solids(o));
  s.objects.forEach((o, i) => {
    if (!(o.mass > 0) || Math.abs((o.pos[1] - (o.shape === 'mesh' ? 0 : o.shape === 'sphere' ? o.size[0] : o.size[1] / 2)) - level(o.pos[0], o.pos[2])) > 0.05) return; // fixed, or on a shelf
    const from = [...o.pos], yaw = o.yaw || 0, h = level(from[0], from[2]);
    for (let n = 0; n < 60; n++) {
      const a = r.u(-Math.PI, Math.PI), d = r.u(0.2, 2) * strength;
      o.pos = [+(from[0] + d * Math.cos(a)).toFixed(3), from[1], +(from[2] + d * Math.sin(a)).toFixed(3)];
      o.yaw = +(yaw + r.u(-Math.PI, Math.PI) * strength).toFixed(3);
      const q = solids(o), c = q.flat();
      const ok = c.every(([x, z]) => Math.abs(x) < s.room.w / 2 - 0.05 && Math.abs(z) < s.room.d / 2 - 0.05 && level(x, z) === h && keepClear.every(k => Math.hypot(k.x - x, k.z - z) > k.r)) &&
        all.every((w, j) => j === i || w.every(p => Math.abs(p[0][0] - o.pos[0]) > 12 || Math.abs(p[0][1] - o.pos[2]) > 12 || q.every(e => !hit(p, e))));
      if (ok) { all[i] = q; return; }
    }
    o.pos = from; o.yaw = yaw;
  });
  return s;
}

function recolor(scene, appearance) {
  const r = rng((appearance.seed || 1) * 49979687 + 11);
  for (const o of scene.objects) {
    if (o.visual === 'wall') o.color = appearance.wallColor;
    else if (o.color) o.color = jitterColor(o.color, r, appearance.colorJitter);
  }
  scene.appearance = appearance;
  return scene;
}

module.exports = { rng, randomPhysics, applyPhysics, randomNetwork, randomAppearance, randomLayout, recolor, PHYS };
