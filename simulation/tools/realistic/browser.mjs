// A static server for hub/web + a headless Edge (software WebGL, like the simulator's camera).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
export const ROOT = path.join(import.meta.dirname, '..', '..');
const puppeteer = createRequire(path.join(ROOT, 'hub', 'package.json'))('puppeteer-core');
const MIME = { '.html': 'text/html', '.js': 'application/javascript', '.json': 'application/json', '.webp': 'image/webp', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.jpg': 'image/jpeg', '.png': 'image/png' };
export async function open({ width = 1200, height = 900, pages = {}, mounts = {} } = {}) {
  const NM = path.join(ROOT, 'hub', 'node_modules', 'three');
  const server = http.createServer((q, r) => {
    const u = decodeURIComponent(new URL(q.url, 'http://x').pathname);
    if (pages[u]) { r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return r.end(pages[u]); }
    const f = u === '/vendor/three.module.js' ? path.join(NM, 'build', 'three.module.js') : u.startsWith('/vendor/jsm/') ? path.join(NM, 'examples', 'jsm', u.slice(12)) : mounts[u.split('/')[1]] ? path.join(mounts[u.split('/')[1]], ...u.split('/').slice(2)) : path.join(ROOT, 'hub', 'web', u);
    if (u.includes('..') || !fs.existsSync(f)) { r.writeHead(404); return r.end(); }
    r.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(r);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const browser = await puppeteer.launch({ executablePath: process.env.EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: 'new',
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--mute-audio'], defaultViewport: { width, height }, protocolTimeout: 170000 });
  const page = await browser.newPage();
  page.on('pageerror', e => console.log('page error:', e.message));
  page.on('console', m => { if (['error', 'warn', 'log'].includes(m.type())) console.log('page:', m.text().slice(0, 300)); });
  return { page, url: `http://127.0.0.1:${server.address().port}`, close: async () => { await browser.close(); server.close(); } };
}
export const IMPORTS = '<script type="importmap">{ "imports": { "three": "/vendor/three.module.js", "three/addons/": "/vendor/jsm/" } }</script>';
