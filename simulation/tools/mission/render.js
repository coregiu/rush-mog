#!/usr/bin/env node
'use strict';
// Render a recorded mission (record.js) into a first-person video with the planner / skill /
// metrics overlay:  node tools/mission/render.js recordings/mission_x [--fps 25] [--gpu]
//
// Headless Edge opens hub/web/mission.html (served by the running hub, which supplies the
// three.js scene code and the Sculta assets), steps it frame by frame through the recorded
// poses (deterministic: rendering speed does not change the video's timing), screenshots each
// frame and pipes the JPEGs to encode.py (OpenCV) -> mission.mp4 (+ mission.webm with --webm).
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const puppeteer = require('../../hub/node_modules/puppeteer-core');

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const DIR = path.resolve(argv.find(a => !a.startsWith('--') && !/^\d/.test(a)) || '.');
const FPS = +arg('--fps', 25);
const HUB = arg('--hub', 'http://127.0.0.1:8000');
const EDGE = arg('--browser', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe');
const PY = arg('--python', process.platform === 'win32' ? 'python' : 'python3');
const LIMIT = +arg('--seconds', 0);
const STILL = arg('--still', null);   // --still 85: only write still_85.jpg (layout check)

(async () => {
  const rec = JSON.parse(fs.readFileSync(path.join(DIR, 'mission.json'), 'utf8'));
  const browser = await puppeteer.launch({ executablePath: EDGE, headless: 'new',
    args: argv.includes('--gpu') ? ['--no-first-run'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-first-run'] });
  const outs = STILL != null ? [] : [path.join(DIR, 'mission.mp4')].concat(argv.includes('--webm') ? [path.join(DIR, 'mission.webm')] : []);
  const encs = outs.map(o => spawn(PY, [path.join(__dirname, 'encode.py'), o, String(FPS), '1280', '720'], { stdio: ['pipe', 'inherit', 'inherit'] }));
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 720 });
    page.on('pageerror', e => console.error('page error:', e.message));
    await page.goto(HUB + '/mission.html', { waitUntil: 'load' });
    await page.waitForFunction('window.missionReady === true', { timeout: 20000 });
    const { sensor, ...light } = rec;
    console.log(await page.evaluate((r) => window.mission.init(r), light));
    const cdp = await page.createCDPSession();
    if (STILL != null) {
      const t = +STILL * 1000, k = sensor.reduce((a, s, i) => (s.t <= t ? i : a), -1);
      await page.evaluate((tt, b, age) => window.mission.frame(tt, b, age), t, k >= 0 ? fs.readFileSync(path.join(DIR, sensor[k].file)).toString('base64') : null, k >= 0 ? Math.round(t - sensor[k].t) : null);
      const shot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 90 });
      fs.writeFileSync(path.join(DIR, `still_${STILL}.jpg`), Buffer.from(shot.data, 'base64'));
      return;
    }
    const end = LIMIT ? Math.min(rec.endT, LIMIT * 1000) : rec.endT;
    const n = Math.floor(end / 1000 * FPS);
    const t0 = Date.now();
    let si = -1, lastSensor = null;
    for (let f = 0; f < n; f++) {
      const t = f * 1000 / FPS;
      // the newest ESP32 frame received by now
      let k = si;
      while (k + 1 < sensor.length && sensor[k + 1].t <= t) k++;
      let b64 = null;
      if (k !== si && k >= 0) { si = k; b64 = fs.readFileSync(path.join(DIR, sensor[k].file)).toString('base64'); }
      await page.evaluate((tt, b, age) => window.mission.frame(tt, b, age), t, b64, si >= 0 ? Math.round(t - sensor[si].t) : null);
      const shot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 88, optimizeForSpeed: true });
      const jpg = Buffer.from(shot.data, 'base64');
      const head = Buffer.alloc(4); head.writeUInt32LE(jpg.length);
      for (const e of encs) { if (!e.stdin.write(Buffer.concat([head, jpg]))) await new Promise(r => e.stdin.once('drain', r)); }
      if (f === Math.floor(n / 2)) fs.writeFileSync(path.join(DIR, 'frame_mid.jpg'), jpg);
      if (f % (FPS * 10) === 0) console.log(`frame ${f}/${n} (${(t / 1000).toFixed(0)} s), ${((Date.now() - t0) / Math.max(1, f)).toFixed(0)} ms/frame`);
    }
  } finally {
    await browser.close();
    for (const e of encs) e.stdin.end();
    await Promise.all(encs.map(e => new Promise(r => e.on('close', r))));
  }
})().catch((e) => { console.error(e); process.exit(1); });
