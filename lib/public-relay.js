'use strict';

// The only way out for a CLI that reads web pages from this machine: resolves each name itself, refuses anything that is
// not a public address, and connects to the address it checked. Every redirect is a new connection, checked again.
const crypto = require('crypto');
const dns = require('dns');
const http = require('http');
const net = require('net');
const os = require('os');

const WEB_PORTS = [443, 80];
const CONNECT_TIMEOUT_MS = 15000;

const PRIVATE_V4 = new net.BlockList();
for (const [address, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4]]) PRIVATE_V4.addSubnet(address, bits, 'ipv4');
// Public IPv6 is 2000::/3 only, so loopback, local, multicast, NAT64 and every "IPv4 in IPv6" form outside it are refused as a whole.
const GLOBAL_V6 = new net.BlockList();
GLOBAL_V6.addSubnet('2000::', 3, 'ipv6');
const RESERVED_V6 = new net.BlockList();
for (const [address, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) RESERVED_V6.addSubnet(address, bits, 'ipv6');

// Machines of this network also have public IPv6 addresses: their whole subnet is local.
function ownNetworks(interfaces = os.networkInterfaces()) {
  const own = new net.BlockList();
  for (const { address, cidr, family } of Object.values(interfaces).flat()) {
    const v6 = family === 'IPv6' || family === 6;
    own.addSubnet(address.split('%')[0], v6 ? Math.min(64, Number(cidr?.split('/')[1]) || 64) : 32, v6 ? 'ipv6' : 'ipv4');
  }
  return own;
}

function isPublic(address, interfaces) {
  const family = net.isIP(address);
  if (family === 4) return !PRIVATE_V4.check(address, 'ipv4') && !ownNetworks(interfaces).check(address, 'ipv4');
  if (family === 6) return !address.includes('%') && GLOBAL_V6.check(address, 'ipv6') && !RESERVED_V6.check(address, 'ipv6') && !ownNetworks(interfaces).check(address, 'ipv6');
  return false;
}

function splitTarget(target) {
  const match = /^(?:\[([0-9a-f:.]+)\]|([^\s:/@[\]]+)):(\d{1,5})$/i.exec(target || '');
  return match ? { host: (match[1] || match[2]).toLowerCase(), port: Number(match[3]) } : null;
}

function createRelay({ lookup = (host) => dns.promises.lookup(host, { all: true }), connect = net.connect, interfaces, log = () => {} } = {}) {
  const sessions = new Map();
  const sockets = new Set();
  let listening = null;

  // One address that is not public is enough to refuse the name.
  async function check(host, port) {
    if (!WEB_PORTS.includes(port)) throw new Error('not a web port');
    const found = net.isIP(host) ? [{ address: host }] : await lookup(host);
    if (!found.length || !found.every(({ address }) => isPublic(address, interfaces))) throw new Error('not a public address');
    return found[0].address;
  }

  function sessionOf(req) {
    const given = Buffer.from(String(req.headers['proxy-authorization'] || '').replace(/^Basic\s+/i, ''), 'base64').toString();
    return sessions.get(given.split(':')[1]);
  }

  const server = http.createServer((req, res) => {
    // Pages are always read over HTTPS; only the stand-in of a check is reached over plain HTTP.
    const session = sessionOf(req);
    let url;
    try { url = new URL(req.url); } catch {}
    if (!session || !url || url.host !== session.standIn) {
      session?.refused.push(url?.host || 'unknown');
      res.writeHead(403, { Connection: 'close' });
      return res.end();
    }
    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    const onward = http.request(url, { method: req.method, headers }, (reply) => { res.writeHead(reply.statusCode, reply.headers); reply.pipe(res); });
    onward.on('error', () => res.destroy());
    req.pipe(onward);
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.on('connect', async (req, client, head) => {
    client.on('error', () => {});
    const refuse = (status) => client.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    const session = sessionOf(req);
    if (!session) return refuse('407 Proxy Authentication Required');
    const target = splitTarget(req.url);
    const name = target ? `${target.host}:${target.port}` : 'unknown';
    session.asked.push(name);
    let address;
    try {
      if (!target) throw new Error('unreadable target');
      address = name === session.standIn ? target.host : await check(target.host, target.port);
    } catch (err) {
      session.refused.push(name);
      log(`relay refused ${name.replace(/[^\w.:-]/g, '').slice(0, 120)}: ${err.message}`);
      return refuse('403 Forbidden');
    }
    if (client.destroyed) return;
    const upstream = connect({ host: address, port: target.port });
    sockets.add(upstream);
    upstream.setTimeout(CONNECT_TIMEOUT_MS, () => upstream.destroy(new Error('connect timeout')));
    upstream.once('connect', () => {
      upstream.setTimeout(0);
      session.opened.push(name);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', () => (upstream.connecting || !upstream.bytesRead ? refuse('502 Bad Gateway') : client.destroy()));
    upstream.on('close', () => { sockets.delete(upstream); client.destroy(); });
    client.on('close', () => upstream.destroy());
  });

  return {
    // Its own password for each run: what a run asked is known, and nothing else on this machine can use the relay.
    async open({ standIn = null } = {}) {
      listening ||= new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.unref(); resolve(server.address().port); }); });
      const port = await listening;
      const token = crypto.randomBytes(24).toString('hex');
      const session = { standIn, asked: [], opened: [], refused: [] };
      sessions.set(token, session);
      return { url: `http://run:${token}@127.0.0.1:${port}`, asked: session.asked, opened: session.opened, refused: session.refused, close: () => sessions.delete(token) };
    },
    stop() {
      sessions.clear();
      for (const socket of sockets) socket.destroy();
      if (server.listening) server.close();
    },
  };
}

module.exports = { createRelay, isPublic, splitTarget };
