// `natter upgrade`: runs the installer nattermatic.com serves, the same line as `curl -fsSL
// https://nattermatic.com/install.sh | sh`, which keeps everything. The installer is pinned to one
// release (RELEASE= in it) and checks what it installs (the app's Apple signature, the npm version,
// Node's checksums): so the version comes from nattermatic.com, never from what another machine
// says it runs. Nothing here runs because a peer asked: a person runs it, or their agent with their
// agreement.
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { cmpVersion, autoUpgradeMode, machineChannel } from './config.js'

export const INSTALLER = 'https://nattermatic.com/install.sh'
export const INSTALL_LINE = `curl -fsSL ${INSTALLER} | sh`

/** The release an installer installs, or null if it names none. @param {string} script */
export function releaseOf(script) {
  return /^RELEASE=(\d+\.\d+\.\d+)\s*$/m.exec(script)?.[1] ?? null
}

/**
 * The installer, fetched as the install line does (curl, so the system's proxy settings apply), over
 * https only, redirects included. @param {number} [seconds] @returns {Promise<string>}
 */
export function fetchInstaller(seconds = 60) {
  return new Promise((resolve, reject) => execFile('curl', ['-fsSL', '--proto', '=https', '--proto-redir', '=https', '--max-time', String(seconds), INSTALLER], { encoding: 'utf8', maxBuffer: 4 << 20 }, (err, out, stderr) => {
    if (err) reject(new Error(`could not fetch ${INSTALLER}: ${String(stderr).trim() || err.message}`))
    else resolve(out)
  }))
}

/** Runs an installer as `| sh` does, its output to ours. @param {string} script @returns {Promise<number>} */
export function runInstaller(script) {
  return new Promise((resolve, reject) => {
    const c = spawn('sh', ['-s'], { stdio: ['pipe', 'inherit', 'inherit'] })
    c.on('error', reject)
    c.on('exit', code => resolve(code ?? 1))
    c.stdin.on('error', () => {})   // sh gone before reading it all: its exit code says what happened
    c.stdin.end(script)
  })
}

/**
 * @param {{ version: string, check?: boolean, force?: boolean, print?: (s: string) => void,
 *   fetch?: () => Promise<string>, run?: (script: string) => Promise<number>, dir?: string }} o (dir: where to note the latest release)
 * @returns {Promise<number>} the exit code
 */
export async function upgrade({ version, check = false, force = false, print = console.log, fetch = fetchInstaller, run = runInstaller, dir }) {
  const script = await fetch()
  const latest = releaseOf(script)
  if (!latest || !script.startsWith('#!')) throw new Error(`${INSTALLER} didn't look like nattermatic's installer`)
  if (dir) saveLatest(dir, latest)
  const cmp = cmpVersion(latest, version)
  if (check) {
    if (cmp > 0) print(`nattermatic ${latest} is out; this machine runs ${version}. Upgrade with: natter upgrade`)
    else print(cmp === 0 ? `This machine runs ${version}, the latest release.` : `This machine runs ${version}, newer than the latest release (${latest}).`)
    return 0
  }
  if (cmp <= 0 && !force) {
    print(cmp === 0 ? `Already up to date: ${version} is the latest release.` : `This machine runs ${version}, newer than the latest release (${latest}): nothing to do (natter upgrade --force installs ${latest}).`)
    return 0
  }
  print(cmp > 0 ? `Upgrading nattermatic ${version} → ${latest}, with the installer from ${INSTALLER}.` : `Installing nattermatic ${latest} again (this machine runs ${version}).`)
  return run(script)
}

// The latest release, as nattermatic.com's installer last said, and the one sessions were last told
// of: in latest.json in the node's folder. Asked for at most once a day, and only when another
// machine says it runs something newer, or when someone runs natter upgrade.
const DAY = 86400_000
/**
 * What's noted about releases: the latest (and when it was asked for), the one sessions were told of,
 * and, for upgrades of the app (appupgrade.js), the highest release seen as the latest, when this one
 * was first seen, one that was undone, and the last upgrade's result.
 * @typedef {{ release?: string, checked_at?: number, told?: string, highest?: string, failed?: string, by_hand?: string, auto_at?: number,
 *   seen?: import('./appupgrade.js').Seen, last?: { at: number, from: string, to: string, result: 'upgraded' | 'undone', why?: string, told?: boolean } }} Latest
 */
/** @param {string} dir @returns {Latest} */
export function readLatest(dir) {
  try { const v = JSON.parse(fs.readFileSync(path.join(dir, 'latest.json'), 'utf8')); return v && typeof v === 'object' ? v : {} } catch { return {} }
}
/**
 * Written aside and renamed into place: sessions start in bursts and each may read and write this
 * file, and one that read it half written would take it for empty and write back only its own field
 * (losing, among the rest, when this machine first saw a release, so an automatic upgrade's 24-hour
 * wait started again).
 * @param {string} dir @param {Latest} v
 */
export function writeLatest(dir, v) {
  const file = path.join(dir, 'latest.json'), tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(v) + '\n', { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch { try { fs.rmSync(tmp, { force: true }) } catch {} }
}
/** @param {string} dir @param {string} release @param {number} [at] */
export function saveLatest(dir, release, at = Date.now()) { writeLatest(dir, { ...readLatest(dir), release, checked_at: at }) }

/**
 * The newest version another member says it runs, if newer than this machine's, or null. Only a
 * reason to ask nattermatic.com: a peer's word is not a release (it may be a build not released yet,
 * or not say true).
 * @param {string} version this machine's @param {any} status the node's /local/status
 */
export function peerNewer(version, status) {
  // the others' (this machine's own entry is its node's, which may be newer than this session's program)
  const versions = (status?.members || []).filter((/** @type {any} */ m) => !m?.self).map((/** @type {any} */ m) => m?.version).filter((/** @type {unknown} */ v) => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v))
  const newest = versions.reduce((/** @type {string} */ a, /** @type {string} */ v) => cmpVersion(v, a) > 0 ? v : a, version)
  return cmpVersion(newest, version) > 0 ? newest : null
}

/**
 * What a session is told when it starts, if nattermatic.com has a newer release than this machine
 * runs and no session here has been told of it yet; '' if not. When another member says it runs
 * something newer and the latest release wasn't checked in the last day, checks it meanwhile (for the
 * next session: this one isn't kept waiting). Nothing when natter auto-upgrade is off, except that an
 * upgrade was undone (said once); nor on a machine following a channel other than stable, whose
 * builds aren't releases.
 * @param {string} dir @param {string} version @param {any} status the node's /local/status
 * @param {{ now?: number, fetch?: () => Promise<string>, mode?: string, channel?: string }} [o]
 * @returns {{ note: string, checking: Promise<void> | null }}
 */
export function sessionNote(dir, version, status, { now = Date.now(), fetch = () => fetchInstaller(15), mode = autoUpgradeMode(), channel = machineChannel() } = {}) {
  const l = readLatest(dir)
  // an upgrade that was undone: said once, whatever the setting
  if (l.last?.result === 'undone' && !l.last.told) {
    writeLatest(dir, { ...l, last: { ...l.last, told: true } })
    return { note: ` nattermatic tried to upgrade this machine to ${l.last.to}, and put ${l.last.from} back: the new node ${l.last.why ?? 'didn\'t stay up'}. Tell your user (natter doctor and ~/.nattermatic/upgrade.log say more).`, checking: null }
  }
  if (mode === 'off' || channel !== 'stable') return { note: '', checking: null }
  const checking = peerNewer(version, status) && !(now - Number(l.checked_at || 0) < DAY)
    ? fetch().then(script => { const r = releaseOf(script); if (r && script.startsWith('#!')) saveLatest(dir, r, now) }, () => {})
    : null
  const release = typeof l.release === 'string' && /^\d+\.\d+\.\d+$/.test(l.release) ? l.release : null
  if (!release || cmpVersion(release, version) <= 0 || l.told === release) return { note: '', checking }
  writeLatest(dir, { ...readLatest(dir), told: release })
  return { note: upgradeNote(version, release), checking }
}

/** @param {string} version this machine's @param {string} release the latest, from nattermatic.com */
export function upgradeNote(version, release) {
  return ` nattermatic ${release} is out (nattermatic.com says so), and this machine runs ${version}: tell your user, and offer to upgrade with \`natter upgrade\` (run it only once they agree). Sessions here aren't told of ${release} again.`
}
