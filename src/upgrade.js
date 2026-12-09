// `natter upgrade`: runs the installer nattermatic.com serves, the same line as `curl -fsSL
// https://nattermatic.com/install.sh | sh`, which keeps everything. The installer is pinned to one
// release (RELEASE= in it) and checks what it installs (the app's Apple signature, the npm version,
// Node's checksums): so the version comes from nattermatic.com, never from what another machine
// says it runs. Nothing here runs because a peer asked: a person runs it, or their agent with their
// agreement.
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { cmpVersion } from './config.js'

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
/** @param {string} dir @returns {{ release?: string, checked_at?: number, told?: string }} */
export function readLatest(dir) {
  try { const v = JSON.parse(fs.readFileSync(path.join(dir, 'latest.json'), 'utf8')); return v && typeof v === 'object' ? v : {} } catch { return {} }
}
/** @param {string} dir @param {{ release?: string, checked_at?: number, told?: string }} v */
function writeLatest(dir, v) {
  try { fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify(v) + '\n', { mode: 0o600 }) } catch {}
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
 * next session: this one isn't kept waiting).
 * @param {string} dir @param {string} version @param {any} status the node's /local/status
 * @param {{ now?: number, fetch?: () => Promise<string> }} [o]
 * @returns {{ note: string, checking: Promise<void> | null }}
 */
export function sessionNote(dir, version, status, { now = Date.now(), fetch = () => fetchInstaller(15) } = {}) {
  const l = readLatest(dir)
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
