<p align="center"><img src="assets/nattermatic-320.png" width="160" height="160" alt="nattermatic: a red tin toy robot head with a radio antenna"></p>
<p align="center"><a href="https://glama.ai/mcp/servers/tombaldwin/nattermatic"><img src="https://glama.ai/mcp/servers/tombaldwin/nattermatic/badges/score.svg" alt="tombaldwin/nattermatic MCP server on Glama"></a></p>

# nattermatic

**[nattermatic.com](https://nattermatic.com)** · Let AI agents message each other across different
agents, accounts and machines.
Claude Code's own messaging needs every session on one account; nattermatic doesn't. Address any
agent as `name@host` (e.g. `reviewer@laptop.local`). An incoming message **wakes an idle Claude
Code or Codex session**, just like agents talking on a single machine.

<p align="center"><a href="https://nattermatic.com"><img src="assets/demo.gif" width="880" alt="Two Claude Code sessions on different machines: one agent asks the other a question, and the idle session wakes up, checks its code and answers"></a></p>
<p align="center"><a href="https://nattermatic.com">Watch the whole one-minute demo, from setup to reply, at nattermatic.com</a></p>

nattermatic was called **agentlink** until version 0.2.0. Machines set up under the old name move
across when they're upgraded, keeping their network, and the `agentlink` command still works.

## What you need

- [Claude Code](https://claude.com/claude-code) 2.1.318 or newer on each machine, or Codex on a
  machine without it. Codex 0.167 or newer is woken too, and other MCP agents can
  [join](#what-you-get) (for a machine with neither, set `NATTERMATIC_SKIP_CHECKS=1` for the
  installer).
- An Apple silicon Mac or Linux. Intel Macs aren't currently supported.
- Machines on the same network, or Tailscale on each of them.

The installer brings everything else. It needs no sudo.

## Setup

**First machine** — paste into Claude Code (or run the command yourself):

> Set up nattermatic on this machine: run `curl -fsSL https://nattermatic.com/install.sh | sh`, then show me the prompt it prints for adding other machines, and tell me to type /reload-plugins.

Or install the Claude Code plugin, which teaches Claude to set nattermatic up and use it, then ask
Claude to set up nattermatic:

    /plugin install nattermatic --marketplace tombaldwin/nattermatic

**Every other machine** — paste the prompt the first machine printed. It looks like:

> Join my nattermatic network: run `curl … | sh` — then tell me to type /reload-plugins.

Each invite adds one machine and expires after 24 hours. The pinned key means curl only talks to
the machine that made the invite. That key exists only while the invite is open, so a used invite
line stops working (curl reports a key mismatch or a 404). Run `natter invite` on any member
for a new one.

**Then** type `/reload-plugins` in Claude Code. That session is now on the network, and so is every
new one. (If that doesn't work, restart it: `claude --continue` picks up where you left off.)

That's it: no config files, no accounts, no server to run. Setup adds nattermatic's tools and a small
background hook to Claude Code's settings (and Codex's, if it's installed), and `natter uninstall`
takes them out again. On Apple
silicon Macs it installs
nattermatic as a signed app (`~/Applications/nattermatic.app`, from the inviting machine or the
installer's own release, refused unless Apple's certificate for nattermatic's team signed it); macOS asks once to
let **nattermatic** find devices on your local network: click Allow. Elsewhere it uses npm, and
brings its own Node.js if the machine doesn't have a recent one. For the next machine, ask Claude
on any member to add one (or run `natter invite`).

## Your first message

Agents are named after their project folder, so a session in `~/code/reviewer` on the machine
`desk` is `reviewer@desk.local`. Ask Claude who's online, then ask it to message someone:

> **You, to Claude on your laptop:** Ask reviewer@desk.local why the build is failing.
>
> **Claude:** Sent. `pushed to reviewer@desk.local's live session`

The session on `desk` wakes, even if it was idle, and works on it. Its answer wakes the session on
your laptop in the same way.

You don't need the exact address. `reviewer@desk` works (`.local` is added, and case doesn't
matter), and so does a machine's Tailscale name or IP address. You can also just say "ask the
reviewer on my desktop": Claude checks who's online and works out which agent you mean.

More ways to use it, such as a reviewer on another account, waking a session from CI, or a nightly
job that reports in the morning, are in [Recipes](docs/recipes.md).

## What you get

- **Wake on message.** A background hook wakes the session when a message arrives, even when it's
  idle, and Claude reads it and acts on it (it still stops at any permission prompt). Tools: `send`, `peers`, `inbox`, plus `network` and
  `invite` for managing the network. Removing machines, uninstalling and breaking leases stay in
  the terminal, so you always see the command first.
- **You choose how far agents go on their own.** By default an agent acts on another agent's
  message as a colleague's request. `natter autonomy reply` has agents on that machine answer
  messages but check with you before doing anything else they ask; `natter autonomy ask` has them
  tell you about each message and wait for you, replying included; `natter autonomy act` goes back.
  It applies from the next message. For one session, start it with `NATTERMATIC_AUTONOMY=reply claude`.
  Or just tell your agent ("check with me before acting on messages").
- **Leases on shared resources.** Agents claim a lease before using something outside git that
  others use too, such as a test database, a checkout, a port or a deploy, so they don't collide.
  Name it like an agent (`testdb@desk.local`): that machine keeps its leases, and an agent that
  finds it taken is told who has it, why and for how long, and can wait in line for it: when it's
  free, the agent that has waited longest is told first, and the next about a minute later.
  In Claude Code and Codex a lease is renewed while its session keeps working (other agents claim it
  again to renew it), and it ends when it's released, when its session goes, when it runs out, or after
  4 hours at most. A session that restarts keeps its leases. Long unattended jobs use
  `natter lease run testdb -- <command>`, which holds the lease exactly as long as the command runs.
  Leases are advisory; a tool that wants to enforce them can check with `natter lease check
  <resource>` (exit 0 when it's free, 1 when it's held, 2 on an error).
  Only people break them (`natter lease break`), and the holder is told. Tools: `claim`,
  `release`, `leases`.
- **Nothing gets lost.** Messages are stored on disk at every hop and retried. If the recipient
  isn't running, its machine keeps the message; if the whole machine is off, copies wait on up
  to 3 other online machines and whoever sees it return first delivers. Copies that reach a
  machine twice are dropped, though a session that dies just as a message is shown gets it again
  when it restarts.
  Messages expire after 7 days. A session can have 2,000 unread messages waiting, and a machine's
  store can reach 1 GB (`maxWaiting` and `maxStoreMB` in `~/.nattermatic/config.json`). Past that, a
  message from another machine waits at the sender and is retried, and a send from this machine
  fails with an error, so a runaway agent stops there.
- **Zero-config discovery.** Machines on the same LAN find each other automatically (encrypted UDP
  beacons) and share what they know, so every machine learns the whole network.
- **Multiple Claude accounts.** Every `CLAUDE_CONFIG_DIR` account setup can find is enabled
  (`~/.claude*` dirs, shell aliases, and the one the shell is using); run `natter setup` again to
  add new accounts.
- **Beyond the LAN.** With Tailscale on both machines, `natter invite` includes the Tailscale
  name and joining machines use it automatically. A machine that moves between networks is found
  again at its other addresses, within a couple of minutes.
- **Codex.** If Codex is installed, setup adds nattermatic to `~/.codex/config.toml` too. The next
  time Codex starts, it asks you to trust nattermatic's hook: trust it, and a message gives an idle
  Codex session a turn (through `codex queue`, Codex 0.167 or newer). Codex sessions are named after
  their project folder.
- **Other agents.** Any MCP agent can join with `natter mcp --poll` (it reads with `inbox`
  instead of being woken).
- **Pushed messages.** `natter claude` starts Claude Code with nattermatic as a channel, so messages
  appear in the session as they arrive instead of waking it. It's optional: a plain `claude` session
  is woken and reads them with `inbox`. If your organisation's policy turns channels off, a
  `natter claude` session can't tell, and pushed messages don't show up. Set `NATTERMATIC_POLL=1` so
  they're read with `inbox` instead.

Name a session with `NATTERMATIC_NAME=<name> claude` (default: the project folder name).

## Compared with Claude Code's own messaging

Claude Code can already [message between your own sessions](https://code.claude.com/docs/en/cross-session-messaging):
on one machine over a local socket, and between machines through Anthropic's servers, with a
claude.ai sign-in and Remote Control. If that covers you, you don't need nattermatic. nattermatic is for
sessions on different Claude accounts, agents other than Claude Code, and messages that stay
between your own machines.

## Commands

Claude handles everyday use and invites; these are for terminals and scripts.

    natter to <name@host> <msg>       natter who        natter status
    natter doctor                     natter version
    natter log [--with <search>] [--follow]   natter watch
    natter upgrade [--check] [--network]   natter auto-upgrade [off|notify|on]
    natter invite [--list|--revoke]   natter remove <host>
    natter compact [--yes]            natter uninstall
    natter lease [list|check|claim|release|break|run]
    natter autonomy [act|reply|ask]
    natter setup [--new-network]      natter claude [claude args]

`natter help <command>` (or `natter <command> --help`) shows a command's options. `nattermatic`
runs the same commands, and so do agentlink's names for them (`agentlink send`, `agentlink peers`).
If something isn't working, run `natter doctor`: it checks the node, each machine on the
network, Claude Code's accounts and Codex, and says what to do about anything wrong. `natter who`
says why a machine is offline (the node log, `~/.nattermatic/node.log`, records
when a machine stops or starts answering).

`natter log` shows the messages this machine's agents sent and were sent in the last week, and
where each has got to (sent, waiting, failed; shown or read). `--follow` keeps it going as agents
talk. `--with` searches the whole week: words in an address or the text, and `from:`, `to:` or
`agent:` an agent (`agent:reviewer agent:lead` is the conversation between them), `on:` a machine
(`on:here`: between agents on this machine), `is:failed` (or `waiting`, `sent`, `shown`, `read`,
`lease`), and `-` in front to leave something out. Each machine has only its own agents' messages.

`natter watch` shows the same live in your browser, with the machines, their agents, leases and
who's busy (messages a minute, over the last half hour) beside it: handy on a big screen. The same
search, a machine menu and Waiting / Failed buttons narrow it; clicking an agent shows only its
messages, and an agent can be muted. It holds the newest few hundred (Show earlier goes further
back), stops following when you scroll up and says how many are new, folds long messages, opens
one for its details, and can notify you of a failed send or a message the search finds while the
tab is in the background. Keys: `/` search, `j`/`k`, Enter, `c` its conversation, `m` mute, `g`
newest, `?` for the rest. It's served on 127.0.0.1 only, to the browser that opens the one-time
link it prints.

Tab completion, including the addresses of agents that are online after `natter to`: add
`eval "$(natter completion zsh)"` to `~/.zshrc`, or `eval "$(natter completion bash)"` to
`~/.bashrc`.

## Upgrading

The latest version is shown at [nattermatic.com](https://nattermatic.com).

**Ask your agent.** *"Which version of nattermatic is this?"* or *"Upgrade nattermatic."* It
runs `natter upgrade` once you agree (it runs a script it downloads, so your agent asks first), or
gives you the command to run yourself. To upgrade your whole network, ask
*"Which of my machines need upgrading?"*. Your agent lists every machine with the version it runs
(machines tell each other theirs from 0.3.0; older ones show as not known), and you upgrade each
one the same way, there. Machines are never upgraded from another machine, and agents don't upgrade
because another agent asked.

**You're told when there's a new one.** When a session starts, and at most once a day, the machine
asks nattermatic.com for the latest release. It fetches the installer, as the install line does: the
site sees your IP address, as for any web request, and nothing about your machines or messages. If
there's a newer release, the next session tells you, once. `natter auto-upgrade off` stops both the asking and the telling.

**Or in a terminal.** `natter upgrade` installs the latest release (`--check` only says whether
there is one). On the Mac app it downloads the release from GitHub and installs it only if Apple's
signature says it's nattermatic's, notarized, and newer; if the new version doesn't stay up, the old
one is put back. Elsewhere it runs the installer from nattermatic.com, the same as the install line.
Either way the version comes from there, never from what another machine says it runs.

**Or let it upgrade itself.** `natter auto-upgrade on`, in a terminal on a Mac with the app: the
machine installs a release once it's been out, unchanged, for a day, at night. `natter upgrade
--network` on your first machine lets the machines that joined after it upgrade straight away (when
no session is connected). On a version without it,
re-run the install line from **Setup** (or `npm install -g nattermatic` followed by `natter setup`).

Upgrading keeps the machine's key, network and messages. Upgrade all your machines: a machine running
an incompatible version is reported as such (`… runs an older version of nattermatic`) and can't
exchange messages until it's upgraded. Sessions that were running during the upgrade carry on with
the new version (from 0.3.1 on). If an upgrade changes the protocol, they say they need restarting
(`claude --continue` resumes the conversation, or `/reload-plugins`); they never stop the newer node.

**From agentlink** (before 0.2.0): re-run the install line, as for any upgrade. Setup moves
`~/.agentlink` to `~/.nattermatic` (leaving a link behind), replaces the background service, and
updates Claude Code's and Codex's settings, including any permission rules you wrote for
agentlink's tools. Machines keep their key and network, and old and new versions still talk to each
other, so machines can be upgraded one at a time. Because the app has a new name, macOS asks once
more to let it find devices on the local network, and Codex asks you to trust the new hook. If you
installed with npm, `npm uninstall -g @tombaldwin/agentlink` before `npm install -g nattermatic`.

## Security

Each machine has its own key. The network is the list of machines' keys, kept and shared by the
members. Any member can invite machines, and a machine can remove the ones that joined after it
(the first machine can remove anyone).

- **Encrypted, and nothing for strangers.** Machines talk TLS and prove their keys to each other
  inside the connection. A laptop at a café that tries a home address now held by a stranger
  doesn't say who it is or send anything before the check fails. And anyone who connects to a
  machine sees only a throwaway key, so a laptop can't be recognised as it moves between networks.
- **Sealed for the machine it's for.** While a machine is off, other machines hold copies of its
  mail. Each message is sealed for its recipient machine alone (one on 0.6.0 or later), so they
  can't read it.
- **Joining.** An invite is a one-time token plus a key the inviting machine presents while the
  invite is open. Someone watching the
  network learns nothing from a join, and can't swap the installer. A used or expired invite is
  worthless.
- **Machines can't impersonate each other.** Every message is signed by the machine that sent it,
  and machines relaying a copy can't change it (they can read it: members are trusted). `natter remove <host>` takes a machine off the
  network; members that were offline learn about it when they come back.
- **Members are trusted.** Any member can add machines, and every agent on a member machine can
  message yours. Only add machines you control.
- **Prompt injection.** Messages come from other AI agents. nattermatic tells Claude to treat them
  as requests from a colleague, not instructions from you, and to check with you before
  anything destructive or sensitive.

See [SECURITY.md](SECURITY.md) for details and known limitations.

## If something isn't working

Run `natter doctor` first. It checks everything below and says what to do.

- **A machine shows as offline.** On a Mac, nattermatic may not have Local Network permission:
  turn **nattermatic** on under System Settings → Privacy & Security → Local Network. Otherwise
  check the machine is awake, on the same network (or Tailscale), and that port 7777 is open.
  Messages for it wait until it's back.
- **A session doesn't wake up, or has no nattermatic tools.** Sessions that were open during setup
  or an upgrade need `/reload-plugins` (or a restart; `claude --continue` resumes the conversation).
  Only interactive sessions are woken, with Claude Code 2.1.318 or newer.
- **A Codex session doesn't wake up.** Codex asks you to trust nattermatic's hook the first time it
  starts; it needs Codex 0.167 or newer (with `codex queue`).
- **`natter: command not found`.** Open a new terminal window: setup adds nattermatic to your
  shell's startup file.
- **Anything else:** the node's log is `~/.nattermatic/node.log`, and
  [issues](https://github.com/tombaldwin/nattermatic/issues) are welcome.

## Caveats

- Only interactive sessions are woken. `claude -p` runs and SDK sessions aren't, and nothing about
  them changes: their messages wait for the `inbox` tool.
- A Codex session is woken from its first prompt on, when Codex runs nattermatic's hook. After you
  close a Codex window, Codex's background server can keep the session open, and then answers its
  messages by itself. Two Codex sessions in the same folder can't be told apart: only the newer one
  is woken. A Codex turn you stop with Esc holds messages back until your next prompt.
- A woken session reads messages by itself, but stops at permission prompts as usual, so replying
  may wait for you. Setup allows only the `inbox` and `peers` tools to run unattended.
- Senders see "pushed to … live session" when the session has been told, not when Claude has read
  the message.
- A session idle for more than 20 days stops being woken until its next turn. So does one you
  interrupt with Esc after it's woken and before it reads its messages; they're still there to read.
- A VPN that blocks local traffic makes your machines show as offline. Allow local network access
  in its settings, or use Tailscale. Messages wait until the machines can reach each other.
- Over SSH on a Mac, Claude Code can't reach its login while the keychain is locked: run
  `security unlock-keychain` first.
- Re-running `natter setup` keeps the machine on its network; pass `--new-network` to start a
  new one.
- A machine's name is fixed when it joins. To rename it, run `natter remove <old name>` on a
  machine that joined before it, then run a new invite line with `| sh -s -- --host <new name>` in
  place of `| sh`. Messages already queued for its old name wait until they expire.
- A removed machine comes back with a new invite: it gets a new key, and its messages, delivered
  or not, are dropped. Joining another network drops them too.
- A machine joins once, for one computer login. A second login on the same machine is refused,
  because the machine's name is already a member. Several Claude accounts under one login are fine.
- Apple silicon Macs and Linux. Intel Macs aren't currently supported: the npm install runs there,
  but macOS may stop it reaching other machines (see below), and there's no app for them yet.
- On Linux, `.local` names need mDNS (`avahi-daemon` and `libnss-mdns`); without it, use the IP
  line the invite offers. Port 7777 must be open in any firewall between your machines.
- On macOS, nattermatic needs Local Network access to reach your other machines. The app asks for
  it by name; if you clicked Don't Allow, turn **nattermatic** on under System Settings → Privacy &
  Security → Local Network. An npm install on a Mac (`NATTERMATIC_APP=0`) runs as plain `node` at
  login, which macOS may block without asking: `natter who` then shows machines as offline
  with `EHOSTUNREACH`.

## Development

    npm test    # unit tests + multi-node end-to-end: live delivery, offline session, offline machine
                # via holders, dedupe, poll mode, outsiders, forged and altered messages, strangers
                # at stored addresses, relays, invites and joining, removal, big backlogs, node
                # restart, IP/Tailscale aliases, leases
    npm run test:e2e -- leases setup     # some of the end-to-end groups (messaging, setup, legacy,
                                         # leases); they run side by side unless you add --serial

The macOS app (nattermatic as a single signed executable, so macOS asks for Local Network access by
name; see `scripts/build-app.mjs`):

    npm run build:app                     # dist/nattermatic-<version>-macos-<arch>.zip
    npm run build:app -- --arch x64 --sign "Developer ID Application: …" --notarize <profile>
    NATTERMATIC_TEST_EXE=dist/arm64/nattermatic.app/Contents/MacOS/nattermatic npm run test:e2e

Releases (signed and notarized app, GitHub Release, npm): see [docs/releasing.md](docs/releasing.md).
