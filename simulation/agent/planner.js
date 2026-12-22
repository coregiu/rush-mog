'use strict';
// Planner = prompt + streaming parser + rule fast path.
//
// Protocol: the model answers with one JSON object per line (no prose):
//   {"do":"turn","degrees":90}
//   {"do":"move","direction":"forward","distance":1.2}
//   {"say":"短句"}                      optional, shown to the user
//   {"done":"一句话总结"}               the task is finished once the steps above succeed
//   {"continue":"要确认什么"}           run the steps above, then show me the results and ask again
// Each line is executed the moment it is complete, while the model is still writing the next
// one, so the car starts moving after the first ~15 tokens instead of after the whole answer.
const { catalog, SKILLS } = require('./skills');

const SYSTEM = `You control a small Mecanum-wheel robot car (Rush-MOG, 30 x 19 cm, top speed 1.3 m/s, camera 16 cm above the floor) through a library of local skills. The skills are closed-loop and fast; you only choose which to run, in order.

SKILLS
${catalog()}

COORDINATES: metres; x = forward at the start, z = to the right at the start; heading in degrees, 0 = initial forward, positive = turned left (counter-clockwise). "Remembered objects" have world coordinates you can use with go_to.

OUTPUT: only JSON objects, one per line, nothing else (no markdown, no prose):
{"do":"<skill>", ...arguments}
{"say":"<short note to the user, in the user's language>"}   (optional, at most one)
then finish with exactly one of
{"done":"<one-sentence result, in the user's language>"}      when these steps complete the task
{"continue":"<what you need to check>"}                       when you must see results before deciding more
Every line is executed as soon as you write it, so put the first action first and keep plans short.

RULES
- Prefer one complete plan + "done". Use "continue" only when the next steps depend on what the car will see or where it ends up.
- Use find/approach for objects instead of guessing angles; use go_to for remembered objects or points.
- Object labels are COCO classes (sports ball, chair, couch, tv, bottle, cup, potted plant, teddy bear, dog, dining table, person ...). The camera cannot recognise anything else (e.g. a cardboard box); distances from the camera are estimates (±10-20%).
- Mecanum: to shift sideways use move left/right, do not turn-move-turn.
- If a step failed (REFLEX STOP / ERROR), the remaining steps were cancelled: plan around the cause (back off, sidestep, try another way) or report with "done".
- Distances: "a bit" ~0.2 m, "a little further" ~0.5 m. Default turn for "turn left" is 90.
- Report honestly: in "done", claim only what the step results show (distances, what the camera confirmed); say plainly which goals were not reached or not confirmed.
- If the request is not about driving the car, answer with {"done":"<reply>"}.`;

const f2 = (v) => (v == null ? '?' : (+v).toFixed(2));

function observation(o) {
  const lines = [];
  lines.push(`Car: x=${f2(o.pose.x)} z=${f2(o.pose.z)} heading=${Math.round(o.pose.yaw)}°, front obstacle ${o.pose.estimated ? 'unknown (this car has no distance sensor: use look, keep moves short)' : o.pose.tof == null ? '> 2 m' : f2(o.pose.tof) + ' m'}${o.pose.blocked ? ', BLOCKED' : ''}${o.pose.estimated ? ' (pose estimated, no odometry)' : ''}.`);
  if (o.visible) lines.push(`Camera detector sees now${o.backend ? ` (${o.backend})` : ''}: ${o.visible.length ? o.visible.map(v => `${v.label} ~${v.distance} m ${v.bearingDeg >= 0 ? 'left' : 'right'} ${Math.abs(v.bearingDeg)}°${v.confirmed === false ? '?' : ''}`).join('; ') : 'nothing it recognises'} (estimates; it can miss or confuse objects).`);
  if (o.memory && o.memory.length) lines.push(`Remembered objects: ${o.memory.map(m => `${m.label}${m.n > 1 ? '#' + m.n : ''} (${f2(m.x)}, ${f2(m.z)})`).join('; ')}.`);
  return lines.join('\n');
}

// incremental JSON-lines parser that tolerates ``` fences, commas and several objects on a line
class LineParser {
  constructor() { this.buf = ''; }
  push(text) {
    this.buf += text;
    const out = [];
    for (;;) {
      const obj = this.extract();
      if (!obj) break;
      out.push(obj);
    }
    return out;
  }
  extract() {
    const s = this.buf;
    const start = s.indexOf('{');
    if (start < 0) { this.buf = s.slice(Math.max(0, s.length - 1)); return null; }
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        this.buf = s.slice(i + 1);
        try { return JSON.parse(s.slice(start, i + 1)); } catch { return { bad: s.slice(start, i + 1) }; }
      }
    }
    return null; // incomplete
  }
}

// normalise a parsed line into an action
function toAction(o) {
  if (!o || typeof o !== 'object') return null;
  if (o.bad) return { kind: 'bad', text: o.bad };
  if (o.done != null) return { kind: 'done', text: String(o.done) };
  if (o.continue != null) return { kind: 'continue', text: String(o.continue) };
  if (o.say != null) return { kind: 'say', text: String(o.say) };
  const name = o.do || o.skill || o.action;
  if (name) { const { do: _d, skill: _s, action: _a, ...args } = o; return { kind: 'skill', name, args }; }
  return { kind: 'bad', text: JSON.stringify(o) };
}

// ---------------------------------------------------------------- fast path
// Simple commands are parsed locally (0 ms, no model): "前进1米", "左转90度然后后退半米",
// "找球", "去沙发那里", "stop", "turn right 45".  Anything else goes to the LLM.
const CN = { 零: 0, 一: 1, 二: 2, 两: 2, 俩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function cnNum(s) {
  if (s == null || s === '') return null;
  if (/^\d+(\.\d+)?$/.test(s)) return +s;
  if (s === '半') return 0.5;
  let m = s.match(/^(.+)[点.](.+)$/);
  if (m) { const a = cnNum(m[1]), b = m[2].split('').map(c => CN[c] ?? (/\d/.test(c) ? +c : NaN)).join(''); return a != null && !/NaN/.test(b) ? +(a + '.' + b) : null; }
  let total = 0, cur = 0;
  for (const c of s) {
    if (c in CN) cur = CN[c];
    else if (c === '十') { total += (cur || 1) * 10; cur = 0; }
    else if (c === '百') { total += (cur || 1) * 100; cur = 0; }
    else if (c === '半') { total += 0.5; }
    else return null;
  }
  return total + cur;
}
const NUM = '(\\d+(?:\\.\\d+)?|[零一二两俩三四五六七八九十百半点]+)';
const UNIT = '(米|m|公尺|厘米|公分|cm)?';
function dist(n, u, suffixHalf) {
  let v = cnNum(n);
  if (v == null) return null;
  if (u && /厘米|公分|cm/.test(u)) v /= 100;
  if (suffixHalf) v += 0.5;
  return v;
}

const MOVE_WORDS = [
  [/^(?:向|往)?前(?:进|走|移|开)?|^forward|^go forward|^ahead/i, 'forward'],
  [/^(?:向|往)?后(?:退|走|移)?|^倒车|^back(?:ward)?/i, 'backward'],
  [/^(?:向|往)?左(?:移|平移|横移)|^strafe left|^shift left/i, 'left'],
  [/^(?:向|往)?右(?:移|平移|横移)|^strafe right|^shift right/i, 'right'],
  [/^左前(?:方)?(?:走|移|进)?/, 'forward_left'], [/^右前(?:方)?(?:走|移|进)?/, 'forward_right'],
  [/^左后(?:方)?(?:退|走|移)?/, 'backward_left'], [/^右后(?:方)?(?:退|走|移)?/, 'backward_right'],
];

function parseOne(raw, labels) {
  let s = raw.trim().replace(/^(请|麻烦|帮我|给我|小车|车子|你)+/, '').replace(/(一下|吧|啊|呀|哦|了)+$/, '').trim();
  if (!s) return [];
  if (/^(停|停止|停车|别动|stop|halt)$/i.test(s)) return [{ name: 'stop', args: {} }];
  if (/^(看看|看一下|看|观察|look|look around)$/i.test(s)) return [{ name: 'look', args: {} }];
  if (/^(掉头|调头|向后转|turn around|u-?turn)$/i.test(s)) return [{ name: 'turn', args: { degrees: 180 } }];
  if (/^(转一圈|原地转一圈|转圈|spin around)$/i.test(s)) return [{ name: 'turn', args: { degrees: 360 } }];
  if (/^(回家|回原点|回到原点|回起点|回到起点|go home|return home)$/i.test(s)) return [{ name: 'go_to', args: { x: 'home.x', z: 'home.z', heading: 'home.yaw' } }];
  let m = s.match(new RegExp(`^(?:向|往)?(左|右)(?:转|拐)${NUM}?(?:度|°)?$`)) || s.match(/^turn (left|right)(?: (\d+(?:\.\d+)?))?(?: ?deg(?:rees)?)?$/i);
  if (m) {
    const deg = m[2] != null ? cnNum(m[2]) : 90;
    if (deg == null) return null;
    return [{ name: 'turn', args: { degrees: /左|left/i.test(m[1]) ? deg : -deg } }];
  }
  for (const [re, dir] of MOVE_WORDS) {
    const mm = s.match(re);
    if (!mm) continue;
    const rest = s.slice(mm[0].length).trim();
    if (!rest) return [{ name: 'move', args: { direction: dir, distance: 0.5 } }];
    const d = rest.match(new RegExp(`^${NUM}\\s*${UNIT}(半)?$`, 'i'));
    if (!d) return null;
    const v = dist(d[1], d[2], d[3]);
    return v != null && v > 0 && v <= 8 ? [{ name: 'move', args: { direction: dir, distance: +v.toFixed(3) } }] : null;
  }
  m = s.match(/^(?:找|找到|寻找|搜索|find|look for|search for)\s*(?:一下)?(?:那个|一个)?(.+?)$/i);
  if (m && labels(m[1])) return [{ name: 'find', args: { label: labels(m[1]) } }];
  m = s.match(/^(?:去|到|走到|开到|靠近|接近|过去|go to|drive to|approach)\s*(?:那个)?(.+?)(?:那里|那儿|旁边|前面|跟前)?$/i);
  if (m && labels(m[1])) return [{ name: 'approach', args: { label: labels(m[1]) } }];
  return null;
}

// returns [{name,args}] or null when the LLM is needed
function fastPath(text, labelOf) {
  const parts = String(text).split(/[,，;；。!！\n]|\.(?!\d)|然后|接着|之后|再|and then|then/i).map(x => x.trim()).filter(Boolean);
  if (!parts.length) return null;
  const out = [];
  for (const p of parts) { const r = parseOne(p, labelOf); if (!r) return null; out.push(...r); }
  return out.length ? out : null;
}

module.exports = { SYSTEM, observation, LineParser, toAction, fastPath, cnNum, SKILLS };
