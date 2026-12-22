'use strict';
// Scene catalogue.  A scene is plain JSON shared by the physics world (hub)
// and the renderers (browser).  Units: metres, kg.  y is up.
//
// object: { id, shape: 'box'|'cylinder'|'sphere', size, pos:[x,y,z] (centre),
//           yaw (rad), mass (0 = static), friction, restitution,
//           visual: renderer hint, color, label (what it is, COCO class if any) }

function wall(id, x, z, w, d, h = 0.45) {
  return { id, shape: 'box', size: [w, h, d], pos: [x, h / 2, z], mass: 0, friction: 0.4, visual: 'wall', color: '#e9e4da' };
}

function room(w, d) {
  const t = 0.08;
  return [
    wall('wall_n', 0, -d / 2 - t / 2, w + 2 * t, t),
    wall('wall_s', 0, d / 2 + t / 2, w + 2 * t, t),
    wall('wall_w', -w / 2 - t / 2, 0, t, d),
    wall('wall_e', w / 2 + t / 2, 0, t, d),
  ];
}

function table(id, x, z, yaw = 0) {
  // 1.2 x 0.7 m dining table, top at 0.74 m; the car fits underneath
  const parts = [];
  const lx = 0.53, lz = 0.28;
  const c = Math.cos(yaw), s = Math.sin(yaw);
  const at = (dx, dz) => [x + dx * c - dz * s, z + dx * s + dz * c];
  parts.push({ id: `${id}_top`, shape: 'box', size: [1.2, 0.04, 0.7], pos: [x, 0.72, z], yaw, mass: 0, visual: 'tabletop', color: '#8b5a2b', label: 'dining table', group: id });
  let k = 0;
  for (const [dx, dz] of [[lx, lz], [lx, -lz], [-lx, lz], [-lx, -lz]]) {
    const [px, pz] = at(dx, dz);
    parts.push({ id: `${id}_leg${k++}`, shape: 'box', size: [0.05, 0.70, 0.05], pos: [px, 0.35, pz], yaw, mass: 0, visual: 'wood', color: '#6e4420', group: id });
  }
  return parts;
}

function chair(id, x, z, yaw = 0) {
  // heavy wooden chair, movable only with a lot of force
  return [{ id, shape: 'box', size: [0.44, 0.9, 0.44], pos: [x, 0.45, z], yaw, mass: 6.5, friction: 0.6, visual: 'chair', color: '#7a4a24', label: 'chair', hollow: true }];
}

const SCENES = {
  living_room: {
    title: '客厅（默认）',
    room: { w: 6, d: 5 },
    floor: { friction: 0.55, visual: 'wood', tex: 'laminate' },
    car: { start: [-2.2, 0.0, 0] }, // x, z, yaw(rad); yaw 0 = facing +x
    // looks only (real3d.js): the rug has no `mat`, the car drives on the reference floor everywhere
    interior: { height: 2.6, wall: 'plaster', env: 'home', ceiling: true },
    zones: [{ x: 0.75, z: 0.75, w: 2.5, d: 1.7, tex: 'rug', rug: true }],
    decor: [
      { kind: 'window', x: -1.2, z: 2.5, yaw: Math.PI, w: 1.5, h: 1.3, y: 0.85 }, { kind: 'window', x: -3, z: 0.4, yaw: Math.PI / 2, w: 1.6, h: 1.3, y: 0.85 },
      { kind: 'model', asset: 'real/picture_a', pos: [1.2, 1.35, 2.48], yaw: Math.PI, scale: 1.3 }, { kind: 'model', asset: 'real/clock_wall', pos: [-0.6, 1.7, -2.47], yaw: 0 },
      { kind: 'model', asset: 'real/vase', pos: [0.6, 0.74, -1.2], yaw: 0, scale: 0.8 }, { kind: 'model', asset: 'real/books', pos: [0.72, 0.45, -2.27], yaw: 0, scale: 0.7 },
      { kind: 'cable', pts: [[1.9, -2.42], [2.15, -2.35], [2.3, -2.44], [2.5, -2.47]] },
    ],
    views: [[-1.0, -0.55, 0], [-0.6, 1.3, 0.2], [2.2, 0.0, 2.9], [-2.3, 1.9, 0.6]],
    objects: [
      ...room(6, 5),
      ...table('table', 0.6, -1.2),
      ...chair('chair1', 0.6, -0.55, Math.PI),
      ...chair('chair2', 1.55, -1.2, -Math.PI / 2),
      { id: 'sofa', shape: 'box', size: [1.9, 0.8, 0.85], pos: [1.2, 0.4, 2.05], mass: 0, visual: 'couch', color: '#5b6f8f', label: 'couch' },
      { id: 'tv_stand', shape: 'box', size: [1.4, 0.45, 0.4], pos: [1.2, 0.225, -2.27], mass: 0, visual: 'cabinet', color: '#3b3b3b' },
      { id: 'tv', shape: 'box', size: [1.1, 0.65, 0.06], pos: [1.2, 0.78, -2.3], mass: 0, visual: 'tv', color: '#111111', label: 'tv' },
      { id: 'box_light', shape: 'box', size: [0.25, 0.2, 0.25], pos: [-0.8, 0.1, 0.6], mass: 0.35, friction: 0.45, visual: 'cardboard', color: '#c8a26b', label: 'cardboard box (light)' },
      { id: 'box_heavy', shape: 'box', size: [0.4, 0.4, 0.4], pos: [-1.2, 0.2, -1.4], mass: 18, friction: 0.6, visual: 'crate', color: '#9b7b4f', label: 'wooden crate (heavy)' },
      { id: 'ball', shape: 'sphere', size: [0.11], pos: [-0.4, 0.11, -0.2], mass: 0.42, friction: 0.6, restitution: 0.55, visual: 'soccer', color: '#ffffff', label: 'sports ball' },
      { id: 'bottle', shape: 'cylinder', size: [0.035, 0.26], pos: [-1.6, 0.13, 1.4], mass: 0.55, friction: 0.5, visual: 'bottle', color: '#2e8b57', label: 'bottle' },
      { id: 'cup', shape: 'cylinder', size: [0.042, 0.1], pos: [-1.9, 0.05, 1.0], mass: 0.25, friction: 0.5, visual: 'cup', color: '#e8e8e8', label: 'cup' },
      { id: 'plant', shape: 'cylinder', size: [0.16, 0.36], pos: [2.6, 0.18, -1.9], mass: 0, visual: 'plant', color: '#b5651d', label: 'potted plant' },
      { id: 'teddy', shape: 'box', size: [0.28, 0.4, 0.22], pos: [2.5, 0.2, 0.6], yaw: -Math.PI / 2, mass: 0.6, friction: 0.7, visual: 'teddy', color: '#a0703c', label: 'teddy bear' },
      { id: 'dog', shape: 'box', size: [0.6, 0.5, 0.22], pos: [-2.3, 0.25, -1.7], yaw: 0.4, mass: 0, visual: 'dog', color: '#c69c6d', label: 'dog' },
    ],
  },
  test_track: {
    title: '测试场（空地 + 标尺）',
    room: { w: 8, d: 8 },
    floor: { friction: 0.55, visual: 'grid', tex: 'concrete_floor' },
    car: { start: [0, 0, 0] },
    interior: { height: 4, wall: 'concrete_wall', env: 'hall', ceiling: 'roof', skirting: false },
    decor: [{ kind: 'shutter', x: -4, z: 0, yaw: Math.PI / 2, w: 2.4, h: 2.6, y: 0 }],
    views: [[0, 0.6, -Math.PI / 2], [0, -0.5, Math.PI / 2], [-3, 2, 0.3]],
    objects: [
      ...room(8, 8),
      { id: 'block_wall', shape: 'box', size: [0.1, 0.3, 1.5], pos: [2.0, 0.15, 0], mass: 0, visual: 'wall', color: '#d0c8b8' },
      { id: 'box_light', shape: 'box', size: [0.25, 0.2, 0.25], pos: [0, 0.1, 2.0], mass: 0.35, friction: 0.45, visual: 'cardboard', color: '#c8a26b', label: 'cardboard box (light)' },
      { id: 'box_heavy', shape: 'box', size: [0.4, 0.4, 0.4], pos: [0, 0.2, -2.0], mass: 18, friction: 0.6, visual: 'crate', color: '#9b7b4f', label: 'wooden crate (heavy)' },
    ],
  },
};

// generated scenes: built on first use (seeded, so always the same)
const GENERATED = {
  outdoor_park: { title: '户外公园（80×80 m 自然地形）', make: () => require('./outdoor').generate({ seed: 1 }) },
  // realistic maps (realscenes.js, models and textures from tools/realistic)
  apartment: { title: '多房间公寓（12×9 m）', make: () => require('./realscenes').apartment() },
  office: { title: '办公室（14×10 m）', make: () => require('./realscenes').office() },
  warehouse: { title: '仓库（24×16 m，货架通道）', make: () => require('./realscenes').warehouse() },
  supermarket: { title: '超市（18×14 m）', make: () => require('./realscenes').supermarket() },
  city_block: { title: '城市街区（50×50 m）', make: () => require('./realscenes').cityBlock() },
};
const generatedCache = {};

function getScene(name) {
  if (GENERATED[name]) {
    const s = generatedCache[name] || (generatedCache[name] = JSON.stringify({ name, ...GENERATED[name].make() }));
    return JSON.parse(s);
  }
  const s = SCENES[name];
  if (!s) return null;
  return JSON.parse(JSON.stringify({ name, ...s }));
}

const listScenes = () => [...Object.entries(SCENES), ...Object.entries(GENERATED)].map(([k, v]) => ({ name: k, title: v.title }));

module.exports = { SCENES, getScene, listScenes };
