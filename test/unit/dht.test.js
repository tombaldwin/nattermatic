// Finding members on HyperDHT (src/dht.js): topics and keys, the record and its binding to the machine
// key, what a reader refuses, and announce/lookup between nodes on a local HyperDHT testnet (no
// internet: nothing here touches the public DHT).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import createTestnet from 'hyperdht/testnet.js'
import { newIdentity } from '../../src/cert.js'
import { Roster } from '../../src/roster.js'
import { epochOf, epochsAt, topicFor, keySeed, recordAddr, sealRecord, openRecord, publishAddrs, startDht, EPOCH_MS } from '../../src/dht.js'
import { sleep } from '../../src/config.js'
import { signDhtRecord, verifyDhtRecord } from '../../src/crypto.js'

const NET_A = newIdentity(), B = newIdentity(), C = newIdentity(), D = newIdentity(), STRANGER = newIdentity()
/** A network of a (founder), b and c. */
function network() {
  const roster = Roster.genesis(NET_A, 'a.test')
  roster.add(NET_A, 'b.test', B.cert)
  roster.add(NET_A, 'c.test', C.cert)
  return roster
}
const PUB = crypto.randomBytes(32).toString('hex')

/** A record b writes, and the arguments to open it with. @param {Roster} roster @param {Partial<Parameters<typeof sealRecord>[0]>} [over] */
function written(roster, over = {}) {
  const t = Date.now(), epoch = epochOf(t)
  const o = { dk: roster.dk, epoch, net: roster.net, me: B, pub: PUB, addrs: ['192.168.1.20:7777', '[fd00::1]:7777'], at: t, ...over }
  const buf = sealRecord(o)
  return { buf, open: { dk: roster.dk, epoch, net: roster.net, pub: PUB, buf, member: (/** @type {string} */ fp) => roster.members.get(fp), self: NET_A.fp, now: t } }
}

test('topics and keys: one per network key and epoch; each machine its own key per topic', () => {
  const dk = crypto.randomBytes(32).toString('base64'), dk2 = crypto.randomBytes(32).toString('base64')
  assert.deepEqual(topicFor(dk, 5), topicFor(dk, 5))
  assert.equal(topicFor(dk, 5).length, 32)
  assert.notDeepEqual(topicFor(dk, 5), topicFor(dk, 6))
  assert.notDeepEqual(topicFor(dk, 5), topicFor(dk2, 5))
  const s1 = crypto.randomBytes(32), s2 = crypto.randomBytes(32)
  assert.notDeepEqual(keySeed(s1, topicFor(dk, 5)), keySeed(s1, topicFor(dk, 6)), 'a new key each epoch')
  assert.notDeepEqual(keySeed(s1, topicFor(dk, 5)), keySeed(s2, topicFor(dk, 5)), 'a key of its own per machine')
  // the neighbouring epoch near an edge, only the current one mid-epoch
  const e = 1000
  assert.deepEqual(epochsAt(e * EPOCH_MS + EPOCH_MS / 2), [e])
  assert.deepEqual(epochsAt(e * EPOCH_MS + 1000), [e, e - 1])
  assert.deepEqual(epochsAt((e + 1) * EPOCH_MS - 1000), [e, e + 1])
})

test('a record carries IP addresses only, never a name', () => {
  for (const a of ['10.0.0.1:7777', '[fd00::1]:7777', '[::1]:1']) assert.ok(recordAddr(a), a)
  for (const a of ['desk.local:7777', 'evil.example:443', '10.0.0.256:7777', '10.0.0.1:0', '10.0.0.1:70000', '10.0.0.1', '[1234]:7', 7777, null]) assert.ok(!recordAddr(a), String(a))
  const cfg = /** @type {any} */ ({ port: 7777, dhtAddrs: ['127.0.0.1:21000', 'name.local:1'] })
  assert.deepEqual(publishAddrs(cfg, '203.0.113.9'), ['127.0.0.1:21000'], 'a configured list replaces what is found, names dropped')
  const found = publishAddrs(/** @type {any} */ ({ port: 7777 }), '203.0.113.9')
  assert.equal(found[0], '203.0.113.9:7777', 'the public address first')
  assert.ok(found.length <= 4 && found.every(recordAddr) && !found.some(a => a.startsWith('127.')))
})

test('a member reads another member\'s record: who it is and where', () => {
  const roster = network()
  const { open } = written(roster)
  const r = openRecord(open)
  assert.ok(r)
  assert.equal(r.host, 'b.test')
  assert.equal(r.fp, B.fp)
  assert.deepEqual(r.addrs, ['192.168.1.20:7777', '[fd00::1]:7777'])
  assert.ok(open.buf.length < 1000, 'fits what a DHT node stores')
  assert.ok(!open.buf.toString('latin1').includes('b.test') && !open.buf.toString('latin1').includes('192.168'), 'nothing readable without the key')
})

test('a reader refuses what is not a current member\'s record, as written', () => {
  const roster = network()
  const { open } = written(roster)
  const other = crypto.randomBytes(32).toString('base64')
  assert.equal(openRecord({ ...open, dk: other }), null, 'another network\'s key')
  assert.equal(openRecord({ ...open, epoch: open.epoch + 1 }), null, 'another epoch')
  assert.equal(openRecord({ ...open, pub: crypto.randomBytes(32).toString('hex') }), null, 'found under another DHT key: the binding fails')
  assert.equal(openRecord({ ...open, net: STRANGER.fp }), null, 'another network id')
  assert.equal(openRecord({ ...open, self: B.fp }), null, 'our own')
  const flipped = Buffer.from(open.buf); flipped[20] ^= 1
  assert.equal(openRecord({ ...open, buf: flipped }), null, 'altered')
  assert.equal(openRecord({ ...open, buf: open.buf.subarray(0, 40) }), null, 'cut short')
  assert.equal(openRecord({ ...open, buf: Buffer.alloc(2000) }), null, 'too big')
  // a stranger who holds the discovery key (a removed machine, say) can seal, but can't sign as a member
  const forged = written(roster, { me: STRANGER })
  assert.equal(openRecord(forged.open), null, 'signed by a key that is not a member')
  // a member's record claiming to be another member: signed by c, says it's b
  const t = Date.now()
  const asB = sealRecord({ dk: roster.dk, epoch: epochOf(t), net: roster.net, me: { ...C, fp: B.fp }, pub: PUB, addrs: ['10.0.0.1:1'], at: t })
  assert.equal(openRecord({ ...open, buf: asB }), null, 'signed by c in b\'s name')
  assert.equal(openRecord(written(roster, { at: Date.now() - 3 * EPOCH_MS }).open), null, 'stale')
  assert.equal(openRecord(written(roster, { at: Date.now() + 2 * EPOCH_MS }).open), null, 'from a clock far ahead')
})

test('a record names the relay its machine runs, bound by the signature', () => {
  const roster = network()
  const relay = crypto.randomBytes(32).toString('hex')
  const { open } = written(roster, { relay })
  assert.equal(openRecord(open)?.relay, relay)
  assert.equal(openRecord(open)?.pub, PUB)
  assert.equal(openRecord(written(roster).open)?.relay, '', 'none')
  assert.throws(() => written(roster, { relay: 'not-a-key' }), /bad relay key/)
  // the relay is signed: another relay under the same signature (re-sealed by someone holding the discovery key) fails
  const r = { net: roster.net, epoch: 1, pub: PUB, addrs: ['10.0.0.2:7777'], at: 5, relay }
  const sig = signDhtRecord(B.key, r)
  const pubKey = /** @type {any} */ (roster.members.get(B.fp)).publicKey
  assert.ok(verifyDhtRecord(pubKey, r, sig))
  assert.ok(!verifyDhtRecord(pubKey, { ...r, relay: crypto.randomBytes(32).toString('hex') }, sig))
  assert.ok(!verifyDhtRecord(pubKey, { ...r, relay: '' }, sig))
})

test('after a removal: the removed machine\'s record is refused, and one under the new key can\'t be read with the old', () => {
  const roster = network()
  const old = roster.dk
  const before = written(roster)
  roster.remove(NET_A, B.fp)
  assert.notEqual(roster.dk, old)
  assert.ok(roster.gateDks().includes(old), 'the old key is still in grace for gates')
  assert.equal(openRecord(before.open), null, 'b is no longer a member')
  const t = Date.now()
  const cRec = sealRecord({ dk: roster.dk, epoch: epochOf(t), net: roster.net, me: C, pub: PUB, addrs: ['10.0.0.3:7777'], at: t })
  const args = { dk: roster.dk, epoch: epochOf(t), net: roster.net, pub: PUB, buf: cRec, member: (/** @type {string} */ fp) => roster.members.get(fp), self: NET_A.fp, now: t }
  assert.ok(openRecord(args), 'members read it')
  assert.equal(openRecord({ ...args, dk: old }), null, 'b, holding the old key, can\'t')
  assert.notDeepEqual(topicFor(roster.dk, epochOf(t)), topicFor(old, epochOf(t)), 'nor find it: another topic')
})

/** @param {string} dir @param {Roster} roster @param {import('../../src/types.js').Identity} id @param {string[]} bootstrap @param {string[]} addrs */
function cfgOf(dir, roster, id, bootstrap, addrs) {
  return /** @type {any} */ ({ dir, identity: id, net: roster.net, port: 1, dhtBootstrap: bootstrap, dhtAddrs: addrs })
}
/** Wait until `f` is true, or fail. @param {() => boolean} f @param {string} what */
async function until(f, what, ms = 20_000) {
  const end = Date.now() + ms
  while (!f()) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await sleep(100) }
}

test('on a local testnet: members find each other\'s addresses; after a removal the removed machine finds no member that heard of it, and a member that missed it is still found', { timeout: 90_000 }, async () => {
  const tn = await createTestnet(5)
  const bootstrap = tn.bootstrap.map((/** @type {{ host: string, port: number }} */ b) => `${b.host}:${b.port}`)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'natter-dht-'))
  // each machine has its own copy of the roster, as it would
  const ra = network()
  ra.add(NET_A, 'd.test', D.cert)
  const rb = new Roster({ net: ra.net, records: ra.records }), rc = new Roster({ net: ra.net, records: ra.records }), rd = new Roster({ net: ra.net, records: ra.records })
  /** @type {Record<string, { fp: string, host: string, addrs: string[] }[]>} */
  const seen = { a: [], b: [], c: [], d: [] }
  /** @type {any[]} */
  const nodes = []
  try {
    for (const [k, id, r, addr] of /** @type {const} */ ([['a', NET_A, ra, '127.0.0.1:21001'], ['b', B, rb, '127.0.0.1:21002'], ['c', C, rc, '127.0.0.1:21003'], ['d', D, rd, '127.0.0.1:21004']])) {
      fs.mkdirSync(path.join(root, k))
      const d = await startDht({ cfg: cfgOf(path.join(root, k), r, id, bootstrap, [addr]), roster: r, log: () => {}, onPeer: p => seen[k].push(p) })
      assert.ok(d)
      nodes.push(d)
    }
    const [a, b, c, d] = [...nodes]
    await until(() => nodes.every(d => d.announced()), 'all announced')
    assert.ok(fs.statSync(path.join(root, 'a', 'dht.seed')).mode & 0o600 && !(fs.statSync(path.join(root, 'a', 'dht.seed')).mode & 0o077), 'the seed is private')
    for (const d of nodes) await d.lookup()
    await until(() => seen.a.some(p => p.host === 'b.test') && seen.a.some(p => p.host === 'c.test'), 'a finds b and c')
    assert.deepEqual(seen.a.find(p => p.host === 'b.test')?.addrs, ['127.0.0.1:21002'])
    assert.ok(seen.b.some(p => p.host === 'a.test') && seen.c.some(p => p.host === 'b.test'))
    assert.ok(![...seen.a, ...seen.b, ...seen.c].some(p => (seen.a.includes(p) && p.host === 'a.test') || (seen.b.includes(p) && p.host === 'b.test')), 'never ourselves')

    // lookups that find nothing new back off; one that finds a change is asked for at the shortest gap again
    const g0 = a.lookupGap()
    await a.lookup(); await a.lookup()
    assert.ok(a.lookupGap() > g0, 'backed off')
    await c.stop(); nodes.splice(nodes.indexOf(c), 1)
    // c unannounced as it stopped: a's next lookup finds less, a change
    await a.lookup()
    assert.equal(a.lookupGap(), 60_000)
    nodes.push(await startDht({ cfg: cfgOf(path.join(root, 'c'), rc, C, bootstrap, ['127.0.0.1:21003']), roster: rc, log: () => {}, onPeer: p => seen.c.push(p) }))
    const c2 = nodes[nodes.length - 1]
    await until(() => !!c2.announced(), 'c back')

    // a removes b; c hears of it, d (asleep, say) doesn't. Both re-announce under the new key (and retire the old record)
    const rec = ra.remove(NET_A, B.fp)
    rc.merge([rec])
    const oldEpochPub = a.announced().pub
    await a.announce(); await c2.announce()
    assert.notEqual(a.announced().pub, oldEpochPub, 'a new DHT key with the new topic')
    // b, still on the old key (it isn't told), looks: nothing of a's or c's that it can use
    seen.b.length = 0
    await b.lookup()
    assert.deepEqual(seen.b.filter(p => p.host !== 'b.test' && p.host !== 'd.test'), [], 'the removed machine finds no member that heard of the removal')
    // (d hasn't, and still announces under the old key: until a member reaches it, the removed machine
    // can find it, as it could hear its LAN beacons)
    // a and c still find each other, and a no longer takes b's record
    seen.a.length = 0; seen.c.length = 0
    await a.lookup(); await c2.lookup()
    assert.ok(seen.a.some(p => p.host === 'c.test') && seen.c.some(p => p.host === 'a.test'))
    assert.ok(!seen.a.some(p => p.host === 'b.test'))
    // d, which missed the removal, still announces under the old key: a finds it there (to greet it and
    // bring it up to date), though nothing of a's is published under that key
    assert.ok(seen.a.some(p => p.host === 'd.test'), 'a member that missed the removal is found under the old key')
    seen.d.length = 0
    await d.lookup()
    assert.ok(!seen.d.some(p => p.host === 'a.test' || p.host === 'c.test'), 'nothing of a\'s or c\'s under the old key')
  } finally {
    for (const d of nodes) await d.stop()
    await tn.destroy()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('on a local testnet: a removal while an announce is under way is announced at once after it; with no IP address to publish, the record still goes', { timeout: 90_000 }, async () => {
  const tn = await createTestnet(3)
  const bootstrap = tn.bootstrap.map((/** @type {{ host: string, port: number }} */ b) => `${b.host}:${b.port}`)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'natter-dht-again-'))
  const ra = network()
  /** @type {string[]} */
  const logs = []
  let a = null
  try {
    a = await startDht({ cfg: cfgOf(root, ra, NET_A, bootstrap, ['desk.local:7777']), roster: ra, log: (/** @type {unknown[]} */ ...x) => logs.push(x.join(' ')), onPeer: () => {} })
    assert.ok(a)
    await until(() => !!a?.announced(), 'announced with no address of its own')
    assert.deepEqual(a.announced()?.addrs, [''], 'none published (a name is never put in a record)')
    assert.ok(logs.some(l => /no IP address to publish/.test(l)))
    const before = a.announced()?.pub
    const first = a.announce()                    // under way, with the key as it is
    ra.remove(NET_A, B.fp)                        // a removal meanwhile
    await a.announce()                            // what node.js calls on a removal: waits for the one under way, then again
    await first
    assert.notEqual(a.announced()?.pub, before, 'under the new key, without waiting for the next check')
  } finally {
    await a?.stop()
    await tn.destroy()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a dhtBootstrap with nothing HyperDHT can use keeps the DHT off rather than joining the public one', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'natter-dht-boot-'))
  /** @type {string[]} */
  const logs = []
  try {
    const d = await startDht({ cfg: { ...cfgOf(root, network(), NET_A, [], []), dhtBootstrapGiven: true }, roster: network(), log: (/** @type {unknown[]} */ ...x) => logs.push(x.join(' ')), onPeer: () => {} })
    assert.equal(d, null)
    assert.ok(logs.some(l => /stays off/.test(l)))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
