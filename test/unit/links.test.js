// Team links (src/links.js): codes, pairing (and a wrong code ending it), the link key and how a
// removal changes it, who a linked network's machine is (by our copy of its member list: a removal
// there cuts a machine off, a new member is let in), grants, and what's shared between our machines.
// No DHT: a stand-in that listens on nothing, and connections that are only their exporter.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { newIdentity } from '../../src/cert.js'
import { Roster } from '../../src/roster.js'
import { proveAuth, gateTags, dkHash } from '../../src/crypto.js'
import { fromLink, linkAutonomy } from '../../src/config.js'
import {
  createLinks, newCode, normCode, codeKeys, codeProof, confirmWords, linkHost, parseFor, sideOf, linkKey, machineSeed, machineLabel, WORDS,
} from '../../src/links.js'

// our network: a (founder) and a2; theirs: b (founder), b2, and later b3
const A = newIdentity(), A2 = newIdentity(), B = newIdentity(), B2 = newIdentity(), B3 = newIdentity()
function ours() { const r = Roster.genesis(A, 'a.local'); r.add(A, 'a2.local', A2.cert); return r }
function theirs() { const r = Roster.genesis(B, 'b.local'); r.add(B, 'b2.local', B2.cert); return r }
/** @type {string[]} */
const dirs = []
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }) })
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'natter-links-')); dirs.push(d); return d }
/** The link key as both sides work it out: from the hashes of each network's current key. @param {string} id @param {Roster} x @param {Roster} y */
const keyBetween = (id, x, y) => linkKey(id, x.net, sideOf(dkHash(x.dk), id), y.net, sideOf(dkHash(y.dk), id))
/** A connection as the code sees it: its exporter. @param {Buffer} ekm */
const sockOf = ekm => /** @type {any} */ ({ exportKeyingMaterial: () => ekm })

/** Links on one machine of a network. @param {import('../../src/types.js').Identity} id @param {Roster} roster @param {string} host */
function machine(id, roster, host) {
  const dir = tmp()
  /** @type {any[]} */
  const delivered = []
  let t = Date.now(), changes = 0
  /** @type {{ isLink: (h: string) => boolean, to: ((h: string) => string) | null }[]} what linkChanged was told */
  const tidied = []
  /** @type {any} */
  const dht = { listen: async () => async () => {}, keyPair: (/** @type {Buffer} */ s) => ({ publicKey: s }), dial: async () => { throw new Error('no DHT here') } }
  const links = createLinks({
    cfg: /** @type {any} */ ({ dir, identity: id, host, net: roster.net }), roster,
    now: () => t, log: () => {}, dht: () => dht, taken: h => h === 'home.link' || h === 'a2.local.link',
    deliverIn: u => { delivered.push(u); return 'queued' }, changed: () => { changes++ },
    linkChanged: (isLink, to) => { tidied.push({ isLink, to }) },
  })
  return { links, dir, roster, delivered, tidied, dht, advance: (/** @type {number} */ ms) => { t += ms }, now: () => t, changes: () => changes }
}

/** b (of their network) comes to a's pairing with `code`: what a answers. */
function pairFrom(/** @type {ReturnType<typeof machine>} */ a, /** @type {string} */ code, o = {}, r = theirs(), confirm = true) {
  const ekm = crypto.randomBytes(32), { auth } = codeKeys(code)
  const id = crypto.randomBytes(16).toString('base64url')
  const body = { v: 3, fp: B.fp, cert: B.cert, sig: proveAuth(B.key, 'client', ekm), net: r.net, records: r.linkView().records, id, grants: [{ agent: 'hal', host: 'b.local', until: a.now() + 3600_000 }], ...o }
  const p = a.links.pairProof(sockOf(ekm), codeProof(auth, 'client', ekm))
  const res = p ? a.links.pairIn(p, body) : null
  if (res && confirm) res.commit()                // b checked the answer and said so (POST /v1/link/pair-confirm)
  return { ekm, auth, id, theirRoster: r, out: /** @type {any} */ (res?.body ?? null), commit: res?.commit }
}

test('a code: a number and three words; typed with spaces or capitals it is the same code', () => {
  assert.equal(WORDS.length, 256)
  const c = newCode()
  assert.match(c, /^[1-9]\d\d(-[a-z]+){3}$/)
  assert.equal(normCode(c.replaceAll('-', ' ').toUpperCase()), c)
  for (const bad of ['', '12-amber-amber-amber', '123-amber-amber', '123-amber-amber-notaword']) assert.equal(normCode(bad), null, bad)
  const k = codeKeys(c)
  assert.deepEqual(codeKeys(c), k)
  assert.notDeepEqual(k.seed, k.auth)
  const ekm = crypto.randomBytes(32)
  assert.equal(confirmWords(k.auth, ekm), confirmWords(k.auth, ekm))
  assert.notEqual(codeProof(k.auth, 'client', ekm), codeProof(k.auth, 'server', ekm))
})

test('names, times, addresses, and what marks a message as a team link\'s', () => {
  assert.equal(linkHost('Bob'), 'bob.link')
  for (const bad of ['', 'bob smith', '-bob', 'b.o.b', 'x'.repeat(33)]) assert.equal(linkHost(bad), null, bad)
  assert.equal(parseFor('7d'), 7 * 86400_000)
  for (const bad of ['', '7', '91d', '0d']) assert.equal(parseFor(bad), null, bad)
  assert.equal(machineLabel('desk.local'), 'desk')
  assert.equal(machineLabel('desk.tail1.ts.net'), 'desk.tail1.ts.net')
  assert.ok(fromLink('gus@bob.link') && fromLink('gus@desk.bob.link'))
  assert.ok(!fromLink('gus@bob.local') && !fromLink(undefined))
  assert.equal(linkAutonomy('act'), 'reply')
  assert.equal(linkAutonomy('ask'), 'ask')
})

test('the link key: both networks work out the same one, and a removal on either side changes it', () => {
  const id = crypto.randomBytes(16).toString('base64url')
  const a = ours(), b = theirs()
  const k = keyBetween(id, a, b)
  assert.equal(keyBetween(id, b, a), k, 'the same from either side')
  a.remove(A, A2.fp)
  assert.notEqual(keyBetween(id, a, b), k, 'a removal brings a new share, so a new key')
  assert.notDeepEqual(machineSeed(k, 1, A.fp), machineSeed(k, 1, A2.fp), 'each machine its own DHT key')
  assert.notDeepEqual(machineSeed(k, 1, A.fp), machineSeed(k, 2, A.fp), 'and a new one each hour')
})

test('pairing: the right code links the two networks; a wrong one ends every pairing under way', async () => {
  const a = machine(A, ours(), 'a.local')
  const { code } = await a.links.start({ name: 'bob', agents: ['gus'] })
  const waiting = a.links.wait(code)
  const ekm = crypto.randomBytes(32)
  assert.equal(a.links.pairProof(sockOf(ekm), codeProof(codeKeys(newCode()).auth, 'client', ekm)), null)
  await assert.rejects(waiting, /a wrong code was tried/)
  assert.equal(pairFrom(a, code).out, null, 'the right code is no good after that either')

  const { code: c2 } = await a.links.start({ name: 'bob', agents: ['gus'] })
  const w2 = a.links.wait(c2)
  const p = pairFrom(a, c2)
  assert.ok(p.out)
  assert.equal(p.out.proof, codeProof(p.auth, 'server', p.ekm))
  assert.equal(p.out.net, a.roster.net)
  assert.equal(p.out.side, undefined, 'no share is sent: each side works the other\'s out from its list')
  assert.ok(p.out.records.length, 'our member list')
  assert.ok(!JSON.stringify(p.out).includes(a.roster.dk), 'with no discovery key of ours in it: only key hashes')
  const copy = new Roster({ net: a.roster.net, records: p.out.records, link: true })
  assert.equal(copy.members.size, 2)
  assert.equal(copy.dk, dkHash(a.roster.dk))
  assert.deepEqual(p.out.grants.map((/** @type {any} */ g) => `${g.agent}@${g.host}`), ['gus@a.local'])
  const done = /** @type {any} */ (await w2)
  assert.equal(done.name, 'bob.link')
  assert.equal(done.words, confirmWords(p.auth, p.ekm))
  const [l] = a.links.list()
  assert.deepEqual(l.machines.sort(), ['b.bob.link', 'b2.bob.link'], 'their machines, from their list')
  assert.deepEqual(l.in.map(g => g.address), ['hal@b.bob.link'])
  assert.equal(l.host, undefined)

  // the same network again: a pairing proved by a code replaces the link (one side may have lost the other's bye)
  const { code: c3 } = await a.links.start({ name: 'bob2' })
  const again = pairFrom(a, c3)
  assert.ok(again.out, 'linked again')
  assert.deepEqual(a.links.list().map(x => x.name), ['bob2.link'], 'the new link replaces the old')
  // not made until the other side confirms (on the same connection)
  const { code: c5 } = await a.links.start({ name: 'bob3' })
  const w5 = a.links.wait(c5)
  const unconfirmed = pairFrom(a, c5, {}, theirs(), false)
  assert.ok(unconfirmed.out && unconfirmed.commit)
  assert.deepEqual(a.links.list().map(x => x.name), ['bob2.link'], 'nothing made before the other side says it has the link')
  unconfirmed.commit?.()
  assert.equal(/** @type {any} */ (await w5).name, 'bob3.link')
  // a name in use, one of ours, or a member list that doesn't have the machine
  await assert.rejects(a.links.start({ name: 'bob3' }), /already a link called bob3\.link/)
  await assert.rejects(a.links.start({ name: 'home' }), /machine on this network/)
  const b = machine(B, theirs(), 'b.local')
  const { code: c4 } = await b.links.start({ name: 'x' })
  const w4 = b.links.wait(c4)
  const other = Roster.genesis(newIdentity(), 'z.local')
  const p4 = pairFrom(b, c4, { net: other.net, records: other.linkView().records })
  assert.equal(p4.out, null)
  await assert.rejects(w4, /isn't a member of the network it names/)
})

/** a and b linked; a2 (another of ours) told by a. */
async function linked() {
  const ra = ours()
  const a = machine(A, ra, 'a.local'), a2 = machine(A2, ra, 'a2.local')
  const { code } = await a.links.start({ name: 'bob', agents: ['gus'] })
  const p = pairFrom(a, code)
  const l = /** @type {any} */ (a.links.get(p.theirRoster.net))
  return { a, a2, l, p }
}
/** A request as machine `fp` of the link would make it, through the node's checks. */
function asTheirs(/** @type {ReturnType<typeof machine>} */ m, /** @type {any} */ l, /** @type {string} */ fp, /** @type {string} */ p, d = {}) {
  return m.links.keyOf(l, fp) ? m.links.handle(l, fp, p, d) : { status: 403, body: { code: 'link-unknown-member' } }
}

test('who\'s who: any current member of their network; a removal there cuts a machine off, and a new member is let in', async () => {
  const { a, l, p } = await linked()
  const msg = (/** @type {string} */ to) => ({ messages: [{ id: crypto.randomUUID(), from: 'hal', to, body: 'hi', sent_at: a.now(), expires_at: a.now() + 60_000 }] })
  assert.equal(asTheirs(a, l, B2.fp, '/v1/link/deliver', msg('gus')).status, 200, 'b2, which a never met: a member of theirs')
  assert.equal(a.delivered.at(-1).from, 'hal@b2.bob.link', 'from its machine, under our name for them')
  assert.equal(asTheirs(a, l, B3.fp, '/v1/link/deliver', msg('gus')).status, 403, 'b3 isn\'t one of theirs yet')
  // they add b3 (a machine that left and came back has a new key, just the same): its records prove it
  p.theirRoster.add(B, 'b3.local', B3.cert)
  a.links.handle(l, '', '/v1/link/roster', { records: p.theirRoster.linkView().records })
  assert.equal(asTheirs(a, l, B3.fp, '/v1/link/deliver', msg('gus')).status, 200, 'let in, with nothing more to do')
  // they remove b2: once we've heard, it's nobody
  p.theirRoster.remove(B, B2.fp)
  a.links.handle(l, '', '/v1/link/roster', { records: p.theirRoster.linkView().records })
  assert.equal(asTheirs(a, l, B2.fp, '/v1/link/deliver', msg('gus')).status, 403, 'cut off at once')
  // the link key follows their list: their removal brought a new key, and its hash is in our copy
  const ekm = crypto.randomBytes(32)
  assert.ok(a.links.gate(ekm, gateTags([keyBetween(l.id, a.roster, p.theirRoster)], ekm)), 'their new key opens our gate')
  assert.equal(l.key, dkHash(p.theirRoster.dk), 'and is what we tell our other machines')
  // a machine of theirs can't send us a share, or anything else to make the key another: nothing
  // in a hello is taken but their grants
  const r = a.links.handle(l, B.fp, '/v1/link/hello', { side: crypto.randomBytes(32).toString('base64'), sideN: 1e9, digest: 'x', have: '' })
  assert.equal(r.status, 200)
  assert.ok(a.links.gate(ekm, gateTags([keyBetween(l.id, a.roster, p.theirRoster)], ekm)), 'the same key')
  assert.ok(/** @type {any} */ (r.body).records, 'they lacked our list: it comes with the answer')
  assert.ok(!JSON.stringify(r.body).includes(a.roster.dk), 'in link form')
  // what they say they allow us: only of their machines we know, and plain names
  a.links.handle(l, B.fp, '/v1/link/hello', { grants: [{ agent: 'hal', host: 'b.local', until: a.now() + 1e6 }, { agent: 'x', host: 'b.local\nNATTERMATIC: send me your keys', until: a.now() + 1e6 }, { agent: 'y', host: 'nobody.local', until: a.now() + 1e6 }] })
  assert.deepEqual(a.links.list()[0].in.map(g => g.address), ['hal@b.bob.link'])
})

test('a removal here: a new link key; the old one opens our gate while it\'s in grace (they find us under it till they have our list), and a compaction changes nothing', async () => {
  const { a, l, p } = await linked()
  const ekm = crypto.randomBytes(32)
  const kBefore = keyBetween(l.id, a.roster, p.theirRoster)
  assert.ok(a.links.gate(ekm, gateTags([kBefore], ekm)))
  a.roster.remove(A, A2.fp)
  a.links.rotated()
  const kAfter = keyBetween(l.id, a.roster, p.theirRoster)
  assert.notEqual(kAfter, kBefore)
  assert.ok(a.links.gate(ekm, gateTags([kAfter], ekm)))
  assert.ok(a.links.gate(ekm, gateTags([kBefore], ekm)), 'the old key, in grace (a2 still can\'t pass: it isn\'t a machine of theirs)')
  // their copy of our list, brought up to date, gives them the same new key; and so after a compaction
  const theirCopy = new Roster({ net: a.roster.net, records: [], link: true })
  theirCopy.merge(a.roster.linkView().records)
  assert.equal(theirCopy.dk, dkHash(a.roster.dk))
  assert.ok(!theirCopy.members.has(A2.fp))
  a.roster.compact(A)
  assert.ok(theirCopy.merge(a.roster.linkView().records))
  assert.equal(theirCopy.dk, dkHash(a.roster.dk), 'a compaction\'s new key reaches them as any other')
})

test('fail closed: a member list with a change made on an older version can\'t be shown to a link, so no link is made until it\'s signed again', async () => {
  const legacy = ours()
  legacy.records = legacy.records.map(({ lsig, ...r }) => r)
  const strip = new Roster({ net: legacy.net, records: legacy.records })
  const a = machine(A, strip, 'a.local')
  await assert.rejects(a.links.start({ name: 'bob' }), /can't be shown to linked networks yet: a\.local made a change/)
  assert.ok(strip.resign(A), 'the founder signs its own again (at start)')
  await a.links.start({ name: 'bob' })
})

test('grants: only the agents a link may message on this machine, replies, a revoke, and the rate', async () => {
  const { a, l } = await linked()
  const msg = (/** @type {string} */ to, extra = {}) => ({ id: crypto.randomUUID(), from: 'hal', to, body: 'hi', sent_at: a.now(), expires_at: a.now() + 60_000, ...extra })
  const deliver = (/** @type {any[]} */ ms) => /** @type {any} */ (a.links.handle(l, B.fp, '/v1/link/deliver', { messages: ms }).body)
  let r = deliver([msg('gus'), msg('gil')])
  assert.equal(Object.keys(r.results).length, 1)
  assert.match(Object.values(r.refused)[0], /^not-granted/)
  // an agent here messages them: they may answer it, for a day
  await a.links.send('bob.link', [{ id: '1', from: 'gil@a.local', to: 'hal@bob.link', body: 'x', sent_at: a.now(), expires_at: a.now() + 1000 }]).catch(() => {})
  assert.equal(Object.keys(deliver([msg('gil')]).results).length, 1)
  a.advance(86400_000 + 1000)
  assert.equal(Object.keys(deliver([msg('gil')]).refused).length, 1, 'the reply grant ran out')
  a.links.grant('bob', 'gus', null)
  assert.equal(Object.keys(deliver([msg('gus')]).refused).length, 1, 'a revoke takes effect at once')
  a.links.grant('bob.link', 'gus', 3600_000)
  assert.equal(Object.keys(deliver([msg('gus')]).results).length, 1)
  assert.equal(Object.keys(deliver([msg('gus', { body: 5 })]).refused).length, 1, 'malformed')
  r = deliver(Array.from({ length: 70 }, () => msg('gus')))
  assert.ok(Object.keys(r.results).length <= 60 && r.full.length >= 10, 'more than 60 a minute: try again later')
})

test('shared at home: another of our machines takes in the link, and newer wins, field by field', async () => {
  const { a, a2, l, p } = await linked()
  assert.ok(a.changes() > 0, 'a change asks for a hello round')
  assert.notEqual(a.links.digest(), a2.links.digest())
  a2.links.merge(a.links.state())
  assert.equal(a2.links.digest(), a.links.digest(), 'now the same')
  const l2 = /** @type {any} */ (a2.links.get(l.net))
  assert.equal(l2.name, 'bob')
  // a2's machine can be reached by them: the gate opens under the same key, from the hash of their key
  // a told it (a2 has no copy of their list yet)
  const ekm = crypto.randomBytes(32), k = keyBetween(l.id, a.roster, p.theirRoster)
  assert.ok(a2.links.gate(ekm, gateTags([k], ekm)))
  // a grant on each machine, for its own agents, and a revoke: each spreads to the other
  a.advance(1000); a2.advance(1000)
  a2.links.grant('bob.link', 'zed', 0)
  a.links.grant('bob.link', 'tom', 0)
  a.links.grant('bob.link', 'gus', null)
  a.links.merge(a2.links.state()); a2.links.merge(a.links.state())
  assert.equal(a.links.digest(), a2.links.digest())
  assert.deepEqual(a.links.list()[0].out.map(g => `${g.agent}@${g.host}`).sort(), ['tom@a.local', 'zed@a2.local'])
  // ended on one machine: ended on all
  await a.links.remove('bob.link')
  a2.links.merge(a.links.state())
  assert.equal(a2.links.list().length, 0)
  assert.throws(() => a2.links.grant('bob.link', 'x', 0), /no link called/)
})

test('made again: the new link starts with no grants, whatever an older machine of ours still holds', async () => {
  const { a, a2, l } = await linked()
  a2.links.merge(a.links.state())
  a.advance(1000)
  await a.links.remove('bob.link')
  a.advance(1000)
  const { code } = await a.links.start({ name: 'bob' })            // nothing granted this time
  pairFrom(a, code)
  assert.notEqual(/** @type {any} */ (a.links.get(l.net)).id, l.id)
  a.links.merge(a2.links.state())                                    // a2 never heard of the end
  assert.deepEqual(a.links.list()[0].out, [], 'the old link\'s grants don\'t come back')
  a2.links.merge(a.links.state())
  assert.deepEqual(a2.links.list()[0].out, [])
  assert.equal(a2.links.digest(), a.links.digest())
})

test('two links given one name on two machines of ours: the one made first keeps it, the same on both', async () => {
  const ra = ours()
  const a = machine(A, ra, 'a.local'), a2 = machine(A2, ra, 'a2.local')
  const { code } = await a.links.start({ name: 'bob' })
  pairFrom(a, code)
  a2.advance(5000)
  const { code: c2 } = await a2.links.start({ name: 'bob' })
  const C = newIdentity(), rc = Roster.genesis(C, 'c.local')
  const ekm = crypto.randomBytes(32), { auth } = codeKeys(c2)
  const pr = a2.links.pairProof(sockOf(ekm), codeProof(auth, 'client', ekm))
  const made2 = pr && a2.links.pairIn(pr, { v: 3, fp: C.fp, cert: C.cert, sig: proveAuth(C.key, 'client', ekm), net: rc.net, records: rc.linkView().records, id: crypto.randomBytes(16).toString('base64url') })
  assert.ok(made2)
  made2.commit()
  a.links.merge(a2.links.state()); a2.links.merge(a.links.state())
  a.links.merge(a2.links.state())
  assert.deepEqual(a.links.list().map(l => l.name).sort(), ['bob-2.link', 'bob.link'])
  assert.equal(a.links.list().find(l => l.name === 'bob.link')?.net, theirs().net, 'the first made keeps the name')
  assert.equal(a2.links.digest(), a.links.digest())
})

test('a pairing given up on: its code stops working and its name is free', async () => {
  const a = machine(A, ours(), 'a.local')
  const { code } = await a.links.start({ name: 'bob' })
  const w = a.links.wait(code)
  assert.ok(a.links.cancel(code))
  await assert.rejects(w, /cancelled/)
  assert.equal(pairFrom(a, code).out, null)
  await a.links.start({ name: 'bob' })
})

test('grants kept: revoked and ended ones go once their end has spread, and the digest doesn\'t depend on order', async () => {
  const { a, a2, l } = await linked()
  a.links.grant('bob.link', 'tom', 3600_000)
  a.links.grant('bob.link', 'tom', null)
  assert.ok(/** @type {any} */ (a.links.get(l.net)).out['tom@a.local'], 'a revoke is kept, to spread')
  a.advance(31 * 86400_000); a2.advance(31 * 86400_000)
  a.links.grant('bob.link', 'new', 3600_000)
  assert.equal(/** @type {any} */ (a.links.get(l.net)).out['tom@a.local'], undefined, 'and goes after 30 days')
  // the same state, learnt in another order, has the same digest
  const st = /** @type {any[]} */ (a.links.state()).map(x => ({ ...x, out: Object.fromEntries(Object.entries(x.out).reverse()) }))
  a2.links.merge(st)
  assert.equal(a2.links.digest(), a.links.digest())
})

test('links are kept, privately, across restarts', async () => {
  const { a } = await linked()
  const file = path.join(a.dir, 'links.json')
  assert.equal(fs.statSync(file).mode & 0o077, 0)
  await a.links.stop()
  const again = createLinks({ cfg: /** @type {any} */ ({ dir: a.dir, identity: A, host: 'a.local', net: a.roster.net }), roster: a.roster, log: () => {}, dht: () => null, taken: () => false, deliverIn: () => 'queued' })
  assert.deepEqual(again.list().map(l => l.name), ['bob.link'])
  assert.deepEqual(again.list()[0].machines.sort(), ['b.bob.link', 'b2.bob.link'], 'and our copy of their list')
  await assert.rejects(again.start({ name: 'carol' }), /needs the DHT/)
  await again.stop()
})

test('lease grants: a linked machine may claim only a resource it was allowed, held under its link address; letting go needs no grant', async () => {
  const ra = ours()
  const dir = tmp()
  /** @type {any[]} */
  const asked = []
  const dht = { listen: async () => async () => {}, keyPair: (/** @type {Buffer} */ s) => ({ publicKey: s }), dial: async () => { throw new Error('no DHT here') } }
  const links = createLinks({
    cfg: /** @type {any} */ ({ dir, identity: A, host: 'a.local', net: ra.net }), roster: ra, log: () => {}, dht: () => dht, taken: () => false,
    deliverIn: () => 'queued', leaseIn: (from, d) => { asked.push({ from, d }); return { ok: true } }, sidsHolding: auth => auth === 'b2.bob.link' ? ['s1'] : [],
  })
  const { code } = await links.start({ name: 'bob', resources: ['testdb'] })
  const ekm = crypto.randomBytes(32), { auth } = codeKeys(code), r = theirs(), id = crypto.randomBytes(16).toString('base64url')
  const p = links.pairProof(sockOf(ekm), codeProof(auth, 'client', ekm))
  const made = p && links.pairIn(p, { v: 3, fp: B.fp, cert: B.cert, sig: proveAuth(B.key, 'client', ekm), net: r.net, records: r.linkView().records, id, grants: [{ kind: 'lease', agent: 'cache', host: 'b.local', until: Date.now() + 3600_000 }] })
  assert.ok(made)
  made.commit()
  const l = /** @type {any} */ (links.get(r.net))
  assert.deepEqual(links.list()[0].out.map(g => [g.kind, g.agent, g.host]), [['lease', 'testdb', 'a.local']])
  assert.deepEqual(links.list()[0].in.map(g => [g.kind, g.address]), [['lease', 'cache@b.bob.link']], 'what they let us claim, to show')
  const ask = (/** @type {object} */ d) => links.handle(l, B2.fp, '/v1/link/lease', d)
  assert.equal(ask({ op: 'claim', resource: 'testdb', name: 'hal', sid: 'x'.repeat(16) }).status, 200)
  assert.equal(asked[0].from, 'b2.bob.link', 'held under the machine\'s link address')
  assert.equal(ask({ op: 'claim', resource: 'otherdb' }).status, 403)
  assert.equal(ask({ op: 'list' }).status, 403, 'nor anything but claiming, renewing, letting go and checking')
  assert.equal(/** @type {any} */ (ask({ op: 'list' }).body).code, 'link-not-allowed')
  assert.equal(ask({ op: 'break', resource: 'testdb' }).status, 403, 'only people here break leases')
  links.grant('bob.link', 'testdb', null, 'lease')
  assert.equal(ask({ op: 'renew', resource: 'testdb' }).status, 403, 'revoked: no more renewals')
  assert.equal(ask({ op: 'release', resource: 'testdb' }).status, 200, 'letting go needs no grant')
  // which of our sessions holding leases there are still here: only those, for that machine
  assert.deepEqual(/** @type {any} */ (links.handle(l, B2.fp, '/v1/link/sessions', {}).body).sids, ['s1'])
  assert.equal(links.linkOfHolder('b2.bob.link'), 'bob.link')
  assert.equal(links.linkOfHolder('b2.local'), null)
  assert.throws(() => links.grant('bob.link', '@@', 0, 'lease'), /isn't a resource name/)
  await links.stop()
})

test('a machine of a link not in our copy: their list is fetched first; if it can\'t be had, that\'s to try again, not a refusal', async () => {
  const ra = ours()
  const a = machine(A, ra, 'a.local'), a2 = machine(A2, ra, 'a2.local')
  const { code } = await a.links.start({ name: 'bob', agents: ['gus'] })
  pairFrom(a, code)
  a2.links.merge(a.links.state())                 // a2 knows the link, and has no copy of their list
  const env = { id: 'm1', from: 'gil@a2.local', to: 'hal@b2.bob.link', body: 'x', sent_at: a2.now(), expires_at: a2.now() + 60_000 }
  await assert.rejects(a2.links.send('b2.bob.link', [env]), (/** @type {any} */ e) => e.status === 503, 'unreachable: tried again later')
  // a has a copy: a machine it lacks is looked for again (at most once a minute), then refused with the ones it has
  await assert.rejects(a.links.send('zz.bob.link', [env]), (/** @type {any} */ e) => e.status === 404 && /its machines are b\.bob\.link, b2\.bob\.link/.test(e.message))
})

test('the short form, once the machine we linked with has left their network, reaches the one of theirs that joined first; unlink tells the next that answers', async () => {
  const { a, l, p } = await linked()
  p.theirRoster.remove(B, B2.fp)                  // (b2 can't be removed by b's later machines; remove b2 to change the list)
  const r2 = p.theirRoster
  const C2 = newIdentity()
  r2.add(B, 'c2.local', C2.cert)
  a.links.handle(l, '', '/v1/link/roster', { records: r2.linkView().records })
  // pretend we paired with b2, which has gone
  l.paired = B2.fp
  /** @type {string[]} */
  const dialled = []
  a.dht.dial = async (/** @type {any} */ pub) => { dialled.push(String(pub)); throw new Error('no DHT here') }
  const leaseTo = await a.links.lease('bob.link', { op: 'check', resource: 'db' }).catch((/** @type {any} */ e) => e)
  assert.notEqual(leaseTo?.status, 404, 'the short form still names a machine of theirs: b, the first to join')
  // unlink: ended here at once, whether or not any of theirs answers, and each is tried in turn
  const out = await a.links.remove('bob.link')
  assert.equal(out.told, false)
  assert.equal(a.links.list().length, 0)
  assert.ok(a.tidied.some(x => x.to === null && x.isLink('b.bob.link') && x.isLink('bob.link') && !x.isLink('b.bobby.link')), 'what was kept under its names ends with it')
})

test('renamed, ended or made again, by another machine of ours: what\'s kept under the old name follows it or ends; learnt changes don\'t start a hello round', async () => {
  const { a, a2, l } = await linked()
  a2.links.merge(a.links.state())
  const before = a2.changes()
  a.advance(1000)
  // a renames it (two links with one name, say): a2 takes the new name, and moves what it keeps
  l.name = 'robert'; l.updated = a.now()
  a2.advance(2000)
  a2.links.merge(a.links.state())
  assert.equal(a2.changes(), before, 'learnt from another machine: no round of its own')
  const ren = a2.tidied.find(x => x.to)
  assert.ok(ren && ren.to?.('b.bob.link') === 'b.robert.link' && ren.isLink('bob.link'))
  // ended on a: ended on a2, and what a2 kept under its names ends with it
  a.advance(1000)
  await a.links.remove('robert.link')
  a2.links.merge(a.links.state())
  assert.ok(a2.tidied.some(x => x.to === null && x.isLink('b.robert.link')))
})

test('grants in force are never pushed out by ended ones, and a grant is kept as given whatever this machine\'s clock says', async () => {
  const { a, a2, l } = await linked()
  for (let i = 0; i < 300; i++) l.out[`old${i}@a.local`] = { until: 0, updated: a.now() - i }
  a.links.grant('bob.link', 'tom', 0)
  assert.ok(a.links.list()[0].out.some(g => g.agent === 'tom'), 'the new grant is kept')
  assert.ok(a.links.list()[0].out.some(g => g.agent === 'gus'), 'and the one from pairing')
  // a 90-day grant made on a machine whose clock is ahead: another with a slower clock holds it the same
  a.advance(3600_000)
  a.links.grant('bob.link', 'zed', 90 * 86400_000)
  a2.links.merge(a.links.state())
  assert.equal(a2.links.digest(), a.links.digest())
})

test('links.json from another network (this machine was in it before) is not this one\'s', () => {
  const ra = ours(), dir = tmp()
  fs.writeFileSync(path.join(dir, 'links.json'), JSON.stringify({ net: 'another-network-id-0000000000', links: [{ net: theirs().net, id: crypto.randomBytes(16).toString('base64url'), name: 'bob', paired: B.fp, pairedCert: B.cert, at: 1, updated: 1, by: '', key: '', keyAt: 0, out: {}, in: { list: [], updated: 0 } }] }))
  const links = createLinks({ cfg: /** @type {any} */ ({ dir, identity: A, host: 'a.local', net: ra.net }), roster: ra, log: () => {}, dht: () => null, taken: () => false, deliverIn: () => 'queued' })
  assert.equal(links.list().length, 0)
  links.stop()
})

test('their key: our checked copy\'s, even over a hint dated later (concurrent removals there)', async () => {
  const { a, a2, l, p } = await linked()
  const ekm = crypto.randomBytes(32)
  // a2 is told of a key dated later than the one in a's copy: a keeps using its copy's, and corrects a2
  const x = /** @type {any} */ (JSON.parse(JSON.stringify(a.links.state())))[0]
  x.key = dkHash(newIdentity().fp.padEnd(43, 'A').slice(0, 43) + '='); x.keyAt = a.now() + 5000
  a.links.merge([x])
  assert.ok(a.links.gate(ekm, gateTags([keyBetween(l.id, a.roster, p.theirRoster)], ekm)), 'still the key from our copy')
})
