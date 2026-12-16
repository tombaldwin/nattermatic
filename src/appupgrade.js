// Upgrading nattermatic.app from the app already installed: no downloaded script is run. What gets
// installed is checked here against values compiled into this program, never fetched:
//   - the release is GitHub's latest, and nattermatic.com's installer names the same one;
//   - it's newer than this machine runs, and than any release this machine has seen as the latest;
//   - the app is signed by nattermatic's Developer ID (its designated requirement) and notarized
//     (spctl's source, not just its exit code: a machine's Gatekeeper may be loosened);
//   - its signed Info.plist and its own `version --json` give the version asked for.
// Then it's swapped in, the new app finishes its setup (which restarts the node), and the new node
// must answer, and stay up. If it doesn't, the previous app and a copy of the store taken just before
// are put back. Each step is written down first (upgrade.json), so a crash part way is finished or
// undone the next time a node starts (or by natter upgrade --undo). The app is moved by two renames
// back to back: a crash in the instant between them leaves no app, and the install line puts it back.
//
// Automatic upgrades (natter auto-upgrade on) wait until a release has been the latest, unchanged,
// for 24 hours, and install at night, unless a machine that joined the network before this one
// runs it already; they never cross a protocol change. docs/design/trusted-upgrades.md.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync, execFile } from 'node:child_process'
import { cmpVersion, errMsg } from './config.js'
import { fetchInstaller, releaseOf, readLatest, writeLatest } from './upgrade.js'

export const TEAM = 'CZ63J37ULN'
export const BUNDLE_ID = 'io.github.tombaldwin.nattermatic'
/** The app's designated requirement: a Developer ID Application certificate from the team, for this app. */
export const REQUIREMENT = `identifier "${BUNDLE_ID}" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "${TEAM}"`
export const REPO = 'tombaldwin/nattermatic'
export const API_URL = `https://api.github.com/repos/${REPO}/releases/latest`
export const SOAK_MS = 24 * 3600_000
export const WINDOW = /** @type {const} */ ([2, 5])        // local hours: from 02:00 to before 05:00
export const HEALTH_MS = 60_000
export const STABLE_MS = { auto: 10 * 60_000, hand: 20_000 }
const MAX_API = 1 << 20, MAX_ZIP = 100 << 20
// the system's own tools, never whatever is first on PATH
export const TOOL = { codesign: '/usr/bin/codesign', spctl: '/usr/sbin/spctl', plutil: '/usr/bin/plutil', ditto: '/usr/bin/ditto', curl: '/usr/bin/curl' }
const assetName = (/** @type {string} */ v) => `nattermatic-${v}-macos-arm64.zip`

/**
 * @typedef {{ version: string, published: number, url: string, size: number, updated: number, digest: string | null }} Release
 * @typedef {{ version: string, sha256: string, first_seen: number, asset_updated: number }} Seen
 * @typedef {{ stage: 'swapping' | 'swapped' | 'checking' | 'done' | 'undoing', from: string, to: string, app: string, prev: string,
 *   backup: string | null, db: string, at: number, pid: number, auto: boolean }} Journal
 */

/**
 * GitHub's answer for the latest release, read strictly: a plain version tag, not a draft or a
 * pre-release, and the Mac app under exactly its versioned name and URL. @param {any} j @returns {Release}
 */
export function parseRelease(j) {
  if (!j || typeof j !== 'object') throw new Error('GitHub\'s answer wasn\'t a release')
  const m = /^v(\d{1,5}\.\d{1,5}\.\d{1,6})$/.exec(typeof j.tag_name === 'string' ? j.tag_name : '')
  if (!m) throw new Error('the latest release has no plain version tag')
  if (j.draft !== false || j.prerelease !== false) throw new Error('the latest release is a draft or a pre-release')
  const version = m[1], name = assetName(version)
  const a = (Array.isArray(j.assets) ? j.assets : []).find((/** @type {any} */ x) => x?.name === name)
  const url = `https://github.com/${REPO}/releases/download/v${version}/${name}`
  if (!a || a.browser_download_url !== url) throw new Error(`release ${version} has no ${name}`)
  const published = Date.parse(j.published_at)
  if (!Number.isFinite(published)) throw new Error(`release ${version} has no publication date`)
  const size = Number(a.size)
  if (!(size > 0 && size <= MAX_ZIP)) throw new Error(`${name} is an unexpected size`)
  const updated = Date.parse(a.updated_at)
  const digest = typeof a.digest === 'string' ? /^sha256:([0-9a-f]{64})$/.exec(a.digest)?.[1] ?? null : null
  return { version, published, url, size, updated: Number.isFinite(updated) ? updated : published, digest }
}

/** Does spctl's verbose answer say Gatekeeper accepts it as notarized? Its exit code alone doesn't. @param {string} out */
export function notarized(out) {
  return /: accepted$/m.test(out) && /^source=Notarized Developer ID$/m.test(out)
}

/** Within the night window, local time? @param {Date} d */
export const inWindow = d => d.getHours() >= WINDOW[0] && d.getHours() < WINDOW[1]

/**
 * Whether to install `rel` now. `site`: the release nattermatic.com's installer names. For automatic
 * upgrades: `hasten` (a machine that joined before this one runs `saw`), the store of what was seen
 * (`seen` for this release), whether it's night, and how many sessions are connected.
 * @param {{ rel: Release, site: string | null, running: string, auto?: boolean, force?: boolean, hasten?: boolean, saw?: string,
 *   highest?: string, failed?: string, byHand?: string, seen?: Seen | null, now: number, night?: boolean, sessions?: number }} o
 * @returns {{ go: boolean, why: string, current?: boolean }}
 */
export function decide({ rel, site, running, auto = false, force = false, hasten = false, saw, highest, failed, byHand, seen, now, night = false, sessions = 0 }) {
  const v = rel.version
  if (site !== v) return { go: false, why: `GitHub's latest release is ${v} but nattermatic.com's installer names ${site ?? 'none'}: installing neither until they agree` }
  if (highest && cmpVersion(v, highest) < 0) return { go: false, why: `GitHub's latest release, ${v}, is older than ${highest}, which this machine has seen as the latest: not installing it` }
  const cmp = cmpVersion(v, running)
  if (cmp < 0) return { go: false, current: true, why: `This machine runs ${running}, newer than the latest release (${v}): nothing to do.` }
  if (cmp === 0 && !(force && !auto)) return { go: false, current: true, why: `Already up to date: ${running} is the latest release.` }
  if (!auto) return { go: true, why: '' }
  if (failed === v) return { go: false, why: `the upgrade to ${v} was undone before (its node didn't stay up): not trying it again by itself (natter upgrade tries it by hand)` }
  if (byHand === v) return { go: false, why: `${v} speaks a newer protocol, so sessions need restarting: it's installed by hand (natter upgrade), not automatically` }
  const hastened = hasten && saw === v
  if (!hastened) {
    const since = Math.max(rel.published, seen?.version === v ? seen.first_seen : now)
    if (now - since < SOAK_MS) return { go: false, why: `${v} has been the latest release, unchanged, since ${new Date(since).toISOString()}: waiting until it has been for 24 hours` }
    if (!night) return { go: false, why: `${v} is due: waiting for the night (${WINDOW[0]}:00–${WINDOW[1]}:00)` }
  }
  if (!night && sessions > 0) return { go: false, why: `${v} is due, but ${sessions} session(s) are connected: waiting until none are, or the night` }
  return { go: true, why: '' }
}

// ---------- what it does to the machine (deps, so tests can stand in for each) ----------

/**
 * @typedef {{ status: number | null, stdout: string, stderr: string }} RunResult
 * @typedef {{
 *   run: (cmd: string, args: string[], o?: { env?: NodeJS.ProcessEnv, inherit?: boolean }) => RunResult,
 *   fetchText: (url: string, max: number) => Promise<string>,
 *   download: (url: string, file: string, max: number) => Promise<void>,
 *   site: () => Promise<string | null>,
 *   health: () => Promise<{ version: string, pid: number } | null>,
 *   sessions: () => Promise<number>,
 *   holdNode: (fn: () => Promise<void>) => Promise<void>,
 *   proto: number,
 *   now: () => number,
 *   sleep: (ms: number) => Promise<void>,
 *   print: (s: string) => void,
 * }} Deps
 */

/** curl, as fetchInstaller does: https only, redirects included, with a size cap. @param {string[]} args */
function curl(args) {
  return new Promise((resolve, reject) => execFile(TOOL.curl, ['-fsSL', '--proto', '=https', '--proto-redir', '=https', ...args], { encoding: 'utf8', maxBuffer: MAX_API + 1024 }, (err, out, stderr) => {
    if (err) reject(new Error(String(stderr).trim() || err.message)); else resolve(out)
  }))
}

/** @param {Partial<Deps>} [over] @returns {Promise<Deps>} */
export async function realDeps(over = {}) {
  const { Local } = await import('./local.js')
  const { loadConfig } = await import('./config.js')
  const { PROTO } = await import('./tls.js')
  const { holdNode } = await import('./setup.js')
  const local = () => { const l = new Local(loadConfig()); l.startIfNone = false; return l }
  return {
    run: (cmd, args, o = {}) => {
      const r = spawnSync(cmd, args, { env: o.env ?? process.env, encoding: 'utf8', stdio: o.inherit ? ['ignore', 'inherit', 'inherit'] : 'pipe', maxBuffer: 16 << 20 })
      return { status: r.error ? null : r.status, stdout: r.stdout || '', stderr: r.error ? errMsg(r.error) : r.stderr || '' }
    },
    fetchText: (url, max) => curl(['--max-time', '30', '--max-filesize', String(max), '-H', 'Accept: application/vnd.github+json', url]),
    download: async (url, file, max) => { await curl(['--max-time', '600', '--max-filesize', String(max), '-o', file, url]) },
    site: async () => releaseOf(await fetchInstaller(30)),
    // an answer, or null (not answering, or anything going wrong asking)
    health: async () => { try { const h = await local().health1(); return h && !('foreign' in h) ? { version: h.version, pid: h.pid } : null } catch { return null } },
    sessions: async () => { try { return (await local().req('GET', '/local/status')).sessions.length } catch { return 0 } },
    holdNode,
    proto: PROTO,
    now: Date.now,
    sleep: ms => new Promise(r => setTimeout(r, ms)),
    print: s => console.log(s),
    ...over,
  }
}

const sha256 = (/** @type {string} */ file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const journalPath = (/** @type {string} */ dir) => path.join(dir, 'upgrade.json')
/** @param {string} dir @returns {Journal | null} */
export function readJournal(dir) {
  try { const j = JSON.parse(fs.readFileSync(journalPath(dir), 'utf8')); return j && typeof j === 'object' && typeof j.stage === 'string' ? j : null } catch { return null }
}
/** @param {string} dir @param {Journal | null} j */
function writeJournal(dir, j) {
  if (!j) { fs.rmSync(journalPath(dir), { force: true }); return }
  const tmp = `${journalPath(dir)}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(j) + '\n', { mode: 0o600 })
  fs.renameSync(tmp, journalPath(dir))
}
/** Is the upgrade that wrote `j` still running (another process)? @param {Journal} j */
export const upgradeRunning = j => alive(j.pid) && j.pid !== process.pid
const alive = (/** @type {number} */ pid) => { try { process.kill(pid, 0); return true } catch (e) { return /** @type {any} */ (e).code === 'EPERM' } }
const exe = (/** @type {string} */ app) => path.join(app, 'Contents', 'MacOS', 'nattermatic')
// as the installer runs setup: the commands' links are in the home's bin folder
const setupEnv = (/** @type {string} */ dir) => ({ ...process.env, NATTERMATIC_BIN_DIR: path.join(dir, 'bin') })

/**
 * Is `app` nattermatic `version`, as released? Its signature, notarization and version. Its protocol, if so.
 * @param {string} app @param {string} version @param {Deps} deps @returns {number}
 */
export function verifyApp(app, version, deps) {
  const sig = deps.run(TOOL.codesign, ['--verify', '--strict', '--deep', `-R=${REQUIREMENT}`, app])
  if (sig.status !== 0) throw new Error(`the downloaded app isn't signed with nattermatic's Developer ID (${(sig.stderr.trim().split('\n').pop() || 'codesign refused it')})`)
  const gk = deps.run(TOOL.spctl, ['-a', '-vv', '-t', 'execute', app])
  const said = `${gk.stdout}\n${gk.stderr}`
  if (!notarized(said)) throw new Error(`the downloaded app isn't notarized by Apple (spctl: ${said.trim().replace(/\n+/g, '; ') || 'no answer'})`)
  const plist = deps.run(TOOL.plutil, ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', path.join(app, 'Contents', 'Info.plist')])
  if (plist.status !== 0 || plist.stdout.trim() !== version) throw new Error(`the downloaded app says it's ${plist.stdout.trim() || 'no version'}, not ${version}`)
  const own = deps.run(exe(app), ['version', '--json'])
  let v
  try { v = JSON.parse(own.stdout) } catch {}
  if (v?.version !== version || !Number.isInteger(v?.proto)) throw new Error(`the downloaded app doesn't run as nattermatic ${version}`)
  return v.proto
}

/**
 * Put back the app and store from before the upgrade `j`, and start the node from it.
 * @param {string} dir @param {Journal} j @param {Deps} deps
 */
export async function undo(dir, j, deps) {
  const failed = path.join(path.dirname(j.app), '.nattermatic.app.failed')
  // written first: a crash part way is finished by natter upgrade --undo
  writeJournal(dir, { ...j, stage: 'undoing', pid: process.pid })
  await deps.holdNode(async () => {
    if (fs.existsSync(j.prev)) {
      fs.rmSync(failed, { recursive: true, force: true })
      if (fs.existsSync(j.app)) fs.renameSync(j.app, failed)
      fs.renameSync(j.prev, j.app)
    }
    if (j.backup && fs.existsSync(j.backup)) {
      for (const ext of ['-wal', '-shm']) fs.rmSync(j.db + ext, { force: true })
      fs.copyFileSync(j.backup, j.db)
    }
  })
  const r = deps.run(exe(j.app), ['setup'], { inherit: true, env: setupEnv(dir) })
  fs.rmSync(failed, { recursive: true, force: true })
  if (j.backup) fs.rmSync(j.backup, { force: true })
  writeJournal(dir, null)
  if (r.status !== 0) throw new Error(`put ${j.from} back, but its setup failed (${r.status}): run natter setup`)
}

/**
 * Tidy up after an upgrade, when a node starts or before another upgrade: finish one that stopped
 * between its two renames (by putting the previous app back), and, once the new version has started
 * again after its check, remove what was kept to undo it. Never throws. Returns what it did, if anything.
 * @param {string} dir @param {string} running this program's version @param {(s: string) => void} [log]
 */
export function recover(dir, running, log = () => {}) {
  try {
    const j = readJournal(dir)
    if (!j) return ''
    if ((j.stage === 'swapping' || j.stage === 'undoing') && upgradeRunning(j)) return ''
    if (j.stage === 'swapping') {
      // (.previous is removed before this stage is written: if it's there, the first rename happened)
      const app = fs.existsSync(j.app), prev = fs.existsSync(j.prev)
      fs.rmSync(path.join(path.dirname(j.app), '.nattermatic.app.new'), { recursive: true, force: true })
      if (app && prev && running === j.to) {
        // both renames happened: the new app runs, but its setup didn't
        writeJournal(dir, { ...j, stage: 'done' })
        log(`the upgrade to ${j.to} stopped before its setup and its check: run natter setup (or natter upgrade --undo to put ${j.from} back)`)
        return 'unchecked'
      }
      if (!app && prev) fs.renameSync(j.prev, j.app)
      writeJournal(dir, null)
      log(`an upgrade to ${j.to} stopped part way: ${j.from} is in place`)
      return 'undone'
    }
    if (j.stage === 'undoing') {
      // putting the previous app back stopped part way: the app first, so a node can start; the store
      // and setup are left to natter upgrade --undo, which can stop the node to do them
      if (!fs.existsSync(j.app) && fs.existsSync(j.prev)) fs.renameSync(j.prev, j.app)
      log(`putting ${j.from} back stopped part way: natter upgrade --undo finishes it`)
      return 'undoing'
    }
    if (j.stage === 'done' && running === j.to) {
      fs.rmSync(j.prev, { recursive: true, force: true })
      if (j.backup) fs.rmSync(j.backup, { force: true })
      writeJournal(dir, null)
      return 'tidied'
    }
    // swapped or checking, and the upgrade that was watching is gone: this node is what it left
    if ((j.stage === 'swapped' || j.stage === 'checking') && !alive(j.pid)) {
      writeJournal(dir, { ...j, stage: 'done' })
      log(`the upgrade to ${j.to} stopped before it finished checking the new node; this node runs ${running} (natter upgrade --undo puts ${j.from} back)`)
      return 'unchecked'
    }
    return ''
  } catch (e) { log(`tidying up after an upgrade: ${errMsg(e)}`); return '' }
}

/**
 * natter upgrade --undo: put back the app and store from before the last upgrade (or finish putting
 * them back). Once the new version has run for a while, its store has messages the copy hasn't: then
 * only with `force`. @param {string} dir @param {Deps} deps @param {{ force?: boolean }} [o] @returns {Promise<Journal>}
 */
export async function undoLast(dir, deps, { force = false } = {}) {
  const release = lock(dir)
  try {
    const j = readJournal(dir)
    if (!j || (j.stage !== 'undoing' && !fs.existsSync(j.prev))) throw new Error('there\'s no upgrade here to undo')
    if (j.stage === 'swapping') throw new Error(`the upgrade to ${j.to} stopped part way: start the node (any natter command) and it's put right`)
    const hours = (deps.now() - j.at) / 3600_000
    if (j.stage === 'done' && hours > 1 && !force) throw new Error(`${j.to} was installed ${Math.round(hours)} hour(s) ago: undoing it puts back the messages as they were then, and loses those since. natter upgrade --undo --force does it anyway`)
    await undo(dir, j, deps)
    return j
  } finally { release() }
}

/** One upgrade at a time on a machine. @param {string} dir @returns {() => void} */
function lock(dir) {
  const file = path.join(dir, 'upgrade.lock')
  for (let i = 0; i < 2; i++) {
    try { fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 }); return () => fs.rmSync(file, { force: true }) } catch (e) {
      if (/** @type {any} */ (e).code !== 'EEXIST') throw e
      const pid = Number(fs.readFileSync(file, 'utf8'))
      if (pid && alive(pid)) throw new Error(`another upgrade is running (pid ${pid})`)
      // a lock left by an upgrade that's gone: moved aside, and removed only if it's still that one
      // (another upgrade may have removed it and taken its own meanwhile)
      const aside = `${file}.${process.pid}`
      try { fs.renameSync(file, aside) } catch (e) { if (/** @type {any} */ (e).code === 'ENOENT') continue; throw e }
      const was = Number(fs.readFileSync(aside, 'utf8'))
      if (was !== pid) { try { fs.linkSync(aside, file) } catch {} fs.rmSync(aside, { force: true }); throw new Error(`another upgrade is running (pid ${was})`) }
      fs.rmSync(aside, { force: true })
    }
  }
  throw new Error('could not take the upgrade lock')
}

/**
 * Upgrade the app at `app` to GitHub's latest release, by hand (`natter upgrade`) or automatically
 * (`auto`). Returns an exit code; prints what it did.
 * @param {{ app: string, dir: string, db: string, running: string, auto?: boolean, force?: boolean, check?: boolean,
 *   hasten?: boolean, saw?: string, deps: Deps }} o
 */
export async function appUpgrade({ app, dir, db, running, auto = false, force = false, check = false, hasten = false, saw, deps }) {
  const { print } = deps
  const release = lock(dir)
  try {
    recover(dir, running, print)
    const now = deps.now()
    const rel = parseRelease(JSON.parse(await deps.fetchText(API_URL, MAX_API)))
    const site = await deps.site().catch(() => null)
    const st = readLatest(dir)
    if (site === rel.version) {
      const highest = st.highest && cmpVersion(st.highest, rel.version) > 0 ? st.highest : rel.version
      writeLatest(dir, { ...readLatest(dir), release: rel.version, checked_at: now, highest })
    }
    if (check) {
      if (site !== rel.version) { print(`GitHub's latest release is ${rel.version}, but nattermatic.com's installer names ${site ?? 'none'}: nothing is installed until they agree.`); return 0 }
      print(cmpVersion(rel.version, running) > 0 ? `nattermatic ${rel.version} is out; this machine runs ${running}. Upgrade with: natter upgrade` : `This machine runs ${running}${cmpVersion(rel.version, running) === 0 ? ', the latest release' : `, newer than the latest release (${rel.version})`}.`)
      return 0
    }
    const work = path.join(dir, 'upgrade')
    fs.mkdirSync(work, { recursive: true, mode: 0o700 })
    fs.chmodSync(work, 0o700)
    const zip = path.join(work, assetName(rel.version))
    // what was seen of this release, and when: an automatic upgrade waits 24 hours from then, for
    // the same file (one replaced on GitHub starts the wait again)
    let seen = /** @type {Seen | null} */ (readLatest(dir).seen ?? null)
    const fresh = !seen || seen.version !== rel.version || seen.asset_updated !== rel.updated || (rel.digest !== null && seen.sha256 !== rel.digest)
    const pre = decide({ rel, site, running, auto, force, hasten, saw, highest: st.highest, failed: st.failed, byHand: st.by_hand, seen: fresh ? null : seen, now, night: true, sessions: 0 })
    // (an automatic one that's only waiting still downloads, so the wait counts from first sight)
    if (!pre.go && (pre.current || !auto || !/waiting/.test(pre.why))) { print(pre.why); return pre.current || auto ? 0 : 1 }
    if (fresh || !fs.existsSync(zip) || sha256(zip) !== seen?.sha256) {
      if (!auto) print(`Downloading nattermatic ${rel.version} from GitHub (about ${Math.round(rel.size / 2 ** 20)} MB)...`)
      for (const f of fs.readdirSync(work)) if (f.endsWith('.zip')) fs.rmSync(path.join(work, f), { force: true })
      await deps.download(rel.url, zip, MAX_ZIP)
      const sum = sha256(zip)
      if (rel.digest && sum !== rel.digest) throw new Error('the download doesn\'t match the digest GitHub gives for it')
      if (fresh || sum !== seen?.sha256) seen = { version: rel.version, sha256: sum, first_seen: now, asset_updated: rel.updated }
      writeLatest(dir, { ...readLatest(dir), seen })
    }
    if (auto) {
      const d = decide({ rel, site, running, auto, hasten, saw, highest: st.highest, failed: st.failed, byHand: st.by_hand, seen, now, night: inWindow(new Date(now)), sessions: await deps.sessions() })
      if (!d.go) { print(d.why); return 0 }
    }
    print(`${auto ? 'Upgrading automatically' : 'Upgrading'}: nattermatic ${running} → ${rel.version}`)
    return await install({ app, dir, db, zip, from: running, to: rel.version, auto, deps })
  } finally { release() }
}

/**
 * Check the app in `zip` where it will run, swap it in, let it set itself up, and check its node;
 * undo all of it if that node doesn't stay up.
 * @param {{ app: string, dir: string, db: string, zip: string, from: string, to: string, auto: boolean, deps: Deps }} o
 */
async function install({ app, dir, db, zip, from, to, auto, deps }) {
  const { print } = deps
  const apps = path.dirname(app)
  const NEW = path.join(apps, '.nattermatic.app.new'), prev = path.join(apps, '.nattermatic.app.previous')
  const work = path.join(dir, 'upgrade')
  const unpack = fs.mkdtempSync(path.join(work, 'unpack-'))
  try {
    // (unpacked before any check; what's checked is the copy beside the installed app)
    const x = deps.run(TOOL.ditto, ['-x', '-k', zip, unpack])
    if (x.status !== 0 || !fs.existsSync(path.join(unpack, 'nattermatic.app'))) throw new Error('the downloaded archive is damaged')
    fs.rmSync(NEW, { recursive: true, force: true })
    const c = deps.run(TOOL.ditto, [path.join(unpack, 'nattermatic.app'), NEW])
    if (c.status !== 0) throw new Error(`could not copy the app to ${apps}`)
  } finally { fs.rmSync(unpack, { recursive: true, force: true }) }
  // checked where it will run, after the last copy
  let proto
  try { proto = verifyApp(NEW, to, deps) } catch (e) { fs.rmSync(NEW, { recursive: true, force: true }); throw e }
  if (auto && proto !== deps.proto) {
    fs.rmSync(NEW, { recursive: true, force: true })
    writeLatest(dir, { ...readLatest(dir), by_hand: to })     // not unpacked and checked again each night
    print(`${to} speaks a newer protocol: sessions will need restarting, so it's installed by hand (natter upgrade), not automatically`)
    return 0
  }
  // a copy of the store, to put back if the new version doesn't stay up
  const backup = fs.existsSync(db) ? path.join(work, `store-${from}.db`) : null
  if (backup) {
    fs.rmSync(backup, { force: true })
    const { DatabaseSync } = await import('node:sqlite')
    const s = new DatabaseSync(db)
    try { s.prepare('VACUUM INTO ?').run(backup) } finally { s.close() }
  }
  // .previous goes before the journal says 'swapping': then, if it's there, the first rename happened
  fs.rmSync(prev, { recursive: true, force: true })
  /** @type {Journal} */
  let j = { stage: 'swapping', from, to, app, prev, backup, db, at: deps.now(), pid: process.pid, auto }
  writeJournal(dir, j)
  fs.renameSync(app, prev)
  fs.renameSync(NEW, app)
  writeJournal(dir, j = { ...j, stage: 'swapped' })
  // the new app's own setup: plugin files, the service, and the node restarted on it
  const s = deps.run(exe(app), ['setup'], { inherit: !auto, env: setupEnv(dir) })
  writeJournal(dir, j = { ...j, stage: 'checking' })
  const why = s.status !== 0 ? `its setup failed (${s.status})` : await watch(to, auto ? STABLE_MS.auto : STABLE_MS.hand, deps).catch(e => `couldn't be checked (${errMsg(e)})`)
  const st = readLatest(dir)
  if (!why) {
    writeJournal(dir, { ...j, stage: 'done' })
    fs.rmSync(zip, { force: true })
    writeLatest(dir, { ...st, failed: st.failed === to ? undefined : st.failed, last: { at: deps.now(), from, to, result: 'upgraded' } })
    print(`Upgraded to ${to}. Sessions already running keep working; /reload-plugins picks up new tools.`)
    return 0
  }
  print(`The new node ${why}: putting ${from} back.`)
  await undo(dir, j, deps)
  writeLatest(dir, { ...readLatest(dir), failed: to, last: { at: deps.now(), from, to, result: 'undone', why } })
  print(`${from} is back, with its messages as they were before the upgrade.`)
  return 1
}

/**
 * Does a node of version `v` answer within a minute, and stay up (the same process) for `stable` ms?
 * '' if so, else what went wrong. @param {string} v @param {number} stable @param {Deps} deps
 */
async function watch(v, stable, deps) {
  let pid = 0
  /** @type {{ version: string, pid: number } | null} */
  let last = null
  for (const end = deps.now() + HEALTH_MS; deps.now() < end; await deps.sleep(1000)) {
    const h = await deps.health()
    if (h) last = h
    if (h?.version === v) { pid = h.pid; break }
  }
  if (!pid) return `didn't answer as ${v} within ${HEALTH_MS / 1000} s${last ? ` (a node answered as ${last.version})` : ''}`
  // the same process all along: launchd restarts one that crashes within seconds, which would
  // otherwise look like a node that's up. Not answering for about 10 s running counts as down (one
  // busy for a few seconds, with a big store or a slow machine, isn't)
  let missed = 0
  for (const end = deps.now() + stable; deps.now() < end; await deps.sleep(2000)) {
    const h = await deps.health()
    if (h && (h.pid !== pid || h.version !== v)) return `stopped within ${Math.max(1, Math.ceil(stable / 60_000))} min of starting`
    missed = h ? 0 : missed + 1
    if (missed >= 5) return `stopped answering within ${Math.max(1, Math.ceil(stable / 60_000))} min of starting`
  }
  return ''
}
