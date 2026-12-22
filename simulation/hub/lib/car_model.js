'use strict';
// Rush-MOG drivetrain model: STM32 pins -> L298N -> JGB37-520 -> mecanum wheel
// -> ground forces.  Pure functions + small state objects, no physics engine
// dependency, so it can be unit-tested and reused by the world.
//
// Car frame: +x forward, +y up, +z right (three.js right-handed).

const DEFAULT_CAR = {
  // geometry (m) -- 97 mm mecanum wheels, DIY chassis
  wheelRadius: 0.0485,
  wheelWidth: 0.045,
  wheelBase: 0.20,      // front axle to rear axle
  track: 0.235,         // left wheel centre to right wheel centre
  chassis: { length: 0.30, width: 0.19, height: 0.05, bottom: 0.035 }, // bottom = height of chassis plate above ground
  body: { length: 0.28, width: 0.18, height: 0.11 },                  // Unimog shell on top of the chassis
  mass: 2.1,            // kg incl. 4 motors, battery, boards, shell
  cgHeight: 0.085,
  camera: { forward: 0.13, height: 0.165, pitchDeg: -6, vfovDeg: 42.6 }, // OV2640 66 deg diagonal lens, 4:3

  // motor JGB37-520, 12 V 333 rpm variant (1:30)
  motor: {
    vNom: 12.0,
    noLoadRpm: 333,
    stallTorque: 0.60,   // N*m at vNom (output shaft)
    frictionTorque: 0.012, // gearbox Coulomb friction (output shaft)
    viscous: 0.0004,     // N*m per rad/s
    inertia: 2.2e-4,     // wheel + reflected rotor inertia, kg*m^2
  },
  // power path
  supplyVoltage: 12.0,   // battery / power module
  l298nDrop: 2.0,        // bipolar H-bridge saturation drop (V)

  // tyre / roller
  mu: 0.55,              // roller rubber on floor, along the roller axis
  rollerResistance: 0.04,// along the free-rolling direction
  slipVelocity: 0.02,    // m/s, smoothing of the friction curve

  // per-motor gain spread (real motors differ); index FL, FR, RL, RR
  motorGain: [1.0, 1.0, 1.0, 1.0],
};

// wheel order: FL, FR, RL, RR
const WHEELS = [
  { name: 'FL', side: 'left',  x: +1, z: -1, roller: [1, +1] },
  { name: 'FR', side: 'right', x: +1, z: +1, roller: [1, -1] },
  { name: 'RL', side: 'left',  x: -1, z: -1, roller: [1, -1] },
  { name: 'RR', side: 'right', x: -1, z: +1, roller: [1, +1] },
];
// L298N inputs per wheel (index into IN1..IN8, see motor_direct_executor.h):
// LF: IN1/IN2, LB: IN3/IN4, RF: IN5/IN6, RB: IN7/IN8; (1,0) = forward
const WHEEL_INPUTS = [[0, 1], [4, 5], [2, 3], [6, 7]];

function wheelPositions(car) {
  return WHEELS.map(w => [w.x * car.wheelBase / 2, car.wheelRadius, w.z * car.track / 2]);
}

// unit traction direction (roller axis) of each wheel in the car xz plane
function rollerDirs() {
  return WHEELS.map(w => { const s = Math.SQRT1_2; return [w.roller[0] * s, w.roller[1] * s]; });
}

/**
 * Decode the STM32 outputs into per-wheel H-bridge states.
 * io = { inBits, dutyLeft, dutyRight }
 * returns [{ mode: 'fwd'|'rev'|'brake'|'coast', duty }]
 */
function bridgeStates(io) {
  return WHEELS.map((w, i) => {
    const [a, b] = WHEEL_INPUTS[i];
    const ina = (io.inBits >> a) & 1, inb = (io.inBits >> b) & 1;
    const duty = w.side === 'left' ? io.dutyLeft : io.dutyRight;
    if (duty <= 0) return { mode: 'coast', duty: 0 };          // EN low: free running
    if (ina === inb) return { mode: 'brake', duty };            // EN high, C = D: fast motor stop
    return { mode: ina ? 'fwd' : 'rev', duty };
  });
}

/**
 * Motor shaft torque for one wheel (output side), averaged over the PWM period.
 * L298N with PWM on EN: on-time applies +-Veff, off-time the bridge is off and
 * current decays through the diodes (no regenerative braking below Vsupply).
 */
function motorTorque(car, bridge, omega, gain) {
  const m = car.motor;
  const w0 = m.noLoadRpm * 2 * Math.PI / 60;       // no-load speed at vNom
  const ke = m.vNom / w0;                          // V per rad/s
  const kOverR = m.stallTorque / m.vNom;           // kt/R (N*m per V)
  let t = 0;
  if (bridge.mode === 'fwd' || bridge.mode === 'rev') {
    const dir = bridge.mode === 'fwd' ? 1 : -1;
    const veff = Math.max(0, car.supplyVoltage - car.l298nDrop) * gain;
    const emf = ke * omega;
    // Averaged model: with a ~0.5 ms winding time constant and 1 kHz PWM the
    // current is mostly continuous, so the motor sees ~duty * V on average
    // (speed roughly proportional to duty).  When the back-EMF exceeds that
    // average the freewheel diodes stop the current reversing: no regenerative
    // braking, the wheel just coasts down.
    let tAvg = kOverR * (dir * bridge.duty * veff - emf);
    if (dir > 0 && tAvg < 0) tAvg = 0;
    if (dir < 0 && tAvg > 0) tAvg = 0;
    t = tAvg;
  } else if (bridge.mode === 'brake') {
    t = -bridge.duty * kOverR * ke * omega;       // shorted winding
  }
  return t;
}

function currentFromTorque(car, torque) {
  const m = car.motor;
  const w0 = m.noLoadRpm * 2 * Math.PI / 60;
  const kt = m.vNom / w0;
  return torque / kt;
}

function sat(x) { return Math.tanh(x); }

/**
 * Integrate the four wheels for dt with the chassis velocity frozen and
 * return the ground forces (car frame, applied at the contact patches).
 *
 * vContact[i] = [vx, vz] chassis velocity at wheel i contact point (car frame)
 * normal[i]   = normal load (N), 0 when the wheel is in the air
 * ground[i]   = optional ground under wheel i: { grip (x mu), roll (rolling resistance, fraction
 *               of the load: soft ground the wheel sinks into), roller (extra roller drag) }
 */
function stepWheels(car, state, bridges, vContact, normal, dt, substeps = 4, ground = null) {
  const dirs = rollerDirs();
  const r = car.wheelRadius;
  const m = car.motor;
  const h = dt / substeps;
  const forces = [[0, 0], [0, 0], [0, 0], [0, 0]];
  const slip = [0, 0, 0, 0];
  const torque = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    const g = dirs[i];
    const p = [-g[1], g[0]];
    let w = state.omega[i];
    let fg = 0, fp = 0, tq = 0, s = 0;
    const gnd = ground && ground[i];
    const mu = gnd ? car.mu * gnd.grip : car.mu;
    const rollerRes = gnd ? car.rollerResistance + gnd.roller : car.rollerResistance;
    const rollTq = gnd ? gnd.roll * normal[i] * r : 0; // rolling resistance as a torque against the wheel
    for (let k = 0; k < substeps; k++) {
      // wheel surface velocity relative to ground at the contact (car frame)
      const vrx = vContact[i][0] - w * r;
      const vrz = vContact[i][1];
      s = vrx * g[0] + vrz * g[1];          // slip along roller axis
      const sp = vrx * p[0] + vrz * p[1];  // free-rolling direction
      fg = -mu * normal[i] * sat(s / car.slipVelocity);
      fp = -rollerRes * normal[i] * sat(sp / car.slipVelocity);
      tq = motorTorque(car, bridges[i], w, car.motorGain[i]);
      const reaction = r * fg * g[0];       // ground force component along x loads the axle
      const fric = m.frictionTorque * sat(w / 0.5) + m.viscous * w + rollTq * sat(w / 0.3);
      let dw = (tq - reaction - fric) / m.inertia;
      // Coulomb friction must not reverse the wheel by itself
      const wNext = w + dw * h;
      if (Math.sign(wNext) !== Math.sign(w) && w !== 0 && Math.abs(tq - reaction) < m.frictionTorque + rollTq) {
        w = 0;
      } else {
        w = wNext;
      }
    }
    state.omega[i] = w;
    state.angle[i] = (state.angle[i] + w * dt) % (2 * Math.PI);
    forces[i] = [fg * g[0] + fp * p[0], fg * g[1] + fp * p[1]];
    slip[i] = s;
    torque[i] = tq;
  }
  state.slip = slip;
  state.torque = torque;
  return forces;
}

function newWheelState() {
  return { omega: [0, 0, 0, 0], angle: [0, 0, 0, 0], slip: [0, 0, 0, 0], torque: [0, 0, 0, 0] };
}

module.exports = {
  DEFAULT_CAR, WHEELS, WHEEL_INPUTS, wheelPositions, rollerDirs, bridgeStates,
  motorTorque, currentFromTorque, stepWheels, newWheelState,
};
