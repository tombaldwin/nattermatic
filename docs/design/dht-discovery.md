# Design: finding members on a DHT (Natterama stage 1a)

Status: built on the `natterama` branch, off unless `"dht": true` is set. Stage 1b (hole punching and
a blind relay) waits for a go.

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
- **Only the newest discovery key, never the ones in their 14-day grace.** A removed machine holds
  those, and on a DHT it could otherwise find every member's address anywhere in the world for 14
  days. A machine that missed a removal finds the others the ways it does today (LAN beacons,
  configured names, gossip, anyone who reaches it), or takes a new invite. *Not yet confirmed by Tom.*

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
  the discovery key or the published addresses change, and at once on a removal or compaction. When the
  topic changes, the old announcement is withdrawn and the old record overwritten with a byte, so after
  a removal nothing is left under a topic the removed machine can work out.
- **Look up**: at start (again after 5 and 20 s while members are missing: machines started together
  announce at about the same time), every 10 minutes, and when a hello finds a member unreachable: no
  more than once a minute, backing off to every 10 minutes while lookups find nothing new.
- **Stop**: a clean shutdown withdraws the announcement (waiting up to 2 s for it).

## What's published

`dhtAddrs` from config.json if set; otherwise the public address the DHT sees with the node's port
(useful only with a forwarded port or on IPv6), then the machine's LAN and Tailscale IPv4 addresses.
Only members can read them. Reaching a machine behind another router without a forwarded port,
public IPv6 or Tailscale needs stage 1b.

## Config

`dht` (bool, default false; `NATTERMATIC_DHT=1`), `dhtBootstrap` (list of `host:port`; default
HyperDHT's public bootstrap nodes; `NATTERMATIC_DHT_BOOTSTRAP`), `dhtAddrs` (list of `ip:port`).
`hyperdht` is an optional dependency with native addons (`sodium-native`, `udx-native`): the single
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

## Measured (scripts/scale.mjs, one Mac, 2026-11-29)

See docs/scale.md, *DHT discovery*.
