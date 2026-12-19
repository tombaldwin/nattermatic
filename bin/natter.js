#!/usr/bin/env node
import '../src/legacy-env.js'
import { loadConfig, VERSION } from '../src/config.js'
import { resolve, findCommand, mainHelp, commandHelp, suggest, completionScript } from '../src/cli.js'

// (not --no-warnings on the line above: env -S isn't everywhere.) node:sqlite warns when it's loaded
process.removeAllListeners('warning')
// measuring test coverage (scripts/coverage.mjs): a test about to kill this process says so first,
// and what ran so far is written out, as a killed process writes nothing
if (process.env.NODE_V8_COVERAGE) process.on('SIGUSR2', () => { import('node:v8').then(v8 => v8.takeCoverage()).catch(() => {}) })

const [first, ...rest] = process.argv.slice(2)
const cmd = resolve(first)
// Only these are flags; anything else (a message that happens to start with "--") is an argument,
// and "--" ends the flags.
const VALUE_FLAGS = ['name', 'from', 'host', 'peer', 'join', 'pin', 'net', 'token', 'thread', 'codex', 'pids', 'cwd', 'note', 'minutes', 'max', 'as', 'with', 'limit', 'port', 'saw']
const BOOL_FLAGS = ['yes', 'force', 'no-service', 'no-claude', 'no-codex', 'no-alias', 'new-network', 'poll', 'channel', 'on-demand', 'chosen', 'json', 'revoke', 'list', 'check', 'follow', 'no-open', 'network', 'undo', 'auto', 'hasten']
/** @type {Record<string, any>} */
const flags = {}
/** @type {string[]} */
const pos = []
let dashAt = -1           // where what came after "--" starts in pos
for (let i = 0; i < rest.length; i++) {
  const a = rest[i]
  if (cmd === 'to' && pos.length) { pos.push(a); continue }    // past the address it's the message, whatever it looks like
  if (a === '--') { dashAt = pos.length; pos.push(...rest.slice(i + 1)); break }
  const eq = a.indexOf('=')
  const k = a.startsWith('--') ? a.slice(2, eq < 0 ? undefined : eq) : ''
  if (VALUE_FLAGS.includes(k)) {
    const val = eq >= 0 ? a.slice(eq + 1) : rest[++i]
    if (val === undefined) throw usage(`--${k} needs a value`)
    if (k === 'peer') (flags.peer ||= []).push(val)
    else flags[k] = val
  } else if (BOOL_FLAGS.includes(k) && eq < 0) flags[k] = true
  else pos.push(a)
}
function usage(/** @type {string} */ m) { console.error(`natter: ${m}`); process.exit(2) }
/** @param {string} name */
function unknownCommand(name) {
  const s = suggest(name)
  usage(`unknown command '${name}'${s ? ` (did you mean ${s}?)` : ''}: see natter help`)
}
if (!findCommand(cmd)) unknownCommand(first)
// `natter <command> --help` shows that command's help instead of running it. Not for claude
// (its options go to Claude Code), and for send only in place of the address: after it, it's message text.
const helpAsked = cmd === 'to' ? ['--help', '-h'].includes(rest[0])
  : cmd !== 'claude' && rest.slice(0, rest.includes('--') ? rest.indexOf('--') : undefined).some(a => a === '--help' || a === '-h')
if (helpAsked) {
  const c = findCommand(cmd)
  if (!c || c.hidden) unknownCommand(cmd)
  else { console.log(commandHelp(c)); process.exit(0) }
}
// a mistyped option (e.g. `invite --lsit`) must not run the command as if it weren't there; send
// takes free text and claude passes everything on to Claude Code
// `lease run` needs "--" before its command, so nothing in the command is taken for natter's options
if (cmd === 'lease' && pos[0] === 'run' && dashAt < 0) usage('lease run needs -- before the command: natter lease run <resource> -- <command...>')
if (!['to', 'claude'].includes(cmd)) { const bad = pos.slice(0, dashAt < 0 ? undefined : dashAt).find(a => a.startsWith('-')); if (bad) usage(`unknown option ${bad} (see natter ${cmd} --help)`) }

async function main() {
  switch (cmd) {
    case 'setup': {
      const { setup } = await import('../src/setup.js')
      if (pos.length) throw new Error('nattermatic no longer uses a shared network secret: to join a network, run the line printed by `natter invite` on a member')
      return setup({ host: flags.host, peers: flags.peer || [], noService: flags['no-service'], noClaude: flags['no-claude'], noCodex: flags['no-codex'], noAlias: flags['no-alias'], newNetwork: flags['new-network'], join: flags.join, pin: flags.pin, net: flags.net, token: flags.token || process.env.NATTERMATIC_TOKEN })
    }
    case 'node': {
      const { runNode } = await import('../src/node.js')
      const { Local } = await import('../src/local.js')
      const fs = await import('node:fs')
      const path = await import('node:path')
      const { homeDir } = await import('../src/config.js')
      // If another nattermatic node already serves this port (e.g. one a session started), the service
      // waits quietly and takes over when it exits, instead of crash-looping under launchd/systemd.
      // A node started on demand by a session (--on-demand) just exits: one node is enough.
      // Every attempt re-reads the config and honours `natter uninstall`, so a long-waiting
      // standby never revives an uninstalled node or serves a config that setup has since replaced.
      // Another nattermatic installed here may be newer (#4): its node runs instead, if it speaks this
      // protocol. --chosen: this is that node, so it doesn't look again.
      if (!flags.chosen && !fs.existsSync(path.join(homeDir(), 'disabled'))) {
        const { noteProgram, chooseProgram, runChosen } = await import('../src/programs.js')
        const { selfCmd } = await import('../src/claude.js')
        const { PROTO } = await import('../src/tls.js')
        noteProgram(homeDir(), selfCmd())
        const { CHANNEL, machineChannel } = await import('../src/config.js')
        const p = await chooseProgram(homeDir(), selfCmd(), { version: VERSION, proto: PROTO, channel: CHANNEL }, machineChannel())
        if (p) {
          const up = async () => { try { const h = await new Local(loadConfig()).health(); return !!h && !('foreign' in h) } catch { return false } }
          const r = await runChosen(p, { onDemand: !!flags['on-demand'], up, log: s => console.error(s) })
          if (r.stopped) process.exit(0)
          if (r.up || r.code === 0) process.exit(r.code)
          console.error(`it exited (${r.code}) before a node answered; running this one (${VERSION}) instead`)
        }
      }
      for (let waited = false; ;) {
        if (fs.existsSync(path.join(homeDir(), 'disabled'))) { console.error('nattermatic is uninstalled on this machine; not starting the node'); return }
        const cfg = loadConfig()
        try { await runNode(cfg); return } catch (e) {
          if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'EADDRINUSE') throw e
          const local = new Local(cfg)
          const h = await local.health()
          if (h && 'foreign' in h) { console.error(`port ${cfg.port} is in use by something else`); process.exit(1) }
          // nothing answered, but the port is held: most likely a node too busy to answer (#6), so it's
          // waited for like one that answers, rather than the service exiting to be restarted over and over
          const who = h ? `another nattermatic node (pid ${h.pid})` : `something that isn't answering (a busy nattermatic node?)`
          if (flags['on-demand']) { console.error(h ? `${who} is already running` : `${who} holds port ${cfg.port}`); return }
          if (!waited) { console.error(h ? `${who} is running; standing by` : `${who} holds port ${cfg.port}; standing by (see what it is with \`lsof -nP -iTCP:${cfg.port} -sTCP:LISTEN\`)`); waited = true }
          await new Promise(r => setTimeout(r, 5000))
        }
      }
    }
    case 'mcp': {
      const { runAdapter } = await import('../src/mcp.js')   // --check: loading it (and its dependencies) is the check
      if (flags.check) return console.log('ok')
      return runAdapter(loadConfig(), { name: flags.name, poll: !!flags.poll, channel: flags.channel ? true : undefined })
    }
    case 'wake': {                              // run by the Claude Code hook, not by people
      const { runWake } = await import('../src/wake.js')
      process.exit(await runWake())
    }
    case 'beat': {                              // run by the Claude Code heartbeat hook
      const { runBeat } = await import('../src/lease-cli.js')
      process.exit(await runBeat())
    }
    case 'doctor': {
      if (pos.length) throw new Error('usage: natter doctor')
      const { runDoctor } = await import('../src/doctor.js')
      process.exit(await runDoctor())
    }
    case 'lease': {
      const { runLease } = await import('../src/lease-cli.js')
      process.exit(await runLease(pos, flags, client))
    }
    case 'codex-beat': {                        // run by Codex's heartbeat hook (PostToolUse)
      const { runCodexBeat } = await import('../src/codex.js')
      process.exit(await runCodexBeat())
    }
    case 'codex-hook': {                        // run by Codex's SessionStart hook
      const { runCodexHook } = await import('../src/codex.js')
      process.exit(await runCodexHook())
    }
    case 'codex-wake': {                        // started by codex-hook, in the background
      const { runCodexWake } = await import('../src/codex.js')
      process.exit(await runCodexWake({ thread: flags.thread, pids: flags.pids, cwd: flags.cwd, codex: flags.codex }))
    }
    case 'claude': {
      const { launchClaude } = await import('../src/claude.js')
      const { Local } = await import('../src/local.js')
      return launchClaude(process.argv.slice(3), async () => new Local(loadConfig()).ensureNode())
    }
    case 'to': {
      if (pos.length < 2) throw new Error('usage: natter to <name@host> <message>')
      const local = await client()
      const r = await local.req('POST', '/local/send', { from: flags.from || 'cli', to: pos[0], body: pos.slice(1).join(' ') })
      return console.log(r.status)
    }
    case 'autonomy': {
      const { AUTONOMY, autonomy, savedAutonomy, readConfigFile, writeConfig } = await import('../src/config.js')
      const levels = Object.keys(AUTONOMY)
      const want = pos[0]?.trim().toLowerCase()
      if (pos.length > 1 || (pos.length && !levels.includes(want))) throw new Error(`usage: natter autonomy [${levels.join(' | ')}]`)
      // only on a machine that's set up: config.json written first would stop setup moving a home
      // from before the rename (~/.agentlink) into place
      loadConfig()
      const file = readConfigFile()          // a broken config.json is an error here, not a level
      if (want) writeConfig({ autonomy: /** @type {import('../src/config.js').Autonomy} */ (want) })
      else if (file?.autonomy !== undefined && !levels.includes(String(file.autonomy))) console.log(`config.json has autonomy "${file.autonomy}", which isn't a level: agents treat it as ask.`)
      const level = savedAutonomy()
      console.log(`${want ? 'Now' : 'Currently'} ${level}: on this machine, ${AUTONOMY[level].people}.`)
      const here = autonomy()
      if (here !== level) console.log(`NATTERMATIC_AUTONOMY=${process.env.NATTERMATIC_AUTONOMY} is set in this shell, so Claude Code sessions started from it use ${here} instead.`)
      if (!want) console.log(`Change it with: natter autonomy ${levels.join(' | ')}`)
      else console.log('Sessions started before nattermatic was last upgraded keep their old behaviour until they restart (or /reload-plugins).')
      return
    }
    case 'log': {
      if (pos.length) throw new Error('usage: natter log [--with <search>] [--limit <n>] [--follow] [--json]')
      const limit = flags.limit === undefined ? 50 : Number(flags.limit)
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) usage('--limit takes a whole number from 1 to 1000')
      const local = await client()
      if (flags.follow) local.startIfNone = false   // a node stopped meanwhile is reported, not started again
      const { runLog, jsonLine } = await import('../src/log.js')
      /** @param {any} r */
      const json = r => console.log(jsonLine({ id: r.id, from: r.from_addr, to: r.to_addr, sent_at: r.sent_at, state: r.state, role: r.role, body: r.body }))
      return runLog(query => local.req('GET', '/local/log', undefined, query), {
        match: flags.with || '', limit, follow: !!flags.follow,
        ...(flags.json ? { print: (/** @type {string} */ s) => console.error(s), onRow: json } : {}),   // notes to stderr, messages to stdout
      })
    }
    case 'watch': {
      if (pos.length) throw new Error('usage: natter watch [--port <n>] [--no-open]')
      const port = flags.port === undefined ? 0 : Number(flags.port)
      if (!Number.isInteger(port) || port < 0 || port > 65535) usage('--port takes a port number')
      const local = await client()
      local.startIfNone = false     // a viewer: if the node is stopped, it says so, and doesn't start it again
      const { startWatch, openLink } = await import('../src/watch.js')
      const w = await startWatch(local, { port })
      console.log(`Watching this machine's agents at:\n\n    ${w.url}\n\nThe link works once, in one browser tab. Ctrl-C to stop.`)
      if (!flags['no-open']) {
        const why = await openLink(w.url)
        if (why) console.log(`\nNot opened in a browser (${why}): open the link yourself.`)
      }
      await new Promise(res => { process.once('SIGINT', res); process.once('SIGTERM', res) })
      await w.close()
      return
    }
    case 'upgrade': {
      if (pos.length) throw new Error('usage: natter upgrade [--check] [--force] [--network] [--undo]')
      // releases are the stable channel: a machine following another isn't upgraded from them, by hand or not
      const { machineChannel } = await import('../src/config.js')
      const offChannel = () => {
        const ch = machineChannel()
        if (ch !== 'stable') throw new Error(`this machine follows the ${ch} channel, whose builds are installed by hand, so it isn't upgraded from releases. To go back to releases: natter channel stable`)
      }
      const { upgrade } = await import('../src/upgrade.js')
      const { appBundle } = await import('../src/self.js')
      let cfg
      try { cfg = loadConfig() } catch {}            // set up or not, it upgrades; where to note the latest release
      const app = appBundle()
      // the Mac app, set up: installed from GitHub's release and checked here, no script run
      if (app && cfg) {
        const path = await import('node:path')
        const { appUpgrade, undoLast, realDeps } = await import('../src/appupgrade.js')
        const deps = await realDeps()
        if (flags.undo) {
          const j = await undoLast(cfg.dir, deps, { force: !!flags.force })
          return console.log(`Put ${j.from} back (and the messages as they were before the upgrade to ${j.to}).`)
        }
        offChannel()
        process.exitCode = await appUpgrade({ app, dir: cfg.dir, db: path.join(cfg.dir, 'nattermatic.db'), running: VERSION, auto: !!flags.auto, force: !!flags.force, check: !!flags.check, hasten: !!flags.hasten, saw: flags.saw, deps })
      } else {
        if (flags.undo) throw new Error('natter upgrade --undo is for the Mac app')
        if (cfg) offChannel()
        process.exitCode = await upgrade({ version: VERSION, check: !!flags.check, force: !!flags.force, dir: cfg?.dir })
      }
      if (flags.network && !process.exitCode && cfg) {
        const { Local } = await import('../src/local.js')
        const r = await new Local(loadConfig()).req('POST', '/local/hello', undefined, '', 30_000)
        console.log(`Said hello to the ${r.members} other machine(s): those with auto-upgrade on check for the latest release.`)
      }
      return
    }
    case 'auto-upgrade': {
      const { AUTO_UPGRADE, autoUpgradeMode, readConfigFile, writeConfig } = await import('../src/config.js')
      const want = pos[0]?.trim().toLowerCase()
      if (pos.length > 1 || (want && !AUTO_UPGRADE.includes(/** @type {any} */ (want)))) throw new Error(`usage: natter auto-upgrade [${AUTO_UPGRADE.join(' | ')}]`)
      // installing code with no one watching is the user's own choice. Agents run commands without a
      // terminal, so this stops one turning it on in passing; one set on it could get round it (it runs
      // as the user), which is why agents are told never to change it
      if (want === 'on' && !process.stdin.isTTY) throw new Error('turning auto-upgrade on needs a terminal: run  natter auto-upgrade on  yourself')
      loadConfig()
      readConfigFile()
      if (want) writeConfig({ autoUpgrade: /** @type {any} */ (want) })
      const m = autoUpgradeMode()
      const { appBundle } = await import('../src/self.js')
      console.log(`${want ? 'Now' : 'Currently'} ${m}: ${m === 'on' ? 'this machine upgrades itself to a release that has been out, unchanged, for 24 hours, at night' : m === 'notify' ? 'sessions are told when a newer release is out' : 'nothing is said about new releases'}.`)
      if (m === 'on' && !appBundle()) console.log('This install isn\'t the Mac app, so it can\'t upgrade itself: sessions are told of new releases instead.')
      if (!want) console.log(`Change it with: natter auto-upgrade ${AUTO_UPGRADE.join(' | ')}`)
      return
    }
    case 'channel': {
      const { channel } = await import('../src/channel.js')
      if (pos.length > 1) throw new Error('usage: natter channel [stable | <name>]')
      return channel(pos[0]?.trim().toLowerCase())
    }
    case 'who': {
      const p = await (await client()).req('GET', '/local/peers')
      console.log(`${p.self} (this machine): ${p.local.join(', ') || '(no agents)'}`)
      for (const r of p.remote) console.log(`${r.host}: ${r.online ? (r.sessions.join(', ') || '(no agents)') : `offline${r.error ? ` — ${r.error}` : ''}`}`)
      return
    }
    case 'status':
      return console.log(JSON.stringify(await (await client()).req('GET', '/local/status'), null, 2))
    case 'invite': {
      const local = await client()
      if (pos.length) throw new Error('usage: natter invite [--list|--revoke]')
      if (flags.revoke) return console.log(`revoked ${(await local.req('POST', '/local/invite/revoke')).revoked} unused invite(s)`)
      if (flags.list) {
        const { invites } = await local.req('GET', '/local/invites')
        const { formatInvites } = await import('../src/setup.js')
        return console.log(formatInvites(invites))
      }
      const { invitePrompt } = await import('../src/setup.js')
      return console.log(invitePrompt(await local.req('POST', '/local/invite')))
    }
    case 'remove': {
      if (pos.length !== 1) throw new Error('usage: natter remove <host>')
      const r = await (await client()).req('POST', '/local/remove', { host: pos[0] })
      return console.log(`removed ${r.removed}: it can no longer send to or receive from this network`)
    }
    case 'compact': {
      if (pos.length) throw new Error('usage: natter compact [--yes]')
      const r = await (await client()).req('POST', '/local/compact', { confirm: !!flags.yes, force: !!flags.force }, '', 150_000)
      const off = r.offline.length ? [`Not reachable just now, so anything they've heard of is unknown here: ${r.offline.join(', ')}`] : []
      if (flags.yes) return console.log([`member list compacted: ${r.before} bytes to ${r.bytes}. Members: ${r.members.join(', ')}`, ...off].join('\n'))
      return console.log([
        `A snapshot would keep these machines: ${r.members.join(', ')}`,
        ...off,
        ...(r.caughtUp ? [] : ['Not every machine could be checked in time: run this again before going ahead.']),
        `The member list is ${r.bytes} bytes (limit ${r.limit}). A machine added that isn't listed above will need a new invite, and removed machines are forgotten.`,
        'A removal this machine has not heard of can be undone by this, if the machine that made it is removed too: check any machine you removed from elsewhere is gone from the list above.',
        'Run `natter compact --yes` to go ahead.',
      ].join('\n'))
    }
    case 'uninstall': {
      const { uninstall } = await import('../src/setup.js')
      return await uninstall()
    }
    case 'version': {
      if (!flags.json) return console.log(VERSION)
      const { PROTO } = await import('../src/tls.js')
      const { BIN } = await import('../src/self.js')
      // file: what this is underneath any launcher, so doctor can tell a wrapper from another install
      let file = BIN
      try { file = (await import('node:fs')).realpathSync(file) } catch {}
      const { CHANNEL } = await import('../src/config.js')
      return console.log(JSON.stringify({ version: VERSION, proto: PROTO, channel: CHANNEL, file }))
    }
    case 'help': {
      if (!pos.length) return console.log(mainHelp(VERSION))
      const c = findCommand(resolve(pos[0]))
      if (!c || c.hidden) return unknownCommand(pos[0])
      return console.log(commandHelp(c))
    }
    case 'completion': {
      if (pos.length !== 1) throw new Error('usage: natter completion <zsh | bash>')
      return process.stdout.write(completionScript(pos[0]))
    }
    case '__complete': {                         // for the completion scripts: never starts a node
      const { Local } = await import('../src/local.js')
      let local
      try { local = new Local(loadConfig()) } catch { return }
      const h = await local.health()
      if (!h || 'foreign' in h) return
      const p = await local.req('GET', '/local/peers', undefined, '', 3000).catch(() => null)
      if (!p) return
      if (pos[0] === 'hosts') return console.log(p.remote.map((/** @type {any} */ r) => r.host).join('\n'))
      const out = [...p.local.map((/** @type {string} */ n) => `${n}@${p.self}`),
        ...p.remote.flatMap((/** @type {any} */ r) => r.sessions.map((/** @type {string} */ n) => `${n}@${r.host}`))]
      return out.length && console.log(out.join('\n'))
    }
    default: return unknownCommand(first)
  }
}

async function client() {
  const { Local } = await import('../src/local.js')
  const local = new Local(loadConfig())
  local.startIfNone = true
  await local.ensureNode()
  return local
}

main().catch(e => { console.error(`natter: ${e instanceof Error ? e.message : e}`); process.exit(1) })
