#!/usr/bin/env node
'use strict';
// Download the onboard detector: YOLOX (Megvii, Apache-2.0) ONNX from the official release.
//   node agent/vision/get_model.js [tiny|nano|all]      (default: tiny)
// Files go to agent/models/ and are checked against SHA-256.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BASE = 'https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/';
const MODELS = {
  tiny: { file: 'yolox_tiny.onnx', sha256: '427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7' }, // 20 MB, ~45 ms on CPU
  nano: { file: 'yolox_nano.onnx', sha256: 'c789161ed43c8269fcd4e67c67eeeb4e80c622da2eb296a20bc6007bd18a0b7d' }, // 3.6 MB, ~30 ms, much weaker
};
const DIR = path.join(__dirname, '..', 'models');

async function get(name) {
  const m = MODELS[name];
  const out = path.join(DIR, m.file);
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  if (fs.existsSync(out) && sha(fs.readFileSync(out)) === m.sha256) { console.log(`${m.file}: present`); return out; }
  fs.mkdirSync(DIR, { recursive: true });
  console.log(`downloading ${BASE + m.file} ...`);
  const r = await fetch(BASE + m.file);
  if (!r.ok) throw new Error(`${m.file}: HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (sha(buf) !== m.sha256) throw new Error(`${m.file}: checksum mismatch`);
  fs.writeFileSync(out, buf);
  console.log(`${m.file}: ${(buf.length / 1e6).toFixed(1)} MB ok`);
  return out;
}

module.exports = { get, MODELS };
if (require.main === module) {
  const which = process.argv[2] || 'tiny';
  (async () => { for (const n of which === 'all' ? Object.keys(MODELS) : [which]) await get(n); })().catch((e) => { console.error(e.message); process.exitCode = 1; });
}
