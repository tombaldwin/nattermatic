// Team links (src/links.js): codes, pairing (and a wrong code ending it), the link key and how a
// removal changes it, who a linked network's machine is (by our copy of its member list: a removal
// there cuts a machine off, a new member is let in), grants, and what's shared between our machines.
// No DHT: a stand-in that listens on nothing, and connections that are only their exporter.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { newIdentity } from '../../src/cert.js'
import { Roster } from '../../src/roster.js'
import { proveAuth, gateTags } from '../../src/crypto.js'
import { fromLink, linkAutonomy } from '../../src/config.js'
import {
  createLinks, newCode, normCode, codeKeys, codeProof, confirmWords, linkHost, parseFor, sideOf, linkKey, machineSeed, machineLabel, WORDS,
} from '../../src/links.js'

// our network: a (founder) and a2; theirs: b (founder), b2, and later b3
const A = newIdentity(), A2 = newIdentity(), B = newIdentity(), B2 = newIdentity(), B3 = newIdentity()
function ours() { const r = Roster.genesis(A, 'a.local'); r.add(A, 'a2.local', A2.cert); return r }
function theirs() { const r = Roster.genesis(B, 'b.local'); r.add(B, 'b2.local', B2.cert); return r }
/** A connection as the code sees it: its exporter. @param {Buffer} ekm */
const sockOf = ekm => /** @type {any} */ ({ exportKeyingMaterial: () => ekm })

/** Links on one machine of a network. @param {import('../../src/types.js').Identity} id @param {Roster} roster @param {string} host */
function machine(id, roster, host) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'natter-links-'))
  /** @type {any[]} */
  const delivered = []
  let t = Date.now(), changes = 0
  const dht = { listen: async () => async () => {}, keyPair: (/** @type {Buffer} */ s) => ({ publicKey: s }), dial: async () => { throw new Error('no DHT here') } }
  const links = createLinks({
    cfg: /** @type {any} */ ({ dir, identity: id, host, net: roster.net }), roster,
    now: () => t, log: () => {}, dht: () => dht, taken: h => h === 'home.link',
    deliverIn: u => { delivered.push(u); return 'queued' }, changed: () => { changes++ },
  })
  return { links, dir, roster, delivered, advance: (/** @type {number} */ ms) => { t += ms }, now: () => t, changes: () => changes }
}

/** b (of their network) comes to a's pairing with `code`: what a answers. */
function pairFrom(/** @type {ReturnType<typeof machine>} */ a, /** @type {string} */ code, o = {}) {
  const ekm = crypto.randomBytes(32), { auth } = codeKeys(code)
  const r = theirs(), id = crypto.randomBytes(16).toString('base64url')
  const body = { v: 2, fp: B.fp, cert: B.cert, host: 'b.local', sig: proveAuth(B.key, 'client', ekm), net: r.net, records: r.records, id, side: sideOf(r.dk, id), sideN: r.dks.length, grants: [{ agent: 'hal', host: 'b.local', until: a.now() + 3600_000 }], ...o }
  const p = a.links.pairProof(sockOf(ekm), codeProof(auth, 'client', ekm))
  return { ekm, auth, id, theirRoster: r, out: p ? a.links.pairIn(p, body) : null }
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
  const k = linkKey(id, a.net, sideOf(a.dk, id), b.net, sideOf(b.dk, id))
  assert.equal(linkKey(id, b.net, sideOf(b.dk, id), a.net, sideOf(a.dk, id)), k, 'the same from either side')
  a.remove(A, A2.fp)
  assert.notEqual(linkKey(id, a.net, sideOf(a.dk, id), b.net, sideOf(b.dk, id)), k, 'a removal brings a new share, so a new key')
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
  assert.equal(p.out.side, sideOf(a.roster.dk, p.id), 'our share, for them')
  assert.ok(p.out.records.length, 'and our member list')
  assert.deepEqual(p.out.grants.map((/** @type {any} */ g) => `${g.agent}@${g.host}`), ['gus@a.local'])
  const done = /** @type {any} */ (await w2)
  assert.equal(done.name, 'bob.link')
  assert.equal(done.words, confirmWords(p.auth, p.ekm))
  const [l] = a.links.list()
  assert.deepEqual(l.machines.sort(), ['b.bob.link', 'b2.bob.link'], 'their machines, from their list')
  assert.deepEqual(l.in.map(g => g.address), ['hal@b.bob.link'])
  assert.ok(!JSON.stringify(a.links.list()).includes(p.out.side), 'the list shows no shares')

  // the same network again, a name in use, one of ours, or a member list that doesn't have the machine
  const { code: c3 } = await a.links.start({ name: 'bob2' })
  assert.equal(pairFrom(a, c3).out, null, 'already linked')
  await assert.rejects(a.links.start({ name: 'bob' }), /already a link called bob\.link/)
  await assert.rejects(a.links.start({ name: 'home' }), /machine on this network/)
  const b = machine(B, theirs(), 'b.local')
  const { code: c4 } = await b.links.start({ name: 'x' })
  const w4 = b.links.wait(c4)
  const other = Roster.genesis(newIdentity(), 'z.local')
  const p4 = pairFrom(b, c4, { net: other.net, records: other.records })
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
  a.links.handle(l, '', '/v1/link/roster', { records: p.theirRoster.records })
  assert.equal(asTheirs(a, l, B3.fp, '/v1/link/deliver', msg('gus')).status, 200, 'let in, with nothing more to do')
  // they remove b2: once we've heard, it's nobody
  p.theirRoster.remove(B, B2.fp)
  a.links.handle(l, '', '/v1/link/roster', { records: p.theirRoster.records })
  assert.equal(asTheirs(a, l, B2.fp, '/v1/link/deliver', msg('gus')).status, 403, 'cut off at once')
  // their hello: a newer share wins, an older one doesn't
  const r = a.links.handle(l, B.fp, '/v1/link/hello', { side: sideOf(p.theirRoster.dk, p.id), sideN: p.theirRoster.dks.length, digest: p.theirRoster.digest(), have: '' })
  assert.equal(r.status, 200)
  assert.equal(l.side, sideOf(p.theirRoster.dk, p.id))
  assert.ok(/** @type {any} */ (r.body).records, 'they lacked our list: it comes with the answer')
  a.links.handle(l, B.fp, '/v1/link/hello', { side: sideOf(theirs().dk, p.id), sideN: 1 })
  assert.equal(l.side, sideOf(p.theirRoster.dk, p.id), 'an older share doesn\'t replace a newer')
})

test('a removal here: a new share, so a new link key, and a gate the old key no longer opens', async () => {
  const { a, l } = await linked()
  const ekm = crypto.randomBytes(32)
  const kBefore = linkKey(l.id, a.roster.net, sideOf(a.roster.dk, l.id), l.net, l.side)
  assert.ok(a.links.gate(ekm, gateTags([kBefore], ekm)))
  a.roster.remove(A, A2.fp)
  a.links.rotated()
  assert.equal(a.links.gate(ekm, gateTags([kBefore], ekm)), null, 'the removed machine\'s key opens nothing')
  const kAfter = linkKey(l.id, a.roster.net, sideOf(a.roster.dk, l.id), l.net, l.side)
  assert.ok(a.links.gate(ekm, gateTags([kAfter], ekm)))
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
  const { a, a2, l } = await linked()
  assert.ok(a.changes() > 0, 'a change asks for a hello round')
  assert.notEqual(a.links.digest(), a2.links.digest())
  a2.links.merge(a.links.state())
  assert.equal(a2.links.digest(), a.links.digest(), 'now the same')
  const l2 = /** @type {any} */ (a2.links.get(l.net))
  assert.equal(l2.name, 'bob')
  // a2's machine can be reached by them: the gate opens under the same key (it's our network's share)
  const ekm = crypto.randomBytes(32), k = linkKey(l.id, a.roster.net, sideOf(a.roster.dk, l.id), l.net, l.side)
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'natter-links-'))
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
  assert.ok(p && links.pairIn(p, { v: 2, fp: B.fp, cert: B.cert, host: 'b.local', sig: proveAuth(B.key, 'client', ekm), net: r.net, records: r.records, id, side: sideOf(r.dk, id), sideN: 1, grants: [{ kind: 'lease', agent: 'cache', host: 'b.local', until: Date.now() + 3600_000 }] }))
  const l = /** @type {any} */ (links.get(r.net))
  assert.deepEqual(links.list()[0].out.map(g => [g.kind, g.agent, g.host]), [['lease', 'testdb', 'a.local']])
  assert.deepEqual(links.list()[0].in.map(g => [g.kind, g.address]), [['lease', 'cache@b.bob.link']], 'what they let us claim, to show')
  const ask = (/** @type {object} */ d) => links.handle(l, B2.fp, '/v1/link/lease', d)
  assert.equal(ask({ op: 'claim', resource: 'testdb', name: 'hal', sid: 'x'.repeat(16) }).status, 200)
  assert.equal(asked[0].from, 'b2.bob.link', 'held under the machine\'s link address')
  assert.equal(ask({ op: 'claim', resource: 'otherdb' }).status, 403)
  assert.equal(ask({ op: 'list' }).status, 403, 'nor anything but claiming, renewing, letting go and checking')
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
