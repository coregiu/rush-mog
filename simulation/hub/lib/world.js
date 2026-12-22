'use strict';
// Physics world: Rapier rigid bodies for the room / objects / car chassis, the
// drivetrain model (car_model.js) for wheels and traction.  1 kHz fixed step.
const RAPIER = require('@dimforge/rapier3d-compat');
const CM = require('./car_model');
const OUT = require('./outdoor');
const { boxesMesh, wedgeMesh } = require('./realassets');

const DT = 0.001;

function quatYaw(yaw) {
  // rotation about +y; three.js convention (positive yaw turns +x towards -z)
  return { x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) };
}
function rotate(q, v) {
  const [x, y, z] = v;
  const ix = q.w * x + q.y * z - q.z * y;
  const iy = q.w * y + q.z * x - q.x * z;
  const iz = q.w * z + q.x * y - q.y * x;
  const iw = -q.x * x - q.y * y - q.z * z;
  return [
    ix * q.w + iw * -q.x + iy * -q.z - iz * -q.y,
    iy * q.w + iw * -q.y + iz * -q.x - ix * -q.z,
    iz * q.w + iw * -q.z + ix * -q.y - iy * -q.x,
  ];
}
function conj(q) { return { x: -q.x, y: -q.y, z: -q.z, w: q.w }; }
function yawOf(q) {
  // heading of the car's +x axis projected on the floor, CCW from +x seen from above (+y)
  const f = rotate(q, [1, 0, 0]);
  return Math.atan2(-f[2], f[0]);
}
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }

// collision groups on terrain: (membership << 16) | filter.  Fixed things (ground, rocks, trees) only
// collide with moving ones: hundreds of rocks and trunks sunk into the height field would otherwise
// be tested against it every step for nothing.
const G_FIXED = 1, G_MOVING = 2;
const GROUPS_FIXED = (G_FIXED << 16) | G_MOVING;
const GROUPS_MOVING = (G_MOVING << 16) | (G_FIXED | G_MOVING);

// wheels on a wooden prop (bridge, ramp) rather than the terrain
const WOOD = { name: 'wood', grip: 1.0, roll: 0.015, roller: 0.0 };
// floor coverings of the realistic scenes (scene.floor.mat, scene.zones[].mat), relative to the
// laminate-like floor the wheel model is tuned for; estimates, not measured with the real car
const FLOORS = {
  laminate: { name: 'laminate', grip: 1.0, roll: 0, roller: 0 },
  tile: { name: 'tile', grip: 0.9, roll: 0, roller: 0 },
  carpet: { name: 'carpet', grip: 1.15, roll: 0.045, roller: 0.05 },
  concrete: { name: 'concrete', grip: 1.1, roll: 0.01, roller: 0.01 },
  asphalt: { name: 'asphalt', grip: 1.15, roll: 0.02, roller: 0.02 },
  pavement: { name: 'pavement', grip: 1.05, roll: 0.02, roller: 0.01 },
};
const inRect = (r, x, z) => { // {x, z, w, d, yaw}
  const c = Math.cos(r.yaw || 0), s = Math.sin(r.yaw || 0), dx = x - r.x, dz = z - r.z;
  return [dx * c - dz * s, dx * s + dz * c].every((v, k) => Math.abs(v) <= (k ? r.d : r.w) / 2);
};

let rapierReady = null;
function initRapier() {
  if (!rapierReady) {
    // keep a handle on Rapier's WASM memory so its size can be reported (leak checks)
    const inst = WebAssembly.instantiate;
    WebAssembly.instantiate = async (...a) => {
      const r = await inst.apply(WebAssembly, a);
      const ex = (r.instance || r).exports;
      if (ex && ex.memory instanceof WebAssembly.Memory) wasmMemory = ex.memory;
      return r;
    };
    rapierReady = RAPIER.init().finally(() => { WebAssembly.instantiate = inst; });
  }
  return rapierReady;
}
let wasmMemory = null;
function wasmMB() { return wasmMemory ? Math.round(wasmMemory.buffer.byteLength / 1e6) : null; }

class World {
  constructor(opts = {}) {
    this.car = JSON.parse(JSON.stringify(CM.DEFAULT_CAR));
    this.noise = { motorSpread: 0.03, seed: 7 };
    this.battery = null;     // {voc, rInt}: battery under load (fault injection); null = ideal car.supplyVoltage
    this.io = { inBits: 0, dutyLeft: 0, dutyRight: 0, led: 1, pwmHz: 0, t: 0 };
    this.time = 0;           // simulated seconds since scene load
    this.paused = false;
    this.stepCost = 0;       // EMA of ms per step
    this.listeners = [];
    this.collisionLog = [];
    this.applyNoise();
    if (opts.scene) this.load(opts.scene);
  }

  applyNoise() {
    // deterministic per-motor gain spread (real JGB37 motors differ by a few %)
    let s = this.noise.seed >>> 0;
    const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
    this.car.motorGain = [0, 1, 2, 3].map(() => 1 + (rnd() * 2 - 1) * this.noise.motorSpread);
  }

  load(scene) {
    if (this.world) this.world.free();
    if (this.events) this.events.free();
    this.scene = scene;
    const W = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    W.timestep = DT;
    W.integrationParameters.numSolverIterations = 6;
    this.world = W;
    this.events = new RAPIER.EventQueue(true);
    this.bodies = new Map();       // id -> rigid body (dynamic objects)
    this.colliderOwner = new Map(); // collider handle -> object id
    const { w, d } = scene.room;
    this.terrain = scene.terrain || null;
    // fixed asset / parts objects share one triangle mesh; fixed things then only meet moving ones
    this.grouped = !!this.terrain || scene.objects.some(o => o.shape === 'mesh');
    this.rough = !!this.terrain || !!scene.rough; // not only a flat floor: ramps, kerbs, thresholds
    let floor;
    if (this.terrain) {
      // natural ground (lib/outdoor.js): height field, same samples the renderers draw
      const t = this.terrain;
      floor = W.createCollider(RAPIER.ColliderDesc.heightfield(t.n, t.n, new Float32Array(t.heights), { x: t.size, y: 1, z: t.size })
        .setFriction(scene.floor.friction ?? 0.55).setCollisionGroups(GROUPS_FIXED));
      this.floorHalf = [0, 0]; // no flat-floor shortcut: every wheel casts its ray
    } else {
      this.floorHalf = [w / 2 + 2, d / 2 + 2];
      floor = W.createCollider(RAPIER.ColliderDesc.cuboid(w / 2 + 2, 0.05, d / 2 + 2)
        .setTranslation(0, -0.05, 0).setFriction(scene.floor.friction ?? 0.55));
      if (this.grouped) floor.setCollisionGroups(GROUPS_FIXED);
    }
    this.floorHandle = floor.handle;
    this.colliderOwner.set(floor.handle, 'floor');
    this.scenery = null;
    if (this.grouped) { this.scenery = { v: [], i: [], objects: [] }; this.raised = { v: [], i: [] }; }
    for (const o of scene.objects) this.addObject(o);
    // every fixed asset in one triangle mesh: Rapier costs ~2.5 us per collider per step even when
    // nothing touches it, ~350 rocks and trunks as separate colliders would eat 1 ms
    for (const [m, owner] of this.scenery ? [[this.scenery, 'scenery'], [this.raised, 'floor']] : []) {
      if (!m.i.length) continue;
      const c = W.createCollider(RAPIER.ColliderDesc.trimesh(new Float32Array(m.v), new Uint32Array(m.i))
        .setFriction(0.6).setRestitution(0.05).setCollisionGroups(GROUPS_FIXED));
      this.colliderOwner.set(c.handle, owner);
      m.v = m.i = null;
    }
    this.buildCar();
    this.time = 0;
    this.collisionLog = [];
    this.contacts = new Set();
  }

  addObject(o) {
    const W = this.world;
    const q = quatYaw(o.yaw || 0);
    if (o.shape === 'mesh' && !(o.mass > 0) && this.scenery) { this.addScenery(o); return; }
    const bd = (o.mass > 0 ? RAPIER.RigidBodyDesc.dynamic() : RAPIER.RigidBodyDesc.fixed())
      .setTranslation(o.pos[0], o.pos[1], o.pos[2]).setRotation(q);
    // (on grass a log or a branch does not roll on for ever: ground drag)
    // outdoors, movable things start at rest (placed on the ground): ~25 branches settling at once
    // would cost several ms per step for seconds after every scene load.  They wake when touched.
    if (o.mass > 0 && this.grouped) bd.setSleeping(true);
    if (o.mass > 0) bd.setLinearDamping(this.terrain && o.shape === 'mesh' ? 0.6 : 0.05).setAngularDamping(this.terrain && o.shape === 'mesh' ? 3 : 0.2);
    const body = W.createRigidBody(bd);
    if (o.shape === 'mesh') { this.addMeshColliders(o, body); if (o.mass > 0) this.bodies.set(o.id, body); return; }
    let cd;
    if (o.shape === 'box') cd = RAPIER.ColliderDesc.cuboid(o.size[0] / 2, o.size[1] / 2, o.size[2] / 2);
    else if (o.shape === 'cylinder') cd = RAPIER.ColliderDesc.cylinder(o.size[1] / 2, o.size[0]);
    else cd = RAPIER.ColliderDesc.ball(o.size[0]);
    cd.setFriction(o.friction ?? 0.5).setRestitution(o.restitution ?? 0.05);
    if (this.grouped) cd.setCollisionGroups(o.mass > 0 ? GROUPS_MOVING : GROUPS_FIXED);
    if (o.mass > 0) cd.setMass(o.mass);
    const c = W.createCollider(cd, body);
    this.colliderOwner.set(c.handle, o.id);
    if (o.mass > 0) this.bodies.set(o.id, body);
  }

  // Sculta asset (tools/outdoor): one convex hull per colliding piece, from the asset manifest
  addMeshColliders(o, body) {
    const a = OUT.assets()[o.asset];
    if (!a) throw new Error('unknown asset ' + o.asset);
    const s = o.scale || 1;
    const density = o.mass > 0 ? o.mass / (a.volume * s * s * s) : 0;
    for (const p of a.pieces) {
      if (!p.collide) continue;
      const pts = new Float32Array(p.hull.length * 3);
      p.hull.forEach((q, i) => { pts[i * 3] = q[0] * s; pts[i * 3 + 1] = q[1] * s; pts[i * 3 + 2] = q[2] * s; });
      let cd = RAPIER.ColliderDesc.convexHull(pts);
      if (!cd) { // degenerate (flat) piece: its box
        const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
        p.hull.forEach(q => q.forEach((v, k) => { lo[k] = Math.min(lo[k], v * s); hi[k] = Math.max(hi[k], v * s); }));
        cd = RAPIER.ColliderDesc.cuboid(Math.max(0.005, (hi[0] - lo[0]) / 2), Math.max(0.005, (hi[1] - lo[1]) / 2), Math.max(0.005, (hi[2] - lo[2]) / 2))
          .setTranslation((hi[0] + lo[0]) / 2, (hi[1] + lo[1]) / 2, (hi[2] + lo[2]) / 2);
      }
      cd.setFriction(o.friction ?? 0.6).setRestitution(o.restitution ?? 0.05).setCollisionGroups(o.mass > 0 ? GROUPS_MOVING : GROUPS_FIXED);
      if (a.real && o.mass > 0) cd.setMass(o.mass); else if (density) cd.setDensity(density);
      const c = this.world.createCollider(cd, body);
      this.colliderOwner.set(c.handle, o.id);
    }
  }

  // fixed asset, or an object made of `parts` ([x0,y0,z0,x1,y1,z1,material] boxes) or a `wedge`
  // ([length, height, width]): its colliding triangles, placed, into the scenery mesh
  addScenery(o) {
    let meshes;
    if (o.parts) meshes = [boxesMesh(o.parts.filter(b => b[1] < 0.4 && !b[7]))]; // the car is 0.2 m high
    else if (o.wedge) meshes = [wedgeMesh(o.wedge)];
    else {
      const a = OUT.assets()[o.asset];
      if (!a) throw new Error('unknown asset ' + o.asset);
      meshes = a.pieces.filter(p => p.mesh).map(p => p.mesh);
    }
    // kerbs, ramps and thresholds are ground to drive on, not something the car bumps into
    const sc = o.ground ? this.raised : this.scenery, s = o.scale || 1, c = Math.cos(o.yaw || 0), sn = Math.sin(o.yaw || 0);
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const m of meshes) {
      const base = sc.v.length / 3;
      for (let k = 0; k < m.v.length; k += 3) {
        const x = m.v[k] * s, y = m.v[k + 1] * s, z = m.v[k + 2] * s;
        // yaw about +y, three.js convention (as quatYaw)
        sc.v.push(o.pos[0] + x * c + z * sn, o.pos[1] + y, o.pos[2] - x * sn + z * c);
      }
      for (const i of m.i) sc.i.push(base + i);
      // outline for naming contacts: only what is low enough to be hit (a fence rail is not)
      for (let t = 0; t < m.i.length; t += 3) {
        const tri = [m.i[t] * 3, m.i[t + 1] * 3, m.i[t + 2] * 3];
        if (Math.min(...tri.map(k => m.v[k + 1])) * s > 0.25) continue;
        for (const k of tri) { const x = m.v[k] * s, z = m.v[k + 2] * s; x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
      }
    }
    if (x1 >= x0 && !o.ground) sc.objects.push({ id: o.id, x: o.pos[0], z: o.pos[2], c, sn, x0, x1, z0, z1 });
  }

  // which fixed object the car touches (they share one collider): the one whose outline is nearest
  sceneryNear(x, z) {
    let best = null, bd = Infinity;
    for (const s of this.scenery.objects) {
      const dx = x - s.x, dz = z - s.z, u = dx * s.c - dz * s.sn, w = dx * s.sn + dz * s.c;
      const d = Math.hypot(Math.max(s.x0 - u, 0, u - s.x1), Math.max(s.z0 - w, 0, w - s.z1));
      if (d < bd) { bd = d; best = s.id; }
    }
    return best || 'scenery';
  }

  // height of the ground: terrain, or the raised slabs (sidewalk, loading dock) of a flat scene
  groundY(x, z) {
    if (this.terrain) return OUT.heightAt(this.terrain, x, z);
    return Math.max(0, ...(this.scene.slabs || []).filter(s => inRect(s, x, z)).map(s => s.h));
  }

  // floor covering at a point (null = the reference floor); the last zone wins
  floorAt(x, z) {
    let m = this.scene.floor.mat;
    for (const s of this.scene.slabs || []) if (s.mat && inRect(s, x, z)) m = s.mat;
    for (const zn of this.scene.zones || []) if (zn.mat && inRect(zn, x, z)) m = zn.mat;
    return m ? FLOORS[m] : null;
  }

  buildCar(pose) {
    const W = this.world;
    const car = this.car;
    const [sx, sz, syaw] = pose || this.scene.car.start;
    const body = W.createRigidBody(RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(sx, this.groundY(sx, sz) + (this.terrain ? 0.02 : this.rough ? 0.006 : 0.002), sz).setRotation(quatYaw(syaw))
      .setCanSleep(false).setAngularDamping(0.0).setLinearDamping(0.0));
    this.carBody = body;
    this.carColliders = [];
    const ch = car.chassis, sh = car.body;
    const add = (desc, label) => {
      if (this.grouped) desc.setCollisionGroups(GROUPS_MOVING);
      const c = W.createCollider(desc.setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS), body);
      this.colliderOwner.set(c.handle, 'car:' + label);
      this.carColliders.push(c);
      return c;
    };
    add(RAPIER.ColliderDesc.cuboid(ch.length / 2, ch.height / 2, ch.width / 2)
      .setTranslation(0, ch.bottom + ch.height / 2, 0).setMass(car.mass * 0.6).setFriction(0.3), 'chassis');
    add(RAPIER.ColliderDesc.cuboid(sh.length / 2, sh.height / 2, sh.width / 2)
      .setTranslation(-0.005, ch.bottom + ch.height + sh.height / 2, 0).setMass(car.mass * 0.16).setFriction(0.3), 'body');
    const rotX = { x: Math.SQRT1_2, y: 0, z: 0, w: Math.SQRT1_2 }; // cylinder axis y -> z
    CM.wheelPositions(car).forEach((p, i) => {
      add(RAPIER.ColliderDesc.cylinder(car.wheelWidth / 2, car.wheelRadius)
        .setTranslation(p[0], p[1], p[2]).setRotation(rotX)
        .setMass(car.mass * 0.06).setFriction(0.0).setFrictionCombineRule(RAPIER.CoefficientCombineRule.Min)
        .setRestitution(0), 'wheel' + CM.WHEELS[i].name);
    });
    this.wheels = CM.newWheelState();
    this.wheelInfo = CM.WHEELS.map(() => ({ contact: true, normal: 0, current: 0 }));
    this.odometer = 0;
    this.lastPos = [sx, 0, sz];
  }

  resetCar(pose) {
    if (this.carBody) this.world.removeRigidBody(this.carBody);
    for (const c of this.carColliders || []) this.colliderOwner.delete(c.handle);
    this.buildCar(pose);
    this.contacts = new Set();
    this.sceneryTouch = new Map();
  }

  setIO(io) { Object.assign(this.io, io); }

  step() {
    const t0 = process.hrtime.bigint();
    const W = this.world;
    const car = this.car;
    const b = this.carBody;
    b.resetForces(true);
    b.resetTorques(true); // addForceAtPoint also accumulates torque
    const pos = b.translation(), q = b.rotation(), v = b.linvel(), av = b.angvel();
    const com = b.worldCom();
    const qi = conj(q);
    const bridges = CM.bridgeStates(this.io);
    if (this.battery) {
      // battery sag: terminal voltage = open-circuit voltage - internal resistance x motor current
      // (PWM-averaged), filtered over a few ms like the bulk capacitor does
      let amps = 0;
      for (let i = 0; i < 4; i++) amps += Math.abs(this.wheelInfo[i].current || 0) * (bridges[i].duty || 0);
      const vt = Math.max(0, this.battery.voc - this.battery.rInt * amps);
      car.supplyVoltage += (vt - car.supplyVoltage) * 0.05;
      this.batteryAmps = amps;
    }
    const wp = CM.wheelPositions(car);
    const vContact = [], normal = [], contactWorld = [], ground = this.terrain || this.scene.floor.mat || this.scene.zones ? [] : null;
    let contacts = 0, nUp = 0;
    const up = rotate(q, [0, 1, 0]);
    for (let i = 0; i < 4; i++) {
      const centre = rotate(q, wp[i]);
      const cw = [pos.x + centre[0], pos.y + centre[1], pos.z + centre[2]];
      // ground contact: ray from the wheel centre straight down
      // The floor top is y = 0, so a wheel this low is certainly in contact (same
      // answer as the ray).  Skipping the ray there saves ~4000 ray queries/s and
      // the garbage they create (the hub runs with a capped V8 heap, see start_sim.cmd).
      const reach = car.wheelRadius + 0.012;
      const onFloor = cw[1] <= reach && Math.abs(cw[0]) < this.floorHalf[0] && Math.abs(cw[2]) < this.floorHalf[1];
      let hit;
      if (onFloor) { hit = true; nUp++; if (ground) ground.push(this.floorAt(cw[0], cw[2])); }
      else if (this.rough) {
        // on a slope the wheel touches the ground below its centre within ~r / cos(slope)
        const ray = this._ray || (this._ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 }));
        ray.origin.x = cw[0]; ray.origin.y = cw[1]; ray.origin.z = cw[2];
        hit = W.castRayAndGetNormal(ray, car.wheelRadius * 1.25 + 0.012, true, undefined, undefined, undefined, b);
        if (hit) {
          nUp += hit.normal.y;
          const owner = this.colliderOwner.get(hit.collider.handle);
          if (ground) ground.push(!this.terrain ? this.floorAt(cw[0], cw[2]) : owner === 'floor' ? OUT.materialAt(this.terrain, cw[0], cw[2]) : WOOD);
        } else if (ground) ground.push(null);
      } else {
        hit = W.castRay(new RAPIER.Ray({ x: cw[0], y: cw[1], z: cw[2] }, { x: 0, y: -1, z: 0 }), reach, true, undefined, undefined, undefined, b);
        if (hit) nUp++;
        if (ground) ground.push(hit ? this.floorAt(cw[0], cw[2]) : null);
      }
      const inContact = !!hit && up[1] > 0.5;
      this.wheelInfo[i].contact = inContact;
      if (inContact) contacts++;
      const cp = [cw[0], cw[1] - car.wheelRadius, cw[2]];
      contactWorld.push(cp);
      const r = [cp[0] - com.x, cp[1] - com.y, cp[2] - com.z];
      const wxr = cross([av.x, av.y, av.z], r);
      const vw = [v.x + wxr[0], v.y + wxr[1], v.z + wxr[2]];
      const vl = rotate(qi, vw);
      vContact.push([vl[0], vl[2]]);
    }
    // on a slope the ground carries only the cos(slope) part of the weight
    const weight = car.mass * 9.81 * (this.rough && contacts ? Math.min(1, nUp / contacts) : 1);
    for (let i = 0; i < 4; i++) {
      normal.push(this.wheelInfo[i].contact ? weight / Math.max(contacts, 3) : 0);
      this.wheelInfo[i].normal = normal[i];
    }
    this.ground = ground;
    const forces = CM.stepWheels(car, this.wheels, bridges, vContact, normal, DT, 4, ground);
    for (let i = 0; i < 4; i++) {
      if (!normal[i]) continue;
      const fw = rotate(q, [forces[i][0], 0, forces[i][1]]);
      // indoors the floor is flat (keep the force horizontal); on terrain and ramps it acts in the car's plane
      b.addForceAtPoint({ x: fw[0], y: this.rough ? fw[1] : 0, z: fw[2] }, { x: contactWorld[i][0], y: contactWorld[i][1], z: contactWorld[i][2] }, true);
      this.wheelInfo[i].current = CM.currentFromTorque(car, this.wheels.torque[i]);
    }
    this.bridges = bridges;
    W.step(this.events);
    this.events.drainCollisionEvents((h1, h2, started) => {
      const a = this.colliderOwner.get(h1), c = this.colliderOwner.get(h2);
      if (!a || !c) return;
      const carSide = a.startsWith('car:') ? a : c.startsWith('car:') ? c : null;
      let other = carSide === a ? c : a;
      if (carSide && other === 'scenery') {
        // name the touched object when the contact starts, and end that same one
        const touch = this.sceneryTouch || (this.sceneryTouch = new Map());
        if (started) { const cp = b.translation(); other = this.sceneryNear(cp.x, cp.z); touch.set(carSide, other); }
        else {
          other = touch.get(carSide) || 'scenery'; touch.delete(carSide);
          if ([...touch.values()].includes(other)) return; // another part of the car still touches it
        }
      }
      if (!carSide || other === 'floor' || other.startsWith('car:')) return;
      const key = other;
      if (started) {
        if (!this.contacts.has(key)) {
          this.collisionLog.push({ t: this.time, with: other, part: carSide.slice(4), speed: Math.hypot(v.x, v.z) });
          if (this.collisionLog.length > 200) this.collisionLog.shift();
        }
        this.contacts.add(key);
      } else {
        this.contacts.delete(key);
      }
    });
    const p2 = b.translation();
    this.odometer += Math.hypot(p2.x - this.lastPos[0], p2.z - this.lastPos[2]);
    this.lastPos = [p2.x, p2.y, p2.z];
    this.time += DT;
    const cost = Number(process.hrtime.bigint() - t0) / 1e6;
    this.stepCost = this.stepCost * 0.995 + cost * 0.005;
  }

  // ------------------------------------------------------------- queries
  carPose() {
    const p = this.carBody.translation(), q = this.carBody.rotation();
    return { pos: [p.x, p.y, p.z], quat: [q.x, q.y, q.z, q.w], yaw: yawOf(q) };
  }

  objectPoses() {
    const out = {};
    for (const [id, body] of this.bodies) {
      const p = body.translation(), q = body.rotation();
      out[id] = { pos: [p.x, p.y, p.z], quat: [q.x, q.y, q.z, q.w] };
    }
    return out;
  }

  carState() {
    const b = this.carBody;
    const pose = this.carPose();
    const v = b.linvel(), av = b.angvel();
    const q = b.rotation();
    const vl = rotate(conj(q), [v.x, v.y, v.z]);
    const r = this.car.wheelRadius;
    const wheels = CM.WHEELS.map((w, i) => {
      const om = this.wheels.omega[i];
      const br = this.bridges ? this.bridges[i] : { mode: 'coast', duty: 0 };
      return {
        name: w.name, omega: om, rpm: om * 60 / (2 * Math.PI), surfaceSpeed: om * r,
        angle: this.wheels.angle[i], slip: this.wheels.slip[i], torque: this.wheels.torque[i],
        current: this.wheelInfo[i].current, mode: br.mode, duty: br.duty, contact: this.wheelInfo[i].contact,
      };
    });
    const commanded = wheels.some(w => (w.mode === 'fwd' || w.mode === 'rev') && w.duty > 0);
    const speed = Math.hypot(v.x, v.z);
    const wheelSpeed = Math.max(...wheels.map(w => Math.abs(w.surfaceSpeed)));
    return {
      ...pose,
      velWorld: [v.x, v.y, v.z],
      velCar: { forward: vl[0], right: vl[2] },
      speed, yawRate: av.y,
      wheels,
      // wheels driven and turning but the chassis neither translates nor rotates
      blocked: commanded && wheelSpeed > 0.15 &&
        Math.hypot(speed, av.y * Math.hypot(this.car.wheelBase, this.car.track) / 2) < 0.25 * wheelSpeed,
      contacts: [...this.contacts],
      tilted: rotate(q, [0, 1, 0])[1] < 0.7,
      // pitch: + nose up; roll: + right side down
      pitchDeg: +(Math.asin(Math.max(-1, Math.min(1, rotate(q, [1, 0, 0])[1]))) * 180 / Math.PI).toFixed(1),
      rollDeg: +(Math.asin(Math.max(-1, Math.min(1, -rotate(q, [0, 0, 1])[1]))) * 180 / Math.PI).toFixed(1),
      ground: this.ground ? this.ground.map(g => g ? g.name : null) : undefined,
      odometer: this.odometer,
    };
  }

  sensors() {
    // simulated-only sensors (ground truth based), e.g. for future ToF / IMU
    const b = this.carBody;
    const p = b.translation(), q = b.rotation();
    const f = rotate(q, [1, 0, 0]);
    const origin = rotate(q, [this.car.chassis.length / 2 + 0.005, 0.09, 0]);
    const ray = new RAPIER.Ray({ x: p.x + origin[0], y: p.y + origin[1], z: p.z + origin[2] }, { x: f[0], y: f[1], z: f[2] });
    const hit = this.world.castRay(ray, 2.0, true, undefined, undefined, undefined, b);
    const av = b.angvel();
    return { tofFront: hit ? hit.timeOfImpact : null, gyroYaw: av.y, bumper: [...this.contacts] };
  }
}

module.exports = { World, initRapier, wasmMB, DT, rotate, yawOf, quatYaw };
