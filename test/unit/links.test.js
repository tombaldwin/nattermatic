// Team links (src/links.js): codes and what they stand for, pairing (and a wrong code ending it),
// grants (what a link may deliver here, replies, revoking), the gate, and what's kept on disk.
// No DHT: a stand-in that listens on nothing, and a connection that is only its exporter.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { newIdentity } from '../../src/cert.js'
import { proveAuth, gateTags } from '../../src/crypto.js'
import { fromLink, linkAutonomy } from '../../src/config.js'
import {
  createLinks, newCode, normCode, codeKeys, codeProof, confirmWords, linkHost, parseFor, linkKeySeed, WORDS,
} from '../../src/links.js'

const A = newIdentity(), B = newIdentity()
/** A connection as pairIn sees it: its exporter. @param {Buffer} ekm */
const sockOf = ekm => /** @type {any} */ ({ exportKeyingMaterial: () => ekm })

/** Links on a machine of its own, with a stand-in DHT. @param {import('../../src/types.js').Identity} id @param {object} [o] */
function machine(id, o = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'natter-links-'))
  /** @type {any[]} */
  const delivered = []
  let t = Date.now()
  const listened = []
  const dht = { listen: async (/** @type {Buffer} */ seed) => { listened.push(seed); return async () => {} }, keyPair: (/** @type {Buffer} */ s) => ({ publicKey: s }), dial: async () => { throw new Error('no DHT here') } }
  const links = createLinks({
    cfg: /** @type {any} */ ({ dir, identity: id, host: id === A ? 'a.test' : 'b.test' }),
    now: () => t, log: () => {}, dht: () => dht, taken: h => h === 'home.link',
    deliverIn: u => { delivered.push(u); return 'queued' }, ...o,
  })
  return { links, dir, delivered, listened, advance: (/** @type {number} */ ms) => { t += ms }, now: () => t }
}

test('a code: a number and three words; typed with spaces or capitals it is the same code', () => {
  assert.equal(WORDS.length, 256)
  const c = newCode()
  assert.match(c, /^[1-9]\d\d(-[a-z]+){3}$/)
  assert.equal(normCode(c.replaceAll('-', ' ').toUpperCase()), c)
  for (const bad of ['', '12-amber-amber-amber', '123-amber-amber', '123-amber-amber-notaword', '0123-amber-amber-amber']) assert.equal(normCode(bad), null, bad)
  const k = codeKeys(c)
  assert.deepEqual(codeKeys(c), k, 'the same code, the same keys')
  assert.notDeepEqual(codeKeys(normCode('123 amber amber amber') ?? '').seed, k.seed)
  assert.equal(k.seed.length, 32); assert.equal(k.auth.length, 32)
  assert.notDeepEqual(k.seed, k.auth)
  const ekm = crypto.randomBytes(32)
  assert.equal(confirmWords(k.auth, ekm), confirmWords(k.auth, ekm))
  assert.notEqual(codeProof(k.auth, 'client', ekm), codeProof(k.auth, 'server', ekm), 'each side\'s proof is its own')
})

test('names, times, and what marks a message as a team link\'s', () => {
  assert.equal(linkHost('Bob'), 'bob.link')
  assert.equal(linkHost('bob.link'), 'bob.link')
  for (const bad of ['', 'bob smith', '-bob', 'b.o.b', 'x'.repeat(33)]) assert.equal(linkHost(bad), null, bad)
  assert.equal(parseFor('7d'), 7 * 86400_000)
  assert.equal(parseFor('30m'), 30 * 60_000)
  assert.equal(parseFor('2w'), 14 * 86400_000)
  for (const bad of ['', '7', '91d', '0d', 'soon']) assert.equal(parseFor(bad), null, bad)
  assert.ok(fromLink('gus@bob.link'))
  assert.ok(!fromLink('gus@bob.local') && !fromLink('gus@link') && !fromLink(undefined))
  assert.equal(linkAutonomy('act'), 'reply', 'supervised, whatever the setting for home')
  assert.equal(linkAutonomy('reply'), 'reply')
  assert.equal(linkAutonomy('ask'), 'ask', 'or more careful, if that was chosen')
  // each side's key for an hour is its own, and changes with the hour
  const s = crypto.randomBytes(32).toString('base64')
  assert.notDeepEqual(linkKeySeed(s, 1, A.fp), linkKeySeed(s, 1, B.fp))
  assert.notDeepEqual(linkKeySeed(s, 1, A.fp), linkKeySeed(s, 2, A.fp))
})

/** b comes to a's pairing with `code`: what pairIn answers. */
function pairFrom(/** @type {ReturnType<typeof machine>} */ a, /** @type {string} */ code, ekm = crypto.randomBytes(32), id = B, grants = [{ kind: 'message', agent: 'hal', until: a.now() + 3600_000 }]) {
  const { auth } = codeKeys(code)
  return { ekm, auth, out: a.links.pairIn(sockOf(ekm), codeProof(auth, 'client', ekm), { v: 1, fp: id.fp, cert: id.cert, host: 'b.test', sig: proveAuth(id.key, 'client', ekm), grants }) }
}

test('pairing: the right code links the two machines; a wrong one ends every pairing under way', async () => {
  const a = machine(A)
  // a wrong code: nothing linked, and the pairing under way is over (one guess, not many)
  const { code } = await a.links.start({ name: 'bob', agents: ['gus'] })
  const waiting = a.links.wait(code)
  const ekm = crypto.randomBytes(32)
  assert.equal(a.links.pairIn(sockOf(ekm), codeProof(codeKeys(newCode()).auth, 'client', ekm), {}), null)
  await assert.rejects(waiting, /a wrong code was tried/)
  await assert.rejects(a.links.wait(code), /no pairing under way/)
  assert.equal(pairFrom(a, code).out, null, 'the right code is no good after that either')

  // the right code: both sides' details, a secret, and the same words for both
  const { code: c2 } = await a.links.start({ name: 'bob', agents: ['gus'] })
  const w2 = a.links.wait(c2)
  const p = pairFrom(a, c2)
  assert.ok(p.out)
  assert.equal(p.out.proof, codeProof(p.auth, 'server', p.ekm))
  assert.equal(p.out.fp, A.fp)
  assert.equal(Buffer.from(p.out.secret, 'base64').length, 32)
  assert.deepEqual(p.out.grants.map((/** @type {any} */ g) => g.agent), ['gus'])
  const done = /** @type {any} */ (await w2)
  assert.equal(done.name, 'bob.link')
  assert.equal(done.words, confirmWords(p.auth, p.ekm))
  assert.equal(pairFrom(a, c2).out, null, 'a code works once')
  const [l] = a.links.list()
  assert.equal(l.host, 'b.test')
  assert.deepEqual(l.in.map(g => g.agent), ['hal'], 'what b says it allows, to show')
  assert.ok(!('secret' in l), 'the list never shows the secret')

  // the same machine again, or a name already in use: refused
  const { code: c3 } = await a.links.start({ name: 'bob2' })
  assert.equal(pairFrom(a, c3).out, null)
  await assert.rejects(a.links.start({ name: 'bob' }), /already a link called bob\.link/)
  await assert.rejects(a.links.start({ name: 'home' }), /machine on this network/)
  await assert.rejects(a.links.start({ name: '' }), /needs a name/)
  await a.links.stop()
})

test('pairing: a machine key that doesn\'t sign this connection is refused', async () => {
  const a = machine(A)
  const { code } = await a.links.start({ name: 'bob' })
  const waiting = a.links.wait(code)
  const ekm = crypto.randomBytes(32), { auth } = codeKeys(code)
  // B's certificate, but signed with another key (or for another connection)
  const out = a.links.pairIn(sockOf(ekm), codeProof(auth, 'client', ekm), { v: 1, fp: B.fp, cert: B.cert, host: 'b.test', sig: proveAuth(A.key, 'client', ekm) })
  assert.equal(out, null)
  await assert.rejects(waiting, /didn't check out/)
  assert.equal(a.links.list().length, 0)
})

test('grants: only the agents a link may message here, a reply to whoever messaged it, and a revoke at once', async () => {
  const a = machine(A)
  const { code } = await a.links.start({ name: 'bob', agents: ['gus'] })
  pairFrom(a, code)
  const l = /** @type {any} */ (a.links.byHost('bob.link'))
  const msg = (/** @type {string} */ to, extra = {}) => ({ id: crypto.randomUUID(), from: 'hal', to, body: 'hi', sent_at: a.now(), expires_at: a.now() + 60_000, ...extra })
  let r = a.links.deliver(l, [msg('gus'), msg('gil')])
  assert.equal(Object.keys(r.results).length, 1)
  assert.match(Object.values(r.refused)[0], /^not-granted/)
  assert.equal(a.delivered[0].from, 'hal@bob.link', 'from the link, under our name for it')
  assert.equal(a.delivered[0].to, 'gus@a.test')
  // an agent here messages the link: it may answer that agent, for a day
  a.links.noteOutgoing('bob.link', 'gil')
  r = a.links.deliver(l, [msg('gil')])
  assert.equal(Object.keys(r.results).length, 1)
  a.advance(86400_000 + 1000)
  r = a.links.deliver(l, [msg('gil')])
  assert.equal(Object.keys(r.refused).length, 1, 'the reply grant ran out')
  // gus's grant (7 days by default) still stands, until revoked
  assert.equal(Object.keys(a.links.deliver(l, [msg('gus')]).results).length, 1)
  a.links.grant('bob', 'gus', null)
  assert.equal(Object.keys(a.links.deliver(l, [msg('gus')]).refused).length, 1, 'a revoke takes effect at once')
  assert.throws(() => a.links.grant('bob', 'gus', null), /may not message gus here anyway/)
  // a grant for a while
  a.links.grant('bob.link', 'gus', 3600_000)
  assert.equal(Object.keys(a.links.deliver(l, [msg('gus')]).results).length, 1)
  a.advance(3600_000 + 1)
  assert.equal(Object.keys(a.links.deliver(l, [msg('gus')]).refused).length, 1, 'and then it ends')
  // what's malformed is refused; what comes too fast waits
  a.links.grant('bob.link', 'gus', 0)
  assert.equal(Object.keys(a.links.deliver(l, [msg('gus', { body: 5 })]).refused).length, 1)
  r = a.links.deliver(l, Array.from({ length: 70 }, () => msg('gus')))
  assert.ok(Object.keys(r.results).length <= 60)
  assert.ok(r.full.length >= 10, 'more than 60 a minute: told to try again later')
  await a.links.stop()
})

test('the gate knows a link by its secret, and links are kept, privately, across restarts', async () => {
  const a = machine(A)
  const { code } = await a.links.start({ name: 'bob', agents: ['gus'] })
  const p = pairFrom(a, code)
  const ekm = crypto.randomBytes(32)
  assert.equal(a.links.gate(ekm, gateTags([p.out.secret], ekm))?.fp, B.fp)
  assert.equal(a.links.gate(ekm, gateTags([crypto.randomBytes(32).toString('base64')], ekm)), null)
  const file = path.join(a.dir, 'links.json')
  assert.equal(fs.statSync(file).mode & 0o077, 0, 'readable only by its user: it holds the link\'s secret')
  await a.links.stop()
  // the same folder, a new start: the link is there
  const again = createLinks({ cfg: /** @type {any} */ ({ dir: a.dir, identity: A, host: 'a.test' }), log: () => {}, dht: () => null, taken: () => false, deliverIn: () => 'queued' })
  assert.deepEqual(again.list().map(l => l.name), ['bob.link'])
  // one whose certificate isn't the key it names is dropped
  const d = JSON.parse(fs.readFileSync(file, 'utf8'))
  d.links[0].cert = A.cert
  fs.writeFileSync(file, JSON.stringify(d))
  assert.equal(createLinks({ cfg: /** @type {any} */ ({ dir: a.dir, identity: A, host: 'a.test' }), log: () => {}, dht: () => null, taken: () => false, deliverIn: () => 'queued' }).list().length, 0)
  // without the DHT, linking says what's needed
  await assert.rejects(again.start({ name: 'carol' }), /needs the DHT/)
  await again.stop()
})
