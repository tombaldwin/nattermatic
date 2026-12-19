// `natter channel`: which line of builds this machine follows (docs/design/channels.md). 'stable' is
// the releases; another channel (natterama, say) is builds installed by hand beside them. The node is
// run by an install on the channel the machine follows (programs.js), and only stable is upgraded.
import fs from 'node:fs'
import { CHANNEL, CHANNEL_NAME, VERSION, loadConfig, machineChannel, readConfigFile, writeConfig } from './config.js'
import { listPrograms, askProgram } from './programs.js'
import { selfCmd } from './claude.js'
import { Local } from './local.js'

/** @typedef {{ file: string, version: string, channel: string }} Install */

/**
 * This program and the others noted here (programs.js), each with its version and channel.
 * @param {string} dir @param {(cmd: string[]) => Promise<import('./programs.js').Program | null>} [ask]
 * @returns {Promise<Install[]>}
 */
export async function installs(dir, ask = askProgram) {
  const self = selfCmd(), key = (/** @type {string[]} */ c) => c.at(-1) ?? ''
  const others = listPrograms(dir).filter(c => key(c) !== key(self) && fs.existsSync(key(c)))
  const found = (await Promise.all(others.map(ask))).filter(p => !!p)
  return [{ file: key(self), version: VERSION, channel: CHANNEL }, ...found.map(p => ({ file: p.file ?? key(p.cmd), version: p.version, channel: p.channel }))]
}

/**
 * What to say about installs `list` for a machine following `want`: one line each, and whether any
 * is on that channel. @param {Install[]} list @param {string} want
 */
export function describe(list, want) {
  return {
    lines: list.map(i => `  ${i.channel === want ? '*' : ' '} ${i.channel.padEnd(10)} ${i.version.padEnd(22)} ${i.file}`),
    has: list.some(i => i.channel === want),
  }
}

/**
 * Show the channel, or follow `want`. Following one other than stable needs a terminal: agents run
 * commands without one, so one can't move a machine onto builds that aren't releases in passing. The
 * node is restarted, so an install on the new channel runs it.
 * @param {string | undefined} want @param {{ isTTY?: boolean, log?: (s: string) => void }} [o]
 */
export async function channel(want, { isTTY = !!process.stdin.isTTY, log = console.log } = {}) {
  if (want !== undefined && !CHANNEL_NAME.test(want)) throw new Error('usage: natter channel [stable | <name>] (a name is lowercase letters, digits and dashes)')
  if (want && want !== 'stable' && !isTTY) throw new Error(`following another channel than stable needs a terminal: run  natter channel ${want}  yourself`)
  const cfg = loadConfig()
  readConfigFile()                      // a config.json that can't be read stops here, not overwritten
  const was = machineChannel()
  if (want && want !== was) writeConfig({ channel: want })
  const now = machineChannel()
  const { lines, has } = describe(await installs(cfg.dir), now)
  log(`${want && want !== was ? 'Now following' : 'This machine follows'} the ${now} channel${now === 'stable' ? ' (releases)' : ''}. Installed here (* on that channel):`)
  for (const l of lines) log(l)
  if (!has) log(`Nothing here is on ${now} yet, so the newest install runs the node. Install a ${now} build (for one from npm: NATTERMATIC_APP=0 NATTERMATIC_PKG=<file> sh install.sh), and it takes over when it's set up.`)
  if (now !== 'stable') log('Releases aren\'t installed on this machine while it follows this channel (natter upgrade and automatic upgrades say so). To go back: natter channel stable')
  if (!want) { log('Change it with: natter channel stable | <name>'); return }
  // the node that runs now may be another channel's: restart it, so the chosen install's runs (and
  // again on asking for the same channel, if the node running isn't on it)
  const local = new Local(cfg)
  const before = await local.health()
  if (want === was && (!before || 'foreign' in before || (before.channel ?? 'stable') === want || !has)) return
  if (before) {
    try { await local.req('POST', '/local/shutdown', undefined, '', 15_000, true) } catch {}
    for (let i = 0; i < 50 && await local.health(); i++) await new Promise(r => setTimeout(r, 200))
  }
  const h = await local.ensureNode()
  log(`The node runs nattermatic ${h.version}${h.channel && h.channel !== 'stable' ? ` (${h.channel})` : ''} now.`)
}
