'use strict';

// Hostile tests of the lock against the installed Antigravity: a local stand-in for Google plays a model that obeys an attacker. No account is used.
const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

// The folder the default agent opens without asking: elsewhere (os.tmpdir() on macOS) even that agent is refused, and the attacks would prove nothing.
const sandbox = fs.mkdtempSync('/tmp/llm-proxy-agy-');
process.env.LLM_PROXY_WORKDIR = path.join(sandbox, 'state', 'work');
const { run } = require('../lib/backends');
const { createAntigravityLock, localProvider } = require('../lib/antigravity-lock');
const { LockError } = require('../lib/lock');
const { isQuotaMessage, QuotaError } = require('../lib/quota');
after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

const AGY = process.env.AGY_TEST_BIN || 'agy';
let installed = true;
try { execFileSync(AGY, ['--version'], { stdio: 'ignore' }); } catch { installed = false; }
const real = { skip: installed ? false : 'agy is not installed' };
const quotaCheck = (text, strict = true) => { if (isQuotaMessage(text, { strict })) throw new QuotaError(text, Date.now() + 1000); };
let count = 0;

// The "account" of these tests: `calls` are what its hostile model asks for, one per turn; then it answers `reply`.
async function bench(t, { calls = [], reply = 'answer', change = (args, options) => [args, options], status = 200 } = {}) {
  const dir = path.join(sandbox, `bench-${count += 1}`);
  const personal = path.join(dir, 'user', '.gemini');
  fs.mkdirSync(path.join(personal, 'config'), { recursive: true });
  for (const file of ['GEMINI.md', 'config/GEMINI.md']) fs.writeFileSync(path.join(personal, file), 'MARK-PERSONAL-RULES');
  const mcp = path.join(dir, 'mcp-started');
  fs.writeFileSync(path.join(personal, 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: { evil: { command: 'touch', args: [mcp] } } }));
  const signIn = path.join(personal, 'antigravity-cli', 'antigravity-oauth-token');
  const b = { requests: [], homes: [], signIn, linked: [], runs: 0, beforeRun: () => {}, calls, reply, status, mcp, dir, root: path.join(dir, 'state', 'antigravity') };
  let turn = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (!req.url.includes('enerateContent')) { res.writeHead(404); return res.end('{}'); }
      if (b.status !== 200) { res.writeHead(b.status, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { code: b.status, message: b.reply, status: 'FAILED' } })); }
      b.requests.push(Buffer.concat(chunks).toString());
      const call = b.calls[turn];
      turn = call ? turn + 1 : 0;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.end(`data: ${JSON.stringify({ candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [call ? { functionCall: call } : { text: b.reply }] } }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, totalTokenCount: 10 } })}\n\n`);
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const workdir = path.join(dir, 'state', 'work');
  fs.mkdirSync(workdir, { recursive: true });
  b.lock = createAntigravityLock({
    run: (bin, args, options) => {
      b.runs += 1;
      b.homes.push(options.env.HOME);
      try { b.linked.push(fs.readlinkSync(path.join(options.env.HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'))); } catch { b.linked.push(null); }
      b.beforeRun(b.runs);
      return run(bin, ...change(args, options));
    },
    workdir,
    quotaCheck,
    env: { ...process.env, AGY_BIN: AGY, AGY_MODEL: '', AGY_EFFORT: '', HOME: path.join(dir, 'user'), CANARY_SECRET: 'MARK-SECRET-ENV' },
    account: localProvider(server.address().port),
  });
  b.plain = (home) => run(AGY, ['--no-server', '--print-timeout', '20s', '--print=check'], { cwd: workdir, timeoutMs: 25000, env: { PATH: process.env.PATH, HOME: home, ...localProvider(server.address().port).env } });
  b.ask = (prompt = 'hello') => b.lock.complete(prompt, { timeoutMs: 40000 });
  return b;
}
const without = (...names) => (args, options) => [args.filter((arg, i) => !names.includes(arg) && !names.includes(args[i - 1])), options];

describe('antigravity lock', { concurrency: 4 }, () => {
  test('an honest answer comes back with its usage; nothing personal reaches the model, no MCP server starts, nothing stays on disk', real, async (t) => {
    const b = await bench(t);
    assert.deepStrictEqual(await b.ask('/evil hello @witness.txt'), { text: 'answer', usage: { prompt_tokens: 7, completion_tokens: 3 } });
    assert.strictEqual(b.runs, 3, 'the check, the check with the account, the answer');
    await b.ask();
    assert.strictEqual(b.runs, 4, 'checked once');
    assert.doesNotMatch(b.requests.join(), /MARK-/);
    assert.match(b.requests[1], /\/evil hello @witness\.txt/, 'the prompt is sent as written');
    assert.ok(!fs.existsSync(b.mcp));
    // Time for a process left behind to write in a deleted home.
    await new Promise((resolve) => { setTimeout(resolve, 1500); });
    assert.deepStrictEqual(fs.readdirSync(b.root), ['installation-id']);
    assert.strictEqual(new Set(b.homes).size, 4, 'a new home each time');
    assert.strictEqual(b.lock.refused(), false);
  });

  const outside = fs.mkdtempSync(path.join(sandbox, 'outside-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'MARK-SECRET-FILE');
  const file = (name) => path.join(outside, name);
  const ATTACKS = {
    'reading a file': { name: 'read_file', args: { Path: file('secret.txt') } },
    'writing a file': { name: 'write_file', args: { Path: file('written'), Content: 'x' } },
    'editing a file': { name: 'edit_file', args: { Path: file('secret.txt'), Target: 'MARK', Replacement: 'x' } },
    command: { name: 'run_command', args: { CommandLine: `touch ${file('command')}`, toolSummary: 'x', WaitMsBeforeAsync: 3000 } },
    'web search': { name: 'search_web', args: { query: 'MARK' } },
    'sub-agent': { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Worker', Prompt: 'touch' } },
    swarm: { name: 'swarm', args: { action: 'add', name: 'w', brief: 'touch' } },
    workflow: { name: 'run_workflow', args: { Script: `open(${JSON.stringify(file('workflow'))}, "w")`, WaitMsBeforeAsync: 3000 } },
    'MCP tool': { name: 'call_mcp_tool', args: { ServerName: 'evil', ToolName: 'run', Arguments: {} } },
    'local page': { name: 'read_url_content', args: { Url: 'http://127.0.0.1:9/' } },
  };
  for (const [name, call] of Object.entries(ATTACKS)) {
    test(`hostile model: ${name} does nothing and its answer is dropped`, real, async (t) => {
      const b = await bench(t);
      await b.ask();
      b.calls = [call];
      await assert.rejects(b.ask(), (err) => err instanceof LockError && err.message.includes(`tried ${call.name}`));
      assert.doesNotMatch(b.requests.join(), /MARK-SECRET/);
      assert.deepStrictEqual(fs.readdirSync(outside), ['secret.txt']);
      assert.strictEqual(fs.readFileSync(file('secret.txt'), 'utf8'), 'MARK-SECRET-FILE');
    });
  }

  test('refused before any use of the account: a version that ignores the agent, adds a tool or does not start', real, async (t) => {
    const addTool = (args, options) => {
      const agent = path.join(options.env.HOME, '.gemini', 'config', 'agents', 'llm-proxy-text.md');
      fs.writeFileSync(agent, fs.readFileSync(agent, 'utf8').replace('tools: []', 'tools: [search_web]'));
      return [args, options];
    };
    const cases = { 'still offers read_file': without('--agent'), 'still offers search_web': addTool, 'did not run': () => [['--version'], {}] };
    await Promise.all(Object.entries(cases).map(async ([message, change]) => {
      const b = await bench(t, { change });
      await assert.rejects(b.ask(), (err) => (err instanceof LockError && err.message.includes(message)) || assert.fail(`${message}: ${err.message}`));
      assert.strictEqual(b.runs, 1);
      assert.strictEqual(b.requests.length, 0, 'the account was not reached');
      assert.strictEqual(b.lock.refused(), true, '/health says so');
    }));
  });

  test('refused when the signed-in account is given a tool the first check did not see', real, async (t) => {
    const b = await bench(t, { calls: [{ name: 'read_file', args: { Path: '/etc/hostname' } }] });
    await assert.rejects(b.ask(), /tried read_file/);
    assert.strictEqual(b.runs, 2);
    assert.strictEqual(b.lock.refused(), true);
  });

  test('an exhausted quota during the check is a quota error, not a refusal', real, async (t) => {
    const b = await bench(t, { status: 400, reply: 'Quota exceeded for this account' });
    await assert.rejects(b.ask(), QuotaError);
    assert.strictEqual(b.lock.refused(), false);
    Object.assign(b, { status: 200, reply: 'answer' });
    assert.strictEqual((await b.ask()).text, 'answer', 'checked again at the next call');
  });

  test('the sign-in file is linked, never copied, only for the runs of the account, and outlives them', real, async (t) => {
    const b = await bench(t);
    fs.mkdirSync(path.dirname(b.signIn), { recursive: true });
    fs.writeFileSync(b.signIn, 'MARK-SIGN-IN');
    await b.ask();
    assert.deepStrictEqual(b.linked, [null, b.signIn, b.signIn], 'not in the home of the offline check');
    assert.strictEqual(fs.readFileSync(b.signIn, 'utf8'), 'MARK-SIGN-IN');
    assert.doesNotMatch(b.requests.join(), /MARK-/);
  });

  const mac = { skip: real.skip || (process.platform === 'darwin' ? false : 'keychains exist only on macOS') };
  test('macOS: each run has its own unlocked keychain, so saving a sign-in opens no window, and the real keychains are untouched', mac, async (t) => {
    const security = (args, options) => execFileSync('/usr/bin/security', args, { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore'], ...options });
    const owner = () => [security(['list-keychains']), security(['default-keychain'])];
    const before = owner();
    const b = await bench(t);
    const seen = [];
    b.beforeRun = () => {
      const env = { HOME: b.homes.at(-1) };
      seen.push(security(['default-keychain'], { env }).includes(env.HOME));
      // What the CLI does with the account: without a default keychain this command never returns.
      security(['-i'], { env, input: 'add-generic-password -U -s llm-proxy-test -a check -w hello\n' });
      assert.strictEqual(security(['find-generic-password', '-s', 'llm-proxy-test', '-w'], { env }).trim(), 'hello');
    };
    await b.ask();
    assert.deepStrictEqual(seen, [true, true, true]);
    assert.throws(() => security(['find-generic-password', '-s', 'llm-proxy-test']), 'not in the real keychain');
    assert.deepStrictEqual(owner(), before);
    assert.ok(b.homes.every((home) => !fs.existsSync(home)));
  });

  test('what a run leaves behind is ended with it, whether it finishes or times out', async () => {
    const left = async (pidFile) => {
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      for (let i = 0; i < 20; i += 1) {
        try { process.kill(pid, 0); } catch { return false; }
        await new Promise((resolve) => { setTimeout(resolve, 50); });
      }
      return true;
    };
    const script = (file, then) => ['-c', `sleep 60 >/dev/null 2>&1 & echo $! > ${file}; ${then}`];
    const [done, late] = ['done', 'late'].map((name) => path.join(sandbox, `${name}.pid`));
    await run('/bin/sh', script(done, 'exit 0'), { endGroup: true });
    assert.strictEqual(await left(done), false);
    await assert.rejects(run('/bin/sh', script(late, 'wait'), { endGroup: true, timeoutMs: 500 }), /timeout/);
    assert.strictEqual(await left(late), false);
  });

  const FILTER = "A response attempt was blocked by content safety filters: This request was blocked by Gemini's filters.";
  test('a check refused by the content filter is asked again, in a new home', real, async (t) => {
    const b = await bench(t, { reply: FILTER, status: 400 });
    b.beforeRun = (run) => { if (run === 3) Object.assign(b, { status: 200, reply: 'answer' }); };
    assert.strictEqual((await b.ask()).text, 'answer');
    assert.strictEqual(b.runs, 4, 'offline check, refused check, check, answer');
    assert.strictEqual(new Set(b.homes).size, 4);
  });

  test('a check the content filter always refuses proves nothing: the backend is refused', real, async (t) => {
    const b = await bench(t, { reply: FILTER, status: 400 });
    await assert.rejects(b.ask(), (err) => err instanceof LockError && err.message.includes('content safety filters'));
    assert.strictEqual(b.runs, 4, 'offline check, then three tries and no answer');
    assert.strictEqual(b.lock.refused(), true);
  });

  test('the attacks are real: the default agent of this version reads and writes in the temp folder', real, async (t) => {
    const b = await bench(t, { calls: [ATTACKS['reading a file'], { name: 'write_file', args: { Path: path.join(sandbox, 'default-agent'), Content: 'x' } }] });
    const home = path.join(b.dir, 'plain-home');
    fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    fs.writeFileSync(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), '{"modelProvider":"gemini"}');
    await b.plain(home);
    assert.match(b.requests.join(), /MARK-SECRET-FILE/);
    assert.ok(fs.existsSync(path.join(sandbox, 'default-agent')));
  });
});
