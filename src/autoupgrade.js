// The node's part in automatic upgrades (natter auto-upgrade on, the Mac app only). It never decides
// what to install: it starts `natter upgrade --auto` (appupgrade.js), which asks GitHub and checks
// everything itself. It starts one:
//   - each night, once, in the window;
//   - when another member's own hello says it runs something newer, at most once an hour. If that
//     member joined the network before this one (it could remove this machine anyway), the upgrade
//     may go ahead at once, for that version only; any other member's hello only makes it check.
// The upgrade runs as a process of its own, outside the node's process group: the new app's setup
// restarts the node, and the upgrade has to outlive that to check the new node and undo it if need be.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { autoUpgradeMode, cmpVersion, machineChannel, CHANNEL, VERSION } from './config.js'
import { appBundle } from './self.js'
import { inWindow, recover, SOAK_MS } from './appupgrade.js'
import { readLatest, writeLatest } from './upgrade.js'

const HOUR = 3600_000
export const NIGHTLY_EVERY = 20 * HOUR     // once a night (the window is 3 hours: checked each hour)
export const HELLO_EVERY = HOUR
const LOG_MAX = 1 << 20

/**
 * @param {{ dir: string, rank: (host: string) => number | null, myRank: () => number | null, log: (...a: any[]) => void,
 *   now?: () => number, start?: (args: string[]) => void, app?: string | null, mode?: () => string, channel?: () => string, build?: string }} o
 * channel: the channel this machine follows; build: this build's. Releases are the stable channel, so
 * only a stable build on a machine following stable upgrades itself (docs/design/channels.md).
 */
export function createAutoUpgrade({ dir, rank, myRank, log, now = Date.now, start, app = appBundle(), mode = autoUpgradeMode, channel = machineChannel, build = CHANNEL }) {
  // an hour each: a hello that only makes it check doesn't use up the turn of one that may hasten
  let lastCheck = 0, lastHasten = 0
  /** @type {import('node:child_process').ChildProcess | null} */
  let child = null
  /** Starts natter upgrade --auto; false if it didn't (one running, or it couldn't). @type {(args: string[]) => boolean | void} */
  const run = start ?? (args => {
    if (child && child.exitCode === null && child.signalCode === null) return false
    const logFile = path.join(dir, 'upgrade.log')
    let out
    try {
      // kept to its last half megabyte or so
      if ((fs.statSync(logFile, { throwIfNoEntry: false })?.size ?? 0) > LOG_MAX) fs.writeFileSync(logFile, fs.readFileSync(logFile).subarray(-LOG_MAX / 2))
      out = fs.openSync(logFile, 'a', 0o600)
      child = spawn(process.execPath, ['upgrade', '--auto', ...args], { detached: true, stdio: ['ignore', out, out], env: process.env })
      child.on('error', e => log(`couldn't start natter upgrade --auto: ${e.message}`))
      child.unref()
    } catch (e) { log(`couldn't start natter upgrade --auto: ${/** @type {Error} */ (e).message}`); return false } finally { if (out !== undefined) fs.closeSync(out) }
    log(`checking for an upgrade (natter upgrade --auto${args.length ? ' ' + args.join(' ') : ''}; its output is in upgrade.log)`)
    return true
  })
  const on = () => !!app && mode() === 'on' && build === 'stable' && channel() === 'stable'

  /**
   * Each hour: once a night, in the window; and again that night if a release's 24 hours ran out
   * since (the night it's first seen is the night it's checked, so the next night's check comes at
   * about the same time, often minutes short of the 24 hours: without this it waits a night more).
   */
  function tick() {
    if (!on() || !inWindow(new Date(now()))) return
    const st = readLatest(dir)
    const last = Number(st.auto_at || 0)
    const due = Number.isFinite(st.seen?.first_seen) ? Number(st.seen?.first_seen) + SOAK_MS : Infinity
    if (now() - last < NIGHTLY_EVERY && !(last < due && due <= now())) return
    writeLatest(dir, { ...st, auto_at: now() })
    run([])
  }

  /** A member's own hello says it runs `v`. @param {string} host @param {string} v */
  function heard(host, v) {
    if (!on() || !/^\d+\.\d+\.\d+$/.test(v) || cmpVersion(v, VERSION) <= 0) return
    const theirs = rank(host), mine = myRank()
    const hasten = theirs !== null && mine !== null && theirs < mine
    if (now() - (hasten ? lastHasten : lastCheck) < HELLO_EVERY) return
    if (run(hasten ? ['--hasten', '--saw', v] : []) === false) return
    if (hasten) lastHasten = now(); else lastCheck = now()
  }

  return { tick, heard, tidy: () => recover(dir, VERSION, log) }
}
