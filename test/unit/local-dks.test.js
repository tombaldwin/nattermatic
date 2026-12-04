// A client reads the discovery keys that open its node from the roster on disk, replaying it only when
// the file has changed. One process can hold clients for several homes (a test, or a harness holding one
// per node): each home keeps its own keys, so clients taking turns don't replay each other's roster.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { newIdentity } from '../../src/cert.js'
import { Roster } from '../../src/roster.js'
import { Local } from '../../src/local.js'
import { rosterPath } from '../../src/config.js'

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
    for (let i = 0; i < 5; i++) for (const h of homes) assert.deepEqual(h.local.opts({ path: '/x' }).dks, h.roster.gateDks(), 'each client gets its own home\'s keys')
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
