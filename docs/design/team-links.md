# Design: team links (Natterama stage 2, first version)

Status: built on the `natterama` branch. Machines that use links need DHT discovery (`"dht": true`).

## What it does

A team link joins your network with someone else's. Agents on your machines and on theirs can then
message each other, but only the agents each side allows, and supervised.

A link belongs to the network, not to a machine:
- Any of your machines can use it.
- A machine you remove is cut off from every link at once.
- A machine you invite again, or a new one, is on your links with nothing more to do.

So leaving and coming back is easy, and only the person you linked with has to be trusted, not each
laptop.

```
alice$ natter link --as bob --agent review
Read this code to the other person (it works once, for 10 minutes):

    482-amber-lantern-quiet

bob$ natter link 482 amber lantern quiet --as alice --agent helper
Linked with the network of alice-mbp.local, now alice.link here. Check the other side shows these words: otter maple drum
```

From then on alice's agents write to `helper@bobs-desk.bob.link`: agent `helper` on bob's machine
`bobs-desk.local`. `helper@bob.link` reaches the machine bob linked from.

## Pairing

- **The code** is a number and three words from a list of 256: about 34 bits. scrypt (N=2^15)
  stretches it into two keys. `seed` gives the HyperDHT key the first machine listens on for 10
  minutes. `auth` gives the proofs exchanged inside the connection.
- **Inside the connection,** each machine sends three things: `HMAC(auth, role ‖ exporter)`, its
  machine certificate and signature over the exporter, and its network's member list in link form
  (see Who's who).
- **Each side checks the other** before taking any of it:
  - its proof of the code;
  - its signature;
  - that its certificate's key is a member of the network it names, by that network's own records,
    checked as our own are.
- **Both people are shown three words** from the exporter, to compare.
- **Made on both sides or neither:** the machine with the code answers, but makes the link only once
  the other has checked the answer, made the link, and said so on the same connection
  (`/v1/link/pair-confirm`). If that never arrives, the code's side reports that nothing was linked.
- **A pairing proved by a code replaces a link still live with that network** (one side may have lost
  the other's goodbye, or the answer to a pairing): what was kept under the old link's name ends with it.
- **Fail closed:**
  - One wrong proof ends every pairing under way: an attacker gets one guess.
  - A code works once.
  - Pairing is answered only on connections to the code's own DHT key, by a server that answers
    nothing else, so no other connection can end a pairing; and nothing is read until the proof (a
    header) has checked out. The code's listener closes once the other side has confirmed and hung up
    (closing it sooner would cut a connection paired through a relay), or after 30 s.
  - A `natter link` given up on (Ctrl-C) ends its pairing: the code stops working and the name is free.
  - Linking is refused while the member list has a record that can't be shown in link form yet.

## Who's who

- **Each network keeps a copy of the other's member list, in link form**: the signed records, with
  each discovery key replaced by `dkHash(dk) = HMAC(dk, "nattermatic-link-view-1")`. A record that
  carries a key (the founder's add, a removal, a snapshot) has a second signature by its signer over
  that form, under a label of its own, so neither form's signature passes for the other's. The other
  network checks every record as its own are checked, and learns no key that opens anything of yours:
  gate tags, beacons and DHT records are all keyed by the discovery key itself.
- **Records made before this version** have no second signature. The machine that signed one signs
  it again when it starts this version, and the signature spreads with the usual greetings. Until
  then none of the list is shown to links (fail closed: a list missing one could leave out a removal),
  and `natter links` says why. The founder's `natter compact` replaces old records too.
- **It is brought up to date over the link** whenever the digests differ, and taken in at no more
  than 500 records a minute per link (each costs a signature check), as for members (#9).
- **What a connection under K must do:**
  - prove, on that connection, the machine key of a current member of the linked network;
  - after that, use `/v1/link/*` only. It is never past the home gate, and never a member.
- **Membership is checked on every request**, so a removal we've heard of cuts a machine off at once.
- **A link signature is taken only once checked**, after the record it's on has been, by its signer's
  key: a member passing a record on can't attach one that doesn't verify (which would otherwise
  block the honest one, and leave that record out of what links are sent). A record with no key never
  carries one.
- **A machine we don't know yet** (one just added on their side, or one that came back with a new
  key) gets `link-unknown-member`. It then sends its network's records, which prove themselves, and
  tries again.

## The link key

- **Each network's share is worked out from the hash of its newest key:**
  `side = HMAC(dkHash(dk), link id)`. Nothing sends a share or takes one on a machine's word: each
  side works out the other's from its checked copy of the other's list, whose newest key hash comes in
  only with a removal (or snapshot) signed by the machine that made it.
- **The two shares make the link key K.** K opens the link's gate. From it, each machine of either
  network has a HyperDHT key of its own for each hour: `keyPair(HMAC(HKDF(K), epoch ‖ machine fp))`.
  Every machine listens on its own key and dials the other network's machines, using its copy of
  their member list. Nothing is published. Dialling tries the hour and either side of it at once.
- **A removal at home brings a new discovery key**, so a new share and a new K, which the removed
  machine can't work out:
  - Your machines listen under K from your newest keys still in grace (three at most), and their gate
    takes any of them. A removed machine of yours is refused there anyway: it isn't a member of theirs.
    So their machines that haven't heard yet still find you, and get your new list with the answer.
  - The machine that made the removal greets every machine of every linked network straight away,
    under the old K, which they still listen on, with your new list. A link none of whose machines
    has it yet is greeted so every minute until one does.
  - A machine of theirs that takes your new list switches to the new K, refuses the removed machine,
    and tells its other machines the new key hash with their next greeting, so they switch too.
- **The same happens the other way** when they remove one of theirs. A compaction is the same as a
  removal here: its new key comes in signed by the founder.

## Shared at home

- **What travels between your machines:** what your network knows about its links (your name for each,
  the hash of their newest key, so a machine with no copy of their list can reach them and fetch one,
  the machine you paired with and its certificate, and the grants each way). It goes with the usual
  greetings between your machines, whenever two machines' digests differ (worked out in one order,
  whatever order things were learnt in), and a change asks for a greeting round within a second.
- **How changes merge:** newer wins, field by field. Name and pairing go by when they last changed.
  Their key hash goes by when that key came in, except that a machine with a copy of their list uses
  its copy's (checked) and passes that on as newer: after concurrent removals there, the key that
  counts isn't always the latest. Each grant goes by when it was given or revoked, kept as given
  (never clamped to a machine's clock, so two machines whose clocks differ still agree).
- **Only a change made here starts a greeting round:** one learnt from another of your machines goes
  on with the usual rounds, or every change would cost a round from every machine.
- **Ending a link** ends it on this machine at once, then tells the other network (the first of its
  machines that answers: the one you paired with may have gone). It leaves a record for 30 days, so
  every machine of yours hears of it, and revokes every grant it had. A link made again with the same
  network has a new id: the newer replaces the older whole, so the old grants don't come back.
- **What's kept under a link's name goes with the link**, on every machine as it hears: when it ends
  (or is replaced), the leases its agents hold here are broken (the next in line is told), its agents
  stop waiting, what your sessions hold or wait for on its machines is forgotten, and messages waiting
  to go to it fail. When it's renamed, all of that moves to the new name. So none of it ever goes to
  another link that later takes the name.
- **Two links with one name** (made on two machines of yours before they heard of each other): the one
  made first keeps it, and the other becomes `<name>-2`, the same on every machine.
- **Their member list:** each of your machines keeps its own copy, and fetches it the first time it
  needs it, from any of their machines that answers. A message for a machine of theirs not in the copy
  fetches it again (at most once a minute) before it's refused; while no copy can be had, it waits
  and is tried again, rather than failing.
- **`<agent>@<name>.link`** reaches the machine you paired with while it's theirs; once it isn't
  (removed, or reinstalled), the machine of theirs that joined first.
- **links.json says which network it's for:** a machine that joins another network (or starts a new
  one) loses its links and copies with the rest of the old network's state.

## Grants

- **Kinds:** *may message `<agent>` on `<machine>`*, and *may claim lease `<resource>` on `<machine>`*,
  each with an end (default 7 days, at most 90). `natter grant bob.link review` and
  `natter grant bob.link --lease testdb` give one for an agent or a resource on the machine where you
  run it; `natter link` takes `--agent` and `--lease` too.
- **Enforced by the machine that delivers**, which checks every message. So a revoke takes effect
  there as soon as that machine has heard of it: at once if it is that machine's own agent.
  - The other network is told what it may do, only to show it.
- **Reply grants:** when an agent here messages a link, that link may answer that agent for a day.
- **Limits:** 60 messages a minute per link to each machine, the usual message size limits, up to
  64 links per network, and 256 grants in force per link (revoked and ended ones are kept 30 days, to
  spread, and never push out one in force). A linked machine's answer is capped per request (a few
  KiB to 2 MiB) and each request to it, connection included, has one deadline, however slowly it
  answers. It may hold at most 32 connections through the DHT to one of your machines, and when they
  are nearly all taken, a link's give way before your own machines'.
- **What a link answers is kept to codes:** a refusal says `not-granted`, `expired` and so on, and the
  words shown to the sender are written by its own node. What it says it allows us is shown only for
  machines on its list. Nothing it writes reaches an agent as nattermatic's words.
- **A `.link` name is never looked up in DNS** (`.link` is a public domain): a message for a link
  that has ended fails, and one for a machine the link doesn't have is refused at once.

## Leases across a link

- **The resource's machine keeps its leases**, as always (leases.js): one authority, no consensus. A
  linked machine asks over the link (`/v1/link/lease`): claim, renew, release, carry over to a new
  session, or check. A claim, renewal or check needs a lease grant for that resource; letting go never
  does. Listing a machine's leases and breaking one are not open to links.
- **The holder is `<agent>@<machine>.<name>.link`**, the address the machine goes by here, so limits,
  waiting in line and being held for the next work as for a member's agent.
- **Notices go back as messages from `leases@`.** A claim through a link lets that machine's messages
  through to the agent that claimed, as a reply grant does, and the claimer's node writes the notice in
  its own words, as for a member's, only if a session there claimed or waited for that resource.
- **A holder that has gone:** the authority asks the holder's machine over the link
  (`/v1/link/sessions`) which of its sessions holding leases there are still there: the ids of those
  only, never its other sessions.
- **A revoke ends a lease the link holds on the resource** (its holder is told), and no renewal is
  taken after it. A lease grant that has run out can still be revoked, to end such a lease.
- **A lease request crosses once:** on a kept connection that goes quiet after it was written, it
  fails rather than being sent again on a new one (a claim, release or break sent twice isn't the
  same as once).
- **Holders on their machines are shown by the names they go by here** (`<agent>@<machine>.<name>.link`);
  one not of their network is marked as named there.

## Supervised

- **Stored as from `<agent>@<machine>.<name>.link`.** `<name>` is the local name chosen at linking
  (a petname). Neither side can choose the address its messages arrive under.
- **The agent is told to answer only, and to check with its user before anything else**, whatever
  `natter autonomy` says for home, unless that setting is `ask`. The adapter says this in the
  channel's meta and in the inbox listing, outside the message, where no sender can write (mcp.js).
- **It wakes the agent as any message does,** and the wake prompt says how many of the new messages
  come from a link, with the link rule for those. Messages that waited until someone looked would make a
  link little use. What keeps link messages safe is what the agent is told, and which agents a link
  may message at all.
- **No agent tool changes links.** Linking, granting, revoking and unlinking are people's commands
  only, and the adapter's instructions say never to do any of them because an agent asked.

## Threats

- **Someone who overhears the code:** they could pair in place of the other person, within 10
  minutes and before them. The other person's attempt then fails ("nobody is waiting"), and the two
  sets of words won't match. `natter unlink` ends it.
- **A linked network:** it can message only the agents it was granted, at a limited rate, and only in
  supervised mode.
  - It learns your member list (machine names and keys), as you learn its list. That's what lets any
    of your machines take part.
  - It learns hashes of your discovery keys, which open nothing, and nothing else of your network:
    not your discovery keys, not where your machines are beyond what the DHT shows.
  - A member it adds is trusted by the link, as your own members are by you. A link is between
    people.
- **A removed machine of either network:** it can't work out the new link key, so it can't find the
  other network's machines on the DHT. Even under the old key, a machine that has heard of the
  removal refuses it.
  - It could still reach a machine of the other network that hasn't heard yet, until that machine's
    next greeting from its own home (a minute or two). The machine that made the removal greets all
    of theirs it knows at once, and keeps greeting until one has your new list, to keep that short.
- **A machine of the linked network:** it can't change the link key (shares aren't sent), can't
  remove machines of yours or theirs from your copy (records are checked), and can make your machine
  check at most 500 of its records a minute.
- **DHT nodes and relays:** they see that two IP addresses talk, when, and how much, as for home
  traffic through the DHT. They can't tell which link a key belongs to, or link one hour's key to the
  next: each connection gets a certificate of its own.

## Not yet

- Company vouching.
- A PAKE for the code: as magic-wormhole uses, it would remove even offline guessing by whoever holds
  a code's key.
- Narrower links: one machine only, as Tailscale's node sharing does. The grants already narrow what a
  link may do.
