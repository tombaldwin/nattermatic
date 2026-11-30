// A change made here (an add, a removal, a compaction) is told to every machine in a hello round
// begun after it: not in the round already under way, which has greeted some machines before the
// change. The real hello on a.test's side, and a machine b.test answering as a node does.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import { newIdentity } from '../../src/cert.js'
import { exporterOf, PROTO } from '../../src/tls.js'
import { proveAuth } from '../../src/crypto.js'
import { createPeers } from '../../src/peers.js'
import { Roster } from '../../src/roster.js'

const noop = { run: () => ({ changes: 0 }), get: () => undefined, all: () => [] }

/** createPeers for `me` on `roster`, with what it needs of a node and nothing else. @param {any} me @param {Roster} roster @param {string} host @param {Record<string, string>} routes */
const peersOf = (me, roster, host, routes) => createPeers(/** @type {any} */ ({
  cfg: { host, port: 7777, routes, peers: [] }, me, roster,
  q: new Proxy({}, { get: () => noop }), peerRow: () => undefined, allPeers: () => [], now: () => Date.now(), log: () => {},
  isSelf: (/** @type {string} */ h) => h === host, member: (/** @type {string} */ h) => roster.byHost.get(h),
  removedHost: () => false, adoptSelfAlias: () => false, kick: () => {},
  mergeRoster: (/** @type {unknown} */ r) => Array.isArray(r) && roster.merge(r),
}))

/**
 * Machine b.test: takes in the records a hello brings and answers with its own, `delayMs` later.
 * @param {any} id @param {Roster} roster @param {number} delayMs
 */
async function machineB(id, roster, delayMs) {
  /** @type {any[]} */
  const got = []
  const s = https.createServer({ key: id.key, cert: id.cert, minVersion: 'TLSv1.3' }, (req, res) => {
    if (req.url === '/v1/auth') {
      const ekm = exporterOf(/** @type {import('node:tls').TLSSocket} */ (req.socket))
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ fp: id.fp, sig: proveAuth(id.key, 'server', ekm), proto: PROTO }))
    }
    let text = ''
    req.on('data', c => { text += c })
    req.on('end', () => {
      const d = JSON.parse(text)
      got.push(d)
      if (Array.isArray(d.records)) roster.merge(d.records)
      const out = { host: 'b.test', peers: [], records: roster.records }
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(out))
      }, delayMs)
    })
  })
  await new Promise(r => s.listen(0, '127.0.0.1', () => r(null)))
  return { s, got, port: /** @type {import('node:net').AddressInfo} */ (s.address()).port }
}

test('a change made during a round gets a round of its own, shared by the changes made meanwhile', async () => {
  const a = newIdentity(), b = newIdentity()
  const ra = Roster.genesis(a, 'a.test')
  ra.add(a, 'b.test', b.cert)
  const rb = new Roster({ net: ra.net, records: ra.records })
  const B = await machineB(b, rb, 300)
  const pa = peersOf(a, ra, 'a.test', { 'b.test': `127.0.0.1:${B.port}`, 'c0.test': '127.0.0.1:1', 'c1.test': '127.0.0.1:1' })
  const until = async (/** @type {() => boolean} */ f) => { for (let i = 0; i < 100 && !f(); i++) await new Promise(r => setTimeout(r, 20)) }
  const hosts = (/** @type {any} */ d) => d.records.map((/** @type {any} */ r) => r.host)
  try {
    const round = pa.helloAll()
    await until(() => B.got.length === 1)        // b has been greeted, and hasn't answered yet
    for (const i of [0, 1]) { ra.add(a, `c${i}.test`, newIdentity().cert); pa.tellAll() }
    assert.equal(pa.helloAll(), round, 'helloAll would only have joined the round under way')
    await round
    assert.ok(!hosts(B.got[0]).includes('c0.test'), 'b was greeted before the changes')
    await until(() => B.got.length === 2)
    await new Promise(r => setTimeout(r, 500))
    assert.equal(B.got.length, 2, 'one more round, not one per change')
    assert.ok(hosts(B.got[1]).includes('c0.test') && hosts(B.got[1]).includes('c1.test'), 'carrying both')
    assert.ok(rb.byHost.has('c0.test') && rb.byHost.has('c1.test'), 'and it told b of both')
  } finally { B.s.closeAllConnections(); B.s.close() }
})
