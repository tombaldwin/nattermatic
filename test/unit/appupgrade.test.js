// Upgrading the app from the app (appupgrade.js): what's installed is decided and checked on this
// machine, never by a peer; the 24-hour wait is for the same file; a node that doesn't stay up is
// undone, store and all; a crash part way is finished. Real files and a real store in a temporary
// folder; GitHub, codesign, spctl and the node are stood in for.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { parseRelease, notarized, decide, inWindow, appUpgrade, undoLast, recover, readJournal, undo, REQUIREMENT, SOAK_MS } from '../../src/appupgrade.js'
import { createAutoUpgrade } from '../../src/autoupgrade.js'
import { readLatest, writeLatest, sessionNote } from '../../src/upgrade.js'
import { VERSION } from '../../src/config.js'

const REPO_URL = 'https://github.com/tombaldwin/nattermatic/releases/download'
const ghRelease = (/** @type {string} */ v, /** @type {any} */ o = {}) => ({
  tag_name: `v${v}`, draft: false, prerelease: false, published_at: new Date(o.published ?? 0).toISOString(),
  assets: [
    { name: 'nattermatic-macos-arm64.zip', browser_download_url: `${REPO_URL}/v${v}/nattermatic-macos-arm64.zip`, size: 10 },
    { name: `nattermatic-${v}-macos-arm64.zip`, browser_download_url: `${REPO_URL}/v${v}/nattermatic-${v}-macos-arm64.zip`, size: 40e6, updated_at: new Date(o.updated ?? o.published ?? 0).toISOString(), ...(o.digest ? { digest: o.digest } : {}) },
  ],
  ...o.extra,
})

test('GitHub\'s answer is read strictly: a plain tag, no draft or pre-release, the versioned app at its own URL', () => {
  const r = parseRelease(ghRelease('0.7.0', { published: 1000, updated: 2000, digest: `sha256:${'a'.repeat(64)}` }))
  assert.deepEqual(r, { version: '0.7.0', published: 1000, url: `${REPO_URL}/v0.7.0/nattermatic-0.7.0-macos-arm64.zip`, size: 40e6, updated: 2000, digest: 'a'.repeat(64) })
  assert.throws(() => parseRelease(ghRelease('0.7.0', { extra: { tag_name: 'v0.7.0-rc.1' } })), /plain version tag/)
  assert.throws(() => parseRelease(ghRelease('0.7.0', { extra: { prerelease: true } })), /pre-release/)
  assert.throws(() => parseRelease(ghRelease('0.7.0', { extra: { draft: undefined } })), /draft/)
  const moved = ghRelease('0.7.0')
  moved.assets[1].browser_download_url = 'https://evil.example/nattermatic-0.7.0-macos-arm64.zip'
  assert.throws(() => parseRelease(moved), /has no nattermatic-0\.7\.0-macos-arm64\.zip/)
  assert.throws(() => parseRelease(ghRelease('0.7.0', { extra: { assets: [] } })), /has no/)
  assert.throws(() => parseRelease(null), /wasn't a release/)
})

test('notarized means spctl accepted it as Notarized Developer ID, not just that it accepted it', () => {
  assert.ok(notarized('/x/nattermatic.app: accepted\nsource=Notarized Developer ID\norigin=Developer ID Application: P (CZ63J37ULN)\n'))
  assert.ok(!notarized('/x/nattermatic.app: accepted\nsource=Developer ID\n'), 'signed, not notarized')
  assert.ok(!notarized('/x/nattermatic.app: accepted\nsource=no usable signature\n'), 'Gatekeeper turned off')
  assert.ok(!notarized('/x/nattermatic.app: rejected\nsource=Notarized Developer ID\n'))
  assert.ok(!notarized('/x/nattermatic.app: accepted\nsource=Notarized Developer ID (user override)\n'))
  assert.match(REQUIREMENT, /^identifier "io\.github\.tombaldwin\.nattermatic" and anchor apple generic and certificate 1\[field\.1\.2\.840\.113635\.100\.6\.2\.6\] and certificate leaf\[field\.1\.2\.840\.113635\.100\.6\.1\.13\] and certificate leaf\[subject\.OU\] = "CZ63J37ULN"$/)
})

test('the requirement compiled in is the one install.sh checks', () => {
  const sh = fs.readFileSync(new URL('../../install.sh', import.meta.url), 'utf8')
  const req = spawnSync('sh', ['-c', `TEAM=CZ63J37ULN; ${/^ {2}REQ=.*$/m.exec(sh)?.[0]}; printf %s "$REQ"`], { encoding: 'utf8' }).stdout
  assert.equal(req, REQUIREMENT)
})

test('what to install, and when: the two sources agree, never older, and automatically only after 24 hours unchanged, at night', () => {
  const rel = parseRelease(ghRelease('0.7.0', { published: 0 }))
  const base = { rel, site: '0.7.0', running: '0.6.1', now: SOAK_MS + 1, night: true }
  assert.deepEqual(decide(base), { go: true, why: '' })
  assert.match(decide({ ...base, site: '0.6.9' }).why, /installing neither/)
  assert.match(decide({ ...base, site: null }).why, /installing neither/)
  assert.match(decide({ ...base, highest: '0.7.2' }).why, /older than 0\.7\.2/, 'a re-pointed latest can\'t take a machine back')
  assert.equal(decide({ ...base, running: '0.7.0' }).current, true)
  assert.equal(decide({ ...base, running: '0.7.0', force: true }).go, true, 'by hand, --force reinstalls')
  assert.equal(decide({ ...base, running: '0.7.0', force: true, auto: true }).go, false, 'never automatically')
  assert.equal(decide({ ...base, running: '0.8.0' }).current, true)
  const auto = { ...base, auto: true, seen: { version: '0.7.0', sha256: 'x', first_seen: 0, asset_updated: 0 } }
  assert.equal(decide(auto).go, true)
  assert.match(decide({ ...auto, seen: { ...auto.seen, first_seen: 10 } }).why, /waiting until it has been for 24 hours/, 'from when this machine first saw it')
  assert.match(decide({ ...auto, seen: null }).why, /24 hours/)
  assert.match(decide({ ...auto, night: false }).why, /waiting for the night/)
  assert.match(decide({ ...auto, failed: '0.7.0' }).why, /undone before/)
  // a machine that joined earlier runs it: no wait, no window, but not with sessions connected
  const soon = { ...auto, seen: null, night: false, hasten: true, saw: '0.7.0' }
  assert.equal(decide(soon).go, true)
  assert.match(decide({ ...soon, sessions: 2 }).why, /2 session\(s\) are connected/)
  assert.match(decide({ ...soon, saw: '0.7.1' }).why, /24 hours/, 'hastened only for the version that machine runs')
  assert.equal(decide({ ...soon, sessions: 2, night: true }).go, true)
  assert.ok(inWindow(new Date(2026, 0, 1, 3, 30)) && !inWindow(new Date(2026, 0, 1, 5, 0)) && !inWindow(new Date(2026, 0, 1, 1, 59)))
})

/**
 * A machine with the app installed, in a temporary folder. A "zip" is a JSON description of the app
 * in it; codesign, spctl and plutil read what the app says of itself; its setup starts its node.
 */
function machine(running = '0.6.1') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'natter-appup-'))
  const dir = path.join(root, 'home'), apps = path.join(root, 'Applications'), app = path.join(apps, 'nattermatic.app')
  fs.mkdirSync(dir); fs.mkdirSync(apps)
  /** @param {string} at @param {any} d */
  const build = (at, d) => {
    fs.mkdirSync(path.join(at, 'Contents', 'MacOS'), { recursive: true })
    fs.writeFileSync(path.join(at, 'Contents', 'app.json'), JSON.stringify(d))
    fs.writeFileSync(path.join(at, 'Contents', 'MacOS', 'nattermatic'), d.version)
    fs.writeFileSync(path.join(at, 'Contents', 'Info.plist'), d.plist ?? d.version)
  }
  build(app, { version: running, proto: 1, sig: true, gk: 'Notarized Developer ID' })
  const db = path.join(dir, 'nattermatic.db')
  const s = new DatabaseSync(db)
  s.exec(`CREATE TABLE m(t TEXT); INSERT INTO m VALUES ('before')`)
  s.close()
  const m = {
    root, dir, apps, app, db, now: 0, sessions: 0,
    /** @type {any} */ api: ghRelease('0.7.0'), site: /** @type {string | null} */ ('0.7.0'),
    /** @type {any} */ zip: { version: '0.7.0', proto: 1, sig: true, gk: 'Notarized Developer ID' },
    downloads: 0, setups: /** @type {string[]} */ ([]),
    /** what the node started by a setup does: 'up', 'never', 'crashes' (a new pid each time) */
    node: { version: running, pid: 1, behaviour: 'up', calls: 0 },
    out: /** @type {string[]} */ ([]),
    appSays: (/** @type {string} */ a = app) => JSON.parse(fs.readFileSync(path.join(a, 'Contents', 'app.json'), 'utf8')),
    rows: () => { const d = new DatabaseSync(db); try { return d.prepare('SELECT t FROM m').all().map(r => r.t) } finally { d.close() } },
  }
  /** @type {import('../../src/appupgrade.js').Deps} */
  const deps = {
    run: (path_, args) => {
      // the system's tools, by full path; the app's own program by its path in the app
      const cmd = path_.startsWith('/usr/') ? path.basename(path_) : path_
      const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' }), no = (stderr = 'no') => ({ status: 1, stdout: '', stderr })
      const said = (/** @type {string} */ a) => JSON.parse(fs.readFileSync(path.join(a, 'Contents', 'app.json'), 'utf8'))
      if (cmd === 'ditto' && args[0] === '-x') { build(path.join(args[3], 'nattermatic.app'), JSON.parse(fs.readFileSync(args[2], 'utf8'))); return ok() }
      if (cmd === 'ditto') { fs.cpSync(args[0], args[1], { recursive: true }); return ok() }
      if (cmd === 'codesign') { assert.equal(args.at(-2), `-R=${REQUIREMENT}`); return said(args.at(-1) ?? '').sig ? ok() : no('code failed to satisfy specified code requirement(s)') }
      if (cmd === 'spctl') return ok(`${args.at(-1)}: accepted\nsource=${said(args.at(-1) ?? '').gk}\n`)
      if (cmd === 'plutil') return ok(fs.readFileSync(args.at(-1) ?? '', 'utf8'))
      if (cmd.endsWith('/Contents/MacOS/nattermatic')) {
        const a = path.resolve(cmd, '..', '..', '..'), d = said(a)
        if (args[0] === 'version') return ok(JSON.stringify({ version: d.version, proto: d.proto }))
        if (args[0] === 'setup') { m.setups.push(d.version); m.node = { version: d.version, pid: m.node.pid + 1, behaviour: d.behaviour ?? 'up', calls: 0 }; if (d.version !== running) { const x = new DatabaseSync(db); x.exec(`INSERT INTO m VALUES ('after')`); x.close() } return ok() }
      }
      throw new Error(`unexpected ${cmd} ${args.join(' ')}`)
    },
    fetchText: async () => JSON.stringify(m.api),
    download: async (_url, file) => { m.downloads++; fs.writeFileSync(file, JSON.stringify(m.zip)) },
    site: async () => m.site,
    health: async () => {
      const n = m.node
      n.calls++
      if (n.behaviour === 'never' && n.version !== running) return null
      if (n.behaviour === 'crashes' && n.version !== running) n.pid++
      return { version: n.version, pid: n.pid }
    },
    sessions: async () => m.sessions,
    holdNode: async fn => fn(),
    proto: 1,
    now: () => m.now,
    sleep: async ms => { m.now += ms },
    print: s => m.out.push(s),
  }
  const go = (/** @type {any} */ o = {}) => appUpgrade({ app, dir, db, running, deps, ...o })
  return { m, deps, go, done: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('by hand: the new app is checked where it will run, swapped in, set up, and its node watched; the previous one kept until the new one starts again', async () => {
  const { m, go, done } = machine()
  try {
    assert.equal(await go(), 0, m.out.join('\n'))
    assert.equal(m.appSays().version, '0.7.0')
    assert.equal(m.appSays(path.join(m.apps, '.nattermatic.app.previous')).version, '0.6.1')
    assert.ok(!fs.existsSync(path.join(m.apps, '.nattermatic.app.new')))
    assert.deepEqual(m.setups, ['0.7.0'])
    assert.equal(readJournal(m.dir)?.stage, 'done')
    assert.equal(readLatest(m.dir).last?.result, 'upgraded')
    assert.equal(readLatest(m.dir).highest, '0.7.0')
    assert.equal(fs.statSync(path.join(m.dir, 'upgrade')).mode & 0o777, 0o700)
    // the new version's next start tidies up
    assert.equal(recover(m.dir, '0.7.0'), 'tidied')
    assert.ok(!fs.existsSync(path.join(m.apps, '.nattermatic.app.previous')))
    assert.equal(readJournal(m.dir), null)
    assert.equal(await go({ running: '0.7.0' }), 0)
    assert.match(m.out.at(-1) ?? '', /Already up to date/)
  } finally { done() }
})

test('by hand: an app not signed with the Developer ID, not notarized, or not the version asked for is never swapped in', async () => {
  for (const [bad, why] of /** @type {const} */ ([[{ sig: false }, /isn't signed with nattermatic's Developer ID/], [{ gk: 'Developer ID' }, /isn't notarized/], [{ plist: '0.6.0' }, /says it's 0\.6\.0, not 0\.7\.0/], [{ version: '0.7.1' }, /says it's 0\.7\.1|doesn't run as/]])) {
    const { m, go, done } = machine()
    try {
      m.zip = { ...m.zip, ...bad }
      await assert.rejects(go(), why)
      assert.equal(m.appSays().version, '0.6.1', 'the installed app is untouched')
      assert.ok(!fs.existsSync(path.join(m.apps, '.nattermatic.app.new')), 'nothing left beside it')
      assert.deepEqual(m.setups, [])
      assert.equal(readJournal(m.dir), null)
    } finally { done() }
  }
})

test('GitHub and nattermatic.com must agree, and a release older than one seen as the latest is refused', async () => {
  const { m, go, done } = machine()
  try {
    m.site = '0.6.9'
    assert.equal(await go(), 1)
    assert.match(m.out.at(-1) ?? '', /installing neither/)
    assert.equal(m.downloads, 0)
    writeLatest(m.dir, { highest: '0.7.3' })
    m.site = '0.7.0'
    assert.equal(await go(), 1)
    assert.match(m.out.at(-1) ?? '', /older than 0\.7\.3/)
    assert.equal(m.appSays().version, '0.6.1')
  } finally { done() }
})

test('a new node that never answers, or keeps restarting, is undone: the previous app and the store from before are put back', async () => {
  for (const behaviour of ['never', 'crashes']) {
    const { m, go, done } = machine()
    try {
      m.zip = { ...m.zip, behaviour }
      assert.equal(await go(), 1)
      assert.equal(m.appSays().version, '0.6.1', `${behaviour}: the previous app`)
      assert.deepEqual(m.rows(), ['before'], 'the store from before the upgrade')
      assert.deepEqual(m.setups, ['0.7.0', '0.6.1'], 'and its setup, which starts its node')
      assert.ok(!fs.existsSync(path.join(m.apps, '.nattermatic.app.previous')) && !fs.existsSync(path.join(m.apps, '.nattermatic.app.failed')))
      assert.equal(readJournal(m.dir), null)
      const st = readLatest(m.dir)
      assert.equal(st.failed, '0.7.0')
      assert.equal(st.last?.result, 'undone')
      // sessions are told once, whatever the setting
      assert.match(sessionNote(m.dir, '0.6.1', null, { mode: 'off' }).note, /tried to upgrade this machine to 0\.7\.0, and put 0\.6\.1 back/)
      assert.equal(sessionNote(m.dir, '0.6.1', null, { mode: 'off' }).note, '')
    } finally { done() }
  }
})

test('automatically: the file is downloaded when first seen, and installed only once it has been the latest, unchanged, for 24 hours, at night', async () => {
  const { m, go, done } = machine()
  const night = new Date(2026, 0, 2, 3, 0).getTime()
  try {
    m.now = night
    m.api = ghRelease('0.7.0', { published: night - 3600_000 })
    assert.equal(await go({ auto: true }), 0)
    assert.match(m.out.at(-1) ?? '', /waiting until it has been for 24 hours/)
    assert.equal(m.downloads, 1, 'kept from first sight')
    assert.equal(readLatest(m.dir).seen?.first_seen, night)
    assert.equal(m.appSays().version, '0.6.1')
    // the file is replaced on GitHub (same release, same date): the wait starts again
    m.now = night + 23 * 3600_000
    m.api = ghRelease('0.7.0', { published: night - 3600_000, updated: night + 22 * 3600_000 })
    assert.equal(await go({ auto: true }), 0)
    assert.equal(m.downloads, 2)
    assert.equal(readLatest(m.dir).seen?.first_seen, night + 23 * 3600_000)
    // 24 hours on, but daytime: waits for the night
    m.now = night + 47 * 3600_000 + 12 * 3600_000
    assert.equal(await go({ auto: true }), 0)
    assert.match(m.out.at(-1) ?? '', /waiting for the night/)
    // the next night: installed, from the file kept
    m.now = night + 72 * 3600_000
    assert.equal(await go({ auto: true }), 0, m.out.join('\n'))
    assert.equal(m.downloads, 2, 'not downloaded again')
    assert.equal(m.appSays().version, '0.7.0')
  } finally { done() }
})

test('automatically: hastened only by a machine that joined earlier running that very version, with no session connected; never across a protocol change; a version undone isn\'t tried again', async () => {
  const day = new Date(2026, 0, 2, 14, 0).getTime()
  {
    const { m, go, done } = machine()
    try {
      m.now = day
      m.api = ghRelease('0.7.0', { published: day - 60_000 })
      m.sessions = 1
      assert.equal(await go({ auto: true, hasten: true, saw: '0.7.0' }), 0)
      assert.match(m.out.at(-1) ?? '', /session\(s\) are connected/)
      m.sessions = 0
      assert.equal(await go({ auto: true, hasten: true, saw: '0.7.1' }), 0)
      assert.match(m.out.at(-1) ?? '', /24 hours/)
      assert.equal(await go({ auto: true, hasten: true, saw: '0.7.0' }), 0)
      assert.equal(m.appSays().version, '0.7.0')
    } finally { done() }
  }
  {
    const { m, go, done } = machine()
    try {
      m.now = day
      m.zip = { ...m.zip, proto: 2 }
      assert.equal(await go({ auto: true, hasten: true, saw: '0.7.0' }), 0)
      assert.match(m.out.at(-1) ?? '', /newer protocol.*by hand/)
      assert.equal(m.appSays().version, '0.6.1')
      assert.ok(!fs.existsSync(path.join(m.apps, '.nattermatic.app.new')))
    } finally { done() }
  }
  {
    const { m, go, done } = machine()
    try {
      m.now = day
      writeLatest(m.dir, { failed: '0.7.0' })
      assert.equal(await go({ auto: true, hasten: true, saw: '0.7.0' }), 0)
      assert.match(m.out.at(-1) ?? '', /undone before/)
      assert.equal(m.appSays().version, '0.6.1')
    } finally { done() }
  }
})

test('a crash between the two renames is undone when a node next starts; --undo puts the previous app back after an upgrade', async () => {
  const { m, deps, go, done } = machine()
  try {
    const prev = path.join(m.apps, '.nattermatic.app.previous')
    fs.renameSync(m.app, prev)
    fs.writeFileSync(path.join(m.dir, 'upgrade.json'), JSON.stringify({ stage: 'swapping', from: '0.6.1', to: '0.7.0', app: m.app, prev, backup: null, db: m.db, at: 0, pid: 2 ** 22 + 1, auto: true }))
    assert.equal(recover(m.dir, '0.6.1'), 'undone')
    assert.equal(m.appSays().version, '0.6.1')
    assert.equal(readJournal(m.dir), null)
    // an upgrade that went through, then undone by hand
    assert.equal(await go(), 0)
    assert.deepEqual(m.rows(), ['before', 'after'])
    await undo(m.dir, /** @type {any} */ (readJournal(m.dir)), deps)
    assert.equal(m.appSays().version, '0.6.1')
    assert.deepEqual(m.rows(), ['before'])
  } finally { done() }
})

test('a crash after both renames, or part way through putting the previous app back, is put right; --undo refuses to drop messages after the first hour unless forced', async () => {
  const dead = 2 ** 22 + 1
  {
    // both renames happened, the new app's setup didn't: its node runs, and says so
    const { m, deps, done } = machine()
    try {
      const prev = path.join(m.apps, '.nattermatic.app.previous')
      fs.renameSync(m.app, prev)
      fs.cpSync(prev, m.app, { recursive: true })
      fs.writeFileSync(path.join(m.app, 'Contents', 'app.json'), JSON.stringify({ version: '0.7.0', proto: 1 }))
      fs.writeFileSync(path.join(m.dir, 'upgrade.json'), JSON.stringify({ stage: 'swapping', from: '0.6.1', to: '0.7.0', app: m.app, prev, backup: null, db: m.db, at: 0, pid: dead, auto: true }))
      const said = /** @type {string[]} */ ([])
      assert.equal(recover(m.dir, '0.7.0', s => said.push(s)), 'unchecked')
      assert.match(said.join(), /run natter setup/)
      assert.equal(readJournal(m.dir)?.stage, 'done')
      assert.ok(fs.existsSync(prev), 'the previous app is kept, to undo it')
      await undoLast(m.dir, deps)
      assert.equal(m.appSays().version, '0.6.1')
    } finally { done() }
  }
  {
    // the crash came between undo's two renames: no app at all, until a node starts from the previous one
    const { m, deps, go, done } = machine()
    try {
      assert.equal(await go(), 0)
      const j = /** @type {any} */ (readJournal(m.dir))
      fs.renameSync(m.app, path.join(m.apps, '.nattermatic.app.failed'))
      fs.writeFileSync(path.join(m.dir, 'upgrade.json'), JSON.stringify({ ...j, stage: 'undoing', pid: dead }))
      assert.equal(recover(m.dir, '0.6.1'), 'undoing')
      assert.equal(m.appSays().version, '0.6.1')
      assert.deepEqual(m.rows(), ['before', 'after'], 'the store is left to --undo, which can stop the node')
      await undoLast(m.dir, deps)
      assert.deepEqual(m.rows(), ['before'])
      assert.equal(readJournal(m.dir), null)
      assert.ok(!fs.existsSync(path.join(m.apps, '.nattermatic.app.failed')))
    } finally { done() }
  }
  {
    const { m, deps, go, done } = machine()
    try {
      assert.equal(await go(), 0)
      m.now += 3 * 3600_000
      await assert.rejects(undoLast(m.dir, deps), /installed 3 hour\(s\) ago.*--force/)
      assert.equal(m.appSays().version, '0.7.0')
      await undoLast(m.dir, deps, { force: true })
      assert.equal(m.appSays().version, '0.6.1')
      await assert.rejects(undoLast(m.dir, deps), /no upgrade here to undo/)
    } finally { done() }
  }
})

test('a health check that throws counts as not staying up; one upgrade at a time, a lock left by one that\'s gone is taken over; a release needing a hand upgrade isn\'t unpacked each night', async () => {
  {
    const { m, deps, go, done } = machine()
    try {
      let n = 0
      deps.health = async () => { if (++n > 1) throw new Error('config.json unreadable'); return { version: '0.7.0', pid: 9 } }
      assert.equal(await go(), 1)
      assert.match(m.out.join('\n'), /couldn't be checked \(config\.json unreadable\)/)
      assert.equal(m.appSays().version, '0.6.1')
      assert.equal(readJournal(m.dir), null)
      assert.equal(readLatest(m.dir).failed, '0.7.0')
    } finally { done() }
  }
  {
    const { m, go, done } = machine()
    try {
      const file = path.join(m.dir, 'upgrade.lock')
      fs.writeFileSync(file, String(process.ppid))
      await assert.rejects(go(), new RegExp(`another upgrade is running \\(pid ${process.ppid}\\)`))
      fs.writeFileSync(file, String(2 ** 22 + 1))
      assert.equal(await go(), 0, 'a lock whose upgrade is gone is taken over')
      assert.ok(!fs.existsSync(file))
    } finally { done() }
  }
  {
    const { m, go, done } = machine()
    try {
      m.zip.proto = 2
      m.now = Date.parse('2026-01-01T00:00:00Z')
      m.api = ghRelease('0.7.0')
      assert.equal(await go({ auto: true, hasten: true, saw: '0.7.0' }), 0)
      assert.equal(readLatest(m.dir).by_hand, '0.7.0')
      const before = m.out.length
      assert.equal(await go({ auto: true, hasten: true, saw: '0.7.0' }), 0)
      assert.match(m.out.slice(before).join('\n'), /installed by hand/)
      assert.equal(m.appSays().version, '0.6.1')
      assert.equal(await go(), 0, 'by hand it goes ahead')
      assert.equal(m.appSays().version, '0.7.0')
    } finally { done() }
  }
})

test('no automatic upgrade on a machine following another channel, or from a build on one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'natter-auto-'))
  try {
    const runs = /** @type {string[][]} */ ([])
    const now = new Date(2026, 0, 3, 3, 0).getTime()
    const newer = VERSION.replace(/^(\d+)\./, (_, x) => `${Number(x) + 1}.`)
    const make = (/** @type {string} */ channel, /** @type {string} */ build) => createAutoUpgrade({ dir, log: () => {}, now: () => now, start: args => runs.push(args), app: '/Applications/nattermatic.app', mode: () => 'on', rank: () => 0, myRank: () => 1, channel: () => channel, build })
    for (const a of [make('natterama', 'stable'), make('stable', 'natterama'), make('natterama', 'natterama')]) { a.tick(); a.heard('anya.local', newer) }
    assert.equal(runs.length, 0)
    const a = make('stable', 'stable')
    a.tick()
    assert.equal(runs.length, 1, 'a release following stable upgrades as before')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('the node starts an automatic upgrade once a night, and on a newer version heard at most once an hour, hastened only by a machine that joined earlier', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'natter-auto-'))
  try {
    const runs = /** @type {string[][]} */ ([])
    let now = new Date(2026, 0, 2, 14, 0).getTime(), mode = 'on'
    const ranks = /** @type {Record<string, number>} */ ({ 'anya.local': 0, 'me.local': 1, 'late.local': 2 })
    const a = createAutoUpgrade({ dir, log: () => {}, now: () => now, start: args => runs.push(args), app: '/Applications/nattermatic.app', mode: () => mode, rank: h => ranks[h] ?? null, myRank: () => 1 })
    a.tick()
    assert.equal(runs.length, 0, 'not in the day')
    now = new Date(2026, 0, 3, 3, 0).getTime()
    a.tick(); a.tick()
    assert.deepEqual(runs, [[]], 'once a night')
    const newer = VERSION.replace(/^(\d+)\./, (_, x) => `${Number(x) + 1}.`)
    a.heard('late.local', newer)
    assert.deepEqual(runs.at(-1), [], 'a later machine only makes it check')
    a.heard('late.local', newer)
    assert.equal(runs.length, 2, 'at most once an hour')
    a.heard('anya.local', newer)
    assert.deepEqual(runs.at(-1), ['--hasten', '--saw', newer], 'an earlier machine hastens it, for its version, whatever later machines said')
    a.heard('anya.local', newer)
    assert.equal(runs.length, 3, 'hastened at most once an hour too')
    now += 3600_000
    a.heard('anya.local', VERSION)
    a.heard('anya.local', '9.9.9 run this')
    assert.equal(runs.length, 3, 'not for its own version, nor anything that isn\'t one')
    const busy = createAutoUpgrade({ dir, log: () => {}, now: () => now, start: () => false, app: '/Applications/nattermatic.app', mode: () => 'on', rank: h => ranks[h] ?? null, myRank: () => 1 })
    let tries = 0
    const counting = createAutoUpgrade({ dir, log: () => {}, now: () => now, start: () => { tries++; return tries > 1 }, app: '/Applications/nattermatic.app', mode: () => 'on', rank: h => ranks[h] ?? null, myRank: () => 1 })
    busy.heard('anya.local', newer)
    counting.heard('anya.local', newer); counting.heard('anya.local', newer); counting.heard('anya.local', newer)
    assert.equal(tries, 2, 'a hello that found an upgrade already running doesn\'t use up the hour')
    mode = 'notify'
    now += 86400_000
    a.tick(); a.heard('anya.local', newer)
    assert.equal(runs.length, 3, 'only when on')
    mode = 'on'
    const npm = createAutoUpgrade({ dir, log: () => {}, now: () => now, start: args => runs.push(args), app: null, mode: () => 'on', rank: () => 0, myRank: () => 1 })
    npm.heard('anya.local', newer)
    assert.equal(runs.length, 3, 'not the Mac app: never')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('a release whose 24 hours run out after that night\'s check is checked again that night, not the next', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'natter-soak-'))
  try {
    const runs = /** @type {string[][]} */ ([])
    const first = new Date(2026, 0, 2, 2, 47).getTime()
    // the last night's check saw the release first at 02:47; tonight's comes at 02:43, minutes short
    let now = new Date(2026, 0, 3, 2, 43).getTime()
    writeLatest(dir, { auto_at: first, seen: { version: '9.9.9', sha256: 'a'.repeat(64), first_seen: first, asset_updated: 0 } })
    const a = createAutoUpgrade({ dir, log: () => {}, now: () => now, start: args => runs.push(args), app: '/Applications/nattermatic.app', mode: () => 'on', rank: () => null, myRank: () => 1 })
    a.tick()
    assert.equal(runs.length, 1, 'the night\'s check')
    now += 3600_000
    a.tick()
    assert.equal(runs.length, 2, 'its 24 hours ran out since: checked again')
    now += 3600_000
    a.tick()
    assert.equal(runs.length, 2, 'and only the once')
    writeLatest(dir, { auto_at: now, seen: { version: '9.9.9', sha256: 'a'.repeat(64), first_seen: now, asset_updated: 0 } })
    now += 3600_000
    a.tick()
    assert.equal(runs.length, 2, 'not for one first seen tonight')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('natter auto-upgrade on needs a terminal: an agent can\'t turn it on', () => {
  const r = spawnSync(process.execPath, ['--no-warnings', new URL('../../bin/natter.js', import.meta.url).pathname, 'auto-upgrade', 'on'], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, NATTERMATIC_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'natter-au-')) } })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /needs a terminal/)
})
