'use strict';
// Onboard object detector: YOLOX (Megvii, Apache-2.0, COCO 80 classes) through onnxruntime-node
// on the camera JPEG, plus monocular ranging from the camera geometry.  Same code for the
// simulator and the real car: it only sees the image the OV2640 produces.
//
//   const det = await Detector.load({ model: 'agent/models/yolox_nano.onnx' });
//   const r = await det.detect(jpegBuffer)  -> { w, h, ms, objects: [{label, score, bbox, ...range}] }
const fs = require('fs');
const path = require('path');
const ort = require('onnxruntime-node');
const jpeg = require('jpeg-js');

const COCO = ['person', 'bicycle', 'car', 'motorcycle', 'airplane', 'bus', 'train', 'truck', 'boat', 'traffic light', 'fire hydrant',
  'stop sign', 'parking meter', 'bench', 'bird', 'cat', 'dog', 'horse', 'sheep', 'cow', 'elephant', 'bear', 'zebra', 'giraffe', 'backpack',
  'umbrella', 'handbag', 'tie', 'suitcase', 'frisbee', 'skis', 'snowboard', 'sports ball', 'kite', 'baseball bat', 'baseball glove',
  'skateboard', 'surfboard', 'tennis racket', 'bottle', 'wine glass', 'cup', 'fork', 'knife', 'spoon', 'bowl', 'banana', 'apple',
  'sandwich', 'orange', 'broccoli', 'carrot', 'hot dog', 'pizza', 'donut', 'cake', 'chair', 'couch', 'potted plant', 'bed',
  'dining table', 'toilet', 'tv', 'laptop', 'mouse', 'remote', 'keyboard', 'cell phone', 'microwave', 'oven', 'toaster', 'sink',
  'refrigerator', 'book', 'clock', 'vase', 'scissors', 'teddy bear', 'hair drier', 'toothbrush'];

// Typical real-world size (m) for ranging when the floor contact is not visible:
// h = height, d = depth along the line of sight (to estimate the centre from the near face),
// floor = normally stands on the floor (ground-plane ranging valid); round = touches the floor
// under its centre (a ball), so the floor point is the centre, not the near face.
const PRIOR = {
  'sports ball': { h: 0.22, d: 0.22, floor: true, round: true }, chair: { h: 0.85, d: 0.45, floor: true }, couch: { h: 0.8, d: 0.85, floor: true },
  tv: { h: 0.6, d: 0.08, floor: false }, bottle: { h: 0.25, d: 0.07, floor: false }, cup: { h: 0.1, d: 0.08, floor: false },
  'potted plant': { h: 0.5, d: 0.3, floor: true }, 'teddy bear': { h: 0.35, d: 0.25, floor: true }, dog: { h: 0.5, d: 0.3, floor: true },
  cat: { h: 0.3, d: 0.3, floor: true }, person: { h: 1.65, d: 0.3, floor: true }, 'dining table': { h: 0.75, d: 0.8, floor: true },
  bed: { h: 0.5, d: 1.5, floor: true },
  'fire hydrant': { h: 0.72, d: 0.3, floor: true }, 'stop sign': { h: 0.76, w: 0.76, d: 0.05, floor: false }, bird: { h: 0.2, d: 0.3, floor: true }, suitcase: { h: 0.6, d: 0.25, floor: true }, backpack: { h: 0.45, d: 0.2, floor: true },
  bench: { h: 0.8, d: 0.5, floor: true }, toilet: { h: 0.75, d: 0.6, floor: true }, refrigerator: { h: 1.7, d: 0.7, floor: true },
};

// OV2640 on Rush-MOG (hub/lib/car_model.js): 16.5 cm above the floor, 13 cm ahead of the car
// centre, pitched 6° down, vertical FOV 42.6° at 4:3.  Real car: measure and pass your own.
const DEFAULT_CAMERA = { height: 0.165, forward: 0.13, pitchDeg: -6, vfovDeg: 42.6 };

class Detector {
  static async load(opt = {}) {
    const d = new Detector();
    d.modelPath = opt.model || Detector.defaultModel();
    if (!fs.existsSync(d.modelPath)) throw new Error(`detector model not found: ${d.modelPath} (node agent/vision/get_model.js)`);
    d.session = await ort.InferenceSession.create(d.modelPath, { intraOpNumThreads: opt.threads || 2, graphOptimizationLevel: 'all' });
    d.inputName = d.session.inputNames[0];
    const dims = d.session.inputMetadata && d.session.inputMetadata[0] && d.session.inputMetadata[0].shape;
    d.size = (dims && typeof dims[2] === 'number') ? dims[2] : (opt.size || 416);
    d.cam = { ...DEFAULT_CAMERA, ...(opt.camera || {}) };
    d.minScore = opt.minScore ?? 0.35;
    d.strides = [8, 16, 32];
    d.grids = d.makeGrids();
    return d;
  }
  static defaultModel() {
    const dir = path.join(__dirname, '..', 'models');
    for (const f of ['yolox_tiny.onnx', 'yolox_nano.onnx']) if (fs.existsSync(path.join(dir, f))) return path.join(dir, f);
    return path.join(dir, 'yolox_nano.onnx');
  }
  get name() { return path.basename(this.modelPath, '.onnx'); }

  makeGrids() {
    const g = [];
    for (const s of this.strides) {
      const n = Math.floor(this.size / s);
      for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) g.push([x, y, s]);
    }
    return g;
  }

  // JPEG -> letterboxed BGR float NCHW (YOLOX: raw 0..255, pad 114, image at top-left)
  preprocess(jpg) {
    const img = jpeg.decode(jpg, { useTArray: true, formatAsRGBA: true });
    const S = this.size, r = Math.min(S / img.width, S / img.height);
    const nw = Math.round(img.width * r), nh = Math.round(img.height * r);
    const t = new Float32Array(3 * S * S).fill(114);
    const plane = S * S;
    for (let y = 0; y < nh; y++) {
      const sy = Math.min(img.height - 1, Math.floor(y / r));
      for (let x = 0; x < nw; x++) {
        const sx = Math.min(img.width - 1, Math.floor(x / r));
        const i = (sy * img.width + sx) * 4, o = y * S + x;
        t[o] = img.data[i + 2]; t[plane + o] = img.data[i + 1]; t[2 * plane + o] = img.data[i]; // B, G, R
      }
    }
    return { tensor: new ort.Tensor('float32', t, [1, 3, S, S]), r, w: img.width, h: img.height };
  }

  async detect(jpg, opt = {}) {
    const t0 = performance.now();
    const { tensor, r, w, h } = this.preprocess(jpg);
    const out = await this.session.run({ [this.inputName]: tensor });
    const o = out[this.session.outputNames[0]];
    const data = o.data, n = o.dims[1], k = o.dims[2], nc = k - 5;
    const minScore = opt.minScore ?? this.minScore;
    const cands = [];
    for (let i = 0; i < n; i++) {
      const b = i * k, obj = data[b + 4];
      if (obj < minScore) continue;
      let best = 0, cls = -1;
      for (let c = 0; c < nc; c++) { const v = data[b + 5 + c]; if (v > best) { best = v; cls = c; } }
      const score = obj * best;
      if (score < minScore) continue;
      const [gx, gy, s] = this.grids[i];
      const cx = (data[b] + gx) * s / r, cy = (data[b + 1] + gy) * s / r;
      const bw = Math.exp(data[b + 2]) * s / r, bh = Math.exp(data[b + 3]) * s / r;
      const x0 = Math.max(0, cx - bw / 2), y0 = Math.max(0, cy - bh / 2), x1 = Math.min(w, cx + bw / 2), y1 = Math.min(h, cy + bh / 2);
      if (x1 - x0 < 2 || y1 - y0 < 2) continue;
      cands.push({ cls, score, box: [x0, y0, x1, y1] });
    }
    const keep = nms(cands, 0.45);
    const objects = keep.map(c => ({
      label: COCO[c.cls] || String(c.cls), score: +c.score.toFixed(3),
      bbox: [Math.round(c.box[0]), Math.round(c.box[1]), Math.round(c.box[2] - c.box[0]), Math.round(c.box[3] - c.box[1])],
      ...this.range(COCO[c.cls], c.box, w, h),
    }));
    return { w, h, ms: Math.round(performance.now() - t0), model: this.name, objects };
  }

  range(label, box, w, h) { return monoRange(label, box, w, h, this.cam); }
}

// Monocular range + bearing for a box [x0,y0,x1,y1] in an image of w x h.
//  - floor objects whose bottom edge is visible: intersect the ray through the bottom-centre
//    pixel with the floor (camera height + pitch known) -> distance to the near contact point
//  - otherwise: pinhole size prior (typical height of the class)
// distance = horizontal distance camera -> near face (what you drive to);
// centerDistance = + half the typical depth (to place it on a map).
function monoRange(label, box, w, h, cam = DEFAULT_CAMERA) {
  const f = (h / 2) / Math.tan(cam.vfovDeg * Math.PI / 360);
  const cx = w / 2, cy = h / 2;
  const pitch = -cam.pitchDeg * Math.PI / 180; // + = looking down
  const u = (box[0] + box[2]) / 2;
  const prior = PRIOR[label] || { h: 0.4, d: 0.3, floor: false };
  const clipped = box[3] >= h - 2;
  const dx = (u - cx) / f;
  let fwdH = null, method = 'size';
  if (prior.floor && !clipped) {
    const dy = (box[3] - cy) / f;     // camera ray (x right, y down, z forward = 1), rotated by the pitch
    const fwd = Math.cos(pitch) - dy * Math.sin(pitch), down = Math.sin(pitch) + dy * Math.cos(pitch);
    if (down > 0.02 && cam.height / down * fwd < 8) { fwdH = cam.height / down * fwd; method = 'floor'; }
  }
  // a box cut off at the top (a tall sign seen from close up) is too short for the height prior:
  // use the width prior if the class has one (round signs), else flag it (no usable range)
  let topClipped = false;
  if (fwdH == null && box[1] <= 0.03 * h) {
    if (prior.w && box[0] > 1 && box[2] < w - 1) { fwdH = prior.w * f / Math.max(1, box[2] - box[0]); method = 'width'; }
    else topClipped = true;
  }
  if (fwdH == null) {
    fwdH = prior.h * f / Math.max(1, box[3] - box[1]); // pinhole, along the optical axis
    if (clipped && prior.floor) { // bottom cut off: it is closer than the lowest visible floor point
      const minFloor = cam.height / Math.tan(pitch + cam.vfovDeg * Math.PI / 360);
      if (fwdH > minFloor) { fwdH = minFloor; method = 'near'; }
    }
  }
  const lateral = fwdH * dx;                       // + = right
  const dist = Math.hypot(fwdH, lateral);
  const bearingDeg = Math.atan2(-lateral, fwdH) * 180 / Math.PI; // + = left
  const atCentre = prior.round && method === 'floor';
  const near = atCentre ? dist - prior.d / 2 : dist, centre = atCentre ? dist : dist + prior.d / 2;
  return { distance: +Math.max(0.05, near).toFixed(2), centerDistance: +centre.toFixed(2), bearingDeg: +bearingDeg.toFixed(1), method, clipped, topClipped };
}

function iou(a, b) {
  const x0 = Math.max(a[0], b[0]), y0 = Math.max(a[1], b[1]), x1 = Math.min(a[2], b[2]), y1 = Math.min(a[3], b[3]);
  const inter = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter + 1e-9);
}
function nms(c, thr) {
  c.sort((a, b) => b.score - a.score);
  const keep = [];
  for (const x of c) if (!keep.some(k => k.cls === x.cls && iou(k.box, x.box) > thr)) keep.push(x);
  return keep.slice(0, 30);
}

module.exports = { Detector, monoRange, COCO, PRIOR, DEFAULT_CAMERA };
