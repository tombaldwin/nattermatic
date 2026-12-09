// `natter upgrade`: runs the installer nattermatic.com serves, the same line as `curl -fsSL
// https://nattermatic.com/install.sh | sh`, which keeps everything. The installer is pinned to one
// release (RELEASE= in it) and checks what it installs (the app's Apple signature, the npm version,
// Node's checksums): so the version comes from nattermatic.com, never from what another machine
// says it runs. Nothing here runs because a peer asked: a person runs it, or their agent with their
// agreement.
import { execFile, spawn } from 'node:child_process'
import { cmpVersion } from './config.js'

export const INSTALLER = 'https://nattermatic.com/install.sh'
export const INSTALL_LINE = `curl -fsSL ${INSTALLER} | sh`

/** The release an installer installs, or null if it names none. @param {string} script */
export function releaseOf(script) {
  return /^RELEASE=(\d+\.\d+\.\d+)\s*$/m.exec(script)?.[1] ?? null
}

/** The installer, fetched as the install line does (curl, so the system's proxy settings apply). */
export function fetchInstaller() {
  return new Promise((resolve, reject) => execFile('curl', ['-fsSL', '--max-time', '60', INSTALLER], { encoding: 'utf8', maxBuffer: 4 << 20 }, (err, out, stderr) => {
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
 *   fetch?: () => Promise<string>, run?: (script: string) => Promise<number> }} o
 * @returns {Promise<number>} the exit code
 */
export async function upgrade({ version, check = false, force = false, print = console.log, fetch = fetchInstaller, run = runInstaller }) {
  const script = await fetch()
  const latest = releaseOf(script)
  if (!latest || !script.startsWith('#!')) throw new Error(`${INSTALLER} didn't look like nattermatic's installer`)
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

/**
 * What a session is told when it starts, if this machine runs an older nattermatic than another
 * member does (from the node's status), or '' if not.
 * @param {string} version this machine's @param {any} status the node's /local/status
 */
export function upgradeNote(version, status) {
  // the others' (this machine's own entry is its node's, which may be newer than this session's program)
  const versions = (status?.members || []).filter((/** @type {any} */ m) => !m?.self).map((/** @type {any} */ m) => m?.version).filter((/** @type {unknown} */ v) => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v))
  const newest = versions.reduce((/** @type {string} */ a, /** @type {string} */ v) => cmpVersion(v, a) > 0 ? v : a, version)
  if (cmpVersion(newest, version) <= 0) return ''
  // a version another machine reports (perhaps a build not released yet) is a reason to check, not proof
  // there's a release: natter upgrade --check asks nattermatic.com
  return ` Another machine on the network says it runs nattermatic ${newest}, newer than this machine's ${version}: tell your user once, early on, and offer to check with \`natter upgrade --check\` and, if there's a newer release, upgrade with \`natter upgrade\` (run it only once they agree).`
}
