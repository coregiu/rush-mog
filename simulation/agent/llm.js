'use strict';
// LLM back-ends for the planner.  All of them expose the same streaming interface:
//
//   for await (const text of llm.stream({ system, messages, signal })) ...
//
// messages: [{ role: 'user'|'assistant', content: string | [{type:'text',text}|{type:'image',data,mime}] }]
//
// Providers
//   openai     any OpenAI-compatible /chat/completions endpoint: local Ollama / vLLM / llama.cpp /
//              LM Studio, or cloud DeepSeek / Qwen (DashScope) / Moonshot / OpenAI ...
//   anthropic  Claude through the official @anthropic-ai/sdk (npm install in agent/)
//   claude-cli Claude through the local Claude Code CLI (`claude -p`), for a subscription without an
//              API key: one CLI process per planning call, tools off, streamed (~2 s per call)
//   rules      no model: only the built-in fast-path parser (planner.js), works offline
const fs = require('fs');
const path = require('path');

const DEFAULT_PROFILES = {
  rules: { provider: 'rules', title: '规则（离线，无大模型）' },
  ollama: { provider: 'openai', title: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b-instruct' },
  llamacpp: { provider: 'openai', title: '本地 llama.cpp / vLLM / LM Studio', baseUrl: 'http://127.0.0.1:8081/v1', model: 'local' },
  deepseek: { provider: 'openai', title: '云 DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKeyEnv: 'DEEPSEEK_API_KEY' },
  qwen: { provider: 'openai', title: '云 通义千问 (DashScope)', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-turbo', apiKeyEnv: 'DASHSCOPE_API_KEY' },
  openai: { provider: 'openai', title: '云 OpenAI 兼容', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKeyEnv: 'OPENAI_API_KEY' },
  claude: { provider: 'anthropic', title: '云 Claude', model: 'claude-opus-5-5', effort: 'low' },
  'claude-cli': { provider: 'claude-cli', title: '本机 Claude Code CLI（订阅，无需 API key）', model: 'opus', effort: 'low' },
};

// agent/config.json (optional, not in git) can add/override profiles and pick the default:
// { "default": "ollama", "profiles": { "ollama": { "model": "qwen2.5:14b" } }, "model": { ...open-loop model } }
function loadConfig() {
  let user = {};
  const f = process.env.AGENT_CONFIG || path.join(__dirname, 'config.json');
  try { user = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { /* none */ }
  const profiles = { ...DEFAULT_PROFILES };
  for (const [k, v] of Object.entries(user.profiles || {})) profiles[k] = { ...(profiles[k] || {}), ...v };
  // env shortcut: LLM_BASE_URL / LLM_MODEL / LLM_API_KEY define an "env" profile and make it the default
  if (process.env.LLM_BASE_URL || process.env.LLM_PROVIDER) {
    profiles.env = { provider: process.env.LLM_PROVIDER || 'openai', title: '环境变量 LLM_*', baseUrl: process.env.LLM_BASE_URL,
      model: process.env.LLM_MODEL, apiKeyEnv: 'LLM_API_KEY' };
  }
  const def = process.env.LLM_PROFILE || user.default || (profiles.env ? 'env' : 'rules');
  return { profiles, default: profiles[def] ? def : 'rules', model: user.model, safetyM: user.safetyM,
    perception: process.env.AGENT_PERCEPTION || user.perception, detectorModel: process.env.AGENT_DETECTOR_MODEL || user.detectorModel, camera: user.camera,
    espUrl: user.espUrl, odometry: user.odometry, carMode: user.carMode, cmdTimeoutMs: user.cmdTimeoutMs };
}

// ------------------------------------------------------------------ SSE
async function* sseLines(body, signal) {
  const dec = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    if (signal && signal.aborted) return;
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.startsWith('data:')) yield line.slice(5).trim();
    }
  }
}

class OpenAICompat {
  constructor(p) {
    this.p = p;
    this.url = p.baseUrl.replace(/\/+$/, '') + '/chat/completions';
    this.key = p.apiKey || (p.apiKeyEnv && process.env[p.apiKeyEnv]) || '';
  }
  toWire(m) {
    if (typeof m.content === 'string') return { role: m.role, content: m.content };
    return { role: m.role, content: m.content.map(c => c.type === 'image'
      ? { type: 'image_url', image_url: { url: `data:${c.mime || 'image/jpeg'};base64,${c.data}` } }
      : { type: 'text', text: c.text }) };
  }
  async* stream({ system, messages, signal, maxTokens = 600 }) {
    const body = {
      model: this.p.model, stream: true, temperature: 0, max_tokens: maxTokens,
      messages: [{ role: 'system', content: system }, ...messages.map(m => this.toWire(m))],
      ...(this.p.extra || {}),
    };
    const r = await fetch(this.url, { method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', ...(this.key ? { Authorization: `Bearer ${this.key}` } : {}) },
      body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`LLM HTTP ${r.status}: ${(await r.text()).slice(0, 300)}`);
    for await (const d of sseLines(r.body, signal)) {
      if (d === '[DONE]') return;
      let j; try { j = JSON.parse(d); } catch { continue; }
      const t = j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content;
      if (t) yield t;
    }
  }
}

class AnthropicLLM {
  constructor(p) {
    let Anthropic;
    try { Anthropic = require('@anthropic-ai/sdk'); } catch {
      throw new Error('Claude needs the SDK: run "npm install" in simulation/agent');
    }
    Anthropic = Anthropic.default || Anthropic;
    // credentials: ANTHROPIC_API_KEY, or an `ant auth login` profile (resolved by the SDK)
    this.client = new Anthropic({
      ...(p.apiKeyEnv && process.env[p.apiKeyEnv] ? { apiKey: process.env[p.apiKeyEnv] } : {}),
      ...(p.baseUrl ? { baseURL: p.baseUrl } : {}), // e.g. a company gateway
    });
    this.p = p;
  }
  toWire(m) {
    if (typeof m.content === 'string') return { role: m.role, content: m.content };
    return { role: m.role, content: m.content.map(c => c.type === 'image'
      ? { type: 'image', source: { type: 'base64', media_type: c.mime || 'image/jpeg', data: c.data } }
      : { type: 'text', text: c.text }) };
  }
  async* stream({ system, messages, signal, maxTokens = 4000 }) {
    const params = {
      model: this.p.model, max_tokens: maxTokens,
      // the system prompt (skill catalogue + rules) is identical on every call: cache it
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      messages: messages.map(m => this.toWire(m)),
      output_config: { effort: this.p.effort || 'low' }, // planning skills is easy; low effort = low latency
      // a refusal is retried on a fallback model chosen by the server
      betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
      ...(this.p.speed ? { speed: this.p.speed } : {}),
    };
    const stream = this.client.beta.messages.stream(params, { signal });
    for await (const ev of stream) {
      if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') yield ev.delta.text;
    }
    const msg = await stream.finalMessage();
    if (msg.stop_reason === 'refusal') throw new Error('model refused the request');
  }
}

// ------------------------------------------------------------------ Claude Code CLI
// Runs `claude -p` with stream-json in and out: the whole conversation goes in as one user message
// (the CLI has no way to pass an assistant turn), the system prompt replaces Claude Code's own, all
// tools / MCP servers / settings are off, nothing is saved.  Text deltas are yielded as they arrive.
const os = require('os');
const { spawn } = require('child_process');
class ClaudeCliLLM {
  // bin / binArgs: another CLI path, or a stand-in (tests: node tests/fake_claude.js)
  constructor(p) { this.p = p; this.bin = p.bin || process.env.CLAUDE_BIN || 'claude'; this.usage = null; }
  flatten(messages) {
    const blocks = [];
    const text = (t) => blocks.push({ type: 'text', text: t });
    if (messages.length > 1) text('Conversation so far (you are the assistant):');
    messages.forEach((m, i) => {
      const last = i === messages.length - 1;
      const head = messages.length > 1 ? (m.role === 'assistant' ? '\n[assistant]\n' : last ? '\n[user, now]\n' : '\n[user]\n') : '';
      if (typeof m.content === 'string') { text(head + m.content); return; }
      m.content.forEach((c, k) => {
        if (c.type === 'image') blocks.push({ type: 'image', source: { type: 'base64', media_type: c.mime || 'image/jpeg', data: c.data } });
        else text((k === 0 ? head : '') + c.text);
      });
    });
    return blocks;
  }
  async* stream({ system, messages, signal }) {
    if (!this.sysFile || this.sysText !== system) {
      this.sysFile = path.join(os.tmpdir(), `rushmog_agent_system_${process.pid}.txt`);
      fs.writeFileSync(this.sysFile, system);
      this.sysText = system;
    }
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--system-prompt-file', this.sysFile, '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence',
      '--model', this.p.model || 'opus', '--effort', this.p.effort || 'low'];
    const child = spawn(this.bin, [...(this.p.binArgs || []), ...args], { cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const kill = () => { try { child.kill(); } catch { /* gone */ } };
    if (signal) { if (signal.aborted) kill(); else signal.addEventListener('abort', kill, { once: true }); }
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    const exited = new Promise((r) => child.on('close', r));
    child.on('error', (e) => { err += e.message; });
    child.stdin.end(JSON.stringify({ type: 'user', message: { role: 'user', content: this.flatten(messages) } }) + '\n');
    let buf = '', any = false, result = null;
    try {
      for await (const chunk of child.stdout) {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
          if (!line) continue;
          let e; try { e = JSON.parse(line); } catch { continue; }
          if (e.type === 'stream_event' && e.event && e.event.type === 'content_block_delta' && e.event.delta.type === 'text_delta') { any = true; yield e.event.delta.text; }
          else if (e.type === 'result') result = e;
        }
      }
    } finally {
      if (signal) signal.removeEventListener('abort', kill);
      kill();
    }
    await exited;
    if (result) {
      const u = result.usage || {};
      this.usage = { apiMs: result.duration_api_ms, totalMs: result.duration_ms, inTokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), outTokens: u.output_tokens, model: Object.keys(result.modelUsage || {})[0] };
      if (result.is_error && !any) throw new Error('claude CLI: ' + String(result.result || result.subtype).slice(0, 200));
    } else if (!any && !(signal && signal.aborted)) throw new Error('claude CLI produced no answer: ' + err.slice(0, 300));
  }
}

function makeLLM(profile) {
  if (profile && profile.provider === 'claude-cli') return new ClaudeCliLLM(profile);
  if (!profile || profile.provider === 'rules') return null;
  if (profile.provider === 'openai') return new OpenAICompat(profile);
  if (profile.provider === 'anthropic') return new AnthropicLLM(profile);
  throw new Error('unknown provider ' + profile.provider);
}

module.exports = { loadConfig, makeLLM, DEFAULT_PROFILES };
