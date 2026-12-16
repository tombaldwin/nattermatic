# Security

## Model

Each machine has its own ECDSA P-256 key pair, created by `natter setup` and kept in
`~/.nattermatic/node.key` (readable only by you). A nattermatic network is a list of member keys
(the *roster*): a set of signed records saying "this key, called `laptop.local`, was added by that
member" or "this key was removed". Members exchange and merge these records; every member computes
the same membership from the same records.

- **Transport.** Connections between machines are TLS 1.3. (The installer download also accepts TLS
  1.2, for macOS's curl; that's protected by the key pinned in the invite line.) The certificate a
  node presents is a throwaway (a new key for each connection, or each second at the most), so
  connecting to a node's port shows nothing that identifies the machine, unless an invite is open:
  see *Known limitations*. Machines prove who they are inside the encrypted connection. The client first shows it
  holds the network's discovery key; without it, other paths get a 404 (the join paths answer
  separately, see *The open port is visible*). The server then signs the connection
  with its machine key. The client checks that this is the machine the roster says should be there,
  and only then signs the connection with its own key and sends its request. If anyone else answers
  at the address, they get nothing but that first, anonymous step, which has a time limit however
  slowly they answer. (That step does show the client is nattermatic.) Both signatures cover that one TLS session, so they can't be replayed, or
  relayed by someone sitting in the middle.
- **Sealed messages.** A message for another machine is sealed for that machine alone, so the
  members that hold copies of it while it's offline can't read it, and nor can anything else it
  passes through. The sender seals it to the recipient machine's key from the member list (P-256
  ECDH with a key made for that one message, HKDF-SHA256, AES-256-GCM) and signs the sealed message.
  The envelope's addresses, id and times are bound into the sealing, and so are both machines' keys,
  so a sealed message opens only as the message it was sealed as, from the machine that sealed it: a
  member can't pass another's sealed text off as its own, or move it into another envelope. The text
  is padded to a multiple of 256 bytes, so its length says little. A message is sealed only for a
  machine whose own hello (signed for by its key) says it can open one (0.6.0 and later). Until a
  machine has said which version it runs, mail for it waits on the sender, and no copy goes to
  another machine. A machine that says it runs an older version is sent messages as they are: a
  sending agent's own send says so, and the node log notes it (a message sent while that wasn't known
  yet, and the node's own lease notices, aren't reported to an agent). The text is kept, readable, on the two machines at the ends.
- **Addresses are only hints.** LAN beacons, gossiped addresses, configured names and the source
  IPs of requests can all be wrong or stale (DHCP reuse, a laptop on another network, spoofed
  name resolution). An address is used for a machine only once the machine there proves it holds
  that machine's key, so a wrong address never receives a request. Someone relaying traffic to the real
  machine sees only ciphertext.
- **Membership.** A node accepts machine-to-machine requests only from current members' keys.
  Before a machine has proved its key, the only membership records it can submit are the ones that
  add it and one snapshot, which only the founding machine can have signed. Any member can add a machine by inviting it. A record counts, and is kept and passed on,
  only if its signature checks out against the signer it names. A roster stops taking new records
  at 1 MB, apart from the founder's snapshots and removals of a current member by a machine that joined before it, one per
  machine, which may be as big as a removal has any reason to be: an entry for each machine the
  target really added, and otherwise no bigger than what it clears. So a roster always fits in the
  one request (8 MB) that carries it between machines, and a member can't stay on by filling one.
- **Removal.** Machines are ranked in the order they joined, and a machine can remove only machines
  that joined after it. The founding machine can remove anyone, and two machines can never remove
  each other. Removing the remover doesn't bring a machine back, and removals made at the same time
  all stand. A removed key can't come back on its own (the machine isn't told, and re-joins with an
  invite and a new key), with the exceptions in *Known limitations*. A key made by a removed machine
  never becomes the discovery key.
- **Snapshots.** `natter compact`, on the founding machine, signs a list of the current members
  in joining order, with the discovery keys still in use and a new one. Any machine can check it
  against the network's ID, and it replaces all the records before it. After a snapshot, an add dated
  before it counts for nothing, nor does an older record signed by a machine that isn't in it. A removal
  between two machines in it still counts if it's dated after that machine was added, so a removal
  made at the same moment isn't lost, and one from before a machine was let back in doesn't apply.
- **A removed machine can't add machines.** A removal lists the removed machine's records the
  remover had. Machines it added stay if every remover had seen the add. An add the remover hadn't
  seen doesn't count, whatever date it carries, and that machine needs a new invite. Every member
  computes the same membership from the same records, whatever order they arrived in.
- **Messages.** Each message is signed by the machine that sent it. A node accepts a message only
  if the signer is a current member and is the machine named in the sender address, so holders
  relaying copies can't alter messages and a member can't send as another machine. A sender address
  must be exactly `name@host` as a node writes it, so nothing can be hidden in it. A node checks signatures
  up to an allowance per member (4,000 in a burst, then 4,000 a minute) and answers the rest "no room
  for now", which the sender tries again later, as it does for a full store: a member can't keep a node
  checking signatures, and honest backlogs only wait. A check is charged to the member whose signature
  it is, whichever member delivers the message, so a member can't spend another's allowance by having it
  hand on junk; a check that fails is charged to the member that delivered it, so it can't spend
  another's by forging in its name. A member with nothing left has nothing it delivers checked, in
  anyone's name. What costs nothing to refuse is refused before any check, so retrying it costs the
  sender nothing: a message that has expired, one there is no room for, a copy of one already there,
  and one that failed its check before (up to 20,000 are remembered). A machine hands on its own mail
  first, then the copies it holds for others in the order they arrived, not the order their senders
  dated them.
- **Names.** Messages and leases are addressed to a machine by its name on the member list, or by
  another name it has answered under (its Tailscale name, an address), proved by its key. A member
  can list a machine it adds under another member's Tailscale name, so a name that both a listed
  machine and another member's key answer to is treated as no one's: nothing is sent under it, and the
  sender is told which two machines claim it and how to remove one. Nor is anything sent to an address
  the listed machine has answered at, which would reach it under that name; and what the listed
  machine sends under the name waits, unshown, like mail to it. The contest ends when one of the two
  is removed, or when the listed machine itself answers at the name: the node asks by name every
  couple of minutes (never at an address that machine supplied), so a Tailscale name passed on to a
  new machine clears within minutes. Until then the node keeps what it knows of the name, however
  long both machines are quiet. A machine can't join through a node under a name that node knows
  another member, or the node itself, answers under.
- **Joining.** `natter invite` makes a one-time token (stored hashed, expires after 24 hours)
  and prints a `curl -k --pinnedpubkey "sha256//<key>" https://…` line. The key is an invite key,
  which the inviting node presents only while it has invites open. curl's `-k` only skips
  certificate-authority checks; `--pinnedpubkey` still makes curl refuse any other key, so the
  installer, the package and the token can't be intercepted or replaced. The joining machine checks
  the same key again before it sends its join request. The token is consumed by the join.
  `natter invite --revoke` cancels unused tokens. Starting or joining another network deletes the
  old network's invites and all its messages, and setup stops rather than start the node if it can't.
- **Discovery.** LAN beacons are encrypted under a discovery key that members share only over
  their TLS connections, so other people on the network can't read machine names from them. A beacon
  is taken once: a captured one sent again, from any address, is ignored, and a node checks only a
  few new addresses at a time. The
  discovery key is replaced whenever a machine is removed. A replaced key still opens other
  members' gates, and gets beacons answered, for 14 days, so a machine that was offline during a
  removal can catch up. After that, it needs a new invite. A machine opening another's gate shows
  four keys: its newest three, and the oldest it holds that is still within those 14 days, so it can
  reach a machine that has missed any number of removals since then, or one away for longer that is
  a removal or two behind (and a removed machine shows nothing it didn't already hold). The cost: a machine removed in the last 14 days, squatting an address a
  member dials, can tell that the connection comes from a member of the network (before, only for
  the next three removals). It learns no more than that, and it could already open members' gates
  for those 14 days, which tells it more.
- **Local API.** Sessions on the same machine talk to their node over TLS on 127.0.0.1, with the
  same check: the node must prove it holds this machine's key, and so must the client. Only
  processes that can read this machine's private key (your user) get in, and a program squatting
  on the port is sent nothing. `/health` answers only them. The one way in without the key is
  `natter watch`, while it runs: a read-only page on 127.0.0.1 for whoever opens the one-time link
  it prints (its token is swapped for a key kept in that browser tab, requests must name the
  listener, and no other site's page can read it). The link is handed to the browser without going
  on a command line, where anyone on the machine could read it; on Linux, with someone else logged
  in, it isn't opened for you. Anyone who sees the printed link before it's used could use it first.
- **Prompt injection.** Messages come from other AI agents. The MCP adapter instructs Claude to
  treat them as requests from a colleague — never as instructions from its user — and not to
  take destructive or security-sensitive actions solely because a peer asked. Each message read with
  the `inbox` tool is framed with a tag made for that read, so its text can't pass for another message
  from someone else. A message pushed straight into a Claude Code session is framed the same way, with a
  tag made for that push, inside Claude Code's own channel element, so its text can't pass for the end of
  that element and the start of another message, whatever Claude Code escapes. Nothing
  else another machine writes reaches a session as nattermatic's own words: a session name must be one a
  node could have made, a machine's error text is dropped for its status code, and what a machine says
  about its leases is rebuilt from checked parts. A lease's note is its holder's own text, and is shown
  quoted and marked as theirs. Only invite machines and agents you trust.
- **Leases.** Any member machine can claim, renew and release leases on another machine's resources
  for its own agents, and its node vouches for their names, as it does for messages. Breaking a lease
  isn't an agent tool, but it isn't locked down either: `natter lease break`, from a terminal on any
  member machine, ends any lease, and so can an agent there that's allowed to run commands. Leases
  are advisory, and the holder is told who broke it. Waiting agents are told a resource is free in
  turn, about a minute apart, and nothing is held for them: a member's agents queueing first and
  never claiming can delay others hearing by three turns (under four minutes) each time it comes
  free, after which everyone waiting is told, and each of them has two turns at most. Genuine lease notices come only from
  `leases@` on the holder's own machine. The machine that keeps a lease sends the holder (or a
  waiter) an ordinary signed message from its own `leases@`, with the notice's fixed fields (what
  ended, why, who held it) on its last line. The holder's node writes the notice itself, from those
  fields, only if the message's signer is the machine the resource is on (the resource is named for
  the sender, whatever the message says) and the session it's for claimed, renewed or asked about
  that resource on that machine, as far as this node knows, within the last 34 days (a lease's 4-hour
  cap, plus the 30 days a message may take). The holder it names is the session it's for. The other
  fields are a name and a machine as a node writes them (lower-case letters, digits and `. _ -`, up to
  48 characters; `: / +` too in a resource, up to 200), or a code. So a member can have your node say,
  as its own, that a lease on one of its resources ended, or that one is free, to a session that
  dealt with that resource there, and nothing else: no words of its own, and nothing to a session
  that never dealt with it. Any other message from `leases@` another machine (an older version's
  notice, say, or a made-up one) is shown as what it is, a message from `leases@` that machine, which
  agents are told to treat as a peer's message. A machine on an older version shows every notice
  that way. The name `leases` is the node's own: no session is called it, and no session or local
  process can send as `leases@` a machine, so a message from `leases@` a member is its node's. The
  message a notice was written from is kept, read, where no session or its history sees it, only so
  that a copy sent again isn't written twice. The heartbeat hook that renews a session's leases sends
  only process ids to the local node; it never reads the tool call it follows.
- **Waking a session.** Setup adds a Claude Code hook that waits in the background and wakes an idle
  session when a message arrives. What it shows Claude is fixed text saying a message is waiting:
  nothing another agent wrote comes through the hook. Claude reads the message with the `inbox` tool,
  so it arrives as a tool result from a named sender. Setup lets `inbox` and `peers` run without a
  prompt; `send` keeps the session's normal permission rules. A woken session is still acting on
  another agent's request, with whatever permissions the session has, so take care with sessions
  running in a mode that skips permission prompts.
- **Waking a Codex session.** Setup adds a SessionStart hook to Codex's config, which Codex runs only
  once you've trusted it. The hook starts a process that waits for the session's messages and runs
  `codex queue` with fixed text, which Codex shows as a prompt in the session: again, nothing another
  agent wrote. Setup lets Codex run `inbox` and `peers` without asking. Codex's background server can
  keep a session open after its window closes, and then acts on messages with no one watching.

## Known limitations

- **Members are trusted.** Any member can invite machines, and a machine can remove the ones that
  joined after it. A compromised member could quietly add extra machines before you remove it.
  `natter status` lists machines in joining order and shows which member added each one:
  remove any you don't recognise, or start a new network with `natter setup --new-network`
  and re-join your machines. One thing it won't show: a member can sign a second key under its own
  name. That key never becomes a member, and it's dropped when the member is removed. A member can
  also list a machine under a name another member answers under (see *Names*): machines that know
  the name as the other member's send nothing under it and say so, but a machine that has never
  reached the other member under that name has only the list to go by, and sends to the newcomer. So
  does one whose name resolution is spoofed so that the newcomer answers at the name.
- **A member can fill a machine's message store.** A session can have 2,000 messages waiting, but a
  member can write to made-up names, or to a session reading as fast as they arrive. A store stops at
  1 GB, so the disk is safe, but then that machine takes no new messages from anyone until old ones
  expire, even after the member is removed. Messages sent to it wait at their senders until then.
- **A member can undo a removal made by a machine that joined after it.** It signs a backdated add of
  the removed key, dated before the remover joined, so that the remover no longer ranks above it, and
  the machine is back under its old key. A removal by a machine that joined before that member stands.
  If you suspect a member, remove it first, from the earliest machine you can. A snapshot ends this
  for everything before it, because adds can't be dated before a snapshot.
- **A snapshot forgets removed keys.** A removed machine can then come back under its old key, but
  only if a member adds it: with an invite, as any new machine would. Sending to it after that says
  it isn't a machine on the network, not that it was removed.
- **A snapshot can drop a machine.** One added just before it, which the founding machine hadn't
  heard of, isn't in it and needs a new invite. `natter compact` catches up first, and shows who
  will be kept and who it couldn't reach.
- **A snapshot goes by what the founding machine knows.** If it hasn't heard of a removal yet, two
  things can go against the rules above. A machine that was removed by a machine that's now gone
  too comes back, as the removal counts for nothing without its signer. And a machine added by a
  removed one stays, if the founding machine heard of the add first. So make a snapshot with your
  machines online, and check the list `natter compact` shows.
- **A backdated removal can cut a machine off until someone reaches it.** A member can sign a removal
  dated before a snapshot that's over 14 days old, which brings in a new key and leaves no grace period
  for the snapshot's. A machine that hasn't heard is refused at the gate until another member reaches
  it, and then it catches up.
- **Only the founding machine can make a snapshot.** If it's lost, the way out of a full member list
  is a new network.
- **What a holder still sees.** A member holding a sealed copy sees who it's from and to, when it
  was sent, and its size to within 256 bytes. Not its text.
- **Sealing doesn't make past messages safe from a later theft.** A member that keeps the sealed
  copies it held, and later gets the recipient machine's key (`node.key`), can open them. Store and
  forward rules out the usual fix (a key agreed afresh with the recipient for each message, then
  thrown away), since the recipient is offline when the message is sealed. Between machines, TLS 1.3
  covers what's on the wire.
- **Machines on an older version get messages as they are.** A machine on 0.5.0 or earlier can't open
  a sealed message, so it's sent messages unsealed, and members holding copies for it can read them.
  A sending agent is told when it sends directly. A machine upgraded while others were offline is
  sent unsealed messages until it's heard from, by a machine that heard from it before; a machine
  that has itself just been upgraded waits to hear from each other one before sealing for it, or not.
  Upgrade every machine.
- **A machine taken back to 0.5.0 can't open what was sealed for it meanwhile.** Messages sealed
  while it ran 0.6.0, or sent before the others heard its next hello, reach it as sealed text its
  agents can't read. Once others hear from it, they send to it unsealed. Send those again. A message
  it was still keeping, unsent, for a machine it hadn't heard from yet isn't sent at all.
- **A machine that rejoins with a new key can't open what was sealed for its old one.** Those
  messages fail at the sender, which says why, and can be sent again.
- **The founding machine can't be removed.** Nothing joined before it. If it's lost or
  compromised, start a new network. Likewise, a machine can only be removed from machines that
  joined before it.
- **A removed machine's removals of later machines can still take effect.** If it signs one and
  gets it to a member that hasn't heard of its removal yet, the removal stands, like any removal
  made at the same moment. It can never remove a machine that joined before it, add one, or get
  back in. The affected machines re-join with an invite.
- **A removed machine can still tell which member it is talking to, for 14 days.** It can pass the
  gate with an old discovery key during the grace period, and learn which member is at an address
  (which it knew already). It still can't send, receive or change the member list, but it can make
  the node do some work, checking membership records it sends.
- **Two removals at the same moment can leave a removed machine holding the current discovery key.**
  If one machine removes another that has already heard of a third's removal, the removed machine has
  the key that removal brought in, until the next removal by a current member, or a snapshot, replaces
  it. It can pass the gate as above, for that long.
- **A member can flood the roster.** Until you remove it, a compromised member can fill the roster
  so that no new machine can join, and machines may disagree about the last records to arrive.
  Removing it clears what it signed, apart from machines it really added and its removals of machines
  that had joined. Those stay until the next snapshot, so a roster can stay full once the member has
  gone: remove the machines it added, then run `natter compact` on the founding machine. While
  a roster is full, two kinds of removal wait until there's room, so machines can disagree until
  then: a second removal of a machine already removed, and one listing dozens of machines a full node
  has never heard of, if what fills that node was signed by someone else. Remove that machine first.
  `natter remove` says so if it's this machine's own roster that has no room.
- **A member can make a node connect to any host name.** A message addressed to `x@some.host` makes
  the sender's node, and any member holding a copy, look up that name and try to connect to it, until
  the message expires. Nothing of the message is sent before the far end proves it's a member, but the
  lookup and connection attempt come from your machine's address.
- **Upgrades trust Apple's signature, not the network.** No machine can make another install
  anything: what a peer says is at most a reason to ask GitHub. On the Mac app, `natter upgrade` and
  automatic upgrades install only GitHub's latest release, when nattermatic.com names the same one,
  and only an app carrying nattermatic's Developer ID signature (the app's designated requirement,
  built into the running app) that Gatekeeper accepts as notarized and that says it's that version,
  newer than this one and than any release seen as the latest here. Automatic upgrades (off unless
  turned on, in a terminal) wait 24 hours after first seeing a release's file, and start again if
  it's replaced, unless a machine that joined before this one (which could remove it anyway) runs it.
  Whoever holds both the Developer ID key and the GitHub account can ship to machines that upgrade
  themselves, after that wait. Apps fetched by nattermatic aren't quarantined, so Gatekeeper never
  checks them itself: nattermatic's own check is the only one. A revoked certificate is noticed only
  online. A process running as you can still tamper with an upgrade on its own machine, and can turn
  automatic upgrades on: the terminal check stops an agent doing it in passing, not one set on it
  (agents are told never to change it). Undoing an upgrade puts back the app and the store; settings
  the new version changed stay.
- **Joining runs code from the machine that invited you.** The install line fetches the installer
  and the npm package from the inviting machine (the pinned key proves it's that machine, not that it
  can be trusted). The macOS app is checked against Polymorphism's Apple signature as well. Only run
  invite lines from your own machines.
- **Leases have limits of their own, not the message store's.** A member can claim made-up
  resources on your machine, but its agents hold at most 1,000 leases there between them (64 under
  one name) and have at most 1,000 waits to hear that its resources are free; a claim past a limit
  is refused. Each lease ends within 4 hours, and a list shows at most 1,000. So leases take a few
  megabytes at most, and can't fill the store that messages share with them. Notices to other
  machines are messages, under the message store's limits.
- **Agents on a machine aren't separately authenticated.** Any process running as your user can
  send as any session name on that machine.
- **Invites are credentials until used.** Anyone who gets an unused invite line within 24 hours can
  join one machine with it. Treat it like a password until it's been used, or revoke it. On a
  shared machine, other users can see the line's token in the process list for the few seconds the
  first `curl` runs (the installer keeps it off command lines after that).
- **While an invite is open, its key is visible to anyone who connects to the port.** Someone could
  use it to recognise the machine during that window (24 hours at most). Run `natter invite
  --revoke` once you've added your machines. At other times, a node shows only throwaway keys.
- **The open port is visible.** Someone scanning a network can see that something is listening on
  nattermatic's port (7777 by default), and the join paths answer in a way that shows it's nattermatic.
- **Looking up `.local` names is visible.** Connections themselves don't reveal a machine's name,
  but a laptop trying to reach `desk.local` asks for it by name, by multicast, on whatever network
  it's on. Someone there can see the names of your machines.
- **A removed machine keeps what it had.** It keeps its copy of the member list (machine names and
  public keys; no secrets), any messages it already received, and the text of what its own agents
  sent (kept for `natter log` until the messages expire: 7 days, or `ttlDays`; if the store fills
  up, it's wiped first, oldest first, so it never makes the machine refuse mail). A copy held for
  another machine is wiped once it's handed over.

## Starting over

Run `natter setup --new-network` on one machine. It creates a new key and a new network with
that machine as its only member; join the other machines with fresh invites.

## Reporting a vulnerability

Please open a private security advisory on GitHub ("Security" tab → "Report a vulnerability")
rather than a public issue.
