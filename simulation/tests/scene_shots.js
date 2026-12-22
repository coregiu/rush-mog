#!/usr/bin/env node
// Onboard camera pictures and cost of every scene, from the running simulator (starts it if needed):
//   node tests/scene_shots.js <out dir> [scene,scene]
// Per scene: the camera from the start pose and from the poses listed in the scene (`views`), the
// frame rate while the stream is pulled, the physics cost and the objects with a visible label.
'use strict';
const fs = require('fs'), path = require('path');
const { spawn } = require('child_process');
const H = process.env.SIM_URL || 'http://127.0.0.1:8000';
const out = path.resolve(process.argv[2] || 'shots');
const only = process.argv[3] && process.argv[3].split(',');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const get = async (p) => (await fetch(H + p)).json();
const post = async (p, b) => (await fetch(H + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) })).json();
const up = () => get('/api/health').then(h => h.ok && h.renderer, () => false);
(async () => {
  fs.mkdirSync(out, { recursive: true });
  let hub = null;
  if (!await up()) {
    hub = spawn(process.execPath, ['--max-old-space-size=128', '--max-semi-space-size=4', path.join(__dirname, '..', 'hub', 'hub.js')], { stdio: 'ignore', windowsHide: true });
    for (let i = 0; i < 60 && !await up(); i++) await sleep(500);
  }
  const rows = [];
  for (const { name } of await get('/api/scenes')) {
    if (only && !only.includes(name)) continue;
    await post('/api/scene', { name }); await sleep(700); await get('/api/capture'); // answers when the scene is drawn completely
    const { scene } = await get('/api/scene');
    const seen = new Set(), views = [scene.car.start, ...(scene.views || [])];
    for (const [i, [x, z, yaw]] of views.entries()) {
      await post('/api/reset', { x, z, yawDeg: yaw * 180 / Math.PI }); await sleep(250);
      const c = await get('/api/capture?quality=0.9');
      if (c.jpeg) fs.writeFileSync(path.join(out, `${name}_${i}.jpg`), Buffer.from(c.jpeg, 'base64'));
      for (const g of c.groundTruth || []) if (g.visible > 0.3) seen.add(g.label);
    }
    await post('/api/reset', { x: views[0][0], z: views[0][1], yawDeg: views[0][2] * 180 / Math.PI });
    // pull frames as fast as they come: the rate the renderer reaches
    const t0 = Date.now(); let m = {};
    while (Date.now() - t0 < 3500) { await fetch(H + '/api/camera.jpg').then(r => r.arrayBuffer()); m = await get('/api/metrics'); }
    const s = await get('/api/state');
    rows.push({ scene: name, objects: scene.objects.length, camFps: m.camRenderFps, physStepUs: m.physStepUs, tilted: s.car.tilted, labels: [...seen].sort() });
    console.log(JSON.stringify(rows.at(-1)));
  }
  fs.writeFileSync(path.join(out, 'scenes.json'), JSON.stringify(rows, null, 1));
  if (hub) { await post('/api/shutdown').catch(() => {}); await sleep(1500); hub.kill(); }
  process.exit(0);
})();
