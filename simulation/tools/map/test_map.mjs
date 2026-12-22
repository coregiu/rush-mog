// Headless check of hub/web/map.html through the Chrome DevTools protocol (Edge).
//   node tools/map/test_map.mjs [--hub http://127.0.0.1:8000] [--shots DIR]
// Without a hub it opens the file and checks the offline features; with one (it is probed) it also
// checks the live view: the car marker follows /api/state and "place car here" moves it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const HUB = arg('--hub', 'http://127.0.0.1:8000');
const SHOTS = arg('--shots', null);
const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(f => fs.existsSync(f));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let hubUp = false;
try { hubUp = (await fetch(HUB + '/api/health', { signal: AbortSignal.timeout(1500) })).ok; } catch {}
const url = hubUp ? HUB + '/map.html' : pathToFileURL(path.join(ROOT, 'hub', 'web', 'map.html')).href;

const port = 9300 + Math.floor(Math.random() * 500);
const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'mapt-'));
const edge = spawn(EDGE, ['--headless=new', '--enable-unsafe-swiftshader', `--remote-debugging-port=${port}`, `--user-data-dir=${prof}`, '--window-size=1400,900', 'about:blank'], { stdio: 'ignore' });
let ws, seq = 0; const pending = new Map();
const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
const mouse = (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...extra });
const click = async (x, y, button = 'left') => { await mouse('mousePressed', x, y, { button }); await mouse('mouseReleased', x, y, { button }); };
const shot = async (name) => { if (!SHOTS) return; const r = await send('Page.captureScreenshot', { format: 'png' }); fs.mkdirSync(SHOTS, { recursive: true }); fs.writeFileSync(path.join(SHOTS, name + '.png'), Buffer.from(r.data, 'base64')); };

let fails = 0;
const check = (name, ok, info = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) fails++; };

try {
  let target;
  for (let i = 0; i < 50 && !target; i++) { try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === 'page'); } catch {} if (!target) await sleep(200); }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise(r => ws.onopen = r);
  const errors = [];
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id).res(d.result || d); pending.delete(d.id); } if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description); };
  await send('Runtime.enable'); await send('Page.enable');
  // served by the hub the map connects at once and shows the hub's scene: start it in the park
  if (hubUp) { await fetch(HUB + '/api/scene', { method: 'POST', body: JSON.stringify({ name: 'outdoor_park' }) }); await sleep(1500); }
  await send('Page.navigate', { url: url + '?scene=outdoor_park' });
  await sleep(2500);
  const st = await ev(`({ scene: S.scene.name, polys: S.polys.length, terrain: !!S.terrainImg, W: S.W })`);
  check('outdoor park loads with terrain', st.scene === 'outdoor_park' && st.terrain && st.polys > 300, JSON.stringify(st));
  const hud = () => ev("document.getElementById('hud').textContent");
  const key = (code, down) => send('Input.dispatchKeyEvent', { type: down ? 'keyDown' : 'keyUp', code });
  const start = await hud();
  check('first person starts in park', start.includes('X -2.00'), start);
  await shot('0_driver');
  await key('KeyW', true); await sleep(950); await key('KeyW', false); await sleep(350);
  check('W drives forward', parseFloat((await hud()).split('X ')[1]) > -2, await hud());
  await key('KeyV', true); await key('KeyV', false); await sleep(350);
  check('follow camera', await ev("document.querySelector('#views .on').dataset.mode === 'follow'"));
  await shot('0_follow');
  await ev("document.querySelector('[data-mode=flat]').click()");
  await sleep(200);
  await shot('1_outdoor');

  // hover over the stop sign: the tooltip names it
  const at = (x, z) => ev(`[X(${x}), Z(${z})]`);
  await ev(`(S.view = { cx: 7.6, cz: 1.6, s: 120 }, draw(), 1)`); await sleep(100);
  let [px, py] = await at(7.6, 1.6);
  await mouse('mouseMoved', px, py); await sleep(100);
  const tip = await ev(`document.getElementById('tip').innerText`);
  check('hover tooltip names the object', /停车标志|标志杆/.test(tip), JSON.stringify(tip));
  const ro = await ev(`document.getElementById('readout').innerText`);
  check('readout shows height, slope and ground', /高度/.test(ro) && /坡度/.test(ro) && /碎石|土路|草地/.test(ro), JSON.stringify(ro));

  // search + select flies to the object
  await ev(`(document.getElementById('q').value = 'bench1', search(), 1)`);
  await ev(`document.querySelector('#results div').click()`); await sleep(100);
  const det = await ev(`document.getElementById('detail').innerText`);
  check('search -> detail panel', /bench1/.test(det) && /长椅/.test(det), det.replace(/\s+/g, ' ').slice(0, 80));
  const v = await ev(`S.view`);
  check('select flies to the object', Math.abs(v.cx + 4.5) < 0.01 && Math.abs(v.cz + 5.2) < 0.01);
  await shot('2_bench');

  // ruler over the hill: profile with a slope
  await ev(`(fit(), 1)`); await sleep(100);
  await ev(`setRuler(true)`);
  [px, py] = await at(10, -18); await click(px, py);
  const [qx, qy] = await at(32, -18); await click(qx, qy); await sleep(100);
  const r = await ev(`({ a: S.ruler.a, b: S.ruler.b, prof: getComputedStyle(document.getElementById('profile')).display })`);
  check('ruler measures and shows the profile', r.b && Math.abs(Math.hypot(r.b[0] - r.a[0], r.b[1] - r.a[1]) - 22) < 0.3 && r.prof === 'block', JSON.stringify(r));
  await shot('3_ruler');
  await ev(`setRuler(false)`);

  // shading modes and category toggle
  await ev(`document.querySelector('#shade [data-v=slope]').click()`); await sleep(300);
  check('slope shading', await ev(`S.shade === 'slope' && !!S.terrainImg`));
  await shot('4_slope');
  await ev(`document.querySelector('#shade [data-v=mat]').click()`);
  await ev(`[...document.querySelectorAll('#legend .cat')].find(e => e.textContent === '松树').click()`);
  check('legend toggles a category', await ev(`S.catOff.has('pine')`));
  await ev(`S.catOff.clear(), buildLegend()`);

  // other scenes
  for (const name of ['apartment', 'office', 'warehouse', 'supermarket', 'city_block', 'living_room', 'test_track']) {
    await ev(`loadScene('${name}')`); await sleep(400);
    const r = await ev(`({ name: S.scene.name, n: S.polys.length, photo: !!S.photo, noName: S.polys.filter(p => !/[\\u4e00-\\u9fff]/.test(zhName(p.o))).map(p => p.o.id) })`);
    check(`${name} loads, picture from above, every object has a Chinese name`, r.name === name && r.n > 3 && r.photo && !r.noName.length, JSON.stringify(r));
    await shot('p_' + name);
  }
  await shot('5_living');

  const view = async mode => {
    await ev(`document.querySelector('[data-mode=${mode}]').click()`);
    await sleep(250);
  };
  // the kerb of the city block is a wall for the car, its ramp is not (free driving, own copy of the car)
  await ev(`loadScene('city_block')`); await view('driver');
  const c0 = await hud(); await key('KeyW', true); await sleep(1000); await key('KeyW', false); await sleep(300);
  check('city block: the car drives on the road', c0 !== await hud(), `${c0} -> ${await hud()}`);
  await shot('p_city_driver');
  const south = async (x) => { // drive south until the car stands (a slow renderer takes its time)
    await ev(`placeCar(${x}, 2.4, -Math.PI / 2)`); await key('KeyW', true);
    let z = 0, at = 2.4; for (let i = 0; i < 30 && (z !== at || i < 3) && at < 5; i++) { z = at; await sleep(500); at = parseFloat((await hud()).split('Z ')[1]); }
    await key('KeyW', false); return at;
  };
  const kz = await south(-8), rz = await south(-5.4);
  check('city block: the kerb stops the car, the ramp lets it up', kz > 3 && kz <= 3.55 && rz > 3.8, `kerb z ${kz}, ramp z ${rz}`);
  await ev(`loadScene('test_track')`);
  await view('driver');
  await key('ShiftLeft', true); await key('KeyW', true); await sleep(1400);
  await key('KeyW', false); await key('ShiftLeft', false); await sleep(250);
  const wallX = parseFloat((await hud()).split('X ')[1]);
  check('test track wall stops car', wallX > 1.7 && wallX <= 1.8, await hud());
  await key('KeyR', true); await key('KeyR', false); await sleep(250);
  check('reset returns to spawn', (await hud()).includes('X 0.00'));
  await key('KeyA', true); await sleep(450); await key('KeyA', false);
  await key('KeyW', true); await sleep(600); await key('KeyW', false); await sleep(200);
  check('left turn points toward negative Z', parseFloat((await hud()).split('Z ')[1]) < 0, await hud());
  await view('flat');

  if (hubUp) {
    // the map shows the test track now, the hub runs the park: "load this scene" from the context menu
    await click(300, 300, 'right'); await sleep(100);
    await ev(`document.querySelector('#ctx [data-a=scene]').click()`);
    await sleep(1500);
    const hs = await (await fetch(HUB + '/api/state')).json();
    check('live: context menu loads the map\'s scene in the hub', hs.scene === 'test_track', hs.scene);
    await fetch(HUB + '/api/scene', { method: 'POST', body: JSON.stringify({ name: 'outdoor_park' }) });
    await sleep(1500);
    const live = await ev(`({ on: S.live.on, scene: S.scene.name, car: !!S.live.car, status: document.getElementById('liveStatus').innerText })`);
    check('live: connected, follows the hub scene', live.on && live.scene === 'outdoor_park' && live.car, JSON.stringify(live));
    await ev(`(S.view = { cx: 5, cz: 5, s: 30 }, draw(), 1)`);
    [px, py] = await at(4, 6);
    await click(px, py, 'right'); await sleep(100);
    await ev(`document.querySelector('#ctx [data-a=put]').click()`);
    await sleep(1500);
    const car = await ev(`S.live.car.pos`);
    check('live: "place car here" moves the car', Math.hypot(car[0] - 4, car[2] - 6) < 0.3, JSON.stringify(car.map(v => +v.toFixed(2))));
    await view('driver');
    await ev("document.getElementById('watch').click()");
    await sleep(500);
    check('3D follows the hub pose', (await hud()).includes('实时跟随') &&
      Math.abs(parseFloat((await hud()).split('X ')[1])-4) < .3, await hud());
    await view('flat');
    // drive it a little and see the trail grow
    if (!process.argv.includes('--no-firmware')) {
      await fetch(HUB + '/api/esp/cmd', { method: 'POST', body: JSON.stringify({ msg: 'stick:left-analog:up:5' }) });
      await sleep(2000);
      await fetch(HUB + '/api/esp/cmd', { method: 'POST', body: JSON.stringify({ msg: 'stick:left-analog:stop:0' }) });
      const trail = await ev(`S.live.trail.length`);
      check('live: trail records the motion', trail > 3, `trail points ${trail}`);
    }
    await shot('6_live');
    await fetch(HUB + '/api/scene', { method: 'POST', body: JSON.stringify({ name: 'living_room' }) });
  } else console.log('(no hub at ' + HUB + ': live checks skipped)');

  check('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) { console.log('FAIL  exception: ' + e.message); fails++; }
finally { try { ws?.close(); } catch {} edge.kill(); await sleep(300); try { fs.rmSync(prof, { recursive: true, force: true }); } catch {} }
console.log(fails ? `${fails} failed` : 'all passed');
process.exit(fails ? 1 : 0);
