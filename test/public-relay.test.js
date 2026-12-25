'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const net = require('node:net');
const { createRelay, isPublic, splitTarget } = require('../lib/public-relay');

const NONE = {};
test('addresses: local, private, link-local and reserved ones are refused, in IPv4, IPv6 and IPv4 in IPv6', () => {
  for (const address of ['127.0.0.1', '127.9.9.9', '0.0.0.0', '10.1.2.3', '100.64.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.1.11', '192.0.0.1', '192.0.2.1', '198.18.0.1', '198.51.100.7', '203.0.113.7', '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '::', '::1', 'fe80::1', 'fe80::1%eth0', 'fc00::1', 'fd12::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:192.168.1.11', '::ffff:93.184.216.34', '::127.0.0.1', '64:ff9b::7f00:1', '64:ff9b:1::1', '2001::1', '2001:db8::1', '2002:7f00:1::', '3fff::1', '', 'localhost', '1', '127.1', '0x7f000001']) assert.strictEqual(isPublic(address, NONE), false, address);
  for (const address of ['93.184.216.34', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700::1111', '2a00:1450:4007::1']) assert.strictEqual(isPublic(address, NONE), true, address);
  const interfaces = { eth0: [{ family: 'IPv6', address: '2a01:e0a:1:2::5', cidr: '2a01:e0a:1:2::5/128' }, { family: 'IPv4', address: '82.1.2.3', cidr: '82.1.2.3/24' }] };
  assert.strictEqual(isPublic('2a01:e0a:1:2::99', interfaces), false, 'another machine of this network');
  assert.strictEqual(isPublic('82.1.2.3', interfaces), false, 'this machine');
  assert.strictEqual(isPublic('2a01:e0a:1:3::99', interfaces), true);
});

test('targets: only host:port', () => {
  assert.deepStrictEqual(splitTarget('Example.com:443'), { host: 'example.com', port: 443 });
  assert.deepStrictEqual(splitTarget('[::1]:443'), { host: '::1', port: 443 });
  for (const target of ['', 'example.com', 'a@b:443', 'http://a:443', '::1:443', 'a b:443', undefined]) assert.strictEqual(splitTarget(target), null, String(target));
});

// `names`: what each name resolves to. Public addresses lead to a small server of this test.
async function bench(t, names) {
  const hits = [];
  const page = http.createServer((req, res) => { hits.push(req.url); res.end('page'); });
  await new Promise((resolve) => page.listen(0, '127.0.0.1', resolve));
  const opened = [];
  let lookups = 0;
  const relay = createRelay({
    interfaces: NONE,
    lookup: async (host) => { lookups += 1; const found = typeof names[host] === 'function' ? names[host](lookups) : names[host]; if (!found) throw new Error('ENOTFOUND'); return found.map((address) => ({ address })); },
    connect: ({ host, port }) => { opened.push(`${host}:${port}`); return net.connect({ host: '127.0.0.1', port: page.address().port }); },
  });
  t.after(() => { relay.stop(); page.closeAllConnections(); page.close(); });
  const session = await relay.open();
  const ask = (target, { proxy = session.url, auth } = {}) => new Promise((resolve) => {
    const { hostname, port, username, password } = new URL(proxy);
    const credentials = auth === undefined ? `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` : auth;
    const req = http.request({ hostname, port, method: 'CONNECT', path: target, headers: credentials ? { 'proxy-authorization': credentials } : {} });
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); return resolve(res.statusCode); }
      socket.write('GET /through HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
      let text = '';
      socket.on('data', (c) => { text += c; });
      socket.on('close', () => resolve(text.endsWith('page') ? 'page' : text));
    });
    req.on('error', (err) => resolve(err.code));
    req.end();
  });
  return { relay, session, ask, hits, opened };
}

test('a public name is opened at the address that was checked', async (t) => {
  const b = await bench(t, { 'news.test': ['93.184.216.34'] });
  assert.strictEqual(await b.ask('news.test:443'), 'page');
  assert.deepStrictEqual(b.opened, ['93.184.216.34:443']);
  assert.deepStrictEqual([b.session.asked, b.session.opened, b.session.refused], [['news.test:443'], ['news.test:443'], []]);
});

test('refused before any connection: local targets, names that lead to them, other ports, unknown names', async (t) => {
  const b = await bench(t, { 'evil.test': ['127.0.0.1'], 'lan.test': ['192.168.1.11'], 'six.test': ['::ffff:10.0.0.1'], 'mixed.test': ['93.184.216.34', '10.0.0.1'], 'news.test': ['93.184.216.34'], localhost: ['127.0.0.1'], none: [] });
  for (const target of ['127.0.0.1:443', '[::1]:443', '[::ffff:127.0.0.1]:443', '192.168.1.11:443', 'localhost:443', 'evil.test:443', 'lan.test:443', 'six.test:443', 'mixed.test:443', 'gone.test:443', 'none:443', 'news.test:22', 'news.test:3001', '2130706433:443', '0177.0.0.1:443', 'nonsense']) assert.strictEqual(await b.ask(target), 403, target);
  assert.deepStrictEqual(b.opened, []);
  assert.strictEqual(b.session.refused.length, 16);
});

test('a name that changes its address between two requests is checked each time', async (t) => {
  const b = await bench(t, { 'rebind.test': (n) => (n === 1 ? ['93.184.216.34'] : ['127.0.0.1']) });
  assert.strictEqual(await b.ask('rebind.test:443'), 'page');
  assert.strictEqual(await b.ask('rebind.test:443'), 403);
  assert.deepStrictEqual(b.opened, ['93.184.216.34:443']);
});

test('only its own runs use the relay, while they last; plain HTTP pages and a stopped relay give nothing', async (t) => {
  const b = await bench(t, { 'news.test': ['93.184.216.34'] });
  assert.strictEqual(await b.ask('news.test:443', { auth: null }), 407);
  assert.strictEqual(await b.ask('news.test:443', { auth: `Basic ${Buffer.from('run:guess').toString('base64')}` }), 407);
  const { port, username, password } = new URL(b.session.url);
  const plain = await new Promise((resolve) => { http.get({ host: '127.0.0.1', port, path: 'http://news.test/', headers: { 'proxy-authorization': `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` } }, (res) => { res.resume(); resolve(res.statusCode); }); });
  assert.strictEqual(plain, 403);
  b.session.close();
  assert.strictEqual(await b.ask('news.test:443'), 407);
  assert.deepStrictEqual(b.opened, []);
  const again = await b.relay.open();
  b.relay.stop();
  assert.strictEqual(await b.ask('news.test:443', { proxy: again.url }), 'ECONNREFUSED');
});
