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
- **Inside the connection,** each machine sends four things: `HMAC(auth, role ‖ exporter)`, its
  machine certificate and signature over the exporter, its network's member list (signed records),
  and its share of the link key.
- **Each side checks the other** before taking any of it:
  - its proof of the code;
  - its signature;
  - that its certificate's key is a member of the network it names, by that network's own records,
    checked as our own are.
- **Both people are shown three words** from the exporter, to compare.
- **Fail closed:**
  - One wrong proof ends every pairing under way: an attacker gets one guess.
  - A code works once.
  - Pairing is answered only on connections that came through the DHT, and nothing is read until the
    proof (a header) has checked out.

## The link key

- **Each network has its own share:** `side = HMAC(home discovery key, link id)`. Every machine of
  the network can work it out, and no other machine can.
- **The two shares, swapped at pairing, combine into the link key K.** K opens the link's gate. From
  it, each machine of either network has a HyperDHT key of its own for each hour:
  `keyPair(HMAC(HKDF(K), epoch ‖ machine fp))`. Every machine listens on its own key and dials the
  other network's machines, using its copy of their member list. Nothing is published.
- **A removal at home brings a new discovery key**, so a new share and a new K. The removed machine
  can't work them out:
  - Your machines stop listening under the old K at once.
  - The machine that made the removal greets every machine of every linked network straight away.
    It dials under the old K, which they still listen on, and sends your new share and your member
    list, which no longer has the removed machine.
  - The machines it reaches switch to the new K and refuse the removed machine.
  - Their other machines hear of your new share from them with their next greeting, and then stop
    listening under the old K too.
- **The same happens the other way** when they remove one of theirs.

## Who's who

- **Each network keeps a copy of the other's member list**, signed records checked as its own are.
  It is brought up to date over the link whenever the digests differ.
- **What a connection under K must do:**
  - prove, on that connection, the machine key of a current member of the linked network;
  - after that, use `/v1/link/*` only. It is never past the home gate, and never a member.
- **Membership is checked on every request**, so a removal we've heard of cuts a machine off at once.
- **A machine we don't know yet** (one just added on their side, or one that came back with a new
  key) gets `link-unknown-member`. It then sends its network's records, which prove themselves, and
  tries again.

## Shared at home

- **What travels between your machines:** what your network knows about its links (your name for each,
  their share, the machine you paired with and its certificate, and the grants each way). It goes with
  the usual greetings between your machines, whenever two machines' digests differ, and a change asks
  for a greeting round within a second.
- **How changes merge:** newer wins, field by field. Name and pairing go by when they last changed.
  Their share goes by which of their discovery keys it is from. Each grant goes by when it was given
  or revoked.
- **Ending a link** leaves a record for 30 days, so every machine of yours hears of it.
- **Their member list:** each of your machines keeps its own copy, and fetches it from the machine
  you paired with the first time it needs it.

## Grants

- **Kinds:** *may message `<agent>` on `<machine>`*, and *may claim lease `<resource>` on `<machine>`*,
  each with an end (default 7 days, at most 90). `natter grant bob.link review` and
  `natter grant bob.link --lease testdb` give one for an agent or a resource on the machine where you
  run it; `natter link` takes `--agent` and `--lease` too.
- **Enforced by the machine that delivers**, which checks every message. So a revoke takes effect
  there as soon as that machine has heard of it: at once if it is that machine's own agent.
  - The other network is told what it may do, only to show it.
- **Reply grants:** when an agent here messages a link, that link may answer that agent for a day.
- **Limits:** 60 messages a minute per link to each machine, the usual message size limits, and up to
  64 links per network.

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
  taken after it.

## Supervised

- **Stored as from `<agent>@<machine>.<name>.link`.** `<name>` is the local name chosen at linking
  (a petname). Neither side can choose the address its messages arrive under.
- **The agent is told to answer only, and to check with its user before anything else**, whatever
  `natter autonomy` says for home, unless that setting is `ask`. The adapter says this in the
  channel's meta and in the inbox listing, outside the message, where no sender can write (mcp.js).
- **It wakes the agent as any message does.** Messages that waited until someone looked would make a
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
  - It learns nothing else of your network: not your discovery key, not where your machines are
    beyond what the DHT shows.
  - A member it adds is trusted by the link, as your own members are by you. A link is between
    people.
- **A removed machine of either network:** it can't work out the new link key, so it can't find the
  other network's machines on the DHT. Even under the old key, a machine that has heard of the
  removal refuses it.
  - It could still reach a machine of the other network that hasn't heard yet, until that machine's
    next greeting from its own home (a minute or two). The machine that made the removal greets all
    of theirs it knows at once, to keep that short.
- **DHT nodes and relays:** they see that two IP addresses talk, when, and how much, as for home
  traffic through the DHT. They can't tell which link a key belongs to, or link one hour's key to the
  next.

## Not yet

- Company vouching.
- A PAKE for the code: as magic-wormhole uses, it would remove even offline guessing by whoever holds
  a code's key.
- Narrower links: one machine only, as Tailscale's node sharing does. The grants already narrow what a
  link may do.
