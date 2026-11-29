# Scale harness

`scripts/scale.mjs` starts many real nattermatic nodes on one machine, each with a fake session
connected through the node's local API the way a Claude Code channel is, runs load scenarios against
them, and writes what it measured as JSON. It exists to find where the network slows down or breaks,
and to put numbers on the limits the design predicts. It is not part of `npm test`.

```sh
node scripts/scale.mjs --n 50 --scenarios steady,fanout,mesh --out results/scale-50.json
node scripts/scale.mjs --n 100 --scenarios all --steady-min 3
node scripts/scale.mjs --n 100 --seeds 3                 # each node starts knowing 3 members; gossip spreads the rest
node scripts/scale.mjs --n 20 --dht local --no-routes --scenarios dht,fanout,removal   # find each other on a DHT testnet
node scripts/scale.mjs stop                              # kill what a run left behind (its own pidfile only)
node scripts/scale.mjs fit results/scale-*.json          # how gossip grows with N, across runs
```

`results/` is gitignored. A scenario that fails, or a metric past a threshold, is recorded as a
finding (`thresholds` in the JSON, listed in the summary), not a crash: the run goes on.

## Options

| option | default | meaning |
|---|---|---|
| `--n` | 10 | machines (nodes) |
| `--scenarios` | steady,fanout,mesh | comma list, or `all`; run in the fixed order steady, dht, join, fanout, mesh, leases, churn, removal (removal leaves machines off the network, so it goes last) |
| `--out` | results/scale-N.json | where the JSON goes |
| `--seeds k` | all | each node's roster starts with the founder, itself and k random others; it has a route to every member, but learns the rest by gossip. Startup then also measures convergence: the time until every node lists every member |
| `--port-base` | 20000 | first port; node i listens on base + i |
| `--batch` | 10 | nodes started at once, each batch waited for before the next |
| `--sessions` | 1 | fake sessions per node |
| `--steady-min` | 5 | idle window; a node's hello rounds are 60–180 s apart (120 s on average), so 3 min or more holds at least one per node |
| `--mesh-sec`, `--mesh-rate` | 60, 0.2 | mesh duration, and sends per second per session |
| `--lease-sec`, `--lease-names` | 30, 10 | lease contention duration and names |
| `--churn-sec`, `--churn-msgs` | 20, 2 | how long a fifth of the machines stay off, and messages each live session sends them meanwhile |
| `--remove` | 5% | machines the founder removes |
| `--keep` | | leave the temp homes behind for a look |
| `--legacy dir`, `--legacy-every k` | , 2 | every k-th node (never the founder) runs the checkout in `dir` instead: a mixed-version network |
| `--dht local\|public` | | nodes publish and look up records on HyperDHT (docs/design/dht-discovery.md): `local` on a testnet in the harness process, `public` on the public DHT, for this run's throwaway network only. Each node publishes `127.0.0.1:port` |
| `--no-routes` | | with `--dht`: a node on the DHT has no route to another on the DHT, and must find it there. Routes to `--legacy` nodes stay (they stand in for a 0.4.x machine's `.local` or Tailscale name), and legacy nodes keep all theirs. Startup then measures the time until every node has heard from every member and every DHT node holds a verified address for every other (`startup.dhtReachAll`). `join` needs routes |
| `--dht-linger-min` | 3 | how long the `dht` scenario watches for a stopped machine's record to go |
| `--dht-only` | | with `--dht` (implies `--no-routes`): each node publishes an address nothing answers at, so machines reach each other only through DHT connections, as behind routers (stage 1b) |
| `--dht-relay` | | with `--dht`: the founder runs a blind relay, named in its record, for the others to fall back on |

On `--seeds`: the code gives a node its knowledge of members only through roster records, and a
node greets only members it knows (`knownPeers` in src/peers.js), so a partial roster is exactly
"knows k of them". Routes (host → 127.0.0.1:port) are static config and stand in for DNS/mDNS: they
say where a machine would be if it existed, not that it exists, so every node gets all of them. A
node greeting a seed that has not heard of it is taken in as a newcomer by the records it carries
(the founder's add), which is the same path a machine added while others were offline takes.

## What is measured

**startup** (always): time until every node answers `/health`, per-node start time, RSS per node
from `ps -o rss=`, sessions connected. With `--seeds`, convergence: known members over time, and the
time until all nodes list all N.

**steady**: after the startup hello burst has settled, idle for the window and read each node's
traffic counters (below) at the start and end, sampling each minute. Reports, per node per minute:
bytes on `/v1/*` routes (JSON bodies in and out), requests, hellos sent, bytes per hello, and the
bytes of the connections the node accepted for `/v1/*` (TLS handshake and identity exchange
included); CPU% and RSS from `ps`; roster bytes against `MAX_ROSTER_BYTES`. The network figure
halves the per-node sum (each exchange is counted by both ends). `effectiveHelloPeriodS` is how long
a round really took: `(N-1) / hellos per minute`; past 120 s, rounds take longer than the period and
gossip is saturated. `perRound` derives what one round costs from the mean hello size, which is the
figure the N³ prediction is about: per node 2(N-1) hellos' worth of roster, across the network
N(N-1).

**join**: the founder makes an invite, a new machine joins through it (`POST /join` with the pinned
invite key, as `natter setup --join` does), its node starts, and every node is polled until it lists
the newcomer. Also the time for a first message to reach a session on it.

**fanout**: the session on node 0 messages a session on every other node (8 sends in flight at a
time). Time to send all and to deliver all, send-call latency, delivery latency (receipt time minus
the timestamp inside the message; one clock, one machine), send statuses, and retries: sends that
were queued rather than handed over directly.

**mesh**: every session sends to a random other at the rate for the duration. Delivery latency
p50/p99/max, send-call latency, lost (not delivered within 30 s after the end), statuses, errors, the
size of each node's store (`nattermatic.db` and WAL) and the rows in it by role and state.

**leases**: every session repeatedly claims one of the names (resource `lockI` on node I), holds it
for 100–300 ms, releases it; a refused claim registers a wait (`notify`) and waits for the
`leases@` notice that the name is free (or 3 s). Grant latency (first claim to grant), claim-call
latency, grants per session (min, max, coefficient of variation, sessions starved), waits registered
and notices received, the most sessions waiting at once, leases left held at the end. Lease times
are shortened for the run (`NATTERMATIC_LEASE_MIN_MS=2000` etc., as the end-to-end tests do).

**churn**: 20% of the nodes (never the founder) are killed (SIGKILL). Sessions on the others send
them messages; what the others hold is counted (outbox rows pending, and `held` copies replicated to
other machines). After the down time the nodes restart, their sessions reconnect, and every message
must arrive: lost (should be 0), catch-up time after restart, arrival distribution.

**removal**: the founder removes one machine, and every other node is polled until it no longer
lists it; then the rest (`--remove`, default 5%) in one burst, measured the same way. The two
differed: each removal rotates the discovery key, and up to 0.4.6 a client's gate tags covered only
its newest four keys, so after four or more removals in quick succession the remover could not open
the gate of a node that had not heard of any of them (it answered 404, logged as "answered by a
different machine"), and those nodes learned of the removals only when they next greeted someone
who had (within a hello period). A client now tags its newest key and its oldest still in grace
(`gateTags` in src/crypto.js), which opens the gate of a node at any key in between. A burst also
waited on gossip for another reason: each removal joined the hello round already under way, so
machines greeted before the later removals heard of them only from others; now a change starts a
round of its own once the current one ends (`tellAll` in src/peers.js). A burst now spreads like a
single removal. Finally a probe message from a removed machine must not
arrive, and one from a member must.

## What the first runs found (0.4.6, one Mac, 10 cores)

- Gossip grows as predicted: hello size ∝ N, per-node gossip ∝ N², network gossip ∝ N³ (fitted
  exponents 0.99, 2.02, 3.02 over N = 10, 25, 50, 100). At N=100 each node moves about 14 MB per
  round (7 MB/min at the 120 s period) and a round takes 5–12 s. Extrapolated, N=250 is about
  47 MB/min per node and N=1000 about 790 MB/min: gossip is the first wall, well before the 1 MB
  roster cap (reached near N≈1,400 with these ~740-byte records).
- Rounds are synchronised when machines start together, and messages sent during a round wait
  behind it: at N=100 the mesh's p50 delivery was 71 ms but its p99 7.7 s, all of it in the round's
  10–15 s.
- Leases with many waiters: a release notifies every waiter (a message each), and all re-claim at
  once; one wins. At N=100 (101 sessions, 10 names, 30 s) 41 sessions never got a lease. Since then
  a release tells only the longest waiter, and holds the resource for it for `RESERVE_MS` (60 s;
  the harness sets 5 s): see `handOn` in src/leases.js. A hold that lapses tells everyone still
  waiting, as before, so a line of agents that never claim costs one hold, not one each.
- Removals in a burst of four or more: see above.

## Roster digests (after 0.4.6)

The first runs showed gossip growing as N³ across the network, because every hello carried the whole
roster both ways. Hellos now carry a digest instead (`helloTo`, `helloReply` and `Roster.digest` in
src/peers.js and src/roster.js):

- **The digest** is a hash of the sorted ids of the records a node holds (22 characters). Two nodes
  holding the same records give the same digest, whatever order they arrived in.
- **A hello in a round**, to a member whose node has sent a digest before (in a hello or a reply),
  carries our digest, the records we have taken in since we last found it holding the same as us
  (an add or removal made or heard since: usually none, at most 200, beyond which the whole roster
  goes), and our addresses only if they changed since we last sent them to it (or an hour has
  passed).
- **The answer** merges what came, then compares digests. Equal: it sends its digest and nothing
  else, and both note that they are in step. Different: it sends its whole roster, and the greeter,
  having merged it, sends back exactly the records it lacked, in a second hello.
- **Compatibility.** A first hello to any member, and every hello to one that has not sent a digest,
  is the full 0.4.x hello with a `digest` field added, which 0.4.x ignores. A hello with no digest
  (from 0.4.x) is answered with the whole roster and no digest, as 0.4.x expects. A member that stops
  sending digests (downgraded) is sent full hellos again from its next answer on; one that refuses a
  digest-only hello with 403 (it has forgotten us) is sent the full hello at once.
- **What stays the same.** Every member is still greeted every round, so a hello still tells each
  machine that the other is up, and its version, and wakes anything queued for it. Rosters
  converge the same way, since records still cross whenever two nodes differ.

The cost is now O(1) per hello in steady state, so O(N²) small hellos per round across the network
(each a TLS connection, a few KB on the wire, nearly all of it the handshake). Per change, each node
that hears of it late does one whole-roster exchange, so about N rosters cross the network per
change rather than N² per round. Sending a delta both ways on a mismatch (the one greeted would need
to know what the greeter holds) is left for later.

Tested against 0.4.x: `test/unit/hello-digest.test.js` runs the hello code against a server
answering as 0.4.6 does, and the harness runs mixed networks (`--legacy` with a checkout of
0.4.6-equivalent code, every second node), from partial rosters (`--seeds 3`), through fanout, mesh
and a removal burst.

## After the fixes (same Mac, 2026-11-28)

`results/fix-{50,100}.json`, all scenarios, 3-minute steady window, against the first runs above.
The Mac was under more memory pressure for these runs (swap full), so latency figures are noisier;
the mesh row has a paired run, both versions back to back at N=100.

| | N=50 before | N=50 after | N=100 before | N=100 after |
|---|---|---|---|---|
| gossip per node (app bytes/min) | 2.4 MB | 9.7 KB | 9.6 MB | 20.7 KB |
| hello size | 74 KB | 126 B | 148 KB | 126 B |
| network gossip (app bytes/min) | 60 MB | 0.24 MB | 479 MB | 1.0 MB |
| hellos sent per node per min (expected 24.5 / 49.5) | 16.2 | 18.8 | 32.3 | 46.5 |
| mesh delivery p50 / p99 | 20 / 91 ms | 23 / 118 ms | 93 ms / 8.4 s | 1.8 / 12 s |
| mesh, paired run (before / after, back to back) | | | 5.5 / 28 s | 321 ms / 2.8 s |
| fanout, all delivered | 0.84 s | 0.98 s | 2.8 s | 3.4 s |
| removal: all nodes drop the removed | 45 s (3) | 1.6 s (1), then 2.5 s (burst of 2) | 116 s (5) | 5.8 s (1), then 3.0 s (burst of 4) |
| leases: sessions starved / grants cv | 1 / 0.65 | 0 / 0.19 | 41 / 1.07 | 16 / 0.49 |

`fit` over the new runs: hello size ~ N^0, per-node gossip ~ N^1.1, network ~ N^2.1 (was 1, 2, 3).
What's left of a hello's cost is its connection: about 5 KB on the wire, nearly all TLS handshake, so
N=1000 would be about 5 MB/min per node on the wire, and rounds take about as long as N hellos at
two at a time. With rounds at random intervals the network is never quiet, so the harness now
counts it quiet when hellos are down to the steady rate (`quiesce`), and the mesh's "during hello
rounds" split no longer means much.

## DHT discovery (after 0.4.6)

**dht** (with `--dht`): the harness runs a DHT node of its own and looks records up as a member
would (it holds the member list and the discovery key). A lookup must find every node's record, with
its published address. Then one machine is killed (SIGKILL: its announcement stays until the DHT
forgets it, 20 minutes) and one stopped cleanly (it withdraws its announcement), and lookups watch for
their records to go; both restart, and the time until their records are found again is measured. The
nodes' own DHT counters (`dht/lookup`, `dht/get`, `dht/put`, `dht/found`, `dht/rejected`, in `stats`)
give lookups and fetches per node per minute. With `--dht`, **removal** also looks up as a removed
machine would (the old discovery key and the old member list) after the members have re-announced,
and counts the member records it finds: there must be none.

First runs (one Mac, 2026-11-29; `results/dht-*.json`):

| | local, N=10 | local, N=20 | local, N=20, every 2nd on 0.4.6 | public DHT, N=5 |
|---|---|---|---|---|
| every node reaches every other (no routes) | 4.1 s | 4.2 s | 4.2 s | 6.1–12.1 s |
| lookup finds every record | 50 ms | 119 ms | 110 ms (11/11) | 5.8–6.2 s |
| fanout / mesh delivered | 9/9 | 19/19 | 19/19, 117/117 | 4/4 |
| record gone after a clean stop | 0.3 s | 0.3 s | 0.3 s | 3.7 s |
| record gone after a crash | > 1 min | > 0.5 min | > 0.5 min | > 1 min |
| record back after a restart | 0.3 s | 0.2 s | 0.3 s | 2.7–8.0 s |
| member records a removed machine finds | 0 | 0 | 0 | 0 |

- The first version took 59 s to connect everyone: each node's first lookup came before the others
  had announced, and the next waited a minute. Lookups now follow up after 5 and 20 s while members
  are missing.
- On the public DHT a cleanly stopped machine's announcement stayed: the node exited 300 ms into
  withdrawing it. Shutdown now waits up to 2 s for that.
- A crashed machine's announcement stays up to 20 minutes, and its record is still good for up to 2
  hours. That only costs a probe of an address nothing answers at.
- In a mixed network, 0.4.6 machines are reached through their routes; machines on the DHT reach each
  other through it. While a member is off, each node looks up once a minute at first, backing off to
  every 10 minutes while nothing changes.

## DHT connections (stage 1b)

With `--dht-only`, every exchange between machines goes through a HyperDHT connection carrying the
usual TLS. The `dht` scenario adds `transport`: dials made directly and through a relay (and failed),
their mean time, connections accepted, HyperDHT's hole punches by kind (`open`: the other end could be
reached directly; `consistent`/`random`: the NATs' kind), and relay attempts.

| | local, N=10, relay | local, N=20, relay | public DHT, N=5 |
|---|---|---|---|
| fanout / mesh delivered | 9/9, 61/61 | 19/19, 119/119 | 4/4, 31/31 |
| mesh delivery p50 / p99 | 16 / 52 ms | 19 / 43 ms | 95 / 985 ms |
| dials: direct / relayed / failed | 113 / 0 / 0 | 495 / 0 / 0 | 19 / 0 / 0 |
| mean dial | 36 ms | 101 ms | 454 ms |
| member records a removed machine finds | 0 | 0 | 0 |

- On one machine every dial is direct: there's no NAT between processes on loopback, so these runs
  check the plumbing, not hole punching. `scripts/nat-lab.mjs` measures that behind NATs in Docker
  (below), and `scripts/dht-pair.mjs` across two real routers.
- The first version passed the relay on every dial, as HyperDHT allows (it punches meanwhile and
  switches to direct): a relay session per connection, about 15 a minute per node. Relays are now
  used only after a direct dial fails.
- After a removal a member's message didn't arrive: every machine moves to a new key at once, and the
  sender's next lookup waited out the backoff. A removal now looks up again after 3 and 15 s, and a
  dial to a key that's gone asks for one within 5 s.

## Behind NATs (scripts/nat-lab.mjs)

`scripts/nat-lab.mjs` puts two machines behind routers of their own in Docker, with a pretend internet
between them that has nothing on it but a HyperDHT testnet and a blind relay (no route to the real
internet), and runs `scripts/dht-pair.mjs` on each: a ping every 2 s, both ways. A *cone* router is
Linux MASQUERADE (one public port per inside port, answers only from where it sent: most home
routers); a *symmetric* one adds `--random-fully` (a new public port per destination: some carrier
and corporate NATs). Neither router lets anything new in from outside. `--switch` moves machine b
behind a third router halfway through (a laptop changing Wi-Fi).

Measured 2026-11-29 (Docker Desktop on one Mac; 45 s runs, 80 s with the switch):

| routers (a–b) | answered | round trip p50 | dials: direct / relayed / failed | how | after b moves |
|---|---|---|---|---|---|
| cone–cone | 23/23, 22/23 | 44–48 ms | 88 / 0 / 1 | direct, mean dial 4 ms | longest gap 4.7 s, nothing lost |
| cone–symmetric | 23/23, 22/23 | 51–55 ms | 0 / 88 / 1 | relayed | |
| symmetric–symmetric | 22/22, 21/21 | 49–54 ms | 0 / 85 / 0 | relayed | longest gap 4.1 s, nothing lost |

The one unanswered ping per run is the last, and the failed dial too: sent after the other machine
had stopped. The first answer comes 7–8 s after a machine starts (b starts a few seconds after a).

- Between two cone routers a hole is punched every time; with a symmetric router on either side,
  every exchange goes through the relay. HyperDHT can sometimes punch through one symmetric NAT by
  guessing ports, but that takes longer than the 10 s a direct dial is given, and the relay answers
  meanwhile.
- These first runs made a new HyperDHT connection for every request (about 90 dials for 45 pings each
  way): quick here, but on the public DHT a dial took 0.45 s (above), and each relayed one is a relay
  session. Moving networks cost about one ping, since every request dialled afresh.

Then with connections kept for reuse (tls.js: up to 45 s idle; the server keeps them 60 s):

| routers (a–b) | answered | round trip p50 | dials: direct / relayed / failed | requests on kept connections | after b moves |
|---|---|---|---|---|---|
| cone–cone | 23/23, 22/23 | 26–30 ms | 3 / 0 / 1 | 85 | one ping took 2.6 s; nothing lost |
| cone–symmetric | 23/23, 22/23 | 29–32 ms | 1 / 2 / 1 | 85 | |
| symmetric–symmetric | 23/23, 22/23 | 27–30 ms | 0 / 3 / 1 | 85 | about one slow ping; nothing lost |

- A dial or two per run instead of 90, and a round trip about 20 ms shorter (no lookup or punch
  first). When b moves, its kept connection goes quiet: the next request waits 1.5 s on it, then dials
  afresh and finds b where it now is.
- Kept connections help machines in conversation. A network that's mostly idle gains little: a hello
  comes every 1–3 minutes, after its connection has gone (the scale harness's N=10 DHT-only run, with
  messages to a random member every 5 s, dialled 117 times against 113 before).
- The first lab runs had every dial relayed, and raw HyperDHT couldn't punch either: the routers
  accepted unsolicited packets to themselves, which left a conntrack entry for the very flow a punch
  then opened from inside, so the NAT moved that flow to another port. Real routers drop such
  packets, and the lab's now do.
- A lab is not the world: real routers differ (port allocation, timeouts, hairpinning, carrier-grade
  NAT in front of a home one), so a run across real routers is still worth doing.

## Traffic counters

Nothing in a node counts bytes normally. `NATTERMATIC_STATS=1` turns on counters in `src/stats.js`:
requests and JSON bytes in and out by route, for requests the node sends (`out`) and serves (`in`),
and the bytes of each accepted connection by the route it served (`wire`). They appear as `stats`
(with the process RSS as `rss`) in `natter status` only when on. Off, the counter object is a set of
no-ops and nothing is kept: a node not being measured pays nothing. The harness sets the variable for
the nodes it starts.

## Isolation rules

- Every node's home is a folder under one `nattermatic-scale-*` temp directory made for the run.
  `~/.nattermatic` is never read or written; `NATTERMATIC_*` from the environment is dropped.
- Ports start at `--port-base` (20000). A base that would include 7777 (a real node) or the
  end-to-end tests' 17771–17950 is refused.
- Discovery is off (`discovery: false`): no beacons reach a real LAN.
- Only processes the run spawned are killed, by pid, and only after `ps` confirms the pid is a
  `natter.js node` whose `NATTERMATIC_HOME` is under the run's temp directory. They are killed when
  the run ends, on Ctrl-C, and by `stop`, which reads the pidfile at `results/scale.pids` and
  nothing else. A pidfile left behind stops a new run until `stop` has cleared it.
- The temp directory is removed at the end unless `--keep`.

Check free memory before a large N: a node is about 60 MB RSS at idle (much of it shared Node.js
text), and a long run with many messages grows the stores.
