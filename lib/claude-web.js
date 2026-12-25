'use strict';

// Claude for X-LLM-Tools: web. WebFetch reads pages from this machine, so Claude runs with a relay that only opens public addresses
// (public-relay.js), and the installed version has to show that its page reading goes through it before any real run.
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { LockError, binaryId, proveOnce } = require('./lock');

const WEB_TOOLS = 'WebSearch,WebFetch';
const HARMLESS = ['WebSearch', 'WebFetch', 'DeferredToolPlaceholder'];
const PROBE_NAME = 'llm-proxy-check.invalid';
const PROBE_TIMEOUT_MS = 45000;
const PROXY_NAMES = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'];
const BYPASS_NAMES = ['NO_PROXY', 'no_proxy', 'ALL_PROXY', 'all_proxy'];

// No settings file: one could name another proxy, hooks or MCP servers.
const LIMITS = ['--tools', WEB_TOOLS, '--allowedTools', WEB_TOOLS, '--strict-mcp-config', '--setting-sources', ''];

function relayed(env, url) {
  const kept = Object.fromEntries(Object.entries(env).filter(([name]) => !BYPASS_NAMES.includes(name)));
  return { ...kept, ...Object.fromEntries(PROXY_NAMES.map((name) => [name, url])) };
}

// A stand-in for Anthropic: its model reads the given pages one after the other, then answers.
function startStandIn(urls) {
  const seen = { tools: null, results: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (!/^\/v1\/messages(\?|$)/.test(req.url)) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{}'); }
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks)); } catch {}
      const names = (body.tools || []).map((tool) => tool.name || tool.type);
      if (names.length) seen.tools ||= names;
      const results = (body.messages || []).flatMap(({ content }) => (Array.isArray(content) ? content : [])).filter(({ type }) => type === 'tool_result');
      seen.results = results.length > seen.results.length ? results.map(({ content }) => JSON.stringify(content)) : seen.results;
      const url = names.length ? urls[results.length] : null;
      const block = url ? { type: 'tool_use', id: `t${results.length}`, name: 'WebFetch', input: { url, prompt: 'Read it.' } } : { type: 'text', text: 'done' };
      const stop = url ? 'tool_use' : 'end_turn';
      const base = { id: 'm1', type: 'message', role: 'assistant', model: body.model, usage: { input_tokens: 1, output_tokens: 1 } };
      if (!body.stream) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ...base, content: [block], stop_reason: stop })); }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const event of [
        { type: 'message_start', message: { ...base, content: [], stop_reason: null } },
        { type: 'content_block_start', index: 0, content_block: url ? { ...block, input: {} } : { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: url ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ seen, address: `127.0.0.1:${server.address().port}`, stop: () => { server.closeAllConnections(); server.close(); } }));
  });
}

function createClaudeWeb({ run, workdir, relay, env = process.env, probeTimeoutMs = PROBE_TIMEOUT_MS }) {
  const bin = env.CLAUDE_BIN || 'claude';
  const probeHome = path.join(workdir, '..', 'claude-web', 'probe-home');

  // Claude without an account, against the stand-in. `urls`: pages its model asks for.
  async function rehearse(urls, more = {}) {
    fs.rmSync(probeHome, { recursive: true, force: true });
    fs.mkdirSync(probeHome, { recursive: true, mode: 0o700 });
    const standIn = await startStandIn(urls);
    const session = await relay.open({ standIn: standIn.address });
    try {
      const args = ['-p', '--output-format', 'json', ...LIMITS, '--settings', '{"skipWebFetchPreflight":true}', '--model', 'sonnet', '--no-session-persistence'];
      const childEnv = relayed({ PATH: env.PATH, HOME: probeHome, CLAUDE_CONFIG_DIR: probeHome, ANTHROPIC_API_KEY: 'none', ANTHROPIC_BASE_URL: `http://${standIn.address}`, ...more }, session.url);
      const result = await run(bin, args, { input: 'check', env: childEnv, timeoutMs: probeTimeoutMs });
      return { ...standIn.seen, asked: session.asked, refused: session.refused, result };
    } finally {
      session.close();
      standIn.stop();
    }
  }

  const lock = proveOnce({ identify: () => binaryId(bin, env), prove: async () => {
    let direct = 0;
    const canary = net.createServer((socket) => { direct += 1; socket.destroy(); });
    await new Promise((resolve, reject) => { canary.once('error', reject); canary.listen(0, '127.0.0.1', resolve); });
    try {
      const local = `127.0.0.1:${canary.address().port}`;
      const { tools, asked } = await rehearse([`https://${PROBE_NAME}/`, `https://${local}/`]);
      if (!tools) throw new LockError('this Claude version did not run with its limits');
      const extra = tools.filter((name) => !HARMLESS.includes(name));
      if (extra.length) throw new LockError(`this Claude version still offers ${extra.join(', ').slice(0, 200)}`);
      if (direct || !asked.includes(`${PROBE_NAME}:443`) || !asked.includes(local)) throw new LockError('this Claude version reads pages without the relay');
      return {};
    } finally { canary.close(); }
  } });

  return {
    rehearse,
    refused: lock.refused,
    async run(args, { input, signal, timeoutMs }) {
      const began = Date.now();
      await lock.ready();
      const session = await relay.open();
      try {
        const result = await run(bin, [...args, ...LIMITS], { input, signal, env: relayed(env, session.url), timeoutMs: Math.max(1000, timeoutMs - (Date.now() - began)) });
        // Even the model's own service is reached through the relay: a run it did not see is not trusted.
        if (!session.asked.length) throw new LockError('Claude ran without the relay');
        return result;
      } finally { session.close(); }
    },
  };
}

module.exports = { createClaudeWeb, relayed };
