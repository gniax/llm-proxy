'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { configuredBackends, RefusalError } = require('./lib/backends');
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

const HOUR_MS = 60 * 60 * 1000;
// Automatic calls allowed per rolling hour on each subscription; past it the next backend answers.
// A request that names its backend (X-LLM-Backend, X-LLM-Only, model) is never held back.
const HOURLY_LIMITS = parseLimits(process.env.BACKEND_HOURLY_LIMITS || 'claude:150,antigravity:250,codex:30');

// Small background work (X-LLM-Tier: mini) never reaches a full-size model: a small Claude model, then the local one.
const MINI_BACKENDS = ['claude', 'local'];
// X-LLM-Tools: web: backends that can search the web with read-only tools.
const WEB_BACKENDS = ['claude'];
// Requests holding one of these texts are refused before any model runs ("|" between texts).
const BLOCKED_TEXTS = String(process.env.BLOCKED_TEXTS || '').split('|').map((x) => x.trim()).filter(Boolean);

const backends = configuredBackends();
const state = loadState();

function parseLimits(value) {
  return Object.fromEntries(String(value).split(',').map((part) => part.split(':').map((x) => x.trim()))
    .filter(([id, max]) => id && Number(max) > 0).map(([id, max]) => [id, Number(max)]));
}

function lastHour(s, now = Date.now()) {
  return s.requests.filter((t) => now - t < HOUR_MS).length;
}

// When a backend held back by its hourly limit answers again: the request that must leave the window first. null = not held back.
function hourlyFreeAt(id, s, now) {
  const recent = s.requests.filter((t) => now - t < HOUR_MS).sort((a, b) => a - b);
  const limit = HOURLY_LIMITS[id];
  return limit && recent.length >= limit ? new Date(recent[recent.length - limit] + HOUR_MS).toISOString() : null;
}

// Who asked during the last hour, for /health: X-LLM-Client, or the user agent.
const callers = [];
function noteCaller(req) {
  const now = Date.now();
  const name = String(req.headers['x-llm-client'] || req.headers['user-agent'] || 'unknown').replace(/[^\w ./:-]/g, '').slice(0, 60);
  callers.push({ name, at: now });
  while (callers.length && now - callers[0].at > HOUR_MS) callers.shift();
  return name;
}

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
// Resolves to false when the caller hung up while waiting: its request must not reach a subscription.
function acquire(signal) {
  if (signal.aborted) return Promise.resolve(false);
  if (active < MAX_CONCURRENCY) { active++; return Promise.resolve(true); }
  return new Promise((resolve) => {
    const enter = () => { signal.removeEventListener('abort', leave); resolve(true); };
    const leave = () => { queue.splice(queue.indexOf(enter), 1); resolve(false); };
    signal.addEventListener('abort', leave, { once: true });
    queue.push(enter);
  });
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

function buildPrompt(messages, responseFormat, { web = false } = {}) {
  const system = messages.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => contentText(m.content)).join('\n\n');
  const convo = messages.filter((m) => m.role !== 'system' && m.role !== 'developer');
  const parts = [
    web
      ? 'Tu réponds comme un modèle de complétion appelé via API : tu peux seulement chercher sur le web et lire des pages publiques, aucun autre outil, ne lis ni n\'écris aucun fichier, réponds directement au dernier message utilisateur.'
      : 'Tu réponds comme un modèle de complétion appelé via API : ne lance aucun outil, ne lis ni n\'écris aucun fichier, réponds directement au dernier message utilisateur.',
  ];
  if (system) parts.push(`[SYSTEM]\n${system}`);
  if (convo.length === 1) parts.push(contentText(convo[0].content));
  else parts.push(convo.map((m) => `[${m.role === 'assistant' ? 'ASSISTANT' : 'USER'}]\n${contentText(m.content)}`).join('\n\n---\n\n'));
  const instruction = jsonInstruction(responseFormat);
  if (instruction) parts.push(instruction);
  return parts.join('\n\n');
}

// X-LLM-Tools: web lets the model search the web and read public pages, nothing else; only Claude offers it here.
function isWeb(req) {
  return String(req.headers['x-llm-tools'] || '').toLowerCase() === 'web';
}

function isMini(req) {
  return String(req.headers['x-llm-tier'] || '').toLowerCase() === 'mini';
}

function preferredOrder(req, body) {
  const forced = String(req.headers['x-llm-backend'] || body.model || '').toLowerCase().split(/[:/]/)[0];
  let list = [...backends];
  const idx = list.findIndex((b) => b.id === forced);
  if (idx > 0) list.unshift(...list.splice(idx, 1));
  // Opt-in allow-list for one request ("claude,antigravity"): other backends are never called.
  const only = String(req.headers['x-llm-only'] || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
  if (only.length) list = list.filter((b) => only.includes(b.id));
  if (isMini(req)) list = list.filter((b) => MINI_BACKENDS.includes(b.id));
  if (isWeb(req)) list = list.filter((b) => WEB_BACKENDS.includes(b.id));
  return list;
}

function choseBackend(req, body) {
  const forced = String(req.headers['x-llm-backend'] || body.model || '').toLowerCase().split(/[:/]/)[0];
  return backends.some((b) => b.id === forced) || Boolean(String(req.headers['x-llm-only'] || '').trim());
}

async function complete(req, body, { signal, caller }) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length) throw Object.assign(new Error('messages is required'), { status: 400 });
  const responseFormat = body.response_format;
  const json = wantsJson(responseFormat);
  const web = isWeb(req);
  const prompt = buildPrompt(messages, responseFormat, { web });
  const opts = { messages, responseFormat, maxTokens: body.max_tokens || body.max_completion_tokens, temperature: body.temperature, signal, mini: isMini(req), web };
  const errors = [];
  const chosen = choseBackend(req, body);
  if (BLOCKED_TEXTS.some((text) => prompt.includes(text))) throw Object.assign(new Error(`blocked by BLOCKED_TEXTS for ${caller}`), { status: 403 });

  for (const backend of preferredOrder(req, body)) {
    const s = state[backend.id];
    const now = Date.now();
    const avail = availability(backend.id, now);
    if (!avail.ok) { errors.push(`${backend.id}: skipped (${avail.why})`); continue; }
    pruneWindow(s, now);
    if (!chosen && HOURLY_LIMITS[backend.id] && lastHour(s, now) >= HOURLY_LIMITS[backend.id]) {
      errors.push(`${backend.id}: skipped (hourly limit)`);
      continue;
    }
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
      log(`${backend.id} ok in ${Date.now() - started} ms (${text.length} chars) for ${caller}`);
      return { backend, model: backend.model(opts), text, usage: result.usage, finishReason: result.finishReason || 'stop' };
    } catch (err) {
      if (signal.aborted) throw Object.assign(new Error(`${caller} hung up, ${backend.id} stopped`), { status: 499 });
      s.lastError = { at: new Date().toISOString(), message: err.message.slice(0, 300) };
      if (err instanceof QuotaError) {
        s.exhaustedUntil = err.resetAt;
        s.reason = err.message;
        log(`${backend.id} quota exhausted until ${new Date(err.resetAt).toISOString()}: ${err.message}`);
      } else if (err instanceof RefusalError) {
        log(`${err.message} from ${caller}`);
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
    callersLastHour: callers.filter((c) => now - c.at < HOUR_MS).reduce((all, c) => ({ ...all, [c.name]: (all[c.name] || 0) + 1 }), {}),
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
        requestsLastHour: lastHour(s, now),
        hourlyLimit: HOURLY_LIMITS[b.id] || null,
        hourlyFreeAt: hourlyFreeAt(b.id, s, now),
        lastOkAt: s.lastOkAt,
        lastError: s.lastError,
      };
    }),
  };
}

function completionPayload({ backend, model, text, usage, finishReason }) {
  const promptTokens = usage?.prompt_tokens || 0;
  const completionTokens = usage?.completion_tokens || 0;
  return {
    id: `chatcmpl-${crypto.randomUUID()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: `${backend.id}:${model}`,
    backend: backend.id,
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: finishReason }],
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
    const gone = new AbortController();
    res.on('close', () => { if (!res.writableFinished) gone.abort(); });
    const caller = noteCaller(req);
    if (!await acquire(gone.signal)) return log(`dropped: ${caller} hung up while queued`);
    let result;
    try {
      result = await complete(req, body, { signal: gone.signal, caller });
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
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: result.finishReason }] })}\n\n`);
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
