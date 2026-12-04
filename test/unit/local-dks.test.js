// A client reads the discovery keys that open its node from the roster on disk, replaying it only when
// the file has changed. One process can hold clients for several homes (a test, or a harness holding one
// per node): each home keeps its own keys, so clients taking turns don't replay each other's roster.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { newIdentity } from '../../src/cert.js'
import { Roster, DK_GRACE_MS } from '../../src/roster.js'
import { Local } from '../../src/local.js'
import { rosterPath } from '../../src/config.js'
import crypto from 'node:crypto'
import { gateOk, gateTags } from '../../src/crypto.js'

test('clients for two homes in one process: each roster is replayed once, and again only when it changes', () => {
  const homes = ['a', 'b'].map(h => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `natter-dks-${h}-`))
    const id = newIdentity()
    const r = Roster.genesis(id, `${h}.local`)
    r.file = rosterPath(dir)
    r.save()
    return { dir, id, roster: r, local: new Local({ identity: id, port: 1, dir }) }
  })
  const load = Roster.load
  let loads = 0
  Roster.load = file => { loads++; return load(file) }
  try {
    for (let i = 0; i < 5; i++) for (const h of homes) assert.deepEqual(h.local.opts({ path: '/x' }).dks, h.roster.tagDks(), 'each client gets its own home\'s keys')
    assert.equal(loads, 2, 'one replay per home, however the requests interleave')
    // a change heard elsewhere rewrites a's roster: a's client reads it again, b's doesn't
    const [a] = homes
    a.roster.add(a.id, 'c.local', newIdentity().cert)
    a.roster.save()
    fs.utimesSync(a.roster.file, new Date(), new Date(Date.now() + 5000))
    for (const h of homes) h.local.opts({ path: '/x' })
    assert.equal(loads, 3)
  } finally {
    Roster.load = load
    for (const h of homes) fs.rmSync(h.dir, { recursive: true, force: true })
  }
})

test('a long-lived client keeps opening its node as keys leave their grace period, the roster file unchanged', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'natter-dks-grace-'))
  const real = Date.now
  try {
    const f = newIdentity(), ids = Array.from({ length: 4 }, newIdentity)
    const r = Roster.genesis(f, 'f.local')
    for (const [i, id] of ids.entries()) r.add(f, `m${i}.local`, id.cert)
    for (const id of ids) r.remove(f, id.fp)          // four removals: five keys, all in grace
    r.file = rosterPath(dir)
    r.save()
    const local = new Local({ identity: f, port: 1, dir })
    const ekm = crypto.randomBytes(32)
    assert.ok(gateOk(r.gateDks(), ekm, gateTags(local.opts({ path: '/x' }).dks, ekm)), 'today')
    // past the grace period nothing has changed on disk: the node's gate takes the current key only
    const later = real() + DK_GRACE_MS + 60_000
    Date.now = () => later
    assert.deepEqual(r.gateDks(later), [r.dk])
    assert.ok(gateOk(r.gateDks(later), ekm, gateTags(local.opts({ path: '/x' }).dks, ekm)), 'still opened (tagging the oldest four, worked out once, was shut out)')
  } finally {
    Date.now = real
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
