'use strict';
// Agent loop: instruction -> (rule fast path | LLM plan, streamed) -> local skills -> results ->
// (replan if needed) -> done.
//
// Why it is fast
//   1. control loops are local (skills.js, 100 Hz); the model is never inside a control loop
//   2. the model writes a whole plan per call, not one tool call per round trip
//   3. streaming execution: each plan line starts executing as soon as it is complete
//   4. simple commands skip the model entirely (planner.fastPath, ~0 ms)
//   5. compact text observations (pose, objects in view, remembered objects) instead of images;
//      a stable, cached system prompt; temperature 0 / low effort; short outputs
//   6. a failing step cancels the rest of the plan and the stream at once (reflexes are local)
const { EventEmitter } = require('events');
const { runSkill, SkillAbort, labelMatches, SKILLS } = require('./skills');
const { SYSTEM, observation, LineParser, toAction, fastPath } = require('./planner');
const { loadConfig, makeLLM } = require('./llm');

// COCO classes the detector knows (a cardboard box, for example, is not one of them)
const CANON = ['ball', 'chair', 'couch', 'tv', 'bottle', 'cup', 'potted plant', 'teddy bear', 'dog', 'cat', 'person', 'dining table', 'bed', 'suitcase', 'backpack'];

class Agent extends EventEmitter {
  constructor(io, opt = {}) {
    super();
    this.io = io;
    this.config = loadConfig();
    this.profileName = opt.profile || this.config.default;
    this.cfg = { safetyM: opt.safetyM ?? this.config.safetyM ?? 0.18, maxRounds: opt.maxRounds || 6 };
    this.memory = new Map();   // id -> {id,label,x,z,t}
    this.history = [];         // [{instruction, result}] recent tasks, for "a bit more" style follow-ups
    this.home = null;
    this.current = null;       // {ctl, promise}
    this.llmCache = {};
  }

  // config.json profiles + ones registered at runtime (POST /profile {name, define})
  profiles() { return { ...this.config.profiles, ...(this.runtimeProfiles || {}) }; }
  setProfile(name, define) {
    this.config = loadConfig();
    if (define) { this.runtimeProfiles = { ...(this.runtimeProfiles || {}), [name]: { title: name, ...define } }; }
    if (!this.profiles()[name]) throw new Error('unknown profile ' + name);
    this.profileName = name;
  }
  llm() {
    const p = this.profiles()[this.profileName];
    if (!p || p.provider === 'rules') return null;
    const key = this.profileName + JSON.stringify(p);
    if (!this.llmCache[key]) this.llmCache[key] = makeLLM(p);
    return this.llmCache[key];
  }
  get busy() { return !!this.current; }

  // ---------------------------------------------------------- memory
  remember(objects, pose) {
    if (!objects || !pose || (pose.estimated && this.io.odo)) return; // odometry lost: positions are not to be trusted
    const camF = 0.13;
    for (const o of objects) {
      if (o.confirmed === false) continue;
      if (o.x != null) { this.memory.set(o.id || o.label, { id: o.id, label: o.label, x: o.x, z: o.z, t: Date.now() }); continue; } // world position from the tracker
      const a = (pose.yaw + o.bearingDeg) * Math.PI / 180, y = pose.yaw * Math.PI / 180;
      const cx = pose.x + camF * Math.cos(y), cz = pose.z - camF * Math.sin(y);
      this.memory.set(o.id || o.label, { id: o.id, label: o.label, x: cx + o.distance * Math.cos(a), z: cz - o.distance * Math.sin(a), t: Date.now() });
    }
  }
  memoryList() {
    const byLabel = {};
    return [...this.memory.values()].slice(-20).map(m => ({ ...m, n: (byLabel[m.label] = (byLabel[m.label] || 0) + 1) }));
  }
  labelOf(text) {
    const t = String(text || '').trim();
    if (!t) return null;
    for (const c of CANON) if (labelMatches(c, '', t)) return c;
    for (const m of this.memory.values()) if (labelMatches(m.label, m.id || '', t)) return m.label;
    return null;
  }

  // 'legacy' (the car as sold: camera + speed model only) or 'full' (odometry + front distance).
  // Coordinates start again, so everything remembered in the old ones is dropped.
  async setCarMode(mode) {
    await this.stop();
    if (this.current) await this.current.promise.catch(() => {});
    const P = this.io.perception, before = this.io.carMode;
    // simcam takes its boxes from the renderer: the car as sold has only its pictures.  Load the
    // picture detector first, so that a missing model leaves everything as it was
    if (mode === 'legacy' && P && P.backendName === 'simcam') { await P.setBackend('yolox'); this.fullBackend = 'simcam'; }
    await this.io.setCarMode(mode);
    this.memory.clear(); this.home = null;
    if (P) {
      P.tracks = [];
      if (mode === 'full' && before === 'legacy' && this.fullBackend) { await P.setBackend(this.fullBackend); this.fullBackend = null; }
    }
    return mode;
  }

  // ---------------------------------------------------------- run
  stop() {
    if (this.current) this.current.ctl.abort();
    return this.io.stop().catch(() => {});
  }

  // start a task; a running task is preempted (like a person shouting a new order)
  async run(instruction, opt = {}) {
    if (this.current) { this.current.ctl.abort(); await this.current.promise.catch(() => {}); }
    if (opt.profile) this.setProfile(opt.profile);
    this.roundLimit = Math.max(1, Math.min(20, opt.maxRounds || this.cfg.maxRounds));
    const ctl = new AbortController();
    const promise = this._run(String(instruction || '').trim(), ctl, opt.plan).finally(() => { if (this.current && this.current.ctl === ctl) this.current = null; });
    this.current = { ctl, promise, instruction };
    return promise;
  }

  // run a plan written by an outside planner (MCP client, another agent): same skills, guards, events
  runPlan(steps, note) {
    const plan = steps.map((s) => { const { do: d, skill, name, ...args } = s; return { name: d || skill || name, args: s.args || args }; });
    return this.run(note || `外部规划：${plan.map(s => s.name).join(' → ')}`, { plan });
  }

  async _run(instruction, ctl, plan) {
    const t0 = performance.now();
    const ms = () => Math.round(performance.now() - t0);
    const ev = (type, data = {}) => this.emit('event', { type, t: ms(), ...data });
    if (!this.home) { const p = this.io.pose(); this.home = { x: p.x, z: p.z, yaw: p.yaw }; }
    const ctx = { io: this.io, signal: ctl.signal, cfg: this.cfg, emit: (e) => ev('skill_event', e) };
    const stats = { firstActionMs: null, llmCalls: 0, llmMs: [], ttftMs: [], steps: 0, mode: 'rules', profile: this.profileName };
    const steps = [];
    let summary = null, ok = true;
    ev('start', { instruction, profile: this.profileName });

    const exec = async (name, args) => {
      args = this.resolveArgs(args);
      const idx = steps.length + 1;
      if (stats.firstActionMs == null && SKILLS[name] && SKILLS[name].motion) stats.firstActionMs = ms();
      ev('step_start', { idx, name, args });
      const r = await runSkill(ctx, name, args);
      const pose = this.io.pose();
      if (r.data && r.data.objects) this.remember(r.data.objects, pose);
      if (r.data && r.data.object) this.remember([r.data.object], pose);
      steps.push({ name, args, ok: r.ok, text: r.text, ms: r.ms, image: r.image });
      stats.steps++;
      ev('step_end', { idx, name, ok: r.ok, text: r.text, ms: r.ms });
      return r;
    };

    try {
      // 1) rule fast path
      const fp = plan || fastPath(instruction, (t) => this.labelOf(t));
      if (fp) {
        if (plan) stats.mode = 'external';
        ev('plan', { source: plan ? 'external' : 'rules', steps: fp });
        for (const s of fp) {
          if (!SKILLS[s.name]) { ok = false; summary = `unknown skill ${s.name}`; break; }
          const r = await exec(s.name, s.args);
          if (!r.ok) { ok = false; summary = r.text; break; }
        }
        summary = summary || (steps.length === 1 ? steps[0].text : `完成：${fp.map(s => s.name).join(' → ')}`);
      } else {
        const llm = this.llm();
        if (!llm) throw new Error(`没有配置大模型（当前 "${this.profileName}"），规则只能理解简单指令，如“前进1米”“左转90度”“找球”“去沙发”`);
        stats.mode = 'llm';
        const res = await this.llmLoop(instruction, llm, ctx, exec, ev, stats, ctl);
        ok = res.ok; summary = res.summary;
      }
    } catch (e) {
      ok = false;
      if (e instanceof SkillAbort || ctl.signal.aborted) summary = '已中止';
      else summary = '出错：' + e.message;
      await this.io.stop().catch(() => {});
    }
    stats.totalMs = ms();
    this.history.push({ instruction, result: summary });
    if (this.history.length > 4) this.history.shift();
    const result = { ok, summary, steps: steps.map(({ image, ...s }) => s), stats };
    ev('done', result);
    return result;
  }

  resolveArgs(args) {
    const out = { ...args };
    for (const k of Object.keys(out)) {
      if (typeof out[k] === 'string' && /^home\./.test(out[k])) out[k] = this.home[out[k].slice(5)];
      if (typeof out[k] === 'string' && k !== 'label' && k !== 'direction' && /^-?\d+(\.\d+)?$/.test(out[k])) out[k] = +out[k];
    }
    return out;
  }

  async observe(withLook = true) {
    const pose = this.io.pose();
    let visible = null;
    if (withLook) {
      try { const r = await this.io.look(); visible = r.objects.slice(0, 8); this.remember(r.objects, pose); } catch { /* no detector */ }
    }
    return observation({ pose, visible, backend: this.io.perception && this.io.perception.backend && this.io.perception.backend.name, memory: this.memoryList() });
  }

  async llmLoop(instruction, llm, ctx, exec, ev, stats, ctl) {
    const hist = this.history.length ? `Earlier tasks: ${this.history.map(h => `"${h.instruction}" -> ${h.result}`).join(' | ')}\n` : '';
    const messages = [{ role: 'user', content: `${hist}Task: ${instruction}\n${await this.observe()}` }];
    const maxRounds = this.roundLimit || this.cfg.maxRounds;
    for (let round = 1; round <= maxRounds; round++) {
      const streamCtl = new AbortController();
      const onAbort = () => streamCtl.abort();
      ctl.signal.addEventListener('abort', onAbort);
      const parser = new LineParser();
      const queue = [];
      let wake = null, streamDone = false, raw = '', end = null, failed = null;
      const roundSteps = [];
      const notify = () => { if (wake) { const w = wake; wake = null; w(); } };

      // producer: stream the model output, parse lines, enqueue actions
      const tReq = performance.now();
      stats.llmCalls++;
      ev('llm_request', { round, prompt: typeof messages[messages.length - 1].content === 'string' ? messages[messages.length - 1].content : messages[messages.length - 1].content.filter(c => c.type === 'text').map(c => c.text).join('\n') });
      const producer = (async () => {
        let first = true;
        try {
          for await (const chunk of llm.stream({ system: SYSTEM, messages, signal: streamCtl.signal })) {
            if (first) { first = false; stats.ttftMs.push(Math.round(performance.now() - tReq)); ev('llm_first_token', { round, ms: Math.round(performance.now() - tReq) }); }
            raw += chunk;
            for (const o of parser.push(chunk)) { const a = toAction(o); if (a) { queue.push(a); notify(); } }
            if (end || failed) break;
          }
        } catch (e) {
          if (!streamCtl.signal.aborted) queue.push({ kind: 'error', text: e.message });
        } finally {
          stats.llmMs.push(Math.round(performance.now() - tReq));
          streamDone = true; notify();
          ev('llm_end', { round, ms: Math.round(performance.now() - tReq), text: raw, usage: llm.usage || undefined });
        }
      })();

      // consumer: execute actions in order as they arrive
      try {
        for (;;) {
          if (!queue.length) {
            if (streamDone) break;
            await new Promise(r => { wake = r; });
            continue;
          }
          const a = queue.shift();
          if (a.kind === 'say') ev('say', { text: a.text });
          else if (a.kind === 'done' || a.kind === 'continue') { end = a; }
          else if (a.kind === 'error') throw new Error('LLM: ' + a.text);
          else if (a.kind === 'bad') ev('warn', { text: 'unparsable line: ' + a.text });
          else if (a.kind === 'skill') {
            if (end) continue; // nothing after done/continue
            if (!SKILLS[a.name]) { failed = { name: a.name, text: `unknown skill ${a.name}` }; roundSteps.push(failed); streamCtl.abort(); break; }
            const r = await exec(a.name, a.args);
            roundSteps.push({ name: a.name, args: a.args, ok: r.ok, text: r.text, image: r.image });
            if (!r.ok) { failed = r; streamCtl.abort(); break; } // cancel the rest of the plan
          }
        }
      } finally {
        ctl.signal.removeEventListener('abort', onAbort);
        streamCtl.abort();
        await producer;
      }
      if (ctl.signal.aborted) throw new SkillAbort('aborted');

      if (!failed && end && end.kind === 'done') return { ok: true, summary: end.text };
      if (!failed && !end && !roundSteps.length) return { ok: false, summary: raw.trim().slice(0, 200) || '模型没有给出动作' };
      // feed results back and ask again
      const resText = roundSteps.map((s, i) => `${i + 1}. ${s.name}(${JSON.stringify(s.args || {})}) -> ${s.ok ? 'ok' : 'FAILED'}: ${s.text}`).join('\n');
      const why = failed ? 'A step failed; the rest of your plan was cancelled.' : end && end.kind === 'continue' ? `You wanted to check: ${end.text}` : 'Your plan ended without "done".';
      messages.push({ role: 'assistant', content: raw.trim() || '{}' });
      const content = [{ type: 'text', text: `Results:\n${resText || '(no steps run)'}\n${why}\n${await this.observe()}\nContinue the task: next steps, ending with done or continue.` }];
      for (const s of roundSteps) if (s.image) content.push({ type: 'image', data: s.image, mime: 'image/jpeg' });
      messages.push({ role: 'user', content: content.length === 1 ? content[0].text : content });
      ev('round', { round, failed: !!failed, end: end && end.kind });
    }
    return { ok: false, summary: `超过 ${maxRounds} 轮仍未完成` };
  }
}

module.exports = { Agent };
