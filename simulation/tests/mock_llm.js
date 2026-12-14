#!/usr/bin/env node
'use strict';
// Scripted OpenAI-compatible LLM (POST /v1/chat/completions, stream) for agent tests: no keys,
// deterministic, with a configurable time-to-first-token and per-token delay so the streaming
// execution can be measured.   node tests/mock_llm.js [port] [ttftMs] [tokenMs]
const http = require('http');

function reply(messages) {
  const last = messages[messages.length - 1];
  const text = typeof last.content === 'string' ? last.content : last.content.map(c => c.text || '').join('\n');
  const first = messages.find(m => m.role === 'user');
  const task = ((typeof first.content === 'string' ? first.content : '').match(/Task: (.*)/) || [])[1] || text;
  if (text.startsWith('Results:')) {
    if (/FAILED/.test(text)) return '{"do":"move","direction":"backward","distance":0.3}\n{"say":"前面有障碍，先后退"}\n{"done":"前方有墙，已后退 0.3 米"}';
    return '{"done":"完成"}';
  }
  if (/正方形|square/.test(task)) {
    const side = '{"do":"move","direction":"forward","distance":0.5}\n{"do":"turn","degrees":90}\n';
    return side.repeat(4) + '{"done":"走完了一个 0.5 米的正方形"}';
  }
  if (/墙|wall/.test(task)) return '{"do":"move","direction":"forward","distance":5}\n{"done":"到了"}';
  if (/球|ball/.test(task)) return '```\n{"do":"approach","label":"ball","gap":0.15}\n{"say":"球在前面"}\n{"done":"已经停在球前面"}\n```';
  return '{"done":"我只会开车"}';
}

function start(port = 18555, ttftMs = 300, tokenMs = 25) {
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', d => { b += d; });
    req.on('end', async () => {
      if (req.url !== '/v1/chat/completions') { res.writeHead(404); return res.end(); }
      const body = JSON.parse(b);
      const out = reply(body.messages);
      server.calls = (server.calls || 0) + 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      await sleep(ttftMs);
      // ~4 characters per token
      for (let i = 0; i < out.length; i += 4) {
        if (res.destroyed) return;
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: out.slice(i, i + 4) } }] })}\n\n`);
        await sleep(tokenMs);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return new Promise(r => server.listen(port, '127.0.0.1', () => r(server)));
}

module.exports = { start };
if (require.main === module) {
  const [port, ttft, tok] = process.argv.slice(2).map(Number);
  start(port || 18555, ttft ?? 300, tok ?? 25).then(() => console.log(`mock LLM on http://127.0.0.1:${port || 18555}/v1`));
}
