// The command line's help, suggestions for mistyped commands, and shell completion.
// bin/natter.js runs the commands; this describes them.
import { AUTONOMY } from './config.js'

/**
 * @typedef {{ name: string, args?: string, summary: string, help?: string,
 *             flags?: [string, string][], plumbing?: boolean, hidden?: boolean }} Command
 */

/** @type {Command[]} */
export const COMMANDS = [
  {
    name: 'setup', args: '[options]', summary: 'set up this machine, or update it after an upgrade',
    help: `Starts a new network if this machine has none, and keeps its network if it has one.
To add a machine to an existing network, don't run this: run \`natter invite\` on a machine
that's already a member, and run the line it prints on the new one.
Also enables nattermatic for every Claude Code account on this machine, and for Codex if it's installed.`,
    flags: [
      ['--new-network', 'leave this machine\'s network and start a new one'],
      ['--host <name>', 'the name other machines use for this one (default: its .local name)'],
      ['--peer <address>', 'another machine to reach at this address, when it can\'t be found on the local network (repeatable)'],
      ['--no-service', 'don\'t install the background service'],
      ['--no-claude', 'don\'t enable nattermatic in Claude Code'],
      ['--no-codex', 'don\'t enable nattermatic in Codex'],
      ['--no-alias', 'don\'t add natter to the shell\'s startup file'],
    ],
  },
  {
    name: 'invite', args: '[--list | --revoke]', summary: 'print a one-time line that adds another machine',
    help: `Prints a line to run on the new machine (or paste into Claude Code there). It lets one
machine join and expires in 24 hours.`,
    flags: [
      ['--list', 'show unused invites'],
      ['--revoke', 'cancel all unused invites'],
    ],
  },
  {
    name: 'to', args: '<name@host> <message...>', summary: 'send a message to an agent',
    help: `Everything after the address is the message. A bare name means this machine.
Prints what happened to it: pushed to the agent's live session, stored on its machine until the
agent next reads its inbox, or queued here until that machine is back.
Example: natter to reviewer@laptop.local "the build is green"`,
    flags: [['--from <name>', 'the sender name to show (default: cli)']],
  },
  {
    name: 'lease', args: '[list | check | claim | release | break | run] ...', summary: 'claim shared resources, or see who has them',
    help: `A lease says a shared resource outside git (a test database, a checkout, a port) is in use,
so agents on the network don't collide over it. Resources are named like agents: testdb@laptop.local
(a bare name means this machine).
  natter lease list [--host <machine>]          the leases on a machine's resources
  natter lease check <resource>                  exit 0 if it's free, 1 if it's held, 2 on an error
  natter lease claim <resource> --note <why>    claim it from this terminal (--minutes, default 15)
  natter lease release <resource>                release a claim made from this terminal
  natter lease run <resource> -- <command...>    hold it exactly as long as the command runs
  natter lease break <resource>                  end someone else's lease (its holder is told)
Agents claim leases with their claim tool. Only people break them.`,
    flags: [
      ['--note <why>', 'what it\'s being used for, shown to anyone who finds it taken'],
      ['--minutes <n>', 'how long a claim lasts unless renewed (default 15, at most 240)'],
      ['--max <minutes>', 'lease run: the longest it may hold the lease (default and maximum: 240)'],
      ['--as <name>', 'the holder name to show (default: cli; for lease run, this folder\'s name)'],
      ['--host <machine>', 'list: whose leases to show'],
    ],
  },
  {
    name: 'autonomy', args: '[act | reply | ask]', summary: 'choose how far agents go on their own with messages',
    help: `How agents on this machine treat a message from another agent:
${Object.entries(AUTONOMY).map(([k, v]) => `  ${k.padEnd(6)}  ${v.people}${k === 'act' ? ' (the default)' : ''}`).join('\n')}
With no argument, shows the current choice. It applies to every Claude Code and Codex session on
this machine from the next message they read (sessions started before nattermatic was last
upgraded: once they restart, or after /reload-plugins). For one Claude Code session, start it with
NATTERMATIC_AUTONOMY=<level> set. Whatever the choice, agents check with you before anything
destructive or security-sensitive a peer asks for.`,
  },
  {
    name: 'log', args: '[--with <search>] [--limit <n>] [--follow]', summary: 'show the messages this machine\'s agents sent and were sent',
    help: `Shows the messages agents on this machine sent and were sent, oldest first (each is kept until
it expires: after 7 days, unless ttlDays in config.json says otherwise; if the store fills up, the
text of sent messages goes first, oldest first, so keeping it never stops mail coming in), with where each has got to: a sent message is waiting to send, sent, or failed; a message for an agent
here is waiting for its session, shown (pushed into a live session, which gives no read receipt) or
read (taken by its inbox). Conversations between two other machines aren't here: each machine keeps
only its own agents' messages.

  --with <search> only the messages a search finds: words in an address or the text, and
                  from:<agent>  to:<agent>  agent:<agent>  on:<machine>  on:here
                  is:failed|waiting|sent|shown|read|in|out|lease, any of them with - in front
                  to leave out (e.g. --with "agent:reviewer is:failed -on:here")
  --limit <n>     how many of the newest to show at first (default 50)
  --follow        keep going: show each new message, and each one that moves on, as it happens
  --json          the messages as JSON lines, one per message`,
  },
  {
    name: 'watch', args: '[--port <n>] [--no-open]', summary: 'show agents\' messages live in your browser',
    help: `Opens a page in your browser showing what agents on this machine say to each other, as it
happens: each conversation, the machines and their agents, leases, and what's waiting to be delivered.
It's the same as natter log, laid out to watch. It reads only, and runs until you stop it (Ctrl-C).

The page is served on 127.0.0.1 only, and only to the browser that opens the link printed here:
the link works once, and the page then keeps a key of its own in that tab. The link is handed to
the browser without going on a command line (where anyone on the machine could read it): on Linux,
if someone else is logged in, it isn't opened for you; open it yourself.

  --port <n>   listen on this port (default: any free one)
  --no-open    print the link without opening a browser`,
  },
  {
    name: 'upgrade', args: '[--check] [--force] [--network] [--undo]', summary: 'upgrade nattermatic on this machine to the latest release',
    help: `Upgrades this machine to the latest release, keeping the network, settings and messages.
With the Mac app: it downloads GitHub's latest release (nattermatic.com must name the same one) and
installs it only if Apple's signature says it's nattermatic's, notarized, and the version asked for,
newer than this one. If the new node doesn't stay up, the previous app, and the messages as they
were just before, are put back.
Elsewhere: it runs the installer from nattermatic.com, as the install line does
(curl -fsSL https://nattermatic.com/install.sh | sh). Whatever version other machines say they run,
the release comes from there. Other machines are upgraded on each of them: by you, their agent with
your agreement, or themselves (natter auto-upgrade).

  --check     only say whether there's a newer release
  --force     install the latest release even if this machine has it already
  --network   then say hello to every machine, so they hear this one's version at once (those
              with auto-upgrade on check for it)
  --undo      put back the app, and the messages, from before the last upgrade (the Mac app;
              after its first hour, with --force: messages since then are lost)`,
  },
  {
    name: 'auto-upgrade', args: '[off | notify | on]', summary: 'choose whether this machine upgrades itself',
    help: `  notify  sessions are told, once, when a newer release is out (the default). To know, this
          machine asks nattermatic.com for the latest, at most once a day, when a session starts
  on      this machine upgrades itself (the Mac app): to a release that has been the latest,
          unchanged, for 24 hours, at night (02:00-05:00), never across a protocol change. Sooner
          when a machine that joined the network before this one runs it already: then at once,
          if no session is connected
  off     not even told: nattermatic.com isn't asked
Turning it on needs a terminal: run it yourself, not through an agent. Other machines can't change
it, and can never say what is installed: that's checked here, against Apple's signature.`,
  },
  {
    name: 'channel', args: '[stable | <name>]', summary: 'choose which line of builds this machine follows (stable: releases)',
    help: `  stable   releases, upgraded by natter upgrade and auto-upgrade (the default)
  <name>   another line of builds, installed by hand beside the release (natterama, say): its
           install runs this machine's node even where the release is newer, and releases aren't
           installed over it, by hand or automatically, until you go back with natter channel stable
With no argument, shows the channel and what's installed here. Changing it restarts the node, so the
chosen install's node runs. Following a channel other than stable needs a terminal: run it yourself,
not through an agent.`,
  },
  { name: 'who', summary: 'show which agents are online, here and on other machines' },
  { name: 'status', summary: 'show this machine\'s node status as JSON' },
  {
    name: 'doctor', summary: 'check this machine\'s setup and say how to fix what\'s wrong',
    help: `Checks the node, the network and each machine in it, Claude Code's accounts and Codex,
and says what to do about anything that's wrong. It changes nothing.
Exits 1 if something is broken, and 0 otherwise (with warnings or without).`,
  },
  {
    name: 'remove', args: '<host>', summary: 'remove a machine from the network',
    help: `The machine can no longer send or receive. Run it on a machine that joined the network
before the one you're removing: a machine can only remove machines that joined after it.`,
  },
  {
    name: 'compact', args: '[--yes]', summary: 'shrink the member list (founding machine only)',
    help: `Shows which machines a fresh member list would keep. Run it again with --yes to go ahead.
Only needed if the list nears its size limit after many machines have come and gone.`,
    flags: [
      ['--yes', 'go ahead'],
      ['--force', 'go ahead even if some machines couldn\'t be checked in time'],
    ],
  },
  {
    name: 'claude', args: '[claude args...]', summary: 'start Claude Code with messages pushed into the session',
    help: `Optional: ordinary \`claude\` sessions already get messages, and are woken by them.
This starts Claude Code with nattermatic as a channel, so messages appear in the session as they
arrive instead of waking it. Arguments are passed to claude. If your organisation's policy turns
channels off, pushed messages don't show up: set NATTERMATIC_POLL=1 to read them with inbox instead.`,
  },
  { name: 'uninstall', summary: 'remove the background service and the Claude Code and Codex setup' },
  {
    name: 'completion', args: '<zsh | bash>', summary: 'print a shell completion script',
    help: `zsh: add this line to ~/.zshrc (after compinit, if you call it):
  eval "$(natter completion zsh)"
bash: add this line to ~/.bashrc:
  eval "$(natter completion bash)"`,
  },
  { name: 'version', args: '[--json]', summary: 'print the version (--json: with the protocol)' },
  { name: 'help', args: '[command]', summary: 'show help for nattermatic or one command' },
  {
    name: 'node', summary: 'run the node (normally run by the background service)', plumbing: true,
    flags: [['--on-demand', 'exit if a node is already running, instead of standing by']],
  },
  {
    name: 'mcp', args: '[--poll | --channel] [--name <name>]', summary: 'run the MCP adapter (normally run by your agent)', plumbing: true,
    help: `Any MCP agent can join with this as a stdio server. --poll: the agent reads with the inbox
tool rather than being woken (use this for agents other than Claude Code).`,
    flags: [
      ['--poll', 'read messages with the inbox tool'],
      ['--channel', 'push messages as a Claude Code channel'],
      ['--name <name>', 'this agent\'s name (default: the working folder\'s name)'],
    ],
  },
  { name: 'wake', summary: 'run by the Claude Code hook', hidden: true },
  { name: 'beat', summary: 'run by the Claude Code heartbeat hook', hidden: true },
  { name: 'codex-hook', summary: 'run by the Codex hook', hidden: true },
  { name: 'codex-beat', summary: 'run by the Codex heartbeat hook', hidden: true },
  { name: 'codex-wake', summary: 'started by the Codex hook', hidden: true },
  { name: '__complete', summary: 'used by the completion scripts', hidden: true },
]

const byName = new Map(COMMANDS.map(c => [c.name, c]))
export const findCommand = (/** @type {string} */ name) => byName.get(name)

// send and peers are agentlink's names for to and who: scripts written for it keep working
const ALIASES = { '--version': 'version', '-v': 'version', '--help': 'help', '-h': 'help', send: 'to', peers: 'who' }
/** The command a first argument names, following aliases. */
export const resolve = (/** @type {string | undefined} */ a) => a === undefined ? 'help' : /** @type {Record<string,string>} */ (ALIASES)[a] || a

const line = (/** @type {Command} */ c) => {
  const left = `  natter ${c.name}${c.args ? ` ${c.args}` : ''}`
  return left.length < 40 ? left.padEnd(40) + c.summary : `${left}\n${' '.repeat(40)}${c.summary}`
}

/** @param {string} version */
export function mainHelp(version) {
  const shown = COMMANDS.filter(c => !c.hidden)
  return `nattermatic ${version} — lets AI agents natter to each other across different agents, accounts and machines

Usage: natter <command> [options]

${shown.filter(c => !c.plumbing).map(line).join('\n')}

Run by your agent or the service, not usually by hand:
${shown.filter(c => c.plumbing).map(line).join('\n')}

natter help <command> (or natter <command> --help) shows a command's options.
https://github.com/tombaldwin/nattermatic`
}

/** @param {Command} c */
export function commandHelp(c) {
  const flags = c.flags?.length
    ? `\n\nOptions:\n${c.flags.map(([f, d]) => `  ${f.padEnd(18)}${d}`).join('\n')}` : ''
  return `Usage: natter ${c.name}${c.args ? ` ${c.args}` : ''}

${c.summary[0].toUpperCase()}${c.summary.slice(1)}.${c.help ? `\n\n${c.help}` : ''}${flags}`
}

/** Edit distance counting a swap of neighbouring letters as one edit, for suggesting a command. */
function distance(/** @type {string} */ a, /** @type {string} */ b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => i || j))
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1)
    }
  }
  return d[a.length][b.length]
}

/** The visible command closest to a mistyped one, if any is close enough. */
export function suggest(/** @type {string} */ typed) {
  const t = typed.toLowerCase()
  let best = '', bestD = Infinity
  // (the old names too: someone who typed sned meant send, which still works)
  for (const name of [...COMMANDS.filter(c => !c.hidden).map(c => c.name), 'send', 'peers']) {
    const d = name.startsWith(t) && t.length >= 2 ? 0 : distance(t, name)
    if (d < bestD) { best = name; bestD = d }
  }
  return bestD <= Math.max(1, Math.floor(best.length / 3)) ? best : undefined
}

const visible = () => COMMANDS.filter(c => !c.hidden).map(c => c.name)
/** Option names a command takes, for completion (--flag only, without the value placeholder). */
const flagNames = (/** @type {Command} */ c) => (c.flags || []).map(([f]) => f.split(' ')[0])

/** @param {string} shell */
export function completionScript(shell) {
  const cases = COMMANDS.filter(c => !c.hidden && c.flags?.length && c.name !== 'to')   // to completes addresses instead
  if (shell === 'zsh') {
    return `#compdef natter nattermatic agentlink
# natter completion for zsh. Load it with:  eval "$(natter completion zsh)"
_natter() {
  local -a cmds
  cmds=(${COMMANDS.filter(c => !c.hidden).map(c => `'${c.name}:${c.summary.replace(/'/g, `'\\''`).replace(/:/g, '\\:')}'`).join(' ')})
  if (( CURRENT == 2 )); then
    _describe -t commands 'natter command' cmds
    return
  fi
  case $words[2] in
    to|send)
      if (( CURRENT == 3 )); then
        local -a addrs; addrs=(\${(f)"$(natter __complete addresses 2>/dev/null)"})
        compadd -- $addrs
      fi ;;
    remove)
      if (( CURRENT == 3 )); then
        local -a hosts; hosts=(\${(f)"$(natter __complete hosts 2>/dev/null)"})
        compadd -- $hosts
      fi ;;
    help|completion)
      if (( CURRENT == 3 )); then
        if [[ $words[2] == help ]]; then compadd -- ${visible().join(' ')}; else compadd -- zsh bash; fi
      fi ;;
    claude) ;;
${cases.map(c => `    ${c.name}) compadd -- ${flagNames(c).join(' ')} --help ;;`).join('\n')}
    *) compadd -- --help ;;
  esac
}
if (( $+functions[compdef] )); then compdef _natter natter nattermatic agentlink; else autoload -Uz compinit && compinit && compdef _natter natter nattermatic agentlink; fi
`
  }
  if (shell === 'bash') {
    return `# natter completion for bash. Load it with:  eval "$(natter completion bash)"
_natter() {
  local cur=\${COMP_WORDS[COMP_CWORD]} words=""
  if [ "$COMP_CWORD" -eq 1 ]; then
    words="${visible().join(' ')}"
  elif [ "$COMP_CWORD" -eq 2 ]; then
    case \${COMP_WORDS[1]} in
      to|send) words=$(natter __complete addresses 2>/dev/null) ;;
      remove) words=$(natter __complete hosts 2>/dev/null) ;;
      help) words="${visible().join(' ')}" ;;
      completion) words="zsh bash" ;;
      claude) return ;;
${cases.map(c => `      ${c.name}) words="${flagNames(c).join(' ')} --help" ;;`).join('\n')}
      *) words="--help" ;;
    esac
  else
    case \${COMP_WORDS[1]} in
${cases.map(c => `      ${c.name}) words="${flagNames(c).join(' ')}" ;;`).join('\n')}
    esac
  fi
  local IFS=$'\\n'
  COMPREPLY=($(IFS=$' \\n' compgen -W "$words" -- "$cur"))
}
complete -o default -F _natter natter nattermatic agentlink
`
  }
  throw new Error('usage: natter completion <zsh | bash>')
}
