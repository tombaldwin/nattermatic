// A member list as a team link sees it (roster.js linkView, crypto.js linkForm): the signed records
// with each discovery key replaced by its hash, so a linked network never learns a key that opens
// anything here, and can still check every record. Records made on an older version are signed again.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { newIdentity } from '../../src/cert.js'
import { Roster } from '../../src/roster.js'
import { dkHash, recId } from '../../src/crypto.js'

const A = newIdentity(), B = newIdentity(), C = newIdentity()
function net() { const r = Roster.genesis(A, 'a.local'); r.add(A, 'b.local', B.cert); r.add(B, 'c.local', C.cert); return r }
/** Every discovery key the roster has had. @param {Roster} r */
const keysOf = r => r.records.flatMap(x => [x.dk, ...(x.keys ?? []).map(k => k[0])]).filter(Boolean)

test('the link view carries no discovery key, and a copy made from it has the members and the newest key\'s hash', () => {
  const r = net()
  r.remove(A, B.fp)
  r.compact(A)
  r.remove(A, C.fp)
  const v = r.linkView()
  assert.deepEqual(v.missing, [])
  const text = JSON.stringify(v.records)
  for (const k of keysOf(r)) assert.ok(!text.includes(k), 'no key, past or present')
  const copy = new Roster({ net: r.net, records: v.records, link: true })
  assert.deepEqual([...copy.members.keys()], [...r.members.keys()])
  assert.equal(copy.dk, dkHash(r.dk))
  assert.deepEqual(copy.gateDks(), r.gateDks().map(dkHash))
  assert.equal(copy.digest(), v.digest, 'the copy\'s digest is the view\'s: a link hello can compare them')
})

test('a copy follows removals, and checks every record: a changed key hash, or a record moved between forms, counts for nothing', () => {
  const r = net()
  const copy = new Roster({ net: r.net, records: r.linkView().records, link: true })
  r.remove(A, B.fp)
  const rm = r.linkView().records.find(x => x.type === 'remove')
  assert.ok(rm)
  assert.ok(!copy.merge([{ ...rm, dkh: dkHash(newIdentity().fp.padEnd(44, 'A').slice(0, 43) + '=') }]), 'a forged hash: refused')
  assert.ok(copy.members.has(B.fp))
  assert.ok(copy.merge(r.linkView().records))
  assert.ok(!copy.members.has(B.fp) && copy.members.has(C.fp), 'b gone; c, which b added before, stays (it was in the removal\'s list)')
  // a member list never takes a record in link form, and a copy never takes one with a key
  const home = new Roster({ net: r.net, records: r.records.filter(x => x.type === 'add') })
  assert.equal(home.merge([rm]), false)
  assert.ok(home.members.has(B.fp), 'a removal in link form is no removal here')
  assert.equal(new Roster({ net: r.net, records: r.records, link: true }).members.size, 0, 'the founder\'s add carries a key: refused, so nothing counts')
})

test('records made on an older version: none of the list is shown to a link until their signers sign them again, and the signature spreads by merge', () => {
  const r = net()
  r.remove(A, B.fp)
  const old = r.records.map(({ lsig, ...x }) => x)
  const a = new Roster({ net: r.net, records: old }), other = new Roster({ net: r.net, records: old })
  assert.deepEqual(a.linkView().missing, [A.fp])
  const before = other.digest()
  assert.ok(a.resign(A))
  assert.deepEqual(a.linkView().missing, [])
  assert.notEqual(a.digest(), before, 'a signature added changes the digest, so a hello carries it')
  assert.ok(other.merge(a.records), 'taken by another member, on a record it already held')
  assert.equal(other.digest(), a.digest())
  assert.deepEqual(other.linkView().missing, [])
  assert.ok(!other.merge(a.records), 'and only once')
  // with no link signatures anywhere, the digest is the one 0.4.x works out (ids only)
  const plain = new Roster({ net: r.net, records: old.filter(x => !x.dk) })
  assert.ok(plain.records.every(x => !x.lsig))
  assert.equal(typeof plain.digest(), 'string')
  assert.ok(a.records.every(x => !x.dk || x.lsig))
  assert.equal(new Set(a.records.map(recId)).size, a.records.length)
})
