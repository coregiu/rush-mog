'use strict';
// Onboard perception: camera frames -> 2-D detections -> monocular range/bearing -> world-frame
// tracks.  The skills only ever see what comes out of here; the car never gets true
// positions of objects.
//
// Backends (same output: label + score + 2-D box per frame; range/bearing are always computed
// by monoRange() from the box and the camera geometry):
//   yolox   YOLOX-tiny/nano on the real JPEG frames from the camera stream (real car; also works
//           in the simulator, limited by how realistic the rendered objects look)
//   simcam  simulator-only stand-in for a detector: the renderer's 2-D silhouette box of each
//           labelled object, passed through a sensor model: occluded / small / far objects are
//           missed, boxes jitter, occasional class confusion and false positives.  No distance,
//           bearing or world position is passed through.
const { Detector, monoRange, COCO, PRIOR, DEFAULT_CAMERA } = require('./detector');
const { wrapDeg } = require('../car_io');

const COCO_SET = new Set(COCO);
const CONFUSE = { cup: ['bottle', 'vase'], bottle: ['cup', 'vase'], couch: ['chair', 'bed'], chair: ['couch', 'bench'],
  dog: ['teddy bear', 'cat'], 'teddy bear': ['dog'], 'sports ball': ['clock', 'vase'], tv: ['laptop'], 'potted plant': ['vase'] };
const FP_CLASSES = ['chair', 'cup', 'bottle', 'vase', 'clock', 'book', 'remote', 'suitcase', 'handbag'];

class Rng { constructor(s = 7) { this.s = s >>> 0; } next() { this.s = (this.s * 1664525 + 1013904223) >>> 0; return this.s / 4294967296; }
  gauss() { const u = Math.max(1e-9, this.next()), v = this.next(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); } }

// ------------------------------------------------------------------ backends
class YoloxBackend {
  constructor(io, opt) { this.io = io; this.opt = opt; this.name = 'yolox'; }
  async init() { this.det = await Detector.load({ model: this.opt.model, minScore: this.opt.minScore, camera: this.opt.camera }); this.name = this.det.name; }
  async frame() {
    const f = await this.io.frames.next(500);          // a frame received after this call
    const r = await this.det.detect(f.jpg);
    return { w: r.w, h: r.h, tCapture: f.tCapture, inferMs: r.ms, dets: r.objects.map(o => ({ label: o.label, score: o.score, bbox: o.bbox })) };
  }
}

class SimcamBackend {
  constructor(io, opt) { this.io = io; this.opt = opt; this.name = 'simcam'; this.rng = new Rng(opt.seed || 7); }
  async init() { if (!this.io.sim) throw new Error('simcam backend needs the simulator'); }
  async frame() {
    const t0 = performance.now();
    const r = await (await fetch(`${this.io.sim}/api/detect?model=none`)).json();
    const t1 = performance.now();
    if (r.error) throw new Error(r.error);
    const [w, h] = r.size || [320, 240];
    const rng = this.rng, dets = [];
    for (const g of r.groundTruth || []) {
      const b = g.bboxTight || g.bbox;
      if (!b || !COCO_SET.has(g.label)) continue;      // e.g. "cardboard box": no such COCO class
      // detection probability: needs enough pixels and to be mostly unoccluded; edge-cut objects are harder
      const px = Math.sqrt(b[2] * b[3]);                  // detectors care about area more than the narrow side
      const edge = (b[0] <= 1 || b[0] + b[2] >= w - 1) ? 0.75 : 1;
      const p = 0.93 * clamp01((px - 9) / 20) * clamp01((g.visible - 0.25) / 0.5) * edge;
      if (rng.next() >= p) continue;
      const j = (sz) => rng.gauss() * (0.04 * sz + 1);
      let x0 = b[0] + j(b[2]), y0 = b[1] + j(b[3]), x1 = b[0] + b[2] + j(b[2]), y1 = b[1] + b[3] + j(b[3]);
      x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(w, x1); y1 = Math.min(h, y1);
      if (x1 - x0 < 3 || y1 - y0 < 3) continue;
      let label = g.label;
      if (CONFUSE[label] && rng.next() < 0.04) label = CONFUSE[label][Math.floor(rng.next() * CONFUSE[label].length)];
      dets.push({ label, score: +(0.35 + 0.6 * p * (0.6 + 0.4 * rng.next())).toFixed(2), bbox: [x0, y0, x1 - x0, y1 - y0].map(Math.round) });
    }
    if (rng.next() < 0.04) { // a spurious detection now and then
      const bw = 12 + rng.next() * 40, bh = 12 + rng.next() * 40;
      dets.push({ label: FP_CLASSES[Math.floor(rng.next() * FP_CLASSES.length)], score: +(0.36 + 0.12 * rng.next()).toFixed(2),
        bbox: [Math.round(rng.next() * (w - bw)), Math.round(h * 0.25 + rng.next() * (h * 0.6 - bh)), Math.round(bw), Math.round(bh)] });
    }
    // the frame was rendered right after the request reached the simulator; ageMs covers extra
    // delivery delay (camera fault injection), like a timestamped camera frame
    const tCapture = r.ageMs != null ? Math.max(t0, t1 - r.ageMs) : (t0 + t1) / 2;
    return { w, h, tCapture, inferMs: 0, dets };
  }
}
const clamp01 = (v) => Math.max(0, Math.min(1, v));

// ------------------------------------------------------------------ perception
class Perception {
  constructor(io, opt = {}) {
    this.io = io;
    this.cam = { ...DEFAULT_CAMERA, ...(opt.camera || {}) };
    this.opt = opt;
    this.tracks = [];          // {id, label, x, z (centre, world), nx, nz (near point), hits, misses, firstSeen, lastSeen, score, method}
    this.nextId = 1;
    this.backendName = null;
    this.backend = null;
    this.last = null;          // last frame summary
    this.loop = null;
    this.listeners = new Set();
  }

  async setBackend(name) {
    // the car as sold has only its pictures: simcam (asks the renderer) is out, however it is selected
    const legacy = this.io.carMode === 'legacy';
    if (!name || name === 'auto') name = this.io.sim && !legacy ? 'simcam' : 'yolox';
    if (name === 'simcam' && legacy) throw new Error('simcam reads the renderer; in legacy mode only yolox (camera pictures) is allowed');
    const B = name === 'simcam' ? SimcamBackend : name === 'yolox' ? YoloxBackend : null;
    if (!B) throw new Error('unknown perception backend ' + name);
    const b = new B(this.io, this.opt);
    await b.init();
    this.backend = b; this.backendName = name;
    this.tracks = [];
    return b.name;
  }

  // one frame: detect, range, update tracks.  Returns the objects seen in THIS frame.
  async observe() {
    if (!this.backend) await this.setBackend(this.opt.backend);
    const f = await this.backend.frame();
    const pose = this.io.poseAt(f.tCapture);
    const seen = [];
    for (const d of f.dets) {
      const box = [d.bbox[0], d.bbox[1], d.bbox[0] + d.bbox[2], d.bbox[1] + d.bbox[3]];
      const r = monoRange(d.label, box, f.w, f.h, this.cam);
      // world positions from the pose at capture time (the car may have moved/turned since)
      const y = pose.yaw * Math.PI / 180, cx = pose.x + this.cam.forward * Math.cos(y), cz = pose.z - this.cam.forward * Math.sin(y);
      const a = (pose.yaw + r.bearingDeg) * Math.PI / 180;
      seen.push({ ...d, ...r, x: cx + r.centerDistance * Math.cos(a), z: cz - r.centerDistance * Math.sin(a),
        nx: cx + r.distance * Math.cos(a), nz: cz - r.distance * Math.sin(a) });
    }
    this.update(seen, pose, f);
    const now = performance.now();
    // time between processed frames (detector + camera + link), smoothed: the scan speed depends on it
    if (this.last && now - this.last.t < 3000) this.frameDt = this.frameDt ? this.frameDt * 0.7 + 0.3 * (now - this.last.t) / 1000 : (now - this.last.t) / 1000;
    this.last = { t: now, backend: this.backend.name, inferMs: f.inferMs, n: seen.length, frameAgeMs: Math.round(now - f.tCapture), fps: this.frameDt ? +(1 / this.frameDt).toFixed(1) : null };
    for (const fn of this.listeners) fn(this.last);
    return { objects: this.visibleTracks(), frame: this.last, raw: seen };
  }

  update(seen, pose, f) {
    const now = performance.now();
    const used = new Set();
    for (const s of seen) {
      if (s.topClipped) {
        // no usable range: only confirms a track of that class in the same direction
        let best = null, bd = 8;
        for (const t of this.tracks) {
          if (used.has(t) || t.label !== s.label) continue;
          const e = Math.abs(wrapDeg(this.relative(t, pose).bearingDeg - s.bearingDeg));
          if (e < bd) { bd = e; best = t; }
        }
        if (best) { best.hits++; best.misses = 0; best.lastSeen = now; used.add(best); }
        continue;
      }
      let best = null, bd = Infinity;
      for (const t of this.tracks) {
        if (used.has(t) || t.label !== s.label) continue;
        const d = Math.hypot(t.x - s.x, t.z - s.z), gate = Math.max(0.35, 0.25 * s.centerDistance);
        if (d < gate && d < bd) { bd = d; best = t; }
      }
      if (best) {
        // smooth the monocular range noise; a box cut off at the image bottom (object right in
        // front of the camera) has no usable range, so it only confirms the object is still there
        const k = s.clipped && best.hits >= 2 ? 0 : best.hits < 3 ? 0.5 : 0.35;
        for (const key of ['x', 'z', 'nx', 'nz']) best[key] += k * (s[key] - best[key]);
        best.hits++; best.misses = 0; best.lastSeen = now; best.score = Math.max(best.score * 0.8, s.score); best.method = s.method; best.clipped = s.clipped;
        used.add(best);
      } else {
        const t = { id: `${s.label.replace(/ /g, '_')}#${this.nextId++}`, label: s.label, x: s.x, z: s.z, nx: s.nx, nz: s.nz,
          hits: 1, misses: 0, firstSeen: now, lastSeen: now, score: s.score, method: s.method, clipped: s.clipped };
        this.tracks.push(t); used.add(t);
      }
    }
    // tracks that should be in view but were not detected
    for (const t of this.tracks) {
      if (used.has(t)) continue;
      const rel = this.relative(t, pose);
      // (signs and other raised objects leave the top of the frame up close: not a miss)
      const raised = PRIOR[t.label] && PRIOR[t.label].floor === false;
      if (Math.abs(rel.bearingDeg) < 24 && rel.distance > (raised ? 6 : 0.4) && rel.distance < 5) t.misses++;
    }
    this.tracks = this.tracks.filter(t => (t.hits >= 2 ? t.misses < 6 : t.misses < 2) && now - t.lastSeen < (t.hits >= 2 ? 20000 : 1500));
  }

  // distance / bearing of a track from the camera at `pose` (default: now)
  relative(t, pose = this.io.pose()) {
    const y = pose.yaw * Math.PI / 180, cx = pose.x + this.cam.forward * Math.cos(y), cz = pose.z - this.cam.forward * Math.sin(y);
    const dx = t.x - cx, dz = t.z - cz, nx = t.nx - cx, nz = t.nz - cz;
    return { distance: +Math.hypot(nx, nz).toFixed(2), centerDistance: +Math.hypot(dx, dz).toFixed(2),
      bearingDeg: +wrapDeg(Math.atan2(-dz, dx) * 180 / Math.PI - pose.yaw).toFixed(1) };
  }
  view(t) {
    return { id: t.id, label: t.label, ...this.relative(t), score: +t.score.toFixed(2), confirmed: t.hits >= 2, hits: t.hits,
      ageMs: Math.round(performance.now() - t.lastSeen), method: t.method, x: +t.x.toFixed(2), z: +t.z.toFixed(2) };
  }
  // tracks seen in the last frame
  visibleTracks() { return this.tracks.filter(t => t.misses === 0 && performance.now() - t.lastSeen < 400).map(t => this.view(t)).sort((a, b) => a.distance - b.distance); }
  // best track for a label (confirmed first, then closest)
  best(match, { confirmed = true, maxAgeMs = 3000 } = {}) {
    const now = performance.now();
    const c = this.tracks.filter(t => match(t.label, t.id) && (!confirmed || t.hits >= 2) && now - t.lastSeen <= maxAgeMs).map(t => this.view(t));
    return c.sort((a, b) => (b.confirmed - a.confirmed) || (a.distance - b.distance))[0] || null;
  }

  // run observe() back to back (while a skill needs a stream of detections)
  start() {
    if (this.loop) { this.loop.refs++; return; }
    const st = { refs: 1, stop: false };
    this.loop = st;
    (async () => {
      while (!st.stop) {
        try { await this.observe(); } catch { await new Promise(r => setTimeout(r, 100)); }
      }
    })();
  }
  stop() { if (this.loop && --this.loop.refs <= 0) { this.loop.stop = true; this.loop = null; } }
  // resolve on the next processed frame
  nextFrame(timeoutMs = 1000) {
    return new Promise((r) => {
      const f = (x) => { this.listeners.delete(f); clearTimeout(to); r(x); };
      const to = setTimeout(() => f(null), timeoutMs);
      this.listeners.add(f);
    });
  }
}

module.exports = { Perception, PRIOR };
