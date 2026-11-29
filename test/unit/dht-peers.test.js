// What a node does with a member's DHT record (learnPublished in src/peers.js): its addresses are hints,
// tried in turn until the machine at one proves it holds the member's key; an impostor at another gets
// nothing. And a member that can't be reached sets off a DHT lookup (findMore).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import crypto from 'node:crypto'
import { newIdentity } from '../../src/cert.js'
import { exporterOf, PROTO } from '../../src/tls.js'
import { proveAuth } from '../../src/crypto.js'
import { createPeers } from '../../src/peers.js'

/**
 * A TLS server that proves `id`'s key and answers every request 200 {}. Records the paths asked.
 * @param {import('../../src/types.js').Identity} id
 */
async function machine(id) {
  /** @type {string[]} */
  const asked = []
  const s = https.createServer({ key: id.key, cert: id.cert, minVersion: 'TLSv1.3' }, (req, res) => {
    const p = String(req.url)
    if (p === '/v1/auth') {
      const ekm = exporterOf(/** @type {import('node:tls').TLSSocket} */ (req.socket))
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ fp: id.fp, sig: proveAuth(id.key, 'server', ekm), proto: PROTO }))
    }
    asked.push(p)
    req.resume()
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}') })
  })
  await new Promise(r => s.listen(0, '127.0.0.1', () => r(null)))
  const addr = `127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (s.address()).port}`
  return { s, asked, addr, close: () => { s.closeAllConnections(); s.close() } }
}

/** A node (a.test) that knows member b.test, with a peer table of its own. @param {import('../../src/types.js').Identity} bId */
function node(bId) {
  const B = { host: 'b.test', fp: bId.fp, publicKey: crypto.createPublicKey(bId.key) }
  /** @type {Map<string, any>} */
  const rows = new Map()
  const noop = { run: () => ({ changes: 0 }), get: () => undefined, all: () => [] }
  const q = new Proxy({}, {
    get: (_, k) => k === 'upsertPeer'
      ? { run: (/** @type {string} */ h, /** @type {string | null} */ addr, /** @type {number} */ t) => { const r = rows.get(h) ?? { host: h, addr: null }; if (addr) r.addr = addr; r.last_seen = t; rows.set(h, r); return { changes: 1 } } }
      : noop,
  })
  let lookups = 0
  const peers = createPeers(/** @type {any} */ ({
    cfg: { host: 'a.test', port: 7777, routes: {}, peers: [] }, me: newIdentity(),
    roster: { members: new Map([[B.fp, B]]), byHost: new Map([[B.host, B]]), dks: [], tagDks: () => [], digest: () => '', records: [], ids: new Set() },
    q, peerRow: (/** @type {string} */ h) => rows.get(h), allPeers: () => [...rows.values()], now: () => Date.now(), log: () => {},
    isSelf: (/** @type {string} */ h) => h === 'a.test', member: (/** @type {string} */ h) => h === B.host ? B : undefined,
    removedHost: () => false, adoptSelfAlias: () => false, mergeRoster: () => false, kick: () => {},
    findMore: () => { lookups++ },
  }))
  return { peers, rows, lookups: () => lookups }
}

test('a published address is used once the machine there proves the member\'s key; an impostor\'s is not', async () => {
  const bId = newIdentity()
  const impostor = await machine(newIdentity()), real = await machine(bId)
  try {
    const n = node(bId)
    await n.peers.learnPublished('b.test', [impostor.addr, 'not-an-address', real.addr])
    assert.equal(n.rows.get('b.test')?.addr, real.addr, 'routed to the machine that proved the key')
    assert.deepEqual(impostor.asked, [], 'the impostor was sent no request')
    assert.deepEqual(real.asked, ['/v1/hello'])
    // found again, at the address it's already reached at: nothing more is sent
    await n.peers.learnPublished('b.test', [real.addr])
    assert.deepEqual(real.asked, ['/v1/hello'])
  } finally { impostor.close(); real.close() }
})

test('a record for a machine that isn\'t a member, or for ourselves, is ignored', async () => {
  const bId = newIdentity()
  const real = await machine(bId)
  try {
    const n = node(bId)
    await n.peers.learnPublished('c.test', [real.addr])
    await n.peers.learnPublished('a.test', [real.addr])
    assert.deepEqual(real.asked, [])
    assert.equal(n.rows.size, 0)
  } finally { real.close() }
})

test('a member that can\'t be reached sets off a lookup, and its published address is tried', async () => {
  const bId = newIdentity()
  const real = await machine(bId)
  try {
    const n = node(bId)
    // learned while b was reachable elsewhere: kept, not dialled
    n.rows.set('b.test', { host: 'b.test', addr: '127.0.0.1:1', last_seen: Date.now() })
    await n.peers.hello('b.test')                    // fails: nothing at 127.0.0.1:1
    assert.equal(n.lookups(), 1, 'a lookup was asked for')
    await n.peers.learnPublished('b.test', [real.addr])
    assert.equal(n.rows.get('b.test')?.addr, real.addr)
  } finally { real.close() }
})
