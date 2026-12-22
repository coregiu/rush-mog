#!/usr/bin/env node
'use strict';
// Stand-in for `claude -p ... --input-format stream-json --output-format stream-json` in tests:
// checks the flags the agent's claude-cli provider must pass (own system prompt, no tools, no
// settings / MCP, nothing saved), reads the one user message from stdin and streams a scripted
// plan back as stream_event text deltas followed by a result line, like Claude Code does.
const fs = require('fs');
const argv = process.argv.slice(2);
const val = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const need = ['-p', '--verbose', '--include-partial-messages', '--strict-mcp-config', '--no-session-persistence'];
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const fail = (msg) => { out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: msg }); process.exit(1); };
let input = '';
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', async () => {
  for (const f of need) if (!argv.includes(f)) fail('missing flag ' + f);
  if (val('--input-format') !== 'stream-json' || val('--output-format') !== 'stream-json') fail('stream-json in and out expected');
  if (val('--tools') !== '' || val('--setting-sources') !== '') fail('tools and setting sources must be empty');
  const sys = fs.readFileSync(val('--system-prompt-file'), 'utf8');
  if (!/SKILLS/.test(sys)) fail('system prompt does not carry the skill catalogue');
  const msg = JSON.parse(input.trim().split('\n')[0]);
  const text = msg.message.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  const plan = /Results:/.test(text)
    ? '{"done":"走完了两段，回到了起点附近"}'
    : '{"do":"move","direction":"forward","distance":0.4}\n{"do":"move","direction":"backward","distance":0.4}\n{"continue":"确认回到起点"}';
  out({ type: 'system', subtype: 'init', model: 'fake' });
  for (let i = 0; i < plan.length; i += 12) {
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: plan.slice(i, i + 12) } } });
    await new Promise(r => setTimeout(r, 15));
  }
  out({ type: 'result', subtype: 'success', is_error: false, duration_ms: 400, duration_api_ms: 300, result: plan,
    usage: { input_tokens: 900, output_tokens: 40 }, modelUsage: { 'fake-model': {} } });
});
