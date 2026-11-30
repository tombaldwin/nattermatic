# Design: finding and reaching members through a DHT (Natterama stages 1a and 1b)

Status: built on the `natterama` branch, off unless `"dht": true` is set. 1a finds machines; 1b
connects to them through the DHT (hole punching, with a blind relay as fallback).

## What it does

A machine publishes where it can be reached on HyperDHT, and the other members look that up and dial
it over today's TLS connections. The transport doesn't change, so identity is proved on the
connection exactly as before, and an address from the DHT is a hint like any other (SECURITY.md,
*Addresses are only hints*). A 0.4.x machine neither publishes nor looks, and is found the ways it
always was.

## Topics and keys

- **Epoch**: the hour, `floor(now / 1 h)`.
- **Topic**: `HMAC(HKDF(dk, "nattermatic-dht-topic-1"), epoch)`, where `dk` is the network's **newest**
  discovery key. Outsiders can't tell which network a topic is, or link one hour's to the next.
- **DHT key**: each machine keeps a random 32-byte seed (`dht.seed`, 0600), which never leaves it. Its
  Ed25519 key for a topic is `keyPair(HMAC(seed, "nattermatic-dht-key-1" ‖ topic))`. A new topic means
  a new key, so a machine's records can't be linked across hours by key either. (DHT nodes near the
  topic still see the announcer's IP address.)
- **Announce under the newest discovery key only; look up under the older ones too.** A removed
  machine holds the keys still in their 14-day grace, and on a DHT it could otherwise find every
  member's address anywhere in the world for those 14 days, so nothing is ever published under them.
  But a member that missed a removal (asleep through it, then opened somewhere else) still announces
  under the key it has. So lookups also cover the older keys still in grace (up to three): the
  others find it there, greet it, and it takes the new roster and key with the greeting. What the
  removed machine announces under an old topic names no current member and is refused. The cost: a
  lookup under an old topic shows the looker's IP address to the DHT nodes nearest that topic, which
  the removed machine can work out (though it can't easily place a node there: HyperDHT node IDs come
  from their IP address and port). Until it's found, a member that missed a removal can still be found
  by the removed machine, as it can be through a LAN beacon today; being found sooner shortens that.

## The record

Each machine announces under its topic with its DHT key (so a lookup on the topic yields the key),
and stores a mutable record under that key:

```
AES-256-GCM( HKDF(dk, "nattermatic-dht-record-1:" + epoch),
  { v: 1, fp, addrs: [up to 4 "ip:port"], at,
    sig: P-256 machine key over ["nattermatic-dht-1", net, epoch, dhtPub, addrs, at] } )
```

About 350 bytes (a DHT node stores up to 1,000). `sig` is the binding between the DHT key and the
machine key the roster already holds. So nothing is added to the roster or the greeting, nothing is
lost when a 0.4.x machine passes records on, and a member with no DHT key is simply one that doesn't
publish.

A reader drops a record unless it decrypts under the newest key for that epoch, names a current
member, verifies against that member's key, binds the DHT key it was found under, is dated within the
last 2 hours (and no more than 1 ahead), and lists only IP literals with ports. Names are refused: a
record must not make a node look a name up. Each address that passes goes to `learnPublished`
(src/peers.js), which keeps it for when the member's address stops answering and, if the member isn't
reachable now, probes the addresses in turn until one proves the key (the same throttled `probe` as a
beacon's).

## When

- **Announce**: at start, every 10 minutes (HyperDHT forgets announcements after 20), when the epoch,
  the discovery key or the published addresses change, and at once on a removal or compaction (if an
  announce is under way then, another follows as soon as it's done, and the servers under the old key
  close at once rather than waiting for it). A machine with no IP address to publish (only names in
  `dhtAddrs`) still publishes its record, for connections through the DHT, and says so once. A record's
  sequence number never goes back, even if the clock does. When the topic changes, the old announcement is withdrawn and the old record overwritten with a byte, so after
  a removal nothing is left under a topic the removed machine can work out.
- **Look up** (under the newest key and up to three older ones still in grace): at start (again after 5 and 20 s while members are missing: machines started together
  announce at about the same time), every 10 minutes, and when a hello finds a member unreachable: no
  more than once a minute, backing off to every 10 minutes while lookups find nothing new. Of a
  member's records, the newest counts: last hour's, left behind by a node that stopped uncleanly, is
  ignored once this hour's has been seen.
- **Stop**: a clean shutdown withdraws the announcement (waiting up to 2 s for it).

## What's published

`dhtAddrs` from config.json if set; otherwise the public address the DHT sees with the node's port
(useful only with a forwarded port or on IPv6), then the machine's LAN and Tailscale IPv4 addresses.
Only members can read them. A machine behind another router, with none of those, is reached through
the DHT instead (stage 1b, below).

## Config

`dht` (bool, default false; `NATTERMATIC_DHT=1`, or `true`, `yes`, `on`), `dhtBootstrap` (list of
`host:port`; default HyperDHT's public bootstrap nodes; `NATTERMATIC_DHT_BOOTSTRAP`; if it's given and
none of it can be used, an IPv6 address say, the DHT stays off rather than joining the public one), `dhtAddrs` (list of `ip:port`).
`dhtRelays` (HyperDHT keys, hex, of blind relays to use) and `dhtRelayServe` (bool: run one).
`hyperdht` and `blind-relay` are optional dependencies; hyperdht has native addons (`sodium-native`, `udx-native`): the single
executable app can't bundle it, and a node that can't load it logs that and goes on without.

## Threats

- **DHT nodes lie, drop records or crowd ours out (eclipse).** A lie fails decryption or the
  signature; a dropped record leaves today's ways of finding machines. There is no eclipse defence in
  1a.
- **DHT nodes and relays see metadata**: announcers' and lookers' IP addresses, timing, and how many
  machines announce under a topic (the network's size, for that hour).
- **A removed machine**: can't work out the new topic or decrypt new records; what it could find
  under the old key is withdrawn when members re-announce. The harness checks this (`removal` with
  `--dht`).
- **A member** can publish any IP address in its own record, as it can gossip one today; the address
  is probed and used only if the machine there proves the member's key. It can't publish for another
  member (the signature).
- **Amplification**: at most 256 keys are taken from a lookup, records are fetched 8 at a time, and
  probes go through the existing limits (8 at once, 2 per machine, 10 minutes after a failure).

## Stage 1b: connecting through the DHT

A record says where a machine takes TCP connections, but a machine behind another router usually takes
none. So each machine also takes HyperDHT connections under its key for the hour (the key the record
is stored under), and a member that no address reaches is dialled there:

- **The transport is today's, inside.** The HyperDHT connection (Noise, over UDP, after a hole punch)
  carries the same TLS connection as the port does: the gate, the server's identity proof, then the
  client's, each signing that TLS session. Incoming DHT connections go to the node's own TLS server
  (`server.emit('connection')`). Encrypted twice, but no protocol change, and a DHT connection proves
  nothing by itself. It has no remote address, so nothing that checks for a loopback client (the local
  API) can take it for one.
- **When.** `call` (src/peers.js) tries TCP first and the DHT if that fails, or the DHT first for a
  member it last reached that way; an address that answers again (a beacon at home, even at the
  address it had before) puts TCP first.
  `learnPublished` greets a member through the DHT when none of its published addresses answers.
- **Relays.** If no hole can be punched (both ends behind NATs that change ports per destination,
  about a third of cases elsewhere), the dial is tried again through a blind relay, and that machine is
  dialled through the relay straight away for 10 minutes. A dial tries up to two relays in turn, in a
  random order, with one that failed lately tried last; a removed machine's relay is never used. A
  request gives connecting through the DHT a budget of its own (a hole punch, then the relays), so
  machines behind such NATs aren't failed by the time a request allows itself once connected. A relay
  carries only what can't go direct.
  Relays come from `dhtRelays` in config.json (HyperDHT keys), or from members: a machine with
  `dhtRelayServe: true` (one that can be reached from outside: a home server, a forwarded port, public
  IPv6) runs one under a key from its seed, and puts that key in its record, signed. A blind relay pairs
  two UDP streams it can't read: it sees addresses, timing and sizes.
- **Keys move.** At a new hour a machine listens on the new key, and the last hour's keeps taking
  connections for 15 minutes (members look up every 10). After a removal the old keys stop at once,
  this hour's and the last's (the removed machine may know them), and members look up again after 3
  and 15 s; a dial to a member's key that's gone asks for a lookup within 5 s, whatever the backoff (a
  team link's or a pairing code's doesn't). An announce that fails is tried again under the same key,
  on the server already listening.
- **Kept open.** A connection through the DHT is kept once its answer is read, and the next request to
  that machine goes on it, for up to 45 s idle (the server keeps it 60 s): the TLS session and both
  proofs stand, and the server still checks on each request that the client is a member, as the client
  checks it still accepts the server before reusing it. A kept connection that has closed, or stays
  silent for 1.5 s, is replaced by a new one and the request sent again (most requests between members
  are safe to repeat: a message carries its id). A lease request isn't: it's sent again only if it was
  never written, and otherwise waits its full time and fails.
- **Limits.** 256 DHT connections at once, 32 relay sessions; anyone who saw an announcement can connect,
  and meets the gate, as at the TCP port. Node's own request timeouts don't apply to connections it's
  handed, so dht.js closes one that carries nothing either way for 75 s; a TLS handshake must finish in
  10 s; and past 240, the oldest connection that hasn't passed a gate is closed for the next (failing
  that, the oldest of the team link holding the most; a link holds at most 32). All are
  closed when the node stops.
- **Certificates.** Each connection through the DHT is shown a new throwaway TLS certificate (one a
  second at most), as at the port: who a machine is, it proves inside, with its machine key. One kept
  for the node's life would let anyone who dials it under two keys (this hour's and the next, or a
  team link's) tell it's the same machine.

`scripts/nat-lab.mjs` measures this behind NAT routers in Docker (cone and symmetric, and a machine
changing networks): see docs/scale.md, *Behind NATs*. Measuring across real routers needs two machines: `scripts/dht-pair.mjs` runs a throwaway two-machine
network (never your own) and pings across it, reporting round trips, TCP or DHT, hole punches by kind,
direct and relayed dials, and the longest gap without an answer (switch networks to measure
reconnecting).

## Measured (scripts/scale.mjs, one Mac, 2026-11-29)

See docs/scale.md, *DHT discovery* and *DHT connections*.
