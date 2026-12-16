// Sealed messages: a message for another machine is sealed to that machine's key, so the members
// holding copies of it while it's off can't read it. Only a machine that has said it opens sealed
// messages is sent one; while a machine hasn't said, its mail waits on the sender and no copy goes
// anywhere. See docs/design/sealed-messages.md.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { newIdentity } from '../../src/cert.js'
import { Roster } from '../../src/roster.js'
import { seal, unseal, isSealed, signEnvelope, SEAL_PREFIX, MAX_SEALED_TEXT } from '../../src/crypto.js'
import { openStore, queries } from '../../src/store.js'
import { createPeers } from '../../src/peers.js'
import { createMessages, MAX_MSG } from '../../src/messages.js'

const SECRET = 'the staging password is hunter2'
const settle = () => new Promise(r => setTimeout(r, 20))

/**
 * Three machines, a.test, b.test and c.test, each with a store of its own, joined by a pretend network:
 * `online` says which answer. `says` is what each says it runs, in its hello.
 */
function network() {
  const ids = { 'a.test': newIdentity(), 'b.test': newIdentity(), 'c.test': newIdentity() }
  const roster = Roster.genesis(ids['a.test'], 'a.test')
  roster.add(ids['a.test'], 'b.test', ids['b.test'].cert)
  roster.add(ids['a.test'], 'c.test', ids['c.test'].cert)
  const online = new Set(['a.test', 'b.test', 'c.test'])
  /** @type {Record<string, { version: string, seal: number }>} */
  const says = { 'a.test': { version: '0.6.0', seal: 1 }, 'b.test': { version: '0.6.0', seal: 1 }, 'c.test': { version: '0.6.0', seal: 1 } }
  let clock = 1_700_000_000_000
  const now = () => clock
  /** @type {Record<string, ReturnType<typeof node>>} */
  const nodes = {}

  /** @param {'a.test' | 'b.test' | 'c.test'} host */
  function node(host) {
    const me = ids[host]
    const cfg = /** @type {any} */ ({ host, port: 7777, routes: {}, peers: [], maxWaiting: 2000, maxStoreBytes: 1 << 30, ttlMs: 7 * 86400_000 })
    const db = openStore(':memory:')
    const q = queries(db)
    const selfAliases = new Set()
    const isSelf = (/** @type {string} */ h) => h === host || selfAliases.has(h)
    const member = (/** @type {string} */ h) => { const m = roster.byHost.get(h); return m && m.fp !== me.fp ? m : undefined }
    const msgRow = (/** @type {string} */ id) => /** @type {any} */ (q.get.get(id))
    /** @type {Map<string, { version: string, seal: number }>} what this machine has heard each other one runs */
    const heard = new Map()
    const peerRow = (/** @type {string} */ h) => member(h) ? /** @type {any} */ ({ host: h, addr: null, last_seen: now(), configured: 0, alias_of: null, version: heard.get(h)?.version ?? null, seal: heard.get(h)?.seal ?? null }) : undefined
    const allPeers = () => /** @type {any[]} */ ([...roster.byHost.keys()].filter(h => h !== host && online.has(h)).map(peerRow))
    /** The other machine's /v1/deliver, as node.js answers it. @param {string} to @param {any} d */
    function deliverTo(to, d) {
      const them = nodes[to]
      /** @type {Record<string, string>} */
      const results = {}
      const unknown = [], full = [], rekeyed = []
      const mine = new Set(d.mine || [])
      for (const e of d.messages) {
        const st = them.messages.accept(e, undefined, mine.has(e.id) ? host : undefined, me.fp)
        if (st === 'unknown-sender') unknown.push(e.id)
        else if (st === 'full') full.push(e.id)
        else if (st === 'rekeyed') rekeyed.push(e.id)
        else if (st) results[e.id] = st
      }
      return { results, unknown, full, rekeyed }
    }
    const call = async (/** @type {string} */ to, /** @type {string} */ _m, /** @type {string} */ path, /** @type {any} */ body) => {
      if (!online.has(to)) throw new Error(`${to} is off`)
      if (path === '/v1/deliver') return deliverTo(to, body)
      throw new Error(path)
    }
    const hello = async (/** @type {string} */ to) => { if (!online.has(to)) return `${to} is off`; heard.set(to, says[to]); return null }
    const peers = createPeers(/** @type {any} */ ({
      cfg, me, roster, q, peerRow, allPeers, now, log: () => {}, isSelf, member,
      removedHost: () => false, adoptSelfAlias: () => false, mergeRoster: () => false, kick: () => {},
    }))
    const messages = createMessages(/** @type {any} */ ({
      cfg, q, roster, me, now, log: () => {}, tx: (/** @type {() => void} */ f) => f(), msgRow, isSelf, member, peerRow, allPeers,
      selfAliases, adoptSelfAlias: () => false, hub: { pump() {}, awake: () => false, status: () => 'queued for its session' },
      call, hello, resolveName: async () => null,
      notMember: peers.notMember, nameOf: peers.nameOf, contested: peers.contested, knownPeers: peers.knownPeers,
    }))
    /** Every byte this machine has stored of messages, as text. */
    const everything = () => JSON.stringify(db.prepare(`SELECT * FROM messages`).all())
    const rows = () => /** @type {any[]} */ (db.prepare(`SELECT * FROM messages ORDER BY rowid`).all())
    const log = () => /** @type {any[]} */ (q.logNewest.all('', '', '', 50))
    const history = (/** @type {string} */ name) => /** @type {any[]} */ (q.history.all(name, 50)).map(r => r.text ?? r.body)
    return { host, me, db, q, messages, heard, selfAliases, everything, rows, log, history }
  }
  for (const h of /** @type {const} */ (['a.test', 'b.test', 'c.test'])) nodes[h] = node(h)
  return { ids, roster, online, says, nodes, now, a: nodes['a.test'], b: nodes['b.test'], c: nodes['c.test'], tick: (/** @type {number} */ ms) => { clock += ms } }
}

test('a message for a machine that opens sealed messages is sealed for it: a machine holding a copy while it is off can\'t read it, and it opens there', async () => {
  const n = network()
  n.a.heard.set('b.test', n.says['b.test'])
  n.online.delete('b.test')
  const sent = await n.a.messages.localSend({ from: 'web', to: 'api@b.test', body: SECRET })
  assert.match(sent.status, /unreachable.*also offering copies/)
  await settle()
  const held = n.c.rows()
  assert.equal(held.length, 1)
  assert.equal(held[0].role, 'held')
  assert.ok(isSealed(held[0].body), 'c holds it sealed')
  assert.ok(!n.c.everything().includes('hunter2'), 'nothing c stored has the text in it')
  assert.equal(n.a.log()[0].body, SECRET, 'the sender\'s natter log shows the text')
  // b comes back, and c hands its copy over (once its next try is due: it tried as the copy came)
  n.online.add('b.test')
  n.tick(60_000)
  n.c.messages.flush()
  await settle()
  assert.deepEqual(n.b.history('api'), [SECRET], 'b opens it for its session')
  assert.equal(n.b.log()[0].body, SECRET, 'and its natter log shows the text')
  assert.equal(n.c.rows()[0].state, 'forwarded')
  assert.equal(n.c.rows()[0].body, '', 'c keeps nothing of it once handed over')
  // the sender's own copy goes too: b has it already, and says so (not refused as a different message)
  n.tick(5 * 60_000)
  n.a.messages.flush()
  await settle()
  const mine = n.a.rows()[0]
  assert.equal(mine.state, 'forwarded', mine.last_error)
  assert.equal(n.a.log()[0].body, SECRET, 'the text is still in the sender\'s log after it went')
  assert.equal(mine.body, '', 'what went over the wire isn\'t kept as well')
  assert.equal(n.b.history('api').length, 1, 'shown once')
})

test('a direct send that arrives sealed says nothing about sealing (its wire body is gone by the time the answer is written)', async () => {
  const n = network()
  n.a.heard.set('b.test', n.says['b.test'])
  const sent = await n.a.messages.localSend({ from: 'web', to: 'api@b.test', body: SECRET })
  assert.match(sent.status, /stored on b\.test/)
  assert.doesNotMatch(sent.status, /not sealed/)
  assert.equal(n.a.rows()[0].body, '', 'wiped once handed over')
  assert.deepEqual(n.b.history('api'), [SECRET])
})

test('while it isn\'t known whether a machine opens sealed messages, its mail waits on the sender and no copy goes to another machine', async () => {
  const n = network()
  n.online.delete('b.test')
  const sent = await n.a.messages.localSend({ from: 'web', to: 'api@b.test', body: SECRET })
  assert.match(sent.status, /unreachable \(b\.test is off; it hasn't said yet whether it can open sealed messages.*no copies go to other machines/)
  await settle()
  assert.equal(n.c.rows().length, 0, 'no copy went to c')
  assert.equal(n.a.rows()[0].sig, '', 'not signed yet: nothing has seen it')
  // b comes back: a asks it first, then seals for it
  n.online.add('b.test')
  n.tick(60_000)
  n.a.messages.flush()
  await settle()
  assert.equal(n.a.rows()[0].state, 'forwarded', n.a.rows()[0].last_error)
  assert.deepEqual(n.b.history('api'), [SECRET])
  assert.ok(isSealed(/** @type {any} */ (n.b.db.prepare(`SELECT body FROM messages`).get()).body), 'b received it sealed')
})

test('a machine that says it runs a version that can\'t open sealed messages is sent them as they are, and the sender is told', async () => {
  const n = network()
  n.says['b.test'] = { version: '0.5.0', seal: 0 }
  const sent = await n.a.messages.localSend({ from: 'web', to: 'api@b.test', body: SECRET })
  assert.match(sent.status, /stored on b\.test.*not sealed: b\.test runs nattermatic 0\.5\.0.*upgrade it/)
  assert.deepEqual(n.b.history('api'), [SECRET])
  assert.ok(!isSealed(/** @type {any} */ (n.b.db.prepare(`SELECT body FROM messages`).get()).body))
})

test('what a session sends: at most as much as seals within an envelope, and never starting as a sealed body does', async () => {
  const n = network()
  n.a.heard.set('b.test', n.says['b.test'])
  await assert.rejects(n.a.messages.localSend({ from: 'web', to: 'api@b.test', body: 'x'.repeat(MAX_SEALED_TEXT + 1) }), /too large \(max 48000 bytes\)/)
  await n.a.messages.localSend({ from: 'web', to: 'api@b.test', body: 'x'.repeat(MAX_SEALED_TEXT) })
  assert.equal(n.b.history('api')[0].length, MAX_SEALED_TEXT, 'the most there can be seals and arrives')
  await n.a.messages.localSend({ from: 'web', to: 'api@b.test', body: `${SEAL_PREFIX}not really` })
  assert.equal(n.b.history('api')[0], `�seal1:not really`, 'a leading U+0001 is replaced, here and on its way')
})

test('a sealed body that won\'t open is refused, and one sealed for a key the machine had before it rejoined says so to the sender', async () => {
  const n = network()
  const A = n.ids['a.test'], B = n.ids['b.test']
  const head = { id: crypto.randomUUID(), from: 'web@a.test', to: 'api@b.test', sent_at: n.now(), expires_at: n.now() + 60_000 }
  const env = (/** @type {string} */ body, key = A.key) => ({ ...head, id: crypto.randomUUID(), body, sig: signEnvelope(key, { ...head, body }) })
  const bPub = crypto.createPublicKey(B.cert)
  // for b's key as it was: b has rejoined with another
  const old = newIdentity()
  const forOld = { ...head, id: crypto.randomUUID() }
  const sealedOld = seal(forOld, SECRET, A.fp, crypto.createPublicKey(old.cert), old.fp)
  assert.equal(n.b.messages.accept({ ...forOld, body: sealedOld, sig: signEnvelope(A.key, { ...forOld, body: sealedOld }) }), 'rekeyed')
  // a plain body made to look sealed, by a sender on an older version (its own message is all it spoils)
  assert.equal(n.b.messages.accept(env(`${SEAL_PREFIX}AAAA`)), null)
  // sealed for b, but in another envelope than the one it was sealed in
  const other = { ...head, id: crypto.randomUUID() }
  const lifted = seal(other, SECRET, A.fp, bPub, B.fp)
  assert.equal(n.b.messages.accept(env(lifted)), null)
  // sealed by c, signed by a: c can't pass its own sealed text off as a's
  const C = n.ids['c.test']
  const h2 = { ...head, id: crypto.randomUUID() }
  const byC = seal(h2, SECRET, C.fp, bPub, B.fp)
  assert.equal(n.b.messages.accept({ ...h2, body: byC, sig: signEnvelope(A.key, { ...h2, body: byC }) }), null)
  assert.equal(n.b.rows().length, 0, 'none of them stored')
  // and the sender is told it was sealed for b's old key, not that it was malformed (as b would
  // answer if a's idea of b's key were out of date)
  n.a.heard.set('b.test', n.says['b.test'])
  n.b.messages.accept = () => 'rekeyed'
  const sent = await n.a.messages.localSend({ from: 'web', to: 'api@b.test', body: 'hello' })
  assert.match(sent.status, /FAILED: sealed for the key b\.test had before it rejoined the network/)
})

test('a copy held for a name that turns out to be this machine\'s is opened then', async () => {
  const n = network()
  const A = n.ids['a.test'], B = n.ids['b.test']
  const head = { id: crypto.randomUUID(), from: 'web@a.test', to: 'api@desk.ts.net', sent_at: n.now(), expires_at: n.now() + 60_000 }
  const body = seal(head, SECRET, A.fp, crypto.createPublicKey(B.cert), B.fp)
  assert.equal(n.b.messages.accept({ ...head, body, sig: signEnvelope(A.key, { ...head, body }) }), 'held', 'not a name b knows as its own yet')
  n.b.selfAliases.add('desk.ts.net')
  n.b.messages.takeIn('desk.ts.net')
  assert.deepEqual(n.b.history('api'), [SECRET])
})

test('seal and unseal: what is checked, and that nothing makes unseal throw', () => {
  const A = newIdentity(), B = newIdentity()
  const bPub = crypto.createPublicKey(B.cert)
  const m = { id: 'm1', from: 'web@a.test', to: 'api@b.test', sent_at: 1, expires_at: 2 }
  const s = seal(m, 'héllo ✓', A.fp, bPub, B.fp)
  assert.deepEqual(unseal(m, s, A.fp, B.key, B.fp), { text: 'héllo ✓' })
  for (const k of /** @type {const} */ (['id', 'from', 'to', 'sent_at', 'expires_at'])) {
    assert.deepEqual(unseal({ ...m, [k]: k.endsWith('_at') ? 3 : 'other@x' }, s, A.fp, B.key, B.fp), { error: 'bad' }, `bound to ${k}`)
  }
  assert.deepEqual(unseal(m, s, B.fp, B.key, B.fp), { error: 'bad' }, 'bound to the sender')
  assert.deepEqual(unseal(m, s, A.fp, A.key, A.fp), { error: 'rekeyed' }, 'for another key')
  // flip a byte anywhere after the key id
  const raw = Buffer.from(s.slice(SEAL_PREFIX.length), 'base64url')
  for (const at of [9, 70, 80, 100, raw.length - 1]) {
    const t = Buffer.from(raw); t[at] ^= 1
    assert.deepEqual(unseal(m, SEAL_PREFIX + t.toString('base64url'), A.fp, B.key, B.fp), { error: 'bad' }, `byte ${at}`)
  }
  // a point not on the curve
  const off = Buffer.from(raw); off.fill(7, 9, 9 + 64)
  assert.deepEqual(unseal(m, SEAL_PREFIX + off.toString('base64url'), A.fp, B.key, B.fp), { error: 'bad' })
  for (const junk of [SEAL_PREFIX, `${SEAL_PREFIX}!!!`, `${SEAL_PREFIX}AAAA`, SEAL_PREFIX + raw.subarray(0, 120).toString('base64url'), 'plain']) {
    assert.deepEqual(unseal(m, junk, A.fp, B.key, B.fp), { error: 'bad' }, JSON.stringify(junk.slice(0, 20)))
  }
  // lengths are padded: a short notice and a shorter one look the same
  assert.equal(seal(m, 'x', A.fp, bPub, B.fp).length, seal(m, 'y'.repeat(200), A.fp, bPub, B.fp).length)
  // the most there can be fits in an envelope
  assert.ok(Buffer.byteLength(seal(m, 'x'.repeat(MAX_SEALED_TEXT), A.fp, bPub, B.fp)) <= MAX_MSG)
  assert.throws(() => seal(m, 'x'.repeat(MAX_SEALED_TEXT + 1), A.fp, bPub, B.fp), /too long to seal/)
})

test('the store: a sent message keeps its text apart from what went over the wire, and both go when the store is full', () => {
  const q = queries(openStore(':memory:'))
  q.insert.run('s', 'me@a', 'b@h', 'h', 'b', 'wire', 1, 9e12, '', 'outbox', 'pending', 0, 1)
  q.setText.run('the text', 's')
  assert.equal(q.sign.run('sealed', 'sig', 's').changes, 1)
  assert.equal(q.sign.run('again', 'sig2', 's').changes, 0, 'signed once')
  q.forwarded.run(2, 's')
  let r = /** @type {any} */ (q.get.get('s'))
  assert.deepEqual([r.body, r.text], ['', 'the text'])
  assert.equal(/** @type {any} */ (q.logNewest.all('', '', '', 5))[0].body, 'the text')
  assert.equal(q.dropSentText.run(10).changes, 1)
  r = /** @type {any} */ (q.get.get('s'))
  assert.deepEqual([r.body, r.text], ['', null])
  assert.equal(q.dropSentText.run(10).changes, 0, 'nothing left to wipe')
})

test('after an upgrade, a machine last heard from by a version that kept no word on sealing is asked again before anything is written for it', async () => {
  const n = network()
  n.a.heard.set('b.test', { version: '0.6.0', seal: /** @type {any} */ (null) })     // as a 0.5.0 database upgrades
  n.online.delete('b.test')
  const sent = await n.a.messages.localSend({ from: 'web', to: 'api@b.test', body: SECRET })
  assert.match(sent.status, /hasn't said yet whether it can open sealed messages/)
  assert.doesNotMatch(sent.status, /not sealed/)
  await settle()
  assert.equal(n.c.rows().length, 0, 'no copy went to c')
  n.online.add('b.test')
  n.tick(60_000)
  n.a.messages.flush()
  await settle()
  assert.ok(isSealed(/** @type {any} */ (n.b.db.prepare(`SELECT body FROM messages`).get()).body), 'asked, then sealed')
  assert.deepEqual(n.b.history('api'), [SECRET])
})

test('the forwarding loop never hands a holder a copy it couldn\'t seal: one for a machine not heard from stays on the sender', async () => {
  const n = network()
  n.online.delete('b.test')
  await n.a.messages.localSend({ from: 'web', to: 'api@b.test', body: SECRET })
  n.tick(60_000)
  n.a.messages.flush()
  await settle()
  await n.a.messages.replicate('b.test', n.a.rows())
  await settle()
  assert.equal(n.c.rows().length, 0, 'nothing reached c, by any path')
  assert.equal(n.a.rows()[0].sig, '')
  assert.match(n.a.rows()[0].last_error, /hasn't (said|answered)/)
})

test('a copy held here that its sender then says is for this machine (a name of its) is opened then', () => {
  const n = network()
  const A = n.ids['a.test'], B = n.ids['b.test']
  const head = { id: crypto.randomUUID(), from: 'web@a.test', to: 'api@desk.ts.net', sent_at: n.now(), expires_at: n.now() + 60_000 }
  const body = seal(head, SECRET, A.fp, crypto.createPublicKey(B.cert), B.fp)
  const e = { ...head, body, sig: signEnvelope(A.key, { ...head, body }) }
  assert.equal(n.b.messages.accept(e, undefined, undefined, n.ids['c.test'].fp), 'held', 'from c, a copy for a name b doesn\'t know')
  assert.equal(n.b.messages.accept(e, undefined, 'a.test', A.fp), 'queued', 'a says desk.ts.net is b')
  assert.deepEqual(n.b.history('api'), [SECRET])
})

test('a message the recipient says was sealed for its previous key fails at the sender, saying so, from the forwarding loop too', async () => {
  const n = network()
  n.a.heard.set('b.test', n.says['b.test'])
  n.online.delete('b.test')
  await n.a.messages.localSend({ from: 'web', to: 'api@b.test', body: 'hello' })
  n.b.messages.accept = () => 'rekeyed'
  n.online.add('b.test')
  n.tick(60_000)
  n.a.messages.flush()
  await settle()
  const r = n.a.rows()[0]
  assert.equal(r.state, 'failed')
  assert.match(r.last_error, /sealed for the key b\.test had before it rejoined/)
})
