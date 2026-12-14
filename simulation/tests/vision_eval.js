#!/usr/bin/env node
'use strict';
// Score the onboard detector (agent/vision) against the simulator's ground truth.
// Ground truth is used ONLY here, never to drive the car.
//
//   node tests/vision_eval.js [--backend yolox|simcam] [--n 60] [--model agent/models/yolox_tiny.onnx] [--seed 1] [--min-score 0.35]
//
// For N random car poses in the living room: render the camera image, run the detector,
// match detections to labelled objects in view (same COCO class, box centre inside the true
// box, object at least half unoccluded) and report recall / precision per class and the
// error of the monocular range and bearing.  Writes tests/vision_eval.json.
const fs = require('fs');
const path = require('path');
const { Detector, monoRange } = require('../agent/vision/detector');
const { Perception } = require('../agent/vision/perception');

const H = process.env.SIM_URL || 'http://127.0.0.1:8000';
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const N = +opt('--n', 60), SEED = +opt('--seed', 1), MIN = +opt('--min-score', 0.35);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const post = (p, b) => fetch(H + p, { method: 'POST', body: JSON.stringify(b || {}) }).then(r => r.json());

let s = SEED;
const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };

function inside(det, gt) {
  const cx = det.bbox[0] + det.bbox[2] / 2, cy = det.bbox[1] + det.bbox[3] / 2;
  const [x, y, w, h] = gt.bboxTight || gt.bbox;
  return cx >= x - 4 && cx <= x + w + 4 && cy >= y - 4 && cy <= y + h + 4;
}
const q = (a, p) => { if (!a.length) return null; const v = [...a].sort((x, y) => x - y); return +v[Math.min(v.length - 1, Math.floor(p * v.length))].toFixed(3); };

async function evaluate({ n = N, model, minScore = MIN, backend = 'yolox', log = console.log } = {}) {
  let det, sim;
  if (backend === 'yolox') det = await Detector.load({ model, minScore });
  else { sim = new Perception({ sim: H }, { seed: SEED }); await sim.setBackend('simcam'); }
  const name = det ? det.name : 'simcam';
  const scene = (await (await fetch(H + '/api/scene')).json()).scene;
  if (scene.name !== 'living_room') { await post('/api/scene', { name: 'living_room' }); await sleep(500); }
  const cls = {};
  const C = (l) => (cls[l] = cls[l] || { tp: 0, fn: 0, fp: 0, rangeErr: [], relErr: [], bearErr: [], methods: {} });
  let frames = 0;
  const msList = [];
  for (let i = 0; i < n; i++) {
    const x = -2.6 + rnd() * 5.2, z = -2.0 + rnd() * 4.0, yawDeg = rnd() * 360 - 180;
    await post('/api/reset', { x, z, yawDeg, scene: true });
    await sleep(350); // settle + fresh frame
    let r;
    if (det) r = await det.detect(Buffer.from(await (await fetch(H + '/api/camera.jpg')).arrayBuffer()));
    else {
      const f = await sim.backend.frame();
      r = { ms: 0, objects: f.dets.map(d => ({ ...d, ...monoRange(d.label, [d.bbox[0], d.bbox[1], d.bbox[0] + d.bbox[2], d.bbox[1] + d.bbox[3]], f.w, f.h) })) };
    }
    const gt = (await (await fetch(H + '/api/detect?model=none')).json()).groundTruth || [];
    msList.push(r.ms);
    frames++;
    const used = new Set();
    for (const g of gt) {
      const m = r.objects.findIndex((d, j) => !used.has(j) && d.label === g.label && inside(d, g));
      if (m >= 0) {
        used.add(m);
        const d = r.objects[m], c = C(g.label);
        c.tp++;
        c.methods[d.method] = (c.methods[d.method] || 0) + 1;
        c.rangeErr.push(Math.abs(d.centerDistance - g.distance));
        c.relErr.push(Math.abs(d.centerDistance - g.distance) / g.distance);
        c.bearErr.push(Math.abs(d.bearingDeg - g.bearingDeg));
      } else if (g.visible >= 0.5 && (g.bboxTight || g.bbox)[2] * (g.bboxTight || g.bbox)[3] >= 150 && /^[a-z ]+$/.test(g.label) && !/box|crate/.test(g.label)) {
        C(g.label).fn++; // a COCO object, mostly unoccluded, not tiny: should have been found
      }
    }
    r.objects.forEach((d, j) => {
      if (used.has(j)) return;
      // a detection of an occluded / tiny true object of the same class is not a false positive
      if (gt.some(g => g.label === d.label && inside(d, g))) return;
      C(d.label).fp++;
    });
    if ((i + 1) % 10 === 0) log(`  ${i + 1}/${n} poses`);
  }
  const rows = Object.entries(cls).map(([label, c]) => ({
    label, tp: c.tp, fn: c.fn, fp: c.fp,
    recall: c.tp + c.fn ? +(c.tp / (c.tp + c.fn)).toFixed(2) : null,
    precision: c.tp + c.fp ? +(c.tp / (c.tp + c.fp)).toFixed(2) : null,
    rangeErrP50: q(c.rangeErr, 0.5), relErrP50: q(c.relErr, 0.5), relErrP90: q(c.relErr, 0.9), bearErrP50: q(c.bearErr, 0.5), methods: c.methods,
  })).sort((a, b) => (b.tp + b.fn) - (a.tp + a.fn));
  const all = Object.values(cls).reduce((a, c) => ({ tp: a.tp + c.tp, fn: a.fn + c.fn, fp: a.fp + c.fp, rel: a.rel.concat(c.relErr), bear: a.bear.concat(c.bearErr) }), { tp: 0, fn: 0, fp: 0, rel: [], bear: [] });
  return {
    at: new Date().toISOString(), model: name, minScore, frames, inferMsP50: q(msList, 0.5),
    recall: +(all.tp / Math.max(1, all.tp + all.fn)).toFixed(2), precision: +(all.tp / Math.max(1, all.tp + all.fp)).toFixed(2),
    rangeRelErrP50: q(all.rel, 0.5), rangeRelErrP90: q(all.rel, 0.9), bearingErrP50: q(all.bear, 0.5), classes: rows,
  };
}

module.exports = { evaluate };

if (require.main === module) {
  evaluate({ model: opt('--model'), backend: opt('--backend', 'yolox') }).then((r) => {
    console.log(`\n${r.model} (score >= ${r.minScore}), ${r.frames} frames, ${r.inferMsP50} ms/frame`);
    console.log(`recall ${r.recall}  precision ${r.precision}  range error p50 ${(r.rangeRelErrP50 * 100).toFixed(0)}% p90 ${(r.rangeRelErrP90 * 100).toFixed(0)}%  bearing error p50 ${r.bearingErrP50}°`);
    console.log('class            TP  FN  FP  recall prec  range p50/p90   bearing  methods');
    for (const c of r.classes) console.log(`${c.label.padEnd(16)} ${String(c.tp).padStart(3)} ${String(c.fn).padStart(3)} ${String(c.fp).padStart(3)}  ${String(c.recall ?? '-').padStart(5)} ${String(c.precision ?? '-').padStart(5)}  ${c.relErrP50 == null ? '      -      ' : `${(c.relErrP50 * 100).toFixed(0).padStart(4)}%/${(c.relErrP90 * 100).toFixed(0).padStart(3)}%`}   ${String(c.bearErrP50 ?? '-').padStart(5)}°  ${JSON.stringify(c.methods)}`);
    fs.writeFileSync(path.join(__dirname, `vision_eval_${r.model}.json`), JSON.stringify(r, null, 1));
    return post('/api/reset', { scene: true });
  }).catch((e) => { console.error(e); process.exitCode = 1; });
}
