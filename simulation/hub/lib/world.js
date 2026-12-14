'use strict';
// Physics world: Rapier rigid bodies for the room / objects / car chassis, the
// drivetrain model (car_model.js) for wheels and traction.  1 kHz fixed step.
const RAPIER = require('@dimforge/rapier3d-compat');
const CM = require('./car_model');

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
    this.floorHalf = [w / 2 + 2, d / 2 + 2];
    const floor = W.createCollider(RAPIER.ColliderDesc.cuboid(w / 2 + 2, 0.05, d / 2 + 2)
      .setTranslation(0, -0.05, 0).setFriction(scene.floor.friction ?? 0.55));
    this.colliderOwner.set(floor.handle, 'floor');
    for (const o of scene.objects) this.addObject(o);
    this.buildCar();
    this.time = 0;
    this.collisionLog = [];
    this.contacts = new Set();
  }

  addObject(o) {
    const W = this.world;
    const q = quatYaw(o.yaw || 0);
    const bd = (o.mass > 0 ? RAPIER.RigidBodyDesc.dynamic() : RAPIER.RigidBodyDesc.fixed())
      .setTranslation(o.pos[0], o.pos[1], o.pos[2]).setRotation(q);
    if (o.mass > 0) bd.setLinearDamping(0.05).setAngularDamping(0.2);
    const body = W.createRigidBody(bd);
    let cd;
    if (o.shape === 'box') cd = RAPIER.ColliderDesc.cuboid(o.size[0] / 2, o.size[1] / 2, o.size[2] / 2);
    else if (o.shape === 'cylinder') cd = RAPIER.ColliderDesc.cylinder(o.size[1] / 2, o.size[0]);
    else cd = RAPIER.ColliderDesc.ball(o.size[0]);
    cd.setFriction(o.friction ?? 0.5).setRestitution(o.restitution ?? 0.05);
    if (o.mass > 0) cd.setMass(o.mass);
    const c = W.createCollider(cd, body);
    this.colliderOwner.set(c.handle, o.id);
    if (o.mass > 0) this.bodies.set(o.id, body);
  }

  buildCar(pose) {
    const W = this.world;
    const car = this.car;
    const [sx, sz, syaw] = pose || this.scene.car.start;
    const body = W.createRigidBody(RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(sx, 0.002, sz).setRotation(quatYaw(syaw))
      .setCanSleep(false).setAngularDamping(0.0).setLinearDamping(0.0));
    this.carBody = body;
    this.carColliders = [];
    const ch = car.chassis, sh = car.body;
    const add = (desc, label) => {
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
    const vContact = [], normal = [], contactWorld = [];
    let contacts = 0;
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
      const hit = onFloor || W.castRay(new RAPIER.Ray({ x: cw[0], y: cw[1], z: cw[2] }, { x: 0, y: -1, z: 0 }), reach, true, undefined, undefined, undefined, b);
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
    const weight = car.mass * 9.81;
    for (let i = 0; i < 4; i++) {
      normal.push(this.wheelInfo[i].contact ? weight / Math.max(contacts, 3) : 0);
      this.wheelInfo[i].normal = normal[i];
    }
    const forces = CM.stepWheels(car, this.wheels, bridges, vContact, normal, DT);
    for (let i = 0; i < 4; i++) {
      if (!normal[i]) continue;
      const fw = rotate(q, [forces[i][0], 0, forces[i][1]]);
      b.addForceAtPoint({ x: fw[0], y: 0, z: fw[2] }, { x: contactWorld[i][0], y: contactWorld[i][1], z: contactWorld[i][2] }, true);
      this.wheelInfo[i].current = CM.currentFromTorque(car, this.wheels.torque[i]);
    }
    this.bridges = bridges;
    W.step(this.events);
    this.events.drainCollisionEvents((h1, h2, started) => {
      const a = this.colliderOwner.get(h1), c = this.colliderOwner.get(h2);
      if (!a || !c) return;
      const carSide = a.startsWith('car:') ? a : c.startsWith('car:') ? c : null;
      const other = carSide === a ? c : a;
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
