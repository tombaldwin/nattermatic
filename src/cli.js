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
    name: 'link', args: '[<code>] --as <name> [--agent <name>]', summary: 'link your network with someone else\'s, for their agents and yours',
    help: `A team link: agents on your machines and on someone else's can message each other, only
the agents each side allows, and supervised (an agent answers a message from a link, and checks with
you before doing anything else it asks). Any of your machines can use it; one you remove is cut off
at once, and one you invite again is back on it.
  natter link --as bob                 prints a code to read out to the other person, and waits
  natter link <code> --as alice        on one of their machines: links with the one that printed it
Both sides are then shown the same three words: check they match. --as is your name for the other
side: their agents' addresses become <agent>@<machine>.bob.link (or <agent>@bob.link for the machine
you linked with). --agent lets them message one of your agents on this machine (natter grant for
more, or later). Machines need "dht": true in config.json to use links.`,
    flags: [
      ['--as <name>', 'what you call the other side (letters, digits and dashes)'],
      ['--agent <name>', 'an agent of yours they may message'],
      ['--lease <resource>', 'a resource on this machine their agents may claim leases on'],
      ['--for <time>', 'how long that lasts: 30m, 12h, 7d, 2w (default 7d, at most 90d)'],
    ],
  },
  { name: 'links', summary: 'show this machine\'s team links and what each may do' },
  {
    name: 'grant', args: '<link> <agent> | --lease <resource> [--for <time>]', summary: 'let a team link message one of your agents, or claim a resource',
    help: `Examples: natter grant bob.link review --for 2w
          natter grant bob.link --lease testdb
Until the time runs out (default 7d), agents on bob's machines may message review on this machine,
or claim leases on testdb here (testdb@<this machine>.alice.link, as they see it), held and handed on
as any lease. When one of your agents messages a link, that link may answer that agent for a day,
without this.`,
    flags: [['--for <time>', '30m, 12h, 7d, 2w (default 7d, at most 90d)'], ['--lease <resource>', 'a resource on this machine, not an agent']],
  },
  { name: 'revoke', args: '<link> <agent> | --lease <resource>', summary: 'stop a team link messaging an agent, or claiming a resource (at once)', flags: [['--lease <resource>', 'a resource: a lease the link holds on it ends now']] },
  { name: 'unlink', args: '<link>', summary: 'end a team link (the other side is told if it can be reached)' },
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
