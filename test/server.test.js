'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

// Fake claude (slow on demand) and codex: each run leaves one line in calls.log.
async function startProxy(t, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-proxy-test-'));
  const calls = path.join(dir, 'calls.log');
  const bin = (name, body) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/bin/sh\ninput=$(cat)\necho "${name} start" >> "${calls}"\ncase "$input" in *SLOW*) sleep 3;; esac\necho "${name} end" >> "${calls}"\n${body}\n`, { mode: 0o755 });
    return file;
  };
  const claude = bin('claude', `echo "model $(echo "$*" | grep -o 'model [a-z]*')" >> "${calls}"\necho '{"result":"from claude"}'`);
  const codex = path.join(dir, 'codex');
  fs.writeFileSync(codex, `#!/bin/sh\nCALLS="${calls}" FAKE_CODEX="${env.FAKE_CODEX || ''}" exec "${process.execPath}" "${path.join(__dirname, 'fake-codex.js')}" "$@"\n`, { mode: 0o755 });
  const port = await new Promise((resolve) => { const free = net.createServer().listen(0, '127.0.0.1', () => { const { port: found } = free.address(); free.close(() => resolve(found)); }); });
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { PATH: process.env.PATH, HOME: dir, PORT: String(port), HOST: '127.0.0.1', LLM_BACKENDS: 'claude,codex', CLAUDE_BIN: claude, CODEX_BIN: codex, MAX_CONCURRENCY: '1', ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => { proc.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  await new Promise((resolve) => proc.stdout.once('data', resolve));
  const base = `http://127.0.0.1:${port}`;
  return {
    ask: async (content, { headers = {}, signal } = {}) => {
      const res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers, signal, body: JSON.stringify({ messages: [{ role: 'user', content }] }) });
      return (await res.json()).backend;
    },
    health: async () => (await fetch(`${base}/health`)).json(),
    calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : []),
  };
}

test('past its hourly limit a subscription hands over, except when the caller named it', async (t) => {
  const proxy = await startProxy(t, { BACKEND_HOURLY_LIMITS: 'claude:2,codex:1' });
  assert.strictEqual(await proxy.ask('1'), 'claude');
  assert.strictEqual(await proxy.ask('2'), 'claude');
  assert.strictEqual(await proxy.ask('3'), 'codex');
  assert.strictEqual(await proxy.ask('4'), undefined);
  assert.strictEqual(await proxy.ask('5', { headers: { 'x-llm-backend': 'codex' } }), 'codex');
  const health = await proxy.health();
  assert.strictEqual(health.backends[0].requestsLastHour, 2);
  assert.strictEqual(health.backends[0].hourlyLimit, 2);
});

test('a caller that hangs up stops its run, and its queued requests never start', { timeout: 20000 }, async (t) => {
  const proxy = await startProxy(t);
  const headers = { 'x-llm-client': 'noyau/questions' };
  const abandon = (n) => {
    const gone = new AbortController();
    return { hangUp: () => gone.abort(), answer: proxy.ask(`SLOW ${n}`, { headers, signal: gone.signal }).catch(() => 'aborted') };
  };
  const until = async (reached) => { while (!reached(await proxy.health())) await new Promise((resolve) => { setTimeout(resolve, 20); }); };
  const running = abandon(1);
  await until(() => proxy.calls().length);
  const waiting = [abandon(2), abandon(3)];
  await until(({ queued }) => queued === 2);
  // The queued callers leave first: the place of the running one must not go to a caller whose hang-up the server has not seen yet.
  waiting.forEach(({ hangUp }) => hangUp());
  await until(({ queued }) => queued === 0);
  running.hangUp();
  assert.deepStrictEqual(await Promise.all([running, ...waiting].map(({ answer }) => answer)), ['aborted', 'aborted', 'aborted']);
  assert.strictEqual(await proxy.ask('next'), 'claude');
  assert.deepStrictEqual(proxy.calls(), ['claude start', 'claude start', 'claude end', 'model model sonnet']);
  const health = await proxy.health();
  assert.strictEqual(health.active + health.queued, 0);
  assert.strictEqual(health.callersLastHour['noyau/questions'], 3);
});

test('mini work stays on the small model and never reaches codex', async (t) => {
  const proxy = await startProxy(t, { BACKEND_HOURLY_LIMITS: 'claude:1' });
  const headers = { 'x-llm-tier': 'mini' };
  assert.strictEqual(await proxy.ask('1', { headers }), 'claude');
  assert.strictEqual(await proxy.ask('2', { headers }), undefined);
  assert.ok(proxy.calls().some((line) => line.endsWith('model haiku')));
  assert.ok(!proxy.calls().some((line) => line.startsWith('codex')));
});

test('a blocked text is refused before any model runs', async (t) => {
  const proxy = await startProxy(t, { BLOCKED_TEXTS: 'You track the questions' });
  assert.strictEqual(await proxy.ask('You track the questions an agent asks'), undefined);
  assert.deepStrictEqual(proxy.calls(), []);
  assert.strictEqual(await proxy.ask('hello'), 'claude');
});

test('Codex that cannot prove its limits is skipped, never run as an ordinary Codex, and /health says so', async (t) => {
  for (const FAKE_CODEX of ['no-catalog', 'ignores-catalog', 'mute']) {
    const proxy = await startProxy(t, { LLM_BACKENDS: 'codex,claude', FAKE_CODEX });
    assert.strictEqual(await proxy.ask('1'), 'claude', FAKE_CODEX);
    assert.strictEqual(await proxy.ask('2', { headers: { 'x-llm-only': 'codex' } }), undefined);
    assert.ok(!proxy.calls().some((line) => line === 'codex start'));
    assert.deepStrictEqual((await proxy.health()).backends.map(({ id, limitsRefused }) => [id, limitsRefused]), [['codex', true], ['claude', false]]);
  }
});

test('X-LLM-Tools: web runs only Claude, and never a Claude that does not prove it goes through the relay', async (t) => {
  // The fake Claude answers without asking the relay anything: what a version that ignores it would look like.
  const proxy = await startProxy(t, { LLM_BACKENDS: 'codex,claude' });
  assert.strictEqual(await proxy.ask('search', { headers: { 'x-llm-tools': 'web' } }), undefined);
  assert.ok(!proxy.calls().some((line) => line.startsWith('codex')));
  assert.strictEqual(await proxy.ask('plain', { headers: { 'x-llm-backend': 'claude' } }), 'claude', 'ordinary Claude is not affected');
});

test('X-LLM-Tools: web goes to Codex only when the request names it', async (t) => {
  const proxy = await startProxy(t, { LLM_BACKENDS: 'codex,claude' });
  const web = { 'x-llm-tools': 'web' };
  for (const headers of [web, { ...web, 'x-llm-only': 'claude' }]) await proxy.ask('1', { headers });
  assert.ok(!proxy.calls().some((line) => line.startsWith('codex')), 'as before');
  assert.strictEqual(await proxy.ask('2', { headers: { ...web, 'x-llm-backend': 'codex', 'x-llm-only': 'codex,claude' } }), 'codex');
  assert.strictEqual(await proxy.ask('3', { headers: { ...web, 'x-llm-only': 'codex' } }), 'codex');
  assert.strictEqual(await proxy.ask('4', { headers: { ...web, 'x-llm-only': 'local' } }), undefined);
  assert.deepStrictEqual((await proxy.health()).backends.map(({ id, web: can }) => [id, can]), [['codex', true], ['claude', false]]);
});

test('one failed check does not remove Codex until a restart: later /health offers it again, and the next call checks before any real run', async (t) => {
  for (const [FAKE_CODEX, answers] of [['mute-once', 'codex'], ['mute', undefined]]) {
    const proxy = await startProxy(t, { LLM_BACKENDS: 'codex', FAKE_CODEX, LIMITS_RETRY_MS: '1500' });
    const search = () => proxy.ask('1', { headers: { 'x-llm-tools': 'web', 'x-llm-backend': 'codex', 'x-llm-only': 'codex' } });
    const offered = async () => (await proxy.health()).backends[0].web;
    assert.strictEqual(await search(), undefined);
    assert.strictEqual(await offered(), false);
    assert.strictEqual(await search(), undefined);
    assert.deepStrictEqual(proxy.calls(), ['codex checked'], 'the refusal is kept');
    await new Promise((resolve) => { setTimeout(resolve, 1600); });
    assert.strictEqual(await offered(), true);
    assert.strictEqual(await search(), answers);
    assert.deepStrictEqual(proxy.calls(), ['codex checked', 'codex checked', ...(answers ? ['codex start', 'codex end'] : [])]);
    assert.strictEqual(await offered(), Boolean(answers));
  }
});

test('a Codex search that hangs is stopped at its own limit, and the next backend is asked in time', async (t) => {
  const proxy = await startProxy(t, { LLM_BACKENDS: 'codex,claude', FAKE_CODEX: 'web-hangs', CODEX_WEB_TIMEOUT_MS: '2500' });
  const began = Date.now();
  await proxy.ask('1', { headers: { 'x-llm-tools': 'web', 'x-llm-backend': 'codex', 'x-llm-only': 'codex,claude' } });
  const took = Date.now() - began;
  assert.ok(took >= 2000 && took < 8000, `${took} ms`);
  const [codex, claude] = (await proxy.health()).backends;
  assert.match(codex.lastError.message, /timeout after/);
  assert.ok(claude.lastError, 'Claude was asked next; the fake one cannot prove its relay');
});

test('the default limits leave Claude more than its usual two minutes before Noyau stops the call', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'backends.js'), 'utf8');
  const codexShare = Number(/CODEX_WEB_TIMEOUT_MS \|\| (\d+)/.exec(source)[1]);
  const noyauLimit = 300000;
  assert.ok(noyauLimit - codexShare >= 150000);
});

test('Antigravity that cannot prove its limits is skipped, never run as an ordinary Antigravity, and /health says so', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-proxy-agy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runs = path.join(dir, 'runs.log');
  const bin = path.join(dir, 'agy');
  fs.writeFileSync(bin, `#!/bin/sh\necho "$*" >> "${runs}"\necho '{"event":"result","result":{"status":"SUCCESS","response":"from antigravity"}}'\n`, { mode: 0o755 });
  const proxy = await startProxy(t, { LLM_BACKENDS: 'antigravity,claude', AGY_BIN: bin });
  assert.strictEqual(await proxy.ask('PRIVATE'), 'claude');
  assert.strictEqual(await proxy.ask('PRIVATE', { headers: { 'x-llm-only': 'antigravity' } }), undefined);
  assert.doesNotMatch(fs.readFileSync(runs, 'utf8'), /PRIVATE/);
  assert.deepStrictEqual((await proxy.health()).backends.map(({ id, limitsRefused }) => [id, limitsRefused]), [['antigravity', true], ['claude', false]]);
});
