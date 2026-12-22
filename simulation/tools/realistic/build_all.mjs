// All assets with 4 processes, then one manifest.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { MODELS } from './assets.mjs';
const HERE = import.meta.dirname, N = 4, names = Object.keys(MODELS);
const lists = Array.from({ length: N }, (_, i) => names.filter((_, k) => k % N === i));
lists.push(['tex', 'sky']);
const codes = await Promise.all(lists.map((l, i) => new Promise(r => spawn(process.execPath, ['--max-old-space-size=6000', path.join(HERE, 'build_assets.mjs'), l.join('|')], { stdio: 'inherit', env: { ...process.env, MANIFEST_PART: String(i) } }).on('exit', r))));
const all = { source: 'https://polyhaven.com (CC0)', models: {}, textures: {}, skies: {} };
lists.forEach((_, i) => { const m = JSON.parse(fs.readFileSync(path.join(HERE, 'cache', `manifest_${i}.json`), 'utf8')); for (const k of ['models', 'textures', 'skies']) Object.assign(all[k], m[k]); });
all.models = Object.fromEntries(names.filter(n => all.models[n]).map(n => [n, all.models[n]]));
const f = path.join(HERE, '..', '..', 'hub', 'web', 'assets', 'real', 'manifest.json');
fs.writeFileSync(f, JSON.stringify(all));
console.log(`manifest: ${Object.keys(all.models).length}/${names.length} models, ${(fs.statSync(f).size / 1024).toFixed(0)} KB`);
if (codes.some(Boolean)) console.log("FAIL: a part did not finish, exit codes", codes.join());
process.exitCode = codes.some(Boolean) ? 1 : 0;
