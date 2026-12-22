// Downloads the Poly Haven sources of assets.mjs into cache/ (not in git).  Re-runs skip what is there.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { MODELS, TREES, TEXTURES, SKIES } from './assets.mjs';

const CACHE = path.join(import.meta.dirname, 'cache');
const H = { headers: { 'User-Agent': 'sim-asset-fetch/1.0' } };
async function get(url) {
  for (let i = 0; ; i++) {
    try { const r = await fetch(url, H); if (!r.ok) throw new Error(`${r.status} ${url}`); return Buffer.from(await r.arrayBuffer()); }
    catch (e) { if (i >= 3 || /^404/.test(e.message)) throw e; await new Promise(r => setTimeout(r, 1500 * (i + 1))); }
  }
}
async function save(f, dest) {
  if (fs.existsSync(dest) && fs.statSync(dest).size === f.size) return;
  const b = await get(f.url);
  if (f.md5 && createHash('md5').update(b).digest('hex') !== f.md5) throw new Error('bad checksum ' + f.url);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, b);
}
async function files(slug) {
  const f = path.join(CACHE, 'info', slug + '.json');
  if (!fs.existsSync(f)) { const b = await get('https://api.polyhaven.com/files/' + slug); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, b); }
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}
const jobs = [];
for (const { slug } of [...Object.values(MODELS), ...Object.values(TREES)]) jobs.push([slug, async () => {
  const g = (await files(slug)).gltf['1k'].gltf, dir = path.join(CACHE, 'models', slug);
  await save(g, path.join(dir, slug + '.gltf'));
  for (const [rel, f] of Object.entries(g.include)) await save(f, path.join(dir, rel));
}]);
for (const { slug, diffuse = 'Diffuse' } of Object.values(TEXTURES)) jobs.push([slug, async () => {
  const d = await files(slug), dir = path.join(CACHE, 'textures', slug);
  for (const [k, n] of [[diffuse, 'diff'], ['nor_gl', 'nor'], ['Rough', 'rough']]) if (!d[k]) throw new Error('no ' + k); else await save(d[k]['1k'].jpg, path.join(dir, n + '.jpg'));
}]);
for (const { slug, background } of Object.values(SKIES)) jobs.push([slug, async () => {
  const d = await files(slug), dir = path.join(CACHE, 'skies', slug);
  await save(d.hdri['1k'].hdr, path.join(dir, 'env.hdr'));
  if (background) await save(d.tonemapped, path.join(dir, 'sky.jpg'));
}]);
let bad = 0, done = 0;
await Promise.all(Array.from({ length: 8 }, async () => {
  for (let j; (j = jobs.shift());) { try { await j[1](); done++; } catch (e) { bad++; console.log('FAIL', j[0], e.message); } }
}));
console.log(`${done} sources ready, ${bad} failed`);
process.exitCode = bad ? 1 : 0;
