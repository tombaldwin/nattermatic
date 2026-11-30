// Stage 1b (src/dht.js, src/peers.js): a member whose addresses don't answer is reached through a
// HyperDHT connection, with today's TLS and identity proofs running inside it; once reached that way it's
// tried that way first. And the blind relay a member runs pairs two ends the way HyperDHT's own client
// asks it to. All on a local HyperDHT testnet: nothing touches the public DHT.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import https from 'node:https'
import crypto from 'node:crypto'
import createTestnet from 'hyperdht/testnet.js'
import BlindRelay from 'blind-relay'
import { newIdentity } from '../../src/cert.js'
import { Roster } from '../../src/roster.js'
import { exporterOf, PROTO, authedRequest, closeIdle } from '../../src/tls.js'
import { proveAuth } from '../../src/crypto.js'
import { createPeers } from '../../src/peers.js'
import { startDht, toNodeStream } from '../../src/dht.js'
import { EventEmitter } from 'node:events'
import { sleep } from '../../src/config.js'

const A = newIdentity(), B = newIdentity()
const roster = Roster.genesis(A, 'a.test')
roster.add(A, 'b.test', B.cert)

/** A TLS server that proves B's key and answers 200 {}, fed only connections from the DHT; records the paths and remote addresses. */
function bServer() {
  /** @type {{ path: string, remote: string | undefined }[]} */
  const asked = []
  const s = https.createServer({ key: B.key, cert: B.cert, minVersion: 'TLSv1.3' }, (req, res) => {
    const p = String(req.url)
    if (p === '/v1/auth') {
      const ekm = exporterOf(/** @type {import('node:tls').TLSSocket} */ (req.socket))
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ fp: B.fp, sig: proveAuth(B.key, 'server', ekm), proto: PROTO }))
    }
    asked.push({ path: p, remote: req.socket.remoteAddress })
    req.resume()
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}') })
  })
  /** @type {import('node:net').Socket[]} */
  const conns = []
  s.on('secureConnection', c => conns.push(c))
  return { s, asked, conns }
}

/** @param {string} root @param {string} name @param {import('../../src/types.js').Identity} id @param {string[]} bootstrap @param {object} [extra] */
const cfgOf = (root, name, id, bootstrap, extra = {}) => {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  return /** @type {any} */ ({ dir, identity: id, net: roster.net, port: 1, dhtBootstrap: bootstrap, dhtAddrs: ['127.0.0.1:1'], dhtRelays: [], ...extra })
}

test('a member no address reaches is reached through the DHT, and tried that way first after', { timeout: 90_000 }, async () => {
  const tn = await createTestnet(4)
  const bootstrap = tn.bootstrap.map((/** @type {any} */ b) => `${b.host}:${b.port}`)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'natter-dht-connect-'))
  const b = bServer()
  /** @type {any[]} */
  const found = []
  const dhtB = await startDht({ cfg: cfgOf(root, 'b', B, bootstrap), roster, log: () => {}, onPeer: () => {}, serve: conn => b.s.emit('connection', conn) })
  const dhtA = await startDht({ cfg: cfgOf(root, 'a', A, bootstrap), roster, log: () => {}, onPeer: p => found.push(p) })
  try {
    assert.ok(dhtA && dhtB)
    const until = Date.now() + 20_000
    while (!dhtB.announced() && Date.now() < until) await sleep(100)
    await dhtA.lookup()
    const rec = found.find(p => p.host === 'b.test')
    assert.ok(rec, 'a found b\'s record')
    assert.equal(rec.pub, dhtB.announced()?.pub)

    // a's peers: b's only address (127.0.0.1:1) refuses
    /** @type {Map<string, any>} */
    const rows = new Map()
    /** @type {string[]} */
    const logs = []
    const Bm = /** @type {any} */ (roster.members.get(B.fp))
    const noop = { run: () => ({ changes: 0 }), get: () => undefined, all: () => [] }
    let dials = 0
    const peers = createPeers(/** @type {any} */ ({
      cfg: { host: 'a.test', port: 7777, routes: {}, peers: [] }, me: A, roster,
      q: new Proxy({}, { get: (_, k) => k === 'upsertPeer' ? { run: (/** @type {string} */ h, /** @type {string|null} */ addr) => { const r = rows.get(h) ?? { host: h, addr: null }; if (addr) r.addr = addr; rows.set(h, r); return { changes: 1 } } } : noop }),
      peerRow: (/** @type {string} */ h) => rows.get(h), allPeers: () => [...rows.values()], now: () => Date.now(),
      log: (/** @type {unknown[]} */ ...x) => logs.push(x.join(' ')),
      isSelf: (/** @type {string} */ h) => h === 'a.test', member: (/** @type {string} */ h) => h === 'b.test' ? Bm : undefined,
      removedHost: () => false, adoptSelfAlias: () => false, mergeRoster: () => false, kick: () => {},
      dial: (/** @type {string} */ pub) => { dials++; return dhtA.dial(pub) },
    }))
    await peers.learnPublished('b.test', rec.addrs, rec.pub)
    assert.deepEqual(b.asked.map(x => x.path), ['/v1/hello'], 'greeted through the DHT')
    assert.equal(b.asked[0].remote, undefined, 'a DHT connection has no remote address: never taken for a loopback (local) client')
    assert.ok(logs.some(l => /b\.test reached through the DHT/.test(l)))
    // now a request goes through the DHT at once, not after the dead address fails
    const t = Date.now()
    await peers.call('b.test', 'GET', '/v1/sessions')
    assert.deepEqual(b.asked.map(x => x.path), ['/v1/hello', '/v1/sessions'])
    assert.ok(Date.now() - t < 10_000)
    assert.equal(dials, 1, 'the connection the hello made is kept, and the next request goes on it')
    // b closes it (idle too long, say): the next request finds it closed and dials again
    for (const c of b.conns) c.destroy()
    await sleep(200)
    await peers.call('b.test', 'GET', '/v1/sessions')
    assert.equal(dials, 2)
    assert.equal(b.asked.length, 3)
    const st = dhtA.dhtStats()
    assert.ok(st.punches && st.relaying, 'HyperDHT\'s counters are shown')
    assert.equal(typeof st.nat.firewalled, 'boolean', 'and how HyperDHT sees its NAT')
  } finally {
    closeIdle()
    await dhtA?.stop(); await dhtB?.stop()
    await tn.destroy()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a kept connection is used only for a machine still accepted, and one that went quiet is replaced', { timeout: 30_000 }, async () => {
  const b = bServer(), conns = b.conns
  await new Promise(r => b.s.listen(0, '127.0.0.1', () => r(undefined)))
  const addr = `127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (b.s.address()).port}`
  const o = { addr, path: '/v1/sessions', identity: A, accept: new Map([[B.fp, /** @type {any} */ (roster.members.get(B.fp)).publicKey]]), dks: roster.tagDks(), reuse: 'b', timeout: 3000 }
  try {
    assert.equal((await authedRequest(o)).reused, false)
    assert.equal((await authedRequest(o)).reused, true)
    assert.equal(conns.length, 1)
    // no longer accepted (removed, say): the kept connection isn't used, and a new one finds a key we don't take
    await assert.rejects(authedRequest({ ...o, accept: new Map() }))
    assert.equal(conns.length, 2)
    // a kept connection that goes quiet (its packets lost, as when a laptop moves): replaced after a short wait
    await authedRequest(o)
    const kept = conns.length
    conns[kept - 1].pause()
    conns[kept - 1].removeAllListeners('data')
    const t = Date.now()
    const r = await authedRequest(o)
    assert.equal(r.reused, false)
    assert.ok(Date.now() - t < 3000, 'sooner than the request\'s own timeout')
    assert.equal(conns.length, kept + 1)
  } finally {
    closeIdle()
    b.s.closeAllConnections()
    await new Promise(r => b.s.close(r))
  }
})

test('a request that mustn\'t be sent twice (a lease request) isn\'t, when a kept connection goes quiet after it was written', { timeout: 30_000 }, async () => {
  const b = bServer(), conns = b.conns
  await new Promise(r => b.s.listen(0, '127.0.0.1', () => r(undefined)))
  const addr = `127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (b.s.address()).port}`
  const o = { addr, path: '/v1/lease', method: /** @type {const} */ ('POST'), body: '{}', identity: A, accept: new Map([[B.fp, /** @type {any} */ (roster.members.get(B.fp)).publicKey]]), dks: roster.tagDks(), reuse: 'b1', timeout: 2500, once: true }
  try {
    await authedRequest(o)
    const kept = conns.length
    conns[kept - 1].pause()
    conns[kept - 1].removeAllListeners('data')
    const asked = b.asked.length
    await assert.rejects(authedRequest(o), 'it fails, once its own timeout is up')
    assert.equal(conns.length, kept, 'and isn\'t sent again on a new connection')
    assert.equal(b.asked.length, asked)
    // a kept connection found closed before anything was written: sent on a new one, as ever
    await authedRequest(o)
    conns[conns.length - 1].destroy()
    await sleep(50)
    assert.equal((await authedRequest(o)).reused, false)
  } finally {
    closeIdle()
    b.s.closeAllConnections()
    await new Promise(r => b.s.close(r))
  }
})

test('the relay a member runs is named in its record, and pairs two ends as HyperDHT asks it to', { timeout: 90_000 }, async () => {
  const tn = await createTestnet(4)
  const bootstrap = tn.bootstrap.map((/** @type {any} */ b) => `${b.host}:${b.port}`)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'natter-dht-relay-'))
  /** @type {any[]} */
  const found = []
  const dhtA = await startDht({ cfg: cfgOf(root, 'a', A, bootstrap, { dhtRelayServe: true }), roster, log: () => {}, onPeer: () => {} })
  const dhtB = await startDht({ cfg: cfgOf(root, 'b', B, bootstrap), roster, log: () => {}, onPeer: p => found.push(p) })
  const x = tn.createNode(), y = tn.createNode()
  try {
    assert.ok(dhtA && dhtB)
    const relayKey = dhtA.dhtStats().relay?.key
    assert.match(String(relayKey), /^[0-9a-f]{64}$/)
    const until = Date.now() + 20_000
    while (!dhtA.announced() && Date.now() < until) await sleep(100)
    await dhtB.lookup()
    assert.equal(found.find(p => p.host === 'a.test')?.relay, relayKey, 'b learns a\'s relay from its record')
    // two ends pair through it with a shared token, as HyperDHT's connect and server do (lib/connect.js, lib/server.js)
    const token = BlindRelay.token()
    /** @param {any} node @param {boolean} initiator */
    const pairOn = (node, initiator) => new Promise((resolve, reject) => {
      const sock = node.connect(Buffer.from(String(relayKey), 'hex'))
      const client = BlindRelay.Client.from(sock, { id: sock.publicKey })
      client.pair(initiator, token, node.createRawStream({ framed: true })).on('data', resolve).on('error', reject)
    })
    await Promise.all([pairOn(x, true), pairOn(y, false)])
    assert.equal(dhtA.dhtStats().relay?.matched, 1)
  } finally {
    await x.destroy(); await y.destroy()
    await dhtA?.stop(); await dhtB?.stop()
    await tn.destroy()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a connection through the DHT that carries nothing either way is closed after a while; one in use is not', async () => {
  const fake = () => Object.assign(new EventEmitter(), { destroyed: false, write: () => true, end() {}, resume() {}, pause() {}, destroy() { this.destroyed = true; this.emit('close') } })
  const quiet = fake(), busy = fake()
  const q = toNodeStream(quiet, 150), b = toNodeStream(busy, 150)
  q.on('error', () => {}); b.on('error', () => {}); b.resume()
  const beat = setInterval(() => busy.emit('data', Buffer.from('x')), 40)
  await sleep(400)
  clearInterval(beat)
  assert.ok(quiet.destroyed && q.destroyed, 'silent: closed')
  assert.ok(!busy.destroyed, 'in use: kept')
  b.destroy()
})
