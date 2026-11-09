'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { configuredBackends } = require('./lib/backends');
const { extractJson, jsonInstruction, wantsJson } = require('./lib/json');
const { QuotaError } = require('./lib/quota');
const pkg = require('./package.json');

const PORT = Number(process.env.PORT || process.env.PROXY_PORT || 3001);
const HOST = process.env.HOST || '0.0.0.0';
const TOKEN = process.env.LLM_PROXY_TOKEN || '';
const TOKEN_FOR_LOOPBACK = process.env.LLM_PROXY_TOKEN_LOOPBACK === '1';
const MAX_CONCURRENCY = Number(process.env.MAX_CONCURRENCY || 3);
const MAX_BODY = 5 * 1024 * 1024;
const WINDOW_MS = 5 * 60 * 60 * 1000;
const STATE_FILE = process.env.LLM_PROXY_STATE || path.join(os.homedir(), '.local/state/llm-proxy/state.json');
// Repeated non-quota failures park a backend briefly instead of slowing every request.
const FAILURE_THRESHOLD = 3;
const FAILURE_COOLDOWN_MS = 2 * 60 * 1000;

const backends = configuredBackends();
const state = loadState();

function loadState() {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch {}
  const result = {};
  for (const b of backends) {
    result[b.id] = { exhaustedUntil: 0, reason: null, requests: [], failures: 0, cooldownUntil: 0, lastOkAt: null, lastError: null, ...saved[b.id] };
  }
  return result;
}

function saveState() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    log(`state save failed: ${err.message}`);
  }
}

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function pruneWindow(s, now) {
  s.requests = s.requests.filter((t) => now - t < WINDOW_MS);
}

function availability(id, now = Date.now()) {
  const s = state[id];
  if (s.exhaustedUntil > now) return { ok: false, why: 'quota' };
  if (s.cooldownUntil > now) return { ok: false, why: 'cooldown' };
  return { ok: true };
}

// ─── concurrency gate ──────────────────────────────────────────────────────
let active = 0;
const queue = [];
function acquire() {
  if (active < MAX_CONCURRENCY) { active++; return Promise.resolve(); }
  return new Promise((resolve) => queue.push(resolve));
}
function release() {
  const next = queue.shift();
  if (next) next(); else active--;
}

// ─── prompt building ───────────────────────────────────────────────────────
function contentText(content) {
  if (Array.isArray(content)) return content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  return content == null ? '' : String(content);
}

function buildPrompt(messages, responseFormat) {
  const system = messages.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => contentText(m.content)).join('\n\n');
  const convo = messages.filter((m) => m.role !== 'system' && m.role !== 'developer');
  const parts = [
    'Tu réponds comme un modèle de complétion appelé via API : ne lance aucun outil, ne lis ni n\'écris aucun fichier, réponds directement au dernier message utilisateur.',
  ];
  if (system) parts.push(`[SYSTEM]\n${system}`);
  if (convo.length === 1) parts.push(contentText(convo[0].content));
  else parts.push(convo.map((m) => `[${m.role === 'assistant' ? 'ASSISTANT' : 'USER'}]\n${contentText(m.content)}`).join('\n\n---\n\n'));
  const instruction = jsonInstruction(responseFormat);
  if (instruction) parts.push(instruction);
  return parts.join('\n\n');
}

function preferredOrder(req, body) {
  const forced = String(req.headers['x-llm-backend'] || body.model || '').toLowerCase().split(/[:/]/)[0];
  let list = [...backends];
  const idx = list.findIndex((b) => b.id === forced);
  if (idx > 0) list.unshift(...list.splice(idx, 1));
  // Opt-in allow-list for one request ("claude,antigravity"): other backends are never called.
  const only = String(req.headers['x-llm-only'] || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
  if (only.length) list = list.filter((b) => only.includes(b.id));
  return list;
}

async function complete(req, body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length) throw Object.assign(new Error('messages is required'), { status: 400 });
  const responseFormat = body.response_format;
  const json = wantsJson(responseFormat);
  const prompt = buildPrompt(messages, responseFormat);
  const opts = { messages, responseFormat, maxTokens: body.max_tokens || body.max_completion_tokens, temperature: body.temperature };
  const errors = [];

  for (const backend of preferredOrder(req, body)) {
    const s = state[backend.id];
    const now = Date.now();
    const avail = availability(backend.id, now);
    if (!avail.ok) { errors.push(`${backend.id}: skipped (${avail.why})`); continue; }
    pruneWindow(s, now);
    s.requests.push(now);
    const started = Date.now();
    try {
      const result = await backend.complete(prompt, opts);
      let text = result.text;
      if (!text) throw new Error('empty response');
      if (json) {
        const parsed = extractJson(text);
        if (!parsed) throw new Error(`invalid JSON: ${text.slice(0, 120)}`);
        text = parsed;
      }
      Object.assign(s, { failures: 0, cooldownUntil: 0, lastOkAt: new Date().toISOString(), exhaustedUntil: 0, reason: null });
      saveState();
      log(`${backend.id} ok in ${Date.now() - started} ms (${text.length} chars)`);
      return { backend, text, usage: result.usage };
    } catch (err) {
      s.lastError = { at: new Date().toISOString(), message: err.message.slice(0, 300) };
      if (err instanceof QuotaError) {
        s.exhaustedUntil = err.resetAt;
        s.reason = err.message;
        log(`${backend.id} quota exhausted until ${new Date(err.resetAt).toISOString()}: ${err.message}`);
      } else if (++s.failures >= FAILURE_THRESHOLD) {
        s.cooldownUntil = Date.now() + FAILURE_COOLDOWN_MS;
        log(`${backend.id} failed ${s.failures}x, cooldown: ${err.message}`);
      } else {
        log(`${backend.id} failed: ${err.message}`);
      }
      saveState();
      errors.push(`${backend.id}: ${err.message.slice(0, 200)}`);
    }
  }
  throw Object.assign(new Error(`all backends failed: ${errors.join(' ; ')}`), { status: 503 });
}

// ─── HTTP ──────────────────────────────────────────────────────────────────
function send(res, status, payload, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(payload));
}

function isLoopback(req) {
  const addr = req.socket.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function authorized(req) {
  if (!TOKEN) return true;
  if (isLoopback(req) && !TOKEN_FOR_LOOPBACK) return true;
  const header = String(req.headers.authorization || '');
  const given = Buffer.from(header.replace(/^Bearer\s+/i, ''));
  const expected = Buffer.from(TOKEN);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function health() {
  const now = Date.now();
  return {
    status: 'ok',
    version: pkg.version,
    order: backends.map((b) => b.id),
    active,
    queued: queue.length,
    backends: backends.map((b) => {
      const s = state[b.id];
      pruneWindow(s, now);
      const avail = availability(b.id, now);
      return {
        id: b.id,
        model: b.model(),
        available: avail.ok,
        unavailableReason: avail.ok ? null : avail.why,
        exhaustedUntil: s.exhaustedUntil > now ? new Date(s.exhaustedUntil).toISOString() : null,
        quotaMessage: s.exhaustedUntil > now ? s.reason : null,
        requestsLast5h: s.requests.length,
        lastOkAt: s.lastOkAt,
        lastError: s.lastError,
      };
    }),
  };
}

function completionPayload({ backend, text, usage }) {
  const promptTokens = usage?.prompt_tokens || 0;
  const completionTokens = usage?.completion_tokens || 0;
  return {
    id: `chatcmpl-${crypto.randomUUID()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: `${backend.id}:${backend.model()}`,
    backend: backend.id,
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const route = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'GET' && route === '/health') return send(res, 200, health());
  if (!authorized(req)) return send(res, 401, { error: { message: 'invalid or missing bearer token', type: 'invalid_request_error' } });

  if (req.method === 'GET' && route === '/v1/models') {
    return send(res, 200, {
      object: 'list',
      data: [{ id: 'auto', object: 'model', owned_by: 'llm-proxy' }, ...backends.map((b) => ({ id: b.id, object: 'model', owned_by: 'llm-proxy' }))],
    });
  }

  if (req.method === 'POST' && route === '/v1/chat/completions') {
    let body;
    try {
      body = JSON.parse(await readBody(req) || '{}');
    } catch (err) {
      return send(res, err.status || 400, { error: { message: err.status ? err.message : 'invalid JSON body', type: 'invalid_request_error' } });
    }
    await acquire();
    let result;
    try {
      result = await complete(req, body);
    } catch (err) {
      log(`request failed: ${err.message}`);
      return send(res, err.status || 500, { error: { message: err.message, type: err.status === 503 ? 'backends_unavailable' : 'server_error' } });
    } finally {
      release();
    }
    const payload = completionPayload(result);
    const headers = { 'X-LLM-Backend': result.backend.id };
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', ...headers });
      const base = { id: payload.id, object: 'chat.completion.chunk', created: payload.created, model: payload.model };
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: result.text }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    return send(res, 200, payload, headers);
  }

  send(res, 404, { error: { message: 'not found' } });
});

server.requestTimeout = 0;
server.listen(PORT, HOST, () => {
  log(`llm-proxy ${pkg.version} on http://${HOST}:${PORT} — order: ${backends.map((b) => b.id).join(' → ')}${TOKEN ? ' — bearer auth on' : ''}`);
});

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { server.close(); process.exit(0); });
