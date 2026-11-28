// Hellos carry the roster's digest, not the roster (docs/scale.md): records cross only when two
// nodes' digests differ, and a node that sends no digest (0.4.x) is sent and answered with the whole
// roster as before. Two real rosters, the real hello on one side and the real answer on the other.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import { newIdentity } from '../../src/cert.js'
import { exporterOf, PROTO } from '../../src/tls.js'
import { proveAuth } from '../../src/crypto.js'
import { createPeers } from '../../src/peers.js'
import { Roster } from '../../src/roster.js'

const noop = { run: () => ({ changes: 0 }), get: () => undefined, all: () => [] }

/** createPeers for `me` on `roster`, with what it needs of a node and nothing else. @param {any} me @param {Roster} roster @param {string} host @param {Record<string, string>} routes @param {() => number} now */
const peersOf = (me, roster, host, routes, now) => createPeers(/** @type {any} */ ({
  cfg: { host, port: 7777, routes, peers: [] }, me, roster,
  q: new Proxy({}, { get: () => noop }), peerRow: () => undefined, allPeers: () => [], now, log: () => {},
  isSelf: (/** @type {string} */ h) => h === host, member: (/** @type {string} */ h) => roster.byHost.get(h),
  removedHost: () => false, adoptSelfAlias: () => false, kick: () => {},
  mergeRoster: (/** @type {unknown} */ r) => Array.isArray(r) && roster.merge(r),
}))

/**
 * Machine b.test answering hellos from a.test with its own roster, as this version does, or (legacy)
 * as 0.4.6 did: whatever came, take the records in and answer with all of its own.
 * @param {any} id @param {Roster} roster @param {{ legacy?: boolean, refuseDigestOnly?: boolean, delayMs?: number }} [o]
 */
async function machineB(id, roster, { legacy = false, refuseDigestOnly = false, delayMs = 0 } = {}) {
  /** @type {any[]} */
  const got = []
  /** @type {any[]} */
  const sent = []
  const peers = peersOf(id, roster, 'b.test', {}, () => Date.now())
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
      /** @type {[number, any]} */
      let out
      if (refuseDigestOnly && !d.records) out = [403, { error: 'not a member of this network' }]
      else if (legacy) { if (Array.isArray(d.records)) roster.merge(d.records); out = [200, { host: 'b.test', peers: [], records: roster.records, version: '0.4.6' }] }
      else { peers.greeted('a.test', d); out = [200, peers.helloReply('a.test', d)] }
      sent.push(out[1])
      setTimeout(() => {
        res.writeHead(out[0], { 'content-type': 'application/json' })
        res.end(JSON.stringify(out[1]))
      }, delayMs)
    })
  })
  await new Promise(r => s.listen(0, '127.0.0.1', () => r(null)))
  return { s, got, sent, port: /** @type {import('node:net').AddressInfo} */ (s.address()).port }
}

/** A founder (a.test) and b.test, each with a copy of a roster of `n` machines, made an hour ago. */
function network(n = 12) {
  const a = newIdentity(), b = newIdentity()
  const real = Date.now
  Date.now = () => real() - 3600_000
  try {
    const ra = Roster.genesis(a, 'a.test')
    ra.add(a, 'b.test', b.cert)
    for (let i = 2; i < n; i++) ra.add(a, `m${i}.test`, newIdentity().cert)
    const rb = new Roster({ net: ra.net, records: ra.records })
    return { a, b, ra, rb }
  } finally { Date.now = real }
}

test('in step, a hello carries the digest and no roster, both ways; a record taken in since goes with it', async () => {
  const { a, b, ra, rb } = network()
  const B = await machineB(b, rb)
  const pa = peersOf(a, ra, 'a.test', { 'b.test': `127.0.0.1:${B.port}` }, () => Date.now())
  try {
    await pa.hello('b.test')
    assert.ok(Array.isArray(B.got[0].records) && B.got[0].records.length === ra.records.length && typeof B.got[0].digest === 'string', 'first: the whole roster, as to any node, with our digest')
    assert.equal(B.sent[0].records, undefined, 'b holds the same: it sends no records back')
    assert.equal(B.sent[0].digest, ra.digest())

    await pa.hello('b.test')
    assert.equal(B.got[1].records, undefined, 'b compares digests: ours alone')
    assert.equal(B.got[1].peers, undefined, 'and no addresses, unchanged since the last')
    assert.equal(B.sent[1].records, undefined)
    assert.ok(JSON.stringify(B.got[1]).length < 120 && JSON.stringify(B.sent[1]).length < 120, JSON.stringify([B.got[1], B.sent[1]]))

    ra.add(a, 'new.test', newIdentity().cert)
    await pa.hello('b.test')
    assert.equal(B.got[2].records.length, 1, 'the one record new since a and b were last in step goes along')
    assert.ok(rb.byHost.has('new.test') && rb.digest() === ra.digest(), 'one exchange spreads it')
    assert.equal(B.sent[2].records, undefined)
    assert.equal(B.got.length, 3)
  } finally { B.s.closeAllConnections(); B.s.close() }
})

test('digests differ: the one greeted sends its roster, and the greeter sends back exactly what it lacked', async () => {
  const { a, b, ra, rb } = network()
  ra.add(a, 'only-a.test', newIdentity().cert)
  rb.add(b, 'only-b.test', newIdentity().cert)
  const B = await machineB(b, rb)
  const routes = { 'b.test': `127.0.0.1:${B.port}` }
  const pa = peersOf(a, ra, 'a.test', routes, () => Date.now())
  try {
    await pa.hello('b.test')                     // first: whole rosters, and each learns the other compares digests
    assert.ok(ra.byHost.has('only-b.test') && rb.byHost.has('only-a.test') && ra.digest() === rb.digest())
    ra.add(a, 'later-a.test', newIdentity().cert)
    rb.add(b, 'later-b.test', newIdentity().cert)
    // a's node restarted since, so it doesn't know what b holds: only that b compares digests
    const pa2 = peersOf(a, ra, 'a.test', routes, () => Date.now())
    pa2.greeted('b.test', { digest: 'x' })
    const n = B.got.length
    await pa2.hello('b.test')
    assert.equal(B.got[n].records, undefined, 'digest only')
    assert.ok(Array.isArray(B.sent[n].records), 'b\'s digest differs: its whole roster')
    assert.deepEqual(B.got[n + 1].records.map((/** @type {any} */ r) => r.host), ['later-a.test'], 'then exactly the one record b lacked')
    assert.ok(ra.byHost.has('later-b.test') && rb.byHost.has('later-a.test') && ra.digest() === rb.digest(), 'in step again')
    assert.equal(B.sent[n + 1].records, undefined)
  } finally { B.s.closeAllConnections(); B.s.close() }
})

test('a 0.4.x node is sent the whole roster every time, and its whole roster is taken in', async () => {
  const { a, b, ra, rb } = network()
  rb.add(b, 'only-b.test', newIdentity().cert)
  const B = await machineB(b, rb, { legacy: true })
  const pa = peersOf(a, ra, 'a.test', { 'b.test': `127.0.0.1:${B.port}` }, () => Date.now() + 3600_000)
  try {
    for (let i = 0; i < 3; i++) await pa.hello('b.test')
    assert.equal(B.got.length, 3, 'one request a round: nothing sent twice')
    for (const d of B.got) assert.ok(d.records.length >= 12 && typeof d.digest === 'string', 'the whole roster each time, as 0.4.x expects (the digest it ignores)')
    assert.equal(B.got[2].records.length, ra.records.length)
    assert.ok(ra.byHost.has('only-b.test') && rb.digest() === ra.digest())
    // and answering one: a hello with no digest gets the whole roster and no digest
    const reply = peersOf(a, ra, 'a.test', {}, () => Date.now()).helloReply('b.test', { records: [], peers: [], version: '0.4.6' })
    assert.equal(reply.records.length, ra.records.length)
    assert.equal(reply.digest, undefined)
    assert.ok(Array.isArray(reply.peers))
  } finally { B.s.closeAllConnections(); B.s.close() }
})

test('a node that went back to 0.4.x, or forgot us, still gets what it lacks', async () => {
  const { a, b, ra, rb } = network()
  let B = await machineB(b, rb)
  const clock = Date.now() + 3600_000
  const routes = { 'b.test': `127.0.0.1:${B.port}` }
  const pa = peersOf(a, ra, 'a.test', routes, () => clock)
  try {
    await pa.hello('b.test')                     // b compares digests
    B.s.closeAllConnections(); B.s.close()
    // now it runs 0.4.x, and has lost a record we hold: it answers a digest-only hello with its whole roster
    const lost = rb.records.length
    B = await machineB(b, new Roster({ net: rb.net, records: rb.records.slice(0, -1) }), { legacy: true })
    routes['b.test'] = `127.0.0.1:${B.port}`
    await pa.hello('b.test')
    assert.equal(B.got[0].records, undefined, 'still thought to compare digests')
    assert.equal(B.got[1].records.length, 1, 'its answer shows what it lacks, and that is sent')
    await pa.hello('b.test')
    assert.equal(B.got[2].records.length, lost, 'and from then on, the whole roster')
    B.s.closeAllConnections(); B.s.close()

    // one that refuses a digest-only hello (it has forgotten us) is sent the records that add us
    B = await machineB(b, rb, { refuseDigestOnly: true })
    routes['b.test'] = `127.0.0.1:${B.port}`
    const pa2 = peersOf(a, ra, 'a.test', routes, () => clock)
    pa2.greeted('b.test', { digest: rb.digest() })   // it said it compares digests
    await pa2.hello('b.test')
    assert.equal(B.got.length, 2)
    assert.equal(B.got[0].records, undefined)
    assert.equal(B.got[1].records.length, ra.records.length, 'refused: the whole roster')
  } finally { B.s.closeAllConnections(); B.s.close() }
})

test('the digest is of the records held, in any order of arrival', () => {
  const { a, ra, rb } = network(6)
  assert.equal(ra.digest(), rb.digest())
  const rc = new Roster({ net: ra.net, records: [...ra.records].reverse() })
  assert.equal(rc.digest(), ra.digest())
  ra.add(a, 'z.test', newIdentity().cert)
  assert.notEqual(ra.digest(), rb.digest())
  rb.merge(ra.records)
  assert.equal(ra.digest(), rb.digest())
})

test('a change made during a round gets a round of its own, shared by the changes made meanwhile', async () => {
  const { a, b, ra, rb } = network()
  const B = await machineB(b, rb, { delayMs: 300 })
  const pa = peersOf(a, ra, 'a.test', { 'b.test': `127.0.0.1:${B.port}` }, () => Date.now())
  const until = async (/** @type {() => boolean} */ f) => { for (let i = 0; i < 100 && !f(); i++) await new Promise(r => setTimeout(r, 20)) }
  try {
    const round = pa.helloAll()
    await until(() => B.got.length === 1)        // b has been greeted, and hasn't answered yet
    const ids = [newIdentity(), newIdentity()]
    for (const [i, id] of ids.entries()) { ra.add(a, `c${i}.test`, id.cert); pa.tellAll() }
    assert.equal(pa.helloAll(), round, 'helloAll would only have joined the round under way')
    await round
    await until(() => B.got.length === 2)
    await new Promise(r => setTimeout(r, 500))
    assert.equal(B.got.length, 2, 'one more round, not one per change')
    assert.deepEqual(B.got[1].records.map((/** @type {any} */ r) => r.host), ['c0.test', 'c1.test'], 'carrying both')
    assert.ok(rb.byHost.has('c0.test') && rb.byHost.has('c1.test'), 'and it told b of both')
  } finally { B.s.closeAllConnections(); B.s.close() }
})
