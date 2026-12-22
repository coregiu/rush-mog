'use strict';
// The realistic indoor / street maps.  Same plain JSON as the other scenes, plus:
//
//   objects  { shape:'mesh', asset:'real/<name>' }            a model (hub/web/assets/real), hit where it is solid
//            { shape:'mesh', parts:[[x0,y0,z0,x1,y1,z1,material,noHit]] }  built from boxes (racks, counters, kerbs)
//            { shape:'mesh', wedge:[length,height,width], tex, ground }    ramp, rising towards local +x
//   zones    floor coverings: { x, z, w, d, yaw, tex, mat }   mat -> grip / rolling resistance (world.js FLOORS)
//   slabs    raised ground (sidewalk): { x, z, w, d, h }; drawn and hit through a parts object
//   interior { height, wall, ceiling, env }                   walls are hit up to 0.45 m, drawn to full height
//   decor    drawn only: pictures, windows, door frames, road markings, models out of the car's reach
//   views    more car poses for pictures and tests [x, z, yaw]
//   rooms    names on the map: { name, x, z }
//
// material of a part: 'tex:<texture>' (assets/real/tex) or '#rrggbb', '#rrggbb|m' = metal.
// Models look towards +z at yaw 0; yaw turns +z towards +x.
const PI = Math.PI, E = PI / 2, W = -PI / 2, N = PI, S = 0; // facing east (+x), west, north (-z), south
const r3 = (v) => Math.round(v * 1000) / 1000;

function builder() {
  const objects = [], decor = [], zones = [], n = {};
  const id = (k) => { const i = n[k] = (n[k] || 0) + 1; return `${k}${i}`; };
  const api = {
    objects, decor, zones,
    // a model; opts: id, mass (kg, makes it movable), scale, y, label
    put(asset, x, z, yaw = 0, o = {}) {
      const m = require('./outdoor').assets()['real/' + asset];
      const mass = o.mass ?? m.mass, scale = o.scale || 1;
      const y = o.y ?? (mass > 0 ? 0.003 : 0);
      const ob = { id: o.id || id(asset), shape: 'mesh', asset: 'real/' + asset, pos: [r3(x), r3(y), r3(z)], yaw: r3(yaw), mass, friction: 0.55, visual: 'asset' };
      if (scale !== 1) ob.scale = scale;
      const label = o.label ?? m.label;
      if (label) ob.label = label;
      objects.push(ob);
      return ob;
    },
    // something made of boxes
    parts(kind, x, z, yaw, parts, o = {}) {
      const ob = { id: o.id || id(kind), shape: 'mesh', parts: parts.map(p => p.map(v => typeof v === 'number' ? r3(v) : v)), pos: [r3(x), o.y || 0, r3(z)], yaw: r3(yaw), mass: 0, visual: 'parts', ...o };
      delete ob.y; objects.push(ob); return ob;
    },
    ramp(x, z, yaw, size, tex, o = {}) {
      const ob = { id: id(o.kind || 'ramp'), shape: 'mesh', wedge: size, tex, pos: [r3(x), o.y || 0, r3(z)], yaw: r3(yaw), mass: 0, visual: 'wedge', ground: true }; objects.push(ob); return ob;
    },
    prim(o) { objects.push(o); return o; },
    wall(name, x0, z0, x1, z1, t = 0.1) { // axis-aligned, (x0,z0)-(x1,z1) is the centre line
      const w = Math.abs(x1 - x0) || t, d = Math.abs(z1 - z0) || t;
      objects.push({ id: name, shape: 'box', size: [r3(w), 0.45, r3(d)], pos: [r3((x0 + x1) / 2), 0.225, r3((z0 + z1) / 2)], mass: 0, friction: 0.4, visual: 'wall', color: '#ece8e0' });
    },
    // a wall with door openings: doors = [{ at (centre), w, swing: -1|1|0 }]; adds frames, a leaf, a threshold
    wallDoors(name, axis, c, from, to, doors, t = 0.1) {
      const P = (a) => axis === 'x' ? [a, c] : [c, a]; // the wall runs along `axis`
      let a = from, k = 1;
      for (const d of [...doors].sort((p, q) => p.at - q.at)) {
        api.wall(`${name}_${k++}`, ...P(a), ...P(d.at - d.w / 2), t);
        a = d.at + d.w / 2;
        const [x, z] = P(d.at), yaw = axis === 'x' ? 0 : E;
        decor.push({ kind: 'doorframe', x, z, yaw, w: d.w, t });
        if (d.sill !== false) for (const s of [0, PI]) { // bevelled strip, 8 mm
          const q = yaw + E + s; // rises towards the middle of the opening
          api.ramp(x - Math.cos(q) * 0.035, z + Math.sin(q) * 0.035, q, [0.07, 0.008, d.w], 'planks', { kind: 'sill' });
        }
        if (d.swing) { // open leaf, hinged at the low end of the opening, 90 deg into the room
          const [hx, hz] = P(d.at - d.w / 2 + 0.02), off = d.swing * (d.w / 2 + t / 2);
          const lx = axis === 'x' ? hx : hx + off, lz = axis === 'x' ? hz + off : hz;
          const L = d.w - 0.04, wd = axis === 'x' ? [0.02, L / 2] : [L / 2, 0.02];
          api.parts('door', lx, lz, 0, [[-wd[0], 0.01, -wd[1], wd[0], 2.02, wd[1], '#e8e2d6']]);
        }
      }
      api.wall(`${name}_${k}`, ...P(a), ...P(to), t);
    },
    room(w, d, t = 0.1) {
      api.wall('wall_n', -w / 2 - t, -d / 2 - t / 2, w / 2 + t, -d / 2 - t / 2, t);
      api.wall('wall_s', -w / 2 - t, d / 2 + t / 2, w / 2 + t, d / 2 + t / 2, t);
      api.wall('wall_w', -w / 2 - t / 2, -d / 2, -w / 2 - t / 2, d / 2, t);
      api.wall('wall_e', w / 2 + t / 2, -d / 2, w / 2 + t / 2, d / 2, t);
    },
    zone(x, z, w, d, tex, mat, o = {}) { zones.push({ x, z, w, d, tex, mat, ...o }); },
    // things on a table: only drawn
    deco(asset, x, y, z, yaw = 0, o = {}) { decor.push({ kind: 'model', asset: 'real/' + asset, pos: [r3(x), r3(y), r3(z)], yaw: r3(yaw), ...o }); },
    ball(x, z, i = 'ball') { return api.prim({ id: i, shape: 'sphere', size: [0.11], pos: [x, 0.11, z], mass: 0.42, friction: 0.6, restitution: 0.55, visual: 'soccer', color: '#ffffff', label: 'sports ball' }); },
    bottle(x, z, color = '#2e8b57') { return api.prim({ id: id('bottle'), shape: 'cylinder', size: [0.035, 0.26], pos: [x, 0.13, z], mass: 0.55, friction: 0.5, visual: 'bottle', color, label: 'bottle' }); },
    cup(x, z) { return api.prim({ id: id('cup'), shape: 'cylinder', size: [0.042, 0.1], pos: [x, 0.05, z], mass: 0.25, friction: 0.5, visual: 'cup', color: '#e8e8e8', label: 'cup' }); },
    teddy(x, z, yaw) { return api.prim({ id: 'teddy', shape: 'box', size: [0.28, 0.4, 0.22], pos: [x, 0.2, z], yaw, mass: 0.6, friction: 0.7, visual: 'teddy', color: '#a0703c', label: 'teddy bear' }); },
    dog(x, z, yaw, y = 0) { return api.prim({ id: 'dog', shape: 'box', size: [0.6, 0.5, 0.22], pos: [x, r3(0.25 + y), z], yaw, mass: 0, visual: 'dog', color: '#c69c6d', label: 'dog' }); },
    tv(x, y, z, yaw) { return api.prim({ id: id('tv'), shape: 'box', size: [1.1, 0.65, 0.06], pos: [x, y + 0.36, z], yaw, mass: 0, visual: 'tv', color: '#111111', label: 'tv' }); },
  };
  return api;
}

const finish = (b, s) => ({ ...s, rooms: s.rooms.map(([name, x, z]) => ({ name, x, z })), realistic: true, zones: b.zones, decor: b.decor, objects: b.objects });

const WHITE = '#e9e7e2', STEEL = '#b9bdc1|m';

// ------------------------------------------------------------------ apartment
function apartment() {
  const b = builder(), { put, parts, zone, decor, deco } = b;
  b.room(12, 9);
  b.wallDoors('wall_bed', 'z', 1.05, -4.5, 4.5, [{ at: -1.15, w: 0.85, swing: 1 }, { at: 1.2, w: 0.85, swing: 1 }]);
  b.wallDoors('wall_kitchen', 'z', -2.15, -4.5, -0.5, [{ at: -1.2, w: 0.85, swing: 0 }]);
  b.wallDoors('wall_bath', 'x', -1.85, -2.1, 1.0, [{ at: -0.4, w: 0.8, swing: -1 }]);
  b.wallDoors('wall_mid', 'x', -0.55, -6, -2.1, [{ at: -5.2, w: 1.1, swing: 0 }]);
  b.wall('wall_rooms', 1.1, 0.05, 6, 0.05);
  zone(-4.08, -2.55, 3.85, 3.95, 'tiles', 'tile');            // kitchen
  zone(-0.55, -3.2, 3.1, 2.6, 'tiles_white', 'tile');         // bathroom
  zone(3.55, 2.3, 4.9, 4.4, 'carpet', 'carpet');              // bedroom
  zone(3.55, -2.25, 4.9, 4.5, 'planks', 'laminate');          // study
  // living room
  zone(-3.1, 2.45, 2.7, 1.9, 'rug', 'carpet', { rug: true });
  put('sofa_c', -3.0, 3.98, N, { id: 'sofa' });
  put('coffee_table', -3.1, 2.45, E);
  put('cabinet_modern', -3.4, -0.22, S, { id: 'tv_stand' });
  b.tv(-3.4, 0.55, -0.25, 0);
  put('armchair', -5.3, 2.5, E * 0.85);
  put('plant_b', -5.55, 4.0, 0);
  put('table_round', -0.45, 3.1, 0, { id: 'table' });
  put('chair_dining', -0.45, 2.15, S, { id: 'chair1' });
  put('chair_dining', -1.4, 3.1, E, { id: 'chair2' });
  put('chair_dining', -0.35, 4.08, N + 0.1, { id: 'chair3' });
  put('chair_dining', 0.52, 3.2, W + 0.15, { id: 'chair4' });
  put('basket_b', -1.35, 4.15, 0.4);
  put('duck', -1.95, 1.55, -0.7);
  put('suitcase', 0.75, 0.35, E + 0.1);
  b.ball(-1.2, 0.9);
  b.dog(-5.0, 1.05, 0.5);
  b.prim({ id: 'box_light', shape: 'box', size: [0.25, 0.2, 0.25], pos: [-4.6, 0.1, 3.3], yaw: 0.3, mass: 0.35, friction: 0.45, visual: 'cardboard', color: '#c8a26b', label: 'cardboard box (light)' });
  deco('vase', -0.45, 1.0, 3.1); deco('plant_c', -3.1, 0.39, 2.75); deco('notebooks', -3.1, 0.39, 2.25, 1.8);
  // kitchen
  const counter = (x, w) => parts('counter', x, -4.18, 0, [[-w / 2, 0, -0.3, w / 2, 0.1, 0.24, '#3a3a3a'], [-w / 2, 0.1, -0.3, w / 2, 0.86, 0.29, WHITE], [-w / 2 - 0.01, 0.86, -0.32, w / 2 + 0.01, 0.9, 0.32, 'tex:wood_table'],
    ...Array.from({ length: Math.round(w / 0.55) }, (_, i, k = Math.round(w / 0.55)) => [-w / 2 + (i + 0.35) * w / k, 0.72, 0.29, -w / 2 + (i + 0.65) * w / k, 0.735, 0.315, STEEL])]);
  counter(-4.9, 2.2); put('stove', -3.5, -4.12, S);
  parts('fridge', -2.75, -4.12, 0, [[-0.3, 0.04, -0.33, 0.3, 1.8, 0.3, '#d8dadc|m'], [-0.29, 0, -0.3, 0.29, 0.04, 0.27, '#222222'], [-0.295, 0.06, 0.3, 0.295, 0.68, 0.33, '#e4e6e8|m'], [-0.295, 0.7, 0.3, 0.295, 1.79, 0.33, '#e4e6e8|m'], [0.22, 0.4, 0.33, 0.24, 0.66, 0.36, STEEL], [0.22, 0.75, 0.33, 0.24, 1.3, 0.36, STEEL]], { label: 'refrigerator', id: 'fridge' });
  deco('microwave', -5.4, 0.9, -4.15, 0, { scale: 0.55 }); deco('cleaner_c', -4.4, 0.9, -4.25); deco('apple', -4.7, 0.9, -4.1); deco('wine', -4.2, 0.9, -4.35, 0, { scale: 0.8 });
  put('table_dining', -4.75, -2.3, 0, { id: 'kitchen_table', scale: 0.85 });
  put('stool', -5.2, -1.65, 0); put('stool', -4.1, -1.6, 0.4);
  put('trash_metal', -5.65, -3.4, 0, { scale: 0.6 });
  b.bottle(-3.2, -2.6); b.cup(-3.0, -1.7);
  // bathroom
  parts('bathtub', -1.7, -3.4, 0, [[-0.35, 0, -0.95, 0.35, 0.12, 0.95, '#f4f4f2'], [-0.38, 0, -0.98, -0.3, 0.56, 0.98, '#f4f4f2'], [0.3, 0, -0.98, 0.38, 0.56, 0.98, '#f4f4f2'], [-0.38, 0, -0.98, 0.38, 0.56, -0.9, '#f4f4f2'], [-0.38, 0, 0.9, 0.38, 0.56, 0.98, '#f4f4f2']], { id: 'bathtub' });
  b.prim({ id: 'toilet', shape: 'box', size: [0.38, 0.78, 0.66], pos: [-0.5, 0.39, -4.13], yaw: 0, mass: 0, visual: 'toilet', color: '#f7f7f5', label: 'toilet' });
  put('cabinet_painted', 0.36, -4.15, S, { scale: 0.75, id: 'washstand' });
  zone(-0.75, -2.75, 0.8, 0.5, 'rug_b', 'carpet', { rug: true });
  // study
  put('desk_metal', 4.5, -3.75, S, { id: 'desk' }); put('chair_green', 4.45, -2.9, N + 0.2, { id: 'desk_chair' });
  put('bookshelf', 2.3, -4.18, S); put('display_shelf', 5.78, -1.5, W * 2);
  put('armchair_old', 2.1, -0.62, N * 0.9); put('boombox', 5.4, -0.4, N);
  put('carton', 3.6, -0.75, 0.3, { id: 'box_books' });
  put('books', 1.45, -2.7, E, { scale: 0.9 });
  zone(3.7, -2.2, 1.9, 1.3, 'rug_b', 'carpet', { rug: true });
  deco('laptop', 4.4, 0.79, -3.7); deco('desk_lamp', 5.2, 0.79, -3.95, -0.5); deco('books', 3.8, 0.79, -4.05);
  // bedroom
  put('bed', 4.0, 3.4, N, { id: 'bed' }); put('nightstand', 2.9, 4.22, N); put('nightstand', 5.1, 4.22, N);
  put('drawers', 5.7, 1.4, W); put('clock_tall', 1.5, 4.22, N);
  put('ottoman', 4.0, 1.75, 0); b.teddy(2.35, 2.9, -0.6);
  deco('vase_b', 2.9, 0.7, 4.22); deco('desk_lamp', 5.1, 0.7, 4.25, 2.6, { scale: 0.7 });
  for (const [x, z, yaw, w] of [[-3, 4.5, N, 1.8], [0, 4.5, N, 1.2], [6, 3, W, 1.6], [6, -2.6, W, 1.4], [-6, -2.4, E, 1.2]]) decor.push({ kind: 'window', x, z, yaw, w, h: 1.25, y: 0.85 });
  for (const [x, y, z, yaw, s] of [[-6, 1.4, 2.4, E, 1.3], [-1.0, 1.4, -0.49, S, 1], [3.6, 1.5, 0.1, S, 1.2], [3.4, 1.5, 0, N, 1]]) deco('picture_a', x + Math.sin(yaw) * 0.02, y, z + Math.cos(yaw) * 0.02, yaw, { scale: s });
  deco('clock_wall', -4.6, 1.7, -0.61, N);
  decor.push({ kind: 'cable', pts: [[-2.3, -0.4], [-1.95, -0.3], [-1.6, -0.42], [-1.2, -0.42]] });
  return finish(b, { title: '多房间公寓（12×9 m）', room: { w: 12, d: 9 }, floor: { friction: 0.55, visual: 'real', tex: 'laminate', mat: 'laminate' }, rough: true,
    interior: { height: 2.6, wall: 'plaster', env: 'home', ceiling: true }, car: { start: [-4.4, 0.75, 0] },
    views: [[-1.4, 0.4, -2.2], [-1.6, -1.2, 0], [-3.4, -1.25, PI * 0.85], [1.75, 1.2, -0.5], [2.5, -1.6, 0.6], [-0.3, -2.3, 1.9]],
    rooms: [['客厅', -2.6, 1.4], ['厨房', -4, -3.1], ['卫生间', -0.2, -2.8], ['书房', 3.4, -2.1], ['卧室', 3.4, 1], ['过道', -0.6, -1.2]] });
}

// --------------------------------------------------------------------- office
function office() {
  const b = builder(), { put, parts, zone, decor, deco } = b;
  b.room(14, 10);
  // meeting room (north-east) and pantry (south-east)
  b.wallDoors('wall_meet_w', 'z', 3.0, -5, -1.2, [{ at: -2.2, w: 0.9, swing: 1 }]);
  b.wall('wall_meet_s', 2.95, -1.2, 7, -1.2);
  b.wallDoors('wall_pantry', 'z', 4.2, 1.6, 5, [{ at: 2.6, w: 1.1, swing: 0 }]);
  b.wall('wall_pantry_n', 4.15, 1.6, 7, 1.6);
  zone(5.0, -3.1, 3.9, 3.7, 'carpet_tile', 'carpet', { tint: '#8fa0b8' });
  zone(5.6, 3.3, 2.7, 3.35, 'tiles', 'tile');
  const chairs = ['chair_school', 'chair_school', 'armchair', 'chair_school'];
  let k = 0;
  const desk = (x, z, face) => { // face S: the worker sits south of the desk
    const s = face === S ? 1 : -1;
    put('desk_metal', x, z, face, { scale: 0.86 });
    put(chairs[k % 4], x + ((k * 7) % 5 - 2) * 0.07, z + s * (0.76 + (k % 3) * 0.09 + (k % 4 === 2 ? 0.09 : 0)), (face === S ? N : S) + ((k * 5) % 7 - 3) * 0.12);
    deco('laptop', x - 0.1, 0.68, z, face, { scale: 0.75 });
    if (k % 2) deco('desk_lamp', x + 0.65, 0.68, z - s * 0.15, face + 0.6, { scale: 0.75 }); else deco('plant_c', x + 0.7, 0.68, z - s * 0.2);
    if (k % 3 === 0) deco('notebooks', x - 0.55, 0.68, z + s * 0.1, 0.4);
    k++;
  };
  for (const x of [-5.0, -3.25, -1.5, 0.25]) for (const [z, f] of [[-3.05, N], [-2.2, S], [2.2, N], [3.05, S]]) desk(x, z, f);
  for (const z of [-2.63, 2.63]) parts('screen', -2.375, z, 0, [[-3.5, 0.3, -0.02, 3.5, 1.15, 0.02, 'tex:fabric']]);
  // cable covers across the aisles
  for (const [x, z, len] of [[-0.6, 0, 2.0], [2.15, 2.6, 1.6]]) for (const s of [0, PI]) b.ramp(x - Math.cos(s) * 0.03, z, s, [0.06, 0.012, len], 'metal', { kind: 'cable_cover' });
  put('table_long', 5.0, -3.2, 0, { id: 'meeting_table' });
  for (const [x, z, y] of [[4.3, -4.25, S], [5.4, -4.25, S], [4.4, -2.1, N], [5.5, -2.15, N + 0.2], [6.55, -3.2, W]]) put('chair_dining', x, z, y);
  put('chalkboard', 6.4, -1.75, W * 1.3);
  put('coffee_cart', 5.8, 4.4, N); put('table_round', 5.9, 2.75, 0, { scale: 0.7, id: 'pantry_table' }); put('stool', 5.1, 2.5, 0); put('stool', 6.6, 2.4, 1);
  parts('cooler', 4.6, 4.72, 0, [[-0.16, 0, -0.16, 0.16, 0.95, 0.16, WHITE], [-0.12, 0.95, -0.12, 0.12, 1.3, 0.12, '#8fc3e8'], [-0.05, 0.7, -0.19, 0.05, 0.74, -0.16, '#3a6ea8']]);
  parts('copier', 2.45, 4.55, 0, [[-0.35, 0.05, -0.33, 0.35, 0.75, 0.33, '#d9dbdc'], [-0.33, 0, -0.3, 0.33, 0.05, 0.3, '#2a2a2a'], [-0.35, 0.75, -0.33, 0.35, 0.95, 0.33, '#4b4f54'], [-0.6, 0.5, -0.2, -0.35, 0.52, 0.2, '#c4c6c8'], [-0.3, 0.2, -0.345, 0.3, 0.215, -0.33, '#777777'], [-0.3, 0.42, -0.345, 0.3, 0.435, -0.33, '#777777']], { id: 'copier' });
  put('drawers', -6.7, -4.0, E); put('shelf_steel', -6.72, 3.9, E); put('display_shelf', -6.75, 2.5, 0);
  put('plant_d', 2.4, -4.4, 0); put('plant_b', -6.4, 0.95, 0); put('plant_b', 6.4, 0.95, 1); put('extinguisher', 2.65, -0.85, W);
  put('trash_metal', 1.75, -2.65, 0, { scale: 0.55 }); put('trash_metal', 1.75, 3.6, 0, { scale: 0.55 });
  put('sofa_a', 5.6, -0.6, S, { id: 'sofa' }); put('side_table', 4.2, -0.8, 0);
  put('carton', -6.3, -2.6, 0.3); put('carton', 1.35, 1.2, -0.4); put('crate_plastic', 3.4, 4.5, 0.2); put('suitcase', -6.45, -0.9, E);
  put('wet_floor', 3.55, 2.4, 0.8); b.ball(2.7, 0.4); b.bottle(1.6, -0.6, '#3a78c2'); b.cup(-2.2, 0.35);
  for (const x of [-5.2, -2.6, 0]) decor.push({ kind: 'window', x, z: -5, yaw: S, w: 2.2, h: 1.5, y: 0.8 }, { kind: 'window', x, z: 5, yaw: N, w: 2.2, h: 1.5, y: 0.8 });
  deco('clock_wall', 2.94, 1.9, -3.6, W); deco('picture_a', 5.6, 1.4, -1.13, S, { scale: 1.4 });
  decor.push({ kind: 'cable', pts: [[-4.2, 1.7], [-4.0, 1.45], [-3.5, 1.4], [-3.0, 1.6]] }, { kind: 'cable', pts: [[-0.6, -1.75], [-0.3, -1.4], [0.3, -1.45], [0.6, -1.7]] });
  return finish(b, { title: '办公室（14×10 m）', room: { w: 14, d: 10 }, floor: { friction: 0.55, visual: 'real', tex: 'carpet_tile', mat: 'carpet' }, rough: true,
    interior: { height: 2.8, wall: 'plaster_grey', env: 'office', ceiling: 'panel' }, car: { start: [-5.6, 0, 0] },
    views: [[-1.5, 0, 0.9], [0.9, 0.1, -1.0], [2.3, -2.2, 0], [2.0, 0.4, 0.2], [3.7, 2.9, 0.1]],
    rooms: [['办公区', -2.4, 0], ['会议室', 5, -3.2], ['茶水间', 5.6, 3.4], ['休息区', 5.4, 0.3]] });
}

// ------------------------------------------------------------------ warehouse
function pallet(x, z, y = 0) { // EUR pallet 1.2 x 0.8 x 0.144, placed in the parent's frame
  if (y > 1) return [[x - 0.6, y + 0.1, z - 0.4, x + 0.6, y + 0.144, z + 0.4, 'tex:wood_rough'], ...[-0.35, 0, 0.35].map(dz => [x - 0.6, y, z + dz - 0.05, x + 0.6, y + 0.1, z + dz + 0.05, 'tex:wood_rough'])]; // up on a rack
  const p = [];
  for (const dz of [-0.35, 0, 0.35]) p.push([x - 0.6, y, z + dz - 0.05, x + 0.6, y + 0.022, z + dz + 0.05, 'tex:wood_rough']);
  for (const dz of [-0.35, 0, 0.35]) for (const dx of [-0.527, 0, 0.527]) p.push([x + dx - 0.07, y + 0.022, z + dz - 0.05, x + dx + 0.07, y + 0.1, z + dz + 0.05, 'tex:wood_rough']);
  for (let i = 0; i < 5; i++) p.push([x - 0.6, y + 0.1, z - 0.4 + i * 0.1675, x + 0.6, y + 0.144, z - 0.4 + i * 0.1675 + 0.13, 'tex:wood_rough']);
  return p;
}
function warehouse() {
  const b = builder(), { put, parts, decor, deco } = b;
  b.room(24, 16, 0.2);
  let s = 5; const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  const BAY = 2.7, BLUE = '#1f4f9a|m', ORANGE = '#e06a1b|m';
  const cartons = (x, y, z, layers) => { // 2 x 2 cartons per layer on a pallet
    for (let l = 0; l < layers; l++) for (const dx of [-0.29, 0.29]) for (const dz of [-0.2, 0.2]) if (l < layers - 1 || rnd() < 0.8) deco('carton_lo', x + dx, y + l * 0.335, z + dz, E + (rnd() - 0.5) * 0.08);
  };
  const rack = (x0, z, bays) => { // along x from x0, 1.0 m deep
    const p = [];
    for (let i = 0; i <= bays; i++) for (const dz of [-0.48, 0.48]) {
      const x = i * BAY; p.push([x - 0.045, 0, dz - 0.035, x + 0.045, 5.0, dz + 0.035, BLUE], [x - 0.08, 0, dz - 0.07, x + 0.08, 0.01, dz + 0.07, STEEL]);
      if (dz < 0) for (let h = 0.3; h < 4.8; h += 0.6) p.push([x - 0.015, h, -0.48, x + 0.015, h + 0.03, 0.48, BLUE]);
    }
    for (const y of [1.45, 2.95, 4.45]) for (const dz of [-0.48, 0.48]) p.push([0.045, y, dz - 0.025, bays * BAY - 0.045, y + 0.12, dz + 0.025, ORANGE]);
    for (let i = 0; i < bays; i++) for (const dx of [0.7, 2.0]) for (const [l, y] of [0, 1.57, 3.07].entries()) {
      if (rnd() < 0.12) continue;
      p.push(...pallet(i * BAY + dx, 0, y));
      if (rnd() < 0.93) {
        if (l === 0 || rnd() < 0.45) cartons(x0 + i * BAY + dx, y + 0.144, z, 2 + Math.floor(rnd() * 2));
        else p.push([i * BAY + dx - 0.56, y + 0.144, -0.37, i * BAY + dx + 0.56, y + 0.144 + 0.75 + rnd() * 0.3, 0.37, rnd() < 0.5 ? '#b99868' : '#c8ccd0']);
      }
      if (l === 0) p.push([i * BAY + dx - 0.54, 0.144, -0.38, i * BAY + dx + 0.54, 0.4, 0.38, 'none']); // the load is solid
    }
    parts('rack', x0, z, 0, p);
  };
  rack(-6.5, -7.35, 6); rack(-6.5, -3.95, 6); rack(-6.5, -2.85, 6); rack(-6.5, 0.55, 6); rack(-6.5, 1.65, 6); rack(-6.5, 5.05, 5);
  // loading dock: a platform 12 cm high with a ramp
  const slab = { x: -10.4, z: -5.2, w: 3.2, d: 5.0, h: 0.12 };
  parts('dock', slab.x, slab.z, 0, [[-1.6, 0, -2.5, 1.6, 0.12, 2.5, 'tex:concrete_floor']], { ground: true });
  b.ramp(-10.4, -1.95, E, [1.5, 0.12, 1.8], 'metal');
  for (const z of [-6.4, -4.0]) decor.push({ kind: 'shutter', x: -12, z, yaw: E, w: 2.2, h: 2.8, y: 0.12 });
  put('hand_truck', -9.6, 1.0, 0.6); put('tool_cart', -11.2, 3.2, E); put('storage_cart', -11.0, 5.2, E); put('tool_chest', -11.65, 1.9, E);
  put('generator', -9.0, 6.9, 0.3); put('propane', -10.2, 7.4, 0); put('propane', -9.75, 7.45, 1);
  for (const [x, z] of [[10.9, -7.2], [11.45, -6.8], [10.95, -6.5], [11.5, -6.1]]) put(x > 11.2 ? 'barrel_red' : 'barrel_blue', x, z, x * 3);
  for (const [i, [x, z]] of [[-11.5, 7.2], [-11.5, 6.65]].entries()) { put('crate_military', x + 0.2, z, 0.05 * i); }
  put('ladder', 10.9, -4.6, 1.2); put('extinguisher', 11.6, -2.0, W); put('extinguisher', -7.6, 7.75, N);
  put('crate_wood', 10.9, 0.2, 0.2); put('crate_wood_b', 11.2, 1.4, W + 0.2); put('container_plastic', 10.6, 2.6, 0.5); put('container_plastic', 11.3, 2.7, -0.2);
  for (const [i, [x, z]] of [[11.3, 4.2], [10.75, 4.4], [11.2, 4.9]].entries()) put('tyre', x, z, i);
  for (const [x, z, y] of [[9.3, 6.9, 0.05], [10.2, 6.9, -0.05]]) { put('cement_bag', x, z, y); put('cement_bag', x + 0.03, z + 0.02, y + 0.1, { y: 0.17 }); }
  parts('pallet_stack', 8.6, 5.2, 0.1, [0, 1, 2, 3].flatMap(l => pallet(0, 0, l * 0.146)));
  parts('pallet', -8.3, 4.1, 0.5, pallet(0, 0));
  put('carton', 0.4, -5.7, 0.4); put('carton', 4.9, -1.0, -0.3); put('carton', -3.4, 3.2, 1.1); put('crate_plastic', 9.9, -1.1, 0.2); put('crate_plastic', 9.8, -1.8, 1.4);
  put('wet_floor', 9.6, 3.4, W); put('wet_floor', -8.0, -2.3, 0.4); b.ball(-7.8, 2.6);
  put('trash_metal', 11.5, 7.4, 0); put('chair_plastic', -8.2, -7.2, 0.5); put('table_dining', -8.4, 5.6, 0, { scale: 0.9 });
  for (const z of [-5.65, -1.15, 3.35]) for (const s2 of [-1, 1]) decor.push({ kind: 'line', x: 1.6, z: z + s2 * 0.95, w: 16.6, d: 0.08, color: '#e8c21a' });
  decor.push({ kind: 'line', x: -7.6, z: 0.3, w: 0.1, d: 15, color: '#e8c21a' }, { kind: 'line', x: 10.05, z: 0.3, w: 0.1, d: 15, color: '#e8c21a' },
    { kind: 'hazard', x: -10.4, z: -2.68, w: 3.2, d: 0.12, y: 0.122 });
  return finish(b, { title: '仓库（24×16 m，货架通道）', room: { w: 24, d: 16 }, floor: { friction: 0.6, visual: 'real', tex: 'concrete_floor', mat: 'concrete' }, rough: true, slabs: [slab],
    interior: { height: 6.5, wall: 'corrugated', env: 'hall', ceiling: 'roof', far: 32, skirting: false }, car: { start: [-8.6, -1.15, 0] },
    views: [[-6, -1.15, 0], [-5, -5.65, 0.05], [9.2, 3.35, PI], [-10.4, -0.4, E], [10.0, 3.6, 1.1], [-8.8, 2.4, -2.2]],
    rooms: [['A 通道', 1.5, -5.65], ['B 通道', 1.5, -1.15], ['C 通道', 1.5, 3.35], ['装卸台', -10.4, -5.2], ['工具区', -10.6, 4], ['杂物区', 10.9, 1]] });
}

// ---------------------------------------------------------------- supermarket
function supermarket() {
  const b = builder(), { put, parts, decor, deco } = b;
  b.room(18, 14);
  let n = 0;
  // shelves along z; goods strips on both sides (drawn from assets/real/goods.webp)
  const gondola = (x, z, len, color) => {
    const h = 1.65, p = [[-0.42, 0, -len / 2, 0.42, 0.14, len / 2, '#cfd2d4'], [-0.02, 0.14, -len / 2, 0.02, h, len / 2, '#dfe1e2'], [-0.42, 0, -len / 2 - 0.03, 0.42, h, -len / 2, color], [-0.42, 0, len / 2, 0.42, h, len / 2 + 0.03, color]];
    const goods = [];
    for (const [l, y] of [0.14, 0.54, 0.92, 1.28].entries()) {
      const dp = l ? 0.36 : 0.42;
      if (l) p.push([-dp, y - 0.025, -len / 2, dp, y, len / 2, '#e6e7e8']);
      for (const s of [-1, 1]) { p.push([s < 0 ? -dp - 0.012 : dp, y - 0.045, -len / 2, s < 0 ? -dp : dp + 0.012, y - 0.005, len / 2, 'price']); goods.push([s * (dp - 0.05), y, s, (n * 5 + l * 3 + (s > 0 ? 1 : 0)) % 12]); }
    }
    p.push([-0.36, 0.14, -len / 2, 0.36, 0.4, len / 2, 'none']); // the goods are solid
    n++;
    parts('shelf', x, z, 0, p, { goods, len });
  };
  const COL = ['#c0392b', '#1f7a4d', '#2864a8', '#d08a1d', '#6b4a8f'];
  [-5.4, -2.9, -0.4, 2.1, 4.6].forEach((x, i) => { gondola(x, -3.0, 4.2, COL[i]); gondola(x, 2.0, 3.6, COL[(i + 2) % 5]); });
  // chiller along the north wall
  const len = 13;
  parts('chiller', -1.0, -6.6, 0, [[-len / 2, 0, -0.38, len / 2, 0.32, 0.4, '#e8eaec'], [-len / 2, 0.32, -0.38, len / 2, 2.0, -0.33, '#f4f6f8'], [-len / 2, 1.95, -0.38, len / 2, 2.15, 0.2, '#2a6fb0'], [-len / 2, 0.72, -0.33, len / 2, 0.74, 0.22, '#dfe3e6'], [-len / 2, 1.12, -0.33, len / 2, 1.14, 0.18, '#dfe3e6'], [-len / 2, 1.5, -0.33, len / 2, 1.52, 0.14, '#dfe3e6'],
    [-len / 2 - 0.04, 0, -0.38, -len / 2, 2.15, 0.4, '#d0d4d8'], [len / 2, 0, -0.38, len / 2 + 0.04, 2.15, 0.4, '#d0d4d8'], [-len / 2, 0.29, 0.4, len / 2, 0.33, 0.42, '#2a6fb0']],
  { goodsZ: [[0.3, 0.33, 1], [0.18, 0.74, 3], [0.14, 1.14, 7], [0.1, 1.52, 1]], len });
  // produce: tables of crates with fruit
  for (const [x, z, f] of [[7.7, -4.2, 'apple'], [7.7, -2.7, 'pomegranate'], [7.7, -1.2, 'lemon'], [7.7, 0.3, 'bananas']]) {
    parts('produce', x, z, 0, [[-0.55, 0.5, -0.65, 0.55, 0.56, 0.65, 'tex:wood_table'], ...[[-0.5, -0.6], [0.44, -0.6], [-0.5, 0.54], [0.44, 0.54]].map(([a, c]) => [a, 0, c, a + 0.06, 0.5, c + 0.06, 'tex:wood_table']), [-0.5, 0.12, -0.6, 0.5, 0.15, 0.6, 'tex:wood_table']]);
    for (const dx of [-0.27, 0.27]) for (const dz of [-0.32, 0.32]) {
      deco('crate_plastic', x + dx, 0.56, z + dz, 0, { scale: 0.95 });
      if (f === 'bananas') deco(f, x + dx, 0.68, z + dz, dx * 3, { scale: 0.7 });
      else for (let i = 0; i < 12; i++) deco(f, x + dx - 0.15 + (i % 4) * 0.1, 0.7, z + dz - 0.1 + Math.floor(i / 4) * 0.1, i);
    }
    put('crate_plastic', x - 0.05, z + 0.0, 0, { mass: 0, y: 0.15, scale: 0.95, id: `crate_${f}` });
  }
  // checkouts
  for (const x of [-4.6, -2.0, 0.6]) {
    parts('checkout', x, 5.35, 0, [[-0.35, 0, -0.9, 0.35, 0.78, 0.9, '#5a6068'], [-0.35, 0, -0.92, 0.35, 0.1, 0.92, '#2b2d30'], [-0.38, 0.78, -0.93, 0.38, 0.84, 0.93, '#c9ccd0'], [-0.25, 0.84, -0.85, 0.25, 0.845, 0.3, '#1b1b1b'], [-0.36, 0.3, -0.905, 0.36, 0.42, 0.905, '#c0392b'], [0.3, 0.84, 0.8, 0.34, 2.0, 0.84, STEEL], [0.12, 1.9, 0.78, 0.52, 2.15, 0.86, '#f2f2f2']]);
    deco('cash_register', x + 0.05, 0.84, 0.65 + 5.35, N, { scale: 0.7 }); put('stool', x + 0.75, 5.75, x);
  }
  // baskets, displays, clutter
  for (let i = 0; i < 4; i++) deco('crate_plastic_b', 3.0, i * 0.12, 5.9, E, {}); put('crate_plastic_b', 3.0, 5.9, E, { id: 'baskets' });
  parts('display', 6.0, 4.6, 0.15, [...pallet(0, 0), [-0.55, 0.144, -0.36, 0.55, 0.4, 0.36, 'none']]);
  for (let l = 0; l < 3; l++) for (const [dx, dz] of [[-0.29, -0.2], [0.29, -0.2], [-0.29, 0.2], [0.29, 0.2]]) if (l < 2 || dx < 0) deco('carton_lo', 6.0 + dx, 0.144 + l * 0.335, 4.6 + dz, E);
  put('shelf_steel_b', -8.6, 0.9, E); put('rack_worn', -8.65, -4.6, E); put('storage_cart', -7.9, 3.3, 0.2);
  put('carton', -7.6, -2.6, 0.4); put('carton', -7.95, -2.0, -0.2); put('carton', 1.1, 4.0, 0.7);
  put('wet_floor', -1.7, 0.3, 0.6); put('trash_metal', 5.0, 6.5, 0, { scale: 0.7 }); put('plant_d', 8.4, 6.3, 0); put('plant_b', -8.4, 6.3, 0); put('extinguisher', 8.65, 2.2, W); put('chalkboard', 7.6, 2.6, W);
  put('apple', 6.6, -2.0, 0, { id: 'apple' }); put('apple', 6.35, -0.4, 1, { id: 'apple2' }); b.bottle(-1.7, -1.4, '#3a78c2'); b.bottle(0.9, 1.0); b.ball(3.3, 0.0);
  for (const x of [-6.4, 2.4, 5]) decor.push({ kind: 'window', x, z: 7, yaw: N, w: 2.2, h: 2.2, y: 0.15 });
  [['饮料', -4.15], ['粮油', -1.65], ['清洁', 0.85], ['零食', 3.35]].forEach(([text, x]) => decor.push({ kind: 'sign', text, x, z: -0.4, y: 2.45, yaw: S }));
  return finish(b, { title: '超市（18×14 m）', room: { w: 18, d: 14 }, floor: { friction: 0.5, visual: 'real', tex: 'tiles_white', mat: 'tile' },
    interior: { height: 3.4, wall: 'plaster', env: 'shop', ceiling: 'panel', far: 26 }, car: { start: [-6.9, -0.4, 0] },
    views: [[-4.15, -0.6, E], [0.85, -0.6, 1.5], [6.2, 1.2, 1.35], [-0.7, 4.2, -1.9], [3.3, 3.9, 2.0]],
    rooms: [['冷柜', -1, -6], ['蔬果', 6.6, -2], ['收银台', -2, 6.3], ['中央通道', -1.7, -0.4], ['理货区', -7.9, -3.6]] });
}

// ----------------------------------------------------------------- city block
function cityBlock() {
  const b = builder(), { put, parts, zone, decor, deco } = b, objects = b.objects;
  const HALF = 25, R = 3.5, H = 0.12, c = (HALF + R) / 2, w = HALF - R;
  const slabs = [];
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    slabs.push({ x: sx * c, z: sz * c, w, d: w, h: H, mat: 'pavement' });
    parts('sidewalk', sx * c, sz * c, 0, [[-w / 2, 0, -w / 2, w / 2, H - 0.002, w / 2, 'tex:paving'],
      [sx > 0 ? -w / 2 - 0.0 : w / 2 - 0.15, 0, -w / 2, sx > 0 ? -w / 2 + 0.15 : w / 2, H, w / 2, '#b7b4ac'], [-w / 2, 0, sz > 0 ? -w / 2 : w / 2 - 0.15, w / 2, H, sz > 0 ? -w / 2 + 0.15 : w / 2, '#b7b4ac']], { ground: true });
  }
  // kerb ramps at the crossings (the car cannot climb the 12 cm kerb)
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    b.ramp(sx * 5.4, sz * (R - 0.5), sz > 0 ? W : E, [1.0, H, 1.5], 'paving', { kind: 'kerb_ramp' }); // up from the east-west road
    b.ramp(sx * (R - 0.5), sz * 5.4, sx > 0 ? 0 : N, [1.0, H, 1.5], 'paving', { kind: 'kerb_ramp' }); // up from the north-south road
  }
  for (const s of [-1, 1]) for (let i = 0; i < 5; i++) {
    const q = -1.8 + i * 0.9;
    decor.push({ kind: 'line', x: s * 5.4, z: q, w: 2.2, d: 0.45, color: '#c4c3bd' }, { kind: 'line', x: q, z: s * 5.4, w: 0.45, d: 2.2, color: '#c4c3bd' });
  }
  for (const s of [-1, 1]) for (let i = 0; i < 6; i++) decor.push({ kind: 'line', x: s * (8.6 + i * 2.8), z: 0, w: 1.5, d: 0.12, color: '#c4c3bd' }, { kind: 'line', x: 0, z: s * (8.6 + i * 2.8), w: 0.12, d: 1.5, color: '#c4c3bd' });
  // buildings: north-west and north-east blocks, shops at street level
  let sd = 9; const rnd = () => (sd = (sd * 1664525 + 1013904223) >>> 0) / 4294967296;
  const building = (x, z, bw, bd, bh, tex, faces) => {
    parts('building', x, z, 0, [[-bw / 2, H, -bd / 2, bw / 2, bh, bd / 2, 'tex:' + tex], [-bw / 2 - 0.05, H, -bd / 2 - 0.05, bw / 2 + 0.05, H + 0.35, bd / 2 + 0.05, 'tex:concrete_wall'], [-bw / 2 - 0.12, bh, -bd / 2 - 0.12, bw / 2 + 0.12, bh + 0.25, bd / 2 + 0.12, 'tex:concrete_wall']]);
    for (const f of faces) decor.push({ kind: 'facade', x: x + Math.sin(f) * (bw / 2 + 0.055), z: z + Math.cos(f) * (bd / 2 + 0.055), yaw: f, w: Math.abs(Math.sin(f)) > 0.5 ? bd : bw, y: H, h: bh, seed: Math.floor(rnd() * 1000) });
  };
  building(-10.6, -11.4, 7, 9, 11, 'brick_red', [S, E]); building(-20.0, -10.6, 9.5, 7.4, 9, 'cladding', [S]); building(-11.6, -21, 9, 7.6, 12, 'plaster', [E]);
  building(10.8, -10.9, 7.4, 8, 12, 'brick_old', [S, W]); building(20, -10.8, 9, 7.8, 9.5, 'concrete_wall', [S]); building(11.3, -20.8, 8.4, 8, 10, 'brick_red', [W]);
  building(-17.5, 20.5, 14, 8, 10, 'plaster_grey', [N, E]); building(20.5, 20, 8.6, 9, 11, 'brick_old', [N, W]);
  // south-west: pocket park; south-east: parking lot
  zone(-15.5, 11.2, 12.5, 7.6, 'grass', 'pavement', { y: H + 0.004 }); zone(13.6, 10.2, 11, 9.4, 'asphalt', 'asphalt', { y: H + 0.004 });
  const P = { y: H };
  for (const [t, x, z, s] of [['tree_broad', -11.2, 9.4, 1], ['tree_jacaranda', -18.8, 9.2, 1.05], ['tree_broad', -20.4, 13.4, 0.9], ['tree_fir', -13.2, 13.6, 1], ['tree_fir', -16.6, 13.8, 0.85],
    ['tree_jacaranda', 6.2, 21, 1], ['tree_broad', -5.0, -16, 0.85], ['tree_broad', 5.1, -16, 0.85], ['tree_jacaranda', -16.0, -5.1, 0.8], ['tree_jacaranda', 15.6, -5.2, 0.8], ['tree_broad', 21.5, -5.2, 0.8], ['tree_broad', -22, -5.1, 0.8], ['tree_broad', -5.0, 15.5, 0.85]]) put(t, x, z, x, { ...P, scale: s });
  for (const [t, x, z] of [['bush_a', -14.0, 9.0], ['bush_a', -21, 10.6], ['bush_b', -17.5, 12.2], ['bush_a', -10.3, 12.6], ['bush_c', -15.4, 14.6], ['bush_a', -19.2, 14.4]]) put(t, x, z, z, P);
  put('seating_street', -12.6, 6.4, N, { ...P, id: 'bench1' }); put('seating_street', -17.6, 6.4, N, { ...P, id: 'bench2' }); put('picnic_table', -15.6, 11.2, 0.4, { ...P, scale: 0.85 }); put('patio_set', 7.0, -6.15, 0.3, P); put('patio_set', 9.2, -6.1, -0.5, P); put('chalkboard', 6.0, -5.6, 0.5, P);
  for (const [x, z, y] of [[10.2, 9.6, 0], [13.4, 9.5, 0.03], [16.6, 9.7, N]]) put('car_covered', x, z, y, P);
  for (let i = 0; i < 4; i++) decor.push({ kind: 'line', x: 8.6 + i * 3.2, z: 9.6, w: 0.1, d: 4.8, y: H + 0.008, color: '#c4c3bd' });
  put('car_covered', 14.5, -2.55, E, {}); put('car_covered', -13.4, 2.5, W, {}); put('car_covered', -2.45, 14.4, 0, {});
  for (const [x, z] of [[-7.2, -4.1], [7.6, 4.1], [-4.1, 9.0], [4.1, -9.4], [-18.5, 4.1], [18.5, -4.1]]) put('street_lamp', x, z, 0, P);
  put('hydrant', 4.3, 7.2, 0, { ...P, id: 'hydrant' }); put('hydrant', -8.9, -4.2, 0, P);
  const A = (asset, x, z, yaw, idn, label) => objects.push({ id: idn, shape: 'mesh', asset, pos: [x, H, z], yaw, scale: 1, mass: 0, visual: 'asset', ...(label ? { label } : {}) });
  A('sign_post', 4.0, 4.0, 0, 'stop_sign_post'); A('stop_sign', 4.0, 4.0, 0, 'stop_sign', 'stop sign'); A('sign_post', -4.0, -4.0, N, 'stop_sign_post2'); A('stop_sign', -4.0, -4.0, N, 'stop_sign2', 'stop sign');
  A('bird_a', -10.6, 7.4, 1.2, 'bird1', 'bird'); A('bird_b', -11.1, 7.7, 2.8, 'bird2', 'bird');
  put('utility_box', -6.55, -7.8, E, P); put('utility_box', 6.6, 13.5, W, P); put('planter', 5.2, -7.5, E, P); put('planter', 5.2, -10.2, E, P); put('planter', -14.6, -6.6, 0, P); put('planter', -19.8, -6.5, 0, P);
  for (const z of [-7.5, -10.2]) decor.push({ kind: 'model', asset: 'real/bush_a', pos: [5.2, 0.42, z], yaw: z, scale: 0.7 });
  for (const x of [-14.6, -19.8]) decor.push({ kind: 'model', asset: 'real/bush_b', pos: [x, 0.42, -6.55], yaw: x, scale: 0.8 });
  put('trash_metal', -9.9, -6.0, 0, { ...P, scale: 0.9 }); put('trash_metal', 7.9, 5.0, 0, { ...P, scale: 0.9 }); put('aircon', 14.6, -6.55, S, P);
  put('trash_bag', -9.1, -6.1, 0.4, { y: H + 0.003 }); put('trash_bag', 8.75, 5.2, 1, { y: H + 0.003 }); put('carton', -9.4, -5.3, 0.5, { y: H + 0.003 });
  // road works on the east road
  put('road_barrier', 9.6, 1.1, E, {}); put('road_barrier', 9.6, 2.72, E + 0.1, {}); put('generator', 11.0, 2.4, 0.4); put('cement_bag', 10.6, 1.2, 0.3); put('wet_floor', 9.1, 0.4, W); put('hand_truck', 12.2, 1.6, 1.2);
  put('manhole', -8.4, -1.6, 0, {}).ground = true; put('manhole', 1.6, 9.6, 0, {}).ground = true;
  b.ball(2.3, -2.2); b.dog(-9.2, 5.6, 2.3, H); b.bottle(-4.7, 1.9);
  objects.find(o => o.id === 'bottle1').pos[1] = 0.13;
  // low walls at the end of the streets keep the car in
  for (const [i, [x, z, a, d]] of [[0, -HALF, 1, 0], [0, HALF, 1, 0], [-HALF, 0, 0, 1], [HALF, 0, 0, 1]].entries())
    b.wall(['wall_n', 'wall_s', 'wall_w', 'wall_e'][i], x - a * HALF, z - d * HALF, x + a * HALF, z + d * HALF, 0.2);
  return finish(b, { title: '城市街区（50×50 m）', room: { w: 50, d: 50 }, floor: { friction: 0.7, visual: 'real', tex: 'asphalt', mat: 'asphalt' }, rough: true, slabs, outdoor: true,
    sky: '#a9c7e8', env: 'street', fog: { color: '#c9d3dc', near: 16, far: 46 }, car: { start: [-7.0, 0.9, 0] },
    views: [[-6.8, -5.2, E * 0.6], [-9.0, 6.6, -2.8], [6.6, 1.6, 0.05], [5.4, 0.6, -E], [-5.3, 1.2, E], [6.2, 6.6, -0.5], [0.8, 8.4, 2.2]],
    rooms: [['十字路口', 0, 0], ['口袋公园', -15.5, 9.6], ['停车场', 13.6, 7.2], ['施工区', 11, 0.6], ['北街店铺', -10.6, -5.6], ['东北街角', 10.8, -5.6]] });
}

module.exports = { apartment, office, warehouse, supermarket, cityBlock };
