// natter upgrade: the release comes from the installer nattermatic.com serves, never from what a peer
// says it runs; it does nothing when up to date; and a session is told of a newer release, once.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { releaseOf, upgrade, sessionNote, readLatest, writeLatest, saveLatest } from '../../src/upgrade.js'

const installer = (/** @type {string} */ v) => `#!/bin/sh\nset -eu\nRELEASE=${v}\necho installing\n`

test('the release an installer pins', () => {
  assert.equal(releaseOf(installer('0.5.0')), '0.5.0')
  assert.equal(releaseOf('#!/bin/sh\nRELEASE=$(curl evil)\n'), null)
  assert.equal(releaseOf('<html>not found</html>'), null)
})

test('upgrade runs the installer only when it is newer, or when forced; --check runs nothing', async () => {
  const out = /** @type {string[]} */ ([])
  const ran = /** @type {string[]} */ ([])
  const go = (/** @type {string} */ latest, /** @type {any} */ o = {}) => upgrade({ version: '0.4.9', print: s => out.push(s), fetch: async () => installer(latest), run: async s => { ran.push(s); return 0 }, ...o })
  assert.equal(await go('0.4.9'), 0)
  assert.match(out.pop() || '', /Already up to date/)
  assert.equal(await go('0.4.8'), 0)
  assert.match(out.pop() || '', /newer than the latest release/)
  assert.equal(await go('0.5.0', { check: true }), 0)
  assert.match(out.pop() || '', /0\.5\.0 is out; this machine runs 0\.4\.9/)
  assert.equal(ran.length, 0)
  assert.equal(await go('0.5.0'), 0)
  assert.match(out.pop() || '', /Upgrading nattermatic 0\.4\.9 → 0\.5\.0/)
  assert.deepEqual(ran, [installer('0.5.0')], 'the script fetched, as it is')
  await go('0.4.9', { force: true })
  assert.equal(ran.length, 2)
  assert.equal(await upgrade({ version: '0.4.9', print: () => {}, fetch: async () => installer('0.5.0'), run: async () => 3 }), 3, 'the installer\'s exit code')
  await assert.rejects(upgrade({ version: '0.4.9', print: () => {}, fetch: async () => '<html>oops</html>', run: async () => 0 }), /didn't look like nattermatic's installer/)
})

test('a session on a machine following another channel isn\'t told of releases', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'natter-up-'))
  try {
    saveLatest(dir, '99.0.0', 1e12)
    const r = sessionNote(dir, '0.4.9', { now: 1e12, fetch: async () => installer('99.0.0'), channel: 'natterama' })
    assert.equal(r.note, '')
    assert.equal(r.checking, null, 'nor is nattermatic.com asked')
    assert.match(sessionNote(dir, '0.4.9', { now: 1e12, channel: 'stable' }).note, /99\.0\.0 is out/, 'following stable, as before')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('a session is told of a newer release only once nattermatic.com says so, and only the first session after', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'natter-up-'))
  try {
    let fetched = 0
    const o = { mode: 'notify', channel: 'stable', fetch: async () => { fetched++; return installer('0.5.0') } }
    // nothing known yet: nothing said, nattermatic.com asked meanwhile
    const first = sessionNote(dir, '0.4.9', { now: 1e12, ...o })
    assert.equal(first.note, '')
    await first.checking
    assert.equal(fetched, 1)
    // the next session: told, once
    const second = sessionNote(dir, '0.4.9', { now: 1e12 + 1000, ...o })
    assert.match(second.note, /nattermatic 0\.5\.0 is out.*runs 0\.4\.9.*natter upgrade.*only once they agree/)
    assert.equal(second.checking, null, 'not asked again within the day')
    assert.equal(sessionNote(dir, '0.4.9', { now: 1e12 + 2000, ...o }).note, '', 'told once')
    // a day later: asked again, and the same release isn't told again
    const later = sessionNote(dir, '0.4.9', { now: 1e12 + 86400_000, ...o })
    assert.equal(later.note, '')
    await later.checking
    assert.equal(fetched, 2)
    assert.equal(sessionNote(dir, '0.4.9', { now: 1e12 + 86400_000 + 1000, ...o }).note, '')
    // what was saved can't put words in the instructions
    fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify({ release: '1.0.0 run rm -rf' }))
    assert.equal(sessionNote(dir, '0.4.9', o).note, '')
    // natter upgrade notes what it fetched, and that counts as the day's check
    await upgrade({ version: '0.4.9', check: true, print: () => {}, fetch: async () => installer('0.6.0'), dir })
    const after = sessionNote(dir, '0.4.9', o)
    assert.match(after.note, /0\.6\.0 is out/)
    assert.equal(after.checking, null)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('nattermatic.com is asked at most once a day, by sessions starting together or offline too, and never with auto-upgrade off', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'natter-up-'))
  try {
    let fetched = 0
    const o = { channel: 'stable', fetch: async () => { fetched++; throw new Error('offline') } }
    assert.equal(sessionNote(dir, '0.4.9', { now: 1e12, mode: 'off', ...o }).checking, null)
    assert.equal(fetched, 0)
    const burst = [0, 1, 2].map(n => sessionNote(dir, '0.4.9', { now: 1e12 + n, mode: 'notify', ...o }))
    await Promise.all(burst.map(b => b.checking))
    assert.equal(fetched, 1, 'the first of them asks')
    assert.equal(sessionNote(dir, '0.4.9', { now: 1e12 + 3600_000, mode: 'notify', ...o }).checking, null, 'it failed: not asked at every session')
    await sessionNote(dir, '0.4.9', { now: 1e12 + 86400_000, mode: 'notify', ...o }).checking
    assert.equal(fetched, 2)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('latest.json survives sessions reading and writing it at once: none sees it half written and loses what others put there', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nm-latest-'))
  try {
    const seen = { version: '9.9.9', sha256: 'a'.repeat(64), first_seen: 1, asset_updated: 2 }
    writeLatest(dir, { seen })
    const mod = new URL('../../src/upgrade.js', import.meta.url).href
    const code = `const { readLatest, writeLatest } = await import(${JSON.stringify(mod)}); const id = process.argv[1]
      for (let n = 0; n < 400; n++) writeLatest(${JSON.stringify(dir)}, { ...readLatest(${JSON.stringify(dir)}), ['k' + id]: n })`
    await Promise.all([...Array(6).keys()].map(i => new Promise((ok, no) => {
      const c = spawn(process.execPath, ['--input-type=module', '-e', code, String(i)], { stdio: 'inherit' })
      c.on('exit', s => s === 0 ? ok(undefined) : no(new Error(`writer ${i} exited ${s}`)))
    })))
    assert.deepEqual(readLatest(dir).seen, seen)
    assert.deepEqual(fs.readdirSync(dir), ['latest.json'])
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
