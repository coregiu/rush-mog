'use strict';
// Local atomic skills ("机载原子能力").  Each skill is a small closed-loop controller that runs
// on this machine at the odometry rate (100 Hz in the simulator), so the LLM never sits in a
// control loop: it only picks skills and arguments (see planner.js).
//
// Every skill:  run(ctx, args) -> { ok, text, data? }
//   ctx = { io: CarIO, signal: AbortSignal, emit(ev), cfg }
// and is wrapped by guards that stop the motors on abort, on errors, and on the reflexes
// (obstacle in front closer than cfg.safetyM while driving towards it, wheels spinning but the
// car not moving).
const { DIR_VEC, wrapDeg, sleep } = require('./car_io');

class SkillAbort extends Error {}
class Reflex extends Error {}

const LABEL_ALIASES = {
  ball: ['ball', 'sports ball', '球', '足球', '篮球'], chair: ['chair', '椅子', '椅'], couch: ['couch', 'sofa', '沙发'],
  tv: ['tv', 'television', '电视'], bottle: ['bottle', '瓶子', '瓶'], cup: ['cup', 'mug', '杯子', '杯'],
  plant: ['potted plant', 'plant', '植物', '盆栽', '花'], teddy: ['teddy bear', 'teddy', '玩具熊', '小熊', '熊'],
  dog: ['dog', '狗', '小狗'], box: ['box', 'cardboard box', '箱子', '纸箱', '盒子'], table: ['dining table', 'table', '桌子', '餐桌'],
};
function labelMatches(objLabel, objId, query) {
  const q = String(query || '').toLowerCase().trim();
  if (!q) return false;
  const hay = (objLabel + ' ' + objId).toLowerCase();
  if (hay.includes(q)) return true;
  for (const names of Object.values(LABEL_ALIASES)) {
    if (names.some(n => q.includes(n) || n === q) && names.some(n => /^[a-z ]+$/.test(n) && hay.includes(n))) return true;
  }
  return false;
}

// adaptive stop-prediction constants (per level), learned from overshoot
const learn = { lin: {}, ang: {} };
// key: level, or "level:direction" for translations (strafing coasts differently from driving)
// (learned only with odometry, so in open loop the calibrated model of this car is used)
const coastLin = (io, lv) => (io.hasPose ? learn.lin[lv] ?? learn.lin[String(lv).split(':')[0]] : undefined) ?? io.model.coastLinByLevel?.[parseInt(lv, 10)] ?? io.model.coastLin;
// learned constants survive restarts (agent/learned.json, per machine / per car)
const LEARN_FILE = require('path').join(__dirname, 'learned.json');
function loadLearned() { try { Object.assign(learn, JSON.parse(require('fs').readFileSync(LEARN_FILE, 'utf8'))); } catch { /* none yet */ } }
function saveLearned() { try { require('fs').writeFileSync(LEARN_FILE, JSON.stringify(learn, null, 1)); } catch { /* read-only */ } }
const coastAng = (io, lv) => (io.hasPose ? learn.ang[lv] : undefined) ?? io.model.spinCoast?.[lv] ?? io.model.coastAng;
const adapt = (tab, lv, cur, err, rate) => {
  if (!rate || Math.abs(rate) < 1e-3) return;
  const k = cur + 0.6 * err / rate;
  tab[lv] = Math.max(0.02, Math.min(0.4, k));
};

const f2 = (v) => (v == null ? null : +(+v).toFixed(2));
const poseText = (p) => `x=${f2(p.x)} z=${f2(p.z)} heading=${Math.round(p.yaw)}°${p.estimated ? ' (estimated)' : ''}`;

// distance ahead as text; without a distance sensor "nothing measured" does not mean "free"
const frontText = (p) => (p.estimated ? 'unknown (no distance sensor)' : p.tof == null ? '> 2 m' : f2(p.tof) + ' m');

function check(ctx) { if (ctx.signal.aborted) throw new SkillAbort('aborted'); }

// wait until the car has (nearly) stopped; returns the final pose
async function settle(ctx, maxMs = 450) {
  const t0 = Date.now();
  for (;;) {
    const p = ctx.io.pose();
    if (p.estimated) { await sleep(Math.min(maxMs, 250)); return ctx.io.pose(); }
    if ((p.speed < 0.03 && Math.abs(p.yawRate) < 6) || Date.now() - t0 > maxMs) return p;
    await ctx.io.nextSample();
  }
}

// reflexes evaluated on every sample while moving
function reflex(ctx, p, dirVec, st) {
  const cfg = ctx.cfg;
  // the pose stream stopped in the middle of a closed-loop motion: the controller is blind
  // (a car without odometry, ctx.io.odo null, drives on the open-loop model on purpose)
  if (p.estimated && ctx.io.odo) throw new Reflex('odometry lost (no pose samples): stopped');
  if (dirVec && dirVec[0] > 0.3 && p.tof != null && p.tof < cfg.safetyM && !st.ignoreTof) throw new Reflex(`obstacle ${f2(p.tof)} m ahead`);
  if (p.blocked) { st.blockedSince = st.blockedSince || Date.now(); if (Date.now() - st.blockedSince > 350) throw new Reflex('blocked: wheels turn but the car does not move' + (p.contacts.length ? ` (touching ${p.contacts.join(', ')})` : '')); }
  else st.blockedSince = 0;
  if (p.tilted) throw new Reflex('car tilted');
}

function autoLevel(dist) { return dist < 0.25 ? 4 : dist < 0.6 ? 6 : dist < 1.0 ? 8 : 9; }

// ------------------------------------------------------------------ motion
async function move(ctx, a) {
  const io = ctx.io;
  const dir = a.direction || a.dir || 'forward';
  if (!DIR_VEC[dir]) throw new Error('bad direction ' + dir);
  const dist = a.distance ?? a.dist ?? null;
  const sec = a.seconds ?? a.sec ?? null;
  if (dist == null && sec == null) throw new Error('give distance (m) or seconds');
  if (dist != null && (dist <= 0 || dist > 8)) throw new Error('distance must be 0..8 m');
  const level = io.liveLevel(Math.min(io.maxLevelForLink(), a.speed ? Math.max(1, Math.min(9, a.speed | 0)) : autoLevel(dist ?? 1)));
  const dv = DIR_VEC[dir];
  const p0 = io.pose();
  const y0 = p0.yaw * Math.PI / 180;
  // unit vector of the motion in the world (x, z)
  const ux = dv[0] * Math.cos(y0) + dv[1] * Math.sin(y0), uz = -dv[0] * Math.sin(y0) + dv[1] * Math.cos(y0);
  const st = { ignoreTof: !!a.ignoreObstacles };
  const along = (p) => (p.x - p0.x) * ux + (p.z - p0.z) * uz;
  const t0 = Date.now();
  if (dist != null && !io.hasPose) { // open loop
    const v = io.speedFor(dir, level);
    const ms = Math.max(0, (dist / v - coastLin(io, level)) * 1000);
    await io.drive(dir, level);
    await sleepAbortable(ctx, ms);
    await io.stop();
    const p = await settle(ctx);
    return { ok: true, text: `moved ${dir} ~${f2(dist)} m open-loop (no odometry). ${poseText(p)}` };
  }
  const timeout = sec != null ? sec * 1000 : (dist / io.speedFor(dir, level) * 2.5 + 1.5) * 1000;
  await io.drive(dir, level);
  let vStop = 0, why = 'time';
  // heading hold for straight drives: the 4 motors differ a little, so the car drifts a few
  // degrees per metre; steer back with the firmware's left/right trim (like the PS2 square/circle)
  const hold = (dir === 'forward' || dir === 'backward') && a.headingHold !== false;
  let trim = 'none', lastTrim = 0, trimSending = null, trimErr = null;
  try {
    for (;;) {
      await io.nextSample();
      check(ctx);
      if (trimErr) throw trimErr;
      const p = io.pose();
      reflex(ctx, p, dv, st);
      if (hold && Date.now() - lastTrim > 60) {
        const drift = wrapDeg(p.yaw - p0.yaw);  // + = turned left
        // slowing the left side turns the car left when driving forward, right when reversing
        const want = Math.abs(drift) < 0.4 ? 'none' : drift < -1.2 ? (dir === 'forward' ? 'left' : 'right')
          : drift > 1.2 ? (dir === 'forward' ? 'right' : 'left') : trim;
        // sent without waiting: on a slow link the loop must keep watching the distance
        if (want !== trim && !trimSending) {
          trim = want; lastTrim = Date.now();
          trimSending = io.trim(want).catch((e) => { trimErr = e; }).finally(() => { trimSending = null; });
        }
      }
      if (dist != null) {
        const v = Math.max(0, p.vf * dv[0] + p.vr * dv[1]);
        if (dist - along(p) <= v * (coastLin(io, `${level}:${dir}`) + io.extraLagS())) { vStop = v; why = 'distance'; break; }
      }
      if (Date.now() - t0 > timeout) { if (dist != null) why = 'timeout'; break; }
    }
  } finally {
    const late = trimSending;
    await io.stop();
    if (late) { await late; await io.stop(); } // a trim still on its way must not land after the stop
  }
  const p = await settle(ctx);
  const d = along(p);
  // learn the coast only over a good link: a jittery one says more about the network than the car
  if (dist != null && why === 'distance' && io.extraLagS() < 0.02) adapt(learn.lin, `${level}:${dir}`, coastLin(io, `${level}:${dir}`), d - dist, vStop); // overshoot (+) -> coast longer than assumed
  const ok = why !== 'timeout';
  return { ok, text: `${ok ? 'moved' : 'TIMEOUT, moved only'} ${dir} ${f2(d)} m${dist != null ? ` (asked ${dist})` : ` in ${sec} s`} in ${((Date.now() - t0) / 1000).toFixed(2)} s. ${poseText(p)}`, data: { moved: f2(d) } };
}

async function sleepAbortable(ctx, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { check(ctx); await sleep(Math.min(20, end - Date.now())); }
}

// rotate in place by a signed angle (degrees, + = counter-clockwise / left; may exceed 180).
// Tracks unwrapped rotation, so the ±180° seam does not matter.  Coarse pass at a speed level
// chosen by the angle, stop predicted from yaw rate x learned coast time, then slow fine passes.
function spinLevel(ae) { return ae < 12 ? 2 : ae < 35 ? 4 : ae < 80 ? 6 : ae < 140 ? 8 : 9; }
async function turnBy(ctx, deg, tol = 3) {
  const io = ctx.io;
  const t0 = Date.now();
  let p = io.pose();
  let remaining = deg;               // signed rotation still to do
  const cap = io.maxLevelForLink();
  // on a slow link the smallest possible correction (start, then a stop that arrives a round trip
  // later) is ~10°: correct at the lowest level and accept twice the tolerance instead of
  // oscillating around the target
  const slow = cap < 9;
  const attempts = slow ? 6 : 4, loopTol = slow ? tol * 2 : tol;
  for (let attempt = 0; attempt < attempts && Math.abs(remaining) > loopTol; attempt++) {
    const ae = Math.abs(remaining);
    const level = io.liveLevel(Math.min(cap, attempt === 0 ? spinLevel(ae) : slow ? 1 : Math.min(3, spinLevel(ae))));
    const dir = remaining > 0 ? 'left' : 'right', sgn = remaining > 0 ? 1 : -1;
    if (!io.hasPose) { // open loop
      const ms = Math.max(30, (ae / io.model.spin[level] - coastAng(io, level)) * 1000);
      await io.spin(dir, level); await sleepAbortable(ctx, ms); await io.stop();
      p = await settle(ctx);
      remaining = 0;
      break;
    }
    let prev = p.yaw, done = 0;      // rotation done in this pass, in the turn direction
    await io.spin(dir, level);
    const st = {};
    let rateStop = 0, doneAtStop = 0;
    const lag = io.extraLagS();
    const deadline = Date.now() + (ae / io.model.spin[level] * 3 + 1) * 1000;
    try {
      for (;;) {
        await io.nextSample();
        check(ctx);
        p = io.pose();
        reflex(ctx, p, null, st);
        done += sgn * wrapDeg(p.yaw - prev); prev = p.yaw;
        const rate = Math.max(0, sgn * p.yawRate);
        if (ae - done <= rate * (coastAng(io, level) + lag)) { rateStop = rate; doneAtStop = done; break; }
        if (Date.now() > deadline) break;
      }
    } finally { await io.stop(); }
    p = await settle(ctx);
    done += sgn * wrapDeg(p.yaw - prev);
    remaining = sgn * (ae - done);
    if (process.env.AGENT_DEBUG) console.log(`turn pass ${attempt} level ${level} lag ${lag.toFixed(3)} asked ${ae.toFixed(1)} done ${done.toFixed(1)} atStop ${doneAtStop.toFixed(1)} rate ${rateStop.toFixed(0)} -> remaining ${remaining.toFixed(1)}`);
    if (rateStop > 20 && lag < 0.02) { // how far it coasted after the stop command -> learn the coast time for this level
      const k = (done - doneAtStop) / rateStop - lag; // the link delay is not the car's coast
      learn.ang[level] = Math.max(0.02, Math.min(0.3, 0.5 * coastAng(io, level) + 0.5 * k));
    }
  }
  return { ok: Math.abs(remaining) <= tol * 2 || !io.hasPose, err: remaining, p, ms: Date.now() - t0 };
}
const turnToHeading = (ctx, target, tol = 3) => turnBy(ctx, wrapDeg(target - ctx.io.pose().yaw), tol);

async function turn(ctx, a) {
  const deg = +(a.degrees ?? a.deg ?? a.angle);
  if (!Number.isFinite(deg)) throw new Error('degrees required (+ = left / counter-clockwise)');
  const r = await turnBy(ctx, Math.max(-720, Math.min(720, deg)), a.tolerance || 3);
  return { ok: r.ok, text: `turned ${deg > 0 ? 'left' : 'right'} ${Math.abs(deg)}° (error ${r.err.toFixed(1)}°) in ${(r.ms / 1000).toFixed(2)} s. ${poseText(r.p)}` };
}
async function turnTo(ctx, a) {
  const h = +(a.heading ?? a.deg);
  if (!Number.isFinite(h)) throw new Error('heading required');
  const r = await turnToHeading(ctx, h, a.tolerance || 3);
  return { ok: r.ok, text: `now facing ${Math.round(r.p.yaw)}° (asked ${h}°, error ${r.err.toFixed(1)}°) in ${(r.ms / 1000).toFixed(2)} s. ${poseText(r.p)}` };
}

// drive to a point using the mecanum wheels (no turning): picks the stick direction closest to
// the target bearing at every sample.  Optional final heading.
const DIRS8 = Object.entries(DIR_VEC).map(([k, v]) => [k, Math.atan2(v[1], v[0])]);
async function goTo(ctx, a) {
  const io = ctx.io;
  const tx = +a.x, tz = +a.z, tol = a.tolerance || 0.08;
  if (!Number.isFinite(tx) || !Number.isFinite(tz)) throw new Error('x and z required (metres)');
  const t0 = Date.now();
  let p = io.pose();
  const d0 = Math.hypot(tx - p.x, tz - p.z);
  let cur = null, curLevel = 0, lastSwitch = 0;
  const st = { ignoreTof: !!a.ignoreObstacles };
  const deadline = t0 + (d0 / 0.4 + 3) * 1000;
  if (d0 > tol) {
    try {
      for (;;) {
        p = io.pose();
        const dx = tx - p.x, dz = tz - p.z, dist = Math.hypot(dx, dz);
        const y = p.yaw * Math.PI / 180;
        const lf = dx * Math.cos(y) - dz * Math.sin(y), lr = dx * Math.sin(y) + dz * Math.cos(y);
        const v = Math.max(0, (p.vf * lf + p.vr * lr) / Math.max(dist, 1e-3)); // closing speed
        if (dist <= tol || (cur && dist <= v * (coastLin(io, curLevel) + io.extraLagS()))) break;
        if (cur) reflex(ctx, p, DIR_VEC[cur], st);
        const ang = Math.atan2(lr, lf);
        let best = DIRS8[0], bd = Infinity;
        for (const dd of DIRS8) { const e = Math.abs(wrapDeg((ang - dd[1]) * 180 / Math.PI)); if (e < bd) { bd = e; best = dd; } }
        const level = Math.min(io.maxLevelForLink(), autoLevel(dist));
        const curErr = cur ? Math.abs(wrapDeg((ang - Math.atan2(DIR_VEC[cur][1], DIR_VEC[cur][0])) * 180 / Math.PI)) : 999;
        if (!cur || (best[0] !== cur && curErr > 30 && Date.now() - lastSwitch > 120) || (level < curLevel && Date.now() - lastSwitch > 120)) {
          cur = curErr > 30 || !cur ? best[0] : cur;
          curLevel = level;
          lastSwitch = Date.now();
          await io.drive(cur, level);
        }
        if (Date.now() > deadline) throw new Reflex('go_to timeout');
        await io.nextSample();
        check(ctx);
      }
    } finally { await io.stop(); }
    p = await settle(ctx);
  }
  let extra = '';
  if (a.heading != null) { const r = await turnToHeading(ctx, +a.heading); p = r.p; extra = `, facing ${Math.round(p.yaw)}°`; }
  const err = Math.hypot(tx - p.x, tz - p.z);
  return { ok: err <= Math.max(tol * 2, 0.15) || !io.hasPose, text: `arrived ${err <= Math.max(tol * 2, 0.15) ? '' : 'NOT '}at (${tx}, ${tz}), error ${f2(err)} m${extra} in ${((Date.now() - t0) / 1000).toFixed(2)} s. ${poseText(p)}` };
}

async function stop(ctx) {
  await ctx.io.stop();
  const p = await settle(ctx, 300);
  return { ok: true, text: 'stopped. ' + poseText(p) };
}

async function wait(ctx, a) {
  await sleepAbortable(ctx, Math.max(0, Math.min(30, +(a.seconds ?? a.sec ?? 1))) * 1000);
  return { ok: true, text: 'waited.' };
}

// ------------------------------------------------------------ perception
// Everything below uses the onboard perception only (vision/perception.js: detector boxes ->
// monocular range -> world-frame tracks).  Detections can be missing, late or wrong.
function objLine(o) { return `${o.label} ${o.distance} m ${o.bearingDeg >= 0 ? 'left' : 'right'} ${Math.abs(o.bearingDeg)}°${o.confirmed === false ? ' (unconfirmed)' : ''}${o.fromTrack ? ' (out of view now: last tracked position)' : ''}`; }

async function look(ctx, a = {}) {
  const P = ctx.io.perception;
  let r = await ctx.io.look();
  if (a.frames > 1 || r.objects.some(o => !o.confirmed)) r = await ctx.io.look(); // 2 frames confirm
  const p = ctx.io.pose();
  const objs = r.objects.slice(0, a.max || 8);
  return { ok: true, text: `${poseText(p)}, front obstacle ${frontText(p)}. Camera (${P.backend.name}) sees: ${objs.length ? objs.map(objLine).join('; ') : 'nothing it recognises'}.`, data: { objects: r.objects } };
}

const matcher = (label) => (l, id) => labelMatches(l, id, label);

// scan for an object: spin slowly while the detector runs on the stream, stop when a track of
// that label is confirmed, then face it
async function find(ctx, a) {
  const io = ctx.io, P = io.perception;
  const label = a.label || a.object || a.target;
  if (!label) throw new Error('label required');
  const m = matcher(label);
  const t0 = Date.now();
  const dir = a.direction === 'right' ? 'right' : 'left', sgn = dir === 'left' ? 1 : -1;
  P.start();
  try {
    if (!(await P.nextFrame(1500))) return { ok: false, text: `camera: no frames for 1.5 s (stream frozen or disconnected), not searching blind. ${poseText(io.pose())}` };
    let v = P.best(m, { maxAgeMs: 600 });
    let turned = 0;
    if (!v && io.hasPose) {
      // slow enough that an object stays in the ~55° view for 4 processed frames (2 confirm it)
      if (!(await P.nextFrame(1500))) return { ok: false, text: `camera: no frames for 1.5 s (stream frozen or disconnected), not searching blind. ${poseText(io.pose())}` };
      const maxRate = 55 / (4 * Math.max(0.05, P.frameDt || 0.15));
      let level = P.backend.name.startsWith('yolox') ? 2 : 3;
      while (level > 1 && io.model.spin[level] > maxRate) level--;
      // the scan speed must really be this slow (the detector needs several frames per object), and
      // the firmware level may have been changed behind our back (phone page, 'J' reset): re-home it
      io.level = null;
      let prev = io.pose().yaw;
      await io.spin(dir, level);
      try {
        const st = {};
        // stall watchdog: on grass / gravel / sand the slowest spin level may not overcome rolling
        // resistance; if the car turns at under a third of the model rate, step the level up
        let wT = Date.now(), wTurned = 0;
        while (turned < 380) {
          await io.nextSample(); check(ctx);
          const p = io.pose();
          reflex(ctx, p, null, st);
          turned += sgn * wrapDeg(p.yaw - prev); prev = p.yaw;
          if (Date.now() - wT > 800) {
            const rate = (turned - wTurned) / ((Date.now() - wT) / 1000);
            if (rate < io.model.spin[level] / 3 && level < 5) { level++; await io.spin(dir, level); ctx.emit && ctx.emit({ type: 'spin_stall', rate: Math.round(rate), level }); }
            wT = Date.now(); wTurned = turned;
          }
          if ((v = P.best(m, { maxAgeMs: 500 }))) break;
          // the camera can also die in the middle of the scan: turning on blind proves nothing
          if (performance.now() - P.last.t > 1500) throw new Reflex('camera: no frames for 1.5 s during the scan (stream frozen or disconnected): stopped');
        }
      } finally { await io.stop(); }
      await settle(ctx);
    } else if (!v) { // no odometry: turn in steps and look
      while (!v && turned < 360) { await turnBy(ctx, sgn * 40, 6); turned += 40; for (let i = 0; i < 3; i++) await P.nextFrame(); check(ctx); v = P.best(m, { maxAgeMs: 600 }); }
    }
    if (!v) return { ok: false, text: `"${label}" not found after turning ${Math.round(turned)}° (${P.backend.name}). ${poseText(io.pose())}` };
    // face it: bearing from the track's world position (frames may lag the turn), then refine
    for (let i = 0; i < 2; i++) {
      v = P.best(m, { maxAgeMs: 3000 }) || v;
      if (Math.abs(v.bearingDeg) <= 4 || a.face === false) break;
      await turnToHeading(ctx, io.pose().yaw + v.bearingDeg, 4);
      await P.nextFrame(); await P.nextFrame();
    }
    v = P.best(m, { maxAgeMs: 3000 }) || v;
    return { ok: true, text: `found ${objLine(v)} in ${((Date.now() - t0) / 1000).toFixed(2)} s (${P.backend.name}). ${poseText(io.pose())}`, data: { object: v } };
  } finally { P.stop(); }
}

// drive up to an object and stop `gap` metres in front of it: aim at the tracked object, drive
// while the detector keeps updating its position, re-aim when it drifts sideways; the last
// centimetres use the front ToF (the camera loses the object's bottom edge below ~0.35 m)
const camF = (P) => (P.cam && P.cam.forward) || 0.13;
// an object that dropped out of the detector's view: distance / bearing from its last tracked
// world position and the current pose (instead of the frozen values of its last sighting)
function fromTrack(io, P, o) {
  if (!o || o.x == null) return o;
  const p = io.pose(), y = p.yaw * Math.PI / 180, cf = camF(P);
  const dx = o.x - (p.x + cf * Math.cos(y)), dz = o.z - (p.z - cf * Math.sin(y));
  const depth = Math.max(0, (o.centerDistance || 0) - (o.distance || 0));
  return { ...o, distance: +Math.max(0.05, Math.hypot(dx, dz) - depth).toFixed(2), bearingDeg: +wrapDeg(Math.atan2(-dz, dx) * 180 / Math.PI - p.yaw).toFixed(1), fromTrack: true };
}
async function approach(ctx, a) {
  const io = ctx.io, P = io.perception;
  const label = a.label || a.object || a.target;
  if (!label) throw new Error('label required');
  const m = matcher(label);
  const gap = Math.max(0.08, +(a.gap ?? a.distance ?? 0.25));
  const t0 = Date.now();
  const tolFor = (d) => Math.max(3, Math.min(10, Math.atan2(0.05, Math.max(0.1, d)) * 180 / Math.PI));
  P.start();
  try {
    if (!(await P.nextFrame(1500))) return { ok: false, text: `camera: no frames for 1.5 s (stream frozen or disconnected), not driving blind. ${poseText(io.pose())}` };
    let v = P.best(m, { maxAgeMs: 1500 });
    if (!v) { const f = await find(ctx, { label }); if (!f.ok) return f; v = f.data.object; }
    let why = '';
    for (let leg = 0; leg < 6 && !why; leg++) {
      v = P.best(m, { maxAgeMs: 4000 }) || fromTrack(io, P, v);
      if (Math.abs(v.bearingDeg) > tolFor(v.distance)) await turnToHeading(ctx, io.pose().yaw + v.bearingDeg, tolFor(v.distance));
      v = P.best(m, { maxAgeMs: 4000 }) || fromTrack(io, P, v);
      const p0 = io.pose();
      if (v.distance - gap < 0.04 || (p0.tof != null && p0.tof <= gap + 0.03)) { why = 'arrived'; break; }
      const level = Math.min(io.maxLevelForLink(), autoLevel(v.distance - gap));
      const st = {};
      let reaim = false;
      const legD = v.distance, legP = { x: p0.x, z: p0.z };
      await io.drive('forward', level);
      try {
        for (;;) {
          await io.nextSample(); check(ctx);
          const p = io.pose();
          if (p.estimated && io.odo) throw new Reflex('odometry lost (no pose samples): stopped');
          const coast = Math.max(0, p.vf) * (coastLin(io, `${level}:forward`) + io.extraLagS());
          if (p.tof != null && p.tof <= gap + coast) { why = 'tof'; break; }
          if (p.blocked) { st.b = st.b || Date.now(); if (Date.now() - st.b > 300) { why = 'blocked'; break; } } else st.b = 0;
          const cur = P.best(m, { maxAgeMs: 4000 });
          // out of view: the remaining distance from the tracked position and odometry, so a stale
          // sighting cannot let the car drive on past the object
          v = cur || fromTrack(io, P, v);
          if (v.distance - gap <= coast) { why = 'arrived'; break; }
          // a wrong range (occluded or cut-off box) must not send the car far past where it should be
          if (Math.hypot(p.x - legP.x, p.z - legP.z) > legD * 1.3 + 0.5) { why = 'overshoot'; break; }
          if (cur && cur.distance > 0.5 && Math.abs(cur.bearingDeg) > Math.max(8, 2 * tolFor(cur.distance))) { reaim = true; break; }
          if (Date.now() - t0 > 20000) { why = 'timeout'; break; }
        }
      } finally { await io.stop(); }
      await settle(ctx);
      if (!reaim && !why) why = 'arrived';
    }
    // end facing it (the last legs may stop a few degrees off-axis)
    let last = P.best(m, { maxAgeMs: 4000 }) || fromTrack(io, P, v);
    if (last && why !== 'blocked' && Math.abs(last.bearingDeg) > 5) {
      await turnToHeading(ctx, io.pose().yaw + last.bearingDeg, 3);
      await P.nextFrame(); last = P.best(m, { maxAgeMs: 4000 }) || fromTrack(io, P, last);
    }
    const p = io.pose();
    const ok = why !== 'timeout' && why !== 'blocked' && why !== 'overshoot';
    return { ok, text: `${ok ? 'at' : why.toUpperCase() + ' near'} ${label}: ${last ? objLine(last) : 'lost from view'}, front gap ${p.tof == null ? '?' : f2(p.tof) + ' m'} in ${((Date.now() - t0) / 1000).toFixed(2)} s. ${poseText(p)}`, data: last ? { object: last } : undefined };
  } finally { P.stop(); }
}

async function snapshot(ctx) {
  const jpg = await ctx.io.snapshot();
  return { ok: true, text: `camera image (${jpg.length} bytes) attached.`, image: jpg.toString('base64') };
}

async function state(ctx) {
  const p = ctx.io.pose();
  return { ok: true, text: `${poseText(p)}, speed ${f2(p.speed)} m/s, front obstacle ${frontText(p)}${p.blocked ? ', BLOCKED' : ''}${p.contacts && p.contacts.length ? ', touching ' + p.contacts.join(', ') : ''}.` };
}

// --------------------------------------------------------------- registry
// args: compact signature shown to the LLM
const SKILLS = {
  move: { run: move, motion: true, args: 'direction (forward|backward|left|right|forward_left|forward_right|backward_left|backward_right), distance (m) or seconds, speed? (1-9)', doc: 'translate without turning (mecanum: left/right strafe sideways). Closed loop on distance; stops itself if something is closer than the safety distance ahead.' },
  turn: { run: turn, motion: true, args: 'degrees (+ left / counter-clockwise, - right)', doc: 'rotate in place by an angle, ±3°.' },
  turn_to: { run: turnTo, motion: true, args: 'heading (deg, absolute; 0 = initial forward, + left)', doc: 'rotate in place to an absolute heading.' },
  go_to: { run: goTo, motion: true, args: 'x, z (m, world; x = initial forward, z = initial right), heading? (deg)', doc: 'drive to a point without turning (sideways/diagonal as needed), optionally face a heading at the end.' },
  find: { run: find, motion: true, args: 'label (COCO class: sports ball, chair, couch, tv, bottle, cup, potted plant, teddy bear, dog, dining table, person ...), direction? (left|right)', doc: 'spin slowly while the camera detector runs until the object is seen in 2+ frames, then face it. Returns its estimated distance/bearing (monocular estimate, ±10-20%).' },
  approach: { run: approach, motion: true, args: 'label, gap? (m, default 0.25)', doc: 'find + face + drive up to the object and stop `gap` metres in front of it.' },
  look: { run: look, motion: false, args: '', doc: 'what the camera detector recognises now (COCO classes) with estimated distance/bearing; it can miss or confuse objects. Plus pose and front obstacle distance.' },
  snapshot: { run: snapshot, motion: false, args: '', doc: 'camera JPEG (only useful to a vision model).' },
  state: { run: state, motion: false, args: '', doc: 'pose, speed, obstacle ahead, blocked/contacts.' },
  stop: { run: stop, motion: true, args: '', doc: 'stop the motors.' },
  wait: { run: wait, motion: false, args: 'seconds', doc: 'do nothing for a while.' },
};

// run one skill with guards.  Returns { ok, text, ... }; never throws except on abort.
async function runSkill(ctx, name, args = {}) {
  const s = SKILLS[name];
  if (!s) return { ok: false, text: `unknown skill "${name}"` };
  const t0 = performance.now();
  try {
    const r = await s.run(ctx, args);
    r.ms = Math.round(performance.now() - t0);
    return r;
  } catch (e) {
    if (s.motion) { try { await ctx.io.stop(); } catch { /* ignore */ } }
    if (e instanceof SkillAbort) throw e;
    const p = ctx.io.pose();
    const kind = e instanceof Reflex ? 'REFLEX STOP' : 'ERROR';
    return { ok: false, reflex: e instanceof Reflex, text: `${kind}: ${e.message}. ${poseText(p)}`, ms: Math.round(performance.now() - t0) };
  }
}

function catalog() {
  return Object.entries(SKILLS).map(([k, s]) => `- ${k}(${s.args}): ${s.doc}`).join('\n');
}

module.exports = { SKILLS, runSkill, catalog, SkillAbort, labelMatches, learn, poseText, loadLearned, saveLearned };
