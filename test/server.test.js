'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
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
  const codex = bin('codex', `while [ "$1" != "-o" ]; do shift; done\nprintf 'from codex' > "$2"`);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { PATH: process.env.PATH, HOME: dir, PORT: String(port), HOST: '127.0.0.1', LLM_BACKENDS: 'claude,codex', CLAUDE_BIN: claude, CODEX_BIN: codex, MAX_CONCURRENCY: '1', ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => { proc.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  await new Promise((resolve) => proc.stdout.once('data', resolve));
  const base = `http://127.0.0.1:${port}`;
  const reply = async (content, { headers = {}, signal } = {}) => (await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers, signal, body: JSON.stringify({ messages: [{ role: 'user', content }] }) })).json();
  return {
    ask: async (content, options) => (await reply(content, options)).backend,
    reply,
    health: async () => (await fetch(`${base}/health`)).json(),
    calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : []),
  };
}

test('past its hourly limit a subscription hands over, except when the caller named it', async (t) => {
  const proxy = await startProxy(t, { BACKEND_HOURLY_LIMITS: 'claude:2,codex:1' });
  assert.strictEqual((await proxy.health()).backends[0].hourlyFreeAt, null);
  assert.strictEqual(await proxy.ask('1'), 'claude');
  assert.strictEqual(await proxy.ask('2'), 'claude');
  assert.strictEqual(await proxy.ask('3'), 'codex');
  assert.strictEqual(await proxy.ask('4'), undefined);
  assert.strictEqual(await proxy.ask('5', { headers: { 'x-llm-backend': 'codex' } }), 'codex');
  const health = await proxy.health();
  assert.strictEqual(health.backends[0].requestsLastHour, 2);
  assert.strictEqual(health.backends[0].hourlyLimit, 2);
  const wait = Date.parse(health.backends[0].hourlyFreeAt) - Date.now();
  assert.ok(wait > 59 * 60_000 && wait <= 60 * 60_000, `free again ${wait} ms from now`);
});

test('a caller that hangs up stops its run, and its queued requests never start', async (t) => {
  const proxy = await startProxy(t);
  const gone = new AbortController();
  const headers = { 'x-llm-client': 'noyau/questions' };
  const abandoned = [1, 2, 3].map((n) => proxy.ask(`SLOW ${n}`, { headers, signal: gone.signal }).catch(() => 'aborted'));
  while (!proxy.calls().length) await new Promise((resolve) => setTimeout(resolve, 20));
  gone.abort();
  assert.deepStrictEqual(await Promise.all(abandoned), ['aborted', 'aborted', 'aborted']);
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

test('X-LLM-Tools: web runs only Claude, with the web search and page reading tools and nothing else', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-proxy-web-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const args = path.join(dir, 'args.log');
  const claude = path.join(dir, 'claude');
  fs.writeFileSync(claude, `#!/bin/sh\ninput=$(cat)\nprintf '%s|' "$@" >> "${args}"\necho >> "${args}"\ncase "$input" in *"chercher sur le web"*) echo web-prompt >> "${args}";; esac\necho '{"result":"from claude"}'\n`, { mode: 0o755 });
  const proxy = await startProxy(t, { CLAUDE_BIN: claude, LLM_BACKENDS: 'codex,claude' });
  assert.strictEqual(await proxy.ask('plain'), 'codex');
  assert.strictEqual(await proxy.ask('search', { headers: { 'x-llm-tools': 'web' } }), 'claude');
  const lines = fs.readFileSync(args, 'utf8').trim().split('\n');
  assert.match(lines[0], /\|--tools\|WebSearch,WebFetch\|--allowedTools\|WebSearch,WebFetch\|/);
  assert.match(lines[0], /\|--setting-sources\|project\|--strict-mcp-config\|--disable-slash-commands\|/);
  assert.strictEqual(lines[1], 'web-prompt');
  assert.strictEqual(lines.length, 2);
  assert.strictEqual(await proxy.ask('plain again', { headers: { 'x-llm-backend': 'claude' } }), 'claude');
  assert.match(fs.readFileSync(args, 'utf8').trim().split('\n')[2], /\|--tools\|\|--model\|/);
});

function fakeClaude(t, answer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-proxy-stop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'claude');
  fs.writeFileSync(file, `#!/bin/sh\ncat > /dev/null\necho '${JSON.stringify(answer)}'\n`, { mode: 0o755 });
  return file;
}

test('refusals go to the next backend and never park claude', async (t) => {
  const proxy = await startProxy(t, { CLAUDE_BIN: fakeClaude(t, { result: 'partial', stop_reason: 'refusal' }) });
  for (const n of [1, 2, 3, 4]) assert.strictEqual(await proxy.ask(String(n)), 'codex');
  const claude = (await proxy.health()).backends[0];
  assert.strictEqual(claude.available, true);
  assert.match(claude.lastError.message, /refused/);
});

test('an answer cut off by the output limit says so', async (t) => {
  const cut = await startProxy(t, { CLAUDE_BIN: fakeClaude(t, { result: 'half an ans', stop_reason: 'max_tokens' }) });
  assert.strictEqual((await cut.reply('1')).choices[0].finish_reason, 'length');
  const whole = await startProxy(t, { CLAUDE_BIN: fakeClaude(t, { result: 'done', stop_reason: 'end_turn' }) });
  assert.strictEqual((await whole.reply('1')).choices[0].finish_reason, 'stop');
});

test('the answer names the model that ran and counts cached input', async (t) => {
  const proxy = await startProxy(t, { CLAUDE_BIN: fakeClaude(t, { result: 'ok', usage: { input_tokens: 2, cache_creation_input_tokens: 30, cache_read_input_tokens: 400, output_tokens: 5 } }) });
  const small = await proxy.reply('1', { headers: { 'x-llm-tier': 'mini' } });
  assert.strictEqual(small.model, 'claude:haiku');
  assert.deepStrictEqual(small.usage, { prompt_tokens: 432, completion_tokens: 5, total_tokens: 437 });
  assert.strictEqual((await proxy.reply('2')).model, 'claude:sonnet');
});

test('CLAUDE_BACKEND_EFFORT reaches the claude command, and nothing is sent without it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-proxy-effort-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const claude = path.join(dir, 'claude');
  fs.writeFileSync(claude, '#!/bin/sh\ncat > /dev/null\nprintf \'{"result":"%s"}\' "$(echo "$*" | grep -o "effort [a-z]*")."\n', { mode: 0o755 });
  const text = async (env) => (await (await startProxy(t, { CLAUDE_BIN: claude, ...env })).reply('1')).choices[0].message.content;
  assert.strictEqual(await text({ CLAUDE_BACKEND_EFFORT: 'low' }), 'effort low.');
  assert.strictEqual(await text({}), '.');
});
