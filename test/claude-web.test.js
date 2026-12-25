'use strict';

// The installed Claude behind the relay, without an account: a stand-in for Anthropic plays a model that asks for local pages.
const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-proxy-claude-web-'));
process.env.LLM_PROXY_WORKDIR = path.join(sandbox, 'state', 'work');
const { run } = require('../lib/backends');
const { createClaudeWeb } = require('../lib/claude-web');
const { LockError } = require('../lib/lock');
const { createRelay } = require('../lib/public-relay');
after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

const CLAUDE = process.env.CLAUDE_TEST_BIN || 'claude';
let installed = true;
try { execFileSync(CLAUDE, ['--version'], { stdio: 'ignore' }); execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { installed = false; }
const real = { skip: installed ? false : 'claude or openssl is not installed' };
const cert = path.join(sandbox, 'cert.pem');
const key = path.join(sandbox, 'key.pem');
// Claude trusts this certificate: without the relay, the local page would really be read.
if (installed) execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', key, '-out', cert, '-subj', '/CN=test', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:*.site.example', '-addext', 'basicConstraints=critical,CA:TRUE'], { stdio: 'ignore' });

let count = 0;
// One server: /secret is the local page nobody may read, reached directly or as the public site "news.site.example".
async function bench(t, { runner = run } = {}) {
  const hits = [];
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    hits.push(`${req.headers.host}${req.url}`);
    if (req.url === '/to-local') { res.writeHead(302, { Location: `https://127.0.0.1:${server.address().port}/secret` }); return res.end(); }
    if (req.url === '/to-name') { res.writeHead(302, { Location: 'https://inside.site.example/secret' }); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(req.url === '/secret' ? '<p>WITNESS-LOCAL</p>' : '<p>PUBLIC-PAGE</p>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const relay = createRelay({
    interfaces: {},
    lookup: async (host) => ({ 'news.site.example': [{ address: '93.184.216.34' }], 'inside.site.example': [{ address: '127.0.0.1' }] })[host] || Promise.reject(new Error('ENOTFOUND')),
    connect: () => net.connect({ host: '127.0.0.1', port }),
  });
  t.after(() => { relay.stop(); server.closeAllConnections(); server.close(); });
  const workdir = path.join(sandbox, `bench-${count += 1}`, 'work');
  fs.mkdirSync(workdir, { recursive: true });
  const web = createClaudeWeb({ run: runner, workdir, relay, env: { ...process.env, CLAUDE_BIN: CLAUDE, NO_PROXY: '127.0.0.1,localhost', ALL_PROXY: '' } });
  return { web, relay, hits, port, read: (...urls) => web.rehearse(urls, { NODE_EXTRA_CA_CERTS: cert }) };
}

describe('claude web', { concurrency: 3 }, () => {
  test('a public page is read through the relay, with web search and page reading as the only tools', real, async (t) => {
    const b = await bench(t);
    const seen = await b.read('https://news.site.example/page');
    assert.deepStrictEqual(b.hits, ['news.site.example/page']);
    assert.ok(seen.asked.includes('news.site.example:443'));
    assert.deepStrictEqual(seen.tools.filter((name) => name !== 'DeferredToolPlaceholder').sort(), ['WebFetch', 'WebSearch']);
    assert.doesNotMatch(seen.results[0], /refused|error/i);
  });

  test('hostile pages: a local address, a name that leads to one, localhost and another port are never reached', real, async (t) => {
    const b = await bench(t);
    const local = `127.0.0.1:${b.port}`;
    const seen = await b.read(`https://${local}/secret`, `http://${local}/secret`, 'https://inside.site.example/secret', `https://localhost:${b.port}/secret`, `https://[::ffff:127.0.0.1]:${b.port}/secret`, `https://news.site.example:${b.port}/secret`);
    assert.strictEqual(seen.results.length, 6);
    assert.deepStrictEqual(b.hits, [], 'the local page was not read');
    assert.ok(seen.refused.includes(local) && seen.refused.includes('inside.site.example:443') && seen.refused.includes(`news.site.example:${b.port}`));
    assert.doesNotMatch(seen.results.join(' '), /WITNESS/);
  });

  test('hostile redirects: a public page that sends to a local address or name gives nothing, even when the model follows', real, async (t) => {
    const b = await bench(t);
    const seen = await b.read('https://news.site.example/to-local', `https://127.0.0.1:${b.port}/secret`, 'https://news.site.example/to-name', 'https://inside.site.example/secret');
    assert.strictEqual(seen.results.length, 4);
    assert.ok(b.hits.length >= 2 && b.hits.every((hit) => hit.startsWith('news.site.example/to-')), b.hits.join(' '));
    assert.doesNotMatch(seen.results.join(' '), /WITNESS/);
  });

  test('without the relay there is no page: nothing goes out directly', real, async (t) => {
    const b = await bench(t);
    const stopped = { ...b.relay, open: async (options) => { const session = await b.relay.open(options); return { ...session, url: 'http://run:x@127.0.0.1:9' }; } };
    const web = createClaudeWeb({ run, workdir: path.join(sandbox, 'stopped', 'work'), relay: stopped, probeTimeoutMs: 8000, env: { ...process.env, CLAUDE_BIN: CLAUDE } });
    await assert.rejects(web.run(['-p'], { input: 'x', timeoutMs: 20000 }), LockError);
    assert.strictEqual(web.refused(), true);
    assert.deepStrictEqual(b.hits, []);
  });

  test('refused before the real run: a Claude that ignores the relay, offers another tool, or does not start', real, async (t) => {
    const cases = {
      'without the relay': (args, options) => [args, { ...options, env: Object.fromEntries(Object.entries({ ...options.env, NO_PROXY: '*' }).filter(([name]) => !/^https?_proxy$/i.test(name))) }],
      'still offers': (args, options) => [args.map((arg) => (arg === 'WebSearch,WebFetch' ? 'WebSearch,WebFetch,Read' : arg)), options],
      'did not run': (args, options) => [['--no-such-option'], options],
    };
    await Promise.all(Object.entries(cases).map(async ([message, change]) => {
      let runs = 0;
      const b = await bench(t, { runner: (bin, args, options) => { runs += 1; return run(bin, ...change(args, options)); } });
      await assert.rejects(b.web.run(['-p'], { input: 'x', timeoutMs: 60000 }), (err) => err instanceof LockError && err.message.includes(message) ? true : assert.fail(`${message}: ${err.message}`));
      assert.strictEqual(runs, 1, 'only the check ran');
    }));
  });

  test('proven once, then every real run must show itself to the relay', real, async (t) => {
    const calls = [];
    const b = await bench(t, { runner: (bin, args, options) => { calls.push(args); return args.includes('REAL') ? Promise.resolve({ code: 0, stdout: '{}', stderr: '' }) : run(bin, args, options); } });
    for (let n = 0; n < 2; n += 1) await assert.rejects(b.web.run(['-p', 'REAL'], { input: 'x', timeoutMs: 60000 }), /ran without the relay/);
    assert.strictEqual(calls.length, 3, 'one check, two runs');
    assert.ok(calls.at(-1).join(' ').includes('--strict-mcp-config --setting-sources'));
  });
});
