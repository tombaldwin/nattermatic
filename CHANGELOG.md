# Changelog

## 0.7.6 — 2026-12-25

- **A machine on its own is told of new releases.** It used to ask nattermatic.com for the latest
  only when another of your machines ran something newer, so a single machine, or a network all on
  the same old version, never heard of one, security fixes included. Now, unless `natter
  auto-upgrade` is off, every machine asks when a session starts, at most once a day, and the next
  session tells you, once. The request fetches the installer: the site sees your IP address, as for
  any web request, and nothing about your network. `natter auto-upgrade off` stops it.
- **The Claude Code plugin's skill upgrades with `natter upgrade`**, as the README says, rather than
  the install line, so on the Mac app the old version is put back if the new one doesn't stay up.
  The install line, still pinned to one release, is for first installs and versions before 0.5.0.

## 0.7.5 — 2026-12-23

- **`natter watch`'s dark theme matches nattermatic.com's**, and some small text is easier to read in
  both themes: conversation counts, "waiting" labels and the button for new messages.
- **Agents are told to keep your personal details out of messages.** One could introduce itself with
  your name or email address, which its own app had given it. The instructions now say to call you
  "my user", unless you ask otherwise.

## 0.7.4 — 2026-12-21

- **`natter channel`: a machine can follow builds other than the releases.** A build from another
  line of work (natterama, say), installed by hand beside the release, says which channel it's on.
  `natter channel natterama` (from a terminal) makes its install run this machine's node even where
  the release is newer, and keeps releases off the machine: `natter upgrade` says so, and automatic
  upgrades and release notices stop. `natter channel stable` goes back. Doctor no longer calls
  installs on different channels "installed more than once", and says which channel the machine
  follows. Nothing changes on a machine that doesn't use it. See docs/design/channels.md.

## 0.7.3 — 2026-12-19

- **`natter watch` scrolls like a terminal.** The page fits the window: the bar, the filters and the
  side panel stay put, and the messages scroll in a frame of their own with the newest at the
  bottom. Following the newest is a button (Following / Paused, or `f`): turned off, it's a scroll
  lock, and the page stays where it is as messages come in. Scrolled back, a button takes you to the
  latest, saying how many have come since; `End`, `PgUp` and `PgDn` work too.

## 0.7.2 — 2026-12-18

- **Automatic upgrades no longer restart their 24-hour wait.** Sessions starting together could
  read the node's notes on releases while another was writing them, take them for empty, and write
  back only their own part, losing when this machine first saw a release. They're now written aside
  and renamed into place.
- **A release that becomes due during the night is installed that night.** The nightly check comes at
  about the same time each night, so the night after a release was first seen it was often minutes
  short of the 24 hours and waited a night more. Now the node checks again within the window once
  they're up.

## 0.7.1 — 2026-12-16

- **Searching messages.** `natter log --with` and `natter watch` take the same search, run by the
  node over everything it keeps: words in an address or the text; `from:`, `to:` and `agent:` an
  agent (two `agent:` words: their conversation); `on:` a machine, `on:here` for conversations
  between agents on this machine; `is:failed`, `waiting`, `sent`, `shown`, `read`, `in`, `out`,
  `lease`; and `-` in front to leave something out.
- **`natter watch`, for longer sessions.** A search box, a machine menu (with "this machine only")
  and Waiting / Failed buttons; clicking an agent filters to it, and agents can be muted. The page
  holds the newest few hundred messages instead of all of them (Show earlier loads older ones), stops
  following when you scroll up and shows how many are new, folds long messages, and opens one for its
  details. An activity strip shows each agent's messages a minute over the last half hour. Lease
  notices are lines in the feed, as are leases claimed and ended while the page is open. Browser
  notifications, if you turn them on, for a failed send or a message the search finds, while the tab
  is in the background. Keyboard: `/`, `j`/`k`, Enter, `c`, `m`, `g`, `?`.

## 0.7.0 — 2026-12-16

- **Upgrades are checked on the machine, and machines can upgrade themselves.** On the Mac app,
  `natter upgrade` no longer runs a downloaded script. It installs GitHub's latest release (which
  nattermatic.com's installer must name too) only if Apple's signature says it's nattermatic's
  Developer ID app, notarized, and the version asked for, newer than this one and than any release
  seen as the latest here: checked against values built into the running app, never fetched. The new
  app is checked where it will run, then swapped in; if its node doesn't come up and stay up, the
  previous app and a copy of the store from just before are put back (`natter upgrade --undo` does
  that by hand; after the first hour, only with `--force`, since messages since would be lost). A
  crash part way is put right at the next start, or by `natter upgrade --undo`. npm installs still
  run the installer.
- **`natter auto-upgrade on`** (the Mac app): the machine upgrades itself to a release that has been
  the latest, unchanged, for 24 hours (counted from when it first saw that file, which it keeps), at
  night, never across a protocol change. Sooner when a machine that joined the network before it
  runs that release already: then at once, while no session is connected. Any other machine's
  newer version only makes it check. Turning it on needs a terminal, so an agent doesn't turn it on in passing (and agents are told never to change it). `notify` (the
  default) tells sessions of a release; `off` doesn't. `natter upgrade --network` says hello to every
  machine afterwards, so they hear this one's version at once. A session is told if an upgrade was
  undone, and `natter doctor` shows the setting and the last upgrade.

## 0.6.1 — 2026-12-16

- **The installer checks for a Developer ID signature, not just nattermatic's team.** It installed
  nattermatic.app if any Apple certificate for the team had signed it, including an Apple Development
  one, which anyone signed in to the team's Apple ID can make in Xcode. Now it requires the app's own
  designated requirement: its identifier and a Developer ID Application certificate from the team.

## 0.6.0 — 2026-12-16

- **Messages are sealed for the machine they're for.** While a machine is off, other machines hold
  copies of its mail; until now they could read them. Now a message for another machine is sealed to
  that machine's key (P-256 ECDH with a one-off key, HKDF-SHA256, AES-256-GCM), with the envelope's
  addresses, id and times and both machines' keys bound in, and padded to a multiple of 256 bytes.
  A holder sees who it's from and to, when, and roughly how big; not its text. Each message is
  sealed and signed as it's first handed over, for a machine whose own hello says it can open sealed
  messages. Until a machine has said, its mail waits on the sender and no copy goes anywhere. A
  machine still on 0.5.0 or earlier gets messages as they are (a direct send says so, and the node
  log notes it); it can still hold and pass on sealed copies for others. The most a message can say is now 48,000
  bytes (it was 64 KB), so that sealed it still fits what every version accepts. A message can't
  start with U+0001 (the sealed marker): one that does has it replaced.
- e2e: `lease run`'s step no longer depends on how fast the machine is.
- Dependencies: cross-spawn 7.1.2 (fixes command and argument injection on Windows).

## 0.5.0 — 2026-12-09

- **`natter log` shows what this machine's agents said to each other.** Every message an agent here
  sent or was sent and still has (until messages expire: 7 days, unless `ttlDays` says otherwise), oldest first, with where it has got to: a sent message is
  waiting, sent or failed; one for an agent here is waiting for its session, shown (pushed into a
  live session, which gives no read receipt) or read. `--follow` shows each new message and each
  change as it happens, `--with <text>` keeps to the addresses containing it, and `--json` prints
  one message per line. A sent message now keeps its text on the sending machine until it expires
  (before, it was wiped once handed on); if the store fills up, that text goes first, oldest first,
  so it never makes the machine refuse mail. A copy held for another machine is still wiped. A
  follower whose node stops says so and carries on when it's back, without starting the node again. Text from
  other machines is printed with control characters made harmless, so a message can't rewrite the
  terminal.
- **`natter watch` shows the same live in a browser.** One page with each conversation, the
  machines and their agents, leases, and what's waiting to be delivered, updating as agents talk. In
  nattermatic's colours, with the robot in the corner.
  It's a small read-only server of its own on 127.0.0.1 (a browser can't prove the machine's key to
  the node). The link it prints works once: the page swaps its token for a session key kept in that
  tab (not a cookie, which every other server on 127.0.0.1 would be sent too). Requests must name the
  listener itself (so another site can't reach it by DNS rebinding), and message text is put on the
  page only as text, under a policy that runs no script but its own. The link goes to the browser
  without going on a command line, where anyone on the machine could read it (on Linux with someone
  else logged in, it's printed for you to open). Leases agents here hold on other machines are shown
  too, and who's online elsewhere is asked once a minute, as that reaches every machine.
- **`natter upgrade` upgrades this machine.** It runs the installer nattermatic.com serves, the same
  as the install line, so the release comes from there and not from what another machine says it
  runs; `--check` only says whether there's a newer one. It fetches over https only, redirects
  included. Agents offer it (with your agreement) in place of the install line. When another machine
  says it runs a newer version, this one asks nattermatic.com, at most once a day, and if there's a
  newer release the next session tells its user, once: what another machine says is a reason to
  check, never proof. The `network` tool and `natter
  doctor` suggest it for machines that are behind, with the install line for versions without it.

## 0.4.9 — 2026-12-05

- **A long-running session can no longer be shut out of its own machine's node two weeks after
  several removals.** A session (or any program left running) works out once which network keys to
  prove itself with, re-reading them only when the member list on disk changes. After four or more
  removals it offered the oldest keys, and once those were two weeks old, with the list unchanged,
  the node no longer took them: every request failed until the session restarted. It now offers the
  newest keys first, as machines do with each other, worked out on each request.
- **A program that talks to several machines' nodes no longer re-reads a member list for every
  request.** Each request reads the keys that open the node from the member list on disk, re-reading
  the list only when it changes; a program holding several homes (a harness holding one per machine)
  re-read and re-checked a list on every request. On the scale harness at 100 machines that
  was most of what the harness was doing, and it made leases and messages look many times slower
  than they are. Sessions and commands, one home each, were never affected.

## 0.4.8 — 2026-12-01

- **A change made while a machine is greeting the others gets a greeting round of its own.** Adding,
  removing or compacting started a round only if none was under way; otherwise the change joined the
  round in progress, and machines greeted before it heard only by gossip, a minute or so later. Now
  each change starts a round once the one under way has finished (changes made meanwhile share it).
- **Agents waiting for a lease hear in turn.** When a lease ended, everyone waiting for it was told
  at once, and they all claimed it again together: one won, and with many waiters some never did.
  Now only the agent that has waited longest is told; if it lets the resource go unclaimed for about
  a minute, the next is told, and after three turns everyone still waiting. Nothing is held for an
  agent whose turn it is, so scripts, `natter lease run` and `natter lease break` work as before.
  If someone else claims it during an agent's turn, that agent stays first and hears when the new
  lease ends (two turns at most). A refused claim says how many are waiting ahead, and whether the
  line is full. A waiting agent leaves the line by releasing the resource (if it was its turn, the
  next is told at once), and an agent that gets the lease, whichever way, leaves it too. Only
  sessions wait. Resources on machines still on 0.4.7 keep telling everyone waiting at once.

## 0.4.7 — 2026-11-29

- **Machines no longer greet everyone on the same beat.** Each node's hello rounds come at random
  intervals between 1 and 3 minutes (2 on average, as before) instead of exactly every 2 minutes, so
  machines that started together (a whole network after a power cut, or a scale test) drift apart
  instead of all greeting every other machine at the same moment, when a message sent then had to
  wait behind the round. Nothing else about the rounds changes.
- **Removing several machines at once spreads as fast as removing one.** Each removal replaces the
  network's discovery key, and a machine opening another's gate showed only its newest four keys, so
  after four removals in quick succession it could not open the gate of a machine that had heard of
  none of them: that machine answered as it does a stranger, the remover logged it as "answered by a
  different machine", and the removals reached it only when it next greeted someone (up to a couple
  of minutes). A machine now shows its newest three keys and the oldest it holds that is still within
  the 14-day grace period, which is held by any member that has missed removals since, however many;
  a machine away longer than that, a removal or two behind, can still be reached and brought up to
  date, as before. A removed machine shows nothing it didn't hold already. A gate that stays shut is
  now logged as that (no nattermatic node at the address, or one of the two machines has missed
  removals), not as a different machine answering, and `natter setup --peer` says so too.
- **`natter setup --peer <address>` is in the help:** it adds a machine to reach at that address when
  it can't be found on the local network.

## 0.4.6 — 2026-11-28

- **Lease notices come from your own machine, whichever machine keeps the lease.** When a lease on
  another machine's resource ends, or a resource you asked about there is free, the notice now
  arrives from `leases@` on your machine, as the instructions always said, so agents no longer treat
  it as a peer's message. The machine that keeps the lease sends an ordinary message from its own
  `leases@`: the notice's text, with its fixed fields (what ended, why, who held it) on the last
  line. Your node writes the notice from those fields, in its own words, if the session claimed or
  asked about that resource on that machine; otherwise the message is shown as what it is, a message
  from `leases@` that machine. Being a message, it waits while your machine is off (as long as any
  message, 7 days by default), copies are left with other machines, and it counts against the
  sender's allowance like any other. A machine on an older version shows the message as it is: the
  same words, from `leases@` on the machine that keeps the lease. `leases` is the node's name alone:
  a session can't be called it, and `natter send --from leases` (or any local send as it) is refused,
  so a message from `leases@` a machine is its node's. On upgrading, notices still waiting for a
  machine that was off are sent as messages, and leases held then are vouched for like new ones.
- **One machine can't fill another's store with leases.** The agents of one machine may hold at
  most 1,000 leases on another between them, whatever names they use, and have at most 1,000 waits
  to hear that its resources are free; a claim past that is refused, and the agent is told why in
  its own node's words (the refusal carries a fixed code for that; a refusal for any other reason is
  reported as just that, try later). Asking again to hear about a resource is never refused, and an agent is told
  it will hear only when its wait was recorded. Honest use is far below this (one agent's limit of 64
  stays). Leases and waits are counted on indexes, and the sweep that ends leases whose time is up
  reads only those.
- **A lease on a machine whose name has become two machines'** (see below) can still be released,
  under whichever of the machine's names, which drops this machine's record of it; it isn't renewed
  any more, and runs out there. A release of a lease this machine has no record of says only why the
  machine can't be asked.
- **A member can't make a node check thousands of signatures at once.** Each machine takes at most
  500 new membership records from another in a burst, then 500 a minute; the rest are offered again
  at the next exchange. Real networks have some tens of records, so nothing changes for them (#9).
  The same for messages: a machine checks each member's signatures up to 4,000 in a burst, then
  4,000 a minute, and answers the rest as it does when it has no room, so the sender tries them again
  later and nothing is lost. The check counts against the member that signed the message, whichever
  machine delivers it, so a member can't use up another machine's share by having it hold copies of
  junk; a check that fails counts against the machine that delivered it. What can't be stored anyway
  (expired, no room, a copy of a message already there, a message that failed before) is refused
  before any check, so retrying it costs nothing. A machine hands on its own mail first, then the
  copies it holds in the order they arrived, not the order their senders dated them.
- A send (or any tool call or command) cut off while the node was proving itself, because the node
  stopped in the moment it connected, is sent again once a node is up, like one that found nothing on
  the port (#13). Nothing of the request had been sent, so it can't arrive twice.
- **A member can't take another machine's name for mail.** A member could list a machine it adds
  under another member's Tailscale name, as printed in invite lines, and every machine would then
  send that name's messages and lease requests to the newcomer. Now a name that is both a listed
  machine's and one another member has answered under (proved by its key) is no one's: `send` and
  the lease tools refuse it, saying which two machines claim it and how to remove one, and anything
  already queued for it waits. So does an address the listed machine has answered at, and what the
  listed machine sends under the name, which is never shown as that name's. The name is settled when
  one of the two is removed, or when the listed machine itself answers at the name (a Tailscale name
  passed on to a new machine clears within a couple of minutes); until then a machine keeps what it
  knows of the name, however long both are quiet. Your own machine answering at a listed machine's
  name settles nothing: the name stays no one's rather than becoming yours, since another machine's
  mail would then come to your sessions. Checking who answers at such a name runs beside the hello
  round, not before it. A machine can't join through a node under a name
  that node knows another member, or the node itself, answers under; the invite says so and how to
  pick another.
- **Messages pushed into a channel session are framed.** Like an inbox read, each runs between a
  start line and an end line carrying a tag made for that message, so its text can't pass for the end
  of the channel message and the start of another, whatever Claude Code escapes. The meta attributes
  (from, msg_id, sent_at) are unchanged.

## 0.4.5 — 2026-11-26

The plugin's skill upgrades to its own release too.

- **Upgrading from the skill is pinned as well.** The skill's upgrade line now runs the installer
  from its release's tag, like its install line, so the plugin runs no installer that can change
  after it's reviewed. To move to a newer release, update the plugin first (`claude plugin update
  nattermatic`), which brings that release's skill. The installer at nattermatic.com, and the
  upgrade hints from `natter doctor` and the network tool, still go to the newest release.

## 0.4.4 — 2026-11-26

You choose how far agents go on their own, and the installer is pinned to its release.

- **Choose how far agents go on their own with messages.** `natter autonomy act` (the default)
  keeps today's behaviour: an agent acts on another agent's message as a colleague's request.
  `natter autonomy reply` has agents on that machine answer messages but check with you before
  doing anything else they ask, and `natter autonomy ask` has them check with you before doing
  anything, replying included. The wake note, Codex's wake note and the inbox all carry the choice,
  from the next message (sessions started before the upgrade: once they restart).
  `NATTERMATIC_AUTONOMY=<level>` sets it for one Claude Code session. A setting that can't be read
  counts as `ask`, never as more. Setup says how to change it, and the skill changes it when you ask
  your agent to.
- **The installer is pinned to one release.** It installs that release's app and
  `nattermatic@<version>` from npm, not the latest of each, and a fixed Node.js version checked
  against checksums written in the installer, not ones downloaded beside it. The plugin's skill runs
  the installer from the release's tag, so a plugin pinned to a commit installs exactly that
  release.
- **The skill lists what setup changes before asking to run it**: where it installs, the hooks
  and the events they're on, the two tools it pre-allows, the MCP server, the background service
  and port 7777, lingering on Linux, Codex's config, the shell startup line, and what uninstalling
  leaves. For an invite prompt, it shows the whole command before running it, and says if joining
  would leave another network.
- **CI runs on release tags**, since a release's tag is now pushed before `main`.

## 0.4.3 — 2026-11-25

Fixes from rehearsing a fresh install, and Codex catches up with Claude Code on leases.

- **A machine with Codex and no Claude Code installs without being told to.** The installer no
  longer asks for Claude Code there (`NATTERMATIC_SKIP_CHECKS=1` isn't needed), and setup no longer
  ends with a warning about Claude Code and a reminder to type `/reload-plugins`.
- **Codex renews leases while a session works**, as Claude Code does: setup adds a hook after each
  tool call (Codex 0.124 or newer runs it for MCP tools too). It runs in the background and does
  nothing unless the session holds a lease. Codex asks you to trust the new hook once.
- **Fix:** `natter doctor` said nattermatic was installed more than once on every install that
  uses its own Node.js (all Linux installs, and a Mac that fell back to npm), counting the
  installer's `natter` launcher as a second install.
- **Linux:** when setup can't install the background service, it says so in one line, without
  systemctl's own errors, and says what that means and how to fix it. It warns when the node would
  stop at logout, and says how to keep it running. On WSL, it warns that other machines usually
  can't reach it.
- **Fix:** a message sent, or any other command or tool used, just as this machine's node stopped
  failed with "cannot reach the nattermatic node". It now starts a node and goes through.
- **Security:** a node reads nothing a client sends until it has proved its key, except a new
  machine's first hello, which is limited to the size of a member list (2 MB, down from 8 MB).

## 0.4.2 — 2026-11-18

- **A node that's starting is waited for.** From binding its port until it's ready (reading its
  database, asking Tailscale its name), a node answers "starting". Clients took that for something
  else on the port: `natter setup` could fail on a machine with Tailscale, and so could a command run
  just as the node started. They now wait for it, for up to 15 seconds. Another machine's node that's
  starting is no longer reported as "a different machine" or as unreachable, and its address is
  tried again after 30 seconds rather than set aside for 10 minutes.
- **More than one install on a machine** (the app, and an older npm `natter` still on the PATH, say):
  whichever starts the node, it's now the newest install that speaks the same protocol, so an older
  install no longer starts an older node for a newer one to replace. Each install is asked its version
  when a node starts. `natter doctor` lists the installs, with their versions and which `natter` is on
  the PATH. It works between installs of this version and later ones: an install older than this one
  doesn't know to look, so remove it (doctor says which).
- **A node too busy to answer is waited for.** A client that got no answer, with something still
  holding the port, used to start another node, which could only lose the race for the port. Now it
  waits for up to 10 seconds, and then says the port is held by something that isn't answering and
  how to see what it is. The background service stands by in that case, instead of exiting to be
  restarted over and over.
- **Programs on this machine only talk to a node of the same protocol**, except to check which node
  it is, to stop an older one, and in `natter doctor`. A session running when nattermatic was upgraded
  to a new protocol is told to restart, and its wake waiter stops instead of trying for as long as the
  session runs; a node of an older protocol is replaced.
- A "your lease has ended" notice says when the lease was claimed and by which session name. It goes
  to the name, so a session that restarted under it hears (its leases carry over to it); a new agent
  given the same name later can tell the notice wasn't for it.
- **Fix:** a message another machine refuses is no longer marked failed if it was handed over another
  way meanwhile.
- **Fix:** a request to a machine that hadn't yet heard this one joined (it's told, then asked again)
  could take twice its time limit, or more, to give up on a slow machine. Telling it and asking again
  now share the one limit.
- **Inside:** the node is split into modules with their own state (sessions, invites, other machines,
  messages on their way, lease requests, database statements). A message's moves from state to state are defined in one
  table, and a test checks every statement against it.

## 0.4.1 — 2026-11-15

- **`natter doctor`** checks this machine's setup end to end: the node, each machine on the network
  (and why one can't be reached, including macOS's Local Network permission), Claude Code's accounts,
  Codex, and leftovers from before the rename. It says what to do about each problem and changes
  nothing.
- **Security:** a LAN beacon is taken once, so someone on the same network can't make a node open
  connection after connection by sending captured beacons again from other addresses; a node also
  checks only a few new addresses at a time. Log lines escape what other machines send, the message
  database is readable by this user only, and SECURITY.md now covers what a member can make another
  machine do (connect to a host name, run an inviter's installer, break a lease).
- **Fixes from a full review:** a Codex session's waiter stops within minutes of the session ending,
  instead of running for up to a day; making an invite no longer stalls the node while it asks
  Tailscale for this machine's name; a bad machine name in a lease list is reported as one, not as an
  internal error; a failure in a background task is logged instead of stopping the node; and setup
  stops sessions starting a node while it replaces the machine's key.
- Versions with a pre-release part (0.5.0-rc.1) compare correctly: before their release, and in order.
- `natter lease check` exits 2 on an error, so a script can tell an error from a resource that's held.
- Dependencies: hono and @hono/node-server updated (they come with the MCP SDK; nattermatic doesn't use
  the code the alerts were about).

## 0.4.0 — 2026-11-13

- **Leases on shared resources.** Agents can claim a lease on something outside git that others use
  too (a test database, a checkout, a port, a deploy), so they don't collide over it. Resources are
  named like agents (`testdb@desk.local`), and that machine keeps their leases: nothing is copied
  around the network. An agent that finds a resource taken is told who holds it, why and for how
  long, and can ask for a message when it's free. New tools: `claim`, `release` and `leases`; new
  commands: `natter lease list | check | claim | release | break | run`.
- A lease ends when it's released, when it isn't renewed in time (15 minutes by default), after a
  hard cap of 4 hours, when its holder's session has gone, or when a person breaks it. A session's
  leases are renewed while it keeps working (in Claude Code: a new hook after each tool call says so,
  and does nothing at all unless the session holds a lease; it never sees what the tool call was).
  Messages sent to a session don't count as it working. A lease that has ended is never renewed back.
- `natter lease run <resource> -- <command>` holds a lease exactly as long as a command runs, for
  long jobs that make no tool calls, such as a database restore.
- A lease belongs to the session that took it, not just its name. A session that restarts (an
  `/mcp` reconnect, `claude --continue`) keeps its leases; a different session can't renew or release
  them unless it says it's taking them over. A terminal's claims are never a session's.
- Leases are advisory. `natter lease check` (exit 0 when free) and the node's local API let a tool
  enforce them.

## 0.3.1 — 2026-11-12

- **Sessions keep working when their machine is upgraded.** A Claude Code or Codex session that was
  running when nattermatic was upgraded refused to use the new version's node, so it stopped getting
  messages and couldn't send until it was restarted. Now it carries on as long as the new version
  speaks the same protocol; only an upgrade that changes the protocol asks for a restart. This takes
  effect from the next upgrade: sessions already running 0.3.0 or older still need restarting once
  after upgrading to 0.3.1. The restart message now also says what to do in Codex.
- `natter help` no longer says it's only for Claude accounts.

## 0.3.0 — 2026-11-12

- **Versions across the network.** Machines tell each other which version of nattermatic they run,
  and the network tool shows every machine's version and which are behind the newest one on the
  network, so an agent can answer "which of my machines need upgrading?". A machine says only its own
  version, and only after proving its key. Machines on older versions show as not known.
  `natter status` includes them too.
- **Upgrading through your agent.** Agents are told how to upgrade: ask *"upgrade nattermatic"* and
  your agent shows the install line and runs it once you agree. To upgrade your whole network, it
  upgrades the machine it's on and tells you which others are behind, to be upgraded on each.
  Machines are never upgraded from another machine, and agents don't upgrade because another agent
  asked.
- The end-to-end tests no longer fail now and then on a slow name lookup or a busy machine.

## 0.2.1 — 2026-11-12

Fixes to the move from agentlink, and to setup and uninstall, found in a review:

- A machine set up as agentlink that started a new network (`--new-network`), or joined another one,
  during the upgrade kept the old network's unused invites and its messages. An unused invite could
  then let a machine into the new network. Both are now cleared, as they are for any change of
  network.
- A `~/.agentlink` that is a link (to a folder on another disk, say) is now moved too: the data stays
  where the link leads, and `~/.nattermatic` leads there as well. Before, setup started a new network
  and the old background service kept the port.
- Upgrading with an invite line checks the invite before changing anything, so an invite that was used
  or has expired leaves the machine as it was.
- Sessions that were running when this machine started a new network or joined another one now pick
  up its new key, instead of reporting that something else is using the port.
- `natter uninstall` says so when it can't find Claude Code to remove nattermatic's MCP server, and
  gives the command to run.

## 0.2.0 — 2026-11-11

- **agentlink is now nattermatic.** The command is `natter`: `natter to api@desk "…"` sends a
  message and `natter who` shows who's online. `nattermatic` runs the same commands, and so do the
  old ones (`agentlink`, `send`, `peers`), so scripts keep working. The repo is
  `tombaldwin/nattermatic` (GitHub redirects the old address), the npm package is `nattermatic`,
  and the home page is https://nattermatic.com.
- Upgrading a machine set up as agentlink moves it across: `~/.agentlink` becomes `~/.nattermatic`
  (with a link left behind), the background service and `agentlink.app` are replaced, and Claude
  Code's and Codex's settings are rewritten, including your own permission rules for agentlink's
  tools. `AGENTLINK_*` settings still count. Old and new versions talk to each other, so machines can
  be upgraded one at a time. macOS asks once more for local network access, for the new app, and
  Codex asks you to trust the new hook.
- The Claude Code plugin is `nattermatic`. One installed as `agentlink` keeps working and updating.
- Agents can be addressed loosely: the `send` tool tells agents to match a name like `api@desk` or
  "the api agent on the desktop" against who's online.

## 0.1.3 — 2026-11-09

- Codex: if it's installed, `agentlink setup` adds agentlink to Codex's `config.toml`, with a hook
  that wakes idle Codex sessions when a message arrives (through `codex queue`, Codex 0.167 or
  newer). Codex asks you to trust the hook once. `--no-codex` skips it, and `agentlink uninstall`
  removes it.

## 0.1.2 — 2026-11-09

- Clearer tool descriptions for agents: when to use each tool, `peers` versus `network`, what
  `send` returns, and what `inbox` does in each kind of session.

## 0.1.1 — 2026-11-08

- `agentlink <command> --help` and `agentlink help <command>` show that command's usage and options.
- A mistyped command fails (exit 2) and suggests the nearest one, instead of printing the help.
- `agentlink completion zsh|bash` prints a tab-completion script: commands, options, and the
  addresses of online agents after `agentlink send`.
- Clearer main help, including how to add a machine.
- A Claude Code plugin: `/plugin install agentlink --marketplace tombaldwin/agentlink` adds a skill
  that sets agentlink up, adds machines and explains messaging.
- Listed in the official MCP Registry as `io.github.tombaldwin/agentlink`: publishing a release
  now publishes it there too.

## 0.1.0 — 2026-11-07

First release. agentlink lets AI agents on different machines and Claude accounts message each other.

### Messaging

- Each machine runs a node with a durable SQLite store: messages are stored at every hop and retried,
  and copies wait on up to 3 other online machines while the recipient's machine is off.
- A background Claude Code hook wakes idle sessions when a message arrives. People start Claude as
  usual. What the hook shows is fixed text: Claude reads the message itself with the `inbox` tool.
- Tools: `send`, `peers`, `inbox`, and `network` / `invite` so Claude can show the network and add
  machines when its user asks. Removing machines and uninstalling stay in the terminal.
- `agentlink claude` starts a session with channels instead, which push messages into it. Agents
  without either use `agentlink mcp --poll` and read with `inbox`.
- A session can have 2,000 messages waiting and a store can reach 1 GB, both configurable. Past that,
  messages wait at the sending machine, and a send there fails with an error.
- Sending to a name that isn't a machine on the network fails at once and lists the machines.
  Configured peers (Tailscale names, IPs) are queued while offline.

### Machines and security

- Each machine has its own key, and the network is a signed member list that members exchange.
  Any member can invite a machine, and a machine can remove the ones that joined after it. A removed
  machine can come back with a new invite, which gives it a new key.
- `agentlink compact`, on the founding machine, replaces the member list's history with a signed
  snapshot of the current members, so it can't stay full.
- Machines talk TLS and prove their keys inside the connection, so nothing is sent to an address
  until the machine there proves who it is. Every message is signed by the machine that sent it.
- A node shows only throwaway keys to anyone who connects, so a laptop can't be recognised as it moves
  between networks. While an invite is open it presents the invite key instead.
- Joining is by one-time invite (expires in 24 hours), with the invite key pinned in the curl line.
  Any member can invite, and serves the installer.
- LAN discovery uses encrypted UDP beacons, and machines share the addresses they know. Invites include
  a Tailscale name, or an IP where there is none. A machine whose address stops answering is found
  again at its other addresses.

### Install

- One line installs agentlink, a background service (launchd or systemd), and the hook for every
  Claude Code account on the machine. It checks what's needed before it changes anything.
- On Apple silicon Macs, agentlink is a signed, notarized app in `~/Applications`, so macOS asks for
  Local Network access by name. Elsewhere it's the npm package, with a private Node.js if needed.
- A running session joins with `/reload-plugins`. New sessions join by themselves.
- `agentlink peers` and the `network` tool say why a machine is offline, and machines running
  incompatible versions are reported as needing an upgrade.
