'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCodexLock } = require('../lib/codex-lock');
const { LockError, proveOnce } = require('../lib/lock');

// One lock whose proofs end when the test says so.
function bench(more = {}) {
  const b = { version: 'v1', started: [], running: 0, together: 0, ends: [] };
  b.lock = proveOnce({
    identify: () => b.version,
    prove: () => new Promise((resolve, reject) => {
      b.started.push(b.version);
      b.running += 1;
      b.together = Math.max(b.together, b.running);
      b.ends.push((err) => { b.running -= 1; if (err) reject(err); else resolve({}); });
    }),
    ...more,
  });
  return b;
}
const settle = () => new Promise((resolve) => { setImmediate(resolve); });

test('calls of the same version share one check', async () => {
  const b = bench();
  const calls = [b.lock.ready(), b.lock.ready()];
  b.ends[0]();
  assert.deepStrictEqual((await Promise.all(calls)).map(({ id }) => id), ['v1', 'v1']);
  assert.strictEqual((await b.lock.ready()).id, 'v1');
  assert.deepStrictEqual(b.started, ['v1']);
});

for (const [name, error] of [['passes', undefined], ['fails', new Error('timeout')]]) {
  test(`a CLI updated during a check that ${name}: the new version is checked itself, one check at a time`, async () => {
    const b = bench();
    const first = b.lock.ready();
    b.version = 'v2';
    const second = b.lock.ready();
    await settle();
    assert.deepStrictEqual(b.started, ['v1'], 'checks share files');
    b.ends[0](error);
    await settle();
    assert.deepStrictEqual(b.started, ['v1', 'v2']);
    assert.strictEqual(b.lock.refused(), false, 'the old check says nothing about v2');
    b.ends[1]();
    assert.deepStrictEqual((await Promise.all([first, second])).map(({ id }) => id), ['v2', 'v2']);
    assert.strictEqual(b.together, 1);
  });
}

test('a CLI that changes during every check is refused', async () => {
  let n = 0;
  const lock = proveOnce({ identify: () => `v${n += 1}`, prove: async () => ({}) });
  await assert.rejects(lock.ready(), /kept changing/);
});

test('a refusal is kept five minutes for its version, then the backend is offered again and the next call checks again', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const b = bench();
  const refuse = async () => {
    const call = b.lock.ready();
    b.ends.at(-1)(new Error('timeout'));
    await assert.rejects(call, (err) => err instanceof LockError && /timeout/.test(err.message));
  };
  await refuse();
  t.mock.timers.tick(299000);
  await assert.rejects(b.lock.ready(), /timeout/);
  assert.deepStrictEqual(b.started, ['v1'], 'no new check');
  assert.strictEqual(b.lock.refused(), true);
  t.mock.timers.tick(1000);
  assert.strictEqual(b.lock.refused(), false);
  await refuse();
  assert.deepStrictEqual(b.started, ['v1', 'v1']);
  b.version = 'v2';
  assert.strictEqual(b.lock.refused(), false, 'an updated CLI does not wait');
  const updated = b.lock.ready();
  b.ends.at(-1)();
  assert.strictEqual((await updated).id, 'v2');
});

test('Codex updated while it is being checked: no answer from a version that was not checked', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-proxy-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'codex');
  const version = () => fs.readFileSync(bin, 'utf8');
  fs.writeFileSync(bin, 'v1');
  const checked = new Set();
  const used = [];
  let listing;
  const paused = new Promise((resolve) => { listing = resolve; });
  let resume;
  const held = new Promise((resolve) => { resume = resolve; });
  const say = (...events) => ({ code: 0, stderr: '', stdout: events.map((e) => JSON.stringify(e)).join('\n') });
  const done = { type: 'turn.completed', usage: {} };
  const lock = createCodexLock({
    workdir: path.join(dir, 'state', 'work'),
    instructionsFile: path.join(dir, 'instructions.md'),
    env: { PATH: process.env.PATH, HOME: dir, CODEX_BIN: bin },
    run: async (_bin, args, { input }) => {
      if (args[0] === 'debug') {
        const models = { code: 0, stderr: '', stdout: JSON.stringify({ models: [{ slug: 'fake', visibility: 'list' }] }) };
        checked.add(version());
        if (checked.size === 1) { listing(); await held; }
        return models;
      }
      if (input === 'probe') {
        await fetch(`${/base_url="([^"]+)"/.exec(args.join(' '))[1]}/responses`, { method: 'POST', body: '{"tools":[],"input":[]}' });
        return say({ type: 'item.completed', item: { type: 'tool_call', tool: 'exec_command' } }, done);
      }
      used.push([version(), checked.has(version())]);
      return say({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }, done);
    },
  });
  const ask = () => lock.complete('hello', { timeoutMs: 5000, failure: () => new Error('failed'), quotaCheck: () => {} });
  const first = ask();
  await paused;
  fs.writeFileSync(bin, 'v2, longer');
  const second = ask();
  resume();
  assert.deepStrictEqual((await Promise.all([first, second])).map(({ text }) => text), ['ok', 'ok']);
  assert.deepStrictEqual(used, [['v2, longer', true], ['v2, longer', true]]);
});
